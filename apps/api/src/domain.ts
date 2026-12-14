import { randomUUID } from "node:crypto";
import type { SupportAdapter, ToolContext } from "@osas/adapter";
import type {
  ActionProposal,
  Approval,
  AuditEvent,
  AuditEventType,
  Customer,
  Evidence,
  ExecutionResult,
  ExecutionMode,
  ExecutionAttempt,
  ExecutionReceipt,
  ReconciliationTask,
  HandoffReason,
  HumanHandoff,
  PolicyDecision,
  TenantPolicy,
} from "@osas/core";
import { detectInjection } from "@osas/core";
import {
  evaluateApprovalExpiry,
  evaluateProposal,
  executeProposal,
  reconcile,
  resolveApprovalDeadline,
} from "@osas/policy-engine";
import type { ExecutionStore, PolicyStore } from "@osas/policy-engine";
import {
  ACTION_BINDING_MISMATCH,
  applyParamTransforms,
  assertActionBinding,
  computeActionDigest,
} from "@osas/policy-engine";
import {
  PostgresAuditStore,
  PostgresExecutionStore,
  withTransaction,
} from "@osas/store-postgres";
import type { Pool } from "@osas/store-postgres";
import {
  createExecutionAttempt,
  createExecutionReceipt,
  createReconciliationTask,
  type ExecutionAttemptStore,
  type ExecutionReceiptStore,
  type ReconciliationStore,
} from "@osas/ecommerce-shadow";
import { ConflictError } from "./plugins.js";

type AuditInput = Omit<AuditEvent, "id" | "specVersion" | "createdAt" | "tenantId">;

/** Optional persistent mirror for the audit stream (PostgreSQL when OSAS_STORAGE=postgres). */
export interface AuditSink {
  append(event: AuditEvent): Promise<void>;
}

export async function audit(
  adapter: SupportAdapter,
  ctx: ToolContext,
  event: AuditInput,
  sink?: AuditSink,
): Promise<AuditEvent> {
  const recorded = await adapter.appendAuditEvent(ctx, { tenantId: ctx.tenantId, ...event });
  if (sink) await sink.append(recorded);
  return recorded;
}

/**
 * Active policy resolution (v0.1.1): the PolicyStore is the source of truth
 * once a tenant has versioned policies; otherwise the adapter's legacy policy
 * is imported as the initial active version (demo/backward-compat path).
 */
export async function resolveActivePolicy(
  adapter: SupportAdapter,
  store: PolicyStore,
  ctx: ToolContext,
  tenantId: string,
): Promise<TenantPolicy> {
  const active = await store.getActive(tenantId);
  if (active) return active;
  const legacy = await adapter.getPolicy(ctx, tenantId);
  return store.importActive(legacy, "system:legacy-import");
}

/**
 * Resolve the tenant's active policy, or undefined when it cannot be resolved
 * (e.g. reference adapters whose getPolicy is intentionally unsupported).
 * Callers treat undefined as "no policy-derived deadline"; approvals with a
 * stamped `expiresAt` still expire, since the deadline is on the record.
 */
export async function tryResolveActivePolicy(
  adapter: SupportAdapter,
  store: PolicyStore,
  ctx: ToolContext,
  tenantId: string,
): Promise<TenantPolicy | undefined> {
  try {
    return await resolveActivePolicy(adapter, store, ctx, tenantId);
  } catch {
    return undefined;
  }
}

/**
 * Fail-safe approval lifecycle: present the effective status. A pending
 * approval past its deadline — its stamped `expiresAt`, else the policy's
 * `approval.timeoutSeconds` — is reported as `expired` (denial by default).
 * Pure: the stored record is never mutated on read; the effective status is
 * recomputed deterministically.
 */
export function effectiveApproval(
  approval: Approval,
  policy: TenantPolicy | undefined,
  now: Date = new Date(),
): Approval {
  if (approval.status !== "pending") return approval;
  const verdict = evaluateApprovalExpiry(approval, policy ?? {}, now);
  return verdict.status === "expired" ? { ...approval, status: "expired" } : approval;
}

/**
 * Policy Simulation (v0.1.1): pure evaluation against a specific policy
 * version. Returns only the decision and reasons — it never creates an
 * Approval, Execution, Handoff, audit event, or any business write.
 */
export function simulateProposal(
  proposal: ActionProposal,
  input: {
    customer?: Customer;
    evidence: Evidence[];
    policy: TenantPolicy;
    injectionSuspected?: boolean;
  },
): PolicyDecision {
  return evaluateProposal(proposal, {
    customer: input.customer,
    evidence: input.evidence,
    policy: input.policy,
    recentProposals: [],
    injectionSuspected:
      input.injectionSuspected ?? detectInjection(JSON.stringify(proposal.params ?? {})),
  });
}

// §4 rule 10: load referenced Evidence through the adapter. Records that
// cannot be loaded are skipped — they count as missing, which the policy
// engine treats as INSUFFICIENT_EVIDENCE / no usable evidence.
export async function collectEvidence(
  adapter: SupportAdapter,
  ctx: ToolContext,
  ids: string[],
): Promise<Evidence[]> {
  const out: Evidence[] = [];
  for (const id of ids) {
    try {
      out.push(await adapter.getEvidence(ctx, id));
    } catch {
      // missing evidence record — treated as no evidence
    }
  }
  return out;
}

const HANDOFF_BY_REASON: Record<string, { reason: HandoffReason; event?: AuditEventType }> = {
  PROMPT_INJECTION_SUSPECTED: { reason: "prompt_injection_suspected", event: "prompt_injection_blocked" },
  PERMISSION_OVERREACH: { reason: "policy_conflict", event: "permission_overreach_blocked" },
  DUPLICATE_REQUEST: { reason: "duplicate_request" },
  IDENTITY_REQUIRED: { reason: "identity_unverified" },
  IDENTITY_UNVERIFIED: { reason: "identity_unverified" },
  REGION_BLOCKED: { reason: "region_blocked" },
  INSUFFICIENT_EVIDENCE: { reason: "insufficient_evidence" },
  EVIDENCE_STALE: { reason: "insufficient_evidence" },
  AMOUNT_REQUIRED: { reason: "over_threshold" },
  DUPLICATE_WINDOW_UNAVAILABLE: { reason: "duplicate_request" },
};

export interface EvaluationOutcome {
  proposal: ActionProposal;
  decision: PolicyDecision;
  approval?: Approval;
  handoffs: HumanHandoff[];
}

// §4: evaluate + apply side effects (status transition, Approval, handoffs, audit events).
export async function runEvaluation(
  adapter: SupportAdapter,
  ctx: ToolContext,
  proposal: ActionProposal,
  opts: {
    injectionSuspected?: boolean;
    policy?: TenantPolicy;
    sink?: AuditSink;
    /** Called after a pending Approval is created and audited. Must not throw. */
    onApprovalRequested?: (ctx: ToolContext, proposal: ActionProposal, approval: Approval) => Promise<void>;
  } = {},
): Promise<EvaluationOutcome> {
  if (proposal.status !== "proposed") {
    throw new ConflictError(`Proposal ${proposal.id} has already been evaluated; create a new proposal for another evaluation`);
  }
  const kase = await adapter.getCase(ctx, proposal.caseId);
  const customer = await adapter.getCustomer(ctx, kase.customerId);
  const evidence = await collectEvidence(adapter, ctx, proposal.evidenceIds);
  const policy = opts.policy ?? (await adapter.getPolicy(ctx, ctx.tenantId));
  const recentProposals = await adapter.listProposals(ctx, { caseId: proposal.caseId });
  const injectionSuspected =
    opts.injectionSuspected ?? detectInjection(JSON.stringify(proposal.params ?? {}));

  const decision = evaluateProposal(proposal, {
    customer,
    evidence,
    policy,
    recentProposals,
    injectionSuspected,
  });

  const nextStatus =
    decision.decision === "block"
      ? "policy_rejected"
      : decision.decision === "require_approval"
        ? "pending_approval"
        : "approved";
  const updated = await adapter.updateProposalStatus(
    ctx,
    proposal.id,
    nextStatus,
    { policyDecision: decision },
    { expectedStatus: "proposed" },
  );

  await audit(adapter, ctx, {
    caseId: proposal.caseId,
    proposalId: proposal.id,
    eventType: "policy_evaluated",
    actorType: "policy_engine",
    actorId: "osas-api",
    policyVersion: decision.policyVersion,
    detail: { decision: decision.decision, reasons: decision.reasons },
  }, opts.sink);

  const handoffs: HumanHandoff[] = [];

  if (decision.decision === "block") {
    const seen = new Set<string>();
    for (const reason of decision.reasons) {
      const mapping = HANDOFF_BY_REASON[reason.code];
      if (!mapping || seen.has(mapping.reason)) continue;
      seen.add(mapping.reason);
      const handoff = await adapter.createHandoff(ctx, {
        tenantId: ctx.tenantId,
        caseId: proposal.caseId,
        proposalId: proposal.id,
        reason: mapping.reason,
        notes: reason.message,
      });
      handoffs.push(handoff);
      await audit(adapter, ctx, {
        caseId: proposal.caseId,
        proposalId: proposal.id,
        eventType: "handoff_created",
        actorType: "policy_engine",
        actorId: "osas-api",
        policyVersion: decision.policyVersion,
        detail: { handoffId: handoff.id, reason: handoff.reason },
      }, opts.sink);
      if (mapping.event) {
        await audit(adapter, ctx, {
          caseId: proposal.caseId,
          proposalId: proposal.id,
          eventType: mapping.event,
          actorType: "policy_engine",
          actorId: "osas-api",
          policyVersion: decision.policyVersion,
          detail: { code: reason.code, message: reason.message },
        }, opts.sink);
      }
    }
    return { proposal: updated, decision, handoffs };
  }

  if (decision.decision === "require_approval") {
    // Fail-safe lifecycle: stamp the deadline derived from the policy's
    // approval.timeoutSeconds so read paths can report `expired` and decide
    // paths can refuse after the deadline (an undecided approval is denied).
    const requestedAt = new Date().toISOString();
    const expiresAt = resolveApprovalDeadline({ requestedAt }, policy);
    const approval = await adapter.createApproval(ctx, {
      tenantId: ctx.tenantId,
      proposalId: proposal.id,
      status: "pending",
      policyVersion: decision.policyVersion,
      requestedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      // RFC 0008: bind the approval to the exact action the approver saw
      // (pre-transform params). Re-verified at the execution boundary.
      actionDigest: computeActionDigest(proposal),
      updatedAt: requestedAt,
    });
    await audit(adapter, ctx, {
      caseId: proposal.caseId,
      proposalId: proposal.id,
      approvalId: approval.id,
      eventType: "approval_requested",
      actorType: "policy_engine",
      actorId: "osas-api",
      policyVersion: decision.policyVersion,
      detail: { reasons: decision.reasons },
    }, opts.sink);
    if (opts.onApprovalRequested) {
      await opts.onApprovalRequested(ctx, updated, approval).catch(() => undefined);
    }
    return { proposal: updated, decision, approval, handoffs };
  }

  return { proposal: updated, decision, handoffs };
}

export interface ExecutionOutcome {
  proposal: ActionProposal;
  execution: ExecutionResult;
  replayed: boolean;
  attempt?: ExecutionAttempt;
  receipt?: ExecutionReceipt;
  reconciliation?: ReconciliationTask;
}

// §5: execute an approved proposal through the engine + ExecutionStore.
// The engine is pure (in-memory transitions); persistence of the executing/
// terminal transitions and the §5 audit events are the API layer's job.
// When pgPool is provided (OSAS_STORAGE=postgres), the execution-record write
// and the terminal audit mirror commit in ONE transaction (withTransaction).
export async function runExecution(
  adapter: SupportAdapter,
  ctx: ToolContext,
  store: ExecutionStore,
  proposal: ActionProposal,
  opts: {
    sink?: AuditSink;
    pgPool?: Pool;
    mode?: ExecutionMode;
    attemptStore?: ExecutionAttemptStore;
    receiptStore?: ExecutionReceiptStore;
    reconciliationStore?: ReconciliationStore;
    /** RFC 0008: the decided approval authorizing this execution, when the
     * proposal came through the approval path. Its actionDigest is re-verified
     * against the proposal before anything executes. */
    approval?: Approval;
  } = {},
): Promise<ExecutionOutcome> {
  if (opts.mode === "proposal_only" || opts.mode === "shadow") {
    throw new ConflictError(
      "Proposal-only and Shadow modes are simulation-only; configure OSAS_EXECUTION_MODE=sandbox for synthetic execution",
    );
  }
  const stored = await store.get(ctx.tenantId, proposal.idempotencyKey);
  if (stored) {
    const attempts = opts.attemptStore ? await opts.attemptStore.list(ctx.tenantId, proposal.id) : [];
    const receipts = opts.receiptStore ? await opts.receiptStore.list(ctx.tenantId, proposal.id) : [];
    return {
      proposal,
      execution: stored.result,
      replayed: true,
      ...(attempts.at(-1) ? { attempt: attempts.at(-1) } : {}),
      ...(receipts.at(-1) ? { receipt: receipts.at(-1) } : {}),
    };
  }
  if (proposal.status !== "approved") {
    throw new ConflictError(
      `Proposal ${proposal.id} is "${proposal.status}"; only approved proposals can be executed`,
    );
  }

  // RFC 0008: verify the approval binds to this exact action BEFORE transforms —
  // the digest covers what the approver saw (pre-transform params). A mismatch
  // is audited once and refused; nothing transitions and the adapter is never
  // called.
  if (opts.approval?.actionDigest) {
    try {
      assertActionBinding(proposal, { actionDigest: opts.approval.actionDigest });
    } catch (err) {
      await audit(adapter, ctx, {
        caseId: proposal.caseId,
        proposalId: proposal.id,
        approvalId: opts.approval.id,
        eventType: "action_binding_mismatch_blocked",
        actorType: "system",
        actorId: "osas-api",
        policyVersion: opts.approval.policyVersion,
        detail: { code: ACTION_BINDING_MISMATCH, approvalId: opts.approval.id },
      }, opts.sink);
      throw err;
    }
  }

  // §4 step 11: apply the decision's param transforms (e.g. PII redaction)
  // BEFORE the attempt is created, so the request hash, receipt, and audit
  // trail cover exactly what the adapter receives. executeProposal re-applies
  // them defensively — redaction is idempotent.
  const { params: transformedParams, applied } = applyParamTransforms(
    proposal.params,
    proposal.policyDecision?.transforms,
  );
  const effectiveProposal =
    applied.length > 0 ? { ...proposal, params: transformedParams } : proposal;

  const attempt = opts.attemptStore
    ? await opts.attemptStore.create(
        createExecutionAttempt(effectiveProposal, opts.mode ?? "shadow", { id: `attempt_${randomUUID()}` }),
      )
    : undefined;
  if (attempt) {
    await audit(adapter, ctx, {
      caseId: proposal.caseId,
      proposalId: proposal.id,
      eventType: "execution_attempt_created",
      actorType: "system",
      actorId: "osas-api",
      detail: { attemptId: attempt.id, mode: attempt.mode, requestHash: attempt.requestHash },
    }, opts.sink);
  }

  await adapter.updateProposalStatus(ctx, proposal.id, "executing");
  await audit(adapter, ctx, {
    caseId: proposal.caseId,
    proposalId: proposal.id,
    eventType: "execution_started",
    actorType: "system",
    actorId: "osas-api",
    detail: {
      idempotencyKey: proposal.idempotencyKey,
      ...(applied.length > 0
        ? { transformsApplied: applied.map((t) => ({ path: t.path, op: t.op })) }
        : {}),
    },
  }, opts.sink);

  // The engine passes only { tenantId } to the executor; wrap the adapter so
  // executeAction still receives the full system ToolContext.
  const executor = {
    executeAction: (_executorCtx: { tenantId: string }, p: ActionProposal) =>
      adapter.executeAction(ctx, p),
  };

  // Applies the terminal proposal transition and §5 audit events; `sink`
  // mirrors the audit stream (transaction-bound when postgres-backed).
  const finish = async (
    outcome: { proposal: ActionProposal; execution: ExecutionResult },
    sink?: AuditSink,
  ): Promise<{ proposal: ActionProposal; receipt?: ExecutionReceipt; reconciliation?: ReconciliationTask }> => {
    const persisted = await adapter.updateProposalStatus(ctx, proposal.id, outcome.proposal.status);
    const receipt =
      attempt && opts.receiptStore
        ? await opts.receiptStore.create(
            createExecutionReceipt(attempt, outcome.execution, { id: `receipt_${randomUUID()}` }),
          )
        : undefined;
    let reconciliation: ReconciliationTask | undefined;
    if (attempt && opts.attemptStore) {
      await opts.attemptStore.create({
        ...attempt,
        status: outcome.execution.status,
        ...(outcome.execution.providerRequestId
          ? { providerRequestId: outcome.execution.providerRequestId }
          : {}),
        finishedAt: new Date().toISOString(),
      });
    }
    if (attempt && outcome.execution.status === "uncertain" && opts.reconciliationStore) {
      reconciliation = await opts.reconciliationStore.create(
        createReconciliationTask(attempt, outcome.execution, { id: `recon_${randomUUID()}` }),
      );
    }
    const base = {
      caseId: proposal.caseId,
      proposalId: proposal.id,
      actorType: "system" as const,
      actorId: "osas-api",
    };
    if (outcome.execution.status === "succeeded") {
      await audit(adapter, ctx, { ...base, eventType: "execution_succeeded", detail: { ...outcome.execution, ...(receipt ? { receiptId: receipt.id } : {}) } }, sink);
    } else if (outcome.execution.status === "failed") {
      await audit(adapter, ctx, { ...base, eventType: "execution_failed", detail: { ...outcome.execution, ...(receipt ? { receiptId: receipt.id } : {}) } }, sink);
    } else {
      // uncertain: never auto-retry — park + open reconciliation + handoff.
      await audit(adapter, ctx, { ...base, eventType: "execution_uncertain", detail: { ...outcome.execution, ...(receipt ? { receiptId: receipt.id } : {}) } }, sink);
      await audit(adapter, ctx, { ...base, eventType: "reconciliation_opened", detail: { idempotencyKey: proposal.idempotencyKey, ...(reconciliation ? { reconciliationId: reconciliation.id } : {}) } }, sink);
      const handoff = await adapter.createHandoff(ctx, {
        tenantId: ctx.tenantId,
        caseId: proposal.caseId,
        proposalId: proposal.id,
        reason: "external_uncertain",
        notes: outcome.execution.detail,
      });
      await audit(adapter, ctx, {
        ...base,
        eventType: "handoff_created",
        detail: { handoffId: handoff.id, reason: handoff.reason },
      }, sink);
    }
    return { proposal: persisted, ...(receipt ? { receipt } : {}), ...(reconciliation ? { reconciliation } : {}) };
  };

  if (opts.pgPool) {
    const transactionResult = await withTransaction(opts.pgPool, async (client) => {
      // The claim runs on the POOL (its own auto-commit statement), so the
      // reservation is durable before the adapter call; the terminal record
      // and mirrored audit events still commit in this one transaction.
      const out = await executeProposal(effectiveProposal, executor, new PostgresExecutionStore(client, opts.pgPool));
      const finished = await finish(out, {
        append: (event) => new PostgresAuditStore(client).append(event),
      });
      return { outcome: out, ...finished };
    });
    return {
      proposal: transactionResult.proposal,
      execution: transactionResult.outcome.execution,
      replayed: false,
      ...(transactionResult.receipt ? { receipt: transactionResult.receipt } : {}),
      ...(transactionResult.reconciliation ? { reconciliation: transactionResult.reconciliation } : {}),
      ...(attempt
        ? {
            attempt: {
              ...attempt,
              status: transactionResult.outcome.execution.status,
              finishedAt: new Date().toISOString(),
            },
          }
        : {}),
    };
  }

  const outcome = await executeProposal(effectiveProposal, executor, store);
  const finished = await finish(outcome, opts.sink);
  return {
    proposal: finished.proposal,
    execution: outcome.execution,
    replayed: false,
    ...(attempt
      ? { attempt: { ...attempt, status: outcome.execution.status, finishedAt: new Date().toISOString() } }
      : {}),
    ...(finished.receipt ? { receipt: finished.receipt } : {}),
    ...(finished.reconciliation ? { reconciliation: finished.reconciliation } : {}),
  };
}

// §5 reconcile: reconciliation_required -> executed|failed + reconciliation_resolved.
export async function runReconcile(
  adapter: SupportAdapter,
  ctx: ToolContext,
  proposal: ActionProposal,
  outcome: "succeeded" | "failed",
  note?: string,
  sink?: AuditSink,
  reconciliationStore?: ReconciliationStore,
): Promise<ActionProposal> {
  const resolved = reconcile(proposal, outcome); // throws ReconcileStatusError -> 409
  const updated = await adapter.updateProposalStatus(ctx, proposal.id, resolved.status);
  await audit(adapter, ctx, {
    caseId: proposal.caseId,
    proposalId: proposal.id,
    eventType: "reconciliation_resolved",
    actorType: "human",
    actorId: ctx.principal.actorId,
    detail: { outcome, note },
  }, sink);
  if (reconciliationStore) {
    const tasks = await reconciliationStore.list(ctx.tenantId, "open");
    const task = tasks.find((candidate) => candidate.proposalId === proposal.id);
    if (task) await reconciliationStore.resolve(task, ctx.principal.actorId);
  }
  return updated;
}

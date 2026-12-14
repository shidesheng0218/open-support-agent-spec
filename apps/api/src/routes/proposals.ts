import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  AdapterIdempotencyConflictError,
  requireAdapterCapability,
  type SupportAdapter,
  type ToolContext,
} from "@osas/adapter";
import type { Capability, ActionProposal, ProposalStatus } from "@osas/core";
import { deepEqual } from "@osas/policy-engine";
import { SPEC_VERSION, SchemaInvalidError, ConflictError } from "../plugins.js";
import { audit, resolveActivePolicy, runEvaluation, runExecution, runReconcile } from "../domain.js";
import { PROPOSAL_SCHEMA, ctxFor, systemCtxFor, validateSchema } from "./basic.js";
import { requireRole } from "../auth.js";
import { syncAfterSalesCaseStatus } from "./after-sales.js";

/** Capability required to propose a given actionType (v0.1.1). */
const PROPOSE_CAPABILITY: Partial<Record<ActionProposal["actionType"], Capability>> = {
  refund: "ecommerce.refund.propose",
  credit_apply: "saas.credit.propose",
};

/** Capability required to execute a given actionType (v0.1.1). */
const EXECUTE_CAPABILITY: Partial<Record<ActionProposal["actionType"], Capability>> = {
  refund: "ecommerce.refund.execute",
};

type ProposalInput = Omit<ActionProposal, "id" | "specVersion" | "status" | "createdAt" | "updatedAt">;

async function serializeProposalRequest<T>(
  tails: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  tails.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

async function findProposalReplay(
  adapter: SupportAdapter,
  ctx: ToolContext,
  input: ProposalInput,
): Promise<ActionProposal | undefined> {
  const existing = (await adapter.listProposals(ctx, {})).find(
    (proposal) => proposal.idempotencyKey === input.idempotencyKey,
  );
  if (!existing) return undefined;
  const content = (proposal: ActionProposal | ProposalInput) => ({
    caseId: proposal.caseId,
    profile: proposal.profile,
    actionType: proposal.actionType,
    reasonCode: proposal.reasonCode,
    params: proposal.params,
    amount: proposal.amount ?? null,
    evidenceIds: proposal.evidenceIds,
  });
  if (!deepEqual(content(existing), content(input))) {
    throw new ConflictError(
      `idempotencyKey '${input.idempotencyKey}' was already used with different proposal content`,
    );
  }
  return existing;
}

export async function proposalRoutes(app: FastifyInstance): Promise<void> {
  const adapter: SupportAdapter = app.adapter;
  const proposalRequestTails = new Map<string, Promise<void>>();

  app.get("/v1/proposals", async (req) => {
    const q = req.query as { caseId?: string; status?: ProposalStatus };
    return adapter.listProposals(ctxFor(req), { caseId: q.caseId, status: q.status });
  });

  app.get("/v1/proposals/:id", async (req) => {
    const { id } = req.params as { id: string };
    return adapter.getProposal(ctxFor(req), id);
  });

  app.post("/v1/proposals", async (req, reply) => {
    // P0-1 fix: verify the caller has permission to create proposals
    const principal = requireRole(req, "policy_admin", "support_agent");
    const ctx = ctxFor(req);
    await requireAdapterCapability(adapter, ctx, "proposal.write");
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new SchemaInvalidError([{ message: "body must be an ActionProposal object" }]);
    }
    const actionCapability = PROPOSE_CAPABILITY[body.actionType as ActionProposal["actionType"]];
    if (actionCapability) await requireAdapterCapability(adapter, ctx, actionCapability);
    const now = new Date().toISOString();
    const candidate: Record<string, unknown> = {
      ...body,
      id: `prop_unvalidated_${randomUUID()}`,
      specVersion: SPEC_VERSION,
      tenantId: ctx.tenantId,
      requestedPermission: "request-approval",
      requestedBy: { actorType: "human", actorId: principal.actorId },
      status: "proposed",
      createdAt: now,
      updatedAt: now,
    };
    delete candidate.policyDecision;
    const result = await validateSchema(PROPOSAL_SCHEMA, candidate);
    if (!result.valid) throw new SchemaInvalidError(result.errors);
    const input = {
      tenantId: candidate.tenantId,
      caseId: candidate.caseId,
      profile: candidate.profile,
      actionType: candidate.actionType,
      reasonCode: candidate.reasonCode,
      params: candidate.params,
      requestedPermission: candidate.requestedPermission,
      requestedBy: candidate.requestedBy,
      amount: candidate.amount,
      evidenceIds: candidate.evidenceIds,
      idempotencyKey: candidate.idempotencyKey,
    } as ProposalInput;

    return serializeProposalRequest(
      proposalRequestTails,
      JSON.stringify([ctx.tenantId, input.idempotencyKey]),
      async () => {
        const existing = await findProposalReplay(adapter, ctx, input);
        if (existing) return reply.code(200).send({ ...existing, replayed: true });

        let proposal: ActionProposal;
        try {
          proposal = await adapter.createActionProposal(ctx, input);
        } catch (err) {
          if (
            err instanceof AdapterIdempotencyConflictError ||
            (err as { name?: string }).name === "AdapterIdempotencyConflictError"
          ) {
            const replay = await findProposalReplay(adapter, ctx, input);
            if (replay) return reply.code(200).send({ ...replay, replayed: true });
          }
          throw err;
        }
        await audit(adapter, ctx, {
          caseId: proposal.caseId,
          proposalId: proposal.id,
          eventType: "proposal_created",
          actorType: "system",
          actorId: "osas-api",
          detail: { actionType: proposal.actionType, requestedBy: proposal.requestedBy },
        }, app.auditStore);
        return reply.code(201).send(proposal);
      },
    );
  });

  app.post("/v1/proposals/:id/evaluate", async (req) => {
    requireRole(req, "support_agent", "policy_admin");
    const ctx = ctxFor(req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { injectionSuspected?: boolean };
    const proposal = await adapter.getProposal(ctx, id);
    const policy = await resolveActivePolicy(adapter, app.policyStore, ctx, ctx.tenantId);
    const outcome = await runEvaluation(adapter, ctx, proposal, {
      ...(body.injectionSuspected === true ? { injectionSuspected: true } : {}),
      policy,
      sink: app.auditStore,
      ...(app.slackApprovals ? { onApprovalRequested: app.slackApprovals.notify } : {}),
    });
    return { proposal: outcome.proposal, decision: outcome.decision };
  });

  app.post("/v1/proposals/:id/execute", async (req) => {
    requireRole(req, "policy_admin");
    const ctx = ctxFor(req);
    const { id } = req.params as { id: string };
    if (app.executionMode.mode !== "sandbox") {
      throw new ConflictError(
        "Proposal-only and Shadow modes are simulation-only; configure sandbox for synthetic execution",
      );
    }
    const proposal = await adapter.getProposal(ctx, id);
    const actionCapability = EXECUTE_CAPABILITY[proposal.actionType];
    if (actionCapability) await requireAdapterCapability(adapter, ctx, actionCapability);
    // Shadow Mode (Milestone 3): a proposal under shadow review can never be
    // marked executed by the runtime — the human outcome is the final record.
    const shadowRuns = await app.shadowRunStore.list(ctx.tenantId, { proposalId: id });
    if (shadowRuns.length > 0) {
      throw new ConflictError(
        `Proposal ${id} has ${shadowRuns.length} ShadowRun(s); in Shadow Mode its outcome is ` +
          "written by human review (POST /v1/shadow-runs/:id/review), never by execution",
      );
    }
    await syncAfterSalesCaseStatus(app, ctx.tenantId, proposal.id, "executing");
    // RFC 0008: when the proposal came through the approval path, bind the
    // execution to the approved action digest.
    const approvals = await adapter.listApprovals(ctx, {});
    const bindingApproval = approvals.find(
      (a) => a.proposalId === proposal.id && a.status === "approved",
    );
    const outcome = await runExecution(adapter, systemCtxFor(req), app.executionStore, proposal, {
      sink: app.auditStore,
      mode: app.executionMode.mode,
      attemptStore: app.executionAttemptStore,
      receiptStore: app.executionReceiptStore,
      reconciliationStore: app.reconciliationStore,
      ...(bindingApproval ? { approval: bindingApproval } : {}),
      ...(app.pgPool ? { pgPool: app.pgPool } : {}),
    });
    await syncAfterSalesCaseStatus(
      app,
      ctx.tenantId,
      proposal.id,
      outcome.execution.status === "succeeded"
        ? "resolved"
        : outcome.execution.status === "uncertain"
          ? "reconciliation_required"
          : "blocked",
    );
    return {
      proposal: outcome.proposal,
      execution: outcome.execution,
      replayed: outcome.replayed,
      ...(outcome.attempt ? { attempt: outcome.attempt } : {}),
      ...(outcome.receipt ? { receipt: outcome.receipt } : {}),
      ...(outcome.reconciliation ? { reconciliation: outcome.reconciliation } : {}),
    };
  });

  app.post("/v1/proposals/:id/reconcile", async (req) => {
    requireRole(req, "policy_admin");
    const ctx = ctxFor(req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { outcome?: string; note?: string };
    if (body.outcome !== "succeeded" && body.outcome !== "failed") {
      throw new SchemaInvalidError([{ message: 'body must be { outcome: "succeeded" | "failed", note? }' }]);
    }
    const proposal = await adapter.getProposal(ctx, id);
    const resolved = await runReconcile(
      adapter,
      ctx,
      proposal,
      body.outcome,
      body.note,
      app.auditStore,
      app.reconciliationStore,
    );
    await syncAfterSalesCaseStatus(app, ctx.tenantId, proposal.id, body.outcome === "succeeded" ? "resolved" : "blocked");
    return resolved;
  });
}

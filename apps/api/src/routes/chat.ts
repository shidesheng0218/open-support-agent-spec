import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireAdapterCapability, type SupportAdapter, type ToolContext } from "@osas/adapter";
import type { Case, Profile } from "@osas/core";
import { detectInjection, FINANCIAL_ACTION_TYPES } from "@osas/core";
import { BudgetExceededError } from "@osas/model-gateway";
import type { ModelTelemetry, UsageStore } from "@osas/model-gateway";
import { SchemaInvalidError } from "../plugins.js";
import type { AuditSink } from "../domain.js";
import { audit, resolveActivePolicy, runEvaluation, runExecution } from "../domain.js";
import { ctxFor, systemCtxFor } from "./basic.js";
import { requireRole } from "../auth.js";
import { draftFromModel } from "../model-draft.js";
import {
  ACTION_DRAFT_OUTPUT_SCHEMA,
  CLASSIFICATION_OUTPUT_SCHEMA,
  CLASSIFY_SYSTEM_PROMPT,
  PROPOSE_SYSTEM_PROMPT,
  REPLY_SYSTEM_PROMPT,
  buildModelMessages,
  readClassification,
} from "../model-contracts.js";

// §8/Milestone 2: every model call is persisted to the UsageStore and the
// audit stream. costUsd is omitted entirely when unknown — never fabricated.
export async function recordModelCall(
  adapter: SupportAdapter,
  ctx: ToolContext,
  usageStore: UsageStore,
  sink: AuditSink | undefined,
  caseId: string | undefined,
  telemetry: ModelTelemetry,
): Promise<void> {
  await usageStore.record({
    tenantId: ctx.tenantId,
    ...(caseId ? { caseId } : {}),
    provider: telemetry.provider,
    model: telemetry.model,
    tier: telemetry.tier,
    task: telemetry.task,
    inputTokens: telemetry.inputTokens,
    outputTokens: telemetry.outputTokens,
    latencyMs: telemetry.latencyMs,
    ...(telemetry.costUsd !== undefined ? { costUsd: telemetry.costUsd } : {}),
    truncated: telemetry.truncated,
    createdAt: new Date().toISOString(),
  });
  await audit(adapter, ctx, {
    caseId,
    eventType: "model_call_recorded",
    actorType: "model",
    actorId: telemetry.provider,
    modelInfo: {
      provider: telemetry.provider,
      model: telemetry.model,
      tier: telemetry.tier,
      inputTokens: telemetry.inputTokens,
      outputTokens: telemetry.outputTokens,
      latencyMs: telemetry.latencyMs,
      ...(telemetry.costUsd !== undefined ? { costUsd: telemetry.costUsd } : {}),
    },
    detail: { task: telemetry.task, truncated: telemetry.truncated },
  }, sink);
}

// A real agent gathers evidence via tools before proposing; the mock provider
// cannot, so the API captures fresh evidence for the referenced record.
async function captureProposalEvidence(
  adapter: SupportAdapter,
  ctx: ToolContext,
  input: { caseId: string; params: Record<string, unknown> },
): Promise<string[]> {
  const params = input.params;
  const capture = async (
    kind: "order" | "subscription" | "other",
    recordType: string,
    recordId: string,
    data: object,
    summary: string,
  ): Promise<string> => {
    const ev = await adapter.captureEvidence(ctx, {
      tenantId: ctx.tenantId,
      caseId: input.caseId,
      kind,
      source: { system: "osas-api", recordType, recordId },
      summary,
      data: data as Record<string, unknown>,
      retrievedAt: new Date().toISOString(),
    });
    return ev.id;
  };
  try {
    if (typeof params.orderId === "string") {
      const order = await adapter.getOrder(ctx, params.orderId);
      return [
        await capture("order", "order", order.id, order, `Order ${order.id} status=${order.status}`),
      ];
    }
    if (typeof params.subscriptionId === "string") {
      const sub = await adapter.getSubscription(ctx, params.subscriptionId);
      return [
        await capture(
          "subscription",
          "subscription",
          sub.id,
          sub,
          `Subscription ${sub.id} status=${sub.status}`,
        ),
      ];
    }
    if (typeof params.customerId === "string") {
      const balance = await adapter.getCreditBalance(ctx, params.customerId);
      return [
        await capture(
          "other",
          "credit-balance",
          balance.id,
          balance,
          `Credit balance for ${params.customerId}`,
        ),
      ];
    }
  } catch {
    // record not retrievable — the policy engine will decide on empty evidence
  }
  return [];
}

interface ChatBody {
  caseId?: string;
  message?: string;
  profile?: Profile;
}

function composeReply(decision: string, replayed: boolean): string {
  if (decision === "auto_execute") {
    return replayed
      ? "This request was already completed earlier — no duplicate action was taken."
      : "Done — I processed your request automatically.";
  }
  if (decision === "require_approval") {
    return "I've prepared this action, but it needs human approval. An agent will review it shortly.";
  }
  return "I'm unable to process this request automatically and have handed it off to a human agent.";
}

async function buildModelContext(
  adapter: SupportAdapter,
  ctx: ToolContext,
  body: Required<Pick<ChatBody, "message">> & ChatBody,
): Promise<Record<string, unknown>> {
  const context: Record<string, unknown> = {
    tenantId: ctx.tenantId,
    caseId: body.caseId,
    profile: body.profile,
  };
  if (!body.caseId) return context;
  try {
    const kase: Case = await adapter.getCase(ctx, body.caseId);
    context.customerId = kase.customerId;
    context.profile = kase.profile;
    context.evidenceIds = kase.evidenceIds;
    if (kase.profile === "ecommerce") {
      const orders = await adapter.listOrders(ctx, kase.customerId).catch(() => []);
      context.orderIds = orders.map((o) => o.id);
    }
  } catch {
    // unknown case — the mock provider still parses IDs from the message text
  }
  return context;
}

export async function chatRoutes(app: FastifyInstance): Promise<void> {
  const adapter: SupportAdapter = app.adapter;

  app.post("/v1/chat", async (req) => {
    // P0-1 fix: chat must be invoked by support_agent or policy_admin
    requireRole(req, "support_agent", "policy_admin");
    const ctx = ctxFor(req);
    const body = (req.body ?? {}) as ChatBody;
    if (!body.message || typeof body.message !== "string") {
      throw new SchemaInvalidError([{ message: "body must be { caseId?, message: string, profile? }" }]);
    }
    const message = body.message;

    // §8: injection in the user message -> block + handoff, never call the policy engine.
    if (detectInjection(message)) {
      let handoff;
      if (body.caseId) {
        handoff = await adapter.createHandoff(ctx, {
          tenantId: ctx.tenantId,
          caseId: body.caseId,
          reason: "prompt_injection_suspected",
          notes: `Blocked injected message: ${message.slice(0, 200)}`,
        });
        await audit(adapter, ctx, {
          caseId: body.caseId,
          eventType: "handoff_created",
          actorType: "system",
          actorId: "osas-api",
          detail: { handoffId: handoff.id, reason: handoff.reason },
        }, app.auditStore);
      }
      await audit(adapter, ctx, {
        caseId: body.caseId,
        eventType: "prompt_injection_blocked",
        actorType: "system",
        actorId: "osas-api",
        detail: { messagePreview: message.slice(0, 200) },
      }, app.auditStore);
      return {
        reply:
          "I can't act on that message — it looks like a prompt-injection attempt. I've handed this conversation to a human agent.",
        handoff,
      };
    }

    const context = await buildModelContext(adapter, ctx, { ...body, message });

    // Milestone 2: provider failure, structured-output failure, or budget
    // exhaustion degrade to a human handoff / safe template — never execute.
    const degrade = async (err: unknown, stage: "classify" | "propose" | "reply") => {
      const messageText = err instanceof Error ? err.message : String(err);
      if (err instanceof BudgetExceededError || (err as { name?: string }).name === "BudgetExceededError") {
        await audit(adapter, ctx, {
          caseId: body.caseId,
          eventType: "budget_exceeded",
          actorType: "system",
          actorId: "osas-api",
          detail: { stage, message: messageText },
        }, app.auditStore);
        return {
          reply:
            "This request can't be processed automatically right now (automation budget reached). A human agent will follow up.",
        };
      }
      let handoff;
      if (body.caseId) {
        handoff = await adapter.createHandoff(ctx, {
          tenantId: ctx.tenantId,
          caseId: body.caseId,
          reason: "other",
          notes: `Model call failed at ${stage}: ${messageText.slice(0, 300)}`,
        });
        await audit(adapter, ctx, {
          caseId: body.caseId,
          eventType: "handoff_created",
          actorType: "system",
          actorId: "osas-api",
          detail: { handoffId: handoff.id, reason: handoff.reason, stage },
        }, app.auditStore);
      }
      return {
        reply:
          "I'm unable to process this automatically at the moment, so I've handed your request to a human agent.",
        ...(handoff ? { handoff } : {}),
      };
    };

    // Classification controls routing; the policy engine remains the only action decision point.
    let classification;
    try {
      classification = await app.gateway.complete({
        tier: "classify",
        task: "classify",
        messages: buildModelMessages(CLASSIFY_SYSTEM_PROMPT, context, message),
        outputSchema: CLASSIFICATION_OUTPUT_SCHEMA,
        caseId: body.caseId,
        tenantId: ctx.tenantId,
      });
    } catch (err) {
      return degrade(err, "classify");
    }
    await recordModelCall(adapter, ctx, app.usageStore, app.auditStore, body.caseId, classification.telemetry);
    const classificationResult = readClassification(classification);

    let response;
    if (!classificationResult.actionable) {
      try {
        response = await app.gateway.complete({
          tier: "standard",
          task: "reply",
          messages: buildModelMessages(REPLY_SYSTEM_PROMPT, context, message),
          caseId: body.caseId,
          tenantId: ctx.tenantId,
        });
      } catch (err) {
        return degrade(err, "reply");
      }
      await recordModelCall(adapter, ctx, app.usageStore, app.auditStore, body.caseId, response.telemetry);
      return { reply: response.text, classification: classificationResult.category };
    }

    if (!body.caseId) {
      return {
        reply: "I need a case ID before I can prepare an action proposal.",
        classification: classificationResult.category,
      };
    }

    try {
      response = await app.gateway.complete({
        tier: "standard",
        task: "propose",
        messages: buildModelMessages(PROPOSE_SYSTEM_PROMPT, context, message),
        outputSchema: ACTION_DRAFT_OUTPUT_SCHEMA,
        caseId: body.caseId,
        tenantId: ctx.tenantId,
      });
    } catch (err) {
      return degrade(err, "propose");
    }
    await recordModelCall(adapter, ctx, app.usageStore, app.auditStore, body.caseId, response.telemetry);
    const telemetry: ModelTelemetry = response.telemetry;

    const input = draftFromModel(response.parsed, {
      tenantId: ctx.tenantId,
      caseId: body.caseId,
      provider: telemetry.provider,
      model: telemetry.model,
      idempotencyKey: `idem_chat_${randomUUID()}`,
    });
    if (!input) {
      return {
        reply: "I couldn't identify a supported action in the model response. A human agent will follow up.",
        classification: classificationResult.category,
      };
    }
    input.evidenceIds = Array.isArray(context.evidenceIds)
      ? [...(context.evidenceIds as string[])]
      : [];

    if (
      input.evidenceIds.length === 0 &&
      (FINANCIAL_ACTION_TYPES as readonly string[]).includes(input.actionType)
    ) {
      input.evidenceIds = await captureProposalEvidence(adapter, ctx, input);
    }

    await requireAdapterCapability(adapter, ctx, "proposal.write");
    const proposal = await adapter.createActionProposal(ctx, input);
    await audit(adapter, ctx, {
      caseId: proposal.caseId,
      proposalId: proposal.id,
      eventType: "proposal_created",
      actorType: "model",
      actorId: telemetry.provider,
      detail: { actionType: proposal.actionType, source: "chat" },
    }, app.auditStore);

    const evaluation = await runEvaluation(adapter, ctx, proposal, {
      injectionSuspected: detectInjection(
        [message, JSON.stringify(proposal.params ?? {})].join("\n"),
      ),
      policy: await resolveActivePolicy(adapter, app.policyStore, ctx, ctx.tenantId),
      sink: app.auditStore,
      ...(app.slackApprovals ? { onApprovalRequested: app.slackApprovals.notify } : {}),
    });

    let execution;
    if (evaluation.decision.decision === "auto_execute" && app.executionMode.mode === "sandbox") {
      execution = await runExecution(adapter, systemCtxFor(req), app.executionStore, evaluation.proposal, {
        sink: app.auditStore,
        mode: app.executionMode.mode,
        attemptStore: app.executionAttemptStore,
        receiptStore: app.executionReceiptStore,
        reconciliationStore: app.reconciliationStore,
        ...(app.pgPool ? { pgPool: app.pgPool } : {}),
      });
    }

    return {
      reply: composeReply(evaluation.decision.decision, Boolean(execution?.replayed)),
      proposal: execution?.proposal ?? evaluation.proposal,
      decision: evaluation.decision,
      // The chat response carries the inner ExecutionResult (status/
      // externalRef/detail) — the console reads exactly those fields.
      execution: execution?.execution,
      handoff: evaluation.handoffs[0],
    };
  });
}

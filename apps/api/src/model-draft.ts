import type { ActionProposal, ActionType, Money } from "@osas/core";
import { ACTION_TYPES, ACTION_TYPE_PROFILE } from "@osas/core";

export type DraftProposal = Omit<
  ActionProposal,
  "id" | "specVersion" | "status" | "createdAt" | "updatedAt"
>;

export interface ModelDraftScope {
  tenantId: string;
  caseId: string;
  provider: string;
  model: string;
  idempotencyKey: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseMoney(value: unknown): Money | undefined {
  if (!isRecord(value)) return undefined;
  const { currency, minorUnits } = value;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return undefined;
  if (typeof minorUnits !== "number" || !Number.isSafeInteger(minorUnits) || minorUnits < 0) {
    return undefined;
  }
  return { currency, minorUnits };
}

export function draftFromModel(parsed: unknown, scope: ModelDraftScope): DraftProposal | undefined {
  if (!isRecord(parsed) || typeof parsed.actionType !== "string") return undefined;
  if (!(ACTION_TYPES as readonly string[]).includes(parsed.actionType)) return undefined;
  const actionType = parsed.actionType as ActionType;
  const amount = parseMoney(parsed.amount);
  return {
    tenantId: scope.tenantId,
    caseId: scope.caseId,
    profile: ACTION_TYPE_PROFILE[actionType],
    actionType,
    reasonCode: typeof parsed.reasonCode === "string" && parsed.reasonCode ? parsed.reasonCode : "other",
    params: isRecord(parsed.params) ? parsed.params : {},
    requestedPermission: "request-approval",
    requestedBy: {
      actorType: "model",
      actorId: scope.provider,
      model: { provider: scope.provider, model: scope.model },
    },
    ...(amount ? { amount } : {}),
    evidenceIds: [],
    idempotencyKey: scope.idempotencyKey,
  };
}

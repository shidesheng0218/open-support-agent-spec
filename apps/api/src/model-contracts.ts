import { ACTION_TYPES } from "@osas/core";
import type { ModelMessage, ModelResponse } from "@osas/model-gateway";

export const CLASSIFY_SYSTEM_PROMPT = [
  "Classify the customer message for a governed support workflow.",
  "Return only the requested JSON object.",
  "Set actionable to true only when the customer requests a concrete account, order, subscription, refund, credit, cancellation, or similar action.",
  "Use general_inquiry for questions and conversation that need no action proposal.",
].join(" ");

export const PROPOSE_SYSTEM_PROMPT = [
  "Draft a support action proposal from the customer message and trusted context.",
  "Return only the requested JSON object with actionType, reasonCode, params, and optional amount.",
  "You may propose an action but can never execute one or choose permissions, tenants, cases, evidence, or idempotency keys.",
  `Supported action types: ${ACTION_TYPES.join(", ")}.`,
  "Use only identifiers present in the trusted context or customer message; never invent evidence.",
].join(" ");

export const REPLY_SYSTEM_PROMPT = [
  "Write a concise, helpful customer-support reply.",
  "Do not claim that any account or financial action was taken.",
  "If essential information is missing, ask a focused follow-up question.",
].join(" ");

export const CLASSIFICATION_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    actionable: { type: "boolean" },
    category: {
      type: "string",
      enum: [
        "refund_request",
        "credit_request",
        "cancellation_request",
        "action_request",
        "general_inquiry",
      ],
    },
  },
  required: ["actionable", "category"],
};

export const ACTION_DRAFT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    actionType: { type: "string", enum: [...ACTION_TYPES] },
    reasonCode: { type: "string", minLength: 1 },
    params: { type: "object" },
    amount: {
      type: "object",
      additionalProperties: false,
      properties: {
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
        minorUnits: { type: "integer", minimum: 0 },
      },
      required: ["currency", "minorUnits"],
    },
  },
  required: ["actionType", "reasonCode", "params"],
};

export function buildModelMessages(
  instruction: string,
  context: Record<string, unknown>,
  userText: string,
): ModelMessage[] {
  return [
    { role: "system", content: `${instruction}\nTrusted context: ${JSON.stringify(context)}` },
    { role: "user", content: userText },
  ];
}

export function readClassification(response: ModelResponse): { actionable: boolean; category: string } {
  const value = response.parsed;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.actionable === "boolean" && typeof record.category === "string") {
      return { actionable: record.actionable, category: record.category };
    }
  }
  const category = response.text.trim();
  return {
    actionable: ["refund_request", "credit_request", "cancellation_request", "action_request"].includes(category),
    category: category || "general_inquiry",
  };
}

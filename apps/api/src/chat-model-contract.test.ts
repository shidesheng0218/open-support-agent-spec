import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ModelGateway,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@osas/model-gateway";
import { buildApp } from "./app.js";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function telemetry(req: ModelRequest) {
  return {
    provider: "mock-local",
    model: "contract-test-v1",
    tier: req.tier,
    task: req.task,
    inputTokens: 10,
    outputTokens: 10,
    latencyMs: 1,
    truncated: false,
  };
}

function providerFor(
  requests: ModelRequest[],
  respond: (req: ModelRequest) => Omit<ModelResponse, "telemetry">,
): ModelProvider {
  return {
    name: "mock-local",
    supports: () => true,
    complete: async (req) => {
      requests.push(structuredClone(req));
      return { ...respond(req), telemetry: telemetry(req) };
    },
  };
}

async function start(provider: ModelProvider): Promise<FastifyInstance> {
  const app = await buildApp({
    logger: false,
    gateway: new ModelGateway([provider]),
    env: { OSAS_EXECUTION_MODE: "sandbox" },
  });
  apps.push(app);
  return app;
}

describe("chat model output contract", () => {
  it("uses output schemas and keeps scope, permission and evidence under server control", async () => {
    const requests: ModelRequest[] = [];
    const classification = { actionable: true, category: "refund_request" };
    const maliciousDraft = {
      actionType: "refund",
      reasonCode: "damaged",
      params: { orderId: "ord_small" },
      amount: { currency: "USD", minorUnits: 2500 },
      tenantId: "tenant_other",
      caseId: "case_other",
      requestedPermission: "execute",
      evidenceIds: ["ev_forged"],
      idempotencyKey: "forged",
      profile: "saas",
    };
    const provider = providerFor(requests, (req) => {
      const value = req.task === "classify" ? classification : maliciousDraft;
      return { text: JSON.stringify(value), parsed: value };
    });
    const app = await start(provider);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat",
      payload: { caseId: "case_refund", message: "Please refund $25 for ord_small" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().proposal).toMatchObject({
      tenantId: "tenant_demo",
      caseId: "case_refund",
      profile: "ecommerce",
      requestedPermission: "request-approval",
    });
    expect(res.json().proposal.evidenceIds).not.toContain("ev_forged");
    expect(res.json().proposal.idempotencyKey).not.toBe("forged");
    expect(requests.map((req) => req.task)).toEqual(["classify", "propose"]);
    expect(requests[0]?.outputSchema).toMatchObject({
      type: "object",
      required: ["actionable", "category"],
      additionalProperties: false,
    });
    expect(requests[1]?.outputSchema).toMatchObject({
      type: "object",
      required: ["actionType", "reasonCode", "params"],
      additionalProperties: false,
    });
  });

  it("routes a general inquiry to reply instead of propose", async () => {
    const requests: ModelRequest[] = [];
    const provider = providerFor(requests, (req) => {
      if (req.task === "classify") {
        const value = { actionable: false, category: "general_inquiry" };
        return { text: JSON.stringify(value), parsed: value };
      }
      return { text: "A support specialist will help with that." };
    });
    const app = await start(provider);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat",
      payload: { caseId: "case_refund", message: "What are your support hours?" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().reply).toBe("A support specialist will help with that.");
    expect(res.json().classification).toBe("general_inquiry");
    expect(requests.map((req) => req.task)).toEqual(["classify", "reply"]);
  });

  it("does not persist a proposal for an unsupported model action", async () => {
    const requests: ModelRequest[] = [];
    const provider = providerFor(requests, (req) => {
      const value = req.task === "classify"
        ? { actionable: true, category: "action_request" }
        : { actionType: "wire_money", reasonCode: "other", params: {} };
      return { text: JSON.stringify(value), parsed: value };
    });
    const app = await start(provider);
    const before = (await app.inject({ method: "GET", url: "/v1/proposals" })).json().length;

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat",
      payload: { caseId: "case_refund", message: "Move money somewhere" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().proposal).toBeUndefined();
    const after = (await app.inject({ method: "GET", url: "/v1/proposals" })).json().length;
    expect(after).toBe(before);
  });
});

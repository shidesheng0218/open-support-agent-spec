import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import pLimit from "p-limit";
import { buildApp } from "@osas/api/app";

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;

beforeEach(async () => {
  app = await buildApp({
    logger: false,
    env: { OSAS_EXECUTION_MODE: "shadow", SEED_DEMO: "true" },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

function headers(actorId = "stress-agent") {
  return {
    "x-osas-role": "support_agent",
    "x-osas-actor-id": actorId,
    "x-tenant-id": "tenant_demo",
  };
}

function proposalBody(sequence: number, idempotencyKey = `stress_${randomUUID()}`) {
  return {
    caseId: "case_refund",
    profile: "ecommerce",
    actionType: "refund",
    reasonCode: "damaged",
    params: { orderId: "ord_small", sequence },
    requestedPermission: "request-approval",
    requestedBy: { actorType: "human", actorId: "stress-agent" },
    amount: { currency: "USD", minorUnits: 2500 },
    evidenceIds: ["ev_ord_small"],
    idempotencyKey,
  };
}

async function create(body: Record<string, unknown>, actorId?: string) {
  return app.inject({
    method: "POST",
    url: "/v1/proposals",
    headers: headers(actorId),
    payload: body,
  });
}

describe("concurrent proposal handling", () => {
  it("creates all 50 distinct proposals without accepting partial failure", async () => {
    const limit = pLimit(50);
    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) => limit(() => create(proposalBody(i), `agent-${i}`))),
    );

    expect(responses.map((res) => res.statusCode)).toEqual(Array(50).fill(201));
    const ids = responses.map((res) => res.json().id as string);
    expect(new Set(ids).size).toBe(50);
  }, { timeout: 30_000 });

  it("creates exactly one proposal for concurrent requests with the same idempotency key", async () => {
    const body = proposalBody(1, `stress_replay_${randomUUID()}`);
    const [first, second] = await Promise.all([create(body), create(body)]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 201]);
    const payloads = [first.json(), second.json()];
    expect(new Set(payloads.map((payload) => payload.id)).size).toBe(1);
    expect(payloads.filter((payload) => payload.replayed === true)).toHaveLength(1);
    const proposals = (await app.inject({ method: "GET", url: "/v1/proposals" })).json() as Array<{
      idempotencyKey: string;
    }>;
    expect(proposals.filter((proposal) => proposal.idempotencyKey === body.idempotencyKey)).toHaveLength(1);
  });

  it("handles two bursts of 100 distinct proposals", async () => {
    const first = await Promise.all(
      Array.from({ length: 100 }, (_, i) => create(proposalBody(i))),
    );
    const second = await Promise.all(
      Array.from({ length: 100 }, (_, i) => create(proposalBody(i + 100))),
    );

    expect(first.every((res) => res.statusCode === 201)).toBe(true);
    expect(second.every((res) => res.statusCode === 201)).toBe(true);
  }, { timeout: 60_000 });

  it("keeps proposal creation latency bounded under concurrent load", async () => {
    const limit = pLimit(20);
    const latencies: number[] = [];
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, i) => limit(async () => {
        const started = Date.now();
        const response = await create(proposalBody(i));
        latencies.push(Date.now() - started);
        return response;
      })),
    );

    expect(responses.every((res) => res.statusCode === 201)).toBe(true);
    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!;
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    const p99 = latencies[Math.floor(latencies.length * 0.99)]!;
    expect(p50).toBeLessThan(100);
    expect(p95).toBeLessThan(500);
    expect(p99).toBeLessThan(2_000);
  }, { timeout: 60_000 });
});

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { ToolContext } from "@osas/adapter";
import { verifyAuditChain } from "@osas/policy-engine";
import { createPool } from "./pool.js";
import { migrate } from "./migrate.js";
import { PostgresSupportAdapter } from "./postgres-support-adapter.js";

const DATABASE_URL = process.env.DATABASE_URL;
const run = DATABASE_URL ? describe : describe.skip;

run("PostgresSupportAdapter concurrency", () => {
  let pool: Pool;
  let tenantId: string;
  let ctx: ToolContext;
  let first: PostgresSupportAdapter;
  let second: PostgresSupportAdapter;

  beforeAll(async () => {
    pool = createPool(DATABASE_URL!);
    await migrate(pool);
  }, 30_000);

  beforeEach(() => {
    tenantId = `tenant_adapter_${randomUUID()}`;
    ctx = {
      tenantId,
      principal: { actorType: "system", actorId: "adapter-concurrency-test", permission: "execute" },
    };
    first = new PostgresSupportAdapter(pool);
    second = new PostgresSupportAdapter(pool);
  });

  afterEach(async () => {
    await pool.query("DELETE FROM audit_events WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM proposals WHERE tenant_id = $1", [tenantId]);
    await pool.query("DELETE FROM tenants WHERE tenant_id = $1", [tenantId]);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("allocates one continuous hash chain across concurrent adapter instances", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? first : second).appendAuditEvent(ctx, {
        tenantId,
        eventType: "proposal_created",
        actorType: "system",
        actorId: "concurrency-test",
        detail: { sequence: i },
      })),
    );

    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    const events = await first.listAuditEvents(ctx, {});
    expect(events).toHaveLength(20);
    expect(events.map((event) => event.sequence)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(verifyAuditChain(events).intact).toBe(true);
  });

  it("does not collide IDs across instances when their clocks and counters match", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const input = (key: string) => ({
        tenantId,
        caseId: "case_concurrency",
        profile: "ecommerce" as const,
        actionType: "refund" as const,
        reasonCode: "damaged",
        params: { orderId: "ord_1" },
        requestedPermission: "request-approval" as const,
        requestedBy: { actorType: "system" as const, actorId: "concurrency-test" },
        amount: { currency: "USD", minorUnits: 100 },
        evidenceIds: [],
        idempotencyKey: key,
      });
      const one = await first.createActionProposal(ctx, input(randomUUID()));
      const two = await second.createActionProposal(ctx, input(randomUUID()));
      expect(two.id).not.toBe(one.id);
    } finally {
      clock.mockRestore();
    }
  });
});

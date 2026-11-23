import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createPool, migrate } from "@osas/store-postgres";
import { buildApp } from "./app.js";

type Pool = ReturnType<typeof createPool>;

const DATABASE_URL = process.env.DATABASE_URL;
const run = DATABASE_URL ? describe : describe.skip;
const apps: FastifyInstance[] = [];
const tenants = new Set<string>();
let pool: Pool;

function headers(tenantId: string) {
  return { "x-osas-role": "support_agent", "x-tenant-id": tenantId };
}

function body(idempotencyKey: string) {
  return {
    caseId: "case_pg_runtime",
    profile: "ecommerce",
    actionType: "refund",
    reasonCode: "damaged",
    params: { orderId: "ord_pg_1" },
    requestedPermission: "request-approval",
    requestedBy: { actorType: "human", actorId: "pg-runtime-test" },
    amount: { currency: "USD", minorUnits: 100 },
    evidenceIds: [],
    idempotencyKey,
  };
}

async function start(): Promise<FastifyInstance> {
  const app = await buildApp({
    logger: false,
    env: {
      OSAS_STORAGE: "postgres",
      DATABASE_URL: DATABASE_URL!,
      OSAS_EXECUTION_MODE: "shadow",
      SEED_DEMO: "false",
    },
  });
  apps.push(app);
  return app;
}

run("Postgres API runtime", () => {
  beforeAll(async () => {
    pool = createPool(DATABASE_URL!);
    await migrate(pool);
  }, 30_000);

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    for (const tenantId of tenants) {
      await pool.query("DELETE FROM audit_events WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM proposals WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM tenants WHERE tenant_id = $1", [tenantId]);
    }
    tenants.clear();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("persists proposals and the audit chain across application restarts", async () => {
    const tenantId = `tenant_restart_${randomUUID()}`;
    tenants.add(tenantId);
    const first = await start();
    const created = await first.inject({
      method: "POST",
      url: "/v1/proposals",
      headers: headers(tenantId),
      payload: body(`restart_${randomUUID()}`),
    });
    expect(created.statusCode).toBe(201);
    await first.close();
    apps.splice(apps.indexOf(first), 1);

    const second = await start();
    const listed = await second.inject({ method: "GET", url: "/v1/proposals", headers: headers(tenantId) });
    expect(listed.json().map((proposal: { id: string }) => proposal.id)).toContain(created.json().id);
    const replay = await second.inject({
      method: "POST",
      url: "/v1/proposals",
      headers: headers(tenantId),
      payload: body(`restart_${randomUUID()}`),
    });
    expect(replay.statusCode).toBe(201);
    const verification = await second.inject({ method: "GET", url: "/v1/audit/verify", headers: headers(tenantId) });
    expect(verification.json()).toMatchObject({ intact: true, chainLength: 2 });
  });

  it("turns a cross-instance idempotency race into one create and one replay", async () => {
    const tenantId = `tenant_race_${randomUUID()}`;
    tenants.add(tenantId);
    const first = await start();
    const second = await start();
    const payload = body(`race_${randomUUID()}`);

    const responses = await Promise.all([
      first.inject({ method: "POST", url: "/v1/proposals", headers: headers(tenantId), payload }),
      second.inject({ method: "POST", url: "/v1/proposals", headers: headers(tenantId), payload }),
    ]);

    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 201]);
    expect(new Set(responses.map((response) => response.json().id)).size).toBe(1);
    const audit = await first.inject({ method: "GET", url: "/v1/audit", headers: headers(tenantId) });
    expect(audit.json().filter((event: { eventType: string }) => event.eventType === "proposal_created")).toHaveLength(1);
  });
});

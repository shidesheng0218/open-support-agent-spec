import { describe, expect, it, vi } from "vitest";
import { InMemoryUsageStore } from "@osas/model-gateway";
import { PostgresSupportAdapter } from "@osas/store-postgres";
import type { ToolContext } from "@osas/adapter";
import { buildApp } from "./app.js";

const { fakePool } = vi.hoisted(() => ({
  fakePool: {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    end: vi.fn(async () => undefined),
  },
}));

vi.mock("@osas/store-postgres", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@osas/store-postgres")>();
  return {
    ...actual,
    createPool: () => fakePool,
    assertConnectable: vi.fn(async () => undefined),
  };
});

const context: ToolContext = {
  tenantId: "tenant_demo",
  principal: { actorType: "human", actorId: "adapter-test", permission: "request-approval" },
};

describe("runtime adapter composition", () => {
  it("decorates the initialized Postgres adapter when storage is postgres", async () => {
    const app = await buildApp({
      logger: false,
      env: {
        OSAS_STORAGE: "postgres",
        DATABASE_URL: "postgres://osas:osas@db.invalid/osas",
      },
      usageStore: new InMemoryUsageStore(),
    });
    try {
      expect(app.adapter).toBeInstanceOf(PostgresSupportAdapter);
    } finally {
      await app.close();
    }
  });

  it("does not load demo fixtures when SEED_DEMO is false", async () => {
    const app = await buildApp({ logger: false, env: { SEED_DEMO: "false" } });
    try {
      expect(await app.adapter.listProposals(context, {})).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { ToolContext } from "@osas/adapter";
import type { ActionProposal, Approval } from "@osas/core";
import { PostgresSupportAdapter } from "./postgres-support-adapter.js";

const ctx: ToolContext = {
  tenantId: "tenant_demo",
  principal: { actorType: "human", actorId: "admin_1", permission: "request-approval" },
};

const pendingApproval: Approval = {
  id: "appr_1",
  specVersion: "0.2",
  tenantId: "tenant_demo",
  proposalId: "prop_1",
  status: "pending",
  policyVersion: "1.0.0",
  requestedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const approvedProposal: ActionProposal = {
  id: "prop_1",
  specVersion: "0.2",
  tenantId: "tenant_demo",
  caseId: "case_refund",
  profile: "ecommerce",
  actionType: "refund",
  reasonCode: "damaged",
  params: { orderId: "ord_small" },
  requestedPermission: "request-approval",
  requestedBy: { actorType: "human", actorId: "agent_1" },
  amount: { currency: "USD", minorUnits: 2500 },
  evidenceIds: ["ev_ord_small"],
  idempotencyKey: "idem_1",
  status: "approved",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function fakePool(rows: unknown[][]) {
  const query = vi.fn();
  for (const result of rows) query.mockImplementationOnce(() => Promise.resolve({ rows: result }));
  return { pool: { query } as unknown as Pool, query };
}

describe("PostgresSupportAdapter stale-write guards", () => {
  it("rejects a repeated approval before issuing an update", async () => {
    const { pool, query } = fakePool([[{ payload: { ...pendingApproval, status: "approved" } }]]);
    const adapter = new PostgresSupportAdapter(pool);

    await expect(adapter.decideApproval(ctx, pendingApproval.id, "rejected", "admin_2")).rejects.toMatchObject({
      name: "IllegalTransitionError",
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("treats a lost pending-approval race as a conflict", async () => {
    const { pool, query } = fakePool([[{ payload: pendingApproval }], []]);
    const adapter = new PostgresSupportAdapter(pool);

    await expect(adapter.decideApproval(ctx, pendingApproval.id, "approved", "admin_1")).rejects.toMatchObject({
      name: "IllegalTransitionError",
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toContain("AND status = 'pending'");
  });

  it("rejects an illegal proposal transition before issuing an update", async () => {
    const { pool, query } = fakePool([[{ payload: approvedProposal }]]);
    const adapter = new PostgresSupportAdapter(pool);

    await expect(adapter.updateProposalStatus(ctx, approvedProposal.id, "executed")).rejects.toMatchObject({
      name: "IllegalTransitionError",
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("rejects action changes disguised as a same-status proposal write", async () => {
    const changed = { ...approvedProposal, params: { orderId: "ord_large" } };
    const { pool, query } = fakePool([[{ payload: approvedProposal }], [{ payload: changed }]]);
    const adapter = new PostgresSupportAdapter(pool);

    await expect(
      adapter.updateProposalStatus(ctx, approvedProposal.id, "approved", { params: { orderId: "ord_large" } }),
    ).rejects.toMatchObject({ name: "IllegalTransitionError" });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("treats a lost proposal-state race as a conflict", async () => {
    const { pool, query } = fakePool([[{ payload: approvedProposal }], []]);
    const adapter = new PostgresSupportAdapter(pool);

    await expect(adapter.updateProposalStatus(ctx, approvedProposal.id, "executing")).rejects.toMatchObject({
      name: "IllegalTransitionError",
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toContain("AND status = $5");
    expect(query.mock.calls[1]?.[1]?.[4]).toBe("approved");
  });
});

import { describe, expect, it } from "vitest";
import type { ActionProposal } from "./types.js";
import { assertProposalUpdate } from "./enums.js";

function proposal(status: ActionProposal["status"]): ActionProposal {
  return {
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
    evidenceIds: ["ev_ord_small"],
    idempotencyKey: "idem_1",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("assertProposalUpdate", () => {
  it("allows a legal transition from the expected state", () => {
    expect(() => assertProposalUpdate(proposal("proposed"), "approved", undefined, "proposed")).not.toThrow();
  });

  it("rejects a transition from an unexpected state", () => {
    expect(() => assertProposalUpdate(proposal("pending_approval"), "approved", undefined, "proposed")).toThrow(
      "Illegal Proposal transition",
    );
  });

  it("allows a same-status write when the patch does not change anything", () => {
    expect(() =>
      assertProposalUpdate(proposal("approved"), "approved", { params: { orderId: "ord_small" } }),
    ).not.toThrow();
  });

  it("rejects a same-status write that changes the approved action", () => {
    expect(() =>
      assertProposalUpdate(proposal("approved"), "approved", { params: { orderId: "ord_large" } }),
    ).toThrow("Illegal Proposal transition");
  });
});

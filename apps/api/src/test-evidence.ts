import type { FastifyInstance } from "fastify";
import type { Evidence, Money } from "@osas/core";

const context = {
  tenantId: "tenant_demo",
  principal: { actorType: "system" as const, actorId: "test-evidence", permission: "execute" as const },
};

export function captureCreditEvidence(app: FastifyInstance): Promise<Evidence> {
  return app.adapter.captureEvidence(context, {
    tenantId: context.tenantId,
    caseId: "case_credit",
    kind: "other",
    source: { system: "vitest", recordType: "credit-balance", recordId: "cbal_verified" },
    summary: "Credit balance for cus_verified",
    data: { customerId: "cus_verified", balance: { currency: "USD", minorUnits: 0 } },
    retrievedAt: new Date().toISOString(),
  });
}

export function captureOrderEvidence(
  app: FastifyInstance,
  input: { caseId: string; orderId: string; total: Money },
): Promise<Evidence> {
  return app.adapter.captureEvidence(context, {
    tenantId: context.tenantId,
    caseId: input.caseId,
    kind: "order",
    source: { system: "vitest", recordType: "order", recordId: input.orderId },
    summary: `Order ${input.orderId}`,
    data: { orderId: input.orderId, status: "delivered", total: input.total },
    retrievedAt: new Date().toISOString(),
  });
}

import type { SupportAdapter } from "@osas/adapter";
import { MockSupportAdapter, SandboxSupportAdapter, createDemoFixtures } from "@osas/mock-backend";

export function createSeededAdapter(): SupportAdapter {
  return new MockSupportAdapter(createDemoFixtures());
}

export function createEmptyAdapter(): SupportAdapter {
  const fixtures = createDemoFixtures();
  return new MockSupportAdapter({
    tenantId: fixtures.tenantId,
    policy: fixtures.policy,
    customers: [],
    orders: [],
    shipments: [],
    shipmentIncidents: [],
    refundTransactions: [],
    itemClaims: [],
    exchangeRequests: [],
    subscriptions: [],
    invoices: [],
    creditBalances: [],
    knowledgeArticles: [],
    cases: [],
    evidence: [],
    proposals: [],
    caseNotes: [],
    escalations: [],
    approvals: [],
    handoffs: [],
    auditEvents: [],
  });
}

export function createSandboxAdapter(): SupportAdapter {
  return new SandboxSupportAdapter(createDemoFixtures());
}

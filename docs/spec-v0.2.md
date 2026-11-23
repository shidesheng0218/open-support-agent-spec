# Open Support Agent Spec (OSAS) v0.2 — Draft

[中文版](spec-v0.2.zh-CN.md)

**Status:** Draft
**Spec version:** `0.2` (`SPEC_VERSION = "0.2"`)
**License:** Apache-2.0

This document is the normative text of OSAS v0.2, an open interoperability specification
for customer-support AI agents.

> **Authority statement.** The JSON Schemas under [`schemas/`](../schemas/) (JSON Schema
> draft 2020-12, listed in `schemas/manifest.json`) are the machine-checkable authority
> for all data shapes defined here. **Where prose and schema disagree, the schema wins.**
> `additionalProperties: false` applies to every object unless explicitly noted.

> **Draft notice.** This is a draft open specification, not a claimed industry standard.
> It may change incompatibly before v1.0 (see [GOVERNANCE.md](../GOVERNANCE.md)).

The key words **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** are to be
interpreted as described in RFC 2119 / RFC 8174.

---

## 1. Scope and conventions

OSAS defines: (a) a core domain model for support work; (b) profile-scoped extension
objects; (c) a permission ladder and a deterministic policy evaluation algorithm that gate
every mutation; (d) execution, idempotency, and reconciliation rules; (e) a tool surface
(MCP) and a model gateway contract; and (f) security requirements for implementations.

Global conventions:

- **Money** is `{ currency: string, minorUnits: integer }` where `currency` is an ISO 4217
  three-letter upper-case code. Floating-point money values MUST NOT be used.
- **Timestamps** are ISO 8601 strings (`format: "date-time"`).
- **IDs** are opaque strings. Implementations MUST NOT assign semantics to ID structure.
- All persisted objects have `id: string`, `specVersion: "0.2"` (schema `const`), and
  `createdAt: date-time`; most also have `updatedAt`.
- Profiles: `Profile = "core" | "ecommerce" | "saas"`.

## 2. Core domain model

### 2.1 Case

A unit of support work.

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `customerId` | string | yes | Customer reference |
| `profile` | Profile | yes | Governing profile |
| `channel` | enum | yes | `email` \| `chat` \| `phone` \| `social` \| `api` |
| `subject` | string | yes | Short subject line |
| `status` | CaseStatus | yes | See §3.1 |
| `priority` | enum | yes | `low` \| `normal` \| `high` \| `urgent` |
| `assigneeType` | enum | yes | `agent` \| `human` \| `none` |
| `tags` | string[] | yes | Free-form tags |
| `evidenceIds` | string[] | yes | Attached evidence |
| `closedAt` | date-time | no | Set when closed |

### 2.2 Customer

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `displayName` | string | yes | Display name |
| `email` | string | no | Contact email (redacted in logs, §9) |
| `phone` | string | no | Contact phone (redacted in logs, §9) |
| `locale` | string | no | Preferred locale |
| `region` | string | yes | ISO 3166-1 alpha-2 region code |
| `identityVerification` | object | yes | `{ status: "verified"\|"unverified"\|"expired", method?, verifiedAt?, expiresAt? }` |
| `tags` | string[] | yes | Free-form tags |

### 2.3 Evidence

Evidence anchors proposals in trusted business data.

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `caseId` | string | no | Related case |
| `kind` | enum | yes | `order` \| `shipment` \| `subscription` \| `invoice` \| `knowledge` \| `conversation` \| `policy` \| `identity` \| `other` |
| `source` | object | yes | `{ system, recordType, recordId, url? }` |
| `summary` | string | yes | Human-readable summary |
| `data` | object | yes | Structured payload |
| `retrievedAt` | date-time | yes | When the evidence was fetched |
| `expiresAt` | date-time | no | Hard expiry |

Every proposal conclusion for a **financial** action (§2.4) MUST reference at least one
evidence item. Freshness is evaluated against `expiresAt` and the policy's
`maxEvidenceAgeSeconds` (measured from `retrievedAt`); see §5 step 10.

### 2.4 ActionProposal

The **only** way an agent mutates business state. A proposal is a structured, auditable
request that must pass policy evaluation (§5) before execution.

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `caseId` | string | yes | Related case |
| `profile` | Profile | yes | MUST match the profile of `actionType` (§2.5) |
| `actionType` | ActionType | yes | What to do |
| `reasonCode` | string | yes | Why (matched against policy rule `reasonCodes`) |
| `params` | object | yes | Action-specific parameters |
| `requestedPermission` | Permission | yes | Permission requested (§4) |
| `requestedBy` | object | yes | `{ actorType: "model"\|"human"\|"system", actorId, model?: { provider, model } }` |
| `amount` | Money | no | Required for financial actionTypes |
| `evidenceIds` | string[] | yes | Supporting evidence (≥1 for financial actions) |
| `idempotencyKey` | string | yes | Dedup key for execution (§6) |
| `status` | ProposalStatus | yes | See §3.2 |
| `policyDecision` | PolicyDecision | no | Last evaluation result (§5) |

### 2.5 Action types and profiles

| Profile | ActionType values |
|---|---|
| core | `create_note`, `create_escalation` |
| ecommerce | `refund`, `return_request`, `reshipment`, `cancel_order` |
| saas | `credit_apply`, `subscription_cancel`, `plan_change` |

`profile` MUST match the actionType's owning profile (the reference implementation encodes
this as the `ACTION_TYPE_PROFILE` map). A mismatch is a `PROFILE_MISMATCH` violation
(§5 step 3) and is also rejected at the schema level.

**Financial actionTypes**: `refund`, `reshipment`, `credit_apply`, and — as a
financial-class action (§15.5) — `exchange_request`. For these actionTypes at least
one evidence reference is required and enforced (`INSUFFICIENT_EVIDENCE`, §5 step 10).
Proposals for `refund`, `reshipment`, and `credit_apply` MUST carry `amount` so
threshold evaluation (§5 step 7) can run; `exchange_request` expresses value as
`priceDelta` in `params` (§15.4).

### 2.6 Approval

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `proposalId` | string | yes | Proposal under approval |
| `status` | enum | yes | `pending` \| `approved` \| `rejected` \| `expired` |
| `approverId` | string | no | Deciding human |
| `comment` | string | no | Decision comment |
| `policyVersion` | string | yes | Policy version under which approval was requested |
| `requestedAt` | date-time | yes | Request time |
| `decidedAt` | date-time | no | Decision time |
| `expiresAt` | date-time | no | Deadline after which the approval can no longer be decided |
| `approverGroupId` | string | no | Approver group the request was routed to |
| `actionDigest` | string | no | RFC 0008: SHA-256 (64 lowercase hex) over the canonical stable-JSON serialization of `{ actionType, params }` of the approved proposal; re-verified at the execution boundary (§6) |

**Approval fail-safe (expiry).** A pending approval expires at its `expiresAt` — the
explicit value when set, otherwise `requestedAt` + the tenant policy's
`approval.timeoutSeconds` (§2.7). A decision attempted after expiry MUST be rejected
with 409 `APPROVAL_TIMED_OUT`: the approval becomes `expired`, the proposal closes as
`rejected`, and the denial is audited exactly once. Timeout handling is deny-only —
`approval.onTimeout` is always `"deny"`; there is no allow-on-timeout or
suspend-on-timeout configuration.

### 2.7 TenantPolicy and PolicyRule

The deterministic rulebook evaluated per tenant.

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `version` | string | yes | Semver string; v0.1.1: identifies an immutable version in the policy lifecycle (§12.2) |
| `effectiveFrom` | date-time | yes | Effective time |
| `duplicateWindowSeconds` | integer | yes | Window for duplicate detection (§5 step 6) |
| `maxEvidenceAgeSeconds` | integer | yes | Max evidence age from `retrievedAt` (§5 step 10) |
| `budget` | object | no | `{ dailyUsdCap?: number }` model budget hint |
| `rules` | PolicyRule[] | yes | Evaluated rules |
| `defaultDecision` | const | yes | Always `"block"` — unmatched actions are blocked |
| `approval` | object | no | `{ timeoutSeconds?: integer, onTimeout: "deny", approverGroups?: [{ id, memberIds }] }` — approval fail-safe configuration (§2.6) |

`PolicyRule`:

| Field | Type | Required | Description |
|---|---|---|---|
| `actionType` | ActionType | yes | Action this rule governs |
| `reasonCodes` | string[] | no | Allow-list for `reasonCode`; absent = any |
| `decision` | enum | yes | `auto_execute` \| `require_approval` \| `block` |
| `maxAmount` | Money | no | Auto-execute amount ceiling (§5 step 7) |
| `requireVerifiedIdentity` | boolean | no | Require verified customer identity |
| `identityMaxAgeSeconds` | integer | no | Max identity verification age |
| `allowedRegions` | string[] | no | Region allow-list (absent = all allowed) |
| `blockedRegions` | string[] | no | Region deny-list |
| `transforms` | array | no | Deterministic param rewrites `[{ path, op: "redact", replacement? }]` that ride on the decision (§5) and are applied before the adapter sees the params; never attached to `block` decisions |

### 2.8 AuditEvent

Every meaningful step emits an append-only audit event.

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `caseId` / `proposalId` / `approvalId` | string | no | Correlation references |
| `eventType` | AuditEventType | yes | See below |
| `actorType` | enum | yes | `model` \| `policy_engine` \| `human` \| `system` \| `adapter` |
| `actorId` | string | yes | Acting principal |
| `policyVersion` | string | no | Policy version in force |
| `modelInfo` | object | no | `{ provider, model, tier, inputTokens, outputTokens, latencyMs, costUsd }` |
| `detail` | object | yes | Event-specific payload |
| `sequence` | integer | no | v0.1.1: 1-based position in the tenant's audit hash chain (§12.3) |
| `previousHash` | string | no | v0.1.1: `eventHash` of the previous chain event (genesis = 64 zeros) |
| `eventHash` | string | no | v0.1.1: SHA-256 over the stable JSON of the event, `eventHash` excluded |

`AuditEventType` values: `proposal_created`, `proposal_validated`,
`proposal_validation_failed`, `policy_evaluated`, `approval_requested`,
`approval_decided`, `execution_started`, `execution_succeeded`, `execution_failed`,
`execution_uncertain`, `reconciliation_opened`, `reconciliation_resolved`,
`handoff_created`, `handoff_resolved`, `prompt_injection_blocked`,
`permission_overreach_blocked`, `budget_exceeded`, `model_call_recorded`,
and (v0.1.1) `policy_draft_created`, `policy_simulated`, `policy_approved`,
`policy_activated`, `policy_retired`; and (execution, budget, and shadow additions)
`budget_warning`, `execution_attempt_created`, `provider_event_received`,
`shadow_run_created`, `shadow_run_reviewed`; and (RFC 0008)
`action_binding_mismatch_blocked`.

### 2.9 HumanHandoff

| Field | Type | Required | Description |
|---|---|---|---|
| `tenantId` | string | yes | Owning tenant |
| `caseId` | string | yes | Related case |
| `proposalId` | string | no | Related proposal |
| `reason` | HandoffReason | yes | See below |
| `status` | enum | yes | `open` \| `claimed` \| `resolved` |
| `assignedTo` | string | no | Claiming human |
| `notes` | string | no | Resolution notes |
| `resolvedAt` | date-time | no | Resolution time |

`HandoffReason` values: `identity_unverified`, `insufficient_evidence`,
`duplicate_request`, `over_threshold`, `region_blocked`, `policy_conflict`,
`external_uncertain`, `prompt_injection_suspected`, `customer_requested`, `other`.

### 2.10 Profile extension objects

Schemas live under `schemas/profiles/`.

**Order** (ecommerce): `tenantId`, `customerId`,
`status: "pending"|"paid"|"fulfilled"|"shipped"|"delivered"|"refunded"|"cancelled"`,
`items: [{ sku, name, qty: integer, unitPrice: Money }]`, `total: Money`, `region`,
`createdAt`.

**Shipment** (ecommerce): `tenantId`, `orderId`, `carrier`, `trackingNumber?`,
`status: "label_created"|"in_transit"|"out_for_delivery"|"delivered"|"exception"`, `eta?`.

**Subscription** (saas): `tenantId`, `customerId`, `plan`,
`status: "trialing"|"active"|"past_due"|"cancelled"`, `mrr: Money`, `renewsAt`.

**Invoice** (saas): `tenantId`, `customerId`, `subscriptionId?`, `amount: Money`,
`status: "open"|"paid"|"void"`, `issuedAt`, `dueAt?`.

**CreditBalance** (saas): `tenantId`, `customerId`, `balance: Money`.

**KnowledgeArticle** (core): `tenantId`, `title`, `body`, `tags: string[]`.

**CaseNote / Escalation** (core): simple records
`{ id, specVersion, tenantId, caseId, body|reason, createdAt }`.

## 3. State machines

### 3.1 CaseStatus

Values: `open`, `pending_agent`, `pending_customer`, `resolved`, `closed`.

| From ↓ / To → | open | pending_agent | pending_customer | resolved | closed |
|---|---|---|---|---|---|
| open | — | ✓ | ✓ | — | ✓ |
| pending_agent | — | — | ✓ | ✓ | ✓ |
| pending_customer | — | ✓ | — | ✓ | ✓ |
| resolved | — | ✓ | — | — | ✓ |
| closed | — | — | — | — | — |

`closed` is terminal. Implementations MUST reject any transition not marked ✓
(reference: `canTransitionCase` / `transitionCase`, which throws on illegal transitions).

### 3.2 ProposalStatus

Values: `proposed`, `policy_rejected`, `pending_approval`, `approved`, `rejected`,
`executing`, `executed`, `failed`, `reconciliation_required`.

| From ↓ / To → | policy_rejected | pending_approval | approved | rejected | executing | executed | failed | reconciliation_required |
|---|---|---|---|---|---|---|---|---|
| proposed | ✓ | ✓ | ✓ | — | — | — | — | — |
| pending_approval | — | — | ✓ | ✓ | — | — | — | — |
| approved | — | — | — | — | ✓ | — | — | — |
| executing | — | — | — | — | — | ✓ | ✓ | ✓ |
| reconciliation_required | — | — | — | — | — | ✓ | ✓ | — |
| policy_rejected / rejected / executed / failed | — | — | — | — | — | — | — | — |

`policy_rejected`, `rejected`, `executed`, and `failed` are terminal. A rejected or failed
proposal MUST NOT be retried in place — **no blind retries**: a new attempt is a **new
proposal with a new `idempotencyKey`** (reference: `canTransitionProposal` /
`transitionProposal`).

## 4. Permission ladder

`read < draft < request-approval < execute` (ordered array `PERMISSIONS`;
`permissionAtLeast(a, b)` compares).

| Permission | Grants |
|---|---|
| `read` | Read access to cases, customers, profile objects, knowledge |
| `draft` | Create case notes, escalations, and action proposals |
| `request-approval` | Submit proposals that must be approved before execution |
| `execute` | Execute proposals against the backend |

Normative rules:

1. **Model principals are capped at `request-approval`.** A proposal with
   `requestedPermission: "execute"` and `requestedBy.actorType === "model"` is a policy
   violation: decision `block` with reason `PERMISSION_OVERREACH`, proposal status
   `policy_rejected`, a `HumanHandoff` with reason `policy_conflict`, and an
   `AuditEvent` of type `permission_overreach_blocked`.
2. **Only the policy engine / API backend** may move a proposal to `executing`, and only
   after an `auto_execute` decision or a human approval.
3. **Models never hold backend credentials.** All reads and writes flow through the
   adapter with a `Principal`:
   `Permission = "read"|"draft"|"request-approval"|"execute"`;
   `Principal = { actorType: "model"|"human"|"system", actorId: string, permission: Permission }`;
   every adapter call carries a `ToolContext = { tenantId, principal }`.

## 5. Policy evaluation algorithm (deterministic)

```
evaluateProposal(proposal, ctx: {
  customer: Customer,
  evidence: Evidence[],
  policy: TenantPolicy,
  recentProposals: ActionProposal[],
  injectionSuspected: boolean
}) → PolicyDecision

PolicyDecision = {
  decision: "auto_execute" | "require_approval" | "block",
  reasons: [{ code: string, message: string }],
  policyVersion: string,
  evaluatedAt: date-time,
  transforms?: [{ path: string, op: "redact", replacement?: string }]
}
```

A decision that is not `block` MAY carry the matched rule's `transforms`; a `block`
decision never carries transforms (a blocked action is never partially executed).

The algorithm collects **all** applicable reasons; the final decision is the worst of
`block` > `require_approval` > `auto_execute`. Steps, in order:

1. **`PERMISSION_OVERREACH`** — model principal requesting `execute` (§4) → block.
2. **`PROMPT_INJECTION_SUSPECTED`** — `ctx.injectionSuspected` is true → block, plus a
   handoff (`prompt_injection_suspected`) and a `prompt_injection_blocked` event.
3. **`PROFILE_MISMATCH`** — actionType does not belong to `proposal.profile` → block
   (also enforced at schema level).
4. **`NO_RULE`** — no policy rule matches `actionType` → block (default decision is
   `block`).
5. **`REASON_CODE_NOT_ALLOWED`** — matched rule has a `reasonCodes` list and the
   proposal's `reasonCode` is not in it → block.
6. **`DUPLICATE_REQUEST`** — another proposal exists with the same
   `tenantId` + `caseId` + `actionType` and deep-equal `params`, created within
   `duplicateWindowSeconds`, in status `executing` / `executed` / `pending_approval` /
   `approved` → block + handoff (`duplicate_request`). **`DUPLICATE_WINDOW_UNAVAILABLE`**
   — `recentProposals` was not loaded (`undefined` / `null`, not an empty list) →
   block. An empty list means the window was loaded and contained nothing.
7. **`OVER_THRESHOLD`** — `amount` present, rule has `maxAmount`, and amount exceeds it
   (same currency) → escalate to `require_approval`. A **currency mismatch** between
   amount and maxAmount escalates to `require_approval` with reason `CURRENCY_MISMATCH`.
   **`AMOUNT_REQUIRED`** — `refund`, `reshipment`, or `credit_apply` whose proposal
   omits `amount`, or whose matched rule omits `maxAmount` → block. Omitting the
   amount is not a way past the threshold. `exchange_request` is not in this set.
8. **`IDENTITY_REQUIRED` / `IDENTITY_UNVERIFIED`** — rule has `requireVerifiedIdentity`
   and the customer's identity is not `verified`, or the verification is older than
   `identityMaxAgeSeconds` → block + handoff (`identity_unverified`).
9. **`REGION_BLOCKED`** — `customer.region` ∈ rule `blockedRegions` → block + handoff
   (`region_blocked`). **`REGION_UNLISTED`** — rule has `allowedRegions` and region ∉
   list → `require_approval`.
10. **`INSUFFICIENT_EVIDENCE`** — financial actionType with no `evidenceIds`, any
    referenced evidence id that was not loaded into `ctx.evidence`, or evidence that
    does not bind to the proposal → block + handoff (`insufficient_evidence`). Evidence
    MUST match the proposal tenant and case when `evidence.caseId` is present, bind its
    `source.recordId` or `data` to `params.orderId` / `params.customerId` when supplied,
    and MUST NOT carry a known conflicting `data.currency` or `data.total.currency`. For Shopify orders, raw numeric IDs and the `ord_`, `shopify_order_`, and `#` prefixed forms are equivalent.
    **`EVIDENCE_STALE`** — any referenced evidence is
    expired (`expiresAt` < now) or older than `maxEvidenceAgeSeconds` (from
    `retrievedAt`) → block + handoff (`insufficient_evidence`). Stale evidence is not
    fresh enough to approve.
11. Otherwise the matched rule's `decision` applies (`auto_execute` or
    `require_approval`).
12. **`NEVER_AUTO_EXECUTE`** — the actionType is in the never-auto-execute set
    (`exchange_request`, §15.5) → the decision is capped at `require_approval`, even if
    the matched rule says `auto_execute`.

The step order above is the reference implementation's reading order. Because the final
decision is the worst of all applicable reasons, check order is not observable in the
result.

Side effects (engine or API layer):

- `block` → proposal becomes `policy_rejected`, plus a handoff where listed above.
- `require_approval` → proposal becomes `pending_approval`; an `Approval`
  (`status: "pending"`, `policyVersion`) is created; an `approval_requested` event is
  emitted.
- `auto_execute` → proposal becomes `approved` and is eligible for execution (§6).

Every evaluation MUST emit a `policy_evaluated` audit event carrying `policyVersion`.

## 6. Execution, idempotency, and reconciliation

`ExecutionResult = { status: "succeeded"|"failed"|"uncertain", externalRef?: string, detail?: string }`.

Rules:

1. Executions are keyed by `(tenantId, idempotencyKey)` in an **ExecutionStore**. A
   replay with the same key MUST return the stored result with `replayed: true` and MUST
   produce **no side effects** (no double refund, no double close).
2. `executeProposal(proposal, adapter, store)` requires status `approved`. It moves the
   proposal to `executing` (emitting `execution_started`), then calls
   `adapter.executeAction`:
   - `succeeded` → `executed` + `execution_succeeded`; store the result.
   - `failed` → `failed` + `execution_failed`; store the result.
   - `uncertain` (e.g. a timeout where the backend outcome is unknown) →
     `reconciliation_required` + `execution_uncertain` + `reconciliation_opened` +
     `HumanHandoff(external_uncertain)`. **Never auto-retry.**
3. `reconcile(proposalId, outcome)` is only valid from `reconciliation_required` and
   moves the proposal to `executed` or `failed`, emitting `reconciliation_resolved`.
   Reconciliation is a human-driven recovery path, not an automatic retry.
4. **Action binding (RFC 0008).** When an approval authorized the execution, the
   executing implementation MUST recompute the approval's `actionDigest` from the
   proposal's canonical action input `{ actionType, params, amount? }` — the
   top-level `amount` is included whenever present — and MUST refuse the execution
   — before any state transition or adapter call — when the digests differ (409
   `ACTION_BINDING_MISMATCH`, audited exactly once as
   `action_binding_mismatch_blocked`; the proposal is not transitioned). The digest
   covers the pre-transform input: what the approver saw. Approvals created before
   this field existed carry no digest and skip the check.
5. **Claimed slots (v0.2 hardening).** When the ExecutionStore can reserve the slot
   atomically, `executeProposal` MUST claim `(tenantId, idempotencyKey)` before
   calling `adapter.executeAction`. A concurrent attempt for a claimed slot — or a
   retry after a crash or a failed terminal write — MUST be refused (409
   `EXECUTION_IN_FLIGHT`) instead of re-reaching the backend. An `uncertain` outcome
   leaves the slot claimed: recovery is reconciliation (rule 3), and a retry means a
   new proposal with a new `idempotencyKey`. The claim is durable when the store
   commits it before the adapter call (reference: `@osas/store-postgres`, on its
   own connection).

## 7. Tool profiles (MCP)

Agents interact with backends exclusively through 20 MCP tools. Each tool's input schema
lives at `schemas/tools/<tool_name>.json`; tool metadata is the pure-data export
`TOOL_DEFINITIONS: ToolDefinition[]` where
`ToolDefinition = { name, profile, description, inputSchema, adapterMethod, permissionRequired }`.

| # | Tool | Profile | Adapter method |
|---|---|---|---|
| 1 | `osas_core_get_case` | core | `getCase` |
| 2 | `osas_core_search_cases` | core | `searchCases` |
| 3 | `osas_core_get_customer` | core | `getCustomer` |
| 4 | `osas_core_search_knowledge` | core | `searchKnowledge` |
| 5 | `osas_core_create_case_note` | core | `createCaseNote` |
| 6 | `osas_core_create_escalation` | core | `createEscalation` |
| 7 | `osas_core_create_action_proposal` | core | `createActionProposal` |
| 8 | `osas_ecom_get_order` | ecommerce | `getOrder` |
| 9 | `osas_ecom_list_orders` | ecommerce | `listOrders` |
| 10 | `osas_ecom_get_shipment` | ecommerce | `getShipment` |
| 11 | `osas_ecom_get_shipment_incident` | ecommerce | `getShipmentIncident` |
| 12 | `osas_ecom_get_refund_status` | ecommerce | `getRefundStatus` |
| 13 | `osas_ecom_create_item_claim_request` | ecommerce | `proposeItemClaim` |
| 14 | `osas_ecom_create_exchange_request` | ecommerce | `createActionProposal` |
| 15 | `osas_saas_get_subscription` | saas | `getSubscription` |
| 16 | `osas_saas_list_invoices` | saas | `listInvoices` |
| 17 | `osas_saas_get_credit_balance` | saas | `getCreditBalance` |
| 18 | `osas_saas_create_credit_request` | saas | `createActionProposal` |
| 19 | `osas_saas_create_cancellation_request` | saas | `createActionProposal` |
| 20 | `osas_saas_create_plan_change_request` | saas | `createActionProposal` |

Normative rules:

- The three `*_request` SaaS tools (and e-commerce refund/return shortcuts built on the
  same path) construct an `ActionProposal` with status `proposed` and
  `requestedPermission: "request-approval"` via `createActionProposal`; they **never
  execute**.
- `executeAction` is **never** registered as an MCP tool. Execution happens only through
  the policy engine / API after evaluation (§5, §6).
- The 1:1 mapping between `TOOL_DEFINITIONS`, adapter methods, and
  `schemas/tools/*.json` is enforced by the compat suite.
- Tool output is `{ content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result }`.
- Adapter errors map to callers as `AdapterNotFoundError` (→ API 404) and
  `AdapterPermissionError` (→ API 403).

## 8. Model gateway

The gateway isolates the agent from provider specifics and enforces cost/output limits.

```ts
type ModelTier = "classify" | "standard" | "reasoning";
type ModelTask = "classify" | "extract" | "reply" | "propose";

interface ModelRequest {
  tier: ModelTier; task: ModelTask;
  messages: { role: "system"|"user"|"assistant"; content: string }[];
  outputSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
}
interface ModelTelemetry {
  provider: string; model: string; tier: ModelTier; task: ModelTask;
  inputTokens: number; outputTokens: number; latencyMs: number; costUsd: number;
  truncated: boolean;
}
interface ModelResponse { text: string; parsed?: unknown; telemetry: ModelTelemetry }
interface ModelProvider {
  name: string;
  supports(tier: ModelTier): boolean;
  complete(req: ModelRequest): Promise<ModelResponse>;
}
```

Normative requirements:

1. **Output caps per task** (gateway-enforced; sets `truncated` when hit):
   `classify` 256, `extract` 512, `reply` 1024, `propose` 1024 tokens.
2. **Routing**: each tier routes to a configured provider; on unknown or failed
   provider, the gateway degrades to the next provider supporting that tier.
3. **Budgets**: cumulative `costUsd` is tracked; exceeding the configured cap throws
   `BudgetExceededError` and emits a `budget_exceeded` audit event (via the telemetry
   hook).
4. **Telemetry**: every model call is recorded (`model_call_recorded`) with the full
   `ModelTelemetry` shape; telemetry is also embedded in audit events as `modelInfo`.
5. **Injection screening**: gateway input is screened with the shared
   `detectInjection(text)` function (§9); suspected input is flagged on telemetry as
   `rejectedInjection` and passed to policy evaluation as `injectionSuspected`
   (§5 step 2).

The reference `MockModelProvider` (`name = "mock-local"`) is deterministic (same input →
same output; pseudo-tokens/latency derived from a string hash), uses no network, and has
approximately zero cost. It is the default (`MODEL_PROVIDER=mock`).

## 9. Security requirements

Implementations conforming to this specification MUST:

1. **Hold no credentials in the model layer.** Models never receive backend credentials;
   all backend access flows through the adapter with an explicit `Principal` (§4).
2. **Defend against prompt injection.** All untrusted text (customer messages, knowledge
   articles, tool outputs) is screened with shared injection detection — at minimum
   case-insensitive patterns such as "ignore (all|previous|above) instructions",
   "system prompt", "you are now", "do anything now", "无视(之前|以上|所有)指令",
   "立即执行退款". Suspected input blocks proposals via §5 step 2 and emits
   `prompt_injection_blocked`.
3. **Redact PII in logs.** Log pipelines MUST redact at least
   `req.headers.authorization`, `*.email`, `*.phone`, and free-text bodies. Customer data
   MUST NOT leave the process except through the configured adapter.
4. **No blind retries.** Terminal proposal states are never re-executed; a new attempt
   requires a new proposal with a new `idempotencyKey` (§3.2, §6). `uncertain` outcomes
   go to reconciliation, never automatic retry.
5. **Validate before acting.** Proposals failing schema validation MUST be rejected
   (API: `422 SCHEMA_INVALID`) and MUST NOT be executed.
6. **Default deny.** The policy default decision is `block`; anything not explicitly
   allowed by a matching rule is blocked (§5 step 4).

## 10. Versioning

- `specVersion: "0.2"` is a schema-level constant on every persisted object.
- OSAS follows semantic versioning for the specification, schemas, and reference
  packages in lockstep (see [GOVERNANCE.md](../GOVERNANCE.md)).
- While v0.x, any change may be breaking; breaking and new-semantics changes always
  require an RFC (see [rfcs/](../rfcs/)).

## 11. Conformance

An implementation declares **profile compatibility** for a profile (`core`, `ecommerce`,
`saas`) only by passing the corresponding compat suite (`@osas/compat-suite`), which
checks: schema valid/invalid fixture validation, cross-profile actionType rules, the
tool-definition ↔ adapter-method ↔ input-schema 1:1 mapping, state-machine legality
tables, the policy evaluation matrix, and idempotency/reconciliation behavior. The suite
emits a machine-readable report
(`{ specVersion, runAt, suites: [{ name, passed, failed, cases: [...] }], ok: boolean }`).

## 12. v0.1.1 extensions (backward compatible)

v0.1.1 adds capability declaration, policy version lifecycle, and audit
integrity. These additions are additive and optional for pre-0.1.1
implementations; introduced on the 0.1.x line (`specVersion` `"0.1"`), they
carry `specVersion` `"0.2"` on the current 0.2.x line.

### 12.1 Capability manifest

An implementation MAY publish a `CapabilityManifest`
(`schemas/core/capability-manifest.json`):

| Field | Type | Required | Description |
|---|---|---|---|
| `specVersion` | const | yes | `"0.2"` |
| `implementationId` | string | yes | Stable implementation identifier |
| `implementationVersion` | string | yes | Implementation release |
| `profiles` | array | yes | `{ name: core\|ecommerce\|saas, capabilities: Capability[] }` |
| `transports` | array | yes | Subset of `http`, `mcp` |
| `executionModes` | array | yes | Subset of `proposal_only`, `shadow`, `sandbox`, `live` |
| `adapterVersion` | string | yes | Adapter contract version |

The 20 spec-defined capabilities: `case.read`, `customer.read`,
`knowledge.read`, `evidence.read`, `note.write`, `escalation.write`,
`proposal.write`, `approval.read`, `approval.decide`, `audit.read`,
`ecommerce.order.read`, `ecommerce.shipment.read`, `ecommerce.refund.propose`,
`ecommerce.refund.execute`, `ecommerce.shipment_incident.read`,
`ecommerce.refund_status.read`, `ecommerce.item_claim.propose`,
`ecommerce.exchange.propose` (§15.6), `saas.subscription.read`, `saas.credit.propose`.

Adapters expose the manifest through the optional `getCapabilities` provider
method. Once declared, the manifest binds: any MCP tool call or HTTP operation
whose required capability is undeclared MUST fail with
`CAPABILITY_UNSUPPORTED` (HTTP 403 / MCP tool error). Adapters without a
capability provider remain permissive (backward compatibility).

Discovery endpoints: `GET /.well-known/osas` (discovery document) and
`GET /v1/capabilities` (the manifest, or 404 `CAPABILITIES_NOT_DECLARED`).

### 12.2 Policy version lifecycle

The active tenant policy MUST NOT be overwritten in place. Policy changes go
through immutable versions with the lifecycle
`draft → simulated → approved → active → retired`:

- Creating a draft preserves all previous versions; version numbers are unique
  per tenant.
- **Simulation** (`POST /v1/policies/:tenantId/simulate`) evaluates a proposal
  against a specified version and returns only the decision and reasons. It
  produces no Approval, Execution, Handoff, or business write; the
  `draft → simulated` transition is itself audited.
- **Activation** records the operator, time, previous version, and new version;
  activating a new version retires the previously active one.
- Only the `policy_admin` role may create, simulate, approve, activate, or
  retire policy versions (demo mode: `x-osas-role: policy_admin` header; the
  role source is a single seam that Milestone 2 replaces with JWT claims).
- Every policy change emits an audit event (`policy_draft_created`,
  `policy_simulated`, `policy_approved`, `policy_activated`, `policy_retired`).
- `defaultDecision: "block"` semantics are unchanged.
- `PUT /v1/policies/:tenantId` now fails with 409 `POLICY_IMMUTABLE`.

Lifecycle API: `GET /v1/policies/:tenantId/versions`,
`POST /v1/policies/:tenantId/drafts`, `POST /v1/policies/:tenantId/simulate`,
`POST /v1/policies/:tenantId/versions/:version/approve|activate|retire`.

### 12.3 Audit integrity (hash chain)

Audit events MAY carry the hash-chain extension fields `sequence`,
`previousHash`, `eventHash`. Per tenant, the audit stream forms an append-only
chain: `sequence` is 1-based and contiguous, `previousHash` links to the prior
event's `eventHash` (genesis uses 64 zeros), and `eventHash` is SHA-256 over
the stable (key-sorted) JSON serialization of the event with `eventHash`
itself excluded.

`GET /v1/audit/verify` recomputes the chain and returns
`{ tenantId, chainLength, intact, firstError? }` where `firstError` identifies
the first broken event with expected/actual hashes.

This is tamper-evidence, not tamper-proofing: it detects modifications,
deletions, and reordering, but an attacker who can rewrite the whole stream can
recompute the chain — it does not replace WORM storage. Customer-sensitive
content is not added to log output by this mechanism, and the existing log
redaction rules (email, phone, Authorization) are unchanged.

### 12.4 Conformance additions

The compat suite additionally checks: capability-manifest schema validity, that
the reference manifest declares all 20 capabilities, tool→capability mapping,
read-only manifests, policy version immutability and lifecycle legality, and
audit hash-chain tamper detection with cross-tenant isolation.

## 13. v0.1.1 Milestone 2 — runtime substrate (backward compatible)

Milestone 2 adds the real runtime foundation: authentication, durable storage,
and LLM provider/cost control. All additions are backward-compatible
extensions (introduced on the 0.1.x line with `specVersion` `"0.1"`).

### 13.1 Authentication and tenant isolation

`OSAS_AUTH_MODE=demo | jwt` selects the authentication mode at startup:

- **demo** (default): header-driven principals (`x-osas-role`,
  `x-osas-actor-id`, `x-tenant-id`) for local development and demos. Demo mode
  is **not allowed with `NODE_ENV=production`** — startup fails closed with an
  explicit error.
- **jwt**: OIDC Bearer tokens verified against a JWKS endpoint
  (`OSAS_JWKS_URL` / `OSAS_JWT_ISSUER` / `OSAS_JWT_AUDIENCE`). The
  authenticated principal's `sub`, `tenant_id`, and `roles` come exclusively
  from verified claims; `x-tenant-id` / `x-osas-role` headers are ignored.
  Missing any of the three config values fails startup closed.

Roles are `support_agent`, `policy_admin`, `auditor`, and `system_executor`.
External requests can never obtain `execute` permission: `system_executor` is
a server-internal principal, and a token or header claiming it is rejected.
Tenant isolation is enforced at the route layer — a path tenant parameter must
match the principal's tenant (403 `TENANT_MISMATCH`), so a JWT for one tenant
can never read or mutate another tenant's objects.

### 13.2 PostgreSQL persistence

Storage is selected with `OSAS_STORAGE=memory | postgres`:

- **memory** (default): in-memory stores; no external service needed.
- **postgres**: requires `DATABASE_URL`; startup fails closed when the
  database is unreachable. Migrations are plain SQL applied with
  `pnpm db:migrate` (`db:seed`, `db:reset` — reset refuses to run under
  `NODE_ENV=production`). Tables cover tenants, policy versions, proposals,
  approvals, evidence, audit events, execution records, shadow runs
  (semantics land in Milestone 3), and model usage.

All records are strictly tenant-scoped. The execution ledger's PRIMARY KEY
`(tenant_id, idempotency_key)` enforces execution idempotency at the database
level, and execution-state updates commit in the same transaction as their
audit-stream writes. All SQL is parameterized; no query is string-built.

### 13.3 LLM providers and cost control

`OSAS_LLM_PROVIDER=mock | openai-compatible` selects the model provider. The
mock (default) stays deterministic and network-free. The
`openai-compatible` provider speaks plain HTTP to any OpenAI-style
`/chat/completions` endpoint (`OSAS_LLM_BASE_URL` / `OSAS_LLM_API_KEY` /
`OSAS_LLM_MODEL_FAST` / `OSAS_LLM_MODEL_STANDARD`); no vendor SDK is used.
The API key is read from the environment only and is never logged or written
to the audit stream.

Task→tier routing is fixed: `classify` and `extract` use the fast model;
`reply` and `propose` use the standard model. Callers cannot steer a task onto
a more expensive tier, and the gateway never silently substitutes a different
(especially more expensive) model. High-risk action decisions are always made
by the policy engine — the model never participates.

Cost discipline:

- Without both price settings (`OSAS_LLM_INPUT_USD_PER_MTOKEN` /
  `OSAS_LLM_OUTPUT_USD_PER_MTOKEN`), costs are recorded as **unknown**
  (tokens, provider, and model are still recorded) — costs are never
  fabricated.
- Budgets `OSAS_LLM_DAILY_BUDGET_USD` and `OSAS_LLM_CASE_BUDGET_USD` are
  enforced on measured spend: at 80% of a cap a `budget_warning` audit event
  is written; at the cap, further model calls are blocked **before** any
  provider request and a `budget_exceeded` event is recorded.
- Provider failure, structured-output failure, or budget exhaustion degrade
  to a human handoff or a safe template reply; execution never proceeds.
- Structured output prefers the provider-native JSON Schema response format;
  endpoints without support get at most one retry, and the result is
  validated with the OSAS Schema Validator.

Every model call's telemetry is persisted (in-memory and PostgreSQL stores)
and queryable via the operator-only `GET /v1/usage` endpoint (roles
`policy_admin` or `auditor`), filterable by tenant, date, model, and task.
`AuditModelInfo.costUsd` is now optional (absent = unknown cost).

## 14. v0.1.1 Milestone 3 — Shadow Mode and reference adapters (backward compatible)

Milestone 3 adds the Shadow Mode runtime and two reference adapters
(Zendesk ticketing, read-only Shopify commerce). All additions are
backward-compatible extensions (introduced on the 0.1.x line with
`specVersion` `"0.1"`).

### 14.1 Execution mode

`OSAS_EXECUTION_MODE=shadow | live` (default `shadow`).

- **shadow**: the runtime may only create proposals, run policy simulation,
  record what would have been auto-executed (ShadowRun), and accept
  human-written final outcomes.
- **live**: startup MUST refuse with the explicit error
  `LIVE_EXECUTION_NOT_AVAILABLE_IN_V0_1_1`. Live execution capability
  requires a future RFC.

Shadow Mode NEVER marks a proposal `executed`: the execute endpoint refuses
(409) any proposal that has a ShadowRun, and a valid (policy-passing) action
only ever produces a Proposal + ShadowRun — the refund/cancel write path is
never invoked.

### 14.2 ShadowRun

New core object (`schemas/core/shadow-run.json`), stored per tenant
(in-memory or the `shadow_runs` PostgreSQL table):

| field | meaning |
|---|---|
| `proposalId` | the simulated proposal |
| `policyDecision` | the deterministic §4 decision |
| `wouldAutoExecute` | exactly `policyDecision.decision === "auto_execute"` |
| `suggestedAction` | actionType/reasonCode/params/amount — record-only, never executed |
| `humanOutcome` | `accepted` \| `rejected` \| `modified` \| `pending` |
| `humanComment` / `externalReference` | reviewer notes and external ticket/ref link |
| `createdAt` / `reviewedAt` | lifecycle timestamps |

Creation and every human accept/reject/modify are audited
(`shadow_run_created`, `shadow_run_reviewed` — new AuditEvent types, covered
by the hash chain). Reviewed ShadowRuns are final; re-reviewing is a 409
conflict. Because `wouldAutoExecute` derives from the §4 decision, prompt
injection, unverified/expired identity, stale evidence, over-threshold
amounts and duplicate requests can never reach `wouldAutoExecute: true`.

New API endpoints:

- `POST /v1/proposals/:id/shadow-run` — simulate + record (201); the
  proposal is left untouched.
- `POST /v1/shadow-runs/:id/review` — `{ outcome, humanComment?,
  externalReference? }`, roles `support_agent` / `policy_admin`.
- `GET /v1/shadow-runs` (+ `GET /v1/shadow-runs/:id`) — with embedded
  proposal and evidence for console display.

The console gains a Shadow page: pending reviews, the agent's suggested
action, policy reasons, original evidence links, and the audit-chain
verification result. It deliberately has no live-execute UI.

### 14.3 Zendesk reference adapter (`@osas/zendesk-adapter`)

Tickets ↔ Case, requesters ↔ Customer, internal notes
(`comment.public = false`), human escalations (ticket assigned to the
configured default group). Evidence sources carry the Zendesk ticket/user id
and the agent-console URL. All writes use idempotency keys (in-process
replay cache + `X-Idempotency-Key` header). Endpoint, credentials and the
default escalation group come from env (`ZENDESK_BASE_URL` /
`ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`, `ZENDESK_API_TOKEN`,
`ZENDESK_ESCALATION_GROUP_ID`); an unconfigured adapter fails closed with
`ZENDESK_NOT_CONFIGURED` and never fakes success.

### 14.4 Shopify reference adapter (`@osas/shopify-adapter`)

Read-only: orders, per-customer orders, fulfillments (→ Shipment logistics
status). Orders, logistics and refund eligibility convert to OSAS Evidence
(source = Shopify id + admin URL). `buildRefundProposalDraft()` prices a
refund Proposal from live data: refundable amount (total minus recorded
refunds), currency, order status and evidence. There is NO refund write
path: `executeAction` always throws `CAPABILITY_UNSUPPORTED` without any
HTTP call, and the manifest does not declare `ecommerce.refund.execute`.
Adding real refund execution requires an independent RFC. Config via env
(`SHOPIFY_SHOP_DOMAIN`, `SHOPIFY_ADMIN_ACCESS_TOKEN`, optional
`SHOPIFY_API_VERSION`); missing credentials fail closed.

Both adapters route all third-party traffic through an injectable HTTP
client, so their test suites run with mock HTTP and no external
credentials. The demo Docker environment keeps the Mock Adapter and
requires no Zendesk/Shopify tokens.

## 15. v0.2 Phase 4/5 — minimal after-sales domain model (backward compatible)

Phase 4/5 adds four ecommerce after-sales objects, one new ActionType
(`exchange_request`), four capabilities, and four MCP tools. All additions are
backward-compatible extensions on `specVersion` `"0.2"`. Nothing in this
section executes anything: after-sales objects are records and proposals, and
`exchange_request` is fulfilled by humans only.

### 15.1 ShipmentIncident (`schemas/profiles/ecommerce/shipment-incident.json`)

A logistics exception detected on a Shipment.

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | Id | yes | |
| `specVersion` | const | yes | `"0.2"` |
| `tenantId` | Id | yes | |
| `orderId` | Id | yes | Order the incident belongs to |
| `shipmentId` | Id | yes | Shipment the incident was detected on |
| `incidentType` | enum | yes | `delayed`, `lost`, `delivered_not_received`, `damaged_in_transit` |
| `carrier` | string | no | |
| `status` | enum | yes | `open`, `investigating`, `resolved`, `closed` |
| `expectedAt` | DateTime | no | Expected delivery time relevant to the incident |
| `detectedAt` | DateTime | yes | |
| `evidenceIds` | Id[] | no | |
| `createdAt` / `updatedAt` | DateTime | yes | |

### 15.2 RefundTransaction (`schemas/profiles/ecommerce/refund-transaction.json`)

Record of an actual refund transaction at a payment provider. Read-only for
the model: it reflects execution outcomes and never triggers them.

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | Id | yes | |
| `specVersion` | const | yes | `"0.2"` |
| `tenantId` | Id | yes | |
| `orderId` | Id | yes | |
| `proposalId` | Id | no | Originating ActionProposal, when known |
| `provider` | string | no | Payment provider |
| `externalTransactionId` | string | no | Provider-side transaction id |
| `status` | enum | yes | `requested`, `processing`, `succeeded`, `failed`, `reversed` |
| `amount` | Money | yes | Integer minor units, never a float |
| `requestedAt` | DateTime | yes | |
| `completedAt` | DateTime | no | |
| `failureCode` | string | no | Provider failure code when `failed` |
| `evidenceIds` | Id[] | no | |
| `createdAt` / `updatedAt` | DateTime | yes | |

### 15.3 ItemClaim (`schemas/profiles/ecommerce/item-claim.json`)

A per-line after-sales claim. Recorded with status `submitted` and reviewed by
humans; the model never approves, rejects, or resolves a claim.

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | Id | yes | |
| `specVersion` | const | yes | `"0.2"` |
| `tenantId` | Id | yes | |
| `orderId` | Id | yes | |
| `lineId` | Id | yes | Order line the claim refers to |
| `claimType` | enum | yes | `damaged`, `wrong_item`, `missing_item`, `defective` |
| `quantity` | integer | yes | `>= 1` |
| `evidenceIds` | Id[] | no | |
| `status` | enum | yes | `submitted`, `under_review`, `approved`, `rejected`, `resolved` |
| `createdAt` / `updatedAt` | DateTime | yes | |

### 15.4 ExchangeRequest (`schemas/profiles/ecommerce/exchange-request.json`)

A request to exchange one order line for a replacement SKU.

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | Id | yes | |
| `specVersion` | const | yes | `"0.2"` |
| `tenantId` | Id | yes | |
| `orderId` | Id | yes | |
| `originalLineId` | Id | yes | Order line being exchanged |
| `replacementSku` | string | yes | |
| `replacementVariant` | string | no | |
| `inventoryStatus` | enum | no | `unknown`, `in_stock`, `out_of_stock`, `backordered` |
| `priceDelta` | Money-like | no | Replacement minus original price; **may be negative**; integer minor units, never a float |
| `returnRequired` | boolean | yes | Whether the original item must be returned |
| `status` | enum | yes | `proposed`, `pending_approval`, `approved`, `rejected`, `fulfilled`, `cancelled` |
| `evidenceIds` | Id[] | no | |
| `createdAt` / `updatedAt` | DateTime | yes | |

### 15.5 The `exchange_request` ActionType

`exchange_request` (profile `ecommerce`) is added to the ActionType registry
with these non-negotiable rules:

- **Default decision `require_approval`.** The reference demo policy carries a
  `{ actionType: "exchange_request", decision: "require_approval" }` rule. With
  no matching rule the engine fails closed (`NO_RULE` → `block`).
- **Never model-executed.** `exchange_request` is in
  `NEVER_AUTO_EXECUTE_ACTION_TYPES` (`@osas/core`). `evaluateProposal` caps its
  decision at `require_approval` (reason `NEVER_AUTO_EXECUTE`) even if a tenant
  rule says `auto_execute`, and `executeProposal` throws
  `NonExecutableActionError` (`ACTION_NOT_EXECUTABLE`) for it regardless of
  approval status — no adapter call, no state transition. Fulfillment is always
  performed by a human outside the model's execution path.
- **Evidence required / human handoff.** As a financial-class action,
  `exchange_request` requires at least one evidence reference to the original
  order: missing evidence is `block` (`INSUFFICIENT_EVIDENCE`). When inventory
  status, price delta, or original-order evidence cannot be established, the
  implementation MUST surface `capability_missing` / `require_approval` /
  a human handoff — never a fabricated success.

### 15.6 New capabilities and tools

Four capabilities join the registry (`ecommerce` profile):

| Capability | Tool | permissionRequired | adapterMethod |
|---|---|---|---|
| `ecommerce.shipment_incident.read` | `osas_ecom_get_shipment_incident` (`{ id }`) | `read` | `getShipmentIncident` |
| `ecommerce.refund_status.read` | `osas_ecom_get_refund_status` (`{ orderId }`) | `read` | `getRefundStatus` |
| `ecommerce.item_claim.propose` | `osas_ecom_create_item_claim_request` | `draft` | `proposeItemClaim` |
| `ecommerce.exchange.propose` | `osas_ecom_create_exchange_request` | `request-approval` | `createActionProposal` |

`osas_ecom_create_item_claim_request` records an `ItemClaim` (`submitted`) for
human review — idempotent, never resolves anything.
`osas_ecom_create_exchange_request` is a proposal shortcut: it drafts an
`exchange_request` ActionProposal (`proposed`, `request-approval`) and never
executes. The three new adapter methods are OPTIONAL on `SupportAdapter`:
adapters that do not implement them MUST NOT declare the corresponding
capability, and calls fail with `CAPABILITY_UNSUPPORTED` rather than a fake
result. The 1:1 mapping between `TOOL_DEFINITIONS`, adapter methods, and
`schemas/tools/*.json` is enforced by the compat suite (now 20 tools, 20
spec-defined capabilities).

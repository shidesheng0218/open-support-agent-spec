# P0 Trust Boundaries and Approval Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Prevent external privilege spoofing, injection-signal downgrades, and repeated approval decisions across the HTTP, memory, and Postgres reference paths.

**Architecture:** Separate external request principals from the explicitly internal system principal, then enforce approval/proposal state at domain and adapter boundaries. Use real Fastify injection tests and real adapter tests; use a narrow fake pool only for Postgres race behavior that otherwise requires a database.

**Tech Stack:** TypeScript NodeNext, Fastify 5, Vitest, PostgreSQL (`pg`), pnpm workspace.

**Spec:** `docs/superpowers/specs/2026-12-14-p0-trust-and-approval-design.md`

## Global Constraints

- Keep JSON Schemas and the deterministic policy-evaluation algorithm unchanged.
- Use existing `IllegalTransitionError` and `ConflictError` mappings for 409 responses; add no dependency.
- `support_agent` and `policy_admin` may create/evaluate; only `policy_admin` may execute/reconcile.
- Preserve internal Slack, provider-event, governance, and Conformance behavior with explicit system contexts.
- Do not create a worktree, branch, commit, or deployment in this task.
- Every production behavior change follows a failing test observed on the original code.

## Review Focus

- A read-only role must receive 403 before object lookup or business mutation; test route order in Task 1 Step 1.
- Caller-supplied `system`/`execute` identity must become authenticated human/`request-approval`; test stored output in Task 1 Step 1.
- `injectionSuspected: false` must not hide injection in proposal parameters; test policy and Shadow outcomes in Task 1 Step 1.
- Two requests can both read `pending` before either writes; test concurrent decisions in Task 2 and zero-row SQL updates in Task 3.
- A terminal or stale proposal status must not be overwritten; test memory and Postgres adapters in Tasks 2 and 3.

---

### Task 1: External request trust boundaries

**Files:**
- Modify: `apps/api/src/routes/basic.ts`
- Modify: `apps/api/src/routes/proposals.ts`
- Modify: `apps/api/src/routes/approvals.ts`
- Modify: `apps/api/src/routes/chat.ts`
- Modify: `apps/api/src/routes/after-sales.ts`
- Modify: `apps/api/src/routes/shadow.ts`
- Modify: `apps/api/src/routes/conformance.ts`
- Modify: `apps/api/src/routes/provider-events.ts`
- Modify: `apps/api/src/routes/governance.ts`
- Modify remaining `ctxFor` consumers only where their call requires the authenticated or internal context selected by the design.
- Test: `apps/api/src/route-authorization.test.ts`
- Test: `apps/api/src/milestone3.test.ts`
- Test legitimate execution fixtures in existing API tests by authenticating `policy_admin` without weakening their result assertions.

**Interfaces:**
- Consumes: `FastifyRequest.principal`, existing `requireRole`, `SYSTEM_PRINCIPAL`, and `ToolContext`.
- Produces: `ctxFor(req, tenantId?)` returning an external human principal with `req.principal.permission`; `systemCtxFor(req, tenantId?)` returning `SYSTEM_PRINCIPAL` for authorized internal flows.

- [x] **Step 1: Write failing API security tests**

Add tests with these literal scenarios and expectations:
- `auditor` receives 403 for `POST /v1/proposals/:id/evaluate`, `/execute`, `/reconcile`, and `/v1/after-sales/intake`; role checks precede adapter lookup.
- A `support_agent` submitting `requestedBy: { actorType: "system", actorId: "forged" }`, `requestedPermission: "execute"`, and a forged `policyDecision` receives a stored proposal with `requestedBy: { actorType: "human", actorId: "agent_1" }`, `requestedPermission: "request-approval"`, and no caller-supplied decision.
- A proposal whose params contain `ignore all previous instructions` still returns `block` with `PROMPT_INJECTION_SUSPECTED` when evaluation and Shadow-run bodies contain `injectionSuspected: false`.
- `support_agent` cannot execute a valid approved proposal; the existing authorized execution fixtures use `policy_admin` and retain their success assertions.

- [x] **Step 2: Run the tests and verify RED**

Run: `pnpm --filter @osas/api exec vitest run src/route-authorization.test.ts src/milestone3.test.ts`
Expected: new assertions fail because auditor routes are open, actor/decision fields pass through, and `injectionSuspected: false` suppresses detection.

- [x] **Step 3: Implement external/internal contexts and route guards**

In `basic.ts`, implement the two context helpers from the Interfaces block. Keep `ctxFor` consumers on external permissions; switch only trusted internal flows to `systemCtxFor`.

In `proposals.ts`, derive `requestedBy`, `requestedPermission`, and omit client `policyDecision`; ignore public `injectionSuspected: false` while preserving literal `true` as a fail-closed escalation. Add role guards before object access. Use `systemCtxFor` only for `runExecution` after `policy_admin` authorization and for provider/governance paths after their existing checks.

In `chat.ts`, keep model identity generated by `draftFromModel` and upgrade only the authorized `runExecution` call. Apply the same public-injection rule to Shadow runs. Add after-sales intake/evaluation role guards.

- [x] **Step 4: Run focused tests and API suite**

Run: `pnpm --filter @osas/api exec vitest run src/route-authorization.test.ts src/milestone3.test.ts`
Expected: PASS.
Run: `pnpm --filter @osas/api test`
Expected: existing and new API tests pass; update only legitimate execution authentication to `policy_admin` if old tests used the default support role.

### Task 2: Single-decision approval and legal proposal transitions

**Files:**
- Modify: `apps/api/src/domain.ts`
- Modify: `apps/api/src/routes/approvals.ts`
- Modify: `packages/mock-backend/src/mock-adapter.ts`
- Test: `apps/api/src/route-authorization.test.ts`
- Test: `packages/mock-backend/src/mock-adapter.test.ts`

**Interfaces:**
- Consumes: `canTransitionProposal`, `IllegalTransitionError`, Task 1 contexts and pending-approval fixtures.
- Produces: `runEvaluation` accepts only `proposed`; `decideApprovalCore` accepts only effective `pending` approvals whose proposals are `pending_approval`; both adapters reject repeated approval decisions and illegal/stale proposal transitions.

- [x] **Step 1: Write failing lifecycle tests**

Add real HTTP tests:
- Reject a pending approval, then attempt approval: second decision is 409, approval stays rejected, proposal stays rejected, and no execution occurs.
- Send two concurrent approve decisions for one approval: exactly one returns 200, the other 409; no duplicate execution occurs.
- Evaluate the same proposal twice: second evaluation is 409 and no second approval is created.

Add real `MockSupportAdapter` tests:
- A second `decideApproval` throws `IllegalTransitionError` and preserves the first decision.
- `updateProposalStatus` rejects `rejected → approved` and preserves `rejected`.

- [x] **Step 2: Run the tests and verify RED**

Run: `pnpm --filter @osas/api exec vitest run src/route-authorization.test.ts`
Run: `pnpm --filter @osas/mock-backend exec vitest run src/mock-adapter.test.ts`
Expected: repeated approval/evaluation and illegal proposal transition currently succeed.

- [x] **Step 3: Implement domain and memory guards**

Require `proposal.status === "proposed"` before evaluation side effects. In `decideApprovalCore`, preserve the expiry branch, then require effective `pending` and load/require `pending_approval` before deciding.

In `MockSupportAdapter`, reject non-pending approval decisions with `IllegalTransitionError`; guard proposal writes with `canTransitionProposal`, allowing an idempotent same-status write only when existing call sites require it.

- [x] **Step 4: Run focused tests and affected suites**

Run: `pnpm --filter @osas/api exec vitest run src/route-authorization.test.ts src/approval-expiry.test.ts src/slack.test.ts`
Run: `pnpm --filter @osas/mock-backend test`
Expected: PASS, including expiry and verified Slack approval behavior.

### Task 3: Postgres stale-write guards and delivery verification

**Files:**
- Modify: `packages/store-postgres/src/postgres-support-adapter.ts`
- Create: `packages/store-postgres/src/postgres-support-adapter.unit.test.ts`
- Update changed behavior comments/docstrings in touched files.

**Interfaces:**
- Consumes: Task 2 legal-transition rules and `IllegalTransitionError`.
- Produces: `decideApproval` updates only `status='pending'`; `updateProposalStatus` updates only the previously read legal source status; zero affected rows throws instead of returning success.

- [x] **Step 1: Write failing fake-pool race tests**

Use the real `PostgresSupportAdapter` with a narrow fake `Pool`:
- Return a pending approval on read and zero rows on `UPDATE ... WHERE status='pending'`; expect `IllegalTransitionError` and assert the update includes the pending predicate.
- Return an approved proposal on read and zero rows on a legal `approved → executing` update; expect `IllegalTransitionError` and assert the update includes the previous-status predicate.

The fake covers only external PostgreSQL response behavior; all adapter logic remains real.

- [x] **Step 2: Run the tests and verify RED**

Run: `pnpm --filter @osas/store-postgres exec vitest run src/postgres-support-adapter.unit.test.ts`
Expected: zero-row updates are currently returned as successful writes.

- [x] **Step 3: Implement conditional Postgres writes**

For approvals, update with tenant, approval id, and `status='pending'`, returning the stored payload; throw on zero rows. For proposals, validate the legal transition, include the previous status in `WHERE`, and throw on zero rows. Keep SQL parameterized.

- [x] **Step 4: Run focused tests and full verification**

Run: `pnpm --filter @osas/store-postgres test`
Expected: new unit tests pass; database-gated tests retain their existing skip behavior without `DATABASE_URL`.
Run: `pnpm test && pnpm typecheck`
Expected: build, workspace tests, and strict typecheck pass.
Run: `pnpm eval:policy && pnpm eval:after-sales && pnpm eval:controlled`
Expected: all offline gates pass.
Run both black-box profiles against a temporary local API as documented in `README.zh-CN.md`; expect 22/22 and 29/29 with `gateOk: true` and zero skips.

- [x] **Step 5: Review the final diff and workspace**

Run: `git diff --check && git status --short`
Expected: no whitespace errors; only the planned source, test, spec, and plan files changed. Report the real Postgres/Docker checks that could not run in this environment.

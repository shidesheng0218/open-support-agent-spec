# P0 Trust Boundaries and Approval Integrity Design

## Intent

Close the three reproduced reference-runtime failures before any real write integration: read-only principals driving Sandbox execution, caller-controlled actor/injection fields changing policy outcomes, and an approval being decided more than once.

The user reviewed and approved the staged recommendation in the preceding conversation and asked for implementation. This document covers the first two recommended batches only.

## Current behavior

- `ctxFor` gives every HTTP route the internal `SYSTEM_PRINCIPAL`, while several write routes have no role gate.
- `POST /v1/proposals` accepts caller-declared `requestedBy`, `requestedPermission`, and `policyDecision`.
- Proposal evaluation and Shadow simulation accept an explicit `injectionSuspected` override.
- Approval and proposal writes do not consistently enforce pending/terminal states; sequential and concurrent re-decision can overwrite history.

## Goals

- External adapter calls carry the authenticated principal and its role-derived permission.
- Only explicitly authorized internal flows use `SYSTEM_PRINCIPAL`.
- External proposal creation derives actor and permission from the authenticated principal; public evaluation derives injection risk on the server.
- Proposal evaluation is limited to `support_agent` and `policy_admin`; execution and reconciliation require `policy_admin`; after-sales intake/evaluation requires `support_agent` or `policy_admin`.
- An approval can be decided only from `pending`, and a proposal can change status only through the existing legal transition table.
- Memory and Postgres implementations both reject stale writes. Postgres uses conditional SQL so the check is not limited to read-then-write races.
- Add regression tests at the real HTTP and adapter boundaries, including concurrent decisions.

## Non-goals

- MCP tenant binding and tool-output injection propagation.
- A broader Postgres unit-of-work redesign or AfterSalesStore persistence.
- Dependency upgrades, performance work, Live execution, and new protocol semantics.
- Git commits, branch creation, or deployment.

## Constraints

- Preserve the existing deterministic policy engine and JSON Schemas.
- Preserve Slack, provider-event, governance, and Conformance flows by using an explicit system context only after their existing authentication/authorization checks.
- External proposal creation produces a human actor bound to `req.principal`; `/v1/chat` remains the server-owned model-proposal path.
- Ignore public `injectionSuspected: false` and derive risk from proposal parameters. A literal `true` remains a fail-closed escalation; policy simulation by `policy_admin` remains a pure what-if surface.
- Follow strict TypeScript, existing Vitest colocated tests, and test-first red/green cycles.
- Work in the current checkout without creating commits. The baseline is clean; `.worktrees` is not ignored, so no worktree/configuration change is introduced.

## Approaches

### Chosen: separate external and internal contexts, with storage guards

Add an external-principal `ctxFor` and an explicit `systemCtxFor`. Update routes deliberately, use the system context only after route/internal authorization, and enforce approval/proposal state at both domain and adapter persistence boundaries.

Tradeoff: this touches several routes and legitimate test headers, but removes the architectural privilege shortcut and protects both HTTP and direct adapter callers.

### Smaller alternative: role checks only

Add missing `requireRole` calls while retaining the universal system context and add route-level approval checks.

This is smaller but leaves direct adapter writes and caller-controlled identity semantics insufficiently constrained, so it does not meet the goals.

### Larger alternative: full transaction/orchestration rewrite

Introduce UnitOfWork, outbox execution, persistent after-sales state, and MCP changes together.

This mixes several independent subsystems and makes the P0 fix unnecessarily difficult to verify; these belong to later batches.

## Acceptance evidence

- New API tests fail on the original code for auditor execution, actor spoofing, injection override, and repeated/concurrent decisions.
- New adapter tests fail on the original code for repeated approval and stale proposal updates.
- Postgres fake-pool tests prove zero-row conditional updates become conflicts rather than successful responses.
- Legitimate Sandbox execution uses `policy_admin`; existing suites are updated only to authenticate that authorized role, preserving their result assertions.
- `pnpm test && pnpm typecheck`, offline evaluations, and both black-box profiles pass afterward, subject to the existing external-service limitations.

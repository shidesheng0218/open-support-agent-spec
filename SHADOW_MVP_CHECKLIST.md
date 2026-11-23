# 最小可行 Shadow 配置清单

**目标**：在不执行任何真实写操作的前提下，记录模型建议、策略决策与审批流程，用于准确率评估和策略校准。

**已完成**：P0-1 路由授权修复（见本次提交）

---

## 一、必须完成（Shadow 也会被污染）

### ✅ 1. P0-1 路由授权与审批人绑定（已修复）

**修复内容**：
- `apps/api/src/routes/approvals.ts:48-60`：`POST /v1/approvals/:id/decide` 现在要求 `policy_admin` 角色，`approverId` 从已认证主体取，不再信任请求体
- `apps/api/src/routes/proposals.ts:35-37`：`POST /v1/proposals` 要求 `policy_admin` 或 `support_agent` 角色
- `apps/api/src/routes/chat.ts:165-167`：`POST /v1/chat` 要求 `support_agent` 或 `policy_admin` 角色
- `apps/api/src/routes/handoffs.ts:16-29`：`POST /v1/handoffs/:id/claim` 和 `/resolve` 要求 `support_agent` 或 `policy_admin` 角色

**验证方式**：
```bash
# 用 auditor 角色尝试批准提案应返回 403
curl -X POST http://localhost:3001/v1/approvals/appr_xxx/decide \
  -H "x-osas-role: auditor" \
  -H "x-osas-tenant: tenant_demo" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approved"}'
# 预期: {"error":{"code":"FORBIDDEN",...}}
```

### ✅ 2. P0-3 核心对象持久化（已完成）

- `PostgresSupportAdapter` 持久化工单、客户、证据、提案、审批、接管和审计等核心对象。
- `apps/api/src/index.ts` 不再预选内存适配器；`buildApp` 统一装配，并在初始化完成后注册最终实例。
- `SEED_DEMO=false` 使用真正为空的内存后端，不再隐式加载演示提案。
- `apps/api/src/postgres-runtime.test.ts` 使用真实 PostgreSQL 验证提案和审计跨重启保留。

验证：
```bash
DATABASE_URL=postgres://osas:osas@127.0.0.1:55432/osas \
  pnpm --filter @osas/api exec vitest run src/postgres-runtime.test.ts
```

### ✅ 3. P0-4 审计链重启与多实例（已完成）

- 审计追加在数据库事务内创建/锁定租户行，读取最新链头并写入下一事件。
- 不再以进程内 Map 作为序号权威；两个应用实例共享同一租户链。
- 所有领域 ID 使用 UUID，避免实例间时间戳/计数器碰撞。
- `packages/store-postgres/src/postgres-support-adapter.test.ts` 覆盖 20 个跨实例并发事件和 ID 冲突回归。

---

## 二、其他上线前事项

### ✅ 4. P0-2 基础证据语义绑定（已完成）

- 策略引擎校验证据租户和案件（证据带 `caseId` 时）。
- 提案提供 `orderId` / `customerId` 时，证据来源或结构化数据必须对应。
- 证据明确给出币种时，不得与动作金额冲突。
- TypeScript 与 Python 参考实现均有错绑证据回归测试。
- 真实店铺中的外部身份、订单归属和可退余额仍须在部署侧验证；这不等于 Live 执行已开放。

### 5. P0-5 依赖漏洞

**当前漏洞**：
- 1 critical：proxy-addr 2.0.7（IPv6 trust 绕过）
- 6 high：MCP SDK 1.30.0（OAuth/tasks/memory）、zod 4.5.4、body-parser 2.3.0

**延后依据**：
- API 不对公网暴露，仅内网/VPN 访问
- 不使用 MCP HTTP server（stdio 不受影响）
- 不使用受影响的 Express 反向代理特性

**修复方式**（公网试点前必须完成）：
```bash
# 升级受影响依赖
pnpm add @modelcontextprotocol/sdk@^1.32.0 zod@^4.6.6
pnpm add body-parser@^2.4.0 proxy-addr@^2.0.8
pnpm audit --prod
```

---

## 三、Shadow 配置与启动

### 环境变量配置

```bash
# .env.shadow
NODE_ENV=development
PORT=3001

# 执行模式：shadow（记录不执行）
OSAS_EXECUTION_MODE=shadow

# 认证：JWT 或 demo
OSAS_AUTH_MODE=jwt  # 或 demo（仅内网测试）
OSAS_JWKS_URL=https://YOUR_IDP/.well-known/jwks.json
OSAS_JWT_ISSUER=https://YOUR_IDP/
OSAS_JWT_AUDIENCE=osas-api

# 存储：postgres（推荐）或 memory（接受重启丢失）
OSAS_STORAGE=postgres
DATABASE_URL=postgres://osas:PASSWORD@localhost:5432/osas

# 不加载演示数据
SEED_DEMO=false

# 模型：真实或 mock
OSAS_LLM_PROVIDER=openai-compatible  # 或 mock
OSAS_LLM_BASE_URL=https://YOUR_LLM_ENDPOINT/v1
OSAS_LLM_API_KEY=sk-...
OSAS_LLM_MODEL_FAST=gpt-4o-mini
OSAS_LLM_MODEL_STANDARD=gpt-4o
OSAS_LLM_INPUT_USD_PER_MTOKEN=0.15
OSAS_LLM_OUTPUT_USD_PER_MTOKEN=0.60
OSAS_LLM_DAILY_BUDGET_USD=10
OSAS_LLM_CASE_BUDGET_USD=0.50

# 渠道集成（可选）
# Zendesk 只读
OSAS_ZENDESK_ENABLED=true
OSAS_ZENDESK_SUBDOMAIN=your-subdomain
OSAS_ZENDESK_EMAIL=agent@example.com
OSAS_ZENDESK_API_TOKEN=...

# 或 Chatwoot shadow worker
OSAS_GOVERNANCE_EVENT_CONSUMER=chatwoot-shadow
CHATWOOT_BASE_URL=https://app.chatwoot.com
CHATWOOT_ACCOUNT_ID=123
CHATWOOT_API_TOKEN=...
OSAS_CHATWOOT_WEBHOOK_SECRET_TENANT_DEMO__CONN_XXX=长度≥16的随机字符串

# 可选 Shopify 只读证据
SHOPIFY_SHOP_DOMAIN=your-shop.myshopify.com
SHOPIFY_ADMIN_ACCESS_TOKEN=shpat_...

# Slack 审批卡片（可选）
OSAS_SLACK_BOT_TOKEN=xoxb-...
OSAS_SLACK_SIGNING_SECRET=...
OSAS_SLACK_CHANNEL_ID=C...
OSAS_SLACK_APPROVERS=U123:tenant_demo:approver_alice,U456:tenant_demo:approver_bob
```

### 启动步骤

```bash
# 1. 数据库迁移（如果用 postgres）
pnpm db:migrate

# 2. 启动 API
pnpm start:api

# 3. 验证健康检查
curl http://localhost:3001/health
# 预期: {"status":"ok","specVersion":"0.2.0","version":"0.2.1"}

# 4. 验证执行模式
curl http://localhost:3001/.well-known/osas
# 预期: {"executionMode":"shadow",...}
```

### Shadow 试点工作流

```
┌─────────────────────────────────────────────────────────────┐
│ 1. 真实客户消息 → Zendesk/Chatwoot                          │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│ 2. Webhook → Governance Inbox → Chatwoot Shadow Worker      │
│    或 手动 POST /v1/chat                                     │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│ 3. ModelGateway.complete() → ActionProposal                 │
│    注入检测 → 可疑直接 handoff，不调用策略引擎              │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│ 4. evaluateProposal() → PolicyDecision                      │
│    - block → 记录 reason codes + HumanHandoff               │
│    - require_approval → 创建 Approval                       │
│    - auto_execute → ⚠️ shadow 不执行，只记录"本来会做"       │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│ 5. ShadowRun 记录                                           │
│    - wouldAutoExecute: true/false                           │
│    - decision / reasons / evidence                          │
│    - humanReview: accept / modify / reject / pending        │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│ 6. 人工复盘（每天/每周）                                     │
│    GET /v1/shadow/runs?tenantId=...&status=pending          │
│    - 模型建议是否正确？                                      │
│    - 策略 reason codes 是否合理？                           │
│    - 证据是否充分？                                         │
│    POST /v1/shadow/runs/:id/review                          │
└─────────────────────────────────────────────────────────────┘
                          │
                          ▼
┌─────────────────────────────────────────────────────────────┐
│ 7. 积累校准数据                                             │
│    - 准确率：accept / (accept + modify + reject)           │
│    - 误拦截率：reject 中实际应通过的比例                    │
│    - 策略调整：修改 TenantPolicy 规则、金额阈值、证据要求    │
└─────────────────────────────────────────────────────────────┘
```

---

## 四、验收标准

### Shadow 试点可以开始的条件

- [x] P0-1 路由授权修复已部署，typecheck 通过
- [ ] P0-3 持久化边界已实现（方案A）或已明确文档化（方案B）
- [ ] P0-4 审计链重启已修复或已文档化风险
- [ ] 环境变量配置完成，`OSAS_EXECUTION_MODE=shadow`
- [ ] 数据库迁移完成（如果用 postgres）
- [ ] 健康检查返回 `"executionMode":"shadow"`
- [ ] 至少一个真实渠道（Zendesk 或 Chatwoot）配置完成
- [ ] 人工复盘流程已设计（每天/每周查看 ShadowRun）

### Shadow 试点成功的指标

**准确率目标**（建议运行 2-4 周后评估）：
- 模型建议准确率 ≥ 80%（人工复盘标记为 `accept` 的比例）
- 策略误拦截率 ≤ 10%（`block` 中实际应通过的比例）
- 审批响应时间中位数 ≤ 2 小时（require_approval → 人工决定）

**达标后才考虑**：
- 进入 sandbox 模式（合成执行，非真实写操作）
- 持续校准证据语义，并在真实部署中验证外部身份、订单归属与可退余额
- 补充 P0-5 依赖漏洞修复
- 真实 Shopify/Stripe/支付渠道集成（需要 live 模式，目前该模式被项目禁用）

---

## 五、常见问题

### Q1: Shadow 和 Sandbox 的区别？
- **Shadow**：模型建议 + 策略评估 + 审批流程全真实，但**绝不调用适配器的 executeAction**，只记录"本来会做什么"到 ShadowRun。
- **Sandbox**：会调用 `SandboxSupportAdapter.executeAction()`，返回合成的成功/失败，适用于测试幂等/对账逻辑，但仍**不写真实退款/额度/订单**。

### Q2: P0-2 证据绑定还需要做什么？
基础绑定已实现：策略引擎会拒绝租户、案件、订单、客户或已知币种不匹配的证据。Shadow 仍可用于校准更具体的业务语义，例如真实外部身份、订单归属和可退余额；这些部署侧验证不代表可以开启 Live。

### Q3: 如果我只有 Zendesk，没有 Chatwoot，怎么做 Shadow？
Zendesk 没有 stock webhook worker，你需要：
1. 自己实现 Zendesk webhook handler（参考 `apps/api/src/webhooks/chatwoot.ts`）
2. 或用 `POST /v1/chat` 手动提交工单消息，模拟客户请求
3. 或写一个定时任务，每 5 分钟查询 Zendesk 新工单，调用 `/v1/chat`

### Q4: 控制台显示"Approve & execute"，Shadow 会执行吗？
不会。`apps/web/src/pages/Agent.tsx:104-106` 的按钮文本是误导性的；实际执行逻辑在 `apps/api/src/routes/approvals.ts:129-162`，只有 `app.executionMode.mode === "sandbox"` 才调用 `runExecution()`。Shadow 模式下，审批只会更新 `proposal.status = "approved"`，不会调用适配器。

### Q5: 重启后审计链会断吗？
**Postgres 模式不会。** 每次追加都在事务内锁定租户并读取数据库最新链头，重启和多实例共享同一连续链。`postgres-runtime.test.ts` 验证跨重启验链，`postgres-support-adapter.test.ts` 验证多实例并发。纯内存 Mock 模式仍不保证重启持久性，不能用于生产持久化。

---

## 六、下一步

1. **运行默认发布门禁**：
   ```bash
   pnpm typecheck
   pnpm test
   pnpm eval:policy
   pnpm eval:after-sales
   pnpm eval:controlled
   ```

2. **使用真实 PostgreSQL 运行持久化和并发测试**：
   ```bash
   DATABASE_URL=postgres://... pnpm --filter @osas/store-postgres test
   DATABASE_URL=postgres://... pnpm --filter @osas/api exec vitest run src/postgres-runtime.test.ts
   ```

3. **配置环境变量**：填写 IDP、数据库、LLM 和渠道凭证；生产保持 JWT、Postgres、Shadow，Conformance 关闭。

4. **启动并验证**：
   ```bash
   pnpm db:migrate
   pnpm start:api
   curl http://localhost:3001/.well-known/osas
   ```

5. **设计人工复盘流程**：定期查看待审核 ShadowRun，对照真实工单记录接受、修改或拒绝，并跟踪策略原因、成本和延迟。

6. **运行 2–4 周后评估**：继续处理真实外部服务演练、P0-5 依赖审计和部署侧证据语义；不要因为测试通过就开启 Live。

---

**总结**：P0-1、P0-2 基础绑定、P0-3 和 P0-4 已实现并有回归测试。当前重点是用 Shadow 积累真实准确率数据、完成外部服务和 JWT 验证，以及单独处理依赖漏洞；Live 仍保持禁用。

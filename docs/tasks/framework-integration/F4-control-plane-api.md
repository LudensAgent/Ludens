# F4 — 控制面服务 `@ludens/control-plane`（REST + SSE）

- 上级：[README.md](README.md)
- 前置：F2、F3 完成；决策 **D6** 已批准（单进程）
- 层：Shared Infrastructure（external channels、observability、persistence、recovery）
- 性质：**能力 + 反馈**。把组合层能力暴露给操作员，把运行事实投影给网页
- 必需评审：`code-review` + `codebase-design`；`differential-review`（鉴权、密钥、持久化，若可用）

---

## 1. 目标

1. 一个可执行入口：`npx ludens serve --data <dir> --catalog <adapters.catalog.ts>`（也可以用 `node packages/control-plane/src/cli.ts`），在同一进程内托管 composition、SessionService 和 HTTP 服务；
2. REST API 覆盖适配器包生命周期（F2）、档案与 Session（F3）、模型 provider 配置；
3. SSE 事件流：实时投影 SessionObserver（F1 §3 F1-T6）的事件；
4. 本地鉴权（默认只监听 127.0.0.1，并使用 token）；
5. 审计日志：所有操作员动作都记录 actor、时间、参数摘要（脱敏）和结果；
6. Supervisor：崩溃自动重启，启动时恢复 Session（F3 recovering）；
7. 在 gridworld 上 API 端到端测试全部通过。

**非范围**：多用户 RBAC、远程部署、TLS 终止（交给反向代理，文档说明）。

---

## 2. 进程与目录

```text
ludens serve
  ├─ load config (<data>/config.json + env), acquire <data>/deployment/registry.json.lock (fail if held)
  ├─ createDeploymentStores / AdapterCatalog / PackageLifecycle / SessionService
  ├─ recover sessions whose last state was running|paused|degraded
  ├─ HTTP server (node:http), static console assets (apps/console/dist)
  └─ graceful shutdown on SIGINT/SIGTERM: gate close → interrupt/await runs → close sessions → close stores
scripts/supervise.mjs   # restarts on crash / heartbeat stall; exit code 75 = "restart requested"
```

- 不引入 Web 框架：`node:http` 加一个约 100 行的路由。只有 JSON body 解析和 SSE 两种模式。
- 数据目录可以按配置档隔离（`--data ./data/local`、`./data/test`），借鉴 MinecraftLLM 的多 profile 做法。

---

## 3. REST API（v1）

统一约定：

- 前缀 `/api/v1`，JSON 格式；
- 错误体为 `{ error: { code, message, details? } }`，`code` 直接复用领域错误码（如 F2 的 `LifecycleErrorCode`）；
- 改变状态的请求需要 `Idempotency-Key` 头（重放时返回同一结果）；
- 列表接口使用游标分页。

### 3.1 适配器与游戏包

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/adapters` | catalog：模块、包、状态、digest、是否有新版本 |
| GET | `/adapters/:packageId` | 详情：manifest、资产、完整性、注册记录、受影响的派生 skill 数 |
| POST | `/adapters/:packageId/plan` | 安装预检（dry-run） |
| POST | `/adapters/:packageId/install` | 安装（异步：返回 202 和 `operationId`，进度走 SSE） |
| POST | `/adapters/:packageId/enable` | 启用（写 allowlist） |
| POST | `/adapters/:packageId/disable` | 停用 |
| POST | `/adapters/:packageId/uninstall` | 卸载 |
| POST | `/adapters/:packageId/retry` | 重试失败的步骤 |
| GET | `/adapters/:packageId/connection-schema` | 连接参数 schema（用于渲染表单） |

### 3.2 模型 provider

| 方法 | 路径 | 作用 |
|---|---|---|
| GET / POST / PUT / DELETE | `/providers` | 配置 OpenAI 兼容或 DeepSeek 的 baseUrl、apiKey（写入后只返回掩码）、额外 header |
| POST | `/providers/:id/check` | 做一次最小调用，返回延迟和 usage（含 cache 字段，用于验证缓存） |

### 3.3 档案

| 方法 | 路径 | 作用 |
|---|---|---|
| GET / POST | `/profiles` | 列表、创建 |
| GET / PUT / DELETE | `/profiles/:id` | 读、改（revision CAS）、删（被 Session 引用时拒绝） |

### 3.4 Session

| 方法 | 路径 | 作用 |
|---|---|---|
| GET / POST | `/sessions` | 列表、创建（只创建，不启动） |
| GET | `/sessions/:key` | 状态、spec（脱敏）、当前心智、计数器、上限使用情况 |
| POST | `/sessions/:key/start` · `/pause` · `/resume` · `/stop` | 生命周期 |
| POST | `/sessions/:key/messages` | 操作员消息 → `user_input`（标注 `operator_message`） |
| POST | `/sessions/:key/next-mode` | 可选覆盖下一个 Run 的心智（调用 `setNextRunMode`）；UI 将其放在「高级」中 |
| POST | `/sessions/:key/interrupt` | 中断当前 Run（不取消正在执行的 skill；取消 skill 不在 v1 范围内，那是 Agent 的事） |
| GET | `/sessions/:key/runs?cursor=` | Run 历史：trigger、心智、模型调用、工具调用、token、cache-hit |
| GET | `/sessions/:key/runs/:runId` | 单个 Run 的详情：上下文 trace（来源、token、是否纳入）、模型输入摘要和输出、工具调用与结果 |
| GET | `/sessions/:key/executions` | skill 执行列表：状态、进度、证据、效果 |
| GET | `/sessions/:key/world` | 世界模型的当前摘要（只读，经 WorldModelProvider） |
| GET | `/sessions/:key/skills` | 本 Session 可见的 skill、derived 候选、发布记录（只读） |
| GET | `/sessions/:key/workspace` | Agent 当前的 Workspace（目标、笔记），**只读** |
| GET | `/sessions/:key/reflexes` | 常备响应列表（D9），只读 |

**刻意不提供**：直接执行 skill、修改 Agent 的 Workspace 或目标、给物品、传送。这些都会让系统替 Agent 做决定，或者让系统执行的工作被误记成 Agent 的行为（AGENTS.md §2.4）。

### 3.5 系统

| GET | `/health` | 进程、存储、闸门、各 Session 摘要 |
| GET | `/audit?cursor=` | 审计日志 |

---

## 4. SSE 事件流

- `GET /api/v1/stream?sessions=<key,...>&since=<eventId>`：全局流（包生命周期、闸门）加上选定 Session 的流。
- 每条事件格式为 `id: <monotonic>`、`event: <type>`、`data: <json>`。服务端为每个 Session 保留一个环形缓冲（默认 2000 条），重连时按 `Last-Event-ID` 补发；超出缓冲就发 `gap` 事件，告诉客户端改为调用 REST 拉取。
- 慢客户端：积压超过阈值就断开。客户端重连后靠 `gap` 处理（借鉴 MinecraftLLM 的 dashboard）。

事件类型（全部是 SessionObserver 的投影，不新增事实来源）：

| type | 来源 | 内容 |
|---|---|---|
| `session.state` | SessionService | 状态变化、原因 |
| `run.started` / `run.finished` | core 唤醒观察 + run 结果 | trigger、心智、decisionSource、耗时、结果 |
| `model.call` | hooks `model:before/after` | 模型、消息数、输入 / 输出 token、**cache-hit / miss token**、TTFT、finish_reason |
| `model.output` | Run 结果 / transcript | Agent 的文本输出（可折叠），tool call 列表 |
| `context.built` | hooks `context:build_after` | 各来源的 token 和是否纳入（trace） |
| `tool.batch` | hooks `tool:batch_before/after` | 工具名、参数摘要（脱敏 / 截断）、结果状态 |
| `execution.progress` / `execution.result` | P6 Journal + progress ingress | executionId、skillRef、序号、状态、证据摘要、效果 |
| `event.decision` | hooks `event:decision` | 游戏事件的处理决定（passive / wakeup / interrupt） |
| `world.ingest` | observations.ts | accepted、rejected、conflict 计数 |
| `driver.tick` | Driver | 心跳、自约唤醒、上限触发（事实） |
| `package.lifecycle` / `gate.state` | F2 | 进度、失败步骤 |
| `adapter.health` | Host `readHealth` | 连接状态 |

规则：

- 证据层级要在事件中区分：`execution.result.status`（适配器报告）与 `world.ingest`（观察到的变化）是两类事件，UI 不合并它们（README §5.3）；
- 密钥、连接口令、API key 永不进入事件；
- 模型的完整 prompt 默认**不**推送，只推 trace 摘要。完整内容通过 `GET /runs/:runId` 按需拉取，受配置开关控制（因为可能很大，也可能包含敏感内容）。

---

## 5. 鉴权与安全

- 默认绑定 `127.0.0.1:7777`。首次启动时生成 `data/secrets/console-token`，UI 用 `Authorization: Bearer` 携带。SSE 使用一次性短期 ticket（`POST /api/v1/stream-ticket`），避免把 token 放进 URL。
- 绑定非回环地址时必须显式加 `--allow-remote`，并在日志中警告「请放在 TLS 反向代理之后」。
- CORS 默认关闭（UI 同源提供）。
- 所有 POST / PUT / DELETE 都写审计日志。
- 「配置文件存在」不能等同于身份认证（L3-E §6）。token 是唯一凭据。

---

## 6. 任务卡

### F4-T1 HTTP 骨架、配置、鉴权、审计

- 路由、JSON 解析（大小上限）、错误映射、Idempotency-Key 存储、token、审计日志（追加写 JSONL）。
- **测试 seam**：在随机端口启动服务器，用 `fetch` 测试。表驱动：未鉴权、错误 token、超大 body、重复 Idempotency-Key。

### F4-T2 适配器、provider、档案路由

- 接入 F2 `PackageLifecycle` 和 F3 存储；异步操作返回 202 + `operationId`。
- provider check 返回 usage 原样字段，用于缓存验证。

### F4-T3 Session 路由与只读视图

- 接入 SessionService；runs / executions / world / skills / workspace 等只读视图。
- 负向用例：没有任何路由能触发 `skill__execute` 或写 Workspace（扫描路由表 + 监视端口断言零调用）。

### F4-T4 SSE

- SessionObserver → 环形缓冲 → SSE；ticket；`Last-Event-ID` 补发；gap；慢客户端断开。
- **测试 seam**：真实 HTTP SSE 客户端（Node `fetch` 读取流）。

### F4-T5 CLI、Supervisor、恢复

- `ludens serve`；`scripts/supervise.mjs`（崩溃、心跳停滞时重启；退出码 75）；启动时恢复 Session；锁冲突时报错退出。
- 用例：kill -9 后重启，Session 进入 recovering → running，离线区间被记录。

### F4-T6 API 文档

- `docs/extensions/control-plane-api.md`：每个端点的作用、参数、副作用、错误码；SSE 事件模式；鉴权说明。

---

## 7. 风险

| 风险 | 处理 |
|---|---|
| 单进程中某个 Session 卡住事件循环 | core 的 Run 都是异步的；适配器的 SDK 必须是非阻塞的（F6 一致性套件检查）；v2 改为子进程 |
| SSE 数据量大（完整 prompt） | 默认只推摘要；按需拉取 |
| 审计日志无限增长 | 按大小轮转 |

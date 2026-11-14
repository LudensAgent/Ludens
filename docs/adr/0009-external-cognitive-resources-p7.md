# ADR 0009 — P7 External Cognitive Resources

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-15 |
| 批次 | P7 |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p7-external-cognition-final-implementation-zh.md` |
| 任务记录 | `docs/tasks/p7-external-cognition.md` |

## Context

P0–P6 已提供模型协议、Session、Agent Loop、Context Engine、Reasoning Mode、
Event Manager 与 Execution Runtime。Agent 仍缺少受控的外部认知资源接入：

- P3 `ContextPorts` 只有同形查询方法，无法区分来源身份、访问范围、版本、
  分页、部分失败与预算诊断。
- 外部资源只能由调用方预先放进 `ContextRetrievalPlan`，Agent 不能通过
  P2 工具主动查询。
- Adapter 的资源、事件与执行端口没有注册、预检、所有权与安全切换接缝。
- 空间记忆、版本化 Wiki、当前观察与能力目录缺少来源/时间/绑定语义。

约束：Cognitive Core 不得依赖具体游戏 SDK、物品、配方或玩法流程；资源接入
必须保持 Agent 对目标、方法、资源投入与风险的选择权；不得把读取、检索或
推荐变成自动执行链。

## Decision

### 1. Provider Contract

`packages/core/src/extensions` 定义五类只读 Provider，使用显式 `kind` 分派：

- `memory`、`knowledge`、`cognitive`、`worldState`、`capability`。
- Provider 声明 `id/kind/scope/adapterId?/version?` 与查询方法；不得靠
  `search`/`read` 方法形状猜类型。
- `scope: general` 只表示不绑定游戏；`scope: adapter` 必须声明
  `adapterId` 并与当前绑定一致。
- 查询结果包含 `entries/references/completeness/issues/truncated/
  nextCursor`；Provider 不得自行声明事实来源、版本或访问权限。

### 2. Access Scope and Identity

`ResourceAccessContext = sessionId + principalKey + binding` 由组合层授权，
模型参数不包含这些字段。`binding` 由 `adapterId/worldKey/
executionBindingKey` 组成；`executionBindingKey` 从 P6 `ExecutionBinding`
确定性派生。

Provider 内局部 `documentId` 不要求全局唯一；进入 P2/P3 前由共享、可逆、
无碰撞的 `encodeResourceIdentity/decodeResourceIdentity` 规范化：

- `ContextEntry.id`：Provider-qualified 条目标识。
- `ContextEntry.sourceId` 与 `DocumentReference.documentId`：规范文档身份。
- `DocumentReference.id`：包含文档版本与章节。
- 只重写明确声明的文档引用，不任意改写正文或无关证据字符串。

接收边界校验 `source/kind`、文档引用来源（仅 knowledge/skill）、
freshness（非 worldState 不得声明 `current`）、Provider 归属、issue 归属、
命名空间、版本/章节/hash 与硬大小上限。非法结果使整个 Provider 失败，
不会被过滤成空成功。

### 3. Resource Service

只读服务按 `kind` 路由，支持：

- Provider 数量、并发、条目、正文、响应字节与超时上限；有界 worker pool。
- 部分失败保留成功数据并标记 `partial`；全部失败抛
  `provider_unavailable`；取消不返回伪完成。
- 稳定交错合并与首见去重；固定输入/时钟下确定性。
- 查询游标通过 SHA-256 摘要绑定 source/query/Provider 选择/access/
  generation 与 `catalogRevision`（不是 HMAC、签名或授权凭证）；能力
  目录游标绑定 query/tags/Provider 选择/access/generation 与
  `catalogRevision`（没有 source）；读取游标额外绑定 Provider/文档/
  version/section/hash。每次使用游标仍重新检查访问范围与 generation。
- Read 只调用 `ref.providerId`；`exact` 要求 version 或 contentHash 锚点；
  `latest` 返回新 ref；正文不超过 `maxReadChars`；总响应受
  `maxResponseBytes` 约束。P2 `resource__read` 省略 `mode` 时，带
  version/contentHash 的引用默认 `exact`，无锚点默认 `latest`；显式
  `mode` 优先，精确版本不可得时不会静默改读最新版。
- 预算裁剪条目时丢弃 cursor，避免下一页跳过未返回条目。
- Provider 错误消息有界并脱敏常见凭据/URL userinfo。

### 4. P2 Tools

注册只读 `resource__query`、`resource__read`、`capability__list`：

- 参数不暴露 session/binding/principal；Handler 不填 `callId`。
- 工具闭包绑定 `ResourceAccessContext`；Handler 校验
  `ToolCallContext.sessionId` 与绑定一致，跨 Session 安装/调用返回
  `resource_access_denied`。参数不暴露 sessionId 不能替代运行时身份核验。
- 工具输出包含可复用 `ref`、版本/来源时间/截断/不完整标记，不返回整库。
- 工具只执行 Agent 已选择的查询/读取；不选择目标、不启动 P6、不自动
  执行 Skill。
- `capability__list` 返回轻量元数据；正文仍由 `resource__read` 按需读取。
- `guide` Skill 不要求单一 `executionToolName`；`tool` Skill 必须在当前
  P2 工具视图中可用，否则降级 `unavailable` 并保留原因。

### 5. P3 Diagnostics

`ContextPortResult` 增加可选 `diagnostics`；`ContextRetrievalTrace/
Result/BuildResult` 保留完整性证据。字段定义在 P3，P7 只做结构化映射，
P3 不 import P7。

- required 来源 `partial` -> `provider_required_unavailable`，不能被另一个
  成功的公共来源冒充完整。
- optional `partial` 保留 entries，并生成一条有界的 runtime diagnostic
  entry；不把错误文本伪装成知识事实。
- 无诊断时结果保持兼容，不改变既有测试/调用方。

### 6. Adapter Lifecycle

per-binding `GameExtensionRegistry`：

- 注册候选不可见；`activate` 先预检 Manifest/Provider/Tool/Event/
  Execution binding，再初始化 Adapter，最后在组合层
  `ExtensionLifecycleGuard` 独占窗口提交。
- 工具按 registration 记录所有权，只注销本 registration 注册的工具；
  同名冲突在提交前失败。
- 首个已提交视图之前的 general Provider 注册可作为引导步骤执行；一旦
  `committed`，所有结构变更都需要守卫。无守卫、in-flight 查询、另一个
  active adapter 或守卫 blockers 时返回 `activation_blocked`。
- 单次 Port 调用固定视图不等于整次 Run/Context Build 固定。生产守卫
  必须覆盖整个 Run/Build 窗口（包括两个顺序 Port 查询之间），否则其中
  可能提交新 generation；T7 的 build-scoped guard 测试验证该接线模式。
- 工具注册失败回滚；回滚失败保持 admission closed。清理失败记录并可
  `retryCleanup`；`deactivate/unregisterAdapter/shutdown` 幂等。
- 旧 Adapter/ExecutionPort/事件订阅不因新 getter 被重新解释；P7 不重写
  P6 Journal/notice/Ref 状态机，也不自动取消执行。
- 生产组合层共享接纳窗口仍由应用侧接线；T5 的 guard 测试证明 blocked
  结果，T7 使用 allow guard 运行闭环并用 deferred 查询验证激活被阻止、
  取消后的迟到响应被丢弃、旧 ExecutionPort 不转发。这些测试不宣称生产
  切换安全。

### 7. Reference Resources

受控测试 Fixture 覆盖通用经历记忆、双版本 Wiki、世界绑定空间记忆、当前
观察、带假设的经济估计、guide/executable Skill。相同坐标在不同 worldKey
不串线；两个文档版本通过 `sourceVersion/contentHash/reference.version`
保持区分。未接入真实 Wiki/Memory/游戏 Adapter，不宣称 C 级完成。

## Alternatives

- **继续扩展 P3 Retriever 承担 Provider 聚合**：会把预算、访问范围、
  取消和生命周期堆回 P3，破坏层次边界；拒绝。
- **用方法形状区分 Provider**：Memory/Knowledge/Capability 形状相同，
  无法可靠区分来源与权限；拒绝。
- **Provider 结果先全量返回，再由 P3 截断**：下载/内存/工具结果会先无界
  增长；拒绝。
- **每个 Skill 强制单一 `run_skill`**：指导型 Skill 可组合多个工具，
  不应被强制入口；拒绝。
- **Adapter 激活直接修改 live registry，失败后尽力恢复**：运行中请求会
  看到半注册状态；拒绝。
- **P7 自动选择来源、重排或执行 Skill**：越过 Agent 自主边界；拒绝。

## Consequences

- 优点：外部资源可发现、按需查询、精确读取、追溯来源；Agent 保留目标与
  方法选择；预算/取消/部分失败/绑定隔离可验证；生命周期有所有权与回滚。
- 限制：
  - 查询/读取是确定性的简单合并，不做跨来源语义重排；高级检索留 P8。
  - Cursor 是受绑定约束的续页标识，不是授权凭证；每页重新检查访问范围。
  - Provider 仍需在自身边界限制下载/内存；P7 的接收后检查是第二道保护。
  - `listCapabilities` 属于 T2 的五类方法分派；T4 负责 `capability__list`
    工具、目录整形与 guide/executable 可用性。
  - 生产 `ExtensionLifecycleGuard` 与共享接纳窗口需应用组合层接线；P7
    核心不自造 Run 状态机。
  - 真实 Wiki/Memory/游戏 Adapter、长期记忆写入、Skill 学习/发布、分布式
    注册与多 Adapter 并发控制不在本批。
  - P3 诊断字段为可选增量；旧 Port 仍可只返回 entries/references。

## Validation

- P7-T0 至 P7-T7 分批实现、测试、双轴 `code-review` 后提交：
  `ac10a9d`、`8c06c24`、`04bc24d`、`389b15a`、`583a5ce`、`845bb2d`、
  `11da6c1`、`24e74f4`。
- 最终全仓 1018 pass / 0 fail；`npx tsc --noEmit` 通过。
- Extensions 测试（137 pass）覆盖：`validation.ts` 100 line / 99.76
  branch / 100 funcs；`resources.ts` 99.44 / 99.15 / 98.85；
  `adapter-registry.ts` 100 / 98.96 / 100；`capabilities.ts`
  100 / 100 / 100；`context-router.ts` 100 / 97.67 / 100；
  `resource-tools.ts` 100 / 98.98 / 100。aggregate 未覆盖分支已在任务
  文档逐项记录：`validation.ts` 可选 provider version 存在路径、
  `context-router.ts` 可选 request.limit 转发路径、`resource-tools.ts`
  与 `resources.ts` 的消息截断路径；均为正常/边界输入，不是信任边界
  被跳过的证据。
- T7 使用真实 P1/P2/P3/P4/P5/P6、脚本化模型、Fake ExecutionPort 与受控
  资源验证同 Session 的完整闭环；不把脚本化模型结果当作真实模型选择质量
  的证明。
- P7-T9 收尾批次补齐：带 version/contentHash 的引用省略 mode 时默认
  `exact`；工具 Handler 校验调用 Session 与绑定一致；T7 增加 Build 窗口
  guard 测试；required 来源的正常分页/截断不视为失败。
- 真实 Wiki/Memory/游戏 Adapter 接入（C 级）尚未完成；操作手册中的 C 级
  清单仍需逐项验收。

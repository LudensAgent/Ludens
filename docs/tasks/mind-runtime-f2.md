# MindRuntime F2 --- MindRuntimeInst 组合实施记录

| 项目 | 内容 |
|---|---|
| 批次 | F2 --- MindRuntimeInst Composition |
| 状态 | Complete（F2.1 `80b104a`；F2.2 `6c9c961`；F2.3 `fe01e2e`；F2.4 `c3f2c6e`；F2.5 `745b511`；F2.6 `ccda33f`） |
| 分支 | `dev/mind-runtime` |
| 基线 | `50c2c9c`（F1 closed） |
| 日期 | 2026-11-15 |
| 计划文档 | `ops/mind-runtime/mind-runtime-finalization-f2-mindruntimeinst-composition.md`（工作稿，`ops/` 被 git 忽略） |
| 范围 | 将 F1 已完成的 P0--P8 模块组合为一个 `MindRuntimeInst`；不重新设计模块 |

## 1. 问题与根因

F1 已逐模块收敛 P0--P8 的契约、测试与文档，但仓库没有生产组合层：

- 没有单一对象负责 Session、Reasoning、Context、AgentLoop、Event、
  Execution、Extension、Hooks、Metrics 与可选 Subagent 的所有权与接线。
- 直接由调用方拼装会导致重复的 Session/Run/Event/Execution 状态机、
  分散的 Tool/Adapter 注册、未覆盖的关闭清理，以及无法验证的
  owned/borrowed 语义。
- 组合测试暴露的是模块间的接线和生命周期缺口，不是模块内部契约缺陷。

因此 F2 的根因是**缺少显式组合与生命周期边界**，而不是某个模块实现错误。

## 2. 改进方案与批次

严格按计划文档 §8 分为六个包，每包独立审核、测试、提交：

| 批次 | 范围 | 状态 |
|---|---|---|
| F2.1 | Composition Contract & Factory Skeleton | Complete (`80b104a`) |
| F2.2 | Session, Reasoning & AgentLoop | Complete (`6c9c961`) |
| F2.3 | Tool, Extension & Resource Composition | Complete (`fe01e2e`) |
| F2.4 | Event Wakeup & Interrupt | Complete (`c3f2c6e`) |
| F2.5 | Execution, Hooks, Metrics & Subagents | Complete (`745b511`) |
| F2.6 | Lifecycle, Public API & Integration Tests | Complete (`ccda33f`) |

## 3. 实施记录

以下 3.1--3.4 为 F2.1，3.5 为 F2.2，3.6 为 F2.3，3.7 为 F2.4，
3.8 为 F2.5；后续批次按同样方式追加。

### 3.1 新增公共契约

- `packages/core/src/runtime/errors.ts`：`MindRuntimeError` 与稳定错误码
  （配置、输入、Session 状态/冲突/损坏、存储不可用、未实现、已关闭）。
  注：`not_supported` 已在 F2.4 移除；`event_ingress_failed` 在 F2.4 新增。
- `packages/core/src/runtime/types.ts`：
  - `MindRuntimeInstOptions`：F2.1 只接收有真实调用路径的依赖：
    borrowed `storage`/`prompts`/`context.ports`/`reasoning.policy`/
    `reasoning.pendingStore`/`observability` 钩子与 sink，owned
    SessionManager、per-Session ToolRegistry/Dispatcher/ContextEngine、
    ReasoningModeManager。
  - `MindRuntimeInst`：create/restore/run/publishEvent/getStatus/
    suspend/close/shutdown。`run` 与 `publishEvent` 在 F2.1 明确返回
    `not_supported`，不建立隐藏状态机。
  - `MindRuntimeRestoreResult` 保留 P1 `RestoreResult`，另报 `ready` 与
    `issues`，避免把部分设置伪装成完整成功。
  - `MindRuntimeSessionStatus` 报告持久状态、运行态、当前模式与开放执行。
- `packages/core/src/runtime/runtime.ts`：`createMindRuntimeInst` 工厂。
- `packages/core/src/runtime/index.ts`、包导出、根导出与
  `@ludens/core/runtime` 子路径。

### 3.2 工厂与校验

- 未知输入只在工厂边界校验一次；Session 相关错误统一映射为
  `MindRuntimeError`，不再泄漏原始 `SessionError`。
- 校验初始 Tool 定义、Access Policy、Prompts、Context Port 必需方法与
  可选 `read`、Reasoning policy/pending store/rate limit、Hook/Metrics
  配置与时钟/ID 生成器。
- 校验后的配置在构造时固定：初始 Tool、Access Policy、Prompts、Context
  Port 方法均以 `.bind` 捕获方法引用与 `this`，调用方后续修改不能改变
  组合调用路径。
- owned Hook/Metrics 的构造顺序保证配置失败不会遗留需要释放的 Hook
  manager；Metrics 无释放契约。

### 3.3 生命周期与所有权

- 每个实例同一时刻只组合一个 Session；第二个并发 Session 返回
  `session_busy`。这是 F2.1 的显式限制，见 §6。
- `createSession` 在本地组合成功后才发出 `session:ready`。带
  `gameAdapterId` 的 Session 在 F2.1 只保存身份，不发 ready；F2.3 接入
  Adapter 绑定/激活后再完成。
- `restoreSession` 调用 P1 restore，保留报告；无 Adapter 的 Session 为
  `ready: true`；带 Adapter 的 Session 为 `ready: false` + 明确 issue，
  直到 F2.3。
- `suspendSession` / `closeSession` 幂等处理已处于目标状态的 Session；
  非本实例组合的 Session 返回 `session_not_active`。
- `shutdown` 停止新准入、等待已准入的变更完成、释放组合状态与 owned
  Hook manager；不关闭持久 Session、不关闭调用方 storage、不声称取消
  外部工作。只读 `getSessionStatus` 在 shutdown 后仍可用于检查恢复状态。
- owned 释放失败由 `shutdown()` 直接传播；结构化清理报告/重试需要新的公共
  契约，留给 F3（见 §6 与 ADR 0011）。

### 3.4 测试

`packages/core/test/runtime/factory.test.ts`，表驱动为主：

- 工厂拒绝无效配置（存储、Prompts、Profiles、Tools、Context Ports、
  Reasoning、Observability、Clock/ID）。
- 实例隔离、Session 生命周期、幂等 suspend/close、重复 world Session
  冲突、非组合 Session 拒绝、缺失 Session/非法 ID。
- 外部实例关闭当前 Session 后的陈旧状态清理。
- 校验后配置固定（调用方改动初始 Tool 数组与 Policy 后仍可创建）。
- 延迟 storage 证明 shutdown 会等待已准入变更。
- Hook recorder 证明 `session:ready` 在 create/挂起后 restore 发出，
  重复 restore 与 Adapter-bound Session 不重复/不提前发出。
- 类实例的 Prompts/Policy/Ports 证明原型方法校验与 `.bind` 固定有效。
- `run` / `publishEvent` 明确返回 `not_supported`（F2.2/F2.4 已实现）。

### 3.5 F2.2 --- Session, Reasoning & AgentLoop

实际修改：

- `MindRuntimeInstOptions` 重新加入 borrowed `model: ModelProvider`；工厂校验
  provider id/generate。F2.2 直接使用该 provider；Hook/Metrics provider
  wrapper 属于 F2.5。
- 工厂创建唯一的 `AgentLoop`。运行时通过稳定的 routed
  `ToolRegistry`/`ToolDispatcher`/`AgentRequestBuilder` 把每次 Run 路由到
  当前 Session composition；routed registry 的变更方法显式拒绝，防止绕过
  组合生命周期。
- 自动注册核心 System Tool `reasoning__request_mode`（只读，无 side effect），
  使 Agent 能记录对未来 Run 的 Pending Mode Request。与调用方初始 Tool 的
  名称冲突在工厂期返回 `invalid_configuration`。
- `run(input)` 实现计划 §6.1 的直接 Run 流程：
  1. 校验 trigger/focus/signals/signal，并在任何 Pending 消费前重新读取
     Session，要求 status 为 active；
  2. 读取当前 mode，`peekPendingRequest`；
  3. 用 P4 policy 评估；成功切换时使用 `requestId` 记录关联；
  4. 仅在成功消费后 acknowledge 精确 request id；评估/切换失败不消费；
  5. 从同一个 pinned `ReasoningProfile` 派生 `AgentRunBudget` 与
     `ContextProfile`/model/reasoning/retrieval plan；事件附加 plan 的合并
     属于 F2.4；
  6. 通过 SessionManager 创建 Turn/Run，`user_input` 只由运行时写入一次
     user message；
  7. 使用生产 `createContextAgentRequestBuilder` 与单一 AgentLoop 执行；
  8. 按实际 `AgentRunResult` 持久化 Turn 状态；Run 状态由 P2 持久化。
- Run 期间只允许一个活动 Run；并发 Run 返回 `session_busy`。
  suspend/close 在活动 Run 期间显式返回 `session_busy`。
  `getSessionStatus` 暴露 `activeRun`。
- `shutdown` 先中止并等待活动或已准入未创建 Turn 的 Run 完成，再释放
  组合状态；只读 status 在 shutdown 后仍可检查持久状态。
- 调用方 AbortSignal 链接到内部 Run controller；已取消或中途取消的 Run
  返回 `interrupted`，Turn/Run 记录为 interrupted。
- Run setup 失败（如 user message 写入失败）时，尽力把已创建的 Run/Turn
  标记为 failed，再传播原始错误；AgentLoop 抛错时同样记录 failed。
- `budget_exhausted` 按 P2 契约是 completed Run；Turn 同样记录 completed，
  `AgentRunResult.endReason` 保留预算耗尽证据，并有专项测试。
- `publishEvent` 仍为 F2.4 staged；event suggested mode、事件 retrieval
  plan 合并与 interrupt 也在 F2.4 复用同一 `startRun` 入口实现（F2.4
  已实现）。F2.4 移除未使用的 `not_supported` 错误码，新增
  `event_ingress_failed` 用于 ingress 启动/订阅失败。

F2.2 测试（`packages/core/test/runtime/run.test.ts`）：

- Model → Tool → Result → Model 完整路径；transcript Tool Call/Result
  配对与 Run/Turn completed。
- Pending Mode Request：当前 Run 保持 fast；下一次 Run 消费并切到
  deliberate；再次 Run 不重复消费。
- policy 评估失败不消费 Pending；没有创建 Turn/Run。
- policy 拒绝 agent 请求时仍 acknowledge，不改变 mode；下一次 Run 不再消费。
- suspended Session 在消费 Pending 前返回 `session_not_active`；restore 后
  才消费。
- Run setup 写入失败时 Run/Turn 标记 failed。
- Provider 失败时 Run/Turn failed，transcript 只有 user message。
- 并发 Run 被拒绝；`getSessionStatus.activeRun` 在 Run 期间可见；
  suspend/close 在 Run 期间返回 `session_busy`。
- shutdown 中止并等待活动 Run；shutdown 会拒绝尚未创建 Turn 的已准入 Run。
- `budget_exhausted` 返回对应 endReason，Run/Turn 记录为 completed。
- 合法 focus/signals 被接受；非法 trigger/focus/signals/signal/sessionId
  在创建 Turn 前返回 `invalid_input`；非本实例 Session 返回
  `session_not_active`。
- 预取消与中途取消的 Run 返回 interrupted，Run/Turn 记录正确。

F2.2 Review 修复：

- Standards 指出并已修复：`suspendSession`/`closeSession` 在活动 Run 期间
  显式返回 `session_busy`；`shutdown` 先中止并等待活动 Run 完成，再释放
  组合状态；setup/loop 失败记录提取为 `persistFailure`；`mapTurnStatus`
  改为穷尽 switch；移除未测量的 `budgetPressure: false`；system/pinned Tool
  注册提取为共享函数；setup 失败测试改用公开的 `generateId` 注入坏消息
  ID，不再依赖 storage transaction 次数；增加 policy 拒绝请求仍被
  acknowledge 的负向测试；增加 Run 期间 suspend/close 与 shutdown 排空
  测试、Run 尚未创建 Turn 时 shutdown 的测试。
- 主动 Run 的 guard 与 shutdown 排空使用 `ActiveRun.controller` 与
  `runCompletion`；未使用的 `ActiveRun.done/resolveDone` 已移除。
  F2.4 interrupt 将复用该 controller。
- Spec 指出并已修复：在消费 Pending 前重新确认 Session active；移除
  F2.4 才可达的 event suggestion / retrieval plan 合并与对应 `StartRunInput`
  字段；移除 F2.5 才要求的 provider wrapper；`budgetPressure: false`
  已移除，未测量的事实不再伪造。`budget_exhausted` 的 completed 映射
  由 P2 契约决定，并用专项测试与注释保留 endReason 证据。
- 复审修复：`failureFromError` 保留 `MindRuntimeError`/`SessionError`/
  `AgentLoopError` 的真实 code，不再一律写 `internal_error`；suspend/close/
  restore 增加生命周期 admission lock，避免 Run 与关闭/挂起并发穿越；
  新增 lifecycle race 与 suspended-Session Pending 测试。

F2.2 覆盖率与例外：

- `runtime.ts` 97.76% line / 97.24% branch / 89.19% function（35 个 runtime
  测试；全量 1259 pass）。剩余主要缺口：
  - routed registry 的 register/unregister/get/list/definitions 是接口完整性
    防御方法，当前 AgentLoop 只调用 `snapshot()`；
  - routed request builder 的“无活动 Run”防御分支、Session 在读取后消失、
    shutdown 与 Run 启动的竞态中止、AgentLoop 抛错后的兜底状态写入属于
    防御路径，保留并在 F2.4/F3 硬化时验证。
- 后续批次必须保留这些防御路径，不得为追求覆盖率删除。

### 3.6 F2.3 --- Tool, Extension & Resource Composition

实际修改：

- `MindRuntimeInstOptions` 增加可选 borrowed `adapter`：
  `GameAdapterPort`、`binding`、`principalKey`、可选 general providers 与
  初始化超时。Session 的 `gameAdapterId` 必须与配置的 adapter 一致。
- 每个 Session composition 创建 owned `GameExtensionRegistry`：
  - 注册 general providers；
  - 在 Adapter 激活前把 P7 `resource__query`/`resource__read`/
    `capability__list` 注册进同一 ToolRegistry，使 Adapter 工具冲突在
    activation preflight 被拒绝；
  - 注册并激活 Adapter；Adapter 工具通过现有 ToolProviderPort 进入同一
    registry；
  - Adapter Context Ports 暴露给 ContextEngine；同一 source 上 Adapter
    ports 优先于调用方 ports，调用方 ports 补齐其余 source；
  - Adapter `getInitialContext()` 作为有界稳定 signal 注入每次 Run 的
    正常 context path，超长内容截断到 1000 字符。
- 组合层提供真实 `ExtensionLifecycleGuard`：活动 Run 期间结构性
  Adapter/Provider 变更被 `active_run` blocker 拒绝；内部 restore/close
  的 activation/deactivation 不受该 blocker 影响，因为它们不发生在活动
  Run 中。
- Adapter 身份与错误：
  - 未配置 Adapter 却指定 `adapterId` → `adapter_unavailable`；
  - Session adapter 与配置的 Adapter 不一致 → `binding_mismatch`；
  - 无 Adapter 时 restore 一个 Adapter-bound Session →
    `adapter_unavailable`；
  - Adapter activation/initialization/general-provider 冲突等
    `ExtensionError` 统一映射为 `adapter_unavailable` 或
    `invalid_configuration`，并清理已创建的 registry。
- `getSessionStatus` 暴露 committed `adapterView` 与
  `adapterInitialContext`；restore 返回 `adapter` view。
- close/shutdown/陈旧 Session 清理会 dispose ExtensionRegistry（deactivate
  Adapter、移除其工具、调用 Adapter shutdown hook）；持久 Session、
  Journal 与数据不被删除。
- 无 Adapter 时不注册 P7 resource tools；不建立第二套 Knowledge API，
  也不向 Core 添加游戏专用逻辑。

F2.3 测试（`packages/core/test/runtime/adapter.test.ts`）：

- Adapter knowledge Provider 通过 Context Ports 进入模型请求；Adapter
  general provider 出现在 committed view；调用方 knowledge port 不覆盖
  Adapter port。
- `resource__query` 发现并 `resource__read` 读取 Adapter knowledge；
  Tool Call/Result 配对完整。
- Adapter 只读工具 `game__look` 通过同一 ToolRegistry 执行。
- Adapter initial context 进入请求；超长内容截断。
- Adapter view 在一次 Run 前后 generation 不变（pinned view）。
- adapterId 绑定校验、缺失 Adapter、restore 重新激活 Adapter、
  Adapter-bound restore 缺少 Adapter、`session:ready` 携带 adapterId。
- Adapter 配置校验、重复 general/adapter provider、initial context 失败、
  initialize 失败后的清理、Adapter shutdown 失败在 close/shutdown 时报告
  `cleanup_failed`、restore 绑定到不同 Adapter 的拒绝。
- 无 access policy 时带副作用/权限的 Adapter 工具 fail closed；组合成功后
  持久化失败不留下 Session；组合错误后的清理失败与主错误合并报告。
- `run.test.ts` 增补：restore 在活动 Run 期间被拒绝；失败记录保留真实
  `MindRuntimeError` code。

F2.3 Review 修复：

- Standards 指出并已修复：`closeSession` 对已关闭 Session 也 dispose
  ExtensionRegistry；`clearRateLimitState` 与 dispose 用 try/finally
  保证清理；Adapter 初始化失败时报告清理失败而不是静默吞掉；提取
  `assertAdapterIdentity` 去除 create/restore 重复；`cleanup_failed`
  错误码恢复并用于 close/shutdown 的 Adapter 清理失败；移除未使用
  `ResourceProvider` import；测试 harness 与 `expectRuntimeError` 提取到
  `test/runtime/helpers.ts`。
- Spec 指出并已修复：先组合 Adapter/工具/ContextEngine，成功后才持久化
  Session；组合失败不会留下 active 但没有组合的孤儿 Session，也不会永久
  占用 worldSessionId；持久化失败会 dispose 已组合的 Adapter，并把清理
  失败合并进错误。Adapter initial context 记录实际 fetch 时间
  （`adapterInitialContextAt`），不再用 Session createdAt 冒充观察时间。
- 复审补充：`shutdown` 先尝试 dispose 组合、再尝试 dispose owned Hook；
  保留第一个错误并最终抛出，避免 Adapter 清理失败跳过 Hook 清理。
- Adapter initial context 仍使用 `observation` signal kind：P3 没有独立的
  静态事实 signal kind，来源由 adapter id 标注；这是 F2.3 的显式限制。
- 结构化 Adapter 变更入口仍不公开；`active_run` guard blocker 与
  register/unregister-during-Run 由 P7 模块测试覆盖，F2.6/F3 若增加公开
  变更 API 时必须补充组合级验证。

F2.3 覆盖率与例外：

- `runtime.ts` 97.83% line / 95.49% branch / 90.00% function（54 个 runtime
  测试；全量 1278 pass）。
- 剩余缺口：ExtensionLifecycleGuard 的 `active_run` blocker 在 F2.3 没有
  公开的结构性变更入口，仅由 P7 模块测试覆盖；routed registry 防御方法、
  Session 读取后消失、shutdown/Run 启动竞态中止、AgentLoop 抛错兜底写入、
  `failureFromError` 的 AgentLoopError/fallback 分支属于防御路径。
- 后续 F2.5/F2.6 接入 Execution/生命周期后必须验证这些路径，不得删除。

### 3.7 F2.4 --- Event Wakeup & Interrupt

实际修改：

- `MindRuntimeInstOptions` 增加 `events`：explicit borrowed sources +
  normalizer、wakeup rate limit、maxEventsPerProcess、ingress `onError`。
- 工厂创建一个 owned `EventManager`（并安装一次 Hook/Metrics wrapper）：
  - stable Observation id `msg_obs_<eventId>`，重复观察幂等；
  - in-memory `WakeupDeliveryStore` 以 delivery key（primary event id）
    记录成功接纳的 Turn/Run；
  - `createSessionWakeupPort` 的 `startTurn` 使用 composition 的同一
    `startRun`，并传入 EventManager 已创建的 Turn、retrieval plan 与
    suggested mode，不建立第二条 Run 路径；
  - `RunInterruptPort` 只接受当前活动 Run 的 id，abort 后等待
    `runCompletion`，确保安全结束。
- `publishEvent` 校验 event/signal 输入、Session 归属与生命周期状态，
  publish 后 process；返回完整 `EventProcessResult`。
- 每个 Session composition 为 explicit sources 与 Adapter event
  source/normalizer 创建 `EventIngress`：
  - create 组合成功后、持久化 Session 前 start；start 失败回滚已订阅
    来源并返回 `event_ingress_failed`，不留下 Session；
  - restore 重新 start（幂等，不重复订阅）；
  - suspend stop 订阅，停止 Event wakeup 准入；
  - close/shutdown dispose 订阅并清理 Session-scoped event state。
- Event context 提供真实 `sessionStatus`、`currentMode` 与活动 Run 事实；
  活动 Run 期间普通事件由 P5 policy defer，不创建 Turn。
- Event suggested mode 与事件 retrieval plan 通过 P4 policy 与 profile
  plan 合并；建议仍是 advisory，最终 profile/budget 固定于该 Run。
- `shutdown` 在释放组合后 dispose EventManager；所有 cleanup 独立尝试并
  保留首错。

F2.4 测试（`packages/core/test/runtime/event.test.ts`）：

- passive 事件被消费但不创建 Turn/Run。
- 活动 Run 期间事件 deferred，不创建第二个 Turn。
- 高 urgency 事件 wakeup 通过同一 AgentLoop/context 路径，Turn 为
  `game_event`、Run 完成，Observation 进入模型请求。
- 重复 delivery key 不创建重复 Turn/Run。
- critical interrupt 中止当前 Run，等待其结束，再以 deliberate profile
  启动新 Run；首个 Turn interrupted，新 Turn completed。
- explicit source 在 create 后订阅、suspend 停止、restore 重连、close
  释放，且无重复订阅。
- Adapter event source 通过同一 ingress 订阅。
- `publishEvent` 边界校验、raw MindEvent 路径、wakeup start 失败把 Turn
  标记 failed、ingress 订阅失败不持久化 Session、restore ingress 失败
  返回 `ready:false` + issue 且可重试、生命周期变更期间事件被拒绝。
- delivery state 按 Session 隔离，并在 close 时清除；同一 event id 在新
  Session 中仍可正常 wakeup。
- ingress 拒绝属于其他 Session 的 signal，不会向未组合 Session 写入
  Observation 或 Turn。
- `run.test.ts` 增补 AgentLoop start 失败与 raw setup 错误的 failed 证据。

F2.4 Review 修复：

- Standards：`publishEvent` 复用 `processSessionEvents`；ingress publisher
  先 `requireComposition`，拒绝 foreign signal；wakeup 输入合并为
  `wakeup` bundle；merge 优先级加注释；run.test 复用 `helpers.ts` 的
  `readSessionRecords`/`waitFor`；event.test 提取 gated storage helper；
  文档同步 `not_supported` 移除与 `event_ingress_failed` 新增。
- Spec：WakeupDeliveryStore 改为 per-Session 并在 close/shutdown 清除，
  避免跨 Session 碰撞与无限增长；restore ingress 失败不再抛错，而是返回
  `ready:false` + issue；`events.wakeupRateLimit` 在工厂期校验
  `windowMs`/`maxWakeups`。
- 复审去除了 routed request builder 的不可达 null 分支；branch 覆盖达到
  95.09%。

F2.4 覆盖率与例外：

- `runtime.ts` 98.50% line / 95.20% branch / 90.63% function（72 个 runtime
  测试；全量 1296 pass）。
- 剩余未覆盖分支均为防御/不可达路径：interrupt 目标不匹配、eventContext/
  startRun 的 Session 消失、ExtensionLifecycleGuard 的 `active_run`
  （F2.4 仍无公开结构性变更入口）、routed registry 接口方法、dispose/
  shutdown 的 defensive catch、shutdown/Run 启动竞态中止。function 覆盖
  90.63% 的缺口同属这些防御方法；不得为覆盖率删除。
- 已接受限制：WakeupDeliveryStore 为 per-Session in-memory；close 清除，
  但重启后的 delivery 对账仍属 F3。deferred 事件保留在队列中，由下一次
  publish/ingress process 推进，不在 Run 结束后自动 drain。ingress 在
  Session 持久化前建立订阅，极早期事件可能被拒绝并通过 `onError` 报告。
  无公开 Adapter 结构性变更 API，register/unregister-during-Run 仍由 P7
  模块测试覆盖。
- P5 `process` 在 wakeup-started Run 执行期间持有 per-session lock，因此
  该 Run 期间到达的 interrupt 事件要等 Run 结束才能处理。F2.4 的 interrupt
  验证覆盖 direct Run；wakeup-started Run 的 interrupt 必须作为 F3 handoff
  处理，不得声称已覆盖。

### 3.8 F2.5 --- Execution, Hooks, Metrics & Subagents

实际修改：

- `types.ts` 增加 `MindRuntimeExecutionOptions`、`MindRuntimeSubagentOptions`、
  `MindRuntimeRestoreResult.executionRecovery` / `observedNotices`，以及
  `MindRuntimeInst.deliverPendingNotices`。`execution.journal` 为显式借用；
  未提供 `subagents.artifacts`/`journal` 时使用 runtime-owned in-memory
  默认值。
- 工厂期校验 execution journal（五个方法）、port（start/getStatus/cancel/
  subscribe + binding）、origin/version guards 与 tools 工厂；校验
  subagents runner/resolveWork/artifacts/journal/maxResultBytes/admission。
  `execution` 未配置 journal、Adapter 暴露 port 却未配置 execution、或
  `execution` 无 port 且 Adapter 无 port，都在 create/restore 组合期以
  `invalid_configuration` 拒绝，不留下 Session。
- 每个 Session 组合一个 `ExecutionRuntime`：
  - 显式 port 优先，否则使用已激活 Adapter 的 execution port；显式 port
    与 Adapter binding 不一致时以 `binding_mismatch` 拒绝；
  - 默认 `ExecutionOriginValidator` 只读 P1 transcript，要求 ToolCall 属于
    当前 Session、Turn、Run；伪造 origin 在 port 调用前被拒绝；
  - `execution.tools(runtime)` 在 Adapter 工具之后注册，命名冲突以
    `invalid_configuration` 拒绝；
  - P6 Journal 仍是执行事实的唯一来源，composition 不重写记录。
- `createExecutionReceiptBarrier` 与 `createExecutionNoticeBridge` 接到同一
  wrapped `EventManager` 与 `eventContext`；bridge 的 wakeup 经
  `WakeupPort` → 同一个 `startRun`/AgentLoop，不建立第二条 Run 路径。
  Notice 事件与 Observation 仍由 P5 决定。
- `deliverPendingNotices(sessionId)` 是显式、Session-scoped 的交付检查：
  - 按 Journal pending 记录逐页处理未 settled notice，返回本轮 observed
    数量；已 settled notice 不重复交付；
  - 每次交付从 Journal 持久化的 stage 重试（observation 或 wakeup），
    不重新执行外部工作；
  - 活动 Run 或生命周期变更期间拒绝，避免与 Run/close 竞态。
- 交付触发覆盖 P6 §9.6 的四个入口：
  - 新终态：`ExecutionRuntime.onNotice` 在 Journal 写入 notice 后通知
    composition；不改变执行状态；
  - Run 安全收尾：Run/Turn 持久化后通过 `deliveryTail` 调度；
  - restore：恢复后做一次交付检查；
  - 有界重试：bridge 返回 pending/wakeup-pending 且带 `nextAttemptAt`
    时，按该时间调度一次重试（1 秒真实下限，最长 60 秒），timer
    `unref` 并在 close/suspend/shutdown 清除。
  wakeup 仍经同一 `startRun`。交付失败经 `events.onError` 报告并保留在
  Journal；shutdown、close/suspend/restore 与公开交付入口都会等待
  delivery tail，避免在交付期间释放组合。
- close guard：`closeSession` 在任何 Journal 仍有非终态执行、未 settled
  notice、pending Ref 或不确定状态时返回 `session_busy`，列出执行 id；
  同时检查 P1 `listOpenExecutionRefs`，防止没有 Journal 记录的 legacy
  open ref 被当作可安全关闭。guard 只报告，不 cancel、不 settle、不改写
  执行。`suspendSession` 不伪造 close 语义，仅停止 ingress；外部执行在
  suspend 后继续，notice 由后续交付处理。
- restore：
  - 先恢复 P1 Session，再对 game/subagent `ExecutionRuntime` 执行
    `recover({sessionId})`；recovery 只对账，不重跑已接受执行；
  - 每个 runtime 的 `listOpenExecutionRefs` 按 capability 过滤：game
    port 不会查询 research ref，subagent port 不会查询 game ref；没有
    对应 runtime 的 open ref 以 issue 报告并使 `ready:false`；
  - P1 `repairs` 与 interrupted Runs 作为 diagnostic issue 返回；
  - 随后做一次 notice 交付检查；仍处于 lifecycle lock 时 wakeup 会保留
    为 `pending_wakeup`，恢复完成后可显式重试；
  - `executionRecovery` 优先返回 game 的 P6 recovery report；仅当 game
    runtime 不存在，或其 recovery 在产生任何一页报告前失败时才回退到
    subagent report。若 game 已产生部分页后失败，保留该部分 game report，
    并在 issues/ready 中报告失败。`observedNotices` 记录本轮 observed
    数量；recovery/delivery 抛错会使 `ready:false` 并写入 issue。
- 可观测性：
  - `wrapModelProvider` 在工厂中只安装一次，单个 AgentLoop 使用 wrapped
    provider；不重复包装；
  - 每个 Session 的 Dispatcher/ContextEngine 与工厂 EventManager 各安装
    一次 Hook/Metrics wrapper；Hook 抛错只记录，不改变 Run 结果；
  - 借用 Hooks/Metrics 不释放；owned 后端仍由 shutdown 释放。
- 可选 Subagent 组合：
  - `createSubagentExecutionPort` + per-Session `ExecutionRuntime`，使用独立
    binding 与 Journal（与 game Journal 相同则配置期拒绝），通过同一
    P6/notice 路径交付 research 结果；
  - research notice 使用专用 `eventForNotice`：Observation 包含任务状态、
    短结论、completeness、limitations、evidence ids 与 report resultRef，
    source 为 `research`、evidence 为 `direct_observation`，并做长度约束；
  - `resolveWork` 结果必须把 grant owner 绑定到父 Session，且
    `childSessionId` 不能等于父 Session，否则释放 resources 并拒绝；
    release 失败会附加到拒绝原因，不会被静默吞掉；
  - 可选 `SharedAdmissionWindow` 在 resolveWork 后获取 read lease，并包装
    `resources.release()` 在释放时归还；重复 release 幂等；
  - 注册 `subagent__research` / `subagent__result` / `subagent__cancel`
    工具；权限仍由 Dispatcher access policy fail-closed 决定；
  - `maxResultBytes` 透传；artifact/journal 未注入时使用 owned in-memory
    默认值（不提供跨进程恢复）。
- `SessionComposition.dispose()` 顺序：ingress dispose → 两个
  ExecutionRuntime shutdown（取消订阅）→ Adapter/Extension shutdown；每步
  独立尝试并保留首错。

F2.5 测试（`packages/core/test/runtime/execution.test.ts`，50 个）：

- 外部执行组合、工具启动、close guard 阻断（含 P1 open ref 与未交付
  notice）、receipt barrier 等待、notice 交付与 wakeup 使用同一 AgentLoop；
- 新终态触发交付、Run 收尾触发交付、restore 交付、活动 Run 期间 deferred
  后由有界 timer 重试并最终 settle；contended Journal 更新也由 fallback
  timer 重试并 settle；
- restore 恢复终态执行与 pending notice，不重跑外部工作；prepared 记录
  以 `prepared_not_dispatched` 报告；game-only 与 subagent-only 两种组合
  在超过 50 条 pending 记录时都继续分页，并把全部页合并进公开
  `executionRecovery`；legacy open ref 只在第一页扫描一次，不重复查询
  port；P1 interrupted-run repair 被报告；
- 无 P6 runtime 时 P1 open external refs 使 `ready:false` 且 close 被阻断；
- 两个 runtime 同时 restore 时，game port 不会收到 research execution id；
- recovery/delivery 失败写入 issue 并使 `ready:false`；scheduled delivery
  失败进入 `events.onError`；
- 伪造 ToolCall/run origin 在 port 调用前被拒绝；
- orphan notice 保持 `pending_observation`，第二次交付从持久化 stage 重试；
- 已 settled notice 不重复交付；wakeup Run 失败仍视为已交付，不重复；
- research Observation（completed 与 failed）包含 execution id、状态、
  结论、completeness、limitations、evidence 与 report ref；
- Hook 抛错不改变 Run，Metrics 每个 model call 只计一次；
- Subagent：owner 不匹配、child Session 等于父 Session、admission blocked、
  release 失败均在 runner 前拒绝并保留证据；无 admission 时正常执行；
  admission lease 在 runner 结束时释放且重复 release 幂等；
- Adapter execution port 无 Journal、无 port、执行工具命名冲突、game 与
  subagent 共用 Journal 均在组合期拒绝；活动 Run 期间 notice 交付被拒绝；
- 每个 execution/subagent 公共配置面（originValidator、versionGuard、
  tools、port binding、maxResultBytes、runner、resolveWork、artifacts、
  journal、admission 与 journal/port 方法集）都有构造期拒绝用例；
  ExecutionRuntime unsubscribe 失败在 close 时报告。
- 测试夹具集中在 `preparedRecord`、`toolExecutionIds` 与
  `seedTerminalNotice`；后者镜像 P6 持久化的 notice id 推导，并在注释中
  说明，避免 recovery 追加 repair notice。
- research summary 对长结论/长 limitations 做了分项预算：report、
  completeness、evidence、limitations 计数与文本位于 conclusion 之前，
  最终长度上限只会截断最后的 conclusion，不会丢失必需字段。

- `factory.test.ts` / `event.test.ts` 的 restore 断言同步：P1 suspended
  Session 激活的 repair 作为精确的非阻塞 issue 返回。

F2.5 覆盖率与例外：

- `runtime.ts` 98.81% line / 95.42% branch / 93.06% function（122 个 runtime
  测试；全量 1346 pass）。
- 剩余未覆盖分支均为防御/竞态/不可从公共 API 触发的路径：
  interrupt target 不匹配、eventContext/startRun 的 Session 消失、
  ExtensionLifecycleGuard blocked（无公开结构性变更入口）、routed
  registry 的 register/unregister/get/list/definitions（仅 Loop 内部使用）、
  dispose/shutdown 的 cleanup catch、shutdown 期 Run abort 竞态、
  deliverPendingNotices 的 lifecycleLock 分支，以及 timer 在 composition
  切换后的早退分支。这些路径需要人为注入故障或暴露内部视图才能覆盖；
  不得为覆盖率删除防御。公共配置校验、recovery 分页、research
  Observation 与 retry 路径均已覆盖；branch 覆盖满足 ≥95% 目标。
- 已接受限制见 §6。

### 3.9 F2.6 --- Lifecycle, Public API & Integration Tests

实际修改：

- 生命周期清理补齐：
  - 外部关闭（`clearClosedActive`）与本实例 `closeSession` 的 already-closed
    分支现在都同步 `clearRateLimitState(sessionId)`，不再只释放组合；
  - `shutdown` 在释放活动组合前清理该 Session 的 reasoning 速率状态；
  - 所有清理步骤独立尝试并保留首错，不因一个失败跳过其余释放；
  - `suspendSession` 保持幂等：只停止 ingress 与 notice retry timer，不
    取消外部执行、不宣称执行已停止；close 继续经过 P6 close guard 与 P1
    open-ref 检查。
- 释放顺序固定并记录：ingress dispose → game/subagent ExecutionRuntime
  shutdown（取消订阅，不取消外部工作）→ Adapter/Extension shutdown；
  shutdown 随后 dispose EventManager、owned HookManager。owned Metrics
  无释放契约；borrowed Hooks/Metrics 不释放。Session storage、Journal、
  Research Artifact/Ref 不被 runtime 关闭或删除。
- 公共导出已核对：`@ludens/core/runtime` 导出 errors/types/factory，
  `@ludens/core` 再导出 runtime；F2.6 未新增公共类型。
- 新增 `examples/mind-runtime/run.ts`：使用 fake ModelProvider 与
  reference Adapter 完成 create → Run → Tool → Result → Model →
  completed，打印 session/run/tool/adapter/transcript 事实，并在
  close/shutdown 后释放 storage。`node examples/mind-runtime/run.ts`
  可直接运行。
- 新增 `docs/adr/0011-mind-runtime-composition.md`：记录单一组合对象、
  单活动 Session、单一 Run 入口、生命周期/清理顺序、执行/通知、
  Subagent、可观测性与持久化决策，以及 F3 硬化项。

F2.6 测试（`packages/core/test/runtime/integration.test.ts`，2 个）：

- adapter-backed 全链路：create、adapter initial context、Model → Tool →
  Result → Model 完成、adapter view pinned、shutdown 后同 storage 新实例
  `not_loaded` → restore `ready` → 再运行、close 幂等、suspend 对 closed
  无副作用、storage 中 Session/Transcript 保留。
- external execution 恢复：启动 long task 后 shutdown（port 取消订阅），
  新实例 restore 返回 recovery report、不重复启动执行、Journal 记录保留
  且 shutdown 后仍可读。

F2.6 覆盖率与例外：

- `runtime.ts` 98.75% line / 95.70% branch / 93.10% function（124 个
  runtime 测试；全量 1348 pass）。
- 新增未覆盖分支为生命周期 cleanup 的防御 catch（reasoning rate-limit
  clear 失败），与既有 dispose/shutdown 防御路径同类；新增 `releaseComposition` 已被覆盖；
  未覆盖 function 均为既有防御/routed 路径；已记录，不为覆盖
  率删除。
- 示例位于包 tsconfig 之外，`node examples/mind-runtime/run.ts` 已实际
  执行验证；不纳入 `npx tsc --noEmit`，作为已记录限制。
- 已接受限制见 §6。

## 4. 验收与验证

F2.1 验收（计划 §8.1）：

- [x] 工厂校验配置；无效输入在构造期失败。
- [x] 每个实例拥有隔离的 SessionManager、ToolRegistry、Dispatcher、
      ContextEngine 与 ReasoningModeManager。
- [x] 无游戏逻辑、无全局可变单例。
- [x] 公共契约与 `@ludens/core/runtime` 导出存在。
- [x] 未提前加入事件/执行接线；`run`/`publishEvent` 明确 staged。

F2.6 验收（计划 §8.6）：

- [x] suspend/close/shutdown 幂等；重复调用不产生第二次状态转换。
- [x] Session-scoped Reasoning 速率状态、Event 队列/交付状态、
      Extension/Adapter 视图在 close/shutdown 清理；外部关闭同步清理。
- [x] owned 组件按 ingress → execution → extension → event → hooks 顺序
      释放，每步独立尝试并保留首错。
- [x] Session/Transcript/Journal 在 shutdown 后保留并可被新实例恢复；
      Checkpoint、Research Artifact/Ref 由借用 store 持有，runtime 没有删除
      路径，测试未额外断言其内容。
- [x] 聚焦端到端测试覆盖 create/run/tool/result/complete、restore 不重跑
      外部执行、adapter view stable、shutdown 后 Session/Transcript/Journal
      保留；事件 wakeup 同一 AgentLoop、receipt barrier、实例隔离分别由
      `event.test.ts`、`execution.test.ts`、`factory.test.ts` 覆盖。
- [x] 最小可运行示例 `examples/mind-runtime/run.ts` 使用 fake
      ModelProvider 与 reference Adapter。
- [x] `@ludens/core`/`@ludens/core/runtime` 导出核对；ADR 0011 记录最终
      组合契约。

F2.5 验收（计划 §8.5）：

- [x] 外部执行语义正确：ToolCall → P6 start → 终态 snapshot →
      Journal notice；origin 从可信 ToolCallContext 复制，伪造 origin 被拒绝。
- [x] Receipt barrier 在原始 Tool batch 未完全配对前不写入终态 notice。
- [x] Notice 交付从 Journal 持久化 stage 重试；settled notice 不重复交付。
- [x] Hook 抛错被隔离，Run 仍完成；Metrics 每个 model call 只记录一次。
- [x] Subagent 使用独立 child Session/resources 与独立 binding；
      owner、grant、admission 在 runner 启动前校验，权限仍由 Dispatcher
      access policy 决定。
- [x] close 在未完成执行/未交付 notice 时被 guard 阻断；restore 只对账，
      不重跑已接受外部工作。

执行结果（`packages/core`）：

```bash
npx tsc --noEmit
node --test "test/runtime/*.test.ts"
node --test --experimental-test-coverage "test/runtime/*.test.ts"
node --test "test/**/*.test.ts"
```

- Typecheck：通过。
- 聚焦测试：F2.1 factory 19 pass；F2.2--F2.4 run 20 pass；F2.3 adapter
  17 pass；F2.4 event 16 pass；F2.5 execution 50 pass；F2.6 integration
  2 pass；runtime 合计 124 pass。
- 最小示例：`node examples/mind-runtime/run.ts` 输出 completed、2 次 model call、1 次 tool call、adapter active、4 条 transcript。
- 全量套件：1348 pass / 0 fail。
- 组合覆盖率（F2.1--F2.6）：`runtime.ts` 98.75% line / 95.70% branch /
  93.10% function；`errors.ts`、`types.ts`、`index.ts` 100%。
- F2.1 单独覆盖率（F2.2 扩展前）：`runtime.ts` 100% line / 98.39% branch /
  93.33% function。
- 已记录例外：routed registry 的接口防御方法与 routed builder 的“无活动
  Run”保护、Session 读取后消失、shutdown 与 Run 启动竞态中止、AgentLoop
  抛错后的兜底写入、`failureFromError` 的 `MindRuntimeError`/
  `AgentLoopError` 分支、ExtensionLifecycleGuard blocked 返回、delivery
  切换后的 timer 早退、`deliverPendingNotices` 的 lifecycleLock 分支、
  shutdown 中 owned Hook/Event dispose 的防御 catch。分支覆盖 95.70%
  满足 ≥95% 下限；这些防御路径已逐项记录，不得为覆盖率删除。
- ADR：最终组合契约记录在 `docs/adr/0011-mind-runtime-composition.md`；
  F2.1/F2.5 的契约细节仍由本记录与源码 JSDoc 记录。

## 5. Review 记录

| 轮次 | Standards | Spec | 处理 |
|---|---|---|---|
| 1 | Findings | Findings | 移除未接线选项；统一错误翻译；补所有权文档；加显式 Context Ports；扩展测试 |
| 2 | PASS（1 blocker） | FAIL | 移除无调用路径的 `interruptActiveRun`；端口方法校验；配置固定；restore readiness 诚实化；shutdown 排空队列；状态只读可用 |
| 3 | 无 hard finding | PASS | 端口方法类型与接口绑定；测试表驱动；`.bind` 固定原型方法；补齐 drain 与 `session:ready` 验证 |
| Final | PASS | PASS | 校验可选 `read`；Metrics 先于 Hooks 构造；移除推测性 dispose catch 与未使用错误码；补版本化记录；增加 partial ports 与持久模式状态测试 |

最终结果：**PASS**（F2.1 范围）。命名 `MindRuntimeInst` 由任务文档指定，
保留；`runtime/validation.ts` 拆分涉及模块边界，未在本批次进行。

F2.2 Review：

| 轮次 | Standards | Spec | 处理 |
|---|---|---|---|
| 1 | Findings | Findings | 活动 Run 期间 suspend/close guard；shutdown 中止并排空 Run；失败记录提取；`mapTurnStatus` 穷尽；移除未测量 `budgetPressure`；消费 Pending 前重查 active；移除 F2.4/F2.5 越界接线；真实失败 code；生命周期 admission lock；预算耗尽/挂起 Pending/生命周期竞态测试 |
| Final | PASS | PASS | 代码与记录一致性通过；剩余缺口仅防御/F2.4/F3 路径 |

F2.2 最终结果：**PASS**。F2.2 重新加入公共 `model` 是计划 §4 与 F2.2
的明确要求，不是未经批准的公共契约扩张。

F2.3 Review：

| 轮次 | Standards | Spec | 处理 |
|---|---|---|---|
| 1 | FAIL | FAIL | close/shutdown dispose 顺序；清理失败报告；adapter identity 去重；test helper 提取；memory precedence；restore 绑定/运行期测试；权限 fail-closed；组合先于持久化以消除孤儿 Session；initial context 真实时间戳；文档计数 |
| 2 | FAIL（文档） | PASS | 修正 per-file 计数与覆盖数字；列入新增测试 |
| 3 | FAIL（shutdown） | PASS | shutdown 独立尝试组合与 Hook 清理并保留首错；新增 shutdown 清理失败测试 |
| Final | PASS | PASS | 54 runtime / 1278 full；97.83/95.49/90.00；剩余缺口均为已记录防御/F2.4 路径 |

F2.3 最终结果：**PASS**。

F2.4 Review：

| 轮次 | Standards | Spec | 处理 |
|---|---|---|---|
| 1 | PASS（judgement） | FAIL | ingress 绑定 active composition；per-Session WakeupDeliveryStore 并在 close 清除；restore ingress 失败返回 `ready:false` + issue；wakeupRateLimit 工厂校验；publishEvent 复用 processSessionEvents；wakeup 输入 bundle；helper 去重；文档同步 |
| Final | PASS | PASS | 补 events 配置校验测试；记录 P5 process lock 下 wakeup-Run interrupt 为 F3 handoff；72 runtime / 1296 full；98.50/95.20/90.63 |

F2.4 最终结果：**PASS**。

F2.5 Review：

| 轮次 | Standards | Spec | 处理 |
|---|---|---|---|
| 1 | Findings | Findings | 修正测试计数、restore 精确断言、`journal` 改为必填、`as never` 移除、import 分组、release 失败证据、`registerComposedTool` 命名、测试 compose helper、失败注入改为按 page size；Spec：补 Run 收尾自动交付、P1 open-ref close guard、双 runtime 按 binding 过滤 recovery refs、child Session 必须不同于父 Session |
| 2 | 1 hard doc + judgement | FAIL（3 findings） | 修正 stale 95.05 与命令证据；补 research observation 专用 mapping 与测试、新终态/有界 retry 触发、game/subagent Journal 必须不同、`assertJournal` 去重、`composition!` 移除、`.some()` 断言消息；剩余 judgement 记录为 F2.6 结构复核 |
| 3 | 1 hard（覆盖例外声明不准确）+ judgement | FAIL（3 findings） | 补 execution/subagent 公共配置字段的构造期拒绝用例；research Observation summary 加入 execution id 与 limitations 文本；recovery 按 cursor 分页并合并报告；contended Journal 更新使用 fallback retry timer；分支覆盖回到 95.19% |
| 4 | 1 hard（测试夹具重复）+ judgement | FAIL（1 medium） | 集中 `preparedRecord`/`toolExecutionIds`/`seedTerminalNotice`；抽 `runDeliveryPass`；`deliveredNotices` 改名 `observedNotices`；research summary 分项预算并覆盖长 conclusion/limitations；P6 legacy ref 只扫首页；补 resolveWork/artifacts/journal/port 方法拒绝行 |
| 5 | PASS（judgement cleanup） | FAIL（1 medium） | 修正 subagent-only recovery 只暴露第一页的合并 bug（新增 51 条记录测试）；P6 legacy 块重新缩进；内部 `delivered` 改名 `observed`；抽出 `isResearchCapability`；测试通知夹具抽 `noticeDelivery`；`toolExecutionIds` 用类型收窄替代 `!` |
| 6 | 1 hard（异常清单遗漏 shutdown timer 清理）+ judgement | PASS | 移除 shutdown 中不可达的 timer 清理循环（dispose 已清理活动组合）；新增 shutdown-with-retry-timer 测试；用 `isGame` 解耦 label 与控制流；在 51 条记录测试中加入 legacy ref，断言只扫描/查询一次； |
| 7 | PASS（test-quality notes） | 1 minor（game recovery 失败时丢失 subagent report） | 修正 report 选择为 game ?? subagent，新增 game recovery 失败回退测试；shutdown 测试改名为 shutdown-path 回归；抽 `seedPreparedPages` 消除重复； |
| 8 | 1 hard（game 回退措辞不精确）+ judgement | PASS | 文档改为“game 未产生任何页时回退；部分页失败保留部分 game report”；移除 `aggregate !== null` 与 `active !== null` 的冗余判断； |
| 9 | PASS | PASS | 文档/代码一致性由双方独立复跑确认；无新增 hard finding |
| 10 | PASS | PASS | 仅移除 `hasSubagentRuntime` 的冗余 `active !== null &&`；双方确认行为不变 |

F2.5 最终结果：**PASS**。

F2.6 Review：

| 轮次 | Standards | Spec | 处理 |
|---|---|---|---|
| 1 | PASS（judgement） | FAIL（2 medium + 2 low） | 抽出 `releaseComposition` 并让 normal close 也保留首错；明确 shutdown 期限/结构化报告属于 F3 且不在已批准 F2.6 包内；验收声明改为引用实际覆盖测试；ADR 状态改为 Proposed；集成测试 after hook 先 shutdown 再 cleanup |
| 2 | PASS | PASS（1 doc blocker） | 删除“外部关闭不清理 rate limit”的过期限制条目；修正测试文件引用与 function 覆盖措辞；移除未使用 import；after hook 增加逐步容错；同步 ops 计划 |
| 3 | PASS | PASS | 一行 §3.1 修正由双方确认；无新增 hard finding |
| Final | PASS | PASS | — |

F2.6 最终结果：**PASS**。

F2.5 被拒绝的 finding（含理由）：

- 结构化 `issues`（Standards，judgement）：`MindRuntimeRestoreResult.issues`
  是 F2.1 已冻结的 `string[]` 公共契约；改为结构化对象属于公共契约变更，
  按 AGENTS §6.1 需单独批准，推迟到 F2.6 ADR/契约收敛。
- 合并四个重复 fake ExecutionPort（Standards，judgement）：三个既有 fake
  位于其他测试套件，属于 F2.5 之外的跨套件测试重构；本批次仅新增
  `runtime/execution.test.ts` 自己的 fake，不扩大范围。
- suspend 增加 blocking guard（Spec）：P6 close guard 的语义是防止在仍有
  未完成外部工作时关闭 Session；suspend 保留组合并允许外部工作继续，
  强制阻断会变成过度限制。已在 §6 明确 suspend 不改变外部执行语义。
- P1 repair/interrupted-run issue 属于 scope creep（Spec）：F2.1 已记录的
  handoff 明确要求 F2.5 把 P1 restore report 事实并入 `issues`，不能继续
  宣称完整就绪。
- 将 `createSessionComposition` 的 execution/subagent 块拆成独立 helper
  （Standards round 2，Long Function）：该块需要 ToolRegistry、Extension
  registry、origin validator、cleanup 顺序与 notice source 共享状态；拆分会
  引入参数较多的中间层并拆分错误清理路径。当前边界仍是一次完整组合，
  F2.6 的 ADR/结构调整统一评估，不在 F2.5 尾部做高风险重构。
- research 权限交集由 P7 `resolveWork` 负责（child tools/grant/视图），
  F2.5 只校验 owner、child Session 非父 Session、admission 与独立 binding；
  不复制 P7 的权限子集算法，避免两套判定漂移。child transcript 不由主
  runtime 读取。
- research event 的 `evidence: direct_observation`（Round-4 Standards）：
  父 Agent 直接收到 P7 artifact，这是直接观察；summary 以 `Research` 与
  execution id 标明来源，payload 保留 report/completeness/limitations。
  子 Agent 的结论是报告内容，不在父 Observation 中伪装成父级直接事实。
- `mergeRecoveryReports` 显式枚举计数字段（Round-4 Standards）：这是
  有意的逐字段合并；使用泛型 spread 会在 P6 新增字段时静默漏计。保留
  显式清单并由测试验证 checked/issues 求和。

## 6. 已接受限制 / F3 Handoff

- F2.1 每个运行实例组合一个 active Session。并发多 Session 需要独立的
  Adapter/Tool/Extension 路由层，不能在共享状态上临时叠加。已挂起但仍被
  本实例组合的 Session 同样占用该槽位；需先 restore/close 或使用新实例。
- 调用方必须把返回的 `MindSession` 视为只读快照；F2.1 的组合身份检查
  依赖该对象，外部改写属于调用方契约违规。若后续需要防御性隔离，应在
  F3 统一处理，而不是在身份检查处逐点克隆。
- Adapter-bound Session 在 F2.1 为 `ready: false`；F2.3 必须替换为真实
  Adapter 绑定、Provider View 与 readiness。
- F2.1 的 `ready` 只反映本地组合与 Adapter 限制，未消费 P1 报告中的
  `openExternalExecutionIds` / `repairs`。F2.5 接入 P6 对账时，必须把这些
  报告事实并入 `ready`/`issues`，不得继续宣称完整就绪。
- F2.4 必须在 F2.2 的 `startRun` 入口上补充 event suggested mode 与事件
  retrieval plan 合并，不得建立第二条 Run 路径。事件建议失败与直接 Run
  一样不消费 Pending。
- F2.2 当前只允许一个活动 Run；并发 Run 被拒绝。F2.4 的 interrupt 必须
  针对该活动 Run 并等待其安全结束。
- `getSessionStatus` 未与变更串行化，可能观察到瞬时状态；F3 硬化。
- 若 Session 已被其他实例关闭，本实例的 `closeSession` 会清理陈旧组合
  状态，并同步 `clearRateLimitState`；F2.6 已覆盖外部关闭路径。
- 跨实例同时组合同一 active Session 未做互斥；F3 硬化。
- owned Metrics 无释放契约；其生命周期在 ADR 0011 记录，borrowed 后端由调用方管理。
- shutdown 清理失败保留并传播首错；硬期限、结构化清理报告与重试需要新的
  公共报告契约，未包含在已批准的 F2.6 计划包中，留给 F3；F2 依赖 AgentLoop
  的 abort 竞态完成 drain，不在本批次静默扩张范围。
- F2.6 已完成 idempotent lifecycle 收敛、Session-scoped 清理、公共导出
  核对、最小可运行示例与端到端组合测试；F2.5 已接线 run/event/execution/
  Hooks/Metrics/Subagent/close guard/restore。
- F2.5 在以下入口触发交付：新终态（`onNotice`）、Run 收尾、restore、
  有界 retry timer，以及显式 `deliverPendingNotices`。restore 期间仍处于
  lifecycle lock，wakeup 会保留为 `pending_wakeup`，之后由 timer 或显式
  调用重试。retry timer 使用持久化的 `nextAttemptAt`；contended Journal
  写入没有持久化该时间时使用 1 秒 fallback。为避免假时钟空转，timer 有
  1 秒真实下限；真实时钟下仍尊重 bridge 的退避时间。交付异常经
  `events.onError` 报告；未配置该 sink 时只保留在 Journal 的 pending
  状态中。
- game 与 subagent 必须使用不同 Journal；共用同一 Journal 会在工厂期以
  `invalid_configuration` 拒绝，避免 P6 recovery 把另一 binding 的记录
  当作本地记录并产生 `binding_mismatch` 噪声。
- research Observation 由 composition 专用 mapping 生成，summary（P5 实际
  渲染的字段）包含 execution id、状态、report ref、completeness、evidence
  ids、limitations 计数与文本，最后才是 conclusion；分项截断保证长结论/
  长限制不会挤掉前置必需字段。payload 另有结构化副本。child Session 的
  内部 transcript 不进入主 Observation。
- `MindRuntimeRestoreResult.observedNotices` 统计本轮 observed 的 notice
  数（不等于 settled）；命名与 bridge 的 observed stage 对齐。
- restore 的 P6 recovery 按 `nextCursor` 分页并合并报告；单页默认 50 条，
  不会漏掉第一页之后的终态修复、notice 修复或 Ref 投影。只有 game
  runtime 时公开报告取 game 的全部页；只有 subagent runtime 时取
  subagent 的全部页，不会只停留在第一页。分页在极端大 Session 上仍可能
  耗时；F2.6 的恢复期限/取消属于生命周期硬化范围。
- close guard 在 notice 重试次数耗尽后仍会阻断 close；当前没有自动
  settle 或强制放弃通知的公开入口，需由调用方确保交付或由 F3 提供
  运维路径。guard 不会 cancel 或改写执行。P1 open ref 也会阻断 close，
  即使没有对应 Journal 记录。
- suspend 不阻断外部执行，也不取消 notice；这是有意保留的 P6 语义。
- `subagents.artifacts`/`journal` 未注入时使用 runtime-owned in-memory
  默认值，只支持单进程；重启后的 research 恢复必须由调用方注入持久
  artifact/journal。Subagent runner 由调用方提供，runtime 不包装其内部
  model/tool 调用，因此 Hooks/Metrics 只覆盖主 AgentLoop。
- restore 的 P1 repair/open-ref 事实现在写入 `issues`；其中无 P6 runtime
  时的 open external refs 会使 `ready:false`。P6 recovery 的普通诊断
  （如 `prepared_not_dispatched`）只报告，不阻断 ready。`issues` 仍是
  F2.1 的 `string[]`；结构化诊断留待后续契约收敛。
- P1 `ExecutionRef` 不记录 binding，F2.5 用 capability 区分 game/research
  ref；`subagent__research` 是保留 capability，游戏工具不得使用同名
  capability，否则会被归类为 research。
- execution `port` 与 Adapter binding 已校验；但显式 port 若绕过 Adapter
  且没有 Adapter binding，runtime 无法核对环境身份，仍依赖调用方提供
  正确的 port。

## 7. 提交索引

```text
50c2c9c  docs(mind-runtime): record f1 closure and final review outcomes (F2 baseline)
80b104a  feat(runtime): add mind runtime composition contract and factory skeleton
6c9c961  feat(runtime): add direct agent run path with pinned reasoning
fe01e2e  feat(runtime): compose adapter tools and external resources
c3f2c6e  feat(runtime): wire event wakeup and run interruption
745b511  feat(runtime): compose execution, subagents and notice delivery
ccda33f  feat(runtime): finalize lifecycle and integration example
```

F2.1 提交：`80b104a`。
F2.2 提交：`6c9c961`。
F2.3 提交：`fe01e2e`。
F2.4 提交：`c3f2c6e`。
F2.5 提交：`745b511`。
F2.6 提交：`ccda33f`。

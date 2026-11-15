# P6 Execution Runtime 任务文档

| 项目 | 内容 |
|---|---|
| 批次 | P6 — Execution Runtime Integration |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p6-execution-runtime-final-implementation-zh.md`（最终基线；旧方案仅作对照） |
| 前置批次 | P0 Protocol / P1 Session / P2 Agent Loop / P3 Context / P4 Reasoning / P5 Event Manager |
| 状态 | P6 全部批次 + P0 收尾修复完成 |
| 当前批次 | P6 关闭（下一步 P7，不在本批范围） |
| 最后更新 | 2026-11-15 |

## 1. 问题与目标

P6 要建立独立于 Mind Run 的执行生命周期：长任务启动后立即返回
ExecutionId，Run 结束，执行继续；完成/失败/重要事件通过 P5 进入原
Session；执行状态可追踪、可恢复、可取消，且不重复启动。

在编码前必须先确认 P1/P2/P5 的真实边界，因为设计基线中的若干假设与
当前代码不一致。本文记录 P6-T0 的六项核验结果、建议契约和待批准项。

P6-T0 不修改任何生产代码；它只冻结后续实现所依赖的接口语义。

> **最终基线切换（2026-11-15）：** 以
> `ludens-mind-runtime-p6-execution-runtime-final-implementation-zh.md`
> 为准。批次编号调整为：T1 契约、T2 Journal/索引、T3 生命周期、T4 P2
> 交接、T5 P5 交付、T6 控制边界、T7 恢复与集成。原方案 T1 的 P2
> `external_handoff` 增量已先行实现（commit `0b199ac`），对应最终方案
> T4 的一部分，将在 T4 按 per-tool ownership、合法快速终态和 receipt
> barrier 继续修订；不代表 T4 已完成。

## 2. P6-T0 核验结果

### 2.1 T0-1 · P1/P2 Run 交接

**核验事实**

- P2 `AgentRunEndReason` 目前没有 `external_handoff`：
  `packages/core/src/agent/types.ts:25-34`。
- P2 `AgentRunResult.status` 只有
  `completed | budget_exhausted | interrupted | failed`：
  `packages/core/src/agent/types.ts:37-47`。
- P2 `mapRunStatus` 只映射 completed/budget_exhausted → completed、
  interrupted、failed；没有 `waiting_external`：
  `packages/core/src/agent/agent-loop.ts:411-422`。
- 工具批次返回 `running` 结果后，P2 会继续下一轮 Model Call；当前没有
  “有 running 结果就结束 Run”的分支：
  `packages/core/src/agent/agent-loop.ts:786-833`。
- P2 在追加全部 Tool Result 和计数后，对 running 结果调用
  `recordExecutionRefs`，`capability` 取 `call.name`：
  `packages/core/src/agent/agent-loop.ts:510-540`。
- P1 `waiting_external` 属于 active Run：
  `packages/core/src/session/storage.ts:157-162`；
  P1 创建新 Run 前要求无 active Run：
  `packages/core/src/session/session-manager.ts:537-547`。
- P1 允许 `running → waiting_external`，以及
  `waiting_external → completed/interrupted/failed`：
  `packages/core/src/session/session-manager.ts:189-207`。
- P1 Turn 状态独立于 Run；P2 不更新 Turn 状态。
- 同一批次 mixed immediate + running 时，所有已执行结果都会先追加；
  deferred call 走 `closePendingReason` 收尾。

**结论**

采用“Run 正常结束 + end reason external_handoff”，不采用
`waiting_external` + `ExecutionRunFinalizer`：

```text
Tool Call
  → Execution Start
  → Tool Result: running
  → 当前 Run 结束（status=completed, endReason=external_handoff）
  → Execution 独立运行
  → 完成/失败事件 → P5 → 新 Turn / Run
```

这样不需要 finalizer，也不会出现“Executor 已完成但旧 Run 仍占用
Session”的状态。

**待批准的 P2 公共增量**

1. `AgentRunEndReason` 增加 `"external_handoff"`。
2. P2 在追加本批全部 Tool Result、计数与（可选）ExecutionRef 后，若
   存在 `status === "running"` 的结果：
   - 不再发起下一次 Model Call；
   - 返回 `status: "completed"`, `endReason: "external_handoff"`；
   - 不把 running 结果当作 pending call 关闭；
   - 若有 deferred call，仍按现有 unknown/未执行规则收尾。
3. `mapRunStatus` 对 `external_handoff` 返回 `completed`；P1 Run 不改
   状态机。
4. 组合层在收到 `external_handoff` 时结束 Turn（completed）；旧 Turn
   之后不再修改。
5. `waiting_external` 继续保留在 P1/P4 类型中，但本路径不使用；不得
   声称 P6 使用它。

**需要确认的语义**

- 一个批次中只要有一个 running 结果，整批结束 Run；Agent 不会在本次
  Run 内继续推理 immediate 结果。下一次推理只能由执行事件或其他事件
  唤醒。这是为了避免“同 Run 内既等待外部又继续决策”的混合状态。
- P1 `MindRun` 没有 end reason 字段；`external_handoff` 只存在于 P2
  返回结果与审计/日志中。P1 的持久证据是 running Tool Result +
  ExecutionRef。若需要更强审计，可另加 runtime_notice，但不作为 P6
  核心要求。

### 2.2 T0-2 · ExecutionRef 所有权

**核验事实**

- P2 对每个 running 结果无条件写 ExecutionRef，`capability = call.name`
  （T0 时事实；T4 后仅 legacy 工具由 P2 写，p6 工具由 Runtime 写）。
- P1 `recordExecutionRef` 校验
  session/turn/run/toolCall/capability 绑定；同一 ExecutionId 的后续
  写入必须保持这些事实一致，且终态后不能回退：
  `packages/core/src/session/session-manager.ts:1398-1471`。
- P1 ExecutionRef 状态只有 `running/completed/failed/cancelled`：
  `packages/core/src/session/session-validation.ts:144-149`。
- `listOpenExecutionRefs` 只返回 `status === "running"`：
  `packages/core/src/session/session-store.ts:530-533`。
- P1 已能从 running Tool Result 恢复 ExecutionRef（restore 路径）。

**风险**

- 若 P2 与 P6 同时写：
  - capability 不一致会触发 P1 binding 冲突；
  - P6 先写终态、P2 后写 running 会因 P1 终态不可回退而失败；
  - P2 可能把 P6 的 execution 绑定到 tool name，而不是 P6 的
    capability。
- 因此 Global 关闭 P2 写入虽简单，但会影响非 P6 的 long-running 工具。

**建议契约**

- 每个 ExecutionRef 只有一个生命周期写入者。
- P6 启动的 execution 由 `ExecutionRuntime` 独占写入；P2 不写。
- 最终基线改为受信任的 per-tool 声明（T4 实施，取代早期的 per-result
  predicate 提案）：

```ts
externalExecutionOwner?: "legacy" | "p6"; // 缺省 legacy
```

- 所有权来自本次请求固定的 Tool Registry 快照，不来自 LLM 参数或工具
  结果文本；P2 不依赖 `execution` 模块。
- P6 工具的执行 capability 必须等于注册工具名，与 P1 冷恢复从 Tool
  Call name 推导 capability 的规则一致，避免 Ref 绑定冲突。
- P1 的 owner/绑定校验仍是最终防线。
- 非 P6 的 long-running 工具继续由 P2 写 running ref。

**待批准**：P2 是否接受上述可选 predicate（而非全局 boolean 或
metadata 隐式约定）。

### 2.3 T0-3 · ExecutionPort 幂等契约

**核验事实**

- 当前 `ExecutionPort.start` 由 Adapter 生成并返回 ExecutionId；
  P6 无法在调用前指定稳定 ID
  （P6 设计 §4.5；当前尚无实现）。
- `getStatus(executionId)` 只能按 Adapter 返回的 ID 查询。
- 设计基线 §5.2 明确“P6 不生成 ExecutionId”，这与“先保存启动意图、
  再调用 Port”的幂等目标冲突：如果 start 超时或 P6 在写 ExecutionRef
  前崩溃，P6 没有可查询的稳定 ID。

**建议契约（冻结）**

1. `ExternalExecutionRequest` 增加调用方分配的
   `executionId: ExternalExecutionId`；P6 在调用 Port 前生成并持久化。
2. `idempotencyKey` 保留，用于跨不同执行 ID 的语义去重。
3. Adapter 必须保证：
   - 相同 `executionId` + 相同 facts 的重复 start 返回原执行，不重新
     启动；
   - 相同 `executionId` + 不同 facts 报错；
   - `getStatus(executionId)` 在启动后始终可查。
4. P6 启动顺序：
   - 生成 executionId；
   - 写启动意图（journal：starting）；
   - 调用 `port.start`；
   - 写 P1 ExecutionRef running；
   - 标记 journal running。
5. start 超时/网络失败：
   - 先 `getStatus(executionId)`；
   - 查到 → 按实际状态继续；
   - 查不到且 Adapter 明确保证幂等 → 可用同一 ID 重试；
   - 无法确认 → 标记 `unknown`，不自动重试，不伪造 failed。
6. P6 不实现跨进程调度；单进程串行检查 + Adapter 幂等是本版边界。

**待批准**：修改 ExecutionPort 的 start 签名为调用方分配 ExecutionId。
若 Adapter 无法满足，P6 必须把启动结果标为不确定，不能自动重试。

### 2.4 T0-4 · P5 通知交付契约

**核验事实**

- `EventManager.publish` 只校验 Session 并入队，不做 Observation 或
  唤醒。
- `EventManager.process` 才执行 peek → policy → Observation append →
  remove → wakeup，并返回：
  - `observations`；
  - `wakeup.started` / `reason`；
  - `consumed` / `deferred`。
- Observation 写入成功但 Wakeup 失败时，事件已消费、Observation 保留；
  `process` 返回 `started=false`，不会重复 append。
- Observation 写入后取消会抛出 `cancelled` 且
  `details.consumed=true`。
- P5 需要有 active Run 事实与 rate/budget 事实的 `MindEventContext`；
  P1 没有公开的“查询 active Run”API，只有组合层知道当前 Run。
- P5 `publish` 要求 Session 存在且 active；Session closed/suspended 时
  拒绝。
- P5 的 Observation metadata `contextRefs` 包含 Event ID，可用于
  Transcript 对账。
- P5 队列是内存实现；重启后无法仅靠 P5 去重。

**建议交付状态**

P6 事件桥（组合层）维护最小交付记录：

| 状态 | 含义 |
|---|---|
| `pending` | 终态已确认，尚未发布 |
| `queued` | `publish` 已接纳（accepted 或 duplicate） |
| `deferred` | 已入队，但 `process` 因 active Run / rate / budget 返回 deferred |
| `observed` | `process` 已写入 Observation（observations.length > 0） |
| `wake_pending` | Observation 已写入，但 `wakeup.started=false` |
| `delivered` | `wakeup.started=true` |
| `blocked` | Session 非 active / 无法处理，保留原因 |

**责任划分**

- P6 core 只负责产生 `ExecutionEvent` 和稳定 Event ID；可选
  `eventSink.publish`。
- 组合层负责调用 P5 `process`，因为只有它持有 active Run、budget 与
  Session 生命周期事实。
- 建议新增组合层 `ExecutionEventBridge`（应用层，不放进
  `packages/core/src/execution`），负责：
  - 发布、process、交付状态推进；
  - 重试与对账；
  - 在重启后扫描 Transcript `contextRefs` 判断 Observation 是否已
    写入；
  - 保存唤醒失败时的 event/decision，以便重试。
- P6 journal 记录 Event ID、executionId、状态、尝试时间与最后错误；
  不保存 raw result 到 Prompt。

**待批准**：P6 首版是否实现 `ExecutionEventBridge` 作为最小应用层；
若不实现，P6 只提供 sink，交付状态与重启恢复由后续集成负责。

### 2.5 T0-5 · 最小持久化记录

**核验事实**

- P1 `SessionStorage` 是 session-scoped，固定包含
  session/transcript/active-context/checkpoints 与 ExecutionRef，
  没有通用 journal 接口：
  `packages/core/src/session/storage.ts`。
- P1 文件存储按 Session 目录组织；新增任意记录会改变 P1 存储契约与
  检查逻辑。
- P1 ExecutionRef 可持久化启动/终态状态，但不保存 result/progress、
  通知交付状态或启动意图。
- `restore` 报告 `openExternalExecutionIds`；`diagnose` 只把 open
  execution 作为 `info` 报告，不阻止 close。

**建议**

- 不扩展 P1 存储为通用 journal。
- P6 定义独立 `ExecutionJournal` port，首版内存实现：
  - 启动意图：executionId、idempotencyKey、绑定、状态；
  - 通知交付：eventId、executionId、deliveryStatus、attempts、
    lastError；
  - 唤醒重试所需的最小 event/decision 引用。
- 持久事实仍以 P1 ExecutionRef 为准；Registry 与 Journal 可从
  ExecutionRef + Port.getStatus 重建。
- 若需要跨重启保留未交付通知，再增加 P6 自有 file-backed journal
  （独立数据目录，不复用/修改 P1 Session 目录）。是否在 P6 首版实现
  由批准决定；不实现时必须文档化“重启可能丢失未交付通知”。

### 2.6 T0-6 · Session 关闭策略

**核验事实**

- P1 `close` 只要求无 active Run：
  `packages/core/src/session/session-manager.ts:936-971`。
- P1 **不会**因 open ExecutionRef 拒绝 close；`diagnose` 仅报告
  `open_external_execution`（info）：
  `packages/core/src/session/session-manager.ts:1774-1783`。
- P1 `suspend` 同样只要求无 active Run。
- `recordExecutionRef` 要求 Session 未关闭；Session closed 后 P6 无法
  写终态 ref。
- P5 `publish`/`process` 要求 Session active；closed 后无法交付。
- P1 `shutdown`/P6 关闭不会自动取消外部执行。

**结论**

设计基线中“P1 close 的 open execution 检查是最终防线”与当前代码
不符。P6 不能依赖 P1 阻止关闭。

**建议策略**

- 不自动取消外部执行。
- 组合层在 close/suspend 前调用 P6 的 `prepareSessionClose(sessionId)`
  （或等价查询）：
  - open executions → 返回 blockers（executionId + status）；
  - `unknown` 也视为 blocker；
  - 由调用方决定等待、显式 cancel、或确认强制关闭。
- 若强制关闭：
  - P6 journal 保留终态事实；
  - P1 ExecutionRef 保持 open，因为 P1 拒绝关闭后的写入；
  - 之后到达的终态不能写入 P1，也不能通过 P5 唤醒；记录为需要人工/
    后续恢复处理。
- P6 `shutdown` 只退订，不 cancel；重启后 `recover`。
- P5 `clearSessionState` 应在执行解决后调用；不要在仍有 open execution
  时清理事件/限流状态。

### 2.7 最终基线 T0 delta（八项接口核对）

| 最终基线条目 | 真实接口结论 | 阻塞/增量 |
|---|---|---|
| P1 active/terminal Run、Turn 收尾、ExecutionRef 迁移 | `waiting_external` 属 active；Run 终态后 `recordExecutionRef` 仍允许 `running → terminal`（不检查 Run 状态，只要求 Session 未关闭、原始绑定一致） | 无 P1 改动 |
| P1 校验 ToolCall 所属 Assistant/Run/Turn | `recordExecutionRef` 会校验 assistant 消息 metadata 与 run/turnId；但这是写入后校验 | 副作用前缺少只读 origin 校验入口；T1 定义 `ExecutionOriginValidator` port，T3 由组合层/最小 P1 只读 API 实现 |
| P2 long-running 合法结果集 | Dispatcher 允许 running（必须有 externalExecutionId）、failed、cancelled；**拒绝 completed**；`callId` 由 Dispatcher 填入 | T4 需窄化 completed 限制，允许接纳握手内已终态 |
| P2 完整工具批次与 endReason | 已有 `assertDispatchResults`、deferred close、取消优先级；`external_handoff` 已实现 | T4 补齐快速终态结果与 receipt barrier |
| P2 Ref 写入点与注册快照 | running 结果后写 Ref，capability=call.name；`tools.snapshot()` 固定本次 Model Call；工具 metadata 合入结果 | 当前 predicate 是依赖级 seam；T4 改为受信任 per-tool owner 声明 |
| P5 publish/process、Observation 去重、Wakeup 重试 | `publish` 只入队；`process` 返回 observations/wakeup；Observation metadata 有 contextRefs；没有 append-once 查询，也没有 deliveryKey | T5 需 P5 小增量：按稳定 notice 身份查/追加 Observation、Wakeup 幂等接纳 |
| 组合层单 Session 主 Run | 本仓库无应用组合层；P1 `createRun` 有 active Run 守卫；测试替身未共享接纳门闩 | T3/T7 由组合层提供单一 Run 接纳入口；P6 core 不建第二套 Run 状态机 |
| 持久化工具 / ID / 日志 / Fixture | P1 有 session-scoped file storage，无通用 journal；使用 `randomUUID`；无统一日志；测试用内存 harness | T2 增加 P6 自有最小 Journal；不复用/修改 P1 Session 目录 |

**额外阻塞项：副作用前 origin 校验。** P1 当前没有公开的
`getTurn` / `getRun` 或只读 origin 校验 API；`recordExecutionRef`
的权威校验发生在写入时。T1 只定义 `ExecutionOriginValidator` 接口，
T3 由组合层实现（优先组合现有 P1 公共读取；若确实不足，再提出最小
只读 P1 增量，需单独批准）。

## 3. 已批准的冻结契约

批准日期：2026-11-15。

1. **P2 handoff（已批准）**：`external_handoff` end reason；有 running
   结果时 Run completed 并停止本 Run；不使用 `waiting_external` /
   `ExecutionRunFinalizer`。
2. **ExecutionRef ownership（已批准；2026-11-15 由最终基线修订）**：
   P6-owned execution 由 ExecutionRuntime 独占写；所有权来自固定的
   Tool Registry 快照中的 `RegisteredTool.externalExecutionOwner`
   （缺省 legacy），不使用依赖级 per-result predicate。
3. **ExecutionPort（已批准）**：start 接受 P6 分配的稳定 `executionId`；
   重复 start 幂等；超时先查状态，不确定不自动重试。
4. **P5 delivery（已批准）**：P6 core 产生稳定 Event ID 与可选 sink；
   组合层 `ExecutionEventBridge` 负责 publish → process → 交付状态；
   Observation 用 Transcript contextRefs 对账。
5. **Persistence（已批准）**：P6 `ExecutionJournal` port + 内存默认；
   P1 ExecutionRef 为持久生命周期事实；不扩展 P1 存储；未交付通知跨
   重启丢失的限制必须文档化。
6. **Session close（已批准）**：组合层显式检查 open execution；不自动
   取消；closed 后无法写 P1，必须保留 journal 并报告。

## 4. 已知限制

- P6 首版单进程；跨进程 journal/队列留 P8。
- 若首版 Journal 仅内存，重启可能丢失未交付通知；需批准是否在 P6
  内实现 file-backed journal。
- P1 closed Session 无法接收终态 ExecutionRef；强制关闭会产生长期
  open ref；必须由组合层阻止或显式接受。
- P5 队列内存化；P6 不能依赖其跨重启去重，必须用 Event ID +
  Transcript 对账。
- P4 模式决策仍由 P5/组合层；P6 只发事件。
- `differential-review` 仍不可用；P6 涉及 P1/P2 高风险边界，需在
  实现时记录该限制。

## 4.1 预实现增量（原方案 P6-T1；对应最终方案 T4 的一部分）

范围：`packages/core/src/agent/types.ts`、`src/agent/agent-loop.ts`、
`test/agent/helpers.ts`、`test/agent/external-tool.test.ts`。

> 本节是旧方案编号的已完成增量，不能视为最终方案 T4 完成。T4 还会
> 加入 per-tool `externalExecutionOwner`、合法快速终态 Tool Result、
> receipt barrier 和完整批次验证。

实际修改：

- `AgentRunEndReason` 增加 `"external_handoff"`。
- P2 在本批 Tool Result 全部追加、计数与 ExecutionRef 处理之后，若存在
  `status === "running"` 的结果：
  - 不再发起下一次 Model Call；
  - 返回 `status: "completed"`, `endReason: "external_handoff"`；
  - running 结果保持配对，不当作 pending call 关闭；
  - 若同批有 deferred calls，仍以 unknown 结果收尾并保留
    `closePendingReason`；
  - 若调用方已取消，取消结果优先于 handoff，仍保持事件/结果证据。
- ~~`AgentLoopDependencies` 增加可选 `shouldRecordExecutionRef`~~：
  T4 已移除该依赖级 predicate，改为受信任的 per-tool
  `externalExecutionOwner`；P2 只跳过声明为 `p6` 的 running ref 写入。
- 新增测试：handoff、model budget 优先级、mixed immediate+running、
  deferred unknown 收尾、取消优先于 handoff、p6-owned 不写 Ref、
  legacy + p6 混合批次只写 legacy Ref、immediate-only 回归。

测试与检查：

- `node --test "test/agent/external-tool.test.ts"`：8 项通过。
- 全仓测试：678 项通过。
- `agent-loop.ts` 覆盖率
  （`node --test --experimental-test-coverage "test/**/*.test.ts"`）：
  行 98.41%、分支 97.36%、函数 100%；未覆盖为既有防御/取消路径
  （533-537、715-717、853、860-864）。
- `npm run typecheck`：通过。

Review：

- 轮次 1：Standards 指出 handoff 取消分支缺少测试、factory 非法
  predicate 测试未并入表、predicate 未验证按结果选择性写入、ADR 0004
  行为边界说明过期；Spec PASS。
- 已修复：新增“取消优先于 handoff”测试（在 Tool Result 持久化后
  触发 abort）、两个 running 结果的 predicate 选择性测试；非法
  predicate 并入 factory 表；ADR 0004 增加 P6 更新说明。
- 轮次 2：Standards 仅指出覆盖率记录的数值/命令不精确；Spec PASS。
- 已修复：记录改用全仓覆盖率命令与 97.36% 分支值。
- 轮次 3：Standards PASS；Spec 轮次 2 PASS。678 项全仓测试通过，
  `external-tool` 8 项通过，`agent-loop.ts` 覆盖率记录与全仓命令一致。
- 最终结果：PASS，可提交。

## 5. 最终方案批次

| 批次 | 内容 | 状态 |
|---|---|---|
| P6-T0 | 最终基线接口核对与契约冻结 | Completed（含 §2.7 delta） |
| P6-T1 | 执行类型、校验、ExecutionPort、状态规则、Guard 接口 | Completed |
| P6-T2 | 最小 Journal、Registry 索引、幂等与资源预留 | Completed |
| P6-T3 | Runtime start、早到事件、状态归并、Ref 投影 | Completed |
| P6-T4 | P2 交接、Handler、per-tool Ref ownership、receipt barrier | Completed |
| P6-T5 | P5 通知交付、append-once、Wakeup 重试 | Completed |
| P6-T6 | 查询、权限、取消、有效性、关闭 | Completed |
| P6-T7 | 恢复、真实模块组合、端到端、发布记录 | Completed |

### P6-T1（最终基线）— In Progress

范围：`packages/core/src/execution/types.ts`、`errors.ts`、
`validation.ts`、`index.ts`；包导出与根导出；契约测试。

目标：

- 定义 ExecutionStatus / TerminalStatus / Actor / Origin / Binding /
  Access / Validity / StartRequest / Snapshot / Event / StartResult /
  CancelResult / Runtime / RecoveryReport / ExecutionPort 与
  VersionGuard。
- `unknown` 明确为非终态；Actor 只是审计标签；Port 接受 P6 预分配
  ExecutionId；支持快速终态。
- 边界校验：必填 ID、摘要长度、revision/时间、progress 范围、
  有界 JSON 参数、resultRefs、Port reply 形状。
- 不实现 Journal/Runtime/Supervisor/Handler；不接入游戏 SDK。

实际修改：

- 新增 `src/execution/types.ts`：
  - Status / TerminalStatus / Actor / Origin / Binding / Access /
    Validity / StartRequest / Snapshot / Progress / Event / StartResult /
    CancelResult / Runtime / RecoveryReport；
  - `EXECUTION_TERMINAL_STATUSES` 不包含 `unknown`；
  - ExecutionPort 接受 P6 预分配 `executionId`、binding、
    idempotencyKey、requestFingerprint；
  - `ExecutionVersionGuard` 与 `ExecutionOriginValidator` 接口；
  - 无 Driver Registry / 多执行器路由。
- 新增 `src/execution/errors.ts`：ExecutionError 与按“是否可能已执行”
  区分的错误码。
- 新增 `src/execution/validation.ts`：Origin / Binding / Access /
  Validity / StartRequest / Snapshot / Event / ExternalRequest /
  Start/Status/Cancel Reply / CancelRequest 边界校验；有界 JSON 参数、
  摘要/引用/进度/错误上限；终态事件与 snapshot 一致性检查。
- `package.json` / 根 `index.ts` / `AGENTS.md` 增加
  `@ludens/core/execution` 公共子路径。
- 未实现 Journal / Runtime / Supervisor / Handler；未接入游戏 SDK。

测试 seam：

- 公共契约：`@ludens/core/execution` 导出的 `validate*` 与状态谓词；
  Port reply 形状也在同一 seam 校验。内部 helper 不单独测试。
- 独有风险：terminal/unknown 混淆、无界参数、Port reply 身份不匹配、
  终态事件与 snapshot 冲突。

测试与检查：

- `node --test --experimental-test-coverage "test/execution/**/*.test.ts"`：
  8 项通过；`validation.ts` 行/函数 100%、分支 99.40%；types/errors
  100%。剩余分支为已记录的防御性序列化结果检查。
- 全仓测试：686 项通过。
- `npm run typecheck`：通过。

Review：

- 轮次 1：Standards PASS（非阻塞：原始数组未在去重前限制数量、
  accepted+unknown snapshot、时间/修订号整数约束过严、字段注释不足）；
  Spec PASS。
- 已修复：`readUniqueStrings` 先去重前限制原始长度；accepted start 拒绝
  unknown snapshot；observedAt/notAfter/revision 改为非负有限数；
  补充 deduplicated/refSync 注释；任务文档补充测试 seam 说明。
- 尚未处理：`important_event` 可携带 terminal snapshot（作为事实引用保
  留）；RecoveryReport.issues 上限属 T7。
- 轮次 2：Standards 与 Spec 均 PASS；8 项契约测试、686 项全仓测试、
  `validation.ts` 100% 行/函数、99.40% 分支。
- 最终结果：PASS，可提交。

### P6-T2（最终基线）— In Progress

范围：`src/execution/journal.ts`、`registry.ts`；`validation.ts` 补充
控制记录/通知校验；测试。

目标：

- 定义 ExecutionControlRecord / ExecutionNotice /
  NoticeDeliveryRecord / ExecutionLaunchPhase / ReservationResult /
  ExecutionJournal。
- 实现 `createInMemoryExecutionJournal` 与最小 file-backed journal
  （独立数据目录，不复用/修改 P1 Session 目录）。
- `reserve` 原子检查 executionId、origin、binding+session+idempotencyKey
  和 resourceKeys；同身份同 fingerprint 返回 existing，同 key 不同
  fingerprint 拒绝；资源冲突返回占用 Execution IDs。
- `compareAndSet` 校验 version 与不可变身份，拒绝绕过迁移的改写。
- `listPending` 包含 prepared/dispatching/uncertain、refSync pending、
  pending 通知、未确认取消；使用稳定游标，不用数组 offset。
- 稳定 idempotency key 派生与 request fingerprint（完整 origin、
  binding、capability、规范化参数、资源声明、validity）。
- Registry 作为 Journal 的内存索引/缓存，可 rebuild；不拥有第二份可独立
  修改的生命周期状态。
- 终态身份仍可查询；终态不自动释放幂等身份。
- 不做 Runtime / Supervisor / Handler / P5 交付。

验收：

- 同 ToolCall/key 并发只产生一条可提交记录；同 key 不同参数拒绝。
- 资源冲突不调用 Port（T3 使用前即可拒绝）。
- Journal 写入失败不产生 accepted 记录。
- 重启 file journal 后可恢复身份与未解决记录。
- unknown/prepared/dispatching 保留资源。
实施记录：

- 新增 `journal.ts`：
  - `deriveIdempotencyKey` / `computeRequestFingerprint`（完整
    origin/binding/capability/规范化参数/资源/validity）；
  - `ExecutionJournal` 与 `createInMemoryExecutionJournal` /
    `createFileExecutionJournal`；
  - `reserve` 原子检查 executionId、origin、binding+session+key 与
    resourceKeys；同身份返回 existing，同 key 不同 fingerprint 冲突；
  - `compareAndSet` 保护 version 与不可变身份；
  - `listPending` 覆盖 prepared/dispatching/uncertain、accepted 未确认
    终态、unknown、refSync pending、未确认取消、pending 通知；稳定
    createdAt+executionId 游标；
  - 内存与 file-backed 共用同一持久化核心；文件使用
    encodeURIComponent 文件名、临时文件 + rename；无法读取/写入映射为
    `journal_write_failed`。
- 新增 `registry.ts`：可 rebuild 的内存索引（origin/resource/session/
  key/get/remember/clear）；不拥有第二份可独立修改的生命周期状态。
- `validation.ts` 增加 Notice / DeliveryRecord / CancelIntent /
  ControlRecord 校验。
- 未实现 Runtime / Supervisor / Handler / P5 交付。

测试与检查：

- `node --test --experimental-test-coverage "test/execution/**/*.test.ts"`：
  32 项通过；`registry.ts` 与 `validation.ts` 行/函数 100%、分支
  100%/99.11%；`journal.ts` 行 98.86%、函数 100%、分支 98.45%。
  `journal.ts` 未覆盖为文件保存失败后的 best-effort 清理 catch
  （682-687、691-692），属于防御路径。
- 全仓测试：710 项通过。
- `npm run typecheck`：通过。

Review：

- 轮次 1：Standards 与 Spec 共同指出 CAS 未冻结 createdAt/validity、
  Registry 以缓存作为权威读取、通知 origin 未交叉校验；Spec 另指出
  同 origin/key/fingerprint 换新 executionId 应返回 existing；Standards
  还指出文件写入缺 fsync / 临时文件清理、mkdir 失败被缓存、
  updatedAt 未单调、reserve 接受非零 version、dead branches 与测试
  标注问题。
- 已修复：
  - 分离 logical request 与 immutable identity：reserve 允许新
    executionId 返回 existing；CAS 冻结 executionId/createdAt/validity
    并禁止 updatedAt 回退；reserve 要求 version 0。
  - 文件保存使用 write + fsync + rename，清理临时文件，mkdir 失败后
    重置初始化 promise。
  - Registry `get` 始终经 Journal；`remember` 校验已提交且版本一致；
    共享确定性排序。
  - 校验 notice.origin 必须等于 control.origin。
  - 补充 unknown/dispatching 资源占用、写失败无提交记录、身份/版本/
    有效性冻结、replay 新 ID、Registry 未提交/过期拒绝等测试。
  - 移除不可达的 byKey existing 分支与重复的 delivery 测试行。
- 轮次 2：两轴均指出 control.origin 在通知交叉校验前未先校验，
  origin 为 null 时会泄漏原生 TypeError；Spec 另指出同 ID 重放的
  createdAt 不应影响 existing 判定、空 validity `{}` 与缺省应等价、
  缺少并发 reserve 测试。
- 已修复：control 校验先验证并复用 origin；byId 重放改用
  sameLogicalRequest；空 validity 规范化为 undefined；新增并发
  reserve、同 ID 重放、origin 缺失与 validity 等价测试。
- 记录限制：file journal fsync 临时文件，但未对目录执行 fsync；
  POSIX 断电下 rename 持久性不作强保证，属于最小 Journal 的已知边界。
- 轮次 3：Standards 与 Spec 均 PASS；32 项执行测试、710 项全仓测试。
- 最终结果：PASS，可提交。

### P6-T3（最终基线）— In Progress

范围：`src/execution/runtime.ts`；`index.ts` 导出；测试。

目标：

- `createExecutionRuntime`：start / getStatus / shutdown；cancel/list/recover
  在 T6/T7 前明确 `unsupported`，不伪装实现。
- 启动流程：边界校验 → access session 绑定 → 幂等查询 → origin
  validator → validity/VersionGuard → 预分配 ID → Journal reserve →
  dispatching → Port.start → accepted/uncertain/rejected → 状态归并 →
  P1 ExecutionRef 投影。
- 订阅在 start 前建立；早到事件可找到 prepared/dispatching 记录。
- 统一 `applySnapshot`：revision 排序、终态不可回退、相同终态幂等、
  冲突记录 lastIssue；unknown 不伪造终态。
- Ref 投影：queued/running → running，completed/failed/cancelled →
  对应终态；失败保留 refSync pending，不取消执行。
- Port rejected 记录拒绝事实；start 超时/异常返回 uncertain + ID，
  保留资源，不自动重试。
- versionGuard 缺失但存在 validity → guard_unavailable；guard 拒绝 →
  stale_decision；不调用 Port。
- 不实现 P2 handoff 完善、P5 通知交付、取消/查询权限、恢复、Handler。

验收：

- 启动立即返回，不等待执行完成。
- 早到 completed 不被较旧 start 回执覆盖。
- Port 已接纳但 Ref 写入失败仍返回 accepted + refSync pending 与 ID。
- 同一 key/fingerprint 重复启动只调用一次 Port。
- 终态后迟到 progress 不回退。
实施记录：

- 新增 `runtime.ts`：
  - start：边界校验 → access session 绑定 → 幂等查询 → origin
    validator → validity/VersionGuard → 预分配 ID → Journal reserve →
    dispatching → Port.start → accepted/uncertain/rejected → 状态归并 →
    P1 ExecutionRef 投影；
  - 订阅在 start 前建立；早到事件与 start 回执统一走
    `applySnapshot`；
  - revision 排序、终态不可回退、相同终态幂等、同 revision 冲突与
    迟到 progress 记录 lastIssue；unknown 不伪造 lastKnown；
  - Ref 投影 queued/running → running，终态 → 对应状态；写入失败保留
    refSync pending + 证据，不取消执行；
  - Port rejected 记录拒绝事实；start 超时/异常返回 uncertain + ID；
  - `getStatus` 从 Journal 读取；cancel/list/recover 在 T6/T7 前明确
    `unsupported`；`shutdown` 退订且不取消执行。
  - F1 收尾更新：非 prepared、未 shutdown 且未闭环的 `getStatus` 会先
    查询 Port 并走同一 `applySnapshot`；已确认终态、rejected 和 prepared
    记录从 Journal 返回，临时查询/归并失败记录诊断且不降级终态。
- 未实现 P2 handoff 完善、P5 通知交付、取消/查询权限、恢复、Handler。

测试与检查：

- `node --test --experimental-test-coverage "test/execution/**/*.test.ts"`：
  83 项通过；`runtime.ts` 行/函数 100%、分支 95.65%；journal
  98.86%/98.98%/100%，registry 100%，validation 100%/99.12%。
- 全仓测试：761 项通过。
- `npm run typecheck`：通过。

Review：

- 轮次 1：Standards 指出 start 超时未先查询 getStatus、invalid Port
  reply 丢失 ID 与 journal dispatching、事件 snapshot 缺 revision 时
  绕过排序；Spec 另指出终态后迟到事件无诊断、uncertain 重放被当作
  accepted、rejected 事件被静默忽略、Registry 未 remember 启动/中止
  提交、registry 选项未校验、CAS 失败后丢失 accepted 事实。
- 已修复：
  - start 握手失败先 `port.getStatus` 对账；known → accepted，unknown/
    查询失败 → uncertain + ID；invalid reply 也进入该路径。
  - accepted 后 Journal CAS 失败仍返回 accepted + ID + pending refSync。
  - 事件 snapshot 缺 revision 时使用 event.revision 参与排序。
  - 终态后迟到非终态事件记录 `stale_snapshot`；rejected 后事件记录
    `rejected_after_start`。
  - 重放 uncertain 返回 uncertain；rejected 重放返回 port_rejected；
    F1 收尾后，分发前/准备阶段本地取消且记录
    `lastKnown.status: "cancelled"` 的 rejected 记录重放返回 cancelled。
  - reserve/dispatching/abort-rejected 后 remember 提交记录；校验
    registry 选项。
  - getStatus 在 shutdown 后仍可读，并校验 binding；shutdown 不调用
    cancel 的测试。
- 记录限制：runtime 剩余未覆盖分支为 session 终结、Port 异常与
  Journal 写失败的防御路径；journal 剩余为 best-effort 清理 catch。
- 轮次 2：两轴均指出 `known + unknown snapshot` 被误判 accepted；
  early unknown event 后 fallback 使用旧 version 导致 stale CAS；
  prepared/dispatching 重放被误报 accepted；Journal outage 后 accepted
  事实仍可能丢失。
- 已修复：对账仅接受 known status snapshot；fallback 使用最新 record
  version；未提交/未确认重放返回 uncertain；accepted 后 Journal 故障
  返回 accepted + ID + Port snapshot 并暂停新接纳；补充对应测试。
- 轮次 3：Standards 指出 uncertain 写入失败会逃逸且无 ID、reconciled
  accepted 路径失败未暂停接纳；Spec PASS。
- 已修复：uncertain CAS/remember 失败返回 uncertain + ID 并暂停接纳；
  reconciled apply 失败同样暂停接纳；补充测试。
- 轮次 4：Standards 与 Spec 均 PASS；83 项执行测试、761 项全仓测试。
- 最终结果：PASS，可提交。

### P6-T4（最终基线）— Completed

范围：`tools/types.ts`、`tools/dispatcher.ts`、`agent/types.ts`、
`agent/agent-loop.ts`、`execution/receipt-barrier.ts`、
`execution/tool-handler.ts`、相关测试。

目标：

- 用受信任的 `RegisteredTool.externalExecutionOwner`（legacy/p6）替换
  依赖级 `shouldRecordExecutionRef`；P2 不写 p6-owned running ref。
- Dispatcher 允许 long-running 在接纳握手内返回合法 completed（必须有
  externalExecutionId）；不伪造 running。
- Handler 按事实返回 running / completed / failed / cancelled / uncertain
  （uncertain 用失败载体 + execution_start_unknown + ID）。
- Receipt barrier：只有原 Assistant 工具批次全部配对后，终态通知才可
  进入 Observation。
- P2 完整批次：所有 Tool Result 先持久化；有 running 则外部交接；
  取消/预算/存储错误保留真实结束原因。
- 不实现 P5 交付、取消/恢复、真实游戏 Adapter。

验收：

- legacy 工具仍由 P2 写 running ref；p6 工具不写。
- 快速终态与 uncertain 不伪报 running。
- barrier pending/settled/missing 正确。
- 两项执行同属旧 Run 时，任一项结束不修改旧 Run；长任务运行期间同一
  Session 可启动新的决策 Run。
- 测试通过，覆盖率满足 AGENTS §7.1。

实现记录：

- `RegisteredTool.externalExecutionOwner?: "legacy" | "p6"`（缺省
  legacy）由 Registry 边界校验；P2 从本次 Model Call 固定的 Registry
  快照读取所有权，只跳过 `p6` 工具的 running Ref 写入；移除
  `AgentLoopDependencies.shouldRecordExecutionRef`。
- Dispatcher 对 long-running 工具仅拒绝“无 externalExecutionId 的
  completed”，保留 running/failed/cancelled 规则；接纳握手内已终态时
  返回真实 completed。
- 新增 `execution/tool-handler.ts`：按 start 结果返回 running /
  completed / failed / cancelled / unknown；uncertain 使用 failed 载体 +
  `execution_start_unknown` + 已知 ID；`ExecutionError` 保留
  details.executionId；capability 固定为注册工具名，与 P1 冷恢复一致。
- 新增 `execution/receipt-barrier.ts`：原 Assistant 批次全部配对后
  settled；P1 合成的 unknown 工具结果也算配对；缺失/跨 Run 返回 missing。
- 两个新模块暂不从 `execution/index.ts` 导出：它们仍是内部 seam，T5
  交付桥与 T7 组合接入时再建立真实调用路径并导出。
- 测试：768 项全仓测试通过；新增 handoff 套件 7 项，覆盖真 Runtime +
  Journal + P1 的同 Session 新 Run、旧 Run 不被终态事件改写、turnId
  不匹配、AbortSignal 透传与错误 ID 保留。tool-handler 与
  receipt-barrier 覆盖率 100% line / branch / function；dispatcher
  branch 97.89%；agent-loop 98.40% line / 96.86% branch。

Review：

- 轮次 1：Standards 指出 owner 未在 Registry 边界校验、新模块无调用路径
  却提前导出、所有权信任缺少证据说明；Spec 指出 T4 验收未测、冻结契约
  仍写旧 predicate、冷恢复 capability 不一致风险、拒绝错误丢失已知 ID；
  另有时序与测试缺口。
- 已修复：Registry 校验 owner；撤回提前导出；所有权快照注释与契约文档
  更新；handler 使用注册工具名作为 capability；错误保留
  details.executionId；补齐同 Session 新 Run、旧 Run 不变、turnId、
  signal 测试；unknown 构造去重并改为 `Record<ExecutionStatus, ...>`
  编译期穷尽映射。
- 保留（非阻塞、已记录理由）：cancelled 带已知 ID 的文案分支在当前
  Runtime 下不可达，不增加不可测分支；`"legacy" | "p6"` 是最终基线
  明确契约；P1 已保证 ToolCallId 全局唯一（`duplicate tool call id`），
  barrier 不会用其他 Run 的结果结算。
- 轮次 2：Standards 与 Spec 均 PASS；无阻塞项。
- 最终结果：PASS，可提交。

### P6-T5（最终基线）— Completed

范围：`execution/runtime.ts`、`execution/notice-bridge.ts`、
`execution/types.ts`、`events/event-manager.ts`、
`events/observation.ts`、`events/wakeup.ts`、`session/errors.ts`、
`session/message-validation.ts`、相关测试。

目标：

- 终态快照与 pending notice 在同一个 Journal CAS 中写入；重要事件
  单独创建 notice，不改变执行状态；notice ID 由 executionId + revision
  或 eventId 稳定派生。
- `ExecutionNoticeSink` / Delivery Bridge：屏障 → P5 publish → process
  → 记录 observed / pending_wakeup / settled；queue_full、deferred、
  accepted=false 均不视为送达。
- P5 Observation append-once：可配置确定性 Observation ID；重复追加
  视为已观察。WakeupRequest 携带稳定 deliveryKey。
- 有界重试：attempts / nextAttemptAt / lastError 持久化；Observation
  已写后只重试唤醒；达到上限返回不可重试的 pending。
- 不实现 Session 关闭策略、取消、恢复扫描或真实游戏 Adapter。

验收：

- 终态与重要事件只产生一条对应 notice。
- barrier 未满足时不进入 P5；P5 未接纳不标记送达。
- Observation 只追加一次；唤醒失败保留 pending_wakeup 并可只重试唤醒。
- 测试通过，覆盖率满足 AGENTS §7.1。

实现记录：

- 运行时在终态快照落库的同一次 Journal CAS 中追加
  `pending_observation` notice；同一终态重复事件不新增 notice。
  `important_event` 在独立 CAS 中追加 notice，不改变执行状态与快照。
  notice ID 由 executionId + revision/eventId 的 SHA-256 前缀稳定派生。
- 新增 `execution/notice-bridge.ts`：先检查 receipt barrier，再
  publish + process；只接受 result 级 `consumed`、notice 参与本批次、
  且 Observation 的 `contextRefs` 含 notice ID 的证据。queue_full、
  accepted=false、deferred、未参与批次均保持 pending。
- Observation 已写后进入 `pending_wakeup`；重试只重新评估并唤醒，不再
  publish/observe。attempts、nextAttemptAt、lastError、settledReason
  持久化；达到上限返回不可重试 pending。
- P5 增量：`generateObservationId` 可配置确定性 Observation ID；
  重复追加抛 `duplicate_message` 并视为已观察；`WakeupRequest.deliveryKey`
  使用主事件 ID；`SessionWakeupPort` 可选 `WakeupDeliveryStore`，同
  deliveryKey 复用已接纳 Turn/Run。
- 组合层必须在构造 EventManager 时配置 `generateObservationId`，否则
  本批只能视为“可发布”，不能验收为终态可靠交付（T7 组合验收）。
- notice-bridge 暂不从 `execution/index.ts` 导出，T7 组合接入时再建立
  真实调用路径；`ExecutionNoticeSink` 契约已在 types 中冻结。
- 测试：813 项全仓测试通过；新增 delivery 套件 32 项。覆盖率：
  notice-bridge 100% line / 96.62% branch / 100% function；runtime
  100% / 97.11% / 97.30%；wakeup 100% / 100% / 100%；event-manager
  与 observation 均为 100%。

Review：

- 轮次 1：Spec 指出 process 结果按 decision 级而非 result 级读取、
  notice 可能未参与本批次却被结算、Observation summary 缺少 Execution
  ID、settled not_required 原因未保存；Standards 指出整批重复 ID 被
  当作“全部已追加”，可能吞掉未写入的新 Observation，另有 journal
  争用被误报为不可重试、decision=null 无证据即结算、important_event
  快照被静默丢弃、P5/P1 增量未文档化。
- 已修复：改用 result 级 consumed/deferred，要求 notice 参与本批次，
  仅记录 contextRefs 含 notice ID 的 Observation；summary 含 Execution
  ID/状态/revision；新增 settledReason；确定性 ID 改为逐条追加，只跳过
  已存在的单条 Observation；journal 争用返回可重试 pending；
  decision=null 仅在已有 observationMessageIds 证据时结算；记录
  ignored_snapshot；WakeupDeliveryStore 实现 deliveryKey 幂等接纳；
  ADR 0007 与任务文档记录 P5/P1 增量。
- 保留限制：组合层必须配置 `generateObservationId` 才能验收可靠
  append-once；未提供 WakeupDeliveryStore 时仍可能产生重复 Turn；
  store 的 save 失败只保留已启动事实，崩溃窗口内重试仍可能重复 Run；
  notice-bridge 作为内部 seam 暂不导出，T7 接线时再公开。
- 测试：813 项全仓测试通过；delivery 套件 32 项，覆盖部分批次重复、
  journal 争用、无证据结算、ignored_snapshot 与真实 P1 重复 ID。
- 轮次 2（最终冻结 diff）：Spec 与 Standards 均 PASS；无阻塞项。保留
  非阻塞判断：组合层接线时必须为 EventManager 配置
  `generateObservationId` 与 WakeupDeliveryStore；notice-bridge 保持内部
  seam；未覆盖的防御分支（summary 截断、无 revision notice 格式、
  retryable SessionError 分类）已记录。
- 最终结果：PASS，可提交。

### P6-T6（最终基线）— Completed

范围：`execution/runtime.ts`、`execution/close-guard.ts`、相关测试。

目标：

- `getStatus` / `list` / `cancel` 全部校验 Session 与 binding 归属；
  Agent 只能传 executionId / reason，actor 来自调用上下文。
- `cancel` 先持久化 cancelIntent 再调用 Port；同 requestId/已受理请求
  不重复产生副作用；Port 不支持、RPC 失败、终态回复分别返回
  unsupported / unconfirmed / already_terminal；失败不改变执行状态、
  不释放资源。
- cancelled 终态只在 Port 证据后投影；投影失败仍返回 Port 终态摘要。
- `list` 只返回当前 Session + binding 的活动/未知执行，支持稳定分页。
- Session-close guard 检查 Journal 中 prepared/dispatching/uncertain/
  未终态 accepted，分页不完整时阻止关闭。
- shutdown 停止新接纳与控制请求，但保留 Journal、open refs 和只读查询。
- 不实现恢复扫描、真实游戏 Adapter 或 UI 控制工具。

验收：

- 跨 Session/跨 binding 的查询、列表、取消被拒绝。
- 取消失败/不支持/重复请求不伪造终态或释放资源。
- close guard 能发现未投影到 P1 的执行；shutdown 后无新提交入口。

实现记录：

- `cancel` 使用单次 cancelIntent 去重；重复请求返回既有状态，不再次
  调用 Port。Port 调用不持有执行状态锁。终态回复走 `applySnapshot`，
  同时生成 T5 notice；本地投影失败时仍返回 Port 确认的终态。
- `list` 通过 `journal.listPending` 按 Session 分页，再过滤 binding 与
  已终态记录；limit 1–100，cursor 由 Journal 稳定编码。
- 新增 `execution/close-guard.ts`：只读检查未确认终态记录，含尚未
  投影到 P1 的 dispatching/uncertain；最多 10 页，不完整扫描阻止关闭。
- shutdown 设置关闭标志并退订 Port；start/cancel 返回 unsupported，
  getStatus/list 仍可读，Journal 与 ExecutionRef 保留。
- 测试：847 项全仓测试通过；runtime 100% line / 94.90% branch /
  97.62% function；close-guard 100% line/branch/function。

Review：

- 轮次 1：Standards 指出终态取消回复在投影失败时丢失持久证据、confirmed
  intent 可回放 running 快照、并发 cancel 可能重复调用 Port、list 的
  binding/终态过滤发生在分页之后导致游标语义不清。Spec 报告未送达，
  最终轮以冻结 diff 重新评审。
- 已修复：投影失败时直接把 Port 终态写入 Journal；本地非终态或冲突时
  返回 unconfirmed 并保留 lastIssue；confirmed replay 仅在已记录终态时
  返回 already_terminal；cancel 的读取与 intent 写入放入执行锁，Port
  调用在锁外；listPending 支持 binding 过滤，list 的游标契约已文档化。
- 新增测试：投影失败重放、旧 revision 终态回复、并发 cancel 单副作用、
  终态写入完全失败、rejected 取消、终态冲突保留。
- 复审残留修复：投影失败的直接持久化同时写入 pending terminal notice
  与 `refSync: "pending"`，并在同一 CAS 内基于最新记录处理并发终态/
  stale 回复：同终态保留现有事实、不同终态记录 terminal_conflict、
  旧 revision 记录 stale_snapshot 且不覆盖较新状态；并合并并发 notice。
  非终态 terminal 回复由校验器拒绝并返回 unconfirmed。
- 测试证据清理：删除两个未真正进入 fallback 的注入钩子，保留非
  fallback 的冲突/stale 回归测试；fallback 冲突/stale、同终态、
  notice 合并、diagnostic 清除均有独立测试。`outcome` 在每次 CAS
  重试开始时重置，避免重试后沿用上一轮判定。同 revision 的 live/
  terminal 冲突按 stale_snapshot 隔离；同终态竞态在确认 intent 的同时
  将 refSync 置为 pending，确保 T7 能修复未完成的 Ref 投影。
- 已知未覆盖防御分支：runtime branch 94.90%，仅剩 intent 缺失/极窄
  竞态组合；line/function 100%，主要行为均有独立测试。

### P6-T7（最终基线）— Completed

范围：`execution/runtime.ts`（recover）、`execution/index.ts`、
`test/execution/integration.test.ts`、ADR 0008、本任务文档。

目标：

- `recover` 分页扫描 Journal 全部待处理类别：prepared、dispatching、
  uncertain、非终态 accepted、refSync pending、pending notice；按同一
  ExecutionId 查询 Port 对账，绝不重新 start。
- 已确认终态补齐 pending terminal notice 并修复 Ref 投影；unknown 保持
  可对账；P1 legacy open refs 只报告，不伪造 Journal 记录。
- 用真实 P1/P2/P3/P4/P5、Fake Model Provider、Fake ExecutionPort 跑通
  同 Session 的执行反馈；至少一次用本地文件 Journal 重建 Runtime。
- 交付 ADR 0008、实现记录、未实现能力与提交。

验收：

- 恢复只对账不重跑；pending notice 不丢；新 Run 走正常模式/上下文路径。
- 查询与恢复基于 Journal/Refs 分页，不扫描全量 Transcript。
- 关闭后无新提交入口；公开的 P6 composition seam 有真实集成调用。
- 测试、覆盖率与 review gate 满足 AGENTS。

实现记录：

- `recover`：`listPending` 分页（limit 1–100，稳定 cursor），
  binding 校验、prepared 不启动、已知状态 `applySnapshot`、
  `ensureTerminalNotice`、`projectRef`、pendingDelivery/pendingRefSync
  计数与结构化 issues；可选 `listOpenExecutionRefs` 报告 legacy Ref。
- `execution/index.ts` 导出 receipt-barrier、close-guard、notice-bridge、
  tool-handler；集成测试通过模块 subpath 使用这些 seam，index 导出是
  组合层的公共入口。
- `integration.test.ts`：P6 handler 启动执行 → P2 handoff → Fake Port
  终态 → 文件 Journal 重建后 recover 保留 pending notice → receipt
  barrier → EventManager publish/process → Observation → P4/P3 正常路径
  启动新 Run；断言 Ref、notice、transcript、Run 状态与无重复 start。
- 测试：863 项全仓测试通过；runtime 100% line / 96.19% branch /
  100% function；notice-bridge 100/97.28/100；close-guard 与
  tool-handler 100/100/100。
- 终态 notice ID 在缺少 revision 时使用 `terminal:<status>` 稳定键，
  避免恢复时重复创建 notice；恢复中的 stale/冲突对账不计数为
  reconciled，并记录 reconciliation_conflict。
- 限制：receipt barrier 仍读取 transcript 定位原批次（P1 窄索引留后续）；
  文件 Journal 为单进程后端；无真实游戏 Adapter；legacy ref 仅按原 ID
  查询 Port 并报告，不创建缺少合法身份的 Journal 记录；recover 无
  sessionId 时是组合/运维级全量扫描，Agent 控制工具仍按 Session 隔离；
  `pendingDelivery` 由组合层读取并驱动 notice sink 交付；prepared 记录
  每次扫描都会再次报告，不自动改写。
- 同 Session 执行反馈由集成测试覆盖；文件 Journal 重建后 pending notice
  保留并由组合层交付。`provider.requests` 断言 Observation 进入新 Run
  的 P3 请求；端口只收到一次 start。

Review：

- 轮次 1：Spec 指出无 revision 的终态 notice ID 在恢复时不稳定、会重复
  创建；Standards PASS，并提出 checked 语义、恢复中途中止、
  listOpenExecutionRefs 未接线时静默跳过、分页测试只断言计数、
  集成测试未断言 Observation 进入新 Run 请求、文档措辞等 6 项判断项。
- 已修复：无 revision 使用 `terminal:<status>` 稳定键；legacy ref 按原
  ID 查询并报告、不写记录；reconciliation 仅对精确匹配计数并报告冲突；
  checked 在每个记录检查前计数并排除 legacy ref；循环顶部复查 abort；
  未接线时报告 `legacy_ref_scan_unavailable`；分页断言实际查询 ID；
  集成测试断言 Observation 内容进入唤醒 Run 的 provider 请求；文档措辞
  修正。
- 轮次 2：Spec 与 Standards 均 PASS；无阻塞项。
- 最终结果：PASS，可提交。

### P6 收尾修复（P0）— Completed

范围：`execution/close-guard.ts`、`execution/receipt-barrier.ts`、
`execution/notice-bridge.ts`、`events/file-wakeup-delivery-store.ts`、
相关测试与 ADR。

目标：

- Close Guard 阻塞未交付通知（pending_observation/pending_wakeup）、
  `refSync: "pending"`、未确认终态与 unknown；强制关闭必须保留 Journal。
- 快速终态 Long-running Tool 已在 Tool Result 中报告 completed/failed/
  cancelled 时，不再重复生成同一终态的 Observation；running/unknown/
  uncertain 之后的终态仍必须交付。
- 提供可持久化的 `WakeupDeliveryStore`（文件后端），同 deliveryKey
  跨重启复用已接纳 Turn/Run；生产组合层必须接线。
- 不扩大到 Execution Runtime 全量重构。

实现记录：

- `blocksClose` 现在对已终态记录继续检查 `refSync` 与 notice stage；
  未终态/unknown 仍阻止关闭。测试覆盖 pending notice、pending ref、
  全部 settled 后可关闭。组合层必须在每个 Session close/suspend 路径
  调用 `ExecutionCloseGuard.inspect`；强制关闭需记录未解决项并保留
  Journal，Guard 本身不删除或改写执行。
- Receipt Barrier 在 settled 结果中附带 `receiptStatus` 与
  `externalExecutionId`（来自原 Tool Result metadata）；Notice Bridge
  在终态类型与 receipt 状态一致且执行 ID 匹配时，将 notice 标记为
  settled（理由：终态已由 Tool Result 返回），不 publish/observe/wakeup。
  非匹配状态、重要事件、不同执行 ID 仍正常交付；`executionStatus:
  "unknown"` / `execution_start_unknown` 的 Tool Result 不作为终态证据，
  Port 后续确认的 failed/completed 仍必须交付。
- 新增 `createFileWakeupDeliveryStore({dataDir})`：独立 JSON 文件、
  临时文件 + fsync + rename；损坏记录抛错而非当作未找到；构造函数与
  输入校验。`SessionWakeupPort` 接线后可跨实例复用接纳结果。
- 测试：869 项全仓测试通过；file store 98.45% line / 96.67% branch / 100% function（仅 rm 清理失败防御分支未覆盖）；
  close-guard 100/100/100；notice-bridge 100/97.35/100；
  receipt-barrier 100/95.65/100。

Review：

- 轮次 1：Spec 指出不确定启动（`executionStatus: "unknown"` /
  `execution_start_unknown`）的 Tool Result 会错误抑制 Port 后续确认的
  failed notice；Standards PASS，并提出文件 store 临时文件名冲突/清理、
  损坏 JSON 缺少结构化错误、文档覆盖率数字等判断项。
- 已修复：Barrier 对不确定启动的 Tool Result 不提供 `receiptStatus`，
  Bridge 因此继续交付后续确认；补充 call_3（不确定 failed）与 call_4
  （显式 failed）边界测试。文件 store 使用 randomUUID 临时名、失败时
  `rm(temp,{force:true})`，损坏 JSON 包装为 `invalid_input` 并保留
  cause；补充跨实例 store + 新 port 复用测试；文档更新为 97.35%。
- 轮次 2：Spec PASS。Standards 复核发现第一版提交未真正落地 store 临时文件
  加固（仍使用 process.pid、缺少清理）与两处覆盖率数字；随后补提交修正，
  再由 Standards 复核 PASS。
- 提交记录：`155e1ae` 为 P0 首版；store 加固与数字修正见后续
  `fix(execution)` 提交。
- 最终结果：PASS，可提交。

后续事项（不阻塞本批）：

- Prepared Execution 的显式 `resolvePreparedExecution`（重新授权/放弃）
  接口保留到后续批次；当前只报告需重新授权。
- Receipt Barrier 的 P1 窄批次索引、进度历史保留策略留后续优化。
- Resource Key 已由 Tool Handler 静态声明，不从 LLM 参数读取；真实
  Adapter 接入时再核验。

## 6. 验收与下一步

P6-T0 完成条件：

- [x] P1/P2 Run 交接核验。
- [x] ExecutionRef 所有权核验。
- [x] ExecutionPort 幂等契约核验。
- [x] P5 通知交付核验。
- [x] 最小持久化核验。
- [x] Session 关闭策略核验。
- [x] 公共契约获得批准（2026-11-15）：P2 per-result predicate、
      caller-assigned executionId、P6 Event Bridge、内存 Journal。

P6-T1 至 P6-T7 已完成、评审并分别提交；P6 批次关闭。P7/P8 不在本批
范围内，未实现能力记录于 ADR 0008。

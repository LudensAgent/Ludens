# L6.6-E Progress Reliability Gap Closure

> 本文件是本轮 Progress 可靠性收尾的唯一执行文档。总台账仍是
> `docs/tasks/l6-capability-system.md`；本文件记录批次状态、证据和
> 后续阶段的交接信息。

## 基线

- Ludens：`dev/cability-system`，起点 `e1ef304`
- Adapter：`feature/operation-progress`，起点 `8a6fe05`
- 不重做 E1/E2/E3；不新建第二套 Journal/Ledger/EventBus。

## 目标

在有限内存、有限持久化容量和断线/重启/并发条件下，Progress 仍能准确
表达执行过程，且不影响最终 operation result：

1. P6 Progress 入口有界（数量、字节、并行 writer、per-execution writer）。
2. 历史截断后仍能去重（持久化 operation watermark）。
3. Adapter 旧 invocation 不能跨环境/连接写入。
4. 提供 Adapter Replay 与 P6 Reconciliation，重启不补造事件。
5. Shutdown/Cancellation 不被进度 backlog 阻塞。

## 架构边界

| 层 | 职责 | 本轮允许 |
|---|---|---|
| Adapter B06 | operation 事实、progress 来源、环境身份、持久化 | reporter、环境 fence、replay |
| L4 | operation 与 execution 关联 | 关联/转发，不做持久化 |
| P6 | execution progress 持久化、查询、恢复 | 有界 ingress、watermark、reconciliation |
| L7 | 是否查询/唤醒 | 不扩张 |
| L5 | 空间理解 | 不参与 |

禁止：第二套 Journal/Ledger/Progress DB、把 progress 变成 Notice/wakeup、
用 progress 推断 completed、replay operation、修改 E1/E2/E3 recovery。

## 批次与状态

| 批次 | 内容 | 状态 | Commit | 证据 |
|---|---|---|---|---|
| E5-GC1-A | P6 Bounded Progress Ingress | PASS（controlled；R1/R2/R1-01 已关闭；P6-10 保留 PARTIAL：durable gap 由 GC1-B watermark/sequence-jump 机制覆盖，无专门“持久失败后 gap”测试） | `96789e0` + `15d2142` + `27e2fba` + `0ba08a9` + `a3add97` + `19d90de` + `d521756` + `62e2405` + `677f115` + `9e0ed3e` + `03fda2f` + `382435f` + `deddb40` + `29fa84c` + `83af2c5` | `docs/tasks/evidence/e5-gc1-ingress.json`、`e5-gc1-terminal-fence.json`、`e5-gc1-shutdown-propagation.json`、`e5-gc1-terminal-admission.json` |
| E5-GC1-B | P6 Operation Watermark | PASS（controlled） | `01f7db6` | `docs/tasks/evidence/e5-gc1-watermarks.json` |
| E5-GC1-C | Adapter Environment Fence | PASS（controlled） | `19723f4`（Adapter） | `docs/tasks/evidence/e5-gc1-adapter-epoch-fence.json` |
| E5-GC2-A | Adapter Progress Replay | PASS（controlled） | `398d359` + `d69f4ad` + `4a044f1` + `fdf49cd` + `d770085`（contract）+ `6b81960` + `0eec89c` + `4c75e02`（Adapter） | `docs/tasks/evidence/e5-gc2-adapter-replay.json` |
| E5-GC2-B | P6 Replay Reconciliation | PASS（controlled） | `31ce720` | `docs/tasks/evidence/e5-gc2b-reconciliation.json` |
| E5-GC2-C | Disconnect / Reconnect | PARTIAL（controlled；真实 transport 重连仍 NOT RUN） | `42ee41b` + `77bcd8f` + `fa3d267`（Adapter tests）+ `cb9e17a`（new OS process） | `e5-gc2-disconnect-reconnect.json`、`e5-gc2-new-process.json` |
| E5-GC2-D | Shutdown / Cancellation | PASS（controlled） | `42ee41b` + `77bcd8f` | `docs/tasks/evidence/e5-gc2-shutdown-cancellation.json` |
| E6 | Final Review / Closeout | Review completed（Phase Partial/Blocked） | `ddb243a` | `docs/tasks/evidence/e6-final-review.md` |

## E5-GC1-A 合同（本批冻结）

### 有界参数

统一定义在 P6 代码中，禁止散落魔法数字；初始值需由测试测量确认：

| 项目 | 上限 |
|---|---:|
| 全局 pending progress | 512 |
| 单 execution pending progress | 64 |
| 全局 pending bytes | 1 MiB |
| 单 execution pending bytes | 128 KiB |
| 并行 execution writer | 4 |
| 单 execution writer | 1 |
| 普通 mailbox 数 | 128 |
| terminal admission 额外 mailbox | ≤128（普通 mailbox 满时仍可接收 terminal；terminal 优先） |
| important 队列（per execution） | 32 |
| important 全局 pending | 256 |

`pendingEvents/pendingBytes` 统计排队中的 progress；每个 execution 的
in-flight writer 不计入队列但计入并发 writer 上限。terminal 的
admission 不依赖普通 mailbox 容量：普通 128 满后仍可使用至多 128 个
terminal-only mailbox；该 allowance 也满时锁存
`terminalFenceClosed`（fail closed），记录
`terminalAdmissionFailures` 与 `terminalOverflowAdmissions`，并要求
恢复时重新查询真实 outcome。控制 lane（每
execution 至多 1 个 terminal/status slot + 32 important）和 mailbox 数
另行有界。

### 事件分类

- `progress` + `progress` evidence → bounded progress ingress。
- `important_event` / terminal / 其他 status 事件 → reserved control lane。
- Terminal 到达后：
  - 停止接受新普通 progress 到 terminal 之前队列；
  - terminal 之前已接受的 progress 先有界排空/合并；
  - persist terminal；
  - terminal 之后的 progress 只允许走 P6 terminal fence（诊断），不得追加。
- Terminal/important 不得被 progress 洪峰饿死。

### Coalescing

- 只允许同一 execution + 同一 operation 合并；
- 保留 first/latest sequence、first/latest occurredAt、coalescedCount；
- sequence 跳跃记录 gap fact；
- 不伪造中间事件，不改变 operation result；
- 合并事实随 P6 record 持久化（optional additive 字段）。

### Journal 失败

- stale CAS 有限重试（3 次）；
- 持续失败形成诊断，不伪造 durable；
- 单 execution 失败不拖垮其他 execution；
- 不无限重试、不无限积累。

### 测量

必须通过 `onProgressIngress` 观测并记录：
pending count/bytes、high-water mark、coalesced、dropped、
writeRetries、writeFailures、activeWriters。

### 实现记录

- 新增 `packages/core/src/execution/progress-ingress.ts`：
  - per-execution mailbox + 全局/单 execution 数量与字节上限；
  - 压力下同 execution+operation 合并，保留 first/latest sequence、
    coalescedCount、gap；不同 operation 不合并；
  - important / terminal / status 走保留控制 lane；terminal 到达后
    先有界排空/合并已接受 progress，再写 terminal；之后 progress 只
    走 terminal fence 诊断；
  - 最多 4 个并发 execution writer、每 execution 1 个 writer；
  - stale CAS 最多 3 次重试；持续失败形成 `onEventError` 诊断并计入
    `writeFailures`，不伪造 durable；
  - shutdown 有界排空，超时计入 `undrainedAtShutdown` 并清空内存。
- `ExternalExecutionEvent.progress` / `ExecutionProgressRecord` 增加
  optional additive `firstOperationSequence`、`coalescedCount`、`gap`，
  由 P6 同一次 CAS 持久化并校验。
- `ExecutionRuntimeOptions.onProgressIngress` 提供 pending/HWM/
  coalesced/dropped/accepted/writeRetries/writeFailures 观测；
  `progressIngressShutdownTimeoutMs` 控制 shutdown 排空上限。
- 新增 `packages/core/test/execution/progress-ingress.test.ts`（7 个
  测试，覆盖矩阵 02-06、08-12；01/07 由既有 progress 测试覆盖）。
- 既有 live 测试在读取 P6 前等待 ingress 排空（terminal/unknown/
  progress count），避免与异步 ingress 竞态。
- 验证：`npm run typecheck --workspaces` 4/4 PASS；core 全量
  1920/1920 PASS（含 120s LR-01；代码 commit `96789e0`，本批测试
  补充后复跑）；
  execution 154/154 PASS；`progress-ingress.test.ts` 15/15 PASS。
- 定向 coverage（ingress + progress 测试）：`progress-ingress.ts`
  98.58% line / 92.20% branch / 93.94% function。未覆盖 335-342
  （drain 内部异常 catch）与 348（drain 退出后再次 schedule 的窄竞态）
  为 defensive 分支，已记录为 justified exception；分支目标 95% 未
  完全达到，新增测试已覆盖 mailbox/important 全局上限、gap 扩展、
  observer 异常、shutdown 后 push、terminal control 异常。
- 证据：`docs/tasks/evidence/e5-gc1-ingress.json`（最终重生成 commit
  `27e2fba`、PID 43096；早期 96789e0/PID 24320 的记录已被该次重生成
  取代）。
- 指标语义：`accepted` 为进入 ingress 的 progress 事件数；
  `persistedEvents + failedEvents + undrainedAtShutdown` 应与已排空/
  失败的 accepted 对账；`dropped` 只表示 ingress overflow 丢弃，
  不含 write failure。

## E5-GC1-A 测试矩阵

| ID | 场景 | 预期 | 状态 |
|---|---|---|---|
| GC1-P6-01 | 正常连续进度 | 顺序持久化 | PASS（既有 progress 测试） |
| GC1-P6-02 | 多 execution 并发 | 相互隔离 | PASS |
| GC1-P6-03 | 超单 execution cap | 有界合并 | PASS（burst, pending<=64） |
| GC1-P6-04 | 超全局 cap | 内存受限 | PASS（10 executions, pending<=512） |
| GC1-P6-05 | 生产 > 写入 | backlog 不增长 | PASS（accepted+dropped 账目） |
| GC1-P6-06 | 洪峰中 terminal | terminal 落盘 | PASS |
| GC1-P6-07 | terminal 后 progress | 拒绝 | PASS（P6 fence + lastIssue） |
| GC1-P6-08 | important 与 progress 并发 | important 不饥饿 | PASS |
| GC1-P6-09 | CAS 冲突 | 有界重试 | PASS（writeRetries>=1） |
| GC1-P6-10 | Journal 持续失败 | 诊断 | PARTIAL（writeFailures + onEventError；durable gap marker 归 GC1-B） |
| GC1-P6-11 | Shutdown 时队列非空 | 有界排空/gap | PASS（undrainedAtShutdown） |
| GC1-P6-12 | 高低频 execution | 不饥饿 | PASS（fast vs gated） |

## 后续批次合同（待冻结）

### E5-GC1-B Watermark

- `ExecutionProgressOperationWatermark`（operationId、latestSequence、
  latestEventId、latestOccurredAt）随 history 同一次 CAS 持久化。
- 截断后旧 eventId/sequence 仍拒绝；同 sequence 不同 eventId 为
  identity conflict；sequence 跳跃记录 gap；watermark 数量有界，
  超限 fail closed。
- 旧 Journal 无 watermark：legacy 状态；replay 前受控 reconciliation
  或标记 legacy replay unavailable。

### E5-GC1-C Adapter Environment Fence

- 每次 reportProgress 前重读 worldIdentity/worldGeneration/characterId/
  dimension/sourceEpoch/environmentRevision/owner，全部一致才写入。
- 环境变化/读取失败：拒绝、不通知、诊断、不改 result/effects。
- 复用现有 `readWorld`/operation world/connection token，不建第二套身份。
- TOCTOU 的最强保证需记录；不能宣称绝对原子。

### E5-GC2-A Adapter Replay

- operation-scoped、bounded read（afterSequence/cursor、limit、
  latest/firstRetained、retentionGap、hasMore、environment identity、
  nextCursor、cursor 失效原因）。`retentionGap` 只表示请求位置早于
  retained 窗口（历史被淘汰），`hasMore` 只表示分页续页；二者不得
  混用。
- 不 invoke、不执行 primitive、不改 phase/effects/result、不造事件。

### E5-GC2-B P6 Reconciliation

- 读取 Adapter replay 与 P6 watermark 对账：duplicate/new/gap/stale
  environment/unsupported。
- Retention gap 明确持久化；不把 latestSequence 当作中间阶段全完成。
- Gap metadata 有界、可合并、可 retention。

### E5-GC2-C Disconnect / Reconnect

必须分别验证：同进程断线、新 Adapter owner、新 Runtime、新 OS 进程、
sourceEpoch 变化、worldGeneration 变化、replay retention gap、
replay unsupported、operation unknown、operation terminal。
真实 Minecraft 不可用时标记 NOT RUN，不得用 fake transport 冒充。

### E5-GC2-D Shutdown / Cancellation

Bounded Drain 或 Explicit Incomplete；shutdown 不无限等待；
cancellation 不被 progress backlog 阻塞；terminal 不被 coalescing；
unsubscribe 幂等；旧 reporter 不能恢复写入。

## Review 与提交纪律

每批：实现 → 关键测试 → `code-review` Standards/Spec → 跨层状态设计用
`codebase-design` → 修复 → 复审通过 → 独立 commit → 更新本文件与唯一台账。

建议 commit：

```text
Ludens:
  fix(core): bound execution progress ingress
  fix(core): persist operation progress watermarks
  feat(core): reconcile adapter progress replay
  test(core): verify progress lifecycle recovery
  docs(l6): record progress reliability acceptance

Adapter:
  fix(minecraft-adapter): fence progress by current environment
  feat(minecraft-adapter): expose bounded operation progress replay
  test(minecraft-adapter): verify reconnect and replay boundaries
  docs(adapter): record progress replay contract
```

## E5 最终验收矩阵

| ID | 项目 | 证据 | 状态 |
|---|---|---|---|
| E5-GC1-01 | P6 有界 ingress | pending count/bytes | PASS（controlled） |
| E5-GC1-02 | 多 execution 隔离 | 并发测试 | PASS（controlled） |
| E5-GC1-03 | Progress coalescing | sequence 范围 | PASS（controlled） |
| E5-GC1-04 | Terminal 优先级 | 洪峰中 terminal 落盘 | PASS（controlled） |
| E5-GC1-05 | Journal failure | gap/诊断 | PASS（controlled） |
| E5-GC1-06 | P6 Watermark | 截断后去重 | PASS（controlled） |
| E5-GC1-07 | CAS 原子性 | 故障注入/reopen | PASS（controlled） |
| E5-GC1-08 | Adapter Epoch Fence | 旧 epoch 拒绝 | PASS（controlled） |
| E5-GC1-09 | Invocation Token | 旧 reporter 隔离 | PASS（controlled） |
| E5-GC2-01 | Adapter Replay | bounded page | PASS（controlled） |
| E5-GC2-02 | Retention gap | 明确 gap | PASS（controlled） |
| E5-GC2-03 | P6 Reconciliation | watermark 对齐 | PASS（controlled） |
| E5-GC2-04 | Duplicate Replay | 不重复追加 | PASS（controlled） |
| E5-GC2-05 | Sequence Gap | 不伪造 | PASS（controlled） |
| E5-GC2-06 | Environment Mismatch | fail closed | PASS（controlled） |
| E5-GC2-07 | Runtime Restart | 不重放 operation | PASS（controlled） |
| E5-GC2-08 | New Adapter Owner | epoch 隔离 | PASS（controlled） |
| E5-GC2-09 | Shutdown with Backlog | 有界排空 | PASS（controlled） |
| E5-GC2-10 | Cancellation under Flood | 不被阻塞 | PASS（controlled） |
| E5-GC2-11 | Multi-operation Recovery | 独立水位 | PASS（controlled） |
| E5-GC2-12 | Real Minecraft | 真实 SDK/Server | NOT RUN |

状态只能记为 PASS / PARTIAL / NOT RUN / BLOCKED，不能用总 PASS 掩盖
单项缺失。

## E6 收尾检查

两仓 Review、独立消费者验证、测试/证据与 HEAD 一致、E4/E5 每项状态、
无未说明阻塞、文档无矛盾结论、commit 可追溯。

## 证据目录

`docs/tasks/evidence/`：每个批次一个 JSON/MD，至少包含 commit SHA、
Node 版本、命令/结果、PID、executionId、operationId、environment、
before/after watermark/history、pending/HWM、coalesced/dropped、gap、
terminal status、是否 replay invoke、文件字节增长、证据等级。

## GC1-A Review 记录

| 轮次 | 轴 | 结果 | 处理 |
|---|---|---|---|
| GC1-R1 | Standards | FAIL：mailbox Map 可无限增长；控制 lane 无全局上限；`Object.assign` 绕过 readonly；合并旧 sequence 未更新 first；metrics 扫描成本；全局 cap 未含 in-flight | 无条件删除空 mailbox；新增 mailbox 全局 128、important 全局 256；`event` 可变并直接赋值；旧 sequence 更新 first；文档记录 observer 成本与 in-flight 语义 |
| GC1-R2 | Spec | FAIL：terminal settlement 合并 disjoint ranges 未保留 gap 事实；write failure 无 durable gap（PARTIAL）；evidence 文件未生成；undrained 未计 in-flight；accepted/dropped 语义不清 | `mergeByOperation` 计算并合并 between-range gap；新增 terminal merge gap 测试；GC1-P6-10 降为 PARTIAL（GC1-B）；shutdown 计 in-flight；文档明确 accepted/persisted/failed/dropped 语义 |
| GC1-D1 | codebase-design | CONCERNS：post-terminal event 可合并进 pre-terminal entry；空 mailbox 保留；control lane 重复 routing；gap 类型重复；observer 成本 | 合并要求 `afterClosing` 一致；空 mailbox 无条件删除；control lane 不再 fallback applyProgress；复用 `ExecutionProgressSequenceGap`；observer 成本记录为 observability-only |
| GC1-R3 | Standards | PASS（bounded mailboxes/control、readonly、first、metrics/global 语义已核实） | — |
| GC1-D2 | codebase-design | PASS（afterClosing fence、空 mailbox、control routing、gap 类型、observer 成本） | — |
| GC1-S2 | Spec | PASS（merge gap、PARTIAL 标注、shutdown in-flight、metric 语义已核实） | — |


## E5-GC1-A 提交审计返修（F1--F5）

外部审计（HEAD `ad31e67`）提出 5 项问题，已在不重写 ingress 的前提下修复：

| ID | 问题 | 修复 | 回归测试 |
|---|---|---|---|
| F1 | Important Event 可能饿死 Terminal | `drain()` 先处理 Terminal，再处理 important/status/progress；每 8 个控制项 `setTimeout(0)` 让事件循环运行，避免持续微任务流阻塞新 terminal 到达 | "terminal outranks a continuous important stream"（终态在有限步内处理） |
| F2 | Shutdown 超时后 in-flight writer 仍写入 | `shutdown()` 返回显式 `{status:"drained"\|"incomplete", undrainedEvents, activeWriters, whenSettled}`；不取消无法取消的 CAS，明确声明 post-shutdown 写入由 `whenSettled` 界定；Runtime 暴露 `onProgressIngressShutdown` 与 `getProgressIngressShutdown()` | "direct shutdown reports an in-flight writer as undrained"（incomplete + whenSettled）；runtime shutdown accessor 测试 |
| F3 | Terminal 持久化失败被直接丢弃 | Terminal 最多 3 次重试；失败时 `terminalFailures` 指标 + 带 recovery 指引的诊断，不再重试/不伪装 completed，不阻塞其他 execution | "a persistent terminal write failure is reported and bounded"（3 次、metrics、后续 important 仍处理） |
| F4 | 单个 min/max Gap 会错误覆盖已收到 sequence | 改为有界精确 `gaps` 列表（最多 4 个 range，`gapSummaryTruncated`）；迟到 sequence 从 gap 中移除并在每次变更后重新归一/限界；disjoint gaps 不合并；保留最早的 4 个精确 range，后续缺失由 truncation marker 表示；旧 `gap` 字段读取时归一为 `gaps` | "a late coalesced sequence removes its gap"；"disjoint coalesced gaps stay separate"；`control-validation` 多 gap 校验 |
| F5 | `persistedEvents` 把 ignored 事件计为持久化 | `processProgress` 返回 `{kind:"persisted"}` 或 `{kind:"ignored", reason}`（duplicate/terminal/identity_conflict/stale/watermark_limit/other）；ingress 分开累计 `persistedEvents`/`ignoredEvents`/`ignoredByReason`；P6 `applyProgress` 返回实际结果 | "ignored progress outcomes are not counted as persisted" |

验证（返修后）：

- `progress-ingress.test.ts` 21/21 PASS。
- `progress.test.ts` 10/10、`control-validation.test.ts` 6/6 PASS。
- `npm run typecheck --workspaces` 4/4 PASS。
- 全量 core 1928/1928 PASS（含 120s LR-01）。
- 证据：`docs/tasks/evidence/e5-gc1-ingress.json`（commit `27e2fba`，
  PID 43096）：peak pending 64 / 25,430 bytes，HWM 64 / 25,430；
  accepted 200 = persisted 200，ignored 0、failed 0、coalesced 135、
  dropped 0、terminalFailures 0；`ignoredByReason` 全 0。
- 上一轮 Review PASS 不覆盖 F1--F5；需重新执行 Standards/Spec/Design 复审。


### F1--F5 复审

| 轮次 | 轴 | 结果 |
|---|---|---|
| GC1-AUD-R1 | Standards | PASS（terminal priority/yield、shutdown 合同、terminal 重试、精确 gaps、persisted 指标）；2 个非阻塞 judgement（terminal failure 仅 report、yield 单 callback 延迟） |
| GC1-AUD-R2 | Standards（outcome/accessor delta） | PASS |
| GC1-AUD-S1 | Spec | PASS（F1--F5 均满足；minor：F3 recovery 信息在 report payload、F1 步数上界 32、gap 上限由 validation 覆盖） |
| GC1-AUD-D1 | codebase-design | CONCERNS：gap removal 未限界、outcome 丢失原因、shutdown result 仅可选观察者、truncation 方向未文档 | 已修：每次 gap 变更归一/限界并在 coalescedEvent 防御；结构化 reason + ignoredByReason；`getProgressIngressShutdown()`；保留最早 4 个 range 的策略写入注释与文档 |
| GC1-AUD-D2 | Design（修复后） | PASS（gap 限界、结构化 reason、shutdown accessor、truncation 策略均已核实） |
| GC1-AUD-S2 | Spec（outcome/accessor delta） | PASS（F5 reason、F2 accessor、F4 truncation 方向均满足） |


## E5-GC1-B Watermark 实现记录

- `ExecutionProgressHistory` 增加 optional additive
  `operationWatermarks`（operationId、latestSequence、latestEventId、
  latestOccurredAt）与 `watermarkState: complete|legacy`；
  `EXECUTION_LIMITS.maxProgressWatermarks=64`。
- `applyProgress` 在同一 CAS 中同时更新 gaps、history、watermark：
  - 同 eventId 同 sequence → duplicate（ignored reason duplicate）；
  - 同 sequence 不同 eventId，或 eventId 复用在其他 sequence →
    identity_conflict；
  - sequence < watermark → stale；
  - sequence 跳跃 → 接受并在 `gaps` 中记录缺失范围（与 coalescing gaps
    合并、最多 4 个 range）；
  - 不同 operationId 独立 watermark；
  - 第 65 个 operation → watermark_limit fail closed，不驱逐已有水位。
- 旧 Journal（有 history、无 watermarks）：从 retained items 重建
  lower-bound watermark，`watermarkState=legacy`；不从截断窗口推断完整
  历史；replay 时的 legacy 限制留给 GC2 受控 reconciliation。
- 校验：watermark 字段、唯一 operationId、cap 64、state 必须与
  watermarks 同时出现（有 watermarks 无 state 被拒绝）、watermark 不得
  落后于 retained item；旧记录无该字段仍可读。
- 已知限制（GC2 处理）：bounded watermark 只保留每个 operation 的最新
  eventId；被截断的旧 eventId 若在更高 sequence 重新出现，无法仅凭
  eventId 识别（sequence 单调性与同 sequence identity conflict 仍有效）。
  Replay/Reconciliation 需按 operation cursor 与 retention 规则处理。
- 已有 GC1-A 的 `gap` 旧字段读取时归一为 `gaps`，writer 只写 `gaps`。

### GC1-WM 测试矩阵

| ID | 场景 | 结果 |
|---|---|---|
| GC1-WM-01 | 截断后重放旧事件 | PASS（watermark stale） |
| GC1-WM-02 | 同 sequence/eventId | PASS（idempotent） |
| GC1-WM-03 | 同 sequence/不同 eventId | PASS（identity conflict） |
| GC1-WM-04 | sequence 倒退 | PASS（stale） |
| GC1-WM-05 | sequence 跳跃 | PASS（gaps 记录） |
| GC1-WM-06 | 两个 operation 各自从 1 | PASS |
| GC1-WM-07 | watermark 超限 | PASS（fail closed，不驱逐） |
| GC1-WM-08 | CAS 冲突 | PASS（history + watermark 同次持久化） |
| GC1-WM-09 | File Journal reopen | PASS |
| GC1-WM-10 | 旧 Journal 无 watermark | PASS（legacy 读取与重建） |

- 共享 helper：`packages/core/src/execution/progress-gaps.ts`
  `normalizeProgressGaps`，ingress 与 P6 使用同一 sort/merge/cap 策略。

### GC1-B Review

| 轮次 | 轴 | 结果 |
|---|---|---|
| GC1-B-R1 | Standards | FAIL（runtime 仍保留重复 gap 合并函数）→ 修复后 PASS |
| GC1-B-S1 | Spec | PASS（WM-01..10；legacy lower bound；笔记：legacy 读取无 state 需 GC2 归一、F5 未端到端、证据待生成） |
| GC1-B-D1 | codebase-design | CONCERNS（缺 state 视为 complete、items 预检查分裂去重、gap 算法重复）→ 修复后 PASS |

验证：`progress.test.ts` 16/16；`control-validation.test.ts` 7/7；
typecheck 4/4；全量 core 1935/1935 PASS（含 120s LR-01）。
证据：`docs/tasks/evidence/e5-gc1-watermarks.json`（commit `01f7db6`，
PID 34616）：emitted 40、retained 32、truncated=true、watermark
latestSequence=40、state=complete；重放 sequence 1 得到
`progress_stale`。


## E5-GC1-A 最终审计返修（R1/R2）

第二次独立审计（HEAD `45d77fe`）发现两个剩余问题：

| ID | 问题 | 修复 | 测试 |
|---|---|---|---|
| R1 | Terminal 到达后（尤其 Terminal 持久化失败后）普通 Progress 仍可能被接受/合并 | `push()` 在 Terminal admission 时登记有界 `closedExecutions`；之后所有普通 Progress 直接拒绝（不排队、不合并），首次拒绝写有界诊断，计数 `rejectedAfterTerminal`；空 mailbox 删除后仍由该集合保持 closing；P6 的 terminal fence 仍是 durable 最终防线；Terminal 之前已接受的 Progress 继续处理 | "progress after a failed terminal persistence is rejected"（journal down → 3 次失败 → progress2 不处理、terminalFailures=1、rejectedAfterTerminal=1） |
| R2 | P6 ingress 的 `incomplete` 未传递到 MindRuntime 清理报告 | `CleanupStepReport.pending` 改为 `CleanupItem[]`；`cleanupResources` 读取 `getProgressIngressShutdown()`，将未 settled 的 incomplete execution_runtime 从 completed 移至 pending（含 undrained/active），`CleanupReport.progressIngress` 保留 step/undrainedEvents/activeWriters/whenSettled；结果增加 `settled`，`whenSettled` 后重试可完成该步骤；不把超时改为无限等待 | `live-progress-shutdown.test.ts`：真实组合 + 阻塞 journal → MindRuntime shutdown → report not completed、pending execution_runtime、progressIngress.activeWriters≥1、whenSettled 释放后完成 |

验证（返修后）：

- `progress-ingress.test.ts` 22/22、`progress.test.ts` 17/17、
  `control-validation.test.ts` 7/7、`live-progress-shutdown.test.ts` 1/1。
- 全量 core 1938/1938 PASS（含 120s LR-01），typecheck 4/4。
- Standards 复审 PASS；Spec 复审 PASS；Design 复审 PASS（含 `settled`
  类型与重试语义的增量检查）。Review rounds：R1/R2 返修共 3 轮
  （Standards 2 + Spec 2 + Design 1），修复 findings 4 个，无剩余
  blocking finding。
- 证据：`e5-gc1-terminal-fence.json`（terminal fails 3 次后
  terminalFailures=1、rejectedAfterTerminal=1、迟到 progress 未处理）、
  `e5-gc1-shutdown-propagation.json`（report timed_out、pending
  execution_runtime、activeWriters=1、whenSettled 后重试 completed）。
  证据级别为 controlled P6 + 真实 MindRuntime 组合，**不是**真实
  Minecraft E4。
- R1 已知有界限制：`closedExecutions` 最多 1024 条；极旧的 **terminal 持久化失败** 执行被淘汰后，新 ingress 可能接受迟到 progress，而 P6 没有可用的持久终态。已记录为 bounded best-effort；已持久化 terminal 由 P6 fence 兜底。
- Standards 复审要求补回 P6 durable terminal fence 的重启测试：新增 `the durable P6 terminal fence survives a new ingress`（新 runtime + 文件 Journal，迟到 progress → history 不变、`lastIssue=progress_after_terminal`）。
- GC1-A 标记 PASS（controlled）。

### E5-GC1-A R1-01（failed-terminal fence 永久性）

第二次独立审计（HEAD `68490f2`）指出：旧 `closedExecutions` 为单一
有界 LRU，terminal 持久化失败的 execution 若被 1024 条记录淘汰，
P6 又没有 durable fence，迟到 progress 仍可能被接受。

修复：

- 分开两类终态：
  - `resolvedClosed`：terminal 已成功持久化，P6 durable fence 兜底，
    可安全淘汰（LRU 有界）。
  - `unresolvedTerminals`：terminal 已 admission 但尚未持久化；只
    在持久化成功时移出，**永不淘汰**。
- 未解决集合达到上限（默认 1024）：`terminalFenceClosed` 锁存，
  拒绝一切新普通 progress（fail closed），直到进程重启；不丢弃关闭
  事实。Terminal 事件仍继续尝试持久化，terminal 之前已接受的
  progress 继续排空。
- 第二轮审计发现 terminal 可能在 `MAX_MAILBOXES=128` 满时于分类前被
  丢弃（`dropped++`）。修复：普通 mailbox 与 terminal admission 容量
  分离；terminal 在普通容量满时使用至多 128 个额外 mailbox；该额度
  也满时同样锁存 `terminalFenceClosed` 并记录
  `terminalAdmissionFailures`（任何在 admission 前被丢弃的 terminal，
  包括 allowance 满或 shutdown 后；报告一次）与
  `terminalOverflowAdmissions`；普通/important 事件不能占用该额度。
  普通 progress 的 fence 判定提前到 mailbox 创建之前，fence 关闭时
  即使容量耗尽也按 fence 拒绝而非静默 dropped。
- 指标拆分：`rejectedAfterTerminal` 只统计该 execution 自身已关闭的
  拒绝；新增 `rejectedByTerminalFence` 统计全局 fence 拒绝；
  `terminalFenceClosed` 为锁存布尔。
- 有界 map 淘汰统一为 `evictOldest`；`maxResolvedTerminals` /
  `maxUnresolvedTerminals` / `maxMailboxes` /
  `maxTerminalOverflowMailboxes` 仅作为测试接缝（生产默认
  1024/1024/128/128）。
- 测试：`progress-ingress.test.ts` 新增
  “a terminal is admitted when ordinary mailboxes are saturated”
  （128 个活跃 mailbox + 第 129 个 terminal：admitted、
  `terminalOverflowAdmissions=1`、最终持久化、迟到 progress 被拒）、
  “a zero terminal allowance fails closed instead of admitting”、
  “terminal admission exhaustion latches the global fence”（普通
  progress 不能占用 terminal allowance；额度耗尽后 fence 锁存），
  以及
  “unresolved terminal overflow fences progress instead of evicting
  closure facts”（成功 terminal 移出未解决集合；a/b 未解决；第 4 个
  terminal 触发锁存；resolved/a/b 的迟到 progress 被按终态拒绝，
  overflow/fresh 按全局 fence 拒绝）与
  “resolved terminal entries are evictable because P6 owns the
  durable fence”（淘汰后由 P6 fence 兜底的语义）、
  “a terminal reusing an existing mailbox does not use the overflow
  allowance”（复用已有 mailbox 不计数）与
  “a terminal pushed after shutdown is counted, not silently
  dropped”（shutdown 后 terminal 计数并诊断）。
- 验证：core **1945/1945**，typecheck 4/4；execution 套件
  246/246；ingress 定向 coverage 98.20% line / 94.37–94.44% branch
  / 92.86% function；未覆盖为既有防御分支（gap 切分 183-193、
  drain catch 551-558、重新调度 564），新增分支均已覆盖，作为
  justified exception 记录。
- 证据：`docs/tasks/evidence/e5-gc1-terminal-admission.json`
  （commit `62e2405`，PID 106192）：128 个活跃 mailbox、
  terminalAdmitted=true、terminalOverflowAdmissions=1、
  terminalAdmissionFailures=0、dropped=0、迟到 progress 被拒 1。
  证据级别为受控 P6 ingress，不是真实 Minecraft E4。
- Review：Standards/Spec 本轮复审 PASS；无剩余 blocking finding。

### E5-GC1-A P1 全局 Terminal 调度公平性

第二轮审计发现：Terminal 优先级只在单个 mailbox 内生效。4 个 Writer 被
其他 execution 的持续 important/progress 流长期占用时，第 5 个
execution 的 Terminal 可能长期得不到 Writer。

修复（`677f115`）：

- `drain` 增加调度量子 `MAX_DRAIN_QUANTUM=32`（按迭代计数，不按写入
  次数）；普通 mailbox 用满量子后返回，由 pump 的 finally 重新入队并
  释放 Writer；pending Terminal 在当前 turn 内继续处理，不受量子截断。
- `pump` 通过 `takeNextRunnable` 全局优先选择带未处理 Terminal 的
  mailbox（`runnable` ≤256，线性扫描成本可忽略），再按 FIFO。
- 不改 `MAX_ACTIVE_WRITERS=4`；Terminal 仍不可抢占在途写入，最坏等待
  为一个量子 + 该 Writer 的在途写入（已写入 JSDoc）。
- 回归测试（`9e0ed3e`）：4 个 execution 在 `processControl` 内
  reentrant 补充 important（每个 200 次），第 5 个 execution 的
  Terminal 必须在 `busyAtTerminal ≤ 4×32` 内开始处理；旧实现会先处理
  800 个事件。Spec 复审在修复前代码上验证该测试确定性失败。
- 验证：core **1978/1978**、typecheck 4/4；ingress 定向 coverage
  98.36/94.67/93.18（未覆盖为既有 gap 切分/防御分支）。
- 已知前置条件：每个 mailbox 至多一个 Terminal；重复 Terminal 的
  极端场景（terminalDone 后仍有 post-terminal 工作）作为后续测试项。

### E5-GC1-A 重复 Terminal 生命周期边界

第二轮审计发现：Terminal 处理完后 `terminalDone=true` 且无重置逻辑；
同一 execution 再收到 Terminal 时会占用 `terminal` slot，但 drain 因
`!terminalDone` 永不处理，`hasWork` 永真导致重调度 spin；若 mailbox
已被删除，则会被当作全新 admission 再次处理。

修复（`03fda2f`）：

- 重复/冲突判定**先于 mailbox admission**：`admittedTerminalEvents`
  （有界，eventId 索引）与 `resolvedClosed`/`unresolvedTerminals`/
  `mailbox.closing` 共同构成 closure facts。精确重复（同 eventId 且
  canonical digest 相同）直接忽略，不消耗 terminal allowance、不触发
  fail-closed；同 eventId 但内容不同（type/summary/revision/
  occurredAt/resultRefs/snapshot）按 identity conflict 诊断一次，且
  不送入 P6（identity 索引有界，淘汰后由 P6 幂等/恢复兜底，已记录）。
- 其他后续 Terminal 不重开 terminal slot，而是进入有界 control lane
  （important 队列），由 P6 按 revision 与 `terminal_conflict` 语义
  处理；ingress 不再自行判定终态冲突。
- 若 control lane 或 mailbox 容量已满，重复 Terminal 只计数并每
  execution 诊断一次，不锁存全局 fence。
- P2 identity 一致性（`29fa84c` + `83af2c5`）：同 eventId 时比较
  canonical digest（type/summary/revision/occurredAt/resultRefs/
  snapshot，sorted keys）；同 id 同内容忽略；同 id 不同内容记一次
  identity conflict 诊断且不送入 P6。索引有界淘汰后由 P6 幂等/恢复
  兜底，已记录。
- `admittedTerminalEvents` 被淘汰而 unresolved fence 已饱和的极端
  情况下，后续 Terminal 可能再次送达 P6；P6 幂等/恢复重新查询兜底，
  已记录。

测试（`382435f`，identity conflict 补充于后续提交）：精确重复只
投递一次；同 id 不同内容只诊断一次且不送达 P6；后续不同类型 Terminal 经
control lane 全部送达且不 spin；mailbox shell 删除后的重复不重新
admission；mailbox 饱和时重复不锁存 fail-closed；drop 分支诊断每
execution 一次；live mailbox（gated important）+ `terminalDone` 的
真实 spin 路径（旧实现会持续重调度）；lane-full 与 mailbox 容量两种
丢弃分支均只诊断一次（`deddb40`）。

验证：core **1986/1986**、typecheck 4/4；ingress 定向 coverage
98.38/94.47/93.62（未覆盖为既有 gap/防御分支）。全量期间观察到一次
E3 子进程 crash-injection 未触发的偶发失败，单测与复跑均通过，与
本 diff 无关，记录为既有 flake。

## E5-GC1-C Adapter Environment Fence（PASS，controlled）

实现位于 Adapter worktree `curio-minecraft-adapter-e4` 分支
`feature/operation-progress` 的 commit `19723f4`：

- `reportProgress` 在每次写入前通过既有 `readWorld()` 重读完整环境
  snapshot，并用 `sameProgressEnvironment`（既有 `sameWorld` 三项 +
  dimension/sourceEpoch/environmentRevision/ownerId）与 admission
  snapshot 比较；全部一致才进入 CAS 写入。
- reader 返回 `null` 或抛错都按“不可验证”拒绝；环境字段任一变化也
  拒绝。拒绝路径只写有界诊断（best-effort，CAS 失败不改变拒绝），
  不写 progress/event、不通知订阅者、不修改 phase/result/consumption。
- 诊断统一由 `rejectProgressWithDiagnostic` 承担（复用既有迟到
  progress 诊断语义）。
- TOCTOU：检查紧邻 progress CAS 之前；与游戏自身环境变化非原子，
  读写之间的变化由下一次 report 观察到；不宣称绝对原子。
- Admission snapshot 由 `reserve` 或首次 `invoke` 写入；`reserve` 后
  漂移再 `invoke` 仍按 B06 的 3 字段 `sameWorld` 派发，但其所有
  progress 在报告时被栅栏拒绝。`invoke` 的 3 字段行为本批不改。
- 测试：Adapter 新增 `test/operation-progress-environment.test.ts`
  3/3（七个字段逐项变化 + 不变基线、reader null/throw、已接受后漂移
  停止序列），断言无事件/无通知/有诊断/result-consumption 不变。
  全量 Adapter 624/624，typecheck exit 0；`ledger.ts` coverage
  96.01–96.41% line / 95.55–95.80% branch / 98.28% function。
- 证据：`docs/tasks/evidence/e5-gc1-adapter-epoch-fence.json`（commit
  `19723f4`，PID 6224）：unchanged 持久化/通知 1 次；七个字段变化
  均 rejected、persisted 0、notified 0、diagnostic true。证据级别为
  受控 ledger + 生产 file store + 注入 trusted reader，**不是**真实
  Minecraft E4。
- Review：`code-review` 双轴；Round 1 Standards FAIL（接缝遗漏说明、
  缺 §21.7/coverage）、Spec PASS 但指出 reader 抛错未覆盖；修复后
  Round 2 Standards PASS、Spec PASS，无剩余 blocking finding。
  未选用 `codebase-design`（无接口/模块边界变化）与
  `differential-review`（非权限/持久化 schema 迁移）。
- 已知限制：真实 Mineflayer reconnect/dimension 切换产生匹配
  `MinecraftOperationWorld` 的路径未在本批验证；诊断写入为
  best-effort；无真实 E4 证据。

## E5-GC2-A Adapter Progress Replay（PASS，controlled）

- Ludens 合同：`398d359` 新增可选
  `SkillAdapterPort.readOperationProgress(request, signal)`；`d69f4ad`
  增加 `unavailable`（store 读失败/foreign-binding 隐藏，区别于
  “不存在”与“零 progress”）；`4a044f1` 修正文档措辞。结果联合：
  `page | unknown_operation | unavailable | invalid_request |
  invalid_cursor | unsupported`。合同要求 read-only、operation-scoped、
  bounded，retention gap 只报告不填充。
- 合同工件：由 `4a044f1` 生成 `_l6e-gc2-contracts-v3`，execution
  tarball sha256
  `415d1894d89b416f8de96ff600ae8481745324233c9512d6a3623e9f88c760eb`，
  安装到 Adapter `node_modules` 后 typecheck/测试通过（无源码路径
  alias）。合同提交先于审查落地，唯一原因是工件构建脚本只接受已
  提交 SHA；双轴审查覆盖这些提交，`d69f4ad` 本身即审查修复。
- Adapter `6b81960`：`ledger.readProgress` + port 委托。
  - `limit` 默认 32、上限 64；`afterSequence` 排他；与 cursor 同时
    给出为 `invalid_request`。
  - cursor 为 operation-bound opaque base64url JSON v1；malformed /
    unsupported version / another operation 三种原因。
  - 不存在 → `unknown_operation`；读取失败或 foreign binding →
    `unavailable`（不泄露另一 binding 存在）。
  - retention gap、latest/firstRetained、nextCursor 精确报告；
    `environmentRevision` 为 admission snapshot，重连后可读。
  - 纯读：不 invoke、不执行 primitive、不改 phase/result/effects、
    不造事件；legacy namespace 只读不迁移。
- 测试：Adapter replay（最新 `fa3d267` 为 10/10；分页/cursor、clamp、retention、
  19 例失败表含 512/513 cursor 与 256/257 bytes id、多字节/转义
  膨胀 id、最大长度 cursor 往返、四个 ledger 入口边界、
  foreign binding、store 读失败、abort、只读+环境漂移、空页、
  legacy 不迁移）；全量 Adapter 633/633，typecheck exit 0；
  `ledger.ts` 97.15 line / 95.90–96.11 branch / 100 function；
  `port.ts` 100/96.15/100。cursor 与 operationId 均有界：原始
  id ≤256 UTF-8 bytes 且其最坏序列化 cursor ≤512 bytes，JSON
  转义膨胀的合法原始 id 在 admission 阶段即被拒绝，不会返回无法
  兑回的 nextCursor。
- 证据：`docs/tasks/evidence/e5-gc2-adapter-replay.json`（commit
  `4c75e02`，PID 54148）：latest 5、firstRetained 1、admission
  revision 固定；limit 2 → [1,2] retentionGap false/hasMore true；
  cursor → [3,4]；cursor → [5] hasMore false/next null。证据级别为
  受控 ledger + 生产 file store + 生产 port，**不是**真实 Minecraft
  E4。
- Review：`code-review` 双轴覆盖合同提交与 Adapter diff。Round 1
  Standards FAIL（孤儿 JSDoc、取消/clamp 未测、读取失败分类）、
  Spec PASS 但指出 cursor 原因不区分、读取失败误分类、foreign
  reason 泄露；修复后 Round 2 Standards PASS、Spec PASS，无剩余
  blocking finding。独立审计随后指出 `truncated` 混合 retention
  与分页语义；`fdf49cd` 拆为 `retentionGap`/`hasMore`，`d770085`
  澄清请求相对语义，Adapter `0eec89c` 同步实现/测试/证据；复审
  Standards/Spec PASS。未用 `codebase-design`（无模块边界变化）、
  `differential-review`（非权限/持久化迁移）。
- 已知限制：未证明真实 reconnect 产生相同历史；P6 reconciliation
  （GC2-B）尚未接线；无真实 E4。

## E5-GC2-B P6 Replay Reconciliation（PASS，controlled）

### 冻结的恢复顺序（已实现）

1. Load P6 execution（executionId、operationId、watermark、terminal）。
2. Query Adapter operation status（`ExecutionPort.getOperationStatus`）：
   - 确认 terminal → 跳过该 operation 的 replay，记录
     `progress_replay_operation_terminal`（这是 terminal-first 的
     预期结果，不是降级；证据读者不应把它计为失败）；
   - 缺少该能力 → 记录 `progress_operation_status_unsupported` 并
     延后 replay（不允许在未核对终态时 replay）；
   - unknown → 不证明安全/不安全，按 L4 状态继续。
3. Terminal first：execution 已终态时不 replay；每 operation 的
   terminal 状态先于 replay 判定。
4. Replay Progress：仅对非终态且具有 operationId/anchor 的 operation；
   `unavailable`/`unknown` 不得解释为零进度；`retentionGap` 不是失败。
5. Same-CAS 写入 progress/watermark/gaps；`latestSequence` 不表示完成。

### 实现

- Core `ExecutionPort` 新增可选
  `readOperationProgress(request)` 与 `getOperationStatus(operationId)`；
  `createSkillExecutionPort` 将其委托给 `SkillAdapterPort`
  （replay 结果经中间类型赋值做编译期一致性检查，status 结果校验
  operationId 身份，rejected → failed）。
- P6 `recover()` 在 L4 状态对账后、notice/ref 投影前执行
  `reconcileProgressReplay`：
  - 只对持久化过的 operationId 对账；具备 replay+status 能力但无
    operationId 时报告 `progress_replay_unavailable`；不具备 replay
    能力的普通执行不产生该 issue。
  - 显式/隐式 legacy journal（`watermarkState=legacy` 或
    items>0 且无 watermarks）→ `progress_replay_legacy_unavailable`，
    不 replay。
  - watermark 新增可选 `callId/path/environmentRevision` anchors，
    使被截断出 items 的 operation 仍可 replay；旧 watermark 无
    environment 时报告 `progress_replay_environment_unknown` 并按
    “unfenced”明确记录（仍然只写 progress，不结算 effect）。
  - replay 结果经 `validateExecutionProgressReplay` 边界校验
    （operation 身份、升序、窗口、page/event 环境一致、page 上限、
    hasMore/cursor、fraction、eventId 长度）；组合后的 eventId 也
    校验，单事件失败只停止该 operation。
  - duplicate 由 watermark/eventId 幂等；new 走 `applyProgress`；
    `retentionGap`/`firstRetainedSequence > watermark+1` 显式转成
    有界 gap ranges（无事件的 retention page 报 issue）；`hasMore`
    只用于续页。
  - 上限在 `EXECUTION_LIMITS`：page 8 / events 256（per operation 与
    per recovery）；恰好达到上限且无后续时不再误报 bounded。
  - 失败分类：replay 数据非法 → `progress_replay_invalid`；
    journal/binding 等基础设施失败 → `progress_replay_failed`；
    中途失败后从 journal 刷新 record，notice/ref 阶段使用最新状态。
  - Report 新增 `progressReplayed`（至少成功读取一页的 execution 数）
    与 `progressEvents`（实际追加事件数）。
- L4 `SkillExecutionProgress` 新增 `environmentRevision`；Core
  evidence/record 持久化可选 environmentRevision（≤256），用于
  admission 环境比较。

### 测试

- `progress-replay-reconciliation.test.ts` 26/26：terminal-first、
  terminal operation skip、missing status deferral、legacy（显式/
  隐式）、duplicate/new、retention gap（事件/空页）、watermark
  anchor replay、环境 mismatch/unknown、invalid/foreign/越界结果、
  page/event/total caps、abort（before/mid）、journal failure、空
  progress、multi-operation。
- `control-validation.test.ts` 增加 replay 结果校验表；
  `bridge.test.ts` 覆盖 replay 委托与 status 映射/身份拒绝。
- 全量：core **1974/1974**、execution 154/154、typecheck 4/4。
- 证据：`docs/tasks/evidence/e5-gc2b-reconciliation.json`（commit
  `31ce720`，PID 26020）：afterSequence=1、replay requests=1、
  replayedEvents=2、retained [1,2,3]、watermark 3；duplicate 1 被
  忽略。证据级别为受控 P6 recovery + controlled replay port，
  不是真实 Minecraft E4。

### 审查

- `code-review` Standards/Spec 多轮；`codebase-design` 复审：seam
  （可选 ExecutionPort replay/status）、类型所有权（Core 原生类型，
  不依赖 adapter 层）、recovery 顺序与失败处理 PASS。剩余非阻塞项
  （reconcile helper 提取为独立模块）作为后续重构，不阻塞本批。

### 已知限制

- 未证明真实 Adapter reconnect/新进程产生相同历史；`getOperationStatus`
  与 replay 均由组合层接线，未在真实 Minecraft E4 验证。
- 状态查询失败或环境未知时 replay 仍可能继续（明确记录为 unfenced），
  因为 replay 只写 progress、不结算 effect；终态仍由 P6 terminal
  fence 兜底。
## E5 R3 远程交付核实

- Adapter：`origin/feature/operation-progress` =
  `4c75e029b5c2d19d460fe72f912022e90794fcbe`，包含 GC1-C
  `19723f4`、GC2-A 实现 `6b81960`、字段修订 `0eec89c` 与
  cursor/operationId 上限 `4c75e02`。
- Ludens：`origin/dev/cability-system` 已推送到本次收尾提交
  （契约 `398d359`/`d69f4ad`/`4a044f1`/`fdf49cd`/`d770085`，
  R1-01 `d521756`，文档/证据 `a41be9a` 及其后续 docs 提交）。
- 核对命令：`git ls-remote origin <branch>`；上述 SHA 与
  `git log --oneline` 一致。

## E5-GC2-C / GC2-D 验收结果

- GC2-D：**PASS（controlled）**。bounded drain/incomplete、shutdown
  有界、terminal 不合并、unsubscribe 幂等、旧 reporter 被 fence 已有
  覆盖；新增 cancellation-under-in-flight-write 测试证明 progress
  持久化不再持控制锁（旧实现会超时），并断言 cancel 结果、progress
  恰好落盘一次。证据 `e5-gc2-shutdown-cancellation.json`。
- GC2-C：**PARTIAL（controlled）**。受控 `ActionFakeBot.end` 断线
  PASS（旧 reporter 被 environment fence 拒绝、无静默重连、owner
  拒绝重新 initialize）；**新 OS 进程 PASS**（`cb9e17a`：writer 子进程
  写入 seq1 并退出；独立 recovery 子进程从 file journal 的
  watermark=1 起 replay 追加 seq2/3，startCalls=0；第二次恢复从
  watermark=3 起不重复追加；第三进程读回 [1,2,3]/watermark=3）；
  新 Adapter owner（read path）、新 Runtime、sourceEpoch/
  worldGeneration（GC1-C write fence）、retention gap、unsupported、
  unknown、terminal 均 PASS。**真实 transport 重连**仍 NOT RUN，
  因此不标记 PASS；真实 Minecraft NOT RUN。矩阵与机器可读状态见
  `docs/tasks/evidence/e5-gc2cd-matrix.md` 与
  `e5-gc2-disconnect-reconnect.json`。
- 实现变更：progress 持久化改为纯 CAS 写入，不再持有
  `withControlLock`；ingress 与 replay 各有有界重试
  （`EXECUTION_LIMITS.maxCasRetries`），terminal fence 每次尝试重读；
  recovery 的 `applySnapshot` 同样对 stale 重试。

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
| E5-GC1-A | P6 Bounded Progress Ingress | PASS（controlled，审计 F1-F5 已关闭） | `96789e0` + `15d2142` + `27e2fba` | `docs/tasks/evidence/e5-gc1-ingress.json` |
| E5-GC1-B | P6 Operation Watermark | NOT STARTED | — | `evidence/e5-gc1-watermarks.json` |
| E5-GC1-C | Adapter Environment Fence | NOT STARTED | — | `evidence/e5-gc1-adapter-epoch-fence.json` |
| E5-GC2-A | Adapter Progress Replay | NOT STARTED | — | `evidence/e5-gc2-adapter-replay.json` |
| E5-GC2-B | P6 Replay Reconciliation | NOT STARTED | — | `evidence/e5-gc2-p6-reconciliation.json` |
| E5-GC2-C | Disconnect / Reconnect | NOT STARTED | — | `evidence/e5-gc2-disconnect-reconnect.json` |
| E5-GC2-D | Shutdown / Cancellation | NOT STARTED | — | `evidence/e5-gc2-shutdown-cancellation.json` |
| E6 | Final Review / Closeout | NOT STARTED | — | `evidence/e6-final-review.md` |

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
| 活跃 mailbox 数 | 128 |
| important 队列（per execution） | 32 |
| important 全局 pending | 256 |

`pendingEvents/pendingBytes` 统计排队中的 progress；每个 execution 的
in-flight writer 不计入队列但计入并发 writer 上限。控制 lane（每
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
- 证据：`docs/tasks/evidence/e5-gc1-ingress.json`（commit 96789e0，
  PID 24320，200 events：peak pending 64 / 25,430 bytes，HWM 64 /
  25,430 bytes，accepted 200、persisted 200、coalesced 135、
  dropped 0、failed 0；per-execution cap 64 与 128 KiB 生效）。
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
  latest/firstRetained、truncated、environment identity、nextCursor、
  cursor 失效原因）。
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

| ID | 项目 | 证据 |
|---|---|---|
| E5-GC1-01 | P6 有界 ingress | pending count/bytes |
| E5-GC1-02 | 多 execution 隔离 | 并发测试 |
| E5-GC1-03 | Progress coalescing | sequence 范围 |
| E5-GC1-04 | Terminal 优先级 | 洪峰中 terminal 落盘 |
| E5-GC1-05 | Journal failure | gap/诊断 |
| E5-GC1-06 | P6 Watermark | 截断后去重 |
| E5-GC1-07 | CAS 原子性 | 故障注入/reopen |
| E5-GC1-08 | Adapter Epoch Fence | 旧 epoch 拒绝 |
| E5-GC1-09 | Invocation Token | 旧 reporter 隔离 |
| E5-GC2-01 | Adapter Replay | bounded page |
| E5-GC2-02 | Retention gap | 明确 gap |
| E5-GC2-03 | P6 Reconciliation | watermark 对齐 |
| E5-GC2-04 | Duplicate Replay | 不重复追加 |
| E5-GC2-05 | Sequence Gap | 不伪造 |
| E5-GC2-06 | Environment Mismatch | fail closed |
| E5-GC2-07 | Runtime Restart | 不重放 operation |
| E5-GC2-08 | New Adapter Owner | epoch 隔离 |
| E5-GC2-09 | Shutdown with Backlog | 有界排空 |
| E5-GC2-10 | Cancellation under Flood | 不被阻塞 |
| E5-GC2-11 | Multi-operation Recovery | 独立水位 |
| E5-GC2-12 | Real Minecraft | 真实 SDK/Server |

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

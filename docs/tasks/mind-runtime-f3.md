# MindRuntime F3 --- Lifecycle Hardening 实施记录

| 项目 | 内容 |
|---|---|
| 批次 | F3 --- Lifecycle Hardening |
| 状态 | Complete（F3.1 `7984841`；F3.2 `efa7b55`；F3.3 `875bae1`；F3.4 `e8144b4`；F3.5 `d4d77a3`；F3.6 `299cc3e`；F3.7 `a873b9f`；docs final commit） |
| 分支 | `dev/mind-runtime` |
| 基线 | `5bb4e80`（F2 closed） |
| 日期 | 2026-11-16 |
| 计划文档 | `ops/mind-runtime/ludens-mindruntime-f3-lifecycle-hardening-zh.md`（工作稿，`ops/` 被 git 忽略） |
| 范围 | F2 `MindRuntimeInst` 的跨模块生命周期、恢复、所有权与关闭可靠性 |

## 1. 问题与根因

F2 已把 P0--P8 组合为单一 `MindRuntimeInst`，但 F2 记录了跨模块生命周期
限制：

- WakeupDeliveryStore 只有 per-Session in-memory 记录，重启后无法对账。
- P5 在 wakeup-started Run 期间持有 per-Session lock，Interrupt 可能等待
  Run 结束。
- 两个 Runtime 可同时恢复/操作同一 Session，没有所有权与 fencing。
- Shutdown 没有硬期限、结构化清理报告和可重试路径。
- Session、Execution、Notice、Subagent、Reasoning Pending 的恢复顺序、
  权威来源和部分恢复语义没有统一表达。

根因是**组合层的生命周期事实没有持久化、没有明确所有权，也没有结构化的
恢复/关闭证据**，不是 P0--P8 模块内部契约缺失。

## 2. 部署模式

- **Mode A**：单进程、单 Runtime、单 Session。默认支持。
- **Mode B**：单进程、多 Runtime。需调用方共享 `SessionLeaseStore` 与
  WakeupDeliveryStore；F3.3 的 lease 负责同一 Session 单 owner。
- **Mode C**：多进程/多主机。F3 未提供跨进程锁、跨进程 CAS 或
  storage-level fencing；相关项记为 Accepted Limitation。

## 3. 批次与提交

| 批次 | 范围 | 状态 |
|---|---|---|
| F3.1 | Persistent Wakeup Delivery | Complete (`7984841`) |
| F3.2 | Interrupt & Run Concurrency | Complete (`efa7b55`) |
| F3.3 | Session Ownership & Lease | Complete (`875bae1`) |
| F3.4 | Shutdown & Cleanup Report | Complete (`e8144b4`) |
| F3.5 | Cross-module Recovery Reconciliation | Complete (`d4d77a3`) |
| F3.6 | Lifecycle Verification & Closure | Complete (`299cc3e`; docs in final commit) |
| F3.7 | R1/R2 Race Hardening | Complete (`a873b9f`) |

## 4. 实施记录

### 4.1 F3.1 Persistent Wakeup Delivery

- `WakeupDeliveryRecord` 分阶段：`received`、`observation_persisted`、
  `turn_created`、`run_accepted`、`delivered`、`failed`；记录
  `eventId`/`sourceId`/`attempts`/`failureKind`/`nextAttemptAt`/`lastError`。
- `WakeupDeliveryStore` 扩展 `list`/`clearSession`；提供 in-memory 与
  file（临时文件 + rename）实现，损坏记录按错误处理。
- Runtime `events.wakeupDelivery` 可注入借用 Store；默认 owned in-memory。
  Store key 用 Session 长度前缀命名空间，避免跨 Session 碰撞。
- 阶段在副作用前持久化；`onAccepted` 在 P1 createRun 后、Run 执行前调用。
- 重复投递按 `sessionId + deliveryKey` 去重；`eventId`/`sourceId` 不一致
  明确拒绝，不覆盖原记录。
- `turn_created` 用 `findRunByTurn` 复用已有 Run；`run_accepted`/`delivered`
  用 `getRun`/`getTurn` 校验；`observation_persisted` 用
  `findTurnByEvent` 复用崩溃前 Turn；permanent failure 不自动重试。
- `restoreSession.wakeupRecovery` 报告 checked/delivered/pending/failed/
  updated/issues；缺失 Run/Turn、run_accepted 缺 runId、无法列举 Store
  为 blocking。

### 4.2 F3.2 Interrupt & Run Concurrency

- wakeup 接纳与 Run 执行分离：`wakeupStartTurn` 在 `onRunAccepted` 后返回，
  Run 后台继续；P5 per-Session lock 不再被整段 Run 占用。
- `activeRun` 在 acceptance 前安装；Interrupt 能解析取消句柄。
- Run 接纳后的失败由 `startRun` 持久化并通过 `events.onError`
  （`kind:"wakeup_run"`）报告；无 unhandled rejection。
- `interrupt` 对已终止目标 Run 幂等；只 abort 当前匹配 Run；其他非终止
  Run 拒绝。
- `EventManager.process` 增加可选 `contextFactory`，在取得 Session lock
  后解析最新 `activeRunId`；Runtime 与 Notice Bridge 传入 factory。
- 测试覆盖 wakeup Run 期间 Interrupt、deferred 普通事件、迟到 model 结果
  隔离、替换 Run 顺序、并发重复 Interrupt。

### 4.3 F3.3 Session Ownership & Lease

- 新增 `packages/core/src/session/lease.ts`：`SessionLease`、
  `SessionLeaseStore`（acquire/renew/release/inspect）与 in-memory 实现。
  按 Session 串行化、atomic acquire、单调 fencing token、TTL/renew、
  owner 校验的幂等 release。
- `MindRuntimeInstOptions.lease`：借用/owned store、ttlMs、ownerId。
  ownerId 必须每个 live Runtime 唯一；每次 acquire 轮换 token。
- Runtime create/restore 前 acquire，close/shutdown/外部关闭 release；
  suspend 保留。
- 所有 SessionManager 写方法经 lease fence：owner + token + expiry；
  近过期自动 renew；lease 丢失/过期 fail closed（`lease_lost`），store
  故障 fail closed（`storage_unavailable`）。
- 后台 TTL/3 续租；失败 abort 当前 Run；retain 路径递增 generation 并停止
  续租，使 in-flight renew 不会复活，卡死进程最终 TTL 释放所有权。
- 测试覆盖独占、过期接管、旧 Runtime 写入被拒、renew 成功/失败/接管、
  store 故障、release 幂等/越权/失败、并发 acquire、不同 Session 并行。

### 4.4 F3.4 Shutdown & Cleanup Report

- `shutdown(options?)` 返回 `CleanupReport`：status、起止时间、deadline、
  completed/failed/pending、activeRuns、activeExecutions、pendingNotices、
  retryable。
- 默认 30s deadline；支持 `deadlineAt`/`timeoutMs`/`runPolicy`（默认
  abort）；参数在返回缓存/在途报告前校验。
- 阶段：admission → ingress stop → Run drain/abort → delivery drain（迟到
  wakeup Run 再检查，最多 3 轮）→ execution/notice 状态收集 →
  composition 清理 → reasoning/event state → EventManager/Hooks → lease。
- 所有 cleanup 步骤 deadline-bounded；超时进入 pending，不伪造终态。
- 单项失败不跳过其他独立资源；已完成项重试时跳过；失败/pending 可重试；
  完全成功后重复 shutdown 返回同一报告。
- 组合清理失败/pending 或任何非-lease 失败时保留 composition 与 lease，
  停止续租；lease-only 失败仍重试 release。
- Report 中同一步骤只出现在 completed/failed/pending 之一。
- Caller-owned storage/model/hooks/metrics/ports 不关闭；外部 Execution 不
  取消，只在 activeExecutions 报告；Session/Checkpoint/Journal/Artifact
  不删除；Close Guard 不被绕过。
- 测试覆盖完整报告、并发 shutdown、deadline pending、hung adapter、cleanup
  失败重试、lease release 失败重试、caller-owned 保留、options 校验、
  open external execution 不 probe/cancel。

### 4.5 F3.5 Cross-module Recovery Reconciliation

- `MindRuntimeRestoreResult.recovery` 增加有序阶段：lease、session、
  adapter、execution、subagent、wakeup、notice、reasoning。每阶段有
  `source`（权威所有者）、status（completed/partial/blocked/skipped）、
  issues。
- `ready` 仅当所有阶段 completed/skipped 时为 true；partial/blocked 均为
  false。completed 可带 advisory issues。
- Session 阶段按 P1 repair code 分类：`orphan_run` blocked；
  execution-ref/context 损坏 partial；已修复项 completed + advisory。
- execution/subagent 阶段考虑 issues/unknown/pendingRefSync/
  pendingDelivery；无 runtime 的 open ref blocked。
- wakeup 阶段 blocking/pending/failed 分别 blocked/partial。
- Notice 阶段：任何未 settled delivery（含 non-retryable pending）为
  partial；有 retryAt 记录有界重试，否则明确未调度自动重试。
- `delivered` 记录校验 Run 终态；Run 未终止时 `run_still_active` +
  pending，不重复启动。
- Reasoning Pending 明确为 advisory，默认 in-memory 不跨进程恢复；
  Subagent owned in-memory artifact/journal 明确仅单进程恢复；执行期授权
  不在 restore 中扩大。

## 5. F3.6 验证

### 5.1 场景矩阵

| 场景 | 覆盖 |
|---|---|
| Wakeup 重复投递 | `test/runtime/delivery-recovery.test.ts`、`event.test.ts` |
| Wakeup 崩溃恢复 | `delivery-recovery.test.ts`（received/observation_persisted/turn_created/run_accepted/delivered 窗口；received 与 observation_persisted 均有重投递测试） |
| Wakeup / Interrupt 竞争 | `test/runtime/event.test.ts` |
| 双 Runtime 竞争 | `test/runtime/lease.test.ts` |
| Lease 过期 | `test/runtime/lease.test.ts` |
| Shutdown 超时 | `test/runtime/shutdown.test.ts` |
| 清理部分失败 | `shutdown.test.ts`、`adapter.test.ts` |
| Notice 重试/耗尽 | `test/runtime/execution.test.ts` |
| Subagent 恢复不重复启动/权限不扩大 | `test/subagents/restart.test.ts`（rebuilt runner calls 为空；rebuilt `resolveWork` 调用为 0，证明未申请新 grant/work spec）、`test/runtime/execution.test.ts`（prepared recovery） |
| Restore 部分失败 | `recovery.test.ts`、`event.test.ts`、`execution.test.ts` |
| Session Close 竞争 | `test/runtime/run.test.ts`（close 与 Run 竞争）与 `event.test.ts` lifecycle/ingress 用例 |
| 多次 Shutdown | `shutdown.test.ts` |
| 全链路 | `test/runtime/lifecycle.test.ts`（wakeup → shutdown → lease handoff → restore → duplicate delivery → close） |

### 5.2 检查结果

- TypeScript `tsc --noEmit`：通过。
- 全量测试：1420 pass / 0 fail。
- 覆盖率（一次记录的全量运行）：`runtime.ts` 96.74 / 94.48 / 93.19；
  `lease.ts` 100.00 / 100.00 / 95.24；全仓 99.16 / 97.72 / 98.45
  （line / branch / function）。异步路径使重复运行的 runtime branch /
  all-files 数字有约 0.2--0.3 个百分点波动（runtime branch 94.48--94.71，
  all-files line 99.13--99.16 / branch 97.72--97.75）；记录值取本次运行，
  不作为精确不变值。
- `runtime.ts` 分支低于 95% 的剩余项为防御路径：restore 早期失败清理、
  stale interrupt 目标、wakeup reconciliation 外层异常、session repair
  部分分类等；已记录，不通过删除测试或计数提升覆盖率。
- `lease.ts` 的 function 缺口是锁尾 promise 的 no-op rejection handler。

## 6. Review 记录

每个批次独立执行 `mattpocock/skills / code-review` 的 Standards 与 Spec
两轴审核；F3.1 另执行 `codebase-design` 评估公共契约。返修记录：

| 批次 | 轮次 | Findings | 结果 |
|---|---|---|---|
| F3.1 | 4 | observation_persisted、identity reuse、turn_created Run fact、run 终态校验、failureKind、测试与文档清理 | PASS |
| F3.2 | 3 | stale activeRunId、迟到结果测试、等待边界、契约 JSDoc、deadline 无关 | PASS |
| F3.3 | 3 | lease 覆盖、renew/release 竞态、ownerId 唯一性、单 Session 不变量、测试确定性 | PASS |
| F3.4 | 4 | 所有 cleanup step deadline、stop/dispose 步骤名、report 互斥、lease 续租停止、in-flight renew、timer clamp | PASS |
| F3.5 | 4 | partial/blocked ready、notice pending、session repair 分类、authority source、delivered active Run、non-retryable notice 回归测试 | PASS |
| F3.6 | 2 | 全链路验证与文档；补 subagent grant/workSpec 不扩展断言、received 重投递测试、lease handoff token/owner 断言；修正 review/coverage/场景归属文档 | PASS |
| F3.7 | 2 | R1：lease check/write 竞态；`withFence` 将所有权检查与写入串行化。R2：Shutdown 超时重试复用 in-flight cleanup promise；补 runtime-level cleanup、store 错误契约与确定性 gate | PASS |

## 7. 已接受限制

| 限制 | 适用模式 | 处理 |
|---|---|---|
| EventManager Queue 为 in-memory | Mode A/B | Observation 前崩溃依赖 Source 重投；无 Turn 时重投只创建一个 Turn |
| 无自动 replay driver | Mode A/B | received/observation_persisted 保持 pending，需 Source 重投或运维触发 |
| 无跨进程 CAS / storage-level fencing | Mode C | 默认 file Store 只保证单进程；Mode C 需要原子共享 Store + Storage fencing |
| 跨主机无 Session Lease | Mode C | TTL + fencing；Mode C 不在 F3 支持范围 |
| Reasoning Pending 默认 in-memory | Mode A/B | advisory；需要持久化时注入 Store |
| Subagent Artifact/Journal 默认 in-memory | Mode A/B | 仅单进程恢复；需要跨进程时注入持久化 Store/Journal |
| Interrupt 仍经过 P5 event lock | Mode A/B | Run 执行不持锁；普通处理有界 |
| Shutdown 不取消外部 Execution | Mode A/B | activeExecutions 报告；取消仍由 Agent/P6/Adapter 拥有 |
| 卡住的 Adapter/Ingress cleanup 后台继续 | Mode A/B | pending + TTL 释放所有权；下一次 shutdown 重试 |
| Delivered 记录遇未终止 Run | Mode A/B | `run_still_active` pending；不重复启动 |

## 8. F4--F6 交接

F3 完成后可依赖的稳定接口：

- `MindRuntimeInst`：create/restore/run/publishEvent/
  deliverPendingNotices/getSessionStatus/suspendSession/closeSession/
  shutdown(options)。
- `MindRuntimeRestoreResult.recovery` 的阶段与 ready 语义。
- `CleanupReport`、`ShutdownOptions`。
- `SessionLeaseStore` / `SessionLease`。
- `WakeupDeliveryStore` 分阶段记录、`createWakeupDeliveryKey`。
- 只读 SessionManager 事实方法（getTurn/getRun/findRunByTurn/
  findTurnByEvent）。

后续阶段不得继续扩展生命周期层；Skill、Context Intelligence 与 Cognitive
Orchestration 应建立在这些接口之上，并继续遵守 SessionManager、
EventManager、ExecutionRuntime 的权威边界与 Agent 自主权。

## 9. F3.7 R1/R2 Race Hardening

冻结前审计发现两个生命周期竞态，作为 F3 收尾批次修复。范围仅限 lease 写入
边界与 Shutdown 在途清理复用，不扩展到 F4--F6。

### 9.1 R1：Lease 检查与写入边界

问题：Runtime 的写包装是 `assertLeaseWritable(); rawSessions.method()`。
检查通过后、SessionStorage 事务提交前，Lease 可能过期并被新 owner 接管；
旧实例的在途写入仍可提交。该窗口在 Mode B（同进程、多 Runtime、共享异步
Storage）即可出现。

修复：

- `SessionLeaseStore` 增加 `withFence(input, task)`：在同一个 per-Session
  所有权锁内验证 owner + fencing token + expiry，必要时续租，然后执行写入。
  acquire / renew / release / inspect 与该锁串行，接管不能插入检查与提交
  之间。
- Runtime 所有有副作用的 SessionManager 写方法改为
  `withLeaseWrite(sessionId, task)` → `leaseStore.withFence(...)`；create/
  restore/suspend/close/appendMessages/saveActiveContext/saveCheckpoint/
  createTurn/updateTurnStatus/createRun/setReasoningMode/updateRunStatus/
  incrementRunCounters/recordExecutionRef/closeUnresolvedToolCalls 全部覆盖。
- 所有权失败抛 `SessionLeaseError`（lease_lost/lease_expired），Runtime
  映射为 `MindRuntimeError("lease_lost")` 并中止当前 Run；Store 自身故障
  必须抛 `SessionLeaseError("lease_store_unavailable")`，Runtime 映射为
  `storage_unavailable`。任务（SessionManager 写入）的错误原样传播，保留
  SessionError 分类。
- Mode B 的接管会等待旧实例的在途写入完成后再取得更高 token；旧实例随后
  的写入被 fence 拒绝。Mode C 仍需提供带原子 `withFence` 的共享 Store，
  不在 F3 支持范围。
- 已接受限制：写入若永久挂起，fence 会一直持有所有权锁，接管必须等待；
  TTL 不能取消进行中的 Storage 事务。这是“旧写入不能在接管后提交”的
  代价；挂起写入应视为 stuck runtime，由进程级运维处理。
- 测试：
  - `test/session/lease.test.ts`：`withFence` 序列化 takeover；过期 fence
    拒绝；无效 fence 输入。
  - `test/runtime/lease.test.ts`：gated Storage 下，A 的写入通过 fence 后
    暂停；Lease 过期；B 的 restore 等待 A 的写入完成才接管；A 后续 run
    返回 `lease_lost`。

### 9.2 R2：Shutdown 超时重试复用 in-flight 清理

问题：cleanup step 的 `wait` 超时后底层 Promise 继续运行；下一次 shutdown
会再次调用同一资源清理。Adapter 的 `deactivate` 已把 `active` 置空但
`adapter.shutdown()` 仍未结束，第二次 shutdown 会再次调用
`adapter.shutdown()`，甚至第二次报告完成而第一次仍在运行。

修复：

- SessionComposition 与 Runtime 的 cleanup step 都维护跨 attempt 状态：
  - 已完成（settled）：后续 attempt 不再启动；
  - 运行中（in-flight）：后续 attempt 复用同一个 Promise；
  - 明确失败（Promise reject）：不缓存，允许下一次 shutdown 显式重试。
- `stopIngressSteps`/`cleanupResources` 通过 `startCleanupStep`；Runtime 的
  `events.dispose`、Hooks、session state、lease release 等通过
  `startShutdownStep`。超时只影响本次等待，不把底层操作标记为失败。
- Execution/Notice 状态收集是只读操作，超时后可由下一次 attempt 重新读取；
  它们不属于资源清理。
- `wait` 仍负责本次 deadline；复用 in-flight Promise 时应用新的 deadline。
- 测试：`test/runtime/shutdown.test.ts` 的 "a shutdown retry waits for
  in-flight adapter cleanup"：Adapter 第一次 shutdown 被 gate 挂起；第一次
  Shutdown timed_out；第二次 Shutdown 复用同一 Promise，adapter 调用次数
  仍为 1；释放 gate 后清理完成，报告 completed。原有“明确失败后允许重试”
  测试继续通过。

### 9.3 验证

- TypeScript `tsc --noEmit`：通过。
- 全量测试：1424 pass / 0 fail。
- 覆盖率（记录运行）：`lease.ts` 100.00 / 100.00 / 100.00；
  `runtime.ts` 96.77 / 94.54 / 93.23；全仓 99.17 / 97.73 / 98.46
  （异步路径仍有小幅波动）。
- Review：Standards/Spec 两轴；结果见任务记录。

## 10. 验证命令

```bash
cd packages/core
npx tsc --noEmit
node --test --experimental-test-coverage "test/**/*.test.ts"
```

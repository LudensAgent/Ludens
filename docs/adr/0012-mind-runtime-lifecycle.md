# ADR 0012 — Mind Runtime Lifecycle Hardening

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-16 |
| 批次 | F3 |
| 设计基线 | `ops/mind-runtime/ludens-mindruntime-f3-lifecycle-hardening-zh.md` |
| 相关 ADR | `docs/adr/0011-mind-runtime-composition.md` |

## Context

F2 的 `MindRuntimeInst` 已统一组合 P0--P8，但生命周期仍依赖 in-memory
状态与单一 Runtime 假设：wakeup 交付无法重启对账；wakeup-started Run
长时间持有 P5 per-Session lock；两个 Runtime 可同时操作同一 Session；
shutdown 没有期限、结构化报告和重试；Session/Execution/Notice/Subagent
的恢复顺序与部分恢复语义没有统一表达。

F3 需要在不重写 P0--P8、不增加游戏专用逻辑、不把生命周期管理变成策略
管理的前提下，使 Runtime 在中断、崩溃、重启、重复事件、并发访问和资源
清理失败时仍能保持事实一致、证据可追溯和恢复可预测。

## Decision

1. **分阶段 Wakeup Delivery，而不是持久化 Event Queue**
   - `WakeupDeliveryRecord` 持久化 `received`、`observation_persisted`、
     `turn_created`、`run_accepted`、`delivered`、`failed` 阶段，以及
     event/source identity、attempts、failureKind、nextAttemptAt。
   - Stage 在副作用前写入；`run_accepted` 在 P1 createRun 后、Run 执行前
     写入；`delivered` 只表示交付完成，不表示 Run 完成。
   - Store 由组合层注入或 runtime-owned；key 使用 Session 长度前缀隔离。
   - 恢复只校验/复用权威 Turn/Run，不重新启动已接纳 Run；无法确定的状态
     保持 pending/unknown，不猜测成功或失败。

2. **Wakeup 接纳与 Run 执行分离**
   - `wakeupStartTurn` 等待 `onRunAccepted` 后返回，Run 在后台继续；
     P5 per-Session lock 不再覆盖整段 Run。
   - `activeRun` 在 acceptance 前安装；Interrupt 幂等、只 abort 当前匹配
     Run，并等待安全结束；下一个 Run 仍由 L7/policy 决定。
   - `EventManager.process` 可在取得 Session lock 后通过 `contextFactory`
     解析最新 `activeRunId`，避免 stale 目标。

3. **Session Lease + 写边界 fencing**
   - 新增 `SessionLeaseStore`：atomic acquire、单调 fencing token、TTL、
     renew、owner/token 校验的幂等 release。
   - Runtime 在 create/restore 前 acquire，在 close/shutdown/外部关闭时
     release；suspend 保留。
   - 所有 SessionManager 写方法经 lease fence 校验 owner + token +
     expiry；近过期自动 renew；丢失/过期 fail closed（`lease_lost`），
     store 故障 fail closed（`storage_unavailable`）。
   - 默认 in-memory Store 支持 Mode A；Mode B 需共享 Store；Mode C 需要
     原子共享 Store 与 storage-level fencing，F3 不提供。

4. **有期限、结构化、可重试的 Shutdown**
   - `shutdown(options?)` 返回 `CleanupReport`，包含 status、deadline、
     completed/failed/pending、activeRuns/Executions、pendingNotices、
     retryable。
   - 每个 cleanup 步骤独立、deadline-bounded；超时进入 pending，不伪造
     Run/Execution 终态。
   - 已完成项跳过；失败/pending 可重试；完全成功后重复 shutdown 幂等。
   - 组合清理失败/pending 或任何非-lease 失败时保留 composition 与
     lease，并停止续租，使卡死进程最终通过 TTL 释放所有权。
   - Caller-owned 资源不关闭；外部 Execution 不取消；Session/Journal/
     Artifact 不删除；Close Guard 不被绕过。

5. **有序 Recovery Report 与诚实 readiness**
   - restore 返回 `recovery.stages`：lease、session、adapter、execution、
     subagent、wakeup、notice、reasoning；每阶段有权威 `source`、status
     （completed/partial/blocked/skipped）与 issues。
   - 只有全部 completed/skipped 时 `ready:true`；partial（未解决/未知
     权威事实）与 blocked 均为 false。
   - Session 结构性 repair 分类；execution/subagent 考虑 issues、unknown、
     pendingRefSync、pendingDelivery；notice 的 non-retryable pending 也
     标记 partial。
   - `delivered` 记录遇未终止 Run 记为 `run_still_active` pending，不重复
     启动。

6. **持久化边界决策**
   - Reasoning Pending 是 advisory，默认 in-memory 不跨进程恢复；需要
     保留时注入持久化 Store，不把 advisory 变成硬性 Runtime 约束。
   - Subagent Artifact/Journal 默认 in-memory，仅支持单进程恢复；需要
     跨进程时注入持久化 Store/Journal；恢复不扩大执行期授权。

## Alternatives considered

- **持久化 Event Queue / 自动 replay driver**：需要把 P5 queue、事件
  payload 和去重语义整体持久化；F3 只持久化 delivery 事实，Observation
  前崩溃依赖 Source 重投。保留为后续运维能力。
- **保留阻塞式 wakeup，另建 Interrupt 快速通道**：会形成两条 Run 入口，
  且仍需处理 lock 与 Run completion 的竞争；选择释放 Run 期间的 P5 lock。
- **在 SessionStorage 内实现 lease/CAS，或给每次写入加 fencing token**：
  现有 Storage 没有跨 Session CAS；F3 在 SessionManager 写边界 fence，
  Mode C 的 storage-level fencing 明确保留为限制。
- **Shutdown 直接抛首错**：调用方无法知道哪些资源已释放、哪些仍活动；
  选择结构化报告 + 重试。
- **新增 RecoveryManager**：会复制 SessionManager/P6/P5 的权威状态；
  选择由 `MindRuntimeInst` 协调既有权威所有者并输出阶段报告。
- **持久化 Reasoning Pending**：会把 advisory 建议提升为恢复约束；F3
  明确保持 advisory。

## Consequences

- 公共 API 增加：`events.wakeupDelivery`、`lease` 选项、
  `MindRuntimeRestoreResult.recovery`、`CleanupReport`/`ShutdownOptions`、
  `SessionLeaseStore`、`createWakeupDeliveryKey`、SessionManager 只读事实
  方法、`WakeupAcceptance`。
- Mode A 是默认支持模式；默认 in-memory delivery store 在 Observation 前
  崩溃时仍依赖 Source 重投，且没有自动 replay driver。Mode B 需调用方共享
  Store/Lease；Mode C 的多进程 fencing、跨进程 CAS 与自动 replay 不在 F3
  支持范围。
- 卡住的 Adapter/Ingress cleanup 可能继续在后台运行；报告 pending 并停止
  续租，由 TTL 释放所有权。
- 生命周期层到此稳定；F4--F6 应建立在这些接口上，不再扩展生命周期层。

## Validation

- 全量测试：1420 pass / 0 fail；`tsc --noEmit` 通过。
- 覆盖率（一次记录的全量运行）：`runtime.ts` 96.74 / 94.48 / 93.19；
  `lease.ts` 100.00 / 100.00 / 95.24；全仓 99.16 / 97.72 / 98.45。
  异步路径使重复运行的 branch 数字有约 0.2--0.3 个百分点波动，记录值
  不作为精确不变值。
- F3.1--F3.6 的 Standards/Spec code review 均已通过（F3.6 tests
  `299cc3e`；docs final commit）。F3.1 另行执行 codebase-design 评估公共
  契约。
- 关键测试：
  - `test/runtime/delivery-recovery.test.ts`
  - `test/runtime/event.test.ts`
  - `test/runtime/lease.test.ts`、`test/session/lease.test.ts`
  - `test/runtime/shutdown.test.ts`
  - `test/runtime/recovery.test.ts`
  - `test/runtime/lifecycle.test.ts`

## Addendum — R1/R2 race hardening (2026-11-16)

冻结前审计补充两个决定：

1. **Lease fence 覆盖写入边界。** `SessionLeaseStore.withFence(input, task)`
   在同一个 per-Session 所有权锁内验证 owner/token/expiry 并执行 Session
   写入。所有 Runtime 的 SessionManager 写方法都通过它；接管无法插入
   “检查通过”与“写入提交”之间。Mode B 因此获得可证明的单进程写入隔离；
   Mode C 仍要求共享 Store 提供原子的 `withFence`，不在 F3 支持范围。
   永久挂起的写入会一直持有 fence 锁，接管必须等待；TTL 不能取消进行中的
   Storage 事务，挂起写入按 stuck runtime 运维处理。
2. **Cleanup step 有跨 attempt 状态。** SessionComposition 与 Runtime 的
   清理步骤跟踪 settled / in-flight：settled 不再执行，in-flight 在超时后
   的 shutdown 重试中复用同一 Promise。失败是隐式的——reject 的步骤不进入
   settled，下一次 attempt 才会启动新尝试。超时不再被当作底层清理失败，
   也不会重复调用 Adapter shutdown。

验证（F3.7 `a873b9f`）：`test/session/lease.test.ts`（fence 序列化/
过期/输入）、`test/runtime/lease.test.ts`（in-flight write 与 takeover）、
`test/runtime/shutdown.test.ts`（in-flight adapter cleanup 复用）；
全量 1424 pass；`lease.ts` 覆盖率 100/100/100。

## References

- `docs/tasks/mind-runtime-f3.md`
- `docs/adr/0011-mind-runtime-composition.md`
- `AGENTS.md`（Agent autonomy、evidence、game-agnostic design）

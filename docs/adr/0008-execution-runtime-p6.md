# ADR 0008 — P6 Execution Runtime

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-15 |
| 批次 | P6 |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p6-execution-runtime-final-implementation-zh.md` |

## Context

长任务必须在决策 Run 结束后继续执行，同时保持 Agent 自主边界：系统提供
执行事实、控制能力、约束与反馈，不替 Agent 选择目标、方法或资源投入。
P1 Session、P2 Agent Loop、P5 Event Manager 已就绪；P6 不得把执行生命周期
塞回 Run，也不得引入游戏专用逻辑。

## Decision

1. **Run 交接**：一批 Tool Result 中存在已接纳的长任务时，P2 以
   `completed + external_handoff` 结束本 Run，不使用 `waiting_external`
   或 `ExecutionRunFinalizer`；旧 Run 的终态不因外部结果被重写。
2. **Ref 所有权**：`RegisteredTool.externalExecutionOwner`（缺省
   legacy）来自本次请求固定的注册快照；`p6` 工具由 Execution Runtime
   独占写 ExecutionRef。执行 capability 使用注册工具名，与 P1 冷恢复
   一致。
3. **启动身份**：调用方预分配 ExecutionId；Journal 以
   origin/idempotencyKey/fingerprint 去重，resourceKey 在启动前原子
   预留。`unknown` 是非终态；不确定启动保留 ID，不自动重试或补偿取消。
4. **执行状态**：Port 的 accepted/terminal/unknown 事实经统一
   `applySnapshot` 归并，revision 排序、终态不可回退、同 revision 冲突
   记录诊断而不静默覆盖。
5. **通知交付**：终态快照与 `pending_observation` notice 在同一次
   Journal CAS 写入；notice ID 稳定派生。`ExecutionNoticeSink` 经
   receipt barrier 后才进入 P5；确定性 Observation ID 支持 append-once；
   Wakeup 使用稳定 deliveryKey。交付阶段持久化 attempts/nextAttemptAt/
   lastError。
6. **控制边界**：`getStatus`/`list`/`cancel` 校验 Session 与 binding；
   `getStatus` 对非 prepared、未 shutdown 且未闭环的执行先查询 Port 并按
   revision 走统一归并；已确认终态、rejected 和 prepared 记录直接从
   Journal 返回。临时查询或归并失败保留最后确认事实并记录诊断，不把
   已确认终态降级为 unknown。cancel 先持久化 intent、按 requestId
   去重、锁外调用 Port；失败不改变执行状态或释放资源。shutdown 停止新
   接纳但不删除 Journal/Refs。
7. **恢复**：`recover` 只按 ExecutionId 查询 Port 对账，绝不重跑；覆盖
   prepared/dispatching/uncertain/非终态 accepted、refSync pending 和
   pending notice；P1 legacy open refs 按原 ID 查询并报告，但因缺少
   合法 legacy 身份而不创建伪造的 Journal 记录。
8. **组合适配器**：`receipt-barrier`、`notice-bridge`、`close-guard`、
   `tool-handler` 作为 P6 公共 seam 导出；它们只执行被委托的窄操作，
   不选择目标或策略。

## Alternatives

- 保留 `waiting_external` + Finalizer：会把执行生命周期绑回 Run，且旧
  Run 结果可能被外部结果改写；拒绝。
- 全局关闭 P2 的 Ref 写入：会破坏未迁移工具；改为受信任的 per-tool
  声明。
- 以“publish 未抛错”作为送达：P5 入队不等于 Observation/唤醒完成；
  拒绝。
- 自动取消已接纳执行（Run 取消/Session 关闭）：越过 Agent 授权；拒绝。
- 恢复时重新 start：可能重复副作用；拒绝。

## Consequences

- 优点：长任务与决策 Run 解耦；执行事实可查询、可恢复、可审计；Agent
  仍掌握目标与策略。
- 限制：
  - 默认 Journal 为内存；文件 Journal 为单进程本地后端，不承诺跨进程
    exactly-once。
  - 参考 WakeupDeliveryStore 由组合层提供；未接线时重试可能重复 Turn。
  - receipt barrier 当前读取 Session transcript 定位原工具批次，尚无
    P1 窄索引；长会话下需要后续优化。
  - legacy Ref 扫描需要显式 sessionId；只按原 ID 查询并报告，不创建
    缺少合法身份的 Journal 记录。
  - 无 sessionId 的 recover 是组合/运维级全量扫描；Agent 面向的
    get/list/cancel 始终按 Session 与 binding 隔离。
  - `pendingDelivery` 只作为恢复报告的待处理计数，实际 Observation/
    Wakeup 交付由组合层的 notice bridge 驱动；P6 core 不直接调用 P5。
  - Close Guard 同时阻止未交付 notice 与 `refSync: pending`；组合层
    必须在每个 close/suspend 路径调用它；强制关闭必须记录未解决项并
    保留 Journal。
  - 快速终态已在原 Tool Result 中报告时，notice 标记 settled 而不重复
    Observation/Wakeup；running/unknown/uncertain 之后的终态仍交付。
  - 提供文件后端 `WakeupDeliveryStore`；生产组合层必须接线，否则
    Wakeup 重试仍可能创建重复 Turn。
  - prepared 记录不会自动改写，每次恢复都会再次报告“需重新授权”。
  - 本批不含真实游戏 Adapter、Worker/分布式执行器或 UI 控制工具。

## Validation

- P6-T1 至 P6-T7 分别实现、测试、双轴 review 后提交。
- 全仓 869 项测试通过；runtime 100% line/function、96.19% branch，
  notice-bridge 100/97.35/100，close-guard 与 tool-handler 100/100/100，
  file wakeup store 98.45/96.67/100（仅 rm 清理失败防御分支未覆盖）。
- 集成测试使用真实 P1/P2/P3/P4/P5、Fake Provider 与 Fake Port，验证
  交接、通知交付、正常上下文/模式路径启动的新 Run，以及文件 Journal
  重建后的恢复与未交付 notice 保留。
- 负向测试验证：跨 Session/binding 控制被拒绝；取消失败不伪造终态；
  恢复不重启执行；关闭后无新提交入口；系统不选择目标或策略。

## F1 Update (2026-11-15)

- `getStatus` queries the Port only for non-prepared, non-shutdown, non-closed
  executions; confirmed terminal, rejected and prepared records are served from
  the Journal.
- A failed/unknown status query writes `knowledge: "unknown"` and its
  diagnostic only when the Journal version captured at query start is
  unchanged. If any newer fact (snapshot, notification or ref-sync bookkeeping)
  landed while the query was in flight, the newer fact is preserved and the
  older diagnostic is not written. A confirmed terminal state is never
  downgraded.
- Local cancellation before dispatch records a cancelled snapshot; a replay of
  that rejected logical request reports `cancelled`, while ordinary Port
  rejection still reports `port_rejected`.
- F1 closure full-suite coverage: `runtime.ts` 99.95% line / 96.64% branch /
  100% functions. The only uncovered line is the pre-existing port-event
  retry-exhaust fallback in `handlePortEvent`. Details:
  `docs/tasks/mind-runtime-finalization.md`.

## P1 Update (2026-11-21)

短动作的交接改为有界同步等待，证据语义不变。

- `skill__execute` 在 P6 接纳之后、由 Session 的 `driver.shortActionWaitMs`
  （默认 1500 ms，0 关闭）限定一个只读等待窗口。窗口内读取到的终态作为本次
  Tool Result 返回；窗口外仍按原有 handoff：Tool Result 报 running，Run 结束。
- 窗口内终态不跳过 P6：Journal 仍记录该次执行与终态；Notice Bridge 通过
  receipt barrier 看到终态已在 Tool Result 中报告，将 notice 标记 settled，
  不重复 Observation/Wakeup。窗口外终态仍经正常 Notice 交付并唤起一次 Run。
- 等待只轮询 `getStatus`，不取消、不重试、不选择下一步。`unknown` 不是终态，
  继续等待到窗口结束。Tool Call 的取消与超时语义与 P1 之前一致：取消信号仍经
  P6 start 转发给 L4，正在执行的 Adapter operation 按既有规则停止或保持
  unknown；窗口只影响本次 Tool Result 的时机。handler 在窗口内被取消时返回
  接纳快照，但 dispatcher 的取消/超时结果优先。窗口必须小于工具超时；本仓库
  默认 30 s 超时，profile 上限为 20 s。
- 结果仍区分请求被接受、执行开始、执行完成、世界变化被观察与目标达成；
  Tool Result 中的 `executionStatus` 是 P6 观察到的终态，不是目标完成声明。

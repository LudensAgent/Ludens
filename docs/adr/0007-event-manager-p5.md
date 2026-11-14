# ADR 0007: Event Manager P5

- Status: Accepted
- Date: 2026-11-15

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号。

- P0: 基础协议与 Provider（已完成）。
- P1: Session Manager（已完成）。
- P2: Tool System 与 Agent Loop（已完成）。
- P3: Context Engine（已完成）。
- P4: Reasoning Mode Manager（已完成）。
- P5: Event Manager 与 Adapter Event Contract；本 ADR 覆盖 P5。
- P6: Execution Integration。
- P7: External Cognitive Resources。
- P8: Advanced Optimization。

## Context

真实世界的重要变化需要进入同一个 Mind Session，但不能让 Adapter 直接
调用 LLM、选择目标或强制唤醒。P4 只输出下一 Run 的模式配置，P2 执行
Model / Tool 循环，P3 从 Transcript 选择上下文。缺少的是一条领域无关的
事件入口：它可以验证、去重、合并、排队、策略决策、生成 Observation，
并在合适边界请求新的 Turn / Run。

约束：

- Adapter 只发布事实与建议，不决定处理级别。
- 高频事件不能形成 LLM 请求风暴。
- 推断不能写成事实，raw payload 不能进入 Prompt / Observation。
- critical 不等于必须唤醒，也不能自动获得中断权限。
- 运行中的普通事件必须 defer，中断只能是显式请求。
- P5 不能创建 Session / Run，不能直接调用 Agent Loop / P4 Manager。
- 事件必须进入原 Session，保持连续性与可追溯证据。

## Decision

1. **模块边界**
   - 新增 `packages/core/src/events`：类型/错误/校验、Queue、Policy、
     ContextRequirements 映射、ObservationBuilder、WakeupPort、
     EventManager、可选 Ingress。
   - `events` 只依赖 `protocol`、`session`、`context` 的公共类型；不依赖
     Provider、P2 Agent Loop 实现或 P4 Manager。
   - 暴露 `@ludens/core/events` 公共子路径；内部 helpers 不进入公共
     barrel。

2. **Adapter Contract**
   - `GameSignal` 携带 id、绑定 Session、来源、类别/类型、urgency、
     有界事实摘要、来源时间、诊断 payload 与可选建议/证据/检索提示。
   - `summary` 是 Observation 的唯一事实文本；`payload` 仅用于诊断，
     有深度、节点数与序列化大小上限。
   - `inference` 必须显式标注；纯 inference 批次默认 passive、不唤醒。
   - `handlingHint` / urgency 只是建议；Policy 决定最终处理级别。

3. **Queue**
   - 按 Session 隔离的有界内存队列，默认 256 条。
   - 同 ID 去重（含已合并历史 ID）、同
     `source + coalesceKey + category + type` 合并、稳定优先级排序。
   - 合并保留代表 ID、最早 firstSeenAt、历史 ID、真实计数；证据不得
     升级；账本不一致直接拒绝。
   - 队列满时显式替换或拒绝，`dropped` 返回被移除 ID。

4. **Policy**
   - 确定性纯函数：空批次/纯 inference/非 active Session 不唤醒；
     hint 或 urgency 驱动处理级别；逐事件取最强有效级别。
   - active Run 期间普通事件 defer；只有显式 interrupt hint 且达到
     `interruptUrgency` 才请求中断。
   - rate limit 与 budgetPressure 约束普通唤醒；critical 可绕过普通
     唤醒限流，但不绕过 Session 状态、中断授权、预算约束或 Port。
   - 只输出 `suggestedMode`；P4 作最终模式决策。

5. **Observation**
   - 只为 `decision.eventIds` 生成 synthetic `runtime_notice`，复用
     user-role 承载；metadata 标注 `source: "event"`、`synthetic: true`、
     `kind: "runtime_notice"` 与 contextRefs。
   - 不写 Active Context；P3 从 Transcript 选择。
   - Adapter 文本折叠行分隔符，防止伪造 provenance 行。

6. **Wakeup / Interrupt seam**
   - `WakeupPort` 是 P5 与组合层的唯一唤醒 seam；
     `SessionWakeupPort` 只创建 Turn、调用 `startTurn`、失败标记 Turn。
   - `RunInterruptPort` 只定义并调用；真实中断实现留 P6。无 Port 时
     defer，不静默取消。
   - 组合层负责 P4 Pending / Event Suggestion 分离评估、最终 Profile、
     P1 Run 创建、P3/P2/P0 启动；不在 P5 建立第二套 Run 状态机。

7. **EventManager 事务**
   - publish 只校验并入队；process 在 per-Session 锁内完成
     peek → policy → defer/consume/interrupt → append → remove →
     wakeup。
   - Observation 写入前取消保留事件；写入后取消消费事件并返回
     `cancelled + consumed`；append 失败保留事件；wakeup 失败保留
     Observation 并消费事件。
   - rate tracker 由 EventManager 内部时间戳决定，外部数值不能替代。
   - dispose 拒绝新工作并清空限流状态；不静默 drain 队列。
   - Session 关闭由组合层调用 `clearSessionState`：清空限流状态、drain
     队列并返回被移除的 Event IDs 作为证据。`consume` 仍是显式破坏性
     接口。

8. **可选 Ingress**
   - `createEventIngress` 组合 Source + Normalizer + publishSignal；
     start/stop/reconnect 幂等，stale listener 通过 generation 失效；
     subscribe 期间投递的 backlog 也会被接受。
   - dispose 是终态：之后 start/reconnect 拒绝；stop 完成清理后把
     unsubscribe 失败重新抛出；normalize / publish 失败经 onError
     观察而不破坏 ingress。
   - 单个 Source 停止失败不会留下未释放的内部状态，但必须向调用方
     报告。

## Alternatives Considered

- **Adapter 直接调用 Agent Loop / LLM**：会造成层间耦合、事件风暴和
  Adapter 越权，拒绝。
- **所有 high / critical 事件都唤醒**：忽略证据、预算和运行状态，拒绝。
- **每个 Tick / 视野刷新入队**：Adapter 先采样、P5 coalesce + rate limit
  才可控，拒绝无采样直通。
- **Event 直接写 Active Context**：绕过 P3 选择与预算，拒绝。
- **raw payload 进入 Prompt / Observation**：体积、敏感数据与注入风险，
  拒绝。
- **P5 直接创建 Run / 调用 Agent Loop / P4**：越层且破坏单一 Run 状态机，
  拒绝；改用 WakeupPort。
- **全局共享队列**：Session 相互干扰，拒绝。
- **队列持久化 / 跨进程 exactly-once**：P5 第一版不承诺，留 P8。
- **语义 / embedding 去重**：P5 只做确定性 ID / coalesceKey 规则，留 P8。
- **新增 MessageKind 或 system 消息**：Provider 兼容性风险，复用
  runtime_notice。

## Consequences

正面：

- Adapter 与 Mind Runtime 之间有稳定、可审计的事件契约。
- 高频事件通过采样、合并、限流、defer 受控，不会逐 Tick 形成模型调用。
- Observation 有来源、证据、时间与 Event IDs，推断不会被写成事实。
- P5 不创建 Session / Run，不选择目标或策略，保持 Agent 自主边界。
- 失败、取消、合并、丢弃都有明确返回证据。

限制 / 风险：

- 队列与 rate limit 为内存状态，重启丢失；跨进程可靠交付留 P8。
- 队列有界，重要事件仍可能被显式丢弃；调用方必须检查 `dropped`。
- 本仓库没有真实应用组合层；SessionWakeupPort 组合接线由测试替身
  验证，生产接线是后续集成任务。
- 没有真实 RunInterruptPort；P5 只定义接口并报告 interrupt
  unavailable，具体实现留 P6。
- 结构化可观测性（队列等待、事件到唤醒延迟）只通过结果对象暴露，
  独立 tracing sink 留后续 observability 批次。
- `consume` 是显式破坏性接口；误用会删除未处理事件。
- process 持锁期间调用 WakeupPort；组合层必须异步启动下一 Run，不能
  同步重用同一 EventManager 向同一 Session 发布事件。
- 未实现语义去重、真实 Minecraft Adapter 迁移或 P6/P7/P8 功能。

## P6 Update (2026-11-15)

P6-T5 为可靠终态反馈增加了最小 P5 增量：

- `EventManagerOptions.generateObservationId`：组合层可提供按事件派生的
  确定性 Observation ID；启用时逐条追加 Observation，某个 ID 已存在
  （`SessionError` code `duplicate_message`）只跳过该条，其余仍追加。
- `WakeupRequest.deliveryKey`：由主事件 ID 稳定派生；
  `SessionWakeupPort` 可选 `WakeupDeliveryStore`，同一 deliveryKey 返回
  已接纳的 Turn/Run，不重建 Run。未提供 store 时仍可能产生重复 Turn，
  组合层必须接线。store 的 save 在 Run 已启动后失败时不会被吞成“未启动”，
  但崩溃窗口内重试仍可能重复 Run；这是当前参考端口的已知限制。
- 执行 notice 映射为 `source/category = execution`、
  `type = execution_<status>`，summary 含 Execution ID、状态与 revision；
  payload 只保留受限关联字段。
- `appendMessages` 的重复消息 ID 现在使用结构化 code
  `duplicate_message`，不再与一般 `invalid_message` 混用。

这些增量不改变 P5 的被动事件语义、策略职责或 Observation 来源规则。

## Validation

- P5-T1 至 P5-T6 已完成独立 review、测试和 commit；P5-T7 在本次交付的
  review gate 通过后提交，本 ADR 与该提交一同纳入版本控制。
- 事件测试覆盖契约校验、队列、策略、Observation、EventManager、
  SessionWakeupPort、组合接线、Fake Adapter 生命周期与端到端链路。
- 关键新模块目标覆盖率 100% 行/函数，分支 ≥95%；实际事件模块各文件
  达到或接近 100%，`validation.ts` 剩余为已记录的防御分支。
- 已完成批次均通过 `code-review` 并修复至 PASS；T7 在提交前执行同样的
  gate。`codebase-design` 在 P5-T6/T7 评估模块深度、依赖方向与 seam；
  `differential-review` 不可用，已记录。
- 负向自治测试验证：P5 不选择目标、不自动中断、不自动救援、不把推断
  写成事实、不把 payload 写入 Observation。
- 生命周期测试验证：重复 start 不重复订阅、stop 后不再发布、reconnect
  使旧 listener 失效、dispose 后拒绝重启、subscribe backlog 被接受、
  Session 关闭清理返回显式 Event IDs。

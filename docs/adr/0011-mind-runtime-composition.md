# ADR 0011 — Mind Runtime Composition

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-15 |
| 批次 | F2 |
| 设计基线 | `ops/mind-runtime/mind-runtime-finalization-f2-mindruntimeinst-composition.md` |

## Context

P0–P8 已分别实现 Session、Agent Loop、Context、Reasoning、Event、
Execution、External Cognition、Hooks/Metrics 与 Subagents，但仓库没有生产
组合层。调用方自行拼装会产生重复的 Session/Run/Event/Execution 状态机、
分散的 Adapter/Tool 注册、未覆盖的关闭清理和无法验证的 owned/borrowed
语义。F2 需要在不重新设计模块、不引入游戏专用逻辑的前提下，提供一个
可靠、可组合的 `MindRuntimeInst`。

## Decision

1. **单一组合对象**：`createMindRuntimeInst` 拥有 SessionManager、单个
   AgentLoop、EventManager、每个 Session 的
   ToolRegistry/Dispatcher/ContextEngine/GameExtensionRegistry/
   ExecutionRuntime，以及可选的 Hook/Metrics 后端。调用方借用的 model、
   storage、prompts、Adapter、Journal、Port、Artifact store、Hooks/
   Metrics 不被 runtime 关闭。每个实例状态隔离，无全局可变单例。
2. **一个活动 Session**：F2 每个实例只组合一个 active Session；其他
   Session 通过 create/restore/close 显式切换。并发多 Session 需要独立的
   路由层，留给 F3，不在 F2 叠加临时共享状态。
3. **单一 Run 入口**：直接 Run、事件 wakeup 与 notice wakeup 都进入同一
   `startRun`；Reasoning mode/profile 在 Run 开始时固定，Pending Mode
   Request 只消费精确 id，事件建议是 advisory。Run 期间拒绝第二个 Run。
4. **Session 生命周期**：create 先组合 Adapter/Tool/Ingress，再持久化
   Session，避免孤儿 Session；restore 复用组合、重连 ingress、对账 P6
   执行/notice，并分页合并 recovery；suspend 停止 ingress 与交付 timer，
   但不取消外部执行；close 先通过 P6 close guard 与 P1 open-ref 检查，
   再关闭 Session、清理 reasoning 速率状态、事件/交付/扩展状态；shutdown
   拒绝新准入、中止并排空活动 Run、按 ingress → execution →
   extension 顺序释放组合，再释放 EventManager 与 owned Hooks，保留
   Session、Journal、Artifact 与 Ref 数据。所有操作幂等。
5. **Adapter 视图与能力**：Adapter 通过 `GameExtensionRegistry` 注册并
   激活；Tool/Resource/Context/Event/Execution 端口在 Session 组合作业中
   固定。Provider 变更受 `ExtensionLifecycleGuard` 约束；F2 不提供公开的
   运行期结构性变更入口。
6. **外部执行与通知**：每个 Session 一个 `ExecutionRuntime`，使用显式
   Journal 和显式/Adapter Port；启动前做 transcript-based origin 校验；
   `ReceiptBarrier` 防止未完全配对的 Tool batch 写入终态 Observation；
   `NoticeBridge` 在收到 notice 时进入 P5。交付由新终态、Run 收尾、
   restore、有界 retry timer 与显式入口触发；wakeup 复用同一 Run 入口。
   close guard 只报告未完成执行/未交付 notice，不 cancel 或改写。
7. **可选 Subagent**：Subagent 使用独立 binding/Journal 与 child
   Session；composition 校验 owner、child≠parent 与可选 admission
   lease，权限交集由 P7 `resolveWork` 负责。未配置时能力标记为不可用，
   不扩大权限。
8. **可观测性**：provider Hook/Metrics wrapper 只安装一次；per-Session
   Dispatcher/ContextEngine 与 EventManager 各安装一次；Hook 失败不改变
   Run。Metrics 无释放契约，borrowed 后端由调用方管理。
9. **持久化与恢复**：runtime 从不关闭 storage 或删除 Journal/Artifact；
   shutdown 后仍可用同一 storage/journal 恢复。恢复只对账，不重跑已接受
   外部执行；不确定状态保留为未知。

## Alternatives

- 多活动 Session 共享一个 Tool/Extension 路由层：在 F2 需要按 Session
  隔离 Adapter 视图、事件队列与执行 Journal，临时共享会引入跨 Session
  泄漏；拒绝，留给独立实例。
- 为事件/执行建立第二条 Run 路径：会复制 Reasoning、Context 与预算
  固定逻辑；拒绝，统一走 `startRun`。
- 在 close 时自动 cancel 外部执行或强制 settle notice：越过 Agent 授权
  并掩盖执行事实；拒绝，close guard 只报告，由 Agent/运维决定。
- 由 runtime 关闭调用方 storage/journal：会破坏其他实例与恢复；拒绝，
  借用资源由 owner 关闭。
- 在 F2 引入跨进程锁与 shutdown 硬期限：属于 F3 的恢复/竞态硬化，F2
  只提供可预测的 abort + drain 与首错报告。

## Consequences

- 每个实例最多一个活动 Session；调用方通过实例或显式生命周期切换实现
  并发。
- close 可能因未完成执行/未交付 notice 或 P1 legacy open ref 被阻断，
  调用方需先交付/恢复或等待。
- Subagent 默认使用进程内 artifact/journal；跨进程恢复需要注入持久
  实现。主 runtime 不包装 subagent runner 内部调用，Hooks/Metrics 只
  覆盖主 AgentLoop。
- shutdown 无硬期限与结构化清理报告；abort/drain 依赖 AgentLoop 的
  abort 竞态，F3 完善。
- `issues` 仍是 F2.1 的 `string[]`；结构化诊断留待后续契约收敛。

## Validation

- F2.1–F2.5 的 runtime 单测与 F2.6 集成测试覆盖 create/run/tool/result/
  complete、restore（不重跑外部执行）、事件 wakeup 同一 AgentLoop、
  receipt barrier、Adapter 视图稳定、shutdown 保留恢复数据与实例隔离。
- `examples/mind-runtime/run.ts` 使用 fake ModelProvider 与 reference
  Adapter 演示最小可运行组合。
- `runtime.ts` 覆盖率见 `docs/tasks/mind-runtime-f2.md` §4；未覆盖路径
  均为防御/竞态/routed 内部路径，已逐项记录。

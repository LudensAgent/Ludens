# ADR 0006: Reasoning Mode Manager P4

- Status: Accepted
- Date: 2026-11-15

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号。

- P0: 基础协议与 Provider（已完成）。
- P1: Session Manager（已完成）。
- P2: Tool System 与 Agent Loop（已完成）。
- P3: Context Engine（已完成）。
- P4: Reasoning Mode Manager；本 ADR 覆盖 P4。
- P5: Event Manager 与 Adapter Event Contract。
- P6: Execution Integration。
- P7: External Cognitive Resources。
- P8: Advanced Optimization。

## Context

P1 只记录单个 Run 实际使用的 `reasoningMode`，无法表达“已经请求切换到
Deliberate，但下一次 Run 尚未创建”。P2 的 `AgentRequestBuilder` 把模型固定
为构造时字符串，P3 只消费调用方传入的 `ContextProfile` 与
`ContextRetrievalPlan`。因此 Fast / Deliberate 仍只是提示词偏好，而不是可验证、
可追踪的运行配置。

约束：

- Fast 与 Deliberate 必须共用一个 Mind Session、Transcript、Active Context
  和 Agent 身份。
- 一个 Run 只使用一个模式；切换只影响后续 Run。
- Agent 可以请求下一次 Run 的模式，但请求不等于切换，也不自动创建 Turn / Run。
- 外部事件只能提供建议和通用事实，不能强制升级或直接调用模型。
- P4 只输出配置、决策和请求；执行、上下文组装、Provider 协议转换分别由
  P2 / P3 / P0 负责。
- 不包含游戏专属事件名、目标、奖励或玩法流程。

## Decision

1. **模块边界**
   - 新增 `packages/core/src/reasoning`：类型/错误、Profile 构造与校验、
     Mode Policy、Pending Store、ReasoningModeManager、请求工具。
   - `reasoning` 可以依赖 `protocol`、`session`、`context`、`tools` 与
     `agent` 的公共类型；这些模块不得反向依赖 `reasoning`。
   - `packages/core/package.json` 暴露 `./reasoning` 与 `./reasoning/*`；
     公共子路径为 `@ludens/core/reasoning`。
   - 不实例化 Provider、不解析 Base URL / API Key、不调用模型。

2. **三种状态分开管理**
   - `MindSession.currentReasoningMode`：下一次 Run 默认模式，P1 持久化。
   - `MindRun.reasoningMode`：该 Run 实际模式，创建时固定。
   - `PendingModeRequest`：Agent / Runtime 的短期请求，默认内存 Store，
     重启丢失。
   - 旧 Session 缺失字段时固定按 Fast 解释，不写回；不提供可配置默认模式。

3. **Profile 与校验**
   - `ReasoningProfile` 聚合 P0 `ReasoningRequest`、P3 `ContextProfile` /
     `ContextRetrievalPlan` 与运行预算。
   - `buildReasoningProfiles` / `validateReasoningProfile(s)` 执行完整运行时
     不变量校验并深度冻结；默认模板深拷贝预算后冻结。
   - P0 新增非抛错的 `readReasoningRequest`，P0 校验与 P4 共用同一
     reasoning 形状规则；P3 导出 `CONTEXT_RETRIEVAL_SOURCES`，Retriever 与
     P4 共用来源词表。
   - P1 导出 `REASONING_MODES`，类型、守卫与 Tool schema 同源。

4. **Mode Policy**
   - `ModePolicy` 是纯函数，不读写 Session、不创建 Run、不调用 Provider。
   - 默认策略：停滞或连续失败（达到阈值）且无预算压力时建议 Deliberate；
     只有决策阶段 `completed` 才建议降级 Fast；单次失败、普通进展保持当前。
   - Agent 请求受 `honorAgentRequest`、预算压力和调用方冷却约束；
     Event / 无来源建议必须有通用证据。
   - `reason` 必须可审计，明确区分预算压力、证据不足、降级禁用和已是当前模式。

5. **Manager**
   - `getMode` / `getProfile` / `getProfileFor` 只读；`evaluate` 不修改 Session。
   - `switchMode` 是唯一改变 Session 当前模式的入口；同模式不写 P1；
     复用 P1 事务锁；要求 Session 已 restore；发出 `ModeChangeRecord`。
   - 审计 sink 为 best-effort：状态已提交后，sink 抛错不会反转切换结果。
   - `requestMode` 按 Session 串行（P1 `withLock`），限流检查、newest-wins
     写入与限流记账在同一临界区；失败写入不消耗限流额度。
   - `peek` / `acknowledge`：peek 不删除，acknowledge 只删除匹配 requestId；
     评估或切换失败不删除请求。

6. **Agent 请求工具**
   - `reasoning__request_mode` 只调用 `requestMode`，依赖收窄为
     `Pick<ReasoningModeManager, "requestMode">`。
   - 完成结果只声明“请求已记录，后续 Run 可能消费”；
     不声称已切换，不创建 Turn / Run，不写 Transcript。
   - 注册与权限由组合层决定。

7. **P2 / P3 / P0 接线**
   - P2 RequestBuilder 的 model 支持固定字符串或解析器；解析器只接收
     Run-stable 字段（不含每次变化的工具快照），保证同一 Run 配置固定。
   - P3 ContextProfile / RetrievalPlan / ReasoningRequest 按 Run 解析；
     Context Engine 仍负责组装、预算与校验。
   - `toAgentRunBudget(profile, caps?)` 将 Profile 映射为 P2 预算，并对
     调用方 caps 取更严格值；caps 经过边界校验。
   - P2 不读取 P4 Pending Store，P3 不重新决定模式。

8. **持久化、恢复与审计**
   - 当前模式由 P1 持久化；Run 实际模式由 P1 记录；Pending 默认内存。
   - 恢复后保留 Session 当前模式；不覆盖旧 Run 的模式。
   - 模式变化只写结构化日志，不写 Transcript / Active Context。

9. **自治边界**
   - P4 不选择目标、工具、技能或游戏策略。
   - 事件与 Agent 请求不能绕过 Runtime 预算、权限或冷却。
   - 模式请求不会自动唤醒 Mind 或创建 Turn / Run。
   - 资源预算和外部执行控制仍由调用方 / P6 负责。

## Alternatives Considered

- 两个 Agent / 两个 Session：破坏持续会话与统一历史。
- 独立 Reasoning State 数据库：与 P1 生命周期、restore、唯一性脱节。
- 独立 Snapshot 替代 `MindRun.reasoningMode`：重复记录 Run 事实。
- P4 直接构造 `ModelRequest` 或调用 Provider：绕过 P3 / P0。
- Run 中途切换模式：导致一次工具循环内配置漂移。
- Agent 请求自动切换或创建 Run：绕过运行边界。
- Pending Request 写入 Transcript：请求不是对话事实。
- Policy 识别游戏事件名：游戏语义由 Adapter / P5 标准化。
- 自动向所有 Provider 检索：P3 仍要求显式 RetrievalPlan。

## Consequences

- 组合层负责在 Run 前读取当前模式、消费 Pending Request、创建 Run、
  映射预算并接线 P2 / P3 / P0。`packages/core` 提供原语与 seam，
  不在 Agent Loop 内实现消费逻辑。
- Pending Request 重启丢失是明确限制；Session 当前模式不丢失。
- Pending Store 是 advisory：按 Session newest-wins，不区分来源。
  Runtime 硬约束必须由独立 Runtime Policy 保证，不能依赖 Pending Store。
- 本仓库没有生产组合层；P5 前置集成必须验证真实 Run 的模式消费、
  配置映射、当前 Run 不变、Session/Transcript 保留与消费失败保留请求。
- 默认预算数字为初始可配置值，未用生产运行数据校准。
- `evaluate` 当前只输出决策；§12 的完整评估遥测字段由后续组合层 /
  P5/P6 接入，P4-T6 未实现该项。
- 审计 sink 失败不阻塞切换；`onModeChangeError` 供组合层观察失败，
  其自身同步抛错或异步 reject 也会被吞掉；告警由组合层负责。
- `clearRateLimitState` 供组合层在 Session 关闭时清理限流状态，并与同
  Session 的进行中请求串行；默认不启用限流时不记录状态。

## Validation

- `node --test "test/**/*.test.ts"`：全量通过。
- `npx tsc --noEmit`：通过。
- 新模块覆盖率：`profiles.ts`、`policy.ts`、`pending-requests.ts`、
  `request-tool.ts` 100/100/100；`mode-manager.ts` 100% line /
  ≥95% branch / 100% funcs。
- 审查：每批执行 `code-review`（Standards + Spec）；T1/T3/T5 执行
  `codebase-design`；`differential-review` 未安装，P1 持久化增量记录为不可用。

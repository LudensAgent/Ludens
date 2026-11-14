# ADR 0004: Agent Loop P2

- Status: Accepted
- Date: 2026-11-14

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号。

- P0: 基础协议与 Provider（已完成）。
- P0.5: P0 的子批次，OpenAI-compatible 流式契约与实现。
- P1: Session Manager（已完成）。
- P2: Tool System 与 Agent Loop；本 ADR 覆盖 Agent Loop P2。
- P3: Context Engine。
- P4: Reasoning Modes。
- P5: Event Manager 与 Adapter Event Contract。
- P6: Execution Integration。

## Context

P0/P1 已提供 Provider、Session 和 Tool System P0。P2 需要让同一个 Mind Session 持续完成
Model → Tool → Result → Model 循环，并在完成、预算耗尽、取消、超时、Provider 错误或持久化失败时
正确结束 Run。

约束：

- Agent Loop 不选择目标、工具或替代策略；工具由模型在 Definition 范围内选择。
- Assistant Tool Call 必须先持久化，再执行 Handler；Tool Result 必须先持久化，再发起下一次模型调用。
- 持久化失败后不得盲目重新执行可能有副作用的 Tool Call。
- 未观察到的结果不能伪造成功；P1 的 unresolved 规则优先。
- 不实现完整 Context Engine、Memory/Knowledge 检索、Compaction、Skill Runtime 或游戏逻辑。
- 不轮询、不等待外部长任务；外部执行由 P6 管理。

## Decision

1. **模块边界**
   - 新增 `packages/core/src/agent`：Run 类型、过渡 Request Builder、Agent Loop。
   - `agent/` 可以依赖 `protocol/`、`providers/`、`session/` 与 `tools/`；这些模块不得反向依赖 `agent/`。
   - `AgentRequestBuilder` 是 P2 的过渡接口；P3 替换实现，不修改 Agent Loop。
   - `packages/core/package.json` 增加 `./agent` 与 `./agent/*` 导出。

2. **Run 生命周期**
   - 调用方创建 Turn / Run；本批要求 Run 处于 `queued`。
   - Agent Loop 负责 `queued → running` 与 Run 的终态转换；Turn 生命周期仍由组合层 / P5 管理。
   - Run 不是 `queued` 时抛 `AgentLoopError("invalid_run_state")`，不擅自改写调用方的 Run。
   - 终态映射：`completed` / `budget_exhausted` → Run `completed`；调用方取消 → `interrupted`；
     超时、Provider 错误、Tool Protocol 错误、内部错误 → `failed` 并记录 `failure`。
   - `AgentRunEndReason` 的 `interrupted` 预留给 P5 的外部事件中断；P2 的调用方取消使用
     `cancelled`。

3. **循环顺序**
   - 检查 abort / deadline / model call 预算。
   - 通过 Request Builder 读取 Active Context 与 Transcript 尾部；每次 Model Call 前取得
     独立的 Tool Registry 快照，请求使用该快照的 definitions，响应的 Tool Calls 使用同一
     快照执行。
   - 增加 model call 计数，调用 Provider；先按 `finishReason` 分类，再规范化为
     Assistant Message：
     - `stop` / `other`：按 payload 处理；有 Tool Calls 则执行，否则作为最终回答。
     - `tool_calls`：必须带 Tool Calls，否则 `missing_tool_calls` 失败。
     - `length`：视为输出截断；无调用时为 `output_truncated`，带部分调用时为
       `incomplete_tool_calls`，不执行不完整调用。
     - `error`：视为 Provider 错误；`content_filter`：视为被过滤。
     - 非法 `finishReason`：`invalid_finish_reason` Tool Protocol 错误。
     - Provider mapper 在带 Tool Call 时保留 `length` / `content_filter`，不覆盖为
       `tool_calls`；缺失或未知 wire reason 归一化为 `other`，Agent Loop 以
       `unknown_finish_reason` 失败。只有显式 raw `other` 才按正常 payload 处理。
     - 上述终态失败不持久化部分 Assistant Response。
   - 先持久化 Assistant Message（含全部 Tool Calls）。
   - 无 Tool Calls 时结束为 `final_response`。
   - 有 Tool Calls 时按顺序调用 Dispatcher。
   - 在任何 Dispatcher 结果写入 Session 之前，校验结果数量、顺序、callId 配对、status、
     content、externalExecutionId 与 metadata；非法结果不持久化，按 `tool_protocol_error`
     结束并关闭未解析调用。
   - 按原始调用顺序持久化 Tool Results，增加 tool call 计数，并为 `running` 结果记录
     `ExecutionRef`。
   - 结果持久化后再进行下一次模型调用。
   - 不自行并行、不重试、不重排、不绕过 Dispatcher。

4. **预算**
   - `maxModelCalls` 正整数；`maxToolCalls` 非负整数；`maxDurationMs` 正整数；
     `maxOutputTokens` 可选正整数。
   - 达到 model call 预算后不再发起新模型调用；当前决策 Run 以 `budget_exhausted` 结束。
   - 达到 tool call 预算时只执行预算内的调用；其余调用在 Run 终态后通过
     `closeUnresolvedToolCalls` 写为 `unknown`，内容明确
     "tool call budget exhausted; the call was not executed"，不执行、不伪造结果。
     该 notice 为 `synthetic`、`kind: "runtime_notice"`、无 `errorCode`，因此下一次 Run
     可与真正的工具失败区分。
   - 取消/超时与 tool 预算延迟同时发生时，取消/超时优先；剩余调用同样关闭为 `unknown`。
   - 预算耗尽不是失败；已提交的外部任务继续由外部系统管理。

5. **取消与超时**
   - 调用方 AbortSignal 与 Run deadline 链接为内部 Run Signal。
   - Provider 调用同时与 abort 信号竞争，避免不响应信号的 Provider 无限阻塞。
   - 取消：不再发起新调用；已获得的 Tool Result 仍持久化；Run 结束为 `interrupted`。
   - 超时：Run 结束为 `failed` / 超时 failure；已获得的 Tool Result 仍持久化。
   - 已启动的外部任务不会因为等待取消而自动取消。

6. **持久化失败**
   - Assistant Message 写入失败：不执行工具，Run 失败。
   - Tool Result 写入失败：停止后续模型调用，不重新执行工具；Run 失败后在终态上通过
     `closeUnresolvedToolCalls` 显式关闭未观察调用。
   - 若关闭修复本身失败，保留原始失败结果；不再伪造另一个终态。
   - 崩溃恢复由 P1 的 restore / unresolved 规则处理。

7. **外部长任务**
   - `status: "running"` 的 Tool Result 必须带 `externalExecutionId`。
   - Agent Loop 用原 Tool Call 的 name 作为 capability，记录 `ExecutionRef`
     （session / turn / run / toolCall / externalExecutionId）。
   - 当前 Run 可以在回执后继续决策，也可以在预算/完成时结束；不等待外部任务。
   - 不对原 `toolCallId` 再写第二条 Tool Result。
   - **P6 修订（2026-11-15）**：只有 `externalExecutionOwner` 为
     `legacy`（缺省）的工具由 Agent Loop 写 running Ref；声明为 `p6`
     的工具由 Execution Runtime 独占写入。长任务在接纳握手内已终态时，
     Dispatcher 允许带 `externalExecutionId` 的合法 `completed` 结果。

8. **过渡 Request Builder**
   - 组合 Active Context items 与 `transcriptAnchor` 之后的 Transcript 消息，按 message id 去重。
   - 默认只保留最近 100 条消息；调用方可覆盖该上限。尾部窗口按完整 Tool Call 组处理：
     assistant 调用被保留时其 Tool Results 一并保留；调用被截断时窗口开头的孤立
     Tool Results 被丢弃。P3 Compaction 必须沿用同一不变量。
   - Token 预算和压缩由 P3 负责。
   - 可选稳定 System Prompt、Reasoning 参数和模型名；使用 budget 的 `maxOutputTokens` 覆盖默认值。
   - 构建后调用 `validateModelRequest`，防止未配对 Tool Call 或非法历史进入 Provider。
   - 不实现 Memory / Knowledge / Skill 检索或 Compaction；这些属于 P3。

9. **结果证据**
   - 使用 P1 `toolResultToMessage()` 作为唯一 Tool Result → Session Message 转换入口。
   - 在转换结果上补充 `sessionId` / `turnId` / `runId`，并保留 Tool Result 的
     `metadata`（errorCode、issues、toolName、durationMs 等）作为证据。
   - `completed` 只表示本次调用完成；目标完成由 Agent 判断。

## Alternatives Considered

- **把 Agent Loop 放进 Session Manager**：拒绝。Session 不调用模型、不选择工具。
- **在 Agent Loop 中并行执行多个工具**：拒绝。Tool System P0 先顺序执行；并发需要显式并发安全契约。
- **失败后自动重试工具或模型**：拒绝。重试与替代策略属于 Agent；持久化失败尤其不能盲目重放。
- **等待长任务完成后继续当前 Run**：拒绝。外部执行属于 P6；Run 可以结束，事件到达后创建新 Run。
- **由 Agent Loop 更新 Turn 状态**：拒绝。Turn 生命周期属于组合层 / P5；本批只负责 Run。
- **在 P2 实现完整 Context Engine**：拒绝。P3 负责选择、预算与压缩；P2 只提供可替换过渡实现。
- **默认填充预算值**：拒绝。预算由调用方提供；缺失或非法输入直接拒绝。
- **把 timeout 当作 interrupted**：拒绝。超时是未在期限内完成，记录为 failed / timeout，便于诊断。
- **budget_exhausted 映射为 failed**：拒绝。预算耗尽不是错误；Run 正常结束，结果状态保留原因。
- **默认不限制历史消息**：拒绝。过渡 Builder 必须给出安全上限；默认最近 100 条，P3 再替换为
  基于 token 和上下文的选择。

## Consequences

正面：

- P2 的模型/工具循环与 Session、Tool System 解耦，可通过依赖注入替换 Request Builder 和 Provider。
- Assistant/Result 的写入顺序、预算、取消、超时与持久化失败边界都有测试覆盖。
- 外部长任务可以立即返回回执，Run 不阻塞。
- Tool 失败仍以配对 Tool Result 的形式回到模型和 Transcript。

负面：

- Turn 状态不由 Agent Loop 管理，调用方必须自行收尾。
- 过渡 Request Builder 只做简单历史拼接与截断，不是完整上下文策略。
- Run 超时是硬失败；调用方若希望继续需要创建新 Run。
- 关闭未解析 Tool Call 失败时只能保留原始失败证据，无法在已终态 Run 上追加新的终态。
- Tool Registry snapshot 固定本次 Model Call 的运行时工具；嵌套 parameters / metadata 仍按
  不可变约定使用。运行期间替换同名工具不会改变本次决策的执行版本。
- 冷恢复可从 `running` Tool Result 幂等补登记缺失的 ExecutionRef（见 ADR 0002）；
  已有冲突 ref 不覆盖，证据不完整时只记录 repair。
- `length` / `error` / `content_filter` 终止时不保存部分 Assistant Response；
  调用方需要新的 Run 重新请求，避免把截断输出当成已完成的对话状态。
- 少数防御性竞态分支（Provider 响应与 abort 同时完成、RecordExecutionRef 防御检查、
  outcome fallback）无法稳定覆盖。

## Validation

- `npx tsc --noEmit` 通过。
- 全量 `node --test "test/**/*.test.ts"`：254 个测试通过（Agent 测试 65 个）。
- Agent 新模块覆盖率：line ≥ 98.29% / function 100% / branch ≥ 96.57%
  （agent-loop 98.29% / 96.57% / 100%，request-builder 98.97% / 97.56% / 100%）。
- 未覆盖项：`recordExecutionRefs` 的纵深防御守卫、Provider 响应与 abort 同时完成的竞态、
  外层 catch / outcome fallback，以及 Request Builder 去重循环的重复 id 分支。
- `code-review`（Standards + Spec）与 `codebase-design` 在提交前执行；结论与修复记录见任务总结。

## P6 Update (2026-11-15)

P6 引入 `external_handoff`：当一批 Tool Result 中存在 `running` 结果时，
当前 Run 以 `completed + external_handoff` 结束，不再发起下一次 Model
Call；deferred calls 仍以 unknown 结果收尾。该路径优先于 model budget
exhaustion，并在调用方取消时让取消优先。详见
`docs/tasks/p6-execution-runtime.md`。

最终基线进一步规定 Ref 写入所有权：`RegisteredTool.externalExecutionOwner`
（缺省 `legacy`）来自本次请求固定的注册快照；`p6` 工具由 Execution
Runtime 通过 P1 `recordExecutionRef` 独占写入，P2 不重复写 running Ref。
执行 capability 必须使用注册工具名，以便 P1 冷恢复的 Ref 重建与运行时
投影一致。

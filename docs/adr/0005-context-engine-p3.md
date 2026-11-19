# ADR 0005: Context Engine P3

- Status: Accepted
- Date: 2026-11-14

> **Revision (2026-11-20, ADR 0030):** The Assemble order is now
> System / Runtime / History / Tail. Dynamic context is an ephemeral `user`
> message after history, not a third `system` message, and tool guidance now
> renders inside that tail. The rest of this ADR, including the P3 module
> boundary, retrieval plan, budget, and compaction rules, still applies.

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号。

- P0: 基础协议与 Provider（已完成）。
- P1: Session Manager（已完成）。
- P2: Tool System 与 Agent Loop（已完成）。
- P3: Context Engine；本 ADR 覆盖 P3。
- P4: Reasoning Modes。
- P5: Event Manager 与 Adapter Event Contract。
- P6: Execution Integration。
- P7: External Cognitive Resources。
- P8: Advanced Optimization。

## Context

P2 的过渡 `AgentRequestBuilder` 只把 Active Context 与 Transcript 尾部拼接为
`ModelRequest`。它不处理 Token 预算、重复或过期内容、Tool 对完整性、Dynamic
Context、检索计划、上下文证据或压缩。P3 需要在不选择目标、工具或推理模式的前提下，
为每次 Model Call 提供可靠、可组合、可审计的上下文。

约束：

- Agent 决定目标、策略、工具与权衡；P3 只提供能力、事实、约束和反馈。
- 不调用模型生成上下文或摘要；默认实现必须确定性。
- 不默认广播检索；外部资源只在显式 `ContextRetrievalPlan` 下查询。
- P1 是 Session、Transcript、Active Context 与 Checkpoint 的权威来源。
- P2 负责 Model Call、Tool 执行、Run 状态与 `modelCallId`。
- P4 负责 Fast / Deliberate 与 `ContextProfile`；P3 只消费。
- 不写 Transcript；只有显式 `compact` 通过 P1 Checkpoint API 写入。
- 不包含游戏专属类型、物品、配方或玩法流程。

## Decision

1. **模块边界**
   - 新增 `packages/core/src/context`：类型/错误、取消守卫（`abort.ts`）、
     TokenEstimator、Tracker、Group、Pruner、Extractor、截断与边界校验
     （`truncate.ts`、`validation.ts`）、Retriever、Selector、Assembler、
     Validator、Summary、Compactor、ContextEngine 门面。
   - `context/` 可以依赖 `protocol/`、`session/` 与 `tools/`；这些模块不得反向依赖
     `context/`。
   - `packages/core/package.json` 暴露 `./context` 与 `./context/*`；公共子路径为
     `@ludens/core/context`。
   - P2 通过 `createContextAgentRequestBuilder` 适配既有 `AgentRequestBuilder`
     接口。Finalization 仅给接口增加可选 `AbortSignal`，并在 Agent Loop 的构建
     调用处加入取消竞态；不改变循环、工具执行或持久化结构。

2. **Build 流水线**
   - Load：读取 Session、Active Context、`transcriptAnchor + 1` 之后的 Transcript
     tail 和 open ExecutionRefs；Session 读取失败映射为 `session_unavailable`。
   - 拒绝 anchor 超出 transcript version、或 Active Context 项 sequence 超出
     anchor 的损坏快照（`invalid_context`）。
   - Normalize：构建完整 Message Group；Tool Call 与其结果不可拆分；不完整组不进
     普通历史。
   - Retrieve：只执行调用方显式 Plan；optional 源失败记录
     `unavailableSources`，required 源失败返回 `provider_required_unavailable`。
   - Select：Focus、触发、当前 Turn、Signal、History 与检索结果在硬预算内选择；
     强制内容不可被普通历史挤掉。
   - Assemble：消息顺序 System / Runtime / History / Tail，tools 作为独立请求字段
     位于稳定段（ADR 0030 修订；原顺序为 System / Runtime / Dynamic / History /
     Tools）；外部检索内容进入
     显式不可信区段；最终通过 P0 `validateModelRequest`。
   - Evidence：`ContextBuildResult` 返回 request、Token breakdown、used/dropped
     Entry ID、trimmed Message ID、不可用源、document references 与 Trace；
     Trace 不进入 `ModelRequest`。

3. **信息边界**
   - System Prompt 与 Runtime Instructions 由调用方提供；P3 不生成它们。
   - Dynamic Context 只承载 Focus、Signal、Execution Fact、检索结果与提取结果。
   - 当前 User Input 只从 Transcript 取回，不重复写入 Dynamic Context。
   - Tool Definitions 使用 P2 的本次 Model Call 快照；仅当请求未提供时才回退
     `ToolCatalog`。P3 不按名称排序后截断工具。
   - `profile`、`trigger`、`focus`、`signals`、`reasoning`、`retrievalPlan` 由
     调用方通过 options 提供；适配器缺省空 `focus` 与空 `signals`，并要求
     `profile.mode` 与 Run 的 `reasoningMode` 一致。

4. **Token 与预算**
   - 使用按字符类别加权的确定性估算器；CJK、数字、标点与 JSON 不按 4 字符/token
     计算。
   - fixed prompt/tool token 超预算返回 `budget_exhausted`；最终组装再次校验总预算。
   - `estimateEntryTokens` 统一 Entry 的 Token 证据计算；元数据按保守余量计入。

5. **引用证据**
   - `documentRefs` 只包含本次实际使用或摘要保留的引用。
   - 检索引用要求选中 Entry 与 `DocumentReference` 建立链接：`source` +
     `sourceId === documentId`，或 Entry references 明确包含 `documentId`。
   - Extractor 生成的引用使用 `docref:<entryId>` 形式，只有对应 Entry 被选中时保留。
   - Active Context 的 references 作为摘要保留证据保留。

6. **压缩与恢复**
   - `compact` 是唯一写入入口：Group → 安全连续前缀切点 → 确定性 Summary →
     候选校验 → P1 `saveCheckpoint(expectedVersion)` CAS。
   - 当前 Turn、open Execution、不完整 Tool 组不可移除。
   - 压缩失败不切换 Active Context；版本冲突映射为 `checkpoint_conflict`。

7. **取消与共享助手**
   - `buildRequest`、检索、提取与组装都可观察 `AbortSignal`。
   - `isCancelled` 与 `estimateEntryTokens` 作为 P3 共享助手，避免模块间实现漂移。

8. **Validator 边界**
   - `validate` 检查 P3 新增不变量：请求消息与 Transcript 副本一致、无重复消息、
     Tool 配对完整、当前 Turn/Trigger 与 Focus/References 得到保留、Summary 覆盖
     与引用合法、最终预算成立。
   - P1 仍是 Active Context 存储快照与 Checkpoint 的权威校验者；P3 不重复实现
     存储层恢复规则。

9. **P3 Finalization（F1–F4）**
   - **F1 尾部窗口。** 以 `version === 0 && items.length === 0` 判定 Active Context
     尚未建立。此时读取范围限定为
     `profile.maxHistoryMessages`（最小为 1，保证当前 Turn 可被观察）；若窗口起点
     落在 Tool Group 中间或缺少当前 User Input，则向前扩展到 Group 边界与 user
     消息完整（ADR 0030：Tool Group 断裂只回退到该组的 assistant 消息；缺少
     User Input 时仍按窗口大小回退）。未读取的更早范围记录为
     `ContextBuildTrace.unreadHistory`，不伪造成 dropped group。
     consolidated §9.3 的“丢弃不完整组、不读取更早历史”与 §9.2 的“窗口边界只能落在
     Group 边界”存在冲突；P3 采用 §9.2 与 F1 要求，优先保证当前 Turn 的 Trigger 与
     工具证据完整，代价是可能向前多读一个 Turn 的工具范围。
   - **F2 预算压缩重试。** `budget_exhausted` 仅在可压缩错误（最终组装历史/动态内容
     超预算）时触发一次 `compact`，然后使用新的 `modelCallId` 重建一次；不循环。
     固定 Prompt/Tool Token、`maxToolDefinitions`、强制 Focus/当前 Turn 超预算直接
     失败。压缩目标默认是 Profile 输入预算的一半，可由调用方覆盖。压缩结果通过
     `onCompact` 暴露；失败阶段通过 `onBuildError` 暴露。
   - **F3 取消贯通。** `AgentRequestBuilder.build` 新增可选 `AbortSignal`；Agent Loop
     传入 `runSignal`，构建期间取消映射为 `interrupted/cancelled` 而不是
     `internal_error`；适配器把 Signal 传给 `buildRequest` 与 `compact`。
   - **F4 失败诊断。** `onBuildError` 报告 `ContextBuildFailure`：Session/Turn/Run、
     modelCallId、阶段（build/compact/rebuild）、错误码、消息与 details；不包含
     Prompt 正文。即使自动压缩后重建成功，初始预算失败也会被报告。

## Alternatives Considered

- **继续扩展 P2 过渡 Request Builder**：简单，但会把预算、检索、压缩与证据逻辑
  堆回 Agent Loop，破坏层次边界。
- **在 P3 内调用模型做摘要或语义选择**：会引入非确定性、成本与未审计的策略选择；
  默认拒绝，模型摘要留 P8 且必须保持来源边界。
- **默认广播所有检索源或使用 Embedding**：会造成隐式行为与不可追踪成本；P3 要求
  显式 Plan，P8 才评估语义检索。
- **由 P3 内部选择 Fast / Deliberate 或自动压缩**：模式选择属于 P4；自动压缩由
  P2 适配器在明确 `budget_exhausted` 下执行有界维护，不进入 P3 内部策略。
- **每轮读取全量 Transcript**：实现简单，但违反增量读取目标，并放大长会话成本。

## Consequences

- 每次 Model Call 有可审计的请求组成、预算分解与省略原因；Trace 与 Provider 请求分离。
- 默认行为确定，可用固定 fixture 测试；Provider-neutral，不含游戏逻辑。
- P2 的 `AgentRequestBuilder` 接缝保持同一接口，新增可选 `AbortSignal` 参数；
  正式集成通过适配器完成。
- Token 估算仍是启发式，未经真实 Provider Usage 校准；P2 负责把实际 Usage 关联到
  `modelCallId`。
- ToolCatalog 回退只在请求未提供快照时使用；正式 P2 集成应始终传入快照。
- 空 Active Context 时只读取最近窗口，并在必要时向前扩展到完整 Group / user 消息；
  `unreadHistory` 明确表示“未读取”而不是“不存在”。P1 在 append 与 restore 路径
  维持 `transcriptVersion` 与最后 sequence 一致。
- 自动压缩每次 build 最多一次；若 Profile 长期过小，可能在后续 build 中再次压缩，
  调用方应调整 Profile。`shouldAutoCompact` 依据 `ContextError.details` 形状区分
  可压缩与不可压缩错误；新增预算错误类型时需要同步分类。
- `trimmedMessageIds`/`droppedGroups` 只描述已读取窗口内的省略；窗口外的历史由
  `unreadHistory` 描述，两者不得混为“历史不存在”。
- 检索引用链接依赖 `sourceId` / `references` 约定；Port 实现必须遵循该约定，
  操作手册随 P7 Port 批次编写。
- Context Trace 不单独记录 ModelRequest 校验布尔值；Assembler 校验失败即抛错，
  返回 Trace 本身即校验通过的证据。§22 的显式字段留待后续 Observability 批次。
- `docref:` 与 goal/constraint/decision/execution 等引用键仍有重复字面量，后续可统一。

## Validation

- `npx tsc --noEmit` 通过。
- `node --test "test/**/*.test.ts"`：405 个测试通过。
- P3 新模块 line 100%，funcs 100%，branch ≥ 95%（context-engine 97.83%、
  context-request-builder 100%、selector 98.37%、token-estimator 98.85%）。
- 强制 `code-review` 双轴（Standards + Spec）逐批执行；T1–T12 与
  P3-Finalization 最终 PASS。
- `codebase-design` 在 P3 子系统接口建立时评估并通过（模块边界与依赖方向）；
  `diagnosing-bugs` 与 `differential-review` 不适用/未安装，未声称执行。
- 提交：T1–T12 与 P3-Finalization 见实施记录 §8；本 ADR 与子路径文档为 T12 交付。

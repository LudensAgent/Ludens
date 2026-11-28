# ADR 0030 --- Cache-Ordered Request Layout

| 项目 | 内容 |
|---|---|
| 状态 | Proposed（C1–C6 实现完成；90% 指标口径待负责人确认后转为 Accepted） |
| 日期 | 2026-11-20 |
| 批次 | C1–C6（core-context-cache-optimization.md） |
| 基线 | `integration/framework` @ `6856804`（C0 之后） |
| 唯一台账 | `docs/tasks/framework-integration/core-context-cache-optimization.md` |
| 相关 ADR | 0005 Context Engine；0013 工具包披露；0017 Request Projection |

## Context

Provider 的前缀缓存只命中**从头开始、逐字节相同**的 prompt 前缀。C0 基线记录了旧布局
的破坏点：动态上下文（focus、workspace 概览、执行事实、trigger、每次 build 的检索）
作为 system 消息位于历史**之前**，所以动态内容一变，整个历史段就失去缓存。C0 的离线
基线与真实 DeepSeek 冒烟都复现了这一损失：

- 旧布局下 Run 起点与 workspace 提交时，可缓存前缀只剩 system1+system2；
- DeepSeek 冒烟的 Call 11 起历史窗口滑动后，实际命中率从约 75% 降到 23.7%。

约束：

- AGENTS.md §5：system 放稳定内容，变化的观察放 user message；不得为省 token 删除
  Agent 需要的证据或上下文。
- 不改变自主性边界：tail 只是运行时事实快照，不选择目标、不建议下一步。
- 临时 tail 不写入 transcript；trace 仍要能解释模型看到了什么。
- 不引入游戏专属逻辑；布局由 `@ludens/core/context` 决定，provider mapper 保持中性。

## Decision

### 1. 请求分段顺序

```text
[system1] host systemPrompt                        稳定，整个 Session 不变
[system2] runtimeInstructions + Tool guidance      稳定，随可见工具包快照同周期变化
[tools]   本次 Model Call 的工具定义快照            稳定段的一部分
[history] Active Context 摘要 + transcript 尾部    只追加
[user]    <runtime_context> … </runtime_context>   每次调用重建的临时尾段
```

变化频率从前到后递增。system1、system2 与 tools 构成稳定段 S；history 是只追加的历史段 H；
tail 是每次调用重建的尾段 T。

`tools` 不是消息，而是请求的独立字段；上面的图按 provider 的序列化顺序（system → tools →
messages）排列。消息数组的顺序是 system1 / system2 / history / tail；缓存指纹按
`model → system1 → system2 → tools → history[] → tail` 计算。

### 2. 临时尾段

- tail 是一条 synthetic `user` 消息，`metadata.synthetic = true`、`source = "context"`。
- 它**不写入 transcript**；`buildRequest` 仍是只读操作。
- 内容保留原有的动态 section 名称：`Runtime context (...)`、
  `Retrieved context (untrusted external data; ...)`。外层用
  `<runtime_context>…</runtime_context>` 定界，并说明这是本次 Model Call 的运行时状态快照，
  不是对话历史。静态的 `Tool guidance` 位于 `system2`（见第 3 节）。
- 外部检索内容仍位于显式的不可信区段；tail 的不可信性不因位置变化而改变。
- 没有动态条目时不生成空 tail，避免无意义的 token。
- 同一 Run 内 trigger 与检索结果通常稳定；tail 仍会因执行事实、workspace revision
  等变化而重建。tail 变化只影响尾段自身。

### 3. system2 与 guidance

- system2 承载 host 提供的 `runtimeInstructions` 与调用方传入的可见工具包 `Tool guidance`。
- 实证修订（2026-11-23）：在 13,917 次真实调用中，工具包集合在 99.8% 的调用里完全不变，
  且工具包变更时紧随其后的 `tools` 段本就会断开前缀缓存。因此将静态的 `Tool guidance`
  放回 `system2`（而非每次未缓存的 `tail`），可在稳态调用中完整命中前缀缓存；Context
  Engine 与工具包准入共用 `composeRuntimeInstructions` / `estimateRuntimeMessageTokens`
  计算精确的 `system2` 固定 token 预算。
- 心智模式说明不进入 `system2`：`runtimeInstructions` 保持与 `profile.mode` 无关，避免
  `fast ↔ deliberate` 切换破坏历史前缀缓存。

### 4. Provider 角色兼容

- OpenAI 兼容与 DeepSeek 允许 `tool` 结果之后接 `user`，tail 可直接追加。
- 对要求严格交替的 provider，mapper 负责合并或插入；本 ADR 不引入
  `requiresAlternation` 能力，直到有实际 provider 需要（避免无调用路径的配置）。
- tail 紧跟 `tool` 或 `user` 历史时都保持一条独立的 user 消息；不修改历史消息内容，
  否则 Validator 的 transcript 一致性检查会失败。

### 5. Host Prompt 约束

`ContextPromptSource.systemPrompt` 应在整个 Session 内逐字节稳定：

- 不要依赖 `focus`（它每次调用可能变化）；
- 尽量不要依赖 `profile.mode`；
- 人格、身份、证据规则、输出格式放 system；Run 状态与模式说明放 tail。

F1 的组合层测试将验证同一 Session 中两种心智得到相同的 systemPrompt 字节。

### 6. 记忆与可复现性

- tail 不在 transcript 中，但 `ContextBuildTrace.cache` 记录 tail 的哈希；请求消息本身
  仍可由 trace 的 chosen entries 与 selection 证据重建。
- C0 的 `trace.cache` 继续工作：分段顺序为 `model → system1 → system2 → tools →
  history[] → tail`。C1 删除了 `system3` 分段；C0 的证据文档保留历史归因。

### 7. 对既有 ADR 的修订

- **ADR 0005 §2 Assemble**：System / Runtime / Dynamic / History 的顺序修订为
  System / Runtime / History / Tail。Dynamic 不再是独立 system 消息。
- **ADR 0017 Consequences**：投影改写仍然会改变历史消息内容；新布局下这只会影响
  历史段本身，不会因动态上下文变化而额外失效。C4 的投影粘性规则另行修订。

### 8. 历史窗口与 tail 预算（C2）

- **块对齐与滞回。** 历史使用高水位 H（`maxHistoryMessages`）与低水位 L
  （`historyRetainMessages`）。窗口起点由 transcript 序号确定性计算：
  `total ≤ H` 时从 anchor 开始；否则起点按 `H-L` 的块推进，块内保持不变，
  首次越界保留 L 条消息。低水位最低为 1，保证窗口至少能读到最新一条消息；
  起点还会钳制到最后一条，避免空窗口。Active Context 的条目计入同一水位；
  请求构建与投影计划使用同一个 `resolveWatermarks`。
- **组完整性与当前 turn。** 起点落在工具组中间时只向前回退到该组的 assistant
  消息；缺少当前 user 输入时按窗口大小回退。如果窗口起点落在当前 Turn 的连续
  消息中，读取延伸至该段起点，以保留当前 Turn 的工具证据（也适用于定时和事件
  触发的 Turn）。回退均以 anchor 为下界；当前 Turn 仍受 token 预算约束。
- **独立 tail 预算。** `tailBudgetRatio`（默认 0.35）把 tail 的动态条目
  （focus、trigger、signals、retrieval）与历史分开预算；工具 guidance 位于
  `system2` 并计入 fixed 预算（不再占用 tail 预算）。历史预算固定为
  `total - fixed - pinned - tail 份额`，不随检索大小变化；检索放不下时自己报告
  `over_limit`，不得挤掉历史组。focus 与 trigger 仍是强制内容。
- **compaction 对齐。** compaction 继续在完整组边界上切分；其 anchor 之后的新
  窗口按同一水位公式计算，通常 `total ≤ H`，不会紧接一次窗口滑动。
- **裁剪点的记录。** 条数窗口仍从序号与水位确定性重算，不写入 Active Context；
  trace 的 `unreadHistory` 记录实际起点。token 裁剪的滞回边界由
  [ADR 0031](0031-token-hysteresis-for-history.md) 记录在 Session 内存中：边界存在
  时从上次起点恢复，缺失/过期/恢复后第一次构建从计数窗口内重新裁到低水位。因此
  “相同输入得到相同选择”限定为相同输入加相同边界状态；不同进程或 LRU 淘汰后可能
  不同，回退规则本身是确定性的。
- **指标说明。** 本布局下每次调用的未缓存部分包含「首次出现的新增历史 + 尾段」。
  实测水位敏感度：deliberate 80/56 时普通 Run 内调用 88.0%，100/70 时 90.0%，
  120/84 时 90.6%；全量均值还受 fast 窗口和一次性事件影响。是否提高默认水位或
  调整指标口径由负责人决定（证据文档 §6.3–§6.4）。

### 9. 工具列表稳定化（C3）

- **Session 内单调加载（方案 a）。** `createToolDisclosureController` 维护
  Session 组合生命周期内的 `sessionActive` 与 `sessionRetired`。新的 Run 以之前
  各个 Run 的已加载包为起点。Preload 是 Run 起点的默认集合：只要包尚未 active
  且未被 retired，每个 Run 都会重试；成功加载后由 `sessionActive` 保持。
  显式 unload 会把包标记为 retired，之后的 preload 不会把它重新带回。包版本
  变化或工具不可用时，在 Run 边界丢弃并写入 diagnostics；包超出当前 Run 的
  `runLimits` 时只跳过本次 Run，保留在 `sessionActive` 中，等待预算更大的
  Run。还原（restore）会创建新的组合，内存中的 retired / active 状态不跨进程
  持久化，这是当前限制。
- **包诊断。** 恢复、preload、显式 unload 都通过同一套检查与预算试算；预算耗尽
  是诊断性跳过，其他配置错误照常抛出。
- **追加顺序。** provider 可见的工具定义顺序为「常驻工具（调用方给的顺序）
  → 包按首次加载顺序 → 包内 manifest 顺序」。`ToolRegistry.definitions()` 默认
  仍按名字排序以保持既有契约；`definitions({ order: "registration" })` 暴露
  注册顺序，工具披露快照使用后者。新加载的包只会追加到末尾，不会重排已有工具。
- **guidance 顺序。** 已加载包的 guidance 按加载顺序拼接，与工具顺序一致。
- **schema 规范化。** 注册时递归排序 `parameters` 的对象键，并去掉描述首尾
  空白，使等价的字面量产生相同字节。数组顺序保持不变。
- **归因。** 缓存指纹新增 `toolNames` 与
  `toolsChange: "append" | "reorder" | "modify" | "change"`。`append` 扩展旧
  列表；`modify` 名字与顺序不变但定义内容变化；`reorder` 名字集合相同但顺序
  变化；`change` 是增删/替换。方案 a 下加载或卸载带 `quickGuide` 的工具包会同步更新
  `system2`（`Tool guidance`）与 `tools`，首个变化段为 `system2`（若无 guidance 变化
  则为 `tools`）；稳态调用下两者均稳定命中前缀缓存。
- **工具集变化的可观察性。** 每次 Model Call 的 `trace.cache.previous`
  记录 tools 变化及分类，作为「工具集变更」的 trace 证据。当前 adapter
  registry 只在激活/停用时注册或注销工具，没有运行中的 capability 刷新路径；
  激活本身是显式宿主操作，因此没有额外的 Run 边界延迟层。compaction 触发的
  重排也未实现：超过 `maxVisibleTools` / `maxActivePackages` 时加载会被拒绝，
  Agent 需要显式 unload。
- **验收口径说明。** 任务卡写「首个不同的段不再是 tools」并允许「方案 a 下
  出现在 tools 末尾」。实现保留 `tools` 作为首个不同段，同时用 append 归因
  证明没有重排；provider 的前缀缓存仍会在 tools 追加处断开，这是方案 a 的
  已知代价。

### 10. 投影粘性（C4）

- **首次决策。** Session 组合维护一个上限 256 的 LRU
  `ContextProjectionDecisionStore`（`get` 会提升最近使用），以 message id 记录
  第一次可投影时的条目。之后的构建优先复用该决定：reference 不会翻成
  distilled，distilled 保留当时的 findings/constraints/uncertainties。
- **渲染与校验分离。** distilled 信封不再渲染 `workspaceRevision`；revision
  只保留在计划条目中供可信 verifier 绑定。复用决定时把 distilled 或页面条目
  的 `workspaceRevision` 刷新为当前 workspace revision，渲染字节不变。页面
  reference 也带 revision，必须刷新，否则下一次构建会被 verifier 拒绝。
- **共享结论校验。** finding/constraint/uncertainty 与 evidence 的匹配规则由
  `context-state/projection-conclusions.ts` 统一提供，verifier 与粘性决策
  共用同一实现。
- **失效回退。** 复用前按 verifier 的同一规则复核：workspace 必须是活动
  workspace；非页面投影必须是 release candidate；页面 coverage 必须仍覆盖；
  所有保留的 finding/constraint/uncertainty 必须仍在 workspace 中。任一条不
  满足就重新计算，并覆盖旧决定。
- **范围。** 决定只存在于当前组合内存；Session 还原会重建组合，首次请求可能
  重新决定一次。决策在构建计划时产生（早于历史选择），因此一个从未进入最终
  请求的消息也可能先冻结一个决定。这两点都记录为限制。
- **验证。** `test/runtime/projection-plan.test.ts` 覆盖 distilled 跨 revision
  稳定、reference 不翻转、workspace 消失、release 撤销、finding 被移除和页面
  coverage 撤销；runtime 测试断言 workspace 提交后历史信封保持 reference。

### 11. 检索快照（C5）

- **每 Run 一次检索。** Context Engine 以 `sessionId + runId + 序列化后的
  retrievalPlan` 为键缓存检索结果，上限 64 条 LRU。同一 Run 的后续 Model Call
  复用快照；新 Run 或不同 plan 重新检索。Run 内新信息只通过 Agent 自己的工具
  结果进入历史（append-only）。
- **可观察性。** `ContextBuildTrace.retrievalSnapshotStatus` 标记
  `fresh` / `reused`；空 plan 不产生状态。`context_build` metric fact 增加
  `retrievalFresh` / `retrievalReused` 计数。快照本身不进入 provider 请求。
- **成功构建才定义快照。** 检索发生在构建早期，但只有构建成功返回时才写入
  快照；失败、取消或 compaction 重试不会冻结部分结果。空 plan 不缓存。
- **tail 内稳定性。** 检索条目缓存后，Run 内仍会按当次 tail 预算重新裁剪；
  focus/trigger/open executions 增长可能挤掉检索条目。这属于 tail 动态内容，
  不是重新检索；检索源本身不变。
- **仍然每次重建的部分。** open executions、focus、trigger 与 signals 仍在
  tail 中按调用重建；只有检索结果被固定（静态的 tool guidance 位于 `system2`）。
- **已知代价。** transcript 搜索等依赖会话内容变化的结果在同一个 Run 内不会
  刷新；这是有意为之，避免检索结果在 Run 内改变 tail 的前缀之外还改变知识来源。
  C1-5 的 A/B 场景需要覆盖「Run 内世界变化，Agent 仍主动查询」的情况。
- **范围。** 快照缓存在 Engine 实例内，不写入 Session；引擎重启后重新检索。
  plan 的 JSON 键序必须稳定（运行时每个 Run 只构造一次）。

### 12. Provider 与心智策略（C6）

- **可选的 provider 缓存字段。** OpenAI 兼容 provider 增加
  `promptCache.key` / `promptCache.user`，默认关闭。开启时 `prompt_cache_key`
  由 `sessionId:model:thinking|plain` 派生，`user` 使用 session id。thinking
  状态取 `request.reasoning ?? defaultReasoning`，与 mapper 一致；请求缺少
  session id 时两者都省略。provider 的 `capabilities` 声明配置允许发送的字段；
  请求级省略仍可能发生。默认关闭是因为并非所有 OpenAI 兼容端点接受这些字段；
  DeepSeek 冒烟保持关闭。示例运行器可用 `LUDENS_PROMPT_CACHE_KEY` /
  `LUDENS_PROMPT_CACHE_USER` 开启。
- **token 估算校准。** `context/token-calibration.ts` 按 Session 维护
  provider-reported / **unscaled base estimate** 的滑动平均因子，初始 1，
  范围 `[minFactor, maxFactor]`（默认 `[0.5, 4]`），双向校正高估与低估，
  只对 ≥1000 reported、≥500 estimated 的调用采样，最多 64 个 Session（LRU）。
  Engine 在每次 build 用 `scaleTokenEstimator` 缩放选择与预算估算；compaction
  与摘要仍使用基础 estimator。
  `ContextBuildTrace.tokenCalibration` 记录非 1 的因子与基础估算总量；
  provider 报告值仍由 model usage 保存。校准器可选参数（上限、平滑、阈值）是
  测试与宿主注入接缝，运行时使用默认值。
- **校准的接线。** Engine 在组装后用**基础 estimator**重新计算请求估算总量并
  写入请求 metadata `estimatedInputTokens`（不进入 wire request，也不进入缓存
  指纹）；runtime 通过 `wrapModelProvider` 的 `onUsage` 观察 provider usage。
  只有成功的模型调用会更新因子；观察者异常不影响调用。若把已缩放的估算写回，
  因子会把自身反馈进比率并收敛到真实比率的平方根，因此必须使用基础估算。
- **advisor 归因。** `context_build` counts 增加 `cacheBreak_<segment>`；
  `none` 不计入 break 总数。advisor 在非 tail 段占全部实际 break 的 ≥50% 时
  给出 `cache_break_attribution` 建议。它只面向开发/运维诊断，不进入 Agent
  prompt。`model` 段变化（心智切换）也计入 break 与主导判断；若它主导，建议会
  提示同时检查模型/心智配置与 provider 缓存独立性，而不是只按工具或历史归因。
- **心智与模型。** fast/deliberate 若使用不同模型，缓存相互独立；同一模型只
  切换 thinking 时，本实现把 thinking 纳入 `prompt_cache_key`，不假设 provider
  共享缓存。是否共享需按 provider 实测；F3 尚未开始，档案配置说明中记录这一
  结论的后续项已登记在 C6 记录中。
- **Anthropic。** 本批没有新增 Anthropic provider，`cache_control` 断点留到
  新增该 provider 时实现。

## Alternatives Considered

- **保持旧布局，只在 system3 内稳定排序**：动态内容每次变化仍会破坏历史缓存；
  无法达到目标。
- **把动态内容留在 system3，同时把历史放在它之前**：需要 provider 支持非连续段缓存；
  当前 provider 不支持。
- **把 tail 合并进最后一条 user 历史消息**：会修改 transcript 副本，违反 Validator
  一致性，也无法保持 tail 的临时语义。
- **让 host 自行拼装 tail**：会把缓存顺序知识分散到宿主；保持 P3 统一负责。

## Consequences

- 动态内容变化不再破坏 system/tools/history 前缀；Run 起点与 workspace 提交的缓存
  损失显著下降（见证据文档）。
- tail 本身每次调用都不在缓存前缀内；当动态内容本来稳定时，旧布局反而能把动态内容
  计入前缀。这是设计上的权衡：AGENTS.md §5 与 B1 的前提是动态内容频繁变化。
- history 窗口滑动仍是主要剩余损失；C2 用块对齐与滞回处理。
- 工具包加载仍改变 `system2`（`Tool guidance`）与 `tools` 段；C3 处理工具列表稳定化。
- 严格角色交替 provider 需要 mapper 适配，当前未实现。
- 临时 tail 不进入 transcript；管理员若需要完整复现，需要 F4 的 Run 详情按 trace 重建。
- **Agent 反馈质量风险**：动态内容从「历史之前的 system」移到「历史之后的 user」，
  模型对同样事实的注意力可能变化；同时 tail 的定界文本与 user 角色可能被误读为
  操作员指令。验证方法是 C1-5 的 A/B（无效输出率不得上升超过 2 个百分点、证据引用率
  不得下降）与 F1 后的 gridworld 复测；不合格时调整 tail 的格式或回退布局，而不是
  接受质量下降。
- `system2` 的固定预算通过 `estimateRuntimeMessageTokens` 精确计算组合后的
  `runtimeInstructions` 与 `Tool guidance`（含分隔与标题），与最终组装结果一致。

## Validation

- `packages/core/test/context/assembler.test.ts`：消息顺序、tail 定界、不可信区段、
  空段省略、guidance 合并进 `system2`、输入校验。
- `packages/core/test/context/engine.test.ts`：goal/execution 事实进入 tail，
  guidance 进入 `system2`，空 runtime instructions 时 guidance 独立成 `system2`。
- `packages/core/test/context/cache-layout.test.ts`：focus 变化的首个不同段为
  `tail`，guidance 变化为 `system2`，历史追加仍为 `history@k`，模型/thinking 变化为 `model`。
- `packages/core/test/agent/context-request-builder.test.ts`：guidance 稳定位于
  `system2`，不随每次调用重复进入未缓存的 tail。
- `packages/core/test/runtime/*`：workspace、projection、tool disclosure 的动态内容
  断言改为从包含 `<runtime_context>` 的 tail 消息读取，全部通过。
- C0-3 离线回放与 C0-4 真实 DeepSeek 冒烟在 C1 后重跑；结果记录在
  `docs/tasks/framework-integration/evidence/cache-baseline.md`。
- C1-5 的 A/B 质量对比与 F1 后的 gridworld 复测记录在同一证据文档；
  真实模型验证以 provider 报告值为准。

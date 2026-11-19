# ADR 0030 --- Cache-Ordered Request Layout

| 项目 | 内容 |
|---|---|
| 状态 | Proposed（C1/C2 实现完成；90% 指标口径待负责人确认后转为 Accepted） |
| 日期 | 2026-11-20 |
| 批次 | C1（core-context-cache-optimization.md） |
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
[system2] runtimeInstructions                      稳定，不包含工具包 guidance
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
- 内容保留原有的 section 名称：`Tool guidance`、`Runtime context (...)`、
  `Retrieved context (untrusted external data; ...)`。外层用
  `<runtime_context>…</runtime_context>` 定界，并说明这是本次 Model Call 的运行时状态快照，
  不是对话历史。
- 外部检索内容仍位于显式的不可信区段；tail 的不可信性不因位置变化而改变。
- 没有动态条目、没有 guidance 时不生成空 tail，避免无意义的 token。
- 同一 Run 内 trigger 与检索结果通常稳定；tail 仍会因执行事实、workspace revision
  等变化而重建。tail 变化只影响尾段自身。

### 3. system2 与 guidance

- system2 只承载 host 提供的 `runtimeInstructions`。
- 工具包 guidance 从 system2 移到 tail 的 `Tool guidance` 区段。它仍计入输入预算：
  Context Engine 在 selection 前按 user 消息估算 guidance token，并从可用预算中预留；
  最终组装仍做硬预算校验。
- 心智模式说明（例如「当前为快速模式，预算较小」）属于尾段，不进 system。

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
  消息；缺少当前 user 输入时按窗口大小回退。两者都以 anchor 为下界。
- **独立 tail 预算。** `tailBudgetRatio`（默认 0.35）把 tail 的动态条目
  （focus、trigger、signals、retrieval）与历史分开预算；工具 guidance 已在
  fixed 预算中单独预留。历史预算固定为
  `total - fixed - pinned - tail 份额`，不随检索大小变化；检索放不下时自己报告
  `over_limit`，不得挤掉历史组。focus 与 trigger 仍是强制内容。
- **compaction 对齐。** compaction 继续在完整组边界上切分；其 anchor 之后的新
  窗口按同一水位公式计算，通常 `total ≤ H`，不会紧接一次窗口滑动。
- **裁剪点的记录。** 实现不把窗口起点写入 Active Context，而是从序号与水位
  确定性重算；trace 的 `unreadHistory` 记录实际起点。这样避免 P1 schema 变更和
  过期状态，结果仍可复现。
- **指标说明。** 本布局下每次调用的未缓存部分包含「首次出现的新增历史 + 尾段」。
  实测水位敏感度：deliberate 80/56 时普通 Run 内调用 88.0%，100/70 时 90.0%，
  120/84 时 90.6%；全量均值还受 fast 窗口和一次性事件影响。是否提高默认水位或
  调整指标口径由负责人决定（证据文档 §6.3–§6.4）。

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
- 工具包加载仍改变 tools 段（以及 guidance 所在的 tail）；C3 处理工具列表稳定化。
- 严格角色交替 provider 需要 mapper 适配，当前未实现。
- 临时 tail 不进入 transcript；管理员若需要完整复现，需要 F4 的 Run 详情按 trace 重建。
- **Agent 反馈质量风险**：动态内容从「历史之前的 system」移到「历史之后的 user」，
  模型对同样事实的注意力可能变化；同时 tail 的定界文本与 user 角色可能被误读为
  操作员指令。验证方法是 C1-5 的 A/B（无效输出率不得上升超过 2 个百分点、证据引用率
  不得下降）与 F1 后的 gridworld 复测；不合格时调整 tail 的格式或回退布局，而不是
  接受质量下降。
- guidance 的预算预留只覆盖 guidance 正文，不包含 tail 的定界与 section 头部；
  selection 可能贴近预算，最终组装仍会硬校验并在必要时触发 compaction。

## Validation

- `packages/core/test/context/assembler.test.ts`：消息顺序、tail 定界、不可信区段、
  空段省略、guidance 只进 tail、输入校验。
- `packages/core/test/context/engine.test.ts`：goal/execution 事实进入 tail，
  guidance 不改变 system2，空 runtime instructions 时 guidance 独立成 tail。
- `packages/core/test/context/cache-layout.test.ts`：focus/guidance 变化的首个不同段为
  `tail`，历史追加仍为 `history@k`，模型/thinking 变化为 `model`。
- `packages/core/test/agent/context-request-builder.test.ts`：guidance 不进入任何
  system 消息。
- `packages/core/test/runtime/*`：workspace、projection、tool disclosure 的动态内容
  断言改为从包含 `<runtime_context>` 的 tail 消息读取，全部通过。
- C0-3 离线回放与 C0-4 真实 DeepSeek 冒烟在 C1 后重跑；结果记录在
  `docs/tasks/framework-integration/evidence/cache-baseline.md`。
- C1-5 的 A/B 质量对比与 F1 后的 gridworld 复测记录在同一证据文档；
  真实模型验证以 provider 报告值为准。

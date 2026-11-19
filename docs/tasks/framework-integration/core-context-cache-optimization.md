# Core 上下文与请求的缓存优化方案（C0–C6）

- 上级：[README.md](README.md)（决策 D10）
- 范围：只涉及 `@ludens/core` 的 context / agent / tool-packages / providers / metrics；不改变自主性边界，不删减 Agent 所需的证据和上下文（AGENTS.md §5）
- 基线：`integration/framework`（F0 之后）。执行顺序：F0 → **C0–C2** → F1（D10 已批准）。下文行号以 2026-11-19 的预合并树 `ludens-merge-preview@77238b2` 为准，开工时请重新核对
- 必需评审：每一阶段都要 `code-review`；C1、C3 改变请求结构，还需要 `codebase-design`；每次 prompt 结构变更后，按 AGENTS.md §5 同时检查**缓存行为**和 **Agent 反馈质量**

---

## 0. 结论先行

当前 core **每次模型调用都从零重建整个请求**。最终消息的顺序是：

```text
[system ①] host systemPrompt()
[system ②] runtimeInstructions() + "\n\n" + 工具包 guidance          ← 包加载或卸载时变化
[system ③] 动态上下文：focus(goal / workspace overview / open executions) + trigger + signals
           + Retrieved context(memory / knowledge / world / capability / transcript 搜索)   ← 几乎每次调用都会变化
[history ④] Active Context(compaction 摘要) + transcript 尾部（滑动窗口）           ← 窗口满后起点每次移动
tools: 按名字排序；包加载时按名字插入到中间                                       ← Run 内会变化
```

provider 的前缀缓存（DeepSeek 自动前缀缓存、OpenAI `cached_tokens`、Anthropic `cache_control`）只能命中**从头开始、逐字节相同**的前缀。现在的结构把变化最频繁的内容 ③ 放在了历史 ④ **之前**，所以几乎每次调用都只能命中 ①②，而最长、最稳定的历史部分反而命中不了。

按影响排序的破坏点：

| # | 破坏点 | 位置 | 影响 |
|---|---|---|---|
| B1 | 动态消息 ③ 位于历史之前：workspace revision 和概览、执行中的事实、**每次调用都重新检索**的结果 | `context/assembler.ts:187-219, 293-309`；`context/selector.ts:255-475`；`runtime/runtime.ts:5235-5250`；`context/context-engine.ts:451` | 每次调用都失去历史部分的缓存 |
| B2 | 历史使用按条数的滑动窗口（fast 20 条 / deliberate 80 条）；检索结果还会挤掉**最旧**的历史组 | `context/selector.ts:635-669, 714-734`；`context/tail.ts:29-34` | 窗口满了之后，每条新消息都让历史起点后移 |
| B3 | Run 内加载或卸载工具包：tools 数组按名字插入新工具，guidance 位于 system ② | `tool-packages/exposure.ts:278-283, 342-354, 393-398`；`tool-packages/controller.ts:417-456` | tools 和 system ② 同时变化，整个前缀失效 |
| B4 | 投影改写已经出现过的历史：distilled 信封中嵌入 `workspaceRevision`；reference → distilled 会翻转 | `context/projection.ts:456-560`（533-534）；`runtime/projection-plan.ts:236-459` | workspace 每提交一次，所有 distilled 工具消息都被改写 |
| B5 | 切换心智：模型、thinking、`max_tokens`、历史窗口、检索量都不同；如果 host prompt 读取 `profile.mode`，system ① 也会变 | `reasoning/profiles.ts:362-403`；`context/types.ts:52-66` | 跨 Run 的缓存基本不可复用 |
| B6 | compaction 改写历史开头（摘要以 assistant 消息出现，anchor 前移） | `context/compactor.ts:517-598` | 每次 compaction 发生一次，可以接受，但需要与 B2 对齐 |

已有的有利条件：

- prompt 文本中不包含 `Date.now`、UUID 或计数器；线上发送的消息只含 role 和 content；
- 工具排序确定；transcript 只追加；
- provider 已解析 `cached_tokens` 和 `prompt_cache_hit_tokens`，映射到 `usage.cacheReadTokens`，metrics 也有聚合和 advisor（`cache_low_hit`）。

**目标**：

- 同一 Run 内第 2 次及以后的模型调用：可缓存前缀 ≥ 90% 的输入 token；
- 同一 Session、同一心智的相邻 Run：≥ 70%；
- 在真实 provider 上验证（以 provider 报告的 cache-hit token 和实际费用为准，**不用**字符数估算）。

---

## 1. 目标请求布局

```text
┌─ 稳定段 S（整个 Session 逐字节不变；切换心智也不变）─────────────────────┐
│ [system] 框架身份 + 人格 + 证据规则 + 输出格式 + 工具使用规则             │
│ tools:  稳定的工具定义集合（C3）                                         │
├─ 历史段 H（只追加；起点按「块」推进，C2）────────────────────────────────┤
│ [assistant] compaction 摘要（只在 compaction 时变化）                    │
│ [user] 首个输入 …… [assistant] …… [tool] ……（投影一旦决定就不再改变，C4） │
├─ 尾段 T（每次调用重建，不写入 transcript）──────────────────────────────┤
│ [user] <runtime_context> 本次 Run 的 trigger / signals / focus / 执行中的事实 / │
│        workspace 概览 / 检索结果 / 工具包 guidance / 心智说明 </runtime_context> │
└──────────────────────────────────────────────────────────────────────────┘
```

原则：

1. **变化频率从前到后递增**：S（不变）→ H（只追加）→ T（每次都变）。
2. 尾段 T 是**临时（ephemeral）**的：每次调用都放在最后，不写入 transcript，所以不会把历史弄脏。上下文 trace 照常记录每个条目的来源和 token。
3. 这与 AGENTS.md §5「system 放稳定内容，变化的观察放 user message」的要求一致。
4. 注意 provider 差异：部分 OpenAI 兼容服务要求消息以 user 结尾，或者不允许连续两条 user。T 一般是最后一条 user，如果紧跟在 tool 结果之后，需要满足各 provider 的角色交替规则（C1 中按 provider 能力处理，见 §3 C1-3）。

---

## 2. 阶段总览

| 阶段 | 内容 | 是否改变模型可见的结构 | 需要审批 | 依赖 |
|---|---|---|---|---|
| **C0** | 度量：前缀指纹、缓存破坏归因、离线回放基准、记录 miss / write token | 否 | 否 | — |
| **C1** | 把动态上下文移到尾段 T（临时 user 消息）；system ② 只保留稳定说明 | **是** | **是**（新 ADR 0030，修订 ADR 0005 / 0017 的组装顺序） | C0 |
| **C2** | 历史窗口改为块对齐和滞回；检索不再挤掉历史；compaction 与窗口对齐 | 是（历史裁剪点） | 是（并入 ADR 0030） | C0 |
| **C3** | 工具列表稳定化：包在 Session 内单调加载、新工具追加到末尾或使用固定全集、schema 键规范化、guidance 移到 T | 是 | 是 | C1 |
| **C4** | 投影粘性：去掉信封中的 `workspaceRevision`；投影只在首次出现时决定 | 是（历史内容） | 是（修订 ADR 0017） | C0 |
| **C5** | 检索快照：每个 Run 检索一次；Run 内的更新只通过工具结果进入 | 是 | 是 | C1 |
| **C6** | provider 侧：`prompt_cache_key` / `user`、Anthropic `cache_control` 断点（如增加该 provider）、按心智设计模型和缓存策略、用真实 token 校准估算器 | 否 / 视 provider 而定 | 部分 | C1–C3 |

建议顺序：`C0 → C1 → C2 → C4 → C3 → C5 → C6`。C0 必须最先完成：没有度量，后面每一步都无法证明有效。

---

## 3. 分阶段任务卡

### C0 — 度量与归因（不改变行为）

**C0-1 请求前缀指纹**

- 在 `context-engine` 产出最终请求之后（`assembleContext` 之后）计算分段指纹：`sha256(canonical(system[]))`、`sha256(canonical(tools))`、历史段每条消息的滚动哈希、尾段哈希。
- 写入现有 trace（`context:build_after` 的 payload 或 metrics fact），**不进入 prompt**。
- 新增派生指标「与上次调用的最长公共前缀（字节 / 估算 token）」以及「首个不同的段」（`system1 | system2 | system3 | tools | history@k | tail`）。

**C0-2 provider usage 补全**

- `promptCacheMissTokens` 目前只放在 `metadata.extensions` 中。改为进入 `usage`（新增可选字段 `cacheMissTokens`、`cacheWriteTokens`），并在 `metrics/collector.ts:446-458` 中聚合。
- 测试 fixture 复用 `test/fixtures/deepseek/cache-usage-response.json`。

**C0-3 离线回放基准 `bench/cache-replay.ts`**

- 由于 C0–C2 在 F1 之前执行（D10），基准**只依赖 core 自己的测试设施**：脚本化 ModelProvider + core 现有的受控适配器 fixture（`packages/core/test/fixtures/durable-controlled-adapter.ts`、`live-skill-composition.ts`）或 `examples/mind-runtime/cognition.ts` 的组合。F1 完成后，再在 gridworld 上补跑一遍。用它们跑固定剧本：一个 Run 内 6 次调用 × 10 个 Run，包含加载工具包、workspace 提交、执行完成通知和一次 compaction。
- 输出每次调用的「理论可缓存前缀比例」（来自 C0-1）。这是 C1–C5 的**回归基线**，结果写入 `docs/tasks/framework-integration/evidence/cache-baseline.md`。

**C0-4 真实 provider 冒烟**

- 用同一剧本走真实 DeepSeek（或其他 OpenAI 兼容服务），记录 provider 报告的 hit / miss token 和费用，验证 C0-3 的理论值与实际值的偏差。

验收：基线报告中能指出 B1–B6 各自损失了多少 token。
测试 seam：`engine.buildRequest` 的 trace 输出；collector 的聚合结果。

### C1 — 动态上下文移到尾段（ADR 0030）

**C1-1 ADR 0030「Cache-Ordered Request Layout」**

- 写明 §1 的布局、临时尾段的语义（不进入 transcript，但进入 trace）、对 ADR 0005（Context Engine）和 ADR 0017（projection）组装顺序的修订、备选方案（保持现状；在 system ③ 内做稳定排序，但这仍会破坏历史缓存）、对 Agent 反馈质量的风险和验证方法。

**C1-2 assembler 改造**

- `assembleContext` 的输出改为 `[system 稳定] + history + [user: tail]`。
- `renderDynamicContext` 的内容整体移入 tail。section 名保留（`Runtime context` / `Retrieved context (untrusted …)`），外层用一个明确的定界块包起来，并说明「这是本次调用时的运行时状态快照」。
- system ② 只保留稳定的 `runtimeInstructions`。工具包 guidance 移入 tail（C3 之前先这样做）。
- `focus.goal`、workspace 概览、执行中的事实、trigger、signals、检索结果全部进入 tail。

**C1-3 provider 角色兼容**

- 当 tail 紧跟在 `tool` 消息之后：OpenAI 兼容格式允许 tool 之后接 user，直接放即可；对要求严格交替的 provider，在 provider 能力声明中加入 `requiresAlternation`，由 mapper 处理（把 tail 合并进最后一条 user，或者在 tool 结果后追加）。这是 mapper 的职责，assembler 保持中性。

**C1-4 host prompt 约束**

- `ContextPromptSource.systemPrompt(input)` 的文档中注明：为了缓存，不应依赖 `focus`；尽量不依赖 `profile.mode`。
- 给 composition（F1 §2.5）加一个测试：同一 Session 中，两种心智得到的 systemPrompt 字节相同。
- 心智相关的说明（例如「你现在处于快速模式，预算较小」）放进 tail。

**C1-5 质量回归**

- AGENTS.md §5 要求检查 Agent 反馈质量。对一组固定场景（5–10 个，基于 core 的受控适配器 fixture；F1 完成后在 gridworld 上复测）用真实模型做 A/B：比较任务相关工具调用的正确率、无效输出率和证据引用率。
- 结果写入 evidence。质量下降超过阈值（例如无效输出率增加 2 个百分点以上）时，不合入，先调整 tail 的格式。

验收：

- C0-3 基准中，Run 内第 2 次及以后调用的可缓存前缀 ≥ 85%（C2 完成前历史窗口仍会滑动，所以先不要求 90%）；
- 现有 context 测试全部按新顺序更新，并新增「Run 内连续两次调用，system 与历史段字节相同」的测试。

测试 seam：`engine.buildRequest`（公开）+ `assembleContext` 的输出。

### C2 — 历史窗口的块对齐与滞回

**C2-1 滞回裁剪**

- 当前做法：保留最新的 `maxHistoryMessages` 条（`selector.ts:635-669`）。
- 改为：设置高水位 `H` 和低水位 `L`（例如 deliberate 80 / 56，fast 20 / 12）。历史不超过 H 时**不裁剪**；超过 H 时一次性裁到 L。这样每 `H-L` 条新消息才移动一次起点。
- 裁剪点必须落在完整的消息组边界上（`groupMessages`），不能拆开 assistant tool_call 和它的 tool 结果。
- 裁剪点要可复现：根据 transcript 序号和水位计算得出，并记录在 Active Context 中，不依赖本次检索结果的大小。

**C2-2 检索不挤占历史**

- 当前检索结果会挤掉最旧的历史组（`selector.ts:714-734`）。改为：历史与 tail 分别有独立预算（`maxInputTokens` 按比例划分，比例写入 context profile）。tail 超出预算时**裁剪 tail 本身**（按现有的 importance / freshness 排序），不动历史。
- 如果总预算仍然不够，就触发 compaction（这是唯一允许改写历史开头的路径）。

**C2-3 compaction 对齐**

- compaction 的 anchor 前移与 C2-1 的块边界对齐，避免在 compaction 之后紧接着又因窗口滑动再次失效。

验收：C0-3 基准中，Run 内第 2 次及以后调用 ≥ 90%；跨 Run（同一心智）≥ 60%。

### C3 — 工具列表稳定化

可选方案（C3-1 中按度量结果选择，并写入 ADR 0030）：

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **a. Session 内单调加载**（推荐先做） | 包加载后在整个 Session 中保持（不在 Run 开始时回退到 preload）；新工具**追加到末尾**（按加载顺序，而不是按名字插入）；只有显式 unload 或 compaction 时才重排 | 改动小；tools 只会追加 | tools 数组会慢慢变大；某些 provider 把 tools 放在 system 前面序列化，追加也会让后面的部分失效。需要按 provider 实测 |
| b. 固定全集 + 按需说明 | tools 数组从 Session 开始就包含全部可用工具，但描述很短（name + 一句话）；详细 schema 通过 `tool_package__read` 按需获取 | tools 完全不变 | 初始 token 较多；参数校验仍需完整 schema（只在 dispatcher 侧做） |
| c. 元工具 | 只暴露少量常驻工具和一个 `tool__invoke(name, args)` | tools 极度稳定 | 模型的工具调用质量可能下降；需要 A/B |

公共改动：

- **schema 键规范化**：注册时对 `parameters` 做 canonical 键排序（深度排序），描述去掉首尾空白（`tools/registry.ts:249-255`）。
- **guidance 稳定化**：已加载包的 guidance 按加载顺序拼接（不按 id 排序），放在 tail（C1 已移出 system）。
- **适配器能力刷新**导致的注册或注销（`extensions/adapter-registry.ts:462, 812`）：只在 Run 边界生效，并在 trace 中记录为一次「工具集变更」事件。

验收：C0-3 基准中，加载工具包之后的下一次调用，首个不同的段不再是 `tools` 或 `system2`（方案 a 下允许出现在 tools 末尾）。

### C4 — 投影粘性

- 从 distilled 信封的**内容**中去掉 `workspaceRevision`（`projection.ts:533-534`），改为放在 trace 或 metadata 中。如果模型确实需要知道是哪个版本，就在 tail 中给出当前 revision。
- 投影决定**只在消息首次进入请求时做一次**，并记录到 Active Context 中（`messageId → projection kind + envelope hash`）。之后不再因为 workspace 发布而把 reference 翻成 distilled。翻转只允许在 compaction 时一起进行。
- 必须同步修订 ADR 0017 第 114–117 行（「A first projection can change the request prefix …」），写明新的粘性规则。
- 验收：C0-3 基准中，workspace 提交不再导致历史段中任何一条消息的哈希变化。

### C5 — 检索快照

- 现在每次模型调用都会重新检索（`context-engine.ts:451`）。改为：每个 Run 开始时检索一次，结果作为 tail 的「检索」部分，在 Run 内保持不变。
- Run 内的新信息通过 Agent 自己的工具调用（`resource__query` 等）进入历史，这本来就是只追加的。
- 例外：执行中的事实（open executions）变化很快，仍然每次重建，但它位于 tail，只影响 tail。
- 验收：Run 内 tail 中检索段的哈希不变；上下文 trace 显示每个 Run 只有一次检索。注意：这会减少「被动获得的新信息」。C1-5 的 A/B 场景要覆盖「Run 内世界发生变化」的情况，确认 Agent 仍会主动查询。

### C6 — provider 与心智策略

- **OpenAI 兼容**：可选的 `prompt_cache_key`（按 Session 加心智）与 `user` 字段（`openai-compatible-provider.ts:407-433`）；能力声明中加入 `supportsPromptCacheKey`。
- **Anthropic**（如果新增 provider）：在 S 段末尾和历史最后一条消息上放 `cache_control` 断点（最多 4 个）。断点位置由 assembler 给出段边界，mapper 负责放置。
- **心智与模型**：
  - 如果 fast 和 deliberate 用**同一个模型**、只是 thinking 开关不同，那么在 S 段相同的前提下，跨心智可能共享缓存（需要按 provider 实测，DeepSeek 的 thinking 模式可能单独计算）；
  - 如果用不同模型，各自的缓存相互独立，此时要保证**同一心智内**跨 Run 的稳定；
  - 结论写进档案配置的说明（F3 §2.1）。
- **token 估算校准**：`context/token-estimator.ts:15-26` 是字符类启发式。用 provider 报告的 `prompt_tokens` 回写一个按 Session 的校准系数（滑动平均），供预算判断使用；trace 同时保留估算值和报告值。不引入 tokenizer 依赖（可以作为可选项）。
- **advisor**：`metrics/advisor.ts:190-214` 增加 `cache_break_attribution` 建议（基于 C0-1 的首个不同段）。它只是给开发者和运维的诊断，**不进入 Agent 的 prompt**。

---

## 4. 测试要求（所有阶段）

- 表驱动的**前缀稳定性测试**（新增 `test/context/cache-layout.test.ts`），每条用例写明场景和期望的「首个不同段」：

| 场景 | 期望首个不同的段 |
|---|---|
| Run 内第 2 次调用，无工具包变化 | `tail` |
| Run 内 workspace 提交 | `tail` |
| Run 内加载工具包（方案 a） | `tools` 的末尾，或 `tail` |
| 跨 Run，同一心智，历史未超过 H | `history` 末尾之后，即 `tail` |
| 历史超过 H 被裁到 L | `history@0`（每 H-L 条消息才出现一次） |
| compaction | `history@0` |
| 切换心智（同一模型） | `tail`（system 和 tools 不变） |

- 期望值都来自布局规范本身（§1），不用实现逻辑重新计算。
- 覆盖率：新增和修改的模块达到行和函数 100%、分支 ≥ 95%。
- 每个阶段结束时更新 `evidence/cache-baseline.md` 的对比表：理论可缓存比例 + 真实 provider 的 hit / miss token + 费用。

## 5. 风险

| 风险 | 处理 |
|---|---|
| 动态上下文移到末尾后，模型对目标和状态的注意力发生变化 | 末尾位置通常更受关注；仍然要 C1-5 A/B 验证，不合格就不合入 |
| 临时 tail 不进入 transcript，导致事后无法复现模型看到的内容 | trace 记录 tail 的完整哈希和各条目；F4 的 Run 详情可以按需重建 |
| 滞回窗口让单次请求平均更长（最多 H 条） | 按 token 计算：缓存命中的 token 价格远低于未命中，以真实费用为准 |
| Session 内单调加载让 tools 越来越多 | 加上限：超过 N 个包时，在下一次 compaction 时重排，并记录为一次工具集变更 |
| 只用字符数估算效果 | 禁止。验收必须使用 provider 报告的 token 和费用（AGENTS.md §5） |

---

## 6. 实施批次与进度

执行顺序依据 [README.md](README.md) §4 与决策 D10：`F0 → C0–C2 → F1`。C3–C6 在 F1 之后按度量结果安排，本文件暂不排期。

| 批次 | 范围 | 状态 | 提交 |
|---|---|---|---|
| C0 | 度量与归因（C0-1 ~ C0-4） | 完成 | 本批提交 |
| C1 | 动态上下文移到尾段 + ADR 0030 | 完成（≥85% 待 C2 复核） | 本批提交 |
| C2 | 历史窗口块对齐与滞回；检索不挤占历史 | 完成（90% 指标口径待确认） | 本批提交 |

### C0 — 度量与归因

**修改**

- `src/context/cache-fingerprint.ts`（新增）：provider 可见字段的分段 SHA-256 指纹、与同一 Session 上次请求的逐段比较、可缓存前缀的 token 与字节数、首个不同段。分段顺序为 `model → system1 → system2 → system3 → tools → history[]`；`model` 覆盖模型名与显式 thinking 模式（用于 B5 归因）。工具 schema 保留插入顺序（与序列化一致）；本地 id、时间戳、metadata 不参与。比较以完整消息/段为单位，因此结果是实际命中率的保守下界；字节数是本实现的规范化序列化长度，不是 provider wire 编码。
  - C0 阶段尚未引入尾段：动态内容仍在 `system3`，`tail` 段在 C1 增加。这是执行顺序（C0 在 C1 之前）带来的差异，已在证据文档中说明。
- `src/context/assembler.ts`、`src/context/types.ts`：`ContextAssemblyResult.layout` 记录 `system1/system2/system3/historyStart/historyEnd` 边界（`tail` 由 C1 引入）；`ContextBuildTrace.cache` 记录分段指纹、`previous.firstDivergent`（含 `history@k`）、`commonPrefixTokens`、`cacheablePrefixTokens`、`cacheablePrefixRatio`。
- `src/context/context-engine.ts`：每个 Context Engine 实例按 Session 保存上一次请求的指纹（上限 64 个 Session，按最近使用淘汰），在组装成功后写入 trace；失败或超预算的 build 不更新基线。trace 不进入 provider 请求。
- `src/hooks/wrappers.ts`：`context_build` metric fact 增加 `estimatedCacheablePrefixTokens` 计数；`context:build_after` payload 的 `ContextBuildValue` 增加可选的 `estimatedCacheablePrefixTokens`、`cacheBreak`（首个不同段）与 `cacheBreakIndex`（`history@k` 的 k），由 Hook manager 的白名单校验。它们都只用于诊断，不进入 prompt。
- C0-2：`TokenUsage` 新增 `cacheMissTokens`、`cacheWriteTokens`；DeepSeek/OpenAI 兼容 mapper 把 `prompt_cache_miss_tokens` 从 `metadata.extensions` 移入 `usage.cacheMissTokens`；hook 校验、usage 复制、collector 归一化与聚合同步；`UsageAggregate` 新增 miss/write 的 token 与调用数。当前没有 provider 上报 cache-write token，该字段由 C6 的 Anthropic 路径写入。
- C0-3：`bench/cache-replay.ts`（新增）与 `npm run bench:cache`。固定剧本：10 个 Run × 6 次调用，包含工具包加载（同时改变 guidance）、两次 workspace revision、一次 mindset 切换、一次 compaction、每次 build 的 memory 检索。
  - 剧本运行在 Context Engine 上而非完整 Runtime。理由：它直接测量 Runtime 最终提交的同一份 `assembleContext` 输出；受控适配器 + ModelProvider 的组合回放按任务卡要求留到 F1 之后的 gridworld 复测。
  - `tsconfig.json` 的 `include` 增加 `bench`，使 `npm run typecheck` 覆盖脚本。
- C0-4：`bench/cache-smoke.ts`（新增）。从 `DEEPSEEK_API_KEY` 读取密钥且从不打印；发送 12 次真实调用，并列记录离线预测与 provider 报告的 hit/miss token；可选单价由环境变量提供，未提供时不计算费用。

**测试 seam**

- `engine.buildRequest`：`trace.cache` 的分段与比较结果；
- `createMetricsCollector`：usage 聚合；
- `fromOpenAiChatResponse`：usage 映射；
- `assembleContext`：`layout` 边界。

**验证**

- 聚焦测试（context / providers / metrics / hooks）：通过。
- `npm test`：2080 通过（F0 基线 2070 + 本批新增 10）。
- `npm run typecheck`：通过（含 `bench`）。
- 新模块覆盖率：`cache-fingerprint.ts` 行 100% / 函数 100% / 分支 98.44%；未覆盖的防御分支是 `totalTokens === 0`（Context Engine 总会有 system 消息，公开 seam 不可达）。Session 指纹的 64 项上限与淘汰路径由专项测试覆盖。
- 基线报告：[evidence/cache-baseline.md](evidence/cache-baseline.md)。Run 内第 2 次及以后平均 71.4%，跨 Run 首次 1.8%；B1/B2/B3/B5/B6 已归因，B4（projection）未覆盖，留待 F1 后的 runtime 回放。
- C0-4：使用 `E:/LudensAgent/ludens-terminal/.env` 的 `DEEPSEEK_API_KEY` 执行了 12 次 `deepseek-chat` 调用（密钥未写入日志或文档）。provider 报告 input 9,069 / hit 4,992 / miss 4,077 / output 694；Call 2+ 实际命中率均值 58.7%，离线预测 71.1%。偏差来源是 provider 按 256 token 块统计命中、tokenizer 与启发式估算差异，以及 B2 的窗口滑动。费用因未提供单价未计算（token 已记录，可用账户价目表换算）。

**评审（code-review，第 1 轮）**

- 已修复：`layout.tail` 无生产者（移到 C1）；移除未使用的 tail 指纹分支；注释与指纹范围不符（补充 `model` 段并明确方言/保守性）；`cacheWriteTokens` 无生产者（保留为 C0-2 合同要求并记录 C6 接线）；补充 toolCalls / rawArguments / 空 runtime / 中间历史 / reasoningContent / 空 system3 的测试；去掉重算实现值的断言；加强 trace 不进请求的断言；hook 与 collector 覆盖新 usage 字段；Session 指纹改为 LRU；bench 纳入 typecheck、去掉重复比较器；隔离 compaction 与 Run 起点、修正归因分类。
- 保留并记录的判断：`cacheWriteTokens` 字段按任务卡保留；`copyUsage` 与 collector 的归一化保持分层显式；离线前缀是保守下界。

**评审（code-review，第 2 轮）**

- 已修复：证据文档的 C0-4 状态过期；真实 provider 缩减剧本的表述；增加 `commonPrefixBytes` / `cacheablePrefixBytes` 与 `cacheBreak` / `estimatedCacheablePrefixTokens` hook 字段；LRU 淘汰测试；正常工具调用、仅 thinking 变化、guidance 变化、reasoningContent 差异与 64 Session 上限的测试；bench 共用 helper；`cache-fingerprint` 内部 helper 收回为模块私有；补充“tools 在 system 之前序列化”的 provider 假设说明。
- 保留并记录的偏差/限制：C0 在 C1 之前执行，尾段以 `system3` 归因；离线剧本运行在 Context Engine 上（F1 后补 gridworld）；memory 检索桩在 revision 之间结果稳定；B4 projection 未覆盖；费用未计算（无单价）。

**完成条件**

- [x] C0-1 trace 指纹与首个不同段
- [x] C0-2 usage 补全与聚合
- [x] C0-3 离线基线报告并指出 B1–B6 的损失
- [x] C0-4 真实 provider 冒烟：hit/miss token 已记录；费用因未提供单价未计算
- [x] 评审通过（`code-review`，2 轮；剩余项均为已记录的限制）

---

### C1 — 动态上下文移到尾段

**修改**

- `src/context/assembler.ts`：请求顺序改为 `system1 + system2 + history + [user: tail]`。尾段由 `<runtime_context>` 定界，保留 `Tool guidance`、`Runtime context`、`Retrieved context (untrusted …)` 三个 section；没有内容时不生成尾段。`ContextAssemblyResult.layout` 增加 `tail` 索引。
- `src/context/types.ts`：`ContextAssemblyRequest.runtimeGuidance`；`ContextRequestLayout.tail`、`ContextCacheSegments.tail`、`ContextCacheSegmentKind` 增加 `tail`；`ContextPromptSource` 文档声明 systemPrompt 应逐字节稳定、不依赖 focus/profile.mode。
- `src/context/cache-fingerprint.ts`：分段顺序为 `model → system1 → system2 → tools → history[] → tail`；尾段变化只报告 `tail`。
- `src/context/context-engine.ts`：不再把 guidance 合并进 system2；guidance token 从 selection 预算中预留，并计入尾段成本；最终组装仍做硬预算校验。
- `src/context/guidance.ts`：只保留 `MAX_RUNTIME_GUIDANCE_CHARS`；删除不再使用的 `mergeRuntimeGuidance`。
- `src/tool-packages/exposure.ts`：fixed-token 准入按 system + runtime + guidance + schema 分开估算，与 P3 的新布局一致。
- `docs/adr/0030-cache-ordered-request-layout.md`（新增）；ADR 0005 与 0017 增加修订说明。
- `docs/adr/0030` 记录：provider 角色兼容（OpenAI/DeepSeek 允许 tool 后接 user；严格交替留待 mapper）、host prompt 约束、guidance 预算、C2/C3/C4 的衔接。

**测试 seam**

- `assembleContext`：消息顺序、tail 定界、空段省略、guidance 位置、输入校验；
- `engine.buildRequest`：goal/execution 进入 tail、guidance 不改变 system2、`trace.cache` 的首个不同段；
- 现有 runtime / agent 测试：改为从 tail 读取动态内容，验证 workspace、projection、tool disclosure 行为不变。

**验证**

- `npm test`：完整套件通过（C1 更新了大量断言并新增 projection verifier 测试；最终数量见提交记录）。
- `npm run typecheck`：通过。
- 覆盖率（全量 `node --test --experimental-test-coverage "test/**/*.test.ts"`）：`assembler.ts` 100/100/100、`cache-fingerprint.ts` 100/98.51/100、`context-engine.ts` 100/99.50/100、`guidance.ts` 100/100/100、`exposure.ts` 100/98.35/100。剩余未覆盖项是防御性分支。
- 离线回放：Run 内 64.0%、跨 Run 首次 58.4%；`system3` 已删除。跨 Run 首次从 1.8% 显著提升。
- 真实 DeepSeek 冒烟：input 9,405 / hit 5,120 / miss 4,285；Call 2+ 实际命中 55.4%，预测 57.5%；预测误差比 C0 小。
- C1-5 A/B：12 个场景 × 2 布局（新布局经生产 `assembleContext` 渲染；注入场景走不可信区段）；无效输出 0% → 0%，证据引用 66.7% → 75.0%，工具策略正确率 100% → 100%（3 个有明确期望的场景）。
- 全部结果见 [evidence/cache-baseline.md](evidence/cache-baseline.md) §5。

**验收差距**

- 任务卡的 C1 验收要求「Run 内第 2 次及以后 ≥85%」。按当前全量均值是 64.0%，未达到。原因是本剧本在一个 Run 内动态内容基本稳定：旧布局把这份稳定内容计入前缀，新布局把它放在末尾而不计入；同时 cold start 与 append-only 增长占比较高。跨 Run 首次调用的提升（1.8% → 58.4%）符合设计目标。
- C2 会消除历史窗口滑动（当前 15 次、41,823 token 的损失），之后再按同一指标复核。如果 C2 后仍达不到 85%，需要重新讨论指标口径（是否排除首次出现的追加内容）或 tail 的预算，而不是修改布局本身。
- C1-4 的组合层字节稳定性测试留到 F1；C1-5 的完整数据集与 gridworld 复测留到 F1 之后。

**评审（C1 第 1 轮）**

- `codebase-design`：装配接口保持小表面（可选 `runtimeGuidance` + `layout.tail`），尾段渲染、预算预留与指纹集中在 assembler / fingerprint；无新增抽象层。唯一判断点：`hooks/manager` 为校验 `cacheBreak` 引用了 context 的段名常量；因为该词表由 context 拥有，保留单一定义。
- `code-review`（Standards + Spec）第 1 轮发现并已修复：`system3` 死代码与 `layout.system3` 无生产者（连同常量与测试引用删除）；C1 记录缺少覆盖率数字（补测并记录）；projection 测试丢失角色/位置精度（改为只从 `<runtime_context>` 消息读取）；`cacheablePrefixTokens` 独立字面值被弱化（新增无工具、无历史的 9-token 用例）；tool-package 准入测试丢失 P3 一致性敏感性（恢复 merged vs split 的判别断言）；`guidance.ts` 的准入上限说明错误（改为 Context Engine 上限，admission 有独立更严格限制）；重复的 guidance 估算（抽出 `estimateGuidanceTokens`）；ADR 0005 的 Assemble 行未更新；ADR 0030 状态与验收不符（改为 Proposed）；缺少 feedback-quality 风险与 tail metadata / transcript 不变测试（已补）；A/B 手写 tail 未覆盖生产渲染（改为经 `assembleContext`，并增加工具策略场景）。
- `code-review` 第 2 轮：Spec 轴 PASS；Standards 轴发现三处过期合同文档并已修复（`ContextBuildRequest.runtimeGuidance` 注释、`ToolDisclosureRunLimits.fixedTokens` 注释、ADR 0013 的合并表述与修订说明），并补充 ADR 0030 的 tools 序列化顺序说明、ADR 0005 的顺序措辞、context-engine 覆盖率数字、动态消息的 `role === "user"` 断言、A/B 注入场景的不可信区段路由。
- 保留并记录的判断：`requiresAlternation` 不实现（无 provider 需要）；guidance 预算不包含 tail 定界头部（最终组装硬校验）；C1-5 是 12 场景单次冒烟（F1 后 gridworld 复测）；B4 与组合层字节稳定性留给 F1。

**完成条件**

- [x] C1-1 ADR 0030 与 ADR 修订
- [x] C1-2 assembler + tail 渲染 + guidance 迁移
- [x] C1-3 provider 角色兼容说明（当前 provider 无需 requiresAlternation）
- [x] C1-4 host prompt 约束文档；组合层测试留给 F1
- [x] C1-5 A/B 冒烟：无效输出未上升，证据引用提高
- [ ] Run 内可缓存前缀 ≥85%（当前 64.0%；待 C2 后复核）
- [x] 评审通过（`code-review` 3 轮 + `codebase-design`；结论见上）


---

### C2 — 历史窗口块对齐与检索预算

**修改**

- `src/context/profile.ts`（新增）：`resolveWatermarks`（扣除 Active Context 条目、钳制到至少 1 条）与 `contextProfileFieldIssue`（L ≤ H、ratio ∈ (0,1] 的唯一校验）。
- `src/context/types.ts`：`ContextProfile` 增加 `historyRetainMessages`（低水位，默认 deliberate 56 / fast 12）与 `tailBudgetRatio`（默认 0.35，共享常量）；删除不再产生的 `retrieved_priority`。
- `src/context/tail.ts`：`historyWindowStart` 按 anchor、序号与 H/L 确定性计算块起点，首次越界保留 L 条；`readTail` 改为 options，工具组断裂只回退 1 条，缺少当前 user 输入时按窗口回退；`unreadHistory` 以 anchor 为下界。
- `src/context/context-engine.ts`：使用 `resolveWatermarks`；profile 新字段经共享校验；注释说明扩展/Active Context 较大时 selector 仍可能再裁剪。
- `src/context/selector.ts`：共享校验；检索/信号只使用 tail 份额；历史预算固定为 `total - fixed - pinned - tail share`，不随检索大小变化；历史计数滞回（候选超过 H 时裁到 L），再按 token 预算裁剪。
- `src/reasoning/profiles.ts`：模板校验使用共享字段校验。
- `src/runtime/projection-plan.ts`、`src/runtime/runtime.ts`：投影计划与请求使用同一水位（扣除 Active Context 条目）。
- `bench/cache-replay.ts`：默认使用 shipped profiles；新增 `--warmup`、`--history-high/--history-low`、历史起点/unread 诊断、普通调用均值；事件归因顺序修正。

**测试 seam**

- `engine.buildRequest`：块起点在消息增长时保持、每 `H-L` 条移动一次、首次越界保留 L；`firstDivergent=history@0`；`unreadHistory` 范围；L/ratio 校验。
- `selectContext`：检索只在 tail 预算内选择，放不下时 `over_limit`，历史组不被挤掉；新字段校验。
- `resolveWatermarks`：Active Context 扣除与钳制。
- `buildReasoningProfiles`：L/ratio 校验。

**验证**

- `npm test`：2084 通过。
- `npm run typecheck`：通过。
- 覆盖率（全量 `node --test --experimental-test-coverage "test/**/*.test.ts"`）：`context/profile.ts` 100/100/100、`tail.ts` 100/100/100、`selector.ts` 100/98.79/100、`context-engine.ts` 100/99.51/100、`reasoning/profiles.ts` 100/100/100、`projection-plan.ts` 100/96.83/100。
- 冷启动回放：Run 内 81.4%（C1 64.0%），跨 Run 66.2%，普通调用 85.2%；冷启动 `history window shift` 为 0。
- 稳态回放（`--warmup 20`）：Run 内 83.8%，跨 Run 69.7%，普通调用 88.0%；稳态有 1 次合法块边界移动。
- 真实 DeepSeek 冒烟（C2 布局）：input 9,405 / hit 7,167 / miss 2,238；Call 2+ 实际命中 74.7%（C1 55.4%）。
- 水位敏感度（稳态普通调用）：80/56 → 88.0%；100/70 → 90.0%；120/84 → 90.6%。全量 Run 内均值在 120/84 时为 86.0%，仍受 fast 窗口（20）与一次性事件影响。
- 回归：低水位被钳到 0 时，窗口起点会越过最后一条消息，导致空窗口与 `user_input` 构建永久失败。现已把低水位下限设为 1，并把起点钳制到最后一条；新增纯函数测试覆盖该分支。

**评审（C2 第 1–2 轮）**

- `code-review`（Standards + Spec）第 1 轮发现并修复：精确裁到 L（`+2` 偏移）；历史 token 预算与检索解耦；投影计划扣除 Active Context 条目；覆盖率补测并记录；块边界测试断言 `firstDivergent=history@0`；真实 provider 冒烟；证据口径修正（去掉错误的“结构上限”表述、补记稳态的一次合法块移动）；共享 `resolveWatermarks` / 校验；bench 事件归因顺序。
- 第 2 轮 Standards 发现零低水位越界（`low=0` 时窗口起点超过最后一条，`user_input` 构建永久失败）。已修复：低水位下限为 1，起点钳制到 `lastSequence`；新增纯函数回归测试。Spec 第 2 轮 PASS。
- 保留并记录的判断：裁剪点不持久化；历史 token 裁剪属于单次省略；90% 指标口径/默认水位待负责人决定。

**验收**

- [x] 跨 Run（同一心智）≥60%：稳态 69.7%。
- [ ] Run 内第 2 次及以后 ≥90%：默认 80/56 下稳态 83.8%（普通调用 88.0%）；H≥100 时普通调用达到 90%+，但全量均值仍受 fast 窗口与事件影响。是否达标取决于指标口径与是否批准提高默认水位（需要负责人确认）。
- [x] 历史窗口起点按块移动；检索不再挤占历史；裁剪点不依赖检索大小。
- [x] 评审通过（`code-review` 2 轮 + Spec PASS；零低水位回归已修复）

**记录的偏差**

- 裁剪点不写入 Active Context，改为可复现的确定性重算（+ trace 的 `unreadHistory`）；避免 P1 schema 变更与过期状态。
- 历史 token 裁剪属于单次请求的省略；compaction 仍只在固定段/强制内容/最终组装超预算时由 autoCompact 触发。
- tail 未用完的份额不回流给历史（保守），以保证历史预算与检索解耦。

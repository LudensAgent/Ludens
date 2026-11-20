# 已知问题：技能调用契约不可见与缓存命中率偏低

| 项目 | 内容 |
|---|---|
| 记录日期 | 2026-11-21（Asia/Shanghai） |
| 状态 | **Partially implemented**。KA1 / KA2（结构契约）/ KB1 / KB4 已完成；真实 provider 冒烟、饱和样本与滞回前后对比已完成；Adapter 语义约束与 B-2/B-3 待后续 |
| 证据会话 | `curio-test-01-2854`（核心会话 `ses_b32b34b2-04c9-466d-b663-0e4c91f1b04f`） |
| 数据目录 | `E:/LudensAgent/ludens-minecraft-data-b18`，运行时契约来自 Ludens 安装的 `@ludens/minecraft-adapter` |
| 相关文档 | [ADR 0030](../../adr/0030-cache-ordered-request-layout.md)、[上下文缓存优化](core-context-cache-optimization.md)、[F6 集成验收](F6-adapter-injection-and-acceptance.md) |

## 0. 摘要

| 问题 | 证据与结论 | 实施优先级 |
|---|---|---|
| **A. 技能输入缺少可靠的发现和反馈路径** | 8 次 `contract_mismatch` 均可用安装包契约复现。技能发现没有暴露结构化输入，工具结果又丢失了字段级诊断。原会话没有成功执行移动 | 优先透出诊断，然后在现有精确读取入口提供按需契约，并修正 section 报错 |
| **B. 长会话缓存命中率偏低** | 约 45% 来自当时的控制台观察。离线回放证实 token 裁剪可以推进历史起点，实际命中率及各因素的贡献仍待逐次 usage 验证 | 先建立逐次调用归因，再决定是否引入 token 滞回及其水位 |

原会话反复读取能力和文档，多个能力列表单页约 4,500–4,900 个估算 token。这些内容会增加历史预算压力，A 的修复能减少多少调用或输入 token 仍需比较同类运行。

## 1. 问题 A：技能调用失败

### 1.1 原会话现象

`transcript.jsonl`、`executions.jsonl` 和 `runs.jsonl` 记录了 5 个 Run、29 次模型调用和 52 次工具调用。进入执行并成功完成的动作只有两次 `look`，均为转向。移动和挖掘未通过技能解析，会话最终停止。

- 8 次 `contract_mismatch` 出现在 transcript 序号 47、52、61、67、73、76、79、84。用这些调用的原始输入和安装包契约重放结构校验，8 次均复现。
- 序号 56 的 `skill_not_found` 使用了全零 `contentHash`，在查找精确技能时失败。
- 另一条 `look` 的 `pitch=-15` 通过了结构校验，在 Adapter 校验角度时被拒绝。失败证据见序号 31 的 `skill__result`。

### 1.2 结构契约与 Adapter 约束

核对了安装包 `assets/contracts/minecraft-java-1.20.1/` 中以下五份输入契约，与 `curio-minecraft-adapter` 源仓库对应文件的哈希均一致。

| 技能 | 结构契约与相关执行约束 | 原会话输入 |
|---|---|---|
| `move.explore_toward` | 必填 `direction`（字符串）和 `distance`（数值）。可选 `origin`、`maxLateral`、`maxDescent`、`stop`、`allowedModes`、`unknownFrontierPolicy`、`budget`。八方位枚举由 Adapter 校验 | `{bearing:0, distance:8, tolerance:2}`、`{}` |
| `move.step` | 必填 `direction`（字符串）和 `distance`（数值），可选 `maxDurationMs`、`timeoutMs`。Adapter 校验八方位及 0.25–8 格的距离 | `{bearing:0, distance:4}` |
| `block.mine` | 必填 `position:{x,y,z}`，可选 `expectedBlock`、`expectedStateId`、`tool`、`timeoutMs`。提供 `tool` 时须为对象 | `{cell:{...}}`、`{x,y,z}`、`{cell,tool:null}` 等 |
| `walk.waypoints` | 必填 `waypoints:[{x,y,z}]`，结构契约上限 16 项。可选 `maxDurationMs`、`timeoutMs` | `{waypoints:[...], max_waypoints:1}` |
| `look` | 必填数值 `yaw`、`pitch`，可选 `timeoutMs`。Adapter 使用弧度，模板约束 `yaw` 为 ±4π、`pitch` 为 ±π/2 | 两次成功。另一次 `pitch=-15` 在 Adapter 层失败 |

### 1.3 根因链

1. **能力发现缺少可靠的输入契约入口。** `capability__list` 提供描述和文档引用。描述有时会提到参数，列表没有结构化输入。精确读取可以取得技能文档，但 `metadata.inputContract` 只有契约的 `{id, version}`，正文没有系统列出字段及类型。负责执行的 `ContractResolver` 已拿到安装包契约，发现路径目前未接入。 [列表投影](../../../packages/core/src/extensions/capability-provider.ts#L300) · [技能文档投影](../../../packages/capabilities/src/discovery/projection.ts#L667) · [契约注入](../../../packages/composition/src/skills.ts#L106)
2. **契约引用无法直接读取。** `l6-skills` 的精确读取入口只接受由精确 `SkillRef` 编码出的技能文档 ID。直接传入 `ludens.minecraft.java.contract.*.input` 无法通过解码，`latest` 模式会被明确拒绝。技能文档的版本和 hash 与契约自身的 ID 和版本各有用途。 [读取入口](../../../packages/core/src/extensions/capability-provider.ts#L634)
3. **解析诊断未进入 Agent 可见的结果。** resolver 发现首处不匹配并返回诊断，`resolutionError()` 将其保留在 `ExecutionError.details.diagnostics`。长任务工具只使用 `error.message`，所以多种输入错误都显示为 `skill resolution invalid: contract_mismatch`。 [解析校验](../../../packages/capabilities/src/resolution/resolver.ts#L639) · [技能错误](../../../packages/core/src/skill-execution/tools.ts#L35) · [Tool Result](../../../packages/core/src/execution/tool-handler.ts#L116)
4. **未实现的 section 被误报成版本变化。** 原会话序号 49 请求 `section: "inputContract"`。provider 返回了整个技能文档，返回引用缺少 section，通用资源层在精确匹配时因此报 `resource_version_changed`。 [Provider 返回引用](../../../packages/core/src/extensions/capability-provider.ts#L705) · [精确匹配](../../../packages/core/src/extensions/resources.ts#L1212)

### 1.4 修复方案与验收

#### A-1 · 优先透出字段诊断

- 在技能专属的 `resolutionError()` 中，将首条输入契约诊断的 `path` 和 `message` 追加到有长度上限的错误文本。保留结构化诊断，让现有长任务工具照常返回错误文本。一次调用可能得到 `skill resolution invalid: contract_mismatch at inputs.bearing: is not a contract field`。随后提交缺少 `direction` 的输入时，才会得到 `inputs.direction: is required`。
- **验收**。通过 `skill__execute` 的公开 handler 重放未知字段、缺少必填字段、类型错误及嵌套字段错误。断言 Agent 可见文本包含对应路径和原因，`metadata.errorCode` 仍为 `invalid_input`，解析失败没有执行 ID，也没有到达执行启动。覆盖超长诊断与单次输出，保留原有错误分类和权限检查。

#### A-2 · 在现有 `resource__read` 按需提供契约

- 沿用 `capability__list` 返回的精确技能文档引用。读取该技能的输入契约时，以可见且精确的技能为入口，按其 `inputContract` 引用从现有可信契约来源取回结构。返回可继续读取的确切引用或分页信息，明确标记截断。展示来自契约的必填和可选字段、嵌套对象、数组元素与 `maxItems`、额外字段规则。
- 现有 `SkillDataSchema` 没有枚举、范围或单位。Minecraft Adapter 已有 `projectMinecraftBaseManualDescriptor()`，将契约和模板的 `inputConstraints` 合成操作手册。安装包目前的知识资产没有接入这些手册。优先复用这份 Adapter 层信息，标明其约束来源，避免在 Core 硬编码游戏规则。 [结构类型](../../../packages/capabilities/src/validation/contracts.ts#L19)
- **验收**。用安装包的真实资产验证完整路径，从列表取得引用，按需读到 `move.step` 的 `direction`、`distance` 及 Adapter 说明中的八方位和距离范围，读到 `block.mine` 的 `position.{x,y,z}`、`walk.waypoints` 的元素结构与 16 项上限。断言返回结构与验证器使用的契约一致，引用沿用既有可见性和精确读取校验，超限时可继续读取。重放原会话失败输入并确认字段诊断可见，再用来自所读契约的已知合法输入确认能通过解析。Adapter 是否实际完成动作另用执行回执和观察验证。
- 首批继续使用简洁的能力列表。A-4 的 `skill__describe` 和列表摘要只在按需读取之后仍有具体需求时评估。若未来扩展列表，需同步 `CapabilityDescriptor` 和下游解析器，并验证分页大小。 [描述符解析](../../../packages/core/src/extensions/validation.ts#L1098)

#### A-3 · 在技能 provider 明确 section 语义

- 在 `l6-skills` 入口识别已支持的 section，显式拒绝不支持的 section，沿用资源层的精确版本、hash 与引用校验。
- **验收**。已有整份技能文档精确读取继续成功。按需契约 section 返回匹配的引用。不支持的 section 返回 `unsupported_operation`。用错版本或 hash 时读取仍失败，沿用现有错误语义。

### 1.5 边界

技能诊断、结构契约和 Adapter 约束属于事实反馈。Agent 继续决定目标、技能和输入，解析失败后的重试也由 Agent 发起。验收固定可检验的系统行为，模型是否自行修正输入可以通过独立的运行观察记录。

## 2. 问题 B：长会话缓存命中率偏低

### 2.1 观测口径

控制台在有输入 token 的样本都报告 cache read 时，显示 `Σ cacheReadTokens / Σ inputTokens`。样本来自实时 `model.call`，客户端最多保留 200 条调用记录。约 45% 是原会话当时的显示值。原会话的磁盘记录没有逐次 usage 或 LLM trace，无法恢复当时的样本范围、复算 45% 或确认各次调用的首个差异段。 [控制台聚合](../../../apps/console/src/pages/session-selectors.ts#L222) · [调用记录上限](../../../apps/console/src/stream/session-model.ts#L19)

### 2.2 已复现的裁剪机制

- 84 条 transcript 消息的离线估算合计 96,176 token。assistant 约 51.1k（其中 reasoning 文本约 37.9k）、tool 结果约 44.6k、user 约 0.46k。这是累计消息量，逐次请求还受历史选择、投影和固定开销影响。
- 默认 deliberate 配置的输入预算为 64,000 token，消息条数高低水位为 80/56，tail 预留比例为 35%。条数窗口在读取 transcript 时按块前移。token 选择随后从候选历史中逐组移除最旧的可选组，直到满足历史池预算。历史池扣除固定提示与工具开销、当前 Turn 的保留消息，以及 tail 预留或更大的必需动态内容。动态检索本身不参与历史裁剪。 [默认配置](../../../packages/core/src/context/types.ts#L83) · [条数窗口](../../../packages/core/src/context/tail.ts#L18) · [历史 token 选择](../../../packages/core/src/context/selector.ts#L737)
- 使用原 transcript、29 个调用边界、原 Run/Turn 划分和默认 deliberate 配置做离线回放。假设固定前缀开销分别为 0、4k、8k、12k token，未重建压缩快照、实际系统和工具前缀、工具结果投影或运行时焦点。第 3 个 Run 开始出现 token 裁剪，这四组假设下已存在的历史起点共前移 7–9 次，期间也有连续调用保持稳定。
- 当模型、系统和工具段保持相同，历史起点前移会让相邻请求在 `history@0` 失配。模型或工具集变化、历史投影、事件和 tail 变化也会影响请求的相同前缀。该回放确认了裁剪机制，实际 provider 命中量、各原因的贡献和优化收益需要逐次观测。 [请求分段比较](../../../packages/core/src/context/cache-fingerprint.ts#L167)

### 2.3 方案与验收

#### B-4 · 首先让逐次调用可归因

- 复用 opt-in `debug.llmTrace`。`output.json` 已保存 provider 响应中的归一化 usage。`input.json` 包含映射前的 `ModelRequest`，含 messages 和 tools。按调用 ID 关联 usage 与上下文构建信息。现有 `context.built` 事件可提供首个差异段及历史差异索引，历史首条消息和裁剪原因需要补记。需要列表可读性时再考虑给 `meta.json` 增加 usage 摘要。
- **验收**。对一段明确范围内的调用，能够逐次对齐模型、Run、调用 ID、输入 token、cache read、cache miss（若上报）、首个差异段和历史起点，明确缺失的样本。可以从观察样本复算控制台的加权比例，并单列未命中 token 总量及可得费用。与 provider 接收的字段有关的差异，按对应 mapper 核对。 [Trace 写入](../../../packages/composition/src/llm-trace.ts#L211) · [Provider 请求映射](../../../packages/core/src/providers/openai-compatible-provider.ts#L469)

#### B-1 · 根据归因决定是否引入 token 滞回

- 若饱和样本显示历史起点前移造成显著未命中，再比较不同高低水位。实现必须明确如何跨 build 保留裁剪点，或如何用足够的有序输入确定性重算它。每次从完整候选历史重选，仅把超限时的目标从高水位改为低水位，无法保持上次边界。
- 保持整组工具调用和结果，保护当前 Turn 和必需动态内容。明确固定提示、工具、当前 Turn 开销、压缩锚点或投影变化时如何重算边界及保证硬预算。相同输入应得到相同选择，检索结果的变化不推动历史裁剪。
- **验收**。用确实超过 token 高水位的回放验证首次越界裁到低水位，随后追加少量消息时保持起点，再越过高水位才继续移动。在开销变化、组边界和恢复场景验证硬预算。比较同一剧本下的 `history@0` 次数、输入 token、实际 cache read/miss 和费用。核对保留历史量的变化，以及 Agent 能否继续取得必要证据。同一高水位下，裁到低水位会减少相对当前贪心裁剪所保留的历史。

#### B-2 · 后续比较稳定的 tail 预留

- 现有预留会保留未用份额，可以用观测数据比较稳定的 profile 预留策略。按每次检索或 tail 实际大小回流会让历史预算随动态内容变化，应保留历史池与可选检索量的隔离。
- **验收**。同一 transcript 和必需开销下，改变可选检索量后历史窗口保持稳定。验证不同预留下必需动态信息、硬预算和可缓存前缀。

#### B-3 · 后续评估历史 token 压力

- 优先检查能力列表等大工具结果的分页和可按需读取的投影，保留后续判断需要的证据。投影变化也可能改写历史前缀，纳入归因。
- 单独评估 `reasoningContent` 的回放。`deepseek` 方言会映射历史里的 reasoning，调整前须按 [ADR 0001](../../adr/0001-p0-foundation-contracts-and-provider.md) 验证带工具的多轮路径，并确认适用范围。
- **验收**。用同一剧本比较总体输入、未命中 token 和费用，核对必要证据仍可读取，模型调用和工具回合正常。

## 3. 验证计划

1. **A 离线验证。** 使用安装包契约重放原会话输入，在公开工具路径验证诊断、精确读取、权限和 section 行为。按需读取与执行校验使用同一版契约。实际动作完成与观察证据独立记录。
2. **B 离线基线。** 保留 `packages/core/bench/cache-replay.ts` 的冷启动和稳态比较，并补充确实压到 token 上限的场景。现有基准的稳态 Run 内均值是 83.8%，普通 Run 内调用均值是 88.0%，跨 Run 是 69.7%，均为估算可缓存前缀。沿用原文档的 Run 内 ≥90%、跨 Run ≥60% 作为比较目标，分别报告全量与普通调用口径。 [基准与验收口径](evidence/cache-baseline.md)
3. **B 服务商验证。** 获得运行授权后，使用已配置 `debug.llmTrace: true` 的 `curio-debug-01` 或等效环境。明确使用的模型、会话范围和 profile，覆盖历史饱和前、越界和饱和后的调用。采样以确实发生 token 裁剪为准。对齐 `input.json`、`output.json` 和上下文归因，比较相同场景的前缀、真实 usage 与费用。若样本无法区分裁剪和模型、工具或投影变化，保持归因待验证。
4. 将结果记录在 `docs/tasks/framework-integration/evidence/`，注明样本范围、离线假设及 provider 汇报的缺项。文档复核阶段未启动 Minecraft 或发起模型调用。

## 4. 已确认的优先级

1. **A-1** 透出字段诊断。
2. **A-2 + A-3** 在现有精确读取路径提供按需契约，修正技能 section 的错误语义。
3. **B-4** 可与 A 并行。先补逐次归因，再用达到 token 饱和的样本决定 **B-1**。
4. **B-2 / B-3** 在有可比较基线后评估。列表 schema 扩展和 **A-4** 仍为备选。

## 5. 待决定事项

| ID | 决策 | 依据 |
|---|---|---|
| D-A | 按需契约的投影内容和 Adapter 约束来源 | **部分已定**：结构契约、分页与引用已按精确技能入口实现（KA2）；Adapter 枚举/范围来源仍需安装管线或契约资产扩展 |
| D-B | `l6-skills` 的 section 公开约定 | **已定**：`inputContract` 为支持 section，其他 section 返回 `unsupported_operation`；版本/hash/引用校验沿用资源层 |
| D-C | 是否引入 token 滞回及其默认水位 | **已定并实施**：高水位=历史池，低水位=80% 历史池，保持组边界；饱和 5 次对比 0.7/0.8/0.9 加权为 76.9% / 77.4% / 58.2%，0.8 保留更多历史且命中接近 0.7，故选 0.8。离线非饱和剧本估算前缀下降约 4–5 个百分点，作为取舍记录 |
| D-D | 是否调整 `reasoningContent` 回放 | 单独验证 ADR 0001 涉及的带工具多轮路径 |

## 6. 变更记录

- 2026-11-21 创建，记录原会话的技能失败和缓存观察。
- 2026-11-21 完成实现与日志复核。核对五份安装包契约，复跑 155 项相关现有测试（全部通过），完成 transcript 选择回放和缓存基准复跑。确认 A 优先诊断与按需读取，B 优先观测。此轮仅更新文档。
- 2026-11-21 补充 §7 实施批次与进度。批次按 A-1 → A-2/A-3 → B-4 推进；B-1/B-2/B-3 保持待决定或待评估。
- 2026-11-21 完成 KA1（A-1）。`skill__execute` 现会在错误文本中给出首条输入诊断的字段路径和原因；聚焦测试、类型检查和两轮 `code-review` 通过。
- 2026-11-21 完成 KA2（A-2 + A-3 的结构契约部分）。`l6-skills` 的精确读取支持 `section: "inputContract"`，按可信契约投影字段结构并分页；不支持 section 显式拒绝；Adapter 八方位/距离范围仍为未覆盖受限项。真实安装包资产验证见 `evidence/ka2-contract-read.md`。
- 2026-11-21 完成 KB4（B-4）。`context:build_after` 与 `llm-traces` 现可逐次对齐模型、Run、调用 ID、usage、首个差异段和历史起点/裁剪原因。随后按代码设计复核把五个平铺的 history 字段合并为 `ContextHistoryTrace` 对象。
- 2026-11-21 使用真实 `deepseek-chat` 完成 B-4 冒烟：4 次历史滑动 + 4 次历史追加 + 12 次追加式缓存冒烟，验证 `requestId`/usage 对齐与滑动/追加两种前缀行为。见 `evidence/kb4-provider-attribution.md`、`evidence/kb4-provider-cache.md`。
- 2026-11-21 完成饱和样本：deliberate 48k 预算、80/56 条数水位、100 条种子、5 次调用；每次 token 裁剪使 `history@0`、cache read 为 0。B-1 的滞回水位作为 D-C 待批准。见 `evidence/kb4-provider-saturation.md`。
- 2026-11-21 完成 KB1（B-1 token 滞回）。选择器在历史池高水位/80% 低水位之间保持最旧可选历史组，engine 按 Session 保存边界并确定性回退；真实饱和前后加权 cache read 0.0% → 73.1%，0.7/0.8/0.9 低水位对比后选 0.8。ADR 0031 记录决策与限制，见 `evidence/kb1-token-hysteresis.md`。

## 7. 实施批次与进度

执行顺序按 §4：`KA1 → KA2 → KB4 → KB1`。每个批次独立实现、验证、评审、提交；KB2/KB3 不在本轮完成范围内。

| 批次 | 范围 | 状态 | 提交 |
|---|---|---|---|
| KA1 | A-1 技能解析字段诊断 | 完成 | 本批提交 |
| KA2 | A-2 + A-3 按需输入契约与 section 语义 | 完成（结构契约；Adapter 语义受限项未覆盖） | 本批提交 |
| KB4 | B-4 逐次调用归因 | 完成（离线 + 真实 provider 冒烟 + 饱和样本；B-1 已由 KB1 完成） | 本批提交 |
| KB1 | B-1 token 滞回 | 完成（前后对比：0.0% → 73.1%） | 本批提交 |
| KB2 / KB3 | B-2 / B-3 | 待评估（依赖可比较基线） | — |

### KA1 — 技能解析字段诊断

**修改范围**

- `packages/core/src/skill-execution/tools.ts`：`resolutionError()` 从 `result.diagnostics` 取首条路径属于 `inputs` 的诊断，把 `path` 和 `message` 追加到错误文本，例如 `skill resolution invalid: contract_mismatch at inputs.bearing: is not a contract field`。
- 不改 resolver、校验器、错误码映射、权限检查和执行启动顺序；`details.diagnostics` 仍保留最多 8 条结构化诊断。

**验收**

- 通过 `skill__execute` 公共 handler 重放未知字段、缺少必填字段、类型错误和嵌套字段错误；文本包含对应路径与原因，`metadata.errorCode` 保持 `invalid_input`，失败结果没有执行 ID，执行适配器未被调用。
- 较长诊断不会突破长任务工具现有的 500 字符输出上限；`denied` / `stale` 的既有错误分类不变。

**测试 seam**：`createSkillExecutionTools(...)` 返回的 `skill__execute` handler。

**完成条件**：聚焦测试通过；`npm run typecheck` 通过；`code-review` 无未解决实质问题；进度表更新。

**实施记录（2026-11-21）**

- 修改：`packages/core/src/skill-execution/tools.ts` 增加输入诊断后缀，只读取首条 `inputs` / `inputs.*` 诊断的 `path` 与 `message`；原有错误码映射、`details.diagnostics`、权限检查和执行启动顺序不变。
- 测试：`packages/core/test/skill-execution/bridge.test.ts` 通过真实 `createSkillResolver` 覆盖未知字段、缺少必填、类型错误、嵌套对象字段、嵌套数组元素和根级输入上限；另覆盖超长诊断的有界输出。聚焦测试 32/32 通过，`tsc --noEmit` 通过。
- 覆盖率：`tools.ts` 行 97.84% / 分支 92.22% / 函数 94.12%；未覆盖的 89–99 行为既有进度快照分支，与 A-1 无关。
- 评审：`code-review`（Standards + Spec）2 轮。第 1 轮 Standards 发现并修复：不可达的 `inputs[` 分支、重复的类型表达式、重复坐标 schema、setup 命名与清理顺序、缺少根路径真实用例和状态断言。第 2 轮 Standards 与 Spec 均 PASS。
- 保留判断项：超长诊断测试的 503 上限与长任务工具的 500 字符常量耦合（测试内有注释）；单用例测试以用例名表达失败场景。

### KA2 — 按需输入契约与 section 语义

**修改范围**

- 新增 `packages/capabilities/src/validation/schema-description.ts`：把 `SkillDataSchema` 确定性投影成行文本，覆盖必填/可选字段、嵌套对象、数组元素与 `maxItems`、额外字段规则。
- `packages/core/src/extensions/capability-provider.ts`：
  - 可选注入可信 `ContractResolver`；
  - `read()` 识别 `section: "inputContract"`，按精确技能文档的 `inputContract` 引用取回契约；
  - 成功时回显 section、返回精确引用、按字符分页并在继续读取时带 `nextCursor`，内容被分页或截断时标记 `truncated: true`；
  - 其他 section 返回 `unsupported_operation`；
  - 整份技能文档读取、版本/hash 锚定和可见性校验保持原语义。
- `packages/composition/src/skills.ts`：把已有可信 `contractResolver` 注入 capability provider。
- 文档：说明 `l6-skills` 支持的 section 与契约读取入口。

**验收**

- 从列表取得精确技能文档引用，按需读到结构契约：`move.step` 的 `direction` / `distance`、`block.mine` 的 `position.{x,y,z}`、`walk.waypoints` 的元素结构与 16 项上限；必填/可选和额外字段规则可见。
- 返回结构与验证器使用同一契约：按投影读到的合法输入通过解析，非法输入得到 `contract_mismatch`。
- 不支持的 section 返回 `unsupported_operation`；错误版本/hash 仍失败；契约缺失或身份不符时 fail closed，不伪造契约。
- 分页可继续读取，最终拼接内容等于完整投影；引用沿用既有可见性和精确读取校验。

**受限项（需记录，不伪装为通过）**

- 八方位枚举和距离范围来自 Adapter 的 `projectMinecraftBaseManualDescriptor()` 操作手册；安装包 `assets/knowledge` 尚未接入这些手册，`SkillDataSchema` 也不表达枚举/范围。Core 不得硬编码游戏规则，因此本批只投影结构契约。Adapter 语义约束的接入依赖 F2 安装管线或契约资产扩展，列为后续事项。

**测试 seam**：`createSkillCapabilityProvider(...).read` 经 `createResourceService().read`；`validateDataValue` 用同一契约验证合法/非法输入。

**完成条件**：结构契约路径通过；受限项有证据与后续归属；`code-review` 无未解决实质问题；进度表更新。

**实施记录（2026-11-21）**

- 修改：
  - 新增 `packages/capabilities/src/validation/schema-description.ts`：确定性投影 `SkillDataSchema`，覆盖必填/可选、嵌套对象、数组元素与 `maxItems`、额外字段规则；`contracts.ts` 导出 `isOptionalField` 供其复用。
  - `packages/core/src/extensions/capability-provider.ts`：可选注入 `ContractResolver`；精确读取识别 `section: "inputContract"`，以 Skill 声明的 `inputContract` 引用取回契约并用 `readContractDefinition` 复核身份。内容按 UTF-16 边界分页，cursor 绑定契约 id/version 与 Skill contentHash；单页受 `maxSummaryChars`、`maxReadChars`、`maxResponseBytes` 和 3000 上限约束。其他 section 返回 `unsupported_operation`；未配置 resolver、契约缺失/身份不符、resolver 失败均 fail closed；取消优先于 resolver 错误。
  - `packages/composition/src/skills.ts`：把 validator/resolver 使用的同一可信 `contractResolver` 注入 Provider。
  - `docs/extensions/provider-operation-manual.md`：记录 section 语义、分页/cursor 规则、`maxReadChars >= 2`、响应预算与 `inputContractSection` 的能力级含义。
- 测试：capabilities `contract-description` 1/1、`contracts` 37/37；core `capability-provider` 14/14；composition `skills` 3/3。覆盖小页、长契约上限、代理对与单码元页、低 `maxReadChars`、过小 `maxReadChars`、非法/越界/错契约/错 Skill/代理对内部 cursor、无 section 的 cursor、resolver 失败与取消、契约缺失/身份不符、无 resolver。
- 覆盖率：`schema-description.ts` 行/分支/函数 100%；`capability-provider.ts` 行 100% / 分支 99.57% / 函数 100%；三个包 `tsc --noEmit` 通过。
- 真实资产：`evidence/ka2-contract-read.md` 记录安装包 `move.step`、`block.mine`、`walk.waypoints` 的结构读取及与 validator 同契约的合法/非法输入验证；未启动游戏或模型。
- 评审：`code-review`（Standards + Spec）5 轮。前四轮发现并修复：不可达/不可覆盖分支、重复测试与共享规则、cursor 未绑定 section/契约/Skill、页大小与 read/response 预算脱节、UTF-16 拆分、取消优先级、文档缺失；第 5 轮复核通过。
- 保留限制：契约没有 content hash，依赖可信 resolver 对同一 `(id, version)` 返回稳定结构；测试为验证不透明 cursor 构造其 JSON 字面量；Adapter 八方位/距离范围未覆盖（见上方受限项）。

### KB4 — 逐次调用归因

**修改范围**

- `packages/core/src/context/types.ts`：`ContextBuildTrace` 增加可选 `history` 归因，记录首条历史消息 id、首个转录序列、历史消息数、裁剪消息数和裁剪原因。
- `packages/core/src/context/context-engine.ts`：从选择结果确定性计算上述归因。
- `packages/core/src/hooks/types.ts`、`manager.ts`、`wrappers.ts`：`context:build_after` 的 `ContextBuildValue` 增加对应可选字段并纳入白名单校验。
- `packages/composition/src/llm-trace.ts`：`meta.json` 与 `LlmTraceSummary` 增加 provider usage 摘要（input / output / total / cache read / cache miss / cache write），便于逐次对齐。
- 证据文档：说明按 `meta.json` 的 `requestId`（等于 `modelCallId`）关联 `context:build_after` 与 `llm-traces/<callId>/` 的方法、缺失样本判定和加权比例复算口径。

**验收**

- 对一段明确范围的调用，可逐次对齐模型、Run、调用 ID、输入 token、cache read、cache miss（若上报）、首个差异段和历史起点；未上报字段明确标记缺失。
- 可从观察样本复算控制台加权比例，并单列未命中 token 总量；费用仅在提供单价时计算。

**测试 seam**：`buildRequest` 的 `trace.history`；`context:build_after` hook 载荷；`createLlmTraceRecorder` 的 `meta.json` / `list`。

**完成条件**：测试通过；`npm run typecheck` 通过；`code-review` 无未解决实质问题；进度表更新。

**实施记录（2026-11-21）**

- 修改：
  - `context/types.ts`：`ContextBuildTrace.history` 记录首条历史消息、其转录序列、历史/裁剪消息数与分原因消息数；导出 `CONTEXT_HISTORY_TRIM_REASONS` / `ContextHistoryTrimReasonKind`，并把 selector 的 `droppedGroups` 收窄到这三种原因。
  - `context-engine.ts`：从 `active.items` 与 `tail` 建立消息到转录序列的映射，确保序列与首条历史消息同一 ID；首条是摘要时省略序列；分原因计数从 `droppedGroups` 确定性计算。
  - `hooks/types.ts`、`manager.ts`、`wrappers.ts`：`ContextBuildValue` 增加可选的 `history` 归因对象（复用 `ContextHistoryTrace`）；manager 白名单只接受三种历史裁剪原因并拒绝多余字段。
  - `composition/src/llm-trace.ts`：`meta.json` 与 `LlmTraceSummary` 增加 `requestId`（原始模型调用 ID，目录冲突加后缀后仍可关联）和成功调用的 `usage`；`summaryOf` 校验 usage 形状，损坏 trace 被跳过。
  - 证据：`evidence/kb4-call-attribution.md` 记录关联键、缺失样本判定、加权比例复算与离线验证。
- 测试：core 聚焦 94/94（engine / manager / wrappers-edge / selector）；composition `llm-trace` 8/8；core 与 composition `tsc --noEmit` 通过。
- 覆盖率：`llm-trace.ts` 行 99.13% / 分支 94.49% / 函数 95.24%；未覆盖的 168（非 EEXIST 目录声明）与 303–304（错误写入保护）为既有防御分支。context-engine 新增代码由 engine 测试覆盖。
- 评审：`code-review`（Standards + Spec）3 轮。修复：hook 缺历史计数与分原因计数、`callId` 目录冲突破坏关联、usage 未校验、裁剪原因字符串过宽、摘要首条消息序列错配、失败路径测试缺口。
- 真实 provider：使用 `.env` 的 `DEEPSEEK_API_KEY` 跑了 4 次历史滑动、4 次历史追加和 12 次追加式缓存冒烟。`requestId` 与模型调用 ID 全部对齐，`meta.json` usage 与 `output.json` 一致；滑动场景 `history@0` 且 cache read 为 0，追加场景加权 cache read 23.3%，12 次冒烟第 2 次及以后 provider 命中均值 74.7%。见 `evidence/kb4-provider-attribution.md`、`evidence/kb4-provider-cache.md`。
- 饱和样本：deliberate、48,000 token 预算、条数水位 80/56、100 条种子、5 次调用。每次 `over_limit` 裁剪使历史起点前移 2 条，首个差异段均为 `history@0`，provider cache read 全为 0（0 / 114,705）。见 `evidence/kb4-provider-saturation.md`。
- 保留：费用未计算（无单价）；B-2/B-3 待可比较基线；token 滞回已比较 0.7/0.8/0.9 低水位。

### KB1 — token 滞回

**修改范围**

- `context/types.ts`：`ContextSelectionRequest.previousHistoryStartGroupId` 与 `ContextSelectionResult.historyStartGroupId`。
- `selector.ts`：高水位为历史池，低水位为历史池的 80%；上一次的最旧可选历史组仍在计数窗口内时从该组恢复，更旧的组继续排除；保留集合再次超过高水位时才裁到低水位；边界缺失、过期或计数窗口前移时回退到计数窗口内的完整候选集。
- `context-engine.ts`：按 Session 保存最旧可选历史组（最多 64 个，只在成功构建后更新）；重启后第一次构建按同一确定性规则重算。
- `evidence/kb1-token-hysteresis.md`：记录设计、离线基准、真实饱和前后对比与取舍。
- `docs/adr/0031-token-hysteresis-for-history.md`：记录上下文、决策、备选、后果与验证；ADR 0030 §8 的窗口起点说明同步限定为“相同输入 + 相同边界状态”。

**验收**

- 首次越过 token 高水位裁到低水位；随后追加少量消息保持起点；再次越过高水位才移动。
- 保持整组工具调用与结果、当前 Turn 和必需动态内容；检索不参与历史裁剪；硬预算在开销变化时仍成立。
- 真实饱和剧本的 `history@0` 次数、输入 token、cache read/miss 与历史保留量可对比；离线非饱和剧本的估算前缀变化已记录。

**验证**

- 选择器表驱动用例覆盖首次裁到低水位、追加保持、再次越界移动、过期边界回退、计数窗口优先、固定开销增大后从边界重裁、pinned 组共存与无可选历史；engine 测试覆盖两次构建间的保持/移动，以及新建 engine（无内存边界）的确定性重算。
- core 全量测试 2136/2136、core `tsc --noEmit` 通过。覆盖率：`selector.ts` 行/分支/函数 100% / 98.05% / 100%；`context-engine.ts` 94.58% / 91.11% / 75.51%，未覆盖行为既有错误、检索与 diagnostic 分支。
- 离线 `bench:cache`：Run 内 79.7%、普通 Run 内 83.2%、跨 Run 首次 65.4%，相对基线下降约 4–5 点。
- 真实饱和前后：加权 cache read 0.0% → 73.1%；历史起点保持 6 次调用后移动一次。
- 低水位对比（5 次真实饱和调用）：0.7 保留 36–44 条、76.9%；0.8 保留 42–50 条、77.4%；0.9 保留 47–51 条、58.2%（第 4 次移动）。因此默认 0.8。

**评审**

- `code-review`（Standards + Spec）2 轮与 `codebase-design` 通过。第 1 轮修复：ADR 0031/0030 漂移、覆盖数字、文档矛盾、确定性限定、表驱动标签与固定开销/恢复/pinned/空历史用例、低水位 0.7/0.8/0.9 对比；第 2 轮修复投影变化规则与剩余状态行，复核通过。

**保留**

- 固定开销增大时更旧历史不会自动回流（单向滞回）；边界仅在内存，跨进程恢复未验证；费用未计算；Agent 取证充分性未在真实游戏验证；B-2/B-3 待后续。

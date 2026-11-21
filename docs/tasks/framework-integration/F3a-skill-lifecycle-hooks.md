# F3a — 技能生命周期 Hook 机制（学习信号 → Agent 的学习机会）

- 上级：[README.md](README.md)（决策 D5）
- 前置：F1（组合内核）、F3（Session Driver / 事件接入）
- 层：Shared Infrastructure（组合层）+ Adapter（只提供事实信号的声明）
- 性质：**事实 + 反馈**。Hook 产生「学习机会」交给 Agent；生成、修订、试验、发布、弃用、整理技能，都由 Agent 自己（或它委派的有界子任务）完成
- 必需评审：`code-review` + `codebase-design`（新的扩展点、适配器声明字段）

---

## 1. 背景：MinecraftLLM 的做法与教训

| MinecraftLLM 触发器 | 机制 | 通用 / 游戏特定 | 教训 |
|---|---|---|---|
| `repeated` | 10 分钟内，长度 2–6 的动作模式重复 ≥3 次（`smith.ts:73-85`），同一模式 20 分钟内只报一次 | 通用 | **只统计重复，不要求效果已验证**（早期 habits 路径要求 `effectEvidence.verified && changed`，这一点更好） |
| `recurring` | 30 分钟内同一 `skill:failureCode` ≥3 次；退避从 10 分钟开始翻倍，最长 2 小时 | 通用 | 同一失败文本覆盖多种原因 → 学错（`shield-*` 变出 40 多个变体），根源在适配器的反馈 |
| `death` / `pain` | 适配器的 death 事件、生命值变化 → 痛感计（EMA 基线 + 自适应尖峰） | 输入是游戏特定的，计算是通用的 | death 绕过配额和改写闸门；为了解决「从未触发的技能永远凑不够 3 次使用」的死锁，加了 `deathEvidence` 豁免 |
| `noted` | Agent 自己标记 `worth_learning` | Agent 决策 | **唯一由 Agent 决定的触发器** |
| `review` / `goal` / `undone` / `efficiency` | 黎明复盘、目标停滞、效果被破坏 2 次、资源效率异常 | 混合 | — |
| 生成者 SkillSmith / CodeImprover | 后台 LLM 自动编写候选，**不征询主 Agent** | — | 11.5 小时内写了 368 次（其中 273 次是改写），一天内 96 次生成、0 次晋升；一份技能改到 v51 后又回滚到 v22 |
| 整理者 SkillCurator | 每 60 s 一次不调用 LLM 的退役检查，每 10 min 一次 LLM 整理（merge / retire / rollback） | 通用 | 6 小时内运行 89 次，挤占了生成；看到截断的代码就把正常技能当坏的退役；合并时重置了候选的证据 |
| 自动晋升、降级、回滚 | ≥3 次成功且 ok ≥ 2×fail 时晋升；成功率 <25% 时停用；新版本明显更差时自动回滚 | 通用 | 弱 verify 带来假成功（`surface-for-air` 记了 26 次「成功」，氧气却没有变化） |

**结论**：触发器本身（检测什么）很有价值，可以搬过来；但「后台系统自动写技能、自动晋升和退役」违反了 AGENTS.md §2、§3.2（Agent 自主学习；程序记录发生了什么，由 Agent 形成解释和教训）。Ludens 把这两部分拆开：

```text
事实 ──► 检测器 (Hook) ──► 学习机会 (Opportunity) ──► Agent 决定 ──► skill__manage / learning__* / 委派子任务
         ▲                      │                                  │
 适配器只声明事实信号            └─ 去重 / 退避 / 配额 / 批处理      └─ Registry 闸门：validation + observed trial
```

## 2. 回答「是否让 Adapter 来做」

**不让适配器驱动技能生命周期。** 原因：

1. 生命周期决策是策略（AGENTS.md §2.2），不能放在适配器里；
2. 如果每个适配器各写一套，就会把游戏特定的学习逻辑带进框架，违反 §4；
3. MinecraftLLM 的教训说明，问题大多出在**反馈的质量**上，而这恰恰是适配器应该负责的部分。

适配器只做两件事：

- **声明事实信号（data-only）**：在模块或 manifest 中声明哪些游戏事件属于通用语义类别（例如「严重挫折」），并给出强度字段。见 §4。
- **保证反馈可区分**：失败码和证据能区分不同原因（F6 一致性检查 C3）。这是学习质量的前提。

生命周期的**检测、节流、投递**放在组合层，与游戏无关；**决策**交给 Agent。

## 3. 设计

### 3.1 概念

```ts
/** A fact-only signal; never contains advice or a next step. */
interface LearningSignal {
  kind: LearningSignalKind;
  key: string;                         // dedupe key, e.g. "recurring:minecraft.java/block.mine@1.0.0:target_unreachable"
  severity: "info" | "notable" | "severe";
  facts: Record<string, string | number | boolean>;   // bounded, schema-checked
  evidenceRefs: EvidenceRef[];         // executionIds, event ids, world revisions, registry mutation ids
  observedAt: string;                  // wall clock; online observation only
  source: "generic_detector" | "adapter_declared" | "registry" | "agent";
}

interface LearningOpportunity {
  opportunityId: string;
  kind: LearningSignalKind; key: string; severity: LearningSignal["severity"];
  occurrences: number; firstSeenAt: string; lastSeenAt: string;
  facts: Record<string, string | number | boolean>;
  evidenceRefs: EvidenceRef[];         // capped (e.g. 10), newest first
  relatedSkills: SkillRef[];           // at most 3, exact refs (lesson: bounded material)
  status: "open" | "delivered" | "snoozed" | "dismissed" | "addressed";
}
```

`LearningSignalKind`（v1）：

| kind | 检测器 | 输入事实 | 默认阈值（可配置） | 默认投递 |
|---|---|---|---|---|
| `repeated_success_sequence` | 通用 | P6 / L4：Agent 发起的 `skill__execute` 序列，且**每一步都有完成证据，并且 World 观察到了变化**（吸取 MinecraftLLM `repeated` 的教训） | 30 分钟内，长度 2–6 的同一序列（按 SkillRef + 关键参数的签名）重复 ≥3 次 | 被动（放进下一个 Run 的 tail） |
| `recurring_failure` | 通用 | 同一 SkillRef + 同一错误码 | 30 分钟内 ≥3 次；退避 10 min → 2 h 翻倍；排除 cancelled、invalid_arguments | 被动；同一 key 第 3 次出现时升为 `deliberate_wakeup` 提示 |
| `effect_reverted` | 通用（需要 World 能力） | Agent 的执行使实体状态从 A 变为 B，之后又观察到回到 A | 30 分钟内 ≥2 次 | 被动 |
| `setback` | 适配器声明（§4）+ 通用计算 | 声明为 `setback` 的事件及其强度 | `severe` 立即投递；其余按痛感计（EMA 基线 + 自适应尖峰，算法搬自 MinecraftLLM，输入换成通用强度） | `severe` → `deliberate_wakeup`；尖峰 → 被动 |
| `skill_thrash` | 通用 | 同一类场景中技能 A、B、A 交替选用 | ≥3 次 | 被动，只报告，**不**把输家降为 advisory |
| `untried_candidate` | registry | 候选创建后，在 N 个 Run 内没有 trial | N = 10 | 被动 |
| `skill_underperforming` | registry + L4 | 已发布 release 的近期结果 | ≥4 次中成功率 <25% | 被动；**不自动停用** |
| `catalog_hygiene` | registry + capabilities 分析 | `analyzeSkillConflicts`、`compareSkills`、`assessSourceRetirement`、候选数量 | 候选 ≥ 8，或新冲突 ≥ 3，或有可退役的来源；与上一次间隔 ≥ 30 分钟在线时间，且目录签名有变化 | 被动；Agent 可选择进入「整理」 |
| `agent_flagged` | Agent | Agent 调用 `learning__flag`（新增，见 §3.4） | — | 按 Agent 指定的时间（或被动） |

### 3.2 Learning Signal Hub（组合层）

- **注册**：`hub.registerDetector(detector)`。detector 是只读的纯函数加状态机：`{ id, subscribes: ("execution" | "event" | "world_ingest" | "registry" | "session")[], onFact(fact) → LearningSignal[] }`。框架内置 §3.1 中的通用检测器；适配器**不注册代码检测器**（v1），只提供 §4 的声明。
- **节流**（教训汇总）：
  - 按 `key` 去重合并；同一 `key` 冷却 20 分钟；`recurring_failure` 用指数退避；
  - 批处理：非 severe 的机会最多攒 180 s 或 4 条再一起投递；
  - 配额：每小时最多投递 12 个机会（`severe` 不受限，但同一 key 的 severe 仍有 2 分钟冷却）；
  - **年轻技能保护**：相关技能的 release 使用次数 <3 时，`recurring_failure` 和 `skill_underperforming` 只累计、不投递，除非出现 `severe`（解决 MinecraftLLM 的 death 死锁问题，同时避免过早改写）；
  - 时间一律按**在线观察时间**计算：暂停和离线区间不计入窗口（AGENTS.md §3.3）。
- **持久化**：`sessions/<key>/learning-opportunities.json`（机会状态和检测器的小状态），重启后恢复；离线期间不产生信号。

### 3.3 投递给 Agent

- Hub 作为一个**组合层拥有的事件源**，通过 `events.sourcesForSession` 接入（L3-E §5.3 规定的唯一入口；不新建事件总线）。事件类型为 `ludens.learning.opportunity`，`EventHandling` 提示按 §3.1 的「默认投递」列设置。
- 事件内容只包含事实：kind、occurrences、facts、证据引用、相关技能的精确 ref。**不包含**「建议你生成技能」之类的文字（负向测试逐字断言）。
- 被动机会进入下一个 Run 的 tail（C1 之后）。为了缓存稳定，按 opportunityId 排序，最多展示 3 条，其余只给计数。
- Agent 的可选动作（都是已有能力或很小的新增）：
  - 直接处理：用 `skill__manage derive / revise / validate / record_trial / publish / deprecate / disable`，或用 `learning__propose / review` 形成教训；
  - **委派起草**：让 research subagent（P8，已有）在有界预算内起草 IR 或比较候选，结果作为候选交回 Agent，Agent 决定是否提交。这是 Agent 选定的有界操作，属于 assistance；
  - 搁置或忽略：`learning__opportunity` 工具的 `snooze` / `dismiss`（§3.4）。

### 3.4 新增工具（composition，通过 `tools.initial` 注入，放在按需工具包 `learning` 中）

| 工具 | 作用 | 副作用 |
|---|---|---|
| `learning__opportunities` | `list` / `read` / `snooze(until)` / `dismiss(reason)` / `mark_addressed(evidenceRef)` | 只修改机会的状态 |
| `learning__flag` | Agent 自己标记「这件事值得学习」，附上证据引用（对应 MinecraftLLM 的 `noted`），可指定稍后提醒 | 创建一个 `agent_flagged` 机会 |

`mark_addressed` 需要给出证据（例如候选的 mutationId 或教训的 memory 记录），只是状态记账，不代表学习成功。

### 3.5 技能生命周期的阶段 Hook（观察用）

Registry 的每次 mutation（create / revise / validate / trial / usage / publish / deprecate / disable / revoke），以及 L4 的每次执行结束，都会产生一条 `skill.lifecycle` 观察事件：

- 进入 F4 SSE（UI 中的技能面板据此展示演化历史）；
- 作为 `registry` 输入喂给检测器（例如 `untried_candidate`、`catalog_hygiene`）；
- **不**触发任何自动的状态变更。

### 3.6 明确不做（与 MinecraftLLM 的差异）

| MinecraftLLM | Ludens |
|---|---|
| 后台 LLM 自动生成候选 | 只投递机会；起草由 Agent 自己做，或由它委派 |
| 满足阈值后自动晋升 | 只能由 Agent 调用 `publish`，并受 Registry 闸门约束（validation + observed trial） |
| 成功率低时自动停用、自动回滚 | 只报告 `skill_underperforming`；可选的安全隔离见下方 |
| 输家技能被降为 advisory | 只报告 `skill_thrash` |
| 容量超限时自动退役 | 只报告 `catalog_hygiene` |

**可选的安全隔离（默认关闭，按 Session 配置）**：技能执行出现**实现层面**的错误（例如 IR 运行时异常、超出 effect 上限、grant 被拒）连续 N 次时，由组合层暂时从该 Session 的 grant 中移除这个 skill。这算作约束，不算策略，必须产生 notice 告知 Agent，并在 UI 中标记为「系统执行」。玩法层面的失败（例如目标不可达）**不**触发隔离。

## 4. 适配器的信号声明（data-only）

在 `GameAdapterModule` 中新增一个可选字段，与 ADR 0029 一起评审：

```ts
readonly learningSignals?: readonly {
  eventType: string;                  // adapter's own event type, e.g. "player.died"
  category: "setback";                // v1 only "setback"; more categories need review
  severity: "notable" | "severe";
  magnitudeField?: string;            // numeric event field feeding the pain-meter, e.g. "healthLost"
  factFields?: readonly string[];     // event fields copied into LearningSignal.facts (bounded)
}[];
```

- 只能引用适配器事件合同里已有的字段，安装时由 Package Loader 校验（F2-T1 增加这一项检查）；
- 不能包含建议、目标或技能名；
- 例：Minecraft 适配器可以把 `player.died` 声明为 `severe setback`，`factFields: ["cause", "dimension"]`；把生命值下降声明为 `notable setback`，`magnitudeField: "healthLost"`。

F6 一致性检查新增 **C11**：声明的字段都存在；声明中不含文本建议。

## 5. 任务卡

### F3a-T1 合同与 Hub 骨架

- 在 `@ludens/composition/learning-signals` 中实现 §3.1 的类型和 §3.2 的 Hub（注册、去重、冷却、退避、批处理、配额、在线时间窗口、持久化）。
- **测试 seam**：`createLearningSignalHub({ clock, store })` 的公开 API，配合注入的时钟。表驱动：冷却、退避序列（10 → 20 → 40 … → 120 分钟）、批处理边界、配额、severe 例外、暂停区间不计时、重启恢复。

### F3a-T2 通用检测器

- `repeated_success_sequence`（必须有完成证据 + World 变化）、`recurring_failure`、`effect_reverted`（没有 World 能力时自动不注册）、`skill_thrash`、setback 痛感计。
- **测试 seam**：detector 的 `onFact` 输入输出（纯数据）。
- 负向用例：
  - 只有重复、没有效果证据 → 不产生信号；
  - cancelled 或参数无效的失败不计入；
  - 不同错误码不合并。

### F3a-T3 Registry 与 L4 生命周期观察

- `skill.lifecycle` 事件；`untried_candidate`、`skill_underperforming`、`catalog_hygiene`（调用 capabilities 已有的 `analyzeSkillConflicts`、`compareSkills`、`assessSourceRetirement`，只取事实）。
- 负向用例：没有任何代码路径调用 registry 的写操作（用一个监视用的 registry 断言零写入）。

### F3a-T4 投递与工具

- 组合层事件源接入 `sourcesForSession`；`learning__opportunities`、`learning__flag`；tail 中的展示规则（≤3 条，排序稳定）。
- 负向用例：事件和 tail 文本中不含建议性措辞（对固定措辞列表做断言，并检查结构上只有事实字段）；机会被 dismiss 后，同一 key 在冷却期内不再投递。

### F3a-T5 适配器声明与安装校验

- `learningSignals` 字段的类型、校验和 Package Loader 检查；gridworld 声明一个 `severe setback`（例如「踩到陷阱格」，这是 gridworld 自己的原创设定）。
- 端到端：gridworld 触发 setback → Agent 收到 deliberate 唤醒 → 脚本化模型调用 `skill__manage derive` → 候选创建 → `untried_candidate` 计时开始。

### F3a-T6（可选，需要单独确认后开启）安全隔离

- 按 §3.6 实现；默认关闭；有 notice；UI 中标记为「系统执行」。

## 6. 验收

- 在 gridworld 的 2 小时脚本化运行中：机会投递数在配额以内，没有同一 key 的风暴；所有技能状态变更都能追溯到一次 Agent 工具调用（审计扫描）。
- F6-E5 真实模型运行中：记录机会数、Agent 采纳率（之后 30 分钟内对应 key 出现了 skill__manage 或 learning__* 调用）、候选数、发布数，以及改写次数与生成次数的比值（对照 MinecraftLLM 的 273/368）。

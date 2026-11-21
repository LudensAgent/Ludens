# Minecraft 技能契约错配与行动连贯性：根因分析与改进方案

| 项目 | 内容 |
|---|---|
| 记录日期 | 2026-11-21（Asia/Shanghai） |
| 状态 | **分析完成；D1–D6 已于 2026-11-21 按建议批准；α 与 β（K1/K2/P1/P5/P6）已完成（Ludens 侧）；δ 的 P4 已完成（Ludens + Adapter），待 E4 实测。γ 实质完成（遗留：A2/A3 复审、S2 生产装配 E2/E4、P2 inventory/nearby 聚合、K4 E5 指标）；δ 的 P3 与 P4 已实现，P4 待 E4 实测**。本文给出根因、方案、已定决策与实施进度 |
| 证据会话 | 控制面会话 `curio-test-01-2854`，数据目录 `E:/LudensAgent/ludens-minecraft-data-b19`。核心会话：`ses_91c12944-…`（05:59–09:00，deliberate 为主）、`ses_c1caac1f-…`（10:05–12:18，fast）、`ses_34f99073-…`（12:34–12:43，fast，最新代码） |
| 对照实现 | `E:/Repos/MinecraftLLM`（旧 Curio，`1d5ded54`） |
| 上游文档 | [Minecraft 动作连贯性实施方案](../minecraft-action-continuity.md)、[已知问题：契约与缓存](known-issues-tool-contract-and-cache.md)、[ADR 0008](../../adr/0008-execution-runtime-p6.md)、[ADR 0019](../../adr/0019-capabilities-package-and-execution-boundaries.md) |

本文回答两个问题：

1. 渐进披露的技能契约为什么与运行时校验对不上，导致 Agent 无法正常移动。
2. 与旧 Curio 相比，Ludens 中 Agent 的行动连贯性为什么差这么多。

方案按 AGENTS.md 的分层给出。每项都标明它属于事实、能力还是执行辅助。目标、方法、顺序与资源投入仍由 Agent 决定。

---

## 0. 摘要

### 0.1 一句话结论

- **契约问题。** Agent 能读到的契约只有字段名和类型。真正决定"合法"的枚举、单位、范围和整数要求，写在 Adapter 的命令式读取器里，并且只在执行被 P6 接纳之后才校验。Adapter 其实已经为每个模板写好了 `inputConstraints`，生产路径却没有任何调用方把它们送到 Agent 面前。结果是 Agent 只能靠失败的执行逐个试出合法值。每次试错都要花掉一整轮 Turn。
- **连贯性问题。** 旧 Curio 一次 LLM 决策提交一个多步 Activity，外加一个预排的 `next`。思考与身体并行，单步失败先在本地恢复。Ludens 现在对每一个原子动作都要走一遍完整流程：Run 交接结束 → 终态通知 → 新 Turn → 重建上下文 → 重新发现技能和契约 → 再调用 LLM。叠加上下文里没有当前状态快照、同一终态被唤起两次、空闲心跳 120 秒、deliberate 模式粘滞等问题，执行时间只占会话时间的 **0.6%**。

### 0.2 关键数字

| 指标 | `ses_91c12944`（180.7 min） | `ses_34f99073`（9.4 min，最新） |
|---|---|---|
| 技能执行次数 / 执行实际耗时 | 143 次 / **69.1 s**（占 0.6%） | 9 次 / 3.6 s |
| LLM 调用次数 / 总耗时 | 515 次 / **10,341 s**（占 95%） | 68 次 / 168 s |
| 单次 LLM 调用中位耗时 / 输入 token | 18.5 s / 37.8k（reasoning 开启，输出约 3k） | 2.0 s / 12.3k |
| 相邻两次执行间隔（中位 / p90） | 40.8 s / 155 s | 11.1 s / 282 s |
| 每个 `skill__execute` 前的 assistant 消息数（中位 / 均值） | 2 / 3.2 | 3 / 6.2 |
| Turn 总数 / 其中重复唤起 | 208 / **73**（`execution_*` 第二路，payload 被省略） | 16 / 4 |
| 等待空闲心跳的时间 | — | **362 s**，占 64% |
| 位移结果 | 06:40 至 10:47 一直被困在 (-804, 89, -168) 附近约 1 格范围内 | 0 次移动 |

### 0.3 根因总表（按对连贯性的影响排序）

| ID | 根因 | 归属层 | 影响 |
|---|---|---|---|
| R1 | 每个 `skill__execute` 返回 `running` 后，Run 都以 `external_handoff` 结束，即使动作只持续 300 ms | Core Agent Loop / P6 | 每个原子动作至少多出 1 个 Turn，以及 2–3 次 LLM 调用 |
| C1 | 契约 DSL 只有结构。语义约束放在 Adapter 读取器里，不可披露 | L6 契约 / Adapter | 57 次接纳后的 `invalid_input`（占全部 210 次执行的 27%） |
| C2 | Adapter 的 `inputConstraints` 已存在，但没有生产调用方 | Adapter / Composition | Agent 读不到已经写好的约束 |
| C3 | 语义校验发生在 P6 接纳之后，结果走异步失败通知 | L4 / Adapter 端口 | 一次参数笔误要花掉一整轮 Turn |
| R2 | 同一终态经 P6 通知和 Driver 观察者两路唤起 | Composition Driver | 35% 的 Turn 属于重复唤起 |
| R3 | 上下文没有当前状态快照，`world__status` 还把数小时前的事实标为 `current` | Context / World State | 每次行动前都要查询，并且被旧事实误导 |
| R4 | 空间感知缺失：`dimension` 未上报，读窗固定在世界原点 ±16 | Adapter / Composition | 看不到方块，找不到目标，`move.travel_to` 使用 0 次 |
| C4/C5 | 契约读取入口难用（25% 的 `resource__read` 因锚点失败），fast 历史窗口只有 20 条 | Core Resources / Context | 每次行动前平均 1.9 次发现或读契约 |
| R5 | 文本收尾后的 Turn 要等 120 s 空闲心跳才继续 | Driver | 最新会话 64% 的时间在空等 |
| R6 | Agent 请求 deliberate 后一直保持 deliberate，事件触发也不回落 | Reasoning mode | 单次调用 18.5 s |

---

## 1. 证据范围与方法

- 读取了 b19 数据目录中全部 27 个核心会话的 `turns.jsonl`、`runs.jsonl`、`executions.jsonl`、`transcript.jsonl` 和 `p6-journal/*.json`，以及 `curio-test-01-2854/llm-traces` 下的 995 次调用（`meta.json` / `input.json` / `output.json`）。
- 执行结果按 `p6-journal` 的 `lastKnown.summary` 归类，技能 ID 通过 `toolCallId` 关联到 transcript 中的 `skill__execute` 参数。
- 位置序列取自 `deployment/materials/*.json` 中移动类技能回执的脚位。
- 时间均为本地时间（UTC+8）。trace 的 `at` 字段是 UTC。
- 临时分析脚本放在仓库外的 `E:/LudensAgent/_analysis/`（`timeline.py`、`execstats.py`、`gaps.py`、`between.py`），不随本文提交。复现时把会话目录作为参数传入即可。
- 本次分析没有启动 Minecraft，也没有发起模型调用。

---

## 2. 问题一：渐进披露的契约与运行时校验不一致

### 2.1 现象

全部 b19 会话中，**已被接纳**、随后又被 Adapter 以 `invalid_input` 拒绝的执行共 57 次，占 210 次执行的 27%。下表按字段列出可归类的 54 次（journal 中每条摘要出现两次，已去重）：

| 被拒字段与 Adapter 规则 | 次数 | Agent 读到的契约 |
|---|---|---|
| `direction` 必须是 `N, NE, E, SE, S, SW, W, NW` 之一（`move.step`、`move.explore_toward`、`block.excavate`） | 21 | `direction: string` |
| `block.excavate` 的 `mode` 必须是 `tunnel` 或 `stairs` | 11 | `mode: string` |
| `look` 的 `pitch` 是弧度，范围 ±π/2；`yaw` 范围 ±4π | 6 + 2 | `pitch: number` |
| `arrival.kind` 必须是 `exact`、`near` 或 `reach-block` | 4 | `kind: string` |
| `target.x`、`waypoints[0].x` 必须是整数坐标 | 3 + 1 | `x: number` |
| `timeoutMs` 必须是 1–8000 的整数 | 3 | `timeoutMs: number` |
| `target.kind` 必须是 `cell`、`feet` 或 `entity` | 2 | `kind: string` |
| `maxDrop` 必须是 1–16 的整数 | 1 | `maxDrop: number` |

执行前就被结构校验拒绝的（`contract_mismatch` 和 `skill_not_found`）共约 30 次，其中多数是猜错字段名，例如 `distanceBlocks`、`radius`、`maxSeconds`、`boundary`。

读契约本身也很费劲：

- 242 次 `resource__read` 中，**61 次**（25%）失败，报错为 `capability documents require an exact version/contentHash anchor`。
- 5 次失败是因为传了 `maxChars`。
- 若干次是 Agent 自己拼出的 `documentId`，返回 not found。
- 2 次请求了 `section: unknownFrontierPolicy`，Agent 想读单个字段的说明。

ses_34f99073 是一段典型样本：

- 12:34:18 执行 `look {pitch:30}`，被接纳后失败。
- 12:34:19 产生一个 `game_event` Turn。
- 12:34:21 改成 `pitch 0.5236`，执行成功。
- 12:34:37 又来一个重复的 `execution_failed` Turn。
- 12:43:22 同一会话里再次执行 `look {pitch:-85}`，又失败。12:34 时学到的"弧度"这条约束已经被挤出了历史窗口。

### 2.2 根因链

**C1 · 契约 DSL 只能表达结构，语义规则写在命令式代码里**

- `SkillDataSchema` 只有 `string | number | boolean | null | array(maxItems) | object(optional, additional)` 这几种。它没有 enum、整数、范围、单位，也没有字段说明（[contracts.ts:19](../../../packages/capabilities/src/validation/contracts.ts#L19)）。
- 契约投影只描述结构（[schema-description.ts](../../../packages/capabilities/src/validation/schema-description.ts)，[capability-provider.ts:885](../../../packages/core/src/extensions/capability-provider.ts#L885)）。
- Adapter 的契约资产因此只能写成 `"pitch": {"type": "number"}`，见 `curio-minecraft-adapter/assets/contracts/minecraft-java-1.20.1/look.input.contract.json`。
- 真正的合法性判断在 Adapter 的读取器里，例如 `src/base/input.ts:122`（整数坐标）、`:166`（枚举）、`src/base/templates.ts:266`（八方位）、`src/base/capability-templates.ts:271/893`。

于是同一份输入有两个校验源。Agent 只能看到其中较宽松的那一个。

**C2 · Adapter 已有语义约束，但没有接到 Agent 能读到的地方**

- Adapter 模板里已经有 `inputConstraints`。例如 `look` 写的是 `yaw: "finite radians"`、`pitch: "radians in [-PI/2, PI/2]"`、`timeoutMs: TIMEOUT(8_000)`，见 `src/base/action-templates.ts:1179`。类型定义在 `src/base/templates.ts:99-115`，注释原话是 "constraints the closed L6 schema cannot express"。
- 这些约束只会经 `planMinecraftBaseManuals()`（`src/base/manual.ts:202`）进入 B11 操作手册。在 Adapter 和 Ludens 两个仓库里，这个函数**都没有生产调用方**，只在 `src/base/index.ts` 导出。
- 部署后的 `knowledge.sqlite` 只有 34 篇百科文档，一篇操作手册都没有。
- 约束是自由文本，已经和读取器不一致：`look.yaw` 写的是 "finite radians"，读取器实际要求 ±4π。

**C3 · 语义校验在 P6 接纳之后执行，一次笔误要花掉一整轮 Turn**

- Adapter 端口在 `invoke()` 里才调用 `validateInputs`，见 `curio-minecraft-adapter/src/operations/port.ts:164-187`。到这一步时，Ludens 已经分配了执行 ID，P6 已经接纳了这次执行。
- 所以 `skill__execute` 同步返回的是 "is running"，Run 随即以 `external_handoff` 结束（见 R1）。
- 300 ms 后失败作为终态通知到达，又要经两路唤起（见 R2）。
- 一个本可以当场返回的字段错误，就这样变成"结束 Run → 新 Turn → 重建上下文 → 至少 1–2 次 LLM 调用"。b19 会话中这类往返共 57 次。

**C4 · 契约读取入口的锚点规则与列表返回的形状不一致**

- `capability__list` 的每一项都给出 `documentRef: {providerId, documentId, version, contentHash}`。
- `resource__read` 却要求把 `version` 和 `contentHash` 拆成平铺参数。没有拆出来时，模式默认成 `latest`（[resource-tools.ts:431-438](../../../packages/core/src/extensions/resource-tools.ts#L431)），技能 provider 遇到 `latest` 直接拒绝（[capability-provider.ts:1071](../../../packages/core/src/extensions/capability-provider.ts#L1071)）。
- 实际上 `documentId` 本身就是 `skill.base64(["ns","id","ver","sha256:…"])`，锚点已经编码在里面，要求再传一遍纯属冗余。
- 61 次失败都是这一个原因。

**C5 · 读到的契约留不住**

- fast profile 的历史窗口是 `maxHistoryMessages 20 / historyRetainMessages 12`，见 [context/types.ts:73](../../../packages/core/src/context/types.ts#L73) 和 profile `curio-test-01.json`。
- 每次工具调用和它的结果各占一条消息，所以大约 6–8 步之前读到的契约就会被裁掉。
- 上下文里也没有专门承载"本会话已确认的契约"的位置。
- 结果：ses_91 的 150 次 `skill__execute` 伴随 124 次 `capability__list` 和 154 次 `resource__read`。每次行动前平均要发现或读契约 1.9 次，大部分是重复读取。

**C6 · 跨来源的标识格式没有对齐**

- 世界事实里实体写作 `minecraft:entity:16369`，而 `item.pickup.entityId` 要求 `number`。
- 单元格目标要求整数，脚位却是连续坐标。`walk.waypoints` 技能入口拒绝小数，底层动作却接受。
- 这类"值从哪里来、要怎么转换"的语义，现在没有任何披露。

### 2.3 与"不能正常移动"直接相关、但不属于契约的阻塞

即便契约全部正确，以下问题仍会让移动失败。它们需要在同一批验收中一起处理：

| ID | 现象 | 根因与证据 |
|---|---|---|
| S1 | 22 次 `resource__query {source:"spatial"}` 返回 `provider_not_found` | `Host.readEnvironmentIdentity()` 不上报 `dimension`，所以 `spatialFor` 返回 `undefined`（`curio-minecraft-adapter/src/module.ts:1658`，[adapter-module.ts:209](../../../packages/composition/src/adapter-module.ts#L209)）。Adapter 工作区已有未提交的修复 `docs/tasks/environment-dimension-fix.md` |
| S2 | 修复 S1 之后，读窗仍然覆盖不到角色所在区域 | `DEFAULT_SPATIAL_READ_WINDOW` 是绝对坐标 `[-16,-64,-16]..[16,128,16]`（`src/module.ts:420`），角色却在 x≈-804、z≈-168 |
| S3 | `item.pickup` 有 15 次 `drop_not_observed` | `world__status` 把 7 小时前（离线区间之前）观测到的掉落物标为 `freshness: current`，Agent 据此去捡已经消失的物品 |
| S4 | `move.step` 有 15 次 `edge` 停在 0.10 格、16 次 `blocked`；`move.travel_to` 使用 0 次 | 没有空间事实，Agent 无法给出目标坐标，只能用 1–3 格的盲走步。回执没有落点几何，Agent 判断不了是真悬崖还是可以下的台阶。角色在 06:40 至 10:47 一直困在约 1 格范围内（见移动回执位置序列） |

---

## 3. 问题二：行动连贯性

### 3.1 时间都花在哪里

- **ses_91c12944（deliberate 为主）。** Turn 忙碌时间 10,692 s，占会话跨度 10,842 s 的 98.6%。其中 LLM 调用 10,341 s，技能执行只有 69 s。会话在第一次 `reasoning__request_mode` 之后一直保持 `currentReasoningMode: deliberate`，runs 记录里 1563 条是 deliberate、23 条是 fast。每次调用约输出 3k token 的 reasoning，所以中位耗时 18.5 s。
- **ses_34f99073（fast）。** Turn 忙碌只有 199 s，但有 362 s 在等 3 次 `idle_heartbeat`。Agent 以总结文本收尾、没有发起执行之后，Driver 要等 120 s 才给下一次思考机会。
- **每个动作的固定开销。** 每个 `skill__execute` 之前中位要 2 条、均值 3.2 条 assistant 消息。典型序列是：读终态或 `skill__result` → `world__status` / `capability__list` / `resource__read` → `skill__execute`。

### 3.2 与旧 Curio 的机制对比

| 维度 | 旧 Curio（`E:/Repos/MinecraftLLM`） | Ludens 当前 | 差距带来的后果 |
|---|---|---|---|
| 一次决策提交多少 | 一个 Activity，含 1–6 步并可重复（`repeat ≤ 12`），外加预排的 `next`（`src/mind/prompt.ts:241-253`，`activity.ts:649`） | `skill__execute` 每次只能启动一个技能（工具描述原文 "Start exactly one pinned Skill execution"） | 每个原子动作都要一次 LLM 往返 |
| 动作粒度 | 常用技能本身就是长委托：`travel_to` 最长 600 s，`gather` 可达 32 个，`explore_toward` 16–512 格（`src/skills/movement/travel-to.ts:95-112`） | 有 `move.travel_to`，但没有空间事实就无法使用，实际都在用 `move.step` | 一次执行平均 0.5 s，之后跟着几十秒思考 |
| 思考与身体 | 思考异步进行（`mind.ts:2065+`），身体不等。快结束时预先思考下一步（`mind.ts:259, 608-613`）。决策落地后立即 `kick()`（`mind.ts:2308`） | 动作被接纳后 Run 结束；终态到达后才开始新 Turn | 动作和思考严格串行 |
| 下一步如何启动 | 步骤成功后 `nextStep()` 直接派发，不调用 LLM（`activity.ts:730-748`，`mind.ts:750-783`） | 每一步都要等 LLM | 零中间调用的路径不存在 |
| 失败处理 | 先本地处理：可选步骤跳过、有证据变化时有界重试、调用已学到的恢复技能，最后才重新规划（`activity.ts:942-1157`，`mind.ts:1729-1816`） | 每次失败都唤起 Agent 两次 | 失败越多越慢 |
| 每次调用携带的感知 | 完整快照：身边方块、出口、生物、资源方向与距离、身体、背包、当前 Activity、此刻原因（`prompt.ts:904-1013, 1386-1401`） | 只有触发事件，而且 "Payload omitted"。位置、背包和周边都要用工具查 | 每次行动前要做 1–3 次查询 |
| 参数披露 | 每个技能有 `argsDoc` 和 `validate()`，写明枚举、单位和范围（`src/skills/types.ts:134-160`）。常用动作放在系统提示里，其余按名称查询 | 结构契约要按需读取，语义约束不可见 | 只能靠失败来学习 |
| 空闲时 | 跑 `glance` 填充动作（`mind.ts:975-987`）；没有活动时立即思考（`mind.ts:591-595`） | 等 120 s 心跳 | 空等 |

旧 Curio 自己也遇到过"工作 8 秒、站着想 9 秒"的问题，后来通过预排 `next` 解决（README.md:212、233）。它在 2026-11-13 的日志中，相邻 Activity 启动间隔中位 17 s，平均每个 Activity 2 步。Ludens 现在的单动作间隔为 40.8 s，而一个动作只相当于旧实现的一个步骤。

### 3.3 根因

**R1 · Run 在每个 `running` 结果上交接结束，没有"短动作同步完成"的路径**

- [agent-loop.ts:873-889](../../../packages/core/src/agent/agent-loop.ts#L873) 的逻辑是：只要工具批次里有任何 `running` 结果，Run 就以 `external_handoff` 结束。
- `look`、`move.step`、`block.mine` 的实际耗时是 0.2–0.7 s，比一次 LLM 调用短一个数量级，但同样要走 "结束 Run → P6 终态 → 唤起 → 新 Turn"。
- 新 Turn 的上下文只剩历史窗口。Run 内的工作状态（刚读的契约、刚确认的位置）要么已被裁掉，要么得重新确认。

**R2 · 同一终态被唤起两次**

- P6 Notice Bridge 通过 `wakeup-delivery` 产生 `game_event / execution_*` Turn，消息里带完整摘要。
- 与此同时，Driver 的 `ingestExecutionEvent` 把同一事件压入 `pendingExecutions`，见 [driver.ts:520-575](../../../packages/composition/src/driver.ts#L520) 和 [driver.ts:284-321](../../../packages/composition/src/driver.ts#L284)，再产生 `execution_failed` / `execution_completed` Turn。这一路的 payload 在上下文里显示为 "Payload omitted"。
- ses_91 中 208 个 Turn 有 73 个来自第二路。Agent 在输出里多次写出"重复信号，不再回应"，但每次重复仍要花 1 次以上的 LLM 调用和缓存。
- [动作连贯性方案](../minecraft-action-continuity.md) 批次一已经列出这一项，本文把它提到第一优先级。

**R3 · 每次调用都缺少当前状态快照，已有的事实还会误导**

- `runtime_context` 里只有工具指引和触发事件，没有自身位置、生命、饱食度、背包、手持物、周边方块，也没有正在进行的执行。
- `world__status` 首页先列出 7 小时前观测到的实体，并标为 `current`。自身事实要翻到第 2 页以后，还要 `context__read` 才能看全。ses_34 在 12:39 用了 4 次调用才拼出背包和饱食度。

**R4 · 没有空间事实，只能盲走一步**

- 原因同 S1、S2。`block.mine` 要求"已观测到的方块和精确坐标"，`move.travel_to` 要求目标坐标，这两个前提在会话里都无法满足。
- Agent 退回到 `move.step` 和 `block.excavate` 试探。每次失败只得到 `edge`、`blocked` 或 `headroom_blocked`，没有周边几何可以据此修正。

**R5 · 空闲心跳太长，又没有"继续"的表达方式**

- `spec.driver.idleHeartbeatSeconds = 120`。
- Agent 以文本收尾、没有挂起执行时，Driver 只能等心跳。Agent 有 `session__schedule_wakeup`，但它要自己估一个延迟（ses_34 里选了 60 s），而且没有"立即继续"的语义。

**R6 · 推理模式粘滞，上下文偏大**

- ses_91 在第一次 `reasoning__request_mode` 之后一直是 deliberate：64k 输入预算、reasoning 开启、输出约 3k token。
- `execution_failed` 的 trigger 默认是 fast（[profiles.ts:190](../../../packages/composition/src/profiles.ts#L190)），但会话级的 `currentReasoningMode` 覆盖了它。
- 此外，能力列表单页有 4.5–4.9k token（见已知问题文档）。重复列出这些页面会继续推高输入。

---

## 4. 改进方案

### 4.1 设计原则

- 框架提供事实、能力和执行辅助：约束、状态、回执和预校验。Agent 决定做什么、按什么顺序、投入多少。
- "零中间 LLM 调用"只适用于 **Agent 自己提交**的序列或续接，系统不替 Agent 选择下一步。
- 所有新增的上下文内容都是动态事实，放在 user message 的 `runtime_context` 里，系统提示保持稳定（AGENTS.md §5）。

### 4.2 契约（K 系列）

| ID | 方案 | 层 / 性质 | 验收 |
|---|---|---|---|
| **K1** | **把语义约束做成可声明、可校验的单一来源。** 给 `SkillDataSchema` 的标量加可选字段：`enum`、`integer`、`minimum` / `maximum`、`unit`（例如 `rad`、`block`、`ms`）、`description`（短句，只写事实）。L6 validator 在执行前校验这些字段，`describeDataSchema` 负责渲染。Adapter 把读取器里的规则迁入契约资产，读取器保留作为纵深防御，并加一组**契约与读取器一致性测试**：对每个模板，用契约给出的边界值和越界值驱动读取器，断言两者判断一致 | L6 公共合同 + Adapter 资产；事实 / 约束。**已批准**（D1） | §2.1 表中全部字段都能从 `inputContract` 读到。越界值在 `skill__execute` 同步返回字段级原因，不产生执行 ID。一致性测试覆盖全部 36 个 Base 模板 |
| K1′ | （K1 获批前的过渡方案）在 `l6-skills` 的 `inputContract` 投影里附加 Adapter 的 `inputConstraints`，标注 `Constraint source: adapter semantic constraint`。它们来自可信包，按精确 SkillRef 绑定。同时修正 `look.yaw` 这类已经与读取器不一致的文本 | Composition / Adapter；事实 | 读到的约束与读取器的一致性测试通过。K1 落地后移除 |
| **K2** | **把语义校验前移到接纳之前。** `skill__execute` 在 P6 接纳前，通过执行端口的只读 `validateInputs` 接缝调用 Adapter 已有的校验，失败时同步返回 `invalid_input` 和字段路径。这一步不分配执行 ID，不唤起，也不写 journal | L4/P6 端口合同；约束。**已批准**（D2） | 重放 §2.1 的 57 个输入：全部在同一个 Run 内同步拒绝，Turn 数和 Run 数都不增加。已接纳的执行在副作用发生前仍由 Adapter 重新校验 |
| **K3** | **让读取入口直接接受列表返回的形状。** `resource__read` 接受 `documentRef` 对象原样传入。`documentId` 可以解码出锚点时直接按 exact 读取。报错文本给出正确的调用形状。`capability__list` 的每个技能项增加一行签名，例如 `look(yaw: number rad [-4π,4π], pitch: number rad [-π/2,π/2], timeoutMs?: int ms [1,8000])`，有长度上限，超长时标记截断并引导读取完整契约 | Core Resources；能力。签名扩展属于已知问题文档里的 A-4，现在有证据支持启用 | 重放 61 次锚点失败的请求，全部成功。列表单页 token 增量控制在 15% 以内（按 provider 上报值） |
| **K4** | **在会话内保留已确认的契约。** `runtime_context` 增加一个动态段"本会话已用技能"，最多 N 项（建议 8）：精确 SkillRef 加签名行，按 `contentHash` 去重，最近使用的排前 | Context；事实 | 同一技能、同一哈希在会话内的重复 `resource__read` 次数降到 ≤ 0.2 次 / 行动 |
| **K5** | **对齐跨来源的标识格式。** 世界事实为实体提供与技能入参同型的 `entityId` 字段，或者技能接受 `minecraft:entity:N` 形式的引用。契约中注明坐标是整数格还是连续脚位 | Adapter；事实 | 从 `world__status` 读到的实体可以直接用作 `item.pickup` 和 `move.approach` 的输入 |

### 4.3 感知前提（S 系列，与 K 同批验收）

| ID | 方案 | 层 / 性质 |
|---|---|---|
| S1 | 合入 Adapter 的 `environment-dimension-fix`，让 `resource__query {source:"spatial"}` 有可用的 provider | Adapter；能力 |
| S2 | 空间读窗改为相对最近一次观测到的脚位，或者在绑定时按当前脚位设定，并报告窗外和未加载。对应动作连贯性方案批次一的"当前事实" | Adapter / Composition；事实 |
| S3 | 事实新鲜度考虑在线区间：观测时间早于最近一次离线区间的事实标为 `stale` 或 `unknown`。`world__status` 首页优先列出自身事实 | Cognitive Resources；事实 |
| S4 | `edge`、`blocked` 回执附带最后确认的脚位、前方格的支撑与净空，以及落差 | Adapter；证据 |

### 4.4 连贯性（P 系列）

| ID | 方案 | 层 / 性质 | 预期收益 |
|---|---|---|---|
| **P0** | **终态只唤起一次。** Driver 不再为 P6 已经通知过的终态另起 Turn：要么只保留 P6 这一路，要么用同一个 `executionId + revision` 去重。`unknown` 仍按非终态处理（按动作连贯性方案批次一的约定） | Composition；修复 | Turn 数减少约 35% |
| **P1** | **短动作在同一 Run 内完成。** `skill__execute` 被接纳后，在一个有界窗口内（默认 1500 ms，由 profile 配置）等待终态。窗口内拿到终态就把结果作为本次工具结果返回，Run 继续，不交接，也不发唤起通知（P6 journal 照常记录 `settled`）。超过窗口才按现有方式交接。取消与超时语义不变 | Core Agent Loop + P6；执行辅助。**已批准**（D3），实施时修订 ADR 0008 的交接约定 | `look`、`move.step`、`block.mine` 这类动作的 Turn 开销降到 0。单动作间隔预计从约 40 s 降到 1 次 LLM 调用的耗时 |
| **P2** | **每次调用附带当前状态快照。** `runtime_context` 增加有界的事实段：自身脚位、维度、生命、饱食度、手持物、背包摘要、视野内的近处实体（前 N 个）、正在运行的执行及其状态、最近 3 次执行的结论。每项都带 `observedAt` 和在线状态。快照只陈述事实，不给建议，总量 ≤ 600 token；字段由 Adapter 的能力声明决定，不支持的游戏不显示对应字段 | Context / World State；事实。**已批准**（D6） | 每次行动前的查询从 1–3 次降到 0–1 次 |
| **P3** | **Agent 提交的一次性顺序与续接。** 即动作连贯性方案批次二的顺序入口，再加一个可选的 `next`：Agent 提交的后续委托在前一个委托成功、并且满足它自己声明的前置条件时直接派发；条件为假、未知或失败时停止，并唤起 Agent | L6 + L4；执行辅助（内容由 Agent 编写）。合同按批次二确认 | 成功路径上，步骤之间 LLM 调用为 0 |
| **P4** | **执行快结束时提前唤起，让思考与执行重叠。** 长委托（`move.travel_to`、`move.explore_toward`）在剩余预算或进度越过阈值时发一次 `important_event` 级别的进度通知。Agent 可以借此提前规划或提交 `next`，也可以忽略。这对应旧 Curio 的 near-end pre-think | P6 / Adapter；事实（进度） | 长委托结束后的空窗被下一次思考覆盖 |
| **P5** | **空闲续接的语义。** Agent 结束 Turn 时可以用显式的 `continue` 语义表达"继续"。没有挂起执行、也没有显式等待时，Driver 用 10 s 的短心跳（受 `maxRunsPerHour` 约束）代替 120 s。Agent 显式等待时，以 Agent 的 wakeup 为准 | Driver；节奏。**已批准**（D4） | ses_34 中 64% 的空等基本消除 |
| **P6** | **推理模式回落。** `reasoning__request_mode` 的作用域默认限于当前 Turn。执行事件触发的 Turn 回到 trigger 默认模式，Agent 可以显式续期 | Reasoning；节奏。**已批准**（D5） | 执行反馈类调用的耗时从约 18 s 回到约 2–4 s |

**不采纳的做法。** 系统在失败后自动重试、自动选择替代技能、在空闲时自行安排活动，这些都属于策略，违反 AGENTS.md §2。旧 Curio 的规则型 habit 活动和 filler `glance` 不迁移。本地恢复只能以 Agent 编写的派生技能形式出现。

### 4.5 实施批次

与 [动作连贯性方案](../minecraft-action-continuity.md) 的关系：本文的 P0、K 系列和 S 系列细化了它的批次一；P3 就是它的批次二；它的批次三（Adapter 滚动路线）不变。P1、P2、P4、P5、P6 是新增内容。

| 批次 | 内容 | 依赖 | 说明 |
|---|---|---|---|
| **α 快速修复** | P0、K3（读取入口）、K1′、S1、S3 | 无合同变更（K1′ 只扩展投影文本） | 预计直接消除约 35% 的 Turn 和 25% 的读取失败，并让约束可见 |
| **β 合同变更** | K1、K2、P1、P5、P6 | D1–D5 已批准；实施前提交 D1 的新 ADR 与 ADR 0008 修订 | 消除"试错式学参数"和"短动作交接"两大开销 |
| **γ 上下文** | P2、K4、S2、S4、K5 | α；D6 已批准 | 让 Agent 不需要查询就能行动 |
| **δ 编排** | P3、P4，以及动作连贯性方案的批次三 | β、γ | 达到旧 Curio 的多步委托能力，同时保留 Agent 的完整决定权 |

### 4.6 验收指标

用同一地图、同一出生点、同一模型（`deepseek-flash`）和同一 profile，跑两段 30 分钟自驱会话，分别对应改动前后，开启 `debug.llmTrace`。

| 指标 | 当前基线 | α 后目标 | δ 后目标 |
|---|---|---|---|
| 接纳后的 `invalid_input` / 100 次执行 | 27 | ≤ 10 | 0（K2 之后应为 0） |
| 重复唤起的 Turn | 35% | 0 | 0 |
| `resource__read` 锚点失败 | 25% | 0 | 0 |
| 每次行动前的发现或读契约次数 | 1.9 | ≤ 1.0 | ≤ 0.3 |
| 每个 `skill__execute` 之前的 LLM 调用数（中位） | 2–3 | 2 | ≤ 1（Agent 提交的序列内为 0） |
| 执行间隔中位 | 40.8 s（deliberate）/ 11.1 s（fast） | ≤ 10 s | ≤ 3 s |
| 执行耗时占会话跨度 | 0.6% | — | ≥ 20% |
| 等待空闲心跳的时间占比 | 64% | — | ≤ 5% |
| `move.travel_to` 使用次数，以及实测位移 | 0 / 困在约 1 格范围 | — | ≥ 1 / 位移可以用回执和观察核对 |

每项都要同时核对游戏进展证据：位置、方块和背包回读。调用数变少但游戏没有进展，不算通过。

---

## 5. 已批准决策

2026-11-21，D1–D6 全部按建议采纳。

| ID | 决策 | 结论 | 落地要求 |
|---|---|---|---|
| D1 | `SkillDataSchema` 增加 `enum`、`integer`、`minimum` / `maximum`、`unit`、`description` | **采纳**。语义约束是事实，必须与校验同源 | 新增 [ADR 0032](../../adr/0032-skill-input-contract-constraints.md)，说明旧契约兼容（新字段全部可选）；validator 与 `describeDataSchema` 同步支持；Adapter 契约资产迁入规则，并补契约与读取器一致性测试 |
| D2 | 在 P6 接纳前增加只读的 `validateInputs` 预校验接缝 | **采纳**。只读、无副作用，不改变接纳后的重新校验 | 预校验失败不分配执行 ID、不写 journal、不唤起；接纳后仍在副作用前重新校验 |
| D3 | 短动作同步窗口（P1） | **采纳**。默认 1500 ms，由 profile 配置 | 修订 ADR 0008，补充"窗口内终态视为同步结果"的证据语义；P6 journal 照常记录 `settled`，取消与超时语义不变 |
| D4 | 空闲续接（P5） | **采纳**。提供显式 `continue` 语义，默认短心跳 10 s | 仍受 `maxRunsPerHour` 约束；Agent 显式等待时以 Agent 的 wakeup 为准 |
| D5 | `reasoning__request_mode` 的作用域（P6） | **采纳**。默认限于当前 Turn，Agent 可以续期 | 执行事件触发的 Turn 回到 trigger 默认模式 |
| D6 | 状态快照（P2）的字段与上限 | **采纳**。≤ 600 token，字段由 Adapter 的能力声明决定 | 不支持的游戏不显示对应字段，不为凑齐 schema 伪造能力（AGENTS.md §4） |

---

## 6. 变更记录

- 2026-11-21 创建。基于 b19 会话日志、LLM trace、执行回执，以及 Adapter 和 Ludens 源码完成根因分析，并与旧 Curio 的机制做了对照。本轮只新增文档。
- 2026-11-21 D1–D6 按建议批准。更新状态、§4 各项标注与 §5 决策表，β、γ 批次的批准前置条件已解除。本轮仍只改文档。
- 2026-11-21 补 §7 实施计划。按 α/β/γ/δ 拆成可独立验证和提交的批次，标明每个条目的仓库归属；Adapter 仓条目受阻时在 Ludens 仓保留可验证部分并记录待验证项。
- 2026-11-21 实施批次 α。P0、K3、K1′（Ludens 投影机制）、S3（离线新鲜度）已完成并验证；前置提交 `811cb4f` 承载原有 `minecraft-autonomy-fix` 改动。验证、评审与遗留项见 §7.7。
- 2026-11-21 实施 β1（K1）。契约 DSL 支持可选语义约束，validator、分配性、字面量推导、结构投影与列表签名同步支持；ADR 0032 记录决策。Adapter 资产迁入与一致性测试仍待 Adapter 仓。
- 2026-11-21 实施 β2（K2）。Adapter 端口新增只读 `validateInputs`；`skill__execute` 在 P6 接纳前校验 Base 根输入，拒绝时不分配执行 ID、不写 journal、不唤起。
- 2026-11-21 实施 β3（P1/P5/P6）。短动作有界同步窗口、10 s 短心跳与 `afterSeconds: 0` 续接、推理模式请求默认只作用于消费它的 Run。ADR 0008 补充 P1 证据语义。
- 2026-11-21 β 完成。γ 的 P2 字段声明与 S2/S4/K5 需要 Adapter 仓先把当前未提交的观察/空间工作提交；δ 的 P3 一次性顺序合同按方案要求先确认。本轮停止于此并记录阻塞，不修改 Adapter 仓。
- 2026-11-21 γ 解除阻塞：Adapter A0–A7（含观察/空间/滚动导航）已提交。`session-runtime.test.ts` 新增用例验证 `createSessionRuntime` 内 `initialize` → 环境身份读取（测试注入 dimension，用于观察顺序）→ `spatialFor` 的顺序。`session-service` 在创建租约前仍会解析一次；未 initialize 的 Minecraft 此时返回 `undefined`，最终解析发生在 initialize 之后，生产装配顺序与真实脚位锚点待实服 E2/E4 确认。Adapter 侧 `spatialFor` 的脚位相对窗界由 A3 模块测试覆盖；`readWindow` 的覆盖缺口由空间读取测试覆盖（陈旧证据折叠为 `unobserved`，该分支尚无测试）。S4/K5 Adapter 侧已实现。
- 2026-11-21 实施 γ1（K4）。会话级账本记录 Agent 已成功读取的精确 Skill 契约；每次 Model Call 的 `runtime_context` 尾部注入一个有界 signal（最多 8 项、精确 SkillRef + ≤300 字符签名、按精确契约去重、最近在前）。P2、S3 待推进。
- 2026-11-21 实施 γ2（P2）。每次 Model Call 前异步读取一次有界 worldState 事实与执行状态，按 Adapter 声明的槽位映射渲染 ≤600 token 的 facts-only 快照；字段缺失不伪造，provider 失败只报告 availability。Adapter 字段声明与实服证据在同一 P2 批次的 Adapter 提交中记录。

---

## 7. 实施计划与进度

### 7.1 仓库归属

本计划涉及两个仓库。Ludens 仓实现框架合同、执行路径、上下文投影和组合接线；`curio-minecraft-adapter` 仓实现 Minecraft 感知、动作语义约束和导航控制。

| 条目 | 主要仓库 | 备注 |
|---|---|---|
| P0、K3、K4、P1、P2、P5、P6 | Ludens | 框架与组合行为 |
| K1 | Ludens（合同 DSL、validator、投影）+ Adapter（契约资产迁入） | 两仓分别验收 |
| K2 | Ludens（执行端口接缝）+ Adapter（只读校验入口） | 两仓分别验收 |
| K1′ | Ludens（投影机制）+ Adapter（`inputConstraints` 资产） | 过渡方案，K1 落地后移除 |
| S1、S2、S4、K5 | Adapter | 需要 Adapter 仓的连接、空间与观察改动 |
| S3 | Ludens（离线区间新鲜度、`world__status` 投影） | 自身事实优先与 P2 的状态快照一起验证 |
| P3、P4 | Ludens（L6/L4/P6）+ Adapter（长委托进度） | P3 用批次二合同 |

Adapter 仓当前有未提交工作（`src/module.ts`、`src/observations/intake.ts`、`src/actions/primitives.ts` 等）。在另一贡献者提交前，本计划只读取、不修改该仓；对应条目在进度表中标记为「Adapter 待提交」。

### 7.2 批次 α：快速修复

**范围。** P0、K3、K1′ 的 Ludens 侧、S3 的离线新鲜度。无公共合同破坏性变更；K1′ 只新增可选字段。

| 条目 | 具体修改 | 验收 | 仓库 |
|---|---|---|---|
| P0 | 移除 Driver 对 `execution:completed/failed/cancelled` 观察事件的二次唤起（含历史回放与 `pendingExecutions`）。终态只由 P6 Notice Bridge 交付；`unknown` 仍是非终态 | 同一执行终态只产生一个决策 Run；Driver 的负向测试证明观察事件不会自行发起 Run，也不选择目标 | Ludens |
| K3 | `resource__read` 接受 `capability__list` 返回的 `documentRef` 对象；capability provider 在 `documentId` 已编码精确锚点时按 exact 读取；错误文本给出正确调用形状；`capability__list` 每项增加有界 `signature` | 重放锚点失败请求全部成功；越界/缺锚点的错误可读；签名长度有界，列表页 token 增量在真实会话中复核 | Ludens |
| K1′ | 合同资产可选 `inputConstraints`；`inputContract` 投影追加 `Constraint source: adapter semantic constraint` 行；字段名必须存在于输入结构 | 投影包含约束文本且顺序稳定；Adapter 资产迁入与读取器一致性测试在 Adapter 仓完成前记为待验证 | Ludens + Adapter |
| S3 | 世界事实按最近一次已结束的离线区间起点判断：早于该起点的 `known` 事实投影为 `stale`（`reason: offline_gap`），保留 `lastVerifiedAt` | 离线前观测的掉落物在重连后不再是 `current`；在线期间观测的事实保持 `current`；暂停/恢复与进程重启两条路径各自验证 | Ludens |
| S1 | 合入 Adapter 的维度上报修复 | 空间 provider 可用 | Adapter |

**α 完成条件。** 上述 Ludens 部分实现并通过定向测试与 `code-review`；Adapter 部分有明确待验证记录；文档进度同步。

### 7.3 批次 β：合同变更

**范围。** K1（Ludens 侧 DSL、validator、投影）、K2（只读预校验接缝，Ludens 侧）、P1、P5、P6。实施前新增 D1 的 ADR 并修订 ADR 0008。

执行上拆成三个可独立验证和提交的子批次：**β1**（K1 与 ADR 0032）、**β2**（K2 与执行端口接缝）、**β3**（P1/P5/P6 与 ADR 0008 修订）。三者的验收标准仍按上表合并考核。

| 条目 | 具体修改 | 验收 |
|---|---|---|
| K1 | `SkillDataSchema` 增加可选 `enum`、`integer`、`minimum`、`maximum`、`unit`、`description`；validator 执行前校验；`describeDataSchema` 与签名同步渲染 | 旧契约兼容；越界在同步路径返回字段级原因；Adapter 资产迁入后的一致性测试 |
| K2 | 执行端口增加只读 `validateInputs`；`skill__execute` 在接纳前预校验，失败不分配执行 ID、不写 journal、不唤起 | 重放 57 个无效输入，Turn/Run 数不增加 |
| P1 | `skill__execute` 接纳后在 profile 配置的窗口（默认 1500 ms）等待终态，窗口内作为同步工具结果返回 | 短动作 Turn 开销为 0；超时与取消语义不变 |
| P5 | 显式 `continue` 语义与 10 s 短心跳，仍受 `maxRunsPerHour` 约束 | 空等占比下降，且心跳文本只含事实 |
| P6 | `reasoning__request_mode` 默认只作用于当前 Turn，可显式续期 | 执行事件触发的 Turn 回到 trigger 默认模式 |

### 7.4 批次 γ：上下文

**范围。** P2、K4、S3 的自身事实优先、S2/S4/K5 的 Adapter 侧。P2 的动态状态快照取代在 `world__status` 首页做启发式排序。

### 7.5 批次 δ：编排

**范围。** P3、P4 与动作连贯性方案批次三。P3 合同按批次二确认，步骤间不做 LLM 调用，失败与未知状态停止派发。

### 7.6 进度

| 批次 | 状态 | 说明 |
|---|---|---|
| α | 已完成（Ludens 侧）；Adapter 项待验证 | 提交 `e3ff4ef`；前置提交 `811cb4f` 单独承载 `minecraft-autonomy-fix` 工作；实现、验证与遗留见 §7.7 |
| β | 已完成（Ludens 侧） | 提交 `f75ad7a`（β1）、`5920810`（β2）、`6cf0c18`（β3）；Adapter `validateInputs` 与资产迁入待 Adapter 仓 |
| γ | 实质完成 | S2 与 K4、P2 已实现；遗留为 A2/A3 复审、S2 生产装配 E2/E4、P2 的 inventory/nearby 聚合事实、K4 的 E5 回放指标 |
| δ | 主体实现，待实测 | P3 一次性顺序（`next` 由后续步骤 + `when` 表达）与 P4 近尾声通知已实现；时间/效果预算收紧待补；P4 待 E4、P3 的 Minecraft 目标替换与真实模型 E5 待验证；A7a/A7b/A7c 完成（E4 A7-only 7/0）；跨混合移动类型的单一控制租约仍为遗留 |

### 7.7 批次记录

#### α（2026-11-21）

**前置提交。** `811cb4f fix(minecraft): restore capability availability and execution facts`。工作区原有 19 个文件的未提交改动（来自 `minecraft-autonomy-fix.md`）先经定向测试、全 workspace 类型检查，再单独提交，避免与本批混杂。

**实际修改（Ludens）。**

- P0：`packages/composition/src/driver.ts` 移除观察事件触发的终态二次唤起（`pendingExecutions`、`seenExecutionIds`、`ingestExecutionEvent`、观察历史回放与 250 ms 加速）；终态只经 P6 Notice Bridge。心跳事实里不再保留已死的 `pendingExecutions` 字段。
- K3：`resource__read` 接受 `capability__list` 的 `documentRef` 原样传入，同时保留平铺 `providerId`/`documentId`；capability provider 对 `documentId` 中已编码的精确锚点直接按 exact 读取；与编码身份不符的 version/contentHash 返回 `resource_version_changed` 并给出 `documentRef` 调用形状；`capability__list` 新增有界 `signature`（结构字段、类型、可选性、数组上限，≤300 字符，超长以 `(truncated; read inputContract)` 结尾）。工具 schema 用开放对象承载 `documentRef`，避免推高工具 schema 预算；列表中的契约解析并发进行，解析失败不缓存，读取完成后再检查取消。
- K1′（机制）：合同资产新增可选 `inputConstraints`；只有存在于输入结构的顶层字段才被接受；`inputContract` 投影在结构行后追加 `Constraint source: adapter semantic constraint` 与按字段名排序的约束文本。
- S3（离线新鲜度）：`createWorldStateResourceProvider` 接受每次读取时解析的 `offlineSince`；早于最近一次已结束离线区间起点的 `known` 事实投影为 `stale`（`reason: offline_gap`），保留 `lastVerifiedAt`；无断言时退回状态自身的验证时间（与 cognitive-resources 共用 `latestAssertionTime`）。`session-service` 从当前持久化记录解析离线起点（只取已结束区间），经 `session-runtime`、`cognition` 传入。`recordRunFinished` 现在把 Run 结束记为最后一次在线观测点，使进程重启后的离线区间起点晚于本次运行中观测的事实。

**验证。**

- `npm run typecheck`：8 个 workspace 全部通过。
- `npm test --workspace @ludens/core`：2166/2166 通过。
- `npm test --workspace @ludens/composition`：765/765 通过。
- `npm test --workspace @ludens/capabilities`：252/252 通过。
- 定向：`packages/core/test/extensions/*.test.ts`（290）、`packages/core/test/runtime/live-skill-execution.test.ts`、`packages/capabilities/test/contract-dataflow.test.ts`、`packages/composition/test/driver.test.ts`、`session-service.test.ts`。
- 新增/更新的关键用例：Driver 负向测试（观察终态不发起 Run）；capability 列表签名与 `documentRef` 读取；编码 `documentId` 的 latest 读取；锚点不匹配的可读错误；契约解析失败后可重试且长签名截断有指引；`inputConstraints` 投影与非法约束；离线前后 `world__status` 的 `known → stale` 转变（暂停/恢复、进程重启、开放区间被忽略、无断言退回验证时间四条路径）；核心 runtime 的 encoded-anchor 行为更新。

**评审。**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design
- Reason for specialized review: new shared/public contract fields (ContractDefinition.inputConstraints, CapabilityDescriptor.signature, SkillDiscoveryItem.inputContract, OfflineSinceResolver) and cross-layer wiring
- Review rounds: 4
- Findings fixed: 28
- Remaining findings: none
- Final result: PASS
```

- 第 1 轮（双轴）：P0 满足；K3/K1′/S3 实现正确。修复错位注释、S3 组合接线缺失测试、契约解析失败被永久缓存、离线时间只取断言、开放离线区间被当作已结束、心跳死字段、重复三元表达式、重复离线类型。
- 第 2 轮（双轴）：新增取消后复查、并发签名解析、共享 `latestAssertionTime`、契约解析失败不缓存、锚点不匹配可读错误、签名截断指引、`recordRunFinished` 记录在线观测点；补暂停/恢复、进程重启、开放区间、无断言、解析重试、长签名测试。
- 第 3 轮（双轴）：验证上述修复；补约束解析边界用例、`describeSignature` 非对象/无上限数组用例、离线验证时间的 current/historical/stale 回退用例；修正文档状态与变更记录。
- 第 4 轮（双轴）：错误文本给出 `documentRef` 对象形状并有文本断言；进程重启用例显式调用 `recordRunFinished` 并断言 `lastObservedAt`；签名截断不拆分代理对。双轴均给出 PASS。
- `codebase-design`：接口增量都是单个可选事实，没有新增第二套寻址或游戏专属逻辑；`OfflineSinceResolver` 由组合层注入，core 不依赖会话存储；`inputConstraints` 是过渡事实，K1 落地后移除。结论为职责内聚、依赖方向正确、无多余抽象。

**覆盖率（改动模块）。**

- capabilities：`contracts.ts` 100% 行 / 100% 分支 / 100% 函数；`schema-description.ts` 100% / 100% / 100%；`discovery/projection.ts` 100% / 98.92% / 100%。
- core extensions：`capability-provider.ts` 98.57% / 97.15% / 100%；`resource-tools.ts` 99.74% / 95.83% / 100%；`cognitive-resource-mapping.ts` 100% / 98.35% / 100%；`world-state-resource-provider.ts` 100% / 100% / 100%；`validation.ts` 98.45% / 98.92% / 100%。
- composition：`driver.ts` 93.99% / 93.83% / 74.36%；`cognition.ts` 95.12% / 79.25% / 84.62%；`session-runtime.ts` 96.57% / 93.53% / 86.84%；`session-service.ts` 96.26% / 90.59% / 89.58%。
- 未覆盖项均为原有的防御与错误路径（如执行绑定校验分支、旧 profile 采用、工具 schema 失败分支）；本批新增和修改的分支有定向用例。

**遗留 / 待验证。**

- K3 的列表页 token 增量（≤15%）与 61 次锚点失败重放需要在真实会话按 provider 上报值复核；α 的签名只含结构，语义约束经 `inputContract` 精确读取，K1 再并入签名。锚点不匹配与缺锚点的错误文本已有定向测试，真实会话复读待做。
- K1′ 目前只接受顶层字段约束；`target.x`、`waypoints[0].x` 这类嵌套约束由 K1 的结构化字段承载。Adapter 契约资产迁入与读取器一致性测试在 Adapter 仓完成前保持待验证。
- S3 的「`world__status` 首页优先列出自身事实」推迟到 γ 的 P2 状态快照；当前生产装配未使用 `createWorldStateContextPort`，不存在 P3/P7 新鲜度分歧。
- S1（Adapter 维度上报）与 S2/S4/K5 属 Adapter 仓；该仓当前有未提交工作，本批不修改。

#### β1（2026-11-21）：K1 契约语义约束

**决策记录。** 新增 [ADR 0032](../../adr/0032-skill-input-contract-constraints.md)。约束是事实，与结构契约同源；新字段全部可选，旧契约与旧 Adapter 资产保持有效。

**实际修改（Ludens）。**

- `packages/capabilities/src/validation/contracts.ts`：
  - `SkillDataSchema` 标量分支增加可选 `enum`、`integer`、`minimum`、`maximum`、`unit`、`description`；数组与对象分支只接受 `description`。
  - 契约读取校验约束自身：枚举非空、去重、类型匹配、上限 64；`integer`/范围/单位只允许数字字段；范围有限且 `minimum <= maximum`；文本有界。
  - `validateDataValue` 执行前校验枚举成员、整数性和上下界，失败保留字段路径与 `contract_mismatch`。
  - `assertSchemaAssignable` 要求目标约束可被实际 schema 证明：枚举子集、整数性、上下界（含枚举推导）和单位一致。
  - `expressionSchema` 的字面量携带精确枚举、边界和整数性，使派生技能的字面量输入可以满足受约束的契约。
- `packages/capabilities/src/validation/schema-description.ts`：`describeDataSchema` 在字段行、标量根行、根的说明行和数组元素行追加约束与说明，精确读取披露全部枚举值；`describeSignature` 渲染 `int`、单位、范围和紧凑枚举（最多 8 项，其余以 `|...` 标记并引导读取完整契约），并保持长度上限。
- `packages/core/src/extensions/capability-provider.ts`：列表签名与 `inputContract` 投影都从同一 schema 渲染。
- 评审修复：单位在目标契约声明时必须可证明（缺失单位不再被接受）；整数性可从全整数枚举推导；枚举渲染统一使用 JSON 编码避免分隔符歧义；枚举/边界/单位分配性均有正反用例。

**验证。**

- `npm test --workspace @ludens/capabilities`：257/257 通过。
- `packages/core/test/extensions/capability-provider.test.ts`：17/17 通过，新增「列表签名与精确契约共享约束」用例。
- `npm test --workspace @ludens/core`：2168/2168 通过；`@ludens/composition`：767/767 通过。
- `npm run typecheck`：全部 workspace 通过。
- 覆盖率（capabilities）：`contracts.ts` 100% 行 / 99.38% 分支 / 100% 函数；`schema-description.ts` 100% / 97.65% / 100%。未覆盖分支为防御性回退（重复/空枚举、未知类型分支），已由正反用例覆盖主要路径。

**评审。**

- `code-review` 双轴两轮；修复：字面量枚举与边界推导、整数性从枚举推导、单位可证明性、精确字段路径与消息断言、完整枚举披露、数组元素约束渲染、根说明行、标量根约束渲染、共享枚举格式化、未覆盖函数/分支用例。
- `codebase-design`：约束是合同上的事实，格式化和校验同源；没有新增游戏专属逻辑或第二套寻址（嵌套约束由字段 schema 承载）。
- Review rounds: 2；Findings fixed: 12；Remaining findings: none；Final result: PASS。

**遗留 / 待验证。**

- Adapter 契约资产迁入与「契约 vs 读取器」一致性测试在 Adapter 仓完成前保持待验证；K1′ 投影机制在迁移完成前继续可用。
- 重放 57 个已接纳的 `invalid_input` 需要真实 Adapter 资产；Ludens 侧已保证契约可表达的越界输入在 L6 解析阶段同步失败，不分配执行 ID。

#### β2（2026-11-21）：K2 接纳前只读校验

**实际修改。**

- `packages/execution/src/contracts.ts`：`SkillAdapterPort` 增加可选 `validateInputs`，请求携带 Base 实现身份、输入和取消信号；结果只包含 `valid` 与带字段路径的 `issues`。合同明确它不得调用实现、分配 operation、预留 effect 或写状态。
- `packages/execution/src/index.ts`：导出新的请求/结果/问题类型。
- `packages/core/src/skill-execution/tools.ts`：L6 解析成功、确认不存在同幂等键的既有 material 之后，对 Base 根调用 `validateInputs`；拒绝时抛出 `invalid_input`，内容包含首个字段路径与原因，并附有界问题列表。重复请求直接复用既有执行，不重新校验。派生根跳过（子调用输入在解释阶段计算）。固定闭包缺少根节点时 fail closed。
- `docs/architecture/l3-skill-implementation-binding.md`：记录 `validateInputs` 的只读边界、调用位置、派生根边界和接纳后必须重新校验。

**验证。**

- `node --test packages/core/test/runtime/live-skill-execution.test.ts`：31/31 通过。新增两个用例通过 `skill__execute` 公开入口验证：
  - 无效 Base 根输入同步失败，`externalExecutionId` 为空，`journalExecutionIds` 为 0，Adapter 未被调用，模型请求数仍为 2（没有额外 Turn/Run/唤起）；随后合法输入正常执行并产生一个执行 ID。
  - 派生根不被预校验（`validateInputs` 调用数为 0），执行仍通过 L4 解释并产生一个执行 ID。
- `npm test --workspace @ludens/core`：2172/2172 通过；`@ludens/execution`：154/154；`@ludens/composition`：769/769。
- `npm run typecheck`：全部 workspace 通过。
- 覆盖率（`packages/core/src/skill-execution/tools.ts`，`live-skill-execution` + `skill-execution` 定向用例）：96.88% 行 / 90.18% 分支 / 94.74% 函数。未覆盖项为：固定闭包缺少根节点的防御分支、非对象输入的防御分支、以及既有 `snapshotContent` 的 progress 渲染（由其他 runtime 用例覆盖）。新增校验函数的主要路径均有正反用例。

**评审。**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design
- Reason for specialized review: exported SkillAdapterPort contract and shared request/result types
- Review rounds: 2
- Findings fixed: 9
- Remaining findings: none (two defensive branches documented)
- Final result: PASS
```

- 第 1 轮：导出新公共类型、修正历史消息元数据断言、补充派生根用例、Turn/Run 计数断言、重复请求的校验顺序、架构文档措辞、覆盖率与评审记录。
- 第 2 轮：上述修复验证通过；补做 `codebase-design`：`validateInputs` 是既有 Adapter 端口上的可选能力，与 `validate` / `getOperationStatus` 等同级；接口只增加一个方法和小类型，core 不依赖 Adapter 内部；调用点位于 material/P6 接纳之前，派生根边界明确。结论为内聚、最小、无多余抽象。

**遗留 / 待验证。**

- Adapter 侧实现 `validateInputs`（Minecraft 读取器）属 Adapter 仓；在该实现落地前，契约可表达的越界输入仍由 K1 的 L6 解析拦截，Adapter 专有的跨字段/世界事实检查暂不预校验。
- 57 个历史 `invalid_input` 的真实重放需要 Adapter 资产；Ludens 侧已保证命中该接缝的输入不产生执行 ID。

#### β3（2026-11-21）：P1 同步窗口、P5 短心跳与续接、P6 模式作用域

**实际修改。**

- P1：`packages/core/src/execution/tool-handler.ts` 在 P6 接纳后增加有界只读等待窗口（25 ms 轮询 `getStatus`）。窗口内终态作为本次 Tool Result 返回；窗口外维持 handoff。`unknown` 不是终态，继续等待；每次状态读取与剩余窗口竞速，慢查询不能延长窗口。等待只读取状态，不取消、不重试、不选择下一步；Tool Call 的取消/超时仍按既有语义经 P6 转发给 L4，窗口只影响本次 Tool Result 的时机。等待值在 handler 内校验并截断到 20 s（低于默认 30 s 工具超时），非有限值按 0 处理。`SkillExecutionToolOptions` 增加 `terminalWaitMs`；`packages/composition/src/profiles.ts` 增加 `driver.shortActionWaitMs`（0–20000，默认 1500），经 `session-service`、`session-runtime` 传入 `skill__execute`。`docs/adr/0008-execution-runtime-p6.md` 增加 P1 修订，说明 Journal/Notice 仍记录终态、窗口内 notice 标记 settled、证据语义不变。
- P5：`DEFAULT_IDLE_HEARTBEAT_SECONDS` 改为 10；`session__schedule_wakeup` 接受 `afterSeconds: 0` 表示尽快续接（显式续接与立即 wakeup 使用同一事实入口，不新增工具与 schema 预算），仍受 `maxRunsPerHour` 与 Driver 的 1 s 定时下限约束。Agent 显式预约的 wakeup 仍优先于心跳。
- P6：`reasoning__request_mode` 增加可选 `scope`（`turn` 默认，`session` 显式续期）。运行期在消费请求并切换模式时记录切换前模式；该 Run 结束（成功、失败或中断）后在 `finally` 中恢复，不再因 shutdown/lifecycle lock 跳过（恢复失败记诊断）。恢复的是消费前的模式；下一次 Run 再按自身 trigger 默认与策略决定，因此执行事件触发的 Run 回到自身默认模式。

**验证。**

- `packages/core/test/runtime/live-skill-execution.test.ts`：32/32 通过。新增「短动作在有界窗口内完成」：Tool Result 直接为 `completed`，仅一个执行 ID；Journal `lastKnown` 为 completed，notice 为 settled，模型请求数仍为 2（没有额外唤起）。
- `packages/composition/test/driver.test.ts`：新增 turn/session 两种作用域用例，分别验证只影响消费 Run 与跨 Run 保留。
- `packages/core/test/runtime/run.test.ts`：更新 turn-scope 行为；新增 session-scope 持久、执行触发器回到 trigger 默认、消费 Run 失败后仍恢复三个用例。
- `packages/core/test/execution/handoff.test.ts`：窗口内 completed、`unknown` 继续等待、deadline、显式取消、状态读取失败五条路径。
- `packages/core/test/reasoning/manager.test.ts`、`request-tool.test.ts`：请求默认 `scope: turn`，显式 `session` 生效，非法 scope 拒绝。
- `packages/composition/test/session-service.test.ts`：从 `driver.shortActionWaitMs` 配置经 Session 装配到 `skill__execute` 的端到端用例；终态 Tool Result、Journal completed、notice settled。
- `packages/composition/test/wakeups.test.ts`：`afterSeconds: 0` 生成 `at == now` 的续接；非法参数表更新。
- `packages/composition/test/profiles.test.ts`：默认 10 s 心跳、1500 ms 窗口，窗口范围校验。
- `npm test --workspace @ludens/core`：2178/2178；`@ludens/composition`：773/773；`@ludens/execution`：154/154；`npm run typecheck`：全部 workspace 通过。
- 覆盖率（定向）：`tool-handler.ts` 99.23% 行 / 98.48% 分支 / 100% 函数；`mode-manager.ts` 98.42% / 97.87% / 100%；`request-tool.ts` 100% / 100% / 100%；`profiles.ts` 99.84% / 98.65% / 100%；`wakeups.ts` 100% / 98.67% / 100%。未覆盖项为既有防御/错误分支。

**评审。**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design
- Reason for specialized review: public Session driver config and cross-layer execution/notice semantics
- Review rounds: 3
- Findings fixed: 14
- Remaining findings: none
- Final result: PASS
```

- 第 1 轮：`unknown` 误当终态、慢状态读取可超出窗口、等待值未校验、profile 上限高于工具超时、缺少配置端到端与取消/超时/读取失败用例、turn-scope 恢复被 shutdown/lock 跳过、缺少执行触发器与失败 Run 用例、若干文档声明无证据。
- 第 2 轮：修正取消/超时语义（信号仍经 P6 转发到 L4，dispatcher 结果优先），等待上限降到 20 s，补齐通知 settled/Journal completed 断言，填写评审记录。
- 第 3 轮：双轴确认修复；`codebase-design` 认定新增配置与作用域都是既有接口上的小事实，无新模块边界或游戏专属逻辑。

**遗留 / 待验证。**

- P1/P5 的预期收益（执行间隔、空闲占比）需在真实会话按 trace 统计；本批只验证了系统行为。
- Driver 的 1 s 定时下限意味着 `afterSeconds: 0` 的续接最多延迟约 1 s。
- 短动作窗口默认 1500 ms 是操作者配置；若某类动作经常在该窗口外完成，P6 的原有通知路径仍保证一次唤起。
- 分支在实施期间收到另一并行会话的提交（`9284b16`、`abf33b2`，观察信号与空间身份）；本批只按显式路径提交自己的文件，并在合并后的 HEAD 上重跑了上述检查。

#### P4（2026-11-21）：长委托近尾声进度

**提交。** Ludens `83b12d7 feat(execution): deliver important adapter progress as a notice`；Adapter `e201ffb`（A5 契约约束）与 `72caf04`（A6 近尾声进度）。Adapter 测试工件已从 `83b12d7` 重建并复跑。

**实际修改（Ludens）。**

- `AdapterOperationProgress` 增加可选 `important`：由 Adapter 标记的有界事实（例如长委托接近墙钟预算）。它不是完成声明，不改变操作。
- L4 将标记事件路由为 `important_event`，且不携带 `progress` 证据：只有普通 `progress` 事件可以携带进度证据。核心 P6 控制车道把该事件记录为 `important_event` 通知，经 Notice Bridge 交给 Agent；它不是终态，不改变执行状态。非布尔 `important` 被 L4 丢弃。
- 契约注释明确：Adapter 对每个长委托最多报告一次（策略约定，L4 不计数）；L4 对每个标记事件分别路由。重要通知只携带 `summary`，Adapter 侧的 `stage`/`fraction` 保留在自有操作记录中。

**实际修改（Adapter，单独仓库）。**

- `reportProgress` 接受并持久化 `important`（仅 `true` 写入）；`toAdapterProgress` 只在 `true` 时投影。
- `travel_to`、`explore_toward`、`drive_vehicle` 在有效墙钟预算 60% 时报告一次 `important` 事实，委托结束时清除定时器；被拒或迟到的报告不影响委托；不设置 `fraction`，不声称路线进度。`drive_vehicle` 是 P4 点名两项之外的已记录扩展。

**验证。**

- `@ludens/execution`：typecheck 通过；155/155 测试通过，包括标记事件不携带 progress 证据、非布尔标记被丢弃。
- `@ludens/core`：`packages/core/test/skill-execution/bridge.test.ts` 33/33；新增真实 L4 + 真实 P6 端口 + 真实控制日志用例：标记事件成为 `important_event` 通知，普通进度不产生通知（控制日志总计 2 条）。Notice Bridge 的下游交付沿用既有已测路径。
- 全 workspace `npm run typecheck`：通过。
- 覆盖率（定向，execution 包）：`runtime.ts` 99.88% 行 / 97.03% 分支 / 100% 函数；未覆盖 1349-1351 为既有的事件 ID 窗口淘汰分支。`contracts.ts` 100% / 100% / 100%。
- Adapter 仓：typecheck 通过；1203/1203；近尾声事实、`important` 持久化/投影、非法标记与契约/读取器一致性用例见该仓台账。

**评审。**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design
- Reason for specialized review: 公共进度合同增加可选字段并跨 L4/P6 层
- Review rounds: 2
- Findings fixed: 10
- Remaining findings: none
- Final result: PASS
```

- 第 1 轮（双轴）：阻塞发现 `important_event` 仍携带 `progress` 证据，核心校验会丢弃该事件，通知到不了控制车道；另有测试只在本地断言、非布尔标记未校验、契约承诺了未执行的计数、契约注释含 Adapter 专属措辞、任务文档未记录 P4。修复：重要事件不携带进度证据；新增真实 L4 + P6 端口 + 控制日志用例；L4 丢弃非布尔标记；计数明确为 Adapter 策略、L4 只按事件路由；注释改为通用措辞；同步 §7.6 与本记录。
- 第 2 轮（双轴 + `codebase-design`）：修复单次使用的测试 helper 与死分支、文档对 Notice Bridge 交付的过度声明、`reportNearEnd` 命名与参数副作用时序、重要通知只保留 `summary` 的未声明不变量、以及“adapter-policy”措辞。复查确认 PASS；下游 Bridge 交付沿用既有已测路径，本批只证明控制日志落地。

**遗留 / 待验证。**

- 真实会话中 Agent 在委托结束前收到并使用该通知的收益需 E4 实测。
- `drive_vehicle` 的扩展是否保留由后续验收决定。
- Adapter 测试工件需从本提交重建后才包含 `important` 字段；重建与实际复跑结果见 Adapter 仓台账。

#### A7a（2026-11-21）：滚动步行窗口

**提交。** Adapter `2aa45be feat(adapter): roll verified walk windows without releasing control`。

**范围。** 同高直行与安全转弯的跨窗口滚动；公开技能契约不变（内部 `MinecraftWalkContinuationRequest` 仅由导航执行器使用）。

**实现。** 原语在行走期间准备下一已验窗口，保持一个控制租约；未读路点 ≤8 时请求下一窗口。窗口末端先停止前进输入，再在同一个租约内最多等待 500 ms；就绪窗口重新按下前进并继续，否则以 `next_window_not_ready` 停在最后确认路点；非法窗口以 `next_window_invalid` 停止。协调器从保留路线准备并验证下一窗口，检查允许手段、环境身份、路线连续性、探索走廊和距离预算，按实测检查点推进游标并计费滚动距离；飞行中的准备在下一段前中止并等待（含抛错路径）。

**验证。** Adapter typecheck 通过；1213/1213。新增原语用例覆盖滚动、行走中准备、三窗口连续、转弯、迟到、非法/空窗口、拒绝与行动后 settle；协调器覆盖 20 格直行、重锚定脚位与滚动距离计费；覆盖率与例外见 Adapter 台账。

**评审。** 2 轮双轴 + `codebase-design`，PASS。首轮修复：等待期间前进键被按住（改为先停输入，仅在真实接续时重按）、单动作只滚动一个窗口（改为从每窗口计划末端链接）、连续性检查隐式（补允许手段/环境身份/路线/走廊/预算检查）、停止原因优先级、抛错跳过中止等待、验证异常被吞、滚动段偏差被丢弃、公开请求被扩宽。

**遗留。** A7b：台阶/跳跃/下落与基于实测速度的制动；A7c：E4 固定测试服对照。滚动窗口绕过转角对角合成（已记录，A7b 可结合 E4 决定是否恢复）。

#### A7b（2026-11-21）：速度制动与落地证据

**提交。** Adapter `9126c03 feat(adapter): brake with measured speed and record landings`。

- 步行滚动循环读取实测水平速度；下一窗口仍 pending 且距已验证链末端小于 4 tick 的行程时，先停止前进输入并进入有界等待；速度不可读时使用 0.75 格保守余量；制动距离按剩余路点路径计算而非直线距离。
- `press_keys` 增加具名 `self.landing` 回读（最终脚位、`onGround`、支撑状态）；`walk` 与 `move_step` 的位置回读同步携带这些字段，walk 在回读时采样速度。空中且不在目标格的落地判定为 `landing_unconfirmed`，不再误判为 `deviation`，进度不会在确认落地前推进。
- 验证：Adapter typecheck 通过；1215/1215；覆盖率与例外见 Adapter 台账。
- 遗留：台阶、跳跃、下落仍作为步行窗口之后的独立有界动作执行；跨混合移动类型的单一控制租约需要复合移动原语，留待 A7c 实服证据后决定。

#### A7c（2026-11-21）：真实服务器导航证据

**提交。** Adapter `d54c073 feat(adapter): pass real-server rolling navigation scenarios`。

**E4 运行。** 归档 JDK 17 + vanilla Minecraft 1.20.1；一次同运行时的完整基线跑通既有生命周期/B05 场景 28/28（证据 `e4-a7.json`）。A7-only 导航场景 7/0 通过，证据见 Adapter 台账与 `_a7-e4/evidence/e4-a7-final3.json`。

**实测。** 直行约 35 格 `ARRIVED`（2 段/2 动作，约 8.3 s，首段 walk 在 21/32 路点 `time_limit` 后继续，段间间隙 3 ms）；窄 1 格转弯 `ARRIVED`（2/2，约 6.0 s，间隙 2 ms）；台阶上下 `ARRIVED`（6 段/8 动作，含 `step` 与 `drop`，最大间隙 111 ms）；1 格跳跃缺口 `ARRIVED`（`walk+jump+walk`，2 格已验证跳跃，最大间隙 109 ms）；台沿下落 `ARRIVED`（`walk+drop+walk+walk`，最大间隙 330 ms）；路中取消 `CANCELLED`（约 1.2 s，动作被中止为 partial/aborted，记录最后实测脚位、`onGround` 与支撑）。

**E4 暴露并修复。** 搜索的跳跃模型接受 4 格/对角/小数跳跃，而执行器上限为 2 格；现统一为 1–2 格单轴整数（epsilon 判定）并共享常量。台阶/下落/跳跃测量在分类前等待 `onGround` **且** 落点位于一格近邻容差（水平 0.75、垂直 0.5）内，避免尚未跌落时误判 deviation；近邻落点被接受后下一段从实测脚位重新锚定——这是“确认落地”，不是精确格确认。动作超时现在映射为 `TIMEOUT/action_timeout`，不再与用户取消混淆。按动作原语上限裁剪超时（导航 look 8 s；move_step 8 s、press_keys/walk 15 s），避免较大的 `perSegmentTimeoutMs` 被动作拒绝。

**未证明。** 滚动窗口执行期间的断线/离线与授权边界变化（单元与生命周期测试覆盖原语，未覆盖滚动委托）；跨混合移动类型的单一控制租约仍为遗留；真实模型 E5 不在本批。

#### γ1（2026-11-21）：K4 会话已读技能

**实际修改。**

- `packages/core/src/extensions/skill-usage.ts`：会话级账本记录 Agent 已成功读取的精确 Skill 契约（`SkillRef` + 有界签名）；按精确 `SkillRef`（含 `contentHash`）去重，最近读取在前，最多 8 项；`snapshot` 返回副本；非字符串或超过 300 字符的签名被省略而不是截断或信任。段标题使用 “read”，因为一次读取只证明契约已获取，不证明技能已执行。
- `packages/core/src/extensions/capability-provider.ts`：列表与完整文档读取共用按契约引用缓存的签名解析；`inputContract` 分节读取直接从已解析的契约计算签名。完整文档读取和 `inputContract` 分节读取都在 metadata 中附带 ≤300 字符签名；无信任契约源、解析为空或失败时省略签名，绝不伪造；签名解析后重新检查取消。
- `packages/core/src/extensions/resource-tools.ts`：`resource__read` 只在响应已交付（成功且未超预算）后记录；失败、非 Skill、超预算读取不记录。
- `packages/core/src/runtime/runtime.ts`：每个 Session 组合持有一个账本；每次 Model Call 通过 `signals` 解析器注入 `session.skill-contracts-read` 动态段。账本只写事实，不触发读取、执行或选择。
- 测试：账本表驱动（忽略非 Skill/畸形 ref、去重与顺序、上限 8、会话隔离、信号渲染、非法签名省略）；工具接缝（成功/知识/缺失/超预算）；provider 签名（有 resolver、无 resolver、解析空、解析抛错）；运行时公共入口（读取后下一 Model Call 的 `runtime_context` 含精确 SkillRef 与签名，重复读取仍只出现一次）。

**验证。**

- `node --test packages/core/test/extensions/skill-usage.test.ts packages/core/test/extensions/resource-tools.test.ts packages/core/test/extensions/capability-provider.test.ts packages/core/test/runtime/skill-usage-context.test.ts`：44/44 通过。
- `npm test -w @ludens/core`：2186/2186 通过。
- `npm run typecheck -w @ludens/core`：通过。
- 覆盖率（定向）：`skill-usage.ts` 100% 行 / 100% 分支 / 100% 函数；`capability-provider.ts` 98.59% / 96.84% / 100%；`resource-tools.ts` 99.74% / 95.83% / 100%。剩余未覆盖为既有防御分支（如列表超预算）。
- 提示成本：段最多 8 项，每项签名 ≤300 字符；精确 ref 的长度由可信 provider 的名称/版本/hash 上限约束，账本不另外截断 ref。尾部是临时 user 消息，不改变缓存前缀；若尾部预算不足，选择器会整体丢弃该 signal，而不是挤占历史。

**评审。**

```text
Code Review (K4)
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: none (internal ledger and additive read metadata; no public contract or module-boundary change)
- Reason for specialized review: not applicable
- Review rounds: 2
- Findings fixed: 8
- Remaining findings: none blocking; documented residuals below
- Final result: PASS
```

- 第 1 轮（Standards + Spec）：修复段标题与信号的证据语义（read 而非 confirmed）、复用 `skillRefKey` 去重、在账本边界拒绝非字符串/超长签名、`snapshot` 返回副本、签名解析后重查取消，并补测超预算读取不记录、非法签名省略、resolver 为空/抛错时无签名。
- 第 2 轮（Standards + Spec）：确认上述修复；命名、去重键与 token 成本的遗留按下方记录处理。

**遗留 / 待验证。**

- 验收指标「同一技能、同一哈希在会话内的重复 `resource__read` ≤0.2 次 / 行动」是回放指标，需要真实模型会话（E5）；本批只证明事实存在、精确、有界、去重。
- 子代理委派在子会话中构建自己的资源工具，不写入父会话账本；父会话不会得到子会话读取的契约签名。若需要，可后续把父账本注入委派工具，属于跨会话边界变更。
- 去重键为精确 `SkillRef`（namespace/skillId/version/contentHash），比「按 contentHash」更严格；同一哈希的不同版本各占一项。
- 段是单个 signal，若尾部预算不足会被整体丢弃；这是上下文选择器的既有行为，不改变历史预算。

#### γ2（2026-11-21）：P2 有界状态快照

**实际修改。**

- `StateSnapshotDeclaration`（`AdapterEnvironmentFacts.stateSnapshot`）：Adapter 声明自身 world subject 与通用槽位（position/dimension/health/food/held/inventory/nearby）到自身属性名的映射；未声明时 Core 退化为通用事实列表，未映射的槽位不显示、不伪造。
- `packages/core/src/extensions/state-snapshot.ts`：每次 Model Call 前异步读取一次有界 worldState 事实（limit 12、250 ms 上限）和会话执行状态（运行中最多 5 条、最近 3 条结论）；按默认保守 estimator 估算 ≤600 token，超限追加截断标记；世界事实带 `observedAt`（缺失时标为 `recordedAt`），执行项带 `observedAt`（执行记录的 `updatedAt`）；段头带 `online`（online/offline/unknown）。声明了 `selfSubject` 时，缺少自身事实的槽位省略，不借用其他 subject 的值；provider 或执行存储不可读时只追加 availability 行，不阻塞构建。
- `context-request-builder` 的 `signals` 解析器改为可异步，`AgentRunResolutionInput.signal` 传递本次构建的取消信号；运行时的 `stateSnapshot` 选项在启动期校验声明形状。
- `packages/core/src/extensions/world-facts.ts`：提取 subject/property/value/observedAt 读取助手，`world__status` 与新快照共用同一投影语义。
- Composition 始终传入 `stateSnapshot`：`online` 由 Adapter 健康状态映射（ready=online、connecting=unknown、其余=offline），声明仅在 Adapter 提供时传入。
- 测试：渲染（槽位顺序、自身优先且不跨 subject、缺失字段、无声明回退、token 上限、online 三态、截断、空段、recordedAt 回退）；异步读取（成功、provider 失败、执行列表失败、查询抛错/各阶段取消）；运行时与组合接线（真实 `createMindRuntimeInst` 与 `createSessionRuntime` 路径、连续两次 Model Call 读取到新事实）；world-facts 助手与启动期校验的负向用例。

**验证。**

- `node --test packages/core/test/extensions/state-snapshot.test.ts packages/core/test/extensions/world-facts.test.ts packages/core/test/runtime/state-snapshot-context.test.ts packages/core/test/agent/context-request-builder.test.ts`：37/37 通过。
- `node --test packages/composition/test/session-runtime.test.ts`：8/8 通过。
- `npm test -w @ludens/core`：2211/2211 通过；`@ludens/composition`：775/775 通过。
- `npm run typecheck`（core、composition）：通过。
- 覆盖率（定向）：`state-snapshot.ts` 100% 行 / 96.39% 分支 / 100% 函数；`world-facts.ts` 100% / 100% / 100%。

**评审。**

```text
Code Review (P2)
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design
- Reason for specialized review: new shared declaration, runtime option and async signal seam across Core and Composition
- Review rounds: 2
- Findings fixed: 13
- Remaining findings: none blocking (documented residuals below)
- Final result: PASS
```

- 第 1 轮（Standards + Spec + `codebase-design`）：修复 token/字符预算混用、慢 provider「不阻塞」的过度声明、各阶段取消检查缺失、自身 subject 缺事实时借用其他 subject、availability 行超出预算、执行项缺少 `observedAt`、online 被声明门控且与连接状态混淆、槽位集合双份定义、缺少启动期校验负向用例与 `world-facts` 覆盖率、缺少异步 signal 与连续两次调用读取新事实的测试。
- 第 2 轮：确认上述修复；token 估算未按 provider 上报值校准、`nearby` 的 N 由 Adapter 聚合事实负责等按遗留记录。

**遗留 / 待验证。**

- Adapter 的 `stateSnapshot` 字段声明与实服证据属于同一 P2 批次的 Adapter 提交。
- ≤600 token 使用核心的默认保守 estimator；未使用 provider 上报的 token 计数校准。
- 每次 Model Call 一次有界 worldState 查询（250 ms 上限）；执行/在线读取为本地读取并逐阶段检查取消。
- nearby 是 Adapter 提供的单个有界聚合事实（Adapter 提交的声明负责其 N）；Core 只按通用值上限截断。
- 快照只陈述事实，不排序目标、不建议行动，也不改变历史预算。

#### δ2（2026-11-21）：P3 一次性顺序委托

**实际修改。**

- `packages/capabilities/src/resolution/resolver.ts`：`SkillResolver.resolveSequence` 解析 1–16 个精确步骤，逐步复用 closure、namespace、版本、绑定与契约校验；构造合成 `ludens.sequence` 根，`validateIrDocument` 检查输入类型、前序输出引用与条件；预算为各步闭包之和加步骤调用。
- `packages/capabilities/src/resolution/fixed-description.ts`：`buildSequenceFixedDescription` 生成单个固定描述；`closureNodes` 以去重后的固定节点数为准；合成根不计入授权必填命名空间。
- IR 与解释器：`if` 新增可选 `onFalse`/`onUnknown: "stop"`；条件为假或未知时以 completed + stop + `stopReason` 停止，未执行路径写入 `untriedPaths`，序列与循环传播该 stop。
- `packages/core/src/skill-execution`：新增 `skill__sequence` 工具；`readSkillSequenceArguments` 支持字面量、嵌套对象/数组、`$from` 前序输出引用、`when` 条件与收紧的 `maxCalls`/`maxDepth`/`maxLoopIterations`；与 `skill__execute` 共用 material、P6 接纳与 `skill__status/result/cancel`。P6 端口接受 sequence capability，并按固定描述核对请求。
- 组合：skill-access 工具包、默认 allowlist 与 resident tools 注册新工具；工具 schema 保持开放（参数解析器负责边界校验），避免挤占既有工具 schema 预算。

**验证。**

- `packages/capabilities/test/sequence-resolver.test.ts`：5/5；`packages/execution/test/interpreter.test.ts`：41/41（含守卫步骤输出供后续步骤绑定、foreach/repeat stop 传播）。
- `packages/core/test/skill-execution/sequence-arguments.test.ts`：2/2；`packages/core/test/runtime/live-skill-sequence.test.ts`：3/3（两步顺序、前序输出绑定、步骤间零模型调用、收紧预算开动前失败、false 前置条件停止剩余步骤）。
- `packages/core/test/skill-execution/bridge.test.ts` 定向：通过；组合 e2e 与 driver 定向：通过。
- `npm run typecheck`（全 workspace）：通过。

**评审。**

```text
Code Review (P3)
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design
- Reason for specialized review: public IR fields, resolver/tool contracts and a cross-layer admission path
- Review rounds: 3
- Findings fixed: 16
- Remaining findings: none blocking (next/time/effect residuals documented)
- Final result: PASS
```

- 第 1 轮（Standards + Spec + `codebase-design`）：修复工具描述字段名、启动校验的 IR 形状镜像、计划 ID 规则重复、解析边界测试与覆盖率、序列输入字节上限、stop 的未执行分支、ADR 与评审记录缺失、`next` 与时间/效果预算的过度声明、回执缺少实际输入、守卫步骤输出无法被后续步骤引用。
- 第 2 轮：确认修复；发现运行时 `if` 分支作用域仍丢弃守卫步骤输出。
- 第 3 轮：补 interpreter 的 `if` 分支作用域传播，使守卫步骤输出在运行时真正可绑定；双轴与设计复核通过。

**遗留 / 待验证。**

- Agent 的时间与效果预算收紧未实现；`limits` 只支持调用数、深度与循环次数。
- P3 的可选 `next` 以「后续步骤 + 读取前序输出的 `when`」表达，不新增独立字段。
- 前置条件只比较前序输出路径与原始字面量；游戏事实仍由对应技能在副作用前现场复核。
- 执行回执的 `calls[]` 记录已解析输入；终态摘要仍是通用 `derived Skill execution completed.`，`stopReason` 与未执行路径从 `skill__result` 读取。
- 提交的计划不注册为可复用 Skill；每次提交生成独立执行材料。
- Minecraft「目标被替换时拒绝挖掘」的 E4 与真实模型 E5 的零 LLM 步骤待验证；现有 e2e 为脚本化 ModelProvider。

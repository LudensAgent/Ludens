# F3a 执行任务文档 — 技能生命周期 Hook（学习信号 → Agent 的学习机会）

- 上级任务文档：[F3a-skill-lifecycle-hooks.md](../tasks/framework-integration/F3a-skill-lifecycle-hooks.md)
- 总纲：[README.md](../tasks/framework-integration/README.md)（决策 D5）
- 前置：F1（`a0e7de9`）、F2、F3（`0d803bb`）已完成
- 层：Shared Infrastructure（组合层）+ Adapter（只声明事实信号）
- 性质：**事实 + 反馈**。Hub 只产生「学习机会」；生成、修订、试验、发布、弃用、
  整理技能都由 Agent 自己决定
- 必需评审：`code-review` + `codebase-design`（新扩展点、适配器声明字段）

> 本文档是 F3a 实施的**唯一进度依据**。每批开始前先读本文档与任务文档，
> 核对实际进度；每批结束时记录实际修改、验证结果、评审结论和遗留问题。

---

## 1. 当前问题

F3 已把 Session 档案、Driver、自约唤醒、心跳、双心智与常备响应落地，但组合层
仍不向 Agent 提供任何「值得学习」的事实信号：

1. 重复的成功序列、反复失败、效果被回退、技能来回切换、严重挫折等事实只存在于
   各层内部，没有统一的检测、去重、节流与投递通道；
2. Registry 的 `skill.lifecycle` 记录没有投影给 Agent，也没有候选长期未试验、
   已发布技能表现不佳、目录膨胀等事实；
3. 适配器无法以 data-only 方式声明「哪些事件属于严重挫折」，组合层只能猜测；
4. Agent 没有工具查看、搁置或标记已处理的学习机会，也没有主动标记「值得学习」
   的能力；
5. 没有负向保证：宿主不会因这些事实自动写技能、自动晋升、自动停用或选择策略。

## 2. 根因分析

- F1–F3 的事件/执行/World/Registry 路径已经产生全部原始事实，但缺少一个
  **组合层拥有的、只读的观察与节流层**，把事实转成有界、可投递的学习机会。
- 若把检测与投递写进适配器，会把游戏特定学习逻辑带入框架（AGENTS §4）；
  若把检测写进 Registry 或 L4，会让存储层承担调度职责。正确位置是组合层。
- MinecraftLLM 的教训表明，真正需要的是「检测什么」与「如何节流」，而不是
  「后台自动写技能」。因此 F3a 只新增事实通道和两个很小的 Agent 工具，
  不新增任何自动生命周期动作。
- 现有 `GameAdapterModule.learningSignals` 是一个早期占位形状
  （`category / eventTypes / description`），与任务文档 §4 的字段级声明
  （`eventType / category / severity / magnitudeField / factFields`）不一致；
  F2 Loader 已按旧形状校验，但没有任何适配器使用它。

## 3. 改进方案

按任务文档 §3–§4 拆成五个可独立评审的批次（T6 默认不执行）：

```text
事实 ──► 检测器 ──► Learning Signal Hub ──► 机会 ──► 投递 ──► Agent
  ▲            （纯函数 + 状态机）        （去重/退避/配额/持久化）  │
  │                                                                  └─ learning__opportunities
  ├─ L4 执行终态 + material SkillRef                                  learning__flag
  ├─ World observation batch
  ├─ 归一化适配器事件（含 learningSignals 声明）
  └─ Registry lifecycle / 候选 / 证据
```

关键边界：

- Hub、检测器、投递都**只读**；不调用 Registry 写操作、不调用 `skill__execute`、
  不创建 Run、不修改目标。
- 投递只包含事实字段；没有「建议你生成技能」之类的文本（负向测试逐字断言）。
- T6 安全隔离默认关闭，且任务文档要求单独确认后才开启；本次不执行，记录为
  `不执行（需单独确认）`。

## 4. 批次划分与修改范围

| 批次 | 任务卡 | 范围 | 预期结果 | 提交主题 |
|---|---|---|---|---|
| 批次 1 | F3a-T1 | `src/learning-signals.ts`：类型、Hub 骨架、去重/冷却/退避/批处理/配额/在线时间/持久化；测试 | 表驱动用例覆盖冷却、退避、批处理边界、配额、severe 例外、暂停区间、重启恢复 | `feat(composition): add learning signal hub` |
| 批次 2 | F3a-T2 | `src/learning-detectors.ts`：`repeated_success_sequence`、`recurring_failure`、`effect_reverted`、`skill_thrash`、`setback` 痛感计；测试 | 负向用例（无效果证据、cancelled/invalid、不同错误码不合并）通过 | `feat(composition): detect learning signals from facts` |
| 批次 3 | F3a-T3 | `src/skill-lifecycle.ts`：`skill.lifecycle` 观察、`untried_candidate`、`skill_underperforming`、`catalog_hygiene`；测试 | 只读 Registry；监视用 Registry 断言零写入 | `feat(composition): observe skill lifecycle facts` |
| 批次 4 | F3a-T4 | `src/learning-tools.ts`；`events.ts` / `session-runtime.ts` / `session-service.ts` / `driver.ts` / `access-policy.ts` 接线；测试 | 事件源与 tail 投递；`learning__opportunities` / `learning__flag`；dismiss 冷却负向测试 | `feat(composition): deliver learning opportunities` |
| 批次 5 | F3a-T5 | `adapter-module.ts` 声明类型与 validator；F2 Loader 校验；gridworld 陷阱事件 + 事件合同 + 资产完整性；e2e | 声明字段存在、无文本建议；gridworld setback → deliberate 唤醒 → 脚本化 `skill__manage derive` → `untried_candidate` | `feat(gridworld): declare setback and cover learning loop` |
| 批次 6 | F3a-T6 | 安全隔离 | **不执行**（任务文档要求单独确认） | — |

批次外事项（明确不做）：自动生成/晋升/停用/回滚技能；自动整理目录；按意图注入
提示；第二套事件总线；F6 的真实模型验收指标（留到 F6-E5）。

## 5. 验收标准

1. `createLearningSignalHub({ clock, store })` 的公开 API 满足任务文档 §3.2：
   按 key 去重合并、20 分钟冷却、`recurring_failure` 10 → 20 → 40 → 80 → 120
   分钟退避、非 severe 机会 180 s 或 4 条批量投递、每小时最多 12 个机会、
   severe 不受配额但同 key 仍有 2 分钟冷却、暂停/离线区间不计入窗口、
   重启后恢复机会与检测器状态。
2. 内置检测器覆盖 §3.1 的通用种类；`repeated_success_sequence` 必须有完成证据
   和 World 变化；cancelled / `invalid_arguments` 不计入失败；不同错误码不合并。
3. Registry 检测器只读；监视用 Registry 的写操作计数为 0。
4. 投递是组合层拥有的事件源（`events.sourcesForSession`）+ Driver 的
   `ContextSignal` tail；事件与 tail 文本只含事实字段，≤3 条、按
   opportunityId 稳定排序；dismiss 后同一 key 在冷却期内不再投递。
5. `learning__opportunities` 支持 list / read / snooze / dismiss /
   mark_addressed；`learning__flag` 创建 `agent_flagged` 机会；两者都只改机会
   状态。
6. `learningSignals` 声明采用任务文档 §4 的字段级形状；Package Loader 校验
   引用的事件类型和字段都存在、声明中没有文本建议；gridworld 声明陷阱为
   `severe setback`。
7. Gridworld 端到端：陷阱事件 → severe 机会 → deliberate 唤醒 → 脚本化模型
   调用 `skill__manage derive` → 候选创建 → `untried_candidate` 计时开始。
8. 自主性负向测试：Hub/检测器/投递不调用 `skill__execute`、不写 Registry、
   不创建目标、不自动改策略。
9. 新模块目标：行/函数 100%，分支 ≥95%；无法通过公开 seam 到达的防御分支
   在记录中说明。
10. 所有批次通过 `code-review`（合同/扩展点批次加 `codebase-design`），
    提交不含 Claude 署名。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`。

| 批次 | 状态 | 说明 |
|---|---|---|
| 批次 1 | 已完成 | Hub、类型、节流、持久化与测试已落地；三轮评审后 PASS；提交见 §9 |
| 批次 2 | 已完成 | 五个通用检测器、有界快照与测试已落地；两轴最终 PASS；待提交 |
| 批次 3 | 进行中 | 生命周期读取、Registry 检测器与测试已落地；第一轮修复完成，最终复审待执行 |
| 批次 4 | 进行中 | Hub 投递、Agent 工具与 Session/Driver 接线已落地；评审待执行 |
| 批次 5 | 已完成 | 适配器声明、Loader 校验、gridworld 陷阱与端到端已落地；两轴最终 PASS；已提交 |
| 批次 6 | 不执行 | 任务文档要求单独确认后开启 |

## 7. 测试接缝

| 接缝 | 能覆盖 | 不能覆盖 |
|---|---|---|
| `createLearningSignalHub({ clock, store })` | 去重/冷却/退避/批处理/配额/severe 例外/在线时间/重启恢复 | 真实传输、真实事件时间抖动 |
| detector `onFact(fact, context)` | 检测规则、窗口、负向用例 | 事实是否由组合层正确产生 |
| `createSkillLifecycleReader(...)` | Registry 投影、候选/表现/目录检测器、零写入断言 | 真实 Registry 并发与持久化 |
| `createLearningTools(...).handler` | 状态变更、参数校验、事实文本 | 真实模型是否使用工具 |
| `SessionService` + `Driver` 公开 API | passive/severe 投递、tail 信号、dismiss 冷却、无建议文本 | 真实 LLM 理解与长期采纳率 |
| F2 `PackageLoader.plan()` | 声明形状、事件字段存在、无文本建议 | 适配器运行时行为 |
| gridworld e2e（脚本化模型） | 完整链路与证据分层 | 真实模型运行（F6-E5） |

## 8. 实施中的决策（自主推进记录）

1. **声明形状采用任务文档 §4**：把早期占位 `LearningSignalDeclaration`
   （`category / eventTypes / description`）改为
   `eventType / category / severity / magnitudeField? / factFields?`，并同步
   F2 Loader。理由：任务文档是唯一规范；占位形状没有任何生产适配器使用，
   且 `description` 文本字段与「声明不含建议」冲突。旧形状不再保留。
2. **被动投递走 Driver 的 `ContextSignal` tail；severe 走组合层事件源**：
   core 的 P5 对 passive 事件只消费不生成观察消息，因此被动机会由
   `SessionService.drainSignals` 进入下一个 Driver 发起的 Run 的 tail。
   severe（以及第 3 次投递的 `recurring_failure`）通过组合层拥有的
   `GameEventSource`（`events.sourcesForSession`）发布为
   `deliberate_wakeup`。这保持「宿主只提供事实、不替 Agent 做决定」。
3. **投递为 at-most-once**：`drainSignals` 取出即标记 `delivered`。若 Run 在
   基础设施层失败，机会不会在同一次冷却内重复投递；下一次出现会重新累计。
   记录为 v1 已知限制（core 事件唤醒 Run 不经过 Driver，被动机会会在下一个
   Driver Run 或 `learning__opportunities` 工具中看到）。
4. **`recurring_failure` 第 3 次投递升为 deliberate**：任务文档「同一 key 第 3
   次出现」按「第 3 次投递」解释；前两次被动，第三次通过事件源 deliberate
   唤醒。实现把它记录在机会的 `deliveryCount` 上，便于审计。
5. **`effect_reverted` 的执行关联**：World 观察不带 executionId。组合层在 L4
   执行完成后 5 秒内把随后接受的 World 变化标记为「与该执行时间相邻」；
   检测器只统计带该标记的变化，并把执行 id 作为证据。该关联是时间近似，
   在记录中标注为推断边界，不写成确定因果。
6. **T6 不执行**：任务文档要求单独确认；默认关闭且不写代码。
7. **gridworld 陷阱是测试适配器的原创设定**：新增 `trap_triggered` 事件与
   事件合同资产，声明为 `severe setback`；不包含任何玩法路线或建议。
8. **检测器必须按 Session 创建**：第一轮评审确认，Hub 全局共享一个检测器
   实例会让窗口和 snapshot 跨 Session 泄漏。`registerDetector` 因此接受
   `{ id, create(sessionKey) }`；无状态的检测器仍可直接传入。有
   `snapshot`/`restore` 的检测器必须使用工厂，否则拒绝注册。注册必须在任何
   Session 打开之前完成。
9. **离线不产生信号**：`observe`/`tick` 在 `state.online === false` 时直接返回，
   不累计、不投递；暂停/离线区间也不进入冷却与批处理窗口。
10. **年轻技能保护在 Hub 投递闸门实现**：对 `recurring_failure` 与
    `skill_underperforming`，当首个相关 Skill 的 release 使用次数低于
    阈值（默认 3）时只累计不投递；`severe` 例外。使用次数由调用方注入的
    `skillUsage` 提供；未注入时不做抑制，不得声称已执行该保护。
11. **配额只豁免 severe**：第三次投递升级为 deliberate 的
   `recurring_failure` 仍计入每小时配额。
12. **检测器输出先整体校验再合并**：一次 `observe`/`tick` 中任一 signal
    非法时，本次不写入任何机会，避免半批次落盘与重试重复计数。
13. **批处理与冷却按在线时间计算**：`pendingSinceOnlineMs` 与
    `cooldownUntilOnlineMs` 使用 Hub 的单调在线毫秒；Agent 的 `snooze`
    仍按墙钟时间。
14. **离线时既不观察也不投递**：`observe`/`tick`/`drainPassive`/
    `drainWakeups` 在 `online === false` 时都直接返回，避免把 Agent 从未
    看到的观察标记为已投递并消耗配额。
15. **升级语义按投递次数**：`recurring_failure` 的第三次**投递**升为
    deliberate，之后的投递保持 deliberate；已在完整退避测试中覆盖。
16. **已记录的限制**：降低 `factKeysMax` 后重新加载旧快照会把超出上限的
    facts 判为 `corrupt`（不做静默截断）；检测器状态在校验失败前可能已经
    推进（机会写入仍是原子的）；`LearningSignal.observedAt` 仅用于校验，
    机会的 `firstSeenAt`/`lastSeenAt` 使用事实到达时间。
17. **所有公共墙钟参数与限额都做整数校验**：`drainPassive`/`drainWakeups`/
    `snooze`/`dismiss`/`markAddressed`/`flag` 的 `at`、`setOnline` 的 `at`
    与所有数值限额必须是安全整数。第一轮修复后复审发现，小数 `at` 会写出
    无法重新加载的快照；此约束阻止该类损坏。
18. **机会表有上限**：默认 `maxOpportunities = 512`，超出时按
    addressed/dismissed → delivered → 其他 的顺序淘汰最旧条目。避免长期
    运行的内存与快照无限增长。
19. **检测器 restore 失败按 corrupt 处理**：`restore` 抛错时 Hub 报
    `corrupt` 并丢弃内存状态；坏快照不会被静默忽略。操作员需要修复或移除
    该快照后才能恢复。
20. **代码整洁性修复**：`observe`/`tick` 共用 `runDetectors`；
    `readyDeliveryCount` 更名为会显式修改状态的 `pruneDeliveries`；
    移除快照中未使用的 `lastWallAt`。
21. **同一 key 升级为 severe 时缩短冷却**：已有 delivered/dismissed
    机会收到 severe 事实时，冷却改为 `onlineAt + 2 分钟`，不再继承
    notable 的 10/20/120 分钟冷却；避免严重事实被长冷却压住。
22. **每次 passive drain 最多投递 `batchMax` 条**：批处理达到上限时按
    opportunityId 稳定排序取前 `batchMax` 条，其余留到下一次 drain。
23. **墙钟参数限制在 Date 范围内**：`at`/`until`/`remindAt`/`fact.at`
    必须是 `0..8640000000000000` 的安全整数，避免 `toISOString` 抛出
    未类型化 `RangeError` 或写入无法恢复的 `onlineMs`。
24. **投递前先评估全部守卫**：`youngSkillGuard` 先对所有候选求值，再标记
    投递；注入的 `skillUsage` 返回非法值时不会丢失已评估的候选。
25. **加载时也执行淘汰并清理过期 snooze**：从快照恢复后立即按
    `maxOpportunities` 淘汰；投递时清除 `snoozedUntil`。

## 9. 批次记录

### 批次 4（F3a-T4）记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/learning-tools.ts`：
  - `learning__opportunities`（list / read / snooze / dismiss / mark_addressed）
    与 `learning__flag`；只修改机会状态，不执行 Skill、不改目标；
  - `createLearningToolPackage()`：按需包 `learning`；
  - `learningContextSignals()`：被动机会转为 fact-only `ContextSignal`，
    最多 3 条；
  - `createLearningEventSource()`：组合层拥有的 P5 源
    `ludens.learning`，severe/escalated 机会以
    `handlingHint: "deliberate_wakeup"` 进入 P5。
- `learning-signals.ts`：`drainPassive(sessionKey, at, limit)` 支持限额，
  未投递的候选保持 open。
- `session-runtime.ts`：`additionalSources` 接缝；观察批次透传；handle 增加
  `record()` 只读观察入口。
- `observations.ts`：`onIngested(result, batch)` 透传批次。
- `session-service.ts`：
  - 每个 Session 一个学习 Hub（文件存储 `sessions/<key>/learning-opportunities.json`），
    注册通用检测器（World 能力/适配器 setback 声明）与 Registry 检测器；
  - 注入学习工具与 `learning` 包；access policy 允许两个工具；
  - 事实接线：L4 执行终态（material→SkillRef/输入签名/origin，观察计数
    关联 World 变化）、World 观察变化、适配器事件（setback）、Registry
    poll、Run 结束；
  - `flushLearning`：poll Registry 观察并写入 Session observer
    （`skill:lifecycle`）、把被动机会放入下一次 Run 的 signal 队列
    （≤3）、投递 severe/escalated 到组合层事件源；
  - Registry 读取使用纯 `SkillRef`，避免 Registry 拒绝额外字段；
  - `recordRunFinished` 产生 `run_finished` 事实。
- `driver.ts`：`flushLearning` 可选接缝，在每次 evaluate 前调用。
- `access-policy.ts`：默认 allowlist 增加两个学习工具。
- 新增 `test/learning-tools.test.ts`（9 个用例）；`session-service.test.ts`
  增加一条完整投递用例；`driver.test.ts` 增加 flush 顺序用例；
  `session-runtime.test.ts` 断言 `additionalSources` 确实被 P5 订阅。
- 回归：`skill-lifecycle` 读取器只向 Registry 传纯 ref（测试断言）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck -w @ludens/composition` | 通过 |
| `node --test test/learning-tools.test.ts` | 9/9 通过 |
| composition 全量 `npm test` | 615/615 通过（连续 3 次） |
| 覆盖率（`learning-tools.ts`） | line 100% / branch 99.05% / funcs 100% |

**实施决策与限制**

1. **被动投递经 Driver flush**：Driver 每次 evaluate 前调用
   `flushLearning`，每次最多 drain 12 条被动机会放入服务层 signal 队列，
   下一次 Run 的 tail 展示 3 条（按 opportunityId 稳定排序），其余以
   `additionalOpportunities` 计数呈现；severe/escalated 走组合层事件源。
2. **每个 Session 一个 Hub**：便于使用该适配器的 setback 声明与文件分区；
   检测器在 Hub 打开 Session 前注册。
3. **事件类型与包名**：组合层源 id 为 `ludens.learning`，P5 事件 `type`
   为任务文档规定的 `ludens.learning.opportunity`；按需工具包 id 为
   `learning`。tail 超过 3 条时只追加纯事实计数。
4. **World 变化关联是时间近似**：执行开始（progress）到终态之间的
   accepted 观察计数决定 `worldChanged`；不声称看到了具体效果。
4. **setback 声明的旧形状**：当前 `GameAdapterModule.learningSignals` 仍是
   早期占位形状，读取器只接受字段级新形状；F3a-T5 会替换合同并接线
   gridworld 陷阱。
5. **年轻技能保护仍未注入 `skillUsage`**：Registry 没有枚举 usage 的读
   API；Hub 的 guard 保持 inert，记录为已知限制（T3/T4 同一缺口）。
6. **观测事件进入 Session observer**：`skill:lifecycle` 观察通过
   `handle.record` 写入现有 observer 流，供 F4 投影；不新建事件总线。
7. **flush 失败隔离**：学习 poll/投递异常通过 `onLearningError` 报告，
   不改变 Driver 的调度与 Run 结果。

**第一轮评审与修复**

- Spec FAIL：`additionalSources` 只声明未接入 `sourcesForSession`，severe
  事件源永远不会被订阅；standing-order 执行的 `toolCallId` 前缀是
  `standing:`，导致被记为 `agent_tool`。
- 修复：`sourcesForSession` 现在合并 stamped 适配器源与
  `additionalSources`；新增运行时订阅测试。执行事实同时识别
  `agent_standing_order:` 与 `standing:` 前缀。
- 同时采纳非阻塞建议：事件 `type` 改为 `ludens.learning.opportunity`；
  tail 超出 3 条时追加一个 `additionalOpportunities` 计数字段；按需包
  id 改为 `learning`（与任务文档一致）。
- 验证：615/615 通过；`learning-tools.ts` 覆盖率 100/99.05/100。
- 非阻塞修复：list 响应直接构造视图（去掉 JSON 往返）；学习工具常量
  重命名为 `LEARNING_OPPORTUNITY_TOOL_NAMES`；note/tail 上限常量共享；
  access-policy 引用工具常量；`pendingWakeups` 上限 32；session-service
  使用 `LEARNING_TAIL_DRAIN_LIMIT=12`，tail 展示 3 条并附其余计数。
- 最终两轴复审待执行。

### 批次 5（F3a-T5）记录

实施时间：2026-11-20。

**修改**

- `adapter-module.ts`：`LearningSignalDeclaration` 改为任务文档 §4 的字段级
  形状（`eventType` / `category: "setback"` / `severity` /
  `magnitudeField?` / `factFields?`），不再包含自由文本。
- F2 Loader：
  - 事件合同解析同时产出 `eventTypes` 与每个事件的字段集合；
  - 校验声明只含已声明事件类型；`category` 仅 `setback`；`severity` 为
    `notable`/`severe`；notable 必须有 `magnitudeField`；
    `magnitudeField`/`factFields` 必须是事件合同声明的字段；
    `factFields` 去重、非空；未知字段（包括任何文本建议字段）直接拒绝。
- gridworld 参考适配器：
  - 连接新增 `traps`（边界内整数坐标），Host 状态保存陷阱格；
  - 进入陷阱格时在 `entity_entered` 之后发出 `trap_triggered` 事件，
    payload 为 `{ cell, cause, damage }`；
  - 模块声明 `trap_triggered` 为 `severe setback`，`factFields: ["cause","damage"]`
    （facts 只能是标量；`cell` 保留在事件 payload 中）；
  - 新增事件合同资产 `events/trap.schema.json`，manifest、package-data
    与 integrity 同步（13 个文件）。
- 测试：
  - Loader 表驱动声明用例（有效字段、未声明事件、缺字段、重复字段、
    未知建议字段、notable 缺幅度等）；
  - gridworld 陷阱事件与连接校验；
  - SessionService 端到端：陷阱 → severe 学习机会 → 组合层事件源
    `deliberate_wakeup` → P5 观察消息 → 脚本化模型
    `system_tools__load` + `skill__manage derive` → 候选创建。

**验证**

| 检查 | 结果 |
|---|---|
| 根 `npm run typecheck` | 通过 |
| `node --test test/packages-loader.test.ts` | 124/124 通过 |
| `node --test test/packages-lifecycle.test.ts` | 55/55 通过 |
| `node --test test/gridworld.test.ts` | 26/26 通过 |
| composition 全量 `npm test` | 631/631 通过（连续 3 次） |
| 覆盖率（`packages/loader.ts`） | line 99.31% / branch 95.22% / funcs 97.67%；未覆盖 `224-229` 为既有 symlink 逃逸防御路径（Windows 测试环境无法稳定触发），非本批新增 |

**实施决策**

1. **notable 必须有幅度字段**：没有幅度的 notable 无法进入痛感计，因此在
   安装时拒绝；severe 可以没有幅度。
2. **事件字段校验按事件合同**：Loader 从事件 schema 的 `properties` 取
   字段名；未声明字段（包括写建议的额外字段）直接 fail closed。
3. **陷阱是 gridworld 的原创测试设定**：不包含任何玩法路线；进入陷阱只
   产生事实事件与 severe 学习机会。
4. **端到端候选创建**：e2e 断言 P5 观察到
   `ludens.learning.opportunity`（`kind: setback`、`severity: severe`）
   并创建 `trap_survey` 候选；`untried_candidate` 的 10-Run 计时由 T3
   单元测试覆盖，e2e 不重复计时断言。
5. **字段类型校验**：`magnitudeField` 必须是事件合同声明的
   `number`/`integer` 字段；`factFields` 接受 `string`/`number`/`boolean`，
   JSON Schema 的 `integer` 字段被保守拒绝（运行时仍是 number，但类型名
   不同）；
   `factFields` 只能引用 `string`/`number`/`boolean` 标量字段。对象字段
   仍可保留在事件 payload 中，但不会进入 facts。
6. **重复声明拒绝**：同一 `eventType` 只允许一个学习信号声明。
7. **无类型枚举的事件 schema** 不贡献事件类型，但本身仍是合法资产；
   若模块声明学习信号，则相应事件类型会被视为未声明。
8. **已知限制**：事件字段的 `required` 不作为安装条件，可选幅度字段可能
   在运行时缺失（检测器忽略该事件）；activation-time
   `createAdapterModuleValidator` 不重复校验学习声明，安装期 Loader 是
   唯一校验点，SessionService 只做防御性字段过滤；陷阱 `cell` 只保留在
   事件 payload 中，`damage` 是无世界状态关联的测试常量；ADR 0029 尚未
   补写新声明形状（本 tracker 记录，避免改动其他终端未提交的 ADR 文件）。

**第一轮评审与修复**

- Standards FAIL：Loader 新分支覆盖不足；`magnitudeField`/`factFields`
  未校验 schema 类型；重复事件声明被接受；部分格式/防御项未记录。
- 修复：增加字段类型校验（magnitude 必须 number，factFields 必须标量）、
  重复 eventType 拒绝、无类型枚举 schema 的接受用例；补齐 malformed
  表（无效 severity、非字符串/空 magnitude、非数组/非字符串 factFields、
  重复声明、类型不匹配）；记录覆盖率与既有未覆盖路径。
- 验证：Loader 124/124、覆盖率 99.31/95.22/97.67；gridworld 26/26；
  composition 631/631 连续 3 次。
- 最终两轴复审待执行。

### 代码设计评估（`codebase-design`，批次 5）

- **接缝**：`LearningSignalDeclaration` 是适配器与框架之间的 data-only
  声明接缝；它只描述事件类型、严重度、幅度字段与可复制字段，不携带
  建议、目标或技能。至少两个适配器（gridworld、未来 Minecraft）会使用
  同一字段，属于真实 seam。
- **校验位置**：安装期 Package Loader 是唯一权威校验点；声明字段必须
  存在于事件合同，类型匹配，重复声明拒绝。SessionService 只做防御性
  过滤，不把未校验数据带入运行时。
- **依赖方向**：适配器包只依赖合同子路径；组合层读取声明并构造 setback
  检测器；核心不出现任何游戏特定术语。
- **扩展成本**：v1 只支持 `setback`；新增类别需要合同评审。字段级声明
  可以在不改变 Hub 的情况下扩展。
- **未采纳**：让适配器注册代码检测器——会把学习策略带入适配器，违反
  AGENTS.md §2.2/§4。

### 代码设计评估（`codebase-design`，批次 4）

- **新增接缝**：`additionalSources`（运行时合并组合层事件源）是真实
  seam，有两个来源（适配器 + 学习）；`handle.record` 是只读观察流的窄
  追加入口；`flushLearning` 隐藏了 Registry poll、Hub drain、事件源投递
  与 pending 重试，Driver 只看到一个幂等方法。
- **依赖方向**：`session-service → learning-tools/learning-signals/
  skill-lifecycle → capabilities/execution`；没有反向依赖，学习层不写
  Registry、不执行 Skill。
- **接口大小**：两个 Agent 工具、一个事件源、一个信号转换函数；tail
  投递与计数在纯函数中，易于测试。
- **风险**：`flushLearning` 同时做 poll 与投递，属于一个“交付学习事实”
  的职责；如果后续加入更多事实源，可再拆分 reader 与 delivery，但当前
  边界清晰，不提前抽象。
- **未采纳**：把 `LearningDeliverable` 暴露给工具层——工具只需要机会
  状态；传递抽象会扩大接口。

### 批次 3（F3a-T3）记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/skill-lifecycle.ts`：
  - `createSkillLifecycleReader({ registry, context, namespaces })` 只持有
    Registry 的读方法（`getCatalogRevision/listAuthorized/getExact/
    getCandidate/getEvidenceRecord`）；每次目录修订变化时投影：
    - 新的 `skill.lifecycle` 事件（供 F4 SSE）；
    - `candidate` / `trial` / `release` 事实（trial 全局去重）；
    - 一个 `catalog` 事实（候选数、冲突数、比较差异数、可退役数、签名）。
  - 目录分析调用 `analyzeSkillConflicts`、`compareSkills`、
    `assessSourceRetirement`，只取事实；候选/配对/引用数量有界
    （`MAX_CATALOG_REFS=32`、`MAX_CATALOG_PAIRS=16`）。
  - `assessSourceRetirement` 的 `explicitRequest` 固定为 false，因此
    `retirableCount` 在 v1 恒为 0；不推断退役请求。
  - 检测器：
    - `untried_candidate`：候选首次被观察后 10 个 Run 内没有 trial；
    - `skill_underperforming`：active release 最近 4 次 trial 成功率 <25%；
    - `catalog_hygiene`：候选 ≥8、冲突 ≥3 或有可退役候选，且与上次报告
      间隔 ≥30 在线分钟、目录签名变化；
    - `createRegistryLearningDetectorRegistrations()` 提供稳定注册项；
  - 统一 `skill.lifecycle` 观察：Registry lifecycle 记录 + validation/trial
    证据记录 + `createExecutionLifecycleObservation`（L4 终态）；
  - `skill_underperforming` 同时消费 Registry trial 与 L4 执行终态事实。
- `packages/composition/package.json` 增加
  `@ludens/composition/skill-lifecycle` 子路径；`src/index.ts` 导出。
- 新增 `test/skill-lifecycle.test.ts`（18 个用例）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck -w @ludens/composition` | 通过 |
| `node --test test/skill-lifecycle.test.ts` | 18/18 通过 |
| composition 全量 `npm test` | 603/603 通过 |
| 覆盖率（`skill-lifecycle.ts`） | line 100% / branch 96.89% / funcs 100% |

**实施决策**

1. **只读端口**：`SkillLifecycleRegistryPort` 只包含读方法；测试用 Proxy
   断言读取器不会访问其他方法。读取器无法获得 Registry 写能力。
2. **候选的 Run 基线是首次观察**：Registry 没有“候选创建时的 Run 序号”；
   如果候选在读取器启动前已存在，10 个 Run 从首次观察开始计。记录为
   已知限制。
3. **trial 全局去重**：同一 trial 既可能出现在 release 证据中，也可能出现
   在候选证据中；读取器只投影一次，避免重复累计。
4. **目录分析有界**：只分析前 32 个 ref、前 16 对候选；无法投影的配对/
   比较不产生事实（不伪造冲突）。
5. **不推断退役**：`explicitRequest` 为 false，`retirableCount` 为 0；
   目录卫生只在候选/冲突阈值上触发。退役仍由 Agent 决定。
6. **`skill.lifecycle` 观察**：读取器返回统一的
   `SkillLifecycleObservation`；Registry lifecycle、validation/trial 证据
   直接投影，L4 终态通过 `createExecutionLifecycleObservation` 在 T4 接入
   Session observer / F4 SSE。usage 记录没有可枚举的读取 API，暂不投影；
   记录为合同缺口。
7. **冲突 findings 依赖真实 IR/声明**：测试覆盖报告/比较/退役调用；
   只有真实定义产生冲突时才会累加 `conflictCount`。
8. **underperforming 的 L4 输入**：执行事实以 `executionId` 去重，completed
   记为 `observed`、failed 记为 `failed`，cancelled 忽略；按 SkillRef 找到
   当前 active release。
9. **usage 观察的合同缺口**：Registry 的读 API 没有枚举 usage 记录的方法
   （`getEvidenceRecord` 需要已知 id），因此读取器无法投影 usage 观察；
   其他 mutation 与 validation/trial 已覆盖。T4 若经 `recordUsage` 写入，
   应在调用点补充观察事件。
10. **L4 终态由 T4 接入**：`createExecutionLifecycleObservation` 只做映射；
   T4 在 L4 终态事件上调用它并把观察推给 Session observer / F4。
11. **poll 串行与重试**：读取器没有单飞保护；T4 必须串行调用 `poll`，
   并把 interleave 返回的空结果视为“下轮重试”，不能当作永久无变化。
12. **retirementBlockerCount 是保守下界**：输入包含
   `explicitRequest: false`、`sourceStillHasIndependentUse: true` 和空依赖/
   历史列表，因此 blocker 数是下界评估，不是“观察到的阻塞”。
13. **T4 双通道去重**：同一执行可能同时以 Registry trial 和 L4 execution
   事实进入 underperforming 窗口；`TrialRecord` 没有 executionId，检测器
   无法跨通道去重。T4 接线应避免把同一执行同时写成两种事实，或明确接受
   并在审计中记录双计。
14. **completed 是成功率代理**：L4 completed 只表示执行完成，不等于目标
   被观察到；underperforming 把它记为 `observed` 作为成功率代理，信号
   保留 `origin: "l4"`，不声称查看到了效果。

**第一轮评审与修复**

- Standards FAIL：读取器在投影前推进目录修订、缺少 before/after 修订复核；
  读取/检测器状态无界；restore 与 catalog 选项校验不足；退役评估结果被
  丢弃且注释不实。
- 修复：投影前后各读一次修订，不一致或读取失败时回滚本地状态且不推进
  `lastRevision`；读取器与检测器增加 key/ID 上限（4096 ID、256 key）；
  untried/underperforming/catalog restore 校验内部字段；catalog 选项做
  安全整数校验；退役评估改为累计 blocker 事实（`retirementBlockerCount`），
  `retirableCount` 在 v1 仍为 0；`listAuthorized` 结果按 ref 稳定排序；
  `skill_underperforming` 按 trialId 去重，避免重启双计。
- Spec FAIL：`skill.lifecycle` 只转发 Registry lifecycle，缺 validate/trial/
  usage 与 L4 执行结束；`skill_underperforming` 只有 Registry trial。
- 修复：新增统一 `SkillLifecycleObservation`（Registry lifecycle +
  validation/trial 证据 + `createExecutionLifecycleObservation` L4 终态）；
  usage 记录没有可枚举的读取 API，记录为合同缺口；underperforming 订阅
  `registry + execution`，按 executionId 去重，成功/失败映射为 trial outcome。
- 验证：18/18 通过；覆盖率 100/96.89/100；全量 603/603。
- 最终两轴复审：Spec PASS、Standards PASS。

### 批次 2（F3a-T2）记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/learning-detectors.ts`：
  - `repeated_success_sequence`：同一 Run 内 2–6 个 Agent 工具调用步骤，全部
    `completed` 且 World 观察到变化；相同步骤签名在 30 在线分钟内出现 3 次；
  - `recurring_failure`：同一 SkillRef + 错误码在 30 在线分钟内失败 3 次；
    排除 `cancelled` 与 `invalid_arguments`；
  - `effect_reverted`：A→B→A 回退，前向变化必须带执行关联；30 在线分钟内
    2 次回退；
  - `skill_thrash`：同一 Run 内 A/B/A/B 至少 3 次交替（completion 或
    failure 都算选择，`cancelled` 不算）；每个 Run/配对只报一次；
  - `setback`：适配器 data-only 声明；severe 立即；notable + 幅度字段使用
    EMA（α=0.2，前 4 个样本只建基线，尖峰条件为
    `value > mean + 3σ` 且 `value > 1.5 × mean`）；notable 没有幅度字段
    时不产生信号（T5 在安装时拒绝该声明，不伪造幅度）；
  - `effect_reverted` 只在 `worldCapable: true` 时注册；
  - 检测器状态有界：最多 256 个 key，超过 30 在线分钟的条目被修剪，
    repeated 窗口最多 64 条；
  - 所有检测器提供 `snapshot/restore`，restore 校验内部条目并抛错
    （Hub 统一报 `corrupt`）；
  - `createGenericLearningDetectorRegistrations` 提供稳定顺序的注册项。
- `packages/composition/package.json` 增加
  `@ludens/composition/learning-detectors` 子路径；`src/index.ts` 导出。
- 新增 `test/learning-detectors.test.ts`（23 个用例）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck -w @ludens/composition` | 通过 |
| `node --test test/learning-detectors.test.ts` | 23/23 通过 |
| composition 全量 `npm test` | 585/585 通过（连续 5 次） |
| 覆盖率（`learning-detectors.ts`） | line 100% / branch 100% / funcs 100% |

**实施决策**

1. **序列只取 2–6 步且以 Run 为边界**：一个 Run 超过 6 步时标记为不完整，
   不当作短序列；Run 结束事实或下一个 Run 的首个执行会关闭当前序列。
2. **失败事实包含 Agent 工具与常备响应**：两者都反映 Skill/环境的失败，
   但信号只报告 Skill 与错误码，不把系统执行写成 Agent 直接动作。
3. **效果回退要求前向变化带 executionId**：World 观察本身不带执行 id；
   组合层在 T4 用执行后短窗口做关联。检测器只统计带关联的回退，避免把
   自然变化误判为 Agent 效果。
4. **thrash 阈值按 3 次交替（4 步）**：A/B/A/B 视为 3 次交替；A/B/A 只有
   2 次交替，不触发。只报告，不降级任何技能。
5. **痛感计参数**：α=0.2、最小 5 个样本；第 5 个样本起才可能尖峰，避免
   冷启动误报。没有 `magnitudeField` 的 notable 声明不产生信号；F3a-T5
   在安装时拒绝该声明，不伪造幅度。
6. **字段上限**：`factFields` 最多 16 个键（notable 派生键预留 3 个）、
   字符串截断到 200 字符；只接受 string/number/boolean，未知字段忽略。
7. **有界状态**：repeated 最多保留 6 步；thrash 每个 Run 只保留最近 4 步
   与最多 16 个已报告配对；recurring/effect 按 30 分钟窗口与 256 个 key
   修剪；repeated 窗口最多 64 条。痛感计按 eventType 计数，数量受适配器
   声明集合约束。
8. **空 `inputSignature` 视为无效事实**：避免不同步骤折叠成同一序列签名。
9. **阈值是导出的常量**：v1 不提供逐检测器配置；Hub 的节流参数可注入。
10. **序列在关闭时打时间戳**：下一个 Run 开始时关闭当前 Run，窗口可能比
    最后一个执行晚一个 Run 间隔；记录为已知限制。

**第一轮评审与修复**

- Spec FAIL：`effect_reverted` 缺少 World 能力门控；thrash 只看成功执行；
  notable 无幅度绕过痛感计；快照无界；restore 未校验内部条目。
- 修复：增加 `worldCapable` 注册门控；thrash 纳入 failed（排除 cancelled）；
  notable 无幅度不产生信号，T5 安装时拒绝；检测器状态按年龄与 256 key 上限
  修剪；restore 逐项校验并抛错。
- Standards 第一轮 FAIL 追加：`effect_reverted` 的 `executionId`/`revision`
  未校验；setback 派生键（magnitude/baseline/threshold）会使 facts 超过 16；
  基础/派生字符串未截断。
- 追加修复：校验 world 变化的可选字段；为派生键预留 3 个 facts 名额；
  所有基础/派生字符串截断到 200；effect 使用结构化 JSON 相等；仅在本次
  确实是回退时报告（此前会在已有 2 次回退后对任意变化重复报告）；移除
  两处不可达的防御分支。
- 已知行为：standing-order 执行不会打断 Agent 工具序列，因为检测器只
  统计 `agent_tool`；记录在决策 2。
- 追加有界性修正：repeated 达到 6 步后不再追加；thrash 每个 Run 只保留
  最近 4 步与最多 16 个配对；空 `inputSignature` 被拒绝；补充 cancelled
  负向用例与配对上限用例。
- 验证：23/23 通过；覆盖率 100/100/100；全量 585/585 连续 5 次。
  全量运行曾两次出现 1 个失败，定位为 F3 既有的 `driver.test.ts` 固定
  50ms 等待（并行负载下偶发）；改为有界轮询后连续 5 次通过，单独修复提交。
- 最终两轴复审：Spec PASS；Standards PASS（非阻塞项已采纳：有界数组、
  cancelled 负向、空签名校验）。

### 批次 1（F3a-T1）记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/learning-signals.ts`：
  - §3.1 类型：`LearningSignalKind`、`LearningSignal`、`LearningOpportunity`、
    `EvidenceRef`、`LearningDetector`、`LearningDetectorRegistration`；
  - Hub：按键去重合并、20 分钟冷却、`recurring_failure` 10→20→40→80→120
    分钟退避、非 severe 180 s 或 4 条批处理、每小时 12 个机会配额、
    severe 2 分钟同 key 冷却、在线时间窗口、状态型检测器按 Session 实例化、
    快照持久化与重启恢复、离线抑制、年轻技能投递闸门；
  - 内存与文件两种 `LearningOpportunityStore`；文件路径
    `sessions/<key>/learning-opportunities.json`，复用 `json-store` 的原子写；
  - Agent 状态操作：`list/get/snooze/dismiss/markAddressed/flag`。
- `packages/composition/package.json` 增加
  `@ludens/composition/learning-signals` 子路径；`src/index.ts` 导出。
- 新增 `test/learning-signals.test.ts`（49 个用例）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck -w @ludens/composition` | 通过 |
| `node --test test/learning-signals.test.ts` | 49/49 通过 |
| composition 全量 `npm test` | 562/562 通过 |
| 覆盖率（`learning-signals.ts`） | line 99.88% / branch 97.32% / funcs 100% |
| 未覆盖行 | `630-631`：文件存储把 `parseSnapshot` 的非 `LearningHubError` 异常原样抛出；JSON 数据无法产生该分支，属防御分支 |

**评审（第一轮，修复前）**

- `code-review`（Standards + Spec 双轴并行）。
- Standards FAIL：退避少一档（10→10→20…）；进度文档过期；覆盖率例外未记录；
  `observe/tick` 非原子；另指出重复代码、`state/onlineAt/wallAt` 数据团、
  单文件职责过多、`ingestSignal` 中继、`oldest` 命名等判断性气味。
- Spec FAIL：缺少年轻技能保护；离线仍产生信号；缺少可判别的退避测试；
  facts 合并无上限（可写出无法重新加载的快照）；检测器状态未落盘；
  检测器实例跨 Session 共享；escalated 绕过配额；快照解析忽略配置限额。
- 修复：退避索引改为 `deliveryCount`；补充 +20 分钟判别断言；检测器改为
  按 Session 工厂；状态型检测器在无 signal 时也持久化；离线直接返回；
  facts 合并按 `factKeysMax` 取最新键；`flag` note 受
  `factStringMaxChars` 约束；escalation 计入配额；解析使用配置限额；
  检测器输出先校验后合并；load 失败不再永久污染 Session；`setOnline`
  单调不后退；快照解析与文件存储改为宽松结构校验 + Hub 配置复核；
  移除重复的 no-op spread、`ingestSignal` 与 `oldest` 命名；新增
  对应负向用例。
- 未采纳的判断性建议：把 1400 行拆成多个模块（`learning-signals` 是任务
  文档指定的模块边界；T2/T3 的检测器会进入独立文件，届时再按职责拆分，
  本批不扩大范围）；`addUniqueRefs`/`addUniqueSkills` 已合并为泛型；
  `invalid` 保留为抛错别名。

**剩余非阻塞项**

- `learning-signals.ts` 文件较大，T2/T3 落地检测器后再评估拆分。
- 文件存储的防御性 rethrow 无法通过 JSON 数据到达，已记录为例外。

**第二轮评审**

- Spec：PASS。确认退避、年轻技能保护、离线抑制、按 Session 检测器、facts
  上限、配额与配置限额均已实现；指出完整 40/80/120 退避未测、
  `skill_underperforming` 分支未测、离线时 drain 仍可能投递。
- 已修复：补充完整 10/20/40/80/120 退避测试（含第 4–6 次投递保持
  deliberate）；补充 `skill_underperforming` 年轻/成熟分支测试；给
  `drainPassive`/`drainWakeups` 增加离线守卫并测试。
- Standards：FAIL。发现公共 `at` 与限额未做整数校验（小数可写出无法重载的
  快照）；`restore` 异常未包装；drain 离线守卫（已在收到报告前补上）；
  机会表无上限；并指出 `observe`/`tick` 重复、`readyDeliveryCount` 命名、
  快照 `lastWallAt` 未使用。
- 已修复：所有公共 `at` 与限额改为安全整数校验并测试；机会表增加
  `maxOpportunities` 淘汰；`restore` 失败统一报 `corrupt`；`observe`/
  `tick` 共用 `runDetectors`；`pruneDeliveries` 重命名；移除
  `snapshot.lastWallAt`；补充对应测试。
- 最终复审：Standards PASS（无阻塞项）；Spec PASS（无阻塞项）。采纳
  Spec 的非阻塞建议：severe 升级缩短冷却。采纳 Standards 的非阻塞建议：
  每次 drain 限制 batchMax 条、墙钟限制 Date 范围、守卫先整体评估、
  加载时淘汰、投递时清理 snooze。
- 剩余非阻塞项：`factKeysMax` 降低后旧快照可能被判 corrupt；检测器状态在
  校验失败前可能推进；`observedAt` 不参与机会时间；文件存储防御性 rethrow
  无法通过公开 seam 到达；`addUniqueRefs` 仍用 `JSON.stringify` 做身份比较
  （校验后的 ref 键序固定，当前安全）。

**提交后修复（批次 2 复审期间发现）**

- Spec 复审发现 `does not mark earlier candidates when a later guard rejects`
  用例有顺序依赖：`batchMax: 1` 时 `collect` 只取 opportunityId 最小的一条，
  随机 id 可能让非法 usage 的候选根本不进入 `deliver`，导致偶发通过。
- 修复：该用例改用 `batchMax: 2` 与确定性 `generateId`，保证 good/bad
  同批且 good 先评估；`tick` 改用 `wallAtOr()` 校验注入时钟。
- 验证：`learning-signals.test.ts` 连续 20 次 49/49 通过；全量
  `npm test -w @ludens/composition` 连续 2 次 580/580 通过；覆盖率
  99.88/97.32/100，未覆盖行 `630-631`（防御性 rethrow）。

**状态**：已完成；最终两轴复审 PASS；提交主题
`feat(composition): add learning signal hub`；提交后测试修复另行提交。

### 代码设计评估（`codebase-design`，批次 1）

- **深度**：接口约 18 个方法，但隐藏了去重、冷却、退避、批处理、配额、
  在线时间、按 Session 检测器实例、快照持久化与淘汰。调用方只需
  `observe/tick/setOnline/drain*` 和 Agent 状态动作，属于深模块。
- **真实 seam**：
  - `LearningOpportunityStore { load, save }` 有两个适配器（内存、文件），
    是真实 seam，不是假设 seam；
  - `LearningDetector` 工厂（T2/T3 会提供多个检测器）是真实 seam；
  - `clock` 与 `skillUsage` 是注入依赖，避免 Hub 依赖 Registry 或真实时钟。
- **依赖方向**：只依赖 `@ludens/capabilities/contracts` 的 `SkillRef` 类型、
  `json-store`、`path-segments`；不依赖 Registry 写操作、Runtime、适配器
  实现或策略模块。适配器只提供 data-only 声明（T5）。
- **测试面**：测试通过 Hub 的公开接口与注入的 store/clock 进行，不触达
  私有实现；文件存储与内存存储共用同一接口。
- **非阻塞改进**：`learning-signals.ts` 同时包含类型、Hub、两个 store 与
  快照解析。T2/T3 的检测器会进入独立文件；届时可把 store 适配器拆到
  `learning-signal-store.ts`，接口不变。本批不拆，避免在批次 1 扩大改动面。
- **未采纳**：把 Agent 状态动作合并为单一 `applyAction` 联合参数——当前
  分方法是类型安全且更易读；接口方法数量可由 T4 的工具层封装，不需要
  在 Hub 内再压平。


---

## 10. 阶段完成汇总（F3a）

### 提交记录

| 批次 | 提交 | 主题 |
|---|---|---|
| 1 | `c454cfd` | `feat(composition): add learning signal hub` |
| 1 修复 | `1fc7264` | `fix(composition): validate learning hub tick clock` |
| 2 | `26c207a` | `feat(composition): detect learning signals from facts` |
| 2 修复 | `8a58857` | `test(composition): wait for the driver error fact` |
| 3 | `795ef13` | `feat(composition): observe skill lifecycle facts` |
| 3 修复 | `32e3db2` | `fix(composition): complete skill lifecycle observations` |
| 4 | `7bde421` | `feat(composition): deliver learning opportunities` |
| 5 | `30e7e7d` | `feat(gridworld): declare setback and cover learning loop` |

### 验收结果

1. **Hub**：去重/冷却/退避/批处理/配额/在线时间/持久化/按 Session 检测器
   实例/年轻技能闸门/淘汰/原子校验均已实现；覆盖率 99.86/96.47/100
   （未覆盖行 630-631 为文件存储防御性 rethrow）。
2. **通用检测器**：重复成功序列、复发失败、效果回退、技能 thrash、setback
   痛感计；覆盖证据/World 变化/取消/无效参数/错误码分离；覆盖率
   100/100/100。
3. **Registry/L4**：只读 Registry 端口；统一 `skill.lifecycle` 观察
   （Registry lifecycle + validation/trial 证据 + L4 终态映射）；untried /
   underperforming / catalog 检测器；原子投影与回滚；覆盖率
   100/96.89/100（usage 观察因读 API 不可枚举而记录为合同缺口）。
4. **投递与工具**：`learning__opportunities` / `learning__flag`；
   被动 tail ≤3 + 其余计数；severe/escalated 经组合层事件源进入 P5；
   dismiss 冷却；`learning-tools` 覆盖率 100/99.05/100。
5. **适配器声明与端到端**：字段级 `learningSignals`；Loader 校验事件类型、
   字段存在与类型、重复声明、notable 幅度；gridworld 陷阱 severe setback；
   e2e 陷阱 → deliberate 观察消息 → `skill__manage derive` → 候选创建；
   Loader 覆盖率 99.31/95.22/97.67。
6. **T6 安全隔离**：按任务文档要求需单独确认，**未执行**。
7. **F6-E5 真实模型指标**：机会数、采纳率、候选/发布数、改写比，留待 F6。

### 最终验证

| 检查 | 结果 |
|---|---|
| 根 `npm run typecheck` | 通过 |
| composition 全量 `npm test` | 631/631 通过（连续 3 次） |
| gridworld `npm test` | 26/26 通过 |
| 学习 Hub / 检测器 / 生命周期 / 工具 / Loader 覆盖率 | 见上；除已记录的防御/合同缺口外均达目标 |

### 剩余限制与后续

- `usage` 生命周期观察：Registry 无枚举读 API，需读 API 扩展。
- `skill_underperforming` 的 Registry trial 与 L4 execution 双通道可能对
  同一执行双计；T4 接线需避免或记录。
- 年轻技能保护在未注入 `skillUsage` 时 inert。
- `LearningSignalDeclaration` 新形状尚未写入 ADR 0029（避免改动其他终端
  未提交文件；以本 tracker 为准）。
- 事件字段 `required` 不作为安装条件；可选幅度字段运行时可能缺失。
- T6 安全隔离、F6-E5 真实模型验收指标未执行。

# P5 Event Manager 任务文档

| 项目 | 内容 |
|---|---|
| 批次 | P5 — Event Manager 与 Game Adapter Event Contract |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p5-event-manager-final-implementation-zh.md` |
| 前序批次 | P0 Protocol / P1 Session / P2 Agent Loop / P3 Context / P4 Reasoning |
| 状态 | Completed |
| 最后更新 | 2026-11-15 |
| 当前批次 | P5-T7 |

## 1. 问题与目标

真实游戏变化需要一个领域无关的入口进入同一个 Mind Session，同时避免：

- Adapter 越权选择目标、方法或强制唤醒；
- 每个 Tick / 视野刷新都形成一次 LLM 调用；
- 推断被写成事实，raw payload 进入 Prompt / Observation；
- 高优先级事件失去证据、限流、队列和中断授权约束；
- 事件丢失、重复 Observation、重复唤醒。

P5 只提供事件契约、标准化、队列、去重与合并、策略决策、Observation
生成和唤醒请求。不调用 LLM、不执行游戏动作、不选择目标、不创建
Session / Run。

## 2. 批次与范围

| 批次 | 内容 | 状态 |
|---|---|---|
| P5-T0 | P0–P4 接口核对与接入边界确认 | Completed |
| P5-T1 | Types / Validation / GameSignal Contract | Completed |
| P5-T2 | InMemory EventQueue | Completed |
| P5-T3 | ContextRequirements Mapper / EventPolicy | Completed |
| P5-T4 | ObservationBuilder / P1 Append | Completed |
| P5-T5 | EventManager | Completed |
| P5-T6 | WakeupPort / InterruptPort / 组合接线 | Completed |
| P5-T7 | Fake Adapter / 生命周期 / 测试 / Review / Commit | Completed |

每批独立 review、测试和 commit。不提前实现后续批次，不顺带重构 P0–P4。

## 3. P5-T0 接口核对结果

### 3.1 P1 Session Manager

| 契约 | 真实实现 | 结论 |
|---|---|---|
| `MindTrigger` | `session/types.ts`：`user_input` / `game_event` / `execution_completed` / `execution_failed` / `scheduled` | `game_event { event, payload }` 可直接承载 P5 Trigger |
| Trigger 校验 | `validateMindTrigger`：payload 必须是 JSON 值，无深度 / 字节上限 | P5 ingress 自行限制 payload，不改 P1 |
| `MindMessage` metadata | `sessionId` / `source` / `contextRefs` / `synthetic` / `kind: "runtime_notice"` | Observation 可复用，不新增 MessageKind |
| `appendMessages` | `(sessionId, MindMessage[]) => TranscriptAppendResult`，批量按顺序追加 | P5 一次批量追加 Observation |
| `createTurn` | `(sessionId, MindTrigger) => MindTurn`，Session 必须 active | 由 WakeupPort / 组合层调用，P5 不调用 |
| `updateTurnStatus` | `(sessionId, turnId, status, failure?)`；queued → running → terminal | SessionWakeupPort 启动失败时标记 failed |
| `get` | `(sessionId) => MindSession \| null` | publish / process 用于存在性与状态校验 |
| Session 状态 | `active` / `suspended` / `closed`；`createTurn` 要求 active | P5 publish / process 要求 active |
| `createRun` | 已存在，并要求无 active Run | Run 创建属于组合层，P5 不调用 |

### 3.2 P2 Agent Loop

- `AgentLoop.run(input, signal)`，`input` 需要 `sessionId / turnId / runId /
  reasoningMode / budget`。
- 没有公开的 Run 中断入口；当前只有调用方持有的 `AbortSignal`。
- 结论：P5 只定义 `RunInterruptPort`，不实现、不修改 P2；真实中断实现留 P6。
  组合层可用自有 Run 控制器实现该 Port。

### 3.3 P3 Context Engine

- `ContextRetrievalPlan { sources, query?, limit?, requiredSources? }`。
- `CONTEXT_RETRIEVAL_SOURCES`：`memory` / `knowledge` / `worldState` /
  `cognitive` / `capability` / `transcript`。
- `ContextSignal` 已存在，但 P5 的入口是 Observation → Transcript；P5 不写
  Active Context，不调用 `buildRequest`。
- 映射：`worldState→worldState`、`memory→memory`、`knowledge→knowledge`、
  `cognitive→cognitive`、`capabilities→capability`、`transcript→transcript`；
  默认不设置 `requiredSources`。

### 3.4 P4 Reasoning Mode Manager

- `evaluate(ModeEvaluationInput)`：支持 `trigger`、`suggestedMode`、
  `suggestionSource: "event"`，不写 Session。
- `switchMode` 是唯一写入口；`peekPendingRequest` 不删除，
  `acknowledgePendingRequest` 只删除匹配 ID。
- 结论：P5 只输出 `suggestedMode`；Pending 与 Event Suggestion 的独立处理由
  组合层负责。

### 3.5 应用组合层

- 本仓库只有 `packages/core`，没有应用 / 服务 / 组合层目录。
- 没有真实 `WakeupPort` 或 Run 启动入口。
- `createContextAgentRequestBuilder` 存在且按 Run 解析配置，但当前无生产调用者
  （P4 finalization 已记录）。
- 结论：P5 提供 `WakeupPort` seam 和参考 `SessionWakeupPort`；真实 P4→P1→P2/P3
  接线由未来组合层实现，P5 的集成测试只作为组合层替身，不冒充生产运行证据。

### 3.6 核对结论

- 不需要修改 P0–P4 代码；只增加 `events` 模块、包导出与根导出。
- Observation 可由 P1 合法追加。
- WakeupPort seam 明确。
- P5 不依赖 Agent Loop / Provider / P4 Manager 的实现。

## 4. 实施进度

### P5-T0 — Completed

- 完成上述接口核对，无阻塞项。
- 未新增生产组合层，未修改 P0–P4。

### P5-T1 — Completed

范围：`types.ts`、`errors.ts`、`validation.ts`、`normalize.ts`、`index.ts`、
包导出、`test/events/adapter-contract.test.ts`。

实际修改：

- `types.ts`：EventUrgency / EventHandling / EventEvidence /
  ContextRequirements / GameSignal / MindEvent / MindEventContext /
  EventDecision / PublishResult / EventProcessResult / WakeupResult；Adapter
  Source / Normalizer 契约。`GameSignal.summary` 明确“不得包含攻略、行动
  指令或未验证推断”是 Adapter 契约义务，Core 不做语义过滤。
- `errors.ts`：EventError 与 7 个错误码、`isEventError`、
  `invalidEventInput`。
- `validation.ts`：GameSignal / MindEvent / ContextRequirements / Evidence /
  EventDecision 边界校验；summary、coalesceKey、需求数组、payload 的深度 /
  节点数 / 序列化字节上限；requirements 去重；事件 ID 去重；
  `deferred ⇒ !wakeup` 不变量。
- `normalize.ts`：`normalizeGameSignal(unknown)` 在 ingress 边界只校验与映射，
  不解析游戏语义、不设置 `firstSeenAt`、不判断时间戳可靠性。
- `index.ts`、`package.json`、根 `src/index.ts`：新增 `@ludens/core/events`
  公共子路径；`AGENTS.md` 的公共子路径清单同步更新。
- 测试：`test/events/adapter-contract.test.ts`，表驱动覆盖非法字段、枚举、
  时间、证据、需求、payload 边界、决策不变量与错误类型。

实现说明 / 与设计基线的差异：

- 设计基线 §3.2 的 `options.now` 没有定义语义。实现未保留该参数：按
  §2.4 时间戳只需非负整数，按 §16 不应把时间异常当作丢弃条件；保留一个
  未使用的 clock 参数会违反 AGENTS.md §5 / §8。Queue 负责 `firstSeenAt`。
- `validateEventDecision` 与 `coalescedEventIds` / `coalesceCount` 校验随
  T1 类型一起交付，因为 `validation.ts` 按 §1.1 拥有 Decision 校验，且
  MindEvent 在 T1 已包含这些字段。跨字段一致性（`coalesceCount` 与实际
  历史 ID 数）属于 Queue，T2 负责。
- id / source / category / type 的长度上限是 ingress 安全限制，不是设计
  基线明确要求的字段；上限宽松，防止无界输入进入内存队列。
- `normalizeGameSignal` 重建并规范化可选字段（requirements 去重、空数组
  省略），优先满足 §2.4 的校验要求；不声称逐字保留原始对象。

测试与检查：

- `npm run typecheck`：通过。
- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  61 项通过；events 模块行 / 函数覆盖 100%，`validation.ts` 分支覆盖
  95.04%，其余新文件 100%。未覆盖分支为 payload 序列化结果的防御性
  `undefined` 检查。
- `npm test`（全仓）：506 项通过。

Review：

- 轮次 1：Standards 轴 2 项硬性 + 判断项；Spec 轴 1 项越权时间策略 +
  契约义务未文档化等。
- 已修复：公开子路径文档、一次性 helper、重复去重逻辑、错误 details
  字段、`normalizeGameSignal` 边界类型、未来时间戳拒绝（移除）。
- 已记录不修改：设计基线固定的 PublishResult 字段名；
  `GameEventSource` / `GameEventNormalizer`（§2.5 要求，T7 提供 Fake
  实现）；`accepted` / `duplicate` 布尔组合（基线契约）；summary /
  reason 的语义内容规则（Adapter 义务，无法确定性校验）。
- 轮次 2：Standards PASS（无阻塞项），Spec PASS。剩余判断项只有可选字段
  spread 的重复写法（纯样式）与设计基线规定的契约类型当前无生产者（属于
  后续批次），不作为阻塞项。
- 最终结果：PASS，可提交。

### P5-T2 — Completed

范围：`queue.ts` 与 `test/events/queue.test.ts`。

实际修改：

- `EventQueue`：`enqueue` / `peekBatch` / `remove` / `drain` / `size`。
- 按 `sessionId` 分区，默认每 Session 最多 256 条；容量必须为正整数。
- 入队顺序：校验 → 同 ID 去重 → `sessionId + source + coalesceKey +
  category + type` 完全匹配时合并 → 追加 → 有界丢弃。
- 合并：新事件成为代表（id / createdAt / summary / handlingHint）；
  `firstSeenAt` 取最早；urgency 取最高；requirements 并集去重；
  `coalescedEventIds` 保留旧代表 ID 与历史 ID；`coalesceCount` 累计；
  `coalescedWith` 返回被吸收的旧代表 ID。
- 证据合并：来源跟随代表事件（新事件），因此不会把代表摘要标成它没有的
  来源；来源冲突时 confidence 置为未知（表示混合 / 不确定）；来源相同且
  两侧都有 confidence 时取最小值；observedAt 取最晚值。合并从不提升证据
  等级。
- 排序：urgency 降序 → `firstSeenAt ?? createdAt` 升序 → ID 字典序。
- 有界丢弃：最低 urgency、最旧、ID 最小的候选；新事件 urgency 更高才
  替换，否则拒绝新事件；`dropped` 显式返回 ID。critical 之间不互相挤占。
- 重复检测覆盖代表 ID 与所有历史 ID；重放已被吸收的事件返回 duplicate，
  不增加 `coalesceCount`。
- 入队时校验合并账本：代表 ID 不得出现在历史中，
  `coalesceCount === coalescedEventIds.length + 1`；不一致直接拒绝。
  历史 ID 不得与队列中已有事件（代表或历史）重叠，避免合并时去重但计数
  累加导致账本失真。
- 读写隔离：入队校验产生规范对象，payload 使用 `structuredClone` 快照；
  peek / drain 返回完整副本（含 payload、evidence、requirements、历史
  ID），外部修改不会破坏队列状态。
- Queue 负责 `firstSeenAt`：首次入队时始终使用注入 clock（默认
  `Date.now`），忽略调用方提供的值；合并时取最早入队时间。

实现说明：

- 设计基线 §4.2 的 “coalescedWith 表示新事件并入已有代表事件” 与
  §3.1/§5.3 “合并代表事件保留新事件 ID” 存在措辞冲突。实现遵循
  §3.1/§5.3：新事件为结果代表，`coalescedWith` 返回被吸收的旧代表 ID，
  `eventId` 为新代表 ID。
- 契约没有 “mixed” 证据来源。设计基线 §5.3 要求“优先保留直接证据，
  冲突时标记混合 / 不确定”。实现选择“来源跟随代表事件 + 冲突时
  confidence 未知”：代表摘要只能携带它自己的来源，避免把推断摘要标成
  直接事实；若代表本身是直接观察则保留直接来源。该取舍已在 `queue.ts`
  JSDoc 与任务文档说明。
- 队列只做确定性规则，不做语义 / embedding 去重、不写 Session、不生成
  Observation。

测试与检查：

- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  86 项通过；`queue.ts` 行 / 分支 / 函数覆盖均为 100%。
- `npm run typecheck`：通过。
- 全仓测试：提交前重跑。

Review：

- 轮次 1：Standards 2 项实质（历史 ID 重复检测、合并账本未校验）+ 隔离
  与命名问题；Spec 2 项实质（证据冲突语义、吸收 ID 重复）+ 测试覆盖。
- 已修复：重复检测覆盖历史 ID；入队校验合并账本；payload 深拷贝；
  `firstSeenAt` 始终由 Queue 写入；`coalescedWith` JSDoc；排序候选命名；
  需求字段常量复用；补充 ID tie-break 替换、重复重放、账本拒绝和嵌套
  隔离测试。
- 轮次 2：Standards 与 Spec 均确认轮次 1 修复，但共同发现历史 ID 与
  已有队列组重叠时 `coalesceCount` 会失真；另有覆盖缺口和排序逻辑重复。
- 已修复：拒绝与队列事件重叠的历史 ID；抽取 `compareForDrop` 复用排序
  规则；补充 critical 不被普通事件挤掉、跨 Session 不合并、同来源
  confidence 取最小、历史观测时间保留、未知 Session peek 等测试；移除
  不可达的空 requirements 分支。
- 已记录不修改：clock 选项（§13 T2.7 要求固定时钟）；
  “优先保留直接证据”按代表来源解释（见上）。
- 轮次 3：Standards 与 Spec 均确认轮次 2 修复；Standards 新发现未使用的
  `EVIDENCE_RANK` 与文档状态表过期。
- 已修复：删除 `EVIDENCE_RANK`；状态表与“当前批次”更新为 T2。
- 轮次 4：Standards 确认代码无新问题，仅指出本审核记录未更新；
  Spec PASS。本段即对该文档项的修正。
- 最终结果：PASS，无剩余实质问题，可提交。

### P5-T3 — Completed

范围：`context-requirements.ts`、`policy.ts`、`test/events/policy.test.ts`；
`validation.ts` 增加 `MindEventContext` 校验；Queue 复用共享的
requirements 合并逻辑。

实际修改：

- `toContextRetrievalPlan(requirements, { query?, limit? })`：
  `worldState→worldState`、`memory→memory`、`knowledge→knowledge`、
  `cognitive→cognitive`、`capabilities→capability`、`transcript→transcript`；
  空需求返回 `undefined`；不设置 `requiredSources`；query 限制为
  1–512 字符，limit 必须为正整数。
- `cloneContextRequirements` / `mergeContextRequirements` 提取为共享
  函数，Queue 与 Policy 共用，避免重复合并逻辑。
- `createDefaultEventPolicy(options)`：
  - 空批次 → passive / 不唤醒；
  - 纯 inference 批次 → passive / 不唤醒 / 不生成 Observation；
  - Session 非 active → passive + deferred；
  - 处理级别：Adapter hint 优先；无 hint 时 low/normal → passive、
    high → fast、critical 且有非 inference 证据 → deliberate、
    critical 无事实证据 → fast；
  - active Run：只有显式 `interrupt` hint 且 urgency 达到
    `interruptUrgency`（默认 critical）才请求中断；其他事件（包括单纯
    critical）一律 deferred，critical 不自动获得中断权限；
  - 无 active Run 的 interrupt hint 降级为 deliberate 唤醒建议；
  - rate limit：非 critical 唤醒 deferred；critical 可绕过普通唤醒
    限流，但不绕过 Session 状态、active Run 中断授权和预算约束；
  - budgetPressure：所有唤醒默认 deferred（包括 critical 与已授权
    interrupt），只有显式启用 `allowFastWakeupUnderBudgetPressure` 且
    候选为 fast_wakeup 时例外；deliberate 不会被降级成 fast；
  - 每个事件先计算自身有效处理级别（hint 优先，否则按该事件 urgency /
    证据回退），批次取最高级别；低优先级事件的 passive hint 不能压制
    同批次 critical 事实事件；
  - `suggestedMode` 仅 fast_wakeup → fast、deliberate_wakeup /
    interrupt → deliberate；passive 不提供建议；
  - 决策只包含前 `maxEventsPerDecision` 个参与事件（默认 32，允许
    1–256）；EventManager 必须按 Queue 排序结果传入；
  - 事件 `sessionId` 必须与 `MindEventContext.sessionId` 一致，否则拒绝；
  - 所有 passive / deferred / wake / interrupt 结果由同一决策构造器生成，
    避免字段漂移。
- `validateMindEventContext` 校验 Session 状态、时间、active Run 状态、
  currentMode、rate-limit 计数、budgetPressure 与各可选 ID。
- Policy 不读写 Queue / Session，不创建 Turn / Run，不调用 P3/P4 / LLM，
  不执行 Adapter Tool。

实现说明：

- “有效证据”定义为 `evidence.source !== "inference"`；无证据不等于
  推断，但 low/normal 无 hint 时仍为 passive。
- hint 被视为 Adapter 建议：passive hint 不会因 critical urgency 被
  自动升级；interrupt hint 仍受 active Run 与阈值约束。
- 参与事件按调用方给定顺序截断；EventManager 必须传入 Queue 的稳定
  排序结果。该依赖在 T5 实现中保证。
- `lastWakeupAt` 仅作为上下文事实传入；Policy 不自行计算时间窗口。
- interrupt 授权只要求显式 `interrupt` hint、urgency 达到阈值、存在
  active Run；不额外要求同一批次必须含非推断证据。混合批次中推断事件
  的 hint / urgency 也可能触发中断，但受 active Run、阈值与 Port 约束，
  且 reason 可审计。若后续需要更严格的证据门禁，应由 Runtime Policy 或
  P6 增加，不在 P5 第一版扩大限制。
- `context-requirements.ts` 的 clone / merge 仅供内部模块使用；公共
  barrel 只导出 `toContextRetrievalPlan`、`MAX_CONTEXT_QUERY_LENGTH` 与
  选项类型。

测试与检查：

- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  137 项通过；`context-requirements.ts` 与 `policy.ts` 行/分支/函数均为
  100%，`validation.ts` 行 100%、分支 99.41%。
- `npm run typecheck`：通过。
- 全仓测试：提交前重跑。

Review：

- 轮次 1：Standards PASS（非阻塞建议）；Spec 2 项实质（critical 绕过
  预算、低优先级 hint 压制 critical 事实事件）+ 1 项边界（participant
  cap）。
- 已修复：预算压力现在约束所有唤醒（包括 critical / interrupt），只保留
  显式 fast 例外；改为逐事件有效处理级别取最高；`maxEventsPerDecision`
  限制为 1–256；拒绝跨 Session 事件；统一决策构造器；缩小公共导出面。
- 已记录不修改：interrupt 不额外要求证据（见上）；`evaluate` 保持
  Promise 返回以匹配 §6.1 契约；P1 状态字面量仍需本地镜像（P1 未导出
  运行时数组）。
- 轮次 2：Standards PASS（仅剩一个导入样式项），Spec PASS；无实质
  发现。
- 轮次 3：合并 `policy.ts` 的重复类型导入后，Standards 复核 PASS。
- 最终结果：PASS，无剩余实质问题，可提交。

### P5-T4 — Completed

范围：`observation.ts` 与 `test/events/observation.test.ts`。

实际修改：

- `createObservationBuilder()` 只为 `decision.eventIds` 生成消息，按该
  顺序稳定输出。
- passive / deferred / `wakeup=false` 决策返回空数组；未参与决策的事件
  即使存在于批次中也不生成 Observation。
- 消息复用 P1 `runtime_notice`：
  `role: "user"`、`metadata: { sessionId, source: "event",
  synthetic: true, kind: "runtime_notice", contextRefs }`；
  `contextRefs` 包含代表 Event ID 与去重后的 `coalescedEventIds`。
- 内容固定为 `[Event observation]` 加 source / game / category / type /
  urgency / event_time / summary / evidence；`createdAt` 是写入时间，
  事件发生时间单列。
- 证据标签：`direct_observation` / `game_event` 原样；`inference` 标为
  `[inference]`；缺失标为 `unspecified`。不写置信度，避免伪造验证。
- 从不读取 payload；测试用 sentinel 证明 payload 不进入内容。
- `now` 必须是非负整数，sessionId 非空；决策引用的事件必须存在且属于
  同一 Session，否则 `invalid_input`。
- 集成测试使用真实 P1 `SessionManager` 一次批量 `appendMessages`，验证
  顺序、metadata、Transcript 可读，并确认 Active Context 未被写入
  （version 0 / items 0）。

实现说明：

- append 失败时保留事件的消费语义属于 EventManager 处理事务（T5）；
  T4 只提供合法的 `MindMessage[]` 并验证 P1 可追加。
- Builder 不调用 P3、不写 Active Context、不唤醒、不创建 Turn / Run。

测试与检查：

- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  157 项通过；`observation.ts` 行/分支/函数均为 100%。
- `npm run typecheck`：通过。
- 全仓测试：提交前重跑。

Review：

- 轮次 1：Standards 3 项测试/证据结构问题（passive+wakeup 分支未被
  行为测试覆盖、非法输入未表驱动标注、Adapter 文本可通过换行伪造
  provenance 行）；Spec PASS（contextRefs 去重是记录在案的无损偏离）。
- 已修复：增加 passive+wakeup 与 deferred+wakeup 行为测试；非法输入改为
  带标签的表驱动；所有 Adapter 文本字段写入前折叠换行，防止伪造
  `evidence:` / `source:` 行；contextRefs 去重 JSDoc。
- 轮次 2：Standards 指出文档计数过期、Unicode 行分隔符未折叠、缺失/
  跨 Session 拒绝测试未分标签；Spec PASS。
- 已修复：`singleLine` 覆盖 U+0085 / U+2028 / U+2029；两类拒绝测试拆分
  为带标签行；本记录更新为实际测试数 157。
- 轮次 3：Standards 指出文档仍残留 155，且 CR 折叠没有行为测试；
  Spec PASS。
- 已修复：计数改为 157；provenance 测试同时覆盖 CR 与 LF；字符折叠
  改为纯 ASCII 的码点集合实现。
- 轮次 4：Standards PASS；157 项事件测试、602 项全仓测试通过，
  `observation.ts` 100% 行/分支/函数。
- 最终结果：PASS，可提交。

### P5-T5 — Completed

范围：`event-manager.ts`、`wakeup.ts`（Port 类型与请求构造）、
`test/events/event-manager.test.ts`。

实际修改：

- `createEventManager(options)`：
  - `publish` 轻量校验事件信封，要求 Session 存在且 active，然后只入队；
  - `publishSignal` 先标准化再入队；
  - `evaluate` 只委托 Policy；
  - `consume` 是显式破坏性 drain；
  - `wakeup` 构造受限 `WakeupRequest`（Trigger、requirements、P3 Plan、
    AbortSignal）并调用 `WakeupPort`；Port 抛错转为
    `started=false + reason`；
  - `process` 在 per-Session 串行锁内完成 peek → effective context →
    policy → defer / consume / interrupt → Observation append →
    remove → wakeup；
  - `clearRateLimitState` 清除 Session 限流状态；
  - `dispose` 标记关闭并清空限流状态；不 drain 队列，剩余事件由调用方
    显式 `consume` 清理。
- 限流：默认 60 秒 4 次成功唤醒；EventManager 内部时间戳是权威来源，
  覆盖外部传入的 rate 字段；成功唤醒才计数；critical 是否绕过由 Policy
  决定；`clearRateLimitState` 后可重新唤醒。
- 取消语义：
  - Observation 写入前取消 → 抛 `cancelled`，事件保留；
  - interrupt 成功后取消 → 抛 `cancelled`，事件保留，无 Observation；
  - Observation 写入后取消 → 事件已消费，Observation 保留，抛
    `cancelled` 且 `details.consumed = true`，不调用 WakeupPort。
- 失败语义：
  - interrupt port 缺失或 activeRunId 缺失 → deferred，事件保留；
  - interrupt 抛错 → `interrupt_failed`，事件保留，无 Observation；
  - append 抛错 → `observation_failed`，事件保留，不唤醒；
  - wakeup 抛错 → Observation 已持久化、事件已消费，返回
    `started=false`。
- `wakeup.ts` 定义 `WakeupPort` / `RunInterruptPort` / `WakeupRequest`，
  并提供 `buildGameEventTrigger`、`buildEventContextQuery`、
  `buildWakeupRequest`。Trigger payload 只含 eventIds / summary /
  urgency，不含 raw payload。
- `createEventManager` 默认把自身 clock 传给内存队列，保证
  `firstSeenAt` 与写入时间使用同一时钟。
- 自定义 Policy 的非法决策（wake 但无 eventIds、引用批次外事件）会被
  拒绝，队列状态不变。

实现说明：

- 参考 `SessionWakeupPort` 与组合层接线属于 T6；本批只定义 Port 和
  请求构造，不创建 Turn / Run。
- `dispose` 不负责 Source 订阅/监听器释放；Fake Source 生命周期在 T7
  验证。
- 队列仍为内存实现；跨进程 exactly-once 不在 P5 第一版承诺内。

测试与检查：

- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  190 项通过；`event-manager.ts` 与 `wakeup.ts` 行/分支/函数均为 100%。
- `npm run typecheck`：通过。
- 全仓测试：635 项通过。

Review：

- 轮次 1：Standards 2 项阻塞（publish/consume 未串行化导致 coalesce 竞态；
  矛盾决策被静默接受）+ 校验/文档项；Spec 2 项部分（§12 可观测性记录、
  public wakeup/consume 未检查 Session 状态）与非阻塞项（dispose 静默
  drain、class-based port 被误拒）。
- 已修复：
  - `publish` / `consume` / `wakeup` / `clearRateLimitState` 全部进入
    per-Session 锁；`process` 持锁完成 peek → append → remove →
    wakeup。WakeupPort 不得在持锁期间同步向同一 Session 发布事件，
    已在内部 wakeup JSDoc 注明。
  - `validateEventDecision` 拒绝：wake 但无 eventIds、passive + wake、
    interrupt 但没有非 deferred 的 wake。
  - `dispose` 不再静默 drain 队列；事件保留，由调用方显式 `consume`。
  - 工厂改为结构化检查（允许 class-based port），并校验 clock / queue /
    policy / observationBuilder / wakeupRateLimit 形状；`process` 在读取
    `context.sessionId` 前校验对象。
  - public `wakeup` 要求 Session 存在且 active；决策引用的每个事件都
    必须出现在请求中且属于同一 Session。
  - 补充 publish 与 process 并发、限流窗口过期、外部 rate 字段被内部
    状态覆盖、Observation 使用 manager clock、public wakeup 拒绝
    inactive Session 等测试。
- 已记录不修改 / 限制：
  - §12 的队列等待时间、事件到唤醒延迟和失败原因目前只通过
    PublishResult / ProcessResult / EventError / WakeupResult 暴露，
    没有独立 tracing sink；EventManagerOptions 未定义 sink，结构化
    可观测性接入留后续 observability 批次，不在 P5 新增未要求的 API。
  - `WakeupRequest.events` 保留诊断 payload 供组合层关联；Port 不得把
    payload 写入 Prompt / Observation，已在 JSDoc 注明。
  - `consume` 是显式清理接口，允许在 Session 关闭后使用；public
    `wakeup` 要求 active。
  - process 持锁期间调用 WakeupPort 是有意设计，以保证成功唤醒计数与
    队列状态一致；组合层必须异步启动下一 Run，不能同步重用同一
    EventManager 发布事件。
- 轮次 2：Standards 指出 dispose 文档与测试命名过期、非 passive 且
  不唤醒的决策未约束；Spec 指出 public wakeup 未运行时校验 events、
  `started=false` 无 reason 时未规范化。§12 可观测性限制被接受为非阻塞。
- 已修复：
  - `dispose` 文档与测试命名改为“保留事件、显式 consume”；
  - `validateEventDecision` 拒绝 `wakeup=false + deferred=false +
    非 passive` 的决策；
  - `buildWakeupRequest` 运行时校验并规范化 events（非数组或非法事件
    → `invalid_input`）；
  - `performWakeup` 校验 Port 返回的 sessionId，`started=false` 且无
    reason 时补默认原因，非法结果转为明确失败；
  - 补充 events 校验、结果规范化、空 reason、外部 session 等测试。
- 轮次 3：Standards 指出 Port 返回的 `started` 未校验布尔类型；Spec 指出
  public wakeup 仍接受 passive 决策并调用 Port。
- 已修复：`performWakeup` 要求 `sessionId` 匹配且 `started` 为布尔；
  `buildWakeupRequest` 拒绝任何 `wakeup=false` 的决策；移除因此不可达的
  “no matching event” 分支；补充 passive + 非空 events、非布尔
  `started` 测试。
- 轮次 4：Standards 与 Spec 均指出导出的 trigger 辅助函数在空
  `eventIds` 时会产生原生 TypeError。
- 已修复：恢复 `primaryEvent` 的空匹配守卫并返回 `invalid_input`；
  新增 trigger 辅助函数拒绝空决策的测试。
- 轮次 5：Standards 与 Spec 均 PASS；190 项事件测试、635 项全仓测试
  通过，`event-manager.ts` / `wakeup.ts` 100% 行/分支/函数。
- 最终结果：PASS，可提交。

### P5-T6 — Completed

范围：`wakeup.ts` 新增参考 `SessionWakeupPort`；新增
`test/events/session-wakeup-port.test.ts` 与
`test/events/composition.test.ts`。

实际修改：

- `createSessionWakeupPort({ sessions, startTurn })`：
  - 校验 WakeupRequest（sessionId、events、trigger、Decision）；
  - 通过 P1 `createTurn` 在原 Session 创建 Turn；
  - 将 Turn、events、Decision、可选 RetrievalPlan / AbortSignal 交给
    组合层 `startTurn`；
  - `startTurn` 返回失败、抛错或返回非法结果时，尽力将 Turn 标记为
    failed，并返回 `started=false + reason`；
  - 成功时返回原 Session、Turn ID 与可选 Run ID；
  - 不创建 Session / Run、不追加 Observation、不调用 Provider。
- 组合层替身测试（仓库无真实应用层）：
  - 先 peek Agent Pending Request，按来源 evaluate / switchMode /
    acknowledge；
  - 再基于最新模式评估 Event Suggestion；
  - 读取最终 Profile，创建 P1 Run，并用生产
    `createContextAgentRequestBuilder` + `AgentLoop` 启动 P2；
  - 合并 Profile 与 Event RetrievalPlan：来源并集，保留 Profile 的
    `requiredSources` 与 limit，事件 query 不覆盖硬约束；
  - 事件唤醒同一 Session，只有一个主 Run；Observation 只追加一次；
  - Agent Pending 与 Event Suggestion 分开评估，不互相覆盖；
  - P4 默认策略拒绝无停滞 / 失败证据的 event-only deliberate 升级，
    测试固定该 advisory 行为。
- 中断仍只通过 `RunInterruptPort`；真实实现留 P6，P5 不假装已中断。

实现说明：

- 组合层替身只存在于测试，不新增生产 Orchestrator；这与“本仓库无应用
  组合层”的现状一致。
- `startTurn` 负责 P4 → P1 Run → P2/P3/P0 接线；`SessionWakeupPort` 只
  负责 Turn 创建、失败收尾和结果映射。
- Runtime 硬预算 / 权限约束由 P5 Policy 在唤醒前执行；组合层不依赖
  Pending Store 作为硬约束。

测试与检查：

- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  212 项通过；`wakeup.ts` 行/分支/函数均为 100%。
- `npm run typecheck`：通过。
- 全仓测试：657 项通过。

Review：

- 轮次 1：Standards 指出 trigger / events 校验不一致、计划合并没有断言；
  Spec 指出 Pending 在 Event Suggestion 之前就被 acknowledge、缺少
  Agent/Event 冲突场景、Turn 创建失败测试未断言存储、重复 Wakeup 与
  Runtime 硬约束接线未说明。
- 已修复：
  - 参考 Port 用 `validateMindEvent` 校验 events；SEMANTIC trigger 错误
    由 P1 校验后映射为 `invalid_input`，不再伪装成启动失败；
  - Pending 只在 Agent + Event 评估与切换都成功后 acknowledge；
  - 测试 1 改为 Agent Pending=deliberate + Event Suggestion=fast，验证
    P4 保持 deliberate，两个建议都独立评估；
  - 计划合并新增单元测试，覆盖来源并集、Profile limit /
    requiredSources 保留、事件 query 与事件 requiredSources 丢弃；
  - Turn 创建失败测试断言无 Turn / Run；
  - `markTurnFailed` 使用 `TurnId`，失败返回统一 helper。
- 已记录不修改 / 限制：
  - 重复 Wakeup 的幂等由组合层通过事件 ID / 批次关联处理，并依赖 P1
    active Run 守卫；P5 不在 Port 内建立第二套 Run 状态机（§9.4 /
    §11.2）。
  - Runtime 硬预算 / 权限约束由 P5 Policy 在唤醒前执行；组合层替代
    测试显式传入 `budgetPressure: false` 事实。真实应用层尚未存在，
    无法验证生产事实来源。
- codebase-design：PASS。events 模块保持深接口（EventManager 门面、
  单方法 WakeupPort / RunInterruptPort / Policy / ObservationBuilder），
  依赖只指向 protocol / session / context 公共类型；未发现 misplaced
  abstraction。已知约束：process 持锁期间调用 WakeupPort，组合层必须
  异步启动下一 Run。
- 轮次 2：Spec PASS；Standards 指出 Turn 创建失败测试检查的是新建的空
  Session，无法证明失败请求未创建 Turn / Run。
- 已修复：失败场景改为对已 suspend 的同一 Session 调用 wake，断言该
  Session 无 Turn / Run、`startTurn` 未被调用；成功场景补充“无 Run”断言。
- 轮次 3：Standards PASS；212 项事件测试、657 项全仓测试通过，
  `wakeup.ts` 100% 行/分支/函数。
- 最终结果：PASS，可提交。

### P5-T7 — Completed

范围：`event-manager.ts`（`clearSessionState`）、`ingress.ts`（可选组合
helper）、`index.ts`（导出 ingress）、`test/events/helpers.ts`、
`test/events/lifecycle.test.ts`、`docs/adr/0007-event-manager-p5.md`。

实际修改：

- EventManager 新增 `clearSessionState(sessionId)`：在同一 per-Session
  锁内清空限流状态并 drain 队列，返回被移除的 Event IDs；Session 关闭
  清理因此有单一、可审计入口。
- `createEventIngress({ source, normalizer, publisher, onError? })`：
  - `start` / `stop` / `reconnect` 串行化且幂等；`dispose` 为终态，
    之后 start / reconnect 拒绝；
  - subscribe 期间投递的 backlog 会被接受；
  - unsubscribe 失败在完成内部清理后向调用方重新抛出；
  - 归一化 `null` 忽略，数组信号按顺序发布；
  - stop / reconnect 使旧 listener 失效；即使 Source 未成功移除
    listener，也不会重复发布；
  - normalize / publish 失败经 `onError` 观察而不停止 ingress；
  - subscribe 失败使 start 拒绝；
  - 不解析游戏语义、不选择 Session、不唤醒 Agent。
- Fake Adapter 测试 helper：可统计 subscribe / unsubscribe、支持数组
  原始事件、可模拟“未移除 listener”的 Source，以及绑定 Session 的
  Fake Normalizer。
- 生命周期与端到端测试：
  - 重复 start 不重复订阅；stop 后事件不再发布；
  - reconnect 后只保留一个有效生成代，旧 listener 被忽略；
  - 多信号批次中途 stop 不会发布后续信号；
  - Fake Adapter → Ingress → EventManager → Observation → Wakeup 的
    完整链路；payload sentinel 不进入 Transcript；
  - Session 关闭后 publish / process 明确拒绝，`clearSessionState` 清理
    队列 / 限流并返回被移除 Event IDs，随后 `consume` 为空；
  - 队列满时通过 EventManager 返回 `dropped` 证据。
- ADR 0007 记录 P5 上下文、决策、备选方案、后果与验证方式。

实现说明：

- Ingress 是可选组合 helper，不影响 EventManager 的独立使用；应用
  组合层仍负责把 Source 生命周期与 EventManager 生命周期一起关闭。
- 并发、取消、append / wakeup 失败、Session 串行化已在 T5/T6 覆盖；
  T7 通过生命周期与聚合测试补齐 Adapter 侧证据。
- 仓库没有 build 脚本，质量门禁使用 `tsc --noEmit` + 全量测试。

测试与检查：

- `node --test --experimental-test-coverage "test/events/**/*.test.ts"`：
  227 项通过；`ingress.ts` 行/分支/函数均为 100%。
- `npm run typecheck`：通过。
- 全仓测试：672 项通过。
- `differential-review` skill 不在可用 skill 列表中，无法执行；已在
  交付记录中标注。
- `codebase-design`：P5-T6 PASS；T7 新增 Ingress 仍是小接口深实现，
  依赖 direction 不变（不依赖 Agent Loop / Provider / P4），无重复
  状态机。

Review：

- 轮次 1：Standards 指出 ADR 声称 T7 已完成 review/commit、缺少
  onError 非法值测试、关闭 Session 测试命名与断言不符、Fake helper
  存在未使用类型与未校验字段、subscribe 期间 backlog 被丢弃；Spec
  指出缺少 Session 关闭清理入口、dispose 非终态、unsubscribe 失败
  未记录、T7 端到端未验证 Turn / Run 可追踪性。
- 已修复：
  - EventManager 新增 `clearSessionState`，测试断言返回被移除 Event
    IDs 并可继续显式 consume；
  - Ingress dispose 终态化；subscribe 前即接受 backlog；unsubscribe
    失败完成清理后重新抛出；新增 backlog / 终态 dispose / 非法
    onError 测试；
  - T7 端到端改为真实 `SessionWakeupPort` + P1 Turn / Run，断言
    Turn / Run 存在且 Observation 只写一次；
  - 清理 Fake helper 的未使用类型与未校验字段；
  - 关闭 Session 测试改名并改用 `clearSessionState`；
  - ADR 的验证段落改为真实进度，补充 Session 清理、Ingress 终态与
    backlog 行为。
- 轮次 2：Standards 与 Spec 均确认轮次 1 修复；新发现限流清理缺少
  行为测试、onError / 任务文档措辞与实现不一致、dispose 后未断言
  reconnect 拒绝、T7 状态提前标记 Completed。
- 已修复：新增 `clearSessionState` 限流窗口重置测试；更新 onError JSDoc
  与任务文档的 stop 语义；dispose 测试补充 reconnect 拒绝；T7 状态回到
  In Progress，待最终 PASS 后更新。
- 轮次 3：Standards 与 Spec 均确认代码、测试和生命周期行为；
  仅剩测试计数与范围行过期。
- 已修复：计数更新为 227 / 672，范围补充 `index.ts`，关闭清理描述改为
  `clearSessionState`，并删除重复的 unsubscribe 说明。
- 轮次 4：Standards 与 Spec 均 PASS；227 项事件测试、672 项全仓测试
  通过，`ingress.ts` / `event-manager.ts` 100% 行/分支/函数。
- 最终结果：PASS，可提交。

## 5. 验收标准（全局）

以设计基线 §17 为准。每批至少满足：

- 类型检查通过；
- 本批相关测试通过；
- `code-review` 显式 PASS；
- 不扩大范围、不提前实现后续批次；
- 文档反映实际进度。

## 6. 遗留问题与限制

- P5 第一版队列、rate limit 均为内存状态，重启丢失；跨进程可靠交付留 P8。
- 本仓库无真实组合层，P5-T6 的组合接线只能通过测试替身验证；生产接线是后续
  集成任务。
- 真实 RunInterruptPort 尚无实现，P5 只定义接口并显式报告 interrupt
  unavailable。

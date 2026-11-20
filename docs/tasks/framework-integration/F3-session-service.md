# F3 — Session 服务：档案、人格、目标、双心智接入与 Agent 自驱

- 上级：[README.md](README.md)
- 前置：F1 完成（可与 F2 并行）；决策 **D3、D4、D9** 已采纳推荐方案；D5（技能学习与生命周期）改为 [F3a-skill-lifecycle-hooks.md](F3a-skill-lifecycle-hooks.md)，本文中 `learning__review` 的自审策略沿用 F1 的 accessPolicy 配置
- 层：Shared Infrastructure（组合层 Session 生命周期 + 调度）
- 性质：**能力 + 约束 + 反馈**。Session Driver 只负责「什么时候给 Agent 一次思考机会」，从不决定「想什么、做什么」
- 必需评审：`code-review` + `codebase-design`

---

## 1. 目标

1. 定义 **Agent Profile**（人格、模型、两套心智的配置）和 **Session**（档案 + 适配器 + 连接 + 可选初始目标 + 安全上限）；
2. 实现 **Session Driver**：Session 启动后，Agent 不依赖操作员输入也能持续推进；
3. 把**快速 / 深度两套心智**接入为由 Agent 需求驱动的机制，不由操作员全权设定；
4. 给出一条不让 LLM 进入毫秒级回路、也不写死策略的**反射**路径（D9）；
5. 暂停、恢复、停止、崩溃恢复、离线时间的语义符合 AGENTS.md §3.3；
6. 自主性负向测试（README §5.2 第 1–4、6、7 条）全部通过。

---

## 2. Agent Profile 与 Session

### 2.1 Agent Profile（可复用，跨 Session）

```ts
interface AgentProfile {
  profileId: string;
  displayName: string;
  persona: string;                 // identity & temperament, free text, placed in the stable system prefix
  locale?: string;                 // language for the Agent's own outputs
  models: {
    provider: ProviderConfigRef;   // OpenAI-compatible / DeepSeek ...; secrets stored separately
    fast: string;                  // model id for the fast mind
    deliberate: string;            // model id for the deliberate mind
    fastTemplate?: Partial<ReasoningProfileTemplate>;       // optional overrides of DEFAULT_FAST_REASONING_TEMPLATE
    deliberateTemplate?: Partial<ReasoningProfileTemplate>; // optional overrides of DEFAULT_DELIBERATE_REASONING_TEMPLATE
  };
  memoryScope: "per_world" | "shared_across_worlds";        // resolved to MemoryPartitionScope, see §2.4
  createdAt: string; revision: number;
}
```

- **人格**只描述「我是谁、性格、表达方式、价值偏好」。框架不解析它，也不改写它。
- 默认模板（UI 中的示例）**不得包含**任何游戏路线、开局步骤或资源清单。这是 MinecraftLLM 的教训：它的默认 persona 写死了速通路线。
- 人格放在系统提示的稳定段（F1 §2.5），整个 Runtime 期间逐字节不变；修改人格只对**之后新建或重启**的 Session 生效。

### 2.2 Session

```ts
interface SessionSpec {
  sessionKey: string;                 // control-plane id; maps 1:1 to a core MindSession id
  profileId: string; profileRevision: number;
  packageId: string;                  // must be enabled (F2)
  connection: unknown;                // validated by module.connectionSchema; secrets redacted in storage views
  worldKey: string;                   // operator-declared stable world/save identity; memory partition only when per_world
  brief?: {                           // optional operator suggestion, never a mandate
    goal?: { description: string; constraints?: string[] };
    note?: string;                    // free-form context from the operator
  };
  limits: SessionLimits;              // safety / cost ceilings (§5), not strategy
  grants: { allowedNamespaces: string[]; effectLimits?: Record<string, number> };
  driver: DriverConfig;               // §4
}
```

### 2.3 初始目标的语义

- 首个 Run 的 trigger 为 `user_input`，内容是一段带来源标注的会话开场：`[operator_brief] ...`。同时把 `focus.goal` 设为 brief 中的目标，`status` 为 `suggested`。
- 同时在 Workspace（`contextState.workspace`）中写一条来源为 `operator_suggested` 的目标条目。之后，目标是否持续出现在上下文中，**只由 Workspace 的当前内容决定**，而 Workspace 由 Agent 通过 context-state 工具维护。
- Agent 可以采纳、改写、搁置或放弃这个目标。宿主**不得**在后续 Run 中重新注入原始 brief，包括重启恢复之后（README §5.2 第 3 条）。
- 操作员中途想改目标时，只能发一条操作员消息（`user_input`，标注 `operator_message`）。它的地位与 brief 相同，是建议。

### 2.4 Memory 分区解析（与 F1 §2.3.1 对齐）

`memoryScope` 只决定 Memory（以及按本档语义的 Cognitive）存到哪个分区，不决定用哪个后端；后端由宿主通过 F1 §2.3.1 的 `DeploymentStoresConfig.memoryProvider` 选择。F3 在构造 Session 时解析出 `MemoryPartitionScope`（类型定义在 F1 §2.3.1）。下表与默认路径是 F1 §2.3.1 的实现视图；如有冲突，以 F1 为唯一规范：

| `memoryScope` | `MemoryPartitionScope` | 默认 SQLite 路径（相对 `dataDir`） |
|---|---|---|
| `per_world` | `{ kind: "world", profileId, worldKey }` | `profiles/<profileId>/memory/world/<worldKey>.sqlite` |
| `shared_across_worlds` | `{ kind: "shared", profileId }` | `profiles/<profileId>/memory/shared.sqlite` |

规则：

1. `worldKey` 只在 `per_world` 下参与分区；`shared_across_worlds` 下同一档案的所有世界共用一个分区，不同档案不共享。
2. `profileId` 与 `worldKey` 的内容校验以 F3 为**拥有边界**；规则以 F1 §2.3.1 规则 1 为唯一规范，此处不重复。失败 fail closed：不创建档案，也不创建 Session。F1 在映射路径或交给工厂前按同一组规则做防御性复核。
3. 解析结果只来自可信配置（档案 revision + `SessionSpec.worldKey`）。模型参数、Session Brief、Agent 工具调用都不能选择、扩大或改写分区。
4. 分区在 Session 创建时解析一次并持久化到 Session 记录；重启和恢复沿用已持久化的分区，不按当前档案重新解析，避免重启后静默切换分区、让旧记忆突然不可见。修改档案的 `memoryScope` 只影响之后**新建**的 Session；旧分区保留，**不自动迁移或合并**。UI 必须如实提示「切换作用域后，旧记忆仍在原分区，但新 Session 不再读取它」。

---

## 3. 双心智接入（快速 / 深度）

### 3.1 现有机制（core 已实现）

| 部件 | 位置 | 作用 |
|---|---|---|
| `ReasoningProfiles {fast, deliberate}` | `reasoning/profiles.ts:405` `buildReasoningProfiles` | 每个心智一套：模型、是否开启 reasoning、调用 / 工具 / 时长 / 输出预算、context profile |
| 默认模板 | `DEFAULT_FAST_REASONING_TEMPLATE`（reasoning 关闭，2 次模型调用，8 次工具调用，30 s，2k 输出）/ `DEFAULT_DELIBERATE_REASONING_TEMPLATE`（reasoning 开启，6 / 24 / 120 s / 8k） | 两套心智的差异就在这里 |
| `reasoning__request_mode` | `reasoning/request-tool.ts` | **Agent 自己**请求下一个 Run 用哪种心智（只记录请求，不切换当前 Run） |
| 事件处理提示 | P5 `EventHandling = passive / fast_wakeup / deliberate_wakeup / interrupt`（`events/types.ts:22`） | 适配器的 normalizer 根据事件的**事实属性**（紧急度等）给出处理提示，P5 policy 据此给出 `suggestedMode` |
| `ModePolicy` | `reasoning/policy.ts`（`honorAgentRequest`、`honorEventSuggestion`、`failureThreshold`、`deescalateOnCompletion`、`budgetPressure`） | 根据事实（连续失败、进度停滞、预算压力、完成）评估是否升降档 |
| `setNextRunMode` | `runtime.ts:5536` | 操作员**可选**的覆盖 |

### 3.2 接入原则

**心智选择首先是 Agent 的需求。** 框架负责三件事：

1. 提供两套心智，以及每套心智在成本和能力上的差异说明（以事实形式写进工具描述和运行时说明）；
2. 给出**基于事实的默认档位**：由 trigger 类型和事件提示推出初值；
3. 让 Agent 随时能改档：`reasoning__request_mode` 在下一个 Run 生效；当前 Run 中，Agent 也可以选择尽快结束、请求深度模式后再继续。

操作员只做两件事：配置两套心智的模型和预算（档案中），以及在必要时用 `setNextRunMode` 临时覆盖（例如排查问题）。**UI 不提供「锁定某个心智」的常驻开关。**

### 3.3 默认档位（`DriverConfig.modeDefaults`，可覆盖，均为事实映射）

| Run 的触发来源 | 默认心智 | 理由（事实） |
|---|---|---|
| Session 首个 Run（brief / 开场） | deliberate | 需要建立对环境和自身的理解 |
| 执行完成通知（`execution_completed`），且 Agent 未请求改档 | fast | 只是对一次 Agent 已委派操作的结果做反应 |
| 执行失败（`execution_failed`） | fast；`ModePolicy` 的连续失败阈值到达后升为 deliberate | 失败本身是事实，阈值属于已有 policy |
| 游戏事件 | 由事件的 `EventHandling` 提示决定（fast_wakeup / deliberate_wakeup / interrupt） | 提示来自适配器对事件事实的分类，不是策略 |
| Agent 自约唤醒（§4.2） | Agent 预约时自己指定；没指定就是 fast | — |
| 空闲心跳（§4.3） | fast | 只是给一次机会；Agent 想深入思考可以请求 deliberate |
| 操作员消息 | deliberate | 需要理解自然语言输入 |

优先级：`setNextRunMode`（操作员显式覆盖）> Agent 的 `reasoning__request_mode` > 事件提示 > 上表默认 > `ModePolicy` 的事实升降档。前两者的相对顺序沿用 `types.ts` 中 `setNextRunMode` 注释的现有语义；F0-T3 第 3 项会确认这一点。

### 3.4 两套心智的能力面差异（不限制 Agent，只做常驻与按需的区分）

两套心智使用**同一套工具注册表**和**同一个系统前缀**，以保证缓存命中（见 [core 缓存优化文档](core-context-cache-optimization.md)）。差异只体现在：

- **常驻工具**（`toolPackages.residentToolNames`）：两种心智一致，只放高频、小 schema 的工具：`skill__execute`、`skill__status`、`skill__cancel`、`skill__result`、`resource__query`、`resource__read`、`capability__list`、`reasoning__request_mode`、`session__schedule_wakeup`。
- **按需包**：`skill__manage`、`cognitive__analyze`、`learning__*`、research subagent。两种心智都可以加载；但 fast 模式的调用和工具预算小，Agent 自然会倾向于请求 deliberate 再做这类事。框架**不禁止** fast 模式加载它们。
- **context profile**：fast 的上下文预算更小、检索更少；deliberate 检索更多。由模板控制。

### 3.5 反射路径（D9，需要批准）

「反射」指不需要 LLM 参与、需要在百毫秒级完成的反应。MinecraftLLM 里这类逻辑写死在代码中（自动逃跑、自动反击、自动进食），违反了 AGENTS.md §2.3。本方案把反射拆成三类，分别处理：

| 类型 | 例子 | 归属 | 实现 |
|---|---|---|---|
| **执行内的局部反馈控制** | 移动中的避障微调、放置前的朝向校正 | Base Skill 内部（L3 Atomic Action 组合） | 适配器在 base skill 实现中完成，并通过进度与证据报告。它只稳定已委派的操作，属于 assistance |
| **快速心智响应** | 受到攻击、目标消失 | Agent（fast 心智） | 事件的 `EventHandling = interrupt / fast_wakeup` → P5 中断或唤醒 → fast Run（小上下文、无 reasoning）。延迟为一次 LLM 往返 |
| **Agent 预置的常备响应**（standing response） | Agent 自己决定「如果 X 事件发生，就执行我选定的 skill Y（参数 Z）」 | Agent 编写，系统代为执行 | 新工具 `reflex__set` / `reflex__clear` / `reflex__list`（composition，D9）：Agent 登记「事件类型 + 事实条件（只用 P5 事件字段上的简单比较）→ 精确 SkillRef + 参数 + 有效期 + 最大触发次数」。命中时由 Driver 代为调用 `skill__execute`。执行记录标注为 `agent_standing_order`（是 Agent 授权的、由系统代为执行），并随后唤醒一个 fast Run 告知结果 |

常备响应的硬约束：

- 只能由 Agent 通过工具创建；操作员、适配器、宿主都**不能**预置；
- 必须带有效期和触发上限；grant 照常检查；冷却时间可配置；
- 每次触发都产生 notice，让 Agent 知道系统替它做了什么；
- 不能触发另一条常备响应（避免级联）；
- 循环检测只报告，不修改常备响应；
- 默认关闭，按 Session 配置开启。

如果 D9 不批准，就只保留前两类。文档和 UI 中要说明：没有亚秒级反射。

---

## 4. Session Driver（自驱）

### 4.1 职责边界

Driver 是组合层中的一个**调度器**，只回答一个问题：「现在是否应该给 Agent 一次 Run？」它的输入全是事实，输出只有「发起一个 trigger」或「什么都不做」。

```text
inputs (facts):  run state · pending events (getPendingEventCount) · pending executions (P6 journal)
                 · scheduled wakeups (Agent-owned) · admission gate (F2) · limits (§5) · adapter health
outputs:         runtime.processPendingEvents(id) | runtime.run({ trigger }) | nothing
```

core 已经处理：执行通知唤醒（`scheduleExecutionNotice`）、事件唤醒（P5 + wakeup delivery）、Run 进行中时事件 deferred。Driver **不重复**这些路径，只补两个缺口：Agent 自约唤醒和空闲心跳。

### 4.2 Agent 自约唤醒：`session__schedule_wakeup`（D4：放在 composition）

```json
{ "name": "session__schedule_wakeup",
  "description": "Schedule your own next thinking opportunity. Records a wakeup; does not act in the game.",
  "parameters": { "type": "object", "properties": {
      "afterSeconds": { "type": "integer", "minimum": 1, "maximum": 3600 },
      "mode": { "type": "string", "enum": ["fast", "deliberate"] },
      "note": { "type": "string", "description": "Your own reminder, shown back to you verbatim at wakeup." } },
    "required": ["afterSeconds"], "additionalProperties": false } }
```

- 到期时 Driver 发起 `{ type: "scheduled", reason: "agent_wakeup" }` 的 Run，把 Agent 自己的 note **原样**放进 signal，标注 `agent_self_note`。
- 同一时刻只保留最近一个预约（覆盖式），返回值中说明被覆盖的旧预约。
- 预约持久化在 Session 目录中。重启后，如果预约在离线期间到期，就标记为 `missed_while_offline`，恢复后的首个 Run 会告知这一点，**不补跑**。

### 4.3 空闲心跳（D3）

- 条件：没有活动 Run，没有 pending 事件，没有运行中的执行，没有未到期的 Agent 预约，并且距上次 Run 结束已超过 `idleHeartbeatSeconds`（默认 120，可设为 0 关闭）。
- trigger：`{ type: "scheduled", reason: "idle_heartbeat" }`。signal 只包含事实：`{ idleSeconds, lastRunEndedAt, pendingExecutions: 0, scheduledWakeup: null, adapterHealth }`。**不得包含**任何建议性文字（负向测试逐字断言）。
- 速率上限：心跳之间的间隔按 1×、2×、4×… 指数退避，直到 `maxIdleHeartbeatSeconds`（默认 1800）；Agent 做出任何工具调用后重置。这样既避免 Agent「什么都不做」时持续烧 token，又不会让它永久停住。

### 4.3.1 启动回执与执行完成触发（批次 6）

- `start` 默认等待首轮 Run；控制面可传 `waitForFirstRun:false`。此时
  Driver 在运行时报告 active Run、决定不运行或达到 2 秒就绪上限后返回，
  首轮在后台继续。
  这样暂停/停止不会命中「尚未出现 active Run」的窗口；返回上限 2 秒，
  避免启动请求悬挂。控制面的启动回执是「运行时已建立、Driver 已就绪」，
  不是「首轮已完成」。
- L4 执行终态（`execution:completed` / `failed` / `cancelled`）由 Driver
  转成一次有界 Run：completed/failed 使用 `execution_completed` /
  `execution_failed` trigger；cancelled 使用 `scheduled / execution_cancelled`
  并携带事实 signal，不伪装成失败。signal 只包含执行 id、状态与摘要。
  同一执行只触发一次；触发 Run 抛错时事实重新入队，后续有界重试。
- 这不是替代 core 的执行通知：core 的 notice 负责把终态事实交给 Agent；
  Driver 只提供一次事实驱动的思考机会，让 Agent 读取结果并让外部引用
  结算。Driver 不取消、不核对、不重试执行。

### 4.4 Session 状态机

```text
created ─start─► starting ─ok─► running ◄──resume── paused
   │                │fail          │  │                ▲
   │                ▼              │  └──pause─────────┘
   │             failed ─start─┐   │adapter disconnected
   │                           │   ▼
   │                     degraded (no new Runs; waits for host reconnect or operator)
   └──────────────── stop (from any) ─► stopping ─► stopped ─start─┐
                                                                  │
                       created / failed / stopped ─start─► starting ┘
   process crash ─► (on restart) recovering ─► running | failed
```

| 状态 | Driver 行为 | 时间语义 |
|---|---|---|
| running | 正常调度 | 在线、观察中 |
| paused | 不发起 Run；外部事件照常入队（有上限）；活动 Run 允许完成，也可选择 `interruptRun` | 恢复时注入事实：`paused_from / paused_to`，说明暂停期间游戏可能已变化（unknown），需要重新观察 |
| degraded | 适配器断线。不发起 Run。由 host 负责重连（或按 L3-E 重建 owner）；重连后的首个 Run 带 `reconnected` 事实 | 断线期间标为 `offline/unknown` |
| stopped | `closeSession`；释放 lease | — |
| recovering | `restoreSession` → 按 core 的恢复阶段推进；执行状态未知的保持 unknown（L4 规则） | 进程停止的时长标为 `offline/unknown`，不写成「等待」 |

### 4.5 Session 级安全上限（`SessionLimits`，是约束，不是策略）

| 上限 | 默认 | 触发后 |
|---|---|---|
| `maxRunsPerHour` | 120 | 暂停 Driver，状态变为 `paused(limit)`，并通知操作员 |
| `maxTokensPerHour` / `maxCostPerDay` | 由部署设置 | 同上 |
| `maxConsecutiveFailedRuns` | 5（Run 本身报错，不是游戏失败） | 同上 |
| `maxPendingEvents` | 256 | 丢弃最旧的 passive 事件，并在事实中报告丢弃数 |

触发上限时**不替 Agent 改策略**，也不降档。上限只停止调度，并如实报告。`ModePolicy.budgetPressure` 只在接近上限时作为事实传入。

---

## 5. 任务卡

### F3-T1 Profile / Session 存储与校验

- `profiles/<profileId>.json`、`sessions/<sessionKey>/spec.json`：原子写入 + revision；密钥单独存在 `secrets/` 中，读出时脱敏。
- 校验在边界只做一次；人格和目标文本只校验长度与编码，**不做内容改写**。
- 实现 §2.4 的 `memoryScope` → `MemoryPartitionScope` 解析，并校验 `profileId` / `worldKey`；档案创建与 Session 创建都在边界拒绝非法值，档案创建失败不落盘。
- **测试 seam**：`createProfileStore` / `createSessionSpecStore`，以及纯函数 `resolveMemoryPartition(profile, worldKey)`（输出 F1 §2.3.1 的 `MemoryPartitionScope`）。
- 用例（表驱动）：`per_world` 下两个世界得到不同分区；`shared_across_worlds` 下同一档案的两个世界得到同一个 `{ kind: "shared" }` 分区；不同档案不共享；非法 key（空串、`..`、分隔符、Windows 保留名、大小写折叠冲突）被拒绝；分区在创建时持久化，重启沿用；修改 `memoryScope` 后旧分区不被迁移或合并，现有 Session 的分区不变。

### F3-T2 SessionService（创建 / 启动 / 暂停 / 恢复 / 停止 / 恢复启动）

- 组合 F1 的 `createSessionRuntime` 与 F2 的可见性规则；实现 §4.4 状态机。
- 创建 Session 时把 §2.4 解析出的 `MemoryPartitionScope` 传给 F1 §2.3.1 的部署存储；负向断言：模型参数与 Session Brief 无法改变或扩大该 scope。
- 首个 Run 按 §2.3 注入 brief。restore 路径**不**再次注入。
- 时间语义：在 Session 目录中记录 `lastObservedAt`、`pausedIntervals`、`offlineIntervals`；恢复时生成事实 signal。
- **测试 seam**：`SessionService` 公开 API + gridworld + 脚本化模型。
- 用例：重启恢复、暂停期间收到的事件、断线进入 degraded 再恢复、启动失败的清理（lease 释放）；注入的 Memory 工厂收到与 §2.4 表格一致的 `MemoryPartitionScope`。

### F3-T3 Session Driver + `session__schedule_wakeup` + 空闲心跳

- 按 §4.1–§4.3 实现。可注入时钟（测试用）。
- 负向用例：
  - 心跳 signal 的文本逐字只含事实字段；
  - Driver 从不调用 `skill__execute`（用一个监视用的 SkillAdapterPort 断言零调用）；
  - Agent 放弃目标后，后续 Run 的上下文中不再出现 brief 目标（断言 context trace）；
  - 离线期间到期的预约不补跑；
  - 安全上限触发后只暂停，不改档。

### F3-T4 双心智接入

- `DriverConfig.modeDefaults`（§3.3）通过 trigger 和事件提示传给 core（`suggestedMode` 输入），**不修改** core 的 ModePolicy 实现；如果 core 缺少按 trigger 给默认档位的入口，先在本卡中写清缺口，再走 core 最小改动 + 审批。
- 常驻工具与按需包配置（§3.4）。
- **测试 seam**：每个 Run 的 `mode` 与 `decisionSource`（从 core 的 Session 记录读取）。表驱动：各类 trigger × 有无 Agent 请求 × 有无操作员覆盖。
- 断言：两种心智的系统前缀与工具列表的字节序列一致（缓存前提）。

### F3-T5（D9 批准后）常备响应 `reflex__*`

- 按 §3.5 实现。条件 DSL 只允许对事件字段做 `eq / ne / lt / gt / in / exists`，并且有字段白名单（来自适配器的事件合同）。
- 用例：过期、触发上限、冷却、grant 拒绝、不级联、notice 唤醒、负向（非 Agent 来源的创建被拒）。

---

## 6. 风险

| 风险 | 处理 |
|---|---|
| 空闲心跳持续消耗 token | 指数退避 + 小时预算；UI 显示心跳次数 |
| 修改 `memoryScope` 后旧记忆不可见 | 只影响之后**新建**的 Session；已创建 Session 的重启沿用其持久化分区；旧分区保留，不自动迁移或合并；UI 如实提示 |
| Agent 不会使用 `session__schedule_wakeup` | 工具描述清楚说明「这是你安排下一次思考的方式」（只陈述机制，不建议用法）；心跳兜底 |
| 常备响应被滥用成固定流程 | 有效期 + 上限 + notice + 只能由 Agent 创建；UI 可查看全部常备响应 |
| 事件提示（`EventHandling`）由适配器决定，可能夹带策略 | F6 一致性套件检查：提示只能依据事件的事实属性（紧急度、来源），不能依据「推荐做什么」 |
| 暂停期间外部事件不入队 | v1 用 core `suspendSession` 停止 ingress，避免暂停时仍触发 Run；不建第二条事件通道。恢复时以 `paused` / `offline` 事实要求重新观察。若以后 core 提供「暂停但继续入队」的入口，再按 §4.4 实现 |

---

## 7. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`。
> 每批开始前先读本节与上方任务卡，核对实际进度。

### 7.1 批次划分

| 批次 | 任务卡 | 范围 | 提交范围 |
|---|---|---|---|
| 批次 1 | F3-T1 | `src/profiles.ts`、`src/json-store.ts`；Profile / Session Spec 存储、校验、`resolveMemoryPartition`；测试 | 本批代码 + 测试 + 本节 |
| 批次 2 | F3-T2 | `src/session-service.ts`、`src/session-state.ts`、`src/connection-schema.ts`、`src/base-implementations.ts`；Session 状态机、创建/启动/暂停/恢复/停止/重启恢复、时间语义、F2 可见性接线 | 本批代码 + 测试 + 本节 |
| 批次 3 | F3-T3 | `src/driver.ts`、`src/wakeups.ts`；`session__schedule_wakeup`、空闲心跳与退避、负向测试 | 本批代码 + 测试 + 本节 |
| 批次 4 | F3-T4 | `src/mode-defaults.ts` + core 最小运行入口；常驻工具与按需包；双心智一致性测试 | 本批代码 + 测试 + 本节 |
| 批次 5 | F3-T5 | `src/reflex.ts`；`reflex__set/clear/list`、条件白名单、有效期/上限/冷却/不级联 | 本批代码 + 测试 + 本节 |

批次外事项（明确不做）：F3a 学习信号 Hub、HTTP/SSE（F4）、网页端（F5）、Minecraft 适配器接线（F6）。

### 7.2 批次 1（F3-T1）记录

状态：已完成（评审 4 轮，最终 PASS）。

实施内容：

1. `src/json-store.ts`：原子 JSON 写入（临时文件 → fsync → `renameWithRetry`）与读取；读取用 `undefined` 表示文件不存在，`null` 保留为「存在但为 JSON null」，由拥有者判定为损坏。
2. `src/profiles.ts`：
   - `AgentProfile` / `AgentProfileDraft` / `ProfileSecret`、`SessionSpec` / `PersistedSessionSpec`、`SessionLimits`、`SessionBrief`、`SessionGrants`、`DriverConfig` 与默认值；
   - `createProfileStore`：`profiles/<profileId>.json`，revision 1 起、更新需 `expectedRevision`；`secrets/profiles/<profileId>.json` 独立存放，Profile 读模型不含密钥；
   - `createSessionSpecStore`：`sessions/<sessionKey>/spec.json`，revision 与 CAS 更新；创建时接收可信档案投影 `{ profileId, memoryScope, revision }`，在存储内部调用 `resolveMemoryPartition` 并把结果持久化；调用方无法直接提供分区；后续 spec 更新不能改变 `profileId` / `worldKey` / 分区；读取时校验分区身份与文件路径身份，不一致报 `corrupt`；
   - 边界校验：路径安全段（空串、`..`、分隔符、Windows 保留名、大小写折叠冲突、128 字符上限）、persona/目标/备注只校验长度与 UTF-16 合法性（不改写）、provider/baseUrl、模板可 JSON 往返、limits 正整数、grants 非空、driver 秒数与 modeDefaults 触发键；
   - `resolveMemoryPartition(profile, worldKey)`：`per_world → { kind: "world" }`、`shared_across_worlds → { kind: "shared" }`，只读可信配置。
3. 测试：`test/profiles.test.ts`（表驱动钥匙/分区/校验/秘密/重启/损坏/路径身份）、`test/json-store.test.ts`、`test/path-segments.test.ts`。

覆盖率：

| 模块 | 行 | 分支 | 函数 | 例外 |
|---|---|---|---|---|
| `profiles.ts` | 100% | 98.52% | 100% | 5 个 `error instanceof Error ? error.message : String(error)` 的 `false` 分支：公开 seam 只会抛 `Error`，非 `Error` 抛出属防御分支 |
| `path-segments.ts` | 100% | 100% | 100% | 无 |
| `json-store.ts` | 86.36% | 86.67% | 100% | 临时文件写入/fsync 失败后的清理（真实磁盘错误）与 `process.platform !== "win32"` 的目录 fsync 分支在 Windows 上无法执行 |

验证：composition `typecheck` 通过；`npm test -w @ludens/composition` 379/379 通过；新增模块覆盖率见评审记录。

### 7.3 实施中的决策

1. **Session 目录索引由 F3 自己维护**：core `SessionStorage` 没有列出全部 Session 的 API，因此 `sessions/*/spec.json` 是重启恢复的唯一依据。
2. **分区只解析一次并持久化**：`SessionSpecStore.create` 接收可信档案投影并在内部解析 `MemoryPartitionScope`，写入 `spec.json`；重启沿用持久化分区，不按当前档案重新解析。档案 `memoryScope` 的修改只影响之后新建的 Session。
3. **密钥目录**：`secrets/profiles/<profileId>.json`，与 F2 §3.4 的 `profiles/` 数据目录并列；Profile 读模型永不包含密钥。文件权限控制不在 v1 承诺；`SessionSpec.connection` 的脱敏读视图由批次 2 的 SessionService 按适配器 `secretFields` 提供。
4. **世界分区的大小写折叠冲突**：纯函数 `resolveMemoryPartition` 不访问文件系统；实际落盘时由 F1 `stores.getMemoryProvider` 使用 `assertNoCaseCollision` 在分区目录内复核（批次 2 通过真实 Memory Provider 创建覆盖）。
5. **允许空的 `allowedNamespaces`**：规格只要求它是字符串数组；观测型 Session 是否可用由运行时激活检查（F2 `packages` 端口）决定，不在存储边界额外拒绝。
6. **`limits` / `driver` 为必填**：与 F3 §2.2 的 `SessionSpec` 合同一致；批次 2 的 SessionService 在创建前用默认值填充，调用方不能省略。
7. **身份字段不可更新**：`SessionSpecStore.update` 不允许修改 `profileId` / `worldKey`；分区在创建时绑定到这两个字段，允许修改会写出自身读取时判定为损坏的记录。
8. **路径段校验是叶子模块**：`src/path-segments.ts` 不依赖任何部署存储；`stores.ts` 与 `profiles.ts` 共同导入，避免 Session 存储为两个路径帮助函数而依赖 SQLite 部署装配模块。`stores.ts` 继续重导出这两个函数以保持既有公共接口。

### 7.4 评审记录

#### 批次 1（F3-T1）

- 必需 skill：`mattpocock/skills / code-review`（Standards + Spec 两轴并行）。
- 第 1 轮发现并修复：隐式 `any`；重复的大小写冲突实现（改为复用 `stores.assertNoCaseCollision`）；重复测试断言（收敛为 `expectCode`）；未标注的表驱动失败信息；`json-store` 测试名称与 `undefined` 语义不符；覆盖率例外未记录；重复的 128 字符校验；创建重复记录误用 `revision_conflict`。
- 第 2 轮发现并修复：分区未持久化（现 `create` 必须传入并从记录读取，`update` 保留）；读取未校验路径身份（现不一致报 `corrupt`）；模板校验静默丢弃非 JSON 值（现严格拒绝）；空 `allowedNamespaces` 被额外拒绝（已移除）；`update` 允许改身份字段导致损坏记录（现拒绝）；`limits` / `driver` 可选与 §2.2 不符（现必填）；档案创建失败不落盘的测试改用具名 `beta` 并断言文件不存在；测试失败信息全部带表名/下标；`ProfileStoreError` 更名为 `CompositionStoreError`；文档中「评审两轮」与 §7.4 缺失已修正。
- 第 5 轮：Standards 与 Spec 均 PASS（断线区间、原型安全、Workspace 守卫、lease 释放测试确认）。
- 第 5 轮：Standards 与 Spec 均 PASS（活动 Run 先于 opening 检查、信号回填、覆盖数字与例外一致）。
- 未采纳的建议与理由：`writeJsonAtomic` 与 F2 `state-store.ts` 的私有 `writeAtomic` 重复；统一会改动已提交的 F2 模块并扩大本批范围，记录为后续重构项。`profiles.ts` 中 Profile 与 Session 存储的脚手架相似；两者字段与不变量不同，暂不抽象。
- 代码设计评估（`codebase-design`）：见 §7.5。
- 第 5 轮：三路评审 PASS（类型化 notice outcome 确认，无遗留阻塞）。
- 第 4 轮发现并修复：`onNotice` 增加类型化 `outcome`，服务按字段而非序列化文本控制唤醒；执行跟踪在 execute 包装层登记并带 pending 槽与 10 分钟 TTL；e2e 重新加入 Agent 工具路径。
- 第 3 轮发现并修复：模板校验接受 `Date` / `Map` 等非纯 JSON 对象（现只接受纯对象/数组/原始值）；文档测试计数过期；重复 ENOENT 守卫与无效三元表达式。
- 第 4 轮（最终）：Standards 轴指出 §7.2 覆盖率表缺少 `path-segments.ts` 行与测试清单；补齐后复验 PASS。Spec 轴确认 F3-T1 全部验收项满足，无阻塞项。
- 最终结论：PASS。

### 7.5 代码设计评估（批次 1）

- 形态：`createProfileStore` / `createSessionSpecStore` 的接口各为 5/4 个方法，隐藏了原子写、revision CAS、路径身份校验、大小写折叠与损坏检测；属于深模块。
- 边界：两组存储共享 persona/brief/limits 校验、`CompositionStoreError` 与 `json-store` 帮助函数，保留在同一 `profiles.ts` 模块内，避免为共享校验再造一个公共层。
- 依赖方向：`profiles → stores`（路径段与分区类型）、`profiles → json-store → core/fs`；无反向依赖。
- 接缝：`create(spec, profile)` 把「分区只来自可信档案」固定在接口上；`profileId` / `revision` 必须与 spec 一致，分区在存储内部解析，调用方不能提供或改写分区。
- 设计评估后的调整：按建议把 `assertSafePathSegment` / `assertNoCaseCollision` 抽到 `path-segments.ts`；持久化的 secret 结构损坏改报 `corrupt`；保留 `profiles.ts` 的单模块边界与 `CompositionStoreError`，待 F3-T3 引入第三个存储时再评估拆分。

### 7.6 批次 2（F3-T2）记录

状态：已完成（评审 5 轮，最终 PASS；见 §7.7）。

实施内容：

1. `src/session-state.ts`：`sessions/<sessionKey>/state.json` 保存状态机阶段（含 `stopping`）、core Session id、创建时解析的分区与世界、`lastObservedAt`、`pausedIntervals`、`offlineIntervals`、`briefDelivered`。保存时禁止改变包、世界与分区身份；档案 revision 是版本 pin，只允许 SessionService 在启动/恢复采用最新档案或操作员显式编辑时更新。读取失败时校验分区/世界/路径身份，不一致报 `corrupt`。
2. `src/connection-schema.ts`：最小 schema 校验（type/properties/required/additionalProperties/enum/min/max/minLength/maxLength/items），在创建 Session 时拒绝非法连接；未知关键字直接拒绝，避免模块依赖未实现的校验语义。
3. `src/base-implementations.ts`：从 F2 记录的 exact base 注册读取 `registrationId` / `providerRegistrationRevision` / `bindingKey` / 实现 id/version，生成只含身份的 `BaseSkillImplementation` 列表；占位 `invoke` 抛错，由适配器 Host 按 `bindingKey` 绑定。
4. `src/session-service.ts`：
   - `createSession`：档案存在且 revision 匹配、包已启用、连接通过 schema、解析并持久化 `MemoryPartitionScope`、持久化可信世界身份；
   - `start`：接受 `created` / `failed` / `stopped`。创建 Host 与 Runtime，`packages` 端口交给 F2 `resolveActivation` 做最终复核；失败时关闭 Host 并把阶段记为 `failed`。从 `failed` / `stopped` 重启会创建一个新的 core Session（`coreSessionId` 更新），沿用同一 spec、世界与记忆分区；`briefDelivered` 为真时不再注入初始目标。
   - `pause` / `resume`：等待或中断活动 Run，记录暂停区间，恢复时生成纯事实 signal（`session_paused`，`gameStateChange: unknown`）；
   - `stop`：进入 `stopping`，`closeSession` 后关闭 Runtime 与 Host，再进入 `stopped`；
   - `restore`：进程重启后按持久化 spec/分区/世界重建 Runtime，记录离线区间与 `session_offline` 事实 signal；原为 `paused` 的 Session 恢复后保持 `paused`；`failed` 不自动恢复；
   - `openingRunInput` / `markOpeningDelivered`：构造首个 Run 的 `user_input`（`[operator_brief]` / `[operator_suggested_goal]` / `[operator_constraint]`）与 `focus.goal.status = suggested`；交付后持久化标记，重启后不再注入；
   - `spec`：返回按适配器 `secretFields` 脱敏的连接读视图；模块缺失或连接不是对象时 fail closed，返回 `{ redacted: true }`；
   - Workspace：仅在**首次启动**（`briefDelivered` 为假且尚无 core Session id）且 Workspace 没有活动条目时，把操作员建议目标写成来源为 `operator_suggested` 的摘要（含约束）；`restore` / `resume` / 重启不重新写入，之后是否保留只由 Agent 的 Workspace 维护决定；
   - `driverPort`：仅在 `running` / `degraded` 阶段返回 `runtime` / `observer` / `drainSignals`；暂停、停止等阶段返回 `null`；
   - `checkHealth`：断线进入 `degraded` 并记录离线区间，恢复后回到 `running` 并生成 `adapter_health` 事实 signal；
   - `drainSignals`：交给 Driver 的待处理事实；不含任何建议或目标。
5. 测试：`session-service.test.ts`、`session-state.test.ts`、`connection-schema.test.ts`、`base-implementations.test.ts`。

本批决策：

1. **每个 Session 一个 Host**，适配器私有目录为 `adapters/<adapterId>/<sessionKey>/`。F2 §3.4 只规定 `adapters/<adapterId>/`；再分一层避免同适配器多 Session 共享 ledger/cache 时互相干扰。这是 v1 取舍，F6 若需要共享连接再评估 Host 复用。
2. **档案 revision 可显式升级**：Session 创建时记录 `profileRevision`；操作员编辑档案后，下一次 `start` / `resume` / `restore` 采用最新 revision，并把新 revision 写回 state 与 spec（`adoptLatestProfile`）。`resume` 先关闭旧档案 runtime，再写入 `recovering`（含新 revision）并重建；旧 runtime 不可能在 state 宣称新档案时仍在运行，重建失败则记为 `failed`。`updateSession` 也可显式编辑非活动 Session 的命名空间、连接、brief、limits、grants 与 driver。运行中的 Session 仍使用启动时的档案，直到停止并重新启动；`memoryScope` 变化仍要求新建 Session，因为记忆分区在创建时固定。这样人格段在一次运行内稳定，符合 §2.1 的缓存前提，同时不迫使操作员为每次档案修订新建 Session。非活动 Session 可被删除（二次确认），审计与长期记忆保留。
3. **首个 Run 的 brief 注入属于 Driver**：SessionService 只提供状态与 Runtime；批次 3 的 Driver 负责首个 `user_input` 与 `focus.goal`。
4. **世界身份来自可信钩子** `worldIdentityFor`（部署方按连接/存档提供），不接受模型输入。
5. **执行绑定默认 `portId = "<adapterId>-port"`**，可由部署覆盖；Host 回显绑定，激活时校验一致。
6. **`failed` / `stopped` 可由操作员重启**：`start` 接受 `created`、`failed`、`stopped`；`restore` 仍不自动重启 `failed`。重启保留同一 Session 记录、spec、世界与记忆分区，但会创建新的 core Session；已关闭 core Session 的 transcript 与 Workspace 不迁移，旧 Run 历史仍在存储中但不再出现在该 Session 的 Run 列表。需要延续原 core Session 的操作不走此路径。
7. **`worldSessionId` 首次使用 `sessionKey`，重启使用唯一后缀**：core 对 `worldSessionId` 做唯一约束（含已关闭 Session），因此不能用 `worldKey`；首次启动使用 `sessionKey`，从 `failed` / `stopped` 重启使用 `sessionKey~<随机后缀>` 以避开已关闭 Session 的保留标识。世界身份仍由 `worldKey` / `worldId` / `generation` 记录。
8. **Host 构造与目录布局可注入**：`hostFactory` / `hostDataDirFor` 供 F6 共享 Host 或调整目录；默认仍为每 Session 一个 Host、`adapters/<adapterId>/<sessionKey>/`。
9. **暂停期间的事件（已知限制）**：暂停调用 core `suspendSession`，它会停止 ingress。v1 不额外建立第二条事件通道（那会绕过 L3-E §4.1 的 per-Session P5 绑定）。恢复时通过 `paused` / `offline` 事实说明暂停期间世界可能变化，要求 Agent 重新观察。这一偏差记入 §6 风险表。

验证：

- composition `typecheck` 通过；本批修订后 `npm test -w @ludens/composition` 752/752 通过（复测）。
- 覆盖率：

| 模块 | 行 | 分支 | 函数 | 例外 |
|---|---|---|---|---|
| `session-service.ts` | 96.15% | 91.49% | 89.36% | 未计入的是低层回调（2 个 `host.shutdown().catch(() => undefined)`、默认 `workspaceStoreFor` / `sleep` 闭包与 lcov 对嵌套闭包的归因）；其余为防御/边界分支，包括本批的 `live` 守卫（phase 校验在前，公共路径不可达）、`updateSession` 的 `package_not_found`（静态部署目录在 Session 生命周期内不会消失）、`currentProfile` 的 `profile_not_found` / `profile_revision_mismatch`（采用与装配之间档案再次变更的竞态），以及既有 signal 缺省、非 `Error` 抛出、`lastError` 缺省与执行/订阅闭包等未计入行 |
| `session-state.ts` | 100% | 100% | 100% | 无 |
| `profiles.ts`（`SessionSpecStore.remove`） | 100% | 99.71% | 100% | 唯一的未覆盖分支是既有 `parseSecret` 的读取异常分支（`profiles.ts:492`），不在本批新增路径；`remove` 的两个分支均已覆盖 |
| `connection-schema.ts` | 100% | 100% | 100% | 无 |
| `base-implementations.ts` | 100% | 100% | 100% | 无 |

- 负向断言：Memory 工厂收到的分区来自持久化档案投影（per-world 与 shared 两种）；`SessionService` 在创建、启动、暂停、恢复、关闭全过程中不调用任何 base 实现（spy 计数为 0），且启动后没有活动 Run；brief 交付标记在重启后仍然生效。

### 7.7 评审记录（批次 2）

- 必需 skill：`mattpocock/skills / code-review`（Standards + Spec 两轴）；条件 skill：`codebase-design`（新公共接口与跨层状态机）。
- 第 1 轮 Standards 发现并修复：失败持久化三处重复（`recordFailure`）；事实 signal 三处重复（`sessionFactSignal`）；`bridge` 命名与 `spec` 变量遮蔽（`assembleRuntime` / `specStore`）；消息链（`runtimeOf` / `suspendRuntime` / `restoreRuntime`）；`lastRunEndedAt` / `consecutiveFailedRuns` 无调用路径（移除，F3-T3 再引入）；`let raw` 隐式 `any`；连接 schema 的 enum 对象比较；占位 `invoke` 的错误类型。
- 第 4 轮 Spec 发现并修复：断线离线区间改为进入 `degraded` 时保持开放、恢复时闭合；连接 schema 改用 `Object.hasOwn` 防止原型链绕过（required 与 properties）；补充「已有活动 Workspace 不重写」与「激活后失败释放 lease」测试。
- 第 3 轮 Spec 发现并修复：Workspace 在 restore/resume 时重复注入 brief（现仅首次启动且无活动 Workspace 时写入）；Workspace 写入失败时 Runtime 泄漏（先 `handle.close()` 再关闭 Host）；`driverPort` 未按阶段门控（改为仅在 running/degraded 返回）；`markOpeningDelivered` 不再推进 `lastObservedAt`。
- 第 2 轮 Standards 发现并修复：`worldSessionId` 使用 `sessionKey` 避免 core 的世界级唯一约束冲突；`stopping` 不被 `restore` 复活；F2 plan 失败改用 `activation_failed`；文档计数与状态更新。
- 第 2 轮 Spec 发现并修复：Workspace 写入 `operator_suggested` 目标条目；state/spec 分区交叉校验；shared 分区的 Memory 工厂 spy 断言；模块缺失时的连接脱敏 fail closed；文档测试计数。
- 第 1 轮 Spec 发现并修复：缺少 `stopping` 阶段；首个 Run brief 没有交付标记（新增 `openingRunInput` / `markOpeningDelivered` 与持久化 `briefDelivered`）；连接读视图未脱敏（按 `secretFields`）；暂停期间事件不排队（记录为 v1 已知限制，见 §7.6 决策 8）；共享分区未被 spy 断言；状态文件身份守卫不完整；恢复/重启后 resume 缺少离线事实；健康检查不刷新观察点；`failed` 不再是可启动状态。
- 设计评估（`codebase-design`）：`SessionService` 接口收敛为 `driverPort`；Host 构造/目录与 `sleep` 可注入；state/spec 一致性在装配前校验；保留每 Session 一个 Host（F6 再评估共享）。
- 第 5 轮：Standards 与 Spec 均 PASS（断线区间、原型安全、Workspace 守卫、lease 释放测试确认）。
- 第 5 轮：Standards 与 Spec 均 PASS（活动 Run 先于 opening 检查、信号回填、覆盖数字与例外一致）。
- 未采纳的建议与理由：
  - 测试中 `fixture().then(try/finally)` 样板：共享 setup 已集中在 `fixture` / `seedProfile` / `createAndStart` / `spec` / `expectServiceCode`；剩余 `try/finally` 是资源清理惯例，不承载测试内容。状态记录字面量逐个对应不同状态机场景，合并成表格会隐藏触发失败的字段。
  - `online/offline` 与 `paused` 区间可能重叠：两者都是事实（暂停期间进程也可能停止），分别保留，不合并。

### 7.8 批次 3（F3-T3）记录

状态：已完成（评审 5 轮，最终 PASS）。

实施内容：

1. `src/wakeups.ts`：
   - `sessions/<sessionKey>/wakeup.json` 持久化**唯一**预约（覆盖式），`schedule` 返回被覆盖的旧预约；读取损坏 fail closed；进程内 `subscribe` 用于 Driver 重新定时；
   - `session__schedule_wakeup` 工具：`afterSeconds` 1–3600、可选 `mode`、可选 `note`；只记录预约，不创建 Run、不执行游戏动作。
2. `src/driver.ts`：
   - 只做「现在是否给 Agent 一次思考机会」：`run(trigger)` 或什么都不做；
   - 首个 Run 通过 `openingRunInput` 注入 brief，`markOpeningDelivered` 只在首个 Run 已启动且未失败后持久化；
   - Agent 自约唤醒：到期后发 `scheduled / agent_wakeup`，note 原样作为 `agent_self_note` signal；无 note 时不发 signal；清除预约；重启后发现预约在 Driver 启动前到期，标记 `missed_while_offline` 并由下一个 Run 告知，**不补跑**；
   - 空闲心跳：无活动 Run、无 pending 事件、无开放执行、无未来预约且距上次 Run 超过 `idleHeartbeatSeconds` 时发 `scheduled / idle_heartbeat`；signal 仅含 `idleSeconds / lastRunEndedAt / pendingExecutions / scheduledWakeup / adapterHealth`；指数退避 1×/2×/4×… 至上限（默认 1800 s，由 Session 的 `driver.maxIdleHeartbeatSeconds` 配置）；工具调用或新的 Run 结束后重置；
   - tick 串行执行，避免工具通知与定时器并发触发两次 Run；
   - `maxRunsPerHour` 超限时 Driver 停止发起 Run 并置 `limited`，**不改变 Session 阶段、不降档**。
3. `session-runtime.ts`：新增 `additionalTools` / `additionalResidentToolNames`，供组合层注册 Driver 工具；默认常驻仍只放高频工具。
4. `access-policy.ts`：allowlist 增加 `session__schedule_wakeup`。
5. `session-service.ts`：创建/共享 Wakeup Store；默认注入 wakeup 工具；新增 `adapterHealth`；`driverPort` 保持阶段门控。
6. 测试：`test/wakeups.test.ts`、`test/driver.test.ts`。

本批决策与已知限制：

1. **Run 限额只暂停 Driver**：`SessionService.pause` 会同时停止 ingress，不适合作为限额动作；Driver 用 `limited` 事实停止发起 Run，阶段保持 `running`，F4 展示该事实。不改变档位。
2. **心跳 signal 只有事实**：不含目标、建议或下一步；测试逐字段断言键集合。
3. **重启后的预约不补跑**：仅以 `missed_while_offline` 事实告知。
4. **Driver 不直接调用任何 skill**：负向测试用 base 实现调用计数的 host seam 断言为 0。
5. **外部事件唤醒与执行通知仍由 core P5/P6 负责**；Driver 不重复这些路径。

覆盖率：

| 模块 | 行 | 分支 | 函数 | 例外 |
|---|---|---|---|---|
| `driver.ts` | 97.05% | 95.74% | 89.66% | 未覆盖为信号丢失/异常的防御 catch 与订阅、`wakeup_run_finished` observer 分支；无法通过公开 seam 稳定触发 |
| `wakeups.ts` | 100% | 98.67% | 100% | 无 |
| `session-service.ts`（新增方法） | 100% | 98.45% | 94.44% | 同批次 2 的防御分支与回调 |
| `session-runtime.ts`（新增接缝） | 97.20% | 95.10% | 86.21% | 与 F1 已记录的异常一致；新增 `additionalTools` 行已覆盖 |
| `access-policy.ts` | 100% | 100% | 100% | 新增 allowlist 条目有专门断言 |

测试 seam：

- `createWakeupStore` / `createScheduleWakeupTool().handler`：验证覆盖式预约、损坏文件、参数校验；不覆盖真实模型是否会调用该工具（由脚本化模型驱动）。
- `createSessionDriver({ timer, clock })` + `tick`：确定性验证触发与退避；不覆盖真实定时器线程调度与长时间运行。
- 脚本化 `ModelProvider` 捕获 `ModelRequest`：验证心跳事实、brief、note 与「不重新注入」；不能证明真实模型理解了这些事实。

已知限制（本批）：

1. 被限额或活动 Run 拦下的 opening 不再丢失 service signal：信号在 Run 未能发起或记录失败时回填到 Driver 队列；`maxRunsPerHour` 与 `maxConsecutiveFailedRuns` 只统计 Driver 发起的 Run；core P5/P6 唤醒的 Run 未经 Driver 计数。`maxPendingEvents` / token / 成本上限由 core 与 F4 负责；超限的「通知操作员」由 F4 展示 `DriverStatus.limited`。
2. 重启后若首个 Run 由 core 事件触发，`missed_while_offline` 只会出现在 Driver 随后的 Run；core 没有注入宿主事实的入口。
   心跳在 core 唤醒 Run 结束后通过 observer 重新计时，并把结束时间写回状态；若 observer 事件缺失，仍由 `idleSeconds` 门槛兜底。
3. `wakeup.mode` 已持久化，但档位应用属于 F3-T4。
4. 超限时 Session 阶段保持 `running`，仅 Driver 停止发起 Run；`SessionService.pause` 会同时停止 ingress，不适合作为限额动作。

验证：composition `typecheck` 通过；`npm test -w @ludens/composition` 480/480 通过。

### 7.9 批次 4（F3-T4）记录

状态：已完成（评审 3 轮，最终 PASS）。

实施内容：

1. core 最小接缝（公共合同变更，已按本阶段授权实施并记录）：
   - `MindTrigger` 的 `scheduled` 增加可选 `mode`（Agent 自约唤醒时记录的档位），并在 session / context 校验中限定为 `fast` / `deliberate`；
   - `MindRuntimeReasoningOptions.modeDefaults(trigger)`：由组合层提供**事实到默认档位**的映射；在 Agent 的 pending 请求之后、事件建议之前应用；返回值可声明 `source`（`runtime` / `event` / `agent`），供 ModePolicy 按现有规则处理；
   - `user_input` trigger 增加可选 `opening`，区分「首个 Run」与后续操作员消息；
   - `setNextRunMode` 记录一次性 operator override，抑制该次 Run 的默认档位与事件建议；事件建议也不会覆盖同一 Run 中已消费的 Agent 请求；
   - 新增 `reasoning.onModeChange` 观察提交后的档位变化（审计与测试 seam）；`MindRun` 持久化 `modeDecisionSource`，可从 Session 记录读取每个 Run 的档位来源；
   - `startRun` 从 Session 的 Run 记录统计连续失败次数并传给 ModePolicy；当默认档位与当前一致时仍执行一次事实评估，使连续失败阈值可以升档。
2. `src/mode-defaults.ts`：
   - `resolveModeDefaults(driverConfig)` 合并 `DEFAULT_MODE_DEFAULTS` 与 Session 覆盖；
   - `defaultModeForTrigger` 的事实映射：`user_input(opening: true) → first_run`、其他 `user_input → operator_message`、执行完成/失败 → fast（`source: "event"`，保留 ModePolicy 的连续失败升级）、`agent_wakeup → trigger.mode`（`source: "agent"`，尊重 `honorAgentRequest` 与预算）或默认 fast、`idle_heartbeat → idle_heartbeat`、`session_start → first_run`；`game_event` 返回 undefined，交给适配器的 `EventHandling`。
3. `session-service.ts`：按持久化 spec 构造 `reasoning.modeDefaults` 传给 Runtime；Driver 的 `agent_wakeup` trigger 带上 `wakeup.mode`。
4. 常驻工具：默认 resident 列表收敛为 §3.4 的九项（含 `reasoning__request_mode`、`session__schedule_wakeup`）；`skill__manage` 移入按需包 `skill-access`，e2e 通过 `system_tools__load` 加载后执行管理。两种心智共享同一工具注册表与同一系统前缀。
5. 测试：
   - core：`event.test.ts` 新增「trigger 默认生效」「operator override 抑制默认」「非函数 modeDefaults 配置报错」「event 来源失败默认不强制降档」；
   - composition：`mode-defaults.test.ts` 表驱动（含 opening / operator_message 覆盖、source）；Driver 测试覆盖首 Run deliberate、心跳 fast、Session 覆盖、Agent 自约（source `agent_request`）、operator 覆盖（source `manual`）、`lastModeDecision`、系统前缀与**完整工具定义**逐字一致。

决策与限制：

1. `user_input` 同时覆盖首个 Run 与操作员消息，默认 deliberate（§3.3 两行一致）。
2. 适配器事件的档位仍由适配器的 `EventHandling` 提示决定；组合层不为事件猜测档位。
3. 默认档位只影响「未显式选择」的 Run，不改变 Agent 的请求与 operator 的显式覆盖；不选择目标或策略。
4. `modeDefaults` 是 core 运行入口的最小扩展；如果以后需要更复杂的事实映射，仍由组合层提供函数。
5. **operator override 只在内存中保留一次 Run**：进程重启会丢失「抑制下一次默认」的标记，但已切换的档位仍持久化在 Session 中；`closeSession` 会清理该标记。记录为已知限制。

覆盖率：

| 模块 | 行 | 分支 | 函数 | 例外 |
|---|---|---|---|---|
| `mode-defaults.ts` | 100% | 100% | 100% | 无 |
| `driver.ts` | 97.08% | 95.80% | 89.66% | 与批次 3 相同的防御 catch / observer 分支 |

core 的 `startRun` 默认档位、`user_input.opening`、`scheduled.mode` 与非函数配置校验由 `event.test.ts` 的四个新用例覆盖；`ModeChangeRecord` 由组合层 `lastModeDecision` 暴露并测试。

验证：根 `typecheck` 通过；core 2127/2127、composition 497/497 通过。

### 7.10 评审记录（批次 4）

- 必需 skill：`mattpocock/skills / code-review`（Standards + Spec）；条件 skill：`codebase-design`（core 公共合同与跨层默认档位）。
- 第 1 轮发现并修复：`operator_message` 无调用路径（新增 `user_input.opening` 区分首 Run 与操作员消息）；`modeDefaults`/`onModeChange` 未做函数校验（`assertFunction`）；执行失败默认绕过 ModePolicy（改为 `source: "event"`）；Agent 自约档位绕过 agent 策略（`source: "agent"`）；事件建议可覆盖已消费的 Agent 请求（增加 gating）；operator override 未阻止事件建议；`manualModeOverrides` 未清理；`decisionSource` 无读取 seam（`onModeChange` + `MindRun.modeDecisionSource` + `lastModeDecision`）；resident 列表含 `skill__manage`（移入按需包，e2e 显式加载）；工具列表字节断言不完整（比较完整定义）。
- 第 2 轮发现并修复：真实 `openingRunInput` 未设置 `opening`（已设置）；`recentFailures` 未传入 ModePolicy（从 Run 历史计算并传入）；默认与当前档位相同时仍执行一次事实评估，使连续失败可升档；operator override 的关闭清理。
- 第 3 轮：Standards 与 Spec 均 PASS。
- 设计评估（`codebase-design`）：确认 `modeDefaults(trigger)` 是正确接缝；组合层映射独立成模块；无策略泄漏。未采纳：`modeDecisionSource` 字面量联合在 core 多处重复；作为后续小型整理项。

### 7.11 批次 5（F3-T5）记录

状态：已完成（评审 5 轮，Standards + Spec + codebase-design 均 PASS）。

实施内容：

1. `src/reflex.ts`：
   - `StandingOrder` 持久化在 `sessions/<sessionKey>/reflex.json`；**只有 Agent 工具**能创建（store `origin: "agent_tool"`，其他来源直接拒绝）；
   - 条件 DSL：字段白名单 `type / source / category / urgency / timestamp`，操作符 `eq / ne / lt / gt / in / exists`；不接受 payload 字段；
   - 工具 `reflex__set` / `reflex__clear` / `reflex__list`，带有效期、最大触发次数、冷却；
   - 匹配与执行引擎：按信号 id 去重；每个信号对每个订单最多执行一次；执行期间不接受新的匹配信号（不级联；P5 仍照常把真实事件交给 Agent）；过期、上限、冷却都不执行；触发计数通过存储的原子 `recordTrigger` 更新；
   - 通知：启动成功发 `standing_order_started`，未启动发 `standing_order_not_started`（含 code/reason），执行异常也作为 `not_started` 事实通知；L4 终态通过订阅发 `standing_order_finished`（completed/failed/cancelled），全部带 `actor: "agent_standing_order"`。
2. `session-runtime.ts`：
   - 新增只读 `onSignal` 观察器（与 P5 同一 normalizer，不建立第二条 ingress）；
   - `standingOrderExecutor`：解析 exact SkillRef → 生成并持久化 L4 material → `l4.start`；material 持久化失败返回 `material_failed`，冲突返回 `duplicate_execution`，不重写订单；origin 的 turn/run 以 `agent_standing_order:` 前缀标记来源；
   - `standingOrderResults`：只转发**本 Session** 的常备响应执行的 L4 终态事件（执行 id 带 Session 前缀）。
3. `session-service.ts`：
   - `spec.driver.reflexEnabled` 为 true 时创建 Reflex Store/工具/按需包 `reflex`，扩展 accessPolicy 允许三个工具；wakeup 工具与 reflex 工具合并注册（有共存断言）；
   - 事件观察接入 Reflex engine；`onReflexTriggered` / `onReflexError` 由宿主接线；新增 `subscribeReflexTriggers` 供 Driver 组合层接线，Driver 在 `start` 时自动订阅并以 `notifyReflexResult`（trigger `scheduled / reflex_result`，默认 fast）转达结果；启动失败/被拒绝的通知立即触发，成功执行则等 L4 终态后触发；
   - `standingOrderExecutor` 只允许执行**已记录、技能与输入完全匹配**的 Agent 订单，并校验 `triggerIndex === triggerCount + 1`、有效期、冷却与触发上限；任一不满足返回 `not_authorized`；
   - 新增 `subscribeSignals` 只读 seam；单个订阅者异常不会打断 P5。
4. 测试：`reflex.test.ts`（存储、条件、工具、匹配、引擎、拒绝/异常）、SessionService 端到端（真实 move 事件 → 订单执行 → notice）。

决策与限制：

1. **执行记录**：常备响应由 L4 直接执行，**不经过 P6 journal/notice**；执行证据来自 L4 状态/事件与 reflex store 的触发计数，结果以 `reflex_result` 事实 signal 通知 Agent，记账为 `agent_standing_order`（origin 前缀 + 通知 `actor`）。这是 F3-T5 的 v1 取舍；取消只覆盖「未来触发」（`reflex__clear` 不取消已开始的 L4 执行），若需要 P6 的取消/Notice 语义，再扩展执行通道，README 已把该扩展列为后续项。
2. 常备响应默认关闭（`reflexEnabled`），不改变 Agent 的请求/操作员覆盖优先级。
3. 条件只读事件事实，不解析文本、不产生新目标。v1 白名单是通用 `GameSignal` 字段（`type/source/category/urgency/timestamp`），不是适配器事件合同里的嵌套字段；字段级白名单留给 F3a/F6 的合同扩展。
   事件 tap 在 P5 接收入口之前观察 stamped signal，因此 reflex 可能先看到随后被 P5 判定为 stale/duplicate 的信号；按 id 去重降低重放影响，但不改变 P5 自身判定。
4. 循环：同一订单最多执行 `maxTriggers` 次；结果通知不会再触发订单。v1 没有额外的循环检测器；达到上限只是停止匹配，不修改订单，也不生成建议。

覆盖率：

| 模块 | 行 | 分支 | 函数 | 例外 |
|---|---|---|---|---|
| `reflex.ts` | 99.00% | 95.88% | 100% | 少量防御参数分支 |
| `session-service.ts` | 97.50% | 95.18% | 92.00% | 宿主回调/异常归因与防御分支 |
| `session-runtime.ts` | 96.21% | 95.04% | 84.85% | 新增 executor 行走过成功/冲突/不可用；剩余为 F1 已记录异常 |
| `driver.ts` | 95.65% | 95.30% | 75.00% | 与批次 3 相同的防御 catch / observer 分支；新增订阅/时钟闭包未计入 |
| `mode-defaults.ts` | 100% | 100% | 100% | 无 |

验证：根 `typecheck` 通过；core 2127/2127、composition 513/513（连续 3 次稳定）通过。

### 7.12 评审记录（批次 5）

- 必需 skill：`mattpocock/skills / code-review`（Standards + Spec）；条件 skill：`codebase-design`。
- 第 5 轮：三路评审 PASS（类型化 notice outcome 确认，无遗留阻塞）。
- 第 4 轮发现并修复：`onNotice` 增加类型化 `outcome`，服务按字段而非序列化文本控制唤醒；执行跟踪在 execute 包装层登记并带 pending 槽与 10 分钟 TTL；e2e 重新加入 Agent 工具路径。
- 第 3 轮发现并修复：活动常备执行改为按类型化结果在 execute 包装层登记（含 pending 槽），执行结束/TTL（10 分钟）自动清理，避免解析通知文本和快速终态竞态；e2e 重新加入并改为真实的 `system_tools__load` + `reflex__set` + `skill__execute` 路径；补充执行预算（过期/冷却/上限/过期索引）与 reflex 触发订阅测试；executor 测试事件类型改为不匹配以保证确定性。
- 第 2 轮发现并修复：执行结果订阅按 Session 过滤（执行 id 带 Session 前缀），避免跨 Session 通知/唤醒；公开 executor 增加触发预算/有效期/冷却/上限校验；`subscribeReflexTriggers` 与 Driver 自动接线（成功执行等 terminal 再唤醒，失败立即唤醒）；e2e 改为模型通过 `system_tools__load` + `reflex__set` 注册、再用 `skill__execute` 触发真实事件，不再由测试直接写 store；稳定了 executor 测试（事件类型不匹配以避免竞态）。
- 第 1 轮发现并修复：通知区分 acceptance/terminal（started/not_started/finished）；material 失败不再吞掉（`material_failed`）；公开 executor 增加订单授权校验（未记录/不匹配 → `not_authorized`）；工具注册重复键导致 wakeup 工具被覆盖（合并数组 + 共存断言）；execute 异常转为事实通知；取消/失败模式写入文档；执行 origin 加 `agent_standing_order` 前缀；`reflexCooldownSeconds` 接入默认冷却；触发计数原子化；信号 id 去重；监听者异常隔离；e2e 改为通过 Agent 工具创建订单；补充 fast Run 转达（`driver.notifyReflexResult` + `reflex_result` 默认档位）。
- 未采纳/后续：适配器事件合同的字段级白名单（F3a/F6）；P6 journal/取消语义（后续执行通道扩展）；循环检测器（v1 仅上限停止）；真实 grant 拒绝的单测（由 L4 的 grant 测试覆盖，reflex 用注入结果验证通知路径）。

### 7.13 阶段完成汇总（F3）

- 批次 1：`feat(composition): add session profile and spec stores`（`207c48b`）
- 批次 2：`feat(composition): manage session lifecycle and recovery`（`baa1e1e`）
- 批次 3：`feat(composition): drive sessions from wakeups and heartbeats`（`8734540`）
- 批次 4：`feat(composition): apply fact-derived reasoning modes`（`19258a5`）
- 批次 5：`feat(composition): execute agent standing responses`（本批提交）

验收结果：

1. 自主性负向测试：Driver/组合层不调用 Skill、不创建 Run（除 Driver 的显式调度）；心跳事实逐字断言；brief 只交付一次；暂停/离线标为 unknown；限额只暂停 Driver。
2. 双心智：事实默认档位、Agent/事件/操作员优先级、`modeDecisionSource` 可查、系统前缀与完整工具定义字节一致。
3. 自驱：执行通知/游戏事件仍由 core P5/P6 负责；自约唤醒、心跳与退避、missed_while_offline、混合边界已覆盖。
4. 常备响应：仅 Agent 工具创建；有效期/上限/冷却/原子计数；无级联；结果以 started/not_started/finished 事实通知；执行/通知/唤醒接线完成。
5. 已知限制：暂停期间事件不入队；限额只统计 Driver Run；P6 取消/Notice 与适配器字段级白名单、循环检测器留待后续；operator override 内存一次性标记。

### 7.14 操作员 Session 管理修订记录（2026-11-20）

触发：操作员要求档案编辑不再强制新建 Session，Session 的命名空间/连接/limits/driver 可编辑，非活动 Session 可删除（控制台二次确认）。

实施：

1. `adoptLatestProfile`：`start` / `resume` / `restore` 与 `updateSession` 采用最新档案 revision；保持记忆分区 pin；采用不是观察，不推进 `lastObservedAt`。`resume` 先关闭旧档案 runtime，再写 `recovering` 并重建；重建失败记 `failed`。
2. `updateSession` / `deleteSession`：仅 `created` / `failed` / `stopped`；身份字段不可变；连接缺省保留持久值并按 schema 与 `worldIdentityFor` 复核；显式 `null` 拒绝；编辑不抹除 `lastError`；删除清理 state/spec/workspace 与按 `hostDataDirFor` 解析的适配器目录。
3. 控制面：`PUT /api/v1/sessions/:key`（未知字段 400、revision 守卫、`publicState` 脱敏）与 `DELETE`（先服务校验，拒绝时不停 Driver）。
4. 控制台：非活动 Session 的设置面板与删除按钮；连接框默认留空避免回写 `***`；删除走二次确认对话框。
5. 测试：取消/拒绝、离线区间、不同世界身份、内存分区变化、注入 Host 目录、spec/profile 缺失、空连接、停止态更新、控制台提交与对话框。

评审：

- 必需 skill：`mattpocock/skills / code-review`（Standards + Spec 两轴）。
- 条件 skill：`codebase-design`（公共 HTTP/服务契约与跨层 Session 状态）；`diagnosing-bugs`、`differential-review` 不适用（非根因排查、非权限/迁移/高风险安全改动）。
- 共 6 轮：第 1 轮 Standards/第 1 轮 Spec 发现并修复接口契约、覆盖、revision 校验、离线区间、注入目录等问题；第 2–5 轮双轴 PASS 并完成非阻塞加固；第 6 轮文档/测试复核 PASS。
- 最终覆盖：`session-service.ts` 96.15/91.49/89.36；`session-state.ts` 100/100/100；`profiles.ts` 100/99.71/100（唯一未覆盖为既有 `parseSecret` 异常分支）。
- 结果：PASS，无遗留阻塞项。

### 7.15 空间 Resource Provider 接线（2026-11-20）

- `GameAdapterModule` 新增可选 `spatialFor({environment, world, dimension})`；`AdapterEnvironmentFacts` 新增可选 `dimension`。值与 target/limits 均由部署侧适配器提供，composition 不猜测。
- `resolveAdapterSpatialOptions` 仅在模块提供 hook 且 `host.spatialFacts` 存在时解析；`representation`/`target`/`limits` 使用 L5 校验函数 fail closed。
- `assembleRuntime` 将解析结果作为 `spatial` 传给 `createSessionRuntime`，由它转发 `createCognitionLayer`；缺失时不装配 P7 spatial provider，不伪造能力。
- 访问策略与常驻工具列表不变；Agent 仍通过既有 `resource__query {source:"spatial"}` / `resource__read {providerId:"minecraft-spatial-facts"}` 使用。
- 测试：`adapter-module.test.ts` 覆盖正常、缺失 hook/facts、hook 不调用、畸形 answer/space/representation/target/source；覆盖率 `adapter-module.ts` 100/100/100。
- 已知测试缺口：未有服务级集成测试断言 `assembleRuntime` 把 spatial 转发给 `createSessionRuntime`；解析器与运行时转发分别由单元测试和既有 session-runtime/cognition 测试覆盖，未在服务层重复。

### 7.16 LLM 输入/输出调试记录（2026-11-21）

- `SessionSpec.debug?: { llmTrace?: boolean }`，默认关闭；创建向导与 Session 设置均可开关，非活动 Session 可编辑。
- 开启后 composition 用 `createLlmTraceRecorder` 包装该 Session 的 `ModelProvider`：每次 `generate()` 在
  `sessions/<sessionKey>/llm-traces/<callId>/` 写入 `input.json`（精确 messages/tools/
  maxOutputTokens/metadata）、`output.json`（content/reasoningContent/toolCalls/finishReason/usage）
  与 `meta.json`（时间、模型、计数、耗时、运行关联、状态）。写文件失败不影响模型调用或游戏。
- 读取按需：`GET /sessions/:key/llm-traces`（列表，`limit` 1–200）与
  `GET /sessions/:key/llm-traces/:callId`（详情）；停止的 Session 也可读取历史。
- 控制台 LLM 追踪页列出记录，点击后在下方左右两栏展示输入（消息、工具 schema）与输出
  （reasoning/想法、content、toolCalls、finishReason、usage）。
- 删除 Session 时 `sessions/<key>` 一并移除，调试文件不进入长期记忆或审计。
- 测试：recorder 成功/失败/缺目录；Session 开启/关闭开关写入行为；路由列表/详情/404/非法 limit；控制台 API 与页面点击展开。
- 实现取舍：同一 `requestId` 再次出现时使用 `<callId>-2` 目录，不覆盖旧记录；写入使用临时文件 + rename；输入写与模型调用并行，失败被吞掉。未设置文件大小上限：完整 prompt 可能较大，调试目录仅位于操作员本地数据目录，应限制访问权限。
- 覆盖率：`llm-trace.ts` 行 98.37%、分支 92.66%、函数 94.74%；未覆盖为 trace 目录创建/rename 的非 EEXIST IO 防御分支与畸形 meta 的早退分支，属可记录例外。

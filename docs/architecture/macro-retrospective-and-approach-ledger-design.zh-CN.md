# 宏观复盘回合与跨阶段方案账本架构设计方案

> 状态：**提案记录（未实现，待主线实测验证后视效果启动）**  
> 日期：2026-12-03  
> 适用范围：`@ludens/core/context-state`、`@ludens/cognitive-resources/cognition/economics`、`@ludens/composition`  
> 已锁定设计决策：
> 1. **单回合硬门控**：`macro_retrospective` 回合通过运行时 `ToolAccessPolicy` 硬门控暂挂动作派发工具（不改系统提示词、不改 LLM `tools` Schema 列表），回合结束后无条件恢复。
> 2. **极简接口**：结构化 `approach` 仅挂载于 `horizon: "project"` 工作区，不向 `stage` 扩散重复字段。

---

## 1. 背景与核心问题

在长周期自主运行中，Agent 容易陷入一类跨场景同构的**局部贪心死循环（Local Greedy Trap）**：
- **低阶易耗品死循环**：装备/工具在探索或战斗中反复损毁 → 回退采集低阶材料重做同档次装备 → 再次出发损毁，主线里程碑长期零推进；
- **长途人肉通勤死循环**：反复在已知路径上往返数百米搬运小批量物资，通勤占去绝大部分在线时间，却从不停下来修路、建中转站或打通快速通道；
- **单点低产能死循环**：面对大宗产出需求，长期用单台初级设施或低阶工具硬磨，不投入前置成本升级产能。

### 1.1 现有机制的三个结构性断点

仓库目前已有 `stage_review`（`packages/composition/src/affect-controller.ts`）、30 分钟损耗率 `BURN_WINDOW_MS` 与 `project_milestone_stagnation`（`packages/composition/src/goal-progress.ts`）以及经济机会成本模块（`packages/cognitive-resources/src/cognition/economics`），但仍存在三处断点：

1. **跨 Stage 成本失忆，缺少“方案（Approach）”维度的累计账本**
   - `WorkingContext.currentMethod` 只是无结构短文本，没有像 `WorkingContextConstraint.revisitWhen` 那样表达前提假设与预期投入规模。
   - `GoalProgressTracker` 仅维护 30 分钟滑动窗口损耗与短期已关闭 Stage 环形缓冲。当一次循环横跨 3–5 个 Stage（40–60 分钟）时，投入在同一里程碑上的累计耗时、返工占比、耐久/物资折旧随 Stage 关闭而消散。
2. **`deliberate` 升级仍暴露在“即时动作派发压力”下**
   - `SessionDriver` 中的 `consumeGoalStagnationEscalation` 仅在 `idle_heartbeat` 时升级为 `deliberate`；而在常规事件或执行完成触发的回合里，`stage_review` 只是输入流中的一条普通 JSON 信号，同时 `skill__execute` / `skill__sequence` 在同一回合立即可调。模型在“立刻决定下一步动作”的在线压力下，极易顺手派发眼前的修补动作（System 1 反射），跳过了真正的方案证伪与替代评估（System 2 复盘）。
3. **经济认知缺少“重复折旧（OpEx）vs 前置升级（CapEx）”的算术桥接**
   - `compareEconomicCandidates` 仅对比单次静态投入，无法结合实测单 Stage 损耗率计算“继续按原方案尝试 $N$ 次的累计消耗”与“一次性前置投资 + 后续低损耗”的**回本临界尝试次数（Breakeven Attempts）**。

---

## 2. 架构边界与 `AGENTS.md` 合规性约束

| 维度 | 所属层级与硬约束 |
| :--- | :--- |
| **模块分层（§1, §4）** | `WorkingContextApproach` 属于 Shared Infrastructure（`context-state`）；`ApproachExpenditureLedger` 与 `macro_retrospective` 调度属于 Composition 事实追踪与运行编排；摊销回本计算属于 Cognitive Core（`economics`）。**不引入任何特定游戏的物品名、配方、维度或玩法概念。** |
| **自主权边界（§2.1, §2.2）** | 框架只负责统计客观账本、在安全边界提供一次无动作压力的思考回合，并暴露确定性算术工具。**绝不自动改写目标、绝不替 Agent 选择升级路线、绝不强制要求修改方案才能退出复盘**——Agent 拥有显式确认继续原方案（`reaffirmApproach`）或直接结束复盘回合的完整权利。 |
| **安全与中断边界（§2.3）** | `macro_retrospective` **仅在无在途执行的静止边界（Quiescent Seam）触发**，绝不在战斗、避险、反射（Reflex）抢占或长耗时动作执行中途截断控制流。 |
| **离线与证据（§2.4, §3.3）** | 所有耗时统计强制经由 `computeOnlineElapsedMs` 扣除 `offlineIntervals` 与 `pausedIntervals`；物资与耐久损耗严格复用 `ledgerLosses()` 的已验证容器覆盖规则，容器未验证时绝不伪造损耗或库存。 |
| **Prompt Cache 保温（§5）** | **不修改 `STABLE_SYSTEM_PROMPT`，不动态增删发送给模型的 `tools` 定义列表**。复盘账本注入 `<runtime_context>` 动态尾部；单回合硬门控在 `ToolAccessPolicy.check()` 执行期拦截，KV Cache 前缀 100% 命中。 |

---

## 3. 总体数据流与控制流

```mermaid
flowchart LR
    subgraph M1["模块 1：Project 方案承诺与跨 Stage 归集账本"]
        APP["WorkingContext.approach<br/>(仅限 horizon:'project')"]
        LEDGER["ApproachExpenditureLedger<br/>(跨子 Stage 累计耗时/返工/通勤/实测损耗)"]
    end

    subgraph M2["模块 2：静止边界触发与单回合硬门控复盘"]
        SEAM["静止边界检查<br/>(activeExecId === undefined 且冷却已满)"]
        RETRO["macro_retrospective Run (deliberate)<br/>ToolAccessPolicy 单回合硬拦截动作派发"]
    end

    subgraph M3["模块 3：OpEx vs CapEx 摊销算术桥"]
        BASE["实测消耗率与已验证库存 Runway"]
        BREAKEVEN["compareEconomicCandidates<br/>回本尝试次数纯代数计算"]
    end

    APP --> LEDGER
    LEDGER -->|"连续多 Stage 零里程碑完成 + 超预期/高返工/高折旧"| SEAM
    SEAM --> RETRO
    LEDGER --> BASE --> RETRO
    RETRO <-->|"查阅百科/世界状态 & cognitive__analyze"| BREAKEVEN
    RETRO -->|"Agent 自主决策：<br/>① milestoneOps 插入前置投资 + setApproach<br/>② 调整约束/切换 agenda<br/>③ reaffirmApproach 继续原方案"| APP
```

---

## 4. 分模块详细规格

### 4.1 模块 1：`horizon: "project"` 极简方案承诺与跨 Stage 账本

#### 4.1.1 `@ludens/core/context-state` 契约扩展（极简接口）

涉及文件：
- `packages/core/src/context-state/workspace-types.ts`
- `packages/core/src/context-state/workspace-store.ts`
- `packages/core/src/context-state/workspace-tools.ts`
- `packages/core/src/context-state/workspace-overview.ts`

**设计约束**：`approach` **仅允许在 `horizon === "project"` 的工作区上创建或更新**；对 `horizon === "stage"` 或未声明 `project` 的工作区传入 `setApproach` / `reaffirmApproach` 时，直接在工具校验边界返回 `WorkingContextError("invalid_request", "approach is only supported on horizon:'project' workspaces")`。保留 `currentMethod?: string` 原有行为不变。

```ts
export interface WorkingContextApproach {
  /** Store 在每次 setApproach 时生成的单调短 ID（如 "app_1", "app_2"），用于账本分桶隔离 */
  readonly id: string;
  /** Agent 对当前主攻路径/方案档次的简明陈述（上限 MAX_PLAN_TEXT_CHARS = 240） */
  readonly summary: string;
  /** 可选绑定的目标 Milestone ID（必须存在于当前 project.milestones 且未 dropped） */
  readonly targetMilestoneId?: string;
  /** Agent 预估达成当前里程碑所需的 Stage 数上限（正整数，可选） */
  readonly expectedStages?: number;
  /** 可观测的重审条件（与 WorkingContextConstraint.revisitWhen 同构，上限 240 字符） */
  readonly revisitWhen?: string;
  /** Agent 最近一次调用 reaffirmApproach 时的累计子 Stage 计数快照（内部由运行时/工具传入或递增） */
  readonly reaffirmedAt?: number;
  readonly declaredAt: number;
}

export interface WorkingContextApproachInput {
  readonly summary: string;
  readonly targetMilestoneId?: string;
  readonly expectedStages?: number;
  readonly revisitWhen?: string;
}
```

`UpdateWorkingContextInput` 与 `CreateWorkingContextInput` 仅增加最小字段：
- `CreateWorkingContextInput`：`approach?: WorkingContextApproachInput`（仅 `horizon: "project"` 合法）。
- `UpdateWorkingContextInput`：
  - `setApproach?: WorkingContextApproachInput | null`（传入对象生成新 `approach.id`；传入 `null` 清空当前 `approach`）。
  - `reaffirmApproach?: boolean`（保持同一 `approach.id` 不变，仅更新 `reaffirmedAt` 时间戳，供 Agent 在复盘后表达“确认继续当前方案”）。

**Project Header 渲染规则（`workspace-overview.ts`）**：
- 在 `renderProjectHeader` 中，若 `project.approach` 存在，仅渲染**单行紧凑摘要**（控制在 160 字符预算内），例如：
  `- Approach (app_2 -> m_2, est <=2 stages): <summary> [revisit: <revisitWhen>]`
- 若 `runtimeFacts.approachLedgerFact` 存在且 `closedStagesWithoutMilestone >= 1`，追加单行客观账本摘要（见 4.1.2）。

#### 4.1.2 `@ludens/composition/goal-progress` 跨 Stage 归集账本

涉及文件：
- `packages/composition/src/goal-progress.ts`
- `packages/core/src/context-state/workspace-overview.ts`（`WorkspaceRuntimeFacts` 类型扩展）

**归集主键（Scope Key）**：
- 当存在活跃或关联的父级 `project` 工作区时，账本按如下主键归集：
  `scopeKey = "${project.workspaceId}:${activeMilestoneId ?? "__project__"}:${project.approach?.id ?? "__implicit__"}"`
  （即使 Agent 未主动调用 `setApproach`，`__implicit__` 桶依然自动归集跨 Stage 消耗，保证零配置兜底生效。）

**归集生命周期与重置规则**：
- 每当子 `stage` 运行或关闭时，将该 Stage 的在线时长（`onlineMs`）、活动类别（`goalKind ?? inferredGoalKind`）、移动与已知路径通勤（`stageMovementOnlineMs`、`knownCommuteM`）、Detour 次数与时长、经 `ledgerLosses()` 验证的净物资/耐久损耗，以及高优受挫事件计数累加到当前 `scopeKey` 账本中。
- **重置清零条件**（满足任一即重置）：
  1. 父 `project` 中任一 Milestone 状态新近跃迁为 `"done"`（说明产生了实质里程碑推进）；
  2. 父 `project.approach?.id` 发生变化（说明 Agent 主动切换了方案，新方案从零计账）；
  3. 父 `project` 关闭或切换为另一个 `projectWorkspaceId`。

**输出事实结构（挂载于 `WorkspaceRuntimeFacts.approachLedgerFact`）**：

```ts
export interface ApproachExpenditureLedgerFact {
  readonly projectWorkspaceId: string;
  readonly targetMilestoneId?: string;
  readonly approachId?: string;
  readonly expectedStages?: number;
  readonly closedStagesWithoutMilestone: number;
  readonly stagesSinceLastRetrospective: number;
  readonly totalOnlineMs: number;
  /** gathering + production Stage 在线耗时 + detourOnlineMs 之和 */
  readonly reworkAndUpkeepOnlineMs: number;
  readonly totalMovementOnlineMs: number;
  readonly totalKnownCommuteM: number;
  readonly detourCount: number;
  readonly setbackCount: number;
  readonly byGoalKind: Readonly<Partial<Record<WorkingContextGoalKind, {
    readonly stages: number;
    readonly onlineMs: number;
  }>>>;
  /** Top-K（默认最多 4 项）累计损耗最高的已验证资源或耐久项 */
  readonly topLosses: ReadonlyArray<{
    readonly resource: string;
    readonly kind: "count" | "durability";
    readonly totalConsumed: number;
    readonly meanPerStage: number;
    /** 仅当携带量与已验证容器完整（storageComplete !== false）时计算：available / meanPerStage */
    readonly verifiedStageRunway?: number;
  }>;
}
```

**持久化**：
- 随 `ExplorationLedgerFile`（`exploration-ledger.json`）增量持久化可选字段 `approachLedger?: PersistedApproachLedgerState`，缺失时平滑回退为空状态，完全兼容旧存档。

---

### 4.2 模块 2：`macro_retrospective` 宏观复盘回合与单回合硬门控

涉及文件：
- `packages/core/src/session/types.ts`（或复用现有 `MindTrigger` 的 `scheduled.reason: string`）
- `packages/composition/src/mode-defaults.ts`
- `packages/composition/src/access-policy.ts`
- `packages/composition/src/driver.ts`
- `packages/composition/src/session-service.ts`

#### 4.2.1 触发条件与静止边界（Quiescent Seam）

在 `GoalProgressTracker` 中维护 `pendingMacroRetrospective: boolean` 与 `lastRetrospectiveAtStageCount: number`：

1. **前置静止条件（由 `SessionDriver.evaluate` 强制把关）**：
   - `status.activeRun === undefined`
   - 待处理紧急/常规 `pendingEvents === 0`（已先排空 adapter 事件队列）
   - 无待处理的 `pendingReflexWakeup` 与 `pendingContinuationWakeup`
   - **`activeExecId === undefined`**（当前没有任何在途长耗时动作）
2. **账本触发阈值（满足冷却条件 `stagesSinceLastRetrospective >= 3` 且满足下列任一条）**：
   - **显式预期证伪**：`expectedStages !== undefined && closedStagesWithoutMilestone > expectedStages`（若 Agent 调用过 `reaffirmApproach`，则从确认时的 Stage 数起再宽限 `max(2, expectedStages)` 个 Stage）；
   - **高返工/高折旧停滞**：`closedStagesWithoutMilestone >= 3` 且满足其一：
     - `reworkRatio = reworkAndUpkeepOnlineMs / Math.max(1, totalOnlineMs) >= 0.45`（近半以上时间花在反复采集/制造/Detour 补给）；
     - `commuteRatio = totalMovementOnlineMs / Math.max(1, totalOnlineMs) >= 0.50 && totalKnownCommuteM >= 1_000`（一半以上时间花在重复跑已知通勤路）；
     - `setbackCount >= 2` 或任一关键损耗项 `verifiedStageRunway !== undefined && verifiedStageRunway < 1.5`；
   - **情感里程碑停滞汇聚**：`AffectSessionController` 当轮产生 `milestone_stalled` 触发器时，合并进入同一次 `macro_retrospective`（避免背靠背触发两次复盘）。

#### 4.2.2 `mode-defaults.ts` 路由

在 `defaultModeForTrigger` 的 `case "scheduled":` 中新增分支：

```ts
if (trigger.reason === "macro_retrospective") {
  return {
    mode: "deliberate",
    reason: "runtime escalation: cross-stage expenditure retrospective",
    source: "runtime",
  };
}
```

#### 4.2.3 单回合 `ToolAccessPolicy` 硬门控（零 Cache 污染、防死锁）

修改 `packages/composition/src/access-policy.ts`：

```ts
export const RETROSPECTIVE_GATED_ACTION_TOOLS: ReadonlySet<string> = new Set([
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_QUEUE_NEXT_TOOL_NAME,
]);

export interface ToolAccessPolicyOptions {
  readonly allowedTools?: readonly string[];
  /** 返回当前调用所在的 Session 是否正处于单回合宏观复盘门控中 */
  readonly isMacroRetrospectiveActive?: (request: ToolAccessRequest) => boolean;
}
```

当 `isMacroRetrospectiveActive(request) === true` 且 `RETROSPECTIVE_GATED_ACTION_TOOLS.has(request.tool.name)` 时，`check()` 返回：

```ts
{
  allowed: false,
  code: "unavailable",
  reason:
    "macro_retrospective turn: external action dispatch (skill__execute, skill__sequence, skill__queue_next) is paused for this single review turn. Inspect world/knowledge/economic facts and record your workspace decision (update milestones/approach, switch agenda, or reaffirmApproach to keep the current plan); full action tools resume immediately on the next turn.",
}
```

**门控期间完全开放的工具集**：
- 只读状态与知识检索：`world__status`、`resource__query`、`resource__read`、`capability__list`、`skill__status`、`skill__result`
- 认知与经济算术：`cognitive__analyze`
- 决策落盘与后台派生任务：`context__read`、`context__workspace`、`context__agenda`、`context__commit`、`memory__record`、`blueprint__plan`、`blueprint__design`、`skill__author`、`skill__manage`

**无死锁保证（`SessionService` + `SessionDriver`）**：
- 因为单个 `Session` 同一时刻最多只有一个活跃 `MindRun`（由 `MindRuntimeInst` 串行锁保证），`SessionService` 暴露 `withMacroRetrospectiveGate<T>(sessionKey: string, fn: () => Promise<T>): Promise<T>`：
  ```ts
  macroRetrospectiveSessions.add(sessionKey);
  try {
    return await fn();
  } finally {
    macroRetrospectiveSessions.delete(sessionKey);
  }
  ```
- 无论该 `Run` 正常完成、模型未调用任何工具、超时还是抛出异常，`finally` 块保证门控状态 **100% 在当轮结束时清除**。
- 当轮结束后，`SessionDriver` 保持现有的 `ACTIVE_WORKSPACE_FOLLOWUP_MS`（3 秒）快速跟进调度，下一回合即刻恢复正常执行能力。

#### 4.2.4 注入 `<runtime_context>` 的复盘信号格式

`macro_retrospective` 启动时附带一条结构化 `ContextSignal`（`source: "macro_retrospective"`）：

```json
{
  "fact": "macro_retrospective",
  "actionDispatchPausedForThisTurn": true,
  "triggerReasons": ["high_rework_ratio", "low_verified_runway"],
  "approachLedger": {
    "projectWorkspaceId": "ws_proj_1",
    "targetMilestoneId": "m_2",
    "approachId": "app_1",
    "closedStagesWithoutMilestone": 3,
    "totalOnlineMinutes": 38,
    "reworkAndUpkeepMinutes": 22,
    "knownCommuteMeters": 1450,
    "topLosses": [
      { "resource": "iron_chestplate", "kind": "durability", "totalConsumed": 480, "meanPerStage": 160, "verifiedStageRunway": 0 }
    ]
  },
  "note": "Single-turn strategic retrospective (mutating action tools are paused for this turn only and resume automatically next turn). Review cumulative stage expenditure vs milestone progress. You may query knowledge/world/cognitive__analyze to compare upfront capability/infrastructure investments against recurring per-stage losses, update parent project milestones/approach via context__workspace, switch agendas, or call reaffirmApproach:true if you judge the current approach remains sound."
}
```

---

### 4.3 模块 3：经济认知 CapEx vs OpEx 回本点纯算术扩展

涉及文件：
- `packages/cognitive-resources/src/cognition/economics/types.ts`
- `packages/cognitive-resources/src/cognition/economics/validation.ts`
- `packages/cognitive-resources/src/cognition/economics/opportunity-cost.ts`
- `packages/cognitive-resources/src/cognition/economics/module.ts`
- `packages/composition/src/cognition.ts`

#### 4.3.1 极简类型扩展（向后兼容现有 `EconomicCandidate`）

在 `EconomicCandidate` 上仅增加两个可选字段表达**单次尝试循环消耗（OpEx）**，原有的 `resources` 与 `time` 自然表示**前置一次性投入（CapEx，若为维持现状方案则前置投入可为 0）**：

```ts
export interface EconomicCandidate {
  // ...保留全部现有字段 (id, label, resources, time, risks, durability, space, displaces, benefits, assumptions, unknowns, evidence)
  /** 可选：每次执行/往返/尝试的循环资源消耗（OpEx） */
  readonly perAttemptResources?: readonly EconomicResourceCost[];
  /** 可选：每次执行/往返/尝试的循环耗时（OpEx） */
  readonly perAttemptTime?: EconomicTimeCost;
}
```

在 `OpportunityCostEntry`（候选 `left` 相对于替代方案 `right` 的客观差异）中，当任一方声明了 `perAttemptResources` 或 `perAttemptTime` 时，额外输出确定性字段 `amortization`：

```ts
export interface AmortizationEntry {
  /**
   * 时间回本尝试次数：
   * 当 left 比 right 前置多耗时 ΔCapEx > 0，且每次尝试比 right 少耗时 ΔOpEx > 0（同单位且均为 known）时，
   * breakevenAttempts = Math.ceil(ΔCapEx / ΔOpEx)；
   * 若 ΔCapEx <= 0 且 ΔOpEx >= 0（无需额外前置成本即可省时），返回 0；
   * 若 ΔOpEx <= 0（每次尝试并不比替代方案省时），返回 "never"；
   * 若任一时间量为 unknown 或单位不一致，返回 "unknown"。
   */
  readonly timeBreakevenAttempts?: number | "never" | "unknown";
  readonly perAttemptTimeDifference?: number;
  readonly resourceBreakevens: ReadonlyArray<{
    readonly resource: ResourceRef;
    readonly perAttemptDifference?: number;
    readonly breakevenAttempts: number | "never" | "unknown";
    readonly unit?: string;
  }>;
}
```

- **严格不越界**：不设任何跨资源折算权重（绝不规定“1 颗高阶矿石 = 多少块低阶矿石”），只对同名同单位已知资源与同单位时间做纯代数回本计算；价值取舍完全交给 Agent 自主权衡。

#### 4.3.2 `cognition.ts` 实测基线注入

在 `packages/composition/src/cognition.ts` 组装 `EconomicCognitionState` 时，读取当前 `GoalProgressTracker.readApproachLedger()` 的只读快照作为 `observedExpenditureBaseline` 暴露在 `cognitive__analyze({ moduleIds: ["economics"] })` 返回体中，省去 Agent 手动翻找历史计算单次均值的负担。

---

## 5. 分阶段实施路线与测试切口（Test Seams）

后续若主线实测表明仍需引入本方案，建议按以下三个可独立合入的阶段推进：

### Phase 1：`horizon: "project"` 方案承诺与跨 Stage 归集账本（零调度变更）
- **改动范围**：`context-state`（`approach` 字段与 `setApproach` / `reaffirmApproach`）+ `goal-progress.ts`（`ApproachExpenditureLedger` 与持久化）+ `workspace-overview.ts` 渲染。
- **公共测试切口（Seams）**：
  - `WorkingContextStore` + `createWorkspaceTools` 切口：捕获非 `project` 工作区误用 `approach`、CAS 并发冲突、`setApproach` 切换 ID 与 `reaffirmApproach` 保留 ID 的不变量；漏掉跨 Stage 运行时累积（由下一切口覆盖）。
  - `createGoalProgressTracker` 切口：用表驱动测试验证跨多个 `gathering` / `production` / `exploration` 子 Stage 的耗时、通勤、已验证容器损耗归集、离线区间剔除（`AGENTS.md` §3.3）、未验证容器不计损耗（`AGENTS.md` §2.4），以及 Milestone `done` / `approach.id` 变更时的账本清零。

### Phase 2：`macro_retrospective` 调度与单回合硬门控
- **改动范围**：`mode-defaults.ts`、`access-policy.ts`、`driver.ts`、`session-service.ts`。
- **公共测试切口（Seams）**：
  - `createToolAccessPolicy` 切口：验证门控开启时精准拦截 `skill__execute` / `skill__sequence` / `skill__queue_next`（返回 `code: "unavailable"`），同时放行全部只读/认知/工作区工具；门控关闭时全部恢复。
  - `createSessionDriver` 切口：
    - **正向测试**：满足阈值且 `activeExecId === undefined` 时触发一次 `macro_retrospective`（`mode: "deliberate"`），且 `tools` Schema 列表与系统提示词保持逐字节不变（验证缓存前缀零抖动）。
    - **安全边界测试**：`activeExecId !== undefined` 或存在待处理 `pendingEvents` / `pendingReflexWakeup` 时绝不抢占触发。
    - **负向自主性测试（关键）**：Agent 在复盘回合调用 `reaffirmApproach: true` 或仅输出纯文本不改任何目标时，框架不报错、不篡改工作区目标，回合结束后 `finally` 解锁动作工具并在冷却窗口内不再重复打扰。

### Phase 3：经济认知 CapEx vs OpEx 回本计算与基线联通
- **改动范围**：`cognitive-resources/src/cognition/economics` + `composition/src/cognition.ts`。
- **公共测试切口（Seams）**：
  - `compareEconomicCandidates` 纯函数切口：表驱动覆盖已知回本（向上取整）、零前置净收益（`0`）、永不回本（`"never"`）、`unknown` 传染（`"unknown"` 绝不坍缩为 `0`）、单位冲突保护，以及输出结构不包含任何排序/推荐字段。

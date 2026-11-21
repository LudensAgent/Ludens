# Ludens 通用 Agent 框架联调与整合总方案（FI 系列）

- 盘点日期：2026-11-19（Asia/Shanghai）
- 适用范围：Ludens 仓库 `packages/*`（心智 / 技能 / 认知 / 执行四层）＋新建的组合层、控制面与网页端；适配层（`curio-minecraft-adapter`）只作为**被注入的第一个参考适配器**。
- 本文是总纲。每个阶段另有可直接下发给 Agent 执行的分步文档（见 §6）。
- 本文不改变任何已接受的 ADR。凡需要改变边界或公共合同的地方，都在 §7 列为「待批准决策」。

> **核心原则**（AGENTS.md）：框架提供能力、事实、约束和反馈；Agent 自己选择目标、策略、取舍和学习方向。本方案中的组合层、Session 服务和网页端都是**宿主/运维设施**，不是玩法控制器。

---

## 0. 阅读顺序

1. `AGENTS.md`（硬性边界）
2. 本文 §1–§5（现状 → 目标 → 阶段）
3. `docs/architecture/l3-composition-and-trust-boundary.md`（L3-E，组合入口与信任边界，**已冻结**）
4. `docs/architecture/l3-game-integration-package-spec.md`（L3-B，游戏接入包，**已冻结**）
5. 对应阶段文档 `F*.md`

---

## 1. 现状盘点

### 1.1 分支与 worktree（`codex/*` 不纳入）

| 分支 | 提交 | 相对 `main` | 内容 |
|---|---|---|---|
| `main` = `dev/mind-runtime` | `79d3255` | 0 | 心智层 P0–P8 + L7 收尾（MindRuntime） |
| `integration/l3-platform` | `00ab589` | +98 | L3 架构冻结 + capabilities / cognitive-resources / execution 三个包的首版 + core 扩展桥（ADR 0019–0024） |
| `dev/execution` | `d433b7a` | +102 | 在 l3-platform 之上：L4 执行层收尾（A–F） |
| `dev/cability-system` | `b6dc344` | +165 | 在 execution 之上 +63：L6.6 技能系统接入、进度 ingress、跨进程恢复证据（E5/E6） |
| `dev/cognitive-resources` | `c1a3a13` | +139 | 在 execution 之上 +37：L5.4 空间认知、L5.5 认知核心、L5.6 学习（ADR 0025–0028） |
| `dev/minecraft-adapter` | `9934a06` | +105 | 在 execution 之上 +3：延迟唤醒合并、操作员模式切换（`setNextRunMode`） |
| `backup/f2-before-docs-squash` | `2ab31cf` | 分叉 | 旧 F2 文档压缩前备份，**不合并** |

拓扑：

```text
main(79d3255) ─► integration/l3-platform(00ab589) ─► dev/execution(d433b7a)
                                                        ├─► dev/cability-system   (+63)
                                                        ├─► dev/cognitive-resources(+37)
                                                        └─► dev/minecraft-adapter  (+3)
```

Worktree：

| 路径 | 检出 | 处置建议 |
|---|---|---|
| `E:/LudensAgent/Ludens` | `dev/cability-system` | 主工作区。根目录有 3 个**未跟踪**文档（`docs/architecture/minecraft-integration-host-wiring.md`、`docs/tasks/minecraft-final-integration-and-acceptance.md`、`docs/tasks/minecraft-integration-acceptance-checklist.md`），来自 codex 分支，**不随 F0 提交**，见 F0 §2 |
| `E:/LudensAgent/Ludens-cognitive-resources` | `dev/cognitive-resources` | 合并完成后可移除（需确认无未提交工作） |
| `E:/LudensAgent/Ludens/.claude/worktrees/l6-6a-f66` | `integration/l3-platform` | 同上 |
| `E:/LudensAgent/ludens-base-review` | detached `f6a4e00`（已包含于 `dev/cability-system`） | 可移除 |
| `.claude/worktrees/minecraft-integration/*` | `codex/minecraft-integration` | 忽略，不读、不合 |
| `E:/LudensAgent/ludens-merge-preview` | detached `77238b2`（本次盘点创建的**预合并预览**） | F0 完成后移除 |

### 1.2 预合并实测（2026-11-19）

在 detached worktree `ludens-merge-preview` 上对三个叶子分支做了 octopus 合并（`77238b2`，未移动任何分支引用）：

- `git merge-tree`：三个分支两两合并、三路合并都**没有文本冲突**。
- `npm run typecheck`：4 个 workspace 全部通过。
- `npm test`：capabilities 251/251、cognitive-resources 729/729、core 2070/2070、execution 154/154，**共 3204 个测试全部通过**。
- 有三个分支同时修改 `packages/core/src/runtime/runtime.ts` 与 `runtime/types.ts`。自动合并结果可编译、可通过测试，但仍需要**语义审查**（F0-T3）。
- 已知的 codex「evil merge」：`codex/minecraft-integration` 的 `ff027c9` 在合并提交里加入了两个父分支都没有的代码（`runModeLocks` / `nextRunModes`，以及对 `notifyWakeupObserver` 时序的改动）。本方案**不采用**这些改动。如果其中确有缺陷修复，按 F0-T4 单独立项，并用 `diagnosing-bugs` 先复现。

### 1.3 各层实现现状（以预合并树为准）

| 层（用户口径） | 包 | 已实现 | 对整合而言的缺口 |
|---|---|---|---|
| 1 心智层 | `@ludens/core` | `createMindRuntimeInst`（`runtime/runtime.ts:2527`）：Session / Run / AgentLoop、推理模式 fast/deliberate、P5 事件与延迟唤醒、P6 执行交接 / Journal / Notice、P7 扩展注册与 `resource__*` 工具、P8 hooks / subagents / metrics、ContextState / Workspace、渐进式工具包；OpenAI 兼容 / DeepSeek provider | 没有任何「应用组合根」（只有 examples 与测试 fixture）；没有 persona / 初始目标的一等概念；没有让 Agent 持续自驱的调度器（只有 `scheduled` trigger 类型，没有发起方）；单个 Runtime 只能有一个活动 Session（`session_busy`） |
| 2 技能层 | `@ludens/capabilities` ＋ core `skill-execution` / `skill-management` | Registry（base / derived、append-only、发布闸门）、IR 解析与校验、Resolver、Discovery、演化辅助（derive / merge / conflict / compare / profile）、文件存储；core 侧 `skill__execute/status/cancel/result`、`skill__manage`、`createSkillCapabilityProvider` | **只在测试 fixture 里接线过**（`core/test/fixtures/live-skill-composition.ts:1030-1183`）；`skill-execution` / `skill-management` 没有从 core 根入口导出 |
| 3 认知层 | `@ludens/cognitive-resources` ＋ core extensions 桥 | Memory（SQLite）、Knowledge（SQLite + Markdown 摄入）、World Model（观察 ingest / 冲突保留）、Spatial（`SpatialFactsPort` → 投影 / 分析）、Cognition（经济、计划、项目、蓝图、施工、环境、评估、学习）；`cognitive__analyze`、`learning__propose/review` 工具；各种 context port / resource provider 适配器 | 只有 `l5-6-composition.test.ts` 组合过；World 的观察写入由谁驱动未落地；`createCognitiveInvocationPort` 未接入 Runtime；`learning__review` 可以让模型自审自批（需要宿主策略） |
| 4 执行层 | `@ludens/execution` | `SkillAdapterPort` 合同（`contracts.ts:276`）、admission / grant / budget、IR 解释器（checkpoint、memoized base call）、material store（文件 / 内存）、进度 / 回放 / 恢复规则 | 没有真实适配器跑过 E4；只经由 core `createSkillExecutionPort` 接入 |
| 5 适配层 | `curio-minecraft-adapter`（`@ludens/minecraft-adapter`） | `createMinecraftAdapter`、`getSkillAdapterPort`（带 operation ledger / 进度回放）、`eventSource` + `createEventNormalizer(sessionId)`、`/spatial`（`SpatialFactsPort`）、`/navigation`、`/capabilities`、`/knowledge`、`/base`（L6 注册计划）、`assets/ludens.game.json`（3 个 base skill、34 篇知识） | 契约产物冻结在 Ludens `d433b7a`，`dist/` 与 tgz 早于进度回放合并；没有自动重连（需要宿主重建 owner）；`coreView` 只实现 manifest / initialize / shutdown；manifest 没有声明 navigation / capabilities 部分 |

### 1.4 已冻结、必须遵守的组合规则（L3-E §1、§4.1、§8）

1. `createMindRuntimeInst` 是唯一 Runtime 工厂。不得新建第二个 AgentLoop 或 Session 系统。
2. `createSkillRegistry` 是唯一 Skill Registry；`createExecutionRuntime`（P6）是唯一 Journal / Notice 权威；`createSkillExecutionRuntime`（L4）是唯一 IR 解释器。
3. 适配器事件只经由 `events.sourcesForSession` 进入 P5（per-Session binding）。新适配器**不实现** `getEventSource`，也**不实现** `getExecutionPort`。P6 `ExecutionPort` 只由组合层用 `createSkillExecutionPort` 创建。
4. Adapter Host 拥有连接、环境、ledger 和事件源。每个 Runtime 拿一个 ref-counted **Lease**，Lease 同时提供 `GameAdapterPort` 视图与 `SkillAdapterPort` 视图。
5. 可执行代码信任：首期只支持 **builtin（随宿主构建、静态 import）** 的适配器运行时。组合层维护 allowlist：`packageId + packageVersion + adapterId + runtimeVersion + digest`。manifest 不能声明自己可信；不从 manifest 路径动态 import；不在运行时 `npm install`。
6. 安装 package、注册 skill、发布 release 都**不是** grant。grant 来自组合层 / 操作者对每个 Session 的私有配置。

这些规则直接决定了下文「网页端安装适配器」的语义（§7 D2）。

---

## 2. 目标

### 2.1 最终形态

```text
                 ┌──────────────────── Web Console (apps/console) ────────────────────┐
                 │ 适配器：安装/卸载/启用/停用 · 档案：人格/模型 · Session：创建/启动/暂停/恢复/停止 │
                 │ 实时观察：思考/工具调用/执行进度/事件/世界摘要/技能演化 · 操作员消息              │
                 └───────────────▲───────────────────────────────┬────────────────────┘
                          SSE 事件流                       REST（命令）
                 ┌───────────────┴───────────────────────────────▼────────────────────┐
                 │ Control Plane（packages/control-plane, @ludens/control-plane）     │
                 │ HTTP/SSE · 鉴权 · 持久化目录 · Session Supervisor · 审计日志        │
                 └───────────────▲───────────────────────────────┬────────────────────┘
                                 │ 进程内调用                     │
                 ┌───────────────┴───────────────────────────────▼────────────────────┐
                 │ Application Composition（packages/composition, @ludens/composition）│
                 │ Adapter Catalog · Package Loader + Install Saga · Host/Lease 管理    │
                 │ 共享 L5/L6/L4/P6 存储 · 每 Session 一个 MindRuntimeInst · Session Driver │
                 └──┬──────────────┬───────────────┬──────────────┬──────────────┬────┘
                    │              │               │              │              │
              @ludens/core  @ludens/capabilities  @ludens/cognitive-resources  @ludens/execution
                    ▲                                                          ▲
                    │ GameAdapterPort 视图          SkillAdapterPort 视图       │
                    └──────────────── Adapter Lease ◄── Adapter Host ──────────┘
                                                        ▲
                                     GameAdapterModule（静态链接的适配器模块）
                                     例：@ludens/minecraft-adapter、@ludens/gridworld-adapter（测试用）
```

### 2.2 验收口径（框架层，不含真实游戏）

1. 一条命令启动控制面和网页端。网页端里能看到已链接的适配器模块，并能对其游戏包执行 安装 → 启用 → 停用 → 卸载，状态持久化，重启后保持。
2. 能创建 Agent 档案（人格、模型配置），选择一个已启用的适配器和连接参数，可选填写初始目标，然后启动 Session。
3. Session 启动后**没有操作员输入**也能持续推进。推进只由这些触发：执行完成或失败通知、游戏事件、Agent 自己预约的唤醒、受限速的空闲心跳事实。
4. 网页端实时显示每个 Run 的模型输入摘要和输出、工具调用、技能执行进度、事件、token 与缓存命中。
5. 暂停、恢复、停止、进程重启后的恢复都有明确状态。离线期间的时间被标为 unknown，不会被当成 Agent 经历。
6. 全链路在 `gridworld` 测试适配器上端到端通过。Minecraft 适配器可以按同一合同注入（F6 单独验收）。
7. 自主性负向测试通过（§5）。

### 2.3 明确不做（本系列）

- 不做外部第三方适配器的沙箱、签名、运行时下载（L3-E §8.2 Deferred）。
- 不做多机部署或分布式调度。
- 不给 Agent 写任何玩法路线、攻略、开局流程，也不做「推荐目标」生成。
- 不做操作员「作弊」按钮（传送、给物品等）。如果以后需要，必须以「系统执行」身份记账，单独立项。
- 不重写已有四个包的内部实现，只补组合所需的导出与小合同。

---

## 3. 新增模块与层归属

按 AGENTS.md §4 的要求，每个新增部分都标明它属于哪一层、提供什么：

| 模块 | 层 | 性质 | 职责 | 不得做 |
|---|---|---|---|---|
| `@ludens/composition` | Shared Infrastructure（L3-E Application Composition） | 能力 + 约束 | 组装四个包；管理适配器 Host / Lease；Package Loader 与安装 saga；grant authority；每个 Session 一个 Runtime；Session Driver（唤醒调度） | 选择目标或路线；替 Agent 调用 skill；动态 import 来自 manifest 的代码 |
| `GameAdapterModule` 合同（位于 `@ludens/composition/adapter-module`） | Game Abstraction ↔ Adapter 的装配合同 | 合同 | 描述一个静态链接的适配器模块如何创建 Host、提供连接参数 schema、包数据位置、观察流、空间事实端口 | 携带玩法逻辑；声明自身可信 |
| `@ludens/control-plane` | Shared Infrastructure（external channels / observability / persistence） | 能力 + 反馈 | HTTP REST + SSE；鉴权；数据目录；Session supervisor；审计日志；事件投影给网页 | 生成目标；对 Agent 发出隐式指令 |
| `apps/console` | 外部通道（UI） | 反馈 + 操作员输入 | 管理适配器 / 档案 / Session；实时观察；操作员消息 | 提供「执行某动作」的直控按钮（v1） |
| `@ludens/gridworld-adapter`（`packages/testing/gridworld-adapter`） | Game Adapter（测试用） | 测试替身 | 一个最小的、原创的网格世界，用来端到端验证合同（有空间、库存、事件，没有时钟时显式声明 unsupported） | 被当成生产游戏；包含攻略 |

`@ludens/core` 本身**不新增对任何游戏的依赖**。core 侧只允许：导出补齐、可选的小合同（例如 F3 的 Agent 自约唤醒工具，如需进 core 需走审批）。

---

## 4. 阶段总览

| 阶段 | 文档 | 目标 | 主要产出 | 依赖 | 必需评审 skill |
|---|---|---|---|---|---|
| **F0** | [F0-branch-consolidation.md](F0-branch-consolidation.md) | 分支合并为统一基线 | `integration/framework` 分支、合并记录、语义审查、基线测试 | — | code-review（合并结果）；differential-review（如可用，跨层高风险） |
| **F1** | [F1-composition-kernel.md](F1-composition-kernel.md) | 无 UI 的组合内核：一个函数把四层 + 一个适配器组装成可运行的 Runtime | `@ludens/composition`、`GameAdapterModule` 合同、gridworld 适配器、ADR 0029 | F0 | code-review + codebase-design |
| **F2** | [F2-adapter-package-lifecycle.md](F2-adapter-package-lifecycle.md) | 适配器 / 游戏包的目录、安装、启用、停用、卸载 | Adapter Catalog、Package Loader、Install Saga、安装状态存储 | F1 | code-review + codebase-design；differential-review（信任 / 持久化） |
| **F3** | [F3-session-service.md](F3-session-service.md) | Session 档案（人格 / 目标 / 预算）与 Agent 自驱循环 | Agent Profile、Session Brief、Session Driver、唤醒工具、暂停 / 恢复 / 离线语义 | F1（F2 可并行） | code-review + codebase-design |
| **F3a** | [F3a-skill-lifecycle-hooks.md](F3a-skill-lifecycle-hooks.md) | 技能生命周期 Hook：重复、挫折（如死亡）、整理时机等事实信号 → 交给 Agent 的学习机会 | Learning Signal Hub、通用检测器、适配器信号声明、学习机会通知 | F1、F3 | code-review + codebase-design |
| **F4** | [F4-control-plane-api.md](F4-control-plane-api.md) | 控制面服务（REST + SSE） | `@ludens/control-plane`、API 合同、事件投影、鉴权、审计 | F2、F3 | code-review + codebase-design；differential-review（鉴权） |
| **F5** | [F5-web-console.md](F5-web-console.md) | 网页端 | `apps/console` | F4 | code-review |
| **F6** | [F6-adapter-injection-and-acceptance.md](F6-adapter-injection-and-acceptance.md) | 注入 Minecraft 参考适配器，完成端到端验收 | 适配器侧对齐清单、合同一致性套件、E4 / E5 证据 | F1–F5 | code-review（两仓）；diagnosing-bugs（按需） |

另有一条与以上阶段并行的 core 优化线：[core-context-cache-optimization.md](core-context-cache-optimization.md)（C0–C6，提高 prompt 缓存命中、降低开销）。它只改 `@ludens/core` 的上下文与请求组装，不改变自主性边界。

确定的执行顺序：`F0 → C0–C2 → F1 → (F2 ∥ F3 → F3a) → F4 → F5 → F6`。C3–C6 在 F1 之后按度量结果安排。在 F1 的合同冻结之前，F6 中「适配器侧对齐」部分不要动。

每个阶段文档统一包含：目标、层归属、范围与非范围、设计（含接口草案）、**任务卡**（每张卡是一次 Agent 执行的单位，写明文件、测试 seam、验收和评审 skill）、风险、完成定义。

---

## 5. 贯穿所有阶段的自主性约束与负向测试

### 5.1 允许的宿主输入（只有这些）

| 输入 | 进入方式 | 语义标注 |
|---|---|---|
| 人格（persona） | 系统提示中稳定的身份段（每个 Runtime 固定） | `operator_provided_identity` |
| 初始目标（可选） | Session Brief → 首个 Run 的 `focus.goal`，以及 Workspace 中带来源标注的条目 | `operator_suggested_goal`。Agent 可以采纳、修改、搁置或放弃，并且必须能做到 |
| 操作员消息 | `user_input` trigger | `operator_message`。是建议，不是指令覆盖 |
| 两套心智的配置 | Agent 档案中 fast / deliberate 各自的模型与预算 | 操作员**只配置**两套心智，不决定何时用哪套。档位主要由 Agent 通过 `reasoning__request_mode` 按需选择，再加上基于事实的默认值（trigger 类型、事件提示、连续失败等）（F3 §3） |
| 下一个 Run 的心智覆盖（可选） | `setNextRunMode` | 只用于排查问题时的临时覆盖，不是主路径，UI 中放在「高级」 |
| 预算 / 限额 | grant authority、Run 速率上限、token 预算 | 约束，超出时**报告并暂停**，不替 Agent 改策略 |

### 5.2 禁止事项（写成负向测试）

每个阶段都必须为涉及的部分加负向测试：

1. 组合层、Session Driver、控制面**从不**在没有 Agent 工具调用的情况下调用 `skill__execute`、适配器动作或 Base Implementation。
2. 心跳和空闲唤醒的 trigger 文本只包含事实（距上次 Run 的时长、待处理执行数、是否有预约唤醒），**不包含**任何目标、建议或下一步。
3. 初始目标被 Agent 放弃或修改后，宿主不得重新注入原目标（重启恢复时也一样）。
4. 危险事件 / 游戏事件只作为事件交给 Agent，宿主不自动触发「救援」或「撤退」。
5. Package 安装、启用不会创建 Session，不会启动 Run，也不会授予 grant。
6. 循环检测（如果实现）只报告，不改写目标。
7. 离线时长在上下文中标为 `offline/unknown`，不写成「等待」或「经历」。

### 5.3 证据链

系统在每一步都要区分：请求被接受、执行开始、执行完成、观察到的状态变化、目标达成。网页端展示时也必须保留这些区分，例如「skill 返回 completed」与「世界模型观察到方块变化」要分开显示。

---

## 6. 从 MinecraftLLM（E:/Repos/MinecraftLLM）吸收的经验

| 可借鉴（已在该项目被证明有效） | 落到本方案的位置 |
|---|---|
| SSE 仪表盘，并展示完整 LLM trace（prompt、推理、输出、TTFT、tokens、finish_reason） | F4 事件投影 + F5 LLM 面板 |
| 系统前缀逐字节稳定，以利用服务端前缀缓存（有测试保证顺序） | F1 `PromptSource` 组装 + F3 人格段；验收看 provider 报告的 cache-hit tokens |
| 动作目录只放「名字 + 一句话」，详细参数按需查询 | 沿用 core 渐进式工具包（`toolPackages.mode = "progressive"`） |
| 结构化失败码 + 回执（区分 PATH_NOT_FOUND、EFFECT_NOT_CONFIRMED 等） | 已有 `AdapterOperationResult.status/error/evidence`；F6 一致性套件检查失败码是否可区分 |
| 「活动」持续执行，只在需要时才唤醒 LLM | 对应 P6 长任务 + 执行完成通知唤醒 + Agent 自约唤醒（F3），不由宿主编排活动 |
| watchdog / supervisor 自动重启 + 恢复 | F4 Session Supervisor + core 已有恢复阶段 |
| 本地 / 直播 / 测试多档配置隔离数据目录 | F4 数据目录按 profile 隔离 |

| 必须避免（该项目的教训） | 本方案的对策 |
|---|---|
| 默认 persona 写死了完整速通路线 | §5.1：人格只描述身份与性格；F3 校验器对人格 / 目标文本**不做**内容改写，但默认模板必须不含任何路线；文档和 UI 提示中明确说明边界 |
| 意图正则触发的机制提示注入 | 禁止宿主按意图注入提示；知识只经 `resource__query` 按需检索 |
| skill 策展器高频重写（11.5 h 写了 368 个 skill），skill 索引把 prompt 从 7.9k 撑到 18k token | 技能发布有闸门（验证 + observed trial）；skill 目录走 `capability__list` 按需查询，**不**进系统提示；F4 记录每个 Run 的 prompt token 曲线 |
| 错误反馈污染学习（同一失败文本覆盖多种原因） | F6 一致性套件要求失败原因可区分；学习证据保留来源与验证状态 |
| Agent 没有合法的「换目标」途径，导致 113 次计划重写被拒 | §5.1：目标是建议；F3 确保 Agent 可以修改或放弃目标并留痕 |
| 3k 行的 Mind 上帝对象，每加一个认知关注点就加一段 prompt | 认知通过 provider / tool 接入，不扩张系统提示；组合层按模块拆分 |

---

## 7. 决策记录

### 7.1 确认结果（2026-11-19，架构负责人）

| ID | 结论 |
|---|---|
| D1 | **批准**：新增 `@ludens/composition`、`@ludens/control-plane`、`apps/console`、gridworld 测试适配器，以及 `GameAdapterModule` 合同（ADR 0029） |
| D2 | **采纳推荐 A**：静态目录；网页端的「安装」是导入数据、注册 base skill、写入 allowlist |
| D3 | **采纳推荐**：执行通知 + 游戏事件 + Agent 自约唤醒 + 受限速的空闲心跳 |
| D4 | **采纳推荐**：`session__schedule_wakeup` 放在 composition，core 不改 |
| D5 | **改为新设计**：参考 MinecraftLLM 的做法（重复做同一件事、死亡等情况触发技能生成，定期整理），设计**技能生命周期 Hook 机制**。适配器只提供游戏特定的事实信号，不决定技能的生成和整理。详见 [F3a-skill-lifecycle-hooks.md](F3a-skill-lifecycle-hooks.md) |
| D6 | **采纳 v1**：单进程，每个 Session 一个 Runtime；子进程隔离留到 v2 |
| D7 | **采纳推荐**：Vite + React + TypeScript |
| D8 | **采纳推荐**：现在不考虑 codex 的任何修改；F0-T4 不执行，只在合并记录中注明「未采纳」 |
| D9 | **采纳推荐**：反射分三类，常备响应 `reflex__*` 默认关闭，按 Session 开启 |
| D10 | **批准**：F0 之后先完成 C0–C2，再进入 F1 |

### 7.2 原始决策选项（保留以备追溯）

| ID | 决策 | 推荐 | 备选 | 影响阶段 |
|---|---|---|---|---|
| **D1** | 新增 `@ludens/composition` / `@ludens/control-plane` / `apps/console` / gridworld 测试适配器，以及 `GameAdapterModule` 装配合同，记为 ADR 0029 | 采纳 | 把组合放进 `examples/`（不可复用，不推荐） | F1 |
| **D2** | 网页端「安装适配器」的语义 | **A：静态目录**。适配器运行时模块作为宿主依赖随构建链接，并在 `adapters.catalog.ts` 中静态 import；网页端「安装」= 校验并导入该模块随附的游戏包数据（知识、契约、base skill 注册）并写入 allowlist；「卸载」= 停用并撤下目录可见性（L6 / L5 记录 append-only，不物理删除）。新增**模块**需要改依赖并重启（运维动作） | **B**：允许控制面对**本地已安装**的 npm 包按包名动态 `import()`，并钉住 digest。这需要修订 ADR 0024 §6 与 L3-E §8，是安全敏感变更 | F2、F5 |
| **D3** | Agent 自驱的触发来源 | 执行通知 + 游戏事件 + Agent 自约唤醒工具 `session__schedule_wakeup` + 受限速的空闲心跳（纯事实 `scheduled` trigger，默认 120 s，可配置或关闭） | 只靠事件与自约唤醒，不要心跳（风险：Agent 不预约就会永久停住） | F3 |
| **D4** | `session__schedule_wakeup` 放在哪里 | 放在 `@ludens/composition`，通过 `tools.initial` 注入，core 不改 | 进 core 作为通用工具（需要 core 合同变更） | F3 |
| **D5** | 技能发布与学习审批 | 保持 Agent 自主：`skill__manage publish` 受 Registry 闸门约束（验证 + observed trial）；`learning__review` 允许 Agent 自审，但在 accessPolicy 中可按 Session 配置为「需要操作员确认」 | 一律需要操作员确认（会削弱自主学习） | F3、F4 |
| **D6** | 进程模型 | v1：所有 Session 在控制面进程内运行，每个 Session 一个 `MindRuntimeInst`；外加 supervisor 脚本 | 每个 Session 一个子进程（隔离更好，复杂度高，留到 v2） | F4 |
| **D7** | 网页技术栈 | Vite + React + TypeScript，SSE + fetch，不引入状态管理库 | 原生 JS 单页（MinecraftLLM 方案，后期维护成本高） | F5 |
| **D9** | 「反射」怎么接入 | 分三类：① base skill 内部的局部反馈控制（适配器内，属于 assistance）；② 快速心智响应（事件 interrupt / fast_wakeup → fast Run）；③ **Agent 自己登记的常备响应** `reflex__set`（「事件条件 → 精确 SkillRef」，带有效期和上限，由系统代为执行并通知，记账为 `agent_standing_order`）。默认关闭，按 Session 开启 | 只保留 ①②，不提供亚秒级反射 | F3 |
| **D10** | core 上下文 / 请求的缓存优化（[core-context-cache-optimization.md](core-context-cache-optimization.md)） | 在 F1 之前或与 F1 并行推进 C0–C2（度量 + 前缀稳定化）；C3 之后的阶段按度量结果决定 | 先做完框架再优化（缓存问题会被组合层放大） | F1、F3、F6 |
| **D8** | codex evil-merge 中 `runModeLocks/nextRunModes` 的改动 | 不并入 F0；在 F0-T4 用 `diagnosing-bugs` 判断 `setNextRunMode` 与并发 Run 的模式选择之间是否有竞态，有证据再单独修复 | 直接搬入（违反「合并后审查」规则） | F0 |

---

## 8. 全局工作规则（每张任务卡都适用）

- 开工前执行 `git status --short`、`git diff --stat`、确认当前分支；不覆盖他人未提交的修改。
- 每张任务卡走：实现 → 相关检查 → `code-review` →（按表选择）专项评审 → 修复 → 复审，直到明确 PASS → 只用显式路径暂存 → 提交（Conventional Commits，不加任何 Claude 署名）。
- 测试：用 `tdd` skill；先写明 seam 及其能覆盖和不能覆盖的内容；表驱动；新模块目标是行和函数覆盖 100%、分支覆盖 ≥95%：`node --test --experimental-test-coverage "test/**/*.test.ts"`。
- 源码注释一律英文；包内 import 用 `@ludens/<pkg>/<module>` 自引用。
- 运行时为 Node 24（原生类型剥离）。不引入 bun 或 tsx 作为强制依赖。
- 每个阶段结束时更新本 README 的「阶段状态」表（§9）。

## 9. 阶段状态

| 阶段 | 状态 | 基线提交 | 备注 |
|---|---|---|---|
| F0 | 已完成 | `5324363` | 合并记录见 `evidence/f0-merge-record.md`；已推送 |
| F1 | 已完成（§6 例外） | — | 批次 1–5 已提交；验收 §6 覆盖率缺口见 `docs/integration/F1-execution-tracker.md` §7.9 |
| F2 | 已完成（本批提交） | `docs/integration/F2-execution-tracker.md` | D2 = A；操作手册 `docs/extensions/package-lifecycle-operation-manual.md`；批次 1–4 提交哈希见 tracker，批次 5 与本状态同一提交 |
| F3 | 已完成 | `19258a5` | 批次 1–5 提交；详见 `docs/tasks/framework-integration/F3-session-service.md` §7 |
| F3a | 已完成 | `30e7e7d` | D5 技能生命周期 Hook；批次 1–5 完成，T6 安全隔离按文档要求未执行；详见 `docs/integration/F3a-execution-tracker.md` |
| F4 | 已完成（本批提交） | `f9ece43` | 批次 1–5：`f9ece43`、`7f5fdb1`、`f504352`、`f681348`、`2376116`；API/操作手册 `docs/extensions/control-plane-api.md`；D6 = 单进程 v1 |
| F5 | 已完成 | `6cdc948`、`c73388d`、`2e45de2`、`cbf0a45`、`2c09f5d`、`d19db18`、本状态同一提交 | 批次 1–7：控制台、运行投影、启动回执与执行完成触发、T5 联调冒烟；验收记录见 `docs/integration/F5-execution-tracker.md` §8 |
| F6 | 未开始 | — | — |
| C0–C2 | 已完成 | `4eabcbc` | ADR 0030；基线见 `evidence/cache-baseline.md`；Run 内 90% 指标口径待负责人确认 |
| C3 | 已完成 | `b131ab3` | 工具列表 Session 内单调加载 + schema 规范化 + append/reorder/modify/change 归因；ADR 0030 §9 |
| C4 | 已完成 | `acb1d31` | 首次投影决定（LRU）+ 渲染去 `workspaceRevision` + 共享结论校验；ADR 0017 修订、ADR 0030 §10 |
| C5 | 已完成 | `ebd7809` | 每 Run 一次检索快照 + `retrievalSnapshotStatus` + LRU/成功构建才写入；ADR 0030 §11 |
| C6 | 已完成 | `ec00460` | provider cache key/user（默认关闭）、按 Session token 校准、advisor `cache_break_attribution`、DeepSeek 冒烟；ADR 0030 §12 |

> C0–C6 已完成（2026-11-20）。C0–C2 基线为 `4eabcbc`，C3–C6 见上表；完整指标、
> 偏差与评审记录见 `core-context-cache-optimization.md` 各阶段记录与完成摘要。

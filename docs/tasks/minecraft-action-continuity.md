# Minecraft 动作连贯性实施方案

| 项目 | 约定 |
|---|---|
| 状态 | 待实施，本文供后续 Agent 按批次执行 |
| 工作仓库 | `Ludens` 负责技能发现、顺序执行和反馈。独立仓 `curio-minecraft-adapter` 负责 Minecraft 感知和身体控制 |
| 证据会话 | `curio-test-01-2854`，历史数据目录 `E:/LudensAgent/ludens-minecraft-data-b19` |
| 批次依赖 | 一 → 二 → 三。批次三可独立实现适配器内部控制，联调和最终验收使用一、二的集成版本 |
| 现有规则 | 两仓 `AGENTS.md`、[ADR 0019 的固定执行描述](../adr/0019-capabilities-package-and-execution-boundaries.md#42-resolver-输出)、[ADR 0008 的长任务交接](../adr/0008-execution-runtime-p6.md)、[F6 的真实环境验收](framework-integration/F6-adapter-injection-and-acceptance.md) |

## 1. 目标与完成定义

让 Agent 可以一次提交已经决定的几步动作，前一步符合约定就直接开始下一步。让 Minecraft 的导航控制在一次委托中跨过已验证的路段，同时保有停下、取消和按实测对账的能力。

全项完成需要三类证据。第一，真实会话能按需取得与运行时一致的技能参数和当前事实，同一执行终态只触发一次 Run。第二，通过公开入口运行 Agent 提交的序列，成功路径中步骤间的模型调用数为 **0**。第三，在固定路线实服验证中，经验证的同高路线跨窗口时无需松开前进键，遇到证据不足或取消能按约定停止，随后用真实模型验证从发现、选择、执行到效果回读的完整链路。

**分工。** Agent 选择目标、对象、顺序、允许的手段、资源投入以及是否调整策略。Ludens 校验和执行已经提交的步骤。Adapter 选择委托范围内的局部路径和控制输入，并记录可观察结果。旧 Curio 的活动交接与路径前瞻作为机制参照。伐木、合成、生存和建造的玩法流程由 Agent 决定，长期复用的做法可以由 Agent 写成派生技能。当前范围集中在列出的执行和导航入口。

## 2. 实施前检查与现状基线

开始任一批次前，在各自仓库记录 `git status --short --branch`、`git diff --stat`、`git rev-parse HEAD`。核对部署实际加载的适配器包版本和工件摘要，以及目标文件的已有修改。会话日志与工件用于复现和对账。相同功能已有实现时，先从真实入口回放，再补剩余缺口。发布、安装和测试使用独立测试世界或测试数据目录。

| 现象 | 历史基线 | 复核入口 |
|---|---|---|
| 技能契约不完整 | `look` 的契约只给 `pitch: number`，随后 `pitch: 30` 被弧度校验拒绝。旧样本还有方向枚举、整数坐标和超时范围错误 | `capability__list` → 用精确 `documentRef` 读 `inputContract` → 同一个 `SkillRef` 执行 |
| 终态重复唤起 | 按执行 ID 对齐，85 条失败各产生了两个 Run，分别经过 `game_event` 和 `execution_failed` | 对齐 `turns.jsonl`、`runs.jsonl`、执行回执和 P6 通知 |
| 动作间隔 | 07:01 的 `move.step` 实测移动 1.47 格，用时约 0.66 秒。到下一次技能启动相隔 21.7 秒，其中两次模型请求合计约 20.5 秒 | 核心会话 `ses_91c12944-ba64-4ef1-a03c-1a6247b73cb7`，执行 ID `exec_14f4fd9e-fc67-4e51-99aa-7f974674ba26` |
| 窗口内与跨窗口控制 | 已安装的 0.1.0 工件能在同高窗口内跟随和转弯。导航默认窗口最多 8 格，窗口执行结束时释放控制 | Adapter 的 `navigation/coordinator.ts`、`actions/primitives.ts` 和 `docs/tasks/navigation-performance-and-fall-prevention.md` |

以上是历史会话和代码路径的证据。正式性能对比在批次三复用同地图、同路线、同初始状态和相同动作授权重测。

## 3. 运行合同与职责

```text
Agent 查列表 → 按需读精确契约 → 提交单个技能或一次性顺序
                                      │
                          L6 解析并固定本次描述
                                      │
                       P6 接纳一次执行 → L4 顺序执行
                                      │
                     Adapter 逐步执行 → 确认结果与证据
                                      │
                     P6 记录结果 → 需要决策时唤起 Agent
```

| 归属 | 本次使用的接缝 | 行为约定 |
|---|---|---|
| L6 / Composition | 技能目录、契约读取、Resolver 和 Session 组装 | 从可信包和会话绑定取得可执行的精确引用。一次性顺序固定到本次调用，既有派生技能的发布与目录规则继续适用 |
| L4 / P6 | 执行解释器、执行材料、Journal 和 Notice Bridge | 一次委托有一个外部执行 ID。步骤有各自的输入、回执和副作用证据。恢复先对账。状态、结果和取消复用现有控制入口 |
| Minecraft Adapter | `move.travel_to` / `move.explore_toward`、导航协调器和动作 owner | 在同一个导航委托内保持控制租约，根据实测脚位衔接已验证路径。目标、移动授权与资源约束随委托固定 |

新增的一次性顺序入口、固定描述的接纳方式，以及可能涉及的包或空间合同变化，在开工前按仓库已有的契约变更规则确认。本文中的拟议接口用于界定行为，工具名与字段以确认后的合同为准。

## 4. 实施任务卡

### 批次一 技能契约、当前事实与执行反馈

**改动入口**

- **契约披露**。Ludens 从 `packages/core/src/extensions/capability-provider.ts` 和 `packages/composition/src/skills.ts` 入手。Adapter 从 `src/base/manual.ts`、动作参数读取器和已打包的契约资产入手。沿现有 `inputContract` 读取路径，按精确技能身份附上可信的枚举、单位、数值范围、整数要求和嵌套约束。优先复用适配器已有约束及其校验来源，结构契约承担字段和类型，语义约束由 Adapter 提供。会话内已读到的同版本、同哈希契约可复用。 [已知的结构契约与语义缺口](framework-integration/known-issues-tool-contract-and-cache.md)
- **当前事实**。从 `packages/composition/src/session-service.ts`、`session-runtime.ts` 的世界与空间组装，以及 Adapter 的 `src/module.ts`、`src/observations/intake.ts` 追踪。空间视图绑定显式世界代次与已观察维度。先让现有有界读窗覆盖测试角色所在区域，报告窗外、未加载、证据过期和当前目标消失。回读当前脚位、背包、目标区支撑或可见方块。 [空间读窗和部署约定](../extensions/minecraft-adapter-deployment.md)
- **状态与唤起**。从 `packages/composition/src/driver.ts`、`packages/core/src/skill-execution/port.ts`、`packages/core/src/execution/runtime.ts` 和 `notice-bridge.ts` 对齐来源。Driver 保留可观测生命周期，终态通过 P6 持久化通知产生一次 Run。对账中的 `unknown` 继续作为非终态，并在状态查询与上下文里显示为当前未知，同时注明上次确认状态。确需主动交回决策时，复用已有 `important_event` 通知及事件身份去重。后续确认终态走 P6 正常终态通知。经回执证明未发生动作且受阻的情形可以明确结束。

**测试接缝与验收**

| 场景 | 从实际入口观察的预期 |
|---|---|
| 技能发现、契约、执行 | `move.step` 的方向和超时，`look` 的弧度，`block.mine` 的目标坐标和 `craft.recipe` 的执行参数均可读。移动契约还应说明整数方块格和连续脚位的区别，以及 `allowedModes` 的有效默认值和 `maxDescent` 的作用。同一技能引用下，已知合法值通过，越界值返回字段级原因 |
| 当前与历史事实 | 会话报告带时间的脚位与背包，允许范围内的空间查询有可用事实。窗外和未知明确可区分。已消失的旧掉落物无法作为当前动作目标 |
| 终态重放与未知对账 | 同一完成或失败经两路到达时只产生一个决策 Run。未知状态可查询，重要事件重放可去重，对账后的确认终态可独立到达 |

检查入口以现有 `packages/core/test/extensions/capability-provider.test.ts`、`world-state-adapters.test.ts`、`packages/core/test/runtime/delivery-recovery.test.ts`、`packages/composition/test/session-runtime.test.ts` 为起点。Adapter 定向覆盖 `test/base-manual.test.ts` 和 `test/l5-intake.test.ts`。交付一段从目录到执行的可重放记录，并附同一失败通知的去重证据。

### 批次二 Agent 提交的一次性顺序执行

**拟议接口**

在现有技能工具组增加一次性顺序提交入口，返回一个外部 `executionId`。沿用 `skill__status`、`skill__result`、`skill__cancel`。提交体只表达本次委托，最小形状由下表定义。

| 字段 | 来源与验证 |
|---|---|
| 有序步骤 | Agent 提交。每步有稳定的步骤 ID、目录给出的精确 `SkillRef` 和输入。输入可为字面值或对前序已声明输出的类型化引用 |
| 显式前置条件 | Agent 可声明基于前序回执的条件。条件为假或未知时停止。当前方块、落点、库存等游戏事实由对应技能在副作用前现场复核 |
| 执行限额 | Agent 可以收紧本次步骤数、时限和效果预算。可信 Session grant 和现有执行上限决定实际可用额度 |
| 结果 | 按步骤给出状态、时间、实际输入、确认效果、证据引用和未执行步骤。回执同时支持进度查询和终态对账 |

**改动入口与执行语义**

- 以 `packages/core/src/skill-execution/tools.ts` 的准备与派发为入口。在 `packages/capabilities/src/resolution/` 解析全部步骤，固定同一可信环境下的技能版本、内容哈希、依赖、数据类型、实现和授权需求。固定描述和调用身份随 `packages/execution` 的执行材料保存。一次性计划走可信接纳路径，所引用的技能继续由现有 Registry 和 Resolver 解析。
- 在 `packages/execution/src/interpreter.ts`、`runtime.ts` 复用 `sequence` 和类型化值解析。前序成功且条件、当前授权、剩余额度均满足，直接派发下一步。前序条件为假或未知时，输出停止原因并结束本次顺序派发。若正式使用既有 IR 表达条件，验证条件不满足不会成为空分支成功并落到下一步。
- 比如「到指定站位 → 挖指定方块」先以移动回执确认到达，再由 `block.mine` 使用 Agent 给出的 `expectedBlock` 或 `expectedStateId` 现场核验目标。目标改变、证据未知或越权时停止当前动作。状态未知的副作用保留原 operation ID 待对账。重启读取已有回执，确认完成的步骤保持原结果，取消、超时或撤权后剩余步骤停止派发。Agent 可以根据结果提交修订后的序列。

**测试接缝与验收**

- 用现有 `packages/composition/test/e2e-gridworld.test.ts` 的组合方式和脚本化 ModelProvider，从真实工具入口提交三步，断言按序派发、前序输出正确绑定、步骤间 LLM 调用为 **0**、同一终态只唤起一次。保留单技能入口的原有行为。
- 通过公开入口验证：坏引用、越权或无效数据依赖在开动前失败。途中失败、条件未满足、结果未知、超时、撤权和效果预算用尽时，剩余步骤零派发。动作开始后取消，已确认效果保留。故障注入后用原执行身份恢复，已确认副作用零重放。Minecraft 现场验证目标被替换时拒绝挖掘。
- 从 `packages/capabilities/test/resolver.test.ts`、`packages/execution/test/interpreter.test.ts`、`packages/core/test/skill-execution/bridge.test.ts`、`packages/core/test/runtime/live-recovery.test.ts` 补相关断言。交付固定描述与日志样本，能从同一个外部执行 ID 查到有序步骤和一次终态唤起。

### 批次三 适配器滚动路线控制与实服联调

**改动入口与控制行为**

- 在 Adapter 的 `src/navigation/coordinator.ts` 和 `segment.ts` 复用路线游标、组段和复验。把当前固定路点窗口改作滚动证据窗口，当前窗口还有制动余量时准备下一段。同一委托至多保留一个待接续窗口，纳入原有搜索、时间和动作预算。接续前核对世界、维度、连接代次、允许手段以及实测脚位能否连上。
- 在 `src/actions/primitives.ts` 与现有动作运行时内复用路点跟踪和释放逻辑。一次导航持有一个身体控制租约。在物理 tick 内读实际脚位、速度、净空和支撑，并依据越过路点的实测证据推进游标、切换瞄准点。连续安全的路径保持控制输入。搜索、大范围采样与持久化在物理回调外完成。独立 `move.step` 和 `walk.waypoints` 保留各自的调用与回执。
- 首批夹具先覆盖同高直行跨窗口和安全转弯，随后在同一导航框架内覆盖台阶、跳跃、下落。使用实测速度和制动余量决定减速或停止。下一窗口未就绪、支撑失效、碰到授权边界、离线或取消时，按实际情况释放控制并记录最后确认的脚位和落地状态。跳跃经有效起跳点触发，空中与落地各有判据。局部重规划沿用同一目的地和授权手段，额外挖掘、放置或改变目标由 Agent 另行决定。

**移动限制的回归场景**

历史 trace 中，44 次 `move.step` 有 4 次完成、15 次 `edge`、16 次 `blocked` 和 9 次无效输入。`blocked` 的低进度保护也可触发该结果。32 次 `move.explore_toward` 中，10 次出现 `unknown_boundary`，11 次耗尽重规划、前沿探测或表面读取预算。记录中的 `edge` 缺少完整落点几何，以下受控复现用于定位可修的问题。

| 入口 | 已观察的限制 | 实施与验收 |
|---|---|---|
| `move.step` | Adapter 提交 `a44dd58` 在已知有支撑的一格下台阶上以 `edge` 停在 0.05 格。本机安装包 0.1.0 已含单格下台阶放行，在同一受控夹具走了 0.90 格并下降一格。无支撑边缘夹具在两版中均触发刹停 | 把已加载、可站的一格下台阶和真正无支撑边缘做成正反回归。核对部署工件包含该行为，并补 E4 落地回读 |
| `move.descend` | `src/capabilities/movement.ts` 以距目标格中心不足 0.8 格判断「正下方」。会话实测站在 `(-805,-172)` 列边缘，目标在相邻的 `(-805,-171)` 列，中心距约 0.54 格，被误报为 `target_requires_dig_or_climb`。用原坐标、有净空和支撑的夹具在安装包复现零动作拒绝 | 用实测脚位与目标列、净空和支撑核验是否可跨出。相邻短台阶有证据时可执行。同列需挖掘、落点被占、超出 `maxDrop` 或证据未知时停止，并保留对应原因 |
| `walk.waypoints` 和精确脚位 | 安装包的技能入口拒绝小数 `x/z`，同包底层动作接受相同小数路点并走完。精确脚位导航超过局部对齐带还会返回 `unsupported_continuous_feet_target` | 对齐 `src/base/action-templates.ts` 的路点参数与底层连续坐标语义，保留同高、逐段距离和支撑校验。对精确终点验证能否先走到局部对齐范围，再复验到达。最终位置以实测为准 |
| `move.explore_toward` | 默认模式是 `walk`、`step`、`drop`，跳跃需 Agent 显式选用。历史样本有两次只允许 `walk`，其中同样传了 `maxDescent`。预算耗尽与 `unknown_boundary` 都出现过零路段 | 验收区分授权模式排除、当前地形证据不足与预算耗尽。先证明路径存在且所需手段在授权内，再评估限额。记录终止时的消耗和具体障碍，保留未知前沿的制动 |

**测试接缝与验收**

| 场景 | 通过条件 |
|---|---|
| 长直路跨至少两个窗口、窄转弯 | 已验证且可安全连接的接续没有窗口末端的强制松键。跨点和最终到达能由实测位置核对。窄角可安全减速 |
| 台阶、跳跃、下落 | 起跳、空中和落地与路线授权一致。确认落地后才更新对应进度。落地未知有明确状态和最后确认脚位 |
| 地形证据失效、规划来不及、取消和断线 | 在仍可确认的范围内停走，控制归还给动作 owner。回执区分正常到达、因证据不足停止、部分位移与未确认效果 |
| E4 同场景对照 | 在 Minecraft Java 1.20.1 测试服固定地图、起终点、初始姿态与速度、允许手段和预算。对比中途停顿次数与时长、前进键释放次数、到达率、实际路径长度和停止原因 |
| E5 真实模型自驱 | 使用集成版本启动 Session。Agent 自己选择目标、查技能并提交动作。关联 trace、执行回执与位置、方块或背包变化。采集木材或制作工作台可作为测试环境中的机会，按实际选择记录是否发生与是否完成 |

定向测试从 Adapter 的 `test/navigation-coordinator.test.ts`、`test/navigation-edges.test.ts`、`test/action-walk-waypoints.test.ts` 入手。复用 Adapter 的 E4 驱动 `scripts/e4-minecraft-1.20.1.mjs` 接入缺少的长路线场景。E4 记录身体与服务器的实测行为，E5 记录模型选择和端到端反馈，分别登记结果。受控几何或物理测试作为各自证据保留。

## 5. 度量、风险与批次交接

### 验证命令

从改动所在仓库运行对应定向检查，再按实际改动运行受影响包的类型检查。Windows 环境若限制 Node 创建测试子进程，可对定向用例加 `--test-isolation=none`。以下是现有入口，新增回归用例应穿过任务卡指定的公开接缝。

```powershell
# Ludens，批次一
node --test packages/core/test/extensions/capability-provider.test.ts packages/core/test/extensions/world-state-adapters.test.ts packages/core/test/runtime/delivery-recovery.test.ts packages/composition/test/session-runtime.test.ts

# Ludens，批次二
node --test packages/capabilities/test/resolver.test.ts packages/execution/test/interpreter.test.ts packages/core/test/skill-execution/bridge.test.ts packages/core/test/runtime/live-recovery.test.ts packages/composition/test/e2e-gridworld.test.ts

# curio-minecraft-adapter，批次一和批次三各自的定向检查
node --test test/base-manual.test.ts test/l5-intake.test.ts
node --test test/navigation-coordinator.test.ts test/navigation-edges.test.ts test/action-walk-waypoints.test.ts test/action-move-step.test.ts test/capabilities-movement.test.ts
```

E4 用测试服和本批工件，通过 `npm run test:e4` 的现有驱动加入并执行长路线场景。先确认记录里确实执行了所列路线，再比较结果。E5 通过实际控制面的 Session 启动，确认加载的是同一工件与配置，并为采样会话开启 LLM trace。

### 度量口径

- **动作间隔**取前一步实际结束到下一步实际启动的毫秒差。记录其间的 LLM 请求数与总耗时，分别标记同一序列内、跨序列，以及 Agent 主动等待。
- **终态唤起数**用执行 ID 和终态修订对齐通知、Turn 和 Run。需要决策的 `important_event` 独立对账。相同执行上一次未知事件与一次最终确认按不同事实计数。
- **导航停顿**记录每次前进键释放到下一次按下及实测速度。单列终点、真实阻挡、授权边界和证据不足造成的停车。空间状态变化以实时回执和证据为准。
- **证据留存**使用已有 `llm-traces`、`runs.jsonl`、`turns.jsonl` 和执行材料。按 `runId`、`requestId`、`executionId` 关联，记录样本范围、版本、配置和实际模型 token 用量。交接只附够用的摘录与引用，保护连接凭据。

| 主要风险 | 处理与验收 |
|---|---|
| 模型继续靠报错猜参数 | 用实际会话验证读到的语义约束和执行校验一致，并统计同类字段错误是否下降 |
| 连续派发时授权或世界已变 | 每步复核当前 grant，与副作用相关的事实由 Adapter 现场确认。恢复沿原身份对账 |
| 保持前进键时闯入未知边缘 | 前瞻范围覆盖制动距离。接续迟到或证据失效时测得可安全收键；把必要制动计入停止原因 |
| 合计调用下降却无法证明游戏进展 | 同时检查位置、方块和背包回读。按受控测试、E4、E5 分别记录，实服未测项记为待验证 |

### 进度与交接

| 批次 | 依赖 | 状态 | 交付证据 |
|---|---|---|---|
| 一 技能契约与反馈 | 已确认的会话及包基线 | 待实施 | 实际契约读取和调用、当前事实、去重与对账记录 |
| 二 一次性顺序执行 | 批次一的契约和通知行为，已确认的公开合同 | 待实施 | 公开入口测试、零中间模型调用、失败与恢复的执行记录 |
| 三 跨路段控制与实服 | 适配器控制可提前实现。最终联调使用批次一、二的集成版本 | 待实施 | 导航测试、同场景 E4 对照、真实模型 E5 日志 |

每批通过后只更新这一张表与必要的证据链接。记录两仓提交或工件、实际通过的检查、验收结论及剩余阻塞。后续 Agent 从首个未通过的批次接续，沿两仓现有规则处理代码改动和提交。环境受限时先完成可验证的部分，让受阻的实服项目保留待验证状态。

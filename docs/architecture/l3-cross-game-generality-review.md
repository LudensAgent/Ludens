# L3-F — Cross-Game Generality Review

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-F 交付物；`code-review`（Standards + Spec）与 `codebase-design` 复审 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `41debeb`（合同只读核对） |
| 证据等级 | E0（虚拟案例合同演练）；无真实游戏、无 E4/E5 |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |

> **目的**：用三种差异明显的虚拟游戏检验 L3 合同是否被 Minecraft
> 专用接口污染。演练不实现 Adapter，只检查同一套 L4/L5/L6/Core 合同
> 能否表达不同控制模型；游戏差异必须留在 Package/Adapter 内。演练
> 结果不是实现/验收证明。

---

## 1. 方法与约束

### 1.1 参与演练的合同

| 层 | 合同 |
|---|---|
| Package | `ludens.game.json` / 资产描述 / integrity / dependency（L3-B） |
| L6 | `SkillDefinitionInput`、`registerBase`、`RegistryContext`、`SkillRef` |
| L4 | `SkillAdapterPort`、`BaseSkillImplementation`、`BaseImplementationIdentity`、`FixedExecutionDescription` |
| L5 | `WorldObservationBatch`、`WorldModelProvider.ingest`（可选） |
| Core | `GameAdapterPort`、`GameEventSource`/`GameEventNormalizer`、`createSessionEventBinding`、`ResourceBinding` |
| L3 | Base Skill 声明、implementation binding、Atomic Action 内部化 |

### 1.2 判定规则

> 下文的 Package 段落是**字段摘要**，不是完整 manifest 实例；
> 完整实例还必须包含 `assets`、`integrity`、`provenance`，且
> `gameId` 位于 `game.gameId`、Adapter 字段位于 `adapter.*`。
> 所有案例的 Base Skill 都走 L3-C §2 的
> `registerBase → validate → (publish)` 路径；各案例只列绑定差异。

一个案例通过，当且仅当：

- Package 能用同一 manifest 表达；
- Base Skill 能通过 L6 `registerBase` 注册；
- 实现能通过 L4 五字段 identity 精确绑定；
- Atomic Action 不进入 L6/L7/L4 公共类型；
- Observation 能映射为 `WorldObservationBatch`（或明确不接入 L5）；
- Event 能映射为 `GameSignal`/`GameEventSource`（或明确不提供）；
- 预算、取消、unknown、证据语义能落到现有字段；
- 不需要给通用 L4 增加游戏专属字段。

如果必须新增通用字段才能表达一个案例，本审查失败。

---

## 2. 案例 A — 持续世界、实时移动（voxel-like）

### 2.1 Package

```text
packageId: example.voxel
packageVersion: 1.0.0
game.gameId: voxel
skillNamespace: voxel
adapter.adapterId: voxel-client
adapter.runtimeVersion: 1.0.0
```

资产：

- Knowledge：方块/物品/配方/结构文档；静态、版本适用性精确值。
- Contracts：`voxel.contract.navigate.input` 等。
- Base Skills：`voxel.movement.navigate`、`voxel.block.break`、
  `voxel.block.place`、`voxel.observe`。
- Observation contract：位置/方块/背包快照版本 1。
- Event contract：位置/方块/实体/背包变化版本 1。
- `gameSpecific`：按键映射、视距、客户端配置；通用层忽略。

### 2.2 实现绑定

| Skill | `bindingKey` | `implementationId` | `implementationVersion` |
|---|---|---|---|
| `voxel.movement.navigate` | `voxel-client/base/navigate` | `voxel.base.navigate` | `1.0.0` |
| `voxel.block.break` | `voxel-client/base/break` | `voxel.base.break_block` | `1.0.0` |
| `voxel.block.place` | `voxel-client/base/place` | `voxel.base.place_block` | `1.0.0` |
| `voxel.observe` | `voxel-client/base/observe` | `voxel.base.observe` | `1.0.0` |

`BaseImplementationIdentity` 五字段由 L6/loader/声明生成；环境
`portId`/`scopeId` 不进入 identity。

### 2.3 Atomic Action

内部动作：forward/backward/turn/jump/use/attack/place/break。它们：

- 不注册为 Skill；
- 不进入 L7 工具目录；
- 不进入 L4 IR；
- 由 `voxel.movement.navigate` 等 Base 实现内部使用。

### 2.4 观察与事件

- Observation：有界快照（位置、附近方块、背包摘要、有限实体），
  `origin:"observed"`；批大小受 `WORLD_BATCH_LIMITS` 限制。
- Event：`GameSignal.source = "voxel-client-events"`；`sourceEpoch`
  随 `GameEventSource` 的连接/世界轮换；`sequence` 单调；
  `supportsReplay=false`；事件不写 World Model。
- 世界身份：composition 显式提供 `worldKey`/`worldId`/`generation`；
  `environmentBindingId` 按 L3-D 公式。

### 2.5 预算/取消/unknown/证据

- 预算：L4 静态预算只覆盖 closure/calls/depth/loop；导航距离/超时
  是 Adapter 内部边界（Base Skill 输入 + `AbortSignal`/内部计时），
  不是 L4 预算字段。break/place 声明
  `block_break`/`block_place` effect；Adapter 能严格预留时
  `strict`，否则 `estimated`。
- 取消：导航可确认停止 → `cancelled`；break/place 若 effect 边界
  不可确认 → `unknown`。
- unknown：`getOperationStatus` 按 operationId 对账；不自动重派。
- 证据：执行报告 + 后续 observation 确认方块变化；报告本身不是
  direct observation。

### 2.6 游戏专属扩展

无通用合同扩展；差异在 `gameSpecific` 与 Adapter 内部。

---

## 3. 案例 B — 回合制策略（turn-based）

### 3.1 Package

```text
packageId: example.tactics
packageVersion: 1.0.0
game.gameId: tactics
skillNamespace: tactics
adapter.adapterId: tactics-api
adapter.runtimeVersion: 1.0.0
```

资产：

- Knowledge：单位/地形/规则/派系文档。
- Base Skills：`tactics.unit.move`、`tactics.unit.attack`、
  `tactics.turn.commit`、`tactics.observe`。
- Observation contract：回合快照（棋盘、单位、资源、可见性）。
- Event contract：回合结算增量（移动/伤害/消灭/回合开始）。
- `gameSpecific`：规则集版本、派系、地图尺寸。

### 3.2 实现绑定

| Skill | `bindingKey` | `implementationId` |
|---|---|---|
| `tactics.unit.move` | `tactics-api/base/move` | `tactics.base.move_unit` |
| `tactics.unit.attack` | `tactics-api/base/attack` | `tactics.base.attack_unit` |
| `tactics.turn.commit` | `tactics-api/base/end_turn` | `tactics.base.end_turn` |
| `tactics.observe` | `tactics-api/base/observe` | `tactics.base.observe` |

### 3.3 Atomic Action

`tactics.unit.move`、`tactics.unit.attack`、`tactics.turn.commit`
是已注册的 Base Skill。它们的实现内部使用原子动作：选择单位、发出
移动/攻击命令、确认、提交/结束回合原语。原子动作不暴露为 Skill；
`tactics.turn.commit` 是 Base Skill（有独立授权/效果边界），其实现
内部调用“提交回合”原语，而不是反向把 `turn.commit` 当作原子动作。
一次 `turn.commit` 的输入明确包含本回合要提交的命令集合；命令集合
由 Agent/上层提供，Base 实现不得自行追加未授权命令。

### 3.4 观察与事件

- Observation：每回合/每次结算后的棋盘快照；`observedAt` 是
  Adapter/来源提供的观察时间（不保证是 wall clock）。回合号放在 `GameSignal.type`/
  `summary` 或 `WorldObservation.sourceRevision` 中；**不得**依赖
  `GameSignal.payload` 进入上下文（payload 仅诊断），也**不**新增
  `GameSignal.turn` 或 L4 字段。
- Event：`unit_moved`、`damage`、`eliminated`、`turn_started`；
  `sequence` 在 epoch 内；如服务器提供完整日志可 `supportsReplay=true`，
  否则 false。事件不是完整棋盘快照。
- 无连续 `move_to`；`unit.move` 的输入是目标格/区域，L4 不关心。

### 3.5 预算/取消/unknown/证据

- 预算：L4 静态预算仍是 closure/calls/depth/loop；每回合动作数/
  命令数是 Adapter 内部边界，不是 L4 `StaticBudgetGrant` 字段。
  Adapter 可在 `reserveEffect` 中拒绝超额命令并返回
  `effect_budget_exhausted`/`rejected`；也可以在一次 `turn.commit`
  的 effect 声明中表达本回合提交量。不得声称 L4 有 per-turn 预算
  字段。
- 取消：提交前可取消；提交后服务器可能不接受取消 → `unsupported`/
  `unconfirmed`，L4 保持 unknown 或终态，按实际结果。
- unknown：命令 accepted 不等于结算完成；用 commandId/
  `getOperationStatus` 对账。
- 证据：结算后的 observation；命令 accepted 不是效果证据。

### 3.6 游戏专属扩展

无通用合同扩展；回合概念不进入 L4/L5 类型。

---

## 4. 案例 C — 2D 平台/动作（input-timing）

### 4.1 Package

```text
packageId: example.platformer
packageVersion: 1.0.0
game.gameId: platformer
skillNamespace: platformer
adapter.adapterId: platformer-input
adapter.runtimeVersion: 1.0.0
```

资产：

- Knowledge：关卡机制/敌人/道具文档（可选）。
- Base Skills：`platformer.jump_to`、`platformer.attack`、
  `platformer.observe`。
- Observation contract：帧/区域快照（位置、生命、附近实体）。
- Event contract：碰撞/受击/死亡/检查点。
- `gameSpecific`：键位、帧率、输入时序参数。

### 4.2 实现绑定

| Skill | `bindingKey` | `implementationId` |
|---|---|---|
| `platformer.jump_to` | `platformer-input/base/jump` | `platformer.base.jump_to` |
| `platformer.attack` | `platformer-input/base/attack` | `platformer.base.attack` |
| `platformer.observe` | `platformer-input/base/observe` | `platformer.base.observe` |

### 4.3 Atomic Action

内部动作：left/right/jump/attack 的按键时序、局部反馈、停止。它们由
Base 实现内部管理；不注册、不进入 IR。

局部反馈的消费方式：`platformer.jump_to` 的 `invoke` 在内部循环读取
当前位置/速度/碰撞观察，调整按键时序，并在到达目标、取消、超时或
不可达时停止。这个循环不调用另一个 Skill、不创建 L4 子调用、不暴露
为 IR 节点；L4 只看到一个有界 operation 的结果。证据是操作后的帧
观察 + `AdapterOperationResult`；内部每一步不单独成为 L4 证据。

### 4.4 观察与事件

- Observation：有界区域/帧快照；可为 partial；未观察区域不写成
  “不存在”。
- Event：高频碰撞/受击/死亡；`sourceEpoch` 随 `GameEventSource`
  连接/世界轮换（不是 per-Session 身份）；`sequence` 单调；
  队列可能 drop/coalesce，必须报告诊断；`supportsReplay=false`。
- 世界模型可选：若游戏没有可持久化世界事实，可以不接入 L5；事件
  仍可进入 P5，但不自动成为 World fact。

### 4.5 预算/取消/unknown/证据

- 预算：L4 静态预算只覆盖 closure/calls/depth/loop；时间/帧数是
  Adapter 内部边界（Base Skill 输入 + `AbortSignal`/内部计时），
  不是 L4 预算字段。effect `attack`/`damage` 走既有 effect 声明。
- 取消：停止输入通常可确认 → `cancelled`；若已发生碰撞/伤害，
  effect 边界未知 → `unknown`。
- unknown：不自动重派；用 operationId 对账。
- 证据：动作后的帧观察；执行报告不替代观察。

### 4.6 游戏专属扩展

无通用合同扩展；输入时序留在 Adapter。

---

## 5. 对照矩阵

> A 与 C 同属连续局部控制家族；它们真正不同的合同面是：A 的
> 移动/方块 effect 边界、C 的高频事件/队列丢弃与可选 L5。B 提供
> 回合提交授权边界。三者合计覆盖的是**合同面差异**，不是三个
> 完全正交的控制模型。

预算说明：L4 `StaticBudgetRequest` 只有 `closureNodes`/`maxDepth`/
`maxCalls`/`maxLoopIterations`；距离、超时、帧数、每回合动作数都是
Adapter 内部边界（通过 `AbortSignal` 或 `invoke` 内部计时实现），
**不是** L4 预算字段。三种案例都只依赖 L4 静态预算 + Adapter 内部
边界，不新增通用预算字段。

| 维度 | A 持续世界 | B 回合制 | C 平台/动作 |
|---|---|---|---|
| 控制模型 | 连续输入/局部控制 | 离散命令/回合提交 | 输入时序/局部反馈 |
| 时钟 | 实时/来源时间 | 回合 + 来源时间 | 帧/实时 |
| Base Skill | navigate/break/place/observe | move/attack/commit/observe | jump/attack/observe |
| Atomic Action | 按键/SDK 调用 | 选单位/命令/结束回合 | 按键时序/碰撞 |
| Observation | 有界快照 | 回合快照 | 帧/区域快照 |
| Event | 位置/方块/背包 | 回合结算增量 | 碰撞/受击/死亡 |
| Replay | 通常不支持 | 可能支持日志 | 通常不支持 |
| 预算 | 距离/时间/effect | 动作数/命令/effect | 时间/帧/effect |
| 取消 | 可确认或 unknown | 提交后可能 unsupported | 通常可确认/可能 unknown |
| 世界身份 | worldKey/worldId/generation | 同左（回合内稳定） | 同左（关卡/会话） |
| L5 接入 | 是 | 是 | 可选 |
| 游戏专属数据 | `gameSpecific` | `gameSpecific` | `gameSpecific` |
| 通用 L4 新字段 | 无 | 无 | 无 |

---

## 6. 负向检查

### 6.1 无 Minecraft 专用字段

通用 L4/L5/L6/Core 合同没有被要求新增：

- `move_to`、`mine`、`place_block`、`jump`、`hotbar`；
- 方块/物品/背包/维度/饥饿等字段；
- 键位/鼠标/触屏输入类型；
- 回合号/帧号作为通用时间字段。

以上都留在 Package 资产、`gameSpecific` 或 Adapter 内部。

### 6.2 可选概念保持可选

- 没有 inventory/crafting/base/spatial map 的游戏，不伪造对应
  Capability 或 Skill。
- 没有 EventSource 的游戏，可以只提供 observation/query；不强制
  实现 `getEventSource`。
- 没有 World Model 的游戏，可以不接入 L5.3；不强制写入
  `WorldObservationBatch`。
- 没有 cancellation 的游戏，`cancel` 返回 `unsupported`/
  `unconfirmed`；不伪造 `cancelled`。
- 没有 effect 预留给付的游戏，省略 `reserveEffect`；L4 记录
  `estimated`/`none`，不谎称 strict。
- 本节是**合同级省略检查**，不是第四个案例；没有为“无事件源/
  无世界模型”单独构造完整 Package。省略路径由现有可选 seam
  （`getEventSource?`、可选 `WorldModelProvider`）保证。

### 6.3 身份与证据

- 所有案例使用同一 `BaseImplementationIdentity` 五字段；
- 所有案例使用同一 `SkillGrantAuthority`/effect/budget 语义；
- 所有案例的执行结果是 reported evidence，不是 direct observation；
- 所有案例的事件不自动触发 Skill/Run/World fact。

---

## 7. 结论

| 判定项 | 结果 |
|---|---|
| 同一 manifest 表达三种游戏 | 通过 |
| 同一 L6 `registerBase` 注册 | 通过 |
| 同一 L4 五字段 identity 绑定 | 通过 |
| Atomic Action 不暴露 | 通过 |
| Observation → L5.3（或明确不接入） | 通过 |
| Event → P5（或明确不提供） | 通过 |
| 预算/取消/unknown/证据 | 通过（L4 静态预算 + Adapter 内部边界；使用现有字段） |
| 需要通用 L4 游戏专属字段 | 无 |
| 需要第二 Registry/Runtime/Event Bus | 无 |

**结论：合同通用性演练结果通过（E0 静态映射）。** 三种游戏都可以
由 Package、Knowledge、Base Skill、Implementation Binding、Adapter
表达；L4/L5/L6/Core 不需要 Minecraft-specific 字段。该结果不证明
真实实现兼容；若未来真实 Adapter 需要新的通用合同，必须回到
L3-G/ADR 重新审查，而不是在 Adapter 中绕过。

---

## 8. 限制

- 本审查是 E0 静态合同演练；没有真实 Adapter/游戏/模型。
- 回合制与平台游戏的取消/重放/效果边界只是合同映射，未实现。
- 真实世界身份、事件完整性和 observation 可信来源仍需 E4 验证。
- 本文件不新增公共 API；不改变 L3-B/C/D 的冻结结论。

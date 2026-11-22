# Minecraft 自主游玩诊断与修复记录（`curio-test-01-9fcd`）

- **日期**：2026-11-22
- **目标会话**：`curio-test-01-9fcd`（数据目录 `E:/LudensAgent/ludens-minecraft-data-20261121-p3`）
- **Minecraft 服务器**：`127.0.0.1:25565`（Fabric 1.20.1，锁定版本 `mineflayer@4.39.0`）
- **涉及修改的仓库**
  - `E:/LudensAgent/curio-minecraft-adapter`（分支 `fix/environment-dimension`）
  - `E:/LudensAgent/Ludens`（分支 `fix/minecraft-autonomous-loop`）
- **参考仓库（只读）**：`E:/Repos/MinecraftLLM`
- **目标**：诊断 Curio 偶尔能走几步，却无法探索更远或自主推进 Minecraft 游戏进程的原因，包括砍树、拾取原木，以及合成木板、工作台、木棍和工具。在严格遵守 Ludens 的游戏无关分层和智能体自主性边界的前提下，分批修复根因，在 `curio-test-01-9fcd` 上迭代实测（每次测试后都停止会话），并通过全量单元测试、覆盖率检查和 `code-review` 审查门槛。

---

## 1. 确认的根因（初始日志与迭代实测）

以下 8 个根因均通过执行记录、LLM 调用轨迹（`llm-traces.jsonl`）、适配器台账（`v2.json`）、`spatial.sqlite` 和 `127.0.0.1:25565` 上的实测会话得到确认。

| 编号 | 观察到的现象 | 根因 | 所属层与修复 |
|---|---|---|---|
| 1 | `resource__query(source: "spatial")` 起初报 `provider_not_found`，后来只返回停留在出生点的抽象区域计数，还夹杂过期的 `minecraft:air` 记录 | (a) `session-runtime.ts` 在 `world.generation === "default"` 时跳过空间绑定。(b) `cognition.ts` 传入 `allowDefaultGeneration: false`。(c) `spatial-resource-provider.ts` 忽略 `request.query`，只返回概览计数，缺少实测材质和坐标。(d) `module.ts` 在启动时固定 `spatialFor`，`spatialAnchors` 只以复合 `sourceEpoch` 为键，缺少数值型 `spatialSourceEpoch`。(e) `read.ts` 为过期空气格输出 `material: "minecraft:air"` | **Ludens**（`spatial-resource-provider.ts`、`cognition.ts`、`session-runtime.ts`、`adapters.catalog.minecraft.ts`）和**适配器**（`module.ts`、`spatial/read.ts`）。允许绑定默认世界代次，新增动态 `resolveTarget`、可选的游戏无关 `facts.readWindow` 材质与坐标摘要及文本匹配，同时使用复合和数值型代次作为锚点键，并省略过期空气格的 `material` |
| 2 | `explore_toward` / `travel_to` 卡在 `UNKNOWN: 2 required cell(s) unobserved`（`segments=0`），或在格子边缘站立时与相邻方块碰撞 | (a) `boundaryObservationCells` 对非整数坐标遗漏了 0.6×0.6 身体轴对齐包围盒（AABB）的角点所覆盖的格列，且 `searchRouteCandidate` 未为 `UNKNOWN`/`STALE`/`INCOMPLETE` 边界附上 `evidenceCells`。(b) 偏离格子中心的脚部位置使身体伸入相邻方块，缺少局部归心操作。(c) 单个路段出现 `"deviation"` 或 `"blocked"` 就立即中止探索。(d) `walkSafetyProblem` 的前瞻范围可能超出短路段末端 0.7 格。(e) 上坡 `step` 的 `pressKeys` 持续 350 毫秒，时间过短。(f) 默认搜索预算（`maxSearchNodes: 2048`、`maxSurfaceReads: 16384`、`maxReplans: 16`）在三维丘陵地形上很快耗尽 | **适配器**（`spatial/navigation.ts`、`navigation/boundary-evidence.ts`、`navigation/coordinator.ts`、`navigation/budget.ts`、`actions/primitives.ts`）。补上有数量上限的 `evidenceCells`，采样非整数位置下身体 AABB 的角点，新增带验证的局部归心（`tryCenterInCurrentCell`），允许 `explore` 模式在已落地且有进展时连续重规划最多 2 次，将步行安全前瞻限制在路段剩余距离内，把迈步按键时长提高到 480 毫秒，并提高三维地形导航的默认搜索预算 |
| 3 | `explore_toward` 达到要求的距离（`STOPPED`，`stopReason: "distance_met"`），却被报告为执行失败 | `capability-receipt.ts` 一律把 `STOPPED` 映射为 `"partial"`，L4/L6 因而报告 `execution_failed`（`distance_met`） | **适配器**（`base/capability-receipt.ts`）。把 `stopReason` 传入 `capabilityActionStatus`，将 `STOPPED` 与 `distance_met` 的组合映射为 `"completed"` |
| 4 | 工具或技能连续快速完成 4 次后，智能体停顿约 98 秒 | `EventManager` 的默认 `wakeupRateLimit` 是每 60 秒 `4` 次唤醒（`DEFAULT_MAX_WAKEUPS`），导致 `execution_completed` 通知要等到限流窗口更新 | **Ludens**（`session-runtime.ts`）。为 `CreateSessionRuntimeInput` 新增 `wakeupRateLimit?: WakeupRateLimitOptions`，默认值为 `{ windowMs: 60_000, maxWakeups: 30 }` |
| 5 | 智能体砍树并捡到橡木原木后，仍以为物品栏为空，也看不到附近的掉落物 | `stateSnapshot.fields` 缺少 `inventory` 和 `nearby`，且 `resource__query(source: "worldState")` 默认每页 4 条，截掉了放入原木的快捷栏槽位 `39..41` | **适配器**（`perception/snapshot.ts`、`module.ts`）。输出有上限的 `inventory.summary`（已占用槽位、空槽数量，以及玩家可用槽位 `9..44` 中最多 2 个空槽）和 `nearby.summary`（最多 6 个最近实体，包含掉落物标识、`id`、取整后的坐标和距离），并在 `stateSnapshot.fields` 中映射这两项 |
| 6 | 实测中每次 `craft`、`transfer` 或容器操作都以 `status: "unknown"`（`*_sync_unconfirmed`）失败 | 锁定版本 `mineflayer@4.39.0` 中，`inject_allowed` 在 `createBot()` 返回后才延迟挂载 `bot._syncWindow`，包装后的机器人实例因此出现 `bot.syncWindow === undefined` | **适配器**（`inventory/window.ts`）。调用时若缺少 `bot.syncWindow`，则回退到 `bot._syncWindow`，保留 `dist/index.js` 的导出接口和 F2 的 `moduleDigest` |
| 7 | 非正方形的有序配方（如 `stick`、`wooden_sword`、`wooden_axe`）无法合成，合成还可能尝试将产物放入输出、合成网格或护甲槽位（`0..8`） | (a) `gridSlotFor` 用 `windowWidth` 代替 `shape.width` 计算 `(row, col)`，当 `shape.width !== windowWidth` 时行位置错乱。(b) `executeCraft` 未在点击前拒绝合成结果、网格或护甲槽位作为目标 | **适配器**（`inventory/operations.ts`）。保留 `shaped: boolean`，用 `shape.width` 计算 `(row, col)` 后映射到 `windowWidth`（2×2 网格为 `2`，3×3 网格为 `3`）。点击前拒绝无效目标槽位（2×2 为 `0..8`，3×3 为 `0..9`），并提示使用玩家槽位 `9..44` |
| 8 | `transfer` 对已打开的容器忽略 `closeContainer: true`。`use_item_hold` 消耗一组物品中的最后一个时返回 `status: "unknown"` | (a) `executeTransfer` 只关闭当次调用打开的容器。(b) `executeUseItemHold` 在松开按键后检查手持物品是否存在，耗尽后空手时未采纳已观测到的负向 `resourceChanges` | **适配器**（`inventory/operations.ts`、`actions/primitives.ts`）。当 `closeContainer: true` 且 `window !== bot.inventory` 时关闭 `transaction.window`。`executeUseItemHold` 观测到指定物品被消耗（`delta < 0`）时，将其视为 `"completed"` |

---

## 2. 实测验证记录（`127.0.0.1:25565` 上的 `curio-test-01-9fcd`）

所有实测均在真实的 Minecraft 1.20.1 Fabric 服务器上运行，使用真实的 LLM 调用，并在测试结束后立即正常停止会话。

1. **实测 #1（第 1、2 批，导航与空间）**
   - `resource__query(source: "spatial")` 查询成功，消除了 `provider_not_found`，返回了附近真实的 `oak_log` 坐标。`explore_toward` 成功上坡并穿越崎岖地形，状态为 `distance_met -> completed`。
   - 暴露了根因 #4（`DEFAULT_MAX_WAKEUPS = 4` 导致 4 次唤醒后停顿 98 秒），也发现 `sourceEpoch` 与 `spatialSourceEpoch` 不匹配，以及过期的 `minecraft:air` 干扰结果。
2. **实测 #2（唤醒限流、动态锚点与过期空气过滤）**
   - 98 秒停顿完全消失。空间窗口随 Curio 的实时位置移动，返回的 `oak_log` 结果没有过期空气干扰。
   - Curio 导航到树旁并砍下 `oak_log`（`dig_block -> completed`），随后暴露根因 #5。捡到的原木位于槽位 `39..41`，提示词快照中看不到，`worldState` 默认分页结果也未包含它们。
3. **实测 #3（状态快照中的 `inventory.summary` 和 `nearby.summary`）**
   - Curio 立即看到了物品栏槽位和附近的掉落物，导航到掉落的原木旁，拾取后尝试 `craft(oak_planks)`。
   - 暴露了根因 #6（延迟执行的 `inject_allowed` 导致 `bot.syncWindow === undefined`，进而出现 `craft_sync_unconfirmed`）和根因 #7b（目标槽位 `0` 进入了点击阶段）。
4. **实测 #4（延迟挂载的 `_syncWindow` 回退与合成目标槽位检查）**
   - `craft(oak_planks)` 在服务器上合成成功，槽位 36 出现 `4 oak_planks`。
   - 暴露了根因 #7a。`gridSlotFor` 使用 `windowWidth` 计算位置，导致 `stick` 的 1×2 竖向有序配方在 2×2 网格中映射错误，配方位置应由 `shape.width` 决定。
5. **实测 #5a/5b（非正方形有序配方的网格映射、`closeContainer` 与 `use_item_hold` 消耗最后一件物品）**
   - 5a 中误对 `ludens.minecraft.java` 执行 `uninstall`，停用了本地数据目录中的 36 个部署版本。`deployment/registry.json` 和 `deployment/packages.json` 中的全部 36 个版本均已恢复，并通过 `parseRegistryState` 和 `stateHash` 验证。
   - 5b 确认 36/36 项技能均处于启用状态，会话正常启动。
6. **实测 #6（`ses_81404ec8-fa23-4320-ae3f-d2ba58aaba0e`，约 105 秒，42 条 LLM 调用轨迹，19 次适配器操作，验证完整自主推进流程）**
   - `craft` → `completed`（`1x crafting_table`）
   - `dig_block` → `completed`（位于 `(-822, 87, -136)` 的 `oak_log`）
   - `craft` → `completed`（`4x stick`，在 2×2 网格中使用 1×2 有序配方）
   - `place_block` → `completed`（在 `(-821, 87, -137)` 放置 `crafting_table`）
   - `craft` → `completed`（`1x wooden_pickaxe`，在已放置的 `crafting_table` 上使用 3×3 有序配方）
   - `dig_block` ×4 → `completed`（Curio 装备并使用 `wooden_pickaxe`，开始挖掘通往石层的下行阶梯）
   - 会话正常停止（`phase: "stopped"`、`lastError: undefined`，没有未结案的执行）。

---

## 3. 修改的文件

### `E:/LudensAgent/Ludens`（游戏无关核心与组合层，以及 Minecraft 适配器目录配置）

- `packages/core/src/extensions/spatial-resource-provider.ts`：新增可选的 `resolveTarget` 和 `facts`（`Pick<SpatialFactsPort, "readWindow">`），提供有上限的游戏无关材质与坐标摘要，支持文本匹配，并按新鲜度优先、距离其次排序。读取因取消以外的原因失败时回退到概览，调用方取消时传播取消信号。
- `packages/composition/src/cognition.ts`：向 `mapL3SpatialWorldBinding` 传入 `allowDefaultGeneration: true`，为 `createSpatialResourceProvider` 接入可选的 `resolveTarget` 和受信任的 `facts: bridge`。
- `packages/composition/src/session-runtime.ts`：允许 `"default"` 代次进行空间绑定，接入实时 `resolveTarget`，新增 `wakeupRateLimit` 选项，默认值为 `{ windowMs: 60_000, maxWakeups: 30 }`。
- `examples/control-plane/adapters.catalog.minecraft.ts`：配置 `spatialReadWindow: { min: [-24, -32, -24], max: [24, 64, 24] }`。
- `packages/core/test/extensions/spatial-cognition-adapters.test.ts`：新增测试，覆盖动态 `resolveTarget`、游戏无关的材质摘要、匹配和新鲜度排序、材质为空、非取消错误时的回退，以及取消传播。
- `packages/composition/test/session-runtime.test.ts`：更新空间绑定测试，覆盖 `"default"` 和已声明的代次，并新增测试，覆盖默认和自定义 `wakeupRateLimit` 以及每次查询时重新求值的动态 `resolveTarget`。

### `E:/LudensAgent/curio-minecraft-adapter`（Minecraft 适配器及导航、物品栏和感知）

- `src/spatial/navigation.ts`：通过 `evidenceGate` 为缺少 `evidenceCells` 的 `UNKNOWN`/`STALE`/`INCOMPLETE` 边界补充证据，最多处理 16 个边界。
- `src/spatial/read.ts`：对过期空气格（`!fresh && air`）省略 `material`。
- `src/navigation/boundary-evidence.ts`：当 `to` 坐标为非整数时，纳入 0.6×0.6 身体 AABB 占地范围覆盖的格列。
- `src/navigation/coordinator.ts`：新增有明确范围且带验证的格内归心（`tryCenterInCurrentCell` 和 `overhangBlockedBoundaries`），将 `step` 的 `pressKeys` 时长提高到 480 毫秒，并允许 `explore` 模式在已落地且有进展时连续重规划最多 2 次。
- `src/navigation/budget.ts`：提高默认三维导航搜索预算（`maxSearchNodes: 4096`、`maxSearchEdges: 32768`、`maxSurfaceReads: 65536`、`maxReplans: 48`）。
- `src/actions/primitives.ts`：将 `walkSafetyProblem` 的前瞻限制在路段剩余距离内，并让 `executeUseItemHold` 在一组物品的最后一个被消耗时采纳观测到的消耗（`delta < 0`）。
- `src/base/capability-receipt.ts`：将 `STOPPED` 与 `distance_met` 的组合映射为 `"completed"`。
- `src/module.ts`：同时用复合 `sourceEpoch` 和数值型 `spatialSourceEpoch` 作为 `spatialAnchors` 的键，并在 `stateSnapshot.fields` 中映射 `inventory` 和 `nearby`。
- `src/perception/snapshot.ts`：输出有上限的 `inventory.summary` 和 `nearby.summary`。
- `src/inventory/window.ts`：在调用时缺少 `bot.syncWindow` 的情况下回退到 `bot._syncWindow`。
- `src/inventory/operations.ts`：让 `gridSlotFor` 使用 `shape.width` 修复非正方形有序配方的映射，在点击前拒绝将合成输出、网格或护甲槽位作为目标，并让 `executeTransfer` 对已打开的容器执行 `closeContainer: true`。
- 更新或新增的测试包括 `test/action-use-item.test.ts`、`test/action-walk-waypoints.test.ts`、`test/base-capability-templates.test.ts`、`test/module.test.ts`、`test/navigation-boundary-evidence.test.ts`、`test/navigation-coordinator.test.ts`、`test/snapshot.test.ts`、`test/spatial-navigation-seam.test.ts`、`test/spatial-read-runtime.test.ts` 和 `test/window-transactions.test.ts`。

---

## 4. 验证、覆盖率与审查状态

### 自动化检查与覆盖率

- **`curio-minecraft-adapter`**（`LUDENS_CONTRACTS_DIR=E:/LudensAgent/_p3-contracts npm run typecheck && node --test --experimental-test-coverage "test/*.test.ts"`）
  - **1,259 / 1,259 项通过（0 项失败）**，`tsc --noEmit` 通过。
  - 变更文件覆盖率（行 / 分支 / 函数）
    - `src/base/capability-receipt.ts`：100.00% / 100.00% / 100.00%
    - `src/navigation/boundary-evidence.ts`：100.00% / 100.00% / 100.00%
    - `src/navigation/budget.ts`：100.00% / 97.92% / 100.00%
    - `src/spatial/read.ts`：100.00% / 97.55% / 100.00%
    - `src/perception/snapshot.ts`：98.46% / 96.59% / 100.00%
    - `src/actions/primitives.ts`：97.98% / 92.30% / 99.21%
    - `src/module.ts`：96.31% / 85.25% / 87.40%
    - `src/navigation/coordinator.ts`：96.24% / 88.87% / 95.88%
    - `src/spatial/navigation.ts`：95.11% / 89.12% / 97.26%
    - `src/inventory/window.ts`：83.31% / 63.64% / 92.86%（未覆盖的是本次差异之外原有的 Mineflayer 传输和窗口错误路径）
    - `src/inventory/operations.ts`：78.11% / 51.71% / 83.67%（未覆盖的是本次差异之外原有的熔炉、铁砧、附魔和交易分支）
- **`Ludens`**（`npm run typecheck --workspace=@ludens/core --workspace=@ludens/composition`、`npm test --workspace=@ludens/composition`、`node --test "packages/core/test/extensions/*.test.ts"`，以及针对 `spatial-cognition-adapters.test.ts`、`session-runtime.test.ts` 和 `cognition.test.ts` 的覆盖率检查）
  - `@ludens/composition` **781 / 781 项通过（0 项失败）**，`@ludens/core/test/extensions` **334 / 334 项通过（0 项失败）**，定向覆盖率测试 **24 / 24 项通过**。
  - 变更文件覆盖率（行 / 分支 / 函数）
    - `packages/core/src/extensions/spatial-resource-provider.ts`：94.96% / 77.45% / 94.44%（新增代码均已覆盖，唯一例外是第 105–106 行针对非 2D/3D `bounds.kind` 的防御性检查）
    - `packages/composition/src/cognition.ts`：95.27% / 77.97% / 84.62%
    - `packages/composition/src/session-runtime.ts`：80.68% / 79.70% / 62.50%（新增的 `wakeupRateLimit` 和动态 `resolveTarget` 路径已覆盖，未覆盖的行属于本次差异之外原有的错误处理、关闭和常驻指令路径）

### 审查门槛（`mattpocock/skills / code-review` 和 `codebase-design`）

- **第 1 轮**
  - `codebase-design` **通过**（0 个阻塞项）。采纳两项改进建议：`overhangBlockedBoundaries` 改用几何验证，移除了用正则表达式解析自然语言描述的逻辑。将 `resolveTarget()` 移入进行错误映射的 `try/catch`。
  - `code-review` 规范审查**未通过**（4 个阻塞项，均已修复）。仅在 `execution.stopReason === null` 时生成归心诊断。传播 `factsTruncated`，将 `facts.readWindow` 中非中止类错误记录到 `issues`，遇到 `permission_denied` 或 `cancelled` 时直接拒绝。在 `@ludens/core` 中引入与坐标轴约定无关的 N 维欧氏距离，取代假定 Y 轴朝上的 `(0,2)` 距离。为所有新增逻辑补充单元测试。将 `executeUseItemHold` 的条件收紧到 `heldAfter === null && itemConsumed`。消除 `formatMaterialGroup` 和 `clampWalkLookahead` 的重复逻辑。
  - `code-review` 需求审查**未通过**（均已修复）。`nearby.summary` 改为截取 `samples`，之前截取的是 `selected`。修复归心诊断，约束所有路径点路段的步行安全前瞻距离，补齐单元测试，并修正文档中的 `CreateSessionRuntimeInput` 命名。
- **第 2 轮**
  - `code-review` 规范审查**通过**（0 项硬性违规）。依据 `Ludens/AGENTS.md` 和 `curio-minecraft-adapter/AGENTS.md` 验证第 1 轮的全部 5 项问题已修复。
  - `code-review` 需求审查**通过**（0 项遗漏、实现错误或超范围变更）。
  - `codebase-design` **通过**（0 个阻塞性设计问题）。
  - *不可用的条件审查技能*：当时 `.agents/skills` 中未安装 `diagnosing-bugs` 和 `differential-review`，已按 `AGENTS.md` §6.2 记录该限制。

---

## 5. 阶段 2：钻石目标推进、执行流畅性与认知机制启用

- **日期**：2026-11-22
- **阶段 1 的基线提交**
  - `E:/LudensAgent/curio-minecraft-adapter`（`fix/environment-dimension`）：`a44f156`
  - `E:/LudensAgent/Ludens`（`fix/minecraft-autonomous-loop`）：`c1931e2`
- **目标**：操作员**仅**提供一条高层目标（`"去找到并挖到一颗钻石。"`，没有逐步指导）。迭代诊断并移除架构障碍，让 Curio 能自主朝钻石目标推进，通过 `near_end` 里程碑和顺畅的顺序交接，在移动或挖掘时同时思考，并主动使用 Ludens 的认知、工作区、学习和序列机制。整个过程严格遵守 Ludens 核心的游戏无关性（`AGENTS.md` §1、§4）和智能体自主性（`AGENTS.md` §2）。

### 5.1 阶段 2 确认的根因

| 编号 | 观察到的现象（实测探查 #1–#6） | 根因 | 所属层与架构归类 |
|---|---|---|---|
| 9 | 每次 `fast_wakeup`（`near_end`、`execution_completed` 或定时唤醒）后，Curio 都卡在 `deliberate` 模式（`reasoning: true`，每次 LLM 调用耗时 10–25 秒），动作之间停顿约 12 秒 | 上一轮以 `deliberate` 模式完成后，`packages/core/src/runtime/runtime.ts` 从未向 `modes.evaluate` 传入 `progressStatus: "completed"`，因此 `fast_wakeup` 无法切回 `fast` | **Ludens 核心，运行时基础设施**（`runtime.ts`）。在 `latestRun?.reasoningMode === "deliberate" && latestRun.status === "completed"` 时计算 `phaseCompleted`，并在事件唤醒时向 `modes.evaluate` 传入 `progressStatus: "completed"`。执行失败时继续保持 `deliberate` |
| 10 | 运行繁忙时，执行完成通知（`execution_completed`）被永久丢弃，智能体误以为操作仍在运行 | `packages/core/src/execution/notice-bridge.ts` 在已有轮次运行、`processed.deferred === true` 时，仍递增 `delivery.attempts`，直至超过 `maxAttempts` | **Ludens 核心，执行通知投递基础设施**（`notice-bridge.ts`）。用 `Math.min(delivery.attempts + 1, Math.max(1, maxAttempts - 1))` 限制延后投递的尝试次数，并以固定 `backoffMs` 重试，使繁忙时延后的通知仍可重试，避免完成通知被静默丢弃 |
| 11 | 长时间运行的技能执行期间，Curio 4 分钟内轮询 `skill__status` 14 次，始终没有结束当前轮次 | `packages/core/src/execution/tool-handler.ts` 对运行中工具结果的提示没有告知智能体，里程碑和完成通知会自动送达 | **Ludens 核心，事实反馈**（`tool-handler.ts`）。附加通知提示（`" You will be notified automatically on milestones and completion; you may end your turn while it runs."`），说明到达里程碑和执行完成时会自动通知，技能运行期间可结束当前轮次 |
| 12 | `skill__sequence` 的请求全部被拒绝，报错 `"the grant does not cover: ludens.sequence"` | `packages/composition/src/grants.ts` 将 `request.root.namespace`（`SEQUENCE_NAMESPACE = "ludens.sequence"`）加入适配器授权所要求的命名空间集合 | **Ludens 组合层，能力授权检查**（`grants.ts`）。在检查 `request.root.namespace` 时排除合成的 `SEQUENCE_NAMESPACE`，继续严格检查每个被调用步骤在 `requiredNamespaces` 和 `operation.namespace` 中的命名空间 |
| 13 | 按需调用 `system_tools__load` 加载 `context-management`、`cognitive-learning` 或 `reflex` 时，超过工具 schema 的默认上限（8k 个令牌），加载失败。首轮对话也看不到轻量 `learning`（`learning__flag`、`learning__opportunities`） | `packages/composition/src/session-runtime.ts` 使用 `DEFAULT_TOOL_DISCLOSURE_LIMITS.maxSchemaTokens = 8_000`，低于基础集加一个已加载工具包的用量，同时缺少 `additionalPreloadedPackageIds` 接入点。`session-service.ts` 未预加载轻量 `learning` | **Ludens 组合层，渐进披露配置**（`session-runtime.ts`、`session-service.ts`）。提高披露上限至 `{ maxGuidanceTokens: 2_400, maxQuickGuideChars: 6_000, maxSchemaTokens: 20_000 }`，并新增 `additionalPreloadedPackageIds`。在 `session-service.ts` 中传入 `[learningPackage.manifest.id]`，约占 996 个令牌，使 `fast`（16k）和 `deliberate`（64k）的工具前缀保持 100% 一致以命中提示词缓存，同时保留 `<runtime_context>` 的预算 |
| 14 | `cognitive__analyze({ moduleIds: ["economics"] })` 总是以 `state_not_supplied` 失败 | `packages/composition/src/cognition.ts` 只检查静态 `options.cognitiveStates`，未从 `worldProvider` 派生实时资源快照 | **Ludens 组合层，游戏无关事实派生**（`cognition.ts`）。新增游戏无关的 `deriveLiveEconomicState`，从 `worldProvider.getCurrent` 读取近期观测到的资源集合，使用精确的 `EvidenceRef`。没有可计数的事实时返回 `undefined` / `state_not_supplied` |
| 15 | `capability__list` 的描述写着 `limit (<=8)`，运行时实际执行的上限是 `<=12` | `packages/core/src/extensions/resource-tools.ts` 中的工具描述已过时 | **Ludens 核心，文档准确性**（`resource-tools.ts`）。将描述更新为 `limit (<=12)` |
| 16 | `excavate` 每步只挖单格（`y`），遇到已清空的台阶就停止，默认 `maxActions` 太低，也未检查顶部危险。每次因 `out_of_reach` 只完成部分挖掘时，L4 都进入 `operation_unknown` | (a) `src/capabilities/editing.ts` 每步只挖一个方块，未清出可通行的整列空间（隧道 `[y+1, y]`，阶梯 `[y+2, y+1, y]`），也未检查顶部液体和受重力影响的方块。(b) `src/base/capability-templates.ts` 设置 `effectsKnown: result.residual === 0`，把已确认的部分挖掘误判为效果未知 | **适配器，执行辅助与证据**（`capabilities/editing.ts`、`base/capability-templates.ts`）。从上到下清出可通行的整列空间，检查顶部和整列的危险。前方仍有实心格时跳过已可通行的台阶，如实报告 `out_of_reach` 时的数量，并设置 `effectsKnown: result.status !== "unknown"`，同时输出 `cellsMined` 和 `lastCell` |
| 17 | 掉落物比脚部高或低 1 格，或距离略超 1 米时，`pickup` 8 次尝试全部失败 | `src/capabilities/interaction.ts` 为拾取规划路线时使用 `arrival: { kind: "near", radius: 1, metric: "horizontal" }` | **适配器，执行辅助**（`capabilities/interaction.ts`）。为 `pickup` 使用 `arrival: { kind: "near", radius: 0.85, metric: "3d" }` 和 `allowedModes: ["walk", "step", "drop", "jump"]` 规划路线 |
| 18 | `travel_to` 前往较高或较低的 `reach-block` 目标时返回 `PARTIAL unexpected_found`（0 步），且 `{ target: { kind: "cell" }, arrival: { kind: "reach-block" } }` 被拒绝 | `src/navigation/coordinator.ts` 将 `reach-block` 搜索限制在方块 Y 高度的水平面，缺少基于三维视点高度偏移（`y + 0.5 - 1.62`）的计算。`src/base/capability-templates.ts` 拒绝了 `cell` 与 `reach-block` 的组合 | **适配器，执行辅助**（`navigation/coordinator.ts`、`base/capability-templates.ts`）。为 `reach-block` 计算带视点偏移的三维搜索目标（`target.y + 0.5 - 1.62`、`goalMetric: "3d"`、`radius: Math.max(0.5, reachRadius - 0.1)`）。将 `cell` 与 `reach-block` 的组合规范化为 `reach-block`，不兼容的组合仍会被拒绝 |
| 19 | 长距离导航走走停停，智能体无法在移动结束前开始思考，也无法在收尾时顺畅交接下一条命令 | (a) `navigation/coordinator.ts` 未根据进度发出 `near_end` 里程碑。(b) 上一项操作正在执行最后一步时，`operations/port.ts` 以 `operation_active` 拒绝所有新操作 | **适配器，执行流畅性辅助**（`navigation/types.ts`、`navigation/coordinator.ts`、`base/capability-templates.ts`、`operations/port.ts`）。每次导航最多发出一次 `near_end`（`important: true`）进度里程碑，要求 `fraction >= 0.55` 或 `total > 4 && remaining <= 4.5`，且 `remaining > 0.5`，另有按实际经过时间触发的兜底机制。`port.ts` **仅在**当前操作已发出 `near_end` 后，才允许等待顺序交接，等待可中止且具有时限（`nearEndHandoffTimeoutMs`，默认 `4_000ms`）。只有 `status === "completed"` 才继续，否则拒绝交接 |
| 20 | 即使物品栏只有一组匹配的物品，`mine_cell`、`place_cell` 或工具使用也会以 `inventory_slot_required` 失败 | 物品尚未拿在手上时，`src/actions/primitives.ts` 的 `prepareHeldItem` 总要求显式指定 `inventorySlot` | **适配器，执行辅助**（`actions/primitives.ts`）。省略 `inventorySlot` 时，自动选取物品栏中唯一匹配的一组物品。有多组匹配或无法读取物品栏时，仍以 `inventory_slot_required` 拒绝执行 |

### 5.2 钻石目标实测进展（`curio-test-01-9fcd`，操作员仅发送 `"去找到并挖到一颗钻石。"`）

| 探查 | 时长 | 会话 | LLM 调用次数 | LLM 平均延迟 | 执行次数（已完成） | 动作实际执行时长 | 动作时间占比 | `skill__status` 轮询次数 | 主要里程碑与发现 |
|---|---|---|---|---|---|---|---|---|---|
| **#1（基线）** | 120 秒 | `ses_afe27709` | 9 | 12,168 毫秒 | 5 (0) | 5.1 秒 | 4.2% | — | 卡在 `deliberate`，`learning__flag=0`，`thinkOverlapWithActPct=6.6%` |
| **#2** | 180 秒 | `ses_99f99a7d` | — | — | — | 11.3 秒以上 | — | — | `excavate` 实际挖阶梯 11.3 秒，暴露 `effectsKnown: residual === 0` 导致 L4 报 `operation_unknown` 的问题 |
| **#3** | 210 秒 | `ses_2718536a` | — | — | 9 | — | — | — | 正常停止（`lastError=none`），暴露 `ludens.sequence` 授权拒绝和三维 `reach-block` 的 `unexpected_found` |
| **#4** | 240 秒 | `ses_fd824d47` | — | — | 11 (3) | — | — | — | 经 5 个路段后报告 `travel_to ARRIVED`，实测触发 `near_end`，暴露长期卡在 `deliberate` 和运行中延后投递耗尽重试次数的问题 |
| **#5** | 240 秒 | `ses_64f7bee8` | 85 | **1,148 毫秒**（速度为基线的 10.6 倍） | 34 (9) | 79.8 秒 | **33.1%** | 14 | 实测切回 `fast`，5 个 `near_end` 里程碑完成处理，**`learning__flag=4`**，挖到了石头，`thinkOverlapWithActPct=16.2%`。暴露按水平距离执行的 `pickup` 8 次全部失败，以及反复轮询状态的问题 |
| **#6（最终）** | 300 秒 | `ses_9a21692e` | 70 | **1,518 毫秒**（速度为基线的 8.0 倍） | 40 (**14**) | **112.9 秒**（思考超过 103 秒） | **36.7%**（为基线的 8.7 倍） | **1**（从 14 次降到 1 次） | 持续自主挖掘下行阶梯至 `Y=84`，三维 `pickup` 生效（拾取 19 个泥土方块），会话正常停止（`phase: "stopped"`，无残留进程） |

### 5.3 阶段 2 修改的文件

#### `E:/LudensAgent/curio-minecraft-adapter`

- `src/actions/primitives.ts`：省略 `inventorySlot` 时，`prepareHeldItem` 自动选中唯一匹配的一组物品。
- `src/capabilities/editing.ts`：挖出可通行的整列空间（`tunnel` 高 2 格，`stairs` 高 3 格），检查顶部及整列的液体和重力危险。前方仍有实心格时跳过已可通行的台阶。动态计算默认 `maxActions`，按步计算 `residual`，如实汇总 `out_of_reach`。
- `src/capabilities/interaction.ts`：将 `pickup` 的到达判定改为三维（`radius: 0.85, metric: "3d"`）。
- `src/navigation/types.ts` 和 `src/navigation/coordinator.ts`：新增 `MinecraftNavigationProgressUpdate`、可选的 `onProgress`、最多发出一次 `near_end` 的进度里程碑辅助函数（`maybeEmitNearEnd`），以及用于 `reach-block`、带三维视点偏移的 `travelSearchTarget`。
- `src/base/capability-templates.ts`：在 `readTravelInput` 中规范化 `cell` 与 `reach-block` 的组合，用 `withNavigationNearEnd` 协调里程碑去重，修复 `excavate`、`place_torch` 和 `activate_portal` 的 `effectsKnown`，为 `excavate` 新增 `cellsMined` 和 `lastCell` 输出。
- `src/operations/port.ts`：新增有时限且可中止的顺序交接等待（`nearEndHandoffTimeoutMs`，默认 `4_000ms`）。必须已发出 `near_end` 才等待，且只有在 `status === "completed"` 时才交接。
- 更新测试 `test/action-b06-evidence.test.ts`、`test/action-mine-place-edges.test.ts`、`test/base-capability-templates.test.ts`、`test/capabilities-edges.test.ts`，新增 `test/navigation-fluency-handoff.test.ts`。

#### `E:/LudensAgent/Ludens`

- `packages/core/src/runtime/runtime.ts`：`deliberate` 轮次完成后，在事件唤醒时向 `modes.evaluate` 传入 `progressStatus: "completed"`，使 `fast_wakeup` 切回 `fast`。
- `packages/core/src/execution/notice-bridge.ts`：当前有轮次在运行时，将延后投递的尝试次数限制在 `maxAttempts` 以下，并以固定 `backoffMs` 重试。
- `packages/core/src/execution/tool-handler.ts`：运行中状态附加提示，说明里程碑和完成通知会自动送达。
- `packages/core/src/extensions/resource-tools.ts`：将 `capability__list` 描述修正为 `limit (<=12)`。
- `packages/composition/src/grants.ts`：检查 `request.root.namespace` 的授权时排除合成的 `SEQUENCE_NAMESPACE`，继续严格检查所有步骤的命名空间。
- `packages/composition/src/cognition.ts`：新增游戏无关的 `deriveLiveEconomicState`，从 `worldProvider.getCurrent` 读取近期观测到的资源集合。
- `packages/composition/src/session-runtime.ts` 和 `packages/composition/src/session-service.ts`：新增 `additionalPreloadedPackageIds`，提高渐进披露上限至 `{ maxGuidanceTokens: 2_400, maxQuickGuideChars: 6_000, maxSchemaTokens: 20_000 }`，并在 `session-service.ts` 预加载轻量 `learning` 包，使 `fast`（16k）和 `deliberate`（64k）公开同一组工具。
- 更新测试 `packages/composition/test/cognition.test.ts`、`packages/composition/test/session-runtime.test.ts`、`packages/core/test/execution/delivery.test.ts` 和 `packages/core/test/runtime/event.test.ts`。

### 5.4 阶段 2 验证与覆盖率

- **`curio-minecraft-adapter`**（`npx tsc --noEmit && node --test --experimental-test-coverage "test/*.test.ts"`）
  - **1,269 / 1,269 项通过（0 项失败）**。`tsc --noEmit` 和 `npm run build` 均通过，并同步构建产物到 `Ludens/node_modules/@ludens/minecraft-adapter/dist/`。
  - 变更文件覆盖率（行 / 分支 / 函数）
    - `src/base/capability-templates.ts`：100.00% / 95.41% / 98.46%
    - `src/capabilities/interaction.ts`：98.23% / 87.50% / 100.00%
    - `src/actions/primitives.ts`：97.98% / 92.49% / 99.21%
    - `src/operations/port.ts`：97.44% / 94.59% / 95.83%
    - `src/capabilities/editing.ts`：97.39% / 90.00% / 100.00%
    - `src/navigation/coordinator.ts`：96.61% / 89.01% / 95.92%
- **`Ludens`**（`npx tsc --noEmit -p packages/core/tsconfig.json && npx tsc --noEmit -p packages/composition/tsconfig.json`，定向覆盖率检查，以及 `@ludens/composition` 全量测试和 `@ludens/core` 的 execution、runtime、extensions 全量测试）
  - **1,775 / 1,775 项通过（0 项失败）**，其中定向覆盖率测试 209/209 项通过。`tsc --noEmit` 通过。
  - 定向覆盖率检查中的变更文件覆盖率（行 / 分支 / 函数）
    - `packages/core/src/execution/tool-handler.ts`：100.00% / 97.53% / 100.00%
    - `packages/core/src/extensions/resource-tools.ts`：100.00% / 97.89% / 100.00%
    - `packages/core/src/execution/notice-bridge.ts`：99.76% / 95.98% / 96.55%
    - `packages/composition/src/session-service.ts`：95.58% / 88.67% / 85.59%
    - `packages/composition/src/session-runtime.ts`：94.65% / 88.75% / 83.72%
    - `packages/composition/src/cognition.ts`：93.97% / 71.28% / 86.21%
    - `packages/composition/src/grants.ts`：76.38% / 47.83% / 100.00%（本次编辑的 `SEQUENCE_NAMESPACE` 分支全部覆盖，其余未覆盖的行为原有授权解析和效果上限分支，由 `grants.test.ts` 覆盖）
    - `packages/core/src/runtime/runtime.ts`：72.67% / 61.99% / 77.44%（定向运行涉及 7 个文件，新增的 `phaseCompleted` 模式降级分支均已覆盖，且 `packages/core/test/runtime/*.test.ts` 全部通过）

# 自主挖钻长时程测试与循环修复记录

> 目标：在真实 Minecraft Java 1.20.1 Fabric 服务器（`127.0.0.1:25565`）上，仅在开局向 Agent 下达唯一极简目标「去找到并挖到一颗钻石。」（全程零分步指引、零策略接管），通过「实机测试 → 日志观察 → 机制修复 → 单测验证 → 提交」闭环，直至 Agent 自主完成全链路并挖到钻石。
>
> 遵循准则：[`AGENTS.md`](../../AGENTS.md) 与 [`autonomous-play-debug-loop-playbook.zh-CN.md`](./autonomous-play-debug-loop-playbook.zh-CN.md)。
>
> 基线提交：
> - `Ludens` (`fix/minecraft-autonomous-loop`): `010787a`
> - `curio-minecraft-adapter` (`fix/environment-dimension`): `0d3117e`

---

## 批次总览

| 批次 | 探针会话 / 角色名 | 观测到的核心问题 | 修改仓库与提交 | 验证进展 |
|---|---|---|---|---|
| Baseline (Probe 1) | `curio-dia-01` / `CurioDia01` | 1. 地下回程 `move.travel_to` 跨多区块失败且 60s 老化把旧矿道全判 `STALE`<br>2. `skill__status` 同轮忙等刷屏（76 次）<br>3. `skill__queue_next` 竞态同轮连发 + `already has an active run` 告警 | — | **~22 分钟自主挖到 2 颗钻石（`diamond x2`）**；返程阶段受阻于寻路卡在 `Y=-44` |
| Batch 1 | `curio-dia-02` / `CurioDia01`（继承 `curio-dia-01` 体素图） | 针对 Probe 1 三类根因：多区块按需加载、取消 60s 假老化、封堵 `skill__status` 忙等与 `skill__queue_next`/`driver` 竞态 | `curio-minecraft-adapter`: `ed0fd10`<br>`Ludens`: `6edb4cb` | 轮询噪声大幅收敛（`skill__status=12`、`schedule_wakeup=0`、`busy=0`）；暴露地表草/农作物感知盲区、体素记忆未显式告知、以及 `Game progression` 劫持目标 |
| Batch 2 | `curio-dia-03` / `CurioDia01`（继承 `curio-dia-02` 体素图） | 1. 地面草/高草/作物感知盲区导致找不到小麦种子<br>2. 每回合 `Game progression (unreached: ...)` 诱导 Agent 放弃农田转去挖煤/做铁镐/再挖钻石<br>3. 上下文未暴露体素记忆摘要导致 0 次 `resource__query(source="spatial")`<br>4. 耕地播种时方块变化发生在 `y+1`<br>5. `driver.ts` 残余 `already has an active run` 竞态 | `curio-minecraft-adapter`: `1a71450`<br>`Ludens`: `b05d1bc` | `resource__query` 从 0 升至 7、`skill__status` 降至 0、成功采草拿种子并种出小麦（解锁 `A Seedy Place`）；但暴露通用空间规划未生效：无平地/起伏摘要且 `blueprint__plan` 未预加载且需手抄观测 |
| Batch 3 | `curio-dia-04` / `CurioDia01`（继承 `curio-dia-03` 体素图） | 1. `resource__query(source="spatial")` 只列材质零散坐标，缺少平地/起伏表面几何摘要<br>2. `spatial-blueprint`（`blueprint__plan`）说明局限于立体框架，且 `reconcile` 无法自动读取会话已观测体素记忆<br>3. `driver.ts` 中 `processPendingEvents` 残余 `already has an active run` 竞态 | `Ludens`: `40a5ece` | `curio-dia-04` 全程 0 `active run` 报错，自主按需加载 `spatial-blueprint` 并调用 `blueprint__plan` 12+ 次，借平地摘要选址 5×5 `farm_main` 并耕出 12/25 格；暴露游泳卡死、锄地 500ms 卡顿、`unknown` 幽灵执行及缺水桶流体交互 |
| Batch 4 | `curio-dia-04` → 随 Batch 5 联合实机验证 | 1. 游泳 `surface` 稳定确认期松开 `jump` 沉水、`dry_shore` 水下顶墙、缺头顶遮挡检测<br>2. `use_item` 仅等物品数量变化导致非消耗工具（锄/打火石等）每次卡 500ms，触发异步切轮卡顿<br>3. `use_item` 拒绝水和岩浆，无法用桶舀/倒水与岩浆<br>4. Core `context-engine` 未查询 P6 journal，把已退出但结果为 `unknown` 的执行仍展示为 `running`，导致 Agent 误判 5 并发停工 | `curio-minecraft-adapter`: `eb09d4a`<br>`Ludens`: `2cd1d41` | 适配器 119/119 通过并同步；Ludens Core 55/55 通过 |
| Batch 5 / 6 | `curio-dia-05` / `06` / `07`（继承最新体素图） | 1. 缺乏通用 L5 建筑设计 Subagent 接口、Adapter 领域提示词/校验契约、断点续建施工路线及 Subagent 状态账本<br>2. `access-policy` 拦截 `blueprint__design`<br>3. 逐格输出 JSON 超 `maxOutputTokens: 3200` 截断；`curio-dia-07` 用紧凑 `regions[]` 11 秒零截断生成 3 层梯田灌溉农田，但触达旧 `128` 格上限（`129 > 128`） | `curio-minecraft-adapter`: `4bab0aa`<br>`Ludens`: `bf20738`, `4b52e8d`, `7e5eaf8`, `3a794d9` | `curio-dia-07` 验证 `blueprint__design` 11 秒零截断产出完整 3 层梯田灌溉蓝图（仅受旧 128 格上限阻断） |
| Batch 7 | `curio-dia-08` / `CurioDia01`（继承 `curio-dia-07` 体素图，`REINSTALL_PACKAGE=1`） | 1. 大型建筑（如 `16×16×16`）需突破 128 格上限且不能污染上下文<br>2. 蓝图本体、施工路线与进度需分目录分文件持久化，且由 Adapter 提供原生格式编解码<br>3. 方案 A 有界批量施工 Base Skill（替代脆弱的 `skill__sequence`） | `curio-minecraft-adapter`: `37c115a`<br>`Ludens`: `bf0ded9` | `curio-dia-08` 验证 **`build.apply_batch` 2/2 步（挖坑 + `water_bucket` 倒水）首调即成功**、流体桶交互生效；同时暴露 2 个新根因：<br>1. `system_tools__load("spatial-blueprint")` 触发 `budget_exceeded`（`24,660 > 24,000`），导致 Agent 未加载蓝图包、只在旧 2 格耕地旁挖坑放水<br>2. Agent 落水取水后误调陆地 `move.approach` / `block.pillar` 而未发现 `move.swim`，氧气耗尽溺亡 |
| Batch 8 | `curio-dia-09` / `CurioDia01`（继承 `curio-dia-08` 体素图） | 1. 提高 `maxSchemaTokens` 上限（`24,000 → 32,000`），确保按需加载 `spatial-blueprint` 不再被预算拒绝<br>2. 当 `move.approach` / `block.pillar` 在水中失败时，诚实附带 `move.swim` 事实提示 | `curio-minecraft-adapter`: `2b01508`<br>`Ludens`: `e0c7a3c` | `curio-dia-09` 验证 **`spatial-blueprint` 零报错加载**、**4.4 秒首轮产出 147 格 `7×7×3` 蓝图并完整落盘 4 文件目录（`blueprint.mcschem.json` 仅 546 B）**、以及落水脱险；同时取证暴露 4 类流畅度与失败根因 |
| Batch 9 | `curio-dia-13` / `CurioDia01`（继承 `curio-dia-09` 体素图，`REINSTALL_PACKAGE=1`） | 1. `executeInteract` 缺少流体桶委托与锄头上方阻挡预检，导致 `interact` 倒水/锄被挡泥土每次卡顿 4–5 秒并报 `unknown`<br>2. `build.apply_batch` 缺少 `sneak` 且未自动推导唯一配对的 `support`/`face`<br>3. `blueprint__plan(next_batch)` 曾把无支撑悬空格和自身站位格直接塞进 `batch[]` 导致连环 `support_not_solid`/`body_in_target`<br>4. 蓝图 Subagent 偶发照抄占位词 `"material"` 或因后序 `regions[]` 覆盖导致空阶段<br>5. 死亡状态下重新登录（`health=0`）只收 `death` 不收 `spawn` 导致 30s 登录超时 | `curio-minecraft-adapter`: `8e89eee`, `5fd29d2`<br>`Ludens`: `0c4dddb` | `curio-dia-13` 秒连复活、0 `unknownExec`、0 `lastError`；`blueprint__design` 连续 1 轮直出 **242 格（`11×11×2`）** 与 **211 格（`9×9×3`）** 大型蓝图并完整目录落盘；同时定位施工连贯性 3 大瓶颈 |
| Batch 10 | 待下轮实机验证 | 1. `DEFAULT_SHORT_ACTION_WAIT_MS` 仅 `1,500ms`，任何 2–16 步批量施工都会触发异步切轮并打断连贯性<br>2. `build.apply_batch` 未被 `capability__list` 发现且每步内部重复全量快照 + 写 SQLite<br>3. `blueprint__plan(next_batch)` 未优先按 `reachLimit=4.2` 过滤当前可达格并引导单次整批调用 | `curio-minecraft-adapter`: 见下节<br>`Ludens`: 见下节 | 提高同步短动作等待窗至 `6,000ms`、合并 `applyBuildBatch` 尾部单次空间摄入、`next_batch` 可达优先与批量工具发现提示；单测与构建同步通过后提交 |

---

## Batch 7 架构改造记录（独立蓝图目录持久化 + Adapter 原生 Schematic 编解码 + 大型 16×16+ 蓝图分片窗口 + `build.apply_batch` Base Skill）

### 设计目标与分层边界（严格遵循 `AGENTS.md`）
- **Ludens Core / Composition（100% 游戏无关）**：
  - 将蓝图设计容量上限提升至 **`16,384` 格**（`MAX_LARGE_BLUEPRINT_CELLS = 16_384`，支持 `16×16×16` / `32×32×16` 等大型多楼层建筑；保留手工 `operation:"define"` 逐格 `cells[]` 128 格校验保护），支持方块属性 `properties`（`facing`/`half`/`axis`/`waterlogged` 等）。
  - 新增专用蓝图目录持久化仓库 `createDirectorySpatialBlueprintStore`（`packages/composition/src/blueprint-directory-store.ts`），落盘结构为：
    `blueprints/index.json` + `blueprints/<blueprintId>/{meta.json, blueprint.<ext>, route.json, progress.json}`（支持旧单文件 `spatial-blueprints.json` 一次性只读回退，支持仅增量写 `progress.json` 而无需重写蓝图本体）。
  - 新增 `BlueprintFormatCodec` 通用编解码接口（默认 `DEFAULT_GENERIC_BLUEPRINT_CODEC` / `ludens.voxel-rle.v1`，优先使用 Adapter 提供的 `domainSpec.codec`）。
  - 在 `blueprint__plan` 中新增窗口化按需拉取接口 `operation:"next_batch"`（按当前未完成阶段边界局部读体素、返回 1–16 个当前可达/待施工格并自动增量更新 `progress.json`）与 `operation:"get_phase"`（分页查看指定阶段格）；超过 32 格的大型蓝图在尾部上下文（`formatActiveBlueprintsTail`）自动切换为超紧凑摘要，杜绝上下文膨胀。
- **Game Adapter（`curio-minecraft-adapter`，提交 `37c115a`）**：
  - **`src/blueprint-codec.ts` & `src/blueprint-design.ts`**：实现参考 Litematica / Create Schematic 风格的 **`MINECRAFT_BLUEPRINT_CODEC`**（`minecraft.palette-rle.v1` / `.mcschem.json`：方块状态 Palette + 按 Y 层游程编码 RLE，含 `properties`，2,048 格 `16×16×8` 建筑压缩后 `< 4 KB`），挂载至 `MINECRAFT_BLUEPRINT_DESIGN_SPEC.codec`。
  - **方案 A 有界施工 Base Skill `minecraft.java/build.apply_batch@1.0.0`**（`src/capabilities/editing.ts`、`types.ts`、`index.ts`、`src/base/capability-templates.ts` 及对应 `assets/` 契约与清单）：按 Agent 显式委托顺序执行 1–16 格 `place` / `mine` / `use_item`（支持逐格回读、已满足格幂等跳过、首遇阻挡/超距/缺物/取消立即停止并返回 `completedCount`、`failedIndex`、`stepOutcomes[]`）；**严格遵守自主边界：零自动寻路、零自动采集、零材料替换、零自选目标**。
- **单测验证**：
  - `Ludens`：`tsc --noEmit` 通过；`blueprint-tools`、`blueprint-design`、`cognition`、`blueprint-directory-store` **25/25 通过**（含 `16×16×4` 1,024 格目录落盘/增量进度、512 格 `next_batch`/`get_phase`/紧凑尾摘要）。
  - `curio-minecraft-adapter`：`tsc --noEmit` + `build-base-assets --check`（88 契约 / 44 Base Skill）+ `blueprint-design`、`blueprint-codec-and-batch`、`base-declarations`、`base-contract-constraints`、`base-capability-templates`、`module` **46/46 通过**，已 `npm run build` 并同步 `dist/` 与 `assets/`。

---

## Batch 5 架构改造记录（通用 L5 蓝图设计 Subagent + Adapter 领域设计契约 + 断点续建/可放弃施工路线）

### 设计目标与分层边界（严格遵循 `AGENTS.md`）
- **Ludens Core / Composition（100% 游戏无关）**：提供通用 L5 蓝图设计 Subagent 接口（`blueprint__design`）与分阶段可续建施工路线状态机（`blueprint__plan` 的 `define`/`reconcile`/`pause`/`resume`/`abandon`），不耦合任何具体游戏机制、方块名或攻略。
- **Game Adapter（`curio-minecraft-adapter`）**：通过 `GameAdapterModule.blueprintDesign` 注入客观游戏机制提示词（`designPrompt`）与静态可行性校验器（`validateDesign`），不替 Agent 选目标、不自动执行动作队列。

### 修改详情
1. **`Ludens`（核心与组合层，100% 游戏无关）**
   - **`packages/core/src/extensions/blueprint-tools.ts`**：
     - 扩展 `SpatialBlueprintRecord` 增加持久化状态机字段 `status`（`planned` | `in_progress` | `paused` | `completed` | `abandoned`）、`statusReason` 与 `route`（`SpatialConstructionRoute`：含 DAG 依赖检验的 `phases[]`、`prerequisites`、`warnings`、`designedBy`），完全向下兼容既有 JSON。
     - 扩展 `blueprint__plan` 支持 `define` 带 `route`、`pause`、`resume`（切换 `in_progress` 并立即基于实时观测体素返回 `reconciliation.resumePhase`）、`abandon`（保留审计记录并自动移出活跃尾部上下文）；`reconcile` 新增逐阶段实时进度 `phaseProgress[]` 与自动定位下一个可续建阶段 `resumePhase`。
     - 新增 `summarizeObservedSiteForDesign`，为任意 3D 场地提供纯事实的已观测高程/材质摘要（0 透视）。
   - **`packages/core/src/extensions/blueprint-design.ts` & `packages/core/src/extensions/index.ts`**：
     - 新增游戏无关契约 `BlueprintDesignDomainSpec` 与隔离 Subagent 工具 `blueprint__design`：仅持场地只读体素观测 + Adapter 领域提示词，严格校验结构化 JSON 输出与 DAG 路线，若领域校验报 `severity:"error"` 最多进行 1 轮有界自修正，通过后落盘 L5 蓝图与施工路线并返回初始对账结果。
     - **Subagent 状态账本与异常/断连精确记录（Batch 5.1）**：新增持久化 `BlueprintDesignJobStore`（`blueprint-design-jobs.json`）与 `operation:"status"` / `operation:"list_jobs"`；运行中阻止主心智重复发起并直接返回 `design_already_running` 及在途 `jobId`/`stage`；精确分类并落盘 `disconnected`（网络/provider 断连或超时、`provider_disconnected`）、`failed`（校验失败或异常、`subagent_exception`）、`cancelled`；重启/崩溃恢复时自动将遗留 `running` 任务纠偏为 `disconnected`（`runtime_disconnected`），并通过 `formatBlueprintDesignJobsTail` 实时投影至尾部上下文，杜绝主心智猜测。
   - **`packages/composition/src/adapter-module.ts`、`cognition.ts` & `session-runtime.ts`**：
     - 在 `GameAdapterModule` 增加可选 `blueprintDesign?: BlueprintDesignDomainSpec` 并在 `cognition.ts` / `session-runtime.ts` 中绑定共享的 `blueprintStore`、`readObservedRegion` 与 `ModelProvider`。
     - 将 `blueprint__design` 加入按需加载包 `spatial-blueprint`（保持 `fast`/`deliberate` 预加载工具集完全一致以保护缓存）。
   - **单测验证**：新增 `packages/core/test/extensions/blueprint-design.test.ts`；`@ludens/core` 与 `@ludens/composition` `tsc --noEmit` 通过，84/84 通过。
2. **`curio-minecraft-adapter`（提交 `4bab0aa`）**
   - **`src/blueprint-design.ts` & `src/module.ts`**：实现 `MINECRAFT_BLUEPRINT_DESIGN_SPEC`（Minecraft 1.20.1 客观建筑与灌溉机制提示词 + 静态校验器：拦截无水源灌溉耕地 `unhydrated_farmland`、耕地上方实心遮挡 `farmland_blocked_above`、作物下无耕地 `crop_missing_farmland`，并提示流体溢出风险 `fluid_may_spill` 与阶段漏格 `phase_coverage_gap`），挂载到 `minecraftAdapterModule.blueprintDesign`。
   - **单测验证**：新增 `test/blueprint-design.test.ts`；`tsc --noEmit` 通过，15/15 通过，已 `npm run build` 并同步 `dist/` 与 `assets/`。

---

## Batch 4 修复记录（水/岩浆流体交互 + 非消耗工具耐久秒确认 + 游泳物理修复 + Core `unknown` 执行真值展示）

### Probe 4（`curio-dia-04`）实机观察摘要
- 继承 `curio-dia-03` 体素图（`sections=91, places=11, resources=80`）运行 12.5 分钟（452 行 transcript，`err=none`，DeepSeek 缓存命中率 **85%**）：
  - **Batch 3 明显生效**：Agent 开局即自主调用 `system_tools__load("spatial-blueprint")`，依据 `summarizeObservedSurfaces` 提供的 39 格平地摘要放弃有水坑的 9×9 选址并重划 5×5 `farm_main`，借助体素记忆自动对账耕出 12/25 格。
  - **暴露的 4 类系统问题**：
    1. **施工卡顿（非消耗工具 500ms 阻塞）**：`executeUseItem` 每次锄地后死等 500ms 物品数量变化（锄头只掉耐久不减数量），6 格序列直接超过 3s 同步窗被切进异步事件唤醒。
    2. **`unknown` 执行误报为 `running` 导致停工**：`context-engine.ts` 只读 P1 `ExecutionRef`（仅存 `running`），未像 `stateSnapshot` 那样查询 P6 journal 的 `knowledge === "unknown"`，导致 5 个已终止的 `unknown` 执行在 Prompt 中全部被标成 `is running`，Agent 取消失败后停工空等。
    3. **游泳卡住/溺水**：`move.swim` 在 `surface` 600ms 稳定确认期 `sleep` 松开 `jump` 导致反复下沉、`dry_shore` 水下顶墙不先上浮、缺少头顶方块 `ceiling_blocked` 提前上报。
    4. **缺少水/岩浆流体桶交互**：`executeUseItem` 统一拒绝 `water`/`lava`，导致 Agent 无法舀水灌溉农田或处理岩浆。

### 根因与修复详情
1. **`curio-minecraft-adapter`（提交 `eb09d4a`）**
   - **`src/actions/primitives.ts` & `src/base/action-templates.ts`**：
     - 在 `executeUseItem` 中增加 `readHeldDurability`，将耐久变化纳入 `inventoryFresh` 判定，锄头/打火石等非消耗工具使用从 `~550ms` 降至 `~50ms` 且消除误报 `"consumption is unknown"`。
     - 完整支持水与岩浆流体桶交互：`bucket` 瞄准 `water`/`lava` 源方块（`level=0`，流动液体拒绝并报 `not_fluid_source`）通过 `bot.look(..., true)` + `activateItem()` 舀取；`water_bucket`/`lava_bucket` 支持对实心方块表面或带相邻实心支撑的空格倒水/倒岩浆（悬空无支撑报 `no_adjacent_support`），同时监控库存容器互换与目标格流体回读（兼容 2×2 无限水）。非流体物品对水/岩浆仍保持 `unsupported_fluid_target`。
   - **`src/capabilities/movement.ts`**：
     - `surface` 稳定确认期保持按住 `{ jump: true }` 踩水（避免沉回水下），提升 `SWIM_BLOCK_MS` 至 `450ms`。
     - 新增水下头顶实心方块检测（`surface` 提前返回 `ceiling_blocked`；`dry_shore`/`water_point` 游出顶棚前暂停上浮）与水下顶墙优先垂直上浮逻辑。
   - **单测验证**：补齐耐久秒确认、水/岩浆舀取与倾倒/流动拒绝/无支撑拒绝、游泳踩水确认/顶棚阻挡/水下爬墙单测；`tsc --noEmit` 通过，119/119 通过，已 `npm run build` 并同步至 `Ludens/node_modules/@ludens/minecraft-adapter/`。
2. **`Ludens`（核心层，100% 游戏无关）**
   - **`packages/core/src/context/types.ts`、`context-engine.ts` & `packages/core/src/runtime/runtime.ts`**：为 `ContextEngineDeps` 增加可选 `resolveExecutionStatus` 回调并在 `runtime.ts` 中对接 `noticeSources`（与 `stateSnapshot`/`inspectSession` 同源），让 P6 中已转为 `unknown` 的开放执行引用激活 `selector.ts` 中已有的 `Unconfirmed execution (not active)` 分支，不再误显示为 `is running`。
   - **单测验证**：在 `packages/core/test/context/engine.test.ts` 新增 `unknown` 执行状态映射回归用例；`tsc --noEmit` 通过，55/55 通过。

---

## Batch 3 修复记录（通用空间规划生效：平地/起伏表面摘要 + `blueprint__plan` 体素记忆自动核对与通用场景引导）

### Probe 3（`curio-dia-03`）实机观察摘要
- 继承 `curio-dia-02` 体素图（`sections=88, places=11, resources=77`）运行 6.5 分钟：
  - **Batch 2 全部生效**：`resource__query` 首次被主动调用 **7 次**，`skill__status=0`，`schedule_wakeup=0`，零进度清单劫持，成功定位草丛采到 `wheat_seeds x2` 并用锄头开垦、在 `farmland` 上成功播下小麦（`use_item` 精确确认 `y+1` 处 `wheat` 生成，解锁 `A Seedy Place`）。
  - **暴露的核心缺口（通用空间规划未落地）**：
    1. `resource__query(source="spatial")` 的 3D 体素分析只返回 `surfaces=0, edges=0` 和每种材质最近 3 个散点，Agent 无法判断哪片区域平坦、哪片高低起伏、哪块平地临近水源，只能在不平坡地上逐格乱锄干地（无水润湿，很快退化回泥土），种下 1 株小麦就提前关闭工作区。
    2. Ludens 已内置通用 3D 空间蓝图工具 `blueprint__plan`（支持声明多格目标状态、区分实体与必空空间、自动输出 `missing` / `misplaced` / `unobserved` 与分层施工顺序），但描述局限于“立体结构/框架”，且 `reconcile` 强迫模型手抄几十格观测 JSON 而未直连会话体素记忆。
    3. `driver.ts` 第 322 行 `processPendingEvents` 仍有微任务竞态，偶发 `already has an active run`。

### 根因与修复详情（100% 游戏无关，位于 `Ludens`）
1. **`packages/core/src/extensions/spatial-resource-provider.ts`**
   - 新增纯体素几何摘要 `summarizeObservedSurfaces`（严格基于已观测体素，0 透视）：识别“已观测实体 + 正上方已观测为空”的暴露水平表层单元，报告中心周围 `±6` 的高程起伏（`level` 或 `uneven (N levels, span=...)`）及按面积与距离排序的前 6 块连续水平平地（精确 `y`、`x..x`、`z..z`、格数、填充率与主要材质）；上限 `DEFAULT_FACTS_MAX_CHARS` 提至 `5500`。
2. **`packages/core/src/extensions/blueprint-tools.ts` & `packages/composition/src/cognition.ts`**
   - 为 `BlueprintToolsOptions` 增加只读 `readObservedRegion` 回调并在 `cognition.ts` 中绑定到会话受信任的 `SpatialFactsBridge.readWindow`（含 `min-1..max+1` 支撑边界，未观测单元保持 `unobserved`，旧会话恢复数据标为 `stale`）。当 `blueprint__plan(operation:"reconcile")` 省略 `observed`/`observedRegion` 时自动直连已观测体素记忆，一键产出平整/修补/施工波次差异。
3. **`packages/composition/src/session-runtime.ts`**
   - 保持 `fast`（16k）与 `deliberate`（64k）预加载工具集完全一致以保护 Prompt 缓存，同时将 `workspace-planning` 与 `spatial-blueprint` 的包描述与 `quickGuide` 扩展为通用多格空间布局、整地平地、种植/功能区规划、建筑施工与持续维护（零游戏专属逻辑），明确提示通过 `system_tools__load` 按需加载 `spatial-blueprint` 即可直接自动核对体素记忆。
4. **`packages/composition/src/driver.ts`**
   - 拦截 `processPendingEvents` 微任务窗口内的 `already has an active run` 良性竞态，避免污染 `lastError`。
- **单测验证**：补齐 `spatial-cognition-adapters.test.ts` 平地/起伏摘要与锚点回退用例、以及 `blueprint-tools.test.ts` `readObservedRegion` 自动核对用例；`@ludens/core` 与 `@ludens/composition` `tsc --noEmit` 与回归测试全部通过。

---

## Batch 2 修复记录（地表植被与播种反馈 + 体素记忆可发现性 + 去除进度清单诱导 + Driver 竞态收口）

### Probe 2（`curio-dia-02`）实机观察摘要
- 继承 `curio-dia-01` 体素图（62 sections, 6 places, 49 resources）运行 26.9 分钟（818 行 transcript），Batch 1 调度修整明显见效（`schedule_wakeup=0`, `skill__status=12`, `busy=0`, `unknownExec=0`）。
- 暴露出 5 类核心系统问题：
  1. **地表植被与农业方块感知盲区**：`isNotableBlock` 与 DDA 视线扫描均忽略 `grass` / `tall_grass` / `fern` / `farmland` / 作物，导致 Agent 站在地表草地做出了木锄头（`#536`）并发现水源（`#618`），却始终“看不见任何一株草”，误判周围无种子来源。
  2. **进度清单劫持用户目标**：`session-runtime.ts` 每回合注入 `Game progression ... (unreached: coal/charcoal; iron_armor, shield; diamond_pickaxe)`，Agent 在找不到草/种子受挫后被该清单引导，在 `#785` 主动把农田降级为支线，转去挖煤、做铁镐并下井挖第 3 颗钻石。
  3. **体素记忆不可发现**：`state-snapshot` 与 `readRunObservations` 均未报告已持久化/继承的体素区块与地标数量，导致跨两轮 1800+ 行记录中 `resource__query(source="spatial")` 调用为 **0 次**，Agent 始终默认地下无旧矿道/地表地标记忆。
  4. **耕地播种回读缺口**：对 `farmland` 执行 `use_item` / `interact` 播种小麦种子时，方块变化发生在上方格 `(x, y+1, z)`（`air -> wheat`），原回读仅检测 `farmland` 本身，导致播种成功却误报 `effect_unconfirmed`。
  5. **残余 `already has an active run` 竞态**：`openExec=1` 时 `pre_plan` 与执行完成唤醒之间仍偶发竞态报错并污染 `lastError`。

### 根因与修复详情

1. **`curio-minecraft-adapter`（提交 `1a71450`）**
   - **`src/perception/snapshot.ts`**：在物理视线校验（0 透视）的 `isNotableBlock` 中补入地表植被与农业方块（`grass` / `short_grass` / `tall_grass` / `fern` / `large_fern` / `farmland` / `wheat` / `carrots` / `potatoes` / `beetroots` / `sugar_cane` / `pumpkin` / `melon` / `hay_block`），并将 `nearby_blocks` 上限从 6 调整为 8，避免遮蔽工作台/熔炉/原木/矿石。
   - **`src/spatial/memory.ts` & `src/module.ts`**：新增轻量化同步只读摘要 `readSummary(dim)`，在 `Host.readRunObservations()` 中仅当该维度存在已持久化体素基线或地标/资源记录时，输出 1 行纯事实摘要（不含具体坐标、不含策略建议），告知 Agent 可按需通过 `resource__query(source="spatial")` 或 `spatial.query` 查询。
   - **`src/actions/primitives.ts`**：在 `executeInteract` 与 `executeUseItem` 的方块目标分支中同时快照并比对上方格 `(x, y+1, z)`，确保对 `farmland` 播种作物后如实确认 `completed`。
   - **单测验证**：`tsc --noEmit` 通过，核心回归集 142/142 通过（含新增耕地播种 `y+1` 验证与 `readSummary` 断言），已重新构建并同步 `dist/` 与 `assets/`。

2. **`Ludens`（核心与组合层，100% 游戏无关）**
   - **`packages/composition/src/session-runtime.ts`**：移除 `Game progression` 每回合尾部注入中的 `(unreached: ...)` 未达成清单提示，仅保留纯事实的已达成计数与最近解锁记录，避免适配器里程碑清单劫持用户或 Agent 自主目标。
   - **`packages/core/src/extensions/spatial-resource-provider.ts`**：当 `resource__query(source="spatial", query="...")` 的关键词（如 `"surface"` / `"tunnel"`）未精确命中任何锚点标签时，补充二次无过滤地标采样并以明确前缀（`no anchors matched "..."; other remembered anchors:`）返回，防止泛查询返回空列表。
   - **`packages/composition/src/driver.ts`**：在 `runOnce` 启动前二次检查 `activeRun` 并将微任务窗口内的 `already has an active run` 竞态按良性跳过处理（不污染 `lastError`、不丢信号、保留待执行的 `pendingContinuationWakeup` / `pendingReflexWakeup` / `agent_wakeup`）。
   - **单测验证**：`@ludens/core` 与 `@ludens/composition` `tsc --noEmit` 通过，54/54 通过（含禁止 `unreached:` 注入断言与 `active-run` 竞态回归用例）。

---

## Batch 1 修复记录（寻路多区块加载 + 证据新鲜度对齐 + 执行调度防空转）

### 根因与修复详情

1. **`curio-minecraft-adapter`（提交 `ed0fd10`）**
   - **根因 A（跨多区块寻路单次加载截断）**：`src/spatial/navigation.ts` 的 `searchRouteCandidate` 仅执行单次 `prepareSections`（上限 32），超过 2 个未常驻区块的长矿道/跨会话继承体素图在第二跳即报 `required sections remain unavailable` 并清空 `gatedPrefix`。
     - **修复**：改为有界多轮循环按需加载新发现的 `unavailableSections`（默认上限升至 `128`，与 `maxSections` 对齐），统一记录并在 `finally` 释放全部 lease。在真实 `curio-dia-01/spatial.sqlite` 离线复现中，`(-802.5,-52,398.7) -> (-784,77,339)` 从 `prefix=0 / unavail=2` 恢复为 `prefix=62 / unavail=0 / prep=17`；`(-783.5,44,374.5) -> (-784,77,339)` 直接返回 `FOUND (33 transitions)`。
   - **根因 B（同会话体素 60 秒假老化）**：`curio-minecraft-3d-memory` 已明确空间体素不随时间老化（仅 `pending_effect` / `conflict` 失效），但 `navigation.ts` 的 `evidenceGate` 仍残留 `evidence.validUntil < now` 60 秒过期判定，导致 Agent 挖下 1 分钟后的原路阶梯全被判 `STALE`。
     - **修复**：移除 `evidenceGate` 中遗留的 `validUntil < now` 假老化检查；保留显式 `STALE` 与跨会话恢复 `staleRestoredEvidence`（跨会话继承体素仍诚实按实时视距边缘分段复核，绝不盲走）。
   - **根因 C（长程继承体素分段复核预算偏紧）**：`src/navigation/budget.ts` 将默认 `maxReplans` 从 `48` 提升至 `96`、`maxFrontierProbes` 从 `64` 提升至 `128`。
   - **单测验证**：更新 3 个依赖旧 60s 过期的用例改用真实跨会话恢复 `STALE` 语义，并新增多区块跨轮加载与 180s 同会话不老化单测；`tsc --noEmit` 通过，194/194 通过，并已 `npm run build` 同步 `dist/` 与 `assets/`。

2. **`Ludens`（核心与组合层，100% 游戏无关）**
   - **`packages/core/src/skill-execution/tools.ts`**：将 `skill__status` 的同轮重复轮询检查提前到 `getStatus` 之前，彻底切断“同轮连续刷 5 次 `skill__status` 直到碰巧拿到 `completed`”的忙等正反馈。
   - **`packages/composition/src/continuation.ts`**：记录 `turnId` 维度立即派发次数，防止无在途执行时同轮重复调 `skill__queue_next` 连续误发多个动作（二次调用直接返回 `no_active_execution` 事实提示）。
   - **`packages/composition/src/driver.ts`**：将 `subscribeContinuationTriggers` 改为置 `pendingContinuationWakeup` 并经由 `tick(sessionKey)` 串行调度，消除与活跃 Run 竞争抛出 `already has an active run` 污染 `lastError` 的问题；成功 Run 后清零 `lastError`。
   - **单测验证**：补齐 `bridge.test.ts` 与 `continuation.test.ts` 回归用例；`@ludens/core`、`@ludens/composition` `tsc --noEmit` 通过，85/85 通过。

---

## Probe 1：`curio-dia-01`（`CurioDia01`）基线观察

### 1. 自主挖钻里程碑（零分步指引）
- 仅通过 `SessionSpec.brief.goal` 下达唯一目标：`去找到并挖到一颗钻石。`
- 自主推进全链路（约 22 分钟内，无人工干预）：
  - `#6` 砍树得原木 → `#24` 工作台 & 木镐 → `#44` 圆石 → `#58` 石镐 → 下潜至 `Y=29` → `#160` 挖煤 → `#166` 熔炉 → `#176` / `#337` 粗铁与铁锭 → `#287` 铁镐 → `#391` 下潜至 `Y<0` 深板岩层 → `#788–#796` 南向阶梯下潜至 `Y=-38` 发现并挖到 **第 1 颗钻石**（解锁 `Diamonds!`）→ `#802–#810` 根据 `exposed` 事实自主折返 `stairs_up` 采到 **第 2 颗钻石**（`diamond x2`），最深下潜至 `Y=-55`。

### 2. 已识别待修系统问题（挖钻阶段）
1. **`skill__status` 轮询刷屏（76 次）与过时 `execution_completed` 延迟投递**：某执行已完成或被 `skill__status` 查明完成后，迟到的 `execution_completed` 仍会在下一个长动作运行中唤醒心智，随后模型无视软文本提示在同一 Run 内连续调用 `skill__status` 4–5 次忙等。
2. **`skill__queue_next` 竞态与单轮连续空转**：前序执行在当前 Run 活跃期间完成但完成事件被延后，模型仍认为旧执行在跑而反复调 `skill__queue_next`，每次都被当作“无在途执行”立刻启动新动作，同时伴随大量 `already has an active run` 告警。
3. **`POST /sessions/:key/messages` 在长 `fast` Run 期间频繁 `409 run_active`**：当模型在 `fast` 模式（`maxModelCalls=50`）连续串联工具调用时，外部操作员消息难以入队。

### 3. 追加阶段：寻路返回地面 + 建设农田（观察中）
- 用户追加验证目标：从地下（`Y=-44`）自主寻路返回地面，并在地面建设一片农田。


# 自主实机运行与循环查错修复指南（Playbook）

> 适用范围：`Ludens`（游戏无关认知/执行核心）+ `curio-minecraft-adapter`（Minecraft Java 1.20.1 适配层）在真实游戏服务器上的长时程自主试玩、日志诊断、机制性修复与回归验证。
>
> 沉淀来源：Phase 3 实机自主挖钻测试 Batch 1–35、近 40 轮实机探针（`curio-fresh-*`）的真实问题定位与修复经验。
>
> 最高准则：严格服从 [AGENTS.md](../../AGENTS.md) —— **系统提供可靠的能力、事实、约束与反馈；Agent 自主决定目标、策略、权衡与学习方向。**

---

## 一、核心心法（每次查错前先看这 5 条）

1. **90% 的“模型犯蠢”其实是底层事实被吞、语义模糊或契约摩擦。**
   当 Agent 反复做看似愚蠢的尝试时，**第一步永远不要怪模型**，先看它上一轮收到的 `tool result`、`Event observation` 和观测快照里**实际看到了什么**。
2. **反常行为是最敏锐的系统告警灯（信息越界 or 正常路径不通）。**
   一旦看到 Agent 出现**超出正常人类玩家边界或不合理的行为逻辑**（例如：疑似**矿透**直线奔向未暴露的地下矿脉、挖出**Z 字形/锯齿状**畸形矿道、原地怪异垫高绕路、反复空挥/盲试），背后几乎一定是两类系统问题之一：
   - **信息超边界泄漏**：感知/记忆/查询通道泄露了玩家物理上看不见的方块或未验证信息（导致矿透式“上帝视角”决策）；
   - **正常路径受阻或契约缺失**：常规移动/挖掘/交互路径走不通或反馈残缺，把 Agent 逼成了用反常动作“曲线救国”（例如 `travel_to` 遇 1 格草坡误判致命失败，逼得 Agent 用平地 `move.step` + 锯齿绕路/乱垫方块；或缺少顺手的阶梯下挖/方位信息导致挖出 Z 字形矿道）。
   排查这类问题时，**绝不用规则硬禁 Agent 行为，而是查清“哪条信息越界了”或“哪条正常能力路径堵死了”**。
3. **修一类机制，不修单个症状。**
   不要靠在代码里写特判或给 Prompt 贴补丁绕开问题；要把导致这类失败的底层机制（状态机、读回验证、重规划分类、事实透传、防空转护栏）一次修干净。
4. **严守「执行辅助」与「策略接管」边界。**
   - **允许（执行辅助）**：稳定执行 Agent 指定的有界操作；命中物理/前提边界时早停并带完整证据退回；在不改变目标和消耗的前提下做物理可达性排序。
   - **禁止（策略接管）**：自动换工具、自动选目标、自动替 Agent 清障碍、自动重生/逃跑、把玩法流程写进代码或百科。
5. **严守双仓库解耦与物理诚实性。**
   - `Ludens` 保持 **100% 游戏无关**（零游戏物品名、配方、玩法流程）。
   - `curio-minecraft-adapter` 保持 **0 透视（3D DDA 视线遮挡）、自然手长（3.5 格）、禁止隐式重生、所有跨重启/缓存数据诚实标注 `stale`**。

---

## 二、标准闭环流程（8 步 SOP）

```text
1. 干净基线启动探针
   → 2. 实时观察 & 必要时早停止损
   → 3. 量化 Scorecard 6 维体检
   → 4. 四层根因分诊（锁定最高杠杆 2–4 项）
   → 5. 自主性 & 架构三道自检
   → 6. 机制修复 + 最小复现/负向自主性单测
   → 7. 类型检查 + 契约测试 + 构建并同步 dist/assets
   → 8. 下一轮实机对照（收口提交前走强制 code-review + codebase-design 门禁）
```

### Step 1：固定对照基线
- **固定极简指令**：仅发送任务目标（如 `"去找到并挖到一颗钻石。"`），禁止注入攻略或分步提示。
- **独立干净会话**：每轮递增 `PROBE_SESSION_KEY`（如 `curio-fresh-14`）与 `PROBE_USERNAME`，避免旧会话上下文污染。
- **契约/Base Skill 变更必清注册缓存**：凡增删改 Base Skill 或契约，启动前删除 `dataDir/deployment/registry.json` 并从 `packages.json` 移除旧 `ludens.minecraft.java` 条目，强制干净重装。

### Step 2：构建与同步防踩坑清单
修改 `curio-minecraft-adapter` 后，实机运行前**缺一不可**：
1. 若改动了 Base Skill 或契约：`node scripts/build-base-assets.mjs` 并确认 `node scripts/build-base-assets.mjs --check` 通过。
2. `npx tsc --noEmit`（0 错误）。
3. 跑受影响单测 + 契约模糊测试（`test/base-contract-constraints.test.ts`、`test/base-declarations.test.ts` 等）。
4. **`npm run build` 并将 `dist/` 与 `assets/` 同步复制到 `Ludens/node_modules/@ludens/minecraft-adapter/`**（否则实机进程加载的仍是旧编译产物）。
5. 修改 `Ludens` 核心包后，执行对应包的 `tsc --noEmit` 与单测。
6. **禁止在后台探针运行期间覆盖构建/同步 `dist/`**。

### Step 3：分阶段时长与 10–15 分钟巡检止损准则
- **放宽长跑预期，按阶段选时长**：参考旧版 Curio 自主挖到铁矿也需数小时，不必强求 20–30 分钟内必出钻石。
  - **基础排障期**（移动/交互/循环仍在修）：单轮 **15–20 分钟**快速验证修复是否生效。
  - **长时程探索期**（基本移动与调度稳定后）：放宽至 **45–90 分钟**，重点观察长链条下的阶段瓶颈（木→石→煤→炉→铁→深层下矿→钻石）。
- **每 10–15 分钟巡检一次实时日志**：长运行时用定时唤醒（`schedule`）每隔 10–15 分钟抽查一次当前会话 JSONL 与最新位置/库存/工具调用，重点盯防：
  1. **卡点位置**：Agent 是否在某个坐标/地形/合成步骤停滞超过数分钟；
  2. **隐蔽循环**：是否陷入反复重试同一动作、`travel_to` 反复碰壁、同轮空转或反复拆垫/来回踱步；
  3. **硬阻断早停**：一旦命中主导整局的底层 Bug（如死亡卡死、窗口锁死、明显信息越界或高频死循环），立即停掉探针定位修复，不浪费后续时间。

### Step 4：量化 Scorecard 6 维体检
每轮探针结束后，**先看聚合指标，再钻取具体 transcript 行号**：

| 维度 | 必查指标 | 健康参考 / 红线 |
|---|---|---|
| **1. 自主进展** | 木 → 工作台/木镐 → 圆石/石镐 → 煤/火把 → 熔炉 → 铁 → 铁镐 → 深层 Y → 钻石（及各节点耗时） | 观察卡死在哪个阶段转换 |
| **2. 流畅度（Continuity）** | `interActionGapMs` p50 / p90、`stallsOver5s`、`action_in_progress` / `busy` 次数 | gap p50 越低越好（已压至 ~2.3s），竞争冲突趋近 0 |
| **3. 调度空转** | `skill__status` 轮询次数、`session__schedule_wakeup`（尤其是 `afterSeconds<=0` 或同轮重复调用）次数 | 应接近 0 |
| **4. 失败分布 Top-K** | 按 `stopReason` / `errorCode` 聚合排序（如 `target_occluded`、`action_failed`、`out_of_reach`、`insufficient_material`） | 优先修 Top 1–3 共性根因 |
| **5. 成本与诚实红线** | Prompt cache hit 率；0 X-ray；0 自动决策/换工具/重生；0 虚假 `completed` | cache hit >80%（`fast`/`deliberate` 共用同一 `system` + `tools[]`） |
| **6. 行为自然度与边界异常** | 是否出现矿透式直挖、Z 字形/锯齿状矿道、怪异绕路/反复拆垫、与物理常识相悖的决策链 | 凡出现反常行为，必须反向追查“信息是否越界”或“正常能力路径是否被堵死” |

---

## 三、四层根因分诊法（核心诊断框架）

发现任何异常现象，先按下面 4 层归类，再进入对应代码边界定位，避免“修错层”：

### L1：物理与协议执行层（`curio-minecraft-adapter` 原语 / 导航 / 窗口 / 事件源）
- **典型表现**：合法动作失败、山地寻路中断、掉血/过冲、事件刷屏、容器窗口锁死。
- **重点检查位置**：
  - 原语与物理读回：`curio-minecraft-adapter/src/actions/primitives.ts`、`runtime.ts`
  - 导航分段与重规划：`curio-minecraft-adapter/src/navigation/coordinator.ts`
  - 窗口事务与清理：`curio-minecraft-adapter/src/inventory/operations.ts`、`window.ts`
  - 事件过滤与限流：`curio-minecraft-adapter/src/events/source.ts`
- **修法原则**：修状态机、readback 时序、重规划判定、窗口关闭清理；**绝不通过放开透视或加大交互距离掩盖问题**。

### L2：事实反馈与契约表达层（回执 `summary` / `stopReason` / 快照字段 / 输入契约）
- **典型表现**：Agent 反复误判原因（例如徒手挖石以为是没捡掉落、死后傻等重生、挖隧道错过脚边矿石、反复踩参数校验报错）。
- **重点检查位置**：
  - 能力汇总与早停证据：`curio-minecraft-adapter/src/capabilities/editing.ts`、`facts.ts`
  - 观测快照摘要与方位标注：`curio-minecraft-adapter/src/perception/snapshot.ts`
  - 契约与输入校验：`curio-minecraft-adapter/src/base/action-templates.ts`、`capability-templates.ts`、`assets/contracts/`
- **修法原则**：
  - 绝不吞掉底层原语已经产出的关键事实（如 `!canHarvest`、底层 `observedStopReason`、实际 `collected: none`）。
  - 区分“可预期物理阻断”与“致命错误”，返回精准 `stopReason` 与客观事实，由 Agent 自主决定下一步。
  - 参数契约与人类直觉对齐（例如 `wait_output` 不强制非必要的 `item` 字段），并通过 `base-contract-constraints.test.ts` 验证。

### L3：编排与运行循环层（`Ludens` 核心，严格游戏无关）
- **典型表现**：动作之间空顿 >5s、重复轮询 `skill__status`、`session__schedule_wakeup` 原地 0 秒空转、`skill__queue_next` 接力与前序通知竞争、Prompt 缓存命中暴跌、**以及由状态/工具编排缺陷诱发的行为异常**（例如状态过旧导致反复决策回退、正常能力路径受阻或信息越界迫使 Agent 产生违背游戏常识的怪异/超边界行为逻辑）。
- **重点检查位置**：
  - 执行工具与提示：`Ludens/packages/core/src/skill-execution/tools.ts`、`driver.ts`、`handoff.ts`
  - 事件批处理与落盘：`Ludens/packages/core/src/events/event-manager.ts`
  - 会话调度与唤醒：`Ludens/packages/core/src/session/`
  - 请求布局与缓存：`Ludens/packages/composition/src/`
- **修法原则**：只在 `Ludens` 做通用执行可靠性、状态/事件时序一致性、防空转护栏、行为异常信号审计与缓存布局稳定；**严禁出现任何 Minecraft 概念**。

### L4：记忆、认知与按需查询层（L5 资源 / 空间记忆 / 容器账本 / 只读查询 Skill）
- **典型表现**：走远后忘记工作台/熔炉/箱子/矿脉坐标、跨重连丢失箱子物品记忆、上下文不断膨胀导致 token 激增。
- **重点检查位置**：
  - 空间记忆与跨距离锚点：`curio-minecraft-adapter/src/spatial/memory.ts`、`Ludens/packages/core/src/extensions/spatial-resource-provider.ts`
  - 宿主持久化容器账本：`curio-minecraft-adapter/src/inventory/ledger.ts`、`src/observations/intake.ts`
  - L5 实时经济/环境认知：`Ludens/packages/composition/src/cognition.ts`
  - 互补只读 Base Skill：`inventory.find_item`、`spatial.query`（`src/capabilities/facts.ts`）
- **修法原则**：**坚持 0 Per-turn Prompt 塞入**，全部走按需拉取（`resource__query` + 只读 Base Skill）；仅记录亲眼所见/亲手打开过的对象；跨重启记录强制标 `stale: true`。

---

## 四、已知高发故障指纹速查表（历史实战沉淀）

以后看日志遇到以下症状，先对照此表 10 秒排查：

| 日志/画面症状 | 历史真实根因 | 正确修复模式 | 所属层 |
|---|---|---|---|
| **疑似矿透：未看见过矿脉却精准直挖地下埋藏矿石** | 信息超边界泄漏——`nearby_blocks` / `findObservedBlocks` / 空间记忆扫描未做 3D DDA 视线遮挡过滤，把实心墙后不可见方块喂给了 Agent | 所有感知/空间入库/候选查询统一过物理 3D DDA 视线校验（仅记录暴露且无遮挡方块）；绝不靠 Prompt 口头约束“假装看不见” | L1/L4 |
| **挖出 Z 字形/锯齿状矿道、怪异绕路或反复拆垫** | 正常物理路径走不通或空间表达不清——例如 `travel_to` 遇 1 格坡误判致命 `action_failed`、`excavate` 阶梯/朝向受阻或缺少方位/`±dy` 信息，把 Agent 逼成用碎片动作曲折绕行 | 修通正常导航重规划与有界阶梯/隧道挖掘原语，补齐精确方位与相对高度事实；**绝不用硬编码脚本接管挖矿路线** | L1/L2/L3 |
| **徒手挖石头/矿石且不换镐，还以为没捡掉落** | 调用 `block.gather` 漏传 `tool`；底层 `mine_cell` 检出 `!canHarvest` 但 `gather` 吞了 `noDropNote` 且省略 `(collected: none)` | 底层输出结构化 `block.harvest` 事实；`gather` 挖 1 块确认 `!canHarvest` 立刻早停返回 `partial + tool_requirement_unmet + (collected: none)`（**绝不自动换镐**） | L2 |
| **一直在打树叶砍不到原木** | `block.gather` 按 3D 距离先挑高处树冠原木，走近钻进树冠后被 `oak_leaves` 触发物理 3D DDA `target_occluded`；Agent 调 `gather oak_leaves` 清了周围无关叶子 | `block.gather` 对同种目标方块优先选无遮挡且平地/齐胸高度（`\|dy\| <= 1`）的方块（树干底段优先）；**绝不自动替 Agent 挖树叶** | L1/L2 |
| **山地 `travel_to` / `explore_toward` 频繁 `BLOCKED (action_failed)`** | `navigation/coordinator.ts` 先判断 `action.status === "failed"/"rejected"` 直接判 `action_failed`，吞掉了 `stopReason === "blocked" / "edge" / "not_grounded"`，导致不触发重规划且丢失真实原因 | 把可重规划的 `stopReason` 判定提前到通用 `failed` 之前；跳落后短暂 `not_grounded` 做有界落地等待；摘要透出真实 `observedStopReason` | L1 |
| **死亡后一直卡死不复活** | `respawn: false` 下缺少显式 `player.respawn` Skill，且 `player.death` / `self.status_summary` 未说明自动重生已禁、需调用 `player.respawn` | 仅在显式 `player.respawn` write permit 内放行 `client_command` 重生包（继续拦截一切隐式重生）；死亡事件与状态摘要如实告知可调用 `player.respawn` | L1/L2 |
| **执行中刷屏调 `skill__status` 或 `session__schedule_wakeup(0)`** | 模型在长动作运行期间试图“手动轮询等结果”，工具允许 `afterSeconds: 0` 且允许同轮重复覆盖 | 在 `running/queued` 返回中明确禁止轮询；在 `session__schedule_wakeup` 工具边界拒绝 `afterSeconds < 1` 与同轮重复调用 | L3 |
| **2×2 合成报 `window_already_open`** | 前一次 3×3 合成或容器操作失败后未关闭已打开的工作台/箱子窗口 | 失败路径清理窗口；空光标残留窗口在下次操作前安全关闭（光标有物品仍拒绝） | L1 |
| **满屏实体更新事件拖慢整条链路** | Mineflayer 1.20.1 把掉落物和经验球标为 `type: "other"`，逃过旧过滤；且事件逐条同步写盘 | 过滤掉 `other` 噪声实体事件 + `event-manager.ts` 批量聚合追加写盘 | L1/L3 |
| **挖隧道路过矿石却没看见** | 零透视下只看当前视角快照，隧道推进后侧面刚暴露的矿石没汇总到回执里 | `block.excavate` 支持调用方自选 `stopOnBlocks` 并在回执中汇总 `exposed=[...]`（只报已物理暴露方块） | L2 |
| **背包里有两把相同全新镐子，全部报 `ambiguous_stack_identity` 无法装备** | Minecraft 1.20.1 工具默认带 `{ Damage: 0 }` NBT，`nbtHash` 非空；旧 `isFungibleStack` 拒绝非空 `nbtHash` 导致两把完全相同的备用镐互相锁死 | `sameItemIdentity` 已严格比对物品名、耐久和完整 `nbtHash`；主背包里位级完全相同且热键栏无冲突的副本均允许互换装备 | L1 |
| **某次导航动作报 `unknown` 后，`travel_to` / `explore_toward` 整局永久 `BLOCKED (unknown_recovery_required)`** | `module.ts` 未向导航器注入 `reconcileUnknownAction`，且没有自动核验恢复通路，导致单次瞬态 `unknown` 永久锁死全部导航 | 在真实会话中启用 `autoReconcileUnknown: true` 并接入 owner 实测状态核验回调（校验在线、坐标可读、`release_unconfirmed` 时确认速度归零）后再解除恢复门禁，校验不通过仍 fail-closed | L1 |
| **2×2 合成中途失败/中断后，后续合成永久报 `grid_occupied`** | 玩家背包 2×2 合成格（slot 1–4）不会像 3×3 工作台一样关闭窗口自动弹出，残留材料一直堵在合成格里 | 在 2×2 合成失败/中断清理路径与下一次合成前（仅当光标为空时）通过 Shift-click 把合成格残留安全退回背包；背包满退不回去仍诚实报 `grid_occupied` | L1 |
| **Agent 查百科后仍停留在旧版本 `Y=10` 浅层挖不到钻石** | 百科条目未写出 Java 1.20.1 精确高度区间与峰值（仅写“Y=16 以下”），搜索截断后模型按旧版先验以为 Y=10 最佳 | 保持游戏百科客观、版本精确：写明 Java 1.20.1 原版客观参数（`Y=-64..16`、深板岩峰值 `Y=-59..-53`、`Y=-54` 以下岩浆湖，绝不写攻略或指令） | L4 |
| **掉进 3 格深地下坑后反复尝试在脚下 `block.place` 报 `body_in_target`，误判“无上升手段”卡死 15 分钟** | `block.excavate` 仅支持平挖与下行阶梯（缺少 `stairs_up` 上行阶梯），且 `block.pillar` 未在初始 `capability__list` 命中、`body_in_target` 回执也未提及 `block.pillar` | 为 `block.excavate` 补齐 `mode: "stairs_up"`（+1 Y/步，自动先清起跳头顶空间再阶梯上行），并在 `body_in_target` 回执与 `block.pillar` 描述中补齐客观能力索引关键词 | L1/L2 |
| **`explore_toward` 传当前所在格整数 `origin` 立即报 `FAILED (intent_mismatch)`** | `coordinator.ts` 把 `origin` 与脚下坐标容差卡死在 `0.05` 格，传 `(-537,41,126)` 对 `(-536.5,41,126.3)` 差 `0.58` 格即误判，且不说明原因 | 放行与当前脚下所在格（`Math.floor(feet)`）一致或 `drift <= 1.0` 的 `origin`；真正偏离时在摘要里透出实测距离并提示可省略 `origin` | L1/L2 |
| **洞穴/悬崖边 1–2 格内 `travel_to` 反复报 `INSUFFICIENT_EVIDENCE (support-surface coverage incomplete)`** | `land-search` 默认 `maxDrop = 4`，支撑柱扫描下界为 `fromY - 5`，而 `navigationSampleRadius` 仅采样到 `dy = -4`，导致 4+ 格落差列永远留出 1 格未观测 `UNKNOWN` | 将 `navigationSampleRadius` 垂直下界对齐到 `dyMin = -5`（`maxDrop + 1`），让无支撑深坑准确判为 `BLOCKED` 而非假性 `UNKNOWN` | L1 |
| **侧向/悬空放方块频繁报 `support_face_mismatch` 或怕掉崖不敢搭桥** | Agent 手算 `support` 坐标与 `face` 法向容易反号，且原语不支持放置期间保持潜行 | `block.place` 省略 `support`/`face` 时自动按 6 面顺序附着已观测实心邻面（地面→水平四向→顶面），并支持可选 `sneak: true` 放置期间持潜行锁 | L1/L2 |
| **2×2 合成报 `unknown` 且残留多个永久 `running` 执行，多倍合成跨堆报 `material_pickup_unconfirmed`** | (1) `executeCraft` 在 2×2 格为空时也无条件调 `transaction.sync()` 触发 `sdkInvoked=true`，使后续 `insufficient_material` 被 `actions/runtime.ts` 转为永久 `unknown`；(2) 多倍合成每轮传全新空 `used` Map，第二轮重复点击已耗尽的旧材料槽位 | 仅在实际清除了 2×2 残留时才 `sync()`，并在清理后/合成中捕获 `MinecraftActionRejection` 清理光标与网格返回终态 `failed`；`placeGrid` 直接累积共享 `usedTotal` 跨轮追踪耗尽槽位 | L1 |
| **同一会话高频出现 `action_in_progress` 及衍生的 `travel_to BLOCKED (action_failed)`** | `skill__execute` / `skill__sequence` 仅检查 `getActiveContinuation`（预排续接），未拦截普通在途 P6 执行，导致前一个长动作未完时并发启动第二个动作撞单身体适配器锁 | 在 `SkillExecutionToolOptions` 增加只读 `getActiveExecution` 门禁（由 `session-service` 接入 `runningExecutionIds`），在途时同步快拒为 `resource_busy` 并提示等待通知、`skill__queue_next` 或 `skill__cancel` | L3 |
| **Agent 在 Workspace 仍为 `open` 时说出“我停在这里，要我接着做说一声”，随后在 `idle_heartbeat` 指数退避下连续复读 10+ 分钟** | `idle_heartbeat` 始终只送空洞时钟 JSON、一直停在 `fast` 模式，且指数退避到 80s→160s→1800s，模型误以为在等人类聊天回复 | 仅在 `activeWorkspace && consecutiveIdleHeartbeats >= 1` 时补充纯事实字段（`workspaceLifecycle: "open"`、`operatorInputPending: false`、自主会话被动等待不会收到人类输入）；连续 2 次无动作心跳升级到 `deliberate` 模式，并将 open workspace 退避上限封顶在 30s | L3 |
| **熔炉 `put_input`/`put_fuel` 反复报 `source_item_mismatch` 且提示“holds coal, expected coal”** | 调用方把搬运数量回填到 `item.count`（如 `count: 1, item: { name: "coal", count: 1 }`）而槽位实际有 4 个煤，`itemMatchesConstraint` 强制精确比对整堆数量且报错漏打数量 | 当 `step.item.count === step.count` 时仅校验物品身份 + `item.count >= step.count`；真实不匹配时打印实际与期望数量并提示可省略 `source` 自动选槽 | L1 |
| **下矿阶梯遇 1–2 格洞穴/含水层空气缺口连续报 30× `support_missing` 卡死在 Y=45，或走过已挖阶梯报 `cell_already_passable` / 瞬态 `not_grounded`** | `block.excavate` 无调用方授权垫底能力、遇缺口即止步，下阶梯后缺少落地稳定等待，且纯通行步返回失败态 | 新增完全可选、调用方显式授权的 `floorBlock: { item, inventorySlot? }`（仅补空气/水缺口、绝不碰岩浆、不传绝不自动放方块）；推进前补 350ms 落地等待；已实际前进的纯通行步返回 `completed` | L1/L2 |
| **已经挖出钻石掉落物却站 0.7m 内连续 14 次 `item.pickup` 报 `pickup_not_observed` 捡不起来** | `snapshot.ts` 的 `inventory.summary` 把 10 个非背包槽位（`0..4` 合成格、`5..8` 护甲、`45` 副手）算进 `empty`，在 36 个可用槽（`9..44`）100% 满时仍谎报 `10 empty`；且 `pickup`/`gather` 未诊断背包满 | `inventory.summary` 严格只统计 `9..44` 可用空槽，满时显式报 `0 empty — INVENTORY FULL (slots 9..44)`；`pickup` 与 `gather` 通过 `usableInventoryCapacityFor` 检测 `9..44` 无空槽且无同类未满堆时直接返回 `blocked / inventory_full`（绝不自动扔物品） | L2 |
| **`resource__query(source: "spatial")` 的 `matching materials` 泄露实心深板岩墙后 5 格从未见过的埋藏矿石（真矿透）** | `spatial/memory.ts` 虽已禁止 `local_rescan` 建语义锚点，但 `spatial/read.ts` 的 `elementOf` 仍把导航碰撞体素（`world.nav_block.*` → `source: "local_rescan"`）的 `material` 直接返回给空间查询 | `elementOf` 仅在 `state === "empty"` 或 `source === "vision" / "agent_action"` 时输出 `material`（`local_rescan` 实心格只保留碰撞 `occupancy`、绝不暴露材质）；同时在 `memory.ts` 仅当材质一致时保留已见格的 `vision` 来源，防止回头被导航扫覆写 | L1/L4 |
| **长会话频繁报 `checklist exceeds 16 entries`（即使刚 `op: "drop"` 旧项仍超限）或将工作区设为 `suspended` 后连续 5 次空闲心跳停滞** | (1) `workspace-store.ts` 把已 `done`/`dropped` 的关闭条目也永久算入 16 条清单配额；(2) `driver.ts` 仅对 `lifecycle === "open"` 注入自主会话事实与 `deliberate` 升级，未覆盖 `suspended` | (1) 清单超 16 条时自动按时间裁剪最旧的 `dropped`/`done` 关闭条目，同时仍严格对活跃条目强制 16 条上限；(2) `driver.ts` 对 `open` 与 `suspended` 未完结工作区统一在连续空转心跳注入纯事实上下文并升级 `deliberate`（仅保持纯事实、无策略指令） | L3 |
| **水中快照出现 `in_water (oxygen 283/20)`，且 `block.pillar` 遇头顶水格提示 `mine it before pillaring up`** | Mineflayer 1.20.1 偶尔直接回报原始 air ticks（`0..300`）未归一化到 `0..20`；`pillar_step` 对非空气头顶统一套用“请挖掘”文案 | `snapshot.ts` 将 `20 < oxygenLevel <= 300` 归一化到 `0..20`；`primitives.ts` 区分头顶液体（提示用 `block.place` 封堵或侧移，不再提示“挖水”） | L2 |
| **`block.excavate` 传 `floorBlock` 下矿阶梯反复报 `inventory_slot_empty`（总在第 2 步）或跨越悬空洞穴时竟能在脚下方块底面“穿墙隔空垫块”** | (1) `floorBlock.inventorySlot` 在主背包（`<36`）时，第 1 步 `prepareHeldItem` 已把该堆换入热键栏，第 2 步仍沿用旧主背包槽号必报空槽；(2) `placeCell` 缺少视线与面朝向校验，导致 Mineflayer 可直接向脚下方块不可见底面/背面发包放块（超过正常玩家边界），早期 `stairAnchor` 垫块也依赖了该漏洞 | (1) 主背包 `floorBlock` 首次放置成功后清除 `inventorySlot` 改为按已授权物品名续放；(2) 在 `primitives.ts` 为 `placeCell` 增加严格原版玩家可见面校验（法向面向眼睛 + 3D 射线无实心遮挡），不可见面返回 `support_face_not_visible`、省略 `support`/`face` 时自动跳过不可见面；(3) 移除 `editing.ts` 中向脚下方块底面放锚点的非物理捷径 | L1/L4 |
| **挖掘或放置方块后，周围 4 格内的 `travel_to` / `approach` / `pickup` 全面报 `STALE: route evidence is not current` 彻底瘫痪** | `spatial/memory.ts` 的 `preserveVisibleSource` 在后续 `local_rescan`（`evidence: "seen"`）遇到已由 `agent_action` 写入的同材质格时，误把 `source` 写回 `"agent_action"`；`curio-minecraft-3d-memory` 的 `validateObservation` 严格校验 `source === "agent_action"` 必须配 `evidence === "confirmed_effect"`，导致整个 729 格导航快照批次被 `backend_rejected` 整批丢弃、60s 后周围全变 `STALE` | `preserveVisibleSource` 统一将保留的可见来源设为 `"vision"`（合法搭配 `evidence: "seen"` 且不破坏零矿透），同时在 `coordinator.ts` 将 `report.rejections` 写入诊断 | L1/L4 |
| **执行长动作（如 `block.excavate` / `travel_to`）期间被僵尸连续攻击 6 秒直到死亡，心智完全未被瞬时唤醒，且事件摘要缺攻击者 `entityId`** | `curio-minecraft-adapter/src/events/source.ts` 把 `player.hurt` 标为 `urgency: "normal"`，更把所有事件的 `handlingHint` 硬编码为 `"passive"`，阻断了 Core `EventPolicy` 对所有 `high` 事件的 `fast_wakeup` 兜底；同时 `summaryOf` 省略了 `sourceEntityId` | 将 `player.hurt` 升为 `urgency: "high"`、所有 `high` 事件改为 `handlingHint: "fast_wakeup"`、`player.hurt` 启用 `coalesceKey: "player.hurt"` 防止连击刷屏，并在摘要里补全 `(id=...)`；长动作期间受击立即唤醒心智，由 Agent 自主决定是否 `skill__cancel` 并反击/撤退（绝不自动取消或自动接管战斗） | L1/L2 |
| **单次多步 Run 内部连续工具调用（`activeRun` 活跃）期间受到攻击，`player.hurt` 被 `EventPolicy` 延迟压在队列里直到 Run 结束前 1ms 才看到** | (1) `runtime.ts` 在 Run 内每次构建 `ModelCall` 时未非破坏性读取队列中挂起的 `high`/`critical` 事件；(2) `SessionDriver`（`driver.ts`）在 Run 结束后的 `evaluate` 与 `wakeup_run_finished` 中从未调用 `processPendingEvents`，导致 `activeRun` 期间延迟入队的高优事件滞留队列 | (1) 在 `EventManager` 增加只读 `peekPending`，在 `runtime.ts` 的 per-call `signals` 中把挂起的 `high`/`critical` 事件以 `[live high event during active run]` 注入 ephemeral runtime tail（不破 prompt cache、零自动接管），使多步 Run 下一轮模型调用 2–3s 内即刻感知受击；(2) 在 `SessionDriver` 的 `evaluate` 和 `wakeup_run_finished` 路径自动检查 `getPendingEventCount` 并调用 `processPendingEvents`，确保末尾受击/死亡事件在 Run 结束后立刻被处理唤醒 | L3 |
| **补给后回到旧矿口旁却新挖一条平行矿道，且 `workspace.needs` 只列出静态目标数量、看不清哪些资源已备齐/还差多少** | `workspace-overview.ts` 仅原样打印 `anchors` 与 `needs` 字符串，既未结合实时观测位置给出各锚点的距离与高差（`~18m, dy=-18`），也未把声明的 `needs` 与实时观测背包做只读对账 | 在 Core 保持 100% 游戏无关：`state-snapshot.ts` 从通用 `position`/`inventory` 槽提取只读 `WorkspaceRuntimeFacts` 透传给 `mergeWorkingContextFocus`（复用单次 `worldState` 查询、不破 prompt cache），为坐标锚点标注实时 `[~Xm, dy=±Y]`，为 `needs` 标注只读 `have/need [met | short N]` 算术事实（缺观测时诚实回退原文案） | L3 |
| **刚改完 adapter 但实机表现一点没变** | 只改了 `curio-minecraft-adapter/src` 没 `npm run build` 或没同步到 `Ludens/node_modules/@ludens/minecraft-adapter/`，或没清旧 `registry.json` | 严格走 Step 2 构建同步 + Step 1 清注册缓存 | 工程 |

---

## 五、修复前「三道自检」与提交门禁

### 修复前自检
1. **自主性自检**：这段代码是在帮 Agent **稳定执行它选好的动作**，还是在替它**选目标/选工具/改策略/多花资源**？如果是后者，立刻否决并改为“早停 + 报告事实”。
2. **层级与耦合自检**：是否有任何游戏名词/方块名/配方名漏进 `Ludens`？是否有任何透视/猜测数据伪装成直接观测？
3. **测试自检**：
   - 正常路径 + 失败/取消/边界路径都有覆盖吗？
   - 涉及自主边界的修复是否补了**负向测试**（证明系统没有擅自换工具/替选目标/隐式重生）？
   - 改动 Base Skill 或契约后，`base-contract-constraints.test.ts` 与 `build-base-assets --check` 全绿了吗？

### 收口提交门禁（`AGENTS.md §6.2–6.4`）
1. 两仓受影响测试与 `tsc --noEmit` 全部通过。
2. 执行强制 **`code-review`** 技能；涉及模块边界、公共契约、核心运行时或跨层改动时，同步执行 **`codebase-design`** 技能。
3. 修复所有有效 review findings → 重跑受影响测试 → **重新执行对应 review 技能直到明确 PASS**。
4. 仅使用显式路径 `git add <files>`，严禁 `git add .` / `git add -A`，严禁暂存他人/既有未提交改动；提交信息遵循 Conventional Commits，不带任何 AI 署名。

---

## 六、常用实战排查命令速查（PowerShell）

### 1. 查看最新会话的最后 30 条轨迹
```powershell
$s = Get-ChildItem "E:\LudensAgent\ludens-minecraft-data-20261121-p3\sessions" -Directory |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
$lines = Get-Content "$($s.FullName)\transcript.jsonl"
Write-Output "Session: $($s.Name) | Lines: $($lines.Count)"
$lines | Select-Object -Last 30 | ForEach-Object {
  $o = $_ | ConvertFrom-Json; $m = $o.message
  $tc = if ($m.toolCalls) { ($m.toolCalls | ForEach-Object { "$($_.name)($($_.rawArguments))" }) -join " | " } else { "" }
  $txt = if ($m.content) { $m.content.Substring(0, [Math]::Min(220, $m.content.Length)).Replace("`n"," ") } else { "" }
  "#$($o.sequence) [$($m.role)] $txt $tc"
}
```

### 2. 聚合本轮失败 `stopReason` Top-K 与空转次数
```powershell
$s = Get-ChildItem "E:\LudensAgent\ludens-minecraft-data-20261121-p3\sessions" -Directory |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
$msgs = Get-Content "$($s.FullName)\transcript.jsonl" | ForEach-Object { ($_ | ConvertFrom-Json).message }
$wakeups = ($msgs | Where-Object { $_.toolCalls } | ForEach-Object { $_.toolCalls } | Where-Object { $_.name -eq "session__schedule_wakeup" }).Count
$statusPolls = ($msgs | Where-Object { $_.toolCalls } | ForEach-Object { $_.toolCalls } | Where-Object { $_.name -eq "skill__status" }).Count
Write-Output "schedule_wakeup=$wakeups | skill__status=$statusPolls"
$msgs | Where-Object { $_.role -eq "tool" -and $_.content -match "failed: ([a-z0-9_]+):" } |
  ForEach-Object { $Matches[1] } | Group-Object | Sort-Object Count -Descending | Format-Table Count, Name -AutoSize
```

### 3. 清理残留探针 / Control-Plane 进程（Windows）
```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.Name -match 'node|tsx' -and ($_.CommandLine -match 'run-diamond-probe|control-plane|4319|ludens-minecraft-data') } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
```

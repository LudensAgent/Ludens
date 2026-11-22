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

### Step 3：运行期早停止损准则
出现以下任一情况时，不必硬等 20 分钟跑完，直接停掉探针定位修复：
- 命中会主导整局的硬阻断（如死亡后无重生手段卡死、技能注册失败导致关键能力缺失）。
- 连续多轮出现同一类高频死循环（如 `session__schedule_wakeup(0)` 原地空转、`skill__status` 刷屏、`window_already_open` 永久锁死）。
- 明确发现某个正在反复触发的底层 Bug，继续跑已无法产出新信息。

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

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
| Batch 1 | `curio-dia-02` / `CurioDia01`（继承 `curio-dia-01` 体素图） | 针对 Probe 1 三类根因：多区块按需加载、取消 60s 假老化、封堵 `skill__status` 忙等与 `skill__queue_next`/`driver` 竞态 | `curio-minecraft-adapter`: `ed0fd10`<br>`Ludens`: 见下节 | 即将启动 `curio-dia-02` 实机验证返程 + 建农田 |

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


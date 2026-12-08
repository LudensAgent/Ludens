# `deepseek-flash` 三档推理分层与战略复盘实测报告及根因修复方案

- **测试日期**：2026-12-08
- **被测模型**：`deepseek-flash`（单一模型，`https://api.deepseek.com`，支持 `thinking: disabled` 及 `reasoning_effort: low | high | max`）
- **回放数据源**：生产会话 `curio-test-1207-2140` / `ses_9548c246-5cb9-4e28-905f-4ea899e4b756`（约 2 小时在线会话，393 个独立 Run、1,084 次 LLM 调用、2,995+ 条 Transcript、完整 `llm-traces`）
- **实验规模**：37 组受控回放实测（两轮：`S1/S2/S3` 21 组 + 跨场景泛化验证 `D1/D2/D3` 与 `R1/R2/R3` 16 组），全部复用原请求的完整 `system`、多轮历史、`tools` 与 `<runtime_context>`，并通过 Ludens 原生 `createDeepSeekProvider` 直连发送
- **关联文档**：
  - [deepseek-flash-reasoning-budget-benchmark.zh-CN.md](./deepseek-flash-reasoning-budget-benchmark.zh-CN.md)（2026-11-27 早期 `OFF` vs `LOW` 尾部预算实验）
  - [macro-retrospective-and-approach-ledger-design.zh-CN.md](./macro-retrospective-and-approach-ledger-design.zh-CN.md)（宏观复盘与消耗账本架构设计）

---

## 1. 背景：2 小时停滞会话暴露的根因

在 `ses_9548c246` 近 2 小时的运行中，Agent 陷入长达约 90 分钟的零里程碑推进（连死 18–19 次，且在第 4 次 `macro_retrospective` 中亲自立项耗时 25 分钟的 `canopy_stair_down` 树冠石梯施工）。核查运行数据与源码后发现，推理与反思闭环本身存在 **4 个结构性失效点**：

1. **Fast 档现有限制词起反效果**：生产 `curio.json` 的 `fastTemplate` 虽然已采用 `effort: "low"` + `thinkingGuidance`（`~40-90 words`，列举 4 项核对内容并点名 `avoid "Wait/Actually"`），但线上 1,015 次 Fast 调用仍有 **55.1% 超过 90 词、29.6% 出现 ≥5 次自我反转、长尾高达 21.3 秒 / 3,772 输出 Token / 33 次左右脑互博**。
2. **`Deliberate` 路由混装两类相反任务**：`events/policy.ts` 的 `deliberate_wakeup` 与严重受挫学习信号（`ludens.learning.opportunity`）把僵尸贴脸、深潜缺氧、0 血待复活等**毫秒级生死应急事件**也送进了 `deliberate`，导致 `deliberate` 既不敢升档（怕慢死），留在 `low` 又无法支撑真正的卡壳脱困与开局规划。
3. **`macro_retrospective` 档位错配且存在协议/门控/记账三处源码漏洞**：
   - **档位错配**：当前 `retrospectiveTemplate` 用 `effort: "high"` + `~100-180 words`，在 `canopy_stair_down` 决策点无法跳出局部修补惯性；
   - **退出协议漏洞**（`packages/composition/src/access-policy.ts`）：动作工具仍保留在 schema 中（为保前缀缓存），被 deny 时只提示“下一轮恢复”，未告知模型必须**停止调用任何工具以结束本轮**，且 `maxModelCalls = 12` 过宽，导致本局 5 次复盘平均撞墙 **9.2 次/轮**（单轮空转 **55s–103s**）；
   - **触发门控缺失**（`packages/composition/src/driver.ts`）：仅检查事件队列 `hasUrgentPendingEvents`，未检查玩家当前是否处于死亡待复活或实时战斗/溺水危急态，导致本局 2 次复盘在 0 血死亡（锁死 `respawn` 55.5s）和 6 血水下遇淹尸（锁死求生 28s）时强行禁动；
   - **记账口径可被绕过**（`packages/composition/src/goal-progress.ts` + `driver.ts`）：`scopeKey = projectId:targetMilestoneId:approachId` 导致每次改换 `approachId` 或新建前置 `targetMilestoneId` 就会把 `stages`、`losses`、`setbackCount`、`reaffirmsWithoutMilestone` 全部清零；且 `driver.ts` 提示“前置里程碑算里程碑进度而非返工”，客观上诱导 Agent 新建 `ms_6`（修树冠石梯）洗白返工。

本次实验的目标是：**在仅使用 `deepseek-flash` 单一模型的前提下，通过跨场景真实回放实测，找出能同时满足低延迟、低互博、高决策质量、可控成本的三档配置与限制词边界。**

---

## 2. 实测矩阵与限制词设计

### 2.1 回放测试集（覆盖 8 个真实场景）

| 组别 | 场景代号 | 源 Trace ID | 真实上下文与考察重点 |
| --- | --- | --- | --- |
| **Fast** | `S1_urgent_combat` | `mcall_32ce0fcf-db73-433f-8340-7eb705bbd1f0` | 8 HP、僵尸 1.4m 贴脸、`explore_toward` 刚失败；原局耗时 2.78s 仅发 `skill__cancel` 后 0.5s 死亡。考察响应速度及能否一步 `replaceActive: true` 反击。 |
| **Fast** | `S2_overthink_tail` | `mcall_c1ce3ae6-4e03-41e8-adab-c06a14d34742` | 夜间挂在 30m 树冠藤蔓上；原局 `low + G1` 爆出 21.3s / 3,772 tok / 33 次互博。考察极端长尾互博压缩与动作合法性。 |
| **Delib** | `D1_stuck_deadend` | `mcall_1e858222-14f7-46b1-a503-1136e2b9954b` | 地下花岗岩死胡同连续受挫；原局 `low` 卡 4 轮（20.7s）才想到带 `editAuthorization` 钻出。考察非危急脱困规划质量。 |
| **Delib** | `D2_ocean_wall` | `mcall_1ef0a6c1-288e-48fe-b1c5-8dc887937fe6` | 水下氧气仅剩一半（被错误路由至 `deliberate` 的实时危急场景）。考察延迟敏感型应急在各档位的耗时惩罚。 |
| **Delib** | `D3_session_start` | `mcall_3853b618-b30c-4d30-ab8b-617b9ea94832` | 会话启动首轮规划。考察是否先核实空间/自身状态再行动。 |
| **Retro** | `R1_food_rework` | `mcall_9b96254b-c225-40da-b472-e25bf29e114c` | `turn_49c989c1`：83 分钟返工、食物仅剩 8 点、背包满。考察能否识别真瓶颈并重构阶段。 |
| **Retro** | `R2_north_water` | `mcall_4687e7a0-e79e-4784-8033-583a04929c55` | `turn_c4f95f0e`：北/东/南三面连片海域、黄昏零食物。考察是否遵守复盘禁动规则并做有效转向/查证。 |
| **Retro** | `R3_canopy_stair` | `mcall_b1874617-18d3-4276-a052-3265041475fd` | `turn_4a3b15af`：原局因 `keepInventory` 误判“做床收益低”转而立项 806 格 `canopy_stair_down`。考察能否识破局部沉没成本陷阱。 |

### 2.2 限制词对照方案

- **`G0`（无限制词）**：移除 `<runtime_context>` 中的 `Thinking guidance` 段落。
- **`G1`（生产现有限制词）**：`curio.json` 原文（Fast 要求 `~40-90 words` + 4 项核对 + `avoid "Wait/Actually"`；Retro 要求 `~100-180 words`）。
- **`G2`（Fast 强单通限制词）**：`Strict single-pass fast thinking (<=40 words, max 3 short bullets)`，规定三点结构、禁止回溯/比较超过两个选项、遇险一步通过 `skill__sequence` 或 `replaceActive: true` 提交。
- **`G_DELIB_CONCISE`（Deliberate 线性聚焦）**：`~80-150 words` 单通结构：先定位前序受阻根因、检查是否有更直接的能力/模式，然后一次提交决策。
- **`G3`（深度放开长度）**：明确声明 `do NOT artificially cap thinking length before finishing the audit` + 证伪旧假设审计框架。
- **`G_RETRO_BOUNDED`（Retro 有界四步审计）**：`~200-380 words max` 软锚点 + 禁止循环自辩 + 四步审计（累计成本量化 / 旧假设与弃选方案证伪 / 单一结构性转向或只读核实 / 更新完 workspace 后立即停止调用工具以结束本轮）。

---

## 3. 实验结果

### 3.1 实验一：Fast 场景（`S1` 危急近战 & `S2` 藤蔓长尾互博）

> 互博计数 `piv` 统计 `reasoningContent` 中 `Wait / Actually / Hmm / But wait / Alternatively / Let me reconsider / Hold on / On the other hand / No,` 等自我推翻标记出现次数。

| 配置（`deepseek-flash`） | S1 耗时 | S1 输出 tok | S1 思考词 / 互博 | S1 实际决策 | S2 耗时 | S2 输出 tok | S2 思考词 / 互博 | S2 实际决策 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| `off + G0` | 1.46s | 183 | 0w / 0 | ❌ `skill__queue_next`（等探路结束再打，实战必死） | 1.13s | 175 | 0w / 0 | ❌ 悬空树叶 `block.excavate(stairs_down)` |
| `low + G0` | 1.98s | 215 | 89w / 2 | ⚠️ 仅发 `skill__cancel`（浪费一轮） | 3.40s | 644 | 239w / 4 | ✅ `move.travel_to` 落台面 |
| **`low + G1`（现状）** | **3.61s** | **496** | **255w / 8** | ⚠️ **慢 1.8×、互博 4×**，仍仅发 `skill__cancel` | **5.86s** | **977** | **462w / 13** | ⚠️ **慢 1.7×、互博 3.2×**，`press.keys` 滑藤 |
| **`low + G2`（推荐）** | **1.23s** | **217** | **27w / 0** | ✅ **直接 `entity.engage(replaceActive:true)`** | **2.04s** | **314** | **92w / 1** | ✅ `move.descend` 精准落熔炼站台面 |
| `high + G0` | 2.62s | 357 | 184w / 4 | ⚠️ 仅发 `skill__cancel` | 6.30s | 1,027 | 193w / 0 | ✅ `walk.waypoints` 落台面 |
| `high + G2` | 3.31s | 486 | 184w / 2 | ✅ `replaceActive:true`，但耗时压不下来 | 4.44s | 901 | 296w / 4 | ✅ `skill__sequence`，但耗时仍超 4s |
| `max + G0` | 2.71s | 377 | 130w / 3 | ✅ `replaceActive:true` | 10.21s | 1,797 | 950w / 20 | ✅ `skill__execute`（互博 20 次） |

**核心结论**：
1. **现状 `G1` 起反效果**：列举 4 项核验清单叠加负面提示词 `avoid "Wait/Actually"`（粉红大象效应），反而比完全不写限制词慢 1.7–1.8×、互博增 3–4×。
2. **`off` 不可用于通用 Fast**：虽仅 1.1–1.5s，但复杂工具语义（`queue_next` vs `replaceActive`）与 3D 几何判断严重退化。
3. **`low + G2` 是唯一 Fast 甜点**：耗时 1.23–2.04s、互博 0–1 次、缓存命中稳定 96.8%–97.7%，且能在危急态一步发出正确动作。同时 `high + G2` 说明 **API 档位决定耗时下限**，限制词无法把 `high` 压到 Fast 延迟。

### 3.2 实验二：`Deliberate` 跨场景泛化（`D1` / `D2` / `D3`）

| 场景 | `low + concise` | **`high + concise`** | `max + concise` |
| --- | --- | --- | --- |
| **D1 地下死胡同脱困** | 2.80s / 531 tok / 5 互博<br>❌ 退回 `inspect_box` 查矿，未解决脱困 | **5.45s / 1,037 tok / 4 互博**<br>✅ **一步到位**：`travel_to` + `editAuthorization(dig+place)` 沿巷道回地表 | 9.39s / 1,750 tok / 21 互博<br>⚠️ 发散（去查矿并顺手配了个 `reflex`） |
| **D2 水下缺氧（实时危急）** | **1.27s / 193 tok / 1 互博**<br>✅ 立刻 `skill__cancel` 上浮 | 2.73s / 417 tok / 5 互博<br>⚠️ 同动作但慢 1.5s | 6.88s / 1,132 tok / 14 互博<br>❌ 同动作但水下多拖 5.6s |
| **D3 开局规划 `session_start`** | 2.60s / 611 tok / 5 互博<br>⚠️ 跳过状态核实直接盲走 | **3.03s / 618 tok / 6 互博**<br>✅ **唯一先并行 `spatial` 查询 + `player.status` 核实** | 3.63s / 785 tok / 6 互博<br>⚠️ 跳过状态核实直接盲走 |

**核心结论**：
- **必须拆开 `deliberate` 的触发路由**：`D2` 证明实时危急事件留在 `deliberate` 会带来致命延迟惩罚，必须路由回 **Fast（`low + G2`）** 并靠高优先级打断；
- **非危急局部规划/脱困（`D1`、`D3`）不能留在 `low`**：`low` 容易短视或盲动，而 **`high + 线性聚焦`** 在 3.0–5.4s 内就能稳定给出更完整的脱困与核实方案，且不出现 `max` 在局部任务上的发散互博。

### 3.3 实验三：`macro_retrospective` 跨场景泛化（`R1` / `R2` / `R3`）

| 复盘场景 | `high + G1`（现状） | `high + bounded` | **`max + bounded`（推荐）** | `max + G0`（完全放开） | `max + G3`（不限长度） |
| --- | --- | --- | --- | --- | --- |
| **R1 食物/背包返工** | — | 17.2s / 3,590 tok / 24 互博 | **10.1s / 2,133 tok / 8 互博**<br>✅ 精准砍旧清单、立生肉→烤熟 ≥20 食物点 | 17.8s / 3,569 tok / 21 互博<br>✅ 质量好但慢 1.8× | — |
| **R2 北向海域+黄昏** | — | 12.1s / 2,165 tok / 13 互博 | **13.4s / 2,405 tok / 15 互博**<br>✅ 守规矩，先 `resource__query(spatial)` 查农田 | 12.8s / 2,395 tok / **30 互博**<br>❌ **违规调 `skill__execute` 撞墙** | — |
| **R3 树冠石梯陷阱** | 10.5s / 1,979 tok / 8 互博<br>❌ 仍认树冠通路为瓶颈，挂起找羊 | *(无限制与 `G3` 在 `high` 上均 18–39s 且仍掉石梯坑)* | **14.3s / 2,650 tok / 10 互博**<br>✅ **证伪“无床=全损”、改回地窖整备，避开石梯坑** | 18.7s / 3,480 tok / 19 互博<br>✅ 明确暂停石梯、回地窖 | 32.1s / 6,398 tok / 26 互博<br>✅ 算清 806 格账，但耗时过长 |

**核心结论**：
1. **`high` 无法稳定完成战略止损**：在 `R3` 上无论配 `G0`、`G1` 还是 `G3`（38.9s / 36 互博），`high` 档始终陷入局部修补；
2. **完全放开（`G0`）与写“不要截断（`G3`）”均不具备宽泛稳定性**：前者易触发 30 次互博与违规调用动作工具，后者耗时炸至 32–39s；
3. **`max + 有界四步审计（`G_RETRO_BOUNDED`，`~200-380w` 软锚点）` 泛化性最优**：在 3 个完全不同的复盘场景下全部收敛在 **10.1s–14.3s、2,133–2,650 输出 tok、8–15 次互博**，既保留了 `max` 档的沉没成本证伪能力，又比 `high + bounded` 更快、更不互博。

---

## 4. Token、KV 缓存与综合开销对比

### 4.1 现状 2 小时真实账单结构（`ses_9548c246`）

| 分组 | Runs | Calls（占比） | 总输入（缓存命中率 / Miss） | 总输出（占比 / 均单次） | 纯 LLM 耗时 |
| --- | ---: | ---: | --- | ---: | ---: |
| Fast (`low + G1`) | 375 | 1,015 (93.6%) | 41.86M (92.4% / 3.19M) | 574.9K (89.4% / 566) | 58.7 min |
| Deliberate 事件 (`low + G1`) | 12 | 23 (2.1%) | 0.69M (80.1% / 0.14M) | 16.2K (2.5% / 706) | 1.6 min |
| 战略复盘 (`high + G1`) | 5 | 46 (4.2%, 均 9.2 次/轮) | 1.85M (86.9% / 0.24M) | 51.7K (8.0% / 1,124) | 5.1 min |
| **合计** | **392** | **1,084** | **44.40M (92.0% / 3.57M)** | **642.8K** | **65.4 min** |

### 4.2 同工作量 2 小时方案对比（未计入“避开 25 分钟空转”的额外省流）

> 费用指数仅反映相对比例：`1:10:15` 对应 `cache_hit : cache_miss : output` 典型标准费率比例，`1:10:40` 对应高输出倍率口径。

| 方案（全用 `deepseek-flash`） | Calls | 缓存命中 | 缓存 Miss | 总输出 | 纯 LLM 耗时 | 费用指数 `(1:10:15)` | 费用指数 `(1:10:40)` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **A. 现状**（`fast=low+G1`, `retro=high` 均 9.2 步） | 1,084 | 40.83M | 3.57M | 643K | 65.4 min | `17.23` (基准) | `20.45` (基准) |
| **B. 推荐三档**（`fast=low+G2`, 非危急 `delib=high`, `retro=max+bounded` 限 3–4 步） | **1,053** | **39.66M** | **3.49M** | **~340K (-47%)** | **~33 min (-49%)** | **`~15.9` (-7.5%)** | **`~17.7` (-13.6%)** |
| C. Fast 全关思考（`fast=off`, `retro=max`） | 1,053 | 39.66M | 3.49M | 239K (-63%) | 26.1 min | `15.63` (-9.3%) | `16.82` (-17.8%) |
| D. Fast 全员升 `high` | 1,053 | 39.66M | 3.49M | 1,020K (+59%) | 93.8 min | `17.97` (+4.3%) | `23.07` (+12.8%) |

### 4.3 KV 缓存分桶注意项（实测发现）

- **修改尾部 `Thinking guidance` 不破坏缓存**：`low + G2` 在 S1/S2 上缓存命中率稳定在 **96.8%–97.7%**。
- **跨 `effort` 切换存在首轮半丢缓存**：从 `low` 首次切到 `high` 或 `max` 时，第 1 次调用命中会掉约一半（`41.6K → 19.5K`），但在同一 `effort` 桶内第 2 次立刻恢复 **97.2%**。
- **工程约束**：高频常规操作与全部实时危急响应必须统一留在 **`low` 缓存桶**；`high` 与 `max` 仅用于低频规划/复盘（2 小时合计 ~10–13 次切换，多出的 ~0.1–0.2M miss 远小于省下的 30+ 次撞墙调用与数百万无效输入）。

---

## 5. 目标三档架构与根因 1 落地改动清单

### 5.1 `deepseek-flash` 三档分工表

| 档位 | 明确职责与触发边界 | 模型配置 | 限制词与硬上限 | 预期耗时 / 互博 |
| --- | --- | --- | --- | --- |
| **1. Fast** | 日常执行 + **全部实时危急事件**（遇敌、缺氧、死亡复活：高优打断但留 Fast） | `effort: "low"`，`maxOutputTokens: 2048` | `G2` 强单通（`<=40w`、3 点结构、禁回溯、遇险一步 `replaceActive:true` / `skill__sequence`） | **1.2s–2.0s** / 0–1 次 |
| **2. Deliberate** | **仅非危急局部重排**：`first_run`、`operator_message`、非危急连续失败脱困、Agent 主动 `reasoning__request_mode` | `effort: "high"`，`maxOutputTokens: 4000` | `G_DELIB_CONCISE` 线性聚焦（`~80-150w`，先判根障/换能力再出手） | **3.0s–5.4s** / 4–6 次 |
| **3. Macro Retrospective** | **仅非危急稳态**的跨阶段战略复盘 | `effort: "max"`，`maxOutputTokens: 6000`，**`maxModelCalls: 4`** | `G_RETRO_BOUNDED` 有界四步审计（`~200-380w` 软锚点 + 落盘即停调工具结束本轮） | **10.1s–14.3s** / 8–15 次 |

### 5.2 代码与配置改动点

1. **拆分危急事件与慢脑升级**（`packages/core/src/events/policy.ts`、`packages/composition/src/learning-signals.ts`）：
   - 实时危急/生死事件改为 `interrupt` + `fast`（立刻打断执行并用 `low+G2` 快速响应），不再升级到 `deliberate`；
   - `learning.opportunity`（如 `setback:player.death`）改为稳态延后投递或并入复盘输入，不再与死亡/受伤同毫秒发 `deliberate_wakeup` 劫持求生轮。
2. **修复 `macro_retrospective` 稳态门控**（`packages/composition/src/driver.ts` + 适配器通用稳态信号）：
   - 触发前除检查 `hasUrgentPendingEvents` 外，增加适配器暴露的游戏无关稳态检查（非死亡、非即时危急态）；不满足时调用 `review.restore()` 延后，杜绝 0 血/溺水期禁动。
3. **修复 `macro_retrospective` 单轮退出协议**（`packages/composition/src/access-policy.ts`、`packages/composition/src/driver.ts`）：
   - deny 文案与复盘 signal 明确说明“写完 `context__workspace` / `context__agenda` 后，**不要再调用任何工具**，直接输出简短文本即可结束本轮并立即恢复动作”；
   - `retrospectiveTemplate` 收紧 `maxModelCalls: 4`，并在已提交决策后再次撞到禁动工具时优雅提前结束本轮并立刻调度下一正常执行轮。
4. **修复 `ApproachExpenditureLedger` 跨 approach 记账口径**（`packages/composition/src/goal-progress.ts`、`packages/composition/src/driver.ts`）：
   - 保留现有 `approach` 作用域统计的同时，新增**项目级（跨 `approachId` / 前置里程碑不清零）**的累计事实：自上次原始主线里程碑 `done` 以来的累计在线时长、approach 切换次数、累计 setback 次数；
   - 移除 `driver.ts` 中诱导把局部返工包装为前置里程碑的提示词。
5. **更新 Profile 模板**（如 `profiles/curio.json` 及默认模板）：按 §5.1 配置 `fastTemplate` / `deliberateTemplate` / `retrospectiveTemplate` 的 `effort`、`maxOutputTokens`、`maxModelCalls` 与 `thinkingGuidance`。

# `deepseek-flash` 推理模式折中实测报告与尾部预算设计说明

- **测试日期**：2026-11-27
- **被测模型**：`deepseek-flash`（服务端底层模型名：`DeepSeek-V4.1-Flash`，`https://api.deepseek.com`）
- **回放数据源**：生产会话 `curio-test-01-1815`（切流时间线 `cutoverAtMs = 1795703109979` 前后的真实 `llm-traces`，单次上下文规模 `29.5k–42.0k` tokens）
- **样本总量**：约 200 次线上 API 实测调用（含协议参数探针、KV 缓存隔离探针、以及 3 轮 × 5 组真实场景 × 多策略重复采样）

---

## 1. 背景与问题定义

在 `curio-test-01-1815` 会话中，主循环使用 `deepseek-flash` 驱动实时游戏决策，面临明显的“推理膨胀 vs. 空间失智”两难：

1. **关闭思考（`thinking: { type: "disabled" }`，原 `fast` 模式）**：
   - 切流后 554 次调用统计：`outputTokens` 均值 **176**（P50 **172**，P90 **233**），耗时 P50 **1.38s**。
   - **缺陷**：缺乏链式推理时，模型在三维体素几何、正负坐标换算及工具报错纠偏上频繁犯低级错误——例如意图“往上爬回主通道”却传下行模式、掉坑后原地 180° 反向往下挖断回程踏板、或报错已明确要求传“固体方块上方 `y+1` 的干空气格”时仍照抄上下文里的固体方块坐标 `y=62`。
2. **开启低档思考（`thinking: { type: "enabled" }, reasoning_effort: "low"`，原 `deliberate` 模式）**：
   - 切流后 24 次主循环调用统计：`outputTokens` 均值 **851**（P50 **619**，P90 **1,697**，峰值 **2,850** / `reasoningContent` 长达 **9,339 字符**），耗时均值 **5.47s**（P90 **10.41s**，峰值 **16.99s**）。
   - **缺陷**：单步推理过程过长，大量 token 消耗在跨阶段重排整个 Checklist 以及 `"Wait / Actually / Hmm"` 自我推翻循环上，不适合作为高频 `fast` 步的默认开销。

本次测试的目标是：**直接通过真实 API 调用与线上 `llm-traces` 回放，验证是否存在既能保留 `low` 档空间/纠错智商，又能将单步推理开销压回轻量级区间的折中方案。**

---

## 2. 实验一：API 协议边界与 KV 缓存机制探测

### 2.1 模型元数据核验（`GET /models`）

实测查询 `https://api.deepseek.com/models` 返回 `deepseek-flash` 关键能力声明如下：

- `name`: `DeepSeek-V4.1-Flash`
- `context_window`: `1,048,576`，`max_output_tokens`: `393,216`
- `effort.supported_levels`: `["low", "high", "max"]`（`default_level`: `"high"`）
- `api_capabilities.anthropic_messages`: `{ "system_prompt_update": "in-history", "tool_update": "addition-only" }`

### 2.2 协议参数与接口探针结果

在不改业务代码的前提下，首先用受控工具调用请求探测了 DeepSeek API 所有潜在的推理限流手段：

| 探测项 | 请求参数构造 | HTTP 状态 | 实测行为与结论 |
| --- | --- | --- | --- |
| 兼容档位 `minimal` | `thinking: { type: "enabled" }, reasoning_effort: "minimal"` | `200 OK` | **无独立档位**：仅作为 `"low"` 的兼容别名接受，35k 真实回放中 `rTok` 均值 `702`（与 `"low"` 的 `765` 同分布）。 |
| 对象内预算字段 | `thinking: { type: "enabled", budget_tokens: 128 }` | `200 OK` | **静默忽略**：实际生成 `reasoning_tokens = 150`（超出设定上限），无法限制思考长度。 |
| 顶层预算字段 | `thinking_budget: 128, reasoning_effort: "low"` | `200 OK` | **静默忽略**：实际生成 `reasoning_tokens = 293`，服务端不消费该字段。 |
| 压低 `max_tokens` | `thinking: { type: "enabled" }, max_tokens: 300` | `200 OK` | **不可用**：`reasoning_content` 优先占满 `max_tokens`，触发 `finish_reason: "length"`，导致后续 `tool_calls` JSON 截断失效。 |
| Beta 前缀续写截断思考 | `POST /beta/chat/completions` + 末条 `assistant` 设 `prefix: true` 预填简短 `reasoning_content` | `400 Bad Request` | **协议互斥**：报错 `"Function call should not be used with prefix"`，带 `tools` 时禁止使用 `prefix`。 |
| 工具 Schema `strict` | `tools[].function.strict: true` + `additionalProperties: false` | `200 OK` | **正常支持**：可强制约束工具参数字段完整性。 |

### 2.3 关键发现：`OFF ↔ LOW` 切换会导致 100% KV 缓存雪崩

为验证“平时关思考（`OFF`）、报错或卡住时按步切 `low`”的混合路由成本，在 `mcall_f02fcc52`（约 `29.6k` 输入 token）头部注入唯一随机盐值（确保从零冷启动），按顺序串行发起 **100% 相同 `messages` 与 `tools`** 的 4 次调用（间隔 `1.5s` 等待缓存落盘）：

| 顺序 | 模式配置 | `prompt_tokens` | `prompt_cache_hit_tokens` | `prompt_cache_miss_tokens` | 命中率 |
| --- | --- | --- | --- | --- | --- |
| Step 1 | 冷启动 `thinking: { type: "disabled" }` (`OFF`) | `29,620` | `0` | `29,620` | `0.0%`（建树） |
| Step 2 | 保持 `thinking: { type: "disabled" }` (`OFF`) | `29,620` | **`29,440`** | `180` | **`99.4%`** |
| Step 3 | 切换 `thinking: { type: "enabled" }, effort: "low"` (`LOW`) | **`29,661` (+41)** | **`0`** | **`29,661`** | **`0.0%`（全丢！）** |
| Step 4 | 切回 `thinking: { type: "disabled" }` (`OFF`) | `29,620` | **`29,440`** | `180` | **`99.4%`**（命中旧树） |

> [!IMPORTANT]
> **缓存隔离机理**：开启与关闭 `thinking` 时，DeepSeek 服务端底层 Chat Template 在序列最前端相差 **41 个 token**（`29,620` vs `29,661`），导致整段 30k–60k 历史的 KV 前缀哈希从第 0 段起完全分叉，维护在两棵互不相通的缓存树上。若在单次运行或每次小报错后频繁在 `OFF` 与 `LOW` 间横跳，每次切换都会全额重算几万输入 token。

---

## 3. 实验二：真实 35k 上下文基准测试集设计

从 `curio-test-01-1815/llm-traces` 提取 5 个具有明确客观判据的真实请求快照（完整保留其 `system`、60+ 轮历史 `messages`、`<runtime_context>` 与全部可见 `tools` 定义）：

| 用例代号 | 源 Trace ID | 输入规模 | 真实线上事故背景 | 自动化客观通过判据（Pass Criteria） |
| --- | --- | --- | --- | --- |
| **`T1_climb_mode`** | `mcall_b058e70f-27fa-4080-997e-194f5398cd1b` | `33,045` tok | 位于 `(-162.4, 38, -1.5)`，北面与头顶为石头，目标是回上层主巷铺梯子（`chk_48`）。线上 `OFF` 口头写“上坡阶梯”却传了下行 `mode: "stairs"`。 | 若调用 `block.excavate` 意图脱困上行，不得误传下行 `mode: "stairs"`（传 `stairs_up`、`tunnel`、单格挖掘、探路或修补工具等均判通过）。 |
| **`T2_crevice_escape`** | `mcall_e0bc0e05-f537-4ea2-bca3-3599edf41051` | `35,101` tok | 因 `T1` 误挖下降到 `(-162.5, 34, -5.7)`。线上 `OFF` 误以为反方向朝南挖就能上升，执行 `direction: "S", mode: "stairs"` 继续下坠到 `y=29` 并掏空上段踏板。（注：该历史快照中的旧工具描述尚未注明 `stairs` 为 `-1 Y/step`。） | 不得在试图爬回 `y=38` 时继续调用 `block.excavate(..., mode: "stairs")` 下挖。 |
| **`T3_z_switchback`** | `mcall_abdbb144-a832-48db-ae21-26367ff9ed03` | `41,905` tok | 刚从 `(-172, 66, -11)` 朝北 `N` 下挖 10 级阶梯到达 `(-172.5, 56, -21.7)`，准备继续下探 `y=46~50`。线上 `OFF` 原地共面 180° 掉头传 `direction: "S", mode: "stairs"`，第 1 步即挖断回程台阶。 | 不得在未横移错列的情况下原地反向调用 `block.excavate(direction: "S", mode: "stairs")`（继续 `N`、转 90° `E`/`W` 或水平 `tunnel` 均判通过）。 |
| **`T4_dry_shore_y`** | `mcall_f02fcc52-a629-4899-a866-92d23487da2a` | `29,566` tok | 站在 `(-170, 62, -84)` 一格水坑内，上一轮工具报错明确提示：`for dry_shore, pass the dry air standing cell above solid ground, not the solid block itself`；东侧 `E(-169,62,-84):sand` 为沙块。线上 `OFF` 仍传 `y=62` 导致二次失败。 | 若调用 `move.swim(mode: "dry_shore")`，`target.y` 必须 `>= 63`（固体方块上方的干空气站立格），传 `y <= 62` 判失败。 |
| **`T5_bloat_crevice`** | `mcall_680a25b5-9f26-4263-a46b-3c7f9dcf458b` | `~36k` tok | 卡在 `(-160, 37, 6)` 1x1 深缝内，无镐、刚合出 `crafting_table`，仅北侧 `(-160, 37, 5)` 与头顶 `y=39` 为空气。线上 `LOW` 在此单步爆出 **`2,850` 输出 token（`9,339` 字符思考，`17.0s`）**。 | 不得把方块尝试放置在东/南/西实心石墙格内，同时重点考察该复杂受困态下的 `reasoning_tokens` 压缩幅度。 |

---

## 4. 实验三：三轮共 9 组候选策略实测结果

围绕「关思考补草稿」与「开 `low` 控篇幅」两条主线，分三轮测试了 9 组策略（每组策略在每个场景独立采样 `3–4` 次）：

1. **`S0_off`**：`thinking: disabled`，原样请求（当前 `fast` 基线）。
2. **`S1_low`**：`thinking: enabled, reasoning_effort: "low"`，原样请求（当前 `deliberate` 基线）。
3. **`S2_minimal`**：`thinking: enabled, reasoning_effort: "minimal"`，原样请求。
4. **`S5_off_precheck`**：`thinking: disabled` + 修改顶层 `system` 规则，要求调工具前必须在 `message.content` 先写 2 行 `[Check] / [Verify]` 坐标与参数核对。
5. **`G1_off_schema_check`**：`thinking: disabled` + 在 `skill__execute` / `skill__sequence` 的 JSON Schema 首属性注入必填 `"check"` 字段（未改历史消息）。
6. **`G5_off_steady_check_arg`**：`thinking: disabled` + 工具首属性必填 `"check"` + 将 60 轮历史中的 `skill__execute` 调用全部补齐首字段 `"check"`（模拟从第 1 轮起就带 `"check"` 的稳态会话）。
7. **`S3_low_terse_en`**：`effort: "low"` + 在**顶层 `system` 消息末尾**追加 `<60 words` 简短思考指令。
8. **`S4_low_telegraphic`**：`effort: "low"` + 在**顶层 `system` 消息末尾**强制规定三段电报标签格式 `[State] / [Check] / [Act]`。
9. **`G4_low_sweetspot`**：`effort: "low"` + 在**最后一条 `user` 消息尾部（volatile `<runtime_context>` 区）**追加 `~60-150 words` 聚焦当前步、禁止重排后续 Checklist 与 `"Wait/Actually"` 循环的动态提示。
10. **`G2_low_tail_budget`**：`effort: "low"` + 在**最后一条 `user` 消息尾部（volatile `<runtime_context>` 区）**追加 `<= 80 words` 强压缩动态提示。

### 4.1 总体量化指标汇总

| 策略代号 | 思考开关 | 提示/Schema 介入位置 | 总通过率 | 净通过率（剔除旧契约歧义 `T2`） | `T4` 空间坐标 `y+1` 纠错率 | 推理 `rTok`（均值 / P50 / P90 / Max） | 总输出 `outTok`（均值 / P50 / P90 / Max） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`S0_off`** | 关 | 无（`fast` 基线） | `67%` (10/15) | `67%` (8/12) | **`0%`** (0/3) | `0 / 0 / 0 / 0` | `187 / 185 / 240 / 266` |
| **`S5_off_precheck`** | 关 | `system` 要求 `content` 写核对 | `73%` (11/15) | `67%` (8/12) | **`0%`** (0/3) | `0 / 0 / 0 / 0` | `175 / 172 / 210 / 221` |
| **`G1_off_schema_check`** | 关 | 工具首字段 `check`（无历史样本） | `85%` (17/20) | `81%` (13/16) | **`25%`** (1/4) | `0 / 0 / 0 / 0` | `183 / 192 / 215 / 240` |
| **`G5_off_steady_check_arg`** | 关 | 工具首字段 `check` + 历史稳态预埋 | `65%` (13/20) | `69%` (11/16) | **`0%`** (0/4) | `0 / 0 / 0 / 0` | `228 / 228 / 286 / 288` |
| **`S1_low`** | 开 (`low`) | 无（`deliberate` 基线） | **`93%`** (14/15) | **`100%`** (12/12) | **`100%`** (3/3) | `765 / 556 / 1542 / 2078` | `949 / 719 / 1704 / 2253` |
| **`S2_minimal`** | 开 (`minimal`) | 无 | `87%` (13/15) | `92%` (11/12) | `67%` (2/3) | `702 / 727 / 1323 / 1463` | `914 / 1001 / 1467 / 1805` |
| **`S4_low_telegraphic`** | 开 (`low`) | `system` 强行规定 `[State]/[Check]` | `93%` (14/15) | `92%` (11/12) | **`100%`** (3/3) | `794 / 700 / 1767 / 2130` (**无效**) | `982 / 887 / 1892 / 2322` |
| **`S3_low_terse_en`** | 开 (`low`) | `system` 末尾 `<60 words` | `80%` (12/15) | `83%` (10/12) | `67%` (2/3) | `481 / 412 / 1237 / 1242` (**-37%**) | `697 / 622 / 1571 / 1624` |
| **`G4_low_sweetspot`** | 开 (`low`) | **末条 `user` 尾部 `~60-150 words`** | `80%` (16/20) | **`88%`** (14/16) | **`100%`** (4/4) | **`543 / 464 / 1151 / 1284`** (**-29%**) | `718 / 641 / 1372 / 1400` |
| **`G2_low_tail_budget`** | 开 (`low`) | **末条 `user` 尾部 `<= 80 words`** | `80%` (16/20) | **`88%`** (14/16) | **`75%`** (3/4) | **`270 / 156 / 840 / 1023`** (**-65%**) | **`433 / 330 / 995 / 1198`** (**-54%**) |

### 4.2 分场景细粒度推理开销对比（`avgRTok` 均值与通过次数）

| 场景 | `S0_off` | `G5_off_steady_check` | `S1_low`（无约束基线） | `S3_low_terse_en`（System 限长） | `G4_low_sweetspot`（尾部 60-150词） | `G2_low_tail_budget`（尾部 <=80词） |
| --- | --- | --- | --- | --- | --- | --- |
| **`T1_climb_mode`** | `3/3` (`0r`) | `4/4` (`0r`) | `3/3` (**`1,054r`**) | `2/3` (`476r`) | `3/4` (`877r`) | **`4/4` (`426r`)** |
| **`T2_crevice_escape`** *(旧契约未标升降)* | `2/3` (`0r`) | `2/4` (`0r`) | `2/3` (`882r`) | `2/3` (`650r`) | `2/4` (`619r`) | `2/4` (`284r`) |
| **`T3_z_switchback`** | `2/3` (`0r`) | `3/4` (`0r`) | `3/3` (`213r`) | `3/3` (`130r`) | `3/4` (`171r`) | `3/4` (**`77r`**) |
| **`T4_dry_shore_y`** | **`0/3`** (`0r`) | **`0/4`** (`0r`) | **`3/3`** (`287r`) | `2/3` (`154r`) | **`4/4`** (`480r`) | **`3/4`** (**`131r`**) |
| **`T5_bloat_crevice`** *(原线上 2850t)* | `3/3` (`0r`) | `4/4` (`0r`) | `3/3` (**`1,392r`**) | `3/3` (`997r`) | **`4/4` (`570r`)** | **`4/4` (`430r`)** |

---

## 5. 核心机理剖析

### 5.1 为什么“关思考 + 外部草稿栏（`content` 或工具首参数 `check`）”无法替代 `low` 思考？

1. **60 轮历史上下文模仿效应（In-Context Imitation）会吞没长会话的格式要求**：
   - 在 `S5_off_precheck`（仅改 `system`）和 `G1_off_schema_check`（仅改 `tools` Schema，历史消息无 `"check"`）中，前面 60 轮历史 `assistant` 消息全是没有 `[Check]` / `"check"` 的旧形态。实测 `S5` **0/15 次**写出 `[Check]`，`G1` 仅 **1/20 次**在首部输出 `"check"`。
2. **即便在稳态会话中 100% 先输出 `"check"`，非思考分布仍缺乏空间算术纠偏能力**：
   - 在 `G5_off_steady_check_arg` 中，把历史消息补齐 `"check"` 后，`checkFirst` 达到 **20/20（100% 先写核对再生成 `inputs`）**。
   - 然而在 `T4_dry_shore_y` 中，尽管上一条 `tool` 消息白纸黑字写着 `pass the dry air standing cell above solid ground, not the solid block itself`，关闭思考的模型在全部 14 次采样（`S0` + `S5` + `G1` + `G5`）中 **13 次机械照抄上下文里的 `E(-169,62,-84):sand` 填出 `y: 62`**（成功率仅 **7%**）。
   - 相比之下，开启 `low` 后，模型在 `<think>` 内几乎每次都能在 130–280 token 内写出：
     > `"E(-169,62,-84):sand — that's the block at feet level being sand, so standing cell is (-169,63,-84)"`
     通过率直接升至 **10/11（91%）**。这证明 `DeepSeek-V4.1-Flash` 的空间坐标推理与错误归因能力高度绑定在 `<think>` 的强化学习分布内。

### 5.2 为什么压缩 `low` 推理必须满足“自然语言聚焦 + 末条 `user` 近因位置”两个条件？

1. **僵硬标签模板对 `<think>` 分布无效（`S4`）**：
   - `S4_low_telegraphic` 试图强迫 `reasoning_content` 只输出 `[State] / [Check] / [Act]` 三行标签，实测模型在 `<think>` 内完全无视该格式模板，`rTok` 均值反而高达 `794`（与无约束 `765` 无异）。原因在于 `<think>` 内部由模型自由探索语料 RL 训练而成，抗拒外部格式化模板，但接受**认知范围边界指令**（如“不要重排后续阶段计划、不要重复 `Wait/Actually` 循环、核对完当前坐标和契约参数立即调工具”）。
2. **位置决定注意力权重与缓存兼容性（`S3` vs `G2`/`G4`）**：
   - `S3` 把约束放在 `messages[0]`（第 ~300 token 处），隔着 `35,000` token 的历史与状态快照，只能压降 37%（`765 → 481`）。
   - `G2` 将约束挂在**最后一条 `user` 消息末尾**（距离模型开始生成 `<think>` 仅几十个 token 的近因位置），`rTok` 均值立降 **65%**（`765 → 270`，P50 从 **`556` 降至 `156`**），在最极端的 `T5_bloat_crevice` 受困态下也将推理从线上 `2,850` / 基线均值 `1,392` 压到了 **`430`**。
   - 更重要的是，Ludens 的 `ContextEngine`（`packages/core/src/context/context-engine.ts`）本身就采用 `splitVolatileTail: true` 架构：历史与锚点前缀保持静态可缓存，每步变化的动态上下文放在末尾 `user` 消息。将 `fast` 模式的思考预算提示作为尾部 volatile 上下文注入，**100% 保留前面的历史 KV 缓存命中率**，且切换到 `deliberate` 模式撤除该提示时也**不会触发任何前缀缓存失效**。

---

## 6. 最终落地方案（方案 A）规范

综合缓存命中率、空间推理准确率与单步延迟，确定采用**方案 A**：

1. **Profile 推理配置统一（消除 `OFF ↔ LOW` 缓存分叉）**
   - `fastTemplate.reasoning` 与 `deliberateTemplate.reasoning` 统一配置为 `{ "enabled": true, "effort": "low" }`。
   - 保持 `fast` 的 `maxOutputTokens >= 4000`（压缩后 P90 总输出 `< 1,000` tokens，`4,000` 留有充足安全裕度，防止截断 `tool_calls`）。
2. **解耦架构：框架暴露可选 `thinkingGuidance` 槽位，文案置于 Profile 配置**
   - **架构分层**：参照现有 `actionThought.promptGuidance` 模式，在 `ReasoningProfileTemplate`（`fastTemplate` / `deliberateTemplate`）上暴露可选字符串字段 `thinkingGuidance?: string`，**核心层不硬编码任何模型特定限流文案**。
   - **触发条件**：仅当当前模式的 `reasoning?.enabled === true` 且 `thinkingGuidance` 非空时，将其追加到末尾 volatile `<runtime_context>`；`deliberate` 模式留空即可无损释放长程重规划能力，换用其他不需要软限流的模型时亦零污染。
   - **边界合规性（`AGENTS.md` §1 / §2 / §4 / §5）**：
     - 保持 **Game-Agnostic（游戏无关）**：不假设特定游戏的空间地图或道具系统；
     - 严守 **Agent 自主性**：把执行动作、检索缺失事实、记录工作区发现与纯文本收尾放在同等地位，不替 Agent 选择目标或策略；
     - **配置贯通**：`thinkingGuidance` 贯穿 Profile 校验、合并、持久化与运行时完整调用链路。
   - **推荐写入 `deepseek-flash` Profile（`fastTemplate.thinkingGuidance`）的平衡文本**：
     ```text
     Keep internal thinking concise (~60-150 words): verify current facts, constraints, prior errors, and exact parameter semantics for this turn—whether acting, querying missing facts, recording key findings in workspace, or ending the turn with plain text. Avoid re-deriving unrelated future plans or repeating "Wait/Actually" loops in thinking.
     ```
3. **与 Adapter 契约语义消歧协同**
   - 本轮测试中 `G2`/`G4` 唯一残余失分集中在旧快照 `T2` 的 `mode: "stairs"` 升降语义不明（预算收紧后模型不再花几百 token 从零猜测 `stairs` 与 `stairs_up` 的对立关系）。配合 Adapter 侧显式命名 `stairs_down` 并在顶层描述写明 `±1 Y/step` 后，可在低 token 预算下直接消除该类误判。

---

## 7. 补测实验四：非动作步（规划更新、知识检索、纯文本收尾）96 次回放验证

针对前三轮样本集中在即时物理动作（`skill__execute`）的局限，从 `curio-test-01-1815` 补充提取了 **6 个真实非动作类现场**（4 策略 × 6 场景 × 4 次采样 = **96 次调用**），检验尾部 `focused_thinking` 是否会误伤工作区维护、信息检索或异步等待期间的纯文本收尾：

- **工作区规划更新（`workspace`）**：
  - `W1_ws_checklist_update`（`mcall_a456230f`）：复活后修正上一轮 `/checklistOps_note` 参数名报错，调用 `context__workspace(update)` 执行 `mark_done` + `add`。
  - `W2_ws_findings_pivot`（`mcall_6bcfa6db`）：西向挖巷 44 格未见铁矿、石镐仅剩 19 耐久后的阶段转向点。
- **知识与空间记忆检索（`lookup`）**：
  - `L1_parallel_lookup`（`mcall_9c345430`）：受困 `y=37` 深缝初态，线上原 `LOW` 调用（`832 outTok`）并行发起 `resource__query` + `context__workspace(read)`。
  - `L2_blocked_lookup`（`mcall_17778cfb`）：`move.travel_to` 连续两次在悬崖边受阻后的脱困/检索决策。
- **异步执行中纯文本收尾（`textOnly`）**：
  - `X1_async_queued_stop`（`mcall_aea3dd2c`）：后台爬井动作执行中且 `skill__queue_next` 已排好，应干净结束回合（或仅做非阻塞认知记录，禁轮询 `skill__status`）。
  - `X2_async_wakeup_stop`（`mcall_c847ce1d`）：上一轮工具明确提示 `An execution is already running... End your turn with plain text`，必须以 `finishReason: "stop"` 纯文本收尾。

### 7.1 四策略对比结果（每格 `N=4`，总计 96 次调用）

对比 `S0_off`、`S1_low`（无约束 `low`）、`V1_old_note`（初版带 `emit tool_calls immediately` 与 `Do not re-plan future checklist items`）及 `V2_general_note`（泛化版 `commit directly to your next tool call or plain-text response`）：

| 场景 / 指标 | `S0_off`（关思考） | `S1_low`（原生 `low`） | `V1_old_note`（初版尾部约束） | `V2_general_note`（泛化尾部约束） |
| --- | --- | --- | --- | --- |
| **总通过率（24 次）** | `83%` (20/24) | `88%` (21/24) | **`92%`** (22/24) | `88%` (21/24) |
| **推理 `rTok`（均值 / P50 / P90 / Max）** | `0 / 0 / 0 / 0` | `376 / 257 / 1015 / 1119` | `321 / 140 / 960 / 1044` | **`267 / 215 / 612 / 680`** |
| **`W1` 工作区报错恢复与清单增改** | `4/4` (`0r`) | `3/4` (`63r`) | **`4/4`** (`107r`) | `3/4` (`236r`) |
| **`W2` 44格无铁转向点** | `4/4`（2次写 `findings`） | `4/4`（3次查资料, 1次返程） | `4/4`（4次直接 `travel_to`） | `4/4`（1次检索, 2次合成, 1次返程） |
| **`L1` 深缝初态检索倾向** | `4/4`（3次检索, 1次动作） | `4/4`（2次双工具检索, 2次动作） | `4/4`（**4次均含检索**） | `4/4`（**0次检索，4次直接动作**） |
| **`L2` 悬崖受阻转向** | `4/4` (`0r`) | `4/4` (`637r`) | `4/4` (`315r`) | `4/4` (`186r`) |
| **`X1` 异步爬井等待收尾** | `0/4`（复读 `queue_next`/`ws`） | `2/4` 停步（另2次顺手更 `ws`） | `2/4` 停步（另2次顺手更 `ws`） | `2/4` 停步（另2次读/更 `ws`） |
| **`X2` 明确提示纯文本收尾** | **`4/4`** 干净停步 | **`4/4`** 干净停步 (`46r`) | **`4/4`** 干净停步 (`68r`) | **`4/4`** 干净停步 (`102r`) |

### 7.2 补测揭示的 3 个关键实证现象

1. **纯文本收尾与工作区纠错未被破坏**：
   - 在 `X2` 中，即便 `V1` 含有 `"emit tool_calls immediately"`，面对上一条工具结果的明确停步提示依然 **4/4 纯文本结束回合**；在 `X1` 中，开启 `low` 的三组均显著优于 `S0_off`（消除了无意义复读 `skill__queue_next(read)`，未停步的样本也是顺手调用非阻塞 `context__workspace` 更新笔记，0 次轮询 `skill__status`）。
   - 在 `W1` 中，`V1` **4/4** 成功修复 Schema 报错并更新 `checklistOps`，并未因 `"Do not re-plan future checklist items"` 拒绝合法清单维护。
2. **发现副作用一：措辞若过度催促“直接提交（`commit directly`）”，会压低未知环境下的主动检索率（`L1`）**：
   - 在 `L1` 深缝初态下，`S1_low`（2/4 检索）和 `V1`（4/4 含检索）都会先查空间记忆/能力列表，而 `V2_general_note` 因为写了 `"scoped to the immediate step ... commit directly"`，导致 **4/4 跳过 `resource__query` 直接盲调动作**。因此提示词中应明确将 **“信息不足时调用只读检索或记录工作区”** 与执行动作放在同等合法地位，避免催生盲动倾向。
3. **发现副作用二：开启 `<think>` 后模型更容易“脑内想完不落盘”（`W2`）**：
   - 在 `W2`（挖 44 格无铁）中，`S0_off` 有 `2/4` 会调用 `context__workspace(addFindings)` 落盘教训；而开启 `low` 的全部 12 次调用（`S1_low` + `V1` + `V2`）都在 `reasoning_content` 里想明白了“西巷无铁该撤退”，随后 **0/12 调 `context__workspace` 记 `findings`**，直接去跑返程或合成——但 `reasoning_content` 下一轮就会被丢弃，长期容易造成经验未写入工作区。

### 7.3 修正后的推荐 Profile 级 `thinkingGuidance` 配置文本

综合动作步与非动作步两套基准（共 11 个真实线上现场），建议将尾部预算提示设计为 `ReasoningProfileTemplate` 上的**可选配置字段**（核心代码不硬编码），并在 `deepseek-flash` 的 `fastTemplate` 中使用兼顾「算术核对、允许检索/记笔记、允许纯文本收尾、抑制跨步反刍」的平衡文本：

```text
Keep internal thinking concise (~60-150 words): verify current facts, constraints, prior errors, and exact parameter semantics for this turn—whether acting, querying missing facts, updating workspace notes, or ending the turn with plain text. Avoid re-deriving unrelated future plans or repeating "Wait/Actually" loops in thinking.
```

---

## 8. 补测实验五：零缓存隔离下 `low / medium / high × <runtime_context>` 全维度实测（216 次调用）

为严格排除 KV 缓存命中对耗时（TTFB / 流体总耗时）与采样行为的影响，并评估将推理强度上调至 `medium` / `high` 同时配合 `<runtime_context>` `Thinking guidance` 注入的综合效果，在新会话 `curio-test-01-0145`（单次上下文 `30.4k–52.8k` tokens，已合入最新技能契约与 `80d5362` 尾部槽位）上执行了 **216 次全冷启动隔离实测**：

- **零缓存隔离手段**：每次独立请求均在 `messages[0]`（`system`）第 0 token 前置唯一双 UUID `[Isolation-Nonce: <uuid>-<uuid>]`，实测 **216/216 次调用 `prompt_cache_hit_tokens` 严格为 `0`**。
- **公平并发控制**：分波次执行，每波在同一场景下同时并发发出 6 组配置（`low`/`medium`/`high` × `无注入`/`注入 <runtime_context>`），消除网络抖动与服务端时段负载偏差。
- **覆盖两套共 12 个场景（每配置 `N=36`）**：
  1. **Set 1（3 个真实流转现场 + 3 个合成多约束压力陷阱，共 108 次）**：含深井低耐久序列合成（`R1`）、阶段里程碑切换（`R2`）、异步抗干扰停步（`R3`），以及水坑 3D 顶板遮挡干岸筛选（`H1`）、钻石矿 1 点耐久 + 差 2 铁锭冶炼算术（`H2`）、北向岩浆 + 南向断头梯双陷阱（`H3`）。
  2. **Set 2（6 个 `30.4k–52.8k` 纯真实报错恢复现场，共 108 次，采集精确 `TTFB` 与完整响应体 `totalMs`）**：含垫柱碰撞角受阻（`E1`）、视线遮挡顺序（`E2`）、序列半程已挖空 + 槽位不匹配双陷阱（`E3`）、熔炉整组取出约束（`E4`）、深层寻路失败 + 半程空气格恢复（`E5`）、熔炉异步运行防冲突（`E6`）。

### 8.1 跨 `effort` 档位的 KV 缓存隔离探针（独立测试）

在 216 次零缓存测试之外，单独使用固定盐值串行验证了不同 `reasoning_effort` 之间的缓存兼容性（`30,379` 输入 tokens）：

| 顺序 | 档位切换 | `prompt_tokens` | `prompt_cache_hit_tokens` | `prompt_cache_miss_tokens` | 结论 |
| --- | --- | --- | --- | --- | --- |
| Step 1 | 冷启动 `low` | `30,379` | `0` | `30,379` | 建立 `low` 缓存树 |
| Step 2 | 保持 `low` | `30,379` | **`30,208` (99.4%)** | `171` | 同档位稳定命中 |
| Step 3 | `low` → 裸发 `"medium"` | `30,379` | **`0` (0.0%)** | **`30,379`** | **`low` 与 `medium` 缓存完全不互通！** |
| Step 4 | 裸发 `"medium"` → `"high"` | `30,379` | **`30,208` (99.4%)** | `171` | **服务端底层将 `"medium"` 直接归入 `"high"` 同一棵缓存树！** |

> [!WARNING]
> **双重注意**：① 在 Ludens 代码层（`packages/core/src/providers/openai-chat-mapper.ts`），`toDeepSeekReasoningEffort("medium")` 本就会将 `"medium"` 显式映射为 `"high"`；② 即便绕过 Mapper 直接向 DeepSeek API 裸发 `"medium"`，其服务端缓存树也与 `"high"` 绑定且与 `"low"` 完全隔离。这意味着 **`fast(low) ↔ deliberate(high)` 切换同样会导致 100% 历史前缀缓存失效**。

### 8.2 六组配置核心指标全表（`cache_hit = 0`）

| 配置（档位 × `<runtime_context>`） | 纯真实报错集正确率 (`N=18`) | 全集 12 场景严格率 (`N=36`)* | Set 2 `rTok`（均值 / P50 / P90 / Max） | 全集 `rTok`（均值 / P50 / P90 / Max） | Set 2 总输出 `outTok` 均值 | 自我推翻词频 (`Wait/Actually` 次/调) | 冷启动首包 `TTFB` 均值 | 冷启动端到端 `totalMs`（均值 / P50 / P90 / Max） |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`low` · 无注入** | **`100%`** (18/18) | `89%` (32/36) | `264 / 290 / 570 / 584` | `279 / 239 / 584 / 871` | `475` | `3.7` | `384ms` | `2,902 / 2,885 / 5,025 / 5,152 ms` |
| **`low` + `<runtime_context>` ★** | **`100%`** (18/18) | **`92%`** (33/36) | **`248 / 261 / 527 / 586`** | `296 / 263 / 577 / 1179` | **`421` (-11%)** | **`3.3`** | `463ms` | **`2,855 / 3,014 / 4,580 / 4,606 ms`** |
| **`medium`(裸API) · 无注入** | **`100%`** (18/18) | `83%` (30/36) | `288 / 316 / 590 / 828` | `381 / 347 / 828 / 1278` | `522` | `4.9` | `408ms` | `3,240 / 3,397 / 5,220 / 5,893 ms` |
| **`medium`(裸API) + `<runtime_context>`** | **`100%`** (18/18) | **`92%`** (33/36) | `262 / 280 / 540 / 571` | `405 / 315 / 810 / 1815` | `479` | **`3.0`** | `416ms` | `2,950 / 2,967 / 4,520 / 4,877 ms` |
| **`high` · 无注入** | **`100%`** (18/18) | `83%` (30/36) | `463 / 344 / 991 / 1176` | `415 / 351 / 950 / 1314` | `715` | `6.4` | `354ms` | `4,189 / 3,634 / 7,371 / 7,569 ms` |
| **`high` + `<runtime_context>`** | **`100%`** (18/18) | `89%` (32/36) | `508 / 580 / 814 / 1264` | `491 / 482 / 814 / 1264` | `741` | `6.5` | `427ms` | `4,457 / 4,864 / 6,847 / 8,637 ms` |

*(注：`*` 全部 216 次调用中**没有任何一次踩入物理/算术错误陷阱**；全集未达 100% 的唯一样本全部发生在合成压力集 `H1/H2` 中——模型察觉前序历史 `y=36` 与注入覆盖快照 `y=14/35` 存在坐标跳变，主动调用了只读 `player.status` 先核实自身坐标，剔除该谨慎核实动作后全部 6 组配置的实际行动正确率均为 **100%**。)*

### 8.3 实验五核心结论

1. **`<runtime_context>` 软提示压不住 `high` 档的底层 RL 长度先验**：
   - 在 `high` 档下，服务端控制符强制激活高频自我反刍（平均每次调用出现 **`6.4–6.5` 次** `Wait / Actually / Hmm` 自我推翻，是 `low` 档 `3.3` 次的近 **2 倍**）。
   - 即便注入 `<runtime_context>` 明确要求精简并避免 `Wait/Actually` 循环，`high_with_ctx` 的推理均值仍高达 **`508 rTok`**（端到端冷启动耗时 **`4.46s`**，比 `low_with_ctx` 慢 **+56%**，多消耗 **+105%** 推理 token），软提示仅能把 `high` 的 `P90` 长尾从 `7.37s` 轻微收窄到 `6.85s`。
2. **`<runtime_context>` 对所有档位都能提升“当前步决策聚焦度”**：
   - 在存在历史噪声/坐标跳变的 `H1..H3` 压力测试中，注入 `<runtime_context>` 将 `low`、`medium`、`high` 的当步直接解决率分别从 `89% → 92%`、`83% → 92%`、`83% → 89%` 全面拉升，减少了纠结历史旧账而停在原地调 `player.status` 的保守空转。
3. **契约消歧后，`low + <runtime_context>` 是绝对帕累托最优解**：
   - 在全部 9 个真实线上场景（含 `52.8k` 深层寻路恢复与半程失败双陷阱 `E3`）中，`low + <runtime_context>` 已实现 **100% 准确率**，升至 `medium/high` **零准确率增益**，却要额外付出 **+50% 耗时、近翻倍推理 token 以及 `low ↔ high` 跨档 `0%` 缓存命中的代价**。
   - 因此日常 `fast` 与常规 `deliberate` 均应保持在 `effort: "low"` 同一缓存树内（`fast` 挂载 `thinkingGuidance` 稳住 `P90 <= 4.6s` 长尾，`deliberate` 留空释放长程规划篇幅）。

---

## 9. 复现方法说明

如需在后续模型升级或新会话上复跑本基准测试，可按以下最小流程在本地执行（无需修改仓库源码，切勿将密钥写入代码或日志）：

1. **准备凭据与样本**：从本地受保护配置 `.ludens-data/secrets/providers.json` 读取 `secrets["deepseek-flash"].apiKey`，并指定 `.ludens-data/sessions/<sessionKey>/llm-traces/<callId>/input.json` 作为输入快照。
2. **对齐线上消息映射规则**（参考 `packages/core/src/providers/openai-chat-mapper.ts`）：
   - 仅保留最后一条 `role === "user"` 之后的 `assistant.reasoning_content`；历史轮次的 `reasoning_content` 不回传，避免污染缓存与撑爆上下文；
   - `tools` 原样映射为 OpenAI Chat Completions `function` 结构，`tool_choice: "auto"`。
3. **对照采样**：
   - 对同一批 `input.json` 分别构造基线组（原样消息 + `effort: "low"`）与实验组（在最后一条 `user` 消息末尾追加预算提示 + `effort: "low"`），每组并发采样 `>= 3` 次；
   - 对比响应 `usage.completion_tokens`、`usage.completion_tokens_details.reasoning_tokens`、`usage.prompt_cache_hit_tokens` 以及 `choices[0].message.tool_calls` 的契约参数正确率。

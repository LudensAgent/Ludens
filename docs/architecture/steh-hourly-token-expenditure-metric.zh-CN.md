# Ludens 系统级 Token 消耗统一量化标准：STEH（标准工况小时等效 Token 消耗）

> 状态：**正式生效（统一评测口径 v1.0）**
> 适用范围：`Ludens` 全仓性能评测、上下文与缓存优化验收、Session 运行期监控与跨版本横向对比
> 关联规范：`AGENTS.md`（§3.3 在线/暂停/离线边界、§4 游戏无关设计、§5 Prompt 与模型成本核验）

---

## 1. 设计目标与解决的问题

在自治游戏 Agent 场景中，直接使用朴素口径 `总原始 Token / 墙钟小时` 衡量系统开销会受到四重严重干扰，导致不同测试场次之间无法横向对比：

1. **缓存与读写单价失真**：前缀缓存命中（Cache Hit）、未命中输入（Cache Miss）与模型输出（Output）的真实边际算力与计费相差 **10～15 倍**。仅统计原始 Token 总数会错误惩罚“高上下文复用、高缓存命中”的设计。
2. **离线/暂停与空挂死谷摊薄**：进程重启、网络重连、手动暂停或长时静默等待会产生 `0` 消耗或极低消耗时间窗（例如单场 30 分钟测试内 2 分钟分桶的 `P90 / P10` 可达 `7.0x`），人为拉低朴素算术均值。
3. **偶发尖峰拉偏**：会话冷启动首包灌入、历史滑窗批量裁剪重填、后台 `skill__author` 子代理短时密集编译校验等瞬态波峰，会在短时测试中剧烈抬高算术均值（注入 10% 极端波峰即可使朴素均值漂移 `+28.6%`）。
4. **测试场景冷热配比偏斜**：不同测试场次遭遇的高频突发交互（如密集事件应对）与低频后台巡航（如长距离移动、大批量持续作业）占比不同，仅做简单平均或纯中位数仍会产生 `±6%~8%` 的场景偏差。

为此，Ludens 统一采用 **`STEH`（Standardized Token Expenditure per Hour，标准工况小时等效 Token 消耗）** 作为衡量系统每小时 Token 开销的**唯一总量化标准**。

---

## 2. 核心定义总览

- **指标全称**：标准工况小时等效 Token 消耗（**STEH**, Standardized Token Expenditure per Hour）
- **标准单位**：**`M ETok / h`**（百万等效未缓存输入 Token / 在线活跃小时；细粒度分析可用 `kETok / h`）
- **基准当量定义**：`1 ETok` 恒等于 **1 个未命中缓存的标准输入 Token（Cache-Miss Input Token）** 的算力成本当量。
- **财务换算锚点**：`STEH` 本身保持纯 Token 量纲，不随币种汇率或限时折扣漂移；如需换算实际每小时账单，直接乘以对应模型的未缓存输入百万单价 $P_{\text{miss}}$：
  $$\text{Hourly Cost} = \text{STEH} \times P_{\text{miss}}$$
  *(例如在 DeepSeek V3.2 标准公开单价 $P_{\text{miss}} = ¥2.00 / \text{1M tokens}$ 下，`1.00 M ETok/h = ¥2.00 / h`。)*

```mermaid
flowchart LR
    U["Provider 实报 usage\n(Hit / Miss / Output)"] --> S1["Step 1: 计费等价折算\nETok = 0.10·Hit + 1.00·Miss + 1.50·Out"]
    S1 --> S2["Step 2: 在线切窗与死谷门限\n剔除 paused/offline/>120s 断档\n过滤 <90 actions/h 纯挂机窗"]
    S2 --> S3["Step 3: 分档中四分位去极值\n每档满 3 窗取本档 IQM\n不足 3 窗取全局有效窗口 IQM"]
    S3 --> S4["Step 4: 标准工况固定权重合成\n0.25·Cruise + 0.55·Normal + 0.20·Burst"]
    S4 --> OUT["唯一总指标 STEH\n(M ETok / h)"]
```

---

## 3. 四步精确计算公式

### 3.1 第一步：计费等价 Token 折算（`ETok`）

必须使用模型服务商真实返回的 `usage` 字段（严禁用字符数估算替代，对齐 `AGENTS.md` §5）。对单次模型调用 $i$（含主循环调用与会话关联的子代理调用）：

$$\text{ETok}_i = w_{\text{hit}} \cdot T_{\text{hit}, i} + w_{\text{miss}} \cdot T_{\text{miss}, i} + w_{\text{out}} \cdot T_{\text{out}, i}$$

**v1.0 标准权重常数**：
- $w_{\text{hit}} = 0.10$（对应 `cacheReadTokens`）
- $w_{\text{miss}} = 1.00$（对应 `cacheMissTokens`；若服务商未单独返回该字段，取 $\max(0, \text{inputTokens} - \text{cacheReadTokens})$）
- $w_{\text{out}} = 1.50$（对应包含推理输出在内的总 `outputTokens`）

> [!IMPORTANT]
> **防止推理 Token 重复计费**：当服务商返回的 `outputTokens`（如 OpenAI / DeepSeek 的 `completion_tokens`）已包含 `reasoningTokens` 时，直接取 `outputTokens`，严禁再额外叠加 `reasoningTokens`；仅当某服务商明确将思考 Token 独立于 `outputTokens` 之外单独计费时，才在适配器边界先归一为总输出 Token。

---

### 3.2 第二步：有效在线切窗与纯挂机过滤

严格遵守 `AGENTS.md` §3.3 的在线/暂停/离线边界：

1. **剔除非在线区间**：排除 `SessionStateRecord` 中的 `pausedIntervals`、`offlineIntervals`；若仅从离线 Trace 回算且缺少状态切片，相邻两次调用时间间隔 $\Delta \tau > 120\text{ s}$ 视为断线/停机空洞，不在空洞区间生成时间窗。
2. **固定窗口切分**：在每个连续在线段 `[t_start, t_end]` 内，按固定窗口步长 $\Delta t = 2\text{ min}$（`120,000 ms`）顺次切分非重叠窗口 $W_1, W_2, \dots, W_K$（末尾不足 `105 s` 的残片丢弃，避免边界截断噪声）。同时间窗内触发的 `skill__author` 等后台子代理调用按完成时间戳归入同一窗口。
3. **计算窗口折算小时消耗率 $R_k$ 与动作派发密度 $A_k$**：
   $$R_k = \left(\sum_{i \in W_k} \text{ETok}_i\right) \times \frac{60}{\Delta t_{\text{min}}}, \qquad A_k = N_{\text{action}}(W_k) \times \frac{60}{\Delta t_{\text{min}}}$$
   其中 $N_{\text{action}}(W_k)$ 为该窗口内主 Agent 发起的**游戏无关动作执行工具调用总数**（统计 `skill__execute`、`skill__sequence`、`skill__queue_next` 发起次数，不依赖任何具体游戏技能名或协议）。
4. **纯挂机死谷门限（Standby Gate）**：
   - 若 $A_k < 90\text{ actions/h}$（即 2 分钟内有效动作发起 $< 3$ 次，处于纯空闲心跳或静止挂机等待），将该窗口标记为 `Standby`（单独记录 `standbyWindowRatio` 备查），**不纳入有效作业窗口集 $G_{\text{active}}$**。

---

### 3.3 第三步：桶内中四分位均值去极值（`IQM`）

对任意非空窗口速率集合 $S = \{x_0 \le x_1 \le \dots \le x_{n-1}\}$（升序排列），定义其中四分位均值（Interquartile Mean）：

- 当 $n \ge 4$ 时，取下标区间 $q_1 = \lfloor 0.25 n \rfloor$ 至 $q_3 = \lceil 0.75 n \rceil$（左闭右开切片 $S[q_1 : q_3]$）求算术平均：
  $$\operatorname{IQM}(S) = \frac{1}{q_3 - q_1} \sum_{j = q_1}^{q_3 - 1} x_j$$
- 当 $1 \le n < 4$ 时，退化为算术平均 $\frac{1}{n}\sum_{j=0}^{n-1} x_j$。

`IQM` 具备 **25% 双侧崩溃点（Breakdown Point）**：高侧自动滤除冷启动、历史块淘汰重填、子代理突发等前 25% 峰值窗口；低侧自动滤除长耗时动作收尾空等后 25% 谷值窗口；中段 50% 常态窗口的任何真实优化均保持线性灵敏响应。

---

### 3.4 第四步：三档标准工况固定权重合成（`STEH`）

将所有有效作业窗口 $W_k \in G_{\text{active}}$ 按动作派发密度 $A_k$ 划分为三档标准工况：

| 工况档位 | 客观分档区间（`v1.0` 实时连续世界基准） | 运行时物理含义 | 标准权重 |
| :--- | :--- | :--- | ---: |
| **巡航态 $G_{\text{cruise}}$** | $90 \le A_k \le 480\text{ actions/h}$ | 长时后台技能运行（如远距导航、大批量持续作业）为主 | **0.25** |
| **常规态 $G_{\text{normal}}$** | $480 < A_k \le 780\text{ actions/h}$ | 常态推进、采集、制造、感知查询与阶段工作区维护 | **0.55** |
| **突发态 $G_{\text{burst}}$** | $A_k > 780\text{ actions/h}$ | 密集环境事件响应、连续短动作交互、受阻重试与异常恢复 | **0.20** |

合成最终唯一总指标：

$$\mathbf{STEH} = 0.25 \cdot \widehat{R}_{\text{cruise}} + 0.55 \cdot \widehat{R}_{\text{normal}} + 0.20 \cdot \widehat{R}_{\text{burst}}$$

各档的最小有效窗口数为 $\text{minRegimeWindows} = \max(3, \lceil 0.02 \cdot |G_{\text{active}}| \rceil)$。有效窗口总数不超过 150 时，门槛仍为 3 个窗口；超过 150 时，每档至少要占有效窗口的 2%。这可以防止超长跨天会话中仅占约 0.1% 的偶发极值窗口接管固定档位权重。

- 若该档达到最小窗口数，取本档速率的中四分位均值 $\widehat{R}_g = \operatorname{IQM}(G_g)$。恰好 3 个窗口且达到门槛时，按第 3.3 节取三者的算术平均。
- 若该档低于最小窗口数，取全局有效窗口速率的中四分位均值 $\widehat{R}_g = \operatorname{IQM}(G_{\text{active}})$，仍使用该档的标准权重。

**数据置信度分级（Confidence Tier）**：
- **`standard`（正式验收级）**：有效窗口总数至少为 10（约 20 分钟有效在线作业），且巡航、常规、突发三档各至少有 `minRegimeWindows` 个窗口。版本性能对比结论应以 `standard` 级为准。
- **`provisional`（快速冒烟级）**：有效窗口总数少于 10，或任一档少于 `minRegimeWindows` 个窗口，仅作开发期快速方向参考。

> [!NOTE]
> **跨品类游戏扩展约定（对齐 `AGENTS.md` §4）**：上述 $(90, 480, 780)\text{ actions/h}$ 分档阈值对应实时自治游戏工况集 `STEH-RT-v1`；未来接入纯回合制或慢速策略类适配器时，可在适配器评测配置中声明专属分档阈值向量（如 `STEH-TB-v1`），四步数学框架与 `M ETok/h` 量纲完全共用。

---

## 4. 配套三因子归因诊断式（定位涨跌来源）

汇报与验收以**单一总分 `STEH`** 为准；当 `STEH` 发生显著升降时，统一展开以下三个正交诊断子指标定位根因：

$$\text{STEH 变化归因} \;\propto\; \underbrace{\operatorname{IQM}\!\left(\frac{\text{ETok}}{\text{Call}}\right)}_{\text{① 单步等效负载}} \;\times\; \underbrace{\operatorname{IQM}\!\left(\frac{\text{Calls}}{\text{Action}}\right)}_{\text{② 动作决策比}} \;\times\; \text{标准动作吞吐}$$

1. **单步等效负载 `ETok / Call`（单位：`ETok`）**：对各有效作业窗口内的单步均值取 `IQM`，反映系统提示词、工具 Schema、历史滑窗、`<runtime_context>` 尾部大小以及 KV 缓存命中率的综合效率。
2. **动作决策比 `Calls / Action`（无量纲）**：对各有效作业窗口内的调用/动作比取 `IQM`，衡量每派发 1 次有效游戏动作平均消耗的模型调用次数。理想稳态接近 `1.05 ~ 1.15`；若显著升高，说明存在错参重试、重复 `resource__read`、`skill__status` 空轮询、同回合重复 `schedule_wakeup` 报错或多余纯文本收尾。
3. **有效窗口唤醒频次 `Runs / Min` 与单轮步长 `Calls / Run`**：区分是外部/定时唤醒过密，还是单次 Run 内部循环过长。

---

## 5. 抗峰谷与抗偏斜鲁棒性验证结果

基于 `2026-11-25` 稳态真实运行窗口（`91` 个 2 分钟窗口），人为注入四类极端扰动后的漂移率实测对比：

| 扰动压测场景 | 朴素算术均值漂移 | 纯全局 `IQM` 漂移 | **`STEH` 漂移** |
| :--- | ---: | ---: | ---: |
| **注入 +10% 极端风暴尖峰（`25 M ETok/h`）** | `+28.6%` | `+3.2%` | **`+2.4%`** |
| **注入 +20% 空挂死谷窗口（`0.3 M ETok/h`）** | `-15.7%` | `-6.1%` | **`0.0%`** |
| **场景偏斜：65% 时间处于高频突发交互** | `+4.8%` | `+6.1%` | **`0.0%`** |
| **场景偏斜：60% 时间处于低频后台巡航** | `-6.9%` | `-8.2%` | **`0.0%`** |

跨 13 个独立长时会话（均 $\ge 20\text{ min}$）的场间变异系数（CV）实测为 **`8.6%`**，优于朴素等效均值的 `9.6%`。

---

## 6. 历史基准与 `curio-test-01-1815` 优化前后对照（DeepSeek `deepseek-flash` 口径）

后续每次上下文、缓存、工具契约或调度策略迭代后，均按下表格式更新并对比 **`STEH`**。

### 6.1 `STEH` 标准总分与分档演进表

本节保留实测时的历史分数与置信度，当时每档有 1 个窗口即可使用本档 IQM。与新会话比较时，应按第 7 节的 3 窗门限重新计算历史样本。

| 版本 / 会话标识 | 有效窗口数 (置信度) | $\widehat{R}_{\text{cruise}}$ | $\widehat{R}_{\text{normal}}$ | $\widehat{R}_{\text{burst}}$ | `ETok/Call` (IQM) | `Calls/Action` (IQM) | **`STEH` 总分 (`M ETok/h`)** | 参考时薪 (`@¥2/M`) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **优化前 12h 全量 (`curio-test-01-1405`, `8,817` calls)** | 320 (`standard`) | 4.735 | 6.119 | 7.012 | 7,756 | 1.156 | **5.952** | ¥11.90 / h |
| **优化前稳态基线 (`09:49–12:57`, `2,391` calls)** | 91 (`standard`) | 4.262 | 5.646 | 6.555 | 7,730 | 1.103 | **5.482** | ¥10.96 / h |
| **优化后 P0–P3 (`curio-test-01-1815`, `754` calls / `50.2m` 活跃)** | 25 (`standard`) | **4.449** | 6.130 | 6.615 | **6,871** | 1.282 | **5.807** | ¥11.61 / h |

### 6.2 `curio-test-01-1815`（P0–P3 合入后）相对优化前基线详细量化对比

> 注：`curio-test-01-1815` 总墙钟跨度 `59.8 min`，中途含一次 `9.5 min` 进程重启断档（`18:49:43–18:59:15`）。朴素墙钟口径因断档虚低至 `5.002 M ETok/h`（失真 `-16%`），而 `STEH` 自动切分两段连续在线流（共 `50.2 min`、`25` 个有效窗口），真实还原了系统消耗水位。

| 评估维度 | 指标项 | 优化前 12h 全量 (`1405`) | 优化前稳态 (`09:49–12:57`) | **优化后 `1815` (`754` calls)** | **vs 12h 全量变化** | **vs 稳态基线变化** |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **核心总标准** | **`STEH` (`M ETok/h`)** | 5.952 | 5.482 | **5.807** | **-0.145 (-2.4%)** | **+0.325 (+5.9%)** |
| **三档工况拆解** | 巡航档 $\widehat{R}_{\text{cruise}}$ (`M ETok/h`) | 4.735 | 4.262 | **4.449** | **-6.0%** | +4.4% |
| | 常规档 $\widehat{R}_{\text{normal}}$ (`M ETok/h`) | 6.119 | 5.646 | **6.130** | +0.2% | +8.6% |
| | 突发档 $\widehat{R}_{\text{burst}}$ (`M ETok/h`) | 7.012 | 6.555 | **6.615** | **-5.7%** | +0.9% |
| **因子 ① 单步效率** | **`ETok / Call` (`IQM`)** | 7,756 | 7,730 | **6,871** | **-885 (-11.4%)** | **-859 (-11.1%)** |
| *(P0–P3 直接收益)* | `ETok / Call`（算术均值） | 7,813 | 7,777 | **6,607** | **-1,206 (-15.4%)** | **-1,170 (-15.0%)** |
| | 单次总输入 `Input Tokens` | 34,788 | 35,065 | **31,055** | **-3,733 (-10.7%)** | **-4,010 (-11.4%)** |
| | 单次未命中 `Cache Miss Tokens` | 4,262 | 4,154 | **3,559** | **-703 (-16.5%)** | **-595 (-14.3%)** |
| | 总体 KV 缓存命中率 | 87.75% | 88.15% | **88.54%** | **+0.79 pt** | **+0.39 pt** |
| | 多步 `Step 2..N` 平均 Miss | 3,862 (`88.90%`) | 3,788 (`89.21%`) | **2,988 (`90.43%`)** | **-874 (-22.6%)** | **-800 (-21.1%)** |
| | 其中：前缀锚定步（占 `Step 2+` `44.3%`） | 无（0%） | 无（0%） | **2,037 (`93.57%`)** | **-47.3%** | **-46.2%** |
| | 单次输出 `Output Tokens` | 332 | 355 | **199** | **-133 (-40.1%)** | **-156 (-43.9%)** |
| | 单次调用平均响应耗时 | 2,293 ms | 2,440 ms | **1,741 ms** | **-552 ms (-24.1%)** | **-699 ms (-28.6%)** |
| **因子 ② 决策与调度** | **`Calls / Action` (`IQM`)** | 1.156 | 1.103 | **1.282** | **+10.9%** | **+16.2%** |
| *(待 P4 收敛项)* | 每次 Run 平均步长 `Calls / Run` | 11.10 | 12.62 | **7.47** | **-32.7%** | **-40.8%** |
| | 每分钟唤醒数 `Runs / Min` | 1.17 | 0.99 | **2.01** | +71.8% | +103.0% |
| | 每分钟总调用数 `Calls / Min` | 13.17 | 12.75 | **15.01** | +14.0% | +17.7% |

**核心归因结论**：
1. **单步开销实降 `11.1% ~ 15.4%`**：P0（唤醒去重、背包槽位合并、`fast` 零被动检索）、P1（错参内联签名自愈）、P2（多步 Run `<runtime_context>` 前缀锚定，覆盖 `44.3%` 后续步并将 Miss 压至 `2,037`）、P3（常驻工具 Schema 瘦身）已全部达成单步降本与提速（耗时 `-28.6%`）目标。
2. **总分 `STEH` 持平微升的唯一原因在因子 ②（`Calls / Action` `+16.2%`、`Runs / Min` `0.99 → 2.01`）**：异步长技能执行期间“完成事件唤醒 + `schedule_wakeup` 定时唤醒”双重触发、同回合重复 `schedule_wakeup` 冲突报错衍生额外纯文本收尾步，以及 `skill__status` 状态轮询抵消了单步降幅。下一阶段收敛冗余唤醒后，在现有 `6,871 ETok/Call` 基础上预计可将 `STEH` 压降至 **`~4.2–4.6 M ETok/h`（相对基线净降 `~20%–28%`）**。

---

## 7. 标准参考实现（TypeScript 纯函数口径）

离线分析脚本或未来接入 `@ludens/core/metrics` 时，统一遵循以下纯函数计算逻辑：

```typescript
export interface StehCallSample {
  readonly sessionId: string;
  readonly atMs: number;
  readonly isSubagent: boolean;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheMissTokens?: number;
  readonly outputTokens: number;
  readonly actionDispatches: number;
}

export interface StehResult {
  readonly stehMegaETokPerHour: number;
  readonly confidence: "standard" | "provisional";
  readonly activeWindows: number;
  readonly standbyWindows: number;
  readonly cruiseMegaETokPerHour: number;
  readonly normalMegaETokPerHour: number;
  readonly burstMegaETokPerHour: number;
  readonly eTokPerCallIqm: number;
  readonly callsPerActionIqm: number;
}

export interface StehInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface StehOptions {
  readonly excludedIntervals?: readonly StehInterval[];
}

const HIT_WEIGHT = 0.1;
const MISS_WEIGHT = 1.0;
const OUT_WEIGHT = 1.5;
const WINDOW_MS = 120_000;
const MAX_OFFLINE_GAP_MS = 120_000;
const TAIL_SLACK_MS = 15_000;
const STANDBY_FLOOR_ACTIONS_PER_HOUR = 90;
const CRUISE_MAX_ACTIONS_PER_HOUR = 480;
const NORMAL_MAX_ACTIONS_PER_HOUR = 780;
const STEH_MIN_REGIME_WINDOWS = 3;
const STEH_MIN_REGIME_SHARE = 0.02;

/** Computes the interquartile mean (25%..75% slice) of a numeric sample array. */
export function interquartileMean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length < 4) {
    return sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  }
  const q1 = Math.floor(sorted.length * 0.25);
  const q3 = Math.ceil(sorted.length * 0.75);
  const middle = sorted.slice(q1, q3);
  return middle.reduce((sum, v) => sum + v, 0) / middle.length;
}

/** Computes STEH (in M ETok/h) across one or more online session call streams. */
export function computeSteh(
  samples: readonly StehCallSample[],
  options?: StehOptions
): StehResult {
  const excluded = options?.excludedIntervals ?? [];
  const isExcluded = (atMs: number): boolean =>
    excluded.some((iv) => atMs >= iv.startMs && atMs <= iv.endMs);

  const valid = samples
    .filter((s) => s.inputTokens > 0 && !isExcluded(s.atMs))
    .sort((a, b) => a.atMs - b.atMs);
  const mainBySession = new Map<string, StehCallSample[]>();
  const subagentsBySession = new Map<string, StehCallSample[]>();

  for (const sample of valid) {
    const targetMap = sample.isSubagent ? subagentsBySession : mainBySession;
    const list = targetMap.get(sample.sessionId) ?? [];
    list.push(sample);
    targetMap.set(sample.sessionId, list);
  }

  const windows: Array<{
    readonly actionsPerHour: number;
    readonly eTokPerHour: number;
    readonly eTokPerCall: number;
    readonly calls: number;
    readonly actions: number;
  }> = [];

  const unlinkedSubs = [...subagentsBySession.entries()]
    .filter(([sid]) => !mainBySession.has(sid))
    .flatMap(([, list]) => list);

  for (const [sessionId, list] of mainBySession.entries()) {
    const sessionSubs = [
      ...(subagentsBySession.get(sessionId) ?? []),
      ...(mainBySession.size === 1 ? unlinkedSubs : []),
    ];
    // Split into contiguous online segments whenever inter-call gap > 120s or crosses an excluded interval.
    const segments: StehCallSample[][] = [];
    for (const item of list) {
      const current = segments.at(-1);
      const prev = current?.at(-1);
      const crossedExcluded =
        prev !== undefined &&
        excluded.some((iv) => iv.startMs > prev.atMs && iv.startMs < item.atMs);
      if (
        current === undefined ||
        prev === undefined ||
        item.atMs - prev.atMs > MAX_OFFLINE_GAP_MS ||
        crossedExcluded
      ) {
        segments.push([item]);
      } else {
        current.push(item);
      }
    }

    for (const segment of segments) {
      const startMs = segment[0]?.atMs ?? 0;
      const endMs = segment.at(-1)?.atMs ?? 0;
      for (let t = startMs; t + WINDOW_MS <= endMs + TAIL_SLACK_MS; t += WINDOW_MS) {
        const mainSlice = segment.filter((s) => s.atMs >= t && s.atMs < t + WINDOW_MS);
        if (mainSlice.length === 0) continue;
        const subSlice = sessionSubs.filter((s) => s.atMs >= t && s.atMs < t + WINDOW_MS);
        const combined = [...mainSlice, ...subSlice];
        const eqTokens = combined.reduce((sum, s) => {
          const miss = s.cacheMissTokens ?? Math.max(0, s.inputTokens - s.cacheReadTokens);
          return sum + HIT_WEIGHT * s.cacheReadTokens + MISS_WEIGHT * miss + OUT_WEIGHT * s.outputTokens;
        }, 0);
        const actions = mainSlice.reduce((sum, s) => sum + s.actionDispatches, 0);
        const spanMs = Math.min(WINDOW_MS, Math.max(WINDOW_MS - TAIL_SLACK_MS, endMs - t));
        const windowHourScale = 3_600_000 / spanMs;
        windows.push({
          actionsPerHour: actions * windowHourScale,
          eTokPerHour: eqTokens * windowHourScale,
          eTokPerCall: eqTokens / combined.length,
          calls: combined.length,
          actions,
        });
      }
    }
  }

  const active = windows.filter((w) => w.actionsPerHour >= STANDBY_FLOOR_ACTIONS_PER_HOUR);
  const standbyWindows = windows.length - active.length;
  const minRegimeWindows = Math.max(
    STEH_MIN_REGIME_WINDOWS,
    Math.ceil(active.length * STEH_MIN_REGIME_SHARE)
  );
  const fallbackRate = interquartileMean(active.map((w) => w.eTokPerHour));

  const cruise = active.filter((w) => w.actionsPerHour <= CRUISE_MAX_ACTIONS_PER_HOUR);
  const normal = active.filter(
    (w) =>
      w.actionsPerHour > CRUISE_MAX_ACTIONS_PER_HOUR &&
      w.actionsPerHour <= NORMAL_MAX_ACTIONS_PER_HOUR
  );
  const burst = active.filter((w) => w.actionsPerHour > NORMAL_MAX_ACTIONS_PER_HOUR);

  const regimeRate = (regime: typeof active) =>
    regime.length >= minRegimeWindows
      ? interquartileMean(regime.map((w) => w.eTokPerHour))
      : fallbackRate;
  const cruiseRate = regimeRate(cruise);
  const normalRate = regimeRate(normal);
  const burstRate = regimeRate(burst);

  const stehRate = 0.25 * cruiseRate + 0.55 * normalRate + 0.20 * burstRate;
  const hasAllRegimes =
    cruise.length >= minRegimeWindows &&
    normal.length >= minRegimeWindows &&
    burst.length >= minRegimeWindows;

  return {
    stehMegaETokPerHour: Number((stehRate / 1_000_000).toFixed(3)),
    confidence: active.length >= 10 && hasAllRegimes ? "standard" : "provisional",
    activeWindows: active.length,
    standbyWindows,
    cruiseMegaETokPerHour: Number((cruiseRate / 1_000_000).toFixed(3)),
    normalMegaETokPerHour: Number((normalRate / 1_000_000).toFixed(3)),
    burstMegaETokPerHour: Number((burstRate / 1_000_000).toFixed(3)),
    eTokPerCallIqm: Math.round(interquartileMean(active.map((w) => w.eTokPerCall))),
    callsPerActionIqm: Number(
      interquartileMean(
        active.filter((w) => w.actions > 0).map((w) => w.calls / w.actions)
      ).toFixed(3)
    ),
  };
}
```

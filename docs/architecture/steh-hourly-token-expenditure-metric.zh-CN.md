# Ludens 系统级 Token 消耗统一量化标准：STEH / STEA v2.0

> 状态：**正式生效（统一评测口径 v2.0）**
> 适用范围：`Ludens` 全仓性能评测、上下文与缓存优化验收、Session 运行期监控与跨版本横向对比
> 关联规范：`AGENTS.md`（§3.3 在线/暂停/离线边界、§4 游戏无关设计、§5 Prompt 与模型成本核验）
> 实现位置：`packages/control-plane/src/steh-telemetry.ts`（读侧投影）、`packages/control-plane/src/api-types.ts`（线协议契约）

---

## 1. 设计目标与解决的问题

在自治游戏 Agent 场景中，直接使用朴素口径 `总原始 Token / 墙钟小时` 衡量系统开销会受到四重严重干扰，导致不同测试场次之间无法横向对比：

1. **缓存与读写单价失真**：前缀缓存命中（Cache Hit）、未命中输入（Cache Miss）与模型输出（Output）的真实边际算力与计费相差 **10～15 倍**。仅统计原始 Token 总数会错误惩罚“高上下文复用、高缓存命中”的设计。
2. **离线/暂停与空挂死谷摊薄**：进程重启、网络重连、手动暂停或长时静默等待会产生 `0` 消耗或极低消耗时间窗，人为拉低朴素算术均值。
3. **偶发尖峰拉偏**：会话冷启动首包灌入、历史滑窗批量裁剪重填、后台 `skill__author` 子代理短时密集编译校验等瞬态波峰，会在短时测试中剧烈抬高算术均值。
4. **跨模型单价不一致**：同一套原始 Token 口径在不同服务商、不同模型版本之间不可直接比较；缓存命中/输出相对未命中输入的倍率随模型变化。

为此，Ludens 统一采用 **`STEH`（Standardized Token Expenditure per Hour，标准工况小时等效 Token 消耗）** 作为每小时开销总量化标准，并新增 **`STEA`（Standardized Token Expenditure per Action，单动作等效 Token 消耗）** 作为动作归一化锚点。二者共同构成 v2.0 的**双主锚点**。

---

## 2. 核心定义总览

- **`STEH`**：标准工况小时等效 Token 消耗，单位 **`M ETok / h`**（百万等效未命中输入 Token / 在线活跃小时）。
- **`STEA`**：单动作等效 Token 消耗，单位 **`k ETok / Action`**（千等效未命中输入 Token / 次有效动作派发）。
- **基准当量**：`1 ETok` 恒等于 **1 个未命中缓存的标准输入 Token（Cache-Miss Input Token）** 的算力成本当量。
- **量纲稳定性**：`ETok` 是纯算力当量。模型单价变化只改变权重向量，不改变 `ETok` 的定义；`M ETok/h` 与 `k ETok/Action` 可直接跨模型、跨版本比较。
- **财务换算**：`Hourly Cost = STEH × P_miss`，其中 `P_miss` 为对应模型未缓存输入的百万单价。权重剖面保证 `ETok` 内部倍率与该模型真实单价倍率一致。

```mermaid
flowchart LR
    U["Provider 实报 usage\n(Hit / Miss / Output)"] --> W["Step 0: 模型感知权重\nDeepSeek-Flash: 0.02·Hit + 1.00·Miss + 4.00·Out\nLegacy: 0.10·Hit + 1.00·Miss + 1.50·Out"]
    W --> S1["Step 1: 单次计费等价折算\nETok = w_hit·Hit + w_miss·Miss + w_out·Out"]
    S1 --> S2["Step 2: 在线切窗与死谷门限\n剔除 paused/offline/>120s 断档\n过滤 <90 actions/h 纯挂机窗"]
    S2 --> S3["Step 3: 分档中四分位去极值\n每档满 3 窗取本档 IQM"]
    S3 --> S4["Step 4: 标准工况固定权重合成\n0.25·Cruise + 0.55·Normal + 0.20·Burst"]
    S4 --> OUT["STEH\n(M ETok / h)"]
    S4 --> OUT2["STEA\n(k ETok / Action)"]
```

---

## 3. 四步精确计算公式

### 3.1 第零步与第一步：模型感知权重与 ETok 折算

必须使用模型服务商真实返回的 `usage` 字段（严禁用字符数估算替代，对齐 `AGENTS.md` §5）。对单次模型调用 $i$：

$$\text{ETok}_i = w_{\text{hit}} \cdot T_{\text{hit}, i} + w_{\text{miss}} \cdot T_{\text{miss}, i} + w_{\text{out}} \cdot T_{\text{out}, i}$$

**权重剖面（v2.0）**：

| 剖面 | 匹配规则 | $w_{\text{hit}}$ | $w_{\text{miss}}$ | $w_{\text{out}}$ | 依据 |
| :--- | :--- | ---: | ---: | ---: | :--- |
| **`deepseek-flash`** | 模型名归一化后以 `deepseek-flash` 或 `deepseek-v4.1-flash` 开头（大小写不敏感） | **0.02** | **1.00** | **4.00** | DeepSeek V4.1 Flash 公开单价比 ¥0.04 / ¥2.00 / ¥8.00 |
| **`legacy`（默认）** | 其他任何模型或缺省 | **0.10** | **1.00** | **1.50** | v1.0 历史标准权重，保持向后兼容 |

- 权重优先按 Session 绑定 Profile 的 `models.fast` 解析；调用方可传入 `pricingWeights` 局部覆盖。
- 覆盖字段必须是有限非负数；`miss` 必须严格大于 0；非法字段被忽略而非报错。
- 每通调用还会持久化 `rid`（Run 关联）与 `model`（模型标签）用于审计；权重本身在**读取时**按当前模型解析，因此历史日志无需重写即可套用新剖面。
- `T_miss` 若服务商未单独返回，取 $\max(0, \text{inputTokens} - \text{cacheReadTokens})$。

> [!IMPORTANT]
> **防止推理 Token 重复计费**：当服务商返回的 `outputTokens`（如 OpenAI / DeepSeek 的 `completion_tokens`）已包含 `reasoningTokens` 时，直接取 `outputTokens`，严禁再额外叠加 `reasoningTokens`；仅当某服务商明确将思考 Token 独立于 `outputTokens` 之外单独计费时，才在适配器边界先归一为总输出 Token。

---

### 3.2 第二步：有效在线切窗与纯挂机过滤

严格遵守 `AGENTS.md` §3.3 的在线/暂停/离线边界：

1. **剔除非在线区间**：排除 `SessionStateRecord` 中的 `pausedIntervals`、`offlineIntervals`；若仅从离线 Trace 回算且缺少状态切片，相邻两次调用时间间隔 $\Delta \tau > 120\text{ s}$ 视为断线/停机空洞，不在空洞区间生成时间窗。生命周期重启（`coreSessionId` 变化）同样切分连续段。
2. **固定窗口切分**：在每个连续在线段 `[t_start, t_end]` 内，按固定窗口步长 $\Delta t = 2\text{ min}$（`120,000 ms`）顺次切分非重叠窗口 $W_1, W_2, \dots, W_K$（末尾不足 `105 s` 的残片丢弃，避免边界截断噪声）。
3. **计算窗口速率与动作密度**：
   $$R_k = \left(\sum_{i \in W_k} \text{ETok}_i\right) \times \frac{60}{\Delta t_{\text{min}}}, \qquad A_k = N_{\text{action}}(W_k) \times \frac{60}{\Delta t_{\text{min}}}$$
   其中 $N_{\text{action}}(W_k)$ 为该窗口内主 Agent 发起的**游戏无关动作执行工具调用总数**（统计 `skill__execute`、`skill__sequence`、`skill__queue_next` 发起次数，不依赖任何具体游戏技能名或协议）。
4. **窗口扩展读数**：每个封窗还投影 `callsPerHour`、`runsPerHour`（窗口内 run 起始次数 × 小时折算；仅当窗口至少一条调用带 `rid` 时输出）、`eTokPerAction`（窗口 ETok / 动作数，仅当动作数 > 0）、以及六项 `breakdown` 均值（见 §5）。
5. **纯挂机死谷门限（Standby Gate）**：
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

将所有有效作业窗口 $W_k \in G_{\text{active}}$ 按动作派发密度 $A_k$ 划分为三档标准工况（**`STEH-RT-v2` 校准阈值**）：

| 工况档位 | 客观分档区间（`v2.0` 实时连续世界基准） | 运行时物理含义 | 标准权重 |
| :--- | :--- | :--- | ---: |
| **巡航态 $G_{\text{cruise}}$** | $90 \le A_k \le 270\text{ actions/h}$ | 长时后台技能运行（如远距导航、大批量持续作业）为主 | **0.25** |
| **常规态 $G_{\text{normal}}$** | $270 < A_k \le 450\text{ actions/h}$ | 常态推进、采集、制造、感知查询与阶段工作区维护 | **0.55** |
| **突发态 $G_{\text{burst}}$** | $A_k > 450\text{ actions/h}$ | 密集环境事件响应、连续短动作交互、受阻重试与异常恢复 | **0.20** |

合成唯一总指标：

$$\mathbf{STEH} = 0.25 \cdot \widehat{R}_{\text{cruise}} + 0.55 \cdot \widehat{R}_{\text{normal}} + 0.20 \cdot \widehat{R}_{\text{burst}}$$

各档的最小有效窗口数为 $\text{minRegimeWindows} = \max(3, \lceil 0.02 \cdot |G_{\text{active}}| \rceil)$。有效窗口总数不超过 150 时，门槛仍为 3 个窗口；超过 150 时，每档至少要占有效窗口的 2%。这可以防止超长跨天会话中仅占约 0.1% 的偶发极值窗口接管固定档位权重。

- 若该档达到最小窗口数，取本档速率的中四分位均值 $\widehat{R}_g = \operatorname{IQM}(G_g)$。
- 若该档低于最小窗口数，取全局有效窗口速率的中四分位均值 $\widehat{R}_g = \operatorname{IQM}(G_{\text{active}})$，仍使用该档的标准权重。

**数据置信度分级（Confidence Tier）**：
- **`standard`（正式验收级）**：有效窗口总数至少为 10（约 20 分钟有效在线作业），且巡航、常规、突发三档各至少有 `minRegimeWindows` 个窗口。版本性能对比结论应以 `standard` 级为准。
- **`provisional`（快速冒烟级）**：有效窗口总数少于 10，或任一档少于 `minRegimeWindows` 个窗口，仅作开发期快速方向参考。

> [!NOTE]
> **跨品类游戏扩展约定（对齐 `AGENTS.md` §4）**：上述 $(90, 270, 450)\text{ actions/h}$ 分档阈值对应实时自治游戏工况集 `STEH-RT-v2`；未来接入纯回合制或慢速策略类适配器时，可在适配器评测配置中声明专属分档阈值向量（如 `STEH-TB-v1`），四步数学框架与 `M ETok/h` 量纲完全共用。

---

## 4. 双主锚点与四因子归因

### 4.1 双主锚点：`STEH` 与 `STEA`

汇报与验收同时给出两个**主锚点**：

- **`STEH`（M ETok/h）**：每小时总量锚点，回答“跑一小时要花多少”。
- **`STEA`（k ETok/Action）**：单动作效率锚点，回答“每做一件事要花多少”，按与 `STEH` 相同的三档标准工况对单窗 `ETok / Action` 取 `IQM` 并加权合成（除以 $10^3$ 化为千当量），直接消除动作频率对总分的干扰：
  $$\text{STEA} = \frac{1}{1000}\Big(0.25\cdot\widehat{E}^{\text{act}}_{\text{cruise}} + 0.55\cdot\widehat{E}^{\text{act}}_{\text{normal}} + 0.20\cdot\widehat{E}^{\text{act}}_{\text{burst}}\Big), \qquad \widehat{E}^{\text{act}}_g = \operatorname{IQM}_{W_k \in G_g}\!\left(\frac{\sum_{i \in W_k}\text{ETok}_i}{N_{\text{action}}(W_k)}\right)$$

`STEH` 由分档合成给出，适合跨场次对比；`STEA` 由动作归一化给出，适合定位单步效率变化。两者同时上升说明系统整体变贵；仅 `STEH` 上升而 `STEA` 持平，通常是唤醒/动作频率上升而非单步退化。

### 4.2 四因子乘法分解

`STEH` 在运行时可按四个正交因子完全展开：

$$\text{STEH}\;(M) = \underbrace{\frac{\text{Actions}}{\text{h}}}_{\text{① 动作吞吐}} \times \underbrace{\frac{\text{Runs}}{\text{Action}}}_{\text{② 唤醒/动作比}} \times \underbrace{\frac{\text{Calls}}{\text{Run}}}_{\text{③ 单轮步长}} \times \underbrace{\frac{\text{ETok}}{\text{Call}}}_{\text{④ 单步等效负载}} \Big/ 10^6$$

| 因子 | 含义 | 异常升高时的典型根因 |
| :--- | :--- | :--- |
| ① `Actions/h` | 有效动作派发吞吐 | 环境事件过密或动作粒度变化（不一定是缺陷） |
| ② `Runs/Action` | 每次动作消耗的唤醒次数 | 完成事件 + 定时唤醒双重触发、重复 `schedule_wakeup` 冲突 |
| ③ `Calls/Run` | 单次 Run 内模型调用步长 | Run 内部循环过长、`skill__status` 空轮询、纯文本收尾步 |
| ④ `ETok/Call` | 单步等效负载 | 系统提示/工具 Schema/历史滑窗/`<runtime_context>` 尾部膨胀、缓存命中率下降 |

窗口投影已提供 `actionsPerHour`、`runsPerHour`、`callsPerHour` 与 `eTokPerCall`，四因子可直接逐窗计算并取 `IQM`。

---

## 5. 六项精确可加 `ETok/Call` 分解与仓内实现

### 5.1 缓存纪元（Epoch）定义

在一个连续在线段内，缓存纪元从以下任意一处开始：

1. 连续段的首通调用；或
2. 当前调用的输入规模相对上一通调用下降超过 **1,500 tokens**（$d_{in} = T_{in} - T_{in}^{prev} < -1500$），视为压缩/淘汰导致的缓存重置。

每个纪元记录首通调用的输入规模 `epochStartIn`。

### 5.2 六项分解

对单次调用，令 `hit`、`miss`、`out` 为归一后的 token 数，`prev` 为同段上一通调用：

- **命中基底**：$\text{hitBase} = w_{\text{hit}} \cdot \min(\text{hit}, \text{epochStartIn})$
- **命中增长**：$\text{hitGrowth} = w_{\text{hit}} \cdot \max(0, \text{hit} - \text{epochStartIn})$
- **输出**：$\text{outCost} = w_{\text{out}} \cdot \text{out}$

未命中拆分：

- 若 `prev` 不存在（段首）：$\text{missBreak} = w_{\text{miss}}\cdot\text{miss}$，$\text{missDelta}=0$，$\text{missTail}=0$。
- 否则：
  - $d_{in} = \text{in} - \text{prev.in}$
  - $\text{prefixDrop} = \max(0, \text{prev.hit} - \text{hit})$
  - $\text{deltaTok} = \min(\text{miss}, \max(0, d_{in}))$，$\text{rem} = \text{miss} - \text{deltaTok}$
  - $\text{missDelta} = w_{\text{miss}} \cdot \text{deltaTok}$
  - 若**发生纪元淘汰**（$d_{in} < -1500$）**或前缀显著坍缩**（$\text{prefixDrop} > 1024$）：
    - $\text{breakTok} = \text{prefixDrop} > 1024 \;?\; \min(\text{rem}, \text{prefixDrop}) \;:\; \text{rem}$
    - $\text{missBreak} = w_{\text{miss}}\cdot\text{breakTok}$，$\text{missTail} = w_{\text{miss}}\cdot(\text{rem}-\text{breakTok})$
  - 否则：$\text{missBreak}=0$，$\text{missTail} = w_{\text{miss}}\cdot\text{rem}$

### 5.3 精确可加不变量

$$\text{hitBase}+\text{hitGrowth}+\text{missBreak}+\text{missDelta}+\text{missTail}+\text{outCost} = \text{ETok}_i$$

该恒等式对每个调用**精确成立**（浮点误差 $\le 10^{-6}$），与权重剖面无关，也无需对窗口做插值或近似。六项含义：

| 项 | 归因 |
| :--- | :--- |
| `hitBase` | 纪元起点的稳定缓存前缀复用收益 |
| `hitGrowth` | 纪元内增长的命中前缀——**缓存保留是否过量**的核心信号 |
| `missBreak` | 压缩/淘汰/前缀坍缩造成的被迫重算 |
| `missDelta` | 真实新增输入的增量成本 |
| `missTail` | 未命中但仍落在缓存前缀范围内、未被缓存覆盖的尾部成本 |
| `out` | 模型输出成本 |

封窗与 Session 视图均以调用数等权平均给出六项均值，便于与 `eTokPerCall` 逐项对账。

---

## 6. 广义 EOQ 上下文缓存均衡三元组

把“上下文纪元长度”类比订货批量：纪元太短则每次淘汰都要重付修复成本（under-cached）；纪元太长则输出随上下文线性增厚、命中增长成本持续累积（over-retained）。v2.0 定义以下三元组，当且仅当会话存在 **至少 2 个纪元且有至少 1 个由淘汰开启的纪元** 时输出：

### 6.1 观测参数

- $k_{\text{obs}}$：平均纪元长度（`observedLength`）= 总调用数 / 纪元数。
- $d_M$：淘汰代价，$\max(500,\ \overline{\text{miss}}_{\text{evict}} - \overline{\text{miss}}_{\text{steady}})$。稳态集合排除淘汰首通调用。
- $g$：纪元内正常增长步长，取非重置步中 $-500 \le d_{in} \le 4000$ 的均值，下限 100，无样本时取 700。
- $\gamma_{\text{out}}$：输出随步数的非负增长斜率估计，取前后半段输出均值差除以平均跨度，截断为 $\ge 0$；数据不足时为 0。

### 6.2 三元组公式

**最优纪元长度 $K^*$（`optimalLength`）**：

$$K^* = \sqrt{\frac{2 \cdot \max(0.01, w_{\text{miss}}-w_{\text{hit}}) \cdot d_M}{\max(10^{-6}, w_{\text{hit}} \cdot g + w_{\text{out}} \cdot \gamma_{\text{out}})}}$$

**缓存均衡指数 CBI（`balanceIndex`）**：

$$\text{resetAmort} = \max\left(1, \frac{\max(0.01, w_{\text{miss}}-w_{\text{hit}}) \cdot d_M}{\max(1, k_{\text{obs}})}\right), \qquad \text{CBI} = \frac{\overline{\text{hitGrowth}}}{\text{resetAmort}}$$

| CBI 区间 | `balanceZone` | 解读 |
| :--- | :--- | :--- |
| $\text{CBI} < 0.6$ | `under_cached` | 缓存保留不足，淘汰修复成本主导 |
| $0.6 \le \text{CBI} \le 1.6$ | `balanced` | 纪元长度接近经济最优 |
| $\text{CBI} > 1.6$ | `over_retained` | 上下文保留过长，命中增长/输出增厚成本主导 |

**失衡超额成本 $\Delta E_{\text{imb}}$（`excessETokPerCall`）**：

$$\Delta E_{\text{imb}} = \frac{w_{\text{hit}} g + w_{\text{out}} \gamma_{\text{out}}}{2 \cdot \max(1, k_{\text{obs}})} \cdot (k_{\text{obs}} - K^*)^2$$

**相对短纪元盈亏平衡长度 $K_{BE}$（`breakEvenVsShort5`）**：

$$K_{BE} = \frac{(K^*)^2}{5}$$

即相对“每 5 步淘汰一次”的短纪元策略，在 $K_{BE}$ 处总成本相等；$k_{\text{obs}} > K_{BE}$ 时继续保留缓存的边际收益转为负。

> [!NOTE]
> 三元组是诊断事实，不是控制指令。它只报告当前纪元的均衡状态与潜在超额成本，不改变调度、缓存策略或任何 gameplay 决策（对齐 `AGENTS.md` §2）。

---

## 7. 抗峰谷与抗偏斜鲁棒性验证结果（v1.0 实测保留）

基于 `2026-11-25` 稳态真实运行窗口（`91` 个 2 分钟窗口），人为注入四类极端扰动后的漂移率实测对比：

| 扰动压测场景 | 朴素算术均值漂移 | 纯全局 `IQM` 漂移 | **`STEH` 漂移** |
| :--- | ---: | ---: | ---: |
| **注入 +10% 极端风暴尖峰（`25 M ETok/h`）** | `+28.6%` | `+3.2%` | **`+2.4%`** |
| **注入 +20% 空挂死谷窗口（`0.3 M ETok/h`）** | `-15.7%` | `-6.1%` | **`0.0%`** |
| **场景偏斜：65% 时间处于高频突发交互** | `+4.8%` | `+6.1%` | **`0.0%`** |
| **场景偏斜：60% 时间处于低频后台巡航** | `-6.9%` | `-8.2%` | **`0.0%`** |

跨 13 个独立长时会话（均 $\ge 20\text{ min}$）的场间变异系数（CV）实测为 **`8.6%`**，优于朴素等效均值的 `9.6%`。

> 本节数据基于 v1.0 权重（`0.10 / 1.00 / 1.50`）与 `STEH-RT-v1` 阈值测得，作为方法学鲁棒性证据保留；v2.0 权重剖面与阈值不改变 IQM/分档合成的抗扰动机制。

---

## 8. v1.0 历史基准（历史参考，冻结保留）

> 本节表格为 **v1.0 口径历史参考**，数值基于 `STEH-RT-v1` 分档阈值（`90 / 480 / 780 actions/h`）与 v1.0 权重测得。新增会话应按 §3 的 `STEH-RT-v2` 阈值与模型感知权重重新计算，不作为当前验收基线。

### 8.1 `STEH` 标准总分与分档演进表

| 版本 / 会话标识 | 有效窗口数 (置信度) | $\widehat{R}_{\text{cruise}}$ | $\widehat{R}_{\text{normal}}$ | $\widehat{R}_{\text{burst}}$ | `ETok/Call` (IQM) | `Calls/Action` (IQM) | **`STEH` 总分 (`M ETok/h`)** | 参考时薪 (`@¥2/M`) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **优化前 12h 全量 (`curio-test-01-1405`, `8,817` calls)** | 320 (`standard`) | 4.735 | 6.119 | 7.012 | 7,756 | 1.156 | **5.952** | ¥11.90 / h |
| **优化前稳态基线 (`09:49–12:57`, `2,391` calls)** | 91 (`standard`) | 4.262 | 5.646 | 6.555 | 7,730 | 1.103 | **5.482** | ¥10.96 / h |
| **优化后 P0–P3 (`curio-test-01-1815`, `754` calls / `50.2m` 活跃)** | 25 (`standard`) | **4.449** | 6.130 | 6.615 | **6,871** | 1.282 | **5.807** | ¥11.61 / h |

### 8.2 `curio-test-01-1815`（P0–P3 合入后）相对优化前基线详细量化对比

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

**核心归因结论（v1.0 历史结论）**：
1. **单步开销实降 `11.1% ~ 15.4%`**：P0（唤醒去重、背包槽位合并、`fast` 零被动检索）、P1（错参内联签名自愈）、P2（多步 Run `<runtime_context>` 前缀锚定，覆盖 `44.3%` 后续步并将 Miss 压至 `2,037`）、P3（常驻工具 Schema 瘦身）已全部达成单步降本与提速（耗时 `-28.6%`）目标。
2. **总分 `STEH` 持平微升的唯一原因在因子 ②（`Calls / Action` `+16.2%`、`Runs / Min` `0.99 → 2.01`）**：异步长技能执行期间“完成事件唤醒 + `schedule_wakeup` 定时唤醒”双重触发、同回合重复 `schedule_wakeup` 冲突报错衍生额外纯文本收尾步，以及 `skill__status` 状态轮询抵消了单步降幅。

---

## 9. 仓内实现与线协议映射

v2.0 的全部新增字段均为**向后兼容的可选字段**，旧读取方忽略即可：

| 线协议类型（`api-types.ts`） | 字段 | 说明 |
| :--- | :--- | :--- |
| `StehPricingWeightsView` | `hit` / `miss` / `out` / `model?` | 本次读取解析出的权重与模型标签 |
| `StehETokBreakdownView` | `hitBase` / `hitGrowth` / `missBreak` / `missDelta` / `missTail` / `out` | 六项 ETok 分解（均值） |
| `StehEpochBalanceView` | `epochs` / `observedLength` / `optimalLength` / `balanceIndex` / `excessETokPerCall` / `breakEvenVsShort5?` / `balanceZone` | EOQ 三元组 |
| `StehSealedWindowView` | `callsPerHour?` / `runsPerHour?` / `eTokPerAction?` / `breakdown?` | 封窗四因子与分解 |
| `StehTailCallView` | `runId?` / `inputTokens?` / `cacheReadTokens?` / `cacheMissTokens?` / `outputTokens?` | 尾部调用证据字段 |
| `SessionStehTelemetryView` | `weights?` / `breakdown?` / `epochBalance?` | 会话级聚合 |

**读取路径**：`GET /api/v1/sessions/:sessionKey` 会按 Session 绑定的 Profile 解析 `models.fast` 并传入 `readSummary`，使历史日志也直接套用模型感知权重。解析出的权重参与 `summaryCache` 失效键，同一 Revision 下切换模型或覆盖权重不会命中旧快照。

**持久化兼容**：JSONL 仍为 `v: 1`；缺少 `rid` / `model` 的旧行照常解析，非法值（空串、非字符串）被忽略而非拒绝整行。

**离线参考实现**：`packages/control-plane/src/steh-telemetry.ts` 提供 `resolveStehPricingWeights()`、六项分解与 EOQ 三元组的唯一事实来源。离线分析脚本应复用同一权重解析与分解定义，不得另行估算。

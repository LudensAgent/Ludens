# ADR 0031 --- Token Hysteresis for History Trimming

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（KB1 实现、真实饱和前后对比与评审完成） |
| 日期 | 2026-11-21 |
| 批次 | KB1 |
| 基线 | `integration/framework` @ `43b3b5e`（KB4 证据之后） |
| 唯一台账 | `docs/tasks/framework-integration/known-issues-tool-contract-and-cache.md` |
| 证据 | `docs/tasks/framework-integration/evidence/kb1-token-hysteresis.md` |
| 相关 ADR | 0005 Context Engine；0030 Cache-Ordered Request Layout |

## Context

ADR 0030 §8 用条数高/低水位（`maxHistoryMessages` / `historyRetainMessages`）稳定历史
窗口的起点，但不限制 token。历史池填满后，选择器从完整候选历史重选，逐组丢弃最旧历史
直到不超过池；预算固定时，每次追加都会再裁掉最旧组，起点每轮前移。

KB4 的逐次归因和真实饱和剧本确认了后果：deliberate、48,000 token 预算、80/56 条数
水位、100 条种子消息，5 次调用每次 `over_limit` 裁剪都把起点前移 2 条，首个差异段均为
`history@0`，provider cache read 全部为 0（0 / 114,705）。同一模型的追加式剧本从第 3
次调用开始命中，加权 23.3%；12 次追加式冒烟第 2 次及以后命中均值 74.7%。

约束：

- 保持组边界、当前 Turn、pinned 消息和必需动态内容；不得为缓存删除 Agent 需要的证据。
- 检索大小仍不得挤占历史池；硬输入预算不变。
- 不引入游戏专属逻辑；决策留在 `@ludens/core/context`。
- 必须说明边界如何跨 build 保持或如何确定性重算，并区分可观察与不可观察状态。

## Decision

### 1. Token 高低水位

- 高水位 `H` 仍是 ADR 0030 的历史池：`total - fixed - pinned - required tail`。
- 低水位 `L = floor(H * 0.8)`（`HISTORY_RETAIN_TOKEN_RATIO`）。
- 仅当保留集合超过 `H` 时，从最旧的已保留组开始丢弃，直到不超过 `L`。

### 2. 边界的保存与恢复

- 每个 Session 在内存中保存上一次成功构建的最旧**可选**历史组 id
  （`historyStartGroupId`，最多 64 个 Session，LRU 淘汰）。
- 下一次构建若该组仍在条数窗口内，仅从该组开始保留可选历史；更旧的组继续排除，直到
  保留集合再次超过 `H`。
- 组边界不拆分；pinned/当前 Turn/必需动态内容仍先于历史池扣除。
- 边界缺失、过期、compaction/锚点变化或条数窗口前移时，回退到条数窗口内的完整候选
  集，再从高/低水位重新裁剪。计数窗口仍按 ADR 0030 的块公式推进。
- 投影在历史选择之前应用，保持组 id 与顺序，只改变 `tokenCount`。携带边界仍然有效；
  历史池按投影后的 token 重算，超过高水位时从边界裁到低水位。组 id 缺失时按回退规则
  处理。
- 恢复（进程重启）后没有内存边界，第一次构建按上述规则重新裁到低水位；之后的构建保持
  返回的边界。因此“相同输入得到相同选择”限定为**相同输入 + 相同边界状态**；不同历史
  或不同进程可能得到不同的起点。这是可观察的、确定性的回退，不是隐藏的随机性。

### 3. 诊断

- 保留集合之外的旧组继续以 `over_limit` 报告，因此 `trimReasons` 与
  `trimmedMessageCount` 是“当前排除量”，不是单次新裁剪量。trace 的
  `history.firstMessageId` 反映实际起点。
- `unreadHistory` 仍由 ADR 0030 的条数窗口决定；token 边界不写回 Active Context。

## Alternatives

1. **保持贪心裁剪到高水位。** 饱和剧本 cache read 为 0；每次追加移动起点。已由 KB4
   证据否定。
2. **每次从完整候选历史重算，不保存边界。** 旧组会重新进入候选并再次触发裁剪，起点
   仍可能每次前移；无法保持边界。
3. **把边界写入 Active Context。** 需要 P1 schema 变更、迁移与过期状态处理；ADR 0030
   已选择不写回窗口起点。内存边界 + 确定性回退避免该成本。
4. **不同低水位。** 真实饱和 5 次调用对比：0.7 保持起点、保留 36–44 条、加权命中
   76.9%；0.8 保持起点、保留 42–50 条、77.4%；0.9 第 4 次移动、保留 47–51 条、
   58.2%。0.8 接近 0.7 的缓存收益且保留更多历史，因此作为默认。离线非饱和剧本显示
   当前 80% 使估算可缓存前缀下降约 4–5 个百分点；其他水位仍需更多剧本验证。

## Consequences

- 真实饱和剧本：加权 cache read 0.0% → 73.1%；历史起点保持 6 次调用后移动一次，
  移动那次未命中，下一次恢复。
- 首次越界保留的历史少于贪心裁剪（42 条 vs 52 条）；随后追加恢复到相同量级。Agent
  仍可通过 Memory / Knowledge / Transcript 工具主动取证；本轮剧本未发现必要证据缺失，
  真实游戏运行仍需观察。
- 离线非饱和 `bench:cache`：Run 内 79.7%、普通 Run 内 83.2%、跨 Run 首次 65.4%，
  相对原文档下降约 4–5 个百分点，作为取舍记录。
- 边界只在内存；重启后第一次构建会重新裁到低水位。本进程内“新建 engine”的确定性
  重算已测试；跨进程缓存行为未验证。
- 固定提示/工具/当前 Turn/tail 开销变化时重算历史池：缩小则从携带边界裁到新的低
  水位；增大则保持边界，更旧的组不会自动回流，直到 compaction、重启或计数窗口前移。
  单向滞回是刻意取舍。
- `over_limit` 与 `trimmedMessageCount` 表示当前排除量（含边界之外的旧组），不是
  单次新裁剪量。
- 费用未计算（未提供单价）；保留历史首次下降（52→42，0.8）后恢复，真实游戏中的
  取证充分性未验证。
- B-2 的稳定 tail 预留与 B-3 的历史 token 压力未评估。

## Validation

- `packages/core/test/context/selector.test.ts`：表驱动覆盖首次越界裁到低水位、追加
  保持、再次越界移动、过期边界回退、计数窗口优先、固定开销增大后重裁、pinned 组
  共存与无可选历史。
- `packages/core/test/context/engine.test.ts`：两次构建间保持/移动，以及新建 engine
  时无内存边界的确定性重算。
- 全部 core 测试与 `tsc --noEmit` 通过（数量以批次记录为准）；selector 行/分支/
  函数覆盖 100% / 98.05% / 100%，context-engine 新增代码全部覆盖。
- 真实 provider 前后对比（0.8 加权 0.0% → 73.1%）、低水位 0.7/0.8/0.9 对比与离线
  基准见证据文档。

# KB4 — 逐次调用归因证据

- 日期：2026-11-21（Asia/Shanghai）
- 范围：B-4 观察与归因基础设施
- 结论：**基础设施完成**；真实 provider 饱和样本仍待授权运行

## 1. 记录内容

`debug.llmTrace: true` 时，每次模型调用写入
`sessions/<sessionKey>/llm-traces/<callId>/`：

| 文件 | 内容 |
|---|---|
| `input.json` | 映射前的 `ModelRequest`：`messages`、`tools`、`reasoning`、`metadata` |
| `output.json` | provider 原始 `ModelResponse`，含归一化 `usage` |
| `meta.json` | `callId`（trace 目录身份，冲突时加后缀）、`requestId`（经格式校验的 `ModelRequest.requestId`，即模型调用 ID；原值不合格时回退为 `trace-*`）、时间、`model`、消息/工具数量、`runId`、`turnId`、耗时、状态；成功时新增 `usage`（input / output / total / cache read / cache miss / cache write，缺失字段不写） |

`context:build_after` hook 逐次提供：`modelCallId`、
`estimatedInputTokens`、`estimatedCacheablePrefixTokens`、`cacheBreak`、
`cacheBreakIndex`，以及本次新增的 `history` 对象（含 `firstMessageId`、
`firstTranscriptSequence`、`messageCount`、`trimmedMessageCount`、
`trimReasons[{ reason, messageCount }]`）。

## 2. 对齐口径

- 关联键：用 `meta.json` 的 `requestId` 对齐 `context:build_after` 的
  `modelCallId`。Context Engine 在 `assembler.ts` 把 `requestId` 设为
  `modelCallId`，Agent Loop 以 `request.requestId` 作为 `modelCallId`。
  `callId` 只是 trace 目录身份；同一请求 ID 重复时目录会加后缀，因此不能
  单独用它做关联。
- 逐次可对齐列：模型、Run、调用 ID、输入 token、cache read、cache miss、
  cache write、首个差异段、`history@k`、历史首条消息 ID 与转录序列、
  历史消息数、裁剪消息数、分原因裁剪数。
- 控制台加权比例：对同时上报输入 token 与 cache read 的样本计算
  `Σ cacheReadTokens / Σ inputTokens`。未上报 cache read 的样本从比例中
  剔除并单列。未命中总量为 `Σ cacheMissTokens`；费用仅在提供单价时按
  单价换算。

## 3. 缺失样本判定

| 情况 | 处理 |
|---|---|
| trace 目录/`meta.json`/`input.json`/`output.json` 缺失或不可解析 | 该调用不可观察，排除并列出 |
| `meta.json` 没有 `requestId` | 旧 trace；回退到 `callId` 对齐，并标注 |
| 成功调用没有 `usage` | provider 未上报；输入/cache 字段记为未知，不按 0 计算 |
| 没有 `cacheReadTokens` | 从加权比例中剔除，单列 |
| 没有 `cacheBreak` | 该 Session 的首个基线调用，或没有上一次请求 |
| trace 中 `history` 缺失 | 旧构建产生的 trace；不参与历史起点对齐 |
| 历史首条消息是摘要 | 摘要没有自身转录序列；`history.firstTranscriptSequence` 省略，摘要的覆盖区间不代表某条具体消息 |
| `context:build_after` 缺失 | 无法归因首个差异段；保留 trace 的 usage |

## 4. 验证

- 离线测试：`packages/core/test/context/engine.test.ts` 断言
  `trace.history` 的首条消息、转录序列、历史/裁剪计数与 `over_limit` 原因；
  `packages/core/test/hooks/wrappers-edge.test.ts` 断言新字段进入
  `context:build_after` 载荷；`packages/core/test/hooks/manager.test.ts`
  断言非法历史计数与未知裁剪原因被拒绝；`packages/composition/test/llm-trace.test.ts`
  断言 `meta.json` 与 `list` 摘要包含 provider usage（含 cache read/miss/write）、
  usage 缺失时不写入、损坏的 usage 被跳过，以及目录冲突时 `requestId` 保留原始调用 ID。
- 真实 provider：使用 `DEEPSEEK_API_KEY` 运行了 4 次“历史窗口滑动”和 4 次
  “历史追加”剧本，以及 12 次追加式缓存冒烟。结果见
  `kb4-provider-attribution.md` 与 `kb4-provider-cache.md`：`requestId`
  与模型调用 ID 全部对齐，`meta.json` usage 与 `output.json` 逐次一致；
  滑动窗口场景首个差异段为 `history@0`、cache read 为 0，追加场景
  cache read 从第 3 次开始命中，加权比例 23.3%。费用未计算（未提供单价）。
- 饱和样本：deliberate、48,000 token 预算、条数水位 80/56、100 条种子消息，
  5 次真实调用。每次 token 裁剪（`over_limit`）把历史起点前移 2 条，首个
  差异段均为 `history@0`，provider cache read 全部为 0；加权 0.0%
  （0 / 114,705）。见 `kb4-provider-saturation.md`。B-1 的滞回比较尚未实施。
- 未启动 Minecraft、未连接游戏 Session。

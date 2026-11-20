# KB4 real-provider attribution

- 日期：2026-11-21（Asia/Shanghai）
- 模型：`deepseek-chat`
- 密钥：从 `E:/LudensAgent/ludens-terminal/.env` 的 `DEEPSEEK_API_KEY` 读取，未写入任何日志、trace 或文档
- 口径：Context Engine 构建请求，真实 provider 调用，`debug.llmTrace` 记录 `input.json` / `output.json` / `meta.json`

## 1. 场景 A：历史窗口滑动

初始 20 条消息，`maxHistoryMessages: 20`。每次调用后追加一轮对话，窗口起点随之前移。

| 调用 | requestId | 目录 callId | 输入 | cache read | cache miss | 输出 | 首个差异段 | 历史首条 | 首序列 | 历史条数 | 裁剪数 | 裁剪原因 |
|---:|---|---|---:|---:|---:|---:|---|---|---|---:|---:|---|
| 1 | mcall_kb4_1 | mcall_kb4_1 | 645 | 0 | 645 | 29 | none | msg_u_0 | 1 | 20 | 0 | none |
| 2 | mcall_kb4_2 | mcall_kb4_2 | 628 | 0 | 628 | 32 | history@0 | msg_u_1 | 3 | 20 | 0 | none |
| 3 | mcall_kb4_3 | mcall_kb4_3 | 611 | 0 | 611 | 21 | history@0 | msg_u_2 | 5 | 20 | 0 | none |
| 4 | mcall_kb4_4 | mcall_kb4_4 | 594 | 0 | 594 | 25 | history@0 | msg_u_3 | 7 | 20 | 0 | none |

加权 cache read 比例：0.0%（0 / 2,478）；cache miss 2,478。

## 2. 场景 B：历史追加（起点稳定）

初始 2 条消息，`maxHistoryMessages: 20`。每次调用后追加一轮对话，窗口起点保持 `msg_u_0`。

| 调用 | requestId | 目录 callId | 输入 | cache read | cache miss | 输出 | 首个差异段 | 历史首条 | 首序列 | 历史条数 | 裁剪数 | 裁剪原因 |
|---:|---|---|---:|---:|---:|---:|---|---|---|---:|---:|---|
| 1 | mcall_kb4_1 | mcall_kb4_1 | 221 | 0 | 221 | 32 | none | msg_u_0 | 1 | 4 | 0 | none |
| 2 | mcall_kb4_2 | mcall_kb4_2 | 257 | 0 | 257 | 32 | history@4 | msg_u_0 | 1 | 6 | 0 | none |
| 3 | mcall_kb4_3 | mcall_kb4_3 | 293 | 128 | 165 | 31 | history@6 | msg_u_0 | 1 | 8 | 0 | none |
| 4 | mcall_kb4_4 | mcall_kb4_4 | 329 | 128 | 201 | 32 | history@8 | msg_u_0 | 1 | 10 | 0 | none |

加权 cache read 比例：23.3%（256 / 1,100）；cache miss 844。

## 3. 对照：12 次追加式冒烟

`evidence/kb4-provider-cache.md` 记录了同一模型、12 次调用的追加式剧本：总输入 9,405，cache hit 7,167，cache miss 2,238，输出 684；第 2 次及以后 provider 命中率均值 74.7%。该剧本的离线前缀重新计算在调用 11–12 出现重置（predicted ratio 降至约 18.6%），但 provider 报出的 hit 仍为 896，说明 provider 的块统计与本地估算不同。

## 4. 结论

- `meta.json` 的 `requestId` 与模型调用 ID 一一对应；`callId` 仅作为目录身份。4 + 4 次调用全部对齐。
- `meta.json` 的 `usage` 与 `output.json` 的 usage 在输入、cache read、cache miss、输出上逐次一致。
- 场景 A 的 `cacheBreak: history@0` 且 provider cache read 为 0，与“历史起点每轮前移”一致；场景 B 的起点稳定，首个差异段落在追加位置，provider 从第 3 次开始命中。
- 因此可以用同一批 trace 复算加权比例（场景 A 0.0%，场景 B 23.3%），并单列 cache miss；费用未计算，因为未提供单价。
- 局限：本轮两个剧本的输入预算为 16,000 token、实际输入不超过 645 token，没有执行 64,000 token 饱和回放，也没有做 B-1 的滞回比较。B-1 仍需单独的饱和样本和决策。

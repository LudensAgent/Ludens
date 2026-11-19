# E5-GC2-C / GC2-D 验收矩阵

日期：2026-11-19。范围：L6.6-E Progress Reliability Closure。
证据级别：除非另行标注，均为 **controlled**（生产 ledger/runtime + 受控
transport/port），**不是**真实 Minecraft E4。真实游戏相关项按合同要求
标记 NOT RUN，不用 fake transport 冒充。

## E5-GC2-C Disconnect / Reconnect — **PARTIAL（controlled）**

受控 `ActionFakeBot.end` 断线与新 OS 进程（独立子进程 + file journal
+ controlled replay）已 PASS；**真实 transport 重连**与真实 Minecraft
仍 NOT RUN，因此本批保持 PARTIAL。机器可读版本见
`e5-gc2-disconnect-reconnect.json`。

| 场景 | 结果 | 证据 / 说明 |
|---|---|---|
| 同进程断线（transport end） | PASS（controlled） | `operation-progress.test.ts` "a same-process disconnect fences the pre-disconnect reporter"：bot end 后旧 reporter 被 environment fence 拒绝、无静默重连、adapter 拒绝再次 initialize；重连由新 owner 场景覆盖 |
| 新 Adapter owner | PASS（controlled，读路径） | `operation-progress-replay.test.ts` "a new adapter owner can replay historical progress"：新 owner 读取历史 admission environmentRevision，事件级 environmentRevision 一并断言；新写入被 GC1-C fence 拒绝 |
| 新 Runtime（同进程，新实例，共享 file journal） | PASS（controlled） | `progress-replay-reconciliation.test.ts` "a new runtime reconciles replay from the same file journal"：runtime A ingest → shutdown → runtime B recover 追加 replay 2,3 |
| 新 OS 进程 | PASS（controlled） | `live-progress-restart.test.ts`：writer 子进程写入 seq1 并退出；独立 recovery 子进程共享 file journal，recover 追加 seq2/3、watermark=3、1 次 replay；第二次恢复从 watermark=3 起、不重复追加 |
| sourceEpoch 变化 | PASS（controlled） | GC1-C 七字段 fence 表（sourceEpoch 行）+ GC2-B replay environment mismatch 测试；旧 reporter/subscription 被拒 |
| worldGeneration 变化 | PASS（controlled） | GC1-C 七字段 fence 表（worldGeneration 行）拒绝旧 reporter；replay 只比较 admission environmentRevision |
| replay retention gap | PASS（controlled） | GC2-A retention 测试（[3,4]、retentionGap=true）+ GC2-B gap 持久化/空页诊断 |
| replay unsupported | PASS（controlled） | GC2-B capabilities 表：unsupported 与 missing method 均报告，不当作零进度 |
| operation unknown | PASS（controlled） | GC2-B `unknown_operation` 分支；unknown 保持 unknown，不推断 |
| operation terminal | PASS（controlled） | GC2-B terminal-first：`getOperationStatus` terminal → 跳过 replay |
| 真实 Minecraft | NOT RUN | 无真实 server/SDK 环境 |

## E5-GC2-D Shutdown / Cancellation — **PASS（controlled）**

机器可读证据：`e5-gc2-shutdown-cancellation.json`（cancellation 测试生成）。

| 场景 | 结果 | 证据 / 说明 |
|---|---|---|
| Bounded Drain 或 Explicit Incomplete | PASS（controlled） | GC1-A `progress-ingress` shutdown 测试、live shutdown 组合测试（status incomplete + whenSettled） |
| shutdown 不无限等待 | PASS（controlled） | `shutdownDrainTimeoutMs` 测试与 MindRuntime `timed_out` 组合测试 |
| cancellation 不被 progress backlog 阻塞 | PASS（controlled） | `progress-ingress.test.ts` "cancellation is not blocked by an in-flight progress write"：journal 进度写入被门闩阻塞时 cancel 仍返回；实现上 progress 持久化不再持有 execution 锁，由 ingress 负责有界 CAS 重试 |
| terminal 不被 coalescing | PASS（controlled） | `progress-ingress.test.ts` terminal flood / terminal-first drain 测试 |
| unsubscribe 幂等 | PASS（controlled） | Adapter `subscribeOperationProgress` / `subscribeProgress` 幂等测试 |
| 旧 reporter 不能恢复写入 | PASS（controlled） | Adapter invocation-token fence 测试（throw/return 后旧 reporter 拒绝）+ GC1-C environment fence |
| 真实 Minecraft | NOT RUN | 无真实 server/SDK 环境 |

## 未覆盖与后续

- 真实 transport 重连与真实 Minecraft 仍 NOT RUN；GC2-C 保持
  PARTIAL，不用受控断线或子进程测试冒充真实环境验收。
- GC2-B replay helper 的模块提取仍是后续重构项。

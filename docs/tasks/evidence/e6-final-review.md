# E6 Final Review — L6.6-E Progress Reliability Closure

日期：2026-11-19。审查基线：Ludens `dev/cability-system` HEAD
`244c310443080be01c6d244ad8907d3e2c6bf421`；Adapter
`feature/operation-progress` HEAD
`fa3d2670c3166bb8a65e3996217812c0c9fa94dc`。
Node v24.14.1。

## 结论（先行）

- **E6 Review 本身：完成**——两仓状态、证据、公共合同、跨层依赖与已知
  限制已核对，未发现未说明的阻塞或“总 PASS 掩盖单项缺失”。
- **L6.6-E：Partial / Blocked**。E4 真实 Minecraft、E5-GC2-C 真实
  transport 重连/真实环境仍未验收，不能标记 Complete。
- 本文件是 review 记录，不代表真实 E4 验收。

## 批次状态

| 批次 | 状态 | 依据 |
|---|---|---|
| L6.6-C | Complete（此前验收，不在本次重审范围） | 既有台账 |
| E1 | Complete | FX-01--FX-10、跨进程 writer crash/recovery |
| E2 | Complete | DN-01..DN-12；DN-11 双 recovery 进程，DN-12 独立 OS 进程 |
| E3 | PASS（controlled cross-process） | `live-recovery.test.ts`；不声称真实 Adapter E4 |
| E4 | **Not Run / Blocked** | 真实 Minecraft 120s long-running、进度、队列等未执行 |
| E5-GC1-A | PASS（controlled） | ingress/terminal/admission/duplicate/identity 测试与证据 |
| E5-GC1-B | PASS（controlled） | watermark/gap/legacy 测试与 `e5-gc1-watermarks.json` |
| E5-GC1-C | PASS（controlled） | Adapter 七字段 environment fence 与证据 |
| E5-GC2-A | PASS（controlled） | bounded replay、retentionGap/hasMore、cursor 上限 |
| E5-GC2-B | PASS（controlled） | Terminal-first reconciliation 与 `e5-gc2b-reconciliation.json` |
| E5-GC2-C | **PARTIAL（controlled）** | 同进程断线、新 owner、新 runtime、新 OS 进程 PASS；**真实 transport 重连 NOT RUN**；真实 Minecraft NOT RUN |
| E5-GC2-D | PASS（controlled） | bounded drain、shutdown、cancellation、terminal、unsubscribe、old reporter |
| E6 | Review completed（本文件） | — |

E5 矩阵中 `E5-GC2-12 Real Minecraft`：**NOT RUN**。

## 验证记录（最终基线）

- `npm run typecheck --workspaces`：4/4 PASS。
- `@ludens/execution`：154/154 PASS。
- Core 全量：**1987/1987 PASS**（含 120s LR-01；曾观察到一次 E3
  子进程 crash-injection 偶发未触发，单测/复跑通过，已记录）。
- Adapter：`npm run typecheck` PASS；全量 **635/635 PASS**。
- Adapter build：使用组合 overlay（B08 spatial 合同 + `d770085` replay
  execution）`npm run build` PASS（`built core and spatial entries`）。
- `npm pack` 使用同一 overlay PASS；独立消费者（仓库外目录）安装
  tarball + 合同工件：
  - `tsc -p consumer.ts` PASS（导入 `createMinecraftAdapter` 与
    `AdapterOperationProgressReplay*`）；
  - Node ESM 运行时 `import("@ludens/minecraft-adapter")` 成功。

## 证据清单

- `e5-gc1-ingress.json`、`e5-gc1-terminal-fence.json`、
  `e5-gc1-shutdown-propagation.json`、`e5-gc1-terminal-admission.json`
- `e5-gc1-adapter-epoch-fence.json`
- `e5-gc1-watermarks.json`
- `e5-gc2-adapter-replay.json`、`e5-gc2b-reconciliation.json`
- `e5-gc2cd-matrix.md`、`e5-gc2-disconnect-reconnect.json`、
  `e5-gc2-shutdown-cancellation.json`、`e5-gc2-new-process.json`

每个 JSON 含 commit SHA 与各自场景所需的上下文（Node/PID/executionId
或 sources）；矩阵类工件使用 `commit`+`node` 且 `pid` 不适用。证据等级
均明确为 controlled（或 NOT RUN），未冒充真实 E4。

证据完整性说明（如实）：`e5-gc1-ingress.json`、`e5-gc1-terminal-admission.json`、
`e5-gc2b-reconciliation.json` 等未逐项包含台账“证据目录”小节列出的全部
字段（如 operationId/environment/HWM bytes/gap/terminal/replay-invoke/
文件字节增长）；它们覆盖各自场景的关键事实，但不等同于完整模板。

## 公共合同与跨层边界

- `ExecutionPort` 新增可选 `readOperationProgress` /
  `getOperationStatus`；`SkillAdapterPort` replay 方法可选；缺能力时
  记录 unsupported 并延后 replay，不解释为零进度。
- Replay page 字段 `retentionGap` / `hasMore` / `nextCursor`；
  `retentionGap` 只表示请求相对的历史淘汰，`hasMore` 只表示分页。
- watermark 新增可选 `callId/path/environmentRevision` anchors；
  P6 progress evidence/record 新增可选 `environmentRevision`（≤256），
  旧 Journal 保持可读。
- Core P6 不导入 Adapter 层；Adapter 保留游戏细节；组合层通过既有
  seam 委托。未发现游戏特定逻辑泄漏进 Cognitive Core。
- L4 `SkillExecutionProgress.environmentRevision` 为**必填**（合同
  未发布，实现方可整体升级；文档未宣称其为可选）。P6 侧
  evidence/record/watermark 的对应字段为可选，旧 Journal 保持可读。
- 分支关系：`main` 与 `feature/operation-progress` 自 `8f0ef1e` 分叉
  （feature 含 Progress/Replay，main 含 B09/B10）。**未合并**；E6
  不把 feature 视为 main 的替代，集成点留待后续批次。

## 已知限制 / 未验收项

1. **E4 真实 Minecraft**：NOT RUN（无 server/SDK 环境）。
2. **E5-GC2-C 真实 transport 重连**：NOT RUN；受控 `ActionFakeBot.end`
   只证明 owner 终止与旧 reporter fence，不证明真实 Mineflayer 重连。
3. 新 OS 进程 replay 为 controlled 子进程 + file journal + controlled
   adapter，不等于真实 Adapter/世界。
4. R1-01 的 `closedExecutions`/identity 索引有界淘汰后，极端情况下依赖
   P6 durable fence/恢复重查；已在源码与台账注明。
5. replay reconcile helper 仍在 runtime 内，提取为 `progress-replay.ts`
   是后续重构项。
6. E3 子进程 crash-injection 偶发未触发的测试稳定性问题保留观察。

## Exit Gate

| Gate | 结果 |
|---|---|
| 两仓 Review / 证据一致 | PASS |
| 独立消费者验证 | PASS |
| E1/E2/E3 | 已完成（controlled） |
| E4 真实环境 | **NOT PASS（NOT RUN）** |
| E5 GC1-A/B/C、GC2-A/B/D | PASS（controlled） |
| E5 GC2-C | **PARTIAL** |
| E5-GC2-12 真实 Minecraft | **NOT RUN** |

**最终判定：E6 Review completed；L6.6-E 保持 Partial / Blocked，不标记
Complete，不将受控证据表述为真实 E4。**

## 审查记录

| 批次 | 审查 | 结果 |
|---|---|---|
| GC1-A（F1-F5） | code-review Standards/Spec + codebase-design | PASS（多轮，见台账） |
| GC1-A R1/R2 | Standards/Spec（+ settled delta） | PASS |
| GC1-A R1-01 | Standards/Spec | PASS |
| GC1-A Final-Admission | Standards/Spec | PASS（3 轮） |
| GC1-A P1 调度公平性 | Standards/Spec/Design | PASS（2 轮，Spec 在修复前代码验证失败） |
| GC1-A 重复 Terminal | Standards/Spec/Design | PASS（3 轮） |
| GC1-A Identity Conflict | Standards/Spec | PASS（2 轮） |
| GC1-B Watermark | Standards/Spec/Design | PASS |
| GC1-C Environment Fence | Standards/Spec | PASS（2 轮） |
| GC2-A Replay | Standards/Spec | PASS（2 轮） |
| GC2-B Reconciliation | Standards/Spec/Design | PASS（3 轮） |
| GC2-C/D | Standards/Spec/Design | PASS（3 轮；GC2-C 状态保持 PARTIAL） |
| GC2-C new OS process | Standards/Spec | PASS（2 轮） |
| E6 本文档 | 独立审计（证据一致性 + 合同/跨层/限制） | 完成；发现项已修正 |

E6 未产生生产代码变更；上述 code-review 已覆盖 E5 全部生产改动。

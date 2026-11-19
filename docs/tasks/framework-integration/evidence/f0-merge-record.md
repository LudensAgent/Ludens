# F0 合并记录 — framework branch consolidation

- 日期：2026-11-19
- 产出分支：`integration/framework`
- 上级任务卡：[F0-branch-consolidation.md](../F0-branch-consolidation.md)
- 执行进度：[F0-execution-tracker.md](../../../integration/F0-execution-tracker.md)
- 性质：合并审查，无功能改动

---

## 1. 分支与提交

| 角色 | 分支 | SHA |
|---|---|---|
| 第一父 | `dev/cability-system` | `b6dc3448e2f25e09e9df8e1792b90411f05ab09a` |
| 第二父（合并 1） | `dev/cognitive-resources` | `c1a3a13e383bf5f66c20c26b6c6f6a0224165eed` |
| 第二父（合并 2） | `dev/minecraft-adapter` | `9934a06dd20e508a832e17a82bd0b11128275d26` |
| 合并 1 | `merge(integration): combine cognitive resources with the capability system` | `2337b4aba5b9e71218a8aa0b4b8f186fa8789aa0`；树 `3109edf9eb69948918c36cdc5b85a91b3266876f` |
| 合并 2 | `merge(integration): add deferred wakeups and operator run mode` | `5324363bddaf28fb2972fdcd5e92e9ff179fd7e0`；树 `b23502c1ae6c8f05e139cc75b3c55d22cd37c75f` |

- 预览基线与预期一致：预览提交 `77238b2ad533d6534a67fc27fb6a0b0d18abb266`，树 `b23502c1ae6c8f05e139cc75b3c55d22cd37c75f`。
- `git diff --stat 77238b2 5324363` → 空；`5324363^{tree}` == `b23502c...`。合并结果与 2026-11-19 预合并预览完全一致。
- 合并提交信息与 F0-T1 指定文本一致，不含 Claude 署名或 co-author 行。
- 未带入 codex 分支的任何提交或文档；未删除任何 `dev/*` 分支。

## 2. 基线检查（批次 2）

| 命令 | 结果 |
|---|---|
| `npm ci` | 通过（added 7 packages） |
| `npm run typecheck` | 通过（capabilities / cognitive-resources / core / execution） |
| `npm test` | 通过，0 失败 |
| `node scripts/verify-capabilities-package.mjs` | `{"status":"ok"}` |
| `node --test --experimental-test-coverage "test/**/*.test.ts"`（各 workspace） | 通过 |

测试数（与预览基线一致）：

| workspace | tests | pass | fail | duration |
|---|---|---|---|---|
| capabilities | 251 | 251 | 0 | 1.45 s |
| cognitive-resources | 729 | 729 | 0 | 3.13 s |
| core | 2070 | 2070 | 0 | 127.32 s |
| execution | 154 | 154 | 0 | 0.94 s |

覆盖率（line % / branch % / funcs %）：

| workspace | line | branch | funcs |
|---|---|---|---|
| capabilities | 99.74 | 98.72 | 98.94 |
| cognitive-resources | 99.24 | 96.44 | 99.39 |
| core | 83.72 | 87.39 | 85.71 |
| execution | 92.89 | 96.79 | 88.10 |

环境：Node `v24.14.1`。

## 3. runtime 合并点语义审查（F0-T3）

行号以合并提交 `5324363` 的代码为准（批次 2、3 未改动代码）。

### 3.1 shutdown / cleanup 顺序 — PASS

- `shutdown` 先 `drainRun`（`packages/core/src/runtime/runtime.ts:6055-6079`）：`activeRun` 存在时按 `runPolicy` 中止并等待 `runCompletion`；超时写入 `runDrain` pending 后直接 `finish()`（`6081-6083`），不会跳过资源清理而是延后重试。
- Run 排空后执行 `composition.cleanupSteps`（`6175-6182`）。执行运行时 shutdown 内读取 `getProgressIngressShutdown()`（`2389-2397`），未完成时写入 `pending` 与 `progressIngress`（`2407-2445`）。
- `CleanupReport` 同时承载休眠 Run 证据（`activeRuns`）与进度资源证据（`progressIngress`）（`runtime/types.ts:666-684`），报告 `retryable`（`runtime.ts:5958-5961`）。
- 结论：唤醒 Run 进行中时 shutdown，`progressIngress` 的 pending 清理不会被跳过；drain 超时时两类清理都进入重试路径。

### 3.2 唤醒 Run 与进度事件 — PASS

- `startRun` 的 `runInProgress` 检查与置位在同步段完成（`runtime.ts:5090-5097`），并发启动抛 `session_busy`（`runBusy` 定义于 `3839`）。
- `deliverPendingNotices`（`5564-5583`）和 `processPendingEvents`（`5489-5503`）在启动前检查 `runInProgress`；`run()` 先等待投递队列再进入 `startRun`（`5433-5448`）。
- 唤醒 Run 由事件路径启动（`3119`、`3224-3235`）；未启动的唤醒被映射为可重试 pending（`packages/core/src/execution/notice-bridge.ts:384-391`、`470-478`）。
- 结论：同一 Session 不会并行启动两个 Run；第二个请求被拒绝或保留待重试。

### 3.3 `setNextRunMode` 与 pending 请求 — PARTIAL（既有缺陷，非合并引入）

- `setNextRunMode`（`runtime.ts:5536-5562`）在 `switchMode` 的同一 Session 锁内 acknowledge pending 并写入模式（`packages/core/src/reasoning/mode-manager.ts:475-499`）；操作员显式选择整体上压过 pending 请求，符合 `runtime/types.ts:723-732`、`reasoning/types.ts:126-131` 的契约。
- 缺口 1（注释/顺序）：`runtime.ts:5556-5557` 注释称「先切换、再消费」，实际先 acknowledge 后写模式；写模式失败时 pending 已丢失。
- 缺口 2（窄竞态）：`startRun` 的 `peekPendingRequest → evaluate → switchMode` 跨越多个 await（`runtime.ts:5126-5154`），操作员选择可插入其间，已 peek 的旧请求可能在清除后仍被应用。
- 结论：不是合并产生的语义冲突（在 `dev/minecraft-adapter` 单分支上行为相同）。修复涉及锁语义与公开契约，按 AGENTS §6.1/§7 需先批准；记录为后续项，不在 F0 内实施。

### 3.4 spatial 端口合并 — PASS

- `mergeContextPorts` 按 kind 取 `adapter.<kind> ?? caller.<kind>`（`runtime.ts:1515-1543`），同 kind 只保留一条来源；spatial 在 `1532` 选中、`1539` 输出。
- 端口种类/方法表加入 `spatial`（`587-603`），绑定 `overview`（`2982-3016`）。
- 结论：符合 ADR 0020 与 L3-E §5.2「同一来源只接一条」。

### 3.5 `resource__query` 描述遗漏 spatial — 已确认，仅记录

- 描述枚举缺少 `spatial`（`packages/core/src/extensions/resource-tools.ts:462-464`），而 `RESOURCE_KINDS` 包含它。按 F0 要求只记录，在 F1-T7 修复。

## 4. codex 改动甄别（F0-T4）

- D8 决策：codex `ff027c9` 的额外改动未评估、未采纳。本任务未复制或提交任何 codex 测试/代码。

## 5. 适配器仓库同步计划（F0-T7，只记录不执行）

盘点核实（`E:/LudensAgent/curio-minecraft-adapter`）：

- `main@6810933`（`merge(adapter): integrate operation progress and replay`）已合并 `feature/operation-progress`；迁移台账 §25.12、§26.9 仍写「未合并」，台账过期。
- `dist/operations/port.js` 不含 `readOperationProgress`，`dist/` 与 `ludens-minecraft-adapter-0.1.0.tgz` 早于合并。
- 契约产物由 `scripts/build-contract-artifacts.mjs` 从 Ludens 固定 SHA `d433b7a897c2e4852b0c23f63ea94856a3e9e6c5` 生成，不含 `dev/cability-system` 的 `AdapterOperationProgress*` 类型；`build-package.mjs` 优先使用 `../_b08-contracts` overlay。
- dev `tsconfig.json` 的 `paths` 指向 `../Ludens/packages/*/src`，即 Ludens 主工作区当前检出的分支，而非固定版本。

F6-T1 执行：把契约产物基线改为 `integration/framework` 的合并 SHA，重建 `dist/`，重新打包 tgz，更新迁移台账。F0 不执行。

## 6. 评审报告

```text
Code Review
- Mandatory skill: code-review（Standards + Spec 双轴）
- Specialized skills: differential-review（Trail of Bits，已安装并执行）
- Reason for specialized review: 跨层合并；对合并引入面做安全差异审计
- Review rounds: 1 轮双轴 + 1 轮 differential security review
- Findings fixed: 0
- Remaining findings: 6 项 code-review 后续项 + 3 LOW / 2 INFO 差异审计项
- Final result: PASS
```

差异审计补充：`differential-review` 对 `b6dc344..5324363`（`packages/core/src/runtime/`，2 文件 +232/−2）执行 DEEP 策略，报告见 [f0-differential-review.md](f0-differential-review.md)。结论 APPROVE：0 CRITICAL / 0 HIGH / 0 MEDIUM，3 LOW（新 API 负向分支缺测试、`getPendingEventCount` shutdown 语义、observer 顺序/活性契约），2 INFO。`packages/core/src/execution/` 在该区间无变更。

审查基线：`dev/execution`（`d433b7a`）→ 合并提交 `5324363`，聚焦 `packages/core/src/runtime/`、`reasoning/`、`hooks/`、`events/`、`execution/`。批次 2、3 未改动代码；文档提交不改变被审查的代码 diff，故评审结论对本合并结果继续有效。

- **合并完整性**：PASS。父提交、树、提交信息、非范围内容均符合 F0-T1。
- **Spec 轴**：合并要求全部满足；缺失项均为尚未执行的后续批次（基线、语义审查、本记录），非缺陷；无范围蔓延。
- **Standards 轴**：未发现合并引入的标准违规。发现项均位于被合并分支既有代码，见 §7。

## 7. 非阻塞后续项

1. `mode-manager.ts:477-499`：先 acknowledge 后写模式，与注释相反；写模式失败会丢失 pending。
2. `runtime.ts:5126-5153`：`startRun` 与 `setNextRunMode` 的窄并发竞态；修复需锁语义设计批准。
3. `runtime.ts:5544`：模式校验硬编码，未复用 `isReasoningMode`。
4. `docs/architecture/l3-existing-contract-inventory.md:355`：`MindRuntimeInst` 行号 `661` 过期，实际 `708`。
5. `resource-tools.ts:463`：`resource__query` 描述缺 `spatial`，F1-T7 修复。
6. 判断性异味：wakeup observer 回调重复、`CleanupProgressIngressPending.step` 使用 `string`、`CONTEXT_PORT_SOURCES`/`CONTEXT_RETRIEVAL_SOURCES` 双份维护。

以上均不阻塞 F0 合并；修复计划见执行进度文档 §7。

# F0 执行任务文档 — 分支合并与统一基线

- 上级任务文档：[F0-branch-consolidation.md](../tasks/framework-integration/F0-branch-consolidation.md)
- 合并记录：[f0-merge-record.md](../tasks/framework-integration/evidence/f0-merge-record.md)（批次 4 产出）
- 性质：仓库运维 + 合并审查，不新增功能
- 产出分支：`integration/framework`
- 本文档是 F0 实施的**唯一进度依据**。每批次开始前先读本文档，确认当前批次目标与待办。

---

## 1. 当前问题

框架在盘点时存在三条并行叶子分支，各自独立演进并共同修改了共享执行层：

| 分支 | 末端 SHA（盘点时） | 主要改动 |
|---|---|---|
| `dev/cability-system` | `b6dc344` | capability system、进度 ingress、cleanup pending、P6 恢复与 epoch fence；core 执行层大改（+63 文件量级） |
| `dev/cognitive-resources` | `c1a3a13` | cognitive resources、`runtime.ts` 中 spatial 端口接线 |
| `dev/minecraft-adapter` | `9934a06` | 延迟唤醒观察、操作员 run mode（`3041137`、`25c1e48`、`9934a06`） |

问题具体表现为：

1. **没有统一基线**：任何后续集成工作（F1+）都无法基于一条同时包含三支成果的分支开展。
2. **共享文件分叉**：三支都改过 `packages/core/src/runtime/runtime.ts` 与 `runtime/types.ts`，各自解决不同问题（进度 ingress / spatial 端口 / 唤醒 Run），文本冲突可能没有，语义冲突未知。
3. **验证口径缺失**：没有记录合并后的 typecheck / test / coverage 基线，后续无法判断回归。

## 2. 根因分析

- 三条分支从 `main` 分出后，core 执行层（runtime、execution）是共同修改面，但缺少「先合并、再继续演进」的收口动作。
- 合并动作本身简单（已由预览提交 `77238b2` 验证可自动合并），真正的风险在于**自动合并后的语义正确性**：cleanup 顺序、同一 Session 双 Run、run mode 优先级、spatial 端口来源唯一性。
- 因此本任务的根因处理不是「写兼容补丁」，而是「先建立可验证的统一基线 + 对合并点做语义审查」。

## 3. 改进方案

1. 以 `dev/cability-system` 为第一父创建 `integration/framework`，依次 `--no-ff` 合并另外两支。
2. 用预览提交的树 `b23502c...` 验证合并结果树一致（证明没有意外文件变化）。
3. 在合并分支上跑完整基线检查（typecheck、全部 workspace 测试、capabilities 校验、覆盖率）并记录数值。
4. 对 `runtime/runtime.ts`、`runtime/types.ts` 的合并点逐项语义审查，发现语义冲突才做最小修复并附回归测试；否则只记录结论。
5. 运行 `code-review`（及已安装的 `differential-review`），把合并记录写入 `evidence/f0-merge-record.md`。

## 4. 批次划分与修改范围

| 批次 | 对应任务卡 | 范围 | 预期结果 | 提交 |
|---|---|---|---|---|
| 批次 1 | F0 §2、F0-T1 | 前置检查、创建集成分支、两次 `--no-ff` 合并、树一致性验证 | 合并提交生成，`HEAD^{tree}` == `b23502c...`；本文档落库 | 合并提交 + `docs(integration): ...` 文档提交 |
| 批次 2 | F0-T2 | `npm ci`、`npm run typecheck`、`npm test`、capabilities 校验、各 workspace 覆盖率 | 全部通过，测试数不少于预览基线；数值记入本文档与合并记录 | 文档提交 |
| 批次 3 | F0-T3、F0-T4 | runtime 合并点 5 项语义审查；F0-T4 仅记录 D8 决策 | 每项有结论和行号；无冲突则不改代码；有冲突则最小修复 + 回归测试 | 文档提交（或 `fix(runtime)` + 文档） |
| 批次 4 | F0-T5、F0-T7 | 运行 `code-review`（必要时 `differential-review`）；写入合并记录；记录适配器同步计划 | 评审通过；`evidence/f0-merge-record.md` 完成 | `docs(integration): record framework branch consolidation` |
| 批次 5 | F0-T6 | 推送、main 快进建议、worktree 清理 | **需负责人确认后执行**；不删 dev 分支 | 无代码提交 |

批次外事项（明确不做）：不搬入 codex 分支改动（D8）；不删除远端分支；不修改既有 ADR 结论；不提交 codex 的 3 个未跟踪文档。

**提交策略（2026-11-19 更新）**：批次内的进度、评审与其他在范围内的文档更新，在工作进行中保持未提交；待该批次工作完成、必要检查与审核通过后，与该批次的最终状态**一次性提交**。不为每次文档更新单独创建 commit。该规则已写入 `AGENTS.md` §10。F0 已推送的既有提交不回写历史。

## 5. 验收标准

1. 合并结果树与 2026-11-19 预览树 `b23502c1ae6c8f05e139cc75b3c55d22cd37c75f` 一致，或差异有说明。
2. `npm run typecheck`、`npm test` 全部通过；测试数不少于：capabilities 251 / cognitive-resources 729 / core 2070 / execution 154。
3. `runtime/runtime.ts`、`runtime/types.ts` 五个合并点均有结论（含行号）。
4. `docs/tasks/framework-integration/evidence/f0-merge-record.md` 写入父分支 SHA、合并 SHA、树 SHA、检查结果、审查结论、评审报告块。
5. 适配器仓库契约产物刷新计划已记录（执行留到 F6）。
6. 每批次独立提交；提交信息符合 Conventional Commits，无 Claude 署名。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`

| 批次 | 状态 | 说明 |
|---|---|---|
| 批次 1 | 已完成 | 合并提交 `5324363`；树 == `b23502c...` |
| 批次 2 | 已完成 | typecheck/test/coverage 全部通过 |
| 批次 3 | 已完成 | 5 项语义审查完成；无合并引入缺陷 |
| 批次 4 | 已完成 | 合并记录 `evidence/f0-merge-record.md`；评审 PASS |
| 批次 5 | 已完成 | 已推送；4 个 worktree 已清理；main 未快进（等 F1） |

### 批次 1 记录

实施时间：2026-11-19

前置检查结果：

- `git status --short`：跟踪文件无改动；未跟踪项仅为 codex 文档、`docs/tasks/framework-integration/` 计划文档与本执行文档。
- `git diff --stat`：空。
- 当前分支：`dev/cability-system`。
- SHA 核对（本地 == `origin/*`）：
  - `dev/cability-system` = `b6dc3448e2f25e09e9df8e1792b90411f05ab09a`
  - `dev/cognitive-resources` = `c1a3a13e383bf5f66c20c26b6c6f6a0224165eed`
  - `dev/minecraft-adapter` = `9934a06dd20e508a832e17a82bd0b11128275d26`
  - 与盘点值一致。
- `E:/LudensAgent/Ludens-cognitive-resources` worktree：`status --short` 为空，位于 `dev/cognitive-resources@c1a3a13`。
- 预览提交 `77238b2ad533d6534a67fc27fb6a0b0d18abb266`，树 `b23502c1ae6c8f05e139cc75b3c55d22cd37c75f`，与文档记录一致。

合并结果：

- `git switch -c integration/framework dev/cability-system`
- 合并 `dev/cognitive-resources`：`--no-ff`，无文本冲突，`runtime.ts` 自动合并，178 文件变更。
- 合并 `dev/minecraft-adapter`：`--no-ff`，`runtime.ts`、`types.ts` 自动合并，10 文件变更。
- 合并提交：`5324363bddaf28fb2972fdcd5e92e9ff179fd7e0`（合并后的 HEAD）。
- 树校验：`git rev-parse HEAD^{tree}` = `b23502c1ae6c8f05e139cc75b3c55d22cd37c75f`，与预览树**完全一致**；`git diff --stat 77238b2 HEAD` 为空。
- 说明：树一致性校验在文档提交前于合并提交 `5324363` 上执行；随后本文档的提交会额外增加一个文件，不属于合并差异。

批次结论：通过。无冲突、无意外文件变化。运行时语义正确性留待批次 3。

#### 批次 1 专项审核（code-review：Standards + Spec 双轴）

- 审查点：`dev/execution`（`d433b7a`）→ `integration/framework`（`5324363`），聚焦 runtime / reasoning / hooks / events / execution 的合并相关部分。
- **合并完整性：PASS。** 父提交为 `2337b4a(b6dc344,c1a3a13)` 与 `5324363(2337b4a,9934a06)`；`git diff --stat 77238b2 HEAD` 为空；树一致；提交信息与 F0-T1 一致且无 Claude 署名；未带入 codex 内容；未删除任何分支。
- 未发现由合并本身引入的语义缺陷。以下为被合并分支既有代码上的审核发现，**不阻塞 F0 合并**，处置见 §7：

| # | 发现 | 位置 | 处置 |
|---|---|---|---|
| 1 | `setNextRunMode` 注释称「先切换再消费 pending」，实际 `switchMode` 在同一 Session 锁内先 acknowledge 再写模式；若写模式失败，pending 已丢失。 | `runtime.ts:5556-5561`、`mode-manager.ts:477-499` | 记录，后续修复（低概率错误路径） |
| 2 | `setNextRunMode` 与 `startRun` 的 pending 消费存在窄并发窗口：Run 在 `peekPendingRequest` 与 `switchMode` 之间时，操作员的显式选择可能被已清除的旧请求覆盖。 | `runtime.ts:5126-5153`、`mode-manager.ts:475-499` | 记录；修复涉及锁语义与公开契约，按 AGENTS §6.1/§7 需批准后再做 |
| 3 | `setNextRunMode` 硬编码 `mode !== "fast" && mode !== "deliberate"`，未复用 `isReasoningMode`；属重复枚举。 | `runtime.ts:5544` | 记录，后续清理 |
| 4 | `l3-existing-contract-inventory.md` 中 `MindRuntimeInst` 行号仍写 `types.ts:661`，实际为 `708`（合并前已偏移）。 | 文档第 355 行 | 记录，后续文档修正 |
| 5 | 合并提交类型 `merge(integration)` 不在 AGENTS §10 列举类型中。 | 两个合并提交 | 不修复：F0-T1 明确指定该提交信息，且 Conventional Commits 允许自定义类型 |
| 6 | 判断性异味：wakeup 观察回调重复、`CleanupProgressIngressPending.step` 使用 `string`、`CONTEXT_PORT_SOURCES` 与 `CONTEXT_RETRIEVAL_SOURCES` 同步维护等。 | runtime/types 多处 | 记录；均为既有分支代码，F0 不做无关重构 |

- 审核轮次：1（双轴并行）。无需要修复的合并阻塞项。

### 批次 2 记录

实施时间：2026-11-19；Node `v24.14.1`。

| 检查 | 结果 |
|---|---|
| `npm ci` | 通过，added 7 packages in 9s |
| `npm run typecheck` | 通过（capabilities / cognitive-resources / core / execution 均无错误） |
| `npm test` | 通过，0 失败 |
| `node scripts/verify-capabilities-package.mjs` | `{"status":"ok"}` |
| 覆盖率命令 | `node --test --experimental-test-coverage "test/**/*.test.ts"` |

测试基线（与预期完全一致，无回归）：

| workspace | tests | pass | fail | duration |
|---|---|---|---|---|
| capabilities | 251 | 251 | 0 | 1.45 s |
| cognitive-resources | 729 | 729 | 0 | 3.13 s |
| core | 2070 | 2070 | 0 | 127.32 s |
| execution | 154 | 154 | 0 | 0.94 s |

覆盖率基线（line % / branch % / funcs %）：

| workspace | line | branch | funcs |
|---|---|---|---|
| capabilities | 99.74 | 98.72 | 98.94 |
| cognitive-resources | 99.24 | 96.44 | 99.39 |
| core | 83.72 | 87.39 | 85.71 |
| execution | 92.89 | 96.79 | 88.10 |

批次结论：通过。测试数量不低于预览基线（251 / 729 / 2070 / 154），无失败。本批次无代码改动，因此不触发代码审核；覆盖率数值作为后续阶段基线。

### 批次 3 记录

实施时间：2026-11-19。审查对象：`integration/framework@5324363` 合并后的 `packages/core/src/runtime/`、`execution/notice-bridge.ts`、`extensions/resource-tools.ts`。逐项结论如下（行号以本批次 HEAD 为准，本批次无代码改动）。

1. **shutdown / cleanup 顺序 — PASS（附重试说明）。**
   `shutdown` 先 `drainRun`（`runtime.ts:6055-6079`）等待唤醒 Run 完成（`wait` 策略）或中止后等待；超时则写入 `runDrain` pending 并直接 `finish()`（`6081-6083`），不清空组合资源。Run 排空后执行 `composition.cleanupSteps`（`6175-6182`）；执行运行时 shutdown 内读取 `getProgressIngressShutdown()`（`2389-2397`），未完成时写入 `pending` 与 `progressIngress`（`2407-2445`）。`CleanupReport` 同时覆盖 `activeRuns`（唤醒 Run）与 `progressIngress`（`types.ts:666-684`），报告可重试（`5958`）。结论：两类资源都在同一报告内；drain 超时时进度清理延后到重试，而非被跳过。
2. **唤醒 Run 与进度事件 — PASS。**
   `startRun` 的 `runInProgress` 检查与置位同步完成（`runtime.ts:5090-5097`），并发第二个 Run 抛 `session_busy`（`runBusy` 定义于 `3839`）。进度通知投递 `deliverPendingNotices`（`5564-5583`）与 `processPendingEvents`（`5489-5503`）均在开始前检查 `runInProgress`；`run()` 先 `awaitDeliveryTail()` 再进入 `startRun`（`5433-5448`）。唤醒 Run 由事件路径启动（`3119`、`3224-3235`），启动失败被映射为可重试 pending（`execution/notice-bridge.ts:384-391`、`470-478`）。结论：同一 Session 不会并行启动两个 Run，第二者被拒绝或留待重试。
3. **`setNextRunMode` 与 pending 请求 — PARTIAL（既有缺陷，非合并引入）。**
   `setNextRunMode` 在 `switchMode` 的同一 Session 锁内先 acknowledge pending、再写模式（`mode-manager.ts:475-499`；入口 `runtime.ts:5536-5562`），操作员选择整体上压过 pending 请求，符合 `runtime/types.ts:723-732` 与 `reasoning/types.ts:126-131` 的意图。但存在两处缺口：
   - 注释称「先切换、再消费」（`runtime.ts:5556-5557`），实现顺序相反；若写模式失败，pending 已丢失。
   - `startRun` 的 `peekPendingRequest → evaluate → switchMode` 跨越多个 await（`runtime.ts:5126-5154`），操作员选择可插入其中；已 peek 的旧请求可能在清除后仍被应用（极窄窗口）。
   结论：不是合并产生的语义冲突（单分支上行为相同）；修复涉及锁语义与公开契约，按 AGENTS §6.1/§7 需批准，记录为 §7 遗留项。
4. **spatial 端口合并 — PASS。**
   `mergeContextPorts` 按 kind 取 `adapter.spatial ?? caller.spatial`，同 kind 只保留一条（`runtime.ts:1515-1543`，spatial 在 `1532`、`1539`），与 ADR 0020 / L3-E §5.2 一致。端口种类与方法表加入 `spatial`（`587-603`），绑定 `overview`（`2982-3016`）。
5. **`resource__query` 描述遗漏 spatial — 已确认，仅记录。**
   描述枚举为 memory / knowledge / cognitive / worldState / capability（`extensions/resource-tools.ts:462-464`），而 `RESOURCE_KINDS` 含 `spatial`。按 F0 要求只记录，留待 F1-T7 修复（见 §7 第 5 项）。

**F0-T4（D8 决策）**：codex `ff027c9` 的额外改动未评估、未采纳（D8）。本批次未复制任何 codex 测试或代码。

批次结论：通过。5 项均有结论；未发现由合并本身引入的语义缺陷，因此本批次无 `fix(runtime)` 提交。

### 批次 4 记录

实施时间：2026-11-19。

- 合并记录已写入 [`docs/tasks/framework-integration/evidence/f0-merge-record.md`](../tasks/framework-integration/evidence/f0-merge-record.md)，内容包括：三父分支与合并提交/树 SHA、基线与覆盖率、F0-T3 五项结论及行号、F0-T4（D8）、F0-T7 适配器同步计划、评审报告块。
- 评审复用批次 1 的 `code-review` 结果（Standards + Spec 双轴，1 轮）：批次 2、3 未改动代码，文档提交不改变被审查的代码 diff，结论继续有效。
- `differential-review` 已安装（Trail of Bits，全局）并对合并引入面（`b6dc344..5324363`，`packages/core/src/runtime/`，2 文件 +232/−2）执行 DEEP 审计，报告：[f0-differential-review.md](../tasks/framework-integration/evidence/f0-differential-review.md)。结果 APPROVE：0 CRITICAL / 0 HIGH / 0 MEDIUM，3 LOW（新 API 负向分支缺测试、`getPendingEventCount` shutdown 语义、observer 顺序/活性契约），2 INFO。`packages/core/src/execution/` 在该区间无变更。
- 结果：PASS。0 项需修复；非阻塞后续项记录于 §7。
- 适配器同步事实已在 `E:/LudensAgent/curio-minecraft-adapter` 复核：`main@6810933` 已合并 `feature/operation-progress`；`dist/operations/port.js` 无 `readOperationProgress`；契约产物基线仍为 `d433b7a`；`tsconfig.json` 的 `paths` 指向 `../Ludens/packages/*/src`。

### 批次 5 记录

实施时间：2026-11-19。状态：已完成（负责人已确认推送与全部清理）。

- 已核实 4 个待清理 worktree 均无未提交改动：
  - `E:/LudensAgent/ludens-base-review`（detached `f6a4e00`）
  - `E:/LudensAgent/ludens-merge-preview`（detached `77238b2`）
  - `E:/LudensAgent/Ludens/.claude/worktrees/l6-6a-f66`（`integration/l3-platform@00ab589`）
  - `E:/LudensAgent/Ludens-cognitive-resources`（`dev/cognitive-resources@c1a3a13`）
- 最终差异 `git diff --stat 77238b2 HEAD` 仅包含两份新文档（本执行文档与合并记录），无代码差异，已解释。
- 推送：`git push -u origin integration/framework` 成功，`origin/integration/framework` 建立并跟踪；后续文档提交一并推送。
- Worktree 清理（均先确认无未提交改动）：
  - `ludens-merge-preview`：`git worktree remove` 成功。
  - `l6-6a-f66`：`git worktree remove` 成功。
  - `ludens-base-review`、`Ludens-cognitive-resources`：git 已移除 worktree 注册，但因忽略文件（`node_modules`、`.claude/skills`、`skills-lock.json`）导致目录残留；确认无跟踪改动后删除残留目录。
  - 保留 `.claude/worktrees/minecraft-integration/Ludens`（不属于本批次清理清单）。
- `main`：按负责人决定**不快进**，等 F1 完成后再处理；`main` 当前是三分支祖先，快进不丢内容。
- 未删除任何 `dev/*` 分支；`backup/f2-before-docs-squash` 保持原样。
- 当前 `git worktree list` 仅剩主工作区与保留的 codex minecraft 集成 worktree。

## 7. 遗留问题与后续跟进

批次 1 审核产生的非阻塞项，统一记录于此；在后续任务中处理，不在 F0 内擅自扩大范围。

1. **模式切换注释与顺序不一致**（`mode-manager.ts:477-499`）：注释承诺「先切换后消费」，实现为先 acknowledge 后写模式。建议修复：在同一锁内先成功写模式、再清理 pending；需覆盖「写模式失败时 pending 保留」的测试。
2. **操作员模式与 pending 请求的窄竞态**（`runtime.ts:5126-5153`）：`startRun` 的 peek → evaluate → switch 跨多个 await，操作员 `setNextRunMode` 可在其中插入。建议方案：在 `mode-manager` 中提供「同一 Session 锁内的 pending 消费 + 模式切换」原子操作，`startRun` 仅调用该操作；该改动涉及锁语义与公开契约，实施前需批准（AGENTS §6.1、§7）。
3. **模式校验重复**（`runtime.ts:5544`）：改用 `isReasoningMode`。
4. **架构清单行号过期**（`l3-existing-contract-inventory.md:355`）：更新为 `types.ts:708`（或改为符号链接式引用，避免行号漂移）。
5. **`resource__query` 描述遗漏 `spatial`**（`extensions/resource-tools.ts:463`）：F0 只记录，按计划在 F1-T7 修复。
6. **判断性异味**：wakeup observer 回调重复、`CleanupProgressIngressPending.step: string` 未用 `CleanupStepName`、`CONTEXT_PORT_SOURCES`/`CONTEXT_RETRIEVAL_SOURCES` 双份维护。均为既有分支代码，留待相关模块后续重构，不在 F0 处理。

以下来自 differential-review（均不阻塞 F0）：

7. **新控制面 API 负向分支缺测试**（`runtime.ts:5486-5562`）：`runBusy`、`sessionChanging`、空 `runId`/`reason`、非法 mode、`sessionNotFound` 共 8 个分支未覆盖；补表驱动负向测试。
8. **`getPendingEventCount` shutdown 语义未定义**（`runtime.ts:5505-5515`）：未调用 `assertNotShutdown`，而 `pendingCount` 也不检查 disposed；应加断言或像 `getSessionStatus` 一样声明只读可用。
9. **唤醒 observer 顺序/活性契约未定义**（`runtime.ts:3152-3208`）：accepted 观察者不等待、finished 观察者 await；当前控制流下 defense guard 不可达，但应在 `types.ts` 记录顺序不保证，并考虑把 guard 移到 await 之前。
10. **INFO**：`notifyWakeupObserver` 回调类型比 accepted 调用更窄；spatial 适配器端口会静默遮蔽 caller 端口（ADR 0020 既定设计）。

# F0 — 分支合并与统一基线

- 上级：[README.md](README.md)
- 性质：仓库运维 + 合并审查，**不新增功能**
- 产出分支：`integration/framework`
- 必需评审：`code-review`（审查合并结果）；`differential-review`（若已安装，跨层高风险合并）

---

## 1. 目标与完成定义

把 `dev/cability-system`、`dev/cognitive-resources`、`dev/minecraft-adapter` 三个叶子分支合并成一条统一的集成分支，并确认：

1. 合并结果和 2026-11-19 预合并预览（树 `b23502c`，预览提交 `77238b2`）**完全一致**，或者差异都有说明；
2. `npm run typecheck`、`npm test` 全部通过，测试数不少于预览基线（capabilities 251 / cognitive-resources 729 / core 2070 / execution 154）；
3. 三个分支都改过的 `runtime/runtime.ts` 和 `runtime/types.ts` 通过人工语义审查；
4. 合并记录写入 `docs/tasks/framework-integration/evidence/f0-merge-record.md`；
5. 适配器仓库的契约产物刷新计划已记录（执行留到 F6）。

**非范围**：不搬入 codex 分支的任何改动；不删除远端分支；不修改已有 ADR 的结论。

---

## 2. 前置检查（必须先做）

```bash
cd E:/LudensAgent/Ludens
git status --short          # 预期：只有 3 个未跟踪的 codex 文档
git diff --stat             # 预期：空
git branch --show-current   # 预期：dev/cability-system
git fetch origin
git rev-parse dev/cability-system dev/cognitive-resources dev/minecraft-adapter origin/dev/cability-system origin/dev/cognitive-resources origin/dev/minecraft-adapter
```

- 本地与 `origin/*` 的 SHA 必须一致（盘点时：`b6dc344`、`c1a3a13`、`9934a06`）。不一致就停下来，先确认谁推送了新提交。
- 3 个未跟踪文档（`docs/architecture/minecraft-integration-host-wiring.md`、`docs/tasks/minecraft-final-integration-and-acceptance.md`、`docs/tasks/minecraft-integration-acceptance-checklist.md`）来自 codex 工作。**不要**暂存，也不要删除。在 F6 开始前由负责人决定吸收、改写还是丢弃。注意：其中推荐的 `examples/minecraft-runtime/` 落点与本方案的 `@ludens/composition` 不同，以本方案为准。
- 检查 `E:/LudensAgent/Ludens-cognitive-resources` worktree：`git -C E:/LudensAgent/Ludens-cognitive-resources status --short` 必须为空。否则说明有他人未提交的工作，先协调。

---

## 3. 任务卡

### F0-T1 创建集成分支并合并

```bash
git switch -c integration/framework dev/cability-system
git merge --no-ff dev/cognitive-resources -m "merge(integration): combine cognitive resources with the capability system"
git merge --no-ff dev/minecraft-adapter  -m "merge(integration): add deferred wakeups and operator run mode"
```

- 合并顺序依据：`dev/cability-system` 是改动最大的一支（+63，含 core 执行层大改），作为第一父；`dev/cognitive-resources` 只在 `runtime.ts` 中增加 spatial 端口接线；`dev/minecraft-adapter` 只增加唤醒观察与操作员模式（3 个提交：`3041137`、`25c1e48`、`9934a06`）。
- 预期无冲突。如果出现冲突，说明分支在盘点后有了新提交：中止合并（`git merge --abort`），回到 §2 重新盘点。
- 提交信息遵守 Conventional Commits，**不加任何 Claude 署名**。

**验收**：

```bash
git diff --stat 77238b2 HEAD     # 预期：空（树一致）
```

如果预览 worktree 已被删除，就用 `git rev-parse HEAD^{tree}` 与 `b23502c1ae6c8f05e139cc75b3c55d22cd37c75f` 比较。

### F0-T2 基线检查

```bash
npm ci
npm run typecheck
npm test 2>&1 | grep -E "^ℹ (tests|pass|fail)|^> @ludens"
node scripts/verify-capabilities-package.mjs
```

- 记录每个 workspace 的 tests / pass / fail 与耗时（core 约 127 s）。
- 在 core、capabilities、execution、cognitive-resources 各自目录下运行一次覆盖率：`node --test --experimental-test-coverage "test/**/*.test.ts"`，记录行、分支、函数覆盖作为后续阶段的基线。

### F0-T3 runtime 合并点语义审查

三个分支对同一文件的改动：

| 分支 | `runtime/runtime.ts` / `types.ts` 的改动 |
|---|---|
| `dev/cability-system` | 进度 ingress、cleanup 中的 `progressIngress` pending 记录、P6 恢复与 epoch fence（`CleanupProgressIngressPending`） |
| `dev/cognitive-resources` | `spatial` 加入 context port 种类，adapter / caller 端口合并时加入 `spatial.overview` |
| `dev/minecraft-adapter` | `events.onWakeupRunAccepted/onWakeupRunFinished`、`processPendingEvents`、`getPendingEventCount`、`setNextRunMode`、`interruptRun` |

审查清单（每项都要在合并记录中写出结论和行号）：

1. **shutdown / cleanup 顺序**：唤醒 Run（minecraft-adapter）进行中时 shutdown，`progressIngress` 的 pending 清理（cability-system）是否仍会执行；`CleanupReport` 是否同时覆盖两类资源。
2. **唤醒 Run 与进度事件**：执行进度通知走 `scheduleExecutionNotice`，唤醒 Run 由 P5 延迟事件触发。两者同时到达时，是否可能为同一 Session 启动两个 Run（应当被 `runInProgress` 或 Session lock 拒绝或排队）。
3. **`setNextRunMode` 与 pending 模式请求**：操作员设定的模式与 Agent 的 `reasoning__request_mode` 同时存在时，优先级是否与 `types.ts` 注释一致。
4. **spatial 端口合并**：adapter 提供的 `spatial` 与 caller 提供的 `spatial` 同时存在时，是否遵守「同一来源只接一条」规则（ADR 0020 / L3-E §5.2）。
5. `resource__query` 的工具描述漏写了 `spatial`，但枚举中包含它（`extensions/resource-tools.ts:463`）。这是外观问题。可以在 F1-T7 顺手修复，F0 中只记录。

做法：

```bash
git diff dev/cability-system HEAD -- packages/core/src/runtime/
git diff dev/minecraft-adapter HEAD -- packages/core/src/runtime/
```

逐段阅读。只要发现语义冲突（不是文本冲突），就在合并记录里写出复现思路。修复作为单独的 `fix(runtime): ...` 提交，并附带回归测试。

### F0-T4（D8 已决定：本轮不执行）codex evil-merge 改动的甄别

> 2026-11-19 决策 D8：现在不考虑 codex 做的任何修改。本卡**不执行**，只在合并记录中写一行「codex `ff027c9` 的额外改动未评估、未采纳（D8）」。下文保留，供以后需要时参考。

`codex/minecraft-integration@ff027c9` 在合并提交中额外引入了：

- `runModeLocks` + `nextRunModes`：在 `withLock` 中做模式选择，把操作员 pin 放在内存里；
- `notifyWakeupObserver` 改到 `settled` 之后再调用，`onWakeupRunFinished` 改为 await；
- `cognitive` provider 的 `read` 从 optional 中移除；
- 若干测试（`reasoning/manager.test.ts` +67 行、`runtime/run.test.ts` +62 行、`runtime/event.test.ts` +47 行等）。

**不要直接搬入。** 用 `diagnosing-bugs` skill：

1. 先读 codex 新增的测试，判断它们断言的是哪种失败；
2. 把这些测试放到 `integration/framework` 上跑，看是否失败（只复制测试文件到临时位置运行，不提交）；
3. 只有能复现失败，才按 `tdd` 写出最小回归测试，单独修复并提交；
4. `cognitive.read` 是 `dev/cognitive-resources` 有意新增的 optional 方法，**保留**。

如果都不能复现，就在合并记录中写「未复现，未采纳」。

### F0-T5 评审与合并记录

1. 运行 `code-review` skill，审查范围为 `dev/execution..integration/framework` 中与合并相关的部分。重点看 runtime 合并点，不要扩大成全仓审计。
2. 如果安装了 `differential-review`，对 `packages/core/src/runtime/`、`packages/core/src/execution/` 做差异审计。
3. 写入 `docs/tasks/framework-integration/evidence/f0-merge-record.md`：
   - 三个父分支的 SHA、合并提交 SHA、树 SHA；
   - 检查命令和结果（测试数、覆盖率）；
   - F0-T3 每项的结论；
   - F0-T4 的结论；
   - 评审报告块（AGENTS.md §6.4 格式）。
4. 只暂存显式路径；提交 `docs(integration): record framework branch consolidation`。

### F0-T6 推送与收尾（需要负责人确认后执行）

- `git push -u origin integration/framework`（推送前先确认）。
- 是否把 `main` 快进到 `integration/framework`：建议**等 F1 完成后**再快进。`main` 目前是所有分支的祖先，快进不会丢失任何内容。
- 确认无未提交工作后，可移除这些 worktree：`ludens-merge-preview`、`ludens-base-review`、`.claude/worktrees/l6-6a-f66`、`Ludens-cognitive-resources`。命令是 `git worktree remove <path>`，不要用 `--force`。
- 不删除任何 `dev/*` 分支；`backup/f2-before-docs-squash` 保持原样。

### F0-T7 适配器仓库同步计划（只记录，不执行）

盘点结果（`E:/LudensAgent/curio-minecraft-adapter`）：

- `main@6810933` 已经合并了 `feature/operation-progress`（`git branch --merged main` 已确认）。迁移台账 `docs/tasks/minecraft-adapter-migration.md` §25.12、§26.9 仍写着「未合并」，台账过期。
- `dist/` 与 `ludens-minecraft-adapter-0.1.0.tgz` 早于合并：`dist/operations/port.js` 中没有 `readOperationProgress`。
- 契约产物由 `scripts/build-contract-artifacts.mjs` 从 Ludens 的固定 SHA `d433b7a` 用 `git archive` 生成，没有 `dev/cability-system` 的 `AdapterOperationProgress*` 类型；`build-package.mjs` 优先使用 `../_b08-contracts` overlay。
- dev `tsconfig.json` 的 `paths` 指向 `../Ludens/packages/*/src`，也就是 Ludens 主工作区当前检出的分支，而不是固定版本。

F6-T1 将执行：把契约产物基线改为 `integration/framework` 的合并 SHA，重建 `dist/`，重新打包 tgz，并更新台账。F0 只把以上事实写进合并记录。

---

## 4. 风险

| 风险 | 概率 | 对策 |
|---|---|---|
| 盘点后某个 dev 分支又有新提交 | 中 | §2 SHA 核对；出现冲突时中止并重新盘点 |
| 自动合并在 runtime 中产生语义冲突（编译和测试都过了，但行为错误） | 低–中 | F0-T3 清单逐项审查；有疑问就补测试 |
| 误把 codex 文档或改动带入 | 中 | 只暂存显式路径；`git diff --cached --stat` 复核 |
| core 测试耗时长（约 127 s），Agent 执行时超时 | 中 | 后台运行，或按 workspace 分开运行 |

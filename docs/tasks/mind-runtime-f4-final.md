# MindRuntime F4-Final — Failure Cleanup and Budget Closure

> Status: Completed (R1–R3 implemented and reviewed)
> Branch: `dev/mind-runtime`
> Audit baseline: `576bfa175f01870501eabf07de3ead572a1de815`
> Scope: R1 partial-composition cleanup, R2 Run-profile budget alignment,
> R3 bounded discovery responses. No F4.1–F4.6 redesign.
> R4: 审计中不存在独立定义；本记录不将任何工作补判为 R4。

## 1. 根因

| 编号 | 问题 | 根因 |
|---|---|---|
| R1 | 披露管理工具注册失败时，已初始化的 Adapter/Execution/Ingress 未释放 | Admission、Ingress、Disclosure、Engine 的后续组合失败路径缺少统一清理边界 |
| R2 | load 准入使用固定披露限额，未使用当前 Run 的 ContextProfile | Controller 未接收 Run 的有效工具数与固定 Token 预算 |
| R3 | discover 仅限制条目数，响应体积可超过上下文预算 | 每项携带完整 toolNames，且无整体响应预算 |

## 2. 批次与验收

| 批次 | 修改范围 | 验收 |
|---|---|---|
| R1 | `createSessionComposition` 后续失败清理；保留原始错误与清理错误 | name conflict / execution subscription / cleanup failure / retry |
| R2 | `beginRun` 接收 Run 预算；Exposure 使用有效上限；Runtime 传入 Profile 派生约束 | 超限 load 拒绝且旧视图可继续；Fast/Deliberate 分别生效 |
| R3 | discover 轻量条目（toolCount，不含 toolNames）+ 整体响应预算 | 宽目录有界、分页完整、无静默截断、后续请求可构建 |

依赖：R1 → R2 → R3。每批独立 review 与 commit；文档最后统一提交。

## 3. 测试 seam

- `MindRuntimeInst.createSession` 失败路径（Adapter `shutdown`、ExecutionPort `subscribe` 计数）。
- `createToolDisclosureController.beginRun` 的 Run limits 与 `prepareLoad` 拒绝。
- `MindRuntimeInst.run`：低 `maxToolDefinitions` / 低输入预算下的 load 拒绝，第二次请求仍可构建。
- `createToolPackageCatalog.discover` 的宽目录预算与分页。

## 4. 进度

### R1

- [x] 统一 partial composition 清理（Ingress / Execution / Subagent / Adapter）
- [x] 冲突、清理失败、重试无遗留测试
- [x] code-review → PASS（3 轮）
- [x] commit `d5b255f`

### R2

- [x] beginRun 接收并校验 Run limits
- [x] Exposure 使用 min(静态, Profile) 工具数与 fixed-token 预算
- [x] Runtime 从当前 Run Profile/pinned prompts 在 beginRun 传入预算输入
- [x] P3 与准入共用 `mergeRuntimeGuidance`，按完整合并后的 runtime message
  计算 fixed tokens；精确上限/上限−1、空/非空 base instructions 均有测试
- [x] Controller/Exposure/Runtime 专项测试（不同 Run limits 的准入表；
  runtime 工具数与固定 Token 派生各有测试）
- 说明：Runtime e2e 使用默认 Fast 模式；Deliberate/运行时模式切换未单独做
  e2e，但两条路径共用同一 per-Run limits 派生与准入逻辑。
- [x] code-review → PASS（2 轮）
- [x] commit `cfc7a1e`（主体）、`af65401`（固定 Token 边界）

### R3

- [x] discover 轻量条目（toolCount，完整名单移入 read 索引）
- [x] 按实际序列化 envelope（含转义 query）执行硬预算；
  `maxDiscoveryResponseChars` 最小 4096；单条合法条目仍超限时返回明确
  `budget_exceeded`，不静默超限
- [x] 正确 nextCursor / truncatedByBudget；read 索引的工具名列表受
  `maxReadChars` 约束并可标记 `toolNamesTruncated`（quickGuide/文档描述符
  沿用既有上限，见 §5 限制）
- [x] 20 包 × 64 工具名宽目录、转义 query、read 索引截断测试
- [x] 专项测试、typecheck（catalog 100% line / 99.52% branch）
- [x] code-review → PASS（5 轮）
- [x] commit `5798bd0`

### 文档

实施记录、ADR 与限制随本文件所在提交统一更新；最终回归结果见 §7。

## 5. 已知限制

- R1：Ingress 的“部分创建后失败”没有可注入的公开测试 seam；代码已按创建
  增量登记并逐一 dispose，测试覆盖 Adapter/Execution 冲突与清理失败。
- R1：若 Adapter shutdown 失败，ExtensionRegistry 标记 closed 并保留
  pending cleanup；失败组合被丢弃后该次 shutdown 不会由新实例自动重试。
- R2：Runtime e2e 只跑默认 Fast；Deliberate/运行时模式切换复用同一
  per-Run limits 路径，未单独 e2e。固定 Token 口径已与 P3 合并消息一致；
  残余风险是 prompt source 在 beginRun 与 P3 构建时各调用一次，若实现为
  非确定性则仍可能产生差异（Runtime 使用 pinned prompts）。
- R3：read 索引中仅 `toolNames` 列表受 `maxReadChars` 约束；quickGuide
  （≤4000 字符）与最多 32 个文档描述符沿用既有上限，总索引仍可能超过
  `maxReadChars`。Discover 的单条合法条目若因 JSON 转义超限，会返回明确
  `budget_exceeded` 而不是简化条目。

## 6. Review 与提交记录

| 批次 | Review | Commit |
|---|---|---|
| R1 失败清理 | Standards + Spec，3 轮，PASS | `d5b255f` |
| R2 Run 预算对齐 | Standards + Spec，2 轮，PASS | `cfc7a1e` |
| R3 discover 响应预算 | Standards + Spec，5 轮，PASS | `5798bd0` |
| R2 固定 Token 边界 | Standards + Spec，2 轮，PASS | `af65401` |

## 7. 最终回归

- `node --test "test/**/*.test.ts"`：1528/1528 通过（R1–R3 后）。
- `npx tsc --noEmit`：通过。
- catalog：100% line / 99.52% branch / 100% function。
- guidance.ts：100/100/100；controller 100/96.36/100；
  exposure 100/98.33/100。
- `git diff --check`：干净。
- 文档与 ADR 统一在收尾提交中更新。

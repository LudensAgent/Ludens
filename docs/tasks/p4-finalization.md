# P4 Finalization 任务文档

| 项目 | 内容 |
|---|---|
| 批次 | P4-Finalization（P4 收尾，不进入 P5） |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p4-reasoning-mode-manager-final-zh.md` |
| P4 记录 | `docs/tasks/p4-reasoning-mode-manager.md`、`docs/tasks/p4-reasoning-mode-manager-implementation-record.md` |
| ADR | `docs/adr/0006-reasoning-mode-manager-p4.md` |
| 状态 | Completed |
| 最后更新 | 2026-11-15 |

## 1. 问题

P4 核心模块已完成，但生产组合接线尚未真实验证；同时存在三个小范围
运行维护问题：

1. `createSimpleAgentRequestBuilder` 仍可能被误用为生产路径，导致
   Run Mode、Model 与 ReasoningRequest 不一致。
2. 限流状态按 Session 保存在 Manager 实例内，没有 Session 生命周期清理。
3. 审计 sink 失败被静默吞掉；组合层无法监控“模式已切换但审计失败”。
4. Pending Store 同时接收 Agent 与 Runtime 请求，newest-wins 语义尚未
   明确说明来源权限边界。

## 2. 批次范围

| 子任务 | 内容 | 类型 |
|---|---|---|
| F1 | 审计生产入口使用哪个 RequestBuilder，并明确 Simple Builder 的过渡定位 | 审计 + 文档/注释 |
| F2 | 确认真实组合层是否存在于本仓库；不存在则记录为 P5 前置集成任务 | 审计 + 文档 |
| F3 | 增加 Session 生命周期限流清理 API，并测试 | 代码 + 测试 |
| F4 | 增加审计失败回调，使 sink 失败可被组合层监控 | 代码 + 测试 |
| F5 | 明确 Pending Request 的 advisory / newest-wins 语义与 Runtime 硬约束归属 | 文档 + 测试 |

明确不做：

- 不在 P4 新增 Orchestrator 或第二套组合层。
- 不把 Pending Store 改成数据库或优先级队列。
- 不重新设计 P4 模块边界。
- 不进入 P5 实现。

## 3. 验收标准

### F1

- 明确 `createSimpleAgentRequestBuilder` 是否有生产调用者。
- 若仅测试使用，保留但标注“过渡实现，生产接线必须使用 Context Builder”。
- 明确 Context Builder 的 `reasoning` / `profile` / `retrievalPlan` 均按 Run 解析。

### F2

- 记录本仓库是否存在真实组合层入口。
- 若不存在，列出 P5 前置集成必须验证的真实运行检查项：
  Agent 请求 Deliberate → 下一次 Run 使用 Deliberate；Model / Reasoning /
  ContextProfile 对应；当前 Run 不变；Session / Transcript 保留；
  Pending 消费失败保留请求。

### F3

- Manager 提供按 Session 清理限流状态的入口。
- 清理后可重新接受请求；不影响 Pending Store 或其他 Session。
- 文档说明组合层应在 Session 关闭时调用。

### F4

- 审计 sink 同步抛错或异步 reject 时，可选的 `onModeChangeError`
  收到错误与对应 `ModeChangeRecord`。
- 模式切换仍然成功，不回滚已提交状态。
- `onModeChangeError` 自身失败不得反转状态或抛给调用方。

### F5

- 文档与 JSDoc 明确：Pending Store 是 advisory，newest-wins 不区分来源；
  Runtime 硬约束不得依赖 Pending Store，必须由独立的 Runtime Policy 保证。
- 测试固定“Runtime 请求可被后续 Agent 请求覆盖”的当前 advisory 语义。

## 4. 实施进度

### 已完成

#### F1：生产 RequestBuilder 审计

- 在 `packages/core` 与 `dev` 中检索 `createSimpleAgentRequestBuilder` /
  `createContextAgentRequestBuilder`：**没有任何生产调用者**。
- `createSimpleAgentRequestBuilder` 仅被
  `test/agent/helpers.ts` 与 request-builder 测试使用；它是默认测试
  seam，不是生产入口。
- `createContextAgentRequestBuilder` 是完整的 P2/P3/P0 接线路径，但本仓库
  没有实际运行入口调用它。
- 已为 Simple Builder 增加明确的过渡注释：不按 Run 解析
  ReasoningProfile / ReasoningRequest / RetrievalPlan，生产接线必须使用
  Context Builder。
- Context Builder 的工厂 JSDoc 已明确：每次 build 按 Run-stable 输入解析
  model、profile、reasoning、retrievalPlan、focus、signals 与 trigger。
- 结论：不改 P4 核心；不删除 Simple Builder；F2 的真实运行验证留待 P5
  前置集成。

#### F2：真实组合层审计

- 本仓库只有 `packages/core`，没有应用 / 服务 / 组合层目录；因此
  “Run 前读取当前模式 → 消费 Pending → evaluate → switch → createRun
  → 映射预算 → 接线 P2/P3/P0”没有真实运行证据。
- `integration.test.ts` 只验证模块 seam，不替代生产组合。
- P5 前置集成必须验证：
  1. Agent 请求 Deliberate 后，下一次真实 Run 使用 Deliberate。
  2. 新 Run 的 Model / ReasoningRequest / ContextProfile 与 Profile 一致。
  3. 当前 Run 保持旧配置。
  4. 切换保留原 Session 与 Transcript。
  5. Pending 消费失败保留请求。
- 不在 P4 新增 Orchestrator。

#### F3：限流状态清理

- `ReasoningModeManager.clearRateLimitState(sessionId): Promise<void>`：
  在同一 per-session 锁内删除该 Session 的 `lastRequestAt` /
  `requestTimes`，与进行中的请求串行；不影响 Pending Store 或其他 Session。
- 测试：清理后可重新接受请求；其他 Session 仍受限；Pending 不受影响；
  未知 Session 为 no-op；路径不安全 ID 报 `invalid_input`。
- 文档：组合层应在 Session 关闭时调用；默认不启用限流时不记录状态。

#### F4：审计失败可见性

- 新增可选 `onModeChangeError(error, record)`：同步抛错与异步 reject
  都会回调，并携带对应的 `ModeChangeRecord`；模式切换仍成功，不回滚
  已提交状态。
- `onModeChangeError` 自身同步抛错或异步 reject 也不会反转状态。
- 测试覆盖同步/异步 sink、无 error hook、同步/异步 hostile hook，
  并断言回调收到 previous/next mode。
- 文档：组合层可用该回调监控“已切换但审计可能缺失”。

#### F5：Pending 来源语义

- JSDoc 与实施记录明确：Pending Store 是 **advisory**，按 Session
  newest-wins，不区分来源；Runtime 硬约束必须由独立 Runtime Policy 保证，
  不得依赖 Pending Store。
- 测试固定“Runtime 请求可被后续 Agent 请求覆盖”的当前语义；旧 requestId
  的 acknowledge 不会删除新请求。
- 不引入优先级队列。

### 最终 Review 与提交

- 已完成：`845661b`（`fix(reasoning): finalize p4 limits and audit
  hooks`）。状态与审核表一致，无待办项。

## 5. 审核与测试记录

| 子任务 | code-review | 测试 | 结果 |
|---|---|---|---|
| F1 | 2 轮 PASS | 代码检索 | PASS |
| F2 | 2 轮 PASS | 目录/入口检索 | PASS |
| F3 | 2 轮 PASS | manager tests | PASS |
| F4 | 2 轮 PASS | manager tests | PASS |
| F5 | 2 轮 PASS | manager tests | PASS |

- 全量测试：445 pass / 0 fail；`npx tsc --noEmit` 通过。
- `mode-manager.ts`：100% line / 98.84% branch / 100% funcs（专项
  manager tests；全量测试报告为 99.44% branch）。
- 审查范围：Standards + Spec；`codebase-design` 不适用（现有模块内的
  小型接口增量，无新模块边界或依赖方向变化）。

## 6. 已知限制

- 本仓库没有生产组合层；F1/F2 的真实运行验证只能在 P5 前置集成中完成。
- `createSimpleAgentRequestBuilder` 保留为过渡实现，不删除。
- 审计失败回调是否接入监控，由组合层决定。

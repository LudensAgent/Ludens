# Ludens Mind Runtime P4 Reasoning Mode Manager 实施记录

| 项目 | 内容 |
|---|---|
| 批次 | P4 Reasoning Mode Manager |
| 模块 | `packages/core/src/reasoning`（新增）；P1/P2/P3/P0 小增量 |
| 设计来源 | `ops/mind-runtime/ludens-mind-runtime-p4-reasoning-mode-manager-final-zh.md` |
| 任务文档 | `docs/tasks/p4-reasoning-mode-manager.md` |
| 架构决策 | `docs/adr/0006-reasoning-mode-manager-p4.md` |
| 前置批次 | P0 Protocol/Provider、P1 Session、P2 Agent Loop、P3 Context Engine |
| 实现状态 | T0–T6 已完成并通过分批审查 |
| 最后更新 | 2026-11-15 |

## 1. 范围

P4 把 Fast / Deliberate 从提示词偏好升级为可验证、可追踪的推理执行配置：

```text
Mode Request / Suggestion
  → Policy Evaluation
  → Session Mode Switch (P1)
  → Create Run (P1)
  → Apply Profile to P2 / P3 / P0
  → Run Completion
```

P4 只输出 Profile、Mode Decision、切换结果与 Pending Request；不选择目标、
不决定游戏策略、不创建第二个 Session、不在 Run 中途切换配置。

## 2. 批次进度

| 批次 | 内容 | 状态 | 提交 |
|---|---|---|---|
| P4-T0 | P1 Session `currentReasoningMode` + `setReasoningMode` | 已完成，Review PASS | `51acc6d` |
| P4-T1 | `reasoning` 类型、错误、Profile 构造/校验、默认模板、预算映射 | 已完成，Review PASS | `b1d84b5` |
| P4-T2 | Mode Policy | 已完成，Review PASS | `b582102` |
| P4-T3 | Pending Store + ReasoningModeManager | 已完成，Review PASS | `b426275` |
| P4-T4 | Agent `reasoning__request_mode` Tool | 已完成，Review PASS | `cc1275e` |
| P4-T5 | P2/P3/P0 配置接线 | 已完成，Review PASS | `353970c` |
| P4-T6 | 恢复、审计、测试、ADR、文档 | 已完成，Review PASS | 本批提交 |

## 3. 已完成批次

### P4-T0：P1 Session 当前模式

- `MindSession.currentReasoningMode?: ReasoningMode`：P1 只存储，不推导、
  不应用默认；旧 Session 缺失字段保持 `undefined`。
- `session.json` 解析非法值报 `session_corrupt`；缺失字段不写回。
- `SessionManager.setReasoningMode()`：`assertSessionId → requireLoaded →
  validateReasoningMode → transaction → getSessionOrThrow → assertOpen`；
  同存储值不写文件；只更新字段与 `updatedAt`；不创建 Turn / Run，
  不写 Transcript / Active Context，不修改已有 Run。
- 测试：内存/文件后端、重启保留、旧文件读取与 restore 字节不变、损坏值、
  非法输入无部分写入、未加载/已关闭错误、双 Manager `session_closed`。

### P4-T1：Profile 与基础类型

- 新增 `types.ts` / `errors.ts` / `profiles.ts` / `index.ts`：
  Profile、Template、Mode Evaluation/Decision/Switch/Pending/Audit 类型，
  6 个 `ReasoningErrorCode`。
- 复用 P0 `ReasoningRequest`、P3 `ContextProfile` / `ContextRetrievalPlan`、
  P1 `ReasoningMode`；不重复定义协议。
- `buildReasoningProfiles` / `validateReasoningProfile(s)` 执行完整不变量
  校验并深度冻结；默认模板深拷贝预算后冻结。
- P0 新增非抛错 `readReasoningRequest`；P3 导出
  `CONTEXT_RETRIEVAL_SOURCES`；P4 与 P0/P3 共用词表与校验规则。
- `toAgentRunBudget` 映射 P2 预算。

### P4-T2：Mode Policy

- 纯函数策略：停滞/连续失败（阈值）且无预算压力时建议 Deliberate；
  仅 `completed` 建议降级 Fast；单次失败、普通进展保持当前。
- Agent / Event / Manual / Runtime / 无来源建议区分处理；无来源建议
  不伪装为 event。
- 审计 reason 精确区分预算压力、证据不足、降级禁用、同模式。
- 共享 `PROGRESS_STATUSES` / `MODE_SUGGESTION_SOURCES` /
  `MODE_DECISION_SOURCES`。

### P4-T3：Pending Store 与 Manager

- 内存 Pending Store：按 Session newest-wins；peek 不删除；
  acknowledge 只删除匹配 requestId。
- Manager：只读查询、纯 evaluate、唯一写入口 switchMode、requestMode、
  peek/acknowledge、限流、审计 sink。
- switchMode 要求 Session 已 restore；同模式不写；读取与写入在同一
  per-session `withLock` 内串行；审计在锁释放后发出，仅真实变更产生记录，
  sink 失败不反转已提交状态；并发同目标切换只产生一次写入与一条审计记录；
  `ModeChangeRecord` 完整。
- requestMode 按 Session 使用 P1 `withLock` 串行；限流检查、newest-wins
  写入与记账同一临界区；失败写入不消耗额度。
- 初始化校验 sessions / policy / pendingStore / audit hook / 限流配置。

### P4-T4：Agent Mode Request Tool

- `reasoning__request_mode`：字段与设计 7.1 一致；只调用 `requestMode`
  （依赖收窄为 `Pick<ReasoningModeManager, "requestMode">`）。
- 完成结果只声明请求已记录；提交后取消返回 cancelled + requestId 证据；
  ReasoningError 转 failed/errorCode，非模式错误原样抛出。
- 是否注册由组合层决定；P2 正常持久化 ToolResult。

### P4-T5：P2 / P3 / P0 接线

- `AgentBuildInput` 命名接口；`AgentRunResolutionInput` 只含 Run-stable
  字段；`AgentModelResolution` 支持固定/按 Run 解析。
- 两个 RequestBuilder 按 build 解析 model；内部重建窄解析输入，排除
  每次变化的 `tools`，同一 Run 配置不漂移；自动压缩重建复用同一 model。
- Context builder 的 profile / reasoning / retrievalPlan 等解析器同样
  只接收 Run-stable 输入。
- `toAgentRunBudget(profile, caps?)` 取更严格值并校验 caps。
- 集成测试模拟组合层完整流程并验证 Fast/Deliberate 真实配置差异、
  同一 Run 两次 Model Call 一致、旧 Run 模式不被覆盖。

### P4-T6：恢复、审计、测试、文档

- 负向测试：`evaluate` 不修改 Session；`requestMode` 不创建 Turn/Run；
  `switchMode` 同模式不写；模式切换不改变旧 Run。
- 并发切换串行、同步/异步审计 sink 失败不影响已提交状态、policy 输出
  `confidence: NaN` 被拒绝。
- 恢复/审计：当前模式跨重启保留；旧 Run 模式固定；审计记录字段完整。
- ADR 0006、实施记录、`AGENTS.md` 公共子路径更新。
- 全量测试、类型检查、最终 Diff 审查。

## 4. 已核对契约

| 契约 | 结果 |
|---|---|
| P0 `ReasoningRequest` | 复用 `enabled` / `effort`；共享 `readReasoningRequest` |
| P1 `MindSession` | 可选 `currentReasoningMode`；旧格式兼容 |
| P1 `SessionManager` | `setReasoningMode`；锁、错误、同值写入语义 |
| P1 `MindRun` | `reasoningMode` 创建时固定，Session 变化不覆盖 |
| P2 `AgentRunInput` | 复用 `reasoningMode` / `AgentRunBudget` |
| P2 RequestBuilder | model 支持 Resolvable；Run-stable 解析输入 |
| P2 Tool Contract | `RegisteredTool` / `sideEffect` / `category` / `availability` |
| P2 Dispatcher | ToolResult metadata 保留 requestId / errorCode |
| P3 `ContextProfile` | 复用真实字段；P4 校验后传递 |
| P3 `ContextRetrievalPlan` | 复用 sources / requiredSources 语义 |
| P3 Context Trace | `profileMode` 随每次 Build 记录 |
| Run 组合入口 | 不在 Agent Loop 内；组合层负责消费 Pending |

## 5. 测试与覆盖率

- 全量：`node --test "test/**/*.test.ts"` → 443 pass / 0 fail。
- 类型检查：`npx tsc --noEmit` → clean。
- 新模块覆盖率（`test/reasoning/**`）：
  - `profiles.ts` 100% line / 100% branch / 100% funcs
  - `policy.ts` 100/100/100
  - `pending-requests.ts` 100/100/100
  - `mode-manager.ts` 100% line / 99.41% branch / 100% funcs
  - `request-tool.ts` 100/100/100
  - `reasoning/errors.ts`、`types.ts` 100/100/100
- Agent 接线：
  - `context-request-builder.ts` 100/100/100
  - `request-builder.ts` 99.21/98.25/100（唯一未覆盖为既有
    `dedupeById` 重复跳过分支）
  - `profiles.ts` 预算 caps 100/100/100

## 6. 审查记录

| 批次 | code-review | codebase-design | 结果 |
|---|---|---|---|
| T0 | 3 轮 | 不适用 | PASS |
| T1 | 2 轮 | 2 轮 | PASS |
| T2 | 3 轮 | 不适用 | PASS |
| T3 | 3 轮 | 3 轮 | PASS |
| T4 | 2 轮 | 不适用 | PASS |
| T5 | 2 轮 | 2 轮 | PASS |
| T6 | 最终全量审查 | 最终边界复核 | PASS |

`differential-review` 未安装；按 AGENTS.md 记录为不可用，未声称执行。

## 7. 已知限制

- Pending Request 默认内存存储，重启丢失；Session 当前模式与 Run 实际
  模式仍由 P1 持久化。
- `progressStatus` / `recentFailures` / `budgetPressure` 的事实来源在
  P5/P6；当前由调用方提供。
- 默认预算为初始可配置值，尚未用生产模型与运行数据校准。
- 组合层（读取当前模式、消费 Pending、创建 Run、接线 P2/P3/P0）不在
  `packages/core` 内；T5 集成测试模拟其流程。
- 过渡 `createSimpleAgentRequestBuilder` 只按 Run 解析 model，
  `reasoning` 仍为静态；生产路径应使用 Context RequestBuilder。
- §12 完整评估遥测字段尚未由 `evaluate` 发出；当前仅切换到结构化审计。
- `switchMode` 的未类型化 `options.source: null` 按默认 `manual` 处理。
- 启用限流时，`lastRequestAt` / `requestTimes` 按 Session 留在 Manager
  实例内；Manager 提供 `clearRateLimitState(sessionId)`，组合层应在 Session
  关闭时调用（当前没有自动生命周期回调）。默认（无冷却/窗口）不记录。
- `ModeSwitchResult.requestId` 是调用方声明的关联，不向 Pending Store 反查。
- Pending Store 是 advisory newest-wins，不区分 Agent / Runtime 来源；
  Runtime 硬约束必须由独立 Runtime Policy 保证。
- 审计 sink 失败通过可选 `onModeChangeError` 暴露；不阻塞已提交切换。
- `profile_not_found` / `mode_request_rejected` / `cancelled` 是设计 2.6
  规定的错误码；当前 T3/T4 路径不抛出，保留为公共错误契约。

## 8. 下一步

P5 Event Manager 与 Adapter Event Contract：提供可追溯的通用事件建议、
`progressStatus`、`recentFailures` 与执行反馈；不得把游戏事件名写入 P4
Policy，也不得强制升级模式。

# P8 任务文档：Hooks、隔离 Subagents 与运行指标

| 项目 | 内容 |
|---|---|
| 阶段 | P8 — Hooks, Isolated Subagents & Runtime Observability |
| 设计依据 | `ops/mind-runtime/ludens-mind-runtime-p8-hooks-subagents-final-implementation-zh.md` |
| 当前分支 | `dev/mind-runtime` |
| 状态 | T0–T2 Completed；T3–T9 Not Started |
| 更新日期 | 2026-11-15 |

> 本文是 P8 实施的唯一进度依据。每批开始前先读本文确认当前批次；完成实现、专项测试、
> `code-review`（以及适用时的 `codebase-design`）与返修后，才更新本文并单独提交。
> 设计文档中的示例类型不是既成事实，以 T0 核对到的真实接口为准。

## 1. 背景、当前问题与根因

P0–P7 已提供协议、Session、Agent Loop、Context Engine、Reasoning、Event、Execution 与
External Cognition。P8 需要补齐三类能力：

1. **运行观测**：目前没有统一的 Model/Tool/Context/Event 生命周期观测出口，也没有真实
   指标汇总。原因是各模块只暴露业务结果，没有独立的、有界的观测边界。
2. **隔离研究**：主 Agent 无法把大段只读研究从主上下文分离；缺少以独立 Session、
   收窄权限与共享预算运行的有界研究任务。
3. **运行组合**：P7 的资源视图 generation 与共享接纳窗口尚未在组合入口落地；P6 已有
   固定 binding、幂等、Notice/Receipt 机制，但缺少研究执行适配与双 binding 组合。

根因不是单个 bug，而是缺少明确的观测/委派/计量边界。解决方式是把观测、计量、研究执行
分别放在独立薄层，复用既有 P1–P7 契约，不重建状态机、不复制主 Session 权限、不让观测层
参与业务控制。

## 2. T0 契约核对结果（已完成）

只核对了 P8 直接依赖的边界，未重审无关模块。

| 事项 | 核对结果 | 证据 |
|---|---|---|
| P0 ModelProvider | 只有 `generate(request, signal)`，无流式接口；`TokenUsage` 含 input/output/total 与可选 cacheReadTokens | `src/providers/model-provider.ts`、`src/protocol/model.ts` |
| P1 Session | `create(worldSessionId, gameAdapterId?)`；Session/Run/Turn 状态与 counter 更新齐全；`recordExecutionRef` 由 P6 使用 | `src/session/session-manager.ts`、`src/session/types.ts` |
| P2 Agent Loop | 每个 Run 固定 `tools.snapshot()`；工具结果含 `running` 时以 `external_handoff` 结束 Run；无 `afterToolBatchCommitted` 接缝 | `src/agent/agent-loop.ts:631,806-830` |
| P2 Dispatcher | 整批顺序 dispatch，接口只有 `dispatch(calls, context, tools)`；没有单工具 after 边界；结果 metadata 已含 `durationMs` | `src/tools/dispatcher.ts:75-81,531-541` |
| P2 Tool Context | `ToolContext.sessionId/turnId/runId/signal`，`ToolCallContext` 增加 `toolCallId`；无 owner/parent 字段 | `src/tools/types.ts:42-51` |
| P2 Registry | `snapshot()` 固定 handler/权限/版本；无跨 Registry 复制 API | `src/tools/registry.ts:213-219` |
| P3 Context | `ContextEngine.buildRequest/compact/validate`；`ContextProfile` 含 budget/history/dynamic/retrieval；`ContextPorts` 按 source 可选 | `src/context/types.ts:35-65,259-265,752-766` |
| P3 Evidence 接缝 | Build 结果返回 `selectedEntryIds/documentRefs`，但没有把“模型实际看到的条目”回调给委派层的公共接缝 | `src/context/types.ts:613-625` |
| P4 Profile | `ReasoningProfile` 校验后可映射 `toAgentRunBudget`；模型、ContextProfile、retrieval plan 均为显式配置 | `src/reasoning/profiles.ts` |
| P5 Event | `publish/process/evaluate/wakeup`；`generateObservationId` 支持确定性 Observation；`WakeupDeliveryStore` 为组合层幂等交付 | `src/events/event-manager.ts:43-140`、`src/events/wakeup.ts:204-216` |
| P6 Execution | `ExecutionPort` 由组合层实现；`ExecutionRuntime` 单 port 固定 binding；Journal 支持 `binding` 过滤，getStatus/cancel/list 均校验 binding | `src/execution/types.ts:263-285`、`src/execution/journal.ts:36-69`、`src/execution/runtime.ts:1123-1141` |
| P6 Tool Handler | `createLongRunningToolHandler` 只启动并返回 running/accepted 事实；不轮询、不取消 | `src/execution/tool-handler.ts` |
| P7 Resource | `createResourceService` 每次调用捕获 `view()`；`ResourceCallContext` 固定 generation；跨代 cursor 被拒绝 | `src/extensions/resources.ts:696-760` |
| P7 Tools | `createResourceTools` 的 read 默认在提供 version/contentHash 时用 exact，否则 latest；模型不能提供 access/binding | `src/extensions/resource-tools.ts:243-253,419` |
| P7 Ports | `createContextPorts` 每次调用捕获视图；read 固定使用 `latest` | `src/extensions/context-router.ts:67-147` |
| P7 Lifecycle Guard | 目前只有 adapter registry 内部 blocker/变更接口，没有独立共享接纳 helper | `src/extensions/adapter-registry.ts:93-128` |

### 2.1 T0 结论

- 无需修改 P0/P1/P3/P4/P5/P6 的既有核心契约即可开始 T1/T2。
- 需要新增三个独立模块：`hooks/`、`metrics/`、`subagents/`，并加入包导出映射。
- 需要两类窄增量：
  1. P2 可选、默认关闭的 `afterToolBatchCommitted` 完成判定接缝（T4 使用）；
  2. P7 委派资源 facade/factory（T3 使用），基于既有 `ResourceService` 与固定
     `ResourceView`，不放宽 Session/binding 校验。
- 子任务首版关闭 P3 自动 RetrievalPlan，资料统一经 P2 只读工具读取，避免伪造
  “模型已看到”的证据。

## 3. 公共契约增量清单

| 增量 | 旧行为 | 修改原因 | 兼容策略 |
|---|---|---|---|
| `@ludens/core/hooks` | 无 | 独立观测层 | 纯新增；不注入 P0–P7 |
| `@ludens/core/metrics` | 无 | 独立计量层 | 纯新增；不被预算账本依赖 |
| `@ludens/core/subagents` | 无 | 隔离研究执行 | 纯新增；实现现有 P6 Port |
| P2 `afterToolBatchCommitted` | 无 | 报告批次完整提交后结束子 Run | 可选参数，默认 undefined 保持原行为 |
| P7 委派 factory | 无 | 子 Session 收窄资源访问 | 新工厂，复用 `ResourceService`，不改 P7 校验 |

以上均需在对应批次记录实际 diff，并使用 `codebase-design` 复核接口边界。

## 4. 批次计划

| 批次 | 范围 | 预期结果 | 状态 |
|---|---|---|---|
| T0 | 真实接口核对与任务文档 | 契约映射与增量清单 | Completed |
| T1 | Hook 类型、有界队列、超时/丢弃/诊断 | 观测不影响业务 | Completed |
| T2 | Model/Tool/Context/P5/Session wrappers + Metrics | 真实测量边界、无重复计数 | Completed |
| T3 | 委派权限、子资源 factory、共享预算与 lease | 不复制 Handler、不越权 | Not Started |
| T4 | 证据账本、私有 report、隔离 Runner | 证据真实、一次提交 | Not Started |
| T5 | SubagentExecutionPort、结果保存与恢复 | P6 幂等、先存后终态 | Not Started |
| T6 | 主工具、P5/P6 回流与组合入口 | 异步交接、固定 binding | Not Started |
| T7 | 全链与故障验证 | 并发、取消、迟到、重启 | Not Started |
| T8 | 基准与诊断输出 | 可复现、无虚假收益 | Not Started |
| T9 | ADR、运行手册、最终验收 | A/B 分开、限制明确 | Not Started |

### T1 — Hook Manager

范围：`src/hooks/{types,manager,index}.ts`、包导出、专项测试。

验收：

- typed envelope；仅白名单字段；payload 有界复制，嵌套 usage 不共享可变引用。
- `emit` 只做有界入队，不等待 handler；队列条目/字节/handler 并发/每 handler 未完成数/
  timeout 均有上限。
- handler 抛错/超时不改变业务结果、不触发重试；超时发取消信号但不声称强制终止。
- 超时不合作的 handler 暂停后续投递并保留诊断；`flush`/`dispose` 有截止时间。
- 不向 handler 暴露 Runtime/Registry/SessionManager/Provider。

### T2 — Wrappers 与 Metrics

范围：`src/hooks/wrappers.ts`、`src/metrics/{types,collector,index}.ts`、包导出、测试。

验收：

- 包装 Model、Tool batch、Context build/compact、P5 决策、Session ready。
- 返回值、原异常、取消语义不被改写；Tool batch duration 只记一次。
- Metrics 与 Hook 分开接线；缺失 usage 记 coverage，不伪造 0。
- 同 operationId/attemptId 去重并报告重复安装诊断。

### T3 — 委派权限、预算与共享接纳

范围：`src/subagents/{types,delegation}.ts`、组合 helper、测试。

验收：

- 委派工具集合 = Runtime 批准只读集合 ∩ 父授权 ∩ 任务约束 ∩ 模型收窄。
- 子工具 Handler 新建，验证 ToolContext 属于 childSession；grant 过期/撤销立即拒绝。
- 固定 generation 覆盖整个子 Run；P3 ports 同样受限。
- 共享名额/预算在启动前原子预留；重试复用预留；不依赖 Metrics/Hooks。

### T4 — Runner 与报告

范围：`src/subagents/{evidence,runner,report-tool}.ts`、P2 完成接缝、测试。

验收：

- 子 Session 独立存储、固定 Profile、不复制父历史；关闭自动 RetrievalPlan。
- 证据 ID 由 Runtime 分配并仅覆盖实际暴露给子任务的结果。
- `subagent__report` 私有、单独成批；未知/越界 evidenceId 被拒绝。
- 批次完整提交后一次提交报告；missing_report 不伪成功。

### T5 — P6 Compute Port 与结果存储

范围：`src/subagents/{execution-port,artifact-store}.ts`、测试。

验收：

- 实现既有 `ExecutionPort`；固定 compute binding；start 快速返回 accepted。
- 结果先存后终态；getStatus 区分 known/unknown；cancel 明确确认。
- 重启对账不重跑；worker_lost 仅在确认后失败。

### T6 — 主工具与组合接线

范围：`src/subagents/tools.ts`、Core 外组合示例、测试。

验收：

- research/result/cancel 工具；owner 来自可信 ToolContext。
- research 返回 running 触发 external_handoff；游戏与 compute Port 不互相转发。
- P5 Observation/Wakeup 幂等回流；组合入口真实可运行。

### T7 — 端到端与故障

范围：聚合测试与受控组合；不新增生产抽象。

### T8 — 基准与诊断

范围：指标快照、可复现脚本、诊断建议；样本不足返回 `insufficient_data`。

### T9 — 文档与结项

范围：ADR、运行手册、A/B/C 验收记录；未完成项如实记录。

## 5. 进度记录

### P8-T0 — 真实契约核对

- 状态：Completed
- 实际工作：读取 P8 设计文档；核对 P0–P7 相关契约；建立本文档。
- 测试：`npm run typecheck` 通过；`npm test` 基线 1018 passed。
- Review：文档批次，无代码 diff；后续代码批次执行强制 `code-review`。
- 下一批：T1。

### P8-T1 — Hook Manager

- 状态：Completed
- 范围：`src/hooks/{types,manager,index}.ts`、`test/hooks/manager.test.ts`、
  `package.json` 导出、根 `index.ts`、AGENTS.md 公共子路径列表。
- 实际修改：
  - typed `HookEnvelope` 与 10 个事件 payload 契约；运行时逐事件白名单
    (`PAYLOAD_SCHEMAS`) 拒绝未知字段、非法类型、超长 ID、超长短原因码。
  - 有界一次性快照：header 与 payload 每个源字段只读一次；不支持的类型、循环引用、
    过深层级转为无效标记并被拒绝，避免状态化 getter 绕过校验或复制边界。
  - 有界队列：条目数、序列化字节、handler 数、每 handler 未完成数、单次超时、
    单事件字节均有上限；`emit` 只做同步快照与入队。
  - 超时只发取消信号并计数；超时未结束的 handler 暂停新投递，原调用结束后恢复；
    丢弃/超时/错误通过隔离的诊断 sink 报告，sink 抛错不递归、不影响业务。
  - `flush`/`dispose` 有截止时间；`dispose` 丢弃剩余队列并中止在途 signal。
  - 新增 `@ludens/core/hooks` 导出，并在 AGENTS.md 公共子路径列表登记。
- 保留行为：未修改 P0–P7 任何契约；hooks 仅依赖 `protocol`。
- Tests：
  - `node --test "test/hooks/*.test.ts"`：22 passed。
  - `npm run typecheck`：通过。
  - `npm test`：1040 passed（基线 1018，新增 22）。
  - 覆盖率：`manager.ts` 99.26% line / 98.13% branch / 100% funcs；
    `types.ts`、`index.ts` 100%。未覆盖分支仅为防御性的继承属性跳过
    （`Object.hasOwn` 为 false），已在此记录为合理例外。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 5 轮）。
  - 专项 skill：codebase-design（新增公共模块与接口）。
  - 修复发现：运行时白名单、超时后立即暂停、dispose 计数、错误码规范化、
    ID/扫描/短码限界、一次快照消除二次读取、恶意 getter 隔离、嵌套记录严格化、
    未知/死代码清理、测试与覆盖率补强。
  - 最终结果：两轴 PASS，无剩余阻塞项。
- 已知限制：进程内 Hook 是受信任扩展而非沙箱；外部 sink 必须自行把
  `ownerSessionId`/`sessionId`/`worldSessionId` 映射为稳定脱敏值；超时无法强制终止
  不合作同步函数。
- 下一批：T2（wrappers 与 Metrics）。

### P8-T2 — Wrappers 与 Metrics

- 状态：Completed
- 范围：`src/metrics/{types,collector,index}.ts`、`src/hooks/wrappers.ts`、
  `test/metrics/`、`test/hooks/wrappers*.test.ts`、`package.json`、根 `index.ts`、
  AGENTS.md 公共子路径列表。
- 实际修改：
  - 新增 `@ludens/core/metrics`：有界内存聚合（仅保留计数、时长样本与去重键），
    model usage coverage、cache 字段、outcome/duration、context partial/truncated、
    tool requested/rejected/executed/status/reason 计数；snapshot 返回防御性副本。
  - 去重键为 `kind + operationId + attemptId`，同一键在有界窗口内只聚合一次并报告
    duplicate；重复安装的包装器不会重复计数。
  - 包装 Model、Tool batch、Context build/compact、P5 process 决策与 Session ready；
    返回值、原异常、取消 signal 与调用顺序保持不变。
  - operation 身份由请求/调用输入确定性派生；attempt 使用每包装器调用序号，使
    双重安装对齐去重、真实重试仍可区分。
  - 时长在 before Hook 入队之后开始、after Hook 之前结束；Tool batch 只记录一次
    批次时长，不伪造单 Handler 时长。
  - 缺失 usage 记为 coverage，不伪造 0；`finishReason` 的 error/content_filter
    不再统一计为 success；无效 metric 与遥测接线异常不影响业务。
- 保留行为：未修改 P0–P7 契约；metrics 不参与预算准入；hooks 与 metrics 分开接线。
- Tests：
  - T2 专项测试 46 passed；`npm run typecheck` 通过；`npm test` 1086 passed。
  - 覆盖率：`wrappers.ts` 100% line / 99.52% branch / 100% funcs；
    `collector.ts` 100% / 98.80% / 100%；`metrics/types.ts` 100%。
    未覆盖分支为 `unavailableSources.length > 0` 的 true 路径；partial 行为已由
    retrievalDiagnostics 路径覆盖，记录为合理例外。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 4 轮）。
  - 专项 skill：codebase-design（新增公共模块与接口）。
  - 修复发现：遥测 seam 阻断业务、确定性/重试 attempt 身份、cross-kind 去重冲突、
    counts 生命周期上限、rejected/executed 与拒绝原因区分、partial/completeness、
    finishReason 误计、时长起点、缺失关联诊断、原型名状态防污染、测试与覆盖率。
  - 最终结果：两轴 PASS，无剩余阻塞项。
- 已知限制：
  - `executed` 是下界：cancelled 调用可能未进入 Handler，因此不计入 executed，但仍
    保留 cancelled 状态计数。
  - ToolResult 无 provenance 标记；Handler 若自行填写 dispatcher 拒绝码，会被统计为
    rejected。已记录，不在 T2 通过改契约规避。
  - `observeSessionReady` 尚无生产调用点，T6 组合入口接入。
  - context 实际 usage 偏差、模型可见游标/结果字节、Hook overhead 指标留待 T8。
  - 缺少 `metadata.sessionId` 的模型调用只产生诊断，不进入指标覆盖。
  - `tool_handler`/`research` 类型在 T2 无生产者，snapshot 以 `observed=false` 明示。
- 下一批：T3（委派权限、预算与共享接纳）。

## 6. 风险与限制

- P3 没有“实际暴露给模型条目”的回调；T4 首版通过关闭自动检索、只用只读工具结果
  建立证据账本来规避，不伪造读取记录。
- P2 完成接缝是新增公共参数，必须默认关闭并保持原有 Run 结束语义。
- P7 交接窗口目前只在组合层；T3 的 admission helper 是单进程范围，不解决跨进程锁。
- A/B 级验证不等于真实模型质量或生产部署验证；C1/C2 必须单独记录。

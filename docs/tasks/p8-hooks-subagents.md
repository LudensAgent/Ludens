# P8 任务文档：Hooks、隔离 Subagents 与运行指标

| 项目 | 内容 |
|---|---|
| 阶段 | P8 — Hooks, Isolated Subagents & Runtime Observability |
| 设计依据 | `ops/mind-runtime/ludens-mind-runtime-p8-hooks-subagents-final-implementation-zh.md` |
| 当前分支 | `dev/mind-runtime` |
| 状态 | T0–T9 Completed（A/B）；C1/C2 未验证 |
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
| T3 | 委派权限、子资源 factory、共享预算与 lease | 不复制 Handler、不越权 | Completed |
| T4 | 证据账本、私有 report、隔离 Runner | 证据真实、一次提交 | Completed |
| T5 | SubagentExecutionPort、结果保存与恢复 | P6 幂等、先存后终态 | Completed |
| T6 | 主工具、P5/P6 回流与组合入口 | 异步交接、固定 binding | Completed |
| T7 | 全链与故障验证 | 并发、取消、迟到、重启 | Completed |
| T8 | 基准与诊断输出 | 可复现、无虚假收益 | Completed |
| T9 | ADR、运行手册、最终验收 | A/B 分开、限制明确 | Completed（A/B） |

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
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 3 轮）。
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

### P8-T3 — 委派权限、子资源与共享接纳

- 状态：Completed
- 范围：`src/subagents/{types,delegation,admission,index}.ts`、
  `test/subagents/`、`package.json`、根 `index.ts`、AGENTS.md 公共子路径列表。
- 实际修改：
  - 新增 `ResearchGrant`/`ResearchBudget`/`DelegationAdmissionPolicy` 校验与
    `SubagentError`；拒绝空任务、空授权、过期授权、child 与 owner 相同等输入。
  - `createDelegatedResearchResources` 使用固定 committed view，创建全新的子 Session
    资源工具与 P3 ports；工具集合为 approved ∩ parent 可委派（available/immediate/
    sideEffect none）∩ grant ∩ task requested；空 providerIds 表示无来源。
  - 子资源访问使用 child session + parent principal/binding；每次工具、端口查询与
    createCallContext 都重新检查过期、撤销、释放与授权版本；端口按工具白名单收敛
    （无 query 工具则无检索端口，无 read 工具则无 read）。
  - 不暴露原始 ResourceService，避免绕过逐调用检查；`release()` 幂等并使 grant 失效，
    同时通过 composition 提供的回调释放读取 lease。
  - `createDelegationLedger`：同步原子预留、同 fingerprint+owner+parentRun+budget
    重试复用、不同 fingerprint 冲突、owner/global/父 Run 启动上限、owner 窗口
    model/tool 预算（活动任务跨窗口仍占用），历史有界且保留窗口内记录。
  - `createSharedAdmissionWindow`：读 lease（run/query/subagent/handoff）与嵌套继承，
    公开 lease 为冻结副本；结构提交在任何 await 之前取得独占标志，检查读 lease 与
    composition blockers，期间拒绝新 lease 与并发提交。
- 保留行为：未修改 P0–P7 契约；不依赖 Hooks/Metrics；单进程范围。
- Tests：
  - T3 专项测试 26 passed；`npm run typecheck` 通过；`npm test` 1112 passed。
  - 覆盖率：`delegation.ts` 100% line / 95.78% branch / 100% funcs；
    `admission.ts` 100% / 99.32% / 100%；`types.ts` 100%。
    剩余分支为可选端口组合与防御性检查，分支目标 ≥95% 已满足。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 3 轮 + 最终
    微观确认）。
  - 专项 skill：codebase-design（新增公共模块与接口）。
  - 修复发现：端口/service 逐调用门禁、toolNames 收敛、结构提交 TOCTOU、fingerprint
    别名、原型名 owner、跨 owner lease、history 容量与窗口预算、幂等重试顺序、
    inherited lease 校验、child/owner 分离、requested 收窄、lease 释放接线。
  - 最终结果：两轴 PASS，无剩余阻塞项。
- 已知限制：
  - 单进程 helper；跨进程锁、热迁移与多代资源调度不在本批。
  - ledger 不为主模型保留容量；组合层需在 T6 接线主调用优先级。
  - 释放后再次 admit 同一 taskId 由 P6 canonical ID/幂等层阻止（T5）。
  - 已通过 active 检查的在途工具/端口调用可能于 release 后完成；新调用会被拒，
    取消依赖 T4 Runner 的 signal 传播。
  - parent 授权来自工具快照与 composition 提供的 approvedToolNames；不反射
    ToolAccessPolicy 运行时决策。
  - 端口 read 仍使用 P3 adapter 的 latest 模式；T4 关闭自动 RetrievalPlan 或通过
    exact 工具读取。
  - `grant.toolNames` 必须非空；requested 中超出 grant 的名称按交集静默移除。
- 下一批：T4（证据账本、私有 report、隔离 Runner）。

### P8-T4 — 证据账本、私有 Report 与隔离 Runner

- 状态：Completed
- 范围：`src/subagents/{evidence,report-tool,runner}.ts`、`src/agent/{types,agent-loop}.ts`
  （可选完成接缝）、`src/subagents/types.ts`、`src/subagents/index.ts`、
  `test/subagents/{evidence,runner}.test.ts`。
- 实际修改：
  - 证据账本为工具结果与显式供给材料分配 Runtime 证据 ID；ref、exposure
    （query/list=snippet，read=section）、observedAt 与 hash 均取自 Tool Result，
    不采信模型参数；excerpt/证据数/引用数均有界。
  - 证据两阶段提交：Tool Handler 完成时暂存，Agent Loop 持久化完整批次后由 Runner
    调用 `commitToolCalls` 提升；未提交结果不可被 report 引用。
  - 私有 `subagent__report`：固定 schema，校验 supported 结论必须引用存在证据，
    拒绝未知/重复/越界 ID 与超限结果；必须在单独一批中执行；成功后一次提交。
  - P2 新增可选、默认关闭的 `afterToolBatchCommitted`：仅在完整批次提交后调用，
    不接收 running/deferred 批次，不执行工具、不改历史、不扩权。
  - 隔离 Runner：独立内存 SessionStorage/SessionManager、`analysis:<taskId>`、
    固定 Profile/provider、只包含任务输入的子 Transcript；不传父历史、不传
    retrievalPlan/ports，自动检索关闭。
  - 预算：Agent Loop 调用/工具/时长上限，Context Profile 输入输出上限，Provider
    usage 累计与总量保护；usage 缺失与 unsettled 分开记录。
  - 结果：`completed` 仅在有有效 report 时成立；missing_report、budget_exhausted、
    timeout、cancelled、provider failure 分别返回；completeness 由已读 inputRefs、
    工具失败与 partial 证据汇总，来源截断单独写入 `truncated`；超限按“结论+其关联证据”
    整体裁剪并记录
    omitted，极端情况下返回最小 result_too_large。
  - release 失败与不可见清理问题通过 `diagnostics` 暴露；提前校验与 setup 异常也
    释放委派 lease。
- 保留行为：不依赖 P5/P6；不写父 Session；不新增游戏动作；报告不冒充成功。
- Tests：
  - T4 专项测试 33 passed（subagents 合计 59）；`npm run typecheck` 通过；
    `npm test` 1145 passed。
  - 覆盖率：`evidence.ts` 100% line / 97.44% branch / 100% funcs；
    `report-tool.ts` 100% / 100% / 100%；`runner.ts` 97.53% / 96.37% / 100%。
    runner 未覆盖行为为不可达防御路径：child/owner 身份不匹配、setup 异常 rethrow、
    access policy 的外来 Session 与非只读工具拒绝；由受信任组合与注册表保证，
    记录为合理例外。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 3 轮，最终两轴 PASS）。
  - 专项 skill：codebase-design（新增公共接缝与模块）。
  - 修复发现：证据 ref/exposure 来源、两阶段提交、completeness 目标引用、
    裁剪单位与 omitted、最小结果上界、unsettled usage、身份/grant 校验、release
    诊断与异常路径、P2 deferred/running 接缝、report 边界去重。
  - 最终结果：两轴 PASS，无剩余阻塞项。
- 已知限制：
  - `complete` 表示协议完成、提供的 inputRefs 已读且无失败/降级，不代表穷尽所有知识。
  - 正常分页/长度截断只置 `truncated` 或引用范围，不降低 completeness；completeness
    只反映来源失败、partial 与已读目标缺失。summary 的最终缩减不进入 omitted 计数。
  - 路径极小的 `maxResultBytes` 可能小于最小失败信封；此时返回最小 `result_too_large`
    （保留 usage），但仍可能超出该病态上限。
  - 缺失 usage 的调用按每次请求的输入/输出上界保守结算，可能提前触发 budget_exhausted。
  - `observedAt` 取来源 entry 时间，不是 Runtime 观察时间；`retrievedAt` 才是读取时间。
  - unsettledCalls 由“模型调用数 − 已结算 usage 调用数”推导；Provider 取消后补报的
    usage 仍可能未知。
  - 未提交的暂存证据仍占用证据预算；临时 child Transcript 随内存存储丢弃。
  - `maxInputTokensPerCall` 由 Context 预算约束，不是 Provider 级硬输入保证。
- 下一批：T5（P6 compute Port 与结果存储）。

### P8-T5 — P6 Compute Port 与结果存储

- 状态：Completed
- 范围：`src/subagents/{artifact-store,execution-port}.ts`、
  `src/subagents/{delegation,runner,index}.ts`（共享任务校验与导出）、
  `src/execution/runtime.ts`（窄兼容修复）、
  `test/subagents/execution-port*.test.ts`。
- 实际修改：
  - 新增最小 `ResearchExecutionRecord`/`ResearchArtifact` 与
    `ResearchArtifactStore`（in-memory 实现；文件后端留待 T7 实现同一接口）。
  - 固定 compute binding `subagent_research/compute`；实现现有 `ExecutionPort`
    的 start/getStatus/cancel/subscribe，并附加 `declareWorkerLost` 恢复接缝。
  - start 在持久化最小 manifest（fingerprint、origin、binding、generation、
    grant/delegation、profile、可选预算预留 ID、specDigest）后才启动 worker 并快速
    返回 running；重复/并发启动按 fingerprint 复用或拒绝，且不会启动第二个 worker。
  - artifact 持久化 bounded report/evidence/references/usage 与内容 SHA-256 hash；
    终态与 artifact 在同一次 store 写入中原子提交；写入失败返回
    `result_store_failed` 失败终态，绝不发布未持久化的 completed；artifact 保留
    usage/diagnostics。
  - 每个 taskId 使用任务级串行队列，cancel/finish/declare 不会互相覆盖或回退已提交
    终态；取消意图先持久化再中止 worker，迟到 completed 记为 cancelled 且不产生
    resultRef。
  - 若 artifact/终态写入全部失败，保留进程内 volatile 失败终态供 getStatus/declare
    读取并通知 P6，不发布未持久化的 completed；finish 读取失败会释放活动 worker 槽，
    便于之后确认 worker loss。
  - 无法确认 worker 存活时 getStatus 返回 unknown；只有 composition 显式
    `declareWorkerLost(executionId, epoch)` 才写 failed(worker_lost)，且不重跑。
  - getStatus/cancel/declare 的 store 读取失败返回 unknown/unsupported/null，不再
    向 P6 抛出裸错误；start 的同步 runner 异常转为失败终态并释放资源。
  - 共享 `readResearchTaskInput` 供 Runner/Port 使用；修正读取输入 refs 的
    version/section/contentHash 校验。
  - P6 事件路径对 CAS `stale_snapshot` 做有界重试，解决“快速终态事件与 cancel
    intent 更新竞争”导致的终态丢失；start/recover 行为不变。
- 保留行为：不新增通用 workflow journal；Journal/Ref/Notice/Receipt 仍由 P6 拥有；
  单进程范围。
- Tests：
  - T5 专项测试 22 passed（subagents 合计 81）；`npm run typecheck` 通过；
    `npm test` 1167 passed。
  - 覆盖率：`execution-port.ts` 100% line / 95.35% branch / 100% funcs；
    `artifact-store.ts` 100% / 100% / 100%。包含真实 P6 Runtime + Journal +
    binding filter、快速终态、取消竞争、worker loss、store 故障等场景。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 2 轮）。
  - 专项 skill：codebase-design（新增 ExecutionPort/存储 seam）。
  - 修复发现：终态写入失败仍发 completed、store 无串行化、同步 runner 抛错、
    store 读取错误外泄、manifest 字段不足、usage/diagnostics 丢失、既有记录身份
    校验、共享任务校验与 P6 快速终态竞争。
  - 最终结果：两轮复审后修复全部阻塞项，最终门禁 PASS（见后续记录）。
- 已知限制：
  - 仅内存 artifact store；文件后端与进程重启后的真实重建属于 T7。
  - 并发重复 start 会在 admission 锁之前调用 resolveWork；P6 Journal 已按幂等键拦截
    常规重复，composition 仍须保证 resolveWork 无副作用，或由 resources.release
    同时释放预算预留。
  - store 不提供枚举；恢复由 P6 Journal 待处理记录驱动，composition 已持有旧 epoch
    才能调用 declareWorkerLost。
  - worker 在终态前丢失时，其未上报 usage 无法保存；预算预留层仍需按预留结算。
  - start 对既有 running 记录直接返回 accepted，不重启 worker；worker 存活判断由
    getStatus/declare 区分。
  - P6 事件 CAS 重试是有界窄修复，start/recover 的冲突处理保持原语义；集成测试通过
    快速取消终态覆盖该路径。
  - 双重写入失败时的 volatile 终态只存在于当前进程；P6 Journal 仍记录失败事件，
    重启后以 P6 记录与 artifact store 对账为准。
- 下一批：T6（主工具、P5/P6 回流与组合入口）。

### P8-T6 — 主工具与组合接线

- 状态：Completed
- 范围：`src/subagents/tools.ts`、`src/subagents/index.ts`、`src/subagents/types.ts`、
  `src/subagents/execution-port.ts`（异步 resolveWork 与错误映射）、
  `src/execution/notice-bridge.ts`（可选事件映射接缝）、
  `examples/research-runtime/{composition,run-smoke}.ts`、
  `packages/core/test/subagents/{tools-composition,example-composition}.test.ts`。
- 实际修改：
  - 新增主工具 `subagent__research`（P6 long_running、external sideEffect、
    research:start 权限、externalExecutionOwner=p6）、`subagent__result`（只读、
    Session+binding+capability 所有权校验、按单元裁剪并返回 omittedForTool 计数）
    与 `subagent__cancel`（仅走 compute runtime，research:cancel 权限）。
  - research 工具通过真实 Agent Loop 返回 running Tool Result 并触发
    external_handoff；result/cancel 不触碰游戏执行。
  - 提供 Core 外 `examples/research-runtime` 组合：真实 P1/P5/P6、固定 compute
    binding、artifact store、工具、共享接纳 lease（含 admission_busy 与 blocker
    原因）、P5 notice 交付、session-ready 观测、WakeupDeliveryStore 与后续 Turn/Run。
  - P6 notice bridge 增加可选 `eventForNotice`：研究事件以 direct_observation 标记，
    携带带 kind 标签的短结论、completeness、limitations、evidence IDs 与 resultRefs，
    Observation 不再只有通用摘要。
  - `eventForNotice` 必须保留 notice id 与 session；抛错或改变身份时按 pending
    observation/wakeup 记录，不逃逸 `deliver`，也不中止 `deliverPending`。
  - resolveWork 支持异步并映射 `SubagentError` code；阻塞时释放已取得资源。
  - result 工具的 minimal 信封保留 failure、artifactFailure、completeness、
    truncated 与调用/时长事实；strict 末级回退保留 taskId、状态、省略信封与可容纳
    的 failure code。省略单元以 omittedForTool 计数显式标注，尺寸检查计入省略字段；
    正常 ASCII taskId 下返回体不超过 `maxResultBytes`。
- 保留行为：游戏 Runtime 与 compute Runtime 使用各自固定 binding；research 工具
  不选择目标/策略/额外资源；无第二个应用框架。
- Tests：
  - T6 专项测试 6 passed（subagents 合计 87）；`npm run typecheck` 通过；
    `npm test` 1174 passed。
  - 覆盖率：`tools.ts` 100% line / 96.97% branch / 100% funcs（未覆盖分支为
    artifact 可选字段的一种缺失组合）；
    `execution-port.ts` 100% / 96.93% / 100%；
    `notice-bridge.ts` 100% / 97.63% / 100%；
    `examples/research-runtime/composition.ts` 100% / 52.63% / 100%（示例接线，
    未覆盖分支为默认 clock/id generator、无 admission、无 hooks、artifact 缺失
    时的映射分支），run-smoke 98.60% / 82.50% / 85.71%（示例入口；21-22、29 为
    非 SubagentError/未知错误防御分支，334-335 为状态轮询的慢 worker 等待分支）。
    示例不作为公开发布模块，防御分支不追求全部分支覆盖。
  - 负向覆盖：result 的 binding/capability 错配、eventForNotice 抛错/身份漂移、
    blocked admission 的 lease 与资源释放、后续 Run 回流。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 4 轮，最终两轴 PASS）。
  - 专项 skill：codebase-design（新增主工具与组合 seam）。
  - 修复发现：结果裁剪可解释性与字节上界、admission 错误码与资源释放、
    session-ready 未接线、P5 研究 Observation 内容、wakeup delivery store、
    research 权限声明、binding/capability 所有权、示例入口清理；
    第二轮标准轴新增：eventForNotice 未防护/身份未校验、minimal 信封丢失失败
    证据、省略字段未计入尺寸、负向测试与 released 硬编码。
  - 第三/四轮：修正文档与实际 strict 回退一致、字节命名、清理失败可见与
    admission_busy 错误码断言；最终标准轴与规格轴均 PASS，无阻塞发现。
- 已知限制：
  - 示例组合仅 compute Runtime；游戏+compute blocker 汇总与真实 P7/游戏全链在 T7。
  - 示例分支覆盖主要覆盖正常/阻塞路径；可选防御分支未全部执行，示例不作为
    公开发布模块。
  - result 工具的最小上限为 512 字节；更小配置被拒绝。极端 taskId + 超长 failure
    code 时 strict 回退先删除 failure code，再只保留 taskId、执行状态、
    truncatedForTool 与 omittedForTool。taskId 为结果查找标识，不会被截断；因此
    多字节极端 taskId（如 256 个非 ASCII 字符）本身可超过 512 字节。运行时 ID
    generator 产生 ASCII ID，正常路径不触发该防御分支。
  - cancel 工具依赖 P6 runtime 的 origin/binding 校验，不在工具层重复 capability
    检查；result 工具则同时校验 Session、binding 与 capability。
  - 自定义 compute binding 需与标准 `SUBAGENT_COMPUTE_BINDING` 一致，否则 result
    工具按所有权拒绝。
  - wakeup 测试创建后续 Turn/Run，但未执行真实模型 Run；真实回流运行在 T7。
- 下一批：T7（P1–P7 全链与故障验证）。

### P8-T7 — 端到端与故障验证

- 状态：Completed
- 范围：`src/subagents/artifact-store.ts`（文件后端）、
  `test/subagents/{artifact-store,restart,e2e-handoff,p7-window}.test.ts`、
  `test/subagents/runner.test.ts`（迟到结果）；不新增抽象。
- 实际修改：
  - `createFileResearchArtifactStore({dataDir})`：同 `ResearchArtifactStore` 接口，
    temp 文件 + fsync + rename 原子写；读取校验 envelope、origin/binding、状态、
    usage（含可选 token 字段）、artifact/report 可选字段（含 failure、conclusion
    元素）与有限时间值；写入方使用 performance.now 产生的小数 duration 可正常读回。
  - 重启聚合：文件 journal + 文件 artifact store，首次 Runtime 完成研究并留下
    pending notice；重建 Journal/Port/Runtime 后 recover 只报告 pendingDelivery，
    runner 调用数为 0，getStatus 返回同一终态与 resultRefs；notice 只交付一次。
  - 异步交接聚合：真实 P1/P2/P3/P5/P6 + 真实隔离 Runner、脚本化 child 模型、
    受版本控制的 knowledge 文档 + Fake 游戏 Runtime。主 Run external_handoff 后
    research 仍 running、game 仍 running；中止主 Run signal 不取消 child/game；
    跨 binding 的 getStatus 被拒绝；结果回流生成一条含 resultRef/completeness/
    evidence IDs 的有界 Observation，主 Transcript 不含 child 报告/证据正文，
    游戏执行未被取消。
  - P7 安全窗口：真实 P7 registry；查询 in-flight 时 `registerProvider` 返回
    `activation_blocked` / `inflight_query`；取消后以 provider 内的 deferred 等待
    迟到结果完成，确认 generation 未改变、in-flight 已释放，后续注册只增加一次
    generation，不使用固定 sleep。
  - 迟到证据：取消后的迟到资源结果不进入 evidence，cancelled outcome 无 report。
- Tests：
  - 新增 11 个测试；subagents 合计 98；`npm test` 1185 passed；
    `npm run typecheck` 通过。
  - 覆盖率：`artifact-store.ts` 100% line / 100% branch / 94.74% funcs
    （未覆盖函数为 put 失败清理中的 close().catch 回调；行覆盖完整）；
    `runner.ts` 97.34% / 96.80% / 100%（未覆盖行沿用 T4 记录的不可达防御路径）。
  - 新增测试均使用固定 Clock/ID、Deferred 屏障、调用计数；完成等待使用有界轮询，
    不以固定 sleep 证明“未发生”。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 2 轮，最终两轴 PASS）。
  - 专项 skill：无（未改变模块边界；文件后端实现既有接口）。
  - 修复发现：浮点 duration/时间戳读回失败、artifact failure/conclusion 未校验、
    P7 迟到断言用 1ms sleep、真实 child P1–P7 链路被 stub、父取消隔离与
    binding 隔离未断言、有界 Observation 未断言、死代码与测试命名。
  - differential-review：本仓库未安装独立 skill，未声称执行；按 AGENTS 记录限制。
- 已知限制：
  - 文件后端校验 envelope 与 artifact 关键字段；evidence/reference 元素内部结构
    仍由写入方（受信任 Port）保证。
  - 重启验证使用 P1 内存 Session 与 Fake/脚本化模型；真实模型与真实游戏进程重启
    属 C 级上线核验，未在本批声称完成。
  - P7 迟到查询验证覆盖“取消后不改变已提交 view/证据”；不验证跨进程热迁移。
- 下一批：T8（基准与诊断）。

### P8-T8 — 基准与诊断输出

- 状态：Completed
- 范围：`src/metrics/advisor.ts`、`src/metrics/index.ts`、
  `examples/p8-diagnostics/run-diagnostics.ts` 与 package.json、
  `test/metrics/{advisor,diagnostics-example}.test.ts`。
- 实际修改：
  - `diagnoseOptimization(snapshot, {minSamples})`：纯函数薄层，不修改 Profile/
    工具/缓存/预算。输出 status、采样窗口、样本数、usage/duration/context/handler
    覆盖率、dataGaps 与建议；每条建议含 hypothesis、证据指标、适用范围和验证方法。
  - 规则覆盖 context build 占比、tool batch 高但缺少 handler 实测（返回数据缺口
    而非“工具慢”结论）、cache 覆盖完整且命中比例低、research missing_report 占比。
    样本不足或缺失字段返回 `insufficient_data`。
  - `examples/p8-diagnostics/run-diagnostics.ts`：可复现机制基准，使用真实
    HookManager（无 Hook 基线、无 handler 的 emit/flush、单 handler 的 emit/flush
    三组耗时；handler 完成/丢弃/超时计数单独标注）、真实隔离 Runner 的 direct 调用与经 P6 compute Port/Runtime
    的委派调用（按路径记录真实 outcome/usage，中位耗时与接纳耗时）、真实 P5
    publish→process 主事件等待、P1 主会话请求字节与 child 请求字节、usage
    覆盖率与 Metrics snapshot/Advisor 输出；输出稳定 JSON。
  - 只报告机制数据，明确不声称模型质量、优化收益或因果关系。
- Tests：
  - 新增 13 个测试；`npm test` 1198 passed；`npm run typecheck` 通过。
  - 覆盖率：`advisor.ts` 100% line / 95.45% branch / 100% funcs（未覆盖分支为
    usage unsettled 分母的示例组合）；示例 `run-diagnostics.ts` 98.02% / 87.50% / 90.74%
    （示例入口，CLI/防御分支不追求全部覆盖）。
  - 测试断言固定计数、覆盖率、dataGaps 与 insufficient_data；时间字段只断言
    有限数值，不断言快慢，不把环境波动当作性能结论。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 2 轮 + 增量复审，最终两轴 PASS）。
  - 专项 skill：codebase-design（新增 Metrics Advisor 公共接口与依赖方向评估）。
  - 修复发现：usage 覆盖率伪造/路径不区分、重言测试、Hook 基线不可比、
    completedRuns/outcome 硬编码、主会话字节缺失、主事件等待仅测 evaluate、
    toolHandler 覆盖率不真实、缺失字段仍返回 ok、命名与 unsettled 分母。
  - 最终结果：标准/规格/设计三轴均 PASS，无阻塞发现。
- 已知限制：
  - 时间为本机机制测量，只用于同环境比较；不构成跨机器或模型能力结论。
    Hook 的“无 Hook”基线是不调用 emit 的循环下界，不是 no-handler emit；
    managerOnly/withHandler 另行给出，handler 计数只来自 withHandler 组。
  - 委派耗时通过有界 getStatus 轮询完成等待，包含轮询粒度；direct/delegated
    中位数不是严格的同构测量。
  - cache 建议仅在全部调用报告 cache 字段时生成；任何 dataGap 都使 diagnosis
    返回 insufficient_data，即使已有其他建议。
  - 当前 Metrics 不提供资源游标/引用元数据的独立字节指标，因此不生成该类建议。
  - 核心当前没有 `tool_handler`/`research` fact 的生产者；相关建议仅对显式记录
    这些 fact 的组合生效，示例会记录 research fact。
  - “主事件等待”测量 P5 publish→process（passive，无 wakeup 启动）；不是完整
    wakeup 启动延迟。
  - context 同时报告 P1 主会话请求字节与 child 请求样本/最大字节；主会话样本
    仅为固定单条用户消息，不代表完整上下文。
  - usage 覆盖率分母为 reported+missing+unsettled；缺失或未结算调用都不会被
    当作完整覆盖。
- 下一批：T9（ADR、运行手册、最终验收）。

### P8-T9 — 文档与结项

- 状态：Completed（A/B）；C1/C2 未验证
- 范围：`docs/adr/0010-p8-hooks-subagents-observability.md`、
  `docs/tasks/p8-operation-manual.md` 与本记录；不修改代码。
- 实际文档：
  - ADR 记录 P8 的 hooks 观测边界、Metrics 事实/Advisor 假设、隔离研究
    委派、P5 回流、文件持久化与恢复决策，以及被拒绝的替代方案（hook
    审批、复用父 Session、第二 workflow、自动调参、热迁移）。
  - 运行手册记录权限/委派、预算/接纳、结果交付、恢复判定、保留与隐私、
    运维查询、真实命令与 C1/C2 清单。
- 真实命令结果（2026-11-15）：npm 命令在 `packages/core` 执行，示例命令
  在仓库根目录执行。
  - `npm run typecheck`：通过。
  - `npm test`：1198 passed，0 failed。
  - `runResearchSmoke()`：`status=completed, delivered=1, wakeups=1,
    subsequentRun=true, released=true, resourceReleased=true, redelivered=0`。
  - `runDiagnostics()` 默认：hooks 500/500 completed/0 dropped；
    research 20 iterations/40 completed/usage 1；main 1 msg/125 bytes；
    child 40 samples/max≈802 bytes；diagnosis `ok`, 80 samples, no gaps。
  - 小样本诊断：`insufficient_data` + `sample_count_below_minimum`。
- A 级验收（依据专项测试与 T7/T8）：
  - [x] Hooks 不控制参数/权限/策略/结果，payload 不含默认正文（T1/T2）。
  - [x] Hook 不在业务关键路径累计等待；队列/不合作 handler 有界（T1/T2）。
  - [x] 错误、取消、流式结束与成功事件语义真实（T1/T2）。
  - [x] 子任务独立 Session/Transcript/Context，固定 Profile，不复制父历史（T4）。
  - [x] 工具重新绑定、权限交集、P3 自动检索不绕过委派限制（T3/T4）。
  - [x] 证据由 Runtime 生成、模型不能自造已读来源、报告一次提交（T4）。
  - [x] 共享名额与总预算强制生效，不依赖 Metrics/Hook（T3/T6/T7）。
  - [x] 默认研究经 P6 异步交接，主 Run 不被研究等待占用（T6/T7）。
  - [x] 结果先存后终态，unknown 不伪失败，不自动重跑（T5/T7）。
  - [x] 指标无重复 token/批次耗时记账，缺失值与 coverage 可见（T2/T8）。
- B 级验收：
  - [x] 真实 P1–P7 + 脚本化模型跑通研究与回流（T7 e2e-handoff）。
  - [x] 子任务读取不进入主 Transcript，只有有界结果与证据（T6/T7）。
  - [x] 游戏/compute 固定 binding 并存且不串线（T6/T7）。
  - [x] 共享接纳 helper 用于实际组合入口（T6/T7）。
  - [x] 跨两个资源查询间隙的 generation 测试通过（T7 p7-window）。
  - [x] 取消、预算、报告错误、持久化失败、Wakeup 重试均有专项证据
    （T3–T5/T7）。
  - [x] 文件状态重建后只补交付，不重新 start 旧任务（T7 restart）。
  - [x] C 未验证处未写“生产可用/真实模型质量已验证”。
- C1/C2：未验证。清单与证据要求见运行手册 §8；A/B 完成不等于 C 完成。
- Review：
  - Mandatory skill：mattpocock/skills / code-review（标准轴 + 规格轴，共 2 轮 + 增量复审）。
  - 专项 skill：无（文档批次，无代码或接口变更）；differential-review 不适用。
  - 修复发现：§19 Review 记录缺失、命令工作目录标注不精确、ADR 语言与既有
    ADR 不一致、T9 表状态缺少 A/B 限定、运行手册命令块依赖连续执行。
  - 最终结果：标准轴与规格轴（含增量复审）PASS；A/B 完成，C1/C2 保持
    未验证。
- 已知限制：汇总见本记录各批“已知限制”、运行手册 §9 与 ADR Consequences。

## 6. 风险与限制

- P3 没有“实际暴露给模型条目”的回调；T4 首版通过关闭自动检索、只用只读工具结果
  建立证据账本来规避，不伪造读取记录。
- P2 完成接缝是新增公共参数，必须默认关闭并保持原有 Run 结束语义。
- P7 交接窗口目前只在组合层；T3 的 admission helper 是单进程范围，不解决跨进程锁。
- A/B 级验证不等于真实模型质量或生产部署验证；C1/C2 必须单独记录。

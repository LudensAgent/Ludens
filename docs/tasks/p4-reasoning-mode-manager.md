# P4 Reasoning Mode Manager 任务文档

| 项目 | 内容 |
|---|---|
| 批次 | P4 Reasoning Mode Manager |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p4-reasoning-mode-manager-final-zh.md` |
| 前置批次 | P0 Protocol/Provider、P1 Session Manager、P2 Tool System/Agent Loop、P3 Context Engine |
| 模块 | 新增 `packages/core/src/reasoning`；P1/P2 最小增量 |
| 状态 | Completed |
| 最后更新 | 2026-11-15 |

## 1. 当前问题

Fast / Deliberate 目前只是提示词层面的偏好：

1. `MindSession` 没有“下一次 Run 默认使用哪个模式”的持久化字段，无法表达
   “已请求切换、但下一 Run 尚未创建”。
2. `MindRun.reasoningMode` 只记录单次 Run 的事实，不能替代 Session 当前模式。
3. P2 的 `AgentRequestBuilder` 模型固定为构造时字符串，无法按 Run 的模式
   切换模型、ReasoningRequest、ContextProfile 与 RetrievalPlan。
4. Agent 不能提出“下一次 Run 使用某模式”的请求；外部事件也没有统一的
   建议边界。
5. 模式切换缺少可审计的结构化记录，也没有 Pending Request 生命周期。

## 2. 根因

- 模式配置没有独立的执行配置层；P1 只持久化 Run 事实，P2/P3 只消费
  调用方传入的配置。
- 没有区分三种状态：Session 当前模式（下一次 Run 默认）、Run 实际模式、
  Pending Agent 请求。
- 没有 Policy 把通用事实（进度、连续失败、预算压力、建议来源）转换成
  可解释的 Mode Decision。

## 3. 改进方案

按设计基线建立 `reasoning/` 推理执行配置管理层：

```text
Mode Request / Suggestion
  → Policy Evaluation
  → Session Mode Switch (P1)
  → Create Run (P1)
  → Apply Profile to P2 / P3 / P0
  → Run Completion
```

边界：

- P4 只输出 Profile、Mode Decision、切换结果与 Pending Request。
- P4 不创建 Turn / Run、不写 Transcript / Active Context、不调用模型、
  不选择目标或游戏策略。
- P1 是 Session 当前模式与 Run 实际模式的唯一持久化来源。
- P2 执行 Run，P3 组装上下文，P0 转换 Provider 协议；三者不反向依赖
  P4 Manager。
- 同一 Run 使用固定配置；模式切换只影响后续 Run。

## 4. 批次拆分

| 批次 | 范围 | 预期结果 | 状态 | 提交 |
|---|---|---|---|---|
| P4-T0 | P1 Session `currentReasoningMode` + `setReasoningMode` | 当前模式可持久化，旧 Session 兼容，同模式不写 | 已完成，Review PASS | `51acc6d` |
| P4-T1 | `reasoning` 类型、错误、Profile 构造与校验、默认模板、预算映射 | Fast/Deliberate 配置统一且可运行时校验 | 已完成，Review PASS | `b1d84b5` |
| P4-T2 | `ModePolicy` 默认实现 | 通用事实驱动的确定性模式建议，纯函数 | 已完成，Review PASS | `b582102` |
| P4-T3 | Pending Store + `ReasoningModeManager` | 查询/评估/切换/Pending 生命周期与审计 | 已完成，Review PASS | `b426275` |
| P4-T4 | Agent `reasoning__request_mode` Tool | Agent 只能记录请求，不能切换当前 Run | 已完成，Review PASS | `cc1275e` |
| P4-T5 | P2 RequestBuilder 按 Run 解析 model；P2/P3 Profile 接线 | 模式真实改变后续 Run 的执行配置 | 已完成，Review PASS | `353970c` |
| P4-T6 | 恢复、审计、集成测试、ADR、实施记录 | 状态可区分、可追溯，质量门禁通过 | 已完成，Review PASS | 本批提交 |

## 5. 批次验收标准

### P4-T0

- 旧 Session 文件（无字段）可读取，读取不强制回写。
- 设置模式跨重启保留；同模式不写文件。
- 不创建 Turn / Run，不写 Transcript / Active Context。
- 非法模式按 P1 既有 `invalid_input` 语义处理。

### P4-T1

- 复用 P0 `ReasoningRequest`、P3 `ContextProfile` / `ContextRetrievalPlan`，
  不重复定义。
- Profile 不变量在构造和 Manager 初始化时校验。
- Profile 不可变，不暴露共享可变对象。
- 所有预算字段都有真实消费路径；不硬编码生产模型。

### P4-T2

- 普通工具成功不触发降级；单次普通失败不触发升级。
- 停滞 / 连续失败在无预算压力时可建议 Deliberate。
- `budgetPressure` 阻止默认升级。
- Policy 不读写 Session、不创建 Run、不调用 Provider。

### P4-T3

- 当前模式以 P1 为唯一持久化来源。
- 同模式切换不写 Session。
- Pending 使用 `put / peek / acknowledge`；处理失败不删除请求。
- 旧 requestId 的 acknowledge 不会删除后来覆盖的新请求。
- 模式变更产生结构化 `ModeChangeRecord`。
- 请求频率限制可配置且不覆盖已有有效请求。

### P4-T4

- 工具只写 Pending Store，不调用 `switchMode`、不创建 Turn / Run。
- Tool Result 只声明“请求已记录”。
- 取消和频率限制返回明确失败证据。

### P4-T5

- 组合层可按 Run 的 `reasoningMode` 解析 model / reasoning /
  ContextProfile / RetrievalPlan / Budget。
- 同一 Run 内所有 Model Call 配置一致；新模式只影响新 Run。
- P2 不读取 P4 Pending Store，P3 不重新决定模式。
- 不支持的 Provider 配置不被伪装为已生效。

### P4-T6

- Session 当前模式、Run 实际模式、Pending Request 可区分、可恢复、可追溯。
- Pending 处理失败、旧请求覆盖、重启丢失等关键场景有覆盖。
- 类型检查、相关测试、代码审查通过；文档与 Commit 完整。

## 6. 实施进度

### 已完成

#### P4-T0：P1 Session 当前模式

- `MindSession.currentReasoningMode?: ReasoningMode`：P1 只持久化调用方选择的
  值，不推导、不应用默认值；旧 Session 缺失字段保持 `undefined`。
- `session.json` 解析：非法值按 `session_corrupt` 拒绝；缺失字段不写回。
- `SessionManager.setReasoningMode()`：复用 `storage.transaction` 的 per-session
  锁；先 `requireLoaded`，与 P1 其他写操作一致；同存储值不写文件；
  只更新 `currentReasoningMode` 与 `updatedAt`；不创建 Turn / Run，不写
  Transcript / Active Context，不修改已有 Run 的 `reasoningMode`。
- 测试：内存与文件后端参数化；重启保留；旧文件读取与 restore 后字节不变；
  损坏值；非法模式不产生部分写入；未加载/已关闭会话错误；双 Manager
  关闭后的 `session_closed` 防护。
- 审查：3 轮，最终 Standards PASS / Spec PASS。

#### P4-T1：Profile 与基础类型

- 新增 `packages/core/src/reasoning/{types,errors,profiles,index}.ts`：
  `ReasoningProfile` / Template / Profiles、Mode Evaluation / Decision /
  Switch / Pending / Audit 类型，以及 6 个 `ReasoningErrorCode`。
- 复用 P0 `ReasoningRequest`、P3 `ContextProfile` / `ContextRetrievalPlan`、
  P1 `ReasoningMode`，不重复定义协议。
- `buildReasoningProfiles`、`validateReasoningProfile(s)` 执行完整运行时
  不变量校验并深度冻结；默认 Fast/Deliberate 模板深拷贝预算后冻结。
- `toAgentRunBudget` 将 Profile 映射为 P2 `AgentRunBudget`。
- 共享规则：P0 新增 `readReasoningRequest`（协议校验与 P4 共用同一
  reasoning 形状规则）；P3 导出 `CONTEXT_RETRIEVAL_SOURCES` 并由
  retriever 复用。
- 包导出：`@ludens/core/reasoning` 与根导出。
- 测试：默认模板、定制模板、非法配置表（含 null、重复来源、子集、
  reasoning 形状、预算边界）、不可变性、预算映射。
- 覆盖率：`profiles.ts` 100% line / 100% branch / 100% funcs；
  `protocol/validation.ts` 100/100/100。
- 审查：2 轮；Standards / Spec / codebase-design 均 PASS。

#### P4-T2：Mode Policy

- 新增 `packages/core/src/reasoning/policy.ts`：
  - `ModePolicy`、`DefaultModePolicyOptions`、`createDefaultModePolicy`；
  - 纯函数评估，不读写 Session、不创建 Run、不调用 Provider；
  - Agent / Event / Manual / Runtime / 无来源建议统一处理；
  - 停滞或连续失败（达到阈值）才能在无预算压力时建议 Deliberate；
  - 只有当前决策阶段 `completed` 才建议降级 Fast；
  - 预算压力、单次失败、普通进展均保持当前模式；
  - 审计 reason 明确区分"预算压力阻止升级""缺乏停滞/失败证据"
    "完成降级被禁用"与"已是当前模式"；
  - 无来源建议按非显式建议处理，不伪装为 event 来源。
- 共享 `PROGRESS_STATUSES` / `MODE_SUGGESTION_SOURCES` /
  `MODE_DECISION_SOURCES` 与 `invalidReasoningInput`，避免词表漂移。
- 测试：表驱动覆盖 Agent/Event/Manual/Runtime、阈值、完成降级、
  预算压力、来源缺失、同模式请求、选项边界。
- 覆盖率：`policy.ts` 100% line / 100% branch / 100% funcs。
- 审查：3 轮；Standards / Spec 均 PASS。

#### P4-T3：Pending Store 与 Mode Manager

- 新增 `packages/core/src/reasoning/pending-requests.ts`：
  默认内存 Store，按 Session 只保留最新请求；`peek` 不删除；
  `acknowledge` 仅在 `requestId` 匹配时删除。
- 新增 `packages/core/src/reasoning/mode-manager.ts`：
  - `getMode` / `getProfile` / `getProfileFor`，当前模式只读 P1，
    缺失值固定按 Fast 解释（不提供可配置默认值）；
  - 纯 `evaluate`，对 policy 输出做边界校验并重算
    `previousMode` / `changed`；
  - `switchMode` 是唯一写入口，同模式不写 P1，读取与写入在同一
    per-session 锁内串行；成功变更在锁释放后发出 `ModeChangeRecord`；
    同步或异步审计 sink 失败不会反转已提交的状态；
  - `requestMode` 按 Session 使用 P1 式 `withLock` 串行，限流检查、
    newest-wins 写入与限流记账在同一临界区；写入失败不消耗限流额度；
  - `peekPendingRequest` / `acknowledgePendingRequest`；消费失败不删除请求；
  - 初始化校验 sessions / policy / pendingStore / audit hook / 限流配置；
  - 切换要求 Session 已 restore（P1 写入门槛），在接口文档中声明。
- 测试：13 项，覆盖切换、同模式、审计、Pending 生命周期、
  requestId 覆盖、限流（cooldown/window）、并发串行、写入失败、
  初始化边界、未 restore、失败切换保留请求、无 Turn/Run/Active Context。
- 覆盖率：`mode-manager.ts` 100% line / 98.70% branch / 100% funcs；
  `pending-requests.ts` 100/100/100。
- 审查：3 轮；Standards / Spec / codebase-design 均 PASS。

#### P4-T4：Agent Mode Request Tool

- 新增 `packages/core/src/reasoning/request-tool.ts`：
  - `reasoning__request_mode` 工厂，契约字段与设计 7.1 一致；
  - Handler 只调用 `requestMode`（依赖收窄为
    `Pick<ReasoningModeManager, "requestMode">`），不切换模式、不创建
    Turn / Run、不写 Transcript；
  - 完成文案只声明"请求已记录，后续 Run 可能消费，当前 Run 不变"；
  - 入口取消返回 `cancelled`；提交后观察到取消时返回 `cancelled`
    并携带 `requestId` 与"可能已记录"证据；
  - Manager 的 `ReasoningError` 转为 failed + `errorCode`；
    非模式错误原样抛出，由 P2 Dispatcher 处理；
  - 是否注册由组合层决定。
- P1 增加共享 `REASONING_MODES` 常量，Tool schema 与类型/守卫同源。
- 测试：6 项，覆盖工具契约、Pending 记录、结果证据、限流/非法输入、
  取消（入口与提交后）、非模式错误、工厂边界。
- 覆盖率：`request-tool.ts` 100% line / 100% branch / 100% funcs。
- 审查：2 轮；Standards / Spec 均 PASS。

#### P4-T5：P2 / P3 / P0 配置接线

- P2 公共类型：
  - `AgentBuildInput` 命名为接口，字段与旧内联参数一致；
  - `AgentRunResolutionInput` 只包含 Run-stable 字段
    （sessionId / turnId / runId / reasoningMode / budget）；
  - `AgentModelResolution` 支持固定 model 或按 Run 解析。
- `createSimpleAgentRequestBuilder` 与 `createContextAgentRequestBuilder`
  每次 build 解析 model，并在内部重建窄解析输入，排除每次变化的
  `tools` 快照；同一 Run 的自动压缩重建复用同一 model。
- Context builder 的 profile / reasoning / retrievalPlan / signals / focus /
  trigger 解析器同样只接收 Run-stable 输入。
- `toAgentRunBudget(profile, caps?)` 对调用方上限取更严格值，并校验
  caps 边界；Profile 永不放宽调用方限制。
- 集成测试模拟组合层：请求 → peek → evaluate → switch → acknowledge
  → 读取 Profile → 创建 Run → 预算映射 → Context Engine → Agent Loop →
  Provider 请求；验证 Fast/Deliberate 的真实配置差异、同一 Run 内两次
  Model Call 配置固定、旧 Run 模式不被 Session 新值覆盖。
- 依赖方向：`src/agent` 不导入 `reasoning`；P2 不读取 Pending Store。
- 审查：2 轮；Standards / Spec / codebase-design 均 PASS。

#### P4-T6：恢复、审计、测试、文档

- 负向自治测试：`evaluate` 不修改 Session、不切换模式。
- 并发切换串行（一次写入、一条审计）、同步/异步审计 sink 失败不影响
  切换结果、policy 输出 `confidence: NaN` 被拒绝。
- 验证：当前模式跨重启保留、旧 Run 模式不被 Session 新值覆盖、
  Pending 消费失败不删除请求、ModeChangeRecord 字段完整、
  Profile / Budget / RetrievalPlan 贯通。
- 全量测试 443 pass / 0 fail；类型检查通过。
- 新模块覆盖率：`profiles.ts`、`policy.ts`、`pending-requests.ts`、
  `request-tool.ts`、`errors.ts`、`types.ts` 100/100/100；
  `mode-manager.ts` 100% line / 99.41% branch / 100% funcs。
- 文档：ADR 0006、P4 实施记录、`AGENTS.md` 公共子路径。
- 审查：最终全量 Standards / Spec / codebase-design 通过；
  `differential-review` 未安装，记录为不可用。

### 后续

- P5 Event Manager 提供通用事件建议与进度事实；不把游戏事件名写入
  P4 Policy，不强制升级模式。

## 7. 审核与测试记录

| 批次 | code-review | codebase-design | 测试 | 结果 |
|---|---|---|---|---|
| P4-T0 | 3 轮 PASS | 条件不适用（仅本地持久化增量，无新模块边界） | 116 session tests + typecheck | PASS（`51acc6d`） |
| P4-T1 | 2 轮 PASS | 适用；2 轮 PASS | profiles/protocol/context 147 tests + typecheck | PASS（`b1d84b5`） |
| P4-T2 | 3 轮 PASS | 不适用（模块内部策略） | policy 4 tests + typecheck | PASS（`b582102`） |
| P4-T3 | 3 轮 PASS | 适用；3 轮 PASS | manager 13 tests + typecheck | PASS（`b426275`） |
| P4-T4 | 2 轮 PASS | 不适用（小型 Tool adapter） | request-tool 6 tests + typecheck | PASS（`cc1275e`） |
| P4-T5 | 2 轮 PASS | 适用；2 轮 PASS | agent/reasoning 29 tests + typecheck | PASS（`353970c`） |
| P4-T6 | 最终全量审查 PASS | 最终边界复核 PASS | 全量 443 tests + typecheck + 覆盖率 | PASS |

## 8. 已确认的实现决策

1. Session 当前模式缺省按 `fast` 解释，只读不写回。P1 只比较存储值：
   `setReasoningMode(legacy, "fast")` 会持久化显式请求；P4 Manager 在
   `switchMode` 中先将缺失值解释为 `fast`，同模式直接返回 `changed=false`，
   不会调用 P1 setter。因此支持路径不会产生无意义写入，同时 P1 不承担
   P4 的默认值语义。
   `setReasoningMode` 与 P1 其他写操作一样要求先 `restore`（`session_not_loaded`）。
2. Pending Store 默认内存实现；重启丢失作为明确限制。
3. 模式切换审计通过注入式 `onModeChange` 记录完整字段，不新增数据库。
4. P2 RequestBuilder 的 model 使用仓库既有 `Resolvable` 方式按 Run 解析。
5. 频率限制默认关闭（`cooldownMs = 0`），由组合层显式配置；超限返回
   `request_rate_limited`，不覆盖已有请求。
6. Provider / model 名称由组合层配置，P4 不硬编码生产模型。
7. `reasoning` 只使用 P0 已支持字段（`enabled` / `effort`），不新增假设；
   形状规则由 P0 `readReasoningRequest` 统一，P4 只选择自己的错误类型。
8. P4 Profile 的 `maxToolCalls` 必须为正数（Profile 是可执行配置）；
   P2 `AgentRunBudget` 仍允许 0 次工具调用，两者语义不同且均有消费路径。
9. P4 拒绝重复 `retrievalPlan.sources`；P3 Retriever 对同一输入静默去重。
   这是"配置显式性"与"运行容错"的分工，共享来源词表但不共享去重策略。
10. Policy 的 `trigger` 只校验为带字符串 `type` 的对象并按关联事实携带，
    不解析事件名/payload；完整 trigger 语义仍由 P1 负责。Policy 不消费该字段。
11. 请求冷却/频率限制属于 Session 级请求状态，在 T3 Manager 中实现，
    不放入 Policy 纯函数。`requestMode` 在同 Manager 内按 Session 串行，
    默认不启用冷却（`cooldownMs = 0`），由组合层显式配置。
12. Session 缺失 `currentReasoningMode` 固定按 Fast 解释；Manager 不提供
    可配置默认模式，避免偏离设计 10.2。
13. `switchMode` 的 reason 只要求非空；512 字符上限仅用于
    `requestMode` 的 Agent 请求理由。
14. 审计 sink 为 best-effort：状态已持久化后，sink 抛错不会把成功切换
    伪装为失败；Observability 告警由组合层负责。
15. `reasoning__request_mode` 完成后只报告请求事实；取消发生在提交后时
    不能回滚已写入的 Pending Request，工具证据明确标注"可能已记录"。
16. Tool 的模式枚举与 P1 `ReasoningMode` 共享 `REASONING_MODES`，
    避免 schema 与类型漂移；`name` 选项保留给组合层自定义注册。
17. 运行配置解析器只接收 Run-stable 输入；每次模型调用的工具快照不得
    影响 model/profile/reasoning/retrievalPlan，防止同一 Run 内配置漂移。
18. `toAgentRunBudget` 的 `caps` 是组合层用于"调用方限制更严格"的执行
    辅助映射，只能收紧预算；在 P4-T6 记录其生产接线由组合层完成。

## 9. 风险与限制

- Pending Request 重启丢失；当前模式仍由 P1 持久化。
- `progressStatus` / `recentFailures` / `budgetPressure` 的事实来源在 P5/P6，
  当前由调用方提供。
- 默认预算数字是初始可配置值，未用生产运行数据校准。
- 是否默认注册 `reasoning__request_mode` 由组合层决定。
- `differential-review` skill 当前未安装；P1 持久化增量按其要求记录为不可用。
- Profile 校验仍自行重建 `ContextProfile` / `ContextRetrievalPlan`；未来 P3
  增加可选字段时需同步扩展。后续可提取 P3 的非抛错 reader，当前不扩大范围。
- 导出模板/Profile 在类型层仍为可变，运行时已冻结；沿用仓库现有模式。
- `AGENTS.md` 的公共子路径列表已加入 `@ludens/core/reasoning`。
- §12 的完整评估观测字段（budgetPressure / progressStatus / recentFailures /
  changed）尚未由 `evaluate` 发出；当前只对真实切换发 `ModeChangeRecord`。
  结构化遥测接线由后续组合层 / P5/P6 接入。
- 限流与 Pending 状态为 Manager 实例级；默认 Pending Store 重启丢失
  （当前模式仍由 P1 持久化）。这是设计明确的限制。
- `switchMode` 的 `options.source` 在类型层已约束；未类型化调用传入
  `null` 时会被当作默认 `manual`，不影响类型安全调用路径。
- 本仓库没有组合层服务；T5 的消费流程（读取当前模式、消费 Pending、
  创建 Run、映射预算、接线 P2/P3/P0）由 `integration.test.ts` 模拟验证。
  生产组合逻辑不在 `packages/core` 内。
- 过渡 `createSimpleAgentRequestBuilder` 只按 Run 解析 model，其
  `reasoning` 仍为静态配置；生产路径应使用 Context RequestBuilder。
- `toAgentRunBudget` 的 `caps` 当前无生产调用者；组合层接入 P6 时使用。
- Tool 的 512 字符理由上限由 Manager 边界执行；P0 Tool schema 子集不支持
  `maxLength`，因此不在 schema 中重复声明。

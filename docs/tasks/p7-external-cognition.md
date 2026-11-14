# P7 External Cognitive Resources 任务文档

| 项目 | 内容 |
|---|---|
| 批次 | P7 — External Cognitive Resources & Game Adapter Extensions |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p7-external-cognition-final-implementation-zh.md` |
| 主模块 | 计划新增 `packages/core/src/extensions`（P7-T1 起）；P3 公共类型的向后兼容诊断字段（P7 完整性所需）；组合/测试层 |
| 前置 | P0–P6 已接受的契约与实现记录 |
| 状态 | Completed（A+B；C 未完成） |
| 最后更新 | 2026-11-15 |

> 本文件是 P7 的唯一实施依据与进度记录。设计细节以基线文档为准，本文不重复
> 完整设计，只记录逐批范围、真实契约核对结果、验收标准与实施进度。

## 1. 当前问题与根因

P0–P6 已提供模型协议、Session、Tool/Agent Loop、Context Engine、Reasoning
Mode、Event Manager 与 Execution Runtime。Agent 仍缺少一种受控方式去发现和
读取外部认知资源：

1. P3 `ContextPorts` 只有函数形状的查询端口，Memory/Knowledge/Cognitive/
   Capability 之间无法可靠区分来源身份；没有 Provider 级访问范围、版本、
   分页、部分失败与预算诊断。
2. 外部资源只能由调用方预先放进 `ContextRetrievalPlan`，Agent 不能通过 P2
   工具主动查询记忆、知识或 Skill 正文。
3. 没有 Adapter Manifest / 注册生命周期 / 所有权 / 安全切换接缝，无法把
   游戏 Adapter 的资源、事件、执行端口作为一个可预检、可回滚的扩展接入。
4. 空间记忆、版本化 Wiki、当前观察与能力目录没有明确的来源、时间与绑定语义。

**根因**：缺少一个位于共享基础设施层的资源接入层。不能靠继续扩大 P3
Retriever 或把游戏逻辑写进 Core 解决。

## 2. 范围与验收分层

P7 必须完成 A+B：

- **A：核心接缝完成。** 契约、路由、只读工具、能力目录和生命周期可运行。
- **B：离线组合完成。** 真实 P1–P6 模块 + 脚本化模型/Adapter + 受控资源
  通过端到端验证。
- **C：真实后端/游戏完成。** 不在本批；未接入时不得宣称生产可用。
  T5 的 guard 测试与 T7 的 deferred 查询测试证明 P7 的 blocked/applied
  行为；真实应用共享接纳窗口的接线属于 C 级，不能据此宣称生产切换安全。

五类资源固定为：`memory`、`knowledge`、`cognitive`、`worldState`、
`capability`。它们必须有显式 `kind`，不得靠方法形状猜测。

明确不做：具体数据库/Embedding/整站爬虫、自动记忆写入、Skill 代码生成与
沙箱、复杂经济策略、多 Adapter 同时控制同一 Mind、Subagent、跨世界历史迁移。

## 3. 批次计划

| 批次 | 交付 | 验收 | 状态 |
|---|---|---|---|
| P7-T0 | 真实契约映射与边界核验；任务文档 | 只确认阻塞项；确定窄增量清单 | Completed |
| P7-T1 | Provider/访问范围/引用/结果契约 | 显式 kind、真实来源、隔离与校验 | Completed |
| P7-T2 | Resource Service 与查询聚合 | 有界并发、精确 read、分页、取消、partial | Completed |
| P7-T3 | P3 ContextPorts 与诊断接线 | 固定视图、显式计划、required/optional 完整性 | Completed |
| P7-T4 | P2 查询工具与 Capability/Skill 目录 | Agent 可主动查询、逐层读 Skill、工具执行不越权 | Completed |
| P7-T5 | Adapter 注册、生命周期与安全更新 | 暂存提交、所有权、回滚、binding 与 blockers | Completed |
| P7-T6 | Wiki/空间/认知参考 Provider 与组合示例 | 接入方式可用，不实现数据库与游戏算法 | Completed |
| P7-T7 | P1–P6 端到端与故障验证 | 同 Session、真实核心模块、旧 Port/资源不串线 | Completed |
| P7-T8 | ADR、操作手册、最终验收记录 | 实现范围与未实现能力如实记录 | Completed |
| P7-T9 | 收尾语义与绑定加固 | 带版本引用默认 exact；跨 Session 工具拒绝；Build 守卫证据 | In Progress |

## 4. P7-T0：真实契约映射

核对时间：2026-11-15；基线提交：`0632c85`；工作目录 `packages/core`
现有 869 项测试通过，`tsc --noEmit` 通过（命令与范围见 §6）。

### 4.1 可直接复用

| 层 | 契约 | 用途 |
|---|---|---|
| P1 | `MindSession.id/worldSessionId/gameAdapterId`、`DocumentReference`、`ExecutionRef`、`MindTrigger` | 访问主体、世界绑定、文档与执行引用 |
| P1 | `SessionManager.searchTranscript/getTranscriptEntries/listOpenExecutionRefs` | 资源/上下文读取与在途执行事实 |
| P2 | `ToolProviderPort`、`RegisteredTool`、`ToolContext`、`ToolCallContext` | Adapter 工具与 P7 只读工具；`externalExecutionOwner` 仅表示执行 Ref 所有权，不是注册所有权 |
| P2 | `ToolRegistry.register/unregister/get/list/definitions/snapshot` | 工具注册与 Model Call 快照 |
| P2 | `ToolDispatcher.dispatch(calls, context, tools?)` | 校验参数、填充 `callId`、超时/取消、结果形状 |
| P2 | `ToolAccessPolicy` | 权限拒绝；P7 不新增权限协议 |
| P3 | `ContextPorts`、`ContextPortSearchRequest`、`ContextPortResult`、`ContextEntry` | 资源查询与 P3 接线 |
| P3 | `parseContextEntry`/`parseDocumentReference`、`ContextRetrievalPlan`、`requiredSources` | 结果校验、显式计划与 required 语义 |
| P3 | `provider_required_unavailable`、取消检查、稳定 Trace | 完整性失败与可观测性 |
| P5 | `GameEventSource.subscribe`、`GameEventNormalizer.normalize`、`EventManager` | Adapter 事件接入 |
| P5 | `ContextRequirements` → `toContextRetrievalPlan` | 事件需求提示（非强制） |
| P6 | `ExecutionPort`、`ExecutionBinding`、`ExecutionRuntime`、`ExecutionCloseGuard` | 固定绑定执行与关闭检查 |
| P6 | `ExecutionJournal`、`ExecutionRegistry`、notice delivery 记录 | 未解决执行/交付检查的事实来源 |

### 4.2 最小兼容扩展（需独立批准、独立提交）

| 层 | 增量 | 理由 |
|---|---|---|
| P3 | `ContextPortResult.diagnostics?`；`ContextBuildResult/Trace` 增加 completeness、失败/未查询 Provider、truncated、retryable | 现有 Port 无法表达 Provider 级部分失败；类型留在 P3，P7 结构化映射，P3 不 import P7 |
| P3 | required 来源 `diagnostics.completeness === "partial"` 时返回 `provider_required_unavailable`；optional partial 保留 entries 并生成简短模型可见诊断 | 防止用部分成功冒充 required 来源完整 |
不新增 P1 绑定写入口：`gameAdapterId` 在 `create` 后不可变，P7 的 `activate`
只能与既有绑定匹配，不能静默换游戏。

**T0 关于工具所有权的决定**：不修改 P2 公共契约。`ToolRegistry` 没有
registration owner token，但 Registry 是 per-binding 的，同一名称在注册期间
不能被其他写入者重复注册。P7 记录本 registration 注册的名称与 handler 引用，
注销前用 `registry.get(name)?.handler` 比对；同时写入仅供运行时读取的
metadata 标记。同名但 handler 不同则视为所有权丢失，不注销并在清理诊断中
记录。若 T5 的所有权测试证明该方式不足以防止误删，再单独提出可选的 P2
owner token 增量，不预先把该接缝加入本批。

### 4.3 不在本批

范围排除项见 §2；本批额外明确：

- 不重写 P3 Selector/Assembler/Compactor，不做自动检索或语义重排。
- 不改变 P2 调度并发/重试；单次 P7 查询内部才做有界并发。
- 不改变 P5 订阅/唤醒协议与 P6 Journal/notice/receipt barrier。

### 4.4 关键边界事实

1. `ToolContext` 只有 `sessionId/turnId/runId/signal`，没有 principal/world
   信息。因此访问范围必须由组合层在创建 Registry/工具闭包时绑定，不能来自
   模型参数。
2. P1 `gameAdapterId`/`worldSessionId` 只在 `create` 时写入，之后没有修改
   API。P7 激活必须校验候选 Adapter 与当前绑定的 `adapterId` 一致。
3. P3 Retriever 顺序遍历显式 Plan 的来源，每个来源只调用一个 Port 方法；
   Port 缺失或失败时按 required/optional 处理。P3 Engine 在构造时捕获
   `deps.ports` 对象，Retriever 每次检索读取该固定对象；计划中的 P7 稳定
   门面必须在每次 Port 方法调用入口解析当次已提交视图。
4. P3 完整性缺失与 T3 增量的关系见 §4.2；此处只记录 P2 生命周期事实：
   `ToolProviderPort` 由组合层拥有，Registry 只校验和存储工具；P7 对
   Adapter 只调用一次 `initialize/shutdown`，不重复初始化嵌套 Provider。
5. P2 已有两个 Request Builder：`createSimpleAgentRequestBuilder` 是过渡
   实现，`createContextAgentRequestBuilder` 是生产 P3 接线并强制
   `profile.mode === reasoningMode`。P7 只提供 ContextPorts，不创建第二套
   Builder，也不在 Run 中切换 Model/Profile。
6. P6 `ExecutionBinding` 为 `{ portId, scopeId }`；`executionBindingKey`
   必须由二者确定性派生，不能另造身份。
7. P6 内部有 `admissionPaused` 与 per-execution `withExecutionLock`，但
   它们不是公开的组合层独占接纳窗口；`ExecutionRuntime` 公共接口没有
   暴露该能力。P5 的 `generateObservationId` 是可选注入（默认仍为随机
   ID），`deliveryKey`、WakeupDeliveryStore 与 runtime_notice Observation
   已存在。因此 P7 不自行伪造共享窗口：`ExtensionLifecycleGuard` 必须由
   组合层提供；无法确认安全边界时 P7 返回 `activation_blocked`。
8. P6 已能区分快速终态、未确认终态、`refSync: pending` 与未 settled
   notice。T0 核验的影响 P7 卸载检查：卸载前必须能观察旧 binding 的
   pending notice/refSync；组合测试需显式注入确定性 Observation ID 与
   deliveryKey；快速终态已作为 Tool Result 暴露时 notice 标记 settled，
   不重复 Observation/Wakeup；“已启动但交付记录写入失败”保留
   started/uncertain 事实，不回退为确定未启动。P5/P6 持久化仍归组合层：
   T7 只在“重启/重试不得重复 Turn”的用例中接线 WakeupDeliveryStore，
   其余用例使用内存组合；P7 的资源生命周期不依赖该 store。
9. 仓库没有 `packages/app`；T7 的组合验证放在 `packages/core/test`，复用
   现有真实 P1–P6 模块与 Fake Provider/Port。P5 的订阅/解绑由组合层负责；
   T7 必须显式接线，不能只断言 getter 返回对象。
10. **P7 已知集成缺口（生产 C 级）**：当前仓库没有“Run/查询/执行共用”的
    公开接纳窗口，P7 核心不能在不重写 P6 的前提下创建它。T7 的离线组合
    使用受控的测试守卫（T5）与 deferred 查询（T7）证明 P7 在
    blocked/applied 两种结果下行为正确；真实应用组合层必须提供共享
    守卫，否则非首次资源变更一律
    `activation_blocked`。该守卫接线属于生产组合工作，不在本批宣称已完成。

## 5. 公共契约与安全约束（实施检查清单）

- 五类资源必须有显式 `kind`，按 `kind` 分派，禁止鸭子类型猜测。
- `scope: general|adapter` 只表示适用范围；访问范围是一个整体概念
  `access scope = principalKey + sessionId + binding`，其中 `binding` 是
  adapter/world/execution 三者组成的 `ResourceAccessContext.binding`。它由
  组合层授权并绑定到 per-binding Registry，不得由模型参数拼装。
- adapter-scoped Provider 必须声明 `adapterId` 且与当前绑定一致。
- 所有 Provider 结果在接收边界校验 source/kind/引用/大小；非法结果使该
  Provider 失败，不能静默滤成空成功。
- Read 只路由到 `ref.providerId`；不跨 Provider 回退搜索。
- `ResourceRef.documentId` 是 Provider 内稳定标识；进入 P3/P2 的
  `ContextEntry.id`、`sourceId`、`DocumentReference.id/documentId` 使用
  共享、确定、可逆的编码 helper。
- 查询与读取有 Provider 数量、并发、条目、正文、响应字节、超时上限；
  截断与未查询来源可见。
- 部分失败保留成功数据并标记 partial；全部失败返回不可用错误；取消不返回
  伪完成。
- P7 不写 Transcript、不写 Active Context、不写长期记忆、不启动执行。
- 工具参数不暴露 `principalKey/sessionId/worldKey/executionBindingKey`。
- 资源/工具变更只在组合层提供的接纳守卫确认的安全窗口提交；无法确认时
  返回 `activation_blocked`。
- 旧 ExecutionPort 与事件订阅固定绑定；有未解决执行/交付时不得卸载。

## 6. 实施进度与记录

### P7-T0 — Contract and Boundary Verification

- **Status**: Completed
- **Scope**: 只核对真实导出、签名、绑定不变量与现有测试基线；建立本文档。
- **Verified Contracts**:
  - P1 binding：`worldSessionId/gameAdapterId` 创建后无修改 API；
    `DocumentReference.source` 仅 `skill|knowledge|file`。
  - P2 registry/snapshot/ownership：支持 `snapshot()`；`RegisteredTool` 的
    `externalExecutionOwner`（`legacy|p6`）是执行 Ref 所有权，不是注册
    所有权；`ToolRegistry` 无 registration owner token；`ToolContext` 无
    主体/世界字段；`ToolProviderPort` 生命周期由组合层拥有；
    `ToolDispatcher` 为每次调用创建 per-call controller，校验 handler
    返回形状、填充 `callId`，并把 `ToolContext.signal` 透传给 handler。
  - P3 ports/diagnostics/signal/references：Port 形状统一、无完整性字段；
    Retriever 仅执行显式 Plan，required 失败已映射为
    `provider_required_unavailable`；`ContextPortSearchRequest.signal`
    在每个 Port 调用处构建并转发，取消在查询前后检查；
    `ContextPortResult` 只有 `entries/references`；Engine 构造时捕获
    `deps.ports`，Retriever 读取同一固定对象。
  - P5 source/observation/wakeup：Source/Normalizer 配对由组合层负责；
    runtime_notice Observation、可通过注入配置的 Observation ID（默认
    随机）、`deliveryKey`、WakeupDeliveryStore 与
    `ContextRequirements` 提示语义已存在；`ContextRequirements` 不创建
    required 来源。
  - P6 binding/unresolved/delivery：`ExecutionBinding {portId, scopeId}`；
    Close Guard 覆盖未解决执行、pending Ref 与未 settled notice；
    runtime 内部有 `admissionPaused` 与 per-execution `withExecutionLock`
    （不是公开共享接纳窗口）；快速终态/未确认终态/交付记录失败语义已有
    测试覆盖。
  - Composition admission：仓库无 `packages/app`；存在过渡
    `createSimpleAgentRequestBuilder` 与生产
    `createContextAgentRequestBuilder`；T7 使用测试组合层并显式接线。
- **Changes**: 新增本任务文档；无源代码修改。保留的既有行为：P0–P6
  源码与测试未修改。独立批准的公共增量：无（本批仅文档；P3 公共增量
  计划在 P7-T3 单独提交）。
- **Tests**（工作目录 `packages/core`）:
  - `node --test "test/**/*.test.ts"`：869 pass / 0 fail。
  - `npx tsc --noEmit`：pass。
  - 范围说明：仓库当前只有 `packages/core`，上述命令覆盖其全部现有测试。
  - 复用 Fixture/测试：现有 `test/session`、`test/agent`、`test/tools`、
    `test/context`、`test/events`、`test/execution` helpers；本批未新增。
  - 真实模块/替身边界：基线测试使用真实 P1–P6 模块与既有 Fake
    Provider/Port；本批无代码修改，未新增替身。
  - 新增用例发现的独有风险：无（本批未新增用例）。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec 双轴）
  - Specialized skills: none
  - Reason for specialized review: not applicable（docs-only；无架构、公共接口或安全代码变更）
  - 轮次 1：Standards 3 项硬性（Review 记录缺失、未提交却声称提交、测试
    命令缺少工作目录）+ 4 项判断；Spec 4 项缺失（P5/P6 核验、接纳/
    RequestBuilder、P2 Provider 生命周期、Review 记录）、2 项提前完成
    声明、1 项措辞错误。已修复。
  - 轮次 2：Standards NOT PASS（Review 记录字段不完整、范围重复、测试
    范围表述、`binding` 歧义、optional/mandatory 措辞）；Spec NOT PASS
    （把内部 per-execution 锁误述为公开共享接纳窗口、P5 确定性 ID 默认
    误述、Review/验收字段缺失、signal 与 handler 返回形状核验不足）。
    已修复：记录 P7 生产组合守卫缺口，不再声称 P6 已有共享窗口。
  - 轮次 3：Standards NOT PASS（findings 计数不一致、状态行过期、P5/P6
    措辞在别处仍不一致）；Spec NOT PASS（P6 接纳窗口限定词、P5 确定性
    Observation ID 默认值、`deps.ports` 捕获事实未记录、Review Tests
    模板字段缺失、状态行过期、把尚未实现的门面写成现在时）。已修复：
    统一 P5/P6 措辞、补记 Engine 捕获固定 ports 对象、补 Tests 模板
    字段、修正计数与状态。
  - 轮次 4：Standards PASS；Spec NOT PASS（WakeupDeliveryStore 持久化
    适用场景未记录、§18 Changes/Tests 模板字段不完整）。已修复：记录
    T7 的持久化使用边界与本批“保留的既有行为/独立增量/独有风险”。
  - 轮次 5：Standards PASS；Spec PASS；无新增 finding。
  - Review rounds: 5
  - Findings fixed: 34（轮次 1：14；轮次 2：9；轮次 3：9；轮次 4：2；
    轮次 5：0。两个轴对同一文本问题的重复发现按各轴计数；跨轮重复项
    按各轮重新发现计数。）
  - Remaining findings: none
  - 架构/安全审查: `codebase-design` 不适用（docs-only）；安全差异审查
    未安装/不适用
  - 不可用 Skill/未覆盖限制: `diagnosing-bugs` 不适用；`differential-review`
    未安装，未声称执行
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 5 通过
  - [x] 阻塞项已确认，未扩大范围
  - [x] 窄增量清单明确
  - [x] 未把文档建议当成已复现 Bug
  - [x] 最终 Diff 已审查
- **Review metadata note**: 记录轮次 5 PASS 与验收勾选只修改评审元数据，
  不改变本批核验结论或代码范围；按 AGENTS §6.3 的元数据例外处理，不再
  开启新的返修轮次。
- **Commit**: `ac10a9d` — `docs(p7): add external cognition task plan and contract map`

### P7-T1 — Provider, Access, and Result Contracts

- **Status**: Completed
- **Scope**: 新增 `packages/core/src/extensions` 的类型、错误、校验与导出；
  不包含 Resource Service（T2）、P3 门面（T3）、Adapter 生命周期（T5）。
- **Changes**:
  - `types.ts`：五类 Provider、显式 `kind`、general/adapter scope、访问
    绑定、`ResourceRef`、查询/读取结果、调用 limits 与 Error codes；
    Provider 结果只使用 P7 自有类型，不重建 P3 Entry/Reference。
  - `validation.ts`：按 `kind` 校验 Provider 形状；按 Provider 身份在接收
    边界规范化 entry id / sourceId / reference id / documentId；校验
    source/kind、文档引用来源、freshness（非 worldState 不得声明
    `current`）、有界大小与 Provider 级 issue；非法结果携带 providerId。
  - `errors.ts`：`ExtensionErrorCode` 与 `ExtensionError`。
  - `package.json`/`src/index.ts`：新增 `@ludens/core/extensions` 子路径。
  - T2/T3/T5 契约未进入 T1 公共类型；`ResourceService`/`ResourceView`
    在 T2 定义，Adapter Manifest/生命周期类型在 T5 定义。
- **Tests**（工作目录 `packages/core`）:
  - `test/extensions/contracts.test.ts` + `validation-edge-cases.test.ts`：
    23 pass。
  - 全仓 `node --test "test/**/*.test.ts"`：930 pass / 0 fail。
  - `npx tsc --noEmit`：pass。
  - coverage（仅 T1 测试）：`validation.ts` 99.84 line / 95.63 branch /
    100 funcs；`types.ts`/`errors.ts` 100/100/100。未覆盖的
    `validation.ts:172-173` 是 `withProviderDetail` 对非
    `provider_invalid_result` 错误的重抛防御分支；当前调用路径不会产生
    该错误类型，记录为防御性分支。另一未覆盖分支是
    `parseResourceProvider` 的可选 `version` 存在路径
    （`validation.ts:418`），属正常契约输入，尚未由 T1 用例单独命中。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards PASS（判断项：大小限制、T1 覆盖率、未用 helper、
    部分类型前移）；Spec NOT PASS（未在接收边界强制 Provider-qualified
    身份、freshness 未约束、无大小上限、错误缺 providerId、部分证据
    缺失、T3/T4/T5 类型范围前移）。
  - 修复：接收边界命名空间化、freshness 约束、硬大小上限、错误 details、
    T1 专属测试与类型范围收敛。
  - 轮次 2：Standards PASS（判断项：嵌套错误双标签、残余无界字段、
    重复校验块、常量位置）；Spec PASS。已修复：接收边界命名空间化、
    freshness 约束、硬大小上限、错误 details、T1 专属测试与类型范围
    收敛。
  - 轮次 3：Standards PASS；Spec PASS（冻结 diff）。无新增阻塞项。
    保留非阻塞观察：部分嵌套标签仍重复、边界常量语义命名可细化；
    不影响验收与信任边界。
  - Review rounds: 3
  - Findings fixed: 9（轮次 1：6；轮次 2：3；轮次 3：0）
  - Remaining findings: none（非阻塞观察已记录，不阻断提交）
  - 架构/安全审查: 本批涉及公共 Provider/信任边界契约，按 AGENTS
    §6.2 评估了 `codebase-design`；模块边界保持 `extensions` 单层，
    未引入跨层反向依赖，无需额外架构返修。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装，未声称执行；
    `diagnosing-bugs` 不适用。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 3 通过
  - [x] 显式 kind、scope/access 分离、Provider identity、ResourceRef、
        limits、完整性与错误码可验证
  - [x] 同一 documentId 在不同 Provider 不串读；不同世界/主体不跨界
  - [x] 非法结果失败有据，未被滤成空成功
  - [x] 最终 Diff 已审查
- **Commit**: `8c06c24` — `feat(extensions): add resource provider contracts and validation`

### P7-T2 — Resource Service and Query Aggregation

- **Status**: Completed
- **Scope**: 新增 `resources.ts` 与只读资源服务；不含 P2 工具（T4）与
  Adapter 注册（T5）。
- **Changes**:
  - 按 `kind` 分派五类 Provider；访问范围在查询前校验，adapter scope
    只在匹配 binding 下可见。
  - Provider 数量/并发/条目/正文/响应字节/超时上限；有界 worker pool。
  - 固定输入与时钟下确定性的稳定交错合并；同一 documentId 经 T1 接收
    边界命名空间化后不会串读。
  - Partial 保留成功数据并列出 issues；全部失败抛
    `provider_unavailable`；取消不返回伪完成；超时停止接纳迟到结果。
  - 查询/能力目录游标使用 SHA-256 摘要绑定 source/query/provider 选择/access/
    generation；只在 Provider 显式给 cursor 时提供下一页。
  - Read 只调用 `ref.providerId`；exact 校验 version/section/hash，
    latest 返回新版本；正文按 `maxReadChars` 截断并标记。
  - Capability 目录过滤、能力可用性解析钩子与 partial/issues。
- **Tests**（工作目录 `packages/core`）:
  - `resources.test.ts` 14 pass；`edge-cases.test.ts` 资源相关用例通过；
    全仓 947 pass / 0 fail；`tsc --noEmit` pass。
  - coverage（T2 测试）：`resources.ts` 99.44 line / 95.95 branch /
    98.85 funcs。未覆盖分支：`createDeadline` 的“创建前已 abort”、
    query/capability 的 emitted-cursor 上限守卫（防御性；合法输入下最大
    emitted cursor 约 86,000 < 256,000，用于未来上限调整），以及
    `bounded` 对超长 issue/error 消息的截断路径（正常边界输入，T2 用例
    未命中）。
  - T1 `validation.ts` 的完整分支覆盖由 T1 测试提供；T2 测试只覆盖其
    使用路径。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards PASS（7 项判断：call limits 未复核、游标解码重复、
    cursor 输入无上限、聚合重复、byte guard 未含 issues/nextCursor、
    read 错误未归一、测试重复）；Spec NOT PASS（游标未绑定来源版本、
    read cursor 未绑定、无 per-provider 子预算、read 未应用总字节预算、
    latest 未说明引用变化、exact 无锚点、测试缺口、capability 目录归属）。
  - 修复：call limits 复核；输入 cursor 上限；查询/能力 cursor 增加
    catalogRevision；read cursor 包装并绑定 provider/document/access/
    generation/catalogRevision；per-provider 子预算；query/read/
    capability 总字节预算（含 nextCursor）；exact 要求 version 或
    contentHash；read 工具返回 requestedRef；补稳定性/边界测试。
  - 轮次 2：Standards NOT PASS（输入 cursor 上限 8,000 小于自身可生成的
    合法 cursor 大小，正常分页会失败；byte guard 缺 truncated/
    completeness；预算裁剪后仍提供会跳过条目的 cursor）；Spec NOT PASS
    （undefined read 被当作“不存在”、read cursor 未校验版本/章节/hash、
    edge-case 交错断言仍为恒真、错误文本未脱敏、capability 目录范围争议）。
  - 修复：输入 cursor 上限改为 64,000 并验证最大合法 cursor 往返；
    query/read/capability 预算包含 completeness/truncated；裁剪条目时
    丢弃 cursor；undefined read -> `provider_invalid_result`；read cursor
    校验 version/section/contentHash；交错断言改为 Provider 顺序；
    `bounded` 脱敏 password/token/secret/api-key/URL userinfo。
  - Scope 决策：`listCapabilities` 保留在 T2，因为 §13 T2 要求“五类方法
    分派”且 Resource Service 负责有界目录读取；T4 负责
    `capability__list` 工具、`capabilities.ts` 目录整形与 guide/
    executable 可用性判定。
  - 轮次 3：Standards PASS（残余：cursor 边界测试未命中长度检查、
    read 脱敏未单独测试；已补）；Spec NOT PASS（sanitizer 不覆盖
    JSON/Bearer、交错测试仍无法区分交错与拼接、emitted cursor 未按
    输入上限校验）。
  - 修复：sanitizer 增加 JSON 键值与 Bearer 模式；交错测试改为
    2×2 并断言 A,B,A,B；输入 cursor 上限提高到 256,000，emitted
    cursor 超出时丢弃，增加 32 Provider × 2,000 字符 cursor 往返测试；
    read 分页校验版本/章节/hash 连续性。
  - 轮次 4：Standards NOT PASS（cap 提升到 256,000 后 oversized 输入测试
    仍使用旧长度，未命中长度守卫；emitted cursor 守卫未覆盖）；Spec PASS。
  - 修复：oversized 输入测试改为 256,001，覆盖 query/read/capability
    输入长度守卫；emitted cursor 守卫记录为防御性分支（合法输入下最大
    emitted cursor 约 86,000 < 256,000，守卫用于未来上限调整）。
  - Findings fixed: 24（轮次 1：15；轮次 2：5；轮次 3：3；轮次 4：1）
  - Review rounds: Standards 5 / Spec 4（下列合并记录按轮次 1–4；
    Standards 第 5 轮为最终确认）
  - Remaining findings: none（极端 maxProviders 配置可触发 emitted-cursor 防御分支；行为安全：丢弃 cursor + truncated）
  - 架构/安全审查: 本批涉及资源预算与信任边界；模块保持
    `extensions` 单层，未引入 P3 反向依赖。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装，未声称执行。
  - Final result: PASS
- **Acceptance**:
  - [x] 最终 Standards 复审通过（Spec 轮次 4 PASS）
  - [x] 部分失败不隐藏；全部失败不返回空成功；取消/超时不接纳迟到数据
  - [x] Provider 数量增加不使单次请求无界增长
  - [x] Read 精确路由；版本变化与不存在语义明确
  - [x] 最终 Diff 已审查
- **Commit**: `04bc24d` — `feat(extensions): add bounded resource query and read service`

### P7-T3 — P3 ContextPorts and Diagnostics

- **Status**: Completed
- **Scope**: P3 可选诊断字段与 Retriever/Engine 透传；P7 ContextPorts
  门面。不改变 P3 Selector/Assembler/Compactor 或 Agent Loop。
- **Changes**:
  - `context/types.ts` 增加 `ContextRetrievalDiagnostics` /
    `ContextRetrievalSourceDiagnostics`；`ContextPortResult` 增加可选
    `diagnostics`；Trace/BuildResult 增加诊断字段。字段留在 P3，
    P7 只做结构化映射，P3 不 import P7。
  - Retriever：校验 Provider 诊断形状；required 来源 partial 抛
    `provider_required_unavailable`（保留 diagnostics details）；
    optional partial 保留有效 entries，并生成一条有界 runtime
    diagnostic entry；Trace 保留诊断。
  - Engine：`ContextBuildResult.retrievalDiagnostics` 与
    `ContextBuildTrace.retrievalDiagnostics` 透传。
  - `context-router.ts`：稳定 ContextPorts 门面；每次 Port 调用入口
    捕获已提交视图；`isAvailable` 决定是否暴露来源；read 解码
    provider-qualified documentId，使用 latest。
  - 边界说明：单次 Port 调用固定视图不等于整次 Run/Context Build
    固定；两次顺序查询之间仍可能提交新 generation。生产组合层必须让
    guard 覆盖整个 Build/Run 窗口；T7 build-scoped guard 测试验证该
    接线模式，不能把测试守卫直接当生产证明。
- **Tests**（工作目录 `packages/core`）:
  - `test/context/diagnostics.test.ts` 12 pass；
    `test/extensions/context-router.test.ts` 9 pass；
    全仓 1009 pass / 0 fail；`tsc --noEmit` pass。
  - coverage：`retriever.ts` 99.44 line / 97.76 branch / 100 funcs；
    `context-engine.ts` 100 / 99.32 / 100；`context-router.ts`
    100 / 97.50 / 100。未覆盖的 `retriever.ts:450-451/653-654` 是
    “信号在检查点之间 abort”的防御性取消检查；取消已由前置/逐来源检查
    覆盖，记录为防御分支。`context-router.ts` 未覆盖分支为
    `request.limit` 存在时的可选转发路径（正常输入；T3 用例仅覆盖省略
    limit 的情况）。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1–3：Standards/Spec 逐轮返修；最终轮 Standards PASS、
    Spec PASS（冻结 diff）。原始逐轮计数未在本文件保留，修复项如下。
  - 修复：每次 Port 调用捕获已提交视图（替代构造时快照）；required
    端口拒绝时的取消错误优先于 provider_unavailable；optional partial
    合成诊断条目有界（最多 8 Provider / 600 字符）；Trace 与
    BuildResult 诊断克隆；诊断形状校验；检查点之间的防御性取消检查。
  - Review rounds: 3
  - Findings fixed: 6（按上述修复项）
  - Remaining findings: none（未覆盖的检查点取消分支记录为防御性）
  - 架构/安全审查: 本批新增 P3 公共可选字段与稳定门面，按
    `codebase-design` 评估依赖方向：P3 不依赖 P7，P7 单向依赖 P3；
    未改变 Selector/Assembler 边界。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装，未声称执行。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 3 通过
  - [x] required partial 不被部分成功蒙混；optional partial 保留数据并
        标记不完整
  - [x] 每次 Port 调用固定视图；整次 Build/Run 一致性依赖组合守卫覆盖
        整个窗口（T7 build-scoped guard 测试验证接线）
  - [x] P3 真实模块测试通过
  - [x] 最终 Diff 已审查
- **Commit**: `389b15a` — `feat(context): thread provider diagnostics through retrieval`

### P7-T4 — Resource Tools and Capability Catalog

- **Status**: Completed
- **Scope**: `resource-tools.ts` 与 `capabilities.ts`；不新增第二套工具
  Dispatcher，不自动执行 Skill。
- **Changes**:
  - `resource__query` / `resource__read` / `capability__list`：只读、
    immediate、sideEffect none、无权限声明；参数不暴露 session/binding；
    Handler 不填 callId，只调用受信任 ResourceService。
  - 输出包含可复用 `ref`、references、completeness/issues/truncated/
    cursor；读取结果同时给出 `requestedRef` 与返回 `ref`。
  - `capabilities.ts`：guide Skill 不需要 executionToolName；executable
    Skill 必须在当前 P2 工具视图中可用，否则降级 unavailable 并保留
    原因；resolver 不授予权限。
- **Tests**（工作目录 `packages/core`）:
  - `resource-tools.test.ts` 12 pass；coverage `resource-tools.ts`
    100 line / 96.39 branch / 100 funcs；`capabilities.ts`
    100 / 100 / 100。`resource-tools.ts` 未覆盖分支是失败消息的
    `bounded` 截断路径（400 字符上限；正常错误边界，T4 用例未命中）。
  - 全仓 1010 pass / 0 fail；`tsc --noEmit` pass。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards PASS（判断：resource_not_found 文本未限长、
    参数断言依赖 Dispatcher 校验）；Spec NOT PASS（read 结果的
    L2 references 没有可复用 ref、Schema 缺少有界数量元数据、
    省略 mode 时默认 exact 与最小参数不兼容、能力可用性未考虑
    AccessPolicy 提示）。
  - 修复：resource_not_found 文本 bounded；read 结果 references 复用
    `serializedReference` 生成可读取 ref；Schema 增加 maxItems/
    minimum/maximum/maxLength；省略 mode 默认 latest；能力 resolver
    增加可选 `isToolAuthorized` 提示；补相应测试。
  - 轮次 2：Standards PASS；Spec PASS。增量复查发现 `capabilities.ts`
    未授权原因分支未被覆盖（94.12% branch）；补充无既有 reason 的
    bare descriptor 与 authorized-true 用例后达到 100% branch。
  - 轮次 3（增量确认）：Standards PASS；Spec PASS。按 Standards 判断
    项将易误解的测试变量 `unauthorizedAllowed` 更名为
    `authorizedAllowed`，断言与源码未变。
  - Review rounds: 3（含 2 次增量确认）
  - Findings fixed: 7（轮次 1 Spec 4 + Standards 文本限长 1；轮次 2
    覆盖率分支 1；轮次 3 命名 1）
  - Remaining findings: none。参数校验用例经 P2 Dispatcher 公共接缝
    验证，符合 AGENTS §7.1 的公共接缝要求，不做实现级断言（判断项，
    已记录理由）。
  - 架构/安全审查: 工具层保持只读与权限边界；未把 Skill 文本提升为
    System 规则或自动执行。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 3 通过
  - [x] Agent 主动查询/读取真实 Provider 数据并经 P2 保存
  - [x] 指导型 Skill 不要求单一执行工具；未授权工具仍由 P2 拒绝
  - [x] 同一结果不重复注入（T4 工具每次调用只返回一份结果与 ref；
        T7 端到端验证检索内容与 Skill 正文按需进入上下文）
  - [x] 最终 Diff 已审查
- **Commit**: `583a5ce` — `feat(extensions): add resource query tools and capability catalog`

### P7-T5 — Adapter Registry and Lifecycle

- **Status**: Completed
- **Scope**: `adapter-registry.ts`；不实现多 Adapter 并发、分布式注册或
  P6 Journal/通知重写。
- **Changes**:
  - per-binding Registry；generation 化 ResourceView；gated Resource
    Service 与按 generation 缓存的 ContextPorts 门面。
  - 候选注册不可见；激活前预检 manifest/provider/tool/event/execution
    binding；Adapter initialize 一次；工具注册所有权与回滚。
  - 组合层 `ExtensionLifecycleGuard` 独占窗口；in-flight 查询阻止变更；
    无守卫时拒绝结构变更；rollback 失败保持 admission closed。
  - deactivate/unregisterAdapter/shutdown 的清理失败记录、
    `retryCleanup` 与幂等行为；只注销本 registration 拥有的工具。
- **Tests**（工作目录 `packages/core`）:
  - `adapter-registry.test.ts` 36 pass；coverage
    `adapter-registry.ts` 100 line / 98.96 branch / 100 funcs。
    剩余未覆盖分支为防御性 `isExtensionError`/清理失败原因组合与默认
    选项路径，合法调用路径已覆盖。
  - 全仓 1015 pass / 0 fail；`tsc --noEmit` pass。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards NOT PASS（提交后仍以 `active === null` 豁免
    guard；shutdown 在 deactivate 被拒时仍关闭 admission 且不可恢复并
    误报 cleanup_failed；仅重抛的 try/catch；重复 provider 列表与
    change 字面量等判断项）；Spec NOT PASS（初始化失败/guard 拒绝后
    再次 shutdown 同一 Adapter；unregister 重复记录 pending；activate
    未核对 Manifest 身份；缺少执行 Port 不被取消的测试）。
  - 修复：guard 豁免改为 `!committed`；shutdown 对被拒 deactivate
    重新抛出 `activation_blocked` 并保持 open；成功 shutdown 记录
    `shutDownAdapters`，pending 去重并按 Adapter 路由；activate 校验
    Manifest 身份并将解析结果固定到 ActiveAdapter；工具/清理失败时
    保留所有权与 port；ContextPorts 按 generation 固定 provider 视图；
    增加执行 Port 不被 start/cancel、阻塞恢复、pending 清理、resolver
    接线与视图固定测试。
  - 轮次 2：Standards PASS；Spec NOT PASS（Adapter shutdown 已成功但
    工具删除失败时，shutdown/unregister 会消费掉 marker，随后
    retryCleanup 再次调用 shutdown）。
  - 修复：pending 检查先于 marker 消费；新增表驱动测试覆盖
    shutdown/unregister 两条入口，断言 shutdown 只调用一次且重试只删除
    工具。轮次 3 增量复审：Standards PASS；Spec PASS。
  - Review rounds: 3
  - Findings fixed: 17（轮次 1：14；轮次 2：3）
  - Remaining findings: none。非阻塞记录：已关闭且仍有 pending cleanup
    时重复 shutdown 直接返回，恢复入口是 `retryCleanup`；`getActive`
    在只有 general provider 时返回无 `adapterId` 的视图信息（已加注释）。
  - 架构/安全审查: 变更边界、所有权、binding 与接纳守卫；P7 不接管
    P1 Session 锁、P6 状态机或 P5 队列；manifest 身份在激活时固定。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装；生产组合层
    共享接纳窗口仍需应用侧接线（C 级）。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 3 通过
  - [x] 冲突不破坏旧工具；回滚失败不开放运行
  - [x] 有未解决执行/交付风险时不卸载原 Port（由组合守卫提供事实；
        阻塞 deactivate 保留 ExecutionPort，未调用 start/cancel）
  - [x] 无安全事实时拒绝热切换
  - [x] 最终 Diff 已审查
- **Commit**: `845bb2d` — `feat(extensions): add adapter registry lifecycle`

### P7-T6 — Reference Providers and Composition Examples

- **Status**: Completed
- **Scope**: 仅测试 Fixture / Core 外示例；不新增数据库、爬虫或游戏算法。
- **Changes**:
  - `test/extensions/fixtures/reference-providers.ts`：受控经历记忆、
    双版本 Wiki（v1/v2）、世界绑定空间记忆（相同坐标不同 worldKey）、
    当前观察（freshness current）、带假设的经济估计、guide/executable
    Skill 目录。
  - `reference-providers.test.ts`：逐来源查询/读取；两个世界同坐标不
    串线；两个文档版本通过 sourceVersion/contentHash/reference.version
    保持区分；guide 不需要单一 executionToolName。
- **Tests**（工作目录 `packages/core`）:
  - `node --test test/extensions/reference-providers.test.ts`：3 pass。
  - 全仓 1015 pass / 0 fail；`tsc --noEmit` pass。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards NOT PASS（Wiki read 忽略 contentHash，按自身
    发布的 hash 精确读取返回 null；references/reads 测试未执行读取且
    重复版本集合断言；createdAt 早于 observedAt）。Spec PASS
    （非阻塞：contentHash 区分未断言、search→read 手工构造）。
  - 修复：Wiki read 支持 hash→version 解析、拒绝版本/hash 冲突与
    非 overview 章节；测试按每条 reference 的 version+contentHash 精确
    读取并断言内容/hash 连续；仅 hash 读取返回 1.0；冲突锚点返回
    null；createdAt 与 observedAt 对齐；guide ref 使用 helper；
    descriptorNamed 重命名；补充未知文档 null 读取。
  - 轮次 2（增量）：Standards PASS；Spec PASS。
  - Review rounds: 2
  - Findings fixed: 7（Standards 3 + 非阻塞强化 4）
  - Remaining findings: none。非阻塞记录：跨世界 fixture 抛普通 Error
    经 P7 映射为 retryable `provider_unavailable`（测试按实际语义
    断言）；fixture 文本为示例游戏数据，不进入 Core 逻辑；test 2 的
    service 选项重复构造未抽象。
  - 架构/安全审查: 仅测试资源，不改变 Core 依赖方向；参考 Provider
    的版本/hash/时间/世界绑定语义与真实接入契约一致。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装；未声称真实
    Wiki/游戏后端已接入（C 级未完成）。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 2 通过
  - [x] 每个来源有实际读取路径与可验证引用
  - [x] 两个世界同坐标不串线
  - [x] 两个文档版本不被合并为一条无来源规则
  - [x] 最终 Diff 已审查
- **Commit**: `11da6c1` — `test(extensions): add reference resource providers`

### P7-T7 — End-to-End and Failure Verification

- **Status**: Completed
- **Scope**: 真实 P1/P2/P3/P4/P5/P6 + Fake Model Provider + Fake
  ExecutionPort + 受控资源；不新增生产组合层。
- **Changes**:
  - `test/extensions/end-to-end.test.ts`：Agent 先经 P3 检索 Wiki，再经
    P2 `resource__query`/`resource__read` 选择 Skill，随后调用 P6 长任务
    `game__mine`；Fake Port 完成后经 notice bridge → P5 Observation →
    同一 Session 新 Run 读取执行反馈。
  - 验证首个请求包含检索内容但不含未读取的 Skill 正文；读取后正文进入
    后续请求；工具消息成对；Session 不重建；P7 不取消执行；旧执行
    binding 不串线。
  - 追加 deferred 查询测试（T8 后续补丁提交，不在 `24e74f4`）：
    查询进行中结构变更返回 `activation_blocked`；取消在 Provider 仍被
    阻塞时以 `cancelled` 结束；释放迟到响应后，后续查询只看到新结果。
- **Tests**（工作目录 `packages/core`）:
  - T7 原提交 `24e74f4`：1 pass；后续补丁：2 pass。
  - 提交时全仓 1016 pass / 0 fail；T9 后为 1018（见 T9）；
    `tsc --noEmit` pass。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards PASS（判断：固定 flush、工具配对诊断、`notice!`
    与非阻塞证据缺口）；Spec NOT PASS（旧 Port 不转发未真正验证；
    `resource__query` 只验证脚本调用，未验证结果与读取来源）。
  - 修复：Adapter 使用 live getter，激活后切换到另一 binding 的 Port；
    断言 registry 仍返回激活时固定的 Port，旧执行未解决时另一 Port 的
    完成事件不改变 Journal，且两 Port 均未被 cancel。读取调用改为解析
    `resource__query` 工具结果并从其 ref 派生参数；断言查询结果包含
    Explore Guide/skill_catalog、读取结果 source skill/providerId、
    call_mine running + executionId、最终 assistant 文本、第二次 Run
    id 与第一次不同；固定 sleep 改为有界轮询 Journal；配对诊断返回
    具体 call id。
  - 轮次 2（增量）：Standards PASS；Spec PASS。
  - 轮次 3（提交后补丁）：Spec NOT PASS（T7 缺少 §13 要求的 deferred
    激活阻止与迟到响应验证；文档把 blocked 证据误归给 allow guard）。
    Standards NOT PASS（新测试记录误归 `24e74f4`、T7 测试数与全仓数
    不一致、迟到响应断言不可失败）。修复：新增 deferred 测试并断言
    pending 在 Provider 仍阻塞时已 cancelled；记录归属改为 T8 后续
    补丁；同步当时的 1016/135；文档改为 T5 + T7 证据。
  - 轮次 4（记录确认）：Standards PASS；Spec PASS。
  - Review rounds: 4
  - Findings fixed: 12（原评审 7：Spec 2 + Standards 5；补丁复查 5：
    Spec 2 + Standards 3）
  - Remaining findings: none。非阻塞记录：另一 Port 事件的 5ms 负向
    观察窗口、`started` 状态重复断言、与 execution integration 测试
    的 helper 相似性，均不影响证据。
  - 架构/安全审查: 组合测试显式接线 P5/P6；P7 未接管 Run、Journal、
    Notice 或执行状态机；旧执行绑定不因 getter 变化而重绑。
  - 不可用 Skill/未覆盖限制: 真实模型/真实游戏 Adapter 未接入；脚本化
    模型只证明调用链，不证明真实模型选择质量（C 级未完成）。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 轮次 4 通过
  - [x] 请求包含预期资源，未加载全文不进入上下文
  - [x] 工具消息配对合法，Session 不重建
  - [x] P6 执行不被 P7 擅自取消；旧 Port 不转发到新绑定
  - [x] 最终 Diff 已审查
- **Commit**: `24e74f4` — `test(extensions): verify p7 end-to-end flow`

### P7-T8 — ADR, Operation Manual, and Final Acceptance

- **Status**: Completed
- **Scope**: 仅文档与公开子路径清单；不新增运行时代码。
- **Changes**:
  - `docs/adr/0009-external-cognitive-resources-p7.md`：Proposed →
    Accepted，记录分批提交、最终测试/覆盖率证据与未完成的 C 级能力。
  - `docs/extensions/provider-operation-manual.md`：补齐 19 个错误码中
    缺失的 input/binding/adapter/activation/budget 语义；Provider
    read/hash/版本、生命周期与组合层接线保持实现一致。
  - `AGENTS.md` §8：公开子路径清单加入 `@ludens/core/extensions`。
  - 本任务文档：批次状态、逐批 Review 记录、最终验收与遗留项。
- **Tests**（工作目录 `packages/core`）:
  - 全仓 1018 pass / 0 fail；`npx tsc --noEmit` pass。
  - Extensions 测试 137 pass；核心新模块覆盖率：
    `validation.ts` 100 line / 99.76 branch / 100 funcs；
    `resources.ts` 99.44 / 99.15 / 98.85；
    `adapter-registry.ts` 100 / 98.96 / 100；
    `capabilities.ts` 100 / 100 / 100；
    `context-router.ts` 100 / 97.67 / 100；
    `resource-tools.ts` 100 / 98.98 / 100。
  - aggregate 未覆盖分支：`validation.ts` 可选 provider version、
    `context-router.ts` 可选 request.limit、`resource-tools.ts` 与
    `resources.ts` 的消息截断路径；均为正常/边界输入，逐批记录于
    T1–T4。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards NOT PASS（T3 Review 仍为 pending 却已 PASS；
    T8 提前标 Completed；T1–T3 Commit 缺哈希）；Spec NOT PASS
    （同一完成/证据矛盾）。非阻塞精确性：ADR capability cursor 绑定
    source、guard 缺少首次提交豁免、manual budget 语义与 descriptor
    字段、T2 轮次表述。
  - 修复：重写 T3 Review 记录（轮次 1–3、6 项修复、PASS）；T8 恢复
    In Progress；补齐 T1–T3 提交哈希；ADR 区分 query/capability cursor
    并记录 guard 引导豁免；manual 修正 query_budget_exceeded 与
    unavailableReason；T2 轮次改为 Standards 5 / Spec 4。
  - 轮次 2：Standards PASS；Spec PASS。评审通过后仅将 T8 状态与 ADR
    status 原子切换为 Completed/Accepted，并按 T0 先例作为元数据变更
    记录，不再开启返修轮次。
  - 轮次 3（提交后复查）：Spec NOT PASS（ADR cursor 写成签名、
    未覆盖分支笼统记录、T7 blocked 归属错误）；Standards NOT PASS
    （新测试误归旧提交、T7 测试数/全仓数不一致、缺本轮 Review 记录）。
  - 修复：ADR 改为 SHA-256 摘要绑定并逐项列出四个未覆盖分支；
    T1/T2/T3/T4 分别记录；T7 新增 deferred 测试并补充 released/calls
    断言；测试归属改为 T8 后续补丁；同步当时的 1016/135。
  - 轮次 4（记录确认）：Standards PASS；Spec PASS。
  - Review rounds: 4
  - Findings fixed: 14（轮次 1–2：8；轮次 3：6；轮次 4：0）
  - Remaining findings: none
  - 架构/安全审查: 文档陈述与实现/接受边界一致；未声称 C 级已完成。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装；真实后端未接入。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 通过
  - [x] ADR、操作手册与最终证据如实记录
  - [x] 公开子路径清单包含 extensions
  - [x] 不声称未实现的 C 级能力
  - [x] 最终 Diff 已审查

### P7-T9 — Closing Semantics and Binding Hardening

- **Status**: Completed
- **Scope**: 仅收尾语义与证据；不重写 Context Router、不新增权限系统、
  不扩核心架构。
- **Changes**:
  - `resource-tools.ts`：省略 `mode` 时，带 version/contentHash 的引用
    默认 `exact`，无锚点默认 `latest`；显式 mode 优先。避免查询到 v1
    后因省略 mode 静默读取 v2。
  - 三个只读工具在 Handler 入口校验 `ToolCallContext.sessionId` 与
    `ResourceService.access.sessionId` 一致；跨 Session 调用返回
    `resource_access_denied`，模型参数仍不暴露 sessionId。
  - T7 增加 build-scoped guard 测试：守卫覆盖整个构建窗口时，两次顺序
    Port 查询之间结构变更被拒绝，旧 handle 保持同一 generation；解除
    守卫后才提交新一代。
  - T3 文档注明：单次 Port 调用固定视图不等于整次 Build/Run 固定；
    ADR/操作手册记录生产守卫必须覆盖整个窗口。
  - P3 诊断测试改为 required 来源 + `complete` + `truncated` +
    `nextCursor`，确认正常分页/截断不触发 required 失败。
- **Tests**（工作目录 `packages/core`）:
  - `resource-tools.test.ts` 13 pass；`end-to-end.test.ts` 3 pass；
    `diagnostics.test.ts` 12 pass；全仓 1018 pass / 0 fail；
    `tsc --noEmit` pass。
- **Review**:
  - Mandatory skill: `mattpocock/skills / code-review`（Standards + Spec）
  - 轮次 1：Standards PASS；Spec PASS。Spec 非阻塞指出
    `capability__list` 缺少显式跨 Session 用例；已补该用例并通过覆盖率
    检查（`resource-tools.ts` 100 line / 98.98 branch / 100 funcs）。
  - Review rounds: 1
  - Findings fixed: 0（无阻塞项；补 1 个非阻塞测试覆盖）
  - Remaining findings: none。非阻塞记录：模型可见 cursor 独立预算/
    短句柄仍属 C 级真实接入前工作。
  - 架构/安全审查: 只收紧读取默认与调用身份核验；未新增策略、权限或
    自动行为；P3 Router 未重写；生产守卫接线仍属 C 级。
  - 不可用 Skill/未覆盖限制: `differential-review` 未安装；真实后端与
    生产共享接纳窗口未接入。
  - Final result: PASS
- **Acceptance**:
  - [x] Review 通过
  - [x] 带版本/哈希引用省略 mode 时读取精确版本
  - [x] 跨 Session 工具调用被拒绝且未触达 Provider
  - [x] Build 窗口守卫证据与文档一致
  - [x] 最终 Diff 已审查
- **Commit**: 本批提交 — `fix(extensions): align read defaults and tool binding`

### 最终记录

P7 的 A（核心接缝）与 B（受控参考接入）完成；C（真实后端接入）未完成。

| 批次 | 提交 | 结果 |
|---|---|---|
| P7-T0 | `ac10a9d` | 契约映射与任务计划 |
| P7-T1 | `8c06c24` | Provider/访问/结果契约 |
| P7-T2 | `04bc24d` | Resource Service |
| P7-T3 | `389b15a` | P3 ContextPorts 与诊断 |
| P7-T4 | `583a5ce` | P2 查询工具与能力目录 |
| P7-T5 | `845bb2d` | Adapter 注册与生命周期 |
| P7-T6 | `11da6c1` | 参考 Provider |
| P7-T7 | `24e74f4` | 端到端与故障验证 |
| P7-T8 | `dab055b` | ADR、操作手册、最终验收 |
| 后续补丁 | `f721825` | T7 deferred 验证与文档精确性 |
| P7-T9 | 本批提交 | 读取默认、Session 绑定、Build 守卫证据 |

最终验证（工作目录 `packages/core`）：全仓 1018 pass / 0 fail；
`npx tsc --noEmit` pass；Extensions 测试 137 pass；六项核心新模块覆盖率
见 T8。

未完成的 C 级能力：真实 Wiki/Memory/游戏 Adapter、生产生命周期守卫与
共享接纳窗口接线、真实模型的选择质量、长期记忆写入、Skill 学习/发布、
分布式注册与多 Adapter 并发控制。

已知非阻塞项：极端配置下的 emitted-cursor 防御分支；P2 参数校验经
Dispatcher 公共接缝验证；`getActive` 在仅 general provider 时的
`adapterId` 语义已注明；T6/T7 的 fixture 文本与 helper 相似性；真实
后端尚未接入。

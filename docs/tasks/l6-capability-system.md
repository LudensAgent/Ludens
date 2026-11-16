# L6 Capability System --- Task Ledger

| 项目 | 内容 |
|---|---|
| 阶段 | L6 --- Capability System |
| 当前批次 | L6.0-F Final Review and Delivery |
| 分支 | `dev/cability-system` |
| 基线提交 | `79d325561ebb5e242576814aa4aecced5d262b3e` |
| 最后更新 | 2026-11-17 03:42，Asia/Shanghai |
| 证据等级 | E0（配置、安装、静态检查、解析与类型检查）；C 另含既有行为的 E1 回归证据；D 另含 V01--V14 定向业务行为的 E1 证据；E 另含真实公共入口消费者调用的 E2 证据 |
| 唯一进度入口 | 本文件 |

本文件是 L6 的唯一进度、问题与证据入口。其他文档不得维护另一套完成
状态；`ops/` 下的实施指引只作为本地执行参考。

证据等级沿用 L6 指南：E0 为静态阅读、类型和配置核对；E1 为定向模块
测试；E2 为真实调用链或受控执行接线；E3 为独立进程持久化恢复；E4 为
真实 Adapter 与游戏环境；E5 为真实模型自主行为。阶段 A 只能产生 E0，
不得把文档阅读或静态搜索描述为运行行为已经通过。命名说明：
`docs/tasks/mind-runtime-final.md` 使用另一套 E4/E5 命名（E4 真实模型
行为、E5 真实领域集成）；引用历史 Final 证据时按原文分级，不与本台账
互换。

## Scope and Boundaries

L6 管理 Skill 定义、分类、身份、版本、内容身份、依赖、候选、发布、
生命周期、静态验证和固定执行描述；它在不启动 MindRuntime、不连接游戏
SDK 的前提下也能完成轻量领域工作。

L6 不管理：L4 执行运行态、取消、预算计数和结果汇总；P6 对外交接
Journal 与对账；Adapter 游戏实现、观察和原始事件源；L7 Session、Run、
Transcript、工具披露和唤醒。以上职责分别留在现有归属层。

边界原则：

- L6 位于独立 `@ludens/capabilities` 包，首期同仓 npm workspace，源码
  消费，独立发布后置。
- Core 显式依赖 capabilities；capabilities 不依赖 Core、Session、Run、
  AgentLoop、模型客户端、L4 实例或游戏 SDK。
- P7 `CapabilityProvider` 包装、L7 管理工具、P6 执行桥归 Core 接线侧。
- 首期不拆分第二个 `contracts`、`protocol`、`adapter-api` 或 `provider`
  包。
- L4 是唯一通用 Skill 执行器；Adapter 提供基础实现、原子操作、观察和
  持续环境事件。

## Overall Progress

L6.0 子批次定义：A1 基线复现；A2 接口差异核对；A3 ADR 决策登记；A4
唯一任务台账；A5 文档与证据一致性复核；A6 Review 与提交门禁。本台账
是唯一进度入口，因此在 A1/A2 后先行建立（A4），A3 完成后由 A5
复核并定稿；A4 的“建立”不等于 A3/A5 已完成。

| 批次 | 状态 | 当前证据 |
|---|---|---|
| L6.0 Contract and Baseline | Complete | A1/A2 完成；A3 ADR（Proposed）Review PASS；A4 台账定稿；A5 一致性复核完成；A6 两轴 Review PASS；B workspace/包入口完成；C 根锁迁移完成；D 最小合同完成（`5a92b1f`、`ea02fbf`、`5a646b3`）；E 消费者验证完成（`1ceceb8`）；F 最终 Review 与关闭完成（提交记录以 git log 为准） |
| L6.1 Registry, Identity and Lineage | Not Started | --- |
| L6.2 Discovery and Version Filtering | Not Started | --- |
| L6.3 Composition and Resolution | Not Started | --- |
| L6.4 Execution and Bidirectional Feedback | Not Started | --- |
| L6.5 Derivation and Evolution | Not Started | --- |
| L6.6 Integration Acceptance and Delivery | Not Started | --- |

L6.0 子批次：

| 子批次 | 状态 | 完成证据 |
|---|---|---|
| A Baseline and ADR | Complete | A1/A2 记录见本文件；A3 ADR 已创建（Proposed）且 Review PASS；A4 台账已建立并定稿；A5 一致性复核完成；A6 两轴 Review PASS，本批文档已提交（SHA 见 git log） |
| B Workspace and Package Entry | Complete | 结构与验证完成；R1 修复后 R2 两轴 PASS；详见下文 B 小节 |
| C Root Lock Migration | Complete | C2--C5 完成，C6 文档与 Review 完成；C1（可选预演）跳过；代码 `06989df`、`f4ecb3d` |
| D Minimal Contracts | Complete | 合同、纯函数、V01--V14 行为测试、覆盖率与两轴 Review 完成；代码 `5a92b1f`、复核补充 `5a646b3`；详见下文 D 小节 |
| E Consumers and Regression | Complete | E1 外部隔离消费者、E2 同仓消费者、E3 回归与 Review 完成；代码 `1ceceb8`；见下文 E 小节 |
| F Review and Delivery | Complete | F0 审计、F1 ADR 校准、F2 README/台账、F3 最终验证与 F4 R1/R2 Review 完成；最终提交记录以 git log 为准 |

## L6.0 Contract and Baseline

### A1 --- Baseline Reproduction

执行时间：2026-11-17 00:56--00:59，Asia/Shanghai。工作目录
`E:\LudensAgent\Ludens`。以下为本次实际命令输出。

| 检查 | 实际结果 | Exit | 状态 |
|---|---|---|---|
| `git status --short` | 无输出 | 0 | 已执行 |
| `git branch --show-current` | `dev/cability-system` | 0 | 已执行 |
| `git rev-parse HEAD` | `79d325561ebb5e242576814aa4aecced5d262b3e` | 0 | 已执行 |
| `git diff --stat` | 无输出 | 0 | 已执行 |
| `git log -1 --oneline` | `79d3255 added: ignore skills-lock.json` | 0 | 已执行 |
| `node --version` | `v24.14.1` | 0 | 已执行 |
| `npm --version` | `10.9.0` | 0 | 已执行 |
| `ls packages` | 只有 `core/` | 0 | 已执行 |
| `ls package.json` | 根目录不存在（文件缺失） | 2 | 已执行 |
| 根 `package-lock.json` | 不存在（文件缺失） | 2 | 已执行 |
| `ls docs/adr` | 最大编号 `0018`，`0019` 空闲 | 0 | 已执行 |
| `ls docs/tasks` | 本次创建前无 `l6-capability-system.md` | 0 | 已执行 |
| `git log -1 --oneline dev/mind-runtime` | `79d3255 added: ignore skills-lock.json` | 0 | 已执行 |
| `git diff --stat aaf9fa5..79d3255` | 仅 `.gitignore`，2 行增加、1 行删除 | 0 | 已执行 |
| `git remote -v` | `origin` 已配置 | 0 | 已执行 |
| 远端可达与同步 | 未 fetch、未核验 | --- | Not Run |
| `git check-ignore ops/` | 命中 `.gitignore` 的 `ops/` | 0 | 已执行 |

Exit code 2 的 `ls` 结果表示目标文件不存在，是预期基线，不是安装或
构建失败。结论：

- 本次核对的工作区干净；未提交改动不存在，不存在需要保护的他人工作。
  该结论只适用于本次核对时点，不推断其他时间仍相同。
- 本阶段分支实际为 `dev/cability-system`，不是专项手册记录的
  `dev/mind-runtime`；不切换分支（问题登记见 L6A-001）。
- 根 workspace、根 lock、`packages/capabilities`、ADR 0019 和 L6 台账
  在本次开始时均不存在。
- 本阶段证据为 E0，不声称安装、运行、测试或集成通过。

### A2 --- Interface Audit

只核对影响 L6.0-B--F 的真实接缝。每项均给出当前文件、真实符号、调用
方向、对 L6 的影响、当前缺口和后续归属。分类使用 Fact（当前代码直接
证明）、Decision（已确定或 ADR 固定）、Limitation（当前明确不支持）、
Deferred（后续批次实现）。

#### A2.1 Core manifest 与 exports

- **Fact**：`packages/core/package.json:2-49` 声明包名
  `@ludens/core`、版本 `0.1.0`、`type: "module"`，exports 包含根入口
  和 16 个子路径：`protocol`、`providers`、`session`、`tools`、
  `tool-packages`、`context`、`context-state`、`agent`、`reasoning`、
  `events`、`execution`、`extensions`、`hooks`、`metrics`、`subagents`、
  `runtime`，每个子路径同时提供通配符。脚本为 `typecheck` 与 `test`。
  devDependencies 为 `@types/node ^24.19.2`、`typescript ~5.9.2`。
- **依赖类型/上下文**：manifest/exports 是包解析元数据，不定义运行时
  类型，也不依赖 L6 或其他游戏类型。
- **方向**：Core 是现有 L7 组合与公共入口提供方；新 capabilities 包的
  公共入口由 L6 自己定义。
- **对 L6 的影响**：B 阶段需要根 workspace 和两个包的显式依赖；
  capabilities 首期只开放根入口与 `./contracts`；Core 增加
  `@ludens/capabilities` 显式依赖并保留现有 exports。
- **缺口**：根 `package.json`、workspace 与本地包链接不存在。
- **归属**：L6.0-B。
- **分类**：Fact / Deferred。

#### A2.2 Core TypeScript 检查配置

- **Fact**：`packages/core/tsconfig.json:1-15` 使用 `target ES2022`、
  `lib ES2022`、`module/moduleResolution NodeNext`、`strict`、
  `noEmit`、`allowImportingTsExtensions`、`verbatimModuleSyntax`、
  `skipLibCheck`、`types: ["node"]`，include 为 `src` 与 `test`。
  未启用 `erasableSyntaxOnly`。
- **依赖类型/上下文**：纯构建与检查配置，不引入运行时类型或 L6 依赖。
- **方向**：Core 直接以 `.ts` 源码做类型检查，Node 直接执行源码。
- **对 L6 的影响**：capabilities 采用兼容的 NodeNext 源码检查；是否
  启用 `erasableSyntaxOnly` 由 B 阶段决定，不在 A 阶段修改 Core。
- **缺口**：新包配置尚不存在。
- **归属**：L6.0-B。
- **分类**：Fact / Deferred。

#### A2.3 Core lock 工具链

- **Fact**：`packages/core/package-lock.json` 的 `lockfileVersion` 为
  `3`；实际解析 `typescript 5.9.3`、`@types/node 24.19.2`、
  `undici-types 7.24.6`。
- **依赖类型/上下文**：lock 保存安装解析与完整性元数据，不参与运行时
  类型或业务合同。
- **方向**：Core 子包 lock 是当前唯一安装权威入口。
- **对 L6 的影响**：C 阶段根 lock 迁移必须保持这三个解析值，除非
  开发基线有明确、有意的升级。
- **缺口**：根 lock 与 workspace 链接不存在。
- **归属**：L6.0-C。
- **分类**：Fact / Deferred。

#### A2.4 Runtime 公共入口

- **Fact**：`packages/core/src/runtime/index.ts:1-5` 重导出 runtime
  errors/types，并导出 `createMindRuntimeInst`；
  `packages/core/src/runtime/runtime.ts:2383` 为真实函数实现。
- **依赖类型/上下文**：入口参数为 `MindRuntimeInstOptions`
  （`runtime/types.ts:345` 起），其中 borrowed/owned 资源关系由
  `runtime/types.ts:326-344` 的说明固定；公共入口不传入或返回 L6
  业务类型。
- **方向**：组合层创建、注入、路由和关闭 owned 资源；不把 L6 业务
  放进 Runtime。
- **对 L6 的影响**：E 阶段同仓消费者可加载该真实入口，不需要先创建
  新的 L6 接线入口。
- **缺口**：尚无 Provider/P6 桥的真实 L6 调用链。
- **归属**：L6.0-E 消费者；L6.2/L6.4 真实接线。
- **分类**：Fact / Deferred。

#### A2.5 P7 CapabilityDescriptor 与校验

- **Fact**：`packages/core/src/extensions/types.ts:244-271` 的
  `CapabilityDescriptor` 含 `id`、`ownerId`、`providerId?`、`name`、
  `description`、`kind: "skill" | "tool" | "api"`、`availability`、
  `version?`、`tags?`、`documentRef?`、`usage`（`guide` 或 `tool`）和
  `unavailableReason?`。
  `packages/core/src/extensions/validation.ts:992-1121` 要求
  `ownerId` 等于 provider id、`providerId` 不得冒充其他 provider，并
  按白名单构造规范对象；未列入的实际字段不会进入结果。
  `packages/core/src/extensions/capabilities.ts:15-39` 仅根据
  `usage.tool.executionToolName` 是否已注册、可用和获得授权提示来调整
  `availability`，不授予权限。
  `packages/core/src/extensions/types.ts:202-218` 的
  `CapabilityProvider` 继承 `ResourceProviderIdentity<"capability">`，
  提供 `search`、可选 `read` 和可选 `list`；调用参数为
  `ResourceSearchRequest`/`ResourceReadRequest` 与 `ResourceCallContext`
  （可信 `ResourceAccessContext`、generation、requestId、signal、
  limits），返回 `ResourceQueryResult`/`ResourceReadResult`/
  `CapabilityPage`。
- **依赖类型/上下文**：Provider 身份、`ResourceAccessContext` 与
  `ResourceBinding` 来自 Core 组合层，不能由模型参数构造；L6 领域合同
  不导入这些类型。
- **方向**：P7 负责资源发现、读取和投影；Provider 身份由 Core 上下文
  提供；descriptor 是资源投影，不是 Skill 定义。
- **对 L6 的影响**：`base/derived` 不得写入 `kind`；额外身份或分类
  信息必须通过合法投影、文档引用或详情读取表达。Provider 包装留在
  Core 接线侧，由 Core 把 L6 数据投影为上述结果。
- **缺口**：P7 当前没有 base/derived 的合法投影字段；L6 Provider
  包装尚未实现。
- **归属**：ADR 固定；L6.2 实现投影与详情读取。
- **分类**：Fact / Limitation / Deferred。

#### A2.6 F4 ToolPackage、RegisteredTool 与入口边界

- **Fact**：`packages/core/src/tools/types.ts:83-121` 的
  `RegisteredTool` 由 name、description、JSON Schema parameters、
  category、executionMode、sideEffect、availability、version、
  permissions、timeoutMs、metadata、externalExecutionOwner、
  validateArguments 和 handler 组成。`packages/core/src/tool-packages/
  types.ts:26-62` 的 `ToolPackageManifestInput`/`ToolPackageManifest`
  只含 id/version/title/
  description/tags/`toolNames`/quickGuide/guideOnly/documents；
  `toolNames` 是“已注册工具名”，不接受 handler、文件路径、URL、owner
  或权限集合；空 `toolNames` 必须显式 `guideOnly: true`。
  `packages/core/src/tool-packages/manifest.ts` 校验工具名、内容与
  token 上限并计算稳定内容哈希。`docs/adr/0013-system-tool-package-
  disclosure.md` 进一步固定：ToolPackage 不是游戏 Skill、不是 Tool
  实现、不是权限授予，progressive 披露快照只限制模型可见投影。
- **依赖类型/上下文**：`ToolPackage` 是可信组合输入；
  `ToolExposureSnapshot` 是 Run-scoped 披露视图，由
  `tool-packages/exposure.ts` 构造；两者都不依赖 L6 类型或生命周期。
- **方向**：F4 处理“如何披露已注册工具”，L6 处理游戏 Skill 定义与
  执行描述；Dispatcher 的入口授权单独见 A2.10。
- **对 L6 的影响**：不得复用 ToolPackage 实体作为 L6 Skill 定义，也
  不得把披露状态、Run-scoped 激活或 `RegisteredTool` 直接当作 Skill
  生命周期。两类 Skill 的调用必须映射到真实注册工具入口。
- **缺口**：无；这是需要保持的现有边界。
- **归属**：ADR；L6.2/L6.4。
- **分类**：Fact / Decision。

#### A2.7 P6 长工具 handler 与执行身份

- **Fact**：`packages/core/src/execution/tool-handler.ts:23-39`
  的 `LongRunningToolHandlerOptions.toolName` 同时作为注册工具名与
  执行 capability；`tool-handler.ts:146-157` 以
  `capability: options.toolName` 启动执行；结果只报告观察事实，不
  轮询、等待、取消或选择替代方法。
- **依赖类型/上下文**：handler 接收模型 arguments 与 `ToolCallContext`，
  调用 `ExecutionRuntime.start`（`ExecutionStartRequest`/
  `ExecutionAccessContext`），返回 `ToolHandlerResult`；不导入 L6
  领域类型。
- **方向**：P6 桥保持一个稳定工具入口；具体 Skill 身份进入载荷；
  运行态归 ExecutionRuntime。
- **对 L6 的影响**：不得把每个 Skill ID 变成新的 capability 或工具
  名；`SkillRef` 等精确身份放在请求参数/载荷中，由可信 Core 接线
  核对。
- **缺口**：尚无稳定桥工具与 SkillRef 载荷合同。
- **归属**：ADR；L6.4。
- **分类**：Fact / Limitation / Deferred。

#### A2.8 P6 ExecutionRuntime、Journal 与执行控制记录

- **Fact**：`packages/core/src/execution/runtime.ts:795-838` 的
  `start` 先校验请求与访问上下文，派生 idempotencyKey 和
  requestFingerprint（含 capability、arguments、resourceKeys、
  validity），再按 binding/session/key 查询 Journal：同键同指纹返回
  既有执行，同键不同指纹报 `duplicate_execution`，不会重复启动。
  `runtime.ts:1257-1358` 的 `getStatus` 校验访问与 binding；对执行记录
  已关闭、`phase === "prepared"` 或 runtime 已 shutdown 的情况返回最后
  已知状态；查询 Port 失败时标记 unknown，且不用失败查询降级已确认
  终态。
  `runtime.ts:1888-2131` 的 `recover` 分页列出 pending 记录，对
  prepared 记录报告 `prepared_not_dispatched` 并要求新授权，对未终态
  记录查询原 Port，未知时保留未知，不重新 start。
  `packages/core/src/execution/types.ts:263-285` 的 `ExecutionPort`
  只暴露 `binding`、`start`、`getStatus`、`cancel`、`subscribe`；
  `start` 返回 accepted/rejected，`getStatus` 返回 known/unknown，
  `cancel` 返回 requested/terminal/unsupported，`subscribe` 接收
  `ExternalExecutionEvent`。`cancel` 的 `requested` 不等于实际
  cancelled；P6 runtime 负责通过这些回复对账并更新 Journal。
  `packages/core/src/execution/types.ts:413-435` 的
  `ExecutionControlRecord` 保存执行身份、origin、binding、
  capability、idempotencyKey、requestFingerprint、resourceKeys、
  validity、phase、knowledge、refSync、cancelIntent 和通知投递记录。
  `packages/core/src/execution/journal.ts:46-69` 的
  `ExecutionJournal` 只提供 reserve/get/findByKey/compareAndSet/
  listPending。Journal 不是完整 IR 或输入仓库。
- **依赖类型/上下文**：runtime 依赖 `ExecutionPort`、`ExecutionJournal`、
  `ExecutionOriginValidator`、`ExecutionVersionGuard` 和
  `ExecutionAccessContext`；控制记录不保存 arguments，只保存载荷指纹。
- **方向**：P6 负责对外交接身份、Journal 与对账；L4 负责真实执行。
- **对 L6 的影响**：L4 接纳记录或明确存储必须保存真实执行所需材料；
  不能假设 P6 Journal 持有完整 Skill 定义、IR 或全部输入，也不能从
  requestFingerprint 反推解析材料。恢复必须查询原 executionId。
  L6.4 只能通过 P6/ExecutionPort 交接，不能另建执行状态机；L4 实现
  Port 时必须报告真实回复，不把 requested 当 cancelled，也不伪造
  completed。
- **缺口**：L4 接纳记录尚不存在。
- **归属**：ADR；L6.4。
- **分类**：Fact / Limitation / Deferred。

#### A2.9 P1 恢复与 capability 绑定

- **Fact**：`packages/core/src/session/session-manager.ts:428` 在
  P1 恢复时从运行中的工具结果取 `capability = owner.name`；
  `packages/core/src/agent/agent-loop.ts:532-546` 对非 P6 所有权工具
  使用 `capability: call.name` 记录 ExecutionRef。
- **依赖类型/上下文**：P1 Session 存储的 `ExecutionRef`
  （`session/types.ts:268-280`）含 `externalExecutionId`、
  session/run/turn/toolCall 关联、`capability`、status 和时间戳，不
  包含独立的 origin 对象；是否由 P6 写 Ref 由
  `RegisteredTool.externalExecutionOwner` 决定；桥接层只能传递稳定
  注册工具名。
- **方向**：冷恢复通过原工具名重建 capability；P6 所有权工具由
  ExecutionRuntime 写入。
- **对 L6 的影响**：稳定桥工具名必须保持不变；Skill 身份不能依赖
  改工具名，否则恢复关联会断裂。
- **缺口**：无现有 L6 桥身份。
- **归属**：ADR；L6.4。
- **分类**：Fact / Limitation。

#### A2.10 工具入口授权

- **Fact**：`packages/core/src/tools/dispatcher.ts:32-54` 的
  `ToolAccessPolicy.check` 只接收 `{ tool, context }`；
  `dispatcher.ts:252-311` 在无策略时对带副作用或声明权限的工具
  fail closed，策略异常或非法决策同样拒绝，策略不能修改工具、参数、
  目标或选择替代。`packages/core/src/execution/types.ts:72-78` 的
  `ExecutionAccessContext.actor` 明确是审计标签，不是权限令牌；
  `authorizationRef` 不构成 L4 grant。
- **依赖类型/上下文**：`ToolAccessPolicy` 只接收 `RegisteredTool` 与
  `ToolCallContext`；具体模型 arguments 在策略之后才由 Dispatcher
  校验/传给 Handler。`ExecutionAccessContext` 是 P6 审计上下文，不是
  授权服务。
- **方向**：入口策略决定是否允许调用已注册入口，不等于具体 Skill
  需求或动态执行约束。
- **对 L6 的影响**：L6 仍需针对具体 Skill、依赖闭包、目标范围和
  预算需求做可信检查；L4/Adapter 仍需对每次实际动作做动态检查。
  不能把入口策略当作完整授权。
- **缺口**：入口策略拿不到具体 arguments；没有 L6 可信调用服务或
  L4 grant。
- **归属**：ADR；L6.3/L6.4。
- **分类**：Fact / Limitation / Deferred。

#### A2.11 报告与 Notice 到 Observation

- **Fact**：`packages/core/src/execution/types.ts:354-365` 的
  `ExecutionNotice` 携带 `executionId`、origin、类型、summary 和
  `resultRefs`。`packages/core/src/events/observation.ts:55-90`
  把一条参与唤醒决策的事件构造成一条 synthetic runtime notice，
  `observation.ts:98-140` 只读取 `decision.eventIds` 对应的
  `MindEvent` 并逐个生成消息，正文使用 `summary`；`resultRefs` 不在
  默认模型中展开。
- **方向**：P6 Notice 与 P5 Observation 负责提醒和观察合成；不自动
  保证模型看到完整结果引用。
- **对 L6 的影响**：L6.4 必须同时提供真实 executionId、可读摘要和
  授权/结果证据读取，不能假设 Notice 就是完整报告。
- **缺口**：没有 L6 执行结果读取入口。
- **归属**：ADR；L6.4。
- **分类**：Fact / Limitation / Deferred。

#### A2.12 事件 source、ingress 与队列

- **Fact**：`packages/core/src/events/types.ts:207-214` 的
  `GameEventSource` 只有 `id` 与 `subscribe`，没有 `sourceEpoch`、
  binding 或持久顺序号；`types.ts:215-217` 的 `GameEventNormalizer`
  只提供 `normalize`。`packages/core/src/events/ingress.ts:44-204`
  的 `generation` 是订阅监听器 generation：stop/reconnect 使其失效，
  用于丢弃陈旧回调，不等于游戏源身份。`packages/core/src/events/
  queue.ts:49` 定义 `DEFAULT_MAX_EVENTS_PER_SESSION = 256`，在
  `queue.ts:238-239` 生效；`queue.ts:95` 提供 stable dedupe，
  `queue.ts:140-171` 执行 coalesce 合并，`queue.ts:248-348` 在
  enqueue 时处理重复、coalesce 与有界丢弃；`PublishResult.dropped`
  与 `coalescedEventIds` 显式报告丢弃和合并。
- **依赖类型/上下文**：`GameEventSource`/`GameEventNormalizer` 由
  P5 事件接入消费，输出 `GameSignal`，经 `EventManager.publishSignal`
  进入 `MindEvent` 与 per-Session 有界队列；L6 不持有这些类型。
- **方向**：事件接入、队列和唤醒决策归 P5/Core 组合；原始事件源由
  Adapter 提供；L6 不做事实中转。
- **对 L6 的影响**：ADR 必须分开监听器 generation 与游戏 sourceEpoch；
  订阅重建不得改变源身份；队列去重/合并/丢弃不能冒充持久事实档案；
  断线、溢出和序列缺口必须显式报告。
- **缺口**：当前类型没有 sourceEpoch/binding；没有持久事实档案。
- **归属**：ADR；L6.4/L6.6。
- **分类**：Fact / Limitation / Deferred。

#### A2.13 Runtime 事件组合

- **Fact**：`packages/core/src/runtime/types.ts:226-243` 的
  `MindRuntimeEventOptions` 只有静态 `sources` 数组与 wakeup 配置；
  `packages/core/src/runtime/runtime.ts:2069-2095` 在组合时把
  `context.eventSources` 和当前 Adapter 的 source/normalizer 转成
  `createEventIngress`。当前没有按 Session 生成可信绑定的工厂。
  每个 Session composition 启动/停止自己的 ingresses
  （`runtime.ts:4178-4205`）；清理路径 dispose 这些 owned ingress
  （`runtime.ts:2164-2166`、`runtime.ts:2273-2276`）；runtime shutdown
  会 stop 它们（`runtime.ts:2337-2343`）。`ingress.stop` 使监听器
  generation 失效；unsubscribe 失败会先记录再在 cleanup 后重抛
  （`events/ingress.ts:157-196`）。event sources 是 borrowed，ingress
  是 runtime owned（`runtime/types.ts:326-344`）。
- **依赖类型/上下文**：`MindRuntimeEventSourceOptions` 提供
  source/normalizer；`EventIngress`、`EventManager` 与
  `SessionComposition` 由 Core 组合持有；L6 不接收这些实例。
- **方向**：Core composition 拥有订阅启动、路由和关闭；Adapter
  原始源不需要 Session/Run。
- **对 L6 的影响**：后续需要在 Core composition 中、启动 L7 消费者
  订阅之前补最小 `sourcesForSession` 类工厂；该字段不是现有 API，
  不得提前写成既有事实。订阅重建不等于重新启动执行，也不改变源身份。
- **缺口**：缺少可信 Session 绑定工厂。
- **归属**：ADR；L6.4。
- **分类**：Fact / Limitation / Deferred。

#### A2.14 Adapter 与 L4 现状

- **Fact**：仓库 `packages/` 只有 `core`；没有 L4 执行器、Adapter
  包或环境事件实现目录。`packages/core/src/extensions/
  adapter-registry.ts:59-66` 的 `GameAdapterManifest` 含
  `adapterId`、`gameId`、可选 `gameVersion?: string`、
  `extensionVersion`、`capabilities`、`eventTypes`。
  `examples/mind-runtime/cognition.ts:135` 提供参考
  `GameAdapterPort`；`examples/research-runtime/` 展示既有 compute
  研究组合。`gameVersion` 目前只是普通字符串，没有 scheme。
- **依赖类型/上下文**：`GameAdapterManifest`/`GameAdapterPort` 由
  Core 扩展注册与组合层消费；`ExecutionPort` 是 P6 的下层执行接口。
  参考示例不是生产 Adapter，也不是 L4。
- **方向**：Adapter 是具体游戏实现与可信环境信息提供方；L4 是未来
  唯一通用 Skill 执行器。
- **对 L6 的影响**：真实游戏版本必须来自可信 Adapter/组合，并带
  scheme；不能由模型参数自报。当前没有 E4 证据。
- **缺口**：L4、真实 Adapter、带 scheme 的游戏版本来源均未实现。
- **归属**：ADR；L6.4，完整验收在 L6.6。
- **分类**：Fact / Limitation / Deferred。

#### A2.15 运行指南与安装命令

- **Fact**：`docs/runtime/mind-runtime.md:7` 记录 Node.js 24、
  验证版本 `v24.14.1`；`472-488` 记录验证证据，`492-510` 记录复现
  命令，其中第 504--507 行使用
  `packages/core/node_modules/.bin/tsc` 与
  `packages/core/node_modules/@types`。
- **依赖类型/上下文**：这些命令依赖 Core 子包安装目录和
  `--typeRoots`；它们不是根 workspace 的解析结果。
- **方向**：当前文档依赖 Core 私有 `node_modules` 位置。
- **对 L6 的影响**：C 阶段根 lock 迁移后必须定向更新这些命令，避免
  文档命令失效。
- **缺口**：工作区安装迁移尚未发生。
- **归属**：L6.0-C。
- **分类**：Fact / Limitation / Deferred。

#### A2.16 其他基线与文档事实

- **Fact**：分支名称差异见 L6A-001；专项手册与总指南使用基线
  `79d3255`，历史基线 `aaf9fa5` 与当前 HEAD 仅差 `.gitignore`。
- **Fact**：`ops/` 被 `.gitignore` 忽略，`skills-lock.json` 也被
  忽略；本地实施指引和 Skill 安装记录不进入正式提交。
- **Fact**：`docs/adr` 最大编号为 `0018`，本阶段使用 `0019`；
  创建前 `docs/tasks/l6-capability-system.md` 不存在。
- **对 L6 的影响**：ADR 与台账是正式交付；`ops/` 只作为本地执行
  记录。分支名与远端状态按实际记录，不擅自切换或声称同步。
- **归属**：A1/A3/A4。
- **分类**：Fact。

### A5 --- Consistency Check

| 检查 | 结果 | 证据 |
|---|---|---|
| ADR 路径、编号、状态与台账一致 | 通过 | `docs/adr/0019-capabilities-package-and-execution-boundaries.md`，`Proposed`；本文件 A3 记录一致 |
| 基线 SHA 与当前 checkout 一致 | 通过 | ADR 与本文件均为 `79d3255...`；A1 已复现 |
| A1--A6 状态与实际执行一致 | 通过 | A1/A2 完成；A3 Review PASS；A4 台账定稿；A5 本表；A6 两轴 Review PASS，本批文档已提交（SHA 见 git log） |
| 专项手册 D01--D14 追踪完整 | 通过 | ADR 表含 D01--D14，14 行 |
| 总指南 D01--D20 追踪完整 | 通过 | ADR 表含 D01--D20，20 行 |
| 当前 API 与设计建议区分 | 通过 | `SkillKind`、`SkillRef`、`matchGameVersion`、`Registry`、`Resolver`、`sourcesForSession` 均标为计划/待实现；仓库仍无对应包 |
| 未执行检查保持 Not Run | 通过 | 安装、测试、消费者、真实 Adapter/L4、远端核验均未运行 |
| `ops/` 未被当作正式交付 | 通过 | `.gitignore` 命中；ADR 明确其为本地参考 |
| L6.0-B 交接输入完整 | 通过 | 见 Next Batch 的 10 项输入、文件范围、顺序、风险与退出条件 |

### B --- Workspace and Package Entry

执行时间：2026-11-17 02:00--02:09，Asia/Shanghai。工作目录
`E:\LudensAgent\Ludens`。

B0 基线复核：`git status --short` 无输出；分支
`dev/cability-system`；HEAD `326835e78dd412e6fba8aaea71387e49e4d40c4b`；
`git diff --stat` 无输出；Node `v24.14.1`；npm `10.9.0`；
`packages/` 只有 `core/`；根 `package.json` 与根
`package-lock.json` 均不存在；`packages/core/node_modules/.bin/tsc`
存在。功能代码基线仍为 `79d3255`，`326835e` 只增加 A 阶段文档。

本批修改文件：

| 文件 | 操作 |
|---|---|
| `package.json` | 新建私有 ESM workspace 根清单 |
| `packages/capabilities/package.json` | 新建 `@ludens/capabilities` 0.1.0，两个 exports，精确 devDependencies |
| `packages/capabilities/tsconfig.json` | 新建独立 NodeNext 配置，启用 `erasableSyntaxOnly` |
| `packages/capabilities/src/index.ts` | 新建根入口，通过 self-reference 重导出 contracts |
| `packages/capabilities/src/contracts/index.ts` | 新建可解析模块入口，仅说明与 `export {}` |
| `packages/capabilities/README.md` | 新建源码消费方式与边界说明 |
| `packages/core/package.json` | 只新增 `dependencies["@ludens/capabilities"] = "0.1.0"` |
| `docs/tasks/l6-capability-system.md` | 更新 B 状态、证据与交接 |

命名说明：根 workspace 包名按用户 2026-11-17 的明确要求使用
`ludens-agent`（指引示例为 `ludens-workspace`）。ADR 0019 固定的
`@ludens/core` 与 `@ludens/capabilities` 包名保持不变。

执行命令与结果（工作目录均为仓库根，除临时副本外）：

| 命令/检查 | Exit | 结果 |
|---|---|---|
| 根 manifest Node 断言（`name=ludens-agent`、`private`、`type=module`、workspaces 恰为两项） | 0 | `root manifest OK` |
| capabilities manifest Node 断言（名称、版本、private、ESM、exports 恰为 `.`/`./contracts`、无 `dependencies`） | 0 | `capabilities manifest OK` |
| Core manifest Node 断言（身份、capabilities 依赖、既有 exports） | 0 | `core manifest OK` |
| `node packages/capabilities/src/index.ts` | 0 | 无输出、无副作用 |
| `packages/capabilities/.resolve-probe.mjs` + `import.meta.resolve` | 0 | 见下；探针执行后删除，未提交 |
| `./packages/core/node_modules/.bin/tsc -p packages/capabilities --typeRoots ./packages/core/node_modules/@types` | 0 | TypeScript 5.9.3，无诊断 |
| `node --test "test/**/*.test.ts"`（`packages/capabilities`） | 0 | 0 tests；B 无行为测试（B-D11），不声明覆盖率 |
| 根 `npm run typecheck` / `npm test` | --- | Not Run：根安装由 C 建立，B 不运行根脚本 |
| 依赖边界扫描（`@ludens/core`/`require`/跨包相对路径） | --- | 无输出 |
| 导入副作用扫描（fs/net/http/child_process、`process.env`、timer、`Date.now`） | --- | 无输出 |
| `git status --short` / 生成物检查 | 0 | 仅本批文件；无根 lock、无根/包内 `node_modules` |

self-reference 与 exports 解析路径：

```text
root:      file:///E:/LudensAgent/Ludens/packages/capabilities/src/index.ts
contracts: file:///E:/LudensAgent/Ludens/packages/capabilities/src/contracts/index.ts
```

类型检查编译器路径：`packages/core/node_modules/.bin/tsc`，实际版本
`5.9.3`；这是 B 的临时本地命令，长期命令由 C 在根安装后替换。

跨包 workspace link（V-B12）：已执行，且因根包改名重跑一次。临时副本
路径 `E:/LudensAgent/_l6b_verify2_16882`，registry
`http://mirrors.cloud.tencent.com/npm/`，`npm install
--ignore-scripts --no-audit --no-fund` exit 0。`npm ls --workspaces
--depth=0` 显示两个 workspace 链接；`npm explain` 显示
`@ludens/capabilities@0.1.0` 由 Core 解析到 workspace 的
`packages/capabilities`；`import.meta.resolve` 指向副本内
`packages/capabilities/src/contracts/index.ts`；根入口加载 exit 0。
副本已删除，未复制任何 lock 回仓库。

真实 checkout 生成物：无根 `package-lock.json`、无根 `node_modules`、
无 `packages/capabilities/node_modules`。

V-B14（最终 diff 与暂存范围）：提交前已核对，代码暂存范围仅为本批
7 个代码/配置文件，台账不在代码提交中。

代码提交：`836777b feat(capabilities): establish workspace and package
entry`；台账随本批 docs 提交。

本次证明：workspace 根清单、capabilities manifest/tsconfig、两个
exports、根入口 self-reference、类型检查、依赖边界与本地 workspace
link 均按本批可执行检查成立。

仍未证明：Skill 合同与 `matchGameVersion`（D）；根 lock 权威与干净
`npm ci`（C）；独立/同仓消费者调用（E）；任何运行时业务行为
（L6.1--L6.6）；真实 Adapter/L4（后续）。

Review 技能、轮次与结论：R1 执行 `code-review`（Standards + Spec）
与 `codebase-design`；有效发现修复后，R2 `code-review` 两轴明确 PASS。
记录见下方 B Review Record。

下一批入口：L6.0-C。

### B Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；本批 diff | Changes requested（1 项硬性 + 1 项已记录偏离） | 修复台账引用不存在的 B Review Record；`ludens-agent` 命名偏离已在台账记录为用户明确要求 |
| R1 | `code-review` | Spec；B-D01--B-D11、§4--§9 | 无阻塞代码/配置缺陷 | 要求提交前补齐 Review 记录、B 状态与 V-B14；无 C--F 范围蔓延 |
| R1 | `codebase-design` | 包边界、exports、依赖方向 | PASS | `contracts` 与根入口在 B 刻意保持浅实现，由 D 填充；Core→capabilities 单向；无投机服务导出 |
| R2 | `code-review` | Standards + Spec；复核 R1 修复与最终 diff | PASS（两轴均无阻塞发现） | 关闭 R1 发现；确认无新增违规、无范围蔓延、证据真实 |
| R2 | `codebase-design` | 结构未在 R1 后变化 | R1 PASS 继续有效 | 仅 README 说明与台账文字变化，包边界、exports 与依赖方向未变 |
| R3 | `code-review` | 最终确认（Standards + Spec） | FAIL（1 项） | 台账预写了尚未发生的提交；改为“将按显式路径提交，记录以 git log 为准”，并补记 V-B14 提交前执行 |
| R4 | `code-review` | 复核 R3 修复 | PASS | 无阻塞发现；提交前措辞准确，V-B14 未预写结果 |

R1 判断项（不修改，理由如下）：`contracts` 空模块与根入口
re-export 由 B-D04 固定，D 才填入行为；tsconfig 重复 Core 选项是
B-D05 禁止 `extends` 的结果；README 的 `test` 命令为 D 预留，已在
README 与本节标注 0 tests；根 `typecheck`/`test` 脚本需 C 安装后
才可运行，已标为 Not Run。

### C --- Root Lock Migration

Complete（C1 可选预演跳过）。批次划分：

| 批次 | 范围 | 预期交付 |
|---|---|---|
| C-1 | C0 基线复核、C2 根 lock 生成、C3 结构核对 | 根 `package-lock.json`（提交 `06989df`） |
| C-2 | C4 干净 `npm ci`、C5 检查与回归、移除旧 Core lock；运行指南修改在 C-2 工作区准备 | 删除 `packages/core/package-lock.json` |
| C-3 | C6 运行指南与台账随文档一次性提交 | 文档提交 |

#### C0 --- Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens`。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `737059ea6df07a5abfede37adf9b20aa01192e20` |
| `git log -3 --oneline` | `737059e`、`836777b`、`326835e` |
| `git diff --stat` | 无输出 |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| `npm config get registry` | `http://mirrors.cloud.tencent.com/npm/` |
| 根 `package.json` | 存在 |
| 根 `package-lock.json` / 根 `node_modules` | 均不存在 |
| `packages/core/package-lock.json` | 存在，lockfileVersion 3，根为 `@ludens/core` |
| `packages/core/node_modules` | 存在 |
| `packages/capabilities/node_modules` | 不存在 |
| `npm ping --registry=https://registry.npmjs.org` | PONG，exit 0 |

旧 Core lock 三项工具链证据（C0 保存，不修改旧 lock）：

```text
node_modules/@types/node  | 24.19.2 | https://registry.npmjs.org/@types/node/-/node-24.19.2.tgz | sha512-93d49wCWJkCyN87MxLpNN6KXPCwFw7bVUg79mGUV1OS40JGWwVCr8n61DXCSqz7CV6/VfPkb7xec7uP2M+QHWQ==
node_modules/typescript   | 5.9.3   | https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz | sha512-jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==
node_modules/undici-types  | 7.24.6 | https://registry.npmjs.org/undici-types/-/undici-types-7.24.6.tgz | sha512-WRNW+sJgj5OBN4/0JpHFqtqzhpbnV0GuB+OozA9gCL7a993SmU+1JBZCzLNxYsbMfIeDL+lTsphD5jN5N+n0zg==
```

执行时台账已置为 `In Progress`。正式证据与 Review 结果在后续批次追加。

#### C1 --- Probe（Not Run，可选）

按指引 5.2，C1 为可选的仓库外预演。官方 registry `npm ping` 已 PONG，
且 B 已在临时副本验证过 workspace link，故跳过预演，直接执行 C2；
不把任何预演结果当作 C 的根 lock 证据。

#### C2/C3 --- Root Lock Generation and Structure（batch C-1）

| 步骤 | 命令（工作目录仓库根） | Exit | 结果 |
|---|---|---|---|
| 官方 registry 可达性 | `npm ping --registry=https://registry.npmjs.org` | 0 | PONG |
| 生成根 lock | `npm install --package-lock-only --no-audit --no-fund --registry=https://registry.npmjs.org` | 0 | `up to date in 4s` |
| 根 lock 断言 | 指引 5.4 的 Node 断言 | 0 | `root lock OK` |
| 单一工具链扫描 | 指引 5.4 的全条目扫描 | 0 | `single toolchain OK` |

实际结果：

- 根 `package-lock.json` 已生成，`lockfileVersion 3`，根包
  `ludens-agent`，workspaces 恰为 `packages/capabilities` 与
  `packages/core`。
- 两个 `link: true` 条目：`node_modules/@ludens/capabilities` →
  `packages/capabilities`，`node_modules/@ludens/core` →
  `packages/core`。
- `packages/core.dependencies["@ludens/capabilities"]` 为 `0.1.0`。
- 工具链严格保持 `typescript 5.9.3`、`@types/node 24.19.2`、
  `undici-types 7.24.6`；三项 `integrity` 与旧 Core lock 完全相同；
  全部 `resolved` 为 `https://registry.npmjs.org/...`。
- 生成命令未创建根 `node_modules`；lock 由 npm 生成，未手改。
- 旧 Core lock 仍保留（C-2 在干净复现后删除）。

本轮证明：根 workspace lock 结构、workspace link、工具链解析与
integrity 保持。仍未证明：干净 `npm ci`、解析位置、类型检查与测试
回归（C-2）。

C-1 提交：`06989df chore(workspace): add root workspace lockfile`
（仅 `package-lock.json`；台账随最终文档提交）。

#### C-1 Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `mattpocock/skills` / `code-review` | Standards；staged `package-lock.json` | PASS | 无硬性违规；确认 npm 生成、无手改、无生成物暂存 |
| R1 | `mattpocock/skills` / `code-review` | Spec；C-D01..C-D06、V-C01..V-C06 | PASS | 两 workspace/两 link、版本与 integrity、registry 均符合 |
| R1 | `mattpocock/skills` / `codebase-design` | workspace/lock 权威、依赖方向 | PASS | 单一根锁权威；旧锁删除按验证后顺序；无投机配置 |

非阻塞判断项：`packages/core/package-lock.json` 暂时保留是
C-D01 明确顺序；capabilities 精确固定 vs Core 范围声明是既有
manifest 事实，本批不改变。

#### C4/C5 --- Clean Install, Resolution and Regression（batch C-2）

旧安装树处理（仓库根）：

| 检查/命令 | Exit | 结果 |
|---|---|---|
| `git check-ignore packages/core/node_modules` | 0 | 命中，确认是 ignored 生成物 |
| 删除 `packages/core/node_modules`、`packages/capabilities/node_modules`、根 `node_modules` | 0 | 仅删除 ignored 生成物；源码与两个 lock 均完整 |
| `npm ci --no-audit --no-fund` | 0 | `added 5 packages in 3s` |
| `npm ls --workspaces --depth=0` | 0 | 两个 workspace link；Core 解析 capabilities `deduped -> .\packages\capabilities` |
| `npm ls typescript @types/node undici-types --all` | 0 | `typescript@5.9.3`、`@types/node@24.19.2`、`undici-types@7.24.6`，无第二套 |
| `npm explain @ludens/capabilities --workspace @ludens/core` | 0 | 由 Core 解析到 workspace `packages\capabilities` |
| `node --input-type=module -e "console.log(import.meta.resolve('@ludens/capabilities/contracts'))"` | 0 | `file:///E:/LudensAgent/Ludens/packages/capabilities/src/contracts/index.ts` |
| `node packages/capabilities/src/index.ts` | 0 | 无输出、无副作用 |

回归与检查（仓库根，除标注外）：

| 命令 | Exit | 结果 |
|---|---|---|
| `npm run typecheck` | 0 | capabilities 与 Core 两个 workspace 均 `tsc --noEmit` 通过 |
| `npm test --workspace @ludens/capabilities` | 0 | 0 tests（B/D 之间仍无行为测试） |
| `node --test test/runtime/factory.test.ts test/runtime/final-acceptance.test.ts`（`packages/core`） | 0 | 21 tests，21 pass |
| `node examples/mind-runtime/run.ts` | 0 | `runStatus: completed`，本地脚本模型 |
| `npm test` | 0 | 1702 tests，1702 pass，0 fail |
| `npm exec -- tsc --version` | 0 | `Version 5.9.3`（根安装解析，未临时下载） |
| `npm exec -- tsc --noEmit ... examples/...` | 0 | 示例类型检查通过，未使用 `--typeRoots` 私有路径 |

本次证明：干净 `npm ci` 不依赖旧 Core 安装树；workspace link、Core →
capabilities 解析、包入口、根类型检查、定向 Core 回归、示例、根全量
测试与根安装 tsc 均为真实命令结果。

证据等级：根 lock、`npm ci`、`npm ls`/`npm explain`、
`import.meta.resolve` 与类型检查为 E0（安装与解析结构证据）；定向
Core 回归与根全量测试为既有行为的 E1 回归证据；本批不产生新的 L6
业务行为。仍未证明：Skill 合同与 `matchGameVersion`（D）；独立/同仓
消费者验收（E）。

#### C6 --- Legacy Lock Removal and Run Guide（batch C-2/C-3）

| 检查/命令 | Exit | 结果 |
|---|---|---|
| `git rm packages/core/package-lock.json` | 0 | 旧 Core lock 已移除 |
| `npm ci --dry-run --no-audit --no-fund`（旧 lock 删除后） | 0 | `up to date`；根 lock 单独足以复现 |
| `git ls-files '*package-lock.json'` | 0 | 仅 `package-lock.json`（根） |
| `rg -n "packages/core/node_modules" docs/runtime/mind-runtime.md` | 1 | 无输出 |
| `git diff docs/tasks/mind-runtime-final.md` | 0 | 无改动；历史记录保留原命令 |
| `git check-ignore node_modules` | 0 | 根 `node_modules` 被忽略；未暂存 |

`docs/runtime/mind-runtime.md` 的示例检查命令改为：

```bash
npm exec -- tsc --noEmit --allowImportingTsExtensions \
  --module NodeNext --moduleResolution NodeNext --target ES2022 --lib ES2022 \
  --strict --skipLibCheck --types node \
  examples/mind-runtime/run.ts examples/mind-runtime/tool-disclosure.ts \
  examples/mind-runtime/cognition.ts
```

该命令已实际运行并 exit 0（见 C5 表）。

C-2 修改文件：

| 文件 | 操作 | 说明 |
|---|---|---|
| `packages/core/package-lock.json` | 删除 | 根 lock 与干净 `npm ci` 校验后移除，仅保留根锁 |
| `docs/runtime/mind-runtime.md` | 修改 | 示例检查命令改用 `npm exec -- tsc`，删除 `--typeRoots` 私有路径（随文档批次提交） |
| `docs/tasks/l6-capability-system.md` | 修改 | C 阶段真实证据、批次与 Review 记录（随文档批次提交） |

C-2 的代码提交仅含旧 lock 删除；运行指南与台账按用户指示在 C-3
一次性提交为文档提交。

下一批入口：L6.0-D。

#### C-2 Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `mattpocock/skills` / `code-review` | Standards；staged 旧 lock 删除 + 文档 diff | PASS | 无硬性违规；删除顺序、暂存范围、证据诚实均符合 |
| R1 | `mattpocock/skills` / `code-review` | Spec；C-D01/C-D07/C-D12、V-C07..V-C18 | PASS | 干净安装、解析、回归与旧锁唯一性均核实 |
| R2 | `mattpocock/skills` / `code-review` | Standards；R1 修复范围 | PASS | R1 五项全部关闭；无新增硬性发现 |
| R2 | `mattpocock/skills` / `code-review` | Spec；R1 修复范围、§5.7 记录要求 | PASS（1 项 minor） | 补记 E0/E1 证据等级 |
| R3 | `mattpocock/skills` / `code-review` | 两轴复核 R2 的 Spec minor（E0/E1 证据等级） | PASS（两轴） | 无阻塞发现；补记 R3/R4 台账表述项 |
| R4 | `mattpocock/skills` / `code-review` | 两轴复核 R3 的台账表述修复 | PASS（两轴） | 无硬性发现；C-2 提交门禁通过 |

R1 非阻塞项：（1）状态措辞；（2）C-1 提交哈希；（3）C-2 修改文件
清单；（4）D 入口；（5）批次归属表述。以上五项已补齐。完整 `tsc`
命令在运行指南与台账中的重复属于证据留痕，保留并说明为有意为之；
批次编号 `C-1` 与阶段编号 `C1` 是不同维度，保留以对齐指引章节。

#### C-3 Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `mattpocock/skills` / `code-review` | Standards；完整文档 diff | PASS | 无硬性违规；证据诚实、无署名、范围正确 |
| R1 | `mattpocock/skills` / `code-review` | Spec；指引 §9 验收清单逐项 | PASS | 根锁、旧锁删除、运行指南、回归证据均核实 |
| R1 | `mattpocock/skills` / `codebase-design` | 安装权威 seam、文档命令解析路径 | PASS | 根 lock 是唯一安装 seam；文档命令与 workspace 脚本走同一根解析；删除旧锁移除竞争权威；无投机配置 |
| R2 | `mattpocock/skills` / `code-review` | Standards；复核 R1 的台账修复 | FAIL（1 项 hard） | 汇总块在 R2 前提前声明 Final PASS；改为 pending |
| R2 | `mattpocock/skills` / `code-review` | Spec；复核 R1 的台账修复 | PASS（2 项 minor） | 修正 ADR 行号；D 第一组动作补类型检查与独立预期值 |
| R3 | `mattpocock/skills` / `code-review` | Standards；复核 R2 修复 | PASS | 提前 PASS 声明已消除；R3 未预先声明 |
| R3 | `mattpocock/skills` / `code-review` | Spec；复核 R2 修复 | PASS | ADR 行号、D 第一组动作与记录状态均核实 |

R1 非阻塞项处理：补记 `differential-review` 未安装（L6C-008）与
ADR 0019 遗留陈述（L6C-007）；D 范围改为单一 canonical 小节；
codebase-design 对 C-2/C-3 的说明已补入本表（设计未在 C-1 后变化，
文档命令已按真实根解析验证）。

#### C 完成汇总与 D 交接

提交：`06989df chore(workspace): add root workspace lockfile`、
`f4ecb3d chore(workspace): remove legacy core lockfile`；本批文档
（运行指南与台账）一次性提交，记录以 `git log` 为准。

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review（实际安装并运行）
- Specialized skills: mattpocock/skills / codebase-design（batch C-1、
  C-3；C-2 未另起设计变更）
- Reason for specialized review: workspace/lock 权威与依赖解析方向
- Review rounds: C-1 1 轮两轴 PASS；C-2 4 轮（R1/R2/R3/R4，两轴
  均 PASS）；C-3 R1 两轴 + codebase-design PASS；R2 Standards
  FAIL（1 项 hard，已修复）、Spec PASS；R3 两轴 PASS
- Findings fixed: C-3 R2 的 1 项 hard（提前声明 PASS）已修复；
  台账/记录类非阻塞项 14 项已修复；无未修复硬性违规
- Remaining findings: none（保留已说明的命名与证据留痕判断项）
- Final result: PASS
```

C 证明：根 `package-lock.json` 是唯一安装权威；两个 workspace link；
Core → capabilities 本地解析；干净 `npm ci` 不依赖旧安装树；三项
工具链版本与 integrity 保持；根类型检查、定向 Core 回归、示例、根
全量测试与根安装 tsc 均有真实退出码；运行指南不再引用私有
`node_modules`。

C 未证明：Skill 合同、`matchGameVersion` 与行为测试（D）；独立/同仓
消费者验收（E）；运行时接线、真实 Adapter/L4（后续）。

Not Run：C1 可选预演（已跳过并说明）；远端 fetch/同步核验（沿用
L6A-002/L04）；历史 `docs/tasks/mind-runtime-final.md` 未修改（按
C-D08 保留）。

交给 D 的输入：根 lock 与唯一安装权威；capabilities 两个 exports 与
独立 tsconfig；根安装下 `npm run typecheck --workspace
@ludens/capabilities` 的可用命令；运行指南中的 `npm exec -- tsc ...`
示例检查命令；三项工具链解析值（TypeScript 5.9.3、`@types/node`
24.19.2、`undici-types` 7.24.6）与 registry 主机
（`registry.npmjs.org`）；C 阶段全部未运行/失败项及其归属。

D 的第一组动作：读取专项手册 §5/§6 与总指南 §19.1；通过
`@ludens/capabilities/contracts` 实现 `SkillKind`、`SkillRef`、
`GameVersion*` 与 `matchGameVersion`；用 `tdd` 说明测试接缝、独立
预期值与 V01--V14；运行
`npm run typecheck --workspace @ludens/capabilities`、定向行为测试
与覆盖率；更新台账并 Review/提交。

### D --- Minimal Contracts and Game Version Matching

本批依据 `ops/cability-system/ludens-l6-0-d-minimal-contracts-final-implementation-guide-zh.md`；
`ops/` 被忽略，本台账仍是唯一进度入口。

#### D0 --- Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens`。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `6353f3464c40965505b7389e4f790c6371feee8a` |
| `git log -3 --oneline` | `6353f34`、`f4ecb3d`、`06989df` |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| 根 `package-lock.json` / 根 `node_modules` | 均存在；根 lock 为唯一被跟踪安装权威 |
| `packages/core/package-lock.json` | 不存在 |
| `packages/capabilities` | manifest、tsconfig、`src/index.ts`、`src/contracts/index.ts`、README |
| `src/contracts/index.ts` | 仅说明注释与 `export {}` |
| `packages/capabilities/test/` | 不存在 |

D0 结论：基线可复现；工作区干净；无他人未提交改动。D 从该基线开始。

#### D1 --- 测试接缝与独立预期

接缝（与实施指引 §6.2 一致）：

| 接缝 | 能发现 | 不能据此声称 |
|---|---|---|
| `@ludens/capabilities/contracts` 公共导入 | 导出存在、类型可解析、运行时行为 | 独立环境消费（E）或 Core 接线 |
| `matchGameVersion` 输入/输出 | 校验顺序、匹配、unknown、错误原因 | 真实游戏版本可信来源或执行结果 |
| `Object.freeze` 输入 | 顶层与数组不被修改 | 任意深层结构的不可变性 |
| `npm run typecheck` | 类型联合与导出契约 | JavaScript 运行时误用（由测试覆盖） |
| 覆盖率命令 | 模块分支覆盖 | 未声明的业务语义或真实集成 |

V01--V14 的独立预期来自实施指引 §7.2 的规格字面值，不由实现重算。

#### D2--D4 --- 实施、覆盖率与检查（batch D-1）

修改文件：`packages/capabilities/src/contracts/index.ts`（公共类型与
`matchGameVersion`）、`packages/capabilities/test/contracts.test.ts`
（V01--V14 表驱动行为测试，仅从 `@ludens/capabilities/contracts`
导入）。未修改 manifest、tsconfig、入口、Core、lock 或 ADR。

| 步骤 | 命令（工作目录） | Exit | 结果 |
|---|---|---|---|
| D1 red | `node --test test/contracts.test.ts`（`packages/capabilities`） | 1 | `does not provide an export named 'matchGameVersion'`；测试先失败 |
| D2 green | 同上 | 0 | 30 tests，30 pass；R1 修复补入 4 个非法输入行后为 34 tests；D 复核补入 2 个缺字段行后为 36 tests |
| D3 覆盖率 | `node --test --experimental-test-coverage test/contracts.test.ts`（`packages/capabilities`） | 0 | `contracts/index.ts` line 100.00% / branch 100.00% / funcs 100.00%；无例外 |
| D4 根类型检查 | `npm run typecheck`（仓库根） | 0 | capabilities 与 Core 均通过（首次运行发现 TS2775，已修复断言函数声明方式后重跑） |
| D4 包测试 | `npm test --workspace @ludens/capabilities`（仓库根） | 0 | 36 tests，36 pass |
| D4 包类型检查 | `npm run typecheck --workspace @ludens/capabilities`（仓库根） | 0 | 无诊断 |
| D3 依赖边界扫描 | `rg -n "@ludens/core\|require\(\|from \"\.\./\|from '\.\./" packages/capabilities/src packages/capabilities/test` | 1 | 无命中 |
| D3 I/O/时钟/环境扫描 | `rg -n "fs\|node:fs\|http\|node:http\|fetch\(\|setTimeout\|Date\.now\|Math\.random\|process\.env" packages/capabilities/src/contracts packages/capabilities/test` | 1 | 无命中 |
| D3 `any` 扫描 | `rg -n "\bany\b" packages/capabilities/src packages/capabilities/test` | 0 | 仅注释中英文单词 `any`，无 `any` 类型 |

D1--D4 证明：五个公共类型与纯函数已导出；exact / one_of、非法
输入、unknown 与不匹配的行为由 35 个表驱动行与 1 个独立 V13 冻结
用例覆盖；覆盖率 100%
（行/函数/分支）；类型检查通过；无跨包导入、I/O、时钟、随机或环境
读取。仍未证明：消费者（E）、运行时接线（后续）。

代码提交（D-1）：`5a92b1f feat(capabilities): define skill and game
version contracts`，仅含 `src/contracts/index.ts` 与
`test/contracts.test.ts`；文档（README 与本台账）在 D-2 单独提交。
D 复核补充提交：`5a646b3 test(capabilities): cover missing actual
version fields`（测试与台账计数）。

#### D5 --- README 与 Review

`packages/capabilities/README.md` 已更新为当前状态：五个公共类型、
`matchGameVersion`、最小用法、`compatible` 的有限含义、边界（不含
Registry/Resolver/Provider/消费者/真实游戏集成）与验证命令。

Review 实际执行 `mattpocock/skills` / `code-review` 两轴（Standards +
Spec）与 `codebase-design`：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；D-1 代码与测试 | Changes requested（1 项 minor：`Object.isFrozen` 同义断言） | 删除同义断言；保留 `deepEqual` 未修改证明 |
| R1 | `code-review` | Spec；D-D01..D-D16、V01--V14 | PASS（3 项非阻塞） | 补入五类型导入、错误类型 `actual` 与函数输入行；移除 `String(type)` 插值风险 |
| R1 | `codebase-design` | 公共导出、纯函数 seam、依赖方向 | PASS | 小接口 + 真实校验/匹配行为；测试走同一公共 seam；无投机抽象 |
| R2 | `code-review` | Standards；复核 R1 修复 | PASS（1 项非阻塞：未消费的类型别名） | 删除该别名，仅保留类型导入作为导出面检查 |
| R2 | `code-review` | Spec；复核 R1 修复 | PASS（1 项 minor：台账仍写 30 tests） | 台账改为 34 tests 并记录补入用例 |
| R3 | `code-review` | Standards + Spec；最终完整 diff | 两轴 PASS（各 1 项非阻塞文档项） | 删除未消费别名；README 增补覆盖率命令的 cwd；台账改为 34 tests 并补记 R1/R2 |
| R4 | `code-review` | Standards + Spec；文档收尾 diff | Standards PASS；Spec 1 项 Low（证据等级标题过时） | 修正台账证据等级行；补记 33 个表驱动行 + 1 个独立 V13 |
| R5 | `code-review` | Standards + Spec；复核 R4 修复与最终文档 | 两轴 PASS（无阻塞发现） | 确认证据等级、计数、状态与交接一致；关闭 R4 发现 |
| R6 | `code-review` | Standards + Spec；D 复核增量（V10s/V10t、计数） | 两轴 PASS（无阻塞发现） | 确认缺字段独立用例、V14 非修改由 V13 证明、计数一致 |

有效修复：同义断言删除；非空字符串校验去重为私有
`assertNonEmptyString`；不支持类型消息移除插值；补入 V10c2/V10p/
V10q/V10r；测试 provenance 注释指向本台账。

#### D6 --- 提交

代码批次（D-1）已提交：`5a92b1f feat(capabilities): define skill and
game version contracts`，仅含 `packages/capabilities/src/contracts/index.ts`
与 `packages/capabilities/test/contracts.test.ts`。文档批次（D-2）只
暂存 `packages/capabilities/README.md` 与本台账，提交信息为
`docs(l6): record L6.0-D minimal contracts`；记录以 git log 为准。
两批均按显式路径暂存，不添加署名或生成标记。

#### D 补充复核（对照 D--F 连续指引）

对照 `ops/cability-system/ludens-l6-0-d-to-f-complete-implementation-guide-zh.md`
§3.5、§3.6、§8.1 重新检查 D：原有实现已满足类型、判定顺序、strict
匹配、unknown 与 TypeError 要求；补充 V10s/V10t（`actual` 缺少
`scheme`/`value` 仍抛带字段路径的 TypeError），测试总数 36，覆盖率
仍为 100%（行/函数/分支）。V14 的重复成员语义由 V14a/V14b 覆盖，
输入不被修改由 V13 的冻结输入 `deepEqual` 证明。补充提交：
`5a646b3 test(capabilities): cover missing actual version fields`。

#### D 完成汇总

证据等级：类型、导出、边界扫描为 E0；V01--V14 行为测试与覆盖率为
E1。D 不产生 E2a/E2b/E3/E4/E5 证据。

D 证明：`@ludens/capabilities/contracts` 导出五个公共类型与
`matchGameVersion`；exact / one_of 的匹配、严格字符串比较、scheme
不同返回 unknown、actual 缺失返回 unknown、非法输入抛带字段路径的
TypeError，均由 35 个表驱动行与 1 个独立 V13 冻结用例独立验证；
根与包类型检查 exit 0；
行/函数/分支覆盖率均 100%；无 Core 导入、运行时依赖、I/O、时钟、
随机或环境读取。

D 未证明：独立/同仓消费者真实调用（E）；Registry、Resolver、
Provider、L4、Adapter、真实游戏版本来源与运行时接线（L6.1--L6.4）；
`range`、`scopeRef`、内容哈希计算与 SkillRef 运行时校验（后续批次）。

未运行项：`differential-review`（未安装，按指引如实记录）；
真实游戏集成与消费者测试不属于 D。

下一批入口：L6.0-E。

### E --- Consumer Validation and Core Regression

#### E0 --- 接缝与方案

| 接缝 | 能证明 | 不能证明 |
|---|---|---|
| 仓库外公共包名导入 | 源码副本可独立解析与运行 | npm 发布、dist 产物 |
| 外部 `realpath` | 解析目标位于仓库外副本 | 任意环境的安装等价性 |
| 同仓 package exports 导入 | 两个 workspace 的公共入口可用 | 独立安装 |
| `createMindRuntimeInst` 最小生命周期 | Core 公共入口未回归 | L6 已接入 Runtime |
| 同一进程共同导入 | 两包可共存 | Registry / L4 / Adapter |

外部消费者放在仓库外临时目录，不提交；同仓消费者为
`scripts/verify-capabilities-package.mjs`。E-D01--E-D10 的编号与定义
来自 `ops/cability-system/ludens-l6-0-d-to-f-complete-implementation-guide-zh.md`
§4.2（本地实施资料，`ops/` 被忽略）。

#### E1 --- 仓库外隔离消费者

| 检查 | 实际结果 |
|---|---|
| 临时目录 / 工作目录 | `E:/LudensAgent/_l6e_external_consumer_o9Pbf8`（仓库外；下列 E1 命令均在此目录执行） |
| 复制来源 | 仓库 HEAD `5a646b3a3ae041401591ec3509f44dbf9185ce8d` 的 `packages/capabilities` |
| 复制时间 | 2026-11-17 03:25，Asia/Shanghai |
| 复制内容 | `package.json`、`tsconfig.json`、`src/`；未复制任何 `node_modules`、lock 或指向原仓库的 symlink |
| 隔离方式 | 独立 workspace；未使用 `npm link`、指向原仓库的 symlink、原仓库路径或 tsconfig `paths`；npm workspace 内部链接仅指向临时副本 |
| `npm install --ignore-scripts --no-audit --no-fund` | exit 0；`added 5 packages` |
| `npm ls --workspaces --depth=0` | exit 0；consumer 的 `@ludens/capabilities` 解析为 `.\packages\capabilities`（副本） |
| `npm explain @ludens/capabilities --workspace l6e-external-consumer` | exit 0；解析到临时 workspace 副本 |
| `npm exec -- tsc -p consumer/tsconfig.json --noEmit` | exit 0；类型导入通过 |
| `node consumer/src/consumer.ts` | exit 0；输出摘要 `{"status":"ok","results":4}`（完整输出另含 `externalRoot` 与 `resolved`） |
| 运行时覆盖 | exact 命中、one_of 命中、actual 缺失 unknown、scheme 不同 unknown、`range` 抛 TypeError |
| `import.meta.resolve` | `file:///E:/LudensAgent/_l6e_external_consumer_o9Pbf8/packages/capabilities/src/contracts/index.ts` |
| `realpath` | `E:\LudensAgent\_l6e_external_consumer_o9Pbf8\packages\capabilities\src\contracts\index.ts`；不以原仓库为目标 |

证据等级：批次步骤 E1，证据等级 E2（真实公共入口调用链）；不证明
npm publish 或 dist。临时目录不提交；未在仓库内生成第二 lock 或
依赖树。

#### E2 --- 同仓消费者与 Core 公共入口

`scripts/verify-capabilities-package.mjs` 从公共入口导入：

- `createMindRuntimeInst`、`buildReasoningProfiles`、
  `createInMemorySessionStorage` ← `@ludens/core`；
- `matchGameVersion` ← `@ludens/capabilities/contracts`。

| 检查 | 实际结果 |
|---|---|
| `node scripts/verify-capabilities-package.mjs`（仓库根） | exit 0 |
| 输出 | `{"status":"ok","contracts":"...\\packages\\capabilities\\src\\contracts\\index.ts","core":"...\\packages\\core\\src\\index.ts"}` |
| 版本合同调用 | exact 命中、one_of 命中、incompatible、actual 缺失 unknown、scheme 不同 unknown、`range` TypeError 均按预期 |
| 根入口一致性 | `@ludens/capabilities` 根入口导出的 `matchGameVersion` 与 `./contracts` 为同一绑定 |
| Core 生命周期 | `createSession` → `getSessionStatus` 为 `active` → `closeSession` → `closed` → `shutdown` |
| 清理报告 | `shutdown` 返回 `status: "completed"`，`failed` 与 `pending` 均为空 |
| 模型调用 | 未调用模型；stub `generate` 直接报错以防误用 |
| 资源清理 | Runtime `shutdown` 与 storage `close` 均在 `finally` 执行 |

边界：可实例化与最小 Session 生命周期只证明 Core 公共入口未回归，
不表示 L6 已接入 MindRuntime，也不表示 L4/Adapter 行为。

#### E3 --- Core 回归与根验证

| 命令（仓库根） | Exit | 结果 |
|---|---|---|
| `npm run typecheck` | 0 | capabilities 与 Core 均通过 |
| `npm test --workspace @ludens/core` | 0 | 1702 tests，1702 pass |
| `npm test --workspace @ludens/capabilities` | 0 | 36 tests，36 pass |
| `npm test` | 0 | 根脚本覆盖两个 workspace：36 pass + 1702 pass |
| `npm ls --workspaces --depth=0` | 0 | 两个 workspace link；Core 解析 capabilities `deduped` |
| `import.meta.resolve('@ludens/core')` | 0 | `file:///E:/LudensAgent/Ludens/packages/core/src/index.ts` |
| `import.meta.resolve('@ludens/capabilities/contracts')` | 0 | `file:///E:/LudensAgent/Ludens/packages/capabilities/src/contracts/index.ts` |
| 根 lock / manifest / Core 源码 | --- | 未修改（`git status` 仅脚本与文档） |

#### E4/E5 --- Review 与提交

Review 与提交结果见下方 E Review Record；本批文件范围为
`scripts/verify-capabilities-package.mjs`、
`packages/capabilities/README.md` 与本台账。E 提交：
`1ceceb8 test(capabilities): verify workspace consumers`。

#### E Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| E0 | `tdd` | 消费者接缝、独立预期、最小验证 | PASS（接缝见 E0；断言使用独立字面预期） | 未新增第二套测试框架；验证脚本只走公共包入口 |
| R1 | `code-review` | Standards；E 脚本、README、台账 | CHANGES REQUESTED（1 项 blocking 已修复；3 项 minor） | 删除重复 E 行；证据等级改为步骤 E1 / 证据 E2；补复制时间与输出摘要；解析断言改为精确子路径 |
| R1 | `code-review` | Spec；E-D01..E-D10 | CHANGES REQUESTED（3 项文档） | 修正隔离措辞（workspace 内部链接仅指向临时副本）、删除重复 E 行、补复制时间 |
| R1 | `codebase-design` | 消费者 seam、包边界、脚本职责 | PASS WITH RECOMMENDATIONS | 补根入口绑定、incompatible 与 shutdown 报告断言；根脚本 wiring 与外部消费者脚本化的处理见下 |
| R2 | `code-review` | Standards；复核 R1 修复 | CHANGES REQUESTED（tdd 未记录、根 script 理由措辞、导入格式） | 补 E0 tdd 记录；理由改为 E/F 文件范围；合并导入为一行 |
| R2 | `code-review` | Spec；复核 R1 修复 | PASS（2 项非阻塞：台账更新时间、E1 工作目录） | 更新时间戳；E1 增补工作目录 |
| R2 | `codebase-design` | 复核 R1 建议处理 | PASS（1 项非阻塞：拒绝理由措辞） | 理由改为 E/F 文件范围 |
| R3 | `code-review` | Standards + Spec；最终复核 | Standards CHANGES REQUESTED（2 项台账）；Spec PASS | 台账时间戳与 R2 结果已补；由 R4 复核最终状态 |
| R4 | `code-review` | Standards；复核最终状态 | PASS（无阻塞发现） | 确认脚本、台账、范围与无署名 |

R1 非阻塞判断项：

- **根 `package.json` script wiring**：不采纳。E 的文件范围（指引
  §4.6）与 F 的范围（§6.3）均不包含根 `package.json`；§6.4 还固定
  根 `name`/`workspaces` 不被改变。脚本通过 README 与台账命令执行，
  不进入根 `test` 脚本。
- **外部消费者脚本化**：不采纳为仓库文件。指引 §4.6 明确允许外部
  临时目录不提交；台账已记录完整命令、复制来源/时间、realpath 与
  退出码，F 阶段会按最终源码重新生成并复验。
- **E-D 编号来源**：E-D01--E-D10 定义在本地 D--F 指引 §4.2，已在
  E0 标注来源。

### F --- Final Review and L6.0 Delivery

#### F0 --- 全阶段差异与证据审计

| 检查 | 实际结果 |
|---|---|
| 提交链 | A/B/C 基线提交见历史；D `5a92b1f`、`ea02fbf`、`5a646b3`；E `1ceceb8`；F 最终提交记录以 git log 为准 |
| 工作区 | F 开始前干净；F 修改仅 ADR、README、本台账 |
| 根 workspace / 根 lock / 包 manifest | 自 `6353f34` 起未改变（`git diff --stat` 为空） |
| 唯一 lock | `git ls-files '*package-lock.json'` 仅根 `package-lock.json` |
| capabilities exports | 恰为 `.` 与 `./contracts` |
| 临时消费者产物 | 仅仓库外临时目录；仓库内无第二 lock、无临时 `node_modules` |
| 越界实现 | 无 Registry、Resolver、Provider、L4、Adapter 或事件源 |
| README / 测试一致性 | 五个类型、`matchGameVersion`、V01--V14、消费者验证均与实现一致 |

#### F1 --- ADR 0019 事实校准

状态保持 `Proposed`，未擅自改为 `Accepted`（等待架构负责人接受）。
只校准事实，不重开架构决策：

- 基线段改为 B/C 已落地根 workspace、根 lock、`packages/capabilities`
  与两个 exports；
- `./contracts` 与 L6.0-D 合同由“计划”改为“已实现”，并保留
  `compatible` 的有限含义；
- Runtime guide 行改为 C 已解决的根安装 `npm exec -- tsc`；
- Validation Plan 后的批次状态改为 D/E 完成、F 收尾、L6.1--L6.6
  仍为 Not Run；
- Status/Review/Evidence 段更新为 D/E 的 E1/E2 证据，并明确不表示
  L6.1--L6.6 已实现。

#### F2 --- README 与台账最终校准

- README 当前状态更新为 L6.0-D/E，列出已验证的两类消费者，并明确
  本包不包含消费者实现、不证明 npm 发布或 dist。
- 台账最终状态：A--F 均为 Complete；L6.0 为 Complete；L6.1--L6.6
  保持 Not Started。
- D 的 V01--V14、类型检查、覆盖率，E 的外部 realpath/独立消费者/
  同仓消费者/Core 回归，F 的 ADR 校准与最终复验均有真实命令与结果；
  Review 结论见 F4（不在 F4 之前预写 PASS）。

#### F3 --- 最终验证

| 命令（仓库根） | Exit | 结果 |
|---|---|---|
| `npm run typecheck` | 0 | capabilities 与 Core 均通过 |
| `npm test` | 0 | 36 capabilities + 1702 Core，全部 pass |
| `npm ls --workspaces --depth=0` | 0 | 两个 workspace link；Core 的 capabilities `deduped` |
| `node scripts/verify-capabilities-package.mjs` | 0 | 同仓消费者：公开入口、版本合同、最小 Session 生命周期与清理 |
| 外部隔离消费者复验 | 0 | 最终副本目录 `E:/LudensAgent/_l6e_external_consumer_final_8jMWVP`（仓库外），来源 `1ceceb8`，复制时间 2026-11-17 03:35；工作目录为该临时目录根；`npm install`、`npm exec -- tsc -p consumer/tsconfig.json --noEmit`、`node consumer/src/consumer.ts` 均 exit 0 |
| 外部 realpath | --- | `E:\LudensAgent\_l6e_external_consumer_final_8jMWVP\packages\capabilities\src\contracts\index.ts`；不以原仓库为目标 |
| `import.meta.resolve` | 0 | Core → `packages/core/src/index.ts`；capabilities → `packages/capabilities/src/contracts/index.ts` |

#### F4 --- 最终 Review

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；ADR/README/台账最终 diff | CHANGES REQUESTED（F4 未填、L6C-007 过时、工作目录缺失） | 保持 F In Progress；填 F4 R1 结果；补 F Not Run 归属；补 tsc 工作目录；更新 L6C-007 |
| R1 | `code-review` | Spec；F-D01..F-D08、§8.3 | CHANGES REQUESTED（完成声明早于 Review、缺 Not Run 清单） | 状态改回 In Progress；ADR 改为 F pending；补 Not Run 归属；PASS 后再写 Complete |
| R1 | `codebase-design` | ADR 事实校准、消费者 seam、包边界 | CHANGES REQUESTED（ADR 提前声称 F 完成；Context 措辞过时） | 改为“F 结果以台账为准”；Context 改为 B--F 已遵循；F4 填实际结果后再声明完成 |
| R2 | `code-review` | Standards + Spec；复核 R1 修复与最终关闭文本 | 两轴 PASS（无阻塞发现） | 关闭 R1 完成声明与 Not Run 归属；批准终态编辑 |
| R2 | `codebase-design` | 复核 ADR 最终事实与关闭文本 | PASS（无阻塞发现） | 确认无提前完成声明、边界不变 |

F Not Run 与未完成事项（含归属）：

| 项 | 状态 | 归属 |
|---|---|---|
| `differential-review` | Not Run：工具未安装；不作为 L6.0 关闭门槛 | 仓库维护者（安装后按需执行） |
| ADR 0019 状态接受 | Proposed，未擅自改为 Accepted | 架构负责人 |
| npm 发布 / dist 产物 | Not Run：首期源码消费 | 后续独立发布阶段 |
| 真实 Adapter / L4 / 游戏与模型行为 | Not Run：仓库尚无实现 | L6.4 / L6.6 |
| C1 可选预演 | 跳过（C 已说明） | L6.0-C（历史） |
| 远端同步核验 | Not Run | 仓库维护者（见 L6A-002/L04） |

#### F5 --- 提交与关闭

F 最终提交只包含 `docs/adr/0019-capabilities-package-and-execution-boundaries.md`、
`packages/capabilities/README.md` 与本台账；提交信息
`docs(l6): finalize L6.0 contract foundation`；记录以 git log 为准。
只有 F Review 明确 PASS 后才提交并关闭 L6.0。

#### L6.0 最终交付声明

F4 两轴 Review 已明确 PASS；以下为最终交付结果，F 提交记录以
git log 为准。

```text
L6.0 Completion
- A Baseline & ADR: Complete
- B Workspace & Package Entry: Complete
- C Root Lock & Clean Install: Complete
- D Minimal Public Contracts: Complete
- E Consumer Validation & Core Regression: Complete
- F Final Review & Delivery: Complete

Public contracts:
- SkillKind / SkillRef / GameVersion / GameVersionRequirement /
  GameVersionMatch: PASS
- matchGameVersion exact / one_of / unknown / invalid input: PASS
- V01--V14: PASS
- Coverage: lines 100%, functions 100%, branches 100%

Consumers:
- External isolated source-copy consumer: PASS
- Same-repository consumer: PASS
- Core public factory import and minimal lifecycle: PASS
- Core regression: PASS (1702 tests)

Delivery:
- ADR 0019 consistency: PASS（状态保持 Proposed）
- README and task ledger: PASS
- code-review: 见 F4
- codebase-design: 见 F4
- D/E/F commits: 5a92b1f, ea02fbf, 5a646b3, 1ceceb8, F 提交见 git log
- L6.0 overall: Complete

Not included:
- Registry / persistence / lifecycle: L6.1
- Discovery / P7 Provider: L6.2
- IR / Validator / Resolver: L6.3
- L4 / P6 / Adapter execution wiring: L6.4
- Derived Skill evolution: L6.5
- Full end-to-end runtime/game integration: L6.6
```

## Decisions

A3 已创建
`docs/adr/0019-capabilities-package-and-execution-boundaries.md`，状态
为 `Proposed`；已经 A6 两轴 Review 通过，但仍等待接受/合入决定，也
不表示 L6 已实现。ADR 追踪专项手册 D01--D14 与总指南 D01--D20；
本文件不复制 ADR 正文。

| 决策组 | ADR 小节 | 后续落点 |
|---|---|---|
| 独立包、单向依赖、Core 接线归属 | Decision 1；D01 | L6.0-B；L6.2/L6.4 |
| Skill 分类、身份与版本 | Decision 2；D02--D04 | L6.1--L6.3 |
| 内容身份、Registry、发布与 lineage | Decision 2.4/3；D05--D06 | L6.1/L6.5 |
| IR、Resolver、固定描述 | Decision 4；D07--D09 | L6.3/L6.4 |
| 授权、预算与通道 | Decision 5；D10--D11 | L6.3/L6.4 |
| 执行反馈与持续环境事件 | Decision 6--7；D12--D13 | L6.4/L6.6 |
| 状态所有权与恢复 | Decision 8；D14 | L6.4/L6.6 |

B 阶段补充决定：根 workspace 包名使用 `ludens-agent`（用户
2026-11-17 明确要求）；`@ludens/core` 与 `@ludens/capabilities` 包名
保持 ADR 0019 的固定值。

## Issues

| ID | 问题 | 影响 | 归属 | 状态 |
|---|---|---|---|---|
| L6A-001 | 实际分支 `dev/cability-system` 与专项手册记录 `dev/mind-runtime` 不一致 | 基线文档必须使用实际分支，不擅自切换 | A1 | 已记录 |
| L6A-002 | 远端状态未核验 | 不能声称本地等于远端最新 | A1/A2 | Not Run（见 A1 与 L6A-L04） |
| L6A-003 | P7 `CapabilityDescriptor.kind` 只有 `skill/tool/api`，不承载 `base/derived` | 需要合法投影或详情读取，不能篡改 P7 kind | ADR/L6.2 | 已记录，待实现 |
| L6A-004 | P6 `capability` 与注册工具名绑定，P1 恢复按工具名重建 | 必须使用稳定桥名，精确 SkillRef 放载荷 | ADR/L6.4 | 已记录，待实现 |
| L6A-005 | Runtime 事件组合只有静态 `events.sources`，缺少可信 Session 绑定工厂 | 需在 Core composition 启动 L7 订阅前补最小工厂 | ADR/L6.4 | 已记录，待实现 |
| L6A-006 | 运行指南引用 `packages/core/node_modules` 私有安装位置 | 根 workspace 迁移后命令可能失效 | L6.0-C | 已解决（C 改为 `npm exec -- tsc`） |
| L6A-007 | `ops/` 被 gitignore | 本地实施记录不自动成为仓库交付 | A3/A4 | 已确认 |
| L6A-008 | Dispatcher 入口策略只拿到 `{tool, context}`，不拿到具体 arguments | 入口授权不能覆盖具体 Skill 需求与动态执行约束 | L6.3/L6.4 | 已确认，待实现 |
| L6A-009 | P6 Journal 只保存执行控制记录，不是完整 IR/输入仓库 | L4 接纳记录或独立存储必须保存执行材料 | L6.4 | 已确认，待实现 |
| L6A-010 | Notice→Observation 默认不展开 `resultRefs` | L6.4 需提供 executionId、摘要和证据读取 | L6.4 | 已确认，待实现 |
| L6A-011 | `GameAdapterManifest.gameVersion` 是无 scheme 的字符串 | 可信 actualGameVersion 需要 scheme 与校验 | L6.4 | 已确认，待实现 |
| L6A-012 | `GameEventSource` 无 `sourceEpoch`/binding，ingress generation 仅是监听器代际 | 需要源身份、缺口和重连语义，不能用 generation 代替 | L6.4/L6.6 | 已确认，待实现 |
| L6B-001 | B 只在仓库外临时副本验证 workspace link，真实 checkout 尚无根 lock | 安装基线仍需 C 首次建立 | L6.0-C | 已解决（真实根 lock 与干净 `npm ci`） |
| L6B-002 | B 的 tsc 命令临时使用 Core 私有 `node_modules` | 不能作为长期文档命令 | L6.0-C | 已解决（根安装 `npm exec -- tsc`） |
| L6B-003 | `./contracts` 在 B 不导出业务 API | 消费者在 D 前不可调用 | L6.0-D | 已接受 |
| L6C-001 | 旧 lock `resolved` 为 npmjs.org，配置 registry 为腾讯镜像 | 根 lock 主机可能不同 | L6.0-C | 已解决：官方 registry 可达，根 lock 全部 `resolved` 为 npmjs.org |
| L6C-002 | 旧 `packages/*/node_modules` 可能掩盖根解析 | 必须删除后再 ci 才能证明干净复现 | L6.0-C | 已解决：删除后 `npm ci` exit 0 |
| L6C-003 | 历史 `docs/tasks/mind-runtime-final.md` 保留私有路径命令 | 历史记录不追改 | 无 | 已接受（C-D08） |
| L6C-004 | 当前没有 CI 配置 | 安装复现只能靠本地命令与台账证据 | 后续 | 已记录 |
| L6C-005 | B 的临时 tsc 命令依赖 Core 私有安装 | C 须替换为根安装命令 | L6.0-C | 已解决 |
| L6C-006 | 根全量测试可能耗时较长 | 失败/超时须保留原始结果 | L6.0-C | 已解决：1702 tests / 1702 pass |
| L6C-007 | ADR 0019 第 580 行附近仍称运行指南命令依赖 `packages/core/node_modules`；第 664 行附近仍称其余批次 Not Run | ADR 未随 C 更新，陈述已过时 | 架构负责人 | 已由 F1 校准事实（Runtime guide 标为 C 已解决、批次状态更新）；ADR 状态仍 Proposed，接受决定归架构负责人 |
| L6C-008 | `differential-review` 技能未安装 | 本批无法执行该独立审计 | 无 | Not Run；按指引 §8「不可用则如实记录」 |

## Accepted Limitations

| ID | 限制 | 当前处理 |
|---|---|---|
| L6A-L01 | A/B 只有 E0 证据；C 另含既有行为的 E1 回归证据 | 不把安装/回归证据写成新的 L6 业务行为 |
| L6A-L02 | 首期独立发布后置 | 先验证同仓源码消费，不建立发布流水线 |
| L6A-L03 | 首期不拆额外公共协议包 | 出现真实跨包共享冲突时再评估 |
| L6A-L04 | 远端状态未核验（见 L6A-002） | 不声称远端可达或同步 |
| L6A-L05 | 仓库没有 L4、Adapter 包或真实游戏环境 | 只以参考示例核对方向，不声称 E4 |
| L6A-L06 | 当前只有 TypeScript 源码消费基线 | 构建产物与发布消费在后续独立阶段验证 |
| L6A-L07 | Core `tsconfig` 未启用 `erasableSyntaxOnly` | 新包是否启用由 L6.0-B 决定，A 阶段不修改 Core |

## Verification Evidence

A 阶段本批修改文件：`docs/tasks/l6-capability-system.md`（新建）；
`docs/adr/0019-capabilities-package-and-execution-boundaries.md`
（新建，A3，状态 Proposed）。A 阶段没有源码、配置、lock 或
`packages/capabilities` 变更；B 阶段变更见上文 B 小节。

### 已执行

| 命令/检查 | 工作目录 | 结果 | 证据等级 |
|---|---|---|---|
| Git 基线命令组（见 A1） | 仓库根 | 分支、HEAD、工作区、Node/npm 与文档事实已记录 | E0 |
| `git diff --stat aaf9fa5..79d3255` | 仓库根 | 仅 `.gitignore`，2+/1- | E0 |
| `git remote -v` | 仓库根 | `origin` 已配置；未 fetch | E0 |
| Core manifest、tsconfig、lock 静态核对 | 仓库根 | 见 A2.1--A2.3 | E0 |
| Runtime 入口静态核对 | 仓库根 | 见 A2.4 | E0 |
| P7 descriptor/validation/availability/CapabilityProvider 静态核对 | 仓库根 | 见 A2.5 | E0 |
| F4/RegisteredTool 与 P6 runtime/handler/port/journal、P1、Dispatcher 静态核对 | 仓库根 | 见 A2.6--A2.10 | E0 |
| 事件 source/ingress/queue/composition 静态核对 | 仓库根 | 见 A2.11--A2.13 | E0 |
| Adapter/L4 现状与运行指南静态核对 | 仓库根 | 见 A2.14--A2.15 | E0 |

### 未执行（保持 Not Run）

| 检查 | 状态 | 原因 |
|---|---|---|
| 安装、类型检查、测试、构建 | Not Run | 阶段 A 不创建 workspace 或包 |
| 独立/同仓消费者验证 | Not Run | 属于 L6.0-E |
| 真实 Adapter/L4/游戏执行 | Not Run | 仓库尚无实现，属于后续批次 |
| 远端 fetch/同步核验 | Not Run | 本阶段只做只读本地核对（见 L6A-002/L04） |

Commit 已执行：本批文档按显式路径一次性提交；提交记录以
`git log -1 -- docs/adr/0019-capabilities-package-and-execution-boundaries.md`
为准，本文件不预填自身提交后的 SHA。

A1/A2 台账的 Review 已执行（见下方 Review Record：R1/R2 为 changes
requested，R3--R5 两轴 PASS）；该结果只覆盖
`docs/tasks/l6-capability-system.md` 的 A1/A2 台账内容，不覆盖随后
创建的 ADR 0019。ADR 的 A3 Review 在 A6 记录。

### Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `mattpocock/skills` / `code-review` | Standards + Spec；本批次只审 `docs/tasks/l6-capability-system.md` | Changes requested | 补充 F4 `RegisteredTool`/ToolPackage、P6 `runtime.ts`、依赖类型/上下文、事件 close、exit code；修正 A4/A2 状态、ADR 计划指向、队列行号和证据措辞 |
| R2 | 同上 | 同上；复核 R1 修复 | Changes requested | 补充 `ExecutionPort`、`CapabilityProvider`；修正 `ExecutionRef` 字段、`MindRuntimeInstOptions` 行号、package.json 范围、队列/source 行号；增加 A1--A6 图例、Review 必填字段、状态引用 |
| R3 | 同上 | 同上；复核 R2 修复 | PASS（两轴），残留 citation/说明事项 | 修正 `runtime/types.ts:326-344`、`MindRuntimeEventOptions:226-243`、runtime/queue/ToolPackageManifest/mind-runtime.md 行号；增加 E4/E5 命名映射与“本批修改文件” |
| R4 | 同上 | 同上；复核 R3 后修改 | PASS（两轴），仅 2 个非阻塞行号 nit | 将 `getStatus` 改为 1257-1358、`enqueue` 改为 248-348 |
| R5 | 同上 | 同上；确认最后两处行号 | PASS（两轴），无实质发现 | 本批 Review 关闭 |

按 `AGENTS.md` §6.4/§11 的重审报告：

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review（实际安装并运行）
- Specialized skills: none（本批为文档台账，尚不含跨层接口实现；
  codebase-design 计划用于 A3 ADR）
- Reason for specialized review: not applicable at this batch
- Review rounds: 5（R1/R2 changes requested，R3/R4/R5 PASS）
- Findings fixed: R1 17 项（Standards 8、Spec 9，含 judgement calls）、
  R2 11 项（Standards 5、Spec 6）、R3 残留 6 项、R4 2 个行号 nit
- Remaining findings: none
- Final result: PASS
```

### A3 ADR Review Record

| 轮次 | Skill | 范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | ADR 0019 + 台账 A3 索引 | Changes requested（Standards 2、Spec 5） | 修正台账决策索引、Review 行；补充发布证据门槛、IR 版本维度、Adapter 4.4、事件关联、mutation 主体/来源 |
| R1 | `codebase-design` | ADR 模块/接缝决定 | Pass with recommendations | 明确 Registry 单一外部 interface、`./contracts` 行为、Adapter→contracts 单向、L4→Adapter Port、L4/事件源归属、Resolver 深操作 |
| R2 | `code-review` | 复核 R1 修复 | Standards PASS；Spec changes requested（2 项 + 2 残留） | 修正 4.2 定义/调用分离措辞；补充资源所有权/关闭；补验证范围与“声明 vs 已验证环境” |
| R2 | `codebase-design` | 复核 R1 设计建议 | 2 项接口问题 | 修正 Resolver 签名为 `resolve(ref, inputs, env)`；Registry 委托同一 Resolver；补 Port 倒置说明 |
| R3 | `code-review` | 确认 R2 后修改 | Standards PASS；Spec PASS | R2 修复与三项接口编辑均已复核 |
| R3 | `codebase-design` | 确认接口编辑 | 1 项实质问题 | 发布校验不能调用 invocation-bound `resolve()`；需定义包内 locked-closure 校验 |
| R4 | `code-review` | 确认发布校验编辑 | Standards PASS；Spec PASS | 包内 locked-closure 校验与 `resolve` 分离；无第二解析路径 |
| R4 | `codebase-design` | 确认发布校验编辑 | PASS | 调用路径连贯，无新设计问题 |
| R5 | `code-review` | 最终确认 | Standards PASS；Spec PASS | 无遗留实质问题 |

```text
Code Review (A3)
- Mandatory skill: mattpocock/skills / code-review（实际安装并运行）
- Specialized skills: mattpocock/skills / codebase-design
- Reason for specialized review: 跨包职责、公共接口和依赖方向决定
- Review rounds: 5（R1/R2 changes requested；R3--R5 Standards+Spec PASS；
  codebase-design R4 PASS）
- Findings fixed: R1 Standards 2、Spec 5、design 6；R2 Spec 2 + 残留 2、
  design 2；R3 design 1
- Remaining findings: none（仅保留 1 项非阻塞措辞 nit：§4.2 “对外”可写作
  “对包内调用方”，不影响含义）
- Final result: PASS
```

### A6 Final Gate

| 轴 | 结果 | 说明 |
|---|---|---|
| Standards | PASS | ADR/task-doc 格式、状态诚实、未来 API 标记、引用与自主性边界 |
| Spec | PASS | A1--A6 交付、两套 D 矩阵、A5 一致性、B 交接完整；无 B--F 实现或范围蔓延 |

A6 最终结果：PASS。本批文档按显式路径提交；提交记录以
`git log -1 -- docs/adr/0019-capabilities-package-and-execution-boundaries.md`
为准，本文件不预填 SHA。

## Next Batch

### L6.0-C --- Root Lock Migration（Complete）

C 已完成，证据见上文 C 小节。入口条件（根 `package.json`、
capabilities manifest/tsconfig/入口、Core 显式依赖、B 的临时类型
检查命令）均已转化为根 lock 与根安装命令；旧 Core lock 已删除。

### L6.0-D --- Minimal Contracts（Complete）

D 已完成，证据见上文 D 小节；代码提交 `5a92b1f`、`5a646b3`，文档
提交 `ea02fbf`。交给 E 的输入：`@ludens/capabilities/contracts` 的稳定
公共导出与根入口重导出；`matchGameVersion` 的行为边界、TypeError
与 unknown 语义；`npm run typecheck --workspace @ludens/capabilities`
与 `npm test --workspace @ludens/capabilities` 的真实结果（36 tests）；
覆盖率 100%（行/函数/分支）；已知限制（无 range、无 SkillRef 运行时
校验、无内容哈希、无消费者）。

E 的第一组动作：读取《专项手册》§6.2、§6.3、§6.5 与《总指南》
§19.1、§20；在仓库外复制 capabilities 源码验证独立消费；在仓库根侧
创建同仓消费者并加载 `createMindRuntimeInst` 与 `matchGameVersion`；
说明两类消费者的测试接缝，运行并记录真实退出码；回归受影响 Core
接缝；更新台账并 Review/提交。E 不得用 D 的模块测试代替隔离消费者
验收，不得把 `import type` 成功当成真实调用成功。

### L6.0-E --- Consumers and Regression（Complete）

E 已完成，证据见上文 E 小节；提交 `1ceceb8 test(capabilities): verify
workspace consumers`。仓库外隔离消费者使用最终源码副本
（`1ceceb8`），`realpath` 位于仓库外临时目录；同仓消费者
`scripts/verify-capabilities-package.mjs` 从公共入口调用
`matchGameVersion` 与 `createMindRuntimeInst`；Core 回归 1702 pass，
capabilities 36 pass，根 `npm test` exit 0。Review 结论见 E Review
Record，最终 Standards R4 与 Spec R3 均 PASS。

交给 F 的输入：D/E 的公共合同与消费者证据、两个 workspace 的真实
命令与退出码、ADR 0019 中与 A--E 事实冲突的过时陈述、唯一台账的
最终状态与未运行项。

### L6.0-F --- Final Review and Delivery（Complete）

F 的审计、ADR 事实校准、README/台账校准、最终验证与 Review 已完成，
证据见上文 F 小节；F 提交记录以 git log 为准。ADR 0019 保持
`Proposed`；L6.0 为 `Complete`；L6.1--L6.6 保持 `Not Started`。

### 下一步：L6.1 Registry

L6.1 直接使用已通过的五个公共类型、`matchGameVersion`、workspace
包入口与已验证消费者路径，开始实现 SkillDefinition、Registry、
内容身份、发布事务与恢复；不重新处理 workspace、lock、最小合同或
消费者基础。

### 后续批次门禁（简要）

- **L6.0-C Root Lock**：Complete。根 lock 已建立，三项工具链解析
  值保持，干净 `npm ci` 通过，旧 Core lock 已移除，运行指南已改为
  根安装命令；证据见上文 C 小节。
- **L6.0-D Minimal Contracts**：Complete。五个公共类型与
  `matchGameVersion` 已实现，V01--V14 由 36 个行为用例覆盖，覆盖率
  100%，两轴 Review PASS；证据见上文 D 小节。
- **L6.0-E Consumers and Regression**：Complete。仓库外隔离消费者与
  同仓消费者均通过，Core 回归 1702 pass，capabilities 36 pass，根
  `npm test` exit 0；提交 `1ceceb8`；不声称 E4/E5。
- **L6.0-F Review and Delivery**：Complete。ADR 事实校准、README 与
  台账最终校准、最终验证与 Review 完成；L6.0 关闭，L6.1--L6.6 仍为
  Not Started。

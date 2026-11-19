# L6 Capability System --- Task Ledger

| 项目 | 内容 |
|---|---|
| 阶段 | L6 --- Capability System |
| 当前批次 | L6.6-C Complete（E2）；L6.6-E Partial / Blocked（E3 受控跨进程证据；E4 Not Run）；B/D/F/G 未完成 |
| 分支 | `dev/cability-system` |
| 基线提交 | `79d325561ebb5e242576814aa4aecced5d262b3e`（L6 阶段基线） |
| 当前 L6.6 基线 | `72aadecd79f2f17affc787cdec16d4542945cb94` |
| 最后更新 | 2026-11-18，Asia/Shanghai |
| 证据等级 | E0（配置、安装、静态检查、解析与类型检查）；C 另含既有行为的 E1 回归证据；D 另含 V01--V14 定向业务行为的 E1 证据；E 另含真实公共入口消费者调用的 E2 证据；L6.6-C 为 E2；L6.6-E 为 E3 受控跨进程（E4/E5 未运行）；L6.6-A 的静态/设计结论为 E0，另执行既有 E1 回归作为基线，B/D/F/G 未执行 |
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
| L6.1 Registry, Identity and Lineage | Complete | A--F Complete；E3 独立进程恢复、两轴 Review、codebase-design 与用户批准的覆盖率例外均记录；文档提交以 git log 为准 |
| L6.2 Discovery and Version Filtering | Complete | L2-A--E 完成；代码提交 `784d51f`、`034632e`、`44190c8`、`ee73616`；两轴 final review + R2 PASS；codebase-design PASS；文档提交以 git log 为准 |
| L6.3 Composition and Resolution | Complete | L3-A--F 完成；L3-B `33c1cf8`、L3-C `abfe471`、L3-D `7c8ab6d`、L3-E `bfc5e7b`、L3-F 比较器重构提交；README/台账最终文档提交以 git log 为准；code-review + codebase-design PASS；differential-review Not Run |
| L6.4 Execution and Bidirectional Feedback | Complete | L4-A--I Complete；L4-I 完成结果读取一致性收尾（UTF-8 安全分页、cursor 绑定 report hash、`stale_cursor`；material-store 行/函数/分支 100%，仅余分支防御例外）；最终 execution 123 tests、Core 1755、capabilities 193；代码 `c37bdff`、`7dbd352`、`6abe2d1`、`041b4e7`、`d4f588b`、`c89edaa`、L4-H `1a28454`、L4-I `0ce529e`；E4/跨进程/长时间恢复转交 L6.6；文档提交以 git log 为准 |
| L6.5 Derivation and Evolution | Implementation Complete — Pending L6.6 Integration Acceptance | A--H + F1/F2 完成并三轴 PASS；V65-10/11 Partial、V65-26 待批准，L6.6 承接真实游戏证据 |
| L6.6 Integration Acceptance and Delivery | In Progress — A Done；C Complete（E2）；E Partial / Blocked（E3 evidence；E4 Not Run）；B/D/F/G Not Started | L6.6-A 完成基线、真实 Adapter 盘点、MindRuntime/P1-P2-P6-P7 接缝审计、Adapter Port/环境/授权/事件/恢复/证据计划冻结（E0 + 既有 E1 基线）；F66-A01--A04 增加 L4 Completion Gap Matrix、L4-CG/B-prep 依赖、`move_to` 原子性边界和事件完整性范围；基线 A 范围 code-review 两轴 R2 PASS；F66 修订 Review（R1-R5）PASS；真实 `SkillAdapterPort`、环境身份、真实效果证据和 L4-CG gate 未满足，B 阻塞；L6.6-C 完成真实 MindRuntime E2（`264ffc5`）；L6.6-E 完成 E3 受控跨进程对账（18 场景，E2 16 PASS / 4 PARTIAL，E3 Partial），E4 Not Run、E Exit Gate NOT PASS；详见 `docs/tasks/l6-6-a-baseline-and-integration-freeze.md`、本文件 L6.6-C/E 小节 |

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

## L6.1 Registry, Identity and Lineage

执行依据：`ops/cability-system/ludens-l6-1-registry-identity-lineage-implementation-guide-zh.md`
（本地 `ops/` 被忽略，不作为仓内交付）。本小节是 L6.1 的唯一进度、
设计与证据入口；其他文档不得维护另一套完成状态。

### L6.1 Scope

L6.1 负责 Skill 定义存储、精确身份、不可变内容身份、可信基础注册、
派生候选修订、发布记录、默认发布指针、生命周期、多源血缘、证据引用、
授权范围读取、`expectedRevision` 乐观并发、`mutationId` 幂等、单写入者
原子提交、持久化与 fail-closed 恢复。

L6.1 不负责发现/排序/P7 Provider（L6.2）、IR/Validator/Resolver 主体与
依赖解析（L6.3）、L4 执行/P6 桥/Adapter（L6.4）、自动试用与学习
（L6.5）、端到端真实游戏验收（L6.6）。Registry 不选择 Agent 应使用的
Skill，不自动发布、不自动试用、不自动删除被引用内容。

### L6.1 Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens`。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出（L6.1 开始时） |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `1b8924fe3380bd05c71dc36246b37d9180d7f05e` |
| `git log -8 --oneline` | `1b8924f`、`1ceceb8`、`5a646b3`、`ea02fbf`、`5a92b1f`、`6353f34`、`f4ecb3d`、`06989df` |
| `git diff --stat` | 无输出 |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| `npm exec -- tsc --version` | `Version 5.9.3` |
| `npm ls --workspaces --depth=0` | 两个 workspace link；Core 解析 capabilities `deduped` |
| 根 lock | 仅 `package-lock.json` 被跟踪 |
| L6.0 台账 | `Complete`，A--F 均有证据；F 提交 `1b8924f` |
| ADR 0019 | `Proposed`，内容与 L6.0 实际状态一致 |
| 现有 capabilities | `package.json`、`tsconfig.json`、`src/contracts/index.ts`、`src/index.ts`、`test/contracts.test.ts`、README |
| 现有存储约定 | Core 使用“临时文件 + `writeFile` + `rename`”与 `open`/`handle.sync` 的原子文件写入模式；L6.1 不导入 Core，仅复用同一模式的最小实现 |

### L6.1 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L6.1-A | 基线门禁、规范核对、设计固化、台账建立 | Complete |
| L6.1-B | 领域模型、SkillRef 运行时校验、canonicalization 与 contentHash | Complete（R3 两轴 PASS；`d317e23`） |
| L6.1-C | Store seam、内存/文件后端、schema、原子提交、恢复一致性 | Complete（R5 两轴 PASS；`4992aaf`） |
| L6.1-D | Registry 精确读取、可信 base 注册、派生候选、证据引用、revision 与 mutation 幂等 | Complete（R3 两轴 PASS；`4c2d103`） |
| L6.1-E | 发布、默认指针、生命周期（deprecate/disable/revoke）、多源 lineage、locked-closure 门禁 | Complete（R4 Standards / R3 Spec PASS；`e926df4`） |
| L6.1-F | 独立进程 E3 恢复、损坏/未知 schema 验收、覆盖率、README、最终 Review 与文档提交 | Complete（R2 两轴 PASS；`47fcf13` + 文档提交） |

每个批次：实现 → 定向测试 → `tdd` 核对 → `code-review` → 适用时
`codebase-design` → 修复 → 重跑受影响测试与 Review → 显式路径提交。
代码批次单独提交；`docs/` 与 README 按用户指示在 L6.1 完成后一次性提交。

### L6.1 Design Record（实施前固定）

**公开入口与文件落点**：`packages/capabilities/src/registry/**` 与
`src/storage/**`。`package.json` 增加 `./registry` 公共入口与
`./registry/*`、`./storage/*` 内部 seam；`./contracts` 的 L6.0 语义不变。
Registry facade 是唯一公共业务入口；Store 是内部持久化 seam，不是公共
Manager。

**领域记录**：`SkillDefinition`、`BaseRegistration`、`CandidateRevision`、
`SkillRelease`、`LifecycleRecord`、`LineageRecord`、`ValidationRecord`、
`TrialRecord`、`UsageRecord`。候选状态、发布状态、证据状态、可用性分别
表达；不合并成单一枚举。

**contentHash（canonicalization v1）**：

- 白名单 semantic projection：`canonicalizationVersion`、
  `contentSchemaVersion`、`kind`、`namespace`、`skillId`、`version`、
  `gameVersionRequirement`、`description`、`inputContract`、
  `outputContract`、`execution`、`dependencyRefs`、`lineage`。
- 定义输入拒绝未知字段；影响语义、兼容、执行、依赖或来源的字段变化必须
  产生新 hash。
- 对象 key 按 Unicode code point 排序；数组保留声明顺序；字符串按原样
  UTF-8，不 trim、不改大小写、不做 Unicode 归一化；数字只接受有限
  JSON number，并拒绝 `-0` 以避免与 `0` 静默折叠；拒绝 `undefined`、
  函数、symbol、bigint、循环引用、非 plain object 与稀疏数组；base 定义
  缺省 `lineage` 固定规范化为 `null`。
- 定义按 `kind` 区分为可辨识联合：`base` 使用基础执行合同且不得带
  lineage；`derived` 使用内嵌 artifact 且必须声明至少一个精确 lineage
  来源。候选修订的 validation/trial 关联由 `CandidateView` 按
  `contentHash` 精确派生，不写入不可变的 `CandidateRevision`。
- 外部派生产物首期以内嵌 `execution.artifact.content` 字符串进入定义与
  hash，不保存未经验证的路径；按路径读取外部文件不属于 L6.1。
- SHA-256，输出 `sha256:<64 位小写 hex>`；摘要 envelope 含
  `canonicalizationVersion`，规则升级可识别。

**SkillRef**：四字段精确引用；`namespace`、`skillId`、`version` 为非空
字符串且不得含控制字符，其中 `version` 不得为 `latest`；`contentHash`
必须匹配 `sha256:<64 位小写 hex>`；任何依赖、来源、发布与证据绑定使用
四字段完整匹配。

**持久化**：单一版本化快照文件，envelope 含 `schemaVersion` 与
`stateHash`；提交先校验完整新状态与按聚合的 `expectedAggregates`
（全局 registryRevision 只做审计顺序，不制造无关冲突），再构造
临时文件 → `handle.sync` → 原子 rename；覆盖失败返回
`commitState:"unknown"`，其余 staging 失败为 `not_committed`；close 先
排空在途提交再释放锁。启动时校验 schema、stateHash、
定义 hash 与记录引用。进程级单写入者通过锁文件实现；任何已存在锁一律
fail closed，不自动回收 stale lock（普通文件操作无法无竞态地删除指定
锁），需人工确认无写入者后移除；同进程提交串行化；不支持多进程并发写入
并在 README/台账声明。目录元数据 flush 因 Node/Windows 无可靠目录 fsync
而未实现，已在 file-store 模块说明中记录。损坏、未知 schema、部分引用
不一致一律 fail closed，不当作空 Registry，不自动清空。Store 同时提供
同一快照内的 mutation receipt 读取；receipt result 必须指向已提交记录且
ref/mutationId 一致；`parseRegistryState` 校验 lifecycle 顺序、各对象
ref 一致性，并用 null-prototype map 防止 `__proto__` 键静默丢失。

**Revision**：每个 `namespace + skillId` 聚合有单调 `aggregateRevision`，
用于 `expectedRevision`；候选修订号、发布修订号、Skill version、package
version 分开；另有全局 `registryRevision` 仅用于审计顺序，不参与冲突。

**Mutation 幂等**：幂等键为 `actorId + mutationId`（可信 context 提供
actor）；请求指纹为规范化 operation + payload 的 SHA-256；相同键同指纹
返回原结果，不同指纹报 `mutation_conflict`；receipt、业务记录、revision、
lifecycle 与默认指针同一快照原子提交；失败不产生可见 mutation。

**权限**：可信 `RegistryContext` 提供 `actorId`、`source`、
`permissions`、可选 `providerId` 与可读 namespace 范围；payload 自报的
actor/provider/status 一律不作为授权事实。base 注册要求
`registry.base.register` 且 `providerId` 存在；候选入口只接受
`derived`；发布、生命周期、证据分别需要对应权限。精确读取对已发布
release 或已登记 base 开放；没有 release/base 的 derived 定义只对
`registry.candidate.read` 或创建者可见，`listAuthorized` 使用同一过滤。

**发布门禁**：发布必须引用存在的精确候选/基础定义；validation 记录必须
绑定相同 contentHash 且至少一条 `passed`；派生发布还要求 trial 记录；
依赖非空时必须经注入的 locked-closure validation seam，seam 缺失、抛错
或 unavailable 返回 `dependency_validation_unavailable`，invalid 返回
`dependency_validation_failed`，不得绕过；空依赖集合视为闭包平凡有效，
不调用 seam，但仍有 validation/trial 门禁。同一精确 ref 只允许一个
release，重复发布返回 `release_conflict`。发布不重新解析依赖、不改写
定义。L6.1 的发布策略就是可信 context 的 `registry.publish` 权限；
`policyRef` 仅记录授权依据引用，不解析外部策略、不授予权限，细粒度
策略留给 L6.3/L6.4。revoke 需要 lifecycle 权限；若 context 提供
providerId，必须与 registration 的 provider 一致；无 providerId 的
受信生命周期主体按管理员策略处理。deprecate/disable/revoke 只追加
lifecycle，不删除 release 或定义；disable 在没有 release 时可停用
registration。locked-closure seam 当前只携带精确 root/deps/version
requirement，候选 artifact 内容校验留待 L6.3 扩展。

**默认指针**：只用于显式根选择查询，不进入依赖锁；发布成功原子更新；
deprecate/disable 时可从默认指针移除，但保留精确读取与历史。

**错误模型**：稳定 `code` + 对象/字段定位 + `retryable` +
`mutationId` + expected/actual revision + `commitState`
（`not_committed` / `committed` / `unknown`）；未知提交状态必须保留原
mutationId 供查询，不允许简单换 ID 重试。

### L6.1 TDD and Review Skills

`tdd` skill 在 L6.1 开始时加载；测试按 Registry 公共 API、Store 注入 seam
与 contentHash 纯函数设计。B--F 的测试在实现后立即运行并记录真实退出码；
部分批次未保留独立的 red 运行记录，因此不声称所有批次都有 red 证据。
每批次实际执行 `code-review` 两轴；`codebase-design` 在 F 对最终
Registry/Store 设计执行；`differential-review` 未安装，按规则记录为
Not Run（见 L6.1 Issues）。

### L6.1 Test Seams

| Seam | 能发现 | 不能据此声称 |
|---|---|---|
| `Registry` 公共 API | 权限分权、候选不可变、发布门禁、幂等、冲突、原子语义 | 真实游戏执行、依赖解析、Adapter 可用性 |
| 注入的 `RegistryStore`（内存/文件） | 提交边界、恢复校验、损坏 fail-closed | 多进程并发安全、分布式事务 |
| `computeContentHash` 纯函数 | canonicalization 稳定性、语义字段覆盖、非法值拒绝 | 内容语义正确、IR 有效性 |
| 独立进程重启脚本 | E3 持久化恢复 | E4/E5 真实游戏或模型行为 |

### L6.1 Acceptance Mapping

| 验收 | 覆盖批次 |
|---|---|
| V61-01 前置完成 | A（已完成） |
| V61-02/03 不可变内容与 canonicalization | B |
| V61-04 精确身份 | B（key 区分）+ D（冲突拒绝） |
| V61-05/06 基础注册可信与 binding 分离 | D（结构）+ 记录 L6.1-002（无调用入口，运行时证据留 L6.4） |
| V61-07/08 候选修订与 base/derived 分权 | D |
| V61-09/10 lineage 与证据引用 | D（记录与精确绑定）+ E（发布绑定/多源发布路径） |
| V61-11/12/13/14 发布、门禁、生命周期、原子发布 | E |
| V61-15/16/17/18 幂等、冲突、stale revision、单写入者 | D/E |
| V61-19/20 持久化恢复与损坏 fail-closed | C/F |
| V61-21/22 无 MindRuntime/Core/游戏 SDK 依赖 | B--F（依赖扫描） |
| V61-23 类型与覆盖率 | F（类型/覆盖率已记录；例外已于 2026-11-17 获用户批准，见 L6.1-003） |
| V61-24 README/台账 | F |
| V61-25 Review | 每批次 `code-review` + F `codebase-design`；differential Not Run |
| V61-26 显式提交 | 每批次 |

### L6.1 Progress Log

| 批次 | 实际修改 | 测试/检查 | Review | 提交 |
|---|---|---|---|---|
| L6.1-A | 基线核对；台账建立 L6.1 范围、批次、设计与接缝 | 基线命令组见上表 | 随最终文档 Review | 文档随最终文档提交 |
| L6.1-B | `src/registry/{types,errors,identity,content-hash,index}.ts`、`test/{helpers,registry-identity,content-hash}.test.ts`、`package.json` exports、台账 L6.1 设计 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 47 tests 全 pass；定向覆盖率行/分支/函数 100%；独立 Python 向量 `sha256:e2896...55b3`；无 Core/游戏 SDK 导入 | R1 两轴 CHANGES REQUESTED；R2 Standards CHANGES REQUESTED、Spec PASS；R3 两轴 PASS | `d317e23` |
| L6.1-C | `src/storage/{store,validate-state,memory-store,file-store}.ts`、`test/registry-store.test.ts`、`package.json` `./storage/*` 导出、台账设计修正 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 69 tests 全 pass；真实临时目录的持久化/损坏/锁/并发/close 排空/原子失败用例；定向覆盖率：`validate-state.ts` 行 100% / 分支 99.13% / 函数 100%，`memory-store.ts` 100%，`store.ts` 100%，`file-store.ts` 行 94.40% / 分支 90.70%；整体行 99.35% / 分支 98.17%（锁初始化写失败与临时文件 staging 失败两条 OS 防御分支不可稳定注入） | R1/R2/R3/R4 均经 CHANGES REQUESTED → 修复；R5 两轴 PASS | `4992aaf` |
| L6.1-D | `src/registry/{types,registry,index}.ts`、`test/registry.test.ts`、`src/storage/validate-state.ts`（候选记录不可变调整）、`test/registry-store.test.ts` | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 88 tests 全 pass；真实内存 Store 的注册/候选/证据/并发/幂等/可见性/close-drain 用例；`registry.ts` 行 98.99% / 分支 92.61% / 函数 94.94%，整体行 99.24% / 分支 96.77%（usage 成功路径待 E 的 release；candidate 缺失定义防御分支不可达） | R1/R2 CHANGES REQUESTED → 修复；R3 两轴 PASS | 提交见下 |
| L6.1-E | `src/registry/{types,registry,index}.ts`、`test/registry.test.ts`、台账发布门禁/策略说明 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 95 tests 全 pass；base/candidate 发布、evidence/closure 门禁、默认指针、deprecate/disable/revoke、usage 成功与 mismatch、重复发布与回放、多版本 revoke 指针、base disable 用例；`registry.ts` 行 99.40% / 分支 94.63% / 函数 97.06%，整体行 99.38% / 分支 97.00%（candidate 缺失定义与已 revoke release 循环为防御分支） | R1 两轴 CHANGES REQUESTED；R2 Standards PASS、Spec CHANGES REQUESTED（证据测试）→ 修复；R3 Spec PASS、Standards CHANGES REQUESTED（requirement 断言）→ 修复；R4 Standards PASS | 提交见下 |
| L6.1-F | `test/registry-recovery.test.ts`、`packages/capabilities/README.md`、台账最终校准 | `npm run typecheck`（根）exit 0；`npm test`（根）capabilities 96 pass + Core 1702 pass；`node scripts/verify-capabilities-package.mjs` exit 0；E3 两个独立 Node 进程（writer/reader）恢复定义 hash、base/candidate release、默认指针、lineage、validation/trial/usage、lifecycle 与 receipt；覆盖率整体行 99.38% / 分支 97.99% / 函数 95.73%（file-store 锁写入失败/staging 失败与 registry 3 条防御分支为不可稳定注入例外，已由用户批准） | R1 Standards PASS / Spec CHANGES REQUESTED；R2 两轴 PASS；codebase-design PASS | `47fcf13` + 文档提交 |

### L6.1-B Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；B 代码、测试、manifest、台账 | CHANGES REQUESTED（1 项 hard：lineage 顺序测试基线错误；另 7 项判断项） | 修正 `multiSourceHash` 基线；移除 `./storage/*` 死导出；收紧 `registry/index.ts` 公共导出；拆分测试 helper 去重；记录 `-0` 规则；用 `DEFINITION_SEMANTIC_FIELDS` 消除字段列表三处重复 |
| R1 | `code-review` | Spec；L6.1 L2、§4 canonicalization、V61-02/03/04 | CHANGES REQUESTED（V61-04 证据映射、derived lineage 类型、schema 校验、未要求限制） | 将 V61-04 映射拆为 B（key 区分）+ D（冲突拒绝）；`SkillDefinitionInput` 按 kind 使用可辨识联合；`contentHashOfDefinition` 校验 `contentSchemaVersion`；移除 256 字符限制并把 `latest` 限定到 `version`；`CandidateView` 增加按 contentHash 派生的证据引用 |
| R2 | `code-review` | Standards；复核 R1 修复与完整 B diff | CHANGES REQUESTED（2 项测试变异不纯、1 项投影循环重复） | 修正 description whitespace 与 dependency-hash 变异；合并 `semanticProjection`/`definitionToInput` 为 `pickSemanticFields` |
| R2 | `code-review` | Spec；复核 R1 修复 | PASS（2 项非阻塞：restore/delete 未实现、数组附加属性严格性） | 收紧 `readArray`：拒绝稀疏、非索引属性与 symbol；restore/enable 与物理删除按本批范围不提供并记录 |
| R3 | `code-review` | Standards + Spec；复核 R2 修复与完整 B diff | 两轴 PASS（无阻塞发现；3 项非阻塞判断项） | 确认测试变异纯度、投影去重、`readArray` 严格性；记录 restore/delete 与 `definitionToInput` 判断项 |
| R3 | `code-review` | Spec；复核 R2 修复与完整 B diff | PASS | 见上 |

L6.1-B 提交：`d317e23 feat(capabilities): define registry identity and
content hashing`（仅 9 个代码/测试/manifest 文件；台账随最终文档提交）。

L2 的“记录之间引用一致性检查”不在 B 建立空实现，按设计归入 C 的
store/recovery 校验与 D/E 的写入边界；此处只登记归属，不声称已完成。
`LifecycleOperation` 只覆盖本阶段实际提供的 register / candidate /
publish / deprecate / disable / revoke；restore/enable 与物理 delete
不在 L6.1 公共操作范围（delete 首期明确不提供），不建立未使用的字面量。

### L6.1-F Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；E3 恢复、README、台账 | PASS（2 项非阻塞：receipt 断言自引用、README 示例导入/close） | 修正 E3 receipt 断言为写入方 release + lifecycle id；README 移除未用导入并补 close |
| R1 | `code-review` | Spec；§12 F、§14、§18、V61 | CHANGES REQUESTED（缺 codebase-design 记录、differential 未记录、V61-06、覆盖率例外审批、README 措辞） | 执行 codebase-design；记录 differential Not Run；记录 V61-06 结构化限制；台账明确覆盖率例外待批准；README 改为“已实现并通过批次验证” |
| R1 | `codebase-design` | Registry facade、Store seam、依赖方向、抽象必要性 | PASS（1 项非阻塞建议：输入解析可拆出以降低 divergent change） | 保留单一 facade 与双 Store 适配器；输入解析拆分不在本阶段范围，记录为后续可选重构 |
| R2 | `code-review` | Standards；复核 R1 修复与最终 F diff | PASS（2 项非阻塞：R2 行待填、记录顺序） | 确认 E3 receipt 断言独立、README 与台账无过度声明；填 R2 行 |
| R2 | `code-review` | Spec；复核 R1 修复、§18/V61 | PASS（无阻塞发现） | 确认 codebase-design、differential Not Run、V61-06、覆盖率例外待批准均如实记录；用户随后批准例外 |

### L6.1 Completion

```text
L6.1 Completion
- A Baseline and Design: Complete
- B Identity, Definition and Content Hash: Complete（d317e23）
- C Store, Persistence and Recovery: Complete（4992aaf）
- D Registry Read/Write, Candidate, Evidence, Idempotency: Complete（4c2d103）
- E Publish, Default Pointer, Lifecycle and Closure Gate: Complete（e926df4）
- F E3 Recovery, README and Final Acceptance: Complete（47fcf13 + 文档提交）

Evidence:
- Registry API、候选不可变、lineage、evidence、publish/lifecycle：E1
- 真实文件 Store、原子提交、lock、corrupt/schema fail-closed：E1
- 独立进程重启恢复（writer/reader）：E3
- 根 typecheck、root tests（96 capabilities + 1702 Core）、消费者脚本：PASS
- Coverage: lines 99.38%, branches 97.99%, functions 95.73%；
  documented exceptions approved by the user on 2026-11-17
- Reviews: code-review two axes per batch；codebase-design PASS in F；
  differential-review Not Run（unavailable，L6.1-001）

Not included:
- L6.2 Discovery / P7 Provider
- L6.3 IR / Validator / Resolver
- L6.4 L4 / P6 / Adapter execution wiring
- L6.5 Evolution / automatic trial and learning
- L6.6 End-to-end real game acceptance
```

L6.2 交接：精确 `SkillRef` 读取、已发布版本目录、授权范围内候选/base
列表、namespace/kind/version 元数据、deprecate/disable/revoke 状态、
内容摘要与验证证据引用、仅用于根选择的默认发布指针。L6.2 不得重新
实现 Registry、内容哈希、候选修订、发布或持久化。

### L6.1-E Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；发布/生命周期/usage 实现 | CHANGES REQUESTED（revoke 过度清除默认指针、base 发布未查 registration 状态、closure 隐式 any、别名重复、failed trial 过门） | 默认指针仅在指向被撤销 release 时删除；base 发布要求 registration 为 registered；加 `LockedClosureValidation` 注解；移除 `RevokeRegistrationInput` 别名；要求 observed trial |
| R1 | `code-review` | Spec；§9.1--9.4、§5.2、§12.2 D/E | CHANGES REQUESTED（policyRef 未评估、failed/inconclusive trial、base disable、failed validation 进入 release、lifecycle evidence 缺 trial） | 记录 L6.1 策略=可信 publish 权限、policyRef 仅审计引用；trial 要求 observed；disable 支持 registration fallback；release 只引用 passed validation；lifecycle evidenceRefs 含 trial；closure 未知状态 fail closed |
| R2 | `code-review` | Standards；复核 R1 修复与完整 E diff | PASS（3 项非阻塞：validator 字段健壮性、冗余条件、closure requirement 断言） | 增加 validator 已知状态字段校验；补 closure 输入 requirement 断言；冗余条件保留用于类型收窄 |
| R2 | `code-review` | Spec；复核 R1 修复与 §9 | CHANGES REQUESTED（证据：publish 权限拒绝、failed validation、lifecycle trial evidence 未测试） | 补三项负向/证据测试；validator 返回已知状态但缺字段时 fail closed 为 `dependency_validation_unavailable` |
| R3 | `code-review` | Standards；复核 R2 修复与最终 E diff | CHANGES REQUESTED（closure 测试未断言 gameVersionRequirement） | 补独立字面量断言；表格超宽为格式项 |
| R3 | `code-review` | Spec；复核 R2 证据测试与 §9 | PASS（2 项非阻塞：表格格式、空字符串 reason/diagnostics） | 证据测试齐全；空字符串仍由非空校验约束，reason/diagnostics 允许空串仅作诊断 |
| R4 | `code-review` | Standards；复核 requirement 断言 | PASS（无阻塞发现） | 确认独立字面量断言且无新问题 |

### L6.1-D Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；Registry facade、可信边界、幂等/并发、可见性 | CHANGES REQUESTED（候选身份未对齐、空候选 `Math.max`、getMutation 未查 durable receipt、注释、输入校验） | revise 增加 namespace/skillId 对齐；空候选不产生 candidateRevision；getMutation 回退 Store；更新注释；scope boolean 与 identifier 校验 |
| R1 | `code-review` | Spec；§5.2--5.4、§6.1--6.3、§7.1--7.2、§12 | CHANGES REQUESTED（revise 身份校验、候选修订被原地改写、重复 create、候选存在性泄漏、lineage/evidence 测试缺口） | 候选记录移除可写 `status`，`CandidateView.status` 由聚合 head 派生；create 在已有 head 时要求 revise；越权候选读取统一 not_found；lineage 多源 deepEqual 与 evidence 重复引用测试；证据引用去重 |
| R2 | `code-review` | Standards；复核 R1 修复与完整 D diff | CHANGES REQUESTED（`CandidateStatus` 未使用导入；close 未排空写队列） | 删除导入；close 进入同一串行队列并补 drain 测试；记录旧快照 status 字段 fail-closed 的 schema 说明 |
| R2 | `code-review` | Spec；复核 R1 修复与 §5--§7 | PASS（1 项非阻塞：旧快照 status 字段） | 台账记录：移除 `CandidateRevision.status` 后，含该字段的旧快照按未知字段 fail closed；当前无已发布持久数据，schemaVersion 保持 1 |
| R3 | `code-review` | Standards；复核 R2 修复与最终 D diff | PASS（无阻塞发现；台账计数待更新） | 确认导入清理、close 排空、旧快照 fail-closed 记录；更新台账 |
| R3 | `code-review` | Spec；复核 R2 修复 | PASS（无阻塞发现） | 确认 close-drain 与不可变候选无回归；usage 成功路径仍待 E |

### L6.1-C Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；Store、锁、原子提交、恢复 | CHANGES REQUESTED（锁写入失败泄漏、无同进程串行化、lifecycle ref/顺序、原型键、重复常量） | 锁创建后写入失败时关闭并删除；提交串行化；补 lifecycle ref/顺序检查；null-prototype map；共享 `CONTENT_HASH_PATTERN` |
| R1 | `code-review` | Spec；L6.1 §7.3--7.4、§8、§10、§12 | CHANGES REQUESTED（锁 TOCTOU、commit 未校验状态/CAS、schema 检查顺序、父目录 flush 未记录） | stale lock 改为 fail closed 并记录人工清理；commit 校验完整状态、要求 `expectedRegistryRevision` 且 revision 必须前进；读取 mutation receipt；schema 优先于未知字段；目录 flush 限制写入模块说明与台账 |
| R2 | `code-review` | Standards；复核 R1 修复与完整 C diff | CHANGES REQUESTED（memory/file 契约不一致、envelope schema 类型分类、少数非阻塞项） | memory store 补齐 options 校验、按聚合 CAS、revision 前进与 close 排空；移除未使用的 initialState；envelope 缺失/非数字 schema 归为 corrupt |
| R2 | `code-review` | Spec；L6.1 §7.1/§7.4/§8.2/§8.4/§10 | CHANGES REQUESTED（CAS 粒度、close/commit 竞态、receipt 结果未对账、rename 未知状态） | Store CAS 改为 `expectedAggregates`；close 排空写队列；receipt result 结构化为 `ref + recordIds` 并校验记录/ref/mutationId；rename 失败返回 `commitState:"unknown"` |
| R3 | `code-review` | Standards；复核 R2 修复与完整 C diff | CHANGES REQUESTED（仅 1 项阻塞：file-store 顶部契约注释仍写 expected registry revision）+ 非阻塞项 | 修正注释；移除未使用类型导入；补 per-aggregate 独立性、memory close 排空与 readMutation 校验测试 |
| R3 | `code-review` | Spec；L6.1 §7.1/§7.4/§8.2/§8.4/§10 | PASS（3 项非阻塞：memory 校验、未声明聚合、unknown 后内存状态） | 提取共享 `assertCommitAllowed`；拒绝未声明/回退/移除的聚合变更；unknown rename 后关闭 store 并释放锁；memory 校验对齐 |
| R4 | `code-review` | Standards；复核 R3 修复与完整 C diff | PASS | 注释、共享 commit 断言、memory 对齐、unknown rename 关闭、独立性/回退/移除测试均核实 |
| R4 | `code-review` | Spec；复核 R3 修复与 §7.1 独立性 | CHANGES REQUESTED（独立性测试未真正推进聚合；lineage 空来源） | 测试改为 base 1→2 且仅声明 base；`parseLineage` 拒绝空 sources 并补用例 |
| R5 | `code-review` | Standards + Spec；复核 R4 修复与最终 C diff | 两轴 PASS（无阻塞发现；台账状态待更新为已处理） | 确认独立性测试真实、空来源拒绝、无回归；R5 后提交 |

L6.1-C 提交：`4992aaf feat(capabilities): persist registry state with
fail-closed recovery`（仅 `package.json`、`identity.ts`、`src/storage/**`
与 `test/registry-store.test.ts`；台账随最终文档提交）。

L6.1-D 的候选记录调整：`CandidateRevision` 移除可写 `status`，
`CandidateView.status` 由聚合 head 派生；因此含旧 `status` 字段的 C 期
快照会按未知字段 fail closed。当前没有已发布的持久数据，
`STORE_SCHEMA_VERSION` 保持 1，不声称存在需要迁移的生产快照。

## L6.2 Discovery and Version Filtering

执行依据：
`ops/cability-system/ludens-l6-2-discovery-version-filtering-implementation-guide-zh.md`
（本地 `ops/` 被忽略，不作为仓内交付）。本小节是 L6.2 的唯一进度、
设计与证据入口；其他文档不得维护另一套完成状态。

### L6.2 Scope

L6.2 在 `@ludens/capabilities` 内提供唯一内聚 `SkillDiscovery` facade：
按授权范围发现、搜索、分页列出和精确读取已登记 base 与已发布/授权
visible derived Skill；使用可信 `actualGameVersion` 与 L6.0
`matchGameVersion` 给出 compatible/incompatible/unknown 事实；通过
Core 侧 P7 `CapabilityProvider` 包装投影为现有 `search`/`list`/`read`
接缝。

L6.2 不负责注册/发布/持久化（L6.1）、IR/Validator/Resolver（L6.3）、
P6/L4/Adapter 执行桥与真实游戏版本来源（L6.4）、自动试用/演进
（L6.5）、端到端真实游戏验收（L6.6）。Discovery 不选择目标、方法或
资源投入，不自动调用、发布或修订任何 Skill。

### L6.2 Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens`。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出（L6.2 开始时） |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `92f5b204a42e14dccfa92b1d2f8b3efd69d630ae` |
| `git log -10 --oneline` | `92f5b20`、`47fcf13`、`e926df4`、`4c2d103`、`4992aaf`、`d317e23`、`1b8924f`、`1ceceb8`、`5a646b3`、`ea02fbf` |
| `git diff --stat` | 无输出 |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| `npm exec -- tsc --version` | `Version 5.9.3` |
| `npm ls --workspaces --depth=0` | 两个 workspace link；Core 解析 capabilities `deduped` |
| L6.0 状态 | `Complete` |
| L6.1 状态 | `Complete`（`47fcf13` + 文档提交） |
| ADR 0019 状态 | `Proposed`；Decision 2.2/2.3、Existing L7 Constraints 与当前代码一致 |
| 本地 L6 总指南 | 可读：`ops/cability-system/ludens-l6-capability-system-development-zh.md`（§19.3、§20） |
| 本地 L6.2 专项手册 | 可读：`ops/cability-system/ludens-l6-2-discovery-version-filtering-implementation-guide-zh.md` |
| 本地 L6.0 playbook | 可读：`ops/cability-system/ludens-l6-0-implementation-playbook-zh.md` |

前置门禁成立：L6.0 与 L6.1 均为 `Complete`，工作树干净，未发现其他
贡献者的未提交改动。

### L6.2 Design Record（实施前固定）

**公开入口**：`@ludens/capabilities/discovery` 暴露
`createSkillDiscovery`、`SkillDiscovery`、`SkillDiscoveryContext`、
`SkillDiscoveryQuery`、`SkillDiscoveryListInput`、`SkillDiscoveryPage`、
`SkillDiscoveryItem`、`SkillDiscoveryDocument`、`SkillDiscoveryIssue`、
`SkillDiscoveryError`。`./discovery/*` 与 `./registry/*` 一样仅作为内部
seam。不新建第二个 package，不拆分多个公共 Manager。

**可信上下文**：`SkillDiscoveryContext` 由 Core composition 构造，包含
`registryContext: RegistryContext`、可选 `actualGameVersion: GameVersion`、
可选 `namespaceScope: readonly string[]`。查询/列表/读取输入不得提供
actorId、permissions、providerId、actualGameVersion 或 adapter identity。
`actualGameVersion` 缺失时全部匹配结果为
`unknown / actual_version_unavailable`；不从 `gameId` 推断 scheme。

**目录投影**：每次调用从 Registry 公共 API 重建，不使用 RegistryStore/
RegistryState，不持久化、不缓存为事实源。步骤：`listAuthorized`
（授权摘要）→ 有界并发 `getExact` hydration（release/base/lifecycle/
默认指针/owner）→ 可选 `getCandidate`（候选 head、status、createdBy、
lineage/evidence）。hydration 并发与摘要数量有界；超限返回
`catalog_limit_exceeded`，读取失败记录 issue 并 partial，不伪装空目录。

**默认可见性**：已登记 base 与 active release 进入普通结果；未发布
derived 仅在 `includeCandidates` 且 Registry 授权（
`registry.candidate.read` 或创建者）时可见；superseded candidate 不作为
当前候选投影；deprecated/disabled/revoked 默认排除；管理/诊断通过
`includeInactive` 显式查看。精确读取仍遵循 Registry 历史可追溯权限。

**排序**：list 按 namespace、skillId、version、contentHash 的 Unicode
code point 稳定排序。search 先按匹配等级（skillId 精确、namespace
精确、description 完整 token、其他稳定字段），同分按同一稳定键排序。
不引入 embedding、向量检索、LLM rerank 或使用次数推荐。定义没有 tags
时不伪造 tags。

**版本过滤**：复用 L6.0 `matchGameVersion`；compatible/incompatible/
unknown 分别保留。`compatible_only`、`compatible_or_unknown`、`all`
三种模式；Agent-facing 默认 `compatible_or_unknown`。compatible 不代表
实现已安装或可执行；L6.2 无可信 binding/工具证明时 availability 保持
`unknown`，incompatible 强制 `unavailable`。

**游标**：`sdcur_` + base64url JSON，绑定 schema version（L2-C 起为
`v: 2`，filters 增加 compatibility）、search/list kind、normalized
filters、access scope digest、actualGameVersion digest、catalog
fingerprint、排序版本与 offset。续页重新构造目录并比较 fingerprint；
查询/过滤/访问范围不匹配为 `invalid_input`，目录或可信版本变化为
`stale_cursor`。游标不授予权限、不包含 actorId/权限原文或私有候选
内容，长度有界；partial 页不发放 nextCursor。编码侧同样比较
`maxCursorChars`：超限时不发放 cursor 并标记 `truncated`，不会产生自身
解码器拒绝的游标。

**兼容性过滤**：`compatible_only` 仅保留 compatible；
`compatible_or_unknown` 保留 compatible 与 unknown（默认）；
`all` 保留三态供诊断。过滤在目录投影之后、搜索排序与分页之前执行；
incompatible 永远不进入默认结果，unknown 永远不被当作 compatible。
模式与可信版本均绑定 cursor：模式变化为 `invalid_input`，版本变化为
`stale_cursor`。查询参数不能提供 `actualGameVersion`（未知键拒绝）。

**精确读取**：`read(ref)` 四字段精确读取，不接受 `latest`，缺少
version/contentHash 不回退默认 release。返回 definition 摘要、kind、
gameVersionRequirement、当前 compatibility、release/candidate 状态、
lineage/evidence 引用、owner/provenance 与稳定 document identity；长
说明在 content 中有界截断，但身份、状态与证据字段完整保留。可信
`namespaceScope` 同样约束读取：范围外 namespace 返回 `null`，不暴露
定义是否存在。`createdAt` 在无 release/candidate 记录或时间戳非法时
省略，不伪造 1970。若 `listAuthorized` 已报告某候选修订可见、随后
`getCandidate` 返回 `not_found`，视为读取代际变化并按
`record_changed_during_read` fail closed，不解释为“无候选”。

**目录一致性修订**（L2-B R1 后经用户批准的最小 Registry 只读 seam）：
`SkillRegistry` 增加 `getCatalogRevision(context)`。它要求
`registry.read`，返回已提交状态的单调 `registryRevision`；每次成功
mutation 前进。Discovery 在 hydration 前后各读取一次，值不同即
`catalog_changed` + partial，且不发放 cursor。revision 是全局值：
无关 namespace 的 mutation 也可能使一个受限页保守地变为 partial，
但不泄露 mutation 内容或凭证。该 seam 不是事务句柄，也不改变任何写入
语义；跨包 API 变更由 L2-E `codebase-design` 审查。`catalog_changed`
放在 issue 列表首位，避免被 16 条上限丢弃；空目录只有
`catalog_changed` 时返回 partial 空页，不误报为读取失败。

**候选 head 授权修正**：`listAuthorized` 原先在任一候选可见时报告
全局最高 candidateRevision，可能把其他主体的私有修订暴露给调用方，
并导致其后续 `getCandidate` 必然 `not_found`。现改为只报告调用方
可读的最高修订（`registry.candidate.read` 或无该权限时仅
`createdBy === actorId`）；发现层对真正的 `getCandidate` `not_found`
仍按 `record_changed_during_read` fail closed。

**Owner/provenance**：`SkillDiscoveryOwner` 分为 `registration`
（`registrationId`、`providerId`、`providerRegistrationRevision`、
`registeredBy`、`source`、`status`、声明式 `implementation` 身份）与
候选 `candidateOwnerId`/`candidateSource`。`status` 覆盖无 release 的
disabled/revoked base registration；`includeInactive` 时才进入普通
目录。implementation 身份只是 Registry 事实，不证明已安装、已授权或
可执行。

**边界校验**：Discovery 对可信 context、limits 与 query/list 输入拒绝
未知字段，避免拼写错误静默放宽范围；Registry context 复用 Registry
的 plain-object/array/权限词汇校验。游标 JSON 同样拒绝未知字段。

**P7 Provider（L2-D）**：`createSkillCapabilityProvider` 位于
`packages/core/src/extensions/capability-provider.ts`，只消费
`@ludens/capabilities/discovery` 公共入口。`search`/`list`/`read`
分别映射 Discovery 同名方法；默认 compatibility 为
`compatible_or_unknown`，可由可信组合显式改为 `all` 作诊断。
descriptor `kind` 固定 `"skill"`，`ownerId`/`providerId` 均为 P7
Provider 身份（ADR），真实 Registry owner 放在详情 metadata；
`usage.type="tool"` 的 `executionToolName` 只来自构造时可信注入的
字符串或 resolver，缺失时跳过该 descriptor 并返回
`execution_tool_unmapped` partial，不发明工具名。availability：
incompatible → `unavailable`；compatible/unknown → `unknown`（L6.2
无可信 binding/安装证明，不自动升级）。provider-local descriptor id
为 ref 的 SHA-256 前缀，documentRef 携带完整四字段身份的
`documentId`；为让 Core 解码 P7 回传的 document identity，
`@ludens/capabilities/discovery` 公开 `encodeSkillDocumentId` /
`decodeSkillDocumentId`。Provider 解码 namespaced document/reference
identity，拒绝 entry identity 与跨 provider identity；`latest` 读取
返回 `unsupported_operation`，锚点不匹配返回 `null`，不回退最新。
Discovery errors 映射到现有 `ExtensionError`/`ResourceIssue`；
cancellation 在调用前后检查并保留 `cancelled`。

**P7 映射**：Provider wrapper 位于
`packages/core/src/extensions/capability-provider.ts`。`kind: "skill"`；
base/derived 只进入详情内容/metadata，不写入 P7 kind；`usage.type:
"tool"` 的 `executionToolName` 只来自可信注入配置（字符串或映射函数），
不猜测；P7 `ownerId` 必须等于 Provider 身份（ADR Decision 2.2），Skill
真实 owner（BaseRegistration.providerId / CandidateRevision.createdBy）
只在详情 metadata 中表达，二者不混用；`documentRef` 锚定 version +
contentHash；`providerId` 由 Provider 身份提供。

**错误模型**：`SkillDiscoveryError` 使用 `invalid_input`、`not_found`、
`permission_denied`、`stale_cursor`、`catalog_changed`、
`catalog_limit_exceeded`、`record_changed_during_read`、
`read_unavailable`。Registry API 错误按语义映射并保留 cause；Core
wrapper 映射为现有 `ResourceIssue`/`ExtensionError`，不创建跨包统一
错误体系。

### L6.2 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L2-A | 基线门禁、规范核对、设计固化、台账建立 | Complete |
| L2-B | Discovery facade、目录投影、search/list/read、可见性、稳定排序、分页、目录 cursor、compatibility 事实与 version/access/catalog 绑定、`getCatalogRevision` 一致性检测、候选 head 授权修正 | Complete（R3 两轴 PASS；`784d51f`） |
| L2-C | 三种 compatibility 过滤模式（`compatible_only` / `compatible_or_unknown` / `all`）与默认策略；`actualGameVersion` 可信注入与三态过滤测试 | Complete（R1 两轴 PASS；`034632e`） |
| L2-D | Core P7 CapabilityProvider wrapper、descriptor/entry/reference 映射与定向测试；公开 document identity codec | Complete（R2 两轴 PASS；`44190c8`） |
| L2-E | 回归、README、操作手册、台账、code-review、codebase-design、L2-B/L2-C 非阻塞清理与交付 | Complete（final 两轴 PASS + R2 两轴 PASS；codebase-design PASS） |

每批次：实现 → 定向测试 → `tdd` 核对 → `code-review` → 适用时
`codebase-design` → 修复 → 重跑受影响测试与 Review → 显式路径提交。
代码批次单独提交；`docs/`、README 与台账按用户指示在 L6.2 完成后一次性
提交。

### L6.2 Test Seams

| Seam | 能发现 | 不能据此声称 |
|---|---|---|
| `SkillDiscovery` 公共 API + 真实 Registry 公共 API（内存 Store） | 授权可见性、排序、分页、cursor、精确读取、三态版本事实、目录一致性 | 真实工具已注册、执行可用、依赖闭包有效 |
| `matchGameVersion` 纯函数（L6.0） | 版本条件匹配与 unknown 语义 | 实际 Adapter 版本 scheme 来源 |
| `discovery/matching` 纯函数（`compareCodePoints` / `compareSkillRefs` / `searchRank`） | 稳定排序、精确匹配等级、空 token 查询 | 语义相关性或推荐质量 |
| `discovery/cursor` 编码/解码与 digest | 游标形状、过滤/访问/版本/目录绑定、长度上限 | 游标不可伪造（base64 可解码，安全性来自重校验） |
| `discovery/projection` document identity 编解码 | provider-local id 与四字段 SkillRef 的双向映射与非法值拒绝 | P7 namespaced identity（L2-D 覆盖） |
| `SkillRegistry.getCatalogRevision`（真实 Registry） | 多次读取之间是否发生目录 mutation；权限拒绝 | 原子快照或 mutation 内容 |
| Core `createSkillCapabilityProvider` 工厂 + 真实 `CapabilityProvider` 接口 | descriptor/entry/reference 映射、identity、availability、错误/取消 | 真实 Session composition 或 L6.4 执行桥 |
| Core `parseCapabilityPage` / `ResourceService` 真实路径 | descriptor 合法性、provider 聚合、cursor 包装、budget/timeout | 真实 Session composition 或 L6.4 执行桥 |
| 依赖方向扫描 | capabilities 无 Core import | 运行期无环（需构建/运行验证） |

### L6.2 Progress Log

| 批次 | 实际修改 | 测试/检查 | Review | 提交 |
|---|---|---|---|---|
| L2-A | 基线核对；台账建立 L6.2 范围、设计、批次与接缝 | 基线命令组见上表；L6.0/L6.1 Complete | 随批次 R1 | 文档随最终文档提交 |
| L2-B | 新增 `src/discovery/{types,errors,matching,cursor,projection,discovery,index}.ts`、`test/{discovery,discovery-cursor}.test.ts`、`test/discovery-helpers.ts`、`package.json` `./discovery` exports；Registry 增加 `getCatalogRevision` 只读 seam、候选 head 授权修正与定向测试 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 131 tests 全 pass；新 discovery 模块行/函数 100%、分支 ≥95.52%；R2 修复后复跑通过 | R1/R2 CHANGES REQUESTED → R3 两轴 PASS | `784d51f` |
| L2-C | `types.ts` 增加 `SkillCompatibilityMode`/三种模式与 query 字段；`cursor.ts` v2 filters 与校验；`discovery.ts` 默认 `compatible_or_unknown`、`filterByCompatibility`、模式校验；新增 `test/discovery-version-filter.test.ts`；更新既有测试默认语义 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 134 tests 全 pass；discovery 行/函数 100%、分支 ≥95.71% | R1 两轴 PASS | `034632e` |
| L2-D | 新增 `packages/core/src/extensions/capability-provider.ts` 与 `test/extensions/capability-provider.test.ts`；`extensions/index.ts` 导出；capabilities `discovery/index.ts` 公开 document identity codec；R1 后增加 projection-time provenance、严格 options、document identity echo 校验、artifact body metadata、skip issue 保留 | `npm run typecheck --workspace @ludens/core` exit 0；`npm test --workspace @ludens/core` 1713 tests 全 pass；provider 行/分支/函数 100% | R1/R2 两轴 PASS | `44190c8` |
| L2-E | discovery `input.ts` 收敛查询验证；`createSkillDiscovery`/actual version/namespace scope/namespace 长度拒绝未知或超限输入；cursor 编码侧限长；hydration 并发上限测试；README、操作手册与台账更新；L2-B/L2-C 非阻塞关键项处理，其余记录在“L2-E 待处理清理项” | 根 `npm run typecheck` exit 0；根 `npm test` capabilities 136 + Core 1713 全 pass；capabilities discovery 行/函数 100%、分支 ≥95.71%；provider 100/100/100；`node scripts/verify-capabilities-package.mjs` exit 0；依赖扫描 capabilities 无 Core import | codebase-design PASS；final + R2 两轴 PASS | `ee73616` + 文档提交 |

Coverage exception（V62-20）：本次修改的 `src/registry/registry.ts` 仍为
99.41% 行 / 95.81% 分支 / 99.03% 函数；未覆盖的 1318-1323、1940-1945、
2290-2291 是 L6.1 已记录的防御性存储损坏分支，其例外已于 2026-11-17
经用户批准，L6.2 未新增未覆盖分支。L2-D 的 `capability-provider.ts` 与
L6.2 discovery 模块均为行/函数 100%。

### L6.2-B Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；discovery 代码、tests、package.json、台账 | CHANGES REQUESTED（1 项 fail-open：context 未拒绝未知字段导致 typo 静默放宽可见性；1 项 speculative export；2 项测试 seam/重复 setup；另 8 项判断项） | `readRegistryContext` 增加 `assertKnownKeys` 并映射为 discovery 错误；移除未接线的 compatibility 导出；把 matching/cursor/projection 内部 seam 登记到本表；`discoveryWith`/`expectDiscoveryCode`/`findSummary` 收敛到 helpers；bundle `pageOf` 参数、Omit 复用 ListInput、`createdAt` 改可选、`discoveryIssue` 改 options、移除重复 `boundIssues`/冗余 partial、测试死分支 |
| R1 | `code-review` | Spec；§6--§7、§4.3、§7.5、L2-B 退出条件 | CHANGES REQUESTED（3 项：同页目录代际未检测；owner/provenance 不完整；`read` 未遵守 namespaceScope；另 candidate not_found 被当作缺失、createdAt 伪造 0、台账 pending） | 经用户批准增加 `getCatalogRevision` 只读 seam，hydration 前后比较并在变化时 partial/no cursor；owner 拆为 registration/candidate provenance 含声明式 implementation 身份；`read` 对范围外 namespace 返回 null；候选 `not_found`/身份漂移 fail closed 为 `record_changed_during_read`；`createdAt` 无记录时省略；更新台账批次范围 |
| R2 | `code-review` | Standards；复核 R1 修复与 L2-B diff | CHANGES REQUESTED（1 项 fail-open：外层 `options.context` 未拒绝未知字段；1 项测试名与断言矛盾；另 4 项判断项：context 校验重复、cursor 常量重复、全局 revision 未说明、`catalogChanged` 未使用、cursor 未知键） | 外层 context/limits/query 输入拒绝未知字段；Registry permission 词汇共享；cursor schema 常量导出复用；`getCatalogRevision` 记录全局语义；移除未用 `catalogChanged`；游标拒绝未知键；测试 helper `refKey` 收敛 |
| R2 | `code-review` | Spec；复核 R1 修复与 §6--§10、L2-B | CHANGES REQUESTED（3 项：base registration status 未投影；缺自主性负向测试；`listAuthorized` 报告不可见候选 head 导致泄漏与永久 partial；另空目录 + `catalog_changed` 误报失败） | owner 增加 registration `status` 并覆盖 disabled-without-release；新增 discovery 不改变 registry revision 的负向测试；将 `listAuthorized` 修为只报告调用方可读 head 并加 Registry 测试；`catalog_changed` 置顶且空目录只返回 partial 空页 |
| R3 | `code-review` | Standards；复核 R2 修复与最终 L2-B diff | PASS（无阻塞项；6 项非阻塞：顶层 options 未知键、两处校验重复、validator 落在 projection、测试 refs helper 重复、注释措辞、台账 header 滞后） | 记录为 L2-E 清理项；台账 header 在 L2-E 修正 |
| R3 | `code-review` | Spec；复核 R2 修复与 §7.5、§11 L2-B、§18 | PASS（无阻塞项；4 项非阻塞：read 无 revision 一致性检查、actualGameVersion 嵌套未知键、hydration 并发上限未断言、cursor 明文 namespaces） | 记录为 L2-E 加固项 |

L2-B 提交：`784d51f feat(capabilities): add skill discovery catalog and exact reads`（14 个代码/测试/manifest 文件；台账随最终文档提交）。

### L2-E 待处理清理项（来自 L2-B R3 非阻塞发现）

| 项 | 状态 |
|---|---|
| 1. `createSkillDiscovery` 顶层 options 拒绝未知键 | 完成 |
| 2. `actualGameVersion` 嵌套未知键；`readStringArray` 对齐 `readArray` | 完成 |
| 3. `cursor.ts` 复用 registry identity helper | 未做；记录为可接受重复（游标需要 discovery 错误语义，复用会引入错误翻译层） |
| 4. query/list/cursor 输入验证器移出 `projection.ts` | 完成：`discovery/input.ts` |
| 5. `itemKeys`/`refsOf` 复用一个 helper | 完成 |
| 6. `read` 的 revision 一致性检查 | 未做；在 README“已知限制”记录为非原子读取，未新增推测性并发处理 |
| 7. 断言 `maxHydrationConcurrency` 上限 | 完成：计数探针测试 |
| 8. cursor `filters.namespaces` 明文策略 | 确认只含调用方过滤与可信 scope 的交集，不含凭证/私有候选；README 记录 |
| 9. 修正 `read` 注释措辞 | 完成 |
| 10. 更新台账 header 与批次状态 | 完成（本 L2-E 更新） |
| 11. L2-C 非阻塞：模式 guard 共享/避免重复计算/公开常量/`completeness` 文档 | 公开常量已由 L2-D 消费；`completeness` 已记录。模式 guard 与 repeated compatibility 计算保留为可接受重复，不移除现有单点行为 |

L2-D 非阻塞（错误脱敏、操作手册、`maxSummaryChars` 注释）：错误消息来源为可信
in-repo Discovery 错误并在操作手册说明；README/操作手册/注释已更新。

### L6.2-C Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；L2-C 模式、默认策略、cursor v2、测试 | PASS（无阻塞项；4 项非阻塞：模式 guard 重复、compatibility 计算两次、公开常量无外部消费者、默认过滤无计数信号） | 记录为 L2-E 清理项 |
| R1 | `code-review` | Spec；§4.2、§5.1--5.4、§7.5、§11 L2-C、§12.2 C | PASS（无阻塞项；无 scope creep；三模式逐行核对通过） | 确认默认 `compatible_or_unknown`、unknown 不兼容、模型不能提供 actual version、cursor 模式/版本绑定 |

L2-C 提交：`034632e feat(capabilities): filter discovery by trusted game compatibility`（7 个代码/测试文件；台账随最终文档提交）。

### L6.2-D Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；Core P7 Provider、映射、availability、测试 | PASS（无阻塞项；7 项非阻塞：createdAt 投影时间与测试名矛盾、部分格式化/常量重复、options 未拒绝未知键且重复 provider identity 校验、index 注释、测试内部 seam、死 fixture refs、skip issue 可能被截断） | 增加 `createdAtProjected` metadata 并改名测试；options 拒绝未知键并复用 `parseResourceProviderIdentity`；修正注释；移除死 fixture refs；unmapped skip issue 置顶并去重；artifact body 进入 metadata |
| R1 | `code-review` | Spec；§2.3、§3.1、§6.3、§7.3--7.4、§8.1--8.6、§12.2 E | PASS（无阻塞项；3 项非阻塞：read 未防御性校验返回 ref、artifact body 未进入 P7 metadata、手动 ownerId 与 ADR 冲突已记录） | 增加返回 ref 四字段一致性校验并测试；metadata 加入有界 artifact body；ownerId 继续遵循 ADR 2.2 并记录冲突 |
| R2 | `code-review` | Standards；复核 R1 非阻塞修复与最终 L2-D diff | PASS（无阻塞项；错误脱敏、台账滞后、操作手册、边界常量/测试形状等判断项） | 台账/操作手册在 L2-E 更新；错误消息来源为可信 in-repo Discovery 错误并在手册记录；其余记录为后续清理 |
| R2 | `code-review` | Spec；复核 R1 非阻塞修复与最终 L2-D diff | PASS（无阻塞项；台账 header、maxSummaryChars 注释、artifact 边界由 Discovery 保证） | 台账/注释在 L2-E 修正；artifact 边界由 Discovery 的 maxArtifactChars 契约保证 |

L2-D 提交：`44190c8 feat(core): expose skill discovery through the P7 capability provider`（4 个代码/测试/manifest 文件；台账随最终文档提交）。

### L6.2 Codebase Design Record

| 范围 | 结论 |
|---|---|
| `SkillDiscovery` facade | Deep module：三个方法（search/list/read）隐藏授权目录投影、hydration、三态过滤、稳定排序、cursor 与文档读取；调用方与测试跨同一 interface。不拆分多个 Manager。 |
| `getCatalogRevision` | 最小只读 seam（一个方法、context 入、number 出），由用户批准；解决同页目录代际一致性，权限受限，不泄露内容。全局 revision 的保守 partial 语义已记录。 |
| document identity codec | 两个纯函数；Core 用它解码 P7 回传的 document identity，避免 Core 复制编码或依赖 capabilities 内部 seam。facade 保持三个方法。 |
| Core P7 provider | Adapter 位于 Core，接口仍是现有 `CapabilityProvider`；只依赖 capabilities 公共 discovery/contracts，不复制 ResourceService 的 fan-out/cursor/budget。 |
| 依赖方向 | capabilities → contracts/registry；Core → capabilities public；无环。 |
| 改进 | 将 query/list 输入验证从 `projection.ts` 移到 `discovery/input.ts`，消除 projection 的 Divergent Change。 |

结论：PASS。剩余非阻塞项（格式化/常量重复、`ProviderOptions` 原始字段、cursor helper 重复）记录为后续清理，不影响模块边界或依赖方向。

### L6.2-E Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| Final | `code-review` | Standards；完整 L6.2 diff（代码 + README + 手册 + 台账） | PASS（无阻塞项；cursor 编码侧限长、helper 重复、台账措辞等判断项） | cursor 编码侧 `maxCursorChars` 检查 + namespace 长度上限 + 测试；台账措辞/README/手册修正 |
| Final | `code-review` | Spec；完整 L6.2 diff 与 V62-01--24 | PASS（无阻塞项；V62-22 文档滞后、V62-20 覆盖率例外待记录） | 更新台账状态、记录 registry.ts 覆盖率例外、修正 cursor/描述边界文档 |
| R2 | `code-review` | Standards；复核 cursor 限长与文档 delta | PASS（无阻塞项；`cursorDropped` 冗余、边界测试等非阻塞） | 保留显式 `cursorDropped` 以表达意图；其余记录 |
| R2 | `code-review` | Spec；复核 V62-10/20/22 与文档 delta | PASS（无阻塞项；覆盖率行号引用需修正） | 已修正 registry.ts 行号为 1318-1323、1940-1945、2290-2291 |
| — | `codebase-design` | Discovery facade、Registry revision seam、codec、Core P7 seam、依赖方向 | PASS（无阻塞；helpers 重复与 ProviderOptions 原始字段为非阻塞） | query/list 验证器移入 `discovery/input.ts` |

### L6.2 Completion

```text
L6.2 Completion
- L2-A Baseline and Design: Complete
- L2-B Discovery, Projection, Search/List/Read, Cursor: Complete（784d51f）
- L2-C Compatibility Modes and Trusted Version Filtering: Complete（034632e）
- L2-D Core P7 CapabilityProvider: Complete（44190c8）
- L2-E Regression, Docs, Reviews: Complete（ee73616 + 文档提交以 git log 为准）

Evidence:
- Root typecheck: PASS
- Root tests: capabilities 136 PASS; Core 1713 PASS
- Discovery modules: lines/functions 100%, branches >=95.71%
- Core capability-provider: lines/branches/functions 100%
- Registry revision/candidate-head tests: PASS
- verify-capabilities-package.mjs: status ok
- Dependency scan: capabilities has no @ludens/core import
- Negative autonomy test: discovery reads do not change registry revision
- Reviews: code-review two axes R1--R3 (L2-B), R1 (L2-C), R1--R2 (L2-D),
  final + R2 (L6.2); codebase-design PASS
- Remaining non-blocking: cursor helper duplication, ProviderOptions
  primitives, read has no inter-read revision check, cursor namespace
  names, Registry storage-corruption coverage exception (L6.1-approved)

Not included:
- L6.3 IR / Validator / Resolver / dependency closure
- L6.4 L4/P6/Adapter execution bridge and trusted availability
- L6.5 Evolution / automatic trial and learning
- L6.6 End-to-end real game acceptance
```

## L6.3 Composition and Resolution

执行依据：
`ops/cability-system/ludens-l6-3-composition-resolution-implementation-guide-zh.md`
（本地 `ops/` 被忽略，不作为仓内交付）。本小节是 L6.3 的唯一进度、
设计与证据入口。

### L6.3 Scope

L6.3 把一个精确 `SkillRef` 解析成不可漂移、可检查、依赖完全固定的
调用级 `FixedExecutionDescription`：版本化 IR、严格 parse/静态验证、
合同与数据流、精确依赖闭包、循环检测、版本/namespace/实现身份校验、
输入/可信环境/grant/budget 绑定，以及 L6.1 预留的
`LockedClosureValidator` 实现。L6.3 不执行 IR、不创建 executionId、
不持有运行态或实际预算计数；L4 是唯一执行器。

### L6.3 Baseline（2026-11-17，Asia/Shanghai）

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `6ca4b686726d9349c48d633d96629d269335ff42` |
| `git log -6 --oneline` | `6ca4b68`、`ee73616`、`44190c8`、`034632e`、`784d51f`、`92f5b20` |
| `node` / `npm` / `tsc` | `v24.14.1` / `10.9.0` / `5.9.3` |
| L6.0 / L6.1 / L6.2 | 均 `Complete` |
| `LockedClosureValidator` seam | 存在：`packages/capabilities/src/registry/types.ts`，Registry publish 已调用 |
| L6.2 Discovery exact read | 存在：`SkillDiscovery.read(ref)` 与 `Registry.getExact` |
| 本地 L6 总指南 / L6.0 playbook / L6.3 专项补充 | 总指南与 playbook 可读；无独立 L6.3 专项补充（`Not Available`，以实施指引为准） |
| ADR 0019 | `Proposed`；Decision 2/4/5 与当前代码一致 |

前置门禁成立；L6.3 开始时工作树干净，未发现其他贡献者的未提交
改动。L3-B 执行期间并行工作新增提交
`30d2b22 fix(tool-packages): avoid reserved message metadata in read results`；
该提交与本阶段无关，本阶段未修改、未重置、未回退它，L6.3 提交只暂存
显式路径。

### L6.3 Design Record（L3-A 冻结）

**公共入口与文件落点**：`@ludens/capabilities/resolution` 暴露组合层所需的
窄接口：`createSkillResolver`、`SkillResolver`、`TrustedResolveEnvironment`、
`ResolveResult`/`ResolveFailure`、`FixedExecutionDescription`、
`ContractResolver`/`ContractDefinition`/`SkillDataSchema`、
`createSkillLockedClosureValidator` 与诊断类型。内部
`src/ir/**`、`src/validation/**`、`src/resolution/**` 不作为公共 Manager
逐个导出；graph/node/validator 内部类型不全部 re-export。

**IR format/schema**：`format: "ludens.skill-ir"`，`schemaVersion: 1`。
Derived `execution.artifact.content` 必须是该 JSON；`artifact.id/version`
只作声明身份进入闭包记录，解析以 IR `format/schemaVersion` 为准。
节点白名单：`sequence`、`call`、`if`、`foreach`、`repeat`；根
`outputs` 是 local result，每个值是 typed value expression（含
object/array 映射；literal 只作常量，不代表执行证据），必须通过根
output contract 类型检查。拒绝未知节点/字段、脚本、`eval`、动态
target、`latest`、递归和无限循环。

**Value expression（schema 1）**：类型化、无字符串表达式：

```ts
type SkillValueExpression =
  | { type: "literal"; value: string | number | boolean | null }
  | { type: "ref"; source: "input"; path: readonly string[] }
  | { type: "ref"; source: "item"; path: readonly string[] }
  | { type: "ref"; source: "call"; callId: string; path: readonly string[] }
  | { type: "object"; fields: Readonly<Record<string, SkillValueExpression>> }
  | { type: "array"; items: readonly SkillValueExpression[] };
```

Schema 1 不提供通用 local store、循环结果收集或跨分支合流值：
loop body 的 call outputs 只在该 body 内可用；`if` 分支内的新增值不
逃逸到分支之后；根 `outputs` 只能引用输入、根顺序路径上已完成的 call
输出。该选择是保守的静态数据流规则，避免未定义/非确定值；循环结果
收集留给后续 schema 版本（ADR amendment）。每个引用必须有可推导静态
类型，路径必须存在于对应合同；禁止未来步骤、越 loop scope、任意
property/eval/环境访问。

**Condition（schema 1）**：

```ts
type SkillCondition =
  | { op: "compare"; cmp: "eq"|"neq"|"lt"|"lte"|"gt"|"gte";
      left: SkillValueExpression; right: SkillValueExpression }
  | { op: "exists"; value: SkillValueExpression }
  | { op: "not"; value: SkillCondition }
  | { op: "and" | "or"; values: readonly SkillCondition[] };
```

`lt/lte/gt/gte` 只接受 number 操作数；`eq/neq` 要求类型兼容的原始值；
`exists` 只接受 ref；`and/or` 至少 2 项。条件只验证并固定，由 L4 执行；
`if` 的 `then` 必需，`else`/`unknown` 可选；unknown 不默认进入 else，
未声明 unknown 时该路径停止并反馈 unresolved-condition。

**Bounds（默认，构造时可配置）**：IR 节点数 256、深度 16、artifact
64000 bytes、call sites 128、foreach `maxItems` 1..100、repeat
`maxIterations` 1..100、value expression 深度 8、根 outputs 64、
诊断 64、根输入 64000 bytes；闭包节点 256、边 512（L3-C）。超限为
`resolver_limit_exceeded` / `dependency_limit_exceeded`，不得静默截断后
返回 valid。

**ContractRef 解析**：新增注入式 `ContractResolver`：

```ts
interface SkillDataSchema =
  | { type: "string" | "number" | "boolean" | "null" }
  | { type: "array"; items: SkillDataSchema; maxItems?: number }
  | { type: "object"; fields: Readonly<Record<string, SkillDataSchema>>;
      optional?: readonly string[]; additional?: boolean };

interface ContractDefinition {
  readonly ref: ContractRef;
  readonly input: SkillDataSchema;
  readonly output: SkillDataSchema;
}

interface ContractResolver {
  resolve(ref: ContractRef): Promise<ContractDefinition | null>;
}
```

Resolver 返回 `null` → `contract_not_found`（invalid）；抛错/不可用 →
`validation_unavailable`。不把 schema 复制进每个 Skill 或硬编码在
Resolver 中；测试使用受控 ContractResolver fixture。

**Dependency graph / closure**：节点 key 是完整四字段 `SkillRef`。运行依赖
来自 `SkillDefinition.dependencyRefs`；derived 还要来自 IR
`call.target`，两者集合必须完全一致；lineage 只是来源，不进入运行闭包。
base 的 `dependencyRefs`（如有）进入闭包。DFS 三色检测自循环、间接循环、
跨版本循环，诊断含 cycle path。闭包按 namespace、skillId、version、
contentHash code point 排序；fingerprint 覆盖节点/边/kind/hash/合同/
implementation/IR schema，不覆盖 invocation 数据。

**版本 / namespace / base identity**：root 与每个传递节点逐项调用
`matchGameVersion(requirement, env.actualGameVersion)`；incompatible →
invalid/version_incompatible；unknown → unknown/version_unknown，均不生成
完整可执行 handoff。每个节点 namespace 必须同时在
`env.allowedNamespaces` 与 `env.authorization.allowedNamespaces` 中；
环境范围不满足 → denied/namespace_denied，调用 grant 不覆盖 →
denied/permission_denied（两层均拒绝，code 区分来源）。Base 节点固定
registrationId、providerId、providerRegistrationRevision、ContractRef、
implementationId/version、bindingKey；`env.bindings` 中匹配 bindingKey
且 identity 一致且 `available: true` 才视为可用，否则
binding_unknown/unavailable，不伪造已安装或可执行。

**调用级绑定**：`TrustedResolveEnvironment` 由可信组合层构造，包含
`actualGameVersion?`、`environmentRevision`、`allowedNamespaces`、
`bindings`（可信 binding view）、`authorization: { grantRef,
allowedNamespaces }`、`budget: { budgetRef, maxClosureNodes, maxDepth,
maxCalls, maxLoopIterations }`。模型查询/IR/manifest 不能提供这些字段。
Root inputs 经根 `inputContract` 逐字段验证（拒绝未知字段、不转换、
不补默认值）。静态预算请求由闭包节点数、IR 深度、call site 数、
foreach/repeat 上限导出；与 granted budget 比较，超出为
denied/budget_exceeded；L6.3 不持有实际消耗。

**FixedExecutionDescription（schema 1）**：

```ts
interface FixedExecutionDescription {
  readonly format: "ludens.fixed-execution";
  readonly schemaVersion: 1;
  readonly root: SkillRef;
  readonly closureFingerprint: string;
  readonly order: readonly SkillRef[];          // 稳定拓扑序
  readonly nodes: readonly FixedExecutionNode[];
  readonly edges: readonly { from: SkillRef; to: SkillRef }[];
  readonly inputs: unknown;                     // 已验证、冻结
  readonly environment: { actualGameVersion: GameVersion;
    environmentRevision: string; allowedNamespaces: readonly string[] };
  readonly authorization: { grantRef: string;
    requiredNamespaces: readonly string[];
    allowedNamespaces: readonly string[] };
  readonly budget: { request: StaticBudgetRequest;
    granted: StaticBudgetGrant };
  readonly validator: { validatorId: string; validatorVersion: string };
  readonly fingerprint: string;                 // 稳定 SHA-256
}
```

每个节点固定精确 ref/kind/version match；base 固定合同与 implementation
身份；derived 固定 artifact id/version、IR schema 与完整 parsed IR。
描述不含 executionId、程序计数、运行时局部值、取消状态、实际预算消耗、
`latest`、函数/SDK handle 或任意脚本。

**错误模型**：`invalid_skill_ref`、`skill_not_found`、
`content_identity_mismatch`、`unsupported_ir_format`、`invalid_ir`、
`unsupported_ir_node`、`contract_not_found`、`contract_mismatch`、
`dataflow_invalid`、`dependency_missing`、`dependency_mismatch`、
`dependency_cycle`、`dependency_limit_exceeded`、`version_incompatible`、
`version_unknown`、`namespace_denied`、`binding_unknown`、
`permission_denied`、`budget_exceeded`、`environment_stale`、
`validation_unavailable`、`resolver_limit_exceeded`、`invalid_input`。
失败语义区分 invalid / unknown / unavailable / denied / not_found / stale；
unknown 不压成 invalid，失败不返回部分可执行描述。

**LockedClosureValidator**：实现 L6.1 接口，接收 root + 已锁定精确
dependencies + root requirement。校验每个 ref 结构/hash、精确存在、
给定集合恰好覆盖完整传递闭包、无额外/缺失节点、IR/合同/数据流、循环、
IR 边界；不解析 `latest`、不选替代版本、不绑定 inputs/env/grant/budget、
不生成 executionId/invocation binding、不改变 Registry。空依赖由 Registry
沿用 L6.1 平凡闭包，不调用 seam。该 validator 通过惰性
`registry: () => SkillRegistry` 注入，以便 Registry 构造时持有它。

**发布门禁兼容**：Registry 既有映射保持不变：seam 缺失/抛错/
unavailable/畸形 → `dependency_validation_unavailable`；invalid →
`dependency_validation_failed`；valid 继续原发布流程。

### L6.3 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L3-A | 基线门禁、规范核对、IR/Contract/Environment/Fixed Description 设计冻结、台账建立 | Complete |
| L3-B | 版本化 IR types、严格 parser、合同解析、静态 Validator（schema/合同/数据流/三态/有界控制流） | Complete（R2 两轴 PASS；`33c1cf8`） |
| L3-C | Dependency Graph、传递闭包、cycle detection、`LockedClosureValidator` 与 Registry 发布集成 | Complete（R2 两轴 PASS；`abfe471`） |
| L3-D | Invocation binding、内部 `SkillResolver`、`FixedExecutionDescription` | Complete（R5 两轴 PASS；`7c8ab6d`） |
| L3-E | 发布/指针/候选/撤销/环境/预算稳定性测试 | Complete（R3/R4 PASS；`bfc5e7b`） |
| L3-F | 回归、README、台账、code-review、codebase-design、最终交付 | Complete（R3 两轴 PASS + codebase-design R2 PASS；文档提交见 git log） |

每批次：实现 → 定向测试 → `tdd` 核对 → `code-review` → 适用时
`codebase-design` → 修复 → 重跑受影响测试与 Review → 显式路径提交。
代码批次单独提交；`docs/`、README 与台账按用户指示在 L6.3 完成后一次性
提交。

### L6.3 Test Seams

| Seam | 能发现 | 不能据此声称 |
|---|---|---|
| `parseSkillIr` 纯函数（真实 JSON fixture） | format/schema/节点/字段/边界/未知值拒绝 | 合同类型正确、依赖闭包完整 |
| `SkillValidator` + 注入 `ContractResolver` | 合同映射、typed data flow、分支/循环作用域、诊断 | 真实 Registry 发布门禁 |
| `SkillRegistry.getExact` + 真实内存 Store | 精确读取、contentHash/registration/生命周期事实 | 实际游戏执行或 Adapter 安装 |
| `createSkillLockedClosureValidator` + 真实 Registry publish | 发布门禁 valid/invalid/unavailable 映射、空依赖行为 | Resolver 调用绑定 |
| `createSkillResolver` + 真实 Registry + ContractResolver | decide 级固定描述、inputs/env/grant/budget 分离、稳定性 | L4 执行、实际预算消耗 |
| `resolution-stability` + 真实 Registry 生命周期 | 发布/指针/supersede、base 撤销、provider 升级、env/grant/budget 变化不漂移 | L4 接纳时 stale 复核、真实游戏执行 |
| 依赖方向扫描 | capabilities 无 Core/L4/SDK import | 运行期无环（需构建验证） |

### L6.3 Progress Log

| 批次 | 实际修改 | 测试/检查 | Review | 提交 |
|---|---|---|---|---|
| L3-A | 基线核对；台账 L6.3 范围、设计冻结、批次与接缝 | 基线命令组见上表 | 随批次 R1 | 文档随最终文档提交 |
| L3-B | 新增 `src/ir/{types,parser}.ts`、`src/validation/{diagnostics,contracts,validator}.ts`、`test/{ir-validation,contract-dataflow}.test.ts`、`package.json` `./ir/*`/`./validation/*` 内部 seam；R1 后收紧 schema subtype 规则、共享 IR limit key 列表、非域解析错误标为 `validation_unavailable` | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 154 tests 全 pass；contracts/validator 行/函数 100%、分支 98.91%/98.36%；parser 行 98.87%（唯一未覆盖为防御性非域异常 fallback 608-614）、函数 100%、分支 98.15%；其余未覆盖分支为类型/防御分支，均记录 | R1 Standards FAIL → 修复；R2 两轴 PASS | `33c1cf8` |
| L3-C | 新增 `src/resolution/{dependency-graph,locked-closure-validator,index}.ts`、`test/{dependency-closure,locked-closure-publish,closure-helpers}.test.ts`、`package.json` `./resolution`/`./resolution/*`；实现 DFS 闭包、完整 ref 循环检测、逻辑版本冲突、稳定顺序/fingerprint、限制与 Registry 发布门禁；R1 后 null 边界、unknown→unavailable、malformed-reader 防御、validator identity 暴露 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 175 tests 全 pass；dependency-graph 与 locked validator 行/分支/函数均 100% | R1 Standards PASS / Spec FAIL → 修复；R2 两轴 PASS | `abfe471` |
| L3-D | 新增 `src/resolution/{resolver,fixed-description}.ts`、`resolution/index.ts` 公共类型/工厂、`test/resolver.test.ts`；实现 inputs clone/bound、trusted env 校验、逐节点 namespace/version/binding、静态预算、FixedExecutionDescription/fingerprint；R1 后 eager 校验全部 resolution limits、`permission_denied`→denied、拒绝 `-0` 输入；R2 后修复 undefined 键绕过、root/依赖缺失区分、grant 层映射对齐、`actualGameVersion` 显式收窄、导出 `ResolveFailure`、共享 validation limit key 列表，并补多 namespace 成功解析、缺失依赖、loop iteration 预算与嵌套冻结用例；R3 后统一 closure limits 键校验顺序、拒绝 sparse 输入、复用测试合同、收紧预算字面量与错误码类型、导出诊断类型 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 187 tests 全 pass；resolver 行/函数 100%、分支 97.93%；fixed-description 与 dependency-graph 行/分支/函数 100% | R1 两轴 FAIL；R2 Standards FAIL / Spec PASS；R3 两轴 PASS（判断项）→ 修复；R4 两轴 PASS → sparse 证据修复；R5 两轴 PASS | `7c8ab6d` |
| L3-E | 新增 `test/resolution-stability.test.ts`；将 `trustedEnv`/`trustedBudget`/`expectFailure`/`assertResolved` 收敛到 `test/closure-helpers.ts`，`resolverFor` 更名 `contractResolverFor`，`createClosureFixture` 增加可选 locked-closure 复用；用真实 Registry + LockedClosureValidator + Resolver 覆盖新版本发布/default 指针/候选 supersede、base 依赖 disable/revoke、root 与依赖 derived release deprecate/disable、provider implementation 升级、environment/gameVersion/grant/budget/permission 变化、错误 contentHash 与 Registry 不变性；R1 后补指针精确指向、非空洞不可变性证据、依赖 release 场景与环境用例表 | `npm run typecheck --workspace @ludens/capabilities` exit 0；`npm test --workspace @ludens/capabilities` 193 tests 全 pass；resolver 行/分支/函数 100/100/100；整体行 99.70%、分支 98.96%、函数 98.56% | R1 Standards CHANGES REQUESTED（1 项 hard 死导入）/ Spec CHANGES REQUESTED → 修复；R2 Standards PASS / Spec CHANGES REQUESTED → 修复；R3/R4 PASS | `bfc5e7b` |
| L3-F | 更新 `packages/capabilities/README.md`（L6.3 状态、IR/Validator/Resolver、稳定性/撤销语义、schema-1 限制、覆盖率证据与已知限制）；台账补齐 L3-F 回归/验收证据；codebase-design R1 后移除 resolution→discovery 的内部依赖（本地纯比较器），无其他生产代码变更 | 根 `npm run typecheck` exit 0；根 `npm test`：capabilities 193 pass、Core 1714 pass；依赖方向扫描无 `@ludens/core`/L4/P6/SDK 导入；capabilities 整体行 99.70%、分支 98.97%、函数 98.57%；dependency-graph 100/100/100 | R1 Standards PASS / Spec CHANGES REQUESTED / codebase-design CHANGES REQUESTED → 修复；R2 Standards/Spec CHANGES REQUESTED → 修复，codebase-design PASS；R3 两轴 PASS | 比较器重构提交 + 文档提交见 git log |

L3-D 设计补充：`resolve(ref, inputs, env)` 是唯一深操作；env 由可信组合提供
并做严格 shape 校验（未知字段拒绝），模型/IR/manifest 不能提供
actualGameVersion、namespace scope、grant 或 budget。inputs 先做
JSON clone/bound（深度 16、值 256、默认 64000 bytes），再按 root input
contract 验证并 deep-freeze，不修改调用方对象。逐节点检查 namespace
（env 与 grant 两层）、`matchGameVersion`（incompatible→invalid，
unknown→unknown）和 base binding（缺失/不一致/不可用→binding_unknown）。
静态预算请求为闭包节点数、IR 深度、call site 数与声明 loop bound 之和，
标记 `runtimeEnforcementRequired`；实际执行计数与嵌套展开由 L4 执行。
所有 resolution/closure/validator limits 在 `createSkillResolver` 构造时
eager 校验（正整数字段、拒绝未知字段——包括值为 `undefined` 的未知
字段），`resolve` 不因配置错误 reject；键列表来自共享的
`SKILL_VALIDATION_LIMIT_KEYS`/`SKILL_CLOSURE_LIMIT_KEYS`。closure 的
`skill_not_found` 只有失败节点就是 root 且路径为 `definition` 时才映射
`not_found`；缺失依赖保持 invalid（同样保留 `skill_not_found` code）。
可信 RegistryContext 无 read 权限的 `permission_denied` 映射 `denied`，
其余 closure 状态原样保留。resolved 路径在节点循环前显式要求
`actualGameVersion` 存在，描述中的 `GameVersion` 因而非空；缺失时返回
unknown/version_unknown，不抛错。`environment_stale` 由 L4 接纳时检查，
L3-D 不产生 stale。FixedExecutionDescription 固定 exact closure、IR、
base 合同/实现身份、inputs、env、grant、budget request/grant、validator
和 fingerprint；不含 executionId/程序计数/取消/实际消耗。
`./resolution` 是组合层入口，导出工厂、`ResolveResult`/`ResolveFailure`
与描述类型（含描述所需的 `SkillIrDocument`）；`SkillResolver` 是 L4
取向的深操作接口，不注册为 provider tool，也不暴露给 IR/模型文本。

### L6.3-D Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；Resolver、limits 边界、错误映射、测试与台账 | FAIL（blocking：`splitResolutionLimits` 仅校验 `maxInputBytes`，其余 limits 在 `resolve` 内抛出；`permission_denied` 映射与台账不一致） | 构造时 eager 校验全部 limits（含未知字段）；`permission_denied`→`denied`；补 restricted context、依赖节点 namespace/version、零/拼写错误 limits、`-0` 输入用例 |
| R1 | `code-review` | Spec；§7--§9、§11、§12 L3-D、§13.2 D/G、V63-12/14/17 | FAIL（blocking：closure `permission_denied` 返回 `unavailable` 而非 `denied`；partial：缺依赖节点独立 namespace/version 证据） | 修正映射；新增 foreign namespace/r2 dependency 两种 env 下的 `namespace_denied`/`version_incompatible` 测试；补 `-0` 拒绝记录 |
| R2 | `code-review` | Standards；复核 R1 修复、limits 边界、状态映射、导出面、测试 | FAIL（2 项 hard：`{bogus: undefined}` 绕过 allowed 校验；`not_found` 依赖 `path === "definition"` 字符串，无法区分 root 与依赖缺失。判断项：maxDiagnostics 键重复、index 头注释与导出不符、测试重复/死导入/同义断言） | allowed 校验先于 undefined 跳过；`not_found` 改为要求 failed ref 等于 root；导出共享 `SKILL_VALIDATION_LIMIT_KEYS`；更新 index 头注释、移除 `SkillIrNode` 再导出；测试改表驱动、删死导入与同义断言 |
| R2 | `code-review` | Spec；§7、§8.2、§9.2、§11、§12 L3-D、ledger | PASS（无阻塞；4 项非阻塞：grant 层 code 与台账措辞、env/grant 分离证据、`actualGameVersion` 可空与描述必需、`ResolveFailure` 未导出） | 台账区分 namespace_denied/permission_denied；新增多 namespace 成功解析与完整 granted 断言；resolver 显式收窄 actualGameVersion；导出 `ResolveFailure`；补 loop iteration 预算与嵌套冻结证据 |
| R3 | `code-review` | Standards；复核 R2 修复、limits 边界一致性、输入克隆、测试可读性 | PASS（0 hard；4 judgement：closure limits 的 undefined 键顺序仍与 resolver 不一致、sparse array 可绕过元素校验、`loopOutput` 重复、残余预算字面量/`code: string`） | 键校验顺序统一；clone 拒绝 sparse 数组并补用例；复用 `baseOutput`；剩余预算改用 `trustedBudget`；`expectFailure`/用例表使用 `SkillResolutionErrorCode` |
| R3 | `code-review` | Spec；§7、§8.2、§9.2、§11、§12 L3-D、ledger | PASS（无阻塞；2 项非阻塞：冻结接口 `actualGameVersion?` 与实现不符、台账称导出诊断类型但实际只导出错误码） | 冻结块改为必需；`resolution/index.ts` 导出 `SkillValidationDiagnostic`；R4 复核 |
| R4 | `code-review` | Standards；复核 R3 判断项修复 | PASS（无 hard；1 judgement：sparse 用例仅断言 code，移除 guard 后仍会因合同拒绝而通过） | 将 sparse 用例移出通用表，单独断言诊断含 "sparse"，固定新增 guard |
| R4 | `code-review` | Spec；复核 R3 文档/导出修复、行为回归 | PASS（无发现） | 确认冻结 schema、诊断类型导出与 valid 解析行为未变 |
| R5 | `code-review` | 两轴；复核 sparse 证据修复、最终 L3-D diff | Standards PASS（无 hard；无新判断项）；Spec PASS（无发现） | R4 判断项关闭；L3-D diff 通过两轴终审 |

R2 判断项处理：`ResolveStatus` 保留 `stale`，因指引 §11（失败语义）明确要求
Resolver 失败语义区分 stale（L3-D 不产生，由 L4 接纳检查，已在设计
补充记录）；`buildFixedDescription` 保留内部 seam 与
`versionMatch`/`bindingAvailability` 事实字段，builder 仅供
`resolve` 在全部逐节点检查通过后调用，模块注释已写明前置条件；
每个测试重建 Registry fixture 属隔离需要，仅合并同测试内的重复调用与
预算字面量。

### L6.3-E Design Supplement

稳定性测试确认的语义边界：

- 新版本发布、default release 指针移动、candidate revise/supersede
  **不改变**已生成的描述；旧 exact ref 再次 resolve 得到同一
  fingerprint。新 ref 走新事实。
- default release 是 namespace/skillId 级指针；exact ref 始终按完整
  contentHash 读取，不解析 pointer 或 `latest`。
- base registration 的 disable/revoke 改变 `baseRegistration.status`，
  导致新 resolve 为 unknown/binding_unknown；已生成描述保留原
  implementation identity，不热换。provider 升级必须以新 content
  （新版本/定义）注册，旧描述不受影响。
- derived release 的 deprecate/disable 只影响发布指针与 discovery；
  Registry 的 exact-read 契约仍返回该 contentHash 的定义，因此固定
  exact ref 仍可 resolve，root 自身或作为依赖的 derived release 都是
  如此，描述与 fingerprint 不变。L6.1 没有 derived-release revoke：
  `revokeRegistration` 只作用于 base registration（并撤销其 release），
  已由 base 依赖测试覆盖；真实权限撤销（grant/registry.read）另由
  denied/permission_denied 覆盖。描述不复制 release status；L4 接纳时
  依据当前 Registry/授权事实重新核验（stale 检查在 L4，不在 L3-E
  伪造）。描述携带 environmentRevision、bindingKey/implementation
  identity 与 grantRef，足以让 L4 做该复核。
- gameVersion/environmentRevision/budget/grant 变化不修改旧描述，新
  resolve 分别得到 invalid/denied 或新 fingerprint；grant 撤销以
  可信 `authorization.allowedNamespaces` 清空表达（scope 撤销），
  Registry read 权限撤销使新 resolve 为
  denied/permission_denied。
- exact contentHash 错误 → not_found；resolve 全部路径不推进
  `getCatalogRevision`。

### L6.3-E Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；稳定性测试、helper 收敛、测试规范 | CHANGES REQUESTED（1 项 hard：`resolver.test.ts` 遗留未使用的 `ResolveResult` 导入；judgement：fixture 重复、解析收窄样板、失败矩阵非表驱动、`resolverFor` 同名不同义、指针断言偏弱） | 删除死导入；`createClosureFixture` 增加 locked-closure 复用并缩减 fixture；新增 `assertResolved`；环境失败改表驱动；`resolverFor`→`contractResolverFor`；断言 default 指针精确指向 v2 release |
| R1 | `code-review` | Spec；§9.4、§12 L3-E、§13.2 F、V63-20/21 | CHANGES REQUESTED（2 项空洞断言；缺依赖 release deprecate/disable；release revoke 未裁决；stale 证据未点明；supersede 后未重解析（实际已覆盖）） | 旧描述证据改为冻结+事实断言并重解析稳定；新增依赖 release deprecate/disable 测试；记录 Registry 无 derived-release revoke、revoke 仅作用于 base registration 并已测试；补充描述中的 environmentRevision/grant/binding identity 断言 |
| R2 | `code-review` | Standards；复核 R1 修复、helper 变更回归 | PASS（无 hard；judgement：`ir-validation.test.ts` 另有同名本地 helper（diff 外既有）、部分 `assert.equal(bool,true)` 风格、`await expectFailure` 为 no-op await） | 记录不改：既有/风格与 L3-D 一致；其余 R1 项确认关闭 |
| R2 | `code-review` | Spec；§9.4、§12 L3-E、§13.2 F、V63-20/21 | CHANGES REQUESTED（2 项证据：`kind` 断言前置于 if；deprecate 腿未断言 release status；grant 撤销措辞；指南章节号应为 §13.2） | 补 `kind` 断言与 deprecated status 断言；台账改用 grant scope 撤销措辞；L6.3 章节引用改为 §13.2 |
| R3 | `code-review` | Standards；复核 R2 证据修复 | PASS（无 hard；无弱化） | 确认 `kind`/deprecated status 断言有效 |
| R3 | `code-review` | Spec；§9.4、§12 L3-E、§13.2 F | PASS（1 项文档 nit：章节引用应指向 §13.2，且 L3-E 为 §12） | 修正 L3-B/C/D/E 范围引用；R4 文档复核 |
| R4 | `code-review` | Spec；L6.3 章节引用一致性 | PASS（1 项 nit：stale 语义出自 §11 而非 §8.2） | 修正 stale 引用；L3-E 终审通过 |

### L6.3-F Acceptance Evidence

| 编号 | 状态 | 证据 |
|---|---|---|
| V63-01 | PASS | L6.0/L6.1/L6.2 以本台账与 `47fcf13`、L6.2 提交为准 |
| V63-02 | PASS | `ir/types.ts` schema 1 envelope、节点白名单、严格 `parseSkillIr` |
| V63-03 | PASS（记录限制） | sequence/call/if/foreach/repeat、input/item/call value refs；schema 1 无通用 local store，loop body 内 call result 可用（L3-B 设计补充） |
| V63-04 | PASS | 无 eval/动态 target/`latest`/递归/无界循环；parser 与 validator 拒绝 |
| V63-05 | PASS | 精确 ContractRef 解析；输入/输出映射在 validator 中校验 |
| V63-06 | PASS | typed data flow：引用可达、分支/循环作用域；分支不导出新值（记录限制） |
| V63-07 | PASS | `if` 的 then/else/unknown 独立；unknown 不折叠为 false |
| V63-08 | PASS | `maxItems`/`maxIterations` 必填且有界 |
| V63-09 | PASS | dependencyRefs 与 IR call targets 对账；lineage 不进入运行图 |
| V63-10 | PASS | closure 以完整四字段 ref 为节点，fingerprint 固定 |
| V63-11 | PASS | 自循环、间接循环、跨版本循环测试 |
| V63-12 | PASS | root 与全部依赖逐节点 `matchGameVersion` |
| V63-13 | PASS | base contract/implementation identity 固定；无绑定不伪造可执行 |
| V63-14 | PASS | env 与 grant 两层逐节点 namespace 校验 |
| V63-15 | PASS | `createSkillLockedClosureValidator` 注入 Registry publish |
| V63-16 | PASS | invalid→`dependency_validation_failed`，unavailable→`dependency_validation_unavailable` |
| V63-17 | PASS | 单一 `resolve(ref, inputs, env)` |
| V63-18 | PASS | FixedExecutionDescription 固定 root/closure/IR/inputs/env/grant/budget |
| V63-19 | PASS | 调用数据不进入定义/contentHash；描述 fingerprint 含 invocation 数据 |
| V63-20 | PASS | `resolution-stability`：新版本/指针/supersede/provider 升级不改变旧描述 |
| V63-21 | PASS | 描述携带 environmentRevision/binding identity/grantRef；env/权限变化需新 resolve；stale 复核归 L4 |
| V63-22 | PASS | 无 L4/P6/Adapter 调用、无 executionId/运行态 |
| V63-23 | PASS | 依赖方向扫描无 Core/L4/SDK 导入 |
| V63-24 | PASS | IR/闭包/诊断/inputs 均有界并有超限测试 |
| V63-25 | PASS | 根 typecheck exit 0；新模块行/函数 100%，分支 ≥99.45%（无新增例外） |
| V63-26 | PASS | capabilities 193、Core 1714、根 typecheck 全通过 |
| V63-27 | PASS | code-review R3 两轴 PASS；codebase-design R2 PASS；differential-review Not Run（未安装，已记录） |
| V63-28 | PASS | README 与唯一台账已更新；最终文档提交以 git log 为准 |

L3-F checklist 对应：Discovery exact-read 回归由
`test/discovery.test.ts` 的 search/list/read/可见性/游标用例与 193
tests 全通过共同覆盖；`differential-review` 未安装，按 AGENTS.md
记录 Not Run，不冒充已执行。

### L6.3-F Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；README/台账 L3-F 事实与验收证据 | PASS（无 hard；judgement：64KB 措辞、README 缺 schema-1 限制、L3-E R1 "PASS with hard" 措辞） | 64000 bytes 措辞；README 补 schema-1 限制；L3-E R1 改为 CHANGES REQUESTED |
| R1 | `code-review` | Spec；L3-F checklist、V63 证据表、范围 | CHANGES REQUESTED（docs：缺 differential-review Not Run 记录；README 缺 stale、未列 registry.ts 例外；Discovery 回归证据未点名；无虚假 PASS） | 补 differential-review Not Run；README 状态与例外修正；台账点名 discovery 回归用例 |
| R1 | `differential-review` | 安全敏感/跨层高风险差异 | Not Run（skill 未安装/不可用） | 以 `code-review` + `codebase-design` 覆盖；不声称已执行 |
| R1 | `codebase-design` | IR/validation/resolution 模块深度、seam、依赖方向 | CHANGES REQUESTED（resolution 从 `discovery/matching` 导入比较器，形成 L6.3→L6.2 内部依赖，违反目标架构） | 比较器改为 resolution 本地纯函数；不改 L6.1/L6.2；补注释说明有序性是本地确定性问题 |
| R2 | `code-review` | Standards；复核 Spec 文档修复与 README 事实 | CHANGES REQUESTED（进度行仍写 L3-E R1 PASS；64KB 残留；README 将 revoked-release 防御称为存储损坏） | 进度行改 CHANGES REQUESTED；两处 64KB 改 64000 bytes；README 改存储/生命周期防御；R3 复核 |
| R2 | `code-review` | Spec；复核 R1 文档修复、L3-F checklist | CHANGES REQUESTED（两处进度行措辞与记录不一致） | 已修正；R3 复核并确认 codebase-design R2 PASS |
| R2 | `codebase-design` | 复核依赖方向与比较器归属 | PASS（resolution 不再导入 discovery/matching；无方向回退；本地比较器 100% 覆盖；共享模块需改 L6.1/L6.2，未获批准，故保留第三份私有比较器） | 记录为后续可选重构（需 L6.1/L6.2 批准） |
| R3 | `code-review` | 两轴；复核最终文档措辞与证据一致性 | Standards PASS / Spec PASS（无阻塞；仅修正确认项为记录性文字） | L3-F 关闭；V63-27/28 标记 PASS；L6.3 Complete |

L6.3 完成记录：L3-A--F 全部关闭。最终回归：根 `npm run typecheck`
exit 0；capabilities 193 tests、Core 1714 tests 全 pass；capabilities
整体行 99.70%、分支 98.97%、函数 98.57%，新增 IR/Validator/闭包/
Resolver 模块行/函数 100%、分支 ≥99.45%。依赖方向扫描无
Core/L4/P6/SDK 导入。Review：`code-review` 各批次修复后终审 PASS，
L3-F R3 两轴 PASS；`codebase-design` R1 CHANGES REQUESTED（比较器
归属）→ 修复后 R2 PASS；`differential-review` 未安装，记录 Not Run。
代码提交 `33c1cf8`、`abfe471`、`7c8ab6d`、`bfc5e7b` 与比较器重构
提交；README/台账最终文档提交以 git log 为准。

L3-C 设计补充：`buildSkillClosure` 以完整四字段 ref 为节点，边只来自
`definition.dependencyRefs`（derived 已与 IR targets 对账），lineage
不进入运行图；DFS 三色等价检测自循环、间接循环与跨版本循环；同一
`namespace/skillId/version` 下不同 contentHash 触发
`content_identity_mismatch`（Registry 已在写入端拒绝，closure 对任意
exact-read seam 再检测）；依赖按完整 ref 排序、结果为依赖优先拓扑序与
稳定 fingerprint。闭包默认上限：节点 256、边 512、遍历深度 32、总
artifact bytes 256000（另有 L3-B 的 IR/诊断上限）。fingerprint 通过
节点 ref/contentHash、ContractRef、base implementation 身份和 derived
artifact id/version/schema 固定合同身份；不嵌入 contract schema 内容。
`createSkillLockedClosureValidator` 通过惰性
`registry: () => SkillRegistry` 注入，校验给定 **direct** dependency
集合（Registry publish 传入 definition.dependencyRefs，validator 再
展开完整传递闭包）与 root requirement，不解析 latest、不产生
invocation binding；空依赖仍由 Registry 走 L6.1 平凡闭包，不调用 seam。
L6.1 `LockedClosureValidation` 没有 `unknown` 状态：closure 的 unknown
（例如 base registration inactive）映射为 `unavailable`，保留诊断，
不压成 invalid；invalid 仍映射 `dependency_validation_failed`。
`actualGameVersion` 逐节点匹配与 namespace allow-list 属 L3-D；L3-C
只校验 requirement 结构/与 root 定义一致，V63-12/V63-14 的证据在
L3-D。§6.5 的 per-node match result 与 §6.3 的来源路径由 L3-D
env 和 closure edges 重建，L3-C 不单独物化。closure result 暴露
validator identity/version；缺失依赖节点以 `skill_not_found` 精确诊断
表达，Registry seam 只区分 invalid/unavailable。

### L6.3-C Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；closure、cycle、fingerprint、seam、测试 | PASS（无阻塞；null 边界检查、unknown 折叠未记录、默认上限未记录、fingerprint 合同身份、测试缺口等判断项） | null 边界修复；unknown→unavailable 记录；补默认上限/fingerprint/V63-12/14 说明；补 same-version/different-hash、跨版本非循环、base-with-deps、fingerprint 差异、malformed-reader 测试 |
| R1 | `code-review` | Spec；§6、§10、§11、§12 L3-C、§13.2 D/G、V63-09--16 | FAIL（blocking：unknown 被折叠为 invalid；partial：同逻辑版本不同 hash 冲突未检测） | unknown→unavailable；closure 增加 logical version/contentHash 冲突检测；记录 V63-12/14 属 L3-D 与 §6.5 延迟项 |
| R2 | `code-review` | Standards；复核 R1 修复、null 边界、覆盖率与文档 | PASS（无阻塞；台账 header/残余分支列举为判断项） | 台账更新；补 null/array limits 与三节点循环测试；dependency-graph 达 100/100/100 |
| R2 | `code-review` | Spec；复核 unknown→unavailable、逻辑版本冲突、V63-12/14 分工 | PASS（无阻塞；closure result 未暴露 validator identity、dependency_missing 代码、三节点循环标签为判断项） | closure result 增加 validator identity/version；补 A→B→C→A 测试；dependency_missing 语义记录为 skill_not_found 等价诊断 |

L3-B 设计补充：schema 1 不提供通用 local store、loop result collection、
跨分支合流值或数组索引引用；loop body 的 call outputs 只在该 body 内
可用，`if` 分支新增值不逃逸。`foreach.itemAs` 是 L4 诊断标签；schema-1
item 引用始终指最内层 foreach，嵌套循环遮蔽外层 item。该保守规则记录
为 schema 1 限制，循环结果收集留给后续 IR schema/ADR amendment。
Validator 的内部 outcome 将 `skill_not_found` 归为 invalid、
`permission_denied` 归为 unavailable；稳定 diagnostic code 保留细分
语义，L3-D Resolver 再映射为 `not_found`/`denied`；stale 不属 L3-D，
由 L4 接纳时检查。
`validateDataValue` 是 L3-D root input binding 的纯 helper，L3-B 只以
单元测试覆盖，不声称它已在调用链使用。

### L6.3-B Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；IR/parser/contracts/validator、测试、台账 | FAIL（blocking：`assertSchemaAssignable` 接受非子类型——actual optional/ additional、无界数组对有界 expected；另 7 项判断项） | 收紧 object/array subtype 规则并补负向测试；共享 `SKILL_IR_LIMIT_KEYS`；validator limits 拒绝未知/非正数；parser 非域错误改 `validation_unavailable`；`probe` 改名；invalid ref 的 root 改 null；补状态断言/精确 nodeCount；台账 bounds/覆盖率表述修正 |
| R1 | `code-review` | Spec；§4、§5、§11、§12 L3-B、§13.2 A/B/C、V63-02--08 | PASS（无阻塞；4 项非阻塞：bounds 记录、无界数组 assignability、failure status 区分、itemAs 语义） | bounds/覆盖率记录修正；array assignability 收紧；failure status 由 L3-D 映射并记录；itemAs 注释与台账说明 |
| R2 | `code-review` | Standards；复核 subtype 修复、limit keys、fallback、测试 | PASS（无阻塞；invalid-ref root null 断言、台账滞后、残余分支列举为判断项） | 增加 root null 断言；台账 header/batch 更新；残余分支记录 |
| R2 | `code-review` | Spec；复核 R1 修复与 V63-02--08 | PASS（无阻塞；outputs 表达式形状、台账滞后、`validateDataValue` 提前、诊断 path 为判断项） | 冻结记录明确 outputs 为 typed expression mapping；诊断 path 改 `call.target`；记录 `validateDataValue` 属 L3-D |

## L6.4 Execution and Bidirectional Feedback

执行依据：
`ops/cability-system/ludens-l6-4-execution-bidirectional-feedback-implementation-guide-zh.md`
（本地 `ops/` 被忽略，不作为仓内交付）。本小节是 L6.4 的唯一进度、
设计与证据入口。

### L6.4 Scope

L6.4 把 L6.3 生成的 `FixedExecutionDescription` 交给唯一通用执行器
L4，在可信 Adapter 环境中执行基础/派生 Skill，经既有 Core P6
`ExecutionRuntime`/Journal/ExecutionPort/NoticeBridge 向 L7 报告
生命周期和可授权结果；同时建立独立于单次 Skill 生命周期的持续环境
事件身份、路由、缺口和恢复接缝。L6.4 不新建第二套 P6、事件总线、
Session/Run 或游戏策略系统。

### L6.4 Baseline（2026-11-17，Asia/Shanghai）

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `7a6a357803779184b08ef24c3f81f5e3420f2c4e` |
| `git log -5 --oneline` | `7a6a357`、`3d103c3`、`bfc5e7b`、`7c8ab6d`、`abfe471` |
| `node` / `npm` / `tsc` | `v24.14.1` / `10.9.0` / `5.9.3` |
| L6.0 / L6.1 / L6.2 / L6.3 | 均 `Complete` |
| 本地 L6 总指南 / L6.3 手册 / L6.4 补充 | 总指南与 L6.3 手册可读；L6.4 指引可读；无额外 L6.4 补充资料（`Not Available`） |
| ADR 0019 | `Proposed`；Decision 1、4、5、6、7、8 与当前代码一致 |
| 当前 Core P6 | `ExecutionRuntime`/`ExecutionPort`/`ExecutionJournal`/`NoticeBridge` 已存在，不是 L4 |
| 当前 L4 / 真实 Adapter | 均不存在；仓库只有 `packages/core` 与 `packages/capabilities` |

前置门禁成立；L6.4 开始时工作树干净，未发现其他贡献者的未提交
改动。

### L6.4-A Design Freeze

| 决策项 | 冻结结果 |
|---|---|
| L4 归属 | 新 workspace 包 `packages/execution`，包名 `@ludens/execution`，`private`，TypeScript 源码消费；不放入 capabilities，也不放入 Core AgentLoop |
| L4 依赖方向 | 只依赖 `@ludens/capabilities` 的轻量合同（`/contracts`、`/resolution` 类型与 IR 类型）；不依赖 Core、Session、Run、模型客户端、游戏 SDK |
| Core → L4 | Core 组合/桥接侧显式依赖 `@ludens/execution`；Core 负责把 P6 `ExecutionPort` 映射到 L4，L4 不导入 Core 类型 |
| 稳定桥工具名 | `skill__execute`（启动）、`skill__status`、`skill__cancel`、`skill__result`；工具名是稳定协议，Skill 身份放在载荷中 |
| P6 capability | `skill__execute`；与 P1 冷恢复按工具名重建 capability 的既有语义一致 |
| P1 冷恢复 | 稳定工具名不随 Skill/version 改变；`externalExecutionOwner: "p6"` 由既有 P6 写 ExecutionRef |
| Start 载荷 | 只接受四字段精确 `SkillRef` 与本次 `inputs`；拒绝模型提交环境、binding、grant、budget、executionId、工具名或 `latest` |
| P6 ExecutionPort → L4 | Core `createSkillExecutionPort` 把 start/getStatus/cancel/subscribe 映射到 L4 `SkillExecutionRuntime`；P6 仍是唯一外部交接/Journal/Notice 权威 |
| L4 material store | `ExecutionMaterialStore`（内存 + 文件），权威保存 FixedExecutionDescription、program state、budget ledger、report；materialRef 由 `sessionId + P6 idempotencyKey` 确定性派生 |
| P6/L4 一致性 | 可信 handler 先持久化 admitted material，再调用 P6 start；P6 分配 executionId 后 `ExecutionPort.start` 重新核验并 link executionId；P6 有记录但材料缺失或材料/请求不匹配时 fail closed，不重新 resolve latest |
| Adapter Port | `SkillAdapterPort`：binding、信任环境快照、精确 base implementation lookup、单次 invoke、可选 validate/getOperationStatus、可选 effect reserve/settle；结果状态 completed/rejected/failed/unknown/cancelled，unknown 不被压成失败或成功。L4-A 冻结曾含 `observe`；L4-G codebase-design 复核移除了未被调用的 `observe`/`AdapterObservationRequest` |
| Base binding identity | `bindingKey + implementationId + implementationVersion` 必须与固定描述完全一致；不匹配/缺失/不可用 fail closed |
| 三层授权 | P2 入口授权（既有 Dispatcher）→ L6.3 解析期 grant/namespace/budget → L4 admission 与每次 base 调用前的动态 `SkillGrantAuthority.check`；`actor`/`authorizationRef` 仍只是审计标签 |
| 累计预算 | L4 material ledger 保存 calls/loop iterations/depth；父子调用共享，不因嵌套重置；effect reservation 在副作用前进入 ledger，unknown 结果保留预留等待对账 |
| 结果读取 | 报告保存在 L4 material store；`resultRefs` 使用 `execution:<materialRef>`；`skill__result` 校验 session/binding 后分页、限字节、返回 hash/provenance/truncation |
| 事件身份 | `sourceId`、`sourceEpoch`、`sourceEventId`、`environmentBindingId` 与本地 `ingressGeneration` 分开；queue 的 dropped/coalesced 诊断保留 |
| 持续事件接线 | Core `createSessionEventBinding` 负责 per-Session 路由、stale epoch/binding 隔离、序列 gap 诊断、重复投递去重；不自动创建 Run 或 Skill |
| 生命周期所有权 | Adapter/共享 source/P6 Journal/Port 是 borrowed；Runtime 只关闭自有 ingress 和 L4 执行接线；Skill 结束/取消不关闭共享环境源 |
| 恢复 | P6 恢复 Journal/Notice/对账；L4 恢复 material/program/budget 并按 operation identity 对账；事件重连与执行恢复分开；prepared 可继续，dispatching/unknown 不自动重放副作用 |

失败语义保持 P6 六个状态 `queued/running/completed/failed/cancelled/unknown`；
partial/blocked/budget 停止原因、unknown 副作用和验证结果放入 L4
结构化报告，不新增 P6 状态。

### L6.4 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L4-A | 基线门禁、Core P6/事件/Adapter 接缝审计、L4 归属/工具名/Port/store/grant/budget/result/event 协议冻结 | Complete（设计冻结见上文；Core P6 不是 L4；L4 独立包） |
| L4-B | `@ludens/execution` 包、窄 Adapter Port、base binding、material store、admission、base root 执行、operation identity、有界报告 | Complete（R1--R4 Review PASS；代码 `c37bdff`） |
| L4-C | sequence/call/if/foreach/repeat interpreter、program counter/local scope/child call identity、累计预算、取消、checkpoint/recovery | Complete（R1--R4 修复后两轴 PASS；代码 `7dbd352`） |
| L4-D | trusted environment/binding、grant authority、三层授权、动作前动态约束、compute/effect budget reserve/settle | Complete（L4-B/C 主路径 + 本批负向/边界测试；R2 两轴 PASS；代码 `6abe2d1`） |
| L4-E | 稳定桥工具、P6 ExecutionPort 映射、status/cancel/Notice、授权结果读取、P1 工具名兼容 | Complete（R1 修复 + R2/R3 两轴 PASS；代码 `041b4e7`） |
| L4-F | 持续事件身份/epoch/gap/drop/coalesce/replay 声明、per-Session binding、既有 L7 路由、L4 feedback 边界 | Complete（R1 修复后 R2 两轴 PASS；代码 `d4f588b`） |
| L4-G | L4/P6/event/result recovery、fake Adapter E2、真实 Adapter E4（若具备）、回归、Review、README/台账 | Complete（跨层恢复、NoticeBridge、sourcesForSession 接线、最终回归与两轴 Review PASS；代码 `c89edaa`） |

每批次：实现 → 定向测试 → `code-review`（适用时 `codebase-design`）
→ 修复 → 重跑受影响测试与 Review → 显式路径提交。`ops/` 与 `docs/`
不作为代码批次提交，档案例行在阶段完成后一次性提交。

### L6.4 Progress Log

| 批次 | 实际修改 | 测试/检查 | Review | 提交 |
|---|---|---|---|---|
| L4-A | 审计 Core P6 `ExecutionRuntime`/`ExecutionPort`/Journal/NoticeBridge、事件的 source/ingress/queue、Adapter Registry、Runtime composition；冻结 L4 独立包、稳定工具名、materialRef、Adapter Port、grant/budget/result/event 协议 | 基线命令组；无运行行为 | 随 L4-B R1/R2 | 文档随最终提交 |
| L4-B | 新增 `packages/execution`（`@ludens/execution`）：contracts、Adapter Port、base binding identity、material store（内存+文件，嵌套边界校验）、admission、base root runtime、operation 幂等/对账、累计 call/loop/depth 与 effect reserve/settle、per-action grant、报告、结果分页；capabilities `resolution/fixed-description.ts` 增加纯 `computeFixedDescriptionFingerprint` 供消费者重算；根 workspace/lock 增加 execution | `npm run typecheck` exit 0；capabilities 193 pass、Core 1714 pass、execution 66 pass；执行包行/函数 100%（material-store/runtime 的已记录防御与 I/O 例外）；无 `@ludens/core` 导入 | R1 两轴 9+9 项；R2 两轴 1+4 项；R3 两轴 PASS（7/7 spec）；R4 两轴 PASS | 代码提交见下；README/台账随最终文档提交 |

### L6.4-B Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；L4 包、Port、store、admission、base 执行、预算、测试 | Changes requested（4 项 hard：覆盖率例外未记录、依赖方向、effect cap 被放宽、material store 边界校验不足；另有判断项） | material store 增加嵌套边界校验；effect cap 改为逐键 min；coverage 例外写入 README；显式描述指纹重算；使用 `sameImplementationIdentity`/`serializeReport`；收窄 exports；移除别名与重复 re-export；记录 L4-C 将拆分长函数 |
| R1 | `code-review` | Spec；L4-B §4/§5.4/§6.1/§7/§8/§9/§14/§15.2 | Changes requested（9 项：指纹未核验、无 operation 对账、per-action grant 不完整、effect 放宽、adapter unavailable 未区分、backend 未在接纳时拒绝、报告缺 budget/validator、cancelled+effectsUnknown 映射、reserve unsupported 未记录） | capabilities 增加纯 `computeFixedDescriptionFingerprint`；admission 重算指纹；实现 `getOperationStatus` 对账且不重放；每次 base 调用均过 grant 并携带 inputs/namespace/identity；effect cap 只收窄；`adapter_unavailable` 分类；运行前拒绝不支持的 backend；报告补 budget/validator/domain validation；cancelled+effectsUnknown → unknown；`effectEnforcement` 记录 none/estimated/strict |
| R2 | `code-review` | Standards；R1 修复复核 | Changes requested（1 项 hard：`settleEffect` 抛错可把已完成 operation 改写成 failed 并丢失调用证据；其余判断项） | 两处 settle 调用加保护，保留 operation 事实与 ledger；`sameImplementationIdentity` 比较全部五个身份字段；`sameEnvironment` 加入 gameId；统一 status 映射；移除 `SkillExecutionRuntimeHandle` 别名；README 覆盖表与例外同步 |
| R2 | `code-review` | Spec；R1 修复复核 | Changes requested（4 项：material/description 环境未对账、registration revision 未比较、completed+effectsUnknown 带 failure error、allowedNamespaces 非数组降级为 interpreter_failure；另有 startedAt/并发 start 判断项） | admission 比较 description pin 与 material/live environment，并逐节点重跑 `matchGameVersion`；`sameImplementationIdentity` 修复；completed+effectsUnknown 清除 failure error 并保留 effect reconciliation；description 校验 namespace 数组；`startedAt` 改为首次 start；并发 start 复用同一 in-flight 结果 |
| R3 | `code-review` | 两轴；R2 修复复核 | Standards 无 hard 发现、blocking settlement 项 PASS；Spec 7/7 PASS | 接受 Standards 判断项：settle guard 收敛为共享 helper、rejected 分支复用 outcome 映射、`OutcomeStatus` 别名、补 bindingKey/implementationId 负向测试 |
| R4 | `code-review` | 两轴；最后变更集复核 | 两轴 PASS（无回归；settlement 不变量成立；README 覆盖表与实测一致） | 关闭 L4-B；保留非阻塞观察：rejected settlement 测试未显式断言释放后的 ledger，记录为后续可选测试增强 |

| L4-C | 新增 `src/interpreter.ts`：schema-1 sequence/call/if/foreach/repeat、typed value ref、三态条件、root outputs、稳定 child path、累计 call/loop/depth 记账、取消检查、已完成 base call memo、bounded node trace、`completedLoopIterations`；runtime 拆分 `runBaseOperation`/`runDerivedRoot`/`recordCallEvidence`/`recordDerivedCall`；dispatch 确定后才记账；base root 的 Adapter 动作记录但不计 IR call-site 预算；`CallOutput.effectsKnown`/`error` 与 `ExecutionReport.output`/stopReason 记录证据/结果 | `npm run typecheck` exit 0；execution 91 pass；interpreter 行/函数 97.86%/100%、分支 97.83%；runtime 行 98.19%/函数 100%、分支 91.84%（已记录防御/竞态例外） | R1 两轴 BLOCK/Changes；R2 两轴 PASS（Spec 6/7 + residual stopReason 修复） | 待最终 R3 PASS 后提交 |

| L4-D | 新增 `test/authorization-budget.test.ts` 与 nested IR 描述 helper：覆盖动作间 grant revoke、child 不能绕过 per-action grant、child namespace 不能扩大、嵌套 call/depth 预算共享、per-action effect cap 收窄、拒绝/预算失败不产生已执行 call、rejected 释放 reservation；README 记录三层授权、L4-D 状态与 compute budget 固定快照限制 | `npm run typecheck` exit 0；execution 99 pass；README 覆盖表与实测一致 | R1 两轴 changes（README 三层矛盾、死代码、证据断言不足、child widening）；R2 两轴 PASS | 见后续提交 |

| L4-E | 新增 `packages/core/src/skill-execution`：稳定工具 `skill__execute`/`skill__status`/`skill__cancel`/`skill__result`；可信 handler 先 resolve 并持久化 L4 material，再调用既有 P6 `ExecutionRuntime.start`；`createSkillExecutionPort` 将 P6 ExecutionPort 映射到 L4 start/getStatus/cancel/subscribe 并核验 capability/arguments/material；结果工具按 session+binding 分页读取 L4 report；查询工具返回 query completed + `metadata.executionStatus`，避免二次 P1 ref；`externalExecutionOwner: "p6"` 保持 P1 capability 恢复；P6 `synthesizeSnapshot` 对 accepted+knowledge unknown 返回 unknown，而非沿用 lastKnown running | 根 `npm run typecheck` exit 0；Core 1734 pass（含 20 bridge tests）；bridge：arguments 行 100%/分支 96.88%、port 行 97.94%/分支 86.79%/函数 90%、tools 行 100%/分支 92.41%/函数 73.68%；未覆盖为 port cancel-terminal 状态缺失防御、`preparingRuntime` 未使用委托方法、event/snapshot 可选分支，均已在 Review 记录 | R1 两轴 changes（ref 归属、signal、常量、latest、result_unavailable、Notice/分页证据）；R2 Standards PASS；Spec residual P6 unknown 合成 → 修复；R3 两轴 PASS | 待提交 |

| L4-F | `GameSignal`/`MindEvent` 增加 `sourceEpoch`/`sourceEventId`/`sequence`/`environmentBindingId` 与 source capabilities/replay 声明；新增 Core `createSessionEventBinding`（source/session/binding/epoch 校验、发布成功后记录 sourceEventId/sequence、缺口与 queue dropped/coalesced 诊断、reconnect epoch 重置、声明式/停止态 replay、route metadata 与 borrowed ownership）；新增 L4 `createSkillFeedbackConsumer`（仅投递已声明类型/匹配 binding，handler 失败经 onError 记录，不启动 Skill/不选择策略） | 根 `npm run typecheck` exit 0；Core 1746 pass、execution 103 pass；source-binding 行/函数 100%、分支 96.88%；feedback 100/100/100 | R1 两轴 changes（supportsReplay 未读、发布失败/队列丢弃仍标记 duplicate、binding fail-open、replay 生命周期/epoch、identity 限制未声明、feedback 错误吞掉）；修复后 R2 Standards PASS、Spec 待记录 | 待 R2 PASS 后提交 |

| L4-G | 跨层恢复测试（completed/unknown、L4 material 缺失、P6 record 缺失、无重放）、terminal Notice + 既有 NoticeBridge 投递、`MindRuntimeEventOptions.sourcesForSession` 注入 Runtime composition、设计清理（移除未使用 observe/isSkillAdapterPort/重复字段）、README/台账最终校准 | 根 `npm run typecheck` exit 0；capabilities 193、Core 1750、execution 103 pass；依赖方向扫描无 capabilities→Core/L4、无 execution→Core；execution 覆盖率见 README；Core bridge port 行 98.04%/分支 86.79%/函数 90%（未覆盖 212-216 为 cancel-terminal 状态缺失防御）、tools 行 100%/分支 92.41%/函数 73.68%（未覆盖为未使用的 preparation runtime 委托方法） | `codebase-design` PASS；`code-review` R2 两轴 PASS；`differential-review` 未安装 Not Run | 代码 `c89edaa`；README/台账随文档提交 |

| L4-H | 按用户要求先提升覆盖率再声明完成（不申请批量化例外）：material-store 以固定字段顺序的 JSON envelope 取代重复 canonical JSON 实现，输出与旧版逐字节一致（以两条独立字面量 ref 回归固定，file store 记录与 P6 idempotency 键继续可寻址）；runtime 移除 admission 已保证的重复不变量 guard、把 root 校验放到 admission 之后；新增 derived root 成功/失败/取消/store 失败、base memo 无 output/无 error、start 无可信 grant authority、reconciliation rejected/已记录 call/保留 startedAt、terminal lifecycle observer 内的 cancel（覆盖 active-terminal 分支且不写 cancellationRequested）、file store 删除失败与序列化失败清理、default clock 区间、effect limit 拒绝与放行对照、effect 多键聚合、pending 并列时间排序、并发 start/shutdown 竞态、cancel 状态等用例；Core bridge 测试改以 admission 拒绝证明 effect limit 转发；Core options 收窄为实际使用面（tools 仅 `readResult`，P6 port 仅 `start`/`getStatus`/`cancel`/`subscribe`；handler 仅 `start`）；Core port catch 简化为 `errorMessage` | 根 `npm run typecheck` exit 0；根 `npm test`：capabilities 193、Core 1754、execution 121 pass；execution：runtime 行/函数 100%、分支 96.58%；material-store 行 99.49%/分支 99.12%/函数 100%；interpreter 行/函数 100%、分支 99.30%；admission/contracts/errors/feedback/index/adapter 100/100/100；budget 100/100/100、description 分支 99.19%；Core：port 100/100/100、tools 100/95.12/100、arguments 100/96.88/100、source-binding 100/97.67/100 | `code-review` 两轴 R3 PASS；`codebase-design` PASS（接口收窄经复核） | 已提交 `1a28454`；剩余不可达防御分支记录于 README |

| L4-I | 远端审计收尾：`readResult` 按 UTF-8 码点边界分页（窗口小于单个码点时整码点返回，保证 cursor 前进）；cursor 改为 opaque v1，绑定 execution-id 哈希 + report SHA-256 + byte offset，报告更新返回 `stale_cursor`，跨执行 cursor 返回 `invalid_input`；`skill__result` 描述声明 cursor 绑定 revision；material-store 写入失败清理改为 `Promise.allSettled`，消除仅按写入顺序注入才能覆盖的次级清理分支；新增中文/emoji/混合文本在 maxBytes 1/2/3/5/7/64 下逐字节重组、stale/foreign/malformed cursor、桥接层 stale_cursor 用例 | 根 `npm run typecheck` exit 0；capabilities 193、Core 1755、execution 123 pass；execution：全部模块行/函数 100%，material-store 分支 100%，runtime 分支 96.84%、interpreter 99.30%、description 99.19%；无行覆盖率例外；Core skill-execution port 100/100/100、tools 100/95.12/100、arguments 100/96.88/100、source-binding 100/97.67/100 | `code-review` R2 两轴 PASS；`codebase-design` PASS（清理顺序与 cursor 契约复核） | 已提交 `0ce529e` |

L4-F 语义补充：`sourceEpoch` 是源重新编号的身份范围，`sourceEventId` 只在
epoch 内唯一，`sequence` 只在同一 epoch 内有序；本地 `ingressGeneration`
仍由 EventIngress 管理，二者不混用。binding 在每次 subscribe/reconnect
从 `source.capabilities.sourceEpoch` 重置期望 epoch，旧 generation 的迟到
回调被 ingress 丢弃，旧 epoch/binding/session 事实被显式诊断并以
`onDiagnostic` 报告。queue dropped/coalesced 直接从 `PublishResult` 记录；
replay 只在 source 声明 `replay` 且 cursor epoch 仍活动时执行，否则返回
`unavailable`，不补造历史。`createSessionEventBinding` 不创建 Run、不选择
Session；L4-G 已通过 `MindRuntimeEventOptions.sourcesForSession` 注入
Runtime composition，source 仍为 borrowed，Session 关闭只 dispose 自有
ingress/binding。
IR schema 1 没有 event/feedback 节点，因此 L4 feedback consumer 只建立
已授权的窄投递 seam，Skill 内事件驱动行为 deferred 到 IR amendment。

L4-E 语义补充：稳定工具名与 P6 capability 均冻结为 `skill__execute`，Skill 身份只放在载荷
四字段 `SkillRef` + `inputs`；handler 拒绝任何模型提交的环境/binding/grant/executionId/工具名
字段。可信 resolver 与 trusted environment provider 由组合注入；material 在 P6 start 前
写入 L4 store，P6 `ExecutionPort.start` 用 `sessionId + idempotencyKey` 派生同一 materialRef，
并核对 capability、SkillRef、inputs 与持久 material 一致后才启动 L4。status/cancel 走 P6；
result 走 L4 授权分页读取（session/binding 校验、字节上限、sha256/truncation/provenance）。
accepted 只报告启动事实；cancel requested 不标记 cancelled；Notice 仍由既有 P6/NoticeBridge
负责，本批未另建投递状态机。

L4-D 语义补充：P2 入口授权与 L6 解析期授权在 L4 之外；L4 在每次 base call 前
重新调用可信 `SkillGrantAuthority`，传入结构化 inputs、action namespace 和完整
implementation identity，并只接受收窄后的 effect cap。child/derived call 共享
同一 call/loop/depth ledger，不能重置预算或绕过 grant。compute/control 预算
是 admission 时固定的 granted 快照；运行中 grant 可以通过拒绝下一动作或收窄
effect cap 表达 shrink，未提供独立的动态 compute-budget provider（记录为限制）。

L4-C 语义补充：`sequence` 在子节点失败/unknown/cancelled 时停止并列出未尝试路径；
`call` 只按固定闭包节点执行，不查 Registry/latest；`if` 的三态分别处理，
无 unknown 分支时以 `unresolved_condition` 停止受影响路径；`foreach` 按固定
顺序、`maxItems` 不可被运行时输入覆盖、item 只指最内层循环；`repeat`
执行至 `maxIterations` 或 `until` true，`until` unknown 不得当 false。
`accountCall` 只计 IR call site 的实际执行（root 本身不计，符合 L6.3 base
`callSites=0`），loop iteration 与 depth 共享同一 ledger。child derived
call 使用独立路径段 `.../call` 递归，不会与父 call path 冲突；derived
call 记录自身身份后，内部 base call 的证据仍逐条保留。恢复时重新走固定
IR，但已完成 base call 通过 `program.calls[path]` memo 复用，不重新调用；
`dispatching`/unknown 的 pending operation 在 start 阶段整体保持 `unknown`，
解释器不会重放。未声明的 IR 节点/格式在 admission 拒绝。

### L6.4-C Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；interpreter/runtime 集成、预算/恢复、边界、测试与 README | BLOCK（2 项 hard：base root Adapter 动作未记账；原 base-root 预算测试被替换为 derived 用例，掩盖回归；另有 resume 重复计费、resolution barrel 导入、README 标题/百分比） | base root 动作计入 `budget.calls`/report 但不计 IR call-site 预算并注明语义；恢复 base-root 证据测试并保留 derived 零预算测试；call 记账移到实际 dispatch，memo/已完成 loop iteration 先检查；全部 L4 导入改到 `resolution/fixed-description`；README 更新 |
| R1 | `code-review` | Spec；§6.1--§6.4、§7.2/§7.4、§12、§14 L4-C、§15.2 C/D | Changes requested（unsupported node 未明确拒绝、resume 重复计费、repeat 达到 maxIterations 无明确 stop reason、缺少节点级 trace、nested untriedPaths 丢弃、if unknown untried 诊断反向、base-root resume 重放） | admission/interpreter 增加 unsupported node 拒绝；resume 记账与 loop 记账去重；repeat 记录 `max_iterations_reached`/`until_satisfied`；program 增加有界 trace 和 completedLoopIterations；nested untriedPaths 透传；if unknown 列出 then/else；base-root 使用 `program.calls["root"]` memo |
| R2 | `code-review` | Standards；R1 修复复核 | PASS（无 hard；判断项：base root/IR 调用在 guard 前记账过度、completed+effectsUnknown 缺 stopReason、derived pending 不对称） | 记账移到 dispatch 确定后；base root 只记录不设限；completed+effectsUnknown 记录 `effect_boundary_unknown`；derived completed 保留 pending；取消在 reservation 后释放 effect reserve |
| R2 | `code-review` | Spec；R1 修复复核 | PASS 6/7；residual：sequence/foreach 复合节点丢弃子节点 stopReason | sequence/foreach 传播最后 completed 子节点的 stopReason；新增 bounded repeat 在 sequence 中的 stopReason 测试 |
| R3 | `code-review` | 两轴；最后变更集复核 | Standards FAIL（Adapter reservation 在 reservation 后取消/预算失败时未 settle）；Spec 5/5 PASS（记录 residual：cancelled/generic catch 清 pending） | 两条 pre-dispatch 退出改为 `settleAdapterEffects`；cancelled/generic catch 保留 pending 与 `effect_boundary_unknown`；stopReason 以 effect boundary 优先；补 settlement/预算失败测试 |
| R4 | `code-review` | 两轴微小复核 | 两轴 PASS（无 hard；README 覆盖范围已与实测对齐） | 关闭 L4-C；非阻塞：mid-loop partial iteration 重开记账记录为 L6.6 长时间恢复范围（L4-G 未实现完整 mid-loop checkpoint） |

L4-B 语义补充：可信组合在 P6 dispatch 前用 `createExecutionMaterial`
持久化固定描述、program/budget/report 初始状态；`ExecutionPort.start`
用 `sessionId + idempotencyKey` 派生同一 `materialRef` 并重新 admission。
描述指纹由 capabilities 纯函数重算，任何字段篡改在接纳时失败。已派发
但结果未知的 operation 不重放；Adapter 提供 `getOperationStatus` 时先
对账并按真实结果结算，无法确认则保持 `unknown`。每次 base 调用（无论
是否声明效果）都走 per-action grant，并把结构化 inputs、namespace 与
完整 implementation identity 交给可信 grant；授权只能收窄 effect cap。
`cancelled` 仅在效果边界已知时为终态，否则 `unknown`。效果执行严格性
记录为 `none`/`estimated`/`strict`。报告同时保存 budget request/grant/
consumed、validator identity、Adapter domain validation 结果，expected
与 observed effects 分离。L4-B 只执行 base root；derived 解释器、完整
P6/Notice/工具桥、持续事件与完整恢复分别留给 L4-C/D/E/F/G。

### L6.4-G Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `codebase-design` | L4/Core 模块深度、seam、依赖方向 | PASS（无 blocking；建议移除未使用 `observe`、test-only `isSkillAdapterPort`、重复 binding 字段） | 移除未使用 Port 方法/类型、test-only helper、重复字段；保留两阶段 material 与 feedback seam 并记录为已冻结接口 |
| R1 | `code-review` | Standards；L4-G 恢复/接线/文档 | Changes requested（README 过时能力与完成声明、mid-loop L4-G 误述、recovery 测试无 invocation 计数） | README 校准；补充 invocation 计数；更新台账；后续加入 sourcesForSession/NoticeBridge/缺失记录测试 |
| R1 | `code-review` | Spec；L4-G §13/§14/§15.2 G/V64 | Changes requested（Notice/event composition 被推迟、缺失 recovery 用例、L6.4 状态/证据不一致、observe seam 被移除） | 实现 `sourcesForSession` 注入 Runtime composition；加入 terminal Notice + NoticeBridge、missing material/P6 record、running→unknown 用例；更新台账与验收表；`observe` 移除记录为 L4-G 设计复核决定（contracts 不再声明未使用能力） |
| R2 | `code-review` | 两轴；最终复核 | 两轴 PASS（无 hard；判断项：测试证据与文档一致性已修正） | 关闭 L4-G；E4/跨进程/长时间恢复记录为 L6.6 |

`differential-review`：未安装/不可用，Not Run；不声称执行。已用 `code-review` 两轴与 `codebase-design` 覆盖。

### L6.4-H Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；L4-H 覆盖率 diff | Changes requested（4 hard：materialRef 持久身份变更、文档/实测不一致、effect-limit bridge 测试同义反复、default clock 断言过弱；判断项：admission `as` cast、动态 import、memo 未用字段、白盒写序计数、codebase-design 误分类） | materialRef 改为与旧 canonical JSON 逐字节一致的固定 envelope 并以两条独立字面量回归固定；文档/README 数字与行号校准；effect-limit 改为 admission 拒绝 + 允许对照；default clock 断言时间窗口；AdmissionResult 承载 grantAuthority 并记录 totality；静态 import；删除未用字段；store-failure 改为按 call evidence 触发；codebase-design 记录为适用 |
| R1 | `code-review` | Spec；L4-H 覆盖率证据 | CHANGES REQUESTED（快照期间：错误兼容向量、旧行号/百分比、V64-27 自相矛盾、material-store tie-break 与 shutdown 竞态被错误豁免、codebase-design 误分类） | 修正向量与文案；tie-break、并发 start/shutdown、多键 effect 聚合补测；V64-27 区分 material-store 行 99.49%；codebase-design 补审 |
| R1 | `codebase-design` | 接口收窄、materialRef seam、依赖方向 | PASS（无非阻塞外发现；建议：AdmissionResult 后置条件未文档化） | `AdmissionResult.grantAuthority` 携带已解析授权；`nodes`/`implementations` 注释为 fixed closure 上的全函数 |
| R2 | `code-review` | Standards；R1 修复复核 | PASS（无 hard；判断项：README runtime 行号漂移、`SkillExecutionPortOptions.runtime` 仍为全接口） | runtime 例外改为符号/站点描述（不再依赖行号）；`SkillExecutionToolOptions.runtime` 收窄为 `start`/`readResult`，新增 `SkillExecutionRuntimePort`（`start`/`getStatus`/`cancel`/`subscribe`），测试 double 去掉 cast |
| R2 | `code-review` | Spec；R1 修复复核 | CHANGES REQUESTED（runtime 行号仍不精确、台账提前声明 L4-H 提交、`edges` 理由不精确） | 行号改为符号描述；删除提前提交声明（保持“待提交”）；`edges` 说明改为 trusted sealing 保证且 canonicalizer 拒绝显式 undefined |
| R3 | `code-review` | Standards；R2 修复 delta | NOT PASS（`SkillExecutionToolOptions.runtime` 仍含未使用的 `start`）→ 复核 PASS | 收窄为 `Pick<SkillExecutionRuntime,"readResult">` 并修正注释；同一 reviewer 确认 `tools.ts` 仅调用 `readResult`、typecheck exit 0 |
| R3 | `code-review` | Spec；R2 修复 delta | PASS（runtime 例外均映射到符号、无虚构提交、行数/百分比与实测一致；接口只暴露实际使用面、double 无 cast） | 无需修改 |

### L6.4-I Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；L4-I 分页/cursor/清理 diff | PASS（判断项：cursor encode 未限长且 `512` 为魔法数、终页 `complete`/`truncated` 断言在合并中丢失） | cursor 改存 execution-id 哈希并命名 `MAX_RESULT_CURSOR_CHARS`；补 300 字符 executionId 分页测试；两处分页循环补终页断言；补 forged 字段类型用例 |
| R1 | `code-review` | Spec；远端审计四项收尾 | FAIL（可伪造已知 hash 的 cursor 指向 UTF-8 续字节，仍会产生 U+FFFD；`offset >= length` 分支无测试；README 仍写 L4-G/L4-H） | `readResult` 拒绝非 lead-byte 边界与越界 offset；测试伪造该两类 cursor；README 统一为 L4-I |
| R1 | `codebase-design` | cursor 深度/seam、清理顺序、依赖方向 | PASS（cursor 设计与绑定位置成立；required fix：`Promise.allSettled` 并发 close/rm 在 Windows 上可能泄漏临时文件） | 清理改为先 close 后 rm 的顺序 `allSettled`；`SkillResultReadInput.cursor` 记录错误模式与 maxBytes 软上限；复核 PASS |
| R2 | `code-review` | Standards；R1 修复 delta | PASS（cursor 绑定的对称性、类型分支、终页断言、文档措辞均验证；仅 cosmetic README “execution id”） | README 正文改为 “execution identity” |
| R2 | `code-review` | Spec；R1 修复 delta | PASS（identity-hash 仍满足绑定要求；越界/续字节 cursor 均拒绝；无伪造证据或范围蔓延） | 无需修改 |

`codebase-design`：L4-I 涉及 result reader 公开契约与错误码变更，已执行；`differential-review` 仍未安装，Not Run。

### L6.4 Acceptance Evidence

| 编号 | 状态 | 证据 |
|---|---|---|
| V64-01 | PASS | L6.0--L6.3 均 Complete（本台账） |
| V64-02 | PASS | `packages/execution` 独立包；P6 仍为 Core execution runtime |
| V64-03 | PASS | `SkillAdapterPort` 窄、类型化、无 SDK 对象 |
| V64-04 | PASS | admission 重算描述指纹、schema/closure/env/binding/grant/budget 核验 + tests |
| V64-05 | PASS | 精确 base registration/implementation identity；mismatch/缺失 fail closed |
| V64-06 | PASS | schema-1 sequence/call/if/foreach/repeat/refs/outputs + unsupported node 拒绝 |
| V64-07 | PASS | L4 program counter/local scope/child call identity、stable paths |
| V64-08 | PASS | unknown/dispatching 不重放；Adapter reconciliation；tests |
| V64-09 | PASS | P2/L6 在 L4 外；L4 per-action dynamic grant；Core bridge 连接 resolver |
| V64-10 | PASS | 父子共享 call/loop/depth ledger；nested/loop tests |
| V64-11 | PASS | 副作用前 reserve；按真实 consumed settle；unsupported → estimated；rejected/cancel release |
| V64-12 | PASS | `skill__execute`/`skill__status`/`skill__cancel`/`skill__result` 稳定；P6 capability = execute 名 |
| V64-13 | PASS | 复用 Core `ExecutionRuntime`/Journal/ExecutionPort/NoticeBridge；无第二 Journal |
| V64-14 | PASS | accepted/running/terminal/unknown/cancel requested 语义 tests；P6 unknown 映射 |
| V64-15 | PASS | L4 material store（内存+文件）持久化描述/program/budget/report；CAS |
| V64-16 | PASS | executionId → resultRefs → `skill__result` session/binding/paging/hash/truncation；UTF-8 码点边界分页，cursor 绑定 executionId+report hash，revision 变化返回 `stale_cursor` |
| V64-17 | PASS | request/program terminal/observed effect/goal/learning 分层；expected/observed 分离 |
| V64-18 | PASS | sourceId/sourceEpoch/sourceEventId/binding 与 ingressGeneration 分离 + tests |
| V64-19 | PASS | dropped/coalesced/gap/replay 诊断 + declared unavailable |
| V64-20 | PASS（组件级） | `sourcesForSession` 已注入 Runtime composition；per-Session binding/borrowed ownership/close isolation tests |
| V64-21 | PASS | 环境事件不需 executionId；idle/running/after 由 binding tests 覆盖 |
| V64-22 | PASS | feedback consumer 仅投递已声明类型/匹配 binding；无自动动作 |
| V64-23 | PASS | L4/P6/journal/store/event 分别恢复并跨层对账；running→unknown、缺失材料/记录 tests |
| V64-24 | PASS | borrowed Adapter/Port/Journal/source 不被 Runtime 关闭；Session close 只 dispose 自有 binding |
| V64-25 | PASS | fake Adapter E2 经真实 Core P6 + L4 链路（bridge tests） |
| V64-26 | Not Run | 仓库无真实 Adapter/游戏环境；E4 转交 L6.6 |
| V64-27 | PASS | execution：全部模块行/函数 100%（material-store 分支亦 100%）；分支 runtime 96.84%、interpreter 99.30%、budget 100.00%、description 99.19%；无行覆盖率例外；Core skill-execution port 100/100/100、tools 100/95.12/100、arguments 100/96.88/100、source-binding 100/97.67/100；capabilities fixed-description 100/100/100；剩余不可达分支逐条记录于 README |
| V64-28 | PASS | root typecheck exit 0；capabilities 193、Core 1755、execution 123 tests 全 pass |
| V64-29 | PASS | `code-review` 两轴 PASS（各批次；L4-H 经 R1→R3，L4-I 经 R1→R2，Standards/Spec 最终 PASS）；`codebase-design` PASS（L4-H 接口收窄、L4-I cursor 契约与清理顺序均经复核）；`differential-review` Not Run（不可用） |
| V64-30 | PASS | 代码提交 `c89edaa`（L4-G）与前述批次 SHA；L4-H 代码提交 `1a28454`；L4-I 代码提交 `0ce529e`；README/台账文档提交记录以 git log 为准；L6.5/L6.6 保持 Not Started |

### L4 A--F Finalization（2026-11-17）

- **范围**：按 `ops/execution/ludens-l4-execution-architecture-and-step-by-step-guide-zh.md`
  复核并修复 L4-A 至 L4-F；不重做 L4-G/H/I，不包含真实 Adapter/E4、
  跨进程长时间恢复或 MindRuntimeInst 正式接线（仍归 L6.6）。
- **基线**：分支 `dev/execution`，起始 HEAD `176fc81`。
- **代码提交**：AF-B1 `5527db6`、AF-B2 `35c7c70`、AF-B3 `55fb492`；
  详细记录见 `docs/tasks/l4-execution-a-f-finalization.md`，文档随本次
  提交一并收口。
- **修复摘要**：
  - AF-B1：固定描述预算数值/闭包一致性校验；一个 executionId 只能绑定
    一份 material（create/update 与 durable load fail closed）；malformed/
    foreign binding 在 reconcile 前结构化拒绝。
  - AF-B2：dispatch 后 `invoke` 抛错时按原 operationId 查询一次；只有
    known 且 id 完全一致才结算，否则保持 unknown、不重放；恢复只对账
    `dispatching`；`prepared` 重试复用并重新验证预留、保留 call charge，
    失败时对称释放，身份不匹配 fail closed。
  - AF-B3：统一失败/unknown/cancelled 的 completeness；effect 边界已知且
    已有完成调用时标记 `partial`；repeat body 失败/until unknown 记录
    剩余迭代路径；预算异常不伪造未尝试路径。
  - AF-B4：仅验证 L4-E/F；四个稳定工具、P6 顶层身份、material 先于 P6、
    Session/binding 隔离、feedback 类型/binding 过滤均有现有测试证据。
- **验证**：execution 137 pass、typecheck exit 0；coverage 全部模块行/
  函数 100%，branch interpreter 99.33%、runtime 97.03%、description
  99.23%，README 表与实测一致。Core 回归：bridge 28 pass、P6 197 pass、
  event source-binding 12 pass、feedback 4 pass。L4 无 `@ludens/core`
  导入。
- **Review**：每批 `code-review` 两轴；AF-B1 6 轮、AF-B2 7 轮（另 1 轮
  test-only 窄复核）、AF-B3 3 轮，最终均 PASS；AF-B4 为无代码验证。
  所有 valid findings 已修复；
  剩余仅记录为非阻塞判断项（详见 finalization 文档）。
- **未声称**：真实 Adapter、真实游戏 E4/E5、跨进程恢复、真实
  MindRuntime composition 注册仍未执行；不得把本批 Fake Adapter 证据
  标为 E4。L6.6 状态不因本批改变。

## L6.5 Derivation, Conflict Resolution and Evolution

### L6.5 Scope

L6.5 让 L7 Agent 主导形成新的派生 Skill，并在多个 Skill 的适用范围、
触发、步骤或约束发生冲突时，提供冲突事实、候选血缘、静态验证、显式
试用证据、比较、合并与发布门禁。L6.5 不自动选择目标、不自动裁决优先级、
不自动试用、不自动合并、不自动发布或淘汰能力。

本阶段只扩展现有 `@ludens/capabilities` 与 Core 接线，不建立第二套
Registry、Journal、Executor、EventBus 或 AgentLoop。

### L6.5 Baseline（2026-11-17，Asia/Shanghai）

| 检查 | 实际结果 |
|---|---|
| 分支 | `dev/cability-system` |
| HEAD | `96e8052c21b323a2dfa8e285d24bd2f89370acfc` |
| 工作区 | clean（开始时） |
| Node / npm / TypeScript | v24.14.1 / 10.9.0 / 5.9.3 |
| L6.0--L6.4 | 均 Complete（本台账） |
| ADR 0019 | `Proposed`（本阶段不改状态） |
| Curio 本地 checkout | 不存在（`LudensAgent/Curio` 不可用）；本阶段按实施指引
§0.2/附录 B 的已有审计结论冻结映射，不声称重新运行 Curio |
| L6.5 指引 | `ops/cability-system/ludens-l6-5-...-zh-v2.md` 已读取 |
| 基线测试 | capabilities 193 pass（`npm test --workspace @ludens/capabilities`） |

### L6.5-A Design Freeze

本轮真实读取并冻结以下合同：

- Registry：`CandidateRevision`、`LineageRecord`、`ValidationRecord`、
  `TrialRecord`、`UsageRecord`、`SkillRelease`、mutation receipt、
  `expectedRevision`、`getCatalogRevision`。
- 身份：四字段 `SkillRef`、`contentHash`、`CONTENT_SCHEMA_VERSION = 1`、
  canonicalization v1、`DEFINITION_SEMANTIC_FIELDS` 封闭白名单。
- 验证/解析：`createSkillValidator`、`createSkillLockedClosureValidator`、
  `createSkillResolver`、`FixedExecutionDescription`。
- 执行：L4 `ExecutionReport`（root/calls/observedEffects/completeness/
  environment/binding/evidenceRefs）、`ExecutionMaterialStore.findByExecutionId`、
  Core P6 `skill__execute` / `skill__status` / `skill__cancel` /
  `skill__result`。
- Discovery/P7：精确 `read` 与渐进披露，列表不含完整 procedure。

冻结的设计决定（用户已批准）：

1. **Skill contract 采用分析期投影**，不修改 `SkillDefinition` schema 或
   contentHash：`SkillBehaviorProfile` 从精确 definition、IR、
   input/output contract、dependencyRefs、lineage 和 Registry evidence
   生成。调用方可提供 declared applicability/trigger/constraint hints；
   这些 hint 不是内容身份的一部分，相关 finding 标注为 `inferred`，
   不代表已观察事实。结构化 verify 由 IR root outputs + exact output
   contract 表达（静态 Validator 已检查其类型与数据流）。
2. **冲突 report 是临时 DTO**，不建立第二套持久化冲突数据库。
   `reportId` 由规范化内容计算，可被 Agent 引用到 `changeSummary` 或
   evidenceRefs；report 本身不构成发布事实。
3. **Evidence 读取是 Registry 的最小增量读接口**：
   `getEvidenceRecord(recordId, context)`，仅返回既有 immutable record，
   不改变存储 schema、写入路径或发布门禁；权限沿用 `registry.read` +
   namespace 可读范围。
4. **lineage 与 dependency 严格分离**：`lineage.sources` 只表达来源，
   只有 IR 实际 call targets 进入 `dependencyRefs`（Validator 已强制）。
5. **Trial 必须显式请求**：执行仍通过既有 `skill__execute`／P6／L4；
   新增的只是从真实 ExecutionReport 生成不可伪造的证据并写入
   TrialRecord 的受控映射。accepted/completed 不自动等于 observed。
6. **Usage 只绑定真实已发布 release/execution**；candidate trial 不写
   UsageRecord。
7. **merge 是新派生候选**：`combined-from`、全部精确来源、新 ref/hash、
   重新验证/重新试用、不自动 publish、不自动弃用来源。
8. **管理入口**：Core 提供一个显式 op 的 `skill__manage` 工具，按调用
   逐个执行 inspect/conflict/compare/derive/revise/validate/record-trial/
   publish/lifecycle，不自动串联，不替 L7 选择目标或策略。

冲突类型冻结为：`trigger_overlap`、`procedure_conflict`、
`constraint_conflict`、`action_family_conflict`、`priority_conflict`、
`scope_conflict`、`duplicate_capability`、`dependency_conflict`、
`evidence_conflict`、`recovery_conflict`。conflict finding 的 confidence
冻结为 `observed | static | inferred | unknown`。交互信号冻结为
`selection_overlap`、`execution_oscillation`、`effect_undo`、
`no_effect_invocation`、`precondition_interference`、
`resource_contention`、`goal_interruption`、`verify_disagreement`、
`version_regression`。静态重叠不得标为 observed；缺少目标/版本身份或
时间顺序的“两个 Skill 常一起出现”不得作为结构性冲突证据。

### L6.5 Batch Plan

| 批次 | 状态 | 范围与预期结果 |
|---|---|---|
| L6.5-A Design Freeze | Complete | 本轮冻结；无代码变更 |
| L6.5-B Skill Contract | Complete | `evolution/profile.ts`：解析期 profile、declared hints、verify 投影；无 schema/hash 变更 |
| L6.5-C Conflict Analysis | Complete | `evolution/conflict.ts`：静态/推断/观察证据、10 类 vocabulary（7 类可产出，其余作为 signals 保留）、resolution 建议、content-addressed reportId、冲突回归计划 |
| L6.5-D Derivation | Complete | `evolution/derivation.ts`：derived-only、lineage 基数、历史读取、merge combined-from、lineage/dependency 分离 |
| L6.5-E Validation/Trial | Complete | `evolution/evidence.ts` + Core `skill-management/evidence.ts`：exact-hash 验证登记、真实 material→TrialOutcome |
| L6.5-F Usage/Comparison/Merge | Complete | Registry `getEvidenceRecord`；`evolution/comparison.ts`：可比性、差异、无排名；usage 仅真实 release/execution |
| L6.5-G Publish/Lifecycle | Complete | `evolution/lifecycle.ts` + Core `skill__manage`：发布事实、退役评估、显式 op 管理入口 |
| L6.5-H Acceptance | Complete（带 L6.6 carry-over） | 端到端/文件恢复/负向测试完成；R1→R2 三轴 PASS；V65-10/11 Partial 与 V65-26 例外待批准明确记录 |
| L6.5 Post-Audit F1/F2 | Complete | ConflictReport 身份/上下文完整性；reportId 哈希 contexts+evidenceRefs；report 与候选 lifecycle evidence 持久关联；Standards/Spec/Design delta review PASS |

### L6.5 Test Seams（用户已批准）

- capabilities：`@ludens/capabilities/evolution` 公共导出；真实
  Registry（memory/file Store）、真实 L6.3 Validator、真实 IR。
- Core：`@ludens/core/skill-management` 公共导出；真实 Registry +
  真实 L4 runtime/material store + 受控 fake Adapter 提供执行证据。
- 不 mock contentHash、candidate head、mutationId、publish gate；
  不通过内部字段或私有函数断言行为。

### L6.5 Progress Log

- 2026-11-17：完成 L6.5-A 冻结；基线 capabilities 193 pass；
  Curio 本地 checkout 不可用，记录为 Not Run。
- 2026-11-17：B--G 完成。capabilities 新增 `./evolution` 公共 seam：
  profile、conflict、derivation、evidence、comparison、lifecycle；
  Registry 新增只读 `getEvidenceRecord`；Core 新增
  `./skill-management`（trusted evidence recorder + 单一
  `skill__manage`）。所有写入仍经 Registry。
- 测试：capabilities 251 pass、Core 1783 pass、execution 123 pass（A--F 前基线；A--F 后为 137 pass）；
  根 `npm run typecheck` exit 0。L6.5 evolution 模块行/函数 100%，
  分支 comparison 98.25%、conflict 98.55%、derivation 96.61%、
  evidence 97.85%、lifecycle 100%、profile 99.12%、
  limits/subjects/ir-facts/types 100%；evolution 模块函数 100%；
  Core skill-management 行/函数
  100%，分支 evidence 93.22%、tools 92.73%（不可达防御/可选 spread
  分支，记录为例外申请）。
- 验收：`evolution-acceptance.test.ts` 覆盖 create/revise/history/
  conflict/keep_separate/merge/validation/trial/regression/comparison/
  publish/deprecate/FileStore close+reopen/idempotent replay/usage；
  负向测试覆盖权限、跨 namespace、伪造证据、非终态执行、declared hint
  边界与不自动演进。

### L6.5 Acceptance Evidence

| 编号 | 状态 | 证据 |
|---|---|---|
| V65-01 | PASS | L6.0--L6.4 均 Complete（本台账） |
| V65-02 | PASS | A 冻结 Curio 映射；未复制自动 when/reflex/后台 curator |
| V65-03 | PASS | `evolution/profile.ts`；applicability/trigger/preconditions/authorization 分离；verify 由 IR outputs + exact output contract 表达 |
| V65-04 | PASS | Registry create/revise/head/superseded + `derivation.ts` 守卫；tests |
| V65-05 | PASS | 每次 revision/hash 由 Registry 生成；覆盖测试验证旧 hash 不可变 |
| V65-06 | PASS | 完整四字段 lineage；`combined-from` 基数与历史读取 tests |
| V65-07 | PASS（范围修订） | 冻结 10 类 vocabulary；L6.5 实际可产出 7 类 finding，`no_effect_invocation`/`version_regression`/`selection_overlap` 作为 `report.signals` 保留；static/inferred/observed/unknown 与精确 refs/evidence |
| V65-08 | PASS | `suggestions` 仅列出 keep/separate/clarify/compose/split/merge/no_change；L7 决定 |
| V65-09 | PASS | 复用 L6.3 Validator；`recordCandidateValidation` 绑定 exact hash |
| V65-10 | Partial | 显式 trial 记录只读真实 L4 material；完整 P6→L4→Adapter 端到端试用与真实游戏证据转交 L6.6，不声称已执行 |
| V65-11 | Partial | `buildConflictRegressionScenarios` 生成 A-only/B-only/overlap/neither/permission/unknown 回归计划；merge 候选有 identity-bound observed trial；真实 P6 回归执行转交 L6.6 |
| V65-12 | PASS | Usage 只经 release + execution；Core recorder 与 Registry tests |
| V65-13 | PASS（范围修订） | `compareSkills` 透明差异、无评分/排名；只声称 scheme/environment/证据存在性可比；trial goal/input/budget/sample 未持久表示；usage 比较 unavailable |
| V65-14 | PASS | `createMergeCandidate` 要求 `combined-from`、新 ref/hash |
| V65-15 | PASS | IR call targets 必须等于 dependencyRefs；lineage 不自动成为依赖 |
| V65-16 | PASS | merge 后独立 validation/trial；旧证据不继承 |
| V65-17 | PASS | publish 仍只经 Registry 原子门禁；工具不绕过 |
| V65-18 | PASS | deprecate/disable/revoke 独立；工具 op 分离；lifecycle 可选 `evidenceRefs` 写入既有 LifecycleRecord |
| V65-19 | PASS | merge/评估不删除或自动弃用来源；source 仍可精确读取 |
| V65-20 | PASS | candidate/evidence/publish/lifecycle 使用不同 RegistryContext；validation/trial/usage 共享 evidence context，但 Registry 每种记录仍要求独立 permission |
| V65-21 | PASS | expectedRevision/mutationId/replay/commit unknown 沿用 Registry；tests |
| V65-22 | PASS | acceptance 使用 FileStore close/reopen 验证候选/证据/release/lifecycle |
| V65-23 | PASS | Discovery 轻量索引；profile/conflict/evidence 按需读取 |
| V65-24 | PASS | 无自动触发、试用、合并、发布或淘汰；负向 tests |
| V65-25 | PASS | capabilities 不导入 Core/L4；Core 只做证据接线与工具 |
| V65-26 | PASS（例外待批准） | evolution 行 100%，分支全部 ≥95%（comparison 98.25、conflict 98.55、derivation 96.61、evidence 97.85、lifecycle 100、profile 99.12、limits/subjects/ir-facts/types 100）；evolution 模块函数覆盖均为 100%；Core skill-management 行/函数 100%，分支 evidence 93.22%、tools 92.73%（不可达防御路径与可选 spread）；整体 capabilities 行 99.77/分支 98.76/函数 98.94 |
| V65-27 | PASS | capabilities 251、Core 1783、execution 123 tests pass；根 typecheck exit 0 |
| V65-28 | PASS | code-review Standards/Spec R2 PASS；codebase-design R2b PASS；differential-review Not Run（不可用） |
| V65-29 | PASS | capabilities 代码提交 `1945198`；Core 代码提交 `0c7c6fc`；post-audit F1/F2 代码提交 `657f861`；second-audit 代码提交 `0682e98`；README/台账文档提交以 git log 为准 |

E4 真实 Adapter/游戏环境与真实模型冲突选择仍转交 L6.6；本阶段只声称
受控 Adapter/真实 L4 material 与文件恢复证据，不声称真实 P6→L4→Adapter
试用以外的游戏证据。

### L6.5 Review Record

R1 由 `code-review` 两轴 + `codebase-design` 独立审查（2026-11-17，
21:10--21:17 Asia/Shanghai）。R1 结论均为 CHANGES REQUESTED。

| 轴 | R1 阻塞 findings | 修复 |
|---|---|---|
| Standards | S1 observation 的 gameVersion/executionIds 未使用且跨版本可标 observed | 强制 observation 与 analysis scope 一致、executionIds 非空且覆盖 sequence；新增负向 tests |
| Standards | S2 `candidateEvidence` 未校验，可抛 TypeError/类型不实 | 在 profile 边界逐项校验 candidateRevision/id 列表并拒绝 foreign key |
| Standards | S3 `getEvidenceRecord` 文档与 not_found 行为矛盾 | 文档改为“不可读 namespace 抛 not_found；草稿/未知 id 返回 null” |
| Standards | S4 `SkillManagementContexts.read` 无 call path | 删除该配置与测试 fixture |
| Standards | S5 README/台账计数与 expectedOutput 描述过期 | 按最终运行更新计数；改为 definition-bound verify 描述 |
| Spec | B1 `observed` 只做 schema/keys 检查，`{reached:false}` 可 observed | 增加 IR 字面 root outputs 作为 identity-bound expected values；无字面期望只能 inconclusive；新增反例 test |
| Spec | B2 observed conflict 来自 Agent 提交 interactions | `skill__manage` 拒绝 interactions；observed 只允许可信 composition 从真实报告派生 |
| Spec | B3 缺少冲突回归契约，V65-11 过度声称 | 新增 `buildConflictRegressionScenarios`（A-only/B-only/overlap/neither/permission/unknown）；V65-11 改 Partial |
| Spec | B4 V65-26 覆盖率与例外未批准 | 补齐 capabilities evolution 覆盖至行/函数 100%、分支全部 ≥95%；Core 分支例外记录待批准；更新 V65-26 |
| Design | B1 trial expectation 自证 | 与 Spec B1 同一修复：definition-bound literal expectation |
| Design | B2 公共 seam 依赖 internal `SkillValidationOutcome` | `evolution` 重新导出 `SkillValidationOutcome`/`SkillValidationDiagnostic`/`SkillDataSchema` |
| Design | J1 read context、J2 `executable`、J3 `ready`、J4/J5 usage comparison、J7/J8 语义、J9 limits、J10 dead type | 分别删除/重命名/加 caps/移除未实现 usage dimension/补充文档与信号；详见下方复审 |

R2 复审（2026-11-17 21:33--21:39）：Standards PASS、Spec PASS、Design R2b PASS。R3 在
提交后对最终 committed diff（HEAD `580bbd3`）做只读复核：Standards PASS，无阻塞
finding。记录一处流程说明：代码提交早于 R3 最终 committed-diff 复核；提交前已
有 R2 三轴 PASS，R3 是对同一最终 diff 的补充确认，没有在 R3 后修改代码。

| 轴 | R2 结论 | 处理 |
|---|---|---|
| Design | R2 CHANGES REQUESTED（仅 B3：截断输出不是合法 JSON）；R2b PASS | 改为 `{truncated:true, preview}` envelope；工具描述/README/台账记录；截断测试改为解析 envelope；N1/N2/N7 复核 PASS；无新架构/依赖缺陷 |
| Spec | R2 PASS | README 例外措辞改为待批准；tool-seam 跨 session 负向测试；`verify.kind="unavailable"`；lifecycle evidenceRefs 去重/上限；comparison 输出显式声明 trial goal/input/sample 不可比；coverage 数字重测 |
| Standards | R2 PASS；R3 committed-diff PASS | S1--S5 复核通过；prototype record id 修正为 `Object.hasOwn` 返回 null；author exception 文档化；candidateEvidence 改为 array API；recorder null input 稳定 invalid_input；lifecycle >32 refs 负向测试。R3 对最终 diff 复核无阻塞 finding；README 补录 truncation envelope |

其余非阻塞项（J6 tagged evidence union、M1 trial goal/input/budget 可比性、
M6 真实 P6 端到端）以文档限制或 L6.6 交接处理，不声称已实现。

### L6.5 Known Limitations / Deferred

- Trial `observed` 需要 exact definition 中至少一个字面 root output，并同时
  满足 exact output contract schema；没有字面期望的 Skill 只能
  `inconclusive`。真实语义 verifier 与 P6→L4→Adapter 端到端试用转交
  L6.6（V65-10/11 Partial）。
- `skill__manage` 不接受 Agent 提交的 conflict interactions；observed
  interaction 必须由可信 composition 从真实 L4 报告派生。L6.5 只交付
  library seam 与静态/声明分析路径。
- Comparison 只检查 scheme/environment/trial 存在性；trial goal、输入
  难度、预算和样本时间窗没有持久表示，不声称等价；usage 比较不可用。
- Core `skill-management` 分支覆盖率 evidence 93.22%、tools 92.73%；
  剩余为不可达防御路径、可选字段 spread 与 L4 schema 保证输入，作为
  明确例外申请记录，等待负责人批准。
- 真实 Adapter/游戏环境与真实模型冲突选择属于 L6.6；本阶段不声称 E4/E5。
- `@ludens/core/skill-management` 公共 subpath 已同步到 AGENTS §8
  清单（用户在本轮审计中要求处理）。
- `skill__manage` 超限输出使用 `{truncated:true, preview}` envelope；
  preview 不是完整结果。

### L6.5 Post-Audit Closure（F1/F2）

针对提交后审计（远端 HEAD `07bf7b7`）新增的小型收尾批次，不重开整个 L6.5：

- **F1 ConflictReport 身份完整性**：`SkillConflictReport` 新增规范化
  `contexts`，保留每个 observation 的 signal/subjects/goalRef/scenarioRef/
  gameVersion/environmentRevision/executionIds/sequence/evidenceRefs；
  `reportId` 一并哈希 contexts 与 evidenceRefs。同一 report 内不同
  goal/scenario/环境/版本的 observation 不再混在一起：分析直接 fail
  closed，要求调用方分开分析。某维度既有已知值又有缺失值时，若无显式
  顶层 scope 可继承也 fail closed；`goalRef` 无继承路径。sequence 的每个
  ref 必须属于该 observation 的 subjects。新增 reportId 环境/evidence
  差异、混合与部分缺失上下文、无关 sequence ref 的负向测试，以及显式
  scope 继承正向测试。
- **F2 ConflictReport → Candidate 持久关联**：`CreateCandidateInput` /
  `ReviseCandidateInput` 新增可选 `evidenceRefs`（去重、≤32），写入既有
  `LifecycleRecord.evidenceRefs`；`createDerivedCandidate` /
  `reviseDerivedCandidate` / `createMergeCandidate` 自动把
  `conflictReportId` 作为候选 lifecycle evidence 持久化。候选 ref 可通过
  `getExact` 恢复 `create_candidate`/`revise_candidate` 的 evidenceRefs，
  与 exact source lineage 和 mutationId 一起回答“为什么这样派生”。
  report 本身仍是临时 DTO，不修改 Registry 身份/存储 schema。
  `conflictReportId` 是 caller-supplied evidence reference：lifecycle
  evidence 证明调用方提交过该引用，不证明对应报告真实存在；可信报告
  存储/来源验证留给 L6.6。
- **保持不变**：Trial `observed` 仍只表示 exact definition 的结构化
  output schema + 字面 root outputs 匹配，不表示世界效果或目标完成；
  真实 P6/L4/Adapter 与语义 verifier 仍归 L6.6。
- 测试：capabilities 251 pass；目标回归覆盖 reportId 环境分离、
  execution/sequence provenance、evidenceRefs 身份、gameVersion key
  碰撞、候选 create/revise/merge evidence 持久化、mutation replay 冲突。
  F1/F2 delta review：Standards PASS、Spec PASS、Design PASS（R1 的
  comment/export/gameVersion-key 三项已修复并复核）。
  Coverage：conflict 行/函数 100%、分支 98.55%；derivation 行/函数
  100%、分支 96.61%；整体 capabilities 行 99.77 / 分支 98.76 /
  函数 98.94。
- Comparison 的 trial environment signature 已改为结构化 JSON tuple，
  并增加同型碰撞负向测试；不再保留已知识别的字符串碰撞。
- Second-audit delta review：Standards PASS、Spec PASS、Design PASS
  （F1-001/F1-002/F2-001/3.1/3.3/3.4 复核通过）。
- 状态统一为 **Implementation Complete — Pending L6.6 Integration
  Acceptance**；AGENTS §8 已同步 `@ludens/core/skill-management`。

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
| L6.1-001 | `differential-review` 在 L6.1 仍不可用 | 持久化/原子提交/权限属于高风险变更，缺少该独立审计 | 架构负责人/后续 | Not Run；已用两轴 `code-review` 与 `codebase-design` 覆盖，不声称执行了 differential-review |
| L6.1-002 | L6.1 没有调用/执行入口，无法运行证明“未安装 binding 不可调用” | V61-06 只能做结构化限制，不能产生运行时证据 | L6.4 | 已记录：`getExact` 只返回 registration/implementation 身份，不提供 available/execute API；真实可用性由 L6.4 在接纳时检查 |
| L6.1-003 | 覆盖率未达行/函数 100%：整体行 99.38%、函数 95.73%，file-store 函数 72.73% | 剩余为锁写入失败、staging 失败、candidate 缺失定义、已 revoke release 跳过等防御/不可注入分支 | 架构负责人 | 2026-11-17 用户明确批准该组例外，并同意据此将 L6.1 标记 Complete；批准范围不扩展到未来新增未覆盖分支 |

## Accepted Limitations

| ID | 限制 | 当前处理 |
|---|---|---|
| L6A-L01 | A/B 只有 E0 证据；C 另含既有行为的 E1 回归证据 | 不把安装/回归证据写成新的 L6 业务行为 |
| L6A-L02 | 首期独立发布后置 | 先验证同仓源码消费，不建立发布流水线 |
| L6A-L03 | 首期不拆额外公共协议包 | 出现真实跨包共享冲突时再评估 |
| L6A-L04 | 远端状态未核验（见 L6A-002） | 不声称远端可达或同步 |
| L6A-L05 | 仓库没有真实游戏 Adapter 或游戏环境（L4 已由 L6.4 在 `packages/execution` 建立） | L4 以 fake Adapter 完成 E2；真实 Adapter E4 仍 Not Run，转交 L6.6 |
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

## L6.6 Integration Acceptance and Delivery

执行依据：
`ops/cability-system/ludens-l6-6-integration-acceptance-and-delivery-zh.md`
（本地 `ops/` 被忽略，不作为仓内交付）。详细审计与冻结记录见
`docs/tasks/l6-6-a-baseline-and-integration-freeze.md`；本小节是 L6.6
的唯一进度、状态与证据入口。

### L6.6 Scope

L6.6 把 L6.0--L6.5 的 Registry/Discovery/Resolver/Validation/Evolution、
L4 执行、P6 交接和 Core 稳定桥接入真实 MindRuntime 与至少一个真实游戏
Adapter，完成恢复、事件、证据和演进闭环验收。L6.6 不是重新设计
L6.0--L6.5；不新建第二 Registry/Journal/Interpreter/Executor/EventBus/
AgentLoop，不把游戏专属语义放进通用包。

### L6.6 Baseline（2026-11-17 22:40；F66 修订 23:25，Asia/Shanghai）

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 开始前无输出（工作树干净） |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `72aadecd79f2f17affc787cdec16d4542945cb94` |
| `git log -5 --oneline` | `72aadec`、`4f7dbe3`、`0682e98`、`4fde7d0`、`657f861` |
| `git log -20 --oneline` | 最近 20 条均为 L6.4/L6.5 记录、审计修复和小范围补测；未发现未解释改动 |
| `git diff --stat` | 开始前无输出（工作树干净）；当前差异仅为本批文档 |
| `node` / `npm` / `tsc` | `v24.14.1` / `10.9.0` / `5.9.3` |
| workspaces | `@ludens/capabilities`、`@ludens/core`、`@ludens/execution` 三个本地包 |
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0；实测 capabilities 251 pass、Core 1783 pass、execution 123 pass（A--F 前基线；A--F 后为 137 pass） |
| L6.0--L6.3 | 均 `Complete` |
| L6.4 | `Complete`；E4/跨进程/长时间恢复转交 L6.6 |
| L6.5 | `Implementation Complete — Pending L6.6 Integration Acceptance` |
| ADR 0019 | `Proposed`，未改为 `Accepted` |
| 真实 Adapter | 无 `SkillAdapterPort` 实现；Curio-Observer 仅只读遥测 |
| 真实游戏环境 | 未发现 1.20.1 服务端/测试世界/op 权限；B/E4 阻塞 |

说明：L6.4/L6.5 行中的 `1755`/`193` 是历史提交时的测试快照；当前 HEAD
实测 `1783`/`251`/`123`。本批只记录当前基线，不追溯改写历史批次。

### L6.6 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L6.6-A | Baseline、真实 Adapter 盘点、集成冻结、证据矩阵 | Audit/Freeze Done；Exit Blocked（真实 Adapter/环境未满足）；B 另需 L4-CG-06/07 gate + B-prep |
| L6.6-A5 | F66-A01--A04：L4 gap matrix、L4-CG/B-prep 依赖、`move_to` 原子性、事件完整性范围 | Done；F66 Review PASS |
| L4-CG | L4 Completion Audit & Gap Closure：关闭或接受 L4-CG-06/07，其余行 disposition | Done — Gate PASS（06/07 accepted；P1 返修 R6 PASS）；B 仍受 B-prep/真实环境阻塞 |
| B-prep | Adapter Preparation：包/依赖/环境/批准 | Not Started（B 前置；可与 L4-CG 并行） |
| L6.6-B | Real Adapter Port & Environment | Blocked：需 L4-CG gate PASS + B-prep READY |
| L6.6-C | Live MindRuntime / P1-P2-P6-P7 | Complete（E2；C0-C6；Review 三轴 PASS；代码提交 `264ffc5`） |
| L6.6-D | Semantic Verification & Bidirectional Events | Not Started（依赖 C；A-G01 前置） |
| L6.6-E | E3 Recovery / Long-Running / Fault Injection | Partial / Blocked：E1 FX、E2 DN-01..12、E3 20 边界全部完成；E4 Not Run；E Exit Gate NOT PASS |
| L6.6-F | Skill Conflict / Evolution / Real Game Acceptance | Not Started（依赖 D/E；A-G02 前置） |
| L6.6-G | Final Acceptance / Review / Delivery | Not Started |

B 入口依赖：

```text
L6.6-A (含 A5)
  ├─ L4-CG (L4-CG-06/07 + dispositions) ─┐
  └─ B-prep (approvals + environment) ───┼─► L6.6-B ─► C ─► D ─► E ─► F ─► G
                                          ┘
```

`L4-CG` 不是 B 的子任务，也不是 Adapter 工作；B 若发现 L4 缺口必须
回送 L4-CG，不能用 Adapter 补丁掩盖。

### L6.6-A 审计与冻结摘要

**唯一入口与所有权**

- `createMindRuntimeInst`（`packages/core/src/runtime/runtime.ts:2433`）是
  唯一 Runtime 工厂；借用/自有资源边界见
  `packages/core/src/runtime/types.ts:353-435`。
- Session 工具注册：`packages/core/src/runtime/runtime.ts:1647-1648`
  每 Session 新建 ToolRegistry 并注册系统工具与 `tools.initial`。
- P2：每 Session ToolRegistry/Dispatcher；`ToolAccessPolicy`
  （`packages/core/src/tools/dispatcher.ts:32-54`）只允许/拒绝，无 policy
  时副作用工具 fail closed。
- P7：`createSkillCapabilityProvider`
  （`packages/core/src/extensions/capability-provider.ts:536`）映射
  `SkillDiscovery`；工具为 `capability__list`/`resource__query`/
  `resource__read`（`extensions/resource-tools.ts:462/475/488`）。
- Management：`createSkillManagementTools`
  （`packages/core/src/skill-management/tools.ts:293`）注册
  `skill__manage`。
- Execution：`createSkillExecutionTools`
  （`packages/core/src/skill-execution/tools.ts:105`）注册
  `skill__execute/status/cancel/result`；
  `createSkillExecutionPort`（`packages/core/src/skill-execution/port.ts:84`）
  把 P6 ExecutionPort 映射到 L4。
- P6：Core `ExecutionRuntime` 仍是唯一外部交接/Journal/Notice 权威
  （`packages/core/src/runtime/runtime.ts:1854-1891`）。
- 事件：`createSessionEventBinding`
  （`packages/core/src/events/source-binding.ts:154`）负责 per-Session
  epoch/sequence/gap/drop 诊断；`events.sourcesForSession`
  （`packages/core/src/runtime/types.ts:241-270`）是可信 source 工厂。
- L4：`SkillAdapterPort`（`packages/execution/src/contracts.ts:161`）、
  `createSkillExecutionRuntime`（`packages/execution/src/runtime.ts:505`）
  是唯一通用执行接缝。

**真实 Adapter 盘点**

- Curio-Observer：`https://github.com/LudensAgent/Curio-Observer.git`，
  `main`，`v0.4.0-1-g716b638`，HEAD
  `716b638af15b9430d66206569ba76145186cb62e`；Minecraft 1.20.1/Fabric；
  Mineflayer SSE 桥只读，不接受控制命令。
- 验收 bot：`@curio-observer/acceptance-bot@0.1.0`，`mineflayer@4.39.0`、
  `mineflayer-pathfinder@2.4.5`，Node 22+，真实 22 场景，默认
  `127.0.0.1:25565`、离线 `Alex`。
- 没有 `SkillAdapterPort` 实现；Curio 桥/验收 bot 不能替代 Adapter。
- 未发现 1.20.1 服务端、`server.properties`、测试世界或 25565 监听；
  本地 `.minecraft` 仅有 `runtime/`；真实游戏环境不可运行。

**L4 Completion Gap Matrix（F66-A01；唯一状态源）**

“实现状态”只描述 L4 代码合同；“验收状态”描述是否已有真实/受控证据。
两者不可互相替代。L6.4/L4-I 的 `Complete` 表示 L4 合同与受控测试完成，
不等于真实 Adapter 集成已验收。

> 证据行号已按 L4-CG 修复后的代码基线刷新，并用函数/符号名标注；
> L6.6-A 初稿行号对应更早版本。语义判定不变。

| ID | L4 能力 | 实现状态 | 验收状态 | 证据/限制 | 门禁归属 |
|---|---|---|---|---|---|
| L4-CG-01 | Schema-1 Interpreter | Implemented | Accepted（L4-C, E1） | `packages/execution/src/interpreter.ts`；仅 schema 1，更高版本 dispatch 前拒绝 | B 可依赖 |
| L4-CG-02 | Base/Derived 共用同一 Runtime | Implemented | Not run（真实 E4） | `runtime.ts:928` `runBaseOperation`、`:1527` `runDerivedRoot`；L4-B/C | B/D |
| L4-CG-03 | Program counter、child path、loop/depth/call 预算 | Implemented | Accepted（L4-C, E1） | `interpreter.ts:382` `interpretNode`；`runtime.ts:1568` `recordLoopIteration` | B 可依赖；mid-loop 见 L4-CG-07 |
| L4-CG-04 | Per-action grant/revoke | Implemented | Not run（真实 revoke） | `runtime.ts:1016` `grantAuthority.check`；L4-D | B/Scenario G |
| L4-CG-05 | Effect ledger、reserve/settle | Implemented | Not run（真实预留） | `runtime.ts:1093` `adapter.reserveEffect`、`budget.ts:164` `settleEffects`；strict 仅在 Adapter 真实预留时 | B/D |
| L4-CG-06 | 动态 compute budget 收紧 | 未实现（显式接受 admission 快照） | Accepted（L4-CG；负责人批准 2026-11-18；E0/E1 分析） | compute 仍为 admission 固定快照；`grantAuthority.check` 在每个 Base Action 前检查；effect limit 可收窄；cancel 处理长执行；无独立 Provider | L4-CG 侧满足；B 仍受 B-prep/环境约束；复审条件见 L4-CG §CG-06 |
| L4-CG-07 | Mid-loop checkpoint | Implemented（含 L4-CG 修复） | Accepted（L4-CG；负责人批准 2026-11-18；E1 确定性 crash injection） | `reconcilePending` 按精确 operationId 对账；嵌套确认结果折叠后继续 IR；未完成 iteration 可能重计一次 loop budget，但不重放已 dispatch 副作用 | L4-CG 侧满足；B 仍受 B-prep/环境约束；真实 Adapter 复核在 E |
| L4-CG-08 | 同进程 file persistence/recovery | Implemented | Accepted（L4-G, E1/E2） | L4 material：`packages/execution/src/material-store.ts:714` `createFileExecutionMaterialStore`；P6 Journal 是独立跨层存储，不作为 L4 证据 | E3 |
| L4-CG-09 | 独立进程恢复验收 | Implemented（file stores） | Partial（E3 controlled cross-process） | 17→18 场景跨 OS process；原 executionId/materialRef/operationId、no replay、unknown 保持；E4 long-running Not Run | E3 |
| L4-CG-10 | 真实 Adapter operation reconciliation | Implemented（逻辑） | Partial（controlled durable Adapter） | `reconcilePending` + durable ledger；真实 Adapter E4 未运行；environment 变化 fail closed（本轮修复） | B/E |
| L4-CG-11 | Long-running/cancel/disconnect 验收 | Implemented（cancel 生命周期） | Partial | cancel requested/confirmed/unknown 与断线覆盖；120s long-running/队列/shutdown 矩阵 Not Run | E |
| L4-CG-12 | Domain validation 与语义目标验证 | Limited | Not accepted | `runtime.ts:1306` `adapter.validate`；仅 per-base `validate`；whole-skill verifier 在 D/A-G01 | D |
| L4-CG-13 | Result paging/授权读取 | Implemented | Accepted（L4-I） | `skill__result`；无已知缺口 | B 可依赖 |
| L4-CG-14 | Cancellation 语义 | Implemented | Partial | requested ≠ confirmed；E2/E3 覆盖 confirmed/unknown 与 cancel-dispatch 并发；真实 Adapter 停止确认未运行 | B/E |

说明：`L4-CG-15`（effect provenance/effect undo）不属于 L4 完整度行；
它是 A-G06/F 的“无 provenance 不得声称”限制，不能作为 B 可依赖项。

**L4-CG 门禁词汇与规则**

- `closed`：实现并有测试/证据；`accepted`：显式接受有界限制并记录证据；
  `deferred-with-owner`：仅用于不阻塞 B 的行，必须有 owner 和复审点。
- B 入口要求 `L4-CG-06`、`L4-CG-07` 为 closed 或 accepted；不能
  silent defer。`L4-CG-07` 的 B 前结论基于受控测试/代码分析；真实
  Adapter 复核属于 E，不作为 B 的前置证据。
- 其余行必须为 Implemented/Accepted，或通过 `deferred-with-owner` 明确
  分配给后续批次（B/D/E/F）；deferred 行在其批次完成前不得声称完成。
  例如 L4-CG-12 属于 D，L4-CG-10/11/14 属于 B/E。
- `L4-CG` 是 B 之前的独立工作流：只关闭或接受 L4 自身缺口，不重新
  实施 L4，也不是 Adapter 工作；B 发现新 L4 缺口必须回送 L4-CG。

**B-prep READY 标准**

`B-prep READY` 必须同时满足，owner 为操作者 + 架构负责人：

1. Adapter 包与 Mineflayer 依赖已批准并加入 workspace/lock；
2. 真实 Minecraft 1.20.1 服务端、测试世界、账号、op/命令权限可用；
3. grant 配置与 revocation 方式已确定；
4. 最小 Base 操作集合已批准（含 `move_to` 范围/超时）；
5. 运维/证据导出路径和故障注入方式已记录。

**冻结结论**

- 真实 Adapter 建议新增私有 workspace 包
  `packages/adapter-minecraft`，仅依赖游戏客户端库与
  `@ludens/execution` 公开合同；不导入 MindRuntime/AgentLoop/Session/
  Run/LLM；根 workspace/lock 变更需批准。
- Adapter 映射：`SkillAdapterPort` 是 L4 唯一接缝；
  `GameAdapterPort.getExecutionPort`/`getEventSource` 是可选方法，在
  Minecraft 组合中**不实现**；由组合层通过 `execution.port` 与
  `events.sourcesForSession` 单路接线。
- 环境身份：`adapterId="minecraft-mineflayer"`、`gameId="minecraft"`、
  `gameVersion` 由 `bot.version` 派生（测试环境预期 `1.20.1`，不得
  硬编码覆盖观察值）；`environmentRevision` 由 Adapter 本地 ledger
  按世界身份维护，不能伪造全局唯一性。
- Base 操作最小集：`observe`、`move_to`、`interact_block`；具体
  implementationId/version 是候选约定，B 注册时冻结；后两者及后续
  dig/place/attack 需要真实 grant/effect budget。
- Grant：组合层/操作者私有配置，按 Session 绑定；每次 base call 重新
  检查；父子共享预算；revoke 优先于版本固定。
- 事件：Mineflayer 事件源，Adapter 生成 sourceEpoch/sequence/
  sourceEventId；`supportsReplay=false`；上游事件丢失不可观察，必须
  记录；Curio SSE 只作可选人工/视觉证据。
- 恢复：file Registry/Journal/material store + Adapter operation
  ledger + 独立进程故障注入；覆盖阶段指引 §6.2 的 20 个边界；不重放
  unknown 副作用。
- Long-running 阈值：A 只冻结验收形状（wall-clock ≥ 120 秒且 ≥ 90 秒
  跨度内至少 2 个 progress/Notice，并包含一次真实取消）；具体数值为
  provisional，B 必须按真实 Adapter 限制重新冻结。

**ADR 0019 Decision 1--8 核对**

本批已逐项读取 Decision 1--8：独立包/单向依赖、Skill 分类/版本身份、
单一 Registry/生命周期、IR/Validator/Resolver/L4、三层授权/预算/P6 身份、
执行与事件双回流、事件身份/重连/缺口、状态所有权/恢复。当前代码与
冻结方案保持一致；ADR 仍为 `Proposed`，本批未修改 ADR 状态。

**E2/E3/E4/E5 证据计划**

| 等级 | 要证明什么 | 计划证据 | 当前 |
|---|---|---|---|
| E2 | live MindRuntime 组合与受控执行接线 | 真实 `createMindRuntimeInst` + 受控 Adapter + 真实 Registry/L4/P6；工具注册、P2/P7、execute/status/cancel/result、cross-session、fail closed；不证明真实游戏 | Not Run；C |
| E3 | 独立进程、持久化、重启与原 executionId 对账 | file Registry/Journal/material store + operation ledger + 独立进程故障注入；20 个边界；不重放；unknown 保持 unknown；L4-CG-07 的真实 Adapter 复核与 L4-CG-09 验收 | Not Run；B/C/E |
| E4 | 真实 Adapter 与真实游戏世界 | 真实 Base/Derived、Adapter operation/status/evidence、领域验证、真实事件（声明 completeness scope）、grant revoke、环境变化、恢复、冲突；L4-CG-06/07 已关闭/接受 | Blocked；B/D/E/F |
| E5 | 真实 L7 模型自主行为 | 真实模型 Session + 真实 Adapter；单独记录，不能用 E4 代替 | Not Run；无样本，不在 A 声称 |

E4/E5 不得互相替代；Fake Adapter 证据永远不能标为 E4。

**B 前置批准（未批准不得开始 B）**

1. 新增 `packages/adapter-minecraft` 私有 workspace 包，或批准等价
   Adapter 位置；不得把 Minecraft 逻辑放入通用包。
2. 加入 Mineflayer 依赖并确认 Node 22+。
3. 提供真实 Minecraft 1.20.1 服务端、测试世界、账号、op/命令权限。
4. 确认 grant 配置/revocation 方式与本地信任边界。
5. 确认最小 Base 操作集合。
6. 若 D/F 需要修改 `TrialExecutionFact`、`skill__manage` trusted input、
   conflict report reader 或新增 evidence store 接口，先提交最小变更、
   迁移/兼容和回归范围；不得把模型自报 interactions 接回工具。
7. 若需修改 L4 material schema/version，先提交迁移与向后兼容方案。
8. P6 status/schema 不变；任何变更需要独立 ADR 批准。
9. 批准 L4-CG 的 B 入口门禁：L4-CG-06 动态 compute budget 必须
   “实现或显式接受”；L4-CG-07 mid-loop checkpoint 必须用受控测试/代码分析
   给出“只重复计费”或“可能重复副作用”的结论；不得推给 Adapter。
10. 确认 B-prep 与 L4-CG 并行关系；B 只能在 L4-CG gate PASS 且
    B-prep READY 后开始。

**阻塞与缺口**

| ID | 内容 | 归属 |
|---|---|---|
| A-B01 | 无 `SkillAdapterPort` 实现 | L6.6-B |
| A-B02 | 无可运行 Minecraft 1.20.1 服务端/测试世界/op 权限 | 操作者/B |
| A-B03 | 无真实事件 epoch/sequence 证据 | B/D |
| A-B04 | 无 live MindRuntime L6 工具注册 | C |
| A-B05 | L4-CG 门禁未通过：L4-CG-06 动态 compute budget、L4-CG-07 mid-loop checkpoint 未关闭/接受 | L4-CG |
| A-B06 | B-prep 未完成：Adapter 包、Mineflayer 依赖、真实环境/op 权限、grant 配置未批准 | 操作者/B-prep |
| A-G01 | Trial `observed` 仍只按 output contract/literal root outputs；缺 domain validation 门控 | D |
| A-G02 | ConflictReport 正文未持久化；`conflictReportId` caller-supplied；`skill__manage conflict` 已拒绝 payload `interactions`（`tools.ts:197-201`），但缺少 trusted composition 注入真实 observations 的路径和按 reportId 读取/校验正文的入口 | F |
| A-G03 | `GameAdapterManifest.gameVersion` 不是可信 L4 环境 | 组合层 |
| A-G04 | `GameAdapterPort` 与 `SkillAdapterPort` 无内置桥；双事件入口可能重复 | 组合层 |
| A-G05 | Curio SSE 无 epoch/sequence；上游丢失不可观察 | B/D |
| A-G06 | 无 block/entity 因果 provenance；不得声称 effect undo | F |
| A-G07 | 台账历史测试计数与当前 HEAD 不同 | 本文件记录 |
| A-G08 | 真实 P6→L4→Adapter trial 尚未执行 | D/F |

### L6.6-A Acceptance Matrix

| ID | 验收项 | A 结论 | 证据/说明 |
|---|---|---|---|
| V66-01 | 前置阶段 | PASS（E0） | L6.0--L6.5 状态一致；计数差异见 Baseline |
| V66-02 | Real Adapter | BLOCKED | 无 `SkillAdapterPort` 实现 |
| V66-03 | Environment Identity | BLOCKED | 设计冻结；无运行环境 |
| V66-04 | Base Binding | BLOCKED | 设计冻结；无实现 |
| V66-05 | Real Operation | BLOCKED | 无真实 operation |
| V66-06 | MindRuntime Registration | NOT RUN | 无 live 注册 |
| V66-07 | P1/P2/P6/P7 | PARTIAL | 接缝审计；无 live 链 |
| V66-08 | Base Skill E4 | BLOCKED | 无真实游戏 |
| V66-09 | Derived Skill E4 | BLOCKED | 无真实游戏 |
| V66-10 | Semantic Verify | NOT RUN | A-G01 |
| V66-11 | Trial | PARTIAL | exact-hash/材料证据；无真实 trial |
| V66-12 | Continuous Events | BLOCKED | 无真实 source |
| V66-13 | Bidirectional Feedback | PARTIAL | 接缝 E1；无真实双向 |
| V66-14 | Event Identity | PARTIAL | Core binding E1；无真实 epoch |
| V66-15 | Event Ownership | PARTIAL | borrowed source 单测 |
| V66-16 | E3 Recovery | NOT RUN | 无独立进程真实恢复 |
| V66-17 | No Replay | PARTIAL | L4 受控测试；L4-CG-07 B 前受控结论未决，真实 Adapter 复核在 E |
| V66-18 | Long Running | NOT RUN | 无真实长时间运行；L4-CG-06/07 前置 |
| V66-19 | Environment/Grant Change | PARTIAL | 单测；无真实 Adapter |
| V66-20 | Conflict Evidence | NOT RUN | A-G02 |
| V66-21 | Conflict Regression | NOT RUN | 无真实冲突 |
| V66-22 | Conflict Counterexample | NOT RUN | 无真实反例 |
| V66-23 | Evolution Workflow | PARTIAL | E1 流程 |
| V66-24 | Evidence Retrieval | PARTIAL | conflict body 不可读 |
| V66-25 | Lifecycle | PARTIAL | E1；无真实 usage |
| V66-26 | Isolation | PARTIAL | 单测；无 live 多 Session |
| V66-27 | Persistence | PARTIAL | FileStore E1/E2；L4-CG-09 独立进程未运行 |
| V66-28 | Architecture | PASS（E0） | 静态扫描无重复实现 |
| V66-29 | Tests/Types/Coverage | PARTIAL | 本批 baseline 通过；L4-CG gate 与最终门禁未跑 |
| V66-30 | Review | PARTIAL | 基线 A 范围 `code-review` Standards/Spec R2 PASS；F66 修订 R1-R5 PASS；L6.6 最终 Review 未开始；`codebase-design` 对文档冻结不适用，B/C 实现时必须 |
| V66-31 | Delivery | PARTIAL | A 文档/台账；完整交付未完成 |

不得把 PARTIAL 解释为已完成；E4/E5 均未执行。V66-17/V66-18 保留
L6.6-A 批次当时的验证状态；L4-CG 本轮已在后方小节给出 CG-06/07 的
`accepted` disposition，不据此改写历史行。

### L6.6-A Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；L6.6-A 两文件、AGENTS 标准、台账惯例 | Changes requested（3 项 hard + 7 项 judgement）：提前声明 A Complete；A-G02 误称 `skill__manage conflict` 接受 `interactions`；`invoke` 被列为 `SkillAdapterPort` 成员；外部 Curio 路径未标明；恢复边界 19/20；独立文档复制台账状态；E0/E1 标注；行号 nit；V66-30 指向空 Review；世界身份与账号混淆 | A 状态改为 Audit/Freeze Done + Exit Blocked；修正 A-G02；`invoke` 移到 `BaseSkillImplementation`；标明同级仓库；补足 20 个边界；删除重复矩阵/批次状态；E0+E1 分离；修正行号；拆分世界身份与账号；填写本 Review Record |
| R1 | `code-review` | Spec；L6.6-A 任务/退出条件/证据等级 | Changes requested（10 项）：E5 证据计划缺失；L5 未进入所有权图；ADR Decision 1--8 未记录；baseline 缺 `git log -20`/`git diff --stat`；批准项缺 L4 material 迁移与 P6 status；A Complete 过早；A-G02 错误；long-running 阈值无真实依据；`getExecutionPort`/`getEventSource` 措辞；E0 未计既有 E1 回归 | 补 E5/E2-E5 计划；补 L5 所有权；补 ADR 决策表；补 baseline 行；补批准项；A 改为 Exit Blocked；修正 A-G02；阈值标 provisional；改为“不实现”可选方法；E0+E1 分离 |
| R2 | `code-review` | Standards；复核 R1 修复 | PASS（非阻塞 nit：`reserveEffect`/`settleEffect` 引用范围、`capability__list` 引用范围、baseline 措辞、独立文档 §8 状态、E2-E5 表重复、Completion 标题、Review 占位） | 修正引用范围；baseline 加“开始前”；独立文档移除重复证据表；B 行改为“需 §9 批准”；标题改为 Result；填写 Review Record |
| R2 | `code-review` | Spec；复核 R1 修复与 §8-A/§10.3/§0.2 | PASS（非阻塞：Completion 标题、Review 占位、V66-30 仍 PARTIAL） | 标题改为 Result；Review Record 填写；V66-30 保留 PARTIAL 并注明 A 范围 PASS、最终 L6.6 Review 未开始 |
| R3 | `code-review` | Standards；复核 R2 nit 修复、引用、去重与最终状态 | PASS（无阻塞；1 项 nit：R2 nit 计数 6/7） | 计数改为 7；确认 `reserveEffect`/`settleEffect` 与 `resource-tools` 引用、E2-E5 去重、Review Record、状态一致 |
| R3 | `code-review` | Spec；复核最终文档与 §8-A/§10.3/§0.2 | PASS（无实质问题；同一 nit） | 计数改为 7；确认 A 非 Complete、E2-E5 计划、L5/ADR/baseline/批准项、A-G02 与 V66-30 诚实 |

#### F66 Revision Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| F66-R1 | `code-review` | Standards；F66-A01--A04 | Changes requested（H1 独立文档重复持有 L4-CG 状态/门禁/批准；J1 L4-CG-08 证据误引 P6 Journal；J2 L4-CG-03 与 07 重复 mid-loop；J3 L4-CG-15 超出状态分类；J4 门禁词汇/READY 标准；J5 提前 Done；J6 move_to 与 ADR 2.1 局部重规划冲突；J7 批次行遗漏 L4-CG；L4-CG-14 引用） | L4-CG 矩阵/门禁/批准归台账；修正材料 store 证据；合并 mid-loop 到 07；移除 15；定义 closed/accepted/deferred-with-owner 与 B-prep READY；改 Proposed；允许有界局部重规划；补批次行与引用 |
| F66-R1 | `code-review` | Spec；F66-A01--A04 | Two material（A exit 与 B gate 混淆；L4-CG gate 规则排除 D 批次）+ minor overclaim | 分离 A exit/B gate；允许后续批次 deferred-with-owner；改 Proposed |
| F66-R2 | `code-review` | Standards；复核修复 | Changes requested（残留循环 B gate；§10 “已纳入”措辞） | 移除循环行；改为“已提出，待 Review” |
| F66-R2 | `code-review` | Spec；复核修复 | Changes requested（A exit 仍含 L4-CG；gate 规则排除 L4-CG-12；§10 overclaim） | 修正 A exit/B gate；允许 L4-CG-12 归 D；修正措辞 |
| F66-R3 | `code-review` | Standards；复核 | Finding（L4-CG-07 要求 B 前真实 Adapter 测试，形成循环；§5.10 未同步） | B 前改为受控测试/代码分析结论；真实 Adapter 复核移 E；同步 §3.5/§5.10/§8.1/台账 |
| F66-R3 | `code-review` | Spec；复核 | PASS（mid-loop 修复后无新缺口） | 保留 A Exit Blocked/B Not Started/E4-E5 未执行 |
| F66-R4 | `code-review` | Standards；复核 | Finding（B 入口表仍含“真实 Adapter 与真实环境验收”循环行） | 移除该行；B gate 仅保留 L4-CG-06/07 + B-prep READY |
| F66-R4 | `code-review` | Spec；复核 | PASS（无循环；状态诚实） | 无代码/合同变更 |
| F66-R5 | `code-review` | Standards + Spec；最终复核 | PASS（B gate 两行、A exit/B gate 分离、状态一致、无矛盾） | 关闭 F66 修订 |

```text
Code Review (L6.6-A)
- Mandatory skill: mattpocock/skills / code-review（实际调用两轴 Review）
- Specialized skills: none
- Reason for specialized review: 本批为文档审计/冻结，无模块边界、公共接口或
  执行代码变更；codebase-design 不适用，B/C 真正实现 Adapter/组合时必须执行；
  diagnosing-bugs 不适用；differential-review 未安装，Not Run
- Review rounds: 8（基线 R1-R3；F66 修订 F66-R1-R5）
- Findings fixed: 基线 R1 20 项 + R2 nit 7 项 + R3 1 项；F66-R1 10 项、
  F66-R2 4 项、F66-R3 1 项、F66-R4 1 项
- Remaining findings: none blocking；V66-30 保持 PARTIAL（L6.6 最终 Review
  未开始）
- Final result: PASS（L6.6-A + F66 修订范围）
```

### L6.6-A Result（Audit/Freeze Done；Exit Blocked）

L6.6-A 的审计、盘点和冻结工作已完成，A 范围 `code-review` 两轴
R2 PASS；F66-A01--A04 已纳入 L4 Completion Gap Matrix、`L4-CG`/
`B-prep` 依赖、`move_to` 原子性边界和事件完整性范围（F66 Review PASS）。
A 的阶段退出条件因缺少真实 `SkillAdapterPort` 实现、可信环境身份和
真实效果证据而 **Blocked**；真实游戏环境亦不可运行。B 还额外要求
L4-CG gate PASS（L4-CG-06/07 关闭或接受）且 B-prep READY。L6.6 整体
Not Complete；E4/E5 未执行。

---

## L4-CG — Execution Completion & Recovery Gate

> 本小节是 L4-CG 本轮的详细实施与证据记录。正式状态仍由本文件的
> L4 Completion Gap Matrix、门禁词汇与 B 入口规则持有；本小节不建立
> 第二套状态源，也不改写历史批次的测试数字或历史状态。

### CG-00 — Baseline & Contract Revalidation

- 基线：`dev/execution` = `origin/dev/execution` =
  `integration/l3-platform` = `00ab589`；
  `git merge-base --is-ancestor origin/integration/l3-platform
  origin/dev/execution` exit 0；开始时工作区干净，无其他 worktree 占用
  该分支。此前审计 HEAD `7ca2bbb` 的矩阵已随统一基线合并。
- 环境：Node v24.14.1，npm 10.9.0；workspace 为 `@ludens/capabilities`、
  `@ludens/core`、`@ludens/execution`、`@ludens/cognitive-resources`。
- 环境修复（非代码）：首次 Core 验证因 `node_modules` 缺少
  `@ludens/cognitive-resources` 的 workspace link 而失败；执行
  `npm install` 恢复 link，`package-lock.json` 无变化。修复前该失败不是
  L4/Core 代码缺陷。
- 基线结果（L4-CG 修复前）：
  - execution：`npm run typecheck` exit 0；`npm test` 137 pass / 0 fail。
  - core：`npm run typecheck` exit 0；`npm test` 1812 pass / 0 fail。
- Gap 复核：CG-01～14 的实现入口与受控测试重新对齐 F66 矩阵；未发现需要
  新增 CG 行的 L4 缺口。发现一项实际恢复缺陷，归入 CG-07 修复。E3/E4/E5
  均未运行，历史 E1/E2 证据未被冒充为本轮新证据。

### CG-07 — Mid-loop Checkpoint & Recovery Safety

**状态模型（按实际持久化顺序）**

| 崩溃窗口 | 持久化事实 | 恢复语义 |
|---|---|---|
| iteration 开始前 | 无 | 不产生副作用；预算未计 |
| iteration 预算已计、operation 未 prepare | `budget.loopIterations` 已增 | 未完成迭代在恢复时可能再计一次 |
| `prepared` 已写入 | pending `prepared` + reservation + call charge | 复用 charge/reservation；按当前 grant/effect limit 重新校验；同 operationId 重试 |
| `dispatching` 已写入、invoke 前 | pending `dispatching` | 只按原 operationId 查询；Adapter 无法确认时保持 unknown，不盲目重放 |
| invoke 已发生、结果未返回 | pending `dispatching` | 异常时按原 operationId 查询一次；确认则折叠，否则 unknown |
| Adapter 已返回、L4 未落盘结果 | pending `dispatching` | 恢复按原 operationId 对账并保存原结果 |
| Base Call 结果已落盘、iteration 未完成 | `program.calls[path]` 已保存 | 复用输出，不再次 dispatch；该 iteration 预算可能重计一次 |
| iteration completed 已落盘 | `completedLoopIterations` 已保存 | 不重复计费/执行 |

**本轮发现的缺陷（needs-fix，已修复）**

- 崩溃发生在“嵌套 Base Operation 已 dispatch、Adapter 已知结果、L4 尚未
  落盘”的窗口时，旧恢复路径把结果记到 root 身份上，并将整个 derived
  execution 标记为 `completed` 后直接返回，剩余 IR 步骤不再执行。
- 修复内容（`packages/execution`）：
  - `PendingOperation` 增加可选 `callId`、`ref`；dispatch 的 `prepared` 与
    `dispatching` checkpoint 都持久化精确 IR call id 与 base ref。旧
    checkpoint 缺失时优先复用已有 call report 的精确身份，否则回退到
    path/root ref，并在 README 标注该证据限制。
  - `reconcilePending` 对确认的嵌套结果写入精确 call path；derived root
    折叠结果后继续 IR walk；只有确认的 base root 在 reconciliation 处结束。
  - 确认结果替换同一 path 之前的 unknown call report，并按 prior call
    output 精确替换 `observedEffects` 中该 operation 贡献的额度。
  - 恢复时清除旧的 unknown `error`/`stopReason`/`endedAt`，避免完成报告
    携带过期的 unknown 终止事实。
  - `settleEffect` 合同明确按 operationId 幂等：恢复可能重试 settlement。

**确定性证据（E1：受控 Fake Adapter + in-memory store）**

- `packages/execution/test/interpreter.test.ts` 新增 crash-injection
  harness 与场景：
  - 嵌套 dispatch 后崩溃：崩溃前 Adapter 仅收到 O1；恢复按 O1 对账，
    invoke 总次数为 1 次 O1 + 后续 c2，无 O2；报告 ref/kind/callId/output
    与已保存结果一致。
  - iteration completion 落盘前崩溃：已保存 call 被复用，output/evidence
    保留；3 个迭代的 loop budget 为 4（未完成 iteration 重计一次）；
    无重复 dispatch。
  - `prepared` checkpoint 崩溃：恢复不查询、使用同一 operationId、
    call charge 保持 1、reservation 同 id 重入 2 次、settle 1 次。
  - 已 parked unknown 后确认：旧 unknown call report 与 observed effects
    被确认事实替换；剩余 IR 继续；无过期终止字段。
  - 未确认 effect boundary：
    - derived root：lookup 返回 completed 但 `effectsKnown: false` 时，
      execution 状态保持 `unknown`（phase unknown、pending 保留、
      `stopReason: unknown_side_effect_pending_reconciliation`），不得报告
      `completed`；后续确认 effects 后恢复 IR 并执行剩余步骤。
    - base root：保持 `completed` + `completeness: unknown` +
      `stopReason: effect_boundary_unknown`，与正常 dispatch 路径一致。
    - 重复的未确认对账不覆盖已记录的 call output/effects；后续确认仍以
      原始记录为 provenance。
- 既有测试继续覆盖：base root 精确 id 对账、unknown 不重放、异 id 保持
  unknown、prepared 在收紧 grant/effect limit 下失败、取消与 unknown 边界。
- 未 crash-inject “`dispatching` 写入后、invoke 前”这一瞬时窗口；现有
  unknown/no-replay 测试覆盖其保守行为（不会以新 id 重放）。

**结论**：`accepted`（负责人批准 2026-11-18）。已 dispatch 的 Base
Operation 不会重放。按 §4.6 记录：

- 接受的限制：未完成 iteration 在 completion checkpoint 落盘前崩溃时，
  恢复可能把该 iteration 的 loop budget 再计一次。
- 适用条件：schema-1 derived IR 的 `repeat`/`foreach` 迭代；只在恢复
  路径发生，正常执行不重计。Base root 没有 loop 语义，不适用。
- 最坏影响：恢复后的 loop 计数比实际执行次数多 1；不会重复游戏副作用，
  不会绕过 `maxLoopIterations`，不会把 unknown 改写成 completed；报告
  仍说明 partial/complete。
- 不引入更重 checkpoint 的理由：持久化 iteration-in-progress 会新增恢复
  状态、写入顺序和并发窗口；当前重计只在崩溃窗口发生一次，且不改变
  副作用/预算安全，收益不足以为 L4-CG 最低门禁增加该复杂度。
- 后续复审条件：真实 Adapter/E3 显示该重计造成不可接受的预算浪费，或
  业务需要精确的“已执行迭代”账本时，再引入 iteration-start checkpoint。

### CG-06 — Dynamic Compute Budget Shrink Decision

**四类预算区分**

| 类型 | 当前语义 | L4-CG 结论 |
|---|---|---|
| Compute/control（calls、loopIterations、depth） | admission 固定快照，累积上限；depth 由固定 IR 结构约束 | 接受快照，不新增动态 Provider |
| Effect | reserve 预扣、settle 结算；per-action limit 只能收窄 | 保持；不当作 loop/call 预算 |
| Wall-clock | L4 无独立执行 deadline；依赖 Adapter bounded operation、AbortSignal 与 cancel | 保持；本批不新增 timeout |
| Grant/permission | 每次 Base Action 前调用 `grantAuthority.check` | 保持；revoke 阻止下一次 dispatch |

**需求分析（摘要）**

- 当前产品任务没有“执行中收紧剩余 calls/loops 且继续完成”的明确需求；
  L6 resolve-time 已给出静态预算，操作者可用 grant revoke 阻止下一次
  动作，或用 cancel 终止执行。
- `maxDepth` 由固定 IR 结构决定，动态收紧没有实际语义。
- 长时间 derived 循环希望提前停止时，cancel 是现有边界；它可能以
  unknown 结束（副作用边界未确认），不会伪装成确定 cancelled。
- 多 Session 预算公平、动态配额属于 Core/P6 策略层，不是 L4 最低门禁。
- 新增 provider 会引入第二预算权威、跨层 identity、恢复读取、单调性与
  审计合同；当前没有足够需求支持该复杂度。

**批准与限制（方案 A）**

- compute/control 预算在 admission 固定；执行中外部新预算值不会改变已
  授权快照；每个 Base Action 仍重新检查 grant；effect limits 可按现有
  合同收窄；正在执行的 Base Operation 不会仅因预算更新被强制中断。
- 长执行的额外控制通过 cancel、grant revoke、Adapter bounded operation
  处理；不能在不终止执行的情况下仅缩小“剩余迭代次数”。
- 最坏影响：执行最多消耗 admission 快照授权的预算；提前停止可能得到
  partial/unknown，而不是优雅的部分完成。
- 复审条件：出现明确的“执行中单调收紧并继续”产品需求，或引入多
  Session 预算公平策略时，重新评估方案 B。方案 B 必须满足：可信
  authority、只收紧不扩大、绑定精确 executionId/material、在定义的
  dispatch/checkpoint 边界采样、恢复时取已用与限制的更严格值、可审计、
  provider 不可用时 fail closed、不得新增第二 budget ledger、不得把
  中途强停报告为确定 cancelled。
- 本项 `accepted` 由负责人于 2026-11-18 批准；不描述为“动态预算已实现”。

### CG-R — Remaining Gap Disposition

| ID | 能力 | 最终 disposition | 后续归属/证据 |
|---|---|---|---|
| CG-01 | Schema-1 Interpreter | closed | 既有 L4-C/E1 接受；B 可依赖 |
| CG-02 | Base/Derived 同一 Runtime | deferred-with-owner | L6.6-B/D 真实组合 E4 |
| CG-03 | Program counter / loop/call/depth | closed | L4-C/E1；mid-loop 残留在 CG-07 accepted |
| CG-04 | Per-action grant/revoke | deferred-with-owner | L6.6-B/E2（真实 revoke） |
| CG-05 | Effect reserve/settle | deferred-with-owner | L6.6-B/D 真实 Adapter 预留 |
| CG-06 | Dynamic compute budget | accepted | 本轮；负责人批准；复审条件见上 |
| CG-07 | Mid-loop recovery | accepted | 本轮；E1 crash injection；真实 Adapter 复核在 E |
| CG-08 | 同进程 file persistence/recovery | closed | 既有 L4-G E1/E2；不引用 P6 Journal |
| CG-09 | 独立进程恢复 | Partial（E3；E4 Not Run） | L6.6-E E3 受控跨进程；E4 继续 |
| CG-10 | 真实 Adapter reconciliation | Partial（controlled durable Adapter） | 真实 Adapter E4 待 B |
| CG-11 | Long-running/cancel/disconnect | Partial（cancel/disconnect；long-running Not Run） | L6.6-E E4 继续 |
| CG-12 | Domain/semantic validation | deferred-with-owner | L6.6-D |
| CG-13 | Result paging/authorized read | closed | L4-I 既有接受 |
| CG-14 | Cancellation semantics | Partial（confirmed/unknown；真实 Adapter 停止确认待 B） | L6.6-B/E 继续 |

- E3/E4/E5 未运行项保持 Not Run；本轮没有把受控 crash injection 标记为
  独立进程 E3，也没有把 Fake Adapter 标记为 E4。
- 未新增 CG-15 或把 L3/L5/L6/P6 问题改写成 L4 缺口。

### CG-Final — L4 Completion Gate Review

- 最终验证（本轮实测）：
  - `npm run typecheck --workspaces` exit 0（4 个 workspace）。
  - `npm test --workspaces`：capabilities 251 pass、cognitive-resources
    260 pass、core 1812 pass、execution 141 pass；0 fail。
  - execution coverage：line/function 100%；branch：`runtime.ts` 96.92%、
    `interpreter.ts` 99.34%、`description.ts` 99.23%，其余模块 100%
    （module scope）。
  - L4 定向恢复测试覆盖 prepared retry、dispatching exact-id 对账、
    unknown no-replay、Adapter completed/L4 未落盘、call result 已存/
    iteration 未完成、loop budget 恢复语义、grant revoke between actions、
    partial completeness、cancellation unknown vs confirmed。
- 提交：`cd76bc3`（`fix(execution): resume derived ir after exact
  operation reconciliation`，7 files）；`9d088c3`
  （`fix(execution): park derived recovery when the effect boundary is
  unknown`，3 files）；`81d4d60`（`docs(execution): record l4 completion
  and recovery gate`）及 P1 返修台账的最终 docs commit。
- 依赖边界：`packages/execution` 不依赖 Core、Session/Run、LLM、游戏 SDK；
  `@ludens/capabilities/resolution/fixed-description` 是允许的固定描述合同；
  未创建第二个 Execution Runtime/Journal/Notice/Budget Ledger；operationId
  与 P6 executionId 仍分离。
- Gate 结论：L4-CG-06/07 均为 `accepted`（负责人批准），其余行有明确
  disposition；R4 Standards + Spec 均 PASS，但 Gate 记录后复核发现
  P1（derived execution 在 effect boundary unknown 时误报 completed），
  R6 Standards + Spec 均 PASS，**L4-CG Gate PASS**。L6.6-B
  仍不能启动：
  B-prep READY 与真实 Minecraft 1.20.1 Adapter/环境/账号/证据路径未满足，
  E3/E4/E5 未运行。

#### CG-07 Post-gate P1 Repair（2026-11-18）

- 发现：Gate 记录后复核发现 P1 —— derived root 的 reconciliation 在
  Adapter 返回 `status: "completed"`、`effectsKnown: false` 时仍写入
  `program.phase`/`report.status` = `completed`，但剩余 IR 尚未执行，
  P6/Core/上层可能据此误判整个 Skill 已结束。
- 修复：该组合且 root 为 derived 时，execution 与 phase 保持 `unknown`，
  pending 保留，`completeness: unknown`，`stopReason:
  unknown_side_effect_pending_reconciliation`；`start()` 返回状态与持久化
  report 一致。completeness 规则统一为
  `needsReconciliation || boundaryUnknown → unknown`，覆盖 base root 的
  同类未确认边界；base root 无剩余 IR，状态仍为 `completed` +
  `stopReason: effect_boundary_unknown`。
- 测试：两阶段回归断言 unknown → confirmed；确认后剩余 IR 继续执行、
  原 operationId 不重复调用、最终 completed 只在剩余 IR 完成后产生。
- Review：R5 Standards + Spec delta（结果见下表）。
- 提交：`9d088c3`（`fix(execution): park derived recovery when the
  effect boundary is unknown`）；本 P1 返修台账随最终 docs commit 提交。

#### L4-CG Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；CG-07 修复 + 测试 + README | Changes requested（README 未记录合同/恢复语义；旧 checkpoint fallback 需显式记录；settleEffect 幂等说明；测试/harness judgement） | 更新 README/contracts；harness 改 `Promise<void>`；记录 fallback 与 settlement 限制 |
| R1 | `code-review` | Spec；CG-07 A–E、门禁词汇、E1 边界 | Changes requested（已记录 unknown call 在后续对账时保留过期证据；`CallOutput.callId` 误用 path；legacy ref fallback） | 确认结果替换旧 call report/observed effects；持久化 `callId`；补测试；README 记录 fallback |
| R2 | `code-review` | Standards；复核 R1 修复与新增 delta | PASS（非阻塞：README 可补确认结果替换说明） | 补 README 说明；补 legacy 身份复用说明 |
| R2 | `code-review` | Spec；复核 R1 修复与恢复语义 | Changes requested（2 blocking）：未确认 effect boundary 的 reconcile 误报 `complete`；重复未确认对账覆盖 `program.calls` 导致 effect replacement provenance 偏移（minor：reserveEffect 幂等说明已存在于合同） | reconcile 增加 `effect_boundary_unknown`/`completeness: unknown`；未确认对账不覆盖已记录 call output；补两阶段 unknown→unknown→confirmed 回归 |
| R3 | `code-review` | Standards；最终 delta 与 L4-CG 台账 | Changes requested（占位符与提前 PASS；行号引用失效；coverage 表述） | 刷新行号；修正 coverage；填写 R3 记录 |
| R3 | `code-review` | Spec；最终 delta、CG-06/07 与台账 | Changes requested（CG-07 结论缺 §4.6 五项；台账占位符与提前 Gate PASS 表述） | 补齐 CG-07 五项；填 R3 记录；R4 记录后结案 |
| R4 | `code-review` | Standards + Spec；复核 R3 修复与最终 diff | PASS（三项 R3 Standards 修复与两项 R3 Spec 修复均确认；行号/coverage 与代码一致；无新阻塞） | 记录最终 PASS；结案 L4-CG-07 代码与台账 |
| R5 | `code-review` | Standards；P1 effect-boundary 返修 | Changes requested（completeness 未包含 parksDerivedExecution；行号再次失效；P1 提交前向引用；README 未限定 reconciliation 场景） | completeness 加入 parksDerivedExecution；刷新行号；移除前向提交引用；README 限定 resume reconciliation；补 prior-unknown/effectsKnown-true 回归 |
| R5 | `code-review` | Spec；P1 effect-boundary 返修 | PASS（6 项要求全部满足；非阻塞：提交前向引用） | 提交引用改为最终 git log |
| R6 | `code-review` | Standards + Spec；复核 R5 修复与最终 diff | PASS（completeness 泛化为 `needsReconciliation || boundaryUnknown` 确认；base-root/derived 语义、行号、README/台账一致；无新阻塞） | 恢复 Gate PASS；记录 P1 返修提交 |

```text
Code Review (L4-CG-07 implement)
- Mandatory skill: mattpocock/skills / code-review（实际调用两轴 Review）
- Specialized skills: codebase-design
- Reason for specialized review: `PendingOperation` 共享合同新增精确
  identity 字段，恢复路径的 terminal/resume 职责分离属于接口/接缝变更
- Review rounds: 6（R1 两轴、R2 两轴 delta、R3 最终 delta + 台账、
  R4 复核 R3 修复；R5 P1 effect-boundary 返修；R6 复核 R5 修复）
- Findings fixed: R1 Standards 1 hard（README）+ 5 judgement（3 修复：
  legacy 证据说明、settleEffect 幂等、harness；2 保留并说明）；R1 Spec
  3 项（stale evidence、callId、legacy fallback；2 修复、1 记录）；
  R2 Spec 2 blocking（未确认 boundary 误报 complete、重复未确认对账
  覆盖 provenance）；R2 Standards PASS；R3 Standards 3（占位符/提前
  PASS、行号引用失效、coverage 表述）；R3 Spec 2（§4.6 五项、台账
  占位/PASS）；R5 Standards 4（completeness 漏 parksDerived/后续泛化、
  行号、提交前向引用、README 范围）；R6 无新发现
- Remaining findings: none blocking；保留的非阻塞项为测试设置重复与
  replacement/append 两种证据累积规则并存（既有模式，不在本批扩大
  重构）；failed/rejected reconcile 的 stopReason 仍为
  `adapter_reconciled`（completeness 已 unknown，不与文档冲突）
- Final result: PASS（L4-CG-07 代码与文档范围；R6 Standards + Spec 均 PASS）
```

---

## L6.6-C — Live MindRuntime / P1-P2-P6-P7（E2）

> 本节是 L6.6-C 的正式证据入口。状态：Complete（E2）。执行依据为
> `ops/cability-system/ludens-l6-6-c-e-serial-implementation-guidance-zh.md`
> §3；任务说明与批次记录见
> `docs/tasks/l6-6-c-e-live-runtime-and-recovery.md`（不持有正式状态）。

### C0 Baseline

- 分支 `dev/cability-system`；开始 HEAD
  `d433b7a897c2e4852b0c23f63ea94856a3e9e6c5`；工作树干净；未
  reset/rebase。
- L4-CG-06/07 已 `accepted`（负责人 2026-11-18）；L4-CG-09/10/11/14
  仍由 E 承接。
- `createMindRuntimeInst` 是唯一工厂；C 不依赖真实 Minecraft Adapter，
  不修改 Adapter 仓库。

### C1--C5 Evidence

- 测试 support：
  - `packages/core/test/fixtures/live-skill-composition.ts`
  - `packages/core/test/fixtures/live-skill-test-helpers.ts`
- 测试：
  - `packages/core/test/runtime/live-skill-composition.test.ts`
  - `packages/core/test/runtime/live-skill-execution.test.ts`
- 真实组件：`createMindRuntimeInst`、Session/Run/AgentLoop/Dispatcher、
  P2 ToolAccessPolicy、L6 `createSkillRegistry`/`createSkillDiscovery`/
  `createSkillResolver`/`createSkillValidator`、P7
  `createSkillCapabilityProvider` + `resource__query/read`/
  `capability__list`、`createSkillManagementTools`、
  `createSkillExecutionRuntime`、`createSkillExecutionPort`、
  `createSkillExecutionTools`、P6 `ExecutionRuntime`/Journal/Notice。
- Controlled 替换：确定性 scripted ModelProvider、`SkillAdapterPort`、
  `SkillGrantAuthority`、时钟。
- E2 正向：8 个冻结工具真实注册路径（4 个在 adapter view，4 个 P6
  execution tools 经调用证明）；Base 与 Derived 均从 Runtime 公共入口
  `skill__execute` 执行；Derived 两个有序 Base Call 共用一个 P6
  executionId，两个独立 operationId；status/result 读取同一 execution；
  result 分页与 stale cursor；cancel requested → Adapter 确认后
  cancelled；Adapter 不确认时保持 unknown。
- E2 负向：未注册/未披露工具、P2 deny、payload 注入 grant/executionId、
  unknown skillId/stale hash/invalid version、错误 contentHash/latest
  read、跨 provider query、implementation unavailable、admission grant
  revoked、environment change、effect reservation rejected、per-action
  grant revoked、identity 5 字段逐一 mismatch、operation-status lookup
  返回不同 operation、invoke throw、derived 中途 unknown 不继续、derived
  第二个 child call 前 grant 撤销、derived 预算不足在 resolve 拒绝、
  不支持 IR schema、跨 Session status/cancel/result。
- 身份链：Tool Call/Tool Result → P6 executionId → L4 materialRef →
  report call path/callId → Adapter operationId；由 transcript、Journal、
  material 与 controlled Adapter 记录分别断言。
- Ownership：Runtime shutdown 不关闭调用方 SessionStorage/stores/adapter/
  L4；测试在 shutdown 后继续读取 Session 记录、material、Adapter 与 L4
  status。Catalog 所有权为传入即转移，harness shutdown 关闭其 Registry。

### Accepted limitations（C）

- Core 的 `createSession` 同一时刻只允许一个 active composition；C5 的
  Session 隔离以“关闭 A → 创建 B”证明，同时验证共享 P6 Journal/L4
  material/Adapter 未被关闭。不是并发双 Session 证据。
- per-Session Event Binding 独立性由既有 E1
  `packages/core/test/events/source-binding.test.ts` 覆盖；C 组合无事件源。
- “相同 idempotency key + 不同 material”无法由 P1 唯一 tool call id 在
  公共入口产生；该 seam 由既有 E1
  `packages/core/test/skill-execution/bridge.test.ts` 覆盖。
- Derived 中途失败时 L4 `untriedPaths` 为空；剩余 IR 可由固定 IR 和已
  保存 path 推断，但 L4 不显式列出。该限制由 E 的恢复语义复核。
- 预算扩大在 L6 resolve 阶段拒绝（`maxCalls: 1` 对两个 call）；L4
  admission 的 `granted >= request` 是防御性复核，正常描述不会触发。
- C4 的 closure/order/edges/fingerprint 篡改负向由 L4 既有 E1
  `packages/execution/test/**` 覆盖；C 证明 Runtime→L6→L4 的真实组合路径，
  不重复 L4 内部篡改矩阵。
- 无真实 Minecraft Adapter/模型请求；证据为 E2，不是 E4/E5。

### C6 Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| C-R1 | `code-review` | Standards + Spec；C1-C5 新增文件 | Standards PASS（无 hard；judgement）；Spec Changes requested（未披露工具、ref/资源负向、effect/identity/op-status、running status、derived status、unsupported IR、cancel race、文档同步） | 真实 validator、共享 helper、精确 invoke 计数、catalog close、删除 C 阶段 E scaffolding；补 8 项负向与 running/derived 读取；cancel 改 gate |
| C-R2 | `code-review` | Standards + Spec；复核 R1 修复 | Standards PASS；Spec NOT PASS（unknown skillId/version、跨 provider 断言、coexistence、预算/grant、identity 单字段、注入混用、single-P6 断言、cancel boundary、台账） | 三种 ref、精确 provider 拒绝/无泄漏、per-action grant、5 字段 identity、拆分注入、Journal executionId 记录、derived grant revoke、cancel call status/pending |
| C-R3 | `code-review` | Standards + Spec；复核 R2 修复 | Standards PASS（nits：字面量/未用 import/文档 provenance）；Spec NOT PASS（预算 live case、latest read、no-leak、untriedPaths 恒真、台账 limitation） | 预算 resolve 拒绝、latest read、no-leak 断言、删除恒真断言并记录 untriedPaths 限制、台账补 limitation |
| C-R4 | `code-review` | Standards + Spec；最终 delta | Standards PASS；Spec PASS（C4 closure/order 为 L4 E1 carryover；ownership 补 SessionStorage 读取后由 R5 复核） | 记录 non-blocking nits；补台账 limitation/E1 carryover；C6 evidence 收尾 |
| C-R5 | `code-review` | Standards + Spec；SessionStorage ownership delta | Standards PASS；Spec PASS（SessionStorage 在 runtime.shutdown 后仍可读；catalog close 之前） | 关闭 C Review；non-blocking 措辞 nit 记录在下方 |
| C-D1 | `codebase-design` | 组合 harness 深度/接缝/所有权 | PASS（深模块、真实 seam、所有权明确；记录判定） | 关闭 C design 复核 |

```text
Code Review (L6.6-C)
- Mandatory skill: mattpocock/skills / code-review（实际调用两轴 Review）
- Specialized skills: codebase-design
- Reason for specialized review: Runtime/L6/L4/P6/P7 跨层组合、资源所有权、
  Session 隔离与工具接缝
- Review rounds: 5（C-R1--C-R5，两轴）+ C-D1 design
- Findings fixed: R1 Spec 8 项 + Standards 6 项；R2 Spec 9 项；R3 Spec 5 项；
  C-R4/C-R5 ownership 与台账收尾
- Remaining findings: none blocking；non-blocking nits：runWhenIdle 冗余
  trigger 赋值、mismatchedIdentity 字面量、ownership 测试 double close、
  “不关闭 adapter”措辞应理解为不 dispose/不使其失效（Runtime 仍调用
  Adapter 自有 shutdown hook；controlled fake 未定义该 hook）
- Final result: PASS（L6.6-C E2 范围，Standards + Spec + codebase-design）
```

### C6 Verification

- `npm run typecheck --workspaces`：4 个 workspace exit 0。
- `npm test --workspaces`：capabilities 251、cognitive-resources 260、
  core 1845、execution 141；0 fail。
- C 定向：`live-skill-composition.test.ts` + `live-skill-execution.test.ts`
  共 33 tests pass。
- Coverage：`node --test --experimental-test-coverage
  "test/runtime/live-skill-*.test.ts"` exit 0；Node 的报告范围是产品
  `src` 模块，四个新增文件均为 `test/**` 测试 support，不在产品覆盖率
  范围内。本批无生产代码变更，execution 100% line/function 与 core
  既有覆盖率基线不变；新增文件不进入包导出或生产调用路径。
- 代码提交：`264ffc5`（`test(core): cover live mind runtime skill
  execution`，4 files）；本文档提交以 git log 为准。

---

## L6.6-E — E3 Recovery / Long-Running / Fault Injection

> 状态：**Partial / Blocked**。E3 受控跨进程对账已有证据；E2 20 个边界中
> 18 个场景通过；#14/#15/#16/#19 为 PARTIAL；E4
> long-running 未执行；**E Exit Gate NOT PASS**。不得将 E 标记 Complete。

### E0 Persistence Topology

| 状态 | Owner | 位置 | 恢复 |
|---|---|---|---|
| Skill definition/release | L6 | File Registry Store | 原 exact ref/hash 重新打开 |
| FixedExecutionDescription | L4 | File Material Store | 原 materialRef |
| P6 lifecycle/Notice | P6 | File Execution Journal | 原 executionId |
| call path/callId | L4 report | File Material Store | 精确 call identity |
| operationId/status/effects | Adapter | Durable Operation Ledger | 原 operationId，不重复 invoke |
| Session/Run/Tool transcript | P1 | File Session Storage | restoreSession |
| Grant/Environment | Composition/Adapter | 身份记录 | 重新检查；变化 fail closed |

### E1 Cross-process Harness

- `packages/core/test/fixtures/live-recovery-child.ts`：writer/recovery
  独立 OS process；writer 在命名 checkpoint 输出 stage JSON 后 exit 70；
  recovery 重新打开同一 file Registry/Journal/Material/Session/Ledger，
  按原 executionId/materialRef 调 L4 `start`，再 `restoreSession` 并用
  `skill__status/result` 读取；从不调用 `skill__execute` 创建新 execution。
- 每个场景独立临时目录；evidence（writer/recovery stdout/stderr/exit
  code、state、material/journal/ledger）保存到
  `tmpdir()/ludens-l6-6-e-evidence/<scenario>/`。

### E2 20 Boundaries

| # | 结果 | 证据 |
|---|---|---|
| 1 | PASS | orphan material；无 P6/ledger/副作用 |
| 2 | PASS | P6 prepared 保持 queued；不 dispatch |
| 3 | PASS | L4 running checkpoint；恢复一次执行 |
| 4 | PASS | prepared 复用 operationId/reservation；invoke 1 |
| 5 | PASS | dispatching；ledger 空；unknown，不重放 |
| 6 | PASS | ledger result；恢复对账；invoke 1 |
| 7 | PASS | Adapter 记录 unknown result（`resultStatus:"unknown"`）；恢复查询后仍 unknown，不重放 |
| 8 | PASS | getOperationStatus 确认原 result |
| 9 | PASS | 无 status query；unknown |
| 10 | PASS | L4 terminal 推进原 P6 |
| 11 | PASS | P6 terminal；Notice 恢复（observedNotices/stage） |
| 12 | PASS | Notice 后 status/result 读取同一 execution |
| 13 | PASS | loop budget 3（2 次执行 + 1 次接受的重计）；无重放 |
| 14 | PARTIAL | 剩余 IR 可推断；L4 `untriedPaths` 为空 |
| 15 | PARTIAL | cancel requested/unknown、无重放；P1 悬空 tool call 阻止 restore |
| 16 | PARTIAL | Adapter 断线 → adapter_unavailable；不结算/不重放；未验证 source epoch/重连对账 |
| 17 | PASS | grant revoke 阻止后续 child call |
| 18 | PASS | environment 变化 → stale_environment；不结算 |
| 19 | PARTIAL | 第二 Runtime + 新 Session 拒绝访问；非同一 Runtime 重建 |
| 20 | PASS | 每个场景新进程；三套 store 重开 |

### E3 Operation Reconciliation

- 重复 operationId 不重执行；相同 id + 不同 fingerprint/identity 拒绝；
  unknown→confirmed 不产生新 operationId；corrupt/unsupported schema
  fail closed；无 status query 返回 unknown。
- 未覆盖：effect reserve/settle 幂等结算；derived nested unknown→confirmed
  两阶段恢复。因此 E3 为 **Partial**，不是完整 E3 PASS。

### E4 Long-Running

- **Not Run — Blocked**：120s wall-clock、90s 内 ≥2 progress/Notice、
  disconnect 控制释放、shutdown 新准入/队列上限/文件增长未执行。
- 已有：cancel requested vs confirmed/unknown（C 与 E#15）、Adapter
  断线（#16）、Runtime shutdown ownership（C）。这些不能替代 E4。

### L4 Repair

- `reconcilePending` 在查询已 dispatch operation 前读取 Adapter
  environment，并与 material snapshot 比较；不一致返回
  `stale_environment`，不结算旧 operation；Adapter 不可用返回
  `adapter_unavailable`。新增 L4 单元测试；`runtime.ts` line/function
  100%，branch 96.94%。

### E Limitations / Open Items

- P1：assistant tool call 与 Tool Result 之间崩溃会使
  `restoreSession` 拒绝 transcript；需 P1 transcript recovery 单独批准。
- L4：derived 中途失败不报告 `untriedPaths`。
- Core：同一时刻只有一个 active Session composition；#19 用第二 Runtime。
- Effect settlement 幂等、derived nested unknown→confirmed、E4 未执行。
- E Exit Gate NOT PASS；E 状态 Partial/Blocked。

### E Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| E-R1 | `code-review` | Standards + Spec；E0-E4 | Standards PASS（nits：implicit any、evidence dir、doc typo）；Spec findings（writer stage/snapshot、state-echo IDs、E3 overclaim、#11/#12/#13/#14/#16/#19、corrupt schema） | stage JSON + evidence 文件；store-derived IDs；central P6/L4 一致性；Notice 断言；loop=3；durable ledger 单元测试；E2/E3 Partial；E4 Not Run |
| E-R2 | `code-review` | Standards + Spec；复核 R1 修复 | Standards PASS；Spec PASS（非阻塞 accuracy：result 未断言、#16 epoch、#4 grant、#7 resultStatus、E1 snapshot、validateEntry） | 补 result 断言；#16 降为 PARTIAL；#4 去掉 grant 声明；新增 resultStatus unknown 场景；evidence 先落盘；validateEntry 强化 |
| E-R3 | `code-review` | Standards + Spec；R2 accuracy delta | Standards PASS；Spec PASS（23 定向 tests；台账 #7 行已对齐） | 关闭 E review |
| E-D1 | `codebase-design` | 三套状态权威/恢复 seam | PASS | 记录 design assessment |

```text
Code Review (L6.6-E)
- Mandatory skill: mattpocock/skills / code-review（两轴）
- Specialized skills: codebase-design
- Reason for specialized review: P6/L4/Adapter 跨层持久化与恢复、operationId
  对账、无重放
- Review rounds: 3（E-R1 两轴；E-R2 复核修复；E-R3 accuracy delta）
- Findings fixed: R1 Standards 3 项 nits + Spec 6 组；R2 Spec 6 项 accuracy；
  R3 台账 #7 行对齐
- Remaining findings: none blocking；E2/E3 Partial、E4 Not Run 是验收结论，
  不是 review finding
- Final result: PASS（E 代码与 E3 证据范围；不表示 E Exit Gate PASS）
```

### E Verification

- `npm run typecheck --workspaces`：4/4 exit 0。
- `npm test --workspaces`：capabilities 251、cognitive-resources 260、
  core 1868、execution 143；0 fail。
- E 定向：`live-recovery.test.ts` 18/18、`durable-ledger.test.ts` 5/5。
- execution coverage：`runtime.ts` 100% line/function、96.94% branch；
  新增 L4 分支均有正/负单元测试。
- 代码提交：`958cca4`（`fix(execution): refuse stale environment during
  recovery`，8 files）；文档提交以 git log 为准。

### L6.6-E Gap Closure（2026-11-18）

执行依据：外部实施指导 `ludens-l6-6-e-gap-closure-and-recovery-hardening-zh.md`；
基线 `f6a4e00`；C 的 `264ffc5` 仍是祖先。二次增量审计只覆盖 E 缺口。

**E1 — Effect Reservation / Settlement：Complete**

- Durable ledger 增加 effect record（同目录 `effect-<operationId>.json`）：
  `reserveCalls`/`settleCalls`/`appliedReservations`/`appliedSettlements`、
  reserved/consumed/outcome/settled；reserve 幂等、不同 fingerprint/
  implementation 拒绝；settle 幂等、未 reserve 拒绝、unknown 不结算、
  冲突拒绝并保留第一次；corrupt/unsupported schema fail closed。
- Operation record 分离 `invocations`（attempts）与 `executions`（实际
  副作用），避免“重放 invoke 也能通过 `invocations===1`”。
- FX-01--FX-10 全部有跨进程或（FX-08）单元证据；跨进程场景均断言原
  executionId/materialRef/operationId、P6 journal 记录数 1、实际
  `executions<=1`、completed 时每个 operation `executions===1`、
  Adapter consumed 与 L4 `observedEffects`/budget 一致。

**E2 — Derived Nested Unknown → Confirmed：Complete**

- 新增 three-call Derived `survey_three`；durable lookupPlan 按 dispatch
  ordinal/lookup 次数返回 unknown、known(effectsKnown) 或错误 operationId；
  recovery 可连续多次 L4 `start` 并记录每步 material/path/program/ledger
  快照。
- DN-01..DN-10 PASS：A 不重放、B pending 保留、unknown 时 C 不执行、
  confirmed 后按原 call path 折叠并继续 C、effectsKnown=false 阻止 C、
  wrong operation identity fail closed、stale environment 不结算、
  grant revoke 不继续 C。
- DN-11 **PASS**：Writer crash → Recovery A 对账并 settle B、Material
  写入前 crash → 不同 PID 的 Recovery B 再次对账同一 operationId、
  folded B、继续 C；B `settleCalls: 2`、`appliedSettlements: 1`，
  A/B/C `executions: 1`。
- DN-12 **PASS**：Writer crash → Recovery A 完成 → 不同 PID 的 Recovery B
  使用原 executionId/materialRef/operationId，无重放；另保留同进程重复
  start 幂等测试（DN-12b）。
- DN-07/08 按 Port 合同边界记录：lookup 只接收 operationId，fingerprint/
  identity 的 fail closed 由 Adapter invoke/ledger 与 result.operationId
  一致性保证。
- 已知合同限制：`getOperationStatus` 只有 operationId，没有 fingerprint/
  identity 入参；DN-07/08 的 fail closed 观察点在 Adapter invoke/ledger
  与 L4 的 result.operationId 校验，不是 lookup 入参校验。

**E3 — 20 Boundaries / #14 #15 #16 #19**

- #14 `untriedPaths`：L4 在 pending/unknown parking 时用固定 IR 计算
  未尝试的 sibling 路径（sequence/if/repeat/nested derived）；不新增第二
  解释器；`foreach` 剩余 item 数静态不可知，记录为 bounded limitation。
  覆盖 pending nested、grant stop、nested derived、base root。
- #15 dangling Tool Call：`restoreSession` 对 interrupted run 调用现有
  `closeUnresolvedToolCalls`，生成 synthetic `toolResultStatus:"unknown"`
  Tool Result；保留 turn/run/toolCallId，不执行工具，不伪造 completed/
  failed，重复 restore 幂等。E#15 的 status/result 已可读。
- #16：Adapter 断线 fail closed；source epoch/stale binding 由 Core
  `events/source-binding.test.ts` 覆盖；operation identity 由 durable
  ledger 独立对账；environment 变化由 DN-09 覆盖。
- #19：C5 同一 Runtime 内关闭 A→创建 B + E 第二 Runtime 新 Session
  均拒绝访问；关闭 A 后共享 P6/L4/Adapter 仍可用。
- 20 边界逐项状态：#1--#20 均 PASS（#16/#19 为组合证据）。

**E4 — Long-running / Progress / Cancel / Disconnect / Shutdown：Not Run**

- 120s wall-clock、90s 内 ≥2 progress/Notice、shutdown admission/队列/
  文件增长未执行；已有 cancel requested/confirmed/unknown、disconnect、
  ownership 证据不能替代 E4。

**验证（本轮实测）**

- `npm run typecheck --workspaces`：4/4 exit 0。
- `npm test --workspaces`：capabilities 251、cognitive-resources 260、
  core 1888、execution 147；0 fail。
- execution coverage：`runtime.ts` 100% line/function、96.81% branch；
  `interpreter.ts` 99.87% line、98.91% branch、100% function；仅余
  `default` 防御分支（765）。
- E1/E2/E3 定向：`live-recovery.test.ts` + `durable-ledger.test.ts` +
  `interpreter.test.ts` 新增场景全部通过。

**状态**

- E1 Complete；E2 Complete；E3 PASS（controlled cross-process）。
- E4 Not Run；**E Exit Gate NOT PASS**；L6.6-E 仍为 Partial/Blocked，
  不标记 Complete。
- Review/commit 记录见下方。

**Gap Closure Review**

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| GC-R1 | `code-review` | Standards + Spec；E1/E2 | Standards PASS（nits）；Spec NOT PASS（invoke count vacuous、DN-07/08 overclaim、E2 assertions、FX-02/03 budget、DN-09 settle、DN-12） | 增加 executions 计数、path/program/ledger 快照、DN-09 effects、DN-12 重复 start、DN-07/08/DN-12 降为 PARTIAL、docs 对齐 |
| GC-R2 | `code-review` | Standards + Spec；修复复核 | Standards PASS；Spec NOT PASS（operationId 断言、FX-10 相关） | 修正 central operationId 断言、corrupt raw、applied counters、docs |
| GC-R3 | `code-review` | Standards + Spec；最终 delta | PASS（Standards + Spec；仅记录 #14 default 防御分支与 foreach 限制） | 关闭 gap-closure review |
| GC-R4 | `code-review` | Standards + Spec；DN-11/12 + reservation mismatch | PASS | 两进程 Recovery 与 reservation 不一致负向测试 |
| GC-D1 | `codebase-design` | Effect/untriedPaths/P1 recovery seams | PASS | 记录 design assessment |

```text
Code Review (L6.6-E Gap Closure)
- Mandatory skill: mattpocock/skills / code-review（两轴）
- Specialized skills: codebase-design
- Reason for specialized review: effect settlement、derived nested recovery、
  P1 transcript recovery、L4 untriedPaths 跨层状态
- Review rounds: 4（GC-R1..GC-R4）+ GC-D1 design
- Findings fixed: R1 Spec 6 组 + Standards nits；R2 Spec 2 项；R3 无阻塞；
  R4 DN-11/12 两进程与 reservation mismatch
- Remaining findings: none blocking；E4 Not Run 是验收结论
- Final result: PASS（gap-closure 代码与 E1/E2/E3 证据范围）
```

**提交**：代码 `e51742d`（`fix(execution): harden recovery settlement
and nested resume`，11 files）；`d66ff35`（`test(core): close
multi-process recovery and settlement gaps`，4 files）；文档提交以 git log
为准。

**最终状态**：E1 Complete；E2 Partial；E3 PASS（controlled cross-process）；
E4 Not Run；**L6.6-E Partial / Blocked，E Exit Gate NOT PASS**。

## L6.6-E Finalization — Progress / Long-running / Lifecycle（本轮）

基线：`dev/cability-system`，Adapter 工作树
`curio-minecraft-adapter-e4`（branch `feature/operation-progress`，
基于 `8f0ef1e`）；不修改 B09 navigation 工作树。

### 实现摘要

- E4-A：冻结 `AdapterOperationProgress`、可选
  `SkillAdapterPort.subscribeOperationProgress`、L4
  `SkillExecutionProgress`、P6 `ExecutionProgressRecord/History/Evidence`
  与 bounded history（32）。
- E4-B：在 Adapter B06 ledger 增加 per-operation bounded progress、
  reportProgress、operation-scoped 订阅、terminal fence、byte-bounded
  summary、fail-closed reader；不新增第二 Ledger。
- E4-C：L4 关联 operationId/callId/path/executionId，校验 environment/
  sequence/eventId/fraction，所有路径 unsubscribe；progress revision 以
  durable material version 为下限。
- E4-D：P6 `applyProgress` 单次 CAS 持久化 + `lastKnown.progress`；
  terminal fence；duplicate/stale 诊断（`progress_ignored`/
  `progress_after_terminal`）；`getProgress` 有界查询与 stale cursor；
  `skill__status` 显示 latest progress；无第二 Journal。
- E4-E：120s Derived 运行（8 条 real progress、跨度 120s）、durable
  reopen、multi-call、unknown、truncation、cancel；证据
  `docs/tasks/l6-6-e-lr01-evidence.json`（writer PID 59340，reader
  PID 96164，120.316s，span 120.036s）。
- E5：controlled no-replay/re-invoke、shutdown subscription 释放、
  bounded history/storage；真实 Minecraft 断线/真实 SDK 停止确认未验证。
- 未实现：Adapter progress replay API（已被 E5-GC2-A/B 的
  `readOperationProgress` 实现取代）、L4 coalescing/drop 计数。

### 验证（本轮实测）

- `npm run typecheck --workspaces`：4/4 exit 0。
- `npm test --workspace @ludens/execution`：151 pass / 0 fail。
- `node --test --test-name-pattern="LR-01" ...`：PASS，120353ms。
- `npm test --workspaces`：capabilities 251、cognitive-resources 260、
  core 1905、execution 154；0 fail（core 含 120s LR-01）。
- execution coverage：`runtime.ts` 99.87% line / 97.16% branch /
  100% function（未覆盖 1326-1328：>64 条重复 eventId 淘汰分支）。
- P6 `core/src/execution/runtime.ts`：99.35% line / 95.33% branch /
  100% function；`validation.ts` 99.55 / 97.54 / 100。
- Adapter：`npm run typecheck` 0 error；`npm test` 614 pass / 0 fail；
  build 需在 Ludens 新合同 commit 后重新生成 contract artifacts（见下）。

### 状态

- E4：E4-A..E4-D Complete；E4-E controlled PASS（LR-01/02/03/04/06
  完整，LR-05 recovery 组合与 LR-07 unconfirmed 分支标记 PARTIAL）。
  不是真实 Minecraft E4。
- E5：Partial（controlled lifecycle/boundedness；真实断线/真实 SDK 停止
  未验证；无 replay/coalescing；E5-A/D/E 明确 PARTIAL）。
- Review：Ludens Standards R1 FAIL→R2 PASS；Spec R1 FAIL→R2 PASS；
  codebase-design PASS（1 项非阻塞 bounded-window 已修复）。
- Adapter：Standards R1 FAIL→R2 PASS；Spec R1 FAIL→R2 PASS；
  typecheck 0 error、621 pass、build/pack/consumer PASS。
- E Exit Gate：不得标记为真实 E4 PASS；本轮为 controlled E4/E5，
  剩余缺口已逐项记录。

**本轮提交**：

- `a6d707f` `feat(execution): associate adapter operation progress with
  skill calls`
- `d467ece` `feat(core): persist bounded execution progress history`
- `d55f6da` `test(core): add long-running progress acceptance`
- Adapter `67855c6` 主实现；`1c86887`、`8a6fe05` 复核修复；
  `7b7220e`/`9e3987a` 文档（branch `feature/operation-progress`）。
- `057e343`、`b925bde` 迟到复核修复（summary bounds、P6 revision、
  byte-bounded summary、token fence）。
- 证据 `docs/tasks/l6-6-e-lr01-evidence.json`。
- 文档提交以 `git log` 为准。

**最终状态**：E4-A..E4-D Complete；E4-E controlled PASS（LR-05/LR-07
分支 PARTIAL）；
E5 Partial（controlled；真实断线/真实 SDK 停止未验证；无 replay/
coalescing；E5-A/D/E 明确 PARTIAL）；E Exit Gate 不标记真实 E4 PASS。

## L6.6-E Progress Reliability Gap Closure

执行文档：`docs/tasks/l6-6-e-progress-reliability-closure.md`
（纳入 E5-GC1-A/B/C、E5-GC2-A/B/C/D、E6 计划、边界、测试矩阵与证据要求）。

| 批次 | 状态 | Commit | 证据 |
|---|---|---|---|
| E5-GC1-A P6 Bounded Progress Ingress | PASS（controlled；R1/R2/R1-01 关闭；P6-10 保留 PARTIAL，durable gap 由 GC1-B 机制覆盖） | `96789e0` + `15d2142` + `27e2fba` + `0ba08a9` + `a3add97` + `19d90de` + `d521756` + `62e2405` + `677f115` + `9e0ed3e` + `03fda2f` + `382435f` + `deddb40` + `29fa84c` + `83af2c5` | `docs/tasks/evidence/e5-gc1-ingress.json`、`e5-gc1-terminal-fence.json`、`e5-gc1-shutdown-propagation.json`、`e5-gc1-terminal-admission.json` |
| E5-GC1-B P6 Operation Watermark | PASS（controlled） | `01f7db6` | `docs/tasks/evidence/e5-gc1-watermarks.json` |
| E5-GC1-C Adapter Environment Fence | PASS（controlled） | `19723f4`（Adapter） | `docs/tasks/evidence/e5-gc1-adapter-epoch-fence.json` |
| E5-GC2-A Adapter Progress Replay | PASS（controlled） | `398d359` + `d69f4ad` + `4a044f1` + `fdf49cd` + `d770085`（contract）+ `6b81960` + `0eec89c` + `4c75e02`（Adapter） | `docs/tasks/evidence/e5-gc2-adapter-replay.json` |
| E5-GC2-B P6 Replay Reconciliation | PASS（controlled） | `31ce720` | `docs/tasks/evidence/e5-gc2b-reconciliation.json` |
| E5-GC2-C Disconnect / Reconnect | PARTIAL（controlled；真实 transport 重连 NOT RUN） | `42ee41b` + `77bcd8f` + `fa3d267` + `cb9e17a` | `e5-gc2-disconnect-reconnect.json`、`e5-gc2-new-process.json` |
| E5-GC2-D Shutdown / Cancellation | PASS（controlled） | `42ee41b` + `77bcd8f` | `docs/tasks/evidence/e5-gc2-shutdown-cancellation.json` |
| E6 Final Review / Closeout | Review completed（Phase Partial/Blocked） | `ddb243a` | `docs/tasks/evidence/e6-final-review.md` |

### E5-GC1-A 记录

- 新增 `packages/core/src/execution/progress-ingress.ts`：显式
  pending 事件/字节上限（全局 512 / 1 MiB，单 execution 64 /
  128 KiB）、4 个并发 writer、单 execution 1 writer、mailbox 128、
  important 全局 256；同 operation 合并保留 first/latest sequence、
  coalescedCount、gap；terminal/important 控制 lane；terminal 前
  有界排空/合并；stale CAS 3 次重试；持续失败诊断；
  shutdown 有界排空并报告 `undrainedAtShutdown`。
- P6 record/evidence 增加 optional `firstOperationSequence`、
  `coalescedCount`、`gap`，同一次 CAS 持久化并校验。
- 测试：`progress-ingress.test.ts` 8 个场景；core 1913/1913；
  execution 154/154；typecheck 4/4。
- Review：Standards R1 FAIL→R2 PASS；Spec R1 FAIL→R2 PASS；
  codebase-design CONCERNS→PASS。GC1-P6-10 标为 PARTIAL
  （durable gap marker 归 GC1-B）。
- 证据：peak pending 64 / 25,430 bytes（恰好命中单 execution 上限）、
  HWM 相同、accepted 200 = persisted 200、coalesced 135、dropped 0。
- 未声称真实 Minecraft；本批为 controlled P6 ingress 证据。


### E5-GC1-A 提交审计返修（F1-F5）

- F1 Terminal 优先于 ordinary Important，并在 drain 中定期让出事件循环。
- F2 `shutdown()` 返回 `drained|incomplete` + `whenSettled`；不取消无法取消的 Journal CAS，显式声明 post-shutdown 写入。
- F3 Terminal 持久化 3 次有界重试，失败产生 `terminalFailures` 与恢复指引，不伪装 completed。
- F4 Gap 改为最多 4 个精确 range + `gapSummaryTruncated`；迟到 sequence 移除对应 gap。
- F5 `processProgress` 返回 persisted/ignored，`persistedEvents` 不再高估。
- 暂不标记 Complete：需重新 Review 与全量验证。


返修验证：core 1928/1928 PASS；typecheck 4/4；ingress 21/21；
Standards/Spec/Design 复审 PASS。GC1-A 标记 PASS（controlled）。

### E5-GC1-B 记录

- `ExecutionProgressHistory.operationWatermarks` + `watermarkState`
  （complete/legacy），cap 64；watermark 与 history/gaps 同一次 CAS。
- 截断后旧 sequence/eventId 仍按 duplicate/identity_conflict/stale
  拒绝；sequence 跳跃写入有界精确 gaps；新 operation 独立水位；
  超限 fail closed 不驱逐。
- 旧 Journal 无 watermark：从 retained items 重建 legacy lower bound，
  不声称完整历史。
- 测试：progress 16/16、control-validation 7/7；全量 core 1935/1935；
  Standards/Spec/Design 复审 PASS。
- 证据：emitted 40 / retained 32 / truncated true / watermark 40；
  replay sequence 1 → progress_stale。


### E5-GC1-A 最终审计 R1/R2

- R1：Terminal admission 后拒绝一切新普通 Progress（包括 Terminal 持久化
  失败后）；有界 `closedExecutions` 防止空 mailbox 重建绕过；首次拒绝写
  诊断，`rejectedAfterTerminal` 计数；pre-terminal 已接受进度仍处理。
- R2：MindRuntime cleanup 读取 P6 ingress shutdown 结果；incomplete 的
  execution_runtime 标为 pending，`CleanupReport.progressIngress` 保留
  undrained/active/whenSettled；不无限等待。
- 测试：ingress 22、progress 17、validation 7、live shutdown 1。
- `settled` + 重试：whenSettled 后重试 MindRuntime shutdown 可完成
  execution_runtime 步骤；首次报告保留 drops。
- R1 有界限制：closedExecutions 1024 淘汰后，failed-terminal 的迟到
  progress 只能依赖 P6（无持久终态时不保证拒绝），已记录。
- 验证：focused 22/22、17/17、7/7、1/1；全量 core 1938/1938，
  typecheck 4/4。Standards/Spec/Design 复审 PASS，无剩余 finding。
- 证据：`e5-gc1-terminal-fence.json`、`e5-gc1-shutdown-propagation.json`
  （controlled P6 + 真实 MindRuntime 组合，不是真实 Minecraft E4）。
- GC1-A 标记 PASS（controlled）；下一步 E5-GC1-C Adapter Environment
  Fence。

### E5-GC1-C Adapter Environment Fence 记录

- Adapter `19723f4`（worktree `curio-minecraft-adapter-e4`）：每次
  `reportProgress` 前通过既有 `readWorld()` 重读
  worldIdentity/worldGeneration/characterId/dimension/sourceEpoch/
  environmentRevision/ownerId，全部一致才写入。
- 环境变化、reader 返回 null 或抛错：拒绝、不通知、写有界诊断、
  不改 result/effects；诊断 best-effort；TOCTOU 非原子已记录。
- 拒绝复用 `rejectProgressWithDiagnostic`；不建第二套身份。
- Adapter 测试 3/3（七个字段逐项、null/throw、漂移后停止序列）；
  全量 624/624，typecheck exit 0；ledger coverage 96.01–96.41 line /
  95.55–95.80 branch / 98.28 function。
- 证据 `docs/tasks/evidence/e5-gc1-adapter-epoch-fence.json`（commit
  `19723f4`）：七个字段变化均 rejected/persisted 0/notified 0/
  diagnostic true；证据级别为受控 ledger + 生产 file store + 注入
  reader，不是真实 Minecraft E4。
- `code-review` Round 1 Standards FAIL、Spec PASS（partial），修复后
  Round 2 双轴 PASS；无剩余 blocking finding。
- 下一步：E5-GC2-A Adapter Progress Replay。

### E5-GC2-A Adapter Replay 记录

- 合同：`398d359` 可选 `readOperationProgress`；`d69f4ad` 增加
  `unavailable`（区分读取失败/foreign binding 与不存在）；
  `4a044f1` 文档措辞。工件由 `4a044f1` 生成，execution sha256
  `415d1894...` 安装到 Adapter。
- Adapter `6b81960`：ledger.readProgress + port 委托；limit 32/64、
  afterSequence 排他、operation-bound cursor、malformed/version/
  foreign 原因、retention gap 精确、admission environmentRevision、
  纯读不迁移 legacy。
- 测试 7/7（12 例失败表、clamp、abort、legacy、store 读失败）；
  全量 Adapter 631/631，typecheck exit 0；ledger 96.66–97.01 /
  95.67–95.71 / 100；port 100/96.15/100。
- 证据 `docs/tasks/evidence/e5-gc2-adapter-replay.json`（commit
  `6b81960`）；受控 ledger + 生产 store + 生产 port，不是真实 E4。
- 独立审计 R2：`truncated` 混合 retention 与分页语义 →
  `fdf49cd` 拆为 `retentionGap`/`hasMore`，`d770085` 澄清请求
  相对语义，Adapter `0eec89c` 同步实现/测试/证据（631/631，
  ledger 97.02/95.92/100）。
- `code-review` 双轴 Round 1 Standards FAIL、Spec PASS（partial），
  修复后 Round 2 双轴 PASS。
- 合同提交先于审查（工件构建只接受已提交 SHA）；审查覆盖合同提交，
  `d69f4ad` 为审查修复。
- 后续独立审计 R1-01：failed-terminal 关闭事实不得被 LRU 淘汰；
  `unresolvedTerminals` 永不淘汰，达到上限锁存全局 fence（fail
  closed），`resolvedClosed` 依赖 P6 durable fence 可淘汰；
  `rejectedByTerminalFence`/`terminalFenceClosed` 指标；`d521756`。
  测试新增 overflow 锁存与 resolved 淘汰语义；core 1940/1940。
- 后续审计 P2：Replay cursor/operationId 有界——原始 id ≤256
  UTF-8 bytes 且最坏序列化 cursor ≤512 bytes（覆盖 JSON 转义膨胀），
  入口统一拒绝；`4c75e02`，测试 9/9、全量 633/633。
- 后续审计 P0（Final-Admission）：`MAX_MAILBOXES` 满时 terminal 可能
  在分类前被丢弃。修复 `62e2405`：普通 mailbox 128 + terminal 专属
  allowance ≤128；额度耗尽锁存 `terminalFenceClosed`，记录
  `terminalAdmissionFailures`/`terminalOverflowAdmissions`；shutdown
  后的 terminal 也计数并报告；ingress 29/29、core 1945/1945，
  evidence `e5-gc1-terminal-admission.json`。
- E5-GC2-B（`31ce720`）：Terminal-first recovery 已实现。Core
  `ExecutionPort` 可选 `readOperationProgress`/`getOperationStatus`，
  recovery 先查 operation 状态（terminal 跳过、缺失能力延后），再按
  watermark 做有界 replay；legacy watermark 不可 replay；结果经边界
  校验；retentionGap 显式转 gap；environment 不一致/未知有诊断；
  duplicate 幂等、new 同 CAS 追加；per-operation/per-recovery 上限；
  replay 不 invoke、不结算 effect。
- 测试：reconciliation 26/26、bridge 30/30、execution 154/154、
  core 1974/1974、typecheck 4/4；`runtime.ts` 98.66/93.05/97.14、
  `validation.ts` 97.85/95.45/100（未覆盖为防御分支）。
- 证据 `e5-gc2b-reconciliation.json`（31ce720）。
- E5-GC2-C：PARTIAL（controlled）——新 owner/新 Runtime/同进程断线/
  新 OS 进程已验；**真实 transport 重连**与真实 Minecraft NOT RUN，
  不冒充 PASS。
- E5-GC2-D：PASS（controlled）——bounded drain/incomplete、shutdown
  有界、cancellation 不被在途 progress 写入阻塞、terminal 不合并、
  unsubscribe 幂等、旧 reporter 被 fence。实现上 progress 持久化改为
  纯 CAS 写入，不再持有控制锁（`42ee41b`）；证据
  `e5-gc2-shutdown-cancellation.json`。
- E5-GC2-C：`cb9e17a` 新 OS 进程恢复 PASS（独立子进程 + file
  journal：writer seq1 → recovery 从 watermark=1 追加 seq2/3、
  startCalls=0；二次恢复幂等；第三进程读回 [1,2,3]）。受控 bot.end
  断线 PASS；真实 transport 重连与真实 Minecraft 仍 NOT RUN，批次
  保持 PARTIAL。矩阵：`e5-gc2cd-matrix.md`。

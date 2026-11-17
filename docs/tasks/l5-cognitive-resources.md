# L5 Cognitive & Information Resources --- Task Ledger

| 项目 | 内容 |
|---|---|
| 阶段 | L5.0 --- Shared Architecture & Provider Contracts |
| 当前批次 | L5.0-G Complete（V3 3.0 + Spatial 1.0 已归档；code `7d3bea4`） |
| 分支 | `dev/cognitive-resources` |
| 基线提交 | `92f5b204a42e14dccfa92b1d2f8b3efd69d630ae`（L6.1 Complete） |
| 最后更新 | 2026-11-17，Asia/Shanghai |
| 唯一进度入口 | 本文件 |

本文件是 L5 的唯一进度、问题、验收与证据入口。`ops/` 下的实施指引
只作为本地执行参考，`ops/` 被 gitignore，不作为仓内交付。

## Scope

L5.0 在 L5.1 Memory 与 L5.2 Knowledge 并行开发之前冻结：

- 跨领域共享资源语义：ResourceRef、Scope、Provenance、EvidenceRef、
  Freshness、Confidence、Revision、结果与诊断；
- Provider identity、lifecycle、health、error、cancellation、
  partial result 与替换语义；
- MemoryProvider 与 KnowledgeProvider 的独立最小领域合同；
- Core P3 ContextPort / P7 ResourceProvider 的映射归属；
- 包组织、依赖方向、L5.1/L5.2 文件所有权与并行启动条件。

L5.0 不实现：Hindsight/Memory 后端、Knowledge 导入/FTS/Embedding/
Vector DB、World Model、Spatial Cognition、Cognitive Core、新 Tool
Registry、新 Context Engine、新 Extension Host、L6 Registry/Resolver、
L4 执行或 Adapter 游戏动作。

## Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens-cognitive-resources`（独立 worktree）。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cognitive-resources` |
| `git rev-parse HEAD` | `92f5b204a42e14dccfa92b1d2f8b3efd69d630ae` |
| `git log -6 --oneline` | `92f5b20`、`47fcf13`、`e926df4`、`4c2d103`、`4992aaf`、`d317e23` |
| `git merge-base HEAD dev/cability-system` | `92f5b204a42e14dccfa92b1d2f8b3efd69d630ae` |
| `git rev-parse dev/cability-system` | `92f5b204a42e14dccfa92b1d2f8b3efd69d630ae` |
| 包含 HEAD 的分支 | `dev/cability-system`、`dev/cognitive-resources`、`origin/dev/cability-system` |
| `git remote -v` | `origin` GitHub；未 fetch，远端状态 Not Run |
| L6.1 台账 | L6.1 `Complete`，L6.2--L6.6 `Not Started` |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| `npm exec -- tsc --version` | `Version 5.9.2`（worktree 尚未安装依赖，正式批次使用根安装） |
| 根 workspaces | `packages/capabilities`、`packages/core` |
| worktree `node_modules` | 不存在；B 批次创建 L5 包时执行根安装 |
| 根 `package-lock.json` | 存在且为唯一安装权威 |

## L5.0 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L5.0-A | 基线审计、包组织决策、ADR 0020、唯一台账 | Complete（R3 Standards/Spec + R4 design PASS） |
| L5.0-B | 独立 package、workspace/lock、Shared Resource Contracts 与运行时校验 | Complete（R3 Standards/Spec + R2 design PASS；`687020e`） |
| L5.0-C | Provider identity/lifecycle/health/error contract | Complete（R2 三轴 PASS；`a4299f8`） |
| L5.0-D | MemoryProvider 合同、可选扩展原则、Memory consumer | Complete（三轴 PASS；`290c215`） |
| L5.0-E | KnowledgeProvider 合同、领域模型边界、Knowledge consumer | Complete（三轴 PASS；`4f81b18`） |
| L5.0-F | Core P3 Memory/Knowledge adapter、映射测试、依赖检查、README、最终验收 | Complete（R8 三轴 PASS） |
| L5.0-G | V3 对齐：受控领域泛型、expected-domain parser、最小操作声明、未来域 test-only 消费者 | Complete（V3/Spatial 已归档；R4 PASS） |

每个代码批次：实现 → 定向测试 → `tdd` 核对 → `code-review` 两轴 →
适用时 `codebase-design` → 修复 → 重跑测试与 Review → 显式路径提交。
`docs/`（ADR、README、本台账）按用户指示在 L5.0 完成后一次性提交。

## L5.0-A Audit

### L50-A01 --- P3 Context Engine

- **实际接口/实现**：`context/types.ts:35-60` ContextProfile/budget/
  retrieval depth；`:100-182` ContextEntry/provenance/freshness；`:193-265`
  ContextPortSearchRequest、ContextPortResult、diagnostics、Memory/
  Knowledge/WorldState/Cognitive/Capability Port 与 ContextPorts；
  `:280-287` ContextRetrievalPlan 只表达 sources/query/limit/
  requiredSources；请求含 query/limit/hints/signal，现有
  `createContextPorts.query` 不转发 hints；`retriever.ts:547-674` 按
  source 捕获错误并生成
  failed/notQueried/partial diagnostics，`:690-716` 端口路由；
  `selector.ts:486+` retrieve→sort→select，`:691-753` retrieved entries
  可被选择和标记 origin；`assembler.ts:228+` 组装，`:213` 明确把检索
  内容放入 untrusted external section；`context-engine.ts:243+` P3 编排，
  `:739` 记录 selectedEntryIds；`validation.ts:172-296` 校验
  ContextEntry，未知字段被丢弃，`extracted/summary` 必须带 references；
  `extensions/context-router.ts:28-57` 把 P7 诊断映射到 P3 diagnostics，
  `:67-147` 把 ResourceService 映射到 ContextPorts；
  `session/types.ts:190-199` 定义 DocumentReference 字段，
  `context/validation.ts:348-383` 强制非空 contentHash 与
  skill/knowledge/file source。
- **限制/影响**：P3 请求无 scope/actor/permission、无精确 revision 读取；
  ContextProfile/Plan 只决定检索深度，不授权具体资源；ContextEntry 是
  投影而非领域记录；P3 freshness 无 `stale`。
- **归属**：Core P3（只读，不改内部行为）。

### L50-A02 --- P7 ResourceProvider 与 ResourceService

- **实际接口/实现**：`extensions/types.ts:42-225` ResourceBinding/
  ResourceAccessContext、ResourceQueryLimits、ResourceCallContext、
  ResourceIssue/QueryResult、P7 ResourceRef/ReadRequest/ReadResult、
  Memory/Knowledge/Cognitive/WorldModel/Capability Provider；
  `resources.ts:69-92` ResourceService 只读 query/read/listCapabilities，
  `:699+` 使用 committed view、权限过滤、并发、timeout、cursor、预算、
  结果 namespace/去重/diagnostics；`validation.ts:827-944` 校验
  provider query/read 结果并 namespace entries/references；
  `resource-tools.ts:23-50,456+` 把资源暴露为受限工具，使用
  documentRefOf 解码；`capabilities.ts:1-60` capability availability/
  resolver；`adapter-registry.ts:59-172` manifest、provider 注册、
  committed view、ExtensionLifecycleGuard、getContextPorts；
  `errors.ts:1-47` ExtensionError code 集合。
- **限制/影响**：P7 已拥有身份、访问上下文、超时、取消、分页、预算和
  结果校验；L5 不得复制。P7 ResourceRef 字段为
  providerId/documentId/version/section/contentHash，与 L5 ResourceRef
  字段不同，需显式映射。
- **归属**：Core P7（只读；L5.0-F 只新增 Core adapter 文件）。

### L50-A03 --- P2 Tool System

- **实际接口/实现**：`tools/types.ts:1-134` TOOL_CATEGORIES 含
  memory/knowledge/cognition，RegisteredTool 的权限、availability、
  timeout、handler，ToolProviderPort 由 composition 初始化。
- **限制/影响**：L5 不创建 Tool Registry；资源读取走 P3/P7，不把每个
  Memory/Knowledge 操作变成工具。
- **归属**：Core P2（只读）。

### L50-A04 --- P5 Event Manager

- **实际接口/实现**：`events/types.ts:207-217` GameEventSource 只有
  id+subscribe，GameEventNormalizer 只有 normalize；无 sourceEpoch、
  binding 或持久顺序号。
- **限制/影响**：L5.0 不定义事件源、订阅、游标或事实档案；未来 World
  Model 需要事件时另立合同。
- **归属**：Core P5（只读）。

### L50-A05 --- P6 Execution Runtime

- **实际接口/实现**：`execution/types.ts:263-285` ExecutionPort 仅
  start/getStatus/cancel/subscribe；`:354-365` ExecutionNotice 携带
  executionId/summary/resultRefs；`:413-435` 控制记录只保存载荷指纹，
  不是完整输入/IR 仓库。
- **限制/影响**：L5 可引用执行事实，但不能从 Notice 假设完整结果；不
  建立第二套执行状态机。
- **归属**：Core P6（只读）。

### L50-A06 --- Memory / Hindsight

| 字段 | 实际结论 |
|---|---|
| 所属层与路径 | 生产实现 Not Found（`rg -i hindsight packages examples scripts` 无命中）；仅有 P7 `MemoryProvider` 接口（`extensions/types.ts:166-171`）与测试 fixture：`reference-providers.ts` 的 `createExperienceMemoryProvider`、`createSpatialMemoryProvider` |
| 数据权威归属 | 无生产实现；fixture 仅测试投影；L5.1 将拥有 Memory 领域数据 |
| 是否可复用 | 生产实现 Not Found；fixture 不可作为领域后端 |
| 是否含 Core 私有类型 | 现有 P7 MemoryProvider 使用 Core 访问/调用类型，不能作为领域 API |
| 是否绑定后端 | 无后端 |
| 持久化与恢复 | Not Found |
| 权限/scope | 仅 P7 ResourceAccessContext，无领域 scope |
| 是否可替换 | 无实现可评估 |
| 已知限制 | 无写入、整理、反思、检索或迁移代码 |

### L50-A07 --- Knowledge 原型 / 资料

| 字段 | 实际结论 |
|---|---|
| 所属层与路径 | 生产实现与导入脚本 Not Found；`reference-providers.ts` 的 `createWikiProvider` 是 P7 测试 fixture，`examples/mind-runtime/run.ts:22,114` 使用 P7 knowledge fixture；`docs/adr/0009-external-cognitive-resources-p7.md` 记录 P7 资源边界 |
| 数据权威归属 | 无 Document/Section/Chunk 生产模型；L5.2 将拥有 Knowledge 领域数据 |
| 是否可复用 | P7 接口/fixture 可用于 Core 测试，不能作为领域实现 |
| 是否含 Core 私有类型 | P7 KnowledgeProvider 使用 ResourceCallContext 等 Core 类型 |
| 是否绑定后端 | 无 FTS/SQLite/Vector/远程后端 |
| 持久化与恢复 | Not Found |
| 权限/scope | 仅 P7 访问上下文 |
| 是否可替换 | 无实现可评估 |
| 已知限制 | 无 ingestion、结构化事实、语义检索或版本源 |

### L50-A08 --- Adapter / World / Spatial

| 字段 | 实际结论 |
|---|---|
| 所属层与路径 | `extensions/adapter-registry.ts:59-91` GameAdapterManifest/GameAdapterPort；manifest 有 `gameId`、可选无 scheme `gameVersion`、`getResourceProviders?`、event/tool/execution 接缝；`examples/mind-runtime/cognition.ts:135-143` 参考 Adapter；P7 测试 fixture 有 `createSpatialMemoryProvider` 与 `createCurrentObservationProvider`（WorldModelProvider） |
| 数据权威归属 | Adapter 提供游戏事实；fixture 仅测试投影；L5.3/L5.4 未来拥有 World/Spatial 领域模型 |
| 是否可复用 | 现有 Adapter Port 可提供资源；生产 World/Spatial Provider 实现 Not Found |
| 是否含 Core 私有类型 | GameAdapterPort 使用 Core tool/resource/event/execution 类型 |
| 是否绑定后端 | 无真实游戏 SDK 在此 checkout |
| 持久化与恢复 | Not Found |
| 权限/scope | 由 Core binding/principalKey 注入 |
| 是否可替换 | Adapter Port 是接缝，但无第二实现可验证 |
| 已知限制 | 无 spatial map/voxel provider；gameVersion 无 scheme；无 E2--E4 环境 |

### L50-A09 --- Persistence 与 Memory 输入

| 字段 | 实际结论 |
|---|---|
| 所属层与路径 | Core 会话持久化 `session/session-io.ts:60-110` 提供 session/turns/runs/executions/transcript JSONL 与 active-context/checkpoints；`context-state/workspace-store.ts:2299-2310` 使用临时文件+`writeFile`+rename（无 `sync()`），`subagents/artifact-store.ts:518+` 与 `events/file-wakeup-delivery-store.ts:127+` 额外执行 handle.sync；P3 working-context artifact 有内存页缓存 `context-state/artifact-access.ts:361-368`（rememberPage）与 `:825-831`（cacheHit）；capabilities 有独立版本化 Store |
| 数据权威归属 | Session/Transcript 归 L7/P1；Memory 领域数据未来归 L5.1；Knowledge 归 L5.2 |
| 是否可复用 | Transcript JSONL 可作为未来 Memory 输入，但 L5.0 不做自动导入 |
| 是否含 Core 私有类型 | 会话存储类型属于 Core/P1，L5 不导入 |
| 是否绑定后端 | 文件型后端；无 SQLite/Embedding/Vector 实现（扫描仅命中 `session/storage.ts:133,146` 的 SQLite 事务注释，无实际依赖） |
| 持久化与恢复 | 会话与 artifact 有既有原子写/恢复；L5 无共享 Store |
| 权限/scope | Session/principal 由 Core 管理 |
| 是否可替换 | 各领域自行选择后端；L5.0 不建立统一数据库 |
| 已知限制 | P3 有 `transcript` retrieval source（`context/types.ts:273`），但 L5.0 不把 transcript 自动变成 Memory；无跨模块 Memory 存储 |

### L50-A10 --- Dependency Graph

- 根 workspaces：`packages/capabilities`、`packages/core`。
- `packages/core/package.json` 依赖 `@ludens/capabilities@0.1.0`；
  capabilities 无 Core 依赖；Core exports 已有 context/extensions 等
  subpaths。
- L6.2 在另一 worktree 推进；本 worktree 不包含其未提交改动。
- 计划：新增 `@ludens/cognitive-resources`；L5 不依赖 Core/L6；L5.0-F
  仅让 Core 单向依赖 L5 public API。不得出现 L5→Core 或 L5↔L6 环。

### Audit conclusions

- P3/P7 已提供检索、Provider 权限、超时、取消、分页、预算和结果校验；
  L5.0 只新增领域合同与 Core adapter，不复制基础设施。
- 仓库没有 Hindsight、Knowledge 后端、World/Spatial Provider 或跨模块
  Memory 存储；L5.0 不实现这些。
- ContextEntry/DocumentReference 是投影；P7 ResourceRef 是 Core 资源
  引用，需显式 adapter 映射到 L5 ResourceRef。
- `ops/cognitive-resources/` 只有 L5.0 指南；总体 L5 架构文档 Not Found。

## Architecture Decisions（详见 ADR 0020）

- 独立包 `@ludens/cognitive-resources`，目录 `packages/cognitive-resources`；
  首期一个包，不拆 Memory/Knowledge 多个 npm package。
- 公共入口只开放 `./contracts`、`./memory`、`./knowledge`；不设置易与
  领域路径混淆的根 `.` 聚合入口。领域包不依赖 Core、L6、Adapter 或
  具体后端。
- Shared Contracts 位于 L5 包 `./contracts`；Memory/Knowledge 领域模型
  位于各自子路径，不进入 shared。
- Core adapter 位于 `packages/core/src/extensions/`，单向依赖 L5 public
  API；L5.0 只实现 P3 ContextPort 映射，不新增第二套 P7 路径。每个
  source 只允许一个 ContextPorts 生产者，若未来迁移到 P7 wrapper 必须
  原子替换并复用 `createResourceService`/`createContextPorts`。
- Core adapter 在构造前由 composition 完成 provider 选择/授权；adapter
  只接收已授权 provider 与可信 scope，不扩大 scope、不重做权限过滤。
  精确 Knowledge read 复用现有 ResourceIdentity codec（扩展可选
  contentHash/resourceType，legacy 5-element 字节不变），不建立第二套
  ID 命名空间。
- Provider identity 只含稳定身份字段，独立于 P7 registration；
  lifecycle status 是 composition-owned 的独立事实（不进入 identity）；
  composition 拥有 initialize/activate/close，领域 `close?()` 最多调用一次。
- Scope 与 permission 分离；actor/scope/permission 由可信 Core 上下文
  注入，模型不能扩大 scope。
- ResourceRef 用于精确领域引用；Knowledge exact read 必须带 revision/
  contentHash；Memory 不使用 DocumentReference。
- Default 诊断复用 P3 `ContextRetrievalDiagnostics` 语义，领域结果可无损
  映射为 entries/references/completeness/failed/notQueried/truncated/
  issues/nextCursor。
- L5.1 拥有 Memory 目录；L5.2 拥有 Knowledge 目录；Shared Contracts 由
  L5.0 冻结，后续变更需 Review/ADR。
- 可选扩展（consolidation/reflection/ingestion/vector）不预留空接口；
  L5.0 只固定“未支持能力返回 unsupported_operation”的原则，具体接口由
  L5.1/L5.2 在有真实实现时定义。

## Test Seams

| Seam | 能发现 | 不能据此声称 |
|---|---|---|
| L5 shared contract parsers | 字段/判别式/未知字段/范围校验 | 真实 Provider 行为或持久化 |
| Provider contract fakes | store/retrieve、discover/search/read、health、cancellation 语义 | Hindsight/SQLite/Vector 后端已实现 |
| Core P3 adapters | 领域结果→ContextEntry/DocumentReference/diagnostics 投影 | Active Context 选择/拼装或真实检索质量 |
| Compile-only consumers | L5.1/L5.2 可基于公共合同独立编译 | 运行时后端集成 |
| Dependency scan | L5 不依赖 Core；Core 单向依赖 L5 | 跨包发布或 dist 产物 |

## Acceptance Mapping

| 验收 | 覆盖批次 | 证据计划 |
|---|---|---|
| V50-01 Core 审计 | A | 本文件 L50-A01..A05 |
| V50-02 L5/L6 边界 | A | ADR 0020 |
| V50-03 包组织 | A/B | ADR 0020 + workspace/lock |
| V50-04..09 共享语义 | B | 类型 + 表驱动 parser 测试 |
| V50-10..12 Provider identity/lifecycle/error | C | 类型 + fake 合同测试 |
| V50-13 MemoryProvider | D | 合同 + fake + consumer |
| V50-14/15 KnowledgeProvider/可选扩展 | E | 合同 + fake + consumer；扩展原则见 ADR |
| V50-16/17 P3/P7 mapping | F | Core adapter 测试经 P3 validation；P7 不复制 |
| V50-18 依赖方向 | B/F | Core dependency fence test（L5 无 Core/capabilities、Memory/Knowledge 互不导入、Core 单向依赖 L5）+ core manifest |
| V50-19/20 consumers | D/E | compile-only typecheck |
| V50-21 No backend lock-in | B/D/E | 依赖/类型扫描 |
| V50-22 Autonomy boundary | F | 读取不创建 Run/执行 |
| V50-23 Docs/ledger | F | ADR/README/本文件 |
| V50-24 Review | 每批 + F | code-review/codebase-design |
| V50-25 Commit | 每批 | 显式暂存与真实 SHA |

## Progress Log

| 批次 | 实际修改 | 测试/检查 | Review | 提交 |
|---|---|---|---|---|
| L5.0-A | 基线命令；L50-A01..A10 审计；创建 ADR 0020 与本台账 | 基线命令与静态审计；见上表 | R1/R2 三路 CHANGES REQUESTED → 修复；R3 Standards/Spec PASS、R4 design PASS | 文档随最终文档提交 |
| L5.0-B | `packages/cognitive-resources/{package.json,tsconfig.json,src/contracts/{types,errors,validation,index}.ts,test/contracts.test.ts}`、根 workspace/lock | `npm run typecheck --workspace @ludens/cognitive-resources` exit 0；10 tests pass；覆盖率行/分支/函数 100%；workspace link 与 lock 一致；无 Core/后端/SDK 导入 | R1 三轴 CHANGES REQUESTED → 修复；R2 design PASS、Standards/Spec CHANGES REQUESTED → 修复；R3 Standards/Spec PASS | `687020e` |
| L5.0-C | `src/contracts/provider.ts`、`contracts/{errors,validation,index}.ts`、`test/provider.test.ts` | typecheck 0；15 tests pass；覆盖率行/分支/函数 100%；identity 稳定、lifecycle 分离、health/error 语义与 P7 映射记录 | R1 三轴 CHANGES REQUESTED → 修复；R2 三轴 PASS（两处非阻塞修复后确认） | `a4299f8` |
| L5.0-D | `src/memory/{contracts,index}.ts`、`test/memory.test.ts`、`test/consumers/memory-contract-consumer/consumer.ts`、`package.json` exports | typecheck 0；20 tests pass；contracts 覆盖率 100%；scope 隔离、provenance/evidence、empty vs failure、cancellation、幂等与 compile consumer 验证 | R1 三轴 CHANGES REQUESTED → 修复；R2 三轴 PASS（追加隔离/幂等修复后确认） | `290c215` |
| L5.0-E | `src/knowledge/{contracts,index}.ts`、`test/knowledge.test.ts`、`test/consumers/knowledge-contract-consumer/consumer.ts`、`package.json` exports | typecheck 0；25 tests pass；contracts 覆盖率 100%；exact ref 锚点、provenance/authority/applicability、partial diagnostics、read-only minimal provider 与 compile consumer | R1/R2 三轴 CHANGES REQUESTED → 修复；最终三轴 PASS | `4f81b18` |
| L5.0-F | Core `memory-context-adapter`/`knowledge-context-adapter`/`cognitive-resource-mapping`、`ResourceIdentity` 向后兼容扩展、`extensions/index.ts` 导出、Core adapter/dependency 测试、L5 README、ADR/台账更新、snippet/read-signal 文档 | `npm run typecheck` 三 workspace 0；Core 1718 tests pass；adapter/dependency tests 16 pass；三个新模块行/分支/函数均 100%；归一化 anchored knowledge ref、provider/evidence ref 边界校验、provenance/raw freshness/contentMediaType/applicability 保留、search/read 身份不变量、domain error 映射、search→read round-trip、TS AST 依赖/导出/相对越界 fence（src+test） | R1--R8 迭代；R8 Standards/Spec/design PASS（无剩余阻塞） | `3a6da7b`（docs 随最终文档提交） |

## L5.0-B Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；包/合同/parser/tests | CHANGES REQUESTED（`partial_result` 冲突、revision timestamp 测试、版本策略缺失） | 移除 `partial_result`；revision 测试改领域字面量；记录 0.x 版本策略与严格未知字段规则 |
| R1 | `code-review` | Spec；§4、§12、§13-B、§14.2/14.7 | CHANGES REQUESTED（同上 + 版本演进/identity 拆分） | 与 Standards 一并修复；明确 identity/Health 归 C |
| R1 | `codebase-design` | shared seam、package depth | CHANGES REQUESTED（frozen before consumers、key 漂移、partial_result、命名/边界） | 0.1.0 版本、共享 key 数组 + type completeness、partial_result 移除、文档化命名/freshness/issue/seam |
| R2 | `code-review` | Standards；复核修复 | CHANGES REQUESTED（`RESOURCE_SCOPE_TYPES` 未消费、`./memory` 文档超前） | scope parser 使用共享 allow-list + 穷尽映射；ADR 明确 D/E 才加入领域 exports |
| R2 | `code-review` | Spec；复核修复 | CHANGES REQUESTED（revision/partial_result/identity 拆分） | 增加 revision opaque 测试与 numeric 拒绝；ADR 记录对 §5.4 的有意收窄；ledger 明确 C |
| R2 | `codebase-design` | 复核设计 | PASS（3 项非阻塞） | 记录 key/parser 联动、scope variant guard、ResourceRef scope 说明 |
| R3 | `code-review` | Standards；复核 scope/coverage | CHANGES REQUESTED（不可达 throw 导致 99%） | 改为穷尽 `SCOPE_PARSERS` 映射，删除死分支；覆盖率恢复 100% |
| R3 | `code-review` | Spec；复核修订 | PASS（无阻塞） | 确认 revision、partial_result、identity 拆分 |
| R3 | `code-review` | Standards；最终确认 | PASS | 确认 scope parser、exports 与覆盖率 100% |

## L5.0-C Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；identity/health/error/lifecycle | CHANGES REQUESTED（replacement 语义缺失、key/health allow-list 未联动） | ADR/provider 补 replacement/no-hot、旧 ref 语义；共享 key/health allow-list + completeness |
| R1 | `code-review` | Spec；§5.1--5.5、§13-C | CHANGES REQUESTED（identity/lifecycle 拆分说明、P7 映射、health/timeout/cancellation/in-flight） | ADR 记录 §5.1 有意拆分、P7 生命周期映射、health 语义、timeout/cancellation 所有权 |
| R1 | `codebase-design` | provider seam | CHANGES REQUESTED（可变 lifecycle 写入 identity、helper 无消费者） | identity 只留稳定字段；新增 composition-owned ProviderLifecycleState + parser；移除 providerIdentityKey/isDomainProviderErrorCode |
| R2 | `code-review` | Standards；复核修复 | PASS（EOF 空行、ADR registered 列表） | 修复 whitespace 与列表；最终确认 PASS |
| R2 | `code-review` | Spec；复核修复 | PASS（2 项非阻塞） | 记录 features 延后；lifecycle/health 关系补充 |
| R2 | `codebase-design` | 复核设计 | PASS（1 项非阻塞） | 明确 lifecycle 是 composition 投影，不与 ProviderHealth 互换 |

## L5.0-D Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；Memory contract/tests/consumer | PASS（随后追加 scope 隔离修复） | 保持最小接口；scope 隔离与幂等语义补强后复核 |
| R1 | `code-review` | Spec；§6、§8.1、§10.3、§13-D | CHANGES REQUESTED（scope 隔离、cancellation 位置、applicability、幂等/引用语义） | summary 增加 scope；fake 按 trusted scope 过滤；记录 §6.4 有意收窄；增加 worldId/contentMediaType；幂等同 payload 返回原 ref、不同 payload 失败 |
| R1 | `codebase-design` | memory seam | CHANGES REQUESTED（无界 metadata、scope 权威、时间语义） | 移除 metadata；文档化 context.scope 权威；区分 occurredAt/recordedAt/provenance.recordedAt |
| R2 | `code-review` | Standards；复核修复 | PASS | 确认 scope/isolation/幂等/consumer |
| R2 | `code-review` | Spec；复核修复 | PASS（1 项非阻塞 recordedAt fixture） | fake replay 返回原 recordedAt |
| R2 | `codebase-design` | 复核设计 | CHANGES REQUESTED（applicability/contentMediaType 未消费、幂等相等性未定义） | summary 暴露 applicability/contentMediaType；定义幂等 payload 范围与 invalid_input；确认 PASS |

## L5.0-E Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；Knowledge contract/tests/consumer | PASS（随后收敛锚点/字段） | 保持最小接口；锚点单一化后复核 |
| R1 | `code-review` | Spec；§7、§8.1、§10.4、§13-E | CHANGES REQUESTED（source revision、exactEntityIds scope creep、loader/verification、trust marker、resource kind） | KnowledgeExactRef 类型级锚点；移除 exactEntityIds；补 loader/sourceAuthority/verification；最小只读 provider 测试 |
| R1 | `codebase-design` | knowledge seam | CHANGES REQUESTED（锚点重复、sectionId 双通道、未消费字段） | 锚点统一到 ref；移除 sectionId/sourceRevision/relevance/KnowledgeResourceKind；KNOWLEDGE_RESOURCE_TYPES 派生类型并使用 |
| R2 | `code-review` | Standards；复核修复 | CHANGES REQUESTED（恒真 unsupported 测试、snippet bound） | 删除恒真测试；fake snippet 限制 120 并断言；合同/ADR 记录 provider bound |
| R2 | `code-review` | Spec；复核修复 | CHANGES REQUESTED（search section scope、source revision 通道、snippet） | ADR 记录 document 粒度与 read section/chunk 寻址、ref+provenance.sourceRef 通道、snippet 有界 |
| R2 | `codebase-design` | 复核设计 | PASS（1 项 KEY 常量未联动，已修复） | KnowledgeResourceType 派生并应用 |
| R3 | `code-review` | Standards + Spec；最终确认 | 两轴 PASS | 无剩余阻塞发现 |

## L5.0-F Review Record

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；codec/adapter/mapping/README | CHANGES REQUESTED（resourceType 越权未记录、index.ts 修改未记录、helper 无调用者、resourceType 空值未校验、README wildcard 不准确） | 架构负责人确认保留 resourceType；ADR/台账记录 codec 与 index.ts；移除 helper 新增参数；补 resourceType 校验；修正 README |
| R1 | `code-review` | Spec；L5.0-F §13、§14.4、V50-16/17/18/22 | CHANGES REQUESTED（空 contentHash、无依赖 fence、codec 文档未更新、revision-only drift、provider ownership、legacy section、无锚点错误码） | 增加 contentHash/返回 identity/anchor 校验；dependency fence test；更新 ADR/台账；无锚点改 invalid_input；新增负向测试 |
| R1 | `codebase-design` | mapping/adapter seam | CHANGES REQUESTED | 合并 knowledge 投影、收窄 mapping 导出、重命名接口/helper、去除重复 identity 构造 |
| R2 | `code-review` | Standards；复核修复 | CHANGES REQUESTED（legacy literal 重算、domain type、revision 可选、provenance 丢失、README/ADR 偏差、dependency 扫描范围） | 固定 literal；拒绝 domain；revision 仅报告时比较；metadata 保留 provenance/raw freshness；修正文档；全 Core src 扫描 |
| R2 | `code-review` | Spec；复核修复 | CHANGES REQUESTED（Next Batch 过期、search forwarding 未断言、domain type、provenance 丢失、memory stale 未保留） | 更新台账；记录并断言 search 转发；拒绝 domain；metadata 保留 provenance；memory metadata 保留 raw freshness |
| R2 | `codebase-design` | 设计复核 | CHANGES REQUESTED（provenance 丢失、search forwarding 未测、dependency fence 过窄、diagnostics 策略重复、默认 type 文档、命名） | metadata provenance；searchCalls；全 src fence；注释 diagnostics 策略；记录 compat default；verifyExactReadResult |
| R3 | `code-review` | Standards；最终确认 | PASS | 图/依赖/覆盖率/文档一致；无阻塞 smell |
| R3 | `code-review` | Spec；最终确认 | PASS | 无缺失/scope creep；revision-only 省略 revision 作为已记录限制 |
| R3 | `codebase-design` | 设计复核 | CHANGES REQUESTED（domain error 未映射、search 产生 read 拒绝的身份、Memory bounded facts 丢失、hasEvidence sentinel、无 search→read round-trip、注释/保留键顺序） | 增加 DomainProviderError→ExtensionError 映射表与测试；search 强制 provider/type 不变量；Memory metadata 保留 contentMediaType/applicability；hasEvidence boolean；round-trip 测试；generic codec 注释；metadata 保留键最后写入 |
| R4 | `code-review` | Standards + Spec；复核修复 | 两轴 PASS（Spec 1 项非阻塞 snippet 文档偏差） | 修正 ADR/Knowledge 注释的 snippet 边界描述 |
| R4 | `codebase-design` | 复核修复 | CHANGES REQUESTED（provider ref 校验不统一/错归 caller、hasEvidence 知识端恒真、Memory 摘要字段重复声明） | 共享 provider ref parser + provider_invalid_result；Knowledge structured extraction 按 sourceId/sourceRef 判 evidence；Memory 直接接受 MemoryRecordSummary；补负向测试 |
| R5 | `code-review` | Standards；复核修复 | PASS（非阻塞：重复 provider 检查、snippet 文档不精确、sourceRef 分支未测） | 移除重复检查；校正 ADR/Knowledge 注释；增加 sourceRef 证据用例 |
| R5 | `code-review` | Spec；复核修复 | PASS（非阻塞：evidence source 未校验、snippet 文档、台账未记录注释改动） | evidence source 走共享 parser；校正 snippet 边界描述；台账记录 contracts 注释更新 |
| R5 | `codebase-design` | 复核修复 | PASS（非阻塞：read 丢弃归一化 ref、双 contentHash 通道、重复 type 规则、文本依赖 fence） | read 复用归一化 anchored ref；移除独立 contentHash 参数；统一 content type predicate；TS AST import 解析 + exports/相对越界 fence |
| R6 | `code-review` | Standards；复核修复 | PASS（非阻塞：content-type predicate 未完全复用、依赖 fence 未覆盖 tests） | 搜索改用共享 predicate；依赖 fence 覆盖 Core/L5 的 src+test，并检查 L5 exports/无后端依赖 |
| R6 | `code-review` | Spec；复核修复 | PASS（非阻塞：跨域相对导入未覆盖、P3 read 无 signal） | 跨域相对导入 fence；read signal 作为既有 P3 限制记录 |
| R6 | `codebase-design` | 复核修复 | PASS（非阻塞：AnchoredResourceRef 放宽 resourceType、fence 未覆盖 tests） | AnchoredResourceRef 派生自 KnowledgeAnchoredRef 并收窄 content type；fence 覆盖 src+test |
| R7 | `code-review` | Standards；复核修复 | PASS（非阻塞：跨域相对导入未真正校验、nextCursor 无 cursor 分支未测、两处 minor smell） | 增加 Memory↔Knowledge 相对导入检查；增加 partial-without-cursor 测试；options 重复与逐例 reject predicate 作为独立 seam/诊断可读性接受 |
| R7 | `code-review` | Spec；复核修复 | PASS | 无缺失/scope creep；revision-only 省略 revision 作为已记录限制 |
| R7 | `codebase-design` | 复核修复 | PASS（非阻塞：anchored 不变量重复、sourceId 不对称、类型别名重复、空 search fixture、README 缺 read cancellation） | 提取 assertAnchoredKnowledgeRef；文档化 sourceId 语义；统一 ContentKnowledgeResourceType/AnchoredKnowledgeRef；fixture 默认空结果；README 记录 read 无 signal |
| R8 | `code-review` | Standards；复核修复 | PASS | 无硬性 violation；剩余为测试覆盖面与文档措辞 judgement，已记录 |
| R8 | `code-review` | Spec；复核修复 | PASS | 无缺失/scope creep/wrong；revision-only 限制延续记录 |
| R8 | `codebase-design` | 复核修复 | PASS（非阻塞：evidence 规则分域、error mapper 返回 unknown、exact-ref 类型收窄、options 形状重复） | evidence 规则已在 ADR/README 分域说明；`throw map...` 显式调用保留；exact-ref 保留 hash-or-revision union；options 重复作为两个独立域名 seam 接受 |
| — | 最终结论 | 三轴 | **PASS** | 无剩余阻塞发现 |

## Issues

| ID | 问题 | 影响 | 归属 | 状态 |
|---|---|---|---|---|
| L5-001 | 本机没有 L5 总体架构文档（`ops/cognitive-resources/` 只有 L5.0 指南） | 只能以指南、ADR 0009 与现有代码为依据 | L5.0-A | 已记录 |
| L5-002 | 仓库无 Hindsight/Memory 后端、Knowledge 实现、World/Spatial Provider | L5.0 只能定义合同，不能产生后端/真实环境证据 | L5.1--L5.4 | 已记录 |
| L5-003 | P3 `ContextPortSearchRequest` 无 scope/actor/permission | Core adapter 由 composition 注入可信 scope/actor，query/limit/signal 之外的模型参数不能扩大权限 | L5.0-F | 已解决：adapter options + scope 转发测试 |
| L5-004 | P3 `ContextFreshness` 没有 `stale` | 领域 `stale` 投影为 `unknown`，绝不提升为 current；原始 freshness 保留在 Memory/Knowledge metadata | L5.0-F | 已解决：有损映射测试 |
| L5-005 | P3 `KnowledgePort.read(documentId)` 只接收字符串且现有 P7 router 使用 mode latest | `ResourceIdentity` 增加可选 contentHash/resourceType，编码保持 legacy 5-element 字节兼容并按需输出 6/7-element，解码接受 5/6/7；adapter 精确解码后调用领域 exact read，不另建 ID 命名空间 | L5.0-F | 已解决：架构负责人 2026-11-17 确认保留 resourceType；codec/读取测试 |
| L5-006 | 现有 `createContextPorts` 已把 P7 ResourceService 映射到 P3 | 每个 source 只允许一个 ContextPorts 生产者；L5 adapter 与 P7-derived port 不得同时接线，迁移必须原子替换 | L5.0-F | 已记录 |
| L5-009 | P3 `ContextPortSearchRequest` 没有 cursor/category/time-window | L5 domain 合同保留这些能力；P3 投影只支持 query/limit/signal，`nextCursor` 仅报告不可经 P3 回传；分页走领域/P7 API | L5.0-F | 已记录 |
| L5-010 | P3 `KnowledgePort.read` 返回 `ContextEntry | null`，无法表达 stale/permission/unavailable | adapter 对 not_found 返回 null；无锚点/legacy section/domain type 为 invalid_input，provider ownership 为 binding_mismatch，drift 为 version_changed，非法结果为 provider_invalid_result，禁止折叠为 null | L5.0-F | 已解决：错误分类测试 |
| L5-011 | P3 `KnowledgePort.read(documentId)` 没有 signal | 现有 P3 seam 不支持 read cancellation；adapter 只把 signal 转发给 search，read 由 P3/P7 调用方负责超时/取消 | L5.0-F | 已记录（既有 P3 限制） |
| L5-007 | 可选扩展（consolidation/ingestion/vector 等）尚无实现或消费者 | L5.0 只冻结 unsupported_operation 原则，不预留空接口 | L5.1/L5.2 | 已记录 |
| L5-008 | 远端未 fetch/核验 | 不声称本地等于远端最新 | L5.0-A | Not Run |

## File Ownership

| 路径 | 所有者 |
|---|---|
| `packages/core/src/context/**` | Core/P3 主线（L5.0 不修改内部行为） |
| `packages/core/src/extensions/**` | Core/P7 主线；L5.0-F 新增 Memory/Knowledge adapter 与 mapping 文件，修改 `extensions/index.ts` barrel 导出，并对 `extensions/validation.ts` 的 `ResourceIdentity` codec 做向后兼容 contentHash/resourceType 扩展（5/6/7-element，legacy 字节不变）。上述为 mapping-required 变更，已经架构负责人确认；其他 Core 内部行为不修改 |
| `packages/cognitive-resources/src/contracts/**` | L5.0 冻结；L5.0-G 在 ADR §9 下增量扩展泛型/For parser/操作声明，之后再次冻结；后续变更需 ADR/Review |
| `packages/cognitive-resources/test/consumers/**` | L5.0-G 新增 spatial/project test-only fixtures；不公开为 package API |
| `packages/cognitive-resources/src/memory/**` | L5.1 |
| `packages/cognitive-resources/src/knowledge/**` | L5.2 |
| World Model / Spatial / Cognitive Core | L5.3--L5.5（未开始；G fixture 不改变状态） |
| 跨模块学习与反思 | L5.6（未开始） |

## L5.0 Completion

- L5.0 状态：**Complete**。代码提交 `3a6da7b`
  (`feat(core): add cognitive resource context adapters`)；ADR 0020、
  README 与本台账随最终 docs commit 提交。
- 冻结合同：Shared Contracts（ResourceRef/Scope/Provenance/Evidence/
  Freshness/Confidence/diagnostics）、Provider identity/lifecycle/health/
  error、MemoryProvider、KnowledgeProvider。
- Core 映射：MemoryProvider.retrieve → MemoryPort.search；
  KnowledgeProvider.search/read → KnowledgePort.search/read；exact read
  锚定 revision/contentHash，null 仅 not_found，禁止 latest fallback。
- 验证：三 workspace typecheck 0；Core 1718 tests + L5 25 tests pass；
  三个新模块行/分支/函数 100%；依赖 fence 覆盖 Core/L5 src+test。
- Review：R8 三轴 PASS；非阻塞 residuals 已在 Review Record 与 Issues
  中记录，无阻塞发现。
- 未实现且明确排除：真实 Memory/Knowledge 后端、ingestion/FTS/
  Vector DB、World Model、P7 wrapper、L5.1/L5.2 领域实现。

## L5.0-G — V3 Alignment

> A–F 历史保留 Complete；G 是兼容增量，不重开原阶段。

| 项目 | 内容 |
|---|---|
| Status | **Complete**；Review R4 PASS；V3/Spatial 原文已归档 |
| Branch / worktree | `dev/cognitive-resources` / `E:\LudensAgent\Ludens-cognitive-resources` |
| Start HEAD | `f4aa9b1394737c752da7dca3f73fd134e207cd57` |
| Original L5.0 code | `3a6da7babd0cbb64e3946e5526873f3d8791b025` |
| Original L5.0 docs | `f4aa9b1394737c752da7dca3f73fd134e207cd57` |
| G guide source | `ops/cognitive-resources/ludens-l5-0-g-v3-alignment-incremental-implementation-guide-zh.md` |
| G guide SHA-256 | `a04186b5dbcb1ac4683919ef21094a18c31c2d4820db232371e61381e49e54d7` |
| V3 source | `docs/architecture/l5-cognitive-information-resources.md`，V3 3.0 / 2026-11-17，SHA-256 `ebeca3d2763b448b843122f658350735d820a8e675dcf6007e99f0e030e88bbc` |
| Spatial source | `docs/architecture/l5-spatial-cognition.md`，V3 附录 A（原文件 v1.0 / 2026-11-17），SHA-256 `7ed9b8e1baf512c8de431ff4e7289d2786f125f2ec8703a53eeafd2dc34b0b52` |
| Node / npm / TypeScript | `v24.14.1` / `10.9.0` / `5.9.3`（根 lock） |

### Decisions

- Known domains retained: `PROVIDER_DOMAINS = ["memory","knowledge"]`。
- Generic extension: identity/lifecycle/provider 泛型为 `D extends string`，
  默认仍为 `ProviderDomain`。
- Explicit-domain parsers: `parseDomainProviderIdentityFor` /
  `parseProviderLifecycleStateFor`；可信 expected domain 严格匹配。
- Operation declaration: `OperationSchemaRef` / `DomainOperationDeclaration`；
  只有界声明，无 invoke/Registry/Tool 生成。Limits: operationId 200、
  contractVersion 100、schemaId 500、schema revision 200 chars。
- `CONTRACT_VERSION`: `0.1.0 -> 0.2.0`；npm package 仍 `0.1.0`。
- ResourceRef/Scope/Provenance/Evidence/Freshness/Diagnostics 形状不变。
- No production spatial/project/construction API。
- ADR 0020 追加 §9 G addendum；状态仍 `Proposed`，不伪造 Accepted。

### Progress

| 批次 | 范围 | 状态 |
|---|---|---|
| G1 | 基线、V3/Spatial 正式归档、ADR/台账 G 小节 | Complete |
| G2 | 泛型、For parser、操作声明、CONTRACT_VERSION 0.2.0 | Complete（R4 PASS） |
| G3 | 四个消费者、domain-extensibility 测试 | Complete（R4 PASS） |
| G4 | 全量回归、Review、docs/commit 收尾 | Complete（R4 PASS；code `7d3bea4`；docs commit 见最终回复） |

### G Validation (current)

Workdir `E:\LudensAgent\Ludens-cognitive-resources`；Baseline 已执行
`git status --short`（clean）、`git branch --show-current`、
`git rev-parse HEAD`、`git log -8 --oneline`、`git diff --stat`（empty）、
`git merge-base HEAD origin/dev/cability-system`、`node/npm/npm ls`。

- `npm run typecheck --workspace @ludens/cognitive-resources`：exit 0。
- `npm test --workspace @ludens/cognitive-resources`：34 tests pass。
- `npm run typecheck --workspace @ludens/core`：exit 0。
- Core adapter/fence 定向：16 pass。
- `node --test --experimental-test-coverage "packages/cognitive-resources/test/**/*.test.ts"`：
  all files 100% line/branch/function（validation/provider/operations 均 100%）。
- Root `npm run typecheck` / `npm test`：exit 0；Core 1718 tests pass。
- 真实空间/项目/施工后端：Not Run / Not Implemented（明确非目标）。

### G Review Record

| 轮次 | Skill | 范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；G diff/docs/tests | PASS（judgement：错误优先级、记录命令、近 tautological fixture tests） | 恢复 providerId-before-domain 顺序并加测试；补 exact commands；加强借用/精确引用测试 |
| R1 | `code-review` | Spec；G-V01..18 | PASS（G-V02 原文缺失为 partial-honest；G-V07/G-T07 弱覆盖） | 增加 missing-anchor/no-latest 测试与文档；借用测试加入真实 subscription/service |
| R1 | `codebase-design` | 泛型/解析器/操作声明/消费者 | PASS（非阻塞：记录不同步、fixture tautology、优先级隐式、未用类型/README 措辞） | 同步 34 tests/root；fixture resolver；显式优先级；使用 FixtureProgressEvidence；README domain parameter |
| R2 | `code-review` | Standards；复核 | PASS（非阻塞：TDD 记录、operations.ts 描述） | 修正 operations 描述；补 TDD 说明 |
| R2 | `code-review` | Spec；复核 | PASS（G-V02 仍 partial-honest） | 保留诚实缺口记录；其余 G-V03–V15、V17 通过 |
| R2 | `codebase-design` | 复核 | CHANGES REQUESTED（Requirements/Blueprint 角色混用、progress 来源错误、fixture 测试 seam、精确比较、docs 重复） | Requirements@r1 独立；progress 用 execution provenance；测试注明 fixture 层；slim implementation doc |
| R3 | `code-review` | Standards；复核 | PASS（非阻塞：test-local 复用、TDD 过程说明） | 保留 fixture 隔离；TDD 限制已记录 |
| R3 | `code-review` | Spec；复核 | PASS（V02 partial-honest；ledger 路径笔误） | 修正 architecture 文件路径 |
| R3 | `codebase-design` | 复核 | PASS（非阻塞：fixture 逻辑重复、contentHash 比较缺失、test seam 头、docs 重复） | 增加 contentHash 比较与 fixture 头；slim implementation doc；重复 helper 作为 test-local 隔离接受 |
| R4 | `code-review` | Standards；终审 | PASS | 无阻塞；test-local duplication保持隔离 |
| R4 | `code-review` | Spec；终审 | PASS（V02 partial-honest accepted） | V01、V03–V16 pass；V02 原文缺失；V17/V18 收尾 |
| R4 | `codebase-design` | 终审 | PASS | 非阻塞：test-local resolver 语义已注明；无设计阻塞 |

| R5 | `code-review` | Standards；V3/Spatial 归档文档 | PASS | 哈希/来源一致；无实现冒充 |
| R5 | `code-review` | Spec；G-V02 关闭 | PASS | V3 3.0 全文字节一致；Spatial 为 V3 附录 A 原文；G-V01–V18 状态准确 |
| R5 | 文档复核 | G Review Record/ADR | PASS | 历史 R1–R4 的 partial-honest 行保留为历史，R5 明确关闭 V02 |

TDD 说明：新增 parser 测试与实现同批提交，未保留独立 red→green 日志，也
不声称单独运行了 `tdd` skill；以定向测试、覆盖率与 R1–R5 Review 作为本批
证据。V3 3.0 与空间专项已归档，G-V02 关闭。

### G Acceptance

| ID | 证据/状态 |
|---|---|
| G-V01 | 基线命令与 A–F 历史保留：见上表与 Baseline。 |
| G-V02 | **Pass**：V3 3.0 全文与 L5.4 空间专项（V3 附录 A，原始 v1.0）已正式归档；设计文档不冒充实现。 |
| G-V03 | 旧 parser 闭集、Memory/Knowledge 无新增必需方法；tests 覆盖。 |
| G-V04/V05 | 泛型默认 ProviderDomain；For parser 信任 expectedDomain、严格匹配；负向 tests。 |
| G-V06 | 操作声明结构/边界/只读输出；无 invoke/Registry/Tool。 |
| G-V07 | opaque revision/hash；缺锚点 discovery-only；无 latest fallback（test-local wrapper）。 |
| G-V08/V09 | project/world scope、epoch、complete vs undetermined、role 分离测试。 |
| G-V10/V11 | Blueprint/Plan/Fact/Evidence 仅 fixture；借用端口不 close。 |
| G-V12–V14 | 四消费者编译；Core 回归/fence；L5 无 Core/L6/SDK。 |
| G-V15/V16 | 命令/计数/覆盖率记录；CONTRACT_VERSION 0.2.0 vs package 0.1.0。 |
| G-V17 | A–F 保留；G Complete；V3/Spatial 来源与后续边界已交接。 |
| G-V18 | 显式暂存与真实 SHA 见 Progress Log；docs commit SHA 在最终回复报告。 |

### G Delivery

- Code: `7d3bea4` `feat(cognitive-resources): support controlled domain contract extensions`。
- Docs: 同一最终 docs commit；其 SHA 在最终回复报告，不在本文件自引用。
- 结论：G1–G4 Complete；V3/Spatial 已归档；G-V01–V18 通过。后续
  L5.1/L5.2 可并行启动；L5.4/L5.5 仍 Not Started。

### G Issues

| ID | 问题 | 影响 | 归属 | 状态 |
|---|---|---|---|---|
| G-001 | 完整 V3 与 L5.4 空间专项原文 | 原缺失；现已归档 V3 3.0 与 V3 附录 A 空间专项 | G1 | 已解决 |
| G-002 | P3 read signal/分页等既有 Core 限制 | G 不扩大 Core 接口 | G4 | 保留既有 L5-009/L5-011 |

## Next Batch

L5.0-G 完成后停止，不继续实现 L5.1/L5.2 或 L5.4/L5.5。后续启动条件：

- L5.1 Memory：基于冻结的 Shared Contracts 与 MemoryProvider，实现
  Memory 目录、后端 adapter 与测试；不得修改公共合同。
- L5.2 Knowledge：基于冻结的 Shared Contracts 与 KnowledgeProvider，
  实现 Knowledge 目录、read-only/FTS 后端与测试；不得修改公共合同。
- P3 adapter 由 Core 所有者维护；新的 P7 ResourceProvider wrapper 必须
  复用现有 `createResourceService`/`createContextPorts`，每个 source 只
  允许一个 ContextPorts 生产者。

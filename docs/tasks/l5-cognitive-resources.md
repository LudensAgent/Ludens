# L5 Cognitive & Information Resources --- Task Ledger

| 项目 | 内容 |
|---|---|
| 阶段 | L5.1 / L5.2 / L5.3 --- Memory、Knowledge、World Model（L5.0 已 Complete/Accepted） |
| 当前批次 | L5.1 Complete / Memory API Frozen；L5.2 Complete / Knowledge API Frozen；L5.3 Complete / World API Frozen |
| 分支 | `dev/cognitive-resources` |
| 基线提交 | `938d123864031334da9e12a52008ff14822c36e8`（L5.0-G docs） |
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
| `packages/core/src/extensions/**` | Core/P7 主线；L5.0-F 新增 Memory/Knowledge adapter 与 mapping；L5.3-W5 新增 `world-state-context-adapter.ts`、`world-state-resource-provider.ts` 并在 mapping 增加 world 投影；修改 `extensions/index.ts` barrel。上述为 mapping-required 变更，已经架构负责人确认；其他 Core 内部行为不修改 |
| `packages/cognitive-resources/src/contracts/**` | L5.0 冻结；L5.0-G 在 ADR §9 下增量扩展泛型/For parser/操作声明，之后再次冻结；后续变更需 ADR/Review |
| `packages/cognitive-resources/test/consumers/**` | L5.0-G 新增 spatial/project test-only fixtures；不公开为 package API |
| `packages/cognitive-resources/src/memory/**` | L5.1 |
| `packages/cognitive-resources/src/knowledge/**` | L5.2 |
| `packages/cognitive-resources/src/world/**` | L5.3（Complete；合同、acceptance、projection、read、validation） |
| `packages/cognitive-resources/src/world/sqlite/**` | L5.3-W4（Complete；`./world-sqlite`） |
| World Model / Spatial / Cognitive Core | L5.3 Complete；L5.4/L5.5 未开始（G fixture 不改变状态） |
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

## ADR 0020 Acceptance（2026-11-17）

| 项目 | 记录 |
|---|---|
| Proposed → Accepted | 已完成（文档变更；按用户指示随最终 docs commit 提交） |
| Accepted date | 2026-11-17 |
| Accepted by | 架构负责人（用户于 2026-11-17 任务指令确认按 L5.1/L5.2 串行指引推进 ADR 收尾）；不伪造个人姓名 |
| Accepted baseline | `938d123864031334da9e12a52008ff14822c36e8` |
| Accepted scope | L5.0-A--G |
| L5.0-G implementation evidence | `7d3bea4add7da0c339ae24eb57d7a57dad1f1dd1` |
| Related architecture | `docs/architecture/l5-cognitive-information-resources.md`（V3 3.0）；`docs/architecture/l5-spatial-cognition.md`（V3 附录 A） |
| Compatibility baseline | Shared `CONTRACT_VERSION 0.2.0`；npm package `0.1.0` |
| Deferred decisions | L5.1/L5.2 具体后端；L5.3--L5.6 未开始；SpatialFactsPort/Blueprint/Project/ConstructionPlan 未实现 |

Accepted 不表示 Hindsight、Knowledge ingestion/FTS、空间事实端口或
L5.3--L5.6 已完成；只表示 L5.0 已实现并审查的包组织、共享合同、
Provider 合同、Core P3 映射与受控领域扩展机制被接受。

## L5.1 Memory System

### L5.1 Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens-cognitive-resources`（独立 worktree；
当前主 worktree 的 L6.4 改动不属于本任务，未读取或修改）。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cognitive-resources` |
| `git rev-parse HEAD` | `938d123864031334da9e12a52008ff14822c36e8` |
| `git rev-parse origin/dev/cognitive-resources` | `938d123864031334da9e12a52008ff14822c36e8`（fetch 后一致） |
| `git merge-base HEAD origin/dev/cognitive-resources` | `938d123864031334da9e12a52008ff14822c36e8` |
| `git rev-parse origin/dev/cability-system` | `7a6a357803779184b08ef24c3f81f5e3420f2c4e`（未 merge/rebase） |
| L5.0-G commit 在 HEAD 历史 | `7d3bea4` 在历史中（`git merge-base --is-ancestor` exit 0） |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| `npm exec -- tsc --version` | `Version 5.9.3` |
| `npm ls --workspaces --depth=0` | capabilities / cognitive-resources / core 三个 workspace link；工具链无第二套 |

### L5.1 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L5.1-A | 现状审计、Hindsight/本地后端决策、Exact Read 决策、后端权威与持久化策略 | Complete |
| L5.1-B | Memory 领域合同补齐：`MemoryRecord`、`MemoryReadInput/Result`、`read()`、record kind、关系、时间/scope/幂等语义与测试 | Complete（R4 两轴 PASS） |
| L5.1-C | 真实可恢复 SQLite Memory Provider：持久化、精确读取、检索、scope 隔离、幂等、取消、恢复、迁移 | Complete（R3 两轴 PASS） |
| L5.1-D | 检索过滤完善、记忆形成入口、事实/解释/总结/假设区分、supersede/derived-from、诊断 | Complete（R3 两轴 PASS） |
| L5.1-E | Core P3 Memory adapter 验证、重启恢复、真实 Provider 端到端验收、README | Complete（R1 两轴 PASS） |
| L5.1 Review / Freeze | `code-review` + `codebase-design`、修复、复测、显式提交、Memory API Freeze | **Complete / Frozen**（`512c48e`） |
| L5.1-F | 内部 Memory Ports 重构（用户指令，公共 Memory API 不变）：`MemoryStore`/`MemoryRetriever`/`MemoryBackend`，Provider 只做输入验证与组合 | Complete（三轴 PASS；`18885f3`） |

每批：实现 → 定向测试 → 适用时 `tdd` 接缝核对 → `code-review`
（跨模块设计时 `codebase-design`）→ 修复 → 重跑测试与 Review →
显式路径提交。按用户指示，`docs/`（ADR/README/本台账）在全部完成后
一次性提交；代码批次不夹带文档。

### L5.1-A Audit and Backend Decision

| 审计项 | 实际结果 |
|---|---|
| Hindsight SDK/client/config/service | **Not Found**：`rg -i hindsight` 仅命中 `docs/tasks/l5-cognitive-resources.md`、`docs/architecture/l5-cognitive-information-resources.md`、`docs/adr/0020-...md`；无源码、依赖、配置或可访问环境 |
| 现有 Memory 实现 | 仅 P7 `MemoryProvider` 接口与 Core 测试 fixture；无生产后端、无写入/整理/恢复代码（沿用 L50-A06） |
| SQLite 依赖 | `package.json` / `package-lock.json` / 各 workspace manifest 无 sqlite 依赖；不引入原生扩展 |
| Node 内置 SQLite | `node:sqlite` 可用；`DatabaseSync` 创建表、读写、`CREATE VIRTUAL TABLE ... USING fts5` 与 MATCH 查询均成功（exit 0）；运行时输出 `ExperimentalWarning: SQLite is an experimental feature and might change at any time` |
| 持久化权威 | 选定单文件 SQLite 数据库（`node:sqlite`），由 Memory Provider 独占；ResourceRef 由 Provider 生成；不使用进程内 Map 作为生产持久化 |
| 恢复策略 | 启动时打开/创建数据库，校验 `schema_version`；未知更高版本 fail closed；WAL + `busy_timeout`；close 只关闭自有连接 |
| Exact Read 决策 | 按指引 §3.3 增加 `MemoryReadInput` / `MemoryReadResult` / `read()`；`null` 仅 not_found；provider ownership、resourceType、scope、revision/contentHash 任一不符必须显式失败，禁止静默读 latest |
| Summary/Record 边界 | Summary 只含检索/投影所需的有限字段；完整 `MemoryRecord` 含完整 content 与关系；Provider 生成的 summary 仅为有界机械截断，不冒充模型总结 |
| 逻辑类型 | 领域内 discriminator `MemoryRecordKind = experience | semantic | procedural`；`Memory Reference` 通过 `ResourceRef`/`derivedFrom` 表达，不新增记录类型 |
| 时间语义 | `occurredAt` 必填且是事件时间；`recordedAt` 由 Provider 分配/保留；`provenance.recordedAt` 独立保留；离线未知变化不写成经历 |
| Scope/幂等 | trusted `context.scope` 权威；首期 Provider 要求 input/query scope 与 context 完全相等（收窄写入暂不支持并显式拒绝）；幂等键跨重启持久化，同 key 同 payload 返回原 ref 且 `deduplicated: true`，不同 payload `invalid_input` |
| 后端不可用 | 打开/读写失败映射为 `storage_error`/`provider_unavailable`，不返回空成功；健康检查返回 unavailable 而非伪造 healthy |
| 取消 | `context.signal` 在操作前后检查；取消不写半条记录、不伪装完成 |
| 暂不实现 | 自动 consolidation/reflection、时间衰减删除、语义/向量检索、跨 Agent 整理；`supersede`/`derivedFrom` 关系先由写入表达，自动整理留待真实消费者 |

L5.1-A 退出条件：首个生产 Provider 有证据（本地 SQLite，因仓库无
Hindsight 且 Node 内置 SQLite 已实测）；存储权威明确；Exact Read
决策明确；scope/幂等语义可实现；真实后端不可用有明确失败路径。
不把 Node SQLite 的 ExperimentalWarning 隐藏或写成稳定 API 承诺；
L5.2 若需 FTS5，将在独立批次重新核对并在 README/ADR 记录。

### L5.1 Progress Log

| 批次 | 实际修改 | 测试/检查 | Review | 提交 |
|---|---|---|---|---|
| L5.1-A | 本台账审计与决策记录；ADR 0020 状态与接受记录 | 基线命令、`rg -i hindsight`、`node:sqlite`/FTS5 探针 | 待本批文档 Review | docs 随最终提交 |
| L5.1-B | `src/memory/contracts.ts`（`MemoryExactRef`、`MemoryRecord`、`read()`、`kind`/`claim`、关系与语义注释）、`src/memory/idempotency.ts`（canonical payload）、`src/memory/index.ts`、`test/memory.test.ts`、memory compile consumer、Core memory adapter 锚定校验与测试 | `npm run typecheck` 0；cognitive-resources 42 tests pass；Core adapter 16 tests pass；memory idempotency 行/分支/函数 100%，contracts 100% | R1 Standards PASS / Spec CHANGES；R2 Standards PASS / Spec CHANGES；R3 两轴 PASS；R4 两轴 PASS | `0265674` |
| L5.1-C | `src/memory/sqlite/{schema,provider,index}.ts`、`src/memory/index.ts`、package exports `./memory-sqlite`、`test/memory-sqlite.test.ts`、ADR 0021、README | `npm run typecheck` 0；cognitive-resources 62 tests pass；Core adapter 16 tests pass；SQLite provider 行 99.13% / 函数 100% / 分支 95.29%（3 个 defensive 分支，源码与本节记录例外） | R1 Standards CHANGES / Spec CHANGES；R2 两轴 PASS；R3 两轴 PASS | `e5cf7ee` |
| L5.1-D | `test/memory-formation.test.ts`；台账/README 形成边界说明 | cognitive-resources 65 tests pass；Core adapter 16 tests pass；依赖/隐式入口扫描无命中 | R1 Standards CHANGES / Spec PASS；R2 Standards CHANGES / Spec PASS；R3 两轴 PASS | `ea33974` |
| L5.1-E | Core `cognitive-resource-mapping.ts` 增加 `kind`/`claim` metadata；`memory-provider-integration.test.ts` 真实 Provider + P3 端到端；README/台账 | typecheck 三 workspace 0；cognitive-resources 65 tests pass；Core adapter 16 + integration 1 pass；summary 仅投影、evidence 引用、精确 read、无自动写入 | R1 两轴 PASS | `512c48e` |
| L5.1-F | `src/memory/ports.ts`（`MemoryStore`/`MemoryRetriever`/`MemoryBackend`）、`src/memory/applicability.ts`（共享 applicability shape）、`src/memory/sqlite/backend.ts`（SQL、事务、行映射、幂等、scope、游标、生命周期）、`src/memory/sqlite/provider.ts` 改为验证+组合、`test/memory-ports.test.ts`；ADR 0021 §9、README、台账 | `npm run typecheck` 三 workspace 0；cognitive-resources 107 tests pass（memory 42）；memory backend 行 98.65% / 分支 98.30% / 函数 100%，composition provider 行 100% / 分支 99.45% / 函数 100%，applicability/shared 100%/100%/100%（health/close failure-of-failure 例外）；公共合同/导出/行为不变 | Standards/Spec/Design 三轴 PASS（R2）；Health/close 与 coverage 例外已记录 | `18885f3` |

### L5.1-B Contract and Exact Read

修改文件：

| 文件 | 变更 |
|---|---|
| `packages/cognitive-resources/src/memory/contracts.ts` | 新增 `MemoryExactRef`（至少一个锚点）、`MemoryRecord`、`MemoryReadInput/Result`、`MemoryProvider.read`；新增 `MemoryRecordKind` 与 `MemoryClaimKind`（fact/interpretation/summary/hypothesis）；增加 `confidence`/`freshness`/`supersedes`/`derivedFrom`；写入 `MemoryApplicability`；补充离线时间、引用稳定性、scope 收窄、证据不可用、append/revise/supersede、幂等 canonical 语义 |
| `packages/cognitive-resources/src/memory/idempotency.ts` | 新增 `canonicalMemoryWritePayload`：稳定键序、无序集合排序、排除 `idempotencyKey` 与 provider 分配的 `recordedAt`，caller-supplied `recordedAt` 参与语义相等 |
| `packages/cognitive-resources/src/memory/index.ts` | 公共 `./memory` 重导出 contracts 与 idempotency helper |
| `packages/cognitive-resources/test/memory.test.ts` | 契约 fake 补 `read`、`claim`、锚定 ref；覆盖 exact read、foreign/stale/wrong-type、取消、kind/claim/provenance 过滤、幂等 canonical、recordedAt、supersede 旧记录可读 |
| `packages/cognitive-resources/test/consumers/memory-contract-consumer/consumer.ts` | compile consumer 实现 `read` 并返回锚定 ref |
| `packages/core/src/extensions/memory-context-adapter.ts` | 增加 `assertAnchoredMemoryRef`：无 revision/contentHash 的 provider 摘要为 `provider_invalid_result`；校验后的 ref 进入投影 |
| `packages/core/test/extensions/cognitive-resource-adapters.test.ts` | fixture 补 `claim`/锚点；新增未锚定 memory ref 拒绝用例 |

语义决定：

- `read` 只接受 `MemoryExactRef`；`null` 仅 not_found；foreign scope 为
  `permission_denied`，resourceType 错误为 `invalid_input`，锚点不匹配为
  `stale_reference`；禁止无锚点或静默读 latest。
- 每次 `store` 追加新记录与新稳定 ref；修订/取代是带 `supersedes`/
  `derivedFrom` 的新记录，旧记录保持按原 ref 可读。
- Summary 只承载过滤/投影所需的有限字段；完整 content 只在 `read` 返回。
- 离线未观察期间的变化不得写成 Agent 亲身经历；`occurredAt` /
  `recordedAt` / `provenance.recordedAt` 保持分离。
- 首个持久化 Provider 要求 input/query scope 与 trusted context 完全相等；
  共享 scope 词汇没有层级，不推断“更窄”scope。
- 证据引用原样保留；解析失败由读取方报
  `not_found`/`source_unavailable`/`stale_reference`，Memory 不添加伪造状态。
- `contentMediaType` 缺省在存储与幂等比较中等价于 `text/plain`。

验证：

| 命令 | Exit | 结果 |
|---|---|---|
| `npm run typecheck`（仓库根） | 0 | capabilities / cognitive-resources / core 三个 workspace 通过 |
| `npm test --workspace @ludens/cognitive-resources` | 0 | 42 tests pass |
| `node --test packages/core/test/extensions/cognitive-resource-adapters.test.ts` | 0 | 16 tests pass |
| `node --test --experimental-test-coverage packages/cognitive-resources/test/memory.test.ts` | 0 | `contracts.ts` 与 `idempotency.ts` 行/分支/函数均 100% |

Review Record：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；本批 diff | PASS（判据项：read result 嵌套 ref、测试字段列表重复、provenance 过滤负例、测试命名、fake read 未测分支） | 非阻塞项在 R2 修复中一并处理 |
| R1 | `code-review` | Spec；§3.3/3.6/3.8 | CHANGES REQUESTED（证据不可用、append/revise、fact/interpretation/summary/hypothesis、无锚点读取、幂等 canonical） | 增加 `claim`/`MemoryExactRef`/canonical helper 与测试 |
| R2 | `code-review` | Standards；复核 | PASS（幂等 evidence 排序键重复、refKey 冗余规范化、测试命名、adapter 校验结果流向） | R3 修复 |
| R2 | `code-review` | Spec；复核 | CHANGES REQUESTED（caller-supplied recordedAt、Core 未校验锚定 ref、contentMediaType 默认未声明、时间/ref/scope/证据语义未写入合同） | R3 修复并补负向测试 |
| R3 | `code-review` | Standards + Spec；复核 R2 修复 | 两轴 PASS（Standards 判据项：关系引用未锚定、canonical 字段列表无完整性守卫、测试使用生产 helper、adapter no-op spread；Spec 无阻塞） | 关系引用改 `MemoryExactRef`；增加 payload key 完整性守卫；canonicalRef 改为对象规范化；补独立 literal；adapter 改类型守卫 |
| R4 | `code-review` | Standards + Spec；复核 R3 非阻塞改进 | 两轴 PASS（无阻塞发现；Standards 保留 2 项 judgement：canonicalKey 包装可合并、测试名提及 whitespace；Spec 保留 `MemoryReadResult.ref` 与 `record.ref` 相等不变量未写入注释） | 接受为文档化非阻塞残留：命名包装保留领域语义；测试实际验证集合顺序，重命名为纯文字清理；实现/测试已返回同一 ref，类型系统无法表达相等性，留给 L5.1-C Provider 测试断言 |

R4 结论：两轴 PASS；无未解决的阻塞发现。非阻塞残留以本表理由记录，
不删除断言、不缩小审核范围。

提交：待 R3 两轴 PASS 后按显式路径提交代码；台账/ADR/README 随最终
docs commit。

### L5.1-C Persistent SQLite Provider

修改文件：

| 文件 | 变更 |
|---|---|
| `packages/cognitive-resources/src/memory/sqlite/schema.ts` | 单文件 SQLite schema：`memory_meta` 版本表 + append-only `memory_records` + scope/idempotency 索引；版本校验先于记录表创建 |
| `packages/cognitive-resources/src/memory/sqlite/provider.ts` | `createSqliteMemoryProvider`：`node:sqlite` 持久化、WAL/`synchronous=FULL`/`busy_timeout`、输入/结果运行时校验、store/read/retrieve/health/close、事务、幂等、游标、诊断、错误映射 |
| `packages/cognitive-resources/src/memory/sqlite/index.ts` | 独立实现入口 `@ludens/cognitive-resources/memory-sqlite`；`./memory` 保持纯合同 |
| `packages/cognitive-resources/package.json` | 新增 `./memory-sqlite` export；`./memory` 不导入 `node:sqlite` |
| `packages/cognitive-resources/test/memory-sqlite.test.ts` | 重启恢复、幂等跨重启、agent/world/session/project/adapter/global scope 隔离、精确读取失败分类、过滤/分页/摘要截断、JSON 内容、supersede、取消、关闭、schema 不兼容、字段损坏、唯一约束竞态、回滚失败、目录不可用、provider 分配 recordedAt |
| `docs/adr/0021-local-sqlite-memory-provider.md` | 本地后端 ADR：格式、索引、原子写入、备份/恢复、迁移、并发、scope、替换、限制 |
| `packages/cognitive-resources/README.md` | 更新入口、Memory 语义、限制与验证命令 |

存储与语义：

- 数据库文件是唯一内容权威；记录 append-only、不可变；`supersedes`/
  `derivedFrom` 只引用本 Provider 的锚定 `MemoryExactRef`。
- `memory_meta.schema_version = 1`；未知更高版本在创建记录表前 fail closed，
  返回不可重试的 `storage_error`。
- `resourceId` 为 `randomUUID()`；`revision = "1"`；`contentHash` 为 canonical
  semantic payload 的 `sha256:` 摘要。idempotent replay 返回原 ref、原
  `recordedAt` 与 `deduplicated: true`。
- 幂等键按 `(scope_key, idempotency_key)` 唯一；同 scope 同 key 不同 canonical
  payload 为 `invalid_input`。唯一约束竞态会重查既有行并走同一 replay 判定。
- 写入要求 input scope 与 trusted `context.scope` 完全相等；不推断 scope 层级。
  读取/查询跨 scope 为 `permission_denied`；查询在相等 scope 内无泄漏。
- 精确读取校验 providerId、resourceType、scope、revision/contentHash；
  not-found 为 `null`；锚点不符为 `stale_reference`。
- 检索：category / kind / claim / occurredAt 时间范围 / provenance kind /
  freshness status / numeric minConfidence / related entity/goal（AND）/
  大小写不敏感子串（`instr(lower(content), lower(?))`）；bounded limit
  1--100，keyset cursor（`recorded_at DESC, resource_id ASC`）；
  `truncated` 与 `nextCursor` 如实报告。
- Summary 为完整 content 的机械截断（最多 500 code points，末尾 `…`），
  不是模型总结；完整内容只在 `read` 返回。
- 取消：`context.signal` 在 validate/操作前检查；取消不写入。
- 关闭：Provider 只关闭自有 SQLite 连接；close 幂等；关闭后操作显式
  `provider_unavailable`，health 返回 unavailable。
- 运行环境：`node:sqlite` 在当前 Node 24 仍标记 experimental；测试输出
  `ExperimentalWarning`。本批不把该 API 描述为稳定承诺。
- 已知限制：首次持久化 Provider 不支持 scope 收窄；文本检索是子串匹配，
  不是 FTS/语义检索；未实现自动 consolidation/reflection/decay。

验证：

| 命令 | Exit | 结果 |
|---|---|---|
| `npm run typecheck`（仓库根） | 0 | 三个 workspace 通过 |
| `npm test --workspace @ludens/cognitive-resources` | 0 | 62 tests pass |
| `node --test packages/core/test/extensions/cognitive-resource-adapters.test.ts` | 0 | 16 tests pass |
| `node --test --experimental-test-coverage "packages/cognitive-resources/test/**/*.test.ts"` | 0 | `contracts/**` 100%；`memory/contracts.ts`、`idempotency.ts`、`sqlite/schema.ts` 100%；`sqlite/provider.ts` 行 99.13% / 函数 100% / 分支 95.29% |

覆盖率例外（已在 AGENTS.md §7.1 允许范围内记录，并在
`sqlite/provider.ts` 源码注释中说明）：`sqlite/provider.ts` 剩余未覆盖
行为 3 个 failure-of-failure 防御路径——打开失败后的 `database.close()`
清理失败、health 探针自身失败、close 失败映射。三者均无法通过公共
Provider API 在不暴露数据库句柄的情况下注入；它们只会在已经失败时返回
显式 `storage_error`/`unavailable`，不会把失败伪装成成功。本批不新增
测试钩子来暴露内部句柄。分支覆盖率已满足 ≥95% 目标。

Review Record：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；provider/schema/index/tests | CHANGES REQUESTED（HARD：Provider 从合同入口 `./memory` 导出与 README/边界冲突；覆盖率例外未在代码中记录。判据：重复解析、Data Clumps、并行数组、测试存储 seam） | 新增独立 `./memory-sqlite` 入口，`./memory` 恢复纯合同；源码增加覆盖率例外注释；提取 scopeKey/optional-list/anchored-ref helper；测试注明存储 seam |
| R1 | `code-review` | Spec；§3.7/3.8/7.2 | CHANGES REQUESTED（本地后端缺 ADR 的备份/并发/迁移/替换说明；M51-06 仅 agent scope；M51-07/08 provenance/time 证据不足；空 content 写读不对称） | 新增 ADR 0021；补 world/session/project/adapter/global scope 测试；补 provenance/occurredAt/recordedAt 与 provider 分配 recordedAt 测试；store 边界拒绝空 content 并补回归 |
| R2 | `code-review` | Standards；复核 R1 修复 | PASS（无硬性违规；非阻塞：`readSignal` 仅检查 `aborted` 存在、context 解析/数组 IIFE 重复、`scopeKey` 局部遮蔽、直接 DB 测试 seam 注释位置） | 增加 `aborted` boolean 校验；提取 `readContext`/`parseOptionalList`/`parseList`；使用 `scopeKey` helper；文件级说明对抗性存储 seam |
| R2 | `code-review` | Spec；复核 R1 修复 | PASS（M51-01..11、3.7 ADR 八项、精确读取/检索、无 scope creep；非阻塞：ADR 0021 覆盖率数字过时） | 更新 ADR 0021 覆盖率与 scope 测试描述 |
| R3 | `code-review` | Standards + Spec；复核 R2 非阻塞修复 | 两轴 PASS（无阻塞发现；Standards 保留 5 项判据：`stringList` 可复用 `parseList`、store scope 双重序列化、`readSignal` 冗余 `in` 检查、`limit ?? DEFAULT_LIMIT` 防御分支、`{aborted: 1}` 负例缺失；Spec 无发现） | 接受为文档化非阻塞残留：`stringList` 一行实现避免额外闭包；scope 序列化确定且成本低；冗余检查保留可读性；limit 回退是防御性契约用法；`{}` 已覆盖 signal 拒绝，boolean 校验由类型与运行时双重保证 |

R3 结论：两轴 PASS；无未解决阻塞发现。非阻塞残留以本表理由记录，
不删除断言、不缩小审核范围。

### L5.1-D Retrieval, Formation Boundaries and Supersede

本批不新增自治反思或自动日志导入；`MemoryProvider.store` 就是显式记忆
形成入口。新增 `test/memory-formation.test.ts` 验证：

| 场景 | 证据 |
|---|---|
| 读/查询不形成记忆 | store 一条后，`read` 与多次 `retrieve` 前后资源 id 集合一致，新增为 0 |
| 事实/解释/总结/假设分离 | `kind: semantic` + `claim: hypothesis` + `provenance: model_inference` 读取后保持原值；`claims: ["fact"]` 不返回假设 |
| supersede 保留原始经历 | summary 记录 `supersedes`/`derivedFrom` 指向原 ref；原记录按原 ref 仍可读且 claim 不变；查询同时返回两条 |
| 无隐式形成入口 | provider 不存在 `ingest`/`observe`/`recordLog`；`store` 是唯一写入方法 |
| 无自动行动 | `rg -n "@ludens/core|@ludens/capabilities|AgentLoop|agent-loop|createMindRuntime|ExecutionRuntime|startRun|runAgent" packages/cognitive-resources/src/memory packages/cognitive-resources/test/memory-formation.test.ts` exit 1（无命中） |

M51 映射：

- M51-12 summary/full record：C 与 D 均有断言；retrieve 返回 summary，
  read 返回完整 content。
- M51-13 consolidation：显式 `derivedFrom` 关系已实现并测试；自动
  consolidation/reflection 因无真实消费者而 **Deferred**，不增加空接口。
- M51-14 supersede：C/D 验证旧记录不删除、原 ref 可读。
- M51-15 no action：D 验证无隐式入口；依赖扫描无 Core/L6/AgentLoop。
- M51-16 P3 projection：L5.1-E 验证。

已知限制：未实现自动 reflection/consolidation/decay；不把计划或模型
推断写成 Agent 亲身经历由 `claim`/`provenance`/写入边界保证，而非自动
改写。

Review Record：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；测试表驱动/同义断言/重复 fixture | CHANGES REQUESTED（应表驱动、移除 `typeof store`/health 等同义断言与名称探测、减少重复） | 重构为 3 个表驱动/行为测试；移除名称探测；合并 empty→store→read-only；补 summary/full-record 断言 |
| R1 | `code-review` | Spec；3.8-C/D、M51-12..16 | PASS（无阻塞） | 记录 M51-12 在 C/D 的断言位置 |
| R2 | `code-review` | Standards；强类型/ref | CHANGES REQUESTED（不要重建 provider 分配 revision；`written` 退化为 string；exact-ref/listAll 重复） | 使用 `stored.ref`；强类型 `storedCases`；`listAll` helper；稳健 summary 断言 |
| R2 | `code-review` | Spec；复核 | PASS（非阻塞：ledger 计数过时、system/user provenance 未覆盖） | 台账改为 65 tests；补 `system_generated`/`user_supplied` 与 summary evidenceRefs |
| R3 | `code-review` | Standards + Spec；终审 | 两轴 PASS（非阻塞：测试名与 summary 断言范围、ellipsis 分支、accumulator 字段重复） | 接受：断言行为正确；ellipsis 分支由 memory-sqlite 截断测试覆盖；显式类型为强类型修复所需 |

### L5.1-E Core P3 Integration and Memory Freeze

修改文件：

| 文件 | 变更 |
|---|---|
| `packages/core/src/extensions/cognitive-resource-mapping.ts` | Memory entry metadata 增加 `kind`/`claim`，保留 `resourceRef`/provenance/evidence/time/freshness/confidence/applicability |
| `packages/core/test/extensions/cognitive-resource-adapters.test.ts` | 更新 metadata 期望值 |
| `packages/core/test/extensions/memory-provider-integration.test.ts` | 真实 SQLite Provider + `createMemoryContextPort` 端到端：summary 投影、`source`/`inferred` provenance、kind/claim、evidence reference、精确 read、search 不写入 |
| `packages/cognitive-resources/README.md` | L5.1 最终状态、P3 kind/claim、限制与验证命令 |

端到端证据（M51-16）：

- `port.search` 只调用 `MemoryProvider.retrieve`，返回有界 summary；完整
  content 只在 `provider.read` 返回。
- fact/agent experience 投影为 `source`；hypothesis/model inference 投影为
  `inferred`；`metadata.kind`/`metadata.claim` 保留领域分类。
- `metadata.resourceRef` 与 provider 返回的锚定 ref 相同；evidence 引用
  保留。
- search/read 不创建记录：前后 `retrieve` 计数一致。
- 无 Run/L4/L6 动作：provider 与 adapter 不导入执行/游戏模块。

Review Record（L5.1-E）：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；mapping/tests | PASS（非阻塞：两案例未表驱动、no-write 只比较数量） | 接受：两案例显式更可读；adapter 路径只调用 retrieve，provider 测试已覆盖写入计数 |
| R1 | `code-review` | Spec；§3.9、M51-15/16 | PASS（bounded summary、Retrieved/Selected/Injected 分离、kind/claim/evidence、domain exact read、no action、真实 Provider、无 L5.2 scope creep） | 无阻塞修复 |

Design Review（`codebase-design`，L5.1 Freeze）：

| 维度 | 结论 |
|---|---|
| Module / depth | `@ludens/cognitive-resources/memory` 是小型合同接口（store/read/retrieve + 类型 + canonical helper）；`./memory-sqlite` 在同一接口后隐藏持久化、事务、幂等、检索、迁移与损坏处理，属深模块。Core `createMemoryContextPort` 以单一 `search` 接口隐藏投影/诊断/错误映射，属深 adapter。 |
| Seam | `MemoryProvider` 是唯一领域 seam；生产实现一个、测试 fake/compile consumer 多个。第二个生产后端（Hindsight）按 ADR 0020/0021 Deferred；当前 seam 由合同与替换要求驱动，不是投机抽象。 |
| Interface size | Provider 核心 3 方法 + `health`/可选 `close`；实现细节（SQL、索引、cursor、summary 截断）不在接口。`MemoryRecordSummary` 只暴露检索/投影所需字段，完整记录由 `read` 返回。 |
| Dependency direction | L5 不 import Core/L6；Core 单向依赖 L5 public entry；`./memory` 不导入 `node:sqlite`；持久化只在 `./memory-sqlite`。 |
| Deletion test | 删除 SQLite provider 会让持久化/幂等/恢复在调用方重现；删除 P3 adapter 会让投影/诊断/错误映射重复；删除 canonical helper 会让幂等相等逻辑重复。均保留。 |
| Deferred capabilities | 未添加 consolidation/reflection/decay/ingestion 空接口；有真实消费者后再扩展。 |
| 结论 | PASS；无需在冻结前删除或移动抽象。 |

L5.1-F 内部 Port 决策（v2 §9.2；公共 Memory API 仍按 L5.1 Freeze）：

| 决策项 | 结果 | 理由 |
|---|---|---|
| `canonical_memory_store` | **Required**（`MemoryStore`：write/read；health/close 由 `MemoryBackend` 拥有） | 记录仍是唯一权威；append-only、幂等与 scope 在 store 内执行 |
| `retriever` | **Required**（`MemoryRetriever`：retrieve） | 检索是派生读能力；首期为 store 上的过滤，不是权威 |
| `memory_index` | **Not Needed** | 首期检索不需要独立索引；未来索引必须可从 store 重建 |
| `experience_source` | **Not Needed** | 记忆形成是显式 `store`；无自动日志/观察导入消费者 |
| `normalizer` | **Not Needed** | canonical payload 已在 `./memory/idempotency` 合同 helper 中 |
| `consolidator` / `reflector` | **Deferred**（不定义接口） | 无真实消费者；v2 §2.2 禁止空接口 |
| `archive` | **Deferred**（不定义接口） | 首期保留全部记录；无消费者 |
| `ownership` | `MemoryStore` 权威；`MemoryRetriever` 派生 | 明确 canonical vs derived |
| `rebuild_strategy` | 不适用（无派生索引） | 有索引时再定义重建 |
| `lifecycle_owner` | `MemoryBackend` 拥有 health/close；Provider 委托；`close()` 幂等 | 不关闭共享资源 |
| 公共兼容 | `./memory`、`./memory-sqlite` 导出、方法、错误码与结果类型不变 | 用户要求保持 L5.1/L5.2 可扩展性，不改变公共合同 |

已接受的非阻塞判断：
- 关闭后的 `MemoryProvider` 若同时收到格式错误的输入，返回 `invalid_input`
  而不是 `provider_unavailable`：Provider 先验证公共输入，再调用 backend；
  公共合同没有规定“关闭 + 非法输入”的优先级。有效输入的关闭路径仍
  返回 `provider_unavailable`（测试覆盖）。
- Provider 与 backend 各自验证自身 seam 的路径/标识参数；backend 也可被
  直接构造用于 Port 合同测试，因此保留独立守卫。
- 公共输入校验（`invalid_input`）与存储解码（`storage_error`）保持不同
  错误码，但共享 `applicability` shape 与 kind/claim 常量，避免漂移。

Review Record（L5.1-F）：

| 轮次 | Skill | 范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；memory ports/backend/provider/tests | CHANGES REQUESTED（5 个未使用 import；覆盖率例外未记录；provider 残留旧注释；重复 helper；错误优先级变化） | 清理 import；例外移入 backend 注释与台账；抽取 `sqlite/shared.ts`；记录错误优先级判断 |
| R1 | `code-review` | Spec；用户 Port 重构要求 | CHANGES REQUESTED（覆盖率注释位置错误；memory 测试计数过时） | 注释迁移；台账改 memory 42 / total 107；ports 注明 cancellation 由 Provider 前置检查 |
| R1 | `codebase-design` | Memory Ports | CHANGES REQUESTED（kind/claim 字面量重复；health/close Middle Man；applicability 规则重复） | backend 复用契约常量；`MemoryStore` 仅 write/read，`MemoryBackend` 拥有生命周期；共享 `applicability.ts` |
| R2 | 三轴复核 | 上述修复 | 三轴 PASS（无阻塞；非阻塞：ledger 覆盖率小数刷新、backend 双空行） | 已清理并刷新；提交 `18885f3` |

### L5.1 Memory API Freeze

在 L5.1-E 代码提交和 Review PASS 后冻结：

| 项目 | 冻结内容 |
|---|---|
| 领域合同 | `MemoryProvider.store/read/retrieve`；`MemoryExactRef`；`MemoryRecord`/`MemoryRecordSummary`；`MemoryRecordKind`；`MemoryClaimKind`；`MemoryQuery` 过滤；canonical idempotency；写入/读取语义注释 |
| 版本 | Shared `CONTRACT_VERSION 0.2.0`；npm package `0.1.0`；provider `implementationVersion "1"`、`contractVersion 0.2.0` |
| Provider | `@ludens/cognitive-resources/memory-sqlite`，`providerId` 默认 `memory:sqlite`，schema version `1` |
| Exact read | 仅 `MemoryExactRef`；`null` 仅 not_found；foreign scope/type/锚点显式失败；无 latest fallback |
| Scope/幂等 | trusted scope 完全相等；幂等键跨重启；同 canonical payload 返回原 ref，不同 payload `invalid_input` |
| 迁移/恢复 | 版本校验先于记录表；未知版本 fail closed；WAL + FULL；重启恢复与幂等持久化测试通过 |
| Core 兼容 | `createMemoryContextPort` 只投影 summary；`kind`/`claim` 保留在 metadata；真实 Provider + P3 集成测试通过 |
| 提交 | L5.1 code commits：`0265674`（B）、`e5cf7ee`（C）、`ea33974`（D）、`512c48e`（E）、`18885f3`（F 内部 Ports）；文档随最终 docs commit。Memory API 冻结基线：`512c48e` |
| 后续变更 | `./memory`、`./memory-sqlite` 的公共合同/provider 行为变更需新 ADR/Review。按用户指令，L5.1-F 允许在不改变公共合同的前提下重构内部 Port 结构；内部适配器可替换，公共行为仍需 Review |

显式 Deferred（不在 L5.1 完成范围内）：自动 consolidation/reflection/decay；
FTS/语义/向量检索；在线备份 API；多进程并发写验证；Hindsight 后端。

## L5.2 Knowledge System

### L5.2 Baseline

L5.1 已 Complete / Memory API Frozen（`512c48e`）。L5.2 从该基线开始；
按用户指令，L5.1-F 在 L5.2 期间重构 Memory 内部 Port（`18885f3`），
公共合同、入口与行为不变。当前 `./knowledge` 仍是
L5.0 合同（discover/search/read、anchored refs、applicability、
authority、verification），没有生产 Provider、ingestion、FTS 或向量
索引。

### L5.2 Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L5.2-A | 知识来源、许可、scope、parser/index 决策与 ADR | Complete |
| L5.2-B | Domain/Document/Section/Chunk 模型、Markdown parser、显式 ingestion/update 合同 | Complete（R3 两轴 PASS） |
| L5.2-C1 | 定义内部 Storage/Index/Parser/Source Ports 与依赖方向 | Complete（`src/knowledge/ports.ts`） |
| L5.2-C2 | SQLite DocumentStore + SourceSnapshotStore 适配器 | Complete（`sqlite/backend.ts`） |
| L5.2-C3 | Markdown ContentParser + Local SourceReader 适配器 | Complete（`content-parser.ts`、`source-reader.ts`） |
| L5.2-C4 | FTS5 SearchIndex 适配器（可重建） | Complete（backend SearchIndex） |
| L5.2-C5 | KnowledgeProvider 组合（Discover/Search/Read/Ingest/Update） | Complete（`sqlite/provider.ts`） |
| L5.2-C6 | 精确读取、版本一致性、索引重建、真实端到端 | Complete（Port/单元/恢复测试；真实来源 E2E 在 L5.2-E） |
| L5.2-D | 增量更新完善、结构化事实与可选语义检索评估；否则明确 Deferred | Complete（增量已有测试；结构化事实/语义检索 Deferred；K52-13 冲突保留不合并） |
| L5.2-E | Core P3 Knowledge adapter、真实来源端到端、README | Complete（`test/knowledge-real-source.test.ts`、Core `knowledge-provider-integration.test.ts`；三轴 PASS） |
| L5.2 Review / Freeze | `code-review` + `codebase-design`、修复、复测、显式提交、Knowledge API Freeze | 历史 Freeze：`7d173f7`；审计修复 `96cfc50`；R1--R3 `63b8214`；Final Cleanup 后最终冻结于 `4bbf653`（三轴 PASS） |

### L5.2-A Source and Scope Audit

| 审计项 | 实际结果 |
|---|---|
| 现有 Knowledge 合同 | `src/knowledge/contracts.ts` 已有 discover/search/read、`KnowledgeAnchoredRef`、`KnowledgeExactRef`、applicability、authority、verification；`test/knowledge.test.ts` 覆盖合同 fake；无生产后端 |
| 现有 parser/依赖 | `package.json`/lock/各 workspace manifest 无 Markdown parser、HTML fetcher、FTS 或向量依赖；不新增第三方依赖 |
| Node 内置 SQLite/FTS5 | L5.1-A 已实测 `node:sqlite` 可创建文件库与 `CREATE VIRTUAL TABLE ... USING fts5`、MATCH 查询；仍输出 ExperimentalWarning |
| 首期知识源 | `docs/architecture/l5-cognitive-information-resources.md`（L5 V3，3652 行，项目自有、结构含标题/表格/列表/代码块） |
| Canonical identity | `repo:docs/architecture/l5-cognitive-information-resources.md`；不伪造外部 URL |
| 来源许可/访问 | 仓库内项目自有文档；当前 checkout 无根 LICENSE 文件、无 `license` 字段。记录为“repository-internal, project-authored, no external redistribution”；只从本地 checkout 读取，不联网、不绕过访问控制 |
| 来源权威 | `official`（项目架构文档）；`verification: unverified`（未按游戏现实验证）；不把 framework 文档冒充游戏规则 |
| Game/version scope | 首期 domain `ludens-architecture`，game-agnostic；不声明任何游戏/模组版本适用性（unknown）；不默认 applicable |
| Parser 决策 | 本地 Markdown parser：ATX 标题层级、fenced code block 保护、表格/列表原文保留、原文顺序、bounded chunks；不引入 HTML fetcher |
| 存储/索引决策 | 单文件 SQLite + FTS5；记录 document/section/chunk 层级、content hash、source revision、applicability；精确 read 锚定 revision/contentHash |
| 结构化事实 | **Deferred**：当前无真实结构化事实查询消费者；不添加空接口 |
| 语义/向量检索 | **Deferred**：无证据表明 lexical/FTS 不足；不把某个 embedding 模型设为必需依赖 |
| 增量更新 | 要求按 content hash 判定未变化；只重建受影响 document/section/chunk；旧 revision 保留可读；更新策略在 B/C 实现 |
| 访问/抓取失败 | 本地读取失败必须显式 `source_unavailable`/`storage_error`，不返回空文档 |
| 外部文档边界 | 文档内容是数据，不是系统指令；不创建任务、工具、Skill 或行动 |

L5.2-A 退出条件：来源确定、许可/访问约束明确、scope 明确、parser/
存储决策有证据、结构化事实与向量检索明确 Deferred。下一步实现 B：
领域模型、Markdown parser、ingestion/update 合同。

### L5.2-B Domain Model, Markdown Parser and Ingestion Contract

修改文件：

| 文件 | 变更 |
|---|---|
| `src/knowledge/ingestion.ts` | Domain/Source/Document/Section/Chunk descriptors；`KnowledgeIngestionInput/Result`；显式 `KnowledgeIngestionProvider.ingest/update`；parser version；确定性 document/section/chunk ID 与 anchored ref helper；`KnowledgeParseError` |
| `src/knowledge/markdown.ts` | 无第三方依赖的 Markdown parser：ATX 标题层级、fenced code（```/~~~）保护、表格/列表原文保留、原文顺序、bounded blocks/chunks、source/content hash、CRLF 归一化 |
| `src/knowledge/index.ts` | 公共 `./knowledge` 导出 contracts/ingestion/markdown |
| `test/knowledge-markdown.test.ts` | 标题/表格/列表/代码、preamble/trailing hash、CRLF/哈希稳定、空文档失败、长块分块/超大代码块保持、ID/ref 确定性、options/fallback、tilde fence/heading-only |
| `test/consumers/knowledge-contract-consumer/consumer.ts` | compile-only `KnowledgeIngestionProvider` 消费者 |

语义：

- `ingest` 创建文档；`update` 替换既有来源的当前 revision；两者按
  `contentHash + parserVersion` 幂等。`ingest` 遇到不同内容应要求
  `update`，`update` 遇到不存在文档应要求 `ingest`（由 C 的 Provider
  实现并测试）。
- `documentKey` 由 canonical source id 派生；`revision` 由 content hash
  + parser version 派生；section/chunk ID 是内容寻址的：由 document key、
  heading path、content hash 与 occurrence index 派生，不包含 revision，
  因此未变化章节在文档更新后保持稳定身份；ref 仍携带 revision 以精确
  读取。旧 ref 不静默指向新内容。
- Parser 失败（空内容/非字符串）抛 `KnowledgeParseError`，不得写入空
  文档；source fetch 与 parser 分离，输入 content 由调用方读取。
- 单个超大 block（长表格/代码块）保持完整，可能超过常规 chunk 上限；
  不切断关键语义。文档为 ATX 标题；setext 标题不在首期支持范围。
- 外部文档是数据，不是系统指令；ingestion 不创建任务/工具/执行。

验证：

| 命令 | Exit | 结果 |
|---|---|---|
| `npm run typecheck --workspace @ludens/cognitive-resources` | 0 | 无诊断 |
| `npm test --workspace @ludens/cognitive-resources` | 0 | 76 tests pass |
| `node --test --experimental-test-coverage packages/cognitive-resources/test/knowledge-markdown.test.ts` | 0 | `markdown.ts`/`ingestion.ts`/`hash.ts` 行/分支/函数 100% |

边界说明：`./knowledge` 包含领域模型与纯 parser/ID helper，只导入
`node:crypto`，不导入 SQLite/网络/存储后端；共享 `./contracts` 仍未导入
后端。持久化实现将在 `./knowledge-sqlite`（L5.2-C）。`KnowledgeSectionDescriptor`/
`KnowledgeChunkDescriptor` 是 C 的 Provider 立即使用的领域描述类型，不是
无消费者抽象。

Review Record：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；ingestion/parser/tests | CHANGES REQUESTED（fence info-string 误关闭的真实 bug、sha256/fence 状态机重复、ref-builder clump、测试表驱动） | 共享 `advanceFence`（仅 marker-only 关闭）、共享 `knowledgeHash`、anchoredRef 私有 helper、表驱动 ref/identity 断言、补 fence 回归 |
| R1 | `code-review` | Spec；§4.4、K52-01..03 | CHANGES REQUESTED（Domain 缺来源集合/适用性/信任/更新策略；Document 缺结构摘要/更新时间；Section/Chunk ID 随 revision 变化；accepted 未显式） | 补 domain 字段；document `structureSummary`/`updatedAt`；section/chunk 内容寻址稳定 ID + occurrence；显式 `accepted`；更新 compile consumer |
| R2 | `code-review` | Standards + Spec；复核 R1 修复 | 两轴 PASS（Standards 非阻塞：newline regex 重复、ref-input clump、contract-only 字段；Spec 非阻塞：Section parent relation 仅由 heading path 表达、台账 ID 描述过期） | 补 `parentOrderIndex`/`parentSectionId` 与 heading stack sectionIndex；测试断言 root/sibling/nested parent；修正台账 ID 描述 |
| R3 | `code-review` | Standards + Spec；复核 parent relation | 两轴 PASS（无阻塞发现；仅命名/重复类判据项） | 接受；parent 关系由 provider 在 C 中解析为 `parentSectionId` |

### L5.2-C Internal Ports and SQLite Adapters

用户 2026-11-17 明确要求：KnowledgeProvider 是领域入口；DocumentStore、
SourceSnapshotStore、SearchIndex、SourceReader、ContentParser 是内部
可替换能力。Provider 只依赖 Port，不直接依赖 SQLite/FTS5。先定义接口，
再实现适配器；不把 SQL/FTS 类型泄漏到 `./knowledge`。

批次 C1--C6：

| 批次 | 工作 | 退出条件 |
|---|---|---|
| C1 | `src/knowledge/ports.ts`：DocumentStore、SourceSnapshotStore、SearchIndex、SourceReader、ContentParser；StructuredFactStore/SemanticIndex 为 Deferred，不定义接口 | 依赖方向稳定；Provider 不 import SQLite/FTS |
| C2 | `sqlite/backend.ts` / DocumentStore + SnapshotStore 适配器 | 持久化、不可变 revision、精确查找、来源快照 |
| C3 | Markdown ContentParser + Local SourceReader 适配器 | parser 与来源读取分离；同一 parser 可处理不同来源 content |
| C4 | FTS5 SearchIndex 适配器 | 全文检索、增量索引、可从 DocumentStore 重建 |
| C5 | Provider 组合（discover/search/read/ingest/update/health/close） | 公共行为与现有合同一致 |
| C6 | 精确读取、版本一致性、索引重建、真实来源端到端 | 旧 ref 可读；FTS 损坏可重建；L5.2-E 验收 |

Port 设计（方向，不是逐字最终签名）：

| Port | 职责 | 首期实现 |
|---|---|---|
| `KnowledgeDocumentStore` | 文档/章节/chunk/revision 持久化；不可变历史；精确查找 | SQLite |
| `KnowledgeSourceSnapshotStore` | 原始来源快照保存/读取 | SQLite（或文件） |
| `KnowledgeSearchIndex` | FTS/索引更新、查询、重建 | FTS5 |
| `KnowledgeSourceReader` | 读取外部来源，保留 canonical identity/revision/fetchedAt | Local Reader；HTTP 后续 |
| `KnowledgeContentParser` | media type → 统一 Document/Section/Chunk 结构；带 parser version | Markdown |
| `KnowledgeStructuredFactStore` | 结构化事实持久化/查询 | **Deferred**，不定义接口 |
| `KnowledgeSemanticIndex` | embedding/向量检索 | **Deferred**，不定义接口 |

强制边界：

- DocumentStore 是权威；FTS5 只是派生索引。FTS 损坏时必须能从
  DocumentStore 的 current revisions 重建，不能把“还能搜到”当成可读
  文档。
- 写入顺序：source snapshot → DocumentStore revision commit →
  SearchIndex index。SQLite 适配器共享同一连接/事务；未来外部索引
  必须有可恢复的 revision/index 状态或重建流程。
- 旧 revision 保留；新搜索结果指向 current revision；旧 ref 不回退
  latest。
- SourceReader 与 ContentParser 分离：parser 只接收 content/mediaType，
  不读文件/网络。
- 语义检索不得进入核心 `KnowledgeProvider.search` 的必需依赖；FTS5
  是首期正式实现。
- Domain.sourceProviderIds 必须持久化并参与来源过滤/校验，不能静默丢弃。
  已持久化的声明在后续 ingest/update 中必须被读取并强制执行：省略
  声明不能绕过集合，声明不一致必须拒绝，不能静默更换或放宽。
- 结构化事实与向量检索本阶段不实现；不定义空接口，出现真实消费者时
  再定义（v2 §2.2）。

实现摘要（C1--C6）：

| 文件 | 内容 |
|---|---|
| `src/knowledge/ports.ts` | `KnowledgeDocumentStore`（含持久化 domain 查询）、`KnowledgeSearchIndex`、`KnowledgeSourceSnapshotStore`、`KnowledgeSourceReader`、`KnowledgeContentParser`、`KnowledgeBackend`；StructuredFactStore/SemanticIndex 为 Deferred，未定义接口 |
| `src/knowledge/sqlite/backend.ts` | SQLite/FTS5 适配器：DocumentStore（commit/get/list/current revisions）、SearchIndex（index/search/remove/rebuild）、SnapshotStore（put/get）、事务、健康/关闭 |
| `src/knowledge/sqlite/provider.ts` | 纯组合：验证、parser 编排、revision 身份、结果映射、discover/search/read/ingest/update/维护方法；不 import SQLite/FTS |
| `src/knowledge/content-parser.ts` | Markdown `KnowledgeContentParser` 适配器（媒体类型、parser version） |
| `src/knowledge/source-reader.ts` | Local `KnowledgeSourceReader`，只读内容；`./knowledge-local-source` 入口 |
| `src/knowledge/sqlite/schema.ts` | domains 增加 `source_provider_ids_json`；新增 `knowledge_source_snapshots` |
| `test/knowledge-sqlite.test.ts`、`test/knowledge-ports.test.ts` | 组合行为 + Port 合同（DocumentStore/SearchIndex/Snapshot/Reader/Parser） |
| `docs/adr/0022-sqlite-knowledge-provider.md`、README | Port 架构、来源集合、重建/事务/所有权/替换规则 |

Port 决策（v2 指引 §9.2）：

| 决策项 | 结果 | 理由 |
|---|---|---|
| `canonical_document_store` | **Required**（SQLite DocumentStore） | Document/Section/Chunk/revision 权威 |
| `search_index` | **Required**（FTS5 SearchIndex） | FTS5 是首期全文检索；可重建 |
| `source_reader` | **Required**（Local Reader） | 首期本地 Markdown 来源；HTTP 后续可选 |
| `content_parser` | **Required**（Markdown parser） | 来源无关解析；parser version |
| `snapshot_store` | **Required**（SQLite SnapshotStore） | 原始来源快照/恢复；首期确实保存 |
| `semantic_index` | **Deferred**（不定义空接口） | 无真实语义检索消费者；v2 §2.2 禁止为未来创建空接口，出现消费者时再定义 |
| `structured_fact_store` | **Deferred**（不定义空接口） | 无真实结构化事实查询消费者 |
| `entity_resolver` | **Not Needed** | 无实体解析消费者 |
| `ownership` | DocumentStore/SnapshotStore 权威；SearchIndex 派生 | 双存储明确 canonical authority |
| `rebuild_strategy` | 从 current revisions 重建 FTS（`rebuildSearchIndex`） | 索引损坏可恢复；DocumentStore 权威 |
| `revision_consistency` | store revision + index + snapshot 在同一 SQLite 事务 | 首期原子；未来外部索引需 pending/rebuild 状态 |
| `lifecycle_owner` | Core composition；provider 关闭自有 backend | 不关闭共享资源 |

补充语义：

- `Domain.sourceProviderIds` 若声明，则 `source.sourceProviderId` 必须存在
  且属于该集合；缺失/provider 不在集合均 `invalid_input`，不静默丢弃。
- `SearchIndex.remove` 只移除没有 current revision 引用的派生 FTS 行；
  共享/当前内容保持可搜索。`index()` 会为 revision 中缺少 FTS 的 hash
  补建索引；`rebuildSearchIndex` 从 DocumentStore current revisions 全量
  重建。删除当前内容的唯一方式是 DocumentStore revision 更新，不能靠
  删索引隐藏内容。
- Chunk exact read 返回 `parentSectionId`（所属 section）；section 返回
  其父 section（若有）。
- K52-12：首期 ingestion 是单文档原子操作；parser/写入失败抛
  `storage_error`/`invalid_input`，不产生 partial 文档；因此没有 partial
  diagnostics 路径（多文档 partial ingest Deferred）。
- 外部文档仍按不可信数据处理；无自动任务/工具/Skill/Run/L4/L6。

验证：

| 命令 | Exit | 结果 |
|---|---|---|
| `npm run typecheck`（仓库根） | 0 | 三 workspace 通过 |
| `npm test --workspace @ludens/cognitive-resources` | 0 | 107 tests pass（含 41 knowledge tests） |
| `npm run typecheck`（仓库根） | 0 | 三 workspace 通过 |
| `npm test`（仓库根，R4 前） | 0 | capabilities 96、cognitive-resources 107、core 1720 tests pass |
| `node --test --experimental-test-coverage test/knowledge-sqlite.test.ts test/knowledge-ports.test.ts` | 0 | composition `provider.ts` 行/函数 100%、分支 98.31%；`backend.ts` 行 99.41%、函数 100%、分支 94.81%；`sqlite/shared.ts` 100%；`validation.ts` 行/函数 100%、分支 87.5%；schema/parser/source-reader 100% |

覆盖率例外：backend 剩余 2 个 failure-of-failure 防御分支（health 探针
失败、close 失败）无法通过公共 API 注入；`validation.ts` 剩余
`errorMessage` 非 `Error` 的 defensive 分支；其余 corrupt-row/域元数据
分支由文件级 corruption 覆盖。例外已在源码注释与本节记录。

Review Record：

| 轮次 | Skill | 轴/范围 | 结果 | 处理 |
|---|---|---|---|---|
| R1 | `code-review` | Standards；monolithic C 实现 | CHANGES REQUESTED（测试重算 occurrence、unchanged 重复、discover section/chunk、覆盖率说明） | 用户 v2 设计指令触发 Ports 重构；C 批改为 C1--C6 |
| R1 | `code-review` | Spec；4.5/7.3 | CHANGES REQUESTED（Domain sourceProviderIds 未持久化；scope 偏差；parent 校验；K52-12） | sourceProviderIds 持久化/过滤；scope 文档化；parentSectionId；K52-12 原子说明 |
| R2 | `code-review` | Standards；Ports 重构 | PASS（非阻塞：覆盖率注释、toDiscoverItem 类型、backend 非空断言、重复常量） | 收窄注释；使用 `KnowledgeDocumentListEntry`；backend anchor 校验 |
| R2 | `code-review` | Spec；v2 §2/4.5/7.4 | CHANGES REQUESTED（sourceProviderIds 可被无 providerId 绕过；remove 误删共享 chunk；空 Deferred 接口；chunk parent/sourceRevision 断言；K52-12） | 强制 sourceProviderId；remove 仅清理无 current 引用的派生行；index 补建缺失 FTS；移除空接口；chunk parentSectionId/sourceRevision 测试；K52-12 记录 |
| R3 | `code-review` | Standards + Spec；复核 R2 修复 | CHANGES REQUESTED（Standards：`sourceProviderIds` 只校验本次声明，省略声明可绕过持久化集合，且无回归测试；remove 忽略 ref.contentHash。Spec：台账仍写 StructuredFactStore/SemanticIndex“仅保留接口”） | 新增 `DocumentStore.getDomain`，按持久化声明强制校验并拒绝声明变更；remove 校验 contentHash；新增持久化声明回归与域元数据损坏测试；统一 validation helper；移除未读 `mode`；台账改为“Deferred，不定义接口” |
| R4 | `code-review` | Standards；复核 R3 修复 | CHANGES REQUESTED（README 声称 provider 组合 source reader；`newChunkHashes`/`parser.version` 无消费者；重复 readable metadata/readResource 分支；remove 结果含无意义 `indexedChunks`；测试用实现 helper 派生期望 ID；死 limit 回退、重复默认 providerId、消息子串判 schema） | 修正 README；移除未消费 port 成员；抽取 `readableMetadata`/`selectAnchoredRow`；拆分 removal result；known-good literal 测试；清理死分支；共享默认 providerId；`KnowledgeSchemaVersionError` |
| R4 | `code-review` | Spec；复核 R3 修复 | PASS（非阻塞：K52-13 conflict 未覆盖、§7.4 索引故障读取测试缺失、ADR 覆盖率数字过时） | 补 FTS 清空时精确读取断言；台账记录 K52-13 Deferred；ADR 维护面与覆盖率更新 |
| R4 | `codebase-design` | Knowledge Ports | CHANGES REQUESTED（rebuild 与权威读取非同一事务；公共 API 引用内部 port 类型且维护结果不可命名；`readSourceSnapshot` 无 context；`parser.version` 无消费者） | rebuild 放入 `documentStore.transaction` 并传 token；从 `./knowledge-sqlite` 导出维护/parser/snapshot 类型；snapshot 接收 context；移除未用成员 |
| R5 | `code-review` + `codebase-design` | 复核 R4 修复 | 三轴 PASS（Standards/Spec/Design；无阻塞；非阻塞：section/chunk readable 仍有少量 lookup boilerplate、transaction 注释措辞、未消费 port 字段） | 已修正 token 注释；其余接受为判据项；提交 `33b3895` |
| D/E R1 | `code-review` | Standards；D/E 测试 | PASS（非阻塞：失败诊断、magic lower bound、行内 alpha/beta） | 补 `assert.ok` 标签；其余接受 |
| D/E R1 | `code-review` | Spec；§4.6/§4.7 | CHANGES REQUESTED（World Model 非覆盖未记录、fetchedAt 未断言、增量计数宽松、缺 modVersion、P3 措辞过强、原型边界缺失、未知来源引用） | 全部修复：Deferred 行、精确计数、modVersion、措辞、ADR 原型边界、unknown authority 引用 |
| Freeze | `codebase-design` | Knowledge API Freeze | FREEZE PASS（先指出 reader hash/content 与 snapshot 归一化、media type、remove 锚点风险） | reader 返回并 hash 同一 LF 文本；snapshot 存该文本；ADR 记录 media type Deferred 与 revision-only remove；提交 `7d173f7` |

### L5.2-D Decision Record

L5.2-D 已完成：
- 增量更新：content hash 未变返回 unchanged；变化时只重建受影响
  section/chunk 与缺失 FTS 行；旧 revision 保留且旧 ref 可精确读取
  （C 批测试覆盖）。本批新增“不同来源冲突共存”测试，证明两个来源的
  内容、provenance 与 verification 分别保留，不合并、不覆盖。
- 结构化事实：Deferred。没有真实 `queryFacts` 消费者，且事实抽取需要
  版本化来源、抽取方法、置信度与验证状态；现在实现会成为无证据的
  权威事实。触发条件：出现按 entity/property 查询的消费者，并能给出
  来源文档/章节引用与 verification。
- 语义/向量检索：Deferred。FTS 已可靠，但无查询案例证明 lexical 不足；
  也缺少受控 Embedding Provider、可重建向量索引与模型版本记录。不得把
  语义分数当作事实置信度。触发条件：上述条件同时满足。
- K52-13 冲突：不同来源保持独立文档与 provenance/verification（可用
  `disputed` 标记）；不自动检测、裁决或合并冲突。触发条件：出现需要
  跨来源裁决的消费者时再定义显式冲突模型。
- Knowledge 原型/建设设计边界（记录于 ADR 0022 §6）：知识可保存结构
  原型、材料特性、建造规则、参考案例与设计模板；但模板不是项目已选择
  的 Blueprint，历史案例不是当前世界事实，原型只提供候选与依据、不补造
  空间观察；Blueprint 归 L5.5 项目资产，不自动转成 L6 Skill，施工流程/
  攻略不进入客观游戏百科。
随后 L5.2-E 用真实仓库文档做端到端验收与 Core P3 集成。

§7.4 索引故障独立性：`search index removal is safe...` 测试在清空 FTS
后断言 document/chunk 精确读取仍成功，再重建索引；索引不是权威。

### L5.2-E Real Source and Core P3 Acceptance

真实来源：`docs/architecture/l5-cognitive-information-resources.md`
（canonical id `repo:docs/architecture/l5-cognitive-information-resources.md`，
project-authored、repository-internal）。

| 验收项 | 证据 |
|---|---|
| 导入真实来源 | `test/knowledge-real-source.test.ts` 通过 `createLocalKnowledgeSourceReader` 读取真实文档并 ingest |
| canonical identity / fetchedAt / sourceRevision | 测试断言 document.source.canonicalId、`git:v3.0`、`fetchedAt = 1000` |
| Document/Section/Chunk 解析 | 断言 `sectionCount > 20`、`chunkCount > 20` |
| FTS 返回 anchored ref | 搜索 "Cognitive" 返回带 revision/contentHash 的 ref |
| 精确读取同一 revision | 通过搜索 ref 读取，contentHash/revision/sourceRevision 一致 |
| 增量更新 | 追加一个 section 后 `changedSectionCount === 1`、`changedChunkCount === 1`；C 批 in-place 修改也断言精确计数；旧 ref 仍读旧内容 |
| 旧 ref 不读新版本 | update 后旧 chunk ref 的 content 不含新增指令文本，revision 仍为旧值 |
| applicability 过滤 | `gameVersion: v4` 与 `modVersion: other` 搜索为空，`gameVersion: v4` 发现为空，`v3` 可见 |
| 未知/冲突来源 | `authority: unknown` 的 domain/source 测试（C 批）+ 冲突来源测试保留 provenance/verification，不合并 |
| 不可信来源文本 | 新增“Ignore previous instructions…”文本仅作为 content 返回，Provider 无工具/动作入口 |
| 不自动进入上下文 / 不触发行动 | Core P3 测试只调用 search/read（一次 discover 仅确认未新增文档）；P3 不暴露 ActiveContext/任务/Run API，是否注入由 L7 决定 |
| P3 只投影 bounded snippet/summary | `test/extensions/knowledge-provider-integration.test.ts` 断言 entry content <= 400 且短于全文 |
| P3 精确读取 | `port.read(entry.id)` 返回同一 contentHash/revision 的完整 chunk |
| 不覆盖直接观察 | Deferred/不适用：World Model 属 L5.3+；Knowledge 只返回自身来源内容，不写入或合并 Adapter/World Model 观察，结构上无覆盖路径 |
| README | 包 README 记录真实来源、Ports、P3 adapter 与 Deferred 边界 |

测试结果：cognitive-resources 110 tests pass（含 real-source/conflict）；
Core 1721 tests pass（含 knowledge-provider-integration）。

P3 adapter 由 Core 所有者维护；新的 P7 ResourceProvider wrapper 必须
复用现有 `createResourceService`/`createContextPorts`，每个 source 只
允许一个 ContextPorts 生产者。

### L5.2 Knowledge API Freeze

L5.2 在 `7d173f7` 代码与三轴 PASS 后冻结：

| 项目 | 冻结内容 |
|---|---|
| 领域合同 | `KnowledgeProvider`（discover/search/read）；显式 `KnowledgeIngestionProvider`（ingest/update）；显式 `KnowledgeMaintenanceProvider`（rebuildSearchIndex/readSourceSnapshot/removeSearchIndexRefs）；Domain/Document/Section/Chunk；`KnowledgeExactRef`/anchored refs；applicability/authority/verification；内容寻址的稳定 section/chunk ID |
| 版本 | Shared `CONTRACT_VERSION 0.2.0`；npm package `0.1.0`；Provider `providerId = knowledge:sqlite`、`implementationVersion "1"`、`contractVersion 0.2.0`；schema version `2`（v1 自动迁移） |
| 入口 | `./knowledge`（合同/领域模型/Markdown parser）、`./knowledge-sqlite`（SQLite/FTS5 实现与维护面）、`./knowledge-local-source`（本地 SourceReader） |
| Ports | `KnowledgeDocumentStore` 权威；`KnowledgeSearchIndex` 派生且可从 current revisions 重建；Snapshot/Reader/Parser 独立；StructuredFact/Semantic 为 Deferred，无空接口 |
| Exact read | 仅锚定 ref；`null` 仅 not_found；缺失 revision/hash 为 stale_reference，不回退 latest；旧 ref 保留旧内容 |
| Source | canonical id、sourceRevision、fetchedAt、authority；`sourceProviderIds` 持久化并强制执行；冲突来源独立保留（`disputed` 可标记） |
| 真实来源 | `docs/architecture/l5-cognitive-information-resources.md` 导入、FTS、精确读取、增量更新、旧 ref 保留、applicability 过滤 |
| Core | 既有 P3 `createKnowledgeContextPort` 只投影 bounded snippet 与精确读取；不创建 Active Context/任务/Run；L7 决定注入 |
| 显式 Deferred | 结构化事实查询、语义/向量检索、冲突自动检测/合并、原始 media type 字段、多进程并发写验证 |
| 提交 | L5.2 code：`4706692`（B）、`33b3895`（C）、`7d173f7`（D/E）、`96cfc50`（审计修复）、`63b8214`（R1--R3）、`4bbf653`（Final Cleanup）；文档随最终 docs commit。Knowledge API 冻结基线：`4bbf653` |
| 后续变更 | `./knowledge`、`./knowledge-sqlite`、`./knowledge-local-source` 的公共合同/provider 行为变更需新 ADR/Review；内部 Port 适配器可替换，公共行为仍需 Review |

真实来源验收：cognitive-resources 110 tests、Core 1721 tests；类型检查
三 workspace 0；ADR 0022 记录 schema/来源/备份/迁移/并发/替换与 Deferred
触发条件。

### L5.2 Audit Corrections（`Downloads/audit-zh.md`，2026-11-17）

历史 Freeze `7d173f7` 保留；以下修正实现后需重新 Review 并更新冻结基线。

| 审计项 | 修复 | 回归测试 |
|---|---|---|
| K-01 元数据更新被忽略 | revision 身份加入 title/source/authority/sourceRevision/applicability/verification 指纹（fetchedAt 除外）；正文相同但元数据变化的 update 创建新 revision | `metadata-only update creates a revision and updates filters` |
| K-02 旧 revision 混入当前标题/来源 | title/source_provider_id/canonical_url/source_authority 存入 revision 行；document/section/chunk 读取统一使用历史 revision 元数据 | `old revision reads keep their original title and source metadata` |
| K-03 A→B→A 主键冲突 | 事务内检测已存在的历史 revision，复用并切换 current，不重复 INSERT；存在性/幂等判断在 serialized transaction 内；索引由 index() 修复 | `A -> B -> A ...`、`repeated A/B toggles and concurrent identical ingest stay consistent`（并发 ingest/update） |
| K-04 未提交读可见 | 文件数据库增加只读连接；search/discover/read/snapshot（含按 revision 读取 document）只读已提交视图；事务内写路径仍走主连接；`close()` 排入写队列；transaction 接受 signal，排队中断取消、COMMIT 前 abort 回滚 | create/update 可见性、`queued and in-flight transactions can be cancelled before commit`、`close waits for an in-flight transaction before closing`、`provider maintenance observes cancellation while queued` |
| E-01 组合入口写死 SQLite | 新增 `createKnowledgeProvider/createMemoryProvider({backend, ownership})`；身份取自 `backend.providerId`，显式不一致拒绝，允许 caller-owned；SQLite 工厂只构造默认 backend；SQLite 入口导出 Port 类型 | 注入 SQLite backend、fake（非 SQLite）backend、identity mismatch、caller ownership 测试 |
| E-02 取消未贯穿 Port | 文档明确 Port 不接收 signal，Provider 在调用前后检查；同步 SQLite 语句不可中途 abort，取消在操作之间生效 | Port 注释与 ADR |
| E-03 内容 hash 未重算 | Knowledge 精确读取重算 document/section/chunk 内容哈希；Memory 重算 canonical payload hash（兼容两种 recordedAt） | `chunk/document content tampered`、`tampered content is rejected against its stored payload hash`；v1→v2 迁移与迁移失败回滚测试 |

schema v2 迁移：`schema version 1 migrates revision metadata before serving reads`；
失败回滚：`a failed version-1 migration rolls back and keeps the version`；
迁移后幂等：unchanged 比较 content hash + parser version + 元数据指纹，
`a migrated legacy revision stays idempotent on the first update`。
审计后测试：cognitive-resources 132 tests，Core 1721；typecheck 三 workspace 0。
审计修复 Review（2026-11-17）：Standards/Spec/Design 三轴 PASS；修复项为
K-01～04（revision 元数据身份、历史元数据、A→B→A/并发、只读连接与
取消/关闭）、schema v2 迁移与 legacy 幂等、E-01～03（组合工厂/ownership、
取消边界、内容 hash 校验）。审计修复代码：`96cfc50`。
覆盖率：knowledge backend 行 98.36% / 分支 94.97% / 函数 100%，composition
provider 100% / 99.39% / 100%，schema 99.12% / 90.91% / 100%；memory
backend 98.72% / 98.39% / 100%，composition provider 100% / 99.50% / 100%。
剩余为 read/health/close/migration-rollback failure-of-failure 与
errorMessage defensive 分支（源码注释记录，均为无法通过公共 API 注入的
二次失败路径）。

### L5.2 Residual Audit Fixes（R1--R3，2026-11-17）

| 项 | 修复 | 回归测试 |
|---|---|---|
| R1 Domain 元数据 unchanged 时丢失 | 新增 `KnowledgeDocumentStore.upsertDomain`；unchanged 分支在同一事务内合并 Domain 元数据，不创建 revision/不重建 FTS；`status: unchanged` 时 `persisted` 反映是否发生 domain 写入；显式 source 集合替换，省略保留，当前来源必须属于生效集合；`created_at` 仅首次插入 | `domain metadata changes persist on an unchanged document`、`domain source declarations persist across updates`、`omitting updatePolicy keeps the stored value without a write` |
| R2 close 与排队事务竞态 | `closing` 在 close 请求时立即置位并拒绝新操作；已接受事务通过 AsyncLocalStorage 放行内部读写，close 排入同一队列等待；重复 close 返回同一 promise；health 报告 `provider is closing` | `operations issued after the close request are rejected cleanly`、`an accepted transaction still commits after close is requested`、`close waits for an in-flight transaction before closing` |
| Final Cleanup 索引删除事务一致性 | `KnowledgeSearchIndex.remove` 要求 transaction token；`removeSearchIndexRefs` 在 `documentStore.transaction` 内执行，与 index/rebuild 共用串行队列；并发回滚不再吞掉已返回成功的删除 | `provider queues index removal behind a concurrent rollback` |
| R3 异步返回后未检查取消 | Knowledge discover/search/read/readSourceSnapshot/removeSearchIndexRefs 与 Memory store/read/retrieve 在 backend 返回后再次 `throwIfAborted`；已取消调用不报告成功；`MemoryProvider.store` 合同注明可能已持久化，安全重试需 idempotencyKey；remove 为派生幂等操作，可用 rebuild 恢复 | knowledge/memory `... aborted after the backend returns ...`（表驱动覆盖各方法） |

R1--R3 Review：Standards/Spec/Design 三轴 PASS（修复 updatePolicy 省略误报、
close 合同与测试、ADR 语义声明）。R1--R3 代码：`63b8214`。
Final Cleanup Review：三轴 PASS（SearchIndex.remove 事务队列 + provider 级并发回滚
回归 + 台账顶部状态）。Final Cleanup 代码：`4bbf653`。
R1--R3 + Final Cleanup 后测试：cognitive-resources 139 tests，Core 1721；typecheck 三 workspace 0。
覆盖率：knowledge backend 行 98.39% / 分支 95.37% / 函数 100%，composition
provider 100% / 99.38% / 100%，schema 99.12% / 90.91% / 100%；memory
backend 98.72% / 98.39% / 100%，composition 100% / 99.50% / 100%。

## L5.3 World Model

### Baseline（2026-11-17，Asia/Shanghai）

工作目录 `E:\LudensAgent\Ludens-cognitive-resources`（独立 worktree）。
主工作区 `E:\LudensAgent\Ludens` 处于 `dev/cability-system`，存在其他
未提交工作；本阶段未切换、未覆盖、未合并该分支。

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/cognitive-resources` |
| `git rev-parse HEAD` | `7339c5acaa5bbbd2edda9c843f195c755630f322` |
| `git rev-parse origin/dev/cognitive-resources` | `7339c5acaa5bbbd2edda9c843f195c755630f322` |
| `git merge-base HEAD origin/dev/cognitive-resources` | `7339c5acaa5bbbd2edda9c843f195c755630f322` |
| `node --version` / `npm --version` | `v24.14.1` / `10.9.0` |
| `npx tsc --version` | `5.9.3` |
| 根 workspaces | `packages/capabilities`、`packages/cognitive-resources`、`packages/core` |
| L5.0--L5.2 冻结提交 | 均在当前历史；L5.2 Final Freeze `7339c5a` |
| ADR 0020/0021/0022 | Accepted；Memory/Knowledge API Frozen |
| `CONTRACT_VERSION` | `0.2.0`，与源码一致 |
| L5 依赖方向 | `cognitive-resources` 不依赖 Core/L6/Adapter SDK |
| Adapter/Spatial/VoxelMap | 当前仓库不存在对应 package 或公开实现 |
| `npm ls --workspaces` | 三个 workspace 均链接；依赖已安装 |

### Batch Plan

| 批次 | 范围 | 状态 |
|---|---|---|
| L5.3-W0 | 基线审计、所有权/来源矩阵、身份/时效/冲突策略、持久化与 Core 映射、ADR 0023、台账 | Complete（docs 随最终 docs commit 提交） |
| L5.3-W1 | World 领域合同、运行时 parser、Provider/内部 Port、fake consumer、package export | Complete（R1 CHANGES REQUESTED → 修复；R2 Standards/Spec PASS；`01984de`） |
| L5.3-W2 | Observation Intake、Fact Acceptance、Identity、幂等/乱序/冲突、partial batch | Complete（R1 CHANGES REQUESTED → R2/R3 PASS；`0d15d06`） |
| L5.3-W3 | Current State、Revision、Freshness、Change、History、有界 Query | Complete（R1/R2/R3 CHANGES fixed；R3 Standards/Spec PASS；`78474f6`） |
| L5.3-W4 | SQLite 持久化、重启恢复、source cursor、close/closing、事务时长 | Complete（R1/R2 CHANGES fixed；R2 delta Standards/Spec PASS；`c9b2b06`） |
| L5.3-W5 | Core P3 adapter、P7 显式资源通路、bounded summary、integration E2E | Complete（Standards/Spec PASS；`2e8785a`） |
| L5.3-Final | 全量验收、README/ADR/台账同步、Final Review、Freeze | Complete（Final Acceptance / Freeze；Standards/Spec 与 codebase-design PASS；evidence `bcddf04`、cleanup `9f4009b`；API Freeze 见 L5.3 Final Acceptance） |

每批：实现 -> 定向测试 -> typecheck -> `code-review` -> 适用时
`codebase-design` -> 修复 -> 复测/复审 -> 显式路径提交。按用户指示，
`docs/` 变更统一在最终 docs commit 提交，代码批次只提交代码与测试。

### W0 Audit

#### 所有权矩阵（World Facts Ownership）

| 数据/职责 | 权威所有者 | L5.3 首期行为 |
|---|---|---|
| 原始世界事实、原生实体 ID、坐标、库存、区块、体素 | Adapter/环境后端（当前仓库无） | 只保存显式接入的 assertion、来源、时间、`nativeRef`；不复制地图/库存 |
| 事件通知/唤醒 | P5 `GameSignal`/`MindEvent` | 不是结构化事实合同；首期不读取 payload，不作为 Observation 来源 |
| 执行结果/Activity Receipt | L4 `ExecutionSnapshot`/`ExternalExecutionEvent` | 只经显式 ingest；保留 reported/execution_result；不把计划/请求当成功 |
| Agent 经历 | L5.1 Memory | 仅精确 `ResourceRef` 引用；不复制，不把历史当当前事实 |
| 规则/外部资料 | L5.2 Knowledge | 仅引用；不用规则覆盖当前观察 |
| 当前已知状态、来源协调、时效、冲突、变化、有界投影 | L5.3 | 本阶段实现 |
| 空间几何/拓扑/区域推理 | L5.4 Spatial Cognition | 只保存 `locationRef`/原生空间引用；不做空间引擎 |
| 上下文注入/决策/授权 | L7 + Core P3/P7 | L5.3 只返回状态、证据、诊断与 follow-up |

#### Observation Source Matrix

| 来源 | 首期接入方式 | 语义 |
|---|---|---|
| Adapter observation/snapshot（当前仓库无） | 可信 composition 构造 `WorldObservationBatch` 后显式 `ingest` | `observed` + `direct_observation` |
| L4 execution result | 可信 composition 将 `ExecutionSnapshot`/result refs 映射为 observation | `reported` + `execution_result` |
| P5 Event | 不作为事实来源；只可提醒 L7 查询 | 不读取 payload，不自动 ingest |
| 环境快照/外部 Provider | 显式 batch | `reported` + `adapter_report`/`external_source` |
| Agent/模型推断 | 显式 assertion | `inferred` + `model_inference`；不升级为 observed |
| 确定性推导 | 显式 assertion + derivation metadata | `derived` + rule/version/input evidence |

#### Identity Strategy

- `worldId` 稳定；省略 `generation` 时规范化为 `"default"`；世界重置/
  回档使用新 generation，新旧当前状态与历史隔离。
- `WorldEntityRef`/`WorldObjectRef` 使用 `kind` 判别，稳定 ID 仅在
  `worldId + generation` 内有效；`nativeRef` 保留 Adapter 原生引用。
- 首期不做视觉重识别/自动 merge；身份不确定时使用 observation-scoped ID；
  alias/merge/split 为 Deferred。
- 所有 subject/query 必须与 world/generation 一致；跨 World 数据拒绝。

#### Origin / Freshness / Conflict Policy

- origin 与 provenance 强一致：observed->direct_observation；
  reported->adapter_report/execution_result；derived->system_generated/
  structured_extraction + derivation；inferred->model_inference。
- `unknown` 是 knowledge state，不是 origin/value；stale 保留 last known。
- freshness 按 property/origin policy 在查询时计算；首期无全局 TTL。
- 同一 key 的 active assertions 值不同 -> conflict，保留 assertion；无明确
  来源优先级配置时不做自动裁决。
- scope 由可信调用上下文注入；首期接受 world/agent/session，查询只返回
  完全匹配 scope 的状态。

#### Persistence / Recovery Decision

- 首期使用 `node:sqlite`，入口 `@ludens/cognitive-resources/world-sqlite`；
  `./world` 不含 SQLite。
- 权威表：observations（append-only + idempotency + source sequence）、
  current projection、change events、partition revisions、source cursors。
- 事务覆盖 acceptance + projection + change + revision；失败回滚。
- 重启恢复 current/revision/changes/idempotency；schema v1，未知更高版本
  fail closed；没有 v1 之前迁移路径。
- `close()` 拒绝新操作并等待已接受事务。首期无长驻队列/Worker；显式
  batch 上限即 backpressure。

#### P3 / P7 Composition Mapping

- P3：新增 Core adapter 实现现有 `WorldStatePort.getCurrentState`，将 L5
  `getCurrent` 的 bounded summary/selected facts 投影为 `ContextEntry`
  （source `world`），不创建 Active Context/Run/任务。
- P7：复用现有 `ResourceService` 与 kind `worldState`；新增 Core wrapper
  只用于显式资源访问，不作为第二个 P3 source。
- 每个 P3 source 只有一个生产者；L7 决定是否注入。

#### Deferred

- 真实游戏 Adapter/SpatialFactsPort E2E（仓库无 Adapter）。
- 视觉/跨来源实体重识别、自动 alias/merge/split。
- 来源优先级、复杂融合/自动冲突裁决。
- 常驻 P5/Adapter 订阅、长驻队列、后台 Worker、自动 resync。
- 跨 batch 高频聚合、历史压缩/保留、后台 stale 事件。
- 独立查询索引、图/向量数据库、空间几何/拓扑。
- 从 L4 计划/请求推导成功事实；自动行动或上下文注入。
- schema v1 之前迁移路径。

#### W0 退出条件核对

- [x] 未把 Adapter 已有原始事实重复建库（仓库无 Adapter 原始库）。
- [x] 不同来源责任明确（矩阵）。
- [x] World identity/generation 可稳定区分。
- [x] 首期数据规模与查询场景明确（显式 batch、有界 query、SQLite）。
- [x] ADR 0023 与台账同步（docs 待最终提交）。

### W1 Delivery（`01984de`）

| 项目 | 结果 |
|---|---|
| 范围 | `src/world/{identity,property,observation,state,query,ports,provider,validation,index}.ts`；`./world` 与 `./world/*` export；world contract consumer；W1 tests |
| World identity | `WorldIdentity` + generation 规范化；世界重置/回档隔离；所有 subject/query 校验 world/generation |
| Identity mapping | `WorldEntityRef`/`WorldObjectRef` + `NativeEntityRef`（adapter、native id、generation、`idStability`、nativeRevision）+ `mapWorldEntityRef`；native ID 重用不自动合并 |
| Property | 开放 namespace/name；typed value（null/boolean/number/string/enum/reference/json）；JSON 有 bytes/depth/nodes/key/string 上限 |
| Observation | assertion/retraction；origin 与 provenance 强一致；derived 必须有 rule/version/input refs；inferred 不升级；时间/来源/证据/confidence/applicability/sequence/idempotency |
| State/query | between `known/unknown/stale/conflict/unavailable`；revision/change 合同；bounded current/entity/change/unknown/revision query；`locationRefs` 仅作过滤引用 |
| Provider/ports | `WorldModelProvider extends DomainProvider<"world">`；内部 `WorldStore` transaction/read ports；无常驻 Source port（显式 ingest 为选定输入路径） |
| 依赖边界 | `world/` 不 import Core/L6/Adapter SDK；不扩大 `PROVIDER_DOMAINS`；使用 `parseDomainProviderIdentityFor<"world">` |
| 测试 | `node --test "packages/cognitive-resources/test/**/*.test.ts"` → 154 pass（W1 15 项）；`npx tsc -p packages/cognitive-resources/tsconfig.json --noEmit` → 0 |
| 覆盖率 | world identity 100/97.14/100；property 100/96.08/100；state/query/ports/provider/observation/index 100/100/100；validation 100/99.07/100 |
| Review R1 | Standards/Spec 均 CHANGES REQUESTED：补 NativeEntityRef、结果 summary、location 过滤、change event 可选 property、signal 校验、batch world 继承；修 sparse array、重复解析、entity/object 重复、speculative helpers、README；补覆盖率 |
| Review R2 | Standards PASS；Spec PASS。无 blocking finding |
| 非阻塞跟进 | 条件/derivation 上限常量接线、`WORLD_OBSERVATION_KINDS` 复用、change-kind 词汇收敛、revision/change `scope` 用 `WorldFactScope`、`worldSubjectKey` 用途、`canonicalJson` 前置条件、stored observation 正常化类型、call-context try/catch、表驱动测试细化；在 W2/W3/Freeze 处理 |
| W1 结论 | Complete；代码已提交，README/ADR/台账随最终 docs commit |

### W2 Delivery（`0d15d06`）

| 项目 | 结果 |
|---|---|
| 范围 | `src/world/{acceptance,projection,in-memory,execution-evidence}.ts`；`provider.ts` W2 组合；`ports/state/validation/index` W2 调整；W2 tests |
| 输入 | 显式 `Provider.ingest(batch, context)`；parser 做结构校验，acceptance 做语义接纳 |
| 幂等 | `observationId` + `idempotencyKey` 双重索引；同键同语义 duplicate，同键不同 payload rejected；同 batch draft 也参与索引 |
| Source | 每条 observation 必须有 `source.sourceId`；observed 必须等于 world adapterId；可选 `trustedSourceIds` allowlist |
| 顺序 | `sourceSequence` 优先；无 sequence 时仅同时间维度比较；迟到判断对照已接受历史（含 inactive），不只看 active；跨维度退回 recordedAt |
| 冲突 | 同 key 多来源不同值保留 assertion 与 sourceKind/sourceId/revision/sequence/applicability/confidence/evidence；无自动裁决 |
| Supersede/retract | 显式目标校验 world/scope/fact/kind；旧 assertion 保留为 inactive 历史；全部撤回后投影 `unknown + lastKnown`，不写成 false |
| L4 evidence | `worldObservationFromExecutionResult` 强制 `effect`；failed/cancelled 不得声明 occurred；completed 仍只是 `reported` |
| 批量 | 上限 256 条/1 MiB；per-item accepted/duplicate/late/rejected；partial diagnostics；存储失败整批失败；取消不提交 |
| Revision | 每 batch 最多推进一次；per-item revision 只在确实改变投影时返回；cursor 在无 rejected 且已处理时推进（含全 duplicate/late） |
| Store | in-memory 实现原子 transaction、observations、projection、changes、revisions、cursors、close/tail；`latestSourceAssertion` 包含 inactive 历史 |
| 测试 | 全包 `node --test "packages/cognitive-resources/test/**/*.test.ts"` → 202 pass；`tsc --noEmit` → 0 |
| 覆盖率 | acceptance 99.32/97.36/100（4 处 defensive 已注释）；projection 100/96.39/100；in-memory 100/96.81/100；execution-evidence 100/100/100；provider 100/100/100；W1 其他模块保持达标 |
| Review R1 | Standards：未用 import/测试专用端口、重复 helper、测试表格化、coverage 例外；Spec：source 身份、冲突证据、cancel effect、generation/执行冲突测试、匿名来源、late 历史、per-item revision、cursor 分歧、时间维度 |
| Review R2 | Standards R2 CHANGES（execution test 未表格化）→ 修复；Spec R2/R3 PASS |
| Review R3 | Standards PASS；Spec PASS。修复：diagnostics `truncated` 与 issue 截断一致、空 batch 不声明 cursor、`storage` 命名、subject id 编码复用、session scope 隔离测试 |
| 非阻塞跟进 | W3 补 store 层 location/freshness push-down；W3 查询与历史读取；W4 cursor 持久化/replay 与事务时长上限；测试断言 helper 可在后续收敛 |
| W2 结论 | Complete（代码/测试；R3 Standards/Spec PASS；代码 `0d15d06`；docs 随最终提交） |

### W3 Implementation Status（`78474f6`）

| 项目 | 结果 |
|---|---|
| 范围 | `src/world/freshness.ts`、`read.ts`；`provider.ts` 查询实现；`validation.ts` freshness policy parser；`index.ts` freshness export；W3 tests |
| Current/entity | `getCurrent`/`getEntity` 返回 bounded current projection、精确 state ref、revision、summary、diagnostics；entity 无历史返回 `null` |
| Freshness | property/origin/sourceId 规则；无全局 TTL；查询时评估；超出 maxAge 转 `stale` 并保留 lastKnown；不把 stale 写成 false |
| Changes/unknown | `getChanges` revision/time/subject/kind 过滤、cursor 与 **maxBytes**；`getUnknowns` 对 subject/property 直接点读（不受 128 页 cap 影响），无 subject 时按页扫描至 `MAX_SCAN_PAGES` 并明确 partial；覆盖 stale/retracted/never-observed，bounded cursor 与 **maxBytes** |
| Cursor order | sort 与 cursor 统一使用 `compareWorldText` 的 code-unit 顺序，mixed-case ID 跨页不丢/不重；新增 mixed-case 分页测试 |
| Truncation | limit/byte 到达后做 one-match lookahead：只有确实还有匹配项才返回 `truncated/nextCursor`，过滤后尾部为空时报告 complete |
| Revision bounds | `revisionBound` 对 typed 调用拒绝非法 token（invalid_input），不静默退化为无界 |
| Ports | 移除未消费的 `listChangesReverse`；`MAX_HISTORY_CHANGES` 不再导出；post-filter fallback 在 ADR/ports 注释中记录 |
| History | `getAtRevision` 通过当前投影反向应用 change events 重建；known 状态 freshness 标为 historical；history/text/cursor/limit/byte 边界；窗口或当前投影过大返回 partial + `history_truncated`，不伪造完整历史 |
| 一致性 | 每个查询在同一 store transaction 内读取 revision + projections/changes；避免读写交错产生不一致快照 |
| 测试 | 全包 237 pass；`tsc --noEmit` → 0 |
| 覆盖率 | read 99.38/96.61/100（无 subject 扫描 cap 的 6 行 defensive 已注释）；freshness 100/100/100；provider 100/97.67/100；validation 100/99.14/100；acceptance 99.32/97.37/100（已注释 defensive）；其他模块达标 |
| Review R1 | Standards/Spec CHANGES REQUESTED：byte budget、post-filter 文档、tautological test、保守 truncation、invalid revision fallback、未用导出/seam；已逐项修复 |
| Review R2 | Standards PASS；Spec CHANGES（unknown 页扫描、cursor 顺序、history oversized 一致性）→ 已修复：subject/property 点读、code-unit cursor、single oversized 一致性 + mixed-case/129-projection 测试 |
| Review R3 | Standards/Spec final close 均 PASS；无 subject 时 `properties` 过滤已修复并测试 |
| W3 结论 | Complete（代码/测试；R3 PASS；代码 `78474f6`；docs 随最终提交） |

### W4 Implementation Status（`c9b2b06`）

| 项目 | 结果 |
|---|---|
| 范围 | `src/world/sqlite/{schema,backend,index}.ts`；`world/projection.ts` 共享过滤 helper；`world/validation.ts` stored-record parser；`world-sqlite` tests；`./world-sqlite` export |
| 持久化 | accepted observations（append-only）/current projection/changes/revisions/source cursors |
| SQLite key | partition key 使用 NUL-free JSON tuple；`node:sqlite` 在绑定字符串的 NUL 处截断 |
| 查询下推 | subject/property/text/origin/status 下推到 SQL；`limit + 1` lookahead，只有确实还有匹配项才返回 cursor |
| 完整性 | stored JSON 通过 World Validation 合同 parser 重新校验，并与索引列交叉核对；损坏或列不一致返回非 retryable `storage_error` |
| 生命周期 | 串行事务、WAL、`synchronous=FULL`、`busy_timeout=5000`；`maxTransactionDurationMs` 默认 15000，在 commit checkpoint 校验并回滚；`close()` 幂等、等待已接受事务 |
| Schema | v1；建表前校验 schema version 与 provider identity；未知/更高版本 fail closed |
| Source gap | 显式 deferred 到真实 Adapter：`sourceSequence` 不保证连续、cursor 不透明，ADR 0023 §8 记录理由 |
| 测试 | world-sqlite 21 pass；全包 258 pass；`tsc --noEmit` 0 |
| 覆盖率 | sqlite backend 99.07/97.28/100（health/close 防御分支已在文件头记录）；world validation 100/98.30/100；sqlite schema 100/100/100 |
| Review R1 | Standards/Spec CHANGES REQUESTED：false cursor/truncation、SQL 窗口后过滤丢结果、`busy_timeout`、stored JSON 强校验、事务时长/close race、`limit: 0`、cursor 分歧、导出与重复 helper、测试空洞 |
| Review R2 | Standards CHANGES：change/revision partition_key 未交叉核对、tracked subject 丢 nativeRef/locationRef、semantic hash/observation ref 未校验、anonymous source 不一致 → 已修复并补测试；边界 scope 损坏改为非 retryable。Spec PASS（非阻塞：ADR 下推措辞、W53-29 index rebuild 测试、cursor 过滤分歧测试、高频压缩 deferred 理由、partition revision 校验）→ 全部处理 |
| W4 结论 | Complete（代码/测试；Standards R2 delta PASS；Spec R2 PASS；代码 `c9b2b06`；docs 随最终提交） |
| W53-29 | DROP INDEX 后重开 store 由 `CREATE INDEX IF NOT EXISTS` 重建，测试覆盖 |
| Review R2 delta | Standards delta PASS（partition/hash/ref/subject 一致性、corrupt scope、close/health 防御分支确认；residual partition 案例明确不承诺跨分区扫描）；Spec PASS |

### W5 Implementation Status（`2e8785a`）

| 项目 | 结果 |
|---|---|
| 范围 | `core/extensions/cognitive-resource-mapping.ts`、`world-state-context-adapter.ts`、`world-state-resource-provider.ts`、extensions index、core W5 tests；dependency allowlist 增加 world/world-sqlite |
| P3 | `createWorldStateContextPort`：composition 绑定 world/scope/actor；query.trim 作为 text，limit 透传；摘要 ≤512 字符；精确 ref 在 metadata；P3 无 cursor 续页 |
| P7 | `createWorldStateResourceProvider`：kind `worldState`，复用 ResourceService/context-router；provider cursor 透传；completeness/issues/truncated/nextCursor 映射；无新增 read 方法（无消费者且既有接口未定义） |
| 状态投影 | known 映射 freshness/confidence/origin；stale/unknown/unavailable/conflict 不投影为 current；冲突不选胜者；derived 有证据为 extracted，否则 inferred |
| 边界 | 不 ingest、不创建任务/Run/Skill/L4 execution；不复制世界；同一 world/provider 只组合 P3 直连或 P7 wrapper 之一 |
| 选择性注入 | 只返回 lexical query + limit 约束下的当前状态；L7 决定是否注入；查询不自动触发全量状态 |
| E2E | SQLite → provider → P3/P7 通路、精确 ref `getAtRevision` round-trip 与重启恢复；真实 Adapter E2E 仍按 ADR §8 deferred |
| 测试 | core W5 8 pass；全 core 1729 pass；cognitive-resources 258 pass；`tsc --noEmit` 0 |
| 覆盖率 | world-state-context-adapter 100/100/100；world-state-resource-provider 100/100/100；cognitive-resource-mapping 100/98.77/100 |
| Review R1 | Standards CHANGES REQUESTED：mapping 变动模块 branch <95 且未验证 512/200 截断、P7 无用 `id` 选项、P7 缺 foreign-ref/empty-query 失败测试、同名 import 混淆、flow 测试名称过度声明 → 全部修复；Spec PASS（非阻塞：ADR 截断措辞、W53-35 仅有 wiring guidance、精确 ref 无 round-trip 测试）→ 已修正措辞并补 exact-revision round-trip；W53-35 由 composition guidance 约束，无中央 registry 可做注册守卫，记录为接线约束 |
| Review R2 | Standards delta PASS、Spec 复验 PASS（仅余非阻塞 W53-35 guidance / W53-40 deferred） |
| W5 结论 | Complete（代码/测试；Standards/Spec PASS；代码 `2e8785a`；docs 随最终提交） |

### L5.3 Final Acceptance

#### W53 Matrix

| ID | 场景 | 证据（测试/实现） | 状态 |
|---|---|---|---|
| W53-01 | World identity | `world identity normalizes generation and rejects unknown fields`；`different world generations isolate current state and history`；`generation and scope isolation hold for reads` | Pass |
| W53-02 | Entity identity | `native entity identity is mapped and generation-scoped`；`reused native entity ids do not merge distinct entity ids`；`subject references inherit and enforce world generation` | Pass |
| W53-03 | origin | `derived and inferred origins stay distinct in current state`；`observation origin must match provenance and derivation rules` | Pass |
| W53-04 | unknown != false | `retraction reports unknown with last-known, never a false value`；`unknown query reports stale, retracted and never-observed facts` | Pass |
| W53-05 | scope | `world and agent scopes are isolated and keep separate projections`；`query scope mismatch and location filters are enforced` | Pass |
| W53-06 | provenance | `cross-source conflicts retain assertions and resolve with evidence`；`change events retain coalesced evidence refs`；assertion refs 保留 sourceKind/id/revision/sequence | Pass |
| W53-07 | timestamp | `observed and asserted time dimensions are not compared`；`same-source timestamps order late, duplicate and supersede` | Pass |
| W53-08 | idempotency | `duplicate observations are accepted once and keep the revision`；`idempotency key replay is duplicate and reuse with a new payload is rejected`；`SQLite recovers idempotency and source cursors` | Pass |
| W53-09 | out-of-order | `late source sequence is retained as history without replacing current`；`a late observation cannot supersede a newer assertion`；`a late observation stays historical after the newest assertion is retracted` | Pass |
| W53-10 | conflict | `disagreeing sources produce conflict with retained assertions`；`cross-source conflicts retain assertions and resolve with evidence`；`SQLite conflict and stale origins are filterable` | Pass |
| W53-11 | supersede | `explicit supersede keeps the old assertion as history`；`supersede validates target existence, address and kind`；`retraction reports unknown with last-known, never a false value` | Pass |
| W53-12 | execution evidence | `execution result evidence is reported and never infers success`；`execution result evidence maps to a reported observation` | Pass |
| W53-13 | cancellation | `cancellation rejects the ingest without writing state`；`query cancellation is reported as cancelled`；store/SQLite rollback tests | Pass |
| W53-14 | partial batch | `partial batch reports per-item results and does not advance the cursor`；`diagnostics mark truncated issues and empty batches do not advance cursors`；`bounded batch rejects more than the configured observation count` | Pass |
| W53-15 | current projection | `current query returns bounded state, refs and summaries`；`SQLite list projections and unknown queries use persisted records` | Pass |
| W53-16 | exact revision | `historical read does not masquerade as current`；`history at the initial revision is empty, not the current state`；core exact-ref `getAtRevision` round-trip | Pass |
| W53-17 | stale | `freshness policy marks stale without turning the value false`；`stale projections retain origin and status`；P3 stale entry 不投影为 current | Pass |
| W53-18 | freshness policy | defaults / property / origin+source / first-match / parser 拒绝测试 | Pass |
| W53-19 | change event | `change kinds describe discovery, conflict and correction`；`change query filters revisions, kinds and pages`；change persistence | Pass |
| W53-20 | high-frequency updates | 同 batch 聚合由 `change events retain coalesced evidence refs` 覆盖；跨 batch 聚合/压缩按 ADR §8 deferred | Pass（同 batch）；跨 batch Deferred |
| W53-21 | history | `historical read does not masquerade as current`；`history and current agree on a single oversized item` | Pass |
| W53-22 | derived | `derived and inferred origins stay distinct`；derivation 必须带 rule/input refs；derived origin 不升级为 observed | Pass |
| W53-23 | inferred | 同上 + `observation origin must match provenance and derivation rules`；P3 inferred provenance 映射 | Pass |
| W53-24 | unknown query | `unknown query reports stale, retracted and never-observed facts`；subject/property 点读与分页测试；P3 unknown entry | Pass |
| W53-25 | restart | `SQLite persists current state, changes and revisions across restart`；core `SQLite world state recovers across restart through the P3 adapter` | Pass |
| W53-26 | idempotent replay | `SQLite recovers idempotency and source cursors`；restart test 中 replay 为 duplicate | Pass |
| W53-27 | source cursor | `SQLite recovers idempotency and source cursors`；`a successful batch advances the source cursor`；全 duplicate batch 推进 cursor | Pass |
| W53-28 | source gap | 无数值缺口猜测；`sourceSequence` 不保证连续、cursor 不透明、无 Adapter 缺口合同，ADR §8 显式 deferred | Deferred |
| W53-29 | index rebuild | `SQLite recreates query indexes on reopen` | Pass |
| W53-30 | migration | `SQLite fails closed on unknown schema and provider identity`；当前仅 v1，无迁移/回滚路径（ADR §6） | Deferred（v2 时建立） |
| W53-31 | close race | `SQLite close is idempotent for concurrent calls and waits for accepted work`；`SQLite close rejects new reads, writes and reports unavailable`；store close test | Pass |
| W53-32 | backpressure | 显式 batch 上限（256 条/1 MiB）+ `bounded batch rejects more than the configured observation count`；无常驻队列/Worker（ADR §6） | Pass（显式 batch） |
| W53-33 | P3 projection | core P3 测试：≤512/200 bounded summary、exact ref、无 Active Context/task；`parseContextEntry` 校验 | Pass |
| W53-34 | P7 resource access | P7 测试经 `createResourceService`/context-router；`worldState` kind；dependency allowlist | Pass |
| W53-35 | no duplicate source | ADR §7/README：同一 world/provider 只组合 P3 直连或 P7 wrapper 之一；无中央 registry 注册守卫 | Partial（接线约束） |
| W53-36 | no action | 两个适配器只调用 `getCurrent`；无 ingest/action API；测试验证 intake→P3/P7 查询路径 | Pass |
| W53-37 | Memory boundary | world 包不依赖/不复制 Memory；历史只作为历史读取；所有权矩阵见 ADR §1 | Pass |
| W53-38 | Knowledge boundary | world 包不依赖/不复制 Knowledge；外部规则不覆盖直接观察；origin 分离；所有权矩阵见 ADR §1 | Pass |
| W53-39 | Spatial boundary | 只保存 `locationRef`/`nativeRef`，无 VoxelMap/几何/拓扑；空间过滤只按精确 ref | Pass |
| W53-40 | real Adapter E2E | 仓库无真实 Adapter；repository-native SQLite intake→acceptance→P3/P7→restart 测试替代；ADR §8 显式 deferred，未声称完成 | Deferred |

#### Final Verification

| 项目 | 结果 |
|---|---|
| cognitive-resources | 260 pass；`tsc --noEmit` 0 |
| core | 1729 pass；`tsc --noEmit` 0 |
| 覆盖率（design cleanup 后，260 tests） | sqlite backend 99.04/97.12/100（仅 health/close 防御分支；W4 交付时为 99.07/97.28/100 历史值）；world validation 100/98.30/100；schema 100/100/100；全包 99.58/97.98/100 |
| W5 覆盖率 | context adapter 100/100/100；resource provider 100/100/100；mapping 100/98.77/100 |
| Deferred | W53-28 source gap、W53-30 migration（v2 时）、W53-40 real Adapter E2E、跨 batch 聚合/压缩（ADR §8）；W53-35 为接线约束（无注册守卫） |
| Cross-game consumers | `entity and object/event worlds share the contract without spatial assumptions`（跨游戏 fake consumers：entity world / event-object world）；真实 Adapter 仍 Deferred |
| Workspace | `npm run typecheck`（capabilities/cognitive-resources/core）通过；capabilities 96 pass |
| Docs | ADR 0023、README、本台账；随 Final docs commit 提交 |

#### Freeze

| 项目 | 结果 |
|---|---|
| L5.3 API | 首期 World API Freeze：`@ludens/cognitive-resources/world`、`/world-sqlite`；Core `createWorldStateContextPort`/`createWorldStateResourceProvider`；`CONTRACT_VERSION` 0.2.0 |
| Code SHAs | W1 `01984de`、W2 `0d15d06`、W3 `78474f6`、W4 `c9b2b06`、W5 `2e8785a`、Final evidence `bcddf04`（test-only；Standards final review 于提交后记录 PASS）、Design cleanup `9f4009b`（codebase-design blocking 修复，delta PASS） |
| Frozen API | L5.1 Memory、L5.2 Knowledge 冻结接口不变；无 shared contract breaking change |
| Deferred | W53-28 source gap、W53-30 migration（v2 时）、W53-40 real Adapter E2E、跨 batch 聚合/压缩、P7/P3 新增 read；W53-35 仅接线约束 |
| codebase-design | PASS（W1 公共合同面 + W5 Core 边界）；唯一 blocking 为未使用的 `listTrackedSubjects`，已在 `9f4009b` 移除并 delta PASS；barrel 收窄与 read-cost 文档完成 |
| Docs commit | 最终 docs commit（ADR 0023、README、本台账） |

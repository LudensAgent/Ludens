# @ludensagent/capabilities

Ludens 的能力域包，负责 Skill 定义、精确身份、不可变内容、候选修订、
发布、生命周期、证据引用和持久化恢复。首期以同仓源码方式消费，不发布
构建产物。

## 当前状态（L6.5）

- `./contracts` 提供最小公共合同：`SkillKind`、`SkillRef`、
  `GameVersion`、`GameVersionRequirement`、`GameVersionMatch` 与
  纯函数 `matchGameVersion`。
- `./registry` 提供内聚的 `SkillRegistry` facade、领域类型、稳定错误与
  canonical content hash；另提供只读 `getCatalogRevision` 一致性 seam。
- `./discovery` 提供内聚的 `SkillDiscovery` facade：授权范围内
  search/list、精确 read、稳定排序、有界分页、兼容性三态与游标。
- `./ir/*` / `./validation/*` 是内部 seam：版本化 Skill IR parser、
  合同解析与静态 Validator。
- `./resolution` 是可信组合入口：locked-closure 发布门禁、依赖闭包、
  调用级 Resolver 与不可变 FixedExecutionDescription。
- `./storage/*` 是内部持久化 seam：内存 Store 与单文件 Store；Store
  不是公共业务管理器。
- L6.1 已实现并通过 A--F 批次验证；L6.2 已实现 Discovery、版本过滤与
  Core P7 Provider；L6.3 已实现 IR/Validator/闭包/Resolver 与固定
  描述；L6.4 已实现 L4 执行与 P6 反馈桥；L6.5 新增 `./evolution`
  派生、冲突分析、证据映射、比较、生命周期事实与 Registry 证据读取。
  最终完成状态与覆盖率例外以唯一台账为准。
- 本包不包含 L4 执行/P6 桥/Adapter（L6.4 在独立包与 Core 接线）、
  自动试用与学习或真实游戏集成（L6.6）。`./evolution` 不创建后台
  模型循环、自动仲裁器或第二套 Registry。

## 公共合同

- `SkillRef`：`namespace`、`skillId`、`version`、`contentHash` 四字段
  精确引用；`version` 不得为 `latest`；hash 为
  `sha256:<64 位小写 hex>`。
- `GameVersion` / `GameVersionRequirement`：`exact` 或 `one_of`；
  同 scheme 严格字符串比较，不做 trim、大小写折叠或版本补零。
- `matchGameVersion`：纯函数；`unknown` 不等于 incompatible。
- content hash（canonicalization v1）：白名单语义投影、按 Unicode code
  point 排序 key、保留数组顺序、字符串原样 UTF-8、拒绝 `undefined`、
  非有限数字、`-0`、非 plain object、稀疏数组与 symbol/非索引属性；
  SHA-256 前缀 `sha256:`。
- 定义按 `kind` 区分：`base` 使用基础执行合同且不得带 lineage；
  `derived` 使用内嵌 artifact 并必须声明至少一个精确 lineage 来源。

## Registry

```ts
import { createSkillRegistry } from "@ludensagent/capabilities/registry";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";

const registry = createSkillRegistry({
  store: createFileRegistryStore({ filePath: "./data/registry.json" }),
});

await registry.open();
// ... use the registry with a trusted RegistryContext ...
await registry.close();
```

读写操作：

- `getExact(ref, context)`：精确读取定义、base registration、releases、
  lifecycle、默认指针与聚合 revision。
- `getCandidate(namespace, skillId, revision, context)`：读取候选修订、
  lineage 与按 contentHash 关联的 validation/trial 引用。
- `listAuthorized(scope, context)`：按 namespace 和候选可见性列出，
  不做语义搜索或排序。
- `registerBase(input, context)`：仅可信 provider（
  `registry.base.register` + `providerId`）。
- `createCandidate` / `reviseCandidate`：Agent/授权主体仅能创建或修订
  `derived`；原始创建后必须用 `reviseCandidate`，旧修订不可改写。
- `recordValidation` / `recordTrial` / `recordUsage`：分别要求
  `registry.evidence.*` 权限，绑定精确 contentHash。
- `publish(input, context)`：发布精确 base 或候选 head；需要
  `registry.publish`。
- `deprecate` / `disable` / `revokeRegistration`：需要
  `registry.lifecycle`；只追加 lifecycle，不物理删除。
- `getMutation(mutationId, context)`：按 actor + mutationId 读取幂等
  receipt。
- `getCatalogRevision(context)`：要求 `registry.read`，返回已提交状态的
  单调 revision；每次成功 mutation 前进。调用方用它比较多次读取前后是否
  发生了目录变化；它不是事务句柄，也不授予权限。
- `open()` / `close()`：close 先排空在途 mutation，再释放 Store。

可信 `RegistryContext` 提供 `actorId`、`source`、`permissions`、可选
`providerId` 与可读 namespace 范围。payload 不能自报 actor、provider
或权限。未发布候选只对 `registry.candidate.read` 或创建者可见；已登记
base 与已发布 release 对普通读者可见。

## Discovery

```ts
import { createSkillDiscovery } from "@ludensagent/capabilities/discovery";

const discovery = createSkillDiscovery({
  registry,
  context: {
    registryContext: {
      actorId: "agent-1",
      source: "composition",
      permissions: ["registry.read"],
    },
    // 可信 Adapter/组合注入；查询参数不能提供或覆盖。
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
    namespaceScope: ["fixture.game"],
  },
});

const page = await discovery.list({
  compatibility: "compatible_or_unknown",
  limit: 20,
});
const exact = await discovery.read(page.items[0].ref);
```

- `search({ query })`：对 skillId、namespace、description 做确定性匹配，
  先按精确身份/namespace/完整 token 分级，再按四字段稳定排序。
- `list(input)`：授权范围内的目录页；不做推荐排名。
- `read(ref)`：四字段精确读取；不接受 `latest`，缺少精确锚点不回退默认
  release。返回 definition 摘要、compatibility、release/candidate 状态、
  lineage/evidence、owner/provenance 与稳定 document identity。
- 可见性：active release 与 registered base 默认可见；未发布 derived
  候选仅在 `includeCandidates` 且 Registry 授权时可见；superseded
  候选不冒充当前 head；deprecated/disabled/revoked 默认排除，
  `includeInactive` 可诊断查看。
- 兼容性：`compatible_only`、`compatible_or_unknown`（默认）、`all`。
  `unknown` 不会当作 compatible；`incompatible` 不会进入默认结果；
  compatible 不代表实现已安装或可执行。
- 分页：`nextCursor` 绑定 schema、过滤条件、访问范围、可信游戏版本、
  目录 fingerprint 与 offset；目录/版本变化返回 `stale_cursor`。partial
  页不发放 cursor。
- `decodeSkillDocumentId` / `encodeSkillDocumentId`：公开的
  provider-local document identity codec，供可信 P7 Adapter 将 P7 回传的
  document id 映射回精确 `SkillRef`。
- Discovery 只提供候选与事实，不选择目标、方法或资源投入，不自动调用、
  发布或修订 Skill。

## Core P7 Provider

Core 侧 `@ludensagent/core/extensions/capability-provider` 的
`createSkillCapabilityProvider` 将 Discovery 适配为现有
`CapabilityProvider`：

- `kind: "skill"`；`base`/`derived` 只出现在详情内容/metadata。
- `ownerId` 与 `providerId` 均为 P7 Provider 身份（ADR 0019）；真实
  Registry owner（`BaseRegistration.providerId` /
  `CandidateRevision.createdBy`）在 metadata 中表达。
- `usage.type: "tool"` 的 `executionToolName` 只来自可信注入；缺失时跳过
  descriptor 并返回 partial，不发明工具名。
- incompatible → `unavailable`；compatible/unknown → `unknown`，直到
  L6.4 提供可信 binding/安装证明。列出或读取 Skill 不授予执行权限。
- P7 的 fan-out、cursor、timeout、cancel 与 response budget 仍由现有
  `ResourceService` 管理。

## IR 与静态验证

- `./ir/*` 严格解析 schema 1：sequence/call/if/foreach/repeat、typed
  value/condition 与 root outputs；拒绝未知 format/schema/节点/字段、
  `latest`、重复 callId、危险 key 与超限。解析不执行 IR。
- `./validation/*` 的 `createSkillValidator({ reader, contractResolver,
  limits })` 校验 kind/execution 表示、合同映射、typed data flow、
  分支/循环作用域；合同由注入的 `ContractResolver` 解析，schema 不复制
  进 Skill 定义。
- 失败返回有界诊断（code/path/relatedRefs）；读取/合同/比较不可用与
  明确规则违反分开表达。

## 依赖闭包与 Resolver

- `createSkillLockedClosureValidator({ registry, context,
  contractResolver })` 供 Registry publish 注入：校验给定精确依赖、展开
  完整传递闭包、检测循环与同逻辑版本不同 contentHash 冲突；返回
  valid/invalid/unavailable，unknown（如 base registration 不可用）映射
  unavailable，不压成 invalid。
- `createSkillResolver({ registry, context, contractResolver, limits? })`
  的 `resolve(ref, inputs, env)` 是唯一深操作：校验 root inputs、可信
  `TrustedResolveEnvironment`（actualGameVersion、environmentRevision、
  namespace scope、binding view、grant、budget）、逐节点
  namespace/version/binding 与静态预算；失败返回
  invalid/unknown/unavailable/denied/not_found/stale（`stale` 保留给 L4
  接纳检查，L6.3 不产生），不产生部分描述。
- 成功返回不可变 `FixedExecutionDescription`：exact closure/order/
  edges、IR、base contract/implementation identity、已验证 inputs、env
  快照、grant、budget request/grant、validator identity 与稳定
  fingerprint；不含 executionId、程序计数、取消或实际预算消耗。
- Resolver 不执行 IR、不调用 L4/P6/Adapter、不修改 Registry；
  `latest`/default pointer 不进入解析路径。derived release 的
  deprecate/disable 只影响指针与 discovery，exact content 仍可解析；
  base registration disable/revoke、grant 或 Registry read 权限撤销会
  阻断新的 resolve。

## 发布门禁

- 目标必须是存在的精确 base registration（状态 `registered`）或当前
  候选 head。
- 至少一条 `passed` validation 绑定同一 contentHash。
- 派生发布还要求至少一条 `outcome: "observed"` 的 trial。
- 依赖非空时必须注入 `lockedClosureValidator`；seam 缺失、抛错、
  `unavailable` 或畸形结果返回 `dependency_validation_unavailable`，
  `invalid` 返回 `dependency_validation_failed`。空依赖集合视为闭包
  平凡有效，不调用 seam。
- L6.1 的发布策略是可信 `registry.publish` 权限；`policyRef` 仅记录
  授权依据引用，不解析外部策略。
- 同一精确 ref 只允许一个 release；默认指针与 release、lifecycle、
  mutation receipt、revision 在同一快照原子提交。

## Evolution（L6.5）

`./evolution` 是 L7 主导的 Skill 演进 seam。它只提供事实、候选和门禁前
检查，不选择目标、策略、优先级，不自动试用、合并、发布或淘汰。

- `buildSkillBehaviorProfile` / `readSkillBehaviorProfiles`：从精确
  definition、IR、input/output contract、dependencyRefs、lineage 和
  Registry evidence 生成有界 `SkillBehaviorProfile`。verify 由 IR root
  outputs + exact output contract 表达。调用方可提供 applicability /
  trigger / constraints 等 declared hints；这些 hint **不属于内容身份**，
  相关 finding 标为 `inferred`，永不升级为 `observed`。
- `analyzeSkillConflicts`：对 Agent 显式选定的精确 SkillRefs 做静态比较
  与交互证据分析。静态重叠、declared hint 重叠、observed 交互分别标为
  `static` / `inferred` / `observed`；拉锯要求同一目标、环境与至少两轮
  A/B 交替。observed 要求 observation 与 analysis scope 的 gameVersion /
  environmentRevision / scenarioRef 一致，且 execution identity 与 sequence
  一致；缺少这些事实时只能报告 unknown/partial。`reportId` 由 subjects、
  scope、findings、signals、规范化 observation contexts 和 evidenceRefs
  共同计算；report.contexts 保留每个 observation 的 goal/scenario、环境、
  execution ids 与 sequence。不同 goal/scenario/环境/版本的 observation
  必须分开分析，混合时 fail closed；若某维度部分 observation 缺失且没有
  显式顶层 scope 可继承，也 fail closed。sequence 中的每个 ref 必须属于
  该 observation.subjects。report 本身是临时 DTO，不建立第二套冲突数据库。`suggestions` 只
  列出可考虑的 resolution 类别。L7 `skill__manage` 只接受静态/声明信息，
  不接受 Agent 直接提交的 interactions；observed interaction 必须由可信
  composition 从真实 L4 报告派生。工具输出超过 8 KB 时，`content` 是合法
  JSON envelope `{truncated:true, preview}`；`metadata.truncated` 为准，
  preview 不是完整结果。`inspect`/`conflict`/`compare` 不自动加载候选
  evidence 或完整 history，调用方需提供精确 ref 与已验证 evidence ids。
- `createDerivedCandidate` / `reviseDerivedCandidate` / `createMergeCandidate`：
  在 Registry 写入前拒绝 base 伪造、错误 lineage 基数、无效 IR 和
  dependency/lineage 混淆。merge 必须 `combined-from`；只有 IR 实际 call
  targets 才能进入 dependencyRefs。提供的 `conflictReportId` 会作为候选
  `create_candidate` / `revise_candidate` lifecycle record 的
  `evidenceRefs` 持久化，可从精确候选 ref 恢复派生依据。该引用是
  caller-supplied evidence reference：lifecycle 记录证明调用方提交过此
  id，不证明对应 conflict report 真实存在；可信报告存储/来源验证属于
  L6.6。report 本身仍是临时 DTO，不建立第二套冲突数据库。
- `recordCandidateValidation` / `mapTrialEvidence`：验证结果只有在
  valid/invalid 且绑定同一 contentHash 时登记；unknown/unavailable 只返回
  诊断。Trial 的 verify 合同来自 exact definition：output contract schema
  加 IR 中字面 root outputs；没有 identity-bound 字面期望时只能是
  `inconclusive`。`completed`/accepted、类型正确但值不符、调用被拒绝都
  不会成为 `observed`。
- `compareSkills`：按 identity/scope/contracts/procedure/dependencies/
  lineage/verify/validation/trial 输出差异；只有游戏版本 scheme、环境
  revision 与 trial 证据存在性一致时才 `comparable`。trial goal、输入
  难度、预算和样本时间窗没有持久表示，比较不声称这些条件等价；usage
  比较因缺少按 ref 的读取索引而始终声明 unavailable。没有综合评分、
  自动排名或最佳候选选择。
- `assessPublishFacts` / `assessSourceRetirement`：只报告 Registry 门禁与
  来源退役条件；不执行 publish、deprecate、disable 或 revoke。
  `suppliedGatesSatisfied` 仅表示评估输入中的门禁满足，Registry 仍是最终
  权威。来源退役把仍存在的依赖、独立用途和 replacement lineage 缺失
  来源视为 blocker。
- Registry 新增只读 `getEvidenceRecord(recordId, context)`：要求
  `registry.read` 与 namespace 可读范围；未知 id 返回 null；草稿证据在
  缺少 `registry.candidate.read` 时返回 null，但候选创建者或证据记录者
  仍可读取；不可读 namespace 抛 `not_found`。`ReleaseLifecycleInput` 增加可选 `evidenceRefs`，写入既有
  `LifecycleRecord.evidenceRefs`，不改变存储 schema。

已知限制：L6.1 的 `TrialRecord` 没有独立 `executionId` 字段；Core
recorder 通过精确 material/execution 校验后，把可读取的 L4 result ref
与 report evidenceRefs 写入 `TrialRecord.evidenceRefs`，不修改既有
Registry schema。trial 的 `observed` 需要 exact definition 中至少一个
字面 root output；没有字面期望的 Skill 只能得到 `inconclusive`，这是
L6.5 的保守限制，L6.6 可增加真实语义 verifier。`observed` 基于
exact IR 字面输出与 output contract，不把 L4 `observedEffects` 当作目标
完成证明；effect 证据仍通过 report evidenceRefs 保留。Core recorder 需要
`registry.read` 来读取 exact definition 的 output contract 与 IR 字面
输出；对未发布候选还需 `registry.candidate.read`。可信 composition 必须
按此授予 evidence context。conflict 分析中的
observed interaction 只应来自可信 composition 派生的 L4 报告；
`skill__manage` 不接受 Agent 直接提交的 interactions。behavior contract 是分析期投影，applicability/trigger 等声明
文本不会进入 contentHash；若未来需要将它们作为持久身份或静态验证输入，
必须按 AGENTS §6.1 单独批准 schema/content-schema 变更。usage 比较数据
没有按 ref 的索引，比较结果声明 `usage_comparison_unavailable`，不伪造
用量事实。

## 持久化

- 单文件版本化快照：envelope 含 `schemaVersion`、`stateHash`、`state`；
  提交先校验完整状态与按聚合的 `expectedAggregates`，再写临时文件、
  `sync`、原子 rename。
- 启动校验 schema、stateHash、定义 hash、记录引用、lifecycle 顺序、
  receipt 指向与默认指针；损坏或未知 schema fail closed，不当作空
  Registry。
- 进程级单写入者：`<file>.lock` 存在即 `storage_busy`；stale lock
  不自动回收（避免 TOCTOU），需人工确认无写入者后移除。不支持多进程
  并发写入。
- 目录元数据 flush 在 Node/Windows 无可靠实现，未执行；文件内容在
  rename 前已 flush。
- 提交 rename 失败返回 `commitState: "unknown"` 并关闭 store；调用方
  必须重新 open 并用原 `mutationId` 对账。
- 父目录缺失时自动创建；损坏文件不会被当作空 Registry 覆盖。

## 已知限制

- Resolver 只做 decide 级调用绑定，不执行 IR、不持有运行态；环境/
  binding/授权是否仍有效的接纳期复核（stale）属于 L4。
- IR schema 1 不提供通用 local store、循环结果收集、跨分支合流值或
  数组索引引用；`foreach.itemAs` 只是 L4 诊断标签，循环内 call 结果
  仅在该 body 内可用。该限制待后续 IR schema/ADR amendment。
- 无 L7 管理工具、无 P6/L4 执行桥；Discovery/P7 投影不授予执行权限。
- **目录一致性不是原子快照**：Discovery 在 hydration 前后比较
  `getCatalogRevision`，变化时返回 partial + `catalog_changed` 且不发
  cursor；revision 是全局值，无关 namespace 的 mutation 也可能使一个
  受限页保守地变为 partial。精确 `read` 不在多次读取之间做 revision
  检查，release/candidate 状态可能来自相邻读取；每次调用仍重新执行
  Registry 权限与精确身份检查。
- 每次 search/list 会为授权摘要做有界 hydration（默认最多 1000 条、
  并发 8）；不是只读取当前页。超限返回 `catalog_limit_exceeded`。
- cursor 的 normalized filters 含调用方过滤与可信 `namespaceScope` 交集
  后的 namespace 名称；不含 actorId、权限列表、凭证或私有候选内容。
  cursor 超出 `maxCursorChars` 时本页 `truncated` 且不发放 cursor。
- 默认 `compatible_or_unknown` 会过滤 incompatible，`completeness:
  "complete"` 表示本页所有授权摘要已成功读取，不表示目录已穷尽；需要
  诊断时用 `all`。`partial` 页或 cursor 被限长/目录变化时不发放
  cursor。
- `SkillDiscoveryItem.description` / document description 是完整事实，
  不在 Discovery 内截断；prompt-facing 的 descriptor description 与
  summary 由 Core P7 Provider 按配置上限截断。
- 定义没有 tags 字段，Discovery/P7 不伪造 tags；P7 tags 过滤只对真实
  tags 生效。
- `disable` 在没有 release 时可停用 base registration；物理 delete
  不提供。
- 派生产物以内嵌字符串进入定义；不读取外部 artifact 路径。
- `lockedClosureValidator` 接收 root、精确依赖和游戏版本要求；L6.3 的
  `createSkillLockedClosureValidator` 会校验 artifact、合同、typed data
  flow 与闭包，但发布门禁仍不执行 IR，也不生成调用绑定。
- 无分布式锁、多主复制或跨存储事务。
- 旧 C 期候选记录含已移除的 `status` 字段时按未知字段 fail closed；
  当前没有已发布持久数据。

## 验证（根 workspace 安装后）

```bash
# 在仓库根执行：
npm run typecheck
npm test

# 在 packages/capabilities 目录执行：
node --test --experimental-test-coverage "test/**/*.test.ts"
```

L6.5 状态：Implementation Complete — Pending L6.6 Integration Acceptance。

L6.5 的定向证据：capabilities 251 tests、Core 1783 tests、execution
123 tests 全 pass；根 typecheck exit 0；capabilities 仍不导入 Core、
L4、P6 或游戏 SDK。evolution 模块行覆盖均为 100%；分支覆盖：
comparison 98.25%、conflict 98.55%、derivation 96.61%、evidence
97.85%、lifecycle 100%、limits/subjects/ir-facts/types 100%、profile
99.12%，全部 ≥95%；evolution 模块函数覆盖均为 100%。Core `skill-management` 行/函数 100%，分支
evidence 93.22%、tools 92.73%；剩余分支为不可达的防御路径、可选字段
spread 与 L4 schema 保证的输入（例外申请，待负责人批准）。整体
capabilities 行 99.77%、分支 98.76%、函数 98.94%。L6.1 已批准的
`file-store` 锁/暂存防御分支与 `registry.ts` 存储/生命周期防御分支
例外仍存在。

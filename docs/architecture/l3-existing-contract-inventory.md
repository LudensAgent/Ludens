# L3-A — Existing Contract Inventory

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-A 交付物；Review 后修订 |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | 任务开始 HEAD `41debeb`；本文件只做静态核对 |
| 证据等级 | E0/E1（源码符号、类型、测试调用点）；未运行真实 Adapter |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |

> **方法**：只列当前代码真实存在的符号；行号是核对时快照，符号名是
> 稳定锚点。测试与示例不计为生产调用点。
> **标记**：
> - `Existing`：代码已存在，可直接消费；
> - `Reuse`：合同归属其他层，L3 只消费，不新增；
> - `Decision`：需要 L3 冻结的选择；
> - `Gap`：现有合同无法表达；
> - `Deferred`：需要真实 Adapter 或后续阶段验证。

---

## 1. 结论摘要

1. L4 的执行接缝、身份精确匹配、授权、预算、取消/unknown/reconciliation
   语义已经存在，且是游戏无关的；L3 不需要第二套执行 Port。
2. L6 已拥有 Skill 身份、内容哈希、版本、依赖、发布与 `registerBase`
   入口；L3 只提供声明资产与可信注册上下文，不拥有第二 Registry。
3. L5.2 Knowledge ingestion、L5.3 World acceptance、P5 事件绑定、
   P7 ResourceProvider、P6 ExecutionPort 均已存在；L3 需要定义映射，
   而不是重建。
4. 代码中**不存在** Game Integration Package、包 manifest/loader、
   包签名/完整性校验、生产 composition root、真实 `SkillAdapterPort`
   实现。Core 的 `GameAdapterManifest` 是运行时 Adapter 展示/校验信息，
   不是 L3 包 manifest。
5. 最大设计缺口不是“缺少执行器”，而是：
   - 包资产到 L5.2/L6 的标准导入合同；
   - `BaseImplementationIdentity` 的可信构建路径；
   - 环境/世界/事件身份的单一映射；
   - 共享 Adapter 与多 Session 的生命周期与所有权；
   - 可执行包代码的信任模型。
6. 以下既有事实必须在 L3 设计中保留，不得悄悄改变：
   - `admitExecution` 无 `grantAuthority` 时 fail closed；
   - `unknown` 不自动重放；
   - `worldObservationFromExecutionResult` 固定 `origin: "reported"`；
   - `createSessionEventBinding` 的 epoch/reconnect 算法；
   - `ResourceBinding.worldKey` 与 `WorldIdentity.worldId` 没有隐式映射。

---

## 2. L4 — Execution / Adapter 合同

模块：`packages/execution`（`@ludens/execution`）。

### 2.1 公共类型

| 符号 | 位置 | 现状 | 用途与边界 |
|---|---|---|---|
| `SkillAdapterPort` | `packages/execution/src/contracts.ts:161` | Existing / Reuse | L4 唯一 Adapter 接缝：`binding`、`getEnvironment`、`getBaseImplementation`、可选 `validate`/`getOperationStatus`/`reserveEffect`/`settleEffect` |
| `BaseSkillImplementation` | `contracts.ts:146` | Existing / Reuse | 单个有界实现：`identity`、可选 `declareEffects`、`invoke` |
| `BaseImplementationIdentity` | `contracts.ts:46` | Existing / Decision | 五字段精确身份：`registrationId`、`providerRegistrationRevision`、`bindingKey`、`implementationId`、`implementationVersion` |
| `AdapterEnvironmentSnapshot` | `contracts.ts:38` | Existing / Decision | `adapterId`、可选 `gameId`、`gameVersion`、`environmentRevision`、可选 `capabilities` |
| `ExecutionBindingRef` | `contracts.ts:26` | Existing / Reuse | `portId` + `scopeId`，L4 binding，不是环境身份 |
| `AdapterOperationRequest` | `contracts.ts:59` | Existing / Reuse | `operationId`、`implementation`、`inputs`、`reservedEffects`、`signal` |
| `AdapterOperationResult` | `contracts.ts:86` | Existing / Reuse | `operationId`、status、summary、observedAt、evidence、consumedEffects、effectsKnown、output/error |
| `AdapterOperationLookup` | `contracts.ts:104` | Existing / Reuse | `known` / `unknown`；unknown 不推断为失败 |
| `AdapterValidationRequest/Result` | `contracts.ts:110`、`:117` | Existing / Reuse | 领域验证，不是目标完成判定 |
| `AdapterEffectDeclaration` | `contracts.ts:54` | Existing / Reuse | effectKey + amount |
| `AdapterEffectReserveRequest/Reply` | `contracts.ts:123`、`:130` | Existing / Reuse | `reserved` / `rejected` / `unsupported` |
| `AdapterEffectSettleRequest` | `contracts.ts:135` | Existing / Reuse | 结算实际消耗 |
| `SkillGrantAuthority` / `SkillGrantCheck` / `SkillGrantDecision` | `contracts.ts:222`、`:200`、`:208` | Existing / Reuse | 可信授权来源；模型/Manifest 不能构造 |
| `ExecutionMaterial` | `contracts.ts:367` | Existing / Reuse | L4 持久材料：固定描述、环境、binding、program、budget、report |
| `ExecutionReport` | `contracts.ts:268` | Existing / Reuse | 执行报告；`expectedEffects` 与 `observedEffects` 分离 |
| `SkillExecutionRuntime` | `contracts.ts:499` | Existing / Reuse | start/getStatus/cancel/subscribe/readResult/shutdown |
| `ExecutionMaterialStore` | `contracts.ts:397` | Existing / Reuse | material 持久化接口 |
| `EffectEnforcement` | `contracts.ts:253` | Existing / Reuse | `none` / `estimated` / `strict`，不得把估计包装成严格 |

### 2.2 行为合同（已实现）

| 行为 | 位置 | 事实 |
|---|---|---|
| 精确实现匹配 | `packages/execution/src/adapter.ts:67` | `sameImplementationIdentity` 比较全部五字段，不做版本兼容替换 |
| 环境匹配 | `adapter.ts:81` | `sameEnvironment` 比较 adapterId、gameId、gameVersion、environmentRevision |
| binding 匹配 | `adapter.ts:49` | `bindingFailure` 统一 admission 与 start 的错误码与顺序 |
| 准入流程 | `packages/execution/src/admission.ts:78` | 校验 executionId、material executionId、binding、description fingerprint、固定环境、节点版本、Adapter 环境、namespace、精确实现、可信授权 |
| 无授权拒绝 | `admission.ts:220` | `grantAuthority === undefined` → `permission_denied`；不默认放行 |
| 每次 base action 授权 | `admission.ts:226` | admission 调用 `grantAuthority.check`；L4 在 base 调用前重检（见 L4 台账） |
| unknown 不重放 | L4 runtime / material | `dispatching`/`unknown` 不自动重派；只能 `getOperationStatus` 对账 |
| 固定描述 | `packages/capabilities/src/resolution/fixed-description.ts:93` | 根、闭包、节点、环境、授权、预算、fingerprint；不含 executionId |
| 描述指纹 | `fixed-description.ts:239` | 对除 fingerprint 外的整个描述做规范化 sha256 |
| 静态预算 | `fixed-description.ts:35`、`:45` | request 是静态上界；grant 是可信额度；运行消耗由 L4 记录 |

### 2.3 调用点

`SkillAdapterPort` 已有真实调用方；缺的是**实现**，不是调用点：

| 调用点 | 位置 | 用途 |
|---|---|---|
| admission | `packages/execution/src/admission.ts:100` | 校验 Adapter binding |
| admission | `admission.ts:149` | `getEnvironment` |
| admission | `admission.ts:197` | `getBaseImplementation` |
| L4 start | `packages/execution/src/runtime.ts:1699` | 校验 binding |
| L4 settle | `packages/execution/src/runtime.ts:298`、`:302` | 可选 `settleEffect` |
| L4 reconcile | `packages/execution/src/runtime.ts:318` | 可选 `getOperationStatus` |
| L4 effect reserve | `packages/execution/src/runtime.ts:967`、`:972` | 可选 `reserveEffect` |
| L4 domain validation | `packages/execution/src/runtime.ts:1181`、`:1183` | 可选 `validate` |
| Core skill tool | `packages/core/src/skill-execution/tools.ts:133` | `getEnvironment` |
| Core skill tool | `tools.ts:152`、`:153`、`:172`、`:366` | binding 校验/传递 |
| Core P6 bridge | `packages/core/src/skill-execution/port.ts:139`、`:242` | adapter 传递/binding 校验 |
| Core 桥类型 | `packages/core/src/skill-execution/types.ts:48`、`:67` | `SkillAdapterPort` 字段 |

### 2.4 调用点与缺口

| 项 | 事实 |
|---|---|
| `SkillAdapterPort` 生产实现 | **不存在**。只有测试 helper 与 Core 桥类型引用。 |
| `SkillExecutionRuntime` 生产组合 | **不存在**。`createSkillExecutionRuntime`（`packages/execution/src/runtime.ts:475`）只在测试与 L6.6-A 计划中出现。 |
| `worldObservationFromExecutionResult` | 无生产调用点；只有 L5 测试。 |
| Grant Authority 生产实现 | 不存在；只在测试与 L6.6-A §5.7 冻结方案中定义。 |
| Operation ledger | 属于未来 Adapter；L4 只可选查询。跨进程持久化未证明。 |

**L3-A 结论**：L4 合同 `Reuse`。L3 只需保证 Adapter 正确实现既有 Port；
不得新增第二 Port、第二 Interpreter 或把 Atomic Action 暴露为 L4 IR。

---

## 3. L6 — Skill 资产与 Registry 合同

模块：`packages/capabilities`（`@ludens/capabilities`）。

### 3.1 身份与定义

| 符号 | 位置 | 现状 | 用途与边界 |
|---|---|---|---|
| `SkillRef` | `packages/capabilities/src/contracts/index.ts:17` | Existing / Reuse | `namespace`、`skillId`、`version`、`contentHash` 精确身份 |
| `GameVersion` | `contracts/index.ts:29` | Existing / Reuse | `scheme` + `value`，游戏版本不是 SemVer |
| `GameVersionRequirement` | `contracts/index.ts:39` | Existing / Reuse | 只支持 `exact` / `one_of` |
| `matchGameVersion` | `contracts/index.ts:136` | Existing / Reuse | 同 scheme 严格相等/成员；不同 scheme → `unknown` |
| `SkillDefinitionInput` | `packages/capabilities/src/registry/types.ts:78` | Existing / Reuse | 类型化定义输入；L3 包声明的目标格式 |
| `BaseSkillDefinitionInput` | `registry/types.ts:66` | Existing / Reuse | `kind: "base"`、`execution.type: "base"`、`lineage: null` |
| `DerivedSkillDefinitionInput` | `registry/types.ts:72` | Existing / Reuse | `kind: "derived"`、内嵌 artifact、lineage |
| `ImplementationBinding` | `registry/types.ts:104` | Existing / Decision | `implementationId`、`implementationVersion`、`bindingKey` |
| `BaseRegistration` | `registry/types.ts:115` | Existing / Reuse | `registrationId`、ref、`providerId`、`providerRegistrationRevision`、contract、implementation、status |
| `SkillRelease` | `registry/types.ts:146` | Existing / Reuse | 发布状态、依赖锁、证据引用；与内容身份分离 |
| `RegistryContext` | `registry/types.ts:337` | Existing / Decision | 可信 `actorId`、`source`、`permissions`、`providerId`、可读 namespace |
| `RegisterBaseInput` | `registry/types.ts:367` | Existing / Reuse | definition、providerRegistrationRevision、contract、implementation、mutationId、expectedRevision |
| `SkillRegistry` | `packages/capabilities/src/registry/registry.ts:88` | Existing / Reuse | 唯一 Skill 资产 Registry 接口 |
| `createSkillRegistry` | `registry/registry.ts:995` | Existing / Reuse | 唯一 Registry 工厂 |
| `registerBase` | `registry/registry.ts:1519` | Existing / Reuse | 要求 `registry.base.register` 且 `context.providerId` 非空 |
| `registrationId` 派生 | `registry/registry.ts:1532` | Existing / Reuse | `base:${skillRefKey(ref)}`，由 L6 派生，不由包声明 |

### 3.2 Resolver 与固定描述

| 符号 | 位置 | 现状 | 事实 |
|---|---|---|---|
| `TrustedResolveEnvironment` | `packages/capabilities/src/resolution/resolver.ts:53` | Existing / Reuse | 可信实际游戏版本、environmentRevision、allowedNamespaces、bindings、authorization、budget |
| `SkillResolver.resolve` | `resolver.ts:102` | Existing / Reuse | 精确 ref + inputs + 可信环境 → 固定描述 |
| `ResolveStatus` | `resolver.ts:76` | Existing / Reuse | `resolved` / `invalid` / `unknown` / `unavailable` / `denied` / `not_found` / `stale` |
| `FixedExecutionDescription` | `packages/capabilities/src/resolution/fixed-description.ts:93` | Existing / Reuse | 不可变、调用绑定；含环境/授权/预算 |
| `buildFixedDescription` | `fixed-description.ts:253` | Existing / Reuse | 只由已校验闭包构建 |
| `computeStaticBudgetRequest` | `fixed-description.ts:158` | Existing / Reuse | 静态上界，不是运行时计数 |

### 3.3 发现与 Core 投影

| 符号 | 位置 | 事实 |
|---|---|---|
| `SkillDiscovery` | `packages/capabilities/src/discovery/` | L6 只读发现；不创建任务、不执行 Skill |
| `createSkillCapabilityProvider` | `packages/core/src/extensions/capability-provider.ts` | Core 把 L6 发现投影为 P7 `capability` provider；`ownerId` = provider 身份 |
| `SkillExecutionToolOptions` | `packages/core/src/skill-execution/types.ts:42` | P6→L4 桥；`adapter: SkillAdapterPort`、material store、resolver、`environmentFor`；不含 grant authority |
| `createSkillExecutionPort` | `packages/core/src/skill-execution/port.ts:84` | 只做 P6→L4 映射；executionId 由 P6 分配 |
| `SkillExecutionPortOptions` | `skill-execution/types.ts:64` | 需要 L4 runtime、material store、adapter、grant authority（字段 `:68`） |

### 3.4 调用点与缺口

| 项 | 事实 |
|---|---|
| `registerBase` 生产调用 | **不存在**。只有 Registry 测试；没有生产 composition root。 |
| `createSkillResolver` 生产组合 | **不存在**。 |
| `providerId` 可信注入 | Registry 只校验形状，可信性完全取决于 composition；代码没有强制“包不能自报”。 |
| `ResolveStatus."stale"` | 类型存在，但当前 Resolver 路径未返回该状态；PC-4 已记录由 L4 admission 承担 version/stale 检查。 |
| Derived Skill 包资产 | 没有导入器；L6 有 candidate/publish 生命周期，但 L3 包格式未定义。 |

**L3-A 结论**：L6 合同 `Reuse`。L3 提供 `SkillDefinitionInput` 声明与
可信 `RegistryContext`，不得分配 `SkillRef`、`contentHash`、版本或
`registrationId`。

---

## 4. L5.2 — Knowledge 合同

模块：`packages/cognitive-resources`（`@ludens/cognitive-resources`）。

| 符号 | 位置 | 现状 | 用途与边界 |
|---|---|---|---|
| `KnowledgeProvider` | `packages/cognitive-resources/src/knowledge/contracts.ts:165` | Existing / Reuse | 领域只读：discover/search/read |
| `KnowledgeApplicability` | `knowledge/contracts.ts:52` | Existing / Reuse | `gameVersion`、`edition`、`modVersion`、`loader`、`environmentRevision`；单值，不是范围 |
| `KnowledgeExactRef` | `knowledge/contracts.ts:48` | Existing / Reuse | exact read 至少需要 contentHash 或 revision |
| `KnowledgeIngestionInput` | `packages/cognitive-resources/src/knowledge/ingestion.ts:139` | Existing / Reuse | domain、source、title、content、`contentMediaType`、applicability、verification |
| `KnowledgeIngestionResult` | `ingestion.ts:150` | Existing / Reuse | `created` / `updated` / `unchanged`、accepted、persisted、indexed、统计 |
| `KnowledgeIngestionProvider` | `ingestion.ts:175` | Existing / Reuse | 显式 `ingest` / `update`，幂等 |
| `KnowledgeSourceIdentity` | `ingestion.ts:61` | Existing / Reuse | `canonicalId` 是权威；URL 可选；`sourceRevision` 是来源自身修订 |
| `KnowledgeDomainDescriptor` | `ingestion.ts:31` | Existing / Reuse | domain 元数据与 authority；不触发自动抓取 |
| `knowledgeDocumentKey` | `ingestion.ts:195` | Existing / Reuse | 由 `canonicalId` 派生 |
| `knowledgeDocumentRevision` | `ingestion.ts:245` | Existing / Reuse | parserVersion + contentHash + 元数据指纹 |
| `knowledgeRevisionMetadataFingerprint` | `ingestion.ts:214` | Existing / Reuse | 标题、来源、适用性、验证状态参与 revision |
| `KNOWLEDGE_PARSER_VERSION` | `ingestion.ts:29` | Existing / Reuse | parser 变化可触发重建 |
| `knowledgeHash` | `packages/cognitive-resources/src/knowledge/hash.ts:4` | Existing / Reuse | `sha256:` + UTF-8 内容；contentHash 由 L5 计算 |

### 4.1 事实与限制

- L5.2 只接受**显式** ingestion；search/read 不会触发导入。
- `KnowledgeIngestionProvider` 只有 `ingest` / `update`，**没有 delete**。
- `contentHash` 由 L5 对内容计算；包完整性哈希不能代替它。
- `KnowledgeApplicability.gameVersion` 是单值；L6 的 `one_of` 范围不能
  自动映射为适用性范围。
- Core 侧有 `createKnowledgeContextPort`
  （`packages/core/src/extensions/knowledge-context-adapter.ts:225`）把
  单个 L5 KnowledgeProvider 映射为 P3 ContextPort；这是 Core 组合
  职责。
- **P7 多 Provider 当前事实**：P7 `ResourceService` 支持同 kind 的多个
  Provider（`extensions/resources.ts:356` `selectProviders`），
  `ResourceQueryLimits.maxProviders` 默认 4（`extensions/types.ts:92`），
  支持 `providerIds`、per-provider cursor 与 partial diagnostics。
  但是当前**没有 L5 KnowledgeProvider → P7 `ResourceProvider` 的
  adapter**；P3 router 的 knowledge port 走 P7 query
  （`context-router.ts:132`），要接入 L5 知识需要组合层适配器
  （Gap/Deferred）。不要声称现有 L5 路径已经 federated。

### 4.2 Knowledge Backend Ports（补充清单）

| 符号 | 位置 | 现状 | 用途与边界 |
|---|---|---|---|
| `KnowledgeDocumentStore` | `packages/cognitive-resources/src/knowledge/ports.ts:151` | Existing / Reuse | **权威**文档/revision/精确读取；`commitRevision`、`getResource`、`transaction` |
| `KnowledgeSearchIndex` | `ports.ts:231` | Existing / Reuse | **派生**索引：`index` / `search` / `rebuild` / `remove`；可从权威文档重建 |
| `KnowledgeSourceSnapshotStore` | `ports.ts:285` | Existing / Reuse | 原始来源快照（LF 归一化文本，按 canonicalId+contentHash） |
| `KnowledgeBackend` | `ports.ts:321` | Existing / Reuse | `providerId` + documentStore + searchIndex + snapshotStore + health/close |
| `KnowledgeStoreTransaction` | `ports.ts:147` | Existing / Reuse | 组合事务 token；SQLite 用它对齐文档/索引/快照 |
| `KnowledgeSourceReader` / `KnowledgeContentParser` | `ports.ts:307`、`:311` | Existing / Reuse | 来源读取与解析；可替换 |
| `createKnowledgeProvider` | `knowledge/sqlite/provider.ts:709` | Existing / Reuse | 在已构造 backend 上组合 provider；`ownership: "provider" \| "caller"` |
| `KnowledgeProviderCompositionOptions` | `provider.ts:690` | Existing / Reuse | backend、parser、providerId、ownership；providerId 必须等于 backend.providerId |
| `createSqliteKnowledgeBackend` | `knowledge/sqlite/backend.ts:424` | Existing / Reuse | 首个参考后端（SQLite/FTS5/snapshot） |
| `createSqliteKnowledgeProvider` | `provider.ts:1199` | Existing / Reuse | 便利工厂：构造默认 SQLite backend + provider |
| `KnowledgeMaintenanceProvider` | `provider.ts:97` | Existing / Reuse | 可选维护：rebuild index、读 snapshot、remove index refs；不是核心读接口 |
| SQLite 事务内 index | `provider.ts:1102`–`:1135` | Existing / Reuse | 文档 commit + FTS index + snapshot 在同一 SQLite 事务；远程后端**不自动继承**该保证 |

**L3-A 结论**：L5.2 `Reuse`。L3 只定义包资产 → ingestion 的映射；
不得新增 `GameKnowledgeRegistry` 或第二份 Knowledge DB。后端替换、
多 Provider 与检索扩展的冻结见
`docs/architecture/l5-knowledge-backend-and-provider-composition.md`。

---

## 5. L5.3 — World Model 合同

| 符号 | 位置 | 现状 | 用途与边界 |
|---|---|---|---|
| `WorldIdentity` | `packages/cognitive-resources/src/world/identity.ts:21` | Existing / Decision | `worldId`、可选 `generation`、`gameId`、`edition`、`adapterId`、`environmentRevision` |
| `NormalizedWorldIdentity` | `identity.ts:36` | Existing / Reuse | `generation` 必填（边界规范化后） |
| `WORLD_DEFAULT_GENERATION` | `identity.ts:16` | Existing / Decision | 缺省 `"default"` |
| `normalizeGeneration` | `identity.ts:107` | Existing / Reuse | `undefined` → `"default"` |
| `WorldObservationBatch` | `packages/cognitive-resources/src/world/observation.ts:113` | Existing / Reuse | `world` + observations + 可选 cursor |
| `WorldAssertionObservation` | `observation.ts:95` | Existing / Reuse | origin（observed/reported/derived/inferred）、source、evidence、时间、序列、idempotency |
| `WorldRetractionObservation` | `observation.ts:104` | Existing / Reuse | 撤回目标，不删除历史 |
| `WORLD_BATCH_LIMITS` | `observation.ts:123` | Existing / Reuse | 256 条 / 1 MiB / evidence 等边界 |
| `WorldModelProvider` | `packages/cognitive-resources/src/world/provider.ts:68` | Existing / Reuse | `ingest` + getCurrent/getEntity/getChanges/getUnknowns/getAtRevision |
| `createWorldModelProvider` | `world/provider.ts:184` | Existing / Reuse | 首期 World Model Provider |
| `createWorldProviderIdentity` | `world/provider.ts:107` | Existing / Reuse | L5 domain provider 身份 |
| `WorldModelProviderOptions.trustedSourceIds` | `world/provider.ts:127` | Existing / Decision | 可选可信 source allowlist；不提供时不拒绝非 allowlist 源 |
| `WorldIngestContext` | `packages/cognitive-resources/src/world/acceptance.ts:77` | Existing / Reuse | factScope、expectedAdapterId、trustedSourceIds |
| `sourceIdentityIssue` | `acceptance.ts:548` | Existing / Reuse | `origin:"observed"` 的 sourceId 必须等于世界 adapter；可选 allowlist |
| `worldObservationFromExecutionResult` | `packages/cognitive-resources/src/world/execution-evidence.ts:80` | Existing / Reuse | 强制 `origin: "reported"`；completed 不会伪造成功；failed/cancelled 不能声明 occurred |

### 5.1 身份事实

- `WorldIdentity.adapterId` 是 L5 世界身份的一部分。代码中
  `createWorldModelProvider` 把 `batch.world.adapterId` 作为
  `expectedAdapterId`（`world/provider.ts:228`），acceptance 只比较
  `origin:"observed"` 的 observation `source.sourceId` 与该值
  （`acceptance.ts:562`）。**代码没有**把它与
  `AdapterEnvironmentSnapshot.adapterId` 比较；该一致性是 L3 需要
  冻结的组合规则（L3-D Decision），不是既有校验。
- `WorldIdentity.generation` 缺省为 `"default"`；代码不会拒绝缺省。
- `WorldIdentity.worldId` 与 Core `ResourceBinding.worldKey` 是**不同
  字段**，代码中无映射函数。
- `world` 不在 `PROVIDER_DOMAINS`
  （`packages/cognitive-resources/src/contracts/provider.ts:21`，仅
  `memory`/`knowledge`）；`WorldModelProvider` 使用
  `DomainProvider<"world">` 与 `WORLD_PROVIDER_DOMAIN`，默认 parser
  不接受 `world`。组合层必须使用显式 expected-domain parser。
- Core 侧 `createWorldStateResourceProvider`
  （`packages/core/src/extensions/world-state-resource-provider.ts:44`）
  把世界状态投影为 P7 `worldState`，这是 Core 组合职责。

**L3-A 结论**：L5.3 `Reuse`；身份映射与缺省 generation 政策是 L3-D
的 `Decision`，不是现有代码已解决的事实。

---

## 6. Core — 组合、事件与执行桥

### 6.1 游戏 Adapter 接口

| 符号 | 位置 | 现状 | 事实 |
|---|---|---|---|
| `GameAdapterManifest` | `packages/core/src/extensions/adapter-registry.ts:59` | Existing / Reuse | `adapterId`、`gameId`、可选 `gameVersion`（展示信息）、`extensionVersion`、capabilities、eventTypes |
| `GameAdapterPort` | `adapter-registry.ts:78` | Existing / Decision | `manifest`、可选工具/资源 Provider、可选 `getEventSource`/`getEventNormalizer`、可选 `getExecutionPort`、可选 initial context、initialize/shutdown |
| `GameExtensionRegistry` | `adapter-registry.ts:154` | Existing / Reuse | `registerProvider`/`registerAdapter`、`activate`/`deactivate`/`shutdown`；事件源与执行 Port 由 Adapter getter 读入（`adapter-registry.ts:588`、`:615`），没有独立注册方法 |
| `createGameExtensionRegistry` | `adapter-registry.ts:297` | Existing / Reuse | Core 内部组合 |
| `MindRuntimeAdapterOptions` | `packages/core/src/runtime/types.ts:189` | Existing / Reuse | 借用 Adapter + 可信 `ResourceBinding` + principalKey |
| `ResourceBinding` | `packages/core/src/extensions/types.ts:42` | Existing / Decision | `adapterId`、`worldKey`、`executionBindingKey` |
| `ResourceAccessContext` | `extensions/types.ts:56` | Existing / Reuse | sessionId、principalKey、可选 binding |
| `ResourceProvider` | `extensions/types.ts:220` | Existing / Reuse | P7 provider 联合；`worldState`/`capability` 等 kind |
| `ToolProviderPort` | `packages/core/src/tools/types.ts:130` | Existing / Reuse | `getTools` + initialize/shutdown |

### 6.2 事件合同

| 符号 | 位置 | 现状 | 事实 |
|---|---|---|---|
| `GameSignal` | `packages/core/src/events/types.ts:60` | Existing / Reuse | sessionId、gameId、source、category/type、summary、timestamp、payload、可选 sourceEpoch/sourceEventId/sequence/environmentBindingId |
| `GameEventSource` | `events/types.ts:235` | Existing / Reuse | id、可选 capabilities（sourceEpoch/supportsReplay）、subscribe、可选 replay |
| `GameEventNormalizer` | `events/types.ts:247` | Existing / Reuse | `normalize(raw) → GameSignal | GameSignal[] | null` |
| `SourceReplayCursor` | `events/types.ts:223` | Existing / Reuse | sourceEpoch + sequence |
| `createSessionEventBinding` | `packages/core/src/events/source-binding.ts:154` | Existing / Reuse | 每 Session binding：session、binding、source、epoch、duplicate/gap/drop/coalesce 诊断 |
| `SessionEventDiagnostic` | `source-binding.ts:15` | Existing / Reuse | stale_session、stale_binding、stale_epoch、stale_source、identity_limited、duplicate_event、stale_sequence、sequence_gap、queue_dropped、queue_coalesced |
| `SessionEventRouteMetadata` | `source-binding.ts:98` | Existing / Reuse | ownership: `"borrowed-source"` |
| `MindRuntimeEventOptions.sourcesForSession` | `packages/core/src/runtime/types.ts:256` | Existing / Decision | Core 建立 per-Session binding 的推荐入口（接口从 `:241` 开始） |
| `MindRuntimeEventSourceOptions` | `runtime/types.ts:224` | Existing / Reuse | 借用显式 ingress；调用方负责 Session 路由/隔离 |

### 6.3 执行桥与 Runtime 接线

| 符号 | 位置 | 事实 |
|---|---|---|
| `ExecutionPort` | `packages/core/src/execution/types.ts:263` | P6 外部执行接缝：binding、start/getStatus/cancel/subscribe |
| `ExecutionBinding` | `execution/types.ts:66` | `portId` + `scopeId` |
| `createSkillExecutionPort` | `packages/core/src/skill-execution/port.ts:84` | P6→L4，不拥有 executionId |
| `createExecutionRuntime` | `packages/core/src/execution/runtime.ts` | Core P6 唯一 Journal/Notice/executionId 权威 |
| Runtime adapter 接线 | `packages/core/src/runtime/runtime.ts:1747` | 构造 `GameExtensionRegistry`；`registerProvider`/`registerAdapter`/`activate` 在 `:1764`、`:1771`、`:1772` |
| Runtime execution port 选择 | `runtime.ts:1851`–`:1854` | `extensions?.getExecutionPort() ?? null`，再 `context.execution?.port ?? adapterExecutionPort`；binding 必须与 Adapter binding 一致 |
| Runtime adapter event 接线 | `runtime.ts:2106`、`:2109` | `getEventSource`/`getEventNormalizer` 经 `createSessionEventBinding`（PC-5） |
| Runtime `sourcesForSession` 接线 | `runtime.ts:2131`（条件）、`:2139`（binding） | 每 Session 建 binding；可带 `environmentBindingId` |
| Runtime `events.sources` 接线 | `runtime.ts:2092` | 裸 `createEventIngress`；调用方负责隔离（PC-5 限制 B） |

### 6.4 Session / 世界会话身份

| 符号 | 位置 | 事实 |
|---|---|---|
| `MindSession.worldSessionId` | `packages/core/src/session/types.ts:104` | 应用层世界会话关联；Core 强制唯一（`runtime.ts:4384`–`:4391`）；不是 `worldId`/`worldKey` |
| `MindSession.gameAdapterId` | `session/types.ts:105` | 已绑定 Adapter 的展示/校验标签；不是 `adapterId` 的实现身份替代 |
| `deriveExecutionBindingKey` | `packages/core/src/extensions/validation.ts:1320` | `portId`+`scopeId` 的 base64url binding key；不是 `environmentBindingId` |

### 6.5 Runtime 生命周期接口

| 符号 | 位置 | 方法/职责 |
|---|---|---|
| `MindRuntimeInst` | `packages/core/src/runtime/types.ts:661` | `createSession`、`restoreSession`、`run`、`publishEvent`、`processPendingEvents`、`getPendingEventCount`、`interruptRun`、`setNextRunMode`、`deliverPendingNotices`、`getSessionStatus`、`suspendSession`、`closeSession`、`shutdown` |
| `MindRuntimeInstOptions` | `runtime/types.ts:377` | 组合入口；Adapter、事件、执行、L5/L6 provider 均由组合层注入 |
| `MindRuntimeAdapterOptions` | `runtime/types.ts:189` | 借用 Adapter、`ResourceBinding`、`principalKey`、可选 general providers |
| `GameExtensionRegistry` | `adapter-registry.ts:154` | `registerProvider`/`unregisterProvider`、`registerAdapter`/`unregisterAdapter`、`activate`/`deactivate`、`getEventSource`/`getEventNormalizer`/`getExecutionPort`、`shutdown` |
| `CleanupReport` / `ShutdownOptions` | `runtime/types.ts:625`、`:609` | 分阶段清理与报告；Runtime 只关闭自有资源 |

### 6.6 旧接口、兼容接口与无生产调用点

| 接口 | 分类 | 事实 |
|---|---|---|
| `GameAdapterPort.getExecutionPort` | **Legacy / compatibility** | Runtime 仍作为 fallback（`runtime.ts:1851`–`:1854`）；无真实 Adapter 实现；测试覆盖。新包不得实现；移除决定见 L3-E，本阶段不删除。 |
| `GameAdapterPort.getEventSource` / `getEventNormalizer` | **Supported compatibility path** | Runtime 经 per-Session binding 接入（PC-5）；无真实 Adapter。新包应与 `sourcesForSession` 二选一，不得重复 ingress。 |
| `MindRuntimeEventOptions.sources` | **Compatibility / borrowed explicit ingress** | 裸 `createEventIngress`；调用方自担 Session 路由与隔离；Core 不建立 binding。不适合要求 Core 拥有 binding 身份的新包。 |
| `context.eventSources` | **Compatibility / caller-owned isolation** | 同上；PC-5 限制 B。 |
| `KnowledgeIngestionProvider.ingest` / `update` | **No production caller** | 只有 L5 测试、Core 集成测试（`packages/core/test/extensions/knowledge-provider-integration.test.ts:52`）与 SQLite provider 实现；没有生产 composition root 调用。Core `createKnowledgeContextPort` 只读。 |
| `WorldModelProvider.ingest` / `WorldObservationBatch` | **No production caller** | 只有 L5 测试与 Core 集成测试（`packages/core/test/extensions/world-state-adapters.test.ts:751`、`:832`）；`createWorldModelProvider` 提供入口，但当前 Core 没有生产 ingestion 调用点。 |
| `worldObservationFromExecutionResult` | **No production caller** | 只有 L5 测试；PC-4 已记录 L4 report → L5.3 桥未接线。 |
| `SkillAdapterPort` 实现 | **No production implementation** | 调用点存在（§2.3），实现不存在。 |
| `registerBase` / `createSkillResolver` | **No production composition root** | 只有 Registry/Resolver 测试；没有应用入口。 |

### 6.7 调用点与缺口

| 项 | 事实 |
|---|---|
| `GameAdapterPort` 生产实现 | **不存在**；示例与测试使用受控对象。 |
| 生产 composition root | **不存在**：没有同时构造 Registry/Resolver/L4/P6/Adapter 的应用入口。 |
| `worldSessionId` → `worldId/worldKey` | **无映射**；不得默认相等。 |
| `environmentBindingId` | 只有 `sourcesForSession` 入口可传；adapter `getEventSource` 路径没有可信 binding，`stale_binding` 不启用（PC-5 限制 A）。 |

---

## 7. 身份清单（当前代码事实）

> 本节是 L3-A 的事实盘点：只记录每个身份当前由哪个字段承载、在代码中
> 是什么语义。它不是 L3-D 的冻结映射，也不决定哪些字段必须相等。

| 身份 | 当前承载 | 当前语义 | L3 状态 |
|---|---|---|---|
| packageId / packageVersion | 无 | 不存在 | Gap → L3-B |
| manifestSchemaVersion | 无 | 不存在 | Gap → L3-B |
| adapterId | `GameAdapterManifest.adapterId`、`AdapterEnvironmentSnapshot.adapterId`、`ResourceBinding.adapterId`、`WorldIdentity.adapterId` | Adapter 实现家族/来源 | Decision → L3-C/D |
| adapter runtime version | `GameAdapterManifest.extensionVersion`（展示信息） | 接入代码版本 | Decision → L3-B |
| gameId | `GameAdapterManifest.gameId`、`AdapterEnvironmentSnapshot.gameId`、`WorldIdentity.gameId` | 游戏类型 | Reuse |
| gameVersion | `AdapterEnvironmentSnapshot.gameVersion`、`WorldIdentity` 无版本字段、`KnowledgeApplicability.gameVersion` | 观测版本 / 适用性单值 | Reuse / Decision |
| environmentRevision | `AdapterEnvironmentSnapshot.environmentRevision`、`FixedExecutionDescription.environment`、`WorldIdentity.environmentRevision` | 环境配置/身份修订 | Decision → L3-D |
| worldKey | `ResourceBinding.worldKey` | Core 资源/执行 scope 的世界键 | Decision → L3-D |
| worldId | `WorldIdentity.worldId` | L5 世界身份 | Decision → L3-D |
| generation | `WorldIdentity.generation`（缺省 `"default"`） | 世界重置判别 | Decision → L3-D |
| portId / scopeId | `ExecutionBindingRef`、`ExecutionBinding` | L4 执行 binding | Reuse |
| environmentBindingId | `GameSignal.environmentBindingId`、`SessionEventBindingOptions.environmentBindingId` | P5 可信环境绑定 | Decision → L3-D |
| sourceId | `GameEventSource.id`、`GameSignal.source`、`Provenance.sourceId` | 事件/观察来源身份 | Reuse / Decision |
| sourceEpoch | `GameEventSource.capabilities.sourceEpoch`、`GameSignal.sourceEpoch` | 源身份有效期 | Reuse |
| sourceEventId / sequence | `GameSignal` | 源事件身份/顺序 | Reuse |
| providerId (L5) | `DomainProviderIdentity.providerId` | L5 领域 Provider 身份 | Reuse / Decision（不等于 L6） |
| providerId (L6) | `RegistryContext.providerId`、`BaseRegistration.providerId` | 可信注册提供方 | Decision → L3-C |
| SkillRef | `SkillRef` | L6 Skill 身份 | Reuse |
| BaseImplementationIdentity | L4 contracts | 实现精确身份 | Decision → L3-C |
| registrationId | L6 `BaseRegistration.registrationId` | L6 派生注册身份 | Reuse |
| providerRegistrationRevision | L6 / L4 | 提供方注册修订 | Decision → L3-B（loader 计算事实）/ L3-C（公式与身份映射） |
| bindingKey | L6 `ImplementationBinding` / L4 | 实现槽位 | Decision → L3-C |
| implementationId / implementationVersion | L6 / L4 | 实现身份/版本 | Decision → L3-C |
| executionId | Core P6 | 顶层执行身份 | Reuse |
| operationId | L4 | base operation 身份 | Reuse |
| materialRef | L4 | 持久材料引用 | Reuse |
| worldSessionId | Core P1 | 应用层世界会话关联 | Reuse / 禁止隐式映射 |

**禁止默认相等**（与指导 §9.2 一致）：

```text
worldKey            ≠ worldId
environmentBindingId ≠ portId / scopeId
sourceEpoch         ≠ generation
adapterId           ≠ packageId
L5 providerId       ≠ L6 providerId / namespace
gameVersion         ≠ adapterVersion
worldSessionId      ≠ worldId / worldKey
```

---

## 8. 生命周期与所有权（当前事实）

> 本节只记录当前代码/组合的所有权事实；最终生命周期合同在 L3-E 冻结。

| 资源 | 当前 owner / 事实 | L3 状态 |
|---|---|---|
| SDK 连接 | 未来 Adapter / application composition | Decision → L3-E |
| Adapter 激活 | Core Runtime 注册并调用 `initialize`；`shutdown` 由 Runtime 调用 | Reuse |
| Adapter 提供的 Provider | 激活时注册；borrowed provider 不由 Runtime 关闭 | Reuse |
| P5 Event Binding | Runtime 每 Session 创建；dispose 只释放订阅 | Reuse |
| 共享 Adapter EventSource | borrowed；Session 关闭不关闭 source | Reuse |
| L5 stores | 应用组合持有；Runtime 借用 | Reuse |
| L6 Registry store | 应用组合持有；Runtime 不拥有 | Reuse |
| L4 material store | L4 组合持有 | Reuse |
| P6 Journal/Notice | Core P6 | Reuse |
| operation ledger | 未来 Adapter；L4 可选查询 | Deferred |
| observation cache | 未来 Adapter；按 world/generation 隔离 | Deferred |
| MindRuntimeInst | Core composition | Reuse |

---

## 9. 分项状态汇总

### 9.1 Existing（代码存在）

- L4 `SkillAdapterPort` 及全部 operation/effect/grant 类型；
- L4 admission、material、report、unknown/reconciliation 语义；
- L6 `SkillRef`、`SkillDefinitionInput`、`registerBase`、Registry、
  Resolver、FixedExecutionDescription；
- L5 Knowledge ingestion/provider、World observation/acceptance/provider；
- Core `GameAdapterPort`、P7 ResourceProvider、P5 EventSource/binding、
  P6 ExecutionPort、Runtime 生命周期。

### 9.2 Reuse（由现有合同承担）

- Skill 身份/版本/contentHash/依赖/发布 → L6；
- 固定描述解析与执行 → L4；
- Knowledge/Memory/World 存储与查询 → L5；
- Session/Tool/Event/P6 Journal → Core；
- Adapter 事件 per-Session binding → Core P5；
- Resource/Event Provider 投影 → Core P7/P5。

### 9.3 Decision（L3 必须冻结）

- Package manifest 格式、资产目录、版本/完整性/依赖；
- 包声明 → L6 `SkillDefinitionInput` / `registerBase` 的映射与可信
  `RegistryContext`；
- `BaseImplementationIdentity` 五字段构建、升级与兼容窗口；
- `providerRegistrationRevision` 的规范化公式与身份映射（L3-B 只冻结
  “由 loader 计算、不含 packageVersion”；精确公式在 L3-C）；
- 环境/世界/事件身份映射与失效规则；
- 缺省 generation 的生产政策；
- 多 Session 共享 Adapter 的所有权；
- 可执行代码信任模型；
- 旧 `getExecutionPort()` 的兼容/弃用决定（`getEventSource` 的接线选择
  属 L3-D，不是废弃决定）。

### 9.4 Gap（现有合同无法表达）

- Game Package manifest/loader/integrity/provenance；
- 包级依赖求解与安装审批；
- Knowledge 包资产 → L5.2 的标准映射；
- Base Skill 包声明 → L6 的标准映射；
- 生产 composition root；
- 可信 `environmentBindingId` 派生；
- `worldKey` ↔ `worldId` 的显式映射；
- 生产 generation 缺失时的 fail-closed；
- L5 source cursor ↔ P5 sequence 交叉校验；
- Adapter operation ledger 跨进程持久化；
- 包代码沙箱/签名；
- 依赖方向 fence 的运行时/测试强制（仅 L5 有）。

### 9.5 Deferred（真实 Adapter / 后续阶段）

- Package Loader 与 schema 测试；
- 真实 `SkillAdapterPort` 与真实游戏 E4；
- 真实模型 E5；
- 外部包签名、隔离、安装审批；
- 跨进程恢复与 operation ledger 持久化；
- P6/L4 `prepared` 语义统一（L4-CG）；
- L5.4–L5.6；
- 世界身份稳定性与 generation 检测的真实证据；
- 共享合同包 `@ludens/adapter-contracts` 是否需要（先由依赖图证据判断）。

---

## 10. 交接给 L3-B～L3-G

| 后续批次 | 必须消费的事实 |
|---|---|
| L3-B | 第 4、6.1、9.3 节；包资产映射不得创建第二 Registry/DB |
| L3-C | 第 2、3、7、9.3 节；五字段身份与 `registerBase` 精确入口 |
| L3-D | 第 5、6.2、6.3、7 节；PC-5 限制 A–D 与禁止隐式等同 |
| L3-E | 第 6.1、6.3、8 节；生命周期、borrowed/owned、rollback |
| L3-F | 第 2、3、4、5、6 节的通用合同；不得引入游戏专属字段 |
| L3-G | 本文件全部；汇总 Frozen/Reuse/Deferred/Rejected |

**L3-A 核对结果**：本文件列出的符号、字段与调用点已按 HEAD `41debeb`
逐项核对；`Decision`/`Gap`/`Deferred` 项没有被写成已存在合同。Review
发现并已修复的引用与措辞问题记录在任务台账 §7「L3-A」。最终批次
验收由 `code-review` 复审与任务台账状态决定，本文件不自行声明 PASS。

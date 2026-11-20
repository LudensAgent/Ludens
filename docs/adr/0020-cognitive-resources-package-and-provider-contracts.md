# ADR 0020 --- 独立认知资源包与领域 Provider 合同

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-17（提出）；2026-11-17（接受） |
| Accepted by | 架构负责人（用户于 2026-11-17 任务指令确认按 L5.1/L5.2 串行指引推进 ADR 收尾） |
| Accepted baseline | `dev/cognitive-resources` @ `938d123864031334da9e12a52008ff14822c36e8` |
| Accepted scope | L5.0-A--G（包组织、Shared Contracts、Provider 合同、Core P3 映射、受控领域扩展） |
| Related architecture | `docs/architecture/l5-cognitive-information-resources.md`（V3 3.0）；`docs/architecture/l5-spatial-cognition.md`（V3 附录 A） |
| Compatibility baseline | Shared `CONTRACT_VERSION = 0.2.0`；npm package version `0.1.0` |
| Implementation evidence | L5.0-G code `7d3bea4add7da0c339ae24eb57d7a57dad1f1dd1`；L5.0-F code `3a6da7babd0cbb64e3946e5526873f3d8791b025` |
| 批次 | L5.0 --- Shared Architecture & Provider Contracts |
| 唯一台账 | `docs/tasks/l5-cognitive-resources.md` |
| 相关 ADR | 0003 P0/P2、0008 P6、0009 P7、0011 组合、0012 生命周期、0014/0015/0018 P3、0019 L6 |

## Context

L5 与 L6 是 L7 下方并列的资源体系。L6 已作为独立
`@ludens/capabilities` 包交付 Registry、发布与持久化；L5 需要在 L5.1
Memory 与 L5.2 Knowledge 并行开发前冻结共享资源语义、Provider 接入
规范、Core 映射和文件所有权。

对本 checkout 的审计（见唯一台账 L50-A01..A10）确认：

- P3 已有 `MemoryPort`/`KnowledgePort`/`WorldStatePort`/`CognitivePort`/
  `CapabilityPort` 与 `ContextEntry`/`DocumentReference`/
  `ContextRetrievalDiagnostics`；请求只有 query/limit/hints/signal，
  不含 scope、actor 或 permission；现有 `createContextPorts.query`
  不转发 `hints`。
- P7 已有 `ResourceProvider`、`MemoryProvider`/`KnowledgeProvider`、
  `ResourceAccessContext`、`ResourceCallContext`、limits、timeout、
  cancellation、cursor、结果校验、committed view 与 Adapter lifecycle；
  这些是 Core 侧资源接入协议，不是 L5 领域 API。
- P2/P5/P6 已有工具授权、事件接入和执行事实接缝；L5.0 不修改其内部
  行为。
- 仓库没有 Hindsight/Memory 生产后端、Knowledge 导入/检索实现或生产
  World/Spatial Provider；P7 测试 fixture 只用于 Core 测试（见台账
  L50-A06..A08），不能作为领域后端。这些实现属于 L5.1--L5.4。
- Core 当前依赖 capabilities；capabilities 不依赖 Core。L5 必须保持
  领域实现独立于 Core。

## Decision

### 1. 独立包与依赖方向

- 采用 `@ludens/cognitive-resources`，目录
  `packages/cognitive-resources`，首期一个 npm workspace 包。
- 首期只开放 `./contracts`、`./memory`、`./knowledge` 三个
  exports；L5.0-B 先建立 `./contracts`，`./memory` 与 `./knowledge` 在
  L5.0-D/E 对应合同落地时加入。不设置易与领域路径混淆的根 `.` 聚合
  入口，也不提前拆分 Memory/Knowledge/World 多包。`./contracts/*`、
  `./memory/*`、`./knowledge/*` 是测试/自引用与 Core adapter 使用的
  internal seam，不承诺稳定；消费者只导入 `./contracts`、`./memory`、
  `./knowledge`。
- L5.1-C 追加 `./memory-sqlite` 作为显式实现入口：`./memory` 保持纯
  合同与 parser，不导入 `node:sqlite`；持久化后端由消费者主动选择。
  该增量只新增实现入口，不改变 Shared Contracts 或 `./memory` 类型
  （见 ADR 0021）。
- L5.2-C 同理追加 `./knowledge-sqlite`：`./knowledge` 保持合同、领域
  模型与纯 parser，不导入 SQLite/FTS；持久化后端由消费者主动选择。
  该增量不改变 Shared Contracts（见 ADR 0022）。
- 领域包不得导入 `@ludens/core`、L6 capabilities、Session、Run、
  AgentLoop、模型客户端、具体游戏 SDK 或任何 Memory/Knowledge 后端
  类型。
- Core 可以在 L5.0-F 之后单向依赖 L5 public API，用于 P3/P7 adapter；
  反向依赖禁止。
- 根 workspace 与 lock 作为 L5.0-B 同一批次更新；clean install 与
  消费者验证通过后才提交。

### 2. Shared Resource Contracts

共享合同只覆盖跨领域稳定语义，不定义万能 Record：

- `ResourceRef`：`providerId`、`resourceType`、`resourceId`，可选
  `revision`、`contentHash`。用于精确领域引用；不是 P7
  `ResourceRef`（字段为 providerId/documentId/version/section/
  contentHash）或 P3 `DocumentReference` 的替代。两者同时出现时必须
  显式映射或使用导入别名，不能做结构断言转换。
- `ResourceScope`：`global | agent | world | session | project |
  adapter` 的有界联合；只表达归属/隔离边界，不等于授权。
- `Provenance`：direct observation、adapter report、execution result、
  agent experience、external source、structured extraction、model
  inference、user supplied、system generated；`kind` 与
  `recordedAt` 必需，来源/方法/actor 可选；provenance 不是可信度等级。
- `EvidenceRef`：`id`、精确 `source: ResourceRef`、受控 relation 与
  可选有界 excerpt；证据目标不可读时显式 unavailable，不静默删除。
- `Freshness`：current/recent/historical/stale/unknown；stale 不等于
  删除，unknown 不等于 current。current/recent 的 `verifiedAt` 可选：
  缺失表示 provider 断言而非 Core 补造时间。
- `Confidence`：unknown、qualitative(low/medium/high)、numeric(0..1)；
  缺失不默认 1。
- `Revision` 是领域字符串语义，不等同 timestamp 或 package version。
- `ResourceDiagnostics`：completeness、failed/notQueried provider ids、
  truncated、issues、nextCursor；可无损映射到 P3 diagnostics。Evidence
  excerpt 在边界限制为 512 字符，issue message 限制为 1,000 字符；
  Core adapter 投影时可进一步收窄。
- 共享合同拒绝后端专属字段、Core 私有类型和游戏 SDK 类型。
- 运行时 parser 的信任边界是 provider 输入、Core adapter 投影和恢复读取；
  parser 严格拒绝未知字段和非法值，不以静默丢弃伪造兼容性。
- 版本演进：`CONTRACT_VERSION` 在 L5.1/L5.2 consumer 验证前保持 0.x；
  增加字段是协同 minor 变更，必须在同一变更中更新所有 L5 生产者/消费者；
  删除或重命名字段是 major 变更并要求 ADR 更新。解析器严格拒绝未知字段，
  不会为伪造兼容性静默丢弃数据。

### 3. Provider Identity、Lifecycle、Health 与 Error

- `DomainProviderIdentity<Domain>`：稳定 `providerId`、domain、
  `implementationVersion`、`contractVersion`；`providerId` 在同一
  Registry/Composition 范围内必须稳定唯一。它不等于 P7 registration
  ID、npm package 名、数据库路径或 Agent ID。lifecycle status
  （constructed/initialized/registered/active/degraded/unavailable/
  deactivated/closed）是 composition 拥有的可变事实，放在独立的
  `ProviderLifecycleState`，不进入稳定 identity。可选能力声明在
  L5.1/L5.2 有真实扩展接口时再引入，L5.0 不预留空 features 集合。
- 生命周期由 composition 拥有：构造/初始化/注册/激活/停用/关闭；
  领域 Provider 的 `close?()` 由 composition 最多调用一次，L5 不建立
  第二套 Extension Host 或调度器。P7 侧复用现有
  `GameExtensionRegistry` 的 register/activate/deactivate/shutdown：
  constructed/initialized 对应注册准备，registered/active 对应 committed
  view 可用，degraded/unavailable 是 composition 对当前健康/运行事实的
  状态投影而非卸载（provider 自报的 `ProviderHealth` 是另一条诊断通道，
  两者不得互相替代），deactivated/closed 对应 P7
  deactivate/unregister/shutdown。Core 不得关闭不属于它的共享数据库/
  客户端，只关闭自己拥有的资源。
- 这是对指南 §5.1“identity 至少包含 lifecycle status”的有意拆分：
  identity 保持稳定，`ProviderLifecycleState` 由 composition 维护，
  避免把可变状态写入稳定身份。
- 初始化失败不得注册为 active；单个 Provider 健康失败不影响其他
  Provider；停用后停止新请求，在途请求按 signal/明确策略处理。
- `ProviderHealth = healthy | degraded | unavailable`，是诊断事实，
  不是权限、可执行能力或资源存在性证明；health 查询必须轻量，不泄露
  连接凭据，degraded 仍可能允许部分功能。
- 领域错误码：invalid_input、not_found、permission_denied、
  provider_unavailable、provider_degraded、timeout、cancelled、
  storage_error、source_unavailable、stale_reference、
  unsupported_operation；partial_result 由结果 completeness 表达，
  不塞进单一错误。这是对指南 §5.4 错误码清单的有意收窄：指南同时要求
  “partial result 用结果区分”，本 ADR 选择 diagnostics 作为唯一权威。
- Provider 不要求实现所有可选能力；未支持的扩展返回
  `unsupported_operation`，不得返回伪造空成功。
- 替换语义：`providerId` 跨重启/实现升级保持稳定，implementation/
  contract version 单独变化；替换后端不假定旧 ResourceRef 自动有效，必须
  显式 alias/mapping 或产生新引用；迁移期间只读/原子；L5.0 不支持热替换，
  composition 必须 deactivate/close 后注册替代 Provider。
- cancellation/timeout：`DomainCallContext.signal` 由调用方提供，provider
  必须响应取消；timeout 由调用方/Core adapter 负责，domain provider 不
  自建超时策略；deactivate 后停止新请求，在途请求按 signal/显式等待策略
  处理。
- 错误与 issue 的边界：provider 抛出 `DomainProviderError` 表示该次调用
  异常失败；partial 结果通过 `ResourceDiagnostics` 表达。Core adapter
  可以把一次 provider 错误映射为 issue（保留 code/retryable/message）或
  向上抛出，但不得把失败折叠成空成功；issue 的 provider-owned code
  空间与 closed domain error code 是两条不同通道。

### 4. MemoryProvider

- 核心方法：`store`、`retrieve`、`health`；可选 `close?()` 归
  composition 生命周期。
- `MemoryWriteInput` 包含 category、content、scope、provenance、
  evidenceRefs、occurredAt/recordedAt、适用 game/environment/world、
  可选 related entities/goals、content media type 与 idempotency key；
  不使用 `ContextEntry` 作为写入 schema。结构化载荷以
  `application/json` 文本表达，不增加无界 object escape hatch。
  trusted `MemoryCallContext.scope` 是权威范围，input scope 只能相等或
  收窄；幂等键重放相同 payload 返回原 ref，不同 payload 必须失败。
- 取消统一由 `MemoryCallContext.signal` 承载（store/retrieve 同一规则）；
  这是对指南 §6.4 query-level signal 的有意统一，避免一个调用有两套
  取消来源。
- `MemoryQuery` 包含 query/category/scope/time range/limit/cursor/
  可选 freshness/confidence 过滤；取消由 `MemoryCallContext.signal` 统一
  承载；不暴露 Hindsight recall mode 或后端 trace。
- `MemoryQueryResult` 返回摘要、精确 ResourceRef、scope、category、
  provenance、evidence、时间、freshness/confidence、可选可解释 score
  与 diagnostics。
- Consolidation/Reflection/Lifecycle 等不进入核心接口；L5.0 只冻结
  “未支持能力返回 unsupported_operation”的原则，具体可选接口由 L5.1
  在有真实实现时定义。
- Memory 不依赖 Knowledge Document/Chunk 模型；Session scope 不自动
  升级为 Agent 长期记忆。

### 5. KnowledgeProvider

- 核心方法：`discover`、`search`、`read`、`health`；可选 `close?()`。
- Domain/Document/Section/Chunk 是 Knowledge 领域模型，位于
  `./knowledge`，不进入 Shared Contracts。
- `discover` 有界列出 Domain/Source/Document；`search` 支持
  query/domain/source/game-mod 适用性/filter/limit/cursor；取消统一由
  `KnowledgeCallContext.signal` 承载；不做语义推荐或 LLM rerank。
  L5.0 search 以 document 粒度返回；section/chunk 通过 read 的
  `resourceType` 精确寻址，不提供 sectionId search filter（有意收窄
  §7.5，避免与 read 身份形成平行通道）。snippet 由 provider 有界返回，
  P3 assembly 只负责 token 预算；provider 必须有界，adapter 不扩展
  snippet。
- `read` 必须精确引用 document/section/chunk；锚点只在 `ref.revision`/
  `ref.contentHash`（类型要求至少一个），不建立 sourceRevision 或
  sectionId 平行通道；禁止只按 title、静默读 latest 或把失效引用伪装成空。
- 结果保留 title/heading path、bounded snippet、provenance、ref 中的
  revision/contentHash、版本适用性（含 edition/mod/loader）、可选
  source authority、verification、confidence 与 diagnostics。文档/内容
  revision 在 `ref`；外部来源自身的 revision 通过
  `provenance.sourceRef` 保留，不设平行 `sourceRevision` 字段。source
  authority 是 provider 声明的事实，不是权限或正确性证明；unknown 不得
  表述为 official。
- Ingestion、Structured Fact、Semantic Search、Vector Index、
  Versioned Source 不进入核心接口；FTS-only 或只读远程 Provider
  只需实现核心合同，未支持能力返回 `unsupported_operation`。L5.0 没有
  可运行的可选扩展接口，因此只测试“最小只读 provider 满足核心合同”，
  不伪造 unsupported_operation 调用路径；具体可选接口由 L5.2 在有真实
  实现时定义并测试。
- Knowledge 不依赖 Memory 内部实现；外部文档是数据，不是系统指令。

### 6. Core 映射

- 双层接口：L5 Domain Provider → Core-owned P3 adapter → 现有 P3
  ContextPort → P3 selection/assembly → MindRuntime。L5.0 只实现这一条
  消费路径，不新增第二套 P7 访问路径。
- 每个 retrieval source 只允许一个 ContextPorts 生产者：Core
  composition 要么使用 L5 adapter，要么使用现有 P7-derived port，绝不
  同时接线导致双重检索。未来迁移到 P7 wrapper 时必须原子替换而非并存。
- Core composition 在构造 adapter 前完成 provider 选择和授权，adapter
  只接收已授权的 provider 与可信 scope；adapter 不扩大 scope、不重新
  实现 permission 过滤，P3 source 是否可用仍由 composition
  `isAvailable` 决定。
- MemoryProvider.retrieve → `MemoryPort.search`；KnowledgeProvider
  `.search/.read` → `KnowledgePort.search/read?`。Core adapter 负责
  ContextEntry/DocumentReference 投影、provenance/freshness 有损映射、
  diagnostics、P3 limit/signal 转发与 provider identity。领域
  `DomainProviderError` 在 adapter 边界映射为既有 `ExtensionError` 通道
  （如 stale_reference → stale_resource_view、permission_denied →
  resource_access_denied、timeout → provider_timeout），原 code/
  retryable 保留在 `details`；非领域异常原样传播，避免把 adapter bug
  伪装成 provider failure。Core adapter 不重新实现 P7 已提供的
  committed view、权限过滤、并发、timeout 或响应预算；这些属于未来显式
  资源工具 wrapper 的复用范围。
- P3 `ContextEntry` 是投影，不是领域 canonical record；Memory 结果不
  生成 DocumentReference；Knowledge 结果提供非空 contentHash。Memory
  metadata 同时保留 `contentMediaType`/`applicability`，Knowledge
  metadata 保留 heading/authority/verification/applicability；adapter
  最后写入保留键 `resourceRef`/`provenance`，调用方 metadata 不能覆盖。
  P3 `sourceId` 沿用现有语义：Memory 使用 providerId，Knowledge 使用
  encoded document identity；领域精确引用始终在 `metadata.resourceRef`。
- Knowledge search 与 read 使用同一 identity 不变量：provider
  ownership、document/section/chunk、非空 contentHash。search 返回的
  entry.id/document reference 必须能被同一 port 的 read 接受；越界
  provider 或 domain type 直接拒绝，不产生不可读身份。adapter 对
  provider 返回的 ref 调用共享 parser；malformed/foreign ref 属于
  provider result failure（`provider_invalid_result`），不是 caller
  `invalid_input`。`structured_extraction` 在 Knowledge 缺少
  sourceId/sourceRef、或 Memory 无 evidenceRefs 时投影为 inferred，不
  冒充 extracted；Memory 不能在没有 references 时声明 extracted，因为
  P3 validation 要求 references。
- `KnowledgePort.read(documentId)` 只接收字符串；复用并向后兼容扩展
  现有 `encodeResourceIdentity`/`decodeResourceIdentity`：增加可选
  `contentHash` 与 `resourceType`，没有新锚点时编码保持 legacy
  5-element 字节不变，有 content hash 时输出 6-element，需要区分
  document/section/chunk 时输出 7-element；解码接受 5/6/7-element。
  `resourceType` 是通用可选身份字段：Knowledge 精确读取依赖它区分
  document/section/chunk，Memory/Evidence 身份也保留各自 domain type；
  不建立第二套 ID 命名空间，否则 section/chunk 会被错误降级为 document。
  该 codec 扩展与 `extensions/index.ts` 的 adapter 导出是 L5.0-F 经架构
  负责人确认保留的既有 Core extensions 修改，属于 mapping seam 必需
  变更；其他 Core 内部行为不修改。adapter 解码后验证 provider
  ownership（不匹配抛 `binding_mismatch`）、kind、legacy section 与
  domain type 拒绝、anchor 非空、返回 ref 的 identity 以及报告时的
  revision/contentHash 一致性，再调用领域 exact read，禁止静默读
  latest。现有 `context-router.read` 使用 latest 的行为不被 L5.0 修改。
- P3 `KnowledgePort.read(documentId)` 没有 signal；L5.0-F 只向 search
  转发 cancellation，read 的超时/取消仍由 P3/P7 调用方负责。
- `KnowledgePort.read` 的 `null` 只表示 not_found；stale_reference、
  permission_denied、provider_unavailable、无效锚点等领域错误必须抛出，
  不能静默折叠为 null。合法 identity 但缺少 contentHash/revision 锚点时
  抛 `invalid_input`，不伪装为版本变化。P3 metadata 保留领域
  `Provenance`（含 sourceId/sourceRef）与原始 `Freshness`，避免有损投影
  成为唯一证据。
- P3 `ContextPortSearchRequest` 没有 cursor/category/time-window：
  L5 domain 合同保留这些过滤/分页能力；P3 投影只支持 query/limit/
  signal，`nextCursor` 仅作为诊断报告，不能经 P3 回传。需要分页的
  Core 调用方使用领域 API 或未来 P7 wrapper。
- 未来当 Memory/Knowledge 需要作为显式资源 Tool 暴露时，P7
  ResourceProvider wrapper 仍归 Core composition，并必须复用
  `createResourceService`/`createContextPorts`；L5 不导入 P7 类型，也
  不实现 `L5ResourceService`/`L5ExtensionHost`/`L5ToolRegistry`/
  `L5ContextEngine`。L5.0 不实现该 wrapper。
- 领域结果中的 `ResourceDiagnostics` 必须能无损映射到 P3
  `ContextRetrievalDiagnostics`；F 批次增加结构映射测试防止漂移。
- 资源检索成功不自动写入 Active Context、不创建 Run、不触发 L4/L6
  动作；health healthy 不代表某条资源存在。

### 7. 权限、可信输入与隔离

- actorId、ownerId、providerId、permissions、agentId、worldId、
  sessionId 与私有 scope 由 Core 可信上下文注入，模型 payload 不能
  自报。
- Scope 描述归属，Permission 描述可做什么；global 不等于无权限。
- Memory 按 agent/session/world scope 隔离；consolidation 不得跨
  Agent 无条件写入。
- Knowledge 保留 source identity/version；不可信来源不能伪装官方；
  结构化抽取保留原文引用。
- read/search 不产生写入或导入；ingestion/consolidation/revision 是
  显式操作；认知结果不授予执行权限。

### 8. 并行开发与所有权

- L5.1 拥有 `src/memory/**` 与 Memory consumer；L5.2 拥有
  `src/knowledge/**` 与 Knowledge consumer。
- Shared Contracts 由 L5.0 冻结；后续字段变更需 ADR/Review，不得由
  单条开发线私自 fork。
- 双方不得互相导入内部目录、修改对方领域模型或修改 Core P3 内部
  行为；通过公共合同和各自 fake/consumer 协作。
- P3/P7/P2/P5/P6 内部行为保持 Core 主线所有权。L5.0-F 只新增 Core
  adapter/mapping 文件，修改 `extensions/index.ts` barrel 导出，并扩展
  `ResourceIdentity` codec；不改变 P3/P7 的查询、选择、权限或路由行为。

### 9. L5.0-G V3 Alignment Addendum

> 状态：G 批次的增量修订，不重写 A–F 历史。V3 总体架构 3.0 与 L5.4
> 空间专项 1.0 已作为正式架构文档入库；本 ADR 固定 G 指引对应的边界与
> 兼容策略，不把设计文档冒充为已实现功能。

- **默认域不扩张**：`PROVIDER_DOMAINS` 仍为 `memory`、`knowledge`。未知
  domain 不会被旧 parser 或注册流程自动接受。
- **受控泛型**：`DomainProviderIdentity<D extends string>`、
  `ProviderLifecycleState<D extends string>`、`DomainProvider<D extends
  string>` 默认仍为 `ProviderDomain`。泛型只表达可组合的类型能力，不代表
  注册、授权、健康或生命周期。
- **显式领域校验**：新增
  `parseDomainProviderIdentityFor(value, expectedDomain)` 与
  `parseProviderLifecycleStateFor(value, expectedDomain)`。expected domain
  必须由可信调用代码/配置提供，payload.domain 严格相等；禁止把同一不可信
  payload.domain 回传作为 expected domain。旧 parser 签名/行为保持。
- **最小操作声明**：新增 `OperationSchemaRef` 与
  `DomainOperationDeclaration`。schemaId/revision 是锚点，不是 URL；
  contractVersion 是操作合同版本，不是 npm/游戏/资产版本。声明不加载 schema、
  不授予调用权、不执行 invoke、不生成 Tool/Registry。
- **版本分离**：`CONTRACT_VERSION` 0.1.0 → 0.2.0；npm package version 保持
  0.1.0；V3 文档版本独立。identity.contractVersion 是不透明字符串，旧 0.1.0
  fixture 继续合法。
- **领域所有权**：空间、项目、Blueprint、ConstructionPlan、施工规划器、
  L4 调度、L6 建造 Skill 均不在本批实现。L5.4 拥有现有空间事实，L5.5 拥有
  项目设计/施工规划，L7 做选择授权，L6 提供可复用做法，L4 调度已授权执行，
  Adapter 报告实际效果。
- **证据与状态分层**：complete/partial、unknown/undetermined、引用有效性、
  目标/事实角色分开；Blueprint 存在不证明施工完成，场地证据不自动满足设计
  目标。revision/epoch 保持不透明，世界重置后旧依赖不得静默复用。无
  revision/contentHash 的 ResourceRef 只能用于发现身份，不能当作已绑定设计
  版本；旧版本不可读时返回明确 unavailable，不回退 latest。
- **非目标**：不新增生产 SpatialFactsPort/Blueprint/Project 类型，不建立
  项目 Store、操作分派器、Schema Registry、插件市场、事件总线或 Worker 池；
  不改 Core P3/P7/P2/P5/P6、L6 或真实空间库。
- **验证**：新增 parser 以行/函数 100%、分支 ≥95% 为目标；test-only consumers
  证明类型组合，不冒充后端或 L5.4/L5.5 完成。

### 10. WP3 Read-only P7 View Addendum

> 状态：2026-11-21 的增量修订，不重写 §6 历史。§6 的“绝不并存导致双重
> 检索”仍适用于同一条消费路径；本节记录新增的只读显式查询路径。

- **背景**：P3 自动检索需要 `MemoryPort`/`KnowledgePort`；P7
  `resource__query` 只能看到已注册的 ResourceProvider。WP3 的目标是让
  memory/knowledge 也能被 Agent 显式查询。
- **决定**：组合层复用同一个已授权 provider 与 scope，构造只读 P7
  `createMemoryResourceProvider`/`createKnowledgeResourceProvider`，与
  P3 端口并存。两条路径不共享一次查询：P3 端口服务自动检索计划，P7
  provider 只服务显式 `resource__query`/`resource__read`。
- **自动检索保持原路径**：组合层通过 `adapter.resourceOnlyProviders`
  注册这两个只读 provider，并让 registry 将它们从 adapter 自动检索
  ContextPorts 排除；caller 提供的 P3 端口继续服务自动检索。显式
  `resource__query` 仍能看到并查询这些 provider。排除按 provider id
  生效，不改变其它 provider 的端口优先级。
- **边界**：P7 view 不写 memory、不改检索计划、不扩大 scope、不提供
  cursor 续页或 latest 读取；身份在 P7 接收边界只命名空间化一次；跨
  provider 身份与非文档身份返回 `provider_invalid_result`。
- **为何不原子替换**：P3 端口承载自动检索的选择与组装；P7 provider 只
  暴露显式搜索/精确读取。当前没有等价的 P7 自动检索替代，原子替换会
  删除现有自动检索路径。因此本批采用并存，而不是把 P7 provider 声称为
  P3 端口的替代。
- **验证**：WP3 provider 与 cognition 接线测试、`code-review` 双轴评审；
  见 `docs/tasks/framework-integration/world-perception-gaps.md` §4 WP3。

## Alternatives Considered

- **先在 Core 内模块化**：接线直接，但 Memory/Knowledge 容易依赖 Core
  私有类型、后端替换和独立测试受限；拒绝作为首个组织方式。
- **同时拆多个 L5 npm package**：在合同未冻结、后端未实现时增加发布
  和维护负担；拒绝。
- **复用 P7 MemoryProvider/KnowledgeProvider 作为领域 API**：会把
  Core 权限/预算/cursor 类型带入领域，且无法表达写入、discover、
  exact read；拒绝。
- **把 ContextEntry 作为 Memory/Knowledge canonical record**：混淆
  模型投影与领域权威；拒绝。
- **建立 UniversalResourceProvider**：强迫 Provider 实现不属于自己的
  能力；拒绝。
- **在 L5.0 实现 Hindsight/SQLite/Vector**：超出合同冻结范围；拒绝。

## Consequences

收益：Memory/Knowledge 可在不依赖对方、不修改共享合同或 Core 私有
实现的情况下并行开发；后端可替换；Core 只维护 adapter 与现有 P3/P7
消费面。

代价与风险：需要维护一个独立 workspace 包与 lock；Core adapter 增加
显式转换层；P3 投影会丢失部分领域细节（如 stale、numeric confidence、
exact revision），必须通过 metadata/诊断显式保留；当前没有后端或真实
游戏环境，L5.0 不能产生 E2--E4 证据。

## Deferred Decisions

| 事项 | 归属 |
|---|---|
| Hindsight/Memory 具体实现与存储 | L5.1 |
| Knowledge Document/Section/Chunk schema、FTS、Embedding、ingestion | L5.2 |
| World Model 数据模型与观察更新 | L5.3 |
| Spatial Cognition | L5.4 |
| Cognitive Core | L5.5 |
| 跨模块学习与反思 | L5.6 |
| P7 Memory/Knowledge wrapper 的具体 descriptor/usage 映射 | L5.1/L5.2 + Core |
| Provider 迁移/alias 数据迁移细节 | 各领域实现阶段 |
| 分布式/多进程存储 | 后续独立决策 |

## Validation Plan

| 批次 | 验证内容 | 目标证据 |
|---|---|---|
| L5.0-A | Core/P7/P3/P2/P5/P6、Memory/Knowledge/Adapter 审计；ADR | E0 |
| L5.0-B | 包入口、workspace/lock、Shared Contracts 类型与运行时校验 | E0/E1 |
| L5.0-C | identity/lifecycle/health/error 合同测试 | E1 |
| L5.0-D | MemoryProvider fake 合同与 compile consumer | E1 |
| L5.0-E | KnowledgeProvider fake 合同与 compile consumer | E1 |
| L5.0-F | P3 adapter 映射、ResourceIdentity codec 的 contentHash/resourceType 向后兼容扩展、P7 不复制、依赖方向 fence、回归 | E1 |

真实 Memory/Knowledge 后端、Adapter 环境与游戏行为不在 L5.0 证据范围；
后续阶段不得用 fake 冒充真实后端行为。

## Status, Review and Evidence

- 状态：**Accepted**（2026-11-17）。接受范围仅覆盖 L5.0-A--G 已实现并
  审查的架构决定；L5.1--L5.6 仍按 `Deferred Decisions` 处理。
- Accepted baseline `938d123864031334da9e12a52008ff14822c36e8` 包含
  L5.0-G 文档收尾；L5.0-G 代码证据为 `7d3bea4`，L5.0-F 代码证据为
  `3a6da7b`。
- 2026-11-17：架构负责人确认 L5.0-F 的 `ResourceIdentity` 扩展保留
  可选 `resourceType`（7-element），并要求在 ADR 与台账中记录；该确认
  已包含在本次接受范围内。
- Accepted 不表示 Hindsight、Knowledge ingestion/FTS、
  SpatialFactsPort、Blueprint/Project/ConstructionPlan 或 L5.3--L5.6
  已实现；这些仍为 Deferred。
- 审计事实、批次进度、测试、Review 与提交以唯一台账
  `docs/tasks/l5-cognitive-resources.md` 为准；本 ADR 不维护第二份状态。
- L5.0 不实现 L5.1--L5.6，不修改 L6 分支或 capabilities 包。

# L5 Knowledge — Backend, Source and Provider Composition

| 项目 | 内容 |
|---|---|
| 文档状态 | L3 Final Supplement S3–S5 交付物；`code-review`（Standards + Spec）与 `codebase-design` 复审 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `b7c8efe`（L3-A～G 冻结后；只读核对） |
| 证据等级 | E0/E1（合同与 SQLite 实现静态核对）；无 PostgreSQL/向量/Embedding 实现 |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` §10 |
| 关联 | `l3-game-integration-architecture.md`、`l3-game-integration-package-spec.md` |

> **定位**：本文件冻结 **Knowledge API 与存储后端分离**、**权威文档
> 与派生索引分离**、**多来源/多 Provider 的身份与组合边界**，以及
> FTS / Semantic / Hybrid 的可选扩展边界。
>
> 本文件不实现 PostgreSQL、Qdrant/Milvus/Weaviate、Embedding
> Provider、Semantic Search、Hybrid Search、CompositeKnowledgeProvider
> 或第二套 Knowledge Registry。

---

## 0. 范围与非目标

### 0.1 冻结

- 现有 L5 Knowledge ports 的实际职责；
- Knowledge Provider 与 Backend 的分离；
- 权威 Document Store 与派生 Search Index / Snapshot Store；
- SQLite/FTS5 作为首个参考后端；
- PostgreSQL Document Store、Vector Index、Hybrid Retrieval 的
  架构位置（不实现）；
- 多 Knowledge Source、多 Provider 的身份与组合；
- P3/P7 现有接线事实与缺口；
- 渐进披露与故障语义；
- Game Package 与数据库选择的边界。

### 0.2 不冻结/不实现

- 任何新的 Knowledge 公共 TypeScript API；
- PostgreSQL/Qdrant/Embedding/Hybrid 实现；
- CompositeKnowledgeProvider；
- Knowledge Federation Runtime；
- 新的 Knowledge Registry/Store；
- L3 Package Loader；
- L5 access control/namespace（未来独立设计）；
- L7 检索策略或自动知识加载。

---

## 1. 现有合同清单（代码事实）

### 1.1 领域入口

| 符号 | 位置 | 现状 | 职责 |
|---|---|---|---|
| `KnowledgeProvider` | `packages/cognitive-resources/src/knowledge/contracts.ts:165` | Existing / Reuse | 只读 `discover` / `search` / `read` |
| `KnowledgeIngestionProvider` | `knowledge/ingestion.ts:175` | Existing / Reuse | 显式 `ingest` / `update`；无 delete |
| `KnowledgeMaintenanceProvider` | `knowledge/sqlite/provider.ts:97` | Existing / Optional | `rebuildSearchIndex`、`readSourceSnapshot`、`removeSearchIndexRefs` |
| `KnowledgeSearchItem` | `knowledge/contracts.ts:80` | Existing / Reuse | 有界 snippet、anchored ref、provenance/authority/verification/applicability/freshness/confidence；**无通用 score 字段** |
| `KnowledgeReadInput` / `KnowledgeReadResult` | `knowledge/contracts.ts:128`、`:148` | Existing / Reuse | exact read 必须带 contentHash/revision anchor；不读 latest |

### 1.2 后端 ports

| 符号 | 位置 | 权威性 | 职责 |
|---|---|---|---|
| `KnowledgeDocumentStore` | `knowledge/ports.ts:151` | **权威** | 文档/revision/精确读取、domain 元数据、事务 |
| `KnowledgeSearchIndex` | `ports.ts:231` | **派生** | index/search/rebuild/remove；可重建 |
| `KnowledgeSourceSnapshotStore` | `ports.ts:285` | 来源快照 | canonicalId + contentHash 的 LF 归一化原文 |
| `KnowledgeBackend` | `ports.ts:321` | 组合 | `providerId` + documentStore + searchIndex + snapshotStore + health/close |
| `KnowledgeStoreTransaction` | `ports.ts:147` | 组合事务 token | SQLite 用它对齐 document/index/snapshot |
| `KnowledgeSourceReader` / `KnowledgeContentParser` | `ports.ts:307`、`:311` | 可替换 | 来源读取 / 解析 |
| `KnowledgeDocumentRevisionRecord` | `ports.ts:52` | 权威记录 | document + content + sections + chunks + source + applicability + verification + times + parserVersion |

### 1.3 组合工厂

| 工厂 | 位置 | 事实 |
|---|---|---|
| `createKnowledgeProvider` | `knowledge/sqlite/provider.ts:709` | 在已构造 `KnowledgeBackend` 上组合 Provider；`providerId` 必须等于 `backend.providerId`；`ownership: "provider" \| "caller"` |
| `createSqliteKnowledgeBackend` | `knowledge/sqlite/backend.ts:424` | 构造 SQLite Document Store + FTS5 Search Index + Snapshot Store |
| `createSqliteKnowledgeProvider` | `knowledge/sqlite/provider.ts:1199` | 便利工厂：默认 SQLite backend + Provider |
| `createKnowledgeContextPort` | `packages/core/src/extensions/knowledge-context-adapter.ts:225` | P3 直接适配**一个**已授权 L5 Provider |

### 1.4 当前一致性事实

- SQLite 在**同一事务**内执行 `commitRevision` + `searchIndex.index` +
  `snapshotStore.put`（`knowledge/sqlite/provider.ts:1102`–`:1135`）。
- SQLite 文件后端使用第二个只读连接，公共读只见已提交数据；
  `:memory:` 是测试例外（`ports.ts:21`–`:27`）。
- 远程/替换后端**不自动继承** SQLite 的同库事务与只读连接语义；
  必须自行声明可见性、原子性和索引同步状态。
- `KnowledgeIngestionResult` 有 `persisted`、`indexed`、`accepted`、
  `status`、diagnostics；没有独立 `index_pending` 字段。
- 当前没有 `SemanticIndex`/`StructuredFactStore` 接口；ports.ts 明确
  把它们列为 Deferred，直到有真实消费者。

---

## 2. 冻结原则

### 2.1 API 与存储后端分离（Frozen）

```text
L7 / P3 / P7
     │ discover / search / read
     ▼
KnowledgeProvider（领域 facade）
     │
     ▼
KnowledgeBackend（组合：documentStore + searchIndex + snapshotStore）
     ├── Document Store（权威）
     ├── Search Index（派生）
     └── Source Snapshot Store
```

- `KnowledgeProvider` 定义领域语义（discover/search/read），不依赖
  SQLite、FTS5、PostgreSQL、向量库或文件系统。
- `KnowledgeBackend` 是后端组合 seam；它可通过
  `@ludens/cognitive-resources/knowledge/*` 访问，并非真正“私有”，
  但它是 backend-level 合同，不是第二个 Provider API。替换后端不改
  变公共 Provider 合同。
- `createKnowledgeProvider` 位于 `knowledge-sqlite` 子路径并返回
  `SqliteKnowledgeProvider` 类型（实现上 backend-neutral）；这是当前
  的导出位置事实，不代表 SQLite 是唯一后端。
- Composition 负责构造/配置 Backend 与 Provider；Game Package 不指定
  数据库。
- **注入粒度**：当前 `createKnowledgeProvider` 接受一个已组合的
  `KnowledgeBackend`，不分别接受 documentStore/searchIndex 参数。
  Document Store 与 Search Index 的分别注入发生在构造
  `KnowledgeBackend` 的后端工厂/组合代码中（SQLite 工厂内部完成）；
  这不是新的 Provider API。
- 不新增第二套 Knowledge Registry/Store。

### 2.2 权威与派生（Frozen）

| 组件 | 权威性 | 规则 |
|---|---|---|
| Document Store | 权威 | 文档、revision、精确读取的唯一内容来源 |
| Source Snapshot Store | 来源证据 | 保存来源原文快照；不替代 Document Store |
| Search Index | 派生 | 可丢失、可重建；不能成为唯一文档来源 |
| Vector Index/Embedding Store | 派生 | 必须可重建；不能替代 Document Store |
| KnowledgeProvider | 访问 facade | 不拥有存储 |
| Core P3/P7 | 投影/入口 | 不拥有知识存储 |

冻结规则：

1. 搜索索引丢失可从权威当前 revisions 重建。
2. 向量索引不能成为唯一文档内容来源。
3. 文档更新后旧索引不能冒充当前 revision。
4. 索引更新失败必须可诊断，不能伪装成“没有搜索结果”。
5. 精确 read 必须回到 Document Store 的权威 revision，不能只返回
   向量缓存片段。
6. 多后端必须声明一致性级别；远程索引不继承 SQLite 同库事务。
7. 文档成功但索引失败必须表达 degraded/partial 诊断，不能静默宣称
   检索已同步。**当前 SQLite 同事务实现不会出现该状态；此规则
   面向未来可分离/异步索引后端。**

---

## 3. 后端 Profile（架构目标；仅 A 已实现）

### Profile A — Local（现有参考实现）

```text
KnowledgeProvider
  └── KnowledgeBackend
        ├── SQLite Document Store
        ├── SQLite FTS5 Search Index
        └── SQLite Source Snapshot Store
```

- 状态：**Implemented**。
- 同库事务；索引可 rebuild/remove；文件后端只读连接。

### Profile B — Relational + FTS（未来）

```text
KnowledgeProvider
  └── KnowledgeBackend
        ├── PostgreSQL Document Store
        ├── PostgreSQL FTS / external text index
        └── Source Snapshot Store
```

- 状态：**Deferred**；接口目标。
- 必须定义 Document Store 与 Index 的 revision 对齐、索引失败诊断、
  重建流程；不得继承 SQLite 事务假设。

### Profile C — Relational + Vector（未来）

```text
KnowledgeProvider
  └── KnowledgeBackend
        ├── PostgreSQL Document Store
        ├── Qdrant / Milvus / Weaviate Semantic Index
        └── Source Snapshot Store
```

- 状态：**Deferred**；接口目标。
- Vector Index 是派生 Semantic Index，不是权威文档存储。
- 必须记录 embedding model/version/dimension/normalization/chunking/
  parser/content hash/index schema/document revision/generatedAt/status。

### Profile D — Hybrid（未来）

```text
KnowledgeProvider
  └── Composite Retrieval
        ├── FTS Search Index
        ├── Semantic Search Index
        ├── optional reranker
        └── result fusion
```

- 状态：**Deferred**；未来可选扩展。
- 必须有显式 fusion/ranking policy；不同检索 score 不得假装同一
  量纲。
- 不得为了 Profile B–D 破坏 Profile A 的简单部署能力。

---

## 4. 一致性、索引状态与故障

### 4.1 事务与一致性级别

| 后端 | 可声明的一致性 |
|---|---|
| SQLite 文件后端（当前） | Document + Index + Snapshot 同库事务；任一失败整体 ROLLBACK；公共读只见已提交数据 |
| 远程 Document Store + 远程 Index（未来） | 必须声明：同事务、最终一致、或索引异步；不得默认继承 SQLite |
| 本地 Document Store + 远程 Index（未来） | 文档提交与索引更新可能分离；必须报告 index status |
| `:memory:` | 测试用途；不承诺第二连接可见性 |

当前 SQLite 事实（必须准确表述）：

- `commitRevision` + `searchIndex.index` + `snapshotStore.put` 在同一个
  `documentStore.transaction` 内；索引错误会 ROLLBACK 整个 ingest，
  provider 抛 `storage_error`。**没有**“文档成功、索引失败”的部分
  成功状态。
- `KnowledgeIngestionResult.indexed` 只是 `indexedChunks > 0`；它
  不是索引同步状态，`unchanged`/无 chunk 时也可能为 false。
- 当前 ingest result 的 diagnostics 是 empty/complete；没有
  `index_pending`/`index_stale`/`index_failed` 状态。
- SQLite 搜索只 join `is_current = 1` 的 revision；旧的/未对齐的
  索引行会被静默省略，当前**没有** search-side stale 诊断。这是
  **Gap**，不得写成已支持。
- 未来远程后端若分离 Document Store 与 Index，必须自行声明一致性、
  部分成功语义与 index status；具体字段/API 为 **Deferred**。
- 索引 staleness 不得转换成“知识不存在”；当前实现尚未提供完整
  诊断，这是已知限制。

### 4.2 Index 状态语义（Frozen 语义 / 具体字段 Deferred）

未来远程/异步索引必须能区分：

- `pending`：文档已提交，索引尚未完成；
- `ready`：索引与当前 revision 对齐；
- `stale`：索引落后于权威 revision；
- `failed`：索引更新失败；
- `rebuilding`：正在从权威文档重建。

**当前 SQLite 没有这些 status 字段**：索引失败即整体回滚；search
只读取当前 revision 的索引行；ingest diagnostics 为空/complete。
因此上述状态是**未来后端的要求/Deferred**，不是当前实现。未来
远程后端可以新增后端专属状态/诊断，但不得改变 `KnowledgeProvider`
的 discover/search/read 语义；具体字段/API 为 **Deferred**（没有
真实消费者前不新增通用 API）。

### 4.3 更新、删除、回滚

- 文档更新：commit 新 revision；索引按新 revision 更新；旧 revision
  仍可按 anchored ref 读取（Document Store 保留）。
- 删除：当前 `KnowledgeIngestionProvider` 没有 delete；删除/弃用
  不是自动行为，需单独设计。
- 回滚：当前 SQLite 的 `commitRevision` 对 A→B→A 会找到已存在的
  历史 revision（内容寻址），校验 hash 后调用 `restoreCurrentRevision`
  把它恢复为 current；**不插入新 revision 行、不刷新 `ingested_at`**，
  较新的 revision 仍作为历史保留。旧 refs 仍可精确读取。若来源
  不可用但有 `KnowledgeSourceSnapshotStore` 旧快照，可用“快照
  内容 + 已存 revision 元数据”重新 ingest；没有快照/元数据时无法
  回滚，返回 unavailable/stale。索引按 current revision 更新/重建；
  不得删除新 revision 历史。
- 索引移除：`KnowledgeSearchIndex.remove` /
  `removeSearchIndexRefs` 只移除派生索引；文档仍可精确读取。
- 重建：`KnowledgeSearchIndex.rebuild` /
  `rebuildSearchIndex` 从当前权威 revisions 重建；调用方必须在
  store transaction 中读取+重建，避免并发 commit 丢失。
- Outbox/rebuild queue：**Deferred**；没有真实异步索引需求前不实现。

---

## 5. 多来源与多 Provider

### 5.1 来源与后端是两个维度

**Knowledge Source**：官方 Wiki、社区 Wiki、Mod 文档、规则资料、
Ludens 整理、用户导入等。
**Knowledge Backend**：SQLite、PostgreSQL、FTS、Vector Index 等
存储/检索技术。

- 多个 Source 可以进入同一个 Backend；
- 一个 Source 可以由多个检索索引服务；
- 不要把 source 数量与数据库数量绑定。

### 5.2 身份分离（Frozen）

| 身份 | 含义 | 当前承载 |
|---|---|---|
| `domainId` | 知识领域 | `KnowledgeDomainDescriptor.domainId` |
| `sourceProviderId` | 来源提供者身份 | `KnowledgeSourceIdentity.sourceProviderId` |
| `documentKey` | L5 文档身份 | `knowledgeDocumentKey(canonicalId)` |
| P7 `documentId` | Core/P7 投影的 provider-local 编码引用 | `encodeRefIdentity(ref,"document")`（`cognitive-resource-mapping.ts`），不是 `knowledgeDocumentKey` |
| `providerId` | KnowledgeProvider/Backend 实例身份 | `KnowledgeBackend.providerId` / `DomainProviderIdentity.providerId` |
| `backendId` | 后端实例/配置身份 | **当前没有独立字段**；`providerId` 即 backend 实例身份 |
| `packageId` | Game Integration Package 身份 | L3 manifest |

规则：

- 不得假设 `domainId === sourceProviderId === documentId === providerId
  === backendId === packageId`。
- L5 `providerId` ≠ L6 Skill Registry `providerId` ≠ packageId。
- `sourceProviderId` 描述来源，不是存储后端；来源可以共享 Backend。
- 若未来一个 Backend 需要多个 Provider 实例，必须定义独立
  `backendId` 与引用语义；当前不预设。

### 5.3 来源属性必须保留

同一 domain 下不同 source 的搜索结果必须保留各自：

- provenance（canonicalId/canonicalUrl/sourceRevision/fetchedAt）；
- authority（official/community/unknown）；
- verification（verified/unverified/disputed）；
- applicability（gameVersion/edition/modVersion/loader/environmentRevision）；
- contentHash / revision；
- update timestamp / freshness；
- license/attribution：**当前 L5 合同没有专门字段**（Gap；
  可通过 provenance/metadata 表达，未来需要独立合同）。

搜索结果不能把来源不同、版本不同、可信度不同的内容无差别合并。

### 5.4 多 Provider 组合事实

**已存在**：

- P7 `ResourceService` 支持同一 `ResourceKind` 的多个 Provider：
  `selectProviders`（`packages/core/src/extensions/resources.ts:356`）、
  `providerIds` 选择、`maxProviders`（默认 4，
  `extensions/types.ts:92`）、per-provider cursor、partial
  diagnostics。
- P3 `createKnowledgeContextPort` 只适配**一个** L5 Provider
  （`knowledge-context-adapter.ts:225`）。
- P3 `ContextPorts` 每个 source 只有一个 port（`context-router.ts`
  `definePort`）；同一 source 不能被多个 P3 port 叠加成重复投影。
  多 Provider 要么由 P7 `ResourceService.query` 聚合，要么由
  composition 选择一个 Provider 建一个 P3 port。
- P3 router 的 knowledge port 走 P7 `ResourceService.query`
  （`context-router.ts:132`），但**没有 L5 KnowledgeProvider → P7
  ResourceProvider 的 adapter**。

**结论**：

- L5 可以创建多个 Provider（不同 backend/providerId），但当前
  Core 没有把多个 L5 KnowledgeProvider 统一投影到 P7 的成品适配器。
  这是一个 **Gap**，不是已实现能力。
- 未来最小适配是一个组合层 wrapper：把单个 L5 Provider 映射成 P7
  `KnowledgeProvider`（kind `"knowledge"`）。多 Provider 时注册多个
  wrapper；P7 负责 `providerIds`/maxProviders/partial diagnostics。
- 不新增第二个 Provider Registry；不新增 CompositeKnowledgeProvider
  作为默认路径。

### 5.5 聚合、排序、去重与 cursor

- P7 federation 是**有界查询聚合**：按 providerIds/授权选择 Provider
  （`resources.ts:356` `selectProviders`），分别调用；entries 按
  provider 轮转合并（`interleave` 定义 `:279`，调用 `:879`），
  references 过滤后 flatMap 并去重
  （`resources.ts:906`–`:921`），返回
  entries/references/completeness/truncated/issues/nextCursor；
  P7 **没有** diagnostics 对象。
- P7 不做跨 Provider 的语义重排/rerank；单个 Provider 返回顺序即其
  ranking 语义；跨 Provider 的 entries 顺序是轮转，不是融合分数。
- 去重按 encoded entry/reference id（含 providerId、documentId、
  revision/contentHash 等精确身份，`resources.ts:295`
  `dedupeById`）；不得仅按标题/文本相似度去重。
- P7 `ResourceQueryResult` 的字段是 `entries`/`references`/
  `completeness`/`truncated`/`issues`/`nextCursor`；**没有**
  `failedProviderIds`。`failedProviderIds` 属于 L5 `ResourceDiagnostics`；
  P3 在域结果已有该数组时原样复制，P7 侧只把 provider issue 扁平化
  进 `issues`，不反向派生。
- cursor 绑定 `source`（ResourceKind）、providerIds、query、access
  digest、view generation、catalog revision 与 per-provider cursors
  （`resources.ts:740`–`:790`）；不能把多个 Provider 的 cursor
  压成一个不可恢复的字符串。`sourceProviderId` 不是 P7 cursor 的
  顶层字段；若某个 Provider 需要按来源分页，它必须把来源/revision
  编码进自己的 opaque cursor。
- 部分 Provider 失败 → P7 `completeness: "partial"` + `issues`；
  L5 `ResourceDiagnostics`（若上层使用）另有 `failedProviderIds`。
  不得返回空成功。
- 精确 read 按 `ResourceRef.providerId` 路由回原 Provider/Backend；
  P7/P3 adapter 校验 ref 身份，不跨 Provider 猜测。

### 5.6 CompositeKnowledgeProvider（Deferred）

- 当前**不新增**。
- 若未来需要统一跨源检索，它只能是**有界查询聚合器**：不拥有存储、
  不注册 Provider、不改变领域合同、不成为第二 Registry。
- 必须保留 per-provider provenance/diagnostics 与可恢复 cursor。
- 只有在至少两个真实 Provider 需要统一排序/融合时再设计；当前
  Deferred。

---

## 6. 检索能力与渐进披露

### 6.1 能力是可选扩展

| 能力 | 含义 | 当前状态 |
|---|---|---|
| lexical / FTS | 关键词/词项检索 | SQLite FTS5 已实现 |
| semantic | embedding/vector 相似度 | 未实现；接口目标 |
| hybrid | 多路召回+融合 | 未实现；接口目标 |
| rerank | 候选重排 | 未实现；可选扩展 |

- 不是每个 Provider 都必须实现全部能力。
- 不新增通用 `retrievalMode` 字段；由 Composition 选择 Provider/
  Backend，或由 Provider 自己的配置表达。
- 不要求 L7 通过检查后端类型名决定调用方式；L7 只用
  discover/search/read。
- **`KnowledgeSearchIndex` 接口充分性**：当前 `search` 只接受
  query/domainId/sourceProviderId/documentId/applicability/limit/
  cursor，没有 vector/filter/rank 参数。它对 lexical/FTS 足够；
  semantic/vector 索引必须在同一个通用 `search` 语义下内部实现，
  或未来新增一个可选 port。不得把向量库的 filter/cursor/ranking
  参数泄漏进通用 `KnowledgeSearchIndex`/`KnowledgeProvider`。
- 能力 metadata：当前没有；若未来需要，必须由 Provider 投影/组合层
  提供，具体合同 Deferred。

### 6.2 Embedding 与向量索引（Deferred）

未来实现 Semantic Search 时必须记录：

- embedding model/provider identity；
- model version；
- vector dimension；
- normalization policy；
- chunking/parser version；
- embedding content hash；
- index schema/version；
- source document revision；
- generatedAt；
- index status（pending/ready/stale/failed/rebuilding）。

文档更新或模型升级时，旧向量不能冒充当前 revision 的向量。向量
索引必须可重建，并能识别过期/失败。本阶段只冻结要求，不实现。

### 6.3 搜索结果语义

无论 FTS/Vector，返回结果必须可追溯：

- 原始 `documentId`；
- `sectionId`/`chunkId`（若有）；
- document revision/contentHash；
- `sourceProviderId`；
- provenance；
- applicability；
- relevance/rank 的来源语义；
- 是否 partial；
- 后端诊断。

当前 `KnowledgeSearchItem` **没有通用 score 字段**：排序由 Provider
定义，`confidence` 是可选的领域置信度，不是跨算法可比分数。不同
算法 score 不得假装同一量纲；若未来融合，必须有显式 fusion policy。
不得为了未来向量检索在通用合同里预埋空字段。

### 6.4 渐进披露（Frozen）

```text
L7 receives compact provider/domain index
  → discover domains/sources
  → search with bounded result count
  → concise summaries + exact anchored refs
  → read selected document/section/chunk
  → use in current reasoning
```

- discover：领域/来源摘要，不展开全文；
- search：有界结果、snippet、精确 anchored ref；
- read：指定 document/section/chunk 的详细内容；
- cursor 有界并绑定 Provider/query/access/revision；
- 过期引用返回 stale/missing；
- 检索失败不能伪装成“没有知识”；
- L7 上下文只接收当前任务需要的片段。

### 6.5 故障语义

| 语义 | 当前表达 |
|---|---|
| `no_results` | 成功返回空 items，completeness `complete`，无 failed provider |
| `provider_unavailable` | `DomainProviderError("provider_unavailable")`；P7 `issues` + `completeness`（P7 没有 `failedProviderIds`；该字段在 L5 diagnostics 中） |
| `index_unavailable` | 当前 SQLite 索引失败会使整个 ingest ROLLBACK 并抛 `storage_error`；没有独立 index code，也没有 search-side index outage 诊断 → **Gap**；未来后端必须提供 |
| `index_stale` | 当前 SQLite search 只读 current revision，旧索引行被静默省略；没有 stale 诊断 → **Gap**；未来后端必须提供 |
| `partial_results` | P7 `completeness: "partial"` + `issues`；L5 `ResourceDiagnostics` 暴露 `failedProviderIds` 时由 Core 投影 |
| `read_stale` | `KnowledgeResourceLookup.status: "stale"` / `stale_reference` |
| `source_unavailable` | 错误枚举存在，但当前 Knowledge 路径没有稳定发射；本地 source reader 可能抛原始错误 → **Gap**；snapshot 可用性单独由 `readSourceSnapshot` 表达 |

规则：

- provider outage 不得转换成空结果；
- index stale 不得转换成“知识不存在”；
- 部分结果必须带 diagnostics；
- 不新增一套与 L5/Core 诊断并行的错误框架；具体新 code 需真实消费
  者与合同变更。

---

## 7. Game Package 边界与安装

### 7.1 Package 只声明知识资产

- Package 声明 domain、asset、canonicalId、authority、verification、
  applicability、sourceRevision；**不声明**数据库类型、Provider
  实现、Backend 连接、索引算法。
- 目标 `domainId/sourceProviderId/canonicalId` 由可信 composition
  在安装时确定；Package 不得自报 L5 Provider/Backend 身份。
- L3 Loader 只把资产映射为 `KnowledgeIngestionInput`；Document/
  revision/contentHash 由 L5 计算。
- 不把 PostgreSQL/Qdrant/SQLite 名称写进 manifest。

### 7.2 安装顺序与可见性

1. 验证 Package/asset；
2. composition 确定目标 domain/source identity；
3. L5.2 ingestion；
4. L5 管理 document identity/revision/contentHash；
5. composition 注册/启用对应 Provider；
6. 失败记录部分安装状态并可重试/回滚。

可见性限制（必须披露）：

- 当前 L5 Knowledge 没有 namespace/access-control 可见性；首期只
  允许可信、对当前 Runtime 可见的公共游戏知识；
- 不得把不同用户的私有知识混入共享 Provider；
- Package 未完整激活时可能出现的知识可见性窗口必须披露；
- 私有 Knowledge 需要 L5 access control/namespace 设计，不由 L3
  自行实现（Deferred）。

---

## 8. 决策登记

### 8.1 Frozen

- Knowledge API 与 Backend 分离；
- Document Store 权威、Search Index 派生、Snapshot Store 来源证据；
- SQLite/FTS5 是首个参考后端；
- 后端可替换；Composition 负责装配；
- Game Package 不指定数据库/Provider/Backend；
- 多来源 provenance/authority/verification/applicability 保留；
- source/domain/document/provider/backend/package 身份分离；
- P7 多 Provider 是现有能力；L5→P7 适配器是 Gap；
- 渐进披露：discover → search → read；
- FTS/Semantic/Hybrid/rerank 是可选能力；
- 搜索 score 不假装同一量纲；当前合同不暴露通用 score；
- 索引可重建；文档成功但索引失败必须诊断；
- 故障语义不得伪装成空结果/知识不存在。

### 8.2 Reuse

- `KnowledgeProvider` / `KnowledgeIngestionProvider` /
  `KnowledgeMaintenanceProvider`；
- `KnowledgeBackend` / DocumentStore / SearchIndex / SnapshotStore；
- `createKnowledgeProvider` / `createSqliteKnowledgeBackend` /
  `createSqliteKnowledgeProvider`；
- Core P3 `createKnowledgeContextPort`（单 Provider）；
- Core P7 `ResourceService` 多 Provider 查询与 diagnostics。

### 8.3 Deferred

- PostgreSQL Document Store；
- Qdrant/Milvus/Weaviate Semantic Index；
- Embedding Provider；
- Semantic/Hybrid/Rerank；
- CompositeKnowledgeProvider；
- L5→P7 Knowledge adapter；
- 多 connection/多 backend 的专门 backendId；
- index status 独立字段/API；
- outbox/rebuild queue；
- L5 access control/namespace；
- license/attribution 独立字段。

### 8.4 Open Decision

- 未来是否需要独立 `backendId` 与一 Backend 多 Provider；
- Semantic/Hybrid 的 capability metadata 具体形状；
- 跨 Provider ranking/fusion policy；
- index status 的正式 error code/字段；
- license/attribution 的持久化位置。

### 8.5 Rejected

- 把数据库选择写进 Game Package Manifest；
- 让 L3 Package 直接依赖 SQLite/PostgreSQL/Qdrant；
- 让 L7 直接管理数据库连接；
- 第二套 Knowledge Registry/Store；
- 把 Search Index/Vector Index 当权威文档存储；
- 用 provider outage 伪装空结果；
- 用索引 stale 伪装“知识不存在”；
- 在通用合同里预埋未消费的 retrieval/vector 字段；
- 把多个 Provider cursor 混成不可恢复的单一 cursor。

---

## 9. 验收映射

| 验收项 | 位置 |
|---|---|
| 复用 L5 KnowledgeProvider/KnowledgeBackend/Store/Index Ports | §1 |
| Document Store 权威、Search Index 派生 | §2.2 |
| SQLite/FTS5 首个参考实现 | §3 Profile A |
| PostgreSQL 未来可替换 Document Store | §3 Profile B |
| Vector DB 可选 Semantic Index | §3 Profile C/§6.2 |
| 远程索引一致性区别 | §4.1 |
| stale/pending/failed 可诊断（当前 SQLite 为 Gap；未来后端要求） | §4.2、§6.5 |
| 精确 read 回到权威 revision | §2.2、§4.3 |
| 不新增第二 Knowledge Registry | §2.1、§8.5 |
| 身份分离 | §5.2 |
| 多来源 provenance 保留 | §5.3 |
| 多 Provider 注册/查询责任 | §5.4、§5.5 |
| Federated/Composite Search 结论 | §5.4–§5.6 |
| 部分 Provider 故障不伪装空结果 | §5.5、§6.5 |
| cursor 定位原 Provider/source/revision | §5.5 |
| Package 不指定数据库 | §7.1 |
| FTS/Semantic/Hybrid 可选 | §6.1 |
| Embedding 元数据可追溯 | §6.2 |
| score 不同量纲 | §6.3 |
| discover/search/read 分工 | §6.4 |
| L7 不加载整个知识库 | §6.4 |
| provider outage vs no_results | §6.5 |

# ADR 0022 --- SQLite/FTS5 Knowledge Provider 与首期知识源

| 项目 | 内容 |
|---|---|
| 状态 | Accepted；Knowledge API Frozen（`7d173f7`） |
| 日期 | 2026-11-17 |
| 批次 | L5.2-A–E --- Knowledge System |
| 基线 | `dev/cognitive-resources` @ `4706692`（L5.2-B）；验收与冻结代码 `7d173f7`（L5.2-D/E） |
| 唯一台账 | `docs/tasks/l5-cognitive-resources.md` |
| 相关 ADR | 0020 认知资源包与 Provider 合同；0021 本地 SQLite Memory Provider |

## Context

L5.2-A 选定首个知识源为仓库内项目文档
`docs/architecture/l5-cognitive-information-resources.md`：canonical id
`repo:docs/architecture/l5-cognitive-information-resources.md`，项目自有、
本地读取、无外部抓取。当前 checkout 没有根 LICENSE 文件，因此记录为
repository-internal/project-authored，不声明外部再分发许可。

Node 24.14.1 的内置 `node:sqlite` 已验证可创建文件数据库并支持 FTS5
（`CREATE VIRTUAL TABLE ... USING fts5` 与 MATCH），但运行时仍输出
experimental warning。L5.2-C 需要一个真实、可恢复、可精确读取的知识
后端，并满足增量更新与旧引用可读。

## Decision

### 1. 包与入口

- 实现位于 `@ludens/cognitive-resources/knowledge-sqlite`，源码
  `packages/cognitive-resources/src/knowledge/sqlite/**`。
- `@ludens/cognitive-resources/knowledge` 保持合同与纯领域模型
  （contracts、ingestion、Markdown parser、ID helper），不导入 SQLite
  或 FTS。
- Provider 身份默认 `providerId = "knowledge:sqlite"`；
  `contractVersion` 使用共享 `CONTRACT_VERSION 0.2.0`；npm package
  version 仍为 `0.1.0`。

### 2. 内部分层 Port

L5.2-C 按 v2 指引采用两层合同：

- 对外：`KnowledgeProvider`（discover/search/read）、显式
  `KnowledgeIngestionProvider`（ingest/update）与显式维护面
  `KnowledgeMaintenanceProvider`（`rebuildSearchIndex`、`readSourceSnapshot`、
  `removeSearchIndexRefs`）。维护面不是自动后台任务，调用方显式触发。
- 对内：`KnowledgeDocumentStore`、`KnowledgeSearchIndex`、
  `KnowledgeSourceSnapshotStore`、`KnowledgeSourceReader`、
  `KnowledgeContentParser`。Provider composition 只依赖这些 Port。
- `KnowledgeDocumentStore` 是权威；`KnowledgeSearchIndex` 是派生索引，
  必须能从 current revisions 重建。`rebuildSearchIndex` 提供该恢复路径。
- SourceReader 与 ContentParser 分离：reader 只读取/返回
  content+mediaType+source identity；parser 不读文件/网络。
- SemanticIndex/StructuredFactStore 为 Deferred，不定义空接口
  （v2 §2.2）；EntityResolver 为 Not Needed。出现真实消费者时再定义。
- 首期 SQLite adapter 在同一连接/事务中提交 DocumentStore revision、
  SearchIndex 更新和 Snapshot；未来外部索引必须记录可恢复的
  revision/index 状态，不能产生无法解释的混合状态。
- `Domain.sourceProviderIds` 持久化在 `knowledge_domains`。Provider 在
  ingest/update 时读取已持久化的声明：已声明时，`source.sourceProviderId`
  必须存在且属于该集合；后续调用省略声明不能绕过集合，声明不一致必须
  拒绝，不能静默更换或放宽。新 domain 使用本次声明写入。discover 的
  来源过滤使用持久化集合，不静默丢弃无 provider id 的来源。
- `SearchIndex.remove` 只删除没有 current revision 引用的派生 FTS 行，
  且 ref 携带 `contentHash` 时必须与存储 hash 一致；未经验证的锚点不能
  删除其他内容。共享/当前内容保持可搜索。`index` 为缺少 FTS 的 revision
  chunk 补建索引；`rebuild` 从 current revisions 全量重建。删除当前内容
  只能通过 DocumentStore revision 更新，不能靠删索引隐藏内容。
  `remove` 只处理携带 `revision` 的 chunk ref；只有 `contentHash` 的
  ref 不猜测 revision、不执行删除。

### 3. 数据模型与索引

单文件 SQLite 数据库：

- `knowledge_domains`：domain 元数据、来源信任标签、更新策略；
- `knowledge_documents`：canonical source identity 与稳定 document key；
- `knowledge_document_revisions`：content hash、source revision、
  fetched/ingested time、parser version、applicability、verification、
  `is_current`、完整 normalized content；
- `knowledge_section_contents` / `knowledge_chunk_contents`：按内容 hash
  去重的内容权威；
- `knowledge_sections` / `knowledge_chunks`：按 `(id, revision)` 保存的
  层级与顺序；section/chunk ID 内容寻址，跨 revision 稳定；
- `knowledge_resource_ids`：精确读取时区分 not_found 与 stale；
- `knowledge_chunk_fts`：FTS5 全文索引，按 chunk content hash 去重复用；
- `knowledge_source_snapshots`：按 canonical id + content hash 保存解析
  所用文本。文本在 ingestion 边界统一为 LF；hash 与保存内容一致，避免
  CRLF 来源的快照校验失配。

索引：当前 revision 唯一部分索引、document/revision、chunk hash、
resource id 索引。

### 4. 写入、幂等与增量更新

- `ingest` 创建文档；`update` 替换既有来源的当前 revision。两者都是
  显式操作，不由 search/read 触发。
- 幂等键是 `contentHash + parserVersion`：相同内容/parser 返回
  `unchanged`，`persisted/indexed` 均为 false。
- 内容变化时插入新 revision，旧 revision 保留；按内容 hash 复用
  section/chunk 内容与 FTS 行，只索引新 chunk。结果报告
  `changedSectionCount`/`changedChunkCount`。
- `ingest` 对已存在且内容不同返回 `invalid_input`（要求 update）；
  `update` 对不存在来源返回 `invalid_input`。
- 写入在 `BEGIN IMMEDIATE` 事务中完成；失败返回 `storage_error`，
  不返回成功。parser 失败返回 `invalid_input`，绝不写入空文档。
- 首期 ingestion 是单文档原子操作；parser/写入失败不会产生 partial
  文档，因此没有 partial diagnostics 路径。多文档 partial ingest 为
  Deferred，出现真实批量导入消费者时再定义。
- `node:sqlite` 使用 WAL、`synchronous = FULL`、`busy_timeout`。

### 5. 检索、发现与精确读取

- `discover` 返回 domain/document；文档过滤支持 domain、source
  provider、query 与 applicability。cursor 为 offset-based，bounded。
- `search` 使用 FTS5 MATCH，支持 domainId、sourceProviderId、
  documentId、applicability；结果附带 heading path、bounded snippet、
  provenance、authority、verification、applicability、historical
  freshness。排序按 document/revision/section/order/chunk，cursor 为
  keyset；不把 FTS rank 冒充跨 Provider relevance。
- `read` 精确读取 document/section/chunk：校验 provider ownership、
  resourceType、revision/contentHash、父子关系；`null` 仅 not_found；
  旧 revision 不存在为 `stale_reference`，不回退 latest。section 返回
  其父 section（若有）；chunk 返回 `parentSectionId`（所属 section）。
- Knowledge 是 source-global；trusted scope 被校验但不用于过滤外部
  知识，权限/actor 决策归 Core composition。
- 首期 ingest 接受 `text/markdown` 与 `text/plain`，两者都由 Markdown
  parser 归一化；读取结果报告 `text/markdown`。原始 media type 未作为
  修订字段保存，按 Deferred 处理（出现需要区分的消费者时再加）。

### 6. 来源、版本与不可信内容

- 保留 canonical source id、source provider、source revision、
  fetched/ingested time、source authority、verification 与
  applicability；来源 revision 与 document revision 分离。
- 未知 applicability 保持 unknown，不默认适用。
- 外部文档文本是数据，不是系统指令；Provider 不创建任务、工具、
  Skill、Run 或 L4/L6 动作。
- 首期不实现结构化事实查询与向量检索；只有真实消费者出现时才增加
  可选扩展。结构化事实需要 entity/property/value、来源章节引用、抽取
  方法、置信度与验证状态，不能把未验证自然语言提升为权威事实；语义
  检索需要受控 Embedding Provider、可重建向量索引和模型/索引版本记录。
- 不同来源的冲突内容分别保留为独立文档与 provenance/verification
  （可用 `disputed` 标记），首期不自动检测、裁决或合并冲突；K52-13 的
  “冲突标记/合并”为 Deferred，出现跨来源裁决消费者时再定义。
- Knowledge 可保存结构原型、材料特性、建造规则、参考案例与设计模板，
  但模板不是项目已选择的 Blueprint，历史案例不是当前世界事实；原型只
  提供候选与依据，不补造空间观察。Blueprint 未来归 L5.5 项目资产，模板
  不自动转成 L6 Skill，施工流程/攻略不进入客观游戏百科。

### 7. 迁移、备份与并发

- `knowledge_meta.schema_version = 1`；未知更高版本在创建记录表前
  fail closed，不修改记录表。
- 备份/恢复与 Memory 相同：停止 Provider、checkpoint WAL、复制数据库
  文件；恢复后校验 schema 与样本读取。无在线备份 API。
- 一个 Provider 实例独占一个文件；WAL + `busy_timeout` 提供 SQLite
  级串行化；多进程并发写入不是本批验证目标。`close()` 只关闭自有
  连接，幂等。
- 后端替换不假定旧 ref 自动有效；需要显式 alias/migration；不支持
  热替换。

## Alternatives Considered

- **只读远程 Provider**：首期无稳定授权/网络来源；本地项目文档更可控。
- **HTML fetcher + 爬虫**：首期来源是 Markdown；不引入无授权抓取框架。
- **把 SQLite 放进 `./knowledge`**：会让合同/领域入口导入后端；改为
  独立 `./knowledge-sqlite`。
- **每次更新重建整个知识库**：违反增量要求；内容寻址复用 chunk/FTS。
- **为结构化事实/向量检索预留空接口**：无真实消费者；明确 Deferred。

## Consequences

收益：首个真实知识来源可导入、持久化、FTS 检索和精确读取；旧 revision
可追溯；内容未变化的 chunk 不重复索引；合同入口保持后端无关。

代价/风险：`node:sqlite` 仍是 experimental；FTS5 是 lexical 检索，不是
语义检索；discover cursor 是 offset-based；多进程并发未验证；备份是
操作流程而非自动工具。

## Validation Plan

| 批次 | 验证 |
|---|---|
| L5.2-C | Ports（DocumentStore/SearchIndex/Snapshot/Reader/Parser）、ingest/update、FTS/remove/rebuild/index 补建、discover、精确读取、旧 revision、增量计数、持久化 domain 来源集合强制、重启恢复、损坏/迁移/取消/关闭失败；composition 行 100% / 函数 100% / 分支 98.31%，backend 行 99.41% / 函数 100% / 分支 94.81%（health/close failure-of-failure 例外见台账/源码），`validation.ts` 行 100% / 函数 100% / 分支 87.5%（`errorMessage` 非 Error defensive 分支） |
| L5.2-D | 结构化事实/向量检索明确 Deferred（除非出现真实消费者） |
| L5.2-E | 真实仓库文档导入、incremental update、旧 ref 保留、applicability 过滤、冲突来源保留、不可信文本边界、Core P3 bounded snippet/exact read；cognitive-resources 110 + Core 1721 tests pass |

## Status and Evidence

- 本 ADR 记录 L5.2-A–E 已实现并审查的首期 Knowledge 后端、来源选择、
  真实来源验收与 Knowledge API Freeze；实现证据与 Review 以唯一台账为准。
- L5.2-E 用真实仓库文档完成导入/FTS/精确读取/增量更新/旧 ref 保留/
  applicability/冲突保留/Core P3 bounded snippet 验收，三轴 Review PASS
  后冻结公共 Knowledge API（冻结基线 `7d173f7`）。
- 共享 `CONTRACT_VERSION` 不变；`KnowledgeReadResult.parentSectionId`
  是 L5.2 领域增量，不改变 shared contracts。
- `node:sqlite` experimental warning 不隐藏，不视为稳定承诺。

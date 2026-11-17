# ADR 0021 --- 首个本地 SQLite Memory Provider

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（审计修复 `96cfc50`；R1--R3 复核 `63b8214`） |
| 日期 | 2026-11-17 |
| 批次 | L5.1-C --- Persistent SQLite Provider |
| 基线 | `dev/cognitive-resources` @ `0265674`（L5.1-B Complete） |
| 唯一台账 | `docs/tasks/l5-cognitive-resources.md` |
| 相关 ADR | 0020 认知资源包与 Provider 合同 |

## Context

L5.1-A 审计确认仓库没有 Hindsight SDK、客户端、配置或可访问服务；
`rg -i hindsight` 只命中设计/台账文档。Node 24.14.1 的内置
`node:sqlite` 已实测可创建文件数据库、事务、`DatabaseSync` 读写，并
支持 FTS5（探针成功，但运行时输出 experimental warning）。

L5.1 需要一个真实、可恢复的 Memory 后端，满足精确读取、scope 隔离、
幂等、重启恢复和失败不伪装成功。指引 §3.7 允许在 Hindsight 不可用时
选择一个明确的第一阶段本地后端，但要求以 ADR 说明数据格式、索引、
原子写入、备份/恢复、迁移、并发、scope 隔离和后端替换。

## Decision

### 1. 包与入口

- 实现位于 `@ludens/cognitive-resources/memory-sqlite`，源码
  `packages/cognitive-resources/src/memory/sqlite/**`。
- `@ludens/cognitive-resources/memory` 保持纯领域合同、解析器和
  idempotency helper，不导入 `node:sqlite`；需要持久化后端的消费者
  显式选择 `./memory-sqlite`。
- Provider 身份默认 `providerId = "memory:sqlite"`，可显式覆盖；
  `resourceType = "memory"`；`contractVersion` 使用共享
  `CONTRACT_VERSION 0.2.0`；npm package version 仍为 `0.1.0`。

### 2. 数据格式与索引

单文件 SQLite 数据库，由该 Provider 独占：

```text
memory_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)
memory_records(
  resource_id TEXT PRIMARY KEY,
  provider_id, resource_type, revision, content_hash,
  scope_key, scope_json, kind, claim, category, content,
  content_media_type, provenance_json, evidence_json,
  occurred_at INTEGER, recorded_at INTEGER,
  applicability_json, related_entity_ids_json, related_goal_ids_json,
  confidence_json, freshness_json, supersedes_json, derived_from_json,
  payload_hash, idempotency_key
)
```

- 复杂字段以固定 JSON 文本保存；读取时用共享 parser 严格校验，损坏
  fail closed 为 `storage_error`。
- 索引：主键 `resource_id`；唯一部分索引
  `(scope_key, idempotency_key) WHERE idempotency_key IS NOT NULL`；
  查询索引 `(scope_key, recorded_at DESC, resource_id)`。
- 记录 append-only；`supersedes`/`derived_from` 只保存本 Provider 的
  锚定 `MemoryExactRef`，旧记录按原 ref 保持可读。

### 3. 原子写入与确认

- 每个写入在 `BEGIN IMMEDIATE` 事务中执行；插入成功并 `COMMIT` 后才
  返回成功。插入/提交失败返回 `storage_error`，不返回空成功。
- `PRAGMA journal_mode = WAL`、`synchronous = FULL`、
  `busy_timeout = 5000`。
- 幂等键与 canonical payload hash 同事务写入；同 key 同 canonical
  payload 返回原 ref、原 `recordedAt`、`deduplicated: true`；不同
  payload 为 `invalid_input`。
- Provider 不把请求接受当作持久化完成；`recordedAt` 在提交后返回。

### 4. Scope 与精确读取

- trusted `context.scope` 权威；input/query scope 必须完全相等。共享
  scope 词汇没有层级，不推断“更窄”scope；跨 scope 写入/查询/读取
  显式失败或返回空结果集。
- 精确读取仅接受带 `revision` 和/或 `contentHash` 的
  `MemoryExactRef`；校验 providerId、resourceType、scope 和每个
  已提供锚点。not-found 为 `null`；锚点不符为 `stale_reference`；
  禁止静默读取 latest。

### 5. 迁移与恢复

- `memory_meta.schema_version` 当前为 `1`；打开时先检查 meta 表版本，
  再创建记录表。
- 未知更高版本 fail closed，返回不可重试 `storage_error`，不修改记录
  表、不静默降级。
- 后续迁移必须是显式、版本化、向前推进的步骤；每次迁移前备份，
  迁移失败保持旧版本可读；不得用“删除重建”替代迁移。
- 进程重启后重新打开同一文件即可恢复；幂等键、ref 和记录版本保持
  稳定。

### 6. 备份/恢复与并发

- 备份：停止写入并关闭 Provider，执行
  `PRAGMA wal_checkpoint(TRUNCATE)` 后复制数据库文件（以及仍存在的
  `-wal`/`-shm`），在副本上重新打开并校验 schema version 与样本读取。
  本批不提供在线备份 API。
- 恢复：Provider 关闭时用备份文件替换数据库；恢复后重新校验 schema
  和样本 ref。
- 并发：一个 Provider 实例独占一个数据库文件；WAL 与
  `busy_timeout` 提供 SQLite 级串行化，但多进程并发写入未作为本批
  验证目标。composition 负责同一文件的单实例生命周期。
- `close()` 只关闭自有连接，幂等；不关闭其他模块共享的客户端。

### 7. 后端替换

- `providerId` 跨重启/实现升级保持稳定；替换后端不假定旧
  `ResourceRef` 自动有效，必须显式 alias/mapping 或产生新引用。
- 不支持热替换；composition 先 deactivate/close，再注册替代
  Provider。旧 ref 在新后端不可读时报告 unavailable/stale，不静默
  指向新内容。

### 8. 检索与限制

- 首期检索：category、kind、claim、occurredAt 范围、provenance kind、
  freshness status、numeric minConfidence、related entity/goal（AND）
  和大小写不敏感子串匹配；bounded limit 1--100，keyset cursor，
  `truncated`/`nextCursor` 如实报告。
- 文本检索不是 FTS5/语义检索；不把后端分数冒充跨 Provider 可比较
  relevance。
- Summary 是完整 content 的机械截断（最多 500 code points），不是模型
  总结；完整记录只在 `read` 返回。
- 不自动写入 Observation/Transcript；`store` 是显式形成入口。
  consolidation/reflection/decay 在有真实消费者前不实现。
- `node:sqlite` 仍为 experimental；本 ADR 不承诺其上游 API 稳定，未来
  Node 变更可能要求调整 adapter。

### 9. 内部分层与可替换性（L5.1-F）

按 v2 指引的两层 Port 原则，公共 `MemoryProvider` 与 SQLite 细节之间
增加内部 Port：

- `MemoryStore`：权威写入/精确读取；执行 append-only、canonical 幂等、
  scope 与锚点校验。不负责生命周期。
- `MemoryRetriever`：store 上的派生检索，不是内容权威。
- `MemoryBackend`：组合 store/retriever 并拥有 health/close 生命周期，
  是 Provider composition 唯一依赖。
- Provider 只做公共输入验证、context/cancellation 检查与结果映射；
  不直接导入 `node:sqlite`、不持有 SQL。
- `MemoryIndex`、`ExperienceSource`、`Normalizer` 为 Not Needed；
  consolidation/reflection/archive 为 Deferred，不定义空接口
  （v2 §2.2）。出现真实消费者时再定义。
- `createMemoryProvider({ backend, providerId?, ownership? })` 把公共
  Provider 组合在已有 backend 上；身份取自 `backend.providerId`，显式值
  必须一致，`ownership: "caller"` 时 Provider 不关闭 backend；`createSqliteMemoryProvider` 只是构造默认 SQLite
  backend 的便捷入口。替换 backend 不改变公共方法或错误码。
- 读取（精确读取与 summary 检索）在解码记录时都会重算 canonical payload
  hash（兼容 provider 分配与 caller 提供的 `recordedAt`）并与存储
  `content_hash` 比较；内容列被篡改但 hash 未改时 fail closed 为
  `storage_error`。
- `store`/`read`/`retrieve` 在异步 backend 返回后再次检查取消；已取消
  的调用不向上层报告成功。`store` 若在 backend 已提交后才被取消仍返回
  `cancelled`，调用方可使用幂等键安全重试。
- 公共合同、入口、错误码和结果类型不变；替换后端不得改变旧 ref 的
  语义。

## Alternatives Considered

- **等待 Hindsight**：仓库无 SDK/配置/可访问环境；会阻塞 L5.1，拒绝。
- **进程内 Map 或 JSONL 追加日志**：Map 不满足重启恢复；JSONL 可行但
  需要自行实现并发、索引和损坏恢复，SQLite 已提供事务与索引，选择
  SQLite。
- **引入原生 SQLite 依赖**：增加构建/平台负担；Node 内置已验证，拒绝。
- **把 Provider 放进 `./memory` 合同入口**：会让合同表面导入后端和
  `node:sqlite`，与合同纯度冲突；改为独立 `./memory-sqlite`。
- **在线备份/迁移工具**：本批无真实运维消费者；记录操作步骤，后置。

## Consequences

收益：L5.1 拥有真实、可恢复的 Memory 后端；合同入口保持后端无关；
精确读取、幂等和 scope 隔离有可执行证据；未来可替换 Hindsight 或其他
Provider。

代价与风险：SQLite 是单文件、单实例写入模型；`node:sqlite` 仍是
experimental；文本检索能力有限；迁移/备份目前是操作流程而非自动化
工具；多进程并发写入未验证。

## Validation Plan

| 批次 | 验证 |
|---|---|
| L5.1-C | provider 合同测试、重启恢复、幂等跨重启、agent/world/session/project/adapter/global scope 隔离、精确读取失败分类、分页/摘要、损坏/迁移/竞态失败、取消与关闭、provider 分配 recordedAt；行 99.13% / 函数 100% / 分支 95.29%（3 个 defensive 分支例外见台账与源码注释） |
| L5.1-F | 内部 Port 合同测试：store/retriever 直接调用、not_found/stale/permission、幂等 replay、游标校验、损坏 applicability、生命周期；backend 行 98.65% / 分支 98.30% / 函数 100%，composition provider 行 100% / 分支 99.45% / 函数 100%，applicability/shared 100%（health/close failure-of-failure 例外） |
| L5.1-D/E | 显式形成入口、P3 只投影 summary、无自动行动 |
| L5.2 | 独立实现；不依赖 Memory 内部文件 |

## Status and Evidence

- 本 ADR 记录 L5.1-C 已实现并审查的本地后端决定；实现证据与 Review
  记录以唯一台账 `docs/tasks/l5-cognitive-resources.md` 为准。
- 共享 `CONTRACT_VERSION` 不变；本 ADR 不改变 `./memory` 合同类型。
- `node:sqlite` 的 experimental warning 不隐藏，不视为稳定承诺。

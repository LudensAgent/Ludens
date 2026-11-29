# ADR 0023 --- World Model 所有权、状态语义与首期实现

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（W0 基线审计与 W1--W5 实现完成；首期范围内验收） |
| 日期 | 2026-11-17 |
| 批次 | L5.3 --- World Model |
| 基线 | `dev/cognitive-resources` @ `7339c5a`（L5.2 Final Freeze） |
| 唯一台账 | `docs/tasks/l5-cognitive-resources.md` |
| 相关 ADR | 0020 认知资源包与 Provider 合同；0021 本地 SQLite Memory Provider；0022 SQLite/FTS5 Knowledge Provider |

## Context

L5.3 要维护 Agent 当前所知的世界状态，并让状态随观察、事件和执行证据
持续更新。当前仓库的基线事实：

- 仓库没有游戏 Adapter 包、VoxelMap、SpatialFactsPort 或原生实体表；
  `packages/` 只有 `capabilities`、`core`、`cognitive-resources`。
- P5 的 `GameSignal`/`MindEvent` 只有 `summary` 与不进入 Prompt 的
  `payload`；它不是一个结构化世界属性合同。
- L4 公开 `ExecutionSnapshot`/`ExternalExecutionEvent` 等执行状态与
  `resultRefs`，它们是 reported/execution evidence，不是环境真值。
- Core P3 已存在 `WorldStatePort.getCurrentState(ContextPortSearchRequest)`；
  Core P7 已存在 `ResourceProviderIdentity<"worldState">` 与
  `WorldModelProvider.getCurrentState(ResourceSearchRequest, call)`，但没有
  任何 L5 World 实现或注册。
- Shared `CONTRACT_VERSION` 为 `0.2.0`；默认 Provider domain parser 只接受
  `memory` / `knowledge`，已有 `parseDomainProviderIdentityFor(expectedDomain)`
  供可信 composition 显式绑定新域。
- Shared `ResourceScope` 已包含 `world`/`agent`/`session`；`Freshness`、
  `Confidence`、`Provenance`、`EvidenceRef`、`ResourceDiagnostics` 可直接复用。

因此 L5.3 不能复制 Adapter 权威数据，也不能把 P5 的任意 payload 或 L4 的
计划/请求当成世界事实。首期必须有明确的 Observation 输入合同，并把持久化
限制在 L5.3 自己的接纳事实、当前投影、修订与变化历史。

## Decision

### 1. 所有权与边界

| 数据/职责 | 权威所有者 | L5.3 首期行为 |
|---|---|---|
| 原始世界事实、原生实体 ID、坐标、库存、区块、体素 | Adapter / 环境后端（当前仓库未提供） | 只保存显式接入的 assertion、来源、时间和 `nativeRef`；不复制地图/库存 |
| 事件通知与唤醒 | P5 Event | 不作为结构化事实来源；首期不接受 `MindEvent`/`GameSignal` 的 payload |
| 执行结果/Activity Receipt | L4 Execution Runtime | 只通过显式 ingest 接入，保留 `reported`/`execution_result` 语义；不把计划或请求当成成功事实 |
| Agent 经历 | L5.1 Memory | 只引用精确 `ResourceRef`；不复制 Memory 内容，不把历史经历当当前事实 |
| 外部规则/资料 | L5.2 Knowledge | 只引用；不用规则覆盖当前观察 |
| 当前已知状态、来源协调、时效、冲突、变化、有界投影 | L5.3 World Model | 本 ADR 定义 |
| 空间几何、拓扑、房间/区域推理 | L5.4 Spatial Cognition | L5.3 只保存 `locationRef`/原生空间引用；不做空间引擎 |

L5.3 不调用 L4/L6，不创建 Skill、任务、Run、执行请求或上下文注入；
L7 保留查询选择、注入、推理与授权权。

### 2. 世界与实体身份

- `WorldIdentity` 包含稳定 `worldId`、必需 `adapterId`、可选
  `generation`/`gameId`/`edition`/`environmentRevision`。显示名称和坐标
  不能作为身份。
- 公开输入中省略 `generation` 时，Provider 规范化为 `"default"`；所有
  存储事实都带具体 generation。世界重置/回档必须使用新 generation，新旧
  generation 的当前状态与历史相互隔离。
- `WorldEntityRef` / `WorldObjectRef` 使用 `kind` 判别、`worldId`、
  `generation`、稳定领域 ID 与可选 `nativeRef: ResourceRef`。实体 ID 只在
  一个 `worldId + generation` 内稳定。
- 首期不做视觉重识别或自动 alias/merge。Adapter ID 不稳定或不可确认时，
  调用方使用 observation-scoped 实体 ID，并保留 `nativeRef`；身份不确定
  时不与旧实体合并。Alias/merge 记录为 Deferred。
- 所有引用必须与 `WorldIdentity` 一致；跨 World 或跨 generation 的 subject
  在接入时被拒绝。

### 3. Observation 与事实接纳

- 输入单位是显式 `WorldObservationBatch`，由可信 composition（Adapter
  bridge、L4 bridge 或测试消费者）构造。首期不启动常驻 P5 订阅器。
- 每次 accepted observation 保留：`observationId`、world/subject/property、
  typed value、`origin`、`observedAt`/`assertedAt`/`recordedAt`、`source`
  provenance、`evidenceRefs`、`sourceRevision`/`sourceSequence`、
  `confidence`、`applicability`、`idempotencyKey`，以及 derived 的规则/
  输入证据。
- `origin` 与 provenance 必须一致：
  `observed` -> `direct_observation`；`reported` ->
  `adapter_report`/`execution_result`；`derived` ->
  `system_generated`/`structured_extraction` 且必须带 derivation；
  `inferred` -> `model_inference`。`unknown` 不是 origin，而是 knowledge
  state。
- 每条 observation 必须带 `source.sourceId`。`observed` 的 sourceId 必须
  等于 batch world 的 `adapterId`；可信 composition 可再提供
  `trustedSourceIds` allowlist，拒绝集合外来源。缺失来源、来源冒充
  Adapter 或集合外来源都产生 per-item rejected diagnostics。
- L4 execution evidence 的映射必须声明 `effect: "occurred" |
  "did_not_occur"`；`failed`/`cancelled` 结果不能声明 `occurred`。
  `completed` 且 `occurred` 仍只是 `reported`，不能当作 observed。
- 事实接纳依次执行：输入验证 -> world/scope/subject 一致性 -> 幂等性 ->
  来源顺序 -> supersede/retract -> 冲突/投影 -> revision/change 持久化。
- 幂等键优先使用 `observationId`/`idempotencyKey`；同键同语义 payload 返回
  duplicate，同键不同 payload 拒绝。不得仅用 `{entity, property, value}`
  哈希判断重复。
- 同一来源使用显式 `sourceSequence`（非负整数）排序；没有 sequence 时，
  只有同一来源同时提供可比较的 `observedAt`/`assertedAt` 才比较时间。跨
  来源不伪造全局顺序；值不同则保留 assertion 并进入 conflict。
- 迟到 assertion 保留为历史证据但不覆盖当前投影；显式
  `supersedesObservationId` 或 retraction 只改变被指向 assertion 的 active
  状态，不删除历史。
- 批量接入有明确上限和逐项结果；单条无效产生 per-item rejected/
  diagnostics，不把部分成功报告为 complete。存储失败使整批失败，不返回
  成功。

### 4. 当前状态、时效与冲突

- Current State 是对 active assertions 的有界投影，权威性属于 L5 认知
  投影，不是环境真值。
- `WorldKnowledgeState` 区分 `known` / `unknown` / `stale` / `conflict` /
  `unavailable`；`unknown` 不写成 false，`stale` 保留 last known。
- `Freshness`、`origin`、`knowledge status`、`confidence` 是独立维度：
  - `Freshness` 按 provider 配置的 property/origin policy 在查询时计算；
  - 首期不引入全局 TTL，不因过期就推断反面；
  - `confidence` 不代替 freshness/authority。
- 同一 `(scope, world, generation, subject, property)` 下的 active
  assertions 若存在不同值，投影为 `conflict` 并保留各来源 assertion、
  时间、provenance 与证据。`WorldFactAssertionRef` 保留 sourceKind/
  sourceId/sourceRevision/sourceSequence/applicability/confidence 与
  evidence，便于解释冲突；没有明确来源优先级配置时不做无证据裁决。
- 同源顺序：优先显式 `sourceSequence`；否则仅在相同时间维度
  （observedAt 对 observedAt，或 assertedAt 对 assertedAt）内比较；跨维度
  不伪造顺序，退回 World Model 接收顺序。迟到判断对照已接受历史
  （包括已撤回/已 supersede 的 assertion），不只看当前 active 记录。
- source cursor 只在该 batch 没有 rejected、且所有 observation 已处理/持久化
  后推进；全 duplicate/全 late 的 batch 也可推进，但不得越过 rejected
  observation。
- 首期 Provider 接受 `world`/`agent`/`session` scope；scope 由可信调用
  上下文注入。Observation 存储在其调用 scope；查询只返回完全匹配 scope
  的状态，不把 agent/session 私有推断泄露为 world fact。

### 5. Revision、历史与变化

- revision 按 `(worldId, generation, scope)` 分区推进；revision token 是
  不透明字符串 `r<n>`，只在该分区内可比。
- 一个 batch 内只对实际变化推进一次 revision；change event 记录
  `before`/`after` knowledge state、evidence、时间与 revision。
- 首期记录：entity discovered、property changed、conflict introduced/
  resolved、assertion retracted/superseded。`stale` 在查询时计算；首期不
  启动后台 stale 事件生成器。
- 历史读取通过 change events 反向重建指定 revision；目标 revision 早于
  保留历史时返回 partial diagnostics，不把 current 伪装成历史。
- 不记录每个 Tick 的全量差异；同一 batch 对同一 key 的多次变化聚合为
  一个 change event，保留 batch 内首末时间与全部证据引用。

### 6. 持久化与恢复

- 首期选择 SQLite（`node:sqlite`，与 L5.1/L5.2 一致），作为独立入口
  `@ludens/cognitive-resources/world-sqlite`；`./world` 保持合同与纯领域
  逻辑，不导入 SQLite。
- 权威表：accepted observations（接收时追加，含 idempotency 与来源
  sequence）、current projection、change events、partition revisions、
  source cursors。索引不作为权威；首期没有独立派生查询索引。
- 事务边界覆盖 assertion 接受、projection/change/revision 更新；存储失败
  回滚并返回 `storage_error`。重启后恢复 current state、revision、
  changes 与 idempotency。重复或缺失行的写入错误是非 retryable 的
  `storage_error`；瞬时存储失败才是 retryable。
- schema version 存在 meta 表并在建表前校验；未知/更高版本 fail closed。
  当前只有 v1，没有更早 schema 的迁移路径；迁移回滚测试在出现真实 v2 时
  再建立。
- SQLite worker 默认每 200 次成功写入清理历史，每分区保留最近 20,000 个
  change 和 5,000 个 revision。早于 revision 保留线的 inactive observation
  随之清理，其 ID、幂等键及来源排序记录也会过期。清理保留 active
  observations、current projection、分区 revision 和 source cursors。
  `getChanges` 返回仍保留的事件，`getAtRevision` 对无法重建的 revision
  返回 revision unavailable。保留线在重启后仍然有效。
- 新建文件启用 SQLite incremental auto-vacuum。worker 每轮最多回收
  256 页。既有文件沿用原有 vacuum 模式，释放的页可供后续写入复用。
  启动不会执行全量 VACUUM。
- 持久化记录通过 World 合同 parser 重新校验，并与索引列（partition、
  subject、property、sort key、status、revision number 等）交叉核对。JSON
  损坏或列不一致时返回非 retryable `storage_error`，不把损坏行当作
  current state。
- `close()` 拒绝新操作并等待已接受事务；已接受事务的结果不伪装为失败。
  `close()` 本身不设超时以避免放弃已接受的原子写入；已接受的事务由
  下述时长上限约束。并发 `close()` 返回同一个完成结果。
- 每个写事务在 commit checkpoint 应用 `maxTransactionDurationMs`
  （默认 15000 ms）上限。事务体不中途中断（调用方可能继续使用事务
  句柄，强制中止会产生未定义写入）；超限时整体回滚并返回 retryable
  `storage_error`。
- SQLite 使用单连接串行写事务、WAL 与 `synchronous=FULL`；设置
  `busy_timeout=5000` 仅防止瞬时锁立即失败，不支持多进程写入。需要多
  进程时必须先建立权威的跨进程串行化方案。
- 首期无常驻订阅、内部队列或后台 Worker；显式 `ingest` 的 batch 上限就是
  backpressure。若有常驻来源接入，必须先证明不阻塞 P5/Adapter/L4 热路径。

### 7. 查询与 Core 投影

- L5.3 对外 `WorldModelProvider extends DomainProvider<"world">`，提供
  `ingest`、`getCurrent`、`getEntity`、`getChanges`、`getUnknowns`、
  `getAtRevision`。只公开有真实消费者/可明确有界的操作。
- 查询必须有 limit/byte budget/cursor；结果返回 summary、精确
  `ResourceRef`、revision、provenance/evidence、freshness/confidence、
  completeness/truncated/issues 与 next cursor。
- Core P3 使用 `WorldStatePort.getCurrentState` 投影 bounded summary 与
  selected facts 到 `ContextEntry`；不创建 Active Context、任务或 Run。
  P3 适配器只用既有端口，不复制 Context Engine。
- Core P7 复用既有 `ResourceService`/`MaterializedResourceProvider` 通路；
  `worldState` kind 已存在。P7 wrapper 只用于显式资源访问，不成为第二个
  P3 source。每个 P3 source 只有一个生产者。
- P3 的自由文本 query 只作为有界 lexical filter（subject/entity ID、
  property key、summary），不承诺语义检索；检索到的内容是否注入由 L7
  决定。
- W5 实现：`createWorldStateContextPort`（P3）与
  `createWorldStateResourceProvider`（P7），位于
  `@ludens/core/extensions`。world identity、fact scope 与 actor 由
  composition 绑定；模型只能提供 trim 后的 lexical query、limit 和 P7
  cursor，`hints` 被忽略。超长 query 由 domain parser 以 `invalid_input`
  拒绝，适配器不静默截断文本。
- 投影：`type=state`、`source=world`，content 是最多 512 字符的状态摘要，
  精确 `ResourceRef` 放在 metadata；known 映射 freshness，stale/unknown/
  unavailable/conflict 不投影为 current，冲突不选胜者。P3 没有 cursor
  续页；P7 透传 provider cursor。首期不新增 P7 read 或 P3 read 方法，
  因为既有接口没有该操作且没有真实消费者；精确读取仍由显式
  `getEntity`/`getAtRevision` 消费。
- 同一 world/provider 只能组合 P3 直连 port 或经 `ResourceService` 的
  P7 provider 之一，避免同一事实成为两个 P3 source。两个适配器都不
  ingest、不创建任务/Run/Skill/L4 execution。

### 8. 首期明确 Deferred

- 真实游戏 Adapter/SpatialFactsPort E2E（当前仓库没有 Adapter）。
- 视觉/跨来源实体重识别、自动 alias/merge/split。
- 来源优先级配置、复杂贝叶斯融合、自动冲突裁决。
- 常驻 P5/Adapter 订阅、长驻队列、后台 Worker、自动 resync。
- source gap 检测与手动 resync：`sourceSequence` 只用于同源排序，合同不
  保证连续；`source cursor` 是不透明 checkpoint。没有真实 Adapter 声明
  缺口/连续性语义时，按数值差猜测会产生假缺口，因此 W4 只持久化 cursor
  与 replay 幂等，检测与 resync 推迟到真实 Adapter 接入并在 Adapter 合同
  中定义缺口信号。
- 高频变化跨 batch 聚合、历史压缩/保留策略、后台 stale 事件生成器：
  首期没有常驻订阅，显式 batch 已界定单次变化量；压缩或保留会丢弃已接受
  证据，需要先有真实消费者、可验证的保留规则与恢复语义，否则会伪造完整
  历史。
- 独立查询索引、图数据库、向量检索、空间几何/拓扑。
- 从 L4 计划/请求推导成功事实；任何自动行动或上下文注入。
- schema v1 之前的迁移路径。
- `not_observed` / `out_of_scope` / lost-sight 的完整 change-kind 与 unknown
  reason 语义：W3 只落地 `never_observed` unknown reason 与
  `freshness_window_exceeded` stale reason；完整 change-kind 语义仍未实现。
  首期不因对象离开观察范围推断 destroyed/despawned。
- `worldRevisionToken`/`worldRevisionNumber` 是 Provider 内部编码；公共
  API Freeze 时应收敛到内部 seam，不让消费者解码 revision。

### 9. 首期实现边界（非 Deferred）

以下行为已实现，需与 §8 的未实现项区分：

- W3 查询在 bounded post-filter（`MAX_SCAN_PAGES` + limit/byte/cursor）中
  应用 `locationRefs` / `freshness`。SQLite store 支持 subject/property/
  text/origin/status 的 SQL 下推，并用 `limit + 1` lookahead 只有在确实
  还有匹配项时才返回 cursor；in-memory store 保持等价语义但不做
  push-down。公开 `getCurrent` 目前只下推 subject/property/text/origin，
  `status` 与 `freshness` 在查询层完成 freshness 计算后 post-filter，避免
  把 stored `known` 在变成 `stale` 前错误过滤；`locationRefs` 同样由查询
  层处理。W1 的 Provider 不能因此扩大结果上限。
- 批量事务最大时长与 SQLite 长事务取消边界已在 §6 定义
  （commit checkpoint + `maxTransactionDurationMs`）；W2 的 in-memory
  事务保持 O(batch) 且可取消，不声明 wall-clock 上限。

## Alternatives Considered

- 仅内存 store：拒绝。无法满足重启恢复、source cursor 与失败语义；保留
  in-memory adapter 作为合同测试和差异校验。
- 每次启动从 accepted observations 重建 projection：拒绝作为首期默认。
  可重建，但每次重启为 O(history)，且 change/revision 仍需持久化；W4
  选择持久化 projection，保留 accepted facts 作为权威并支持重建未来索引。
- 规范化多表事实模型（subject/property/value 关系表）：拒绝作为 v1。
  属性是游戏无关的 typed key/value，固定 schema 会把游戏语义带入核心；
  v1 使用 canonical JSON + 索引列，保留迁移空间。
- 用数值 `sourceSequence` 自动检测缺口：拒绝。合同不保证 sequence 连续，
  会把合法稀疏序列误报为缺口；缺口语义留给真实 Adapter 的 cursor 合同。
- 让 P7 wrapper 成为第二个 P3 source：拒绝。同一 world/provider 只组合
  一条通路，避免同一事实重复检索/注入。

## Consequences

- 首期 World Model 是一个有界认知投影，不是全知世界副本；Adapter 缺席
  时，真实端到端验收只能记录为 repository-native integration，并明确
  标注不是真实游戏 Adapter E2E。
- `CONTRACT_VERSION` 保持 `0.2.0`；World 类型留在 `world/`，通过
  `parseDomainProviderIdentityFor<"world">` 绑定，不扩大默认
  `PROVIDER_DOMAINS` 闭集。
- 世界重置必须显式换 generation；省略 generation 的历史调用不会自动读取
  新 generation 的状态。
- 冲突、unknown、stale 会以显式状态返回，消费者必须处理，不能只读 value。

## Validation

- 代码提交：W1 `01984de`、W2 `0d15d06`、W3 `78474f6`、W4 `c9b2b06`、
  W5 `2e8785a`、cross-game evidence `bcddf04`、design cleanup `9f4009b`。
- 每批按 `AGENTS.md` 执行定向测试、typecheck 与 `code-review`；W1--W5
  的 Standards/Spec 双轴最终均 PASS（含 W4 R2、W5 R1/R2 delta 复审）。
- `codebase-design`：PASS（W1 公共合同面与 W5 Core 边界）。唯一 blocking
  项是未使用的 `WorldStore.listTrackedSubjects`；已在 `9f4009b` 移除，
  public barrel 收窄为输入 parser，read-transaction 成本写入 ports 接口，
  delta 复审 PASS。
- 测试：cognitive-resources 260 pass；core 1729 pass；capabilities 96 pass；
  三个 workspace 的 `tsc --noEmit` 通过。
- 最终验收覆盖台账 W53-01--W53-40；W53-28、W53-30、W53-40 与跨 batch
  聚合显式 Deferred，真实 Adapter E2E 未被声称完成。

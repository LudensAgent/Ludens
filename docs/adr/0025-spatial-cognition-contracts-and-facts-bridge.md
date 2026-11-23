# ADR 0025 — L5.4 Spatial Cognition Contracts, SpatialFactsPort and Facts Bridge

| 项目 | 内容 |
|---|---|
| 状态 | `Proposed`（L5.4-S1 实施完成后提交架构审阅） |
| 日期 | 2026-11-18 |
| 目标分支 | `dev/cognitive-resources` |
| 基线 | `00ab589d4542de82f442817e026b9b981f58df1a` |
| 上游 | ADR 0020（L5 包与 Provider 合同）、ADR 0023（World Model）、ADR 0024（L3 环境身份） |
| 依据 | `docs/architecture/l5-cognitive-information-resources.md` 第 11 章；`docs/architecture/l5-spatial-cognition.md`（V3 附录 A）；L5.4 实施指引 S1 |
| 影响范围 | 新增 `@ludens/cognitive-resources/spatial`；Core 新增 `spatial-facts-bridge.ts`；不修改 L5.1–L5.3 冻结 API |

---

## 1. Context

L5 已有 Memory、Knowledge 与 World Model，但没有跨游戏空间认知合同：

- 没有只读 `SpatialFactsPort`，无法统一读取 2D、分层、高度场、3D 体素、原生几何与纯拓扑事实；
- 没有独立的 Space / Frame / Representation 身份，容易把 `worldId`、`generation`、
  `sourceEpoch`、Adapter dimension 混为一谈；
- 没有区分已观察空、未知、未保存、未驻留、读取失败与预算截断的结果语义；
- 地图事实由 Adapter/原生后端拥有，L5 不得建立第二份可独立写入的地图。

L3 文档已冻结环境身份与信任边界（ADR 0024），但**没有现成公共 `SpatialFactsPort`
TypeScript API**。真实 Adapter 的缺席不阻塞 L5.4；本 ADR 定义 L5 消费侧端口与映射，
用合同 Fake 与逐节静态后端核对验证，不声称真实 Adapter E2E。

## 2. Decision

### 2.1 所有权与依赖方向

- Adapter/原生空间后端拥有合法观察得到的原始空间事实、坐标定义、存储/驻留与版本。
- L5.4 只读这些事实，按任务组织几何/拓扑/组织/解释视图；不维护第二份地图。
- Core Composition / Bridge 负责 L3 身份校验、可信 Scope/Actor 绑定与原生结果映射。
- L3 Adapter 不 import `@ludens/cognitive-resources` 内部类型；L5.4 不 import
  Core、L6、L4 或 Adapter SDK。
- 不新增共享 Adapter Contract Package；当前只增加 Core 内部窄桥接。

### 2.2 Space / Frame / Representation

- `SpatialScope` 显式携带 `worldId`、`generation`、`spaceId`、`representation`、
  `frameRef`、`sourceProviderId`、`sourceEpoch` 与可选 L3 身份字段。
- `SpatialFrame` 支持 `metric-2d`、`metric-3d` 与 `topology`。2D 帧不生成第三轴；
  拓扑帧不接受虚构坐标；`Vec3` 不是所有表示的必需字段。
- 分层空间通过多个独立 Space 与显式 `transition-link` 组合，不因平面坐标相同而合并。
- Frame revision 是不透明 token；精度/误差由后端声明，不由 L5 推断。
- 跨 Frame 计算必须引用 `SpatialFrameTransformRef`（target frame、transform、
  rigid/affine/non-rigid/unknown、revision、accuracy）；没有变换时 L5 不计算距离、
  相交或包含，也不把未知变换伪装成精确欧氏转换。

### 2.3 身份规则

- `worldKey`、`worldId`、`generation`、`environmentBindingId`、`adapterId`、
  `packageId`、`sourceId`、`sourceEpoch` 分别建模，不自动推导。
- 可信绑定使用 `SpatialWorldBinding`；缺省 generation 在生产组合中 fail closed。
  只有显式 `allowDefaultGeneration` 的测试配置允许 `"default"`。
- `sourceEpoch` 与 `generation` 独立比较；epoch 轮换不代表世界重置，迟到 epoch
  不会使新投影自动有效。
- 组合层派生 `environmentBindingId`；L5.4 只消费并校验，不负责生成。
- `SpatialWorldBinding`/`SpatialScope` 保留 `worldKey`、`gameId`、`sourceId`，并在
  可信绑定中与 `worldId`、`sourceEpoch` 一起严格比较；任一可选身份字段在绑定中
  声明时，请求 scope 不得省略或改写。
- Core `SectionedVoxelSource` 自报 `worldId`/`generation`/`worldKey`/`sourceId`，
  桥接在 describe/read/validate/subscribe 前逐项核对，避免"配置断言"代替后端身份。
- 生产 generation 缺省/`"default"` fail closed；测试必须显式标记
  `allowDefaultGeneration`。

### 2.4 SpatialFactsPort

只读端口包含：

- `describe`：能力、限制、表示、Frame 与订阅支持；
- `readWindow`：按 2D/3D 边界、拓扑种子与跳数、或对象引用读取有界快照；
- `validateRefs`：`unchanged` / `changed` / `unavailable` / `unverifiable`；
- `subscribeChanges?`：只做轻量 dirty 标记，不运行分析或模型。

结果元素状态区分 `empty`、`occupied`、`present`（拓扑节点）、`unknown`、
`not-resident`、`unreadable`、`unscanned` 与 `partial`。Coverage 分别计数，
并记录缺口原因；存在未观察/未驻留/不可读缺口时 `complete=false`，
`readExtent` 不声称已完整读取。端口不返回 live Section/typed array，不跨
`await` 持有后端引用。

`fields` 是能力选择，不是提示：后端只返回已声明字段；请求未声明字段必须返回
`unsupported_operation`，不得静默给出 occupancy 或其他替代结果。当前首期体素
桥接声明 `occupancy`、`material`，不声明 `surface`。

### 2.5 有界读取与取消

- `SpatialWorkLimits` 覆盖元素、分区、图节点/边、关系候选、快照/临时/结果字节、
  模型调用与剩余时间；解析器另设单轴范围上限与拓扑跳数上限。
- 元素状态 `unknown` 是已观察结果中的一个覆盖状态（"此处未观察/被遮挡"），
  不是读取缺口；它不单独使 `complete=false`。分区缺失、未驻留、不可读或
  预算截断才是读取缺口，必须进入 `gaps` 并使 `complete=false`。
- Core/L5 Bridge 复核范围与字节，限制并发和排队；队列满返回 `provider_degraded`。
- 取消与超时映射为 L5.0 `cancelled`/`timeout`。取消会立即拒绝调用方并释放准入槽；
  它不声称已经停止忽略 signal 的后端，该后端仍受 `timeoutMs` 约束。
- 快照在 Lease 内同步复制，Lease 在分析前释放；提交投影前重新验证依赖版本。
  `SectionedVoxelSource` 接收 `leaseMs` 上限，必须在该期限内释放或声明无法满足。
- `validateRefs` 结果必须对应请求的 epoch 与依赖身份；后端返回其他 epoch/依赖
  视为 `provider_invalid_result`，不得把过期证据当作当前有效。
- L5 facts bridge 不持有长期缓存、Worker 或地图句柄，因此没有自己的 `close`；
  唯一可关闭对象是 change subscription。Core 体素桥接的 Lease 在 `finally` 中
  释放。S2 引入缓存/调度后必须增加 `close`/`closing` 并释放队列与临时资源。

### 2.6 Core 桥接与原生体素源

Core `spatial-facts-bridge.ts` 提供：

- `mapL3SpatialWorldBinding` / `mapL3SpatialScope`：可信 L3 身份到 L5 Scope 的映射；
- `SectionedVoxelSource` 与 `createSectionedVoxelSpatialFactsPort`：通用分节体素桥接。
  桥接计算有界 Section + halo、获取短期 Lease、同步复制、释放 Lease，并把
  `resident` / `not_resident` / `unreadable` / 缺失 Section 分别映射为明确状态，
  不把未驻留当未知世界，也不把缺失当空气。

具体 Minecraft Adapter 实现 `SectionedVoxelSource`；该实现不在 L5 通用包内。
后端仓库位于 `D:\Repos\curio-minecraft-3d-memory`，实际 `HEAD =
2fab1c7ee98191a2f81a7a19a138ddec7f9681f3`，工作区干净，与实施指引静态核对基线
一致。S1 仅做静态合同核对（`sectionAt` 返回副本、`sectionRef` 不得跨
`await`/写入持有、`subscribeChanges` 同步投递、`beginSession()` 注释与函数体
差异），未运行后端测试、未接实机、未声称真实 Adapter E2E 或性能验收。

### 2.7 不引入的能力

- 不建立第二 Event Bus、Context Engine、ResourceService、Extension Host、Tool Registry；
- 不注册 L6 游戏 Skill；不调用 L4；不选择目标、不生成动作队列；
- 不实现房间/要塞/功能区识别、Blueprint、ConstructionPlan、材料预算或施工依赖；
- 不把空间查询注册为 LLM Tool；L7 通过少量语义入口渐进披露。

### 2.8 S1-A 现有合同映射

| L5.4 概念 | 现有类型/来源 | 处理 |
|---|---|---|
| ResourceRef / Scope / Evidence / Provenance / Freshness | L5.0 Shared Contracts | 复用；空间字段不进入 shared |
| Provider identity / lifecycle / health / error | L5.0 Domain Provider | 复用；spatial 使用受控 domain 参数，不扩展默认闭集 |
| World / generation | L5.3 `WorldIdentity` + L3 身份 | 显式映射；不由 L5 派生或规范化缺省 generation |
| Environment binding / source epoch | L3 Composition / ADR 0024 | 可信注入；L5 只验证；`sourceEpoch ≠ generation` |
| WorldKey / gameId / sourceId | L3 身份 | 保留为独立字段，与 worldId/epoch 严格比较 |
| Spatial Scope / Space / Frame / Representation | L5.4 新领域合同 | 新增，不放入 shared；Frame 支持 2D/3D/拓扑与显式 transform |
| Geometry / Topology / Organization / Interpretation | L5.4 输出合同 | 新增视图类型；S1 只冻结形状，不实现算法 |
| SpatialFactsPort / coverage / capabilities | L5.4 消费端口 | 新增窄只读 Port；能力声明而非布尔开关 |
| Sectioned voxel source | Core bridge seam | 新增通用体素桥接；具体 Adapter 实现该 seam |
| P3 / P7 | Core 既有接口 | 复用，不重建；S4 再接 Context/Resource 投影 |

## 3. Alternatives

| 方案 | 否决原因 |
|---|---|
| 在 L5 内直接读取 Minecraft VoxelMap/SDK | 违反跨游戏边界与依赖方向；L5 将绑定具体游戏 |
| 为每个 Adapter 新建共享 Contract Package | 当前只有一个真实后端与一个消费者，证据不足；ADR 0024 明确暂不新增 |
| 用统一 `Vec3` 表达所有表示 | 2D 会虚构第三轴，拓扑会被迫伪造坐标 |
| 由 L5 自动派生 worldId/generation/environmentBindingId | 违反 L3 可信身份规则，可能跨世界污染 |
| 把未驻留/未观察当作 `unknown` 空气 | 会把访问问题伪装为几何结论 |
| 先交付不失效的快速原型，S3 再补一致性 | 会产生过期肯定结论，违反 S2 一致性要求 |

## 4. Consequences

- 正面：跨表示合同、明确证据状态、有界读取与可替换桥接；L5.4 可在无真实
  Adapter 时推进，并由 Core 完成可信身份映射。
- 代价：Bridge 需要维护准入、超时与输出校验；后端必须实现窄端口而非暴露内部对象。
- 限制：真实 Minecraft Adapter、VLM、S2–S4 几何/组织/解释能力尚未实现；
  当前证据等级为 Contract / Fake / Core sectioned-voxel fixture。
- `beginSession()` 的注释与函数体行为差异（注释称旧会话证据变 STALE，函数体只切换
  当前 session）已静态核对；L5.4 不依赖注释假定全域失效，使用 sourceEpoch、版本与
  显式依赖验证。若未来需要后端改动，单列窄兼容变更与合同测试。
- S1 fixture 已锁定 load/unload、恢复后可读、Section 版本变化、source epoch
  轮换与迟到 epoch 拒绝；具体后端的 reconnect、restore、TTL、`markStale`、
  pending effect 语义需要真实 Adapter 才可锁定，S1 明确 Deferred，不用注释或
  Fake 冒充实机行为。

## 5. Validation

- `npm run typecheck`（四个 workspace）通过。
- `npm test --workspace @ludens/cognitive-resources`：286 tests pass。
- `npm test --workspace @ludens/core`：1823 tests pass。
- 新增 spatial 模块覆盖率（S1 提交前最后一次测得值，完整明细见唯一台账）：
  contracts 100/100/100；identity 100/100/100；validation 100/97.59/100；
  facts bridge 100/98.04/100；Core spatial-facts-bridge 100/96.53/100。
  新模块无未覆盖行或函数；未覆盖分支仅为防御性错误映射与可选字段分支。
- 依赖 fence 覆盖新增 `./spatial` 导出；L5 仍无 Core/L6/Adapter SDK 依赖。
- L5.4 S1 Review：R1 两轴 CHANGES REQUESTED；R2 Standards 要求修复重复
  dependency-kind、provider 输出 diagnostics/capability 错误分类、change 来源、
  bounds frameRef；Spec R2 要求补齐 truncation gap；R3 两轴 PASS，无剩余阻塞。
  详细返修记录见唯一台账。

## 6. Deferred / Open

- 真实 Minecraft Adapter 的 `SectionedVoxelSource` 实现与 E2E：Deferred。
- 视觉/VLM 证据：Deferred（S4）。
- S2 几何/拓扑内核、S3 增量身份与历史、S4 领域解释：Not Started。
- ADR 状态保持 `Proposed`；接受决定归架构负责人，不由实施 Agent 自行改为 Accepted。

## 7. V2 Revision — General Spatial Cognition

L5.4 was revised from a spatial-store-oriented S1 into a
representation-aware cognition layer. The V1 S1 commit remains in history;
the V2 implementation is a forward migration, not a rewrite.

### 7.1 Decisions added in V2

- **Ownership:** L5.4 owns bounded analysis snapshots, reconstructable
  projections, explicit semantic entities and evidence-backed assessments.
  Raw maps, voxels/tiles, object geometry, partitions, residency, checkpoints
  and their persistence stay with the Adapter/native backend.
- **Facts contract:** `SpatialReadTarget` is a discriminated
  metric-window/topology-neighborhood/object query. Pure topology and object
  reads do not require an AABB. Representation-specific optional facts
  (`height`, `bounds`, `nativeRef`, `nativeKind`) are not a universal geometry
  model.
- **Direction:** connection direction is taken only from an explicit
  `connectionDirection`; free-form `direction` text and conditions are never
  parsed into forward/backward/bidirectional.
- **Analyzers:** Grid2D, Layered (2D/3D/topology subspaces), Heightfield,
  Voxel3D, NativeGeometry and Topology have separate entry points. There is no
  Grid-first/Voxel-first conversion. Heightfield never infers underground
  space; native geometry is never rasterised; layered spaces connect only by
  explicit transitions.
- **Unknown/coverage:** unknown cells and unresolved/ambiguous partition
  interfaces become unknown seams and force `undetermined`; window edges are
  not walls. Empty-but-supported views are not capability gaps.
- **Organization/identity:** organization is task-driven and evidence-based;
  backend partitions are not semantic units. Semantic entities are created
  only by explicit registration, with merge/split history, bounded aliases and
  compaction.
- **Invalidation/cache:** opaque dependency tokens, coalesced dirty tickets,
  bounded overflow with a coarse generation, active dependency revalidation,
  and a cache key that includes representation, query, algorithm version and
  work limits. Cached projections are derived results, never authority.
- **History:** comparison uses stored projections and reports `unavailable`
  rather than substituting current content.
- **Interpretation:** `interpret` requires an explicit L5.2 archetype source;
  deterministic matching returns supported/hypothesis/contradicted/
  undetermined, keeps unobserved features and information needs, and makes
  zero model calls. Visual evidence is an optional seam; no provider ships.
- **Core:** P3 `spatial` and P7 `spatial` sources reuse the existing Context
  Engine and ResourceService. One producer per source is required. They project
  a bounded summary plus an exact ref and never choose goals or actions.

### 7.2 Migration evidence

- V1 S1 contracts were retained where they already satisfied V2 (identity,
  read-only port, bounded bridge, projections/entities/assessments, opaque
  dependency tokens) and adapted where representation-specific facts or
  direction semantics were missing.
- V1 S2 working-tree analysis was migrated: the bounded grid traversal became
  an internal kernel for Grid2D/Voxel3D/Layered; topology became its own
  analyzer; selection became representation + query based; the provider now
  builds only derived projections and enforces budgets.
- New S3/S4 modules (organization, identity, invalidation, comparison,
  interpretation) are additive. L5.1–L5.3 frozen APIs were not changed.

### 7.3 Validation and evidence levels

- Typecheck: capabilities, cognitive-resources, core, execution.
- Tests: cognitive-resources and core suites pass; spatial-specific tests
  cover cross-representation behavior, budgets, unknown seams, cache keys,
  invalidation, identity lifecycle, compare and interpretation.
- Evidence levels are recorded separately in the task ledger:
  Contract/Fake, offline fixture, native backend, real Adapter, online game,
  performance. No real Adapter E2E or VLM provider is claimed.
- Review: mandatory `code-review` Standards/Spec rounds with fixes; findings
  and final results are recorded in the task ledger.

### 7.4 Deferred

- Concrete Minecraft/real-game Adapter and E2E.
- Real VLM/vision provider and frame-bound visual evidence.
- L5.5 Cognitive Core / Blueprint / ConstructionPlan.
- Any global connectivity proof that requires a larger read than the bounded
  sparse relation structure can provide.

### 7.5 Post-freeze audit amendments (2026-11-18)

The external audit of `a264511` reopened V2 with CHANGES REQUESTED. The
architecture was kept; the following contracts and evidence rules were
tightened before re-freezing.

- **One operation budget:** `SpatialDescribeQuery` and
  `SpatialValidateRefsQuery` accept an optional caller `timeoutMs`; the bridge
  clamps it downward to its default. Description, read, validation, cache-hit
  revalidation, inspect and Knowledge lookup all consume the remaining
  operation budget. A reanalysis after an async Knowledge lookup does not
  restart the budget.
- **Identity:** native objects are identified by `nativeRef`, not by backend
  partition; partitions remain evidence. Cross-space interfaces resolve the
  target Space first and never match a same-named local partition or form a
  self-loop. Absent/unavailable observations never become present topology or
  extent measurements.
- **Negative dependencies:** backend unknown-range gaps are included in the
  dependency set so a negative conclusion is invalidated when new facts enter
  the gap. Version-less ranges and synthesized `window:` edges are omitted by
  id/version; they are analysis boundaries, not backend-verifiable tokens.
- **Post-Knowledge evidence:** `interpret` revalidates the projection after the
  Knowledge await, distinguishes `changed` (version conflict) from
  `unverifiable`, rehashes the final semantic page into a new immutable exact
  ref, and merges interpretation/Knowledge partial reasons before caching.
  Exact `read`/`inspect` preserve the same completeness claim.
- **Budgets and refs:** result and cache byte limits omit oversized payloads
  instead of only labelling them; comparison honors requested
  revision/contentHash; registry merge checks world/generation and split
  validates every part before mutating.
- **Evidence of review:** the mandatory `code-review` Standards/Spec axes,
  specialized `codebase-design`, and the round-by-round findings are recorded
  in `docs/tasks/l5-cognitive-resources.md`.

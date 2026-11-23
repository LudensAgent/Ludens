# ADR 0026 — L5.5 General Cognitive Core, Asset Store and Progressive Disclosure

| 项目 | 内容 |
|---|---|
| 状态 | `Proposed`（L5.5 S5 实施完成后提交架构审阅） |
| 日期 | 2026-11-18 |
| 目标分支 | `dev/cognitive-resources` |
| 基线 | `14daeb3`（L5.5 S4） |
| 上游 | ADR 0020（L5 包与 Provider 合同）、ADR 0025（L5.4 空间认知） |
| 依据 | `ops/cognitive-resources/ludens-l5-5-general-cognitive-core-implementation-guide-zh.md`；AGENTS.md |
| 影响范围 | 新增 `@ludens/cognitive-resources/cognition`、Blueprint 扩展合同与 Core P3/P7 cognitive adapters；不修改 L5.1–L5.4 冻结 API |

---

## 1. Context

L5.1–L5.4 已提供 Memory、Knowledge、World Model 与 Spatial Cognition，但缺少
跨游戏的一般认知组织层：

- 没有通用 Project，无法把 Agent 选择的目标与里程碑、依赖、约束、阻塞和进度分开记录；
- 没有 Plan / Design / Blueprint 的独立记录与不可变版本，设计容易与执行队列混淆；
- 没有施工分解合同，材料/能力缺口与预算截断无法被结构化表达；
- 没有 expected/observed/difference 的 Assessment，执行完成容易被误当成目标达成；
- 没有只读资产存储与渐进披露接缝，L7 只能序列化完整对象，成本与泄露风险高。

这些能力属于认知组织，不属于 L4 执行、L6 技能或 L7 目标系统。真实游戏由 Adapter
提供观察与原子动作；L5.5 只保存 Agent 选择的项目、方案、目标态与评估证据。

## 2. Decision

### 2.1 Cognitive Module Architecture

- L5.5 使用显式 Registry，状态为
  `registered → available → activated → evaluated → released/failed`。
  模块不会被自动激活，也不会因为注册就参与每次分析。
- `evaluated` 是 inactive 状态，必须显式 `retain()` 才恢复参与后续分析。
- 每个模块声明版本、用途与可选能力；Registry 只运行调用方显式选择的模块。
- Context Contribution 返回 `summary + findings + references + followUp`，
  Evaluation 返回状态与 findings，均不返回完整项目/蓝图/任务。
- Registry 统一使用 L5.0 `ResourceDiagnostics`/`ResourceIssue`；截断映射为
  `completeness=partial`、`truncated=true`，不伪装成 complete。
- 模块不得选择目标、替换目标、追加资源开销或启动 L4/L6 操作。失败与阻塞作为
  证据返回，由 Agent 决定下一步。

### 2.2 Goal / Project / Plan Separation

- Goal 属于 L7/Agent，L5.5 不提供 Goal 存储、Goal 选择或 Goal 优先级系统。
- Project 记录 Agent 选择的意图、生命周期、里程碑、依赖、约束、阻塞与进度；
  状态迁移有显式表，`completed`、`reached`、`resolved` 和非零进度必须有新证据。
- Plan 是候选工作组织，包含 assumptions、activities、依赖与先决条件；
  它不是授权、不是执行队列，也不保证顺序执行。
- DesignStudy 是不可变快照，比较多个 alternative 的 requirement coverage、
  tradeoff、risk 与 estimate；不自动排序、不选出“最佳方案”。
- Blueprint 是版本化的目标态设计资产，可引用空间投影、Knowledge 与证据；
  它不复制 voxel/tile 地图，不断言目标已存在。
- ConstructionPlan 由调用方提供 phase/task 分解；L5.5 只校验依赖、按
  criticality 汇总材料/能力缺口、标记阻塞与截断，不生成攻略或调度执行。
- Assessment 用 expected/observed/difference/evidence/confidence 比较目标与观察；
  status 由 checks 聚合，调用方不能伪造 `complete`。PlanAttempt 记录已完成的尝试，
  `completed`/`partial` 必须有 outcome evidence。
- 增量 replanning 复用 `revisePlan`/`reviseConstructionPlan`：旧 revision 保留，
  Assessment 只标记 `affectedTaskIds`，由 Agent 决定是否重规划。

### 2.3 Blueprint as Versioned Design Asset

- Blueprint 使用 append-only 线性 revision 链；修订产生新 revision，并保留旧
  revision 供精确引用。
- Plan 的 `designRef`/`blueprintRef`、Project 的 `currentPlanRef` 以及
  ConstructionPlan 的 `blueprintRef` 必须携带 `resourceType` + `revision`；
  禁止 latest 隐式漂移。
- 表示法跨游戏：2D、layered、voxel-3D、continuous-3D、native geometry 与
  topology。游戏特定方块列表属于具体 representation extension，不进入通用合同。
- 目标 bounds、组件、关系与验证条件可以引用空间/知识事实，但不能把观察几何
  当作已实现目标。

### 2.4 Construction Planning Boundary

- 输入只接受调用方提供的 phases/tasks/prerequisites/resource facts；L5.5 不决定
  先建地基还是先建屋顶。
- 材料需求按 `required`/`optional` 分组；只有 required shortage > 0 成为 blocker，
  optional shortage 进入 estimate 但不替 Agent 做取舍。
- 未知资源、未知单位与冲突事实保持 unknown，不按 0 或可用处理。
- 接受 `maxTasks` 上限；截断必须返回非空 `droppedTaskIds` 与
  `{taskId, prerequisiteId, counterpartTaskId}`，受影响任务进入 blocked，
  诊断必须为 `partial`。
- 派生聚合有界（256）；超限拒绝并要求拆分计划，而不是输出超出解析上限的资产。
- diagnostics 的 `partial` 表示信息或 budget 不完整：planner unknowns/unsupported
  非空、或资源 estimate 仍含 unknown 时为 partial；`truncated` 仍只表示 budget
  截断，二者不混用。
- Domain planning 扩展只提出 work items、prerequisites、expected effects、
  material/capability requirements、validation、assumptions、unknowns 与
  unsupported conditions；generic core 负责校验、依赖解析、candidate ordering
  与 revision 生成。核心不包含“地基→墙→屋顶”等通用攻略，依赖必须来自
  Domain Planner/Knowledge/明确约束。
- `candidateOrder` 是依赖一致的候选分析顺序，不是执行队列；budget 截断仍按
  声明顺序保留，candidate order 不改变保留集合。`candidateRank` 只影响候选排序。
- `replanConstructionPlan` 保留未受影响任务，替换或删除受影响任务（仅当没有
  保留任务依赖它）、追加新 revision、记录 affected/dependent tasks；旧
  revision 不变，不自动替换 L4 运行中的授权。plan 级 constraints/validation/
  assumptions/unknowns/unsupported/evidence 必须显式提供，缺失即拒绝，避免
  局部重规划静默清空先前 unknown。
  `analyzeConstructionImpact` 只标记 blueprint 变化的受影响的 target/dependent，
  不自动 replan 或切换 blueprint；是否采用新计划由 L7 决定。
- ExpectedEffect 的 `targetComponentId` 只在提供 blueprint 内容的输入边界校验，
  `validationId` 只对 owning task 的 validation conditions 校验；与 task target
  的现有校验范围一致。impact 使用 effect target 标记受影响任务。
- L5.5 只表达 capability 名称与约束，不解析/注册/创建 Skill，不 import L6
  Registry；capability descriptor snapshot 由组合层只读提供。

### 2.5 Asset Store and Read-Only Provider

- `CognitiveAssetStore` 是内聚接缝：`put` 通过各模块严格解析器校验资产，
  保存不可变快照；不删除、不覆盖旧 revision。
- 项目按 `p<updatedAt>`、plan/blueprint/construction 按 `currentRevisionId`、
  design 按 opaque `revision`、assessment 按 `a<createdAt>`、attempt 按
  `t<completedAt>` 派生精确 `ResourceRef`。
- 读取区分 `exact` 与显式 `latest`；exact 必须命中存储 revision，不能静默回退。
- `put` 对相同 ref + 相同内容幂等；相同 ref 但内容不同直接拒绝，避免同一
  revision label 的旧 ref 静默解析到新内容。
- 查询返回每个资产最新快照的有界 summary（标题/摘要/status/projectId/
  updatedAt/证据引用），旧 revision 仍可 exact 读取；支持类型、项目、文本过滤
  与 cursor 分页；不返回完整资产。
- `Assessment` 与 `PlanAttempt` 可带可选 `projectId` 用于 scope 查询；store 还会在
  目标 plan/blueprint/construction 已存储时推导项目关联，并校验调用方提供的值。目标未存储
  时关联保持调用方声明、未经校验；未提供 `projectId` 的资产不进入 project scope，
  保持可见性诚实。
- summary `status` 使用 `{kind, value}` 判别式，区分 project/plan/assessment/
  attempt 状态；construction 的 `completeness` 作为诊断文本，不伪装成成功状态。
- Store 的 get/query 接受可信 `ResourceScope`：global 为受托全局视图；project 按
  projectId；agent/world/session/adapter 按项目 `scope.resourceScope` 精确匹配；
  归属无法确定时非 global fail closed。项目内 plan/blueprint/construction/project
  精确引用在目标已存储时校验同项目；未存储/外部目标保持未验证。
- 材料聚合对同一 resource+criticality 的未知数量做顺序无关合并；未知继续传播到
  ResourceEstimate，已知数量仅作为下界（混合单位时不虚构下界）。
- P7 详情超过 `maxReadChars` 时返回合法 JSON 部分结果（truncated/assetType/
  总长度/可选 preview），不返回非法 JSON 片段。
- 支持 snapshot/restore：恢复时重新解析资产并校验 ref/type/provider，损坏快照
  直接拒绝。`maxSnapshots` 限制无界增长。
- `createCognitiveAssetProvider` 只读：composition 提供可信 `ResourceScope`，
  query 不能扩大 scope；project scope 读取其他项目资产返回 `null`。
- P3 `createCognitiveContextPort` 只输出 summary entry + 精确 ref + 读取标识；
  P7 `createCognitiveResourceProvider` 复用既有 ResourceService，并提供可选
  `read` 做显式展开。两者注册其一，避免同一来源重复生产。
- `summary + findings + references + followUp` 的完整渐进披露由 S1 Registry 的
  CognitiveContextContribution 承担；asset provider 额外提供 `summary +
  references + exact read identity`。P3/P7 的 ContextEntry 没有 findings/
  followUp 字段，因此这里不另造并行通道；exact read 即 next useful operation。

### 2.6 Blueprint Core and Extension Architecture (V3-B2)

Blueprint Core 只拥有 identity、project ownership、immutable revision、intent、
components、relations、constraints、validation requirements、provenance/evidence、
representation/domain descriptor、compatibility 与 validation result。核心不解释
具体领域组件/规则，不生成布局、不选择方案、不执行动作。

- 表示扩展：新增 `kind:"extension"` envelope，携带稳定 `extensionId`、
  `schemaId`、`schemaRevision`、可选 `frameRef` 与带 revision/contentHash 锚点的
  `contentRef`。六种内建表示保持兼容；未知 kind 仍拒绝。未安装扩展时允许安全
  保存不透明 envelope，但不得声称已理解或验证。
- 领域扩展：revision 可声明 `domainExtension: {domainId, schemaRevision}`；
  核心只保存并参与 registry 解析。领域 descriptor 可声明 capabilities、
  limitations、applicability（game/rules 版本）、source、requires 与 description；
  domain 身份不使用 `schemaId`。
- 扩展注册：`BlueprintExtensionRegistry` 解析 exact/compatible/unsupported；
  descriptor 的 `requires` 形成可递归检查的依赖，缺失依赖即 unsupported。
  版本比较使用不透明 revision，不解析 semver，不自动迁移。
- 验证扩展：分层 envelope/representation/domain/context/feasibility；同一
  requirement 可按层注册 validator。`envelope` 表示扩展自身的 payload envelope
  结构（核心 parser 之外），context/feasibility validator 可由可信组合注入只读
  端口；`applicability` 是描述性元数据，经 validation context 提供给 validator，
  核心不自动判定游戏/规则版本匹配。缺少 validator 返回 unsupported，绝不默认
  通过；findings 非空为 invalid。validator 是纯分析/校验，不能写 World Model、
  修改 Blueprint 或触发动作。
- Layered：component 必须有 `levelRef` 且指向当前 revision 的 level；非 layered
  禁止 levelRef；跨层关系用 relation 显式表达，不按 bounds 猜测。旧数据缺少
  levelRef 时拒绝，迁移必须显式产生新 revision/记录。每层不同表示/Frame 的转换
  仍属于扩展 payload；核心只表达 level 身份，扩展必须显式声明转换，不能由核心猜测。
- 细化程度：revision 可声明 `detailLevel`（conceptual/layout/detailed/
  implementation-specific）；粗略设计不会因缺少逐对象坐标被核心判为无效，但
  不能伪装成可直接施工的精确蓝图。
- 版本绑定：Project 可保存精确 `currentBlueprintRef`，并通过
  `setCurrentBlueprintRef` 显式更新；Plan/ConstructionPlan 使用精确
  `blueprintRef`；新 Blueprint revision 不热替换旧计划；旧 revision 不可读时
  报 unavailable，不回退 latest。

### 2.7 Cognitive Invocation (V3-B3)

三条路径职责分开：

| 路径 | 职责 |
|---|---|
| P3 Context | 小型认知摘要，不运行完整认知任务 |
| P7 Resource | 按精确 ref 读取已保存资产，不触发昂贵计算 |
| Cognitive Invocation | 显式调用已注册模块执行一次受限任务 |

- `createCognitiveInvocationPort` 只接受闭集 operation：`context`、`evaluate`、
  `reflect`、`event`；拒绝任意字符串 invoke/payload。
- 调用方可指定 module id 与可选精确版本；未注册、版本不匹配直接拒绝；
  模块必须处于 activated（registry 状态机），registered/available 不会运行。
- trusted scope/actor 由 Core Composition 注入；请求不能覆盖。模块端口由组合层
  在构造时绑定，invocation 不传任意资源端口或授权。
- budget/signal 透传；registry 负责 deadline、候选/任务/时间预算与取消。同一
  invocation port 串行化调用，避免同一模块并发共享任务互相取消；取消一个调用
  不取消其他调用。
- 结果返回 operation、结构化聚合 result 与诚实 status（complete/partial/
  unsupported/unavailable）；timeout 以 partial + budget_exhausted 诊断表达；
  模块异常/非法输出为 partial + issue，不伪装完成。
- `handleEvent` 只接受可信规范化事件，事件分发使用 registry 预算；不允许
  每个动作自动触发 Reflection。Reflection 是显式调用，只能产出 findings/
  references；写入 L5.1 Memory 仍走既有策略，Trait/preference 不能直接改 L7 目标。
- 不创建第二 AgentLoop、Tool Registry 或自动模块工具；P3/P7 不隐式调用 Registry。
- 资源端口/引用由组合层在构造模块时绑定；第一版 invocation 不提供逐调用
  allowlist。模块必须自行遵守绑定端口。
- 取消是协作式的：模块必须响应 signal；不响应 signal 的工作无法被强制终止，
  其结果会被丢弃。队列等待与执行共享同一 deadline 预算。
- Core 提供并测试该 seam；仓库内尚无 L7 Runtime composition 调用点，接入 L7
  属于后续集成，不改变本批次合同。**B3 明确按“seam + Core consumer tests”收尾**，
  不伪造 production call site。
- 第一版 invocation 不接受任意输入资源 ref；模块通过组合层绑定的只读端口访问
  L5.1–L5.4，并在结果中以 unavailable/unsupported 报告不可用输入。逐调用
  allowlist 与 stale-ref 预检属于后续集成，不在本批次伪造。

### 2.8 Economic Cognition P1–P7 (V3-B4)

经济认知是分析能力，不是自动经济控制器。所有结果都是候选/证据，不能采集、消费、
交易、分配或修改目标。

- P1 Resource Economy：`ResourceAssetSnapshot` 分离 observed/accessible/
  reserved/committed/estimated/unknown；available 仅由已知 accessible 减去
  reserved+committed 得出，未知不当作 0，committed 不当作可用。估值只返回
  cost factors（acquisition/consumption/scarcity）与 known/unknown factor ids，
  不给隐藏总分。
- P4 Opportunity Cost：候选成本、时间、风险、空间与 displaces 逐项比较；
  资源/时间差异仅在已知同单位时计算，否则 unknown；不排序、不选出最佳。
- P2 Stock Policy：Agent 显式创建/修订的储备意图，revision chain + evidence；
  gap 可产生 reminder，但不触发采集/分配。
- P3 Project Planning：复用既有 CognitiveProject/ResourceRequirement；commitment 使用
  经济域 `ProjectCommitment` 输入（不是第二套项目系统）；
  分析覆盖/短缺/未知与储备冲突，返回 projectStatus 但从不修改。
- P5 Economic Memory：只生成 `MemoryWriteInput` 候选（experience），区分事实、
  理由与 hypothesis；不调用 Memory store、不改写历史。估值修正通过新 factor/
  evidence 表达。
- P6 Personal Projects：候选 → Agent/L7 显式 accept/dismiss/defer；接受后仍由
  调用方创建普通 Project；不建立第二项目系统。
- P7 Behavioral Traits：多情境、独立证据的 candidate；parser 对 create/revise
  同样强制至少两条独立支持证据、至少两个 context，外部约束不得作为支持；保留
  counter-evidence、context 与 revision；不自动 active、不改目标/权限/动作。
- P1 availability 可选 `now`/`staleAfterMs` 标记 stale；两者必须同时提供且为
  有限非负数。P2/P3 当前不消费 stale，如未来影响储备/项目判断需显式接入。
- 通过 fixture 验证 P1/P4/P2/P3/P5/P6/P7 的独立结果与 P3+P2、P1+P5 组合；
  未声称每次查询同时激活七个模块。无任何 action/queue/gather API。

### 2.9 Environment & Infrastructure Cognition (V3-B5)

设施认知是功能/运行语义资产，不是地图、World Model 或 Construction Planning。

- Facility identity 与 SpatialEntity 分离：Facility 引用 0..N 个空间实体；identity
  必须有 recognition evidence，未确认时保持 candidate，不按距离/名称合并。
- Structure 只保存组件/功能关系/空间引用/观察状态与未知组件 kind；具体 kind 来自
  Domain Extension/Knowledge，不硬编码游戏方块。两次观察的差异由
  `compareFacilityStructures` 生成派生 `FacilityStructureChange`（新增/移除/状态
  变化/未知 kind），不修改任一结构，也要求 current `asOf` 不早于 previous。
- Operational / Production / Maintenance 状态分离，并由证据聚合：
  unknown/stale/degraded/blocked/damaged 不混淆；蓝图完整度或执行成功回执不能
  直接证明运行正常。`stale` 是 operational status 本身，不再另设布尔标志；
  显式标记 `stale` 的 observation 与过期时间戳一样按 stale 证据处理。
- Staleness 参数 `now`/`staleAfterMs` 必须成对出现且为有限非负数；只提供一个
  视为调用错误，不隐式解释为“永不过期”。
- Production 区分输入可用性、observed output、expected output、throughput、
  cycle/downtime；理论产能不当实际产量，一次产出不推断长期效率。
- Maintenance 区分 inspection/defect/repair evidence/overdue/unknown；repair
  evidence 不等于恢复，需不早于该次 repair 的 inspection-passed 才能 ok；
  更早的 inspection 不能追溯清除后来的 repair。`MaintenanceCandidate` 固定
  suggested，只描述建议并引用证据；维护建议不是维修命令，不选择、不调度、
  不执行。
- Fault diagnosis 支持多个 candidate causes、supporting/counter evidence、
  required observations、impact 与 mitigation options；无证据时 unknown/hypothesis。
- Improvement candidate 只引用 Design/Blueprint/Project，状态固定 suggested；
  不修改设计、不选择方案。
- History append-only，按 append 顺序保存而不重排或改写时间戳；事件引用
  evidence/references（包括 L5.1 Memory 记录），历史正常不证明当前正常。
- 所有环境记录经 `validation.ts` 的严格 parser 进入：拒绝未知字段、重复
  id、越界文本/数组和缺失必填字段，并在返回前 `deepFreeze`。构造函数与
  评估函数在边界接受 `unknown`，内部只处理已解析的冻结记录。
- 无地图/库存/Knowledge 数据复制，无自动维护/收割/维修/执行 API。
- Facility 记录当前尚未加入 `CognitiveAssetStore` 资产类型；B6 的存储决策与
  Storage Port 负责长期持久化路径，在此之前不声称设施资产已持久化。

### 2.10 Cognitive Asset Persistence (V3-B6)

- `CognitiveAssetStorage` 是显式存储 port；store 写入不会隐式落盘。
- 持久化单位是 store snapshot（ref/asset/storedAt），不是资产类型的第二套
  schema；exact ref、revision chain、project scope 由 store restore 再验证。
- generation compare-and-swap；陈旧 generation 拒绝覆盖。
- 本地 JSON file 候选使用 temp+rename，损坏/版本/provider/超限 fail closed；
  生产数据库后端、迁移与运维验收 **Deferred**（ADR 0027）。

### 2.11 V3 Final Correction (Audit F01–F07)

- **Deadline cancellation:** 每次 module 调用创建独立 `AbortController`，caller
  signal 与内部 deadline 都 abort 它；deadline 到期后即使模块晚到返回，结果也
  被丢弃。取消是 cooperative：不响应 signal 的模块仍可能继续运行，issue 文本
  明确记录该限制；单次调用的 controller 不会取消其他调用或共享 signal。
- **Blueprint applicability:** descriptor 声明 `applicability` 时必须由 trusted
  validation context 精确匹配 `gameId`/`gameVersion`/`rulesVersion`；缺少 context
  返回 `applicability_unknown`，不匹配返回 `applicability_mismatch`，均不是
  `supported`。未声明 applicability 的 descriptor 保持通用。assessment/validate
  使用同一判断，validator 无需重复实现。
- **Unknown aggregation:** operational 出现 `operational + unknown` 时不能声称
  operational，返回 unknown（明确 adverse 状态如 damaged 仍优先）；maintenance
  的 `inspection-passed + unknown` 不返回 ok。unknown 不是最高优先级，但会阻止
  “正常”结论。
- **Structure coverage:** `FacilityStructure.coverage` 为 complete/partial/unknown；
  只有 current coverage complete 时缺失组件/关系进入
  `removedComponentIds`/`removedRelationIds`，否则进入
  `unconfirmedAbsentComponentIds`/`unconfirmedAbsentRelationIds`，不把未观察当成拆除。
- **Domain planner seam:** 新增 `ConstructionDomainPlanner`/request/output 合同；
  L5.5 将 blueprint、current state refs、resource facts、knowledge refs、capability
  snapshot ref、constraints 与 evidence 交给 planner，planner 只返回 phases/work
  items/validation/assumptions/unknowns/unsupported，再由 generic core 校验与组装。
  仍无通用攻略、无执行。
- **Economic persistence boundary:** `stock-policy` 与 `behavioral-trait` 作为长期
  资产类型进入 `CognitiveAssetStore`（含 restore/snapshot tests）；二者当前没有
  owner scope，只能经 trusted global view 读取（ADR 0027 §2.1）。economic
  experience 仍只产出 `MemoryWriteInput` 交给 L5.1；personal-project candidate 是
  L7 决策候选，不入库；Facility identity/structure/history 仍为调用方拥有的领域
  记录（Memory/后续专用资产合同），当前不声称已纳入 store。
- **Registry composition:** 新增 `createEconomicCognitionModule` 与
  `createEnvironmentCognitionModule`；composition 注入只读 state provider，L7 可经
  Registry 请求经济/设施能力，而不是绕过 Registry 调内部函数。经济模块输出
  uses/valuation 计数与 stock gap findings；设施模块输出运行/维护/诊断/改善
  findings。两者无采集、分配、维修或执行 API。

### 2.12 V3-C2 Audit Closure (F08–F10)

- **Economic completeness:** availability、stock gaps、project-economy、candidate
  unknowns 与 supplied-but-unused inputs 统一参与 evaluate completeness；任一必需
  reserve 无快照/未知数量、candidate 仍有 unknown、或输入无法被消费时结果为
  partial，不再出现 `status=complete` + unknown finding 的矛盾。Known shortage 是
  已知信息，不自动降级为 partial，其 finding 使用 qualitative confidence。
- **Planner domain binding:** blueprint 有 `domainExtension` 时，planner.domain 必须
  精确匹配 domainId；无 domain extension 的通用 blueprint 只接受 `domain: "generic"`
  planner；不匹配返回 `unsupported_operation`，不做字符串相似或隐式 fallback。
- **Task-scoped composition:** 经济模块按 state 中存在的输入组合 P1/P2/P3/P4/P5/P6/P7
  输出（availability、stock gap、project economy、candidate unknowns、Memory
  candidate、personal-project decision、trait review）；设施模块组合 structure/
  operational/production/maintenance/fault/improvement/history。缺失输入不执行对应
  分析，也不伪装已覆盖；不是每次调用跑全部能力。presence→capability 映射由
  `assessEconomics`/`assessFacility` 单一 seam 持有，contribution 与 evaluate 复用同一
  findings/completeness；无法被消费的组合（如 commitments 无 project）报告为
  `economic.input.unused`，不静默丢弃。
- **Facility completeness:** 供应的 structure coverage 非 complete 或仍有
  unknownComponentKinds 时，即使 operational 为 operational，evaluate 也不能
  complete；production unknown/blocked 同理。已知 adverse/正常状态使用
  qualitative confidence，unknown/stale 使用 unknown，避免把已知信息标成未知。
  diagnosis hypothesis 与 suggested improvement 是已知的可选观察，不阻止 complete，
  但 summary 会列出实际 partial 触发项（structure/production/maintenance/operational）。

### 2.13 V3-C3 Final Output & Extension Gate (F01–F02)

- **Structured domain output:** `CognitiveEvaluationResult.domainResults` 是强类型
  discriminated union（`economic`/`environment`）；registry 原样传输并在 aggregate
  `domainResults[]` 中按模块顺序保留。经济值包含 resourceEconomy、可选 stockGap/
  projectEconomy/opportunityCost、memoryCandidates、personalProjectCandidates、
  traitAssessments 与 experiences；设施值包含 structure/operational/production/
  maintenance/diagnosis/improvements/history。payload 大小由 composition 提供的
  trusted state 决定，并由 §2.14 的 maxResultBytes/maxDomainResults 结构化截断。
  Registry 校验 envelope 并 deepFreeze；payload 是 trusted
  in-process 模块输出，由领域类型保证，envelope 不重新解析所有字段。payload 只保留
  在 aggregate `domainResults[]`（带 moduleId）；`modules[].result` 不再复制 payload，
  避免序列化重复。通用 contracts
  对两个 first-party 领域类型形成 type-only 依赖，这是为强类型 transport 接受的
  方向，领域模块仍不反向依赖 registry。
- **Planner extension gate:** `planConstructionWithDomainPlanner` 在调用 `propose`
  之前，必须用 B2 `BlueprintExtensionRegistry` 对引用的 blueprint revision 执行
  requirements/descriptor/compatibility/applicability/validator 校验；缺 registry、
  unsupported 或 invalid 都返回 `unsupported_operation`，planner 不会被调用。
  domain 匹配在 extension gate 之后执行，不能绕过 applicability。该 gate 只属于
  `planConstructionWithDomainPlanner`；`planConstructionFromProposal` 是 trusted
  composition 的低层组装路径，不重复执行 registry 校验。

### 2.14 DomainResults Budget and Public Construction Boundary (C4-F01/F02)

- **domainResults budget:** `CognitiveBudget` 新增可选 `maxResultBytes`（default
  16 KiB，ceiling 256 KiB）与 `maxDomainResults`（default 16，ceiling 64）。
  Registry 按领域 payload 的顶层数组做结构化截断：先裁尾部数组，再对最大数组
  反复减半直到满足 byte 上限；保留 moduleId/对象结构/信息类型，不把 Opportunity
  Cost 比较压成一个总分，也不截断 JSON 字符串。截断设置 envelope
  `truncated`/`omittedEntries`，diagnostics 标记 partial+truncated。payload 只保留在
  aggregate `domainResults[]`（带 moduleId）；`modules[].result` 不再复制 payload，
  避免序列化重复与总预算翻倍。无法安全截断时丢弃该 payload 并报告 budget issue，
  不丢弃已获得的 findings。
- **Public construction boundary:** `planConstructionFromProposal` 不再从
  `cognition`/`cognition/construction` 公共 barrel 导出；公共调用方应走
  `planConstructionWithDomainPlanner`（Extension Gate）。wildcard 深路径仍可解析，
  因此低层组装本身强制检查：引用 revision 声明 extension 时，必须持有本模块私有
  gate ticket（仅 gate 路径签发），否则返回 `unsupported_operation`。这阻止了
  deep-import 绕过；wildcard 仍是 internal seam，不是 package ACL。当前已知限制：
  `reviseConstructionPlan` 仍可直接接收含 extension 的 revision input；它属于低层
  trusted composition，不在本 gate 范围内，调用方需自行复用 registry 验证。

## 3. Alternatives

- **把 Goal 纳入 L5.5**：否决。Goal 属于 L7/Agent，纳入会导致框架代替 Agent 选择目标。
- **把 Plan 当作执行队列并由 L5.5 调度**：否决。违反 AGENTS 自主性与 L4 执行边界。
- **Blueprint 直接保存 voxel/tile 地图**：否决。会复制 L3/L5.4 所有权，产生第二份地图。
- **施工分解内置生存/建造攻略**：否决。攻略是 Agent 策略，不是通用认知合同。
- **Provider 默认返回完整资产**：否决。违反渐进披露与上下文/成本预算。
- **引入独立 L5.5 npm 包**：否决。当前复用 `@ludens/cognitive-resources`，避免第二套基础合同。
- **持久化后端进入 S5**：延期。先冻结 store 接缝；真实后端需单独 ADR 与恢复/迁移验证。

## 4. Consequences

- L5.5 公共 API 在 S5 后进入 Frozen；新增字段按 minor、删除/重命名按 major 并更新本 ADR。
- Core 只增加两个窄 adapter 与 `CognitiveProvider.read?`；不新增 AgentLoop、工具或调度器。
- L7 可按需获取 summary，再用精确 ref 展开；上下文成本与泄露面受控。
- 游戏特定知识、物品名、配方与攻略留在 Adapter/Knowledge/Agent-authored skill。
- 已知限制：内存 store 不是持久后端；无真实 L4→observation→Assessment E2E；
  无 L6 skill resolution；无在线游戏与性能基准之外的验证。

## 5. Validation

- 合同/解析器测试：未知字段、非法枚举、重复 ID、修订链、证据要求与预算截断。
- Store 测试：七类资产 put/get、exact/latest、旧 revision 保留、summary 有界、
  分页、snapshot/restore、损坏快照拒绝、容量上限。
- Provider 测试：可信 scope、只读、取消、查询/读取校验、500 资产性能边界。
- Core adapter 测试：P3 渐进披露、P7 summary→exact read、读预算、错误映射、
  ResourceService cognitive read 支持。
- 集成 fixture：Project → spatial/knowledge refs → Design → Blueprint →
  ConstructionPlan → Assessment → PlanAttempt，验证引用而非复制。
- 全工作区 typecheck 与测试；store lines 99.59%、functions 100%、branches
  96.94%；provider lines/functions 100%、branches 100%；Core P7 provider
  lines/functions 100%、branches 87.18%；shared entry projection
  lines/functions 100%、branches 77.78%；P3 context adapter 100%/100%/100%。
  Store 未覆盖行是 `currentRevision` 不一致防御与当前 union 下不可达的
  effective-project fallback；P7/entry 未覆盖分支是可选
  `revision`/`contentHash`/`status` 投影。Provider 只在同步 store 调用前检查取消；
  没有“调用后”死分支。逐项记录在 ledger。

## 6. Freeze Note

S5 完成并 review 通过后，本 ADR 与 README 作为 L5.5 API Freeze 依据。后续变更必须
保持：不新增 Goal 系统、不复制 L5.1–L5.4 资源、不接管 L4 执行、不隐藏 unknown/
truncation，也不把游戏攻略写入核心合同。

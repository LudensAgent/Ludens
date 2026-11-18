# ADR 0026 — L5.5 General Cognitive Core, Asset Store and Progressive Disclosure

| 项目 | 内容 |
|---|---|
| 状态 | `Proposed`（L5.5 S5 实施完成后提交架构审阅） |
| 日期 | 2026-11-18 |
| 目标分支 | `dev/cognitive-resources` |
| 基线 | `14daeb3`（L5.5 S4） |
| 上游 | ADR 0020（L5 包与 Provider 合同）、ADR 0025（L5.4 空间认知） |
| 依据 | `ops/cognitive-resources/ludens-l5-5-general-cognitive-core-implementation-guide-zh.md`；AGENTS.md |
| 影响范围 | 新增 `@ludens/cognitive-resources/cognition` 与 Core P3/P7 cognitive adapters；不修改 L5.1–L5.4 冻结 API |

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

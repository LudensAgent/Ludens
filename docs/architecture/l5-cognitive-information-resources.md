# Ludens L5 — Cognitive & Information Resources
## V3 总体架构、领域边界、分阶段路线与空间／建设设计规范

| 项目 | 内容 |
|---|---|
| 文档版本 | 3.0（架构文档版本，不是软件包版本） |
| 修订日期 | 2026-11-17 |
| 适用项目 | Ludens 通用游戏 Agent 框架 |
| 目标分支 | `dev/cognitive-resources` |
| 已存在的领域包 | `@ludens/cognitive-resources` |
| 唯一进度入口 | `docs/tasks/l5-cognitive-resources.md` |
| 建议仓内路径 | `docs/architecture/l5-cognitive-information-resources.md` |
| 本版范围 | V2 + 空间专项 + L5.5 Construction Design & Planning + 当前 L5.0 增量对齐 |
| 实现证据基线 | `f4aa9b1394737c752da7dca3f73fd134e207cd57`，只做静态核对 |
| 当前开发入口 | 配套《L5.0-G — V3 架构对齐与领域扩展接缝》 |

> **L5.4 理解现有空间；L5.5 设计目标空间并提出计划；L7 选择和授权；L6 提供可复用做法；L4 运行已授权执行；Adapter 操作游戏并提供事实。**
>
> 蓝图是项目拥有的设计资产，不是空间地图，也不天然是 Skill。施工规划与运行时调度必须拆开。V3 不把未来建设能力提前变成 L5.0 的开发任务。

### 阅读导航

- 第 0–7 章：版本、架构、共享语义、Core 接入与当前 L5.0 修订。
- 第 8–11 章：Memory、Knowledge、World Model 与 Spatial Cognition。
- 第 12–15 章：Cognitive Core、建设设计/规划、经济认知和设施维护。
- 第 16–26 章：集成、并行、性能、安全、验收与开发交接。
- 附录 A：完整保留的 L5.4 空间专项技术正文。
- 附录 B：本轮需求到章节/实施阶段的追溯表。

# 0. 文档定位、V3 变更与依据

## 0.1 本文不是一次性开发任务

本文是 L5.0–L5.6 的总体架构与交付路线。它不要求 Agent 一次实现所有模块。当前实际开发任务另见《L5.0-G — V3 架构对齐与领域扩展接缝：增量实施指引》；该指引只修订已交付 L5.0，不提前实现空间分析、项目资产存储或建造系统。

本文件保留 V2 的 Memory、Knowledge、World Model、Spatial Cognition、经济认知 P1–P7 和集成路线，并把本轮建筑设计讨论纳入 L5.5。空间专项设计完整保留于附录 A。

## 0.2 依据及证据等级

| 标识 | 依据 | 本文如何使用 |
|---|---|---|
| S1 | `ludens-l5-cognitive-information-resources-architecture-roadmap-zh-v2.md` | 总体组织、阶段编号、原有领域职责与路线 |
| S2 | `ludens-l5-4-spatial-cognition-final-design-zh.md`，v1.0，2026-11-17 | L5.4 专项规范；空间事实、解释、预算、身份与 S1–S4 交付 |
| S3 | 用户本轮提供的 Construction Design & Planning 职责说明 | 蓝图作为项目目标状态资产、施工规划与运行调度分离、版本绑定 |
| S4 | `dev/cognitive-resources` 的固定提交 `f4aa9b1394737c752da7dca3f73fd134e207cd57` | 当前 L5.0 公共合同、ADR、台账的静态核对；不表示本轮运行测试 |
| S5 | 原 L5.0 实施指引及本次 L5.0-G 增量实施指引 | 既有 A–F 交付不重做；新增修订如何执行 |

S3 是本轮明确的架构决定；第 12 章将其展开为设计职责和未来验收。关于最小通用操作声明、受控 Provider 领域扩展和 L5.0-G 测试组织，是本版提出的落实方案，不是现有仓库 API 的事实描述。

空间附件中的论文、后端静态核对和性能预算按原文保留，本轮未重新审计空间后端、复跑基准或核验论文实验。它们不能转换为 Ludens 已实现能力或性能成绩。

## 0.3 现有实现与设计规划分开

本轮可读取的远端分支头为 `f4aa9b1`，其父提交为 `3a6da7b`。前者提交 L5.0 文档，后者提交 Core 认知资源适配；共同 L6.1 基线在台账中为 `92f5b204a42e14dccfa92b1d2f8b3efd69d630ae`。

在该固定提交上：

- `@ludens/cognitive-resources` 已建立，Shared Contracts、Memory/Knowledge 合同和 Core P3 adapters 已存在；
- 原 L5.0-A–F 在任务台账中记为 Complete；本版不抹掉这些历史完成证据；
- 领域身份的默认集合只有 `memory`、`knowledge`，需要对齐后续专用领域 Port 的扩展要求；
- 没有因为本文件升级为 V3，就自动出现 SpatialFactsPort、Blueprint、ConstructionPlan 或生产后端；
- 本次只有文档产出与源码静态核对，没有向仓库写入代码、运行其测试或新建提交。

执行实施指引时重新锁定实际 HEAD；不得 reset 到上述基线，也不得将随时间移动的分支名当作永久证据。

## 0.4 V2 → V3 的主要变化

| 项目 | V3 口径 |
|---|---|
| L5.4 | 继续理解现有空间，提供场地、区域、几何约束、关系、未知和证据 |
| L5.5 | 增加设计与项目规划能力；建筑设计/施工规划作为可插拔领域扩展 |
| Blueprint | 项目拥有的目标状态资产，不是原始地图、World Model 真值或天然 Skill |
| ConstructionPlan | 候选工作分解、依赖、材料与验收分析，不是已经生效的执行队列 |
| 项目底座 | 通用要求、资产引用、里程碑、承诺、阻塞与进度；不内置墙、屋顶或特定材料 |
| L7 | 选择方案、确认项目/设计版本、授权有边界的阶段及修改 |
| L6 | 保存、发现和解析可复用的游戏做法；具体蓝图可作为调用输入 |
| L4 | 调度已授权执行，不擅自改目标、改设计、扩大材料投入或自动切换设计版本 |
| L5.0 | 保留 A–F；追加 G 批次解决扩展合同与边界验证，不实施 L5.4/L5.5 业务 |

## 0.5 阶段编号与规范优先级

L5.0–L5.6 仍是七个工程阶段；不另加 L5.7，也不把建筑能力升级为新架构层。Economic P1–P7 仍是 L5.5 内部能力，不是 Core 的 P3/P7。文中“通用项目底座”是职责，不要求复制 MindRuntime 已有 Goal/Workspace。

总体职责以本 V3 为准；空间细节以附录 A 为准；本轮建筑边界以第 12 章为准；实际共享 API 以修订并验收后的代码和 ADR 为准。发生冲突时记录差异并协调修改，不能通过类型断言、隐式字段、另一套合同或篡改历史验收来掩盖。

## 0.6 阶段总览

| 阶段 | 名称 | 最小交付方向 |
|---|---|---|
| L5.0 | Shared Architecture & Provider Contracts | 已交付基础合同；G 批次对齐领域扩展、版本/证据语义和 V3 边界 |
| L5.1 | Memory System | 经历与经验的写入、检索、整理、历史引用 |
| L5.2 | Knowledge System | 外部资料、规则、案例与可选结构原型检索 |
| L5.3 | World Model | 当前已知状态、来源、时效和状态变化，不复制地图 |
| L5.4 | Spatial Cognition | 按需几何、拓扑、组织与解释，原生事实只读 |
| L5.5 | General Cognitive Core | 经济、项目、设计、施工规划、设施维护、风险与偏好支持 |
| L5.6 | Cognitive Integration & Learning | 按需组合、授权边界、证据反馈和长期经验修订 |

L5.0-G 通过后，L5.1/L5.2 可以按已有合同并行；不需要等待真正的空间分析或建筑能力完成。

---

# 1. L5 在 Ludens 中的定位与完整职责链

## 1.1 认知返回决策层，而不是直通执行器

```mermaid
flowchart TD
  L7["L7 MindRuntime：意图、方案选择、授权、上下文"]
  Core["Core 接线：既有 P3 / P7 / Tool System"]
  L5["L5：事实资源、分析、目标设计与候选计划"]
  L6["L6：游戏 Skill 资产、发现和解析"]
  L4["L4：已授权执行的生命周期、预算与调度"]
  L3["L3 Adapter：合法观察、原生事实、动作与反馈"]
  L7 -->|"按需查询"| Core
  Core --> L5
  L5 -->|"事实 / 设计候选 / 计划建议 / 引用"| L7
  L7 -->|"选择做法与明确授权"| L6
  L6 -->|"在调用授权约束内的执行描述"| L4
  L7 -->|"启动、暂停、取消等受控请求"| L4
  L4 --> L3
  L3 -->|"只读事实端口 / 已接受观察"| L5
  L4 -->|"执行事实与结果引用"| Core
```

箭头表达受控交互，不要求直接 import 实现。尤其不存在“L5 计算出缺口 → 直接调用 L4”的捷径。L5 消费事实、生成计划与保存显式委托的设计资产，可以有资源读写，但不因此获得游戏行动权限。

## 1.2 建造问题的职责归属

| 内容 | 主要归属 | 负责内容 | 不能越界 |
|---|---|---|---|
| 意图、用途、风格和取舍 | L7 MindRuntime | 为什么建、在哪里建、选择哪个候选、愿意投入多少 | 认知模块不能强制替选 |
| 场地和空间分析 | L5.4 | 地形、区域、约束、已有结构、未知、证据 | 不生成执行队列 |
| 设计与蓝图候选 | L5.5 设计认知扩展 | 布局、组件、目标结构、设计约束和可验证方案 | 不把目标写成现实事实 |
| 蓝图资产与设计版本 | L5.5 项目资产 | 归属、版本、设计依据、场地绑定、修改历史 | 不冒充地图或 Skill Registry |
| 施工规划 | L5.5 Project Planning + 建设扩展 | 工作分解、依赖、材料、候选顺序、阻塞和进度 | 不自动启用待执行任务 |
| 可复用建造方法 | L6 | 参数化 Skill 及其版本、权限、兼容性和解析 | 不接管项目设计权威 |
| 已授权施工的运行时调度 | L4 | 启停、取消、执行预算、冲突仲裁、反馈 | 不改目标、改布局或额外花费 |
| 原生操作与效果验证 | L3 Adapter | 放置、拆除、移动、交互及真实效果 | 不把命令接受等同成果成立 |

## 1.3 三种“调度”不得混用

- **认知计算调度**：L5 为已授权查询安排有界分析、缓存重建和 Worker 工作；它不能安排游戏目标。
- **工程计划安排**：L5.5 表达依赖、材料约束、候选工作与建议顺序；它不是已生效执行队列。
- **运行时调度**：L4 在既有授权范围内安排执行和资源冲突；它不能自行扩张项目。

把认知查询排队不等于建立新 AgentLoop；把施工工作排成 DAG 不等于授予执行权限。

## 1.4 L5 与 L6 并列

L5 不直接读取 L6 Registry/Resolver 内部对象。设计确需了解可用做法时，由组合层提供有版本、只读的能力描述或约束快照。L5 只能报告“根据这份能力快照，候选方案需要某类能力”，不能据此调用 Skill 或保证执行时仍可用。L6.3/L6.4 在真实调用中重新校验。

同一蓝图可交给不同建造 Skill；同一 Skill 可接收多个蓝图。两者的版本、生命周期和资产归属相互独立。

---

# 2. L5 的总体职责与非目标

## 2.1 L5 负责

### 信息资源

- 保存 Agent 自身经历及其长期记忆；
- 管理外部文档、规则、事实和知识证据；
- 表达当前已知的环境状态；
- 记录状态来源、时间、置信度和未知范围；
- 接入游戏专属空间记忆或其他专用资源；
- 提供稳定、可替换的检索和查询接口。

### 认知能力

- 计算资源用途、稀缺性和价值因素；
- 评估成本、收益、风险和机会成本；
- 辅助维护 Agent 已确认的储备意图；
- 管理长期项目的状态、里程碑和资源承诺；
- 分析设施、农田、牧场等环境系统的状态；
- 从真实经历中提取可修订的经验；
- 支持个人兴趣和行为倾向的长期形成。

### 质量与运行约束

- 按需读取，不默认将所有资源注入上下文；
- 事实、推断、计划、偏好和证据分离；
- 结果可追溯、可校验、可过期、可修订；
- 缺失信息保持 unknown，不默认为 false/zero；
- 结构化计算优先由代码完成，复杂解释再使用 LLM；
- 资源读取、认知分析和实际行动分离。

## 2.2 L5 不负责

- 不运行 AgentLoop，不创建第二个 Mind；
- 不替 Agent 选择目标、工具、Skill 或策略；
- 不把认知结果自动转成行动队列；
- 不直接调用 Minecraft、Curio 或其他游戏 SDK；
- 不实现 L4 执行器或游戏动作；
- 不实现 L6 Registry、Skill Discovery、Resolver 或 Skill Runtime；
- 不把 Knowledge 直接转成 Memory；
- 不把每条 Observation、Tool Result 或 Transcript 自动写成长时记忆；
- 不把所有历史、知识、地图和认知状态放进 System Prompt；
- 不让每个认知模块在每个游戏 Tick 或原子动作后运行完整 LLM 推理；
- 不建立重复的 Goal System、Session Manager、Context Engine 或 Tool Registry；
- 不为每种游戏复制一套通用 Cognitive Core。

---

## 2.3 V3 新增的设计责任与禁止事项

L5.5 可以在明确委托下生成、保存、比较和修订目标设计，分析候选施工计划及其资源/空间约束。这类资源写入不等同于游戏行动。

禁止以设计内容更新已观察世界、以计划工作项自动开启施工、以推荐分数代替方案选择、以 L4 completed 直接勾选目标完成。禁止把整个建造链路塞入 Spatial Cognition。

---

# 3. L5 内部模块划分

## 3.1 信息资源层

``` text
L5 — Cognitive & Information Resources
│
├── Memory
│   ├── Experience / Episodic
│   ├── Semantic Memory
│   ├── Retrieval
│   └── Consolidation / Lifecycle
│
├── Knowledge
│   ├── Source / Domain
│   ├── Document / Section / Chunk
│   ├── Retrieval
│   ├── Entity / Fact
│   └── Evidence / Version
│
├── World Model
│   ├── Observation Integration
│   ├── Entity / Environment State
│   ├── State History
│   ├── Temporal / Confidence
│   └── Query / Projection
│
└── Spatial Cognition
    ├── Spatial Resource Interface
    ├── Spatial Memory Adapter
    ├── Topological Structure
    ├── Landmark / Region
    └── Spatial Reasoning
```

## 3.2 认知层

``` text
Cognitive Core
│
├── Motivation
│   ├── Needs & Drives
│   ├── Desires & Curiosity
│   └── Personality & Preferences
│
├── Goal System Integration
│   ├── Goal Generation Support
│   ├── Goal Maintenance Support
│   ├── Project Planning
│   └── Personal Projects
│
├── Economic Cognition
│   ├── Resource Economy
│   ├── Stock Policy
│   └── Economic Reflection
│
├── Decision Support
│   ├── Utility Evaluation
│   ├── Opportunity Cost
│   └── Risk Assessment
│
├── Environment & Infrastructure Cognition
│   ├── Facility State
│   ├── Production / Maintenance
│   ├── Farm / Ranch / Infrastructure
│   └── Fault / Improvement Analysis
│
├── Behavioral Modeling
│   └── Behavioral Traits
│
└── Reflection & Learning
```

这是逻辑模块划分，不要求每个节点都是一个 package、服务或 Agent。初期优先建立少量稳定接口，在确有独立生命周期、依赖或替换需求时再拆包。

## 3.3 信息资源与认知能力的区别

| 概念              | 作用                          | 示例                           |
|:------------------|:------------------------------|:-------------------------------|
| Memory            | 保存自身经历                  | 曾因挖矿靠近熔岩而损失装备     |
| Knowledge         | 保存外部知识                  | 某种矿物的生成条件             |
| World Model       | 表达当前已知状态              | 当前区域观察到熔岩             |
| Spatial Memory    | 保存空间事实和经历            | 已探索的洞穴、通道和地标       |
| Spatial Cognition | 理解空间结构                  | 两个区域之间存在可通行连接     |
| Cognitive Core    | 分析、估值和反思              | 当前库存不足以同时支持两个项目 |
| Goal / Project    | 表达 Agent 已形成的意图与承诺 | Agent 已决定建设一座桥         |

Knowledge 不应覆盖当前观察；Memory 不应伪装成客观世界状态；Cognitive Core 不应把估值结果当作行动授权。

---

## 3.4 V3：设计、项目与施工扩展的落点

Cognitive Core 在既有经济/决策/维护领域之外增加 Design & Project Planning。通用项目底座保留要求、产物、依赖、承诺与证据；建设扩展拥有设计候选、蓝图表示、施工规划和偏差评估。两者共享接口，不把建设对象硬编码为所有项目的内部模型。

`Asset` 在经济认知中表示有限资源；本版另用 `Project Asset` 表示设计产物，避免同名概念导致资产数量与蓝图版本混淆。

---

# 4. 共享资源语义：扩展领域，但不制造万能数据模型

## 4.1 保留当前公共 ResourceRef

固定提交中的 ResourceRef 已是：

```ts
interface ResourceRef {
  readonly providerId: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly revision?: string;
  readonly contentHash?: string;
}
```

V3 不要求为蓝图增加 `blueprintId`，也不为所有资源增加 `frame`、`worldEpoch`、`bounds`。资源类型、具体内容和附加绑定由领域合同负责。

**身份引用与精确版本引用要区分。** 允许缺省锚点的 ResourceRef 可用于发现身份；需要历史复核、蓝图绑定、设计依赖或施工输入时，领域必须要求 revision、contentHash 或可验证的等价锚点。缺省锚点不能被宣传为任意历史时刻均可重读。

当前 ResourceRef 不嵌入 scope。资源身份在 trusted scope 内解释；不能把一条私有引用搬到另一个作用域，仍当成原资源。跨域依赖保存所需的源作用域/世界世代信息，并由可信接线授予相应只读访问；调用者填入 scope 不是授权。

## 4.2 Provenance 与资源语义是两条轴

现有来源分类继续使用 direct_observation、adapter_report、execution_result、agent_experience、external_source、structured_extraction、model_inference、user_supplied、system_generated。

来源回答“如何获得”，不回答“这是什么”。用户上传的已观察照片和用户提出的蓝图都可能为 user_supplied，但一个是证据材料，一个是目标设计。不能只靠 provenance 判断是否属于现实状态。

空间和建设领域分别标记事实、派生判断、目标设计、候选计划和执行证据；这些角色不要求成为共享全局枚举。它们必须在领域结果和 Core 投影中明确保留，不能丢入无类型的 `metadata` 后就当作已验证隔离。

## 4.3 EvidenceRef 的复用范围

共享 EvidenceRef 保留 id、精确 source、relation 和有界 excerpt。supports、contradicts、derived_from、observed_at 的含义不能改变。

蓝图引用场地证据表示“设计依据”，不是“目标已建成”的支持证据。进度验收必须依赖对应执行/观察证据，不能把 Blueprint 自身作为世界完成度证明。证据引用存在只说明可追溯目标，读取者仍需检查来源角色、版本、范围和是否足以支持当前结论。

## 4.4 Freshness、结果完整性、判断与适用性分别表达

当前共享 `ResourceDiagnostics.completeness` 保持 complete/partial；不把 unknown、unsupported、cancelled、failed、plan-ready 混进同一个枚举。

| 维度 | 问题 | 示例 |
|---|---|---|
| 请求完成与错误 | 这次查询是否完成？ | 完整、部分、取消、失败、操作未支持 |
| 证据覆盖 | 分析了什么范围？ | 东侧未知、冷页未读、预算截断 |
| 认识/计划判断 | 结论是什么？ | 有支持、假设、未定；候选可行/受阻 |
| 引用有效性 | 引用的内容仍对应原版本吗？ | 有效、已变、无法验证 |
| 领域状态 | 资产或计划处于什么状态？ | 草稿、已选、已替代；不是执行终态 |

`complete + undetermined`、`complete + 有阻塞的计划` 都是合法结果。Freshness 的 stale 也不等于资料消失、区域被毁或计划必须自动取消。

## 4.5 Confidence 与数值限制

保留 unknown / qualitative / numeric 语义；启发式匹配分数不应冒充经过校准的概率。成本、风险、设计匹配度和施工完成度各有分母和证据条件，不应共用一个“置信度”数值。

未完整观察一个建筑时，不能用蓝图组件数量推断真实世界的探索覆盖率；已执行命令数也不能直接当作已验收组件数。

## 4.6 Scope、世界和项目绑定

现有 global/agent/world/session/project/adapter 是基础归属范围，不是互相包含的权限树。Project scope 不自动授予场地 World scope 的访问；global 不自动读取所有私有资源。

未来空间领域在其合同中表达 world、space、frame、epoch；未来建设领域将项目资产与明确场地引用关联。L5.0-G 用测试消费者证明这种组合可表达，不在 Shared Contracts 中预建全部空间字段或复合 ACL 系统。

## 4.7 Revision、Epoch 与历史可读性

revision 是不透明 token，不按整数、时间戳或 SemVer 解析。内容身份、后端世代、世界世代、坐标框架版本和算法版本是不同维度；领域可组合保存，但不能相互替代。

世界重置、后端替换或内容命名重用不能让旧引用自动指向新事实。Provider ID 稳定不等于缓存永远有效。Epoch 不要求每次进程重启都改变所有持久资产身份；何时变化由拥有该数据的后端合同规定。

有 revision 不意味着后端保留了历史内容。精确版本不可读取时显式报告不可用，不能返回最新版本。蓝图、施工计划和重要项目依据需要什么保留策略，由 L5.5 项目资产模块实现；L5.0 只固定语义。

## 4.8 最小领域操作声明

本版要求共享基础能够承载有版本的操作声明，且不强迫所有 Provider 增加同一套方法。通用部分限于操作 ID、合同版本、输入/输出 schema 引用。支持的表示、精度、坐标单位、边界、主体模型、原生规则和工作量预算由具体领域补充。

声明不是调用授权，不是动态代码入口，不是 L6 Skill，不建立 Schema Registry 或插件市场。某领域不支持操作时，返回明确能力缺口，不伪装空成功，不自动寻找另一个未授权数据源。

## 4.9 可扩展身份与受控接入

共享 Provider identity/lifecycle 泛型应能被后续领域组合使用，同时保留当前 Memory/Knowledge 默认校验和 Core 注册边界。类型能表达 spatial/construction，不等于框架已注册这些 Provider。

新增领域由可信组合声明预期 domain 并校验，不接受模型自行提供 domain 来获得权限。具体实施方案见 L5.0-G：扩展泛型承载能力，保留旧 parser 语义，新增显式 expected-domain 校验；不把 `ProviderDomain` 粗暴放宽后让所有旧入口接受任意字符串。

---

# 5. L5 与 MindRuntime、P7、Context Engine 的协作

## 5.1 L5 不直接控制模型上下文

MindRuntime 的 Context Engine 负责：

- 选择本次模型请求需要的信息；
- 根据 Fast / Deliberate 模式选择上下文策略；
- 按需检索 Memory、Knowledge、Cognitive Core、World Model、Skill 和游戏专属记忆；
- 追踪已加载文档、Skill、引用和 Token 占用；
- 清理重复、过期和低价值内容；
- 提炼文档、工具结果和历史对话中的有效信息；
- 在合适边界压缩 Active Context；
- 从 Transcript Archive、Memory 和原始资料重新检索；
- 校验摘要、引用和消息结构；
- 组装最终 Model Request。

L5 负责提供可查询资源和有边界的结果，不直接写入 Active Context，不决定哪些信息必须进入 Prompt。

## 5.2 渐进披露

大文档、长期记忆和空间地图都不应一次性加载。

推荐的信息读取过程：

``` text
Discover / Search
      │
      ▼
Small Summary + Exact Reference
      │
      ▼
Agent decides whether more detail is needed
      │
      ▼
Read Section / Entity / Region
      │
      ▼
Read Exact Evidence / Full Detail if necessary
      │
      ▼
MindRuntime Context Engine selects what enters context
```

每一步都要返回稳定引用，后续读取不依赖模型重新拼接模糊名称。

## 5.3 Retrieved / Selected / Injected 的区分

应保留三种状态：

- Retrieved：资源系统检索到了哪些候选；
- Selected：MindRuntime 或 Agent 选择了哪些结果；
- Injected：哪些内容最终进入模型请求。

三者不能混为一谈。资源检索成功不代表内容已进入上下文；内容被注入也不代表 Agent 已采纳。

## 5.4 统一工具访问与按需调用

L5 各资源通过稳定 Provider / Port 被 Core 接入，L7 使用现有 Tool System 或 ContextPorts 访问。

- 不在 L5 重新实现 Tool Registry；
- 不在 L5 重新实现 AgentLoop；
- 不在 L5 重新实现 Context Engine；
- 不把每个资源内部函数都暴露成 Tool；
- 优先提供少量语义明确的 search / read / query / inspect 接口；
- 大型任务可以在未来由 Subagent 承担，但不在 L5 基础阶段建立第二个长期 Mind。

---

## 5.5 V3：专用领域端口与上下文入口

空间 `readWindow/validateRefs`、设计 `generate/compare`、项目资产精确读取可以是领域专用端口，不强迫变成 P3 MemoryPort/KnowledgePort 的 search/read。

Core 将适合模型阅读的摘要投影到已有 P3/P7；原始 typed arrays、完整蓝图或内部计算图不因此变成 ContextEntry 存储模型。每个 source 仍只接一个 ContextPorts 生产者，不能同时接入直连 adapter 与 P7-derived port 并重复注入。

共享操作声明仅用于说明支持的合同；不自动生成 LLM Tool，不注册为 L6 Skill，不授予模型调用权。

---

# 6. L5 与 L3 Adapter、L4 Execution Runtime 的边界

## 6.1 L3 Adapter 提供事实和接口

Adapter 可以提供：

- 当前 Observation；
- 游戏实体、位置、库存、资源和环境事实；
- 游戏版本、模组版本和环境身份；
- 游戏专属空间地图或空间记忆接口；
- 事件与执行结果；
- 可选资源转化/游戏机制的结构化信息。

L5 不直接依赖具体游戏 SDK。游戏专属信息由 Adapter 转成通用合同，或由 Adapter 注册专用 Provider。

## 6.2 L4 提供执行事实

L4 可以提供：

- 执行开始/结束/取消状态；
- Activity/Execution 结果；
- 结构化完成证据；
- 实际消耗和产出；
- 失败、阻塞和未确认结果；
- 时间和执行环境事实。

L5 可以把这些事实用于 World Model 更新、Memory 候选或 Cognitive Reflection，但不能自行重放、重试或继续执行。

## 6.3 L5 的结果不能直接变成执行

例如 Economic Cognition 发现木材库存不足：

正确：

1.  读取库存事实；
2.  计算当前目标的资源承诺；
3.  得出库存缺口和不确定因素；
4.  向 Agent 返回分析；
5.  Agent 决定是否改变计划；
6.  如需行动，由 Agent 调用 L6/L4。

错误：

``` ts
if (inventory.wood < threshold) {
  startCollectingWood();
}
```

同样，Spatial Cognition 可以分析可达区域，但不负责实际寻路和移动；Environment Cognition 可以发现农田需要维护，但不直接执行收割或补种。

---

## 6.4 V3：计划授权与运行执行分界

设计候选和 ConstructionPlan 必须先返回 L7。L7 可批准一个目标组件或施工阶段及其设计版本、方法、投入、禁止事项和停止条件。L4 在该边界内持续执行，无需每次原子放置重新调用 LLM。

L4 不内置屋顶/外墙规划算法，也不擅自追加工程。逐步控制由被选 Skill、导航辅助和 Adapter 配合完成。关键设计、目标或资源承诺变化需要新授权；局部重排是否允许由原授权和技能契约决定。

---

# 7. L5.0 — 已有基础与 V3 增量对齐

## 7.1 保留 A–F，不重新开始

当前已形成独立 `@ludens/cognitive-resources` 包、共享合同、Memory/Knowledge 领域接口和 Core P3 映射。原 A–F 按其当时范围记录完成；历史测试和 Review 不能改写成“已覆盖 V3”。

现有实际 ADR 路径为 `docs/adr/0020-cognitive-resources-package-and-provider-contracts.md`。包组织不再是待选项；不重新比较 Core 内实现与独立包，也不再次迁移 workspace。

## 7.2 新增 L5.0-G：V3 Alignment

| 子步骤 | 当前要做什么 | 当前不做什么 |
|---|---|---|
| G1 | 核对 HEAD、保存 V3/空间依据、修订 ADR 与差距表 | 不重做 A–F、不自动合并 L6 分支 |
| G2 | 最小领域身份扩展、可选操作声明、版本/结果/生命周期语义对齐 | 不实现几何、蓝图、规划器和调度器 |
| G3 | Memory/Knowledge 兼容消费者 + 空间/项目资产测试消费者 | 不交付生产 SpatialFactsPort 或项目存储 |
| G4 | 定向回归、Review、台账与并行交接 | 不以文档升级声称后续模块已实现 |

这四项是一个增量批次的连续步骤，不是四个新版本或四份单独实施文档。

## 7.3 最小代码变化与文档变化分开

需要代码验证的部分：后续领域可复用 identity/lifecycle 泛型；显式预期领域的运行时检查；最小操作声明；现有 parser 与消费者不回归。

主要用 ADR/合同说明和测试样例落实的部分：领域 Port 不等于 P3 search/read；订阅只轻量失效；历史引用不可读不回退最新；蓝图/计划/现实/执行证据分离；L7 授权和 L4 运行边界。

空间 Frame/Representation/Bounds、完整 Blueprint/ConstructionPlan、项目 Store、通用 DAG 引擎、Worker 池、成本算法和 L4 授权合同都不在 L5.0-G 实现。

## 7.4 修订完成与并行启动

台账保留“Original L5.0 A–F：Complete”，新增“L5.0-G V3 Alignment：Not Started / In Progress / Complete”。只有 G 验收通过才能说“当前基础已按 V3 对齐”。不能覆盖历史状态，也不能仅改标题为 V3 就冻结。

G 完成后，L5.1/L5.2 可继续独立实现；不需等建筑蓝图、空间算法或 L6.4 完成。两个领域核心方法不增加强制操作声明，不要求为每项未来能力实现空方法。

---

# 8. L5.1 — Memory System

## 8.1 目标

让 Agent 能保存和检索对未来有价值的自身经历，而不是简单保存全部 Transcript 或执行日志。

Memory 回答：

- Agent 经历过什么？
- 在什么情境下发生？
- 当时采取了什么行动？
- 实际结果是什么？
- 后来从中形成了什么认识？
- 类似情境再次出现时，有哪些经历值得参考？

## 8.2 与 Transcript 的区别

| Transcript Archive     | Memory                       |
|:-----------------------|:-----------------------------|
| 保存原始会话和工具交互 | 保存经过选择和整理的经历     |
| 以消息/事件顺序为主    | 以经历、情境、实体和意义组织 |
| 追求记录完整           | 追求未来可检索和可利用       |
| 不应无痕删除           | 可以归纳、修订、衰减或归档   |
| 不等于 Agent 已经学习  | 可作为学习与反思的证据来源   |

## 8.3 逻辑记忆类型

首期不要求每种类型都独立数据库或 Provider，但应保留语义区别：

### Experience / Episodic Memory

具体经历：

- 时间和情境；
- 相关地点、实体和目标；
- Agent 当时的行为；
- 观察到的结果；
- 成功、失败、阻塞和损失；
- 来源和证据；
- 适用范围。

### Semantic Memory

从多个经历或外部证据中形成的较稳定认识。

例如：某类地形在特定环境下更容易发生坍塌。它必须保留来源和置信度，不能因被摘要一次就变成绝对事实。

### Procedural / Method Memory

记录 Agent 曾经使用过的方法、过程或可复用经验的描述。

它不等于 L6 Skill，不自动拥有可执行身份。真正可执行的可复用能力由 L6 管理。

### Memory Reference

支持精确定位原始经历、证据或关联文档，便于重新读取。

## 8.4 主要功能

- create / append；
- exact read；
- search；
- filter；
- related memories；
- summarize / consolidate；
- supersede / revise；
- archive / decay；
- provenance / evidence linking；
- scope isolation；
- persistence / recovery。

## 8.5 记忆形成策略

不要自动把每条 Observation、Tool Result 或每次动作写成长期记忆。

可将重要事件作为候选输入：

- 重要目标完成或失败；
- 非预期损失；
- 新区域/机制的发现；
- 重要资源消耗；
- 重复出现的错误；
- 具有长期影响的决策；
- Agent 主动要求记住的内容。

记忆整理应区分：

1.  原始事件事实；
2.  Agent 对事件的解释；
3.  从多个事件形成的总结；
4.  尚未验证的假设。

新的证据可以修订总结，但不应无痕删除旧经历。

## 8.6 检索

检索结果必须有界，支持：

- query；
- 时间范围；
- entity / location / goal scope；
- source/provenance；
- memory type；
- relevance；
- exact reference；
- confidence/freshness。

先保证精确查询、关键词检索和元数据过滤。语义检索通过可替换接口增加，不应将某个向量模型或后端写死在 Cognitive Core。

## 8.7 与 Hindsight 等后端的关系

Memory API 应保持后端无关。

- Hindsight 可以作为一个 Memory Provider/Adapter；
- Cognitive Core 不能依赖 Hindsight 的内部类型；
- 后端不可用时明确报告失败；
- 不得把”请求已发送”伪装成”记忆已持久化”；
- 重要写入应有可确认的提交结果；
- 需要支持后端替换或迁移。

## 8.8 验收

- [ ] 能保存一条有来源和情境的经历；
- [ ] 能精确读取；
- [ ] 能按 query 和 scope 检索；
- [ ] 原始事实与解释分离；
- [ ] 新证据可修订总结；
- [ ] 不重复保存同一经历；
- [ ] 记忆不会跨 Agent/World/Session 错误泄漏；
- [ ] 后端不可用时明确失败；
- [ ] 重启后记录可恢复；
- [ ] 不把所有执行日志自动变成长时记忆；
- [ ] 不把 Memory 误当 Skill。

---

## 8.9 V3：空间与建设经验的接入

Memory 保存重要设计选择、施工经历、异常和经验及其资源/证据引用，不复制整张体素地图、所有蓝图版本或每次分析快照。计划中的行为不是亲身经历；系统辅助的成果不能改写为 Agent 自己推理出的经验。

某个历史蓝图引用无法再读取时保留来源和不可用状态，不回退到当前蓝图。Memory 的核心 store/retrieve 合同不因此添加 Frame、Voxel 或 Blueprint 字段。

---

# 9. L5.2 — Knowledge System

## 9.1 目标

让 Agent 能查询外部知识，而不需要把整个 Wiki、手册或文档集放进模型上下文。

Knowledge 回答：

- 游戏规则是什么？
- 某个机制如何运作？
- 某个物品、方块或实体有哪些属性？
- 某条知识适用于什么游戏/模组版本？
- 结论来自什么来源？
- 是否存在冲突或未验证内容？

## 9.2 与其他资源的边界

- Wiki 描述矿物生成规则：Knowledge；
- Agent 曾经在哪里找到矿物：Memory；
- 当前观察到某位置有矿物：World Model；
- Agent 掌握的可复用挖矿程序：L6 Capability。

## 9.3 四层知识结构

``` text
Knowledge Domain
└── Document
    └── Section
        └── Chunk
```

### Domain

一个游戏、模组或主题领域，可包含来源、版本适用范围、信任标签和更新策略。

### Document

完整来源页面或技术文档，保存 canonical URL、title、source、revision、content hash、适用版本和结构摘要。

### Section

遵循原文标题层级的章节，保留父级 heading path。

### Chunk

用于检索的内容单元，不能脱离其 Document/Section。

## 9.4 Ingestion Pipeline

``` text
Knowledge Source
      │
      ▼
Source Fetcher
      │
      ▼
Content Parser
      │
      ▼
Markdown Normalization
      │
      ▼
Document Structure Extraction
      │
      ▼
Entity / Metadata Extraction
      │
      ▼
Version Tagging
      │
      ▼
Section / Chunk Generation
      │
      ├── Full-text Index
      ├── Optional Vector Index
      └── Entity / Fact Index
```

### Source Fetcher

- 获取来源；
- 记录 canonical URL；
- 记录抓取时间；
- 检测内容变化；
- 遵守访问限制和速率；
- 避免重复下载未变化页面。

### Parser / Normalizer

- HTML 转 Markdown；
- 保留标题层级；
- 保留表格、列表、配方和引用；
- 移除导航、广告和页面噪声；
- 保留必要图片说明；
- 保存原始来源或可恢复快照。

### Version Tagging

明确记录：

- game edition；
- game version；
- mod loader；
- mod version；
- source revision；
- applicability status。

版本未知时保持 unknown，不静默假设适用。

## 9.5 检索与索引

推荐渐进建设：

1.  SQLite metadata/document store；
2.  SQLite FTS5 或等价全文索引；
3.  可替换 Embedding Provider；
4.  可替换 Vector Index；
5.  lexical + semantic hybrid retrieval；
6.  去重与排序；
7.  结构化 Entity/Fact Query。

不需要首期建立分布式向量平台或图数据库。

## 9.6 Structured Fact Store

适合结构化存储的内容：

- 矿物生成范围；
- 物品属性；
- 生物属性；
- 工具等级要求；
- 配方；
- 掉落；
- 方块交互规则；
- 维度约束；
- 实体关系。

每个事实必须保留 entity、property、value、type、version applicability、source document/section、extraction method、confidence/verification status 和 last verified time。

不确定的自然语言不能未经验证就转成权威事实。

## 9.7 增量更新

来源变化时：

1.  获取新版本；
2.  比较 content hash；
3.  定位变化章节；
4.  只重建受影响 chunks/indexes；
5.  保留有价值的来源修订历史；
6.  失效受影响缓存。

不能每次 Wiki 单页变化都重建整个 Knowledge Base。

## 9.8 Mind-facing API

建议提供语义明确的：

- `searchKnowledge(query, filters)`；
- `readKnowledge(reference)`；
- `getEntity(entityRef)`；
- `getRelated(entityRef)`；
- `queryFacts(entityRef, property)`。

具体名称以实际 Provider/Tool 约定为准。工具结果必须保留引用，Agent 可按需读取章节或证据。

## 9.9 验收

- [ ] 至少一个选定知识源可以导入；
- [ ] 文档结构和来源保留；
- [ ] 搜索返回精确 document/section reference；
- [ ] Agent 能只读取某个章节；
- [ ] 游戏/模组版本过滤正确；
- [ ] FTS 搜索可用；
- [ ] 向量检索后端可替换；
- [ ] Structured Fact 有证据引用；
- [ ] 来源更新只重建受影响内容；
- [ ] 冲突证据不会被无痕覆盖；
- [ ] Knowledge 不覆盖直接观察；
- [ ] 大文档不会默认注入上下文。

---

## 9.10 V3：结构原型、设计案例与可选领域知识

Knowledge 可提供有版本的空间结构原型、材料/建造规则、参考案例和设计模板。原型用于解释或生成候选，不补造当前世界事实；模板不等于项目已选择的蓝图，也不自动变成 Skill。

现有 Knowledge 核心类型只有 domain/document/section/chunk。结构化设计模板、图片/几何资产或原型查询如无法由现有文本读取表达，应由 L5.2 的可选、类型化领域扩展提供；不得通过 `as any` 假装它是 document，也不在 L5.0-G 设计完整资产检索平台。

当前项目蓝图的权威仍归项目资产。Knowledge 可以引用模板或导出的历史案例，但不能成为与项目竞争的可变蓝图事实源。

---

# 10. L5.3 — World Model

## 10.1 目标

维护 Agent 当前所知的世界状态，并让状态能够随观察、事件和执行证据持续更新。

World Model 不是游戏服务端的全知世界副本，也不是把所有地图、实体和区块完整复制进模型上下文。

它回答：

- 当前已知世界状态是什么？
- 哪些状态来自直接观察？
- 哪些状态来自历史或推断？
- 状态是什么时候观察到的？
- 哪些信息可能过期？
- 哪些区域或属性仍然未知？
- 两次观察之间发生了什么变化？

## 10.2 状态模型

概念上包含：

- World Identity；
- Entity / Object；
- Location / Region；
- State Property；
- Relation；
- Observation；
- State Revision；
- Change Event；
- Provenance；
- Freshness / Confidence。

字段必须按游戏抽象确定，不要为 Minecraft 的每一种方块建立通用 Core 特例。

## 10.3 Observation Integration

输入可以来自：

- Adapter Observation；
- P5 Event；
- L4 Execution Result；
- 可信环境快照；
- 其他 Provider。

更新时需要判断：

- 是新事实还是重复观察；
- 观察是否属于同一 World；
- 是否比现有事实更新；
- 是否与已有事实冲突；
- 是否只能更新局部状态；
- 是否需要保留旧状态作为历史。

## 10.4 Fact 与 Inference

必须区分：

- Observed：直接观察；
- Reported：Adapter/外部系统报告；
- Derived：通过确定性规则推导；
- Inferred：模型或认知模块推断；
- Unknown：没有足够信息。

推断不能伪装成观察。推断的输入证据和适用条件必须可追溯。

## 10.5 增量状态与历史

World Model 应避免每个 Tick 重建全量世界状态。

建议：

- 对变化对象增量更新；
- 保留重要状态修订；
- 对高频低价值变化做聚合；
- 对关键变化保留事件证据；
- 为查询提供 snapshot/revision；
- 对过期事实标记 stale，而不是直接假定仍然成立。

## 10.6 查询与投影

提供有界查询：

- 当前 Agent 附近的状态；
- 指定 Entity；
- 指定 Region；
- 特定属性；
- 指定时间范围的变化；
- 某项事实的来源和置信度；
- 当前未知或过期信息。

查询返回摘要和精确引用。World Model 不把完整世界状态自动发送给 L7。

## 10.7 与 Adapter 现有数据的关系

如果 Adapter 已经维护体素地图、实体状态、库存或其他权威游戏数据：

- 不要在 L5 复制一份同样的数据结构并维护双写；
- 通过稳定 Provider/Port 读取或订阅；
- L5 可以维护跨观察周期的认知投影和历史；
- 原始环境事实的权威来源仍由 Adapter/环境定义；
- World Model 的推断和摘要不能反向覆盖 Adapter 权威事实。

## 10.8 验收

- [ ] Observation 可增量接入；
- [ ] 不同 World 的状态隔离；
- [ ] observed/reported/inferred/unknown 区分；
- [ ] 时间和来源保留；
- [ ] 旧状态不会伪装成当前状态；
- [ ] 冲突事实可追溯；
- [ ] 查询有界；
- [ ] 不维护不必要的全量世界副本；
- [ ] 重启后必要状态可恢复；
- [ ] 不自动触发行动；
- [ ] 不将全知模拟器数据泄漏给 Agent。

---

## 10.9 V3：观测状态与计划对象隔离

World Model 可以有“项目 P 计划在此建工坊”的明确 planned 关系，但不会因此写入屋顶、墙面或产能作为 observed 事实。实际变化必须由合法观察/执行证据支持。

L5.4 可直接读取原生 SpatialFactsPort；无需先把整片空间复制到 World Model。L5.5 使用 World Model 状态和 SpatialAssessment 作为带版本依据，不能借设计更新反向覆盖原始事实。

---

# 11. L5.4 — Spatial Cognition

## 11.1 定位与规范依据

L5.4 的完整领域设计以本文件附录 A《Ludens L5.4 — Spatial Cognition：跨游戏、跨空间表示、按需分层的空间认知系统》为规范性依据。附录 A 是讨论收敛后的详细设计基线，不代表功能已经实现或性能已经验收。

核心决定：

**Adapter 维护合法观察得到的原生空间事实；L5 将这些事实按任务组织成可追溯、可渐进展开的空间认知；L7 决定何时使用这些认知；L6 管理游戏内 Skill；L4 执行行动。**

分层是按需使用不同尺度与不同解释层次，不是给每个游戏强制建立一套六层常驻地图。

## 11.2 解决的问题

空间地图能保存位置和观察，但不自动等于空间理解。L5.4 将地图、对象、图像和已有知识组织成适合推理的结构，回答：

- 当前已知区域由哪些空间部分组成，其边界、尺度和相对位置是什么？
- 哪些部分具有已证实的连接，连接在哪些条件下成立，哪些地方仍未知？
- 一个复杂结构有哪些已观察组件，它可能是什么，判断依赖什么证据？
- 从上次认知到现在，哪些空间事实、连接或解释发生了变化？
- 为回答当前问题，还缺少哪类观察，继续分析是否值得？

输出支持探索、选址、设施维护、空间约束检查和未来建筑设计，但不直接产生或执行游戏动作。

## 11.3 不做的事情

L5.4 不重建通用 SLAM，不重新实现世界地图，不统一所有游戏物理，不替换现有导航，也不建立自主建筑施工系统。

- 不把所有游戏空间变成 Minecraft 式体素；
- 不要求预先枚举所有结构；
- 不训练专用空间大模型；
- 不将 GNN、全局 ESDF、动态图数据库、全量本体推理或复杂动态图算法列为第一版前置条件；
- 不建立第二个导航系统；
- 不在 L5 维护可独立写入的第二份原始地图。

## 11.4 三个正交维度

不得将以下三个维度压缩成一个 `level`：

| 维度       | 含义                                             |
|:-----------|:-------------------------------------------------|
| 空间尺度   | 局部细节、空间单元、结构集合、区域概览           |
| 表示与解释 | Geometry、Topology、Organization、Interpretation |
| 认识状态   | 观察状态、分析完整性、结论适用性、语义确定性     |

查询局部连接不必先识别完整建筑；结构类型判断不意味着已观察完整边界；历史几何可用于概览，但不能证明当前通行。

## 11.5 跨游戏空间表示

统一空间查询和认知结果合同，保留底层原生表示：

| 表示族             | 表达方式                   | 不得做的转换                       |
|:-------------------|:---------------------------|:-----------------------------------|
| 2D 网格/平面几何   | 两轴坐标与平面区域         | 不增加虚构第三轴                   |
| 分层空间           | 每层独立空间及显式跨层连接 | 不因平面坐标相同而合并/连通        |
| 高度场             | 平面参数与高度函数         | 不假设下方没有洞穴或多重表面       |
| 3D 体素            | 三轴空间、占用/材料/证据   | 不作为唯一通用认知格式             |
| 表面/网格/对象几何 | 原生几何引用及支持操作     | 未提供的内部体积保持未知           |
| 纯拓扑             | 节点、边、方向、条件和来源 | 无坐标时不输出精确距离、面积或方位 |

等距画面不自动意味着 2D；横版画面中的”上方”不自动等于世界北方；屏幕坐标没有合法 Frame 绑定时不能变成精确世界坐标。

## 11.6 空间输入端口：SpatialFactsPort

`SpatialFactsPort` 是 L5.4 消费的只读事实合同，由 Adapter/游戏集成层实现。它描述能读取什么，不要求 Adapter 实现房间、要塞或功能区理解。

| 操作                       | 职责                                           |
|:---------------------------|:-----------------------------------------------|
| `describe`                 | 空间、Frame、原生表示、支持操作、精度与限制    |
| `readWindow`               | 按范围/图种子、字段和预算读取有界快照或引用    |
| `validateRefs`             | 验证依赖引用仍一致、已改变、不可访问或无法验证 |
| `subscribeChanges`（可选） | 只报告已接受事实变化，轻量入队                 |
| 原生几何/通行查询（可选）  | 保留主体、规则、时效和证据的类型化查询         |

L5.4 复用 L5.0 的 Provider 生命周期、权限、取消和错误合同，不再建立 Extension Host。

一次读取必须有范围、分区数、元素数、字节和期限限制。结果需要区分已观察为空、从未观察/遮挡、已保存但未驻留、读取失败/后端离线、预算未扫描和属性不完整。它们不能互相替代。

## 11.7 空间输出的三类记录

| 记录                | 作用                           | 生命周期                      |
|:--------------------|:-------------------------------|:------------------------------|
| `SpatialProjection` | 查询的几何、拓扑和组织视图     | 可重建、有界缓存、可淘汰      |
| `SpatialEntity`     | 被持续引用的地点或空间实体身份 | 少量持久记录，不复制原始几何  |
| `SpatialAssessment` | 对关系、类型、功能或变化的判断 | 带证据和适用版本，可失效/替代 |

临时生成的表面不需要永久实体 ID。投影边界变化不自动表示长期实体被删除或新建。几何数据尽量使用引用，不在每一层重复复制完整 cell/voxel 列表。

## 11.8 关系与结论语义

至少区分几何关系、组织关系、拓扑关系、主体条件关系和领域解释。`contains` 与 `part_of` 不等价。几何连接不等于主体可达，主体可达不等于行动授权。

认知结果分别表达请求完成状态、证据覆盖范围、结论状态（supported / hypothesis / contradicted / undetermined）和引用版本有效性。`complete + undetermined` 是有效结果：算法已完成，但证据不足以判断。

## 11.9 空间算法与多尺度组织

第一版按输入表示选择算法：

- 2D 网格：有界标签、边界边提取、区域邻接；
- 3D 体素：表面面片、自由空间标签、局部接口；
- 分层空间：层内分析与显式跨层连接；
- 高度场：高度变化、表面区域和原生通行接口；
- 原生几何：使用声明的几何查询或受限局部采样；
- 纯拓扑：节点/边查询和局部子图。

推荐”局部可重建片段 + 稀疏接口图”。计算分区是限制工作量的手段，不是语义对象。未知接缝保留候选，不创建确定连通边。

同尺度几何归并与跨尺度语义聚合分开。开放环境可以保持为部分观察的开放区域，不强制拆成房间。局部更新可能影响宏观连通；局部重算不能自动证明全局分离。

## 11.10 领域解释、Knowledge 与视觉

L5.2 提供游戏/版本专属结构原型和规则；L5.4 运行有界解释流程：以几何/视觉线索检索少量候选知识，分别记录支持证据、反证和未观察特征，必要时执行有界局部分析，输出候选标签和理由。

原型特征只能提出假设，不能补造内部房间、宝箱、敌人、资源或坐标。VLM 是补充证据，不替代地图；截图视觉关系不能自动变成几何连接。普通几何/拓扑查询默认不调用模型；只有显式授权的 `interpret` 才可使用模型预算。

## 11.11 增量更新、失效和身份

感知热路径只更新失效状态，不执行分割、全图遍历、知识检索或模型调用。

- 已接受事实变化 → 轻量通知/分区代际更新；
- 去重 dirty ticket；
- 有查询或获准预计算时有界读取与重算；
- 提交前验证依赖版本；
- 发布新投影。

未观察范围也属于依赖。否则新数据进入原未知区域时，旧的空结果可能永远不失效。

局部几何、材料属性、证据有效性、驻留状态、主体模型、知识/算法版本和空间作用域应尽可能区分依赖；后端只有粗版本时保守失效，不伪造细粒度保证。

ProjectionRef 与 SpatialEntityRef 分离。合并、拆分和消失必须有明确身份规则；不再观察到对象与明确观察到消失不同。缓存淘汰不等于实体消失。

## 11.12 调度、预算与性能

空间分析必须有界：范围、元素、分区、图节点/边、关系候选、快照字节、临时缓冲、输出字节、模型调用、期限和并发都应计入预算。

认知任务优先级低于事实摄入和当前游戏执行。压力下缩小范围、延后或返回 partial，不得影响导航/控制热路径。

`async` 不会自动把 CPU 计算移出事件循环。持续 CPU 密集任务使用有界 Worker 池；第一版从少量 Worker 开始，按实测调整。专项设计给出的预算参数是待实测校准的初始建议，不是现有性能承诺。

## 11.13 MindRuntime 渐进披露

建议少量语义入口：

| 操作        | 用途                                     |
|:------------|:-----------------------------------------|
| `overview`  | 当前范围的主要对象、连接、状态和未知摘要 |
| `inspect`   | 展开对象/投影，按字段读取几何或证据      |
| `relate`    | 回答明确的相对位置、包含、连接问题       |
| `compare`   | 比较可访问版本或保留的变化摘要           |
| `interpret` | 检索领域知识并解释结构/功能              |

不把每个几何函数都注册成 LLM Tool，也不把空间查询注册成 L6 游戏 Skill。L5 返回摘要和精确引用，L7 决定选择和注入哪些内容。

## 11.14 Minecraft 首个真实事实后端

专项设计指定 `LudensAgent/curio-minecraft-3d-memory` 为首个真实空间事实后端，静态核对基线为 `2fab1c7ee98191a2f81a7a19a138ddec7f9681f3`。这只是指定提交的静态核对，不代表当前部署版本、全仓审计、基准或游戏验收。

复用 `VoxelMap`、`cellAt()`、`sectionAt()`、`subscribeChanges()` / `ChangeReport`、Section/cell 版本、Manual Residency / Working Set 和现有地点/资源/容器 facts。禁止 L5 独立维护第二份可写体素地图、跨 await 持有 live Section 引用、反复深拷贝大窗口或隐式触发全量 checkpoint。

最小桥接流程：校验 scope/Frame/权限/表示 → 确定有界 Section 和 halo → 使用既有工作集准备数据 → 有界复制事实和版本 → 释放后端 Lease → L5 分析不可变快照 → 提交前验证依赖版本。

## 11.15 L5.4 四个完整交付批次

| 批次                                       | 目标                                               | 主要交付                                                                |
|:-------------------------------------------|:---------------------------------------------------|:---|
| S1 — 合同、事实桥接与范围基线              | 同一入口读取不同表示的有限空间，不生成虚构几何     | SpatialFactsPort、Minecraft bridge、2D/分层/拓扑 fake、预算和版本基线   |
| S2 — 局部几何、拓扑与按需投影              | 在受限范围内理解空间部分、边界和连接               | 几何/连通内核、分区 halo、稀疏接口图、overview/inspect/relate           |
| S3 — 多尺度组织、增量更新、身份与历史      | 重复观察和局部变化不导致过期失控或数据无限增长     | 多尺度聚合、dirty ticket、依赖失效、实体身份、合并/拆分/别名            |
| S4 — 领域解释、视觉接入、L7 使用与最终验收 | Agent 用少量上下文理解游戏专有结构并保留证据与未知 | Knowledge 原型、可选 VLM、信息需求、P3/P7 映射、真实 Minecraft 场景验收 |

## 11.16 L5.4 完成条件

- [ ] 统一合同可消费 2D、分层、3D 体素和纯拓扑，不伪造缺失维度；
- [ ] 原始空间事实只有其所属后端负责更新；
- [ ] SpatialFactsPort 有界、只读、版本可验证；
- [ ] Geometry/Topology/Organization/Interpretation 可分开请求；
- [ ] 空间连接、主体可达、行动授权分别表达；
- [ ] 未知、遮挡、未驻留、读取失败和预算截断分开；
- [ ] Projection、Entity、Assessment 生命周期分开；
- [ ] 局部可重建片段和稀疏接口图不会随访问次数碎片化；
- [ ] 增量失效和版本验证不会产生过期肯定结论；
- [ ] 查询、缓存、快照、关系候选、并发和输出有界；
- [ ] 不影响导航和执行热路径；
- [ ] L7 可渐进读取摘要、对象和证据；
- [ ] 至少一个真实 Minecraft 后端场景可重复验收；
- [ ] 性能数据区分静态设计、离线重放、在线游戏和真实基准。

## 11.17 与 L5.5 设计与施工规划的对接

建筑设计消费本模块提供的场地区域、几何约束、可用尺度、已知障碍/水域、现有空间对象、关系、未知和证据。具体目标状态由 L5.5 设计为版本化 Blueprint，候选施工工作由 Project Planning + 建设扩展组织。

L5.4 不拥有 Blueprint Store，不生成施工任务队列，不做材料采购或自动建造。场地判断不等于设计认可，也不等于动作授权。建设完整规范见第 12 章；本章与附录 A 的空间底座职责保持不变。

---

# 12. L5.5 — General Cognitive Core 与设计/项目规划

## 12.1 目标与组织原则

L5.5 消费 Memory、Knowledge、World Model、Spatial Cognition 等公开接口，提供估值、分析、设计、计划和反思。L7 保有意图、选择和行动授权。

本轮增加的是 **Construction Design & Planning**，作为 L5.5 的领域扩展。它不取代原有经济认知、项目管理或环境设施认知，也不是新的常驻“建筑 Agent”。

## 12.2 通用认知领域模型

- **Asset（经济资源）**：可持有、消耗、分配、交换或投入目标的有限资源；数量、单位、可访问性、承诺、时间和不确定性由事实支撑。它不等于设计文件。
- **Project Asset（项目产物）**：项目拥有的需求、设计、蓝图、计划或评估等版本化资产；使用共享资源引用，不把文件版本当成物资数量。
- **Cost**：资源、时间、风险、耐久、空间占用和机会成本；保留依据与未知因素。
- **Goal**：希望达到的状态，来源不自动等于优先级或执行许可。
- **Project**：Agent 已确认的长期意图及其产物、里程碑、承诺、依赖、阻塞和证据；不是自动工作队列。
- **Decision Context**：与当前决策有关的观察、目标、资源、候选、证据和偏好；不要求每个原子动作完整重建。

## 12.3 通用项目底座 + 可插拔领域能力

项目底座只理解要求、资产引用、任务依赖、资源约束、版本、状态和证据。它不知道“屋顶”“下界砖”或任何固定施工次序，因此也能服务探索、研究、生产、贸易和维护项目。

设计/建设扩展把领域问题映射到这个通用模型：根据用途、场地和资源形成布局候选；对选定设计计算组成与材料；解释工作依赖和阻塞；把真实效果与目标比较。它不把建筑规则写入通用项目底座。

复用既有 Goal/Project 语义和 Core workspace 接线，不建立第二套目标事实源。具体项目持久化仍属于后续 L5.5；当前 L5.0 只有共享合同，不存在可直接复用的生产“项目资产数据库”。

## 12.4 四类数据分开保存与引用

| 数据 | 回答的问题 | 权威归属 | 不能代替 |
|---|---|---|---|
| 空间地图/已知世界状态 | 最后合法观察到什么？ | 原生事实后端 / L5.3 状态投影 | 蓝图目标或尚未发生的成果 |
| Blueprint | 希望最终变成什么？ | L5.5 项目设计资产 | 当前地图、执行命令、完成证明 |
| ConstructionPlan | 可以怎样组织从现状到目标的工作？ | L5.5 规划产物 | 有效授权或运行中队列 |
| Execution / Progress Evidence | 实际做了什么、确认了什么？ | 执行事实及观察证据；项目保存引用 | 设计意图、预计产量或计划状态 |

项目可以引用四者，但不能把四者合并为一个“建筑对象”。World Model 可记录“存在一个计划中的项目”的事实，不能把设计中的屋顶填入 observed 世界状态。

```text
Project：湖边工坊
├── Requirements@revision
│   用途、尺寸要求、风格、资源约束和由 Agent 确认的取舍
├── Blueprint@revision
│   目标布局、组件、约束与验收要求
├── SiteEvidenceRefs
│   设计时依据的空间事实、投影、世界/Frame 与版本
├── ConstructionPlan@revision
│   工作项、依赖、材料需求、候选安排、前提与验收条件
└── ProgressEvidenceRefs
    已执行事实、观察到的成果和仍未验证的部分
```

上图是领域概念，不是当前已存在的 API/schema；L5.0-G 只用测试本地类型验证共享引用能够承载它。

## 12.5 Blueprint 是目标状态资产

蓝图的通用语义包括目标对象、组成关系、空间约束、功能要求和验收条件。具体几何通过适用表示提供，不定义成通用 `BlockPlacement[]`。

| 游戏空间/规则 | 可能的表达 | 必须保留的边界 |
|---|---|---|
| 2D | 地块、建筑占位、道路和区域布局 | 两维坐标，不虚构第三轴 |
| 分层/2.5D | 楼层、跨层连接、设施布局 | 层号与真实距离分开 |
| 3D 体素 | 组件、体素目标、方块状态和朝向 | 方块清单只是特定展开结果 |
| 连续 3D | 对象实例、姿态、连接点、装配约束 | 单位、Frame、误差与支持操作明确 |
| 其他无度量规则 | 功能关系或槽位等目标 | 不支持几何时返回能力缺口，不造坐标 |

表示扩展提供 schema、版本和限制；L5.4 的观察几何与蓝图的目标几何可以共享引用/表示规则，但不能共享“已存在”的判断。

## 12.6 设计资产、参考模板、可执行 Skill

- 具体项目蓝图属于项目资产；其内容不可因“当前默认设计”改变而静默换版。
- 设计模板、历史案例和参考图可由 Knowledge/资产检索提供，保留来源及适用规则。被引用为模板不代表项目已经选用，更不代表现实中存在该结构。
- 参数化、可执行且符合 Skill 合同的建造做法，才属于 L6。发布 Skill 是独立授权和验证流程，不从保存 Blueprint 自动发生。

“一座 17×13 的湖边工坊设计”与“读取指定蓝图、按授权分区施工、回报实际差异”不是同一类资产。同一设计可以由不同做法执行，同一做法也可以处理不同设计。

## 12.7 设计认知的输入与输出

输入由公开接口获得：

| 输入 | 来源 |
|---|---|
| 用途、风格、尺寸、保护约束、预算意愿 | L7 明确委托的要求 |
| 场地、范围、已有几何、未知、冲突候选 | L5.4 Spatial Cognition |
| 原生规则、材料特性、结构原型、参考案例 | L5.2 / 游戏领域知识 Provider |
| 当前库存、已建设施、环境状态 | L5.3 / 事实 Provider |
| 成本、稀缺性、机会成本 | L5.5 经济认知 |
| 施工经历与历史取舍 | L5.1 Memory |
| 可用做法及限制的只读快照 | 组合层提供的 L6 能力描述；不直接依赖 L6 内部类型 |

输出是一个或多个设计候选、约束检查、估计成本、未知因素、证据依赖和可比较说明。默认不替 L7 选择“最佳”方案。若 L7 明确委托在给定目标函数和硬约束内优化，优化器只能在该授权设计范围内计算，不能改建造目的或偷偷增加资源预算。

## 12.8 LLM 与确定性算法的分工

构思、风格比较、模糊要求澄清和解释可以使用显式授权的模型子任务；尺寸展开、组件计数、碰撞候选、规则验证、材料统计等优先使用确定性算法或领域规则 Provider。

模型调用有次数、时间、成本和输出预算；没有模型授权时不隐式调用远端模型。模型生成的布局是候选，不因语法正确就成为合法、可执行或已验收方案。

设计计算不得启动常驻自主 Agent，不得不断自主重画以替代用户/Agent 选择；已选设计的修改是显式版本操作。

## 12.9 场地绑定与知识适用性

蓝图版本关联设计时使用的 world/space/frame、场地范围和事实版本。模板中的局部坐标必须显式绑定到场地，不能把屏幕位置当作世界坐标，也不能跨世界复用旧场地绑定。

知识来源必须记录游戏/规则版本；知识未知或不适用时，输出适用性缺口，不改写原始观察。场地有未观察区域时，可输出带条件的设计候选，但不能声称清理成本为零或不存在障碍。

设计依据发生变化时，将相关检查标为需要复核；不必因此删除蓝图，也不自动修改蓝图迎合新地形。是否修订、暂停或放弃由 L7 决定。

## 12.10 施工规划：计划而非队列

施工规划把目标、现状、规则和可用方法转成工作项、依赖、资源需求、阶段、验收条件、候选顺序与阻塞。依赖来自实际条件，不是框架写死的“地基 → 外墙 → 屋顶”建筑攻略。

例如可报告：西墙材料充足且前提已验证；工作区仍有空间冲突；屋顶需要额外材料和高处作业能力。这是候选安排，不代表三项工作已排入 L4。

规划时区分：设计数量、预计消耗、已承诺资源、实际消耗、当前可访问库存和未知成本。材料替换建议需要 L7/已授权设计规则确认，不能因为某材料不足就自动修改外观或用途。

工作依赖图是可分析产物，不与 Runtime 的程序计数、重试队列、锁或取消状态双写。将计划编译/解析为具体执行描述属于后续接线与能力路径，不在项目模块实现第二个执行器。

## 12.11 有边界的阶段授权

L7 可以一次授权一个阶段，不需要每放一个对象都调用 LLM。概念性授权示例如下：

```text
目标：完成一层外墙
设计：Blueprint v7 的精确引用
计划：ConstructionPlan p3 的精确引用（如本次使用）
场地：指定世界、空间、Frame 和相关事实锚点
允许投入：指定材料、数量和执行预算
允许局部调整：既定范围内调整施工顺序
禁止：修改布局、拆除现有设施、采用未批准替代材料
返回/暂停条件：完成、取消、超预算、关键前提变化或不可恢复阻塞
验收：以要求的观察证据验证目标，而非仅看动作返回成功
```

这是职责说明，不在 L5.0 新增公开 Grant/ExecutionBinding 类型。真正授权结构、执行接纳和预算执行由 L7/Core、L6、L4 对应阶段定义。

L4 处理已授权工作的运行生命周期、预算和冲突；逐格移动、瞄准和放置由技能实现、导航辅助与 Adapter 协作，不能全部硬编码进通用 L4。正常局部调整应在 Skill/授权合同内；换目标、改设计、增加投入或扩大动作范围必须回到上层。

## 12.12 版本锁定、修改与进行中工作

蓝图与施工计划各有自己的版本。批准 Blueprint v7 不等于批准所有未来版本；Plan p3 依赖哪些 Blueprint/场地/能力快照，需要精确记录。

创建 Blueprint v8 时：

1. 保存新的目标资产版本，保留 v7 的可追溯身份；
2. 分析 v8 相对 v7 的修改及受影响的计划和已验收成果；
3. 将受影响的未执行工作标记需要重评，不能直接热替换 L4 输入；
4. 由 L7 决定继续旧授权、取消、暂停或在明确边界切换；
5. 新执行描述绑定新版本并重新验证相关前提。

旧授权是否继续有效取决于其前提和当前事实；不是“一律继续旧版”，也不是“出现新版就自动取消”。引用的旧内容已不可访问时，报告阻塞，不能把 latest 当作等价替代。

## 12.13 进度评估与验收证据

项目进度从事实回流，而不是计划自我打勾。至少区分：请求已接受、执行已开始、动作/阶段已结束、世界变化已观察、目标条件已验证。

L5 的 assessment 消费相关证据，比较指定设计版本与实际状态，输出已验证、未验证、偏差、未知、受阻和待复核部分。它不能伪造 L4 executionId/终态，也不能因 L4 completed 自动宣布整个工坊完成。

自动更新可确定的事实投影不等于自动选目标；仅在已确定的验收规则和真实证据足够时记录相应条件成立。目标取消、方案替换、额外材料承诺和接受未达标结果仍由 L7 决定。

## 12.14 资产保存与引用复用

Blueprint、ConstructionPlan、设计评估及其版本由项目模块拥有。复用 ResourceRef、证据引用、版本策略、权限、生命周期和现有存储基础；不额外建设与项目平行的“建筑数据库”。

复用机制不意味着当前已经有项目 Store。L5.5 实现时选择一个内聚的项目资产存储接缝，明确不可变版本、保留、恢复和被引用内容保护；不强迫 Memory/Knowledge 后端承担项目设计权威。

不把全部体素目标复制到 Memory、World Model、每个计划节点和每次模型上下文。大型几何内容采用有界读取、组件引用或内容产物引用，展开按需发生。

## 12.15 最小逻辑组织

```text
packages/cognitive-resources/src/
├── spatial/                     # L5.4；理解现有空间
└── cognition/                   # L5.5；名称以实际仓库约定为准
    ├── projects/                # 通用项目、产物、里程碑、承诺和证据
    ├── economics/               # 资源、成本与机会成本
    ├── environment/             # 设施运行与维护认知
    └── construction/            # 建设领域扩展
        ├── design/              # 要求 → 候选设计
        ├── blueprints/          # 目标资产及表示适配
        ├── planning/            # 分解、依赖、材料、候选安排
        └── assessment/          # 目标与实际结果比较
```

这是职责布局，不要求当前创建所有空目录，也不要求每个目录独立 Manager/package。游戏特定块规则、建造菜单或装配约束通过领域扩展提供，通用项目模块不需要知道具体 SDK。

## 12.16 后续建设扩展的完整交付单元

| 单元 | 工作 | 退出证据 |
|---|---|---|
| C1 设计要求与项目资产 | 要求、目标表示、版本、场地和来源绑定；复用项目底座 | 两种不同表示的设计可引用；计划不污染观察状态 |
| C2 候选设计与规划 | 候选布局、验证、成本、依赖、材料和阻塞 | 输入证据可追溯；输出可比较但不自动执行 |
| C3 差异和进度分析 | 设计版本与真实变化比较，版本影响与复核 | 动作结束不冒充目标完成；v8 不替换运行中 v7 |
| C4 受控端到端接线 | L7 授权、L6 做法、L4 运行、Adapter 事实回流 | 有界阶段可持续推进；越界变化退回 L7 |

这些是 L5.5 内部的建设交付单元，不是现在 L5.0 的任务。C1/C2 可用公开端口和固定 fixture 验证；C4 的真实执行需要 L6/L4/Adapter 对应实现，不能用 Fake 宣称实机完成。

## 12.17 建设能力验收不变量

- 蓝图不存在于 observed 世界事实中；允许明确的 planned 引用，禁止目标几何冒充现实。
- 设计、计划、执行描述和证据具有不同身份与版本职责。
- 2D、分层、体素和连续几何不强制归一为方块放置列表。
- 场地未知不等于可用、空地或零成本。
- 搜索到模板、保存蓝图、选择方案、授权执行和验收完成不是同一个状态迁移。
- 缺材料、发现碰撞、产生新设计都不自动启动采集、拆除或重建。
- 运行中的阶段绑定精确蓝图；读取失败不回退 latest。
- L5 的候选工作图不能自行驱动 L4；在合法授权内的 L4 执行不要求逐块询问模型。
- Blueprint 不能替代 ProgressEvidence，Skill 回执不能替代所要求的实际效果验证。
- 当前资源/项目状态与场地版本变化后，按依赖复核，不无限重算整个项目。

---

# 13. Economic Cognition：内部 P1–P7

经济认知是 Cognitive Core 的一个领域，不是整个 L5。其内部阶段沿用既有设计中的 P1–P7 编号。

## 13.1 依赖关系

``` mermaid
flowchart TD
  P1["P1 Resource Economy"]
  P4["P4 Opportunity Cost"]
  P2["P2 Stock Policy"]
  P3["P3 Project Planning"]
  P5["P5 Economic Memory"]
  P6["P6 Personal Projects"]
  P7["P7 Behavioral Traits"]

  P1 --> P4
  P1 --> P2
  P4 --> P3
  P2 --> P3
  P3 --> P5
  P4 --> P5
  P5 --> P2
  P5 --> P4
  P6 --> P3
  P7 --> P6
  P7 --> P4
```

这不是严格的单向流水线：

- P1 提供资源事实和估值因素；
- P4 提供行动权衡；
- P2 维护 Agent 自己形成的储备意图；
- P3 管理长期项目和承诺；
- P5 用真实经历修正 P1/P2/P4；
- P6 是自主目标来源之一，复用统一项目生命周期；
- P7 影响目标吸引力和决策偏好，不直接触发动作。

## 13.2 P1 — Resource Economy

核心问题：Agent 如何理解资源、稀缺性、用途和价值？

工作：

- 读取当前库存和可访问资源；
- 区分可用、已承诺、已预留和不可访问资源；
- 建立资源用途和转化关系；
- 分析当前需求与未来需求；
- 估计稀缺性和获取成本；
- 保留价值形成依据和不确定性。

交付：

- Asset Snapshot；
- Resource Use / Transformation Facts；
- Valuation Factors；
- Acquisition / Consumption Cost。

P1 不负责自动采集或消费资源。

## 13.3 P4 — Opportunity Cost

核心问题：Agent 如何权衡行动收益、时间、风险和替代机会？

工作：

- 对候选方案组织成本与收益因素；
- 分析资源、时间、风险、耐久和空间成本；
- 比较替代方案；
- 估计延迟、放弃其他机会的代价；
- 输出解释性分项和未知因素。

交付：

- Candidate Evaluation；
- Cost / Benefit Breakdown；
- Risk Estimate；
- Opportunity Cost。

P4 不选择最终方案，不执行行动。

## 13.4 P2 — Stock Policy

核心问题：Agent 如何形成并维护资源储备意图？

工作：

- 表达 Agent 已确认的储备意图；
- 计算库存与储备意图之间的缺口；
- 关联目标和项目的资源承诺；
- 允许 Agent 检查、调整或取消储备意图；
- 在资源事实变化时更新分析。

交付：

- Stock Policy；
- Commitment；
- Stock Gap。

P2 不因库存低于阈值自动启动采集。

## 13.5 P3 — Project Planning

核心问题：Agent 如何组织和推进长期项目？

工作：

- 复用既有 Goal System；
- 表达项目和里程碑；
- 表达依赖和资源承诺；
- 跟踪项目状态、阻塞和证据；
- 记录项目变化；
- 向 Agent 提供进度和缺口。

交付：

- Project；
- Milestone；
- Dependency；
- Budget / Resource Commitment；
- Project Status。

项目管理不创建第二套 Goal System，也不自动生成执行队列。

## 13.6 P5 — Economic Memory

核心问题：Agent 如何利用过去的经济经历修正判断？

工作：

- 识别重要经济事件；
- 关联真实消耗、获取和项目结果；
- 使用通用 Memory Interface；
- 将事实与反思解释分开；
- 检索相似经历；
- 根据新证据降低置信度或修订判断。

交付：

- Economic Event Summary；
- Memory References；
- Reflection；
- Updated Valuation Evidence。

不需要建立独立经济记忆数据库。P5 使用通用 Memory Interface，不依赖 Hindsight 内部 API。

## 13.7 P6 — Personal Projects

核心问题：Agent 如何形成非生存性、自主兴趣项目？

工作：

- 支持 Agent 表达愿望；
- 保留愿望来源和理由；
- 支持 Agent 决定是否转成项目；
- 复用统一 Project Lifecycle；
- 允许长期暂停；
- 不要求个人项目具有经济收益。

交付：

- Desire / Interest Candidate；
- Personal Goal Proposal；
- Personal Project Support。

P6 不自动创建、启动或取消项目。

## 13.8 P7 — Behavioral Traits

核心问题：Agent 如何从长期行为中形成并调整个人倾向？

工作：

- 汇总长期行为证据；
- 形成候选 Trait；
- 区分稳定倾向和情境行为；
- 根据新经历调整置信度；
- 保留 Trait 的来源和修订；
- 让偏好作为决策因素之一。

交付：

- Behavioral Trait；
- Supporting Evidence；
- Trait Confidence / Context；
- Trait Update。

一次行为不能立即形成稳定人格；Trait 不自动生成行为任务。

## 13.9 Economic Cognition 推荐 MVP 顺序

建议顺序：

1.  P1 Resource Economy；
2.  P4 Opportunity Cost；
3.  P2 Stock Policy；
4.  P3 Project Planning；
5.  P5 Economic Memory；
6.  P6 Personal Projects；
7.  P7 Behavioral Traits。

P1 与 P4 先建立最小协作，避免经济模块退化成简单库存统计。P5 不等待独立经济记忆后端；P6 使用统一项目生命周期；P7 最后实施，需积累足够真实经历。

## 13.10 触发频率

不要让七个模块在每个原子动作后都运行一次完整 LLM 推理。

| 模块 | 建议触发                                  |
|:-----|:------------------------------------------|
| P1   | 相关库存、用途、成本或目标发生变化        |
| P2   | 重要资源变化、目标变化或 Agent 主动检查   |
| P3   | Agent 创建/修改项目或关键条件变化         |
| P4   | Agent 比较候选方案时                      |
| P5   | 重要经济事件、项目阶段结束或 Agent 反思时 |
| P6   | 好奇心、经历或偏好触发，不固定定时派发    |
| P7   | 累积足够行为证据或阶段性反思              |

结构化状态更新和简单计算由代码完成。需要解释复杂上下文、生成候选目标或反思时再调用 LLM。

---

## 13.11 V3：经济认知与建设规划协作

Economic P3 的 Project Planning 仍为通用项目能力。建筑扩展使用其项目、里程碑、依赖、资源承诺和证据合同，不把外墙、屋顶或指定物品加入通用项目模型。

P1/P4 提供材料用途、预计投入、获取成本与机会成本，P2 提供 Agent 已确认的储备约束，P5 保存真实经济结果。不能因为建设方案成本更低就自动替换 Agent 选定风格，也不能因材料缺口自动采集。

---

# 14. Environment & Infrastructure Cognition

该领域与 Economic Cognition 并列，是 L5.5 的重要认知方向。

## 14.1 核心问题

Agent 如何理解自己建立或维护的设施是否正常运行？哪些部分需要检查、维护或改善？

它不是单纯的建筑识别，也不是自动施工系统。

## 14.2 管理对象

可包括：

- 农田；
- 牧场；
- 生产设施；
- 仓储；
- 交通设施；
- 桥梁和道路；
- 能源/动力设施；
- 居住和工作空间。

具体对象由游戏抽象和 Adapter 提供，不在通用 Core 硬编码 Minecraft 方块规则。

## 14.3 主要认知能力

- Facility Identity：设施身份；
- Facility Structure：组成部分与空间关系；
- Operational State：运行状态；
- Production State：生产输入、输出和效率事实；
- Maintenance State：维护状态；
- Fault Diagnosis：异常与可能原因；
- Improvement Analysis：候选改善方向；
- History：建设、改动、损坏和维护经历。

## 14.4 生命周期

``` text
Recognize / Register
       │
       ▼
Observe Operational State
       │
       ▼
Detect Change / Anomaly
       │
       ▼
Diagnose Possible Cause
       │
       ▼
Report Maintenance / Improvement Options
       │
       ▼
Agent Decision
       │
       ▼
L6 Capability + L4 Execution
       │
       ▼
Verify Result and Update Evidence
```

认知模块可以提出维护建议，但不自动收割、补种、修理或改造。

## 14.5 验收

- [ ] 能读取设施结构和状态；
- [ ] 能区分正常、异常、未知；
- [ ] 能关联历史维护记录；
- [ ] 能给出诊断依据；
- [ ] 不将推断当成确定故障；
- [ ] 不自动创建施工任务；
- [ ] 不直接调用游戏动作；
- [ ] 执行结果可回流更新设施状态。

---

## 14.6 V3：维护与重新设计的边界

设施维护认知解释运行状态和维护需求；建设设计扩展产生改善方案、蓝图修订和计划候选；二者复用项目底座和证据。异常诊断不自动授权拆除，设计意图不证明设施已经恢复运行。

维护后再次验收以当前合法事实为准，不以维修命令成功或目标蓝图完整作为功能正常的证明。

---

# 15. 其他通用认知领域的扩展原则

L5 不应在第一版一次性实现所有认知学科。后续可以根据真实场景增加：

| 领域                        | 主要问题                               | 依赖                             |
|:----------------------------|:---------------------------------------|:---------------------------------|
| Motivation                  | 当前有哪些需求、驱动力和兴趣？         | Memory、World Model、Preferences |
| Temporal Cognition          | 事件顺序、周期、时限和变化趋势是什么？ | World Model、Memory              |
| Risk Cognition              | 潜在损失、危险和不确定性是什么？       | World Model、Knowledge、Memory   |
| Physical / Causal Cognition | 物理机制、因果关系和状态转移是什么？   | Knowledge、World Model           |
| Social Cognition            | 其他主体的关系、意图和互动模式是什么？ | Observation、Memory、Knowledge   |
| Behavioral Modeling         | 长期行为中形成了哪些稳定但可变的倾向？ | Memory、Reflection               |

新增领域必须满足：

1.  有清晰的问题边界；
2.  有真实数据来源；
3.  不重复已有认知模块；
4.  能以独立 Provider/Query 或 Cognitive API 接入；
5.  输出证据、置信度和未知因素；
6.  不拥有 Agent 最终决策权；
7.  不自动触发游戏动作。

---

---

# 16. L5.6 — Cognitive Integration & Learning

## 16.1 目标

让 L5 的不同资源与认知模块能够被 L7 按需组合，并让真实经历逐步改善未来认知。

L5.6 不建立一个中央认知大脑替代 MindRuntime。它建立的是跨模块的协作规则、证据回流和长期学习机制。

## 16.2 按需认知组合

示例：Agent 考虑建设一座桥。

可能按需查询：

- World Model：当前河流、岸线和环境状态；
- Spatial Cognition：空间结构、通路和地标；
- Knowledge：材料、建筑规则和技术知识；
- Memory：过去的建造经历；
- Economic Cognition：材料成本和资源储备；
- Risk Cognition：危险和潜在损失。

之后由 L7 综合信息并决定是否建造、采用什么方法和投入多少资源。

不是每个建造动作都必须调用所有模块。简单操作不应触发完整认知流程。

## 16.3 证据回流

``` text
World Observation / Execution Evidence
                │
                ▼
       World Model Update
                │
       ┌────────┴────────┐
       ▼                 ▼
  Memory Candidate   Domain Event
       │                 │
       ▼                 ▼
  Reflection        Cognitive Update
       │                 │
       └────────┬────────┘
                ▼
       Agent Reviews / Decides
                │
                ▼
     Goals / Preferences / Projects
```

实际结果与解释必须分开保存。不能把一次成功归因于某个策略而忽略其他条件，也不能因为一次失败就自动废弃一个长期方法。

## 16.4 Learning Lifecycle

建议区分：

1.  Experience Captured；
2.  Evidence Validated；
3.  Reflection Candidate；
4.  Pattern / Hypothesis；
5.  Agent Review / Acceptance（按具体能力策略）；
6.  Updated Cognitive State；
7.  Future Evidence；
8.  Revision / Confidence Adjustment。

不同领域可以采用不同的学习策略，不强求统一的 LLM 反思流程。

## 16.5 行为与目标自主权

L5 可以：

- 计算资源价值；
- 发现库存缺口；
- 提供候选储备意图；
- 管理 Agent 已确认的项目；
- 分析行为倾向；
- 提醒潜在风险；
- 提供可选改善方案。

L5 不得仅因分析结果自动：

- 采集、制作、交易、种植或建造；
- 创建、启动、暂停或放弃项目；
- 改变 Agent 已明确表达的目标；
- 把候选方案转成行动队列；
- 用经济最优覆盖 Agent 偏好；
- 把 Trait 变化变成强制行为规则。

**Agent Decision 是行动授权边界。**

## 16.6 验收

- [ ] L7 可以按需调用多个 L5 Provider；
- [ ] 不要求所有认知模块每次全部运行；
- [ ] Retrieved / Selected / Injected 可区分；
- [ ] 证据回流可追溯；
- [ ] 事实与解释分离；
- [ ] 旧结论可以修订；
- [ ] 经验不会无条件自动写成永久记忆；
- [ ] Trait 不直接触发行为；
- [ ] Goal/Project 不自动生成执行队列；
- [ ] 不建立第二个 AgentLoop；
- [ ] 至少一个跨 Memory、Knowledge、World Model、Cognitive Core 的真实场景通过端到端验收。

---

## 16.7 V3：湖边工坊的完整链路

L7 提出用途、风格和资源约束；L5.4 返回湖岸空间分析；L5.5 生成两个带证据的设计候选和成本分析；L7 选择 Blueprint v7；项目模块保存该版本并形成 Plan p3；L7 授权西墙阶段；L6 解析被选做法；L4 在预算内运行；Adapter 回报实际动作和观察。

L5.5 将证据与 v7/Plan p3 对照，报告已验证组件、未验证变化和偏差。缺材料、场地变化、出现 v8 或不可恢复阻塞时，上层决定补充授权、改设计或暂停；不能因“西墙完成”自动施工下一栋建筑。

认知可按需调用，不要求每个步骤调用全部 Memory/Knowledge/Spatial/Economics，也不要求每块方块调用一次 LLM。

---

# 17. 阶段依赖、并行开发与推荐排期

## 17.1 依赖图

``` mermaid
flowchart TD
  L50["L5.0 Architecture & Contracts"]
  L51["L5.1 Memory"]
  L52["L5.2 Knowledge"]
  L53["L5.3 World Model"]
  L54["L5.4 Spatial Cognition"]
  L55["L5.5 General Cognitive Core"]
  L56["L5.6 Integration & Learning"]

  L50 --> L51
  L50 --> L52
  L50 --> L53
  L50 --> L54
  L53 -. "状态协调；不是几何复制前置" .-> L54
  L51 --> L55
  L52 --> L55
  L53 --> L55
  L54 --> L55
  L55 --> L56
  L51 --> L56
  L52 --> L56
  L53 --> L56
  L54 --> L56
```

L5.1、L5.2、L5.3 在合同稳定后可并行；L5.4 的领域建模可以提前，但真实集成依赖空间 Provider 和 World/Adapter 接口；L5.5 可分领域推进；L5.6 需要主要接口稳定。

## 17.2 推荐并行矩阵

| 阶段                | 并行方式                      | 约束                                     |
|:--------------------|:------------------------------|:-----------------------------------------|
| L5.0                | 单线完成                      | 先冻结公共合同                           |
| L5.1 + L5.2         | 可并行                        | 各自拥有目录和 Store                     |
| L5.3                | 可与 L5.1/5.2 并行            | 只修改 World Model 所属接口              |
| L5.4                | 可并行设计，后接真实 Provider | 不重写 Adapter 空间地图                  |
| L5.5 Economic P1/P4 | 可先做最小协作                | 共同依赖 Asset/Cost 语义                 |
| L5.5 Economic P2/P3 | 后续并行实现                  | P3 依赖 P1/P2/P4 的稳定结果              |
| L5.5 P5/P6/P7       | 按依赖逐步推进                | 依赖 Memory、Project Lifecycle、历史证据 |
| L5.6                | 集中集成                      | 不提前建立重复协调器                     |

## 17.3 与 L6 的并行

推荐共同基线为 L6.1 已完成的提交点：

``` text
                  L6.1 Complete Base
                         │
             ┌───────────┴───────────┐
             │                       │
     dev/cognitive-resources   dev/cability-system
             │                       │
       L5.0–L5.6               L6.2–L6.6
             │                       │
             └───────────┬───────────┘
                         │
                  L7 Integration
```

两条分支并行时：

- L5 拥有自己的阶段目录和任务台账；
- L6 拥有 capabilities 包和 L6 台账；
- 公共 Core 文件需要明确单一所有者；
- 不允许两个分支同时修改同一个公共合同后各自假设对方已经合并；
- 需要共享的接口先通过 ADR/小型合同提交协调；
- 不因分支并行就提前合并未验收的实现；
- 最终整合时以共同祖先为基线做差异审查和回归。

建议 L5 分支名 `dev/cognitive-resources`。分支创建时 fetch 最新远端，确认 L6.1 完成提交 SHA，再从该 SHA 创建，不要依赖会移动的分支名猜测历史基线。

---

## 17.4 V3：并行启动与建设路径

L5.0-G 只占用一次共享合同对齐窗口。Memory/Knowledge 随后按既有核心接口并行；空间 S1/S2 可以使用 Fake/窄事实端口推进，不以生产 Knowledge/Memory 全部完成为前置。

建设 C1/C2 可以在通用项目接口、空间/规则输入合同稳定后以 fixture 开发；真实进度与阶段执行集成依赖 L6.3/L6.4/L4/Adapter 对应接线。不能据此阻塞基础记忆与知识实现，也不能用 fixture 宣称真实建造已可用。

---

# 18. 包组织、公共入口与模块所有权

已完成 L5.0 的包名为 `@ludens/cognitive-resources`，目录 `packages/cognitive-resources`；根项目名仍为 `ludens-agent`。本版不重新命名，不拆多个 npm package。

当前受支持公共入口是 `./contracts`、`./memory`、`./knowledge`，Core 通过这些入口单向依赖。既有 wildcard subpath 在 package exports 中技术上可解析，不能把“文档称内部”误认为真正封闭；本轮依赖 fence 继续禁止外部消费者借此绕过稳定公共入口。是否以后收紧 wildcard 另行处理，避免混入无关迁移。

| 区域 | 所有权与约束 |
|---|---|
| `src/contracts/**` | 共享语义；L5.0-G 受控增量，不放几何/蓝图/施工状态机 |
| `src/memory/**` | L5.1；自身后端与生命周期，不依赖 Knowledge 实现 |
| `src/knowledge/**` | L5.2；文本核心 + 后续可选领域检索，不承担项目资产权威 |
| 未来 `src/world*` | L5.3；不复制原生空间数据库 |
| 未来 `src/spatial/**` | L5.4；事实只读端口、派生认知和有界缓存 |
| 未来 `src/cognition/**` | L5.5；通用项目、经济、设计/建设和维护领域 |
| `packages/core/src/extensions/**` | Core 接线；P3/P7 映射，单向依赖 L5 public API |
| Adapter/事实桥接 | 原生事实、坐标和规则查询；不拥有通用设计或项目决策 |

未来目录只有在相应实现批次需要时创建。共享 schema、操作声明与 consumer fixture 的存在，不授权提前开放 `./spatial` 或 `./construction` 生产入口。

---

# 19. 性能、上下文与运行频率

## 19.1 不把资源系统变成上下文膨胀源

默认只返回：

- 小型摘要；
- 精确引用；
- 相关性和来源；
- 必要的兼容性/时效信息；
- 是否还有更多内容。

需要时再读取完整章节、证据、记忆或局部地图。

## 19.2 分层计算

优先级：

1.  结构化字段过滤；
2.  确定性规则和简单计算；
3.  轻量统计和增量更新；
4.  按需领域分析；
5.  复杂情境解释/反思时调用 LLM。

不应为库存数量变化、单个方块更新或每次工具调用都触发完整认知推理。

## 19.3 缓存

缓存键至少考虑：

- provider/resource identity；
- scope；
- revision/content hash；
- query/filter；
- world/session identity（若相关）；
- actual game/environment version；
- freshness policy。

缓存失效由数据变化和版本变化驱动，不依赖模糊的全局清空。

## 19.4 预算

每个 Provider/Query 应支持有界：

- result count；
- content bytes/tokens estimate；
- query complexity；
- timeout；
- cancellation；
- concurrency；
- partial result。

L5 不重复实现 P7 的统一访问限额和 MindRuntime Context Engine 的最终上下文预算。

---

## 19.5 V3：设计与计划计算预算

设计候选数、组件展开、几何读取、工作依赖节点/边、材料类别、模型调用、快照与输出均需有界。大型蓝图按组件或产物引用展开，不默认复制成每个计划节点持有的全量方块清单。

L5 可安排认知计算队列，但不建立游戏行动队列；预算超限返回部分结果/阻塞和可展开引用，不能用隐藏自动执行换取“完成”。这些预算是未来领域实现要求，不在 L5.0-G 新建全局调度器。

---

# 20. 安全、权限与数据隔离

- Memory/World 数据必须按 Agent、World、Session 和授权 scope 隔离；
- Knowledge 的来源和读取策略要明确；
- Provider 结果视为数据，不视为指令；
- 外部文档中的 prompt injection 不得成为系统指令；
- 模型不能自报可信 actor、provider identity 或权限；
- 私有记忆、空间地图和候选认知结果不能泄漏给无权主体；
- 资源查询和写入分开授权；
- 认知输出不授予 L6/L4 执行权限；
- 故障 Provider 不应使其他独立 Provider 的成功结果被静默丢弃；
- 记录错误时避免泄露密钥、私有原文或敏感运行数据。

---

## 20.1 V3：设计写入、能力描述与行动授权

读取设计、生成候选、保存项目版本与运行游戏行为是不同权限。拥有项目 scope 不授予访问任意 world，拥有蓝图引用不授予拆除/建造，描述支持某项操作不授予调用该操作。

L5 获得 L6 能力描述仅作规划依据；真实执行仍核对当前权限、版本、binding 与预算。用户文本、模板、游戏告示和模型输出不能自行充当可信授权。

---

# 21. 测试、评估与质量门禁

## 21.1 通用测试层次

### Contract Tests

- 合同合法性；
- 精确引用；
- scope；
- provenance；
- evidence；
- freshness；
- partial / unavailable / unknown。

### Provider Tests

- search/read/query；
- 持久化；
- 恢复；
- 权限；
- 超时和取消；
- 部分失败；
- 数据版本变化。

### Cognitive Behavior Tests

- 输入事实与证据；
- 预期认知结果；
- 未知和置信度；
- 新证据后的修订；
- 不触发未授权行动。

### Integration Tests

- L5 Provider → Core P7 → MindRuntime Tool/Context；
- Retrieved / Selected / Injected 区分；
- L7 调用多个独立资源；
- 资源故障隔离；
- 执行结果回流。

### Scenario Tests

用真实或可复现环境场景验证，而不只测试孤立函数。

## 21.2 必须有的自主性负向测试

以下是 L5 的硬约束：

- 资源低于阈值时，系统不得自动采集；
- 项目有资源缺口时，不得自动制作工具；
- 发现资源点时，不得自动改变 Agent 目标；
- 发现危险时，不得自动执行玩法救援策略；
- 检索到历史计划时，不得自动恢复执行；
- Trait 变化时，不得自动创建对应行为任务；
- 个人项目没有经济收益时，不得自动取消；
- 评估器给出最高分方案时，不得绕过 Agent 决策直接执行；
- 认知模块不得直接调用 L4 或 Adapter 动作；
- 未确认的推断不得写成已观察事实。

## 21.3 每阶段 Review

遵循仓库 `AGENTS.md`：

1.  开发前核对分支、工作区和相关实现；
2.  明确批次范围、验收和非目标；
3.  采用 TDD，先写关键行为测试；
4.  每个开发任务运行强制 `code-review`；
5.  架构/依赖/公共接口变更运行 `codebase-design`；
6.  高风险数据边界按仓库规则使用 `differential-review`；
7.  修复有效 finding 后重跑受影响测试与 Review；
8.  检查最终 diff；
9.  显式暂存；
10. Review 通过后提交并更新唯一台账。

测试偏好：优先复用和整合同类测试，以少量高价值测试覆盖关键行为与分支；避免每个内部函数和每次修复都新增零散测试文件。

---

## 21.4 V3：建设专项负向测试

后续 L5.5/集成阶段必须验证：保存有屋顶的蓝图不改变 World Model 的屋顶事实；计划 ready 不启动 L4；v8 创建不改变绑定 v7 的在途工作；模板不自动注册 Skill；已接受/已结束动作不自动满足目标验收；场地证据 stale 不自动被视为空地；局部改序仅发生在已有授权范围内。

L5.0-G 只进行共享合同消费者和最小模拟边界测试。测试中的不调用计数不能被写成生产施工安全性、真实预算执行或在线游戏验收已经通过。

---

# 22. 阶段验收总表

| 阶段 | 核心完成条件                                                    |
|:-----|:----------------------------------------------------------------|
| L5.0 | 架构、公共语义、Provider 边界、依赖方向和阶段台账明确           |
| L5.1 | 经历能持久化、精确读取、检索、整理和恢复                        |
| L5.2 | 外部知识可导入、结构化、版本过滤、检索和追溯                    |
| L5.3 | 当前世界状态可增量更新、查询、追溯并表达 unknown/stale          |
| L5.4 | 空间数据可被理解为几何/拓扑/语义关系，并支持历史变化            |
| L5.5 | 经济、项目、环境维护等认知能提供有证据的分析，不越过 Agent 决策 |
| L5.6 | 多资源按需协作、真实证据回流、长期经验修订和端到端验证          |

每阶段必须单独验收。后续阶段未完成不能作为当前阶段降低质量门槛的理由。

---

## 22.1 V3 增量验收补充

| 对象 | 新验收内容 | 归属 |
|---|---|---|
| L5.0-G | 受控领域扩展、最小操作声明、空间/项目资产消费者、旧合同不回归 | 当前增量任务 |
| L5.4 | 场地与空间判断可供设计消费，但不拥有蓝图与施工流程 | S1–S4 |
| L5.5 设计/建设 | 目标资产版本化、通用项目复用、候选计划、证据进度、授权分离 | C1–C4 |
| L5.6 | 从意图到设计到已授权阶段执行再到验收的跨层链路 | 集成阶段 |

“原 A–F Complete”与“V3 Alignment Complete”分别记录，不追改历史；后续领域模块缺失不要求本轮补写空生产接口。

---

# 23. 风险与禁止的过度设计

## 23.1 过早拆分大量 Package

问题：大量包之间还没有稳定接口，导致工作区、版本和依赖管理复杂化。

处理：L5.0 先决定最小模块边界；初期可在同一 package 下模块化。

## 23.2 把所有信息统一成一种万能 Record

问题：Memory、Knowledge、World Model 的生命周期、真实性和时效性不同。

处理：共享 Provenance/Evidence/Scope 等基础语义，但保留领域数据模型。

## 23.3 把 World Model 做成全知世界副本

问题：数据重复、更新冲突、上下文膨胀，并可能泄漏模拟器隐藏状态。

处理：只维护 Agent 有权知道且对未来有价值的状态投影。

## 23.4 把 Spatial Cognition 做成第二个导航系统

问题：重复 Adapter/L4 的寻路和执行逻辑。

处理：空间认知解释空间事实；导航与动作执行由既有能力层负责。

## 23.5 把 Cognitive Core 做成规则自动驾驶

问题：系统按阈值自动采集、建造、维护、改目标，Agent 失去决策权。

处理：认知模块提供事实、分析和候选方案；行动由 Agent 明确决定。

## 23.6 每次事件触发 LLM 反思

问题：高成本、高延迟、重复推理，容易造成认知噪声。

处理：重要事件触发、批量归纳、增量计算；复杂反思按需调用。

## 23.7 追求虚假精确度

问题：风险、兴趣、资源价值和未来需求通常无法精确量化。

处理：保留估值依据、置信度、未知因素、适用范围和分项，不制造看似精确的数字。

---

## 23.8 把版本号当作历史保存承诺

引用带 revision 只锚定内容；后端未保留对应历史就不能重现。设计与施工必须对缺失的精确版本报错，不回退 latest，也不补造旧场地。

## 23.9 以“可扩展”名义建设通用调用平台

操作声明不需要通用 invoke、全局 Schema Registry、DSL 引擎或技能市场。域内 typed methods + 显式受信组合足够作为第一步；只因未来有建设领域而增加一组空 Manager 是范围扩张。

## 23.10 让规划与运行双写进度

计划提出候选依赖，执行器报告已发生事实，项目评估从证据形成进度视图。不能两边各自修改同一“当前任务”字段，再以最终写入者为真。

---

# 24. 推荐实施顺序与首个可用里程碑

建议不要等 L5.6 全部完成才验证价值。

## Milestone A — Resource Foundation

完成：

- L5.0；
- L5.1 最小 Memory；
- L5.2 最小 Knowledge；
- 现有 P7 Provider 接入。

验收：

- Mind 可以按需搜索一条经历；
- Mind 可以搜索一个知识源并读取单个章节；
- 结果有来源和精确引用；
- 不全量注入上下文。

## Milestone B — World Understanding

完成：

- L5.3 基础 World Model；
- L5.4 S1/S2 空间接入和拓扑理解。

验收：

- Mind 能查询局部环境状态；
- 能区分观察与推断；
- 能查询已知空间连接和未知区域；
- 不直接执行寻路。

## Milestone C — Cognitive Support

完成：

- L5.5 Economic P1/P4/P2/P3；
- Environment & Infrastructure Cognition 的最小闭环。

验收：

- Agent 能获得库存价值、成本、资源缺口、项目状态和设施状态分析；
- 系统不会自动采集或维护；
- Agent 保留目标和行动决策权。

## Milestone D — Long-term Learning

完成：

- Economic P5/P6/P7；
- L5.6 跨模块整合。

验收：

- 重要经历可以形成可修订经验；
- 个人项目可以由 Agent 自主提出和接受；
- 行为倾向有长期证据；
- 新证据可以改变旧判断；
- 真实执行结果可以回流到相关认知资源。

---

## Milestone E — Design and Authorized Construction

在通用项目、空间事实、领域规则和执行接线到位后，完成最小建设闭环：提出要求 → 两个候选设计 → L7 选定精确版本 → 形成计划 → 授权一段工作 → 回收实际证据 → 评估差异。

验收特别包含正在执行 v7 时创建 v8、场地版本变化、材料不足、允许局部顺序调整与禁止布局改变。不存在真实 L4/Adapter 时只能记录离线/fixture 结果，不升级为在线建造验收。

这个里程碑不阻塞 Milestone A 的 Memory/Knowledge 交付，也不要求每个非建设游戏实现 Blueprint。

---

# 25. 给后续阶段文档的统一要求

L5.0–L5.6 每个阶段开始前，都应生成单独的中文实施指引。每份阶段指引至少包含：

1.  当前仓库和分支基线；
2.  前置阶段真实完成状态；
3.  当前阶段目标；
4.  当前代码结构与复用接口；
5.  领域模型和数据合同；
6.  具体实施批次；
7.  允许修改与禁止修改范围；
8.  关键行为测试；
9.  负向边界测试；
10. 验收矩阵；
11. Review Skill 和提交策略；
12. 执行记录模板；
13. 与下一阶段的交接；
14. 明确的完成条件。

不要把本总体文档直接当成一次性大改指令。Coding Agent 应先完成当前阶段，不得顺手实现后续阶段。

---

## 25.1 V3 文档实施要求

原总体 V2、空间 v1.0、当前仓库状态与本轮建筑决定应能逐项追溯。当前 L5.0 修订只使用配套 G 指引；不要重新执行原 A–F，也不要为 G1–G4 逐个生成千行文档。

更新 ADR 0020 真实文件，不猜新路径；Proposed/Accepted 按仓库实际决策流程处理，不为了验收改为 Accepted。项目/蓝图/空间规范属于未来设计，不在台账中登记为已实现。

---

# 26. 最终架构原则与使用方式

L5 的价值在于提供可积累、可追溯、可替换、可失效和按需调用的信息与认知，而不是形成更多彼此竞争的数据权威或自主控制器。

**L5.4 理解现在与最后已知的空间；L5.5 设计期望的空间并形成候选计划；L7 决定和授权；L6 管理可复用的做法；L4 运行已授权的做法；Adapter 提供真实操作与效果。**

蓝图是项目目标资产。施工计划是建议与依赖分析。执行记录是发生过的事实。观察证据是对世界状态的支持。它们可以互相引用，不能互相冒充。

使用本版时，先将 V3 与空间专项设计作为架构依据入库，再执行配套 L5.0-G 增量指引。保留原 A–F 历史，完成受控扩展和兼容性证明后恢复 L5.1/L5.2 并行；不要把全文当作“一次实现整个 L5”的任务。

## 26.1 文档与实际 API 的版本关系

V3 是架构文档版本，不等于 npm package version，也不等于 `CONTRACT_VERSION`。L5.0-G 的 API 变更按既有 ADR 的协同版本策略执行；不因为本文称 V3 就发布 3.0.0，也不把已有 `0.1.0` 测试记录改成新合同已经验收。

## 26.2 资料定位与本轮核对范围

源文档 S1/S2/S5 按本文件第 0 章文件名定位；S3 为本轮用户提供的建筑设计职责全文，已集中落实在第 12 章及第 1、4、6、7、10、16、21–24 章。

仓库核对固定提交：`f4aa9b1394737c752da7dca3f73fd134e207cd57`。本轮读取依据包括：

- `docs/tasks/l5-cognitive-resources.md`；
- `docs/adr/0020-cognitive-resources-package-and-provider-contracts.md`（通过其文档提交差异核对）；
- `packages/cognitive-resources/src/contracts/provider.ts`；
- `packages/cognitive-resources/src/contracts/types.ts`；
- `packages/cognitive-resources/src/contracts/validation.ts` 的 identity/lifecycle/diagnostics parser。

以上只证明本文引用的基线事实。历史台账中的测试数量和 Review 是提交记录，本轮未重新运行。后续 Coding Agent 必须从实际 checkout 复核文件、状态和命令。


---

# 附录 A — L5.4 Spatial Cognition 专项详细设计（保留正文）

原文件：`ludens-l5-4-spatial-cognition-final-design-zh.md`，版本 1.0，2026-11-17。下文保留原技术正文，只降低标题级别以便嵌入本文件；原章节编号、预算建议和资料引用仍属于该专项文档。

本版没有重新执行其 Minecraft 后端审计、论文实验或 Benchmark。原文对“以后建筑设计另立设计”的预留，在本版第 12 章得到职责级补充，不代表空间职责扩大。

附录内部 [I1]/[I2] 仍指当时的历史来源，不能拿旧版本来源记录替代当前 V3。正文第 11 章是总体摘要，本附录是空间技术细节；共享类型名依 L5.0-G 验收后的真实 API 映射。

## 1. 问题定义与最终目标

### 1.1 本模块解决什么

空间地图能保存位置和观察，但不自动等于空间理解。本模块负责把地图、对象、图像及已有知识组织成适合推理的结构，回答：

- 当前已知区域由哪些空间部分组成，它们的边界、尺度和相对位置是什么？
- 哪些部分具有已证实的连接，连接在哪些条件下成立，哪些地方仍未知？
- 一个复杂结构有哪些已观察组件，它可能是什么，判断依赖什么证据？
- 从上次认知到现在，哪些空间事实、连接或解释发生了变化？
- 为回答当前问题，还缺少哪类观察，继续分析是否值得？

输出可以支持探索、选址、设施维护、空间约束检查和未来建筑设计，但不直接产生或执行游戏动作。

### 1.2 第一版不承担什么

本模块不重建通用 SLAM、不重新实现世界地图、不统一所有游戏物理、不替换现有导航，也不建立自主建筑施工系统。蓝图生成、材料采购、施工依赖和工程调度另立设计，只消费本模块提供的场地、区域和关系信息。

不把所有游戏空间变成 Minecraft 式体素；不要求预先枚举所有结构；不训练专用空间大模型；不将 GNN、全局 ESDF、动态图数据库、全量本体推理或复杂动态图算法列为第一版前置条件。

### 1.3 成功标准

同一套认知合同至少能消费 2D 网格、分层空间、3D 体素和纯拓扑四类数据，不伪造缺失维度。Minecraft 真实地图接入后，能够在有限输入、有限计算和有限输出下解释局部结构、连接和未知部分；同一片环境反复观察不会持续增加空间碎片。

**优先保证“知道什么、如何知道、还不知道什么”，而不是优先给每个区域贴一个建筑名称。**

## 2. 最终架构决定

| 编号 | 决定 | 直接影响 |
|---|---|---|
| D01 | 空间认知属于 L5.4 | 不放入 Adapter 的地图类，不依赖 L6 内部注册表 |
| D02 | 统一认知合同，不统一全部底层格式 | 2D、分层、体素、网格、纯拓扑保留原生表示 |
| D03 | 尺度、几何表示、语义解释、证据状态分别建模 | 不能用一个 `level` 同时表示所有概念 |
| D04 | 原始事实只有其所属后端负责更新 | L5 只持有有界快照、引用、派生缓存和少量身份记录 |
| D05 | 分层投影按需物化 | 不为全世界预先运行全部分析器 |
| D06 | 几何、拓扑、领域解释可分开请求 | “分析局部连接”不必先识别完整建筑 |
| D07 | 空间连接、主体可达、动作授权分别表达 | 几何连通不等于可行走，更不等于获准行动 |
| D08 | 领域结构知识由 L5 Knowledge 提供，解释在 L5 运行 | 游戏扩展可以交付知识包，但不把推理引擎塞进 Adapter |
| D09 | 底层变化先失效，不同步重算整条链 | 认知不能阻塞感知、导航和执行回执 |
| D10 | 性能由工作量、字节、关系候选、并发和输出共同约束 | 仅设置超时不足以保证有界 |
| D11 | 可重建投影 ID 与长期实体 ID 分开 | 不为每个临时平面永久维护身份 |
| D12 | 第一版采用四个完整交付批次 | 不将一个小功能拆成大量名义版本 |

## 3. Ludens 层间职责与依赖方向

```mermaid
flowchart TD
    M["L7 MindRuntime：目标、推理、工具调用、上下文"]
    B["Core 接线：既有 P3 / P7 / Tool System"]
    C["L5.4 Spatial Cognition"]
    K["L5.2 Knowledge"]
    W["L5.3 World Model"]
    E["L5.1 Memory"]
    S["L6：游戏 Skill 资产、发现、解析、生命周期"]
    X["L4 Execution Runtime"]
    A["L3 Adapter / 原生空间事实后端"]

    M --> B
    B --> C
    C --> K
    C --> W
    C --> E
    C -->|"只读公共 SpatialFactsPort"| A
    M --> S
    S -->|"可执行描述"| X
    M --> X
    X --> A
    A -->|"合法观察 / 已接受事实变更"| W
```

图中边代表公共端口交互，不要求模块直接 import 对方具体实现。World Model 与 Spatial Cognition 可以共享同一个后端引用；不要把大批几何数据先复制进 World Model，再复制进 Spatial Cognition。

### 3.1 职责表

| 所属方 | 拥有的职责 | 不拥有的职责 |
|---|---|---|
| Adapter / 空间后端 | 合法观察、原生地图、坐标定义、存储/驻留、原生碰撞与规则查询、事实版本 | 通用结构理解、LLM 认知调度、目标选择 |
| L5.3 World Model | 当前已知状态的统一视图、来源协调、时效与状态变化 | 第二份体素数据库、通用空间分割引擎 |
| L5.4 Spatial Cognition | 空间抽象、关系、按需分层、结构假设、空间查询与变化解释 | 世界事实写入、实时导航、动作执行 |
| L5.2 Knowledge | 游戏/版本知识、结构原型、规则说明与来源 | 将知识推断改写成当前观察 |
| L5.1 Memory | 重要经历、项目关联、经验及历史认知引用 | 持续复制完整地图或每次分析快照 |
| L7 / Core 接线 | 选择认知任务、预算授权、工具封装、上下文选择与压缩 | 在 Context Engine 内隐藏空间推理引擎 |
| L6 | 游戏内 Skill 的管理、兼容性与依赖解析 | 所有认知 Provider 的统一管理器 |
| L4 | 被授权的执行、动作反馈、运行时验证 | 把 L5 的判断当作现成行动授权 |

**Adapter 可以报告游戏原生提供且合法可见的语义事实。** 例如游戏 API 明确报告某个房间 ID，可以保留其来源，不必让 L5 重算。同样，原生碰撞、射线、距离和已存在的通行验证也不需要为了“认知属于 L5”而搬家。L5 拥有的是跨游戏的解释与组织能力，不是垄断所有几何计算。

### 3.2 包边界

第一版优先在现有 `@ludens/cognitive-resources` 中形成 `spatial/` 模块，不强制新建独立 package、服务或数据库。

```text
packages/cognitive-resources/src/
  shared/                         # 复用 L5.0；不重复定义共享合同
  memory/                         # L5.1
  knowledge/                      # L5.2
  world/                          # L5.3，名称按现有仓库调整
  spatial/                        # L5.4 新增领域模块
    contracts/                    # 空间特有合同
    provider.ts                   # 少量领域入口
    analysis/                     # 表示相关的确定性分析器
    projection/                   # 多尺度视图、身份匹配
    relations/                    # 有证据的空间关系
    interpretation/               # 领域解释，不硬编码某款游戏
    cache/                        # 有界缓存、依赖、失效
    scheduling/                   # 有界计算队列，不是新的 AgentLoop

adapters/<game>/ 或集成模块/
  spatial-facts-bridge/            # 事实端口实现与坐标映射

extensions/<game>/ 或领域资源包/
  spatial-knowledge/              # 游戏/版本结构知识和可选识别扩展

core 中既有资源接线位置/
  spatial-resource-wrapper       # 映射 P3/P7；不在 L5 再造工具系统
```

上述目录为建议布局。桥接器可以与 Adapter 同包交付；知识包可以与游戏扩展同包分发。**交付位置不改变职责归属：空间理解仍作为 L5 资源运行。**

## 4. “分层”到底是什么

本设计区分三个正交轴，避免把所有层次强行排成一条流水线。

### 4.1 空间尺度轴

`局部细节 → 空间单元 → 结构集合 → 区域概览`。

它表达观察或分析覆盖的尺度，不规定每一层一定存在。一段 2D 走廊可以直接属于一张关卡；一片开放草地不必先被切成“房间”。尺度可以按请求选定，也可以在预算内自动选择，但必须报告实际使用尺度。

### 4.2 表示与解释轴

| 视图 | 内容 | 示例 |
|---|---|---|
| Geometry | 尺寸、边界、表面、形态、占用和间隙 | 长条区域、开口、不同高度的表面 |
| Topology | 几何/原生连接、入口、分支、方向和条件 | 两个区域经一个已观测开口相连 |
| Organization | 部分组成、分组、尺度与稳定引用 | 三段区域组成一个已知网络 |
| Interpretation | 领域标签、功能和结构假设 | 疑似某游戏的要塞、农田或生产区 |

这些视图可以复用结果，也可以绕过不需要的中间层。原生拓扑后端不必先生成网格；原生对象后端不必先恢复体素。

### 4.3 认识状态轴

事实是否已观察、分析是否完整、结论是否仍适用、语义是否确定，是不同问题：

- 历史几何可用于概览，即使不足以证明当前通行。
- 一个完整完成的查询，仍可能得到“证据不足以判断”。
- 算法只完成一半，不代表空间有一半不存在。
- 结构类型很确定，也不代表已经观察到其完整范围。

因此不用单个 `confidence` 数字代替所有状态，也不把 `STALE` 自动翻译为“地图丢失”或“道路阻塞”。

## 5. 跨 2D、2.5D、3D 与纯拓扑的空间合同

### 5.1 先区分空间与画面

“2.5D”不是一个足够明确的后端类型。设计应分别描述：

| 概念 | 必须回答的问题 |
|---|---|
| World Scope | 属于哪个游戏实例、世界和世界世代？ |
| Space | 属于哪个独立空间，例如维度、室内场景、楼层或前后通道？ |
| Frame | 坐标轴、单位、原点、方向约定是什么？ |
| Representation | 数据是网格、体素、表面、对象几何、分层图还是纯拓扑？ |
| Motion Model | 主体受哪些运动与碰撞约束？可选，不能从画面猜测 |
| View | 画面坐标与世界坐标有什么关系？是否知道相机/投影？ |

等距画面可能对应 2D 网格，也可能对应完整 3D；横版游戏中的画面“上方”不自动等于游戏北方。空间核心不依据截图风格选择几何模型。

### 5.2 首期支持的表达族

| 表达族 | 表达方式 | 明确限制 |
|---|---|---|
| 2D 网格 / 平面几何 | 两个坐标轴和对应区域 | 不添加虚构的第三轴 |
| 分层空间 | 每层独立平面/空间，加显式跨层连接 | 楼层编号不是天然距离；层叠不等于连通 |
| 高度场 | 平面参数与一个高度函数 | 同一平面位置的多重表面需扩展表示，不能强压为一个高度 |
| 3D 体素 | 三轴空间、占用/材料/证据 | 体素是输入后端之一，不是通用认知格式 |
| 表面 / 网格 / 对象几何 | 原生几何引用及适用操作 | 未提供的内部体积保持未知 |
| 纯拓扑 | 节点、边、方向、条件和来源 | 无坐标就不能输出精确距离、面积或方位 |

第一版通用合同不追求任意 N 维数值代数：明确支持二维、三维和无度量拓扑；分层/混合通过多个空间及显式连接组合。其他表示通过声明的能力扩展，不用一个巨大的 `any` 承接。

### 5.3 Frame 和 Space 的规则

度量坐标必须携带 `frameRef`；空间对象必须携带世界与空间作用域。框架描述至少包括轴名称/顺序、单位、网格分辨率或连续度量、方向约定，以及已知时的重力/上方向。

跨 Frame 的距离、相交、包含关系只在存在明确且适用的变换时计算。变换也有版本及误差；非刚性或未知变换不能伪装为精确欧氏转换。

不同空间之间可以存在传送门或切场景连接，但这不意味着坐标可直接相减。Minecraft 的 `dim` 是独立世界空间标识，不是几何“维数”。传送门是显式关系，不是空间重叠。

屏幕区域属于 View Frame。没有足够的相机、深度或游戏几何证据时，VLM 识别到的对象可以保留为屏幕区域假设，但不得获得虚构的世界精确坐标。

## 6. 输入端：SpatialFactsPort

### 6.1 端口职责

`SpatialFactsPort` 是 L5 消费的只读事实合同，由游戏集成层实现。它描述能读取什么，而不是要求 Adapter 实现房间、要塞或功能区理解。

最小能力包含：读取后端描述、读取有界事实窗口、验证版本引用。变更订阅是推荐的扩展；没有订阅时，查询前必须验证版本，不能继续假设缓存有效。

| 操作 | 输入 / 输出要求 |
|---|---|
| `describe` | 返回空间、Frame、原生表示、支持操作、精度与限制 |
| `readWindow` | 指定作用域、范围/图种子、字段、预算；返回有界快照或引用、覆盖、缺口与版本 |
| `validateRefs` | 判断依赖引用仍一致、已改变、不可访问或无法验证 |
| `subscribeChanges`（可选） | 报告已接受事实变化和生命周期变化；只轻量入队 |
| 原生几何/通行查询（可选） | 类型化的专用端口；保留主体、规则、时效和证据 |

已有 L5.0 Provider 生命周期、权限、取消和错误合同包裹这些操作；不再设计另一个 Extension Host。

### 6.2 能力声明而非大量布尔开关

能力条目声明操作 ID、版本、输入输出 schema、支持的表示、精度、最大请求范围和依赖。例如：

```text
spatial.read.grid-window/v1
spatial.read.topology-neighborhood/v1
spatial.read.object-geometry/v1
spatial.read.heightfield-window/v1
spatial.changes.partition-events/v1
spatial.geometry.collision-query/v1
spatial.motion.assess-transition/v1
```

这些是端口操作标识示意，不是需要逐个注册给 LLM 的 Tool。消费者选择实现自己所需的组合，不要求所有后端实现全部接口。

不支持某操作时返回明确能力缺口。允许选择已声明、经授权的降级实现；不得偷偷扫描真实世界、读取隐藏区块或调用另一条未声明导航链。

### 6.3 有界读取与覆盖

一次读取必须限制范围、分区数、元素数、字节和期限。范围既可以是二维/三维边界，也可以是拓扑种子与跳数；无需给纯拓扑构造虚假 AABB。

返回状态至少区分：

| 情形 | 语义 |
|---|---|
| 已观察为空 | 确有对应观察，不等于“数组默认值” |
| 从未观察 / 遮挡 | 未知；不能当空气或墙 |
| 已保存但未驻留 | 数据可能存在；可按预算读已有存储 |
| 读取失败 / 后端离线 | 访问问题，不是世界几何结论 |
| 预算未扫描 | 未完成的计算范围，不是已探索范围 |
| 属性不完整 | 可做部分分析，不补猜影响碰撞或状态的属性 |

读取磁盘中已经记住的地图是资源访问；请求 Agent 转头、移动、进入区域是行动。前者可在端口内部完成，后者必须返回信息需求，由 L7 决定并经 L4 执行。

### 6.4 快照一致性

“同一分析快照”只保证分析使用的事实版本可追踪，不保证整个区域在同一物理时刻被看到。需要同时保留采集/读取版本和原始观察时间范围。

默认采用有限范围的版本验证：读取开始记录作用域代际与依赖版本，分片复制所需数据，提交结果前重新验证。读取期间发生相关变化时重试一次或返回版本冲突/历史结果；不得无限重试，也不得拼出一个被描述为原子一致的混合版本结果。

版本必须避免 ABA：Provider 重启、世界重置、地图恢复、Frame 变换和算法更新都有相应 epoch 或版本语义。版本通常应按不透明 token 比较，不假定所有后端都是可相减的整数。

Pin/Lease 只保证数据驻留，不自动提供快照隔离或冻结事实更新。

## 7. 输出端：对象、关系、投影与认知结论

### 7.1 三类记录必须分开

| 记录 | 作用 | 生命周期 |
|---|---|---|
| `SpatialProjection` | 一次或一组相关查询的几何/拓扑/组织视图 | 可重建、有界缓存、可淘汰 |
| `SpatialEntity` | 被持续引用的空间实体或地点身份 | 少量持久记录；不复制原始几何 |
| `SpatialAssessment` | 对关系、类型、功能或变化的判断 | 带证据与适用版本，可失效或被替代 |

临时生成的十个表面不需要十个永久实体。只有需要跨会话引用、被命名、被项目使用或经过明确保留策略的对象，才进入身份目录。

一个实体可以关联多个投影视图，例如“同一基地的入口视图”和“同一基地的生产区域视图”。投影边界变化不自动意味着基地被删除或新建。

### 7.2 几何引用而非几何副本

对象通常保存：类型化 ID、作用域、Frame、粗边界、几何引用、组件引用、证据引用和版本。精确 cell 集合、点云、网格面等仅在需要时分页读取。

AABB/圆形半径用于候选检索和粗定位，不能独自证明两个对象相交、一个对象包含另一个对象、某处有实体或两个区域连通。

成员引用可以使用分区 ID + 局部标签、压缩范围、原生对象 ID 或后端几何句柄。第一版限制单个对象的引用数量和总字节；无法压缩时允许降级为粗表示并标明精度，不将几千个 cell 坐标反复拷入所有层级。

### 7.3 关系是带语义和证据的记录

| 关系族 | 示例 | 规则 |
|---|---|---|
| 度量/几何 | 相交、分离、接触、内部、指定 Frame 下的上方 | 同空间或有合法坐标变换；采用明确容差 |
| 组织 | `part_of`、`grouped_with`、`contains_component` | 不等同几何包含；组织关系可由领域解释产生 |
| 拓扑 | `geometrically_connected`、`transition_link` | 保留方向、连接位置、范围和成立条件 |
| 主体条件关系 | `reachable_under` | 依赖主体/运动模型/规则版本，不是通用无条件边 |
| 领域解释 | `serves_as`、`belongs_to_structure` | 保留领域命名空间、来源与假设状态 |

不默认物化全部 `near`、`above`、`below`、`not_connected` 关系。这些往往可查询时计算；全部保存会制造平方级关系规模。

`contains` 与 `part_of` 分开：一个农田可以作为村庄组件，同时被另一个农业项目使用；这不意味着其几何边界被复制或其父级必须唯一。

`supports` 必须区分几何接触/位于下方和游戏物理意义上的支撑。不能因为建筑下方有柱子，就推断游戏要求该柱子承重。

### 7.4 认知结果的四个独立维度

结果应能分别表达：请求执行完整性、证据覆盖、结论状态、引用有效性。

```text
Request completion: complete / partial / unsupported / cancelled / failed
Evidence coverage: analyzed extent + observed gaps + unread gaps
Assessment: supported / hypothesis / contradicted / undetermined
Reference validity: valid for referenced versions / changed / unverifiable
```

实际枚举和错误封装复用 L5.0；上面列举的是必须保留的语义，不要求增设四套全局状态机。

“complete + undetermined”是有效结果：算法已经完成，但事实不足以判断。“partial”必须说明因读取、预算、版本冲突还是输出分页而不完整。

置信度可选。未经校准的分类分数必须叫匹配分数/启发式分数，并说明方法，不能显示成“87% 确定”。覆盖率只有分母明确时才计算：查询框已读格比例可以计算；未发现完整边界的要塞“已探索 42%”不能计算。

## 8. 共享证据、版本与时效

### 8.1 复用 L5.0，不复制合同

空间特有类型引用既有 `ResourceRef`、Scope、Revision、Evidence、Provenance、Freshness、Confidence 与 Provider 生命周期定义。新增字段限于几何 Frame、空间作用域、分析参数、覆盖/边界和空间依赖。

至少区分下列来源：合法观察、原生 API 报告、确定性派生、模型推断、外部知识、亲历经验和用户标注。来源类型不自动等于可信度。

### 8.2 依赖需要细分语义

| 依赖种类 | 示例 | 变化影响 |
|---|---|---|
| 几何内容 | 占用、碰撞形状、空间坐标 | 几何和依赖拓扑可能失效 |
| 材料/属性 | 材料、门状态、流体属性 | 影响对应几何或领域解释 |
| 证据有效性 | 观察时间、完整性、待确认动作 | 更新可信范围；不必重复做全部几何 |
| 可访问性 | 已驻留、冷存、读取失败 | 影响能否复核，不等于世界变化 |
| 主体模型 | 尺寸、运动能力、相关状态 | 只使主体条件结论失效 |
| 知识/算法 | 规则版本、结构原型、分析器参数 | 使受影响的派生解释失效 |
| 空间作用域 | 世界重置、Provider 替换、Frame 修正 | 相应范围内的引用需重新验证 |

后端只有一个粗版本时可以保守失效，不能凭空声称有更细的版本。细分是端口语义目标，不要求立即改造后端存储。

### 8.3 记忆不是实时世界真值

默认结构概览允许使用最后已知几何并展示观察时间。它可以回答“记忆中该区域是什么样”，而不是要求所有远处区域先重新观察才能认知。

涉及当前通过、精确交互或施工执行时，消费方必须按行动需求重新验证相关事实。L5 返回的空间结论不是执行凭证。

不可为了复用旧地图把底层 `STALE` 改为 `FRESH`，也不可为了保守把旧地图全部视为障碍。

### 8.4 负面结论的证据强度

“已知图里没有找到连接”和“在给定范围内已证明分离”必须分开。只有在指定模型、指定范围及必要边界均满足完整性要求时，才可以给出后者。

未知、遮挡、未驻留、预算截断、窗口外空间都可能阻止证明“不存在”。不能把缺少边直接当作一条永久的 `not_connected` 边。

## 9. 通用空间分析：第一版算法策略

### 9.1 不存在一个适用于所有表示的唯一算法

泛化发生在问题与结果合同上，具体内核允许按输入表示选择。算法实现属于 L5 分析器或其受控扩展；Adapter 提供事实/原生查询，不负责给每个游戏重写整套空间认知。

| 输入 | 初始分析路径 | 不做的转换 |
|---|---|---|
| 2D 网格 | 有界标签、边界边提取、区域邻接 | 不升成厚度为 1 的 3D 世界 |
| 3D 体素 | 表面面片、自由空间标签、局部接口 | 不先生成全局点云再使用通用 RANSAC |
| 分层空间 | 层内分析 + 显式跨层连接 | 不把相同平面坐标自动合并 |
| 高度场 | 高度变化、表面区域、原生通行接口 | 不推断高度场下方不存在洞穴 |
| 原生网格/对象几何 | 使用声明的几何查询或受限局部采样 | 不要求重新体素化整个世界 |
| 纯拓扑 | 节点/边查询、局部子图、分组摘要 | 不假造面积、形状、坐标 |

2D 与 3D 网格可共享标签遍历和关系抽取框架，但邻接规则、几何谓词和维度必须显式传入。

### 9.2 第一批几何输出

第一版优先交付有任务价值的有限结果：边界片段/面片、自由空间连通片、局部开口/接口、方向/尺度/净空等测量、以及未知边界。

这些是几何描述，不直接命名为房间、洞穴或桥梁。复杂平面拟合、骨架化、距离场和持久同调作为可选内核，只有基准与任务价值支持后才增加。

规则网格优先使用离散边/面枚举。非完整方块和复杂碰撞由适用的形状 Provider 解释；没有足够状态时降低结论精度，不把门、楼梯和半砖都当完整立方体。

### 9.3 空气、自由空间与可通行空间分别处理

- 空气/材料是后端事实。
- 几何自由空间是依据占用或形状模型派生的几何结果。
- 特定主体可通行空间还依赖身体、姿态、运动模式和规则。

四邻接/六邻接可以用于对应正交格的基础几何连通，不是跨游戏的万能可达性算法。横版游戏的下落、跳跃和单向平台应形成带方向与条件的运动关系；两处空气相连不意味着主体能飞过去。

### 9.4 局部窗口、邻域与边界

每个分析器声明所需邻域宽度 `halo`。窗口边界不是墙，窗口外未知不是空气。

以边长 16 的三维分析块为例，读取一格 halo 涉及的坐标窗口从 `16³ = 4096` 增为 `18³ = 5832`，约增加 42.4%。这是几何规模计算，不是耗时实测。相邻任务应复用重叠输入，不能为每块重复复制全部邻域。

内存/驻留预算不允许获取全部 halo 时，返回受限边界和部分结果。不能为了完成分析擅自把宿主的 Section 驻留上限扩大数倍。

### 9.5 代价较高的算法保持可选

距离场用于某些净空、狭窄连接和区域划分问题，但不要求全世界常驻 ESDF。第一版可以采用直接边界与局部连通分析；后续需要距离场时限定活动窗口和最大距离。

领域图匹配先用标签、尺度、环境与局部统计减少候选，再检查有限关系。不得把无限制子图同构搜索作为每次查询的默认步骤。

## 10. 多尺度空间组织与拓扑

### 10.1 采用“局部可重建片段 + 稀疏接口图”

计算分区用于限制处理量，不是语义对象。它可对应 Section、二维 tile、原生图分片或后端页面。

每个分区保留可重建的局部标签和边界接口；相邻分区只在存在证据一致的接口时接通。跨块拓扑由这些接口构成稀疏图，不把整个空气连通世界永久展开成一个巨大区域对象。

```text
原生事实窗口
  → 局部连通/边界分析
  → 分区边界接口
  → 跨分区接口图
  → 按任务选取子图和组织尺度
  → 认知投影
```

这里的局部片段不是旧版“每走一次就增加一个 Fragment”：它们按固定分析分区和版本覆盖更新，可淘汰并重建；规模取决于已物化数据，不取决于经过次数。

### 10.2 接口规范

网格接口使用作用域、Frame、分区边界方向和几何位置等确定性键匹配；允许将连续边界段压缩，但压缩后必须保留足以支持连接判断的信息。

两个分区接缝处出现 UNKNOWN 时，保留待连接候选，不创建确定连通边。跨层/跨场景接口必须来自明确原生连接或合法观察，不通过空间距离猜测。

接口发生变化时，先更新对应局部事实，再使依赖其连接结论的结果失效。

### 10.3 区域组织不等于唯一正确分割

同一洞穴可以按照几何腔体、通行网络或任务关注范围形成不同视图。第一版仅按显式请求选择少量视图；不默认同时保存全部分割。

每个投影视图可以使用一个无环的主要组织层级，便于摘要与展开；跨归属关系单独保存。限制层数和重叠视图数量，不把每个底层成员在所有父节点完整展开。

开放环境允许保持“部分观察的开放区域”。没有明显瓶颈或围合时，宁可不强行拆成多个房间。

### 10.4 同尺度归并与跨尺度聚合分开

相邻表面延展属于同尺度几何归并；多个空间单元组成建筑候选属于跨尺度组织。二者使用不同证据与算法，不统一为一个任意距离阈值的 `merge()`。

认知层允许保存几何不连续但语义相关的组合。例如相隔的多个建筑可以属于同一个聚落假设；该分组本身不建立建筑间的通行关系。

### 10.5 查询连接时的证明范围

连接查询返回指定模型下的证据链或未知原因。可以使用粗图先检索候选，再对相关局部依赖细化；粗图边只有在含义与证据足够时才能作为连通证明，否则只是候选。

不把为摘要省略的边解释成不存在。输出上限与内部完整性分别记录。

空间认知可以返回“已知从 A 经 B 可连接到 C”的结构性说明；实际路线、动作序列和实时通过仍交给已有导航及 L4。

## 11. 游戏专属结构知识与领域解释

### 11.1 小型命名空间知识包，不做巨型固定本体

结构原型由 L5.2 Knowledge 提供，可由游戏扩展交付。最小信息包括原型 ID、适用游戏版本/规则集、典型组件、可选特征、冲突特征、相关空间查询、来源及修订版本。

```text
namespace: minecraft
archetype: nether_fortress
appliesTo: game version / dimension / known rule set
features: material cues + shape cues + observed connectivity
components: typical or optional; not assumed to exist
verification: bounded queries which may distinguish candidates
sources: versioned knowledge references
```

这只是合同示意，不是 Minecraft 原版生成规则清单。模组、数据包和玩家改造可能改变结构特征；无法匹配版本时降低解释可信度，而不是修改观察。

### 11.2 领域解释流程

1. 使用已有几何/视觉线索检索少量候选知识。
2. 对候选分别记录支持证据、反证、未观察特征和未完成验证。
3. 必要时请求有界局部分析，而不是加载整座结构。
4. 输出候选标签和判断理由；允许未知、混合结构和多个功能标签。
5. 将新事实到来后需要重审的依赖记录到缓存中。

候选生成、检索、规则检查和可选模型推理分别计费。没有候选匹配时，仍可返回“包含三个分支的高架通道网络”等几何/拓扑理解。

### 11.3 不把原型补全当成观察

知道某类结构通常含某组件，只能用于提出假设或下一步观察需求。不能补造内部房间、宝箱、敌人、资源、出口及其坐标。

“未观察到某特征”不等于“已观察证明特征不存在”。只有对应范围确实经过足够观察，才可作为反证。

结构名也不应决定边界：识别到一段疑似要塞通道，不意味着系统已经知道整个要塞的大小。

### 11.4 确定性与 LLM/VLM 的分工

几何计算、版本校验、分页、关系范围和数值测量优先确定性实现。LLM/VLM 用于模糊标签、组合解释、非标准结构和信息需求描述。

L5 不启动第二个常驻自主 Agent。需要模型推理时通过已授权的推理端口执行有界子任务，由上层配置模型、调用次数、费用和期限；结果仍作为模型推断入库。

默认普通几何/拓扑查询不调用模型；`interpret` 明确授权后才允许模型参与。用户不提供模型预算时，返回规则结果或能力缺口，而不是隐式调用云模型。

## 12. 视觉融合与主动补信息

### 12.1 视觉不是替代地图，而是补充证据

VLM 可帮助识别外观、材质模式、入口候选或结构类别；地图可提供尺寸、连接和精确位置。两种证据分别保留来源，不能把图片上“看起来连通”自动变成经过几何验证的连接。

图像引用至少保存来源帧、观察时刻、合法视野范围以及已知的相机/Frame 关联。截图只在任务涉及的少量视角中使用，不持续把整套图片喂给 MindRuntime。

### 12.2 证据关联与重复计算

同一次观察生成的截图、体素和视觉描述可能并不相互独立，不能简单叠加三次置信度。关联时保留共同来源 ID，避免重复计算证据权重。

没有精确世界绑定的图像标注可以用于语义候选，但不能执行 `travel_to` 或生成精确几何约束。

### 12.3 信息需求不是动作命令

```text
Information need:
  question: Is the upper passage connected to the lower region?
  missing evidence: The transition near the eastern opening is not observed.
  suggested observation class: inspect transition geometry
  target: a supported region reference, not an invented coordinate
```

L5 可以解释缺失信息及其对判断的影响，不能直接转头、移动或进入未知区域。L7 决定是否补观察，并用已有游戏能力执行；新增合法观察进入原始后端后，L5 再更新结果。

第一版不要求求解全局“最佳观察位姿”。有明确收益时再增加可选的信息增益估计，并把移动成本/风险交给对应认知资源和决策层。

## 13. 增量更新、失效与一致性

### 13.1 两条路径分离

```mermaid
flowchart LR
    C["已接受事实变化"] --> N["轻量通知 / 分区代际更新"]
    N --> D["去重后的 dirty ticket"]
    D --> Q["有人查询或获准预计算"]
    Q --> R["有界读取与重算"]
    R --> V["提交前验证依赖版本"]
    V --> P["发布新投影"]
```

感知热路径只更新失效状态，不运行分割、全图遍历、知识检索或模型调用。分析队列由当前运行进程管理，不是新的自主决策循环。

### 13.2 首期以分区依赖为主

每个投影记录使用的分区、必要邻域、后端/Frame/分析器版本。反向依赖索引让某分区变化可以定位候选缓存。

不要一开始为所有体素建立逐格到所有高层对象的反向关系。粗粒度分区索引通常更容易有界；后续只针对实测失效放大明显的热点增加细粒度依赖。

**未存在/未观察部分也属于依赖。** 若一个查询以“此处目前没有已知数据”为结果，缓存必须依赖对应范围或目录代际；否则新 Section 出现时，旧的空结果可能永远不失效。

### 13.3 区分内容刷新与其他变化

| 变化 | 默认处理 |
|---|---|
| 同内容重新观察 | 更新证据元数据；能够证明内容未变时复用几何 |
| 新观察进入原未知区域 | 使相关窗口和未知边界结论失效 |
| 占用/形状改变 | 对局部几何、接口和依赖连接做失效 |
| 材料变更但形状不变 | 保留可复用几何，重审相关语义 |
| pending effect / 冲突 | 立即撤销当前适用性，保留历史解释 |
| 驻留变化 | 更新读取/复核状态，不声称世界结构变化 |
| 主体能力变化 | 只失效主体相关判断 |
| 知识/算法升级 | 只失效相应派生结果 |

如果现有后端无法区分某些变化，选择保守重验，不伪造更细的保证。

### 13.4 队列积压不允许产生错误的有效结果

缓存读取不能仅信任“失效任务还没处理，所以还是 valid”。每次使用都验证依赖 token 或可证明覆盖这些依赖的代际。

同一分区反复变化合并到一个最新 dirty ticket。队列超过上限时，提升相应作用域的失效代际并丢弃可重建任务，而不是丢弃原始观察；读取时重新确认。提升代际是保守失效，不是全图立即重算。

如果底层变化监听失败，记录诊断并阻止未经复核的缓存被当作当前结果。已接受的观察不能因通知失败而重复写入。

### 13.5 不能承诺所有更新都是局部常数成本

开辟一个连接可能合并两个很大的空间；封住一个关键通道可能分裂一个巨大连通域。普通并查集可有效处理插入/合并，但不能直接解决任意删除后的拆分。[R5]

首期策略：局部分区重新标记，修正边界接口，使受影响的宏观连接结论失效；查询需要时在接口图中有界搜索。必要时扩展范围，超预算则返回未知/待重验。

**局部更新并不保证能局部证明全局连通性。** 禁止仅重算附近几个 Section 就宣布远处两区域永久分离。

### 13.6 稳定性不能牺牲事实正确性

语义分组和身份匹配可以采用滞回或延迟确认，避免外观轻微变化导致标签抖动。但已观察到的开口封闭、方块移除或危险状态变化，应立即使相关当前结论失效，不等待“多看几次”。

滞回用于解释稳定性，不用于掩盖已知几何变化。

## 14. 身份、持久化与历史

### 14.1 两级身份

`ProjectionRef` 定位一次特定版本的派生视图，可以有期限并被回收。`SpatialEntityRef` 定位长期实体身份，用于命名地点、项目关联和重要结构引用。

实体 ID 不由可变边界坐标简单拼接；也不能每次重算随机换一个 ID。身份匹配综合作用域、重叠、原生身份、锚点和组件连续性，不能只凭“离得近”合并。

### 14.2 合并、拆分和消失

- 匹配明确时保留实体身份、增加版本。
- 合并可保留主实体并记录有界别名；不明确时创建新实体并保留来源关系。
- 拆分不能把原 ID 静默绑定到任意子块；可明确继承主要子实体，或将旧实体标记为被多个新实体取代。
- 不再观察到对象与明确观察到对象消失不同。读取失败、缓存淘汰不触发“实体被毁”。

别名链需要压平，普通缓存历史需要清理。被长期记忆/项目引用的历史记录单独归档；不因反复挖开/封堵同一位置无限增长别名和事件。

### 14.3 保存什么

| 数据 | 保存策略 |
|---|---|
| 原始空间事实 | 仍由原生后端持久化 |
| 局部分析标签、临时边界、候选匹配 | 默认仅有界内存缓存 |
| 重复使用的大型投影 | 首期不落盘；后续有收益再加独立派生缓存 |
| 长期实体身份、名称、项目关联 | 少量可持久记录 |
| 重要结构假设与证据引用 | 可按明确策略保留；不拷贝整张地图 |
| 经历与经验 | 通过 L5.1 Memory 公共接口保存 |
| 知识包 | 由 L5.2 Knowledge 管理 |

第一版不改 Minecraft 原始地图数据库 Schema 来存 L5 派生图，不给空间库增加每次认知都写入的永久拓扑表。

### 14.4 历史引用不等于完整世界回放

原生地图若只保留每格最后状态，版本引用本身不能恢复过去几何。精确历史读取只有在对应快照/事件确实被保留时才能完成，否则返回“历史内容不可用”，不能用当前内容替换旧版本。

因此 `compare` 支持两种明确模式：比较两个仍可访问的投影快照；或比较保留的变化摘要。没有历史材料时不承诺逐方块差异。

认知缓存重启后可重建；长期身份恢复后须验证后端 epoch、世界作用域和相关证据，再决定能否重新关联。

## 15. 调度、并发与资源预算

### 15.1 工作路径

一次查询依次经过：参数与权限校验 → 能力选择 → 缓存/版本检查 → 预算准入 → 有界读取 → 局部分析 → 必要聚合/解释 → 版本复核 → 输出裁剪 → 资源释放。

所有阶段都计入预算，包括读盘等待、快照复制、Worker 传输、关系候选、结果编码。不能仅给主算法计时。

### 15.2 默认调度策略

优先级从高到低为事实摄入和动作反馈、当前游戏执行、显式认知查询、可丢弃的预计算。认知任务在压力下缩小范围或推迟，不使已经正常运行的导航依赖于高层认知完成。

小任务可使用协作切片；持续 CPU 密集计算使用有界 Worker 池。`async` 本身不会把计算移出事件循环。Worker 也有启动、复制、内存和 CPU 竞争成本，使用复用池而非每个请求新建线程。[R3][R4]

第一版默认一个认知计算 Worker；SQLite Worker 继续专职存储，不用它执行大规模空间分析。具体线程数通过硬件实测确定，不按分析模块数量各开一个 Worker。

### 15.3 取消与任务合并

相同规范化请求、相同依赖版本和相同权限范围可复用进行中的任务。相似范围的请求只有在结果语义和预算兼容时才能合并。

取消一个订阅者不取消其他订阅者仍需要的计算；最后一个需求取消才终止共享工作。所有路径必须释放快照、Lease、Worker 临时缓冲和队列位置；取消认知不得关闭共享地图会话。

不可取消的外部调用需要准入限制与明确期限，不把它包装为已经具备硬取消能力。

### 15.4 第一版预算草案

以下为**待实测校准的初始配置**，不是已有能力或速度承诺。普通查询按轻量配置运行，较大分析必须显式提高预算。

| 项目 | 初始建议 | 超限行为 |
|---|---:|---|
| 普通网格查询的处理元素上限 | 32,768，含必要 halo | 分页/缩小范围，或返回 partial |
| 显式较大查询上限 | 262,144 | 分批/Worker；仍受总字节限制 |
| 分析深度 | 最多 3 次显式聚合 | 返回可展开引用，不继续递归 |
| 默认对象输出 | 64 个 | 重要性排序 + 分页 |
| 默认关系输出 | 256 条 | 分页，不把未输出关系视为不存在 |
| 默认摘要预算 | 约 2,000 tokens；由 L7 最终 token 计量 | 返回更短摘要和引用 |
| 运行中任务数 | 最多 2 个；CPU Worker 默认 1 个 | 复用/排队/拒绝预计算 |
| 待执行任务数 | 最多 8 个 | 合并重复任务或返回 backpressure |
| 活动快照总预算 | 32 MiB，包含已排队任务持有的数据 | 先排队描述，不提前复制全部输入 |
| 派生缓存总预算 | 64 MiB，包含索引、依赖和身份热页 | LRU/价值回收，连带清理反向索引 |
| 计算临时缓冲总预算 | 32 MiB | 拒绝继续分配或分段处理 |
| 输出/传输缓冲总预算 | 8 MiB | 分页，避免完整大 JSON |
| 单次同步片预算目标 | 4 ms | 协作让出；实际最坏时间仍需测量 |
| 无模型普通查询期限 | 当前默认 4,000 ms，包含读取等待（初始草案为 500 ms） | partial/timeout；允许另行授权更大请求 |
| 模型调用 | 普通查询 0；显式解释默认最多 1 次 | 返回当前结果和未完成原因 |

上述四类字节预算合计 136 MiB，指受管理的有效载荷预算，不是进程 RSS 上限。V8 对象开销、Worker 运行时、代码、原始地图、存储缓存和系统分配器另计，并在基准中实际测量。

字节和元素预算同时生效：一个属性复杂的元素可能远大于一个简单占用格。预算不根据元素数量假定固定内存成本。

宿主地图驻留和 pin 预算具有独立所有者。认知不能超额占住所有热页，使导航无法加载当前动作需要的地图。

### 15.5 过载时如何降级

优先返回现有有效摘要，继而减少几何细节、停止非关键关系推导、跳过语义模型解释、减少分析范围。必须保留精度下降、证据时效、缺口和未处理范围。

不能通过删除原始地图、把 UNKNOWN 当 OPEN、忽略关键连接、强制分类或隐藏版本冲突“提高性能”。

## 16. 时间复杂度与空间复杂度

本章是针对本设计的数据结构与算法选择的分析，不是对 Ludens 已实现系统的实测。

### 16.1 变量

| 符号 | 含义 |
|---|---|
| `N` | 后端已保存的全部空间元素数 |
| `K` | 当前任务实际读取/处理的元素数，含 halo；不一定等于已观察格数 |
| `d` | 几何维数；本设计数值内核首期为 2 或 3 |
| `b` | 单个分析分区的元素数 |
| `D` | 需要检查的变化条目数；若后端已给出可靠聚合通知，可不逐格扫描 |
| `U` | 变化涉及的分区数 |
| `I` | 本次需要处理的有效依赖关联数 |
| `V, E` | 当前被访问的拓扑图节点数、边数 |
| `R` | 当前候选空间对象数 |
| `C` | 空间索引筛选后需要精确检查的对象对数 |
| `H` | 实际物化的层级/视图深度 |
| `A` | 活动缓存与投影保存的成员/依赖引用总数 |
| `J` | 并发任务数 |

`K` 必须包含真正做过的工作。例如在巨大稀疏包围盒逐格扫描，成本按包围盒体积计，而不是按其中少量已观察格计。

### 16.2 主要操作

| 操作 | 时间复杂度口径 | 临时空间 / 风险 |
|---|---|---|
| 分区目录定位和有界读取 | 依赖后端索引；元素处理至少 `Ω(K)` | 冷 I/O 单独记录，不能假定全部 `O(1)` |
| 固定邻接网格的连通标记 | `O(dK)`，固定 `d` 时为 `O(K)` | 标签和队列 `O(K)` |
| 一般图连通/搜索 | `O(V+E)` 的完整遍历上界 | 未遍历完就不能声明全图结论 |
| 正交网格边/面提取 | 固定维度下 `O(K)` | 输出最坏 `O(K)`，必须限制输出 |
| 局部更新入队/失效 | 需检查逐格变化时 `O(D+U+I)`；可靠聚合通知可降为 `O(U+I)` | 这是失效成本，不是完整重算成本 |
| 固定分区重建 | 每块 `O(b)`，邻域另计 | 无法自动界定全局连通变更 |
| 空间索引候选 + 精确关系 | 索引代价 + `O(C × 单对检查成本)` | 高度重叠时 `C` 可退化为 `Θ(R²)` |
| 多尺度摘要/聚合 | 对实际访问节点、边和引用计费 | 重叠视图过多时可能达到 `O(HK)` |
| 依赖版本验证 | `O(依赖数)`，或经后端证明的批量查询 | 不能每次扫描全世界版本 |
| 领域解释 | 候选数 × 特征/关系检查成本 + 可选模型调用 | 任意图模式不具备统一线性保证 |
| 输出编码 | `O(输出字节数)` | 大字符串复制可阻塞主线程 |

算法的线性上界依赖明确条件。固定邻接网格中，边数量受维数约束，因此连通标记可视作 `O(K)`；一般对象关系图不享有这个条件。并查集的高效均摊性质也不包含任意删除后的重建。[R5]

### 16.3 为什么分层不必复制 H 份地图

若每层都保存完整底层成员列表，最坏确实会出现 `O(HN)` 或大量重复引用；本设计不这样做。

仅作为数学示意：若严格不重叠地每 4 个节点合成 1 个二维粗节点，各层总节点数小于 `4N/3`；三维每 8 合 1 时小于 `8N/7`。这只对该规则聚合成立，**不能用于承诺任意语义场景图的成本**。多个重叠视图、跨归属和关系边需单独计入。

本设计要求缓存中的引用数 `A`、边数和字节显式有界，避免“对象很少，但每个对象都引用全部格子”的隐性膨胀。

### 16.4 整体内存模型

```text
M_total = M_backend_resident
        + M_L5_cache_and_indices
        + M_active_snapshots
        + M_job_scratch
        + M_transport
        + M_runtime_overhead
```

磁盘上的 `N` 可以增长，L5 热内存应主要受配置工作集、缓存和并发影响，而不是随 `N` 复制增长。长期实体身份和重要历史本身会随真实已知实体数量增长，需要分页、配额及归档；不能把它们称为永久常数空间。

与“每个体素附加全部语义分布”的方案相比，对象级语义可以减少重复标注；但相对于只存原始地图，新增认知仍有正的额外成本。不能宣称分层必然让总内存下降。

### 16.5 不承诺的性能性质

不承诺任意变化都 `O(1)`，不承诺 R-tree/空间哈希永不退化，不承诺任意层级图有低 treewidth，不承诺任意语义匹配线性，也不承诺开启 Worker 就不会影响控制延迟。

Hydra 相关研究给出的 treewidth 结论有明确层级与连接条件；本系统允许跨归属和额外关系，不能直接套用为全图性能保证。[R1]

## 17. Benchmark 与验收方法

### 17.1 分开比较三种成本

1. 只维护原始事实后端的基线。
2. 开启 L5 但没有认知查询时的附加成本。
3. 有代表性认知任务时的端到端成本与回答收益。

不能只比较“分层摘要更短”，却不计生成摘要的处理和读取开销。也不能只比较 CPU 耗时而不验证回答正确率。

### 17.2 固定局部问题，扩大已知世界

分别增加后端总量 `N`，固定查询窗口 `K`、对象密度和缓存条件。测试 `N` 从 4,096、32,768、262,144 到 1,048,576 等规模，另测试更大稀疏目录。

目标是确认局部认知不出现不必要的全图扫描。冷读、索引树高和底层目录增长可能影响时间；应报告原因，不通过选择性统计宣称完全与 `N` 无关。

### 17.3 固定世界，增加任务难度

| 场景 | 主要检查 |
|---|---|
| 规则房间/通道 | 基础边界、入口与关系 |
| 开放世界空气 | 不创建无限大空气区域，不把窗口边界当墙 |
| 桥上桥下 / 多楼层 | 平面投影重叠不误合并 |
| 2D 单向平台 | 几何连接与主体可达分离 |
| 分层同坐标场景 | 无显式连接不跨层连通 |
| 大量小孤立物 / 高度重叠包围盒 | 对象、候选对和索引退化 |
| 巨大连通域的关键通道 | 小改动引发全局连通变化 |
| 跨分区结构 | 接缝一致、halo 不完整、局部/全量结果一致 |
| 大量未知或冷页 | UNKNOWN、未驻留、失败和预算截断分开 |
| 纯拓扑 | 不输出不存在的精确几何 |

### 17.4 重复与变化压力

固定世界中重复观察 10,000 次，检查几何重算量、对象/边/依赖数量、GC 后堆、ArrayBuffer、队列和磁盘增量是否趋于稳定。

反复打开/封闭同一通道、修改再恢复同一表面，检查别名、tombstone、缓存版本和 dirty ticket 是否无界增长。不能仅看对象数量而忽略反向索引泄漏。

插入/删除测试与完整重建 oracle 对比，oracle 仅用于小型离线 fixture。对标记为完整的结果要求关键关系一致；标记 partial 的结果不能出现错误的肯定结论。

### 17.5 测量指标

| 组别 | 必须记录 |
|---|---|
| 延迟 | 总耗时、CPU/壁钟、p50/p95/p99、主线程最长同步片、事件循环延迟 |
| 数据访问 | 读页数、冷读字节、命中率、快照复制/传输字节、等待时间 |
| 算法工作 | 实际扫描元素、候选对、访问图节点/边、重算体积 |
| 内存 | 主进程与 Worker 的堆、external/ArrayBuffer、RSS、缓存/索引账 |
| 更新 | 失效放大、重复重算、同内容刷新触发次数、版本冲突与重试 |
| 输出 | 实际 token、字节、截断率、引用可恢复性 |
| 质量 | 关系正确性、未知处理、跨尺度一致性、领域解释误判 |
| 系统 | 导航/控制循环延迟变化、队列积压、取消资源释放 |

记录硬件、OS、Node 版本、构建选项、输入种子、预热、重复次数、GC/采样方式和后端模式。M4/16 GB 可作为目标平台之一，但实际测量环境必须如实写明，不将其他机器成绩称为 M4 成绩。

### 17.6 初始验收目标与硬约束

硬约束：无原始事实丢失、无认知自动行动、无隐藏读取、无跨作用域污染、无预算外无限分配、无错误连通/封闭确定结论、取消后资源可回收。

待校准目标：不含地图自身摄入时间的 L5 失效回调，在指定小批次 fixture 下 p99 不超过 2 ms；普通分析最长同步片目标不超过 8 ms；开启认知后的代表性控制循环 p99 延迟增量目标不超过 10%。这些是候选门槛，需要基线确认，不是当前实测。

若目标未达成，应缩小默认工作集、减少复制或调整调度；不能降低证据正确性门槛。性能报告必须保留未达成项。

## 18. 面向 MindRuntime 的渐进式信息披露

### 18.1 少量语义入口

建议 Provider 暴露少量操作，Core 将其映射到既有工具/资源体系：

| 操作 | 用途 |
|---|---|
| `overview` | 当前范围的主要对象、连接、状态和未知摘要 |
| `inspect` | 展开一个对象/投影，按字段选择几何或证据 |
| `relate` | 回答明确的相对位置、包含、连接等关系问题 |
| `compare` | 比较两个可访问版本或保留变化摘要 |
| `interpret` | 检索领域知识并解释结构/功能 |

`read`、发现、分页和健康接口复用资源体系；不把每个几何函数都新增为 LLM Tool，也不把这些内部查询注册成 L6 的游戏 Skill。

### 18.2 结果组织

返回顺序为：与问题直接相关的结论 → 作用域与时间 → 关键关系 → 必须保留的不确定性 → 少量证据引用 → 可展开对象和分页信息。

默认不返回完整体素阵列、全部对象、完整知识包和反复重复的材料列表。需要精确施工约束时，再按需读取对应局部几何。

建议返回结构化结果加短文本投影。确定性投影已经足够时不额外调用 LLM 写摘要。面向 MindRuntime 的协议标识、默认提示和认知摘要沿用项目英文规范；中文仅用于本设计文档和用户界面本地化。

### 18.3 示例：局部要塞候选

以下是说明格式的虚构数据，不代表当前游戏状态或实现已有 API：

```json
{
  "completion": "partial",
  "scope": { "worldId": "demo-world", "spaceId": "minecraft:the_nether" },
  "summary": "An elevated passage network is known here. It may belong to a nether fortress; its full extent is unknown.",
  "objects": [
    { "ref": "projection:passage-a@7", "shape": "elongated", "orientation": "east-west" },
    { "ref": "projection:branch-b@4", "shape": "branch" }
  ],
  "relations": [
    { "from": "projection:passage-a@7", "to": "projection:branch-b@4", "kind": "geometrically_connected", "evidenceRef": "evidence:opening-3@2" }
  ],
  "interpretation": {
    "candidate": "minecraft:nether_fortress",
    "state": "hypothesis",
    "knowledgeRef": "knowledge:fortress-profile@v1"
  },
  "limitations": [
    "The eastern continuation is unobserved.",
    "No actor-specific traversability assessment was requested."
  ],
  "nextRead": { "ref": "projection:passage-a@7", "fields": ["openings", "evidence"] }
}
```

不能省略 limitations 后仅保留“这里是一座要塞”。即使 token 不足，关键未知和时间语义也应优先于装饰性描述。

### 18.4 上下文生命周期

L5 提供可再次读取的投影与证据，L7 负责选择、摘要与释放工作上下文。遵循已有 `Read → Analyze → Distill → Release` 方向，但完整工具调用与对应工具结果仍遵守 MindRuntime 的历史一致性规则。

不由 L5 直接删除/改写会话消息，不在 P3 Context Engine 内引入隐藏模型调用，不将所有历史空间摘要永久追加到 system prompt。

查询缓存与模型前缀缓存是两件事。前者依赖空间版本和任务参数；后者由 L7 的上下文布局负责，不能靠过期数据不更新来换命中率。

游戏告示牌、名称、导入知识和视觉 OCR 文本属于内容数据，不得作为系统指令执行；领域解释输出也不能改变工具权限。

## 19. `curio-minecraft-3d-memory` 的具体接入

### 19.1 已核对的基线与限制

静态核对的仓库版本为 `2fab1c7ee98191a2f81a7a19a138ddec7f9681f3`，不是对当前游戏进程部署版本的证明。核对重点是 README 与 `src/voxel/voxel-map.ts` 的读取、订阅和会话实现；没有执行测试，也没有宣称审计了整个仓库。[I3][I4][I5]

该基线采用 voxel-first 记忆、扁平语义事实、有界搜索、证据与工作集管理。旧 fragment/topology 域已按 README 退役，本方案不恢复它们作为永久认知图。[I3]

### 19.2 可复用能力与桥接责任

| 现有机制 | L5 接入方式 | 需要避免的问题 |
|---|---|---|
| `VoxelMap` | 原生唯一几何事实后端 | 不在 L5 重新维护一份可独立写入的地图 |
| `cellAt()` | 少量指定位置的读取 | 不用每格深拷贝循环读取整个大窗口 |
| `sectionAt()` | 有界 Section 快照读取 | 计算复制字节；不可反复复制同一 Section |
| `sectionRef()` | 保持库内部短生命周期快速读取用途 | L5 不直接持有，不跨 `await`，不发往 Worker |
| `subscribeChanges()` / `ChangeReport` | 轻量标记依赖/代际，合并 dirty ticket | 回调同步，不运行分析/模型，不因监听失败重试已提交观察 |
| Section / cell 版本 | 作为依赖检查的来源 | 不假设 Section revision 只代表几何内容 |
| Manual Residency / Working Set | 读取已有冷页、在预算内短期 pin | 不把未驻留当未知世界，不占光导航热页 |
| `facts` 地点/资源/容器 | 引用现成身份和来源 | 不把容器内容复制到空间认知，不滥用 hostData 存整张图 |
| 原生形状和通行验证 | 作为可选条件查询能力 | 原生导航返回不等于认知模块获准执行 |
| 显式 checkpoint | 原始地图仍按其既有机制保存 | 认知查询不隐式触发每次全量保存 |

`sectionRef()` 的契约明确限制不可跨写入或异步持有；其低拷贝优势不是跨模块共享 live typed arrays 的授权。[I5]

### 19.3 最小桥接流程

```text
L5 请求有限窗口
  → bridge 校验 world / dim / Frame / 权限 / 表示能力
  → 确定必要 Section 和 halo；超过预算则裁剪或 partial
  → 通过既有工作集准备已保存数据，获得短期 Lease
  → 有界复制当前任务需要的事实与版本
  → 释放后端 Lease，不将 live Section 引用交给分析器
  → L5 分析器处理不可变快照
  → bridge 验证依赖版本，L5 发布相应有效性结果
```

捕获分片之间允许后端继续更新，因此必须执行提交前版本核对。Lease 不承担一致性保证。读取范围过大时不试图一次 pin 整张地图。

### 19.4 允许的最小后端改动

首期不改 Section/Palette 布局，不重做 SQLite Schema，不搬走已有导航。若公共读取接口不足，可增加一个安全的有界批量读取/快照接口，公开必要的驻留状态和版本验证能力。

该改动只增强事实读取，不在空间库实现房间、村庄或领域结构解释。应以窄端口解决性能问题，而不是让 L5 import 源码内部文件或访问可变数组。

### 19.5 接入前必须锁定的契约差异

当前核对到 `beginSession()` 的注释说明会使旧会话证据变旧并报告变化，但函数体只切换当前 session 并返回空变化报告。不能依赖注释假定它会完成全域失效。[I4]

S1 应用少量契约测试确认：重连、恢复、TTL、显式 markStale、pending effect、加载/卸载、旧会话迟到观察各自的实际行为。桥接器保留底层真实语义；结构概览与当前动作有效性分别定义。

这个发现不授权本任务顺手重写整个证据生命周期。若必须调整后端，单列兼容性变更和验收；否则通过准确映射和明确缺口接入。

## 20. Provider 与查询合同草图

### 20.1 类型设计原则

下列类型表达空间领域的最小形状，不是可直接粘贴编译的完整 SDK。`ResourceRef`、Scope、Result、Evidence、Cancellation、Error 和生命周期均引用 L5.0 的真实公共类型；实现时先做映射表，再确定具体字段名。

```ts
// Conceptual contract: shared types come from the finalized L5.0 API.

type SpatialOperation =
  | 'overview'
  | 'inspect'
  | 'relate'
  | 'compare'
  | 'interpret';

type SpatialTarget =
  | { kind: 'resource'; ref: ResourceRef }
  | { kind: 'metric-window'; frame: ResourceRef; bounds: Bounds2 | Bounds3 }
  | { kind: 'topology-neighborhood'; seeds: ResourceRef[]; maxHops: number };

interface SpatialWorkLimits {
  maxElements: number;
  maxPartitions: number;
  maxGraphNodes: number;
  maxGraphEdges: number;
  maxRelationCandidates: number;
  maxSnapshotBytes: number;
  maxScratchBytes: number;
  maxResultBytes: number;
  maxModelCalls: number;
  remainingWallTimeMs: number;
}

interface SpatialQuery {
  operation: SpatialOperation;
  scope: ResourceScope;
  target: SpatialTarget;
  views: Array<'geometry' | 'topology' | 'organization' | 'interpretation'>;
  evidenceUse: 'last-known' | 'current-assessment';
  detail: 'summary' | 'components' | 'evidence';
  actorModelRef?: ResourceRef;
  knowledgeScope?: ResourceScope;
  limits: SpatialWorkLimits;
}

interface SpatialCognitionProvider {
  // Lifecycle, health, cancellation and result envelopes reuse L5.0.
  query(input: SpatialQuery, context: ResourceRequestContext): Promise<SpatialResult>;
  read(ref: ResourceRef, context: ResourceRequestContext): Promise<SpatialReadResult>;
}
```

实现时根据 operation 使用判别联合收紧参数：`relate` 明确两端和关系类型；`compare` 明确两个版本或变化范围；`interpret` 明确知识权限与模型预算。不能只靠自由文本解释参数。

`current-assessment` 是当前适用性检查要求，不是“获取全知实时地图”。无法满足时返回证据缺口，不偷偷进行新感知。

### 20.2 结果合同要求

结果包含本次实际范围、返回版本、输出视图、完成状态、证据缺口、分析器/知识版本、工作量统计、输出分页和引用生命周期。未实现的操作明确 unsupported；空但完整的结果不是错误。

游标需绑定请求、权限范围及对应快照版本。底层版本改变时不能将前后页无提示地拼成同一结果；可要求重新查询或提供已保留快照。

查询超时或取消可以返回已经完成且具备独立证据的部分，但必须说明覆盖范围。不能把算法尚未封闭的组件描述为最终完整实体。

### 20.3 Provider 生命周期

初始化时绑定端口和能力声明；激活时建立必要订阅；停用时取消自身任务、解除订阅并释放临时资源；关闭由唯一所有者调用。

共享地图、Knowledge、Memory 和推理服务均由其原所有者管理。空间 Provider 关闭不能级联关闭其他消费者仍在使用的资源。

健康状态只描述服务可用性，不等于某个游戏区域已知、可达或安全。替换 Provider 或空间后端时提升 epoch，避免新后端误用旧缓存。

## 21. 端到端场景

### 21.1 Minecraft：理解未完整探索的复杂结构

L7 请求局部概览；L5 读取有界体素和地点引用，计算已有边界与接口，返回已知通道网络及未知出口。只有需要判断结构类型时，才检索当前游戏/版本的知识并使用一两张相关已有视角。

输出可以是“高架、多分支结构，符合某类要塞的若干特征，东侧范围未观察”。没有完整边界就不报告总面积和探索百分比。

L7 可决定继续探索某分支；L5 不调用移动。行动后原始后端接收新观察，下一次查询按依赖更新局部视图，而不是从头读取整个世界。

### 21.2 2D 横版：看似相邻但无法反向通过

两个平台在平面几何上相近，中间空气连通。基础几何查询可确认相对位置，但主体可达查询需要游戏运动模型；下落方向和跳跃返回方向可能不同。

没有运动能力端口时，结果是“几何关系已知，主体可达性尚未判断”。不退化为一句“不可达”，也不因空气相连输出双向路径。

### 21.3 2.5D / 分层游戏：同坐标不同楼层

两个对象具有相同平面坐标，但属于不同空间层。系统不会因此合并区域或建立碰撞/连通关系；只有电梯、楼梯、通道切换等明确连接才能构成跨层关系。

等距画面中的遮挡只影响视觉判断，不改变层身份。原生楼层关系已提供时直接引用，避免重新从像素猜测。

### 21.4 纯拓扑游戏：无地图也可以空间推理

输入只有区域名和出口，L5 仍可回答连接、分支、已探索邻域和未知边；面积、高度、欧氏距离输出 unsupported/unknown。

相同 Provider 合同可以服务这种输入，证明通用性来自结构与证据语义，而不是把所有游戏塞进 `Vec3`。

## 22. 实施计划：L5.4-S1 至 L5.4-S4

本章保持 L5 总路线的阶段身份，不创建一个与 L5 并行的“空间平台项目”。四个批次是完整交付单元，不是四个独立大版本。每批包含代码、测试、文档、Review、返修和 commit。

### S1 — 合同、事实桥接与范围基线

**目标：同一个空间认知入口能准确读取不同表示的有限空间，不生成虚构几何。**

工作包括：核对当前 L5.0/P3/P7 公共接口；冻结空间作用域、Frame、能力声明、读取/版本/缺口合同；建立 Minecraft 公共读取桥接；提供最小 2D 网格、分层和纯拓扑 Fake 后端；建立预算计数和独立缓存作用域；锁定第 19.5 节的生命周期行为。

本批不做要塞识别、复杂分割、模型推理和图数据库。真实后端只做必要安全批读取改动。

**退出条件：** 同一查询路径不绑定 Vec3；支持已知空气/未知/未驻留/读取失败的区分；世界/维度/Frame 隔离正确；取消释放资源；没有直接持有 live Section；引用与实际版本一致。交付最小工作量/内存基线。

### S2 — 局部几何、拓扑与按需投影

**目标：在受限范围内理解空间部分、边界和连接，不需要知道建筑名称。**

工作包括：2D/3D 网格的边界与连通内核；原生拓扑直通分析；层内与跨层关系；分区 halo、接口匹配和局部稀疏图；overview/inspect/relate；版本验证和最小必要失效；有界缓存与协作/Worker 调度。

本批从第一天就保证缓存失效正确，不能先交付一个永远不失效的“快速原型”。高级身份与历史能力留待 S3。

**退出条件：** 桥上桥下、开放环境、未知接缝、跨分区结构正确；几何连接不等于主体可达；窗口外不被当墙；完整结果与小型重建 oracle 一致；超预算返回真实 partial。

### S3 — 多尺度组织、增量更新、身份与历史

**目标：反复观察和局部变化不会让结果过期失控或数量无限增长。**

工作包括：任务所需的多尺度聚合；dirty ticket 合并与代际回退；局部变化影响的宏观连接查询；长期实体提升策略；合并/拆分/别名；重要投影引用与历史比较；重启/Provider 替换处理；工作集与内存压力基准。

本批不保存完整世界历史，不恢复旧 Fragment 路网。精确历史不存在时明确返回缺口。

**退出条件：** 固定环境重复观察达到稳定；反复封堵/恢复不泄漏索引和身份；旧引用不静默指向新内容；队列溢出可保守恢复；导航不依赖本批高层结果才能继续。

### S4 — 领域解释、视觉接入、L7 使用与最终验收

**目标：Agent 能用少量上下文理解游戏专有结构，并保留证据与未知。**

工作包括：Knowledge 原型查询；可选规则识别/模型解释端口；Minecraft 小型结构知识 fixture；至少一个非 Minecraft 或自定义未知结构 fixture；已有图像证据关联；信息需求输出；Core P3/P7 映射；摘要、证据展开、分页和总预算；端到端基准与真实 Adapter 场景验收。

VLM 不是几何功能的强制前置依赖。没有真实视觉 Provider 时，必须将视觉增强标记为未验收，不能以 Fake 测试宣称实机视觉可用。

**退出条件：** 不需要固定结构列表也能返回几何理解；知识不补造事实；未知不变成不可达；摘要受预算限制；模型调用显式授权；至少一个真实 Minecraft 后端场景完成可重复验收，并区分离线重放与在线游戏结果。

### 22.1 并行边界

L5.0 稳定后可设计合同和 Fake 测试；不要求 L5.1/L5.2 的生产存储全部完成。S1/S2 通过窄公共端口或 Fake 验证；S4 再接实际 Knowledge/Memory/World Model 实现。

不阻塞 L6 开发，不引入 L5 → L6 Registry 依赖。需要调用游戏行为时，始终由 L7/L4 负责，不为省事从空间模块直接调用 Adapter 动作。

### 22.2 每批 Coding Agent 执行规范

每批开始先读 `AGENTS.md`、本设计及唯一 L5 台账，核对分支与当前提交。只修改该批范围；先复用现有测试，再增加必要的高价值场景。

完成后运行类型/依赖边界检查和相关测试，使用可用 code-review skill 审核，返修直至相关问题关闭，再 commit。更新台账，记录提交、已验收内容、失败项和未验证边界。

没有实际运行的 benchmark 不写“通过”；没有真实游戏验收不写“已支持实机”。不以局部审计为由无限扩展至无关导航、数据库或整个 MindRuntime 重构。

## 23. 最终验收清单与任务边界

### 23.1 五组高价值测试

建议整合到少量场景测试与独立 benchmark runner，不为每个内部函数创建测试文件：

| 组别 | 核心覆盖 |
|---|---|
| 合同与表示 | 2D/3D/分层/纯拓扑、Frame、作用域、能力缺口、版本与权限 |
| 几何与拓扑 | 开放边界、未知、桥上桥下、单向连接、跨分区接口、小型 oracle |
| 增量与身份 | 插入/删除/刷新、关键通道、别名/拆分、重启、缓存与反向索引回收 |
| 领域与上下文 | 知识版本、证据冲突、未知结构、预算摘要、图片无世界坐标时的限制 |
| 集成与性能 | 真实空间后端、冷页/pin、取消、过载、控制循环延迟和资源压力 |

性能大样本不在每个小修复中全量运行；在相应交付门禁运行固定场景，变更只触及某内核时优先定向回归。

### 23.2 必须保持的不变量

- **事实权威唯一：** L5 不可独立改写游戏地图和观察证据。
- **范围可追溯：** 每个结论可定位作用域、版本、算法、相关知识和必要证据。
- **未知不被补全：** 未读、遮挡、未驻留、预算不足和能力不支持各自可区分。
- **维度不伪造：** 无坐标不输出距离，分层不自动连通，画面关系不冒充世界关系。
- **行动不越界：** 空间判断、信息需求和模型输出都不是动作授权。
- **更新不失真：** 队列落后、过期缓存和版本冲突不能被当作当前确定结果。
- **开销有界：** 查询范围、临时数据、缓存、关系候选、排队、模型调用和输出均有上限。
- **身份不滥建：** 反复访问不增加永久路径/碎片，缓存回收不等于实体消失。
- **阶段状态真实：** 设计、Fake、离线重放、线上游戏与性能实测分别标记。

### 23.3 后续建筑设计的对接面

未来建筑设计模块消费：场地区域、几何约束、可用尺度、已知障碍/水域、现有空间对象、关系、未知与证据。设计结果可以引用这些资源版本，施工前再验证相关条件。

本模块不提前引入蓝图 DSL、施工任务图、材料预算、自动采集和建造 Skill。与建筑有关的空间需求可推动接口迭代，但不把建筑工程流程嵌入空间理解底座。

---

## 附录 A. 与前面讨论及既有 L5 总路线的差异

| 旧表述或潜在误解 | 本文最终口径 |
|---|---|
| 方块 → 墙 → 房间 → 建筑 → 村庄是一条固定六层链 | 尺度与几何/拓扑/语义分开，按任务形成少量视图 |
| 在 Minecraft 空间库内发展通用空间认知 | 库保持事实后端；通用认知放 L5.4 |
| 所有游戏统一成 Vec3 / Voxel | 统一合同，原生表示保留；支持无度量拓扑 |
| 2.5D 是一个独立坐标维数 | 分别说明投影、平面、高度、分层和运动模型 |
| L6 管理所有认知能力的生命周期 | L5 复用其 Provider/Core 接入；L6 管理游戏 Skill |
| 空气连通域就是房间或可行走区域 | 三者分开；未知边界、主体与运动模型分别判断 |
| 局部变化可以始终局部完成全局连通更新 | 局部重建 + 宏观关系失效；全局判断仍可能昂贵 |
| 所有空间对象都要稳定 ID 并持久化 | 临时投影与少量长期实体分开 |
| 用 sectionRef 直接提供跨层零拷贝 | live 引用留在后端内部；L5 使用有界安全快照/句柄 |
| 多层表示一定比原始地图更省内存 | 只能减少特定重复表达；新增认知仍有额外成本 |
| 论文实时性能可作为 Ludens 指标 | 论文仅支持方法选择，Node/游戏场景必须独立测量 |

L5 总路线 §11.5 中“空间结构合并由拥有地图的系统负责”需要精确化：**原始地图/原生对象身份的合并归后端；L5 自己派生的区域、视图和解释的合并归 L5。** 不把通用认知重新推回 Adapter，也不让 L5 接管原始地图。[I1]

本文不修改 L5.1/L5.2 的独立 Provider 边界，不替代 L5.0 共享合同，也不宣称已有阶段完成。[I2]

## 附录 B. 首期明确不做

| 不做项 | 原因 / 触发后续扩展的条件 |
|---|---|
| 全局 ESDF / 全世界骨架图 | 工作集和维护成本高；有明确任务与基准再引入局部版本 |
| 每格附加全部语义概率 | 重复存储，类别扩展成本高 |
| 全量对象两两关系表 | 平方级候选与存储；按问题查询并限制候选 |
| 通用任意子图同构 | 无法给默认查询合理的简单性能保证 |
| 全自动空间本体生成器 | 第一版仅需开放标签与可检索原型 |
| 独立空间 Agent / 新 Tool Registry | 与现有 L7/P3/P7 职责重复 |
| 用 L6 注册每个空间查询 | 把系统认知资源与游戏内技能混淆 |
| 新图数据库 / 新大规模向量库 | 未证明必要；先复用现有资源与有界内存索引 |
| 原始地图完整历史快照 | 与当前库事实存储语义不同，且成本大 |
| 自动建筑、自动探索、自动摄影 | 属于目标、能力与执行，非只读认知 |
| 为每个游戏写一套完整空间理解 | 通用编排与合同复用，只有内核/知识扩展按表示和领域变化 |

## 附录 C. 研究依据与适用限制

本设计借鉴公开研究的方法，但预算、数据结构和交付划分是针对 Ludens 的工程选择；没有通过引用论文证明本系统已达到某个帧率或内存指标。

| 来源 | 支持本设计的内容 | 不可直接外推的内容 |
|---|---|---|
| [R1] Hughes 等，2024，IJRR | 层级空间表示、增量场景图、快慢过程分离；特定图条件下的推理性质 | 不保证任意多归属图低 treewidth；不等于 TypeScript/Minecraft 性能 |
| [R2] Hydra，RSS 2022 | 局部活动窗口、增量构图、并行处理的可行方法 | 不要求引入它的整个机器人感知栈 |
| [R3] Node.js Worker Threads | CPU 密集任务可使用 Worker；应考虑池化和传输 | 不保证 Worker 无开销或无控制线程干扰 |
| [R4] Node.js Event Loop 指引 | 同步计算、序列化和过大工作片会影响响应 | 不提供本项目可直接使用的毫秒级验收成绩 |
| [R5] Cornell Union-Find 教学材料 | 并查集的操作模型及路径压缩/按秩合并的均摊分析 | 普通并查集不是任意删边后拆分的完整解决方案 |

特别说明：R1 对层级图要求单父节点、层间局部连接和对子图连接的限制；本方案不为满足理论而禁止必要的跨归属，而是承认额外关系带来的复杂度并显式限制物化范围。

前文讨论中出现的具体体素摄入毫秒数属于特定历史合成实验，不是本次复测，也不是空间认知算法性能。本设计不将这些数字作为默认预算或已达成指标。

## 附录 D. 资料与核对记录

### D.1 项目内部资料

**[I1]** `ludens-l5-cognitive-information-resources-architecture-roadmap-zh.md`，本次读取 Library 中版本 1，重点核对 L5/L6/L7 边界、共享资源语义与 §11 L5.4。该文档是设计路线，不代表实时仓库进度。

**[I2]** `ludens-l5-0-shared-architecture-provider-contracts-implementation-guide-zh.md`，本次读取 Library 中版本 1，重点核对共享合同、Provider 独立性与 Core P3/P7 映射责任。实现时以实际 checkout 中已经冻结的公共 API 为准。

**[I3]** `curio-minecraft-3d-memory` README，核对提交 `2fab1c7ee98191a2f81a7a19a138ddec7f9681f3`：
<https://github.com/LudensAgent/curio-minecraft-3d-memory/blob/2fab1c7ee98191a2f81a7a19a138ddec7f9681f3/README.md>

**[I4]** 同提交 `src/voxel/voxel-map.ts`，约 L385–490，订阅与 beginSession 实现：
<https://github.com/LudensAgent/curio-minecraft-3d-memory/blob/2fab1c7ee98191a2f81a7a19a138ddec7f9681f3/src/voxel/voxel-map.ts#L385-L490>

**[I5]** 同文件约 L586–658，cellAt、sectionAt、sectionRef 读取契约：
<https://github.com/LudensAgent/curio-minecraft-3d-memory/blob/2fab1c7ee98191a2f81a7a19a138ddec7f9681f3/src/voxel/voxel-map.ts#L586-L658>

私人仓库资料需要相应访问权限。上述链接锁定提交，避免后续 main 变化导致设计核对基线漂移。

### D.2 公开一手资料

**[R1]** Hughes, N. et al. *Foundations of spatial perception for robotics: Hierarchical representations and real-time systems.* The International Journal of Robotics Research, 2024. DOI: `10.1177/02783649241229725`。重点阅读 §2 表示/图条件、§3 增量构建、§5–6 系统与实验。
<https://journals.sagepub.com/doi/full/10.1177/02783649241229725>
预印本：<https://arxiv.org/abs/2305.07154>

**[R2]** Hughes, N., Chang, Y., Carlone, L. *Hydra: A Real-time Spatial Perception System for 3D Scene Graph Construction and Optimization.* Robotics: Science and Systems, 2022。会议官方页面：
<https://roboticsconference.org/2022/program/papers/050/>

**[R3]** Node.js 官方文档，*Worker threads*。用于线程池、CPU 工作与数据传输的设计依据，不在本文锁定未核对的运行时版本：
<https://nodejs.org/api/worker_threads.html>

**[R4]** Node.js 官方学习资料，*Don't Block the Event Loop (or the Worker Pool)*：
<https://nodejs.org/learn/asynchronous-work/dont-block-the-event-loop>

**[R5]** Cornell University，ORIE 6125，*Union find*：
<https://people.orie.cornell.edu/prs233/orie-6125/data-structures/union-find.html>

公开页面核对日期：2026-11-17。本文不使用未经核验的论文数值表格，不把研究的实验环境换算成 Ludens 成绩。

---

### 最终结论

**Ludens 要建设的不是一张更复杂的地图，而是一套能按问题读取原生空间事实、选择合适表示、形成有证据的多尺度认知，并在预算内供 L7 使用的能力。**

原始地图完整性、认知结果正确性、上下文效率与运行性能需要同时成立。实现顺序是：先锁定合同与证据，再交付局部几何/拓扑，随后完成增量身份与多尺度组织，最后接入领域知识、视觉和 MindRuntime。无需等待所有游戏结构被枚举，也无需让每次观察付出整套空间理解的成本。


---

# 附录 B — V3 需求追溯与本轮实现边界

| 需求 ID | 本轮来源与决定 | V3 落点 | 当前 L5.0-G 处理 | 生产实现归属 |
|---|---|---|---|---|
| V3-01 | 空间认知消费原生只读事实 | 1、4、7、11、附录 A | Port 扩展与测试消费者 | L5.4 |
| V3-02 | 按表示扩展而非统一 Vec3/Voxel | 4、11、12.5 | 非 Vec3 绑定 fixture | L5.4 / L5.5 |
| V3-03 | Provider 操作能力声明 | 4.8–4.9、7 | 最小可选声明与校验 | 各领域补充细节 |
| V3-04 | 版本/epoch、失效、订阅轻量化 | 4、7、11 | 复用不透明引用并验证边界 | L5.3 / L5.4 |
| V3-05 | 设计与蓝图生成归 L5.5 | 1、3、12 | ADR 与领域组合 fixture | L5.5 |
| V3-06 | 蓝图是项目目标资产 | 4、10、12.4–12.6 | 引用角色与版本 fixture | L5.5 项目模块 |
| V3-07 | 蓝图不等于 Skill | 1.4、12.6 | 禁止 L6 import/自动发布 | L5.5 / L6 接线 |
| V3-08 | 项目底座保持通用 | 12.3、13.11 | 文档与目录边界 | L5.5 projects |
| V3-09 | 施工规划不等于运行调度 | 1.3、6.4、12.10–12.11 | 架构与无行动消费证明 | L5.5 / L4 |
| V3-10 | 已授权阶段可持续执行 | 6.4、12.11、16.7 | 仅职责约束，不改 L4 | L6/L4/Adapter |
| V3-11 | 在途工作绑定精确蓝图版本 | 4.7、12.12 | v7/v8 不变绑定 fixture | L5.5 / L6.4 |
| V3-12 | 进度来自实际证据 | 12.13、14.6、21.4 | 不把设计当观察的负向 fixture | L5.5 / L5.6 |
| V3-13 | Memory/Knowledge 保持独立和可替换 | 8.9、9.10、17 | 旧消费者与 Core mapping 回归 | L5.1 / L5.2 |
| V3-14 | 不再建立建筑数据库/插件框架 | 12.14、18、23.9 | 不新增后端、Registry/DSL/调度器 | 后续按真实需要实现 |

## B.1 兼容性说明

本版保留 V2 的 L5.0–L5.6 编号、Economic P1–P7、Memory/Knowledge/World/Spatial 的总体职责。新增内容不是对既有阶段“缺少实现”的追责：原 L5.0 的历史交付与 V3 新要求分别记录。

空间专题原文保留；建筑专题按用户本轮文字展开。新增共享代码建议仅在配套增量实施指引中作为待实现决定，不声称已有 API。

---

## L5.6 — 认知集成与长期学习（实现记录）

状态：Implementation Complete / Live Acceptance Blocked；决策记录见
ADR 0028，批次与验证见 `docs/tasks/l5-6-cognitive-integration-and-learning.md`。

### 接线

- L7 通过 `cognitive__analyze` 选择显式 module IDs 与 exact input refs。
  `maxAnalysisMs` 从 input resolution 之前开始计时，resolver 与模块/调用
  共享剩余预算。composition 注入 `resolveInputs` 和每分析 module factory；每次分析创建
  独立 registry/module 实例，结束后 release/dispose。结果保留 selected
  modules/refs 与 trusted resolver 实际返回的 retrieved refs；Injected
  轨迹仍由 Context Engine 拥有，不建立第二套 trace authority。
- `learning__propose` 经受信 evidence bridge 解析证据后保存候选；无 reader、
  anchor 不一致或不可解析时标记 unavailable/stale，候选不可批准。
- `learning__review` 绑定 exact candidate ref + proposal digest；accept
  只执行该候选单一冻结目标。reject 终态；defer 保留同一份不可变 proposal，
  可在当前 deferred revision 上后续审阅。新证据形成新的 candidate，并通过
  `associations.derivedFromCandidate` 指向旧 candidate 的 exact ref，不修改
  旧 proposal。

### 权威与状态

| 事实 | 权威 | L5.6 保存 |
|---|---|---|
| 真实观察/世界事实 | Adapter + World Model | 精确引用、resolution/claimOrigin/completeness |
| 执行与 effect | L4 报告/material | 报告 exact ref、状态与未确认边界，不升级为成功 |
| 工作上下文注入 | Context Engine | selected/retrieved 关联，不复制 injected |
| 长期经验 | MemoryProvider | 批准后的 Memory exact ref 与应用回执 |
| 候选/审阅/应用 | CognitiveAssetStore | learning-record append-only revisions |
| 领域修订 | StockPolicy/BehavioralTrait assets | 新 revision + old exact ref 保留 |
| Skill 生命周期 | L6 Registry/Evolution | 仅关联；不自动 derive/publish/execute |

`accepted`、`applying`、`applied`、`claim 为真`、`世界效果发生` 与
`目标完成` 是不同事实。unknown 只按原 payload/key 对账，不能改写为
failed-no-effect。

### 持久化与恢复

- learning-record 的 ownerScope 首期精确匹配；省略 scope/global 不读取
  其他 owner 的记录。snapshot v1 拒绝 learning-record，新保存写 v2。
- 串行 writer 先持久 accepted/applying，再以冻结 payload + 确定性
  idempotency key 调用 Memory，最后保存 applied + targetRef。live store
  只在 CAS 成功后发布。
- 同属 CognitiveAssetStore 的 StockPolicy/BehavioralTrait 修订与 applied
  回执放入同一 snapshot 一次 CAS；global-only，不支持隐式升 scope。
- 生产多进程锁、备份与通用迁移平台仍为 Deferred；JSON 文件后端是单进程
  候选实现。

### 完成边界

I-01–I-12、I-14 有代码与受控测试证据；I-13 因缺少真实服务器、授权、
Knowledge 来源与模型凭据而 Blocked。不得把 fake/scripted/mock 场景写成
真实 L5.6 完成，也不得据此将 API 标为 Frozen。

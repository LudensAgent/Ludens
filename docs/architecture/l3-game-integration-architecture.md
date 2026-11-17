# L3 — Game Integration & Capability Package Architecture

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-G 主体三轴 PASS；Final Supplement S1–S6 三轴 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `b7c8efe`（L3-A～G 冻结后；补充核对；源码未变） |
| 证据等级 | E0（架构/合同冻结）；无真实 Adapter/游戏/模型 E4/E5 |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |
| ADR | `docs/adr/0024-l3-game-integration-and-environment-identity.md`（Accepted） |

> **成功标准**：未来新增一个游戏时，主要工作是提供该游戏的 Package、
> Knowledge、Base Skill 和 Adapter 实现，而不是重新修改 L4、L5、L6
> 的通用架构。

---

## 1. 层定位与边界

| 层 | 职责 | 不负责 |
|---|---|---|
| L7 / Mind Runtime | 目标、策略、长期规划、模型推理 | 游戏动作执行、Skill 身份管理 |
| L6 | Skill 身份、版本、依赖、发布、解析、FixedExecutionDescription | 游戏动作、知识存储、世界观测 |
| L5 | Memory / Knowledge / World Model 存储与查询、L5.3 acceptance | Skill 注册、执行、事件路由 |
| L4 | 固定描述解释、预算、取消、报告、Base 调用 | 选择目标、解析 latest、游戏 SDK |
| L3 | Game Integration Package、Knowledge assets、Base Skill 声明、可信实现绑定、Atomic Action、观察/事件接入 | Skill Registry、Knowledge DB、Execution Runtime、Event Bus |
| Core | Session/Run/Tool/Event/P6 Journal/P7 Resource、组合 | 游戏专属知识/动作词汇 |

L3 不创建第二 Registry、Knowledge DB、Execution Runtime、Event Bus 或
ResourceService。所有资产身份与生命周期仍由既有层拥有。

---

## 2. 执行模型

```text
Agent
  → exact SkillRef
  → L6 Resolver
  → FixedExecutionDescription
  → Core P6 executionId
  → L4 Interpreter
  → BaseSkillImplementation (L3 Adapter)
  → game-specific Atomic Action
  → Game Runtime
```

### 2.1 术语

| 术语 | 定义 | 公开合同 |
|---|---|---|
| Atomic Action | 游戏最低层控制原语（按键/点击/选单位/提交回合） | 否；Adapter 内部 |
| Base Skill | L6 可注册、L4 可执行的有界能力 | 是 |
| Derived Skill | L6 定义/验证/解析、L4 解释 | 是 |
| Implementation | Base Skill 的可执行提供方 | 是；五字段 identity |
| Binding | 声明哪个实现满足哪个 Skill | 是 |

### 2.2 冻结边界

- Agent 的正常动作入口是 Skill，不是 Atomic Action。
- Atomic Action 不注册到 L6、不作为 L7 工具、不进入 L4 IR。
- L4 不要求游戏有 `move_to`/`mine`/`place_block`；动作词汇留在
  Adapter。
- Base Skill 内部可做有界局部反馈，但不能选择新目标、替换方法或
  扩大资源投入。
- 不新增公共 `AtomicActionRuntime` interface，直到至少两个真实
  Adapter 证明稳定共同合同。

详见 `l3-skill-implementation-binding.md`。

---

## 3. Game Integration Package

### 3.1 资产单元

```text
game-integration-package/
├── ludens.game.json
├── knowledge/
├── contracts/
├── skills/base/
├── skills/derived/          # 可选
├── observation/
├── events/
└── implementations/         # 声明清单；声明文件权威
```

Manifest schema version 1；JSON Schema 草案见
`docs/architecture/schemas/ludens-game-manifest.schema.json`。

### 3.2 版本维度（不可合并）

```text
manifestSchemaVersion
packageVersion
gameVersion
adapter.runtimeVersion
skill.version
implementationVersion
observation/event contract version
```

`packageVersion` 永不替代 Skill 版本；`adapter.runtimeVersion` 永不
替代 `gameVersion`。

### 3.3 权威边界

| 项 | 声明者 | 计算/管理者 |
|---|---|---|
| packageId/version、资产清单、binding 描述 | Package | Package release |
| SkillRef/contentHash/version/registrationId/release | 否 | **L6** |
| Knowledge documentKey/revision/contentHash | 否 | **L5.2** |
| `providerRegistrationRevision` | 否 | L3 loader 计算，L6 存储 |
| Contract/observation/event schema | Package | 组合层 resolver/normalizer |
| Knowledge Provider/Backend/数据库 | **否** | 可信 composition |
| 环境/世界身份 | 否 | Adapter + composition |
| Grant | 否 | 可信 composition/操作者 |

Manifest 不授予权限、不自证可信、不指定模型行为、不指定数据库。

### 3.4 Knowledge 后端边界（补充）

- L5 Knowledge 已有可替换的 `KnowledgeBackend`：权威
  `KnowledgeDocumentStore` + 派生 `KnowledgeSearchIndex` +
  `KnowledgeSourceSnapshotStore`；SQLite/FTS5 是首个参考实现。
- API 与存储分离；Document Store 是权威，Search Index 是派生且可
  重建；Vector Index 只能作为可选 Semantic Index，不能替代权威文档。
- 多来源（domain/source）与多 Provider/Backend 是不同维度；
  sourceProviderId、providerId、backend、packageId 不默认相等。
- P7 ResourceService 支持多 Provider 查询，返回
  `completeness: "partial"` + `issues`（没有 diagnostics 对象）；
  当前没有 L5→P7 Knowledge adapter，P3 直接适配单 Provider。该
  Gap 与未来 Profile B–D（PostgreSQL/Vector/Hybrid）均为 Deferred。
- 详见 `docs/architecture/l5-knowledge-backend-and-provider-composition.md`。

### 3.5 信任

- 首期只支持 **builtin / 同仓可信 Adapter**；组合层 allowlist 核对
  packageId/packageVersion/adapterId/runtimeVersion/artifact digest。
- 外部可执行包、签名、沙箱、运行时下载：Deferred，不支持。
- 安装 ≠ 授权；grant 仍由 L4/组合层检查。

详见 `l3-game-integration-package-spec.md`。

---

## 4. Skill / Implementation 身份

### 4.1 五字段

```text
BaseImplementationIdentity {
  registrationId,                 // L6 从精确 SkillRef 派生
  providerRegistrationRevision,   // per-registration 声明哈希
  bindingKey,                     // 包声明的实现槽位
  implementationId,               // 实现家族稳定身份
  implementationVersion           // 实现精确版本
}
```

环境身份（portId/scopeId/worldKey/worldId/sessionId）不进入这五个
字段。

### 4.2 三种事实

| 事实 | 证明者 |
|---|---|
| Identity consistency | L4 admission 精确比较五字段 |
| Implementation authenticity | L3 composition package/trust allowlist |
| Runtime compatibility | L4 `getEnvironment` + `sameEnvironment` |

Identity 匹配不等于代码可信。

### 4.3 不可变注册

- L6 `BaseRegistration` 的 ref/binding 不可变，且没有 rebind/update
  API。
- 任何 implementation binding 变化必须新增 Skill `version`（新
  SkillRef/contentHash）并以新绑定注册；原位 rebind 为 Rejected/Gap。
- 兼容窗口 = Adapter 仍提供旧五字段实现；旧 FixedExecutionDescription
  不会自动迁移。
- 同一精确 SkillRef 不能被两个 provider/Adapter 注册为不同实现。
- 旧 material 的 L4 执行不读取 L6；revoke/disable 不会自动使其失效；
  组合层需在 Adapter 目录或 material 准入层实施失效策略。

详见 `l3-skill-implementation-binding.md`。

---

## 5. 环境 / 观察 / 事件

### 5.1 身份链

```text
Package identity
  packageId / packageVersion / skillNamespace
        │
Adapter implementation identity
  adapterId / runtimeVersion / BaseImplementationIdentity
        │
Connected environment identity
  gameId / gameVersion / environmentRevision
  worldKey / worldId / generation
  portId / scopeId
  environmentBindingId
        ├── L4 binding (portId/scopeId)
        ├── P5 binding (environmentBindingId + source)
        └── L5 identity (worldId/generation)
```

### 5.2 禁止隐式等同

```text
worldKey ≠ worldId
environmentBindingId ≠ portId/scopeId
sourceEpoch ≠ generation
adapterId ≠ packageId
gameVersion ≠ adapterVersion
L5 providerId ≠ L6 providerId
worldSessionId ≠ worldId/worldKey
```

### 5.3 `environmentBindingId`

```text
"envbind:sha256:" + sha256(canonicalJson({
  format: "ludens.environment-binding",
  schemaVersion: 1,
  packageId, adapterId, gameId,
  worldKey, worldId, generation
}))
```

不包含 packageVersion/gameVersion/environmentRevision/port/scope/
source。重置/回滚必须改变 generation 并重建 binding；切换服务器/
存档会改变 worldKey/worldId，generation 按新世界取值，同样重建
binding。同世界重连可 reconnect，sourceEpoch 可旋转。

### 5.4 观察与事件

- Observation：某时刻有界事实；Event：变化通知；两者都不能自动成为
  L5 当前真值。
- Observation → L5.3 `WorldObservationBatch`；`trustedSourceIds` 生产
  必须显式配置；execution result 固定 `reported`。
- Event → Core P5 per-Session binding；`GameSignal.source` 必须等于
  source id；`environmentBindingId` 由组合层包装 normalizer stamping；
  事件不创建 Run/Skill/World fact。
- 省略观察不等于不存在；事件缺失不等于没有变化；`freshness` 由 L5
  查询时判定。
- 多 Session 共享 Adapter host，但每个 Session 自己的 binding；
  Core 一个 Runtime 只有一个活动 Session，多 Session 通过多个
  Runtime + Adapter lease 实现。
- 生产环境不得使用缺省 `"default"` generation；无法确定时 fail
  closed（代码强制 Deferred）。

详见 `l3-environment-observation-event-contract.md`。

---

## 6. 组合与信任

```text
Application Composition
  ├── L5 stores/providers (owned/borrowed)
  ├── L6 Registry/Discovery/Validator/Resolver
  ├── L4 runtime + material store
  ├── P6 Journal + ExecutionRuntime/Port
  ├── Adapter host + SDK connections
  ├── Package Loader (planned; validate/plan; no execute/grant)
  └── createMindRuntimeInst
        ├── one active Session composition
        ├── per-Session P5 binding
        └── Adapter lease (per Runtime)
```

规则：

- 唯一 Runtime/Registry/L4/P6/Event Bus/ResourceService。
- Loader 只校验和生成安装计划；不执行、不授予 grant、不动态
  import/eval、不创建第二 Registry。
- 安装是 saga：预校验 → 可见性隔离 → Knowledge → L6 注册/验证/
  发布 → runtime allowlist → composition 激活 → 可见性提交 →
  记录。没有跨 store 全局事务；失败停止激活，保留事实。
- 可见性隔离通过 composition 的委派 capability provider 替换
  discovery 引用；不修改不可变 `readableNamespaces`。
- 安装窗口由 composition 部署级准入闸门保证；不依赖内部
  `ExtensionLifecycleGuard`。
- grant 来自可信组合/操作者；安装/Skill 声明/发布都不是 grant。
- 旧 `getExecutionPort` 保留为 Legacy/compatibility；新包不实现；
  移除需调用点迁移 + ADR。
- Adapter Host 向一个 Runtime Lease 暴露两个 facade：
  `GameAdapterPort`（Core 扩展）与 `SkillAdapterPort`（L4 执行）；
  两者共享同一环境/实现目录，不创建双连接/双 ledger/双 source。
- 共享 Host 的全局 reconnect 由 Host 产生新 epoch、Lease 通知
  composition、composition 协调所有 Session binding；当前同世界用
  suspend/restore，新世界必须 dispose 旧 Runtime/lease + 新建
  Runtime/lease + 新 worldSessionId（同 Runtime 不能换 lease）；
  轻量 per-binding API 为 Gap/Deferred；不改 PC-5 binding 算法。
- 不新增共享合同包；依赖图无循环，且没有两个独立 Adapter 证明需要。

详见 `l3-composition-and-trust-boundary.md`。

---

## 7. 数据流

```text
Game Integration Package
   │ validate/integrity/dependency
   ├── Knowledge assets ──► L5.2 ingestion ──► L5 Knowledge Store
   ├── Contract assets  ──► composition ContractResolver
   ├── Base Skill decls ──► L6 registerBase/validate/publish
   ├── Implementation bindings ──► L6 BaseRegistration
   └── Observation/Event contracts ──► composition adapters

L6 Resolver ──► FixedExecutionDescription ──► L4 ──► Adapter lease
Adapter host ──► SDK connection ──► Game runtime
Adapter observation ──► L5.3 acceptance ──► World Model
Adapter event source ──► Core P5 per-Session binding ──► EventManager
L4/P6 report ──► reported evidence（不升级为 direct observation）
```

---

## 8. 完整身份映射

| 身份 | 所有者 | 生成者 | 稳定范围 | 失效/变化 |
|---|---|---|---|---|
| packageId/version | Package | release | package | 新 release |
| skillNamespace | Package + L6 | package 声明 | package | 不兼容变更 |
| adapterId | Package + Core | package/adapter | adapter 家族 | 新 adapter |
| runtimeVersion | Adapter + Core | adapter release | release | 新代码 |
| gameId/gameVersion | Package 声明 + adapter 观察；composition 注入 | adapter 观察 | game/环境 | 升级/切换 |
| environmentRevision | Adapter | 连接观察 | 环境 | 配置/版本/世界变化 |
| worldKey | Core | composition | world | 世界切换 |
| worldId | L5 | composition | world | 世界切换 |
| generation | Adapter 检测；composition 注入 | composition | generation | reset |
| portId/scopeId | L4 | composition | execution binding | endpoint/actor 变化 |
| environmentBindingId | composition | 派生 | environment | world/packageId/adapterId/gameId 变化 |
| sourceId | Package/Adapter | adapter | source | source 替换 |
| sourceEpoch | Adapter | adapter | connection/世界 | 重连/切换/reset |
| sourceEventId/sequence | Adapter | adapter | epoch | epoch reset |
| SkillRef | L6 | L6 | exact content | 新定义 |
| registrationId | L6 | L6 | registration | 新注册 |
| providerRegistrationRevision | L3 loader/L6 | loader | registration | 新注册 |
| bindingKey/implementationId/Version | Package/Adapter 声明；L6 存储；L4 精确匹配 | package | implementation | 新 Skill 版本/注册 |
| executionId | Core P6 | P6 | execution | 新执行 |
| operationId | L4 | L4 | operation | 新 operation |
| L5 providerId | composition | composition | provider | 替换 provider |
| L6 providerId | composition | composition | provider | 新安装主体 |

---

## 9. 资源所有权与生命周期

| 资源 | owner | 关闭规则 |
|---|---|---|
| Environment identity | Adapter host + composition | 世界/版本变化时更新 |
| SDK connection | Adapter host / composition | host 在最后一个 lease 释放时关闭 |
| Adapter lease | composition | 每 Runtime 一个；shutdown 只释放 lease |
| Base implementation catalog | Adapter host | host 生命周期 |
| Operation ledger | Adapter host | 持久化 Deferred |
| Observation cache | Adapter host | 按 world/generation 隔离 |
| Event source | Adapter host/composition | borrowed；Session binding 不关闭 |
| Session event binding | Core P5/Runtime | Session 关闭时 dispose |
| L5 stores | L5 backend/composition | Runtime 借用，不关闭 |
| L6 Registry store | L6 backend/composition | Runtime 不拥有 |
| L4 material store | L4 composition | 按执行持久化策略 |
| P6 Journal/Notice | Core P6 | P6 owner 管理 |
| MindRuntimeInst | composition | composition 关闭 |

---

## 10. 版本与兼容矩阵

| 变化 | 必须动作 | 旧执行材料 |
|---|---|---|
| Skill definition 语义变化 | 新 Skill version/contentHash | 旧描述仍指向旧 SkillRef |
| Implementation 代码变化 | 新 Skill version + 新绑定注册 | 旧描述匹配旧注册；旧实现存在则可执行 |
| Package patch/minor | 重新导入/注册新增项 | 声明/实现不变则仍可执行 |
| Package major | 显式迁移；不自动删除 | 旧注册/文档保留 |
| Adapter runtime 变化 | 受影响实现新版本/注册 | 同上 |
| Game version/environmentRevision 变化 | 重新 resolve | `stale_environment` |
| 需要原地 rebind | Gap；需 L6 新合同 + 批准 | — |
| Observation/Event schema 变化 | 新 schema + 新映射/normalizer | 旧队列不得静默解析 |

---

## 11. 决策登记

> 分类口径：**Gap** = 当前代码/合同缺失；**Deferred** = 未来实现或
> 验证项；**Open Decision** = 后续必须由负责人选择的队列；三者不是
> 互斥集合，同一主题可能同时出现，但含义不同。**Frozen** 表示本阶段
> 已决定，不等于已实现或已由代码强制。

### 11.1 Frozen（本阶段已决定）

- L3 定位与 L4/L5/L6/Core 边界；
- Atomic Action / Base Skill / Derived Skill 模型；
- Package manifest v1、版本维度、资产目录、声明 vs 计算边界；
- Knowledge → L5.2、Base Skill → L6 `registerBase`；
- `BaseImplementationIdentity` 五字段与不可变注册；
- `providerRegistrationRevision` per-registration；
- 环境/世界/事件身份分离与 `environmentBindingId` 公式；
- 缺省 generation 生产政策；
- Observation/Event 边界与可信映射；
- Adapter host + per-Runtime lease；Lease 暴露 GameAdapterPort 与
  SkillAdapterPort 双视图，共享同一 host 环境/实现目录；
- 共享 Host 全局 epoch：Host 产生、Lease 通知、Composition 协调
  所有 Session binding；
- Knowledge API/Backend 分离；Document Store 权威、Search Index 派生；
  source/provider/backend/package 身份分离；Game Package 不指定数据库；
- 组合/安装/信任/grant 分离；
- `getExecutionPort` Legacy/compatibility；
- 不新增共享合同包（当前证据；未来重新评估需独立 ADR）。

### 11.2 Reuse（复用现有合同）

- L4 `SkillAdapterPort`/`BaseSkillImplementation`/FixedExecutionDescription；
- L6 Registry/Resolver/`registerBase`；
- L5 Knowledge/World provider 与 acceptance；
- Core P5 binding、P6 Journal/ExecutionPort、P7 ResourceProvider；
- Core `GameAdapterPort` 组合合同。

### 11.3 Deferred

- Package Loader、schema 校验器、安装 saga 实现；
- Derived Skill 资产导入（只能走 L6 candidate/validation/publish）；
- 外部包签名/沙箱/审批；
- L6 rebind/update 合同的实现（合同本身为 Gap）；
- operation ledger 跨进程持久化；
- 真实世界身份/generation/sourceEpoch 证据；
- 共享合同包提取（当前 Frozen: 不新增；未来需重新评估）；
- `getExecutionPort` 移除；
- Core 可注入 LifecycleGuard/provider 替换 API（如未来需要）；
- `trustedSourceIds` 生产强制的代码实现；
- `environmentBindingId` 派生函数实现；
- Adapter lease/ref-count 实现；
- L6 `canonicalizeJson` 公共出口；
- Knowledge PostgreSQL Document Store、Vector Index、Embedding、
  Semantic/Hybrid/Rerank、CompositeKnowledgeProvider、L5→P7 adapter；
- L5 远程索引的 pending/stale/failed 状态与 search-side 诊断；
- 独立 `backendId`（若一个 Backend 需要多个 Provider）；
- L4-CG-06/07、L5.4–L5.6、L6.6-B 的领域实现（本阶段不推进）。

### 11.4 Rejected

- 第二 Registry/Knowledge DB/Runtime/Event Bus/ResourceService；
- Manifest 授予权限/自证可信；
- 安装即执行；
- 动态 import/eval 包代码；
- 隐式 `worldKey = worldId`、`environmentBindingId = portId`、
  `sourceEpoch = generation`；
- 生产缺省 generation；
- 跨 epoch replay；
- 两套 execution port/source；
- 用 digest 冒充签名；
- 预设新增共享合同包。

### 11.5 Gap

- 无 Game Package Loader；
- 无生产 composition root；
- 无真实 `SkillAdapterPort` 实现；
- `world` 未加入 L5 `PROVIDER_DOMAINS`（组合层需显式 expected-domain parser）；
- L6 无 rebind/update；
- L4 不读取 L6 注册状态；
- L5 Knowledge 无 namespace 可见性；
- 无 L5 KnowledgeProvider → P7 ResourceProvider adapter（P3 仅单 Provider，测试使用）；
- 当前 SQLite search 对 stale/不可用索引静默省略，无 search-side 诊断；
- 无独立 `backendId` 字段（`providerId` 即 backend 实例身份）。

### 11.6 Open Decisions（后续验证入口）

1. Package Loader/schema 校验器的实现与测试策略。
2. 外部可执行包签名/沙箱/安装审批。
3. L6 rebind/update 合同（若真实 Adapter 需要）。
4. 真实世界身份/generation/sourceEpoch 的可信来源与检测。
5. L5 source cursor 与 P5 sequence 的映射（若 Adapter 同时提供）。
6. Adapter operation ledger 跨进程持久化。
7. 共享合同包提取（需两个独立 Adapter + 依赖图证据）。
8. `getExecutionPort` 移除与调用点迁移。
9. Core 可注入 LifecycleGuard / provider 替换 API（若组合层需要更正式 seam）。
10. L6 `canonicalizeJson` 公共出口（当前仅 wildcard 内部 seam）。
11. `trustedSourceIds` 生产强制的代码实现。
12. `environmentBindingId` 派生函数实现。
13. Adapter 多 connection 池化与 lease/ref-count 实现。
14. 独立 `backendId` 与一 Backend 多 Provider（若真实需要）。
15. Semantic/Hybrid 的 capability metadata 具体形状。
16. 跨 Provider ranking/fusion policy。
17. 正式 index status error code/字段（当前 SQLite 为 Gap）。
18. license/attribution 的持久化位置（当前 L5 无专门字段）。
19. L4-CG-06/07、L5.4–L5.6、L6.6-B 的领域实现与验收。

---

## 12. Definition of Done 对照

> 下表的“完成”表示**冻结设计/规范已完成**，不等于运行时实现或
> 代码强制；实现/强制仍为 Deferred/Gap 的项见 §11.3、§11.5。

| 验收项 | 状态 | 证据 |
|---|---|---|
| L3 职责与 L4/L5/L6/Core 边界明确 | 完成 | §1；L3-A/B/C/D/E |
| Atomic Action/Base/Derived 冻结 | 完成 | §2；L3-C |
| Agent 入口是 Skill | 完成 | §2；L3-C |
| L4 不依赖游戏动作词汇 | 完成 | L3-F |
| 无第二 Registry/Knowledge/Execution/Event | 完成 | §1、§6；L3-E §11 |
| Manifest 版本分离 | 完成 | L3-B §2、§3 |
| 资产目录/引用 | 完成 | L3-B §4 |
| 纯数据/可执行信任 | 完成 | L3-B §6；L3-E §8 |
| dependency/integrity/provenance/upgrade | 完成（规范） | L3-B §3.3–3.5、§7 |
| Manifest 不授予执行权限 | 完成 | L3-B §0.3、§6.3、§8 |
| Base Skill → registerBase | 完成 | L3-B §5.3；L3-C §2 |
| RegistryContext 可信来源 | 完成 | L3-C §2.2 |
| SkillRef/contentHash/version 由 L6 管理 | 完成 | L3-C §2、§7 |
| 五字段映射 | 完成 | L3-C §3 |
| 一致性与真实性分开 | 完成 | L3-C §3.3 |
| L4 通过 SkillAdapterPort | 完成 | L3-C §3.2、§4 |
| bounded/cancel/unknown/reconciliation | 完成 | L3-C §5、§6 |
| Atomic Action 内部 | 完成 | L3-C §1.2 |
| Knowledge → L5.2 | 完成 | L3-B §5.2 |
| 静态/动态分离 | 完成 | L3-D §5 |
| Observation → L5.3 | 完成 | L3-D §5.2 |
| Execution report 保持 reported | 完成 | L3-D §5.4 |
| unknown/stale/unobserved 不混淆 | 完成 | L3-D §5.3 |
| 无第二游戏真值 DB | 完成 | L3-D §5；L3-E §11 |
| package/adapter/game/environment/world/generation 分离 | 完成 | L3-D §1 |
| 身份映射明确 | 完成 | L3-D §1–§3；§8 |
| sourceEpoch ≠ generation | 完成 | L3-D §1.2、§4.2 |
| reconnect/epoch handover | 完成 | L3-D §4.4 |
| P5 per-Session 复用 | 完成 | L3-D §6.2 |
| shared source/ownership | 完成 | L3-D §7；L3-E §4 |
| L5 cursor vs P5 sequence | Open Decision | L3-D §8；§11.6 |
| Core 组合责任 | 完成 | L3-E §1、§5 |
| GameAdapterPort vs SkillAdapterPort | 完成 | L3-E §5、§9 |
| getExecutionPort 决定 | 完成 | L3-E §9 |
| 共享合同包证据 | 完成 | L3-E §10 |
| initialize/rollback/shutdown/borrowed | 完成 | L3-E §7 |
| 安装/授权分离 | 完成 | L3-E §3.4、§6 |
| 可执行代码信任 | 完成 | L3-E §8 |
| 三种游戏演练 | 完成 | L3-F |
| 无 Minecraft-specific 通用类型 | 完成 | L3-F §6 |
| Frozen/Reuse/Deferred/Open Decision/Rejected | 完成 | §11 |
| code-review PASS | L3-A～G 全部完成（Standards + Spec；G 三轴） | 任务台账各批次 |
| 架构设计 Review PASS | L3-B～G 完成；L3-A 不适用（双轴） | 任务台账各批次 |
| Open Decisions/后续验证完整 | 完成 | §11.3、§11.5、§11.6 |
| 未提前推进 L4-CG/L5.4–5.6/L6.6-B | 完成 | 本文件与台账 |
| 文档与代码事实一致 | 截至 HEAD `b7c8efe`；三轴复审 PASS | 各批次引用核对 |

### 12.1 Final Supplement DoD（S1–S6）

| 验收项 | 状态 | 证据 |
|---|---|---|
| S1 Host/Lease 双接口，两 facade 共享环境/实现目录 | 完成（三轴 PASS） | L3-E §4.1/§4.2 |
| S1 不重复连接/ledger/source；Lease dispose ≠ Host shutdown | 完成 | L3-E §4.1、§7 |
| S1 P6 ExecutionPort 只由 Core 创建；旧 getExecutionPort legacy | 完成 | L3-E §5.4、§9 |
| S2 Host→Lease→Composition→Session epoch 协调 | 完成（合同）/ Deferred（实现） | L3-D §4.5 |
| S2 同世界 suspend/restore；新世界 新 Runtime/lease + 新 worldSessionId | 完成（文档事实） | L3-D §4.5 |
| S2 旧 epoch 拒绝、部分 binding 失败隔离、epoch≠generation | 完成 | L3-D §4.5 |
| S3 Knowledge API/Backend 分离，Document Store 权威/Index 派生 | 完成 | L5 Knowledge 文档 §2 |
| S3 SQLite Profile A；PostgreSQL/Vector/Hybrid B–D Deferred | 完成（规范） | L5 Knowledge 文档 §3 |
| S3 一致性/index 状态/故障；当前 SQLite 限制如实记录 | 完成（规范）/ Gap（当前 SQLite search-side 诊断） | L5 Knowledge 文档 §4/§6.5 |
| S4 source/provider/backend/package 身份分离 | 完成 | L5 Knowledge 文档 §5.2 |
| S4 多来源 provenance 保留；P7 多 Provider 事实/Gap | 完成 | L5 Knowledge 文档 §5.3–§5.6 |
| S4 Package 不指定数据库/Provider/Backend | 完成 | L3-B §4.1/§5.2 |
| S5 FTS/Semantic/Hybrid 可选；无通用 retrievalMode | 完成（规范） | L5 Knowledge 文档 §6.1 |
| S5 Embedding 元数据/score 不可比/渐进披露/故障语义 | 完成（规范） | L5 Knowledge 文档 §6.2–§6.5 |
| S6 ADR 0024 补充、最终冻结状态、台账 | 完成（三轴 PASS） | ADR 0024、本文件、台账 §10 |
| 所有事项标记 Frozen/Reuse/Deferred/Open Decision/Rejected | 完成 | §11 |
| L4/L5/L6 后续实施留给单独第三阶段文档 | 完成 | §13 |
| 工作区干净、提交可追溯 | 完成（文档已冻结；本次 docs commit 见 git log） | 本文件与台账 |
| 未实现 Adapter/向量数据库/Loader；L4/L5/L6 未提前推进 | 完成 | 全仓 docs-only diff |

> 补充的 Frozen 仍是架构冻结；PostgreSQL/Vector/Embedding/
> Composite/L5→P7 adapter/epoch coordinator 等实现均为 Deferred。

---

## 13. 下一阶段入口

L3-G 完成后**停止**：

1. 由用户审阅最终冻结文档与 ADR，并由用户决定是否接受；
2. **不自动开始 L4/L5/L6 的剩余开发**，不修改其代码/合同/门禁；
3. 下一阶段必须由**用户单独批准**，并另立第三份阶段实施文档；
4. 本文件不预设第三阶段的第一批实现；Package Loader、真实 Adapter
   等候选工作必须以第三份文档和 L4-CG/L6.6-B 门禁为准；
5. 真实 Adapter 必须验证世界身份、generation、sourceEpoch、
   observation 可信来源、operation ledger 与 E4 证据。

---

## 14. 参考

- `docs/architecture/l3-existing-contract-inventory.md`
- `docs/architecture/l3-game-integration-package-spec.md`
- `docs/architecture/l3-skill-implementation-binding.md`
- `docs/architecture/l3-environment-observation-event-contract.md`
- `docs/architecture/l3-composition-and-trust-boundary.md`
- `docs/architecture/l3-cross-game-generality-review.md`
- `docs/architecture/l5-knowledge-backend-and-provider-composition.md`
- `docs/architecture/schemas/ludens-game-manifest.schema.json`
- `docs/adr/0024-l3-game-integration-and-environment-identity.md`
- `docs/tasks/l3-architecture-freeze.md`

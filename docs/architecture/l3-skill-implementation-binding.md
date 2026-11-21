# L3-C — Skill / Implementation Binding Contract

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-C 交付物；`code-review`（Standards + Spec）与 `codebase-design` 复审 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `41debeb`（只读核对） |
| 证据等级 | E0（合同设计）；无真实 Adapter、无 E2+ 执行证据 |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |

> **一句话**：Agent 调用 Skill；L6 冻结身份；L4 解释固定描述并调用
> Base Skill 实现；L3 Adapter 在有界 operation 内使用游戏专属 Atomic
> Action。Atomic Action 不进入 L6/L7/L4 公共类型。

---

## 0. 范围

### 0.1 本文件冻结

- Atomic Action / Base Skill / Derived Skill 的调用层级与边界；
- package Base Skill 声明到 L6 `registerBase` 的路径；
- 可信 `RegistryContext` 与 `providerId` 来源；
- `providerRegistrationRevision` 的规范化公式；
- `BaseImplementationIdentity` 五字段的构建、精确匹配与升级规则；
- Adapter implementation catalog 与运行时兼容；
- bounded operation、取消、unknown、reconciliation、effect 结算；
- 执行报告与证据的分层；
- 版本变化对实现身份的影响。

### 0.2 本文件不冻结

- Package Loader 实现（L3-B / Deferred）；
- L4 执行器内部实现（已存在）；
- L6 Registry 内部存储（已存在）；
- Derived IR 解释（L4 已存在；L6 已定义）；
- 真实 Minecraft Base Skill 编码；
- 环境/世界/事件身份（L3-D）；
- 安装编排/回滚（L3-E）。

---

## 1. 三层调用模型（Frozen）

```text
Agent
  │ exact SkillRef
  ▼
L6 Resolver ──► FixedExecutionDescription
  │                 (root, closure, environments, implementation identity,
  │                  authorization, budget, fingerprint)
  ▼
Core P6 ──► executionId
  │
  ▼
L4 Interpreter
  │ one bounded base operation / derived IR step
  ▼
BaseSkillImplementation (L3 Adapter)
  │ internal control loop
  ▼
Atomic Action Runtime (game-specific, Adapter-internal)
  │ input/key/click, SDK calls, local observation, stop/release
  ▼
Game Runtime
```

规则：

1. Agent 的正常动作入口是 Skill，不是 Atomic Action。
2. L6 只管理 Skill 身份、版本、依赖、发布与解析结果；不执行游戏动作。
3. L4 是唯一通用执行器；不解析 `latest`、不选择目标/方法。
4. L3 只提供 Base Skill 声明与可信实现；不创建第二 Registry/Interpreter。
5. Atomic Action 是 Adapter 内部机制，不注册为 Skill、不作为 L7 工具、
   不进入 L4 IR。

### 1.1 术语

| 术语 | 定义 | 是否公开合同 |
|---|---|---|
| Atomic Action | 游戏运行时最低层控制原语（按键、点击、选单位、提交回合等） | 否；Adapter 内部 |
| Base Skill | L6 可注册、L4 可执行的有界能力；内部可组合 Atomic Action | 是：L6 `BaseSkillDefinitionInput` + L4 `BaseSkillImplementation` |
| Derived Skill | L6 定义/验证/解析、L4 解释的组合能力 | 是：L6 定义 + L4 IR |
| Implementation | 某个 Base Skill 的可执行提供方 | 是：`BaseImplementationIdentity` + `BaseSkillImplementation` |
| Binding | 声明“哪个实现满足哪个 Base Skill” | 是：L6 `ImplementationBinding` + L4 identity |

### 1.2 Atomic Action 内部化（Frozen）

- Atomic Action 由游戏/Adapter 定义，不需要跨游戏统一名称。
- 不新增公共 `AtomicActionRuntime` TypeScript interface，直到至少两个
  不同游戏的**真实** Adapter 证明存在稳定共同合同。
- Atomic Action 不自动注册到 L6；不进入 `ToolPackage` / L7 工具目录。
- Atomic Action 的具体 Tick、按键节奏、SDK 调用、输入队列、局部观察
  和停止逻辑由 Adapter 管理。
- Base Skill `invoke` 一次只执行一个已委托的有界 operation；内部可以
  有循环/反馈控制，但对 L4 只呈现一个 operation 结果。

---

## 2. 从包声明到 L6 注册

### 2.1 输入

Package Base Skill 声明（L3-B §4.4）必须映射为 L6
`BaseSkillDefinitionInput`
（`packages/capabilities/src/registry/types.ts:66`）加
`ImplementationBinding`（`:104`）。

```text
package declaration
  │ validate schema/identity/contract/implementation consistency
  ▼
SkillDefinitionInput (kind: "base")
  + RegisterBaseInput.contract (= definition.execution.contract)
  + RegisterBaseInput.implementation
  ▼
trusted RegistryContext
  ▼
L6 registerBase
```

### 2.2 可信 RegistryContext

`RegistryContext`（`registry/types.ts:337`）由**组合层**构造：

| 字段 | 来源 | 禁止来源 |
|---|---|---|
| `actorId` | 安装主体/操作者身份 | 模型参数、manifest 文本 |
| `source` | 安装来源标签 | 未验证的自报字段 |
| `permissions` | 组合层安装策略 | manifest `permissions`（不存在） |
| `providerId` | 组合层 `packageId → providerId` 显式配置 | packageId/adapterId/namespace 自动派生 |
| `readableNamespaces` | 组合层授权范围 | 模型或包自报 |

规则：

- `registerBase` 要求 `registry.base.register` 且 `context.providerId`
  非空（`registry.ts:1519`–`:1527`）：缺权限 → `permission_denied`；
  缺 `providerId` → `base_registration_forbidden`。
- `providerId` 是 L6 注册提供方身份，不等于 L5 `providerId`、packageId、
  adapterId 或 `skillNamespace`。
- 一个 package release 在 v1 只映射一个 `providerId`；两个 package
  不得共用一个 providerId 同时注册。需要共享 providerId 时必须显式
  批准并定义归属；v1 不支持（Deferred）。
- `expectedRevision` 是 namespace/skill 的聚合 revision。新 Skill 的
  初始值为 0；已存在 logical skill 必须先用 `listAuthorized` 找到
  现有精确 ref，再用 `getExact` 读取 `aggregateRevision`
  （`RegistrySkillSummary` 不含该字段）。若无法在不猜测 ref 的情况下
  取得，安装必须 fail closed，不得猜 0 或盲重试。
- 安装上下文只授予实际需要的 Registry 权限：读取用
  `registry.read`，注册用 `registry.base.register`，记录验证用
  `registry.evidence.validation`，发布时才用 `registry.publish`。
  不得为了“方便”授予 `registry.lifecycle` 等未使用权限。
- `permissions` 只决定 Registry 操作；不授予游戏执行权限。执行授权
  仍由 `SkillGrantAuthority`（`packages/execution/src/contracts.ts:222`）
  在 L4 admission/每次 base action 前检查。

### 2.3 `providerRegistrationRevision`（Frozen）

#### 2.3.1 含义与粒度

`providerRegistrationRevision` 是**单条 Base 注册声明**的修订，
不是“provider 当前全部注册集合”的修订。它进入 L4
`BaseImplementationIdentity`，所以必须：

- 不包含 `packageVersion`；
- 该注册的精确 SkillRef 与 implementation binding 不变时保持不变；
- 该注册的任何声明/绑定变化必须产生新的注册（§3.5），从而产生新值；
- 由可信 loader 计算，不由 package 声明。

**为什么是 per-registration**：

- L6 `BaseRegistration` 以 `registrationId` 为键、不可变，并保存
  `providerRegistrationRevision`（`registry.ts:1532`、
  `registry/types.ts:115`）；L6 没有 provider 级可变 revision 记录。
- 安装是逐条注册，已存在的精确 ref 会跳过 `registerBase`
  （L3-B §5.3）。provider-wide 集合哈希会在部分安装后产生“新注册
  S2、旧注册 S1”的混合状态，无法原子更新。
- 因此 per-registration 是当前 L6 合同下唯一自洽的粒度。不同注册
  持有不同 revision 是正常状态，不是不一致。

L6.6-A §5.5 的“Base 声明表的规范化内容哈希”在 L3 冻结中细化为
per-registration 声明哈希；provider-wide 公式列为 Rejected，除非
未来 L6 增加 provider revision record 并单独批准。

#### 2.3.2 规范化公式

```text
revision = "sha256:" + sha256(canonicalJson({
  format: "ludens.base-registration-declaration",
  schemaVersion: 1,
  canonicalizationVersion: 1,
  providerId: <trusted providerId>,
  ref: {
    namespace: definition.namespace,
    skillId: definition.skillId,
    version: definition.version,
    contentHash: <L6 computeContentHash(definition)>
  },
  implementation: {
    bindingKey: implementation.bindingKey,
    implementationId: implementation.implementationId,
    implementationVersion: implementation.implementationVersion
  }
}))
```

- `canonicalJson` 必须复用 L6 canonicalization 规则：键按 Unicode
  code point 排序、数组保序、只接受有限 JSON 值。不得定义第二套
  规范化。
- `contentHash` 必须用 L6 `computeContentHash`
  （`packages/capabilities/src/registry/content-hash.ts:171`）计算；
  loader 为生成 revision 可以预先调用它，但这不是分配 Skill 身份：
  最终 `SkillRef` 仍由 L6 在 `registerBase` 时计算/存储。
  `RegisterBaseInput.declaredContentHash` 可携带该预计算值；L6
  `assertDeclaredHash` 会在不一致时抛 `content_hash_mismatch`
  （`registry.ts:381`–`:400`），安装 fail closed。
- 若 loader 无法通过公开 L6 export 访问该 canonicalization helper，
  L6 必须先暴露最小 helper；不得在 L3 复制算法。当前
  `canonicalizeJson` 位于 wildcard 内部 seam
  `@ludens/capabilities/registry/content-hash`，实现前需要正式的
  公共出口决定（Deferred）。
- 公式覆盖该注册的精确 SkillRef 与 implementation binding；不覆盖
  package 元数据、provenance、Knowledge 资产。
- 该值不是第二身份权威：`registrationId` 已包含精确 SkillRef，
  `implementationVersion` 已单独表达实现版本；本值只把 providerId 与
  binding 绑定成内容寻址的注册声明。L4 现有五字段要求它，不能省略。

#### 2.3.3 写入位置

- `RegisterBaseInput.providerRegistrationRevision`（`types.ts:367`–`:375`）
  写入 `BaseRegistration.providerRegistrationRevision`。
- L4 admission 从固定描述节点构造 identity（`admission.ts:186`–`:194`）；
  该值来自 Resolver 读取的 `BaseRegistration`。
- Package 不得提供 `providerRegistrationRevision`。

---

## 3. `BaseImplementationIdentity`（Frozen）

### 3.1 五字段

`BaseImplementationIdentity`（`contracts.ts:46`）：

| 字段 | 构建者 | 语义 | 允许的环境维度 |
|---|---|---|---|
| `registrationId` | L6 | `base:<skillRefKey>`（`registry.ts:1532`） | 无 |
| `providerRegistrationRevision` | L3 loader | 单条注册声明修订（§2.3） | 无 |
| `bindingKey` | Package 声明 | 实现槽位，不是 Adapter 实例键 | 无 |
| `implementationId` | Package/Adapter 声明 | 实现家族稳定身份 | 无 |
| `implementationVersion` | Package/Adapter 声明 | 实现精确版本 | 无 |

**禁止**把以下值放入 identity：`portId`、`scopeId`、`worldKey`、
`worldId`、`generation`、`sessionId`、`adapterInstanceId`、连接地址、
玩家名。实现身份与环境实例身份是不同维度。

### 3.2 L4 精确匹配

- admission 从固定描述构造 identity，并调用
  `adapter.getBaseImplementation(identity)`（`admission.ts:186`–`:217`）。
- Adapter 返回 `null` → `binding_unavailable`。
- 返回的 `implementation.identity` 必须与请求的五字段完全相等
  （`adapter.ts:67` `sameImplementationIdentity`）；否则
  `binding_mismatch`。
- 不做“兼容版本”“latest”“最接近版本”回退。

### 3.3 三种不同的事实

| 事实 | 谁证明 | 失败含义 |
|---|---|---|
| **Identity consistency** | L4 精确比较五字段 | Adapter 实现与固定描述不一致；拒绝执行 |
| **Implementation authenticity** | L3 composition / package trust allowlist | 代码是否真的来自可信 package/release。L4 无法证明；L3 必须在激活前核对 |
| **Runtime compatibility** | L4 `getEnvironment` + `sameEnvironment`（`adapter.ts:81`） | adapterId/gameId/gameVersion/environmentRevision 不匹配；`stale_environment` |

- Identity 匹配**不等于**代码可信。注册方可以声明任意 `implementationId`；
  L4 只验一致性。
- Authenticity 由 L3-E 组合信任解决：builtin adapter 的构建/部署信任 +
  allowlist；本阶段无签名/沙箱。
- Runtime compatibility 由 L4 在 admission（每次 start/resume 的
  准入）检查；每次 base call 会重检 grant，但不会在 L4 内部重新查询
  environment。Adapter 必须返回真实观察值，不得回显 material 或
  模型参数。

### 3.4 多 Adapter 实例与多实现

- 同一注册（同一五字段 identity）的多个 Adapter 实例（不同服务器/
  玩家连接）必须返回**相同**五字段 identity；环境差异由
  `SkillAdapterPort.binding` 与 `AdapterEnvironmentSnapshot` 表达，
  完整环境映射见 L3-D。`contract` 是 `ContractRef`，不是环境载体。
- 若两个 Adapter 声明相同 identity 但代码不同，这是 authenticity
  失败，不是 identity 设计问题；组合层必须拒绝同时激活。
- 同一 Adapter 提供多个 Base Skill 时，每个 Skill 有独立
  `registrationId`、`providerRegistrationRevision`、`bindingKey`、
  `implementationId`、`implementationVersion`。
- **同一个精确 SkillRef 不能被两个 provider/Adapter 注册为不同实现**：
  L6 `registerBase` 对任何已存在的精确 ref 抛 `identity_conflict`
  （`registry.ts:1550`–`:1564`），不区分 provider。第二个 Adapter
  只能提供已注册 identity 的精确实现；若它声明的
  `implementationId/Version` 不同，L4 会返回 `binding_unavailable`
  （`admission.ts:205`–`:209`）。
- 若需要同一能力来自不同实现，必须使用不同的 Skill 定义/版本
  （从而不同 `SkillRef`）与不同注册，不能对同一 ref 双重绑定。
  Package 更新/版本冲突规则见 L3-B §5.3。

### 3.5 升级与兼容窗口

当前 L6 的 `BaseRegistration` 保存 implementation binding，ref 与
binding 不可变，且没有 rebind/update API。`status` 仍可被
`revokeRegistration` 改写；`disable` 在精确 ref 没有 release 时会
回退到 BaseRegistration 并将其置为 `disabled`
（`registry.ts:1136`–`:1192`）。因此 **v1 不允许原地替换同一注册的
实现**。任何 binding 变化必须产生新的 Skill 定义版本与新注册。

| 变化 | 对 identity/注册的影响 | 旧 FixedExecutionDescription |
|---|---|---|
| 实现代码行为变化 | 必须新增 Skill `version`（→ 新 SkillRef/contentHash）并以新 binding 注册；旧注册保持不变 | 仍指向旧 SkillRef；只要 Adapter 仍提供旧五字段且 grant/environment 有效，就可执行（L6 注册状态只影响新解析） |
| 仅内部重构、部署产物未变 | 可保持 version/binding；必须能证明部署产物相同 | 仍可匹配 |
| 声明内容变化（输入/输出/合同/依赖） | 必须新增 Skill `version`；同 `(namespace, skillId, version)` 不同内容会被 L6 拒绝（`identity_conflict`，`registry.ts:850`–`:870`） | 旧描述仍指向旧 SkillRef |
| 同一 version 只改 contentHash | **不可注册**；必须 bump `version` | 不适用 |
| Adapter runtime release 变化 | 受影响的 Base Skill 必须新增版本/注册；未受影响的注册不变 | 旧描述只匹配旧注册/旧实现 |
| Package 版本变化但声明/binding 不变 | 注册不变，revision 不变 | 仍可匹配 |
| Game version / environmentRevision 变化 | identity 不变 | L4 `stale_environment` |
| 需要原地 rebind 同一 SkillRef | **Gap**：需新增 L6 rebind/update 合同并单独批准；本阶段不实现 | — |

- 兼容窗口 = Adapter 仍提供旧五字段实现；若还要允许**新的解析**，
  旧注册必须仍 active。新注册与新实现可并存。L4 按固定描述选择，
  不做版本排序。
- **L6 撤销/停用不会自动使已构建的 FixedExecutionDescription 失效**：
  L4 admission 不读取 L6；它只检查 material、Adapter 精确实现、
  环境和 grant。旧 material 仍可执行，除非：
  - Adapter 不再返回精确五字段实现 → `binding_unavailable`
    （`admission.ts:205`–`:209`）；
  - grant 被撤销 → `permission_denied`；
  - environment/gameVersion 变化 → `stale_environment`。
- 新的解析会受 L6 注册/验证状态影响：inactive registration 在
  closure validation 中产生 `binding_unknown`
  （`validation/validator.ts:404`–`:409`；这是 L6 错误，不是 L4
  错误码）。`disable` 通常转换 Release；当精确 ref 没有 release 时，
  它会回退到 BaseRegistration 并把注册置为 `disabled`
  （`registry.ts:1136`–`:1192`）。因此 `revokeRegistration` 与
  `disable` 都可能改变注册状态；两者都不自动使已构建 material 失效。
- 若要求 revoke 立即阻止已有 material 执行，必须由组合层在 Adapter
  实现目录或 material 准入层实施失效策略；这是 L3-E 的组合责任，
  不是 L4 自动语义。不得把它写成 L4 已实现行为。
- 不允许把旧版本别名到新代码；不允许 `latest`/范围回退。
- 谁证明兼容：
  - **identity consistency**：L4 admission 精确匹配五字段；
  - **implementation authenticity**：L3 composition 的 package/trust
    allowlist；
  - **runtime compatibility**：L4 admission 用 `getEnvironment` +
    `sameEnvironment` 核对环境；
  - **版本升级的业务兼容**：L6 Skill 版本/发布流程与 Adapter 运维
    记录，不由 L4 推断。

---

## 4. Adapter implementation catalog

Adapter 内部维护一个精确目录。查找键必须是完整的五字段 identity：

```text
(registrationId, providerRegistrationRevision,
 bindingKey, implementationId, implementationVersion)
  → BaseSkillImplementation
```

规则：

- `getBaseImplementation(identity)` 只做精确查找；五字段任一不匹配
  → `null`。
- 内部索引可以用 `registrationId`（全局唯一、包含精确 SkillRef）作为
  主键，但返回前必须核对全部五字段；不能用
  `(bindingKey, implementationId, implementationVersion)` 这种三字段键，
  否则不同 revision/注册的同一实现三元组会碰撞。
- `providerId` 不是 `BaseImplementationIdentity` 的独立字段：
  `registrationId` 已由 L6 从精确 SkillRef 派生且全局唯一。
  `revokeRegistration` 会检查 provider 所有权
  （`registry.ts:2318`–`:2326`）；release `disable` 只检查权限，
  不检查 providerId。不要把 providerId 再塞进 identity。
- 目录属于 Adapter 生命周期；可以同时提供多个注册对应的实现，以支持
  旧描述兼容窗口。
- 目录条目必须与 package 声明/trust allowlist 一致；不得静默提供
  未声明实现。
- `BaseSkillImplementation.invoke` 一次只做一个 operation；不做目标
  选择、方法替换或额外资源投入。
- 目录不进入 L6 Registry；L6 只保存声明与 binding 记录。

---

## 5. Bounded operation 语义

### 5.1 输入/输出

- 输入：`AdapterOperationRequest`（`contracts.ts:59`）：
  `operationId`、`implementation`、结构化 `inputs`、`reservedEffects`、
  可选 `signal`。不得包含 SDK 句柄、函数闭包、Session/Run 对象。
- 输出：`AdapterOperationResult`（`contracts.ts:86`）：
  `operationId`、status、summary、observedAt、evidence、
  consumedEffects、effectsKnown、output/error。
- Adapter 只返回单次底层操作的真实状态；不替整个 Derived Skill 判定
  终态，不把基础回执当成目标完成。

### 5.2 允许与禁止

允许：

- 组合多个 Atomic Action；
- 有界局部反馈控制（等待、重试输入、局部路径调整）；
- 在已委托目的地/允许操作/资源范围内做执行细节重规划；
- 返回 blocker、证据和真实状态。

禁止：

- 选择新目标、替换方法、扩大授权或资源投入；
- 沿路采集、战斗、建造、交易、聊天等未授权动作；
- 自行启动另一个 Skill / L7 Run / LLM 调用；
- 把失败包装成成功，或用文本自评代替证据；
- unknown 后自动重派产生副作用。

### 5.3 与 Agent 自主边界

- 导航可以执行 Agent 选择的目的地，但不得选择目的地或沿路做别的
  活动（L6.6-A §5.6.1 的 `move_to` 边界）。
- 失败时返回 `rejected` / `failed` / `unknown` + 证据；不自行切换
  策略。
- 局部控制不等于 L4 Derived IR；L4 不观察 Base 内部子步骤。

---

## 6. 取消、unknown 与对账

### 6.1 取消

- `AbortSignal` 是**取消请求**，不是停止证明。
- Adapter 只有确认底层控制已停止且 effect 边界可知时，才能返回
  `cancelled`。
- L4 的映射（`packages/execution/src/runtime.ts:346`–`:356`）：

  ```text
  status === "unknown"
    OR (status === "cancelled" && !effectsKnown)
    → "unknown"
  ```

  即“取消但 effect 边界不确定”保持 unknown，不报告确定的 cancelled。
- 取消后的适配器不得自动重试或继续产生副作用。

### 6.2 unknown

- `status: "unknown"` 不是终态成功。
- `effectsKnown: false` 不是**已知 effect 边界**的成功。L4 可能记录
  `status: "completed"`，但 `completeness: "unknown"` 且
  `stopReason: "effect_boundary_unknown"`（`runtime.ts:1198`、
  `:1367`–`:1395`）；不得把它当作“效果已确认”。
- 同一精确 SkillRef 的多 provider/多实现规则见 §3.4。
- L4 不自动重放 dispatch；只能：
  - 调用 `adapter.getOperationStatus(operationId)` 精确对账；
  - 查到 exact operationId 的 known result → 按其结果结算；
  - 查不到 / 不支持 / 返回不同 operationId → 保持 unknown
    （`runtime.ts:313`–`:338`）。
- Adapter 可选实现 `getOperationStatus`；未实现时 unknown 保持
  unknown，不得推断为失败或成功。
- `operationId` 是 L4 派生的稳定身份；重试复用同一 identity。

### 6.3 Effect 预留与结算

- `reserveEffect` 在副作用前调用；同一 `operationId` 可因 prepared
  checkpoint 重试再次预留，Adapter 必须按 operationId 幂等
  （`contracts.ts:180`–`:190`）。
- 未实现 `reserveEffect`：有声明 effect 时 L4 记录 `estimated`；
  没有声明时 `none`；不得把 estimated 包装成 strict。
- `settleEffect` 与 reserve 成对；结算失败不重写已发生的事实
  （`runtime.ts:293`–`:306`）。
- `consumedEffects` 只报告实际消耗，不得复制 expectedEffects。

### 6.4 报告分层

必须分开：

1. 请求被接受（P6 start accepted）；
2. 执行开始；
3. 执行结束（L4 程序终态）；
4. 世界变化被观察/验证（L4 report / Adapter evidence）；
5. 明确目标达成（Agent 判断）；
6. Agent 形成的方法/教训。

`ExecutionReport`（`contracts.ts:268`）保留：
`expectedEffects` 与 `observedEffects` 分开；`completeness` 为
`complete` / `partial` / `unknown`；`stopReason`；`untriedPaths`；
`validator` 身份；`effectEnforcement`。

`validate`（Port 方法 `contracts.ts:170`–`:172`；请求/结果类型
`:110`–`:121`）只做领域校验：expected/observed 结构化核验，返回
valid/summary/evidence；不是目标完成判定。

`validateInputs`（可选；`AdapterInputValidationRequest` /
`AdapterInputValidationResult`）是接纳前的只读输入检查。它只能读取
输入并返回 `valid` 与带字段路径的 `issues`；不得调用实现、分配
operation、预留 effect 或写状态。L6 解析通过后、P6 分配执行 ID 之前调用；
拒绝时同步返回 `invalid_input`，不生成执行、material 或 journal 记录。
派生技能的根不是 Base，此检查跳过；其子调用在解释阶段计算，并由 Adapter
在 `invoke` 前按自身规则复核。接纳后的 invoke 路径必须重新校验，不能依赖
预校验结果。

---

## 7. 版本矩阵

| 维度 | 变化触发 | 必须动作 | 旧执行材料 |
|---|---|---|---|
| Skill definition | 语义字段/合同/依赖变化 | 新 Skill `version` → 新 `SkillRef` + contentHash | 旧描述仍指向旧 SkillRef |
| Implementation | 代码/副作用/证据行为变化 | 新 Skill `version` + 新绑定的新注册；不能原地 rebind | 旧描述匹配旧注册；旧实现存在且 grant/environment 有效则可执行 |
| Base registration | 新注册产生 | 新 `registrationId` + 该注册的 `providerRegistrationRevision` | 旧描述仍匹配旧注册 |
| Adapter runtime | 接入代码 release | 受影响 Base Skill 新版本/新注册 | 同上 |
| Package | 资产集合 release | 声明/binding 不变则注册不变 | 仍可执行 |
| Game version | 环境变化 | 新 resolve | `stale_environment` |
| Environment revision | 环境/配置变化 | 新 resolve | `stale_environment` |
| 原地 rebind 同一 SkillRef | — | **Gap**：需 L6 rebind 合同 + 单独批准 | — |

不得让 package 版本自动替代 Skill/implementation 版本，也不得让
Adapter runtime 版本自动替代 game version。当前 L6 没有 rebind API；
实现更新必须通过新 Skill 版本/新注册表达，这是本阶段冻结的 v1 路径。

---

## 8. 拒绝的设计（Rejected）

| 设计 | 原因 |
|---|---|
| 每个 Atomic Action 注册为 Skill | 动作词汇进入 L6/L7，Agent 被迫使用游戏专属原语 |
| 新增通用 `AtomicActionRuntime` 公共 interface | 没有两个真实 Adapter 证明稳定共同合同 |
| Base implementation 自行选择目标/方法/额外资源 | 越过 Agent 授权边界 |
| unknown 自动重派 | 可能重复副作用；违反证据语义 |
| 版本别名/`latest` 回退 | 破坏 FixedExecutionDescription 精确身份 |
| 原地 rebind 同一 SkillRef 的实现 | L6 `BaseRegistration` 不可变且无 update API；只能新 Skill 版本/新注册 |
| 实现更新沿用同一 Skill version | 同 `(namespace, skillId, version)` 不同内容被 L6 `identity_conflict` 拒绝 |
| 把 portId/scopeId/worldKey 塞进 implementation identity | 混淆实现身份与环境实例身份 |
| 由 manifest/模型提供 providerId 或 grant | 权限来源不可信 |
| identity 匹配被当作代码可信 | 注册方可以声明任意 identity |
| 取消信号到达即报告 cancelled | 底层可能未停止/effect 边界未知 |
| 用文本自评代替 evidence/validate | 无法对账，无法区分程序完成与目标完成 |

---

## 9. 决策状态

| 项 | 状态 | 说明 |
|---|---|---|
| 三层调用模型 | Frozen | §1 |
| Atomic Action 内部化 | Frozen | §1.2 |
| Package → `registerBase` 路径 | Frozen | §2；Loader 实现 Deferred |
| 可信 `RegistryContext` / providerId | Frozen | §2.2 |
| `providerRegistrationRevision` per-registration 公式 | Frozen | §2.3；Loader 实现 Deferred；细化 L6.6-A §5.5 |
| `BaseImplementationIdentity` 五字段 | Frozen | §3 |
| Identity / authenticity / compatibility 分层 | Frozen | §3.3 |
| 多 Adapter / 多实现身份 | Frozen | §3.4 |
| 升级/兼容窗口（新 Skill 版本 + 新注册） | Frozen | §3.5、§7 |
| 原地 rebind 同一 SkillRef（v1 行为） | Rejected | L6 无 rebind API；本阶段不采用 |
| L6 rebind/update 合同 | Gap / Deferred | 需要单独批准与 L6 ADR，不在本阶段实现 |
| Bounded operation 语义 | Frozen | §5 |
| 取消/unknown/对账 | Frozen（复用 L4） | §6 |
| Effect reserve/settle | Frozen（复用 L4） | §6.3 |
| 报告/证据分层 | Frozen（复用 L4/L5） | §6.4 |
| 真实 Base Skill 实现 | Deferred | 属 L6.6-B |
| 共享 `AtomicActionRuntime` 合同 | Deferred | 需两个真实 Adapter |
| 签名/代码真实性证明 | Deferred | 当前为 builtin 构建信任 |
| L6 公共 canonicalization helper | Deferred | 当前仅在 wildcard 内部 seam；实现前需公共出口决定 |

---

## 10. 验收映射

| L3-C 验收项 | 位置 |
|---|---|
| Agent 调用 Skill；L4 执行固定描述；L3 实现 Base Skill | §1 |
| Atomic Action 不暴露为通用 Skill | §1.2、§8 |
| Package 声明 → `registerBase` | §2 |
| 可信 RegistryContext/providerId | §2.2 |
| SkillRef/contentHash/version 由 L6 管理 | §2、§7 |
| BaseImplementationIdentity 五字段映射 | §3.1 |
| 实现一致性与代码真实性分开 | §3.3 |
| L4 通过现有 SkillAdapterPort 调用 | §3.2、§4 |
| bounded/cancel/unknown/reconciliation 语义 | §5、§6 |
| 版本独立演进 | §7 |

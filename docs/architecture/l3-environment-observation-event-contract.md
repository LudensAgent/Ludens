# L3-D — Environment / Observation / Event Contract

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-D 交付物；主体三轴 PASS；Final Supplement S2 三轴 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `b7c8efe`（L3-A～G 冻结后；补充核对；源码未变） |
| 证据等级 | E0（合同设计）；无真实 Adapter、无真实环境/事件 |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |

> **一句话**：环境身份、世界身份、事件来源身份分别建模；组合层显式
> 绑定，不允许隐式相等。Snapshot 是某时刻的有界事实，Event 是变化
> 通知；两者都不能自动成为 L5 当前世界真值。

---

## 0. 范围

### 0.1 本文件冻结

- package / adapter / game / environment / world / generation / port /
  environment binding / source 的身份链；
- `environmentBindingId` 的派生公式与失效规则；
- `worldKey` / `worldId` / `generation` 的关系；
- `sourceId` / `sourceEpoch` / `sourceEventId` / `sequence` 语义；
- reconnect / epoch handover；
- Observation snapshot 与 event delta 的边界；
- Observation → L5.3 的可信映射；
- Event → Core P5 per-Session binding；
- 共享 Adapter、多 Session 与缓存/ledger 所有权；
- 缺省 generation 的生产政策；
- L5 cursor 与 P5 sequence 的关系。

### 0.2 本文件不冻结

- 真实 Adapter/真实世界身份来源；
- L5.3 acceptance 内部算法（已存在）；
- P5 EventManager 内部决策（已存在）；
- Package Loader（L3-B / Deferred）；
- 安装编排/回滚（L3-E）；
- 跨进程 operation ledger 恢复（Deferred）。

---

## 1. 唯一身份链

```text
Game Package identity
  packageId / packageVersion / skillNamespace
        │
        ▼
Adapter implementation identity
  adapterId / adapter runtimeVersion
  BaseImplementationIdentity (L3-C)
        │
        ▼
Connected Environment identity
  gameId / gameVersion / environmentRevision
  worldKey / worldId / generation
  portId / scopeId
  environmentBindingId
        │
        ├── L4 Execution Binding (portId / scopeId)
        ├── Core P5 Event Binding (environmentBindingId + sourceId/sourceEpoch)
        └── L5 World Identity (worldId / generation)
```

### 1.1 身份所有权与生命周期

| 身份 | 权威来源 | 生成者 | 跨重连稳定 | 世界切换 | 是否使 L4 material 失效 | 是否重建 P5 binding | L5 generation |
|---|---|---|---|---|---|---|---|
| `packageId` | Package | Package release | 是 | 否 | 否（package 变更本身不失效） | 是（经 environmentBindingId） | 否 |
| `packageVersion` | Package | Package release | 是 | 否 | 否 | 否（不在 binding 公式） | 否 |
| `adapterId` | Package + Core manifest | Package/Adapter | 是 | 否 | 是（`stale_environment`） | 是（经 environmentBindingId） | 否 |
| `adapter runtimeVersion` | Adapter release + Core `extensionVersion` | Adapter | 是 | 否 | 否（实现变化经 L3-C 新版本） | 否（不在 binding 公式） | 否 |
| `adapterInstanceId`（仅日志） | Adapter | Adapter | 否 | 否 | 否 | 否 | 否 |
| `gameId` | Package 声明 + Adapter 观察 + 组合校验 | 组合层注入 | 是 | 否 | 是（`stale_environment`） | 是（经 environmentBindingId） | 否 |
| `gameVersion` | `AdapterEnvironmentSnapshot` | Adapter 连接观察 | 否（服务端升级会变） | 可能 | 是（`stale_environment`） | 否（但可能需要新 normalizer） | 否 |
| `environmentRevision` | `AdapterEnvironmentSnapshot` | Adapter | 否（配置/世界/版本变化会变） | 必须变 | 是（`stale_environment`） | 否 | 否 |
| `portId` | L4 `ExecutionBindingRef` | 组合层 | 同 endpoint 稳定 | 可能 | binding mismatch | 否 | 否 |
| `scopeId` | L4 `ExecutionBindingRef` | 组合层 | 同 actor/endpoint 稳定 | 可能 | binding mismatch | 否 | 否 |
| `worldKey` | Core `ResourceBinding.worldKey`（`extensions/types.ts:46`） | 组合层显式 | 是 | 必须变 | 必须由 environmentRevision 变化拒绝 | 是（经 environmentBindingId） | 是 |
| `worldId` | L5 `WorldIdentity.worldId` | 组合层显式 | 是 | 必须变 | 同上 | 是 | 是 |
| `generation` | Adapter 检测 + 组合层注入 | 组合层 | 是（无 reset 时） | reset 时变 | 同上 | 是 | 是 |
| `environmentBindingId` | 组合层派生 | §2 | 是 | 必须变 | L4 不直接检查 | 是 | 否 |
| `sourceId` | Package/Adapter | Adapter | 是 | 可能 | 否 | binding 的 source 身份 | 否 |
| `sourceEpoch` | Adapter `GameEventSource.capabilities` | Adapter | 可旋转 | 应旋转 | 否 | reconnect 采纳 | 否 |
| `sourceEventId` / `sequence` | Adapter | Adapter | 仅同 epoch | reset | 否 | dedup/gap | 否 |
| `executionId` | Core P6 | P6 | 不适用 | 不适用 | 不适用 | 否 | 否 |
| `operationId` | L4 | L4 | 不适用 | 不适用 | 不适用 | 否 | 否 |
| L5 `providerId` | 组合层 | 组合层 | 是 | 否 | 否 | 否 | 否 |
| L6 `providerId` | 组合层 | 组合层 | 是 | 否 | 否 | 否 | 否 |
| `SkillRef` | L6 | L6 | 是 | 否 | 否 | 否 | 否 |
| `BaseImplementationIdentity` | L6 + L3 loader | L6/loader | 是 | 否 | 不由世界切换直接改变 | 否 | 否 |

**唯一注入者规则**：

- `gameId`：Package 声明 `game.gameId`；Adapter 观察环境 `gameId`；
  组合层核对两者相等（§2.4 L3-B Adapter 身份对账）后，作为可信值注入
  environmentBindingId / L5。Adapter 不得自报一个与 manifest 不同的
  gameId 继续运行。
- `generation`：Adapter 检测/报告 reset；组合层是唯一把它写入 L5
  `WorldIdentity` 与 `environmentBindingId` 的主体。Adapter 不直接写
  L5。
- `worldKey`/`worldId`：组合层是唯一注入者；Adapter 只提供观察/
  环境描述，不分配 Core 或 L5 身份。

### 1.2 禁止的隐式映射（Frozen）

```text
worldKey              ≠ worldId
environmentBindingId  ≠ portId / scopeId
sourceEpoch           ≠ generation
adapterId             ≠ packageId
adapter runtimeVersion ≠ gameVersion
L5 providerId         ≠ L6 providerId / skillNamespace
worldSessionId        ≠ worldId / worldKey
portId                ≠ environmentBindingId
```

- 组合层可以显式配置两个身份使用同一个底层 token（例如
  `worldKey = "game:server-instance-1"`、
  `worldId = "game:server-instance-1"`），但必须在组合配置中分别赋值
  并记录；代码不得自动推导。
- `worldSessionId` 是 Core P1 的应用层世界会话关联，不是世界身份；
  它可用于选择/查询 Session，但不得自动成为 `worldId`/`worldKey`。

---

## 2. `environmentBindingId`（Frozen 规范）

### 2.1 目的

`environmentBindingId` 是 P5 事件绑定的**可信环境身份**，用于拒绝
来自旧环境/旧世界的信号。它由组合层派生，不由 Adapter 自报，也不由
模型参数提供。

### 2.2 派生公式

```text
environmentBindingId = "envbind:sha256:" + sha256(canonicalJson({
  format: "ludens.environment-binding",
  schemaVersion: 1,
  packageId,
  adapterId,
  gameId,
  worldKey,
  worldId,
  generation
}))
```

规则：

- 只使用组合层已验证的值；任一输入缺失/未知 → **不生成 binding**，
  安装/激活 fail closed，不得填默认值。
- `canonicalJson` 复用 L6 `canonicalizeJson` 规则（键排序、数组保序、
  有限 JSON 值）；不得定义第二套规范化。
- 不包含 `packageVersion`、`gameVersion`、`environmentRevision`、
  `portId`、`scopeId`、`sourceId`、`sourceEpoch`、`sessionId`、
  玩家/主体身份。
- 排除 `environmentRevision` 的理由：环境兼容/重启由 L4
  `stale_environment` 与 `sourceEpoch` 轮换处理；世界身份由
  generation 表达。把所有 revision 变化都升级为“新环境 binding”会
  让同世界的普通重连/版本更新产生不必要的 binding 重建，并掩盖真正
  的世界切换。
- 公式是 L3 规范；本阶段不实现派生函数。组合层在实现时必须用同一
  规范化规则，并把结果作为可信值注入 `sourcesForSession`
  （`environmentBindingId`）与 L4/世界组合。

规范化、碰撞、持久化与迁移：

- **规范化**：所有输入按原值进入 canonical JSON；不 trim、不做大小写
  折叠、不做 Unicode 归一化、不做路径/主机名缩短。不同字符串就是
  不同身份。
- **碰撞**：SHA-256 碰撞在工程上可忽略；组合层在复用同一
  `environmentBindingId` 时必须保留并比较原始输入元组。若同一 ID
  对应不同元组，视为严重配置错误，fail closed，不得二选一。
- **持久化**：`environmentBindingId` 是运行时派生值，不是 L3 持久
  主键；L5 持久化的是 `worldId`/`generation`，P5 binding 是每
  Session 运行时对象。不得把该 ID 当作跨进程世界数据库主键。
- **迁移**：公式/`schemaVersion` 变化时产生新 ID；旧 binding 不复用，
  组合层重建 binding。不得把旧 ID 迁移成新 ID 后继续用于当前世界
  投影；L5 事实仍按原 `worldId`/`generation` 保留。

### 2.3 失效矩阵

| 变化 | environmentBindingId | 必须动作 |
|---|---|---|
| 同一世界重连（worldKey/worldId/generation 不变） | 不变 | 可 reconnect 同一 binding；sourceEpoch 可旋转；不重建 Session |
| 世界切换 / 新世界实例 | 变 | dispose 旧 P5 binding；以新 ID 建新 binding；新 sourceEpoch；L5 新 generation |
| 世界 reset/rollback（generation 变） | 变 | 同上；清 observation cache；旧 material 需 environmentRevision 变化拒绝 |
| packageId 变化 | 变 | 新 Package 组合；旧 binding 不跨 package 复用 |
| adapterId 变化 | 变 | 新 Adapter 组合；旧 binding 不复用 |
| gameId 变化 | 变 | 结构上不允许同一 Adapter 跨游戏；拒绝 |
| gameVersion/environmentRevision 变化 | 不变 | L4 以 `stale_environment` 拒绝旧 material；可能需要新 resolve/normalizer；sourceEpoch 应旋转 |
| portId/scopeId 变化 | 不变 | L4 binding 自行校验；P5 binding 不因此重建 |
| sourceId/sourceEpoch 变化 | 不变 | sourceEpoch 旋转；sourceId 变化意味着不同事件源，组合层必须显式处理 |

### 2.4 PC-5 既有语义

- `createSessionEventBinding` 只在提供了 `environmentBindingId` 时启用
  `stale_binding` 检查（`source-binding.ts:183`–`:240`）。
- Adapter `getEventSource()` 路径没有可信 environment binding，因此
  `stale_binding` 不启用（PC-5 限制 A）。新 Package 必须使用
  `events.sourcesForSession` 并显式提供该值。
- 不得用 `worldKey`、`portId`、`scopeId`、`worldId` 或 `adapterId`
  冒充 `environmentBindingId`；它们不满足 §2.2 的组合身份。

---

## 3. `worldKey`、`worldId` 与 `generation`

### 3.1 三者是不同身份

- `ResourceBinding.worldKey`（`packages/core/src/extensions/types.ts:46`）
  是 Core P7/执行 scope 的世界键；用于资源/工件作用域与 binding
  相等性（`extensions/validation.ts:337`、`runtime.ts:3525`）。
  L4 的环境选择不由 `worldKey` 完成，而由
  `sameEnvironment` 比较 `AdapterEnvironmentSnapshot`
  （`packages/execution/src/adapter.ts:81`）。
- `WorldIdentity.worldId`（`world/identity.ts:21`）是 L5 World Model 的
  世界身份；用于事实分区与查询。
- `WorldIdentity.generation` 区分同一 `worldId` 下的
  reset/rollback/recreated world；缺省由 L5 规范化为 `"default"`
  （`identity.ts:107`）。

组合层必须分别提供 `worldKey`、`worldId`、`generation`。可以显式使用
同一个底层 token，但不能由任一字段自动派生另一个。

### 3.2 世界切换与重连

| 场景 | worldKey | worldId | generation | environmentRevision | P5 binding | L5 |
|---|---|---|---|---|---|---|
| 同世界重连 | 不变 | 不变 | 不变 | 不变（除非发现变化） | 可 reconnect | 继续同一 generation |
| 服务端重启/世界重载（可检测，非 reset） | 不变 | 不变 | 不变 | 必须变 | 仅 reconnect（ID 未变） | 继续同一 generation |
| 世界 reset/rollback（检测到 generation 变化） | 不变 | 不变 | 变 | 必须变 | **重建**（新 ID） | 新 generation |
| 切换服务器/存档 | 变 | 变 | 按新世界 | 必须变 | 重建 | 新 world/generation |
| 无法判断世界是否变化 | 保守：不假设不变 | 保守 | 保守 | 必须保守 | 不自动重建；fail closed | 不得混入旧 generation |

规则：

- 世界切换时，**`environmentRevision` 必须变化**；否则 L4 material 的
  environment 匹配可能让旧执行在新世界继续。组合层不得复用旧 revision。
- 无法确认世界身份/生成时，fail closed：不导入世界事实、不复用旧
  material、不把旧事件当作当前事实。
- 旧 world/generation 的 L5 事实保留为历史，不得删除或改写成新
  generation。

### 3.3 缺省 generation 政策（Frozen 政策 / Deferred 代码强制）

- L5 代码当前把缺省 generation 规范化为 `"default"`
  （`WORLD_DEFAULT_GENERATION`，`identity.ts:16`、`:107`）。
- L3 生产政策：`"default"` **只允许**本地/测试/内存组合；生产组合
  必须提供显式 generation。无法确定时不得把事实写入 `"default"`，
  应保持 unknown/fail closed。
- 本阶段不修改 L5 代码；该政策由组合层执行，代码强制列为 Deferred。
- 不得因为“L5 接受 default”就声称生产世界身份已可靠。

---

## 4. 事件来源身份

### 4.1 `sourceId`

- `GameEventSource.id` 是事件来源身份；每个 Session binding 只接受
  `GameSignal.source === source.id` 的信号，否则 `stale_source`
  （`source-binding.ts:183`–`:200`）。
- `sourceId` 由 Adapter/组合层预注册或显式配置，不由事件 payload
  自报；observation 的 `Provenance.sourceId` 同理由可信组合提供。
- 同一 `sourceId` 不得同时走 adapter `getEventSource` 与
  `events.sourcesForSession` 两条 ingress，否则重复投递。

### 4.2 `sourceEpoch`

- 权威来源：`GameEventSource.capabilities.sourceEpoch`。binding 在
  subscribe/reconnect 时 `resetEpoch` 读取该值（`source-binding.ts:176`）；
  若源未声明，则首个被接受信号的 `sourceEpoch` 成为期望值
  （`source-binding.ts:183`–`:235`）。
- Adapter 必须轮换 epoch：新连接、重连且无法保证身份连续、世界/维度
  切换、显式 reset、Adapter 重启。
- 同一连接重订阅只有在 Adapter 能保证事件身份连续时才能保持 epoch；
  否则必须轮换并声明。
- 新 epoch **不等于** 新 world generation。世界 reset 必须同时改变
  `generation` 与 `environmentRevision`；只换 epoch 不足以证明世界变化。
- 事件流中出现与当前期望不同的 epoch → `stale_epoch`，丢弃，不更新
  当前世界/唤醒错误 Session。
- 在调用 `reconnect()` 前，Adapter 必须把
  `capabilities.sourceEpoch` 更新为新 epoch；否则 binding 会重置到旧
  声明值，并把新 epoch 信号按 `stale_epoch` 丢弃。

### 4.3 `sourceEventId` 与 `sequence`

- `sourceEventId` 是源事件身份；`sequence` 是同一 epoch 内的源顺序。
- `sequence` 只证明 Adapter 入站顺序，不证明上游游戏事件完整；
  Adapter 无法观察的丢失不得声称不存在。
- `sourceEventId`/`sequence` 缺失 → `identity_limited` 诊断；binding
  仍可投递，但不做重复/缺口保证。
- 重复 `sourceEventId` → `duplicate_event`；`sequence <= lastSequence`
  （包括重复编号）→ `stale_sequence`；跳号 → `sequence_gap`；队列
  丢弃/合并 → `queue_dropped` / `queue_coalesced`
  （`source-binding.ts:15`、`:265`–`:273`）。

### 4.4 Reconnect / epoch handover

| 场景 | 行为 |
|---|---|
| 同一连接重订阅 | 目标合同是组合层显式 `reconnect()`；当前公开 API 是 suspend/restore（见 §4.5）；binding 重置 epoch/sequence/dedup；可采纳新声明的 epoch |
| 新连接（断线重连） | 新 epoch；必须重新观察环境；旧在途 operation 进入 unknown/对账，不重放 |
| 世界切换 | 新 `environmentBindingId` → **新建** binding；不是只 reconnect |
| 旧 epoch 迟到事件 | `stale_epoch` 丢弃；保留历史诊断，不更新当前投影 |
| replay | 仅同一 epoch，且 source 声明支持；跨 epoch cursor 不可用 |

- `reconnect()` 会重新订阅并可能采纳新 epoch（PC-5 限制 C）；L3 要求
  组合层显式调用并把新 epoch 作为可观察事实记录，不得静默假设身份
  连续。
- 重连不得重新 start 原 Skill，也不得证明在途 operation 已取消；
  L4/L6.6 的恢复语义另见 L4 台账。

### 4.5 共享 Host 的全局 Epoch 协调（Frozen 合同 / 实现 Deferred）

多个 Session 可以共享同一个 Host/EventSource；Host 的底层连接重连
会产生新的 `sourceEpoch`。不能由某一个 Session 单独 `reconnect()`
静默改变全局 epoch，也不能让其他 Session 永久停留在旧 epoch。

所有权：

- **Host** 观察底层连接状态，产生/轮换 `sourceEpoch`。
- **Lease** 把连接状态变化暴露给可信 composition（adapter-specific
  seam；当前没有通用 `GameEventSource` 状态回调）。
- **Core composition** 是 Session Event Binding 的协调者。目标合同是
  对每个受影响的 binding 执行 epoch handover；但当前
  `MindRuntimeInst` **没有公开的 per-binding reconnect/epoch-handover
  API**，binding 在 Session 组合内部创建，composition 无法直接
  调用。当前可用的现有路径：
  - **同世界/同 Session**：`suspendSession` + `restoreSession`。
    suspend 停止 ingresses；restore 重新 start，ingress 重新
    subscribe → `resetEpoch`，重新读取 `capabilities.sourceEpoch` 并
    重置 sequence/dedup；Session composition、lease、P6 保留。
  - **不同世界/新 environmentBindingId**：必须 **dispose 旧 Runtime
    （lease/host）+ 新建 Runtime/lease + `createSession` 新
    `worldSessionId`**。同一 Runtime 不能在原 lease 上换世界：lease
    v1 绑定一个 connection/environment，Runtime 也没有受支持的
    lease 替换 API。旧 Session 关闭后仍占用原 worldSessionId；新
    Session 身份/历史不复用，P6 组合重建。
  - 轻量 per-binding handover API 仍是 **Gap/Deferred**；不得声称
    composition 可以直接调用内部 `binding.reconnect()`。
- **每个 Session Binding** 保持自己的 dedup、sequence、队列与诊断
  状态；不共享这些状态。
- `sourceEpoch` 是 source 生命周期身份；world generation 由 L3-D 的
  环境身份规则决定，不能由 P5 sequence 推断。
- **source 对象稳定性**：共享 `GameEventSource` 对象不能在已有
  binding 下被替换；Host 在 reconnect 前原地更新
  `capabilities.sourceEpoch`。binding 在 subscribe/reset 时读取该
  source 的 capabilities；替换对象会让旧 binding 永远看到旧 epoch。

架构状态（不是本阶段新增的 TypeScript enum）：

| 状态 | 含义 | 允许的事实接纳 |
|---|---|---|
| `connected` | 当前 source 正常提供事件 | 当前 epoch 可按 binding 规则接纳 |
| `disconnected` | 连接丢失 | 停止接受新环境事件 |
| `reconnecting` | 正在建立新连接 | 不接受新环境事实 |
| `epoch-pending` | 新 epoch 已产生，环境身份未确认 | 不进入 L5.3；默认丢弃并诊断 |
| `active` | 新 epoch 与环境身份确认，bindings 已协调 | 新 epoch 按 binding 规则接纳 |
| `rejected` | 新连接环境与当前 binding 不兼容 | 不接纳；需重建环境绑定 |

Handover 时序：

```text
Host E1 connected
  ├── Session A binding(E1)
  └── Session B binding(E1)

Host detects loss
  ├── mark source unavailable
  ├── stop accepting E1 events
  └── notify composition

Host reconnects
  ├── establish E2
  ├── obtain/verify environment identity
  ├── determine world generation change
  └── publish epoch transition

Composition
  ├── 目标：对每个受影响 Session 执行 binding handover
  ├── 同世界：suspendSession + restoreSession
  │     （stop/start ingresses；reset epoch/sequence/dedup；
  │      composition/lease/P6 保留）
  ├── 新世界：dispose 旧 Runtime/lease + 新 Runtime/lease
  │     + createSession(新 worldSessionId)
  │     （同 Runtime 不能换 lease；Session 身份/历史不复用）
  ├── 未来：公开 per-binding reconnect API（Gap/Deferred）
  └── reject late E1 events
```

Open Decisions 的冻结答案：

1. **同服务器/世界重连**：generation 保持（除非检测到 reset）；
   `environmentRevision` 若发现变化必须更新；`environmentBindingId`
   不变。当前用 `suspendSession` + `restoreSession` 实现 ingress
   stop/start 与 epoch 重置；目标 per-binding API 仍为
   Gap/Deferred。
2. **不同世界/维度**：`worldKey`/`worldId`/`generation`/
   `environmentRevision` 必须变；产生新 `environmentBindingId`；
   新建 binding，不是只 reconnect。
3. **服务器无可靠 world ID**：保守身份 = 组合层显式配置的
   `adapterId`/`gameId`/`worldKey`/`worldId`（不伪造服务器 UUID）；
   generation 无法确认 → 不生成 `environmentBindingId`、不进入 L5
   生产接纳；确认必须来自操作者/组合层明确提供的世界身份或
   Adapter 可验证的 reset 证据，不能用时间/序号猜测。无法确认时
   保持 `epoch-pending`（不可用），不生成 binding，不得回退
   `"default"`。
4. **谁确认新 epoch**：Host 产生，composition 在核对环境身份后
   协调发布；两者协作，Adapter 不能单独把新 epoch 当成当前环境。
5. **确认前的诊断事件**：不进入 L5.3。当前没有“诊断-only 事件”
   类型；默认丢弃并产生诊断。若未来需要，必须新增明确的事件类型/
   合同，Deferred。
6. **单个 binding handover 失败**：隔离该 Session，其他 Session
   继续；失败 Session 需要重新绑定/重建，不阻塞 Host 恢复。
7. **P5 sequence 与 L5 cursor**：不同序列/语义；不共享。映射属于
   Adapter/组合层的显式证据，当前不建立（§8，Open Decision）。
8. **旧 epoch replay**：不得用于当前环境投影；只能在旧
   world/generation 的历史范围内保留/读取。跨 epoch replay 当前
   不支持（Deferred）。

失败策略：

- 新 epoch 未确认 → 不进入当前环境的事实接纳链。
- 旧 epoch 迟到事件 → `stale_epoch`/拒绝，并诊断。
- 单个 binding 失败 → 不影响其他 binding。
- Host 环境身份不确定 → 不把新连接事件标成原环境的可信事实。
- 不得以“自动接受新 epoch”作为唯一恢复策略。
- 不修改 `createSessionEventBinding` 的现有 reconnect 算法；不新增
  Event Bus 或全局 coordinator。Host→Lease→composition 的通知是
  adapter-specific seam；通用回调合同为 Gap/Deferred。
- **两种路径的后果必须显式**：`suspendSession`/`restoreSession` 保留
  Session composition/lease/P6，但会 stop/start ingresses 并重置
  epoch/sequence/dedup；`closeSession` 会 dispose binding、释放
  Adapter lease、teardown P6 composition，且关闭后的 Session 仍占用
  原 `worldSessionId`。两条路径都要求活动 Run/execution 先结束或
  中止并按 L4/P6 语义对账；不得描述成只换 epoch 的轻量操作。
- composition 在 handover 前还必须核对：`AdapterEnvironmentSnapshot`
  中可观察的 `adapterId`/`gameId`/`gameVersion`/`environmentRevision`
  与组合层可信值一致（snapshot **不包含** packageId/worldKey/worldId/
  generation）；packageId/worldKey/worldId/generation 由组合层显式
  配置并用于派生 `environmentBindingId`；`portId`/`scopeId` 与
  `ResourceBinding.executionBindingKey` 一致。可观察字段不一致 →
  fail closed；世界身份缺失 → 不生成 binding，不是 reconnect。

---

## 5. Observation → L5.3

### 5.1 Snapshot 与 Event delta

- **Snapshot / Query Observation**：某时刻由 Adapter 读取的有界环境
  事实；不是持续真值，也不是完整世界镜像。
- **Event Delta**：环境变化的来源通知；不能替代 snapshot。没有收到
  某个对象/位置的变化事件，不代表该对象/位置没有变化。
- 两者都不得由 L3 直接写成“当前世界真值”；必须经 L5.3 acceptance。

### 5.2 可信映射

```text
Game SDK / Adapter observation
        │ Adapter 有界规范化
        ▼
WorldObservationBatch
        │ 组合层注入可信 world/generation/source allowlist
        ▼
L5.3 WorldModelProvider.ingest
        │ acceptance（L5-owned）
        ▼
World Model current/stale/unknown/history
```

映射表：

| 来源 | L5.3 字段 | 规则 |
|---|---|---|
| 组合层环境身份 | `batch.world`（`WorldIdentity`） | `worldId`/`generation`/`adapterId` 由组合层提供；`adapterId` 与 Adapter 快照一致（L3-D Decision） |
| Adapter observation | `observations[].origin` | 直接观察用 `"observed"`；执行结果用 `"reported"`；`derived` 必须带 derivation；`inferred` / `observed` / `reported` **不得**携带 derivation（L5 校验会拒绝，`world/validation.ts:879`–`:889`） |
| Adapter source | `source.sourceId` + `Provenance` | 不得由 payload 自报；`origin:"observed"` 的 sourceId 必须等于 `world.adapterId`（`acceptance.ts:548`–`:566`） |
| 组合层 allowlist | `trustedSourceIds` | 生产组合必须提供；未提供时只能依赖 observed-source 检查 |
| Adapter 时间 | `observedAt` / `assertedAt` | 有则传递；不得伪造 |
| 组合层时钟 | `recordedAt` | 可信时钟；不是观察时间 |
| Adapter 序列/游标 | `sourceSequence` / `sourceRevision` / `cursor` | 不透明；不得把 P5 sequence 填成 L5 cursor |
| Adapter 幂等 | `observationId` / `idempotencyKey` | Adapter 负责唯一性；L5 拒绝同 ID/键不同 payload |
| 范围限制 | `WORLD_BATCH_LIMITS` | 256 条/1 MiB 等；超限拒绝或拆分，不得截断成假完整 |

`trustedSourceIds` 强制方式：

- 生产组合必须提供非空 allowlist；它是组合配置，不由 Adapter/manifest
  自报。
- 若 Adapter 可能产生非 `observed` 来源（`reported`/`derived`/
  `inferred`），而组合未配置 allowlist，则拒绝该组合的 World Model
  写入，fail closed。
- 只有 `origin:"observed"` 且 `sourceId === world.adapterId` 的观察，
  在没有 allowlist 时仍可通过 L5 的 observed-source 检查；这不是
  “allowlist 可省略”的理由。
- 代码当前把 `trustedSourceIds` 设为可选（`world/provider.ts:127`）；
  L3 的生产强制由组合层执行，代码强制 Deferred。

幂等键构建（Adapter 规范，不是新公共 API）：

- 事件派生的 observation 必须使用**完整观察身份**，不能只用事件
  身份：

  ```text
  idempotencyKey = "obs:" + sha256(join("\u0000", [
    sourceId, sourceEpoch, sourceEventId,
    worldId, generation, subjectKey, propertyKey, kind
  ]))
  ```

  - `kind` 为 `assertion` / `retraction`；retraction 还必须包含
    `targetObservationId`。
  - 同一事件的 retry 必须得到同一键；同一事件的多个 subject/property
    observation 得到不同键。
  - 若 `sourceEpoch` 或 `sourceEventId` 缺失（§4.3 允许），则**不得**
    生成事件幂等键；Adapter 仍需给每条 observation 唯一的
    `observationId`，但明确放弃 exactly-once/重试幂等保证。不得用一个
    会碰撞的简化键冒充幂等。
- Snapshot 派生的 observation：使用稳定的
  `observationId = "snapshot:" + sha256(sourceId + "\u0000" + worldId +
  "\u0000" + generation + "\u0000" + snapshotSeq + "\u0000" + subjectKey +
  "\u0000" + propertyKey)`。`snapshotSeq` 标识一次 capture；**同一
  snapshot 的 retry 必须复用同一 `snapshotSeq`**，不同 capture 才
  递增。
- 不得使用 wall-clock、随机数、进程 ID 或 payload 文本相等作为唯一
  幂等依据；两次独立但内容相同的观察不能被合并成一次。
- `observationId` 与 `idempotencyKey` 的语义由 Adapter 负责；L5 只
  拒绝重复 ID/键与不同 payload。

### 5.3 Partial / unknown / stale

- 只提交实际观察到的 subject/property；**省略不等于不存在**。
- 未观察到的内容由 L5 `getUnknowns` / `WorldKnowledgeState` 表达；
  L3 不得补造 `false` 或空值。
- `WorldIngestionResult` 的 item status：
  `accepted` / `duplicate` / `late` / `rejected`；只有整批持久化且
  caller 提供 cursor 时 `nextCursor` 才前进
  （类型 `world/query.ts:210`；判定 `world/acceptance.ts:1165`–`:1170`）。
- 冲突由 L5 acceptance 处理；L3 不自行选胜者、不改写历史。
- `freshness` 是查询时状态（current/recent/historical/stale/unknown），
  不由 L3 推断。

### 5.4 Execution result 仍是 reported evidence

- `worldObservationFromExecutionResult`
  （`world/execution-evidence.ts:80`）固定 `origin: "reported"`；
  completed 不证明效果发生，failed/cancelled 不能声明 `occurred`。
- L4 `ExecutionReport` 只作为 reported evidence；必须经 L5.3 acceptance
  才能进入 World Model。
- 不得把 `observedEffects` 复制成 direct observation，也不得绕过
  L5.3 直接写 World Model。

---

## 6. Event → Core P5

### 6.1 `GameSignal` 义务

- `sessionId` 由 binding 提供/校验，不信任 payload；
- `source` 必须等于 `GameEventSource.id`；
- `gameId`、`category`、`type`、`urgency`、`summary`、`timestamp`
  必填；summary 只写事实，不写攻略/动作指令；
- `sourceEpoch` / `sourceEventId` / `sequence` 建议提供；缺失会产生
  `identity_limited`，不承诺 dedup/gap；
- `environmentBindingId` 必须是 §2 的可信值；不匹配 → `stale_binding`；
- 事件**不**创建 Run、Skill、Execution 或 World fact；`handlingHint`
  只是提示，最终由 P5 决策。

### 6.2 每 Session binding

- 共享 Adapter source/normalizer；Runtime 为每个 Session 创建独立
  binding（`runtime.ts:2109` adapter source、`:2139` sourcesForSession）。
- binding 独立维护 epoch、lastSequence、dedup 集合；关闭一个 Session
  只 dispose 其订阅，不关闭共享 source（metadata 所有权
  `source-binding.ts:98`–`:105`；dispose 只 stop 订阅
  `events/ingress.ts:188`–`:195`）。
- `sourcesForSession` 返回的 source 仍是 borrowed；`GameEventSource`
  没有 close hook，source 的关闭由 owner 在带外完成，不能在 Session
  dispose 时关闭。
- 新 Package 使用 `events.sourcesForSession`，并提供可信
  `environmentBindingId`；不要依赖 `getEventSource` 路径的
  `stale_binding`。
- `environmentBindingId` 的注入路径：组合层在 `sourcesForSession`
  返回 **包装后的 normalizer**，先调用 Adapter normalizer，再把可信
  `environmentBindingId` 写到每个 `GameSignal` 上。Adapter normalizer
  不需要知道 packageId/worldKey，也不得自行声明该字段；组合层包装
  负责 stamping。若 Adapter 填了不同的值，包装层以可信值为准并记录
  违约（或直接丢弃并报告），不得让 Adapter 自报的环境身份通过。
  包装层是该 ingress 的强制点；binding 的 `stale_binding` 检查保留为
  第二道防线（`source-binding.ts:221`–`:231`），对未包装的路径仍有
  意义。
- `events.sources` / `context.eventSources` 是裸 ingress，调用方自担
  Session 路由与隔离；不适合要求 Core 拥有 binding 身份的新 Package。
- 同一 source 不得重复接入两条 ingress。

### 6.3 诊断与完整性

- binding 诊断包括 stale_session、stale_binding、stale_epoch、
  stale_source、identity_limited、duplicate_event、stale_sequence、
  sequence_gap、queue_dropped、queue_coalesced。
- 只有 Adapter 入站顺序可被本地 sequence 证明；上游丢失不可观察。
- 事件“没有发生”不能作为证据；只能证明已观察事件及顺序/关联。
- 队列去重/合并/丢弃不等于持久事实档案；不得把 `dropped` 当成
  “世界没有变化”。

---

## 7. 多 Session 与 Adapter 生命周期

### 7.1 所有权

```text
Application Composition
  │ owns
  ▼
Game Adapter Host
  ├── SDK connection(s) (explicit)
  ├── environment identity
  ├── Base implementation catalog
  ├── operation ledger
  ├── observation cache
  ├── shared GameEventSource
  └── Adapter lease(s) (one per Runtime, ref-counted)
        ├── Runtime A / Session A binding
        ├── Runtime B / Session B binding
        └── Runtime C / Session C binding
```

| 资源 | owner | 关闭规则 |
|---|---|---|
| SDK connection | Adapter host / application composition | host 在所有 lease 释放后关闭 |
| Environment identity | Adapter host + composition | 世界/版本变化时更新 |
| Base implementation catalog | Adapter host | host 生命周期 |
| Operation ledger | Adapter host | 持久化边界 Deferred |
| Observation cache | Adapter host | 按 world/generation 隔离 |
| Shared GameEventSource | Adapter host/composition | 借给 Runtime，不由 Session 关闭 |
| Adapter lease（per Runtime） | composition | Runtime 调用 initialize/shutdown；shutdown 只释放 lease |
| Session event binding | Core P5 / Runtime | Session 关闭时 dispose |
| L5 stores | L5 backend/composition | Runtime 借用，不关闭 |
| L6 Registry store | L6 backend/composition | Runtime 不拥有 |
| L4 material store | L4 composition | 按执行持久化策略 |
| P6 Journal/Notice | Core P6 | P6 owner 管理 |

### 7.1.1 Adapter 实例、Runtime 与 Session（Frozen）

一个 Adapter **host** 是拥有 0..N 个显式 SDK connection 的资源所有者，
不是 Session、玩家、世界或执行 scope 的同义词。Core 的一个
`MindRuntimeInst` 在任一时刻只持有一个活动 Session composition
（第二个 `createSession` 抛 `session_busy`，`runtime.ts:4372`）；
Adapter 的注册/激活发生在 per-Session composition
（`runtime.ts:1747`–`:1772`），不是 `createMindRuntimeInst` 构造时。
Session 关闭会 dispose composition 并调用 `extensions.shutdown()`，
后者会调用 Adapter 的 `shutdown` hook
（`runtime.ts:2363`–`:2369`、`adapter-registry.ts:1038`–`:1070`）。

因此，多 Session 共享一个 Adapter host 必须通过 **per-Runtime
Adapter lease** 实现，而不是把同一个 Adapter 对象直接传给多个
Runtime：

| 维度 | 绑定关系 |
|---|---|
| Adapter host | 拥有 0..N 个 connection、实现目录、ledger、observation cache、可选事件源 |
| Adapter lease | 实现 `GameAdapterPort`；每个 Runtime 一个；`initialize`/`shutdown` ref-counted，`shutdown` 只释放 lease，不关闭 host |
| SDK connection | 绑定一个世界实例（`worldKey` + `worldId` + `generation`）和一个 `environmentRevision`；连接重建必须重新核对 |
| Player/actor identity | 进入 `scopeId` / `principalKey`；不是世界身份，不进入 `environmentBindingId` |
| Execution scope | `portId` + `scopeId`；属于 L4 binding，不是环境身份 |
| Session | 在某一时刻绑定一个 environment binding 与一个 Adapter lease；不拥有 host/connection/source |
| Operation ledger / observation cache | 属于 host，按 connection/environment 隔离；不按 Session 共享 |

规则：

- 多个 Session（各自在不同 Runtime 中）可以共享同一 host/connection/
  source/ledger/cache；每个 Session 的 event binding 独立。
- host 的 `initialize` 由第一个 lease 触发；后续 lease 不重复初始化。
  lease 的 `shutdown` 只释放自己的引用；最后一个 lease 释放时 host
  才关闭 owned connection。
- 若 composition 不实现 lease/ref-count，则必须一 Runtime 一 Adapter
  实例，且**不得**跨 Runtime 共享同一个 Adapter 对象。
- 每个 connection 必须独立核对 gameId/gameVersion/environmentRevision/
  world identity；不同 connection 的环境身份不得混用。
- 连接池/多连接的具体实现属 Adapter；本阶段只冻结身份与所有权边界。

### 7.2 关闭与重连规则

- 一个 Session 关闭只释放自己的 Adapter lease 与 event binding；
  **不得**关闭其他 Session 仍在使用的 host/connection/source。
  Core 会调用传入的 `GameAdapterPort.shutdown`；因此传入的必须是
  lease，而不是裸 host。
- 一个 Session 的 reconnect 不影响其他 Session 的 binding。
- Adapter host 只在自己的最后一个 lease 释放后关闭 owned connection/
  缓存；borrowed store/source 不关闭。
- 顺序建议：停止新 Session/执行准入 → dispose Session bindings →
  释放 Adapter lease（必要时 host shutdown）→ composition 关闭其
  拥有的 store。
- 世界/generation 变化时必须清空或隔离 observation cache；旧 world 的
  缓存不得复用于新 world。
- Operation ledger 按 `operationId` 保留；unknown 不因重连变成 failed；
  跨进程持久化 Deferred。

---

## 8. L5 cursor 与 P5 sequence

- `WorldObservationBatch.cursor` 是 L5 的持久 source cursor，由
  Adapter/组合层提供，不透明；只有整批持久化时 `nextCursor` 才前进。
- `SourceReplayCursor` 是 P5 事件回放游标：`sourceEpoch` + `sequence`。
- 两者属于不同域，**不得互相赋值或交叉校验**，除非 Adapter 明确
  声明并证明同一来源映射。
- 本阶段不建立映射；列为 Open Decision。不得用 P5 sequence 补造
  L5 cursor，也不得用 L5 cursor 声称事件完整性。

---

## 9. 拒绝的设计（Rejected）

| 设计 | 原因 |
|---|---|
| `worldKey === worldId` 隐式相等 | 不同层身份；会隐藏世界切换/分区错误 |
| `environmentBindingId === portId` | 执行 binding 不是环境身份 |
| `sourceEpoch === generation` | 重连 epoch 旋转不等于世界重置 |
| `adapterId === packageId` | 实现家族与资产包不同 |
| `gameVersion === adapterVersion` | 游戏版本与接入代码版本不同 |
| L5 `providerId === L6 providerId/namespace` | 领域 Provider 与注册提供方不同 |
| `worldSessionId` 自动成为 `worldId`/`worldKey` | Session 关联不是世界身份 |
| 事件直接写 World Model | 事件不是完整 snapshot/真值 |
| 执行结果升级为 direct observation | 程序完成不等于效果被观察 |
| 生产环境使用缺省 `"default"` generation | 会混合不同世界事实 |
| 跨 epoch replay | 源身份不连续；不得补造历史 |
| 一个 Adapter = 一个 Session | 忽略共享连接/多 Session |
| 关闭 Session 即关闭共享连接/source | 破坏其他 Session |
| 用 P5 sequence 当 L5 cursor | 不同序列/语义，无法证明完整性 |

---

## 10. 决策状态

| 项 | 状态 | 说明 |
|---|---|---|
| 身份链与禁止隐式映射 | Frozen | §1 |
| `environmentBindingId` 公式/失效 | Frozen（规范） | §2；派生实现 Deferred |
| environmentBinding 规范化/碰撞/持久化/迁移 | Frozen（规范） | §2.2；无持久映射实现 |
| `worldKey`/`worldId`/`generation` 分离 | Frozen | §3 |
| Adapter 实例/connection/scope 粒度 | Frozen | §7.1.1 |
| Adapter observation 幂等键规则 | Frozen（Adapter 规范） | §5.2 |
| 缺省 generation 生产政策 | Frozen（政策）/ Deferred（代码强制） | §3.3 |
| `sourceId`/`sourceEpoch`/`sequence` | Frozen / Reuse | §4；复用 P5 binding |
| reconnect / epoch handover | Frozen / Reuse | §4.4；PC-5 算法不改 |
| 共享 Host 全局 epoch 协调 | Frozen（合同）/ Deferred（实现） | §4.5；Host→Lease→Composition |
| per-binding handover API | Gap / Deferred | 同世界 suspend/restore；新世界 新 Runtime/lease + 新 worldSessionId；无公开 reconnect |
| 通用连接状态回调 API | Gap / Deferred | 当前为 adapter-specific seam |
| Observation snapshot vs event delta | Frozen | §5.1 |
| Observation → L5.3 映射 | Frozen | §5.2；真实来源 Deferred |
| `trustedSourceIds` 生产强制 | Frozen（政策）/ Deferred（代码强制） | §5.2；当前 API 可选 |
| Execution result → reported | Reuse | §5.4 |
| Event → P5 per-Session binding | Reuse | §6 |
| 多 Session / 共享 source 所有权 | Frozen | §7 |
| operation ledger 跨进程 | Deferred | §7.2 |
| L5 cursor ↔ P5 sequence 映射 | Open Decision | §8 |
| 真实世界身份/生成检测证据 | Deferred | 需真实 Adapter |
| `world` 加入 L5 `PROVIDER_DOMAINS` | Deferred / Gap | 当前通用 parser 只接受 memory/knowledge；组合层使用显式 expected-domain parser |

---

## 11. 验收映射

| L3-D 验收项 | 位置 |
|---|---|
| package/adapter/game/environment/world/generation 身份分离 | §1 |
| worldKey/worldId/environmentBindingId/portId 映射明确 | §1、§2、§3 |
| sourceEpoch 与 generation 不混同 | §1.2、§4.2 |
| reconnect / epoch handover | §4.4 |
| P5 per-Session binding 复用 | §6.2 |
| shared source 与 Session binding ownership | §7 |
| L5 cursor 与 P5 sequence 关系 | §8 |
| snapshot vs event delta | §5.1 |
| Observation → L5.3 trusted mapping | §5.2 |
| stale/unknown/partial 不混淆 | §5.3 |
| execution result 保持 reported | §5.4 |
| PC-5 现有语义不被无依据改变 | §2.4、§4.4、§6.2 |

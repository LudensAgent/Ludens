# ADR 0029 --- Application Composition and the Adapter Module Contract

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（D1 已批准，2026-11-19；F1 批次 1 评审 PASS，2026-11-20） |
| 日期 | 2026-11-20 |
| 批次 | F1（[F1-composition-kernel.md](../tasks/framework-integration/F1-composition-kernel.md)） |
| 基线 | `integration/framework`（F0 之后、C0–C2 之后） |
| 唯一台账 | `docs/integration/F1-execution-tracker.md` |
| 相关 ADR | 0019–0024（L3 边界与身份）、0025–0028（L5）、0030（请求布局） |

## Context

L3-E 已经冻结唯一组合入口的职责：组合层拥有 store、Adapter 连接、grant
与可信配置；`createMindRuntimeInst` 是唯一 Runtime 工厂；Adapter Host 拥有
连接、环境与 ledger，每个 Runtime 拿一个 ref-counted lease，lease 同时提供
`GameAdapterPort`（Core）与 `SkillAdapterPort`（L4）两个视图。

但仓库里没有任何生产组合实现：

- 四层接线只存在于 `packages/core/test/fixtures/live-skill-composition.ts`
  与 `examples/`；
- 没有描述「一个静态链接的适配器模块如何创建 Host、声明连接参数、暴露观察
  流与空间事实」的装配合同；
- 没有生产代码负责 lease 引用计数、共享部署存储、grant authority、access
  policy、事件环境身份盖章与观察写入；
- 没有可在无真实游戏时端到端验证合同的测试适配器。

F1 需要一个**无 UI、可测试**的组合内核，F2–F5 才能在其上实现安装、Session
服务、控制面与网页端。D1 已批准新增 `@ludens/composition`、
`GameAdapterModule` 合同与 gridworld 测试适配器。

## Decision

### 1. 新增 `@ludens/composition`

- 位置：`packages/composition`，包名 `@ludens/composition`。
- 依赖方向：`composition → core / capabilities / cognitive-resources /
  execution`。反向依赖禁止。
- 职责：装配四层、管理 Adapter Host/Lease、创建共享部署存储、构建 grant
  authority 与 access policy、每个 Session 一个 `MindRuntimeInst`、提供只读
  Session observer。
- 非职责：选择目标或路线；替 Agent 调用 skill；动态 import manifest 中的
  代码；提供 HTTP 或 UI（F4/F5）。

### 2. `GameAdapterModule` 装配合同

合同位于 `@ludens/composition/adapter-module`。适配器包只依赖该子路径中的
**类型**以及 core / capabilities / cognitive-resources / execution 的合同
子路径；不导入 core 私有 Session/Runtime 实现，也不声明自身可信。

```ts
export interface GameAdapterModule {
  readonly descriptor: {
    moduleId: string;
    runtimeVersion: string;
    adapterId: string;
    gameId: string;
  };
  readonly packageRoot: URL;
  readonly capabilities: {
    readonly supported: readonly string[];
    readonly unsupported: readonly string[];
  };
  readonly connectionSchema: ConnectionSchema;
  readonly secretFields?: readonly string[];
  createHost(input: AdapterHostInput): Promise<GameAdapterHost>;
  readonly learningSignals?: readonly LearningSignalDeclaration[];
}

export interface AdapterHostInput {
  connection: unknown;
  dataDir: string;
  worldIdentity: { worldKey: string; worldId: string; generation: string };
  baseImplementations: BaseImplementationCatalogInput;
  clock?: () => number;
  signal?: AbortSignal;
}

export interface GameAdapterHost {
  openLease(binding: ExecutionBindingRef): AdapterLease;
  readonly eventSource?: {
    source: GameEventSource;
    createNormalizer(sessionId: SessionId): GameEventNormalizer;
  };
  readonly spatialFacts?: SpatialFactsPort;
  subscribeObservations?(listener: (batch: WorldObservationBatch) => void): () => void;
  readEnvironmentIdentity(): Promise<AdapterEnvironmentFacts>;
  readHealth(): AdapterHealth;
  shutdown(): Promise<void>;
}

export interface AdapterEnvironmentFacts {
  readonly world: { worldKey: string; worldId: string; generation: string };
  readonly adapterId: string;
  readonly gameId: string;
  readonly gameVersion: string;
  readonly environmentRevision: string;
  readonly sourceEpoch: string;
}

export interface AdapterLease {
  readonly gameAdapterPort: GameAdapterPort;
  readonly skillAdapterPort: SkillAdapterPort;
}
```

`BaseImplementationCatalogInput` 是组合层从可信 L6 注册结果传入的
`BaseSkillImplementation` 列表；Host 只按 `BaseImplementationIdentity` 查找，
不自行注册 L6，也不从 manifest 路径加载代码。

**与 F1 草案的差异（记录）**：

- F1 §2.2 草案写作 `L3SpatialEnvironmentIdentity | EnvironmentIdentity`。
  本 ADR 最终使用 `AdapterEnvironmentFacts`：它只描述适配器**自报**的事实，
  世界身份字段嵌在 `world` 中，命名避免让调用方误以为它是可信身份；组合层
  只做比对，不从它派生 `environmentBindingId`（L3-E §4.2 要求 packageId/
  worldKey/worldId/generation 来自组合层显式配置）。
- `AdapterWorldIdentity` 在草案的 `{ worldKey; generation }` 之外增加
  `worldId`：World/Spatial 合同用 `worldId` 作分区的稳定身份，`worldKey` 是
  服务器/存档键；两者都由组合层显式配置，不从适配器推断。

### 3. 激活前身份对账（fail closed）

`createAdapterModuleValidator()` 在创建 Session 组合前检查：

1. `descriptor.moduleId` 与 `manifest.packageId` / `manifest.packageVersion`
   非空；
2. 四处身份精确相等：
   `manifest.adapter.runtime.moduleId` = `descriptor.moduleId`；
   `manifest.adapter.adapterId` = `descriptor.adapterId` =
   `lease.gameAdapterPort.manifest.adapterId`；
   `manifest.game.gameId` = `descriptor.gameId` =
   `lease.gameAdapterPort.manifest.gameId`；
   `manifest.adapter.runtimeVersion` = `descriptor.runtimeVersion` =
   `lease.gameAdapterPort.manifest.extensionVersion`；
3. `lease.gameAdapterPort` **没有** `getEventSource` / `getExecutionPort`
   成员（L3-E §4.1 规则 6、9）；
4. `lease.skillAdapterPort.binding` 与分配的 `ExecutionBindingRef` 精确相等；
5. Host 提供 `openLease` / `readEnvironmentIdentity` / `readHealth` /
   `shutdown`；若提供 `eventSource`，它有稳定 `source.id` 与
   `createNormalizer`；若提供 `spatialFacts`，它有
   `describe` / `readWindow` / `validateRefs`。

除此之外，validator 还做以下结构前置条件（fail closed，不新增语义）：

- module：`descriptor` 四个字段非空、`packageRoot` 是 `URL`、
  `capabilities.supported` / `capabilities.unsupported` 是字符串列表，每个
  元素非空；列表本身可为空，表示没有显式不支持项（例如用 `unsupported:
  ["clock"]` 声明没有游戏时钟）、`connectionSchema` 是对象、
  `createHost` 是函数；
- manifest：`packageId` / `packageVersion` 非空、`adapter` 与
  `game` 结构完整；
- host：`openLease` / `readEnvironmentIdentity` / `readHealth` /
  `shutdown` 是函数；可选 `eventSource` 有稳定 `source.id`、
  `subscribe` 与 `createNormalizer`；可选 `spatialFacts` 有
  `describe` / `readWindow` / `validateRefs`；可选
  `subscribeObservations` 是函数；
- lease：`gameAdapterPort` / `skillAdapterPort` 是对象，
  `gameAdapterPort.manifest` 有非空 `adapterId` / `gameId` /
  `extensionVersion`，`skillAdapterPort.binding` 是对象且
  `getEnvironment` / `getBaseImplementation` 是函数；
- input `binding`：对象且 `portId` / `scopeId` 非空。

`readEnvironmentIdentity()` 返回的是**适配器自报**的环境事实。实际比对
（与显式可信配置逐字段比较，任一不一致即拒绝激活）由 F1-T6 的
`createSessionRuntime` 在拿到 Host 后执行（见 §6 调用图的
`assertEnvironment`）；批次 1 只定义合同与结构校验，尚未接线。世界身份与
`environmentBindingId` 永远来自可信配置，不从自报值推断（L3-E §4.2）。

### 4. Adapter Host / Lease 生命周期

- Host 拥有连接、环境、base implementation catalog、ledger/观察缓存与共享
  event source。Composition 是 Host 的 owner。
- 每个 Session Runtime 拿一个 lease。Lease 的 Core 视图
  （`lease.gameAdapterPort.initialize` / `shutdown`，即 `GameAdapterPort`
  的生命周期 facade）由组合层 ref-count：第一个活动 lease 调用底层
  `initialize`，最后一个释放时调用底层 `shutdown` 与 `host.shutdown()`；
  重复调用幂等。
- 最后一个 lease 释放后再次 acquire 时，必须重新 initialize；如果 Host
  无法重开 owned 连接则 fail closed，不得假装仍可用。
- Lease 的 `skillAdapterPort` 与 `gameAdapterPort` 必须引用同一 Host 状态；
  不分别创建 connection / ledger / EventSource。
- 新适配器不实现 `getEventSource()`；共享 source 只通过
  `GameAdapterHost.eventSource` 提供，由组合层包装 normalizer 并写入可信
  `environmentBindingId`。

### 5. 共享部署存储与每 Session 运行时

- `createDeploymentStores({ dataDir, memoryProvider?, knowledgeProvider? })`
  拥有 L6 Registry、L4 material store/runtime、Knowledge、World 存储、Session
  存储与 P6 Journal 路由。
- L6 Registry 在一个部署/数据目录内单写者；P6 Journal 按 Session 目录分文件
  （`<dataDir>/sessions/<sessionId>/p6-journal`），由组合层路由。
- Memory 按 `MemoryPartitionScope` 分区；默认 SQLite，路径按 F1 §2.3.1。
  Knowledge 为部署级，默认 `<dataDir>/deployment/knowledge.sqlite`。
- 注入的 Memory/Knowledge Provider 由注入方关闭；组合层只校验身份与
  `CONTRACT_VERSION`，失败时 fail closed。
- `createSessionRuntime(input)` 每个 Session 构造一个
  `MindRuntimeInst`；单进程 v1（D6）。

#### 5.1 Memory / Knowledge 作用域与可替换后端

| 资源 | 工厂 | 作用域 | 默认路径 |
|---|---|---|---|
| L6 Registry | `createFileRegistryStore` + `createSkillRegistry` | 部署级 | `<dataDir>/deployment/registry.json` |
| L6 Discovery / Validator / Resolver | `createSkillDiscovery` / `createSkillValidator` / `createSkillResolver` | 部署级（Discovery 按 Session 构造语境） | — |
| L4 material store / runtime | `createFileExecutionMaterialStore` + `createSkillExecutionRuntime` | 部署级 | `<dataDir>/deployment/materials` |
| Knowledge | `createSqliteKnowledgeProvider`（默认） | 部署级 | `<dataDir>/deployment/knowledge.sqlite` |
| Memory | `createSqliteMemoryProvider`（默认） | `MemoryPartitionScope` | `world` → `<dataDir>/profiles/<profileId>/memory/world/<worldKey>.sqlite`；`shared` → `<dataDir>/profiles/<profileId>/memory/shared.sqlite` |
| World | `createSqliteWorldStore` | 按世界 | `<dataDir>/deployment/worlds/<worldKey>.sqlite` |
| Session storage | `createFileSessionStorage` | 部署级管理器，每个 Session 一个目录 | `<dataDir>/sessions/<sessionId>` |
| P6 Journal | `createFileExecutionJournal` | 每个 Session | `<dataDir>/sessions/<sessionId>/p6-journal` |
| Wakeup delivery | `createFileWakeupDeliveryStore`（按 Session 路由） | 每个 Session | `<dataDir>/sessions/<sessionId>/wakeup-delivery` |
| Cognitive assets | `createJsonFileCognitiveAssetStorage` → `openCognitiveAssetStore` | 按档案 × 分区（同 F3 `memoryScope`） | `<dataDir>/profiles/<profileId>/cognitive/<partition>/assets.json` |

`MemoryPartitionScope` 为
`{ kind: "world"; profileId; worldKey }` 或
`{ kind: "shared"; profileId }`；F3 负责把 `memoryScope` 映射到它。
`profileId` / `worldKey` 在组合层做防御性复核（非空、无 `..` 与路径分隔符、
不是 Windows 保留名、大小写折叠不冲突），失败 fail closed。

生命周期规则（规范性）：

- **创建时机与缓存**：默认 Memory Provider 在**第一个引用该分区的 Session
  构造时**按 `MemoryPartitionScope` 创建一次并缓存；创建失败则 Session
  构造失败、不启动任何 Run。默认 Knowledge Provider 在部署存储初始化时
  创建一次；创建失败则初始化失败、不接受任何 Session。
- **作用域只来自可信配置**：Provider 工厂只接收已解析的
  `MemoryPartitionScope`。模型参数、Session Brief 与工具调用不能选择或扩大
  分区；Knowledge 的可见 domain 由组合层包装层过滤，不交给后端。
- **关闭归属与顺序**：默认 SQLite Provider 由组合层创建并关闭；注入工厂
  返回的 Provider 由注入方关闭。组合层只使用公开读取接口与 `health()`，
  外加规范允许的显式写入面（Memory 的 `store()`；Knowledge 的
  `ingest` / `update`，由 F2 安装 saga 调用），且不调用注入 Provider 的
  `close()`。关闭按 L3-E §7.3：停止准入 → 处理活动 Run → dispose binding
  → 释放 lease → 关闭 Runtime → 关闭组合层拥有的存储。

**可信校验器接缝**：`createDeploymentStores` 还接受可选的
`lockedClosureValidator`。发布 derived Skill 需要由拥有包合同的安装组合
构造 locked-closure validator；F2 的安装 saga 拥有合同集合，因此在 F1 的
测试组合中通过该接缝注入，组合层不自行猜测合同。该值只来自可信配置，
模型参数与 Session Brief 不能提供或替换。

**Provider 注入接缝（预留）**：

- `DeploymentStoresConfig.memoryProvider?` / `knowledgeProvider?` 可选；未提供
  时使用上表的默认 SQLite，行为完全一致。
- 预留动机：后续宿主需要远程、向量或嵌入式后端；F1 不提供这些实现。
  直接消费者是 F3/F4 之后的部署宿主；它们通过同一工厂注入自己的后端。
- 注入的 Provider 由注入方关闭；组合层只使用公开读取接口与 `health()`，
  以及规范允许的显式写入面（Memory 的 `store()`；Knowledge 的
  `ingest` / `update`，由 F2 安装 saga 调用）。
- 组合层在接缝处校验 `identity.domain`、非空 `providerId`、
  `identity.contractVersion === CONTRACT_VERSION`；Knowledge 还必须提供
  `ingest` / `update`。失败时机：Knowledge 工厂失败或身份不符 → 部署存储
  初始化失败；Memory 工厂失败或身份不符 → 首个引用该分区的 Session 构造失败。
  两种情况都不启动任何 Run。
- 默认 SQLite 的验收边界：F1 只验证默认路径、生命周期、身份校验和注入失败
  路径。替代后端必须自行声明并独立验收事务原子性、读可见性、备份、迁移与
  并发语义（ADR 0021/0022），F1 不声称这些语义会自动继承。

### 6. `createSessionRuntime` 调用图

```text
createSessionRuntime(input) ->
  host = module.createHost(hostInput)                    // composition owns host
  leaseManager = createLeaseManager(host)
  lease = await leaseManager.acquire(binding)            // ref-counted, before validation
  validator.validate({module, manifest, host, lease, binding})
  assertEnvironment(host.readEnvironmentIdentity(), input.world, module.descriptor)
                                                          // fail closed; F1-T6
  stores = input.stores ?? createDeploymentStores(...)
  grant = createSessionGrantAuthority(input.grants)
  port = createSkillExecutionPort({ runtime: l4, materialStore, adapter: lease.skillAdapterPort, grantAuthority: grant })
  capabilityProvider = createSkillCapabilityProvider({ discovery, executionToolName: "skill__execute", ... })
  cognition = buildCognition({ stores, providers, scope, spatial })
  createMindRuntimeInst({
    model, storage, prompts, profiles,
    adapter: { adapter: lease.gameAdapterPort, binding, principalKey, generalProviders },
    events: { sourcesForSession: stampedSources(host.eventSource, binding), wakeupDelivery },
    execution: { journal, port, tools: (rt) => createSkillExecutionTools({ ... lease.skillAdapterPort ... }) },
    tools: { initial: [skillManagement, cognitive, learning], accessPolicy },
    toolPackages, context, contextState, reasoning, observability, lease,
  })
  -> SessionRuntimeHandle { runtime, sessionId, observer, close() }
```

`executionToolName` 固定为 `skill__execute`；`environmentFor` 只使用
`lease.skillAdapterPort.getEnvironment()` 与可信 `allowedNamespaces`；
`accessPolicy` 默认拒绝；事件 normalizer 写入可信 `environmentBindingId`。

### 7. Grant 与工具策略

- Grant 只来自每个 Session 的可信私有配置（`grantRef`、
  `allowedNamespaces`、预算、撤销标记）；不从模型参数、manifest、
  SkillDefinition 或 package provenance 读取。
- Access policy 使用显式 allowlist，默认拒绝有副作用工具。
  `skill__manage` 的 operation 级限制由 Registry 的
  `SkillManagementContexts` 权限控制，不由模型参数控制。
- 安装、注册、发布都不是 grant。

## Alternatives Considered

1. **把组合放进 `examples/`**：不可被 F2–F5 复用，也不适合作为公共合同；
   拒绝。
2. **在 core 中新建 Adapter Host**：违反 L3-E §1「唯一组合入口」与不得新增
   第二 Runtime Host 的冻结规则；拒绝。
3. **让适配器自己实现 `getEventSource()`**：失去可信 environment binding，
   且可能与 `sourcesForSession` 双重 ingress；拒绝。
4. **允许组合层从 manifest 路径动态 import 适配器代码**：无沙箱/签名，
   违反 L3-E §8；拒绝。

## Consequences

- F2 的 Package Loader/Install Saga 可以在本合同的 `packageRoot`、
  `connectionSchema`、`baseImplementations` 上实现，不需要改 core。
- F3 的 Session Brief/调度建立在本合同的 `createSessionRuntime` 与
  `SessionObserver` 之上；persona/目标/唤醒不进系统提示之外的自动行为。
- F4 的 HTTP/SSE 直接消费只读 observer，不需要读取 Runtime 内部状态。
- 组合层引入的 Provider 注入接缝让默认 SQLite 不是唯一选项；替代后端必须
  自行声明并验收其原子性、可见性与迁移语义（ADR 0021/0022）。
- 风险：Lease 生命周期与 Host 关闭顺序是新的并发面；F1 用交错/重复调用
  测试覆盖。World 观察写入是数据通路，不触发 Run。

## Validation

- `packages/composition/test/adapter-module.test.ts`：表驱动验证四处身份、
  forbidden port 方法、binding 不一致、非法 host/optional 端口形状与结构
  前置条件；覆盖率 100% line / 100% branch / 100% functions。
- 后续批次用 gridworld 验证 Host/Lease ref-count、shutdown 顺序、事件 source
  稳定、空间事实缺口与端到端链路。
- `npm run typecheck` 与 `npm test`（composition workspace）。

## Appendix A — F2 digest, allowlist and activation (2026-11-20)

本节记录 F2 实现补充的公式与检查，不改变上文合同结论。

### A.1 Module digest

```text
entry = package.json.exports（string 形式）
        | package.json.exports["."]
        | exports["."].{import|default|node}
        | package.json.main
        （相对模块包根解析；必须位于包根内，且不能是 package.json 本身）

moduleDigest = "sha256:" + sha256(canonicalJson({
  algorithm: "sha256",
  moduleId: <module.descriptor.moduleId>,
  files: {
    "package.json": "sha256:" + sha256(package.json bytes),
    <entry package-relative POSIX path>: "sha256:" + sha256(entry bytes)
  }
}))
```

`manifestDigest` 是 `ludens.game.json` 原始字节的 sha256。二者只用于发现
变更，不是签名；不证明发布者身份。

`canonicalizeJson` 通过
`@ludens/capabilities/registry/content-hash`（wildcard 子路径，属
internal seam）复用，组合层不定义第二套 JSON 规范化；若该 seam 调整，
composition 必须同步。测试用独立构造的 canonical 字符串校验模块
digest 的一致性。

### A.2 Allowlist 与操作者批准

- 运行时信任来源是部署方静态声明的 Adapter Catalog；不在 catalog 中的
  模块被 Loader 以 `allowlist_denied` 拒绝。
- `enable` 写入的批准绑定
  `packageId + packageVersion + adapterId + runtimeVersion + moduleDigest`；
  任一字段变化都会使旧批准不再适用。
- 安装、注册、发布都不是 grant，也不创建 Session/Run。

### A.3 `providerRegistrationRevision`

按 `docs/architecture/l3-skill-implementation-binding.md` §2.3.2 的冻结
公式计算：canonical JSON 包含 `format`、`schemaVersion`、
`canonicalizationVersion`、可信 `providerId`、精确 `ref`（含 L6
contentHash）与 implementation binding；不含 `packageVersion`。

### A.4 Session 激活复核

`createSessionRuntime` 在创建 Session 前通过 `PackageActivationPort`
复核：记录为 `enabled`；allowlist digest 与记录一致；catalog 的
packageVersion / adapterId / runtimeVersion / moduleDigest /
manifestDigest 与记录一致。随后从启用包派生 Skill namespace 与
knowledge domain；显式值只能收窄，不能扩大。停用/卸载只影响新建
Session，运行中 Session 保留构造时的 discovery（v1 不做热替换）。

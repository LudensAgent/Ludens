# F1 — 组合内核 `@ludens/composition`

- 上级：[README.md](README.md)
- 前置：F0 完成；决策 **D1** 已批准
- 层：Shared Infrastructure / L3-E Application Composition
- 性质：**能力 + 约束**（装配、生命周期、授权），不含策略
- 必需评审：`code-review` + `codebase-design`（新包、公共合同、跨层组合）

---

## 1. 目标

提供一个**无 UI、可测试**的组合内核。给它一个适配器模块和一份配置，它就能产出一个可运行、可恢复、可关闭的 Agent Session 运行体，把心智、技能、认知、执行四层全部接通。F2–F5 都建立在它之上。

完成定义：

1. 新包 `packages/composition` 加入 workspace，有 `typecheck` / `test` 脚本，通过 `@ludens/composition/*` 自引用；
2. `GameAdapterModule` 装配合同定稿，并记为 **ADR 0029**（状态 Proposed → 评审后 Accepted）；
3. `@ludens/gridworld-adapter` 测试适配器按该合同实现；
4. 端到端测试：脚本化 ModelProvider 驱动 gridworld 上的一个 Session，覆盖以下链路：`capability__list` 发现 skill → `skill__execute` 执行 base skill → 执行完成通知唤醒下一个 Run → `resource__query` 读到世界、空间和知识 → `skill__manage derive/validate/record_trial/publish` 产出一个 derived skill → 执行它 → shutdown → restore；
5. 自主性负向测试（README §5.2 第 1、5 条）通过；
6. 新代码覆盖率：行和函数 100%，分支 ≥95%。

**非范围**：包的安装和持久化目录（F2）、persona / 目标 / 自驱调度（F3）、HTTP（F4）。F1 中这些都以「调用方直接传入」的最简形式出现。

---

## 2. 设计

### 2.1 包结构

```text
packages/composition/
  package.json            # name @ludens/composition, deps: core/capabilities/cognitive-resources/execution
  src/
    adapter-module.ts     # GameAdapterModule / GameAdapterHost / AdapterLease contracts + validation
    lease.ts              # ref-counted lease over a host (L3-E §4)
    stores.ts             # shared deployment stores: L6 registry, L4 material, L5 providers, P6 journal
    skills.ts             # L6 discovery/validator/resolver + skill tools + capability provider wiring
    cognition.ts          # L5 context ports / resource providers / cognitive + learning tools
    events.ts             # sourcesForSession with trusted environmentBindingId stamping
    grants.ts             # SkillGrantAuthority from per-Session trusted config
    access-policy.ts      # ToolAccessPolicy built from an explicit allowlist
    prompts.ts            # ContextPromptSource assembly (stable system prefix)
    observations.ts       # adapter observation feed -> WorldModelProvider.ingest
    session-runtime.ts    # createSessionRuntime(): one MindRuntimeInst per Session
    index.ts
  test/
```

依赖方向：`composition → core / capabilities / cognitive-resources / execution`。反向依赖一律禁止。适配器包只依赖 `@ludens/composition/adapter-module` 中的**类型**，以及四个包的合同子路径。

### 2.2 装配合同 `GameAdapterModule`（ADR 0029 草案）

这个合同落实 L3-E §4.1 的「Host + Lease 双视图」，并补上目前没有归属的几个输入：连接参数 schema、包数据位置、观察流、空间事实端口。

```ts
// packages/composition/src/adapter-module.ts (draft; exact names finalized in ADR 0029)
export interface GameAdapterModule {
  readonly descriptor: {
    moduleId: string;          // npm package name, e.g. "@ludens/minecraft-adapter"
    runtimeVersion: string;    // must equal manifest.adapter.runtimeVersion
    adapterId: string;         // must equal manifest.adapter.adapterId and GameAdapterManifest.adapterId
    gameId: string;
  };
  /** Absolute URL of the directory holding ludens.game.json (data-only assets). */
  readonly packageRoot: URL;
  /** JSON Schema (subset) for operator-supplied connection settings; rendered by the console. */
  readonly connectionSchema: ConnectionSchema;
  /** Fields of the connection that are secrets and must never be echoed or logged. */
  readonly secretFields?: readonly string[];
  createHost(input: AdapterHostInput): Promise<GameAdapterHost>;
  /** Optional data-only mapping of game events to generic learning-signal categories (F3a §4). */
  readonly learningSignals?: readonly LearningSignalDeclaration[];
}

export interface AdapterHostInput {
  connection: unknown;                 // validated against connectionSchema by composition first
  dataDir: string;                     // adapter-private persistent dir (ledger, spatial cache)
  worldIdentity: { worldKey: string; generation: string };
  baseImplementations: BaseImplementationCatalogInput; // trusted output of L6 registration (F2)
  clock?: () => number;
  signal?: AbortSignal;
}

export interface GameAdapterHost {
  /** One lease per MindRuntimeInst; initialize/shutdown are ref-counted by composition. */
  openLease(binding: ExecutionBindingRef): AdapterLease;
  /** Shared, stable event source object (never replaced across reconnects). */
  readonly eventSource?: { source: GameEventSource; createNormalizer(sessionId: SessionId): GameEventNormalizer };
  /** Optional facts feeds; absence means the capability is unsupported, never fabricated. */
  readonly spatialFacts?: SpatialFactsPort;
  subscribeObservations?(listener: (batch: WorldObservationBatch) => void): () => void;
  readEnvironmentIdentity(): Promise<L3SpatialEnvironmentIdentity | EnvironmentIdentity>;
  /** Connection health facts for the console; not a gameplay signal. */
  readHealth(): AdapterHealth;      // { state: "connecting"|"ready"|"disconnected"|"failed"; since; detail? }
  shutdown(): Promise<void>;
}

export interface AdapterLease {
  /** Core view. MUST NOT implement getEventSource / getExecutionPort (L3-E §4.1 rules 6, 9). */
  readonly gameAdapterPort: GameAdapterPort;
  /** L4 view bound to the same host state. */
  readonly skillAdapterPort: SkillAdapterPort;
}
```

`createAdapterModuleValidator()`（composition 内）在激活前完成这些检查：

- 对账 `descriptor`、manifest 的 `adapter`、`GameAdapterManifest` 三处身份（L3-B §2.4）；
- 确认 `gameAdapterPort` 没有实现 `getEventSource` / `getExecutionPort`，违反则拒绝激活；
- 确认 `skillAdapterPort.binding` 与分配的 `ExecutionBindingRef` 一致。

### 2.3 共享存储（部署级，跨 Session 共享）

| 资源 | 工厂 | 作用域 | 说明 |
|---|---|---|---|
| L6 Registry | `createFileRegistryStore({filePath})` + `createSkillRegistry` | 部署级，一个进程一个（文件锁单写者） | 所有 Session 共用；按 namespace 授权 |
| Discovery / Validator / Resolver | `createSkillDiscovery`（`discovery.ts:638`）/ `createSkillValidator`（`validator.ts:492`）/ `createSkillResolver`（`resolver.ts:438`） | 部署级 | — |
| L4 material store | `createFileExecutionMaterialStore` | 部署级 | — |
| L4 runtime | `createSkillExecutionRuntime({store, clock})` | 部署级 | — |
| P6 Journal | `createFileExecutionJournal` | **每个 Session 一份**（放在 Session 目录） | Runtime 借用 |
| Wakeup 投递 | `createFileWakeupDeliveryStore` | 每个 Session 一份 | 单进程语义（见其注释） |
| Session 存储 | `createFileSessionStorage({dataDir})` | 每个 Session 目录 | composition 负责 `init()` / `close()` |
| Memory | `createSqliteMemoryProvider({filePath})`（默认） | 按 **Agent 档案 × `MemoryPartitionScope`**（F3 由 `memoryScope` 解析） | 默认 SQLite；可由 §2.3.1 的工厂替换后端 |
| Knowledge | `createSqliteKnowledgeProvider({filePath})`（默认） | 部署级；可见 domain 由 F2 §3.3 包装层过滤，不由后端决定 | 默认 SQLite；数据由 F2 的安装 saga 摄入，后端可由 §2.3.1 的工厂替换 |
| World | `createWorldModelProvider({store: createSqliteWorldStore(...)})` | 按 worldKey | 观察由 `observations.ts` ingest |
| Cognitive 资产 | `createJsonFileCognitiveAssetStorage` → `openCognitiveAssetStore` | 按档案 × 分区（同 F3 `memoryScope`；本节不涉及后端注入） | ADR 0027 标注为 candidate 后端 |

关闭顺序严格按 L3-E §7.3 执行：先停止准入，再处理活动 Run，然后依次 dispose binding、释放 lease、关闭 Runtime、关闭 composition 拥有的存储。

### 2.3.1 可替换的 Memory / Knowledge 后端（预留，F1 只定义接缝）

L5 已把 Provider 合同与 SQLite 实现分开：`MemoryProvider` / `KnowledgeProvider` 是合同，`createMemoryProvider({ backend })` / `createKnowledgeProvider({ backend })` 是唯一的组合入口，`createSqlite*` 只是构造默认 backend 的便利工厂（ADR 0021、ADR 0022）。组合层不得把 SQLite 变成事实上的唯一选项，因此 `createDeploymentStores` 接受**可选的 Provider 工厂**；未提供时使用 §2.3 表中的默认 SQLite 实现，行为与不预留时完全一致。

该预留的直接消费者是后续宿主：用远程、向量或嵌入式后端替换默认 SQLite，并通过同一工厂注入；F1 不提供这些实现。ADR 0029 必须记录预留动机、这一未来消费者和默认 SQLite 的验收边界。下文的 `MemoryPartitionScope` 映射是规范性定义，F3 负责实现并调用。

```ts
// packages/composition/src/stores.ts (draft; finalized in ADR 0029)
import type { MemoryProvider } from "@ludens/cognitive-resources/memory";
import type {
  KnowledgeIngestionProvider,
  KnowledgeProvider,
} from "@ludens/cognitive-resources/knowledge";

/** Resolved Memory partition. F3 maps memoryScope to one of these variants. */
export type MemoryPartitionScope =
  | { kind: "world"; profileId: string; worldKey: string }
  | { kind: "shared"; profileId: string };

/** Session reads plus the explicit ingestion surface used by F2's install saga. */
export type KnowledgeStore = KnowledgeProvider & KnowledgeIngestionProvider;

export interface DeploymentStoresConfig {
  dataDir: string;
  /**
   * Optional. Defaults:
   *   world  -> <dataDir>/profiles/<profileId>/memory/world/<worldKey>.sqlite
   *   shared -> <dataDir>/profiles/<profileId>/memory/shared.sqlite
   */
  memoryProvider?: (scope: MemoryPartitionScope) => MemoryProvider | Promise<MemoryProvider>;
  /** Optional. Default: SQLite provider at <dataDir>/deployment/knowledge.sqlite. */
  knowledgeProvider?: () => KnowledgeStore | Promise<KnowledgeStore>;
}
```

规则：

1. **默认实现不变**：未注入工厂时，Memory 按分区变体使用默认路径（`world` → `<dataDir>/profiles/<profileId>/memory/world/<worldKey>.sqlite`；`shared` → `<dataDir>/profiles/<profileId>/memory/shared.sqlite`，均位于 F2 §3.4 的 `profiles/` 下），Knowledge 使用 `createSqliteKnowledgeProvider({ filePath: <dataDir>/deployment/knowledge.sqlite })`。本节规范性定义 `memoryScope` → `MemoryPartitionScope` 的映射，F3 负责实现：`per_world` → `{ kind: "world", profileId, worldKey }`；`shared_across_worlds` → `{ kind: "shared", profileId }`。`profileId` 与 `worldKey` 的内容校验以 F3 为拥有边界（F3 §2.4）；组合层在把 typed scope 映射到默认路径或交给注入工厂前，按同一组规则做防御性复核（非空、不含 `..` 和路径分隔符、不是 Windows 保留名 `CON`/`PRN`/`AUX`/`NUL`/`COM1`–`COM9`/`LPT1`–`LPT9`、大小写折叠后不与同目录已有分区冲突）；复核失败 fail closed。判别联合使共享分区与任何操作员声明的 `worldKey` 不可能互相碰撞。
2. **作用域只来自可信配置**：工厂只接收已解析的 `MemoryPartitionScope`（Knowledge 为部署级、无参数）。模型参数、Session Brief、工具调用都不能选择或扩大 scope；Session 能读哪些知识 domain 仍由 F2 §3.3 的包装层决定，不交给后端。
3. **生命周期归属明确**：Memory Provider 在**第一个引用该分区的 Session 构造时**创建一次并缓存，创建失败则该 Session 构造失败、不启动任何 Run；Knowledge Provider 在部署存储初始化时创建一次，创建失败则初始化失败、不接受任何 Session。默认 SQLite Provider 由组合层创建、按 §2.3 的顺序关闭；**注入工厂返回的 Provider 由注入方（宿主）负责关闭**，组合层只使用其公开读取接口与 `health()`（Memory 的写入经 `store()`；Knowledge 的摄入经 `KnowledgeStore.ingest/update`，由 F2 安装 saga 调用，不属于 Session 运行时），不调用 `close()`。F1 是单进程部署，不涉及跨 deployment 共享。
4. **合同边界与接缝校验**：替代后端必须实现 `MemoryBackend` / `KnowledgeBackend` port；组合入口是 `@ludens/cognitive-resources/memory-sqlite` 的 `createMemoryProvider` 和 `@ludens/cognitive-resources/knowledge-sqlite` 的 `createKnowledgeProvider`（`/memory`、`/knowledge` 保持纯合同，不导出实现工厂）。Knowledge 工厂必须返回 `KnowledgeStore`（读取 + `ingest/update`），否则 F2 安装摄入无法通过注入后端工作。组合层在拿到工厂返回值后必须校验身份与能力：`identity.domain` 分别为 `"memory"` / `"knowledge"`、`identity.providerId` 非空、`identity.contractVersion` 等于 `@ludens/cognitive-resources/contracts` 导出的 `CONTRACT_VERSION`，Knowledge 还必须存在可调用的 `ingest` / `update`；不匹配则按规则 3 的时机 fail closed，不启动任何 Run。SQLite 特有的事务原子性、读可见性、备份、迁移与并发语义不会被其他后端自动继承，替代后端必须自行声明并独立验收（ADR 0021、ADR 0022）。
5. **F1 范围**：只定义注入接缝、默认路径和生命周期测试；不实现远程、向量、嵌入式等后端实现，不做运行时加载、后端间迁移或热替换。F3 的档案 `memoryScope` 只用于解析 Memory（以及按 F3 语义的 Cognitive）**分区键**，不参与后端选择；模型不能提供或改写它。

### 2.4 `createSessionRuntime()` 调用图

在 L3-E §5.1 推荐调用图的基础上展开：

```text
createSessionRuntime(input) ->
  lease = host.openLease(binding)                       // ref-counted
  grant = createSessionGrantAuthority(input.grants)     // grants.ts, trusted config only
  port  = createSkillExecutionPort({ runtime: l4, materialStore, adapter: lease.skillAdapterPort, grantAuthority: grant })
  capabilityProvider = createSkillCapabilityProvider({ discovery, executionToolName: "skill__execute", ... })
  l5 = buildCognition(input)   // context ports OR resource providers, never both for one source (ADR 0020)
  createMindRuntimeInst({
    model, storage, prompts, profiles,
    adapter: { adapter: lease.gameAdapterPort, binding: ResourceBinding, principalKey, generalProviders: [capabilityProvider, ...l5.providers] },
    events:  { sourcesForSession: stampedSources(host.eventSource, binding), wakeupDelivery, onWakeupRunAccepted/Finished -> observer },
    execution: { journal, port, tools: (rt) => createSkillExecutionTools({ execution: rt, runtime: l4, materialStore, adapter: lease.skillAdapterPort, resolve, environmentFor }) },
    tools: { initial: [ ...createSkillManagementTools(...), ...createCognitiveTools(...), ...createLearningTools(...) ], accessPolicy },
    toolPackages: { mode: "progressive", packages: [...createCognitiveLearningToolPackages(), skillPackages], residentToolNames: [...] },
    context: { ports: l5.ports },
    contextState: { enabled: true, workspace, projection, ... },
    reasoning: { policy, pendingStore },
    observability: { hooks, metrics },     // forwarded to the SessionObserver (F4 SSE)
    lease: { store, ttlMs, ownerId },
  })
  -> returns SessionRuntimeHandle { runtime, sessionId, observer, close() }
```

规则：

- `executionToolName` 固定为 `skill__execute`（L3-E §5.2）。
- `environmentFor` 用 `lease.skillAdapterPort.getEnvironment()` 加上部署配置的 `allowedNamespaces` 构造 `TrustedResolveEnvironment`，**不读模型参数**。
- `accessPolicy` 必须显式列出每个有副作用的工具，默认拒绝（fail closed）。第一版允许名单：`skill__execute/status/cancel/result`、`skill__manage`（按 operation 细分）、`learning__propose`、`learning__review`（D5）、`reasoning__request_mode`、context-state / workspace 工具。
- `input.knowledgeDomains: readonly string[]` 是可信配置：F1 由调用方传入，F2 起由 enabled 包集合加部署级通用知识生成。它只用于构造 Knowledge 的 domain 过滤包装（§2.3.1 规则 2），不进入系统提示，也不能由模型参数或 Session Brief 扩展。
- `stampedSources`：包装适配器的 normalizer，写入可信的 `environmentBindingId`（L3-E §5.3）。

### 2.5 Prompt 组装（`prompts.ts`）

- `systemPrompt(input)` = 稳定段落（框架身份、证据规则、输出格式、工具使用规则）＋**人格段**（F1 中由调用方传入的字符串，F3 改为来自档案）。整个 Runtime 生命周期内逐字节不变。
- `runtimeInstructions(input)` = 随 `profile`（fast / deliberate）变化的少量说明。
- 禁止在系统提示中放：skill 目录、知识正文、观察、目标。这些都走 context / 工具。
- 写一个测试，对同一输入断言两次调用的系统提示字节完全相同（借鉴 MinecraftLLM 的 prefix-cache 测试）。

### 2.6 观察写入（`observations.ts`）

- 如果 host 提供 `subscribeObservations`，composition 就把每个 batch 交给 `WorldModelProvider.ingest(batch, { factScope, expectedAdapterId })`。
- 这是**数据通路**，不触发 Run，不改变 Agent 状态。ingest 的结果（accepted / rejected / conflict 计数）进入 observer，供 F4 展示。
- 如果 host 不提供，World 能力标为 `unsupported`，相应的 provider 不注册，也不造假数据。

### 2.7 gridworld 测试适配器

- 位置：`packages/testing/gridworld-adapter`（`@ludens/gridworld-adapter`，private）。
- 世界：一个 W×H 网格（内存实现）。格子类型和物品都用中性名字（`cell.solid`、`cell.open`、`item.token`）。
- 支持：位置观察、库存观察、3 个 base skill（`grid.move_step`、`grid.pick`、`grid.drop`）、事件（`entity_entered`、`item_changed`）、`SpatialFactsPort`（基于 `createSectionedVoxelSpatialFactsPort`，一层）、观察流、进度回放、可注入的故障（断线、超时、unknown 结果）。
- 不支持：游戏时钟。这一点要显式声明为 unsupported，用来测试「可选概念保持可选」。
- 自带 `ludens.game.json`、2 篇纯事实知识文档、契约文件，为 F2 安装测试服务。
- 不包含任何「目标」或「任务」概念。

---

## 3. 任务卡

每张卡都是一次独立的 Agent 执行。卡与卡之间按顺序依赖。

### F1-T1 ADR 0029 + 合同骨架

- 写 `docs/adr/0029-application-composition-and-adapter-module.md`，包含 context、decision（§2.2 合同、§2.3 作用域表、§2.3.1 的 Provider 注入接缝与生命周期规则、§2.4 调用图）、alternatives（examples 目录方案、在 core 中新建 Host 方案，后者违反 L3-E §1 第 1 条）、consequences、validation。
- 新建 `packages/composition`：package.json、tsconfig，并加入根 workspaces。
- 实现 `adapter-module.ts` 中的类型和 `createAdapterModuleValidator`。
- **测试 seam**：validator 的公开函数。表驱动用例：身份三处不一致、lease 暴露了 `getEventSource`、暴露了 `getExecutionPort`、binding 不一致、合法模块。
- **评审**：code-review + codebase-design。ADR 需要负责人接受后，才能进入 F1-T3。

### F1-T2 gridworld 适配器（模块 + Host + Lease）

- 按 §2.7 实现，含故障注入。
- **测试 seam**：`GameAdapterModule.createHost`、`AdapterLease` 的两个视图（只走公开合同）。
- 用例：base skill 的 completed / rejected / failed / unknown / cancelled；进度序号单调递增；断线后 `readHealth` 变化，event source 对象保持不变（L3-E §4.1 规则 10）。
- 用 `@ludens/execution` 的合同类型做编译期检查。

### F1-T3 Lease 与共享存储

- `lease.ts`：引用计数；第一次 initialize 打开 host，最后一次 shutdown 关闭 owned 资源；重复 shutdown 幂等；initialize 失败后不可再次激活（L3-E §7.2）。
- `stores.ts`：按 §2.3 创建和关闭；`close()` 的顺序有测试保证。
- 实现 §2.3.1 的 `DeploymentStoresConfig`：`memoryProvider` / `knowledgeProvider` 工厂可选；未提供时使用默认 SQLite 路径和键校验；注入的 Provider 不由组合层关闭。失败时机与创建时机一致：Knowledge 工厂失败或身份校验失败 → 部署存储初始化失败；Memory 工厂失败或身份校验失败 → 首个引用该分区的 Session 构造失败。两种情况都不启动任何 Run，并按相反顺序关闭已打开的默认存储。
- **测试 seam**：`createDeploymentStores(config)`、`createLeaseManager(host)`。
- 用例：两个 lease 共享一个 host；交错关闭；initialize 失败；关闭顺序。
- Provider 接缝用例：默认路径位于 F2 §3.4 的 `profiles/` / `deployment/` 下；同一 `MemoryPartitionScope`（含 `kind`）只调用一次 Memory 工厂并复用结果；`shared_across_worlds` 下两个 world 命中同一个 `{ kind: "shared", profileId }` 分区；`per_world` 下同名 `worldKey` 不会被误判为共享分区；Knowledge 工厂只调用一次；注入的 Knowledge `KnowledgeStore` 在 F2 风格 `ingest` 后能被同一后端的 `search` / `read` 读到；缺少 `ingest` / `update` 或身份错误时 `createDeploymentStores` 失败；注入的 Memory / Knowledge Provider 在 `close()` 后仍未被关闭；Knowledge 工厂抛错时 `createDeploymentStores` 失败；Memory 工厂抛错或身份错误时 Session 创建失败；两者均无资源泄漏；非法 `profileId` / `worldKey`（空串、`..`、分隔符、Windows 保留名、大小写折叠冲突）被拒绝；模型参数与 Session Brief 无法改变工厂收到的 scope。

### F1-T4 技能层接线（`skills.ts`、`grants.ts`、`access-policy.ts`）

- 把 `live-skill-composition.ts` 测试 fixture 中验证过的接线搬到生产代码。先读 `packages/core/test/fixtures/live-skill-composition.ts:1030-1183`。
- 在 core 根入口或 `@ludens/core/skill-execution`、`@ludens/core/skill-management` 补齐 composition 需要的导出。子路径已经存在，确认够用即可，不改语义。
- `grants.ts`：`SkillGrantAuthority.check` 只读 Session 的可信配置，内容包括 `allowedNamespaces`、单次调用 / 循环 / 效果预算、可撤销。撤销优先于版本固定（L3-E §6）。
- **测试 seam**：`createSessionRuntime` 的工具面（注册了哪些工具、accessPolicy 的判定）+ grant 判定表。
- 负向用例：模型参数里带 `grantRef` / `providerId` / `namespace` 时被忽略或拒绝；未在 allowlist 中的有副作用工具被拒绝。

### F1-T5 认知层接线（`cognition.ts`、`observations.ts`）

- Memory / Knowledge / World / Spatial / Cognitive，每个来源**二选一**：direct context port 或 P7 resource provider。默认：Memory、Knowledge 用 context port（按需检索）；World、Spatial、Cognitive 用 resource provider（经 `resource__query`）。把这个选择写进 ADR 0029。
- Memory / Knowledge 的 Provider 只能来自 `DeploymentStoresConfig`（默认 SQLite 或宿主注入，§2.3.1）；context port 只做 Provider 到 P3 的映射，不包含后端选择。Knowledge 的可见 domain 集合来自 `createSessionRuntime(input)` 的 `input.knowledgeDomains`（§2.4），由组合层包装，不交给后端。
- `cognitive__analyze`：`createCognitiveAnalysisPort({ scope, moduleFactories, resolveInputs })`。`moduleFactories` 只注册通用模块（economics、environment 等）。`resolveInputs` 只从 World / Memory 读取事实，不做推断。
- `learning__propose/review`：`createLearningEvidenceBridge` + memory 和 cognitive 的 evidence reader。
- **测试 seam**：组合后的 `resource__query` / `cognitive__analyze` 工具返回值（gridworld 作为数据源）。
- 用例：适配器不提供 spatial 时，spatial 种类为 unavailable 且不报错；观察 batch 冲突被保留；ingest 不触发 Run。

### F1-T6 事件与 `createSessionRuntime`

- `events.ts`：`sourcesForSession` 返回共享 source 和包装过的 normalizer（写入 `environmentBindingId`）。
- `session-runtime.ts`：按 §2.4 组装；返回 `SessionRuntimeHandle`；`SessionObserver` 汇集 hooks（`model:before/after`、`tool:batch_before/after`、`context:build_after`、`event:decision`）、唤醒观察、执行进度和观察 ingest 结果，形成一个**只读事件流**（F4 的 SSE 直接消费它）。
- `prompts.ts`：按 §2.5 实现。
- **测试 seam**：`createSessionRuntime` + `runtime.run/publishEvent/shutdown/restoreSession`（全部是 core 公开 API）。

### F1-T7 端到端测试与示例

- 测试 `test/e2e-gridworld.test.ts`：使用脚本化 ModelProvider（按预设回合返回工具调用，**只在测试中**存在），覆盖 §1 第 4 条的完整链路。
- 断言证据链：skill 返回的 `completed`、world 中观察到的变化、derived skill 的 release 状态，三者分别可查。
- 修复 `resource__query` 描述漏写 `spatial` 的问题（F0-T3 第 5 项）。
- 新增 `examples/composition/run-gridworld.ts`：真实 provider（读 `LUDENS_MODEL_BASE_URL` 等环境变量），默认不运行。
- 覆盖率达到目标，并记录在任务总结中。

---

## 4. 风险与开放问题

| 项 | 说明 | 处理 |
|---|---|---|
| 单个 Runtime 只能有一个活动 Session（`session_busy`） | 多个 Session 只能对应多个 Runtime | §2.4 的设计已经是每个 Session 一个 Runtime；共享的只有部署级存储 |
| `createFileWakeupDeliveryStore` 没有跨进程 CAS | 多进程部署会有问题 | D6 选单进程 |
| L6 Registry 文件锁是单写者 | 同一数据目录只能有一个控制面进程 | F4 启动时检测锁；以第二个实例运行时直接报错退出 |
| 撤销 / 停用 skill 不会使已生成的 execution material 失效（L6 gap 7） | 由组合层负责 | grants 在每次 base call 前重新检查（execution 已实现），并加测试 |
| Cognitive 资产 JSON 后端是 candidate | ADR 0027 推迟了生产验收 | 在文档和 UI 上标注 |
| `learning__review` 可以自审 | D5 | 通过 accessPolicy 配置 |
| Memory / Knowledge 的非 SQLite 后端 | 远程、向量等后端的原子性、可见性、取消、备份和迁移语义未在 F1 验证；工厂返回值身份需在接缝处校验，否则可能 fail-open | F1 只定义 §2.3.1 的注入接缝、身份校验和默认 SQLite 验收；替代后端自带语义声明和独立验收 |

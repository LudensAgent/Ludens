# `@ludens/minecraft-integration` 集成与接线设计

基线为 Ludens `ff027c9`、Adapter `6810933`，核对日期 2026-11-19。本文件定义待实现的私有实验宿主。宿主启动后应能连接 Minecraft Java 1.20.1，在调试模式下单步观察和执行，也能在操作员授权的目标与预算内持续由真实模型观察、选择技能、执行、核对效果和决定是否继续。两个模式共用同一个组合入口和执行通路。

## 1. 当前完成度与交付边界

| 路径 | 当前证据 | 宿主要补齐的接线 |
| --- | --- | --- |
| 安装与运行时装配 | 四个 Ludens 合同 tarball 和 Adapter 已独立安装，六个 Adapter 入口及 43 份资产已核对 | 固定同源工件，做可信预检、资产激活、启动流程和可执行包入口 |
| Minecraft 身体与 L5 感知 | 已通过 27 个实机场景，另有 1 个真实快照摄入 L5 的 E2 场景。空间、导航及其它原生能力已有各自接口和受控覆盖 | 界定当前可见事实，接实际 World/Spatial/Knowledge/Memory，并让同一个 Runtime 能在推理时查用 |
| L6 → L4 → P6 | 注册、验证、精确绑定、持久化和受控恢复已实现。三个 Base 中 `block.mine` 已有完整 L4 受控组合，`block.place`、`move.step` 还有宿主链路待跑 | 接真实 Adapter 与宿主 grant，让三个 Base 都走 MindRuntime 的执行与回执，验证取消、重复请求和顺序重启 |
| 持续运行、学习与诊断 | Core 已有 P5 唤醒、延后队列、Run hooks、L5.5/L5.6 受控接线和 P6 progress 对账 | 接真实模型、宿主运行循环、可追踪的进程生命周期与真实学习证据。完整宿主 E4、真实模型 E5、真实长操作 progress 与在线重连待验收 |

首个自主版本的游戏行为范围由**实际发布和授权的能力**决定。三项 Base 能支撑有界移动和方块操作。长距离导航、交互、容器与其它辅助操作各有原生接口，进入自主目录前需由 Adapter 提供正式绑定、成本与效果合同，再走同一个执行链和独立实机验证。这样可以先交付可运行的 Agent，再按验收过的能力扩展游戏范围。连接能力目前是 Mineflayer 的 `offline` 认证和 `respawn:false`，首版连接受控离线测试服。在线账户认证是独立 Adapter 需求。

基线见[合并验收记录](../tasks/minecraft-integration-acceptance-checklist.md)和[Adapter 迁移台账](https://github.com/LudensAgent/curio-minecraft-adapter/blob/d8235e1be52519eb916ca7a34f9ae503b232d9fb/docs/tasks/minecraft-adapter-migration.md#L2945)。合并基线 27 项 E4 覆盖的是 Adapter 路径。完整 MindRuntime 宿主使用下文自己的证据。

### 1.1 三个要先验证的跨层缺口

| 难点 | 已知事实 | 实现前要回答的问题 |
| --- | --- | --- |
| **模型能否从观察拿到可执行参数** | Adapter 的 `view.target_block` 能提供方块名称和坐标，库存观察有物品名称和数量。L5 摄入保留 JSON，但当前 Core 的 World 展示对该类型只生成 `json <schemaId>` 摘要。已知值的元数据也不带 JSON 内容。某些坐标可出现在 subject ID 中，Agent 仍可能拿不到方块名称或物品槽位内容 | 从真实可见观察投影一个有界、可读的视图，并证明它真的到达模型。选择现有呈现接缝或宿主的只读观察工具。执行前按同一 world/generation、目标、时效和预算核验。维度和感知权限由宿主绑定 |
| **一次启动能否组成一致的 Session** | Core 在会话创建中先装配并激活 Adapter/Provider，事件源又在之后订阅。Spatial 需要已就绪的 owner/epoch 和可信 Session ID。安装、知识、Registry、Runtime 没有共享事务 | 用真实首次启动和失败注入证明只开一个连接。覆盖 spawn 失败、导入到一半、重复启动和首次事件早到，验证清理、准入关闭及重试。这一步决定宿主能否可靠地运行，光有几个工厂函数不足以证明 |
| **崩溃后世界效果能否安全结算** | P6 调用的状态入口读取 L4 material。Adapter ledger 已有终态时，P6 progress 恢复可以跳过旧页，但该判断不负责结算 L4 效果。L4 现有对账埋在 `start` 路径里，可能继续已准备的操作或 Derived 的剩余步骤。Adapter 的结算写入失败时，L4 仍可能报告执行完成 | 首版证明终态可以复读，未确认操作可以停住并交给人复核，旧操作的新增派发为零。若产品要求「Adapter 已成功、L4 尚未写入时也能自动结算」，要先设计并批准独立的只对账入口或等价合同，再验收崩溃断点。严格额度还需核对 Adapter 预留和实际结算 |

第一项开工验证只跑 **一个已授权、可见的 `block.mine`**。它有最完整的既有 L4 受控证据，又会跨真正的效果边界。用隔离世界和 scripted provider 验证模型实际收到名称、整数坐标、来源和新鲜度，从已发布目录取得 exact SkillRef，并以真实观察构造输入。首例可用现有 `expectedBlock` 对上观察中的名称。原始光标 DTO 没有 `stateId`，需要校验具体方块状态时应另接合规的观测来源，并验证 SDK 读回。授权限制在测试区域内一个已确认方块、一次 `block:edit`。成功时用 Adapter 回执、operation ledger 和独立世界读回证明一次效果。再使目标失效，证明没有派发或没有副作用。脚本把坐标和方块名写死只够测执行链。

脚本模型通过后，在同一链路尽早用真实模型验证一个有界目标，再扩大到三个 Base 和跨轮运行。单场景完成后也要分别验证顺序重启和故障停置。在线换 owner 和长时 progress 牵涉各层生命周期与合同，是单独的实施项。通过这个切片才能判断模型闭环和持久恢复的实际工作量。

源码依据见[Adapter 可见快照](../../.claude/worktrees/minecraft-integration/curio-minecraft-adapter/src/perception/snapshot.ts#L555)、[Core 对 World 的呈现](../../.claude/worktrees/minecraft-integration/Ludens/packages/core/src/extensions/cognitive-resource-mapping.ts#L373)、[P6 对账](../../.claude/worktrees/minecraft-integration/Ludens/packages/core/src/execution/runtime.ts#L2505)和[L4 恢复入口](../../.claude/worktrees/minecraft-integration/Ludens/packages/execution/src/runtime.ts#L2010)。

## 2. 包、入口和依赖

建议落在 Ludens 的 `apps/minecraft-integration/`，使用私有 Node 24 ESM 应用包和独立锁文件。安装时从一个工件目录解析同一 Ludens SHA 生成的 `@ludens/core`、`@ludens/execution`、`@ludens/cognitive-resources`、`@ludens/capabilities`，再安装与之配对的 `@ludens/minecraft-adapter`。锁定精确工件 SHA-256 和兼容元数据，避免把开发机绝对路径写入提交的依赖声明。启用空间时一起锁定 `curio-minecraft-3d-memory@0.11.8` 和本机 Node ABI 可加载的 `better-sqlite3`，独立消费者实际打开数据库后再放行。安装工件来自已通过的 `contracts-final` 和 `pack` 方式。

建议先只公开一个 CLI `ludens-minecraft`，外加供受控测试调用的同一装配入口。目录按职责最少划分为 CLI、宿主装配和 Minecraft 观察／身份映射。其它代码沿用各个库的导出。未来的 `@ludens/agent` 可以从另一个游戏接入中提取已验证的通用装配，Minecraft 身份、原生事实、权限配置与测试世界继续由当前宿主持有。

```mermaid
flowchart LR
  Host["Minecraft 宿主<br/>配置、身份、权限、生命周期"] --> Core["MindRuntime<br/>Session / P3 / P5 / P6"]
  Core --> Model["ModelProvider"]
  Body["Minecraft Adapter owner"] -->|快照和已确认读回| L5["L5<br/>World / Spatial / Knowledge / Memory"]
  L5 -->|有界检索和引用| Core
  Body -->|受信任的 Session 事件绑定| Core
  Core -->|发现与解析精确 SkillRef| L6["L6 Registry / Resolver"]
  L6 -->|固定执行描述| Exec["L4 Interpreter / Material"]
  Core -->|P6 Journal / Notice / 执行交接| Exec
  Exec -->|同一 owner 的 SkillAdapterPort| Body
  Body -->|真实 SDK| MC["Minecraft Java Server"]
  Host --> Body
```

箭头表示调用和数据流。Core、L4、L5、L6 保持自己的包接口，只在宿主安装处引入 Minecraft。

## 3. 从安装到首轮 Run

按阶段记录启动结果。任何阶段失败都停止开放游戏操作，并按资源所有权清理已打开的句柄。

1. **读取配置并预检**。配置包含批准的工件/游戏版本、服务器连接、世界/存档代次、角色、数据目录、模型、权限与预算。配置入口一次验证。用 Adapter 的 `examples/consumer/preflight.ts` 作为预检实现参考，经公开 asset exports 定位 manifest/schema，校验可信 builtin、runtime digest、传递依赖、路径与全部资产。预检器和 L5 快照映射例都在 Adapter 的 `examples/consumer` 下，实施时以消费者代码进入宿主并加测试。发布工件访问只走公开导出。
2. **打开数据并激活资产**。固定一个数据目录的写入者。先检查已有 Session/Registry 数据和版本，再打开宿主拥有的 store。按 ADR 0024 的 saga 做预检、可见性隔离、Knowledge 导入、Base 注册与验证、显式发布、builtin 批准和激活。使用稳定的 mutation ID 对账重复安装。安装中断时保留已有事实并暂停激活，重启后继续按原记录对账。发放游戏 grant 是单独步骤。
3. **确定 Session 与作用域**。恢复时读取已持久化的 Session ID 与 `worldSessionId` 对应关系。首次创建时，若 Spatial 或其它 Provider 在 Core 激活前需要 Session ID，由宿主预分配并通过 `createMindRuntimeInst({generateId})` 的 `ses` 前缀交给 `createSession`，其它 ID 交由常规分配。用最终返回的 Session ID 校验各 Provider/Grant 绑定。Core 激活时 `GameAdapterPort.getResourceProviders()` 没有 Session 参数，意外用 `worldSessionId` 或常量作 Session 作用域会导致错绑。启动失败时清理 provisional 资源。
4. **连接并装配同一个身体**。用 `createMinecraftAdapter({host,port,username,version}, options)` 和预备好的 exact Base 实现创建一个 owner。配置显式 `worldIdentity`、`worldGeneration`、`operationLedger` 和 effect limits。等待 `initialize()` 实际 spawn，再通过 `readEnvironmentIdentity()` 与 `getSkillAdapterPort(binding).getEnvironment()` 核验连接。给 Core 的 `GameAdapterPort` lease 包装 `coreView`、幂等生命周期和 Provider 工厂，确保首次激活只开一个 SDK 连接。L4 使用同一 owner 的 `getSkillAdapterPort`。第一版只有一个进程、一个活动 Session。后续共享一个 owner 时，每个 Runtime 持有自己的引用计数 lease。
5. **准备感知并启动会话**。在放行模型 Run 前摄入第一份有界 `captureSnapshot()`，核对世界/角色/代次和来源，再装配 World/Spatial Provider 与 P5 路由。初次 `spawn` 可能发生在 P5 订阅前，且 Adapter source 不回放，所以用已确认 spawn 和首份快照作就绪证据。新世界调用 `createSession({worldSessionId})`。恢复调用 `restoreSession(sessionId)` 并检查 `ready`、`recovery.stages`、`issues` 和未结算执行。宿主在就绪前控制游戏事件的转发和新派发，保留恢复阶段的状态查询。首次观察或恢复不完整时保持诊断可读。

### 身份如何跨模块传递

| 字段 | 权威来源与用途 |
| --- | --- |
| `packageId=ludens.minecraft.java`、`adapterId=minecraft-mineflayer`、`gameId=minecraft`、`skillNamespace=minecraft.java` | 取批准的 manifest 并与运行时对账。L5 provider ID 和 L6 注册 provider ID 由宿主分别绑定 |
| server、存档、角色、`worldId/generation` | 来自操作员或部署配置。通过 Adapter 核对连接版本、角色、维度和当前状态。入口提供的 `host:port` 无法单独证明存档身份 |
| `worldKey`、`worldSessionId`、`ResourceBinding.executionBindingKey` | 宿主按 scope 建立并落盘。通过 `deriveExecutionBindingKey({portId,scopeId})` 连接 L4 和 Core。换世界或 generation 时换 world Session 和执行 scope |
| `environmentBindingId` | 按 ADR 0024，用 `packageId, adapterId, gameId, worldKey, worldId, generation` 加格式标记和 schemaVersion 做规范化 SHA-256。由宿主包装事件 normalizer 并写入可信标记 |
| `environmentRevision`、source epoch、owner | Adapter 当前 revision 文本由 epoch、连接状态、维度和 worldIdentity 组成。新 owner 的数值可能重复，世界代次和执行 scope 仍必须核对。P5 保留 Adapter 的 opaque source epoch 和序列，拒绝旧 owner 回调。Spatial 另按其 owner/epoch 合同对账 |

细节见 [ADR 0024](../adr/0024-l3-game-integration-and-environment-identity.md) · [L3 组合与信任合同](l3-composition-and-trust-boundary.md) · [L3 环境、观察与事件合同](l3-environment-observation-event-contract.md)。

## 4. 各模块实际接线

### 4.1 观察与信息资源

| 模块 | 实现接口与接入位置 | 入口完成条件 |
| --- | --- | --- |
| L3 → L5 World | `captureSnapshot` → 宿主以 `mapMinecraftSnapshotToBatches` / `ingestMinecraftSnapshot` 为参考作验证与投影 → `createWorldModelProvider` + `createSqliteWorldStore` → Core `createWorldStateResourceProvider` | 注入已批准的 `trustedSourceIds`、时效策略、可信 scope 和摄入时间。启动、Run 前和相关状态变化后作有界观察。未加载、遮挡、离线和过期事实保留各自证据状态。事件用于唤醒或提示重新观察 |
| L5 Spatial | spawn 后 `createMinecraftSpatialMemory`，输入同一 world/generation、实际 Session ID、owner 和 epoch → `createSpatialFactsBridge` → `createSpatialCognitionProvider` → Core `createSpatialResourceProvider` | 仅摄入已看到的 snapshot、明确容器锚点、可验证的动作读回。L4 报告经 World 投影时保持 `reported`。宿主如需空间更新，可在端口已有执行后做独立读回，或接经确认的 receipt。原生动作只派发一次 |
| L5 Knowledge | 已通过预检的 Java 1.20.1 资产 → Adapter `createKnowledgeAssetPlan` / `applyKnowledgeAssetPlan` → `createSqliteKnowledgeProvider` → Core `createKnowledgeContextPort` | 支持已有 P3 发现与精确检索。普通百科按 scope/版本过滤。Base 手册从可信 binding 生成，按 exact revision 读回。通用 L5 Knowledge → P7 的适配仍缺，若要让 Agent 自主搜索/精读，在宿主提供由同一权威 provider 支持的窄桥接并验证授权、分页和引用。所选 P3 source 只从一个通路取得内容 |
| L5 Memory 与认知 | `createSqliteMemoryProvider` → Core `createMemoryContextPort` 或选定 P7 接线。L5.5/L5.6 以 `createCognitiveAnalysisPort`、`createCognitiveTools`、`createCognitiveLearningService`、`createLearningEvidenceBridge` 和 `createLearningTools` 装配 | 宿主实现真实证据 reader、作用域与模块配置。分析与计划给 Agent 使用。学习从已确认的执行、观察和来源引用提出候选，只有可信评审授权后才能应用。真实学习 I-13 按独立用例签收 |
| Core P3/P7 与 F5 | `context.ports`、`adapter.generalProviders`、lease 的 `getResourceProviders()`、`contextState` | 同类 P3 使用单一 producer。给模型短期只放位置、必要状态、当前任务和来源引用，知识、长记忆和档案按需搜索及精确读取。大结果走 F5 工作区与 Reader，稳定系统提示保持不变 |

Adapter 的 `readBlocks` 用于受信任的局部效果读回。Agent 的感知来自有界可见快照或明确授权的传感接口。宿主发起的 Run 可以先做有界采样。P5 唤醒由 Core 内部发起，因此需要在相关事件进入 P5 前摄入事实，或让实际 World Provider 在受限查询时读取新快照。观察回调是异步诊断接口，不能作为保证先于模型的刷新屏障。P8 研究子代理按既有隔离权限配置，当前委派 P3 的空间自动检索仍有缺口，已授权的显式 P7 查询可单独验证。

### 4.2 Base 资产、权限与执行

1. 从批准的 Adapter assets 读取三个 Base 声明和对应合同。使用 `parseMinecraftBaseDeclaration`、`createMinecraftBaseContractResolver`、`planMinecraftBaseRegistrations` / `applyMinecraftBaseRegistrations`。以真实验证结果调用 `recordMinecraftBaseValidation`，由被授权主体单独调用 `registry.publish`。停用、撤销和升级保留旧 exact Ref 与来源记录。
2. 以 `registry.getExact` 读取发布对应的注册，按 README 可用晚绑定的动作视图构造 `createMinecraftBaseTemplates`，当前只转发 `mineCell/placeCell/moveStep`。调用 `planMinecraftBaseBindings({providerId,declarations,registrations,templates})` 和 `createMinecraftBaseImplementations`。注册五字段身份须一致，动作视图只在 owner 就绪后可用。用 `planMinecraftBaseManuals` 投影手册，通过明确的知识 ingestion 按 exact revision 更新。
3. 使用 `createSkillDiscovery` 和 `createSkillCapabilityProvider` 让已激活的能力可发现。用 `createSkillResolver` 注入真实 Registry、可信读取上下文和合同解析器。`environmentFor` 为每次请求构造 `TrustedResolveEnvironment`，包含实际游戏版本、环境 revision、精确实施目录视图、grant ref、命名空间和预算。模型工具只传确切 SkillRef 与输入，目标由 Agent 显式选择。
4. `SkillGrantAuthority.check` 在可信宿主查实际 Session、根 SkillRef、命名空间、绑定、implementation、输入和效果预算。P2 工具访问、L6 发布、L4 grant 分别判定。严格效果控制时，在授权和 Adapter ledger 配置对应限额。挖掘消耗一个 `block:edit`，放置另有精确 `item:<item>`，步进没有方块或库存效果。真实读回用于结算，Adapter 不支持严格预留时 L4 用 `estimated` 标注。旧 L4 material 的执行不回查 L6 注册，所以撤销仍需经宿主 grant／实现目录对现存 dispatch 生效。
5. `createSkillExecutionRuntime({store:materialStore})` 加同一 Adapter 的 `createSkillExecutionPort`。Core 构造自己的 P6 Runtime，只有接到其 P6 实例时才创建 `createSkillExecutionTools`。P6 处理 `skill__execute/status/cancel/result` 的执行交接、Journal 与 Notice，L4 保存 material 和 operationId，Adapter ledger 写入派发事实和读回。Derived 走同一固定描述解释器。使用 L6 Registry 的 validated/trial/publish 过程，保留候选、验证、试运行与发布的独立权限。

下面是装配骨架。各变量是宿主按以上步骤准备好的真实实例，代码展示单一路径与选项位置。

```ts
const l4 = createSkillExecutionRuntime({ store: materialStore });
const port = createSkillExecutionPort({
  runtime: l4,
  materialStore,
  adapter: skillPort,
  grantAuthority,
});

const runtime = createMindRuntimeInst({
  model,
  storage: sessionStorage,
  prompts,
  profiles,
  adapter: { adapter: adapterLease, binding: resourceBinding, principalKey },
  context: { ports: directContextPorts },
  events: {
    sourcesForSession,
    wakeupDelivery,
    onWakeupRunFinished,
    onEventDiagnostic,
  },
  execution: {
    journal,
    port,
    tools: (p6) =>
      createSkillExecutionTools({
        execution: p6,
        runtime: l4,
        materialStore,
        adapter: skillPort,
        resolve: resolver,
        environmentFor,
      }),
  },
  tools: { accessPolicy },
  observability: { hooks, metrics },
});
```

启用渐进披露时，将实际注册的工具及帮助关联到 `toolPackages`。Bootstrap 可调用发现与读取。模型完成加载后，执行工具在下一次模型调用可见，仍通过上述授权。当前三个 Base 的输出来自真实回执，但它们没有普通 progress reporter。若完整宿主要交付可取消的长操作和流式进度，为某一个明确获准、有真实分段效果的 Base 做实现与合同，E4 验证它的进度、取消和回放。

## 5. 自主运行与调试共用入口

采用同一个装配函数，CLI 决定模型、操作入口和是否主动调度定时 Run。以下命令名为宿主的拟定接口，随实现一起交付。

| 命令 | 具体职责 |
| --- | --- |
| `ludens-minecraft doctor --config …` | 检查工件、配置、模型引用、SQLite/native、数据目录和资源可用性。默认本地静态检查。需要实际连接、模型请求或产生费用时使用明确的操作选项 |
| `ludens-minecraft debug --config …` | 同一宿主上按指令发起单轮 `runtime.run`，逐项查看当前观察、候选 Skill、P6 结果和证据。使用脚本模型可做确定性复现，或用真实模型单步调试。调试入口只用同一会话与 grant；只读诊断与游戏派发分开 |
| `ludens-minecraft run --config …` | 接真实 `ModelProvider`，例如现有 `createOpenAiCompatibleProvider` 或 `createDeepSeekProvider`，由 `buildReasoningProfiles` 配置实际模型与预算。加载操作员授权的目标/运行范围后启动同一 Runtime，并进入受界的事件循环 |

当前 MindRuntime 使用自己装配的 P5 唤醒策略，公开 `events` 选项未提供通用唤醒开关。首版 debug 打开人工 Run、状态读取和脚本模型，停用宿主主动调度，并在同一控制台显示现有 P5 唤醒。若要加「每次唤醒都由操作员逐个放行」的严格断点，先设计明确且可测试的唤醒准入接缝，覆盖 Adapter 事件与 P6 Notice，再按公共接口变更流程批准。

### Run 循环

1. 首轮接收操作员的自然语言目标，调用 `runtime.run({sessionId,trigger:{type:"user_input",content}})`。宿主提供授权范围、可见事实和已注册能力。后续行动、工具选择和是否继续由 Agent 决定。
2. `events.sourcesForSession` 返回借入的 `{source,normalizer,environmentBindingId}`。从 owner 的 `eventSource` 及 `createEventNormalizer(sessionId)` 构造，核对 Session/source 后加盖可信 binding。相同 source 只走这一条 P5 路径。Core 决定事件是否入队、合并、唤醒或产生诊断。
3. `external_handoff` 代表 P6 接管一项外部执行，此时宿主等实际效果证据。复用 P6 Journal/Notice 到 P5 的路径，必要时通过 `deliverPendingNotices` 处理持久化交付。一个事实只生成一种触发来源，避免另外构造同一终态 Run。
4. 用户直接发起的 Run 完成后，以及 `onWakeupRunFinished` 提示唤醒 Run 结束后，由宿主在锁之外申请一次有界 drain。查看 `getSessionStatus().activeRun/openExecutionIds` 与 `getPendingEventCount`，在空闲时调用 `processPendingEvents`。观察回调尽快返回。受冷却、耗时、队列或预算限制而继续延后时，等下一次允许的触发。只有一个 drain/tick 所有者。
5. 若业务需要无事件时继续思考，增加显式启用的低频 `scheduled` Run，记录原因，并服从同一 Session、成本、权限和冷却限制。调度只给 Agent 一次思考机会。暂停、权限撤回、目标终止或发生未知外部效果时按状态门禁等待实际证据。宿主不预写玩法顺序、自动复活、补给、救援或换目标。

### 操作员命令与证据

- `status` 聚合 Session、当前 Run、队列、在线状态、最后可信快照和 open executions。`inspect <id>` 从相应 owner 读 Journal、物料和操作证据。保留 `sessionId → turnId/runId → toolCallId → executionId → materialRef/operationId`，附 world/generation、grant 和报告来源。
- `interrupt` 走 `interruptRun`，作用于本地 Run。`cancel` 走同一 P6 授权入口，例如已接线的 `skill__cancel`，作用于指定外部 execution。交互显示取消已请求、确认、未知等真实状态。
- `pause` 先关闭新 Run 接纳，等或中断已活动 Run，再做 `suspendSession`。`resume` 通过恢复路径核对身份与当前事实。`setNextRunMode` 使用 Core 已合并的下一轮选择与顺序语义。
- 用 `createHookManager`、`createMetricsCollector` 和 P5/Adapter 诊断记录结构化事件与可读状态。报告实际模型调用、模型/版本、token、缓存、预算、错误、网络滞后和原生控制释放。日志与快照脱敏，不输出凭据。分开呈现受理、执行开始、终态、观察到的效果和目标达成判断。

## 6. 持久化、重启与在线重连

| 状态 | 推荐实际实现 | 归属 |
| --- | --- | --- |
| Session、会话记录与 checkpoint | `createFileSessionStorage({dataDir})`，宿主先 `init`，后 `close` | Core P1 语义，宿主持有 store |
| 唤醒交付与 F5 工作区 | `createFileWakeupDeliveryStore`、`createFileWorkingContextPersistence` 配 `createWorkingContextStore` | Core P5/F5。原始实时事件队列仍可能在进程退出时丢失 |
| Skill 版本、注册和验证 | `createFileRegistryStore({filePath})` + `createSkillRegistry` | L6 |
| 解释器材料、执行状态与效果 | `createFileExecutionMaterialStore`、`createFileExecutionJournal`、Adapter `operationLedger.directory/namespace` 分别持有 | L4、Core P6、Adapter 各自拥有其记录 |
| 领域事实和长期信息 | L5 SQLite World/Knowledge/Memory、Spatial backend、`createJsonFileCognitiveAssetStorage` | L5/Adapter 按数据种类持有，宿主按 world/generation 分区 |
| 安装、环境绑定、权限与所有权 | 宿主的小型部署记录，保存工件摘要、Session locator、可信身份、批准与配置版本 | 宿主。保存必要引用与配置，模型密钥由环境注入 |

**顺序重启先交付。** 旧进程完全退出后，用固定数据目录、同一可信 world/角色/generation 和原 Session ID 创建新 owner。先做状态读取、重新观察与终态对账，然后检查 `restoreSession().ready`。Core 恢复先读 L4 material 状态，再对仍需要恢复的 operation 按终态检查与已持久水位读 Adapter progress。P6 回放可识别 Adapter 的已知终态，效果结算仍由 L4 负责。恢复阶段运行状态读取和受控对账，禁止盲调 L4 `start`。缺证据保持 unknown/parked，请求与效果保留原 ID。已派发的 operation 不得重跑。若要恢复已确认、但仍有后续步骤的 Derived，由已授权入口交给 L4 按原材料、权限、预算和路径判断，并单独验收。

**在线同世界重连是独立的宿主交付。** 现有 Adapter owner 进入 ended 后不可再次初始化。先暂停新派发，再按 L4/P6 处置活动工作；断开期间保留未知状态。宿主需要稳定的 lease、source 与执行视图才能切换到新 owner，先验证同一世界与角色，再使用 suspend/restore 接回同一会话。切换需验证旧 owner 回调被隔离、P5 实际接纳新的 opaque source epoch、空间视图同步在当前 owner 下重开或重新绑定、旧执行按原 ID 查询。当前实现缺少这一组宿主协调器。重连未接好时，进入可诊断的暂停，并使用已验收的顺序重启路径恢复。

**世界或 generation 变化**重新创建 Runtime、lease、`worldSessionId` 和执行 scope，空间数据库按代次分开。历史事实保留可读对账引用，新的在线世界先重新观察。进程级 fencing 第一版以单写入者和顺序重启为范围。内存 lease 只覆盖同进程生命期，多进程同时写一个数据目录需要另有可信排他机制及验证。

关闭时先停定时器与新派发，再调用 Runtime `shutdown`，检查 `CleanupReport`、未结算 execution 与 `progressIngress.whenSettled`。清理或进度落盘仍未结束时，宿主保持相关 store 可用，随后按 owner 关连接和数据库。模型过程停止、外部执行终止和游戏效果分别保留证据。

## 7. 实施顺序与完成准则

| 实施批次 | 主要工作 | 自动验收 |
| --- | --- | --- |
| **安装与调试壳** | 固定工件、预检、配置、单宿主生命周期、Session 装配、doctor/status | 在独立安装目录编译运行。坏包、错版本、坏身份在派发前失败。scripted provider 能通过同一公开 Runtime 跑一轮 |
| **首条真实闭环** | 先接一个 `block.mine`，把可见观察投影、精确技能发现、授权、L4/P6 和游戏读回串起来 | 同一宿主用 scripted provider 对实际入模数据做断言，再连真实 Java 1.20.1。证明一次合法触发只产生一次编辑，旧目标或越权请求副作用为零，原 operation 可查。用同一场景早测真实模型单步 |
| **扩展三项 Base** | 接通 `block.place` 所需的 slot/item/support/face，以及 `move.step` 的有界控制与读回。补取消、旧 revision 与重复提交 | 实际入模内容足以组装三个 Base 的参数。受控 transport 与真实 Java 1.20.1 分别验收，核对世界前后、消费、控制释放与 Notice |
| **持久与恢复** | 文件 store、终态先行对账、宿主暂停/恢复、逐步补在线重连 | 在独立 OS 进程测试已派发未回执、已有终态未结算等断点。旧操作新增 invoke 为 0，失败和未知保持可读。实机验证断开与状态恢复。另测真正报告进度的操作、环境 fence、分页和长执行回放 |
| **自主 Run** | 接真实模型、P5 唤醒、单一有界 drain、预算与停止条件、调试证据 | 真实模型从可见环境独立选择或拒绝能力，在初始目标后跨至少两轮用已观察效果决定下一步或停止，操作员无需逐轮下动作命令。确认模型使用量、计划、工具、批准与世界读回。目标超界时停在权限或能力缺口 |
| **扩大能力与认知** | 实际需要的导航等原生能力正式绑定，真实认知、学习与可选隔离 P8 | 能力逐项验证装配、物理效果、授权与恢复；L5.6 I-13 从真实证据到审批后应用、重启重用，保留能力表和 E4/E5 各项证据 |

发出完整集成候选前，在同一对工件上留下独立安装、宿主受控组合、独立进程恢复、真实游戏 E4、真实模型 E5 的可追溯结果。按配置列出实际可用能力与阻塞项。人工验收保持三步：启动并看到可信观察、下一个有界任务并核对游戏效果、重启确认旧动作没有再执行。见[简明验收记录](../tasks/minecraft-integration-acceptance-checklist.md)。

包与安装合同见 [L3 Game Integration Package](l3-game-integration-package-spec.md) 和 [L5 Knowledge 组合](l5-knowledge-backend-and-provider-composition.md)。Core 公共入口及所有权见 [MindRuntime 运行与接入指南](https://github.com/LudensAgent/Ludens/blob/ff027c900369ab23934c7e7bc052d0ab269a0d85/docs/runtime/mind-runtime.md)。受控接线可参考[候选 Core fixture](../../.claude/worktrees/minecraft-integration/Ludens/packages/core/test/fixtures/live-skill-composition.ts)、[L5.6 组合用例](../../.claude/worktrees/minecraft-integration/Ludens/packages/core/test/runtime/l5-6-composition.test.ts)和[候选 Adapter README](../../.claude/worktrees/minecraft-integration/curio-minecraft-adapter/README.md)。这些入口提供合同与测试参考，宿主应替换其中的测试模型、假传输和宽松授权。

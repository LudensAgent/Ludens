# L3-E — Composition & Trust Boundary

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-E 交付物；主体三轴 PASS；Final Supplement S1 三轴 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `b7c8efe`（L3-A～G 冻结后；补充核对；源码未变） |
| 证据等级 | E0（组合/信任设计）；无生产 composition root、无真实 Adapter |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |

> **一句话**：Application Composition 是唯一装配者；它拥有 store、
> Adapter 连接与可信配置。Package Loader 只做校验与安装计划；安装不是
> 授权，激活不是执行；Runtime/L6/L5/L4 都不新增第二套组件。

---

## 0. 范围

### 0.1 本文件冻结

- Application Composition 的唯一职责与调用图；
- Package Loader 的职责与非职责；
- Knowledge ingestion、L6 注册/验证/发布、Adapter 激活的事务边界与
  失败回滚；
- Adapter runtime 的创建、共享与生命周期；
- Core extension/provider/event/execution 的接线；
- borrowed / owned 与 shutdown 顺序；
- grant authority 与 package 元数据的分离；
- 旧 `GameAdapterPort.getExecutionPort()` 的处置；
- 是否需要共享合同包；
- 禁止重复 Runtime/Registry/Event Bus/ResourceService。

### 0.2 本文件不冻结

- Package Loader 实现；
- 真实 Adapter/游戏连接；
- 外部包签名/沙箱；
- L4-CG / L6.6-B 的具体实现；
- L5.4–L5.6；
- 跨进程恢复。

---

## 1. 唯一组合入口

```text
Application Composition (trusted, one per deployment)
  ├── owns L5 stores / providers
  ├── owns L6 Registry store + Registry
  ├── owns L4 material store + SkillExecutionRuntime
  ├── owns P6 ExecutionJournal
  ├── owns Game Adapter host + SDK connection(s)
  ├── owns per-Runtime Adapter lease(s)
  ├── constructs Package Loader + install plan
  └── createMindRuntimeInst
        ├── P1 Session/Run/AgentLoop
        ├── P2 ToolRegistry/Dispatcher + policy
        ├── P7 GameExtensionRegistry / ResourceService
        ├── P6 ExecutionRuntime / Notice
        │     └── Journal injected via context.execution.journal
        └── P5 EventManager / per-Session bindings
```

规则（Frozen）：

1. `createMindRuntimeInst` 是唯一 Runtime 工厂
   （`packages/core/src/runtime/runtime.ts:2452`）；不得新建 Runtime
   Host、第二 AgentLoop 或第二 Session 系统。
2. `createSkillRegistry` 是唯一 Skill 资产 Registry
   （`packages/capabilities/src/registry/registry.ts:995`）；不得新建
   第二 Registry。
3. `createExecutionRuntime`（Core P6，
   `packages/core/src/execution/runtime.ts:220`）是唯一外部 execution
   交接/Journal/Notice 权威；不得新建第二 Journal/P6 状态机。
4. `createSkillExecutionRuntime`（L4，
   `packages/execution/src/runtime.ts:475`）是唯一 IR
   解释/通用执行器；不得新建第二 Interpreter。
5. `createSessionEventBinding`
   （`packages/core/src/events/source-binding.ts:154`）是 Adapter
   事件进入 P5 的唯一 per-Session binding；不得新建第二 Event Bus。
6. `GameExtensionRegistry` / P7 `ResourceService` 是唯一扩展资源
   投影；不得新建第二 ResourceService。
7. 同一 source 只接入一条 ingress；同一 execution 只使用一个
   ExecutionPort。

---

## 2. Package Loader

### 2.1 职责

Package Loader 是**组合层的可信安装代码**，不是 Runtime 扩展、不是
游戏 Adapter、也不是 Registry。

输入：

- Package manifest 字节/路径；
- 可信组合配置：`providerId` 映射、允许的 adapter runtime allowlist、
  安装 actor/权限、当前已安装 package 集合、当前 L6 catalog revision。

必须完成：

1. 解析并校验 `format` / `manifestSchemaVersion` / `packageId` /
   `packageVersion`；
2. 校验 `game`、`skillNamespace`、`adapter` 身份；
3. 校验依赖集合、版本条件、依赖环；
4. 校验所有路径为包内 ASCII 相对路径，拒绝 `..`/绝对路径/反斜杠/
   symlink 逃逸；
5. 校验 `integrity.files` 覆盖所有被引用资产且 digest 匹配；
6. 校验 Knowledge/Contract/Skill/Observation/Event 资产结构与引用；
7. 校验 Base Skill `definition` 与 package 清单、contract refs、
   implementation binding 一致；
8. 校验 adapter runtime 在可信 allowlist 中；
9. 生成有序 install plan 与安装记录（不执行）。

### 2.2 非职责（Frozen）

Package Loader **不得**：

- 授予 grant/权限；
- 执行 Skill / 启动 Run / 创建 Session；
- 从 manifest 路径动态 `import`/`eval` 代码；
- 运行时 `npm install` 或下载可执行包；
- 分配 `SkillRef`/`contentHash`/`registrationId`/Knowledge revision；
- 创建第二 Registry、Knowledge DB、Event Bus 或 ResourceService；
- 覆盖已有注册/文档；
- 把安装成功写成“目标完成”或“Agent 已学会”。

---

## 3. 安装 saga

安装**不是**跨 L5/L6/Core 的单一事务。它是显式步骤 + 每步幂等 +
失败停止；不得声称原子回滚。

### 3.1 步骤

1. **独占安装窗口**：composition 维护**部署级准入闸门**，在安装期间
   拒绝/串行化所有 Session 的 `run`、工具入口和查询入口。该闸门是
   composition 自己的调用策略，不是 Core 注入的 guard：
   `ExtensionLifecycleGuard` 在 `createMindRuntimeInst` 内部创建
   （`runtime.ts:3502`），不是可注入选项（`runtime/types.ts:377`–
   `:436`）；composition 不能依赖它做部署级暂停。安装前必须等待
   活动 Run 结束或显式中止；`suspendSession` 不释放/重建 Session
   组合，不能当作 provider 替换机制。若未来需要调用方注入 guard，
   属于 Core API 变更，Deferred。
2. **完整预校验**：§2.1 全部检查；此阶段不写任何 store。
3. **可见性隔离**：composition 构造一个**稳定身份的委派
   `CapabilityProvider`**（固定 `id`/`kind`/`scope`），内部持有一个
   当前 `SkillDiscovery`。Agent 面向的 discovery 必须在构造时显式
   传入 `RegistryContext.readableNamespaces` 允许列表
   （`registry/types.ts:342`；`discovery.ts:638` 会深冻结并捕获该
   上下文；省略等于不限制，fail-open）。安装期间构造一个排除目标
   `skillNamespace` 的新 discovery，**原子替换**委派 provider 的内部
   引用；旧 discovery 只读、无 close hook，等在途调用结束后丢弃。
   该包的 Base Skill 在激活前不得被 Agent 发现/执行。不得依赖
   “修改一个可变过滤器”——该字段没有运行时更新路径；也不得依赖
   替换 `generalProviders`（构造期输入，注册后不可替换）。
4. **Knowledge ingestion**：按 L3-B §5.2 调用 L5.2 `ingest`/`update`。
   静态文档可能在激活前即可被查询；这是 L5 现有可见性限制（§3.4）。
5. **L6 Base 注册/验证/发布**：
   - 先按精确 ref 读取现有注册；一致则跳过，不一致 fail closed；
   - `registerBase` → `createSkillValidator` → `recordValidation`；
   - 发布策略要求时 `publish`；
   - 所有 mutation 使用组合层生成的 `mutationId`/`expectedRevision`。
6. **Adapter runtime 验证**：在激活前立即复核
   packageId/packageVersion/adapterId/runtimeVersion/artifact digest
   与 allowlist（最终 TOCTOU 检查）；不通过 → 停止。
7. **Composition 激活**：Application Composition 为每个 Runtime 构造
   一个 Adapter **lease**（实现 `GameAdapterPort`，背后是共享 host），
   并用它创建 Runtime/Session；Core `createMindRuntimeInst` 在
   Session 组合中注册/激活 lease 及其 providers/tools，并注入
   `execution.port`/event source/grant。Loader 不创建第二
   `GameExtensionRegistry`，也不直接注册 provider/tool。`initialize`
   失败时 Core 调用 lease 的 `shutdown`（只释放 lease，不关闭 host）；
   shutdown 成功记录在 `shutDownAdapters`，shutdown 失败才进入
   pending cleanup/`retryCleanup`（`adapter-registry.ts:782`–`:799`、
   `:947`–`:962`）。
8. **可见性提交**：只有在 Runtime/Session 组合成功后，才构造包含该
   `skillNamespace` 的新 discovery 并**原子替换委派 provider 的内部
   引用**；旧 discovery 丢弃；按操作者既有配置刷新 grant authority/
   工具策略（安装本身不授予任何 grant，只是让已有授权配置对新 Skill
   生效）；开始/重连 per-Session event binding（带 trusted
   `environmentBindingId`）；创建/恢复 Session。
9. **记录**：Loader 以数据形式返回安装结果、实际执行步骤、失败项、
   证据引用；Application Composition 负责持久化到自己的运维记录。
   Loader 不拥有 installed-package ledger，也不把它写进 L5/L6 领域
   store。

### 3.2 幂等

| 步骤 | 幂等依据 |
|---|---|
| Knowledge ingest/update | `canonicalId` + L5 contentHash/parser/metadata revision |
| `registerBase` | 精确 ref 预读；相同声明跳过；不同声明 fail closed |
| `recordValidation` | `(actorId, mutationId)` + payload fingerprint；证据绑定 exact contentHash |
| `publish` | `(actorId, mutationId)` + expectedRevision；passed validation 绑定内容 |
| provider/tool 注册 | 重复 ID 被拒绝；安装计划先检查 |
| Adapter initialize | host 只在第一个 lease 时 initialize；每个 Session composition 的 lease initialize 必须幂等；失败后由 lifecycle 清理 |
| event binding | 每 Session 独立；重连不重复注册监听器 |

### 3.3 失败与回滚

- **预校验失败**：无写入；直接拒绝。
- **Knowledge 写入后失败**：文档保留；不自动删除。重试同一 plan
  继续；或显式重新 ingest 旧内容（产生新 revision），不得删除历史。
- **L6 部分注册后失败**：注册保留为事实；Agent 读取范围仍隔离；
  不激活 Adapter。重试同一 plan；或通过 L6 `disable`/
  `revokeRegistration` 显式撤回本安装创建的注册（记录 lifecycle）。
- **Adapter initialize/激活失败**：Core 调用 lease 的 `shutdown`
  （只释放 lease）；providers/tools 回滚；不创建/恢复 Session；
  `retryCleanup` 处理遗留清理。该 Runtime 视为失败；重试必须重建
  Runtime，不能在同一 Runtime 内换 lease。
- **激活后启动 Session 失败**：dispose 已建 binding；按需 shutdown
  Adapter；记录失败；不得把部分 Session 当作成功安装。
- **不得**：删除其他贡献者/其他安装的注册或文档；用 `git`/文件系统
  级回滚冒充领域回滚；把部分安装写成完整安装。

### 3.4 可见性与授权边界

- 安装 ≠ 授予执行权限。即使 Skill 已注册/发布，Agent 仍需可信
  `SkillGrantAuthority` 与 P2 工具策略。
- 激活前，Agent 面向的 discovery/capability provider 不能包含该
  namespace；授权表不得包含该包 Skill。实现方式是替换**委派
  provider 内部的 discovery 引用**，不是修改不可变上下文，也不是
  替换 `generalProviders`（构造期输入）。
- `readableNamespaces` 对 Agent 面向的 discovery 必须显式提供；
  省略等于不限制。L3 组合政策要求 fail closed：未显式配置读取
  范围 → 不构建 Agent discovery provider。
- 激活提交 = 构造包含该 namespace 的新 discovery，原子替换委派
  provider 的内部引用；旧 discovery 等在途调用结束后丢弃。委派
  provider 的 `id`/`kind`/`scope` 保持不变，因此注册/路由不变。
- discovery cursor 的 `accessDigest` 包含 `readableNamespaces`
  （`discovery/cursor.ts:77`–`:93`），catalog fingerprint 由可见
  授权条目计算（`:98`）；读取范围变化会使旧游标 fail closed，不会
  跨范围复用分页。
- 安装窗口的暂停由 composition 的部署级准入闸门提供，不是 Core
  注入的 `ExtensionLifecycleGuard`。
- Knowledge 没有 namespace/授权可见性：静态文档可能在激活前被 L5
  provider 检索到。这是当前 L5 合同的限制，必须记录；不得声称
  “安装完全原子可见”。动态世界事实不得在激活前写入。
- 安装窗口结束后，Agent 才能看到/调用新包；失败安装不得留下可见但
  不可用的 Skill。

---

## 4. Adapter runtime 创建与共享

- Application Composition 创建 Adapter **host** 并显式声明 SDK
  connection 的所有权：**borrowed**（composition 创建/持有，host
  shutdown 不得关闭）或 **owned**（host 自己创建，最后一个 lease
  释放时关闭）。默认 borrowed；不得同一连接双重 close。
- 每个 Runtime 接收一个实现 `GameAdapterPort` 的 **Adapter lease**；
  Runtime 只看到 lease，不看到 host。`createMindRuntimeInst` 不在
  构造时激活 Adapter；激活发生在 per-Session composition
  （`runtime.ts:1747`–`:1772`）。一个 Runtime 同时只有一个活动
  Session composition（第二个 `createSession` 抛 `session_busy`，
  `runtime.ts:4372`），所以多 Session 共享必须通过多个 Runtime +
  多个 lease 实现。
- lease 的 `initialize`/`shutdown` 必须 ref-count：第一个 lease
  initialize host；每个 lease shutdown 只释放自己的引用；最后一个
  lease 释放时 host 才关闭 owned connection/缓存。Session 关闭会
  调用传入的 `shutdown`（`runtime.ts:2363`–`:2369`），所以传入裸
  host 会关闭共享连接——必须传 lease。
- 同一 Runtime 的顺序 Session 会重新 activate 同一个 lease：
  `initialize` 再次调用时必须幂等。若 host 已因 refcount 归零而关闭
  owned connection，后续 lease 的 `initialize` 必须重新打开连接或
  fail closed；不得假装 host 仍可用。host 仍打开时则复用。
- 若 composition 不实现 lease/ref-count，则一 Runtime 一 Adapter
  实例，且不得跨 Runtime 共享同一个 Adapter 对象。
- 一个 host 可以管理多个显式 connection（L3-D §7.1.1）；v1 推荐
  一个 connection/environment，多个 connection 的池化实现 Deferred。
- Adapter runtime 模块由构建系统静态解析；不从 package 路径动态
  import。
- 一个组合对同一 `(packageId, adapter host)` 只激活一个 package
  version；旧注册保留在 L6，不删除。
- Adapter 不创建 P6 ExecutionPort；组合层使用
  `createSkillExecutionPort`（§5.4）。

### 4.1 双接口视图（GameAdapterPort + SkillAdapterPort）

一个 Adapter Host 同时支撑 Core 与 L4 的两套窄接口，但**不是**一个
巨型接口，也不要求是同一个 TypeScript 对象：

```text
Application Composition
  │ owns
  ▼
Game Adapter Host
  ├── Game Environment（权威环境观察）
  ├── Base Implementation Catalog（不可变 identity 条目）
  ├── Operation Ledger
  ├── Observation Cache
  ├── Shared Event Source
  └── SDK Connection(s)
        │
        ▼
   Adapter Lease（per Runtime，ref-counted）
        ├── GameAdapterPort view
        │     ├── manifest / Core metadata
        │     ├── tool/resource providers
        │     ├── initial context（advisory）
        │     └── lease lifecycle facade
        └── SkillAdapterPort view
              ├── binding
              ├── getEnvironment
              ├── getBaseImplementation
              ├── validate
              ├── getOperationStatus
              └── reserveEffect / settleEffect
```

冻结规则：

1. Host 拥有 connection、environment、catalog、ledger、cache 与共享
   source；两个 facade 必须引用同一 Host 的状态。
2. 两个 facade 可以分离实现，但不得分别创建 connection、ledger 或
   EventSource；不得出现两个环境快照来源。
3. Composition 把 `GameAdapterPort` view 交给
   `createMindRuntimeInst`，把 `SkillAdapterPort` view 交给 L4
   runtime/bridge/material 组合。
4. Session Event Binding 仍由 Core P5 为每个 Session 创建，不属于
   Host/Lease；Lease 只向 `sourcesForSession` 提供共享 source 数据，
   不实现 `getEventSource` getter（见规则 9）。
5. P6 `ExecutionPort` 只由 Core composition 通过
   `createSkillExecutionPort` 创建；Adapter 不创建第二个。
6. 新 L3 Adapter 不实现 `GameAdapterPort.getExecutionPort()`；旧
   fallback 仅保留兼容（§9）。
7. 关闭 Lease 只释放引用；只有 Host owner 关闭底层 connection；
   重复关闭由 ref-count/幂等处理。
8. **Lease 与 connection 的绑定**：v1 每个 Lease 绑定恰好一个
   connection/environment；Lease 由 composition 分配的内部 lease
   identity 标识，并携带该 connection 的 `ResourceBinding` /
   `environmentBindingId`。多 connection 池化未启用；若未来启用，
   Lease 必须显式携带 connectionId 与环境身份，不能靠 Host 当前
   连接猜测。
9. **Lease 不得暴露 `getEventSource`**：Runtime 会无条件读取
   `extensions.getEventSource()` 并同时接入
   `events.sourcesForSession`；若 Lease 实现 getter 又使用
   sourcesForSession，会产生双重 ingress。新 Lease 只提供
   `sourcesForSession` 所需的数据，不实现 `getEventSource`。
10. **source 对象稳定**：同一共享 source 对象在已有 binding 下不能
    被替换；Host 在 reconnect 前原地更新
    `capabilities.sourceEpoch`。替换对象会让旧 binding 冻结旧
    epoch。

### 4.2 S1 审计回答（当前合同可表达）

| 问题 | 冻结答案 |
|---|---|
| `GameAdapterPort` 哪些属于 Host/Lease？ | Host 拥有底层状态；Lease 暴露 manifest、providers、initial context、供 `sourcesForSession` 使用的 source 数据、lifecycle facade；不实现 `getEventSource`。`getExecutionPort` 为旧兼容，新包不使用 |
| `initialize`/`shutdown` 是 Host 还是 Lease？ | Lease 生命周期 facade；Host 初始化/关闭由 lease ref-count 驱动，只有最后一个 lease 释放时关闭 owned connection |
| 多 `MindRuntimeInst` 能否共享 Host？ | 可以；每个 Runtime 一个 Lease；Core 一个 Runtime 只有一个活动 Session |
| 一个 Host 能否管理多个 connection？ | 可以；v1 每个 Lease 绑定一个 connection/environment，池化 Deferred |
| `SkillAdapterPort.binding` 与 `manifest` 如何关联？ | `binding.portId/scopeId` 是 L4 执行 binding；`manifest.adapterId/gameId/extensionVersion` 是 Core 身份；二者来自同一 Host。Manifest 与真实环境快照的核对规则在 L3-D §1.1；Manifest 与 Core `GameAdapterManifest` 的字段对账在 L3-B §2.4 |
| `getEnvironment` 与 `getInitialContext` 会不一致吗？ | `getEnvironment` 是 L4 权威；`getInitialContext` 是展示/提示，可能滞后；不得把 initial context 当作环境身份 |
| 实现目录更新时在途 execution？ | 目录条目按 identity 不可变；在途 execution 持有固定 `BaseSkillImplementation`，新 resolve 使用新 identity；不得原地替换 |
| Lease dispose 与 Host shutdown 如何避免重复关闭？ | Lease dispose = 释放引用；Host shutdown 只在 owner/最后一个 lease 时执行；`shutdown` 幂等 |

**组合层必须显式核对（不默认“同一 Host”就成立）**：

- Package manifest 的 `adapter.adapterId`/`game.gameId`/
  `adapter.runtimeVersion` 与 Core `GameAdapterManifest` 的
  `adapterId`/`gameId`/`extensionVersion` 精确相等；
- `AdapterEnvironmentSnapshot` 中可观察的 `adapterId`/`gameId`/
  `gameVersion`/`environmentRevision` 与组合层可信环境值一致
  （snapshot 不包含 packageId/worldKey/worldId/generation）；
- `packageId`/`worldKey`/`worldId`/`generation` 来自组合层显式配置，
  用于派生 `environmentBindingId`；不能从 snapshot 推断；
- `SkillAdapterPort.binding` 的 `portId/scopeId` 与
  `ResourceBinding.executionBindingKey` 一致。
任一可观察字段不一致 → fail closed，不激活/不执行；组合配置缺失
world 身份 → 不生成 environmentBindingId。

**结论**：现有 `GameAdapterPort` + `SkillAdapterPort` 合同已能表达
Host/Lease 双视图，本阶段不新增第三套 Adapter Host API。连接状态通知
（S2）没有通用回调合同，作为 adapter-specific seam / Gap 记录。

S2 协调责任：

- Host 观察连接状态并产生新 `sourceEpoch`；Lease 通过
  adapter-specific 回调/状态暴露给 composition。
- Composition 在核对新环境身份后协调所有受影响的 Session binding。
  目标合同是 per-binding handover；当前 `MindRuntimeInst` 没有公开
  的 binding reconnect API。当前现有路径：同世界用
  `suspendSession` + `restoreSession`（stop/start ingresses，
  reset epoch/sequence/dedup；composition/lease/P6 保留）；新世界
  必须 dispose 旧 Runtime/lease + 新建 Runtime/lease +
  `createSession` 新 `worldSessionId`（同一 Runtime 不能在原 lease
  上换世界；Session 身份/历史不复用，P6 重建）。轻量 per-binding
  API 为 Gap/Deferred。每个 binding 仍保持自己的
  epoch/sequence/dedup 状态。
- 共享 source 对象不能在已有 binding 下替换；Host 在 reconnect 前
  原地更新 `capabilities.sourceEpoch`。
- 不新增通用 Event Bus、全局 coordinator 或 `GameEventSource`
  状态回调 API；实现 Deferred。
- 详见 `l3-environment-observation-event-contract.md` §4.5。

---

## 5. Core 接线

### 5.1 推荐调用图

```text
createFileRegistryStore
  → createSkillRegistry
  → createSkillDiscovery / createSkillValidator / createSkillResolver
  → createSkillCapabilityProvider  ──► P7 capability__list/resource__read
createFileExecutionMaterialStore
  → createSkillExecutionRuntime (L4)
  → createSkillExecutionPort (P6 ← L4)
  → createFileExecutionJournal (P6)
createSkillExecutionTools / createSkillManagementTools
events.sourcesForSession (Adapter source + stamped normalizer)
createMindRuntimeInst({ adapter, binding, events, execution, ... })
```

关键锚点：

| 组件 | 工厂/接口 |
|---|---|
| L6 Registry | `createSkillRegistry`（`registry.ts:995`） |
| Discovery | `createSkillDiscovery`（`discovery.ts:638`） |
| Validator | `createSkillValidator`（`validator.ts:492`） |
| Resolver | `createSkillResolver`（`resolver.ts:438`） |
| L6→P7 capability provider | `createSkillCapabilityProvider`（`capability-provider.ts:536`） |
| L4 runtime | `createSkillExecutionRuntime`（`execution/runtime.ts:475`） |
| L4 material store | `createFileExecutionMaterialStore`（`material-store.ts:705`） |
| P6 runtime | `createExecutionRuntime`（`core/execution/runtime.ts:220`） |
| P6 journal | `createFileExecutionJournal`（`core/execution/journal.ts:592`） |
| P6→L4 port | `createSkillExecutionPort`（`core/skill-execution/port.ts:84`） |
| skill tools | `createSkillExecutionTools`（`tools.ts:105`）、`createSkillManagementTools`（`skill-management/tools.ts:293`） |
| Runtime | `createMindRuntimeInst`（`runtime.ts:2452`） |

### 5.2 扩展注册

- Adapter `getToolProviders()` / `getResourceProviders()` 由 Core
  extension registry 在 activate 时注册；`adapter.shutdown` 不关闭
  borrowed provider/store。
- L6 capability provider 的 `executionToolName` 固定为
  `skill__execute`；模型只能看到稳定工具名，精确 SkillRef 在已验证
  载荷中。
- L5 domain providers 由组合层创建并注册；Runtime 借用。
- 同一 source 不得同时通过 `adapter.getEventSource` 与
  `events.sourcesForSession` 接入。
- 同一 P3/P7 source 不得同时接 L5 direct adapter 与 P7-derived port
  （ADR 0020 / W53-35 接线约束）。

### 5.3 事件源

- 新 Package 使用 `events.sourcesForSession`：
  - 返回共享 source + **组合层包装的 normalizer**；
  - normalizer 在 Adapter normalize 后写入可信
    `environmentBindingId`（L3-D §6.2）；
  - binding 由 Runtime 创建/启动/重连/dispose；source 为 borrowed。
- `adapter.getEventSource` 仍受支持（PC-5 已加 per-Session binding），
  但没有可信 environment binding；新包不得使用该路径来声称
  `stale_binding` 防护。
- `events.sources` / `context.eventSources` 是裸 ingress；调用方自担
  Session 路由/隔离，不用于新包。

### 5.4 Execution port

- 组合层创建 `createSkillExecutionPort({ runtime, materialStore,
  adapter, grantAuthority, ... })`，并作为
  `execution.port` 注入 Runtime。
- Runtime 选择顺序：`context.execution.port` 优先，其次
  `extensions.getExecutionPort()`（`runtime.ts:1851`–`:1854`）。
- 若 Adapter 暴露 execution port，其 binding 必须与
  `ResourceBinding.executionBindingKey` 一致；不一致
  `binding_mismatch`。
- 新 Package **不得**实现 `GameAdapterPort.getExecutionPort`。

---

## 6. Grant authority

- 权威来源：组合层/操作者的私有配置，按 Session 绑定；不从
  `skill__execute` 参数、模型文本、SkillDefinition、manifest 或
  package provenance 读取。
- `SkillGrantAuthority.check`（`packages/execution/src/contracts.ts:222`）
  必须校验：
  - `sessionId`、`grantRef`、root `SkillRef`；
  - `requiredNamespaces`；
  - 每次 base operation 的 implementation identity、namespace、inputs；
  - effect limits。
- admission 要求 grant authority 存在且允许；每次 base call 前重检
  （`admission.ts:220`–`:247`、
  `packages/execution/src/runtime.ts:895`–`:921`）。
- grant 可在两次 base call 之间撤销；revoke 优先于版本固定。
- 安装 package、注册 Skill、发布 release、manifest 的 `effects`
  声明都**不是** grant。
- 父子调用共享预算；子调用不得扩大 namespace/effect/call 预算。
- 本阶段采用本地进程信任边界；不要求密码学签名。不得把“配置文件
  存在”说成身份认证。

---

## 7. 生命周期与所有权

### 7.1 borrowed / owned

| 资源 | owner | Runtime 行为 |
|---|---|---|
| ModelProvider | composition/caller | 借用 |
| SessionStorage | composition/caller | 借用，不关闭 |
| Adapter host + SDK connection | composition（borrowed）或 Adapter host（owned） | host 拥有连接；lease 只借；borrowed connection 不关闭，owned connection 在最后一个 lease 释放时关闭 |
| Adapter lease | composition | 每个 Runtime 一个；调用 initialize/shutdown；shutdown 只释放 lease |
| Adapter general providers | composition/Adapter | 注册；borrowed，不关闭 |
| Event source | Adapter/composition | 借用；Session binding 不关闭 source |
| L5 stores/providers | L5 backend/composition | 借用，不关闭 |
| L6 Registry/store | L6 backend/composition | 借用，不关闭 |
| L4 material store | L4 composition | 借用，不关闭 |
| P6 Journal/Notice | Core P6 | Runtime 使用；P6 owner 关闭 |
| Session event binding | Runtime/Core P5 | 拥有；Session 关闭时 dispose |
| MindRuntimeInst | composition | 拥有；composition 关闭 |

### 7.2 initialize 顺序与回滚

建议顺序：

1. 构造/打开 composition 持有的 store；
2. 构造 L6 Registry/Discovery/Validator/Resolver；
3. 构造 L4 runtime/material store；
4. 构造 P6 Journal/execution runtime/port；
5. 为 Runtime 构造 Adapter lease（背后是共享 host），并把它交给
   `createMindRuntimeInst`；Runtime 在 Session 组合中创建 Core
   extension registry；
6. Core 在 Session 组合中注册 Adapter/providers/tools 并调用
   `initialize`；失败 → `shutdown` + 不激活；
7. Composition 注入 `execution.port` / event source / grant；
   Runtime 组合 P6/P5；
8. Runtime/Session 组合完成；
9. 建立 Session event binding；
10. 恢复/创建 Session。

- Adapter lease 的 `initialize` 由 Core 在**每次** activate（即每个
  Session composition）时调用；lease 必须幂等，只有第一个 lease 会
  initialize host。嵌套 provider 不重复 initialize。
- **initialize 失败**后，Core 会 shutdown 并把该实例留在失败状态。
  `createMindRuntimeInst` 捕获 options wrapper，并在每个 Session
  composition 重新读取 `adapter.adapter`；没有受支持的 swap API。
  `activate` 不检查 `shutDownAdapters` 标记（`registerAdapter` 会
  清理该标记），直接改构造 options 会绕过校验。**同一 Runtime
  内无法替换 lease**；重试激活必须重建 Runtime（新 lease/host），
  或先销毁旧 Runtime。不得对 initialize 失败的实例再次
  activate/initialize。
- 正常 release（Session 正常关闭）后的 lease 可以重新 acquire/
  initialize；Core 在每次 activate 时都会调用 `initialize`，lease
  必须幂等。若需要同一 Runtime 内热替换 lease，需要 Core 提供
  delegating adapter holder 或替换 API（Gap/Deferred）。
- initialize 失败必须清理已注册的工具/provider；Core 已实现
  pending cleanup/retry；`shutDownAdapters`/`retryCleanup` 防止
  double shutdown。
- 不得留下“已注册但未初始化”的 Adapter 视图给 Agent。

### 7.3 shutdown 顺序

1. 停止新 Session/执行/工具/查询准入；
2. 处理/中止活动 Run，等待必要回执；
3. dispose 所有 Session event bindings（只释放订阅）；
4. 停止 EventManager/ingress；
5. 释放 Adapter lease；host 在最后一个 lease 释放时关闭 owned
   connection/缓存；borrowed 不关闭；
6. 关闭 Runtime 自有资源；
7. composition 关闭其拥有的 L5/L6/L4/P6 store。

- shutdown 幂等；部分失败通过 `CleanupReport`/`retryCleanup` 报告，
  不得静默。
- 一个 Session 关闭只释放自己的 Adapter lease 与 event binding；lease
  的 `shutdown` 不得关闭共享 host/connection/source，也不影响其他
  Session。传入裸 host 会违反这一点。
- 一个 Session 的 reconnect 不影响其他 Session。
- 世界/generation 变化按 L3-D 清空/隔离 observation cache 并重建
  binding；不是简单 shutdown Adapter。

---

## 8. 可执行代码信任

### 8.1 首期模型（Frozen）

- 采用 **builtin / 同仓可信实现**：Adapter 代码随宿主构建、评审和
  部署；不是通用插件沙箱。
- 组合层维护可信 allowlist：
  `packageId + packageVersion + adapterId + runtimeVersion + artifact
  digest` → allowed。
- 未在 allowlist 中的 runtime → 拒绝激活，即使 manifest
  schema/integrity 通过。
- 同仓构建是部署信任边界，不等于“任意第三方包安全”。

### 8.2 安装审批

- 安装是操作者/组合层动作；模型不能自行安装 package、选择
  providerId 或修改 allowlist。
- package 安装与 grant 分离（§6）。
- 外部可执行包/签名/沙箱/运行时下载 **不支持**；列为 Deferred。
- 不得把 digest 匹配写成“发布者已认证”。

---

## 9. 旧 `getExecutionPort()` 处置（Frozen）

- 保留接口：`GameAdapterPort.getExecutionPort` 仍在
  （`adapter-registry.ts:90`），Runtime 仍作为 fallback
  （`runtime.ts:1851`–`:1854`）。
- 新 Package **不实现**；组合层通过
  `createSkillExecutionPort` 单路接线。
- Runtime 已有 binding 一致性检查：Adapter execution port 的
  binding 必须等于配置的 `ResourceBinding.executionBindingKey`。
- 若 `context.execution.port` 与 Adapter port 同时存在，
  `context.execution.port` 优先；不得依赖两个 port。
- 移除 `getExecutionPort` 需要：迁移现存调用方/测试、单独 ADR、
  公共合同变更批准。本阶段不删除，标为 **Legacy / compatibility**。

`getEventSource` 的处置：

- 保留为兼容路径；新包使用 `sourcesForSession`。
- 同一 source 不得双路接入。
- 不把 `getEventSource` 标成已废弃；它仍是受支持的 per-Session
  binding 入口，只是没有可信 environment binding。

---

## 10. 是否需要共享合同包（Frozen：否）

当前证据：

- L3 Adapter 需要 L4 `@ludens/execution/contracts`、L5
  `@ludens/cognitive-resources` 合同、L6 `@ludens/capabilities`
  合同，以及 Core 的组合/事件/资源类型。
- 依赖方向：composition → adapter → execution/capabilities/
  cognitive-resources/core；Core 依赖 execution/capabilities/
  cognitive-resources；没有反向依赖或包级循环。
- 当前只有一个参考 Adapter 计划，没有任何真实 Adapter 实现；更
  没有两个独立 Adapter 证明需要剥离 Core 依赖。
- `GameAdapterPort` 是 Core 组合合同，不是 L3 通用 SDK；不搬到新包。

结论：

- **不新增** `@ludens/adapter-contracts` 或类似包。
- 游戏 Adapter 只导入公开合同；不得导入 Core 私有 Session/Runtime
  实现。
- 若未来出现第二个独立 Adapter、真实循环依赖或 Core 私有面被迫
  暴露，再提出最小共享合同包 ADR；本阶段 Deferred。

---

## 11. 禁止的重复组件（Frozen）

以下都不得新增：

- 第二 Skill Registry / 第二 Knowledge Registry；
- 第二 L4 Interpreter / 第二 execution port；
- 第二 P6 Journal / Notice / executionId 状态机；
- 第二 Event Bus / 第二 per-Session event binding；
- 第二 ResourceService / 第二 P7 provider registry；
- 第二 Runtime Host / 第二 AgentLoop / 第二 Session 系统；
- Package Loader 内置的 Registry/Database。

---

## 12. 拒绝的设计（Rejected）

| 设计 | 原因 |
|---|---|
| Manifest 授予权限/grant | 权限必须来自可信组合/操作者 |
| 安装即执行 / 自动启动 Skill | 越过 Agent 选择与 grant |
| Loader 动态 import/eval 包代码 | 无沙箱/签名；任意代码执行 |
| 运行时 npm install/下载可执行包 | 不可审计、不可复现 |
| Package Loader 作为 Runtime 扩展 | 混淆安装与运行，扩大权限面 |
| Adapter 创建 P6 ExecutionPort | 双重 execution authority |
| 同时使用两个 execution port/source | 重复投递/歧义 |
| Runtime 关闭借用 store/source | 破坏 composition/其他 Session |
| 跨 Store 全局事务/自动回滚 | 当前无此合同；不得伪装 |
| 部分安装对 Agent 可见/可执行 | 违反激活边界 |
| 外部包沙箱已实现 | 本阶段没有 |
| 把 digest 当代码签名 | 摘要不证明发布者 |
| 新增共享合同包而不看依赖图 | 预设抽象，无真实证据 |

---

## 13. 决策状态

| 项 | 状态 | 说明 |
|---|---|---|
| 唯一组合入口 | Frozen | §1 |
| Package Loader 职责/非职责 | Frozen | §2；F2 已实现 |
| 安装 saga/幂等/失败 | Frozen（规范） | §3；F2 已实现 T3 的 knowledge/register/validate/publish/commit；adapter 激活发生在 Session 创建（F3/F4） |
| 可见性隔离/激活提交点 | Frozen（规范） | §3.4；F2 已实现 T4 的 Session 作用域与激活复核；运行中热替换不做 |
| Adapter runtime 创建/共享 | Frozen | §4 |
| Core 接线/扩展注册 | Frozen / Reuse | §5 |
| Execution port 接线 | Frozen / Reuse | §5.4 |
| Grant authority | Frozen / Reuse | §6 |
| borrowed/owned 与 shutdown | Frozen / Reuse | §7 |
| Builtin runtime 信任 | Frozen | §8 |
| External runtime/沙箱/签名 | Deferred | 明确不支持 |
| `getExecutionPort` | Legacy / compatibility | §9；移除 Deferred |
| 共享合同包 | Rejected（当前） | §10；证据不足 |
| 安装审批流程 | 部分实现 | 组合层 allowlist（F2）；控制面 API 属 F4，操作员 UI 属 F5 |
| 跨进程恢复/operation ledger | Deferred | L4-CG / L6.6 |
| 真实 composition root | 部分实现 | 组合层已实现（F1/F2）；控制面属 F4 |

---

## 14. 验收映射

| L3-E 验收项 | 位置 |
|---|---|
| Core 组合责任明确 | §1、§5 |
| GameAdapterPort 与 SkillAdapterPort 边界 | §5、§9 |
| 旧 getExecutionPort 兼容/弃用决定 | §9 |
| 是否需要共享合同包 | §10 |
| initialize/rollback/shutdown/borrowed-owned | §7 |
| package 安装与执行授权分离 | §3.4、§6 |
| 可执行代码信任模型 | §8 |
| 无重复 Runtime/Registry/Event Bus/ResourceService | §1、§11 |
| 依赖方向可实现 | §5、§10 |

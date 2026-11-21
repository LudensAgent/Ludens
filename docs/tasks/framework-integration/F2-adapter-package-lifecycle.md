# F2 — 适配器目录与游戏包生命周期（安装 / 启用 / 停用 / 卸载）

- 上级：[README.md](README.md)
- 前置：F1 完成；决策 **D2** 已批准（本文按推荐方案 A 编写，B 的增量见 §6）
- 层：Shared Infrastructure（组合层安装代码，L3-E §2、§3）
- 性质：**能力 + 约束**。安装是操作者动作；Agent 不能自行安装、启用或修改 allowlist（L3-E §8.2）
- 必需评审：`code-review` + `codebase-design`；`differential-review`（信任边界与持久化，若可用）

---

## 1. 目标

实现网页端「安装、卸载、启用、停用适配器」背后的全部领域逻辑，以库的形式提供给 F4。

完成定义：

1. **Adapter Catalog**：列出本部署**静态链接**的 `GameAdapterModule`，以及它们随附的游戏包；
2. **Package Loader**：按 L3-E §2.1 的 9 项检查产出 install plan，不写任何 store；
3. **Install Saga**：按 L3-E §3.1 的步骤执行，每步幂等，失败即停，可重试；
4. **Package State Store**：持久化每个包的状态和步骤记录（组合层的运维记录，**不**写进 L5 / L6）；
5. 启用、停用、卸载的语义与 L6 append-only、L5 不可删除的事实一致，并且不夸大（不把「卸载」说成「删除了一切」）；
6. gridworld 包完整跑通 安装 → 启用 → 创建 Session（F1 API）→ 停用 → 卸载 → 重新安装；
7. 负向测试：安装或启用不会创建 Session、不会启动 Run、不会授予 grant；未在 allowlist 中的运行时被拒绝激活。

---

## 2. 概念与状态机

### 2.1 三个对象

| 对象 | 来源 | 可信度 |
|---|---|---|
| **Adapter Module** | 宿主构建时静态 import（`adapters.catalog.ts`） | builtin runtime，受构建和评审信任 |
| **Game Package** | 模块的 `packageRoot` 下的 `ludens.game.json` 及其资产 | data-only，需要 schema 和 integrity 校验 |
| **Allowlist 条目** | 操作者在启用时批准：`packageId + packageVersion + adapterId + runtimeVersion + digest` | 操作者决策，存于 Package State Store |

`digest` 是模块构建产物的 sha256，在 catalog 加载时计算：对 `moduleId` 解析到的入口文件及 package.json 做哈希，算法写入 ADR 0029 附录。它只用于发现变更，**不等于签名**（L3-B §6.3）。

### 2.2 状态机

```text
            ┌──────────── install ────────────┐
 available ─┤                                 ▼
            │                          installing ──fail──► install_failed ──retry──► installing
            │                                 │ ok
            │                                 ▼
            │      ┌──────────────────── installed (disabled) ◄──── disable ────┐
            │      │                          │ enable (allowlist approve)       │
            │      │                          ▼                                  │
            │      │                       enabled ──────────────────────────────┘
            │      │ uninstall
            │      ▼
            └─ uninstalling ──ok──► available (history kept)
                       └─fail──► uninstall_failed ──retry──► uninstalling
```

| 操作 | 前置条件 | 动作 | 不做的事 |
|---|---|---|---|
| install | 状态为 `available` 或 `install_failed`；部署级安装窗口可获得（§3.1） | Loader 预校验 → Knowledge ingest（L3-B §5.2，经 F1 §2.3.1 的 `KnowledgeStore.ingest/update`）→ L6 `registerBase` → validate → 按策略 `publish`（默认发布 base，因为 base 有 validation 即可发布）→ 写状态 | 不写 allowlist；不让 namespace 对 Agent 可见；不建 Session；不直接访问 SQLite 文件或自行构造 Knowledge Provider |
| enable | `installed` | 计算并核对 digest → 写 allowlist 条目 → 标记该 namespace 对**新建** Session 可见 | 不影响运行中的 Session；不授予 grant（grant 在 Session 配置中，F3） |
| disable | `enabled`；该包没有运行中的 Session（否则要求先停止或暂停） | 撤销 allowlist 条目 → 新 Session 不可选该包 | 不 `disable` L6 注册（保留可恢复）；不删除知识 |
| uninstall | `installed`（已停用）；没有引用该包的**未关闭** Session | 对本次安装创建的 base release 执行 L6 `disable`（记 lifecycle 原因 `package_uninstalled`）→ 在组合层的知识可见性过滤中移除该 domain → 状态回到 `available` | 不物理删除 L5 文档或 L6 记录（合同不支持，L6 gap 14）；不删除 Agent 基于该包派生的 skill，这些 skill 会因依赖 disabled 而在解析时失败，并如实报告 |
| reinstall | `available` 且有历史 | 与 install 相同；精确 ref 已存在就跳过；内容不同就 fail closed，要求升级流程 | — |
| upgrade（v1 只读提示） | catalog 中模块版本或 digest 变化 | 在 UI 中标记「有新版本」，需要操作者确认后按 L3-B §7.3 升级顺序执行 | 不自动升级 |

### 2.3 派生 skill 与卸载

Agent 基于某个包的 base skill 学到的 derived skill 属于 **Agent 的学习成果**。卸载包时：

- 不删除，也不 disable 这些 derived skill（不替 Agent 处理它的资产）；
- 重新解析时依赖不可用 → resolver 返回 `unavailable` / `binding_unknown`，Agent 能看到真实原因；
- UI 在卸载确认框里列出受影响的 derived skill 数量（只读事实）。

---

## 3. 设计

### 3.1 安装窗口（部署级准入闸门）

L3-E §3.1 要求部署级闸门。v1 实现：

- `AdmissionGate`：有 `open` / `draining` / `closed` 三种状态。安装、卸载、启用、停用时进入 `draining`，等所有 Session 的活动 Run 结束（不中断 Run；超时就让操作失败并报告），然后 `closed`。期间 Session Driver（F3）不再启动新 Run；外部事件照常入队，等闸门打开后再处理。
- 结束后恢复为 `open`。
- 闸门状态通过 F4 SSE 推送；UI 显示「正在安装，Agent 推进已暂停」。

这是组合层自己的调用策略，不依赖 core 的 `ExtensionLifecycleGuard`（它不可注入，L3-E §3.1）。

### 3.2 可见性：委派 CapabilityProvider

按 L3-E §3.4：每个 Session Runtime 持有一个**稳定身份的委派 capability provider**，内部引用一个 `SkillDiscovery`，并显式设置 `readableNamespaces`。省略该字段等于不限制，属于 fail-open，必须禁止。启用、停用不改变运行中 Session 的 discovery；新 Session 用当前 enabled 集合构造。v1 不做运行中热替换。如果以后要做，再按 §3.4 原子替换内部引用。

### 3.3 知识可见性

L5 Knowledge 没有 namespace 授权（L3-E §3.4 已记录）。组合层这样处理：

- 组合层在每个 Session 构造时创建 domain 过滤包装，只在包装层内使用**该 Session 允许的 domainId 集合**（来自 enabled 包，以及部署级通用知识）；不把 domain 集合交给后端 Provider 决定。
- 如果现有 `createKnowledgeContextPort` 的 scope 不能按 domain 过滤（F2-T1 中先确认），就在 composition 中包装 port，在查询时附加 `domainId` 条件，或者过滤结果。这**不改 L5 合同**。
- 卸载后，该 domain 的文档仍在 SQLite 中，但不会进入任何新 Session 的可见集合。UI 如实标注「数据保留」。
- 存储后端不在这里选择：安装 saga 只通过 F1 §2.3.1 的 `KnowledgeStore.ingest/update` 写入，Provider 由 `DeploymentStoresConfig.knowledgeProvider` 提供（默认 SQLite，可替换为远程/向量后端）。saga 不直接打开 SQLite 文件，也不检查后端类型；后端缺少 `ingest/update` 时，部署存储在初始化阶段就已 fail closed。

### 3.4 存储布局（F4 的数据目录中）

```text
<dataDir>/
  deployment/
    packages.json            # Package State Store: per package state + step log + allowlist (atomic write + CAS)
    registry.json            # L6 file store (single writer lock: registry.json.lock)
    knowledge.sqlite         # L5.2 shared; default SQLite, replaceable via F1 §2.3.1
    materials/               # L4 material store
  adapters/<adapterId>/      # adapter-private dataDir (ledger, spatial cache)
  profiles/                  # F3: profiles/<profileId>.json + memory partitions
    <profileId>/
      memory/
        world/<worldKey>.sqlite   # memoryScope = per_world
        shared.sqlite             # memoryScope = shared_across_worlds
  sessions/                  # F3
```

分区规则与默认路径以 F1 §2.3.1 为唯一规范；此处只记录部署目录形状。F3 §2.4 只负责解析分区变体（`world` / `shared`），然后按 F1 §2.3.1 的默认路径落盘。默认 SQLite 文件由组合层创建；仅当宿主注入 `memoryProvider` 时，该工厂负责自己的存储位置，上述默认目录不出现。Knowledge 同理：默认 `deployment/knowledge.sqlite` 由组合层创建，注入 `knowledgeProvider` 时不出现。

`packages.json` 的每条记录：

```ts
interface PackageRecord {
  packageId: string; packageVersion: string; adapterId: string; moduleId: string; runtimeVersion: string;
  moduleDigest: string; manifestDigest: string;
  state: "available" | "installing" | "install_failed" | "installed" | "enabled" | "uninstalling" | "uninstall_failed";
  steps: Array<{ step: InstallStep; status: "done" | "skipped" | "failed"; at: string; evidenceRef?: string; error?: string }>;
  allowlist?: { approvedAt: string; approvedBy: string; digest: string };
  knowledgeDomains: string[]; baseRegistrations: Array<{ skillRef: string; registrationId: string; releaseStatus: string }>;
  history: Array<{ action: string; at: string; by: string; result: string }>;
}
```

### 3.5 API（`@ludens/composition/packages`）

```ts
interface PackageLifecycle {
  listCatalog(): Promise<CatalogEntry[]>;                       // module + package + state + digests + "upgrade available"
  inspect(packageId: string): Promise<PackageDetail>;           // manifest, assets, integrity, registrations, affected derived skills
  plan(packageId: string): Promise<InstallPlan>;                // dry-run, no writes
  install(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  enable(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  disable(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  uninstall(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  retry(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
}
type LifecycleResult = { ok: true; record: PackageRecord } | { ok: false; code: LifecycleErrorCode; step?: InstallStep; record: PackageRecord };
```

`LifecycleErrorCode` 包括：`not_found`、`invalid_state`、`sessions_active`、`gate_timeout`、`manifest_invalid`、`integrity_mismatch`、`identity_mismatch`、`digest_mismatch`、`registration_conflict`、`knowledge_ingest_failed`、`registry_unavailable`。

---

## 4. 任务卡

### F2-T1 Manifest 解析与 Package Loader

- 实现 L3-E §2.1 的 9 项检查：manifest schema（`docs/architecture/schemas/ludens-game-manifest.schema.json`）、身份对账、依赖（v1 只接受 `dependencies: []`，其他情况报 `unsupported`）、路径安全（拒绝 `..`、绝对路径、反斜杠和 symlink 逃逸）、integrity 覆盖与 digest 校验、资产结构、base skill 与 contract 的一致性、allowlist 检查（plan 阶段只报告）。
- 复用适配器仓库 `/base` 子路径已有的思路（declaration 解析、binding plan）。但 Loader 必须是**游戏无关**的，放在 composition 中，不 import 任何适配器。
- 如果 `canonicalizeJson` 仍是 internal seam（L6 gap 6），就在 capabilities 中以最小改动导出，或在 composition 中实现并加交叉一致性测试。二选一，结论写进 ADR 0029。
- 如果模块声明了 `learningSignals`（F3a §4），就校验其中引用的事件类型和字段都存在于适配器的事件合同中，并且声明里没有文本建议。
- 确认 `createKnowledgeContextPort` 能否按 domain 过滤（为 §3.3 提供依据）。
- **测试 seam**：`createPackageLoader().plan(moduleEntry)`。fixture 为 gridworld 包加若干变异包。表驱动覆盖每一项检查的失败。

### F2-T2 Package State Store 与 Adapter Catalog

- `adapters.catalog.ts` 的约定：由**部署方**维护的一个文件，静态 import 模块列表。composition 提供 `defineAdapterCatalog([...])`。
- digest 计算；`packages.json` 原子写入（临时文件 → fsync → rename）+ revision CAS；损坏时 fail closed。
- **测试 seam**：`createPackageStateStore({ path })`、`createAdapterCatalog(modules)`。
- 用例：并发写冲突、损坏文件、模块 digest 变化后出现「upgrade available」标记。

### F2-T3 Install / Uninstall Saga + AdmissionGate

- 按 §2.2 / §3.1 实现；每一步记入 `steps`；重试从第一个未完成的步骤继续；每一步的幂等依据见 L3-E §3.2。
- mutationId 规则：`pkg:<packageId>@<version>:<step>:<n>`。由组合层生成，可以复现。
- Knowledge 摄入只调用部署存储提供的 `KnowledgeStore.ingest/update`（F1 §2.3.1）；复用 F1-T3 的注入 `KnowledgeStore` fake 跑同一安装流程，F2 不再建第二个后端。需要包级故障注入时，用包装该 fake 的装饰器（例如 `ingest` 抛错），并说明只测 saga 的错误映射。
- **测试 seam**：`PackageLifecycle`（§3.5）+ 注入故障的 registry 和 knowledge provider。
- 用例：每一步失败后重试成功；安装中途进程崩溃，重启后状态为 `install_failed`，可以重试；同内容重装全部 skipped；不同内容重装报 `registration_conflict`；有 Session 运行时卸载被拒；闸门超时；注入后端的 `ingest/update` 收到本次安装的文档，`search` / `read` 立即读到；`ingest` 失败报 `knowledge_ingest_failed` 且 saga 停在对应步骤。
- 负向用例：install / enable 后不存在新 Session，没有 Run，grant 表不变。

### F2-T4 可见性接线

- 把 F1 的 `createSessionRuntime` 改为从 `PackageLifecycle` 读取 enabled 集合，构造 `readableNamespaces` 和 `input.knowledgeDomains`（F1 §2.4）；domain 可见性仍由组合层包装，不交给 Knowledge 后端。
- 激活前做最终的 TOCTOU 复核：allowlist 的 digest 与 catalog 当前 digest 必须一致。
- **测试 seam**：`createSessionRuntime` 返回的工具面和 `capability__list` 结果。
- 用例：已停用包的 skill 不可见；未启用包的 Session 创建被拒；digest 变化后激活被拒。

### F2-T5 文档

- 运维手册 `docs/extensions/package-lifecycle-operation-manual.md`：每个操作的作用、成本、副作用、失败含义，以及 v1 不支持的内容（外部包、物理删除、热替换）。
- 更新 L3-B / L3-E 的「Deferred → 已实现」状态行。不改结论。

---

## 5. 风险

| 风险 | 说明 | 处理 |
|---|---|---|
| 用户期望「卸载 = 删干净」 | L5 / L6 合同不允许物理删除 | UI 和手册明确写「停用并隐藏，数据保留」；物理清理另立项（需改 L5 / L6 合同） |
| 静态目录方案下，新增适配器模块需要改依赖并重启 | 方案 A 的固有成本 | 控制面提供「检测到 catalog 变化」提示；方案 B 另立 ADR |
| 安装时的闸门让所有 Session 停止推进 | 对多游戏部署不友好 | v1 接受；v2 可以评估按包粒度的闸门（需要改 L3-E §3.1） |
| digest 计算方式随打包方式变化 | 例如 tgz 安装与 workspace 链接的结果不同 | 固定为「解析后的入口文件 + package.json」的哈希，写进 ADR 0029 |
| 替换 Knowledge 后端后安装摄入失效 | 只读 Provider 没有 `ingest/update`，安装 saga 无法写入 | F1 §2.3.1 已在部署初始化时校验该能力并 fail closed；F2-T3 用注入后端覆盖安装摄入 |

## 6. 若批准方案 B（动态导入）的增量

- 新 ADR：修订 ADR 0024 §6 与 L3-E §8，定义「本地已安装 npm 包」的信任来源（操作者在服务器上执行安装）。
- 控制面增加「从已安装包注册模块」：按包名 `import()`，计算并钉住 digest，之后每次启动都复核。
- 仍然**不**支持从网页端上传代码或在运行时执行 `npm install`。
- 必须运行 `differential-review`。

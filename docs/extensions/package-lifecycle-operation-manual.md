# 游戏包生命周期操作手册（F2）

| 项目 | 内容 |
|---|---|
| 范围 | `@ludens/composition/packages` |
| 设计基线 | `docs/tasks/framework-integration/F2-adapter-package-lifecycle.md` |
| 契约 | `docs/architecture/l3-composition-and-trust-boundary.md` §2–§3、`docs/architecture/l3-game-integration-package-spec.md` §3–§7 |
| ADR | `docs/adr/0029-application-composition-and-adapter-module.md`（附录 A） |
| 状态 | F2 已实现；升级执行、外部包、物理删除、运行中热替换不在 v1 |

本手册描述**操作者**如何安装、启用、停用、卸载一个静态链接的适配器
游戏包，以及每一步的成本、副作用、失败含义与证据。它不规定 Agent
应该追求什么目标，也不授予任何执行权限。

> 安装 ≠ 授权。安装、启用、L6 注册与发布都不会授予 `SkillGrant`；
> grant 仍来自每个 Session 的私有配置（F3）。安装或启用也不会创建
> Session、启动 Run 或调用任何适配器动作。

## 1. 三个对象

| 对象 | 来源 | 信任来源 |
|---|---|---|
| Adapter Module | 宿主构建时静态 import；部署方在 `adapters.catalog.ts` 中通过 `defineAdapterCatalog([...])` 声明 | builtin 代码，随构建与评审信任 |
| Game Package | 模块 `packageRoot` 下的 `ludens.game.json` 与资产 | 需要 schema、身份、路径与 integrity 校验 |
| Allowlist 条目 | 操作者执行 `enable` 时写入 | 操作者决策，存于 Package State Store |

Catalog 是运行时信任来源：只有 catalog 中的模块能通过 Loader 的信任检查。
新增模块需要修改部署依赖并重启，不是网页端操作。

## 2. 状态机

```text
available ──install──► installing ──ok──► installed ──enable──► enabled
    ▲                       │                 ▲   │                 │
    │                       └─fail─► install_failed ─retry─┘        │
    │                                                               │
    │◄──────────── uninstall ── installed ◄──────────── disable ────┘
    │                     │
    │                     └─fail─► uninstall_failed ─retry─► uninstalling
    └── uninstalling ──ok──► available（历史保留）
```

崩溃遗留的 `installing` / `uninstalling` 在 State Store 重新打开时归一化
为对应的 failed 状态，并写入 `crash_recovery` 历史；之后必须显式
`retry`。

## 3. 操作

所有操作都返回 `LifecycleResult`：`{ ok: true, record }` 或
`{ ok: false, code, step?, record }`。`record` 是当前持久化记录；预校验
失败（无写入）时可能是 `null`。

### 3.1 `listCatalog()`
- 作用：列出 catalog 中的模块、包版本、digest、当前状态与 allowlist，
  并标记 `upgradeAvailable`（记录的版本或 digest 与当前 catalog 不同）。
- 成本：无写入。
- 副作用：无。
- 注意：`upgradeAvailable` 只是提示；v1 不执行升级。

### 3.2 `inspect(packageId)`
- 作用：返回 manifest 计划、当前注册/release 状态、受影响的 derived
  Skill 数量。
- `affectedDerivedSkills` 为 `null` 表示 Registry 读取失败、数量**未知**；
  不要把它当成 0。
- 成本：读取并重新校验包资产（与 `plan` 相同）＋ Registry 读取。

### 3.3 `plan(packageId)`
- 作用：dry-run。执行 L3-E §2.1 的九项检查（manifest schema、身份、
  依赖、路径安全、integrity、资产结构、base Skill 一致性、runtime
  信任、install plan）。
- 副作用：**不写任何 store**。
- 失败（非穷尽，完整列表见 §9）：`manifest_invalid`、
  `identity_mismatch`、`unsupported`、`path_unsafe`、
  `integrity_mismatch`、`asset_invalid`、`allowlist_denied`、`io_error`。

### 3.4 `install(packageId, actor)`
- 前置：状态为 `available` 或 `install_failed`；包在 catalog 中；部署级
  闸门可排空。
- 步骤：`precheck` → `knowledge` → `register` → `validate` → `publish`
  → `commit`。每一步都记入 `steps`：
  - 已完成的步骤在重试时记为 `skipped`；
  - `precheck` 失败不写任何 store；成功安装会记录 `precheck: done`。
- Knowledge：只通过部署存储的 `KnowledgeStore.ingest/update` 写入；
  已存在同一 `canonicalId` 时改用 `update`（不依赖错误文本语言）。
- L6：先按精确 ref 预读；一致则跳过，不一致 fail closed。注册前用
  `listAuthorized` 检查已授权目录（不含 candidates）中没有同名
  `(namespace, skillId)`；若存在其他版本则 fail closed，而不是猜测
  `expectedRevision`。并发写入仍由 L6 的 revision CAS 兜底。
- 发布证据：`publish` 步骤记录真实的 `published/reused` 数量；策略为
  register-only 时记录 `register-only`。
- 失败：状态变为 `install_failed`，步骤记录失败原因；需要显式
  `retry`。不同内容的同包重装返回 `registration_conflict`（v1 不执行
  升级）。
- 不做：写 allowlist、创建 Session、启动 Run、授予 grant、激活适配器。

### 3.5 `enable(packageId, actor)`
- 前置：状态 `installed`；记录与 catalog 的版本、adapterId、
  runtimeVersion、moduleDigest、manifestDigest 一致。
- 动作：在闸门内写入 allowlist（批准时间、批准者、moduleDigest），
  状态变为 `enabled`。
- 不做：不影响运行中 Session；不授予 grant；不激活适配器。
- 失败（非穷尽，完整列表见 §9）：`not_found`、`invalid_state`、
  `digest_mismatch`、`gate_timeout`、`state_conflict`、`state_corrupt`、
  `io_error`。

### 3.6 `disable(packageId, actor)`
- 前置：状态 `enabled`；没有 Session 正在使用该包（通过
  `isPackageInUse` 接缝；F4 接线）。
- 动作：撤销 allowlist，状态回到 `installed`。新 Session 不再可选该包。
- 不做：不 `disable` L6 注册或 release；不删除知识；不影响运行中
  Session 的 discovery（v1 明确不做热替换）。
- 未注入在用判定时，history 记录 `in_use_check: unavailable`，表示该
  前置条件未被检查，而不是“确认没有 Session”。

### 3.7 `uninstall(packageId, actor)`
- 前置：状态 `installed`（已停用）；没有未关闭的 Session 引用该包。
- 动作：对本包创建的 active/deprecated base release 执行 L6 `disable`
  （lifecycle 原因 `package_uninstalled`）；状态回到 `available`。
- 不做：不物理删除知识或 L6 记录；不 revoke 注册；不删除 Agent 派生的
  Skill。派生 Skill 会在解析时如实报告依赖不可用。
- 失败（非穷尽，完整列表见 §9）：`sessions_active`、
  `registry_unavailable`、`gate_timeout`、`state_conflict`、
  `state_corrupt`、`io_error`。

### 3.8 `retry(packageId, actor)`
- `install_failed` → 重新执行 install（跳过已完成步骤）。
- `uninstall_failed` → 重新执行 uninstall。
- 其他状态返回 `invalid_state`。

### 3.9 `resolveActivation(...)`
- 由 Session 运行时在创建 Session 前调用，不是操作者按钮。
- 复核：记录为 `enabled`；allowlist digest 与记录一致；catalog 的
  packageVersion / adapterId / runtimeVersion / moduleDigest /
  manifestDigest 与记录一致。
- 返回：该包可见的 Skill namespace 与 knowledge domain。

## 4. 部署级准入闸门

`AdmissionGate` 有 `open` / `draining` / `closed`。`install`、`enable`、
`disable`、`uninstall` 的实际状态变更都在闸门内执行；`enable` /
`disable` 的状态、catalog 与在用判定在进入闸门前完成，随后只在闸门内
写状态：

1. 进入 `draining`，停止接纳新 Run；
2. 等待活动 Run 结束（有界；超时则操作失败并报告 `gate_timeout`，
   闸门恢复 `open`）；
3. `closed` 执行操作；
4. 恢复 `open`。

Session Driver（F3）通过 `beginRun` / 释放函数报告 Run 边界；外部事件
在闸门外排队。闸门是组合层自己的调用策略，不依赖 core 内部 guard。

## 5. 持久化与数据布局

```text
<dataDir>/deployment/
  packages.json          # Package State Store（原子写 + revision CAS）
  registry.json          # L6 Registry（append-only）
  knowledge.sqlite       # L5 Knowledge（默认；可注入替代后端）
  materials/             # L4 material store
<dataDir>/adapters/<adapterId>/   # 适配器私有目录
```

`packages.json` 每条记录包含：包与适配器身份、两个 digest、状态、步骤
日志（含 `precheck`）、allowlist、knowledgeDomains、contractRefs、
baseRegistrations、history。写入走临时文件 → fsync → rename，并以磁盘
revision 做 CAS；文件损坏时 fail closed，不会被静默替换。

v1 是单进程单写入者（D6）；CAS 不是跨进程锁。

## 6. 可见性与 Session

- 新 Session 的 Skill namespace 来自启用包的 `skillNamespace`；
  knowledge domain 来自启用包记录与可信的部署级 domain 集合。
- 显式传入的 `allowedNamespaces` / `knowledgeDomains` 是**最小权限
  收窄**：必须是可用集合的子集；超集拒绝。空的 Skill namespace 作用域
  被拒绝；显式的空 knowledge domain 集合是合法的（该 Session 的
  discover/search 看不到知识；已持有的精确锚定引用仍可 read，见下）。
- 停用/卸载只影响新建 Session；运行中 Session 保留构造时的 discovery
  （测试覆盖）。
- 知识可见性由组合层包装层按 domain 过滤 `discover` / `search`；L5 没有
  namespace 授权。`read` 只接受带 revision/contentHash 的精确锚定引用，
  Provider 合同没有 domain 字段可复核，因此包装层无法按 domain 拦截
  `read`：已持有锚定引用的调用仍可读取该文档。卸载后文档仍在 SQLite 中，
  只是不再进入新 Session 的 discover/search 集合。

## 7. v1 不支持（如实说明）

| 项目 | 说明 |
|---|---|
| 外部/第三方可执行包 | 只支持随宿主构建的 builtin 运行时；无沙箱、签名、运行时下载 |
| 从网页端上传代码 | 不支持 |
| 物理删除 | 不删除 L5 文档、L6 注册或 release（append-only） |
| 重新启用已 disable 的 release | L6 没有 re-enable；同内容重装会复用现有 release 并如实记录状态 |
| 升级执行 | 只标记 `upgradeAvailable`；v1 没有升级操作，需要新的 package/skill 版本与单独流程 |
| 运行中 Session 热替换 | 不支持；重启/重建 Session 才应用新可见性 |
| 跨进程并发写 | 不支持；单进程单写入者 |

## 8. Digest 与 allowlist 的语义

- `moduleDigest`：模块 `package.json` 的 `exports["."]`（或
  `{import/default/node}`、`main`）解析出的入口文件 + `package.json`
  的 sha256，再对
  `{algorithm, moduleId, files: {"<path>": "<sha256>"}}` 的 canonical
  JSON 取 sha256。
- `manifestDigest`：`ludens.game.json` 原始字节的 sha256。
- 二者只用于**发现变更**，不是签名；digest 匹配不代表发布者已认证。
- allowlist 批准绑定 `packageId + packageVersion + adapterId +
  runtimeVersion + moduleDigest`；任一变化都会使旧批准不再适用。
- `providerRegistrationRevision` 按 L3-C §2.3.2 的冻结公式计算，绑定
  `providerId` 与精确 `SkillRef`（含 contentHash），不含
  `packageVersion`。

## 9. 失败码

| code | 含义 |
|---|---|
| `not_found` | 包不在 catalog，或没有记录 |
| `invalid_state` | 当前状态不允许该操作 |
| `sessions_active` | 有 Session 正在使用该包 |
| `gate_timeout` | 活动 Run 未在闸门超时前排空 |
| `manifest_invalid` | manifest 结构/格式错误 |
| `integrity_mismatch` | 资产缺失、字节数或 digest 不匹配 |
| `identity_mismatch` | 模块、manifest、适配器或 provider 身份不一致 |
| `digest_mismatch` | 记录、allowlist 与当前 catalog digest 不一致 |
| `registration_conflict` | 精确 ref/身份冲突、不同内容重装、跨包 contract 冲突 |
| `knowledge_ingest_failed` | 知识写入失败 |
| `registry_unavailable` | L6 读取/写入失败或注册缺失 |
| `validation_failed` | L6 校验未通过 |
| `unsupported` | v1 不支持的 manifest 特性（依赖、derived 资产、非 TS runtime） |
| `path_unsafe` | 包路径或符号链接逃逸 |
| `asset_invalid` | 资产 JSON、合同、Skill 声明或 learningSignals 非法 |
| `allowlist_denied` | 运行时不在可信 catalog，或请求的作用域超出启用集合 |
| `state_conflict` | `packages.json` revision CAS 失败 |
| `state_corrupt` | 持久化状态损坏或在 open 前读取 |
| `io_error` | 其他读写失败 |

## 10. 验证与排障

```bash
npx tsc -p packages/composition/tsconfig.json --noEmit
node --test "packages/composition/test/**/*.test.ts"
```

排障顺序：

1. `listCatalog()` 与 `inspect()`：看状态、digest、`upgradeAvailable`、
   `affectedDerivedSkills` 是否为 `null`。
2. `plan()`：预校验不动数据，先排除 manifest/integrity/身份问题。
3. 查看记录 `steps` 与 `history`：失败步骤、`error`、`crash_recovery`、
   `in_use_check: unavailable`。
4. `install_failed` / `uninstall_failed` 先用 `retry`；不要手工改
   `packages.json`。若文件损坏，保留现场并恢复备份。
5. 不要在 Agent 运行中发现“技能不可用”就自动重装或改配置；这是操作者
   决策，且必须先确认状态证据。

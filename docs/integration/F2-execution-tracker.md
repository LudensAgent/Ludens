# F2 执行任务文档 — 适配器目录与游戏包生命周期

- 上级任务文档：[F2-adapter-package-lifecycle.md](../tasks/framework-integration/F2-adapter-package-lifecycle.md)
- 总纲：[README.md](../tasks/framework-integration/README.md)
- 前置：F1 已完成（`a0e7de9`，见
  [`F1-execution-tracker.md`](F1-execution-tracker.md)）；C0–C6 已完成
  （`0baa7ba`）
- 层：Shared Infrastructure / L3-E Application Composition
- 性质：**能力 + 约束**。安装、启用、停用、卸载都是操作者动作；Agent
  不能自行安装、启用或修改 allowlist（L3-E §8.2）
- 本文档是 F2 实施的**唯一进度依据**。每批次开始前先读本文档，确认当前
  批次目标与待办。

---

## 1. 当前问题

F1 交付了组合内核，但适配器与游戏包的生命周期只存在于测试与示例代码
（`examples/composition/run-gridworld.ts`）里：

1. 没有可信的 Package Loader：`ludens.game.json` 的 schema、身份对账、
   路径安全、integrity、资产引用与 base skill 一致性都没有生产校验；
2. 没有 Adapter Catalog：部署方无法以数据方式声明「本部署静态链接了
   哪些适配器模块」，也没有模块 digest 用于发现变更；
3. 没有 Package State Store：安装状态、步骤日志、allowlist 无法持久化，
   重启后无法恢复或重试；
4. 没有 install / uninstall saga 与部署级准入闸门：知识摄入、L6
   `registerBase` / validate / publish 的幂等与失败停止没有统一实现；
5. `createSessionRuntime` 仍由调用方直接给出 `allowedNamespaces` 与
   `knowledgeDomains`，没有从 enabled 包派生，也没有激活前的最终
   TOCTOU 复核。

## 2. 根因分析

- F1 正确地只做了「组装」，把安装摄入与 locked-closure 构造留给 F2
  （F1 tracker §7.8）。因此缺口不是新能力，而是**安装领域逻辑**及其
  持久化与信任边界。
- L3-E §2–§3 已冻结 Loader 职责、saga 步骤、幂等依据与可见性提交点，
  但没有实现；F2 的根因处理是按冻结规范落成组合层代码，不新建
  第二 Registry / Knowledge DB / Runtime。
- 适配器模块是静态链接的 builtin 代码，信任来自构建与部署，而不是
  manifest 自述；因此 catalog 本身是运行时信任来源，`enable` 只是
  操作者对包数据的批准。二者必须分开记录，不能混为一次「安装」。

## 3. 设计决策（本阶段）

1. **install 与 enable 分离。** 按 F2 任务文档 §2.2：`install` 只做
   预校验、知识摄入、L6 注册/验证/发布并记录状态，**不写 allowlist**；
   `enable` 才写 allowlist 条目并让新 Session 可见。README §7.1 的
   D2 简述（「安装 = 导入数据、注册 base skill、写入 allowlist」）是
   粗粒度表述，以 F2 文档的详细状态机为准，并在运维手册中写明。
2. **Loader 自行做结构校验，不引入 JSON Schema 运行时依赖。**
   以 `docs/architecture/schemas/ludens-game-manifest.schema.json` 与
   L3-B §3–§4 为规范手写校验；复用 L6 的
   `@ludens/capabilities/registry/content-hash` 的 `canonicalizeJson`
   （已导出，无需改 L6），并加交叉一致性测试。
3. **模块 digest 公式。** 入口文件由模块自己的 `package.json` 的
   `exports["."]`（或 `main`）相对包根解析（不使用
   `import.meta.resolve`，因此与 workspace 布局解耦）；与包根
   `package.json` 分别计算 sha256，再对
   `{algorithm:"sha256", moduleId, files:{ "<path>": "<digest>" }}`
   的 canonical JSON（对象键由 `canonicalizeJson` 排序）取 sha256，
   结果形如 `sha256:<hex>`。公式写入 ADR 0029 附录。只用于发现变更，
   **不是签名**；v1 静态源码下它只覆盖入口与 package.json，实现文件
   的间接变化需靠发布流程复核（在 ADR 与手册中如实记录）。
   把 digest 放在批次 1 是刻意的：Loader 的 plan 需要报告模块与
   manifest digest，T2 的 State Store 复用同一函数，避免两处公式漂移。

   allowlist 批准绑定完整身份：`packageId + packageVersion +
   adapterId + runtimeVersion + moduleDigest`。仅 digest 相同而版本
   已变化时，`plan` 报告 `approved: false`。
4. **learningSignals 校验范围。** 现有 `GameAdapterModule.learningSignals`
   是 F1 冻结的 v1 形状（`category / eventTypes / description`）。F3a
   §4 提议的 `eventType / severity / magnitudeField / factFields` 是
   F3a-T5 的合同扩展。F2 只校验 v1 形状与「eventTypes 必须出现在
   manifest 声明的 event contract schema 的事件类型枚举中」。事件类型
   的提取约定：schema 的 `properties.type.enum` 或
   `properties.eventType.enum`；没有该枚举的 schema 不贡献事件类型。
   字段级检查与措辞审计留给 F3a-T5。F2 **不**单方面修改适配器合同。
5. **准入闸门是组合层自己的调用策略。** `AdmissionGate` 提供
   `beginRun/endRun`（F3/F4 的 Session Driver 报告活动 Run）与
   `runExclusive`（安装/卸载/启用/停用）。不依赖 Core 的
   `ExtensionLifecycleGuard`。
6. **Session 在用判定是显式接缝。** `PackageLifecycle` 接受可选的
   `isPackageInUse(packageId)`；F2 默认无 Session 服务时返回 false，
   F4 接线时注入真实查询。不得默认假设「没有 Session」而不记录。
7. **providerId 必须显式配置。** `createPackageLifecycle` 要求
   `providerIdFor(packageId)`，不从 packageId / namespace 自动派生
   （L3-B §5.3 规则 1）。
8. **错误码以任务文档列表为基础做封闭扩展：** 增加
   `validation_failed`、`unsupported`、`path_unsafe`、`asset_invalid`、
   `allowlist_denied`、`state_conflict`、`io_error`。每个新增码在类型
   注释中写明来源。
9. **重启恢复。** `packages.json` 打开时把 `installing` 归一化为
   `install_failed`、`uninstalling` 归一化为 `uninstall_failed`，
   并写入 history 说明；这样崩溃后可以显式 `retry`。
10. **知识摄入的幂等分类。** 先 `ingest`；若 L5 返回
    `DomainProviderError` code `invalid_input` 且 field 为
    `source.canonicalId`，则改走 `update`。分类**不依赖错误文本语言**
    （Provider 可替换）；内容与元数据未变化时 L5 返回 `unchanged`，
    不产生新 revision。该分类写进代码注释与测试（含非英文错误文本）。
11. **可见性接线（T4）。** `createSessionRuntime` 新增可选
    `packages` 端口；提供时由 `PackageLifecycle.resolveActivation`
    派生 `readableNamespaces` 与 `knowledgeDomains`，并做
    enabled、allowlist digest、catalog digest、manifest digest 的最终
    复核。未启用 → 拒绝创建 Session。显式 `allowedNamespaces` 仍可
    传入，但必须是派生集合的子集；`knowledgeDomains` 同理。
12. **范围外（不在 F2 实现）。** 动态 `import()`、外部包、物理删除、
    L5/L6 热替换、运行中 Session 的可见性热更新、upgrade 执行
    （只报告「有新版本」）。
13. **可信模块谓词的默认值。** `createPackageLoader()` 的
    `isTrustedModule` 默认信任调用方传入的模块，使 T1 的 plan 接缝
    可以独立使用。这是有意的边界：组合层只传入静态链接模块；T3 的
    `createPackageLifecycle` **必须**注入 catalog 成员判定，否则
    L3-E §2.1(8) / §8.1 的 runtime 信任检查不会生效。该接线在 T3 的
    测试中覆盖。
14. **Catalog 与 State Store 的边界。** `defineAdapterCatalog` 只做同步
    结构检查，供部署方在静态文件里声明模块；`createAdapterCatalog`
    用 Loader 完整校验每个模块，失败即 fail closed（部署配置错误）。
    增加模块属于部署变更 + 重启，不做运行时发现。`toCatalogEntry`
    在 packageId/version/adapterId/runtimeVersion/任一 digest 变化时
    标记 `upgradeAvailable`，只报告，不自动升级。trusted-module 判定
    比较完整 allowlist 身份（packageId、packageVersion、adapterId、
    gameId、runtimeVersion、moduleDigest、manifestDigest）。
    `packages.json` 由单进程写入（D6）；`open` 把崩溃遗留的
    `installing` / `uninstalling` 归一化并持久化为对应 failed 状态，
    之后必须显式 `retry`。所有写入走临时文件 → fsync → rename，
    并以磁盘 revision 做 CAS。CAS 是同一写入者的顺序保护，不是跨
    进程锁；跨进程并发写入不在 v1 范围。
15. **卸载后的重装与 L6 限制。** 按 F2 §2.2，uninstall 会对本包创建的
    active/deprecated base release 执行 L6 `disable`。L6 当前没有
    re-enable，也不允许对已存在 release 的 exact ref 再次 `publish`
    （`release_conflict`）。因此同内容重装会跳过
    knowledge/register/validate/publish（精确 ref 已存在），把现有
    release 状态如实写回记录（通常 `disabled`），包回到
    `installed`/`enabled`。F2 **不声称** release 被重新激活；恢复
    release 生命周期需要新的 SkillRef/版本或 L6 合同扩展（单独立项，
    不在 F2）。运维手册与 UI 必须如实显示该状态。
16. **Saga 的 mutationId 与记录扩展。** mutationId 采用
    `pkg:<packageId>@<version>:<step>:<skillId>:<n>`（在任务文档格式上
    细化 `skillId`，避免同包多 Skill 冲突）；`n` 为该步骤已执行/失败
    次数 + 1，可从步骤日志复现。`PackageRecord` 增加
    `contractRefs`（contract / observation / event 的 `id@version`），
    只用于安装期跨包唯一性检查；这是对任务文档记录形状的字段扩展，
    不改变 L5/L6。跨包检查会重新 plan 已安装包；若其当前 catalog
    digest 与记录不一致（升级待处理），fail closed。
    `providerRegistrationRevision` 由组合层按 canonical JSON 的
    sha256(definition + implementation binding) 计算，不含 packageVersion。
17. **准入闸门语义。** `open` / `draining` / `closed`；`beginRun` 在
    非 `open` 时抛 `gate_closed`；`runExclusive` 串行、先有界排空活动
    Run，再关闭执行，最后恢复 `open`。F2 的 install / enable /
    disable / uninstall 都在闸门内执行；F3/F4 共享同一实例并报告 Run
    边界，外部事件在闸门外排队。
18. **Session 可见性接线（T4）。** `createSessionRuntime` 接受可选
    `packages` 端口（`PackageLifecycle` 结构满足）。提供时先调用
    `resolveActivation` 复核 enabled / allowlist / catalog digest，再从
    激活结果派生 `allowedNamespaces`，并把 enabled 包的 knowledge
    domain 与可信的 `deploymentKnowledgeDomains`（部署级通用知识）
    合并为 domain 全集；没有 `packages` 时，部署级 domain 直接作为
    全集（该选项在两种模式下都生效）。**显式值表示最小权限收窄**：显式
    `allowedNamespaces` 必须是派生命名空间的子集，显式
    `knowledgeDomains` 必须是 domain 全集的子集；校验后使用显式值，
    只有未提供时才使用全集。超集返回 `allowlist_denied`；空的 Skill
    namespace 作用域返回 `invalid_state`；显式的空 knowledge domain
    集合合法（该 Session 看不到知识）。失败发生在创建 Session 之前，
    并释放 lease。
    停用/卸载只影响新建 Session；运行中 Session 保留构造时的
    discovery，不做热替换（v1，测试覆盖）。
19. **Knowledge domain 过滤结论（F2-T1 调查项）。**
    `createKnowledgeContextPort` 的调用上下文只有 `scope`
    （`packages/core/src/extensions/knowledge-context-adapter.ts`），
    不含 domain 维度，所以**不能**由该端口按 domain 过滤。F1 的
    `cognition.ts` 已在组合层包装 `search` / `discover` 并按允许的
    `knowledgeDomains` 过滤；`read` 只接受带 revision/contentHash 的
    锚定引用，Provider 合同没有 domain 字段可复核（F1 tracker §7.1）。
    F2 沿用该包装层：安装只为 enabled 包提供 domain 集合，卸载后
    domain 不再进入新 Session 的允许集合。不修改 L5 合同。

## 4. 批次划分与修改范围

| 批次 | 对应任务卡 | 范围 | 预期结果 | 提交 |
|---|---|---|---|---|
| 批次 1 | F2-T1 | `src/packages/{types,manifest,loader,digest}.ts`；manifest/asset 校验、9 项检查、install plan；测试 fixture（gridworld + 变异包） | `createPackageLoader().plan(moduleEntry)` 表驱动覆盖每项失败；无任何 store 写入 | `feat(composition): validate game package manifests` |
| 批次 2 | F2-T2 | `src/packages/{catalog,state-store}.ts` + `defineAdapterCatalog` / `createAdapterCatalog` | digest、原子写 + revision CAS、损坏 fail closed、upgrade available 标记；并发写冲突用例 | `feat(composition): persist adapter catalog and package state` |
| 批次 3 | F2-T3 | `src/packages/{admission-gate,lifecycle}.ts`；install / uninstall / enable / disable / retry / inspect / listCatalog | 状态机、步骤日志、幂等重试、故障注入、崩溃恢复、负向自治用例 | `feat(composition): install and uninstall game packages` |
| 批次 4 | F2-T4 | `src/session-runtime.ts` 可见性端口；`packages` 激活复核；测试 | enabled 派生名称空间/知识域；未启用拒绝；digest 变化拒绝；停用包 skill 不可见 | `feat(composition): gate session runtime on enabled packages` |
| 批次 5 | F2-T5 | `docs/extensions/package-lifecycle-operation-manual.md`；ADR 0029 附录；L3-B / L3-E 状态行；本 tracker | 每个操作的作用、成本、副作用、失败含义；Deferred → 已实现状态行 | `docs(composition): document package lifecycle operations` |

批次外事项（明确不做）：persona/初始目标/自驱调度（F3）、技能生命周期
Hook（F3a）、HTTP/SSE（F4）、网页端（F5）、真实游戏适配器（F6）、
upgrade 执行。

**提交策略**：批次内进度、评审与文档更新保持未提交，待本批次检查与审核
通过后一次性提交；只暂存本批次显式路径。其他未跟踪的计划文档（F0–F6、
codex 文档）不暂存、不删除。

## 5. 验收标准

1. Adapter Catalog 列出静态链接模块、读取其 manifest、计算模块
   digest / manifest digest，并标记 digest 变化后的「upgrade available」。
2. Package Loader 的 9 项检查全部实现，`plan` 不写任何 store；失败
   用例表驱动覆盖 schema、身份、依赖、路径、integrity、资产结构、
   base skill 一致性、runtime 信任与 learningSignals。
3. Install Saga 按 L3-E §3.1 执行：每步幂等、失败即停、可重试、
   mutationId 可复现；Knowledge 只经注入的 `KnowledgeStore.ingest/update`
   写入；L6 只经 Registry 写操作。
4. Package State Store 原子写入 + revision CAS；损坏 fail closed；
   重启后 `installing` → `install_failed` 可 retry；同内容重装全部
   skipped；不同内容重装 `registration_conflict`。
5. enable / disable / uninstall 语义与 L5/L6 append-only 一致：不删除
   知识、不 revoke 注册、derived skill 不删除、不夸大「卸载」。
6. gridworld 包完整跑通 安装 → 启用 → 创建 Session（F1 API）→ 停用 →
   卸载 → 重新安装，且每一步的证据（知识可查、L6 发布状态、状态记录）
   分别可查。
7. 负向测试：install / enable 不创建 Session、不启动 Run、不授予
   grant；未启用包不能创建 Session；allowlist/digest 不一致拒绝激活。
8. 新代码行与函数覆盖 100%，分支 ≥95%；无法通过公开 seam 到达的防御
   分支逐条记录。
9. 每批次通过 `code-review`（新模块/合同变更另加 `codebase-design`；
   信任与持久化批次视可用性加 `differential-review`），最终提交不含
   Claude 署名。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`

| 批次 | 状态 | 说明 |
|---|---|---|
| 批次 1 | 已完成 | Loader、manifest/digest 与表驱动测试落地；评审 3 轮（Standards + Spec，前两轮发现全部修复），结论 PASS |
| 批次 2 | 已完成 | Catalog 与 State Store 落地；评审 2 轮 PASS |
| 批次 3 | 已完成 | Gate 与 install/uninstall saga 落地；评审 2 轮 PASS |
| 批次 4 | 已完成 | Session 可见性接线落地；评审 2 轮 PASS |
| 批次 5 | 已完成 | 操作手册、ADR 附录与状态行更新；评审 3 轮 PASS（与本状态同一提交） |
| 验收补充 | 已完成 | F2 §1.6 单条完整链路测试；评审 2 轮 PASS（与本状态同一提交） |

### 批次 1 记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/packages/types.ts`、`manifest.ts`、
  `digest.ts`、`loader.ts`、`index.ts`：L3-E §2.1 九项检查、manifest
  结构校验、路径/符号链接逃逸拒绝、integrity 先于资产解析、模块与
  manifest digest、learningSignals v1 校验、install plan（不写任何
  store）。
- `packages/composition/package.json` 增加 `./packages` 与
  `./packages/*` 子路径；根入口导出 packages。
- 新增 `packages/composition/test/packages-loader.test.ts`：108 个
  用例（参考包、变异包、身份/digest 失败、版本集合方向、null 字段、
  符号链接、独立 digest 期望值、plan 不修改包目录）。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（composition） | 通过 |
| `node --test`（packages-loader） | 108/108 通过 |
| 覆盖率（新模块） | `manifest` 100/96.13/100；`digest` 100/95.35/100；`types` 100/100/100；`loader` 99.20/95.94/97.56 |
| 覆盖率例外 | `loader.ts` 208-213：`readPackageFile` 的词法逃逸分支在 `assertPackagePath` 之后不可达（防御）；函数覆盖 97.56% 对应一个 V8 合并的匿名模块记录 |
| 独立期望值 | 模块 digest 与测试中手工构造的 canonical JSON 一致；manifest digest 与原始字节 sha256 一致 |
| 干跑无写入 | 同一临时包在 plan 前后目录快照（路径/大小/mtime）完全相同 |

**评审**

- `code-review`（Standards + Spec 双轴）2 个并行子代理，共 3 轮。
- 第 1 轮已修复：digest 文档与实现不一致（改为 package.json exports 解析）；
  allowlist 报告改为完整身份绑定并新增可信模块谓词（check 8）；
  `skillRef` 字段命名；错误码逐项来源注释；`validation_failed` 等
  扩展码说明；progress 表状态；索引注释承诺；未标注的测试循环；
  `readApplicability` 重复冻结；`invalid` 命名歧义；`localeCompare`
  排序改为 canonical 对象键；缺失文件映射为 `integrity_mismatch`、
  其他 I/O 为 `io_error`；版本兼容方向按 L3-B §3.2 修正（scheme +
  Skill 集合必须被 Package 集合包含）；移除 Loader 对 contentHash
  的分配（plan 只携带规范化声明）；`?? []`/`?? {}` 不再接受 null；
  integrity 移到资产解析之前；补独立 digest 期望值与无写入断言；
  knowledge 端口 domain 过滤结论写入 §3.14。
- 第 2 轮已修复：allowlist 绑定补 `packageId`，与 tracker 声明一致；
  `InstalledPackageIdentity` 去掉未被读取的 `manifestDigest`；可信
  模块谓词的默认值写入 §3.13。评审记录改为 3 轮。
- 明确不采纳：把 digest 与 types 从批次 1 移走（plan 需要报告
  digest，T2 复用同一公式；已在 §3.3 记录理由）。可选字段展开重复
  与 `isRecord` 重复沿用仓库既有风格（判断项，非硬性规范）。
- 结论：第 3 轮复审（Standards + Spec）PASS。

### 批次 2 记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/packages/catalog.ts`：
  `defineAdapterCatalog`、`createAdapterCatalog`、trusted-module 判定、
  `toCatalogEntry`（upgrade available 标记）。
- 新增 `packages/composition/src/packages/state-store.ts`：
  `packages.json` 原子写 + revision CAS、结构校验 fail closed、崩溃
  状态归一化（`installing` → `install_failed`，`uninstalling` →
  `uninstall_failed`）、串行化 `mutate`。
- 新增 `packages/composition/test/packages-fixtures.ts`：从批次 1
  测试中抽出共享临时包 fixture；批次 1 测试改为引用它。
- 新增 `packages/composition/test/packages-catalog-state.test.ts`：
  45 个用例（持久化、原子写、并发、CAS、损坏文件、崩溃恢复、
  catalog 身份/digest/重复/非法模块、upgrade 标记）。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（composition） | 通过 |
| composition 全量测试 | 263/263 通过 |
| 覆盖率 | `catalog` 100/100/100；`state-store` 95.62/96.77/100 |
| 覆盖率例外 | `state-store` 343-349、356-363：写/rename 失败分支需要故障注入；365-371：非 Windows 的目录 fsync 分支，当前平台不执行 |

**评审**

- `code-review`（Standards + Spec 双轴）2 个并行子代理，共 2 轮。
- 第 1 轮已修复：trusted-module 判定扩展到完整 allowlist 身份
  （packageId / packageVersion / adapterId / gameId / runtimeVersion /
  moduleDigest / manifestDigest），Loader 传入基于解析后 manifest 的
  `TrustedModuleFacts`；`toCatalogEntry` 补充 packageId 比较；
  state store 拒绝非法 package key（含 `__proto__`），并对 record /
  step / history / allowlist / baseRegistration 统一拒绝未知字段；
  `commit` 与 `mutate` 抽出共享的 validated-write 尾部；allowlist
  只解析一次；fixture 内部 `isRecord` 不再导出；tracker 记录 T3 消费
  upgrade 标记、以及 CAS 的单写入者（D6）边界。
- 明确不采纳：`CatalogAdapterPackage` 与 `InstallPlan` 的字段重复
  （T2 卡片要求 catalog 形状；T3 的 `toCatalogEntry` 复用同一来源）。
- 结论：PASS。

### 批次 3 记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/composition/src/packages/admission-gate.ts`：
  open/draining/closed、`beginRun`、串行 `runExclusive`、有界排空。
- 新增 `packages/composition/src/packages/lifecycle.ts`：
  `createPackageLifecycle`（listCatalog / inspect / plan / install /
  enable / disable / uninstall / retry / resolveActivation）；分步 saga
  （knowledge → register → validate → publish → commit）；uninstall
  （disable_releases）；L6 注册/验证/发布/停用全部经 Registry 上下文；
  Knowledge 只经注入的 `KnowledgeStore.ingest/update`；跨包 contract
  唯一性；崩溃后 `retry` 续跑；`packages` 激活复核。
- `PackageRecord` 增加 `contractRefs`；State Store 校验同步。
- 新增 `packages/composition/src/packages/serialize.ts`：State Store 与
  lifecycle 共享的串行队列。
- 新增 `packages/composition/test/packages-lifecycle.test.ts`：65 个
  用例（安装/启用/停用/卸载/重装、precheck 步骤记录、步骤跳过与续跑、
  故障注入映射、跨包冲突与重校验失败、gate 排空/超时、知识 update
  路径与非英文 exists 错误、派生技能计数、状态冲突、激活复核、冻结的
  providerRegistrationRevision 公式、负向无 Session/Run 证据）。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（composition） | 通过 |
| composition 全量测试 | 336/336 通过 |
| 覆盖率 | `admission-gate` 100/100/100；`lifecycle` 100/96.91/100（最终全量口径）；`serialize` 100/100/100 |
| 覆盖率例外 | 无（四个 `throw error` 防御分支通过故障注入覆盖；默认 `now`/`clock` 由专门的测试覆盖） |
| 派生技能事实 | Registry 读取失败时 `affectedDerivedSkills` 返回 `null`（未知），**不**报 0 |
| 负向自治 | install/enable 后 `dataDir/sessions` 为空、pending journal 为空（无 Session、无 Run）；lifecycle 没有任何 grant 依赖，grant 表结构上不可能被改动 |
| 知识写入 | 安装后 `knowledge.search` 立即读到网格与 token 文档；已存在文档走 `update` |

**评审**

- `code-review`（Standards + Spec 双轴）2 个并行子代理，共 2 轮。
- 已修复：`affectedDerivedSkills` 在 Registry 读取失败时返回 `null`
  （未知）而不是 0；覆盖率例外更正并新增默认 `now`/`clock` 测试；
  `isDocumentExists` 只依赖 code + field，不依赖错误文本语言；
  `providerRegistrationRevision` 改为 L3-C §2.3.2 冻结公式并加独立
  测试；`expectedRevision: 0` 前先用 `listAuthorized` 证明该
  `(namespace, skillId)` 身份是新的，否则 `registration_conflict`；
  成功安装记录 `precheck` 步骤（预校验失败仍不写任何 store）；
  未注入 `isPackageInUse` 时在 history 记录 `in_use_check: unavailable`；
  publish 证据改为真实 published/reused 计数；gate/state 错误映射与
  串行队列抽出共享实现；负向自治测试增加 pending journal 为空。
- 明确不采纳：`recordValidation` 的 diagnostics 在 validator 返回
  `valid` 时类型上就是空数组，`[]` 即真实结果；`resolveActivation`
  属于 T4 的激活复核，提前放在 lifecycle 是为了让“enabled + allowlist
  + catalog digest”规则只有一个实现，T4 直接复用。
- 第 2 轮已修复：全量测试数字更正为 336/336；负向自治说明补充
  “lifecycle 无 grant 依赖”。
- 结论：PASS（Standards + Spec 第 2 轮均通过）。

### 批次 4 记录

实施时间：2026-11-20。

**修改**

- `session-runtime.ts`：新增 `PackageActivationPort` 与
  `SessionPackageActivationError`；`allowedNamespaces` 改为可选；
  创建 Runtime 前调用 `resolveActivation`，派生命名空间，合并 enabled
  domain 与可信 `deploymentKnowledgeDomains`；显式值表示最小权限
  收窄（校验子集后使用显式值）；空作用域拒绝；所有失败在创建 Session
  前抛出并释放 lease。
- `PackageActivationInput` 提取到 `packages/types.ts`，
  `PackageLifecycle` 与 `PackageActivationPort` 共用同一形状。
- 新增 `packages/composition/test/packages-session-visibility.test.ts`：
  11 个用例。单元：派生作用域、显式子集、超集拒绝（namespace /
  knowledge domain）、部署级知识域（有/无 packages 两种模式）、
  未启用拒绝、无端口/空作用域拒绝。
  集成：真实 install → enable → 创建 Session → `capability__list` 读到
  `grid.move_step`；**运行中 Session 在 disable 后继续保留构造时的
  discovery**；disable 后新建 Session 被拒；digest 变化后拒绝。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（composition） | 通过 |
| composition 全量测试 | 347/347 通过 |
| 新增分支覆盖 | 激活派生、显式收窄、部署级 domain（含无 packages 模式）、子集校验、错误码传播、lease 释放（每个拒绝用例均断言 activeCount=0）、运行中 Session 稳定性均由新用例覆盖 |
| 模块级覆盖率 | `session-runtime` 97.15/92.78/86.21；未覆盖行均为 F1 已记录的 observer/防御分支（232-233、387-392、520-523、587-590、607-610），不是 T4 新增代码 |

**评审**

- `code-review`（Standards + Spec 双轴）2 个并行子代理，共 2 轮。
- 第 1 轮已修复：部署级知识域与 enabled domain 合并（有/无
  `packages` 两种模式都生效）；显式作用域校验后作为最小权限收窄使用，
  不再被覆盖；运行中 Session 在 disable 后继续保留构造时的 discovery
  （集成测试覆盖）；`PackageActivationInput` 提取为共享类型；子集校验
  抽为 `assertSubset`；所有拒绝路径断言 lease 已释放；文档数字与覆盖率
  校正。
- 说明：Standards 第 1 轮看到的是修复过程中的瞬时失败状态；根因是
  脚本化模型复用了 tool call id，已改为按 Run 跟踪 pending id。
- 结论：PASS（Standards + Spec 第 2 轮均通过）。

### 批次 5 记录

实施时间：2026-11-20。

**修改**

- 新增 `docs/extensions/package-lifecycle-operation-manual.md`：三个
  对象、状态机、每个操作的作用/成本/副作用/失败含义、准入闸门、
  持久化布局、Session 可见性、v1 不支持项、digest/allowlist 语义、
  失败码表与排障顺序。
- `docs/adr/0029-application-composition-and-adapter-module.md` 增加
  附录 A：module/manifest digest 公式、allowlist 身份绑定、
  providerRegistrationRevision 引用、Session 激活复核。
- `docs/architecture/l3-composition-and-trust-boundary.md` §13 与
  `docs/architecture/l3-game-integration-package-spec.md` §9 的
  “Deferred → 已实现”状态行更新，结论不变。
- `docs/tasks/framework-integration/README.md` §9 F2 状态改为已完成。

**验证**

| 检查 | 结果 |
|---|---|
| 文档一致性 | 手册中的状态、失败码、digest 与 allowlist 语义逐项对照代码与 tracker |
| 代码/测试 | 本批为文档更新；composition 全量 347/347 保持通过 |
| 未改变结论 | 只更新状态行；外部包/签名/沙箱、物理删除、热替换、升级执行仍为不支持/Deferred |

**评审**

- `code-review`（Standards + Spec 双轴）2 个并行子代理，共 3 轮。
- 第 1 轮已修复：空的 knowledge domain 集合与空 Skill namespace 区分；
  README 的提交措辞；F4（控制面 API）与 F5（UI）归属；ADR A.1 补
  string 形式 `exports`；闸门“前置检查 vs 状态变更”措辞；身份检查不再
  声称“证明”新身份（candidates 不计入，CAS 兜底）；升级行明确 v1 无
  升级操作；失败列表标注非穷尽；ADR 记录 `canonicalizeJson` 复用决定；
  L3-B schema 测试行改为“部分实现（手写结构校验）”；L3-E 状态行加范围
  限定（saga 到 publish/commit；激活发生在 Session 创建；不做热替换）。
- 第 2 轮已修复：手册明确只有 `discover` / `search` 按 domain 过滤；
  `read` 只接受带 revision/contentHash 的精确锚定引用，已持有的锚定
  引用仍可读（L5 合同没有 domain 字段）。
- 第 3 轮：两轴 PASS。
- 结论：PASS。

### 验收补充记录

实施时间：2026-11-20。

**修改**

- `packages/composition/test/packages-session-visibility.test.ts`：把
  T4 集成用例扩展为 F2 §1.6 的**单条完整链路**：install → enable →
  创建 Session（`capability__list` 可见 base Skill）→ disable → 卸载 →
  重新安装 → enable → 再次创建 Session。运行中 Session 在 disable 后
  继续保留 discovery；新建 Session 在 disable 期间被拒。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（composition） | 通过 |
| composition 全量测试 | 347/347 通过（visibility 11/11） |
| 证据链 | 每一步断言状态记录；knowledge 可查；reinstall 复用现有 release 并如实记录 `disabled`；不声称 release 被重新激活 |

**评审**

- `code-review`（Standards + Spec 双轴）2 轮。
- 第 1 轮已修复：链路内断言 reinstall 复用 `disabled` release（不声称
  重新激活）；reinstall 后再次 `knowledge.search` 读到文档，使证据行
  与测试一致；第二次 Session 只声称“可创建”，不声称 Skill 可见性。
- 第 2 轮：两轴 PASS。
- 结论：PASS。

### 专项评审记录（F2 完成后补做）

**codebase-design（架构）**
- 模块深度：`loader`、`state-store`、`admission-gate`、`lifecycle` 都是
  小接口 + 大实现；`PackageLifecycle` 的 8 个方法与 F2 §3.5 一致，没有
  为测试扩张接口。
- 接缝：`PackageActivationPort` 有真实适配器（lifecycle）与测试 fake，
  是真实接缝；`serialize` 有两个真实调用方，保留；`defineAdapterCatalog`
  虽薄，但它是部署静态文件的规范接缝，不删除。
- 依赖方向：core / capabilities / cognitive-resources / execution 没有
  反向导入 composition；gridworld → `@ludens/composition/adapter-module`
  是 ADR 0029 已批准的合同归属，不属于 F2 新引入的违反。
- 判断项：`lifecycle.ts` 较大，集中了 saga、L6 适配、知识写入与激活
  投影；当前只有一个调用方族，拆分会把 working-record 不变量分散。
  若 F4 增加更多操作关注点，再按内部上下文拆分。
- 结论：无阻塞结构问题。

**differential-review（信任边界与持久化）**
- 报告：[evidence/f2-differential-review.md](../tasks/framework-integration/evidence/f2-differential-review.md)
- 结果：0 CRITICAL / 0 HIGH / 1 MEDIUM（v1 接受的并发激活窗口）/
  3 LOW / 5 INFO；Recommendation APPROVE。
- MEDIUM：`resolveActivation` 与 `createSession` 不在 lifecycle 的串行
  路径内，可信操作者的并发 disable 可能让一个新 Session 在停用后完成
  创建。不授予额外权限；F3/F4 需串行化或持激活租约（见 §7.8）。
- LOW：Loader 默认信任谓词（直接库调用方）；integrity 与解析的二次
  读取（需要本地写权限）；资产大小/深度上限缺失（外部包才会成为问题）。

## 7. 遗留问题与后续跟进

（随批次记录；不擅自扩大范围。）

1. **upgrade 执行**：v1 只在 `listCatalog` 中标记「有新版本」；升级
   顺序（L3-B §7.3）不在本阶段实现。
2. **跨包 contract id 唯一性**：Loader 校验包内唯一；跨已安装包的
   冲突在安装时对照 Package State Store 记录检查，不扫描 L6 全量。
3. **Session 在用判定**：F2 提供显式接缝；真实接线在 F3/F4。
4. **可见性热更新**：停用/卸载只影响新建 Session；运行中 Session
   保持其构造时的 discovery（v1 明确不做热替换）。
5. **外部集成（F3/F4/F6）**：F3/F4 需要注入真实的 `isPackageInUse` 并
   与 Session Driver 共享同一个 `AdmissionGate`；F4 的 `listCatalog` /
   `inspect` 直接消费 F2 API；F6 的 Minecraft 适配器按同一
   `GameAdapterModule` 合同注入。
6. **L6 release 重新启用**：L6 没有 re-enable/同 ref 重发布；同内容
   重装的 release 状态如实为 `disabled`。若产品需要“卸载后可恢复
   active”，必须单独立项修改 L6 合同（需批准），F2 不伪造该状态。
7. **跨进程并发**：`packages.json` 为单写入者；跨进程锁不在 v1 范围。
8. **激活竞态（differential-review MEDIUM）**：`resolveActivation` 与
   `createSession` 不在 lifecycle 的串行队列内。可信操作者的并发
   disable/uninstall 可能让一个新 Session 在停用后完成创建。F3/F4 应在
   控制面把“创建 Session”与“停用/卸载”串行化（或由 lifecycle 提供
   激活租约）。不授予额外 grant；v1 接受并记录。
9. **信任边界 LOW 项**：Loader 的 trusted-module 谓词对直接库调用方默认
   信任；integrity 校验与资产解析是两次读取；除 `gameSpecific` 外没有
   资产大小/深度上限。前两项只在直接库调用或本地写权限下成立；第三项
   在支持外部包前需要补充（需新 ADR）。

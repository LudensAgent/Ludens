# Platform Consolidation (L4 + L5 + L6 → L3 前置基线) — 任务台账

> **任务性质**：跨分支整合与跨层架构审计，不是重写 L4/L5/L6，也不是实现 L3 Adapter。
> **执行依据**：`ludens-platform-consolidation-and-cross-layer-audit-guide-zh.md`（外部审计指导）。
> **目标分支**：`integration/l3-platform`。
> **领域状态来源**：L4 / L5 / L6 各自唯一任务台账仍然有效；本文件只记录整合批次、冲突、审计发现和最终基线，不复制领域台账。

## 0. 规则

- 保留 Agent 自主决策、执行辅助有界、证据优先（见 `AGENTS.md`）。
- 不实现 Adapter、不新增 L3 公共 API、不重写 L4/L5/L6、不直接合并到 `main`。
- 不覆盖、不重写、不 force-push、不删除源分支。
- Core 组合文件逐项语义合并，禁止整文件 `--ours` / `--theirs`。
- 每批次：定向测试/类型检查 → 强制 `code-review` → 修复 → 复审通过 → 独立 commit。
- 文档批次提交统一放到最后（用户指示）。

## 1. 基线（PC-0）

| 项 | 值 |
|---|---|
| 整合分支 | `integration/l3-platform` |
| 创建时间 | 2026-11-18 |
| 基底 | `origin/dev/execution` = `4e1561d43cfd17991f3e51d7825eaffd5d5ab054` |
| L5 源 | `origin/dev/cognitive-resources` = `d6a5a40ee121a5e109c58c778a20e295abccc34f` |
| L6 源 | `origin/dev/cability-system` = `5b677015c9d777bb4c434f3adf47515905a2b499` |
| L7 基线 | `origin/main` = `79d3255`（`dev/mind-runtime` 同提交） |
| 执行工作树 | `E:/LudensAgent/Ludens/.claude/worktrees/l6-6a-f66` |
| 其他工作树 | 主仓 `dev/execution`、`Ludens-cognitive-resources`（`dev/cognitive-resources`） |
| 工作区 | 干净；未提交：本任务文档 |
| Node / npm | v24.14.1 / 10.9.0 |
| 远端核对 | 三个源 HEAD 与审计指导一致 |

## 2. 批次计划

| 批次 | 内容 | 主要交付 | 通过条件 | 状态 |
|---|---|---|---|---|
| PC-0 | Baseline & Safety | 分支 SHA、worktree、工作区状态 | 无覆盖风险 | 完成 |
| PC-1 | Merge L5 | `packages/cognitive-resources`、L5 Core adapters、L5 docs | L5 package 结构与测试可用 | 完成（`4e00051`） |
| PC-2 | Merge L6 | 最新 capabilities、Core Skill 接线、L6.6 门禁 | L6 最新代码/文档保留 | 完成（`e88ab28`） |
| PC-3 | Workspace & Core Composition | 四 workspace、Core exports/runtime/events | 类型正确、单一注册与生命周期 | 完成（验证型，无源码变更） |
| PC-4 | Cross-Layer Audit | 资产流、执行链、观察、身份、权限、恢复、依赖 | 无未解释的边界冲突 | 完成（审计记录见下） |
| PC-5 | Targeted Fixes | 只修复整合引入或审计确认的缺口 | 定向测试 + Review PASS | 完成（`fc19c10`） |
| PC-6 | Final Verification | 全仓 typecheck/tests、文档同步 | DoD 全部满足 | 完成（PC-6 时 2459 pass；PC-5 closeout 后 2460） |
| PC-7 | L3 Design Input | L3 Open Decisions 与合同输入矩阵 | 不新增未经批准的 API | 完成（仅文档） |

## 3. 执行记录

### PC-0 Baseline & Safety

- 核对远端 HEAD：全部与指导一致。
- `integration/l3-platform` 此前不存在；源分支均保留。
- 本执行工作树原为干净的 `dev/cability-system` 检出，已切换到新建整合分支；PC-0 检查时源分支 ref 未改动。后续远端快进事件与恢复见第 7 节。
- 结论：可以开始合并。

### PC-1 Merge L5

- 起点：`4e1561d`（`origin/dev/execution`）；合并源：`d6a5a40`（`origin/dev/cognitive-resources`）。
- 合并方式：`git merge --no-ff --no-commit origin/dev/cognitive-resources`，逐项语义整合。
- 冲突与解决：
  - `package.json`：workspaces 取并集（capabilities、cognitive-resources、core、execution）。
  - `packages/core/package.json`：dependencies 取并集（capabilities、cognitive-resources、execution）。
  - `package-lock.json`：不手工拼接；先取基线版本，合并 manifest 后执行根 `npm install` 重新生成（仅新增 14 行，无依赖版本漂移）。
- 自动合并核对：`packages/core/src/extensions/index.ts` 同时保留 L5 Memory/Knowledge/World 导出与 L6/Core `capability-provider` 导出；`validation.ts` 为 L5 扩展 codec。
- 未被覆盖：`packages/execution/**`、`packages/capabilities/**`、`core/skill-execution`、`core/skill-management`、`capability-provider.ts`、L6.6/L4-CG 文档均与基底一致。
- L5 依赖边界：`packages/cognitive-resources` 不导入 Core/L4/L6/游戏 SDK，无跨包相对路径越界。
- 验证：`cognitive-resources` typecheck 0、tests 260 pass；`core` typecheck 0、tests 1810 pass；`npm ls --workspaces` 四个 workspace link 正确。
- Code Review：
  - 强制 skill：`code-review`（Standards + Spec 双轴）。
  - 第 1 轮：Standards PASS（无硬性违规；仅继承代码的判断性 smell）；Spec 发现 2 项有效问题——(1) lockfile 更新未 staged；(2) L5.3 台账状态行仍为 In Progress / Final Review，与 Final Acceptance/Freeze 记录矛盾。
  - 修复：staged lockfile；按 L5.3 Final Acceptance/Freeze 证据将台账状态校准为 Complete / World API Frozen（仅文档，不改领域结论）。
  - 第 2 轮（delta）：聚焦上述修复，PASS。
- 遗留（进入 PC-3）：L5 Provider 的 runtime 注册/lifecycle；P3 ContextPort 与 P7 ResourceProvider 的 single-producer 接线约束需在 Core 组合层落地（W53-35）。
- 接受项：`docs/implementation/l5-0-g-v3-alignment.md` 为 L5 分支既有实施记录，随包保留，不视为范围扩张。
- 结束 SHA：`4e00051`（`merge(l5): integrate cognitive resources into platform baseline`）。

### PC-2 Merge L6

- 起点：`4e00051`；合并源：`5b67701`（`origin/dev/cability-system`）。
- 结果：`git merge --no-ff --no-commit` 无冲突。L6 相对共同祖先 `176fc81` 仅有 1 个 docs 提交，代码已包含在基底中。
- 内容：`docs/tasks/l6-6-a-baseline-and-integration-freeze.md`、`docs/tasks/l6-capability-system.md`；后者同时保留 L4 A--F Finalization 小节（来自 L4 基底）。
- 保真核对：`packages/capabilities`、`core/skill-management`、`core/skill-execution`、`capability-provider.ts`、`core/runtime`、`core/events` 与 L6 源一致；L5 文件、ADR 0020--0023 未受影响。
- 门禁核对：L6.6-B 仍为 Blocked；L6.6 整体未 Complete；L4-CG-06/07 仍 Not accepted。
- Code Review：
  - 强制 skill：`code-review`（Standards + Spec 双轴）。
  - 第 1 轮：Spec PASS。Standards 发现 1 项有效问题：L6.6-A/L4-CG 文档中的 L4 代码行号写于 A--F 前版本，合并后指向错误代码；另 1 项 ADR 0019 §2.1 引用经核实正确，已驳回。
  - 修复：将 L4-CG-02/03/04/05/07/08/10/11/12/14 与 §3.3/§3.5 引用重锚到整合树（符号名 + 当前行号），并在两处表格加注；将 “execution 123 pass” 标为 A--F 前历史（A--F 后 137）。
  - 第 2 轮：Spec PASS；Standards 指出 `contracts.ts` 三处锚点偏移（:186/:190/:222/:268）及一处遗漏历史标注，已修复。
  - 第 3 轮（final delta）：双轴 PASS。Standards 仅留一个非阻塞精度 nit（请求类型范围 `:123-143` 应为 `:123-140`），内容正确，记录不阻塞。
- 结束 SHA：`e88ab28`（`merge(l6): preserve capability gates and l4-cg completion matrix`）。

### PC-3 Workspace & Core Composition

- Workspace：根 `package.json` 四个 workspace；`npm ls --workspaces` 四个 link 正确；lockfile 由根 `npm install` 生成。
- Core manifest/exports：`@ludens/core` 依赖 capabilities/cognitive-resources/execution；`extensions` barrel 同时导出 L5 Memory/Knowledge/World adapter、World State Resource Provider 与 L6/Core `capability-provider`。
- P3/P7 组合路径：
  - P3：`context.ports` 由组合层提供；adapter 侧 `getContextPorts()` 从 P7 ResourceService 派生，并用 `isAvailable` 只暴露确有已提交 provider 的 source。
  - P7：`adapter.generalProviders` 先于 adapter 注册；adapter 自身 provider 在 activate 时注册；provider id 重复被拒绝。
  - 冲突语义：adapter 派生 port 优先于 caller port（既有合同，`adapter.test.ts` 已覆盖）；同一 source 不得同时接 L5 direct P3 adapter 与 P7-derived port（README/ADR 0020 约束，W53-35 仍为接线约束）。
  - trusted scope/actor/world：由组合层在创建 adapter 时绑定，模型参数不能提供。
- L5 provider 生命周期：domain provider 由应用组合持有，Runtime 只借用；`generalProviders` 注册的 provider 不经 Runtime 关闭。此语义与现有 borrowed 规则一致。
- 验证：根 `npm run typecheck` 四 workspace exit 0；capabilities 251 pass；core 1810 pass；cognitive-resources 260 pass；execution 137 pass（分 workspace 运行）。
- 源码变更：无。现有组合面已能无歧义表达 P3/P7 路径，未新增 API 或选项。
- 遗留（进入 PC-4/PC-5）：single-producer 仅有文档约束，无运行时拒绝；如需 fail-closed，需另行批准公共行为变更。

### PC-4 Cross-Layer Audit

依据指导 §7 以真实代码为准完成 A--G 七项审计。证据等级只到 E0/E1（少量既有 E2）；未执行真实 Adapter，故不声称 E4/E5。

#### Audit A — 资产与注册流

- **Fact**：仓库没有 Game Package loader/manifest/签名/导入器；唯一的 manifest 是 Core `GameAdapterManifest` 与无关的 `ToolPackageManifest`。L5 Knowledge 只接受显式 ingestion，contentHash 由 LF 归一化文本计算，revision 绑定 parser 版本 + contentHash + 元数据指纹。L6 `registerBase` 接收已类型化的 `SkillDefinitionInput`，无包文件解析器；`providerId` 来自可信 `RegistryContext`，`contentHash` 由 L6 计算，`gameVersionRequirement` 在 resolve 时匹配。`BaseImplementationIdentity` 由注册方声明，L4 在 admission 时要求精确相等。无第二套 Skill Registry 或 Knowledge Catalog。
- **Decision**：Game Package → L5/L6 导入路径属于未来 L3 composition，不在本阶段实现；L5 knowledge `providerId` 与 L6 registry/namespace 是独立身份，无隐式映射。
- **Gap**：无包 manifest/完整性/版本适用性校验；无生产 composition root 构造 SkillRegistry/RegistryContext；Base implementation identity 为注册方自述；`"stale"` resolve 状态已声明但无 Resolver 路径返回（台账已记录由 L4 admission 承担）。
- **Deferred**：L3 包签名、完整性、可执行代码隔离、跨 Session Adapter 共享。

#### Audit B — Skill 执行链

- **Fact**：`skill__execute` 只接受精确 SkillRef + inputs，模型不能提供 binding/grant/executionId；Resolver 生成固定描述且不创建 executionId；P6 分配 executionId，L4 派生 operationId；material 先于 dispatch 持久化；L4 admission 复核指纹、环境、实现身份、命名空间和 grant；unknown 不重放；request accepted / execution completed / observed effects / goal 分离。
- **Decision**：P6 拥有 Journal/Notice/executionId，L4 拥有 material/report/operationId；单一 execution port（`context.execution.port` 优先）。
- **Gap**：仓库内没有生产 composition root 同时注册 Discovery/Management/Execution 工具与 `SkillExecutionPort`，端到端链路仅测试验证；无真实 `SkillAdapterPort` 实现——属于 L6.6-B（Blocked）。
- **Deferred**：Adapter 内部原子动作的有界性由 Adapter 合同约束，L4 不可观察其子步骤。

#### Audit C — Knowledge / World Observation / Execution Evidence

- **Fact**：Knowledge 与 World 是独立领域和独立 P3 port；World 只接受显式有界 observation；未观察/unknown/stale 分别表达，stale 保留 lastKnown；observation 带 sourceId、world/generation、sourceSequence、observedAt、provenance、idempotency；事件 ingress 不直接写入 World；L4 结果经 `worldObservationFromExecutionResult` 强制 `reported`。
- **Gap**：adapter identity 在 observation 内自述，可信 allowlist（`trustedSourceIds`）是可选项，composition 必须提供；`worldObservationFromExecutionResult` 无生产调用点，L4 report → L5.3 桥未接线；`recordedAt` 由调用方提供；若干声明的事件类型（`world_generation_changed` 等）从未发出。
- **Deferred**：真实 observation 来源与 L3 映射。

#### Audit D — 环境身份与绑定

- **Fact**：审计列出 14 类身份的当前归属与创建点（见审计原始记录）：Game Package ID/version 不存在；adapterId/gameId/gameVersion 在 manifest；environmentRevision 在 L4 快照/固定描述/World identity/knowledge applicability 分别存在；worldId/generation 由调用方提供；portId/scopeId 由 L4/P6 binding 校验；environmentBindingId 在 P5 signal 校验；providerId 在领域合同；SkillRef 在 L6；BaseImplementationIdentity 在 L4 admission 精确匹配；executionId 由 P6；operationId 由 L4 派生。
- **Gap**：无 Game Package 身份；`ResourceBinding.worldKey` 与 `WorldIdentity.worldId` 无映射；manifest `gameId/gameVersion` 未与 L4 环境快照核对；`environmentBindingId`、portId、worldId 为并行身份，无统一映射；缺省 generation 静默复用 `"default"`；`world` 不在 `PROVIDER_DOMAINS`，World identity 构造未经通用 parser；`worldSessionId`/`gameAdapterId` 未映射到 worldId/worldKey。
- **Deferred**：身份映射矩阵作为 L3 设计输入。

#### Audit E — 授权与安全

- **Fact**：Adapter manifest 不授予权限；Knowledge provenance 只是元数据；Skill 定义无权限字段；Registry 权限只来自可信 `RegistryContext`；模型 payload 不能提供 actor/scope/grant/binding；L4 每个 base action 前重检 grant；无动态代码执行/包代码加载路径。
- **Gap**：RegistryContext 仅做形状校验，可信性取决于 composition；Base implementation identity 为自述（与 Audit A 同）；无包级签名/安装审批（未实现，也不在本阶段实现）。
- **Deferred**：未来包可执行代码的信任、签名、隔离与安装审批。

#### Audit F — 生命周期与恢复

- **Fact**：所有权矩阵明确（SDK 连接/实现目录/operation ledger/observation cache = Adapter；L5 store = L5 + composition；L6 registry = L6；L4 material = L4 composition；P6 journal/notice = Core P6；per-session binding = Core P5；MindRuntimeInst = Core）。initialize 分阶段回滚；shutdown 幂等且顺序固定；borrowed 资源不关闭；L4 prepared 重试、dispatching 对账且 unknown 不重放。
- **Gap**：
  1. Adapter event source 绕过 per-session binding（PC-5 已修复）。
  2. reconnect 可静默采纳新 sourceEpoch（本次未改，记录为后续决策）。
  3. L5 source cursor 与 P5 sequence 无映射/交叉校验。
  4. 连接重建无法检测错误 world generation（环境快照无 worldId/generation）。
  5. P6 恢复把 prepared 留作 pending 并要求重新授权，L4 允许 prepared 重试；恢复只对账 P6，存在跨层状态不一致风险。
  6. L4 operation ledger 属 Adapter，L4 仅可选查询；跨进程持久化边界未证明。
  7. Core 不构造/关闭 L6 registry store 或 L5 provider store（borrowed）。
- **Deferred**：P6/L4 prepared 语义统一、跨进程恢复、真实重连 epoch 与 world generation 绑定，归 L4-CG / L6.6-B / L3 设计。

#### Audit G — 依赖方向与包边界

- **Fact**：manifest 方向正确（execution → capabilities；capabilities/cognitive-resources 无依赖；core → 三者）；静态扫描未发现下层导入 Core、跨包 `src` 相对穿透或游戏 SDK 导入；L5 有测试强制的依赖 fence；examples 直接导入 Core 源码，属文档化的本地例外。
- **Gap**：capabilities/execution 的依赖 fence 仅文档化，无同类测试；ADR 0019 的早期导出决策与当前 13 个 exports/Resolver 公开状态存在文档漂移；`"stale"` 已说明。
- **Decision**：manifest 是强制依赖权威；examples 不构成包边界。

#### PC-4 结论

- 合并后的语义边界总体一致：Knowledge / World Observation / Execution Evidence 分离，L4 保持执行辅助，L6 只管理 Skill 资产，L5 不复制游戏真值。
- 结构性问题集中在 **尚未实现的 L3 组合层**（Game Package、真实 Adapter、生产 composition root）与 **L6.6-B/L4-CG 门禁**，不应在本阶段用临时补丁掩盖。
- 唯一在本阶段安全可修的跨层缺口是 adapter event source 的 per-session binding，已在 PC-5 修复。

### PC-5 Targeted Fixes

本轮唯一修复：adapter-provided event source 接入 per-Session binding（经用户批准，属跨层行为变更）。

- 修改：`packages/core/src/runtime/runtime.ts` — `extensions.getEventSource()/getEventNormalizer()` 不再进入裸 `createEventIngress`，改为 `createSessionEventBinding({ sessionId, source, normalizer, publisher, onDiagnostic?, onError? })`，并与其他 ingress 一起 start/stop/reconnect/dispose。订阅顺序与原来一致（`events.sources` → adapter source → `sourcesForSession`）。
- 测试：`packages/core/test/runtime/event.test.ts` — 既有 adapter ingress 用例的 signal 补上正确 `source`；新增用例覆盖 foreign session（`stale_session` + 不触发 wakeup）、重复事件（`duplicate_event`）、旧 epoch（`stale_epoch`）。
- 验证：Core typecheck exit 0；event 21 pass；全 Core 1811 pass。
- Code Review：
  - 强制 skill：`code-review`（Standards + Spec 双轴）。
  - 第 1 轮：双轴 PASS，无 blocking finding。
- 已记录的非阻塞判断项/限制：
  1. adapter path 没有可信 `environmentBindingId`，因此 `stale_binding` 检查不启用；不得把 worldKey/portId 冒充 environment binding，映射留给 L3 设计。
  2. 新合同更严格：Adapter normalizer 产生的 `GameSignal.source` 必须等于 `GameEventSource.id`，否则按 `stale_source` 丢弃；这是 binding 的既有身份语义。
  3. foreign-session 的 adapter signal 现在以 `stale_session` 诊断丢弃，不再经 `onEventError` 报 `session_not_active`。
  4. `events.sources`（`context.eventSources`）仍使用裸 ingress；本条只覆盖 adapter source，调用方自带的显式 source 由调用方负责 per-session 隔离。
  5. Standards 提出 binding wrapper 可省略、binding 选项构造可抽 helper；为保持与既有 `sourcesForSession` 分支一致且不扩大范围，本轮不重构。
- 结束 SHA：`fc19c10`（`fix(runtime): bind adapter event sources per session`）。

### PC-5 Closeout

- **Code baseline**：`41cb5f2`（复核时 HEAD）；`fc19c10` 为其祖先；基线树干净（本收尾 delta 待提交）；未在源分支操作。
- **Review baseline**：`fc19c10` 的 adapter source binding 修复 + 本轮收尾（最小共享 source 测试、接口说明、本记录）。
- **Rechecked paths**：
  - `packages/core/src/runtime/runtime.ts`：adapter source 仅经 `createSessionEventBinding` 接入，使用当前 `session.id`、成对的 source/normalizer、`context.ingressPublisher`，并透传 diagnostic/error；binding 进入同一 `ingresses` 集合。
  - `createSessionEventBinding`：start/stop/reconnect/dispose 转发给内部 ingress；dispose 只释放订阅，不关闭 borrowed source。
  - 生命周期：`startIngresses` 部分失败回滚已启动 ingress；组合构造失败与 Session 关闭均 dispose 全部 ingress；`dispose` 幂等。
  - 多 Session：同一 source 的不同 Session 各自创建 binding；关闭一个 Session 只释放其订阅。
- **Tests executed**（本轮实测，非引用旧结果）：
  - `npm run typecheck --workspace @ludens/core` → exit 0。
  - `node --test packages/core/test/runtime/event.test.ts` → 22 pass。
  - `node --test packages/core/test/events/source-binding.test.ts` → 12 pass。
  - `npm test --workspace @ludens/core` → 1812 pass / 0 fail。
- **Result**：接线、生命周期与 borrowed 所有权复核通过；新增最小用例直接证明共享 source 的两个 Session 独立订阅、关闭一个不影响另一个；无回归。
- **Confirmed limitations**：
  - **A**：adapter binding 未提供可信 `environmentBindingId`，因此 `stale_binding` 检查不启用；不得用 `portId`/`scopeId`/`worldKey`/`worldId`/`adapterId` 冒充。
  - **B**：`context.eventSources` 仍使用裸 `EventIngress`；调用方负责其 Session 路由/隔离契约，Core 不为它建立 binding。
  - **C**：`reconnect` 仍按现有算法重置 epoch 状态，可能采纳新 `sourceEpoch`；本轮不改变。
  - **D**：Adapter normalizer 产出的 `GameSignal.source` 必须等于 `GameEventSource.id`，否则按 `stale_source` 丢弃；不添加自动覆盖或别名。
- **Explicitly unchanged semantics**：未修改 `createSessionEventBinding` 的 epoch/reconnect 算法；未修改 `context.eventSources` 接入策略；未引入 environment/world identity 新合同；未修改 L4/L5/L6 领域实现；未新增公共 L3 API。
- **Follow-up owner**：environmentBindingId / world-epoch 映射 → L3 Architecture Freeze；P6/L4 prepared 与 operation ledger → L4-CG / L6.6-B；`context.eventSources` 隔离责任 → Core API / L3 composition。
- **Commit**：test `08b6c2a`；interface docs `4cc0687`；本记录随 docs commit 提交。

### PC-6 Final Verification

- 根 `npm run typecheck`：四个 workspace 全部 exit 0。
- 根 `npm test`：capabilities 251 pass；cognitive-resources 260 pass；core 1811 pass；execution 137 pass；合计 2459 pass / 0 fail（PC-6 当时结果；PC-5 closeout 新增 1 个共享 source 测试后为 core 1812、总计 2460）。
- 工作区检查：代码提交后仅剩 docs 变更（本任务文档、L5 台账状态校准、ADR 0019 出口校准）；无其他贡献者文件、无未跟踪代码。
- 最终代码树：`packages/execution` 与 `packages/capabilities` 的 L4/L6 实现保留；`packages/cognitive-resources` 与 Core L5 adapter 保留；PC-5 的 P5 binding 修复包含在最终树。
- 证据等级：编译/测试/静态审计 = E0/E1；既有受控组合测试可视为 E2；无真实 Adapter/游戏/模型自主运行，不声称 E4/E5。
- 未运行：真实 Adapter E2E、跨进程长时间恢复、真实模型自主行为。

### PC-7 L3 Design Input

本阶段不实现 L3，只冻结设计输入。以下内容来自 PC-4 的真实代码审计；无法由现有代码决定的事项明确列为 Open Decision。

#### 资产所有权矩阵

| 资产 | 权威所有者 | 现有承载 | 本阶段状态 |
|---|---|---|---|
| Game Integration Package 文件与发布元数据 | L3 package / loader | 无实现 | Open Decision |
| Knowledge 文档、版本、精确读取 | L5.2 | `@ludens/cognitive-resources/knowledge`、`/knowledge-sqlite` | Implemented（Frozen） |
| Base / Derived Skill 身份、版本、发布、依赖 | L6 | `@ludens/capabilities/registry`、`/resolution` | Implemented |
| Base Skill 可执行实现 | L3 Adapter | `BaseSkillImplementation` / `SkillAdapterPort` | Contract only |
| 固定执行描述 | L6 Resolver 生成，L4 消费 | `FixedExecutionDescription` | Implemented |
| 原子动作实现 | L3 Adapter 内部 | 无公共类型 | Deferred |
| World Observation 接收与投影 | L5.3 | `@ludens/cognitive-resources/world`、`/world-sqlite` | Implemented |
| 原始游戏事实 | L3 Adapter / 环境后端 | 无实现 | Deferred |
| 事件来源与 per-Session binding | Core P5 | `GameEventSource` + `createSessionEventBinding` | Implemented |
| Game Extension / Resource Provider | L3 Adapter 提供，Core 组合 | `GameAdapterPort`、P7 ResourceService | Implemented |

#### 路径结论

- Knowledge → L5.2：显式 ingestion，contentHash 由 L5 计算；包内文档格式、版本适用性、来源与导入审批仍未定义。
- Base Skill Definition → L6 `registerBase`：需要外部把包声明转换为已类型化 `SkillDefinitionInput`；无文件解析器。
- Base Implementation → L4 `SkillAdapterPort`：合同存在，实现身份由注册方声明并在 admission 精确匹配；无真实实现。
- Observation → L5.3：`WorldObservationBatch` 可信映射与 `trustedSourceIds` 由 composition 提供；无生产调用点。
- Event Source → P5：adapter source 已按 per-Session binding 接入（PC-5）；`events.sources` 由调用方负责隔离。
- Atomic Action Runtime：必须完全内部化在 Adapter 内，不新增公共 L3 类型或第二套执行器。

#### Open Decisions（L3 设计必须回答）

1. Game Package manifest 的身份、版本、依赖、完整性、签名与安装审批。
2. 包内 Knowledge Asset 的格式、版本适用性、来源、contentHash 与 L5.2 导入流程。
3. Base Skill Definition 声明格式及到 L6 `registerBase` 的映射；providerId/namespace 与 L5 knowledge providerId 的关系。
4. Base Implementation Identity 的构建、验证与 Adapter 版本升级兼容窗口。
5. Atomic Action Runtime 的内部边界与不暴露原则。
6. Observation snapshot 与 event delta 的边界；Observation → `WorldObservationBatch` 的可信映射；`trustedSourceIds` 的强制方式。
7. `WorldIdentity.worldId/generation` 与 Core `ResourceBinding.worldKey`、`environmentBindingId`、portId 的统一映射与失效规则。
8. 缺省 world generation 的处理；连接重建时如何拒绝错误的 world generation。
9. GameEventSource 的 sourceEpoch/sequence/replay 语义与重连后迟到事件处理（含静默 epoch 采纳问题）。
10. L5 source cursor 与 P5 source sequence 的映射/交叉校验。
11. 一个 Adapter 实例如何被多个 Session 共享；SDK 连接、operation ledger、observation cache 的所有者。
12. Adapter operation ledger 的持久化边界与跨进程恢复证据。
13. P6 `prepared` 与 L4 `prepared` 重试语义的统一；P6/L4 状态不一致的恢复策略。
14. Package code 是否允许可执行代码；若允许，来源验证、签名/完整性、权限声明、依赖隔离、安装审批与运行隔离。
15. Game Package 安装与执行授权的分离；Skill manifest 声明不得替代可信 grant。
16. 游戏版本、Adapter 版本、Package 版本、Skill 版本的独立演进与兼容矩阵。

以上均不新增未经批准的 L3 公共 API；L4-CG 与 L6.6-B 门禁保持有效。PC-5 Closeout 的限制 A--D 分别对应 Open Decision 6/7/9 与 Core API 责任边界，不得把限制记录当作已解决。

## 4. 验收标准（摘要）

以审计指导第 12 节 Definition of Done 为准：

- Git：三个源分支内容按模块所有权保留，L4 最新修复在历史中，merge 可追溯，工作区干净。
- 依赖：四 workspace；L4 不依赖 Core；L5 不依赖 Core/L4/L6/游戏 SDK；L6 不依赖 Core/L4 实例/游戏 SDK；无跨包相对路径越界。
- Core 组合：单一 Skill Execution Bridge、单一 P6 Journal/Notice、L5/L6 Provider 正确注册、P5 binding 隔离、initialize/shutdown/rollback 规则明确。
- 语义：Knowledge / World Observation / Execution Evidence 分离；reported 不升级为 direct observation；权限来自可信组合层。
- 验证：四 package typecheck/test 通过；关键跨层测试通过；依赖边界扫描通过；`code-review` PASS；证据等级不夸大；领域台账与代码一致。
- L3：形成资产所有权矩阵与 Open Decisions，不新增未经批准 API；L4-CG 与 L6.6-B 门禁仍有效。

## 5. 已知边界与不可声称事项

- 没有真实 Adapter，不得声称 E4；没有真实模型自主运行，不得声称 E5。
- L4-CG-06 / L4-CG-07、L6.6-B 的缺口事实必须保留。
- L5.4 Spatial Cognition、L5.5 Cognitive Core、L5.6 Cross-module Learning 尚未实现；空间文档归档不等于实现。

## 6. 提交记录

| 批次 | SHA | 提交信息 |
|---|---|---|
| PC-1 | `4e00051` | `merge(l5): integrate cognitive resources into platform baseline` |
| PC-2 | `e88ab28` | `merge(l6): preserve capability gates and l4-cg completion matrix` |
| PC-5 | `fc19c10` | `fix(runtime): bind adapter event sources per session` |
| Docs | 本文件所在 docs commit | 任务台账、L5.3 状态校准、ADR 0019 出口校准 |

说明：

- 源分支 `dev/execution`、`dev/cognitive-resources`、`dev/cability-system` 均未删除、未重写；除第 7 节记录的恢复性 `--force-with-lease` 外无 force-push。
- `docs/tasks/l5-cognitive-resources.md` 的两行状态校准在 PC-1 审阅中确认，按用户要求与本文档一起在最后的 docs commit 提交。
- PC-2 merge 内含 L4-CG 证据行号重锚，属合并导致的引用失效修复，不改变门禁状态。

## 7. 远端源分支意外快进与恢复

- **事实**：整合提交 `e88ab28` 之后，`origin/dev/execution` 于 2026-11-18 00:41（Asia/Shanghai）被一次非预期 push 从 `4e1561d` 快进到 `e88ab28`（本会话未显式执行该推送）。本会话后续提交未再推送（`fc19c10` 仍在本地）。
- **检测**：最终文档复核（Spec 轴）发现，经 `git ls-remote` 与 remote-tracking reflog 确认。
- **防护**：立即执行 `git branch --unset-upstream integration/l3-platform`，避免再次误推。
- **下游检查**：`git ls-remote --heads origin` 显示仅 `dev/execution` 指向 `e88ab28`，无其他远端分支；`gh` 不可用，匿名 GitHub API 返回 404，PR 检查未能执行。
- **处置（用户批准）**：`git push --force-with-lease=refs/heads/dev/execution:e88ab28 origin 4e1561d:refs/heads/dev/execution`；随后 `git ls-remote` 验证远端已恢复为 `4e1561d`。
- **未受影响**：`e88ab28` 及其全部提交仍在 `integration/l3-platform` 历史中，未 reset、未重写；`dev/cognitive-resources`、`dev/cability-system`、`main` 未变；未推送整合分支。
- **结论**：源分支最终状态与 PC-0 声明一致；事件已记录，不隐瞒。

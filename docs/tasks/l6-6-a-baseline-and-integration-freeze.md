# L6.6-A --- Baseline, Real Adapter Inventory and Integration Freeze

| 项目 | 内容 |
|---|---|
| 阶段 | L6.6-A（L6.6 Integration Acceptance and Delivery 的子批次） |
| 分支 | `dev/cability-system` |
| 基线 HEAD | `72aadecd79f2f17affc787cdec16d4542945cb94` |
| 日期 | 2026-11-17 23:25，Asia/Shanghai |
| 证据等级 | 本批的静态/设计结论为 E0；同时执行了既有 E1 回归作为基线。未执行任何真实 Adapter、真实游戏或真实模型行为 |
| 唯一进度入口 | `docs/tasks/l6-capability-system.md` |
| 本批范围 | L6.6-A：基线、真实 Adapter 盘点、集成调用图、资源所有权、环境/证据/恢复方案冻结 |
| 明确不做 | L6.6-B--G 的实现、Adapter 包创建、核心合同变更、P6/L4 schema 变更、ADR 0019 状态变更 |

本文件是 L6.6-A 的详细审计与冻结记录，不是第二套完成状态。
正式批次状态、V66 验收矩阵、Review 记录和提交证据只写入唯一台账
`docs/tasks/l6-capability-system.md`。

---

## 1. 目标、退出条件与结论

L6.6-A 的目标是：在写任何集成代码之前，确认现有 L6.0--L6.5 的真实
状态，找到或明确排除真实 Adapter，冻结 Adapter Port 映射、环境身份、
BaseImplementation 身份、授权来源、真实操作集合、领域验证、事件能力、
恢复与故障注入方式，以及 E2/E3/E4/E5 证据计划。

阶段指引的退出条件与本批结论：

| 退出条件 | 结论 |
|---|---|
| 真实 Adapter 的源码/仓库/owner/版本/运行方法明确 | **未满足**：找到 Curio-Observer 与真实 Mineflayer 验收 bot，但没有任何 `SkillAdapterPort` 实现；真实 Adapter 需要在 B 新建并审批 |
| Adapter Port 映射无歧义 | 满足（E0 冻结，见 §5） |
| 能取得可信环境身份 | **未满足**：设计已冻结；当前没有运行中的真实游戏环境，B 才能验证 |
| 能获得真实效果/验证证据 | **未满足**：设计已冻结；当前没有真实执行，B/E4 才能验证 |
| 真实游戏测试环境可运行，或明确阻塞 | **明确阻塞**：本机未发现可运行的 1.20.1 服务端/测试世界，详见 §4 |
| 无第二 Runtime/Journal/Interpreter 设计 | 满足（静态扫描，见 §6.4） |
| L6.6 证据矩阵和批次计划冻结 | 已在唯一台账冻结（V66 矩阵与批次状态） |
| L4 Completion Gap Matrix 建立，且 B 入口门禁明确 | 满足（F66 Review PASS，见 §3.5 与 §8.1；正式状态见台账） |

**B 入口门禁（不属于 A 退出条件；正式状态见台账）**

| 门禁 | 结论 |
|---|---|
| L4-CG-06/07 已关闭或显式接受 | **未满足**：动态 compute budget 与 mid-loop checkpoint 仍需 L4-CG；不得推给 Adapter |
| B-prep READY | **未满足**：Adapter 包、Mineflayer 依赖、服务端/测试世界/op 权限、grant 配置待批准 |

**结论：L6.6-A 的审计、盘点和冻结已完成，F66-A01--A04 已 Review PASS；A 的退出条件因缺少真实 `SkillAdapterPort` 实现、可信
环境身份和真实效果证据而 Blocked；B 还额外受 L4-CG gate 与 B-prep
READY 约束。L6.6-B 不得开始；L6.6 整体不得标记 Complete。**

---

## 2. Baseline

### 2.1 仓库与工具链

| 检查 | 实际结果 |
|---|---|
| `git status --short` | 无输出（工作树干净） |
| `git branch --show-current` | `dev/cability-system` |
| `git rev-parse HEAD` | `72aadecd79f2f17affc787cdec16d4542945cb94` |
| `git log -5 --oneline` | `72aadec`、`4f7dbe3`、`0682e98`、`4fde7d0`、`657f861` |
| `git log -20 --oneline` | 最近 20 条均为 L6.4/L6.5 的记录、审计修复和小范围补测；未发现未解释改动 |
| `git diff --stat` | 开始前无输出（工作树干净）；当前差异仅为本批文档 |
| `node --version` | `v24.14.1` |
| `npm --version` | `10.9.0` |
| `npm exec -- tsc --version` | `5.9.3` |
| `npm ls --workspaces --depth=0` | `@ludens/capabilities`、`@ludens/core`、`@ludens/execution` 三个 workspace 均解析到本地包 |
| `npm run typecheck` | exit 0（三个 workspace 均通过） |
| `npm test` | exit 0；分 workspace 实测 capabilities 251 pass、Core 1783 pass、execution 123 pass（A--F 前基线；A--F 后为 137 pass） |

证据说明：静态/设计核对属于 E0；上述 `npm run typecheck`/`npm test`
是既有行为的 E1 回归，只用于确认基线未回归，不产生新的 L6.6 功能
证据。台账 L6.4/L6.5 行中的 `1755`/`193` 是当时提交时的历史测试快照；
当前 HEAD 实测为 Core `1783`、capabilities `251`、execution `123`。A 不
追溯改写历史批次记录，只记录当前基线。

### 2.2 阶段状态与前置门禁

| 项 | 当前记录 | 结论 |
|---|---|---|
| L6.0 | `Complete` | 台账一致 |
| L6.1 | `Complete` | 台账一致 |
| L6.2 | `Complete` | 台账一致 |
| L6.3 | `Complete` | 台账一致 |
| L6.4 | `Complete` | 台账一致；E4/跨进程/长时间恢复转交 L6.6 |
| L6.5 | `Implementation Complete — Pending L6.6 Integration Acceptance` | 台账一致；V65-10/11 Partial 转交 L6.6 |
| L6.6 | A 之前为 `Not Started` | 本批后为 A Audit/Freeze Done、Exit Blocked |
| ADR 0019 | `Proposed` | 未擅自改为 `Accepted` |
| 工作区 | 干净 | 未发现其他贡献者未提交改动 |

### 2.3 已读取的本地资料

- `AGENTS.md`
- `ops/cability-system/ludens-l6-6-integration-acceptance-and-delivery-zh.md`
- `docs/adr/0019-capabilities-package-and-execution-boundaries.md`
- `docs/tasks/l6-capability-system.md`
- `packages/capabilities/README.md`、`packages/execution/README.md`
- `packages/capabilities/src/**`、`packages/execution/src/**`
- `packages/core/src/skill-execution/**`、`packages/core/src/skill-management/**`
- `packages/core/src/execution/**`、`packages/core/src/events/**`
- `packages/core/src/extensions/**`、`packages/core/src/runtime/**`
- `packages/core/src/tools/**`、`packages/core/src/tool-packages/**`
- `examples/mind-runtime/**`
- 同级 `Curio-Observer` 仓库的 README、Mineflayer 协议文档和验收 bot

### 2.4 ADR 0019 Decision 1--8 核对

| Decision | 内容摘要 | 与当前代码/冻结的一致性 |
|---|---|---|
| 1 | 独立包、capabilities 不依赖 Core、Provider/桥/事件归 Core 接线侧 | 一致；本批不改变依赖方向 |
| 2 | base/derived 两类 Skill；版本身份维度分开；P7 投影不写分类 | 一致；冻结使用 exact SkillRef/contentHash |
| 3 | 单一 Registry；基础维护与派生生命周期分离；原子发布 | 一致；不新建第二 Registry |
| 4 | 版本化 IR；L4 唯一解释器；Adapter 只提供原子操作/观察/验证 | 一致；L4 是唯一执行器 |
| 5 | P2/L6/L4 三层授权；朴素 manifest/模型文本不授权；预算收窄 | 一致；冻结动态 grant 与共享预算 |
| 6 | 执行生命周期与持续环境事实是两条回流；证据层次分开 | 一致；但真实事件/证据尚未接入 |
| 7 | sourceId/sourceEpoch/sourceEventId/sequence 与 ingress 代次分离；gap 显式 | Core 已有接缝；真实 source 未接入 |
| 8 | Session/P6/L4/Adapter/L6/L5 状态所有权与恢复规则 | 一致；真实恢复未执行 |

ADR 0019 状态仍为 `Proposed`；本批只核对，不修改 ADR 状态。

---

## 3. 现有集成接缝审计

本节只记录真实存在的接缝与归属，不声称已经接线。

### 3.1 MindRuntime 唯一入口与资源所有权

| 接缝 | 位置 | 审计结论 |
|---|---|---|
| 唯一 Runtime 工厂 | `packages/core/src/runtime/runtime.ts:2433` | `createMindRuntimeInst` 是唯一 MindRuntime 组合入口；未发现第二 AgentLoop/Runtime Host |
| 选项与所有权说明 | `packages/core/src/runtime/types.ts:353-435` | 借用项（model/storage/adapter/port/journal/sources 等）由调用方拥有；Runtime 拥有 SessionManager、AgentLoop、每 Session ToolRegistry/Dispatcher、ContextEngine、extensions、EventManager/Ingress、ExecutionRuntime 等 |
| 公共实例方法 | `packages/core/src/runtime/types.ts:656-681` | `createSession`/`restoreSession`/`run`/`publishEvent`/`deliverPendingNotices`/`getSessionStatus`/`suspendSession`/`closeSession`/`shutdown` |
| Session 工具注册 | `packages/core/src/runtime/runtime.ts:1647-1648` | 每 Session 新建 ToolRegistry，注册系统工具与 `tools.initial` |
| `tools.initial` 冻结 | `packages/core/src/runtime/runtime.ts:2851-2864` | 作为 pinned tools 复制进每个 Session；这是 `skill__manage` 的无状态注册路径 |
| P2 Dispatcher/Policy | `packages/core/src/runtime/runtime.ts:1720-1730`；`packages/core/src/tools/dispatcher.ts:32-54` | 每 Session Dispatcher；无 policy 时带副作用/权限的工具 fail closed |
| Adapter 注册/激活 | `packages/core/src/runtime/runtime.ts:1749-1777`；`packages/core/src/extensions/adapter-registry.ts:78-96` | `GameAdapterPort` 由组合层注册并激活；资源/工具 Provider 进入扩展注册表；`capability__list`/`resource__query`/`resource__read` 由资源工具注册 |
| P6 ExecutionRuntime | `packages/core/src/runtime/runtime.ts:1854-1891` | 使用 `execution.port` 或 Adapter 的 ExecutionPort；Journal 必须显式提供；`execution.tools(runtime)` 在 P6 创建后注册 |
| P5 Event Ingress | `packages/core/src/runtime/runtime.ts:2080-2140` | Adapter 事件源与 `events.sourcesForSession` 两条入口；后者创建 `createSessionEventBinding` |
| Tool package disclosure | `packages/core/src/runtime/runtime.ts:2147-2180` | 仅影响模型可见工具投影，不创建执行能力 |

**结论：MindRuntime 已提供组合接缝，但没有生产级 L6 组合。** 现有
`examples/mind-runtime/*` 只演示 Adapter/Provider/P6 的一般接线，
未注册 `skill__execute/status/cancel/result`、`skill__manage` 或 P7
Skill CapabilityProvider。

### 3.2 P7 Discovery / Skill Management / Skill Execution 桥

| 能力 | 位置 | 审计结论 |
|---|---|---|
| P7 CapabilityProvider | `packages/core/src/extensions/capability-provider.ts:536` | `createSkillCapabilityProvider` 把 `SkillDiscovery` 映射为 P7 capability；`executionToolName` 由组合层提供 |
| P7 工具名 | `packages/core/src/extensions/resource-tools.ts:462/475/488` | `resource__query`、`resource__read`、`capability__list` |
| Skill discovery | `packages/capabilities/src/discovery/discovery.ts:638` | `createSkillDiscovery({registry, context, limits})`；只读，不创建 Session/Run/执行 |
| Skill registry | `packages/capabilities/src/registry/registry.ts:995`；`packages/capabilities/src/storage/file-store.ts:161` | `createSkillRegistry` + `createFileRegistryStore({filePath})`；Registry 是唯一资产/证据写入者 |
| Skill resolver | `packages/capabilities/src/resolution/resolver.ts:438` | `resolve(ref, inputs, TrustedResolveEnvironment)`；可信环境字段见 `resolver.ts:53-63` |
| Skill validator | `packages/capabilities/src/validation/validator.ts:492` | `createSkillValidator({reader, contractResolver, limits})` |
| `skill__manage` | `packages/core/src/skill-management/tools.ts:293` | 单次显式管理操作；14 个 op；不自动串链、不自动发布 |
| 可信 trial/usage 记录 | `packages/core/src/skill-management/evidence.ts:171` | 从 L4 material 读取事实；校验 session/binding/exact ref/executionId |
| 稳定执行工具 | `packages/core/src/skill-execution/types.ts:21-24`；`tools.ts:105` | `skill__execute`、`skill__status`、`skill__cancel`、`skill__result` |
| P6→L4 Port | `packages/core/src/skill-execution/port.ts:84` | `createSkillExecutionPort` 把 P6 ExecutionPort 映射到 L4；仍由 P6 拥有 executionId/Journal/Notice |

**结论：** L6.4/L6.5 的 E2 证据只到“工具 handler / Port 直接调用”层级；
没有一次真实 `MindRuntimeInst` 组合同时注册 Discovery、Management 和
Execution 工具。

### 3.3 L4 Adapter 合同

| 合同 | 位置 |
|---|---|
| `SkillAdapterPort` | `packages/execution/src/contracts.ts:161` |
| `ExecutionBindingRef` | `packages/execution/src/contracts.ts:26` |
| `AdapterEnvironmentSnapshot` | `packages/execution/src/contracts.ts:38` |
| `BaseImplementationIdentity` | `packages/execution/src/contracts.ts:46` |
| `AdapterOperationRequest/Result` | `packages/execution/src/contracts.ts:59-102` |
| `AdapterOperationLookup` | `packages/execution/src/contracts.ts:104` |
| `AdapterValidationRequest/Result` | `packages/execution/src/contracts.ts:110-121` |
| `reserveEffect`/`settleEffect` | 请求类型 `packages/execution/src/contracts.ts:123-143`；Port 方法 `:186`/`:190` |
| `BaseSkillImplementation` | `packages/execution/src/contracts.ts:146` |
| `SkillGrantAuthority` | `packages/execution/src/contracts.ts:222` |
| L4 Runtime | `packages/execution/src/runtime.ts:475` |
| Material Store | `packages/execution/src/material-store.ts:668/705` |
| ExecutionReport | `packages/execution/src/contracts.ts:268` |

> 行号以整合基线 `4e1561d`（含 L4 A--F 修复）为准；L6.6-A 初稿的行号
> 对应 A--F 前版本。语义结论不变，仅重新锚定引用位置。

L4 已经具备：固定描述解释、admission、per-action grant、预算/effect
ledger、operation identity、`prepared`/`dispatching`/`unknown` 恢复语义、
结果分页和结构化报告。真实 Adapter 只需实现既有窄 Port，不需要新增
第二套调用协议。

### 3.4 事件接缝

| 能力 | 位置 | 审计结论 |
|---|---|---|
| `GameEventSource` | `packages/core/src/events/types.ts:235-246` | 只有 `id`、可选 `capabilities`、`subscribe`、可选 `replay` |
| source 身份能力 | `packages/core/src/events/types.ts:228-233` | 可选 `sourceEpoch`、`supportsReplay` |
| `GameSignal` 身份字段 | `packages/core/src/events/types.ts:60-100` | `sourceEpoch`/`sourceEventId`/`sequence` 已存在 |
| per-Session 绑定 | `packages/core/src/events/source-binding.ts:154` | 校验 session/source/binding/epoch，检测重复、倒序、缺口、queue drop/coalesce |
| Runtime 接线 | `packages/core/src/runtime/types.ts:241-270`；`runtime.ts:2112-2140` | `events.sourcesForSession` 是可信 per-Session source 工厂；binding 归 Runtime，source 仍为 borrowed |
| 诊断 | `packages/core/src/events/source-binding.ts:16-77` | `stale_session`/`stale_binding`/`stale_epoch`/`stale_source`/`identity_limited`/`duplicate_event`/`stale_sequence`/`sequence_gap`/`queue_dropped`/`queue_coalesced` |

**结论：** Core 侧的事件身份与绑定能力已存在；尚未接入真实 Adapter
事件源，也没有真实 sourceEpoch/sequence/gap 证据。

### 3.5 L4 完整度审计与 B 前置门禁（F66-A01）

L6.4/L4-I 的 `Complete` 表示 L4 合同与受控测试完成，**不等于** L4 已
可直接承受真实 Adapter 集成。正式 L4 Completion Gap Matrix、实现/验收
状态、disposition 和 B 入口门禁只写入唯一台账
（`docs/tasks/l6-capability-system.md` 的 L4 Completion Gap Matrix
小节）；本节不维护第二套状态。

审计理由与关键证据：

- **动态 compute budget**：`packages/execution/README.md:69-71` 明确
  说明 compute budget 是 admission 时的固定快照，独立动态收紧 Provider
  未实现。`L4-CG-06` 必须“实现或显式接受”，不能推给 Adapter。
- **Mid-loop checkpoint**：`packages/execution/README.md:207-209`
  说明未完成 iteration 可能在恢复时重复计费一次；是否可能重复派发
  副作用需先由受控测试/代码分析判断。`L4-CG-07` 在 B 前给出结论，
  真实 Adapter 复核在 E。
- **真实 operation reconciliation / long-running / 独立进程恢复**：
  目前只有受控测试；验收属于 B/E，不能据此声称 L4 已完整。
- **Domain/semantic verification**：L4 只记录 per-base `validate`；
  whole-skill semantic verifier 属于 D/A-G01。
- **Effect provenance/effect undo**：不是 L4 完整度承诺；没有因果来源
  时不得声称，属于 A-G06/F。

**L4-CG 工作流（F66-A02）**：`L4-CG` 是 B 之前的独立工作流，不是重新
实施 L4，也不是 Adapter 工作；它与 Adapter Preparation 可并行，B 必须
等两者都通过入口门禁。B 若发现新的 L4 缺口，停止并回送 L4-CG，禁止
用 Adapter 侧补丁掩盖执行器缺口。任何公共合同、material schema 或 P6
status 变更仍需 AGENTS §6.1 批准与迁移方案。

---

## 4. 真实 Adapter 与游戏环境盘点

### 4.1 盘点范围

在 `E:\LudensAgent` 下静态搜索，并检查同级仓库：

```text
SkillAdapterPort 实现搜索：仅 Ludens 本仓库的类型/测试/README 命中
  → 没有任何包或仓库实现该 Port
Mineflayer 依赖搜索：仅 Curio-Observer 的 integrations/mineflayer 与
  integrations/mineflayer-test
```

### 4.2 找到的真实相关资产

#### Curio-Observer 观察模组与 Mineflayer 桥

| 项 | 实际值 |
|---|---|
| 仓库 | `https://github.com/LudensAgent/Curio-Observer.git` |
| 本地路径 | `E:\LudensAgent\Curio-Observer`（同级仓库，不是 Ludens workspace） |
| 分支/版本 | `main`；`v0.4.0-1-g716b638`（tag `v0.4.0` + 1 commit） |
| HEAD | `716b638af15b9430d66206569ba76145186cb62e`（2026-11-05） |
| 工作树 | 干净 |
| 游戏版本 | Minecraft 1.20.1 / Fabric |
| 模组版本 | `0.4.0`；构建产物 `curio-observer-0.4.0.jar` |
| 桥接包 | `integrations/mineflayer`，`@curio-observer/mineflayer`，无第三方运行时依赖，Node 22+ |
| 桥接协议 | UTF-8 HTTP GET SSE，默认 `http://127.0.0.1:3000/api/observer/stream` |
| 协议能力 | `hello`/`bot_status`/`state`/`window_open`/`slot`/`cursor`/`window_close` 等窗口与背包遥测 |
| 协议限制 | **只读遥测，不接受控制命令**；v1 不保存历史，不处理 `Last-Event-ID`；重连发送完整快照 |
| 事件身份 | 协议本身没有 `sourceEpoch`/`sequence`/`sourceEventId` |

#### Mineflayer 真实验收 bot

| 项 | 实际值 |
|---|---|
| 包 | `integrations/mineflayer-test`，`@curio-observer/acceptance-bot` `0.1.0` |
| 运行依赖 | `mineflayer@4.39.0`、`mineflayer-pathfinder@2.4.5`、`vec3@0.2.0` |
| Node | 22+ |
| 配置 | `127.0.0.1:25565`、离线账号 `Alex`、观察 feed `127.0.0.1:3000` |
| 场景 | 22 个真实场景（背包、合成、容器、工作站、交易、批量丢弃） |
| 操作 | 真实 Mineflayer 动作；默认 220 ms pacing；寻路禁止挖掘、搭方块和跑酷 |
| 测试场地 | 示例 origin `(1000,200,1000)`；显式 `--prepare` 需要 op/命令权限 |
| 运行前提 | 真实 1.20.1 服务端、可加入的测试世界、可用的离线/在线账号 |

### 4.3 真实环境可用性

| 检查 | 实际结果 |
|---|---|
| 端口 `25565` 监听 | 未发现 |
| Minecraft 服务端 jar / `server.properties` / `eula.txt` | 未发现 |
| 本地 `.minecraft` | 仅发现 `runtime/`；未发现可用的 `versions/` 或 `mods/` 客户端实例 |
| Java | `java 26.0.1`；Minecraft 1.20.1 要求 Java 17+，但 Java 26 对 1.20.1 服务端的兼容性未验证 |
| 测试世界/服务端 owner | 未确定 |
| op/命令权限 | 未提供 |
| 账号/凭据 | 离线账号可用于本地服务端；在线账号/服务器访问未提供 |

**结论：当前没有可运行的真实 Minecraft 测试环境。** 不能声称 E4；
不能用 Curio 只读 feed 或验收 bot 的静态代码替代真实 Adapter 验收。

### 4.4 为什么 Curio 桥和验收 bot 不能直接当作 L4 Adapter

1. Curio 桥只输出观察遥测，不提供控制、原子动作、operationId、效果
   声明、`getOperationStatus`、effect reserve/settle 或领域验证。
2. 验收 bot 是测试 runner，包含场景选择、步骤编排和准备逻辑；把这些
   逻辑放进 Adapter 会把策略和场景流程伪装成基础能力，违反 AGENTS
   §2 与 L6.6 §1.2。
3. Mineflayer 本身是真实客户端库，可以作为 Adapter 的底层实现，但
   必须在新的 Adapter 层中包装为单一、受限、可审计的原子操作。

### 4.5 真实 Adapter 的最小接入方案（待批准）

推荐新增一个 **私有的、游戏专属的 workspace 包**：

```text
packages/adapter-minecraft/        # 新增，需批准
```

边界：

- 只依赖 `mineflayer`/`mineflayer-pathfinder` 等游戏客户端库，以及
  `@ludens/execution` 的公开合同；
- 可以 type-only 引用 Core 的结构类型，但**不得**导入 MindRuntime
  runtime、AgentLoop、Session/Run、LLM 或 Prompt；
- 不复制 Curio 验收 bot 的场景逻辑；
- 不把 Minecraft 方块/实体/物品语义放进 `@ludens/capabilities` 或
  `@ludens/execution`；
- 由组合层（示例或独立 app）构造 `createMindRuntimeInst`，Adapter 包
  不创建第二个 Runtime/Journal/Interpreter；
- 根 `package.json`、workspaces 和 lockfile 的变更需要 AGENTS §6.1
  批准。

不推荐把 Adapter 放进 `@ludens/execution` 或 `@ludens/core`。

---

## 5. 集成冻结

本节冻结 B 阶段必须遵守的映射。未实现的项标记为“计划”，不得当作
已有能力。

### 5.1 唯一组合入口、调用图与资源所有权

```text
应用/示例组合（唯一）
  ├─ createFileRegistryStore + createSkillRegistry
  ├─ createSkillDiscovery / createSkillValidator / createSkillResolver
  ├─ createSkillCapabilityProvider  ──► P7 capability__list/resource__read
  ├─ createFileExecutionMaterialStore
  ├─ createSkillExecutionRuntime（L4，唯一通用执行器）
  ├─ MinecraftSkillAdapter（实现 SkillAdapterPort）
  ├─ createSkillExecutionPort（P6 ExecutionPort ← L4）
  ├─ createFileExecutionJournal（P6 唯一 Journal）
  ├─ createSkillExecutionTools（execution.tools 注册）
  ├─ createSkillManagementTools（tools.initial 注册）
  ├─ createSkillEvidenceRecorder（trial/usage 可信记录）
  ├─ events.sourcesForSession（Adapter source + normalizer）
  ├─ L5 Memory/Resource Provider（borrowed；本批不接入真实实现）
  └─ createMindRuntimeInst
       ├─ P1 Session/Run/AgentLoop
       ├─ P2 ToolRegistry/Dispatcher + accessPolicy
       ├─ P7 GameExtensionRegistry
       ├─ P6 ExecutionRuntime
       └─ P5 EventManager/Ingress
```

规则：

- `createMindRuntimeInst` 是唯一 Runtime 工厂；不得新建 Runtime Host 或
  第二 AgentLoop。
- `createSkillRegistry` 是唯一 Skill 资产/证据 Registry；不得新建第二
  Registry。
- `createExecutionRuntime`（Core P6）是唯一外部 execution 交接/Journal/
  Notice 权威；不得新建第二 Journal/P6 状态机。
- `createSkillExecutionRuntime`（L4）是唯一 IR 解释/通用执行器；不得
  新建第二 Interpreter。
- `createSkillExecutionPort` 只做 P6→L4 映射，不拥有 executionId。
- Adapter 只提供环境、原子操作、观察、领域验证和事件；不调用 LLM、
  不创建 Session/Run、不选择目标或动作序列。

资源所有权：

| 资源 | 所有者 | Runtime/组合行为 |
|---|---|---|
| Registry + RegistryStore | 组合层创建并持有 | Runtime 不关闭；Skill 资产唯一写入者 |
| Discovery/Validator/Resolver | 组合层创建，作为借用接缝 | 只读/解析；不创建 Run |
| L4 `SkillExecutionRuntime` + material store | 组合层创建并持有 | L4 唯一执行器；Runtime 不另建 Interpreter |
| P6 `ExecutionJournal` + `ExecutionPort` | 组合层创建；P6 权威 | Runtime 使用显式 Journal/Port，不关闭借用项 |
| Adapter + 游戏连接 | 组合层/Adapter 持有 | Runtime 只调用生命周期 hook，不擅自关闭连接 |
| Grant Authority | 组合层/操作者持有 | 每次 base call 动态检查 |
| Event source | Adapter/组合层借用 | Runtime 拥有 per-Session binding/ingress，不关闭共享 source |
| Session/Run/Turn/Transcript | P1/L7 | Runtime 拥有 |
| L5 Memory/Resource Provider | 组合层/Core Provider | borrowed；本批不接入真实实现 |
| Conflict evidence store | 组合层（D/F 计划） | 内容寻址、可恢复；不是第二 Registry |

### 5.2 P1/P2/P6/P7 身份链

| 层 | 冻结身份/来源 |
|---|---|
| P1 | Runtime `createSession` 生成 Session；Run/Turn 由 AgentLoop/P1 拥有 |
| P2 | 每 Session ToolRegistry/Dispatcher；`ToolAccessPolicy` 由组合层提供；只允许/拒绝，不改工具/参数 |
| P7 | `createSkillCapabilityProvider` 注册为 `generalProviders`；`executionToolName` 固定 `skill__execute`；`capability__list`/`resource__read` 读取能力目录 |
| L6 | exact `SkillRef` + contentHash；Resolver 只接受可信 `TrustedResolveEnvironment`；Skill 名称/模型文本不能填充授权 |
| P6 | executionId 由 P6 分配；Journal/Notice 归 P6；stable capability 名 `skill__execute` |
| L4 | materialRef 由 `sessionId + P6 idempotencyKey` 派生；program/budget/report 归 L4 material store |
| Adapter | 拥有游戏连接、operation status、world observation、event source/epoch |
| L7 | 拥有目标、方法、Skill 选择、下一步和是否继续 |

### 5.3 Adapter Port 映射

`SkillAdapterPort` 成员：

| `SkillAdapterPort` 成员 | Minecraft 映射 |
|---|---|
| `binding` | `portId = "minecraft-mineflayer:<host>:<port>"`；`scopeId = "bot:<username>"`；不包含秘密；同一服务端/机器人重连保持稳定 |
| `getEnvironment` | 来自真实 Mineflayer 连接：`adapterId="minecraft-mineflayer"`、`gameId="minecraft"`、`gameVersion` 由 `bot.version` 派生、`environmentRevision` 由 Adapter 维护 |
| `getBaseImplementation(identity)` | 精确五字段匹配：registrationId、providerRegistrationRevision、bindingKey、implementationId、implementationVersion；不返回“latest”或静默替换 |
| `validate` | 游戏领域验证器；对单次 operation 的目标位置/方块/容器/物品数量做核验；返回 valid/summary/evidence |
| `getOperationStatus(operationId)` | Adapter 自己的 operation ledger；known 返回真实结果，unknown 保持 unknown |
| `reserveEffect` | 只有 Adapter 能真实预留时才实现；否则省略，L4 记录 `effectEnforcement="estimated"` |
| `settleEffect` | 与 reserve 成对；省略时不得伪造严格预留 |

`BaseSkillImplementation`（由 `getBaseImplementation` 返回，不是
`SkillAdapterPort` 成员）的 `invoke` 每次只做一个受限原子操作；
operationId 幂等；结构化输入/输出；真实 status/evidence/effectsKnown。

`GameAdapterPort` 与 `SkillAdapterPort` 是两层不同合同，冻结如下：

- `GameAdapterPort` 向 Core 提供 manifest、initial context、可选工具/
  资源 Provider；不用于 L4 执行。
- `SkillAdapterPort` 是 L4 唯一执行接缝。
- 组合层负责把同一 Adapter 对象/连接装配到两层；Adapter 不创建 P6
  ExecutionPort。
- 可选方法 `GameAdapterPort.getExecutionPort` 和 `getEventSource` 在
  Minecraft 组合中**不实现**（不是返回 `undefined`）；由组合层通过
  `execution.port = createSkillExecutionPort(...)` 和
  `events.sourcesForSession` 单路接线，避免两个 execution port 或
  重复 ingress。
- `GameAdapterManifest.gameVersion` 只是展示信息，不是可信 L4 环境身份。

### 5.4 环境身份与环境版本

`AdapterEnvironmentSnapshot` 必须来自 Adapter 的真实连接观察，不能来自
模型、SkillDefinition、`GameAdapterManifest` 或 Prompt。

冻结字段：

| 字段 | 冻结来源 |
|---|---|
| `adapterId` | `"minecraft-mineflayer"` |
| `gameId` | `"minecraft"` |
| `gameVersion` | `{scheme:"minecraft-java", value:bot.version}`；测试环境预期值 `"1.20.1"`，但必须使用连接观察值，不得硬编码覆盖 |
| `environmentRevision` | Adapter 维护的稳定、可比较 revision；见下 |
| `capabilities` | Adapter 实际支持的操作/事件集合，不是声明列表 |

`environmentRevision` 的最小、诚实方案：

- Adapter 在本地数据目录维护一个 `environment-ledger`，键为世界身份
  （`host:port`，若可得再加维度/世界标识），**不以账号作为世界身份**；
- revision 由该类键首次创建时生成，并在可确认的身份变化时递增：
  `gameVersion`、维度、世界身份（若可得）、显式操作者 reset、检测到的
  服务端重启（若可得）；
- 同一世界的不同 bot 共享 revision；bot 账号只进入 execution scope；
- 无法获得服务端 UUID 或全局版本时，**不得伪造全局唯一性**；
- 删除 Adapter 数据目录或换机器可能重新生成 revision；该限制必须写入
  运维文档；
- 如果无法判断服务端是否重启，恢复时不得假设世界未变；无法确认时
  保持 unknown/fail closed。

`ResourceBinding` 与 execution binding：

- `ResourceBinding.adapterId` = `minecraft-mineflayer`；
- `worldKey` = `minecraft:<host>:<port>`（世界实例键，不含账号/凭据；
  若 Adapter 能提供更稳定世界身份，可替换）；
- `executionBindingKey` 必须由 `portId`/`scopeId` 通过 Core
  `deriveExecutionBindingKey` 派生；
- Runtime 会校验 ExecutionPort binding 与 Adapter binding 一致；
  不一致时 fail closed。

### 5.5 BaseImplementation 身份与冻结约定

B 阶段计划注册的最小 Base 操作。下表名称/版本是**候选约定**，B 注册时
冻结；A 只冻结身份格式与边界：

| 操作 | 候选 implementationId | 候选版本 | 说明 |
|---|---|---|---|
| 观察 | `minecraft.base.observe` | `1.0.0` | 返回位置、维度、生命、背包摘要、有限范围内方块/实体；无副作用 |
| 受限移动 | `minecraft.base.move_to` | `1.0.0` | 输入目标坐标；单次位移或有界寻路（B 冻结）；不挖/不搭/不跑酷；不沿路采集 |
| 受限交互 | `minecraft.base.interact_block` | `1.0.0` | 单次 use/right-click；打开容器或激活方块；需 effect 声明与授权 |

冻结规则：

- `registrationId` 由 Registry 从 exact `SkillRef` 派生，不手工伪造；
- `providerRegistrationRevision` 使用 Base 声明表的规范化内容哈希；
- `bindingKey` 使用 `minecraft-mineflayer/base/<operation>`；
- `implementationId`/`implementationVersion` 与 `getBaseImplementation`
  返回值完全一致；
- 旧版本实现不得被静默替换；revoke 后新 operation 被拒绝；
- 进行中的 operation 只能按 L4/Adapter 语义完成、取消或进入 unknown。

`interact_block` 以及后续 `dig_block`/`place_block`/`attack_entity`
只有在真实 grant 和 effect budget 具备时才加入；不能在 B 的首个 smoke
中偷偷启用。

### 5.6 真实操作、效果与领域验证

| 操作 | 副作用声明 | 领域验证 | 备注 |
|---|---|---|---|
| `observe` | 无 | 观察时间/环境/范围核验 | 输出是结构化观察，不是“目标完成” |
| `move_to` | 无资源 effect | 最终坐标在容差内、维度未变、路径未越界 | 寻路是执行辅助，目标由 Agent 输入 |
| `interact_block` | `block_interaction`（或 Adapter 声明的等价 key） | 方块/容器状态或窗口结果 | 若 Adapter 不能严格预留，effectEnforcement 记录 estimated |

冻结：

- Adapter `invoke` 每次只做一个受限操作，不得把完整策略包装成一个
  原子调用；
- `consumedEffects` 只报告实际消耗，不能复制 expectedEffects；
- `effectsKnown=false` 时保留 unknown/待对账，不得伪装 completed；
- `validate` 的 expected/observed 必须结构化，不得仅用文本自评；
- 真实世界效果与“程序执行完成”分开记录；literal root output 不等同于
  世界目标完成（见 §6.2）。

### 5.6.1 `move_to` 原子性与副作用边界（F66-A03）

`move_to` 是 **Agent 选择目标后的受限导航执行辅助**，不是策略：

- 输入只包含 Agent 选择的精确目标坐标、最大距离和超时。A 冻结上限：
  目标距离 ≤ 32 格、单次操作超时 ≤ 60 秒；B 只能在合同和运行手册中
  收紧，不得静默放宽。模型不能提交“顺便采集/建造/战斗/探索”等扩展
  指令。
- 允许：移动、必要转向/观察；寻路禁止挖掘、放置方块、搭桥、跑酷；
  不得战斗、拾取物品、打开容器、与实体交易、聊天或采集资源。
- 如果路径必须执行禁止动作或目标不可达，返回 `rejected`/`failed`/
  `unknown` 并附证据；不得改变已委托的目标、允许动作集合、资源投入
  或改用禁止动作。可以在已委托目的地和允许动作范围内做局部执行细节
  重规划（符合 ADR 0019 §2.1），但不能扩大范围或替换方法。
- 一次 dispatch 使用一个 `operationId`；重试复用同一身份；unknown
  不自动重派，只能经 `getOperationStatus` 对账；取消后不自动重试。
- 副作用边界：不声明资源 effect；`consumedEffects` 不包含移动本身；
  其他玩家/环境造成的背包或方块变化只能作为观察记录，不能归因给
  本次操作；若 Adapter 无法确认 effect boundary，`effectsKnown=false`
  并按 unknown/待对账处理。
- 领域验证：最终位置在容差内、维度未变、路径未越界、未发生禁止动作；
  无法观察位置时返回 incomplete/unknown，不得用“调用成功”代替。
- B 可以在“单次位移”或“有界寻路”之间选择实现，但两者都必须满足
  上述原子性/副作用边界；选择结果写入 Base Implementation 合同和
  B 的运行手册。
- B 必须做负向测试：超距、不可达、需要挖掘/搭桥/跑酷、取消、断线、
  unknown 对账、意外背包/方块变化、不得自动重试或额外资源消耗。

### 5.7 Grant Authority 冻结

- 权威来源：组合层/操作者提供的私有 grant 配置，按 Session 绑定；
  不从 `skill__execute` 参数、模型文本、SkillDefinition 或 manifest
  读取。
- `check` 必须校验：sessionId、grantRef、root ref、requiredNamespaces、
  每次 operation 的 implementation identity/inputs、effect limits。
- grant 可以在两次 base call 之间撤销；下一次 call 前必须重新检查；
  revoke 优先于版本固定。
- 父子调用共享预算；子调用不得扩大 namespace/effect/call 预算。
- 受限的本地进程信任边界：A 不要求密码学签名；该限制写入运维文档，
  不得把“配置文件存在”说成身份认证。

### 5.8 P2 工具入口策略冻结

组合层 `ToolAccessPolicy` 只允许本场景需要的稳定工具名：

```text
capability__list
resource__query
resource__read
skill__manage
skill__execute
skill__status
skill__cancel
skill__result
```

外加既有的 context/memory 工具（若启用）。未知工具、未披露工具、无
权限工具 fail closed。策略只允许/拒绝，不替换工具、不修改参数、不
选择目标。

### 5.9 事件源冻结

真实事件源以 Mineflayer 事件为主，Curio SSE 只作为可选的人工/视觉
证据，不作为 L4/Core 事件合同。

| 项 | 冻结 |
|---|---|
| sourceId | `minecraft-mineflayer-events` |
| sourceEpoch | Adapter 为每个连接/世界身份生成；重连、服务端切换、维度变化或显式 reset 时轮换 |
| sequence | Adapter 在每个 epoch 内单调递增；重置 epoch 时归零 |
| sourceEventId | `<sourceEpoch>:<sequence>` |
| occurredAt/observedAt | Adapter 观察时间；Mineflayer 事件通常不带服务端时间，文档必须说明不是服务端时间 |
| event kinds | `position`、`block_update`、`entity_hurt`、`death`、`spawn`、`player_joined/left`、`chat`、`window_open/close`、`inventory_update`、`health` 等有限集合 |
| payload | 结构化、有限大小；不发送全量世界 |
| replay | 不支持（`supportsReplay=false`）；重连发新快照，不补造历史 |
| correlation | 只在 Adapter 有明确 operation 上下文时附带；不得把观察事件自动归因给某次 execution |
| upstream loss | Adapter 只能检测自身入站队列的丢/并；服务端到 bot 的上游事件丢失不可观察，必须记录为限制 |
| 所有权 | source 为 borrowed；Session 关闭只 dispose binding，不关闭共享 source |

接线选择：`events.sourcesForSession` 返回共享 source + normalizer；
`GameAdapterPort.getEventSource` 不实现。不得同一 source 同时走两条
ingress，否则会产生重复投递。

**事件序列完整性保证范围（F66-A04）**

Adapter 生成的 `sequence` 是 **Adapter 入站顺序**，不是服务端事件
序列。必须区分三类丢失：

1. **Adapter 自身队列/消费者丢失**：可由 `queue_dropped`/
   `queue_coalesced` 和本地 sequence 缺口检测并记录。
2. **Mineflayer 没有观察/没有发出事件**：Adapter 无法用本地 sequence
   检测；只能标记事件完整性 `partial`/`unknown`，不能声称“没有发生”。
3. **服务器实际没有产生事件**：与第 2 类在本地不可区分；不得把
   “本地没有收到”当成“世界没有变化”的证明。

Curio SSE 协议没有历史回放，也没有服务端序列；bot→mod 或 mod→观察端
的上游丢失同样不可观察。因此：

- 本地 sequence 连续只证明 Adapter 交付顺序，不证明源事件完整；
- E4 事件证据必须声明 completeness scope（本次实际观察到的事件），
  不得声称 exactly-once 或服务端完整；
- 如果源不能提供稳定身份/回放，按阶段指引 §7.1 声明限制，不补造
  历史、不把当前快照当成缺失事件；
- 事件“不存在”不能作为 E4 证据；只能证明已观察事件及其顺序/关联；
- 负向测试必须覆盖重复 `sourceEventId`、相同 payload 的独立观察、
  reconnect/stale epoch、queue drop/coalesce；不得用 payload 相等
  直接去重。

### 5.10 恢复与故障注入冻结

E3/E4 恢复测试必须使用：

- `createFileRegistryStore`（Registry 持久化）；
- `createFileExecutionJournal`（P6 Journal 持久化）；
- `createFileExecutionMaterialStore`（L4 material 持久化）；
- Adapter 自己的 operation status/evidence ledger（按 operationId 对账）；
- 独立进程启动/重启脚本；
- 测试专用故障注入包装层（在命名边界退出进程或注入异常），不得在
  生产代码里加入可被模型触发的故障开关。

必须覆盖阶段指引 §6.2 的 20 个恢复边界：

```text
1.  L4 material 已写、P6 未 start
2.  P6 queued
3.  P6 running、L4 未 dispatch
4.  L4 operation prepared
5.  L4 operation dispatching
6.  Adapter 已执行、L4 未保存结果
7.  Adapter 返回 unknown（未查询）
8.  Adapter 支持 getOperationStatus 并确认结果
9.  Adapter 不支持状态查询，保持 unknown
10. L4 已保存结果、P6 未收到终态 Notice
11. P6 completed、Notice 未送达
12. Notice 已送达、L7 未读取 result
13. loop iteration 中途崩溃
14. child Skill call 中途崩溃
15. cancellation 与 dispatch 并发
16. Adapter 断线后恢复
17. grant 在恢复期间撤销
18. 环境/版本/binding 变化
19. Session 重建
20. Core 进程重启
```

不重放规则：恢复只查询原 executionId/operationId；不重新 start、不重新
resolve latest、不在新环境中静默重跑；`dispatching`/`unknown` 不自动
重放；unknown 不等于 failed；cancel requested 不等于 cancelled。

长时间运行阈值（A 只冻结验收形状，**具体数值为 provisional**）：

- 一次运行 wall-clock ≥ 120 秒，且在 ≥ 90 秒跨度内产生至少 2 个
  progress/Notice，作为 long-running acceptance 的最低候选形状；
- B 必须根据真实 Adapter 的运行限制重新冻结数值；当前 120/90 秒不是
  真实运行证明；
- 必须包含一次真实取消请求，并确认终态或保持 unknown；
- 必须记录 queue 上限、报告分页、Adapter evidence 保留上限和内存/
  文件增长；
- 不能用一个短测试冒充 long-running acceptance。

mid-loop checkpoint：沿用 L6.4 已知限制。B 前的 `L4-CG-07` 必须用受控
测试/代码分析判断崩溃点是否可能重复派发副作用；若可能，先修 operation
identity/checkpoint，不能把未知副作用伪装成安全重试。若只重复计费，
记录为明确的预算恢复限制。真实 Adapter 的重复副作用复核在 E 执行，
不作为 B 的前置证据。

---

## 6. 集成缺口与风险

### 6.1 阻塞项

| ID | 缺口 | 影响 | 归属 |
|---|---|---|---|
| A-B01 | 没有任何 `SkillAdapterPort` 实现 | V66-02/03/04/05/08/09 无法进入 E4 | L6.6-B |
| A-B02 | 没有可运行的 Minecraft 1.20.1 服务端/测试世界/op 权限 | E4、Scenario E 无法执行 | 操作者/B |
| A-B03 | 没有真实 Adapter 的事件 epoch/sequence 证据 | V66-12/14 无法完成 | L6.6-B/D |
| A-B04 | 没有 live MindRuntime 的 L6 工具注册 | V66-06/07 未 Run | L6.6-C |
| A-B05 | L4-CG 门禁未通过：`L4-CG-06` 动态 compute budget 与 `L4-CG-07` mid-loop checkpoint 尚未关闭/接受 | 不能在 B 中声称 L4 完整或把缺口推给 Adapter | L4-CG |
| A-B06 | B-prep 未完成：Adapter 包、Mineflayer 依赖、真实环境/op 权限、grant 配置未批准 | B 无法开始 | 操作者/B-prep |

### 6.2 非阻塞但必须处理的集成缺口

| ID | 缺口 | 证据 | 计划 |
|---|---|---|---|
| A-G01 | `TrialExecutionFact` 不包含 `domainValidations`；`mapTrialEvidence` 只按 output contract/literal root outputs 给 `observed` | `packages/capabilities/src/evolution/types.ts:395`；`packages/capabilities/src/evolution/evidence.ts:236`；`packages/core/src/skill-management/evidence.ts:140` | L6.6-D：真实语义验证。优先在 Core recorder 侧以 domain validation 门控并追加 verifier evidenceRef；若必须改 facts schema，先按 AGENTS §6.1 提最小变更与迁移 |
| A-G02 | `ConflictReport` 正文没有持久化；`conflictReportId` 是 caller-supplied；`skill__manage conflict` 已经拒绝 payload 中的 `interactions`，但没有 trusted composition 注入真实 observations 的路径，也没有按 reportId 读取/校验正文的入口 | `packages/capabilities/src/evolution/types.ts:192`；`derivation.ts:129`；`packages/core/src/skill-management/tools.ts:197-201` | L6.6-F：新增有界、内容寻址的 conflict evidence store；由 trusted composition 生成 observations；`skill__manage` 只能读取/引用已校验 report，不能接受模型自报的 observed interactions；不建立第二 Registry |
| A-G03 | `GameAdapterManifest.gameVersion` 是无 scheme 的可选字符串，不能当 L4 可信环境 | `packages/core/src/extensions/adapter-registry.ts:59-66`；`packages/execution/src/contracts.ts:38` | 组合层只用 `SkillAdapterPort.getEnvironment()`；manifest 仅展示 |
| A-G04 | `GameAdapterPort` 与 `SkillAdapterPort` 没有内置桥；两条事件入口可能重复 ingress | `adapter-registry.ts:78`；`contracts.ts:161`；`runtime.ts:2080-2140` | 组合层固定：`execution.port` 用 `createSkillExecutionPort`；`sourcesForSession` 单路接入；Adapter 不实现 ExecutionPort/EventSource |
| A-G05 | Curio SSE 协议没有 epoch/sequence/sourceEventId；重连只发快照 | 同级仓库 `Curio-Observer/docs/mineflayer-protocol.zh-CN.md` | Adapter 自建事件身份；上游丢失不可观察，明确记录 |
| A-G06 | Mineflayer/Curio 没有 block/entity 变更的因果来源 | 协议只读遥测 | `effect_undo` 不得在没有 provenance 时声称；归为 inconclusive/unknown |
| A-G07 | 当前台账 L6.4/L6.5 的测试计数是历史快照 | 本批实测 1783/251/123 | 本文件记录当前基线，不追溯改历史记录 |
| A-G08 | `skill__manage` 的 trial/usage 记录当前只读 material；真实 P6→L4→Adapter trial 尚未执行 | L6.5 V65-10/11 Partial | L6.6-D/F 真实验收 |

### 6.3 设计不变量

- L4 是唯一通用 Skill 执行器。
- P6 是唯一外部 execution Journal/Notice owner。
- Adapter 只提供环境、原子操作、观察、领域验证和事件；不调用 LLM、
  不创建 Session/Run、不选择策略。
- Core 是跨层可信组合；L7 选择目标、方法、Skill、下一步。
- L6 不自动调度 Skill、不自动仲裁冲突、不自动发布。
- 每次 base action 重新检查动态 grant/effect budget；父子共享预算。
- operationId 重试保持同一身份；unknown 不等于 failed/completed；
  cancel requested 不等于 cancelled。
- 恢复查询原 executionId；不重新 start；不重放 unknown 副作用。
- 环境变化后重新 admission；不静默热换实现。
- event sourceEpoch 与 ingress generation 分离；queue gap/drop/coalesce
  明确记录。
- 事件到达不等于模型处理；不自动创建 Run。
- Adapter observed effect 不自动证明由某次 execution 造成。
- Trial `observed` 必须有真实 semantic/domain verification；literal root
  output 不能证明世界目标完成。
- ConflictReport ID 必须绑定可验证的真实报告/evidence source。
- 不把 Fake Adapter 证据冒充 E4；不把 E4 冒充 E5。
- 不新建第二 Registry/Journal/Interpreter/Executor/EventBus/AgentLoop。
- 不将游戏专属语义塞入通用 capabilities/execution。

### 6.4 静态扫描：无重复实现

本批静态搜索确认：

- `createMindRuntimeInst` 只有一个定义（`runtime.ts:2433`），示例仅调用；
- `createExecutionRuntime` 只有一个 Core 定义（`execution/runtime.ts:220`）；
- `createSkillExecutionRuntime` 只有一个 L4 定义（`execution/runtime.ts:423`）；
- `createSkillRegistry` 只有一个定义（`registry/registry.ts:995`）；
- `createSkillExecutionPort` 只有一个定义（`skill-execution/port.ts:84`）；
- 未发现第二个 EventBus/AgentLoop/Interpreter/Journal 定义。

这是 E0 静态结论；真实接线仍由 C 阶段验证。

### 6.5 F66-A01--A04 修订记录

| ID | 修订内容 | 状态 | 位置 |
|---|---|---|---|
| F66-A01 | 新增 L4 Completion Gap Matrix，区分实现/验收状态，并建立 B 前置门禁 | Done（Review PASS） | §3.5 / 台账 |
| F66-A02 | 新增独立 `L4-CG` 与 `B-prep` 前置工作，调整 B 的依赖关系；B 不承担 L4 缺口修复 | Done（Review PASS） | §8.1、§9 |
| F66-A03 | 冻结 `move_to` 的原子性、允许动作、禁止动作、取消/unknown/对账和副作用边界 | Done（Review PASS） | §5.6.1 |
| F66-A04 | 明确 Adapter 事件序列只保证入站顺序，不保证服务端事件完整性；E4 必须声明 completeness scope | Done（Review PASS） | §5.9 |

本批只做冻结/规划，不修改 L4 代码、合同或 README。`L4-CG` 的实际
关闭或接受在 B 前置阶段执行；未通过前 B 不得开始。

---

## 7. E2/E3/E4/E5 证据计划

正式 E2/E3/E4/E5 计划、当前状态和 V66 逐项矩阵只写入唯一台账；本节
不复制台账表格，只冻结分级原则：

- E2 用真实 `createMindRuntimeInst` + 受控 Adapter + 真实 Registry/L4/P6
  验证组合接线，不证明真实游戏。
- E3 用 file Registry/Journal/material store + operation ledger + 独立
  进程故障注入验证原 executionId、不重放和 unknown 保持；20 个边界。
- E4 用真实 Adapter 与真实游戏验证 Base/Derived、领域验证、真实事件、
  grant revoke、环境变化、恢复和冲突。
- E5 用真实 L7 模型 + 真实 Adapter 单独记录自主选择/冲突判断/演进。

E4/E5 不得互相替代；Fake Adapter 证据永远不能标为 E4。

---

## 8. 批次范围

正式状态见唯一台账的 L6.6 Batch Plan；本节只记录 A 的范围拆分。

| 批次 | 范围 |
|---|---|
| L6.6-A1 | 基线、工具链、阶段状态、既有 E1 回归 |
| L6.6-A2 | MindRuntime/P1-P2-P6-P7/Skill 桥/事件接缝审计 |
| L6.6-A3 | 真实 Adapter/游戏环境盘点；Adapter Port/环境/授权/事件/恢复/证据计划冻结 |
| L6.6-A4 | Review → fix → re-review；台账更新与提交 |
| L6.6-A5 | F66-A01--A04 修订：L4 gap matrix、阶段依赖、`move_to` 边界、事件完整性范围 |
| L4-CG | L4 Completion Audit & Gap Closure（B 前置，独立工作流） |
| B-prep | Adapter Preparation：包/依赖/环境/批准（B 前置，可与 L4-CG 并行） |
| L6.6-B | Real Adapter Port & Environment（需 L4-CG gate PASS + B-prep READY） |
| L6.6-C | Live MindRuntime / P1-P2-P6-P7 |
| L6.6-D | Semantic Verification & Bidirectional Events（A-G01 前置） |
| L6.6-E | E3 Recovery / Long-Running / Fault Injection |
| L6.6-F | Skill Conflict / Evolution / Real Game Acceptance（A-G02 前置） |
| L6.6-G | Final Acceptance / Review / Delivery |

### 8.1 B 入口依赖（F66-A02）

```text
L6.6-A（含 F66-A01--A04）
  │
  ├── L4-CG（L4 Completion Audit & Gap Closure）
  │     ├─ L4-CG-06：动态 compute budget 实现或显式接受
  │     ├─ L4-CG-07：受控测试/代码分析结论（真实 Adapter 复核在 E）
  │     └─ 其余 L4-CG 行：closed/accepted/deferred-with-owner
  │
  └── B-prep（Adapter Preparation）
        ├─ 新增 Adapter 包/依赖批准
        ├─ 真实服务端/测试世界/账号/op 权限
        ├─ grant 配置与 revocation 方式
        └─ 最小 Base 操作集合批准
              │
              ▼
         L6.6-B（仅当 L4-CG gate PASS 且 B-prep READY）
              │
              ▼
         L6.6-C → D → E → F → G
```

正式 L4-CG disposition、B-prep READY 标准、B 入口门禁和批准清单只写入
唯一台账；本节只表达依赖关系。`L4-CG` 与 `B-prep` 可在 A 冻结后并行，
B 必须等两者都通过。B 若发现新的 L4 缺口，停止并回送 `L4-CG`；不得
在 Adapter 中补执行器逻辑，也不得用 Fake/受控证据冒充真实验收。

---

## 9. 批准与门禁（正式清单见台账）

进入 B 前需要负责人批准的完整清单、owner、READY 标准和 L4-CG disposition
只写入唯一台账（“B 前置批准”和“L4-CG 门禁”小节）。本节只说明为什么
需要这些批准：

- 新增 Adapter 包与 Mineflayer 依赖会改变 workspace/lock 和包边界，
  且不能把游戏语义放进通用包；
- 真实服务端、测试世界、账号和 op/权限是 E4 的前提，缺一不可；
- grant/revocation 方式决定三层授权，最小 Base 集合决定副作用边界；
- L4 material schema/P6 status 变更涉及持久化兼容与独立 ADR，不能
  静默修改；
- L4-CG-06/07 必须实现或显式接受，不能推给 Adapter。

未获得批准前，不得开始 L6.6-B，也不得创建 Adapter 包或修改 root
workspace/lock；不得以 Adapter 侧补丁掩盖 L4 缺口。

---

## 10. A 批次交付与结论

A 批次交付：

- 本文件（基线、审计、冻结、缺口、E2/E3/E4/E5 证据计划、批准项）；
- 唯一台账 `docs/tasks/l6-capability-system.md` 的 L6.6-A 记录、V66
  矩阵、Review 记录与状态；
- 无代码变更、无合同变更、无 ADR 状态变更。

A 批次不交付：

- 真实 Adapter；
- live MindRuntime 注册；
- E2/E3/E4/E5 运行证据；
- B--G 的实现。

**结论：L6.6-A 的审计、盘点和冻结工作完成，F66-A01--A04 已纳入
正式前置门禁（F66 Review PASS）；但 A 的退出条件因缺少真实 `SkillAdapterPort` 实现、
可运行 Minecraft 测试环境和真实效果证据而 Blocked。B 还额外要求
L4-CG gate PASS（L4-CG-06/07 关闭或接受）且 B-prep READY。L6.6 整体
Not Complete；E4/E5 未执行。**

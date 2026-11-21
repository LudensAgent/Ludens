# Ludens × Minecraft 最终合并与实机联调手册

盘点日期 2026-11-19（Asia/Shanghai）。本文是 B13 的执行计划。分支关系和本地工件已核对，候选分支、生产组合入口及新一轮验收均待执行。适用环境为 Minecraft Java 1.20.1、Mineflayer 4.39.0、Java 17 和 Node.js 24。第二个游戏的验证另立里程碑。

## 1. 推荐的合并结果

| 名称 | 用途 | 推荐落点 |
| --- | --- | --- |
| **`@ludens/minecraft-adapter`** | 两条 Adapter 分支合并后的 npm 工件。现有包名，当前私有，版本为 `0.1.0` | 独立仓库 `curio-minecraft-adapter`。保留根入口和 `/spatial`、`/navigation`、`/capabilities`、`/knowledge`、`/base` |
| **`@ludens/minecraft-host`** | 若需要一个可启动的“整合包”，推荐此私有包名。它持有配置、安装审批、进程与资源生命周期、会话装配和运维入口 | B13 先在消费方做一个可运行入口，默认放 Ludens 的 `examples/minecraft-runtime/`；形成独立部署需求后再把此入口独立打包 |
| `@ludens/core`、`@ludens/execution`、`@ludens/cognitive-resources`、`@ludens/capabilities` | 四个通用包作为同一候选版本集交付 | 保持现有 workspace 名和导出入口 |

接入资产标识沿用 `packageId=ludens.minecraft.java`、`adapterId=minecraft-mineflayer`、`skillNamespace=minecraft.java`。Manifest 的 `adapter.runtime.moduleId` 对应 npm 包 `@ludens/minecraft-adapter`。L5 知识 provider ID、L6 注册 provider ID 和执行 scope 由受信任组合配置分别提供。版本记录分别钉住游戏、包、Adapter、Skill 和公开合同。共享合同继续使用四包的已有公开导出。两仓协同发布时，以候选 SHA、安装工件哈希和消费方锁文件绑定版本。

依据 [L3 package 规范](../architecture/l3-game-integration-package-spec.md) · [ADR 0024](../adr/0024-l3-game-integration-and-environment-identity.md) · [Adapter package.json](https://github.com/LudensAgent/curio-minecraft-adapter/blob/d8235e1be52519eb916ca7a34f9ae503b232d9fb/package.json)。

## 2. 从早期架构还原当前实现

本机 `dev/` 草案记录了设计起点。先读 `dev/framework.png`、`dev/Curio 通用游戏 Agent 架构.md` 的五层运行视图、`dev/Curio_总体架构与实现规划_基于AGENTS规范.md` §3 的架构视图和 `dev/Ludens_实现路线图.md` §0、§2 的统一方案，再用 `dev/ludens-xinzhi-yu-nengli-jiagou.md`、`dev/ludens-mind-runtime-architecture-and-interfaces-zh.md` 追溯职责。Git 忽略该目录，职责以已接受 ADR 为准，可用能力以合并候选的公开导出、实际调用路径和现场证据为准。旧草案的 P0–P7 实施阶段、Core 的 P0–P8 模块和 Adapter 的 B01–B13 批次各自沿用原编号。

| `framework.png` 原始分层 | 当前职责归属 |
| --- | --- |
| L1 Game Adapter | 当前 L3。独立 Adapter 持有连接、游戏原生观察、原子动作和动作结果。Curio 3D Memory 是可选空间后端 |
| L2 Execution Runtime | 当前 L4 执行解释与效果、Core P6 调度与日志、L3 原生动作与回执 |
| L3 Memory & World Model | 当前 L5.1 Memory、L5.3 World、L5.4 Spatial。L5.6 管学习候选与应用证据 |
| L4 Knowledge System | 当前 L5.2 存储与检索、L3 资产供给、Core P3/P7 消费 |
| L5 Cognitive Core | 当前 L5.5/L5.6 提供分析、计划候选和学习接口，L7 负责会话上下文与 Agent 决策回路 |
| L6 Tool & Capability System | 当前 L6 管 Skill 资产与版本，Core P2/P7 管工具与资源披露、P8 管 Hooks/Subagents。已有 Base 与受限 Derived IR |
| L7 Mind Runtime | 当前 `@ludens/core` 的会话、模型调用、推理、事件、运行编排与恢复 |

当前 L3–L7 编号按台账与 ADR 使用。原图两组横向能力按实际证据逐项验收。已有持久化、日志/计量、部分恢复与扩展组合接缝。通用频道网关、动态插件、直播与生产调度各自取决于独立入口与测试证据。

| 草案中的设想 | 当前执行口径 | 合并时核对 |
| --- | --- | --- |
| “先身体再心智”、仓库无源码、拟设 `game-abstraction`、`adapter-sdk`、`cognitive-core`、`memory` 等包 | MindRuntime 与通用层已先行落地。通用语义散布在现有公开合同，当前依赖为 Core → L4/L5/L6、L4 → L6。L5 与 L6 可独立使用，Minecraft SDK 留在独立 Adapter | 通过公开导出接线。检查通用包 manifest、静态导入与包工件，防止游戏专属字段或 SDK 进入通用包 |
| 单体游戏接口集中提供观察、动作、事件、时钟、验证和 `skillApi` | L3 提供两个运行时视图。`GameAdapterPort` 面向 Core，`SkillAdapterPort` 面向 L4，背后共用一个 Minecraft owner。可信组合把有界观察投影为 L5 输入。原子动作留在 Adapter；能力、空间、时钟按合同和实际可用性声明 | 缺失和未知按合同体现；旧 epoch、身份错配或超出感知范围的数据不得成为新观察 |
| 身体运行时统一执行，技能主要由 Agent 编写代码并调用白名单 | Adapter 持有 Base 的有界原生实现；L6 管 exact SkillRef、注册、候选、验证和发布；L4 解释固定执行描述，P6 管执行交接、Journal 与 Notice。首批注册三项 Base；Derived 仅使用 L6 既有约束和验证流程 | 同一次调用只走一条执行链；安装、发布和 effect grant 分开。证据保留接受、执行、效果和目标的不同状态 |
| 心智、知识、World Model、空间记忆、长期学习可各自作为完整系统 | L7 MindRuntime 编排 P3/P5/P6/P7；L5 负责 Memory/Knowledge/World/Spatial 等信息资源和 L5.5/L5.6 认知工具。L5.4–L5.6 在较新的 L5 分支已有实现和受控证据，真实 I-13 仍阻塞。Minecraft 空间后端由 B08 Adapter 的可选入口持有 | 保持来源、时间、版本和 scope；直接观察、执行报告、百科和推断分别保留证据语义。认知和学习输出候选、预算、评审和结果，由 Agent 决策 |
| 单一“注册好即可运行”的发布过程 | L3 package 是可预检的资产清单与已批准的 builtin runtime 引用。仓库有消费方 preflight 示例、B11/B12 的显式 plan/apply 接缝；B13 的生产装配仍待实现 | 静态选择已批准工件，先预检再执行导入。通用动态 Loader、权限扩张及公共合同变更走独立设计批准 |
| `Ludens_Memory_Module_Design.md` 的 Hindsight 默认后端、`ludens-zhishixitong-jiagou.md` 的知识图谱及向量混合检索 | 当前可安装参考实现为 L5 SQLite Memory、SQLite/FTS5 Knowledge 与独立的 World 投影；高级知识检索与统一 P7 Knowledge Provider 接线按实际合同核对 | 跑真实 SQLite 的摄入、版本化检索与重开。Hindsight、向量与图谱暂不计入本轮验收 |
| `ludens-xinzhi-yu-nengli-jiagou.md` 的统一 Primitive 注册与自由代码技能 | 公开入口是 Core Tool Registry/Dispatcher、渐进披露和 `skill__*`，L6 使用 exact Base/Derived 资产，L4 只解释受限 IR | 文档与测试使用实际工具名和合同。真实注册的能力及受限 IR 可以进入验收 |

原设计中仍直接约束验收的是自主性、公平感知、有界委托、证据来源、可选能力，以及在线、暂停、离线和重连状态。L3 的跨游戏合同审查可用于拒绝 Minecraft 假设；第二个真实游戏的通用性结论留待独立验证。参考 [平台整合台账](platform-consolidation.md) · [L3 组合与信任](../architecture/l3-composition-and-trust-boundary.md) · [L6 ADR 与 Proposed 状态](../adr/0019-capabilities-package-and-execution-boundaries.md) · [SQLite Memory](../adr/0021-local-sqlite-memory-provider.md) · [SQLite Knowledge](../adr/0022-sqlite-knowledge-provider.md) · [World 所有权](../adr/0023-world-model-ownership-and-state-contracts.md) · [MindRuntime 操作说明](../runtime/mind-runtime.md)。

## 3. 分支基线与合并顺序

已通过 GitHub 核对两个仓库的可见分支和 HEAD，均与本地追踪引用一致。以下短 SHA 用于识读。执行时从本地已核对引用解析完整 SHA，并写入证据清单。

### Ludens

| 分支 | HEAD | 取舍 |
| --- | --- | --- |
| `main`、`dev/mind-runtime` | `79d3255` | 同一 L7 基线，已在共同历史中 |
| `integration/l3-platform` | `00ab589` | L3 ADR 与此前 L4/L5/L6 合并基线，已在 L4 当前 HEAD 历史中 |
| `dev/execution` | `d433b7a` | **联调起点**。包含 `00ab589` 后 4 个提交，包括 L4 exact operation 对账与 effect 边界未知时停置 |
| `dev/cognitive-resources` | `c1a3a13` | 从 `d433b7a` 分出 37 个提交，合入 L5.4–L5.6、Core P3/P7 接线、学习与评审 |
| `dev/cability-system` | `b6dc344` | 实际分支拼写为 `cability`。从 `d433b7a` 分出 63 个提交，合入 L6.6 受控组合、恢复、L4/P6 progress 与诊断 |
| `dev/minecraft-adapter` | `9934a06` | 从 `d433b7a` 分出 3 个提交，合入 Core 的 deferred events、唤醒观察、操作员下一轮模式及测试 |
| `backup/f2-before-docs-squash` | `2ab31cf` | 本地旧历史备份，排除在候选之外 |

工作区盘点时，主目录在 `dev/cability-system` 且干净，L5 和 L3 各有已检出的 worktree，另有 detached 审阅工作树。推荐在新目录创建 `codex/integration-minecraft-b13`，从 `d433b7a` 依次合入 **L5 → L6 → Core 运行时增量**。隔离对象库中的三路顺序合并预览无文本冲突。对重叠的 `packages/core/src/runtime/runtime.ts` 和 `runtime/types.ts` 仍需逐项对照三条分支原有行为。

1. **L5 批次**验证单一 P3/P7 来源，保留 spatial overview、context route、scope/预算和审批后的学习写入链。
2. **L6 批次**验证运行时终止时关闭 unresolved tool calls，unknown 结果维持原义，progress ingress 排空与 Session storage lease 有正确顺序。核对 L4 先对账再决定是否可续跑。
3. **Core 运行时批次**验证 `processPendingEvents`、`getPendingEventCount`、`events.onWakeupRunAccepted/Finished`、`setNextRunMode` 与前两批共存。Run 内延迟事件由同一 P5 policy 再处理，观察回调可重入访问 Session 而不死锁。操作员选择影响下一次 Run。Run 中断和外部 operation 取消需要各自的确认。

### curio-minecraft-adapter

| 分支 | HEAD | 取舍 |
| --- | --- | --- |
| `main` | `d8235e1` | **Adapter 联调起点**。持有 B09 导航、B10 辅助能力、B11 知识与手册、B12 Base、独立包出口和 B12 审计修复 |
| `feature/operation-progress` | `ce7b582` | 从共同祖先 `8f0ef1e` 分出 11 个提交，main 侧独有 22 个。合入 ordinary progress 持久化、调用与环境 fence、按 operation 分页回放及替换 owner 测试 |

推荐从 `d8235e1` 在 Adapter 仓另建 `codex/integration-minecraft-b13`，合入 `ce7b582`。相对最初盘点的 `e8e95b4`，本地与远端 main 已快进两条提交，`bda025a` 含 trusted provider、注册来源和计划校验加固，`d8235e1` 记录审计。本次复核时主工作树干净。对新基线重跑只读合并预览，文本冲突仍为 `docs/tasks/minecraft-adapter-migration.md`，保留两侧记录与证据等级。语义复核 `src/index.ts`、`src/operations/{file-store,ledger,port,types}.ts`、`test/operation-ledger-branches.test.ts` 和 README。重点核对 B07/B12 约束、exact Base binding、旧记录可读、终态 fence、分页及 operation 去重。

### 执行约定

每个候选使用独立 worktree。若需构建，先确认依赖与目录匹配。每批依次做语义 diff、定向验证、`code-review` 双轴、修复与复审、独立提交。在新 worktree 中逐批运行 `git merge --no-ff --no-commit <固定源SHA>`。存在多方修改时按模块权威逐条解决，特别是 shared runtime、manifest exports 和测试台账。最终确认必需源 SHA 均是候选祖先，并记录合并冲突处置和工作树状态。

```powershell
git -C E:/LudensAgent/Ludens worktree add -b codex/integration-minecraft-b13 $LudensCandidate d433b7a
git -C E:/LudensAgent/curio-minecraft-adapter worktree add -b codex/integration-minecraft-b13 $AdapterCandidate d8235e1
```

Ludens 逐批使用 `c1a3a13`、`b6dc344`、`9934a06`，Adapter 使用 `ce7b582`。进入下一批前提交上一批。复核 `git diff HEAD --check`、`git diff --name-only --diff-filter=U` 与相关 `git merge-base --is-ancestor <源SHA> HEAD`（最后一条在批次提交后运行）。每批有冲突时先解冲突并显式暂存解决文件。

参考 [L5.6 验收记录](https://github.com/LudensAgent/Ludens/blob/c1a3a13e383bf5f66c20c26b6c6f6a0224165eed/docs/tasks/l5-6-cognitive-integration-and-learning.md) · [L6.6 台账](https://github.com/LudensAgent/Ludens/blob/b6dc3448e2f25e09e9df8e1792b90411f05ab09a/docs/tasks/l6-capability-system.md) · [Core 运行时增量](https://github.com/LudensAgent/Ludens/blob/9934a06dd20e508a832e17a82bd0b11128275d26/docs/runtime/mind-runtime.md) · [Adapter main 迁移台账](https://github.com/LudensAgent/curio-minecraft-adapter/blob/d8235e1be52519eb916ca7a34f9ae503b232d9fb/docs/tasks/minecraft-adapter-migration.md) · [Progress 分支台账](https://github.com/LudensAgent/curio-minecraft-adapter/blob/ce7b5824626b8d460ec5fd8df8c6b15aee7a4675/docs/tasks/minecraft-adapter-migration.md)。

## 4. B13 组合入口

实现位置为可信消费方。合同或自主性边界有变化时先记录提案并获批。首轮可以使用固定路径、静态 allowlist 与现有公开 API，给定向验证和部署共用一个入口。

```mermaid
flowchart LR
  Host["可信 Minecraft Host"] --> Core["Core / MindRuntime"]
  Host --> Owner["L3 Minecraft Adapter owner"]
  Host --> L5["L5 Memory / Knowledge / World / Spatial"]
  Core --> L6["L6 Registry / Resolver"]
  Core --> P6["Core P6 Journal / Notice"]
  P6 --> L4["L4 固定执行描述 / 对账"]
  L4 -->|SkillAdapterPort| Owner
  Owner -->|GameAdapterPort / P5 信号| Core
  Owner -->|有界观察，经可信组合摄入| L5
  L5 -->|P3 / P7| Core
  Owner --> SDK["Mineflayer / Minecraft Server"]
```

箭头表示调用或数据流。宿主在公开接缝拼装依赖，L4 源码依赖通用 SkillAdapterPort 合同。

1. **预检与安装**。使用 Adapter 的 `examples/consumer/preflight.ts` 作为消费方实现依据。核对固定 moduleId、runtime digest、manifest、dependency graph、路径、game/version、合同与 asset integrity。B12 快照预期 34 个知识文档、6 个合同、3 个 Base 声明、43 个文件哈希。结果与候选实物对账。trusted builtin 审批与 effect grant 独立。预检失败时统计网络连接、DB 写入、注册和派发均为零。
2. **资产导入**。知识用 `createKnowledgeAssetPlan` / `applyKnowledgeAssetPlan` 显式摄入 L5.2。Base 由 `planMinecraftBaseRegistrations` / `applyMinecraftBaseRegistrations` 注册，记录真实验证和被授权的发布。按 trusted provider 和 exact registration 生成 `planMinecraftBaseBindings`，再建立实现和对应手册。激活前核对批次结果、exact revision 和手册有效性。重复安装按已完成记录对账，失败时保持该批次不可激活。
3. **身份与生命周期**。可信配置给出 server/world 标识、world generation、主体、Session、`portId` / `scopeId`。创建一个 `createMinecraftAdapter` owner，等 spawn 就绪后读取 `readEnvironmentIdentity()`，并通过 `getSkillAdapterPort(binding).getEnvironment()` 取得执行视图的当前环境。两个视图共用连接、owner 和 epoch。并行 Session 分别使用独立 Runtime 和宿主管理的引用计数 lease；关闭 Runtime 只释放自己的订阅与 lease，最后一个 lease 释放后由实际 owner 关闭其拥有的 SDK 和 store。使用 ADR 的类型和含义映射 `environmentBindingId`、`environmentRevision`、`worldKey`，保留各自字段。流向模型的只有已裁剪事实与工具参数。记录注册/初始化失败后的资源清理。

   - 两条切换路径都先让活动 Run 和 execution 结束或中止，按 L4/P6 记录结果。缺少回执时保留 unknown/parked，恢复后用原 operationId 对账。
   - **同世界重连**由宿主协调受影响 Runtime 的 `suspendSession`／`restoreSession`，沿用 Runtime、lease、Session binding 和 P6 组合。宿主稳定的 `GameEventSource` 对象原位更新 transport 与 sourceEpoch。验证真实身份后重订阅并重置序列与去重状态，重新观察与对账后再允许新派发。候选若缺稳定 source/lease 接缝，同世界重连项保持 Blocked。
   - **世界或 generation 变化**时处置旧 Runtime 与 lease，创建新 Runtime、lease 和 `worldSessionId`，再绑定新的环境身份和权限。独立进程崩溃恢复另用新进程装配，按已持久化的身份核对原 operation。两条路径分别验收。
4. **观察、事件和知识**。宿主使用 `events.sourcesForSession` 作为同一 Adapter 事件唯一的 P5 路径。可信组合为 Session 装配 Adapter normalizer，先规范化，再按当前 binding 校验并加盖可信 `environmentBindingId`。L5 World/Spatial 单独摄入有界快照与确认的本地证据，提供 `trustedSourceIds`、provenance 和独立 source cursor。L4 报告进入 World 时保持 reported。每个 P3/P7 source 只注册一个事实生产者。用真实 Knowledge provider 做发现、搜索和 exact read，使用 `createKnowledgeContextPort` 验证直连 P3。L5 Knowledge → 通用 P7 ResourceProvider 当前有接线缺口。若交付依赖这一路径，取得已审查的 Adapter 后补独立检索与去重测试，否则把该路径标为 Blocked。
5. **执行**。用 L6 Registry/Resolver 和 capability discovery，以 `createSkillExecutionRuntime`、`createSkillExecutionPort` 与 `createSkillExecutionTools` 接到 `createMindRuntimeInst` 的 P6。宿主向执行 port 注入当前 Session 的可信 `SkillGrantAuthority`，L4 在 admission/各调用边界复核授权与效果额度。通过 `skill__execute/status/cancel/result` 公共接口验收。Core P6 持有 executionId、Journal、Notice、水位；L4 持有 materialRef、operationId、效果预留与结算；Adapter 持有 operation ledger、SDK 回执及普通 progress 来源。恢复时先检查原 operation / 终态，再按水位回放。查询结果缺失、effect 边界未知或旧身份无法验证，保留 unknown/parked，禁止重复写世界。
6. **持久化**。会话与 Wakeup Delivery、Registry、L4 material、P6 journal、Adapter ledger、L5 Knowledge/Memory/World/认知记录及可选 Spatial DB 分别列出 owner、路径、schema/version、关闭与恢复顺序。先开放同一可信身份下的持久状态和查询能力，再恢复 Runtime/P6 与事件路由，最后允许新 dispatch。上次停机时段保留离线未知。

实现参照 [L3 环境、观察与事件合同](../architecture/l3-environment-observation-event-contract.md) · [L3 信任边界](../architecture/l3-composition-and-trust-boundary.md) · [Core 受控组合 fixture](https://github.com/LudensAgent/Ludens/blob/b6dc3448e2f25e09e9df8e1792b90411f05ab09a/packages/core/test/fixtures/live-skill-composition.ts) · [Adapter README](https://github.com/LudensAgent/curio-minecraft-adapter/blob/d8235e1be52519eb916ca7a34f9ae503b232d9fb/README.md)。

## 5. 构建与受控验证

以下为 Windows PowerShell。路径变量由操作员指向两个候选工作树和对应的全新工件目录，并预建 `$PackOut`。逐条查看退出码。构建脚本会派生 Git 子进程；在 Windows 使用当前操作者拥有的候选 checkout，或仅在当前进程为已核对的具体路径配置可继承的 Git `safe.directory`。构建脚本会递归替换 `--out` 指向的目录，使用两个源仓之外的全新专用路径。

```powershell
Set-Location $LudensCandidate
git status --short --branch
$LudensSha = (git rev-parse HEAD).Trim()
node --version
npm.cmd --version
npm.cmd ci
npm.cmd ls --workspaces --depth=0
npm.cmd run typecheck
npm.cmd test
node scripts/verify-capabilities-package.mjs

Set-Location $AdapterCandidate
git status --short --branch
$AdapterSha = (git rev-parse HEAD).Trim()
npm.cmd ci
npm.cmd install --no-save --package-lock=false $SpatialBackendTarball "better-sqlite3@$SpatialSqliteVersion"
node scripts/build-contract-artifacts.mjs --ludens $LudensCandidate --sha $LudensSha --out $ContractOut
$env:LUDENS_CONTRACTS_DIR = $ContractOut
npm.cmd run build
node scripts/build-base-assets.mjs --check
node scripts/build-knowledge-assets.mjs --check
npm.cmd test
npm.cmd pack --json --pack-destination $PackOut
```

Adapter `npm run typecheck` 的 Core、L4、L6 paths 指向同级 `../Ludens`。将其与候选源码对齐后运行，另以编译工件和独立消费方验证真实解析。构建、完整 Adapter suite 和空间 smoke 需要先安装空间 peer。已核对 `$SpatialBackendTarball` 可使用 `E:/LudensAgent/archive/_b08-contracts/curio-minecraft-3d-memory-0.11.8.tgz`，历史来源 commit 为 `2fab1c7`。为 `$SpatialSqliteVersion` 指定 Node 24 与目标平台可加载的具体 12.x 版本，并记录实际版本与工件哈希。在新 Node ESM 消费目录一次安装四个同 SHA 的合同 tarball、Adapter tarball 与所需可选 peer。运行消费者 `tsc --noEmit`、Node import、preflight 和最小连接前 smoke，解析六个入口和清单声明的全部资产。运行 `npm ls` 并核对实际 `dist`、版本、哈希和 lockfile。需要保留已有旧工件参与升级回归时，放入另一个消费者目录。历史 B08/L4 replay overlay 只用于复现此前验证。

| 关口 | 从候选目录执行 | 必须验证 |
| --- | --- | --- |
| G1 通用包 | 根 `npm.cmd run typecheck`、`npm.cmd test` 与上述 artifact 检查 | 四 workspace、旧数据可读、依赖方向、版本与导出 |
| G2 L5/L7 | Ludens 下 `node --test packages/core/test/extensions/spatial-facts-bridge.test.ts packages/core/test/extensions/learning-integration.test.ts packages/core/test/runtime/l5-6-composition.test.ts packages/core/test/runtime/event.test.ts` | P3/P7 预算与去重、学习作用域、作用域切换、延迟事件 coalescing、Wakeup 与下一轮模式 |
| G3 L4/L6/P6 | Ludens 下 `node --test packages/core/test/runtime/live-skill-composition.test.ts packages/core/test/runtime/live-skill-execution.test.ts packages/core/test/runtime/live-recovery.test.ts packages/core/test/runtime/live-progress-restart.test.ts packages/core/test/runtime/live-progress-shutdown.test.ts packages/core/test/execution/progress-ingress.test.ts packages/core/test/execution/progress-replay-reconciliation.test.ts` | 受控 E2/E3、幂等对账、终态优先、背压与取消。单独保留 `live-long-running.test.ts` 约 120 秒用例的受控记录 |
| G4 Adapter | Adapter 下 `node --test test/base-e2.test.ts test/base-registration.test.ts test/operation-recovery.test.ts test/operation-progress-environment.test.ts test/operation-progress-replay.test.ts test/spatial-l5-integration.test.ts test/package-exports.test.ts` | 真实 L4 的受控 Base 接线、B07/B12 保真、重启、fence、artifact。B13 另补 `block.place`、`move.step` 经公共 Runtime 的 E2 |
| G5 独立消费与 B13 受控 | 本节 tarball 验证、同一组合入口接可控模型与 transport | 正向三 Base、一个操作者提供的最小 Derived 验证/试运行/发布/调用；负向输入、权限、旧 revision、失效、冲突、跨 Session。保存真实游戏入口同构的配置与接口证据 |

本轮功能整合涉及多模块，候选冻结前使用全量测试。中间小批次以相关测试为主。若 E3 crash injection 偶发未触发，保留首轮失败与 checkpoint 日志，再跑同名用例定位。

## 6. 真实环境与启动顺序

1. **B-prep**。由架构负责人、Adapter 维护者与操作者确认两仓候选 SHA、builtin 审批、测试世界、账号和连接方式、允许作用范围、独立 grant、耗时/队列/存储预算及证据目录。较新 L6 台账已将 L4-CG-06/07 记录为 accepted，L4-CG gate 通过；真实环境、权限和实际操作效果仍需 B-prep 与 B13 验收。禁用重生、自动重连及任何自主救援/游戏流程插件。离线认证仅用于受控 loopback 实验服。
2. **已有实机 harness**。本机已核对 Java 17、1.20.1 JAR 和历史 E4 JSON 位于 `E:/LudensAgent/archive/_b03-runtime/`。用归档的 Java/JAR，记录实际版本与 JAR 哈希。预建全新的 `$DisposableServerDir` 与专用证据目录，由操作者在同意 EULA 后配置该 server 目录中的 `eula.txt`。写入以下 `server.properties`，以 loopback 连接并复现历史平坦测试世界。测试脚本会启动和停止 Java，并用服务端指令放置方块、移动玩家和清理实体。`B03_PORT` 是客户端端口，应与此处一致。依据 [B03 迁移台账实机配置](https://github.com/LudensAgent/curio-minecraft-adapter/blob/d8235e1be52519eb916ca7a34f9ae503b232d9fb/docs/tasks/minecraft-adapter-migration.md#L749)。

   ```properties
   server-ip=127.0.0.1
   server-port=25567
   online-mode=false
   enforce-secure-profile=false
   level-name=world
   level-type=minecraft:flat
   spawn-protection=0
   difficulty=peaceful
   view-distance=4
   simulation-distance=4
   ```

   ```powershell
   Set-Location $AdapterCandidate
   $B03RuntimeAssets = 'E:/LudensAgent/archive/_b03-runtime'
   $env:B03_JAVA = Join-Path $B03RuntimeAssets 'jdk/jdk-17.0.21+9/bin/java.exe'
   $env:B03_SERVER_JAR = Join-Path $B03RuntimeAssets 'server/server-1.20.1.jar'
   if (!(Test-Path -LiteralPath $env:B03_JAVA -PathType Leaf) -or
       !(Test-Path -LiteralPath $env:B03_SERVER_JAR -PathType Leaf)) {
     throw 'Set B03RuntimeAssets to a directory containing Java 17 and the Minecraft 1.20.1 JAR'
   }
   Get-FileHash -Algorithm SHA256 -LiteralPath $env:B03_SERVER_JAR
   $env:B03_SERVER_DIR = $DisposableServerDir
   $env:B03_PORT = '25567'
   $env:B03_EVIDENCE_DIR = $RunEvidenceDir
   $env:B03_EVIDENCE = Join-Path $RunEvidenceDir 'adapter-b03-b06.json'
   npm.cmd run test:e4
   ```

3. **B13 实机**。已有 harness 结束后，使用另一个独立世界或端口启动 Java，运行拟新增的 B13 组合入口。先用操作员固定场景与 scripted model 跑 E4，再换真实模型跑 E5。测试控制台负责布置场景、断开 transport 和独立核对服务端结果，记录为测试设施的动作。Core 与 Adapter 只走正式公开入口。各场景显式等待 spawn、已观测目标和 grant 激活，断言实际效果。
4. **停机与下一轮**。中止新派发，等待有界取消/终态，写出仍 unknown 的 operation 清单。分别关闭 Runtime、owner、借入 store 和服务端。复制证据后用新 OS 进程启动恢复批次。另测受控世界代次切换，验证旧 generation 的映射、空间句柄和 effect 权限失效。

Adapter 迁移台账记录历史 harness 共 28 条通过，其中 1 条是真实快照经受控 L5 摄入的 E2；另列 `b05-dismount-exact` 和 `b04-unloaded-chunk-boundary` 为 Not Run。L6 的受控 120 秒案例、跨进程回放和 E6 审查已有记录。真实 Mineflayer 重连与全链路长运行仍开放。**本轮 E4/E5 均待执行。** 依据 [E6 审查](https://github.com/LudensAgent/Ludens/blob/b6dc3448e2f25e09e9df8e1792b90411f05ab09a/docs/tasks/evidence/e6-final-review.md) · [原实机 harness](https://github.com/LudensAgent/curio-minecraft-adapter/blob/e8e95b47ede528d1bb700e54dd1e48162e4665a6/scripts/e4-minecraft-1.20.1.mjs)。

## 7. 合并验收矩阵

E0/E1 为静态、单层或受控验证，E2 为受控组合，E3 为明确路径的独立 OS 进程持久恢复，E4 为真实游戏与 SDK，E5 为真实模型自主决策。用领域和能力名标注证据，避免与旧台账的 E4-A、E5-GC 等批次名混读。以下各项为本轮待执行。G5 及 B13 场景需要补组合测试驱动。

| 场景 | 步骤 | 通过证据 |
| --- | --- | --- |
| B13-01 安装与信任（E2） | 安装、原样重装、改一字节、换不兼容版本与错误 Base provider 各运行一次 | 同一资产只产生一个有效 revision。坏包在激活前被拒，网络、写入和 dispatch 计数可核对。过期手册以 exact revision 判失效 |
| B13-02 就绪、观察、感知（E4） | 首连、spawn、短暂停、断线、遮挡/未加载格、死亡与条件性维度变化。独立采样服务端事实 | 就绪前无游戏动作。快照、时钟、scope、generation 与 source epoch 有证据；不可见/未载入仍 unknown；离线未补造时间或观察；死亡无隐式复活 |
| B13-03 P5/L7（E2→E4） | 两个 Session 分别绑定同一源的租约，活动 Run 内输入事件，结束后处理 pending。测试重复/迟到信号及操作员选择 | 事实在正确 Session 出现且只交付一次；关闭一个订阅后另一个可用；旧 source 被隔离；Wakeup 回调完成且可复入；当前 Run 模式不变，下一 Run 采纳显式模式 |
| B13-04 Base 成功（E2→E4） | `block.mine` 指定一格和预期状态，`block.place` 指定一格、支撑面和具体物品，`move.step` 指定方向和距离。每次先采集可见初始状态 | L6 exact registration 串到一个 executionId、一个 operationId。挖/放有服务端与 Adapter 读回，放置扣量与台账一致，移动有实测位移和控制释放。保留请求、执行、观察与目标的独立证据 |
| B13-05 权限和失败（E2→E4） | 缺 grant、取消前/后撤权、错 scope/epoch/ref、超预算、遮挡、有旧 target。对效应型操作比较前后意外改动 | dispatch 前拒绝项为零动作、零资源消耗；已派发取消区分 requested、confirmed 和 unknown。拦截进程内失效的 SDK 写许可和旧回执，已发往服务器的效果经读回对账或保留 unknown。已确认消耗仅结算一次 |
| B13-06 Derived 和恢复（E2→E3→E4） | 由操作者提供最小有界 Derived 测试资产，经候选、验证、试运行和批准，执行两个有序 Base call。在 prepared、已派发但未收据、已有终态但未结算的 checkpoint 重启 | 一个 P6 execution、两个不同 call/operation。原 material 和指纹保持；同 operation 确认结果至多一次结算；不能对账的 effect 保持 parked/unknown；恢复过程对同一已发 operation 的新增 invoke 数为 0 |
| B13-07 Progress 和真实重连（E3→E4） | 对同类真实有界 operation 分别验收正常完成、取消、transport 断开后同世界恢复、跨世界重建和 OS 重启；加入进度洪峰、分页、历史淘汰和关机。只有真实、获准的长运行路径才用于长时验收 | 正常长时目标为真实耗时 ≥120 秒，前 90 秒内至少 2 条有效 progress/Notice，并单列首末 progress 间隔以核对 LR-01 的 ≥90 秒跨度。检验终态优先、journal 水位不倒退、重复页不重写、`retentionGap` 与 `hasMore` 独立、旧 reporter 被拒。记录队列高水位、文件增长和取消延迟。缺少合适能力时把长时项记 Blocked |
| B13-08 窗口（B07 E4） | 指定容器/工作站、确定 slot、一次移转/制作或交易，故障场景在同步前关闭窗或断线 | 记录前后 slot、消费/产出、window sync 身份与确认；中断后释放控制，证据不足保持 unknown。按容器、炉、交易等窗口族分别判定 |
| B13-09 空间和导航（B08/B09 E4 + E3） | 同次采入可见格和容器锚点，关闭并独立进程重开 DB。给定目标或方向，测平地、阶差/落地、障碍局部改路、未知前沿、预算耗尽、取消。记录真实 transport 延迟 | SpatialFactsPort exact 范围读回、旧 epoch 不投影、未知未外推；导航实际终点与读回一致，受限于授权目标与手段；保留节点/边/读取数、segment 延迟和 WorkingSet lease |
| B13-10 非导航能力（B10 E4） | 按能力分别验证下降、游泳/氧量、船只、鞘翅、门户、指定挖放与钓鱼；按已实现入口和已知缺口拆例 | 各自产生物理与资源回执，停止后释放控制，跨维度重新观察。仅对正式注册 Base 声称 L4 E4；钓鱼 bite 等待若缺接缝则单独标 Blocked |
| B13-11 知识和认知（E2→E5） | 实际导入并查一项 Java 1.20.1 知识和与安装 revision 同步的操作手册。P3 Knowledge 和受支持的 P7 资源分别验证 retrieve→select→inject，通用 P7 Knowledge 按 §4 单列。按 I-13 让模型调用选定认知模块，提交学习候选，受信任操作者评审后重启与应用 | 来源、版本、权限与 scope 可追溯；拒绝错版本与旧手册；候选未改变领域状态；批准后幂等应用到一个 exact target；后续分析能引用原证据，新版本保留旧 exact revision；无隐式执行或项目/Skill 发布 |
| B13-12 模型自主性（E5） | 给真实模型观察与可选择的工具，不预填工具名、动作顺序或游戏策略。分别执行合法选择、不可用能力、证据不足和拒权场景 | 捕获 provider/model、上下文预算、实际 usage、工具选择、理由与独立效果。模型可以停止、请求澄清或换策略；运行时不替它选目的地、额外支出、补给或救援 |

## 8. 签收、证据与回退

- **候选进入 B13**需要源 SHA、独立 worktree、G1–G5、审查通过、B-prep READY、真实测试授权和独立环境。B12 已有的 `block.mine` E2 与 L6.6-C 受控 E2 可作基线对照。B13 的 live 通过需要候选自己的证据。
- **分层签收**由 L3 检查 owner、边界和 observed effects；L4 检查材料、grant、未知与对账；L5 检查来源、世界投影和 I-13；L6 检查注册、版本及可执行生命周期；Core 检查 P5/P6/L7 的会话、唤醒、进度与恢复；操作者确认账号、作用范围和世界读回。对每个必测场景标 `PASS`、`FAIL`、`PARTIAL`、`BLOCKED` 或 `NOT RUN`。
- **最终签收**要求当前三个 Base 的真实 Runtime→L6→L4/P6→Adapter→服务器→证据主链、受控 E3 及真实 transport 重连都有独立可复核证据，配套安装/资产/权限/事件与 E5 均达到拟交付声明。辅助能力单列通过范围。真实重连、长时进度、B13 主链或 I-13 缺证时，保留对应台账的限制；L6.6-E / L5.6 的完成状态以各自尚缺的验收关口为准。若先签收仅启动与人工操作的版本，发布记录须逐项给出尚未取得的证据与责任方。
- **晋级顺序**由维护者确认两仓候选与同一证据清单，先固定 Ludens 四包合同的晋级目标，再验收同一合同集构建的 Adapter。两仓各自提交评审并由维护者决定合入目标主线。若合入后的 HEAD 或工件字节发生变化，重跑受影响的受控检查、独立安装，以及对应 E4/E5 smoke 后再更新宿主锁文件。
- **回退**先冻结新派发并标记未结算 operation，按已部署的 SHA/锁文件和配置回到上一对工件，隔离候选 activation 和世界目录。恢复前对 Registry、L4 material、P6 journal、Adapter ledger 与 DB 的版本及备份作一次兼容性核对。已施加的世界效果分别对账；禁止通过重放命令、重用未知 operation 或覆盖存档来抵消。若数据不支持向旧版本读取，保留候选数据并以新隔离实例验证回退包。

每轮保存 `run.json`、命令与退出码、工件清单、测试输出、服务端日志、作用范围与权限摘要、状态事件和独立读回。记录最低字段如下。凭据由环境注入，证据只记录授权主体标识和必要的脱敏数据。

```text
runId, scenarioId, evidenceLevel, status, operator, startedAt, endedAt
ludensSha, adapterSha, hostSha, contractManifestSha256, packageSha256, lockfileSha256
nodeVersion, npmVersion, javaVersion, serverVersion, jarSha256, mineflayerVersion
sessionId, worldId, worldGeneration, environmentBindingId, environmentRevision
portId, scopeId, sourceEpoch, observationRef, skillRef, registrationRevision
executionId, materialRef, operationId, callId, invokeCounts, grantDecision
progressWatermarks, retentionGap, queuePeak, bytes, cancellationLatencyMs
receiptRef, directReadbackRef, observedEffects, resourceDelta, completenessScope
clientLogRef, serverLogRef, modelTraceRef, limitation, followupOwner
```

合同依据与旧状态参考 [平台整合台账](platform-consolidation.md) · [L6.6-A 基线](l6-6-a-baseline-and-integration-freeze.md) · [L6.6-E 进度收尾](l6-6-e-progress-reliability-closure.md) · [L3 cross-game 审查](../architecture/l3-cross-game-generality-review.md)。

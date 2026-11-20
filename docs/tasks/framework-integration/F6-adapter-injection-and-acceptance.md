# F6 — 参考适配器注入（Minecraft）与端到端验收

- 上级：[README.md](README.md)
- 前置：F1–F5 完成；`GameAdapterModule` 合同（ADR 0029）已 Accepted
- 涉及仓库：`E:/LudensAgent/curio-minecraft-adapter`（适配层）+ Ludens（部署侧 catalog）
- 性质：适配器侧按合同对齐 + 验收。**不在 Ludens 核心包中加入任何 Minecraft 逻辑**
- 必需评审：两个仓库各自运行 `code-review`；排查真实服务器问题时按需使用 `diagnosing-bugs`

---

## 1. 目标

1. 适配器仓库刷新契约产物，与 `integration/framework` 对齐；
2. 适配器实现 `GameAdapterModule`（Host + Lease 双视图），删除或停用不合规的 Core 视图路径；
3. 通过一个**游戏无关**的适配器一致性套件（`@ludens/composition/conformance`）；
4. 部署侧把模块加入 `adapters.catalog.ts`，通过网页端完成 安装 → 启用 → Session 启动；
5. E4（真实服务器动作验证）与 E5（真实模型自驱）证据入档。

## 2. 适配器现状 → 合同差距

| 合同要求（ADR 0029 / L3-E §4.1） | 适配器现状（`main@6810933`） | 需要做的 |
|---|---|---|
| 契约来源与 Ludens 当前版本一致 | `build-contract-artifacts.mjs` 钉在 Ludens `d433b7a`；`dist/` 与 tgz 早于进度回放合并；dev `tsconfig` 的 `paths` 指向 `../Ludens`（跟着主工作区的当前分支变化） | 改为钉在 `integration/framework` 的合并 SHA；重建 `dist/` 并重新打包；tsconfig 指向固定的契约产物，或者明确记录它指向的分支 |
| `GameAdapterModule.descriptor/packageRoot/connectionSchema/createHost` | 只有 `createMinecraftAdapter(config, options)`；`config = {host, port, username, version}` | 新增 `src/module.ts` 导出 `minecraftAdapterModule`；`connectionSchema` 声明 host、port、username、version（以及将来的 auth） |
| Host 拥有连接；断线后由 Host 重建 owner（适配器不能自动重连） | owner 进入终态后不可重新 initialize；每次连接都会递增 `sourceEpoch` | Host 内部负责「新建 owner + 原地更新 source 的 epoch」，**保持同一个 source 对象**（L3-E §4.1 规则 10）；`readHealth` 报告 connecting / ready / disconnected |
| Lease 的 `GameAdapterPort` 不实现 `getEventSource` / `getExecutionPort` | `coreView` 只有 manifest、initialize、shutdown（符合要求） | 保持；把 `coreView` 改造成 lease 的 `gameAdapterPort`（ref-counted initialize / shutdown） |
| Lease 的 `SkillAdapterPort` 与 Host 共享 ledger | `getSkillAdapterPort(binding)` 已有 durable 端口与进度回放 | 绑定到 lease，并校验 binding |
| `eventSource` + `createNormalizer(sessionId)` | 已有（`createEventNormalizer(sessionId)`） | 接入 Host 字段；normalizer 的 `EventHandling` 提示只能依据事实（见 §4 C7） |
| `spatialFacts`（可选） | `/spatial` 提供 `createMinecraftSpatialMemory`（L5.4 `SpatialFactsPort`，SQLite） | 由 Host 创建，数据放在 `dataDir` 下 |
| `subscribeObservations`（可选） | `examples/consumer/l5-observation-intake.ts` 能把快照映射为 L5 观察 batch | 移到 `src` 中，作为 Host 的观察流 |
| `baseImplementations` 来自可信的 L6 注册结果 | B12 `/base` 中已有 plan、apply、validate、bind 的流程 | Host 只接收 composition 传入的 catalog；**不在适配器内部注册 L6** |
| manifest 声明全部 base skill | `ludens.game.json` 只有 3 个 base skill（`block.mine`、`block.place`、`move.step`）；navigation 与 capabilities 没有声明 | 另立任务（适配器侧），逐个补为 base skill 声明 + contract；本阶段不扩充，只如实报告 |
| 知识只描述事实 | 34 篇知识中，`early-survival-and-resources.md`、`equipment-and-supplies.md` 的标题和检索词带攻略色彩 | 按 AGENTS.md §3.1 复查，改为机制描述或移出知识库 |
| 迁移台账准确 | `docs/tasks/minecraft-adapter-migration.md` §25.12、§26.9 写着 feature 分支「未合并」（实际已合并） | 更正 |

## 3. 任务卡

### F6-T1 契约产物与构建刷新（适配器仓库）

- 前置检查：在 `curio-minecraft-adapter` 和 `curio-minecraft-adapter-e4` 两个 worktree 中执行 `git status --short`，必须为空；`codex/*` 分支不碰。
- 新建分支 `feature/framework-integration`。
- `scripts/build-contract-artifacts.mjs` 的默认 SHA 改为 `integration/framework` 的合并 SHA；重建 `_b02-contracts-build` 或 overlay；决定 `_b08-contracts` overlay 是否还需要（spatial 合同已经在合并后的 cognitive-resources 中，预期可以去掉）。
- `npm run build && npm test && npm run typecheck`；重新打包 tgz，确认 `dist/operations/port.js` 中有 `readOperationProgress`。
- 更正台账。

### F6-T2 `minecraftAdapterModule`（Host + Lease）

- 按 §2 的表格实现；单元测试使用现有的 `createBot` 传输 seam（假 bot）。
- 用例：两个 lease 共享一个 Host；断线后 Host 重建 owner，source 对象不变且 epoch 递增；lease 关闭不影响 Host。

### F6-T3 一致性套件（Ludens 仓库，游戏无关）

`@ludens/composition/conformance` 导出 `runAdapterConformance(module, harness)`，gridworld 与 minecraft 都要通过。

| 编号 | 检查 |
|---|---|
| C1 | 身份三处对账；lease 不暴露 `getEventSource` / `getExecutionPort` |
| C2 | 每个 manifest base skill 都有对应的 `BaseSkillImplementation`，五个身份字段一致 |
| C3 | `AdapterOperationResult` 的状态覆盖 completed / rejected / failed / unknown / cancelled，且失败原因可以区分（同一种失败文本不能对应多种原因；这是 MinecraftLLM 的教训） |
| C4 | 进度序号严格递增；回放分页、`retentionGap`、cursor 正确 |
| C5 | 取消：在约定时限内进入 cancelled，或报告 unknown |
| C6 | `reserveEffect` / `settleEffect` 对同一 operationId 幂等 |
| C7 | 事件 normalizer 给出的 `EventHandling` 只依据事件的事实字段（检查方式：对同一事实输入、不同的 Agent 状态，提示不变） |
| C8 | 不支持的能力（时钟、空间等）显式报告 unsupported，不伪造 |
| C9 | 不阻塞事件循环（单次 base 调用中同步段 < 50 ms，用 `perf_hooks` 测） |
| C10 | 没有任何代码路径在没有 `invoke` 调用时执行游戏动作（监视传输层的写入：初始化之后、没有调用时为零写入，协议保活包除外） |
| C11 | `learningSignals` 声明（F3a §4）只引用已有的事件字段，不含建议文本；例如 `player.died` → `severe setback` |

### F6-T4 部署接入与网页端安装

- 在部署侧的 `adapters.catalog.ts` 中加入 `minecraftAdapterModule`（只做依赖链接，不改核心包）。
- 网页端：预检 → 安装（34 篇知识、3 个 base skill）→ 启用 → 新建 Session（连接本地 1.20.1 测试服务器）。

### F6-T5 E4：真实服务器动作验证

- 环境：Minecraft Java 1.20.1、Mineflayer 4.39.0、Java 17、Node 24，离线模式测试服务器。
- 复用适配器现有的 `test:e4` 脚本，并通过 composition 路径（`skill__execute`）重跑 3 个 base skill。证据（executionId、进度、结果、世界观察变化）写入 `docs/tasks/framework-integration/evidence/f6-e4.md`。

### F6-T6 E5：真实模型自驱

- 用真实 provider（DeepSeek 或其他 OpenAI 兼容服务），并使用一个**中性人格**（不含路线）。分两轮：一轮不给目标，一轮给一个简短目标（例如「了解你周围的环境」）。
- 连续运行 ≥ 60 分钟，期间无操作员消息。记录：Run 数、两种心智的占比及其来源、skill 调用的成功 / 失败分布、derived 候选数、token 与 cache-hit 比例、Session 暂停和恢复各一次、断线重连一次。
- 验收：Agent 持续推进（没有长于 `maxIdleHeartbeatSeconds` 的停滞）；README §5.2 的负向断言在日志中全部成立；缓存命中率达到 [core 缓存优化文档](core-context-cache-optimization.md) 中设定的目标。
- 证据写入 `evidence/f6-e5.md`。不把「skill 返回成功」写成「目标达成」。

## 4. 风险

| 风险 | 处理 |
|---|---|
| 适配器的 base skill 太少（只有 3 个），Agent 能做的事有限 | 如实记录；扩充 base skill 另立适配器任务（每个都要有 contract、实现和 E4 证据） |
| 真实服务器不稳定 | E4 / E5 失败时用 `diagnosing-bugs` 先复现，不修改框架的边界来迁就 |
| 知识库中的攻略性内容 | F6-T1 前后复查；E5 前必须完成 |

## 5. 实施批次

实际执行拆分为六个可独立审核的批次，详细范围、验收证据与进度见
[`docs/integration/F6-execution-tracker.md`](../../integration/F6-execution-tracker.md)：

| 批次 | 任务卡 | 仓库 | 状态 |
|---|---|---|---|
| 批次 1 | F6-T3 一致性套件 | Ludens | 已完成（`0bb0f5b`、`cc87160`、`7e916c0`） |
| 批次 2 | F6-T1 契约产物刷新 | Adapter | 已完成（`ef8cce3`） |
| 批次 3 | F6-T2 `minecraftAdapterModule` | Adapter | 已完成（`ed4c948`；C4 显式 skip） |
| 批次 4 | F6-T4 部署接入 | Ludens | 已完成（本批提交；真实服务器流程待 E4） |
| 批次 5 | F6-T5 E4 真实服务器 | Adapter | 由用户在环境就绪后执行 |
| 批次 6 | F6-T6 E5 真实模型 | Ludens | 由用户在环境就绪后执行 |

## 6. 验收状态

以执行任务文档为准。代码批次（1–4）完成不等于 F6 验收完成；E4 / E5
证据缺失时不得把「适配器测试通过」写成「端到端验收通过」。

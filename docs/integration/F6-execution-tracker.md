# F6 执行任务文档 — 参考适配器注入（Minecraft）与端到端验收

- 上级任务文档：[F6-adapter-injection-and-acceptance.md](../tasks/framework-integration/F6-adapter-injection-and-acceptance.md)
- 总纲：[README.md](../tasks/framework-integration/README.md)
- 涉及仓库：Ludens（`E:/LudensAgent/Ludens`）+ Adapter（`E:/LudensAgent/curio-minecraft-adapter`）
- 前置：F1–F5 已完成；`GameAdapterModule` 合同（ADR 0029）已 Accepted
- 性质：适配器侧按合同对齐 + 验收。**不在 Ludens 核心包中加入任何 Minecraft 逻辑**
- 本文档是 F6 实施的**唯一进度依据**。每批次开始前先读本文档，确认当前批次目标与待办。

---

## 1. 当前状态与问题

F6 的目标是把 `curio-minecraft-adapter` 作为**静态链接的参考适配器**注入组合层，
并完成 E4 / E5 证据。当前实际状态：

| 项目 | 现状 | 缺口 |
|---|---|---|
| 契约产物 | `scripts/build-contract-artifacts.mjs` 默认钉在 Ludens `d433b7a`；`dist/` 与 tgz 早于进度回放合并 | 需要按 `integration/framework` 重刷并重新打包 |
| `GameAdapterModule` | 适配器只有 `createMinecraftAdapter(config, options)`；没有 Host / Lease / descriptor / connectionSchema | 需要新增 `src/module.ts` |
| Host 连接拥有权 | owner 进入终态后不可重新 `initialize()`；断线只能由宿主重建 owner | Host 需要「同一 source 对象 + 新 owner + epoch 递增」的重连 |
| Lease 双视图 | `coreView` 只有 manifest / initialize / shutdown；`getSkillAdapterPort(binding)` 已有 durable 端口 | 需要绑定到 lease 并校验 binding |
| 观察流 | 映射逻辑只在 `examples/consumer/l5-observation-intake.ts` | 需要移入 `src`，作为 Host 的 `subscribeObservations` |
| 空间事实 | `/spatial` 已有 `createMinecraftSpatialMemory` | Host 需要按 `dataDir` 创建并暴露 `spatialFacts` |
| Base 实现 | 适配器接受 `MinecraftBaseActionImplementation[]`（B15 绑定结果） | Host 只接收 composition 传入的可信 catalog，不在适配器内注册 L6 |
| 一致性套件 | 批次 1 已新增 `@ludens/composition/conformance`；gridworld 适用检查通过 | minecraft 尚需在批次 3 通过；C6/C10 在 gridworld 上显式 skip |
| 部署接入 | `examples/control-plane/adapters.catalog.ts` 只有 gridworld | 需要记录 Minecraft 部署接入步骤与代码片段 |
| E4 / E5 | 没有证据 | 需要真实服务器与真实模型；本机当前不可用（见 §5） |

## 2. 根因分析

1. **适配器与框架的装配合同没有落地。** 现有 `createMinecraftAdapter` 是
   单 owner 的对象工厂，符合 L4 合同，但不包含 ADR 0029 要求的 Host / Lease
   结构：连接、环境、ledger 的拥有权、ref-counted lease、可重连的稳定 source。
2. **验证手段是 ad-hoc 的。** 适配器自带 27 项 E4 只覆盖适配器路径；没有
   一个游戏无关的一致性套件迫使 gridworld 与 minecraft 在同一组检查下对齐。
3. **契约产物时间点错位。** 契约 tarball 生成于 `d433b7a`，早于进度回放合并；
   安装产物与当前源码可能不一致，导致「源码测试通过、打包后行为不同」。
4. **环境依赖没有在计划里显式分层。** T1–T4 是代码/构建任务，可在本机完成；
   T5/T6 需要真实 Java 1.20.1 服务器、Java 17 与真实模型凭据，属于环境任务。
   两者混在一起会让「代码完成」被误报为「验收完成」。

## 3. 批次划分

| 批次 | 对应任务卡 | 仓库 | 范围 | 完成条件 |
|---|---|---|---|---|
| 批次 1 | F6-T3 | Ludens | `@ludens/composition/conformance`：C1–C11 检查、报告结构、gridworld 一致性测试 | 套件导出并构建通过；gridworld 全部**适用**检查 pass；负向/缺场景用例显式 fail 或 skip |
| 批次 2 | F6-T1 | Adapter | 契约产物重刷到 `7e916c0`；重建 dist/tgz；台账更正 | 已完成，提交 `ef8cce3`；`npm run build`/`typecheck` 通过，`dist/operations/port.js` 含 `readOperationProgress`；999 项测试属于随后的批次 3 |
| 批次 3 | F6-T2 | Adapter | `src/module.ts`：`minecraftAdapterModule`、Host、Lease、观察流、spatial、重连；一致性测试 | 已完成，提交 `ed4c948`；原始 lease 引用计数；断线 `reconnect` 保持 source 并更换复合 epoch；minecraft 一致性 `passed=true, complete=false`（C4 skip） |
| 批次 4 | F6-T4 | Ludens | 部署侧 catalog 接入（依赖链接 + 文档），不改核心包 | 已完成（本批提交）；部署手册 + 模板目录；安装/启用/新建 Session 是离线步骤但未在部署中执行，Session 启动需 E4 环境 |
| 批次 5 | F6-T5 | Adapter | E4 真实服务器动作验证 | 需要 Java 17 + Minecraft 1.20.1 测试服；证据 `evidence/f6-e4.md` |
| 批次 6 | F6-T6 | Ludens | E5 真实模型自驱 | 需要真实 provider 与测试服；证据 `evidence/f6-e5.md` |

### 3.1 批次依赖

```text
批次 1（一致性套件）
    ├─► 批次 3（minecraft 通过套件）
批次 2（契约刷新） ─► 批次 3 ─► 批次 4 ─► 批次 5 ─► 批次 6
```

批次 1 与批次 2 可独立推进；批次 3 依赖两者。

## 4. 验收标准（对应 F6 §3）

状态按「套件实现 / gridworld / minecraft」记录。`skip` 不等于通过；
每一项必须说明 skip 的原因。

| 检查 | 套件实现 | gridworld | minecraft |
|---|---|---|---|
| C1 身份与 lease 表面 | 已完成 | pass | pass |
| C2 base skill ↔ 五字段实现 | 已完成 | pass | pass |
| C3 状态覆盖与失败可区分 | 已完成 | pass | pass |
| C4 进度顺序 / 分页 / retention | 已完成 | pass | skip（现有 base skill 不报告进度） |
| C5 取消时限 | 已完成 | pass | pass |
| C6 reserve / settle 幂等 | 已完成 | skip（无严格预留） | pass（`effectLimits` 配置） |
| C7 事实驱动的 EventHandling | 已完成 | pass | pass |
| C8 不支持能力显式声明 | 已完成 | pass | pass |
| C9 同步段 < 50 ms | 已完成 | pass | pass |
| C10 无 invoke 时零写入 | 已完成 | skip（无传输层） | pass（真实写入计数） |
| C11 学习信号只引用事实 | 已完成 | pass | pass（`player.death`） |

- [x] 一致性套件导出并构建通过（批次 1）
- [x] gridworld 通过全部**适用**检查；C6/C10 显式 skip，原因见上
- [x] minecraft 通过全部适用一致性检查；C4 显式 skip，`complete=false`
- [x] 部署 catalog 与模板 + 操作手册已交付；真实服务器流程待 E4 环境

- [ ] E4 证据（真实服务器，批次 5）
- [ ] E5 证据（真实模型，批次 6）

## 5. 环境约束与阻塞

本机检查结果（2026-11-20）：

| 依赖 | 状态 | 影响 |
|---|---|---|
| Node | `v24.14.1` | 满足 |
| Java | `26.0.1` | E4 文档要求 Java 17；未验证 26 能否运行 1.20.1 服务端 |
| 本地 25565 | 关闭 | 无测试服务器 |
| 模型 provider 凭据 | 未设置 | 无法执行 E5 |

因此批次 5、6 在环境就绪前保持**未完成**，不写成通过。按用户指示，
E4 / E5 由用户在环境就绪后执行；执行时使用
`docs/extensions/minecraft-adapter-deployment.md` 的部署步骤与
`docs/tasks/framework-integration/F6-adapter-injection-and-acceptance.md`
§3 的证据要求。

## 6. 进度记录

（每批次完成后在此记录：实际修改、评审结论、验证结果、遗留问题、下一批计划。）

### 批次 1 — 已完成（F6-T3 一致性套件）

**实际修改**

- 新增 `packages/composition/src/conformance.ts`，导出
  `runAdapterConformance` / `formatAdapterConformanceReport`；包
  `@ludens/composition/conformance`。
- 新增 `packages/composition/test/conformance.test.ts`（gridworld 适用检查 +
  负向：违规 lease、能力声明矛盾、缺状态用例）。
- 新增 `packages/composition/test/conformance-branches.test.ts`（表驱动失败
  分支，覆盖每一个检查的拒绝路径、初始化失败回滚、原始 lease 释放与超时
  取消；两个测试文件合计 100 个用例）。
- `packages/testing/gridworld-adapter/src/gridworld.ts`：unknown 结果改为
  `effectsKnown: false`、去掉已完成输出、使用准确的 summary；C3 要求非完成
  结果带可区分错误码、completed 必须带证据，并对畸形结果失败关闭。
- `packages/composition/package.json`：新增 `./conformance` 导出。

**设计约束**

- 套件不生成目标、动作或策略；所有操作 fixture 由适配器自己的 harness 提供。
- 缺少 fixture 时返回 `skip` 并写明原因；`skip` 不隐藏失败。
- C1 同时检查组合层 lease 与适配器原始 lease（组合层 lease manager 只复制
  已知字段，会隐藏违规方法）；原始 lease 在套件结束时统一释放。
- 初始化失败时关闭已打开的 lease 与 host；超时触发 `AbortController.abort()`。

**验证**

- `npm test --workspace @ludens/composition`：738/738 通过。
- `npm test --workspace @ludens/gridworld-adapter`：26/26 通过。
- 定向覆盖率（两个 conformance 测试文件）：
  `conformance.ts` 行 100.00% / 分支 97.46% / 函数 100.00%。
- gridworld 的 C6 / C10 为 skip：前者没有严格预留（`unsupported`），后者
  没有传输层。两者在批次 3 由 minecraft 的真实 fixture 覆盖。
- 已知限制：C9 只测量首个 `await` 之前的同步段；C11 的字段表来自 harness，
  声明形状由 package loader 先行校验。

**评审**

| 轮次 | 范围 | 结论 | 修复 |
|---|---|---|---|
| 1 | Standards + Spec 并行（code-review skill） | lease 泄漏、初始化无回滚、超时未取消、gridworld unknown 语义错误、C4/C6/C7/C10 假通过、C2/C8 缺口、覆盖率不足 | 全部修复：lease/回滚清理、abort、unknown 语义、C3 证据要求与运行时形状守卫、C2 skill 能力、C4 零事件 skip、C6 unsupported skip、C7 sessionId 校验、C8 clock/空间、移除不可达分支、覆盖率补齐 |
| 2 | 修复后的完整 diff | C6 仍可被“总是 rejected”空过；C3 对畸形结果抛异常；超时 abort 与原始 lease 释放未被测试；C4 分页 256 次后静默通过；C7 空信号 skip 理由不准确 | 全部修复：C6 rejected skip；C3 运行时形状校验；新增 abort / 原始 lease 释放 / 分页不终止 / 空信号测试；C7 增加 host 状态变化 seam；报告新增 `complete` 语义 |
| 3 | 第二轮修复后的完整 diff | C3 对 null 结果仍抛异常；C4 用 limit=1/256 页会误判长回放，且探测用了适配器私有 cursor；C10 基线在检查内部重置；C8 未检查 observation；C7 无状态 seam 仍 pass；C2 同名 bindingKey 冒充；C11 无声明时 pass；报告未显示 `complete` | 已修复：C3 对象形状守卫；C4 limit=16/512 页并接受 invalid_cursor；C10 基线移至 openRun 之后；C8 增加 observation 对称检查；C7 无 prepare 时 skip；C2 改为三字段精确匹配；C11 无声明时 skip；报告头显示 `passed/complete` |
| 4 | 第三轮修复后的完整 diff | Spec PASS（仅文档计数与 C3 措辞）；Standards 发现 C4 双方位探测接受任意非 page 结果、C4 对畸形 page/event 仍抛异常、四处修复缺回归测试、tracker C3 措辞过时 | 已修复：探测只接受 invalid_request/invalid_cursor；page/event/字段运行时守卫；新增 C2 版本、header、invalid_cursor、畸形数据测试；tracker 计数与 C3 措辞更正 |
| 5 | 第四轮修复后的 delta | Standards PASS（C4 探测、畸形数据守卫、回归测试、tracker 计数全部核对）；Spec PASS（C3 措辞与计数已更正） | 无阻塞项。C10 基线放置由检查顺序与代码审查覆盖；可选的增量计数 fixture 记录为后续改进 |

**批次 1 最终复审**

双轴 PASS。最终验证：两个 conformance 测试文件 96/96；composition 734/734；
gridworld 26/26；`conformance.ts` 覆盖率 100.00/97.31/100.00；两仓
typecheck 通过。C6/C10 在 gridworld 上 skip（原因见 §4），C4 在 minecraft
上将在批次 3 记录为 skip（现有 base skill 未报告进度）。

**已知限制（如实记录）**

- C6 只验证同一 operationId 的回复与结算幂等；副作用是否重复执行由适配器
  自身的 operation ledger 测试覆盖，套件无法从端口观察。
- C7 通过 Session id 与可选 `prepare(host)` 状态变化验证事实驱动；它不执行
  真实 Agent Run。`prepare` 是否真正改变 Agent 状态由 harness 诚实性决定，
  一个空 `prepare` 只能证明 normalizer 被重新求值。
- C9 只测量首个 `await` 之前的同步段。
- C10 的计数口径由 harness 提供，必须排除握手与保活包；观察窗口 100 ms。
  基线在 `openRun` 之后立即读取；没有可移植的 fixture 能在基线与 C10 之间
  注入一次“无 invoke 的游戏写入”，因此该放置由检查顺序与代码审查覆盖。
- C11 的字段表由 harness 提供；声明形状已由 package loader 基于包内事件
  合同校验。模块没有声明任何学习信号时返回 skip，而不是空过。
- C3 不把 `unknown` 与 `effectsKnown` 绑定：完成结论可以未知，而效果边界
  仍然已知（例如目标复读为未变化）。
- `passed` 表示未观察到违规；需要全部检查通过时读取 `complete`。

**提交**

批次 1 与本状态在同一提交中落地（Conventional Commit，无模型署名）。

### 批次 1b — 补充分支（C4 未派发操作 + 延迟取消）

**原因**：Minecraft 适配器在 dispatch 前拒绝或取消的操作没有 ledger 记录，
C4 原实现会把 `unknown_operation` 当作失败；同时 `abort: after_start` 只能
在同一 tick 取消，无法覆盖“已开始后取消”。

**修改**

- `ConformanceOperationCase.abortAfterMs`：延迟触发 abort，允许操作真正开始。
- C4：`unknown_operation` 仅在结果状态为 `rejected` / `cancelled`，或 harness
  明确声明 `abort: "before"`（未派发）时接受；completed / failed / unknown
  缺失记录仍然失败；“分页未终止”只在真正读到过一页后报告。
- 双方位探测选择已派发的 operation，避免被未派发记录掩盖。
- 新增 3 个分支用例（未派发拒绝、延迟取消、仅拒绝记录的探测）。

**验证**：99/99 定向测试；composition 737/737；覆盖率
100.00/97.12/100.00。Standards 与 Spec 复审 PASS。

**提交**：本状态与批次 1b 同一提交（Conventional Commit，无模型署名）。

**下一批**

批次 2（F6-T1）：在适配器仓库重刷契约产物并更正迁移台账。依赖批次 1
提交（`conformance` 必须进入契约工件，才能被适配器测试引用）。

## 7. 适配器仓库与部署接入记录

| 批次 | 仓库 | 提交 | 摘要 |
|---|---|---|---|
| 批次 2（F6-T1） | Adapter | `ef8cce3` | 契约工件钉在 Ludens `7e916c0`，工件集加入 composition；单一 `_b02` 目录；台账更正 |
| 批次 3（F6-T2） | Adapter | `ed4c948` | `minecraftAdapterModule`、Host/Lease、重连与复合 epoch、观察流、spatial、可信 catalog 绑定、manifest 路径基线与 `player.death` |
| 批次 4（F6-T4） | Ludens | 本批提交 | 部署手册 `docs/extensions/minecraft-adapter-deployment.md`；模板目录 `examples/control-plane/adapters.catalog.minecraft.ts` |

**批次 3 验证摘要**

- 适配器 `npm run typecheck`、`npm run build`、`npm test`：999/999；移除
  `dist/` 后仍通过。
- minecraft 一致性：C1–C3、C5–C11 pass；C4 skip（现有 base skill 不报告
  进度）；`passed=true`、`complete=false`。
- `module.ts` 覆盖率 99.54% 行 / 84.73% 分支 / 92.31% 函数；未覆盖项为
  观察映射失败 catch、可选模板能力缺失分支、epoch 回退、畸形 raw event
  与非 `Error` 抛出。
- 复审：Standards/Spec 多轮 PASS；剩余限制已写入适配器台账 §27.2。

**批次 4 边界**

部署手册与模板目录已交付。安装 → 启用 → 新建 Session 是离线步骤
（创建只校验 `connectionSchema`），但未在部署中实际执行；Session 启动
才需要 E4 测试服，同样未执行。两者都不写成通过。

### B18 扩展 Base 目录与空间接线（2026-11-20）

| 项 | 结果 |
|---|---|
| 适配器提交 | `c854fce feat(base): publish the action, navigation and capability catalog`（独立仓 `curio-minecraft-adapter`） |
| Ludens 提交 | `ba3d8d8 feat(composition): bind adapter spatial facts to session cognition` |
| Base 目录 | 36 个声明 / 72 份合同；动作 18、导航 2、能力辅助 13；T3 既有 3 个保持 |
| 安装 | 新数据目录（保留 profiles/providers/secrets）install → enable；`36 registration(s)`、`36 validation(s)`、`36 published, 0 reused`、73 contract refs；36 个 Base 全部 active |
| 数据目录 | `ludens-minecraft-data-b18`（旧目录保留备份；无活动 Session） |
| 空间 | `GameAdapterModule.spatialFor` + `host.spatialFacts` → P7 spatial provider；`resource__query {source:"spatial"}` / `resource__read`，无新工具名 |
| E2 | 动作层 block.mine/look/move.step；容器层 item.toss；导航层 move.travel_to；能力层 block.place_torch（真实 L4 → 账本） |
| 未运行 | E4 真实服务器动作、E5 真实模型自驱、导航/能力长操作实时 progress、其余技能逐个 E2 |

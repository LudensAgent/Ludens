# F1 执行任务文档 — 组合内核 `@ludens/composition`

- 上级任务文档：[F1-composition-kernel.md](../tasks/framework-integration/F1-composition-kernel.md)
- 总纲：[README.md](../tasks/framework-integration/README.md)
- 前置：F0 已完成（`integration/framework`，F0 记录见
  [`f0-merge-record.md`](../tasks/framework-integration/evidence/f0-merge-record.md)）；
  C0–C2 已完成（ADR 0030，基线见
  [`cache-baseline.md`](../tasks/framework-integration/evidence/cache-baseline.md)）
- 层：Shared Infrastructure / L3-E Application Composition
- 性质：**能力 + 约束**（装配、生命周期、授权），不含策略
- 本文档是 F1 实施的**唯一进度依据**。每批次开始前先读本文档，确认当前批次目标与待办。

---

## 1. 当前问题

`integration/framework` 已经包含心智、技能、认知、执行四层，但没有任何生产组合根：

1. 唯一被验证过的四层接线只存在于测试 fixture
   （`packages/core/test/fixtures/live-skill-composition.ts`）与
   `examples/mind-runtime`、`examples/research-runtime`；
2. 没有 `@ludens/composition` 包，也没有 `GameAdapterModule` 装配合同，
   新适配器无法以同一方式注入；
3. 适配器 Host / Lease 的引用计数、共享部署存储、grant authority、
   access policy、事件绑定与环境身份盖章都没有生产实现；
4. 没有 gridworld 测试适配器，F2–F6 无法在无真实游戏的情况下做端到端验收；
5. F1 要求的 C1 遗留项（组合层 system prompt 字节稳定性测试）没有落点。

## 2. 根因分析

- 四层能力已经具备，但「谁负责装配、谁拥有 store、谁分配 lease、谁授予
  grant」只在 L3-E 文档中冻结，尚未落成代码。缺的不是新能力，而是**唯一
  组合入口**及其依赖方向约束（L3-E §1、§4.1、§5）。
- 现有 fixture 为了测试便利直接构造所有组件，绕过了 Host/Lease 生命周期、
  环境身份盖章、grant 配置来源与故障关闭规则；把这些行为直接复制到生产
  代码会丢失 L3-E 的约束。因此 F1 的根因处理是：**新建组合层，把已验证的
  接线搬入生产代码，同时补齐 Host/Lease、部署存储与信任边界**。
- 没有测试适配器时，组合层只能靠 fixture 验证，无法满足「同一合同可注入
  第二个适配器」的验收口径。

## 3. 改进方案

按 F1 任务卡的 T1–T7 实施，保持依赖方向
`composition → core / capabilities / cognitive-resources / execution`：

1. 新增 `packages/composition` 与 `GameAdapterModule` 合同（ADR 0029）；
2. 新增 `packages/testing/gridworld-adapter`，实现合同并带故障注入；
3. 实现 ref-counted lease 与部署级共享存储（含 Memory/Knowledge 可注入
   Provider 接缝）；
4. 把 `live-skill-composition.ts` 的技能接线搬入 `skills.ts` /
   `grants.ts` / `access-policy.ts`；
5. 接通 Memory / Knowledge / World / Spatial / Cognitive 与观察写入；
6. 实现 `createSessionRuntime`、prompt 组装、事件盖章与只读 observer；
7. 用脚本化 ModelProvider 在 gridworld 上完成端到端链路与自主性负向测试。

不改变任何已冻结 ADR 的结论；适配器包只依赖合同子路径，不导入 core 私有实现。

## 4. 批次划分与修改范围

| 批次 | 对应任务卡 | 范围 | 预期结果 | 提交 |
|---|---|---|---|---|
| 批次 1 | F1-T1 | ADR 0029；`packages/composition` 骨架；`adapter-module.ts` 类型与 `createAdapterModuleValidator`；测试 | 新包可 typecheck/test；ADR Accepted；validator 表驱动用例通过 | `feat(composition): add adapter module contract and adr` + 文档 |
| 批次 2 | F1-T2 | `packages/testing/gridworld-adapter`：module、host、双视图 lease、3 个 base skill、事件、观察、spatial、进度回放、故障注入；测试 | Host/Lease 合同用例通过；event source 对象稳定；`ludens.game.json` 与知识资产就绪 | `feat(gridworld): add reference test adapter` |
| 批次 3 | F1-T3 | `lease.ts`、`stores.ts`（L6/L4/P6/journal/wakeup/session/memory/knowledge/world）；Provider 注入接缝与生命周期；测试 | 引用计数、交错关闭、工厂失败 fail-closed、路径与身份校验用例通过 | `feat(composition): manage adapter leases and deployment stores` |
| 批次 4 | F1-T4～T6 | `skills.ts`、`grants.ts`、`access-policy.ts`、`cognition.ts`（含 cognitive 资产存储 `createJsonFileCognitiveAssetStorage` → `openCognitiveAssetStore`）、`observations.ts`、`events.ts`、`prompts.ts`、`session-runtime.ts`（含 `assertEnvironment`：自报环境与可信配置逐字段比对，不一致 fail closed）；测试 | `createSessionRuntime` 组装四层；工具面/授权负向测试通过；observer 只读事件流可用 | `feat(composition): assemble session runtime` |
| 批次 5 | F1-T7 | `test/e2e-gridworld.test.ts`；`examples/composition/run-gridworld.ts`；`resource__query` 描述补 `spatial`；覆盖率 | §1 第 4 条完整链路 + 负向测试 + shutdown/restore 通过；覆盖率达标 | `test(composition): cover gridworld end to end` + 文档 |

批次外事项（明确不做）：包安装与持久化目录（F2）、persona/初始目标/自驱调度
（F3）、HTTP（F4）、真实游戏适配器（F6）。

**提交策略**：批次内进度、评审与文档更新保持未提交，待本批次检查与审核通过后
一次性提交；只暂存本批次显式路径。已有未跟踪的 F2–F6 计划文档与 codex 文档
不暂存、不删除。

## 5. 验收标准

1. `packages/composition` 加入 workspace，有 `typecheck` / `test`，通过
   `@ludens/composition/*` 自引用；依赖方向符合 F1 §2.1。
2. `GameAdapterModule` 合同定稿并记录为 ADR 0029（D1 已批准，状态 Accepted）。
3. gridworld 适配器按合同实现：3 个 base skill、事件、观察流、spatial、
   进度回放、故障注入；无时钟时显式 `unsupported`。
4. 端到端测试覆盖：`capability__list` → `skill__execute` → 执行完成通知唤醒
   → `resource__query`（world / spatial / knowledge）→
   `skill__manage derive/validate/record_trial/publish` → 执行 derived skill
   → shutdown → restore；证据链（skill 返回、world 观察、release 状态）分别可查。
5. 自主性负向测试通过（README §5.2 第 1、5 条）：没有 Agent 工具调用时组合层
   不执行 skill/适配器动作；安装/启用类动作不创建 Session、不启动 Run、不授予 grant。
6. 新代码覆盖率：行与函数 100%，分支 ≥95%（无法通过公开 seam 到达的防御分支
   需记录）。
7. 系统 prompt 在同一 Session 的两种心智下逐字节相同（C1-4 遗留项）。
8. 所有批次通过 `code-review`（新包/跨层组合另加 `codebase-design`），最终
   提交不含 Claude 署名。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`

| 批次 | 状态 | 说明 |
|---|---|---|
| 批次 1 | 已完成 | ADR 0029 Accepted；合同/validator/测试落地；评审 PASS（5 轮） |
| 批次 2 | 已完成 | gridworld 适配器、数据资产与测试落地；评审 PASS（3 轮） |
| 批次 3 | 已完成 | lease、部署存储、Provider 注入接缝与测试落地；评审 PASS（3 轮） |
| 批次 4 | 已完成 | 技能/授权/认知/观察/事件/prompt/Session 组装落地；评审 PASS（3 轮）；最终覆盖率在批次 5 汇总 |
| 批次 5 | 已完成（§6 例外） | full e2e、示例、P6 stale 重试与证据链落地；评审 PASS；验收 §6 覆盖率缺口见 §7.9 |

### 批次 1 记录

实施时间：2026-11-20。

**修改**

- 新增 `docs/adr/0029-application-composition-and-adapter-module.md`：
  `GameAdapterModule` / `GameAdapterHost` / `AdapterLease` /
  `AdapterEnvironmentFacts` 合同；激活前四处身份对账与结构前置检查；
  Host/Lease 生命周期；部署存储作用域表与 Provider 注入接缝；
  `createSessionRuntime` 调用图（含 `assertEnvironment`）。
- 新增 `packages/composition`：`package.json`、`tsconfig.json`、
  `src/adapter-module.ts`、`src/index.ts`；加入根 workspaces 与 lockfile。
- `createAdapterModuleValidator()` 表驱动测试：50 个用例，覆盖身份三处
  对账（含 moduleId）、禁用端口、binding、host/optional 端口形状与
  结构前置条件。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck`（composition / 根 workspaces） | 通过 |
| `node --test`（composition） | 50/50 通过 |
| 覆盖率（composition `src`） | line 100% / branch 100% / funcs 100% |

**评审**

- `code-review`（Standards + Spec 双轴）共 5 轮；`codebase-design` 1 轮。
- 已修复：覆盖率不足；导出未落地子路径；tracker/README 状态过期；
  ADR lease 生命周期表述；身份比较重复；环境事实命名与世界身份嵌套；
  moduleId 未对账；ADR 缺调用图/作用域表/Provider 注入生命周期；
  `worldId` 差异未记录；调用图先校验后 acquire；Provider 写入例外遗漏。
- 剩余非阻塞项：`checkManifestIdentity` 局部变量与 helper 同名（可读性）；
  测试中嵌套 spread 样板（后续可收敛）。
- 结论：PASS。

### 批次 2 记录

实施时间：2026-11-20。

**修改**

- 新增 `packages/testing/gridworld-adapter`：`GameAdapterModule` 实现、
  Host、双视图 lease、3 个 base skill（`grid.move_step` / `grid.pick` /
  `grid.drop`）、事件源（`entity_entered` / `item_changed`）、观察批次、
  sectioned-voxel `SpatialFactsPort`、进度回放、故障注入（failed /
  timeout / unknown / disconnect）与健康状态。
- `GameAdapterModule` 增加结构化 `capabilities.supported/unsupported`；
  gridworld 显式声明 `clock` 不支持；validator 与测试同步。
- 数据资产：`ludens.game.json`、2 篇纯事实知识文档、7 个合同、3 个 base
  skill 声明；`.gitattributes` 将 assets 标记为 `-text`，保证 F2 按字节
  校验完整性。
- 根 workspaces 与 lockfile 加入 gridworld。

**验证**

| 检查 | 结果 |
|---|---|
| 根 `npm run typecheck` | 通过（6 个 workspace） |
| composition `node --test` | 53/53 通过 |
| gridworld `node --test` | 23/23 通过 |
| 覆盖率（新模块） | line 100% / branch 100% / funcs 100% |
| 资产完整性测试 | 12 个文件的 bytes + SHA-256 与 manifest/TS 数据一致 |

**评审**

- `code-review`（Standards + Spec）3 轮。
- 已修复：`openLease` 忽略传入 binding；时钟未结构化声明；中性命名
  （`cell.open` / `item.token`）；知识文档含操作指引；测试读取 Host 内部
  状态；shutdown 后仍可执行；unknown/disconnect 误改写已确定的拒绝；
  pick/drop 忽略 item 输入；`item_changed` 未断言；evidence 误用 hash 字段；
  资产镜像漂移无测试；skillId 与 F1 §2.7 不一致；Windows CRLF 破坏字节校验。
- 剩余非阻塞项：`exec.*` 合同也列入 `assets.contracts`（§4.3 允许省略，
  保留无害）。
- 结论：PASS。

### 批次 3 记录

实施时间：2026-11-20。

**修改**

- 新增 `src/lease.ts`：ref-counted Adapter lease manager；首个 lease
  initialize 打开 host，最后一个 release 关闭底层 lease 与 host；并发
  initialize 串行化；initialize/reopen 失败 fail closed；重复 shutdown
  幂等；有活动 lease 时 `close()` 拒绝；完整转发可选 GameAdapterPort /
  SkillAdapterPort 方法。
- 新增 `src/stores.ts`：L6 Registry、L4 material/runtime、Session 存储、
  Knowledge、按 Session 路由的 P6 Journal 与 wakeup delivery、Memory
  分区缓存、World provider 缓存、默认路径与关闭顺序；注入 Provider 的
  `domain` / `providerId` / `CONTRACT_VERSION` / `ingest`+`update` 校验；
  默认 SQLite 由组合层关闭，注入 Provider 不关闭。
- Memory 分区键防御性复核：空值、`..`、分隔符、Windows 保留名、结尾
  点/空格、大小写折叠冲突（含进程重启后的磁盘同名冲突）。
- `close()` 依次尝试所有资源、聚合失败并抛 `AggregateError`，失败项
  保留供下次 `close()` 重试；成功后幂等。
- 部署级 `listPending` 合并各 Session 分页并按 `createdAt`/executionId
  排序，支持 `offset:<n>` 游标，避免恢复时静默丢记录。
- cognitive 资产存储移至批次 4（`cognition.ts`），本批不再声称。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck`（composition / 根 workspaces） | 通过 |
| composition `node --test` | 78/78 通过 |
| 覆盖率 | `lease.ts`、`stores.ts` line/func 100%；stores branch 99.44%（未覆盖的唯一分支是可选 `close` 的防御分支） |
| 默认路径测试 | `profiles/<id>/memory/...`、`deployment/knowledge.sqlite`、`deployment/worlds/*.sqlite`、`sessions/` 均存在 |

**评审**

- `code-review`（Standards + Spec）3 轮。
- 已修复：session storage 双重 `sessions` 路径；reopen 失败未清理；
  注入 Memory 的 worldKey 大小写冲突；默认路径无测试；跨 Session
  journal 分页丢记录；重启后大小写冲突绕过；close 首个失败即中止；
  测试未标注、`any` 推断、wakeup 可选方法裸断言、扫描逻辑重复。
- 结论：PASS。

### 批次 4 记录

实施时间：2026-11-20。

**修改**

- `grants.ts`：每 Session 可信 grant；构造时绑定组合层创建的 Session id
  （调用方无需预知 `ses_*`）；撤销、namespace、单次调用预算与 effect
  limits；不读取模型参数。
- `access-policy.ts`：显式工具 allowlist，未知工具有副作用默认拒绝。
- `prompts.ts`：稳定系统段（身份/证据/输出/工具规则）＋ operator persona；
  `runtimeInstructions` 只含 fast/deliberate 的小段说明；系统段不依赖
  focus 或 mode。
- `events.ts`：冻结公式
  `envbind:sha256:` + sha256(canonicalJson({format,schemaVersion,
  packageId,adapterId,gameId,worldKey,worldId,generation}))；normalizer
  写入可信 binding；外部 binding 被上报并丢弃。
- `observations.ts`：观察批次先核对可信 adapterId/world，再交给 World
  ingest；不触发 Run；无观察流时不创建 feed。
- `skills.ts`：Discovery/Validator/Resolver/CapabilityProvider/
  `skill__manage` 接线；显式 namespace scope（空 scope 拒绝）；技能
  工具包用于渐进披露。
- `cognition.ts`：Memory/Knowledge 走 context port（Knowledge 按允许
  domain 过滤 search/discover）；World（仅当 host 有观察流）、Spatial
  （仅当 host 有 spatial facts）、Cognitive 走 resource provider；
  cognitive 资产 JSON 存储、learning 服务与 evidence bridge、
  `cognitive__analyze` 与 learning 工具。
- `session-runtime.ts`：唯一 `createMindRuntimeInst`；`assertEnvironment`
  核对自报事实与可信配置；从可信值派生并校验 `environmentBindingId`；
  `adapter.generalProviders` 注入 capability/world/spatial/cognitive；
  默认渐进式工具包与常驻工具；observer（hooks/wakeup/execution/
  observation）与关闭顺序；构造失败释放 lease。
- gridworld 观察 provenance 的 `sourceId` 改为 adapterId，与
  `trustedSourceIds` 对齐。

**验证**

| 检查 | 结果 |
|---|---|
| 根 `npm run typecheck` | 通过（6 个 workspace） |
| composition `node --test` | 108/108 通过 |
| gridworld `node --test` | 23/23 通过 |
| 覆盖率（composition src） | line 97.03% / branch 94.66% / funcs 88.76%；未覆盖行对应批次 5 的执行/唤醒/管理路径与认知 evidence 成功分支 |

**评审**

- `code-review`（Standards + Spec）3 轮。
- 已修复：generalProviders 缺失；grant 会话 id 不可满足；构造失败泄漏
  lease；World 在无观察流时仍注册；环境 binding 未按冻结公式派生；
  外部 binding 未上报；knowledge discover 未过滤；observation 信任源；
  公共 index 导入；prompt 编码；路径校验重复；registry context 重复。
- 已知限制见 §7。
- 结论：PASS。

### 批次 5 记录

实施时间：2026-11-20。

**修改**

- 新增 `test/e2e-gridworld.test.ts`：脚本化 ModelProvider 驱动完整链路
  `capability__list` → base `skill__execute` → 完成通知唤醒 →
  `resource__query`（worldState / spatial）→ `skill__manage`
  record_trial/derive/validate → 可信 derived trial →
  `skill__manage` publish → 执行 derived skill → shutdown → restore。
  `skill__manage` 由模型工具调用驱动，经过组合层工具注册、access
  policy 与可信 contexts；derived trial 在 derived 执行前由测试组合以
  可信 Registry 证据写入（批次 5 决策）。
- 断言分开的证据：
  - discovery：`capability__list` 结果包含 `grid.move_step`；
  - world/spatial：两个 `resource__query` 均为 completed；随后用同一
    World 存储 `getEntity("agent")` 断言 position 为 `{x:2,y:1}`，
    证明 base 移动已写入世界模型；
  - skill 返回：base/derived `skill__execute` 工具结果为 running
    （acknowledged），其 L4 状态分别断言 completed；
  - derived release：发布后 `getExact` 有且仅有一条 release，状态为
    `active`；
  - 等待 derived 完成时按执行 id 匹配 `execution:completed`，不会被
    base 执行事件误满足；base 完成 id 与唤醒事件绑定；
  - 两个 `resource__query` 分别以 `"source":"world"` /
    `"source":"spatial"`、非零 `entryCount` 与各自内容断言；
  - 恢复后断言 `restore.ready === true`、`issues` 为空且 Session 仍为
    active；另有一个无工具调用的 Run，断言不产生新的 `execution:*`
    事件。
- Knowledge：F1-T5 将 Knowledge 定义为 L5 context port（ADR 0020 不允许
  同一来源同时注册 context port 与 resource provider），因此 §1 第 4 条
  的「`resource__query` 读到知识」在 F1 由 context retrieval 实现。
  e2e 以可信测试步骤模拟 F2 安装摄入（读取包内
  `knowledge/items/token.md` 写入 KnowledgeStore），再用注入的
  KnowledgeStore 包装器断言 Session 以 `query: "token"` 调用了
  knowledge.search 且返回结果非空。该偏差在此记录，F2/F3 不得把它
  当成 resource provider 已存在。
- 新增 `examples/composition/run-gridworld.ts`：真实 OpenAI-compatible
  provider；读取 `LUDENS_MODEL_BASE_URL` / `LUDENS_MODEL_API_KEY` /
  `LUDENS_MODEL_FAST` 等环境变量；无副作用导入，仅在直接运行时执行。
- `resource__query` 描述补 `spatial`（F0-T3 第 5 项）。
- gridworld 参考适配器增加测试用 `operationDelayMs`（默认 0）：
  仅模拟操作时延，不改变玩法结果。同步执行时 base 执行可能在首个
  Run 内完成，工具结果已包含 terminal fact，按 P6 设计不再需要唤醒；
  延迟使执行在工具结果返回时仍为 running，「完成通知唤醒」因此可确定
  复现。该字段只用于参考测试适配器，不进入玩法策略。
- `stores.ts` 增加可信 `lockedClosureValidator` 注入接缝；发布 derived
  Skill 需要包合同，F1 测试组合注入真实 validator，F2 安装 saga 拥有
  生产构造（ADR 0029 已记录）。
- `cognition` 测试增加 spatial provider 实际查询（覆盖 provider 接线）。
- 共享原子 rename：新增 `packages/core/src/fs/atomic-rename.ts` 与
  `@ludens/core/fs` 子路径；`session-io` 与 Execution Journal 复用同一
  有界重试，覆盖 100%。

**验证**

| 检查 | 结果 |
|---|---|
| 根 `npm run typecheck` | 通过（6 个 workspace）；`examples/composition` 内 `npm run typecheck` 通过 |
| 全 workspace `npm test` | 通过（composition 110、gridworld 25、其余不变） |
| core execution/session/fs | 420/420 通过（含 4 个 atomic-rename 用例） |
| e2e 稳定性 | 重构前连续 12 次通过；重构后连续 10 次通过；第二轮评审修复后连续 10 次通过 |
| wakeup 稳定性 | 连续 12 次通过 |
| 覆盖率（composition src） | `adapter-module` / `grants` / `lease` / `prompts` / `stores` / `access-policy` / `skills` 100% line；`events` 100/94.74；`observations` 100/93.75；`cognition` 94.83/79.25/84.62；`session-runtime` 96.68/90.54/84 |
| 覆盖率偏差（验收 §6 未完全达到） | 当前未覆盖：`session-runtime` 183-184（observer 512 条历史上限）、338-343（runtime 就绪前 grant 防御分支）、421-424（World ingest 失败回调）、488-491（外部 binding 拒绝）、508-511（event diagnostic）；`cognition` 223-232、390-408（learning evidence cognitiveReader 成功路径）；`skills` 一个输出合同回调；`events` 分支 94.74、`observations` 分支 93.75。其中 observation rejected 已由 e2e 覆盖；onError / binding violation / diagnostic / history cap 需要额外的故障注入或宿主事件 seam，F1 未加入。`cognition` 与 `skills` 未覆盖路径可达但不在本批公开 seam 内。**因此本批不声称满足 §6 的 100%/95%，列为 F1 遗留验收项** |
| 自主性负向测试 | e2e 增加「无工具调用的 Run 不产生 `execution:*` 事件」用例；`policy.test.ts` 覆盖观察摄入不启动工作；README §5.2 第 5 条在 F1 不适用（无安装/启用 API，由 F2 实现并测试） |

**评审**

- `code-review`（Standards + Spec 双轴）共 3 轮；`diagnosing-bugs` 用于
  定位 session rename 与 P6 version conflict 两个阻塞；`codebase-design`
  未单独运行（本批未新增子系统或模块边界，`@ludens/core/fs` 为 38 行
  内部工具，validator 接缝已在 ADR 0029 记录）。
- 已修复：首轮 UTF-8 损坏与重复注释；重试预算改用
  `EXECUTION_LIMITS.maxCasRetries`；`restored` 失败清理；示例
  `package.json`/`tsconfig` 与可复现 typecheck；`validatorSlot` 命名与
  说明；release 状态、per-source 查询、knowledge provenance、
  `restore.ready`、执行 id 绑定的唤醒、stop-only Run 负向用例；
  derived trial 改由 composition evidence actor 记录；覆盖数字与
  §6 例外文档。
- 剩余非阻塞：§6 覆盖率例外（§7.9）；stale 重试无退避（有界且不超过
  CAS 预算）；e2e 为单个长场景，失败定位较粗。
- 结论：**PASS**（Standards 无阻塞；Spec 无行为缺陷，仅保留已记录的
  §6 验收缺口）。

## 7. 遗留问题与后续跟进

（随批次记录；不擅自扩大范围。）

1. **Knowledge 精确读取的 domain 过滤**：`discover`/`search` 已在组合层按
   允许 domain 过滤；`read` 只接受带 revision/contentHash 的锚定引用，
   Provider 合同没有 domain 字段可复核。完整的读取过滤留给 F2 §3.3 的
   包装层；F1 在代码注释中记录该限制。
2. **`skill__manage` 的 operation 级限制**：access policy 只能看到工具名，
   看不到参数。operation 级权限由 `SkillManagementContexts` 的 Registry
   权限控制（D5 决策），模型参数不能扩大权限。
3. **认知分析的状态来源**：F1 的 `resolveInputs` 使用调用方传入的可信
   `cognitiveStates`（按 moduleId），不自行把 World/Memory 记录推断成
   模块状态；F3 负责从事实生成这些状态。`retrievedRefs` 如实为空。
4. **覆盖率**：批次 4 的纯模块（grants/access/events/prompts/observations）
   达到 100%；cognition / session-runtime / skills 的执行、唤醒与
   `skill__manage` 路径由批次 5 的 gridworld e2e 覆盖，最终 F1 覆盖率在
   批次 5 汇总。
5. **批次 5 第一阻塞（已解决）**：`session_not_loaded` 的根因是 Windows
   下临时文件 rename 的瞬时 `EPERM` 被 `SessionManager` 视为存储损坏并
   卸载 Session。修复为有界重试（EPERM/EBUSY/EACCES），新增
   `session-io.test.ts` 与 `session-execution-wakeup.test.ts` 回归；
   本批把该重试抽到 `@ludens/core/fs/atomic-rename.ts`，Journal 的原子
   写也复用同一实现，`atomic-rename` 测试覆盖 100%。

6. **批次 5 第二阻塞（已解决）**：derived 执行返回
   `journal_write_failed` 的根因是 P6 `start()` 在 `port.start` 返回后
   调用 `applySnapshot`；普通 progress 写入按设计不持有 control lock，
   可能在 `journal.get` 与 `compareAndSet` 之间提交，导致 start 路径的
   `stale_snapshot` 被当成 journal 失败并 `admissionPaused = true`。
   修复：把 `applySnapshot` 的有界 stale 重试抽为
   `applySnapshotWithRetry`，start、reconciliation 与控制通道共用；
   在 core `runtime.test.ts` 新增确定性的「并发 progress 先提交」回归
   （修复前 `journal_write_failed`，修复后通过）。composition 的
   wakeup 回归增加「唤醒后第二次 `skill__execute` 不得返回
   `journal_write_failed`」断言。

7. **覆盖率例外**：`session-io.ts` 总体覆盖率仍包含既有防御分支（本批
   未扩大范围补齐）；本批新增的 `atomic-rename.ts` 为 100%。组合层
   例外见批次 5 记录。

8. **F2 依赖（F1 不擅自实现）**：知识资产的安装摄入与 locked-closure
   validator 的构造属于 F2 安装 saga；F1 e2e 用可信测试步骤模拟这两点，
   避免在组合层写死包合同或 ingest 流程。F2 必须用真实安装路径替换
   测试模拟，并保留本批的证据断言。

9. **F1 验收 §6 未完全达到**：组合层 `session-runtime` / `cognition` /
   `skills` 仍有上表所列可达但未覆盖路径，分支覆盖率低于 95%。本批
   不通过新增测试专用故障注入 seam 来凑覆盖率；后续应在 F2/F3 增加
   可注入的 World Provider 失败、外部 binding 事件与 learning evidence
   reader 接缝后补齐。批次 5 的其余验收项（链路、证据、恢复、示例）
   已通过。

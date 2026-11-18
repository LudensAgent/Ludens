# ADR 0028 --- L5.6 学习控制记录、审阅写入与认知接线

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（L5.6 实现与受控验收完成；真实场景 Live Acceptance Blocked，API 未 Frozen） |
| 日期 | 2026-11-19 |
| 批次 | L5.6 A |
| 基线 | `dev/cognitive-resources` @ `21002d3`（其中吸收 L4 `d433b7a` 恢复语义） |
| 唯一台账 | `docs/tasks/l5-cognitive-resources.md` |
| 任务文档 | `docs/tasks/l5-6-cognitive-integration-and-learning.md` |
| 相关 ADR | 0018 Context 生命周期；0021 Memory SQLite；0026 通用认知核心；0027 认知资产持久化 |

## Context

L5.6 需要把“真实证据形成候选 → L7 显式审阅 → 只有获准写入进入长期记忆或既有
认知资产 → 下一次分析使用 → 反证修订”做成可恢复、可审计的生命周期。
现有 L5.5 已冻结 Project/Plan/Design/Blueprint/Construction/Assessment/
StockPolicy/BehavioralTrait 合同，`CognitiveAssetStore` 支持 append-only revision
与精确引用，`CognitiveAssetStorage` 提供单进程 JSON 文件 CAS 后端。L7 已有 P7
resource 工具、Context Engine、`CognitiveRegistry` 与
`createCognitiveInvocationPort`。

约束来自 `AGENTS.md` 与实施指南：

- L5 不选择目标、不启动采集/建造/交易，也不把项目变成执行队列。
- 候选保存、Agent 接受、Memory 写入、世界效果发生、目标完成是不同事实。
- 不新建 Learning DB、第二个 Memory Provider、第二个 AgentLoop 或 Skill Registry。
- 游戏专属类型只存在于 Adapter / 消费层。

## Decision

### 1. 新增 `learning-record` 认知资产类型

`learning-record` 是候选与学习写入控制记录，不是第二个长期记忆库。它包含：

- 稳定 `id`、不可变 `ownerScope`、append-only revision chain；
- 不可变 proposal：摘要、claim（kind + statement）、confidence、applicability、
  hypothesis、未解决项、支持/反例证据描述符、单一目标与 proposal digest；
- review 状态：`pending | accepted | rejected | deferred`；
- application 状态：`not_applied | applying | applied | unknown | failed`；
- 冻结的写入意图：目标 provider/scope、规范化 payload、payload digest、
  确定性 idempotency key；
- applied 回执的目标 `ResourceRef`。

普通观察、完整执行日志、地图和材料不复制进 learning-record。

### 2. ownerScope 精确隔离

`learning-record` 增加独立、优先的可见性分支：

- 读取/query/写入的 scope 只来自可信 context；
- 首期按 `ownerScope` **精确匹配**，不推断 scope 层级；
- `undefined`（原 trusted global view）与 `global` 不自动通配其他 owner 的
  learning-record；
- 同一 provider/type/recordId 不得跨 scope 复用；
- `put`、`projectIdOfStored`、snapshot restore 都检查跨 revision ownerScope 不变；
- summary/cursor/error 不泄露其他 scope 记录的存在性。

每个 evidence source 仍按其原 Provider 的授权读取；learning ownerScope 不替代
Memory/Knowledge/World 各自的 access policy。

### 3. 单目标、封闭目标分支

一次批准只有一个目标：

1. `memory-write`：新 experience/semantic/procedural Memory，或带
   `supersedes`/`derivedFrom` 的修订；
2. `stock-policy-revision`：对现有可写 StockPolicy 精确版本的显式修订；
3. `behavioral-trait-revision`：对现有可写 BehavioralTrait 精确版本的显式修订。

不接受任意函数、SQL、shell、执行动作或自动 Skill 发布目标。首期
StockPolicy/BehavioralTrait 仍为 global-only；不为其挂虚构 Project。

### 4. 审阅与写入顺序

`learning__propose` 只保存候选，不写 Memory、不修订目标、不生成执行授权。
`learning__review` 由 Agent 对 exact candidate ref + proposal hash 作
accept/reject/defer：

- reject 终态；defer 不产生目标写，保留同一份不可变 proposal，可在当前
  deferred revision 上后续 accept/reject。新证据不修改旧 proposal，而是
  形成新 candidate，并通过 `associations.derivedFromCandidate` 指向旧
  candidate 的 exact ref；
- reject/defer 仅适用于尚未持久化应用意图的候选，不产生目标写；
- accept 的顺序固定为：
  1. 授权读取并校验 exact candidate、proposal hash、证据锚点、目标 provider、
     ownerScope 与写权限；
  2. 冻结完整 payload、目标 scope、批准候选 exact ref、payload digest、
     确定性 idempotency key；
  3. 持久保存 accepted/applying 新 revision；
  4. 以冻结 payload/key 调用 `MemoryProvider.store`（或同一 CAS 内的领域修订）；
  5. 取得目标 ref 后持久保存 applied revision；
  6. 只有第 5 步保存成功才报告 `applied`。
- `store.put()` 只是内存追加；持久保存失败时不得继续 Memory 写，live store
  不得暴露未持久化的 approved 状态。
- accepted/applying 一旦持久化，批准身份冻结，不能改回 rejected/deferred。
- 重试状态机区分上次 `failed/noEffectProven` 与 `unknown`：同一 provider
  再次确定性拒绝保持 failed；failed 后的不确定重试先持久 applying 再转
  unknown；unknown 重试保持 unknown。
- 恢复使用原 key、原载荷与原有时间戳，不重新生成 now、不重新查 latest、
  不提高 confidence。Memory 没有按 key 查询 API，因此恢复方式是以完全相同
  载荷和 key 再次 `store`，由支持持久幂等的 Provider 返回原 exact ref。
- 首次尝试的 `invalid_input`/`permission_denied`/`stale_reference` 可证明
  无写入时记为 failed/noEffectProven；resumed 尝试（先前可能已写入）即使
  再次返回权限/scope 错误也保持 unknown，并记录 blocked 诊断，不能改写成
  failed-no-effect。
- Memory 写入 provenance 由候选来源映射：hypothesis/inferred →
  `model_inference`；observed → `direct_observation`；execution-report →
  `execution_result`；knowledge → `external_source`；其余 →
  `agent_experience`。claim kind 原样保留。

### 5. 领域资产修订的单一 CAS

当 StockPolicy/BehavioralTrait 与 learning-record 同属一个
`CognitiveAssetStore` 时，目标修订与 applied 回执放入同一个候选 snapshot，
经一次 CAS 保存后发布，不另造跨库事务；旧精确 revision 仍可读。
expected revision 不匹配时明确失败，不静默套用 latest。

### 6. Core 接线

- 新增 `cognitive__analyze`：只接受封闭 `context | evaluate`、明确 module IDs
  与 exact input refs；`maxAnalysisMs` 从 input resolution 之前开始计时，
  resolver 与模块/调用共享同一剩余预算；composition 注入 `resolveInputs`
  与每分析 module factory。
  每次分析创建独立 registry/module 实例，register → initialize → activate →
  invoke，结束后 release/dispose；未选模块不调用。结果区分 selected
  module/refs 与实际 retrieved refs；Injected 仍由 Context Engine 拥有。
- 新增 `learning__propose` / `learning__review`：写入声明
  `sideEffect: "external"`，经过现有工具 access policy；模型参数不能提供
  ownerScope、actor、写入 provider 或有效权限。session-scoped service/port
  在创建工具时必须显式绑定同一 Session，未绑定或错配直接拒绝。
- 新增只读受信 evidence bridge：按 `sourceKind` 选择 composition 提供的 reader；
  无 reader 时返回 `unavailable`，不伪造 `resolved`；anchor 不一致返回
  `stale`；reader 不能把 observation 标成 inferred。
- 新增 progressive `cognitive-learning` tool package 只描述已经注册的工具；
  Runtime 通过 `tools.initial` 注册工具、通过包加载改变可见性，不授予权限。
- 最终工具响应在序列化出口施加 32 KiB 默认字节上限（可配置至 128 KiB），
  保留既有逐 payload `maxResultBytes` 语义。

### 7. Snapshot v1/v2

- 新 reader 接受 v1（旧资产）与 v2（可含 learning-record）；
- 新保存写 v2；
- v1 中出现 learning-record 明确拒绝；
- 旧精确 refs 的 revision/contentHash 不重算、不改向 latest；
- 提供一次可重复的 v1→v2 读取/保存路径；
- JSON 文件后端仍是单进程 CAS/原子替换候选，不宣称多进程锁或生产备份。

### 8. 完成门槛

I-01–I-08、I-10–I-12、I-14 由代码与受控测试证明。I-09（下一 Run 使用）由持久
Memory + 后续分析测试证明机制；I-13（真实跨 Memory/Knowledge/World/Cognitive）
需要真实服务器、授权、真实 Knowledge 来源与可用模型，缺少时任一时最终状态为
**Implementation Complete / Live Acceptance Blocked**。不得用 fake transport /
scripted model / mock Knowledge 冒充真实验收。

## Alternatives

1. **新建 Learning DB / LearningManager。** 拒绝：违反“不新建第二个长期记忆库”，
   且会复制 revision/scope/持久化语义。
2. **Learning 直接持有 L4 执行端口并自动写入。** 拒绝：绕过审阅与 Core 写权限，
   把候选保存混同执行授权。
3. **以“最近一次”Memory 对账代替幂等键。** 拒绝：旧 ref 可能变化，无法证明
   载荷一致；Memory 合同要求 canonical payload + key 幂等。
4. **为每个执行结果自动生成 learning-record。** 拒绝：制造自动反思/自动行为，
   且把每个 tick 变成长期记录。
5. **把 StockPolicy/BehavioralTrait 扩展为任意 scope。** 拒绝：当前合同 global-only，
   scope 扩展需要单独合同与迁移，不藏在 L5.6 bridge 内。

## Consequences

- 新增一个资产类型与一套生命周期，但复用现有 store/storage/provider/
  registry/invocation 接缝，不新增服务进程。
- 学习写入的可恢复性依赖 Memory Provider 的持久幂等实现；不支持幂等的 Provider
  必须拒绝 `idempotencyKey`，不能假装恢复安全。
- 旧版报告正文不可读时只能记录 stale/unavailable；hash 只能检测变化，不能恢复历史。
- 分析工具的状态解析由 composition 提供；缺少真实 resolver 时返回
  diagnostics/partial，而不是假装已读取。
- 生产多进程锁、备份与真实游戏验收仍为 Deferred/Blocked，不由本 ADR 消除。

## Validation

- 定向测试覆盖 T1–T4（`cognitive__analyze`、证据桥、propose/review、
  Memory 幂等恢复、下一 Run 使用、反证修订、领域修订）。
- 覆盖率报告与例外（line/branch/function）：canonical 94.52/84.62/100、
  service 91.69/80.26/92.73、validation 90.58/83.82/97.22、
  cognitive-analysis 94.38/81.93/100、cognitive-tools 95.64/87.23/100、
  l5-tool-support 91.62/76.09/100、learning-evidence 87.20/76.92/100、
  learning-tools 95.40/81.40/100。未完全达到 §7.1 的 100/95 目标；
  剩余分支包括冲突/重试耗尽、防御性记录消失、部分可选字段组合与
  tool schema 先行拒绝的异常分类。任务文档 §4.G 如实列出可达但未穷举
  的输入组合与防御分支；不通过删除测试或降低断言提升数字。
- 持久化使用现有 SQLite Memory 与 JSON 文件 CognitiveAssetStorage；
  覆盖“意图保存前 / Memory 写后回执保存前 / 回执保存后”三个边界。
- Review 按 `AGENTS.md` 使用 mandatory `code-review`，公开合同与持久化变化
  使用 `codebase-design`；最终 PASS 必须对应最终 diff。
- 真实场景材料与 Blocked 项记录在任务文档与唯一台账，不用历史测试数替代。

# L5.6 认知集成与长期学习 — 实施任务文档

**实施依据：** `ops/cognitive-resources/ludens-l5-6-cognitive-integration-and-learning-complete-implementation-guide-zh.md`
（下称“实施指南”）。本文件只记录批次划分、实际决策、进度、验证与阻塞；
不重复实施指南中的完整问题分析与合同说明，也不建立第二份 L5 进度台账。
L5 唯一历史台账仍为 `docs/tasks/l5-cognitive-resources.md`。

**分支：** `dev/cognitive-resources`
**业务起点：** `e7d80fb`（L5.5 Final / API Freeze）
**工作区：** 独立 worktree `E:/LudensAgent/Ludens-cognitive-resources`

---

## 1. 目标与完成定义

目标链路：

1. L7 按需选择资源与认知模块；
2. Core 传递精确引用、可信身份、预算与取消；
3. 真实观察 / 执行报告 / 解释保持来源区分；
4. L5 形成有界学习候选；
5. L7 显式审阅，只有获准写入进入 Memory 或现有认知资产修订；
6. 下一次分析实际读取并使用新知识；
7. 反证通过新修订保留历史，不覆写旧精确引用。

完成状态只能使用实施指南第 15.2 节的定义。没有真实服务器 / 授权 / 凭据时，
最终状态写为 **Implementation Complete / Live Acceptance Blocked**，不得用
fake/scripted 场景冒充 L5.6 Complete。

---

## 2. 批次划分

| 批次 | 范围 | 预期结果 | 状态 |
|---|---|---|---|
| A | 联合基线、L4 恢复语义吸收、ADR、最小合同 | 联合代码可编译；无 docs-only 冒充实现 | 完成（21002d3） |
| B | 按需资源与认知调用接线 | `cognitive__analyze` 经真实 Registry/Invocation 执行所选模块；未选模块不运行；总响应字节受限 | 完成 |
| C | 受信证据提取、learning-record 候选 | 证据桥、learning-record parser/ownerScope/snapshot v1-v2、`learning__propose` | 完成 |
| D | 审阅、持久写入与恢复 | accept/reject/defer；Memory 幂等写；应用回执；重启恢复 | 完成 |
| E | 后续使用、反证修订、领域反馈 | 下一 Run 读取新 Memory；supersedes；StockPolicy/Trait 显式修订 | 完成 |
| F | 独立 Adapter 与真实场景 | 真实主链 PASS 或 Live Acceptance Blocked 并记录阻塞 | Blocked（见 §4.F） |
| G | 最终验证、Review、文档、冻结 | 定向测试、typecheck、Review PASS、文档一致 | 进行中 |

每批次独立提交代码；文档统一在 G 之后提交（按用户约定）。review 未通过不提交。

---

## 3. 已确定的实施决策

1. **L4 恢复语义：** 采用 `git merge dev/execution` 吸收
   `cd76bc3`→`d433b7a` 四项，不在 L5 分支重复 cherry-pick 同一内容。
   若合并不干净，则停止并记录，不用整文件覆盖。
2. **不吸收 L6 `e1ef304` / Adapter progress：** L5.6 学习闭环以报告与观察为
   证据，不依赖 operation progress。L6 其余真实模型/长跑验收与 B09 导航不在
   本阶段范围；学习记录不把 progress 摘要当作完整经历。
3. **learning-record 归属：** 复用 `CognitiveAssetStore`，新增资产类型；
   `ownerScope` 首期精确匹配，`undefined`/`global` 不自动通配其他 scope。
4. **单一 writer：** composition 拥有的串行 writer，先持久保存
   accepted/applying，再以冻结 payload + 确定性幂等键调用 Memory，
   最后保存 applied/targetRef。首次尝试中只有明确无语义的
   `invalid_input`/`permission_denied`/`stale_reference` 记为 failed；
   resumed 尝试、`cancelled`、超时、不可用与丢失响应一律记为 unknown
   （权限/scope 变化附 blocked 诊断），并按原载荷对账。defer 不是
   reject：候选可在当前 deferred revision 上再次 accept。
5. **领域修订：** StockPolicy/BehavioralTrait 与 learning-record 同属
   CognitiveAssetStore 时，在同一候选 snapshot 上一次 CAS 保存目标修订与
   applied 回执；首期仅允许 global 写上下文。
6. **认知分析状态：** Core `cognitive__analyze` 只接受封闭的
   `context`/`evaluate`、明确 module IDs 与 exact input refs；由 composition
   注入 `resolveInputs` 与每分析 module factories，按实施指南 5.2 构建
   一次性 registry，分析结束 release/dispose。结果区分 selected 与
   retrieved；Injected 仍由 Context Engine 拥有。工具经 `tools.initial`
   与 progressive `cognitive-learning` 包在真实 Runtime 中注册。
7. **真实场景：** 本环境没有 Minecraft 服务器、角色授权与真实 Knowledge
   来源。F 批执行到可执行边界后标记 Live Acceptance Blocked，并记录恢复
   验收所需最小输入。

---

## 4. 进度记录

### 批次 A — 联合基线（完成）

- 业务起点：`e7d80fb`（L5.5 Final / API Freeze）。
- 以 `git merge --no-ff dev/execution` 吸收 L4 `cd76bc3`、`81d4d60`、
  `9d088c3`、`d433b7a` 四项恢复/效果边界修复，得到联合基线
  `21002d3`；无冲突，L4 execution 测试 141 项通过。
- 未吸收 L6 `e1ef304` / Adapter progress：L5.6 学习链以报告与观察为
  证据，不依赖 progress；L6.6 其余真实模型/长跑与 B09 导航不在本阶段。
- ADR 0028 记录学习控制记录、单目标、scope、写入顺序、snapshot v2 与
  完成门槛。
- 未知点：L4 恢复报告仍不能单独证明世界目标达成；学习桥只按来源标签
  使用，并保留 executed/accepted/applied 的区别。

### 批次 B — 按需认知调用（完成）

- 新增 `createCognitiveAnalysisPort`：封闭 `context | evaluate`、显式
  module IDs、exact input refs、被选模块最多 4、refs 最多 32；每次分析
  新建 registry 并 register → initialize → activate → invoke → dispose。
- `resolveInputs` 由 composition 提供；返回逐模块 typed state 与实际
  `retrievedRefs`。结果区分 `selectedModuleIds`/`selectedRefs` 与
  `retrievedRefs`；Injected 仍由 Context Engine 单独拥有，不复制权威。
- 新增 `cognitive__analyze` 工具：请求预算只能收窄可信上限；最终序列化
  响应默认 32 KiB、硬上限 128 KiB；超限明确失败，不截断 JSON。
- 新增 progressive tool package `cognitive-learning`，只描述已注册工具，
  不授予权限；Runtime 测试通过 `tools.initial` + progressive 包完成真实
  load → propose → review 调用链。
- 未选模块/资源不会被读取或调用（测试断言未选 factory 不实例化）。

### 批次 C — 证据与候选（完成）

- 新增受信 `LearningEvidenceBridge`：按 sourceKind 选择 composition
  reader；无 reader 返回 `unavailable`，不伪造 `resolved`；请求 anchor
  与 reader 返回 anchor 不一致返回 `stale`；observation 只能标记 observed
  （不可解析的 observation 为 unknown/unavailable）。
- 新增 Memory 与 cognitive-asset reader：Memory 依据 claim/provenance
  区分 `reported`/`inferred`；cognitive assessment/learning-record 标记
  `inferred`，其他声明型资产标记 `reported`。无源时间戳时 `recordedAt`
  表示 descriptor 形成时间，不冒充观察时间。
- `learning-record` 资产：不可变 proposal（summary/claim/applicability/
  hypothesis/unresolved/associations/单一 target）、支持与反例证据、
  proposal digest、review/application 两轴。
- ownerScope 精确隔离：`undefined`/`global` 不通配其他 owner；put、
  restore、query/get 均校验；同 id 跨 scope 拒绝。
- snapshot v1/v2：新 reader 接受 v1/v2；v1 中出现 learning-record 明确
  拒绝；新保存写 v2；v1→v2 路径由 reopen + save 测试覆盖。
- `learning__propose` 只保存候选，不写 Memory；缺少可信锚点或不可解析
  证据时候选可保存但 `approvable=false`，accept 会拒绝。

### 批次 D — 审阅与持久写入（完成）

- `learning__review` 对 exact candidate ref + proposal hash 执行
  accept/reject/defer；reject/defer 不写目标。defer 保留同一份不可变
  proposal，之后可在当前 deferred revision 上 accept/reject；新材料不会
  修改旧 proposal，而是形成新 candidate 并通过
  `associations.derivedFromCandidate` 指向旧 candidate 的 exact ref。
- accept 顺序：校验批准身份/证据/scope/目标 → 冻结 payload + 确定性
  idempotency key → 持久保存 accepted/applying → Memory.store →
  持久保存 applied + targetRef。只有最后一步成功才报告 applied。
- Memory 结果分类：首次尝试的 `invalid_input`/`permission_denied`/
  `stale_reference` 记为 failed + noEffectProven；取消/超时/不可用/丢失
  响应以及任何 resumed 尝试记为 unknown，权限/scope 变化附 blocked
  诊断，不把可能已写入的尝试改写成 failed-no-effect。
- 恢复使用原 payload/key/时间戳；Memory 幂等回放返回原 exact ref。
  回执保存失败时报告 storage_error + applicationStatus unknown，重试
  只补回执，不生成第二条记录。
- Memory 写入 provenance 由 proposal 来源映射：hypothesis 或 inferred →
  `model_inference`；observed → `direct_observation`；execution-report →
  `execution_result`；knowledge → `external_source`；其余 →
  `agent_experience`。claim kind 原样保留。
- 单 writer 串行化同一 service 的 propose/review；storage generation
  冲突有限重试并在成功 CAS 后才发布到 live store。
- F01 修正：已证明无效果的 failed 在同一 provider 再次确定性拒绝时保持
  failed；若重试结果不确定，先持久 applying 再转 unknown，不再触发非法
  failed→unknown。
- 领域修订：StockPolicy/BehavioralTrait 与 learning-record 在同一
  snapshot 中一次 CAS 保存目标修订与 applied 回执；首期仅 global；
  expected revision 不匹配时返回 failed，旧 exact revision 保留。
- 已持久化的 accept/applying 不能改回 rejected/deferred。已证明无效果的
  failed 在 provider/权限变化后的重试中保持 failed，并附 blocked 诊断，
  不改成 unknown。

### 批次 E — 后续使用、反证与领域反馈（完成）

- Core 集成测试：accept 后通过 `Memory.retrieve` + `Memory.read` 读取
  exact record，映射为 EconomicExperience，经 `cognitive__analyze` 的
  economics module 实际输出引用该 Memory 内容与原始证据的 finding。
- Memory 目标支持 `supersedes`/`derivedFrom`；反证候选写入新 Memory，
  旧 exact ref 仍可读取，不覆写旧记录。
- StockPolicy 与 BehavioralTrait 显式修订通过 expected revision 校验；
  测试断言修订后没有创建 Project/Plan/Skill、没有执行或发布动作。
- L6 `skill__manage` 的 derive/revise 未自动调用；L5 只保存候选与关联，
  不把 Memory 文本转换成可执行 Skill，也不自动 publish/execute。

### 批次 F — 真实场景（Blocked）

- 本环境没有可访问的 Minecraft 测试服务器、角色授权、真实 Knowledge
  来源与可用模型凭据；没有执行第 11 节真实主链。
- 已具备的可执行入口：受信 composition 装配 Memory/Knowledge/World/
  Cognitive providers、evidence readers、learning service 与三个工具，
  通过 `tools.initial` 和 progressive `cognitive-learning` 包注册。
- 恢复验收所需最小输入：服务器地址/版本、授权角色与动作预算、真实
  操作说明/规则来源、实际安装包 SHA、Memory/Cognitive 存储路径、
  模型配置与凭据。
- 状态：**Implementation Complete / Live Acceptance Blocked**。I-13 未
  通过；不得用 fake transport、scripted model 或 mock Knowledge 替代。

### 批次 G — 验证、Review 与文档

- 验证：workspace typecheck 通过；capabilities 251、cognitive-resources
  729、core 1889、execution 141 全部通过（见最终提交前记录）。
- Review R1：Standards CHANGES（覆盖率、取消测试、文档状态、重复、
  evidence 标签、临时路径）；Spec CHANGES（Runtime/工具包注册、
  Retrieved/Selected/Injected、associations、resume 失败语义、defer
  终态、reader 标签）。有效问题全部修复。
- Review R2：Standards CHANGES（覆盖率文档不准确、重复 source-kind 常量、
  ref 解析重复、scopeKey 重复、working-store 查询重复、provenance 可能
  提升 interpretation）；Spec CHANGES（恢复时未校验 Memory provider 身份、
  interpretation 被标为 direct_observation、工具接受非 exact ref、
  Runtime 未实际调用 cognitive__analyze、assessment completeness/时间）。
  全部修复并补充测试。
- Review R3：Standards PASS（剩余覆盖率为已披露例外，非阻塞）；Spec PASS
  （仅剩一条非阻塞 residual：已证明无效果的 failed 在 provider 变更重试
  时可能触发非法 failed→unknown）。
- R3 后修复：persistBlockedOutcome 保留 failed + blocked 诊断，并新增
  回归测试。R4 Standards PASS、Spec PASS，确认符合 §9.4。
- Audit F01–F04 correction review：Standards 首轮 CHANGES（sessionId
  JSDoc 与实际绑定规则不一致）→ 修复后 PASS；Spec PASS。修正后的代码与
  测试（729/1889/251/141）为最终 diff。
- Codebase-design delta：F01–F04 仅收紧现有工厂不变量、调整内部计时/状态
  分支并新增一个可选 exact association；未新增模块、seam 或依赖方向，
  深层接口保持不变，PASS。
- 最终结论：mandatory code-review（Standards+Spec）最终 PASS，对应最终
  diff；覆盖缺口与 Blocked 项已如实记录。
- Conditional `codebase-design`（公开合同/持久化/跨层接线）：PASS。
  `createCognitiveLearningService`、`createCognitiveAnalysisPort` 与
  `LearningEvidenceBridge` 都是小接口隐藏 revision/scope/idempotency/CAS、
  每分析 module 生命周期、reader 选择与 anchor 校验的深模块；store/
  storage 接口未扩大，learning-record 细节留在资产类型内。依赖方向为
  L5 → contracts/memory，Core → L5 公共子路径，无游戏类型反向泄漏。
  两个以上真实 adapter（Memory SQLite/fake、JSON/in-memory storage、
  composition readers）支持这些 seam，不是预设抽象。删除测试：删除任一模
  块都会把对应复杂度扩散回工具/composition，故保留。无结构性变更。
- 覆盖率（定向，新模块，line/branch/function）：
  canonical 94.52/84.62/100；service 92.04/81.25/92.86；
  validation 90.82/85.66/97.22；cognitive-analysis 91.47/81.25/100；
  cognitive-tools 95.73/87.23/100；l5-tool-support 92.75/78.85/100；
  learning-evidence 87.20/76.92/100；learning-tools 95.47/81.40/100。
  这些数字与本次运行的定向 coverage 输出一致；AGENTS §7.1 的 100/95
  目标未完全达到，以下为明确的剩余分支类别，不用删除测试或弱断言换数字。
- 例外/剩余分支：
  - service：storage 重试耗尽与记录在 working store 中消失的冲突路径；
    currentRevision 链损坏；memoryIntent 非 memory 目标与 domainIntent
    未知目标（parser 先行拒绝）；非法 intent 的审批身份不匹配；accepted
    无 intent（parser 先行拒绝）；Memory 写后回执保存失败的非 Domain
    重抛；provider 变更 blocked 回执保存失败路径。
  - validation：可选字段组合（applicability/freshness/related ids 的
    互斥与缺省）和部分 duplicate-id/unknown-key 防御分支。
  - cognitive-analysis：剩余参数守卫组合、budget 超时后的 elapsed 检查、
    evaluate/context 结果映射的防御分支。
  - cognitive-tools / learning-tools / l5-tool-support：schema 已先行
    拒绝的非对象容器、tool dispatcher 不可达的异常分类分支。
  - learning-evidence：bridge 内部 catch 的 provider_unavailable/stale
    重映射与已覆盖 cancel 的重复防御。
  其中少数分支（如可选字段组合）是可达但未穷举的输入组合，已如实列为
  剩余覆盖缺口，不声称“全部防御/不可达”。
- 最终状态：**Implementation Complete / Live Acceptance Blocked**。
  I-01–I-12、I-14 有代码与受控测试证据；I-13 阻塞。API 不标记 Frozen，
  直到真实主链可用。

### Final Correction Batch — F01–F04（审计后）

- **F01（P1）失败重试状态机：** 区分“上次 failed/noEffectProven”与
  “上次 unknown”。同一 provider 再次确定性拒绝保持 failed；failed 后的
  不确定重试先持久 applying 再转 unknown；测试覆盖两次连续
  permission_denied 与 failed→unknown 的不确定路径。
- **F02（P1）Session scope 绑定：** session-scoped learning service /
  cognitive analysis port 创建工具时必须显式绑定同一 Session；
  未配置 sessionId 或与可信 scope 不一致直接拒绝创建，跨 Session 调用
  返回 access_denied。新增跨 Session 负向测试。
- **F03（P1）分析预算：** `maxAnalysisMs` 现在从 `resolveInputs` 之前开始
  计时；resolver 收到由调用者取消与内部 deadline 共同控制的 signal；
  模块/调用使用扣除 input resolution 后的剩余预算；resolver 超时后不再
  创建模块。新增慢 resolver 超时、剩余预算与零预算测试。
- **F04（P2）Deferred 证据语义：** proposal 继续保持不可变。defer 只表示
  暂缓决定，可在同一 revision 上后续审阅；新证据形成新的 candidate，
  通过 `associations.derivedFromCandidate`（exact learning-record ref）
  关联旧 candidate，旧记录的 deferred 状态与 exact ref 保留。新增链接
  candidate 测试与 parser 负向测试。
- 验证：见下方最终测试与 Review 记录。

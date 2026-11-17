# L4 Execution A--F --- 复核、缺口修复与验收记录

| 项目 | 内容 |
|---|---|
| 阶段范围 | L4-A 至 L4-F（不包含 L4-G/L4-H/L4-I 与 L6.6 真实 Adapter 集成） |
| 分支 | `dev/execution` |
| 起始 HEAD | `176fc81` |
| 日期 | 2026-11-17 |
| 依据 | `ops/execution/ludens-l4-execution-architecture-and-step-by-step-guide-zh.md` |
| 唯一进度台账 | `docs/tasks/l6-capability-system.md` |
| 本文件性质 | 本阶段的详细执行记录；不替代唯一台账中的正式状态 |
| 证据等级 | 静态/设计结论为 E0；单元与受控 Fake Adapter 回归为 E1/E2；不声称 E4 |

## 1. 任务目标与边界

L4-A 至 L4-F 已由 L6.4 实现并在唯一台账记录为 Complete。本阶段不是重写
L4，而是按阶段指引中的验收清单复核实际代码，只修复有证据证明的缺口，
并保持以下边界：

- 不重做 L4-G/H/I，不改变 P6 Journal/Notice、L4 material schema、IR
  schema 版本或公共工具名。
- 不把真实 Adapter、真实游戏 E4、跨进程长时间恢复纳入本阶段。
- 不引入游戏专用语义、第二套 Interpreter/Journal/Registry。
- 不把 Fake Adapter 证据称为 E4。

验收依据为阶段指引 §4.5（A）、§5.8（B）、§6.6（C）、§7.7（D）、
§8.7（E）、§9.6（F）。

## 2. 起始基线

| 检查 | 结果 |
|---|---|
| `git status --short` | 无输出 |
| `git branch --show-current` | `dev/execution` |
| `git rev-parse HEAD` | `176fc81` |
| `npm run typecheck --workspace @ludens/execution` | exit 0 |
| `npm test --workspace @ludens/execution` | 123 pass / 0 fail |
| L4 依赖方向 | `packages/execution` 只依赖 `@ludens/capabilities`，无 `@ludens/core` 导入 |
| L4 状态 | README 记录 L4-I；A--F 内核、桥与 feedback seam 已存在 |

## 3. 复核发现与根因

以下问题均通过阅读实际代码并结合阶段指引验收项确认；每条在修复批次中
补充定向回归测试。

### AF-01（L4-B）同一 executionId 可绑定两份 material

- 现象：`ExecutionMaterialStore.create` 只按 `materialRef` 去重；
  `update` 只阻止单个 material 的 `executionId` 被改写，不检查另一个
  material 是否已绑定同一 `executionId`。两份 material 可先后以同一
  `executionId` 链接成功，`findByExecutionId` 只能返回其中一份。
- 依据：阶段指引 §5.3 明确要求“同一 executionId 不允许绑定不同
  material”；否则 status/result 读取和恢复对账出现歧义。
- 根因：唯一性约束只落在运行时内存 `active` 表，没有落在 material store
  这一权威层。
- 修复方向：store 的 `create`/`update` 在绑定非空 `executionId` 时检查
  是否已有其他 material 使用该 id，冲突返回/抛出 `material_conflict`。

### AF-02（L4-A/B）固定描述预算边界缺少数值与闭包一致性校验

- 现象：`verifyFixedDescription` 只比较
  `request.* > granted.*`，未验证预算字段为非负安全整数，也未验证
  `request.closureNodes` 与实际节点数一致、`granted.maxClosureNodes`
  覆盖实际闭包。`NaN`/负数/非整数可通过比较。
- 依据：阶段指引 §5.4 第 5、12 项与 §4.5“公共输入……均有边界校验”。
- 根因：预算校验停留在“存在 + 比较”，把 L6 可信闭包当作不证自明。
- 修复方向：拒绝非法数值；要求 request 闭包数与节点数一致，且实际闭包
  不超过 granted 上限。

### AF-03（L4-B）start 在 reconcile 前未核对 Adapter binding

- 现象：`startInternal` 在读取 material 后直接调用 `reconcilePending`。
  若传入不同 binding 的 Adapter，且其 `getOperationStatus` 返回
  “known”，L4 会在 admission 之前用外来环境的结果改写 material。
- 依据：阶段指引 §4.5 的 binding 一致性、§10.3 的恢复前身份校验；同一
  规则也应适用于 B 阶段的 unknown 对账入口。
- 根因：binding 校验只在 `admitExecution` 中，而恢复对账发生在 admission
  之前。
- 修复方向：material 身份校验后、任何对账写入前拒绝 binding 不一致。

### AF-04（L4-B）dispatch 后 invoke 抛错未按要求先查询 Adapter

- 现象：`runBaseOperation` 在 `invoke` 抛错后直接记录 unknown，只有等到
  下一次 `start` 才通过 `reconcilePending` 查询；若 Adapter 已有确定结果，
  当前调用无法取得。
- 依据：阶段指引 §5.6“先按 operationId 查询 Adapter；查询有确定结果，
  按原结果结算；查询无结果或不可用，标记 unknown；不重新 invoke”。
- 根因：错误路径缺少同步对账，只有恢复路径有。
- 修复方向：invoke 抛错后立即调用 `getOperationStatus`；仅接受
  `operationId` 完全一致的 known 结果并走正常结算路径；否则保持 unknown。
  同时给 `reconcilePending` 增加同样的 operationId 身份校验。

### AF-05（L4-C/D）循环/子调用预算耗尽时 completeness 误标 unknown

- 现象：`accountLoopIteration` 和 derived `accountCall` 抛出
  `budget_exhausted` 后由 `runRecord` 通用 catch 收口，固定写入
  `completeness: "unknown"`；即使此前已有成功调用与已发生效果。
- 依据：阶段指引 §7.6“达到预算边界……保留已发生效果；标记部分成果和
  completeness”；§7.7“预算耗尽保留部分成果”。
- 根因：通用失败收口没有复用 derived 失败路径的 partial 判定。
- 修复方向：effect 边界已知且有已完成调用时标记 `partial`；边界未知或
  无任何成果时保持 `unknown`。

### AF-06（L4-C）repeat 失败/条件未知时未报告剩余未尝试迭代

- 现象：`foreach` 在失败时记录剩余 item 路径，`sequence` 记录剩余 step
  路径，但 `repeat` 在 body 失败或 `until` 为 unknown 时不记录剩余迭代
  路径。
- 依据：阶段指引 §6.6“未尝试路径可追踪”；同类节点应给出一致证据。
- 根因：repeat 分支遗漏 `untriedPaths` 合并。
- 修复方向：按 `body[i=N]` 稳定路径列出剩余迭代，并保留 body 内已有
  未尝试路径。

### L4-E / L4-F 复核结论（AF-B4 已验证）

- E：四个稳定工具名、material 先于 P6 start、Port 只做转换、结果按
  Session/binding 隔离；真实 MindRuntime composition 仍属 L6.6，不在本
  阶段验收。
- F：feedback consumer 只投递声明类型与匹配 binding，解绑仅影响自身，
  不拥有/关闭共享事件源，不创建 Run/Execution；Schema-1 无 event 节点。
- 当前未发现需要修改代码的 E/F 缺口；以现有 Core bridge/feedback 测试
  作为回归证据，若复核中出现反例则转为修复批次。

## 4. 批次计划

| 批次 | 范围 | 预期结果 | 状态 |
|---|---|---|---|
| AF-B1 | L4-A/B：AF-01、AF-02、AF-03 | store 唯一绑定；预算边界校验；start 先校验 binding | Complete（代码提交见 §6） |
| AF-B2 | L4-B：AF-04（含 prepared 恢复语义） | dispatch 后同步对账且不重放 | Complete（代码提交见 §6） |
| AF-B3 | L4-C/D：AF-05、AF-06 | 预算停止保留 partial；repeat 未尝试路径一致 | Complete（代码提交见 §6） |
| AF-B4 | L4-E/F 复核 | 用现有 bridge/feedback 测试逐项核对验收；只记录证据 | Complete（无代码变更，无独立提交） |
| AF-DOC | 文档与台账 | 更新本文件、唯一台账、必要 README 说明 | Complete（随最终文档提交） |

每批次执行：定向测试 → `code-review` skill 两轴审核 → 修复 → 复审直至
PASS → 仅暂存本批次代码/测试路径及对应包内 README 提交；任务文档与
唯一台账统一在最后提交。

## 5. 验收标准

- A：L4 仍不依赖 Core；固定描述、Port reply、存储边界有校验；
  binding/implementation/operationId 身份一致。
- B：Admission 先于副作用；material/execution 身份一对一；dispatch 后
  异常先查询原 operationId，查到确定结果则结算，查不到保持 unknown 且
  不重放。
- C：五类节点语义稳定；unknown 条件不当作 false；repeat/foreach/
  sequence 的未尝试路径可追踪；恢复不重复执行已完成调用。
- D：每个 base action 前检查 grant；effect 只收窄；reserve 先于副作用；
  unknown 不释放；预算耗尽保留 partial 成果。
- E/F：四工具稳定、P6 为顶层权威、Session/binding 隔离；feedback 只投递
  已授权类型/匹配 binding，不创建执行；真实 Adapter/E4 明确不在本阶段。
- 质量：定向测试与 typecheck 通过；code-review 最终 PASS；无遗留阻塞项；
  Fake Adapter 证据不得标为 E4。

## 6. 实施进度与证据

（每批次完成后追加：修改文件、命令与 exit code、测试结果、Review 轮次、
修复项、遗留问题。）

### AF-B1

- 状态：Complete；代码提交 `5527db6`（本文件在最终文档提交中）。
- 修改文件：
  - `packages/execution/src/adapter.ts`：新增 `isBindingRef` 与共享的
    `bindingFailure` 决策，统一 admission 与 start 的 binding 语义。
  - `packages/execution/src/admission.ts`：使用共享 binding 决策；malformed
    binding 返回 `invalid_input`，不匹配返回 `binding_mismatch`。
  - `packages/execution/src/description.ts`：预算字段非负安全整数校验；
    `request.closureNodes` 必须等于固定节点数；grant 覆盖请求/闭包。
  - `packages/execution/src/material-store.ts`：create/update 强制一个
    executionId 只绑定一份 material；durable load 对重复绑定 fail closed。
  - `packages/execution/src/runtime.ts`：在 reconcile 与任何写入前校验
    material 身份和 Adapter binding。
  - 测试：`admission-contracts.test.ts`、`admission-direct.test.ts`、
    `runtime-lifecycle.test.ts`、`file-store-edges.test.ts`。
  - `packages/execution/README.md`：记录 store 绑定/单 owner、预算规则、
    start 校验顺序，并同步实测覆盖率。
- 测试证据：
  - `npm run typecheck --workspace @ludens/execution` exit 0。
  - `npm test --workspace @ludens/execution`：127 pass / 0 fail。
  - coverage（`node --test --experimental-test-coverage "test/**/*.test.ts"`）：
    adapter.ts 100/100/100，admission.ts 100/100/100，
    description.ts 100/99.23/100，material-store.ts 100/100/100，
    runtime.ts 100/96.86/100。README 表与实测一致。
- Review：`code-review` 两轴共 6 轮，最终两轴 PASS。
  - 修复的 hard/实质性项：非判别性测试替换（closure size mismatch 直接
    判别旧实现；NaN 断言错误消息）；durable 重复 executionId 未检测；
    binding guard 被 runtime 前置检查变为不可达导致覆盖率声明失真；
    try/catch 混淆 malformed 与 mismatch；admission 直接调用 malformed
    binding 抛 TypeError；binding 判定/文案在两个层的重复漂移风险。
  - 修复的判断项：抽取重复 executionId 扫描；统一 invariant 文案；
    create seam 注释；表驱动 malformed binding 测试；测试变量命名。
  - 记录的 non-blocking（未修改）：各模块本地 `isNonEmptyString`
    重复（沿用现有模块风格，避免为三行谓词新增共享模块）；
    `isBindingRef` 仅经内部 adapter seam 暴露；`readResult` 中既有的
    `portId/scopeId` 手写比较属于本批之外的既有代码；命名
    `bindingFailure` 返回描述符而非布尔值（调用点已命名为
    `bindingError`）。以上均不构成阻塞或行为不一致。
- 遗留：无。真实 Adapter/E4、跨进程并发写入不属于本批。

### AF-B2

- 状态：Complete；代码提交 `35c7c70`（本文件在最终文档提交中）。
- 修改文件：
  - `packages/execution/src/runtime.ts`：
    - 新增共享 `lookupDispatchedOperation`：仅接受 `known` 且
      `result.operationId` 与请求完全一致的结果；恢复对账与 dispatch 抛错
      路径共用。
    - `invoke` 抛错后立即按原 operationId 查询一次；确定结果走正常
      settlement（effects/evidence/validation），否则保持 unknown、保留
      pending 与预留，不再次 invoke。
    - 恢复只对 `dispatching` 对账；`prepared` 视为未 dispatch。
    - `prepared` 重试：保留已记录的 call charge，按当前 grant effect
      limits 重新验证并复用预留；在 grant 拒绝、限额收窄、Adapter
      reserve 失败/拒绝时释放 L4 与 Adapter 预留（仅当持久化
      `effectEnforcement: "strict"`）；operationId 或 implementation
      identity 不匹配时 fail closed 并保留预留作为审计信号。
  - `packages/execution/src/contracts.ts`：`reserveEffect` 文档说明同一
    operationId 在相同实现身份下可能重复预留，Adapter 必须幂等；省略时
    记录 estimated（有声明）或 none。
  - 测试：`runtime-lifecycle.test.ts`（dispatch 后精确对账、mismatch
    unknown）、`review-fixes.test.ts`（prepared 重试/收窄限额/
    estimated 不 settle/grant 拒绝/reserve 失败/mismatch fail closed）。
  - `packages/execution/README.md`：prepared/dispatching 恢复语义与覆盖率。
- 测试证据：
  - `npm run typecheck --workspace @ludens/execution` exit 0。
  - `npm test --workspace @ludens/execution`：135 pass / 0 fail。
  - coverage：runtime.ts 100/97.05/100；contracts.ts 100/100/100；
    其余模块不变，README 表与实测一致。
- Review：`code-review` 两轴共 7 轮，最终两轴 PASS；随后对两个
  test-only 调整再做 1 轮窄复核（Standards/Spec 均 PASS）。
  - 修复的 hard/实质性项：implicit `any`；prepared 恢复曾错误查询
    `prepared`（未 dispatch）操作；prepared 重试可能重复预留/重复计入
    call；grant 拒绝/Adapter 不可用/拒绝路径未对称释放预留；settle
    必须由持久化 strict 证据门控；prepared 实现身份未校验；identity
    mismatch 测试使用不同 operationId 导致非判别；缺少 estimated 不
    settle 的负向测试。
  - 修复的判断项：重复 settle 块抽取；stale 注释；五个 prepared
    fixture 合并为 `preparedMaterial`；contracts/README 文案。
  - 记录的 non-blocking（未修改）：`runBaseOperation` 仍较长（既有结构，
    本批只做局部抽取）；prepared 重试刷新 `preparedAt`（不影响身份或
    预算）；`declareEffects` 被假定为与固定实现身份确定性一致（Admission
    已固定精确实现身份）。
- 遗留：无。真实跨进程崩溃窗口、长时间恢复仍属 L6.6。

### AF-B3

- 状态：Complete；代码提交 `55fb492`（本文件在最终文档提交中）。
- 修改文件：
  - `packages/execution/src/runtime.ts`：新增 `failureCompleteness`
    统一失败/unknown/cancelled 的 completeness 规则；effect 边界已知且已有
    完成调用时标记 `partial`，否则 `unknown`；状态仍为 `failed`/
    `cancelled`/`unknown`，不声称目标完成。
  - `packages/execution/src/interpreter.ts`：新增共享
    `remainingChildPaths`（sequence steps、foreach/repeat body 统一路径
    生成）；`repeat` body 失败或 `until` unknown 时把剩余迭代路径并入
    `untriedPaths`，失败的当前迭代不计入。
  - 测试：`interpreter.test.ts`（maxCalls 预算耗尽 partial、loop 预算耗尽
    partial 且 untriedPaths 为空、repeat body 失败路径、until unknown
    路径）。
  - `packages/execution/README.md`：记录预算停止的 completeness 规则、
    repeat 未尝试路径范围和覆盖率。
- 测试证据：
  - `npm run typecheck --workspace @ludens/execution` exit 0。
  - `npm test --workspace @ludens/execution`：137 pass / 0 fail。
  - coverage：interpreter.ts 100/99.33/100，runtime.ts 100/97.03/100；
    README 表与实测一致。
- Review：`code-review` 两轴共 3 轮，最终两轴 PASS。
  - 修复的实质性项：通用失败收口重复四种 ternary（抽取
    `failureCompleteness`，4 处使用）；repeat/foreach/sequence 剩余路径
    三份重复（统一 `remainingChildPaths`）；`failureCompleteness` 接受
    `completed` 的类型过宽（收窄为排除 completed）；README 过度声明
    repeat 的 untriedPaths（限定 body 失败/until unknown）；缺少
    maxCalls partial 与空 untriedPaths 断言；不可达的 `Math.max` guard。
  - 记录的 non-blocking：`runBaseOperation` 仍较长（既有结构）；
    预算/解释器异常在抛出处无法生成更细的未尝试路径（README 已说明）。
- 遗留：无。目标是否达成仍由 Agent 依据报告判断，L4 不自动宣告完成。

### AF-B4

- 状态：Complete（仅验证，无代码变更；不产生独立代码提交）。
- 复核证据：
  - L4 独立性：`grep` 未发现 `packages/execution/src` 或 `package.json`
    引用 `@ludens/core`。
  - `npm run typecheck --workspace @ludens/execution` exit 0；
    `npm run typecheck --workspace @ludens/core` exit 0。
  - Core Skill bridge：`node --test test/skill-execution/bridge.test.ts`
    28 pass / 0 fail。
  - Core P6：`node --test test/execution/*.test.ts` 197 pass / 0 fail。
  - Core 事件 source binding：`node --test test/events/source-binding.test.ts`
    12 pass / 0 fail。
  - L4 feedback：`node --test test/feedback.test.ts` 4 pass / 0 fail；
    execution 全量 137 pass。
  - 静态：`packages/core/src/execution` 不保存 Fixed Description/IR 正文；
    L4 `feedback.ts` 不导入 Core/Session/LLM，也不创建 Run/Execution。
- L4-E 验收映射：
  - 四个稳定工具名：bridge 测试断言
    `skill__execute/status/cancel/result` 的精确顺序与名称。
  - P6 顶层 executionId：bridge "P6 record keeps the stable capability"
    与 Port `start/getStatus/cancel/subscribe` 映射。
  - Material 先于 P6 start：bridge "stable tools resolve, persist material
    before P6"。
  - Port 只做转换：`skill-execution/port.ts` 无 IR 解释、无第二状态机；
    bridge "L4 port verifies capability, material, request identity"。
  - Journal 不保存 IR：静态扫描无 description/SkillIr。
  - Session/binding 隔离：bridge "result reads are scoped to the owning
    session" 与 cancel/status 测试。
  - Run handoff 与终态 Notice：P6 197 项测试与 bridge "terminal P6 Notice
    keeps resultRefs"；真实 MindRuntime composition 仍归 L6.6。
- L4-F 验收映射：
  - 只投递声明类型 + 匹配 environment binding：feedback 测试。
  - 解绑只影响自身 consumer；consumer 不拥有/关闭共享事件源：feedback
    实现与测试。
  - 事件不创建 Run/Execution、不调用 LLM/选择策略：静态实现边界。
  - gap/drop/coalesce/stale epoch：Core `source-binding` 12 项测试；
    L4 seam 不伪造连续历史。
- Review：本批为无代码验证；变更范围仅文档，随 AF-DOC 提交。E/F 两轴
  结论沿用 L6.4 既有 Review 与上述回归证据，不声称真实 Adapter/E4。
- 遗留：真实 MindRuntimeInst 注册、真实环境事件源、E4/E5 属于 L6.6。

### 最终状态

- L4-A 至 L4-F 复核完成；AF-01 至 AF-06 全部关闭。
- 代码提交：`5527db6`、`35c7c70`、`55fb492`；文档（本文件与唯一台账）
  随最终文档提交。
- 最终回归：execution 137 pass / 0 fail、typecheck exit 0；Core bridge
  28 pass、P6 197 pass、event source-binding 12 pass、feedback 4 pass；
  L4 无 Core 导入。
- 覆盖率与 README 一致：全部 execution 模块行/函数 100%；
  interpreter branch 99.33%、runtime 97.03%、description 99.23%。
- 未执行且不声称：真实 Adapter、E4/E5、跨进程崩溃恢复、
  MindRuntimeInst 正式 composition；这些仍属 L6.6。

## 7. 明确不在范围内

- L4-G 跨层恢复验收、L4-H 覆盖率门禁重做、L4-I 分页重做。
- 真实 Adapter、真实游戏 E4/E5、跨进程崩溃恢复、长时间 soak。
- P6 状态集合、Journal/Notice 协议、IR schema、material schema 变更。
- 新工具名、动态 Skill 工具注册、第二 Registry/Journal/Interpreter。

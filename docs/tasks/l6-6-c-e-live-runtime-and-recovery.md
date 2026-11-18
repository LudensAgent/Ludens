# L6.6-C / L6.6-E 实时组合与跨进程恢复实施任务

> 执行依据：`ops/cability-system/ludens-l6-6-c-e-serial-implementation-guidance-zh.md`
> （本地 `ops/` 被忽略，不作为仓内交付）。
>
> 本文件是本次 C/E 工作的任务说明、批次范围与实施记录。正式批次状态、
> V66 验收矩阵和提交证据仍只由 `docs/tasks/l6-capability-system.md`
> 持有；本文件不建立第二套状态权威，也不改写历史批次。

## 1. 当前问题

L6.0--L6.5 和 L4-CG 已完成：
`createMindRuntimeInst`、L6 Registry/Resolver、L4
`createSkillExecutionRuntime`、P6 `ExecutionRuntime`/Journal/Notice、
P2 `ToolAccessPolicy`、P7 `CapabilityProvider`/`ResourceService` 与
`skill__execute/status/cancel/result` 桥均已存在，并且各自有 E1 证据。

但还没有证据证明这些真实组件能在**同一条 live MindRuntime** 调用链上
组合起来：

- 没有任何测试通过真实 `createMindRuntimeInst` + 真实 AgentLoop/Dispatcher
  触发 `skill__execute`；
- `createSkillExecutionPort` 只是包内单测，没有接到 P7 工具、P6 Journal
  与 L4 Material Store 的真实组合；
- 不存在 Base / Derived Skill 经 Runtime 公共入口完成 E2 的证据；
- 不存在多 Session 隔离、cancel/status/result 在 live 组合中的证据；
- L4-CG-09（独立进程恢复）、L4-CG-10/11/14（真实 Adapter reconciliation、
  long-running、cancel 确认）仍是 `deferred-with-owner`，由 E 承接。

## 2. 根因分析

1. **缺少组合层 Harness。** 现有测试分别在包内验证 Registry、Resolver、
   L4、P6 与工具 handler，但没有一个测试从
   `createMindRuntimeInst` 出发同时装配：
   Session/Run/Tool Call → P2 Dispatcher → P7 工具 →
   `skill__execute` → P6 Journal → `createSkillExecutionPort` → L4 →
   `SkillAdapterPort`。因此跨层身份（P6 `executionId`、L4
   `materialRef`、`operationId`、`callId`）没有被实际串联验证。
2. **没有跨进程恢复 Harness。** L4 的 crash injection 是同一个 Node
   进程内的受控异常，不是 OS 进程崩溃；file stores 与 P6 Journal 没有
   在“写入后进程消失 → 新进程重新打开”的路径上验证。
3. **状态所有权未被实际执行验证。** P6 Journal、L4 Material Store、
   Adapter Operation Ledger 是三个独立持久化权威。缺少真实 durable
   Adapter ledger，无法验证按 `operationId` 精确对账、no-replay、
   unknown 保持 unknown。
4. **取消语义缺少 live 证据。** L4/P6 都声明“cancel requested ≠
   confirmed”，但还没有通过 live Runtime 工具入口与真实延长的 Adapter
   operation 验证。
5. **P7 工具与 L6 内容没有 live 接线。** `capability__list` /
   `resource__query` / `resource__read` 由 Adapter 组合注册，但测试没有
   用真实 Registry + Discovery + CapabilityProvider 验证。

## 3. 改进方案

严格按实施指引串行执行：**C 完成 → Review PASS → commit → E 开始 →
Review PASS → commit**。

- C 使用真实 `createMindRuntimeInst`、真实 L6 Registry/Resolver、真实
  L4 Runtime、真实 P6 ExecutionRuntime/Journal/Notice、真实 P2
  ToolAccessPolicy、真实 P7 Capability/Resource tools，以及测试专用
  Controlled Adapter（`SkillAdapterPort`）；模型使用确定性 Scripted
  Provider。证据等级 E2，不声称真实 Minecraft E4 或真实模型 E5。
- E 复用 C 的组合，改用 file Registry/Journal/Material Store +
  durable Controlled Adapter Operation Ledger + 独立 Node 进程 +
  命名 crash checkpoint；证据等级 E3。
- 不新增第二 Registry、Resolver、Interpreter、ExecutionRuntime、
  P6 Journal、P5 EventBus、P7 ResourceService 或 AgentLoop。
- Controlled Adapter、durable ledger、crash checkpoint、子进程协议只
  放在测试 support，不进入生产 API；生产代码不增加模型可调用的 crash
  开关。

## 4. 批次拆分

### C 批次

| 批次 | 范围 | 预期结果 |
|---|---|---|
| C0 | 基线刷新与精确缺口审计 | 记录 HEAD、分支、干净工作树；确认 L4-CG gate 与所有权；冻结 E2 场景清单 |
| C1 | Live Runtime composition harness | 测试 support 用唯一工厂装配真实组件；ownership/shutdown 测试通过 |
| C2 | P1/P2/P7 工具注册与访问策略 | 8 个冻结工具按真实注册路径可见；P2 拒绝未授权副作用；未知工具/跨 Session 负向失败 |
| C3 | Controlled Base Skill E2 | 从 Runtime 工具入口执行真实 Base Skill，串联 SkillRef/contentHash/registration/description/executionId/materialRef/operationId |
| C4 | Controlled Derived Skill E2 | 通过真实 Registry 完成 Candidate → Validation record → Trial record → Publish；validation/trial 记录是可信 fixture 输入（不声称真实 Validator 执行），两个有序 Base Call 共用一个 P6 execution |
| C5 | Cancellation / Status / Result / Session Isolation | status、result 分页与 stale cursor、cancel requested/confirmed/unknown、多 Session 隔离、Runtime shutdown 不关闭借用资源 |
| C6 | 验证、Review、提交 | typecheck / tests / coverage；`code-review` 两轴 + `codebase-design`；修复后重新审核；独立 commit |

### E 批次

| 批次 | 范围 | 预期结果 |
|---|---|---|
| E0 | Persistence topology 与状态所有权冻结 | 记录 Registry / L4 material / P6 journal / Adapter ledger / Session / Event / Grant / Environment 的 owner、位置、恢复读取顺序 |
| E1 | 独立进程 Harness | writer 与 recovery 为不同 OS 进程；共享持久化目录、不共享内存；命名 checkpoint；stdout JSON 报告 |
| E2 | 20 个恢复边界 | 按 L6.6-A §5.10 清单逐项验证；原 executionId/materialRef/operationId 不变；unknown 不重放 |
| E3 | Exact operation reconciliation / no replay | durable ledger 按 operationId 查询、幂等结算、fingerprint 冲突拒绝、schema 损坏 fail closed |
| E4 | Long-running / cancel / disconnect / shutdown | ≥120 秒 provisional 形状、progress/Notice、cancel 确认、disconnect unknown、shutdown 有界 |
| E5 | 验证、Review、提交 | 同 C6；记录 E3 证据路径、accepted limitation、commit SHA |

## 5. 验收标准

- C 退出门禁（实施指引 §3-C6）：真实工厂 Harness、P1 Session/Run/Tool
  Call、P2 ToolAccessPolicy、P7 三工具、L6、P6、L4、Controlled
  Adapter、Base E2、Derived E2、status/cancel/result、多 Session 隔离、
  ownership/shutdown、typecheck/tests/coverage、`code-review` 两轴
  与 `codebase-design` PASS、commit SHA 与台账一致。
- E 退出门禁（实施指引 §5-E5）：E0 拓扑冻结、跨进程 harness、20 个
  crash boundary、exact operationId reconciliation、no replay、unknown
  保持 unknown、L4-CG-07 accepted loop-budget 限制如实记录、grant
  revoke / environment change、Session reconstruction、P6 Notice
  recovery、long-running、cancel/disconnect/shutdown、durable stores
  reopen、corrupt/unsupported schema fail closed、C 回归、typecheck/
  tests/coverage、三轴 Review PASS、E3 证据可复核、台账与 commit SHA。
- 任何无法完成的边界必须如实记录为 Blocked/Not Run，不得写成 PASS。

## 6. 实施进度

| 批次 | 状态 | 证据/说明 |
|---|---|---|
| C0 | Done（批内记录；正式状态以唯一台账为准） | 基线 `d433b7a`，分支 `dev/cability-system`，工作树干净；L4-CG gate PASS（06/07 accepted）；未重复 L6.6-A 全量审计 |
| C1--C5 | Complete | 33 tests；真实 Runtime/L6/L4/P6/P2/P7 + controlled Adapter；见正式台账 L6.6-C 节 |
| C6 | Complete | typecheck 4/4、tests（core 1845）、coverage 范围说明；Standards R5 + Spec R5 + codebase-design PASS；代码提交 `264ffc5` |
| E0 | Complete | 持久化拓扑与 owner/恢复顺序冻结（§8） |
| E1 | Complete | writer/recovery 独立 OS 进程 harness |
| E2 | Partial | 18 场景覆盖 20 边界；#14/#15/#16/#19 为 PARTIAL |
| E3 | Partial | 覆盖 operationId/fingerprint/identity、unknown→confirmed、no replay、corrupt schema、环境变化；未覆盖 effect settlement 幂等与 derived nested unknown→confirmed |
| E4 | Not Run — Blocked | 120s long-running、90s 内 2 progress、shutdown/队列增长未执行 |
| E5 | Complete（记录范围） | Standards R3 + Spec R3 + codebase-design PASS；代码提交 `958cca4`；E 状态 Partial/Blocked |

> 正式 L6.6-C 状态只在 `docs/tasks/l6-capability-system.md` 更新；
> 本表是实施进度，不等于验收结论。

## 7. 实施记录

（每批次完成后填写：实际修改、审核结果、测试结果、遗留问题、下一批次。）

### C0 — Baseline refresh and gap audit

- `git status --short` 开始时无输出；分支 `dev/cability-system`；
  HEAD `d433b7a897c2e4852b0c23f63ea94856a3e9e6c5`；未 reset/rebase。
- L4-CG-06/07 均为 `accepted`（负责人批准 2026-11-18）；L4-CG-09/10/11/14
  仍为 `deferred-with-owner`，由本任务 E 承接。
- `createMindRuntimeInst` 是唯一工厂；Session 组合在
  `createSessionComposition` 内注册系统工具、P7 resource 工具与
  `execution.tools` 回调返回的 P6 工具。L4 `SkillExecutionRuntime` 与
  P6 `ExecutionRuntime` 仍是两个独立层：P6 每 Session 一个，Journal
  共享；L4 由组合层创建并通过 `createSkillExecutionPort` 暴露给 P6。
- 缺口：没有 live 组合 Harness；没有 Base/Derived E2；没有跨进程
  durable Adapter ledger。C 不依赖真实 Minecraft Adapter。

### C1--C5 — Live composition implementation

新增测试 support：

- `packages/core/test/fixtures/live-skill-composition.ts`
  - 真实 `createSkillRegistry`（内存 store）+ `registerBase`，以及
    candidate → validation → trial → publish 的 derived lifecycle。其中
    validation/trial 记录是**可信 fixture 输入**（通过真实 Registry API
    写入），不是 Adapter 产生的执行证据。另有 `derivedIrSchema: 2` 变体，
    用于验证 L4 拒绝不支持的 IR。
  - 真实 `createSkillDiscovery` 与 `createSkillCapabilityProvider`
    （`live-skills`，general scope），作为 Adapter resource provider。
  - 真实 `createSkillResolver`、`createSkillValidator`、
    `createSkillExecutionRuntime`、`createSkillExecutionPort`、
    `createSkillExecutionTools`、`createSkillManagementTools`、
    `createMindRuntimeInst`。
  - Controlled `SkillAdapterPort`：确定性 observe 实现；可注入 unknown/
    throw/环境变化/延迟取消/effect 声明与 reservation 拒绝；可选
    `getOperationStatus`。
  - Controlled `SkillGrantAuthority`：可按 operation 或整体 revoke。
- `packages/core/test/fixtures/live-skill-test-helpers.ts`：两个测试文件
  共用的 tool script、transcript 读取、terminal 等待、`session_busy`
  有界重试；只经 Runtime 公共入口。

新增测试：

- `live-skill-composition.test.ts`：Adapter view 投影、P7 discovery、
  未注册工具失败、Base E2（含 operationId/evidence/effectEnforcement）、
  Runtime shutdown 后借用资源仍可用。
- `live-skill-execution.test.ts`：
  - resource query/read（exact anchor）与 `skill__manage inspect`；错误
    contentHash 的 read 与跨 provider query 失败/无泄漏；
  - progressive disclosure 下未披露的 `skill__execute` 无法调用；
  - P2 deny；tool payload 分别注入 grant 或 executionId 都被拒；
  - table-driven C3 负向（每项断言精确 Adapter invoke/status lookup 次数）：
    implementation unavailable、admission grant revoked、environment
    change、effect reservation rejected、per-action grant revoked、
    Adapter unknown、identity 5 个字段逐一 mismatch、operation-status
    lookup 返回不同 operation、invoke throw；
  - 未知 skillId、stale contentHash、无效 version 由 L6 Resolver 拒绝；
  - Derived E2：两个有序 Base Call、两个 operationId、一个 P6
    execution（Journal 只记录一个 executionId）、输出
    `{first:"oak",second:"birch"}`、status/result 读取同一 execution；
  - Derived 第二个 child call 前 grant 被撤销：只 dispatch 第一个 call，
    失败且不扩大父 grant；Derived 在 `maxCalls: 1` 的可信预算下于 resolve
    阶段被拒绝，未产生 material 或 dispatch；
  - `resource__read` 仅给 documentId + `mode:"latest"`（无 exact anchor）
    被拒绝；
  - 不支持的 Derived IR schema 在 dispatch 前被拒绝；
  - derived 中途 unknown 停止剩余 IR、不重放；
  - running status 可读；status/result 分页与 cursor；
  - cancel requested → Adapter 确认后 cancelled（`completeness:
    partial`）；Adapter 不确认时保持 unknown；
  - running 报告 cursor 在终态后返回 `stale_cursor`；
  - Session B 对 Session A execution 的 status/cancel（permission_denied）
    与 result（result_unavailable）全部失败。

实现中确定的判断：

1. **通知唤醒 Run 的处理。** P6 terminal Notice 会触发 P5 wakeup Run。
   测试 provider 对 `[Event observation]` 开头的 runtime observation 返回
   确定性 `idle`，不消费脚本化工具响应；`session_busy` 只做有界重试。
2. **同一 Runtime 的多 Session。** Core 同一时刻只激活一个 Session
   composition；隔离测试先关闭 A（保留 P6 Journal/L4 material），再创建
   B，以验证 B 无法访问 A 的执行事实。
3. **取消完整性。** `cancelled` + Adapter 确认停止时 L4 报告
   `completeness: partial`，不是 `complete`；测试按真实语义断言。
4. **拒绝发生在 admission。** implementation unavailable、grant
   revoked、environment change、identity mismatch、effect reservation
   rejected 都在 dispatch 前被 P6/L4 拒绝：tool result 为 failed，L4
   material 保持 `queued` 且 `executionId: null`，Adapter invoke 次数为 0。
5. **同 idempotency key + 不同材料不在 E2 公共入口重复。** idempotency
   key 由 P1 origin（session/turn/run/toolCall）派生；实模型工具入口为
   每个 tool call 生成唯一 id，无法在同一运行内产生“相同 key、不同
   material”的合法调用。该 seam 已由既有 E1
   `packages/core/test/skill-execution/bridge.test.ts` 的直接桥测试覆盖；
   本批不放宽 P1 id 唯一性来制造该条件。
6. **derived 预算。** L6 Resolver 在 `maxCalls: 1` 的可信预算下拒绝含
   两个 call 的 Derived Skill，E2 断言无 material、无 dispatch。L4
   admission 对 `budget.granted >= request` 的复核是防御性检查，正常
   L6 描述不会触发；closure/order/fingerprint 篡改仍由
   `packages/execution/test/**` 的 E1 证据覆盖。
7. **同一 Runtime 的 Session 隔离以“关闭 A、创建 B”证明。** Core 的
   `createSession` 在存在 active composition 时拒绝第二个 Session，因此
   本仓库的 live 组合无法同时持有两个 active Session。测试先关闭 A，
   验证 P6 Journal/L4 material/共享 Adapter 仍可用，再创建 B；B 的
   status/cancel/result 均被拒绝。该“单 active composition”限制必须写入
   唯一台账，不能表述为同时并发的双 Session。
8. **P7 授权边界是 Session 的 provider 视图。** 未提交到当前 Session
   组合的 provider 在 `resource__query` 中返回失败，不披露任何条目；
   这与“不能跨授权 provider/domain”一致。
9. **Catalog 所有权。** 测试可传入自建 catalog；传入即转移所有权，
   harness `shutdown` 关闭其 Registry。未传入时由 harness 创建并关闭。
10. **Mid-Derived 失败不报告剩余 IR。** grant 在第二个 child call 前撤销
    时，L4 report 的 `untriedPaths` 为空；可从固定 IR 与已保存 call path
    推断剩余步骤，但 L4 当前不显式列出。该限制需在 E 中按恢复语义复核。
11. **Per-Session Event Binding。** E2 组合没有事件源，且 Core 同一时刻
    只持有一个 active composition；per-Session binding 隔离由既有 E1
    `packages/core/test/events/source-binding.test.ts` 覆盖，本批不伪造
    两个并发 Session。

### C6 — Design assessment (codebase-design)

- `createLiveComposition` is a deep module: one call wires the real
  `createMindRuntimeInst`, L6 Registry/Discovery/CapabilityProvider,
  Resolver/Validator, L4 runtime, P6 execution port, P2 policy and the
  `skill__*` tools. Callers learn one interface and get the whole
  composition; all wiring lives in one file (leverage/locality).
- The controlled Adapter and grant authority sit at real production seams
  (`SkillAdapterPort`, `SkillGrantAuthority`), which already have other
  implementations; they are not hypothetical seams.
- Ownership is explicit: the harness owns the catalog it creates; a
  supplied catalog transfers ownership; injected stores/adapter remain
  caller-owned and are never closed by Runtime shutdown (tested).
- Tests cross the public Runtime interface (`createSession`, `run`,
  `getSessionStatus`, `closeSession`) and read the caller-owned stores and
  session transcript. No tool handler is called directly.
- Judgement: the harness exposes `materialStore`, `journal` and `l4` so
  tests can assert cross-layer identity and post-shutdown availability.
  This is a larger interface than the minimum, but it is the evidence
  surface required by C3/C5; hiding it behind accessors would add a
  pass-through layer without reducing what callers must know.

## 8. E0 — Persistence Topology / State Ownership

| 状态 | Owner | 持久化位置 | 恢复行为 |
|---|---|---|---|
| Skill definition / release / lineage | L6 Registry | File Registry Store | 按原 exact ref/contentHash 重新打开；不 resolve latest |
| FixedExecutionDescription | L4 material | File Material Store | 复用原 `materialRef` 与 fingerprint；不重新 resolve |
| P6 execution lifecycle / Notice | P6 | File Execution Journal | 按原 `executionId` 读取/对账；不创建新 execution |
| Base call path / callId | L4 material report | File Material Store | 精确恢复 call identity |
| operationId / status / effects | Adapter | Durable Operation Ledger | 按原 `operationId` 查询；不重复 invoke |
| Session / Run / Tool transcript | Core P1 | File Session Storage | `restoreSession` 重新组合；不伪造成功 |
| Event source epoch/sequence | Adapter/Core binding | 对应身份记录 | 新连接新 epoch；不补造历史 |
| Grant / revocation | Trusted composition | 外部可信配置 | 恢复时重新检查；revoke 优先 |
| Environment binding/revision | Composition + Adapter | 身份记录 | 变化 fail closed / 新 execution |

边界：

- P6 Journal ≠ L4 Material Store ≠ Adapter Operation Ledger；三者各自是
  唯一权威，不互相复制执行状态。
- Event Source 不保存执行状态；Session transcript 不作为动作效果证据。
- 状态缺失时不能用“重新执行”补齐；只能按原 identity 对账。
- Recovery process 不调用 `skill__execute` 创建新 P6 execution；它按原
  `executionId`/`materialRef` 调用 L4 `start` 进行精确 reconciliation，
  再经 P6 `recover`/status 读回。

E0 退出条件：上述 owner、位置与恢复顺序明确；没有第二权威。

### E1 Harness model

```text
Coordinator (node --test)
  ├─ prepare temp dir
  ├─ spawn writer:  node live-recovery-child.ts writer <dir> <scenario>
  │    createMindRuntimeInst + file Registry/Journal/Material/Session
  │    durable Adapter Ledger; crash at a named checkpoint (exit 70)
  ├─ observe exit code, stdout JSON, store snapshots
  └─ spawn recovery: node live-recovery-child.ts recovery <dir> <scenario>
       reopen same stores; L4 start(original executionId/materialRef)
       P6 recover; status/result tools; stdout JSON evidence
```

- writer/recovery 是不同 OS process，不共享内存对象。
- 每个场景使用独立临时目录；恢复前移除 writer 遗留的 Registry lock
  （进程已退出，属于测试 harness 的受控清理）。
- Production 代码不增加 crash switch；checkpoint 只在测试 wrapper 中。

## 9. E1--E4 — Cross-process recovery implementation

新增测试 support：

- `packages/core/test/fixtures/durable-operation-ledger.ts`：按
  operationId 的文件 ledger；fingerprint、identity、environment、status、
  result、invocations、executed；原子写；损坏/未知 schema fail closed。
- `packages/core/test/fixtures/durable-controlled-adapter.ts`：持久化
  `SkillAdapterPort`；重复 operationId 不重复执行；fingerprint/identity/
  environment 不匹配拒绝；`getOperationStatus` 可配置为不支持；可选
  slow/ignore-abort 操作。
- `packages/core/test/fixtures/live-recovery-child.ts`：writer/recovery
  独立进程。writer 在命名 checkpoint `process.exit(70)`；recovery 重新
  打开同一文件 Registry/Journal/Material/Session/Ledger，按原
  executionId/materialRef 调 L4 `start` 对账，再 `restoreSession` 并用
  `skill__status/result` 读取。
- `packages/core/test/runtime/live-recovery.test.ts`：18 个场景，全部
  通过独立 OS 进程执行；writer 与 recovery 不共享内存对象。writer 在
  crash checkpoint 输出 stage JSON 后 `exit 70`；coordinator 保存
  writer/recovery stdout/stderr/exit code、state、material/journal/ledger
  evidence 到 `tmpdir()/ludens-l6-6-e-evidence/<scenario>/`。
  SessionStorage 快照以 `state.json` 的 sessionId + recovery
  `restoreSession` 读取表示，未复制整个 SessionStorage 目录；每个
  recovery 都重新打开 file stores。
- `packages/core/test/runtime/durable-ledger.test.ts`：durable Adapter/
  Ledger 单元证据——重复 operationId 不重复执行、fingerprint/identity
  mismatch 拒绝、unknown→confirmed、corrupt/unsupported schema fail
  closed、无 status query 返回 unknown。

E2 边界覆盖（对照 L6.6-A §5.10）：

| # | 边界 | 场景/证据 | 结果 |
|---|---|---|---|
| 1 | material 已写、P6 未 start | orphan material；无 P6 record、ledger 空、无副作用 | PASS |
| 2 | P6 queued | prepared record 保持 queued；recovery 不 dispatch | PASS |
| 3 | P6 running、L4 未 dispatch | running checkpoint；恢复后只执行一次 | PASS |
| 4 | L4 operation prepared | 复用 reservation/call charge 与 operationId，invoke 1 次 | PASS（grant 重新检查由 #17 覆盖） |
| 5 | L4 operation dispatching | 只查询原 operationId；无 ledger result → unknown；pendingOperationId 保留 | PASS（ledger 为空，未 dispatch） |
| 6 | Adapter 已执行、L4 未保存 | ledger 有 result；恢复对账，invoke 仍 1 次 | PASS |
| 7 | Adapter 返回 unknown、尚未查询 | `resultStatus:"unknown"` + after-result：ledger 有 unknown result，恢复查询后仍 unknown | PASS |
| 8 | Adapter 支持状态查询且确认 | 同 #6；ledger result + getOperationStatus | PASS |
| 9 | Adapter 不支持状态查询 | `supportsStatusQuery:false`；保持 unknown，不重放 | PASS |
| 10 | L4 结果已保存、P6 未 terminal | L4 terminal checkpoint；P6 recover 推进原 execution | PASS |
| 11 | P6 completed、Notice 未送达 | P6 terminal checkpoint；恢复 observedNotices 或 notification stage 非空 | PASS |
| 12 | Notice 已送达、L7 未读取 | 恢复后 `skill__status/result` 均 completed 且指向同一 execution | PASS |
| 13 | loop iteration 中途崩溃 | repeat IR；已 dispatch call 不重放；loop budget ≥ 实际迭代 | PASS（接受重计限制） |
| 14 | child Skill call 中途崩溃 | derived 第一个 call 后崩溃；恢复剩余 IR；pending/unknown 时 `untriedPaths` 由固定 IR 报告 C；grant stop 也报告剩余路径 | PASS（`foreach` 剩余 item 数静态不可知，bounded limitation） |
| 15 | cancellation 与 dispatch 并发 | cancel request checkpoint；material unknown、ledger 1 次、cancelIntent requested；P1 以 synthetic unknown Tool Result 关闭悬空调用；status/result 可读 | PASS |
| 16 | Adapter 断线后恢复 | recovery getEnvironment 抛错 → adapter_unavailable；不结算、不重放；source epoch 失效/重连由 Core `events/source-binding.test.ts` 覆盖（stale epoch/binding、listener isolation）；operation identity 由 durable ledger 独立对账 | PASS（组合证据：Core epoch + E operation/env） |
| 17 | Grant 恢复期间撤销 | derived 剩余 IR 在第二次 child call 前被拒 | PASS |
| 18 | Environment 变化 | L4 reconcile 前比较环境；stale_environment，不结算旧 operation | PASS（L4 修复） |
| 19 | Session 重建 | C5 同一 Runtime 内关闭 A → 创建 B，B 的 status/cancel/result 全部失败；E #19 第二 runtime + 新 Session 同样失败；关闭 A 后 P6/L4/Adapter 仍可用 | PASS（组合证据；Core 只允许一个 active composition） |
| 20 | Core 进程重启 | 每个场景都是新 OS process；三套 store 各自重新打开 | PASS |

E3 exact operation reconciliation / no replay：

- recovery evidence 的 executionId/materialRef 从实际 Journal/material
  读取，而不是回显 writer 的 state；测试再与 writer state 比较；
- ledger 每个 operationId `invocations: 1`；有 result 时 `hasResult:true`；
- unknown 场景不产生新 operationId，不重复 invoke；
- `getOperationStatus` 只按原 operationId 查询；
- `durable-ledger.test.ts` 覆盖：重复 operationId 不重执行、相同 id +
  不同 fingerprint/identity 拒绝、unknown→confirmed、corrupt/
  unsupported schema fail closed、无 status query 返回 unknown；
- 未覆盖：effect reserve/settle 的幂等结算（本 controlled adapter 不声明
  effect）；derived nested call unknown → confirmed 的完整两阶段恢复。
  因此 E3 记录为 **Partial**，不写成完整 E3 PASS。

E4 — Long-running / cancel / disconnect / shutdown：

- **Not Run**（Blocked）。本批已有 cancel requested vs confirmed/unknown
  的 C/E 证据、disconnect（#16）与 shutdown 的 C 证据；但 provisional
  long-running 形状（wall-clock ≥120s、90s 内 ≥2 progress/Notice）和
  shutdown 期间新准入/队列/文件增长边界没有执行。
- 原因是本轮 session 预算与 120s 测试时长；不得把短证据写成 E4 PASS。

L4 修复（E3 #18）：

- `reconcilePending` 在查询已 dispatch operation 之前读取 Adapter
  environment，并与 material 的 environment snapshot 比较；不一致返回
  `stale_environment`，不结算旧 operation。新增 L4 单元测试覆盖
  stale environment 与 adapter unavailable 两个分支；`runtime.ts`
  line/function 回到 100%。

已知问题（E）：

- **P1 dangling tool call（已修复）**：restore 现在对每个 interrupted run
  调用现有 `closeUnresolvedToolCalls`，以 synthetic `unknown` Tool Result
  关闭未完成的 assistant Tool Call；不伪造 completed/failed，不执行工具，
  重复 restore 幂等。E2 #15 的 status/result 已可经工具读取。
- `untriedPaths`：pending/unknown 的 sequence/if/repeat 剩余路径现在由
  固定 IR 计算并写入报告；`foreach` 的剩余 item 数由运行时集合决定，静态
  IR 无法列出（记录为 bounded limitation）。
- E2 的 #15 与 #19 使用受控边界（P1 gap / second runtime），不是同一
  active composition 的并发证据。
- Environment 读取失败时 L4 在 reconcile 前返回 `rejected` 且 material
  保持 `running`；operation status 查询失败则按 pending 处理为 `unknown`。
  两者都是 fail closed，但语义不同，恢复读取者必须区分。

### E5 — Result and review status

- E1：**Complete** —— FX-01--FX-10；跨进程 writer crash → recovery；
  executions/invocations 分离；reserve/settle 幂等。
- E2：**Complete** —— DN-01..DN-12 PASS；DN-11 为 Writer crash →
  Recovery A（settle 后 Material 写入前 crash）→ Recovery B 的两进程
  恢复；DN-12 为第二个独立 Recovery OS process（不同 PID）；DN-07/08
  按 Port 合同边界记录。20 边界：18 PASS / 2 组合 PASS（#16/#19）。
- E3：**PASS（controlled cross-process）** —— operationId/fingerprint/
  identity、unknown→confirmed、no replay、settle 幂等、corrupt schema、
  env change；不声称真实 Adapter E4。
- E4：**Not Run — Blocked**（120s long-running、90s 内两个 progress、
  shutdown/队列/文件增长未执行）。
- E Exit Gate：**NOT PASS**（仅 E4 long-running）。E 保留 Partial/Blocked，
  不标记 Complete。

### E design assessment（codebase-design）

- 三套状态权威分离：File Registry（Skill）、File Material Store（L4）、
  File Journal（P6）、Durable Operation Ledger（Adapter）、File Session
  Storage（P1）。没有互相复制执行状态。
- `createDurableControlledAdapter` 把 fingerprint/identity/environment/
  status/result 隐藏在一个 `SkillAdapterPort` 后面；recovery 只经该 seam
  查询。
- 恢复顺序明确：重新打开 stores → L4 `start(原 executionId/materialRef)`
  → P6 `restoreSession` → `skill__status/result`。
- Production 变更只有 L4 reconcile 前的 environment 比较；有正/负单元
  测试，无 crash switch。
- Judgement：child harness 的 store wrapper 与 evidence 收集较厚，但集中
  在一个测试文件中；不为减少行数引入额外抽象。

---

# 10. E-GC — Gap Closure & Recovery Hardening（第二轮）

执行依据：`C:/Users/Administrator/Downloads/ludens-l6-6-e-gap-closure-and-recovery-hardening-zh.md`（外部输入，不作为仓内交付）。

## 10.1 E0 — Baseline / Exact Gap Audit

| 检查 | 实际 |
|---|---|
| 分支 | `dev/cability-system` |
| HEAD | `f6a4e006942a7b361f52df9490646ea3fe0cfe57` |
| `git status --short` | 开始前无输出 |
| C 提交 | `264ffc5` 是 HEAD 祖先（`merge-base --is-ancestor` exit 0） |
| E 代码/台账 | `958cca4` / `f6a4e00` |
| 唯一台账 E 状态 | Partial / Blocked（E3 受控；E4 Not Run） |

Gap matrix（仅增量）：

| ID | 缺口 | 代码入口 | 现有证据 | 修复层 |
|---|---|---|---|---|
| GC-1 | effect reserve/settle 幂等恢复未验证 | `durable-controlled-adapter.ts`、`contracts.ts` `reserveEffect/settleEffect`、L4 `runBaseOperation`/`settleAdapterEffects` | 无 effect 记录 | Test support + FX 场景；L4 仅在发现缺陷时最小修复 |
| GC-2 | Derived nested Unknown→Confirmed 两阶段恢复 | L4 `reconcilePending`、`lookupDispatchedOperation`、IR resume | C 有稳定 derived；E 有 unknown 停止 | Test support（lookup 脚本）+ DN 场景；L4 已实现，先验证 |
| GC-3 | #14 `untriedPaths` 为空 | L4 `runtime.ts`/`interpreter.ts` | E 记录为 PARTIAL | L4 最小生产修复 |
| GC-4 | #15 dangling Tool Call 拒绝 restore | Core P1 `restoreSession`/transcript validation | E#15 PARTIAL | P1 最小恢复路径 |
| GC-5 | #16 epoch/reconnect | Core `createSessionEventBinding`、Adapter source | E#16 PARTIAL | Core 事件 binding 测试 + Adapter 测试 source |
| GC-6 | #19 Session lifecycle recovery | Core runtime/session close→create | E#19 第二 runtime | Core 测试，不改 active-session 合同 |
| GC-7 | E4 120s long-running/progress/cancel/disconnect/shutdown | C composition + durable adapter + P6 | 未运行 | E4 测试 + 必要有界性修复 |

批次顺序：**E1（GC-1）→ E2（GC-2）→ E3（GC-3/4/5/6）→ E4（GC-7）→ E5**。

## 10.2 实施进度（第二轮）

| 批次 | 状态 | 证据 |
|---|---|---|
| E0 | Done | 本节 |
| E1 Effect | Complete — Review PASS（R1/R2） | FX-01--FX-10；跨进程；executions/invocations 分离 |
| E2 Nested | Complete | DN-01..12 PASS；DN-11 两进程 settle-crash 恢复；DN-12 第二 recovery OS process |
| E3 #14/#15/#16/#19 | Complete | #14 untriedPaths（L4 fix）；#15 P1 synthetic unknown（fix）；#16/#19 组合证据 |
| E4 | Not Run — Blocked | 120s / progress / shutdown |
| E5 | Complete（记录范围） | Standards/Spec GC-R4 + codebase-design PASS；代码提交 `e51742d`、`d66ff35`；E 状态 Partial/Blocked（仅 E4） |

## 10.3 E1 — Effect Reservation / Settlement Recovery

扩展：

- `durable-operation-ledger.ts`：新增 `DurableEffectRecord`（同目录
  `effect-<operationId>.json`，仍是同一个 Adapter ledger）、
  `reserveCalls`/`settleCalls`/`appliedReservations`/
  `appliedSettlements`/`settled`/`consumed`/`outcome`；
  `reserveEffect` 幂等，不同 fingerprint/implementation 拒绝；
  `settleEffect` 幂等，未 reserve 拒绝，unknown 不结算，冲突
  settlement 拒绝并保留第一次；损坏/未知 schema fail closed。
- `durable-controlled-adapter.ts`：`declareEffects`、reservation、
  settlement、`onSettled`、`effectRecords()`；invoke 仍按 operationId
  幂等。
- `live-recovery-child.ts`：`after-effect-reserve`、
  `after-adapter-settle-before-material` 命名 checkpoint；evidence 保存
  recovery 前后的 operation/effect ledger 快照。

FX 结果：

| ID | 场景 | 结果 |
|---|---|---|
| FX-01 | reserve 前崩溃 | PASS：pre ledger/effect 空；恢复后 invoke 1、settle 1 |
| FX-02 | reserve 后、prepared 前 | PASS：pre reserveCalls 1/invoke 0；恢复后 reserveCalls 2、invoke 1、settle 1、settled 一次 |
| FX-03 | prepared 后 | PASS：原 operationId 重试；reserveCalls 2、invoke 1、settle 1 |
| FX-04 | dispatch 后结果未确认 | PASS：material unknown、settleCalls 0、consumed 空 |
| FX-05 | confirmed 结果、L4 未保存 | PASS：reconcile 后 settleCalls 1、consumed 正确 |
| FX-06/07 | settle 完成、Material 更新前崩溃 | PASS：恢复重试 settle；settleCalls 2、settled 一次、invoke 1 |
| FX-08 | 同 operationId 不同 settlement | PASS（单元）：拒绝冲突并保留第一次 settlement |
| FX-09 | unknown/effects unknown | PASS：settleCalls 0、不伪造 consumed |
| FX-10 | effect record 损坏 | PASS：recovery reserve 返回 adapter_unavailable；无 invoke、material failed |

关键断言（每个 FX 场景由 `runScenario` 或测试体实际检查）：

- 跨进程 FX 场景的 executionId/materialRef 与 writer state 一致；P6
  journal 记录数为 1（FX-08 为 durable adapter 单元证据，不涉及新
  execution）；
- operation entry 分离 `invocations`（尝试）与 `executions`（实际副作用）：
  所有场景断言 `executions <= 1`；completed 场景每个 operation
  `executions === 1`；
- FX-01/02/03/05/06 完成场景：`appliedReservations: 1`、
  `appliedSettlements: 1`、`material.budget.effects` 为 reserved 0 /
  consumed 1、`report.observedEffects` 与 Adapter consumed 一致；
- unknown 场景：`appliedSettlements: 0`、budget reserved 1 / consumed 0、
  pendingOperationId 保留；
- FX-06：settleCalls 2、appliedSettlements 1、invoke 1；
- FX-10：corrupt effect 文件内容仍为 `{corrupt`（未被清空/重写）、
  无 invoke、material failed adapter_unavailable。

真实跨进程证据：FX-01..FX-07/FX-09/FX-10 均为 writer crash → 新 recovery
process；FX-08（同 id 不同 settlement）为 durable adapter 单元证据。

## 10.4 E2 — Derived Nested Unknown → Confirmed → Resume

新增：

- three-call Derived Skill `survey_three`（A=oak、B=birch、C=cedar），
  经真实 Registry candidate/validation/trial/publish 发布。
- Durable Adapter：operation entry 记录 `inputs`、`invokeOrdinal`、
  `lookupCount`；`lookupPlan` 按 dispatch ordinal 和 lookup 次数返回
  unknown / known(effectsKnown) / 错误 operationId；`after-result#<n>`
  checkpoint；Recovery 可在同一进程连续执行多次 L4 `start` 并记录每步
  material 快照。

DN 结果：

| ID | 场景 | 结果 |
|---|---|---|
| DN-01 | A 完成、B dispatch 后 crash | PASS：A 不重放；B pending 保留 |
| DN-02 | B 第一次 lookup unknown | PASS：derived unknown；C 未执行 |
| DN-03 | B 第二次 lookup confirmed | PASS：原 call path 更新；未新增 call path |
| DN-04 | confirmed 后恢复 IR | PASS：C 执行；completed |
| DN-05 | B confirmed 但 effectsKnown=false | PASS：B 折叠到原 path；derived 仍 unknown；C 未执行 |
| DN-06 | 后续 effect boundary confirmed | PASS：继续 C；最终 completed |
| DN-07/08 | lookup 返回不匹配 operationId | PASS（合同边界）：L4 拒绝该结果，C 未执行；`getOperationStatus` 只有 operationId，无 fingerprint/identity 入参，fingerprint/identity 的 fail closed 由 Adapter invoke/ledger 与 result.operationId 一致性保证，不把它描述为 lookup 入参校验 |
| DN-09 | B environment 变化 | PASS：stale_environment；C 未执行 |
| DN-10 | B grant 撤销 | PASS：B 可对账，admission 拒绝；C 未执行 |
| DN-11 | B confirmed、Material 保存失败 | PASS：Writer crash → Recovery A settle B 后、Material 写入前 crash → Recovery B 按原 operationId 再次对账、folded B、继续 C；B settleCalls 2、appliedSettlements 1；A/B/C executions 各 1 |
| DN-12 | Recovery 再次启动 | PASS：Writer crash → Recovery A 完成 → 不同 PID 的 Recovery B 重新打开同一目录，原 executionId/materialRef/operationId，不重放；另保留同进程重复 start 的幂等测试（DN-12b） |

关键断言：P6 仅一个 executionId；A/B/C callId/path/operationId 稳定；
A/B/C invoke 各 1；B unknown 时 C 0；confirmed 后 C 1；B 旧 unknown
evidence 被替换；report calls 与 program calls 一致；P6/L4 terminal 一致；
status/result 指向同一 execution。

## 10.5 E4-A — Progress Contract Freeze

冻结三层 progress 身份，不新增第二套 Journal/Ledger：

| 层 | 字段 | Owner | 不得混淆 |
|---|---|---|---|
| Adapter Operation Progress | `operationId`、`sequence`、`eventId`、`occurredAt`、`environmentRevision`、可选 `stage`/`fraction`、`summary` | Adapter | 不是 Operation Result / Observation |
| L4 Skill Progress | `executionId`、`callId`、`path`、`operationSequence`、`operationEventId`、execution `revision` | L4 | 不是 P6 Journal |
| P6 Progress History | `eventId`、`revision`、`occurredAt`、`operationId`、`callId`、`path`、`operationSequence`、`stage?`、`fraction?`、`summary` | P6 Journal | 不是 Session transcript / Important Event |

- `SkillAdapterPort.subscribeOperationProgress?` 为可选、operation-scoped
  订阅；不把 callback 放入 `AdapterOperationRequest`/material/模型参数。
- 旧 Adapter 不实现该可选方法时 L4 正常执行（E4-C 测试覆盖）。
- P6 history 初始上限 32 条；普通 progress 只写 Journal/lastKnown，
  不创建 Notice、不调用 `onNotice`、不启动 Turn。
- Adapter 订阅的已知偏差：L4 在 dispatch 前订阅，因此 Adapter 对
  “尚未创建的 operationId” 接受 pending 订阅；operation 创建后再校验
  admission environment。该偏差记录在 Adapter 迁移台账 §21.4，未把
  pending 订阅伪装成“operation 已存在”。

## 10.6 E4-B — Adapter Operation Progress Source

在独立 Adapter 仓库完成（冻结 worktree，不干扰 B09）：

- 复用 B06 `MinecraftOperationLedger` / `FileOperationStore`，在既有
  operation record 中增加有界 `progress` 子记录；不新建 Progress
  Ledger/Event Store。
- `reportProgress` 只由受信任 Base Implementation 的 invocation context
  使用；Ledger 分配 `sequence`/`eventId`，persist-before-notify；
  terminal 后拒绝并写有界诊断。
- 有界历史默认 32、clamp 到 store 上限 1024；summary/stage 按 UTF-8
  bytes 截断；reader 对重复 eventId、倒退 sequence、非法字段、
  超限 summary fail closed。
- 订阅为 operation-scoped；已知 operation 的 terminal/environment 与当前
  world 不一致时同步拒绝；listener 异常隔离、unsubscribe 幂等。
- 测试 10 个 progress 场景 + 全量 614 pass；Standards/Spec 两轮 review
  的修复项已落实（配置上限、字节上限、迟到诊断、订阅校验、缺失测试）。
- 证据等级：controlled Adapter/B06 ledger，不是真实 Minecraft E4。

## 10.7 E4-C — L4 Progress Association

`packages/execution/src/runtime.ts`：

- `runBaseOperation` 在 invoke 前建立 operation-scoped 订阅，所有
  invoke/throw 路径都 unsubscribe；`shutdown` 清理 revision map。
- 关联：`operationId` 必须等于本次 dispatch 的 ID；`environmentRevision`
  必须等于 Material 环境；`sequence` 严格递增且 `eventId` 去重；
  `fraction` 有限且在 `[0,1]`；终态/迟到事件忽略。
- execution `revision` 是 L4 的 ordering hint；P6 是 durable revision 的
  owner。`applyProgress` 按 `latestRevision + 1` 规范化并只按 eventId
  去重，因此 L4 进程重启导致计数器回退时不会丢失新的 progress。
  L4 的 summary 按 UTF-8 bytes（512）截断。
- progress 不修改 budget、Grant、effect settlement、program counter、
  `ExecutionReport.calls` 或最终结果语义。
- `packages/execution/test/runtime-progress.test.ts`：关联字段、
  stale/duplicate/foreign/environment mismatch/非法 fraction、旧 Adapter、
  throw 后订阅释放，共 4 个测试通过。

## 10.8 E4-D — P6 Progress Persistence / Query / Delivery

`packages/core/src/execution/{types,validation,runtime}.ts` 与
`skill-execution/{port,tools}.ts`：

- `ExternalExecutionEvent.progress` 经 `validateExecutionProgressEvidence`
  校验；只有 `progress` 事件可携带 progress，revision 必须为正整数。
- `applyProgress` 在现有 Journal 上单次 CAS 写入：
  execution/binding 校验、terminal fence、eventId 去重、revision 严格
  递增、append 有界 32 条并维护 `firstRetainedRevision`/`latestRevision`/
  `truncated`；同时更新 `lastKnown.progress`。不创建 Notice、不唤醒。
- 后续 status snapshot 不会擦除 latest progress（`withLatestProgress`）。
- `ExecutionRuntime.getProgress(executionId, access, {cursor, limit})`：
  Session/binding 授权、limit 上限 50、cursor 绑定 execution/history
  revision，history 变化返回 `stale_cursor`；无 progress 的旧记录返回
  空页。
- `createSkillExecutionPort.eventFor` 转发 progress payload；
  `skill__status` 展示 latest progress（不新增 progress Tool）。
- `packages/core/test/execution/progress.test.ts`：持久化/无 Notice、
  duplicate/stale、cap/truncation/cursor、terminal fence、Session
  authorization、file journal reopen、legacy 无 progress 记录、status
  snapshot 保留 latest，共 7 个测试通过。

## 10.9 E4-E — Long-running Acceptance

Harness（controlled，不声称真实 Minecraft E4）：

- File Registry + File P6 Journal + File L4 Material Store + durable Adapter
  operation ledger + `createLiveComposition`（真实
  `createMindRuntimeInst`/L6/L4/P6/P7 组合）+ `skill__execute` 公共入口。
- Derived Skill `liveDerivedDefinition`（两个 Base Call）；阶段由显式
  gate 控制，每个阶段先写/读回一个本地 marker 文件确认后置条件，再报告
  progress；计时器只释放 gate，不直接生成 progress。

| ID | 场景 | 结果 |
|---|---|---|
| LR-01 | 120s 正常完成、Derived、≥2 真实 progress（≥90s 跨度） | PASS：wall-clock ≥120s；8 条 progress；首末跨度 ≥90s；单个 P6 executionId；两个 operationId/callId/path；final completed |
| LR-02 | Progress 持久化与新进程读取 | PASS：关闭 Runtime 后由独立 OS 进程（不同 PID）重新打开 File Journal/material，history items/eventId/latestRevision 与关闭前一致 |
| LR-03 | duplicate/stale progress | PASS（P6 单元）：相同 eventId 不 append 且 `lastIssue=progress_ignored`；新 eventId 的 revision 由 P6 规范化（覆盖 L4 重启回退）；terminal 后 `progress_after_terminal` |
| LR-04 | 多个 Base Call | PASS：3 个 operationId/callId/path，P6 executionId 相同；eventId 不重复 |
| LR-05 | Unknown / effect boundary | PARTIAL：progress 保留 2 条，final unknown/completeness unknown，不因 progress 变 completed；“Recovery 按原 operationId 对账”未与 progress 组合重测，引用既有 DN-01..12 controlled recovery 证据 |
| LR-06 | Truncation/存储 | PASS：35 条 progress → 32 条 bounded history，`truncated=true`，latest 保留；material 不包含 progress 文本；history JSON <64KB |
| LR-07 | Cancel while running | PASS（confirmed-stop 分支）：真实 `skill__cancel` 返回 requested；adapter stage body 观察 abort 并停止后 L4 才 cancelled；terminal 后 history 不追加；status 工具显示 latest progress。Unconfirmed-stop 分支由既有 live cancel 测试覆盖，未与 progress 组合重测 |

证据：`docs/tasks/l6-6-e-lr01-evidence.json`（由
`%TEMP%/ludens-l6-6-e-evidence/e4-e-lr01.json` 压缩提交，命令与
exit code 在内；Node v24.14.1，writer PID 59340；LR-02 reader PID
96164，独立 OS 进程）：

- executionId `exec_c4105511-bdf6-4bf6-a90d-eded5b51cc78`，materialRef
  `mat_bd4c51ef9ec9d070b1af1f1dc567bad8b09f3f58a4b02979dc3554f734e0f936`；
- wall-clock 120316ms，首末 progress 跨度 120036ms；
- 两个 operationId（`root/steps[0]` callId `first`、`root/steps[1]`
  callId `second`），每个 operation sequence 1..4；
- Adapter eventId 为 `<operationId>:<sequence>`，occurredAt 与 P6 记录一致；
- P6 revisions 9、10、11、12、15、16、17、18（第二个 Base Call
  重新 dispatch 使 material version 前进），8 条 items，
  `firstRetainedRevision` 9、`latestRevision` 18、`truncated=false`；
- P6 journal 仅 1 个 executionId，`lastKnown.status=completed`；Adapter
  ledger 两个 operation 均 `completed`、executions 1、invocations 1、
  result status `completed`；final status `completed`；
- `skill__result` 在 terminal 后仍可读取（tool status completed，3197
  content bytes）；material 8303 bytes、P6 journal 5020 bytes、每个
  adapter operation record 约 1366 bytes、progress event 平均 306 /
  最大 307 bytes、writer RSS 约 92MB；
- LR-02 由独立 OS 进程（不同 PID）读取同一 File Journal/material，
  history eventId/latestRevision 与 writer 进程一致。

证据等级：controlled Adapter/B06 ledger + 真实 MindRuntime/L4/P6 组合，
不是真实 Minecraft E4。LR-01 测试时长约 120 秒，属于默认测试套件。

## 10.10 E5 — Lifecycle / Boundedness（本轮已执行部分）

| 项 | 证据 | 结果 |
|---|---|---|
| E5-A 断线/重连/进度缺口 | 新 Runtime + 同 durable ledger/journal 不重放、不重 invoke、不补造 progress；旧 operationId 与 world/env 不变；Adapter 的 sourceEpoch 折叠在 `environmentRevision` 中，L4 对 mismatch 事件直接丢弃（`runtime-progress.test.ts`）；Core `events/source-binding.test.ts` 覆盖 stale epoch/binding | PARTIAL（controlled）：无 replay API，也未写显式 `progress_gap` 标记；未把 epoch 断线/重连合并成单一 live 场景 |
| E5-B Cancel stop confirmation | LR-07 + 既有 cancel requested/confirmed/unknown 测试；completed 不可改写为 cancelled；late progress fenced | PASS（controlled） |
| E5-C Shutdown/admission/ownership | 既有 ownership/admission 测试 + `E5-C`：shutdown 后 adapter progress listener 归零；独立新进程仍可读取原 execution/material | PASS |
| E5-D Queue/backpressure | P6 history 32、Adapter 32/1024；listener 同步投递；P6 每 execution 串行 CAS；未引入无界队列 | PARTIAL（有界）：未实现 progress coalescing/drop 计数与 queue-full 路径（listener 同步投递，无独立队列） |
| E5-E Storage/retention | LR-06 cap/truncation；LR-01 evidence 记录 material/journal/adapter ledger 字节、event bytes 平均/最大、RSS；material 不按 progress 增长；history JSON 有界 | PARTIAL（controlled）：Session transcript 为 in-memory 且未复制 progress；queue high-water mark 未插桩 |

限制：

- 未验证真实 Minecraft Adapter 断线重连、真实 SDK continuation 停止确认、
  两进程并发 shutdown；这些不能由 controlled fixture 冒充。
- 未实现 progress replay API 与 coalescing/drop 诊断计数；
  缺口用“不补造事件 + terminal fence + bounded history”显式表达。

## 10.11 Review / 验证（本轮）

### Ludens code-review

| 轮次 | 轴 | 结果 | 处理 |
|---|---|---|---|
| L-R1 | Standards | FAIL：progress subscribe/unsubscribe 未 failure-isolate，订阅抛出会阻止已 admission 的 dispatch，unsubscribe 抛出会把 completed 变 unknown | subscribe 包 try/catch（视为无 progress 支持）；`releaseProgress` best-effort；新增 throwing subscribe/unsubscribe 测试 |
| L-R2 | Standards | PASS：修复已核实；仅记录 P6 ignored-progress 写放大的非阻塞 judgement（随后已加同 code 跳过去重） | 保留 |
| L-S1 | Spec | FAIL：LR-02 同进程 reopen、LR-05 recovery 未组合、LR-07 unconfirmed 分支、E5-A gap 标记、E5-C 新进程读取、E5-E 测量缺失、adapter test 数 | 增加独立进程 reader；LR-05/E5-A/E5-D/E5-E 降为 PARTIAL；E5-C 增加新进程读取；evidence 增加 result paging/文件字节/RSS/event bytes；adapter 9/9 |
| L-S2 | Spec | PASS：证据 ID 与最终 evidence 一致，无剩余 overclaim | 保留 |
| L-D1 | codebase-design | PASS：三层单 owner、optional seam、getProgress deep module；非阻塞 bounded seenProgress（已改为 64 条窗口）、ignored-count、signal 位置 | 保留其余 nit |
| A-R1 | Adapter Standards | FAIL：配置上限与 reader cap 不一致 | 共享常量 + clamp；字节截断；reader 校验；迟到诊断；订阅校验；补测试 |
| A-R2 | Adapter Standards | PASS（nits：terminal CAS retry、LRU、import 顺序、重复读） | 3 次 CAS 重试 + transient 测试；move-to-end；import 排序；复用 record |
| A-S1 | Adapter Spec | FAIL：缺 dedupe/env mismatch/reporter 伪造/订阅校验/迟到诊断测试 | 补 9 个 test block 与订阅校验 |
| A-S2 | Adapter Spec | PASS（nits：version-file 写放大、fresh-process terminal 订阅、epoch 专项） | 记录为 limitation |

### 验证（本轮实测）

- `npm run typecheck --workspaces`：4/4 PASS。
- `npm test --workspaces`：capabilities 251、cognitive-resources 260、
  core 1905、execution 154；全部 0 fail（core 含 120s LR-01）。
- `packages/execution` coverage：`runtime.ts` 99.87% line / 97.16% branch /
  100% function（未覆盖 1326-1328：>64 条重复 eventId 的淘汰分支）。
- P6 `packages/core/src/execution/runtime.ts` coverage：99.35% line /
  95.33% branch / 100% function；`validation.ts` 99.55% line / 97.54%
  branch / 100% function（未覆盖为既有 defensive/原子写失败分支）。
- Adapter：typecheck 0 error；621 pass；build/pack/consumer PASS；
  `operation-progress.test.ts` 15/15。

### 提交

- `a6d707f` `feat(execution): associate adapter operation progress with
  skill calls`（5 files）
- `d467ece` `feat(core): persist bounded execution progress history`
  （9 files）
- `d55f6da` `test(core): add long-running progress acceptance`（3 files）
- `057e343` `fix(execution): bound progress summaries and release
  revision state`
- `b925bde` `fix(core): own progress revision and share progress bounds`
- Adapter `67855c6` 主实现；`1c86887` closed fence/writer validation；
  `8a6fe05` per-invocation token fence；`7b7220e`/`9e3987a` 文档。
- 证据文件 `docs/tasks/l6-6-e-lr01-evidence.json` 随文档提交。
- 文档提交：以 `git log` 为准（本轮文档最后单独提交）。

### 最终 HEAD 验证

- 代码 HEAD：`b925bde`（迟到复核修复后；文档提交不改代码）。
- `npm run typecheck --workspaces`：4/4 PASS。
- `npm test --workspaces`：capabilities 251、cognitive-resources 260、
  core 1905、execution 154；0 fail。
- Adapter 代码 `67855c6` + `1c86887` + `8a6fe05`，文档 `7b7220e` +
  `9e3987a`：typecheck 0 error、621 pass、build/pack/consumer PASS。

### 迟到 Review/复核发现（已修复）

首轮 fork 复核之外，早期 subagent 的完整报告随后送达，发现并修复了以下
真实问题：

- **P6 summary 上限不一致**：evidence 接受到 2000 chars，而写入的
  history 只接受 1024，导致合法事件 CAS 失败并丢 progress。已统一为
  `EXECUTION_LIMITS.maxProgressSummaryLength=1024`，stage 上限统一为
  128；新增 1024/1500 边界测试。
- **重启 revision 声明错误**：L4 的 `material.version+1` floor 无法保证
  高于 P6 `latestRevision`。已改为 P6 拥有 durable revision
  （`latestRevision+1` 规范化，eventId 去重），并更新测试与文档。
- **L4 summary 字节上限**：由 UTF-16 500 chars 改为 UTF-8 512 bytes，
  增加 emoji 边界测试。
- **L4 `progressRevisions` 泄漏**：execution 结束（task finally）时删除。
- **Adapter throw 后迟到 progress**：persisted phase 仍为 dispatching，
  旧实现会接受；改为 per-invocation token fence（retry 安装新 token，
  旧 reporter 被拒绝并写诊断），补 budget-retry 与 cross-invocation 测试。
- **Adapter writer 输入/上限**：stage 类型、occurredAt 有限性、summary
  最小 4 bytes、limit>1024 clamp、writer 字节截断与 reopen 测试。
- **Adapter 构建**：用已提交 Ludens 合同重新生成 overlay artifacts，
  build/pack/consumer 再次验证通过。
- **证据**：LR-01 增加 P6 `lastKnown.status=completed` 与 Adapter
  ledger result status 断言；evidence JSON 复制到
  `docs/tasks/l6-6-e-lr01-evidence.json`。

仍保留的 judgement：`getProgress` 作为公共 `ExecutionRuntime` 方法
（spec §6.5 允许，用户已授权按推荐方向继续）；Adapter 每事件一个
version file 的写放大；E5-A/D/E 的 replay/coalescing/HWM 缺口。

复发复核：

- Standards（修复后）：PASS — 共享 summary/stage 上限、P6 durable
  revision 归一、L4 summary bytes、progressRevisions 清理、Adapter
  closed fence/writer 校验与 evidence JSON 均已核实。
- Spec（修复后）：PASS — P6 revision 归一、共享 caps、evidence JSON
  （提交时加入）、E5 partial 与 getProgress 范围说明均核实；唯一 note
  是把 spec 字面的“revision 必须大于当前”替换为 P6-owned normalization
  的 restart-correctness 偏差，已在 §10.7/§10.8 记录。
- Adapter Standards/Spec（token fence 修复后）：PASS — per-invocation
  token 允许 retry 重新报告，旧 reporter 被拒绝并写诊断；budget-retry
  与 cross-invocation 测试通过（621 tests）。
- Design（修复后）：PASS — 单一 durable revision authority、共享 caps、
  eventId 文档、progressRevisions 清理、seam 合同说明均已核实；额外把
  snapshot progress summary 也对齐到 1024，并在 contract 中记录 L4 的
  512-byte transport bound。

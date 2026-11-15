# MindRuntime Finalization --- F1 总任务记录

| 项目 | 内容 |
|---|---|
| 批次 | F1 --- Core Audit & Module Finalization |
| 状态 | Completed |
| 分支 | `dev/mind-runtime` |
| 基线 | `e091e11` |
| 日期 | 2026-11-15 |
| 范围 | P0–P8 模块级审计、修复、测试与文档收尾；不包含 `MindRuntimeInst` 组合 |
| 详细工作记录 | `ops/mind-runtime/mind-runtime-finalization-f1-core-audit-module-finalization.md`（本地工作稿，`ops/` 被 git 忽略） |
| 设计与契约 | `docs/adr/0001`–`0010`；`docs/tasks/p4`–`p8`；`docs/tasks/p8-operation-manual.md` |

## 1. 背景与范围

F1 的目标不是组合 MindRuntime，而是确认 P0–P8 各模块在组合前
**独立稳定、契约一致、可安全组合**。F1 只修复有证据的模块内缺陷、
契约不一致、边界违规和文档缺口；不实现 `MindRuntimeInst`、真实游戏
Adapter、真实 Knowledge/Memory Provider、语义上下文蒸馏、动态 Tool
视图或任何 F2+ 组合逻辑。

## 2. 工作包与提交

| 工作包 | 结果 | 主要修复/结论 | 提交 | Review |
|---|---|---|---|---|
| F1.1 Protocol & Provider | Complete | tool-role `toolCalls`、ToolCall 形状、非字符串 wire `arguments`；统一 `readToolCallShape` | `121a8a6` | 2 轮 PASS |
| F1.2 Session Manager | Complete | checkpoint 文件名身份、diagnose 重复错误、深度 checkpoint 校验 | `c0d63d2` | 3 轮 PASS |
| F1.3 Tool System | Complete | 拒绝重复 Tool Call ID；复用 ToolCall shape reader | `6874aa3` | 1 轮 PASS |
| F1.4 AgentLoop | Complete | 取消优先于 `task_report` completion | `e8ad7ac` | 2 轮 PASS |
| F1.5 Context Engine | Complete | buildRequest 校验 trigger，避免原始 TypeError | `489424c` | 1 轮 PASS |
| F1.6 Reasoning Manager | Complete | 审计无生产缺陷；固定重启后 Pending 丢失语义 | `6fc2034` | 3 轮 PASS |
| F1.7 Event Manager | Complete | 合并条目丢弃时报告完整历史；拒绝无 unsubscribe 的 source | `fbe3d9c` | 1 轮 PASS |
| F1.8 Execution Runtime | Complete | rejected pending 集合、prepared 取消释放、getStatus Port 对账、拒绝后事件 | `e9d8469` | 3 轮 PASS |
| F1.9 External Resources | Complete | 字节预算裁剪后的引用不得泄漏 | `d7e0a9d` | 2 轮 PASS |
| F1.10 Hooks/Subagents/Metrics | Complete | 审计无生产缺陷；A/B 证据成立，C1/C2 未验证 | 无 diff | N/A（无 diff） |
| F1 最终聚合清理 | Complete | 统一 `isExecutionClosed`、close guard 独立 pending 事实、pre-dispatch cancelled 证据、文档同步 | `ecd6edf` | 3 轮 PASS |
| R1 Resource Reference | Complete | 查询引用按 P3/P7 文档级关联，不再仅按 Provider | `3399d61` | 1 轮 PASS |
| R2 Execution Concurrency | Complete | 旧 status 查询失败不再覆盖更新的 Journal 事实 | `5260011` | 3 轮 PASS |

## 3. Final Review 处理结果

### A1 / R1 --- Resource Reference

- 规则与 P3 `usedDocumentRefs`、P7 引用契约一致：仅当保留 Entry 满足
  `entry.source === reference.source && entry.sourceId === reference.documentId`，
  或 `entry.references` 明确包含该 `documentId` 时保留 Reference。
- 初始分页与每次预算裁剪共用同一个 `recomputeReferences()`；
  `accepted` 为空时引用自然为空。
- 同一 Provider 多文档、关联文档、共享引用、跨 Provider 裁剪均有专项测试。
- 旧 subagent fixture 通过补 `sourceId` 建立真实关联，未放宽规则。
- 提交：`3399d61`。

### A2 / R2 --- Execution Concurrency

- `getStatus` 在查询 Port 前捕获 Journal `version`；查询失败或返回
  `unknown` 时，在 execution lock 内重读 Journal。
- 仅当 `current.version === startedVersion` 且当前不是终态时，写入
  `knowledge: "unknown"` 与诊断；若期间已有更新事实，保留最新状态且
  不写旧诊断。终态永不被降级。
- `applySnapshot` 继续用 revision 排序与 CAS；旧 revision 返回不会覆盖
  新事实。
- Promise Gate 测试覆盖：Q1 失败晚于 Q2 成功、Q1 `unknown` 晚于 Q2
  成功、Q1 旧 revision 晚于 Q2 新 revision；另外覆盖 Journal 读取失败、
  记录缺失、CAS 失败、stale 重读失败和 Registry cache 失败。
- 提交：`5260011`。

### A3 --- P8 审计证据

P8 模块级证据已存在于：

- `docs/adr/0010-p8-hooks-subagents-observability.md`
- `docs/tasks/p8-hooks-subagents.md`
- `docs/tasks/p8-operation-manual.md`

结论：Hooks、Subagents、Metrics、Research 的模块级契约可作为 F1
审计依据；A/B 级验证成立，但真实应用入口、真实模型自主研究质量、
生产凭据/计量与部署事件及时性（C1/C2）仍未验证，不得宣称生产可用。

### A4 / R3 --- 文档闭环

- 本文件是受版本控制的 F1 总任务记录。
- `docs/tasks/p4-finalization.md` 的 "待开始：最终 Review 与提交"
  已校正为已完成，并引用实际提交 `845661b`。
- ADR 0008 的 F1 更新指向本文件，覆盖率与行为描述与实现一致。

## 4. 验证

执行命令（`packages/core`）：

```bash
npx tsc --noEmit
node --test "test/**/*.test.ts"
```

结果：

- Typecheck：通过。
- 全量测试：**1224 pass / 0 fail**。
- `git diff --check`：干净。
- 覆盖率（全量套件）：`execution/runtime.ts` 99.95% line / 96.64%
  branch / 100% functions；唯一未覆盖行为 pre-existing 的
  `handlePortEvent` retry-exhaust fallback（line 731）。
- 聚焦覆盖率（extensions）：`extensions/resources.ts` 99.45% line /
  99.16% branch / 98.89% functions。
- 所有产生 diff 的工作包均执行 `code-review` skill 的 Standards + Spec
  双轴审核；F1.10 为纯审计批次、无 diff，不适用。最终聚合与 R2 经过
  review → fix → re-review 至 PASS；R1 单轮 PASS。逐批次轮次与证据见
  工作记录 §12。

## 5. 已接受限制

- 本仓库没有生产组合层；`MindRuntimeInst`、Pending 消费、Event→Run、
  Notice→P5、生命周期守卫与 Session 关闭清理属于 F2/F3。
- P0.5 流式 Provider 未实现；AgentLoop 使用非流式 `generate`。
- P4 Pending Store 默认内存实现，重启丢失；当前模式由 P1 持久化。
- P6 默认 Journal 为内存；文件后端为单进程本地后端，不承诺跨进程
  exactly-once。prepared 记录需要显式取消或新的授权。
- P8 C1/C2 未验证；脚本化模型结果不代表真实模型质量。
- P7 引用关联以 Provider 命名空间为边界；跨 Provider 关联不属于
  Provider 所有权规则。
- 语义检索、Context Distillation、Working Context、Progressive
  Disclosure、动态 Tool 视图、Tool Result 裁剪、Cognitive
  Orchestration、L6 Skill 生命周期与具体 L5 Provider 均为后续工作。

## 6. F2 前置条件

F2 构建 `MindRuntimeInst` 时必须：

1. 在任何 Run 前读取 P4 当前模式、消费 Pending、完成最终 Profile 决策，
   并保持当前 Run 配置固定。
2. 将 `EventManager` 唤醒接到单一 Run 入口，不建立第二套 Run 状态机。
3. 将 P6 Notice 经 receipt barrier 接入 P5 Observation/Wakeup；在每次
   suspend/close 调用 close guard。
4. 在 Session 关闭时调用 `clearSessionState` / `clearRateLimitState`。
5. 用生产 `ExtensionLifecycleGuard` 覆盖整个 Run/Build 窗口，并注册
   Adapter 的 Resource/Event/Execution 端口。
6. 由组合层决定 Tool 注册与权限策略（含 subagent 与 reasoning request
   tools）。
7. 接入真实 Provider 凭据/计量，并单独验证真实模型研究/报告质量。

## 7. 提交索引

```text
e091e11  docs(p8): record adr operation manual and acceptance  (F1 baseline)
121a8a6  fix(protocol): align tool call contract with session validation
c0d63d2  fix(session): enforce checkpoint identity and diagnostic fidelity
6874aa3  fix(tools): reject duplicate tool call ids and share call shape reader
e8ad7ac  fix(agent): let cancellation win over task report completion
489424c  fix(context): validate build trigger at the request boundary
6fc2034  test(reasoning): pin pending request loss across manager recreation
fbe3d9c  fix(events): report dropped coalesced history and reject bad sources
e9d8469  fix(execution): reconcile status, release prepared cancels, trim pending set
d7e0a9d  fix(resources): bind byte-budget references to accepted entries
ecd6edf  fix(execution): unify closed-state semantics and document reconciliation
3399d61  fix(resources): link query references to accepted documents
5260011  fix(execution): prevent stale status queries from downgrading newer facts
```

注：`e1aa5e7 docs(lips): add lip process and canonical language convention`
是同一分支上的 LIP 文档提交，与 F1 范围无关；它位于提交区间内，但未
纳入本记录。

F1 到此关闭。F2 不得重新设计上述模块契约，除非组合测试暴露具体缺陷。

# F0 Differential Security Review

- 评审范围：`b6dc344..5324363`，仅 `packages/core/src/runtime/`
- 评审策略：DEEP（2 个文件，+232 / −2）
- 日期：2026-11-19
- 评审者：differential-review skill（Trail of Bits）
- 关联：[f0-merge-record.md](f0-merge-record.md)、[F0-execution-tracker.md](../../../integration/F0-execution-tracker.md)

---

## 1. Executive Summary

| Severity | Count |
|---|---|
| 🔴 CRITICAL | 0 |
| 🟠 HIGH | 0 |
| 🟡 MEDIUM | 0 |
| 🟢 LOW | 3 |
| ℹ️ INFO | 2 |

**Overall Risk:** LOW
**Recommendation:** APPROVE

**Key Metrics:**
- Files analyzed: 2/2（100% of consolidation-introduced diff）
- Test coverage gaps: 8 validation/error branches untested
- High blast radius changes: 0
- Security regressions detected: 0

本次合并引入的代码是唤醒 Run 观察、延迟事件处理与操作员控制 API。未发现可被外部输入利用的认证绕过、越权、注入或资源耗尽问题。3 项 LOW 均为健壮性/契约一致性问题。

---

## 2. What Changed

**Commit Range:** `b6dc344..5324363`（`dev/cognitive-resources` + `dev/minecraft-adapter` 的合并引入面）

| File | +Lines | −Lines | Risk | Blast Radius |
|---|---|---|---|---|
| `packages/core/src/runtime/runtime.ts` | 175 | 2 | MEDIUM | LOW |
| `packages/core/src/runtime/types.ts` | 59 | 0 | LOW（类型） | — |

**Total:** +232, −2 across 2 files.

`packages/core/src/execution/` 在该区间内**无变更**：其改动来自第一父 `dev/cability-system`，由该分支自身的 L6 证据覆盖。本报告因此聚焦合并实际引入的 runtime 面（见 §8 限制）。

提交来源：
- `3041137 feat(runtime): observe wakeup runs and process deferred events`
- `25c1e48 feat(reasoning): let operators select the next run mode`
- `9934a06 test(runtime): cover deferred event coalescing`
- `20b06f9 feat(core): wire spatial cognition through p3 and p7`（spatial 端口）

---

## 3. Critical Findings

无 CRITICAL / HIGH / MEDIUM 发现。

---

## 4. Low & Informational Findings

### 🟢 LOW: 新控制面 API 的校验/错误分支无测试

**File**: `runtime.ts:5486-5562`
**Risk**: LOW（输入来自受信控制面）
**Test Coverage**: PARTIAL

新 API 的正常路径已被 `packages/core/test/runtime/event.test.ts` 覆盖（观察者 accept/finish、observer 失败上报、`interruptRun`、`getPendingEventCount`/`processPendingEvents`、`setNextRunMode`）。以下分支在基线覆盖率报告中未覆盖：

| Function | Uncovered lines | Branch |
|---|---|---|
| `processPendingEvents` | 5495-5496, 5498-5499 | `runBusy`、`sessionChanging` |
| `getPendingEventCount` | 5512-5513 | `sessionNotFound` |
| `interruptRun` | 5526-5527, 5529-5532 | 空 `runId`、空 `reason` |
| `setNextRunMode` | 5545-5546, 5548-5551, 5554-5555 | 非法 mode、空 reason、`sessionNotFound` |

**Impact**: 校验逻辑若回退不会被测试发现；未发现可利用路径。
**Recommendation**: 增加表驱动负向测试，覆盖上述分支（与 AGENTS §7 的负面测试要求一致）。

### 🟢 LOW: `getPendingEventCount` 在 shutdown 后无明确定义

**File**: `runtime.ts:5505-5515`；`events/event-manager.ts:650-659`
**Risk**: LOW
**Test Coverage**: PARTIAL

`processPendingEvents`、`interruptRun`、`setNextRunMode` 都调用 `assertNotShutdown()`，而 `getPendingEventCount` 没有。`event-manager.pendingCount` 也不调用 `assertNotDisposed`；`dispose()` 只清空 rate state（`653-659`），队列仍保留。因此 shutdown 后仍会返回一个计数，与其他 API 的“已关闭”语义不一致。

**Impact**: 仅可能返回关闭后的陈旧计数，无内存或权限影响。
**Recommendation**: 二选一并写入注释——增加 `assertNotShutdown()`，或像 `getSessionStatus`（`5587-5593`）一样声明为 shutdown 后仍可用的只读检查。

### 🟢 LOW: 唤醒观察者的顺序/活性契约未定义

**File**: `runtime.ts:3152-3164`（accepted，fire-and-forget）、`3173-3208`（finished，await）
**Risk**: LOW
**Test Coverage**: YES（正常与抛错路径）

`onWakeupRunAccepted` 故意不等待以避免 Session 锁重入死锁；`onWakeupRunFinished` 在完成回调中 await。后果：
1. 慢速异步 accepted 观察者可能晚于 finished 观察者完成，观察者看到的顺序不是保证的。
2. 永不 resolve 的 finished 观察者会延迟 `rejectAccepted` 防御分支（`3189-3194`、`3209-3213`）。当前控制流下该分支不可达：`startRun` 在 `loop.run` 之前 await `onRunAccepted`（`5371-5384`），acceptance 必然先结算，因此**当前不构成挂起**；但这是契约变化后会暴露的脆弱点。

**Impact**: 可观测性顺序问题；当前无可达的拒绝路径挂起。
**Recommendation**: 在 `types.ts` 中明确不保证 observer 顺序；或在调用 finished 观察者之前先执行 acceptance 防御分支，并考虑观察者超时。

### ℹ️ INFO: 观察者回调类型比实际调用更窄

`notifyWakeupObserver`（`3079-3105`）的回调参数类型仅为 `WakeupRunFinishObservation`，但 accepted 路径传入 `WakeupRunObservation`（`3155-3162`）。由于 `result?`/`error?` 为可选字段，类型上可赋值且运行无误，但阅读上误导。建议用泛型或基类型联合。

### ℹ️ INFO: spatial 端口来源优先级会静默丢弃 caller 端口

`mergeContextPorts`（`1519-1543`）按 `adapter.spatial ?? caller.spatial` 选择（`1532`），符合 ADR 0020「同一来源只接一条」。若适配器提供了 `spatial`，调用方端口被静默忽略，无告警。属既定设计，无安全影响；如需要可在组合层记录来源决策。

---

## 5. Test Coverage Analysis

- 合并引入的正常路径：**已覆盖**（`event.test.ts` 新增 279 行）。
- 负向/边界分支：**8 个未覆盖**（见 §4）。
- 未发现“新增函数完全无测试”的情况。
- 覆盖率（core 全量基线）：line 83.72%、branch 87.39%、funcs 85.71%；`runtime.ts`：line 96.47%、branch 93.71%、funcs 91.10%（基线批次 2）。

**Risk Assessment:** 无 HIGH 风险函数缺测试；建议补齐负向用例，不阻塞合并。

---

## 6. Blast Radius Analysis

| Change | Internal callers | Public surface | Priority |
|---|---|---|---|
| `notifyWakeupObserver` | 3 | no | LOW |
| `mergeContextPorts` | 1（`runtime.ts:2225`） | no | LOW |
| `processPendingEvents` | 0 | yes | MEDIUM surface |
| `getPendingEventCount` | 0 | yes | LOW |
| `interruptRun` | 0 | yes | MEDIUM（可中止 Run） |
| `setNextRunMode` | 0 | yes | MEDIUM（改模式） |
| spatial 端口 | 1（组合） | no | LOW |

新控制面 API 仅由嵌入方调用，仓库内无其他调用者；`interruptRun` 通过 `activeRun` 的 session+run 双匹配或 `sessions.getRun(sessionId, runId)` 校验，未发现跨 Session 中止路径（`3541-3565`）。

---

## 7. Historical Context

- 删除行仅两处箭头函数签名（`() => {`、`(error) => {`），无安全校验被删除。
- `git log -S` 未发现“先移除安全逻辑、后被重新加入”的回归模式。
- 唤醒观察/延迟事件/操作员模式均为新增功能（`3041137`、`25c1e48`），无 CVE/安全修复历史。

---

## 8. Analysis Methodology

**Strategy:** DEEP（SMALL diff，2 files）

**Analysis Scope:**
- Consolidation-introduced files: 2/2（100%）
- `packages/core/src/execution/`: 该区间 0 变更
- 已读周边调用路径：`startRun`、`interruptPort`、`wakeupStartTurn`、`mergeContextPorts`、`notifyWakeupObserver`、`EventManager.pendingCount`

**Techniques:**
- `git diff` 逐段阅读，含前后版本对照
- `git blame` / `git log` 检查删除与回归
- 调用者计数（blast radius）
- 负向分支覆盖率核对（`--experimental-test-coverage` 报告）
- 微对抗分析：跨 Session 中止、观察者抛错/挂起、shutdown 后读取、适配器端口遮蔽

**Limitations:**
- 第一父 `dev/cability-system` 的 execution/progress-ingress 代码不是合并引入面，未在本报告中重审；其安全边界由该分支自身评审记录覆盖。
- 未做动态模糊测试或并发压力测试；结论基于静态分析与现有测试套件。
- 控制面调用方被视为受信主体；未评估上层是否对多租户做了授权。

**Confidence:** HIGH for the analyzed consolidation diff; MEDIUM for system-wide security posture.

---

## 9. Recommendations

### Immediate (Blocking)
- 无。

### Before Production
- [ ] 为 4 个新 API 的校验/错误分支补表驱动负向测试。
- [ ] 明确 `getPendingEventCount` 的 shutdown 后语义（加断言或写注释）。
- [ ] 在 `types.ts` 记录唤醒 observer 不保证顺序；必要时调整防御分支顺序。

### Technical Debt
- [ ] 统一观察者回调类型（基类型/泛型）。
- [ ] 记录 spatial 端口来源选择，便于诊断遮蔽问题。

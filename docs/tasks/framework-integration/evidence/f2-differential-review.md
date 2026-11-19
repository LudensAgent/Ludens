# F2 Differential Security Review

- 评审范围：`0baa7ba..624736a`（F2 批次 1–5 与验收补充），重点
  `packages/composition/src/packages/` 与
  `packages/composition/src/session-runtime.ts`
- 评审策略：FOCUSED（6 个提交；9 个源文件 + 测试）
- 日期：2026-11-20
- 评审者：differential-review skill
- 关联：[F2-execution-tracker.md](../../../integration/F2-execution-tracker.md)、
  [ADR 0029](../../../adr/0029-application-composition-and-adapter-module.md)

---

## 1. Executive Summary

| Severity | Count |
|---|---|
| 🔴 CRITICAL | 0 |
| 🟠 HIGH | 0 |
| 🟡 MEDIUM | 1 |
| 🟢 LOW | 3 |
| ℹ️ INFO | 5 |

**Overall Risk:** LOW（信任边界是部署方静态链接的 builtin 代码与本地包数据；
没有远程未认证输入）
**Recommendation:** APPROVE（MEDIUM 为 v1 已知残余风险，需 F3/F4 接线时处理）

**Key Metrics:**
- Files analyzed: 9/9 源文件（100%），测试按需
- Test coverage gaps: `lifecycle` / `catalog` / `admission-gate` /
  `serialize` 行覆盖 100%；`loader` 99.23%（词法逃逸防御分支）、
  `state-store` 96.05%（I/O 失败分支，需故障注入）；`session-runtime`
  保留 F1 已记录的 observer/防御分支
- High blast radius changes: 0（全部为新增 API；现有调用方只有测试与示例）
- Security regressions detected: 0（没有移除既有安全检查）

## 2. What Changed

| 文件 | 风险 | 说明 |
|---|---|---|
| `src/packages/manifest.ts` | MEDIUM | 结构/路径/身份校验 |
| `src/packages/digest.ts` | MEDIUM | 模块与 manifest digest |
| `src/packages/loader.ts` | HIGH | 九项预校验、integrity、路径安全 |
| `src/packages/catalog.ts` | HIGH | 可信运行时判定、upgrade 标记 |
| `src/packages/state-store.ts` | HIGH | 持久化、原子写、CAS、损坏处理 |
| `src/packages/admission-gate.ts` | MEDIUM | 排空/关闭闸门 |
| `src/packages/lifecycle.ts` | HIGH | 安装/启用/停用/卸载、L6、allowlist |
| `src/session-runtime.ts` | HIGH | 激活复核与作用域派生 |
| `test/*` | LOW | 347 个测试 |

## 3. Findings

### 🟡 MEDIUM: 激活复核与 Session 创建之间的竞态（残余，v1 接受）

**File**: `packages/composition/src/session-runtime.ts:400`（复核）与
`:664`（`createSession`）
**Commit**: `654e7fb`
**Blast Radius**: 1 个调用点（组合层的 Session 创建）
**Test Coverage**: 行为已覆盖；并发窗口未覆盖

**Description**:
`resolveActivation` 在创建 Session 前复核 enabled / allowlist / catalog
digest；随后构造 Runtime 并调用 `createSession`。二者与 lifecycle 的
`disable` / `uninstall` 不在同一个串行队列中。若操作者在复核之后、创建
之前停用包，新 Session 仍会按复核时的作用域被创建。

**Attack Scenario**:
1. 操作者 A 的进程调用 `createSessionRuntime`，复核通过；
2. 操作者 B 同时调用 `disable`（或 `uninstall`）；
3. A 的 `createSession` 在 B 之后完成，得到一个“停用后新建”的 Session。

**Why this is accepted for v1**:
- 触发者只能是可信操作者的并发动作，模型/适配器/包数据无法调用
  lifecycle；
- 单进程单写入者（D6），且 `disable` 的语义是“新 Session 不可选该包”，
  该窗口不授予任何额外 grant，也不执行新动作；
- 复核仍然 fail closed，且 lease 在拒绝路径上释放。

**Recommendation**:
F3/F4 把 Session 创建放进 lifecycle 的串行/闸门路径（例如
`lifecycle.activate(input, fn)` 持有激活租约），或在控制面层串行化
“创建 Session”与“停用/卸载”操作。记录于 F2 tracker §7.8。

### 🟢 LOW: Loader 的 trusted-module 谓词默认信任调用方

**File**: `packages/composition/src/packages/loader.ts:681`
**Commit**: `3525d6c`
**Description**: `createPackageLoader()` 未提供 `isTrustedModule` 时默认返回
true。`createPackageLifecycle` 总是注入 catalog 判定，T4 激活还会再次
复核；但直接使用 Loader 的库调用方会得到 fail-open 的信任检查。
**Recommendation**: 若未来出现第二个直接调用方，要求显式谓词或提供
`createUntrustedPackageLoader()`；当前作为组合层内部 seam 记录。

### 🟢 LOW: integrity 校验与后续解析之间的二次读取

**File**: `packages/composition/src/packages/loader.ts:340,365,402,516`
**Commit**: `3525d6c`
**Description**: `verifyIntegrity` 先读取并校验所有被引用文件，随后
`knowledgePlan` / `contractPlan` / `baseSkillPlan` 再次读取同一文件解析。
若本地攻击者在两次读取之间替换文件，解析会使用未校验的内容。
**Threat model**: 需要对部署包目录的本地写权限，等价于部署完整性已被
破坏；digest 只用于发现变更，不是签名。
**Recommendation**: 在未来把“读取字节 + 校验 + 解析”合并为一次读取并复用
（较小的重构），或对包目录做只读挂载。

### 🟢 LOW: 资产大小/嵌套深度没有上限

**File**: `packages/composition/src/packages/loader.ts`（整文件读取）、
`manifest.ts`（`gameSpecific` 已有 64 KiB 上限）
**Description**: 除 `gameSpecific` 外，manifest/知识/合同文件没有显式大小
上限；跨包 contract 比较会对 schema 做递归 canonicalization，极深嵌套
可能造成栈/内存压力。
**Threat model**: 部署方自行选择并安装的本地包，属于自伤面，不是远程
输入。
**Recommendation**: 若未来支持外部包，再加入大小与深度上限；当前记录为
已知边界。

### ℹ️ INFO

1. **Digest 不是签名**：`moduleDigest` / `manifestDigest` 只用于发现变更，
   文档与代码注释一致（L3-B §6.3）。
2. **持久化原型污染已修复**：`packages.json` 的 package key 必须是合法
   `packageId`，`__proto__` / 非法 key 以 `state_corrupt` fail closed
   （`state-store.ts:327`，测试覆盖）。
3. **安装/启用不会授予执行或启动工作**：lifecycle 不依赖 grant，也不导入
   Runtime；测试断言 sessions 目录与 pending journal 为空。
4. **路径与符号链接逃逸**：manifest 路径模式 + resolve/realpath 双重检查，
   Windows 符号链接测试覆盖（权限不足时 skip）。
5. **TOCTOU digest 复核**：`resolveActivation` 比较记录、allowlist 与
   catalog 的版本/adapterId/runtimeVersion/两个 digest；变化时拒绝。

## 4. Test Coverage Analysis

- `catalog` / `admission-gate` / `lifecycle` / `serialize`：行覆盖 100%。
- `loader`：99.23%（未覆盖 224-229，`assertPackagePath` 之后的词法逃逸
  防御分支；函数 97.56% 含一个 V8 合并的匿名模块记录）。
- `state-store`：96.05%（未覆盖 389-395、402-409、411-417，写/rename
  失败与非 Windows 目录 fsync 分支）。
- `session-runtime`：97.15/92.78/86.21；未覆盖行是 F1 已记录的
  observer/防御分支，不是 T4 新增代码。
- 新增激活路径由
  `packages-session-visibility.test.ts` 的 11 个用例覆盖（含真实
  install/enable/disable/uninstall/reinstall 链路）。

## 5. Blast Radius Analysis

| API | 调用方 | 风险 |
|---|---|---|
| `createPackageLoader` | 测试、lifecycle | LOW |
| `createAdapterCatalog` | 测试、lifecycle、示例/T4 | LOW |
| `createPackageStateStore` | 测试、lifecycle | LOW |
| `createPackageLifecycle` | 测试、示例、T4 | LOW |
| `createSessionRuntime.packages` | T4 调用方（当前测试） | MEDIUM（见上） |

没有既有安全代码被删除或弱化；没有外部调用方。

## 6. Historical Context

- 未发现被移除的鉴权/校验代码。
- F1 已冻结的 `GameAdapterModule` 合同与 lease 引用计数未被修改。
- F2 过程中发现的 `__proto__` 持久化问题在同一批判审中修复，并保留回归
  测试。

## 7. Recommendations

### Immediate (Blocking)
- 无。

### Before Production (Tracking)
- [ ] F3/F4 串行化“创建 Session”与“停用/卸载”，关闭激活竞态窗口。
- [ ] 评估把包资产读取与 integrity 校验合并为一次读取。

### Technical Debt
- [ ] 若支持外部包，增加资产大小/深度上限与签名方案（需新 ADR）。
- [ ] 考虑要求 Loader 直接调用方显式提供 trusted-module 谓词。

## 8. Analysis Methodology

**Strategy:** FOCUSED（6 提交，9 个源文件）

**Analysis Scope:**
- Source: 9/9（100%）
- Tests: 347 个用例的覆盖报告
- Specs: L3-E §2–§3、§8；L3-B §3–§7；ADR 0029

**Techniques:** 逐文件 diff 审查、调用路径追踪、故障注入用例核对、
git log 检查（无安全代码移除）、内联攻击者建模（本地包数据与并发操作者）。

**Limitations:** 未对替代 Knowledge/Memory Provider 的实现做独立审计；
未做 fuzzing；并发竞态为代码推理而非压测复现。

**Confidence:** HIGH（信任边界内的静态检查与拒绝路径）；MEDIUM（并发窗口）。

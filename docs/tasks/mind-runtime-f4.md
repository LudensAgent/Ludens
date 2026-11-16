# MindRuntime F4 — Tool & Skill Disclosure Implementation Record

> Status: Completed (F4.1–F4.6 implemented and reviewed; see §9-§10)
> Branch: `dev/mind-runtime`
> Implementation baseline: `2bf2106` (after F3-R1/R2 close-out commits `a873b9f`, `2bf2106`)
> Source plan: `ops/mind-runtime/ludens-mindruntime-f4-tool-disclosure-development-zh.md`
> Code identifiers, comments, and model-visible contracts follow the repository
> language rules (English); this record is written in Chinese for the operator.

## 1. 本轮要解决的问题

F4 之前，每个 Session 的模型请求直接使用当前注册表的全部可用工具定义。
能力总量增长时，默认请求会随完整 Schema 线性膨胀；同时缺少一个受控入口，
让 Agent 自行发现、阅读和启用系统能力。

F4 要解决的是"系统能力如何可见与被使用"，不是替 Agent 决定游戏目标或策略：

```text
discover（有界目录）→ read（按需文档）→ load/unload（Run 内可见性）
→ 下一次 Model Call 获得有界 Schema + quickGuide
→ ModelRequest 与 Dispatcher 共享同一个不可变可见快照
```

## 2. 根因与边界

| 问题 | 根因 | F4 处理 |
|---|---|---|
| 默认请求随工具总数膨胀 | AgentLoop 每次直接快照全量 Registry | 在 Model Call 边界构造受限 disclosure 快照 |
| 找不到系统能力说明 | 能力描述散落在工具定义或领域 Provider | 可信 ToolPackage 目录 + quickGuide + 文档读取 |
| 激活状态可能越权/泄漏 | 缺少 Run 绑定的提交边界 | 候选变更在工具结果持久化成功后提交；Run 结束清除 |
| 披露与执行视图可能不一致 | 请求定义与 Dispatch 可能取自不同集合 | 二者使用同一个 `ToolExposureSnapshot` |

不在 F4 范围：游戏 Skill 实现、领域认知、语义提炼、历史 Tool Result 清理、
任意脚本/插件安装、跨 Run 偏好学习。以上分别属于 L5/L6/F5/F6 或独立安全设计。

## 3. 已批准的 F4.1 决策（2026-11-16）

| 决策 | 结论 |
|---|---|
| 代码名称 | 单一 `ToolPackage` 概念；不新增 `AgentSkill` / `SystemSkill` / `ToolBundle` |
| 公共契约 | 新增 `@ludens/core/tool-packages` 子路径；`AgentBuildInput.toolGuidance`；`ContextBuildRequest.runtimeGuidance` |
| 指导片段 | 由 P3 作为 runtime instructions 的独立片段渲染，参与 `fixedTokens` 预算；不伪装为 observation |
| 默认模式 | 默认 `all`（兼容现有行为）；`progressive` 必须显式配置 |
| 授权 | load/unload 为 `sideEffect: "session"`；调用方 accessPolicy 完全优先；缺省策略允许无副作用/无权限工具，仅对四个确切管理工具名且绑定当前 Session 额外允许 |
| 生命周期 | Run-scoped；不新增持久化 Journal；恢复不重放历史 load |
| 激活生效点 | 工具结果持久化成功后的下一 Model Call；同批调用新工具必须失败 |
| mixed batch 提交 | `deferred > 0` 或存在 `running` 结果时不提交候选；普通工具失败与成功的 load 同批时，结果已持久化即可提交；external handoff 结束 Run 并清除临时状态 |
| 指导片段传播 | F4.1 定义并接线 `AgentBuildInput.toolGuidance` → P3 `runtimeGuidance`；F4.3 负责从真实 Exposure Snapshot 生成 |

## 4. 批次与验收

| 批次 | 范围 | 验收 | 状态 |
|---|---|---|---|
| F4.1 | 术语/ADR、`tool-packages` 类型与 manifest 校验、Agent/Context 契约字段与 guidance 接线 | 契约有明确所有者、无领域逻辑、无重复 Registry；校验覆盖非法 manifest；guidance 有真实调用路径 | Done (`1003a6f`) |
| F4.2 | 可信包注册（`defineToolPackage` 消费、ID 唯一、工具存在性/可用性、共享工具去重）、有界 discover、read、确定性排序/分页、错误语义 | 目录不进入默认请求；截断诚实；非法文档引用被拒；未注册工具使包不可用 | Done (`91bac07`) |
| F4.3 | Exposure Snapshot、常驻/活跃工具并集、指导渲染、隐藏工具拒绝 | 请求定义与 Dispatch 同一快照；未披露工具不执行 Handler | Done (`ab45b88`) |
| F4.4 | load/unload 候选、批次提交、幂等、共享工具、管理工具、内置授权、Run 清理 | 下一调用生效；同批新工具失败；失败/deferred/running 不提交 | Done (`e4fd314`) |
| F4.5 | MindRuntimeInst 配置与 P7/L5/L6 组合 | 实际出现 discover → load → 下一调用 → resource query/read | Done (`4f2d56d`) |
| F4.6 | 预算测量、回归、文档与收尾 | all/progressive 对比有界；全量回归通过 | Done (`1f8b0b1`) |

依赖：F4.1 → F4.2 → F4.3 → F4.4 → F4.5 → F4.6。

## 5. 测试 seam

| Seam | 覆盖 | 不覆盖 |
|---|---|---|
| `createToolPackageCatalog` 公共方法 | manifest 校验、确定性 discover、read 截断/cursor、非法引用 | 模型选择行为 |
| `createToolDisclosureController` | Run 状态、prepare/commit、幂等、共享工具、清理 | Runtime 装配 |
| `AgentLoop` + Fake Provider（既有 harness） | 请求定义与 Dispatch 一致、隐藏工具拒绝、下一调用生效 | 真实模型质量 |
| `MindRuntimeInst.run` + reference adapter/provider | discover → load → resource query/read 端到端 | 真实游戏 SDK |

所有测试通过公开 seam 或已确认内部 seam，不 mock 内部协作者。
Fake Provider 只证明调用链、协议和预算行为，不证明模型总会选对工具。

## 6. 实施进度

### F4.1

- [x] 核对基线、F3 关闭提交与工作区
- [x] 决策获批并记录（见 §3）
- [x] ADR 0013（docs 最后统一提交）
- [x] 类型与 manifest 校验实现（含字符与估算 Token 上限）
- [x] guidance 契约与 P3 渲染、AgentLoop 传播
- [x] 专项测试、typecheck
- [x] code-review → fix → PASS（4 轮）
- [x] commit `1003a6f`

首轮 review 发现及处理：

- 修正 `ToolRegistry` 文档错位，并导出共享 `isToolName` 规则。
- 收紧 `isToolExposureSnapshot` 对方法与元数据字段的校验。
- `guideOnly` 不再允许同时声明工具；空 guidance 视为未提供。
- 补齐 manifest 分支与 `ToolPackageError` 覆盖；新模块达到 100% line /
  100% branch / 100% function。
- 更新 AGENTS.md 公共子路径清单；记录 mixed batch 提交语义与 ADR 0013。
- `toolGuidance` 的 AgentLoop/简单 builder 接线与测试纳入 F4.1（原记录
  归入 F4.3 的表述已修正）。

第 2 轮 review 发现及处理：

- 移除暂无生产者的 `duplicate_package`、`ToolPackageInput` 与
  `ToolPackageError.details`；F4.2 引入 catalog 时再按需增加。
- 修正简单 builder 对空 guidance 的处理，并补充空值测试；标注该路径为
  非 P3、非预算的过渡实现。
- 增加 context request builder 将 `toolGuidance` 映射为
  `runtimeGuidance` 的直接测试。
- 将包 ID 唯一性与工具存在性检查明确列为 F4.2 的注册边界职责。
- 记录 `MAX_RUNTIME_GUIDANCE_CHARS` 是传输防护而非实测生产预算。

### F4.2

- [x] 可信注册与 catalog（ID 唯一、工具存在性/可用性）
- [x] 有界 discover（精确 ID、确定性匹配、稳定分页）
- [x] read（文档/章节、版本、截断与 cursor）
- [x] 错误语义（not_found / version_mismatch / invalid_reference）
- [x] 专项测试、typecheck（29 项；catalog 100% line / 99.44% branch / 100% function）
- [x] code-review → fix → PASS（4 轮）
- [x] commit `91bac07`

首轮 review 发现及处理：

- 注册边界新增可选 `registry` 视图：构造时即可校验包工具是否存在；
  discover/read 默认使用该视图，缺失工具报告 `unavailable`。
- 匹配顺序改为精确 ID → ID 前缀 → 标题 → 描述 → 标签 → 跨字段，
  与方案 §6.2 的“名称、描述、标签”顺序一致；新增 `matchedBy`。
- 空结果返回有界 continuation `hint`（§6.2）。
- 新增路径穿越 / URL 文档引用 / URL 包名的负向测试（T09）。
- 校验 caller view（对象、activePackageIds、registry.get），避免原始
  TypeError；错误信息区分空值与超长。
- limits 只读化并提取统一 ID 比较器，消除重复。

### F4.3

- [x] 纯函数 Exposure Snapshot（常驻 + 活跃包工具并集、共享工具去重）
- [x] 稳定排序、package version/contentHash、revision、diagnostics
- [x] 有界预算：visible tools、活跃包数、Schema 估算 Token、
  guidance 估算 Token 与聚合字符数（超限诚实失败）
- [x] 全部工具不可用的 active 包不贡献 quickGuide（guideOnly 除外）
- [x] 管理工具导航仅在对应工具可见时渲染
- [x] diagnostics 有界（32 条，含截断标记）；不进入 guidance
- [x] AgentLoop 使用同一快照构建请求与 Dispatch；隐藏工具拒绝
- [x] visible 但无权限仍拒绝（独立 access policy gate）
- [x] T01 级测试：100 工具/100 包时 inactive 包不进入请求
- [x] 专项测试、typecheck、覆盖率（exposure 100% line / 98.75% branch / 100% function；
  未覆盖分支为唯一 ID 比较器的相等分支）
- [x] code-review → fix → PASS（2 轮）
- [x] commit `ab45b88`

### F4.4

- [x] Run-scoped 控制器：begin/end、committed snapshot、revision、preload
- [x] prepareLoad / prepareUnload 候选与预算/可用性检查
- [x] commitBatch 仅在 AgentLoop 安全边界应用 completed 结果
- [x] 重复 load 幂等、pending unload 取消 pending load、共享工具保留
- [x] 四个 `system_tools__*` 管理工具（discover/read/load/unload）
- [x] 内置 Session-scoped 授权；调用方 accessPolicy 完全优先
- [x] AgentLoop `onToolBatchCommitted` seam；同批新工具仍失败
- [x] deferred / running handoff / failed result 不提交
- [x] 预算拒绝返回 `currentVisibleTools`、`requiredIncrement`（统一为超出上限
  的数量）与 `unloadablePackageIds`
- [x] Run 结束清除；下个 Run 不重放
- [x] 专项测试、typecheck、覆盖率
  （controller 100%/95.80%/100%，tools 100%/100%，policy 100%/100%，exposure 100%/97.75%）
- [x] code-review → fix → PASS（4 轮）
- [x] commit `e4fd314`

### F4.5

- [x] `MindRuntimeInstOptions.toolPackages`：`all` 默认 / 显式 `progressive`
- [x] 每 Session 控制器与四个常驻管理工具；catalog 共享、状态不共享
- [x] 调用方 accessPolicy 优先；缺省时内置 Session-scoped 管理授权
- [x] 每 Run `beginRun` / `endRun`；`onToolBatchCommitted` 提交
- [x] routed registry 在 progressive 中返回当前 Run 的 Exposure Snapshot
- [x] reference `resource-access` / `capability-access` 包（仅描述现有 API）
- [x] 端到端测试：discover → load → 下一调用 → resource query/read
- [x] 可见性不扩大权限：加载 side-effect 工具后仍被 access policy 拒绝
- [x] all 模式旧行为不变；progressive 无 P7 provider 时 load 诚实 unavailable
- [x] progressive 中未归属任何包且非常驻的工具产生诊断，不静默丢失
- [x] 调用方 accessPolicy 覆盖内置管理授权的运行时测试
- [x] code-review → fix → PASS（3 轮）
- [x] commit `4f2d56d`

已知边界（F4.5）：

- 当前 P7 resource tools 仍只在 Adapter 组合路径注册；无 Adapter 的
  general Provider 独立接线未新增，保持为已记录限制。测试使用 reference
  Adapter 验证现有接线，不声称支持所有无 Adapter 部署。
- progressive 下 P6/P8 控制工具、Adapter 工具若不在任何包中，必须由部署者
  列入 `residentToolNames`；Runtime 不自动常驻未声明工具。
- reference 包不被自动启用；`preloadedPackageIds` 仅来自可信部署配置。
- 模式在 Runtime 构造时固定。all/progressive 切换需在无活动 Run 时创建
  新实例并恢复 Session，不重写 Transcript、不替换执行中的 Handler；
  跨模式回滚的专项测试留给 F4.6。
- F4.5 覆盖率记录：reference.ts 100/100/100；完整 runtime 测试集下
  `runtime.ts` 为 96.72% line / 94.72% branch / 92.91% function。未覆盖
  主要来自既有大模块的清理/恢复路径与 routed 视图的防御性 get/list/
  definitions（模型调用路径实际使用 snapshot）。这是已记录的例外，
  F4.6 全量回归继续跟踪。

### F4.6

- [x] 同一 reference 任务对比 all / progressive 首次请求与累计输入
- [x] 100 包/100 工具下默认页与首请求有界（F4.2/F4.3 测试）
- [x] 模式回滚：新 all 实例恢复同一 Session，不重写历史
- [x] 全量测试、typecheck、覆盖率快照
- [x] 最小可运行示例 `examples/mind-runtime/tool-disclosure.ts`
- [x] code-review → fix → PASS（4 轮）
- [x] commit `1f8b0b1`

## 7. Review / 测试 / 提交记录

| 批次 | 测试 | Review | Commit |
|---|---|---|---|
| F4.1 | typecheck 通过；61 项专项测试通过；tool-packages 100% line/branch/function，registry 100% line/98.53% branch，context-engine 96.75% branch | Standards + Spec，4 轮，最终 PASS | `1003a6f` |
| F4.2 | typecheck 通过；29 项 tool-packages 测试；catalog 100% line / 99.44% branch / 100% function | Standards + Spec，4 轮，最终 PASS | `91bac07` |
| F4.3 | typecheck 通过；41 项相关测试；exposure 100% line / 98.75% branch / 100% function | Standards + Spec，2 轮，最终 PASS | `ab45b88` |
| F4.4 | typecheck 通过；159 项相关测试；controller 100/95.80/100，tools 100/100/100，policy 100/100/100，exposure 100/97.75/100 | Standards + Spec，4 轮，最终 PASS | `e4fd314` |
| F4.5 | typecheck 通过；246 项相关测试；reference 100/100/100；runtime.ts 96.72/94.72/92.91（完整 runtime 测试集） | Standards + Spec，3 轮，最终 PASS | `4f2d56d` |
| F4.6 | 全量 1512/1512；typecheck 通过；测量与回滚测试；示例可运行 | Standards + Spec，4 轮，最终 PASS | `1f8b0b1` |

## 8. F4.6 测量与回归

同一 reference 任务（knowledge query）对比 all / progressive。数值来自
`test/runtime/tool-disclosure.test.ts` 的 `t.diagnostic` 输出；Token 为既有
字符估算器结果，不是 Provider 计费数据。

| 指标 | all | progressive | 说明 |
|---|---|---|---|
| 注册工具总数（本 fixture） | 5 | 9 | progressive 额外注册 4 个管理工具；均不等于可见数 |
| 首次 Model Call 可见定义数 | 5 | 4 | progressive 仅常驻管理工具 |
| 首次请求 Schema 估算 Token | 1866 | 1170 | 同一估算器 |
| 首次请求 guidance 字符数 / 估算 Token | 0 / 0 | 197 / 60 | 仅导航文本；不含系统/用户消息 |
| 首次请求消息文本估算 Token | 3 | 63 | 系统提示 + guidance + 用户输入 |
| Model Call 数 | 3 | 5 | discover + load 的轮次成本已计入 |
| Tool Call 数 | 2 | 4 | 含 discover/load 管理调用 |
| 全任务 schema + 消息文本估算 | 7818 | 14106 | 不含消息开销与工具参数；单次知识任务 |
| 包加载成功 / 拒绝 | 0 / 0 | 1 / 0 | progressive 独有 |
| discover 目录响应大小 | 0 | 918 字符 | progressive 独有 |
| read 响应大小 | 1070 字符 | 1070 字符 | 同一引用读取 |
| 未披露/未授权 Handler 执行 | 0 | 0 | 由 F4.3/F4.5 负向测试证据支持 |
| 最终 Knowledge 结果一致 | 是 | 是 | query 与 read 内容一致 |
| 实际缓存/费用 | 未验证 | 未验证 | 仅真实 usage 可报告 |

结论：progressive 的首请求与 Schema 有界，但小任务会增加管理轮次；不能
宣称总体成本必然下降。回滚测试使用新 all 实例恢复同一 Session，断言
Transcript 既有前缀逐条不变，并在恢复后继续执行 game__look；切换发生在
无活动 Run/Execution 的安全边界，因此“不替换执行中的 Handler”与“不清空
P6 Journal”是结构性保证，未在本测试中制造在途 Execution 验证。

全量回归（Node 24.14.1）：`node --test "test/**/*.test.ts"` 1512/1512
通过；`npx tsc --noEmit` 通过。覆盖率快照命令：
`node --test --experimental-test-coverage "test/**/*.test.ts"`。
tool-packages 各模块 100% line；controller 100/98.57/100，
exposure 100/97.94/100，catalog 100/100/100，manifest 100/100/100，
reference 100/100/100，tools 100/100/100，policy 100/100/100；
`runtime.ts` 96.72/94.72/92.91（既有大文件防御/清理路径未覆盖，已记录；
V8 分支百分比可能随 Node 版本略变）。

## 9. F4 最终状态

F4.1--F4.6 均已完成代码、测试、专项审查与独立提交；文档与 ADR 统一在
本批收尾提交。

| 完成标准 | 状态 | 证据 |
|---|---|---|
| 未加载包内容不默认进入请求 | 是 | F4.3 100 工具/100 包测试、F4.6 首请求测量 |
| 管理入口有界可达 | 是 | 四个常驻管理工具；导航随可见性渲染 |
| load/read/unload 语义明确 | 是 | F4.2/F4.4 错误与提交测试 |
| Request 与 Dispatch 同一快照 | 是 | AgentLoop + Exposure 测试 |
| 同批新工具拒绝、下一调用生效 | 是 | F4.4 端到端测试 |
| 可见性不替代权限 | 是 | F4.3/F4.5 permission_denied 测试 |
| 必需指导不足时诚实失败 | 是 | F4.3 预算测试 |
| 取消/失败/handoff/恢复不泄漏 | 是 | F4.4 failed/deferred/running/endRun 测试 |
| L5/L6 复用 P7 | 是 | reference 包与端到端 query/read |
| 兼容模式与安全回滚测试 | 是 | all 模式测试、F4.6 回滚测试 |
| 测量不伪造缓存/成本 | 是 | 估算与真实费用分列 |
| F3 前置问题关闭 | 是 | `a873b9f`, `2bf2106` |
| 测试/类型检查/Review/Commit | 是 | 1512/1512、4 轮内审查、各批提交 |
| F5/F6 交接清晰 | 是 | 见 §9 |

### F5/F6 交接

- F5：已读 Tool Result 的引用化/清理、Working Context、语义蒸馏与缓存
  测量。F4 只提供稳定的 package/document/version/ToolCall 引用与快照 trace。
- F6/L5：情境评估与认知任务执行契约。F4 提供可发现的 P7 入口，不冒充
  完整推理引擎，也不写死游戏触发策略。
- L6：游戏 Skill 的创建/修改/验证/发布仍属 L6；F4 只读取已有能力描述。
- 可观测性：disclosure 事件尚未进入 Hooks/Metrics 事实类型；当前证据在
  Snapshot、工具结果与 trace 中。

## 10. 已知限制与后续交接

- 第一版不实现包版本求解器、远程仓库、脚本安装或跨 Run 持久化。
- `MAX_RUNTIME_GUIDANCE_CHARS = 16_000` 是 P3 传输防护上限，不是经测量的
  生产预算；实际预算由 `fixedTokens` 与 Profile 决定，F4.6 再记录实测值。
- F4.1 的 `defineToolPackage` 尚不检查包 ID 唯一性或工具是否已注册；
  F4.2 的 catalog/注册边界负责这两项。
- F4.2 的 cursor 是透明字符偏移，不绑定 query/document/version；调用方不得
  跨查询或跨文档复用。F4.4 不依赖 cursor 做状态提交。
- F4.2 覆盖率例外：`compareIds` 相等分支（ID 唯一且输入已排序）未覆盖；
  catalog 为 100% line / 99.44% branch / 100% function。
- F4.4 覆盖率例外：controller 为 100% line / 95.80% branch（剩余为
  preload/candidate 防御性重抛与状态分支）；exposure 为 100% line /
  97.75% branch（新增 diagnostics 种子/预算分支）；tools 与 policy 为
  100/100/100。
- 未提供 registry view 时，带工具的包 availability 为 `unknown` 而非
  `unavailable`。F4.5 的 Runtime 组合已传入 live registry；仅直接使用
  catalog/controller 且未提供 registry 的组合会看到 `unknown`。
- F4 未新增 Hooks/Metrics 的 disclosure 事实类型；加载/拒绝、visible
  count、预算与 diagnostics 目前只在 Snapshot/工具结果/trace 中可观察。
  §14.4 的事件化留给后续可观测性工作，不能宣称已完整交付。
- 无 Adapter 的 general Provider 独立接线未新增；P7 仍依赖 Adapter
  composition。F4.5 测试使用 reference Adapter，不声称支持所有无 Adapter
  部署。
- 文档内容读取后仍留在 Transcript；其生命周期由 F5 处理。
- 实际缓存/费用收益只能用真实 Provider usage 报告，Fake Provider 测试不作此声明。

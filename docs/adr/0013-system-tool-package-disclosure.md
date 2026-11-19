# ADR 0013 — System Tool Package Disclosure

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-16 |
| 批次 | F4.1 |
| 设计基线 | `ops/mind-runtime/ludens-mindruntime-f4-tool-disclosure-development-zh.md` |
| 实施记录 | `docs/tasks/mind-runtime-f4.md` |
| 相关 ADR | `docs/adr/0011-mind-runtime-composition.md`, `docs/adr/0012-mind-runtime-lifecycle.md` |

> **Revision (2026-11-20, ADR 0030):** Guidance is no longer merged into the
> runtime instruction message. P3 renders `runtimeGuidance` inside the
> ephemeral tail; tool-package admission estimates the base runtime
> instructions and guidance as separate messages for the fixed-token check.
> The disclosure rules, snapshot semantics, and permission boundaries in this
> ADR are unchanged.

## Context

F1--F3 已固定 P0--P8 契约、统一 `MindRuntimeInst` 组合与生命周期边界。
但模型请求仍直接使用每个 Session 注册表中全部可用工具定义：能力总量
增长时默认请求线性膨胀，且没有受控入口让 Agent 自行发现、阅读和启用
系统能力。

F4 需要在不改变底层 Tool Registry、Dispatcher、Adapter、P4 模式或 P6
执行语义的前提下，增加“系统能力如何可见与被使用”的披露机制。系统
工具包描述如何使用已注册工具，不是游戏 Skill、不是 Tool 实现、不是
权限授予，也不替 Agent 选择游戏目标或策略。

## Decision

1. **单一 ToolPackage 概念**
   - `ToolPackageManifest` 只包含 id、version、title、description、tags、
     `toolNames`、`quickGuide`、`guideOnly` 和文档描述符。
   - 包只能引用已经注册的工具名，不接受 Handler、文件路径、URL、owner
     或权限集合。空 `toolNames` 必须显式 `guideOnly: true`，且
     `guideOnly` 包不得再声明工具。
   - manifest 在可信组合边界一次性校验：ID/版本/title/description/
     quickGuide/文档长度、字符与估算 Token 上限、工具名规则、文档与
     章节唯一性、内容总量。校验后内容按声明顺序稳定哈希。
   - 不实现版本求解器、远程包仓库、脚本安装或跨 Run 持久化。

2. **披露视图与执行视图共享同一快照**
   - 新增可选 `ToolExposureSnapshot extends ToolRegistry`，携带
     `revision`、已固定版本/内容哈希的包引用、quickGuide 指导片段和
     trace 诊断。
   - AgentLoop 每次 Model Call 取得一次快照，并把同一快照交给请求构建
     与 Dispatcher；隐藏工具按既有 `unknown_tool` 语义拒绝，不执行
     Handler。
   - 快照只限制模型可见投影，不通过 register/unregister 改变底层注册表。

3. **指导片段是 runtime context，不是观察**
   - `AgentBuildInput.toolGuidance` 由快照提供；P3 通过
     `ContextBuildRequest.runtimeGuidance` 把它渲染进临时尾段，不修改
     runtime instructions，并让 guidance 参与 `fixedTokens` 预算（ADR 0030 修订）。
   - 空字符串等价于未提供；超长或非字符串在 P3 边界拒绝。
   - 指导片段不伪造 observation、Memory 或用户请求，也不能提升权限。

4. **Run-scoped 激活与安全提交**
   - load/unload 的副作用是 `session`，只改变当前 Run 后续 Model Call
     的可见投影；Session/Run/principal/Adapter binding 来自可信调用
     上下文。
   - 候选变更在工具结果全部持久化成功后提交；`deferred` 调用或
     `running` 结果导致未闭合批次时不提交。一个普通工具失败与一个成功
     的 load 同批时，可以提交已持久化的成功请求。
   - 同批加载的新工具不能在同批调用；下一次 Model Call 才生效。
   - Run 结束、失败、取消或 external handoff 后清除候选与临时激活状态；
     恢复不重放历史 load，不新增 Journal。
   - 共享工具按常驻集合与所有活跃包工具名的并集计算；unload 不取消
     P6 Execution。

5. **模式与授权**
   - 默认 `all` 保持现有可见行为；`progressive` 必须显式配置。
   - progressive 下未归属任何包的工具必须列入常驻集合，否则报告诊断，
     不能静默丢失。
   - load/unload 使用 `sideEffect: "session"`。调用方提供 accessPolicy 时
     完全由其决定。无调用方策略时，内置规则允许无副作用且无声明权限的
     工具（与 Dispatcher 契约一致），仅对四个确切管理工具名（`system_tools__discover/read/load/unload`）且绑定当前
     Session 额外允许；包内其他有副作用/权限要求的工具仍 fail closed。
     可见性不替代权限检查。
   - 模式在 Runtime 构造时固定。切换 all/progressive 需要在不存在活动
     Run 的安全边界创建新实例并恢复 Session；不重写 Transcript、不替换
     执行中的 Handler。跨模式回滚验证由 F4.6 负责。

6. **Runtime 组合**
   - `MindRuntimeInstOptions.toolPackages` 默认 `all`；`progressive` 必须
     显式配置，且所有包/常驻/预载配置只在该模式生效。
   - Catalog 在 Runtime 内共享；披露状态与控制器按 Session 组合创建，
     Run 开始/结束建立/清除。管理工具常驻；未提供调用方 accessPolicy 时
     使用 Session-scoped 内置授权，提供时完全交给调用方。
   - progressive 下 routed ToolRegistry 的快照来自当前 Run 的 Exposure
     Snapshot，Dispatch 继续使用 AgentLoop 取得的同一快照。
   - reference 包只描述现有 P7 工具。无 Adapter 的 general Provider 独立
     接线未新增；该限制在实施记录中明确，测试不据此声称通用部署支持。

## Alternatives

- 复用 L6 Skill 实体：会混淆系统接口说明与游戏行为技能，且引入不存在的
  执行语义，拒绝。
- 通过 register/unregister 实现加载：会触发结构变更与生命周期锁，
  拒绝。
- 新增接受任意 `toolName + JSON` 的通用调用工具：绕过原生 Schema 与
  Dispatcher 授权，拒绝。
- 默认启用 progressive：会立即改变已有消费者行为，拒绝；先显式启用，
  测量后再评估迁移。
- 跨 Run 持久化 active 包：需要新的权限恢复协议与版本固定，超出 F4
  第一版，拒绝。

## Consequences

- F4.2 增加有界目录与文档读取；F4.3 增加快照构造与 Dispatch 一致性；
  F4.4 增加 load/unload 提交；F4.5 接入 Runtime 与 P7；F4.6 做预算测量
  与全量回归。
- 指导片段与工具定义按稳定 ID/版本排序；同一视图不注入时间戳或随机 ID，
  以保留缓存前缀稳定性。真实缓存/费用收益只能用 Provider usage 报告。
- P3 的 16,000 字符 guidance 上限是传输防护，不是生产预算；实际预算由
  Profile 的 `fixedTokens` 核算，包级字符/估算 Token 上限另行约束。
- 已读文档仍留在 Transcript；其清理与语义蒸馏属于 F5。
- 快照元数据是 trace/诊断证据，不直接渲染为提示词噪声。

## Validation

- `defineToolPackage` 的合法/非法 manifest 表驱动测试。
- P3 runtimeGuidance 合入、Token 预算与空值/超长拒绝测试。
- AgentLoop 从同一快照传播 guidance 的测试。
- 后续批次按 F4 测试矩阵覆盖目录、快照一致性、同批拒绝、提交/清理、
  共享工具和端到端资源访问。
- F4.6：1512/1512 全量测试通过；reference 任务中 progressive 首次请求
  4 个工具 / 1170 Schema 估算 Token，all 为 5 / 1866；progressive 增加
  2 个管理 Model Call，累计输入估算更高。模式回滚通过新 all 实例恢复
  同一 Session，既有 Transcript 前缀不变，恢复后可继续执行原有工具；
  切换发生在无活动 Run/Execution 的安全边界。实际缓存/费用未验证。
- 已知限制：未新增 disclosure Hooks/Metrics 事实类型；无 Adapter 的
  general Provider 独立接线未实现；P6/P8 控制工具需部署者列入 resident。

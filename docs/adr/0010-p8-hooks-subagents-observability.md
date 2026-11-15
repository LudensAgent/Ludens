# ADR 0010 — P8 观测、Hooks 与隔离子任务

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-15 |
| 批次 | P8 |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p8-hooks-subagents-final-implementation-zh.md` |
| 任务记录 | `docs/tasks/p8-hooks-subagents.md` |

## 背景（Context）

P0–P7 已提供 Session、Agent Loop、Context Engine、Reasoning Mode、Event
Manager、Execution Runtime 与只读外部认知资源。P8 需要在不改变 Agent
自主权的前提下补齐三类能力：

- 生命周期观测：外部进程需要观察模型、工具、上下文、压缩与事件决策，
  但不能批准工具、改写参数、选择策略或改变结果。
- 隔离研究：主 Agent 需要按任务委派一次有界只读研究，子任务拥有独立
  Session/Transcript/Context、固定 Profile、权限交集、共享预算与真实证据。
- 计量与诊断：用真实调用事实区分未知、估计与实际值，提供可复现机制
  基准与“值得核查”的建议，不自动调参。

约束：游戏核心不得依赖具体游戏 SDK、物品或玩法；长期任务不得占用主
Run；结果必须先持久化再终态；离线与重启不得伪造 Agent 经历；A/B 级
验证不等于生产或真实模型质量验证。

## 决策（Decision）

### 1. Hooks 只做观测

- 新增 `packages/core/src/hooks`：类型化 envelope、运行时 payload
  allowlist、有界队列/复制、每 handler 超时与暂停、诊断计数器。
- 业务包装器只观察既有返回/错误，不改变参数、权限、策略或结果。
- 队列满、handler 超时/抛错只产生诊断，不驱动业务重试或成功。
- Hooks 不是计费或预算事实源；预算准入使用独立账本。

### 2. Metrics 是事实，不是决策

- 新增 `packages/core/src/metrics`：有界 collector、operation/attempt
  去重、usage coverage、observed/partial 标记、snapshot/reset。
- 禁止重复计费：Model fact 是 usage 唯一增量来源；子任务汇总只作核对。
- 样本不足不显示高精度分位数；缺失 cache 字段不等于零命中。
- `diagnoseOptimization`（Advisor 薄层）是纯函数：只输出带窗口、样本数、覆盖率、
  指标、适用范围与验证方法的假设；缺失字段返回 `insufficient_data`，
  不修改 Profile、工具、缓存或预算。

### 3. 隔离研究是有界、可委派的能力

- 新增 `packages/core/src/subagents`：grant/budget/policy 校验、子 Session
  资源 factory、固定视图 generation、四路工具交集、共享准入账本、两阶段
  证据账本、私有 report 工具与隔离 Runner。
- Runner 不复制父历史，不继承父 Context 自动检索；模型只能通过受批
  只读工具产生证据；报告一次提交，未知/重复 evidenceId 被拒。
- `SubagentExecutionPort` 实现既有 P6 `ExecutionPort`，使用固定 compute
  binding、先存 artifact 再终态、worker epoch 与迟到结果处理。
- 主工具 `subagent__research` 返回 running 并触发 `external_handoff`；
  `subagent__result` 只读有界状态；`subagent__cancel` 只取消 compute 任务。

### 4. 结果回流复用 P5，不建立第二套 workflow

- P6 Notice 经既有 Receipt Barrier 与 P5 Observation/Wakeup 回流。
- `eventForNotice` 只能补充有界领域事实，必须保留 notice id/session；
  抛错或身份漂移按 pending 记录，不中止其他通知交付。
- 结果交付幂等；重启只补交付，不重跑研究；未送达结果不被清理。
- 组合示例 `examples/research-runtime` 只做接线，不拥有目标选择、策略或
  无限续跑。

### 5. 持久化与恢复

- P6 Journal 与 P8 artifact store 均可使用文件后端；写使用 temp + fsync +
  rename，读取校验 envelope 与关键字段。
- 已保存报告重启后返回同一终态与 resultRefs；未确认 worker 存活时返回
  unknown，不冒充失败；明确 worker lost 才报告失败。
- 不持久化半段推理，不默认恢复 child Transcript。

## 备选方案（Alternatives）

- **Hook 作为工具审批/参数改写层**：拒绝。会侵占 Agent 决策，并让观测
  成为业务控制器。
- **子任务复用主 Session 或共享 Context**：拒绝。无法保证隔离、权限
  交集与主历史不受污染。
- **在 P8 内重建第二个 workflow/scheduler**：拒绝。复用 P2/P6/P5，仅增加
  窄接缝与组合 helper。
- **用 Hooks/Metrics 做预算准入**：拒绝。诊断故障不得反转业务结果。
- **自动调参/自动缓存/自动并发**：拒绝。没有证据不实现，Advisor 只给
  假设与验证方法。
- **进程内热迁移活动子任务**：超出 P8 单进程范围，未实现。

## 后果（Consequences）

- A 级与 B 级验收由专项测试覆盖；C1/C2（真实应用入口、真实模型自主
  读取与报告、生产凭据/计量、部署事件及时性）尚未验证，不得声称生产
  可用。
- 文件后端与重启验证使用脚本化模型；真实模型质量与成本仍需独立样本。
- 核心尚未自动生产 `tool_handler` 与 `research` Metrics fact；只有显式
  记录这些 fact 的组合或测试可以使用相关建议，无数据时返回
  gap/insufficient_data。
- 单进程准入窗口不解决跨进程锁或热迁移。
- 结果有界、证据可核对，但真实长文研究仍受模型能力与资料质量影响。

## 验证（Validation）

- 全量 `npm test`、`npm run typecheck`、T1–T8 专项测试。
- P8-T7：真实 P1–P7 脚本化研究、主 Run 交接、游戏/compute binding 隔离、
  P7 in-flight 阻止与迟到结果排除、文件重建只补交付。
- P8-T8：可复现机制基准、`insufficient_data` 与 Advisor 规则测试。
- 详细记录、覆盖率与限制见 `docs/tasks/p8-hooks-subagents.md`；运行与
  恢复步骤见 `docs/tasks/p8-operation-manual.md`。

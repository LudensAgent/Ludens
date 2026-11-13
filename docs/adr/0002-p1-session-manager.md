# ADR 0002: P1 Session Manager

- Status: Accepted
- Date: 2026-11-13

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号。

- P0: 基础协议与 Provider（已完成）。
- P0.5: P0 的子批次，OpenAI-compatible 流式契约与实现。
- P1: Session Manager（本 ADR）。
- P2: Tool System 与 Agent Loop。
- P3: Context Engine。
- P4: Reasoning Modes。
- P5: Event Manager 与 Adapter Event Contract。
- P6: Execution Integration。

## Context

P0 已建立 Provider-neutral 的 `MindMessage`、`ToolCall`、`ToolResult`、`MessageMetadata` 和
`ExternalExecutionId`。P1 需要在此之上建立持续会话基础设施，使 Agent Loop、Context Engine 和
Event Manager 能共享同一个逻辑 Mind Session，并在重启后恢复历史与有效上下文。

约束：

- 一个 World Session 严格对应一个 Mind Session。
- 原始 Transcript 只追加，不能被 Active Context 更新无痕删除。
- Tool Call / Tool Result 的关联必须持久化；未观察到的执行结果不能伪造。
- Session 模块不选择目标、不决定压缩、不执行游戏动作、不调用模型。
- 当前环境只有 Node 24，没有 Bun；SQLite 驱动尚未选型。
- P1 不允许引入跨进程写复杂度。

## Decision

1. **模块边界**
   - `packages/core/src/protocol` 拥有共享协议；P1 增量增加 `SessionId`、`TurnId`、`RunId`
     与 `MessageMetadata` 的会话关联字段。
   - `packages/core/src/session` 拥有会话领域类型、持久化抽象与 `SessionManager`。
   - `session` 只依赖 `protocol`，不依赖 `providers`。
   - 保持 `packages/core/src/` 扁平布局；P1 不迁移到 `src/mind/`。

2. **两层历史**
   - Transcript 是 append-only 原始归档。
   - Active Context 是当前有效消息集合，可保存、重建、压缩。
   - Context Checkpoint 不可变、有血缘、可回退。
   - Checkpoint 的 `removedMessageIds` 只移出 Active Context，不删除 Transcript。

3. **存储抽象**
   - `SessionStorage` 提供 `read` / `writeGlobal` / `transaction` / `inspect`。
   - `SessionStores` 提供 Session / Transcript / ActiveContext / Checkpoint 四类 Store。
   - P1 实现文件后端与内存后端；SQLite 只保留目标 schema，放在 P1.5。
   - 文件后端不假装跨文件原子性，依赖固定写入顺序、每会话串行锁和 restore 对账。
   - 单进程单写者假设；跨进程并发明确不支持。

4. **消息与配对**
   - `appendMessages` 在事务内校验消息结构、metadata、Session 内唯一性。
   - Transcript 允许尾部未完成 Tool Call；Active Context / Checkpoint 要求全部配对。
   - 未观察到的执行结果只能通过显式 `closeUnresolvedToolCalls` 写入
     `toolResultStatus: "unknown"`、`synthetic: true`、`kind: "runtime_notice"`。
   - `closeUnresolvedToolCalls` 只允许终态 Run。关闭等待关系不代表外部动作停止；
     迟到结果由 P5/P6 作为新的执行事件 / runtime notice 记录，不重复配对、不丢弃。
   - 摘要消息使用 `sum_` 前缀，只存在于 Active Context / Checkpoint；非摘要消息必须是
     Transcript 消息的忠实副本（含正文、工具参数和结果），且 `transcriptSequence <= transcriptAnchor`。

5. **恢复**
   - `restore` 对账 transcript 版本、active context 版本与 checkpoint。
   - active context 落后或损坏时回退到最近的合法 checkpoint。
   - active context 领先 1 时上调并记录 repair；领先超过 1 视为损坏，先尝试合法
     checkpoint 回退，无合法 checkpoint 才报 `session_corrupt`。
   - 回退后的恢复快照使用新的单调版本（max(current, 最大 checkpoint version) + 1），
     不复用旧版本号。
   - 下一次请求候选历史 = 已恢复的 Active Context + Transcript 中
     `sequence > transcriptAnchor` 的新消息；续接后重新做 Tool Call / Tool Result 配对校验。
   - checkpoint 版本以文件名解析出的版本为准；`ContextCheckpoint` 没有顶层 `version` 字段。
   - 冷恢复把残留非终态 Run/Turn 标记为 interrupted；不修改已存在的 ExecutionRef。
   - 冷恢复可从未登记但已持久化的 `running` Tool Result 幂等补登记缺失的 ExecutionRef：
     使用同一 `externalExecutionId`、Tool Call / Run / Turn 关联与 assistant Tool Call 的
     capability；assistant owner 的 run/turn 与 Tool Result 不一致、引用的 run/turn
     不存在/不属于当前 Session、或 `run.turnId` 与 Tool Result 的 turnId 不一致时
     记录 `execution_ref_invalid_correlation`，不补登记；
     已有冲突 ref 不覆盖并记录 `execution_ref_conflict`；证据不完整时只记录 repair，
     不伪造 ref。
   - 恢复不追加 Observation，不把离线时间当作 Agent 的经历。

6. **执行引用**
   - `ExecutionRef` 只记录调用方提供的 Execution Runtime 事实。
   - Session 不轮询、不推断、不取消执行。
   - `waiting_external` 不是所有后台动作的停泊状态；外部执行器返回启动回执后，
     当前决策 Run 可以结束，执行状态由 `ExecutionRef` 独立保留。事件到达后可以创建新的 Run。
   - `ExecutionRef.toolCallId` 必须属于其 Assistant 消息的 `metadata.runId` / `metadata.turnId`；
     缺失或不匹配时拒绝。
   - `suspend` / `close` 遇到非终态 Run 时拒绝，不自动中断。

## Alternatives Considered

- **P1 同时实现文件与 SQLite 后端**：拒绝。驱动选型、迁移与并发语义会扩大范围并延迟验收。
- **P1 实现跨进程文件锁**：拒绝。P1 没有第二个写者；平台差异与租约清理留给 P1.5。
- **用内存作为唯一后端**：拒绝。重启恢复是 P1 的核心验收。
- **复用 `validateModelRequest` 校验 Transcript**：拒绝。Provider 校验要求全部配对且抛
  `ProviderError`；Transcript 需要允许尾部未完成调用并使用 `SessionError`。
- **Session Manager 自动补 Tool Result**：拒绝。未观察到的执行结果不能被伪造成 failed/completed。
- **Session Manager 自动生成摘要或压缩**：拒绝。这是 Context Engine（P3）的策略职责。
- **Require `gameAdapterId`**：拒绝。P1 阶段没有 Adapter，强制必填会迫使调用方伪造 ID。
- **为 Turn/Run 更新维护全局 ID 索引**：拒绝。接口显式接收 `sessionId`，事务边界与加载检查更简单。

## Consequences

正面：

- P2 Agent Loop 可以直接使用稳定的 `appendMessages`、`createRun`、`incrementRunCounters`、
  `updateRunStatus`。
- P3 Context Engine 可以独立决定 Active Context 与 Checkpoint 内容。
- P5 Event Manager 可以通过 `getByWorldSession` 找回同一 Mind Session。
- 重启恢复、Tool 配对、执行引用有可测试的持久化边界。

负面：

- 文件后端每次 append/read 可能扫描 Transcript；长会话性能需 P1.5 SQLite 改进。
- 单进程单写者限制需要在部署层遵守。
- 文件后端不提供跨文件原子回滚，依赖 restore 对账。
- Checkpoint 保留完整血缘，磁盘会持续增长。
- active context 与 checkpoint 的语义校验会读取整份 Transcript。

## Validation

- `npx tsc --noEmit` 通过。
- 全量 `node --test "test/**/*.test.ts"`：254 个测试通过（Session 113 个，
  含空 ref 恢复与幂等、证据不完整、run/turn 缺失、owner 关联不一致、冲突不覆盖用例）。
- 覆盖率（Session 测试套件 all files）：line 97.16% / branch 95.23% / funcs 97.21%。
- 新 ExecutionRef 恢复分支除防御性 missing-capability 外均覆盖；剩余未覆盖分支为损坏数据、
  竞态与防御性回退路径，记录在 P1 实施文档 15.1.1。
- 按 `AGENTS.md` 执行 `code-review` 与 `codebase-design`；审查结论记录在任务总结。

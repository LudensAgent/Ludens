# ADR 0015 — Working Context Workspace

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-16 |
| 批次 | F5.2 |
| 设计基线 | `ops/mind-runtime/ludens-mindruntime-f5-context-lifecycle-development-zh.md` |
| 实施记录 | `docs/tasks/mind-runtime-f5.md` |
| 相关 ADR | `docs/adr/0005-context-engine-p3.md`, `docs/adr/0012-mind-runtime-lifecycle.md`, `docs/adr/0014-context-state-artifact-lifecycle.md` |

## Context

F5.1 已提供按引用读取的 Tool Result Artifact，但任务资料仍没有区别于
Run、Session 或长期记忆的工作区生命周期。Agent 需要在多个 Run 之间保存
任务结论、约束、不确定性和证据引用，同时保证任务之间不泄漏、迟到写入
不覆盖新版本、工作区不被 Run 结束或外部交接误删。

P1 的 Active Context 属于会话压缩/检查点语义，不是任务数据所有者；把
工作区塞入 Transcript 或 Checkpoint 会混淆覆盖范围和恢复规则。F5.2 因此
需要一个独立的、有界、可版本化的逻辑 Store，以及一个把选定工作区放入
P3 请求的窄接缝。

## Decision

1. **独立 Working Context Store**
   - `WorkingContextStore` 提供 create/get/list/update/setLifecycle/select/
     getActive 七个方法；工作区以独立 `workspaceId` 标识，可关联已有
     `taskRef`，不新建 Task Scheduler。
   - 默认内存实现；提供文件参考实现以便单进程重启验证。Store 不写入
     Transcript、Checkpoint、L5 Memory 或 Session 状态机。
   - 条目、引用、字符串和总字符数均有界；超限返回结构化
     `budget_exceeded`，不静默删除旧结论。

2. **Revision 与 operationId**
   - `revision` 是 CAS 令牌；`expectedRevision` 不匹配返回
     `revision_conflict`，不覆盖新版本。
   - `operationId` 由可信 Tool Call 身份导出，模型不能指定；每个工作区
     保留有界 operation log，重试返回已提交版本，不重复追加。
   - 未知格式版本、损坏记录或非法 id fail closed。

3. **所有权与生命周期**
   - 写操作通过 `createFencedWorkingContextStore` 绑定单一 Session 和
     Runtime 的 lease fence；读操作直接进行。跨 Session 使用被拒绝。
   - suspend/close 仅移出当前工作集，数据仍可读；即使当前内容预算低于
     已存内容，也允许暂停或关闭，以便移出工作集而不删除结论。close
     不是目标完成，不写 L5 Memory。迟到写入只能成为新候选，不能覆盖
     新 revision。

4. **只把显式选定的工作区放入请求**
   - Runtime 在每次 Model Call 前读取 active workspace 的固定 revision，
     把有界概览合并进 `ContextFocus.stateSummary`，并把 `taskRef` 加入
     `activeTaskIds`。P3 将 focus 视为必需内容，放不下时明确失败，而不是
     静默丢弃。
   - 完整 findings/constraints/assumptions/references 由
     `context__workspace` 按需读取；不把所有工作区常驻注入。

5. **工具与授权**
   - `context__workspace` 的 side effect 为 `session`，不继承 F4 四工具
     默认授权；调用方 access policy 必须显式允许。
   - progressive 模式通过内置 `context-management` ToolPackage 暴露该
     工具；包只描述操作和 CAS/幂等规则，不是策略或自动流程。
   - Reader 仍是唯一常驻恢复入口；管理工具不是常驻工具。

6. **与 F4/F5.1 的边界**
   - 工作区跨 Run 保留不等于 ToolPackage 跨 Run 自动激活；仍遵循 F4
     load/preload 规则。
   - 工作区引用可指向 F5.1 Artifact，但 Store 不复制 Artifact 正文。

## Alternatives

- **复用 Session Active Context**：与压缩/检查点所有权冲突，且无法表达
  任务隔离和跨 Run 选择。拒绝。
- **Run-scoped in-memory notes**：Run 结束即丢失，无法满足跨 Run 恢复。
- **自动摘要工作区**：引入隐藏模型调用和语义验证问题；F5.3 才处理显式
  提炼。
- **默认允许工作区写入**：扩大权限边界；保持调用方显式授权。
- **注入全部工作区**：泄漏无关任务并放大上下文；只注入显式选定项。

## Consequences

- 同一任务连续多个 Run 可恢复已提交 revision；不同工作区互相隔离。
- 默认内存 Store 不跨进程恢复；需要持久化时必须注入文件或自定义 Store。
- 文件 Store 没有跨进程锁；Runtime lease 仍是唯一所有权 fence。
- 概览有界，完整详情按需读取；P3 预算不足时构建明确失败。
- 关闭工作区不会自动产生长期经验；长期学习留给后续阶段。
- 跨子任务 delegation 的显式授权留待 F5.3；Session 隔离是当前边界。

## Validation

- `packages/core/test/context-state/workspace-store*.test.ts`：创建、选择、
  CAS、幂等、operation log 修剪、预算、隔离、损坏记录 fail closed、文件
  重启、fence、非法构造。
- `packages/core/test/context-state/workspace-overview.test.ts`：概览内容、
  截断标记、只合并选中工作区。
- `packages/core/test/context-state/workspace-tools.test.ts`：全部操作、
  非法参数、有界错误、管理包。
- `packages/core/test/runtime/context-workspace.test.ts`：跨 Run 概览、
  工具创建后下一请求可见、关闭移除概览、外部交接保留、progressive 包
  发现、未授权写入 fail closed、配置拒绝。
- `packages/core/test/agent/context-request-builder.test.ts`：异步 focus
  在每次 Model Call 重新解析。
- 覆盖率：`workspace-store.ts` 100% line / 98.79% branch / 100% function；
  `workspace-tools.ts` 100% / 95.80% / 100%；`workspace-overview.ts`
  100%/100%/100%。剩余 branch 缺口为文件适配器的防御性错误分支。

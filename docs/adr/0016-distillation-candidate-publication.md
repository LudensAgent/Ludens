# ADR 0016 — Distillation Candidates and Deferred Publication

| 项目 | 内容 |
|---|---|
| 状态 | Superseded by ADR 0018 (candidate settlement and receipt-gated publication) |
| 日期 | 2026-11-16 |
| 批次 | F5.3 |
| 设计基线 | `ops/mind-runtime/ludens-mindruntime-f5-context-lifecycle-development-zh.md` |
| 实施记录 | `docs/tasks/mind-runtime-f5.md` |
| 相关 ADR | `docs/adr/0005-context-engine-p3.md`, `docs/adr/0014-context-state-artifact-lifecycle.md`, `docs/adr/0015-working-context-workspace.md` |

## Context

F5.1 提供可恢复的 Tool Result 引用，F5.2 提供有界、版本化的工作区。Agent
仍需要把读到的资料变成带证据范围的结构化任务结论，并保证：

- 结论只在对应 Tool Result 已经持久化后发布；
- 假引用、未读范围、夸大 coverage 和旧 revision 不能静默写入；
- 发布失败、CAS 冲突或进程中断不能删除原始资料或重复追加结论；
- “有引用”不等于“事实已证实”，提取与推断必须保持区别。

## Decision

1. **候选—发布两阶段**
   - `context__commit` 把 `DistillationDraft` 作为 pending candidate 写入
     工作区记录；工作区 revision 不变，工具返回
     `accepted_pending_commit`。
   - AgentLoop 在 Tool Result 持久化后的可等待接纳端口发布候选。发布使用
     `expectedRevision` CAS，并以 Tool Call id 作为 operationId 幂等。
   - 发布前不得释放正文；发布失败保留旧 revision、原始结果和候选。
   - ~~CAS 冲突保留候选并返回明确冲突~~（ADR 0018 取代：冲突候选先结算，
     不会应用到新 revision；发布以成功回执为准）。工具结果已持久化，下一次
     工作区读取显示当前 revision，由 Agent 决定重新分析或另存候选。
   - Run 开始与会话恢复时执行幂等对账：扫描 Transcript 中已持久化的
     `context__commit` 结果，通过 `getCandidate`/`publishCandidate` 发布
     仍待处理的候选；对账错误只报告，不丢候选。

2. **证据与 coverage 校验**
   - Runtime 从本 Session 已持久化的 `context__read` 页派生只读证据账本
     （artifact id、content hash、码点范围、是否读到末尾）。
   - 引用 F5.1 Artifact 的证据必须可解析、hash 一致，且声明的范围被已读页
     覆盖；完全没有读过或范围越界被拒绝。
   - `releaseCandidates` 只有存在完整读取页时才标记为可精简候选；F5.3 不
     删除正文，只记录资格。
   - 非 Artifact 引用（例如 P7/P8 声明来源）按“声明证据”保存，不冒充已
     验证读取；后续适配另行实现。
   - `reviewedRefs`/`omittedRefs`/`unresolved` 保存到工作区；unresolved
     同时进入 pendingQueries。extracted/inferred 类型和假设/适用条件保持。
   - Runtime 计算 `partialRefs`（来源 partial/unknown）和
     `unverifiedRefs`（无受信任解析器的非 Artifact 引用）；两者随工作区
     coverage 保存，避免把未验证内容伪装成已验证。证据可声明
     current/recent/historical/unknown 时效，保留为 Agent 声明，不升级为
     世界事实。
   - Runtime 只能证明结构、范围和版本，不能证明结论为真；状态不叫
     “事实已验证”。

3. **所有权、权限与边界**
   - 候选写入和发布都经过 Session 绑定的 fenced store；跨 Session 被拒绝。
   - `context__commit` 具有 `session` 副作用，不继承 F4 四工具默认授权；
     调用方 access policy 必须显式允许。`context-management` 包同时描述
     workspace 与 commit 工具。
   - 候选/工作区有界；损坏记录和未知格式 fail closed。
   - `context__workspace` update 仍是低层任务状态编辑；只有
     `context__commit` 执行读取范围/coverage 校验。

## Alternatives

- **工具 handler 中直接更新工作区**：Tool Result 尚未持久化时可能已发布，
  恢复时无法区分“已发布但模型未收到结果”。拒绝。
- **信任模型提供的引用和 coverage**：无法阻止假引用或未读全文的结论。
- **发布失败自动重试或覆盖新 revision**：隐藏 CAS 冲突；拒绝。
- **提交时自动摘要或调用额外模型**：引入隐藏成本和语义验证问题；F5.3 只
  接受 Agent 显式提交。
- **提交即删除原文**：违反 F5 的“精简不等于删除”；拒绝。

## Consequences

- 读 → 提交 → 发布链路可恢复；候选和原始结果都不会因发布失败丢失。
- 发布冲突需要 Agent 再次决策，不会自动覆盖。
- 证据校验只覆盖 F5.1 Artifact；P7/P8 原生引用尚未验证。
- 工作区 coverage/release 字段有界；概览仍只显示计数，详情按需读取。
- 手动 workspace update 仍可记录未经读取范围校验的条目；它们不被标记为
  已验证提交。

## Validation

- `packages/core/test/context-state/workspace-store.test.ts`：候选 staging、
  CAS 发布、幂等、候选/coverage/release 预算、损坏候选、重复 finding、
  fenced/文件持久化。
- `packages/core/test/context-state/distillation-tool.test.ts`：证据读取范围、
  hash、release 完整读取、多页/重叠页、非法参数、非 Artifact 声明证据。
- `packages/core/test/runtime/context-workspace.test.ts`：read → commit →
  publish → 下一 Model Call 可见新 revision。
- 覆盖率：`distillation-tool.ts` 100% line/function、94.67% branch；
  `workspace-store.ts` 99.96% line、97.41% branch、100% function。剩余
  branch 为一个 malformed read-page metadata 的短路防御分支，剩余 line
  为 draft finding 边界循环的防御性收尾；具体例外记录在任务文档 §5。

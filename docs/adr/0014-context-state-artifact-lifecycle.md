# ADR 0014 — Context State and Result Artifact Lifecycle

| 项目 | 内容 |
|---|---|
| 状态 | Accepted |
| 日期 | 2026-11-16 |
| 批次 | F5.1 |
| 设计基线 | `ops/mind-runtime/ludens-mindruntime-f5-context-lifecycle-development-zh.md` |
| 实施记录 | `docs/tasks/mind-runtime-f5.md` |
| 相关 ADR | `docs/adr/0005-context-engine-p3.md`, `docs/adr/0011-mind-runtime-composition.md`, `docs/adr/0013-system-tool-package-disclosure.md` |

## Context

F4 已解决“哪些工具与说明进入本次模型请求”。F5 需要解决“已经读到的
内容如何被引用、重新读取和停止重复占用上下文”。当前已持久化的长 Tool
Result 会在后续 Model Request 中重复出现；字符截断只能限制体积，不能
提供可恢复的来源、状态、版本或哈希。P1 Transcript 是追加式事实记录，
不能被请求层投影或摘要覆盖。

F5.1 只建立结果访问与接纳基础，不改变模型可见的请求内容。请求投影、
工作区、语义提炼和预算统一分别在 F5.2–F5.5 实现。

## Decision

1. **Transcript 是唯一权威正文存储**
   - 不复制长正文到第二套 blob；Artifact 是按引用读取的逻辑对象。
   - 引用是不透明、可验证的 `ctx-artifact:` 身份，由
     `(sessionId, messageId, contentHash)` 导出。
   - `contentHash` 为 UTF-8 字节的 SHA-256。范围单位是 Unicode 码点，
     页边界不会拆开代理对。
   - 游标绑定 artifact、hash 与下一偏移；跨 artifact 的游标被拒绝。

2. **持久化后的显式 await 接纳端口**
   - AgentLoop 在原始 Tool Result 持久化之后调用可选
     `acceptToolResults`，覆盖 `running` 与仅执行前缀的批次；未执行的
     deferred 调用不进入接纳。
   - 接纳不执行工具、不调用模型、不改变 Run 结果。取消信号传入端口；
     已取消时接纳空操作。
   - 接纳失败通过 `onToolResultAcceptanceError` 观察，不能把已成功执行
     的游戏行为改写为失败。
   - 接纳从 P1 读回本批次序列，核对 messageId、数量与内容哈希；读回
     失败时记录 `index_failed` 退化，但仍可基于可信内存批次建立索引。

3. **有界 Reader**
   - 启用 F5 时注册常驻 `context__read`，防止“正文已变成引用但读取工具
     不可发现”的死锁。
   - 每次读取同时受页码点上限、序列化响应字符上限和估算 Token 上限
     约束。页必须前进；无法容纳任何内容时返回明确的 `budget_exceeded`。
   - Reader 页结果标记 `contextArtifactPage`，不再被接纳成第二个
     Artifact，避免递归外置链。
   - 错误 envelope 与持久化 metadata 均有界，不携带原始正文。

4. **访问绑定，而非 bearer grant**
   - 读取要求可信 `sessionId`；跨 Session 引用被拒绝。调用方可提供
     `worldBindingKey`，与 Artifact 绑定不一致时拒绝。
   - 引用不授予权限，加载工具包也不授予权限。F5 的 `session` 副作用
     工具不继承 F4 四工具默认授权。
   - 跨子任务 delegation 授权不在 F5.1 增加维度；子任务 Session 的
     引用仍受 Session 绑定约束，显式委托授权留待 F5.3。

5. **有界、可重建的内存索引**
   - descriptor、messageId 映射与 sequence 缓存均受 `maxArtifacts`
     约束；淘汰不使引用失效，Reader 可从 Transcript 重新解析。
   - 不新增跨主机 Lease、分布式事务或独立持久化索引；重启恢复依赖 P1。

6. **默认关闭**
   - `contextState.enabled` 必须显式为 `true`。禁用时不注册 Reader、
     不接纳结果，兼容路径保持原行为。
   - 借用自定义 `ContextArtifactAccess` 时，默认 access 的 reader／
     binding 配置被拒绝，避免被静默忽略的配置项。

## Alternatives

- **复制正文到独立 blob 数据库**：增加双写、回收和权限边界复杂度；P1
  Transcript 已提供精确读取，F5.1 不采用。
- **直接改写 Transcript 的 Tool Result**：破坏忠实记录、工具配对和
  Provider 回传协议；禁止。
- **复用同步 `onToolBatchCommitted` 做异步接纳**：该回调只在完整、无
  `running`、无 deferred 的批次调用，覆盖不足；不采用。
- **无界 Reader 或自由文件读取器**：绕过预算与权限；不采用。
- **在 F5.1 自动生成摘要**：引入隐藏模型调用与语义事实验证问题；留待
  F5.3 的显式提交。

## Consequences

- 重启后引用仍可用，因为正文与哈希来自 P1；内存索引只是优化。
- 每个接纳批次增加一次 P1 读回；在文件后端是该批次序列范围的读取，
  用于防止错误序列、过期缓存与哈希冲突。
- F5.1 不产生 `resource_snapshot` 或 `research_report` 来源；P7/P8 适配
  在后续批次按需增加。
- F5.1 不改变模型可见请求；重复正文压缩在 F5.4 的显式投影后才生效。
- 工具批次的合计呈现预算与跨来源成本归因留待 F5.5；F5.1 只保证单个
  Reader 响应有界。
- `maxArtifacts` 与页／响应上限是可配置的保守保护，不是实测节省目标；
  百分比目标在基线测量后由 F5.5 确定。

## Validation

- `packages/core/test/context-state/artifact-access.test.ts`：接纳、幂等、
  冲突、读回失败、哈希／范围／游标错误、跨 Session／world 拒绝、
  Unicode／JSON 边界、响应字符与 Token 预算、重启恢复。
- `packages/core/test/agent/result-acceptance.test.ts`：await 顺序、
  running／deferred 批次、取消信号、失败观察。
- `packages/core/test/runtime/context-state.test.ts`：默认关闭、常驻
  Reader、接纳、退化上报、配置拒绝。
- 覆盖率（F5.1）：`artifact-access.ts` 100% line/function，≥97% branch；
  `tools.ts` 100% line/function，≥97% branch。
- 相关回归：AgentLoop、Context、Runtime、ToolPackage、Session 套件全部
  通过；全量 core 套件通过。

# P7 Extension Provider 操作手册

| 项目 | 内容 |
|---|---|
| 范围 | `@ludens/core/extensions` |
| 设计基线 | `ops/mind-runtime/ludens-mind-runtime-p7-external-cognition-final-implementation-zh.md` |
| ADR | `docs/adr/0009-external-cognitive-resources-p7.md` |
| 状态 | P7 A+B 接缝；真实后端接入需单独验收（C 级） |

本手册描述如何实现 Provider、Adapter 与组合层接线。它不授予权限，也不
规定 Agent 必须查询什么。

## 1. Provider 类型与来源

| kind | 查询方法 | `ContextEntry.source` | 文档引用 |
|---|---|---|---|
| `memory` | `search` | `memory` | 不允许 |
| `knowledge` | `search` / `read?` | `knowledge` | `knowledge` |
| `cognitive` | `query` | `cognitive` | 不允许 |
| `worldState` | `getCurrentState` | `world` | 不允许 |
| `capability` | `search` / `read?` / `list?` | `skill` | `skill` |

Provider 必须声明 `id`、`kind`、`scope`；adapter-scope 还必须声明
`adapterId`。不要用方法形状猜 kind。

Provider 返回的 entry/reference 身份在 P7 接收边界被命名空间化：

- `entry.id` 是 Provider 内局部标识，不必全局唯一。
- `entry.sourceId` 是 Provider 内文档标识；进入 P3 后变成规范文档身份。
- `DocumentReference.documentId` 是 Provider 内文档标识；`version`/
  `section`/`contentHash` 必须能定位实际版本/章节。
- 不要把任意文件路径或 URL 放进 `documentId`；通用 read 不接受任意路径。

## 2. 访问范围

`ResourceAccessContext` 由组合层创建，包含：

```text
sessionId + principalKey + binding?
binding = adapterId + worldKey + executionBindingKey
```

- `executionBindingKey` 从 P6 `ExecutionBinding {portId, scopeId}` 确定性派生。
- 工具参数与模型输出不得构造/覆盖这些字段。
- adapter-scope Provider 只在匹配 binding 下可见；general-scope 不表示
  可以读取所有 Session/世界的私有数据。
- 查询前落实访问范围，不先向后端查出全部数据再过滤。

## 3. 结果契约

Provider 查询返回：

```ts
{
  entries, references,
  completeness: "complete" | "partial",
  issues, truncated,
  nextCursor?
}
```

约束：

- `completeness` 只描述本次声明范围内是否所有目标 Provider 正常返回。
- 部分失败必须用 `partial` + `issues` 表达；不要返回空成功。
- `nextCursor` 只在确实有下一页时返回；不能凭返回条数猜。
- entry content/title/reference 数量、issue 数量/消息、cursor 长度都有
  硬上限；P7 还会应用本次调用的更紧预算。
- 非 worldState 不得声明 `freshness: current`；历史记忆/文档不是当前
  观察。缺少 `observedAt` 时不要把 `retrievedAt` 当作观察时间。
- DocumentReference 只用于真正的 knowledge/skill 来源；memory/world/
  cognitive 使用 entry/证据引用。

### 错误与取消

- 抛出错误 -> 该 Provider 失败；P7 保留其他成功 Provider 的数据并标记
  partial。全部失败 -> `provider_unavailable`。
- 超时 -> `provider_timeout`；调用方取消 -> `cancelled`；迟到结果不会被
  接纳。
- 错误消息必须脱敏；不要放凭据、连接串、完整堆栈或原始世界数据。
- 非法 entry/reference/issue 归属/大小 -> `provider_invalid_result`，
  整个 Provider 结果失败。

## 4. Read 语义

- `mode: "exact"` 必须提供 `version` 或 `contentHash` 锚点；Provider 返回
  的版本/章节/hash 必须与请求一致，否则 `resource_version_changed`。
- `mode: "latest"` 允许返回新版本；新 ref 会返回给调用方。
- P2 `resource__read` 省略 `mode` 时：ref 带 version/contentHash 即
  `exact`，无锚点才用 `latest`；显式 mode 始终优先。精确版本不可得时
  明确失败，不自动改读最新版。
- `null` 表示 Provider 确认资源不存在；`undefined` 是非法结果
  （`provider_invalid_result`），不能当作“不存在”。
- `nextCursor` 必须是 Provider 自己声明的续页游标；P7 会包装并绑定
  Provider/文档/version/section/hash/access/generation/catalogRevision。
- 正文超过本次 `maxReadChars` 时 P7 截断并标记；截断文本不能冒充完整原文，
  原始 `contentHash` 保留。
- Read 只路由到 `ref.providerId`；不得在 A 失败后转向 B 搜索同名 ID。

## 5. Capability / Skill

```ts
interface CapabilityDescriptor {
  id; ownerId; providerId?; name; description;
  kind: "skill" | "tool" | "api";
  availability; unavailableReason?; version?; tags?;
  documentRef?;
  usage:
    | { type: "guide"; relatedTools? }
    | { type: "tool"; executionToolName };
}
```

- `ownerId`/`providerId` 由注册/Provider 身份派生；descriptor 不能改写。
  对 L6.2 Skill Provider，二者都是 P7 Provider 身份（ADR 0019）；真实
  Registry owner 与声明式 implementation 身份在详情 metadata 中。
- guide Skill 不需要 `executionToolName`；它可以指导组合多个工具。
- tool Skill 必须指向当前 P2 工具视图；工具缺失/不可用时 P7 降级为
  `unavailable` 并保留原因。可用性仍受 P2 AccessPolicy 约束。
- `capability__list` 只返回轻量元数据；正文通过 `resource__read` 读取。
  它是分页投影：未显式 `limit` 时请求 12 项首页；`truncated: true` 表示还有
  下一页，调用方应继续携带 `nextCursor`，不要把首页当作完整目录。
- `availability: "unknown"` 可带 `availabilityReason`，只说明缺少可信
  binding/安装证明或版本信息不足；它不会把技能升级为可执行，也不代表不可用。
- `world__status` 是只读 P2 工具，等价于对 `worldState` 来源的一次无词项
  查询，但返回紧凑事实：`subject`、`property`、`value`、`status`、
  `freshness`、`provenance`、`observedAt`（可缺省）；结果级保留 `source`、
  `completeness`、`issues`、`truncated`、`nextCursor`。不返回 entry id、
  sourceId、metadata、references 或 ref；完整资源证据通过 `resource__query`
  （`worldState`）获取。stale 事实的 `observedAt` 取自 metadata 顶层
  `lastVerifiedAt`，没有数值时间时不伪造。
  它不选择目标或执行动作；没有 worldState provider 时标记为 unavailable，
  不暴露给模型。
- Memory / Knowledge：组合层保留 P3 自动检索端口，并用只读 P7 provider
  （`createMemoryResourceProvider` / `createKnowledgeResourceProvider`）提供
  `resource__query` 的显式检索；两者共享同一授权 provider 与 scope，P7 不写入、
  不改检索计划。P3 端口无续页游标，所以这两个 P7 查询/读取是单页的：后端返回
  cursor 时不伪造 `nextCursor`，而以 `cursor_not_supported` issue 说明无法续页；
  查询或读取显式传入 cursor 报 `unsupported_operation`。P3 诊断中未被 issue
  覆盖的失败/未查询子 provider 以 `provider_failed` / `provider_not_queried`
  issue 保留（归属当前 provider，原 id 放在有界消息中）。知识读取只支持
  `exact`，带锚点的 `latest` 报 `unsupported_operation`；必须带 version 或
  contentHash 锚点。
  `documentId` 可传 typed provider-local 值（如 `document:<key>`、`chunk:<key>`）
  或查询响应中的 canonical 文档身份。解码身份中的 `resourceType` 优先于 key
  文本；其他 Provider 的身份报 `binding_mismatch`，非文档身份和不支持的资源
  类型报 `invalid_input`。请求的 `ref.section` 字段报 `unsupported_operation`
  （P3 精确读取不提供章节切片）；`documentId` 中的 `section:<key>` 是合法的
  section 资源身份，不是该字段。Memory 条目不暴露无法读取的文档引用或
  sourceId；P3 evidence
  reference ids 放在 entry metadata 的 `evidenceReferenceIds`，provider 身份保留
  在 `metadata.resourceRef.providerId`。
- 读到 Skill 不等于自动执行；执行由 Agent 选择 P2/P6 工具。

### L6.2 Skill Discovery Provider

`@ludens/core/extensions` 的 `createSkillCapabilityProvider` 把
`@ludens/capabilities/discovery` 接到上述 `CapabilityProvider` 接缝：

```ts
const provider = createSkillCapabilityProvider({
  id: "skills",
  discovery,                         // 已绑定可信 RegistryContext
  contractResolver,                  // 可选：可信契约查找，用于按需读取 inputContract
  executionToolName: "skill__execute", // 可信组合配置，不能从 skillId 猜测
  // compatibility: "compatible_or_unknown"（默认）或 "all"（诊断）
});
```

- `search`/`list`/`read` 分别映射 Discovery 同名方法；P7 的 fan-out、
  cursor、timeout、cancel、response budget 仍由 `ResourceService` 管理。
- descriptor `kind` 固定 `"skill"`；`base`/`derived` 只在详情
  metadata，不能写入 P7 kind 或伪造 descriptor 字段。
- `usage.type: "tool"` 的 `executionToolName` 只来自构造时的可信
  string/resolver。映射缺失时该 Skill 被跳过，页面返回 partial +
  `execution_tool_unmapped`，不发明名称；工具未注册/未授权时仍由 P7
  resolver 降级为 `unavailable`。
- availability：incompatible → `unavailable`；compatible/unknown →
  `unknown`，直到 L6.4 证明可信 binding/安装可用。compatible 不代表
  可执行，descriptor 出现不代表授权。
- 精确读取只接受 `exact`；`latest` 返回 `unsupported_operation`，锚点
  不匹配返回 `null`。provider-local document id 通过公开的
  `decodeSkillDocumentId` 映射回四字段 `SkillRef`；P7 回传的 namespaced
  document/reference identity 会被解包，entry identity 与跨 provider
  identity 被拒绝。
- 注入可信 `contractResolver` 后，精确读取可带 `section: "inputContract"`，
  按该 Skill 文档声明的 `inputContract` 引用取回结构契约。返回内容逐层列出
  必填/可选字段、嵌套对象、数组元素与 `maxItems`、额外字段规则，并标记
  `Constraint source: trusted skill input contract`；该投影只描述契约形状，
  不含枚举、范围、单位或操作建议。
- 契约内容按 UTF-16 代码单元分页（不会拆分代理对）。单页上限为
  `min(maxSummaryChars, 本次 read 的 maxReadChars, maxResponseBytes, 3000)`；
  在代理对边界上最多多保留 1 个码元。`maxReadChars` 必须至少为 2，更小的
  上限无法在不拆分代理对的情况下表示一页，读取返回 `invalid_input`。
  极小的 `maxResponseBytes` 可能因响应序列化开销触发资源层截断并丢失
  `nextCursor`；请使用默认值或保证预算足够覆盖单页与 metadata。
  `truncated` + `nextCursor` 可继续读取，继续时必须重复
  `section: "inputContract"`。cursor 绑定契约 id/version 与 Skill
  contentHash；可信 resolver 必须保证同一 `(id, version)` 返回相同结构，
  否则分页偏移可能失配。
- `inputContract` section 仍以 Skill 的 `version` / `contentHash` 为锚；
  契约缺失、身份不符或 resolver 失败返回 `provider_unavailable`，其他
  section 返回 `unsupported_operation`。未注入 resolver 时整份文档读取
  不会声明 `inputContractSection`；即使声明，它只表示该 Provider 支持
  此 section，不表示当前文档的契约一定可读。
- Adapter 的枚举/范围约束（例如方向枚举和距离范围）来自 Adapter 操作手册，
  需由安装管线接入知识资产；Provider 不硬编码游戏规则。
- 默认 `compatible_or_unknown` 过滤 incompatible；`all` 用于诊断。
  `completeness: "complete"` 只表示本页读取成功，不表示目录已穷尽。
- 诊断消息有界，来源为可信的 in-repo Discovery 错误；不包含凭证、原始
  provider payload 或私有候选内容。
- 工具闭包绑定一个 `ResourceAccessContext`；Handler 校验
  `ToolCallContext.sessionId` 与绑定一致，跨 Session 安装/调用返回
  `resource_access_denied`。参数不暴露 sessionId，不能替代这项检查。

## 6. Adapter Manifest 与生命周期

```ts
interface GameAdapterManifest {
  adapterId; gameId; gameVersion?;
  extensionVersion; capabilities; eventTypes;
}
```

Adapter 可实现：

- `getToolProviders()`：返回 `ToolProviderPort[]`；P7 只读取工具定义，
  不调用嵌套 Provider 的 initialize/shutdown。
- `getResourceProviders()`：返回五类 Provider。
- `getEventSource()` + `getEventNormalizer()`：必须成对；订阅/解绑由
  组合层负责。
- `getExecutionPort()`：binding 必须与当前 `executionBindingKey` 一致；
  有 long-running 工具时应提供。
- `initialize()/shutdown()`：P7 每次激活/卸载调用一次。

激活顺序：

1. 注册候选（不可见）。
2. 预检 manifest/kind/身份/工具名/目录/事件/执行 binding。
3. Adapter initialize（超时）。
4. 组合层 `ExtensionLifecycleGuard` 独占窗口重新检查 blockers。
5. 提交工具注册与 Resource View，generation + 1。
6. 成功后开放新请求；失败回滚；回滚失败保持 admission closed。

`ExtensionLifecycleGuard` 必须由组合层实现，并共享 Run/查询/执行接纳窗口。
P7 在无守卫、in-flight 查询、另一个 active adapter 或 guard blockers 时
返回 `activation_blocked`；它不会自动取消执行、释放 unknown 占用或清空
P5 队列。

工具所有权：

- 只注销本 registration 注册且 handler 仍匹配的工具；同名不足以证明
  所有权。
- 同名冲突在提交前失败，不覆盖 Core 或别人的工具。
- `externalExecutionOwner: p6` 原样保留，不从 Skill 文本或模型参数推导。

## 7. 组合层接线清单

- [ ] 为每个 Session/绑定创建一份 Registry；不要全局共享可变 live view。
- [ ] 提供 `ResourceAccessContext`（含 binding）与 `ExtensionLifecycleGuard`。
- [ ] 注册通用 Provider / Adapter，再 `activate`，再 `getContextPorts()`。
- [ ] 只读显式查询视图若复用 caller 提供的 P3 端口，使用
      `adapter.resourceOnlyProviders` 注册；它们仍可被 `resource__query`
      查询，但不会遮蔽 caller 的自动检索端口。
- [ ] 将 `createResourceTools({service: registry})` 注册到 P2 ToolRegistry。
- [ ] P3 Context Engine 使用 `registry.getContextPorts()`。
- [ ] P5 订阅/解绑使用组合层捕获的 Source/Normalizer；不要用 live getter
      重新解释迟到回调。
- [ ] P6 Runtime 持有固定 ExecutionPort/binding；旧执行/通知解决前不要
      卸载旧 Adapter。
- [ ] 生产环境接入共享接纳窗口；T7 测试守卫不等于生产安全证明。
- [ ] 守卫覆盖整个 Run/Context Build（含两次 Port 查询之间），而不是只
      覆盖单次 Provider 调用；否则同一 Build 可能混用两代视图。
- [ ] `resource__read` 省略 mode 时的 exact/latest 规则由工具实现；不要
      在组合层重写或强制改成 latest。
- [ ] 工具实例只安装到其绑定的 Session ToolRegistry；跨 Session 复用
      必须经过明确的重新绑定/授权，不能只依赖闭包里的 AccessContext。

## 8. 真实后端接入（C 级）检查清单

- [ ] 连接、认证、超时、重试、取消语义可观察。
- [ ] 后端分页与 `nextCursor` 真实可用；不伪造“还有下一页”。
- [ ] 模型可见的 cursor 有独立预算或会话级短句柄；超限时明确报告无法
      继续分页，不声称已读完。SHA-256 摘要不是压缩或授权机制。
- [ ] 文档版本/章节/hash 与来源时间可追溯。
- [ ] 空间记忆绑定 worldKey、维度/坐标系与观察时间。
- [ ] 当前观察标注 `observedAt`；过期时返回 stale/unknown 或重新采样。
- [ ] 经济估计带依据、假设与不确定性，不直接改目标/权限。
- [ ] 失败、部分失败、取消、恢复与重新观察有测试证据。
- [ ] 未接入前不要写“生产可用”或“真实模型已证明 Skill 选择质量”。

## 9. 不支持的用法

- 通过 Provider 自动写入长期记忆、自动总结对话或调用未配置的模型服务。
- 用通用 `resource__read` 读取任意文件/URL。
- 用 Provider 结果覆盖 System/Runtime 指令、权限、目标或 Reasoning Mode。
- 用 P7 自动选择来源、重排跨来源结果或执行 Skill。
- 在 P7 内实现游戏地图、方块、配方或导航算法。

## 10. 错误码速查

| code | 含义 |
|---|---|
| `invalid_input` | 参数、Manifest、Provider 或工具定义不合法 |
| `provider_not_found` | 当前视图没有授权 Provider/来源 |
| `provider_unavailable` | 所有目标 Provider 失败或不可用 |
| `provider_timeout` | 查询/读取超时 |
| `provider_invalid_result` | Provider 返回非法/越权/超限结果 |
| `resource_not_found` | Read 确认资源不存在（null） |
| `resource_version_changed` | exact 版本/章节/hash 已变化 |
| `resource_access_denied` | 调用上下文/权限/limits 不匹配 |
| `unsupported_operation` | 该 Provider 不支持 read/list 等操作 |
| `binding_mismatch` | Adapter/Provider/ExecutionPort 与当前绑定不一致 |
| `stale_resource_view` | 调用或 cursor 属于旧 generation/catalog |
| `query_budget_exceeded` | 响应字节预算裁剪时作为 ResourceIssue 报告；条目/正文预算超限以截断标记，不作为异常抛出 |
| `adapter_not_found` | 未注册的 Adapter |
| `activation_blocked` | 生命周期守卫/在途请求/admission 关闭 |
| `tool_name_conflict` | 工具同名冲突 |
| `activation_failed` | 预检、initialize 或提交阶段失败 |
| `rollback_failed` | 激活失败且回滚不完整；admission 保持关闭 |
| `cleanup_failed` | Adapter/Tool 清理未完成，可 `retryCleanup` |
| `cancelled` | 调用被取消 |

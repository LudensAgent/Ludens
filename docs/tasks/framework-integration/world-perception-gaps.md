# 世界感知与能力可见性缺口

| 项目 | 内容 |
|---|---|
| 记录日期 | 2026-11-21（Asia/Shanghai） |
| 状态 | **In progress**。按 §4 批次推进 |
| 证据会话 | `ses_16acbe59-8eca-422c-bed7-fca07124d836`（数据目录 `E:/LudensAgent/ludens-minecraft-data-b19`） |
| 相关文档 | [已知问题：技能契约与缓存](known-issues-tool-contract-and-cache.md)、[Minecraft 宿主接线](../architecture/minecraft-integration-host-wiring.md) |

## 1. 现象

在一次 idle heartbeat Run 中，Agent 看到：

> No world state is available, and the only tools are four block/anvil skills with unknown availability.

随后它调用 `capability__list` 与 `resource__query`，仍然没有得到可用感知，最终没有做出游戏行动。

## 2. 根因（按影响排序）

### 2.1 世界查询是整串子串匹配

会话序号 1 的 `resource__query {source:"worldState", query:"current player state position inventory goals"}` 返回
`{"entries":[],"completeness":"complete","issues":[]}`。世界库
`deployment/worlds/curio-test-01.sqlite` 实际有 25 条投影，包括
`minecraft:self self.position`、`self.health`、`inventory.empty_slots`、
`environment.dimension` 等。

`worldProjectionTextMatches` 使用
`searchText.includes(text.toLowerCase())`（[projection.ts](../../../packages/cognitive-resources/src/world/projection.ts)），SQLite 后端使用
`instr(search_text, ?) > 0`（[backend.ts](../../../packages/cognitive-resources/src/world/sqlite/backend.ts)）。
整句不是任何 `search_text` 的子串，所以即使包含 “position”/“inventory” 也不命中；空结果没有说明“query 未匹配”。

### 2.2 能力目录首页只有 4 项

`capability__list {}` 返回 4 项（`anvil.operate`、`block.excavate`、
`block.mine`、`block.place`），`truncated:true`，带 `nextCursor`。
`DEFAULT_PAGE_SIZE = 4`（[resources.ts](../../../packages/core/src/extensions/resources.ts)）；注册表实际有 36 个
active release。模型没有跟随 cursor，把首页当成完整目录。

### 2.3 memory / knowledge 未进入 P7 资源视图

`packages/composition/src/cognition.ts` 为 memory/knowledge 创建了 P3
`contextPorts`，但 `providers` 数组只包含 worldState（条件）、spatial（条件）
和 cognitive；没有 memory/knowledge 的 P7 `ResourceProvider`。因此
`resource__query {source:"memory"}` 返回
`provider_not_found: no authorized memory provider is available`。

### 2.4 availability 的 unknown 缺原因

`capability-provider.ts` 的 `availabilityOf` 对 compatible/unknown 只返回
`availability:"unknown"`，没有说明是“缺少可信 binding 证明”。Agent 只能猜测
这些技能是否可执行。

### 2.5 没有直接的状态/感知入口

世界感知只能通过 `resource__query worldState` 的字面过滤；`look` 等技能在
能力目录后续页。没有只读的“当前世界/自身状态”工具，Agent 只能用自然语言
猜查询语法。

## 3. 修复目标

1. 世界查询支持分词匹配，并在无匹配时给出可读诊断。
2. 能力目录首页明确“这是分页”，并降低首页误判为完整目录的概率。
3. 把 memory/knowledge 以只读 P7 provider 接入 `resource__query`。
4. 给 `availability:"unknown"` 增加原因文本。
5. 新增只读 `world__status` 工具，返回有界当前世界事实，不选择目标或策略。

## 4. 批次与进度

| 批次 | 范围 | 状态 | 提交 |
|---|---|---|---|
| WP1 | 世界查询分词与空匹配诊断 | 完成 | `80423d8` |
| WP2 | capability__list 分页提示与默认页 | 完成 | 本批提交 |
| WP3 | P7 memory/knowledge provider | 完成 | 本批提交 |
| WP4 | availability reason | 完成 | 本批提交 |
| WP5 | world__status 只读工具 | 完成 | 本批提交 |
| WP6 | world__status 紧凑事实输出 | 完成 | 本批提交 |

**并行安排**：WP2 与 WP5 共用 `resource-tools.ts`、`reference.ts` 与
`resource-tools.test.ts`，按顺序合并为一条轨道；WP3 只改新 provider 模块、
`cognition.ts` 与其测试，WP4 只改 capability 类型/validation/provider，两者文件
不相交，可与 WP2/WP5 轨道并行。并行时各自运行聚焦测试与 `tsc --noEmit`，提交
按轨道分开；文档由主轨统一更新，避免同时编辑同一文件。

### WP1 — 世界查询分词与空匹配诊断

**范围**

- `packages/cognitive-resources/src/world/projection.ts`：新增共享的查询分词
  与匹配规则；空查询匹配全部，非空查询按去重后的词项做“任一命中”。
- `packages/cognitive-resources/src/world/sqlite/backend.ts`：SQL 使用同一分词
  规则（`instr(...) > 0 OR ...`），词项数有上限。
- `packages/core/src/extensions/world-state-resource-provider.ts`：过滤结果为空
  但世界存在事实时，返回一个可区分的诊断（例如 `query_no_match`），说明查询
  未命中而不是世界为空；不伪造事实。
- 测试：in-memory 与 SQLite 使用同一剧本；自然语言查询命中 `self.position` /
  `inventory`；空查询匹配全部；完全无关的查询返回空并带诊断。

**验收**：同一世界数据下，`"current player state position inventory goals"`
能返回 `self.position`/`inventory` 相关事实；无匹配时 `issues` 明确说明；既有
精确子串查询仍工作。

**实施记录（2026-11-21）**

- 修改：
  - `projection.ts`：新增 `worldProjectionQueryTerms`；去重、忽略不足 2 字符的词、
    最多 8 个词、剥离词项首尾标点；空/空白文本匹配全部，非空但无可用词项匹配无。
  - `sqlite/backend.ts`：使用同一分词器生成括号化的 `instr(...) OR ...`；非空但
    无词项时使用 `NO_MATCH`。
  - `world-state-resource-provider.ts`：文本过滤为空且世界仍有事实时追加
    `query_no_match` 诊断；探测有界（limit 1）、复用同一 scope/signal、跳过
    request cursor / provider cursor / diagnostics cursor；探测失败不推翻已成功的
    空查询。
  - `query.ts` 与实现注释同步公开语义。
- 测试：cognitive-resources 731/731、core world adapter 9/9、两包 `tsc --noEmit`
  通过；覆盖 `projection.ts` 100% 行 / 93.14% 分支 / 100% 函数（剩余为既有可选
  ref 分支）、`backend.ts` 99.04% / 97.17% / 100%、world provider 100% / 100% / 100%。
  验收 query 在内存与 SQLite 均命中 `self.position`/`inventory.empty_slots`；
  覆盖无词项、标点、去重、8 词上限、无匹配、cursor 与探测失败。
- 评审：`code-review`（Standards + Spec）2 轮 + 增量复核。修复：无词项误匹配全部、
  尾随标点、cursor 页误报、命令式诊断文本、acceptance query 未覆盖、探测失败
  推翻查询。
- 保留：任一命中是更宽松的检索语义，可能返回较多事实；不排序、不做语义检索；
  `query_no_match` 仅在世界确有无过滤事实时出现。

### WP2 — capability__list 分页提示与默认页

**范围**

- `packages/core/src/extensions/resource-tools.ts`：工具描述明确“单页；`truncated`
  时跟随 `nextCursor`”；无显式 `limit` 时使用更大的能力目录默认页（≤ `maxItems`）。
- `packages/core/src/tool-packages/reference.ts`：quick guide 同步。
- 测试：无 limit 时 handler 传入默认页大小；描述包含分页语义；分页 cursor 行为不变。

**验收**：首页不再是 4 项；模型可见说明明确要求继续读取；不改变资源查询的全局
`DEFAULT_PAGE_SIZE`。

**实施记录（2026-11-21）**

- 修改：`capability__list` 无显式 `limit` 时使用
  `DEFAULT_RESOURCE_QUERY_LIMITS.maxItems`（12）作为首页；工具描述与
  `resource-access`/`capability-access` quick guide 明确 `truncated: true` 时继续
  携带 `nextCursor`。全局 `resources.ts` 的 `DEFAULT_PAGE_SIZE` 保持 4。
- 测试：无 limit 时 provider 收到 12；描述含 `nextCursor`；分页 cursor 行为不变。

### WP3 — P7 memory/knowledge provider

**范围**

- 新增 `packages/core/src/extensions/context-port-resource-provider.ts`：把现有
  P3 `MemoryPort` / `KnowledgePort` 适配为 P7 `MemoryProvider` /
  `KnowledgeProvider`；只读，沿用 scope、条数上限、诊断与精确读取校验；返回
  provider-local 身份，避免资源层二次命名空间化。
- `packages/composition/src/cognition.ts`：把两个 provider 加入 `providers`。
- 测试：search/read 映射、诊断、身份解包、无 provider 的错误；composition 资源
  视图包含两个 provider。
- 文档：操作手册说明 memory/knowledge 的 P7 入口。

**验收**：`resource__query {source:"memory"}` 能返回该 Session 的授权记忆；
`source:"knowledge"` 能搜索并按引用精确读取；不写 memory、不改变 P3 检索计划。

**实施记录（2026-11-21）**

- 修改：
  - 新增 `context-port-resource-provider.ts`：`createMemoryResourceProvider` /
    `createKnowledgeResourceProvider` 把已授权的 P3 `MemoryPort` /
    `KnowledgePort` 适配为只读 P7 provider。仅转发 query/limit（按本次
    `maxItems` 收紧）/hints/signal，沿用 scope；不写 memory、不改检索计划、
    不发明 cursor。
  - 身份边界：P3 编码身份在返回前解包为带类型的 provider-local 文档 id
    （`document:` / `section:` / `chunk:`）。解码身份中的 `resourceType` 是权威
    值，不再按 key 文本猜测；不在 document/section/chunk 内的类型直接拒绝。
    知识精确读取接受 typed provider-local 或查询响应中的 canonical 文档身份，
    其他 Provider 身份报 `binding_mismatch`，非文档身份与不支持的资源类型报
    `invalid_input`，`ref.section` 字段与带锚点的 `latest` 报
    `unsupported_operation`（`documentId` 中的 `section:<key>` 仍是合法 section
    资源身份）；未锚定读取仍拒绝。P3 无续页游标：显式 cursor 报
    `unsupported_operation`，
    后端 cursor 以 `cursor_not_supported` issue 表达，不伪造 `nextCursor`。
    Memory 条目不暴露无法读取的合成文档 `sourceId` 或文档引用；evidence
    reference ids 保留在 metadata，原 provider 身份保留在
    `metadata.resourceRef.providerId`。
  - 诊断与分页：P3 `failedProviderIds` / `notQueriedProviderIds` 中未被 issue
    覆盖的项以 `provider_failed` / `provider_not_queried` 保留（归属到当前
    provider，原 id 放进有界消息）；后端 cursor 以 `cursor_not_supported`
    issue 表达，`truncated` 同时置位；显式 cursor 报 `unsupported_operation`。
  - 精确读取：P3 结果可合法省略 revision；contentHash 已由 P3 校验时回显
    请求的 revision，避免 P7 边界误报 `resource_version_changed`。
  - `cognition.ts`：复用同一 P3 端口创建两个 P7 provider。`session-runtime.ts`
    通过新的 `adapter.resourceOnlyProviders` 注册它们；Runtime 将它们保留在
    显式资源视图，但从 adapter 自动检索端口排除。`context-router` 的
    `providerIds` 过滤确保 P3 查询不会选中被排除的 provider，因此 caller 的
    P3 端口继续服务自动检索。ADR 0020 增加 §10，记录只读 P7 显式查询视图与
    P3 自动检索并存的边界（不是同一路径的双重检索）。
- 测试：provider 22/22；`cognition` 7/7；core extensions 287/287；
  `runtime/adapter` 17/17；composition 766/766；core 全量 2163/2163；core 与
  composition `tsc --noEmit` 通过。新模块覆盖 100% 行 / 98.50% 分支 / 100%
  函数；未覆盖分支为诊断 id 长度上限与“P3 精确读取结果缺少 contentHash”的
  防御回退（P3 合同保证 contentHash 存在）。version-only / contentHash-only
  读取路径均已覆盖。
- 评审：`code-review`（Standards + Spec）8 轮。修复：取消分支与跨 provider
  ref 未覆盖、迟到结果未验证、canonical 文档身份被二次嵌套、外来/非文档身份
  被再次命名空间化、`section` 被静默丢弃、memory 暴露不可读的合成文档引用与
  evidence 二次编码、解码类型被 key 文本覆盖（ADR 0020）、`latest`/cursor/
  truncated 语义不明确、诊断 provider id 丢失与错误归属、revision 省略被误报
  版本变化、P7 视图遮蔽 caller 自动检索端口、重复的 search 管线、手册错误码
  与实现不一致、新配置校验分支未覆盖、malformed provider 触发 TypeError、
  `ref.section` 与 `documentId` section 身份文档表述含混、version-only/
  contentHash-only 读取路径未覆盖且覆盖说明不准确。
- 保留：P3 端口无 cursor，因此不返回 `nextCursor`；memory 条目的证据引用不再
  放进 entry references（那是文档连接），原 P3 reference ids 保留在
  `metadata.evidenceReferenceIds`，不转成可读取的 DocumentReference。

### WP4 — availability reason

**范围**

- `CapabilityDescriptor` 增加可选 `availabilityReason`；能力 provider 对
  compatible/unknown 给出“缺少可信 binding 证明”等原因；validation 与工具输出
  同步。
- 测试：unknown 带原因；incompatible 仍用 `unavailableReason`；超长原因被拒绝。

**验收**：Agent 能看到 unknown 的原因；不把 unknown 升级为 available；不改变执行
权限。

**实施记录（2026-11-21）**

- 修改：`CapabilityDescriptor` 增加可选 `availabilityReason`；能力 provider 为
  compatible、actual-version-unavailable、scheme-mismatch 三种 unknown 情形给出
  事实性原因（≤300 字符），incompatible 仍只用 `unavailableReason`；validation
  只允许 `availability === "unknown"` 时携带该字段；resolver 降级为 unavailable
  时移除旧原因。
- 测试：compatible/unknown/scheme-mismatch 原因、incompatible 无原因、列表投影、
  非字符串/超长/错误 availability 拒绝、resolver 降级后无残留；聚焦覆盖
  `capability-provider.ts` 100% 行 / 99.58% 分支 / 100% 函数。
- 评审：`code-review`（Standards + Spec）2 轮。修复：resolver 降级残留原因、
  validation 未限制 availability。
- 保留：`availabilityReason` 只是“为何未证明可用”的事实；它不升级 availability、
  不授予执行权限。

### WP5 — world__status 只读工具

**范围**

- 新增 worldState 的只读状态工具（`world__status`）：调用现有
  `ResourceService.query({source:"worldState", query:""})`，返回有界当前事实；
  不按游戏内容选择目标，不触发执行。
- 注册到常驻工具、访问策略与 reference 工具包；描述说明这是只读事实快照，不是
  行动建议。
- 测试：返回 entries/references/issues；无 provider 时返回失败事实；limit 有界；
  sideEffect 只读；不改变资源查询语义。

**验收**：在无字面 query 的情况下，Agent 一次调用即可看到当前自身/环境事实；
结果仍带来源、时效和截断信息。

**实施记录（2026-11-21）**

- 修改：新增 `world__status` 只读工具与 `createWorldStatusTool` 工厂；以
  `source:"worldState", query:""`、默认/上限 `maxItems`（12）和可选 `cursor`
  调用 `ResourceService.query`，复用统一的序列化/预算/错误管线。Runtime 在
  Adapter 激活后按 `GameExtensionRegistry.hasProvider("worldState")` 注册该工具；
  无 provider 时标记 `unavailable`（不进入模型工具列表）。Subagent 委派按授权
  provider 计算可用性。常驻工具、访问策略与独立 `world-status` reference 工具包
  已接线；`resource-access` 不包含该工具，避免无 worldState 时整包不可加载。
- 测试：可用/不可用、默认与显式 limit、超限 clamp、cursor 续读、
  entries/references/issues/truncated、跨 Session 拒绝、预算失败；资源工具
  99.67% 行 / 98.44% 分支 / 100% 函数。
- 评审：`code-review`（Standards + Spec）2 轮。修复：无 provider 时工具不应
  可执行、limit 未 clamp、cursor 不连续、工具包不可加载、重复查询管线。
- 保留：`createResourceTools` 的 `worldStateAvailable` 默认 false；直接调用者
  需显式传入，否则 fail-closed 为 unavailable。`hasProvider` 只表示已提交视图。

### WP6 — world__status 紧凑事实输出

**范围**

- `world__status` 的模型可见输出改为紧凑事实：`subject`、`property`、
  `value`、`status`、`freshness`、`provenance`、`observedAt`（可缺省）；不
  返回 entry id、sourceId、metadata、references、ref。
- 结果级保留 `source`、`completeness`、`issues`、`truncated`、`nextCursor`；
  完整资源证据仍可用 `resource__query worldState` 获取。
- 保留 12 条单页；紧凑后 12 条约 3.0KB，不再需要为预算缩减条数。
- 测试：字段投影、无 metadata 时的回退、完整身份字段不出现、cursor/limit 行为
  不变；工具描述与 quick guide 同步。

**验收**：同样的 12 条世界事实不再包含不可读/重复身份字段；单条 tool result
从约 20KB 降到约 3.0KB；`resource__query` 的完整输出不变。

**实施记录（2026-11-21）**

- 修改：`resource-tools.ts` 增加 world 状态专用 `serializedWorldStatus` 与
  `compactWorldFact`；`completeQuery` 接受可选 serializer，`resource__query`
  仍使用完整序列化。`world__status` 版本升至 1.1.0，描述说明完整证据需用
  `resource__query`。`reference.ts` world-status quick guide 同步。
- 实测同一条日志数据：12 条从 20,062 字节 / 约 9,340 tokens 降到 2,995 字节 /
  约 1,575 tokens（含 provenance），约减少 85%；条数仍为 12，避免按存储顺序
  缩减后丢失 `self.health` 等自身状态。
- 测试：资源工具 19/19；core 全量 2164/2164；composition 766/766；core 与
  composition `tsc --noEmit` 通过。覆盖有 metadata 与无 metadata 的投影、title fallback、
  name-only property、stale 顶层 `lastVerifiedAt`、无可解析观测时间、
  provenance、完整身份字段缺席、cursor 与 limit 行为不变；新增 12 条富条目
  对比测试，要求紧凑输出 <4KB 且小于完整 `resource__query` 输出的 1/3；工具
  描述与 world-status quick guide 的 compact/`resource__query` 文案有断言。
  `resource-tools.ts` 覆盖 99.73% 行 / 95.51% 分支 / 100% 函数；未覆盖的
  534–535 是 `capability__list` 的最终字节预算防御分支——资源层已先按同一预算
  裁剪页面，该分支无法通过公开 seam 触发，作为已记录例外。
- 评审：`code-review`（Standards + Spec）2 轮 PASS；修复了 stale
  `observedAt`、fallback/边界测试、provenance 与文档数字。
- 保留：position/block 等 `json ...` 值仍是类型标记而不是展开值；这是世界模型
  投影内容的问题，不在本批改；条数与排序仍可后续调整。

## 5. 边界

- 所有改动只提供事实、能力与反馈；不选择目标、不自动采集/移动/战斗。
- 世界查询分词是检索语义，不改变事实内容；无匹配诊断不伪造事实。
- 新工具只读，不授予执行、预算或目标。
- 不把 Minecraft 专有名称写入 Core；`world__status` 使用通用世界状态来源。

## 6. 变更记录

- 2026-11-21 创建，记录会话证据、五个根因与批次计划。
- 2026-11-21 完成 WP1。世界查询按词项任一命中，空/无词项语义明确；P7 provider 在
  无匹配但世界有事实时返回 `query_no_match` 诊断。见本文件 §4 WP1 记录。
- 2026-11-21 完成 WP4。`availability:"unknown"` 带事实性 `availabilityReason`；
  incompatible 仍用 `unavailableReason`；resolver 降级不保留旧原因。见 §4 WP4 记录。
- 2026-11-21 完成 WP2 与 WP5。能力目录首页为 12 项并明确 cursor；新增只读
  `world__status`，按已提交 provider 视图决定可用性，支持 cursor 续读。见 §4 WP2/WP5 记录。
- 2026-11-21 完成 WP3。memory/knowledge 以只读 P7 provider 接入
  `resource__query`；身份解包与精确读取边界显式化，不暴露不可读文档引用。见
  §4 WP3 记录。
- 2026-11-21 完成 WP6。`world__status` 改为紧凑事实输出，12 条从约 20KB /
  9.3k tokens 降到约 3.0KB / 1.6k tokens；完整证据仍走 `resource__query`。

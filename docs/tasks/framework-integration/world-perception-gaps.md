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
| WP3 | P7 memory/knowledge provider | 待实施（并行轨道） | — |
| WP4 | availability reason | 完成 | 本批提交 |
| WP5 | world__status 只读工具 | 完成 | 本批提交 |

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

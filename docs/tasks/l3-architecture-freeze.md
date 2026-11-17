# L3 Architecture Freeze — 任务台账

> **任务性质**：跨层架构决策与公共合同冻结，不是实现 L3 Adapter，不重写
> L4/L5/L6，不新增运行时组件。
> **执行依据**：外部指导文档
> `ludens-l3-architecture-freeze-implementation-guide-zh.md`
> （2026-11-18）；本文件是唯一实施台账。
> **目标分支**：`integration/l3-platform`。
> **前置基线**：PC-0～PC-7 整合完成；PC-5 Adapter EventSource per-Session
> binding 已完成；L6.6-A 集成冻结已记录（B 仍 Blocked）。
> **范围外**：L4-CG、L5.4–L5.6、L6.6-B、Minecraft Adapter/Base Skill 编码、
> Mineflayer 接入、Knowledge 批量导入、真实 E4/E5 验收。
> **本阶段规则**：只读代码、只写文档；不实现 Package Loader；不新增公共
> TypeScript API；不修改 L4/L5/L6/Core 运行时代码。
> **提交规则**：每批次完成 Review→Fix→复审；文档提交统一放到最后，一次
> docs commit（用户指示）。批次状态必须反映实际完成情况。

---

## 1. 当前问题与根因

### 1.1 现象

平台已具备 L4 执行合同、L5 认知资源、L6 Skill 资产、Core 组合与 P5
事件绑定，但没有一个**游戏接入单元**的稳定合同：

- 没有 Game Integration Package 的 manifest、资产布局、版本与完整性
  定义；
- 没有从包资产到 L5.2 Knowledge ingestion、L6 `registerBase` 的标准
  映射；
- `BaseImplementationIdentity` 的 `registrationId` 由 L6 从精确
  `SkillRef` 派生，其余四个字段（`providerRegistrationRevision`、
  `bindingKey`、`implementationId`、`implementationVersion`）来自
  注册输入并由 L4 精确匹配；缺少“实现身份一致性”之外的**可信构建
  路径**（代码真实性、运行时兼容）；
- 环境身份（package / adapter / game / environment / world / generation /
  port / environmentBinding / sourceEpoch）没有唯一映射模型，存在隐式
  等同风险；
- 一个 Adapter 实例与多个 Session、共享 SDK 连接、事件源、观察缓存、
  operation ledger 的所有权关系未冻结；
- 首个真实 Adapter 的可执行代码信任模型未选择；
- 旧 `GameAdapterPort.getExecutionPort()` 与
  `events.sourcesForSession` 的推荐接线未给出明确处置。

### 1.2 根因

1. L4/L5/L6 各自只冻结了本层合同，没有跨层“游戏接入资产”合同。
2. PC 整合阶段只完成了资产归属矩阵与 Open Decisions
   （`docs/tasks/platform-consolidation.md` PC-7），尚未形成可执行规格。
3. L6.6-A 冻结的是 Minecraft 参考 Adapter 的**候选**映射，不是通用 L3
   包格式；两者不能互相替代。
4. 多处身份在代码中已经存在，但没有明确“谁是权威、谁派生、谁不能
   默认相等”。这属于设计缺口，不是实现缺陷。

### 1.3 处理原则

- 复用现有合同，不创建第二 Registry / Runtime / Event Bus /
  ResourceService。
- 只冻结 L3 边界；游戏差异留在 L3 包与 Adapter。
- 每个结论标记 `Frozen` / `Reuse` / `Deferred` / `Rejected`，不得把
  Deferred 写成 Frozen。
- 文档中的代码事实必须能指向当前符号；不复制猜测类型。
- 发现需要改变既有合同或跨层行为时，停止并请求批准。

---

## 2. 输入事实与既有记录

本阶段不重复 PC-4/PC-7 的完整审计，直接采用并核对以下记录：

| 来源 | 用途 |
|---|---|
| `docs/tasks/platform-consolidation.md` §PC-4、§PC-7 | 跨层审计事实、资产所有权矩阵、16 项 Open Decisions |
| `docs/tasks/l6-6-a-baseline-and-integration-freeze.md` §3、§5 | Core/Skill 接缝、Adapter Port 映射、环境身份、事件源候选冻结 |
| `docs/adr/0019-capabilities-package-and-execution-boundaries.md` | 包边界、Skill/IR/Resolver、三层授权、事件身份 |
| `docs/adr/0020-cognitive-resources-package-and-provider-contracts.md` | L5 领域 Provider 与依赖方向 |
| `docs/adr/0021`～`0023` | Memory / Knowledge / World 存储与状态语义 |
| `docs/tasks/l4-execution-a-f-finalization.md` | L4 执行器、恢复、未知语义 |
| `docs/tasks/l5-cognitive-resources.md`、`docs/tasks/l6-capability-system.md` | L5/L6 唯一领域台账与门禁状态 |

已核对的基线（2026-11-18）：

- 分支 `integration/l3-platform`；任务开始时 HEAD `41debeb`，工作区干净。
- 代码基线为 PC-7 结束状态；`fc19c10` 的 per-Session Adapter binding
  修复已包含在历史中。
- 四个 workspace：`capabilities`、`cognitive-resources`、`core`、
  `execution`。

---

## 3. 改进方案与批次

本阶段按指导文档 L3-A～L3-G 推进。文档批次之间存在依赖，但互不依赖的
事实核对可并行；决策在 L3-G 汇总。

| 批次 | 目标 | 交付物 | 通过条件 | 状态 |
|---|---|---|---|---|
| L3-A | 现有合同清单 | `docs/architecture/l3-existing-contract-inventory.md` | 每项有代码符号依据；区分 Existing/Reuse/Decision/Gap/Deferred；双轴 Review PASS | 完成（Review PASS） |
| L3-B | 资产所有权与包格式 | `docs/architecture/l3-game-integration-package-spec.md`；manifest schema 草案 | 无第二 Registry；声明与管理分离；信任边界明确；三轴 Review PASS | 完成（三轴 Review PASS） |
| L3-C | Skill / Implementation 合同 | `docs/architecture/l3-skill-implementation-binding.md` | Agent→Skill→L4→Adapter→Atomic Action 链路无歧义；身份/取消/unknown 冻结；三轴 Review PASS | 完成（三轴 Review PASS） |
| L3-D | 环境 / 观察 / 事件合同 | `docs/architecture/l3-environment-observation-event-contract.md` | 无隐式身份等同；观察/事件边界清晰；PC-5 语义不被无依据改变；三轴 Review PASS | 完成（三轴 Review PASS） |
| L3-E | 组合与信任边界 | `docs/architecture/l3-composition-and-trust-boundary.md` | 无重复 Runtime/Registry/Event Bus；生命周期与回滚明确；三轴 Review PASS | 完成（三轴 Review PASS） |
| L3-F | 跨游戏通用性审查 | `docs/architecture/l3-cross-game-generality-review.md` | 三种差异明显的虚拟游戏均可由同一套 L4/L5/L6/Core 合同表达；三轴 Review PASS | 完成（三轴 Review PASS） |
| L3-G | 最终冻结 | `docs/architecture/l3-game-integration-architecture.md`；ADR；本台账收尾 | Frozen/Reuse/Deferred/Rejected 完整；三轴 Review PASS | 完成（三轴 Review PASS） |

每批次的执行顺序（用户要求）：

```text
读取本台账 → 只做当前批次 → 核对相关文档/符号
  → 运行相关检查（文档引用、类型检查按需）
  → code-review skill（Standards + Spec）
  → 架构设计审查（codebase-design，适用于 B/C/D/E/F/G）
  → 修复有效问题
  → delta review
  → 更新本台账
```

- 本阶段是文档阶段，不新增运行时测试。
- 允许的最小检查：文档引用的文件/符号存在性、`npm run typecheck`
  基线（不因文档批次变化）、Markdown 链接/路径可解析。
- 已知无法运行：真实 Adapter、真实游戏、真实模型；不得声称 E4/E5。

---

## 4. 验收标准（Definition of Done）

以指导文档 §18 为准，逐项在 L3-G 关闭。摘要：

### 4.1 架构边界

- [ ] L3 职责与 L4/L5/L6/Core 边界明确。
- [ ] Atomic Action / Base Skill / Derived Skill 术语与调用层级冻结。
- [ ] Agent 的主要动作入口是 Skill。
- [ ] L4 不依赖 Minecraft-specific action vocabulary。
- [ ] L3 不拥有第二 Skill Registry / Knowledge Registry / Execution
      Runtime / Event Bus。

### 4.2 Package

- [ ] Manifest identity/schema/package/game/runtime/implementation/skill
      版本分离。
- [ ] Knowledge、Skill、Implementation、Observation、Event 资产目录与
      引用格式明确。
- [ ] 纯数据与可执行代码的信任边界明确。
- [ ] package dependency、integrity、provenance、upgrade/rollback 策略
      明确。
- [ ] Manifest 不授予执行权限。

### 4.3 Skill / Implementation

- [ ] Base Skill definition → L6 `registerBase` 路径明确。
- [ ] L6 `RegistryContext` 可信来源明确。
- [ ] SkillRef/contentHash/version 由 L6 管理。
- [ ] `BaseImplementationIdentity` 五字段映射明确。
- [ ] 身份一致性与代码真实性分开。
- [ ] L4 通过现有 `SkillAdapterPort` 调用。
- [ ] bounded operation / cancel / unknown / reconciliation 语义明确。
- [ ] Atomic Action 保持 Adapter 内部实现。

### 4.4 Knowledge / World

- [ ] Knowledge package assets → L5.2 ingestion 明确。
- [ ] 静态 Knowledge 与动态 Observation 分离。
- [ ] Observation → L5.3 trusted mapping 明确。
- [ ] Execution Report 保持 reported evidence。
- [ ] unknown / stale / unobserved 不混淆。
- [ ] 不建立第二份游戏真值数据库。

### 4.5 Environment / Event

- [ ] package / adapter / game / environment / world / generation 身份
      分离。
- [ ] `worldKey` / `worldId` / `environmentBindingId` / `portId` 映射
      明确。
- [ ] `sourceEpoch` 与 world generation 不混同。
- [ ] reconnect / epoch handover 语义明确。
- [ ] P5 per-Session binding 复用。
- [ ] shared source 与 Session binding ownership 明确。
- [ ] L5 cursor 与 P5 sequence 关系明确。

### 4.6 Composition / Security

- [ ] Core 组合责任明确。
- [ ] `GameAdapterPort` 与 `SkillAdapterPort` 边界明确。
- [ ] 旧 `getExecutionPort()` 有明确兼容/弃用决定。
- [ ] 是否需要共享合同包有代码证据。
- [ ] initialize / rollback / shutdown / borrowed-owned 规则明确。
- [ ] package 安装与执行授权分离。
- [ ] 可执行代码信任模型明确。

### 4.7 Generality / Review

- [ ] 至少三个差异明显的游戏完成合同演练。
- [ ] 无 Minecraft-specific 类型进入通用 L4。
- [ ] 所有设计结论区分 Frozen / Reuse / Deferred / Rejected。
- [ ] `code-review` PASS。
- [ ] 架构设计 Review PASS。
- [ ] L3 Open Decisions 和后续验证项完整。
- [ ] 未提前推进 L4-CG、L5.4–L5.6、L6.6-B。
- [ ] 文档与当前代码事实一致。

---

## 5. 设计决策状态标记

| 标记 | 含义 |
|---|---|
| Frozen | 本阶段已经决定，并给出理由与边界 |
| Reuse | 由现有合同承担，不新增 |
| Decision | 本阶段选择，但需要后续实现/真实 Adapter 验证才完整 |
| Gap | 现有合同无法表达，且本阶段不实现 |
| Deferred | 明确留给真实 Adapter 或后续阶段验证 |
| Rejected | 明确不采用的设计，并记录原因 |

`Existing` 只用于 L3-A 的“代码已存在”事实，不是 Frozen 的同义词。

L3-A 使用 `Existing` 表示“代码已存在”；其余批次统一使用上表。
`Existing` 不是 Frozen 的同义词：代码存在不等于合同已冻结。

---

## 6. Open Decisions 映射

PC-7 的正式列表仍是唯一权威，位于
`docs/tasks/platform-consolidation.md` §PC-7；本节只记录批次归属，
不复制决策文本，避免两处措辞漂移。

| PC-7 编号 | 主题关键词 | 批次 | 预期状态 |
|---|---|---|---|
| 1 | Package 身份/版本/依赖/完整性/审批 | L3-B、L3-E | Frozen / Deferred（签名/沙箱） |
| 2 | Knowledge asset → L5.2 | L3-B | Frozen / Reuse |
| 3 | Skill 声明 → `registerBase`；provider 关系 | L3-B、L3-C | Frozen |
| 4 | `BaseImplementationIdentity` 构建/升级 | L3-C | Frozen |
| 5 | Atomic Action 内部化 | L3-C | Frozen / Reuse |
| 6 | Observation vs event；可信映射 | L3-D | Frozen / Deferred（真实来源） |
| 7 | world/port/environment 身份映射 | L3-D | Frozen |
| 8 | 缺省 generation / 错误 generation | L3-D | Frozen 政策 / Deferred 代码强制 |
| 9 | sourceEpoch/sequence/replay | L3-D | Frozen / Reuse |
| 10 | L5 cursor ↔ P5 sequence | L3-D | Open Decision |
| 11 | 多 Session / 共享 Adapter 所有权 | L3-D、L3-E | Frozen |
| 12 | operation ledger 跨进程恢复 | L3-E | Deferred |
| 13 | P6/L4 `prepared` 统一 | 阶段外（L4-CG） | Deferred（记录归属） |
| 14 | 可执行代码信任/隔离/审批 | L3-B、L3-E | Frozen（同仓可信）/ Deferred（沙箱） |
| 15 | 安装与授权分离 | L3-C、L3-E | Frozen / Reuse |
| 16 | 独立版本与兼容矩阵 | L3-B、L3-C | Frozen |

---

## 7. 批次执行记录

> 每批次完成后在此记录：实际修改、审核轮次与结果、检查结果、遗留
> 问题、下一批次计划。未执行的内容不得标记完成。

### L3-A — Existing Contract Inventory

状态：完成（`code-review` Standards + Spec 双轴 delta review PASS）。

实际修改：

- 新建 `docs/architecture/l3-existing-contract-inventory.md`：
  L4/L6/L5/Core 合同清单、调用点、身份事实、生命周期事实、
  旧接口/兼容接口/无生产调用点分类。
- 新建本台账，记录问题、根因、批次、验收标准与 Open Decisions 归属。
- 未修改任何源码；未新增 API；未实现 Loader。

Review 第 1 轮（`code-review` Standards + Spec 双轴，基线 `41debeb`）：

- Spec findings（有效，已修复）：
  1. `SkillAdapterPort` 调用点缺失，原表只写“无实现”——补入 admission、
     L4 runtime、Core bridge 的真实调用点。
  2. 旧接口/兼容接口未标记——新增 §6.6。
  3. L5 ingestion、`WorldModelProvider.ingest`、execution evidence 的
     无生产调用点未标记——补入 §6.6。
  4. Core Runtime 生命周期只列接线行——新增 §6.5 `MindRuntimeInst` /
     `GameExtensionRegistry` / cleanup 接口表。
  5. 台账缺“具体修改项/实施进度”——本节补录。
- Standards findings（有效，已修复）：
  1. 台账 §1.1 把 `BaseImplementationIdentity` 五字段整体说成注册方
     声明；实际 `registrationId` 由 L6 派生——已改为精确表述。
  2. `AdapterOperationRequest` 字段名应为 `implementation`；
     `AdapterOperationResult` 漏 `operationId`——已修正。
  3. `SkillExecutionToolOptions` 行号 38→42，且不携带 grant；
     `SkillExecutionPortOptions` 行号 60→64——已修正。
  4. `WorldIdentity.adapterId` 与 `AdapterEnvironmentSnapshot.adapterId`
     一致性没有代码校验——已改标为 L3-D Decision，并记录代码只把
     `batch.world.adapterId` 作为 `expectedAdapterId`。
  5. 末节“验收”措辞把批次写成已接受——已改为“核对结果”，验收由
     复审与台账状态决定。
  6. `GameExtensionRegistry` 没有独立事件源/执行 Port 注册方法——已
     修正为 Adapter getter 读入。
  7. `contentMediaType` 字段名及 runtime anchor/生命周期行号偏差——已修正；
     delta review 又校正了 `runtime.ts:1764/1771/1772`、`:1851–1854`、
     `:2106/2109`、`:2131/2139`、`4389–4390` 与 `acceptance.ts:562`
     的最终偏移。
  8. `Rejected` 标记未在 legend 定义——已补入。
  9. Open Decisions 全表复制 PC-7——已改为编号映射并声明 PC-7 为
     唯一权威。

- 非阻塞判断项：
  - L3-A 的身份/所有权矩阵被标记为“当前事实”，最终映射与生命周期
    分别留给 L3-D/L3-E。
  - `skills` 与 `metadata` 的文档风格差异（L5 架构文档使用元数据表）
    已按仓库惯例补入元数据表。

Review 第 2 轮（delta，Standards + Spec 双轴）：

- Spec 轴：PASS（无阻塞项）；条件为修正 runtime/lifecycle 行号，
  已修正。
- Standards 轴：首轮 delta 报 1 个阻塞项（`runtime.ts:1767/1772/1773`
  仍偏差）与 3 个非阻塞项（worldSessionId 行号区间、台账 §7.1 引用、
  L5 ingest 的测试调用点）。全部已在最终修订中修复；Standards 轴
  复核确认 PASS。
- 两个轴均已明确 PASS；无遗留阻塞项。

检查：符号、字段与调用点按 HEAD `41debeb` 核对；行号是快照，两轮
review 校正了偏移；未运行 typecheck/test（无代码变更）；未执行真实
Adapter。

遗留：无阻塞项。最终 docs commit 尚未执行（按用户指示统一放到最后）。

下一批次：L3-B 包格式与资产所有权。

### L3-B — Asset Ownership & Package Format

状态：完成（Standards + Spec + `codebase-design` 首轮审查修复后，
三轴 delta 复审均 PASS）。

实际修改：

- 新建 `docs/architecture/l3-game-integration-package-spec.md`：
  package 逻辑布局、manifest 字段、版本维度、Knowledge/Contract/
  Base Skill/Derived Skill/Observation/Event/Runtime 资产描述、
  声明 vs L5/L6 计算边界、信任等级、完整性/依赖/升级/回滚、
  Rejected 设计与决策状态。
- 新建 `docs/architecture/schemas/ludens-game-manifest.schema.json`
  （草案，`manifestSchemaVersion: 1`）；无 loader、无 schema 校验器。
- 更新任务台账与 L3-A 清单中 `providerRegistrationRevision` 的批次
  归属说明。
- 未修改源码；未新增运行时 API；未实现 Loader。

首轮审查：

- Standards：FAIL（2 blocking + 5 non-blocking）。有效问题包括
  Knowledge `mediaType`→`contentMediaType` 映射缺失、ledger 状态
  未更新；schema 的 entrypoint/buildRef/gameSpecific/SemVer/path
  偏差。
- Spec：FAIL（5 类）。有效问题包括 §12.4 未回应、Knowledge
  authority/verification/publisher 映射缺失、`dependencyRefs`
  规则缺失、`RegisterBaseInput.contract` 未说明、重复注册语义错误、
  Contract 文件缺 `ref`、`revoke` 方法名错误、ledger 状态错误。
- codebase-design：BLOCKED（3 blocking + 4 non-blocking）。有效问题
  包括 `sourceRevision` 默认破坏 revision 幂等、contract id 不全局
  唯一、Adapter 身份双源无对账；以及 entrypoint/buildRef/gameSpecific/
  清单重复/providerRegistrationRevision 归属。

修复：

1. Knowledge 映射显式化：`mediaType`→`contentMediaType`、
   `authority`→`source.authority`、`verification`→`verification`；
   `sourceRevision` 缺省省略，不再默认 `packageVersion`；说明
   `knowledgeDocumentKey` 由 canonicalId 派生（`ingestion.ts:195`），
   revision 才受 sourceRevision 影响（`ingestion.ts:214`）。
2. Publisher provenance：L5 没有 publisher 字段；package provenance
   保留在 manifest/release，document-level publisher 变更 Deferred。
3. Contract：文件为完整 `ContractDefinition`（含 `ref`）；manifest
   清单必须一致；contract id 跨已安装 package 全局唯一，冲突 fail
   closed；observation/event id 同规则。
4. Adapter 身份对账表：manifest `adapterId/gameId/runtimeVersion`
   分别精确等于 Core `adapterId/gameId/extensionVersion`；不一致拒绝
   激活；移除无代码合同的 `adapterApiVersion`；移除 builtin 无调用
   路径的 `entrypoint`。
5. L6 注册语义：说明 L6 对任何重复精确 ref 抛 `identity_conflict`，
   幂等键是 `(actorId, mutationId)` + payload fingerprint；loader
   必须先读现有注册，只在 provider/contract/binding 完全一致时跳过
   `registerBase`。补 `RegisterBaseInput.contract` 必须等于
   `definition.execution.contract`。
6. `dependencyRefs` v1 规则：默认空；非空只能引用已安装依赖 package
   的精确 SkillRef（含 contentHash）；同包引用 Deferred。
7. `providerRegistrationRevision`：L3-B 只冻结“由 loader 计算、不含
   packageVersion、声明不变则不变”；精确公式/身份映射移到 L3-C。
8. 增加 §5.5 共享合同包评估：不预设新增包；由 L3-E 依据依赖图证据
   决定。
9. Schema：移除 `adapterApiVersion`/`entrypoint`/`buildRef`；收紧
   SemVer 前导零；明确 path ASCII 限制；`gameSpecific` 64 KiB 标注为
   loader 强制、schema 只表达属性数；补齐知识领域/合同/技能清单
   约束。
10. 台账状态更新；L3-B 仍未完成，delta 复审前不得标记 Complete。

检查：schema JSON 可解析；21 个本地 `$ref` 全部解析；已移除字段确认
不存在；未运行 JSON Schema 校验器（无依赖、无 loader）；未运行
typecheck/test（无代码变更）。

Delta 复审结果：

- Standards：首轮 2 blocking + 5 non-blocking 全部修复；delta PASS。
- Spec：首轮 5 类问题全部修复；delta PASS。
- codebase-design：首轮 3 blocking + 4 non-blocking 全部修复；
  delta PASS（无双所有权、身份歧义、反向依赖或第二 Registry）。
- 复审期间额外修正：Contract 文件的 `ref` 结构与 L6
  `readContractDefinition` 对齐；`inputContract`/`outputContract`
  必须存在于 `assets.contracts`；schema 删除重复的
  `contractReference` 定义。

检查：schema JSON 可解析；本地 `$ref` 全部解析（20/20）；已移除字段
确认不存在；SemVer 规则按规范测试样例核对；未运行 JSON Schema
校验器（无依赖、无 loader）；未运行 typecheck/test（无代码变更）。

遗留：无阻塞项。最终 docs commit 尚未执行（按用户指示统一放到最后）。

下一批次：L3-C Skill / Implementation Contract。

### L3-C — Skill / Implementation Contract

状态：完成（Standards + Spec + `codebase-design` 首轮审查修复后，
三轴 delta 复审均 PASS）。

实际修改：

- 新建 `docs/architecture/l3-skill-implementation-binding.md`：
  三层调用模型、Atomic Action 内部化、Base Skill 到 L6 注册路径、
  可信 RegistryContext、`providerRegistrationRevision` 公式、
  `BaseImplementationIdentity` 五字段、identity/authenticity/
  compatibility 分层、implementation catalog、bounded operation、
  取消/unknown/对账、报告分层、版本矩阵与 Rejected 设计。
- 未修改源码；未新增 API；未实现真实 Base Skill。

首轮审查：

- Standards：PASS（无 blocking）；提出 5 个精度问题（environment
  仅在 admission 检查、缺 providerId 与缺权限错误码区分、
  `sameEnvironment` 含 gameId、`validate`/unknown 行号）。
- Spec：FAIL。有效问题：多 provider/同一 SkillRef 规则未回答；
  兼容窗口未指定证明方；§3.4 用 `contract` 表达环境（越界到 L3-D）；
  catalog 三字段键不足；environment 检查范围错误；contentHash 变化
  不等于可注册 SkillRef；`canonicalizeJson` 仅 wildcard 内部 seam。
- codebase-design：FAIL（2 blocking + 4 non-blocking）。B1：
  implementation-only 升级在 L6 不可表达（`BaseRegistration` 不可变、
  无 rebind API）。B2：provider-wide `providerRegistrationRevision`
  与 L6 不可变注册/部分安装不一致，会产生混合 revision。非阻塞项：
  catalog 键、providerId 未单列、effectsKnown 措辞。

修复：

1. **B1（根因）**：v1 冻结“implementation binding 变化必须新增 Skill
   `version` → 新 `SkillRef` → 新注册”。同一 `(namespace, skillId,
   version)` 不同内容被 L6 `identity_conflict` 拒绝，因此不能只改
   contentHash。原地 rebind 标为 Gap/Rejected，需 L6 新合同 + 单独
   批准；本阶段不新增公共 API。兼容窗口改为“旧注册仍 active 且
   Adapter 仍提供旧五字段实现”，并写明证明方（L4/L3 composition/L6
   发布流程）。
2. **B2（根因）**：`providerRegistrationRevision` 改为
   **per-registration** 声明哈希（providerId + 精确 ref + implementation
   binding），不再使用 provider-wide 集合哈希。L6 没有 provider 级
   revision record；部分安装后混合 revision 是正常状态。L6.6-A §5.5
   的候选表述在 L3 冻结中细化；provider-wide 公式标为 Rejected。
3. 多 provider/同一 SkillRef：明确 L6 对任何已存在精确 ref 抛
   `identity_conflict`，第二个 Adapter 只能提供已注册 identity；
   不同实现必须用不同 Skill 版本/注册。
4. Implementation catalog 查找键改为完整五字段；说明
   `(bindingKey,implementationId,implementationVersion)` 会碰撞。
5. `providerId` 不单列进 identity：`registrationId` 全局唯一且包含
   精确 SkillRef；provider 所有权由 `BaseRegistration` 与 L6 生命周期
   检查。
6. `effectsKnown:false` 措辞改为“不是已知 effect 边界的成功”；记录
   L4 可能 `completed` + `completeness: unknown` +
   `stopReason: effect_boundary_unknown`。
7. 修正 environment 只在 admission 检查、`sameEnvironment` 含 gameId、
   `validate`/unknown 行号；`canonicalizeJson` 公共出口列为 Deferred。
8. Standards delta 发现一处错误：L6 `revokeRegistration`/release
   `disable` **不会**自动使已构建 material 失效；L4 admission 不读
   L6。已改为：旧 material 仍可执行，除非 Adapter 不再提供精确实现
   （`binding_unavailable`）、grant 撤销（`permission_denied`）或
   environment 变化（`stale_environment`）；`binding_unknown` 是 L6
   新解析错误，不是 L4 错误码。需要 revoke 立即阻止旧 material 时，
   由 L3-E 组合层实施失效策略。`BaseRegistration` 表述改为
   “ref/binding 不可变，status 可变”；并补正 `disable` 在无 release
   时会回退到 BaseRegistration 并将其置为 `disabled`
   （`registry.ts:1136`–`:1192`）。`revokeRegistration` 与 `disable`
   都可能改变注册状态，但都不自动使已构建 material 失效。
9. Spec delta 补充精度修正：`listAuthorized` 只用于找到现有精确
   ref，`getExact` 才返回 `aggregateRevision`；provider 所有权只在
   `revokeRegistration` 检查，release `disable` 只检查权限。

检查：引用按 HEAD `41debeb` 核对；未运行 typecheck/test（无代码
变更）。

Delta 复审结果：

- Standards：先因 revoke/disable 对已构建 material 的语义报 blocking，
  修复后 PASS；disable 回退到 BaseRegistration 的精度修正也确认。
- Spec：先因多 provider/同一 SkillRef、catalog 键、环境检查范围、
  版本 bump 等报 blocking，修复后 PASS；disable 回退修正后再次
  PASS。
- codebase-design：先报 B1（implementation-only 升级不可表达）与
  B2（provider-wide revision 混合），修复后 PASS。
- 最终无阻塞项。

检查：引用按 HEAD `41debeb` 核对；未运行 typecheck/test（无代码
变更）。未实现真实 Adapter/Base Skill。

遗留：无阻塞项。最终 docs commit 尚未执行（按用户指示统一放到最后）。

下一批次：L3-D Environment / Observation / Event Contract。

### L3-D — Environment / Observation / Event Contract

状态：完成（Standards + Spec + `codebase-design` 首轮审查修复后，
三轴 delta 复审均 PASS）。

实际修改：

- 新建 `docs/architecture/l3-environment-observation-event-contract.md`：
  身份链与所有权、禁止隐式映射、`environmentBindingId` 公式与失效、
  worldKey/worldId/generation、缺省 generation 政策、sourceId/
  sourceEpoch/sourceEventId/sequence、reconnect/epoch handover、
  Observation → L5.3 映射、Event → P5 per-Session binding、
  多 Session 所有权、L5 cursor 与 P5 sequence。
- 未修改源码；未新增 API；PC-5 binding 算法未改。

首轮审查：

- Standards：FAIL（3 blocking + 3 non-blocking）。身份表 P5 重建列与
  公式矛盾；adapterId/gameId 对 L4 material 的失效列错误；
  `inferred` 携带 derivation 的规则错误；source-binding 行号不精；
  示例含游戏专属词；台账引用声明未随修复复核。
- Spec：FAIL（3 blocking + 4 non-blocking）。environmentBinding 映射
  缺规范化/碰撞/持久化/迁移；Adapter 实例绑定粒度未决定；
  environmentBindingId 注入路径不可实现（信号携带该字段但无人
  stamping）；worldKey 用途表述错误；幂等键/trustedSourceIds/
  sequence 诊断不完整。
- codebase-design：FAIL（1 blocking + 5 non-blocking）。
  §2.3 与 §3.2 对“server reload 是否重建 P5 binding”矛盾；
  gameId/generation 双权威未给唯一注入者；per-Session source 无关闭
  钩子需写清；reconnect 前需刷新 sourceEpoch；若干行号偏差。

修复：

1. 身份表：packageId/adapterId/gameId 的 P5 列改为
   “是（经 environmentBindingId）”；adapterId/gameId 的 L4 列改为
   “是（stale_environment）”。
2. §3.2 世界切换表改为条件式：服务端重载但 generation 不变 → 仅
   reconnect；reset/generation 变化 → 重建 binding；无法判断 →
   fail closed。
3. `derived` 必须带 derivation；`inferred`/`observed`/`reported`
   不得携带（`world/validation.ts:879`–`:889`）。
4. environmentBindingId 增加规范化/碰撞/持久化/迁移规则：输入原值
   比较、元组冲突 fail closed、非持久主键、schema 版本变化重建。
5. Adapter 实例粒度：Adapter host 可管理多个显式 connection；每个
   connection 绑定一个世界/environmentRevision；player 进 scopeId；
   Session 不拥有连接/source；ledger/cache 按 connection 隔离。
6. environmentBindingId 注入：组合层在 `sourcesForSession` 包装
   normalizer，先调用 Adapter normalizer 再 stamping 可信值；Adapter
   不得自报；否则 `stale_binding` 永远触发。
7. 幂等键规则：事件派生用
   `sha256(sourceId+epoch+sourceEventId)`；snapshot 派生用稳定
   observationId；不得用 wall-clock/随机数/payload 相等去重。
8. trustedSourceIds：生产组合必须提供非空 allowlist；Adapter 可产生
   非 observed 来源而无 allowlist → fail closed；代码强制 Deferred。
9. worldKey 表述改为 Core 资源/工件作用域与 binding 相等性；L4 环境
   选择由 `sameEnvironment` 完成。
10. sequence 诊断：`<= lastSequence`（含重复编号）为
    `stale_sequence`。
11. 非阻塞：示例改为游戏无关；source-binding/ingress 行号精确化；
    reconnect 前刷新 `capabilities.sourceEpoch`；per-Session source
    无 close hook，由 owner 带外关闭；gameId/generation 明确组合层为
    唯一注入者。
12. Standards delta 发现事件幂等键不唯一：旧公式缺少
    subject/property/kind，且未处理缺失 sourceEventId。已改为完整
    observation 身份哈希；缺失 sourceEpoch/sourceEventId 时不得生成
    事件幂等键，只保证唯一 observationId 并放弃 exactly-once；
    snapshot retry 必须复用同一 snapshotSeq。stamping 措辞改为
    “包装层强制 + binding 第二道防线”，不再声称 Core 检查是唯一
    生效点。

检查：引用按 HEAD `41debeb` 复核；未运行 typecheck/test（无代码
变更）。

Delta 复审结果：

- Standards：先报 3 blocking（身份表 P5/L4 列、derived/inferred
  规则）并修复；delta 又发现事件幂等键不唯一，修复后 PASS。
- Spec：先报 3 blocking（environmentBinding 规范化/碰撞/持久化/
  迁移、Adapter 实例粒度、environmentBindingId stamping 路径）并
  修复；delta PASS。
- codebase-design：先报 1 blocking（§2.3 与 §3.2 对 server reload
  是否重建 binding 矛盾）并修复；delta PASS。
- L3-E 审查期间发现跨文档生命周期错误：Core 每个 Runtime 只有
  一个活动 Session，Session 关闭会调用 `adapter.shutdown`。L3-D 的
  “多个 Session 共享同一 Adapter/source 且 Session 关闭不关闭
  Adapter”按原文不可实现。已同步改为 **Adapter host + per-Runtime
  lease**：host 拥有 connection/ledger/cache/source；lease
  ref-count initialize/shutdown；Session 关闭只释放 lease/binding，
  不关闭共享 host。该修正同时更新 L3-E。
- 最终无阻塞项。

检查：引用按 HEAD `41debeb` 复核；未运行 typecheck/test（无代码
变更）。未实现真实 Adapter/世界/事件。

遗留：无阻塞项。最终 docs commit 尚未执行（按用户指示统一放到最后）。

下一批次：L3-E Composition & Trust Boundary。

### L3-E — Composition & Trust Boundary

状态：完成（Standards + Spec + `codebase-design` 首轮审查修复后，
三轴 delta 复审均 PASS）。

实际修改：

- 新建 `docs/architecture/l3-composition-and-trust-boundary.md`：
  唯一组合入口、Package Loader 职责/非职责、安装 saga 与失败回滚、
  Adapter runtime 创建/共享、Core 接线、grant authority、
  borrowed/owned 与 shutdown、可执行代码信任、旧 getExecutionPort
  处置、共享合同包结论、禁止重复组件。
- 未修改源码；未新增 API；未实现 Loader/真实组合根。

首轮审查：

- codebase-design：FAIL（1 blocking + 6 non-blocking）。B1：
  `readableNamespaces` 是 discovery 构造时的深冻结输入，没有运行时
  可变更新路径；文档“移除再恢复读取范围”不可实现，且省略等于
  fail-open。非阻塞：per-Session 安装窗口需部署级协调；SDK
  connection 所有权与 shutdown 描述冲突；initialize 失败后重试需
  新实例；install record 无 owner；§1 图把 Journal 放进 Runtime；
  step 6 与 §2.1(8) 重复。
- Standards：FAIL（1 blocking + 4 non-blocking）。B1：
  `createMindRuntimeInst` 不在构造时激活 Adapter；激活在 per-Session
  composition；一个 Runtime 只有一个活动 Session；Session 关闭会
  dispose composition 并调用 `adapter.shutdown`。因此“多 Session
  共享同一 Adapter/source”与“一个 Session 关闭不关闭 Adapter”按原文
  不可实现。非阻塞：grant 行号包歧义、step 8 可能读成安装授权、
  extension guard 窗口、L3-F 台账状态。
- Spec：FAIL（1 blocking + 2 minor）。同一个 Adapter lifecycle
  问题；另指出 initialize 是 per Session 而非“每个实例一次”、
  pending cleanup 只在 shutdown 失败时记录。

修复：

1. **B1**：Agent 面向的 discovery 必须在构造时显式传入
   `readableNamespaces` 允许列表（省略 = 不限制）。由于
   `generalProviders` 是构造期输入、`MindRuntimeInst` 没有 provider
   替换 API，安装隔离/激活提交改为：composition 持有固定身份的
   **委派 `CapabilityProvider`**，内部引用可原子替换的
   `SkillDiscovery`；隔离时换成排除目标 namespace 的 discovery，
   提交时换成包含它的 discovery。旧 discovery 只读、无 close hook，
   等 in-flight 调用结束后丢弃。discovery cursor 的
   `accessDigest`/catalog fingerprint 会 fail closed，旧游标不能
   跨范围复用。
2. **B2**：`ExtensionLifecycleGuard` 是 Runtime 内部构造、不是
   可注入选项；composition 不能依赖它做部署级暂停。改为
   composition 自己的部署级准入闸门：安装期间拒绝/串行化所有
   Session 的 run/工具/查询入口，并等待或中止活动 Run。
   `suspendSession` 不释放 Session 组合，不能当作替换机制。
3. **Adapter lifecycle（Standards/Spec blocking）**：改为
   **Adapter host + per-Runtime lease**。每个 Runtime 收到一个实现
   `GameAdapterPort` 的 lease；host 拥有 connection/ledger/cache/
   source。lease `initialize` 在每次 Session composition 时调用但
   幂等，第一个 lease 才 initialize host；lease `shutdown` 只释放
   引用，最后一个释放时 host 才关闭 owned connection。Session 关闭
   只释放自己的 lease/binding，不关闭共享 host/source。若 composition
   不做 lease/ref-count，则一 Runtime 一 Adapter 实例，不得跨
   Runtime 共享。明确 `createMindRuntimeInst` 不在构造时激活 Adapter，
   激活在 per-Session composition；一个 Runtime 只有一个活动 Session。
4. initialize 失败：successful shutdown 记入 `shutDownAdapters`，
   shutdown 失败才进入 pending cleanup/`retryCleanup`；重试必须用
   新 lease/实例或先 unregister。
5. 其他精度修正：grant 重检行号限定为
   `packages/execution/src/runtime.ts:895`–`:921`；step 8 明确
   “刷新操作者既有 grant 配置”不等于安装授权；L3-F 台账改为进行中。
6. connection 所有权：显式 borrowed（composition 持有，host
   shutdown 不关闭）或 owned（host 创建并在最后一个 lease 释放时
   关闭）；默认 borrowed，不得双重 close。
7. initialize 失败后重试必须用新 lease/实例或先 unregister/清理；
   正常 release 后的 lease 可以重新 acquire/initialize。
8. Loader 以数据返回 install record；composition 持久化；Loader
   不拥有 ledger。
9. §1 图改为 P6 ExecutionRuntime/Notice，Journal 由
   `context.execution.journal` 注入。
10. step 6 改为激活前最终 TOCTOU 复核，不再与预校验重复叙述。

Delta 复审结果：

- Standards：adapter lifecycle 修复（host + lease）通过；grant
  行号/step 8/guard/L3-F 台账问题修复；delta PASS。
- Spec：同一 lifecycle 修复通过；pending cleanup、per-Session
  initialize、install window 均核对；delta PASS。
- codebase-design：B1/B2 修复通过；lease 模型无双重 close/leak；
  delta PASS。
- 最终无阻塞项。

检查：引用按 HEAD `41debeb` 核对；未运行 typecheck/test（无代码
变更）。未实现 Loader/真实组合根。

遗留：无阻塞项。最终 docs commit 尚未执行（按用户指示统一放到最后）。

下一批次：L3-F Cross-Game Generality Review（交付物已写入）。

### L3-F — Cross-Game Generality Review

状态：完成（Standards + Spec + `codebase-design` 首轮审查修复后，
三轴 delta 复审均 PASS）。

实际修改：

- 新建 `docs/architecture/l3-cross-game-generality-review.md`：
  三种虚拟游戏（持续世界、回合制、2D 平台）的 Package、Base Skill、
  implementation binding、Atomic Action、observation/event、预算/
  取消/unknown/证据演练，以及通用合同对照矩阵和负向检查。
- 未修改源码；未新增 API；无真实 Adapter/游戏。

检查：合同引用按 HEAD `41debeb` 核对；未运行 typecheck/test。

首轮审查：

- codebase-design：PASS（无 blocking；5 个精度建议）。A/C 同属连续
  控制家族，矩阵不应说成三个正交模型；Package 段是字段摘要而非
  完整 manifest；没有案例真正省略 event source/world model；L4
  静态预算不含距离/超时/帧数/回合动作数；§7 “使用现有字段”过宽。
- Spec：PASS（无 blocking；5 个精度/完整性问题）。B 案例的
  Atomic Action/Base Skill 边界表述矛盾；per-turn 预算不是 L4
  `StaticBudgetGrant` 字段；回合号放在 `payload` 不符合 payload
  仅诊断；C 的局部反馈消费/证据不足；B/C 缺 `packageVersion`。
- Standards：PASS（无 blocking；4 个精度问题）。Manifest 摘要用了
  顶层 `gameId/adapterId/runtimeVersion`；A/C 的距离/时间/帧数仍被
  称为预算；`sourceId` 应为 `GameSignal.source`；`sourceEpoch` 不是
  per-session；"证明/PASS" 措辞可能被读成实现验收。

修复：

1. §1.2 明确 Package 段是字段摘要，完整实例还有 assets/integrity/
   provenance，gameId 在 game.gameId、adapter 字段在 adapter.*。
2. §5 增加说明：A/C 同属连续局部控制，差异在 effect 边界/事件
   节奏/可选 L5；B 提供回合提交边界。三者覆盖合同面，不是三个
   正交模型。
3. 预算说明：L4 `StaticBudgetRequest` 只有 closureNodes/maxDepth/
   maxCalls/maxLoopIterations；距离/超时/帧数/回合动作数是 Adapter
   内部边界，不是 L4 字段。
4. §6.2 明确省略检查不是第四案例；省略由可选 seam 保证。
5. §7 预算行改为“L4 静态预算 + Adapter 内部边界”。
6. B 案例澄清：`unit.move`/`unit.attack`/`turn.commit` 是 Base
   Skill；它们内部使用“选单位/发命令/确认/提交回合”原子动作；
   `turn.commit` 不是原子动作，输入明确包含本回合命令集合。
7. per-turn 动作数改为 Adapter 内部边界 / `reserveEffect` 拒绝
   （`effect_budget_exhausted`），不声称 L4 有 per-turn 字段。
8. 回合号改放到 `GameSignal.type`/`summary` 或
   `WorldObservation.sourceRevision`，不依赖 `payload` 进入上下文。
9. C 案例补充局部反馈消费：`invoke` 内部循环读取位置/速度/碰撞，
   调整输入时序；不创建 L4 子调用/IR 节点；证据为操作后帧观察 +
   operation result。
10. B/C Package 摘要补 `packageVersion`。
11. Manifest 摘要改用真实路径：`game.gameId`、
    `adapter.adapterId`、`adapter.runtimeVersion`。
12. A/C 预算段明确距离/时间/帧数是 Adapter 内部边界，不是 L4
    预算字段。
13. `sourceId` 改为 `GameSignal.source`；`sourceEpoch` 属于
    `GameEventSource`，不是 per-session；`observedAt` 不保证 wall
    clock。
14. 目的/结论措辞改为“检验/演练结果”，明确是 E0 静态映射，
    不是实现/验收证明。
15. Standards delta 发现 C 案例仍写 `sourceEpoch` 每会话；已改为
    随 `GameEventSource` 连接/世界轮换，不是 per-Session 身份。

Delta 复审：

- codebase-design：PASS（精度修正已核对）。
- Spec：PASS（B 边界、per-turn 预算、回合号位置、C 局部反馈、
  packageVersion 均已核对）。
- Standards：先发现 C 案例 `sourceEpoch` 仍写“每会话”，修正后
  PASS。
- 最终无阻塞项。

检查：合同引用按 HEAD `41debeb` 核对；未运行 typecheck/test（无
代码变更）。未实现真实 Adapter/游戏。

遗留：无阻塞项。最终 docs commit 尚未执行（按用户指示统一放到最后）。

下一批次：L3-G Final Architecture Freeze（已完成，见下）。

### L3-G — Final Architecture Freeze

状态：完成（Standards + Spec + `codebase-design` 首轮审查修复后，
三轴 delta 复审均 PASS）。

首轮审查：

- codebase-design：FAIL（1 blocking + 6 non-blocking）。Blocking：
  `environmentBindingId` 在 L3-D 使用 `"envbind:sha256:" + sha256(...)`，
  最终文档/ADR 写成裸 `sha256(...)`，同一身份字符串不一致。非阻塞：
  身份表所有权表述不精确；世界切换不应统一说“必须改变
  generation”；Gap/Deferred 分类重叠；spec-only Frozen 缺
  caveat；DoD “完成”需说明是冻结设计而非运行时强制；台账 L3-F
  有重复 delta 块与过期 “Standards 待回”。
- Standards：FAIL（1 blocking + 2 non-blocking）。Blocking：DoD
  “架构设计 Review PASS”行声称 L3-A 有三轴设计审查，但 L3-A 实际
  只有 Standards+Spec 双轴。非阻塞：台账 G 状态行过期；§6 的
  “Package Loader” 用了现在时。
- Spec：FAIL（1 blocking + 3 non-blocking）。Blocking：L3-B
  §7.2/§7.3 仍写“只 bump implementationVersion”和“registration/
  namespace 变化 → permission_denied/binding_unknown”，与 L3-C
  “必须新 Skill version/新注册”和“L4 不读 L6”直接矛盾。非阻塞：
  §11.6 Open Decisions 缺 canonicalizeJson/trustedSourceIds/
  environmentBindingId/多 connection；§9 缺 Environment identity
  行；§8 “package” 应为 packageId；台账 F 有重复 delta 块。

修复：

1. G/ADR 的 `environmentBindingId` 公式补回
   `"envbind:sha256:"` 前缀，与 L3-D 完全一致；世界切换改为
   “reset 改 generation，切服务器/存档改 worldKey/worldId”。
2. G §8 身份表：gameId 改为 Package 声明 + adapter 观察 +
   composition 注入；generation 改为 adapter 检测 + composition
   注入；bindingKey/implementationId/Version 改为 Package/Adapter
   声明 + L6 存储 + L4 精确匹配。
3. §11 增加分类口径（Gap/Deferred/Frozen 区别）；Deferred 补
   trustedSourceIds 强制、environmentBindingId 派生、Adapter
   lease/ref-count、canonicalizeJson 公共出口；L5 cursor 标为
   Decision；共享合同包注明“当前 Frozen: 不新增”。
4. ADR Deferred 补同样 caveat，并加 “Frozen 不等于已实现/已强制”。
5. G §12 DoD 增加“完成 = 冻结设计/规范，不等于运行时强制”说明。
6. 台账 L3-F 删除重复 delta 块与过期 “Standards 待回”。
7. **L3-B §7.2/§7.3 与 L3-C 对齐**：Adapter runtime/implementation
   change 改为“新 Skill version + 新绑定注册，不能只 bump
   implementationVersion”；删除“registration/namespace 变化 →
   permission_denied/binding_unknown”的 L4 失败表述，改为 L4 不读
   L6、旧 material 仅因 binding_unavailable/permission_denied/
   stale_environment 失效；新解析才可能返回 L6 binding_unknown。
8. DoD “架构设计 Review PASS”行改为 L3-B～F 完成、L3-A 不适用
   （双轴）、G 待复审。
9. §11.6 补 canonicalizeJson 公共出口、trustedSourceIds 强制、
   environmentBindingId 派生、多 connection 池化。
10. §9 补 Environment identity 所有权行；§8 的 “package” 改为
    packageId；§6 Loader 标为 planned。
11. 台账 G 状态行改为“首轮修复完成，delta 待审”。

实际修改：

- 新建 `docs/architecture/l3-game-integration-architecture.md`：
  L3 定位、执行模型、Package、Skill/Implementation 身份、环境/
  观察/事件、组合/信任、数据流、身份映射、所有权、版本矩阵、
  Frozen/Reuse/Deferred/Rejected/Gap、DoD 对照、下一阶段入口。
- 新建 `docs/adr/0024-l3-game-integration-and-environment-identity.md`
  （Proposed）：Context/Decision/Alternatives/Consequences/
  Validation/Deferred。
- 本台账收尾：批次状态、Review 记录、DoD 对照。
- 未修改源码；未新增 API；未实现 Loader/真实 Adapter。

Delta 复审结果：

- Standards：DoD “架构设计 Review”行修正、G 台账状态、Loader
  planned 措辞均核对；PASS。
- Spec：L3-B §7.2/§7.3 与 L3-C 对齐、§11.6 Open Decisions、§9
  Environment identity、§8 packageId、F 台账重复块均已核对；
  PASS。
- codebase-design：envbind 前缀、世界切换语义、身份表所有权、
  Gap/Deferred 分类、Frozen caveat、DoD 说明均已核对；PASS。
- 最终无阻塞项。

检查：引用按 HEAD `41debeb` 核对；未运行 typecheck/test（无代码
变更）。未实现 Loader/真实 Adapter。

遗留：无阻塞项。最终 docs commit 为本次提交（见 git log）。

### 最终 Review 汇总

| 批次 | 强制 `code-review` | 架构 `codebase-design` | 轮次 | 有效 findings | 最终 |
|---|---|---|---|---|---|
| L3-A | Standards + Spec | 不适用 | 2 | 全部修复 | PASS |
| L3-B | Standards + Spec | 是 | 2 | 全部修复 | PASS |
| L3-C | Standards + Spec | 是 | 3 | 全部修复 | PASS |
| L3-D | Standards + Spec | 是 | 3 | 全部修复 | PASS |
| L3-E | Standards + Spec | 是 | 3 | 全部修复 | PASS |
| L3-F | Standards + Spec | 是 | 2 | 全部修复 | PASS |
| L3-G | Standards + Spec | 是 | 2 | 全部修复 | PASS |

`diagnosing-bugs` 与 `differential-review` 未使用：本阶段是文档/合同
冻结，没有 bug 根因调查或安全敏感的代码/迁移 diff。

---

## 8. 已知限制与不可声称事项

- 本阶段不实现 Package Loader、manifest 校验器、签名或沙箱。
- 没有真实 `SkillAdapterPort` 实现；不得声称 E2 以上真实集成证据。
- 没有真实模型自主运行；不得声称 E5。
- L4-CG-06/07、L6.6-B 仍为门禁项，本阶段不关闭。
- L5.4–L5.6 未实现；空间文档归档不等于实现。
- `world` 未加入 L5 `PROVIDER_DOMAINS` 通用 parser；本阶段只记录约束，
  不修改代码。
- 任何需要改变公共合同、运行时行为或持久化兼容性的建议，必须先停止
  并请求批准。

---

## 9. 提交记录

| 批次 | SHA | 提交信息 |
|---|---|---|
| Docs | 本次 docs commit（见 git log） | `docs(l3): freeze game integration and environment identity contracts` |

说明：按用户指示，本阶段全部文档变更在 L3-G 完成后统一提交；批次状态
与 Review 记录在提交前已与最终工作区一致。没有源码变更、没有新增公共
TypeScript API、没有 Loader/真实 Adapter 实现。

---

## 10. Final Supplement — Knowledge 多后端与跨层接口补充

> 依据：外部补充指导
> `ludens-l3-architecture-freeze-final-supplement-zh.md`（2026-11-18）。
> 本补充是有限范围的架构补充，不重新执行 L3-A～G，也不实现运行时。
> 按用户既有 docs 提交偏好，补充文档在各批次 Review 通过后统一提交。

### 10.1 基线（S0）

| 项 | 值 |
|---|---|
| 分支 | `integration/l3-platform` |
| 补充开始 HEAD | `b7c8efe8643c3f8514be0ac605dab916dbd69182` |
| 工作区 | 干净 |
| 前置 | L3-A～G 三轴 Review PASS；ADR 0024 为 `Proposed` |
| 代码基线 | 同一 HEAD；只读核对，不修改源码 |

已复核：`AGENTS.md`、`docs/tasks/platform-consolidation.md`、
本台账、ADR 0024、全部 L3 架构文档、L4 `SkillAdapterPort`、
L5 Knowledge contracts/ports/SQLite、Core P7 ResourceService、
P3 knowledge adapter、P5 EventSource。

**S0 关键事实**：

- L5 Knowledge 已有 `KnowledgeBackend`（documentStore/searchIndex/
  snapshotStore）、`createKnowledgeProvider`、`createSqliteKnowledgeBackend`
  与 `createSqliteKnowledgeProvider`；backend 可替换，provider 可在
  已构造 backend 上组合。
- Document Store 是权威；Search Index 是派生索引；SQLite 在同一事务
  内提交 document + FTS index + snapshot；远程后端不自动继承该保证。
- Provider identity = `backend.providerId`；当前没有独立 `backendId`。
- P7 ResourceService 支持多个同 kind Provider、`providerIds`、
  `maxProviders`（默认 4）和 partial diagnostics；但没有 L5
  KnowledgeProvider → P7 ResourceProvider 的 adapter。当前唯一的
  Core L5 适配是 P3 `createKnowledgeContextPort` 单 Provider 适配，
  且只在测试中使用；没有生产 composition 接线。
- 没有 CompositeKnowledgeProvider、Semantic Search、Embedding
  Provider 或向量索引。

### 10.2 补充批次

| 批次 | 工作 | 交付 | 状态 |
|---|---|---|---|
| S0 | Baseline / contract re-read | 本台账 + L3-A Knowledge Ports 清单 | 完成 |
| S1 | Dual Adapter views | `l3-composition-and-trust-boundary.md` | 完成（三轴 PASS） |
| S2 | Shared epoch handover | `l3-environment-observation-event-contract.md`、Composition | 完成（三轴 PASS） |
| S3 | Knowledge backend abstraction | 新增 Knowledge Backend 文档 | 完成（三轴 PASS） |
| S4 | Multiple sources/providers | Knowledge 文档、Package spec、总体架构 | 完成（三轴 PASS） |
| S5 | Retrieval / progressive disclosure | Knowledge 文档 | 完成（三轴 PASS） |
| S6 | ADR / final freeze | ADR 0024、总体架构、本台账 | 完成（三轴 PASS） |

每批次：只改本批次文档 → 核对代码 → 文档/schema 检查 →
`code-review` Standards + Spec → 修复 → delta review（架构批次加
`codebase-design`）→ 更新本台账。无效 findings 需记录理由。

### 10.3 S1 — Dual Adapter views

实际修改：

- `l3-composition-and-trust-boundary.md` 新增 §4.1 双接口视图与
  §4.2 S1 审计回答：Host 拥有环境/catalog/ledger/cache/source；
  per-Runtime Lease 暴露 `GameAdapterPort` 与 `SkillAdapterPort`
  两个 facade；两者共享同一 Host 状态；不创建双连接/双 ledger/
  双 source；Lease dispose 只释放引用；P6 ExecutionPort 只由 Core
  创建；旧 getExecutionPort 不使用。
- 未修改源码/公共 API。

首轮审查：

- Standards：PASS（无 blocking；4 精度问题）：文档头仍写主体 PASS/
  41debeb；`runtime.ts:4370` 应为 4372；L3-D §6.2 的 binding 行号
  应为 2109/2139；台账“实现完成”应改为“文档完成”。
- Spec：PASS（无 blocking；3 补充问题）：多 connection 时 Lease
  如何绑定具体 connection/world 未写；无可靠 world ID 时保守身份
  的派生/确认未定义；manifest↔环境快照引用应指 L3-D §1.1。
- Design：FAIL（2 blocking + 4 non-blocking）。Blocking：
  (1) S2 说 composition 对每个 binding 调 `reconnect()`，但
  `MindRuntimeInst` 没有公开 handover/reconnect API；当前只能
  closeSession+createSession/restoreSession（拆除 composition）。
  (2) initialize 失败后同一 Runtime 不能换 lease；Core 捕获一个
  adapter 对象，activate 不检查 shutDownAdapters。非阻塞：Lease
  不得暴露 getEventSource（双重 ingress）；source 对象必须稳定、
  reconnect 前原地更新 capabilities.sourceEpoch；需显式核对
  manifest/environmentBindingId/executionBindingKey；L4
  sameEnvironment 不含 world/generation。

修复：

1. 文档头改为“主体三轴 PASS；S1 补充待审”，基线标 `b7c8efe`
   （源码未变）。
2. 修正 `runtime.ts:4372`、binding `:2109`/`:2139` 行号。
3. 新增 Lease-connection 绑定规则：v1 一 Lease 一 connection/
   environment，携带 `ResourceBinding`/`environmentBindingId`；
   多 connection 池化未启用，未来需显式 connectionId/环境身份。
4. manifest↔观察环境引用改指 L3-D §1.1；manifest↔Core manifest
   对账仍指 L3-B §2.4。
5. 台账 S1–S5 状态改为“文档完成”。
6. **S2 handover seam**：目标合同仍是 per-binding handover，但明确
   当前 `MindRuntimeInst` 无公开 binding reconnect API。同世界用
   `suspendSession` + `restoreSession`（stop/start ingresses，重置
   epoch/sequence/dedup，composition/lease/P6 保留）；新世界用
   `closeSession` + `createSession` 且换新 `worldSessionId`（拆除/
   重建，旧 Session 仍占用原 worldSessionId）。轻量 API 标为
   Gap/Deferred，删除“composition 可直接 reconnect()”的表述。
7. **Lease retry**：initialize 失败的 Runtime 视为失败；重试必须
   重建 Runtime（新 lease/host），不能同一 Runtime 内换 lease；
   热替换需要 Core delegating holder/API（Gap/Deferred）。
8. Lease 不实现 `getEventSource`；共享 source 对象稳定，reconnect
   前原地更新 `capabilities.sourceEpoch`；组合层显式核对
   manifest/environmentBindingId/executionBindingKey。

Delta 复审：Standards PASS（snapshot 可观察字段核对/lease source/
状态措辞/台账计数）；Spec PASS（lease 绑定/保守身份/引用）；
Design PASS（suspend/restore 与新世界 close+新 worldSessionId 的
两路径；无 stale “只能 Session recreation”文本）。

### 10.4 S2 — Shared EventSource global epoch

实际修改：

- `l3-environment-observation-event-contract.md` 新增 §4.5：
  Host→Lease→Composition→Session binding 的全局 epoch 协调、
  connected/disconnected/reconnecting/epoch-pending/active/rejected
  架构状态、handover 时序、8 项 Open Decisions 的冻结答案、失败
  策略；明确不改 `createSessionEventBinding` 算法、不新增 Event Bus/
  通用连接状态回调（Gap/Deferred）。
- `l3-composition-and-trust-boundary.md` 增加 S2 协调责任摘要。
- 未修改源码。

首轮审查：

- Standards：PASS（无 blocking；与 S1 同一批精度问题）。
- Spec：PASS（无 blocking；保守世界身份派生/确认不完整）。
- Design：FAIL（与 S1 同一批 2 blocking）。S2 的 per-binding
  reconnect 无公开 seam；Lease 失败后同一 Runtime 不能重试。

修复：

1. 文档头改为“主体三轴 PASS；S2 补充待审”，基线 `b7c8efe`。
2. 无可靠 world ID 时：保守身份 = composition 显式配置的
   adapterId/gameId/worldKey/worldId；generation 无法确认 → 不生成
   environmentBindingId、不进入 L5 生产接纳；确认必须来自操作者/
   composition 明确提供的身份或可验证 reset 证据，不猜测、不回退
   `"default"`。
3. 修正 `runtime.ts:4372` 与 binding 行号。
4. S2 handover 改为“目标 per-binding；同世界 suspend/restore，
   新世界 close+新 worldSessionId”；新增 source 对象稳定与组合层
   身份核对规则；核对只使用 snapshot 可观察字段（adapterId/
   gameId/gameVersion/environmentRevision），world 身份来自
   composition 配置。

Delta 复审：Standards PASS；Spec PASS；Design PASS（同世界
suspend/restore、新世界 close+新 worldSessionId；无 stale fallback）。

### 10.5 S3–S5 — Knowledge Backend / Source / Provider / Retrieval

实际修改：

- 新增 `docs/architecture/l5-knowledge-backend-and-provider-composition.md`：
  现有 ports 清单、API/Backend 分离、Document Store 权威/Index 派生/
  Snapshot 来源证据、SQLite Profile A 与 PostgreSQL/Vector/Hybrid
  Profile B–D（Deferred）、一致性/index 状态/故障语义、source/
  provider/backend/package 身份分离、多 Provider/P7 事实与 L5→P7
  adapter Gap、cursor/partial diagnostics、FTS/Semantic/Hybrid 可选
  能力、Embedding 元数据要求、渐进披露、Package 不指定数据库。
- 更新 `l3-existing-contract-inventory.md` §4.2 Knowledge Ports 清单
  与 P7 多 Provider 事实。
- 更新 `l3-game-integration-package-spec.md` §4.1/§5.2：Package 不
  声明 Provider/Backend/数据库；sourceProviderId 由 composition
  配置。
- 更新 `l3-game-integration-architecture.md` §3.4/§6/§11/§14：
  Knowledge 后端边界、Deferred 与引用（Host 双视图/全局 epoch 属于
  S1/S2，不在本批修改范围）。
- 未修改源码；未实现 PostgreSQL/Vector/Embedding/Composite。

首轮审查：

- Standards：PASS（无 blocking；3 引用精度问题）：
  `KnowledgeMaintenanceProvider` 行号、`selectProviders` 行号、
  `maxProviders` 行号。
- Spec：NOT PASS（4 blocking/partial）：rollback 未定义；
  Document Store/Search Index 是否可分别注入未回答；
  `KnowledgeSearchIndex` 对 semantic/vector 是否足够未回答；
  `source_unavailable` 被写成当前已发射但代码没有；另有 P3
  同源重复投影、cursor source、台账 S3–S5 归因、ADR 过早完成。
- Design：NOT PASS（1 blocking + 4 non-blocking）。Blocking：
  文档声称 SQLite 当前能表达 “document 成功、index 失败 →
  persisted/indexed partial”，但 SQLite 在同一事务内 index 失败会
  ROLLBACK 整个 ingest；search 只读 current revision，旧索引被
  静默省略，没有 stale 诊断。非阻塞：P7 没有 failedProviderIds；
  只有 entries interleave，references 过滤/去重；L5 documentKey
  与 P7 documentId 不同；KnowledgeBackend 不是私有 seam。

修复：

1. §4.1/§4.2/§6.5 改为准确的当前 SQLite 语义：index 失败整体
   ROLLBACK + storage_error；`indexed` 只是 chunk>0；没有
   index_pending/stale/failed 状态；search stale 是 Gap。部分成功/
   index status 明确留给未来远程后端（Deferred/Open）。
2. 补 §4.3 rollback：A→B→A 恢复已有内容寻址 revision 为 current；
   不插入新 revision/不刷新 ingestedAt，较新 revision 保留为历史；
   有 snapshot 可从 snapshot 重放；不得写回旧指针/删除新版本。
3. 补 §2.1 注入粒度：Provider 接受已组合 Backend；Document/Index
   分别注入发生在 Backend 构造层，不是新 Provider API。
4. 补 §6.1 `KnowledgeSearchIndex` 接口充分性：generic query 足够
   lexical；semantic 必须在同一通用语义内实现或新增可选 port；
   不把 vector filter/rank 参数泄漏进通用合同。
5. 补 §5.4 P3 ContextPorts 单 source 单 port；同源不能叠加重复
   投影；多 Provider 走 P7 或 composition 选一个。
6. 补 §5.5 cursor 绑定 ResourceKind/source、providerIds/query/
   access/view；sourceProviderId 不是 P7 cursor 顶层字段，Provider
   自行编码进 opaque cursor。
7. 修正 P7 字段/行号：P7 ResourceQueryResult 没有
   failedProviderIds；entries interleave，references 过滤/去重；
   selectProviders :356；interleave 定义 :279；maxProviders :92。
8. 修正 documentKey vs P7 documentId；KnowledgeBackend 公开可达、
   createKnowledgeProvider 在 knowledge-sqlite 导出。
9. `source_unavailable` 改为“错误枚举存在但当前 Knowledge 路径
   无稳定发射；本地 reader 可能抛原始错误（Gap）”。
10. 台账 S3–S5 归因去掉 Host/epoch；Core L5 路径改为“唯一现有
    adapter，仅测试使用”；ADR 补充状态最终为 S1–S6 三轴 PASS，ADR 保持 Proposed。

Delta 复审：

- Standards：PASS（provider/selectProviders/maxProviders/interleave
  行号修正）。
- Spec：PASS（rollback restore-current、注入粒度、index 接口、
  P3 单 port、cursor source、台账/ADR）。
- Design：PASS（SQLite index 失败整体回滚、无 partial-success/
  stale 诊断；P7 字段/引用；documentId/backend seam）。
- 最终无阻塞项。

### 10.6 S6 — ADR / Final Freeze

实际修改：

- `l3-game-integration-architecture.md`：§3.4 Knowledge 后端边界、
  §6 双接口/全局 epoch、§11 Frozen/Deferred/Open Decisions、
  §12.1 Final Supplement DoD、§14 引用；基线改 `b7c8efe`。
- `docs/adr/0024-...md`：补充双接口、全局 epoch、Knowledge
  API/Backend/来源/检索边界；Validation/Deferred/References 更新；
  ADR 状态保持 `Proposed`（架构接受仍归负责人）。
- 本台账：S0–S6 状态、Review 记录、最终汇总。
- 未修改源码；未新增公共 API；未实现 Loader/Adapter/Vector DB。

检查：引用按 HEAD `b7c8efe` 核对；未运行 typecheck/test（无代码
变更）；新增文档为 Markdown/JSON Schema，无运行时 schema 变更。

首轮审查：

- Standards：PASS（无 blocking；状态诚实、无过度声明、跨文档一致）。
- Spec：PASS（无 blocking；6 个完整/精度问题）：Final Freeze DoD 未
  逐项；L5 cursor 使用不允许的 “Decision” 类别；index-status DoD
  过度完成；五个 L5 Open Decisions 未进 ADR/G；ADR 基线旧；§13
  未明确停止/用户批准。
- Design：NOT PASS（2 blocking + 5 non-blocking）。Blocking：
  (1) 新世界路径在同一 Runtime 上 createSession 会复用旧 lease，
  必须显式 dispose 旧 Runtime/lease + 新 Runtime/lease + 新
  worldSessionId；ADR 缺 handover/Gap。
  (2) G §12 “Open Decisions 完整”不成立：L5→P7 adapter、SQLite
  search-index stale/outage、独立 backendId 未进 §11.5/§11.6。
  非阻塞：ADR 缺 S5 retrieval optionality；backend identity 措辞；
  Deferred/Open 重叠；G §3.4 partial diagnostics 字段。

修复：

1. 新世界 lifecycle 明确为 dispose 旧 Runtime/lease + 新
   Runtime/lease + 新 worldSessionId；同 Runtime 不能换 lease。
   同步 L3-D §4.5、L3-E §4.2、G §6/§12.1、ADR §2.6。
2. G §11.5 补 L5→P7 adapter、SQLite search-index stale/outage、
   无独立 backendId 的 Gap；§11.6/ADR §6 补五个 L5 Open Decisions。
3. G §12.1 补最终冻结 DoD 行（类别、下一阶段分离、提交待确认）；
   §12 主行加 Open Decision；index-status 标“规范完成/当前 SQLite
   Gap”；L5 cursor 改为 Open Decision 并从 Deferred 移除。
4. ADR 基线改 `b7c8efe`；补 S5 retrieval optionality；backend
   identity 注明无独立 backendId、为 Open；Deferred/Open 非互斥说明。
5. G §13 改为停止、需用户批准、不预设第三阶段第一批实现。
6. G §3.4 partial diagnostics 改为 `completeness: partial` + issues。

Delta 复审：

- Standards：PASS（新世界 Runtime/lease、ADR 基线/S5/backend identity、
  G gap/open、§13 停止/用户批准）。
- Spec：PASS（DoD 逐项、Open Decision 类别、index-status Gap、
  L5 Open Decisions、ADR 基线、§13）。首轮 delta 发现 L3-D/台账仍
  残留 “Decision/Deferred” 标签，修正为 Open Decision 后 PASS。
- Design：PASS（新世界 dispose 旧 Runtime/lease + 新 Runtime/lease；
  G §11.5/§11.6 补 L5→P7 adapter/search-index Gap/backendId；
  ADR S5/backend identity/Deferred-Open 说明）。
- 最终无阻塞项。

状态：完成（Standards + Spec + `codebase-design` 首轮修复后，三轴 delta PASS）。

### 10.7 Final Supplement Review 汇总

| 批次 | `code-review` | `codebase-design` | 轮次 | 最终 |
|---|---|---|---|---|
| S1 | Standards + Spec | 是 | 3 | PASS |
| S2 | Standards + Spec | 是 | 3 | PASS |
| S3–S5 | Standards + Spec | 是 | 3 | PASS |
| S6 | Standards + Spec | 是 | 2 | PASS |

`diagnosing-bugs` 与 `differential-review` 未使用：本补充是文档/合同
冻结，没有 bug 根因调查或安全敏感的代码/迁移 diff。

Docs commit：本次 supplement docs commit（见 git log），提交信息
`docs(l3): supplement adapter views, shared epoch, and knowledge backends`。
按用户既有 docs 提交偏好，S0–S6 文档统一在一次提交中；无源码变更、
无新增公共 API、无 Loader/Adapter/Vector DB 实现。

---

## 11. ADR 0024 接受

| 项 | 值 |
|---|---|
| 状态变更 | `Proposed` → `Accepted` |
| 接受日期 | 2026-11-18 |
| 接受者 | 架构负责人（用户于 2026-11-18 任务指令确认接受；不伪造个人姓名） |
| 接受基线 | `integration/l3-platform` @ `7ca2bbb`（L3-A～G + Final Supplement S1–S6 文档冻结提交） |
| 接受范围 | L3-A～G 与 Final Supplement S1–S6 架构合同；§6 Deferred/Open 不因接受而变为已实现 |
| 同步分支 | `integration/l3-platform`、`dev/execution`、`dev/cognitive-resources`、`dev/cability-system` |

`Accepted` 表示架构合同已由负责人接受，不表示 Package Loader、真实
Adapter、`environmentBindingId` 派生、Adapter lease/epoch coordinator
等 §6 事项已实现或已强制；E4/E5 证据仍缺失，不得声称。本文档第
10 节中 S0/S6 的 “ADR 保持 `Proposed`” 记录是其时点的历史事实，
不随本次接受改写。

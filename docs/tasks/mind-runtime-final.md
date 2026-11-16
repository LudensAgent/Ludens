# Ludens MindRuntime — Final 最终验收、收尾与契约冻结实施方案

> **状态：Ready for Freeze（本地候选；FINAL.1–FINAL.6 验证 Complete，聚合 Review PASS，冻结待最终文档提交）**  
> **阶段：MindRuntime Final（L7 整层收尾），不是 F6-Final 的继续扩展**  
> **目标分支：`dev/mind-runtime`**  
> **编制基线：`f33a7d11f113b386dfda28c2a58c7dccbbda0b01`**  
> **基线提交：`docs(f6): record final audit closure`**  
> **编制日期：2026-11-16**  
> **仓库位置：`docs/tasks/mind-runtime-final.md`（唯一计划/进度/验收/冻结记录）**  
> **前置条件：F1–F6 的既定代码收尾已完成；F6-R1/R2 已关闭。**  
> **源规范：`ops/mind-runtime/ludens-mindruntime-final-acceptance-freeze-development-zh.md`（本地工作稿，受 Git 忽略；本文件是其受版本控制的唯一执行记录）**

**本文规定下一阶段应当执行的工作，不代表这些工作已经实施、测试或审核通过。** 基线中的测试数字是既有实施记录，不是 Final 的验收结果。开始开发时必须重新确认远端 HEAD，并将实际实施基线记录在本文进度表中。

---

## 0. 执行摘要

Final 的目标是把已经完成的 F1–F6 收束为一个可交付的 L7 MindRuntime：统一入口可用，公共契约与配置真实，跨模块调用链完整，失败与恢复行为明确，已接受限制可操作，后续 L5/L6/Adapter 能沿稳定接口接入。

**Final 不继续实现完整认知系统，不新增游戏玩法，也不要求先证明 Agent 能在真实游戏中建房、种田、维护牧场。** 这些是 L5/L6 领域实现和后续评估的职责。Final 验证运行机制与接入边界，不替代模型能力评估。

推荐按六个批次推进：

| 批次 | 名称 | 核心交付 |
|---|---|---|
| FINAL.1 | 基线、范围与证据台账 | 唯一验收清单；已有证据和真实缺口分开；不重新打开全部历史问题 |
| FINAL.2 | 公共契约、配置与所有权收束 | 公共入口、实际默认值、配置组合、权限、资源生命周期的可消费说明与少量契约回归 |
| FINAL.3 | 跨阶段完整任务验收 | 补齐多来源/多页/冲突资料的 F4→P7→F5→P6→后续 Run 组合证据 |
| FINAL.4 | 恢复、退出、容量与故障收束 | 在已声明部署模式内验证重启和失败；形成可操作限制，不新增分布式系统 |
| FINAL.5 | 最小交付与 L5/L6 接入手册 | 可运行参考入口、公共导出消费验证、配置说明与扩展边界 |
| FINAL.6 | 最终回归、冻结与移交 | 固定候选 SHA 的测试/Review 证据；冻结声明；遗留项归属；远端提交核验 |

核心原则：

1. **复用已有模块和测试，优先补接缝，不用新 Manager 掩盖接线问题。**
2. **接受限制必须写出可观察行为和处理办法，不能只是“暂不支持”。**
3. **脚本模型证明机制，真实模型证明选择质量，真实游戏证明领域表现；三者不可混用。**
4. **冻结的是明确范围内的行为与契约，不是承诺永不修改、无限上下文或分布式 exactly-once。**
5. **没有新缺陷，就做证据整理和交付，不为了让 Final 看起来像开发阶段而改代码。**

---

## 1. 阶段定位与完成定义

### 1.1 Final 回答的问题

Final 应当给出有证据的答案：

- 调用方能否仅依赖文档中的公开入口，组合并启动一个 `MindRuntimeInst`？
- 默认模式、渐进披露、资源访问、工作区与投影、事件、外部执行这些组合是否真实可用？
- 同一任务跨 Run、外部执行交接和受支持的重建/重启后，身份、权限、证据与状态是否仍然一致？
- 系统拒绝、取消、超限、未知、部分恢复时，是否明确报告，而不是伪装成功或自动替 Agent 换策略？
- L5/L6 接入需要提供什么，不能做什么，缺失时会发生什么？
- 哪些能力已验证，哪些只是调用方可注入的扩展，哪些根本不在当前交付范围？

### 1.2 Final 不回答的问题

以下事项不作为 L7 契约冻结的强制前置条件：

- 某个真实 LLM 是否会主动、合理地选择空间、经济或农业认知。
- Minecraft 中的建房、灌溉、围栏、道路维护是否已经有高质量实现。
- 长期人格、好奇心、习惯、动机是否已经产生。
- 自动学习、训练、编译、发布、退役游戏 Skill 的整套系统是否已经完成。
- 真实模型费用、缓存命中与游戏成果是否优于其他 Agent。
- 多进程、多主机、跨故障域的分布式事务或强 exactly-once。

这些可以是后续工作，但不能被重新包装成 Final 必须再增加的 Runtime 子系统。

### 1.3 F6-Final 与 MindRuntime Final 的区别

- **F6-Final**：关闭 F6 的资源工具最终响应预算问题，以及执行终态反馈到工作区的组合验收缺口。该批次已在编制基线中完成。
- **MindRuntime Final**：汇总 F1–F6 的实际交付，验证关键接缝，发布接入说明并冻结 L7 基线。

本阶段使用 `FINAL.1`–`FINAL.6`。不要使用 `F6-Final-Final`，也不要把它编号成新的认知功能阶段 F7。

### 1.4 最终完成声明

可以接受的声明是：

> 在记录的运行环境、部署模式和配置组合内，MindRuntime 的机制、公共契约和关键集成路径已通过指定验收；阻塞性缺陷已关闭；限制和未验证事项已归档，可供后续 L5/L6/Adapter 接入。

不能接受的声明是：

> Ludens 已经具备通用游戏智能、全部认知能力、生产级分布式恢复或已验证的真实费用优势。

---

## 2. 基线事实、证据来源与文档组织

### 2.1 本文的事实与提案标记

本文中：

- **基线事实**：来自固定 SHA 的现有代码、ADR 或实施记录；可通过第 23 节路径索引核对。
- **验收要求**：Final 必须验证的行为，不表示当前有缺陷。
- **建议新增路径**：尚未存在或尚未核实的交付位置，不得在报告中冒充现有文件。
- **条件项**：只在相应配置被纳入交付承诺时执行。

不要把“要检查的风险”直接写成“已经确认的 bug”。发现必须有具体调用链、可达条件、影响和证据。

### 2.2 当前基线概览

| 阶段 | 已有收尾范围 | Final 对它的处理 |
|---|---|---|
| F1 | P0–P8 模块级契约审计与修复 | 继承既有结论；仅因新增组合证据暴露问题时定向复核 |
| F2 | `MindRuntimeInst` 组合入口、单一主 AgentLoop 与各模块接线 | 核对公开使用面与跨模块行为，不重新设计组合层 |
| F3 | Wakeup 恢复、所有权 fence、Shutdown 报告及清理重试 | 保留 Mode A/B/C 边界，复用既有竞态与故障测试 |
| F4 | ToolPackage 渐进披露、每次 Model Call 的固定工具视图 | 校验配置组合、预算、下一次调用生效与权限独立性 |
| F5 | 工具结果引用、工作区、候选发布、可信请求投影、读取页消费 | 补多来源完整任务证据，保持 Transcript 不变与新读首次呈现 |
| F6 | 情境、资源、认知结果、行为执行与显式反馈更新的组合 | 继承 F6-Final 结论，强化少量测试断言并做全层交付 |

基线 F6 实施记录报告全量 Core **1,699 项通过、TypeScript 通过**。它只作为测试基数和回归参考；Final 必须在自己的候选代码 SHA 上重新执行并记录结果。[B09]

### 2.3 不能覆盖已有 F1 记录

基线中的：

```text
docs/tasks/mind-runtime-finalization.md
```

实际标题是 **“MindRuntime Finalization — F1 总任务记录”**，不是整个 L7 Final 的空白文件。[B02]

因此建议：

```text
docs/tasks/mind-runtime-final.md          # 本阶段唯一计划/进度/验收/冻结记录

docs/runtime/mind-runtime.md             # 建议新增：调用方运行与接入指南

examples/mind-runtime/README.md          # 复用现有示例索引与运行说明
```

只新增必要文档。公共契约表、配置表、支持矩阵、运维手册可以作为同一运行指南的章节，不要求分别拆成多个文件。

`ops/` 在已有 F1 记录中被标记为本地工作稿目录并受 Git 忽略。验收规范、当前进度、关键设计决定和最终证据**不得只留在 ops/**。[B02]

### 2.4 保留历史，不批量重写历史

F1 当时记录“尚无组合层”是历史事实，不应把历史正文重写成当前状态。正确做法是：

- 在旧记录开头增加简短的“历史基线”说明和新入口引用；必要时标明后续已由哪个 ADR/阶段取代。
- 新运行指南只描述当前冻结版本的行为。
- 不把当前测试数字覆盖到所有历史阶段。
- 新 ADR 只用于真正的新契约决定；单纯验收记录不需要再造一个架构决策。

---

## 3. 架构与自主权边界

### 3.1 层级和实施批次不得混淆

- **L7 MindRuntime**：持续会话、模型与工具循环、协调、上下文、事件、生命周期和接入。
- **L5**：Knowledge、Memory、World Model 与 Cognitive Capabilities 等资源和分析能力。
- **L6**：游戏行为 Skill、行为能力及其生命周期。
- **Adapter/Provider**：提供具体游戏或环境的资源、观察、事件、执行端口与语义映射。

L5 与 L6 是 L7 下方的并列接入方向。`P3/P6/P7/P8` 是既有 MindRuntime 实施模块编号，**不是 L3/L6/L7/L8 的同义词**。

### 3.2 继续保留的职责

| 部件 | 权威职责 | Final 不得让它承担 |
|---|---|---|
| SessionManager | Session、Turn、Run、Transcript、Checkpoint 的事实 | 另一套目标或认知任务引擎 |
| AgentLoop | 主会话的一套模型/工具循环 | 第二套“快速心智”“深度心智”循环 |
| ToolRegistry / Dispatcher | 工具定义、快照调度、权限与输入校验 | 由说明文本生成任意代码或自动替换策略 |
| ToolPackage | 指导材料与工具可见性 | 游戏 Skill 本体、执行授权、Provider 身份注册表 |
| P3 Context Engine | 确定性组装、选择、预算、验证 | 决定查询哪些认知、替 Agent 语义判断、自动加载工具包 |
| P7 ResourceService | 通用、受绑定的资源访问 | 内置 Minecraft Wiki、长期记忆后端、自动游戏决策 |
| F5 Context State | 引用、工作区、发布和投影生命周期 | 第二份原始正文权威、隐式长期记忆 |
| P6 ExecutionRuntime | 已授权有界执行的接纳、事实、回执和恢复 | 选择新目标、自动补给、自动重试玩法 |
| P8 Subagents | 已显式委派的有界隔离研究 | 隐藏摘要模型、无预算后台思考或游戏执行器 |
| MindRuntimeInst | 组合与协调 | 把以上模块的数据再复制成一套权威状态 |

### 3.3 Agent 自主权验收

必须能够证明：

- 有足够资料时可以直接行动；没有固定的“先认知再行动”强制管线。
- 风险事件可以引起观察、唤醒或取消无效执行，但不会自动选择救援、补给或修复策略。
- 认知输出是事实、估计、假设或建议，不是可执行命令。
- 工具包可见、目录有描述、Provider 说“可用”，都不等于 Dispatcher 已授权。
- 执行 accepted、running、completed、实际状态变化和目标完成分别表达。
- 工作区更新由明确的 Agent 工具调用或已批准的生命周期机制产生，不自动写长期记忆、发布 Skill。

### 3.4 语言规则

中文用于本文和开发说明。MindRuntime 自己拥有的工具说明、内部指导、错误文本、示例内模型指令使用已约定的英文规范；外部资料、用户文本、Adapter 内容不强制翻译。

不要借 Final 自动修改 LIP 的审议状态。LIP 的状态更新按仓库流程处理，文档遵循语言方向不代表提案已被重新批准。[B13]

---

## 4. 范围控制与缺陷准入

### 4.1 Final 允许的改动

- 修复组合验收揭示的、具有证据的契约违背或实际失败路径。
- 修正公共导出、默认值说明、配置检查和错误报告的真实不一致。
- 在既有公共测试接缝上补少量跨阶段场景或加强断言。
- 完善最小示例、运行指南、接入指南和限制说明。
- 归档先前已接受限制，并验证其文档确实可执行。

### 4.2 不允许顺手扩展的事项

- 新建 `CognitiveOrchestrator`、`SituationManager`、总任务规划器或平行 Session/Run 状态机。
- 引入新的 Skill 实体来复制 ToolPackage 或 L6 Skill。
- 为未来多主机部署重做存储、消息系统或调度器。
- 重构整个 `runtime.ts`、批量移动目录、改造全仓测试布局。
- 将所有辅助控制输出泛化为新投影系统。
- 默认启用付费认知 Provider、自动子研究、长期记忆写入或自学习。
- 升级所有依赖、改变许可证、重写 Git 历史、发布 npm 包或自动合并分支。

这些事项如确有需要，单独说明问题与收益，取得批准后另立工作，不隐含纳入 Final。

### 4.3 问题分类

| 分类 | 例子 | 冻结处理 |
|---|---|---|
| 阻塞性正确性问题 | 越权、重复副作用、原始证据损坏、当前承诺配置无法启动、虚假 ready/completed | 必须修复，并有专项回归 |
| 组合证据缺口 | 声称支持的跨 Run/恢复路径只有分散单测，缺少真实组合断言 | 补最小组合验证或收窄声明；不能虚报已验证 |
| 文档/默认值偏差 | 文档写的选项不存在、示例缺授权、注释与实际常量不同 | 本阶段修正，不必新增抽象 |
| 已接受限制 | 投影超限明确停止、无跨主机 fence、默认内存 Store 不跨进程恢复 | 记录触发条件、失败后果、合法处理，不自动升级范围 |
| 非阻塞质量项 | 局部命名、测试重复、额外可观测标签 | 小改动可顺手处理，否则进入后续清单 |
| 领域/模型工作 | 空间规划、农田算法、真实模型自主工具选择、实际费用对比 | 不阻塞 L7 冻结，交接到对应工作线 |

### 4.4 不允许无穷审计

每个新发现必须附：

```text
问题编号 / 所属不变量 / 固定 SHA
触发前提与实际调用链
外部可观察的后果
是否属于已声明支持范围
已有证据与缺失证据
最小修改范围与回归入口
为什么阻塞或为什么可延期
```

没有上述依据，不得仅因为“理论上还能更完善”增加 Final 工作量。重新打开已关闭的 F3/F4/F5/F6 问题，必须引用新证据，不重复同一轮推测。

---

## 5. 部署支持、验证等级与冻结范围

### 5.1 部署模式

| 模式 | 含义 | Final 目标 |
|---|---|---|
| Mode A | 单进程内由单个 Runtime 负责其活动 Session | 默认交付与集成验收基线 |
| Mode B | 同进程多个 Runtime，按契约共享所有权/存储，防止同一 Session 双写 | 复用 F3 已有 fence 证据，验证说明与注入方式 |
| 顺序进程重启 | 旧进程已退出，新进程使用持久化存储恢复 | 在选定本地存储组合中验证；不等于并发多进程支持 |
| Mode C | 多进程/多主机同时访问共享 Session | 不在当前内置保证内；需要额外原子共享存储与 fencing |

“顺序进程重启”不应被归为已支持分布式运行。两个 Runtime 共享同一个内存对象只能证明同进程重建，不能证明跨进程持久化。

当前单实例/活动 Session 的实际限制应在 FINAL.2 通过 API 与代码复核，按实现写入指南；不要在 Final 为多 Session 路由另造一层 Host。[B05][B06]

### 5.2 验证等级

| 等级 | 能证明什么 | 不能证明什么 |
|---|---|---|
| E0 静态审计 | 代码路径、契约与预期测试逻辑一致 | 测试确实执行、环境可运行 |
| E1 专项运行 | 指定模块/接缝在记录环境中通过 | 所有配置或所有游戏都可用 |
| E2 本地组合运行 | 公开入口、脚本模型、受控 Provider/Port 的完整流程成立 | 真实模型会自主做出正确选择 |
| E3 顺序重启/故障运行 | 指定持久化组合与故障点的恢复语义成立 | 多主机、高可用或所有崩溃窗口 |
| E4 真实模型行为评估 | 某模型版本、提示与任务分布下的选择和质量 | 通用游戏能力或长期收益 |
| E5 真实领域集成 | 具体 L5/L6/Adapter 在具体游戏中的表现 | 其他游戏或所有环境的表现 |

**Final 的冻结门槛以 E1/E2 为主体，恢复声明匹配对应 E3 证据；E4/E5 不强制。** 某个交付模式缺少 E3，就明确不宣称该模式的跨进程恢复已验收。

---

## 6. 总体批次、依赖与交付位置

```text
FINAL.1  基线与验收台账
    ↓
FINAL.2  公共契约 / 配置 / 所有权
    ├──────────────┐
    ↓              ↓
FINAL.3          FINAL.4
跨阶段任务       恢复 / 故障 / 容量
    └──────┬───────┘
           ↓
FINAL.5  公共入口 / 运行指南 / 接入说明
           ↓
FINAL.6  聚合回归 / 冻结 / 远端核验 / 移交
```

FINAL.3 与 FINAL.4 可以独立推进，但不能在未固定公共边界时各自新增替代接口。FINAL.5 的说明可以随实现同步编写，最终命令与配置必须使用最终候选版本验证。

建议交付物仅包括：

1. 本文演进形成的 `docs/tasks/mind-runtime-final.md`：范围、进度、证据、限制、冻结声明。
2. `docs/runtime/mind-runtime.md`：当前版本的运行/配置/扩展指南。
3. 复用的 `examples/mind-runtime/README.md` 和必要示例修正。
4. 少量与已确认接缝相关的测试/fixture 改动。
5. 如确有新契约决策，新增或更新相应 ADR；没有决策变化则无需新增。

验收台账可以是 Markdown 表格，不要求引入一套运行时“验收 API”或机器可读公共协议。

---

## 7. FINAL.1 — 固定基线与建立唯一验收台账

### 7.1 目标

先弄清楚“已经完成什么、还需验证什么、承诺支持什么”，避免 Final 再变成一轮无范围的仓库审计。

### 7.2 执行步骤

1. 阅读 `AGENTS.md`、本文、F1–F6 任务记录和对应 ADR 的最新补充条款。
2. 检查当前分支、工作树、暂存区与远端 HEAD；记录实际 SHA，不只写分支名。
3. 确认 F6-Final 代码 `293c235`、文档 `f33a7d1` 已在实施基线中；若远端已有后续提交，只审阅差异对本计划的影响。
4. 逐项映射第 14 节不变量到已有测试名称和调用路径。
5. 对每项标记：已有可复用证据、需加强断言、需新增组合验证、已接受限制、不适用。
6. 为 FINAL.2–FINAL.5 写出预定文件范围和测试接缝。

### 7.3 继承但不重复展开的结论

- F3 Lease 的检查与写入共享 fence；Shutdown 在途清理 Promise 跨重试复用。
- F4 工具快照与 guidance 同源；加载下一次 Model Call 生效；调用方策略优先。
- F5 候选发布回执、结构化证据、正文不改写、新读首次呈现、同批 read+commit 边界。
- F6 最终资源响应 UTF-8 预算；终态反馈进入新 Run 并显式更新原工作区。

这些不变量仍需在聚合回归中保持，但不要求重新添加一组相同测试。

### 7.4 验收台账字段

| 字段 | 内容 |
|---|---|
| ID | 使用 `FIN-Cxx` 或场景 ID，避免与各阶段 R1/R2 混淆 |
| 行为/契约 | 一句可观察的要求 |
| 当前权威实现 | 路径与接口，不只写“Runtime” |
| 现有测试 | 精确文件与 test 名称 |
| 本阶段动作 | 复用 / 加断言 / 补场景 / 文档 / 不适用 |
| 验证等级 | E0–E5 |
| 状态 | Not Started / In Progress / Blocked / Passed / Accepted Limitation / Not Applicable |
| 证据 | SHA、命令、环境、输出位置、Review 状态 |
| 限制归属 | 当前 Runtime / 调用方 / L5 / L6 / Adapter / 后续评估 |

### 7.5 本批完成条件

- [ ] 实施基线与远端一致，未覆盖他人未提交内容。
- [ ] 唯一进度文档已进入版本控制。
- [ ] 关键不变量有证据映射，空白项明确。
- [ ] 新增/改变测试接缝按 AGENTS 规则确认。
- [ ] 没有把模型/领域能力塞入 Final 阻塞清单。
- [ ] 未因“收尾”名义修改生产行为。

---

## 8. FINAL.2 — 公共契约、配置和资源所有权收束

### 8.1 目标

调用方不用阅读所有 Manager 内部代码，就能正确创建、运行、恢复和关闭 Runtime，并知道自己拥有什么、必须注入什么。

### 8.2 核对真实公共入口

基线公开组合入口来自：

```ts
import { createMindRuntimeInst } from "@ludens/core/runtime";
```

`packages/core/package.json` 已声明 `./runtime`、`./context-state`、`./tool-packages`、`./extensions` 等子路径，当前导出指向 TypeScript 源文件。[B03][B04]

核对要求：

- 指南推荐的每个 import 都必须能从相应子路径解析。
- 当前发布面有通配子路径；不要因 Final 想“整洁”而直接删除导出。
- 区分“推荐稳定组合入口”“高级底层模块入口”“未承诺为高层使用入口的可达文件”。
- 不新增 `MindRuntimeHost`、`MindRuntimeManager` 等同义入口。
- 不因内部项目能自引用成功，就宣称仓库外消费者可用；FINAL.5 必须补消费验证。

### 8.3 Runtime 方法契约表

基线真实方法如下，Final 应对照实现填写前置条件、错误、幂等和所有权。[B05]

| 方法 | 必须说明的语义 |
|---|---|
| `createSession(input)` | world/adapter 身份如何确定；创建失败的 owned 资源清理；实例活动 Session 限制 |
| `restoreSession(sessionId)` | 不盲目重跑已接纳 Run/Execution；`ready` 与 `recovery.stages` 的含义 |
| `run(input)` | `trigger`、可选 `focus/signals`；用户输入由 Runtime 记录，调用方不要重复 append |
| `publishEvent(input)` | 可信事件/信号接入；接收、交付、唤醒与任务完成是不同事实 |
| `deliverPendingNotices(sessionId)` | 返回 observed 数量，不代表 Agent 已完成后续目标；不创建第二个决策循环 |
| `getSessionStatus(sessionId)` | `not_loaded` 与持久化 Session 状态、活动 Run、open execution 的区别 |
| `suspendSession(sessionId)` | 不等于业务目标完成；与 lease、执行和事件接入的关系 |
| `closeSession(sessionId)` | Close Guard 前置条件；不静默取消外部执行，不删除 Transcript |
| `shutdown(options?)` | 停止接纳、等待/取消本地 Run、结构化清理报告、超时与重复调用语义 |

不要为补齐表格新增方法。先用已有 API 表达；确有缺口再提出最小契约变更。

### 8.4 配置组合：测试标签不是新增 Runtime 选项

以下 A0–A4 仅是文档/测试配置标签，不新增 `mode: "A0"` 一类配置。

| 标签 | 组合 | 必须验证 |
|---|---|---|
| A0 最小默认 | model、storage、prompts、profiles；无 Adapter；工具模式默认 all；F5 未启用 | 可运行普通会话；没有自动资源查询、Reader、工作区或研究任务 |
| A1 渐进资源 | progressive + reference packages + P7 Provider | discover/load/query/read；下一次调用生效；无 Provider 时真实 unavailable |
| A2 信息生命周期 | A1 + contextState/workspace/projection + 显式授权 | 原始结果、工作区、提炼、投影、重读；预算能覆盖声明的组合 |
| A3 外部执行 | A2 + execution Journal/Port + 行为工具 | 外部交接、Notice、后续 Run、同一工作区、权限拒绝 |
| A4 可恢复组合 | A3 + 选定的文件 Session/Journal/Wakeup/Workspace 后端 | 顺序重启与异常恢复声明真实；不承诺 Mode C |

P8 可作为条件配置复用已有研究例子和恢复测试，不要求为了矩阵凑齐一个“所有选项全开”的巨大实例。

### 8.5 预算与默认值核对

必须分别列出：

- P3 `maxInputTokens` / `maxOutputTokens`、历史与动态条目限制。
- F4 可见工具数、Schema/指导片段预算，按当前 Run Profile 的最终固定内容准入。
- P7 Provider、分页、正文和最终响应字节限额。
- F5 Reader 页/响应 Token 限额、工作区总大小/候选数、投影条目上限。
- P8 研究预算（启用时），以及主模型预算与研究预算的分离。

实际默认值从运行代码或导出常量读取，注释、指南与示例必须一致。文档审计不是复制旧注释。

基线 F6 例子为组合 F5/P7 工具显式设置 `maxSchemaTokens: 24_000`，这是该参考组合的选择，不是新的全局默认值。[B09][B10] 提高 Schema 守卫不等于提高 P3 总输入预算，两者都要满足。

禁止：

- 关闭预算检查使示例通过。
- 无理由抬高所有配置上限。
- 把 UTF-8 字节数、UTF-16 字符数和 Token 当作同一种指标。
- 把投影后的单条结果变短，当作完整任务真实费用下降。

### 8.6 授权与可信身份矩阵

| 操作 | 授权边界 |
|---|---|
| 四个内置 `system_tools__*` 管理工具 | 仅确切内置身份、当前绑定 Session；调用方策略存在时由其决定 |
| `resource__query/read`、能力目录 | 绑定的 Provider/Session/principal/world 访问范围；只读不代表免费 |
| `context__workspace/commit` | 保留真实副作用分类和显式策略；不能为省配置标为 none |
| 行为工具 / P6 start | 必须是实际注册、已披露、获授权的调用；名称/描述不授予执行权 |
| P8 research/cancel | 既有委派授权、预算与固定 compute binding |

会话 ID、principal、世界绑定和授权范围来自可信组合与 ToolCallContext，不从模型参数“恢复”。所有高层示例禁止 allow-all 作为默认推荐策略；测试中如使用 allow-all，必须注明只是隔离机制测试。

### 8.7 owned / borrowed 资源台账

分别说明：谁创建、谁初始化、谁关闭、失败后谁重试。至少包括：

- SessionStorage、ExecutionJournal、WakeupDeliveryStore、WorkspaceStore/持久化后端。
- ModelProvider、资源 Provider、Adapter 实例与底层游戏连接。
- EventSource/订阅、Hooks/Metrics、子研究 Runner/ArtifactStore。
- Runtime 自己创建的 Registry、Dispatcher、ContextEngine、Controller、Ingress 等。

Adapter 是调用方提供对象，但 Runtime 仍可能按契约调用其生命周期 hook；**borrowed 不等于永不调用 shutdown，必须区分对象生命周期与调用方底层连接所有权**。

Shutdown 返回 timed_out 或 pending 时，不应立刻关闭仍有在途写入的 caller-owned 存储。指南必须说明安全的等待、再次检查与运维退出，不提供删除日志或强行清空 Journal 的“恢复”捷径。

### 8.8 本批验收

- [ ] 真实公共方法、导出、默认值和配置组合形成一张当前版本表。
- [ ] 既有测试能证明的行为全部引用，不重复测试。
- [ ] 缺省配置与功能关闭路径保持兼容。
- [ ] 配置无效/权限不足时明确拒绝，不静默降级为成功。
- [ ] 所有权与清理关系可由调用方理解。
- [ ] 任何新公共变更已单独审批；没有通过文档默认批准新 API。

---

## 9. FINAL.3 — 跨阶段完整任务验收

### 9.1 目标

把 F4、P7、F5、P6 和后续 Run 接起来，补齐此前明确延期的多来源/多页/冲突信息场景。它是 **Runtime 机制验收**，不用真实 Minecraft、真实 LLM 或付费服务。

本批不要求重新实现领域推理。使用可控的 Provider、脚本模型和 ExecutionPort，让测试能够精确断言真实模型请求、权限检查、Transcript、工作区和执行事实。

### 9.2 先复用已有入口

优先检查并复用：

```text
packages/core/test/runtime/tool-disclosure.test.ts
packages/core/test/runtime/context-projection.test.ts
packages/core/test/runtime/context-workspace.test.ts
packages/core/test/runtime/cognitive-orchestration.test.ts
packages/core/test/runtime/integration.test.ts
packages/core/test/extensions/resource-tools.test.ts
```

如现有文件无法清楚承载组合场景，可以在批准接缝后新增一个 `test/runtime/final-acceptance.test.ts` 与少量 fixture。**这是候选路径，不是要求必须新增文件。** 不按每个边界生成一个测试文件，不复制全部 Session/Port/Provider harness。

### 9.3 场景 S1：默认兼容与“不需要认知”的合法路径

**目的：** 证明收尾没有让现有调用方被迫启用 F4/F5/F6。

设置：

- 使用最小 `MindRuntimeInst` 配置。
- 一个立即返回的小型只读工具，或纯文本对话。
- 不启用 progressive，不配置 workspace/projection，不配置 research。

断言：

1. 原有入口可运行，输入不重复写入 Transcript。
2. 工具/上下文配置未启用时，不自动注册或调用对应能力。
3. 没有额外认知 Provider 查询，没有隐式子 Agent，没有自动创建行为执行。
4. 即时结果通过正常 Tool Call/Result 配对进入历史。
5. Shutdown 不关闭调用方持有的存储或模型连接。

已有测试足够时直接复用，Final 只补证据索引。

### 9.4 场景 S2：多来源、多页与冲突资料的完整信息生命周期

#### 9.4.1 Fixture 数据

建议最少包含三类来源：

| 来源 | 作用 | 必须保留的区别 |
|---|---|---|
| 文档 A / v1 | 较早规则或观测材料 | 固定版本/hash、来源、时间 |
| 文档 B / v2 或另一 Provider | 与 A 部分不一致的新资料 | 不能因同名、同 documentId 或相似正文而错误合并 |
| 结果 C | 认知估计或部分调查 | provenance=inferred、假设、partial/issues、未检查范围 |

至少一份资料需要多页读取。可以将 Reader 页限额调小以获得多页，不需要堆入真实百万字符材料。可采用已有“场地调查/通道可达性”中性 fixture；游戏术语只在测试数据中，不加入 Core 策略。

精确冲突由 fixture 明确给出，测试不依赖真实模型理解语义。脚本模型应基于实际返回的 ref/hash/page 生成下一步参数，不能预造不存在的引用。

#### 9.4.2 调用序列

```text
创建 Session 与任务工作区
    ↓
发现并加载资源工具包
    ↓
下一次 Model Call 才使用资源工具
    ↓
查询 A/B/C，保留原始受控 Tool Results
    ↓
对大结果获取引用，逐页 context__read
    ↓
Agent 显式记录 A 与 B 的矛盾、C 的假设和未验证范围
    ↓
context__commit 候选被接受
    ↓
成功 Tool Result 持久化后发布到工作区
    ↓
后续 ModelRequest 使用合法短视图，原始 Transcript 不变
    ↓
主动重新读取已经覆盖的某一页
    ↓
新页正文进入下一次 ModelRequest
    ↓
后续模型步骤明确提交后，才允许再次消费该页
```

#### 9.4.3 必须观察的对象

| 对象 | 核心断言 |
|---|---|
| 实际 `ModelRequest` | 不是只检查 planner 结果；检查正文是否出现、何时消失、哪些未覆盖内容保留 |
| Transcript | 原始资源 Tool Result 和 Reader 页精确保存；不要只比较“包含某个词” |
| F4 视图 | 没加载的执行工具不出现；当前批次不能使用刚加载工具 |
| P7 结果 | Provider 身份、版本、partial、issue、expiry 与引用未在序列化时消失 |
| 工作区 | 每条结论保留自己的 hash/ranges/freshness/assumptions，不把范围合成全局模糊来源 |
| 发布证据 | 接受候选不等于发布；失败或冲突回执不触发正文消费 |
| 投影 | 保持工具协议；对仍有效的旧投影不因新结果到来而默默恢复全文 |
| 主动重读 | 新的读取实例不被旧 coverage 或同批 commit 立即隐藏 |
| 成本证据 | 统计完整请求中的正文重复，包括 Reader 页，而不是只统计 call_query 变短 |

#### 9.4.4 冲突与时效的正确解释

Runtime 不需要自动判断 A、B 谁正确。必须保留并让 Agent 能表达：

- A 与 B 的声明不一致。
- C 是带假设的估计，不是新鲜世界观测。
- 旧文档的版本固定可读，不代表内容现在仍成立。
- 来源过期后，Artifact hash 仍能证明“当时读到什么”，不能证明“现在仍然有效”。
- 未查询到资源，不等于世界中没有资源。

不要用一个自动事实合并器抹平矛盾。S2 的验收是语义标签和证据仍可追溯，不是系统自动完成真假裁决。

### 9.5 场景 S3：显式行为、异步终态与同工作区的下一 Run

优先扩展 F6-Final 已有 `runNoticeScenario()`，不另写一套执行引擎。

基本路径：

```text
能力目录
→ 按 executionToolName 找包
→ load
→ 下一次 Model Call 显式发起获授权行为
→ P6 返回 running，原 Run external_handoff
→ Fake Port 发出终态事件
→ ReceiptBarrier / NoticeBridge / P5
→ 同一 Session 的新 Run
→ 新 Run 的当前工具视图
→ Agent 显式更新原工作区
```

采用一个带标签的分支表：

| 分支 | 预期 |
|---|---|
| 权限拒绝 | Handler/P6 没有启动；返回真实拒绝；不自动换工具 |
| `running → failed` | 后续请求含真实 executionId 与失败；显式记录不确定性/冲突；没有自动 retry |
| `running → completed` 但目标未验证 | 保留执行完成事实；目标成果仍待验证；不自动关闭整个任务 |
| 重复相同终态事件 | 在明确 drain 边界后，无新增 Run、模型调用、工作区 revision 或执行 start |

应加强当前已有断言：

- 第一 Run 的 `endReason` 为实际外部交接语义，不只断言 `status: completed`。
- 重复事件后再次检查 Run 数量、ModelRequest 数量、workspace revision，而不只检查 start 次数。
- 新 Run 不隐式继承上轮加载的工作工具；预加载工具仍按配置正常出现。
- 更新来自后续 Assistant 的工具调用，不是测试代码直接写 Store。

“执行 complete”不应通过固定英文总结句冒充领域结果；以 Journal/Notice/工作区中的结构化事实为准。

### 9.6 场景 S2 与 S3 如何组合

无需把所有故障分支串成一个脆弱的超长测试。推荐：

- S2 形成含证据和冲突的工作区。
- S3 复用同一种数据结构和 Runtime fixture，证明外部交接后仍能访问并更新这个工作区。
- 至少一个正向组合运行覆盖“资源查询→提炼→行为→后续反馈”的全链路。
- 负向边界保留为表驱动分支，复用相同公共接缝。

只断言关键外部行为，不把每次内部 helper 的调用次数写成测试合同。

### 9.7 小型专项加强：F6 响应预算边界

复用 `test/extensions/resource-tools.test.ts` 的当前测试表：

- 最终 UTF-8 正文恰好等于上限时成功。
- 比上限多 1 字节时明确 `response_budget_exceeded`。
- 验证 `actualBytes/maxBytes` 与实际序列化正文对应。
- 保留中文/转义字段，不能以 `.length` 代替 UTF-8 字节数。
- 不删除 evidence metadata 让响应“碰巧”符合预算。

这是已有 F6 修复的断言加固，不重新定义错误预算，也不要求所有控制消息共用资源正文上限。

### 9.8 本批退出条件

- [ ] S1 能由既有证据覆盖或补齐。
- [ ] S2 补齐多来源、多页、冲突、精简、重读与原文保真。
- [ ] S3 使用真实 Runtime Notice 唤醒路径，不手动伪造第二个 Run。
- [ ] 完整请求的正文重复受检查，Reader 页没有成为隐藏泄漏源。
- [ ] 权限拒绝与无目标成果证据的分支存在。
- [ ] 所有场景被标为脚本机制验证，不声称真实自主认知。
- [ ] 没有新生产模块；如需修复，问题已按第 4 节准入。

---

## 10. FINAL.4 — 恢复、退出、容量与失败语义

### 10.1 目标

确认现有组合在其承诺范围内可恢复、可停止、可诊断。重点是统一各模块接线和使用说明，不重新遍历每个 Manager 的全部竞争分支。

### 10.2 最小恢复组合

基线已导出 `createFileWorkingContextPersistence()`，并有对应 `WorkingContextPersistence`/`WorkingContextStore` 接缝。无需再造一个 Final 专用工作区数据库。[B11]

对于声明支持本地顺序重启的参考配置，应明确注入：

| 状态 | 后端/来源 | 重启检查 |
|---|---|---|
| Session、Transcript、Checkpoint | 已有文件型 SessionStorage | 身份、顺序、工具配对和原始正文可恢复 |
| 外部执行、Notice | 已有文件型 ExecutionJournal + 可对账 Port | 同一 executionId 不重复 start；unknown 保持 unknown |
| Wakeup 交付阶段 | 已有持久化 WakeupDeliveryStore | 不重复生成同一已交付 Observation/Turn |
| 工作区与候选 | 文件型 WorkingContextPersistence | revision、结构化证据、操作记录和 pending 状态真实 |
| 子研究（启用才适用） | 既有持久化 ArtifactStore/Journal | 不恢复扩大后的授权，不重复启动未知 worker |
| ToolPackage 激活状态 | 按 F4 当前 Run 生命周期重建 | 不把旧 Run 的 loaded 状态当作恢复权限 |

若仅使用内存后端，应直接标注为“同进程重建验证”，不得称为进程重启持久化通过。

### 10.3 场景 S4：工作区与结果的顺序重启

最小流程：

1. 使用临时目录创建上述选定的文件后端，运行到工作区有已发布结论、原始 Artifact 可读取。
2. 通过安全边界结束旧 Runtime/进程，明确哪些 caller-owned 存储已经关闭。
3. 重新创建 Store 对象和 Runtime；若声明进程重启，通过独立子进程运行恢复端。
4. 调用 `restoreSession()`，检查 `ready/recovery.stages/issues`，不要忽略返回结果直接 run。
5. 精确读取原 Artifact，检查 hash 与正文。
6. 检查工作区 revision、每条 evidence、unresolved/conflict 信息。
7. 继续显式操作，验证新 Run 的工具视图和授权，不重复执行旧行为。

不要求在一个测试里同时启用真实游戏、网络资源和研究子 Agent。恢复 fixture 可以只包含一个确定的执行端口。

### 10.4 发布窗口与未知执行

已有测试优先复用。组合中至少确认这些语义有证据：

| 故障窗口 | 合法结果 |
|---|---|
| 候选保存但成功 Tool Result 未持久化 | 不发布、不把正文当已消费；后续按既有对账规则处理 |
| 成功 Tool Result 已持久化但发布未完成 | 校验实际调用/回执/候选身份；幂等恢复发布 |
| 候选版本已过期或确定性合并无效 | 不覆盖新版本；按 F5 规则结算，不堵死 pending |
| 外部 start 结果不确定 | 保留 executionId 和 unknown；不通过重复 start 猜结果 |
| 终态与 Notice 已持久化、唤醒未完成 | 从权威 delivery 阶段继续，不重跑外部操作 |
| 资料或工作区损坏 | 明确错误/ready=false，不返回一个空的“成功”状态 |
| Adapter/Port 不可用 | 明确阻塞或部分恢复，不把历史执行强行归到新 binding |

**F3 没有把完整 Event Queue 持久化。** Observation 之前的崩溃可能依赖事件源重投；文件型 WakeupDeliveryStore 不等于所有事件均已可靠保存。指南必须保留这条边界。[B06]

### 10.5 场景 S5：Shutdown deadline 与在途清理

复用 F3 的 gate 型测试，不用真实 sleep 模拟复杂竞态。

要证明/记录：

- 停止新接纳后不产生孤儿 Run。
- `runPolicy` 按当前合同等待或取消主 Run；外部执行不被擅自标为 cancelled。
- 超时返回 pending，底层清理仍可能运行；后续 Shutdown 复用在途 Promise。
- 已完成步骤不重复调用；明确失败结束的步骤可以按契约重试。
- caller-owned Store/连接不被 Runtime 提前关闭。
- 清理报告中的 pending/failed 不被误读成“已退出且所有状态已保存”。

对于永久挂起 Storage 写入，Mode B 的 fence 可能持续占用；TTL 不会强制回滚事务。记录为 stuck runtime 运维限制，不在 Final 引入强杀事务或分布式接管。[B06]

### 10.6 容量不是无限保证

F5 当前选择“投影条目上限超过时明确失败”，而不是丢掉一部分投影让旧正文重新回来。[B08]

Final 必须：

- 在缩小的配置限额下复用一个超限测试，证明不会静默恢复全文。
- 记录该错误如何出现在 Run 结果/诊断里。
- 指南说明调用方如何暂停、由 Agent/操作方明确选择后续动作。
- 不声称 Runtime 已自动 compact/handoff/retry。
- 如建议“压缩”，必须指向实际可用的既有 API/应用接缝，不能编造 `runtime.compact()`。

自动压缩恢复、新的 typed Run failure 或超大工作区控制输出精简，除非当前交付承诺明确依赖，否则继续作为后续项，不借 Final 重开 F5。

### 10.7 所有权与访问隔离

复用已有 Session/Lease/Provider 测试，核对接入说明覆盖：

- 相同坐标/文档局部 ID 在不同 world/provider 下不混用。
- 相同 Session 的多个 Runtime 必须共享符合合同的 LeaseStore。
- 已失去所有权的实例不能通过工作区工具绕过 fence。
- Artifact 可重读必须再次核验 Session/binding/hash；引用不是授权令牌。
- 恢复、重新加载包、缓存命中都不能扩大权限。

不要把每项边界再复制一份到 Final 大测试；证据台账引用既有测试名即可。

### 10.8 本批退出条件

- [ ] 支持矩阵中的恢复等级有匹配的实际验证，不混淆内存重建和进程重启。
- [ ] 至少一个选定文件型组合经顺序重启验证，或明确收窄交付声明并获得确认。
- [ ] Unknown/partial/pending 没有被伪装成成功。
- [ ] Shutdown 和 Close Guard 的说明与现有行为一致。
- [ ] 投影容量、事件重投、stuck fence 等限制有操作路径。
- [ ] 没有增加 Mode C 能力或另起恢复引擎。

---

## 11. FINAL.5 — 公共交付、最小示例与 L5/L6 接入指南

### 11.1 目标

“仓库内部测试能跑”之外，再证明调用方能够通过已声明的公共入口使用它。交付的是当前版本的运行约定，而不是要求新增产品 UI、服务端、CLI 或 npm 发布流水线。

### 11.2 公共导出消费验证

基线 package exports 指向 `.ts` 源文件，Core 的 package.json 目前只有 `typecheck` 和 `test` 脚本。[B03]

因此必须明确：

- 记录实际验证的 Node/TypeScript 版本和源码运行方式。
- 不编造 `npm run build`、`npm run lint` 或已存在的 JavaScript dist。
- 不声称任意 Node 版本都能直接执行当前包。
- 不把包名可在自身仓库解析当作外部消费者证据。

建议使用一个临时消费目录，通过工作区解析、已批准的本地安装或本地 tarball 检查：

```ts
import { createMindRuntimeInst } from "@ludens/core/runtime";
import {
  createWorkingContextStore,
  createFileWorkingContextPersistence,
} from "@ludens/core/context-state";
import { createReferenceToolPackages } from "@ludens/core/tool-packages";
```

验证的是这些真实导出可被消费，不要求为所有内部 wildcard 路径生成单独测试。

本地打包属于可选验证，不等于 npm 发布；必须在临时目录输出，不改变许可证或版本，不上传 registry。消费者测试不需要网络或真实服务凭据。

### 11.3 参考入口

优先复用现有：

```text
examples/mind-runtime/run.ts
examples/mind-runtime/tool-disclosure.ts
examples/mind-runtime/cognition.ts
examples/mind-runtime/README.md
```

Final 不应再生成三套同义 demo。可在现有 cognition 示例上补一个小型、明确的验收入口或导出的 runner，但仅在实际复用困难时新增文件。[B10]

对最终推荐入口，应确认：

1. 从 README 给出的工作目录可以直接运行。
2. 无网络、无真实模型、无付费 Provider 即可跑机制验证。
3. 所需配置显式给出，权限默认受限，包和 Provider 不隐式注册。
4. 输出是结构化事实：Run endReason、工具调用、workspace revision、执行状态、错误、限制。
5. 脚本模型 finalMessage 不作为执行成功证据。
6. finally 中的清理尊重 Shutdown 报告和 caller-owned 存储的在途操作。
7. 示例执行失败时有明确非成功退出/结果，不能打印一句 done 就算通过。

### 11.4 运行指南应包含什么

建议 `docs/runtime/mind-runtime.md` 采用以下结构：

```text
版本和运行环境
最小组合
配置组合 A0–A4
公开 API 与返回值
权限/绑定/所有权
事件和外部执行
工具渐进披露
工作区/提炼/投影/重读
本地持久化和恢复
Shutdown 与常见故障
L5/L6/Adapter 接入
已接受限制与非目标
验证证据和更新规则
```

所有范例以当前代码为准。对尚未实现的高层能力使用“需要外部提供”而不是给出貌似存在的调用方式。

### 11.5 L5 接入说明

明确说明当前的真实路径：

- 知识与记忆：经已授权的 Provider 接入 P7，由 Agent 通过工具按需查询，不在系统提示词预装整库。
- 短认知分析：默认复用 `CognitiveProvider.query()` 与 `resource__query(source="cognitive")`。
- 世界状态：使用相应 WorldModelProvider/观察源，保持世界、版本、观测时间与未知状态。
- 大结果：进入 F5 的引用/读取/工作区路径，不把 raw payload 塞进固定提示。
- 长研究：仅在配置并授权 P8 时使用已有路径；无 P8 时明确不可用。

L5 提供实际认知和知识后端；P7 只是统一访问机制。只读查询可能消耗模型或网络成本，付费 Provider 的预算和使用量由可信组合明确配置，不因 `sideEffect: none` 自动获准。

### 11.6 L6 与 Adapter 接入说明

必须区分：

```text
能力描述存在
≠ 存在执行实现
≠ 工具已经披露
≠ 调用已经获授权
≠ 执行已完成
≠ 游戏目标已实现
```

说明 `CapabilityDescriptor` 的 guide/tool 区别、`executionToolName` 到 ToolPackage 的发现路径、真实 Handler 的注册方式，以及长期行为如何通过既有 P6 接纳/反馈。

Agent 选择目标和参数；trusted handler 填写 Session/Turn/Run/ToolCall 身份、binding、必要有效性约束与资源声明。Provider 文本不能代替执行授权。

最终指南应给出“添加一个新 Provider”和“添加一个有界行为工具”的最小范例，但不在 Core 编写农业、建筑或战斗策略。

### 11.7 本批退出条件

- [ ] 公共导出可被独立消费，运行环境与打包边界说明真实。
- [ ] 推荐示例能运行默认、事件触发与拒绝路径，输出不夸大结果。
- [ ] L5/L6 接入不依赖阅读或修改 Runtime 私有状态。
- [ ] Runtime 内部英文文本与外部原文语言边界保持。
- [ ] 新指南有明确版本/基线，不复制旧阶段已过时限制。
- [ ] 不发生未授权的发布、合并、tag、许可证或版本变更。

---

## 12. FINAL.6 — 聚合验证、冻结与移交

### 12.1 固定验收候选

完成 FINAL.2–FINAL.5 的必要改动后，记录候选代码 SHA。不要用“当前 HEAD”替代可追溯身份。

为避免文档自引用提交的循环，区分：

- **代码验收 SHA**：测试和 Review 针对的最后一个代码/测试变更提交。
- **冻结记录 SHA**：记录验收结果的文档提交，可以晚于代码验收 SHA。

若冻结记录提交还包含生产代码/测试/配置改动，前面的测试和 Review 不能自动覆盖它，必须重新执行受影响验证并更新代码验收 SHA。

### 12.2 最终检查顺序

1. 检查冻结候选 diff、工作树和未提交内容。
2. 运行受影响专项与公共入口消费检查。
3. 运行 Core typecheck 与全量测试；覆盖率按 AGENTS 对变更模块的要求记录。
4. 运行推荐示例及选定重启场景，记录 Node、OS、配置和出口状态。
5. 运行 mandatory code-review；涉及设计/持久化/权限时增加适用的专项 Review。
6. 修复有效发现，重新验证和复审变化的 diff。
7. 更新不变量台账、限制登记、冻结声明。
8. 提交并 push 后核对远端 SHA；未 push 不得写成远端已交付。

### 12.3 不把测试数量当完成目标

基线 1,699 是参考，不要求 Final 必须超过某个整数。

- 合并表驱动用例后数量下降不必然有问题，但不能丢失原有行为覆盖。
- 新增测试少但关键断言强，优于大量内部 helper 测试。
- 全量 suite 通过不替代实际示例可运行，因为 examples 未必处于 Core tsconfig 覆盖范围。
- 静态审计 PASS、代码 Review PASS、测试运行 PASS 和 CI PASS 是不同证据，分别记录。

### 12.4 冻结检查表

- [x] FINAL.1–FINAL.5 的必需项均有 Passed 或批准的 Not Applicable（§24.2/§24.3）。
- [x] 所有阻塞性正确性问题关闭，无“已知必须修复但先 Completed”（§20.3 FIN-B01 Closed）。
- [x] 新公共变更已批准，或本阶段明确没有公共行为变更（§25.8/§29.3：无新增公共 API）。
- [x] 无第二个主 AgentLoop、平行 Session 状态机或游戏特定策略渗入 Core（§29.1 聚合 diff 仅注释/测试/示例）。
- [x] 新老配置、授权、包快照、工具协议、证据、恢复与 Shutdown 有匹配证据（§24.2/§26/§27）。
- [x] 完整任务的实际 ModelRequest 在 S2/S3 中被检查；真实 Token/费用未测量并标记 Not Measured（§29.6）。
- [x] 交付指南/示例与实际导出一致（§28.3/§28.4；临时消费者 + 五条示例 + 独立 typecheck）。
- [x] 实施记录没有 pending 与 Complete 相互矛盾（本表与 §20.1/§29.8 已对齐）。
- [x] 代码验收 SHA `121b24c`、远端 `f33a7d1` 已记录；文档 SHA 由本次最终文档提交固定（`git log` 可追溯）。
- [x] 移交项有明确归属和“不阻塞当前冻结”的理由（§29.5/§29.7）。

### 12.5 冻结之后

冻结意味着后续接入遵循当前契约；不意味着不能修 bug。

- 普通 Provider/Adapter 接入优先不修改 MindRuntime 公共类型。
- 新的公共字段、权限语义、持久化格式或跨层职责变化单独走提案与 Review。
- 领域能力失败先判断是 L5/L6/Adapter 数据或实现问题，不能默认回到 L7 加提示词/Manager。
- 如新证据证明现有保证不成立，开具明确缺陷并限定范围，而非宣布所有阶段重新开始。

---

## 13. 集中验收场景表

这是场景清单，不是必须新增同样数量的测试函数。已覆盖项直接引用既有证据。

| ID | 场景 | 主要检查对象 | 默认处理 |
|---|---|---|---|
| S1 | 最小配置/功能关闭/无需认知 | 公共 API、实际请求、查询次数 | 复用并核对 |
| S2 | 多文档、多页、冲突、提炼、重读 | ModelRequest + Transcript + 工作区 | 补齐既有延期 fixture |
| S3 | 显式行为→终态→新 Run→反思 | P6/P5 接线、Run、工作区、披露视图 | 复用 F6-Final 并加强去重断言 |
| S4 | 顺序持久化重启 | 文件存储、恢复报告、原始结果、执行身份 | 用已有后端补一条组合路径 |
| S5 | Shutdown 超时、在途清理与重试 | 清理报告、调用次数、owned/borrowed | 复用 F3；仅组合有缺口时新增 |
| S6 | 公共导出消费与示例 | 本地消费者/真实进程出口/文档命令 | 补独立消费验证 |

边界矩阵应嵌入这些场景或既有专项测试：

- 权限拒绝、缺 Provider、工具未披露。
- query/read 最终预算恰好相等及多 1 字节。
- 同批 read+commit 不消费新页，后续调用可消费。
- 确定性候选失败不占容量，临时存储失败可重试。
- 源版本变化、partial、未知/过期证据保持标签。
- 已发布结果的重复 Notice 不产生新的 Run/写入/执行。
- 超出投影容量明确失败，不恢复旧全文。

不要把上述每个边界再复制到 S2/S3 的每个步骤。复用证据并说明遗漏边界，保持测试能够定位失败。

---

## 14. 跨层不变量与验收矩阵

| ID | 不变量 | 主要现有证据入口 | Final 必须确认 |
|---|---|---|---|
| FIN-C01 | 统一组合入口、主会话单一 AgentLoop | runtime/factory、run、integration | 没有新包装器自建循环 |
| FIN-C02 | 用户输入只记录一次 | runtime/run、agent/request-builder | 文档不教调用方重复 append |
| FIN-C03 | 模型/预算/上下文 Profile 按当前 Run 固定 | reasoning、runtime/run | 包加载/认知查询不偷偷变模式 |
| FIN-C04 | 权限独立于发现与披露 | tool-disclosure、tools/dispatcher | 调用方拒绝不被默认策略兜底 |
| FIN-C05 | 可信身份不来自模型参数 | resource-tools、context-state、execution | Session/world/principal 不越界 |
| FIN-C06 | 当前 Tool Batch 固定快照 | agent/exposure、tool-packages/controller | load/unload 只影响下一次模型调用 |
| FIN-C07 | 知识/认知结果不自动执行 | cognitive-orchestration | 简单任务无需认知；风险不自动变行为 |
| FIN-C08 | 最终序列化资源响应有界 | extensions/resource-tools | ref/requestedRef/UTF-8 都计入 |
| FIN-C09 | 原始 Transcript 不被投影改写 | context-projection | 全文/hash/配对精确保留 |
| FIN-C10 | 候选接受、发布、消费分开 | distillation-receipt、workspace-store | 成功回执与候选身份一致才发布 |
| FIN-C11 | 确定性失败不堵塞 pending | workspace-store | 包括最终 revision/JSON 大小 |
| FIN-C12 | 每条结论保留自己的证据 | projection-verifier、context-projection | 范围/hash/freshness/假设不退化为全局字符串 |
| FIN-C13 | 新读取有首次正文呈现 | context-projection | 同批 commit 不得提前隐藏 |
| FIN-C14 | 投影工作量限制不导致旧正文回归 | runtime/projection-plan | 上限明确失败，覆盖与 P3 候选一致 |
| FIN-C15 | 未读/未覆盖信息不冒充已处理 | distillation-tool、Reader | partial/unresolved 不被摘要抹掉 |
| FIN-C16 | 外部执行接纳不等于目标完成 | execution/handoff、F6 场景 | running/completed/目标成果分别表达 |
| FIN-C17 | Notice 与原 Tool Batch 配对后交付 | receipt-barrier、runtime/execution | 异步终态由真实 P5 唤醒路径接入 |
| FIN-C18 | 重复交付不产生重复工作 | runtime/event、delivery-recovery | 检查 Run/模型请求/workspace/start，不只 start |
| FIN-C19 | 工作区跨 Run 保留，披露按 Run 生命周期 | context-workspace、F6 notice | 无偷偷继承已加载工具/权限 |
| FIN-C20 | Restore 不盲目重启未知执行 | runtime/recovery、integration | ready 与未知事实一致 |
| FIN-C21 | 所有权 fence 覆盖实际写入 | runtime/lease、session/lease | Mode B 注入与使用说明一致 |
| FIN-C22 | Shutdown 超时不是清理失败终态 | runtime/shutdown | 重试复用在途操作，caller-owned 不误关闭 |
| FIN-C23 | P8 隔离授权与研究恢复边界 | subagents/restart、e2e-handoff | 仅启用配置纳入；无隐式子任务 |
| FIN-C24 | 缓存不是权限或事实权威 | artifact-access、resource service | 命中仍核对身份/hash/有效范围 |
| FIN-C25 | 观测不能反转业务状态 | hooks/metrics 与 runtime | 不用 Metrics 成功代替业务成功 |
| FIN-C26 | 导出、示例、运行指南一致 | package.json、runtime/index、examples | 独立消费通过；不编造 CLI/API |

表中路径是测试目录简称；FINAL.1 应补成真实文件名与 test 名称。没有找到证据的项不能只因为名字相似就标记 Passed。

---

## 15. 已接受限制、延期事项与处理归属

### 15.1 限制登记不是免责段落

每条限制必须包含：

```text
触发条件
系统实际如何表现
是否会产生副作用 / 数据风险
调用方如何检测
当前可用处理办法
明确不承诺什么
后续归属 / 是否阻塞冻结
```

不能只写“未来优化”，也不能把有确定数据损坏或越权的缺陷放进 Accepted Limitation 以获得 PASS。

### 15.2 基线应继续保留的限制

| 编号 | 限制 | 当前应采取的方式 | Final 处理 |
|---|---|---|---|
| LIM-01 | 内置所有权/文件存储不承诺多主机并发 | 明确 Mode A/B 和共享 Store 要求；Mode C 单独设计 | 不新增分布式机制 |
| LIM-02 | 持久化 Wakeup Delivery 不等于持久化全量 Event Queue | Observation 前丢失依赖 Source 重投；标明缺失与重投语义 | 核对运维说明 |
| LIM-03 | 默认内存状态不跨进程恢复 | 按组件列出持久化注入要求；选定组合做顺序重启测试 | 不把默认配置标为耐崩溃 |
| LIM-04 | 运行中永久挂起写入持有 fence | 停止新工作、诊断 stuck runtime；不自动宣称接管成功 | 保留，不强造事务取消 |
| LIM-05 | Shutdown 等待超时不取消底层所有异步工作 | 报告 pending；复用在途清理；由调用方决定退出策略 | 验证说明，不假设硬杀 |
| LIM-06 | 投影条目上限是明确停止，不含自动压缩恢复 | 报告 `projection_limit`；通过实际可用接缝作显式后续处理 | 验证无全文回归；自动恢复后续 |
| LIM-07 | `context__workspace` 详情未全面纳入消费投影 | 保持输出有界、按需读取，不宣称所有控制结果都会自动变短 | 不重开 F5 泛化工程 |
| LIM-08 | 默认 Reasoning Pending 为 advisory 内存状态 | 如需恢复，由调用方提供符合契约的 Store | 不自动升级成硬性决策指令 |
| LIM-09 | P8 worker 状态不可确认时可能 unknown | 不自动重跑；需要新的显式授权与预算才新建研究 | 复用已有研究边界 |
| LIM-10 | 部分提示来源需要稳定/确定性 | 同输入提供稳定文本，避免加载准入与构建阶段产生不同固定开销 | 指南明确约束，不另造提示缓存服务 |
| LIM-11 | Provider 访问有界不等于任意外部系统免费或安全 | 调用方配置访问范围、成本授权和超时 | 真实付费资源后续单独接入 |
| LIM-12 | 实际模型、游戏表现与费用尚未验证 | 明确 Not Run / Not Measured，保留评估入口 | 不阻塞 L7 机制冻结 |

FINAL.1 必须以最新代码/记录复核上述条目；已被后续提交解决的限制应移入“已解决历史”，不能机械保留过时说明。[B06][B08][B09]

### 15.3 本阶段应关闭、不能直接延期的事项

- 当前声称支持的公共入口无法被消费。
- 推荐示例按说明不能运行，或默认缺权限却宣称开箱可用。
- 资源最终正文越过已承诺预算而返回成功。
- 资料被精简后无法重读、原始 Transcript 被改写、跨来源证据混淆。
- 跨 Run 的工具权限/加载状态错误继承。
- 回执不足却发布结论、未知执行被重复启动。
- 基线承诺的恢复配置丢失数据却报告 ready。
- 文档把模型脚本或指标字段当成真实游戏完成事实。

### 15.4 交接到后续工作的清单

| 工作方向 | 应接收的产物 | 不应要求改动的 L7 基础 |
|---|---|---|
| L5 认知 | 版本化资源访问、查询说明、证据/假设输出合同 | Session/Run 状态所有权 |
| L5 知识/记忆 | Provider 接口、访问域、引用/版本/时效规则 | P3 自动检索全部数据 |
| L6 行为 | 能力目录、包发现、明确授权、P6 执行反馈 | 另一套 Action/Run 管理器 |
| Adapter | 世界绑定、事件正规化、可验证执行与实际连接生命周期 | Core 中的游戏规则/物品名 |
| 模型行为评估 | 可运行组合、真实 ModelRequest/工具轨迹与评价维度 | 为提高指标硬编码强制认知流程 |
| 成本/性能评估 | Provider usage、模型调用数、请求规模、缓存事实 | 未实测即宣称费用收益 |
| 运维增强 | 限制台账、诊断和恢复接缝 | 未批准的多主机所有权系统 |

---

## 16. 测试组织、异步断言与证据质量

### 16.1 保持测试接缝稳定

优先从以下接口进入：

- `createMindRuntimeInst()` 及 Runtime 公开方法。
- 真实 Dispatcher + 注册工具，而不是直接调用私有 handler 来跳过授权。
- 记录实际 `ModelRequest` 的 Fake ModelProvider。
- 受控 ResourceProvider / ExecutionPort / EventSource。
- 已有 SessionStorage、WorkspacePersistence、Journal 的公共注入接缝。

检查持久化事实时可以读取已确认的 Store 接口；不要读取 Runtime 闭包或修改私有字段。

### 16.2 负向断言需要真正的完成边界

以下写法证据不足：

```text
emit(event)
立即 assert(no new run)
```

因为事件还可能没被处理。

正确做法是在已存在的交付/处理承诺、可控 Promise Gate 或明确 drain 条件之后检查：

```text
事件已进入并完成本次处理
→ 待交付检查完成
→ 指定 Run 已结束或确认未接纳
→ 断言 Run / ModelRequest / revision / start 不变
```

不要为测试添加生产轮询器。使用已有 harness 的等待工具时，应等具体事实而不是固定睡眠时长；设置测试级超时以使死锁可诊断。

### 16.3 期望值必须独立

- hash 计算可使用公开算法验证，但不要用被测投影函数生成“期望投影”。
- 关键正文使用已知字面量或 fixture 的权威源，检查精确相等。
- 预算的边界长度可由公开序列化样本计算，但最终行为仍应经过真实工具/Service 路径，并验证实际错误字段。
- 工作区 revision/调用次数由预定操作序列推导，不从实际结果反推期望。
- 发生合法变化时不依赖随机 ID 的字面值；验证关联关系与可信来源即可。

### 16.4 小规模高价值原则

不设置“必须新增 N 个测试”的指标。建议一套共享 Runtime fixture，少量表驱动分支覆盖核心行为。

如需重构旧测试，先记录原有覆盖与断言映射。减少测试块不是删除负向覆盖；拆分测试不是为了提高数量。测试与文档变更也必须经过实际 Review。[B01]

### 16.5 真实模型评估的独立性

Final 可以提供或记录一个后续真实模型评估入口，但不要求本阶段运行。

未来评估至少分开：

- 普通任务是否避免不必要的认知调用。
- 信息不足时是否主动查询合适资源。
- partial/冲突/过期证据是否得到正确处理。
- 工具拒绝或执行失败后是否产生合理、授权范围内的下一步。
- 整任务调用数、耗时、质量与费用。

没有真实试验就标 Not Run。不得将脚本中的预定 `context__commit` 当成模型已经学会反思。

---

## 17. 预算、性能与成本的验收记录

### 17.1 Final 必须验证的预算正确性

- 所有实际请求服从当前 ContextProfile；调用方显式配置的上限不被绕过。
- F4 load 检查采用当前 Run 的固定内容规则，与 P3 组装一致。
- P7 最终响应包含派生引用和 metadata 的实际大小，不只看中间对象。
- F5 Reader 页和工作区有界，首次读取不被立即隐藏，消费后不重复携带全文。
- 超限失败可观察，不能通过静默改变事实/权限/目标“优化”。

### 17.2 必须记录但不硬性要求改善的指标

对 S2/S3 的完整任务记录：

| 指标 | 说明 |
|---|---|
| 模型调用总数 | 包括 discover/load/read/commit 增加的轮次 |
| 工具调用总数 | 区分资源、披露、上下文、行为，不使用无界标签 |
| 每次实际 ModelRequest 的估算输入 Token | 记录 estimator/配置和峰值 |
| 整任务估算输入总量 | 全部调用累加，不以单轮缩短代表总量下降 |
| 原始正文重复量 | 同时检查原始结果与 Reader 页，不只比较一条 tool message |
| 原始 Transcript 体积 | 允许保留原文，不把磁盘保留当成请求膨胀 |
| projection/ref/read/commit/published 计数 | 来自现有指标或事实检查，不能新增指标驱动策略 |
| 阶段耗时 | 同环境机制测量，不外推线上性能 |
| Provider usage / cache / 费用 | 没有真实提供就 unknown/Not Measured，不能填 0 冒充免费 |

可以对有/无投影做同输入、同 profile、同脚本的本地比较，但无投影模式若超限，应报告“基线不能完成”，而不是捏造缺失轮次的费用。

### 17.3 不要求统一节省比例

渐进披露和显式读取可能增加模型轮次。Final 的正确性门槛是：预算真实、已消费正文不重复、证据不丢、任务能够在声明范围内运行。

不能为了达成“减少 50% Token”等任意指标，隐藏首次读取、删掉冲突、放宽验证或把模型需要的来源全部移走。

---

## 18. 开发推进、Review 与提交规则

### 18.1 每批开始

先读取本文进度、当前批次范围与 `AGENTS.md`，再检查代码。记录：

```text
当前批次：FINAL.x
当前基线 SHA：
工作树/暂存区状态：
本批问题或验收目标：
已有证据：
计划修改文件：
允许的测试接缝：
不处理事项：
完成条件：
```

每批仅处理自己的目标。若其他提交已经解决某项，不重复修改。

### 18.2 必需与条件 Review

按当前 AGENTS 执行：[B01]

```bash
npx skills add mattpocock/skills --skill code-review
```

安装不等于执行。必须实际调用 skill，审阅最终 diff 与相关上下文，修复有效发现并复审到明确 PASS。

条件 skill：

- 新公共接口、依赖方向或跨模块架构变化：`codebase-design`。
- 根因定位、死锁、性能退化、异常状态：`diagnosing-bugs`。
- 权限、持久化或高风险差异：已安装且可用时使用 `differential-review`。
- 功能、修复、测试调整：按仓库要求使用可用 `tdd`，确认接缝并遵循红→绿→重构。

不要每批无差别运行所有 skill。不得杜撰未提供的安装命令，也不得因一个工具失败就说“人工自审等价通过”。必需 code-review 无法执行时暂停提交并说明阻塞；条件 skill 的不可用按 AGENTS 记录并采用允许的流程。

### 18.3 Review 与测试分别过关

```text
最小实现/测试
→ 受影响专项 + 类型检查
→ 必需 Review + 适用专项 Review
→ 修复
→ 重跑受影响验证
→ 对变化 diff 复审
→ 证据台账更新
→ 明确路径暂存
→ Commit
```

Review 后又修改生产代码、测试或配置，旧 PASS 不能自动覆盖新的 diff。

### 18.4 提交规则

- 每批独立 commit，或在当前批次内将代码与文档分开；提交说明记录实际行为，不写泛泛的 final fix。
- 不使用 `git add .` 或 `git add -A`；显式列出本任务文件。
- 不 reset、clean、rebase 或提交其他贡献者未提交工作。
- 不修改许可证或发版本；merge/tag/publish 必须另获授权。
- push 后核对远端 SHA。未推送时在报告中明确“仅本地”，避免远端审计重复读取旧版本。

### 18.5 建议命令

以下命令只是执行模板，运行者必须在实际环境执行并记录输出。不要在未执行时把它们填入 PASS。

仓库根目录，开始前：

```bash
git branch --show-current
git rev-parse HEAD
git status --short
git diff --stat
git diff --cached --stat
git ls-remote origin refs/heads/dev/mind-runtime
```

在 `packages/core` 目录，使用基线确实存在的脚本：[B03]

```bash
npm run typecheck
npm test
```

示例专项命令（按本批实际文件调整，不必全部运行）：

```bash
node --test test/extensions/resource-tools.test.ts test/runtime/cognitive-orchestration.test.ts
node --test test/runtime/context-projection.test.ts test/runtime/context-workspace.test.ts
node --test test/runtime/recovery.test.ts test/runtime/shutdown.test.ts
```

修改测试后按仓库要求记录覆盖率；最终聚合可执行：

```bash
node --test --experimental-test-coverage "test/**/*.test.ts"
```

回到仓库根目录，在已验证的 Node 环境运行参考示例：[B10]

```bash
node examples/mind-runtime/cognition.ts
node examples/mind-runtime/cognition.ts --event
node examples/mind-runtime/cognition.ts --deny-work
git diff --check
```

examples 的类型检查若不在 Core tsconfig 中，应补一条经验证的独立 typecheck 命令或临时测试配置，并记录真实命令；不要假称 Core 的 typecheck 已覆盖全部 examples。

最终提交后：

```bash
git log -1 --oneline
git status --short
git ls-remote origin refs/heads/dev/mind-runtime
```

push 本身按调用方授予的 Git 工作流权限执行；本计划不授权强推、发布或合并。

---

## 19. 证据归档与单批报告模板

### 19.1 证据必须绑定代码

每条运行证据至少记录：

```text
代码 SHA / 文档 SHA
验证时间（包含时区）
工作目录
操作系统 / Node / TypeScript 版本
关键配置与启用的持久化后端
命令
退出码
测试通过/失败/跳过数量
变更模块覆盖率与未覆盖分支
原始日志位置或可复核摘要
验证等级与没有证明的内容
```

原始日志可以保存在 approved 的 CI artifact 或本地审计输出中；Git 中保存有界摘要与定位信息，避免把大量重复控制台日志提交进源码仓库。

### 19.2 单批实施记录模板

```markdown
### FINAL.x — <名称>

- 状态：Not Started / In Progress / Blocked / Complete
- 起始 SHA：
- 范围与根因/缺口：
- 实际修改文件：
- 公共契约变化：无 / 已批准的具体变化
- 复用的测试接缝与证据：
- 新增/加强的外部行为断言：
- 实际执行命令与结果：
- 覆盖率与合理例外：
- 使用的 Review skill、轮次与最终结论：
- 仍存在的限制与归属：
- 代码提交：
- 文档提交：
- 是否 push / 远端 SHA：
- 下一批允许处理的事项：
```

### 19.3 未执行与失败的写法

正确：

```text
静态审计完成；未在本环境执行测试。
仓库记录报告 1699 pass；Final 候选测试尚未执行。
CI check-runs 为空；没有独立 CI 证据。
真实模型评估 Not Run；机制 fixture Passed。
```

错误：

```text
看过测试源码，所以全量已通过。
没有 CI 失败，所以 CI PASS。
Fake Port 返回 completed，所以游戏目标达成。
投影估算减少，所以实际费用下降。
```

### 19.4 冻结报告不需要成为公共 API

可以用以下文档模板，不要求创建对应 TypeScript 类型或 Runtime 方法：

```markdown
# MindRuntime Final — Freeze Record

- 状态：Ready for Freeze / Frozen / Blocked
- 冻结范围：L7 MindRuntime 机制与公共契约
- 代码验收 SHA：
- 冻结记录 SHA：
- 远端分支 SHA：
- 已验证环境：
- 已验证配置组合：
- 已验证部署模式：
- 公共入口：@ludens/core/runtime

## 验收
- FIN-C01–FIN-C26：<台账链接/章节>
- S1–S6：<结果与等级>
- 类型检查：
- 全量测试：
- 示例/公共消费：
- 恢复证据：
- Review：

## 未完成但不阻塞
- <限制、可观察行为、操作办法、归属>

## 明确不声称
- 真实模型自主选择质量：Not Run / 独立评估记录
- 真实游戏能力：Domain Integration Pending
- 实际费用收益：Not Measured / 独立测量记录
- Mode C 分布式保证：Not Supported by Built-in Configuration

## 移交
- L5：
- L6：
- Adapter：
- 评估/运维：
```

---

## 20. Final 进度与待办表

### 20.1 批次进度

本表初始化为未开始，不能因为前序阶段完成就预填 Final PASS。

| 批次 | 状态 | 实施基线 | 测试/证据 | Review | Commit / Remote |
|---|---|---|---|---|---|
| FINAL.1 基线与台账 | Complete | `f33a7d1` | 基线 typecheck + 1699 tests；FIN-C/S 映射见 §24 | 文档随最终批 Review | 文档提交汇入最终批 |
| FINAL.2 契约与配置 | Complete | `f33a7d1` + 注释修正 | 契约/默认值/授权/所有权表见 §25；`npm run typecheck` exit 0（2026-11-16，修改后） | 6 轮 review，最终 PASS | `4481a56`；文档汇入最终批 |
| FINAL.3 跨阶段任务 | Complete | `4481a56` | `node --test` 27 pass；`c3e4873` 提交内全量 1701 pass；typecheck exit 0 | 5 轮 review，最终 PASS | `c3e4873`；文档汇入最终批 |
| FINAL.4 恢复与故障 | Complete | `c3e4873` | S4 1 pass；全量 1702 pass；typecheck exit 0 | 2 轮 review，最终 PASS | `06c7a52`；文档汇入最终批 |
| FINAL.5 运行与接入指南 | Complete | `06c7a52` | 消费验证 exit 0；示例 5 条命令 exit 0；示例独立 typecheck exit 0；全量 1702 pass | 3 轮 review，最终 PASS | `121b24c`（示例）；文档汇入最终批 |
| FINAL.6 聚合冻结 | Complete（验证/Review；冻结待文档提交） | `121b24c` | typecheck 0；全量 1702 pass；示例/消费/S4 通过 | 聚合 Review PASS（Standards + Spec） | 文档提交待执行（本次最终文档提交） |

### 20.2 已知需要本阶段处理的事项

| ID | 项目 | 类型 | 推荐批次 | 状态 |
|---|---|---|---|---|
| FIN-T01 | 保留 F1 文件历史，建立独立 Final 入口 | 文档 | FINAL.1 | Done（§2.3/§24） |
| FIN-T02 | 当前公共导出/方法/默认值/所有权表 | 契约核验 | FINAL.2 | Done（§25.1–§25.6） |
| FIN-T03 | F4+P7+F5 工具组合的真实预算与授权配置 | 配置核验 | FINAL.2 | Done（§25.4–§25.5） |
| FIN-T04 | F5 多文档、多页、冲突资料的完整 fixture | 组合证据 | FINAL.3 | Done（§26.3） |
| FIN-T05 | F6 重复终态后再次检查 Run/请求/revision | 断言加固 | FINAL.3 | Done（§26.4/§26.5a） |
| FIN-T06 | 最终资源响应恰好等于上限、actualBytes 断言 | 断言加固 | FINAL.3 | Done（§26.5） |
| FIN-T07 | 一套受支持文件后端的顺序重启验收 | 组合证据 | FINAL.4 | Done（§27） |
| FIN-T08 | Shutdown/投影容量/事件重投的操作说明 | 运维契约 | FINAL.4 | Done（§27.5/运行指南 §9） |
| FIN-T09 | 独立消费者使用公共导出运行最小入口 | 交付证据 | FINAL.5 | Done（§28.3） |
| FIN-T10 | F6.3 `PASS pending` 与 Review 轮次一致性 | 文档 | FINAL.5 | Done（§28.6 记录实际轮次） |
| FIN-T11 | 最终候选全量验证、Review 与远端 SHA 核验 | 冻结证据 | FINAL.6 | Complete（本地候选；聚合 Review PASS；未 push；文档提交待执行） |

上述是收尾动作，不表示每项都需要生产代码改动。已经由新提交完成的项目，核实证据后直接关闭。

### 20.3 新发现登记

| ID | 影响契约 | 触发条件/证据 | 是否阻塞 | 最小修复范围 | 验收 | 状态 |
|---|---|---|---|---|---|---|
| FIN-B01 | `MindRuntimeContextStateProjectionOptions.maxEntries` 默认值说明 | `src/runtime/types.ts:172` 注释写“defaults to 8”，`src/runtime/runtime.ts:814` 实际默认 64 | 否（文档偏差） | 修正注释为 64 | 2026-11-16 在 `packages/core` 运行 `npm run typecheck`，exit 0（修改后） | Closed（FINAL.2） |

不要提前列几十个想象中的 bug，也不要用永久递增的 R 编号替代根因说明。

---

## 21. 后续接入的交接标准

Final 结束后应向下一层交付四类清晰内容。

### 21.1 给 L5 实现者

- 有哪些 Provider 接口，哪些是只读查询，哪些长期写入尚未提供。
- 如何声明知识、记忆、认知、世界状态的来源、时效、版本和不完整性。
- 如何在真实世界绑定下返回资源，不泄漏另一个世界/用户资料。
- 大结果如何进入 F5，哪些结论由 Agent 显式形成。
- 怎样保持领域计算与游戏动作分离。

### 21.2 给 L6 实现者

- 能力目录与 guide/tool 的区别。
- 现有行为工具与 ToolPackage 的关系。
- 如何声明 side effect、权限、输入/成本/取消/终态。
- 如何把动作反馈和结果证据交给 P6，不伪造目标完成。
- L6 Skill 创建、学习、沙箱、发布仍需要自己的设计，不由 Final 偷偷实现。

### 21.3 给 Adapter 实现者

- 初始化/关闭、事件正规化、世界/执行绑定、资源注册和权限边界。
- 哪些端口必须提供，哪些可以显式 unsupported/unavailable。
- 未观测与离线变化如何表达为 unknown，不编造经历。
- 连接由谁持有，Runtime 生命周期 hook 不等于有权关闭所有外部连接。

### 21.4 给应用与评估实现者

- 最小可运行入口、配置选择、授权策略和存储组合。
- Run 交接、结果读取、恢复报告和清理报告怎么解释。
- 如何收集实际请求/usage，而不持久化不必要的敏感正文或隐藏推理。
- 测试基线是什么，哪些保证仅限脚本机制，哪些需要真实试验。

**移交完成的标准不是文件数量，而是新接入方不必重新拆开 MindRuntime 的基本结构。**

---

## 22. 给开发 Agent 的启动指令

下面内容可以作为启动 Final 的工作指令；它不批准任何未明确列出的公共契约变更：

> 阅读 `AGENTS.md`、`docs/tasks/mind-runtime-final.md` 和 F1–F6 的当前记录。先核对分支、远端 HEAD、工作树与暂存区，将真实基线写入 Final 文档。先推进 FINAL.1，建立不变量与已有证据的映射；随后按 FINAL.2–FINAL.6 分批推进，每批开始前重新读取进度与当前范围。优先复用公共接口、现有示例与测试，只修复有证据的契约问题并补跨模块验收；不得新增认知管理器、第二个 AgentLoop 或游戏策略，不把真实模型/真实游戏评估变成 L7 冻结前置条件。新增或改变公共接口、测试接缝和跨层职责先按仓库规则说明并取得批准。每批执行专项测试和类型检查，按要求实际运行 code-review 及适用专项 skill，修复后复审到 PASS，再显式暂存相关文件、commit 并记录。最终在固定代码 SHA 上执行聚合回归、公共入口消费和顺序重启验证，完成限制/移交清单；push 后核对远端 SHA，才能声明交付。没有新缺陷时不要为了增加工作量改生产代码。

---

## 23. 基线证据索引

本节路径均相对于 `LudensAgent/Ludens`。除另有说明，基线为：

```text
f33a7d11f113b386dfda28c2a58c7dccbbda0b01
```

引用用于追溯本文的基线事实；实施时应核对最新实际代码。历史任务中的数字和状态不等于 Final 已经通过。

| 标识 | 文件/位置 | 支持的基线事实 |
|---|---|---|
| B01 | `AGENTS.md`，§6–§7 | 公共契约批准、code-review、条件 skill、TDD/测试接缝、提交和覆盖率要求 |
| B02 | `docs/tasks/mind-runtime-finalization.md` | 该文件是 F1 历史记录；ops 工作稿不能替代受版本控制记录 |
| B03 | `packages/core/package.json` | 当前包名、TypeScript 源码 exports、typecheck/test 脚本 |
| B04 | `packages/core/src/runtime/index.ts` | `createMindRuntimeInst` 与类型的实际导出 |
| B05 | `packages/core/src/runtime/types.ts` | Runtime options、公开方法、Restore/Cleanup 报告与所有权注释 |
| B06 | `docs/adr/0012-mind-runtime-lifecycle.md`，含 R1/R2 addendum | Mode A/B/C、withFence、在途清理复用、Event Queue 非全持久化等边界 |
| B07 | `docs/adr/0013-system-tool-package-disclosure.md`；`docs/tasks/mind-runtime-f4-final.md`；相关 F4 已关闭审计 | 工具包、披露快照、权限独立、加载预算准入的既定边界 |
| B08 | `docs/adr/0018-context-lifecycle-closure.md`；`docs/tasks/mind-runtime-f5.md` | 候选结算/回执、结构化证据、Reader 消费、投影上限和延期完整 fixture |
| B09 | `docs/tasks/mind-runtime-f6-cognitive-orchestration.md`，§6.6–§7.2 | F6-Final 完成记录、1699 测试的仓库报告、真实模型/领域/费用未验证 |
| B10 | `examples/mind-runtime/README.md`；`examples/mind-runtime/cognition.ts` | 参考命令、progressive/F5/P7/P6 配置、显式 Schema 守卫与拒绝路径 |
| B11 | `packages/core/src/context-state/index.ts`；`workspace-store.ts`；`workspace-types.ts` | 文件/内存工作区持久化导出、Store 接缝、hasPublishedOperation 与容量约束 |
| B12 | `packages/core/test/runtime/cognitive-orchestration.test.ts`；`test/extensions/resource-tools.test.ts` | F6 终态反馈回归与最终响应预算回归的现有接缝 |
| B13 | `docs/lips/LIP-0000.md`；此前已确认的 MindRuntime 语言边界 | 内部拥有文本使用英文、外部内容保留原语；提案状态按 LIP 流程处理 |
| B14 | `docs/adr/0009-external-cognitive-resources-p7.md`；`packages/core/src/extensions/types.ts` | P7 五类资源、只读知识/认知查询、可信访问上下文与能力描述 |
| B15 | `docs/tasks/p8-operation-manual.md`；既有 P8 测试 | 显式委派、研究授权/预算、计算 binding、worker unknown 与恢复限制 |

### 23.1 当前文档与代码验收的界限

本文编制时核对了远端分支、关键公共类型、导出、规则和已有收尾记录。**没有因为编写本文而运行 Final 的任何测试、修改仓库生产代码或执行新的 Review。**

### 23.2 最终原则

> **Final 要做的是把 L7 MindRuntime 交付清楚，而不是在 L7 里把整个 Ludens 做完。**
>
> 当公共入口可用、关键接缝经验证、权威状态与权限边界清楚、原始证据可追溯、失败可诊断、限制可操作、下一层能按接口接入时，Final 就应结束。后续领域能力建设沿这些接口继续，不再反复扩大本层的收尾范围。

---

## 24. FINAL.1 — 基线、范围与证据台账

### 24.1 实施基线核对（2026-11-16，Asia/Shanghai；以下为 FINAL.1 记录时的快照）

```text
当前批次：FINAL.1
分支：dev/mind-runtime
本地 HEAD：f33a7d11f113b386dfda28c2a58c7dccbbda0b01
远端 HEAD：f33a7d11f113b386dfda28c2a58c7dccbbda0b01（git ls-remote origin）
基线提交：docs(f6): record final audit closure
前一代码提交：293c235 fix(extensions): bound final resource tool responses
工作树：除未跟踪的 skills-lock.json 外无改动；无暂存内容
Node：v24.14.1；npm：10.9.0
```

基线检查（在 `packages/core` 执行）：

```text
npm run typecheck  -> exit 0
npm test           -> 1699 tests, 1699 pass, 0 fail (4.7s)
```

这些结果只证明 `f33a7d1` 的现有基线可运行，不证明 Final 的跨阶段场景已经验收。FINAL.3–FINAL.6 必须在最终候选 SHA 上重新执行并记录。

### 24.2 不变量到现有证据的映射

本表是 §14 的验收展开：§14 定义不变量与主要入口，本表补充精确测试名、动作、等级与状态。两者使用同一 ID；若后续修改，以本表为进度依据并同步 §14。

状态含义：`Mapped` = 已定位可复用证据，尚待在 Final 候选上复跑；`Strengthen` = 证据不足，需在指定批次加强；`Gap` = 当前没有组合证据。

| ID | 不变量 | 当前权威实现 | 现有证据（文件 / test） | 本阶段动作 | 等级 | 状态 |
|---|---|---|---|---|---|---|
| FIN-C01 | 统一组合入口与单一 AgentLoop | `runtime/runtime.ts` `createMindRuntimeInst` | `test/runtime/factory.test.ts` composition options；`test/runtime/run.test.ts` a direct Run completes；`test/runtime/integration.test.ts` | 复用 + FINAL.6 全量 | E1/E2 | Passed |
| FIN-C02 | 用户输入只记录一次 | `runtime/runtime.ts` run；`agent/request-builder.ts` | `test/runtime/run.test.ts` a direct Run completes；`test/agent/request-builder.test.ts` | 复用；S1 断言 | E1/E2 | Passed |
| FIN-C03 | Profile/预算按 Run 固定 | `reasoning/profiles.ts`、`runtime/runtime.ts` | `test/runtime/run.test.ts` a pending mode request affects only the next Run；declined pending request | 复用 | E1 | Passed |
| FIN-C04 | 权限独立于发现/披露 | `tools/dispatcher.ts`、`tool-packages/policy.ts` | `test/runtime/tool-disclosure.test.ts` loading a package does not grant execution permission；caller access policy overrides built-in management authorization；`test/tools/dispatcher.test.ts` | 复用 | E1 | Passed |
| FIN-C05 | 可信身份不来自模型参数 | `runtime/runtime.ts` ToolCallContext；`extensions/resource-tools.ts` | `test/runtime/adapter.test.ts` adapter identity is enforced at Session admission；`test/extensions/resource-tools.test.ts` anchored reads default to exact and foreign sessions are denied；`test/runtime/execution.test.ts` execution origin must belong to the current tool call and run | 复用 | E1 | Passed |
| FIN-C06 | 当前 Tool Batch 固定快照 | `agent/exposure.ts`、`tool-packages/controller.ts` | `test/tool-packages/controller.test.ts` load becomes visible only after the batch is committed；failed or missing results do not commit a load；`test/runtime/tool-disclosure.test.ts` preloaded packages are visible on the first model call | 复用 | E1 | Passed |
| FIN-C07 | 知识/认知结果不自动执行 | `runtime/runtime.ts`、`extensions/capabilities.ts` | `test/runtime/cognitive-orchestration.test.ts` a simple task acts without querying cognition；a risk event is presented without executing behavior；only an explicit authorized call starts bounded behavior | 复用 + S1/S3 | E2 | Passed |
| FIN-C08 | 最终序列化资源响应有界 | `extensions/resource-tools.ts` | `test/extensions/resource-tools.test.ts` final serialized responses obey the response byte budget | FINAL.3 加断言（T06） | E1 | Passed |
| FIN-C09 | 原始 Transcript 不被投影改写 | `context-state/artifact-access.ts`、`runtime/projection-plan.ts` | `test/runtime/context-projection.test.ts` large completed results enter the next request as a reference view；earlier projected results do not revert；multi-page reads are consumed only after a covering commit | 复用 + S2 精确正文 | E2 | Passed |
| FIN-C10 | 候选接受、发布、消费分开 | `context-state/distillation-tool.ts`、`workspace-store.ts` | `test/context-state/distillation-receipt.test.ts` publishes only when the receipt names the exact candidate；`test/context-state/workspace-store.test.ts` reports published operations only after a successful publish；`test/runtime/context-projection.test.ts` a committed release candidate becomes a distilled next request | 复用 + S2 | E2 | Passed |
| FIN-C11 | 确定性失败不堵塞 pending | `context-state/workspace-store.ts` | `test/context-state/workspace-store.test.ts` deterministic candidate rejection does not consume capacity；a transient storage failure leaves no candidate and can be retried；rejects a candidate whose final revision would exceed the total bound | 复用 | E1 | Passed |
| FIN-C12 | 每条结论保留自己的证据 | `runtime/projection-plan.ts`、`context-state/projection-verifier.ts` | `test/runtime/projection-plan.test.ts` projects per-conclusion evidence ranges and freshness；`test/context-state/workspace-store.test.ts` preserves structured finding and constraint evidence through publish | 复用 + S2 双来源断言 | E2 | Passed |
| FIN-C13 | 新读取有首次正文呈现 | `runtime/projection-plan.ts`、`context-state/artifact-access.ts` | `test/runtime/context-projection.test.ts` a same-batch read and commit keeps the new page until a later commit；`test/runtime/projection-plan.test.ts` a new read after the last commit stays full until a later commit | 复用 + S2 重读 | E2 | Passed |
| FIN-C14 | 投影工作量上限明确失败 | `runtime/projection-plan.ts` | `test/runtime/projection-plan.test.ts` includes every eligible result and fails explicitly above the limit；`test/runtime/context-projection.test.ts` projection configuration rejects unbounded entries | 复用；FINAL.4 文档化 LIM-06 | E1 | Passed |
| FIN-C15 | 未读/未覆盖信息不冒充已处理 | `context-state/distillation-tool.ts`、`artifact-access.ts` | `test/context-state/distillation-tool.test.ts` marks partial sources and preserves declared freshness；`test/context-state/artifact-access.test.ts` reports structural facts for partial, running, and failed sources | 复用 + S2 partial | E2 | Passed |
| FIN-C16 | 执行接纳不等于目标完成 | `execution/tool-handler.ts`、`execution/runtime.ts` | `test/runtime/cognitive-orchestration.test.ts` only an explicit authorized call starts bounded behavior；terminal execution notices wake a new Run and update the workspace；`test/runtime/execution.test.ts` external execution composes, waits for the receipt barrier | 复用 + S3 断言 | E2 | Passed |
| FIN-C17 | Notice 与原 Tool Batch 配对后交付 | `execution/receipt-barrier.ts`、`runtime/runtime.ts` | `test/runtime/execution.test.ts` external execution composes, waits for the receipt barrier, and wakes through the same loop；the receipt barrier keeps an orphan notice pending | 复用 + S3 | E2 | Passed |
| FIN-C18 | 重复交付不产生重复工作 | `runtime/runtime.ts` delivery、`events/wakeup.ts` | `test/runtime/event.test.ts` duplicate wakeup delivery does not create a duplicate Turn；`test/runtime/delivery-recovery.test.ts` a restart reconciles delivered wakeups without a duplicate Run | FINAL.3 加 Run/请求/revision（T05） | E2 | Passed |
| FIN-C19 | 工作区跨 Run 保留、披露按 Run | `runtime/runtime.ts` composition、`context-state/workspace-store.ts` | `test/runtime/context-workspace.test.ts` injects only the selected workspace and keeps it across Runs；an external handoff keeps the workspace | FINAL.3 加“新 Run 不继承已加载工具”（T05） | E2 | Passed |
| FIN-C20 | Restore 不盲目重启未知执行 | `runtime/runtime.ts` restore/reconcile | `test/runtime/execution.test.ts` restore recovers execution evidence and delivers pending notices without rerunning work；restore without a P6 runtime reports unreconciled open external executions；`test/runtime/recovery.test.ts` | 复用 + FINAL.4 S4 | E2/E3 | Passed |
| FIN-C21 | 所有权 fence 覆盖实际写入 | `session/lease.ts`、`runtime/runtime.ts` `withLeaseWrite` | `test/runtime/lease.test.ts` an expired lease is taken over and the old runtime cannot write；`test/session/lease.test.ts` withFence serializes the write against a takeover | 复用 | E1 | Passed |
| FIN-C24 | 缓存不是权限或事实权威 | `context-state/artifact-access.ts`、`extensions/resources.ts` | `test/context-state/artifact-access.test.ts` a rewritten source invalidates a cached page；repeated exact reads reuse a verified page and never share mutation；the reader tool returns a bounded inline page and denies foreign sessions | 复用 | E1 | Passed |
| FIN-C22 | Shutdown 超时不是清理失败终态 | `runtime/runtime.ts` shutdown | `test/runtime/shutdown.test.ts` a shutdown deadline reports an active Run as pending；a cleanup failure is reported, retried, and then idempotent；a shutdown retry waits for in-flight adapter cleanup；caller-owned hooks and storage are not disposed | 复用 + FINAL.4 S5 文档 | E1 | Passed |
| FIN-C23 | P8 隔离授权与研究恢复边界 | `subagents/*` | `test/subagents/restart.test.ts`；`test/subagents/e2e-handoff.test.ts`；`test/runtime/execution.test.ts` subagent composition / recovery 用例 | 复用；仅启用配置纳入 | E1/E2 | Passed |
| FIN-C25 | 观测不能反转业务状态 | `hooks/*`、`metrics/*`、`runtime/runtime.ts` | `test/runtime/execution.test.ts` observability wrappers are installed once and metrics do not double-count；a failing hook does not fail the Run or suppress metrics | 复用 | E1 | Passed |
| FIN-C26 | 导出、示例、运行指南一致 | `packages/core/package.json`、`runtime/index.ts`、`examples/mind-runtime/*` | 临时消费者目录实际运行公共入口（§28.3）；五条示例命令 + 独立 typecheck exit 0（§28.4） | FINAL.5 补 S6 消费验证与指南 | E2 | Passed |

### 24.3 场景台账

| ID | 场景 | 现有证据 | 本阶段动作 | 状态 |
|---|---|---|---|---|
| S1 | 最小配置 / 功能关闭 / 无需认知 | `cognitive-orchestration` simple task；`context-state` F5 disabled；`tool-disclosure` all mode | 复用；不新增重复测试 | Passed |
| S2 | 多文档、多页、冲突、提炼、重读 | `cognitive-orchestration` 单个 cognitive 来源 + `context-projection` 多页/重读 | FINAL.3 新增一个组合场景（T04） | Passed |
| S3 | 显式行为 → 终态 → 新 Run → 反思 | `cognitive-orchestration` `runNoticeScenario()` | FINAL.3 加强断言（T05） | Passed |
| S4 | 顺序持久化重启 | `delivery-recovery` 文件唤醒存储；`recovery.test.ts` 内存重建 | FINAL.4 补文件后端顺序重启组合（T07） | Passed |
| S5 | Shutdown 超时、在途清理与重试 | `shutdown.test.ts`、`lease.test.ts` | 复用；FINAL.4 文档化运维路径 | Passed |
| S6 | 公共导出消费与示例 | `examples/mind-runtime/*` 内部相对导入 | FINAL.5 补独立消费验证与运行指南（T09） | Passed |

### 24.4 FINAL.2–FINAL.5 预定文件范围与测试接缝

| 批次 | 预定文件范围 | 测试接缝 | 不处理 |
|---|---|---|---|
| FINAL.2 | `docs/tasks/mind-runtime-final.md`、`docs/runtime/mind-runtime.md`；仅在发现真实不一致时修改 `src/runtime/types.ts` 注释或同类文档偏差 | 现有公共构造与类型检查 | 新公共 API、新 Manager、默认值扩张 |
| FINAL.3 | `test/runtime/final-acceptance.test.ts`（候选新增，复用现有 harness）；`test/runtime/cognitive-orchestration.test.ts`（加强断言）；`test/extensions/resource-tools.test.ts`（预算边界行） | `createMindRuntimeInst`、真实 Dispatcher、Fake ModelProvider、受控 Provider/Port、既有 Store 接口 | 私有 handler 直调、生产轮询器、新运行时模块 |
| FINAL.4 | `test/runtime/final-acceptance.test.ts` 或独立恢复测试；必要的 `test/fixtures/` 子进程脚本；运行指南 | 文件 SessionStorage / ExecutionJournal / WakeupDeliveryStore / WorkingContextPersistence；`restoreSession` 公开返回 | Mode C、分布式事务、强杀事务 |
| FINAL.5 | `docs/runtime/mind-runtime.md`、`examples/mind-runtime/README.md`、必要示例修正；临时消费目录（不提交） | 公共子路径导出、`node` 直接运行 TypeScript 源码 | npm 发布、版本/许可证变更 |

### 24.5 FINAL.1 完成检查

- [x] 实施基线与远端一致（`f33a7d1`），未覆盖他人未提交内容（工作树仅未跟踪 `skills-lock.json`）。
- [x] 唯一进度文档进入工作区（`docs/tasks/mind-runtime-final.md`；文档提交按用户要求汇入最后一批）。
- [x] FIN-C01–FIN-C26 与 S1–S6 已映射到具体测试文件和 test 名称；空白项（S2/S4/S6）明确标记。
- [x] 新测试接缝沿用既有公共入口；未新增生产接口或测试专用私有入口。
- [x] 未把模型/领域能力塞入 Final 阻塞清单。
- [x] 未因收尾名义修改生产行为。

### 24.6 FINAL.1 结论

FINAL.1 只建立事实与证据地图，没有修改生产代码或测试。已确认的 Final 工作集中在：S2 多来源组合场景、S3 去重/继承断言、S4 文件后端顺序重启、S6 独立消费与运行指南，以及 FINAL.2 中的默认值文档核对（已发现一处 `maxEntries` 默认值注释偏差，登记为 FIN-B01，见 §20.3）。

---

## 25. FINAL.2 — 公共契约、配置与所有权收束

### 25.1 公共入口与发布面

当前唯一推荐的组合入口：

```ts
import { createMindRuntimeInst } from "@ludens/core/runtime";
```

`packages/core/package.json` 的 exports 全部指向 TypeScript 源文件，没有 JavaScript dist、build 脚本或根工作区包。`@ludens/core/runtime`、`@ludens/core/context-state`、`@ludens/core/tool-packages`、`@ludens/core/extensions` 均已通过包自引用实际解析。

证据（2026-11-16，`packages/core`，Node v24.14.1，代码 SHA `f33a7d1`）：

```bash
node -e "const r = await import('@ludens/core/runtime'); const c = await import('@ludens/core/context-state'); const p = await import('@ludens/core/tool-packages'); const e = await import('@ludens/core/extensions'); console.log(JSON.stringify({runtime: typeof r.createMindRuntimeInst, workingStore: typeof c.createWorkingContextStore, filePersistence: typeof c.createFileWorkingContextPersistence, referencePackages: typeof p.createReferenceToolPackages, resourceTools: typeof e.createResourceTools}));"
# => {"runtime":"function","workingStore":"function","filePersistence":"function","referencePackages":"function","resourceTools":"function"}
# exit 0
```

这是仓库内包自引用，不是外部消费者证据；S6 在 FINAL.5 单独验证。

| 分类 | 入口 | 说明 |
|---|---|---|
| 推荐稳定组合入口 | `@ludens/core/runtime` | `createMindRuntimeInst` 与公开类型/错误 |
| 推荐稳定数据接缝 | `@ludens/core/context-state`、`@ludens/core/tool-packages`、`@ludens/core/extensions` | 工作区/引用、参考工具包、Provider 与 Adapter 合同 |
| 高级底层模块 | `@ludens/core/session`、`@ludens/core/providers`、`@ludens/core/execution`、`@ludens/core/events`、`@ludens/core/subagents` 等 | 可注入后端或实现协议，不承诺长期高层使用面 |
| 未承诺入口 | 其余通配子路径 | 保持可达，不因 Final 删除导出 |

没有新增 `MindRuntimeHost`、`MindRuntimeManager` 或同义入口。仓库内自引用成功不作为外部消费者证据；FINAL.5 单独验证。

### 25.2 Runtime 方法契约

| 方法 | 前置条件 | 失败/返回语义 | 幂等与所有权 |
|---|---|---|---|
| `createSession({ worldSessionId, adapterId? })` | 无活动 Run；本实例没有已组合 Session；`worldSessionId` 非空；配置了 adapter 时绑定必须一致 | 重复 world session → `session_conflict`；适配器不匹配 → `binding_mismatch`；缺少所需适配器 → `adapter_unavailable`；组合/ingress 失败会释放 owned 资源并返回对应错误 | 不是幂等创建；Runtime 持有唯一活动 Session；失败后不留下阻塞 world id 的未组合 Session |
| `restoreSession(sessionId)` | Session 存在于 storage、未 closed；adapter 身份一致；无活动 Run | 返回 `RestoreResult` + `ready`、`recovery.stages`、`issues`、`executionRecovery`、`wakeupRecovery`、`observedNotices`；不重跑已接纳执行 | 重复调用幂等；只有所有 stage 为 completed/skipped 时 `ready` 才为 true |
| `run({ sessionId?, trigger, focus?, signals?, signal? })` | 有活动 Session 或显式 sessionId；Run 输入合法；Session 非 suspended/closed | 返回 AgentRunResult + `turnId`；`status`/`endReason` 分别表达终态；用户输入由 Runtime 写入 Turn，调用方不得重复 append | 同一 Session 一次只允许一个 Run；预算/取消/失败都有结构化结果 |
| `publishEvent({ event } \| { signal })` | 恰好一个事件或信号；Session 已组合 | 返回 `EventProcessResult`；接收、交付、唤醒、任务完成是不同事实 | 重复事件由 EventManager 去重；不创建第二个决策循环 |
| `deliverPendingNotices(sessionId)` | Session 已组合；无活动 Run；生命周期锁空闲 | 返回 observed 数量；observed 不代表 Agent 已完成后续目标；唤醒仍由 P5 决定，不创建第二个决策循环 | 可重复调用；已交付 Notice 不重复生成 Run |
| `getSessionStatus(sessionId)` | Session 存在 | 区分 `not_loaded`、持久化状态、活动 Run、open execution ids；shutdown 后仍可只读检查 | 只读，无副作用 |
| `suspendSession(sessionId)` | Session 已组合、非终态；无活动 Run | 已非 active 时为 no-op；停止事件 ingress，保留 Transcript/工作区；不等于业务目标完成 | 不取消外部执行，不删除数据；lease 由 Runtime 持有到 close/shutdown，事件需 restore 后重连 |
| `closeSession(sessionId)` | Session 已组合或已 closed；无活动 Run；Close Guard 通过；无 open execution refs | 未解决的执行状态 → `session_busy`；关闭后释放组合与 lease | 已 closed 时清理残留状态；不静默取消外部执行，不删除 Transcript |
| `shutdown(options?)` | 任意时刻；`deadlineAt` 或 `timeoutMs` 可选；`runPolicy` 默认 `abort`，可设 `wait` | 停止接纳、按 `runPolicy` 等待或取消本地 Run、返回结构化 `CleanupReport`；`status` 区分 `completed` / `completed_with_errors` / `timed_out`；超时不是清理失败终态 | 未完成步骤在下次调用复用；完全完成后再调用幂等；不关闭 caller-owned 存储/连接，不擅自标外部执行为 cancelled |

### 25.3 配置组合标签（文档/测试标签，不是新 Runtime 选项）

| 标签 | 组合 | 必须验证 | 现有证据 |
|---|---|---|---|
| A0 最小默认 | `model`、`storage`、`prompts`、`profiles`；无 adapter；工具模式默认 `all`；F5 关闭 | 普通会话可运行；没有自动资源查询/Reader/工作区/研究 | `run.test.ts` a direct Run；`context-state.test.ts` F5 disabled；`tool-disclosure.test.ts` all mode |
| A1 渐进资源 | `toolPackages.mode: "progressive"` + reference packages + P7 Provider | discover/load/query/read；下一次 Model Call 生效；无 Provider 时明确 unavailable | `tool-disclosure.test.ts` progressive disclosure；progressive without a resource provider；`cognitive-orchestration.test.ts` |
| A2 信息生命周期 | A1 + `contextState`（workspace/projection）+ 显式授权 | 原始结果、工作区、提炼、投影、重读；预算覆盖组合 | `context-projection.test.ts`、`context-workspace.test.ts`、`context-state.test.ts` |
| A3 外部执行 | A2 + `execution.journal/port/tools` | 外部交接、Notice、后续 Run、同一工作区、权限拒绝 | `execution.test.ts`、`cognitive-orchestration.test.ts` |
| A4 可恢复组合 | A3 + 选定文件 Session/Journal/Wakeup/Workspace 后端 | 顺序重启与异常恢复声明真实；不承诺 Mode C | FINAL.4 S4 补齐 |
| P8 条件配置 | `subagents` 显式提供 runner/work/budget | 显式委派、隔离、恢复边界；无隐式子任务 | `subagents/*`、`execution.test.ts` 研究用例 |

### 25.4 实际默认值（从运行代码读取）

| 区域 | 默认值 | 来源 |
|---|---|---|
| P3 fast | `maxInputTokens: 16_000`、`maxOutputTokens: 2_000`、`maxHistoryMessages: 20`、`maxDynamicEntries: 8` | `context/types.ts` `DEFAULT_FAST_CONTEXT_PROFILE` |
| P3 deliberate | `maxInputTokens: 64_000`、`maxOutputTokens: 8_000`、`maxHistoryMessages: 80`、`maxDynamicEntries: 24` | `context/types.ts` `DEFAULT_DELIBERATE_CONTEXT_PROFILE` |
| P4 fast Run | `maxModelCalls: 2`、`maxToolCalls: 8`、`maxDurationMs: 30_000`、`maxOutputTokens: 2_000` | `reasoning/profiles.ts` `DEFAULT_FAST_REASONING_TEMPLATE` |
| P4 deliberate Run | `maxModelCalls: 6`、`maxToolCalls: 24`、`maxDurationMs: 120_000`、`maxOutputTokens: 8_000` | `reasoning/profiles.ts` `DEFAULT_DELIBERATE_REASONING_TEMPLATE` |
| F4 披露 | `maxVisibleTools: 32`、`maxActivePackages: 8`、`maxSchemaTokens: 8_000`、`maxGuidanceTokens: 1_200`、`maxQuickGuideChars: 4_000`；load 按当前 Run Profile 的最终固定工具内容准入 | `tool-packages/exposure.ts`、`tool-packages/controller.ts` |
| F4 目录 | `maxDiscoveryResponseChars: 8_000` | `tool-packages/catalog.ts` |
| P7 查询 | `maxProviders: 4`、`maxConcurrent: 2`、`maxItems: 12`、`maxContentChars: 8_000`、`maxResponseBytes: 32_000`、`maxReadChars: 4_000`、`timeoutMs: 10_000` | `extensions/types.ts` `DEFAULT_RESOURCE_QUERY_LIMITS` |
| F5 Reader | `minArtifactChars: 1_024`、`maxPageChars: 8_000`、`maxResponseChars: 12_000`、`maxResponseTokens: 4_000`、`maxArtifacts: 512`、`maxRefChars: 512` | `context-state/types.ts` `DEFAULT_CONTEXT_ARTIFACT_LIMITS` |
| F5 投影 | `minProjectedChars: 1_024`、`maxEntries: 64`；`maxEntries` 的校验上限为 `MAX_PROJECTION_ENTRIES = 128` | `context/projection.ts`、`runtime/runtime.ts` `resolveContextState` |
| F5 工作区条目 | 每 Session 32 个工作区、64 findings、32 constraints、32 uncertainties、16 conflicts、16 pending queries、32 decision refs、128 evidence refs、64 artifact refs | `context-state/workspace-types.ts` `DEFAULT_WORKING_CONTEXT_LIMITS` |
| F5 工作区文本 | summary 2_000 字符、statement 1_000、constraint 500、overview 4_000、总序列化大小 32_000 | 同上 |
| F5 工作区生命周期 | 128 operations、32 list items、8 candidates | 同上 |
| P8 | 单次输入/输出 Token 上限与 Run 输出上限由 profile 与 `ResearchBudget` 的 per-call 值取较小者；`maxTotalInputTokens`/`maxTotalOutputTokens` 仅来自 `ResearchBudget`；主模型预算与子研究预算分别计算，不共享配额。研究结果工具（`subagent__result`）的响应体上限由 `ResearchToolOptions.maxResultBytes` / `subagents.maxResultBytes` 控制，未配置时使用 `DEFAULT_MAX_RESULT_BYTES = 12_000`，显式配置时以配置为准 | `subagents/types.ts`、`subagents/runner.ts`、`subagents/tools.ts`、`runtime/types.ts` |
| 参考示例 | `maxSchemaTokens: 24_000` | 仅为 `examples/mind-runtime/cognition.ts` 的参考组合选择，不是全局默认 |

上表在 2026-11-16、代码 SHA `f33a7d1` 下由 `packages/core` 的运行代码/导出常量读取，命令与 exit 状态：

```bash
grep -n "DEFAULT_" src/reasoning/profiles.ts src/extensions/types.ts src/context/types.ts \
  src/context-state/types.ts src/context-state/workspace-types.ts \
  src/tool-packages/exposure.ts src/tool-packages/catalog.ts
grep -n "MAX_PROJECTION_ENTRIES" src/context/projection.ts
sed -n '800,840p' src/runtime/runtime.ts
grep -n "maxResultBytes\\|maxInputTokensPerCall\\|maxOutputTokensPerCall\\|DEFAULT_MAX_RESULT_BYTES" \
  src/subagents/types.ts src/subagents/runner.ts src/subagents/tools.ts src/runtime/types.ts
grep -n "maxSchemaTokens" ../../examples/mind-runtime/cognition.ts
# all exit 0
```

FINAL.2 修正：`MindRuntimeContextStateProjectionOptions.maxEntries` 注释原写“defaults to 8”，实际为 64；已改为 64（FIN-B01 关闭）。没有改动任何运行时默认值。

### 25.5 授权与可信身份矩阵

| 操作 | 授权边界 | 证据 |
|---|---|---|
| `system_tools__discover/read/load/unload` | 仅内置身份与当前绑定 Session；调用方策略存在时由其决定 | `tool-disclosure.test.ts` caller access policy overrides built-in management authorization |
| `resource__query/read`、`capability__list` | 绑定的 Provider/Session/principal/world；只读不等于免费 | `resource-tools.test.ts` anchored reads default to exact and foreign sessions are denied；`tool-disclosure.test.ts` loading a package does not grant execution permission |
| `context__workspace/commit` | 真实 `sideEffect: "session"`；必须显式授权；不能为省配置标为 `none` | `workspace-tools.test.ts` workspace tools declare session side effects；`context-workspace.test.ts` fails closed without caller authorization |
| 行为工具 / P6 start | 必须真实注册、已披露、获授权；名称/描述不授予执行权 | `cognitive-orchestration.test.ts` only an explicit authorized call starts bounded behavior |
| P8 research/cancel | 既有委派授权、预算与固定 compute binding | `subagents/delegation.test.ts`、`subagents/admission.test.ts` |

会话 ID、principal、world 绑定和授权范围来自可信组合与 `ToolCallContext`，不从模型参数恢复。示例与测试中的 allow-all 仅用于隔离机制测试，不作为推荐默认。

### 25.6 owned / borrowed 资源台账

| 资源 | 所有权 | 初始化/关闭责任 | 失败处理 | 失败后谁重试 |
|---|---|---|---|---|
| `SessionStorage` | caller-owned | 调用方 init/close；Runtime 不关闭 | 存储失败按 Session 错误上抛，不伪装成功 | 调用方；Runtime 不自动重试写入 |
| `ExecutionJournal`、`execution.port` | caller-owned | 调用方创建/对账；Runtime 只读写 | Journal 写入不确定保留 unknown；不重复 start | Runtime 对已知可重试的 Notice/Journal 更新按既有边界重试；未知执行由调用方对账 |
| `WakeupDeliveryStore` | 可 caller-owned；缺省为 Runtime-owned 内存 | 调用方持久化/关闭；Runtime 使用 | 无持久化时只支持同进程重建 | Runtime 按 delivery 阶段重试；持久化失败由调用方修复后端 |
| `WorkingContextStore` / persistence | caller-owned（通过 store）或 Runtime-owned 内存 | 调用方创建持久化后端并关闭 | 不自动删除候选/日志；损坏明确失败 | 临时存储失败可由后续显式操作重试；确定性失败不占容量 |
| `ModelProvider`、资源 Provider、Adapter 对象 | caller-owned | Runtime 调用 Adapter 生命周期 hook，但不拥有其底层连接 | Adapter 清理失败进入 cleanup report | 调用方；`shutdown()` 再次调用会复用在途清理 |
| 事件 source/subscription | caller-owned source | Runtime 订阅并停止订阅 | ingress 失败阻止 ready，可重试 | 调用方重新 `restoreSession()`；Runtime 不重建未连接的源 |
| Hooks / Metrics | caller-owned；或由 `hookOptions`/`metricsOptions` 创建 owned 后端 | 调用方拥有传入实例；Runtime 拥有自建实例 | 观测失败不影响业务终态 | 调用方；观测不进入业务重试 |
| Registry / Dispatcher / ContextEngine / ReasoningModeManager / ingress / AgentLoop | Runtime-owned | 组合时创建，shutdown 释放 | 组合失败释放已创建资源 | Runtime 在构造/恢复路径重试显式步骤；不重跑已完成工作 |
| Subagent runner | caller-owned | 调用方提供 | 研究失败进入 execution/notice，不自动重跑 | 调用方显式新建授权/预算；Runtime 不自动重试 |
| Subagent artifact/journal | 缺省 Runtime-owned 内存；可注入持久化 | 缺省仅同进程恢复 | unknown 保持 unknown，不扩大授权 | 调用方显式恢复；Runtime 不重复启动未知 worker |

Shutdown 报告 `status: "timed_out"` 或 `pending` 非空时，调用方不得立刻关闭仍有在途写入的存储。合法操作是等待、再次调用 `shutdown()` 复用在途步骤，并根据报告决定退出；不存在删除日志或清空 Journal 的“恢复”捷径。

### 25.7 FINAL.2 验收检查

- [x] 真实公共方法、导出、默认值和 A0–A4 组合形成当前版本表（本节）。
- [x] 既有测试证据均引用具体文件与 test 名称，不重复造测试。
- [x] 缺省配置与功能关闭路径保持兼容；未改默认值。
- [x] 配置无效/权限不足时明确拒绝（见现有 validation 测试与授权矩阵）。
- [x] 所有权与清理关系可由调用方理解（§25.6）。
- [x] 未新增公共 API；仅修正 `maxEntries` 默认值注释（FIN-B01）。

### 25.8 FINAL.2 实施记录

- 状态：Complete
- 起始 SHA：`f33a7d1`
- 范围与根因/缺口：公共契约、配置组合、默认值、授权矩阵、所有权台账未形成单一当前版本表；`maxEntries` 注释默认值（8）与实现（64）不一致。
- 实际修改文件：`packages/core/src/runtime/types.ts`（注释）；`docs/tasks/mind-runtime-final.md`（§24–§25）；本批未修改生产行为或默认值。
- 公共契约变化：无。
- 复用的测试接缝与证据：现有 runtime/tool-packages/context-state/subagents 测试；包自引用动态 import。
- 新增/加强的外部行为断言：无（本批为契约与文档收束）。
- 实际执行命令与结果：`npm run typecheck` exit 0；包自引用 import exit 0；§25.4 证据命令全部 exit 0。
- 覆盖率与合理例外：无生产逻辑变更，不适用。
- 使用的 Review skill、轮次与最终结论：`code-review`（Standards + Spec 双轴），6 轮；第 1 轮发现 4 项文档/证据问题，第 2–5 轮继续发现并修复默认值、预算边界、重试归属、P8 预算分离等问题；第 6 轮双轴 PASS，无剩余有效发现。
- 仍存在的限制与归属：无新增；现有 LIM 条目在 FINAL.4/FINAL.5 继续记录。
- 代码提交：见 §20.1 / 本批 commit。
- 文档提交：按用户要求汇入最终批。
- 是否 push / 远端 SHA：本批未 push；最终批统一核验。
- 下一批允许处理的事项：FINAL.3 跨阶段组合测试；不得借机新增公共接口。

---

## 26. FINAL.3 — 跨阶段完整任务验收

### 26.1 本批范围

- 新增 S2 组合场景：多来源、多页、冲突、提炼、投影、重读。
- 加强 S3 现有 `runNoticeScenario()`：外部交接终态、重复终态后的 Run/请求/revision 不变、新 Run 的工具披露边界。
- 加强 F6 资源最终响应预算边界：恰好等于上限成功、多 1 字节失败、`actualBytes` 与实际序列化正文一致。
- 不修改生产模块；复用 `createMindRuntimeInst`、真实 Dispatcher、Fake ModelProvider、受控 Provider/Port 和既有 Store 接缝。

### 26.2 修改文件

| 文件 | 修改 | 目的 |
|---|---|---|
| `packages/core/test/runtime/final-acceptance.test.ts` | 新增 S2 场景 | 多来源/多页/冲突/重读的完整信息生命周期 |
| `packages/core/test/runtime/cognitive-orchestration.test.ts` | 加强 `runNoticeScenario()` | S3 终态、去重与披露断言 |
| `packages/core/test/extensions/resource-tools.test.ts` | 加强预算边界 | F6 最终 UTF-8 响应上限的等值/超限断言 |

### 26.3 S2 场景与断言

| 对象 | 断言 |
|---|---|
| 实际 ModelRequest | A/B 查询结果先投影为 reference；commit 后 A/B 变为 distilled，正文不出现；C 为 partial，保持 reference 且 finding 保留 assumptions |
| Transcript | A/B/C 原始 Tool Result 精确保留（A 长度 2825、两页拼接等于原文；B/C 等于各自读取页）；A/B provider identity/version/expiresAt、C 的 type/source/provider/expiresAt/assumptions 未丢失；top-level references 版本保留 |
| 来源隔离 | A/B 使用相同本地 `documentId`/`sourceId` 但 provider 不同，entry id/sourceId 不混用；top-level references 的 version 保留 |
| F4 披露 | request 1 不含 `resource__query`；request 2（load 之后的下一次调用）包含 `resource__query`/`resource__read` |
| 失败回执 | stale revision 的 commit 被拒绝；该拒绝不发布、不消费页面，A/B/C 仍为 reference，每个读页正文与失败前逐字相等 |
| 工作区 | revision 1→2→3→4；findings `f_a/f_b/f_c/f_re` 各自保留 evidence ranges、contentHash、freshness、assumptions、conflict |
| 发布/消费 | 接受候选后发布；重读页在 commit 前完整出现，在后续 commit 后 consumed |
| 成本证据 | `A_RULE_END`/`B_RULE_END`/`C_ESTIMATE_END` 在消费后不再出现在后续 ModelRequest；重读请求中 A/B 旧投影仍为 distilled、B/C 不重新泄漏；重读 A 的读取结果在 commit 2 前完整出现，commit 2 后变为 consumed |

### 26.4 S3 加强断言

- 第一 Run 的 `endReason` 为 `external_handoff`。
- 后续 Run 不继承已加载的 `fixture__perform_work`，但 preload 的 `context__workspace` 与 `capability__list` 仍可见。
- 重复终态事件前等待 `getSessionStatus(sessionId).activeRun === undefined`，在明确的 Run 完成边界后执行 drain。
- 重复终态事件 + 显式 drain 后：Run 数仍为 2，ModelRequest 数不变，workspace revision 仍为 2，execution start 仍为 1。

### 26.5 F6 预算边界加强

- 最终序列化响应恰好等于 `maxResponseBytes` 时成功，实际 UTF-8 字节数等于该上限。
- 上限少 1 字节时返回 `response_budget_exceeded`，`actualBytes` 等于实际正文，`maxBytes` 等于上限。
- 错误正文不包含原始 `Rule text`；保留中文/转义字段，按 UTF-8 字节而非 `.length` 计算。
- 期望字节数使用固定 fixture 的 pinned literal（query 764、read 578），并在宽预算路径核对实际序列化字节等于该字面量，避免用被测实现反推期望。

### 26.5a 全链路正向组合

`resource evidence feeds an authorized behavior and its terminal feedback` 覆盖：

```text
discover/load resource-access
→ resource__query A → context__read → context__commit（revision 2）
→ discover/load work-access → 下一次 Model Call 授权调用 fixture__perform_work
→ P6 running / Run external_handoff
→ 终态事件 → P5 唤醒新 Run
→ 新 Run 不继承已加载的 work/resource 工具，但保留 preload 的 context 工具
→ 显式 context__workspace 更新（revision 3）
→ 重复终态事件不新增 start / Run / request / revision
→ 新 Run 仍可见 preload 的 context__workspace/read/commit，但不可见 Run 1 加载的 work/resource 工具
```

### 26.6 执行证据

```text
2026-11-16，起始 SHA 4481a56，packages/core，Node v24.14.1
node --test test/runtime/final-acceptance.test.ts
  -> 2 pass, 0 fail（S2 + 全链路）
node --test test/runtime/cognitive-orchestration.test.ts test/extensions/resource-tools.test.ts
  -> 25 pass, 0 fail
npm run typecheck
  -> exit 0
npm test
  -> 1701 tests at c3e4873（基线 1699 + S2 + 全链路）
     FINAL.4 加入 S4 后为 1702
```

### 26.7 本批状态

- 状态：Complete
- 公共契约变化：无
- 覆盖率：本批只改测试，未修改生产模块；S2/S3/F6 断言覆盖既有 runtime/context-state/extensions 路径。现有测试子集覆盖率报告不作为生产模块验收；FINAL.6 记录“仅测试变更，不设覆盖率门槛”。
- Review：`code-review`（Standards + Spec 双轴）5 轮。第 1 轮发现期望值独立性、F4 披露、失败回执、全链路、S3 drain、空泛断言等问题；第 2–4 轮逐步修复并加固（pinned bytes、stale commit、全链路、freshness/assumptions/contentHash、cost 边界、精确页面）；第 5 轮双轴 PASS，无剩余实质发现。
- Commit：`c3e4873`

### 26.8 FINAL.3 实施记录

- 起始 SHA：`4481a56`
- 实际修改文件：`test/runtime/final-acceptance.test.ts`（新增）、`test/runtime/cognitive-orchestration.test.ts`、`test/extensions/resource-tools.test.ts`
- 公共契约变化：无
- 复用的测试接缝与证据：`createMindRuntimeInst`、真实 Dispatcher、Fake ModelProvider、受控 Knowledge/Cognitive Provider、F5 workspace/projection、P6 port、既有 Store 接口
- 新增/加强的外部行为断言：见 §26.3–§26.5a
- 实际执行命令与结果：见 §26.6；c3e4873 提交内全量 1701 pass
- 覆盖率与合理例外：仅测试变更；生产模块未修改
- 仍存在的限制与归属：真实模型选择质量、真实游戏表现、真实费用仍未验证，归后续评估
- 下一批允许处理的事项：FINAL.4 文件后端顺序重启；不得新增 Mode C 或生产模块

---

## 27. FINAL.4 — 恢复、退出、容量与故障语义

### 27.1 本批范围

- 复用既有文件后端，新增一个真正的顺序进程重启验收：写进程关闭 Runtime 和 caller-owned 存储；读进程使用新的 Store 对象恢复 Session。
- 复用 F3 的 Shutdown/Lease 测试；不新增生产模块、不改变公共契约、不增加 Mode C。
- 将限制、容量和故障处理写入任务记录与 FINAL.5 运行指南。

### 27.2 修改文件

| 文件 | 修改 | 目的 |
|---|---|---|
| `packages/core/test/fixtures/final-restart.ts` | 新增 | 文件 Session/Journal/Wakeup/Workspace 的写/读两阶段 fixture |
| `packages/core/test/fixtures/final-restart-worker.ts` | 新增 | 以独立 Node 进程运行写或读阶段，stdout 输出 JSON 事实 |
| `packages/core/test/runtime/final-restart.test.ts` | 新增 | 顺序进程重启验收 |

### 27.3 S4 场景

写阶段（进程 1）：

```text
createFileSessionStorage + createFileExecutionJournal
+ createFileWakeupDeliveryStore + createFileWorkingContextPersistence
→ createSession → 授权行为 start（P6 running，Run external_handoff）
→ 大结果 → context__read → context__commit（workspace revision 2）
→ shutdown() 报告 activeExecutions，不取消外部执行
→ 关闭 caller-owned SessionStorage
```

读阶段（进程 2）：

```text
新的文件 Store 对象 + 同一 adapter/binding/journal
→ restoreSession
→ 检查 ready、recovery.stages、issues、openExternalExecutionIds
→ 读取 workspace revision/findings
→ 新 Run 显式 context__read 原 Artifact
→ 不重复 start 旧执行
```

### 27.4 验收断言

| 对象 | 断言 |
|---|---|
| 重启方式 | 两个独立 Node 进程，非同一进程内重建 |
| 恢复报告 | `ready: true`；stages 顺序 lease/session/adapter/execution/subagent/wakeup/notice/reasoning；execution 为 completed，subagent 为 skipped；issues/repairs/interruptedRunIds/interruptedTurnIds 为空；`usedCheckpointId` 为 null；`sessionId` 与写阶段相同 |
| 外部执行 | `openExecutionIds` 保留 executionId；`executionUnknown: 0`（报告存在时）；starts 仍为 1；读阶段 `getStatus` 被调用一次且未 start；`cancels` 为空 |
| Session/Transcript | 原始 Tool Result 可通过新 `context__read` 精确读回；`readContent` 与写阶段原文逐字相等 |
| 工作区 | revision 2、finding `f_restart`、finding evidenceRefs、uncertainties、coverage reviewedRefs 保留 |
| Shutdown | `status: "completed"`；`activeExecutions: [executionId]` |
| 所有权 | 写阶段显式关闭 caller-owned SessionStorage；读阶段同样关闭 |

### 27.5 S5 与限制复核

- S5 直接复用 `test/runtime/shutdown.test.ts` 与 `test/runtime/lease.test.ts`：deadline pending、失败步骤重试、在途 cleanup 复用、caller-owned 不关闭、lease renewal 停止。
- S4 的 fixture 没有 pending wakeup 记录；文件 `WakeupDeliveryStore` 的交付阶段恢复由 `test/runtime/delivery-recovery.test.ts` 的 “a restart reconciles delivered wakeups without a duplicate Run”、“an observation_persisted record is resumed by a re-delivered event”、“unresolved and failed delivery stages are reported as partial” 覆盖；S4 只验证同一 Runtime 组合中该后端可注入且不阻止 ready。
- Checkpoint 由文件 `SessionStorage` 支持；S4 验证 identity/顺序/工具配对/原始正文，checkpoint 分支由 `test/session/restore.test.ts` 的 restore-from-checkpoint 用例覆盖。
- unknown execution / corrupt workspace / unavailable Port 的恢复语义复用：`test/runtime/execution.test.ts` 的 “restore without a P6 runtime reports unreconciled open external executions”、“restore reports recovery and delivery failures without claiming readiness”；`test/runtime/recovery.test.ts`；不重复新增故障 fixture。
- LIM-01 Mode C 仍不支持：本批没有新增多进程共享存储或 fencing。
- LIM-02 文件 WakeupDeliveryStore 只覆盖 delivery 阶段，不覆盖 Observation 前的全量 Event Queue；事件源需重投。
- LIM-03 默认内存 Store 不跨进程；S4 明确注入文件后端。
- LIM-04 挂起写入持有 fence；不引入强制回滚。
- LIM-05 Shutdown 超时报告 pending；不假设硬杀。
- LIM-06 投影上限明确失败；不自动 compact。
- LIM-07 至 LIM-12 维持既有归属，运行指南在 FINAL.5 给出可观察行为和处理办法。

### 27.6 执行证据

```text
2026-11-16，packages/core，Node v24.14.1
node --test test/runtime/final-restart.test.ts
  -> 1 pass, 0 fail
写进程 -> 读进程 JSON 事实：
  ready true; execution completed; openExecutionIds [executionId]
  workspaceRevision 2; findingIds [f_restart]
  readContent === originalContent; starts 0; statusCalls [executionId]
```

### 27.7 本批状态

- 状态：Complete
- 公共契约变化：无（仅测试/fixture）
- Review：`code-review`（Standards + Spec 双轴）2 轮。第 1 轮发现恢复报告身份/checkpoint/repair 未断言、workspace evidence/coverage 未断言、subagent stage 过宽、cancel 未记录、`executionUnknown` 将 null 折叠为 0 等问题；修复后第 2 轮双轴 PASS，无剩余实质发现。
- Commit：`06c7a52`

### 27.8 FINAL.4 实施记录

- 起始 SHA：`c3e4873`
- 实际修改文件：`test/fixtures/final-restart.ts`（新增）、`test/fixtures/final-restart-worker.ts`（新增）、`test/runtime/final-restart.test.ts`（新增）
- 公共契约变化：无
- 复用的测试接缝与证据：文件 SessionStorage/ExecutionJournal/WakeupDeliveryStore/WorkingContextPersistence；`restoreSession` 公开返回；Fake ExecutionPort；真实子进程
- 新增/加强的外部行为断言：见 §27.4
- 实际执行命令与结果：见 §27.6；全量 1702 pass
- 覆盖率与合理例外：仅测试/fixture 变更；生产模块未修改
- 仍存在的限制与归属：Mode C、跨进程原子存储与 fencing 仍不在当前交付；wakeup/checkpoint/故障窗口由既有测试覆盖
- 下一批允许处理的事项：FINAL.5 运行指南、公共导出消费验证与示例说明；不得新增生产入口

---

## 28. FINAL.5 — 公共交付、最小示例与 L5/L6 接入指南

### 28.1 本批范围

- 新增 `docs/runtime/mind-runtime.md`：当前版本的运行/配置/API/权限/所有权/
  事件执行/披露/F5/恢复/故障/接入/限制/证据。
- 更新 `examples/mind-runtime/README.md`：指引当前运行指南，列出 Final
  acceptance 命令与结构化证据，不夸大脚本结果。
- 临时消费者目录验证公共导出可被独立消费；不提交消费目录、不 npm 发布。

### 28.2 修改文件

| 文件 | 修改 |
|---|---|
| `docs/runtime/mind-runtime.md` | 新增运行与接入指南 |
| `examples/mind-runtime/README.md` | 增加指南引用与 Final acceptance 命令/状态 |
| `examples/mind-runtime/run.ts`、`tool-disclosure.ts`、`cognition.ts` | 清理时检查 CleanupReport；输出增加 `endReason` |
| `docs/tasks/mind-runtime-final.md` | 本批记录 |

没有修改生产代码、许可证或版本；示例只改清理与结构化输出。

### 28.3 公共导出消费验证（临时目录，不提交）

```text
时间：2026-11-16，Asia/Shanghai
环境：Windows 11 Pro 10.0.22631；Node v24.14.1；TypeScript 5.9.3
临时目录：E:/tmp/ludens-consumer
方式：node_modules/@ludens/core -> packages/core（本地 junction）
入口：@ludens/core/runtime、session、reasoning、context、providers、
      context-state、tool-packages、tools、protocol
命令：cd E:/tmp/ludens-consumer && node consumer.ts
实际运行：createInMemorySessionStorage + createMindRuntimeInst
      + createSession + run（resident tool）+ shutdown + storage.close
输出：{"runtime":"consumed","status":"completed","endReason":"final_response",
      "modelCalls":2,"toolCalls":1,"transcriptEntries":4,"shutdown":"completed"}
退出码：0
```

该验证证明公开子路径和最小组合在仓库外可消费；不声称 npm 发布、任意 Node
版本或 dist 产物可用。

### 28.4 参考示例验证

```text
2026-11-16，Asia/Shanghai；Windows 11 Pro 10.0.22631；
Node v24.14.1；TypeScript 5.9.3；仓库根目录
node examples/mind-runtime/run.ts              -> exit 0
node examples/mind-runtime/tool-disclosure.ts  -> exit 0
node examples/mind-runtime/cognition.ts        -> exit 0
node examples/mind-runtime/cognition.ts --event    -> exit 0
node examples/mind-runtime/cognition.ts --deny-work -> exit 0
--deny-work 输出：permissionDenials 含 fixture__perform_work，executions 0，
needsHuman true
--event 输出：trigger game_event，executions 1
清理：三条示例均检查 CleanupReport；非 completed 或 pending 非空时保留
caller-owned storage、报告 stderr 并设置非零退出码
独立类型检查（examples 不在 Core tsconfig 内）：
./packages/core/node_modules/.bin/tsc --noEmit --allowImportingTsExtensions \
  --module NodeNext --moduleResolution NodeNext --target ES2022 --lib ES2022 \
  --strict --skipLibCheck --types node \
  --typeRoots packages/core/node_modules/@types \
  examples/mind-runtime/run.ts examples/mind-runtime/tool-disclosure.ts \
  examples/mind-runtime/cognition.ts
-> exit 0
```

这些是脚本机制验证；不证明真实模型会自主选择认知/行为，不证明真实游戏成果
或费用收益。

### 28.5 L5/L6/Adapter 接入说明

运行指南 §10 给出：

- L5：Provider 授权/时效/版本/不完整性、P7 按需查询、大结果进入 F5、
  短认知与长研究的边界。
- L6：guide/tool 区别、executionToolName 到包发现、真实 Handler 注册、
  P6 接纳/反馈、目标完成与执行完成的区别。
- Adapter：绑定、事件正规化、生命周期 hook 与连接所有权、unknown 表达。

所有说明基于当前公共接口；没有新增 `MindRuntimeHost`、第二个 AgentLoop、
游戏策略或 Skill 生命周期实现。

### 28.6 本批状态

- 状态：Complete
- 公共契约变化：无
- Review：`code-review`（Standards + Spec 双轴）3 轮。第 1 轮发现指南默认值/返回值/证据元数据、示例清理与 `endReason`、L5 世界状态/L6 发现路径等问题；第 2–3 轮修复并复审；第 3 轮双轴 PASS，无剩余实质发现。
- Commit：示例代码单独提交；文档汇入最终批

### 28.7 FINAL.5 实施记录

- 起始 SHA：`06c7a52`
- 实际修改文件：`docs/runtime/mind-runtime.md`（新增）、`examples/mind-runtime/README.md`、`examples/mind-runtime/run.ts`、`tool-disclosure.ts`、`cognition.ts`
- 公共契约变化：无
- 复用的测试接缝与证据：临时消费者目录、五条示例命令、示例独立 typecheck、既有 Core 测试
- 新增/加强的外部行为断言：示例清理检查 CleanupReport；输出增加 `endReason`
- 实际执行命令与结果：见 §28.3–§28.4
- 覆盖率与合理例外：仅文档/示例变更；生产模块未修改
- 仍存在的限制与归属：真实模型/游戏/费用未验证；示例使用相对源码导入
- 下一批允许处理的事项：FINAL.6 聚合验证、冻结记录与最终文档提交

---

## 29. FINAL.6 — 聚合验证、冻结与移交

### 29.1 固定验收候选

```text
分支：dev/mind-runtime
代码验收 SHA：121b24c
  （4481a56 docs(runtime) 注释；c3e4873 跨阶段测试；
    06c7a52 顺序重启测试；121b24c 示例清理/endReason）
基线 SHA：f33a7d11f113b386dfda28c2a58c7dccbbda0b01
远端 dev/mind-runtime：f33a7d1（本阶段未 push；不得声称远端已交付）
冻结记录 SHA：最终文档提交（本次文档提交；提交前状态为 Ready for Freeze，
提交后由 git log 固定并写入最终报告）
```

区分代码验收 SHA 与冻结记录 SHA：最终文档提交只包含任务记录、运行指南和
示例 README，不包含生产代码或测试变更；若后续再改代码/测试，必须重新执行
受影响验证并更新代码验收 SHA。

冻结候选工作树检查（2026-11-16）：

```text
HEAD：121b24c
git diff f33a7d1..121b24c --stat：10 files, +1998/-13
生产 src 变更：仅 packages/core/src/runtime/types.ts 注释（maxEntries 8→64）
未提交内容：examples/mind-runtime/README.md（已改）、
  docs/runtime/mind-runtime.md（新增）、docs/tasks/mind-runtime-final.md（新增）
排除：skills-lock.json（未跟踪工具文件，不纳入本任务，不暂存）
暂存区：空
远端 dev/mind-runtime：f33a7d1（未 push）
```

### 29.2 最终检查结果

```text
时间：2026-11-16，Asia/Shanghai
环境：Windows 11 Pro 10.0.22631；Node v24.14.1；TypeScript 5.9.3
工作目录：packages/core / 仓库根目录

npm run typecheck                         -> exit 0
npm test                                  -> 1702 tests, 1702 pass, 0 fail
node --test test/runtime/final-restart.test.ts -> 1 pass, 0 fail
examples/mind-runtime/run.ts              -> exit 0
examples/mind-runtime/tool-disclosure.ts  -> exit 0
examples/mind-runtime/cognition.ts        -> exit 0
examples/mind-runtime/cognition.ts --event -> exit 0
examples/mind-runtime/cognition.ts --deny-work -> exit 0
examples 独立 tsc（§28.4 命令）           -> exit 0
临时消费者 consumer.ts                    -> exit 0；status completed, endReason final_response
```

没有生产模块行为变更，因此不设变更模块覆盖率门槛；全量测试作为回归证据。
原始日志保存在本地审计输出，仓库保留命令、环境、退出码和结构化摘要。

最终聚合 Review：`code-review` Standards + Spec 双轴。第 1 轮发现 c3e4873
测试计数记录错误（应为 1701）、运行指南绑定旧 SHA、状态矛盾和缺少工作树
检查；修复后第 2 轮双轴 PASS，无剩余阻塞项。

### 29.3 验收台账结果

- FIN-C01–FIN-C26：全部 Passed（§24.2）。
- S1–S6：全部 Passed（§24.3/S2–S6 记录）。
- FIN-B01：Closed（§20.3）。
- 阻塞性正确性问题：无未关闭项。
- 公共契约变化：本阶段无新增公共 API；仅修正 `maxEntries` 注释默认值和
  示例清理/输出，不改变 Runtime 行为。

### 29.4 冻结声明

> 在记录的运行环境、Mode A/B 与 A0–A4 配置组合内，MindRuntime 的机制、
> 公共契约和关键集成路径已通过指定验收；阻塞性缺陷已关闭；限制和未验证
> 事项已归档，可供后续 L5/L6/Adapter 接入。

本记录已通过 FINAL.6 聚合 Review（Standards + Spec 双轴）。在最终文档提交后，
本声明构成本地候选冻结；远端分支尚未接收本阶段提交。

### 29.5 未完成但不阻塞

| 限制 | 可观察行为 | 处理 | 归属 |
|---|---|---|---|
| Mode C / 多主机并发 | 无内置原子共享存储与 fencing | 使用 Mode A/B；另行设计 | 后续基础设施 |
| Event Queue 未全量持久化 | Observation 前丢失依赖 Source 重投 | 重连后重投/重新观察 | Adapter/运维 |
| 默认内存后端 | 不跨进程恢复 | 注入文件后端 | 调用方 |
| 挂起写入持有 fence | TTL 不强制回滚 | 停止新工作、诊断、不强杀 | 运维 |
| Shutdown 超时 | 报告 pending，清理可能继续 | 再次 shutdown；不提前关闭存储 | 调用方 |
| 投影上限 | 明确失败，不自动 compact | Agent/操作方显式处理 | 调用方/Agent |
| P8 unknown worker | 不自动重跑 | 新授权/预算 | 调用方 |
| 真实模型/游戏/费用 | Not Run / Not Measured | 独立评估 | 后续评估 |

### 29.6 明确不声称

- 真实模型自主选择质量：Not Run。
- 真实游戏建房/种田/牧场/战斗等成果：Domain Integration Pending。
- 实际费用或缓存收益：Not Measured。
- Mode C 分布式保证：Not Supported by Built-in Configuration。
- 任意 Node 版本或 npm dist/发布包可用：未验证。

### 29.7 移交

| 方向 | 接收内容 | 不应改动 |
|---|---|---|
| L5 认知/知识/记忆 | Provider 合同、访问域、引用/版本/时效、F5 大结果路径 | Session/Run 所有权 |
| L6 行为 | 能力目录、包发现、显式授权、P6 反馈、执行/目标完成区分 | 第二个 AgentLoop/管理器 |
| Adapter | 世界绑定、事件正规化、Port、生命周期与连接所有权 | Core 中的游戏规则/物品名 |
| 模型/费用评估 | 可运行组合、脚本轨迹、真实 ModelRequest 采集入口 | 为提高指标硬编码认知流程 |
| 运维 | 限制台账、诊断、恢复接缝、Shutdown 报告 | 未批准的分布式所有权 |

### 29.8 FINAL.6 状态

- 状态：Ready for Freeze（聚合 Review PASS；最终文档提交待执行）
- 聚合 Review：`code-review` Standards + Spec 双轴；第 1 轮发现测试计数、指南 SHA、
  状态矛盾、工作树检查缺失；修复后第 2 轮 Review PASS。
- 代码验收 SHA：`121b24c`
- 文档提交：本次最终文档提交（提交后 SHA 由 `git log` 固定，并写入最终报告）
- 远端：`f33a7d1`，未 push；不得声明远端交付

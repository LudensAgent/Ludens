# ADR 0019 — 独立能力包与 Skill 执行接入边界

| 项目 | 内容 |
|---|---|
| 状态 | Proposed |
| 日期 | 2026-11-17 |
| 批次 | L6.0-A（L6.0-F 仅做事实校准） |
| 基线 | `dev/cability-system` @ `79d325561ebb5e242576814aa4aecced5d262b3e` |
| 设计基线 | `Ludens L6 Capability System` 0.3；`Ludens L6.0 专项实施手册`（本地 `ops/` 参考，不作为仓内交付） |
| 唯一台账 | `docs/tasks/l6-capability-system.md` |
| 相关 ADR | 0008 P6、0009 P7、0011 组合、0012 生命周期、0013 F4、0018 F5 |
| 证据等级 | E0（本 ADR 的静态阅读与配置核对）；D/E 的合同与消费者证据见唯一台账（E1/E2）；真实 Adapter、游戏与模型行为仍为 Not Run |

状态说明：本 ADR 状态仍为 `Proposed`，等待架构负责人接受/合入决定；
这不妨碍 L6.0-D/E 已实现公共合同与消费者验证。本 ADR 不表示
L6.1--L6.6 已实现。A6 是 L6.0-A 的 Review 与
提交门禁子批次；A1--A6 的完整定义见唯一台账
`docs/tasks/l6-capability-system.md`。ADR 固定的是架构、职责和业务
边界，不是运行行为证明；后续批次已实现的合同与消费者验证以唯一台账
为准，未实现部分仍标记为计划。

## Context

L6 的输入、内部状态和输出具有独立业务边界：它接收 Adapter 提供的
基础能力声明、Agent 创建的派生 Skill、可信环境兼容信息和验证/试用
证据；它维护 Skill 定义、版本、依赖、候选、发布状态、合并血缘和弃用
记录；它输出可发现能力目录、验证结果、固定依赖闭包和交给 L4 的执行
描述。

在不启动 MindRuntime、不连接具体游戏 SDK 的情况下，L6 仍应能够独立
承担领域定义、版本兼容检查、依赖解析等业务工作。实际执行与试用通过
注入的窄接口委托给 L4。这是把 L6 放在独立 `@ludens/capabilities` 包，
而不是长期放在 `packages/core/src/capabilities` 再计划迁出的原因。

当前 L7 已有 P7 descriptor/Provider、F4 ToolPackage、P6
handler/Journal/Port、Dispatcher 入口授权、Notice→Observation、
事件 source/ingress/queue 和 runtime 事件组合等接缝。这些接缝的当前
文件、真实符号、限制和归属已逐项记录在唯一台账的 A2 和本 ADR 的
`Existing L7 Constraints`；本节不重复细节，只强调它们共同构成 L6
不能违反的既有形状：descriptor 是资源投影而非 Skill 定义；F4
ToolPackage 是工具披露而非 Skill；P6 capability 与注册工具名绑定；
Journal 不是 IR 仓库；入口策略不持有具体 arguments；事件接入缺少
`sourceEpoch` 和 per-Session 可信绑定工厂。

本 ADR 将上述事实固定为边界：L6.0-B--F 已遵循；L6.1--L6.6 必须
继续遵守，避免在实现过程中用临时策略替代职责划分。

## Decision

### 1. 独立包、单向依赖与接线归属

#### 1.1 包与首期消费方式

- 采用独立包 `@ludens/capabilities`，目录 `packages/capabilities`，
  与 `packages/core` 同仓。
- 首期使用 npm workspace；两个包显式列出，不把 `examples/` 纳入
  workspace。
- 首期继续 TypeScript 源码消费；独立发布、构建产物和发布流水线
  后置。
- 包首期 `private: true`，只开放 `.` 和 `./contracts` 两个 exports。
  不提前导出尚不存在的 Registry、Resolver、Provider 或执行桥。
- `./contracts` 承载真实类型和纯函数/验证行为；L6.0-D 已实现版本
  匹配合同，它不是纯类型别名集合。若未来只剩类型，应并入根入口，
  避免形成接口与实现几乎相同的浅模块。
- `@ludens/capabilities` package version 是框架代码与公共 API 版本；
  它不等于任何 Skill 版本或游戏版本。

以上是 L6.0-B 的实施决定。后续批次已落实：根 `package.json`、根
`package-lock.json`（唯一安装权威）、`packages/capabilities` 与两个
exports 均已存在（L6.0-B/C）；本段只校准事实，不改变决定。

> **Update 2026-11-18（platform consolidation）**：L6.1--L6.5 已实现，
> `packages/capabilities/package.json` 当前开放根入口、`contracts`、
> `registry`、`discovery`、`resolution`、`evolution`，以及
> `registry/*`、`discovery/*`、`ir/*`、`validation/*`、`resolution/*`、
> `evolution/*`、`storage/*` 的 wildcard 子路径。稳定公共入口为非
> wildcard 子路径；wildcard 子路径按 L6 唯一台账属 internal seam，不构成
> 额外公共合同。Resolver 通过 `@ludens/capabilities/resolution` 暴露
> `createSkillResolver` 供可信 composition 使用，不从包根入口导出；
> 本节此前的“Resolver 不是独立公共 export”仅指根入口。

#### 1.2 依赖方向

- Core 显式依赖 capabilities；capabilities 不依赖 Core。
- capabilities 不得导入 Session、Run、AgentLoop、模型客户端、具体
  游戏 SDK、L4 实例，也不得导入 Core 的 `CapabilityProvider`、
  `ToolCallContext` 或 `ExecutionRuntime` 实例。
- 禁止通过 `import type`、相对路径、测试依赖、tsconfig alias 或
  动态 import 绕过边界；依赖检查必须覆盖 source、test 和实际解析。
- P7 `CapabilityProvider` 包装、L7 管理工具、P6 执行桥和事件接线
  归 Core 接线侧；它们可以依赖 Core 上下文，但不能把 Core 类型带入
  capabilities。
- L4 消费 capabilities 的轻量合同，但 L4 运行态、取消、预算计数和
  实际解释器不在 capabilities 内。L4 的包/目录归属在 L6.4 决定；无
  论放在哪里，它只消费轻量合同，不依赖 capabilities 实现。
- 事件源、订阅、队列和游标由框架公共事件协议/Core 组合拥有；L6 不
  定义或持有这些接口。
- Adapter 可以依赖自己职责所需的轻量合同，但不能依赖 Core、
  MindRuntime、Session 或 capabilities 的实现；不存在双向依赖。
- 首期只保留 capabilities 内部的轻量 `contracts` 模块，不额外拆分
  `contracts`、`protocol`、`adapter-api` 或 `provider` 包。只有出现
  真实跨包循环、无法通过单向依赖解决的合同冲突时，才另行提案提取
  最小公共包。

#### 1.3 依赖方向图

```mermaid
flowchart TB
    subgraph Core["@ludens/core — L7 接线与组合"]
      Wiring["Capability Provider / Tools / P6 Bridge"]
      Mind["MindRuntime / P7 / F4 / P6"]
      Composition["Runtime Composition"]
    end

    Cap["@ludens/capabilities<br/>Skill Domain / Registry / Resolver"]
    L4["L4 — Generic Skill Executor"]
    Adapter["Game Adapter"]

    Wiring --> Cap
    Wiring --> Mind
    Composition --> Wiring
    Composition --> L4
    Composition --> Adapter
    L4 -->|"uses L4-owned Port"| Adapter
    L4 -. "consumes lightweight contracts" .-> Cap
    Adapter -. "lightweight contracts (one-way)" .-> Cap
```

图示只表达职责和依赖方向，不要求当前阶段创建图中任何模块。L4 与
Adapter 的边表示 Port 倒置：L4 定义并使用窄 Port，具体 Adapter 实现
该 Port，由组合层接线。Adapter → capabilities/contracts 只是消费轻量
合同，不构成 capabilities → Adapter 的反向依赖，也不形成环。

### 2. Skill 分类、发现投影与版本身份

#### 2.1 正式分类

- 正式 Skill 只有 `base` 和 `derived`；两类都是可调用能力。
- Guide/方法说明是附属说明或程序性知识，不是第三种 Skill kind；
  读取 Guide 不创建、试用或发布 Skill。
- Primitive 是基础 Skill 内部可能使用的原子操作，不是第三类正式
  Skill。
- `kind`、来源/provenance、execution backend 分别表达不同维度。
- 基础 Skill 可以包含复杂但有明确委托边界的执行辅助，例如寻路、
  局部控制、等待回执和局部重规划；“基础”不等于单个按键。局部重规划
  只能在已委托的目的地、允许操作和资源范围内调整执行细节，不能改变
  目标、替换方法或扩大资源投入。
- 派生 Skill 可以由 Agent 形成，也可以由明确导入或人工提供；来源
  不改变其 `derived` 分类。派生不要求至少组合两个 Skill。
- 分类和发现只提供事实与候选，不替 Agent 选择目标、方法或资源投入。

#### 2.2 P7/F4 投影边界

- P7 现有 `kind: "skill" | "tool" | "api"` 和
  `usage.type: "guide" | "tool"` 保持自身语义，不写入 `base/derived`。
- 正式 Skill 的可调用入口映射到真实注册工具；`usage.type="tool"`
  指向已注册的 `executionToolName`。Guide 只提供资料读取，不进入
  正式 Skill 的执行生命周期。
- 基础/派生分类放在 L6 定义或其受支持的摘要/详情投影中；descriptor
  的未知字段会被校验器过滤，不能依赖额外字段偷偷承载分类。
- F4 `ToolPackage` 是系统工具披露，不是 L6 Skill 定义；不得复用
  `ToolPackageManifest`、`ToolExposureSnapshot` 或 Run-scoped 激活
  状态作为 Skill 生命周期。
- P7 `CapabilityDescriptor` 的 `ownerId` 必须等于 Provider 身份；
  L6 Provider 包装留在 Core 接线侧，由 Core 把 L6 数据投影为
  `ResourceQueryResult`/`ResourceReadResult`/`CapabilityPage`。

#### 2.3 namespace 与版本维度

以下维度必须分开表达，不能用一个版本字段互相代替：

| 版本维度 | 含义 | 归属/说明 |
|---|---|---|
| `@ludens/capabilities` package version | L6 框架代码与公共 API 版本 | L6 包 |
| Skill version | 某个 Skill 定义/方法的版本 | L6 定义 |
| Candidate revision | 派生候选的精确修订 | L6 Registry |
| Content hash | 有语义作用的定义、产物和精确依赖的内容身份 | L6 内容身份 |
| Game version | Skill 适用的游戏版本 | L6 定义 + 可信环境 |
| Adapter version | 游戏接入实现版本 | Adapter |
| IR/schema version | 派生组合产物的格式版本 | L6 IR 定义 |
| Contract/schema version | 能力合同或事件 Schema 版本 | 合同/Adapter |
| Implementation version | 实际基础能力实现版本 | 可信提供方/L4 |
| Environment revision | 本次执行相关的可信环境修订/指纹 | 组合层/环境 |

namespace 表示游戏及必要发行体系（例如 `minecraft.java`、
`minecraft.bedrock`），不代替 owner、权限、world、Session 或
execution binding。namespace 不能由模型参数改变以自动切换 Adapter、
服务器、世界或执行通道。

`gameVersionRequirement` 与可信组合提供的 `actualGameVersion` 共同
参与选择。模型不得自报实际游戏版本。首版只支持 `exact` 与 `one_of`：

- 同 scheme 时按原样字符串相等/成员关系判断；
- 实际版本缺失返回 `unknown / actual_version_unavailable`；
- scheme 不同返回 `unknown / version_scheme_mismatch`；
- 能确定不满足时返回 `incompatible / version_mismatch`；
- 非法输入（空值、错误类型、未知 requirement 类型、`null` actual）
  抛出可定位的 `TypeError`，不能降级为 `unknown` 或兼容；
- 不默认把游戏版本当 SemVer，不做 trim、大小写折叠、补齐版本或
  字符串排序比较。

L6.0-D 已实现 `SkillKind`、`SkillRef`、`GameVersion`、
`GameVersionRequirement`、`GameVersionMatch` 和 `matchGameVersion`
（`packages/capabilities/src/contracts/index.ts`）；V01--V14 行为测试
与覆盖率记录见唯一任务台账。它们只证明版本条件匹配，不证明 Skill
可用、依赖齐全或目标完成。

#### 2.4 内容身份、记录分离与发布

- Skill 定义内容不可变；影响行为或兼容性的字段变化产生新的内容
  身份，不原地修改已有版本。
- content hash 覆盖有语义作用的定义字段、kind、namespace、游戏版本
  要求、说明、执行合同/IR 产物、精确依赖锁定结果和演进来源声明。
  编码、字段排序、换行和外部文件摘要的规范化规则在 L6.1 固定。
- 发布状态与内容身份分离；版本名、发布时间、生命周期状态、统计和
  追加验证记录不进入内容摘要。
- 以下逻辑对象分开保存（首期可共用一个存储后端，不要求独立管理器
  或数据库）：
  - `SkillDefinition`
  - `BaseRegistration`
  - `CandidateRevision`
  - `SkillRelease`
  - `LifecycleRecord`
  - `LineageRecord`
  - `ValidationRecord`
  - `TrialRecord` / `UsageRecord`
- 候选状态、发布状态、定义检查、试用证据和当前可用性是不同维度，
  不能用一个状态混合表达全部事实。
- Registry 首期按单写入者设计。发布必须有明确权威提交边界：
  `expectedRevision` 和 `mutationId`（或等价机制）处理冲突与幂等；
  同一 `mutationId` 同载荷重放返回原结果，不同载荷重用报冲突。
- 提交边界之前的失败不产生可见版本；提交是否发生无法确认时按稳定
  `mutationId` 查询，不能推断为未提交；不能先提交 release 再单独登记
  mutationId。
- 发布前必须校验所需的定义检查记录、精确依赖和发布策略，并核对
  待发布内容与被验证/被试用的锁定产物一致；发布不得重新解析依赖或
  放宽游戏版本范围。Agent 发起发布必须附带相应验证/试用证据；
  completed、低使用率或单次成功不自动构成发布授权。
- 声明兼容范围与实际已验证的游戏版本/环境必须分别呈现；在某个具体
  版本试用成功不能写成声明范围内所有版本均已验证。
- Registry 的每次修改必须记录调用主体、来源和 revision；不能用匿名
  写入或只记录最终状态。
- Agent 的候选入口只能创建 `derived`；不得通过候选入口伪造 `base`
  注册、覆盖基础实现或注入任意实现指针。
- 基础能力由可信提供方维护；不因低使用率、一次失败或参数不适用被
  学习流程自动卸载。
- 合并必须形成新的派生候选，显式指定所有来源的精确版本和内容身份，
  保存多源 lineage，并重新验证/试用；旧版本不因合并、弃用或默认指针
  变化而被覆写。历史血缘不自动成为运行依赖。

### 3. Registry、基础维护与派生生命周期

Registry 对外保持一个有内聚业务含义的 interface（精确读取、候选/
发布/弃用操作）；`SkillDefinition`、`CandidateRevision`、
`SkillRelease`、`ValidationRecord` 和 `LineageRecord` 是内部 seam，
不是每个记录一个公共 Manager，也不要求调用方按内部存储步骤编排。

L6.1 的第一条业务验收是：不启动 MindRuntime，注册一项受信基础声明或
建立一个派生候选，按精确身份读取，拒绝内容替换，并在约定存储中恢复
同一内容。

- Registry 负责精确版本读取、可信基础注册、候选创建/更新、授权范围
  列表、可用状态和验证证据登记；不决定 Agent 需要什么技能，也不在
  后台启动试用。发布前的依赖闭包与兼容校验由 Resolver 提供的包内
  locked-closure 校验操作完成：输入是已锁定的精确依赖集合/候选产物
  和目标兼容声明，输出是结构与兼容诊断；它不重新解析 latest、不产生
  新的调用绑定，也不成为第二发布事实源。Registry 不调用
  invocation-bound 的 `resolve()` 做发布校验，也不实现第二套解析逻辑。
- 基础注册与派生候选/发布分权：提供方注册基础定义、合同和实现绑定；
  Agent 只能通过候选入口形成派生定义。
- 基础描述存在、合同匹配和实际实现可用分别表达；描述登记与提供方
  安装可分步完成，但中间状态必须明确不可调用。
- 目录索引是可重建投影，不是第二个发布事实源；投影失败不能改称
  “发布未发生”。
- 弃用、故障停用、访问撤销和物理删除分别处理。普通弃用退出推荐/
  默认根选择，但保留精确读取、历史追溯和既有固定依赖；不自动取消
  在途执行。
- 不自动删除被执行、发布、依赖或证据引用的内容；容量限制必须明确
  失败并给出诊断。

### 4. IR、Validator、Resolver 与固定执行描述

#### 4.1 首版 IR

首版派生 Skill 使用一个版本化、结构化的组合 IR，不执行任意模型生成
脚本。IR 是游戏能力程序，不是新的 LLM 对话循环。

| 节点/表达 | 语义 | 必须明确的边界 |
|---|---|---|
| `sequence` | 按顺序执行子节点 | 默认子步骤失败停止；显式分支才能改变流程 |
| `call` | 调用精确基础或派生 Skill | 静态被调对象、结构化输入、版本兼容、权限与预算检查 |
| `if` | 类型化条件分支 | true/false/unknown 分开处理 |
| `foreach` | 有界集合遍历 | 长度上限、稳定次序、迭代结果与停止行为 |
| `repeat` | 声明上限内重复 | 明确次数/终止条件，共享全局预算，无无限循环 |
| value reference | 引用输入、迭代项、已有结果 | 不支持任意代码表达式或字符串 eval |
| local result | 汇总本次做法输出 | 不允许伪造 executionId、终态或观察证据 |

- unknown 必须与 true/false 分开；缺少处理分支时停止受影响路径并
  反馈，不默认进入 else。
- 首版不接受任意脚本、动态拼接能力名、运行时解析 `latest`、递归
  调用、无限循环或未声明的事件回调脚本。
- 静态验证覆盖 kind 与受支持后端、格式、参数结构、引用可达性、依赖
  循环、namespace/发行体系、游戏版本要求、数据流、预算表达、静态
  能力需求和可执行表示的支持程度；验证结果绑定被验证内容摘要和
  验证器版本。
- L6 只解析和生成描述，不持有程序计数、运行状态、取消状态或预算
  计数；这些属于 L4。

#### 4.2 Resolver 输出

Resolver 对外保持一个深操作：`resolve(ref, inputs, env) → fixed
description`。依赖遍历、输入验证、兼容检查和实现绑定是内部 seam，不
暴露为多个必须由调用方按序调用的公共步骤；调用方不应知道解析的分步
实现。`inputs` 是本次调用的已验证输入，`env` 是可信游戏版本、namespace、
environment revision 和 binding；二者不能并入可复用定义。

Resolver 不是独立公共 export，而是 capabilities 包内部的 interface。
除 invocation-bound 的 `resolve` 外，它还提供包内 locked-closure/
compatibility validation，供 Registry 对已锁定的精确产物做发布前
校验；该操作不重新解析依赖、不产生调用绑定，也不成为第二发布事实源。

Resolver 必须固定：

- 根 Skill 的精确身份与内容摘要；
- 全部可达传递依赖及其摘要；
- 基础能力合同和实际实现身份；
- 已验证输入；
- 当前可信游戏版本、namespace、必要环境要求和环境修订；
- 授权需求和预算请求；
- 交给 L4 的固定执行描述。

固定描述必须把可复用定义/程序与一次调用分开；输入、环境、grant、
预算属于一次调用的绑定，不得并入可复用定义或内容身份。运行中不得因
发布 v2、默认指针变化或提供方升级而重新解析当前依赖；新版本只影响
新调用。真实授权撤销仍然生效，不得以版本固定绕过。

描述进入 L6，实际绑定进入 L4。仅有描述不等于当前可执行；可信接线
必须核对身份和可用性，L4 接纳时仍要按当前环境重新校验。

#### 4.3 L4 通用执行器

- L4 是唯一通用 Skill 执行器，在注入的 Adapter 环境中推进基础调用或
  派生 IR。
- L4 持有程序计数、局部变量、分支/迭代状态、子调用关联、取消信号、
  预算计数和实际证据。
- 基础根调用进入对应可信实现；派生根调用由通用解释器推进，两者共享
  取消、权限、预算和结果协议。
- 派生执行中的子调用不另开 L7 Run，也不建立竞争性的顶层 P6
  executionId；子调用身份与关联由 L4 记录。
- 环境事件到来后，L4 只推进当前 Skill 已声明、已获授权的反馈行为；
  不得自行新增目标、反击、逃跑或额外资源消耗。

#### 4.4 Adapter 职责

- Adapter 提供可信游戏版本/发行体系、基础能力描述与实现、原子操作、
  观察、领域验证器和持续环境事件源。
- Adapter 不依赖 Session、Run、LLM、提示词或唤醒实现；不创建
  Session/Run，也不调用模型。
- Adapter 返回单次底层调用或观察的真实状态，不替整个派生 Skill 判定
  终态，也不把基础操作回执当成整个 Skill 完成。
- L4 通过一个窄 Port 访问 Adapter 的基础操作/观察；Port 的输入、结果、
  错误、取消和 unknown 语义必须显式。至少用一个受控/内存 Adapter 和
  一个真实 Adapter 验证同一 Port，避免单一实现掩盖接口问题；受控
  Adapter 结果不能冒充 E4 证据。
- Adapter 不选择目标、方法或额外资源投入；游戏事实和领域提示不自动
  变成游戏策略。
- 环境事件连接与执行生命周期独立；空闲、执行中和执行结束后都可以
  持续接收事实，不要求存在 executionId。

### 5. 授权、预算、通道与 P6 身份

#### 5.1 三层授权

| 边界 | 检查什么 | 不能被什么替代 |
|---|---|---|
| P2/工具入口 | 当前主体是否可调用已注册入口 | 看到工具名、说明或目录 |
| L6 可信调用服务 | 具体 Skill、依赖闭包、目标范围、预算需求是否符合当前授权 | manifest 自报权限、发布状态、校验通过标志 |
| L4/Adapter | 每次实际动作的动态参数、目标、物品消耗、效果和能力约束 | 之前的一次静态检查 |

当前 `ToolAccessPolicy.check` 只接收 `{ tool, context }`，没有模型
arguments；因此通用执行入口的授权不能自动完成按 skillId、版本和动态
参数的细粒度校验。L6.3/L6.4 必须实现具体需求检查，L4 必须实现动态
执行约束。不能把入口策略、`actor` 审计标签或 `authorizationRef` 当作
完整 grant。

#### 5.2 权限来源

- manifest、IR、说明文档和模型提交的文本均为待校验内容，不授予权限。
- 实际权限来自调用方配置、可信身份、definition scope、binding 和
  下层授权机制。
- 父子调用共享累计预算；子调用只能保持或收窄授权，不能重新获得完整
  额度或扩展权限。
- 游戏版本/合同兼容与权限是分别必须成立的条件，不能互相替代。

#### 5.3 预算

| 预算 | 负责对象 | 示例 |
|---|---|---|
| 上下文/资料预算 | 现有 L7/P7/F5 | Token、读取页大小、工具正文限制 |
| 计算与控制预算 | L4 及调用方配置 | 运行时长、解释指令量、实际调用数、嵌套规模 |
| 游戏效果预算 | Agent 请求 + 可信执行约束 | 允许消耗的物品、允许改变的目标、尝试范围 |

P6 `resourceKeys` 是争用声明，不代替物品数量预算；`notAfter` 限制
首次启动时间，不是运行时长预算。达到边界必须报告停止原因和已发生
效果。严格游戏效果上限必须在副作用调用前检查或预留额度，再按实际
结果结算；不能实现时明确说明只是估计，不能包装成严格限制。

#### 5.4 通道

- 显式游戏 Skill 调用和试用走 game P6 → L4 → Adapter。
- 长运行认知研究使用独立绑定的 compute 研究组合，不因采用 P6 获得
  游戏动作权限。
- `long_running`、`sideEffect` 或 `category` 标签不能单独推断实际
  去向；必须由可信 Handler 和实际服务绑定决定。
- 工具名与 Skill 身份分开。使用稳定桥工具名，精确 SkillRef 放在
  经过验证的载荷中。
- P6 `capability` 继续与注册工具名和 P1 冷恢复对应，不得改成每个
  Skill 的 ID。工具版本表示入口实现版本，不等于被执行 Skill 的版本。
- 同一逻辑调用的重试必须继续表示同一技能内容与输入；不得在每次进入
  handler 时解析新的 `latest`，也不得把随机 ID、当前时间等不稳定字段
  混入 P6 请求指纹。

### 6. 执行反馈与持续环境事件

#### 6.1 两条不同回流

```text
Skill execution lifecycle:
L4 → existing P6 ExecutionPort / Journal / Notice → L7

Continuous environment facts:
Adapter Event Source → Core / Composition Event Wiring
                    ├→ L4 authorized feedback consumer
                    └→ existing L7 event ingress / scheduler
```

#### 6.2 执行生命周期

- 执行开始、进展、完成、失败、取消和结果使用原 `executionId`，由 L4
  汇总并经 P6 返回。
- 现有 P6 状态只有 `queued/running/completed/failed/cancelled/unknown`；
  不擅自扩展状态集合来表达 partial、blocked 或 timeout。部分成果放在
  结果内容中，超时且动作状态不明时保留 unknown。
- 执行终结状态由负责运行的 L4 确认；`ExecutionPort` 的
  `cancel.requested` 不等于实际 cancelled，`start` 的 accepted 不等于
  目标完成。
- P6 Journal 负责交接与对账，不是完整 IR/输入仓库；L4 接纳记录必须
  保存真实执行所需材料，或明确声明不支持该类恢复。
- Notice→Observation 默认只提供有界摘要，不自动展开完整
  `resultRefs`。L6.4 必须提供确定的证据读取路径：用 executionId 经
  注册的状态查询桥取得引用，再经获授权 Provider 读取完整结果。快速
  终态也要有可授权读回的证据路径。

#### 6.3 持续环境事实

- 伤害、掉落物、实体变化等持续环境事实属于环境事件，不需要 Skill
  正在运行，也不需要伪造 `executionId`。
- 环境连接可用时持续接收；不以 L6 或 L5 为必经中转。
- Adapter 不直接创建 Session、Run 或调用模型；组合层在启动 L7 消费
  订阅之前完成可信 binding 和路由。
- 不因每条事件自动增加游戏策略或启动新执行；事件可以更新受支持的
  事实投影，但不能声称模型已经处理。
- 观察到掉落物不等于已拾取；执行期间观察到变化不自动证明由该执行
  造成。事件与执行报告的关联只在有证据时建立。

#### 6.4 证据层次

必须分别表达：

1. 请求被接受；
2. 执行开始；
3. 执行结束（程序终态）；
4. 特定世界变化被观察或验证；
5. 明确目标的必要成果达成；
6. Agent 形成的方法/教训。

后一层不能仅由前一层推出。执行报告至少区分实际动作、资源消耗、观测
时间、效果证据、未尝试部分、失败诊断和验证器身份；Agent 声明的
expectedEffects 与 Adapter 实际验证的 observedEffects 分开保存。

### 7. 事件身份、订阅、重连、缺口与关闭

#### 7.1 事件身份

接线后的可追溯身份至少由可信 `sourceId`、身份有效期 `sourceEpoch`、
`sourceEventId` 和环境 binding 共同确定。可以复用已有结构，不建立
竞争性的世界或执行身份体系。

- `sourceEpoch` 表示源重新开始其事件编号的身份范围；订阅/连接代次
  用于识别已失效回调，两者语义不同。
- `sequence` 只承诺源内顺序；不同来源的时间戳不能推导全局顺序。
- 事件保留必要的 source/binding 和关联引用；Adapter 可以透传执行侧
  提供的 operation/correlation 标记，但标记不携带权限，也不要求
  Adapter 知道 Mind Session。
- 没有执行关联的环境事实仍须正常接收；只有存在证据时才建立执行
  关联。“执行期间观察到”不等于“由该执行造成”。
- 重复投递、独立观察和执行因果必须区分；相同内容的两次独立观察不能
  按文本/payload 相等直接去重。
- 旧世界或旧订阅的事件可以按原 binding 保留为历史，但不能更新当前
  世界投影、唤醒错误会话或被重新盖成当前时间。
- 源无法提供稳定身份或回放能力时，Adapter 必须声明该限制；不能承诺
  跨重连 exactly-once，也不能用当前快照补造缺失历史。

#### 7.2 订阅生命周期

- 组合层拥有订阅、解绑、重连、游标和关闭的唯一责任；事件 owner 跟随
  环境连接，不跟随单次 Skill。
- 环境连接可用时基础接收持续存在；单个 Skill 结束或取消只解绑其专属
  消费者和等待，不关闭共享环境源。
- 解绑必须幂等；重连或切世界后，旧订阅代次的迟到回调被隔离。
- 消费者重建不能重复登记监听器或把一条事实重复转成 Run。
- 事件连接恢复与 L4 执行恢复分别处理；断线不能直接证明在途动作已
  取消，重新订阅也不能重新 start 原 Skill。

#### 7.3 队列、缺口与重观察

- 游戏回调只做必要采集与轻量投递，不等待 LLM、持久报告全文写入或慢
  消费者；队列必须有界。
- 队列的去重、合并和丢弃语义不能冒充持久事实档案；`dropped`、
  `coalescedEventIds` 等显式诊断必须保留。
- 队列满、观察中断或源报告丢失时，记录显式 gap/流状态和受影响范围；
  按源声明支持的范围重读或重放，不能虚构完整连续历史。
- 事件进入队列、被持久记录、进入模型上下文、触发 Run、被 Agent 处理
  是不同阶段；一次投递成功不宣称后续阶段全部完成。
- 重观察只恢复当前可确认状态，不能补造缺失历史；关键条件失去证据时
  按合同重观察或返回 unknown。

#### 7.4 关闭责任

- Runtime 拥有 per-Session ingress，负责 start/stop/reconnect/dispose；
  borrowed Adapter/共享源不因某个 MindRuntime 关闭而被擅自销毁。
- 关闭应说明何时停止接受新委托、怎样解绑自有订阅、怎样处理待投递
  结果和必要记录；未完成刷新或已发生丢失需要诊断。
- 订阅重建不等于执行重启，也不能改变源身份。

### 8. 状态所有权与恢复

| 状态 | 权威所有者 | 其他组件如何使用 |
|---|---|---|
| Session/Turn/Run/Transcript | L7/P1 | L6 使用可信调用上下文中的关联 ID |
| 基础/派生 Skill 定义与不可变版本 | L6 Registry/Store | L7 读取；L4 按精确引用执行，不选择 latest |
| 基础实现注册与实际游戏环境 | 可信提供方、L4/Adapter、组合层 | L6 用合同和环境快照校验；模型不能自报 |
| 派生多来源关系与合并记录 | L6 | 保存精确来源；血缘不自动成为运行依赖 |
| 候选修订与发布指针 | L6 | 使用版本比较与原子发布 |
| L7 工具披露视图 | F4 | L6 提供数据；不直接改模型工具数组 |
| 外部执行交接与 Notice | P6 Journal | L6 关联记录；不建立第二套顶层 Journal |
| 实际执行进度、子步骤、运行预算 | L4 | 通过 ExecutionPort 投影给 P6 |
| 游戏事实与领域验证 | Adapter 观测/事件/验证器；L4 汇总 | L6 关联精确来源；观测、关联和因果分别表达 |
| 环境订阅、可信路由、消费游标 | 组合层/事件接入组件 | 跟随环境连接生命周期，不存进 Skill 定义 |
| 事件聚合与模型唤醒 | L7 既有事件调度 | Adapter 不直接创建 Run |
| 长期经历与解释 | L5 记忆/资源 Provider | L6 存关联与必要投影 |
| 本次推理工作区 | F5 | Skill 定义不以工作区作为唯一副本 |

资源所有权与关闭：

- L6 服务、存储、Provider 和 L4 Port 由调用方创建或明确注入；组合层
  说明谁 init、flush、close。
- Registry shutdown 不擅自取消 L4 执行，也不关闭仍会被使用的 borrowed
  存储或 Provider；清理未完成时返回结构化报告或明确失败。
- MindRuntimeInst 对 borrowed 资源的关闭规则沿用现有合同；接入 L6
  不自动取得关闭 Adapter、共享事件源或注入存储的权力。
- 事件订阅的关闭责任见 7.4；执行关闭与事件关闭分别处理。

恢复规则：

- 恢复查询原 `executionId`，不能重新 start 来“恢复”。
- unknown 不等于失败；无法确认时保留原执行身份和资源约束。
- 事件重连不等于执行重启；断线不能证明动作已取消。
- 实际游戏版本、必要环境能力或基础实现发生不兼容变化时，停止受影响
  操作或重新核验，不得以原 executionId 在新环境中静默重跑或热换实现。
- L6 只恢复 Skill 资产、版本、依赖、发布和证据引用；仅恢复 Registry
  不能把已卸载的基础提供方标为 available。
- 真实权限撤销优先于版本固定；版本固定不构成绕过撤销的理由。

## Existing L7 Constraints

以下约束来自当前 checkout 的实际代码，是 L6.2/L6.4 接线必须遵守的
既有事实；本 ADR 不修改这些接口。

| 接缝 | 当前事实 | 对 L6 的约束 | 归属 |
|---|---|---|---|
| P7 descriptor | `kind` 为 skill/tool/api，`ownerId` 为 Provider 身份，未知字段被规范投影过滤（`extensions/types.ts:244-271`、`validation.ts:992-1121`） | 不把 base/derived 写入 kind；额外数据走合法投影/详情 | L6.2 |
| P7 Provider | `CapabilityProvider` 提供 search/read/list，使用 `ResourceCallContext` 与可信 `ResourceAccessContext`（`extensions/types.ts:202-218`） | Provider 包装留 Core；L6 不导入 Core 上下文类型 | L6.2 |
| F4 | `ToolPackage` 只描述已注册工具，不是 Skill/实现/权限；`RegisteredTool` 才是执行入口（`tool-packages/types.ts:1-83`、`tools/types.ts:83-121`） | 不复用 ToolPackage 作为 Skill；两类 Skill 均映射到真实工具 | L6.2/L6.4 |
| P6 handler | `toolName` 同时是 capability；结果只报告观察事实（`execution/tool-handler.ts:23-39`、`:146-157`） | 使用稳定桥名；精确 SkillRef 放载荷 | L6.4 |
| P6 Journal | 保存 `ExecutionControlRecord`（capability/idempotencyKey/fingerprint/phase 等），不是 IR/输入仓库（`execution/types.ts:413-435`、`journal.ts:46-69`） | L4 接纳记录保存执行材料；不从指纹反推 | L6.4 |
| P6 Port | 只有 start/getStatus/cancel/subscribe；cancel requested 不等于 cancelled（`execution/types.ts:263-285`） | 沿用 P6 身份和状态；不另建执行状态机 | L6.4 |
| P1 恢复 | 从运行中工具结果按 `owner.name` 重建 capability（`session-manager.ts:428`） | 稳定工具名不能随意改变 | L6.4 |
| 入口授权 | `ToolAccessPolicy.check` 只有 `{tool, context}`；actor 是审计标签（`tools/dispatcher.ts:32-54`、`execution/types.ts:72-78`） | L6 具体需求检查 + L4 动态检查 | L6.3/L6.4 |
| Notice/Observation | 只把 summary 合成模型消息，不展开 resultRefs（`events/observation.ts:55-140`） | L6.4 提供真实执行结果读取路径 | L6.4 |
| 事件源/队列 | 无 sourceEpoch；ingress generation 只是监听器代际；队列有界并可丢弃（`events/types.ts:207-217`、`ingress.ts:44-204`、`queue.ts:49`、`:248-348`） | 分开 generation/sourceEpoch；显式 gap；队列不是持久档案 | L6.4/L6.6 |
| 事件组合 | 只有静态 `events.sources`；event source borrowed，ingress owned（`runtime/types.ts:226-243`、`:326-344`、`runtime.ts:2069-2095`、`:4178-4205`） | 在 Core composition 补最小 Session 绑定工厂；不伪造现有 API | L6.4 |
| Adapter/L4 | 仓库只有 Core；无 L4/Adapter 包；`gameVersion` 是无 scheme 的字符串（`extensions/adapter-registry.ts:59-66`） | 可信 actualGameVersion 需 scheme；当前无 E4 | L6.4/L6.6 |
| Runtime guide | 已由 C 改为根安装 `npm exec -- tsc`，不再依赖 `packages/core/node_modules` | 保持根安装命令 | 已解决（L6.0-C） |

## Alternatives Considered

- **长期放在 `packages/core/src/capabilities` 再迁出**：会让 L6 依赖
  Core 上下文，难以独立验证领域逻辑，也掩盖反向导入。拒绝。
- **现在就拆多个 contracts/protocol/adapter-api 包**：首期没有真实
  跨包共享冲突，增加发布和维护负担。拒绝；保留 `./contracts`。
- **复用 F4 ToolPackage 或 P7 descriptor 作为 Skill 定义**：会混淆
  工具披露、资源投影和可调用 Skill 生命周期。拒绝。
- **让每个 Skill 注册成独立工具**：导致 Schema 和上下文膨胀，并与
  P6 capability/P1 恢复绑定冲突。采用少量稳定桥 + 精确 SkillRef。
- **执行模型生成的任意脚本**：无法保证权限、预算、终止和环境约束。
  拒绝；首版只接受结构化 IR。
- **由 Adapter 直接创建 Session/Run 或调用模型**：使游戏实现依赖
  心智会话，破坏独立执行器和单向依赖。拒绝。
- **把环境事件经 L6/L5 中转**：增加延迟和单点，且 L6 不应持有事实
  档案。拒绝；由 Core composition 直接接 L4/L7。
- **检测到危险或事件后自动切换策略/反击/采集**：违反 Agent 自主性。
  拒绝；只报告事实、约束和可用性。

## Consequences

收益：

- L6 可在不启动 MindRuntime、不连接游戏 SDK 的环境中验证定义、版本
  兼容和依赖解析。
- Core → capabilities 的单向依赖可检查；Provider/Tool/P6 接线不会
  把 Core 上下文带入 L6。
- 既有 L7 的 P7/F4/P6/事件机制可复用，不重建第二个 AgentLoop、会话
  管理或消息总线。
- 内容身份、固定依赖、发布事务和事件身份为后续持久化、恢复和审计
  提供可追踪边界。

代价与风险：

- L6.0-B/C 需要引入根 workspace、根 lock 和 Core 显式依赖，改变安装
  入口；源码消费与发布消费需分别验收。
- Core 与 L6 之间增加明确的转换层，不能靠共享整个 Core context 省略
  映射。
- 当前仓库没有 L4、Adapter 包或真实游戏环境；L6.4/L6.6 的 E2--E4
  证据需要后续实现，不能用文档或 Fake Port 冒充。
- 事件组合缺少 per-Session 绑定工厂；P6 入口策略拿不到 arguments；
  Notice 不展开 resultRefs；这些都需要在 L6.3/L6.4 补真实接缝。
- 首版单写入者、无独立发布、无完整事件回放；范围以实际验证配置为准。

## Deferred Decisions

以下事项不在 L6.0-A 决定，必须在对应批次用真实实现和证据固定：

| 事项 | 归属 |
|---|---|
| content hash 的规范化、字段排序和摘要算法 | L6.1 |
| Registry 存储格式、分页、恢复和原子写入方案 | L6.1 |
| IR 的完整 JSON Schema、验证器版本和错误码 | L6.3 |
| `range` 版本比较器、version scheme 和可信比较规则 | 后续版本需求 |
| 额外 contracts/protocol/adapter-api 包 | 真实跨包冲突出现时 |
| `events.sourcesForSession` 或等价绑定工厂的具体签名 | L6.4 |
| L4 解释器、Port、预算计数和恢复合同的实现 | L6.4 |
| compute 研究通道的绑定细节 | L6.4/后续 |
| P7 详情投影中承载 base/derived 的具体字段 | L6.2 |
| 稳定执行桥/管理工具的确切工具名和 Schema | L6.2/L6.4 |
| 派生合并的相似度/整理策略 | L6.5 |
| 构建产物、独立发布和版本流水线 | 后续独立阶段 |

## Validation Plan

| 批次 | 验证内容 | 目标证据等级 |
|---|---|---|
| L6.0-A | 基线、接口差异、ADR、台账和文档一致性 | E0 |
| L6.0-B | 根 workspace、两个包 exports、源码解析、无反向导入 | E0/E1 |
| L6.0-C | 根 lock、干净 `npm ci`、工具链版本与旧 lock 迁移 | E1 |
| L6.0-D | `SkillKind`/`SkillRef`/`matchGameVersion`、V01--V14、类型检查、覆盖率 | E1 |
| L6.0-E | 独立/同仓消费者、Core 回归、示例消费 | E1/E2 |
| L6.0-F | 项目要求的 Review、问题关闭和提交事实 | --- |
| L6.1 | 精确读取、不可变内容、发布事务、顺序进程恢复 | E1/E3 |
| L6.2 | Provider 投影、版本过滤、按需读取、无草稿泄漏 | E2 |
| L6.3 | IR 验证、依赖闭包、固定描述、权限/预算需求 | E2 |
| L6.4 | P6/L4 执行、Notice 结果读取、双向事件接线、通道隔离 | E2/E3 |
| L6.5 | 候选创建/验证/试用/发布/合并/弃用 | E2/E3 |
| L6.6 | 真实/受控 Adapter、恢复、缺口、冻结验收 | E3/E4 |

每个批次的真实执行状态、命令、exit code 和证据位置以唯一台账
`docs/tasks/l6-capability-system.md` 为准；本表不维护第二份状态。
A6 两轴 Review 已通过；D/E 已完成并 Review；F 最终 Review 已完成并
PASS；L6.0 为 Complete；L6.1--L6.6 仍为 Not Run。

阶段 A 只能产生 E0 证据。文档阅读、静态搜索或类型定义核对不能描述为
运行行为已经通过；Fake Port 返回 running/completed 不能证明 L4/Adapter
接入完成；真实模型行为（E5）与真实游戏领域表现（E4，按 L6 指南定义）
需要各自证据，不能用机制测试互相冒充。

## Decision Tracking

以下两张表分别追踪专项手册和总指南的两套决策编号；它们是独立的可
审计索引，不建立两套实现。同一主题在不同编号体系下可能对应相邻或
重叠的行，ADR 落点是同一个设计决定。

### 专项手册 D01--D14

| 决策 | 主题 | ADR 落点 | 核心语义 | 后续批次 |
|---|---|---|---|---|
| D01 | 依赖方向 | Decision 1 | capabilities 不依赖 Core；Provider/工具/P6 转换归 Core；L4 消费轻量合同 | L6.0-B；L6.2/L6.4 |
| D02 | 身份和版本 | Decision 2.3/2.4 | package、Skill、candidate revision、content hash、IR/schema、游戏版本、合同、实现、环境修订分开 | L6.1；L6.3/L6.4 |
| D03 | 游戏版本 | Decision 2.3 | exact/one_of；可信 actual version；无法比较不推为兼容 | L6.0-D；L6.3/L6.4 |
| D04 | Skill 分类 | Decision 2.1/2.2 | base/derived；P7 kind/usage 保持自身语义；稳定工具入口 | L6.2；L6.4 |
| D05 | 内容与状态 | Decision 2.4 | 内容/候选修订不可变；发布状态与内容分离；行为/兼容字段参与身份 | L6.1 |
| D06 | 发布 | Decision 2.4/3 | 单写入者首期；原子权威提交；mutationId 幂等；发布证据 | L6.1；L6.5 |
| D07 | IR | Decision 4.1 | 静态调用、有界组合；unknown 独立；不支持任意脚本、动态 latest、递归 | L6.3 |
| D08 | 固定描述 | Decision 4.2 | 输入、环境、grant、预算分离；固定根、传递依赖、基础合同/实现 | L6.3；L6.4 |
| D09 | 描述与实现 | Decision 4.2/4.3 | 描述进 L6，实际绑定进 L4；可信接线核对身份 | L6.3/L6.4 |
| D10 | 授权与预算 | Decision 5 | 入口、具体依赖、动态执行分层；子调用共享累计预算 | L6.3/L6.4 |
| D11 | 通道 | Decision 5.4 | 游戏执行/试用走 game P6；研究计算走 compute；工具名与 Skill 身份分开 | L6.4 |
| D12 | 结果证据 | Decision 6.4 | 受理、程序终态、世界效果、目标完成、学会方法分别表达 | L6.4/L6.5 |
| D13 | Adapter 事件 | Decision 6.3/7 | 原始事件不依赖 Session/Run；Core 组合层绑定并接线；L6 不做事实中转 | L6.4/L6.6 |
| D14 | 恢复 | Decision 8 | L6 管资产，L4 管运行，P6 管交接；恢复查原 executionId；unknown 不等于失败 | L6.4/L6.6 |

### 总指南 D01--D20

| 决策 | 主题 | ADR 落点 | 核心语义 | 后续批次 |
|---|---|---|---|---|
| D01 | 能力模型 | Decision 1/2 | 统一发现/读取/调用；L6 独立管理 Skill 定义 | L6.2；L6.0-D |
| D02 | Skill 分类 | Decision 2.1/2.2 | base/derived；Guide 为资料；来源/后端独立；P7 tool 投影真实映射 | L6.2 |
| D03 | 执行表示 | Decision 4.1/4.3 | 基础绑定可信实现；派生首版版本化 IR；L4 解释 | L6.3/L6.4 |
| D04 | 版本身份 | Decision 2.3/2.4 | 不可变内容 + 外层发布/注册版本；摘要范围和依赖变化产生新身份 | L6.1 |
| D05 | 注册/发布状态 | Decision 2.4/3 | 基础可信注册；派生候选/发布分离；revision + mutationId | L6.1/L6.5 |
| D06 | 入口 | Decision 2.2/5.4 | 少量稳定管理/执行桥；两类 Skill 共用；P6 capability 恢复映射 | L6.2/L6.4 |
| D07 | 授权 | Decision 5 | P2 入口 + L6 实际需求 + L4 动态约束 | L6.3/L6.4 |
| D08 | 预算 | Decision 5.3 | 全局预算向下收窄；L4 计数；严格效果预算预检 | L6.3/L6.4 |
| D09 | 证据 | Decision 6.2/6.4 | executionId 关联精确内容和实际环境；快速/异步证据可读 | L6.4 |
| D10 | 恢复 | Decision 8 | 单写入者本地持久化 + 原执行对账；未知处理 | L6.1/L6.6 |
| D11 | 集成 | Decision 4.3/6/Validation | 小场景贯通两类 Skill；尽早真实 Adapter；E4 门槛 | L6.4/L6.6 |
| D12 | 测试与交付 | Validation Plan | 集中场景 + 两个闭环 + 双向接入；复用接缝 | L6.6 |
| D13 | 游戏选择域 | Decision 2.3 | namespace/发行体系 + gameVersionRequirement + 可信 actual version | L6.3/L6.4 |
| D14 | 游戏版本匹配 | Decision 2.3 | exact/one_of；range 只用明确 versionScheme 的可信比较器；诊断不推断兼容 | L6.0-D；L6.3 |
| D15 | 兼容与环境固定 | Decision 4.2/8；Existing Constraints | 根和全部依赖逐项校验；L4 接纳复核；实现固定；升级失效/重新接纳 | L6.3/L6.4 |
| D16 | 派生合并与整理 | Decision 2.4/3 | 多源 lineage + 新候选 + 重新验证/试用；旧内容按引用保留 | L6.5 |
| D17 | 基础维护责任 | Decision 2.4/3 | 提供方注册/升级/停用；不走 Agent 学习淘汰；防伪造 base | L6.1/L6.5 |
| D18 | Adapter 双向合同 | Decision 1/6/7 | 框架协议 + Adapter 实现 + 组合层接线；L4 在环境中运行 | L6.4 |
| D19 | 两类回流与订阅 | Decision 6/7 | 执行经 P6；环境事件独立持续接 L4/L7；binding/sourceEpoch；关闭所有权 | L6.4/L6.6 |
| D20 | 事件事实与交付边界 | Decision 6/7 | 来源身份/顺序、关联引用、有界队列、显式 gap、分别唤醒 | L6.4/L6.6 |

## Status, Review and Evidence

- 状态保持 `Proposed`，等待架构负责人接受/合入决定；F 不擅自改为
  `Accepted`。
- A6、D/E 与 F 已按 `AGENTS.md` 实际执行 `code-review`，适用的
  `codebase-design` 已执行；结果以唯一台账为准。F 已完成，L6.0 为
  Complete；ADR 状态仍为 `Proposed`，接受决定归架构负责人。
- B/C 已建立 workspace、`packages/capabilities` 与根 lock；D 已实现
  最小公共合同；E 已验证仓库外隔离消费者与同仓消费者。L6.1--L6.6
  仍未实现。
- 本 ADR 不创建 Registry、Resolver、Provider、L4 或事件源；这些仍
  属于后续批次。
- D/E 证据为 E1/E2；真实 Adapter、真实游戏和真实模型行为仍为
  Not Run。

## References

- `docs/tasks/l6-capability-system.md`（唯一进度台账；A1/A2 证据）
- `docs/adr/0008-execution-runtime-p6.md`
- `docs/adr/0009-external-cognitive-resources-p7.md`
- `docs/adr/0011-mind-runtime-composition.md`
- `docs/adr/0012-mind-runtime-lifecycle.md`
- `docs/adr/0013-system-tool-package-disclosure.md`
- `docs/adr/0018-context-lifecycle-closure.md`
- `packages/core/src/extensions/types.ts`
- `packages/core/src/extensions/validation.ts`
- `packages/core/src/execution/types.ts`
- `packages/core/src/execution/tool-handler.ts`
- `packages/core/src/execution/journal.ts`
- `packages/core/src/tools/types.ts`
- `packages/core/src/tools/dispatcher.ts`
- `packages/core/src/tool-packages/types.ts`
- `packages/core/src/events/types.ts`
- `packages/capabilities/src/contracts/index.ts`
- `packages/capabilities/test/contracts.test.ts`
- `scripts/verify-capabilities-package.mjs`
- `packages/core/src/events/ingress.ts`
- `packages/core/src/events/queue.ts`
- `packages/core/src/events/observation.ts`
- `packages/core/src/runtime/types.ts`
- `packages/core/src/runtime/runtime.ts`
- `packages/core/src/session/session-manager.ts`
- `docs/runtime/mind-runtime.md`

# ADR 0032 — Skill Input Contract Constraints

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（D1 已批准，2026-11-21） |
| 日期 | 2026-11-21 |
| 批次 | β（K1） |
| 唯一台账 | `docs/tasks/framework-integration/action-contract-and-continuity-root-cause.md` |
| 相关 ADR | 0019 Capabilities Package 与执行边界；0008 P6 Execution Runtime |

## Context

L6 的结构契约 `SkillDataSchema` 只表达 `string | number | boolean | null`、
数组、对象、可选字段和数组上限。真正决定一次调用是否合法的枚举、整数要求、
单位和数值范围写在 Adapter 的命令式读取器里，只在 P6 接纳之后的 Adapter
`invoke()` 中校验。

b19 会话的证据：210 次执行中 57 次在接纳后被 Adapter 以 `invalid_input`
拒绝，其中方向枚举 21 次、`block.excavate.mode` 11 次、`look` 弧度 8 次、
到达方式枚举 4 次、整数坐标 4 次、超时范围 3 次、目标类型 2 次、`maxDrop`
1 次。Agent 读到的契约只写 `direction: string`、`pitch: number`。一次参数
笔误要消耗一整轮 Turn。

同一份输入因此有两个校验源，且 Agent 只能看到较宽松的那个。约束是事实，
必须与校验同源。

## Decision

### 1. 契约 DSL 增加可选语义字段

`SkillDataSchema` 的标量分支增加全部可选字段：

- `enum`：允许的原始值列表，元素类型必须与 `type` 一致；不得重复；上限 64。
- `integer`：仅 `number` 分支；为 true 时数值必须是整数。
- `minimum` / `maximum`：仅 `number` 分支；有限数，且 `minimum <= maximum`。
- `unit`：仅 `number` 分支；有界非空字符串，例如 `rad`、`block`、`ms`。
- `description`：任何分支；有界短句，只写事实。

数组与对象分支只接受 `description`。嵌套约束由字段自身的 schema 承载，不引入
点路径或索引路径的额外语法。

旧契约不含这些字段时全部保持有效；新字段都是可选的，不改变读取边界。

### 2. 校验与投影同源

- 契约读取（`readContractDefinition`）验证约束自身合法，不合法时整份契约
  `validation_unavailable`，不降级为宽松契约。
- `validateDataValue` 在 L6 解析、且 P6 接纳之前校验具体输入：枚举成员、
  整数、上下界。失败返回字段路径和 `contract_mismatch`，不分配执行 ID。
- `assertSchemaAssignable` 与 `expressionSchema` 在派生技能数据流中保持约束：
  字面量得到精确的类型、枚举、整数性和边界；目标契约的约束必须能被实际
  值证明。
- `describeDataSchema` 与 `describeSignature` 从同一 schema 渲染约束，不另
  写规则文本。

### 3. Adapter 侧迁移

Adapter 把读取器中的规则迁入受信任的契约资产，读取器保留为纵深防御，并补
契约与读取器的一致性测试：对每个模板，用契约边界值和越界值驱动读取器，
断言两者判断一致。Adapter 的 `inputConstraints` 自由文本在 K1 落地后移除。

一致性测试和资产迁移在 Adapter 仓库完成；Ludens 侧的 DSL、校验和投影先
落地，旧资产继续有效。

### 4. 边界

- 约束只描述字段值本身，不表达跨字段依赖、世界状态或目标选择。
- 约束不授予执行权限，不替代 grant、effect 预算或 Adapter 的副作用前复核。
- 派生技能可以收紧约束；不能放宽。放宽需要新的可信来源或新的契约版本。
- 系统不根据约束自动选择技能、补全参数或替 Agent 重试。

## Alternatives

- **只扩展投影文本**（K1′）：能立即披露 Adapter 已有约束，但文本与读取器
  会继续漂移，且文本不可校验。作为过渡方案保留到 K1 落地。
- **在 Adapter 读取器里生成契约**：会让 Adapter 成为约束的唯一权威，L6
  仍无法在校验前披露；否决。
- **点路径约束**：需要解析嵌套对象和数组索引，且会与结构 schema 产生第二
  套寻址语法；否决，嵌套字段直接携带约束。

## Consequences

- 旧契约与旧 Adapter 资产无需修改即可继续读取。
- 派生技能发布时，目标契约的约束会成为可证明性要求；不能证明的调用在发布
  或解析阶段失败，而不是在游戏里失败。
- 契约资产的体积增加；列表签名必须有长度上限，详细约束按需读取。
- Adapter 在迁移完成前仍可能拒绝契约无法表达的输入；这类失败保留原有
  `invalid_input` 语义，并继续作为 Adapter 事实报告。

## Validation

- `packages/capabilities/test/contract-dataflow.test.ts`：约束解析、越界、
  枚举、整数、范围、分配性与字面量推导。
- `packages/core/test/extensions/capability-provider.test.ts`：输入契约投影
  与签名渲染。
- 解析层集成：越界输入在 `skill__execute` 同步返回字段级原因，不产生执行 ID。
- Adapter 仓库：契约资产与读取器一致性测试（迁移批次）。

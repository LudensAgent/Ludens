# KA2 — 按需输入契约读取证据

- 日期：2026-11-21（Asia/Shanghai）
- 范围：A-2 / A-3 的结构契约读取路径
- 资产：安装包 `@ludens/minecraft-adapter@0.1.0` 的 `assets/skills/base/*.skill.json` 与 `assets/contracts/minecraft-java-1.20.1/*.input.contract.json`
- 结论：**PASS（结构契约部分）**；Adapter 语义约束仍为未覆盖项

## 1. 方法

1. 从安装包读取 `move-step`、`block-mine`、`walk-waypoints` 的 base skill 定义与对应输入契约 JSON。
2. 用 `withContentHash` 从真实定义计算 exact `SkillRef`，构造只读 `SkillDiscovery`，再经 `createSkillCapabilityProvider` 和 `createResourceService().read` 以 `section: "inputContract"` 读取。
3. 用同一 `ContractDefinition.input` 调用 `validateDataValue`：来自投影的合法输入必须通过，非法输入必须在预期字段路径失败。
4. 未启动 Minecraft、未连接 Session、未发起模型调用。脚本为一次性离线验证，不随本批提交。

## 2. 结果

| 技能 | 投影中确认的结构 | 合法输入 | 非法输入路径 |
|---|---|---|---|
| `move.step` | `direction`、`distance`（必填），`maxDurationMs`、`timeoutMs`（可选） | `{direction:"north",distance:4}` 通过 | `{bearing:0,...}` → `inputs.bearing` |
| `block.mine` | `position.{x,y,z}`（必填），`tool.{item,inventorySlot}`（`tool` 可选，`inventorySlot` 可选） | `{position:{x:1,y:2,z:3}}` 通过 | `{cell:{...}}` → `inputs.cell` |
| `walk.waypoints` | `waypoints`: `array<object>`，`maxItems 16`，元素 `{x,y,z}`（必填） | `{waypoints:[{x:1,y:2,z:3}]}` 通过 | 17 项 → `inputs.waypoints` |

投影同时输出 `Constraint source: trusted skill input contract`，并逐层标记 `additional fields: rejected`。

## 3. 未覆盖与归属

- 八方位枚举和 0.25–8 格距离范围来自 Adapter 的 `projectMinecraftBaseManualDescriptor()` 操作手册。安装包的 `assets/knowledge` 目前只有游戏机制文档，没有这些操作手册；`SkillDataSchema` 也不表达枚举或范围。Core 没有硬编码这些游戏规则，因此本批不声称已覆盖 Adapter 语义约束。
- 接入路径依赖 F2 安装管线把操作手册写入知识资产，或在契约资产中增加可校验的约束标注。该项保持未完成，后续单独确认方案。

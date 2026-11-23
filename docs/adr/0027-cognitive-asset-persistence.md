# ADR 0027 --- Cognitive Asset Storage Port 与本地文件后端候选

| 项目 | 内容 |
|---|---|
| 状态 | Accepted（B6 review PASS；生产部署验收 Deferred） |
| 日期 | 2026-11-18 |
| 批次 | L5.5 V3-B6 |
| 基线 | `dev/cognitive-resources` @ `8e45ea7` |
| 唯一台账 | `docs/tasks/l5-cognitive-resources.md` |
| 相关 ADR | 0026 通用认知核心架构；0021 Memory SQLite；0022 Knowledge SQLite；0023 World SQLite |

## Context

`CognitiveAssetStore` 是内存实现。Project、Blueprint、Plan、ConstructionPlan、
DesignStudy、Assessment 与 PlanAttempt 需要跨进程重启保留，且必须保留 exact
ref、append-only revision chain、project scope 隔离和 optimistic revision 语义。
B6 要求完成存储方案决策，并允许在真实生产环境不可用时提供 Storage Port、ADR、
兼容测试与可运行候选实现，但必须将生产部署标为 Deferred。

约束：

- 不复制 Memory/Knowledge/World 的内部 schema，也不因它们使用 SQLite 就强制
  认知资产使用同一 schema。
- 不能把“进程内存中的对象”当作已持久化证据。
- 损坏文件必须 fail closed，不能恢复成空数据后继续写入。
- 并发写入必须显式冲突，不能 last-write-wins 覆盖新 revision。

## Decision

### 1. 独立 Storage Port

新增 `@ludens/cognitive-resources/cognition/storage` 公共入口（实际由
`cognition/index.ts` 再导出）：

```ts
interface CognitiveAssetStorage {
  readonly providerId: string;
  load(): { snapshot: CognitiveAssetSnapshot; generation: number } | undefined;
  save(
    snapshot: CognitiveAssetSnapshot,
    options: { expectedGeneration: number },
  ): number;
}
```

- `load()` 只返回最后一次完整写入；不存在时返回 `undefined`，由调用方显式打开
  空 store（generation 0），不得声称已恢复历史数据。
- `save()` 使用 compare-and-swap：`expectedGeneration` 不匹配时返回
  `storage_error`（retryable），不覆盖新数据。
- `openCognitiveAssetStore` / `saveCognitiveAssetStore` 负责 store 与 storage
  组合；store 仍是唯一资产语义实现。

### 2. 快照格式

持久化单位是 `CognitiveAssetStore.snapshot()`，不是各资产类型的第二套 schema：

```text
{ version: 1, generation: N, providerId, savedAt, snapshot }
snapshot = { version: 1, providerId, snapshots: [{ ref, asset, storedAt }] }
```

- `ref` 保留 provider/type/id/opaque revision/contentHash。
- `asset` 由既有 asset parser 深度校验（项目、蓝图、计划、施工计划、评估等）。
- project scope 不可变性由 store restore 再次验证。

### 2.1 资产持久化边界

| 记录 | 持久化归属 |
|---|---|
| Project / Plan / Design / Blueprint / ConstructionPlan / Assessment / PlanAttempt | `CognitiveAssetStore` snapshot |
| StockPolicy / BehavioralTrait | `CognitiveAssetStore`（long-lived revision assets） |
| EconomicExperience | L5.1 `MemoryWriteInput`，不写入 asset store |
| PersonalProjectCandidate | L7 决策候选，调用方持有，不入 asset store |
| FacilityIdentity / Structure / History / FaultDiagnosis / Improvement | 调用方领域记录；重要历史写 Memory；当前未加入 store asset types（见 ADR 0026 §2.11） |

因此重启后必须恢复的是 store asset snapshot；Memory 通过 L5.1 后端恢复；
facility/fault/improvement 记录在其资产合同明确前不声称已持久化。

StockPolicy 与 BehavioralTrait 当前没有 `ownerScope`/projectId 字段，只能通过
trusted global view 读取；project/agent/world/session/adapter scope 下不可见。
这是显式的当前归属，不是静默丢弃。若未来需要项目级归属，必须先增加 scope
字段、parser 与迁移，不能在存储层猜测。

### 3. 本地文件后端候选

`createJsonFileCognitiveAssetStorage`：

- 单进程、单文件 JSON；写入同目录临时文件后 `rename`，崩溃时保留旧代或新代，
  不产生部分文档。
- 读取时严格校验 version/provider/generation/savedAt/snapshot；JSON 损坏或
  version/provider 不匹配为 `storage_error`，未知/畸形字段按共享 parser
  fail closed（`invalid_input`），二者都不会回退为空或静默忽略。
- 默认单快照上限 5,000,000 字符，超限拒绝写入。
- 不提供多进程锁；多进程部署必须换后端或加外层锁（Deferred）。

### 4. 生产后端

本阶段不实现生产数据库后端。SQLite/服务端后端、迁移、备份、清理、分页导出的
生产验收全部标记 **Deferred**。任何“长期持久化已生产就绪”的表述都不成立。

## Alternatives

- **复用 Memory SQLite**：否决。Memory 的幂等/检索 schema 与资产 revision chain
  不同，强行复用会泄漏内部 schema。
- **复用 Knowledge/World SQLite**：否决。所有权与查询语义不同。
- **仅保留内存 store**：否决。重启后资产丢失，不能满足长期 Project/Plan。
- **直接引入外部数据库**：本阶段无真实运行环境与迁移需求，延期。
- **多文件一资产一文件**：否决。难以保持一次性 snapshot 原子性与 exact ref 恢复。

## Consequences

- 组合层需要显式保存与恢复；store 写入不会隐式落盘。
- 单文件候选适合本地测试、单进程演示与合同验证；并发/容量/崩溃恢复只在测试
  覆盖范围内声明。
- 损坏或版本不兼容时 fail closed，调用方可选择显式重建，而不是被静默清空。
- 生产部署、迁移工具、备份与容量清理仍需后续 ADR。

## Validation

- 内存与文件后端 roundtrip：project/blueprint/construction plan exact ref 保留。
- 重新打开文件后 generation 与资产可恢复；陈旧 generation 被拒绝。
- 非 JSON、未知 version、provider 不匹配、超限快照均 fail closed。
- 不存在的文件打开为 generation 0 空 store，并明确未恢复任何资产。
- 相关测试：`packages/cognitive-resources/test/cognition-storage.test.ts`。

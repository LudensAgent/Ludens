# Skill 执行失败率统计设计方案（只读观测）

> 状态：**提案记录（未实现）**  
> 日期：2026-11-24  
> 适用范围：`@ludens/execution`、`@ludens/control-plane`、`@ludens/console`

## 1. 目标与边界

为操作员在 Ludens 控制台提供**按 Skill 粒度的执行失败率、状态分布与高频失败原因统计**，便于快速定位高失败率技能与适配器瓶颈。

### 架构层级与自主性约束
- **所属层级**：Shared Infrastructure / Execution Observability（只读观测投影）。
- **性质**：纯事实聚合（Facts only），**不提供策略，不介入 Agent 自主决策**。
- **硬约束**：
  - 不修改提示词、不自动禁用/退役 Skill、不触发重试或替代策略、不写入 Workspace/Registry/MaterialStore。
  - 100% 游戏无关（Game-Agnostic）：完全基于 L4 通用 `ExecutionMaterial` 契约聚合，不引用任何具体游戏名称、错误码硬编码或适配器私有字段。
  - 遵循证据原则：严格区分 `completed`、`failed`、`rejected`、`unknown`、`cancelled`，不把 `unknown` 伪装成成功或确认失败，不把未终态（`queued` / `running`）混入已决统计。

---

## 2. 数据来源与统计口径

### 2.1 权威数据源
持久化 L4 执行材料 `stores.materialStore`（磁盘路径 `<dataDir>/deployment/materials/mat_*.json`）。

每条 `ExecutionMaterial` 已包含：
- `sessionId`：所属 `coreSessionId`（单次运行生命周期）。
- `description.authorization.grantRef`：格式为 `session:<sessionKey>`，天然跨重启关联同一个逻辑 Session 的全部运行历史。
- `report.root`、`report.status`、`report.error`、`report.startedAt`、`report.endedAt`。
- `report.calls`：实际执行到的 Skill 调用记录（含 `path`、`ref { namespace, skillId, version, contentHash }`、`kind: "base" | "derived"`、`status`、`observedAt`）。
- `program.calls[path].error?.code`：L4 标准错误码（例如适配器返回的 `blocked`、`target_not_visible`、`body_in_target`、`effect_unconfirmed` 等）。

### 2.2 调用拆解规则
1. **单次基础技能（`skill__execute`）**：统计 `report.calls` 中的对应调用项。
2. **序列技能（`skill__sequence`）**：`report.root.namespace === "ludens.sequence"` 是临时合成包装节点，**不计入** Skill 列表；拆解并统计 `report.calls` 中实际执行到的每一步真实 Skill。
3. **派生技能（`derived`）**：
   - 嵌套派生调用来自 `report.calls`（`status === "derived"` 表示该派生调用完成）。
   - 非 `ludens.sequence` 的派生根技能，按 `report.root` 与 `report.status` 额外计入根调用结果（避免派生根技能自身无统计）。
4. **未终态过滤**：`material.report.status` 为 `queued` 或 `running`，以及单条调用状态非终态的，不计入终态失败率分母（可在摘要中按需标注 `inProgressExecutions`）。

### 2.3 状态分桶与失败率公式
按 `(namespace, skillId, version)` 聚合（保留 `kind`）：

| 字段 | 归类规则 | 说明 |
| --- | --- | --- |
| `completed` | `status === "completed" \|\| status === "derived"` | 确认完成 |
| `failed` | `status === "failed"` | 已发起执行但失败 |
| `rejected` | `status === "rejected"` | 前置条件或校验被适配器拒绝 |
| `unknown` | `status === "unknown"` | 效果未确认，**不**计入成功或确认失败 |
| `cancelled` | `status === "cancelled"` | 被取消，不计入失败率分子/分母 |
| `total` | `completed + failed + rejected + unknown + cancelled` | 已结束调用总数 |
| `decided` | `completed + failed + rejected` | 已决调用总数 |
| `failureCount` | `failed + rejected` | 确认失败总数 |
| `failureRate` | `decided > 0 ? failureCount / decided : null` | 失败率（`[0, 1]`）；无已决调用时为 `null` |

> **备选口径（待实施前确认）**：若希望“任何未确认成功的终态”都算入失败率，可在 UI 提供或改为 `(failed + rejected + unknown) / (completed + failed + rejected + unknown)`；默认推荐严格区分 `unknown`，并在表格中独立列示 `未知` 次数。

### 2.4 高频失败原因（`topErrors`）
- 对 `failed` / `rejected` / `unknown` 调用提取错误码：
  - 优先取 `material.program.calls[call.path]?.error?.code`；
  - 若缺省且该调用为导致整次 `report` 失败/未知的末次调用，则回退 `material.report.error?.code`；
  - 仍缺省记为 `"unspecified"`。
- 按次数降序、错误码字典序返回前 N 条（例如默认 Top 5）：`{ code: string; count: number }[]`。

### 2.5 查询范围（`scope`）
- `scope=session`（默认）：按 `grantRef = "session:<sessionKey>"` 汇总该 Session 跨重启的累计统计。
- `scope=current`：按当前 `state.coreSessionId` 仅统计本次运行（无 `coreSessionId` 时返回空统计）。

---

## 3. 分层接口与模块设计

### 3.1 `@ludens/execution`
文件：
- `packages/execution/src/contracts.ts`
- `packages/execution/src/material-store.ts`

在 `ExecutionMaterialStore` 上增加一个最小只读查询接口：
```ts
export interface ExecutionMaterialListFilter {
  readonly sessionId?: string;
  readonly grantRef?: string;
}

export interface ExecutionMaterialStore {
  // ...existing methods
  list(filter?: ExecutionMaterialListFilter): Promise<ExecutionMaterial[]>;
}
```
实现说明：
- 在 `createStoreWithPersistence` 内复用已加载的内存 `materials` Map，经 `withLock` + `ensureLoaded()` 过滤并返回稳定排序（`createdAt` 升序 + `materialRef` 字典序）的防御拷贝，不引入额外磁盘扫描。

### 3.2 `@ludens/control-plane`
文件：
- 新增 `packages/control-plane/src/skill-stats.ts`（纯函数聚合模块）
- 更新 `packages/control-plane/src/api-types.ts`
- 更新 `packages/control-plane/src/session-routes.ts`

新增只读路由：
- `GET /api/v1/sessions/:sessionKey/skill-stats?scope=session|current`
  - 非法 `scope` 返回 `400 invalid_input`。
  - 未知 `sessionKey` 返回 `404 not_found`。

响应契约（`SkillExecutionStatsView`）：
```ts
export interface SkillErrorCountView {
  readonly code: string;
  readonly count: number;
}

export interface SkillExecutionStatItemView {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly kind: "base" | "derived";
  readonly total: number;
  readonly decided: number;
  readonly completed: number;
  readonly failed: number;
  readonly rejected: number;
  readonly unknown: number;
  readonly cancelled: number;
  readonly failureCount: number;
  readonly failureRate: number | null;
  readonly topErrors: readonly SkillErrorCountView[];
  readonly lastExecutedAt: number | null;
  readonly lastFailedAt: number | null;
}

export interface SkillExecutionStatsView {
  readonly scope: "session" | "current";
  readonly sessionKey: string;
  readonly coreSessionId: string | null;
  readonly executionCount: number;
  readonly summary: {
    readonly total: number;
    readonly decided: number;
    readonly completed: number;
    readonly failed: number;
    readonly rejected: number;
    readonly unknown: number;
    readonly cancelled: number;
    readonly failureCount: number;
    readonly failureRate: number | null;
  };
  readonly items: readonly SkillExecutionStatItemView[];
}
```

### 3.3 `@ludens/console`
文件：
- `apps/console/src/api/client.ts`：新增 `getSkillStats(sessionKey, { scope })`
- `apps/console/src/api/validate.ts`：新增 `parseSkillExecutionStats`
- `apps/console/src/pages/sessions.tsx`（及对应样式 `sessions.module.css`）：
  1. **Session → 「技能」Tab**：
     - 顶部增加统计摘要栏：总调用数、总体失败率、成功 / 失败 / 拒绝 / 未知 / 取消计数，以及 `累计 / 当前运行` 范围切换。
     - 技能表格增加列：`调用数`、`失败率`（带颜色分级：`>= 50%` critical、`>= 20%` warning、`< 20%` positive）、`成/败/拒/未知/取消` 明细、`常见失败原因`（Top error codes）。
     - 支持按 **失败率 / 失败数 / 调用数 / 技能名** 排序，以及「仅看有失败记录」快速筛选。
     - 展示时兼顾未调用过的可见 Skill（保留注册/发布信息，统计列显示 `0` / `—`）以及历史调用过但已不在当前列表的 Skill（避免历史失败被隐藏）。
  2. **Session 顶部元信息条（Meta Strip）**：
     - 增加轻量只读徽章（如 `Skill 失败率 62.9% (44/70)`），点击跳转至 `?tab=skills` 查看明细。
     - 遵循既有懒加载/防卡顿策略，仅在打开 Session 详情或点击刷新时拉取，不阻塞首屏渲染。

---

## 4. 测试 Seam 与验证计划

实施时按以下 3 个 seam 采用表驱动测试（TDD）：

1. **Seam 1：`ExecutionMaterialStore.list()`（`packages/execution/test/`）**
   - **覆盖**：按 `grantRef`、`sessionId`、组合条件及无过滤条件查询；空存储；确定性排序；返回结果防御拷贝（修改返回值不污染存储）。
   - **不覆盖**：HTTP 路由与聚合统计逻辑。
2. **Seam 2：`aggregateSkillExecutionStats()` 与 `GET /api/v1/sessions/:sessionKey/skill-stats`（`packages/control-plane/test/`）**
   - **覆盖**：单次 `base` 调用、`skill__sequence` 多步拆解（排除 `ludens.sequence` 包装根）、派生技能根与嵌套调用、全部 5 种终态分桶、未终态记录忽略、`failureRate` 数学边界（含 `decided === 0 -> null`）、`topErrors` 计数与排序（含 `program.calls[path].error.code` 与 `report.error.code` 回退）、`scope=session` vs `scope=current`、非法 `scope` 400、未知 Session 404、只读负向测试（请求不改变 Session/Registry/Material 状态）。
   - **不覆盖**：前端 UI 展示与交互。
3. **Seam 3：Console API 校验器与 `SessionPage` 技能页（`apps/console/test/`）**
   - **覆盖**：`parseSkillExecutionStats` 合法/非法载荷校验；汇总栏与表格渲染；`累计 / 当前运行` 切换；排序与「仅看有失败」筛选；空统计状态；顶部失败率徽章渲染与跳转链接。
   - **不覆盖**：真实文件存储读写。

### 实施时的评审门禁
- 必选：`code-review`（`Standards` + `Spec` 双轴）。
- 条件必选：`codebase-design`（涉及 `ExecutionMaterialStore` 与 Control Plane 公开契约新增）。
- 文档同步：实施完成后同步更新 `docs/extensions/control-plane-api.md`。

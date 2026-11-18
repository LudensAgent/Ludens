# MindRuntime 运行与接入指南

- 版本基线：`dev/mind-runtime`，代码验收提交 `121b24c`（FINAL.5），
  最终冻结记录见 `docs/tasks/mind-runtime-final.md`。
- 适用层：L7 MindRuntime 的机制、公共契约与接入边界。
- 不适用范围：真实模型选择质量、真实 Minecraft 领域表现、实际费用收益。
- 运行环境：Node.js 24（验证版本 v24.14.1），TypeScript 源码直接运行；
  当前包**没有** JavaScript `dist`、`build` 脚本或 npm 发布产物。

本指南描述当前代码实际提供的入口与行为。示例或注释中的“Not Run”、
“Not Measured”表示没有在本版本验证，不是等价于 0 或通过。

### 模块编号

| 编号 | 模块 |
|---|---|
| P3 | Context Engine：确定性上下文组装、选择、预算与验证 |
| P4 | Reasoning：模式、Profile 与预算 |
| P5 | Events/Wakeup：事件、交付与唤醒 |
| P6 | ExecutionRuntime：外部执行接纳、Journal、Notice |
| P7 | ResourceService：受绑定资源访问 |
| P8 | Subagents：显式委派的有界隔离研究 |
| F4 | ToolPackage 渐进披露 |
| F5 | Context State：引用、工作区、提炼、投影、重读 |
| L5 | Knowledge/Memory/WorldModel/Cognitive 资源与分析层 |
| L6 | 游戏行为 Skill/行为层 |
| L7 | MindRuntime：本指南描述的运行时层 |

---

## 1. 最小组合

推荐入口只有：

```ts
import { createMindRuntimeInst } from "@ludens/core/runtime";
import { createInMemorySessionStorage } from "@ludens/core/session";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludens/core/reasoning";
import type { ContextPromptSource } from "@ludens/core/context";
import type { ModelProvider } from "@ludens/core/providers";

// Caller-owned; supply any ModelProvider implementation.
declare const model: ModelProvider;

const prompts: ContextPromptSource = {
  systemPrompt: () => "You are a game agent.",
  runtimeInstructions: () => "",
};
const profiles = buildReasoningProfiles({
  provider: "your-provider",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: DEFAULT_FAST_REASONING_TEMPLATE,
});
const storage = createInMemorySessionStorage();
await storage.init();

const runtime = createMindRuntimeInst({
  model, // caller-owned ModelProvider
  storage, // caller-owned SessionStorage
  prompts,
  profiles,
});

const session = await runtime.createSession({ worldSessionId: "world_1" });
const result = await runtime.run({
  trigger: { type: "user_input", content: "look around" },
});
if (result.status !== "completed") {
  // inspect result.endReason and the Session transcript
}

await runtime.closeSession(session.id);
const cleanup = await runtime.shutdown(); // does not close caller-owned storage
if (cleanup.status !== "completed" || cleanup.pending.length > 0) {
  // Keep storage open while cleanup is pending; inspect cleanup.failed/pending.
  throw new Error("shutdown did not complete");
}
await storage.close();
```

没有 Adapter、资源 Provider、外部执行或 F5 配置时，Runtime 不会自动查询资源、
创建 Reader/工作区、发起研究或启动行为执行。

`storage`、`model`、`prompts`、`profiles` 和 Adapter/Port 都由调用方创建；
Runtime 不关闭它们。`createInMemorySessionStorage()` 只支持同进程使用。

---

## 2. 配置组合 A0–A4

A0–A4 是文档/测试标签，不是新的 Runtime 选项。

| 标签 | 组合 | 主要验证 |
|---|---|---|
| A0 最小默认 | `model`、`storage`、`prompts`、`profiles`；无 Adapter；工具模式默认 `all`；F5 关闭 | 普通会话、工具/结果配对、无隐式认知/资源/研究 |
| A1 渐进资源 | `toolPackages.mode: "progressive"` + `createReferenceToolPackages()` + P7 Provider | discover/load/query/read；下一次 Model Call 生效；无 Provider 时明确 unavailable |
| A2 信息生命周期 | A1 + `contextState`（workspace/projection） + 显式工具授权 | 引用、逐页读取、候选提交、发布、投影、重读 |
| A3 外部执行 | A2 + `execution.journal/port/tools` | P6 接纳、Notice、同一工作区的后续 Run、权限拒绝 |
| A4 可恢复组合 | A3 + 文件 Session/Journal/Wakeup/Workspace 后端 | 顺序进程重启；不等于 Mode C |
| P8 条件配置 | 显式 `subagents` + `resolveWork` + 预算/授权 | 隔离研究；未配置时不可用，不隐式创建 |

### 2.1 参考包

```ts
import { createReferenceToolPackages } from "@ludens/core/tool-packages";

toolPackages: {
  mode: "progressive",
  packages: createReferenceToolPackages(),
  preloadedPackageIds: ["context-management"],
  limits: { maxSchemaTokens: 24_000 }, // 参考组合的显式 schema 守卫
}
```

`maxSchemaTokens: 24_000` 是参考示例的选择，不是全局默认。提高 schema 守卫
不等于提高 P3 的 `maxInputTokens`；两者都要满足。

`context-management` 包只在 `contextState.workspace` 启用时注册；未启用
workspace 时不要 preload 它。

---

## 3. 公开 API 与返回值

| 方法 | 语义 |
|---|---|
| `createSession({ worldSessionId, adapterId? })` | 创建一个 Session；Runtime 同时只组合一个活动 Session。失败时清理已创建资源 |
| `restoreSession(sessionId)` | 从 storage 恢复；返回 `ready`、`recovery.stages`、`issues`、执行/唤醒恢复报告；不重跑已接纳执行 |
| `run({ sessionId?, trigger, focus?, signals?, signal? })` | 启动一次 Run；用户输入由 Runtime 写入 Turn，调用方不要重复 append |
| `publishEvent({ event } \| { signal })` | 可信事件/信号接入；接收、交付、唤醒与目标完成是不同事实 |
| `processPendingEvents(sessionId)` | 处理 Run 期间被 P5 延迟保留的事件；复用同一 policy/Wakeup Port，不直接创建 Run |
| `getPendingEventCount(sessionId)` | 只读 P5 队列深度；不代表已交付或已唤醒 |
| `interruptRun(sessionId, runId, reason)` | 通过 P1 interrupt port 中止一个活动 Run；终态仍由 Run 结果表达 |
| `setNextRunMode(sessionId, mode, reason?)` | 操作员显式选择下一次 Run 的模式；当前 Run 不变，并清除待处理的 Agent/Event 建议 |
| `deliverPendingNotices(sessionId)` | 触发 P5 交付；返回 observed 数量，不代表 Agent 完成目标 |
| `getSessionStatus(sessionId)` | 只读状态；区分 `not_loaded`、持久化状态、活动 Run、open execution |
| `suspendSession(sessionId)` | 停止事件接入并保留数据；不等于目标完成；不取消外部执行 |
| `closeSession(sessionId)` | Close Guard 通过后关闭；不静默取消外部执行，不删除 Transcript |
| `shutdown(options?)` | 停止接纳、按 `runPolicy` 等待/取消本地 Run、结构化清理报告；可重试 |

`run` 返回 `AgentRunResult` + `turnId`。`status` 表示 Run 终态，
`endReason` 说明结束原因（`final_response`、`external_handoff`、
`budget_exhausted`、`interrupted`、`provider_error`、`tool_protocol_error` 等）。
成功的函数返回不等于游戏目标完成。

`restoreSession` 返回 `ready` 与 `recovery.stages`；只有所有 stage 为
`completed` 或 `skipped` 时 `ready` 才为 true。`partial`/`blocked` 必须在
`issues` 中解释。

`shutdown` 返回 `CleanupReport`：

```ts
interface CleanupReport {
  status: "completed" | "completed_with_errors" | "timed_out";
  startedAt: number;
  completedAt?: number;
  deadlineAt?: number;
  completed: CleanupItem[];
  failed: CleanupFailure[];
  pending: CleanupItem[];
  activeRuns: RunId[];
  activeExecutions: string[];
  pendingNotices: string[];
  retryable: boolean;
}
```

---

## 4. 权限、绑定与所有权

### 4.1 授权矩阵

| 操作 | 授权边界 |
|---|---|
| `system_tools__discover/read/load/unload` | 仅内置身份与当前绑定 Session；调用方策略存在时由调用方决定 |
| `resource__query/read`、`capability__list` | 绑定的 Provider/Session/principal/world 范围；只读不代表免费 |
| `context__workspace/commit` | 真实 `sideEffect: "session"`；必须显式授权 |
| 行为工具 / P6 start | 必须真实注册、已披露、获授权；名称/描述不授予执行权 |
| P8 research/cancel | 既有委派授权、预算与固定 compute binding |

会话 ID、principal、world 绑定和授权范围来自可信组合与 `ToolCallContext`，
不能从模型参数恢复。示例/测试中的 allow-all 只用于隔离机制测试，不应作为
生产默认。

### 4.2 owned / borrowed

| 资源 | 所有权 | 关闭责任 |
|---|---|---|
| `SessionStorage` | 调用方 | 调用方 `init/close`；Runtime 不关闭 |
| `ExecutionJournal`、`execution.port` | 调用方 | 调用方创建/对账；Runtime 只读写 |
| `WakeupDeliveryStore` | 调用方或 Runtime-owned 内存默认 | 持久化后端由调用方关闭 |
| `WorkingContextStore` / persistence | 调用方（注入 store）或 Runtime-owned 内存 | 持久化后端由调用方关闭 |
| `ModelProvider`、资源 Provider、Adapter 对象 | 调用方 | Runtime 调用 Adapter 生命周期 hook，但不拥有底层连接 |
| 事件来源/订阅 | 调用方 source | Runtime 订阅并停止订阅 |
| Hooks / Metrics | 调用方或 Runtime-owned（`hookOptions`/`metricsOptions`） | 自建实例由 Runtime 释放 |
| Registry/Dispatcher/ContextEngine/ReasoningModeManager/ingress/AgentLoop | Runtime | `shutdown()` 释放 |

Adapter 是调用方提供的对象，但 Runtime 仍可能按契约调用其 `shutdown` hook。
borrowed 不等于永不调用 hook；必须区分对象生命周期与底层连接所有权。

---

## 5. 事件与外部执行

- `publishEvent` 只接受已经可信绑定的事件/信号；不会被模型文本伪装成事件。
- 事件接收、交付、唤醒和 Agent 目标完成分别表达。`deliverPendingNotices`
  返回 observed 数量，不创建第二个决策循环。
- Run 活动期间的 deferred 事件保留在 P5 队列；Run 结束后由调用方调用
  `processPendingEvents`。它仍经过同一 policy 与 Wakeup Port，不是第二个
  scheduler；`getPendingEventCount` 只读报告队列深度。
- `events.onWakeupRunAccepted` / `onWakeupRunFinished` 只观察 Core 接受的
  Wakeup Run。Accepted 观察者不阻塞 Session lock：Core 发起观察后立即允许
  Wakeup 返回，观察者若回调同一 Session 会等待锁而不是死锁。观察者异常进入
  `events.onError`，不改变 Run 结果。用户提交的 Run 不走这两个回调；
  `interruptRun` 复用同一 P1 interrupt port。
- 外部执行由调用方提供的 `ExecutionJournal` + `ExecutionPort` 和已注册、
  已披露、已授权的行为工具启动。
- P6 `start` 返回 running 时，Run 通常以 `external_handoff` 结束；这不代表
  行为完成。终态通过 Port 事件 → ReceiptBarrier/NoticeBridge/P5 → 新 Run。
- 重复终态事件在明确 drain 边界后不得新增 Run、ModelRequest、workspace
  revision 或 execution start。
- 关闭 Session 时，未解决的外部执行会让 Close Guard 返回 `session_busy`；
  Runtime 不会擅自取消或伪造完成。

---

## 6. 工具渐进披露（F4）

```ts
toolPackages: {
  mode: "progressive",
  packages: createReferenceToolPackages(),
  residentToolNames: ["adapter__look"],
  preloadedPackageIds: ["context-management"],
}
```

- `discover` 发现包，`load` 只影响**下一次** Model Call 的工具视图。
- 当前 Model Call 的工具快照固定；同批次刚加载的工具不能在本批次使用。
- 加载包、看到描述、Provider 说“可用”都不等于 Dispatcher 已授权。
- 默认 `maxVisibleTools: 32`、`maxActivePackages: 8`、
  `maxSchemaTokens: 8_000`、`maxGuidanceTokens: 1_200`、
  `maxQuickGuideChars: 4_000`。load 按当前 Run Profile 的最终固定内容准入。
- 没有资源 Provider 时，resource 工具明确报告 unavailable，不伪造结果。

---

## 7. 工作区、提炼、投影与重读（F5）

启用：

```ts
import {
  createFileWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludens/core/context-state";

const workspaceStore = createWorkingContextStore({
  persistence: createFileWorkingContextPersistence({ dataDir: "..." }),
});

contextState: {
  enabled: true,
  workspace: { store: workspaceStore }, // borrowed
  projection: { minProjectedChars: 1_024 },
}
```

流程：

1. 大结果持久化后获得 `ctx-artifact:` 引用；原始 Transcript 不被改写。
2. `context__read` 按页读取，保留 cursor/offset/hash；新读取在后续 commit
   之前不会被隐藏。
3. `context__commit` 校验证据范围并暂存候选；成功 Tool Result 持久化后由
   post-persist hook 发布。接受候选不等于已发布。
4. 发布后，后续 ModelRequest 可使用 distilled 视图；旧投影不会因新结果到来
   而默默恢复全文。
5. 主动重读已覆盖页时，新页正文至少完整呈现一次；后续显式 commit 覆盖后才
   消费。

默认限额：artifact `minArtifactChars: 1_024`、`maxPageChars: 8_000`、
`maxResponseChars: 12_000`、`maxResponseTokens: 4_000`；projection
`minProjectedChars: 1_024`、`maxEntries: 64`（硬上限 128）；工作区
32 个/ Session、64 findings、128 operations、32 列表项、8 candidates、
总序列化大小 32_000 字符。

`partial`/`issues`/`expiresAt`/`assumptions`/`contentHash` 会保留在 Tool
Result 与工作区证据中；Runtime 不会自动裁决 A/B 谁正确，也不会把未查询到
资源解释为世界不存在。

---

## 8. 本地持久化与恢复

A4 参考组合：

| 状态 | 后端 |
|---|---|
| Session/Transcript/Checkpoint | `createFileSessionStorage({ dataDir })` |
| 外部执行 | `createFileExecutionJournal({ dataDir })` + 可对账 Port |
| Wakeup 交付阶段 | `createFileWakeupDeliveryStore({ dataDir })` |
| 工作区/候选 | `createFileWorkingContextPersistence({ dataDir })` |
| Subagent（启用时） | 调用方提供持久化 ArtifactStore/Journal |

顺序重启示例：

```ts
const restored = await runtime.restoreSession(sessionId);
if (!restored.ready) {
  // inspect restored.issues and restored.recovery.stages
}
const status = await runtime.getSessionStatus(sessionId);
```

必须区分：

- **Mode A**：单进程单 Runtime，默认交付；
- **Mode B**：同进程多 Runtime，显式共享符合合同的 LeaseStore；
- **顺序进程重启**：旧进程退出，新进程用持久化后端恢复；
- **Mode C**：多进程/多主机共享 Session。当前不内置保证，需要额外原子共享
  存储与 fencing。

内存后端只能证明同进程重建，不能称为进程重启。FINAL.4 的文件后端子进程
验收（S4）覆盖：ready/stages、Session 身份、workspace revision/findings、
原始 Artifact 逐字读回、open execution 保留、starts 0、cancels 空；
wakeup/checkpoint/unknown 等分支复用既有专项测试。

---

## 9. Shutdown 与常见故障

`shutdown({ runPolicy: "wait" | "abort", timeoutMs?, deadlineAt? })`：

- `runPolicy` 默认 `abort`；等待或取消只作用于本地 Run。
- 外部执行不会被擅自标记为 cancelled。
- `timed_out` 或 `pending` 不是清理失败终态；再次调用会复用在途步骤。
- 调用方不得在报告仍 pending 时立即关闭仍有在途写入的 caller-owned 存储。
- 没有删除日志、清空 Journal 或强制回滚事务的“恢复”捷径。

常见错误：

| 代码/现象 | 含义 | 处理 |
|---|---|---|
| `session_busy` | 活动 Run、Close Guard、生命周期变更 | 等待/取消本地 Run，检查 open execution |
| `binding_mismatch` / `adapter_unavailable` | Adapter/world 身份不一致或缺失 | 用同一绑定重新创建或恢复 |
| `lease_lost` | 所有权被接管或续租失败 | 停止写入；重新 acquire 后再恢复 |
| `runtime_shutdown` | Runtime 已停止接纳 | 新建实例并 `restoreSession` |
| `cleanup_failed` | 清理失败但保留原始错误 | 读取 `CleanupReport.failed` 后重试 |
| `response_budget_exceeded` | P7 最终序列化响应超过字节预算 | 缩小查询/页大小；预算按 UTF-8 字节 |
| `projection_limit` / budget error | 投影条目或 token 上限明确失败 | 由 Agent/操作方显式选择后续动作；不自动恢复全文 |
| `provider_error` / `tool_protocol_error` | 模型或工具协议失败 | 检查 Provider/Tool 输出；Runtime 不换策略 |
| `external_handoff` | Run 已把工作交给 P6 | 等待终态事件；不视为目标完成 |
| `unknown` | 外部状态无法确认 | 保留 executionId；不重复 start 猜结果 |

---

## 10. L5 / L6 / Adapter 接入

### 10.1 L5：知识、记忆、认知、世界状态

- 通过已授权 Provider 接入 P7；Agent 用 `resource__query/read` 按需查询，
  不要把整库内容预装进 system prompt。
- 短认知分析使用 `CognitiveProvider.query()` /
  `resource__query(source="cognitive")`；结果是事实、估计、假设或建议，
  不是可执行命令。
- 世界状态通过 `WorldModelProvider.getCurrentState()` 或 Adapter 的观察源
  接入，并保留 world/binding、版本、观测时间与未知状态；离线期间的变化
  不得被表示成 Agent 亲历或“没有变化”。
- 大结果进入 F5 的引用/逐页读取/工作区路径；不要塞进固定提示。
- 长研究仅在显式配置并授权 P8 时可用；未配置时明确 unavailable。
- 只读查询可能消耗模型或网络成本；付费 Provider 的预算与授权由可信组合
  明确配置，`sideEffect: "none"` 不是免费声明。

Provider 最小形状：

```ts
import type { KnowledgeProvider } from "@ludens/core/extensions";

const provider: KnowledgeProvider = {
  id: "your_wiki",
  kind: "knowledge",
  scope: "general",
  async search(request, call) {
    return {
      entries: [],
      references: [],
      completeness: "complete",
      issues: [],
      truncated: false,
    };
  },
};
```

### 10.2 L6：行为能力

必须区分：

```text
能力描述存在
≠ 存在执行实现
≠ 工具已经披露
≠ 调用已经获授权
≠ 执行已完成
≠ 游戏目标已实现
```

- `CapabilityDescriptor.usage.type === "guide"` 是文档；`"tool"` 只提示
  `executionToolName`，仍需真实注册、披露和授权。
- `system_tools__discover` 匹配包 manifest 的 `toolNames`，因此可用
  `executionToolName` 找到对应包；`system_tools__load` 之后该工具在**下一次**
  Model Call 才可见，且仍需调用方授权。
- 行为工具通过 `execution.tools` 注册，调用 P6 `start` 或
  `createLongRunningToolHandler`；trusted handler 填写 Session/Turn/Run/
  ToolCall 身份、binding、必要约束与资源声明。
- Agent 选择目标和参数；Provider 文本不能代替执行授权。
- 结果反馈进入 P6 Journal/Notice 与新 Run，不以固定英文总结句冒充目标完成。
- L6 Skill 的创建、学习、沙箱、发布、退役仍需要独立设计，不在 L7 中实现。

行为工具最小形状：

```ts
import { createLongRunningToolHandler } from "@ludens/core/execution";
import type { RegisteredTool } from "@ludens/core/tools";

const work: RegisteredTool = {
  name: "adapter__bounded_work",
  description: "Start one bounded, authorized work action.",
  category: "action",
  executionMode: "long_running",
  sideEffect: "external",
  externalExecutionOwner: "p6",
  availability: "available",
  version: "1.0.0",
  permissions: ["work:start"],
  parameters: {
    type: "object",
    properties: { target: { type: "string" } },
    additionalProperties: false,
  },
  handler: createLongRunningToolHandler({ runtime, toolName: "adapter__bounded_work" }),
};
```

### 10.3 Adapter

- 提供 `manifest`、资源 Provider、工具 Provider、事件源/规范化器、执行 Port。
- 世界/执行绑定由可信组合提供，不能来自模型参数。
- 离线/未观测变化必须表达为 unknown 并重新观察；不要编造经历。
- 连接由谁持有必须在 Adapter 生命周期中说明；Runtime 的 hook 不等于有权
  关闭所有外部连接。
- 不支持的能力显式 `unsupported`/`unavailable`，不要伪造通用 schema。

---

## 11. 已接受限制与非目标

| 编号 | 限制 | 可观察行为 | 调用方处理 | 归属 |
|---|---|---|---|---|
| LIM-01 | 不承诺 Mode C 多进程/多主机并发 | 重复所有权由 Lease 拒绝；没有跨主机 fence | 使用 Mode A/B；需要时另行设计原子共享存储与 fencing | Runtime/运维 |
| LIM-02 | 持久化 Wakeup Delivery 不等于持久化全量 Event Queue | Observation 前的丢失依赖 Source 重投 | 重连后重新观察/重投；不要把 delivery 记录当全量事件日志 | Adapter/运维 |
| LIM-03 | 默认内存状态不跨进程 | 新进程看不到旧 Session/工作区 | 注入文件后端；A4/S4 | 调用方 |
| LIM-04 | 挂起写入持有 fence | 所有权 TTL 不会强制回滚事务 | 停止新工作、诊断 stuck runtime；不强杀 | 运维 |
| LIM-05 | Shutdown 超时不取消所有底层异步工作 | 报告 pending/timed_out，清理可能继续 | 再次 `shutdown()`；不要立即关闭 caller-owned 存储 | 调用方/运维 |
| LIM-06 | 投影条目上限是明确停止，不自动 compact | 返回明确的 budget/projection 错误 | 由 Agent/操作方显式暂停或调整配置；不恢复旧全文 | 调用方/Agent |
| LIM-07 | `context__workspace` 详情未全面进入消费投影 | 详情按需读取 | 用工具读取；不要把控制结果都当作自动变短 | Runtime |
| LIM-08 | 默认 Reasoning Pending 是 advisory 内存状态 | 进程重启后不保留 | 需要时注入持久化 Store | 调用方 |
| LIM-09 | P8 worker 状态不可确认时为 unknown | 不自动重跑 | 显式新授权/预算后新建研究 | 调用方 |
| LIM-10 | 部分提示来源要求稳定/确定性 | 相同输入应提供稳定文本 | 不要把加载准入与构建阶段做成不同固定开销 | 调用方/Provider |
| LIM-11 | Provider 访问有界不等于外部系统免费或安全 | 超时/预算/权限错误明确返回 | 配置访问范围、成本授权与超时 | 调用方 |
| LIM-12 | 真实模型、真实游戏与费用尚未验证 | Not Run / Not Measured | 用独立评估入口；不要从脚本结果外推 | 后续评估 |

明确不声称：通用游戏智能、全部认知能力、生产级分布式恢复、已验证的真实
费用优势、所有控制消息共用资源正文上限。

---

## 12. 验证证据与更新规则

本版本（2026-11-16，Asia/Shanghai；Windows 11 Pro 10.0.22631；
Node v24.14.1；TypeScript 5.9.3；工作目录 `packages/core` 或仓库根目录）：

- 代码验收提交：`4481a56`（FINAL.2）、`c3e4873`（FINAL.3）、
  `06c7a52`（FINAL.4）、`121b24c`（FINAL.5）；最终冻结记录另见任务文档。
- Core `npm run typecheck`：exit 0。
- Core `npm test`：1702 pass，0 fail。
- S4 文件后端顺序重启：1 pass；写/读进程均为独立 Node 进程。
- 公共导出的外部消费者验证：临时目录 + `node_modules/@ludens/core` 本地
  链接，实际运行 `createMindRuntimeInst`、in-memory storage、reasoning、
  context-state、tool-packages 入口；退出码 0。
- 参考示例（脚本模型，无网络/真实模型/付费服务）：`run.ts`、
  `tool-disclosure.ts`、`cognition.ts`、`cognition.ts --event`、
  `cognition.ts --deny-work` 均退出码 0；`--deny-work` 报告
  permission_denied、0 executions、needsHuman true。
- 示例独立类型检查：exit 0。
- 真实模型行为、真实游戏集成、真实费用：Not Run / Not Measured。

复现命令：

```bash
# packages/core
npm run typecheck
npm test
node --test test/runtime/final-restart.test.ts
# repository root
node examples/mind-runtime/run.ts
node examples/mind-runtime/tool-disclosure.ts
node examples/mind-runtime/cognition.ts
node examples/mind-runtime/cognition.ts --event
node examples/mind-runtime/cognition.ts --deny-work
# examples 不在 Core tsconfig 内，使用独立类型检查
npm exec -- tsc --noEmit --allowImportingTsExtensions \
  --module NodeNext --moduleResolution NodeNext --target ES2022 --lib ES2022 \
  --strict --skipLibCheck --types node \
  examples/mind-runtime/run.ts examples/mind-runtime/tool-disclosure.ts \
  examples/mind-runtime/cognition.ts
```

FINAL.2–FINAL.5 只修改注释、测试、示例清理逻辑和文档，没有生产模块行为变更，因此没有
针对变更模块的覆盖率门槛；全量测试仅作为回归证据。原始日志保存在本地
审计输出中，仓库只保留可复核摘要与命令。

更新规则：

- 普通 Provider/Adapter 接入优先不修改 MindRuntime 公共类型。
- 新的公共字段、权限语义、持久化格式或跨层职责变化需要单独提案与 Review。
- 领域能力失败先检查 L5/L6/Adapter 数据或实现，不默认回到 L7 加提示词或
  Manager。
- 新证据证明现有保证不成立时，开明确缺陷并限定范围，不重新开始全部阶段。

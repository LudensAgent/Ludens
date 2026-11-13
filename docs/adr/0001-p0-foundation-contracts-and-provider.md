# ADR 0001: P0 基础协议与 OpenAI-Compatible Provider

- Status: Accepted
- Date: 2026-11-13

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号；`dev/` 下旧路线图的编号不适用于本 ADR。

- P0: 基础协议与 Provider（本 ADR）。
- P0.5: P0 的子批次，OpenAI-compatible 流式契约与实现。
- P1: Session Manager。
- P2: Tool System 与 Agent Loop。
- P3: Context Engine。
- P4: Reasoning Modes。

## Context

P0 必须在 P1 Session Manager 和 P2 Agent Loop 之前建立统一的模型协议和模型出口。当前目标服务 DeepSeek 采用 OpenAI Chat Completions 兼容 schema；如果直接为 DeepSeek 写专用适配器，会把 Provider 格式重复实现并泄漏到核心协议。

## Decision

1. `packages/core/src/protocol` 拥有共享协议：
   - P0 需要的 ID 类型、`MindMessage`、`ToolCall`、`ToolResult`。
   - `ModelRequest`（含可选 `reasoning`）、`ModelResponse`（含可选 `reasoningContent`）、`TokenUsage`、`ProviderError`。
   - 不包含 OpenAI 或 DeepSeek 的字段、HTTP 细节或 SDK 类型。
   - 不定义 P0 没有调用方的 Session/Turn/Run ID 或状态类型；Session/Turn/Run 相关类型由 P1 补充，ReasoningMode 由 P4 补充。
2. `packages/core/src/providers` 拥有模型接入层：
   - `ModelProvider` 是唯一模型出口，包含 `id` 与 `generate(request, signal?)`。
   - `ProviderRegistry` 提供 `register` / `get` / `require` / `list`。
   - `validateModelRequest` 负责角色、content、Tool Call / Tool Result 配对等 Provider-neutral 结构校验。
   - OpenAI Chat Completions mapper 负责请求/响应、Tool Call、Usage 和错误映射；OpenAI tool 名称正则留在该 mapper。
   - `finish_reason` 的 `length` / `content_filter` 在响应带 Tool Call 时仍保留原值，
     不得覆盖为 `tool_calls`；缺失或未知值归一化为 `other`，由 Agent Loop 失败关闭。
   - `createOpenAiCompatibleProvider` 是通用实现；`createDeepSeekProvider` 只是 preset。
3. P0 只实现非流式 `generate`。`ModelStreamEvent`、`ModelProvider.stream?`、`stream_options` 与 SSE 实现属于 P0.5。
4. 不自动重试、不自动切换模型；超时与取消通过 `AbortSignal` 显式处理。
5. reasoning 以可选传输字段进入 P0：
   - `ModelRequest.reasoning` 映射为 `thinking` / `reasoning_effort`；`enabled` 显式控制开关，`effort` 支持 low/medium/high/max。
   - OpenAI-compatible provider 使用 `reasoningDialect` 隔离端点差异：`"openai"` 只发送 `reasoning_effort`（启用时必须带 effort；不支持 max，显式拒绝），`"deepseek"` 额外发送 `thinking`。
   - DeepSeek preset 固定 `reasoningDialect: "deepseek"`，并默认 `defaultReasoning: { enabled: false }`；只有显式 `reasoning.enabled: true` 才开启。
   - `ModelResponse.reasoningContent` 与 assistant `MindMessage.reasoningContent` 保留 reasoning content，供带 tools 的多轮请求回传；request 侧的 `reasoning_content` 仅在 DeepSeek dialect 发送。
   - P4 只决定何时开启和选择 effort；P0 不实现 Reasoning Mode 策略。
6. `ToolDefinition` 只包含 Provider 需要的 `name` / `description` / `parameters`；P2 的 Tool Registry 使用 `RegisteredTool` 包装运行时字段。

## Alternatives Considered

- DeepSeek 专用 Provider：拒绝。会重复协议实现，并把 DeepSeek 细节带入核心。
- P0 同时实现完整流式：拒绝。P0 验收不依赖流式，SSE Tool Call 装配复杂，放到 P0.5。
- 引入 Provider SDK：拒绝。增加运行时依赖，并削弱对错误、超时和取消的控制。
- 在 P0 定义 Session/Turn/Run 状态类型：拒绝。P0 没有调用方；Session/Turn/Run 相关类型由 P1 定义，ReasoningMode 由 P4 定义。

## Consequences

- 正面：同一套映射服务 OpenAI、DeepSeek 和其他兼容端点。
- 正面：P1/P2 只依赖小接口 `ModelProvider`，不依赖具体 Provider。
- 正面：DeepSeek 默认关闭推理，避免默认成本和延迟；P4 可以按模式显式开启。
- 负面：P0.5 需要以增量方式增加流式类型和方法。
- 负面：reasoning transport 需要调用方在带 tools 的多轮请求中保留 `reasoningContent`。
- 负面：OpenAI dialect 无法通过 Chat Completions 显式关闭推理；`enabled: false` 是 no-op，需要真正关闭时应使用非推理模型。

## Validation

- `npx tsc --noEmit`
- `npm test`（P0 核心 23 个测试块（表驱动为主）；line 100% / branch 98.71% / funcs 100%）
- 按 `AGENTS.md` 执行 `code-review` 与 `codebase-design`；审查结果记录在任务总结中。

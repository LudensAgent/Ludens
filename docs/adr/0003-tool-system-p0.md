# ADR 0003: Tool System P0

- Status: Accepted
- Date: 2026-11-14

## Phase Names

本 ADR 使用 `ops/ludens-mind-runtime-implementation-roadmap-zh.md` 的批次编号。

- P0: 基础协议与 Provider（已完成）。
- P0.5: P0 的子批次，OpenAI-compatible 流式契约与实现。
- P1: Session Manager（已完成）。
- P2: Tool System 与 Agent Loop；本 ADR 覆盖 Tool System P0 前置批次。
- P3: Context Engine。
- P4: Reasoning Modes。
- P5: Event Manager 与 Adapter Event Contract。
- P6: Execution Integration。

## Context

P2 Agent Loop 需要稳定的工具调用契约，但真实工具接入依赖 Adapter、权限、执行语义和游戏知识。
如果同时实现 Tool 契约、Dispatcher、Agent Loop 与 Curio 工具迁移，边界和验收会被游戏细节污染。

约束：

- Tool System 不选择工具、不重试、不换工具、不追加 Session Message、不调用模型。
- Provider 只应看到 `name` / `description` / `parameters`。
- 有副作用或声明权限的工具在缺少访问策略时必须失败关闭。
- 未观察到的结果不能伪造成 `completed`。
- `tools/` 只依赖共享 `protocol/` 类型；`session/` 不依赖 `tools/`。
- 当前环境只有 Node 24；不引入第三方 JSON Schema 依赖。

## Decision

1. **模块边界**
   - `packages/core/src/tools` 拥有 Tool 契约、Registry、Dispatcher、参数校验和调试示例。
   - `tools/` 只依赖 `protocol/`，不依赖 `session/`、`providers/` 或具体 Adapter。
   - `packages/core/package.json` 增加 `./tools` 与 `./tools/*` 导出；不迁移 P0/P1 文件。
   - 示例工具只从 `tools/examples` 显式导入，不进入 `tools/index.ts` 的自动生态。

2. **两层定义**
   - Provider-facing `ToolDefinition` 复用 `protocol/model.ts`，不在 Tool System 重新定义。
   - Runtime `RegisteredTool` 增加 category、executionMode、sideEffect、availability、version、
     permissions、timeoutMs、metadata、validateArguments 与 handler。
   - `definitions()` 只导出 `name` / `description` / `parameters`，排除 unavailable/unknown，
     按 name 码点升序排序并返回副本。
   - Registry 以浅拷贝保存工具，并以浅拷贝返回 get/list，避免调用方改名或替换权限列表后破坏注册表。

3. **命名规则**
   - Registry 强制 `^[a-zA-Z0-9_-]{1,64}$`，这是 Tool 契约要求的 Provider-compatible 名称规则。
   - OpenAI mapper 继续负责自身 wire-format 校验；两份规则用途不同。为避免改动 P0 Provider 与
     ADR 0001 的边界，本批不把正则下沉到 `protocol/`，但两处都必须保持同一规则。

4. **执行契约**
   - Dispatcher 按输入顺序串行执行；一个失败不阻断后续调用；输出顺序与输入一致。
   - 不自动并发、不重试、不重排、不选择替代工具、不修改参数。
   - `sideEffect !== "none"` 或声明 permissions 的工具在无访问策略时返回 `permission_denied`。
   - 访问策略只允许或拒绝；策略抛错或返回非法决策时失败关闭。
   - 每个调用使用独立 AbortController，链接调用方 AbortSignal 与单工具超时；默认超时 30s，
     工具 timeoutMs 可覆盖。
   - Handler 不返回 callId；Dispatcher 使用输入调用的 id 填充，并拒绝 Handler 自带的 callId。
   - `running` 必须带 `externalExecutionId`；`long_running` 工具不得以 `completed` 作为启动结果。
   - 失败结果稳定写入 `metadata.errorCode`；`invalid_arguments` 附带 issue 列表。
   - `Registry.snapshot()` 返回独立工具集合；`Dispatcher.dispatch` 接受可选的 `ToolRegistry`
     快照。Agent Loop 使用与本次 Model Request 相同的快照执行对应 Tool Calls，
     避免运行期间替换同名工具造成定义与执行版本不一致。

5. **参数 Schema 子集**
   - 支持 `type: "object"`、properties、required、enum、array items（一层）、additionalProperties。
   - 注册时校验顶层结构、required 引用、属性 schema、enum 类型一致性与 items/properties 形状。
   - 运行时最多校验一层 object 属性与一层 array item；更深结构必须使用 `validateArguments`。
   - Issue 最多返回 10 条，超出时追加 omission notice；不泄露完整参数值。

6. **示例与接入端口**
   - `example__echo`、`example__add`、`example__sleep` 仅用于调试，Runtime 不自动注册。
   - `ToolProviderPort` 是未来 Adapter / Memory / Knowledge / Cognitive Core / World Model /
     Capability System 的批量接入契约；P0 只定义端口，不编排外部生命周期。
   - `ToolAccessPolicy` 是权限端口；P0 不实现权限系统本身。

7. **证据与自治**
   - Tool System 不写 Session；`toolResultToMessage()` 仍是唯一的 Session 转换入口，由 P2 调用。
   - `completed` 只表示本次调用完成；更高层目标进展由 Agent 判断。
   - Tool System 不包含游戏物品、动作、配方、命令或 Adapter SDK 类型。

## Alternatives Considered

- **引入完整 JSON Schema 引擎**：拒绝。增加依赖并扩大契约批次；子集 + `validateArguments` 足够。
- **P0 并行执行多工具**：拒绝。动作工具可能有顺序和资源竞争；后续只在声明并发安全的只读工具上扩展。
- **实现权限系统**：拒绝。权限依赖 Adapter 与运行环境；本批只定义端口与失败关闭规则。
- **自动注册示例工具**：拒绝。调试工具会污染生产模型工具目录。
- **Handler 返回完整 ToolResult（含 callId）**：拒绝。Handler 可能错配或伪造调用 ID。
- **Tool System 直接写 Session**：拒绝。写入、配对和恢复语义属于 P1/P2。
- **在本批同时实现 Agent Loop**：拒绝。模型循环、预算、取消、请求构建与持久化边界应单独验收。
- **把 Provider 名称正则下沉到 `protocol/`**：拒绝。会改动 P0 Provider 边界与 ADR 0001；
  本批以 Tool 契约注释和测试保持一致性。
- **删除 `ToolProviderPort` 直到有实现**：拒绝。P0 设计明确把它作为未来接入端口；接口很小且不引入运行时耦合。

## Consequences

正面：

- P2 Agent Loop 可以直接复用 Dispatcher 与 `definitions()`，不需要重新定义工具结构。
- Adapter / Capability System 通过 Registry 或 `ToolProviderPort` 接入，不需要修改核心。
- 失败关闭、超时、取消、结果规范化与错误码有统一的测试边界。
- 示例工具与真实工具隔离，避免调试工具进入生产目录。
- Registry snapshot 固定本次 Model Call 使用的工具版本，执行不受后续替换影响。

负面：

- 子集校验不覆盖完整 JSON Schema；工具作者必须为复杂约束提供 `validateArguments`。
- 串行执行会牺牲多只读调用的吞吐；并发扩展需要先补并发安全契约。
- 名称正则与 OpenAI mapper 有受控重复，需要测试防止规则漂移。
- Registry 与 snapshot 只做浅拷贝；嵌套 parameters / metadata 仍按不可变约定使用。

## Validation

- `npx tsc --noEmit` 通过。
- 全量 `node --test "test/**/*.test.ts"`：254 个测试通过（Tool System 52 个）。
- Tool System 新模块覆盖率：line 100% / function 100% / branch ≥ 97.87%。
- `code-review`（Standards + Spec）与 `codebase-design` 在提交前执行；最终结论与修复记录见任务总结。

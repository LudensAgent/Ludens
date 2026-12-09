# Ludens

<p>
  <img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/typescript-5.9-3178C6.svg" alt="TypeScript 5.9">
  <img src="https://img.shields.io/badge/workspaces-8-4B5563.svg" alt="npm Workspaces">
</p>

[English](README.md) | 简体中文

面向自主游戏 Agent 的通用框架，采用 TypeScript Monorepo 分层实现。
Ludens 将游戏无关的心智运行时、技能系统、记忆与知识资源、技能执行引擎同具体游戏适配器解耦，
并通过应用组合层、本地 HTTP/SSE 控制面和 Web 控制台统一装配与观测。

框架只提供可靠、可组合的能力、事实、约束和反馈；目标选择、策略权衡与学习方向始终由 Agent 自己决定。
核心层不硬编码玩法循环、攻略或自动救援策略，严格区分请求受理、执行完成、状态观测变化与目标达成，
并要求所有适配器运行时通过操作者可控的静态目录接入，不从 manifest 动态加载代码。

## 功能

- **控制面与 Web 控制台（`@ludensagent/control-plane`、`@ludensagent/console`）**：零框架 `node:http` REST/SSE 运维 API（`serve`、`supervise`、`daemon`）、Bearer 令牌鉴权、一次性 SSE 票据、写接口强制 `Idempotency-Key` 幂等、`steh-telemetry`、脱敏 JSONL 审计日志与 IPC 守护进程；配套 React 18 + Vite 8 + Three.js 控制台，提供总览看板、Session 8-Tab 观察台（心智 / 情绪与议程 / LLM 轨迹 / 技能指标）、3D 体素图集、Blueprint Studio 3D 蓝图工作台、适配器 / 模型 / 档案管理与审计日志。
- **应用组合内核（`@ludensagent/composition`）**：唯一允许调用 `createMindRuntimeInst` 的生产装配层；负责静态适配器目录、包加载器与安装 Saga、引用计数的 Adapter Host / Lease 生命周期、共享部署存储、SessionService / Driver / Supervisor、AffectController、PeerChat、Reflex、学习检测器与技能生命周期钩子。
- **心智运行时（`@ludensagent/core`）**：游戏无关认知核心，围绕唯一 Agent Loop 编排 Session / Run、`fast` / `deliberate` 双推理模式与紧急事件抢占、按缓存稳定性排序且带 80% 历史 Token 迟滞的确定性 Context Engine（ADR-0030/0031）、F4 渐进式工具包披露、F5 工作区 / 议程 / 提炼投影、事件与唤醒队列（P5）、外部执行 Journal 与 Notice（P6）、受绑定资源服务（P7）、Hooks / Metrics / 子代理（P8），以及内置 `openai-compatible` 与 `deepseek` 模型提供方。
- **能力系统（`@ludensagent/capabilities`）**：零内部工作区依赖；提供精确 `SkillRef`、`base` / `derived` 追加式技能注册表与发布闸门、Schema-1 IR 与 `ludens.skill-js` AST 静态校验、标量输入契约约束（ADR-0032）、一次性序列（ADR-0033）、按需发现、闭包解析与演化分析。
- **技能执行引擎（`@ludensagent/execution`）**：仅依赖 `@ludensagent/capabilities`；围绕窄契约 `SkillAdapterPort` 实现五元组准入、逐操作 Grant 复核、预算与副作用预留/结算台账、Schema-1 IR 解释器与隔离 Worker `js-runner`、两阶段检查点、执行材料存储及孤儿围栏/进度回放。
- **认知与信息资源（`@ludensagent/cognitive-resources`）**：零内部工作区依赖；涵盖 SQLite + Hindsight HTTP 记忆、SQLite FTS5 / Markdown 知识库、保留冲突的世界模型、6 种空间表征认知（`SpatialFactsPort`）、五维情绪模型（Affect）、通用认知核心（项目、规划、设计、蓝图、施工、评估、经济、环境）与学习控制记录。
- **内置参考适配器（`@ludensagent/gridworld-adapter`）**：自包含 8×8 网格世界适配器（3 个基础技能、故障注入、进度回放、空间体素与完整 `ludens.game.json` 清单），无需外部游戏服务器即可验证组合契约与端到端冒烟流程。

## 架构概览

![Ludens L0-L5 架构全景图：控制面与 Web 控制台（L5）、应用组合内核（L4）、心智运行时（L3）、领域底座三包（L2）、游戏适配层（L1）与外部游戏世界（L0）](docs/images/architecture.zh-CN.svg)

### 仓库结构

| 路径 | 包名 | 架构层级 | 核心职责 |
|---|---|---|---|
| [`apps/console`](apps/console) | `@ludensagent/console` | L5 · Web 控制台 | React 18 + Vite 8 + Three.js 控制台（8-Tab 会话观察台、3D 体素图集、Blueprint Studio、管理与审计）。 |
| [`packages/control-plane`](packages/control-plane) | `@ludensagent/control-plane` | L5 · 控制面与 CLI | 本地 HTTP/SSE 运维 API（`/api/v1`）、`ludens` CLI（`serve`/`supervise`/`daemon`）、鉴权、幂等、`steh-telemetry` 与审计日志。 |
| [`packages/composition`](packages/composition) | `@ludensagent/composition` | L4 · 应用组合内核 | 唯一生产 `createMindRuntimeInst` 装配点、适配器目录与 Host/Lease、共享存储、SessionService/Driver/Supervisor 及生命周期钩子。 |
| [`packages/core`](packages/core) | `@ludensagent/core` | L3 · 心智运行时 | 游戏无关认知核心：Agent Loop、上下文引擎、推理模式、P5–P8 子系统、F4/F5 渐进披露与工作区、模型 Provider。 |
| [`packages/capabilities`](packages/capabilities) | `@ludensagent/capabilities` | L2 · 领域底座（能力） | 技能契约、追加式注册表、Schema-1 IR 与 `ludens.skill-js` AST 校验、发现、闭包解析与演化分析。 |
| [`packages/execution`](packages/execution) | `@ludensagent/execution` | L2 · 领域底座（执行） | `SkillAdapterPort`、准入与 Grant 复核、预算与副作用台账、IR 解释器、隔离 Worker `js-runner`、检查点、材料库与进度回放。 |
| [`packages/cognitive-resources`](packages/cognitive-resources) | `@ludensagent/cognitive-resources` | L2 · 领域底座（认知） | 记忆（SQLite/Hindsight）、知识库（FTS5）、世界模型、空间认知、五维情绪、通用认知核心与学习记录。 |
| [`packages/testing/gridworld-adapter`](packages/testing/gridworld-adapter) | `@ludensagent/gridworld-adapter` | L1 · 游戏适配（参考） | 中性 8×8 网格世界参考适配器，用于校验组合契约并对进程内 L0 世界运行离线冒烟测试。 |
| [`examples`](examples) | — | 示例 | `MindRuntime`、单会话 Gridworld 组合、控制面适配器目录与 P8 诊断的可运行示例。 |
| [`scripts`](scripts) | — | 脚本 | 运维验证脚本（`console-smoke.mjs`、`supervise.mjs`、`verify-capabilities-package.mjs`）。 |
| [`docs`](docs) | — | 文档 | 架构规范、ADR（`docs/adr/`）、LIP（`docs/lips/`）、运行时指南与操作手册。 |

## 快速开始

需要 **Node.js 24+**（已验证版本 `v24.14.1`）与 **npm 10+**。后端工作区利用 Node 24 原生 TypeScript 类型擦除直接运行 `.ts` 源码，无需额外编译。

> 使用 AI Agent 自动安装与体检？直接让你的 Agent 读取并执行 [`INSTALL.md`](INSTALL.md)。

```sh
git clone https://github.com/LudensAgent/Ludens.git
cd Ludens
npm install
```

> `@ludensagent/console` 依赖公开包 `@ludensagent/minecraft-3d-memory@0.11.8` 以提供 Voxel Atlas 离线寻路预览。如需接入真实的 Minecraft Java 1.20.1 服务器，请按 [Minecraft 参考适配器部署手册](docs/extensions/minecraft-adapter-deployment.md) 额外安装 `@ludensagent/minecraft-adapter`。

### 启动控制面与 Web 控制台

先构建前端静态产物，再用内置 Gridworld 适配器目录启动本地控制面：

```sh
npm run build --workspace @ludensagent/console
node packages/control-plane/src/cli.ts serve \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts
```

服务默认监听 `http://127.0.0.1:7777`，检测到 `apps/console/dist` 时会自动同源托管控制台。
首次启动会在 `<data-dir>/secrets/console-token` 生成 Bearer 令牌（不会打印到标准输出）。`--no-auth` 仅限本机回环调试使用。

需要带卡死检测/崩溃重启的监管模式或后台守护进程时：

```sh
node packages/control-plane/src/cli.ts supervise \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts

node packages/control-plane/src/cli.ts daemon start \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts
node packages/control-plane/src/cli.ts daemon status --data ./.ludens-dev
node packages/control-plane/src/cli.ts daemon stop --data ./.ludens-dev
```

前端开发阶段可在保持 `serve` 运行的同时执行 `npm run dev --workspace @ludensagent/console`，Vite 会自动将 `/api` 代理至 `http://127.0.0.1:7777`。

### 运行单会话 Gridworld 示例

连接任意 OpenAI 兼容模型接口，运行单个完整组合的 Gridworld Session：

```sh
LUDENS_MODEL_BASE_URL="https://api.example.com/v1" \
LUDENS_MODEL_API_KEY="your-api-key" \
LUDENS_MODEL_FAST="your-fast-model" \
node examples/composition/run-gridworld.ts
```

可选环境变量：`LUDENS_MODEL_ID`、`LUDENS_MODEL_DELIBERATE`、`LUDENS_DATA_DIR`、`LUDENS_PROMPT_CACHE_KEY`、`LUDENS_PROMPT_CACHE_USER`。

### 直接嵌入 MindRuntime

`@ludensagent/core/runtime` 导出的 `createMindRuntimeInst` 是唯一运行时工厂：

```ts
import { createMindRuntimeInst } from "@ludensagent/core/runtime";
import { createInMemorySessionStorage } from "@ludensagent/core/session";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludensagent/core/reasoning";
import type { ContextPromptSource } from "@ludensagent/core/context";
import type { ModelProvider } from "@ludensagent/core/providers";

declare const model: ModelProvider; // e.g. createOpenAiCompatibleProvider(...) or createDeepSeekProvider(...)

const prompts: ContextPromptSource = {
  systemPrompt: () => "You are an autonomous game agent.",
  runtimeInstructions: () => "",
};

const profiles = buildReasoningProfiles({
  provider: "your-provider",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: DEFAULT_FAST_REASONING_TEMPLATE,
});

const storage = createInMemorySessionStorage();
await storage.init();

const runtime = createMindRuntimeInst({ model, storage, prompts, profiles });
const session = await runtime.createSession({ worldSessionId: "world_1" });

const result = await runtime.run({
  trigger: { type: "user_input", content: "Look around and report what you see." },
});

await runtime.closeSession(session.id);
await runtime.shutdown();
await storage.close();
```

渐进式工具披露、ContextState 工作区、外部执行与恢复组合（A0–A4）详见 [docs/runtime/mind-runtime.md](docs/runtime/mind-runtime.md)。

## 接入游戏适配器

游戏通过静态链接的 `GameAdapterModule` 模块接入，由操作者在目录文件中显式声明；数据包清单 `ludens.game.json`（规范见 [`docs/architecture/schemas/ludens-game-manifest.schema.json`](docs/architecture/schemas/ludens-game-manifest.schema.json)）仅承载数据。安装包或注册技能不会隐式授予执行权限（Grant）。

```ts
import { defineAdapterCatalog } from "@ludensagent/composition/packages";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

export default defineAdapterCatalog([createGridworldAdapterModule()]);
```

- 内置参考目录：[`examples/control-plane/adapters.catalog.ts`](examples/control-plane/adapters.catalog.ts)
- 外部 Minecraft 适配器模板与部署手册：[`examples/control-plane/adapters.catalog.minecraft.ts`](examples/control-plane/adapters.catalog.minecraft.ts)、[docs/extensions/minecraft-adapter-deployment.md](docs/extensions/minecraft-adapter-deployment.md)

## 配置

控制面配置按以下优先级解析：`CLI/API 参数 > 环境变量 > <data>/config.json > 默认值`。
安全开关（`--allow-remote`、`--no-auth`）仅允许显式传参，不会从配置文件或环境变量读取。

| 配置项 | 默认值 | 环境变量 | `config.json` 键名 |
|---|---|---|---|
| 监听地址 | `127.0.0.1` | `LUDENS_CONTROL_HOST` | `host` |
| 监听端口 | `7777` | `LUDENS_CONTROL_PORT` | `port` |
| 静态控制台目录 | `apps/console/dist`（存在时） | `LUDENS_CONTROL_STATIC` | `staticDir` |
| 最大请求体 | `1 MiB` | `LUDENS_CONTROL_MAX_BODY_BYTES` | `maxBodyBytes` |
| 幂等键 TTL | `600000 ms` | `LUDENS_CONTROL_IDEMPOTENCY_TTL_MS` | `idempotencyTtlMs` |
| 幂等键上限 | `1000` | `LUDENS_CONTROL_IDEMPOTENCY_MAX_ENTRIES` | `idempotencyMaxEntries` |
| 审计日志轮转大小 | `5 MiB` | `LUDENS_CONTROL_AUDIT_MAX_BYTES` | `auditMaxBytes` |
| 世界代次 | 隐式 `default` | `LUDENS_WORLD_GENERATION` | `worldGeneration` |

完整接口定义、错误码与 SSE 事件流规范见 [docs/extensions/control-plane-api.md](docs/extensions/control-plane-api.md)。

## 测试与验证

以下检查均在本地离线运行，无需真实游戏服务器或模型 API Key：

```sh
# 全工作区类型检查与单元测试
npm run typecheck
npm test

# 运行单个工作区测试
npm run test --workspace @ludensagent/core
npm run test --workspace @ludensagent/console

# 使用 Node 原生覆盖率运行后端测试
node --test --experimental-test-coverage "packages/core/test/**/*.test.ts"

# MindRuntime 本地脚本化机制校验（用户输入 / 游戏事件 / 权限拒绝）
node examples/mind-runtime/cognition.ts
node examples/mind-runtime/cognition.ts --event
node examples/mind-runtime/cognition.ts --deny-work

# 控制面 + Web 控制台端到端冒烟脚本（需先构建 console）
node scripts/console-smoke.mjs

# Prompt 缓存回放基准
npm run bench:cache --workspace @ludensagent/core
```

自动化测试与脚本化示例覆盖契约校验、状态迁移、权限边界、持久化恢复与 SSE 帧协议，不代表真实模型的决策质量、真实游戏表现或实际模型计费收益。

## 文档索引

| 文档 | 内容范围 |
|---|---|
| [INSTALL.md](INSTALL.md) | 面向 AI Agent 的可执行安装与验收手册（含 `OBJECTIVE`、`DONE WHEN` 与安全护栏）。 |
| [AGENTS.md](AGENTS.md) | 强制开发规范、Agent 自主权边界与评审流程。 |
| [CODING_STANDARDS.md](CODING_STANDARDS.md) | 代码审查标准、`@ludensagent/core/<module>` 导入约束与测试接缝规则。 |
| [docs/runtime/mind-runtime.md](docs/runtime/mind-runtime.md) | MindRuntime 公开 API、A0–A4 组合配置与生命周期契约。 |
| [docs/extensions/control-plane-api.md](docs/extensions/control-plane-api.md) | 控制面 CLI、鉴权、幂等、REST 接口与 SSE 事件规范。 |
| [docs/extensions/package-lifecycle-operation-manual.md](docs/extensions/package-lifecycle-operation-manual.md) | 适配器包的预检、安装、启用与生命周期操作手册。 |
| [docs/extensions/provider-operation-manual.md](docs/extensions/provider-operation-manual.md) | 模型提供方配置与 Prompt 缓存验证手册。 |
| [docs/extensions/minecraft-adapter-deployment.md](docs/extensions/minecraft-adapter-deployment.md) | 外部 `@ludensagent/minecraft-adapter` 参考适配器部署手册。 |
| [docs/architecture/l3-game-integration-architecture.md](docs/architecture/l3-game-integration-architecture.md) | 游戏接入分层架构与边界定义。 |
| [docs/architecture/l3-composition-and-trust-boundary.md](docs/architecture/l3-composition-and-trust-boundary.md) | 应用组合规则与可执行代码信任边界。 |
| [docs/architecture/l5-cognitive-information-resources.md](docs/architecture/l5-cognitive-information-resources.md) | 记忆、知识库、世界模型与空间认知架构。 |
| [docs/lips/README.md](docs/lips/README.md) | Ludens 改进提案（LIP）流程与索引。 |
| [examples/mind-runtime/README.md](examples/mind-runtime/README.md) | MindRuntime 本地示例说明与报告解读。 |

全部架构决策记录（ADR `0001`–`0034`）位于 [`docs/adr/`](docs/adr/)。

## 已知限制

- 后端各包目前在 Node.js 24 上直接运行 `.ts` 源码，暂不产出 `dist` 构建文件或对外发布的 npm 包。
- 适配器运行时采用静态链接信任模型，新增或升级适配器需要修改目录依赖并重启控制面，manifest 不会在运行时加载可执行代码。
- 控制面默认仅面向本机回环（`127.0.0.1`）使用，远程 TLS 终止与反向代理鉴权不在 v1 范围内。
- 离线单元测试与脚本示例仅验证框架机制，不替代真实模型自主性、真实游戏环境与实际缓存收益的在线评估。

## 许可证

`@ludensagent/core` 在 [`packages/core/package.json`](packages/core/package.json) 中声明使用 **Apache-2.0 协议**；仓库根目录暂未添加独立的 `LICENSE` 文件。

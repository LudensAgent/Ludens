<div align="center">
  <a href="https://ludensagent.com">
    <img src="assets/images/logo.png" alt="Ludens Logo" width="116" />
  </a>

  <h1>Ludens</h1>

  <p>
    <strong>面向自主游戏 Agent 的通用框架</strong>
  </p>

  <p>
    <a href="README.md">English</a> · 简体中文
  </p>

  <p>
    <!-- 论文发布后取消注释并替换为正式链接：
    <a href="https://arxiv.org/abs/XXXX.XXXXX"><img src="https://img.shields.io/badge/arXiv-XXXX.XXXXX-b31b1b?style=flat-square" alt="arXiv"></a>
    -->
    <a href="https://ludensagent.com"><img src="https://img.shields.io/badge/website-ludensagent.com-427be9?style=flat-square" alt="官网"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2563eb?style=flat-square" alt="Apache-2.0 协议"></a>
    <img src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square" alt="Node.js 24+">
    <img src="https://img.shields.io/badge/typescript-5.9-3178C6?style=flat-square" alt="TypeScript 5.9">
    <img src="https://img.shields.io/badge/workspaces-8-4B5563?style=flat-square" alt="npm Workspaces">
  </p>

  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#架构概览">架构概览</a> ·
    <a href="#论文">论文</a> ·
    <a href="#文档索引">文档索引</a> ·
    <a href="https://github.com/LudensAgent/Ludens/issues">反馈问题</a>
  </p>
</div>

<details>
  <summary><strong>目录</strong></summary>

- [关于 Ludens](#关于-ludens)
  - [架构概览](#架构概览)
  - [仓库结构](#仓库结构)
- [论文](#论文)
- [快速开始](#快速开始)
  - [方式一：通过 npm 直接安装（推荐）](#方式一通过-npm-直接安装推荐)
  - [方式二：通过 Git 源码安装](#方式二通过-git-源码安装)
- [核心特性](#核心特性)
- [进阶用法](#进阶用法)
  - [启动控制面与 Web 控制台](#启动控制面与-web-控制台)
  - [运行单会话 Gridworld 示例](#运行单会话-gridworld-示例)
  - [直接嵌入 MindRuntime](#直接嵌入-mindruntime)
- [接入游戏适配器](#接入游戏适配器)
- [配置](#配置)
- [测试与验证](#测试与验证)
- [文档索引](#文档索引)
- [已知限制](#已知限制)
- [引用](#引用)
- [许可证](#许可证)

</details>

## 关于 Ludens

Ludens 是面向自主游戏 Agent 的通用框架，采用 TypeScript Monorepo 分层实现。
它将游戏无关的心智运行时、技能系统、记忆与知识资源、技能执行引擎同具体游戏适配器解耦，
并通过应用组合层、本地 HTTP/SSE 控制面和 Web 控制台统一装配与观测。

框架只提供可靠、可组合的能力、事实、约束和反馈；目标选择、策略权衡与学习方向始终由 Agent 自己决定。
核心层不硬编码玩法循环、攻略或自动救援策略，严格区分请求受理、执行完成、状态观测变化与目标达成，
并要求所有适配器运行时通过操作者可控的静态目录接入，不从 manifest 动态加载代码。

### 架构概览

![Ludens L0-L5 架构全景图：控制面与 Web 控制台（L5）、应用组合内核（L4）、心智运行时（L3）、领域底座三包（L2）、游戏适配层（L1）与外部游戏世界（L0）](assets/images/architecture.zh-CN.svg)

### 仓库结构

| 路径 | 包名 | 架构层级 | 核心职责 |
|---|---|---|---|
| [`apps/web`](apps/web) | `@ludensagent/web` | L5 · Web UI | React 18 + Vite 8 + Three.js 控制台（8-Tab 会话观察台、3D Voxel Atlas、Blueprint Studio、管理与审计）。 |
| [`packages/control-plane`](packages/control-plane) | `@ludensagent/control-plane` | L5 · 控制面与 CLI | 本地 HTTP/SSE 运维 API（`/api/v1`）、`ludens` CLI（`setup`/`serve`/`supervise`/`daemon`）、鉴权、幂等、Token 分桶统计、`steh-telemetry` 与审计日志。 |
| [`packages/composition`](packages/composition) | `@ludensagent/composition` | L4 · 应用组合内核 | 唯一生产 `createMindRuntimeInst` 装配点、适配器目录与 Host/Lease、共享存储、SessionService/Driver/Supervisor 及生命周期钩子。 |
| [`packages/core`](packages/core) | `@ludensagent/core` | L3 · 心智运行时 | 游戏无关认知核心：Agent Loop、上下文引擎、推理模式、P5–P8 子系统、F4/F5 渐进披露与工作区、模型 Provider。 |
| [`packages/capabilities`](packages/capabilities) | `@ludensagent/capabilities` | L2 · 领域底座（能力） | 技能契约、追加式注册表、Schema-1 IR 与 `ludens.skill-js` AST 校验、发现、闭包解析与演化分析。 |
| [`packages/execution`](packages/execution) | `@ludensagent/execution` | L2 · 领域底座（执行） | `SkillAdapterPort`、准入与 Grant 复核、预算与副作用台账、IR 解释器、隔离 Worker `js-runner`、检查点、材料库与进度回放。 |
| [`packages/cognitive-resources`](packages/cognitive-resources) | `@ludensagent/cognitive-resources` | L2 · 领域底座（认知） | 记忆（SQLite/Hindsight）、知识库（FTS5）、世界模型、空间认知、五维情绪、通用认知核心与学习记录。 |
| [`packages/testing/gridworld-adapter`](packages/testing/gridworld-adapter) | `@ludensagent/gridworld-adapter` | L1 · 游戏适配（参考） | 中性 8×8 网格世界参考适配器，用于校验组合契约并对进程内 L0 世界运行离线冒烟测试。 |
| [`examples`](examples) | — | 示例 | `MindRuntime`、单会话 Gridworld 组合、控制面适配器目录与 P8 诊断的可运行示例。 |
| [`scripts`](scripts) | — | 脚本 | 启动器与运维验证脚本（`setup.mjs`、`console-smoke.mjs`、`supervise.mjs`、`verify-capabilities-package.mjs`）。 |

## 论文

> [!NOTE]
> **Ludens 技术报告与论文** 正在整理发布中。上线后将在此补充 arXiv 链接、PDF 入口、首页预览卡片与论文章节—代码对照表。

<!-- 论文发布后取消注释并填入正式信息：
<table>
  <tr>
    <td width="190" valign="top">
      <a href="https://arxiv.org/abs/XXXX.XXXXX">
        <img src="assets/images/paper-preview.png" alt="Ludens 论文首页预览" width="190" />
      </a>
    </td>
    <td valign="top">
      <strong>Ludens: 论文完整标题</strong><br />
      <sub>作者列表</sub><br /><br />
      用 2–3 句话凝练概括研究动机、核心架构与关键实验结论。<br /><br />
      <a href="https://arxiv.org/abs/XXXX.XXXXX">arXiv</a> ·
      <a href="https://arxiv.org/pdf/XXXX.XXXXX.pdf">PDF</a> ·
      <a href="https://ludensagent.com">项目主页</a> ·
      <a href="#引用">BibTeX</a>
    </td>
  </tr>
</table>

<details>
  <summary>论文章节与代码实现对照表</summary>

| 论文章节 | 核心概念 | 代码位置 |
|---|---|---|
| §3.1 | 自主权边界与技能契约 | [`packages/capabilities`](packages/capabilities) |
| §3.2 | 缓存稳定上下文引擎与双速推理 | [`packages/core`](packages/core) |
| §3.3 | 准入式技能执行、预算与副作用台账 | [`packages/execution`](packages/execution) |
| §3.4 | 记忆、知识库与空间认知 | [`packages/cognitive-resources`](packages/cognitive-resources) |

</details>
-->

## 快速开始

需要 **Node.js 24+**（`>=22.15.0`，已验证版本 `v24.14.1`）与 **npm 10+**。

> 使用 AI Agent 自动安装与体检？直接让你的 Agent 读取并执行 [`INSTALL.md`](INSTALL.md)。

### 方式一：通过 npm 直接安装（推荐）

```sh
npm install -g @ludensagent/ludens
ludens
```

也可以免全局安装直接启动：

```sh
npx @ludensagent/ludens
```

### 方式二：通过 Git 源码安装

后端工作区利用 Node 24 原生 TypeScript 类型擦除直接运行 `.ts` 源码，无需额外编译：

```sh
git clone https://github.com/LudensAgent/Ludens.git
cd Ludens
npm install
npm start
```

首次交互式启动时会提示确认一次数据存储目录（默认 `~/.ludens`，与安装目录解耦）并自动记住选择；后续可随时通过 `--data <目录>` 或环境变量 `LUDENS_DATA_DIR` 覆盖。

> `@ludensagent/web` 依赖公开包 `@ludensagent/minecraft-3d-memory@0.11.8` 以提供 Voxel Atlas 离线寻路预览。如需接入真实的 Minecraft Java 1.20.1 服务器，可通过内置安装向导或 [`examples/control-plane/adapters.catalog.minecraft.ts`](examples/control-plane/adapters.catalog.minecraft.ts) 安装 `@ludensagent/minecraft-adapter`。

## 核心特性

- **控制面与 Web 控制台（`@ludensagent/control-plane`、`@ludensagent/web`）**：零框架 `node:http` REST/SSE 运维 API（`serve`、`supervise`、`daemon`）、Bearer 令牌鉴权、一次性 SSE 票据、写接口强制 `Idempotency-Key` 幂等、`steh-telemetry`、脱敏 JSONL 审计日志与 IPC 守护进程；配套 React 18 + Vite 8 + Three.js 控制台，提供总览看板、Session 8-Tab 观察台（心智 / 情绪与议程 / LLM 轨迹 / 技能指标）、3D 体素图集、Blueprint Studio 3D 蓝图工作台、适配器 / 模型 / 档案管理与审计日志。
- **应用组合内核（`@ludensagent/composition`）**：唯一允许调用 `createMindRuntimeInst` 的生产装配层；负责静态适配器目录、包加载器与安装 Saga、引用计数的 Adapter Host / Lease 生命周期、共享部署存储、SessionService / Driver / Supervisor、AffectController、PeerChat、Reflex、学习检测器与技能生命周期钩子。
- **心智运行时（`@ludensagent/core`）**：游戏无关认知核心，围绕唯一 Agent Loop 编排 Session / Run、`fast` / `deliberate` 双推理模式与紧急事件抢占、按缓存稳定性排序且带 80% 历史 Token 迟滞的确定性 Context Engine（ADR-0030/0031）、F4 渐进式工具包披露、F5 工作区 / 议程 / 提炼投影、事件与唤醒队列（P5）、外部执行 Journal 与 Notice（P6）、受绑定资源服务（P7）、Hooks / Metrics / 子代理（P8），以及内置 `openai-compatible` 与 `deepseek` 模型提供方。
- **能力系统（`@ludensagent/capabilities`）**：零内部工作区依赖；提供精确 `SkillRef`、`base` / `derived` 追加式技能注册表与发布闸门、Schema-1 IR 与 `ludens.skill-js` AST 静态校验、标量输入契约约束（ADR-0032）、一次性序列（ADR-0033）、按需发现、闭包解析与演化分析。
- **技能执行引擎（`@ludensagent/execution`）**：仅依赖 `@ludensagent/capabilities`；围绕窄契约 `SkillAdapterPort` 实现五元组准入、逐操作 Grant 复核、预算与副作用预留/结算台账、Schema-1 IR 解释器与隔离 Worker `js-runner`、两阶段检查点、执行材料存储及孤儿围栏/进度回放。
- **认知与信息资源（`@ludensagent/cognitive-resources`）**：零内部工作区依赖；涵盖 SQLite + Hindsight HTTP 记忆、SQLite FTS5 / Markdown 知识库、保留冲突的世界模型、6 种空间表征认知（`SpatialFactsPort`）、五维情绪模型（Affect）、通用认知核心（项目、规划、设计、蓝图、施工、评估、经济、环境）与学习控制记录。
- **内置参考适配器（`@ludensagent/gridworld-adapter`）**：自包含 8×8 网格世界适配器（3 个基础技能、故障注入、进度回放、空间体素与完整 `ludens.game.json` 清单），无需外部游戏服务器即可验证组合契约与端到端冒烟流程。

## 进阶用法

### 启动控制面与 Web 控制台

先构建前端静态产物，再用内置 Gridworld 适配器目录启动本地控制面：

```sh
npm run build --workspace @ludensagent/web
node packages/control-plane/src/cli.ts serve \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts
```

服务默认监听 `http://127.0.0.1:7777`，检测到 `apps/web/dist` 时会自动同源托管控制台。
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

前端开发阶段可在保持 `serve` 运行的同时执行 `npm run dev --workspace @ludensagent/web`，Vite 会自动将 `/api` 代理至 `http://127.0.0.1:7777`。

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

## 接入游戏适配器

游戏通过 `GameAdapterModule` 模块接入，可通过安装向导插件安装器加载，或在操作者目录文件中静态声明；数据包清单 `ludens.game.json` 仅承载数据。安装包或注册技能不会隐式授予执行权限（Grant）。

```ts
import { defineAdapterCatalog } from "@ludensagent/composition/packages";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

export default defineAdapterCatalog([createGridworldAdapterModule()]);
```

- 内置参考目录：[`examples/control-plane/adapters.catalog.ts`](examples/control-plane/adapters.catalog.ts)
- 外部 Minecraft 适配器目录模板：[`examples/control-plane/adapters.catalog.minecraft.ts`](examples/control-plane/adapters.catalog.minecraft.ts)

## 配置

控制面配置按以下优先级解析：`CLI/API 参数 > 环境变量 > <data>/config.json > 默认值`。
安全开关（`--allow-remote`、`--no-auth`）仅允许显式传参，不会从配置文件或环境变量读取。

| 配置项 | 默认值 | 环境变量 | `config.json` 键名 |
|---|---|---|---|
| 监听地址 | `127.0.0.1` | `LUDENS_CONTROL_HOST` | `host` |
| 监听端口 | `7777` | `LUDENS_CONTROL_PORT` | `port` |
| 静态控制台目录 | `apps/web/dist`（存在时） | `LUDENS_CONTROL_STATIC` | `staticDir` |
| 最大请求体 | `1 MiB` | `LUDENS_CONTROL_MAX_BODY_BYTES` | `maxBodyBytes` |
| 幂等键 TTL | `600000 ms` | `LUDENS_CONTROL_IDEMPOTENCY_TTL_MS` | `idempotencyTtlMs` |
| 幂等键上限 | `1000` | `LUDENS_CONTROL_IDEMPOTENCY_MAX_ENTRIES` | `idempotencyMaxEntries` |
| 审计日志轮转大小 | `5 MiB` | `LUDENS_CONTROL_AUDIT_MAX_BYTES` | `auditMaxBytes` |
| 世界代次 | 隐式 `default` | `LUDENS_WORLD_GENERATION` | `worldGeneration` |

## 测试与验证

以下检查均在本地离线运行，无需真实游戏服务器或模型 API Key：

```sh
# 全工作区类型检查与单元测试
npm run typecheck
npm test

# 运行单个工作区测试
npm run test --workspace @ludensagent/core
npm run test --workspace @ludensagent/web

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
| [examples/mind-runtime/README.md](examples/mind-runtime/README.md) | MindRuntime 本地示例说明与报告解读。 |

## 已知限制

- 后端各包目前在 Node.js 24 上直接运行 `.ts` 源码，暂不产出 `dist` 构建文件或对外发布的 npm 包。
- 适配器运行时采用静态链接信任模型，新增或升级适配器需要修改目录依赖并重启控制面，manifest 不会在运行时加载可执行代码。
- 控制面默认仅面向本机回环（`127.0.0.1`）使用，远程 TLS 终止与反向代理鉴权不在 v1 范围内。
- 离线单元测试与脚本示例仅验证框架机制，不替代真实模型自主性、真实游戏环境与实际缓存收益的在线评估。

## 引用

如果你的研究或工程项目使用了 Ludens，欢迎引用本仓库（也可通过仓库右侧由 [`CITATION.cff`](CITATION.cff) 生成的 **Cite this repository** 按钮一键复制）：

```bibtex
@software{ludens2026,
  title  = {Ludens: A Game-Agnostic Autonomous Game Agent Framework},
  author = {{Ludens Agent Contributors}},
  year   = {2026},
  url    = {https://github.com/LudensAgent/Ludens}
}
```

## 许可证

Ludens 采用 **Apache-2.0 协议** 开源，完整条款与归属声明见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

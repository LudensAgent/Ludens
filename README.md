<div align="center">

# Ludens

**A Game-Agnostic Autonomous Game Agent Framework**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Architecture](https://img.shields.io/badge/Architecture-Layered%20Monorepo-4B5563)](#architecture)

[Overview](#overview) · [Features](#features) · [Architecture](#architecture) · [Getting Started](#getting-started) · [Usage](#usage) · [Documentation](#documentation) · [Contributing](#contributing)

</div>

---

## Table of Contents

- [Overview](#overview)
- [Core Principles](#core-principles)
- [Features](#features)
- [Architecture](#architecture)
  - [Repository Layout](#repository-layout)
- [Getting Started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
  - [Verify Installation](#verify-installation)
- [Usage](#usage)
  - [Control Plane & Web Console](#control-plane--web-console)
  - [Single-Session Gridworld Example](#single-session-gridworld-example)
  - [Programmatic MindRuntime](#programmatic-mindruntime)
  - [Integrating a Game Adapter](#integrating-a-game-adapter)
- [Testing & Benchmarks](#testing--benchmarks)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

---

## Overview

**Ludens** is a modular, game-agnostic framework for building autonomous game Agents. Rather than scripting hardcoded gameplay loops or binding cognitive logic to a single game SDK, Ludens separates a reusable **Mind Runtime**, **Capability/Skill System**, **Cognitive & Information Resources**, and **Execution Runtime** from game-specific **Adapters**, unified through an **Application Composition** layer, a local **HTTP/SSE Control Plane**, and a **Web Console**.

> **Core Principle:** The framework provides reliable, composable capabilities, facts, constraints, and feedback. The Agent chooses its goals, strategies, trade-offs, and learning direction.

---

## Core Principles

- **Agent Autonomy First:** Gameplay decisions—goals, destinations, tools, resource investment, risk tolerance, and strategy changes—belong exclusively to the Agent. Execution assistance executes only Agent-delegated bounded operations and reports blockers and evidence instead of taking over gameplay.
- **Game-Agnostic Core:** `@ludens/core`, `@ludens/capabilities`, `@ludens/cognitive-resources`, and `@ludens/execution` have no dependency on any specific game SDK, item name, recipe, or gameplay flow. Optional game concepts (inventory, crafting, spatial maps, clocks, social systems) stay optional.
- **Evidence Over Claims:** The runtime distinguishes request acceptance, execution start, execution completion, observed state change, and goal completion, as well as online/observing, paused, and offline states.
- **Explicit Trust Boundaries:** Adapter runtimes are statically linked via an operator-provided catalog (`defineAdapterCatalog`); package manifests (`ludens.game.json`) carry data only. Installing a package or registering a skill never implicitly grants execution permissions.
- **Cache-Aware Context Engineering:** Deterministic context assembly with cache-ordered request layout, token hysteresis for conversation history, progressive tool-package disclosure, and bounded context workspaces.

---

## Features

- **Mind Runtime (`@ludens/core`)**
  - Single authoritative runtime factory (`createMindRuntimeInst`) managing Sessions, Runs, and the Agent Loop.
  - Dual reasoning profiles (`fast` and `deliberate`) with explicit budgets and operator mode control.
  - Deterministic Context Engine with progressive tool-package disclosure (`all` / `progressive`), ContextState workspace, distillation, and projection.
  - Event/Wakeup queue (P5), External Execution Journal & Notice delivery (P6), Resource Service (P7), Hooks, Metrics, and bounded Subagents (P8).
  - Built-in `openai-compatible` and `deepseek` LLM providers.
- **Capability & Skill System (`@ludens/capabilities`)**
  - Append-only registry for `base` and `derived` skills with content hashing and publication gates.
  - Declarative IR and sandboxed JS skill validation, dependency resolution, and on-demand discovery.
  - Skill evolution helpers for derivation, merging, conflict analysis, comparison, and profiling.
- **Cognitive & Information Resources (`@ludens/cognitive-resources`)**
  - On-demand **Memory** (local SQLite and Hindsight backends) and read-only **Knowledge** (SQLite + Markdown ingestion) providers.
  - Conflict-preserving **World Model** and bounded **Spatial Cognition** (`SpatialFactsPort`).
  - **General Cognitive Core** (L5.5) organizing projects, planning, design, blueprints, construction, assessment, affect, economics, environment, and learning records.
- **Skill Execution Runtime (`@ludens/execution`)**
  - Game-agnostic L4 execution layer built around the narrow `SkillAdapterPort` contract.
  - Admission checks, grant authority enforcement, effect reservation/settlement ledgers, and budget tracking.
  - Checkpointed IR/JS execution with file- or memory-backed material stores and restart progress replay.
- **Application Composition (`@ludens/composition`)**
  - Static adapter catalog, manifest package loader, install saga, and ref-counted Adapter Host/Lease lifecycle.
  - Shared deployment stores, per-Session runtime assembly, Session Driver, Session Supervisor, learning detectors, and skill lifecycle hooks.
- **Control Plane & Web Console (`@ludens/control-plane`, `@ludens/console`)**
  - Local HTTP/SSE operator API (`ludens serve`), process supervisor (`ludens supervise`), and background daemon (`ludens daemon <start|stop|restart|status>`).
  - Bearer token authentication, one-time SSE stream tickets, mandatory `Idempotency-Key` enforcement on mutations, and redacted JSONL audit logs.
  - React + Vite + Three.js Web Console featuring Overview, Live Sessions (Mind, LLM traces, Runs, Skill Metrics), 3D Voxel Atlas, Blueprints Viewer, Adapters, Models, Agent Profiles, and Audit Log.

---

## Architecture

```text
┌──────────────────────────────── Web Console (apps/console) ────────────────────────────────┐
│ Overview · Sessions (Mind / LLM / Runs / Skill Metrics) · 3D Voxel Atlas · Blueprints      │
│ Adapters · Models · Profiles · Audit Log                                                   │
└─────────────────────────▲────────────────────────────────────────┬─────────────────────────┘
                    SSE Event Stream                           REST API
┌─────────────────────────┴────────────────────────────────────────▼─────────────────────────┐
│ Control Plane (@ludens/control-plane)                                                      │
│ HTTP/SSE Server · Bearer Auth & Stream Tickets · Idempotency · Daemon/Supervisor · Audit   │
└─────────────────────────▲────────────────────────────────────────┬─────────────────────────┘
                          │ In-process calls                       │
┌─────────────────────────┴────────────────────────────────────────▼─────────────────────────┐
│ Application Composition (@ludens/composition)                                              │
│ Static Adapter Catalog · Package Loader · Host/Lease Manager · Shared Stores               │
│ Per-Session MindRuntime Assembly · Session Driver · Learning & Skill Lifecycle Hooks       │
└──┬───────────────────────┬─────────────────────────┬───────────────────────┬───────────────┘
   │                       │                         │                       │
@ludens/core        @ludens/capabilities    @ludens/cognitive-resources   @ludens/execution
   ▲                                                                         ▲
   │ GameAdapterPort view                            SkillAdapterPort view   │
   └───────────────────────── Adapter Lease ◄── Adapter Host ────────────────┘
                                                     ▲
                             GameAdapterModule (statically linked adapter)
                    e.g. @ludens/gridworld-adapter (built-in), @ludens/minecraft-adapter
```

### Repository Layout

| Path | Package / Purpose |
|---|---|
| `packages/core` | `@ludens/core` — MindRuntime (L7), Session/Run loop, Context Engine (P3), Reasoning (P4), Events/Wakeup (P5), Execution Runtime (P6), Resource Service (P7), Hooks/Subagents/Metrics (P8), Tool Packages, Providers. |
| `packages/capabilities` | `@ludens/capabilities` — Game-agnostic skill contracts, registry, IR/JS validation, discovery, resolution, and evolution (L6). |
| `packages/cognitive-resources` | `@ludens/cognitive-resources` — Memory, Knowledge, World Model, Spatial Cognition, and General Cognitive Core (L5). |
| `packages/execution` | `@ludens/execution` — Skill execution runtime, `SkillAdapterPort`, admission/grants, budgets, IR/JS runners, material store, and replay (L4). |
| `packages/composition` | `@ludens/composition` — Application composition root, adapter catalog/host/lease, shared deployment stores, per-Session assembly, and Session Driver. |
| `packages/control-plane` | `@ludens/control-plane` — Local HTTP/SSE operator control plane, CLI (`ludens`), authentication, idempotency, process supervision, and audit log. |
| `packages/testing/gridworld-adapter` | `@ludens/gridworld-adapter` — Minimal self-contained gridworld reference adapter used to test and demonstrate composition contracts. |
| `apps/console` | `@ludens/console` — Operator Web Console built with React 18, Vite, Three.js, and SQLite WASM. |
| `examples/` | Runnable examples for `MindRuntime`, single-session Gridworld composition, Control Plane adapter catalogs, and P8 diagnostics. |
| `scripts/` | Operator verification scripts (`console-smoke.mjs`, `supervise.mjs`, `verify-capabilities-package.mjs`). |
| `docs/` | Architecture specs, 34 ADRs (`docs/adr/`), LIPs (`docs/lips/`), runtime guides, and operation manuals. |

---

## Getting Started

### Prerequisites

- **Node.js `>= 24`** (verified on `v24.14.1`). Backend workspaces execute `.ts` source files directly using Node 24's native TypeScript type stripping; there is no JavaScript `dist` build step for `packages/*`.
- **npm `>= 10`** (npm workspaces).

> **Note on optional local adapter tarballs:** The root `package.json` includes local `file:../...` references for external Minecraft reference artifacts (`@ludens/minecraft-adapter` and `curio-minecraft-3d-memory`). If you are setting up Ludens standalone without those sibling tarballs, remove those optional entries from `package.json` before running `npm install`, or see the [Minecraft Adapter Deployment Manual](docs/extensions/minecraft-adapter-deployment.md).

### Installation

```bash
git clone https://github.com/LudensAgent/Ludens.git
cd Ludens
npm install
```

### Verify Installation

All verification commands below run locally with no network access, real game server, or LLM API key required:

```bash
# 1. Typecheck all workspaces
npm run typecheck

# 2. Run the full test suite across all workspaces
npm test

# 3. Run the scripted MindRuntime reference examples
node examples/mind-runtime/cognition.ts
node examples/mind-runtime/cognition.ts --event
node examples/mind-runtime/cognition.ts --deny-work

# 4. Build the Web Console and run the end-to-end Control Plane smoke script
npm run build --workspace @ludens/console
node scripts/console-smoke.mjs
```

---

## Usage

### Control Plane & Web Console

Build the Web Console bundle once (served automatically by the Control Plane from `apps/console/dist`):

```bash
npm run build --workspace @ludens/console
```

Start the Control Plane with the built-in Gridworld adapter catalog:

```bash
node packages/control-plane/src/cli.ts serve \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts
```

- **Default URL:** `http://127.0.0.1:7777`
- **Authentication:** On first start, a bearer token is generated at `<data-dir>/secrets/console-token` (never printed to stdout). Pass `--no-auth` only for local debugging on loopback.
- **Process Supervision & Daemon:**
  ```bash
  # Supervised foreground process with stall detection and crash restarts
  node packages/control-plane/src/cli.ts supervise \
    --data ./.ludens-dev \
    --catalog ./examples/control-plane/adapters.catalog.ts

  # Background daemon management
  node packages/control-plane/src/cli.ts daemon start \
    --data ./.ludens-dev \
    --catalog ./examples/control-plane/adapters.catalog.ts
  node packages/control-plane/src/cli.ts daemon status --data ./.ludens-dev
  node packages/control-plane/src/cli.ts daemon stop --data ./.ludens-dev
  ```
- **Console Dev Server (hot reload):** With `ludens serve` running on port `7777`, run `npm run dev --workspace @ludens/console` — Vite proxies `/api` requests to `http://127.0.0.1:7777`.

See [docs/extensions/control-plane-api.md](docs/extensions/control-plane-api.md) for all CLI flags, environment variables, HTTP endpoints, and SSE event streams.

### Single-Session Gridworld Example

Run a single composed Session against any OpenAI-compatible LLM endpoint using the built-in Gridworld adapter:

```bash
LUDENS_MODEL_BASE_URL="https://api.example.com/v1" \
LUDENS_MODEL_API_KEY="your-api-key" \
LUDENS_MODEL_FAST="your-fast-model" \
node examples/composition/run-gridworld.ts
```

Optional environment variables: `LUDENS_MODEL_ID`, `LUDENS_MODEL_DELIBERATE`, `LUDENS_DATA_DIR`, `LUDENS_PROMPT_CACHE_KEY`, and `LUDENS_PROMPT_CACHE_USER`.

### Programmatic MindRuntime

Use `createMindRuntimeInst` from `@ludens/core/runtime` to embed the minimal Mind Runtime directly:

```ts
import { createMindRuntimeInst } from "@ludens/core/runtime";
import { createInMemorySessionStorage } from "@ludens/core/session";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludens/core/reasoning";
import type { ContextPromptSource } from "@ludens/core/context";
import type { ModelProvider } from "@ludens/core/providers";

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

See [docs/runtime/mind-runtime.md](docs/runtime/mind-runtime.md) for progressive tool disclosure, ContextState workspaces, external execution, and recovery configurations (A0–A4).

### Integrating a Game Adapter

Games integrate with Ludens through statically linked `GameAdapterModule` packages and a declarative data manifest conforming to [`docs/architecture/schemas/ludens-game-manifest.schema.json`](docs/architecture/schemas/ludens-game-manifest.schema.json):

```ts
import { defineAdapterCatalog } from "@ludens/composition/packages";
import { createGridworldAdapterModule } from "@ludens/gridworld-adapter";

export default defineAdapterCatalog([createGridworldAdapterModule()]);
```

- **Reference minimal adapter:** [`packages/testing/gridworld-adapter`](packages/testing/gridworld-adapter) and [`examples/control-plane/adapters.catalog.ts`](examples/control-plane/adapters.catalog.ts)
- **External Minecraft adapter template & deployment:** [`examples/control-plane/adapters.catalog.minecraft.ts`](examples/control-plane/adapters.catalog.minecraft.ts) and [docs/extensions/minecraft-adapter-deployment.md](docs/extensions/minecraft-adapter-deployment.md)

---

## Testing & Benchmarks

```bash
# Typecheck all workspaces
npm run typecheck

# Run all workspace test suites
npm test

# Run tests for a single workspace
npm run test --workspace @ludens/core
npm run test --workspace @ludens/console

# Run Node native test coverage inside a backend workspace
cd packages/core
node --test --experimental-test-coverage "test/**/*.test.ts"

# Run the prompt-cache replay benchmark
npm run bench:cache --workspace @ludens/core
```

---

## Documentation

| Document | Description |
|---|---|
| [AGENTS.md](AGENTS.md) | Mandatory development principles, Agent autonomy boundaries, and review workflow. |
| [CODING_STANDARDS.md](CODING_STANDARDS.md) | Canonical code review standards, import rules, and testing requirements. |
| [docs/runtime/mind-runtime.md](docs/runtime/mind-runtime.md) | MindRuntime public API, configuration profiles (A0–A4), and lifecycle semantics. |
| [docs/extensions/control-plane-api.md](docs/extensions/control-plane-api.md) | Control Plane CLI, configuration, auth, REST endpoints, error codes, and SSE streams. |
| [docs/extensions/package-lifecycle-operation-manual.md](docs/extensions/package-lifecycle-operation-manual.md) | Adapter package installation, enablement, and lifecycle operation manual. |
| [docs/extensions/provider-operation-manual.md](docs/extensions/provider-operation-manual.md) | Model provider configuration and cache verification manual. |
| [docs/extensions/minecraft-adapter-deployment.md](docs/extensions/minecraft-adapter-deployment.md) | Deploying the external `@ludens/minecraft-adapter` reference module. |
| [docs/architecture/l3-game-integration-architecture.md](docs/architecture/l3-game-integration-architecture.md) | Game integration architecture and layer boundaries. |
| [docs/architecture/l3-composition-and-trust-boundary.md](docs/architecture/l3-composition-and-trust-boundary.md) | Application composition rules and executable-code trust boundary. |
| [docs/architecture/l5-cognitive-information-resources.md](docs/architecture/l5-cognitive-information-resources.md) | Cognitive and information resource architecture (Memory, Knowledge, World, Spatial). |
| [docs/lips/README.md](docs/lips/README.md) | Ludens Improvement Proposals (LIP) process and index. |
| [examples/mind-runtime/README.md](examples/mind-runtime/README.md) | Local MindRuntime composition checks and report interpretation. |

Architecture Decision Records (ADRs `0001`–`0034`) are maintained under [`docs/adr/`](docs/adr/).

---

## Contributing

Contributions are welcome. Before opening a pull request, please review:

1. **[AGENTS.md](AGENTS.md)** — Hard boundaries for Agent autonomy, game-agnostic design, and evidence semantics.
2. **[CODING_STANDARDS.md](CODING_STANDARDS.md)** — Type safety, package self-reference imports (`@ludens/core/<module>`), English inline code comments, and seam-based testing standards.
3. **[docs/lips/README.md](docs/lips/README.md)** — Use a LIP for significant architectural, protocol, or cross-module interface proposals.

Make sure `npm run typecheck` and `npm test` pass before submitting changes.

---

## License

`@ludens/core` specifies the **MIT License** in [`packages/core/package.json`](packages/core/package.json). A top-level `LICENSE` file has not yet been added to this repository.

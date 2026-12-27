<div align="center">
  <a href="https://ludensagent.com">
    <img src="assets/images/logo.png" alt="Ludens Logo" width="116" />
  </a>

  <h1>Ludens</h1>

  <p>
    <strong>A game-agnostic autonomous game Agent framework</strong>
  </p>

  <p>
    English · <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="https://doi.org/10.2139/ssrn.7799520"><img src="https://img.shields.io/badge/DOI-10.2139%2Fssrn.7799520-b31b1b?style=flat-square" alt="DOI: 10.2139/ssrn.7799520"></a>
    <a href="https://ludensagent.com"><img src="https://img.shields.io/badge/website-ludensagent.com-427be9?style=flat-square" alt="Website"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2563eb?style=flat-square" alt="License: Apache-2.0"></a>
    <img src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square" alt="Node.js 24+">
    <img src="https://img.shields.io/badge/typescript-5.9-3178C6?style=flat-square" alt="TypeScript 5.9">
    <img src="https://img.shields.io/badge/workspaces-8-4B5563?style=flat-square" alt="npm Workspaces">
  </p>

  <p>
    <a href="#quick-start">Quick Start</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#paper">Paper</a> ·
    <a href="#documentation">Documentation</a> ·
    <a href="https://github.com/LudensAgent/Ludens/issues">Report Bug</a>
  </p>
</div>

<details>
  <summary><strong>Table of Contents</strong></summary>

- [Quick start](#quick-start)
  - [Option 1: Install via npm (Recommended)](#option-1-install-via-npm-recommended)
  - [Option 2: Install from Git source](#option-2-install-from-git-source)
- [About Ludens](#about-ludens)
  - [Architecture](#architecture)
  - [Repository layout](#repository-layout)
- [Paper](#paper)
- [Features](#features)
- [Advanced usage](#advanced-usage)
  - [Run the Control Plane and Web Console](#run-the-control-plane-and-web-console)
  - [Run the single-session Gridworld example](#run-the-single-session-gridworld-example)
  - [Embed MindRuntime directly](#embed-mindruntime-directly)
- [Integrating a game adapter](#integrating-a-game-adapter)
- [Configuration](#configuration)
- [Testing and verification](#testing-and-verification)
- [Documentation](#documentation)
- [Known limitations](#known-limitations)
- [Citation](#citation)
- [License](#license)

</details>

## Quick start

Requires **Node.js 24+** (`>=22.15.0`, verified on `v24.14.1`) and **npm 10+**.

> Using an AI coding agent to install and verify Ludens? Point it to [`INSTALL.md`](INSTALL.md).

### Option 1: Install via npm (Recommended)

```sh
npm install -g @ludensagent/ludens
ludens
```

Or run directly without a global install:

```sh
npx @ludensagent/ludens
```

### Option 2: Install from Git source

Backend workspaces run `.ts` source directly via Node 24 native type stripping without a build step:

```sh
git clone https://github.com/LudensAgent/Ludens.git
cd Ludens
npm install
npm start
```

On first interactive launch, Ludens prompts once for a data directory (default `~/.ludens`, decoupled from the install folder) and remembers your choice; override anytime with `--data <dir>` or `LUDENS_DATA_DIR`.

> `@ludensagent/web` depends on the published `@ludensagent/minecraft-3d-memory@0.12.5` package for offline Voxel Atlas pathfinding preview. To connect a live Minecraft Java 1.20.1 server, install `@ludensagent/minecraft-adapter` via the built-in Setup Wizard or [`examples/control-plane/adapters.catalog.minecraft.ts`](examples/control-plane/adapters.catalog.minecraft.ts).

## About Ludens

Ludens is a game-agnostic autonomous game Agent framework built as a TypeScript monorepo.
It separates a reusable cognitive runtime, skill system, memory/knowledge resources and execution engine
from game-specific adapters, assembled behind an application composition layer, a local HTTP/SSE control plane
and a Web Console.

The framework provides reliable, composable capabilities, facts, constraints and feedback;
the Agent chooses its own goals, strategies, trade-offs and learning direction.
Gameplay loops, walkthroughs and rescue strategies are never hardcoded into the core.
Execution results separate request acceptance, execution completion, observed state change and goal completion,
and adapter runtimes are linked statically through an operator-controlled catalog rather than loaded from manifests.

Completed read-only skills include their scoped output in the first reply
when the full report is at most 4,000 bytes. For larger reports, the reply
shows a compact summary and a `skill__result` call. With the execution ID
and `includeContinuation: true`, `skill__result` returns up to 12,000 bytes
of JSON per page. Each partial page includes a next-page call with the cursor.
Progress tracks marked `presentation: "counts"` show observed quantities
without a denominator.

During a running sequence the tool receipt, current execution observation and
authorized `skill__result` read can show the latest direct step outcomes.
A failed step may coexist with a running sequence when the caller chose to
continue. If a predecessor fails or is cancelled, the cleared follow-up notice
includes the cause when available and a bounded preview of the queued inputs.
The follow-up was never dispatched. No retry is scheduled.

A deferred fast-mode stage close identifies proposed drops, remaining checklist
items and any required top-level `revisionReason`. The caller decides whether
to submit the changes again. A rejected close saves no draft.

### Architecture

![Ludens L0-L5 architecture: Web Console and Control Plane (L5), Application Composition Kernel (L4), Mind Runtime (L3), Domain Foundation packages (L2), Game Adapters (L1), and External Game Worlds (L0)](assets/images/architecture.svg)

### Repository layout

| Path | Package | Layer | Role |
|---|---|---|---|
| [`apps/web`](apps/web) | `@ludensagent/web` | L5 · Web UI | React 18 + Vite 8 + Three.js operator console (8-tab Sessions, 3D Voxel Atlas, Blueprint Studio, management & audit). |
| [`packages/control-plane`](packages/control-plane) | `@ludensagent/control-plane` | L5 · Control Plane | Local HTTP/SSE operator API (`/api/v1`), `ludens` CLI (`setup`/`serve`/`supervise`/`daemon`), auth, idempotency, token bucket stats, `steh-telemetry` and audit log. |
| [`packages/composition`](packages/composition) | `@ludensagent/composition` | L4 · Composition Kernel | Sole production `createMindRuntimeInst` assembly point, adapter catalog/host/lease, shared stores, SessionService/Driver/Supervisor and lifecycle hooks. |
| [`packages/core`](packages/core) | `@ludensagent/core` | L3 · Mind Runtime | Game-agnostic cognitive core: Agent Loop, Context Engine, Reasoning, P5–P8 subsystems, F4/F5 disclosure & workspace, and LLM Providers. |
| [`packages/capabilities`](packages/capabilities) | `@ludensagent/capabilities` | L2 · Domain (Capabilities) | Skill contracts, append-only registry, Schema-1 IR & `ludens.skill-js` AST validation, discovery, resolution and evolution. |
| [`packages/execution`](packages/execution) | `@ludensagent/execution` | L2 · Domain (Execution) | `SkillAdapterPort`, admission/grants, budgets, effect ledger, IR interpreter, isolated Worker `js-runner`, checkpoints, material store and replay. |
| [`packages/cognitive-resources`](packages/cognitive-resources) | `@ludensagent/cognitive-resources` | L2 · Domain (Cognition) | Memory (SQLite/Hindsight), Knowledge (FTS5), World Model, Spatial Cognition, 5D Affect, General Cognitive Core and learning records. |
| [`packages/testing/gridworld-adapter`](packages/testing/gridworld-adapter) | `@ludensagent/gridworld-adapter` | L1 · Game Adapter (Ref) | Neutral 8×8 gridworld adapter used to test composition contracts and run offline smoke checks against an in-process L0 world. |
| [`examples`](examples) | — | Examples | Runnable `MindRuntime`, single-session Gridworld, Control Plane adapter catalog and P8 diagnostics examples. |
| [`scripts`](scripts) | — | Scripts | Launcher and verification scripts (`setup.mjs`, `console-smoke.mjs`, `supervise.mjs`, `verify-capabilities-package.mjs`). |

## Paper

**Ludens: A Game-Agnostic, Autonomy-Preserving Runtime for Long-Horizon Real-Time LLM Agents**  
Chenxi Xiong (2026) — [DOI: `10.2139/ssrn.7799520`](https://doi.org/10.2139/ssrn.7799520) · [SSRN](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7799520) · [Project Page](https://ludensagent.com) · [BibTeX](#citation)

## Features

- **Control Plane & Web Console (`@ludensagent/control-plane`, `@ludensagent/web`)**: zero-framework `node:http` REST/SSE operator API (`serve`, `supervise`, `daemon`), bearer authentication, one-time SSE tickets, mandatory `Idempotency-Key` on mutations, `steh-telemetry`, redacted JSONL audit logging and IPC daemon supervision, paired with a React 18 + Vite 8 + Three.js console (Overview, 8-tab Session observer with Affect/Agenda/LLM Traces/Skill Metrics, 3D Voxel Atlas, Blueprint Studio, Adapters, Models, Profiles and Audit Log).
- **Application Composition Kernel (`@ludensagent/composition`)**: sole production caller of `createMindRuntimeInst`; manages the static adapter catalog, manifest package loader and install saga, ref-counted Adapter Host/Lease lifecycle, shared deployment stores, SessionService/Driver/Supervisor, AffectController, PeerChat, Reflex, learning detectors and skill lifecycle hooks.
- **Mind Runtime (`@ludensagent/core`)**: game-agnostic cognitive core orchestrating Sessions, Runs, the Agent Loop, `fast` / `deliberate` reasoning with urgent event preemption, ADR-0030/0031 cache-ordered Context Engine with 80% history token hysteresis, F4 progressive tool-package disclosure, F5 workspace/agenda/distillation, Event/Wakeup queues (P5), Execution Journal & Notices (P6), Resource Service (P7), Hooks, Metrics, Subagents (P8) and built-in `openai-compatible` / `deepseek` providers.
- **Capabilities (`@ludensagent/capabilities`)**: zero internal workspace dependencies; exact `SkillRef`, append-only registry for `base` and `derived` skills with publication gates, Schema-1 IR and `ludens.skill-js` AST static validation, scalar input constraints (ADR-0032), one-shot sequences (ADR-0033), discovery, resolution and evolution helpers.
- **Skill Execution Engine (`@ludensagent/execution`)**: depends only on `@ludensagent/capabilities`; built around `SkillAdapterPort` with 5-tuple admission, per-operation Grant re-checks, budgets, effect reservation/settlement ledgers, Schema-1 IR interpreter, isolated Worker `js-runner`, two-phase checkpoints, material stores and orphan fencing/progress replay.
- **Cognitive & Information Resources (`@ludensagent/cognitive-resources`)**: zero internal workspace dependencies; on-demand SQLite + Hindsight HTTP Memory, SQLite FTS5 / Markdown Knowledge, conflict-preserving World Model, 6-representation Spatial Cognition (`SpatialFactsPort`), 5D Affect model, General Cognitive Core (projects, planning, design, blueprints, construction, assessment, economics, environment) and learning control records.
- **Built-in Reference Adapter (`@ludensagent/gridworld-adapter`)**: self-contained 8×8 gridworld adapter (3 base skills, fault injection, progress replay, spatial voxels and `ludens.game.json` manifest) for verifying composition contracts and end-to-end smoke runs without an external game server.

## Advanced usage

### Run the Control Plane and Web Console

Build the console static bundle once, then launch the local Control Plane against the built-in Gridworld catalog:

```sh
npm run build --workspace @ludensagent/web
node packages/control-plane/src/cli.ts serve \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts
```

The server listens on `http://127.0.0.1:7777` and serves `apps/web/dist` automatically when present.
On first start it generates a bearer token at `<data-dir>/secrets/console-token` (never printed to stdout).
Use `--no-auth` only for local loopback debugging.

For supervised restarts or background daemon management:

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

During frontend development, run `npm run dev --workspace @ludensagent/web` alongside `serve`; Vite proxies `/api` requests to `http://127.0.0.1:7777`.

### Run the single-session Gridworld example

To drive one composed Session with an OpenAI-compatible LLM endpoint:

```sh
LUDENS_MODEL_BASE_URL="https://api.example.com/v1" \
LUDENS_MODEL_API_KEY="your-api-key" \
LUDENS_MODEL_FAST="your-fast-model" \
node examples/composition/run-gridworld.ts
```

Optional environment variables: `LUDENS_MODEL_ID`, `LUDENS_MODEL_DELIBERATE`, `LUDENS_DATA_DIR`, `LUDENS_PROMPT_CACHE_KEY` and `LUDENS_PROMPT_CACHE_USER`.

### Embed MindRuntime directly

`createMindRuntimeInst` in `@ludensagent/core/runtime` is the single authoritative runtime factory:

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

### Inspecting work across turns

A deferred fast-mode stage request creates no stage. When there is an
unambiguous open project, the first deferred request per project in that
fast run is retained as a historical draft. Same-run retries do not overwrite
it. A later run may replace it. After an ambiguous request, an explicit
`parentWorkspaceId` can identify the project for the draft. Use `context__workspace` with `operation: "read"`, the project
`workspaceId` and `draftOnly: true` to inspect it. Only an explicit request
can create a stage. An update with `clearDraft: true` removes the draft.
Read past findings with `findingQuery` (ID, text or evidence reference),
`findingPage` starting at 1 and `limit`. Recheck time-sensitive claims.
Checklist `mark_done` accepts `text` or `note` as a report. Its separate
`evidence` field is supplied by the caller and does not independently verify a goal.

The score trend breaks the line when the evaluation source or visibility
changes. This makes different observation scopes visible without changing scores.

## Integrating a game adapter

Adapters are `GameAdapterModule` packages loaded via the Setup Wizard plugin installer or declared statically in an operator-owned catalog file. Package manifests (`ludens.game.json`) carry data only; installing a package or registering a skill never creates an execution grant.

```ts
import { defineAdapterCatalog } from "@ludensagent/composition/packages";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

export default defineAdapterCatalog([createGridworldAdapterModule()]);
```

- Reference built-in catalog: [`examples/control-plane/adapters.catalog.ts`](examples/control-plane/adapters.catalog.ts)
- External Minecraft adapter catalog template: [`examples/control-plane/adapters.catalog.minecraft.ts`](examples/control-plane/adapters.catalog.minecraft.ts)

## Configuration

Control-plane settings resolve in the order `CLI/API flag > environment variable > <data>/config.json > default`.
Safety switches (`--allow-remote`, `--no-auth`) are explicit-only and are never read from files or environment variables.

| Setting | Default | Environment variable | `config.json` key |
|---|---|---|---|
| Host | `127.0.0.1` | `LUDENS_CONTROL_HOST` | `host` |
| Port | `7777` | `LUDENS_CONTROL_PORT` | `port` |
| Static console dir | `apps/web/dist` (if built) | `LUDENS_CONTROL_STATIC` | `staticDir` |
| Max request body | `1 MiB` | `LUDENS_CONTROL_MAX_BODY_BYTES` | `maxBodyBytes` |
| Idempotency TTL | `600000 ms` | `LUDENS_CONTROL_IDEMPOTENCY_TTL_MS` | `idempotencyTtlMs` |
| Idempotency entries | `1000` | `LUDENS_CONTROL_IDEMPOTENCY_MAX_ENTRIES` | `idempotencyMaxEntries` |
| Audit rotation size | `5 MiB` | `LUDENS_CONTROL_AUDIT_MAX_BYTES` | `auditMaxBytes` |
| World generation | implicit `default` | `LUDENS_WORLD_GENERATION` | `worldGeneration` |

## Testing and verification

All automated checks below run locally without a live game server or paid LLM API:

```sh
# Typecheck and test all workspaces
npm run typecheck
npm test

# Run tests for a single workspace
npm run test --workspace @ludensagent/core
npm run test --workspace @ludensagent/web

# Node native coverage inside a backend workspace
node --test --experimental-test-coverage "packages/core/test/**/*.test.ts"

# Scripted MindRuntime mechanism checks (direct input, game event, permission denial)
node examples/mind-runtime/cognition.ts
node examples/mind-runtime/cognition.ts --event
node examples/mind-runtime/cognition.ts --deny-work

# End-to-end Control Plane + Web Console smoke run (requires built console)
node scripts/console-smoke.mjs

# Prompt-cache replay benchmark
npm run bench:cache --workspace @ludensagent/core
```

Automated suites and scripted examples verify contracts, state transitions, permission boundaries, persistence/recovery and SSE framing. They do not measure real-model decision quality, live game performance or provider billing.

## Documentation

| Document | Scope |
|---|---|
| [INSTALL.md](INSTALL.md) | Agent-executable installation and verification runbook (`OBJECTIVE`, `DONE WHEN`, guardrails). |
| [AGENTS.md](AGENTS.md) | Mandatory development rules, Agent autonomy boundaries and review workflow. |
| [CODING_STANDARDS.md](CODING_STANDARDS.md) | Code review standards, `@ludensagent/core/<module>` import rules and testing seams. |
| [examples/mind-runtime/README.md](examples/mind-runtime/README.md) | Local MindRuntime examples and report interpretation. |

## Known limitations

- Backend packages run TypeScript source directly on Node.js 24 and do not currently emit `dist` bundles or published npm artifacts.
- Adapter runtimes must be statically linked into the operator catalog and require a control-plane restart to add or upgrade; manifests cannot load executable code at runtime.
- The local Control Plane targets loopback deployments (`127.0.0.1`); remote TLS termination and reverse-proxy authentication are out of scope for v1.
- Offline unit tests and scripted examples validate framework mechanisms only; real-model autonomy, live game behavior and provider cache savings require separate live evaluations.

## Citation

If you use Ludens in your research or engineering work, please cite our paper (or use GitHub's **Cite this repository** button via [`CITATION.cff`](CITATION.cff)):

```bibtex
@misc{xiong2026ludens,
  title        = {Ludens: A Game-Agnostic, Autonomy-Preserving Runtime for Long-Horizon Real-Time LLM Agents},
  author       = {Xiong, Chenxi},
  year         = {2026},
  howpublished = {SSRN},
  doi          = {10.2139/ssrn.7799520},
  url          = {https://doi.org/10.2139/ssrn.7799520}
}
```

## License

Ludens is licensed under the **Apache License 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for details.

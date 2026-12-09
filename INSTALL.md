# ludens

> Ludens is a game-agnostic autonomous game Agent framework built as a Node.js 24+ TypeScript monorepo with a local HTTP/SSE Control Plane and React Web Console.

I want you to install and verify Ludens in my local environment. Execute the steps below autonomously. Stop and ask before taking any action marked **Ask first**, and report concrete command evidence for every check.

**OBJECTIVE:** Install all workspace dependencies, build the `@ludensagent/console` static bundle, and verify that typechecking, unit tests, native SQLite bindings, MindRuntime mechanism checks and the end-to-end Control Plane + Web Console smoke test all pass locally.
**DONE WHEN:** Every required check in Task 1 through Task 5 exits with status `0` and produces its expected evidence below.

## Guardrails

- Never print, log or commit `<data-dir>/secrets/console-token` or any model API key.
- Do not pass `--allow-remote` or `--no-auth` unless the user explicitly requests it.
- Do not delete or overwrite an existing deployment data directory (such as `.ludens-data/`).
- Do not edit `package.json` or `package-lock.json` without asking the user first.
- Never report a check as passed without running it and observing exit code `0`. Always distinguish `PASS`, `FAIL` and `NOT RUN`.

## TODO

- [ ] Task 1: Check runtime prerequisites (`node >= 24`, `npm >= 10`, `git`)
- [ ] Task 2: Locate or clone the repository and inspect optional local adapter tarballs
- [ ] Task 3: Install workspace dependencies and verify native `better-sqlite3` and package resolution
- [ ] Task 4: Build `@ludensagent/console` static assets
- [ ] Task 5: Run offline verification suite (`typecheck`, `test`, MindRuntime checks, `console-smoke.mjs`)
- [ ] Task 6 (Optional — Ask first): Start the local Control Plane on Gridworld or deploy an external adapter
- [ ] Task 7: Deliver the structured verification report

## Prerequisites

- **Node.js `>= 24`** (verified on `v24.14.1`; backend packages execute `.ts` source directly via Node 24 native type stripping)
- **npm `>= 10`** (npm workspaces)
- **Git**
- Native C++ build tools only if prebuilt binaries for `better-sqlite3` are unavailable for your OS/architecture

## Task 1: Check Runtime Prerequisites

Run:

```sh
node -v
npm -v
git --version
```

- Require Node.js `>= 24.0.0` and npm `>= 10.0.0`.
- If Node.js is below `24`, **stop and ask the user** to upgrade/switch to Node.js 24+ (for example via `nvm`, `fnm` or `volta`). Do not add `tsx`/`ts-node` workarounds or downgrade repository files.

## Task 2: Locate or Clone Repository & Inspect Optional Local Tarballs

1. Check whether the current working directory is the Ludens repository root (`package.json` has `"name": "ludens-agent"`). If not, clone it and enter the directory:
   ```sh
   git clone https://github.com/LudensAgent/Ludens.git
   cd Ludens
   ```
2. Inspect `package.json` for any local `file:` tarball entries and check whether they exist on disk:
   ```sh
   node -e "import { existsSync, readFileSync } from 'node:fs'; import { resolve } from 'node:path'; const pkg = JSON.parse(readFileSync('package.json', 'utf8')); for (const [k, v] of Object.entries(pkg.dependencies ?? {})) { if (typeof v === 'string' && v.startsWith('file:')) { const p = resolve(v.slice(5)); console.log(k, existsSync(p) ? 'FOUND' : 'MISSING', p); } }"
   ```
   - If there are no `file:` entries or every `file:` entry reports `FOUND`, continue directly to Task 3. (`@ludensagent/console` depends on the published `@ludensagent/minecraft-3d-memory@0.11.8` package from npm; `@ludensagent/minecraft-adapter` is installed separately only when connecting a live Minecraft server.)
   - If any `file:` entry reports `MISSING` (**Ask first**): stop and ask the user whether they want to:
     1. Build/place the external sibling tarballs first (see `docs/extensions/minecraft-adapter-deployment.md`), or
     2. Remove those local `file:` entries from `package.json` locally.

## Task 3: Install Dependencies & Verify Native Bindings

1. Install all workspace dependencies from the repository root:
   ```sh
   npm install
   ```
2. Verify `better-sqlite3` loads cleanly on Node 24:
   ```sh
   node -e "import('better-sqlite3').then(() => console.log('better-sqlite3: ok'))"
   ```
   If loading fails due to missing prebuilt binaries, verify C++ build tools are available and rebuild (`npm rebuild better-sqlite3`), or report the exact compiler error to the user.
3. Verify workspace package resolution and core capability contracts:
   ```sh
   node scripts/verify-capabilities-package.mjs
   ```

## Task 4: Build Web Console

Build the React + Vite console bundle (backend packages do not require a build step):

```sh
npm run build --workspace @ludensagent/console
```

Verify that `apps/console/dist/index.html` exists after the build completes.

## Task 5: Run Verification Suite

Run all required offline verification checks from the repository root. None of these require an external game server or LLM API key.

1. **Typecheck all 8 workspaces:**
   ```sh
   npm run typecheck
   ```
   Expected: exit code `0`.

2. **Run all workspace unit tests:**
   ```sh
   npm test
   ```
   Expected: exit code `0` with all workspaces passing.

3. **Run scripted MindRuntime mechanism checks:**
   ```sh
   node examples/mind-runtime/cognition.ts
   node examples/mind-runtime/cognition.ts --event
   node examples/mind-runtime/cognition.ts --deny-work
   ```
   Expected: all three commands exit `0`; `--deny-work` output reports `permission_denied`, zero executions and `needsHuman: true`.

4. **Run end-to-end Control Plane + Web Console smoke test:**
   ```sh
   node scripts/console-smoke.mjs
   ```
   Expected: exit code `0` (uses a temporary directory and scripted OpenAI-compatible stub, then cleans up automatically). The JSON summary includes timeline entries for `static index served`, `static asset served`, `spa fallback served` and `audit readable`.

## Task 6: Optional Live Control Plane Launch (Ask First)

Do not leave a background daemon running unless the user explicitly asks.

If the user asks to start a local Gridworld Control Plane + Console instance:

```sh
node packages/control-plane/src/cli.ts serve \
  --data ./.ludens-dev \
  --catalog ./examples/control-plane/adapters.catalog.ts
```

- Default URL: `http://127.0.0.1:7777`
- Bearer token file: `./.ludens-dev/secrets/console-token` (report the file path only; never print the token value).
- To verify liveness programmatically without printing the token, send an authenticated `GET http://127.0.0.1:7777/api/v1/health` request and confirm HTTP `200`.
- For deploying the external Minecraft adapter, follow `docs/extensions/minecraft-adapter-deployment.md`.

## Task 7: Report Verification Evidence

Return a concise summary using this structure:

```markdown
### Ludens Installation & Verification Report

- Environment: Node <version>, npm <version>, OS <platform>
- Optional local tarballs: <found / standalone mode>

| Check | Command | Status | Evidence |
|---|---|---|---|
| Native SQLite | `node -e "import('better-sqlite3')..."` | PASS / FAIL | ... |
| Package resolution | `node scripts/verify-capabilities-package.mjs` | PASS / FAIL | ... |
| Console build | `npm run build --workspace @ludensagent/console` | PASS / FAIL | `apps/console/dist/index.html` |
| Typecheck | `npm run typecheck` | PASS / FAIL | ... |
| Workspace tests | `npm test` | PASS / FAIL | pass/fail counts |
| MindRuntime checks | `examples/mind-runtime/cognition.ts` (3 modes) | PASS / FAIL | `--deny-work` denied / 0 exec |
| Control Plane smoke | `node scripts/console-smoke.mjs` | PASS / FAIL | static + SSE + audit verified |

Note: These checks verify local framework mechanics and contracts; live LLM behavior and external game servers are Not Run unless explicitly executed.
```

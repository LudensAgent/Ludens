# Ludens v0.1.1 — AI Agent Installation, Upgrade & Legacy Session Compatibility Guide

> **For AI coding agents** (Claude Code, Codex, Cursor, Antigravity, etc.) installing or upgrading **Ludens `v0.1.1`** for a user and preserving compatibility with existing (`v0.1.0` / pre-`v0.1.1`) Sessions.
>
> **For human players:** You do not need to run this runbook manually. Install Node.js `>= 22.15.0` (Node 24 LTS recommended), run `npm install -g @ludensagent/ludens@0.1.1 && ludens` (or `npm install && npm start` in a Git checkout), and use the built-in **Visual Setup Wizard** (`#/setup`), **Adapters** (`#/adapters`), and each Session's **Backup & Migration** drawer in the Web Console.

---

## Directive

Follow this guide to install or upgrade Ludens to **`v0.1.1`** safely and guide the user through **legacy Session compatibility** without data loss or silent upgrades. Treat this document as an operational runbook: inspect the environment first, pause at every **Ask first** gate before mutating existing user data or Sessions, and report verifiable command/API evidence at the end.

**OBJECTIVE:** Install or upgrade Ludens to `v0.1.1` (via the standalone `@ludensagent/ludens` npm CLI or the Git source monorepo), verify the runtime is healthy, preserve all existing `<dataDir>` plugins and pre-`v0.1.1` Sessions intact, and execute only user-approved backup, adapter coexistence, clone, migration, or rollback actions.

**DONE WHEN:**
1. Ludens `v0.1.1` is installed and verified (`ludens --version` reports `v0.1.1`, or Git source checks pass and `GET /api/v1/health` reports `"version": "0.1.1"`).
2. If upgrading an existing deployment, `<dataDir>` is confirmed, legacy plugins and Sessions are verified intact with explicit `adapterVersion` bindings, and any backup / adapter installation / Session migration or rollback requested by the user has completed with evidence.
3. No unapproved mutations, destructive deletions, or leaked secrets occurred, and a structured completion report is delivered.

---

## Guardrails

- **Never print, log, echo, or commit secrets** — including `<dataDir>/secrets/console-token` and any LLM API key. Report file paths only.
- **Never expose `--allow-remote` or weaken authentication** (`--no-auth` on `serve`) unless the user explicitly asks and understands the loopback-only scope (`127.0.0.1` by default).
- **Never delete, reset, overwrite, or merge an existing `<dataDir>`** (`~/.ludens`, `./data/local`, `./.ludens-dev`, etc.) or its `plugins/`, `sessions/`, `adapters/`, `backups/`, or `secrets/` subdirectories.
- **Never delete `<dataDir>/plugins/` before upgrading.** Existing `v0.1.0` flat plugins are adopted in place by `v0.1.1` so legacy Sessions keep their exact old adapter version.
- **Never hot-copy SQLite WAL files manually** (`cp`/`xcopy` on `world.sqlite`, `memory.sqlite`, or `spatial.sqlite` while Ludens or a Session is running). Always use the Control Plane Backup API (`VACUUM INTO` + WAL checkpoint + SHA-256 manifest).
- **Never silently upgrade or downgrade a Session**, and **never hand-edit `spec.json`, `state.json`, or `packages.json`** to bypass `v0.1.1` compatibility or downgrade protection.
- **Never mutate or rewrite Agent-authored Derived Skills** during migration; preflight scans are strictly read-only.
- **Never leave an unrequested background daemon running**, and **never report a check as `PASS` without observing exit code `0` or an HTTP `2xx` response**. Distinguish `PASS`, `FAIL`, and `NOT RUN`.

---

## Workflow Checklist (`TODO`)

- [ ] **Phase 1:** Verify runtime prerequisites (`Node.js >= 22.15.0`, `npm >= 10`, optional `git`)
- [ ] **Phase 2:** Discover installation mode (fresh vs. upgrade, npm CLI vs. Git source), running processes, and existing `<dataDir>`
- [ ] **Phase 3:** Install or upgrade Ludens to `v0.1.1` (Path A: npm CLI, or Path B: Git source)
- [ ] **Phase 4:** Verify `v0.1.1` installation (offline checks for Git source, and/or `/api/v1/health` liveness)
- [ ] **Phase 5:** Legacy Session & Plugin compatibility workflow (for existing `<dataDir>` deployments)
  - [ ] 5.1 Boot `v0.1.1` on the existing `<dataDir>` and verify legacy adoption & `adapterVersion` backfill
  - [ ] 5.2 Create consistent SQLite-safe baseline backups before any upgrade or migration
  - [ ] 5.3 (**Ask first**) Optionally install a newer adapter version side-by-side
  - [ ] 5.4 (**Ask first**) Choose per-Session strategy: keep old version, clone-and-try, or in-place upgrade
  - [ ] 5.5 Know atomic rollback & clone-from-backup recovery paths
- [ ] **Phase 6:** Fresh-install provisioning (if no existing setup is configured)
- [ ] **Phase 7:** Deliver the structured Installation & Compatibility Report

---

## Phase 1: Check Prerequisites

Run:

```sh
node -v
npm -v
git --version   # Required only for Path B (Git source)
```

Requirements:
- **Node.js `>= 22.15.0`** (required by `@ludensagent/ludens` for `node:module` `registerHooks`; **Node.js 24 LTS** recommended and verified on `v24.14.1` for native TypeScript type stripping in Git source mode).
- **npm `>= 10`** (bundled with Node.js).
- **Native C++ build tools** only if prebuilt binaries for `better-sqlite3` (`12.11.1`) are unavailable on the host OS/architecture.
- Optional (for live Minecraft play only, not required for installation or offline verification): **Minecraft Java Edition `1.20.1`** and an API key for an OpenAI-compatible LLM provider (DeepSeek, OpenAI, SiliconFlow, OpenRouter, or local Ollama).

If Node.js is below `22.15.0` (or below `24.0.0` for Git source without compatible type-stripping support), **stop and ask the user** to switch/upgrade Node.js (e.g., via `nvm`, `fnm`, or `volta`). Do not add `tsx`/`ts-node` workarounds or edit `package.json`.

---

## Phase 2: Discover Existing Installation, Processes & `<dataDir>`

Before installing or upgrading, inspect the machine read-only so you do not lose existing Sessions or collide with a running Control Plane.

1. **Check for an existing CLI or Git checkout:**
   ```sh
   ludens --version 2>/dev/null || true
   git status --short 2>/dev/null || true
   ```
   - If inside an existing Git checkout with uncommitted changes, **stop and ask the user** before switching branches or pulling. Never overwrite or reset user changes.

2. **Locate all candidate data directories (`<dataDir>`):**
   `ludens` and `scripts/setup.mjs` resolve `<dataDir>` in this exact order:
   1. Explicit `--data <dir>`
   2. `LUDENS_DATA_DIR` environment variable (supports leading `~`)
   3. Saved preference in `~/.ludens/launcher.json` (`{ "dataDir": "..." }`)
   4. Default `~/.ludens`

   > **Legacy `v0.1.0` pitfall:** Early pre-CLI source checkouts defaulted to `./data/local` inside the repository (and dev setups often used `./.ludens-dev`). Always inspect `~/.ludens/launcher.json`, `~/.ludens`, `$LUDENS_DATA_DIR`, and any repo-local `./data/local` to see where `sessions/`, `plugins/`, and `deployment/` actually live.

   If **more than one** directory contains `sessions/`, **Ask first** which `<dataDir>` is authoritative before starting `v0.1.1`.

3. **Check whether an older Ludens process or daemon is still running:**
   - Probe `GET http://127.0.0.1:7777/api/v1/health` (or the user's configured port) and, if `daemon` mode was used, check `ludens daemon status --data <dataDir>`.
   - A live Control Plane holds `<dataDir>/deployment/registry.json.lock` and open SQLite WAL handles. **Ask first** before stopping a running instance (especially if live Agent Sessions are active), and stop it cleanly (`Ctrl+C`, `POST /api/v1/sessions/:sessionKey/stop` then shutdown, or `ludens daemon stop --data <dataDir>`) before restarting on `v0.1.1`. Never manually delete active lock files.

4. **Confirm installation path (**Ask first** if ambiguous):**
   - **Path A — Standalone npm CLI (`@ludensagent/ludens@0.1.1`)**: Recommended for players and standard local deployments; no Git checkout or manual Web build required.
   - **Path B — Git Source Monorepo (`main` / tag `v0.1.1`)**: Recommended for developers, local source inspection, static adapter catalogs (`serve`/`supervise`/`daemon`), or running the full offline verification suite.

---

## Phase 3: Install or Upgrade to Ludens `v0.1.1`

### Path A: Standalone npm CLI (Recommended)

1. Install or upgrade globally to `v0.1.1`:
   ```sh
   npm install -g @ludensagent/ludens@0.1.1
   ```
   - Slow npm downloads in mainland China? Append `--registry https://registry.npmmirror.com`.
   - No global install desired? Run commands via `npx @ludensagent/ludens@0.1.1 ...`.

2. Verify the installed CLI version:
   ```sh
   ludens --version
   # Expected: @ludensagent/ludens v0.1.1
   ```

3. Start the local Control Plane non-interactively (bound to `127.0.0.1`, no browser popup, no stdin prompt):
   ```sh
   ludens setup --data <dataDir> --no-open --no-prompt --port 7777
   ```
   > **Note on `v0.1.1` standalone runtime:** The CLI bundles all 7 host workspace packages (`0.1.1`) under `dist/runtime/@ludensagent/<pkg>/` and pre-built Web Console assets under `dist/web/`. Host SemVer `peerDependencies` checks during adapter installs resolve cleanly against `0.1.1`.

---

### Path B: Git Source Monorepo (`main` / `v0.1.1`)

1. Clone or update a clean checkout to `v0.1.1`:
   ```sh
   # Fresh clone
   git clone https://github.com/LudensAgent/Ludens.git
   cd Ludens
   git checkout v0.1.1   # or stay on main if tracking latest v0.1.1 mainline

   # Existing clean checkout (verify `git status --short` is empty first!)
   git fetch --tags origin
   git checkout v0.1.1   # or git pull --ff-only origin main
   ```

2. Install workspace dependencies (this aligns `@ludensagent/web` with `@ludensagent/minecraft-3d-memory@0.12.5` and native `better-sqlite3@12.11.1`):
   ```sh
   npm install
   ```

3. Verify `better-sqlite3` loads cleanly on the active Node runtime:
   ```sh
   node -e "import('better-sqlite3').then(() => console.log('better-sqlite3: ok'))"
   ```
   If prebuilt binaries are missing, verify C++ build tools and run `npm rebuild better-sqlite3` (or report the exact build error to the user).

4. Build the Web Console (`apps/web/dist/index.html`; backend packages run `.ts` directly on Node 24 without a build step):
   ```sh
   npm run build:web
   ```
   Verify `apps/web/dist/index.html` exists. (Optional: run `npm run build:cli` if building the standalone `packages/cli/dist/` bundle.)

5. Start the local Control Plane non-interactively (when ready for Phase 5 or Phase 6):
   ```sh
   # Visual Setup / dynamic plugin mode (loopback no-auth by default; add --auth to enable bearer token)
   node scripts/setup.mjs --data <dataDir> --no-open --no-prompt --port 7777

   # Static catalog mode (bearer token auth enabled by default at <dataDir>/secrets/console-token)
   node packages/control-plane/src/cli.ts serve \
     --data <dataDir> \
     --catalog ./examples/control-plane/adapters.catalog.ts
   ```

---

## Phase 4: Verify the `v0.1.1` Installation

### Live Health Check (Path A & Path B)

Once the Control Plane is running, confirm it responds on loopback and reports `0.1.1`:

```sh
curl -sS http://127.0.0.1:7777/api/v1/health
```

Expected: HTTP `200` JSON with `"status": "ok"` and `"version": "0.1.1"`.
(When auth is enabled via `serve` or `setup --auth`, pass `-H "Authorization: Bearer $(cat <dataDir>/secrets/console-token)"` without printing the token.)

### Offline Verification Suite (Path B — Git Source)

All checks below run locally with zero external game server or LLM API key:

1. **Workspace package resolution & core capability contracts:**
   ```sh
   node scripts/verify-capabilities-package.mjs
   ```
2. **Typecheck all 8 workspaces:**
   ```sh
   npm run typecheck
   ```
3. **Run targeted `v0.1.1` multi-version & Session backup/migration tests (fast check):**
   ```sh
   node --test \
     packages/composition/test/packages-multiversion.test.ts \
     packages/composition/test/session-backup.test.ts \
     packages/control-plane/test/setup-routes.test.ts \
     packages/control-plane/test/session-backup-routes.test.ts
   ```
4. **Full workspace test suite (recommended for full source verification):**
   ```sh
   npm test
   ```
5. **Scripted MindRuntime mechanism checks:**
   ```sh
   node examples/mind-runtime/cognition.ts
   node examples/mind-runtime/cognition.ts --event
   node examples/mind-runtime/cognition.ts --deny-work
   ```
   Expected: all exit `0`; `--deny-work` reports `permission_denied`, zero executions, and `needsHuman: true`.
6. **End-to-end Control Plane + Web Console smoke test (requires `apps/web/dist`):**
   ```sh
   node scripts/console-smoke.mjs
   ```
   Expected: exit `0`; JSON output includes `static index served`, `static asset served`, `spa fallback served`, and `audit readable`.

---

## Phase 5: Legacy (`v0.1.0`) Session & Plugin Compatibility Guide

> **Read this entire section before touching any existing `<dataDir>`.** Ludens `v0.1.1` introduces multi-version adapter slots, peer-isolated companion dependencies, consistent SQLite backups, isolated Session cloning, guided unidirectional migration, and atomic rollback specifically so pre-`v0.1.1` saves never break on upgrade.

### How `v0.1.1` Preserves Old Deployments Automatically

1. **In-place adoption of legacy v1 flat plugins (`<dataDir>/plugins/plugins.json`):**
   - `v0.1.0` stored a flat v1 manifest (`{ "version": 1, "plugins": [...] }`) with packages under `<dataDir>/plugins/node_modules/`.
   - `v0.1.1` reads v1 manifests seamlessly and adopts those entries in place as `layout: "legacy-flat"` without moving files on disk.
   - Any **new** npm adapter version installed under `v0.1.1` is staged and promoted into its own isolated slot at `<dataDir>/plugins/versions/<packageId>/<version>/` with its pure-JS companion `peerDependencies` (such as `@ludensagent/minecraft-3d-memory`) isolated per version, while shared native addons (`better-sqlite3`) live once in parent `<dataDir>/plugins/node_modules/`.
   - Result: **an existing `0.1.0` adapter (`legacy-flat`) and a newly installed `0.1.1` adapter (`versioned`) coexist side-by-side.**

2. **Automatic legacy Session `adapterVersion` backfill (zero silent upgrades):**
   - On startup, `createControlPlaneApp` runs `sessions.backfillLegacyAdapterVersions()`.
   - Every pre-`v0.1.1` Session lacking `adapterVersion` in `sessions/<sessionKey>/spec.json` and `state.json` is automatically pinned to the **oldest installed version** of its `packageId` (for example `0.1.0`).
   - Each Session's layered Skill Registry filters deployment Base Skills strictly by its bound adapter version's `allowedBaseRefs`, so installing a newer adapter version never leaks new Base Skills into an older Session or mutates its Agent-authored Derived Skills.
   - **Critical ordering rule:** Boot `v0.1.1` against the untouched `<dataDir>` **while the old adapter is still present** before installing newer adapter versions or cleaning up anything. If `<dataDir>/plugins/` were deleted first, legacy Sessions would lose their old version slot.

3. **Uninstalling old adapter versions is guarded:**
   - Disabling an adapter version (`POST /api/v1/adapters/:packageId/versions/:version/disable`) fails in its polled operation (`GET /api/v1/operations/:operationId` → `result.code: "sessions_active"`) if any **live** Session uses that version.
   - Uninstalling an adapter version (`POST /api/v1/adapters/:packageId/versions/:version/uninstall`) fails with `result.code: "sessions_active"` if **any** Session — **including `stopped` Sessions** — is still pinned to that version.
   - Even after migrating Sessions, keep an older adapter version installed if you want to retain one-click rollback (`canRollback: true`) or clone-from-backup capability for historical backups created on that version (`backupRefCount > 0` in `GET /api/v1/adapters`).

---

### Control Plane HTTP API Rules (Mandatory for Agents)

Every mutation (`POST`, `PUT`, `PATCH`, `DELETE`) against `/api/v1/*` enforces:
- **`Idempotency-Key` header (mandatory, 1–200 chars):** Missing it fails with `400 idempotency_key_required`. Use a unique key per distinct logical request (e.g., `Idempotency-Key: v011-backup-myworld-01`). Never reuse a key with a different payload or after a `409` rejection (`409 idempotency_conflict`).
- **`Content-Type: application/json`** whenever sending a JSON body.
- **Local `Host` header:** `setup` mode (loopback no-auth) rejects non-local `Host` headers (`403 host_not_allowed`).
- **Bearer token when auth is enabled:** `Authorization: Bearer <token>` (read directly from `<dataDir>/secrets/console-token` in script memory; never print it).

---

### Step 5.1 — Boot `v0.1.1` and Inventory Legacy State (Read-Only)

Start `v0.1.1` against the user's confirmed `<dataDir>` (without installing any new adapter yet), then inspect:

```sh
BASE="http://127.0.0.1:7777/api/v1"

curl -sS "$BASE/health"
curl -sS "$BASE/setup/status"
curl -sS "$BASE/adapters"
curl -sS "$BASE/setup/plugins/updates"
curl -sS "$BASE/sessions"
```

Verify and summarize for the user:
- `GET /api/v1/health` shows `"version": "0.1.1"`.
- `GET /api/v1/adapters` lists every installed adapter version slot (`packageId`, `packageVersion`, `state`, `isDefault`, `boundSessionCount`, `backupRefCount`, `sourceKind`).
- `GET /api/v1/sessions` shows every legacy Session now has a populated `adapterVersion` matching its original version (for example `"0.1.0"`), plus its `phase`, `worldKey`, and `memoryPartition`.
- `GET /api/v1/setup/plugins/updates` shows whether a newer npm adapter version is available (cached 6h, pass `?force=true` and optional `&npmRegistry=...` to refresh; degrades gracefully offline).

If the user has **no existing Sessions**, skip directly to **Phase 6**.

---

### Step 5.2 — Take Consistent Baseline Backups Before Changes

Before installing a new adapter version or migrating any legacy Session, recommend creating a consistent baseline backup for each important Session (**Ask first** if a Session is currently live, since consistent snapshotting briefly stops it):

```sh
curl -sS -X POST "$BASE/sessions/<sessionKey>/backups" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: backup-baseline-<sessionKey>-1" \
  -d '{
    "label": "Pre-v0.1.1 migration baseline",
    "includeTraces": false,
    "stopIfRunning": true,
    "resumeAfter": false
  }'
```

What this guarantees:
- Suspends Session supervision, stops the live Session cleanly (returns `409 session_running` if live and `stopIfRunning` is not `true`), releases cached DB and Voxel Map worker handles, checkpoints WAL, and snapshots SQLite databases (`world.sqlite`, `memory.sqlite`, `adapters/<adapterId>/<sessionKey>/spatial.sqlite`, plus shared SQLite memory if applicable) via `VACUUM INTO`.
- Automatically skips `*.pre-v*` spatial schema-upgrade leftovers, never packages `<dataDir>/secrets/`, excludes large `llm-traces/` unless `"includeTraces": true`, and writes a SHA-256 verified `backup-manifest.json` under `<dataDir>/backups/sessions/<sessionKey>/<backupId>/`.
- **Important caveats to tell the user:**
  - If `memoryBackend` is `"hindsight"`, remote Hindsight banks are external and are **not** included in local backup archives.
  - If `memoryPartition.kind` is `"world"` or `"shared"` (`sharedPartition: true`), restoring that shared memory later requires stopping all sibling Sessions sharing that partition (`409 shared_memory_in_use`) and explicitly passing `"restoreSharedMemory": true`.

List existing backups and available disk space anytime with:
```sh
curl -sS "$BASE/sessions/<sessionKey>/backups"
```

---

### Step 5.3 — Install a Newer Adapter Version Side-by-Side (**Ask first**)

Only if the user wants a newer adapter version (for example, the latest `@ludensagent/minecraft-adapter`) alongside their existing version:

1. Request installation via the Setup Plugin Installer (keeps existing older versions intact):
   ```sh
   curl -sS -X POST "$BASE/setup/plugins/install" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: install-mc-latest-1" \
     -d '{
       "pluginId": "minecraft",
       "source": "npm",
       "setAsDefault": true
     }'
   ```
   Optional fields:
   - `"version": "0.1.1"` — pin an exact adapter version instead of `latest`.
   - `"setAsDefault": false` — install for testing without changing the default version for new Sessions.
   - `"npmRegistry": "https://registry.npmmirror.com"` — custom npm registry mirror.
   - Local checkout: `{ "pluginId": "minecraft", "source": "local", "localPath": "/abs/path/to/adapter", "setAsDefault": false }` (the local adapter package must already be built, e.g. `npm run build`).

2. Poll the returned `operationId` until `status` is `"completed"` or `"failed"`:
   ```sh
   curl -sS "$BASE/setup/operations/<operationId>"
   ```
   - If the operation settles with `status: "failed"` and an error like `adapter requires @ludensagent/<pkg>@<range>, but host has <actual>` (`host_incompatible`), stop and report the exact required peer range vs. the running host version; do not manually copy files.

3. Verify multi-version coexistence:
   ```sh
   curl -sS "$BASE/adapters/ludens.minecraft.java/versions"
   ```
   Confirm both the old version (bound to existing Sessions) and the new version appear with `state: "enabled"`, and verify `defaultVersion` matches the user's preference (adjustable anytime via `POST /api/v1/adapters/:packageId/default-version` with `{ "version": "<ver>" }`).

---

### Step 5.4 — Choose a Per-Session Compatibility Strategy (**Ask first**)

Present these **three explicit options** to the user for each legacy Session and wait for their decision. **Never auto-migrate a Session without approval.**

#### Option 1: Keep on Old Adapter Version (Zero Risk)
- Do nothing to the legacy Session; it stays pinned to its existing `adapterVersion` (e.g., `0.1.0`) and runs normally on the `v0.1.1` host.
- New Sessions created from `#/sessions/new` (or `POST /api/v1/sessions` omitting `adapterVersion`) will use `defaultVersion`, or can explicitly specify `"adapterVersion": "<ver>"`.

#### Option 2: Clone-and-Try on the New Adapter Version (Recommended for Testing Upgrades)
1. **Run read-only migration preflight first:**
   ```sh
   curl -sS -X POST "$BASE/sessions/<sessionKey>/migration/plan" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: plan-clone-<sessionKey>-1" \
     -d '{ "targetVersion": "<targetVersion>", "mode": "clone" }'
   ```
   Report to the user:
   - `baseSkillDiff` (`added`, `changed`, `removed`)
   - `affectedDerivedSkills` (Agent-authored Derived Skills referencing changed/removed Base Skills — informational only; never auto-edited)
   - `connectionConflictSessions` (other Sessions sharing the same game endpoint)
   - `estimatedBackupBytes` vs. `availableDiskBytes`
   - `warnings`

2. **Execute isolated clone migration (after user confirms):**
   ```sh
   curl -sS -X POST "$BASE/sessions/<sessionKey>/migration/execute" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: exec-clone-<sessionKey>-1" \
     -d '{
       "targetVersion": "<targetVersion>",
       "mode": "clone",
       "stopIfRunning": true,
       "resumeAfter": false,
       "includeTraces": false,
       "targetSessionKey": "<sessionKey>-try-v011",
       "connectionOverride": { "username": "<distinct-bot-name>" },
       "startCloned": false
     }'
   ```
   Key guarantees & cautions:
   - Allocates a new `sessionKey`, isolated `sessions/<cloneKey>/` and `adapters/<adapterId>/<cloneKey>/` directories, and an isolated `per_session` `memoryPartition` (copying shared SQLite memory into the clone's private `memory.sqlite` if applicable). Drops `coreSessionId` / `carryOverFromCoreSessionId` so deleting or modifying the clone can never affect the source Session.
   - Preserves `worldKey`, `world.worldId`, and `world.generation` by default (unless `targetWorldKey` is overridden) so cloned `spatial.sqlite` and `world.sqlite` data remain addressable under the same world identity.
   - **Live Minecraft server caution:** Always set a distinct `connectionOverride.username` if the clone and source will ever connect to the same live server (prevents duplicate-login kicks), and remind the user both bots still share the live game server's world state.

#### Option 3: In-Place Upgrade (With Automatic `pre_upgrade` Backup)
1. **Run read-only migration preflight first:**
   ```sh
   curl -sS -X POST "$BASE/sessions/<sessionKey>/migration/plan" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: plan-upgrade-<sessionKey>-1" \
     -d '{ "targetVersion": "<targetVersion>", "mode": "in_place" }'
   ```
   Report `baseSkillDiff`, `affectedDerivedSkills`, disk space, and `warnings` to the user and get explicit approval.

2. **Execute in-place upgrade:**
   ```sh
   curl -sS -X POST "$BASE/sessions/<sessionKey>/migration/execute" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: exec-upgrade-<sessionKey>-1" \
     -d '{
       "targetVersion": "<targetVersion>",
       "mode": "in_place",
       "stopIfRunning": true,
       "resumeAfter": false,
       "includeTraces": false
     }'
   ```
   What happens atomically:
   1. Creates a SHA-256 verified `pre_upgrade` consistent backup (record the returned `backup.backupId` in your report!).
   2. Rebinds `adapterVersion` in both `spec.json` and `state.json` to `<targetVersion>`.
   3. Optionally resumes the Session only if it was live and `resumeAfter: true` (reports `resumeError` separately if restart fails without discarding the upgrade/backup).

---

### Step 5.5 — Atomic Rollback & Clone-from-Backup

- **No bare downgrades:** Upgrading a Session may trigger forward SQLite schema migrations (for example, `spatial.sqlite` schema upgrades in newer `@ludensagent/minecraft-3d-memory` versions). Therefore, `migration/plan` and `migration/execute` with `mode: "in_place"` intentionally reject downgrades with `409 downgrade_requires_rollback`.
- **To roll back an upgraded Session safely**, restore its `pre_upgrade` (or manual) backup atomically (**Ask first** before overwriting current live Session progress):
  ```sh
  curl -sS -X POST "$BASE/sessions/<sessionKey>/backups/<backupId>/restore" \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: rollback-<sessionKey>-<backupId>" \
    -d '{
      "stopIfRunning": true,
      "resumeAfter": false,
      "restoreSharedMemory": false
    }'
  ```
  This verifies SHA-256 integrity of every archived file, verifies the backed-up `adapterVersion` is installed and enabled, swaps directories atomically (rolling back the swap if any I/O step fails), preserves live `llm-traces/` when the backup excluded traces, and restores both the old SQLite databases and the old `adapterVersion` binding.
- **To branch a new Session from any historical backup** without touching the current Session:
  ```sh
  curl -sS -X POST "$BASE/sessions/<sessionKey>/backups/<backupId>/clone" \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: clone-from-bak-<backupId>" \
    -d '{
      "targetSessionKey": "<new-session-key>",
      "connectionOverride": { "username": "<distinct-bot-name>" },
      "startCloned": false
    }'
  ```
- **Visual Console equivalent:** Users can also perform every backup, clone, upgrade preflight, in-place upgrade, and rollback visually via the **Backup & Migration** drawer on **Overview** (`#/overview`) or **Sessions** (`#/sessions/:sessionKey`), and manage adapter versions on **Adapters** (`#/adapters`).

---

## Phase 6: Fresh-Install Provisioning (When `configured: false`)

If `GET /api/v1/setup/status` reports `"configured": false`, either hand the user the Visual Setup Wizard URL (`http://127.0.0.1:7777/#/setup`) or — if the user explicitly asks you to provision headlessly — use these endpoints (with `Idempotency-Key` on every `POST`):

1. **Install an adapter:**
   - Minecraft Java `1.20.1` (npm): `POST /api/v1/setup/plugins/install` with `{ "pluginId": "minecraft", "source": "npm" }` (automatically installs `@ludensagent/minecraft-adapter` + version-isolated `@ludensagent/minecraft-3d-memory` + shared `better-sqlite3`), then poll `GET /api/v1/setup/operations/:operationId`.
   - Built-in Gridworld sandbox (no game client needed): `{ "pluginId": "gridworld", "source": "builtin" }`.
2. **Configure memory backend (optional — defaults to local SQLite):**
   - Local SQLite (zero setup, isolated per Session): `POST /api/v1/setup/memory` with `{ "backend": "sqlite" }`.
   - Optional Hindsight server: test first with `POST /api/v1/setup/memory/test` (`{ "hindsightUrl": "..." }`), then save `{ "backend": "hindsight", "hindsightUrl": "...", "hindsightBudget": "low" }`.
3. **Discover models & create Provider / Profile / Session (**Ask first** for API keys and game connection details; never echo secrets):**
   - `POST /api/v1/setup/models` (`{ "baseUrl", "apiKey" }`) — server-side `/models` discovery.
   - `POST /api/v1/providers` — create LLM provider (API key stored under `<dataDir>/secrets/`).
   - `POST /api/v1/profiles` — create Agent profile (`persona`, `models`, `memoryScope`).
   - `POST /api/v1/sessions` — create a Session (explicitly set `worldKey` uniquely per save/game; optional `adapterVersion` defaults to the package's `defaultVersion`).
   - **Minecraft Java `1.20.1` LAN connection:** Load a single-player world in Minecraft Java `1.20.1` → `Esc` → **Open to LAN** → note the LAN port → set `connection: { host: "127.0.0.1", port: <LAN port>, username: "<bot name>", version: "1.20.1" }`.

---

## Troubleshooting Reference

| Symptom / Error Code | Cause & Correct Resolution |
|---|---|
| `400 idempotency_key_required` / `409 idempotency_conflict` | Every `POST`/`PUT`/`PATCH`/`DELETE` requires a unique `Idempotency-Key` header. Generate a fresh key for each new mutation or after a `409`. |
| `status: "failed"` (`adapter requires @ludensagent/...` / `host_incompatible`) | Requested adapter's `@ludensagent/*` `peerDependencies` do not match the installed Ludens host version (`POST /api/v1/setup/plugins/install` returns `202`; failure appears in `GET /api/v1/setup/operations/:operationId`). Align Ludens (`GET /api/v1/health`) or install a compatible adapter version. |
| `409 session_running` | Consistent backup, restore, or migration cannot run hot on a live Session. Stop the Session first or pass `"stopIfRunning": true` (after user confirmation). |
| `409 downgrade_requires_rollback` | In-place migration is strictly forward-only. Restore a `pre_upgrade` backup via `POST /api/v1/sessions/:sessionKey/backups/:backupId/restore` instead. |
| `409 adapter_version_missing` / `adapter_version_not_enabled` | Restoring or starting a Session requires its pinned `adapterVersion` to be installed and enabled. Reinstall that exact version via `POST /api/v1/setup/plugins/install` (`"version": "<ver>"`, `"setAsDefault": false`) or enable via `POST /api/v1/adapters/:packageId/versions/:version/enable` (then poll `GET /api/v1/operations/:operationId`). |
| `result.code: "sessions_active"` on adapter disable/uninstall | Async adapter operations return `202`; poll `GET /api/v1/operations/:operationId`. Live Sessions block `disable`; **any** bound Session (including `stopped`) blocks `uninstall`. Migrate or delete bound Sessions first, or keep the old adapter version installed. |
| `409 shared_memory_in_use` | Restoring a backup with `"restoreSharedMemory": true` while sibling Sessions on the same `world`/`shared` memory partition are live. Stop sibling Sessions first (Ask first). |
| `409 maintenance_in_progress` | Another backup, restore, or migration holds the maintenance lock for that Session (also blocks Voxel Map reads temporarily). Wait for completion and retry. |
| `storage_busy` / port `7777` in use | Another Ludens process is using `<dataDir>` or port `7777`. Stop the existing process cleanly, or pass `--port 7788` if intentionally running a separate `<dataDir>`. |
| Slow npm downloads in mainland China | Use `--registry https://registry.npmmirror.com` for `npm install`, or pass `"npmRegistry": "https://registry.npmmirror.com"` to `/api/v1/setup/plugins/install` and `/api/v1/setup/plugins/updates`. |

---

## Phase 7: Report Installation & Compatibility Evidence

Return a concise report using this structure:

```markdown
### Ludens v0.1.1 Installation & Compatibility Report

- Mode: <Fresh install / Upgrade from v0.1.0> · <npm CLI (@ludensagent/ludens@0.1.1) / Git source>
- Environment: Node <version>, npm <version>, OS <platform>
- Data Directory (`<dataDir>`): <absolute path>
- Control Plane Status: <running at http://127.0.0.1:<port> / stopped as requested> (`version`: `0.1.1`)

#### Verification Checks

| Check | Command / Endpoint | Status | Evidence |
|---|---|---|---|
| Runtime version | `ludens --version` or `GET /api/v1/health` | PASS / FAIL / NOT RUN | ... |
| Native SQLite (source) | `node -e "import('better-sqlite3')..."` | PASS / FAIL / NOT RUN | ... |
| Web Console build (source) | `npm run build:web` | PASS / FAIL / NOT RUN | `apps/web/dist/index.html` |
| Typecheck (source) | `npm run typecheck` | PASS / FAIL / NOT RUN | ... |
| Compatibility / Workspace tests | `node --test ...` / `npm test` | PASS / FAIL / NOT RUN | pass/fail counts |
| MindRuntime & Smoke (source) | `cognition.ts` / `console-smoke.mjs` | PASS / FAIL / NOT RUN | ... |

#### Adapters & Legacy Session Compatibility

- Installed Adapter Slots: `<packageId>@<version> (<state>, default=<true/false>, boundSessions=<N>, backupRefs=<N>)`
- Legacy Sessions Backfilled: `<list or none>`
- Backups Created: `<sessionKey>: <backupId> (<size>, kind=<manual|pre_upgrade>)` or `none`
- Session Migrations / Clones / Rollbacks: `<summary of user-approved actions, or kept on existing versions>`
- Warnings / Follow-ups: `<affectedDerivedSkills, Hindsight external-bank note, shared-memory note, or none>`
```

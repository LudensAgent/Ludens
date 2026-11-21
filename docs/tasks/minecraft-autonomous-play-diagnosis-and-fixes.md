# Minecraft Autonomous Play — Diagnosis & Fix Log (`curio-test-01-9fcd`)

- **Date**: 2026-11-22
- **Target Session**: `curio-test-01-9fcd` (data dir: `E:/LudensAgent/ludens-minecraft-data-20261121-p3`)
- **Minecraft Server**: `127.0.0.1:25565` (Fabric 1.20.1, locked `mineflayer@4.39.0`)
- **Repos Modified**:
  - `E:/LudensAgent/curio-minecraft-adapter` (branch `fix/environment-dimension`)
  - `E:/LudensAgent/Ludens` (branch `fix/minecraft-autonomous-loop`)
- **Reference Repo (read-only)**: `E:/Repos/MinecraftLLM`
- **Objective**: Diagnose why Curio could occasionally walk a few steps but could not explore far or autonomously progress Minecraft gameplay (chopping trees, picking up logs, crafting planks/crafting table/sticks/tools), resolve root causes in batches while strictly preserving Ludens's game-agnostic layering and Agent autonomy boundaries, verify through iterative live tests against `curio-test-01-9fcd` (always stopping the session after each test), and pass full unit/coverage and `code-review` gates.

---

## 1. Root Causes Diagnosed (Initial Logs + Iterative Live Testing)

All 8 root causes below were confirmed from execution records, LLM traces (`llm-traces.jsonl`), adapter ledgers (`v2.json`), `spatial.sqlite`, and live sessions on `127.0.0.1:25565`:

| # | Symptom Observed | Root Cause | Layer & Fix |
|---|---|---|---|
| 1 | `resource__query(source: "spatial")` failed with `provider_not_found`, and later returned only abstract region counts frozen at spawn with stale `minecraft:air` clutter | (a) `session-runtime.ts` skipped spatial binding when `world.generation === "default"`; (b) `cognition.ts` passed `allowDefaultGeneration: false`; (c) `spatial-resource-provider.ts` ignored `request.query` and only emitted overview counts without observed materials/coordinates; (d) `module.ts` froze `spatialFor` at boot and only keyed `spatialAnchors` by compound `sourceEpoch`, missing numeric `spatialSourceEpoch`; (e) `read.ts` emitted `material: "minecraft:air"` on stale air cells | **Ludens** (`spatial-resource-provider.ts`, `cognition.ts`, `session-runtime.ts`, `adapters.catalog.minecraft.ts`) + **Adapter** (`module.ts`, `spatial/read.ts`): allow default-generation binding, add dynamic `resolveTarget` + optional game-agnostic `facts.readWindow` material/coordinate summary & lexical query matching, key anchors by both compound & numeric epoch, omit `material` on stale air cells |
| 2 | `explore_toward` / `travel_to` deadlocked with `UNKNOWN: 2 required cell(s) unobserved` (`segments=0`) or collided with adjacent blocks when standing near a cell edge | (a) `boundaryObservationCells` did not include the 0.6×0.6 body AABB corner columns for fractional positions, and `searchRouteCandidate` did not attach `evidenceCells` to `UNKNOWN`/`STALE`/`INCOMPLETE` boundaries; (b) off-center fractional feet overhung into adjacent blocks with no local cell-centering ("归心"); (c) single-segment `"deviation"`/`"blocked"` aborted exploration immediately; (d) `walkSafetyProblem` looked 0.7 blocks past short segment ends; (e) 350ms uphill `step` `pressKeys` was too short; (f) default search budgets (`maxSearchNodes: 2048`, `maxSurfaceReads: 16384`, `maxReplans: 16`) exhausted early on 3D hilly terrain | **Adapter** (`spatial/navigation.ts`, `navigation/boundary-evidence.ts`, `navigation/coordinator.ts`, `navigation/budget.ts`, `actions/primitives.ts`): attach bounded `evidenceCells`, sample fractional body AABB corners, add verified local cell-centering (`tryCenterInCurrentCell`), allow up to 2 consecutive grounded progress replans in `explore` mode, clamp walk safety lookahead to segment remainder, raise step press duration to 480ms, and raise default navigation search budgets for 3D terrain |
| 3 | `explore_toward` reaching the requested distance (`STOPPED`, `stopReason: "distance_met"`) surfaced as an execution failure | `capability-receipt.ts` mapped `STOPPED` unconditionally to `"partial"`, which L4/L6 surfaced as `execution_failed` (`distance_met`) | **Adapter** (`base/capability-receipt.ts`): pass `stopReason` into `capabilityActionStatus` and map `STOPPED` + `distance_met` to `"completed"` |
| 4 | Agent froze for ~98 seconds after 4 rapid tool/skill completions | `EventManager` defaulted `wakeupRateLimit` to `4` wakeups per 60s (`DEFAULT_MAX_WAKEUPS`), starving `execution_completed` notifications until the window rolled over | **Ludens** (`session-runtime.ts`): add `wakeupRateLimit?: WakeupRateLimitOptions` to `CreateSessionRuntimeInput` with a practical default `{ windowMs: 60_000, maxWakeups: 30 }` |
| 5 | Agent chopped trees and picked up oak logs, but thought its inventory was empty and couldn't see nearby dropped items | `stateSnapshot.fields` omitted `inventory` and `nearby`, and `resource__query(source: "worldState")` default 4-entry paging truncated hotbar slots `39..41` where picked-up logs landed | **Adapter** (`perception/snapshot.ts`, `module.ts`): emit bounded `inventory.summary` (occupied slots, empty count, up to 2 empty usable player slots `9..44`) and `nearby.summary` (up to 6 closest entities with dropped item identity, `id`, rounded coords, and distance), and map both in `stateSnapshot.fields` |
| 6 | Every live `craft` / `transfer` / container operation failed with `status: "unknown"` (`*_sync_unconfirmed`) | In locked `mineflayer@4.39.0`, `inject_allowed` attaches `bot._syncWindow` lazily *after* `createBot()` returns, leaving `bot.syncWindow === undefined` on the wrapped bot instance | **Adapter** (`inventory/window.ts`): fall back at call time to `bot._syncWindow` when `bot.syncWindow` is absent (without altering `dist/index.js` export surface or F2 `moduleDigest`) |
| 7 | Non-square shaped recipes (`stick`, `wooden_sword`, `wooden_axe`, etc.) failed to craft; crafting could also attempt to target output/grid/armor slots (`0..8`) | (a) `gridSlotFor` computed `(row, col)` using `windowWidth` instead of `shape.width`, scrambling rows when `shape.width !== windowWidth`; (b) `executeCraft` did not pre-reject crafting result/grid/armor destination slots before clicking | **Adapter** (`inventory/operations.ts`): preserve `shaped: boolean` and map `(row, col)` using `shape.width` into `windowWidth` (`2` for 2×2, `3` for 3×3); reject invalid destination slots (`0..8` in 2×2, `0..9` in 3×3) before clicking with an actionable message pointing to player slots `9..44` |
| 8 | Already-open containers ignored `closeContainer: true` on `transfer`; consuming the last item in a stack during `use_item_hold` returned `status: "unknown"` | (a) `executeTransfer` only closed containers it opened in the same call; (b) `executeUseItemHold` checked held item presence after release and did not accept observed negative `resourceChanges` when the stack depleted to empty hand | **Adapter** (`inventory/operations.ts`, `actions/primitives.ts`): close `transaction.window` whenever `closeContainer: true` and `window !== bot.inventory`; treat observed consumption (`delta < 0`) of the requested item in `executeUseItemHold` as `"completed"` |

---

## 2. Live Verification History (`curio-test-01-9fcd` on `127.0.0.1:25565`)

All live tests were run against the real Minecraft 1.20.1 Fabric server with real LLM calls and stopped cleanly immediately afterward:

1. **Live Test #1 (Batch 1+2 — Navigation + Spatial)**:
   - Confirmed `resource__query(source: "spatial")` succeeded (no more `provider_not_found`) and returned real nearby `oak_log` coordinates; `explore_toward` walked uphill and across uneven terrain with `distance_met -> completed`.
   - Exposed Root Cause #4 (98s freeze after 4 wakeups due to `DEFAULT_MAX_WAKEUPS = 4`) and `sourceEpoch` vs `spatialSourceEpoch` mismatch plus stale `minecraft:air` clutter.
2. **Live Test #2 (Wakeup rate limit + dynamic anchor + stale air filter)**:
   - Eliminated the 98s freeze completely; spatial window followed Curio's live position and reported `oak_log` cleanly.
   - Curio navigated to trees and chopped `oak_log` (`dig_block -> completed`), then exposed Root Cause #5 (picked-up logs in slots `39..41` hidden from prompt snapshot and paged out of `worldState`).
3. **Live Test #3 (`inventory.summary` + `nearby.summary` in state snapshot)**:
   - Curio immediately saw its inventory slots and nearby dropped items, navigated to dropped logs, picked them up, and attempted `craft(oak_planks)`.
   - Exposed Root Cause #6 (`bot.syncWindow === undefined` due to lazy `inject_allowed` -> `craft_sync_unconfirmed`) and Root Cause #7b (destination slot `0` allowed into click phase).
4. **Live Test #4 (Lazy `_syncWindow` fallback + craft destination guard)**:
   - `craft(oak_planks)` SUCCEEDED live on the server (`4 oak_planks` in slot 36!).
   - Exposed Root Cause #7a (`stick` 1×2 vertical shaped recipe mis-mapped in 2×2 grid because `gridSlotFor` used `windowWidth` instead of `shape.width`).
5. **Live Test #5a/5b (Non-square shaped recipe grid mapping + `closeContainer` + `use_item_hold` last-item consumption)**:
   - Note: an accidental `uninstall` of `ludens.minecraft.java` during 5a disabled the 36 deployment releases in the local data dir; all 36 releases in `deployment/registry.json` and `deployment/packages.json` were cleanly restored with verified `parseRegistryState` + `stateHash`.
   - Verified 36/36 active skills and clean startup in 5b.
6. **Live Test #6 (`ses_81404ec8-fa23-4320-ae3f-d2ba58aaba0e`, ~105s, 42 LLM traces, 19 adapter ops — FULL AUTONOMOUS PROGRESSION VERIFIED)**:
   - `craft` → `completed` (`1x crafting_table`)
   - `dig_block` → `completed` (`oak_log` at `(-822, 87, -136)`)
   - `craft` → `completed` (`4x stick`, 1×2 shaped recipe in 2×2 grid!)
   - `place_block` → `completed` (`crafting_table` placed at `(-821, 87, -137)`)
   - `craft` → `completed` (`1x wooden_pickaxe`, 3×3 shaped recipe at placed `crafting_table`!)
   - `dig_block` ×4 → `completed` (Curio equipped/used its `wooden_pickaxe` to start digging a staircase down to stone!)
   - Session cleanly stopped (`phase: "stopped"`, `lastError: undefined`, zero unresolved executions).

---

## 3. Files Changed

### `E:/LudensAgent/Ludens` (game-agnostic core & composition + Minecraft catalog config)
- `packages/core/src/extensions/spatial-resource-provider.ts`: Added optional `resolveTarget` and `facts` (`Pick<SpatialFactsPort, "readWindow">`), bounded game-agnostic material/coordinate summary with lexical matching and freshness-first distance sorting, preserving overview fallback on non-cancellation read failure while propagating caller cancellation.
- `packages/composition/src/cognition.ts`: Passed `allowDefaultGeneration: true` to `mapL3SpatialWorldBinding`; wired optional `resolveTarget` and trusted `facts: bridge` into `createSpatialResourceProvider`.
- `packages/composition/src/session-runtime.ts`: Enabled spatial binding for `"default"` generation, wired live `resolveTarget`, and added `wakeupRateLimit` option defaulting to `{ windowMs: 60_000, maxWakeups: 30 }`.
- `examples/control-plane/adapters.catalog.minecraft.ts`: Configured `spatialReadWindow: { min: [-24, -32, -24], max: [24, 64, 24] }`.
- `packages/core/test/extensions/spatial-cognition-adapters.test.ts`: Added tests for dynamic `resolveTarget`, game-agnostic material summary/matching/freshness ordering, empty materials, non-cancellation fallback, and cancellation propagation.
- `packages/composition/test/session-runtime.test.ts`: Updated spatial binding test for both `"default"` and declared generations, and added tests for default/custom `wakeupRateLimit` and dynamic `resolveTarget` re-evaluation per query.

### `E:/LudensAgent/curio-minecraft-adapter` (Minecraft adapter & navigation/inventory/perception)
- `src/spatial/navigation.ts`: Enriched up to 16 `UNKNOWN`/`STALE`/`INCOMPLETE` boundaries lacking `evidenceCells` via `evidenceGate`.
- `src/spatial/read.ts`: Omitted `material` on stale air cells (`!fresh && air`).
- `src/navigation/boundary-evidence.ts`: Included 0.6×0.6 body AABB footprint columns for fractional `to` coordinates.
- `src/navigation/coordinator.ts`: Added verified bounded cell-centering (`tryCenterInCurrentCell` + `overhangBlockedBoundaries`), raised `step` `pressKeys` duration to 480ms, and allowed up to 2 consecutive grounded progress replans in `explore` mode.
- `src/navigation/budget.ts`: Raised default 3D navigation search budgets (`maxSearchNodes: 4096`, `maxSearchEdges: 32768`, `maxSurfaceReads: 65536`, `maxReplans: 48`).
- `src/actions/primitives.ts`: Clamped `walkSafetyProblem` lookahead to segment remainder and accepted observed consumption (`delta < 0`) in `executeUseItemHold` when the last item in a stack is consumed.
- `src/base/capability-receipt.ts`: Mapped `STOPPED` + `distance_met` to `"completed"`.
- `src/module.ts`: Keyed `spatialAnchors` by both compound `sourceEpoch` and numeric `spatialSourceEpoch`, and mapped `inventory` / `nearby` in `stateSnapshot.fields`.
- `src/perception/snapshot.ts`: Emitted bounded `inventory.summary` and `nearby.summary`.
- `src/inventory/window.ts`: Added call-time fallback to `bot._syncWindow` when `bot.syncWindow` is absent.
- `src/inventory/operations.ts`: Fixed `gridSlotFor` for non-square shaped recipes using `shape.width`, rejected crafting output/grid/armor destination slots before clicking, and honored `closeContainer: true` on already-open containers in `executeTransfer`.
- Tests updated/added: `test/action-use-item.test.ts`, `test/action-walk-waypoints.test.ts`, `test/base-capability-templates.test.ts`, `test/module.test.ts`, `test/navigation-boundary-evidence.test.ts`, `test/navigation-coordinator.test.ts`, `test/snapshot.test.ts`, `test/spatial-navigation-seam.test.ts`, `test/spatial-read-runtime.test.ts`, `test/window-transactions.test.ts`.

---

## 4. Verification, Coverage & Review Status

### Automated Checks & Coverage
- **`curio-minecraft-adapter`** (`LUDENS_CONTRACTS_DIR=E:/LudensAgent/_p3-contracts npm run typecheck && node --test --experimental-test-coverage "test/*.test.ts"`):
  - **1,259 / 1,259 passed (0 failed)**; `tsc --noEmit` PASS.
  - Changed-file coverage (line / branch / function):
    - `src/base/capability-receipt.ts`: 100.00% / 100.00% / 100.00%
    - `src/navigation/boundary-evidence.ts`: 100.00% / 100.00% / 100.00%
    - `src/navigation/budget.ts`: 100.00% / 97.92% / 100.00%
    - `src/spatial/read.ts`: 100.00% / 97.55% / 100.00%
    - `src/perception/snapshot.ts`: 98.46% / 96.59% / 100.00%
    - `src/actions/primitives.ts`: 97.98% / 92.30% / 99.21%
    - `src/module.ts`: 96.31% / 85.25% / 87.40%
    - `src/navigation/coordinator.ts`: 96.24% / 88.87% / 95.88%
    - `src/spatial/navigation.ts`: 95.11% / 89.12% / 97.26%
    - `src/inventory/window.ts`: 83.31% / 63.64% / 92.86% (pre-existing uncovered branches are legacy Mineflayer transport/window error paths outside this task's diff)
    - `src/inventory/operations.ts`: 78.11% / 51.71% / 83.67% (pre-existing uncovered branches are furnace/anvil/enchant/trade branches outside this task's diff)
- **`Ludens`** (`npm run typecheck --workspace=@ludens/core --workspace=@ludens/composition`, `npm test --workspace=@ludens/composition`, `node --test "packages/core/test/extensions/*.test.ts"`, coverage on `spatial-cognition-adapters.test.ts` + `session-runtime.test.ts` + `cognition.test.ts`):
  - `@ludens/composition`: **781 / 781 passed (0 failed)**; `@ludens/core/test/extensions`: **334 / 334 passed (0 failed)**; targeted coverage suite: **24 / 24 passed**.
  - Changed-file coverage (line / branch / function):
    - `packages/core/src/extensions/spatial-resource-provider.ts`: 94.96% / 77.45% / 94.44% (all newly added lines covered except defensive non-2d/3d `bounds.kind` guard on lines 105–106)
    - `packages/composition/src/cognition.ts`: 95.27% / 77.97% / 84.62%
    - `packages/composition/src/session-runtime.ts`: 80.68% / 79.70% / 62.50% (new `wakeupRateLimit` and dynamic `resolveTarget` paths covered; remaining uncovered lines are pre-existing error/shutdown/standing-order paths outside this diff)

### Review Gate (`mattpocock/skills / code-review` + `codebase-design`)
- **Round 1**:
  - `codebase-design`: **PASS** (0 blocking; addressed optional polish: removed regex prose scraping in `overhangBlockedBoundaries` in favor of geometric verification, moved `resolveTarget()` inside error-mapped `try/catch`).
  - `code-review` Standards: **FAIL** (4 blocking -> all fixed: guarded centering diagnostic on `execution.stopReason === null`, propagated `factsTruncated` and surfaced non-abort `facts.readWindow` failures in `issues` while failing closed on `permission_denied`/`cancelled`, replaced Y-up `(0,2)` distance with axis-agnostic N-D Euclidean distance in `@ludens/core`, added unit tests for all new logic, tightened `executeUseItemHold` to `heldAfter === null && itemConsumed`, deduplicated `formatMaterialGroup` and `clampWalkLookahead`).
  - `code-review` Spec: **FAIL** (all fixed: sliced `samples` instead of `selected` in `nearby.summary`, fixed centering diagnostic, clamped walk safety lookahead on all waypoint segments, added missing unit tests, fixed `CreateSessionRuntimeInput` naming in doc).
- **Round 2**:
  - `code-review` Standards: **PASS** (0 hard violations; verified all 5 Round 1 items fixed across both `Ludens/AGENTS.md` and `curio-minecraft-adapter/AGENTS.md`).
  - `code-review` Spec: **PASS** (0 missing/wrong/scope-creep items).
  - `codebase-design`: **PASS** (0 blocking design flaws).
  - *Unavailable conditional skills*: `diagnosing-bugs` and `differential-review` were not installed in `.agents/skills`; limitation documented per `AGENTS.md` §6.2.

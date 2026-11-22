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

---

## 5. Phase 2 — Diamond Progression, Execution Fluency & Cognitive Activation

- **Date**: 2026-11-22
- **Phase 1 Base Commits**:
  - `E:/LudensAgent/curio-minecraft-adapter` (`fix/environment-dimension`): `a44f156`
  - `E:/LudensAgent/Ludens` (`fix/minecraft-autonomous-loop`): `c1931e2`
- **Objective**: Using **only** a single high-level operator goal (`"去找到并挖到一颗钻石。"`, zero step-by-step guidance), iteratively diagnose and remove architectural blockers preventing Curio from self-directing toward diamond progression, maintaining execution fluency (overlapping thinking with movement/excavation via `near_end` milestones and seamless sequential handoff), and actively using Ludens's cognitive, workspace, learning, and sequence mechanisms — while strictly preserving Ludens's game-agnostic core (`AGENTS.md` §1, §4) and Agent autonomy (`AGENTS.md` §2).

### 5.1 Root Causes Diagnosed in Phase 2

| # | Symptom Observed (Live Probes #1–#6) | Root Cause | Layer & Architectural Classification |
|---|---|---|---|
| 9 | Curio stayed trapped in `deliberate` mode (`reasoning: true`, 10–25s/LLM call) on every `fast_wakeup` (`near_end`, `execution_completed`, scheduled wakeups), causing ~12s pauses between actions | `packages/core/src/runtime/runtime.ts` never passed `progressStatus: "completed"` to `modes.evaluate` when the prior run completed in `deliberate` mode, so `fast_wakeup` could never de-escalate back to `fast` | **Ludens Core — Runtime Infrastructure** (`runtime.ts`): compute `phaseCompleted` when `latestRun?.reasoningMode === "deliberate" && latestRun.status === "completed"` and pass `progressStatus: "completed"` into `modes.evaluate` on event wakeups (preserving `deliberate` stickiness on failures) |
| 10 | Completed execution notices (`execution_completed`) were permanently abandoned during busy runs, leaving the Agent thinking an operation was still running | `packages/core/src/execution/notice-bridge.ts` incremented `delivery.attempts` past `maxAttempts` on `processed.deferred === true` active-run deferrals | **Ludens Core — Execution Delivery Infrastructure** (`notice-bridge.ts`): cap deferred attempts at `Math.min(delivery.attempts + 1, Math.max(0, maxAttempts - 1))` with flat `backoffMs` retry so busy-run deferrals remain retryable without silently dropping completions |
| 11 | Curio polled `skill__status` 14 times in 4 minutes instead of ending its turn while a long-running skill executed | Running tool result hint in `packages/core/src/execution/tool-handler.ts` did not inform the Agent that milestones and completion arrive automatically | **Ludens Core — Factual Feedback** (`tool-handler.ts`): append factual notification hint (`" You will be notified automatically on milestones and completion; you may end your turn while it runs."`) |
| 12 | `skill__sequence` was rejected 100% of the time with `"the grant does not cover: ludens.sequence"` | `packages/composition/src/grants.ts` added `request.root.namespace` (`SEQUENCE_NAMESPACE = "ludens.sequence"`) into the required adapter grant namespace set | **Ludens Composition — Capability Grant Enforcement** (`grants.ts`): exclude synthetic `SEQUENCE_NAMESPACE` from `request.root.namespace` while still strictly checking every invoked step's namespace in `requiredNamespaces` and `operation.namespace` |
| 13 | On-demand `system_tools__load` for `context-management`, `cognitive-learning`, or `reflex` failed against the 8k default schema cap, and lightweight `learning` (`learning__flag`, `learning__opportunities`) was hidden on turn 1 | `packages/composition/src/session-runtime.ts` used `DEFAULT_TOOL_DISCLOSURE_LIMITS.maxSchemaTokens = 8_000` (smaller than baseline + one loaded package) and had no `additionalPreloadedPackageIds` hook; `session-service.ts` did not preload lightweight `learning` | **Ludens Composition — Progressive Disclosure Config** (`session-runtime.ts`, `session-service.ts`): raise disclosure limits to `{ maxGuidanceTokens: 2_400, maxQuickGuideChars: 6_000, maxSchemaTokens: 20_000 }` and add `additionalPreloadedPackageIds` (passing `[learningPackage.manifest.id]` in `session-service.ts` — ~996 tokens, keeping `fast` (16k) and `deliberate` (64k) tool prefixes 100% identical for prompt caching and preserving `<runtime_context>` budget) |
| 14 | `cognitive__analyze({ moduleIds: ["economics"] })` always failed with `state_not_supplied` | `packages/composition/src/cognition.ts` only checked static `options.cognitiveStates` and never derived live resource snapshots from `worldProvider` | **Ludens Composition — Game-Agnostic Fact Derivation** (`cognition.ts`): add game-agnostic `deriveLiveEconomicState` reading fresh (`current`/`recent`) `observed` resource collections from `worldProvider.getCurrent` with exact `EvidenceRef`s into `observed` holdings only (never fabricating `accessible`, surfacing `world_facts_truncated` on paged results, and returning `undefined` / `state_not_supplied` when no countable facts exist) |
| 15 | `capability__list` description stated `limit (<=8)` while runtime enforces `<=12` | Stale tool description in `packages/core/src/extensions/resource-tools.ts` | **Ludens Core — Accurate Documentation** (`resource-tools.ts`): update description to `limit (<=12)` |
| 16 | `excavate` only dug single cells (`y`), stopped on already-cleared steps, defaulted `maxActions` too low, failed to guard ceiling hazards, and bricked L4 into `operation_unknown` on every partial `out_of_reach` stop | (a) `src/capabilities/editing.ts` dug 1 block/step without walkable column (`[y+1, y]` tunnel / `[y+2, y+1, y]` stairs) or ceiling liquid/gravity checks; (b) `src/base/capability-templates.ts` set `effectsKnown: result.residual === 0`, misclassifying confirmed partial excavation as unknown effects | **Adapter — Execution Assistance & Evidence** (`capabilities/editing.ts`, `base/capability-templates.ts`): clear full walkable vertical column top-down with observed ceiling & column hazard checks, skip already-passable steps when solid cells remain ahead, report factual `out_of_reach` counts, and keep `effectsKnown` accurate (`true` for `completed`/`blocked`/`rejected`, confirmed pre-dig `partial` stops `out_of_reach`/`action_budget`, or zero-action non-`unknown` stops; `false` when `unknown` or after dispatched dig failure/cancellation) |
| 17 | `pickup` failed 8/8 times on dropped items 1 block above/below feet or slightly >1m away | `src/capabilities/interaction.ts` routed pickup with `arrival: { kind: "near", radius: 1, metric: "horizontal" }` | **Adapter — Execution Assistance** (`capabilities/interaction.ts`): route `pickup` with `arrival: { kind: "near", radius: 0.85, metric: "3d" }` and `allowedModes: ["walk", "step", "drop", "jump"]` |
| 18 | `travel_to` to elevated/depressed `reach-block` targets returned `PARTIAL unexpected_found` (0 steps), and `{ target: { kind: "cell" }, arrival: { kind: "reach-block" } }` was rejected | `src/navigation/coordinator.ts` searched `reach-block` horizontally at block Y instead of 3D eye height (`y + 0.5 - 1.62`); `src/base/capability-templates.ts` rejected `cell` + `reach-block` | **Adapter — Execution Assistance** (`navigation/coordinator.ts`, `base/capability-templates.ts`): compute 3D eye-offset search target for `reach-block` (`target.y + 0.5 - PLAYER_EYE_HEIGHT`, `goalMetric: "3d"`, `radius: Math.max(0.5, reachRadius - 0.1)`); normalize `cell` + `reach-block` to `reach-block` while preserving rejections of incompatible pairs |
| 19 | Long navigation caused stop-and-go pauses because the Agent could not start thinking before movement finished or hand off the next command cleanly while finishing | (a) `navigation/coordinator.ts` emitted no progress-based `near_end` milestone; (b) `operations/port.ts` rejected every new operation with `operation_active` while the prior operation was finishing its final step | **Adapter — Execution Fluency Assistance** (`navigation/types.ts`, `navigation/coordinator.ts`, `base/capability-templates.ts`, `operations/port.ts`): emit at most one `near_end` (`important: true`) progress milestone per navigation (`fraction >= 0.55` or `total > 4 && remaining <= 4.5`, `remaining > 0.5`) with wall-time fallback; add bounded abort-aware single-slot sequential handoff wait (`nearEndHandoffTimeoutMs`, default `4_000ms`) in `port.ts` strictly gated on `stage === "near_end"` emission (rejecting a 3rd caller with `handoff_slot_occupied` and proceeding only on `status === "completed"`, failing closed otherwise) |
| 20 | `mine_cell` / `place_cell` / tool use failed with `inventory_slot_required` even when only one matching stack existed in inventory | `src/actions/primitives.ts` (`prepareHeldItem`) always required explicit `inventorySlot` when the item was not already held | **Adapter — Execution Assistance** (`actions/primitives.ts`): auto-select a unique matching inventory stack when `inventorySlot` is omitted; still fail closed with `inventory_slot_required` when multiple matching stacks exist or inventory is unreadable |

### 5.2 Live Diamond Probe Progression (`curio-test-01-9fcd`, Operator Message ONLY: `"去找到并挖到一颗钻石。"`)

| Probe | Duration | Session | LLM Calls | Avg LLM Latency | Executions (Completed) | Active Action Time | Action Duty Cycle | `skill__status` Polls | Notable Milestones & Findings |
|---|---|---|---|---|---|---|---|---|---|
| **#1 (Baseline)** | 120s | `ses_afe27709` | 9 | 12,168 ms | 5 (0) | 5.1s | 4.2% | — | Trapped in `deliberate`; `learning__flag=0`; `thinkOverlapWithActPct=6.6%` |
| **#2** | 180s | `ses_99f99a7d` | — | — | — | 11.3s+ | — | — | `excavate` dug 11.3s real stairs; exposed `effectsKnown: residual === 0` L4 `operation_unknown` bug |
| **#3** | 210s | `ses_2718536a` | — | — | 9 | — | — | — | Clean stop (`lastError=none`); exposed `ludens.sequence` grant rejection and 3D `reach-block` `unexpected_found` |
| **#4** | 240s | `ses_fd824d47` | — | — | 11 (3) | — | — | — | 5-segment `travel_to ARRIVED`; `near_end` fired live; exposed permanent `deliberate` trap & active-run notice deferral exhaustion |
| **#5** | 240s | `ses_64f7bee8` | 85 | **1,148 ms** (10.6× faster) | 34 (9) | 79.8s | **33.1%** | 14 | Fast de-escalation live; 5 `near_end` milestones settled; **`learning__flag=4`**; mined stone; `thinkOverlapWithActPct=16.2%`; exposed 8/8 `pickup` horizontal failures & status polling |
| **#6 (Final)** | 300s | `ses_9a21692e` | 70 | **1,518 ms** (8.0× faster) | 40 (**14**) | **112.9s** (>103s think) | **36.7%** (8.7× baseline) | **1** (14→1) | Sustained autonomous stair descent to `Y=84`, 3D `pickup` working (19 dirt collected), clean stop (`phase: "stopped"`, zero stray processes) |

### 5.3 Phase 2 Files Changed

#### `E:/LudensAgent/curio-minecraft-adapter`
- `src/actions/primitives.ts`: Unique matching stack auto-selection in `prepareHeldItem` when `inventorySlot` is omitted.
- `src/capabilities/editing.ts`: Full walkable vertical column excavation (`tunnel` 2-high, `stairs` 3-high), ceiling/column liquid & gravity hazard checks, skip already-passable steps when solid cells remain ahead, dynamic default `maxActions`, step-based `residual`, factual `out_of_reach` summary.
- `src/capabilities/interaction.ts`: 3D `pickup` arrival (`radius: 0.85, metric: "3d"`).
- `src/navigation/types.ts` & `src/navigation/coordinator.ts`: `MinecraftNavigationProgressUpdate`, optional `onProgress`, single `near_end` progress milestone helper (`maybeEmitNearEnd`), and 3D eye-offset `travelSearchTarget` for `reach-block`.
- `src/base/capability-templates.ts`: `cell` + `reach-block` normalization in `readTravelInput`, `withNavigationNearEnd` deduplicated milestone coordinator, fixed `effectsKnown` on `excavate`/`place_torch`/`activate_portal`, and `cellsMined`/`lastCell` output on `excavate`.
- `src/operations/port.ts`: Bounded abort-aware sequential handoff wait (`nearEndHandoffTimeoutMs`, default `4_000ms`) gated strictly on `near_end` emission and `status === "completed"`.
- Tests: updated `test/action-b06-evidence.test.ts`, `test/action-mine-place-edges.test.ts`, `test/base-capability-templates.test.ts`, `test/capabilities-edges.test.ts`; added `test/navigation-fluency-handoff.test.ts`.

#### `E:/LudensAgent/Ludens`
- `packages/core/src/runtime/runtime.ts`: Pass `progressStatus: "completed"` into `modes.evaluate` on event wakeups after a completed `deliberate` run so `fast_wakeup` de-escalates to `fast`.
- `packages/core/src/execution/notice-bridge.ts`: Cap active-run deferred retry attempts below `maxAttempts` with flat `backoffMs` retry.
- `packages/core/src/execution/tool-handler.ts`: Append factual automatic milestone/completion notification hint on running status.
- `packages/core/src/extensions/resource-tools.ts`: Fix `capability__list` description (`limit (<=12)`).
- `packages/composition/src/grants.ts`: Exclude synthetic `SEQUENCE_NAMESPACE` from `request.root.namespace` grant check while preserving strict checks on all step namespaces.
- `packages/composition/src/cognition.ts`: Add game-agnostic `deriveLiveEconomicState` reading fresh observed resource collections from `worldProvider.getCurrent`.
- `packages/composition/src/session-runtime.ts` & `packages/composition/src/session-service.ts`: Add `additionalPreloadedPackageIds`, raise progressive disclosure limits to `{ maxGuidanceTokens: 2_400, maxQuickGuideChars: 6_000, maxSchemaTokens: 20_000 }`, and preload lightweight `learning` package in `session-service.ts` while preserving identical tool exposure across `fast` (16k) and `deliberate` (64k).
- Tests: updated `packages/composition/test/cognition.test.ts`, `packages/composition/test/session-runtime.test.ts`, `packages/core/test/execution/delivery.test.ts`, `packages/core/test/runtime/event.test.ts`.

### 5.4 Phase 2 Verification & Coverage
- **`curio-minecraft-adapter`** (`npx tsc --noEmit && node --test --experimental-test-coverage "test/*.test.ts"`):
  - **1,271 / 1,271 passed (0 failed)**; `tsc --noEmit` PASS; `npm run build` PASS & synced to `Ludens/node_modules/@ludens/minecraft-adapter/dist/`.
  - Changed-file coverage (line / branch / function):
    - `src/base/capability-templates.ts`: 100.00% / 95.02% / 98.44%
    - `src/capabilities/interaction.ts`: 98.23% / 87.50% / 100.00%
    - `src/actions/primitives.ts`: 97.98% / 92.49% / 99.21%
    - `src/operations/port.ts`: 97.45% / 94.81% / 100.00%
    - `src/capabilities/editing.ts`: 96.61% / 89.67% / 100.00%
    - `src/navigation/coordinator.ts`: 96.61% / 89.01% / 95.92%
- **`Ludens`** (`npx tsc --noEmit -p packages/core/tsconfig.json && npx tsc --noEmit -p packages/composition/tsconfig.json`, targeted coverage + full `@ludens/composition` and `@ludens/core` execution/runtime/extensions suites):
  - **1,775 / 1,775 passed (0 failed)** (including 209/209 in targeted coverage suite); `tsc --noEmit` PASS.
  - Changed-file coverage from targeted coverage run (line / branch / function):
    - `packages/core/src/execution/tool-handler.ts`: 100.00% / 97.53% / 100.00%
    - `packages/core/src/extensions/resource-tools.ts`: 100.00% / 97.89% / 100.00%
    - `packages/core/src/execution/notice-bridge.ts`: 99.76% / 95.98% / 96.55%
    - `packages/composition/src/session-service.ts`: 95.58% / 88.67% / 85.59%
    - `packages/composition/src/session-runtime.ts`: 94.65% / 88.75% / 83.72%
    - `packages/composition/src/cognition.ts`: 93.90% / 70.48% / 86.67%
    - `packages/composition/src/grants.ts`: 76.38% / 47.83% / 100.00% (all newly edited `SEQUENCE_NAMESPACE` branches covered; remaining uncovered lines are legacy grant parsing/effect-limit branches covered by `grants.test.ts`)
    - `packages/core/src/runtime/runtime.ts`: 72.67% / 61.99% / 77.44% (targeted 7-file run; newly added `phaseCompleted` de-escalation branches covered and full `packages/core/test/runtime/*.test.ts` passed)

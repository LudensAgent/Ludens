# Minecraft autonomy fix --- Session `curio-test-01-2854`

Status: in progress. Branch: `fix/minecraft-autonomous-loop`.

## Symptom

Starting Session `curio-test-01-2854` left the Agent standing still. The Session
connected to the Minecraft server, reported `adapterHealth: ready`, and produced
idle-heartbeat Runs, but the Agent never issued a game action. Repeated Runs
ended after orientation calls such as `world__status`, `capability__list` and
`resource__query`, and some Runs failed with an internal error.

## Evidence collected

LLM traces are enabled on the Session
(`sessions/<sessionKey>/llm-traces/<callId>/{input,output,meta}.json`).
Representative calls before the fix:

| Time (UTC) | Observation |
| --- | --- |
| 2026-11-20T20:13:12Z | Idle heartbeat with 1 model call; no action. |
| 2026-11-20T20:34:10Z | Two calls (world status, capability list); run budget exhausted before any `skill__execute`. |
| 2026-11-20T20:52:09Z | Agent states all skills are `availability: "unknown"` and declines to act. |
| 2026-11-20T20:59:30Z | Run fails: `focus, current turn, or current trigger exceeds the input budget`. |

The capability result at 20:55 showed every Skill with
`availability: "unknown"` and reason `the actual game version is unavailable,
so compatibility is unknown, and no trusted execution binding proof is
available in this session`.

## Root causes and fixes

### 1. Capability availability could never become `available`

`createSkillLayer` was built without an actual game version, so every
compatibility stayed unknown. Even with a matching version, the P7 capability
provider treated "compatible" as `unknown` because the composition never
supplied the live execution binding it already held.

Fix:
- `packages/composition/src/session-runtime.ts` derives the actual game version
  from the trusted package manifest scheme plus the adapter-reported version,
  and passes the Session's live base-implementation bindings.
- `packages/composition/src/skills.ts` forwards `gameVersion` and
  `executionBindings` to the capability provider.
- `packages/core/src/extensions/capability-provider.ts` reports `available` only
  when compatibility is `compatible` and the exact base registration
  (binding key, implementation id and version) matches a live binding. All
  other cases keep their previous `unknown`/`unavailable` facts.

### 2. The fast Run budget was too small to act

The operator profile set `fastTemplate.maxModelCalls` to 2. A Run usually needs
one call to observe, one to inspect capabilities and one to execute; the Run
ended before the third call. The operator profile was raised to
`maxModelCalls: 6`, `maxToolCalls: 24`, `maxDurationMs: 60000` (Profile
revision 3). This is operator configuration, not framework code.

### 3. Context projection was disabled, so one turn exhausted the input budget

`session-service.ts` passed `contextState` without `projection`, which disables
projection in the runtime. Large tool results (a 32-item capability list) stayed
inline; the next call exceeded the fast 16k input budget and the Run failed with
`internal_error`.

Fix:
- `contextState.projection` is enabled with `minProjectedChars: 4096`, so large
  results become bounded artifacts while ordinary observation pages stay inline.

### 4. Capability descriptors did not expose an exact SkillRef

`skill__execute` requires `{namespace, skillId, version, contentHash}`. The
listing exposed an opaque `documentId` and the skill id, so an Agent that had
not read the full Skill document fabricated a ref (observed:
`namespace: "minecraft"`, `contentHash: ""`) and the call was rejected.

Fix:
- `CapabilityDescriptor` gains an optional `skillRef`; the capability provider
  fills it from the registry item, and validation checks it against the
  descriptor version and document hash.
- Tool guidance tells the Agent to use `skillRef` from `capability__list`.

### 5. `capability__list` filtered after paging

A listing query was applied locally to one unfiltered page. Queries such as
`"move"` returned `items: []` with `truncated: true` and a cursor; the Agent
followed cursors through irrelevant pages and spent the whole Run.

Fix:
- `CapabilityProvider.list` accepts an optional `query`; the capability provider
  uses `SkillDiscovery.search` when a query is present, so filtering happens
  before paging. The aggregate still applies the same filter for providers that
  do not understand the query.

### 6. Structured world values were unreadable

World facts rendered JSON values as `json minecraft.vec3.v1`. The Agent could
not see its own coordinates or structured inventory data from `world__status`.

Fix:
- `worldValueText` renders a bounded JSON payload inline (up to 320 characters)
  and keeps the schema id only for larger payloads.

### 7. Execution failures hid the Adapter's reason

`skill__result` contained the Adapter's rejection text (for example
`a waypoint must be 0.05-2 blocks from the previous one`), but the
`execution_failed` lifecycle summary exposed only the code
(`invalid_input`). The Agent could not correct its inputs and eventually
paused its goal after two "coin flip" retries.

Fix:
- `packages/execution/src/runtime.ts` appends the bounded error message to the
  lifecycle summary, so the next turn's event observation carries the actual
  reason.

### 8. A multi-term capability query returned empty pages

Two independent filters disagreed. `SkillDiscovery.search` matched whole
tokens with AND semantics, while the resource aggregate re-applied the entire
query string as one substring. A natural query such as
`"walk waypoints move navigate step travel"` advanced the provider cursor
(offset 8) but the aggregate dropped every descriptor, so the Agent saw
`items: []` plus a cursor and chased empty pages.

Fix:
- `packages/capabilities/src/discovery/matching.ts` keeps full matches first and
  adds a partial fallback: a skill-id token or a specific description token
  (`>= 5` characters) is enough for a candidate. Namespace-only tokens are
  excluded so a generic word such as "game" does not widen every query.
- `packages/core/src/extensions/resources.ts` uses the same any-token rule
  instead of a whole-query substring, so provider-filtered pages are not
  dropped again.

### 9. The Skill document did not lead to the input contract

The exact document body lists the contract id and advertises
`inputContractSection`, but the Agent did not discover
`resource__read {section: "inputContract"}`. Tool guidance now names the
section explicitly.

### 10. An interrupted stop left the Session stuck in `stopping`

Stopping a Session saves `stopping`, closes the runtime, then saves `stopped`.
If the control plane exits between those steps, startup recovery skipped the
record and `start` rejected the phase forever.

Fix:
- `recoverSessions` completes a persisted `stopping` record to `stopped` and
  also restores a persisted `starting` record. Covered by
  `packages/control-plane/test/recovery.test.ts`.

### 12. The Agent could not find its own facts by name

World observations named the avatar's subject `minecraft:self`. The Agent
searched `worldState` for "player" and "inventory", found no player facts, and
concluded that its pose and inventory did not exist.

Fix (adapter):
- The observation intake now names the avatar subject `minecraft:player`, so
  "player", "position" and "inventory" lexical queries reach the Agent's own
  facts. Covered by `test/l5-intake.test.ts`.

### 11. Adapter host did not report the observed dimension

The adapter's `readEnvironmentIdentity` returned no `dimension` field, so the
composition could never bind a spatial space even when the connection was
ready. The adapter now reports `dimension` when the connection observed one and
omits it while the value is `unknown` (missing evidence is not a dimension).

## Known limitation: spatial resource provider

Two independent facts keep `resource__query {source:"spatial"}` unavailable in
this deployment:

1. The control plane's `worldIdentityFor` assigns the implicit generation
   `"default"`. The spatial bridge deliberately refuses a production space for
   that generation (`production spatial identity requires an explicit
   generation`), so wiring spatial would fail Session start.
2. At Session assembly the adapter has not connected yet, so even with the
   adapter dimension fix the pre-connection facts carry no dimension.

Movement and digging through Base Skills are unaffected because navigation and
visibility use the adapter-private spatial store. A follow-up should give each
world an explicit operator-declared generation and resolve spatial options
after the host reports a dimension.

## Verification plan

- Unit tests: capability availability with a matching binding, query filtering
  before paging, JSON world-value rendering, skillRef validation.
- Live: start `curio-test-01-2854`, observe traces and world coordinates, and
  record the timestamps of first movement, first log break and first crafted
  crafting table.

## Autonomy timeline (live)

All times are UTC on 2026-11-20/21.

- 21:47-21:50 — first verified movement. The Agent executed `move.step` and
  `move.explore_toward`; its position changed from the spawn ledge
  `(-803.5, 92.6, -169.5)` to `(-801.2, 93.6, -169.7)`.
- 22:24-22:30 — first blocked-move diagnostics surfaced with the adapter's
  reason (`blocked: move_step S requested 2.00; observed 0.64; stop=blocked`),
  and the Agent found the open direction (west, 4.06 blocks travelled).
- 22:40-22:47 — controlled descent to the lower ledge
  `(-804.4, 90.6, -171.0)` and the first inventory change: two white tulips
  and one dirt.
- 23:00-01:00 — repeated attempts to leave a 1x1 perch with `move.step`,
  `move.descend`, `move.approach` and `block.excavate`. The movement skills
  refused every edge/drop; `move.descend` reported `unsupported`;
  `block.excavate` reported `headroom_blocked`.
- 01:05 — a restarted Session re-observed the world and concluded from two
  immutable entity facts (a skeleton and a dropped dirt entity) that the
  observation pipeline was frozen. It scheduled a long wakeup instead of
  acting.

Current state at the time of this note: the Agent is alive, has moved and
collected items, but has not reached a tree or crafted a crafting table. The
remaining blocker is observation freshness for entities and terrain, not tool
availability or prompt budget.

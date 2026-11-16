# F6 Task: Situation-driven Cognitive and Capability Orchestration

- Status: F6 Mechanism Implementation: Complete (R1/R2 closed)
- Model Evaluation: Pending
- Domain Integration: Pending
- Real Cost Measurement: Not Measured
- Source spec: `ops/mind-runtime/ludens-mindruntime-f6-cognitive-orchestration-development-zh.md`
- Baseline: `422d1eb` on `dev/mind-runtime` (F5 audit tail closed)
- Branch: `dev/mind-runtime`

This document is the only F6 implementation/progress record. The source spec
defines scope and acceptance; this file records actual code facts, decisions,
batch scope, tests, review results, and remaining limitations. The spec's
concept examples are not automatic approval for new public APIs.

## 1. Problem and root cause

F6 is not a new controller. The repository already has the required seams:
a single AgentLoop, F4 progressive tool disclosure, P7 resource providers,
F5 artifact/workspace lifecycle, and P6 execution. The actual gaps are:

1. A capability descriptor can name an `executionToolName`, but discovery does
   not search a package's `toolNames`, so the Agent cannot reliably find the
   package that discloses that tool. This is a real discovery gap, not a
   prompt problem.
2. There is no single evidence-backed composition that exercises
   situation -> explicit cognitive query -> evidence retention -> capability
   list -> authorized behavior -> P6 feedback. Existing tests cover the pieces
   separately.
3. The reference `resource-access` package documents the API but not the
   decision guidance from the spec (query only when it may change the
   decision; missing evidence is not evidence of absence). This is package
   documentation, not runtime behavior.
4. Provider identity exists in entry metadata (`resourceProviderId`,
   `resourceKind`) but the resource Tool Result serializer dropped metadata,
   references, and validity fields. F6.4 preserves them so the Agent can see
   provenance, assumptions, issues, and expiry. No new registry or list API is
   justified.

No new `CognitiveOrchestrator`, `SituationManager`, `CognitiveJobManager`,
`SkillPlanner`, Session/Task/Skill entity, or second AgentLoop is needed.

## 2. Verified baseline interfaces

| Need | Current implementation | Use in F6 |
|---|---|---|
| Resource kinds | `extensions/types.ts` `RESOURCE_KINDS` includes memory/knowledge/cognitive/worldState/capability | Reuse; no new taxonomy |
| Short cognitive query | `CognitiveProvider.query`, `ResourceService.query`, `resource__query` (2,000-char query, bounded providers/items/content/timeout) | Default short path |
| Capability metadata | `CapabilityProvider.search/read/list`, `capability__list`, `resolveCapabilityAvailability` | Guide vs tool-backed behavior |
| Discovery | F4 `system_tools__discover/read/load/unload`, catalog matching id/title/description/tags/fields | Package discovery; tool-name search gap G1 |
| Reference packages | `createReferenceToolPackages()`: `resource-access`, `capability-access` | Reuse; no duplicate registration |
| Situation facts | `ContextFocus.goal/stateSummary/activeTaskIds/activeExternalExecutionIds/importantDecisions`, `ContextSignal` | Bounded situation; P3 does not choose |
| Artifact lifecycle | F5 admission, Reader, workspace, receipts, projection | Cognitive results use the same path |
| Execution | `ExecutionStartRequest` with trusted origin/validity/idempotency; P6 runtime/journal/notice | Behavior tools call P6 from trusted handlers |
| Runtime composition | `MindRuntimeInstOptions` tools/toolPackages/adapter/execution/contextState/subagents | Existing options only |

## 3. F6.1 contract audit decisions

1. **How the Agent learns that resource tools exist.** With
   `toolPackages.mode: "progressive"` and `packages:
   createReferenceToolPackages()`, the four F4 management tools discover
   `resource-access`/`capability-access`; loading a package makes its tools
   visible from the next Model Call. No hidden preload and no new tool is
   added. Evidence: existing `tool-disclosure` example and tests.
2. **Multiple cognitive providers.** `resource__query` accepts `providerIds`
   only to narrow the already-authorized set; the default aggregate query
   works without knowing ids. Each returned entry's metadata carries
   `resourceProviderId`/`resourceKind`; F6.4 preserves that metadata in the
   Tool Result, so the Agent can see which provider answered. An
   exact-selection deployment can still document authorized ids in trusted
   composition guidance. F6 does not add a second provider registry or a
   `cognitive__list` API.
3. **Capability descriptor to package.** `CapabilityDescriptor.usage.type ===
   "tool"` names `executionToolName`; `usage.type === "guide"` is
   documentation, not executable. The package that discloses the tool must be
   discoverable by that name. Current matching omits `toolNames` (gap G1);
   F6.2 extends the existing `fields` match to include manifest tool names.
   No new descriptor field, `matchedBy` variant, or reverse index.
4. **Cognitive query input.** The existing bounded text query plus
   `providerIds`/`limit`/`cursor` is sufficient for short decision support.
   Large source material stays in the parent Transcript/F5 artifact and is
   read with `context__read`; long multi-step research uses the existing P8
   path when configured, otherwise explicit unavailable. No structured
   evidence input field and no hidden query expansion.
5. **Behavior availability.** Only a registered, disclosed, authorized tool
   with a real handler can execute; capability descriptions and guides never
   grant execution. Behavior tools build `ExecutionStartRequest` from trusted
   ToolCall context and call P6. Tests use an explicit fixture tool/port; no
   game action is added to Core.

### 3.1 Public contract decision

No new package subpath, public option, tool, provider kind, descriptor field,
or `matchedBy` variant. Production behavior changes remain additive and
scoped:

1. G1 in F6.2: the existing catalog `fields` match includes
   `manifest.toolNames`, using the already-public discovery result shape.
2. F6.4: resource Tool Results preserve existing entry `metadata`,
   `references`, `expiresAt`, and `synthetic`; no new field type.
3. F6-Final R1: the resource tools reject a final serialized response that
   exceeds the existing `maxResponseBytes` after derived `ref`/`requestedRef`
   fields are added, returning `response_budget_exceeded` without partial
   JSON.

None exposes schemas, grants execution, or changes an existing default. The
`resource-access` guide text is package documentation, not a public API.

### 3.2 Short vs long, cost, cancellation

- Short: `resource__query(source="cognitive")`, read-only, bounded by
  `ResourceQueryLimits` (max 4 providers, 2 concurrent, 12 items, 8,000
  content chars, 32,000 response bytes, 10s timeout), cancellable through the
  Tool Call signal. `sideEffect: "none"` is not a cost claim.
- Long: existing P8 subagent composition only; missing P8 returns a clear
  unavailable/error. No background Promise or new job manager.
- Paid providers: the F6 reference uses deterministic local providers. A paid
  LLM provider requires explicit composition approval, a documented budget,
  and real usage reporting; it is not enabled by default.
- Cancellation: ResourceService propagates the Tool Call signal; a cancelled
  result is not admitted as success and no workspace write is attempted.

## 4. Batch plan

| Batch | Scope | Production change | Acceptance |
|---|---|---|---|
| F6.1 | Contract audit and decisions | None | This section; no fabricated APIs; no new authority state |
| F6.2 | Progressive discovery | Catalog `fields` match includes `toolNames`; update `resource-access` guide text | Discover by execution tool name; package load visible only next Model Call; missing provider/tool distinct |
| F6.3 | Bounded situation | None expected; verify existing focus/signal path | No provider call before explicit Tool Call; simple task can act without cognition; event/risk does not execute |
| F6.4 | Result/evidence/workspace | None expected; verify F5 admission of resource results | Large cognitive result is readable/re-readable; commit evidence/assumptions preserved; re-read and same-batch rules unchanged |
| F6.5 | Behavior/feedback/reflection | None expected; fixture behavior tool + P6 | Only explicit authorized call executes; accepted/running/failed/completed distinct; reflection via workspace only |
| F6.6 | Reference composition and handoff | Example + bounded evidence report | Pure-local run; configuration documented; mechanism/model/domain status separated |

## 5. Test seams

- Catalog public `discover/read` (`tool-packages/catalog.ts`) for G1.
- Runtime public `createMindRuntimeInst` + actual `ModelRequest` inspection for
  discovery, situation, cognition, workspace, and execution integration.
- Existing F5 regression suites for read/commit/consumption; reuse, do not
  duplicate store-internal tests.
- Existing P6 tests for journal/notice semantics; the F6 composition test
  supplies an explicit fake execution port and behavior tool.
- One new `test/runtime/cognitive-orchestration.test.ts` is the F6 reference
  suite; it grows per batch and asserts public behavior, not private helpers.

## 6. Progress

| Batch | Status | Review | Commit |
|---|---|---|---|
| F6.1 | Complete (audit/decisions) | Included in F6.2–F6.6 reviews | `56e6bde` |
| F6.2 | Complete (code committed) | Standards 2 rounds PASS; Spec 2 rounds PASS | `75aad80` |
| F6.3 | Complete | Standards 2 rounds PASS; Spec 2 rounds PASS | `8bbb95f` |
| F6.4 | Complete (code committed) | Standards 3 rounds PASS; Spec 3 rounds PASS | `7aca584` |
| F6.5 | Complete | Standards PASS; Spec PASS | `6d4f34b` |
| F6.6 | Complete | Standards 3 rounds PASS; Spec 3 rounds PASS | `ed470b3` |
| F6-Final R1/R2 | Complete | Standards 2 rounds PASS; Spec 2 rounds PASS | `293c235` |

### 6.1 F6.2 — Progressive discovery (record)

- Baseline HEAD: `422d1eb`.
- Goal: make a capability descriptor's `usage.executionToolName` resolvable
  to the package that discloses that tool, without preloading schemas or
  adding a reverse index; state the evidence boundaries in the reference
  guide.
- Approved public difference: none. The existing catalog `fields` match now
  includes `manifest.toolNames`; no new `matchedBy` variant, descriptor field,
  export, option, or package subpath. Reference `resource-access` content
  changed to `1.1.0` (guide sentence + on-demand `when-to-query` document).
- Files: `src/tool-packages/catalog.ts`,
  `src/tool-packages/reference.ts`, `test/tool-packages/catalog.test.ts`,
  `test/runtime/tool-disclosure.test.ts`.
- Reused authorities: F4 catalog/controller, `ResourceService`,
  `CapabilityProvider`, Dispatcher; no new state owner.
- Tests: catalog 29/29; runtime tool-disclosure 14/14; full core 1687/1687;
  `tsc --noEmit` clean. The end-to-end test asserts actual `ModelRequest`
  tool visibility (`game__look` absent at requests 0-4, present at 5), the
  capability descriptor's `executionToolName`, the final discover item
  `game-access`/`matchedBy: "fields"`, and the dispatched result.
- Inherited coverage cited, not re-implemented: package-load-next-call
  (`tool-packages/controller.test.ts` "agent loop applies a load on the next
  Model Call only", including same-batch non-execution); missing provider
  (`tool-disclosure.test.ts` "progressive mode without a resource provider
  reports unavailable tools"); unauthorized/guide (loading a package does not
  grant execution permission; caller access policy overrides built-in
  management authorization); missing execution tool
  (`extensions/resource-tools.test.ts` capability availability cases).
- Review: Standards round 1 PASS with four non-blocking findings (stale hint,
  docstring scope, document id, test name) → fixed → round 2 PASS on the
  final diff. Spec round 1 PASS with one partial end-to-end chain and two
  inherited-coverage notes → end-to-end test added → round 2 PASS.
- Accepted: existing test-harness boilerplate duplication in this file.
- Next: F6.3 bounded situation tests.

### 6.2 F6.3 — Bounded situation (record)

- Baseline HEAD: `75aad80`.
- Goal: verify the existing focus/signal/trigger presentation; no new
  production behavior.
- Files: new `test/runtime/cognitive-orchestration.test.ts`.
- Evidence:
  - Simple task with a wired, counted `CognitiveProvider` calls only the
    resident `game__look`; zero provider queries, two model calls, bounded
    tool view (four management tools + resident look), no package guide.
  - The focus goal/state and signal text appear in a dynamic system message,
    distinct from the stable `SYSTEM` prompt.
  - A `game_event` trigger with a signal runs one model call, zero tool calls,
    zero provider queries, and zero P6 starts; the request contains the event
    name and signal summary, and explicitly omits the raw payload.
- Deferred with reasons (not silently claimed):
  - T06 positive half (explicit query and authenticated source binding) is
    exercised by F6.4's cognitive query scenario.
  - Reasoning-mode/budget invariance is exercised where a query exists (F6.4);
    this batch has no cognition call that could change them.
  - P5 ingress/wakeup is covered by `test/runtime/event.test.ts`; F6.3 uses the
    same Run boundary with a caller-supplied trigger/signal, not a second event
    manager. Dynamic-entry placement is covered by
    `test/context/assembler.test.ts` (separate dynamic message; external
    content labelled untrusted); F6.3 adds a stable-vs-dynamic assertion but
    does not claim that existing coverage as new evidence.
- Review: Standards two rounds PASS. Spec round 1 found missing T07 query-count
  evidence, unasserted payload boundedness, and placement/mode gaps; fixes add
  a counted provider, model-call count, payload-omission assertion, and a
  stable-vs-dynamic message check. Round 2 PASS pending.

### 6.3 F6.4 — Result, evidence, and workspace closure (record)

- Baseline HEAD: `8bbb95f`.
- Production change: `resource__query`/`resource__read` entry serialization now
  preserves `metadata` (including the provider-added
  `resourceProviderId`/`resourceKind`), `references`, `expiresAt`, and
  `synthetic`, alongside the existing source/version/hash/provenance fields.
  This is additive Tool Result content; no public type or API change.
- Files: `src/extensions/resource-tools.ts`,
  `test/extensions/resource-tools.test.ts`,
  `test/runtime/cognitive-orchestration.test.ts`.
- End-to-end evidence: a large `resource__query(source="cognitive")` result is
  admitted to F5, projected as a reference view, read through
  `context__read`, committed with structured evidence and assumptions,
  published, and shown as a distilled view in the next actual ModelRequest.
  The read page retains the provider's assumptions, partial completeness, and
  issue text; the workspace keeps the finding assumption and evidence range;
  the Reader's page content is exactly equal to the original tool-result body.
- Conflict/expiry scenario (T18): after the commit, a signal observation at
  time 2000 (`sig_survey_change`) is recorded through `context__workspace` as
  an explicit conflict and uncertainty at revision 3; the conflict string
  carries the observation time and identity. The earlier finding keeps its
  `inferred` kind, evidence range, and assumption; the final actual
  ModelRequest still shows "(inferred)" and "Conflicts: 1". The new
  observation is appended, not promoted to truth, and the workspace API
  performs no automatic overwrite. The resource entry's `expiresAt` is
  preserved through query serialization.
- Configuration facts recorded for F6.6:
  - With F5's `context-management` package preloaded and P7 `resource-access`
    loaded, the default 8k schema-token guard is too small (observed 8,214).
    The reference composition must raise `toolPackages.limits.maxSchemaTokens`
    explicitly, or avoid preloading one package.
  - `context__commit` (and `context__workspace`) require explicit caller
    authorization; the built-in package policy only permits the four
    management tools, so an explicit `tools.accessPolicy` is part of the
    reference composition. The F6 test uses allow-all for mechanism coverage;
    F6.6 must scope the reference policy to the operations it demonstrates and
    include a truthful denial case rather than copying allow-all.
- Tests: `resource-tools` 15/15 (query + read evidence preservation, including
  a forged `resourceProviderId`/`resourceKind` losing to the trusted provider
  identity); F6 suite 3/3; full core 1692/1692; `tsc --noEmit` clean.
- Review: Standards round 1 PASS (non-blocking serializer allowlist/setup
  notes; forged-identity and direct read tests added). Spec round 1 PASS with
  T18 partial and a weak transcript assertion; a bounded conflict scenario and
  exact page/transcript equality and T18 time/inference assertions were added.
  Standards and Spec round 3 PASS on the final diff.
- Deferred/cited: same-range re-read and same-batch read+commit remain covered
  by the F5 regression suites; F6.4 adds the P7-to-F5 closure, not a duplicate
  store test.

### 6.4 F6.5 — Behavior call, feedback, and reflection (record)

- Baseline HEAD: `7aca584`.
- Production change: none. The test uses the existing capability catalog,
  progressive packages, Dispatcher, P6 execution runtime, and a fixture
  behavior tool registered through `execution.tools`.
- Files: `test/runtime/cognitive-orchestration.test.ts`.
- Evidence (table-driven authorized/denied cases):
  - `capability__list` returns a descriptor with
    `usage.executionToolName: "fixture__perform_work"`; discover by that tool
    name finds `work-access`; loading discloses the tool only from the next
    Model Call (actual request tool lists).
  - Only the explicit `fixture__perform_work` call starts P6: one start with
    the trusted capability, Tool Call id, and arguments; the Tool Result is
    `running` with `executionStatus: "running"`. A running result ends the Run
    and waits for P6 feedback; no extra model call is invented.
  - With the caller policy denying the tool, the Dispatcher returns
    `permission_denied`, zero starts occur, and the model gets one more call
    with the failed result. Loading/guide/catalog visibility never grants
    permission.
  - No workspace or memory write is performed by the execution path; the
    reflection and evidence-retention path remains F6.4's workspace update.
- Inherited coverage cited: the accepted/running/failed/completed status table
  is `test/execution/handoff.test.ts`; running handoff and notice wakeup are
  `test/runtime/execution.test.ts`; restart/no-duplicate-start and binding
  recovery are `test/runtime/integration.test.ts`; caller-policy override is
  `test/runtime/tool-disclosure.test.ts`. This batch verifies the
  capability-to-explicit-call entry, not a second execution engine.
- Tests: F6 suite 6/6; full core 1695/1695; `tsc --noEmit` clean.
- Review: Standards PASS (no blocking findings). Spec PASS (no blocking
  findings; inherited-coverage citations corrected).
- Deferred: no automatic Memory/L6 skill learning; no reflection automation.

### 6.5 F6.6 — Reference composition, configuration, and handoff (record)

- Baseline HEAD: `6d4f34b`.
- Files: `examples/mind-runtime/cognition.ts` (new reference composition),
  `examples/mind-runtime/README.md` (configuration and status checklist).
- The example runs a pure-local composition: fake model, fixture cognitive
  and capability providers, fixture behavior tool, fake P6 port, progressive
  packages, F5 workspace + projection, explicit access policy, a fixed
  incrementing clock and deterministic ID source, and controllable
  trigger/failure modes
  (`--event`, `--deny-work`). It executes discover/load resource -> cognitive
  query -> F5 read -> structured commit -> capability list -> discover/load
  work -> explicit bounded call -> P6, and prints a bounded JSON report.
- Verified runs (Node 24 type stripping):
  - default: `status: completed`, 10 model calls, 9 tool calls, workspace
    revision 2, one retained inferred finding with its evidence range, one
    P6 execution identity/status/summary, and the documented tools only.
  - `--event`: the same chain under a `game_event` trigger plus signal.
  - `--deny-work`: `fixture__perform_work` reaches the Dispatcher, is denied
    with `permission_denied`, zero executions start, and `needsHuman: true`.
  - The report includes trigger, call order, permission denials, errors,
    final message (scripted; under denial it states the denial, not an
    execution), workspace revision, execution identity/status/summary,
    projection counts/estimated savings from `context_build` metrics,
    `context_state` counts, versions, configuration, and separated status
    notes.
  - The example passes an ad-hoc strict `tsc --noEmit` invocation (examples
    are outside the core tsconfig).
  - Two consecutive default runs produce byte-identical JSON, including the
    artifact evidence ref, because the runtime clock and ID source are
    injected.
- Report separates: mechanism integration Passed (scripted local run);
  real-model usage behavior Not Run; real game integration Not Run; real
  cost/cache benefit Not Measured.
- Configuration recorded in the README: model/profiles, adapter/providers,
  progressive packages + preloaded ids, explicit `maxSchemaTokens: 24_000`
  (the default 8k guard is too small for F5+P7 tools in this composition),
  scoped access policy, contextState/workspace/projection, in-memory
  execution Journal/port, no subagents, and the observability limits.
- Review: Spec round 1 found an incomplete report, a README overclaim, and
  missing failure/event injection; fixes added execution identity/status,
  projection metrics, permission denials, versions, errors/needsHuman, a
  fixed clock/id, `--event`, and `--deny-work`. Round 2 found a nondeterministic
  report and a contradiction where the scripted stop message claimed execution
  in deny mode; fixes injected deterministic IDs and made the stop response
  read the `call_work` result. Round 3 PASS on the final diff (both axes).
- The example's final message is scripted model output, not evidence; the
  execution fact is the separate `executions` entry.
- Known limits carried to Final: no real-model evaluation, no real L5/L6
  integration, no memory writes or skill learning, no measured provider cost,
  no persistent restart store in the example.

### 6.6 F6-Final — Final response budget and execution-feedback closure

- F6-R1: `resource__query`, `resource__read`, and `capability__list` now
  measure the exact serialized Tool Result body with `Buffer.byteLength` and
  compare it to the existing `ResourceCallContext.limits.maxResponseBytes`.
  If the service-level object fit but the tool-derived `ref`/`requestedRef`
  pushed the final body over, the tool returns a bounded failed result with
  `response_budget_exceeded`, `maxBytes`, and `actualBytes`; it never returns
  half a JSON document or drops metadata/references/expiry to fit. The
  regression table measures a wide run, then re-runs with
  `maxResponseBytes = finalBytes - 1`; it covers query and read with
  multibyte metadata and asserts a failed bounded result.
- F6-R2: a table-driven cross-Run scenario starts one explicit P6 execution,
  ends the Run on the running result, emits a failed terminal event through
  the fake port, and lets the real ReceiptBarrier/NoticeBridge/P5 path wake a
  new Run. The new actual ModelRequest carries the execution id and failure;
  its F4 view does not inherit the previous Run's loaded work tool; the model
  explicitly calls `context__workspace` to record the failure as a conflict
  and uncertainty. A second branch emits a completed terminal event and the
  new Run records an uncertainty that the execution completed but no goal
  outcome was observed; conflicts stay empty, so completion is not promoted
  to goal success. Both branches keep the same Session with two Runs and one
  workspace at revision 2; starts remains 1, and re-emitting the terminal
  event does not start another execution. No Memory write or Skill
  publication is involved.
- Tests: `resource-tools` 16/16; F6 suite 9/9; full core 1699/1699;
  `tsc --noEmit` clean.
- Review: Standards round 1 PASS; round 2 found the completed branch's test
  duplicated the failed branch, fixed by one labeled case table with a shared
  `runNoticeScenario` and `evt_${type}` ids; round 3 PASS. Spec PASS on both
  branches and on the consolidated table.
- This closes the audit's two F6 freeze blockers without adding a manager,
  a new tool, or a new public option.

## 7. Completion status and deferred work

- **Mechanism integration: Passed for the local reference composition and the
  F6 suite.** Evidence: F6.2 discovery-by-tool-name; F6.3 bounded
  situation/no automatic cognition; F6.4 P7-to-F5 evidence retention,
  read/commit, conflict recording, and exact transcript preservation; F6.5
  explicit authorized behavior/P6 start and denial; F6.6 local reference run.
- **Real-model usage behavior: Not Run.** No recorded real model, no
  non-scripted choice evaluation, no claim that a model will choose cognition
  or behavior appropriately.
- **Real game integration: Not Run / Domain Integration Pending.** Fixture
  providers and tools are not game implementations; no building, farming,
  maintenance, or spatial solver exists in Core.
- **Real cost and cache benefit: Not Measured.** No provider usage, token
  cache, or money claim; `cost` stays unknown.
- **Long-term memory and L6 skill learning: Not Provided.** Reflection is a
  workspace update through existing tools; it is not a memory write or skill
  publication.
- **F5 deferred fixture:** the full multi-document/conflict fixture remains a
  Final item; F6 does not duplicate it.
- **Known interface limits:** no new cognition subpath, tool, provider kind,
  `matchedBy` variant, or runtime cognition option. Provider identity is
  preserved through existing metadata; capability discovery uses the existing
  `fields` match. The default 8k schema guard requires explicit composition
  configuration when F5 and P7 tool packages are combined.

### 7.1 Final verification evidence

- Full core: 1699 pass / 0 fail; `tsc --noEmit` clean.
- Coverage (full suite): `tool-packages/catalog.ts` 100/99.52/100;
  `tool-packages/reference.ts` 100/100/100; `extensions/resource-tools.ts`
  100/99.06/100.
- Example: default, `--event`, and `--deny-work` run successfully; two default
  runs are byte-identical; strict ad-hoc `tsc --noEmit` clean.
- Commit index: F6.2 `75aad80`, F6.3 `8bbb95f`, F6.4 `7aca584`, F6.5
  `6d4f34b`, F6.6 `ed470b3`, F6-Final `293c235`; documentation `56e6bde`,
  `3892b20`, and the final docs commit.
- Review summary: F6.2/F6.3/F6.5 each passed Standards+Spec after fixes;
  F6.4 and F6.6 needed three rounds (deterministic evidence, T18 time, denial
  message, exact transcript, report completeness). No blocking findings
  remain on the final diffs.

### 7.2 Non-goals

- Real-model autonomous choice evaluation: Not Run; requires recorded model
  version and repeated trials, not scripted tool sequences.
- Real game L5/L6 integration: Domain Integration Pending.
- Long-term memory writes and L6 skill learning/publishing: not provided.
- Real paid-provider cost/cache measurement: Not Measured.
- F5's full large/multi-document fixture remains deferred to Final.
- No game-specific building/farming/maintenance strategy in Core.

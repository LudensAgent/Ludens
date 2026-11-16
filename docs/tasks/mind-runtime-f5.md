# MindRuntime F5 — Context Information Lifecycle

> Status: In Progress
> Branch: `dev/mind-runtime`
> Implementation baseline: `8afc3f37997a86fbbcd094d60bb5b64488f8805d`
> Primary plan: `ops/mind-runtime/ludens-mindruntime-f5-context-lifecycle-development-zh.md`
> Scope: F5.1–F5.6 as defined by the primary plan. This file is the progress
> record and decision index; it does not duplicate the plan text.

## 1. Problem and root cause

Long persisted Tool Results are re-sent in later Model Requests. Character
truncation bounds transport but does not preserve a recoverable source,
task-level conclusions, evidence, or execution status. The current Turn's
complete tool interaction is protected from normal history compaction, so the
same body can keep occupying every request.

F5 separates four carriers: the append-only Transcript (P1), readable result
artifacts, a bounded task Working Context, and a per-Model-Call request view.
The first stage only builds result access and admission; it does not change the
model-visible presentation.

## 2. Batch plan

| Batch | Scope | Acceptance focus | Status |
|---|---|---|---|
| F5.1 | Result artifacts, idempotent admission, bounded Reader | exact re-read, one execution, ownership, hash/range errors, restart | Completed (`8456e93`) |
| F5.2 | Working Context and task binding | cross-Run continuity, isolation, CAS, F3 fence | Completed (`acfb03c`) |
| F5.3 | Explicit distillation and commit | evidence attribution, candidate/publish, failure recovery | Completed (`837a655`) |
| F5.4 | Legal request projection and reduction | faithful-copy preserved, bounded repeated bodies | Completed (`8bf717f`) |
| F5.5 | Budget, deterministic cache, observability | one budget, cache invalidation, measured usage | Completed (`bc3d262`) |
| F5.6 | Integration, rollback, freeze | end-to-end fixture, baseline comparison, evidence | Completed for implemented scope; real-provider baseline and §22.2 full fixture deferred |

Each batch follows: read plan → implement → focused tests → mandatory
`code-review` → fix → re-review → commit. Documentation commits are collected
at the end.

## 3. F5.1 decisions

**Approval evidence:** the user instructed this session on 2026-11-16 to
proceed with F5 strictly according to the primary plan. The recommended
directions in plan §26.2 are therefore the approved basis for F5.1; each
deviation is recorded below. `codebase-design` was invoked because the batch
introduces a module and public contracts; its assessment is in §4.1, and the
durable decision record is ADR 0014.

| Decision | Choice | Rationale |
|---|---|---|
| Public module | `@ludens/core/context-state` | One minimal seam for artifacts, access, and later workspace contracts; avoids overlapping managers. |
| Original record | Transcript is unchanged; artifacts are derived references | No history rewrite, no duplicate blob storage, restart-safe. |
| Artifact identity | Opaque `ctx-artifact:` id encoding session, source message, and content hash | Verifiable and deterministic; the resolver re-validates against P1 and locates the sequence from the Transcript. |
| Admission | Awaitable post-persist hook on AgentLoop | Covers all persisted results, including `running`/partial batches; does not reuse the synchronous F4 callback. |
| Admission failure | Recorded degradation; run result unchanged | An executed game action must not become `failed` because indexing failed. |
| Reader | Resident `context__read` when F5 is enabled | Prevents an unreachable-reference deadlock; pages are returned inline and are not re-externalized. |
| Authorization | Session-bound access; no built-in write grant | F5 `session` side-effect tools do not inherit the F4 four-tool default. |
| Cancellation | An aborted admission admits nothing; the Run outcome is unchanged | No result is lost: the Transcript remains readable and the descriptor is re-derived lazily. |
| Borrowed access | Owns its reader limits and binding; default-access options are rejected together | Prevents configuration fields that would be silently inert. |
| Default | F5 disabled; explicit `contextState.enabled` | Compatibility path unchanged. |

### 3.1 F5.1 implementation notes

- Public subpath: `@ludens/core/context-state`.
- Artifact identity: opaque `ctx-artifact:` id over
  `(sessionId, messageId, contentHash)`; the resolver re-reads the exact
  persisted message and re-verifies the hash on every read.
- Content hash: `sha256:` over UTF-8 bytes.
- Range unit: Unicode code points; pages never split a surrogate pair.
- Cursor: versioned payload bound to the artifact key, hash, and next offset.
- Envelope bounds: per-page code-point limit, serialized response character
  limit, and estimated response Token limit; a page always makes progress or
  the read fails explicitly.
- Admission read-back: each persisted batch is read back from P1 by sequence
  and checked for message id/role/content hash. A read-back failure records
  `index_failed`; a same-id/different-hash persisted message reports
  `artifact_conflict`.
- World binding: descriptors carry the trusted binding; a caller-supplied
  binding that differs is rejected with `access_denied`.
- Index bounds: descriptor, message-id, and sequence indexes share the
  `maxArtifacts` bound. Eviction never invalidates a reference; it is
  re-derived from P1 on the next read.
- Admission issues (`artifact_conflict`, `invalid_result`, `index_failed`)
  are reported through the runtime error observer; they do not fail the Run.
- Error codes: `invalid_request`, `artifact_not_found`, `artifact_unavailable`,
  `access_denied`, `hash_mismatch`, `range_invalid`, `invalid_cursor`,
  `budget_exceeded`.
- The Reader page result is marked `contextArtifactPage` and is never admitted
  as another artifact body.

### 3.2 F5.2 decisions

- **Workspace store**: one `WorkingContextStore` seam with seven methods.
  The runtime defaults to an in-memory store; a file-backed reference
  implementation is injectable. `revision` is the compare-and-swap token.
- **Idempotency**: `operationId` is the trusted Tool Call id, never a
  model-supplied field. A bounded per-workspace operation log makes retries
  return the committed revision without appending again.
- **Ownership**: writes go through `createFencedWorkingContextStore`, bound to
  one Session and the runtime's lease fence; reads stay direct.
- **Model injection**: only the explicitly selected workspace is merged into
  `ContextFocus.stateSummary`/`activeTaskIds`. P3 treats focus as mandatory,
  so the overview is preserved or the build fails explicitly. Full findings,
  constraints, and references are read on demand with `context__workspace`.
- **Authorization**: `context__workspace` has `session` side effects and is
  denied unless the caller's access policy allows it. It does not inherit the
  F4 four-tool default. The controlled `context-management` ToolPackage exposes
  it in progressive mode.
- **Lifecycle**: suspend/close remove the workspace from the active set but
  keep the data readable. Close is not goal completion and never writes L5
  memory.

### 3.3 F5.3 decisions

- `context__commit` stages a structured candidate in the workspace record and
  returns `accepted_pending_commit`; it does not publish in the tool handler.
- The AgentLoop post-persist acceptance hook publishes the candidate after the
  Tool Result is persisted. Publication uses the workspace revision CAS and is
  idempotent by Tool Call id. F5-Final settles a stale candidate before
  reporting `revision_conflict`; it is never applied to the newer revision.
  The original source remains readable.
- Evidence is verified against the persisted `context__read` pages
  (artifact id, content hash, code-point range, and whether the end was
  reached). Artifact evidence that was never read is rejected; claimed ranges
  beyond read pages are rejected. Non-artifact references are declared
  evidence and are not treated as verified observations.
- `reviewedRefs`/`omittedRefs`/`unresolved` coverage is stored on the
  workspace; `unresolved` also enters `pendingQueries`. Extracted vs inferred
  kinds are preserved; a reference never proves the statement true.
- Runtime-computed `partialRefs` mark cited artifacts whose descriptor is
  partial/unknown. Non-artifact refs are stored in `unverifiedRefs`; they are
  declared evidence, not verified reads. Release candidates require a complete
  source and a full read from offset 0 through the end.
- Evidence refs may declare freshness `current`/`recent`/`historical`/
  `unknown`; it is preserved in coverage as an Agent-declared property, never
  upgraded to a verified world fact.
- Reconciliation: at the start of each Run and on Session restore, persisted
  `context__commit` Tool Results with a pending candidate are published
  idempotently via `getCandidate` then `publishCandidate`. Reconciliation
  errors are reported through the runtime observer and leave the candidate
  pending.
- `releaseCandidates` require full read coverage of the cited artifact. They
  mark possible reduction for F5.4; nothing is deleted in F5.3.
- The commit tool has `session` side effects and requires the caller's explicit
  authorization. The `context-management` package includes it.

### 3.4 F5.4 decisions

- The P3 contract is a bounded `ContextProjectionPlan`: one entry per
  persisted Tool Result, with `sourceMessageId`, real `sourceSequence`,
  `sourceContentHash`, a trusted `artifactRef`, a `readTool`, and the
  `original|reference|distilled` presentation. Distilled entries carry the
  workspace id/revision and only structured retained findings, constraints,
  and uncertainties.
- L7 builds the plan once per Model Call (`runtime/projection-plan.ts`, a
  narrow port over session transcript + active workspace). It uses P3's
  shared `readTail` window (Active Context plus the post-anchor/trigger
  window), uses the derived artifact ref for completed results, and only uses
  `distilled` when the active workspace's
  `releaseCandidates` contains that ref and retained conclusions cite it. No
  model summarisation happens during the build. Results from
  `context__read`/`context__workspace`/`context__commit` are excluded so a
  control-plane answer is not hidden behind another reference loop.
- P3 re-verifies the source role, identity, real sequence range, completed
  status, and SHA-256 content hash, then renders a deterministic JSON
  envelope. An entry whose source was compacted/dropped is ignored; an entry
  that matches a present source but fails verification fails the build.
- Projection is applied after `groupMessages` legality/pairing checks and
  before `selectContext`, so projected token counts drive the budget and
  selection. Ordinary messages remain faithful copies; the Validator permits
  a different content only when it equals the same deterministic rendering.
- Reference views carry status, external execution id, artifact ref/hash,
  coverage, a bounded preview, and the Reader entry. Distilled views carry
  the workspace revision, retained conclusions, and the Reader entry. Failed,
  running, and cancelled results are never replaced.
- The original transcript is never written. `contextState.projection` is
  opt-in; omitting it keeps original bodies. Compaction/restart still read the
  original artifact through `context__read`.
- `sameMessageCopy` now compares `metadata.contextArtifactPage`, so a projected
  request cannot toggle the read-page marker while matching the transcript.
- A plan-level `workspaceId`/`workspaceRevision`, when present, must match every
  distilled entry; this prevents a plan from mixing workspace revisions.
- The runtime falls back to a reference view if a distilled rendering would
  exceed the P3 bounded view size or would not be smaller than the source; a
  plan is never silently unbuildable and the trace does not grow the request.
- L7 supplies a trusted `ContextProjectionVerifier`. It resolves every entry
  through the session/world-bound artifact access and checks the live active
  workspace revision, `releaseCandidates`, and exact retained conclusions.
  P3 binds the returned receipt back to the plan (`validateProjectionReceipt`)
  and records it in the build trace. Stale revisions, foreign refs, forged
  findings/constraints, and missing release candidates are rejected.
- The mandatory workspace overview now carries up to six retained findings
  with their first evidence ref (bounded), release-candidate findings first
  and then newest first, in addition to constraints and summary. If selection
  drops a distilled group, up to six committed conclusions and their first
  source ref remain in the focus; the full workspace is read on demand.
- The public Validator is not called by every build; the build gates the
  projection through the trusted verifier and the deterministic renderer.
  `engine.validate` remains the independent audit seam for callers/tests.

## 4. F5.1 test seams

- `createContextArtifactAccess` public API: admission, describe, paged read,
  cursor binding, hash/version/range errors, cross-session denial, restart.
- `createAgentLoop` optional `acceptToolResults` hook: awaited once per
  persisted batch, includes `running`/partial batches, excludes deferred-only
  calls, and never rewrites execution status on failure.
- `createMindRuntimeInst` composition: disabled path registers no reader and no
  hook; enabled path registers the resident reader and admits results.
- `context__read` tool handler: bounded envelope, JSON/Unicode boundaries,
  no recursive artifact for its own page.

### 4.1 Design review (`codebase-design`)

- `ContextArtifactAccess` is a deep module: three methods hide transcript
  resolution, hashing, paging/cursor binding, response bounds, world binding,
  and bounded derived indexes.
- Dependency direction remains downward/neutral: `context-state` imports
  protocol, context types, and P1 types; it does not import `agent` or
  `runtime`. P2 keeps its own persistence input and F5 keeps its admission
  input so a lower-level module does not depend on the Agent Loop.
- The access port has a production transcript adapter and injectable adapters
  for tests and future origins; the Reader tool is a thin adapter at the tool
  seam that adds argument parsing, bounded errors, and the page marker.
- `describe()` is not dead: F5.1 §16 requires it and external callers can
  inspect an artifact before planning. The F5.4 runtime plan builder derives
  refs from persisted results and currently does not call `describe()`; this
  is an explicit boundary, not a claim of use. The duplicated result origins
  and `sourceVersion` were removed until a producer exists.
- No blocking design finding. Shared budget policy can be extracted in F5.5
  when result pages, working context, and auxiliary calls share one
  accounting model.

### 4.2 TDD assessment (`tdd`)

- Tests cross the recorded public seams and use independent expected values:
  literals, Node's SHA-256, the transcript's own sequence facts, and the
  original fixture content. Implementation helpers are not used to derive the
  expected hash.
- Failure diagnostics identify the table case or behavior; table loops carry a
  label into the assertion message.
- F5.1's implementation preceded its test suite; red-before-green ordering was
  not recorded for that batch.
- F5.2 used the recorded store/seam design first. One production change did
  follow a red → green cycle: the boundary test exposed a raw filesystem error
  escaping `writeJson`, the test failed, and the fix wrapped it as
  `storage_unavailable`.
- F5.3 likewise authored its candidate/read-ledger suite after the seam; the
  tests cross public seams and use independent fixture values, but red-before-
  green ordering was not recorded. F5.4 will use smaller vertical slices with
  the failing test first.

### 4.3 F5.2 design review (`codebase-design`)

- `WorkingContextStore` is a deep module: seven methods hide lifecycle, CAS,
  operation idempotency, bounded entries/references, selection, and
  persistence. No new overlapping manager was introduced.
- Persistence is an internal seam with two real adapters (memory and file), so
  the seam is earned rather than hypothetical. `createFencedWorkingContextStore`
  is an ownership adapter at the same public seam; it adds Session binding and
  the lease fence without widening the core store.
- Dependency direction is downward: `context-state` imports protocol/session/
  context types; the runtime imports context-state. P2's request builder stays
  workspace-neutral by accepting an asynchronous focus resolver.
- The workspace overview reuses the mandatory `ContextFocus` entry instead of
  adding a new P3 field prematurely; F5.4 can introduce a typed projection
  input when the request projection needs it.
- `tool-response.ts` is a shared bounded-error adapter used by both the Reader
  and workspace tools, removing duplicated envelopes.
- No blocking design finding. The seven-method interface is kept because each
  operation has distinct ownership, CAS, and failure semantics.

### 4.4 F5.2 test seams

- `WorkingContextStore` public methods catch lifecycle, CAS, idempotency,
  budget, selection, and corrupted-record behavior. They miss the runtime lease
  wrapper and model-facing argument parsing; the fenced-store and tool/runtime
  tests cover those.
- `createWorkspaceTools` catches operation dispatch, argument bounds, bounded
  error envelopes, and the management package contract. It misses Dispatcher
  authorization (runtime denial test) and real provider tool selection.
- `createMindRuntimeInst` catches selected-workspace focus injection, tool
  visibility/authorization, progressive package discovery, external handoff,
  and close. It misses cross-process concurrency, real provider cache behavior,
  and cost measurement.
- The async focus resolver catches per-Model-Call revision resolution. It
  misses real store latency; the store tests cover failure modes.
- Prompt/cache-hit verification and cost measurement are F5.5. F5.2 verifies
  request composition, not provider cache savings.

### 4.5 F5.3 design review (`codebase-design`)

- `context__commit` is a deep adapter: argument parsing, the transcript-derived
  read ledger, range/hash/full-read verification, and bounded errors live
  behind one tool handler. The store owns candidate persistence, CAS, and
  publication. The split is deliberate: the tool is the evidence-trust seam;
  the store is the workspace-invariant seam.
- The read ledger reuses P1's persisted `context__read` pages rather than
  introducing a second authority; it is restart-safe and bounded by the
  transcript. Reader metadata now carries page range, hash, and completion.
- Publication uses the existing AgentLoop post-persist acceptance seam; there
  is no hidden background promise and no second Run state machine. A
  publication conflict is reported through the runtime observer.
- `WorkingContextStore` grew to ten methods. The candidate methods are a
  distinct lifecycle and keep one owner for workspace state; a separate
  candidate store would duplicate revision ownership. No blocking design
  finding.
- Dependency direction remains downward/neutral: context-state imports
  protocol/session/context types; the runtime wires the tool and hook. The
  store file is large but sectioned; splitting persistence adapters is an
  optional future cleanup, not required for F5.3.

## 5. Progress

### F5.1

- [x] Artifact types, hash/range/cursor contract, bounded access implementation
- [x] Idempotent post-persist admission port in AgentLoop
- [x] Resident `context__read` tool and runtime opt-in wiring
- [x] Focused tests, typecheck, coverage
  - `artifact-access.ts`: 100% line, 97.82% branch, 100% function
  - `tools.ts`: 100% line, 97.83% branch, 100% function
  - Focused suites: 38 pass; related suites: 650 pass; full core: 1566 pass
- [x] Design review (`codebase-design`) → no blocking finding
- [x] code-review → PASS (Standards + Spec, round 2)
- [x] commit `8456e93`

### F5.2

- [x] Workspace types, budgets, in-memory and file persistence
- [x] create/select/read/update/suspend/close/list with CAS and operationId idempotency
- [x] Bounded entries/references, fail-closed corrupt records, operation-log trim
- [x] Fenced writes bound to a Session; runtime store/limits/tool wiring
- [x] Async focus snapshot: only the selected workspace enters each Model Call
- [x] `context__workspace`, controlled `context-management` package, explicit authorization
- [x] Focused tests, typecheck, coverage
  - `workspace-store.ts`: 100% line, 98.79% branch, 100% function
  - `workspace-tools.ts`: 100% line, 95.80% branch, 100% function
  - `workspace-overview.ts`: 100% line/branch/function
  - Focused F5.2 tests: 35 pass; related suites: 658 pass; full core: 1601 pass
- [x] code-review → PASS (Standards round 1 → fixes → round 2 PASS; Spec PASS)
- [x] commit `acfb03c`

### F5.3

- [x] `DistillationDraft` types, candidate record, coverage/release fields, bounded validation
- [x] Candidate staging without a revision change; CAS publish; operation-id idempotency
- [x] Transcript-derived read ledger; artifact hash/range/full-read verification
- [x] `context__commit` tool, `context-management` package inclusion, runtime wiring
- [x] Awaitable post-persist publication in the AgentLoop acceptance hook
- [x] Run-start and restore reconciliation via getCandidate/publishCandidate
- [x] Source partial/unknown markers, unverified non-artifact refs, declared freshness
- [x] Focused tests, typecheck, coverage
  - `distillation-tool.ts`: 100% line, 94.67% branch, 100% function
  - `workspace-store.ts`: 99.96% line, 97.41% branch, 100% function
  - F5.3-specific tests: 25; context-state focused: 90; full core: 1626 pass

Coverage exceptions (justified, per AGENTS §7.1):
- `workspace-store.ts` 99.96% line: the single uncovered line is a defensive
  closing branch of the finding assumptions/applicability bounds loop. Every
  normal and rejected path is exercised.
- `distillation-tool.ts` 94.67% branch: the residual branch is an `||`
  short-circuit variant in the malformed page-metadata/freshness guards. The
  malformed-metadata and invalid-freshness tests cover the reject/skip
  behaviors; no normal path is untested. All tool operations, evidence
  outcomes, and error envelopes are covered.
- [x] code-review → PASS
- [x] commit `837a655`

### F5.4

- [x] P3 `ContextProjectionPlan`/entry types, bounded validation, deterministic
      reference/distilled renderer, source hash/status/sequence checks
- [x] apply after group legality and before selection; projected token counts
- [x] Validator accepts only deterministic projected content and rejects any
      other field change
- [x] L7 reference-first plan builder (F5-Final aligns it with P3's shared
      `readTail` window), distilled views from active workspace release
      candidates, `contextState.projection` opt-in
- [x] Request builder async projection resolution; build trace projection
      entries/applied/savedTokens
- [x] Focused tests (P3 plan/renderer/validator, runtime reference view,
      disabled rollback, config bound), typecheck; final HEAD coverage and full
      suite are recorded under F5.5 below
- [x] Review round 1: Standards PASS with fixes (sameMessageCopy metadata,
      test-helper extraction, notes bound, plan-size fallback); Spec FAIL
      (workspace revision unverified; distilled conclusions not selection-bound);
      design PASS (bound ownership, plan workspace cross-check, narrow input)
- [x] Fixes applied: trusted verifier + receipt, receipt-to-plan binding,
      stale/foreign/forged rejection, overview findings, absent-source test,
      negative-saving guard, validator verifier gate
- [x] Re-run focused/full tests and typecheck; final HEAD evidence below
- [x] Review round 2: Standards PASS (index export, plan-builder tests,
      overview ordering, verifier evidence binding, dead imports); Spec PASS
      (both blocking findings fixed); design PASS
- [x] Round-2 fixes applied; plan builder extracted to a narrow port module
      and fully branch-tested; exports/overview/verifier updated
- [x] Review round 3: Standards PASS, Spec PASS, design PASS
- [x] commit `8bf717f`

### F5.5

- [x] Bounded verified exact-read page cache in `artifact-access.ts`; cache hit
      re-reads the one source entry and re-checks id/hash, session/world key;
      `cacheHit` is diagnostic only and never part of evidence
- [x] Cache invalidation evidence: rewritten source fails closed; world/session
      keys separate; eviction is observable via `cacheHit`; hit reinsertion is
      bounded
- [x] Unified cost view on the build trace: `fixed` (system+runtime+tool
      schemas), `protocol` (selected role/call/status skeleton), `workspace`
      (focus-origin share of the dynamic entry), `readBodies` (selected tool
      results and projected views), `recent` (other selected conversation),
      `otherDynamic` (trigger/signal/retrieval share), and `total` from the
      same estimator/breakdown. `projection` counts only messages that remain
      in the final selected history.
- [x] `context_state` metric facts: admission accepted/skipped/issues,
      read completion/failure/chars/cache hits/misses/truncation, workspace
      calls, commit completion/failure, and post-persist publication. The
      count-key set stays within the metrics cap; cancelled/error details stay
      in the tool status counts and event observers, not unbounded labels.
- [x] `context_build` projection counts are omitted when no projection ran;
      `estimatedProjectionSavedTokens` is explicitly an estimate; provider
      usage stays provider-reported only
- [x] Page/workspace budget calibration tests (100/8000/20000-char results;
      maximal overview) and cache invalidation/eviction tests
- [x] Final HEAD coverage (command:
      `node --test --experimental-test-coverage "test/**/*.test.ts"`):
      artifact-access 100/97.60/100, projection 100/97.22/100,
      projection-verifier 100/98.28/100, workspace-overview 100/100/100,
      projection-plan 100/95.45/100; full core 1658 pass
- [x] Review: Standards 3 rounds PASS; Spec round 1 FAIL (missing cost/
      observability/calibration/invalidation), round 2 FAIL (cost mapping/
      final-selection scope), final delta PASS. `codebase-design`: not
      applicable (cache/perf, no public seam change). `tdd`: assessment
      recorded (implementation-first).
- [x] commit `bc3d262`

### F5.6

- [x] End-to-end reference → read → commit → publish → distilled next request
      test with the real transcript-backed access
- [x] Restart re-read of the artifact after the Run with a recreated manager
- [x] Projection-disabled rollback keeps original bodies and adds no
      projection view (the F5 reader remains resident when F5 is enabled)
- [x] Failure-matrix mapping (§5.2), accepted limitations (§5.3), F5 disabled/
      rollback notes; "freeze evidence" is limited to the implemented scope
- [x] Final full regression 1658 pass; typecheck clean
- [x] Documentation accuracy review → PASS
- [x] docs commit (final documentation commit)
- Deferred, not claimed complete: real-provider whole-task cost/cacheReadTokens
  baseline and §22.2's full 50-record/3-document/conflict fixture. These do
  not block the implemented F5 scope.

### 5.1 Accepted F5.3 review rationales

- Evidence-ref shape rules appear at three trust boundaries (corrupt stored
  record, untrusted tool input, validated draft budget); they deliberately use
  different failure codes and messages. A shared shape helper is a future
  cleanup, not a behavior gap.
- `workspace-store.ts` is large because one owner keeps workspace revision,
  candidate lifecycle, and publication invariants together. Splitting it risks
  two revision owners; the design review found no blocking issue.
- `getCandidate` is the operationId reconciliation query required by plan
  §9.4. It is used by tests and the fenced view; a broader recovery caller can
  arrive in F5.6 without changing the store contract.
- Non-artifact evidence refs are declared evidence, not verified reads. P7/P8
  native resolvers remain later work and are not claimed as verified.

## 5.2 F5.6 failure-matrix evidence map

The plan's §22 matrix is a behavior set, not 21 files. Representative evidence:

| ID | Evidence |
|---|---|
| T01 | `test/runtime/context-state.test.ts` F5-disabled; `test/runtime/context-projection.test.ts` projection-disabled |
| T02 | `test/context-state/artifact-access.test.ts` admission, paging, reconstruction |
| T03 | `test/context-state/artifact-access.test.ts` Unicode/JSON cursor boundaries |
| T04 | Reader page metadata (`contextArtifactPage`) and admission skip tests |
| T05 | `test/agent/result-acceptance.test.ts` batch admission and hook semantics |
| T06 | Artifact access foreign-session tests; projection verifier foreign-access case |
| T07 | Artifact access read-back-failure/conflict tests; duplicate admission |
| T08 | `test/runtime/context-workspace.test.ts` cross-Run selection/handoff |
| T09 | Workspace CAS/select tests; only the selected workspace enters focus |
| T10 | `test/context-state/distillation-tool.test.ts` partial/unverified/inferred |
| T11 | F5.3 candidate publish/reconciliation tests |
| T12 | `test/context/projection*.test.ts` original/reference/distilled + validator |
| T13 | Projection malformed-plan/hash/status tests; verifier stale/forged tests |
| T14 | `test/runtime/context-projection.test.ts` current-turn reference/distilled |
| T15 | Projection rejects non-completed sources; status fields remain in envelopes |
| T16 | Overview findings test; fourth-request focus assertion |
| T17 | Existing compaction/checkpoint tests; restart re-read in context-projection |
| T18 | F3 lease/shutdown regression suites (unchanged by F5) |
| T19 | Context budget tests; projection history-token comparison |
| T20 | Artifact world binding tests; verifier current revision; verified page cache |
| T21 | F5.5 `cost` view + `context_state` facts + F5.6 integration; real-provider whole-task cost is not measured here (see limitations) |

## 5.3 F5.6 accepted limitations

- Real provider cost and `cacheReadTokens` are not measured in this
  environment. The fake provider supplies no measured usage; the build
  evidence is estimated tokens only and is labelled as such. A deployment
  must repeat the full-task baseline with provider-reported values before
  claiming real cost reduction.
- The projection plan uses P3's shared `readTail` window per build. Results
  outside the selected history remain readable but are not auto-projected;
  the Agent can read them on demand.
- Workspace revision/authorization verification is L7's trusted verifier.
  P3 binds the receipt and rejects mismatches, but a caller that bypasses the
  runtime verifier is rejected by the build rather than independently
  re-authorized by P3.
- A distilled view retains at most six findings/constraints; the mandatory
  focus overview carries six findings. Deeper conclusions require a
  workspace read or a selected distilled group.
- A cache hit re-reads one source entry to re-check identity/hash; it avoids
  page construction, not all transcript I/O.
- The projection receipt does not hash retained conclusion payloads. The
  runtime builds and verifies a plan in one trusted call; concurrent mutation
  by an external caller is outside the contract.
- The end-to-end fixture covers one large result, one read, one commit, one
  distilled request, and a restart re-read. It does not reproduce §22.2's
  full 50-record/3-document/conflict fixture; the behavior map is in §5.2.
- Auxiliary model calls are measured by provider-reported `model` metric
  facts. The build `cost` view estimates the final request only; it does not
  pretend to contain summary-provider usage.

### 5.4 Accepted F5.5 review rationales

- The final projection aggregate is computed in two places in the engine
  (trace and cost) and `applyProjectionPlan` estimates source/projected
  tokens for both the aggregate and per-message detail. The values are
  identical and bounded; extraction is a future cleanup.
- The rendered dynamic message is split by entry origin: focus entries are
  attributed to `workspace`; trigger/signal/retrieval entries to
  `otherDynamic`; the rendered dynamic total is allocated proportionally to
  the entry estimates. It is an estimate, not provider usage.
- `trace.projection.entries` is plan-scoped while `applied` and token fields
  are final-selection scoped. The distinction is intentional: the plan may
  include compacted/dropped sources.
- The eviction test uses the documented 32-entry cache bound; if the bound
  changes, the test must change with it.
- Read/commit cancellation stays in the generic tool status counts and event
  observers; per-call error codes are not expanded into metric labels to keep
  the bounded count-key set.

## 6. Known limitations (current)

- Artifacts are derived from the P1 Transcript; a custom non-transcript source
  must provide its own access port.
- The in-memory indexes are optimizations. A ref is re-derived from the
  transcript after restart, so the indexes are not required for correctness.
- Only `tool_result` origins are produced in F5.1. P7 native references and P8
  research reports are added with their producers in later batches; no adapter
  is claimed now.
- F5.4 injects bounded reference/distilled views; the original body remains
  readable through `context__read`. Results outside the selected P3 history
  window are read on demand rather than auto-projected.
- Cross-subagent delegation is not a separate authorization dimension in F5.1;
  session ownership and the optional world binding are the enforced boundaries.
  Explicit delegation grants are revisited in F5.3.
- The aggregate cost of several Reader calls in one Tool Batch is enforced by
  the next request's P3 budget, not by a per-batch Reader cap. F5.5 provides
  the cost view and read metrics; a measured per-batch cap remains future.
- Cross-host leases, distributed transactions, and multi-process index
  consistency remain outside the supported single-process mode.
- F5.2's default workspace store is in-memory. A file-backed store must be
  injected for restart persistence; the active selection persists with that
  store. The file store has no inter-process lock; the runtime lease is the
  single-process fence.
- The model sees a bounded workspace overview; full findings, assumptions, and
  references are read on demand. The overview is mandatory focus, so P3
  surfaces an explicit budget failure instead of silently dropping it.
- The `context-management` package is discoverable in progressive mode; the
  Agent still uses the normal F4 load flow. It is not resident.
- Closing a workspace removes it from the active set but does not write L5
  memory, mark a goal complete, or delete the stored record.
- Workspace create is not operation-idempotent. A retried create can produce a
  second workspace; updates and lifecycle changes are idempotent by Tool Call
  id. The Agent can list and select the intended workspace.
- Workspace freshness is represented by `revision` and `updatedAt`; explicit
  per-source freshness/version evidence is introduced with distillation in
  F5.3 rather than fabricated in F5.2.
- The workspace revision is carried in the bounded overview text and the F5.4
  projection trace/receipt; no untyped P3 workspace field is invented.
- F5.3 verifies F5.1 artifact evidence against persisted read pages. P7/P8
  references are accepted as declared evidence, not verified reads; their
  adapters remain later work.
- A publication CAS conflict settles the stale candidate and is reported via
  the runtime error observer (F5-Final; see ADR 0018). The Tool Result was
  already persisted, so the next workspace read shows the current revision;
  the Agent decides whether to re-analyze or submit a new candidate. ADR
  0016's "CAS conflict retains the candidate" clause is superseded.
- `context__workspace` update remains a lower-level task-state edit; only
  `context__commit` performs read-range/coverage verification. Findings added
  via the manual update are not claimed as verified reads.
- Release candidates mark possible F5.4 reduction only when the persisted read
  pages cover the artifact from offset 0 through the end. F5.3 never deletes or
  truncates the original artifact.
- The exact claimed ranges and hashes of reviewed refs are retained in the
  workspace coverage; omitted refs and unresolved questions are also stored.
  The pending candidate is removed on success.
- Read results created before F5.3 lack page range/hash/completion metadata and
  are not accepted as evidence; the Agent must re-read them with the current
  Reader.
- Reconciliation runs at Run start and restore and scans the Session
  transcript for persisted `context__commit` results. It publishes pending
  candidates idempotently; a transient reconciliation error is reported and
  leaves the candidate pending, while a stale-revision conflict settles it.
  There is no cross-process reconciler. The scan is linear in transcript
  length; a bounded pending index remains future work.
- Non-artifact refs are marked `unverifiedRefs`, not rejected. P7/P8 native
  resolvers remain later work; the workspace shows the unverified marker.
- Freshness is Agent-declared and preserved; the runtime does not verify world
  changes or source expiry automatically.

## 7. Review and commit index

| Batch | Review | Commit |
|---|---|---|
| F5.1 | Standards: round 1 FAIL → round 2 PASS. Spec: round 1 FAIL → round 2 PASS. `codebase-design`: no blocking finding. `tdd`: assessment recorded. | `8456e93` |
| F5.2 | Standards: round 1 PASS with non-blocking duplication/naming findings → fixed → round 2 PASS. Spec: PASS (re-verified post-refactor). `codebase-design`: no blocking finding. `tdd`: assessment recorded. | `acfb03c` |
| F5.3 | Standards: round 1 FAIL (status/coverage docs) → fixes → round 2/3 PASS. Spec: round 1 FAIL (reconciliation/partial/freshness) → fixes → round 2 PASS. `codebase-design`: no blocking finding. `tdd`: assessment recorded. | `837a655` |
| F5.4 | Standards: rounds 1-3 PASS. Spec: round 1 FAIL (unverified revision, unbound conclusions) → fixes → rounds 2-3 PASS. `codebase-design`: rounds 1-3 PASS. `tdd`: assessment recorded (implementation-first). | `8bf717f` |
| F5.5 | Standards: 3 rounds PASS. Spec: round 1 FAIL (cost/observability/calibration/invalidation) → round 2 FAIL (cost mapping/final-selection scope) → final delta PASS. `codebase-design`: not applicable. | `bc3d262` |
| F5.6 | Documentation/evidence audit PASS. No new production code; real-provider baseline and §22.2 full fixture explicitly deferred. | docs commit (this commit) |
| F5-Final A | Candidate conflict/close settlement; store receipt-gated publication; recovery call gate (R1/R3). Standards/Spec/design PASS. | `f36d215` |
| F5-Final B | Structured per-conclusion evidence retained through publish, workspace read, and request projection (R2). Standards/Spec/design PASS. | `f36d215` |
| F5-Final C | P3 shared readTail coverage + explicit limit; consumed Reader pages (R4/R5). Standards/Spec/design PASS. | `f36d215` |
| F5-Final D (R1/R5 tails) | Deterministic candidate pre-validation/publish settlement; publication-proof page consumption + every new read preserved. Standards/Spec/design PASS. | `9c7debf` |
| F5-Final E (same-batch + final bound) | Assistant Tool Call sequence as the consumption boundary (same-batch read+commit cannot self-consume); final revision/updatedAt validated inside deterministic publish settlement and simulated at submission. Standards: round 1 PASS with non-blocking duplication findings → fixes → round 2 PASS on final diff. Spec: round 1 PASS with two test-strength findings → fixes → round 2 PASS. Findings fixed: 5. | `5dbedad` |

Non-blocking residuals accepted for F5.1:

- The tool schema uses literal guards for `contentHash` and `cursor` length;
  the access re-validates the actual values.
- `resolveContextState` checks the borrowed access methods and then casts to
  `ContextArtifactAccess`; a dedicated type guard is a future cleanup.
- World-binding enforcement requires the trusted caller to supply the binding;
  the runtime Reader always does. Omitting it is fail-open by contract.
- Admission cancellation is cooperative at entry; a custom access that ignores
  the signal violates the bounded-port contract documented on the seam.
- Delegation is enforced by Session isolation in F5.1; explicit grants are
  F5.3. The primary plan's §16 “delegation” wording is reconciled by this
  recorded limitation.

## 8. F5-Final: audit closure (R1-R5)

Audit baseline: `9007625` on `dev/mind-runtime`. The audit found that the first
F5 freeze was premature: candidate invalidation, per-conclusion evidence, and
multi-round body lifecycle were not closed. F5 is not frozen until this section
passes review.

### 8.1 Batch A — candidate settlement and recovery gate (R1/R3)

- `submitCandidate` now runs the same merge/validate function used by publish
  before it stores a candidate. Deterministic failures (duplicate finding id,
  merged budget/coverage bounds) are rejected before staging and never occupy
  pending capacity. A transient storage save failure leaves no candidate and
  can be retried.
- `publishCandidate` re-runs the merge because the workspace may have changed;
  a deterministic failure settles the candidate, a stale revision settles it
  before reporting `revision_conflict`, and a closed workspace settles all
  pending candidates. No draft is applied to the newer revision.
- The store's `publishCandidate` now **requires** a successful commit receipt
  that names the same workspace, operation, candidate id, and expected
  revision; receipt identity is a store-interface invariant, not a caller
  convention. The post-persist path and Run-start reconciliation both pass the
  parsed receipt. Reconciliation additionally requires the matching Assistant
  `context__commit` Tool Call. A failed/malformed receipt never publishes and
  leaves a retryable candidate pending.
- Tests: pre-staging deterministic rejection (duplicate id/budget) with
  capacity intact, transient storage failure/retry, publish-time deterministic
  settlement, publish-conflict retirement + fresh candidate acceptance, close
  settlement, receipt identity matrix, malformed receipt, reconciliation
  without the matching Assistant call.

### 8.2 Batch B — structured evidence retention (R2)

- Published findings and constraints now retain `evidence:
  DistillationEvidenceRef[]` (ref, contentHash, ranges, freshness) alongside the
  canonical string refs. The record parser validates that structured refs are a
  subset of the string refs; manual workspace updates produce `{ ref }`
  evidence. Publish, persistence reload, and the workspace read keep the
  per-conclusion ranges. The request projection carries the same structured
  evidence for each retained finding/constraint; the verifier checks every
  claimed hash/range/freshness against the stored evidence, so two conclusions
  on one artifact with different ranges remain distinguishable in the prompt.
- Tests: two findings citing the same artifact with different ranges, plus a
  constraint, survive publish/reload and appear with their ranges in the
  projected view; a forged range/hash/freshness is rejected; corrupt stored
  evidence fails closed.

### 8.3 Batch C — projection coverage and consumed Reader pages (R4/R5)

- The L7 plan builder now reads the same candidate set P3 groups via P3's
  shared `readTail` window: all Active Context items plus post-anchor entries
  when an Active Context exists, otherwise the profile/trigger window. Every
  eligible large result is projected. `maxEntries` is an explicit hard bound: exceeding
  it raises `ProjectionPlanLimitError` (code property `projection_limit`)
  instead of silently restoring older bodies. Default is 64; the P3 plan hard
  cap is 128. The AgentLoop records the failure message; automatic compaction
  recovery is not wired for this error yet.
- A Reader page is projected only after a **published commit whose operation
  is present in the workspace operation log, whose Assistant Tool Call message
  sequence is greater than the page's sequence, and whose coverage covers the
  page range**. The Assistant sequence, not the commit Tool Result sequence,
  is the boundary: a Tool Result is always persisted after the read result in
  the same batch even though the model never saw that page before deciding to
  commit. A pending or retired candidate's Tool Result is not proof of
  publication, and a commit result whose Assistant call is outside the scanned
  window is treated as unproven. This means every new read—even of a range
  covered by an earlier commit—enters at least its next ModelRequest in full;
  only a subsequent model step's commit can consume it. The plan carries
  `consumedAfterSequence`, the receipt binds it, and the verifier requires it
  to be later than the page.
  The consumed view points at the **original** artifact with its hash/range
  (`consumed: true`) and no page body; no new artifact is created. Consumed
  pages are exempt from the normal `releaseCandidates` rule because published
  coverage is the admission. Uncovered/new pages remain full; transcript pages
  stay exact.
- Tests: three large results remain reference views when a later result arrives;
  Active Context items outside the tail window are covered; an over-limit plan
  fails explicitly; a consumed page is distilled/reference only with covering
  coverage and a later published commit; a pending commit does not consume; a
  new read after the last commit stays full until a later commit; a multi-page
  read is full before commit and all three pages are consumed after commit;
  re-reading a covered range after the commit puts the new body into the next
  request; the transcript still holds every page body and the original
  artifact remains re-readable.

### 8.4 Evidence and limitations

- Full core: 1685 pass; typecheck clean. (RetireCandidate was removed; pre-staging rejection, conflict/close settlement, and receipt-gated publication tests cover the lifecycle.)
- New/changed module coverage (final full-suite run):
  - `distillation-receipt.ts` 100/100/100
  - `projection-verifier.ts` 100/96.08/100
  - `projection-plan.ts` 100/95.87/100
  - `projection.ts` 100/97.87/100
  - `workspace-store.ts` 99.75/97.20/100 (defensive/format branches documented)
  - Remaining uncovered `projection-plan.ts` branches are defensive/early-return
    paths; line and function coverage are complete.
  - `WorkingContextStore.hasPublishedOperation` is a required read-only
    contract addition; custom stores must implement it.
- Accepted limitations:
  - The configured projection bound is a hard stop. A request with more
    eligible large results than the bound fails with `projection_limit`; it does
    not silently restore bodies. Callers can compact, hand off, or raise the
    bound.
  - A page is consumable only when published coverage has explicit ranges
    covering it; a commit without explicit range evidence leaves the page full.
  - `context__workspace` detail results remain excluded from reduction; this
    batch closes the Reader-page lifecycle first.
  - Real-provider whole-task cost and the full §22.2 fixture remain deferred and
    are not claimed.
  - `ProjectionPlanLimitError` is not mapped to a typed Run failure or an
    automatic compaction retry. The error is explicit; recovery is caller
    policy (compact/handoff/raise the bound).
  - The no-Active-Context path uses P3's shared `readTail` window
    (`maxHistoryMessages` + trigger expansion); it is not a separate fixed
    window.
  - The page-coverage predicate is implemented in the plan builder and the
    verifier; both require explicit published ranges. `evidenceRefs` is the
    derived index and `evidence` is the structured provenance.

### 8.5 Final audit tail — same-batch consumption and final-size settlement

Two boundaries remained after 8.1–8.3:

- **R5 same-batch `[read, commit]`.** A commit Tool Result is always newer than
  the read result it follows, but the Assistant message that issued both calls
  predates both results, so the model never saw the new page before the commit.
  The plan builder now maps each published `context__commit` Tool Call id to
  the sequence of the Assistant message that contains the call and requires
  `assistantSequence > page.sequence`. Commit results whose Assistant call is
  not in the scanned window are ignored (conservative full page). The plan
  entry, receipt, verifier, and types use the same Assistant sequence. A
  same-batch read therefore stays full in the next actual ModelRequest; a
  subsequent model step's commit consumes it.
- **R1 final-size settlement.** `mergeDraft` enforces bounds at the current
  revision, but publish then increments `revision` and replaces `updatedAt`.
  The final JSON can cross `maxTotalChars` (for example 9 -> 10 adds a digit)
  after the merge check. `publishCandidate` now performs revision/`updatedAt`
  assignment and the final `enforceWorkspaceBounds` inside the same
  deterministic try/catch that settles the candidate, so a final-size failure
  cannot leave a pending candidate. `submitCandidate` simulates the final
  revision/`updatedAt` in its pre-validation and rejects a candidate that could
  never survive publication before it occupies capacity.

Tests added:

- `test/runtime/projection-plan.test.ts`: same-batch read+commit is not
  consumed; a later Assistant commit consumes; a commit result without its
  Assistant call does not consume.
- `test/runtime/context-projection.test.ts`: a real Run with a prior covering
  commit returns a same-batch `[read, commit]`; the next actual ModelRequest
  contains the new page body, and the following commit reduces it. Asserts the
  published workspace revision/findings and `context_state` counters.
- `test/context-state/workspace-store.test.ts`: an exact revision 9 -> 10
  total-char boundary rejects submission with `budget_exceeded` and leaves no
  candidate. With `maxCandidates: 1`, accepting a smaller candidate proves the
  rejected one did not occupy the only slot. The test then tampers the stored
  candidate after submission so publish's revision-10 object exceeds the
  bound, asserts `budget_exceeded`, and asserts the candidate is removed —
  directly exercising publish-side deterministic settlement.

Review closure (final diff at base `8e65d42`):

- Standards: round 1 PASS, no hard violation; three non-blocking findings
  (duplicated finalization, magic tool-name literal, missing consumed-view
  identity assertions) fixed. Round 2 explicitly PASS on the final diff.
  Two remaining test-duplication smells are accepted as non-blocking to avoid
  an unrelated test refactor (§9).
- Spec: round 1 PASS on behavior with two test-strength findings (capacity
  proof not load-bearing, publish final-bound settlement not exercised); both
  fixed and round 2 explicitly PASS. No scope creep.
- Full core 1685 pass; `tsc --noEmit` clean; coverage recorded in §8.4.

Both review axes explicitly PASS on the final diff; F5's audit tail is closed.

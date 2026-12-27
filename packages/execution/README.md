# @ludensagent/execution (L4)

L4 is the single generic Skill executor. It accepts an exact
`FixedExecutionDescription` produced by `@ludensagent/capabilities/resolution`,
revalidates it against the current trusted environment and grant, executes
base/derived Skills through a narrow Adapter Port, and reports facts without
choosing goals, methods, or extra resource spending.

## Boundary

- L4 does not depend on `@ludensagent/core`, Session/Run, the Agent Loop, a model
  client, or a game SDK.
- L4 consumes only the capabilities fixed-description contract
  (`@ludensagent/capabilities/resolution/fixed-description`), IR types, and the
  base `contracts` surface. It does not import the Resolver, Registry,
  Discovery, or validation implementation. `resolution/fixed-description` is
  the exact description contract module; its transitive imports are pure
  serialization/freeze helpers, not the Registry facade.
- The explicit `exports` entries below `.` are internal seams used by Core
  composition and tests; they are not a stable public API.
- P6 `ExecutionRuntime`/Journal/Notice remains the Core authority for external
  handoff, state reconciliation, and Notice delivery. L4 does not create a
  competing execution state machine.
- The Adapter supplies trusted environment identity, exact base
  implementation bindings, atomic operations, optional validation,
  operation-status lookup, and effect reserve/settle. It never selects a
  strategy.

## One-shot sequence receipts

Authorized result pages expose direct step outputs and errors on
`calls[]`, joined by execution path to the existing recorded call. Nested
skill internals are excluded from this projection. Large outputs may need
multiple pages. Inline summaries share a bounded budget across steps.
Neither a successful call nor a projected value verifies goal completion.

A condition such as `{"step":"preview","path":"allowed","cmp":"eq","value":true}`
reads a prior output. False stops the remaining chain even in continue
mode. Unknown stops in stop mode or fails the step in continue mode.
Earlier failures survive a later guard stop. The report records untried
paths. Result reads do not replay actions.

While the sequence runs, the status summary includes direct call IDs,
statuses, bounded reasons and any unconfirmed effects. Nested calls and
raw outputs stay out of this summary. A progress receipt is provisional.
Only the final report settles the sequence. Existing continuation, budget
and cancellation checks apply throughout.

## Status: L4-I (L6.4 complete; coverage and result-read consistency closed)

L4-G adds cross-layer recovery acceptance: completed and unknown executions
are reconstructed from the shared L4 material store and P6 Journal, missing
material/P6-record cases fail closed or remain auditable, terminal P6 Notices
keep `resultRefs` and are deliverable through the existing Notice bridge, and
Core runtime composition now owns a per-Session `sourcesForSession` binding.

L4-H and L4-I close the execution-test coverage gate and harden authorized
result reads: page boundaries never split a UTF-8 sequence, and cursors are
opaque values bound to the execution identity and report hash. Reading after
the report revision changes returns `stale_cursor` instead of concatenating
pages from different revisions.

A real game Adapter is not present in this repository; E4 remains Not Run and
is handed to L6.6.

Core composition (`packages/core/src/skill-execution`) provides the stable
`skill__execute` / `skill__status` / `skill__cancel` / `skill__result` bridge:
it resolves and persists L4 material before P6 start, maps P6 ExecutionPort to
L4, and reads bounded authorized reports. P6 remains the Journal/Notice
authority.

L4-D implemented:

- Per-action trusted grant checks for every base call with structured inputs,
  action namespace, and the full base implementation identity.
- Grant revocation between actions stops the next dispatch; a per-action
  effect cap can narrow the caller limit but never widen it.
- Child/derived calls share the parent call, loop, and depth ledger; a child
  cannot bypass the per-action grant or reset the budget.
- Effect reservation and settlement remain pre-dispatch/actual-result based;
  denied, rejected, cancelled, or budget-exhausted dispatches release the L4
  ledger and settle any Adapter-side reservation.

Three-layer authorization: the P2 tool-entry policy and the L6 resolve-time
static authorization are outside L4 (Core composition wires them in L4-E).
L4 is the dynamic layer: it rechecks the trusted grant before every base
action with the action's structure and identity.

Compute/control budget is the granted snapshot fixed at admission. A
mid-execution grant can deny the next action and narrow effect limits; a
separate dynamic compute-budget shrink provider is not implemented.

L4-C implemented:

- Schema-1 derived IR interpretation: `sequence`, `call`, `if` (true / false /
  unknown), `foreach` (stable order, `maxItems`), `repeat`
  (`maxIterations`, `until`), typed value references, and root outputs.
- Program counter checkpoints, stable child call paths, cumulative call /
  loop / depth accounting, cancellation checks, and memoized completed base
  calls so a resumed walk does not replay a side effect.
- Base roots and derived roots share admission, authorization, effect,
  evidence, and report paths.

Earlier L4-B surface:

- `createSkillExecutionRuntime`, in-memory and durable execution material
  stores, `deriveMaterialRef`, and `resultRefFor`.
- Fixed-description admission: supported schema, exact closure/order/edges,
  recomputed description fingerprint, environment snapshot, exact base
  binding identity, root namespace/grant scope, static budget bounds.
- Base-root execution with operation identity, `prepared`/`dispatching`
  checkpoints, conservative unknown effects, cumulative call/loop/depth and
  effect accounting, per-action grant checks, adapter reconciliation lookup,
  bounded reports, and authorized result paging.
- The narrow `SkillAdapterPort` and `SkillGrantAuthority` seams.

L6.4 batches L4-A through L4-I are complete. Real Adapter E4, cross-process
durability, and long-running live recovery acceptance belong to L6.6
integration acceptance. Notice delivery retry is the existing P6 bridge
behaviour, exercised here against a terminal P6 Notice.

## Design notes

- `createExecutionMaterial` is called by trusted composition before P6
  dispatch. `ExecutionPort.start` later links the material to the P6
  execution id and re-runs admission against the live Adapter.
- Within one store instance, that store's loaded set of materials enforces
  one `executionId` to exactly one material. It rejects a second binding on
  create/update and fails closed when a durable load contains duplicates.
  The file backend remains a single-owner local store for one data
  directory; it is not a cross-process transaction store.
- Fixed-description admission requires non-negative safe-integer budget
  bounds, `request.closureNodes` equal to the fixed node count, and a grant
  at least as large as the request.
- `start` rejects a binding mismatch (or a malformed Adapter binding) before
  it reconciles a pending operation, so a foreign environment cannot settle
  another environment's unknown operation.
- A dispatched operation whose result is unknown is never replayed. If a
  dispatched `invoke` throws, L4 asks `getOperationStatus` once for that exact
  operation id: a known matching result settles through the normal path,
  otherwise the material stays `unknown`. Resume reconciliation applies the
  same exact-id rule and only queries a `dispatching` operation. A confirmed
  nested result is persisted under its exact call path and the derived IR walk
  resumes, so remaining steps still run; only a confirmed base root ends the
  execution at reconciliation. During resume reconciliation, a derived
  execution whose effect boundary remains unconfirmed stays `unknown` with
  its pending operation retained; it resumes the IR only after a confirmed
  lookup. A confirmed lookup supersedes
  an earlier unknown call report and its observed effects, and a resumed
  unknown execution clears its prior error, stop reason, and end time. A
  `prepared` operation was never dispatched: resume reuses its persisted
  reservation and call charge, revalidates the reuse under the current grant
  limits, then retries the same stable operation id.
- The IR call-site budget counts actual `call` dispatches, recorded only once
  authorization and effect reservation have passed and dispatch is certain.
  A base root's own Adapter action is recorded in `budget.calls` and the call
  report, but is not charged against L6.3's zero call-site request for a base
  definition.
- Resume reuses completed base-call outputs and recorded loop iterations, so
  re-walking the fixed IR does not re-charge or re-dispatch them.
- Program state carries a bounded node-level trace of visited IR nodes.
- Effect reservation is `strict` only when the Adapter accepts reservation
  before dispatch. Declared effects without Adapter reservation are reported
  as `estimated`, never as a strict guarantee.
- `cancelled` is terminal only when the Adapter confirms the stop and the
  effect boundary is known; otherwise the outcome is `unknown`.
- A budget or interpreter stop after completed calls keeps
  `completeness: partial` when the effect boundary is known; it never claims
  goal completion. A `repeat` body failure or unknown `until` lists its
  remaining iteration paths in `untriedPaths`; a budget stop thrown before
  the interpreter can report paths does not.
- Domain validation results are recorded only when the Adapter implements
  `validate`; schema-1 IR does not declare game-specific validators.
- Authorized result reads page over UTF-8 code points, not raw bytes. A page
  may exceed `maxBytes` only when one code point is wider than the window.
  Cursors are opaque v1 values carrying the execution-id hash, report hash,
  and byte offset; a changed report invalidates them with `stale_cursor`.

## Validation

```bash
npm run typecheck --workspace @ludensagent/execution
npm test --workspace @ludensagent/execution
node --test --experimental-test-coverage "test/**/*.test.ts"
```

Coverage (module scope, current HEAD):

| Module | Line | Branch | Functions |
|---|---|---|---|
| admission.ts | 100% | 100% | 100% |
| adapter.ts | 100% | 100% | 100% |
| budget.ts | 100% | 100% | 100% |
| contracts.ts | 100% | 100% | 100% |
| description.ts | 100% | 99.23% | 100% |
| errors.ts | 100% | 100% | 100% |
| feedback.ts | 100% | 100% | 100% |
| index.ts | 100% | 100% | 100% |
| interpreter.ts | 100% | 99.34% | 100% |
| material-store.ts | 100% | 100% | 100% |
| runtime.ts | 100% | 96.92% | 100% |

All execution modules are at 100% line and function coverage. Remaining
uncovered branch arms are:

- `description.ts` (the `edges ?? []` fallback in fixed-description
  verification): trusted L6.3 sealing always supplies `edges`, and the
  fingerprint canonicalizer rejects an explicit `undefined`, so the fallback
  is unreachable for sealed descriptions.
- `interpreter.ts` (the output-carrying arm of a completed node result): the
  no-output arm is covered; no current test drives an output-carrying call
  through that helper.
- `runtime.ts` remaining branch arms are defensive invariants that cannot be
  produced through `start`/`cancel`/`readResult`: null-`executionId` render
  fallbacks in `summaryFor`, `statusRecord`, and lifecycle event projection; a
  non-`Error` throw fallback in `errorFor`; post-admission root and input
  lookups in `reconcilePending` and `descriptionInputs`; a known
  operation-status reply with no result; a pending operation without
  `preparedAt`; optional legacy `completedLoopIterations`/`trace` fields; a
  repeated identical `checkpoint` path; and legacy identity fallbacks when
  neither the persisted `ref`/`callId` nor a prior call report exists. The
  concurrent
  start/shutdown window where a record has no task yet is covered by a
  deterministic test.

## Limits

- The interpreter supports IR schema 1 only and rejects an unsupported
  `interpreterVersion` before dispatch.
- Resume re-walks the fixed IR but reuses completed base-call outputs; a
  dispatching operation with an unconfirmed result is parked as `unknown` and
  is never replayed. A `prepared` operation is retried by revalidating and
  reusing its persisted reservation and call charge; a prepared checkpoint
  whose stable operation id does not match the next dispatch fails closed and
  keeps its reservation as an audit signal. The Adapter must treat effect
  reservation for the same stable operation id idempotently.
- A crash inside a loop iteration before its completion is recorded can
  re-charge that partial iteration once on resume; completed iterations and
  dispatched calls are not re-charged. Full mid-loop checkpointing belongs to
  L6.6 integration acceptance.
- A checkpoint written before `PendingOperation.ref`/`callId` existed does not
  carry a nested call's own ref or IR call id. Reconciliation reuses the
  identity already recorded for that call in the report when present;
  otherwise it falls back to the root ref and call path, which cannot name the
  exact nested identity. New checkpoints always persist both.
- Recovery may retry effect settlement for the same operation id after a
  failed material write. Adapters must treat `settleEffect` as idempotent per
  operation id.
- The result reader checks the owning session and optional binding and is
  exposed through the Core `skill__result` tool.
- Registering the bridge tools into the live MindRuntime composition is part
  of L6.6 integration acceptance; this package only exposes the composition
  seam.
- E2 evidence uses the controlled fake Adapter. A real Adapter E4 run is Not
  Run because the repository has no game Adapter.
- No real game Adapter exists in this repository. Tests use a controlled fake
  Adapter and do not constitute E4 evidence.

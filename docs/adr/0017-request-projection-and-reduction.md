# ADR 0017: Legal Request Projection and Safe History Reduction

- Status: Accepted
- Date: 2026-11-16
- Batch: F5.4 (with F5.5 observability/cache and F5.6 integration evidence)

## Context

F5.1 makes persisted Tool Results readable through opaque `ctx-artifact:`
references. F5.3 lets the Agent commit bounded conclusions with evidence
ranges and release candidates. Keeping every original Tool Result body in
every Model Call defeats both features: the request grows with repeated
large reads, while the transcript must remain the authoritative record and
must not be rewritten.

P3 (the Context Engine) assembles provider-neutral requests from the
Transcript and Active Context. It must not depend on a game, the artifact
store, or the workspace store, and it must keep its faithful-copy guarantee
for ordinary messages. L7 (the Mind Runtime) owns artifact admission, the
workspace revision, and caller authorization.

## Decision

1. **Projection is a bounded plan, not replacement text.** L7 supplies a
   `ContextProjectionPlan` with one entry per persisted Tool Result:
   `sourceMessageId`, the real `sourceSequence`, `sourceContentHash`, an
   opaque `artifactRef`, the `readTool` name, and one of
   `original|reference|distilled`. A distilled entry also carries the
   workspace id/revision and structured retained findings, constraints, and
   uncertainties. P3 validates the shape and bounds at its boundary.
2. **L7 builds the plan deterministically.** It scans a bounded 64-entry
   transcript tail and derives the artifact ref from completed, non-page
   results. A result becomes `distilled` only when the active workspace's
   `releaseCandidates` contains that ref and retained conclusions cite it;
   otherwise it becomes `reference`. Results produced by the
   context-management tools (`context__read`, `context__workspace`,
   `context__commit`) are excluded so a control-plane answer is not hidden
   behind another reference loop. No model call summarises content while the
   request is built. A view that is not smaller than the source is not
   projected.
3. **L7 verifies the plan; P3 binds the receipt.** A trusted
   `ContextProjectionVerifier` resolves every entry through the
   session/world-bound artifact access and checks the live active workspace
   revision, release candidates, and exact retained conclusions. P3 requires
   this verifier on the build path, checks the returned receipt against the
   plan, and records it in the build trace. P3 never trusts a plan field on
   its own.
4. **P3 renders only deterministic envelopes.** After `groupMessages`
   protocol legality/pairing checks and before token selection, P3 verifies
   the source role, id, sequence range, completed status, and SHA-256 hash,
   then renders a JSON reference or distilled envelope with status, external
   execution id, artifact ref/hash, coverage, a bounded preview or retained
   conclusions, and the Reader entry. Failed, running, and cancelled results
   are never replaced. An entry whose source was compacted/dropped is
   ignored; an entry matching a present source must verify or the build
   fails.
5. **Selection cannot lose both the view and its conclusions.** The projected
   group keeps its protocol skeleton and token count is recomputed. The
   mandatory workspace focus overview carries the summary, constraints, and
   the top retained findings with their first evidence ref (bounded). The
   full workspace and artifact stay readable on demand.
6. **The Validator remains an independent audit.** Its projected branch
   accepts only the deterministic rendering and still requires faithful
   copies for all other messages; `metadata.contextArtifactPage` participates
   in the copy comparison. `engine.validate` is an explicit audit seam; the
   build itself gates projection through the verifier and renderer.
7. **The transcript is never rewritten and projection is opt-in.**
   `contextState.projection` enables it. Omitting it preserves the original
   bodies. Compaction/restart re-read the original artifact.
8. **Exact reads remain evidence-checked.** The F5.5 page cache is bounded
   and keyed by session, world binding, ref, requested hash, offset, and page
   size. A cache hit re-reads the one source entry and re-checks its identity
   and hash, so a different session/world or a rewritten source cannot be
   served as a fresh page. `cacheHit` is diagnostic and never part of
   evidence.
9. **Cost and observability use one estimator.** The build trace exposes
   `cost.fixed/protocol/workspace/readBodies/recent/otherDynamic/projection`
   and a total from the same breakdown used by budget preflight and assembly.
   The rendered dynamic message is attributed by entry origin: focus entries
   are workspace, while trigger/signal/retrieval entries are otherDynamic.
   `context_state` metric facts record admission, read status/size/cache
   hit-miss, commit status, and post-persist publication. Provider usage
   remains separate; estimated projection savings are labelled as estimates.

## Alternatives rejected

- **Let L7 pass an arbitrary replacement string.** This would make the
  Validator unable to distinguish a legal projection from prompt tampering.
- **Let P3 read the artifact/workspace stores directly.** This inverts the
  layering and gives P3 a second owner of authorization and workspace
  revision.
- **Always distil every large result.** This would hide unanalysed bodies
  behind model-generated conclusions and remove the Agent's ability to read
  the evidence.
- **Show only finding counts in the focus overview.** A dropped distilled
  group would then lose both the statement and its source.
- **Cache pages without re-reading the source entry.** A hash/source rewrite
  or revocation could be masked by a stale success.

## Consequences

- L7 performs a bounded transcript-tail scan and one workspace read per
  build when projection is enabled. The work is observable through the F5.5
  metrics; no benchmark or real-provider cost claim is made here. Projection
  is opt-in.
- P3 duplicates the SHA-256 shape locally to avoid a context-state import
  cycle; equality is pinned by tests and a mismatch fails closed.
- Workspace revision verification is an L7 responsibility. P3 can only bind
  the receipt; a caller that supplies a plan without the runtime verifier is
  rejected.
- The overview retains at most six findings; deeper findings require an
  explicit workspace read or a selected distilled view. This is bounded by
  design, not a claim of full summary equivalence.
- A first projection can change the request prefix and reduce a prompt-cache
  hit for one call. The trade-off is possible; real-provider cost and cache
  usage are not measured in this environment and are explicitly deferred
  (task doc §5.3). No cost reduction is claimed.
- **Revision (2026-11-20, ADR 0030):** A first projection still rewrites one
  history message. Under the cache-ordered layout the rewrite only affects the
  history prefix from that message onward; dynamic context no longer sits
  before history, so a workspace revision alone does not invalidate the whole
  history.
- **Revision (2026-11-20, C4): sticky projections are implemented.** The
  Session composition keeps a bounded first-seen decision per message. A
  message projected as a reference stays a reference; a distilled view keeps
  its retained findings even when the workspace advances. The rendered
  distilled envelope no longer contains `workspaceRevision`; the revision
  remains in the plan entry so the trusted verifier can bind it, and it is
  refreshed on each build without changing the rendered bytes. A decision is
  replaced only when the workspace no longer verifies it: missing or different
  workspace, withdrawn release candidate, removed or changed finding/constraint
  (statement, kind, evidence refs, evidence ranges, assumptions, applicability),
  removed uncertainty, or withdrawn page coverage. Decisions are kept in a
  bounded LRU for the composition lifetime; a restored Session starts a new
  decision set.
- The receipt binds source identity and workspace revision but does not hash
  the retained conclusion payload. The production plan is built and verified
  inside one trusted L7 call; an external caller that mutates its own plan
  concurrently is outside the contract.

## Validation

- `packages/core/test/context/projection.test.ts` and
  `projection-plan.test.ts`: deterministic reference/distilled rendering,
  original/no-op, malformed plans, source hash/sequence/status rejection,
  deterministic validator equality, receipt binding, absent/compacted source.
- `packages/core/test/context-state/projection-verifier.test.ts`: live
  revision, release candidates, retained conclusions, foreign session, and
  missing workspace rejection.
- `packages/core/test/runtime/context-projection.test.ts`: reference view on
  the next request, a first-seen reference staying a reference after a later
  commit, focus conclusions, projection-disabled rollback, restart re-read.
- `packages/core/test/runtime/projection-plan.test.ts`: first-seen distilled
  and reference decisions, page revision refresh, and fallback when a decision
  no longer verifies.
- `packages/core/test/context/projection-decisions.test.ts`: LRU promotion and
  bounded eviction.
- `packages/core/test/context-state/workspace-overview.test.ts`: bounded
  findings with evidence refs.
- `packages/core/test/context-state/artifact-access.test.ts`: verified page
  cache and eviction.
- Full core suite, typecheck, and the mandatory review gate are recorded in
  `docs/tasks/mind-runtime-f5.md`.

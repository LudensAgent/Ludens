# ADR 0018: Context Lifecycle Closure

- Status: Accepted
- Date: 2026-11-16
- Batch: F5-Final (audit R1-R5)
- Supersedes: ADR 0016's CAS-retention and publication-admission clauses

## Context

The first F5 freeze was premature. Four lifecycle gaps remained: stale
distillation candidates occupied pending capacity, published conclusions lost
their per-conclusion evidence ranges/freshness, recovery publication trusted a
Tool Message without proving the matching successful result and candidate, and
the projection plan's scan/entry bounds could silently restore older bodies or
leave consumed Reader pages in the request. These are cross-round invariants,
not new cognitive features.

## Decision

1. **Candidates have a settlement lifecycle.** Submission runs the same
   merge/validate function as publish, so deterministic failures (duplicate
   ids, merged bounds) are rejected before a candidate is stored. Submission
   also simulates the final revision and `updatedAt` that publication would
   persist, so a candidate that fits only before the revision/JSON growth is
   rejected before occupying capacity. Publish re-runs the merge, advances the
   revision, and validates the final object inside the deterministic
   settlement; a rejection or stale revision settles the candidate, and a
   closed workspace settles its pending candidates. The store never applies a
   draft to a newer revision.
2. **Publication is receipt-gated at the store.** `publishCandidate` requires a
   successful commit Tool Result receipt naming the same workspace, operation,
   candidate id, and expected revision. The normal post-persist path and
   Run-start reconciliation both pass the parsed receipt; recovery additionally
   requires the matching Assistant `context__commit` Tool Call. A missing or
   malformed receipt leaves the candidate pending/retryable, not published.
3. **Per-conclusion evidence is preserved.** Workspace findings and constraints
   keep structured `DistillationEvidenceRef[]` (ranges, hash, freshness)
   alongside canonical string refs. Publish, persistence reload, workspace
   reads, and the request projection retain them; the verifier checks every
   claimed hash/range/freshness, and corrupt structured evidence fails closed.
4. **Projection coverage matches the request candidate set.** L7 reads Active
   Context plus P3's shared readTail window (all post-anchor entries when an
   Active Context exists) and projects every eligible large result. The
   configured limit is an explicit failure, not a silent reason to restore old
   bodies. P3's plan cap is bounded.
5. **Reader pages have a consumption lifecycle.** Every new read is full in at
   least its next request. A page may be projected as consumed only when a
   published commit operation exists in the workspace operation log, its
   **Assistant Tool Call message** is later than the page, and published
   coverage separately covers the page range. The Assistant sequence, not the
   commit Tool Result sequence, is the boundary: in a same-batch
   `[read, commit]` the result sequence is newer while the model never saw the
   new page before deciding. A commit result whose Assistant call is outside
   the scanned window is unproven and leaves the page full. The
   plan/receipt/verifier carry `consumedAfterSequence`. The view points at the
   original artifact/hash/range and never creates a new artifact. The page is
   exempt from the normal release-candidate rule because published coverage is
   the admission. Uncovered/new pages remain full; the transcript is
   unchanged.
6. **Auxiliary control outputs stay excluded.** `context__workspace` details
   and the commit/read control envelopes are not generalized into the page
   lifecycle in this batch.

## Alternatives rejected

- Auto-applying a stale candidate to the new revision: can overwrite newer
  conclusions.
- Publishing from a Tool Message alone: a failed/corrupt result or a foreign
  call could be mistaken for success.
- Keeping evidence only as strings: loses per-conclusion range/freshness
  provenance even though the transcript survives.
- Projecting a subset of eligible results and leaving the rest full: a capacity
  change becomes an implicit full-body restoration.
- Creating a new artifact from a Reader page: produces reference chains and
  duplicates evidence.

## Consequences

- Candidate capacity is reclaimed after conflicts; the Agent must resubmit
  against the current revision.
- `WorkingContextStore` gains the required read-only
  `hasPublishedOperation`; custom stores must implement it and the fenced
  wrapper forwards it. This is an intentional F5-Final contract addition so
  publication, not candidate absence, is the consumption evidence.
- Evidence records are slightly larger; the workspace total-char bound includes
  them.
- A request with more eligible results than the configured bound fails
  explicitly. This is observable and recoverable, not silent.
- A page becomes consumable only when the commit declared explicit covering
  ranges and its Assistant call followed the read; partial read evidence or a
  same-batch commit keeps the page full.
- Real-provider cost, the full reference fixture, and workspace-detail
  reduction remain deferred.

## Validation

- `test/context-state/distillation-receipt.test.ts`
- `test/context-state/workspace-store.test.ts`
- `test/context-state/workspace-store-boundaries.test.ts`
- `test/context-state/projection-verifier.test.ts`
- `test/runtime/projection-plan.test.ts`
- `test/runtime/context-projection.test.ts` (multi-page lifecycle, same-batch
  read+commit followed by consumption, no reversion)
- `test/runtime/context-workspace.test.ts` (recovery call gate)

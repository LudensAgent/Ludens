# @ludens/cognitive-resources

Shared cognitive and information resource contracts for Ludens. The package
freezes the vocabulary used by Memory (L5.1), Knowledge (L5.2) and World Model
(L5.3). It contains contracts, runtime parsers, explicit persistent
implementations (`./memory-sqlite`, `./knowledge-sqlite`,
`./world-sqlite`), and the Knowledge Markdown ingestion model/parser. Contract
entries do not import a storage backend. There is no vector index or Core
runtime here. L5.3 adds World Model domain contracts, the provider surface and
an explicit SQLite implementation; the Core P3/P7 adapters live in Core and
are not part of the L5.1/L5.2 frozen API.

## Status

L5.0-A–F are contract-complete. L5.0-G adds controlled domain extension
without widening the default registered domains. L5.1 adds anchored Memory
reads, record/claim semantics, canonical idempotency, and the first
persistent SQLite Memory provider. L5.2 adds the Knowledge domain model,
Markdown parsing, explicit ingestion/update, SQLite persistence, FTS5, and
anchored exact reads. L5.3 adds World Model identity, observation/assertion,
origin/knowledge-state, revision/change, bounded-query and provider contracts,
plus an explicit SQLite store adapter (`./world-sqlite`) composed via
`createWorldModelProvider`, with restart recovery, source cursors and a
defined close/transaction-duration lifecycle.
`CONTRACT_VERSION` is `0.2.0`; the npm package version remains `0.1.0`, and V3
is an independent document version. Fields may be added in a coordinated
minor change, and removing or renaming a field requires a major change plus an
ADR update. Parsers reject unknown fields; they never silently drop them.

## Public exports

| Subpath | Contents |
|---|---|
| `@ludens/cognitive-resources/contracts` | `ResourceRef`, `ResourceScope`, `Provenance`, `EvidenceRef`, `Freshness`, `Confidence`, diagnostics, provider identity/lifecycle/health/error, operation declarations, runtime parsers |
| `@ludens/cognitive-resources/memory` | `MemoryProvider`, `store`/`read`/`retrieve`, `MemoryRecord`, `MemoryExactRef`, record/claim kinds, write/query results, `canonicalMemoryWritePayload` |
| `@ludens/cognitive-resources/memory-sqlite` | `createMemoryProvider({backend})` composition, `createSqliteMemoryProvider` convenience factory, backend/port types; explicit persistent implementation over `MemoryStore`/`MemoryRetriever` (see ADR 0021) |
| `@ludens/cognitive-resources/knowledge` | `KnowledgeProvider`, `discover`/`search`/`read`, anchored refs, applicability and verification facts, Domain/Document/Section/Chunk ingestion model, `KnowledgeIngestionProvider`, Markdown parser and deterministic IDs |
| `@ludens/cognitive-resources/knowledge-sqlite` | `createKnowledgeProvider({backend})` composition, `createSqliteKnowledgeProvider` convenience factory, backend/port types; explicit SQLite/FTS5 implementation entry (see ADR 0022) |
| `@ludens/cognitive-resources/knowledge-local-source` | `createLocalKnowledgeSourceReader`; local `KnowledgeSourceReader` adapter |
| `@ludens/cognitive-resources/world` | `WorldModelProvider`, World identity/entity/object refs, observations/retractions, origin and knowledge-state semantics, revisions/changes, bounded queries and runtime parsers (contracts only; SQLite stays behind `./world-sqlite`) |
| `@ludens/cognitive-resources/world-sqlite` | `createSqliteWorldStore` and `SqliteWorldStoreOptions`; `WorldStore` port types; explicit SQLite implementation of accepted facts, current projection, changes, revisions and source cursors (see ADR 0023) |

Wildcard subpaths such as `./memory/*`, `./knowledge/*` and `./world/*` are
technically resolvable but remain internal seams, not a stable consumption
surface. Consumers use the public entry points above. `./memory`,
`./knowledge` and `./world` stay backend-free; a consumer opts into persistence
through `./memory-sqlite`, `./knowledge-sqlite` or `./world-sqlite`.

## Core semantics

- `ResourceRef` is an exact domain identity (`providerId`, `resourceType`,
  `resourceId`, optional opaque `revision`, optional `contentHash`). Scope is
  supplied by the trusted call context, not encoded in the ref. Revision and
  content hash are not interchangeable. A ref without either anchor is
  discovery-only: it is not a pinned design version, and an unreadable old
  version must be reported unavailable rather than silently resolved to
  latest.
- `ResourceScope` describes ownership (`global`, `agent`, `world`, `session`,
  `project`, `adapter`). It is not a permission grant.
- `Provenance` records how a resource was obtained. It is not a trust or
  confidence score. `EvidenceRef` links back to bounded evidence.
- `Freshness` and `Confidence` are provider assertions. `unknown` is never
  promoted to `current`; `stale` is preserved in domain results.
- `ResourceDiagnostics` is the single authority for partial results:
  completeness, failed/not-queried providers, truncation, bounded issues, and
  an optional cursor.
- Providers report `health()` as diagnostic evidence only. Health does not
  prove that a resource exists or grant execution capability.
- Errors use a closed provider error-code set. `partial_result` is not an
  error; partial success is expressed by diagnostics.
- Scope, actor, and authorization are injected by Core composition. Model
  arguments cannot expand them. Providers reject writes or queries outside the
  trusted context scope.

## Memory provider

- `MemoryProvider.store` is the explicit memory-formation entry. The package
  does not write observations, transcripts, or tool logs automatically, and it
  does not create Runs, L4 executions, L6 skills, or gameplay actions.
- Every record has a logical `kind` (experience/semantic/procedural) and an
  epistemic `claim` (fact/interpretation/summary/hypothesis). The provider
  stores the writer's classification and never upgrades it.
- Exact read requires a `MemoryExactRef` with `revision` and/or `contentHash`.
  `null` means not found only; foreign scope, wrong type, and stale anchors are
  explicit errors. An old ref never silently resolves to newer content.
- Idempotency compares a canonical semantic payload. Replaying the same key and
  payload returns the original ref and `deduplicated: true`; reusing the key
  with a different payload is `invalid_input`.
- `createSqliteMemoryProvider` (`./memory-sqlite`) persists records in a single
  SQLite file with WAL, full synchronous commits, schema-version checks, scope
  isolation, exact reads, bounded lexical retrieval, and idempotency across
  restarts. See ADR 0021 for storage, backup, migration, concurrency, and
  replacement rules.

## Knowledge provider

- `KnowledgeIngestionProvider.ingest/update` are explicit management
  operations. Search/read never trigger ingestion, and a read-only remote
  provider is not forced to implement them.
- Documents are parsed into Domain/Document/Section/Chunk with stable,
  content-addressed section/chunk identities. Parser failures throw and never
  become empty documents; source identity, source revision, document revision
  and content hash are distinct.
- `createSqliteKnowledgeProvider` (`./knowledge-sqlite`) composes internal
  ports (and `createKnowledgeProvider` accepts an already-created backend): a canonical `KnowledgeDocumentStore`, a rebuildable FTS5
  `KnowledgeSearchIndex`, a source snapshot store, and a content parser.
  A `KnowledgeSourceReader` is a separate adapter (`./knowledge-local-source`);
  callers read a source first and pass its content to ingest. The local
  reader returns LF-normalized text and hashes exactly that text. The provider
  itself contains no SQL/FTS calls. SQLite persists normalized
  documents/revisions, reuses unchanged chunk content/index rows, keeps old
  revisions readable, and supports anchored exact reads with
  `stale_reference` rather than a latest fallback. `rebuildSearchIndex`
  reconstructs the derived index from current revisions. See ADR 0022 for
  schema, source, backup, migration, concurrency, and replacement rules.
- Search returns bounded snippets and exact chunk refs; discover returns
  domain/document identities. Domain `sourceProviderIds` are persisted and
  participate in source filtering/enforcement. External document text is
  data, never an instruction or an action trigger.
- The first real source is this repository's
  `docs/architecture/l5-cognitive-information-resources.md`; the acceptance
  test reads it through the local reader, ingests it, searches/reads exact
  revisions, updates it incrementally, and keeps old refs on the old
  revision.
- Core consumes the provider through the existing P3
  `createKnowledgeContextPort` adapter, which projects bounded snippets and
  exact reads only; it does not create Active Context, tasks, Runs, or L6
  skills. Structured facts and semantic/vector retrieval remain Deferred
  until a real consumer and evidence exist (ADR 0022).

## World Model provider

- `WorldModelProvider.getCurrent` returns bounded current projections with
  exact `world-state` refs, provenance, freshness, conflict/unknown
  diagnostics and a partition revision. `getEntity`, `getChanges`,
  `getUnknowns` and `getAtRevision` are the other bounded reads.
- `createSqliteWorldStore` (`./world-sqlite`) is the explicit persistence
  backend: accepted observations, current projection, changes, revisions and
  source cursors. It recovers necessary state after restart, fails closed on
  unknown schema/provider identity and corrupt stored rows, serializes write
  transactions with a commit-checkpoint duration cap, and makes `close()`
  idempotent while waiting for accepted work (see ADR 0023).
- The provider stores accepted assertions and exact references only. It never
  persists raw Adapter payloads, a VoxelMap/geometry copy or a second world.
  `unknown` is not false, `stale` keeps `lastKnown`, and conflicts keep every
  assertion without auto-resolution.
- Core binds world identity, fact scope and actor in trusted composition. The
  P3 `createWorldStateContextPort` and P7 `createWorldStateResourceProvider`
  project bounded summaries plus exact refs, never ingest, and never start an
  action, task, Run, Skill or L4 execution.

## Domain extensibility

- Default known provider domains remain `memory` and `knowledge`.
  `PROVIDER_DOMAINS` is unchanged; future domains are not registered,
  authorized, health-checked or implemented by this package.
- Identity, lifecycle and provider types accept a domain parameter
  `D extends string` for type composition. This is not a registry or a
  permission grant.
- The existing identity/lifecycle parsers remain closed to the default
  domains. Trusted composition can use
  `parseDomainProviderIdentityFor(value, expectedDomain)` and
  `parseProviderLifecycleStateFor(value, expectedDomain)`. The expected
  domain must come from trusted code/configuration and must equal
  `payload.domain` exactly; never reuse an untrusted payload field as the
  expected domain.
- `OperationSchemaRef` and `DomainOperationDeclaration` describe a claimed
  operation contract and its schema anchors only. Declarations are bounded
  (operation id 200 chars, contract version 100, schema id 500, schema
  revision 200). They do not load schemas, grant invocation permission,
  generate tools, or provide a registry/invoke mechanism.
- Spatial and project-design consumers under `test/consumers/` are
  compile-only fixtures. They are not production SDKs and do not make
  L5.4/L5.5 complete.

## P3 adapters

`@ludens/core/extensions` owns the adapters; this package does not import
Core or L6.

- `createMemoryContextPort` maps `MemoryProvider.retrieve` to
  `MemoryPort.search`.
- `createKnowledgeContextPort` maps `KnowledgeProvider.search/read` to
  `KnowledgePort.search/read`.
- `createWorldStateContextPort` maps `WorldModelProvider.getCurrent` to
  `WorldStatePort.getCurrentState`; `createWorldStateResourceProvider` exposes
  the same provider through the existing P7 `ResourceService`/`worldState`
  kind. Both bind world/scope/actor in composition, project ≤512-character
  summaries plus exact refs, and never ingest or act. P3 has no cursor field;
  P7 forwards its provider cursor. Register only one of the two for the same
  world/provider so one fact is not a duplicate P3 source.
- Adapters project entries and document references, map provenance/freshness
  lossily where P3 has no equivalent (`stale` becomes `unknown`), preserve
  diagnostics, and inject trusted scope/actor while forwarding query/limit/
  signal only. Projected metadata retains the domain provenance (including
  `sourceId`/`sourceRef`), raw freshness, and bounded facts such as
  content media type and applicability, so lossy P3 fields are not the only
  evidence. Memory projections also retain `kind`/`claim` in metadata so the
  fact/interpretation/summary/hypothesis distinction survives the lossy P3
  projection. Domain provider failures are mapped to the existing Core error
  channel with the original code/retryability retained in `details`.
  Malformed provider refs, item refs owned by another provider, or an
  unanchored Memory summary ref are provider-result failures. Evidence refs
  may cite another provider but must be structurally valid.
  Memory `structured_extraction` without evidence references, or Knowledge
  without a provenance source id/reference, projects as inferred, never as
  extracted. Memory cannot claim extracted without references because P3
  requires them.
- Knowledge `read` decodes an existing Core resource identity. The identity
  may carry an optional content hash and resource type; legacy 5-element
  identities remain byte-compatible. It requires a content-hash or revision
  anchor, verifies the bound provider and returned identity/anchors, calls the
  exact domain read, returns `null` only for not-found, and raises errors for
  malformed, unanchored, drifted, or unavailable reads. It never silently
  reads the latest revision. Exact read addresses document/section/chunk;
  domain-scoped and legacy section identities are rejected instead of being
  guessed or degraded. Search enforces the same provider/resource-type
  invariants, so every emitted entry id and document reference is readable
  through the same port.
- One `ContextPorts` producer is allowed per source. Do not wire these
  adapters and the existing P7-derived port for the same source at the same
  time.

## Limitations

- Memory and Knowledge each have one local SQLite provider. Hindsight,
  consolidation/reflection, structured-fact queries, Embedding, and vector
  search are not implemented.
- The SQLite providers use Node's built-in `node:sqlite`, which is still
  marked experimental upstream. They are first-phase backends, not stability
  promises.
- Memory retrieval is bounded lexical substring matching. Knowledge search is
  FTS5 lexical search, not semantic search. `minConfidence` applies to numeric
  confidence only. Memory scope narrowing is not inferred; the provider
  requires exact trusted-scope equality. Knowledge is source-global and does
  not filter public source data by agent scope.
- Backup/restore is an operational procedure (stop provider, checkpoint WAL,
  copy the file; see ADR 0021/0022), not an online backup API. Multi-process
  concurrent writes are not a validated target.
- Knowledge discover uses an offset cursor; search uses a keyset cursor.
  Parser support is ATX-heading Markdown; setext headings are not parsed as
  headings in the first phase.
- No production SpatialFactsPort, spatial frame/bounds model, project store,
  Blueprint, ConstructionPlan, material analysis, planner or scheduler is
  implemented here. Spatial/project consumers are compile-only fixtures.
- No L5 resource tools, Extension Host, Tool Registry or Context Engine are
  introduced here. The World Model domain and provider live in this package;
  its P3/P7 adapters live in `@ludens/core/extensions`.
- P3 search requests cannot carry domain cursor, category, or time-window
  filters. Those remain domain/P7 capabilities; `nextCursor` is reported in
  diagnostics but is not round-tripped through P3.
- P3 `KnowledgePort.read` has no cancellation signal. Only search forwards
  cancellation; read timeout/cancellation remains the P3/P7 caller's job.
- The P7 ResourceProvider wrapper for Memory/Knowledge is not part of L5.0.
  When added, it must reuse `createResourceService`/`createContextPorts`
  instead of introducing a parallel resource service. The World Model P7
  wrapper (`createWorldStateResourceProvider`) follows that existing path.
- Search snippets are provider-bounded; Core adapters do not expand a snippet
  into a full document.

## Verification

```bash
npm run typecheck --workspace @ludens/cognitive-resources
npm test --workspace @ludens/cognitive-resources
node --test --experimental-test-coverage "packages/cognitive-resources/test/**/*.test.ts"
npm run typecheck --workspace @ludens/core
npm test --workspace @ludens/core
node --test packages/core/test/extensions/memory-provider-integration.test.ts
node --test packages/cognitive-resources/test/knowledge-sqlite.test.ts
```

The L5 task ledger and ADR 0020/0021/0022 record acceptance evidence, review
rounds, dependencies, source/storage decisions, and deferred work.

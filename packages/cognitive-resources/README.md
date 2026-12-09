# @ludensagent/cognitive-resources

Shared cognitive and information resource contracts for Ludens. The package
freezes the vocabulary used by Memory (L5.1), Knowledge (L5.2), World Model
(L5.3), Spatial Cognition (L5.4) and the General Cognitive Core (L5.5). It
contains contracts, runtime parsers, explicit persistent implementations
(`./memory-sqlite`, `./knowledge-sqlite`, `./world-sqlite`), the Knowledge
Markdown ingestion model/parser, general spatial cognition, and game-agnostic
project/planning records. Contract entries do not import a storage backend.
There is no vector index or Core runtime here. L5.4 V2 adds cross-game spatial
facts contracts, representation-aware geometry/topology analysis, task-driven
organization, explicit semantic identity, bounded invalidation, historical
comparison and Knowledge-backed interpretation. L5.5 adds projects, plans,
designs, versioned blueprints, construction plans, assessments and a read-only
asset provider/store. The Core P3/P7 adapters and the generic sectioned-voxel
bridge live in Core and are not part of the frozen L5.1–L5.3 APIs.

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
defined close/transaction-duration lifecycle. L5.4 V2 (General Spatial
Cognition) adds `./spatial`: representation-aware scope/frame/capability
contracts, a read-only `SpatialFactsPort`, bounded read/validation/change
contracts, runtime parsers, `createSpatialFactsBridge`, six analyzer paths
(Grid2D, Layered, Heightfield, Voxel3D, NativeGeometry, Topology),
task-driven organization, an explicit entity registry, bounded invalidation,
historical comparison and Knowledge-backed interpretation. The post-freeze
audit closed the P3/P7 wiring, identity, exact-reference, evidence and
wall-time/byte-budget gaps; `describe` and `validateRefs` accept an optional
caller timeout so every stage shares one operation budget. L5.5 (General
Cognitive Core) adds `./cognition`: a module registry and lifecycle, generic
projects/milestones/blockers/progress, candidate plans, immutable design
studies and blueprints, construction plans with material/capability gaps,
assessments and plan attempts, an in-memory immutable asset store, and a
read-only provider. It owns no goal system, second memory/knowledge store,
spatial map, skill manager or execution queue. L5.4 is a cognition layer, not a
map store: raw maps, voxels, tiles, object geometry, partitions and checkpoints
remain owned by the Adapter/native backend.
`CONTRACT_VERSION` is `0.2.0`; the npm package version remains `0.1.0`, and V3
is an independent document version. Fields may be added in a coordinated
minor change, and removing or renaming a field requires a major change plus an
ADR update. Parsers reject unknown fields; they never silently drop them.

## Public exports

| Subpath | Contents |
|---|---|
| `@ludensagent/cognitive-resources/contracts` | `ResourceRef`, `ResourceScope`, `Provenance`, `EvidenceRef`, `Freshness`, `Confidence`, diagnostics, provider identity/lifecycle/health/error, operation declarations, runtime parsers |
| `@ludensagent/cognitive-resources/memory` | `MemoryProvider`, `store`/`read`/`retrieve`, `MemoryRecord`, `MemoryExactRef`, record/claim kinds, write/query results, `canonicalMemoryWritePayload` |
| `@ludensagent/cognitive-resources/memory-sqlite` | `createMemoryProvider({backend})` composition, `createSqliteMemoryProvider` convenience factory, backend/port types; explicit persistent implementation over `MemoryStore`/`MemoryRetriever` (see ADR 0021) |
| `@ludensagent/cognitive-resources/knowledge` | `KnowledgeProvider`, `discover`/`search`/`read`, anchored refs, applicability and verification facts, Domain/Document/Section/Chunk ingestion model, `KnowledgeIngestionProvider`, Markdown parser and deterministic IDs |
| `@ludensagent/cognitive-resources/knowledge-sqlite` | `createKnowledgeProvider({backend})` composition, `createSqliteKnowledgeProvider` convenience factory, backend/port types; explicit SQLite/FTS5 implementation entry (see ADR 0022) |
| `@ludensagent/cognitive-resources/knowledge-local-source` | `createLocalKnowledgeSourceReader`; local `KnowledgeSourceReader` adapter |
| `@ludensagent/cognitive-resources/world` | `WorldModelProvider`, World identity/entity/object refs, observations/retractions, origin and knowledge-state semantics, revisions/changes, bounded queries and runtime parsers (contracts only; SQLite stays behind `./world-sqlite`) |
| `@ludensagent/cognitive-resources/world-sqlite` | `createSqliteWorldStore` and `SqliteWorldStoreOptions`; `WorldStore` port types; explicit SQLite implementation of accepted facts, current projection, changes, revisions and source cursors (see ADR 0023) |
| `@ludensagent/cognitive-resources/spatial` | L5.4 V2 general spatial cognition: `SpatialScope`/`SpatialFrame`/representation/limits, read-only `SpatialFactsPort`, representation-aware analyzers, projection/entity/assessment and query/result types, organization, identity registry, invalidation tracker, historical comparison, interpretation ports, runtime parsers, `createSpatialFactsBridge` and `deriveSpatialReadLimits` (Adapter mappings live in Core; see ADR 0025) |
| `@ludensagent/cognitive-resources/cognition` | L5.5 General Cognitive Core: `CognitiveModule`/registry, Project/Milestone/Blocker/Progress, immutable Plan/DesignStudy/Blueprint revisions, ConstructionPlan with domain-planner proposals, partial replanning and blueprint-impact analysis, Assessment/PlanAttempt, `createInMemoryCognitiveAssetStore` and the `CognitiveAssetStorage` port with a JSON-file candidate, the read-only `createCognitiveAssetProvider`, Blueprint extensions, Economic Cognition P1–P7, Environment & Infrastructure Cognition, domain planners and Registry-backed economic/environment modules (Core P3/P7 mappings live in Core; see ADR 0026/0027) |
| `@ludensagent/cognitive-resources/cognition/economics` | Economic Cognition P1–P7: resource availability/uses/valuation factors, opportunity-cost comparison, revisioned stock policy/gaps, project-economy analysis, Memory write candidates, personal-project decisions and revisable behavioral traits |
| `@ludensagent/cognitive-resources/cognition/affect` | Affect evolution from explicit online seconds and supplied events, factual attribution and stage-review readiness for stage and legacy project workspaces. The read-only module exposes the assessment through context and structured evaluation. |
| `@ludensagent/cognitive-resources/cognition/environment` | Environment & Infrastructure Cognition: evidence-backed facility identity/structure and structure-change comparison, operational/production/maintenance state aggregation, multi-cause fault diagnosis with counter-evidence, improvement and maintenance candidates (suggested only), and append-only facility history |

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

## Spatial cognition (L5.4 V2 — General Spatial Cognition)

L5.4 is general spatial cognition, not a spatial memory store. Native maps,
voxels/tiles, object geometry, partitions, residency, checkpoints and their
persistence stay with the Adapter/native backend. L5.4 keeps bounded analysis
snapshots, reconstructable projections, explicit semantic entities and
evidence-backed assessments only.

- `SpatialScope` distinguishes `worldId`, `generation`, `spaceId`,
  representation, frame, provider, `sourceEpoch`, `gameId`, `gameVersion` and
  L3 environment identity. It is verified against a trusted
  `SpatialWorldBinding`; a production binding requires an explicit generation,
  and `sourceEpoch` is never treated as a world generation.
- Frames declare `metric-2d`, `metric-3d` or `topology`. 2D does not invent a
  third axis; topology has no coordinates and cannot answer distance, area or
  heading. Layered spaces are independent 2D/3D/topology spaces joined only by
  explicit `transition-link` facts; equal planar coordinates never connect
  layers.
- `SpatialFactsPort.describe` declares capabilities and limits;
  `readWindow` returns a bounded immutable snapshot; `validateRefs` reports
  unchanged/changed/unavailable/unverifiable; `subscribeChanges` is optional
  and only marks dependencies dirty. `describe` and `validateRefs` accept an
  optional caller `timeoutMs`; the bridge clamps it to its default, never
  widens it.
- `createSpatialFactsBridge` re-verifies the trusted scope, enforces element/
  partition/byte/time/concurrency budgets, maps cancellation and deadlines,
  validates provider output, and never returns a live backend object. Without
  change subscription, dependencies must be validated before reuse.
- Read states stay distinct: observed `empty`, observed `occupied`, observed
  topology `present`, never-observed `unknown`, `not-resident`, `unreadable`,
  `unscanned` and incomplete `partial`. Coverage gaps carry a reason; a
  boundary is not a wall.
- `SpatialProjection` (reconstructable view), `SpatialEntity` (long-lived
  identity) and `SpatialAssessment` (version-bound judgement) are separate
  records. Query operations are `overview`/`inspect`/`relate`/`compare`/
  `interpret`; they are not individually registered tools or L6 skills.
- Core `mapL3SpatialWorldBinding` / `mapL3SpatialScope` map trusted L3 identity.
  `createSectionedVoxelSpatialFactsPort` copies sections inside a short lease,
  releases it before analysis, and reports unobserved/not-resident/unreadable
  sections explicitly. It is a generic seam for a Minecraft adapter, not a
  second map.
- Representation-aware analyzers: Grid2D, Layered, Heightfield, Voxel3D,
  NativeGeometry and Topology. Selection uses representation + query
  compatibility; there is no Grid-first/Voxel-first fallback. Heightfield
  reports observed surfaces, heights and slopes only and never infers empty
  space below a surface. NativeGeometry keeps object references and optional
  backend bounds, distinguishes `present`/`absent`/`unknown`/`unavailable`, and
  is never rasterised. Voxel3D is one analyzer, not the universal basis.
- Geometry, topology and reachability are separate. An `opening` is geometric
  contact; only a transition-link is a declared topology connection;
  `reachable_under` requires an actor/motion model and is otherwise
  undetermined. Connection direction comes only from an explicit
  `connectionDirection`; free-form direction text is never reinterpreted.
  Unknown cells and unresolved/ambiguous partition interfaces become unknown
  seams, never walls or false edges.
- Task-driven organization materialises unit/structure/overview groups from
  declared spaces and explicit transitions. It does not merge by distance,
  build a fixed map pyramid, or promote backend partitions to semantic units.
  `createSpatialEntityRegistry` creates semantic identities only on explicit
  request, with merge/split history, bounded aliases and compaction.
- `createSpatialInvalidationTracker` coalesces dirty tickets, bounds the queue
  and raises a coarse generation on overflow. Cached projections are still
  revalidated against backend dependencies; notifications never prove current
  validity. `compare` compares stored projections and returns `unavailable`
  rather than substituting current content.
- `interpret` requires an explicit `SpatialArchetypeSource` (L5.2 Knowledge).
  Deterministic feature checks return supported/hypothesis/contradicted/
  undetermined, preserve unobserved features and information needs, and make
  zero model calls. The optional `SpatialVisualEvidencePort` is a seam; without
  a real provider, visual evidence is deferred and cannot produce world
  coordinates or connectivity proofs.
- Core `createSpatialContextPort` exposes a bounded P3 summary with an exact
  projection ref; `createSpatialResourceProvider` exposes the same through the
  P7 `ResourceService`/`spatial` kind. Register one producer per source.
  Neither adapter chooses goals, reads raw maps, or starts an action.

## General cognitive core (L5.5)

L5.5 turns Agent-chosen intent into inspectable cognitive assets. It is not a
goal system and not a gameplay strategy library.

- **What it is:** a module registry with explicit activation; a generic
  Project lifecycle (milestones, dependencies, constraints, blockers, progress);
  candidate Plan revisions; immutable DesignStudy/Blueprint revisions;
  ConstructionPlan revisions with phases, tasks, material/capability demand and
  blockers; Assessment/PlanAttempt evidence records; an immutable in-memory
  asset store; and a read-only provider for progressive disclosure.
- **What it is not:** it does not choose goals, select targets, gather or craft
  resources, schedule work, execute actions, or define a walkthrough. It does
  not own Memory, Knowledge, World Model or spatial maps. It references them
  through `ResourceRef`/`EvidenceRef` instead of copying their data.
- **Relationships:** L5.1–L5.4 provide memory, knowledge, world facts and
  spatial projections by reference. L6 receives `CapabilityRequirement` records
  but no registration or invocation API. L4 receives no plan and is not
  scheduled. L7 decides which module to use, which project to pursue and when
  to replan.
- **Project vs Design vs Blueprint vs Plan:** a Project records intent,
  lifecycle and evidence-backed milestones; a DesignStudy compares alternatives
  and requirement coverage; a Blueprint is a versioned target-state design
  asset; a Plan is candidate work with assumptions and dependencies. None of
  them is an execution queue or proof that the target exists.
- **Immutable revisions:** updating a plan, blueprint or construction plan
  appends a revision. Exact refs carry `resourceType` + `revision`; an older
  ref never resolves to newer content silently.
- **Evidence and unknowns:** completion, milestone reach and non-zero progress
  require new evidence. `unknown`, `stale`, `unsupported`, `unavailable` and
  budget truncation stay distinct and never become success. Summary status is a
  `{kind, value}` pair so plan/project/assessment/attempt vocabularies are not
  conflated; construction `completeness` is reported as a diagnostic.
- **Budget:** planning accepts a bounded `CognitiveBudget`; a truncated result
  is `partial`/`budget-truncated`, never `complete`. Construction planning
  records dropped tasks/prerequisites explicitly.
- **Construction domain planning:** `planConstructionFromProposal` accepts a
  domain planner's work items, dependencies, material/capability requirements,
  expected effects, assumptions, unknowns and unsupported conditions, then
  validates and assembles an immutable plan. `candidateOrder` is analysis order,
  not an execution queue. `replanConstructionPlan` retains unaffected tasks,
  replaces or removes affected tasks (removal only when no retained task still
  depends on them), appends a new revision and records affected/dependent tasks;
  plan-level assumptions/unknowns/unsupported/constraints/validation/evidence
  must be supplied explicitly so a replan cannot silently erase prior content;
  expected-effect `targetComponentId` is checked where blueprint content is
  supplied (creation/proposal input) and `validationId` against the owning
  task's validation conditions, matching the existing task-target scope;
  diagnostics are `partial` when planner unknowns/unsupported exist or the
  resource estimate still contains unknown entries (truncation remains a
  separate `truncated` flag);
  `analyzeConstructionImpact` marks targets and dependents of a blueprint
  change without switching or replanning automatically. A
  `ConstructionDomainPlanner` receives the blueprint, current-state refs,
  resource facts, knowledge refs, capability snapshot ref, constraints and
  evidence, and proposes phases/work items/unknowns; the core validates and
  assembles. Before `propose` runs, a blueprint that declares extensions is
  assessed/validated through the Blueprint Extension Registry (requirements,
  compatibility, applicability, validators); a missing registry or non-supported
  result returns `unsupported_operation` without calling the planner. This gate
  applies to the planner entry; `planConstructionFromProposal` is an
  in-package trusted-composition seam and is not re-exported from the public
  construction barrel. The wildcard deep path is an internal seam, not a package
  ACL; deep-import assembly of an extension-declaring blueprint is rejected
  without the module-private gate ticket issued by the planner path. The
  low-level `reviseConstructionPlan` remains a trusted-composition path and does
  not run the registry gate itself. A
  blueprint with `domainExtension` then requires a planner whose `domain`
  matches exactly; a generic blueprint accepts only a
  `domain: "generic"` planner. Capabilities are names and constraints only; no
  skill id is resolved and no L6 registry is imported.
- **Economic cognition:** `./cognition/economics` adds P1 resource availability and
  valuation factors, P4 opportunity-cost comparison, P2 revisioned stock policy
  gaps, P3 project-economy analysis, P5 Memory write candidates, P6 personal
  project decisions and P7 revisable traits. Unknown is not zero, committed is
  not free, no candidate is auto-ranked, and no function gathers, allocates,
  executes or changes project/goal state. `createEconomicCognitionModule`
  composes available P1–P7 inputs behind the Registry: availability, stock
  gaps, project economy, candidate unknowns, Memory candidates,
  personal-project decisions and trait review. Unknown stock gaps and unknown
  project requirements, candidate unknowns and supplied-but-unused inputs make
  the evaluation `partial`; a known shortage is reported without being treated
  as missing information. One `assessEconomics` seam derives findings and
  completeness from the supplied inputs; combinations that cannot be consumed
  (commitments without a project) are reported as `economic.input.unused`
  rather than dropped. `complete` never coexists with an unknown-confidence
  finding. StockPolicy and
  BehavioralTrait are long-lived store asset types (currently global-only,
  without owner scope), EconomicExperience remains a Memory write candidate,
  and personal-project candidates stay L7 decisions.
- **Environment & infrastructure:** `./cognition/environment` adds evidence-backed
  facility identity/structure, operational/production/maintenance state,
  multi-cause fault diagnosis, suggested improvement candidates and append-only
  history. Facilities reference spatial/world/knowledge assets rather than
  copying them; no maintenance, harvest or repair action is triggered.
  `operational + unknown` never reports operational, `inspection-passed +
  unknown` never reports ok, and a missing component is `removed` only under
  complete structure coverage; otherwise it is unconfirmed absent.
  `createEnvironmentCognitionModule` exposes structure/operational/production/
  maintenance/fault/improvement/history through the Registry when the
  composition supplies them; missing inputs are not silently analyzed. A
  supplied structure with partial/unknown coverage or unknown component kinds
  makes the evaluation partial even when operation looks normal. Facility
  records remain caller-owned; they are not store asset types.
- **Invocation:** `createCognitiveInvocationPort` is the explicit Core consumer for
  registered modules. It accepts typed `context`/`evaluate`/`reflect`/`event`
  operations, optional module versions, budget and cancellation; it rejects
  unregistered and version-mismatched modules; inactive modules are not run and
  surface as a partial diagnostic. Calls are serialized per port.
  It never creates an AgentLoop or Tool Registry, and P3/P7 reads never invoke it.
  Each module call gets its own `AbortController`; the caller signal and the
  internal `maxAnalysisMs` deadline both abort it, and late results are
  discarded. Cancellation remains cooperative: modules that ignore the signal
  may keep running, which the timeout issue states explicitly. One call's
  controller never aborts another call or the shared caller signal. Evaluation
  results may carry a typed `domainResults` payload (e.g. full opportunity-cost
  comparison, project requirements/conflicts, facility states); the aggregate
  preserves them per module so L7 can consume domain results directly without
  parsing prose. Payloads live only on the aggregate `domainResults[]` (with
  `moduleId`); `modules[].result` keeps status/summary and does not duplicate the
  payload, so serialization does not double it. The registry applies
  `maxResultBytes`/`maxDomainResults` (optional budget fields) with structural
  array truncation and `truncated`/`omittedEntries`; findings are never dropped
  because a payload was pruned. Wiring the
  port into an L7 runtime remains a deferred integration step.
- **Store and provider:** `createInMemoryCognitiveAssetStore` validates every
  put, keeps append-only snapshots, supports exact/latest reads, bounded
  summary queries, cursor pagination and snapshot/restore recovery. Identical
  re-puts are idempotent; a conflicting duplicate ref is rejected rather than
  resolving an old ref to newer content. Queries list the latest snapshot per
  asset, while older revisions remain exact-readable. `Assessment` and
  `PlanAttempt` may carry an optional `projectId`; the store derives it from a
  stored target/plan and verifies a supplied value against that stored target.
  If the target is not stored yet, the association remains caller-supplied and
  unverified.
- **Scope and ownership:** reads and queries bind the trusted `ResourceScope`.
  Project scope uses the project id; world/session/agent/adapter scope matches
  the project's own `resourceScope`; global is the trusted global view. Assets
  whose owner project cannot be determined fail closed outside global scope.
  Stored plan/blueprint/construction/project references are also checked for
  same-project ownership; unresolved external targets remain unverified.
  P7 detail reads that exceed `maxReadChars` return valid partial JSON with
  `truncated`, `assetType` and total length instead of a broken JSON fragment.
  `createCognitiveAssetProvider` is read-only: it queries summaries and resolves
  one exact or explicitly latest asset under a trusted `ResourceScope`.
- **Persistence:** the `CognitiveAssetStorage` port plus
  `createJsonFileCognitiveAssetStorage` provide an explicit
  snapshot/compare-and-swap path with atomic file replacement. Missing data
  opens an empty store at generation 0; corrupt or unsupported data fails
  closed. The single-file backend is a runnable candidate, not a production
  deployment claim (ADR 0027; production acceptance Deferred).
- **Extending:** add a new cognitive module by implementing `CognitiveModule`
  and registering it explicitly. Declare purposes and capabilities in its
  descriptor; return findings/references instead of performing gameplay. Do
  not add game item names, recipes or mandatory gameplay flows to the core.
- **Blueprint extensions:** representations may use `kind: "extension"` with an
  opaque `schemaId`/`schemaRevision`; revisions may declare `domainExtension`.
  `createBlueprintExtensionRegistry` resolves exact/compatible revisions,
  checks dependencies and returns `unsupported` when no descriptor or validator
  exists. Validators are composition-provided structure/rules checks; they
  never choose designs, generate layouts or execute construction. Validation
  layers are envelope/representation/domain/context/feasibility; missing
  validators return `unsupported`. Layered components require an explicit
  `levelRef`; level is never inferred from bounds. Revisions may declare a
  coarse-to-fine `detailLevel`, and a Project may bind an exact
  `currentBlueprintRef`. A descriptor's `applicability` is exact-match metadata:
  a matching trusted game/rules context is required for `supported`; missing
  context is `applicability_unknown` and a mismatch is
  `applicability_mismatch`, never silently supported. Descriptors without
  applicability remain general.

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

`@ludensagent/core/extensions` owns the adapters; this package does not import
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
- Core's state snapshot reads the first match for each adapter-declared
  property under one 1,500 ms deadline. Self fields use the declared subject
  when supplied. World fields use the property across subjects. Qualified
  keys match exactly and the optional World Model `propertyName` filter
  matches an exact name across namespaces. Ordinary resource queries keep
  their lexical matching and continuation behavior.
- `createSpatialContextPort` maps the trusted spatial scope/target to
  `SpatialPort.overview`; `createSpatialResourceProvider` exposes the same
  bounded overview through P7 `spatial`. Both project one summary entry plus an
  exact projection ref and diagnostics; detailed geometry/topology/evidence
  stays behind the domain `read` or P7. Register one producer per source.
- `createCognitiveContextPort` maps the trusted scope/query to
  `CognitivePort.query`; `createCognitiveResourceProvider` exposes the same
  bounded summaries through P7 `cognitive`, with optional exact/latest `read`
  for explicit expansion. Summaries carry the exact cognitive ref and a
  provider-local read identity; full projects, plans, blueprints, construction
  tasks and evidence are not inlined. Register one producer per source.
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
- L5.4 V2 provides the SpatialFactsPort contract, bounded bridge,
  representation-aware analysis, organization, explicit identity,
  invalidation, historical comparison and deterministic interpretation seams.
  A concrete Minecraft/real-game Adapter, real Adapter E2E, a real VLM/vision
  provider and online-game validation remain Deferred. Evidence levels are
  recorded separately: contract/Fake, offline fixture, native backend, real
  Adapter, online game, and performance.
- L5.5 is contract- and seam-complete, not a planner or scheduler. It does not
  choose goals, targets, alternative designs, task order or resource spending.
  The in-memory asset store is a composition/test seam; a persistent backend
  must implement the same `CognitiveAssetStore` interface. There is no real L4
  execution→world observation→assessment E2E, no L6 skill resolution, and no
  online-game validation. Construction material analysis uses supplied facts
  and estimates; it does not query the world.
- A spatial read is bounded by elements, partitions, snapshot/result bytes,
  time and concurrency. `unknown`, `empty`, `not-resident`, `unreadable`,
  `unscanned` and `partial` are distinct; the bridge never converts one into
  another. A window boundary is not a wall, and change callbacks only mark
  dependencies dirty.
- No L5 resource tools, Extension Host, Tool Registry or Context Engine are
  introduced here. The World Model domain and provider live in this package;
  its P3/P7 adapters live in `@ludensagent/core/extensions`.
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
npm run typecheck --workspace @ludensagent/cognitive-resources
npm test --workspace @ludensagent/cognitive-resources
node --test --experimental-test-coverage "packages/cognitive-resources/test/**/*.test.ts"
npm run typecheck --workspace @ludensagent/core
npm test --workspace @ludensagent/core
node --test packages/core/test/extensions/memory-provider-integration.test.ts
node --test packages/cognitive-resources/test/knowledge-sqlite.test.ts
node --test packages/cognitive-resources/test/spatial-facts.test.ts
node --test packages/cognitive-resources/test/spatial-validation.test.ts
node --test packages/cognitive-resources/test/spatial-analysis.test.ts
node --test packages/cognitive-resources/test/spatial-representations.test.ts
node --test packages/cognitive-resources/test/spatial-organization.test.ts
node --test packages/cognitive-resources/test/spatial-identity.test.ts
node --test packages/cognitive-resources/test/spatial-invalidation.test.ts
node --test packages/cognitive-resources/test/spatial-compare.test.ts
node --test packages/cognitive-resources/test/spatial-interpretation.test.ts
node --test packages/core/test/extensions/spatial-facts-bridge.test.ts
node --test packages/core/test/extensions/spatial-cognition-adapters.test.ts
node --test packages/cognitive-resources/test/cognition-store.test.ts
node --test packages/cognitive-resources/test/cognition-provider.test.ts
node --test packages/core/test/extensions/cognitive-core-adapters.test.ts
```

The L5 task ledger and ADR 0020/0021/0022/0025/0026 record acceptance evidence,
review rounds, dependencies, source/storage decisions, and deferred work.

## L5.6 Learning Control Records

`@ludensagent/cognitive-resources/cognition/learning` adds the candidate/review/
application lifecycle used by L5.6. It reuses the cognitive asset store and
storage; it is not a second Memory provider.

```ts
import {
  createCognitiveLearningService,
  createJsonFileCognitiveAssetStorage,
  openCognitiveAssetStore,
} from "@ludensagent/cognitive-resources/cognition";
import { createSqliteMemoryProvider } from "@ludensagent/cognitive-resources/memory-sqlite";
import {
  createLearningEvidenceBridge,
  createMemoryLearningEvidenceReader,
} from "@ludensagent/core/extensions";
import {
  createLearningTools,
} from "@ludensagent/core/extensions";
import { createMindRuntimeInst } from "@ludensagent/core/runtime";
import { createCognitiveLearningToolPackages } from "@ludensagent/core/tool-packages";

const storage = createJsonFileCognitiveAssetStorage({
  path: "cognitive-assets.json",
  providerId: "cognitive:assets",
});
const opened = openCognitiveAssetStore(storage);
const memory = await createSqliteMemoryProvider({ filePath: "memory.db" });

const service = createCognitiveLearningService({
  store: opened.store,
  storage,
  scope: { type: "agent", agentId: "agent-1" }, // trusted composition only
  actorId: "agent-1",
  memory,
});
const evidence = createLearningEvidenceBridge({
  readers: [createMemoryLearningEvidenceReader(memory)],
  scope: { type: "agent", agentId: "agent-1" },
});
const tools = createLearningTools({ service, evidence });

// Register through the existing runtime seam. The progressive package only
// changes model-visible disclosure; it grants no permission.
const runtime = createMindRuntimeInst({
  // ...model, storage, prompts, profiles...
  tools: { initial: tools /* accessPolicy is required for external effects */ },
  toolPackages: {
    mode: "progressive",
    packages: createCognitiveLearningToolPackages(),
  },
});
```

Rules the implementation enforces:

- `learning__propose` never writes Memory or revises an asset. Evidence without
  a trusted anchor or reader stays `unavailable` and makes the candidate
  unapprovable.
- `learning__review` requires the exact candidate revision plus its proposal
  digest. `reject` is terminal; `defer` keeps the same immutable proposal and
  may be reviewed again on the current deferred revision. New evidence forms a
  new candidate linked with `associations.derivedFromCandidate`; it never
  mutates the deferred proposal.
- A session-scoped learning service or analysis port requires the tool factory
  to be bound to that same session id; an omitted binding is rejected.
- Accept persists `accepted/applying` before the Memory write and persists
  `applied` only after the target ref is durably saved. A lost response becomes
  `unknown` and is reconciled with the same payload and idempotency key.
- StockPolicy/BehavioralTrait revisions are global-only, use
  `expectedCurrentRevisionId`, and keep the old exact revision readable.
- Snapshot v1 is read as legacy data; v1 containing a learning-record is
  rejected, and new saves write v2.

Not yet proven: real Minecraft/Knowledge/World/Memory acceptance (I-13) is
Blocked on server access, authorization, real knowledge sources and model
credentials. See ADR 0028 and the L5.6 task document for the exact evidence,
coverage exceptions and recovery inputs.

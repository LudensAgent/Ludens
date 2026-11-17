# @ludens/cognitive-resources

Shared cognitive and information resource contracts for Ludens. The package
freezes the vocabulary used by Memory (L5.1) and Knowledge (L5.2) before those
resource systems are implemented. It contains contracts and runtime parsers
only; contract fakes live in tests. It does not contain a storage backend,
retriever, vector index, import pipeline, World Model, or Core runtime.

## Status

L5.0-A–F are contract-complete. L5.0-G adds controlled domain extension
without widening the default registered domains. `CONTRACT_VERSION` is
`0.2.0`; the npm package version remains `0.1.0`, and V3 is an independent
document version. Fields may be added in a coordinated minor change, and
removing or renaming a field requires a major change plus an ADR update.
Parsers reject unknown fields; they never silently drop them.

## Public exports

| Subpath | Contents |
|---|---|
| `@ludens/cognitive-resources/contracts` | `ResourceRef`, `ResourceScope`, `Provenance`, `EvidenceRef`, `Freshness`, `Confidence`, diagnostics, provider identity/lifecycle/health/error, operation declarations, runtime parsers |
| `@ludens/cognitive-resources/memory` | `MemoryProvider`, `store`/`retrieve`, write and query results |
| `@ludens/cognitive-resources/knowledge` | `KnowledgeProvider`, `discover`/`search`/`read`, anchored refs, applicability and verification facts |

Wildcard subpaths such as `./memory/*` are technically resolvable but remain
internal seams, not a stable consumption surface. The Core adapters and tests
use only the three public entry points above; L5.0-G does not add a package
subpath.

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
- Adapters project entries and document references, map provenance/freshness
  lossily where P3 has no equivalent (`stale` becomes `unknown`), preserve
  diagnostics, and inject trusted scope/actor while forwarding query/limit/
  signal only. Projected metadata retains the domain provenance (including
  `sourceId`/`sourceRef`), raw freshness, and bounded facts such as
  content media type and applicability, so lossy P3 fields are not the only
  evidence. Domain provider failures are mapped to the existing Core error
  channel with the original code/retryability retained in `details`.
  Malformed provider refs, or item refs owned by another provider, are
  provider-result failures. Evidence refs may cite another provider but must
  be structurally valid.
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

- No Memory or Knowledge backend, ingestion, consolidation, embedding, or
  vector search is implemented here.
- No production SpatialFactsPort, spatial frame/bounds model, project store,
  Blueprint, ConstructionPlan, material analysis, planner or scheduler is
  implemented here. Spatial/project consumers are compile-only fixtures.
- No L5 resource tools, Extension Host, Tool Registry, Context Engine, or
  World Model are introduced.
- P3 search requests cannot carry domain cursor, category, or time-window
  filters. Those remain domain/P7 capabilities; `nextCursor` is reported in
  diagnostics but is not round-tripped through P3.
- P3 `KnowledgePort.read` has no cancellation signal. Only search forwards
  cancellation; read timeout/cancellation remains the P3/P7 caller's job.
- The P7 ResourceProvider wrapper for Memory/Knowledge is not part of L5.0.
  When added, it must reuse `createResourceService`/`createContextPorts`
  instead of introducing a parallel resource service.
- Search snippets are provider-bounded; Core adapters do not expand a snippet
  into a full document.

## Verification

```bash
npm run typecheck --workspace @ludens/cognitive-resources
npm test --workspace @ludens/cognitive-resources
npm run typecheck --workspace @ludens/core
npm test --workspace @ludens/core
```

The L5.0 task ledger and ADR 0020 record acceptance evidence, review rounds,
dependencies, and deferred work.

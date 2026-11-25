# Control Plane API and Operation Manual

Version: `@ludens/control-plane` package version (also returned by
`GET /api/v1/health`).

This document describes the local HTTP control plane exposed by `ludens
serve`: configuration, authentication, every endpoint, side effects, error
codes, and the SSE projection. It is an operation manual, not gameplay
guidance. The Agent remains free to choose goals and strategies; the control
plane only exposes capabilities, facts, and operator actions.

## 1. Process and configuration

```
ludens serve --data <dir> --catalog <adapters.catalog.ts>
  [--host 127.0.0.1] [--port 7777] [--allow-remote]
  [--static <dir>] [--no-auth] [--no-recover] [--no-reclaim-lock]
  [--heartbeat-file <path>]

ludens supervise --data <dir> --catalog <adapters.catalog.ts> [serve options...]
  [--stall-seconds 30] [--shutdown-grace-seconds 90]
  [--max-restarts 10] [--restart-window-seconds 300]
  [--log-file <path>] [--log-max-bytes 10485760] [--log-max-backups 3]

ludens daemon <start|stop|restart|status> --data <dir> [supervise options...]
```

- `--data` is required. All deployment state lives under it:
  `deployment/registry.json`, `deployment/packages.json`, `deployment/audit.jsonl`,
  profiles, Session specs/states, provider files, and `secrets/console-token`.
- `--catalog` is required. The file is operator-provided trusted code and is
  imported once by absolute path. It must default-export a non-empty array of
  adapter modules (`defineAdapterCatalog`). Nothing is imported from a
  manifest at runtime.
- The process holds `deployment/registry.json.lock` for its lifetime. A
  conflicting live lock exits with status 1 and a lock-conflict message (the
  registry error is `storage_busy`).
- `--heartbeat-file` writes `{pid, at}` immediately and every 5 seconds for
  `scripts/supervise.mjs`. An initial write failure aborts startup; later
  failures are logged to stderr.
- `--no-recover` skips startup Session recovery. Recovery restores running,
  degraded, and recovering Sessions, restarts their Driver, keeps paused
  Sessions paused, and records the offline interval. Per-Session failures are
  reported and do not block other Sessions.
- `--no-reclaim-lock` disables stale-lock removal. By default a lock is
  removed only when its JSON `pid` is a safe 31-bit integer, the process is
  dead, and a moved inode/content check proves the file was not concurrently
  replaced. Malformed, ambiguous, or live locks fail closed.
- `--static <dir>` serves the built console (SPA fallback to `index.html`).
  When omitted, `<repo>/apps/console/dist` is used if it exists; otherwise the
  server is API-only.
- `--no-auth` disables bearer authentication. It is an explicit local-debug
  opt-out; the default is authenticated. Never combine it with
  `--allow-remote` except on an isolated machine.
- Non-loopback `--host` requires `--allow-remote` and logs a TLS reverse-proxy
  warning. Remote/TLS termination is out of scope for v1.
- SIGINT/SIGTERM stop the HTTP listener (in-flight responses drain, long-lived
  streams are destroyed after the drain timeout), close the admission gate,
  wait for active Runs and async operations, close Sessions and stores, then
  flush the audit log.

Configuration precedence: explicit CLI/API value > environment >
`<data>/config.json` > default. The safety switches `allowRemote` and
`requireToken` are explicit-only; they are not read from the file or
environment.

| Setting | Default | Environment | File key |
|---|---|---|---|
| host | `127.0.0.1` | `LUDENS_CONTROL_HOST` | `host` |
| port | `7777` | `LUDENS_CONTROL_PORT` | `port` |
| static directory | none / built console | `LUDENS_CONTROL_STATIC` | `staticDir` |
| max request body | 1 MiB | `LUDENS_CONTROL_MAX_BODY_BYTES` | `maxBodyBytes` |
| idempotency TTL | 600000 ms | `LUDENS_CONTROL_IDEMPOTENCY_TTL_MS` | `idempotencyTtlMs` |
| idempotency entries | 1000 | `LUDENS_CONTROL_IDEMPOTENCY_MAX_ENTRIES` | `idempotencyMaxEntries` |
| audit rotation size | 5 MiB | `LUDENS_CONTROL_AUDIT_MAX_BYTES` | `auditMaxBytes` |
| world generation | implicit `default` | `LUDENS_WORLD_GENERATION` | `worldGeneration` |

Numeric limits are validated; out-of-range values fatally reject startup.

`worldGeneration` is the operator-declared save/reset generation for every
Session created by this deployment. The implicit `default` value is never
treated as a declaration: a spatial production binding fails closed on it.
Deployments that expose adapter spatial facts (for example the Minecraft
catalog with visibility enabled) must set an explicit generation.

## 2. Transport conventions

Base path: `/api/v1`.

### Authentication

When authentication is enabled, every API request requires:

```
Authorization: Bearer <console-token>
```

The token is generated on first start at `<data>/secrets/console-token`
(32 random bytes, hex, file mode 0600; Windows does not enforce POSIX modes)
and is never printed. Comparison is
constant-time. Missing or invalid credentials return `401 unauthorized`
`{"error":{"code":"unauthorized","message":"a valid bearer token is
required"}}` with `WWW-Authenticate: Bearer`.

The single exception is `GET /api/v1/stream`, which uses a one-time ticket
instead (Section 4). Non-API paths (static assets) are not protected by this
header; bind to loopback or place a TLS/auth proxy in front for remote use.
When authentication is disabled (`--no-auth`), the server additionally
requires a local `Host` header (`127.0.0.1`, `localhost`, `::1`, or the
configured host) and returns `403 host_not_allowed` otherwise.

### Idempotency

Every state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`) must carry
`Idempotency-Key: <1..200 chars>`. Replaying the same key with the same
request fingerprint returns the recorded response with
`Idempotency-Replayed: true`. Reusing a key for a different fingerprint
returns `409 idempotency_conflict`; a currently running request with that key
returns `409 idempotency_in_progress`. Completed entries expire after the TTL.
Missing or oversized keys return `400 idempotency_key_required` /
`400 invalid_idempotency_key`.

### Bodies and limits

- JSON bodies must use `Content-Type: application/json` or a `+json`
  media type; otherwise `415 unsupported_media_type`. An empty body skips
  the media-type check.
- Invalid JSON returns `400 invalid_json`.
- Body limits return `413 payload_too_large` (or `400 invalid_content_length`
  for a malformed length).
- Unknown query parameters are ignored. `HEAD` is served by the matching
  `GET` route without a body.

### Pagination

List endpoints accept `?limit=<1..200>` (default 50) and an opaque
`?cursor=...` from the previous page. Responses are
`{"items":[...],"nextCursor":"..."}`; `nextCursor` is omitted on the last
page. Invalid limits return `400 invalid_limit`.

### Errors and audit

Errors always use:

```json
{"error":{"code":"...","message":"...","details":{}}}
```

Unknown domain codes are mapped to a generic `500 internal_error`; internal
messages and filesystem paths are not returned. Responses include
`x-request-id` (supplied `X-Request-Id` is echoed when valid).

All state-changing requests are appended to `<data>/deployment/audit.jsonl`,
including rejected, unauthenticated, replayed, and body-error requests.
Entries include timestamp, actor (`operator` for bearer-authenticated
requests, `anonymous` for rejected requests, or `local` when authentication
is disabled), action, target,
redacted parameters, and `{ok, code?}`. Sensitive keys and credential-shaped
values are redacted; the file rotates at `auditMaxBytes`. If audit writing
fails, the real response is preserved and `x-ludens-audit-failed: true` is
added. Audit files are local and trusted; treat them as operator data.

## 3. Endpoints

### Health

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/health` | Process and deployment summary |

Response: `{status:"ok", version, uptimeMs, packages, sessionCount, sessions:
[{sessionKey, phase, packageId}], gate, activeRuns}`. `packages` is the
catalog entry count, `gate` the admission-gate state, and `activeRuns` the
gate's active-run count. Read-only; no side effects. Errors: `401
unauthorized`; `403 host_not_allowed` when authentication is disabled and
the Host is not local.

### Adapters (F2 package lifecycle)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/adapters` | Paginated catalog entries and installed state |
| GET | `/api/v1/adapters/:packageId` | Inspect one package (state, manifest, revisions, last error) |
| POST | `/api/v1/adapters/:packageId/plan` | Compute install/enable/disable/uninstall plan; read-only |
| GET | `/api/v1/adapters/:packageId/connection-schema` | Connection JSON schema and secret field names |
| POST | `/api/v1/adapters/:packageId/install` | Start install |
| POST | `/api/v1/adapters/:packageId/enable` | Start enable |
| POST | `/api/v1/adapters/:packageId/disable` | Start disable |
| POST | `/api/v1/adapters/:packageId/uninstall` | Start uninstall |
| POST | `/api/v1/adapters/:packageId/retry` | Retry the failed step |

Lifecycle `POST`s require `Idempotency-Key` and return `202`:

```json
{"operationId":"...","status":"running"}
```

The operation runs asynchronously. Its completion is observable as a
`package.lifecycle` SSE event, in `GET /adapters/:packageId`, and in the audit
log; the HTTP response only proves acceptance, not completion. Lifecycle
failures (package error codes such as `invalid_state` (including gate
refusal), `gate_timeout`, `sessions_active`, `state_conflict`,
`manifest_invalid`, `integrity_mismatch`) are recorded in the operation result
(`{ok:false, code, step}`), never as an HTTP status for the already-accepted
operation. The only synchronous HTTP errors
here are `404 package_not_found` (catalog miss), `400/409` transport and
idempotency errors, and `500 internal_error`. Re-reading the package
inspection endpoint shows the persisted state and last error.

### Providers

Providers describe model endpoints. Secrets are stored separately and are
never returned; reads include a display-only `apiKeyMask` (`••••` plus the
last four characters, or `••••` alone when the key is at most four
characters).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/providers` | Paginated provider views |
| POST | `/api/v1/providers` | Create `{provider, secret?}` |
| GET | `/api/v1/providers/:providerId` | Read one view |
| PUT | `/api/v1/providers/:providerId` | Update with `{revision, provider, secret?}` |
| DELETE | `/api/v1/providers/:providerId?revision=N` | Delete if unused |
| POST | `/api/v1/providers/:providerId/check` | Bounded connectivity check `{model}` |

Provider drafts contain `providerId`, `kind`, `baseUrl`, optional
`reasoningEffort`, and non-secret `extraHeaders`. Credential-bearing headers
(`authorization`, `x-api-key`, token/secret/credential names) are rejected in
`extraHeaders` to prevent secret echo. Create errors are `400 invalid_input`
and `409 already_exists`; update uses `400 invalid_input`, `409
revision_conflict` for a stale revision, and `404 not_found` when the
provider does not exist. `GET`/`DELETE` return `404 provider_not_found` for an
absent provider.

`DELETE /providers/:providerId` requires `Idempotency-Key`; the optional
`?revision=N` is a CAS guard when supplied. Deletion is refused while a
Profile references the provider (`409 provider_in_use`).

`POST /providers/:providerId/check` requires `{model}`. Missing provider is
`404 provider_not_found`; a missing/invalid model (or missing required
credential for the provider kind) is `400 invalid_input`. Provider/network/
auth failures of the check itself are a successful HTTP `200` with
`{ok:false, latencyMs, code, message, retryable?}`; clients must inspect
`ok`, not the HTTP status. On success it returns `{ok:true, latencyMs,
finishReason, usage?}`: measured latency plus the provider-reported usage
fields unchanged for cache verification. It never widens the stored
credential.

### Profiles

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/profiles` | Paginated Profile views (`hasApiKey` boolean) |
| POST | `/api/v1/profiles` | Create `{profile, secret?}` |
| GET | `/api/v1/profiles/:profileId` | Read one view |
| PUT | `/api/v1/profiles/:profileId` | Update `{revision, profile, secret?}` |
| DELETE | `/api/v1/profiles/:profileId?revision=N` | Delete if unreferenced |

Create/update validate the secret before mutating state. A failed secret write
rolls back (new Profile removed; update restores/clears the previous secret).
Secrets are written atomically with mode 0600. Errors: `400 invalid_input`,
`409 already_exists` on create, `409 revision_conflict` on a stale supplied
revision, `409 profile_in_use` while a Session spec or non-closed state
references the Profile, and `404 profile_not_found` for `GET`/`DELETE`. A
`PUT` for an absent Profile returns `404 not_found`. `DELETE` accepts an
optional `?revision=N` CAS guard; when omitted, deletion is not
revision-guarded.

### Sessions

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/sessions` | Paginated Session states |
| POST | `/api/v1/sessions` | Create `{session: SessionSpec}` |
| GET | `/api/v1/sessions/:sessionKey` | State, spec, Driver status, counters, limits |
| PUT | `/api/v1/sessions/:sessionKey` | Edit a non-live Session `{revision?, session: {connection?, brief?, limits?, grants?, driver?, debug?}}` |
| DELETE | `/api/v1/sessions/:sessionKey` | Delete a non-live Session and its private data |
| GET | `/api/v1/sessions/:sessionKey/llm-traces` | List recorded LLM debug calls (`limit` 1–200) |
| GET | `/api/v1/sessions/:sessionKey/llm-traces/:callId` | Read one call's exact input/output on demand |
| POST | `/api/v1/sessions/:sessionKey/start` | Start runtime and Driver |
| POST | `/api/v1/sessions/:sessionKey/pause` | Pause; body `{interrupt?: boolean}` |
| POST | `/api/v1/sessions/:sessionKey/resume` | Resume |
| POST | `/api/v1/sessions/:sessionKey/stop` | Stop and release the runtime |
| POST | `/api/v1/sessions/:sessionKey/messages` | Operator input `{content}` |
| POST | `/api/v1/sessions/:sessionKey/next-mode` | Set next Run mode `{mode:"fast"\|"deliberate", reason?}` |
| POST | `/api/v1/sessions/:sessionKey/interrupt` | Interrupt the active Run `{reason?}` |
| GET | `/api/v1/sessions/:sessionKey/runs` | Paginated Run facts and triggers |
| GET | `/api/v1/sessions/:sessionKey/runs/:runId` | Run, bounded transcript, context snapshot |
| GET | `/api/v1/sessions/:sessionKey/executions` | Execution refs with journal entries |
| GET | `/api/v1/sessions/:sessionKey/world` | Current normalized world view |
| GET | `/api/v1/sessions/:sessionKey/skills` | Authorized skill summaries and releases |
| GET | `/api/v1/sessions/:sessionKey/skill-activity` | Persisted `skill__author` jobs, `skill__manage`/`skill__author` calls, and learning triggers |
| GET | `/api/v1/sessions/:sessionKey/skill-metrics` | Per-Session Skill invocation and failure-rate metrics (`scope=all\|current`, optional `runId`, `failureLimit` 1–500) |
| GET | `/api/v1/sessions/:sessionKey/workspace` | Read-only Workspace partition |
| GET | `/api/v1/sessions/:sessionKey/reflexes` | Paginated standing orders |

Session creation takes the F3 `SessionSpec` (`sessionKey`, `profileId`,
`profileRevision`, `packageId`, `connection`, `worldKey`, `limits`, `grants`,
`driver`). Create returns `201` with the state; duplicate keys are
`409 already_exists`; a missing Profile is `404 profile_not_found`; a package
not enabled for the deployment is `409 package_not_enabled`; an invalid
connection is `400 connection_invalid`; invalid or stale spec fields are
`400 invalid_input` / `409 profile_revision_mismatch` as reported by F3.
Session creation does not emit `invalid_transition`; lifecycle actions do.
`GET /sessions/:sessionKey` returns `{state, spec, driver, mode, counters,
limits}` (`mode` is the runtime's current reasoning mode; spec secrets are
redacted). All Session endpoints return `404 session_not_found` when absent.
Lifecycle actions serialize per Session; start/resume also start the Driver
and roll back on failure. Pause is service-first so it owns the
wait-or-interrupt decision. Lifecycle errors include `409 invalid_phase`,
`409 invalid_transition`, `409 session_not_live`, and `409 run_active` when a
pause cannot wait for the active Run.

Editing a Session (`PUT`) is allowed only while it is `created`, `failed` or
`stopped`. `profileId`, `packageId` and `worldKey` are immutable; they may be
resent with their current values but any other value is
`400 invalid_configuration`, and unknown fields are `400 invalid_input`. The
latest Profile revision is adopted, so an operator persona/model edit applies
on the next start without recreating the Session. `brief`, `limits`, `grants`
and `driver` may change; each supplied object replaces the persisted one
wholesale (clients that edit one field should resend the merged object), and
explicit `null` for a mutable field is rejected rather than treated as "keep". `connection` is
optional: omitting it keeps the persisted value (secret fields are never
echoed, so a client that only edits namespaces must not resend the mask). A supplied connection is validated
against the package schema and the trusted `worldIdentityFor` hook; a
connection that resolves to a different world is `400 connection_invalid`. A
Profile edit that changes `memoryScope` still requires a new Session. A
supplied `revision` that does not match the current spec (including a missing
spec) returns `409 revision_conflict`; without a supplied revision a missing
spec is `404 not_found`. A failed Session keeps its
`lastError` after an edit.

A Session spec may carry `debug.llmTrace: true` and/or `debug.skillMetrics: true` (both default off and are editable while non-live). When `debug.llmTrace` is enabled, the composition records each model call under `sessions/<sessionKey>/llm-traces/<callId>/input.json`, `output.json` and `meta.json`. When `debug.skillMetrics` is enabled, the composition records terminal, `unknown`, and rejected Skill invocations asynchronously under `sessions/<sessionKey>/skill-metrics/invocations.jsonl`. Both switches are local operator observability only and never change prompts, tool schemas, or gameplay. The trace and skill-metrics routes are read-only and work for stopped Sessions; `GET /sessions/:sessionKey/skill-metrics` accepts `?scope=all|current` (default `all`), optional non-empty `?runId=...`, and `?failureLimit=1..500` (`400 invalid_input` / `400 invalid_limit` otherwise) and sanitizes operator-facing error strings. Deleting a Session removes both directories with `sessions/<sessionKey>`.

Deleting a Session (`DELETE`, requires `Idempotency-Key`) is allowed only
while it is `created`, `failed` or `stopped`. It removes the Session state,
spec, workspace and, when the package is still in the catalog, the
adapter-private directory. The adapter directory follows the configured Host
layout (`hostDataDirFor`) and defaults to `adapters/<adapterId>/<key>`; the
Session workspace lives under `sessions/<key>`. A deployment that injects a
custom `workspaceStoreFor` owns cleanup of that store. An orphaned adapter
directory whose package left the catalog is left for the operator. The audit log and
long-term memory are retained. The operation is irreversible; the console asks
for confirmation before sending it. Response: `{removed:true}`.

`messages` requires a running Session with no active Run; it enqueues a
`user_input` Run annotated `[operator_message] ...` and returns `202
{accepted:true, trigger:"user_input"}`. The Run result is read from `/runs` or
SSE, not from this response. Errors: `409 invalid_phase`, `409 run_active`,
`409 session_not_live`.

`start` accepts a Session in `created`, `failed` or `stopped`. Starting a
`failed`/`stopped` Session reuses its spec, world and memory partition but
creates a fresh core Session; the transcript, Workspace and Run list of the
closed core Session are not resumed, and a delivered operator brief is not
injected again. Old Runs remain in storage but are not listed for the
restarted Session.
`restore` still does not revive `failed` Sessions.

`start` and `resume` return after the runtime exists, the committed
`session.state`/`adapter.health` facts are published, and the Driver has
observed an active Run (for start, the opening Run), decided not to run, or
reached its 2-second readiness bound. The response is a start receipt, not proof that the
opening Run finished; completion is read from `/runs` or SSE. A Session whose
runtime cannot expose its observer fails the action instead of returning an
unobservable success.

A terminal L4 execution makes the Driver start one bounded Run so the Agent can
read the result and settle the terminal notice: `execution:completed` uses the
`execution_completed` trigger, `execution:failed` uses `execution_failed`, and
`execution:cancelled` uses a scheduled `execution_cancelled` trigger plus the
factual signal (a cancellation is not reported as a failure). The control plane
never cancels or resolves the execution on the Agent's behalf.

`next-mode` affects only the next Run and errors with `400 invalid_input`
(mode must be `fast`/`deliberate`), `409 session_not_live`, or `404
session_not_found`. `interrupt` requires an active Run (`409 no_active_run`,
plus `409 session_not_live`/`404 session_not_found`) and interrupts that Run.
It does not cancel a skill execution already in flight; cancelling skills is
an Agent decision, not a control-plane action. Neither endpoint chooses a
goal or changes the Agent's strategy.

Read-only views never execute skills, write the Workspace, or drive the Agent.
`runs` includes a `usage` object; token/cache usage is available per model
call through SSE `model.call`. A Session without a core runtime returns empty
`runs`/`executions` lists. `runs/:runId` returns the same enriched Run view
as the list (`trigger` and the `usage` availability marker included),
`transcriptScope` (`run` or `session_recent`), and explicitly marks
unavailable context traces rather than fabricating them. `world` returns
`404 package_not_found` if the Session's package left the catalog; each item's
`property` is `{namespace,name}`; the view comes from the local world store
(not adapter health), and store
failures surface as the server's mapped 500/503 domain errors. `skills` is empty
without granted namespaces. `world`, `skills`, and `workspace` return the
adapter/registry/store facts with no write path.

Unknown fields in domain objects follow F3 validation and return `400
invalid_input` / `422`; unsupported query values return `400 invalid_input`
or `400 invalid_limit`.

### Audit (read-only)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/audit` | Paginated redacted operator audit entries |

`GET /api/v1/audit?limit=<1..200>&cursor=<offset:N>&order=<asc|desc>`
returns `{"items":[...],"skipped":N,"nextCursor"?}`. `order` defaults to
`desc` (newest first); `asc` follows append order. Cursors are offsets in the
selected order. Entries are the JSONL records already written by the audit
pipeline; secrets were redacted at write time. `skipped` counts malformed lines
in the whole log. Reading never writes an audit entry and never re-reads
request bodies. Invalid limits return `400 invalid_limit`; an invalid cursor
returns `400 invalid_cursor`; an unknown `order` returns `400 invalid_input`.
The route exists only when the control plane was constructed with an audit log
(the `serve` CLI always does).

### Endpoint error summary

All endpoints can additionally return `401 unauthorized`, `404 not_found`
(unknown route), `405 method_not_allowed`, and the body/idempotency errors
above. Route-specific codes:

| Endpoint | Additional errors |
|---|---|
| `GET /health` | `403 host_not_allowed` (auth disabled, non-local Host) |
| `GET /adapters`, `/adapters/:id`, `/adapters/:id/plan`, `/adapters/:id/connection-schema` | `404 package_not_found` (except the list) |
| `POST /adapters/:id/{install,enable,disable,uninstall,retry}` | `404 package_not_found`; lifecycle failures are asynchronous (`package.lifecycle`, inspection, audit), not HTTP errors |
| `GET/POST /providers`, `GET/PUT/DELETE /providers/:id`, `POST /providers/:id/check` | `400 invalid_input`, `409 already_exists` (create), `404 provider_not_found` (`GET`/`DELETE`/check), `404 not_found` (`PUT`), `409 revision_conflict` (supplied stale revision), `409 provider_in_use` (delete); check failures are `200 {ok:false,...}`, not HTTP errors |
| `GET/POST /profiles`, `GET/PUT/DELETE /profiles/:id` | `400 invalid_input`, `409 already_exists` (create), `404 profile_not_found` (`GET`/`DELETE`), `404 not_found` (`PUT`), `409 revision_conflict`, `409 profile_in_use` (delete) |
| `GET /sessions`, `POST /sessions`, `GET /sessions/:key` | `400 invalid_input`, `400 connection_invalid`, `404 profile_not_found`/`package_not_found`, `409 already_exists`, `409 package_not_enabled`, `409 profile_revision_mismatch` |
| `GET /sessions/:key/llm-traces` | `400 invalid_limit`, `404 session_not_found` |
| `GET /sessions/:key/llm-traces/:callId` | `400 invalid_input`, `404 session_not_found`/`not_found` |
| `GET /sessions/:key/skill-metrics` | `400 invalid_input` (`scope`, `runId`), `400 invalid_limit` (`failureLimit`), `404 session_not_found` |
| `PUT /sessions/:key` | `400 invalid_body`, `400 invalid_input`, `400 invalid_configuration`, `400 connection_invalid`, `404 session_not_found`/`not_found` (missing spec)/`profile_not_found`/`package_not_found`, `409 invalid_phase`, `409 package_not_enabled`, `409 revision_conflict` |
| `DELETE /sessions/:key` | `400 invalid_configuration`, `404 session_not_found`, `409 invalid_phase`; an already-absent Session is `404`, not a silent success |
| `POST /sessions/:key/{start,pause,resume,stop}` | `404 session_not_found`, `409 invalid_phase`, `409 invalid_transition`, `409 session_not_live`, `409 run_active`; start/resume runtime assembly also `404 package_not_found`, `409 package_not_enabled`, `400 connection_invalid`, `500 activation_failed` |
| `POST /sessions/:key/messages` | `404 session_not_found`, `409 invalid_phase`, `409 run_active`, `409 session_not_live`, `400 invalid_input` |
| `POST /sessions/:key/next-mode` | `404 session_not_found`, `400 invalid_input`, `409 session_not_live` |
| `POST /sessions/:key/interrupt` | `404 session_not_found`, `409 no_active_run`, `409 session_not_live` |
| `GET /sessions/:key/runs`, `/executions`, `/skills`, `/reflexes` | `404 session_not_found`, `400 invalid_limit` (paginated) |
| `GET /sessions/:key/runs/:runId`, `/workspace` | `404 session_not_found`; run detail also `404 not_found` for an unknown Run; neither paginates |
| `GET /sessions/:key/world` | `404 session_not_found`, `404 package_not_found`; local world-store failures map to 500/503 domain errors |
| `GET /audit` | `400 invalid_limit`, `400 invalid_cursor`, `400 invalid_input` (order) |
| `POST /stream-ticket` | `400 invalid_input`, `404 session_not_found` |
| `GET /stream` | `401 invalid_ticket`, `403 stream_scope_denied`, `400 invalid_cursor`, `429 too_many_streams` |

## 4. SSE projection

### Ticket exchange

`POST /api/v1/stream-ticket` (bearer auth, requires `Idempotency-Key`)
returns:

```json
{"ticket":"...","expiresAt":1730000000000,"sessions":["s1","s2"]}
```

An optional `{"sessions":["s1","s2"]}` body (at most 20 keys) restricts the
ticket scope and verifies each Session exists (`404 session_not_found`;
`400 invalid_input` for a non-array/oversized list). Without a body the
ticket's `sessions` is `[]`: the stream receives deployment-global events
(`package.lifecycle`, `gate.state`) but no Session events. Global events are
included for every ticket, including Session-scoped tickets; the global scope
cannot be requested as a Session key. Tickets are 192-bit, single-use,
expire after 30 seconds, and at most 1000 are retained. Requesting a ticket
for a Session does not attach an observer.

`GET /api/v1/stream?ticket=...&sessions=s1,s2` opens the stream. The ticket
replaces the bearer header for this route only. `sessions` may repeat or be
comma-separated and must be a subset of the ticket (`403
stream_scope_denied`). Without `sessions`, the ticket's own scope is used.
`Last-Event-ID: <id>` (or `?since=<id>`) replays retained events; a non-integer
value returns `400 invalid_cursor`.

The stream is `text/event-stream`; frames are:

```
id: 42
event: run.finished
data: {"runId":"...","status":"completed",...}

: keepalive
```

`id` is monotonic. The frame carries only `id`, `event`, and `data`; the
Session key is not repeated in the frame, so use one stream per Session or
correlate `runId`/`executionId` through REST when a ticket covers multiple
Sessions. A keepalive comment is sent every 15 seconds. Each Session (and the
global scope) has a 2000-event ring buffer. When an in-scope event was
evicted, a `gap` frame with the current `id` is sent:

```
id: 99
event: gap
data: {"since":42,"reason":"buffer_overflow"}
```

After a gap the client must reconcile through REST. Limits: 64 concurrent
streams (`429 too_many_streams`); a client more than 1 MB behind is
disconnected; a destroyed socket unsubscribes immediately. The stream carries
no credentials, prompts, or raw game batches.

The response headers are flushed as soon as the stream is accepted; a quiet
stream does not wait for the first keepalive comment. An observer subscription
is attached before the opening Run, and the runtime's retained observer
history is replayed once on attach (deduplicated by its monotonic sequence).
This makes the first Run's `world.ingest`, `context.built`, `model.call`, and
execution facts visible to a client that subscribed before `start`.

SessionObserver-based events carry the correlation labels already present on
the core hook envelope when they exist: `eventId`, `runId`, `turnId`, and
`operationId`. The labels are copied unchanged; an absent label stays absent
and is never inferred from time or from the latest Run. For a model call,
`operationId` is the same model-call id that `context.built` reports as
`modelCallId`, so a before/after pair can be matched exactly.

### Event types and payloads

| `event` | Source | Data |
|---|---|---|
| `session.state` | Session actions/poller | `{sessionKey, phase, change}` |
| `run.started` | Run fact poller | `{runId, turnId, trigger, reasoningMode, modeDecisionSource, startedAt}`; `trigger` is summarized (`{type:"scheduled", reason}`, `{type:"user_input", annotation:"operator_message"}`, etc.) |
| `run.finished` | Run fact poller | `{runId, status, modelCallCount, toolCallCount, durationMs, failure}`; `failure` is `null` or `{code?, message}` with a sanitized message |
| `model.call` | SessionObserver | `{phase:"before"\|"after", ...hookPayload, eventId?, runId?, turnId?, operationId?, ttftMs:null}`; before: `{model, messageCount, toolCount, maxOutputTokens}`; after: `{model, durationMs, outcome}` (`outcome.value` has `finishReason`/provider `usage`) |
| `model.output` | Run fact poller | `{runId, content?, toolCalls:[{id,name}]}` for terminal Runs only |
| `context.built` | SessionObserver | `{modelCallId, durationMs, outcome, eventId?, runId?, turnId?, operationId?, perSourceTrace:null}`; `outcome.value` has `selectedEntryCount`, `documentRefCount`, optional `estimatedInputTokens`, cache-prefix estimate/break fields, `truncated` |
| `tool.batch` | SessionObserver | before: `{phase:"before", callCount, toolNames, argumentSummaries:null}`; after: `{phase:"after", callCount, durationMs, statusCounts, argumentSummaries:null}`; correlation labels are included when present |
| `event.decision` | SessionObserver | `{eventCount, eventIds, handling, urgency, wakeup, deferred}` plus correlation labels when present |
| `execution.progress` | SessionObserver | `execution:*` observer payload including `executionId` (sequence/status/evidence/effects as provided); no additional facts are synthesized |
| `execution.result` | SessionObserver | terminal `execution:*` observer payload (result status/evidence/effects as provided) |
| `world.ingest` | SessionObserver | one shape for every variant: `{revision, accepted, duplicate, late, rejected, failed, conflicts, issueCodes}`; counts come from the ingested batch's `WorldIngestionResult.results`. A rejected/failed batch carries the same fields with its one item counted and an optional `reason` or sanitized `error`; `revision` is `null` when the batch did not produce one |
| `driver.tick` | Run fact poller | `{type:"scheduled", reason}`; emitted only for Runs triggered by a scheduled wakeup, not for heartbeat-only ticks |
| `package.lifecycle` | Operation registry | `{operationId, kind, packageId, actor, status, startedAt, finishedAt, error, result}`; `result` is `{ok, code, step}` or `null` |
| `gate.state` | Admission gate | `{state, activeRuns}` |
| `adapter.health` | Adapter host | `{state, since, detail?}` |
| `skill.lifecycle` | F3a skill lifecycle | `{observationId, source, operation, ref, objectId, recordedAt, status, mutationId?, executionId?}` plus correlation labels when present |
| `session.supervision` | Session supervisor | `{sessionKey, event, status, detail?}` where `event` is `armed\|disarmed\|degraded\|backoff_scheduled\|recovering\|reconnected\|restarted\|recovery_failed\|stable_reset\|exhausted\|non_retryable` and `status` is `{enabled, state, attempt, maxAttempts, nextRetryAt, lastFailure, lastRecoveryAt, totalRecoveries, nonRetryable?}` |
| `gap` | Stream | `{since, reason:"buffer_overflow"}` |

All events are observations of committed facts or bounded hook projections;
they never carry a strategy selected by the control plane. Full prompts and
secrets are never included.

## 5. Recovery, shutdown, and supervision

- On start, each Session whose last phase was `running`, `degraded`, or
  `recovering` is persisted as `recovering`, restored, and then saved as
  `running`; the offline interval is recorded with real timestamps. Paused
  Sessions stay paused. Failures are reported per Session.
- Process shutdown: the HTTP listener stops accepting and drains in-flight
  responses for up to 5 seconds (then destroys long-lived connections);
  `app.close()` then closes the admission gate (no new Runs), waits for active
  Runs/drivers and async operations within the documented bounds, closes
  Sessions, closes stores, and finally the CLI flushes the audit log.
- On Windows, `SIGTERM`/console close terminates the process
  (TerminateProcess) and does not run the graceful shutdown handler; treat
  Windows stops as crash recovery and rely on the stale-lock startup path.
  The supervisor's SIGKILL escalation applies only where real signals are
  delivered.
- `ludens supervise` and `ludens daemon <start|stop|restart|status>`:
  - `ludens supervise` runs a foreground supervisor with IPC lifecycle messages (`ready`, `startup_error`, `fatal_crash`, and cross-platform `shutdown`), heartbeat stall detection, exponential backoff (`1s -> 30s`, reset after `60s` stable uptime), and a sliding-window crash-loop circuit breaker (default `maxRestarts: 10` within `300s`). Non-retryable startup errors (config errors, live deployment lock conflict, invalid catalog, `EADDRINUSE`) stop the supervisor without crash-looping.
  - `ludens daemon start|stop|restart|status` launches `ludens supervise` detached with size-rotated logs under `<data>/deployment/logs/ludens.log`, persists `<data>/deployment/daemon.json`, and exposes a local control channel (UNIX socket on POSIX, named pipe on Windows) for graceful stop/restart.
  - Uncaught exceptions and unhandled rejections in `ludens serve` synchronously write `<data>/deployment/last-crash.json`, notify the supervisor via IPC, run bounded cleanup, and exit with status `70`.
  - `GET /api/v1/health` optionally includes a read-only `supervision` summary when supervised or when a crash record is present.
- Per-Session supervision (`SessionSpec.supervision`, default disabled, editable while non-live via `PUT /api/v1/sessions/:sessionKey`):
  - Live Sessions undergo passive `checkHealth()` polling so adapter disconnects truthfully enter `degraded`.
  - When `supervision.enabled === true`, the Session supervisor recovers from adapter disconnects and retryable runtime errors with exponential backoff (`initialBackoffSeconds`..`maxBackoffSeconds`), stability reset (`stableResetSeconds`), and `maxAttempts` exhaustion:
    1. Stage 1: in-place `host.reconnect()` when supported by the adapter.
    2. Stage 2: runtime rebuild preserving `coreSessionId` and recording real `offlineIntervals` (`gameStateChange: "unknown"`).
    3. Stage 3: cold restart when no `coreSessionId` exists or the prior core Session cannot be restored.
  - Non-retryable configuration/permission errors abort immediately without retry. Explicit operator `stop`, `pause`, and `delete` immediately disarm supervision. Gameplay failures never trigger Session restarts. Recovery transitions are emitted on SSE (`session.supervision`) and audited with `actor: "system:supervisor"`.
- `scripts/supervise.mjs [--heartbeat <file>] [--stall-seconds 30]
  [--shutdown-grace-seconds 90] -- <command>`: restarts on crash, signal
  exit, exit code 75, and missing/stale heartbeat, with 1s→30s exponential
  backoff (reset after 60s stable). SIGINT/SIGTERM forward SIGTERM, then
  SIGKILL after the grace period (default 90s). The bounded pre-close budget
  is 5s HTTP drain + 30s gate + up to 30s per-Session Driver stop + 10s
  operations (about 75s). `sessions.close()` and `stores.close()` that follow
  are not time-bounded, so an extreme shutdown can exceed the 90s grace and
  be escalated; the stale lock is reclaimed on the next start. Exit 0 from
  the child stops
  the supervisor. The supervisor distinguishes its own restart-triggered
  SIGTERM from an operator shutdown, so the CLI's graceful exit 0 still
  causes a restart when the heartbeat stalled.

## 6. Further operational notes

- Session keys and package IDs appear in paths; the router rejects invalid
  path encodings (`400 invalid_path`) and unknown routes (`404 not_found`,
  `405 method_not_allowed` with `Allow`).
- All state changes are audited; replay responses are audited as replays.
- Provider checks and model calls can incur external API cost. Costs are
  caused by operator-requested provider checks, Sessions/operator messages,
  and the running Agent; the control plane itself does not initiate gameplay
  actions.
- CORS is off by default; the console is expected to be served same-origin.
- Local trust model: state, spec, and provider-secret files are stored with
  local filesystem permissions (0600 for secrets) but are not integrity
  checked. Tampering can cause the Agent/adapter to act on altered data
  during recovery; `--no-recover` avoids automatic restore. Audit files and
  the catalog file are trusted operator inputs.
- The deployment is single-process in v1. Remote access, TLS, and multi-user
  authorization are not part of this API.

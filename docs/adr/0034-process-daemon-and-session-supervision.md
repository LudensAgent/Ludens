# ADR 0034: Process Daemon Supervision and Per-Session Auto-Recovery

- Status: Accepted
- Date: 2026-11-25

## Context

Ludens runs long-lived autonomous Sessions hosted by `ludens serve`. Previously:

1. Process supervision relied on a minimal external script (`scripts/supervise.mjs`) without first-class CLI lifecycle management (`start`/`stop`/`restart`/`status`), crash-loop circuit breaking, non-retryable startup classification, structured fatal crash recording, or cross-platform (especially Windows) graceful shutdown.
2. `SessionService.checkHealth()` existed in `@ludens/composition`, and adapters such as `@ludens/minecraft-adapter` and `@ludens/gridworld-adapter` implemented `reconnect()`, but no production watchdog called `checkHealth()`, `GameAdapterHost` did not expose an optional `reconnect?()` contract, and Sessions had no opt-in automatic reconnect/restart policy after adapter drops or transient runtime failures.

## Decision

### 1. Process-Level Supervision (`@ludens/control-plane/daemon` & `cli.ts`)

- Add `ludens supervise` (foreground) and `ludens daemon start|stop|restart|status` (detached background with rotating logs under `<data>/deployment/logs/ludens.log`).
- Keep `scripts/supervise.mjs` and standalone `ludens serve` exit codes (`0` / `1` / `75`) backward-compatible.
- Add structured IPC between supervisor and `ludens serve` child:
  - Child → Supervisor: `ready`, `startup_error` (`retryable: false` for config/lock/catalog/port errors so the supervisor stops cleanly instead of crash-looping), and `fatal_crash`.
  - Supervisor → Child: `shutdown` (`{ type: "shutdown", exitCode }`) so graceful shutdown runs even on Windows where `SIGTERM` terminates immediately.
- Add `uncaughtException` and `unhandledRejection` handlers in `cli.ts` that synchronously write `<data>/deployment/last-crash.json`, notify the supervisor via IPC, run bounded cleanup, and exit with code `70` (`EXIT_FATAL_CRASH`).
- Add a sliding-window crash-loop circuit breaker (`maxRestarts` within `restartWindowSeconds`, reset after `stableUptimeMs`) and a cross-platform local control channel (UNIX domain socket on POSIX, named pipe on Windows) for `daemon stop/restart/status`.
- Expose optional read-only `supervision` summary in `GET /api/v1/health`.

### 2. Per-Session Supervision (`@ludens/composition/session-supervisor` & `session-service.ts`)

- Add optional `supervision?: SessionSupervisionConfig` to `SessionSpec` (default **off**: `enabled: false`, `restartOnDriverLimit: false`), editable while non-live via `PUT /api/v1/sessions/:sessionKey`.
- Declare optional `reconnect?(): void | Promise<void>` on `GameAdapterHost`.
- Add `canReconnect()`, `reconnect()`, and `restartFromError()` primitives on `SessionService` while preserving existing `restore()` semantics (which does not revive ordinary `failed` Sessions).
- Introduce `createSessionSupervisor()` sharing the control plane's per-Session serialization lock (`serializeSession`) with `session-routes.ts`:
  - Passively runs `checkHealth()` on live Sessions so `running -> degraded` transitions are truthfully observed even when auto-restart is disabled.
  - When `supervision.enabled === true`, performs staged recovery with exponential backoff and stability reset:
    1. Stage 1: in-place `service.reconnect()` when the adapter host supports it.
    2. Stage 2: `service.restartFromError({ preserveCoreSession: true })` to rebuild the runtime on the same `coreSessionId` while recording `offlineIntervals` and emitting `session_not_observing` (`gameStateChange: "unknown"`).
    3. Stage 3: cold restart (`preserveCoreSession: false`) only when no `coreSessionId` exists or the prior core Session cannot be restored.
  - Immediately aborts on non-retryable configuration/permission errors (`non_retryable` / `exhausted`).
  - Immediately disarms on operator `stop`, `pause`, or `delete` (monotonic generation guard prevents in-flight recovery races).
  - Never triggers on gameplay failures (deaths, failed Skills, or unmet goals); records automatic recovery actions in SSE (`session.supervision`) and audit log under `actor: "system:supervisor"`.

## Alternatives Considered

- **Live `PATCH /sessions/:key/supervision` endpoint**: Deferred to keep Session spec mutation strictly consistent with the existing non-live `PUT` contract.
- **Reviving `failed` Sessions inside `SessionService.restore()`**: Rejected because it would alter existing startup-recovery contracts; supervision explicitly owns opt-in retry after transient errors.
- **External process managers only (systemd/PM2)**: Rejected because Windows local deployments need a zero-dependency built-in daemon with graceful IPC shutdown.

## Consequences

- Operators can run Ludens as a self-healing daemon (`ludens daemon start`) and opt individual Sessions into automatic reconnect/restart without losing Workspace continuity on transient disconnects.
- Offline gaps remain accurately recorded with `gameStateChange: "unknown"`, and Agent autonomy boundaries remain intact.

## Validation

- Unit and integration tests in `packages/composition/test/session-supervisor.test.ts`, `packages/control-plane/test/daemon.test.ts`, and `packages/control-plane/test/session-supervision.test.ts`.
- Full workspace typecheck and test suite execution across modified packages.

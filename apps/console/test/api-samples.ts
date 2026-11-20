/** Minimal valid payloads used by the REST boundary tests. */

export const healthSample = {
  status: "ok",
  version: "0.1.0",
  uptimeMs: 1,
  sessions: [],
};

export const operationSample = { operationId: "op-1", status: "running" };

export const providerSample = {
  providerId: "local",
  kind: "openai-compatible",
  baseUrl: "http://127.0.0.1:8011/v1",
  createdAt: "2026-11-20T00:00:00.000Z",
  revision: 1,
  hasApiKey: true,
  apiKeyMask: "••••test",
};

export const profileSample = {
  profileId: "alpha",
  displayName: "Alpha",
  persona: "Calm.",
  models: {
    provider: { providerId: "local" },
    fast: "fast-model",
    deliberate: "deep-model",
  },
  memoryScope: "per_world",
  createdAt: "2026-11-20T00:00:00.000Z",
  revision: 1,
  hasApiKey: false,
};

export const sessionStateSample = {
  sessionKey: "alpha",
  phase: "created",
  profileId: "alpha",
  profileRevision: 1,
  packageId: "ludens.gridworld",
  worldKey: "world",
  memoryPartition: { kind: "world", profileId: "alpha", worldKey: "world" },
  world: { worldKey: "world", worldId: "world", generation: "default" },
  createdAt: 1,
  updatedAt: 1,
  pausedIntervals: [],
  offlineIntervals: [],
  briefDelivered: false,
};

export const sessionSpecSample = {
  sessionKey: "alpha",
  profileId: "alpha",
  profileRevision: 1,
  packageId: "ludens.gridworld",
  connection: { seed: 1 },
  worldKey: "world",
  limits: { maxRunsPerHour: 120 },
  grants: { allowedNamespaces: ["gridworld"] },
  driver: { idleHeartbeatSeconds: 0 },
  memoryPartition: { kind: "world", profileId: "alpha", worldKey: "world" },
  createdAt: "2026-11-20T00:00:00.000Z",
  revision: 1,
};

export const sessionDetailSample = {
  state: sessionStateSample,
  spec: sessionSpecSample,
  driver: {
    active: false,
    limited: false,
    lastRunEndedAt: null,
    pendingMissedWakeups: 0,
    runsThisWindow: 0,
    lastError: null,
  },
  mode: null,
  counters: { runsThisWindow: 0, activeRun: null, openExecutions: 0 },
  limits: { maxRunsPerHour: 120, maxTokensPerHour: null, maxCostPerDay: null },
};

export const llmTraceSummarySample = {
  callId: "mcall_1",
  at: "2026-11-21T00:00:00.000Z",
  atMs: 1,
  model: "fast-model",
  messageCount: 2,
  toolCount: 1,
  maxOutputTokens: 256,
  durationMs: 12,
  status: "success",
  runId: "run-1",
  turnId: "turn-1",
};

export const llmTraceDetailSample = {
  summary: llmTraceSummarySample,
  input: {
    requestId: "mcall_1",
    model: "fast-model",
    messages: [
      { role: "system", content: "You are Curio." },
      { role: "user", content: "Look around and decide." },
    ],
    tools: [{ name: "resource__query", description: "query", parameters: {} }],
    maxOutputTokens: 256,
  },
  output: {
    content: "I will check the world state first.",
    reasoningContent: "The player is idle; inspect position before moving.",
    toolCalls: [
      {
        id: "call-1",
        name: "resource__query",
        arguments: { source: "worldState", query: "position" },
      },
    ],
    finishReason: "tool_calls",
  },
};

export const runSample = {
  id: "run-1",
  turnId: "turn-1",
  reasoningMode: "fast",
  status: "completed",
  modelCallCount: 1,
  toolCallCount: 0,
  createdAt: 1,
  usage: { available: false, reason: "not projected" },
  trigger: { type: "scheduled", reason: "first_run" },
};

export const runDetailSample = {
  run: runSample,
  transcript: [],
  transcriptScope: "run",
  contextSnapshot: null,
  contextTrace: { available: false, reason: "not projected" },
};

export const packageDetailSample = {
  packageId: "ludens.gridworld",
  record: null,
  catalog: null,
  plan: {
    ok: false,
    code: "manifest_invalid",
    step: "precheck",
    reason: "sample",
  },
  registrations: [],
  affectedDerivedSkills: null,
};

export const worldSample = {
  worldId: "world",
  generation: "default",
  revision: "r1",
  items: [],
  summary: "",
};

export function sampleBodyFor(url: string, method: string): unknown {
  const path = url.split("?", 2)[0] ?? "";
  if (path.endsWith("/api/v1/health")) return healthSample;
  if (path.endsWith("/stream-ticket")) {
    return { ticket: "ticket", expiresAt: 1, sessions: [] };
  }
  if (path.endsWith("/connection-schema")) {
    return {
      packageId: "ludens.gridworld",
      adapterId: "gridworld",
      schema: { type: "object" },
      secretFields: [],
    };
  }
  if (path.endsWith("/plan")) {
    return { plan: packageDetailSample.plan };
  }
  if (path.endsWith("/providers/local/check")) {
    return { ok: true, latencyMs: 1, finishReason: "stop" };
  }
  if (path.endsWith("/messages")) {
    return { accepted: true, trigger: "user_input" };
  }
  if (path.endsWith("/next-mode")) return { mode: "fast" };
  if (path.endsWith("/interrupt")) {
    return { interrupted: true, runId: "run-1" };
  }
  if (
    path.endsWith("/install") ||
    path.endsWith("/enable") ||
    path.endsWith("/disable") ||
    path.endsWith("/uninstall") ||
    path.endsWith("/retry")
  ) {
    return operationSample;
  }
  if (path.endsWith("/providers") || path.includes("/providers/")) {
    if (method === "DELETE") return { removed: true };
    if (path.endsWith("/providers") && method === "GET") {
      return { items: [] };
    }
    return providerSample;
  }
  if (path.endsWith("/profiles") || path.includes("/profiles/")) {
    if (method === "DELETE") return { removed: true };
    if (path.endsWith("/profiles") && method === "GET") {
      return { items: [] };
    }
    return profileSample;
  }
  if (path.endsWith("/world")) return worldSample;
  if (path.endsWith("/workspace")) return { workspace: null };
  if (path.endsWith("/audit")) return { items: [] };
  if (/\/runs\/[^/]+$/.test(path)) return runDetailSample;
  if (path.endsWith("/runs")) return { items: [] };
  if (path.endsWith("/executions")) return { items: [] };
  if (path.endsWith("/skills")) return { items: [] };
  if (path.endsWith("/reflexes")) return { items: [] };
  if (/\/sessions\/[^/]+\/llm-traces$/.test(path)) {
    return { items: [llmTraceSummarySample] };
  }
  if (/\/sessions\/[^/]+\/llm-traces\/[^/]+$/.test(path)) {
    return llmTraceDetailSample;
  }
  if (path.endsWith("/sessions")) {
    return method === "GET" ? { items: [] } : sessionStateSample;
  }
  if (/\/sessions\/[^/]+$/.test(path)) {
    if (method === "PUT") return sessionStateSample;
    if (method === "DELETE") return { removed: true };
  }
  if (path.includes("/sessions/")) {
    if (/\/(start|pause|resume|stop)$/.test(path)) return sessionStateSample;
    if (path.split("/").length === 5) return sessionDetailSample;
  }
  if (path.endsWith("/adapters")) return { items: [] };
  if (path.includes("/adapters/")) return packageDetailSample;
  throw new Error(`no sample body for ${method} ${path}`);
}

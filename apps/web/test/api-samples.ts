/** Minimal valid payloads used by the REST boundary tests. */
import type {
  SessionBlueprintDetailView,
  SessionBlueprintsListView,
  SessionEvaluationView,
} from "@ludensagent/control-plane/api-types";

export const healthSample = {
  status: "ok",
  version: "0.1.0",
  uptimeMs: 1,
  sessions: [],
};

export const tokenUsageSettingsSample = {
  enabled: true,
  bucketMinutes: 60 as const,
};

export const tokenUsageQuerySample = {
  enabled: true,
  bucketMinutes: 60 as const,
  granularityMinutes: 60 as const,
  scope: "all" as const,
  totals: {
    callCount: 0,
    errorCount: 0,
    inputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalDurationMs: 0,
  },
  buckets: [],
  bySession: [],
  byModel: [],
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

const foundation = { x: -1, y: 64, z: 3 };
const step = { x: 0, y: 64, z: 3 };
const collar = { x: 0, y: 65, z: 3 };
const blueprintBounds = { min: foundation, max: collar };
const blueprintSummary = {
  blueprintId: "gate", revision: 3, title: "北门", note: "面朝庭院", status: "in_progress", statusReason: "地基已铺",
  bounds: blueprintBounds, totalCells: 3, solidCount: 2, emptyCount: 1,
  countsByExpect: { bricks: 1, oak_slab: 1, empty: 1 }, hasRoute: true, phaseCount: 2,
  designedBy: "architect", currentPhaseId: "base",
  matchedCells: 1, missingCells: 1, misplacedCells: 1, unobservedCells: 0, updatedAt: 17,
} as const;
const blueprintSession = { sessionKey: "alpha", profileId: "alpha", partition: "world" };

export const blueprintListSample = {
  ...blueprintSession,
  blueprints: [blueprintSummary, { ...blueprintSummary, blueprintId: "east arch", title: "东拱门", status: "planned" }],
  designJobs: [{
    jobId: "job-court", blueprintId: "courtyard", intent: "设计中庭", siteBounds: blueprintBounds,
    status: "failed", stage: "repairing", attemptsUsed: 2, startedAt: 10, updatedAt: 16, endedAt: 16,
    blueprintRevision: 1, errorCode: "invalid_site", errorMessage: "柱位冲突", errors: ["overlap"],
    warnings: ["保留通道"], disconnected: false, recoveryNote: "保留草案",
  }],
} satisfies SessionBlueprintsListView;

export const blueprintDetailSample = {
  ...blueprintSession,
  blueprint: {
    ...blueprintSummary,
    cells: [
      { ...foundation, expect: "bricks" },
      { ...step, expect: "oak_slab", properties: { type: "bottom", waterlogged: false, level: 2 } },
      { ...collar, expect: "empty" },
    ],
    route: {
      phases: [
        { phaseId: "base", title: "门基", cells: [foundation, step] },
        { phaseId: "p5_cleanup_scaffolding", title: "清拆脚手架", goal: "净空", dependsOn: ["base"],
          cells: [collar], suggestedVantage: { x: 2, y: 65, z: 4 }, note: "从外侧观察" },
      ],
      prerequisites: ["确认门向"], warnings: ["北侧有坑"], designedBy: "architect",
    },
    progress: {
      blueprintId: "gate", revision: 3, status: "in_progress", currentPhaseId: "base", lastReconciledAt: 15,
      totalCells: 3, matchedCells: 1, missingCells: 1, misplacedCells: 1, unobservedCells: 0, updatedAt: 17,
      phases: [
        { phaseId: "base", title: "门基", status: "in_progress", total: 2, matched: 1, missing: 1, misplaced: 0, unobserved: 0 },
        { phaseId: "p5_cleanup_scaffolding", title: "清拆脚手架", status: "pending", total: 1, matched: 0, missing: 0, misplaced: 1, unobserved: 0 },
      ],
      materialProgress: { bricks: { total: 1, matched: 1, remaining: 0 }, oak_slab: { total: 1, matched: 0, remaining: 1 } },
      observedCellStatuses: { "-1,64,3": "matched", "0,64,3": "missing", "0,65,3": "misplaced" },
    },
  },
} satisfies SessionBlueprintDetailView;

export const voxelSummarySample = {
  fileName: "alpha · spatial.sqlite",
  fileBytes: 4096,
  schemaVersion: 2,
  scopes: [
    {
      worldId: "world",
      dimension: "overworld",
      sections: 1,
      observedCells: 2,
      bounds: { minX: 0, maxX: 15, minY: 64, maxY: 79, minZ: 0, maxZ: 15 },
      suggestedCenter: { x: 8, y: 72, z: 8 },
      chunks: [{ cx: 0, cz: 0, sections: 1, observedCells: 2 }],
    },
  ],
};

export const voxelRegionSample = {
  query: {
    worldId: "world",
    dimension: "overworld",
    bounds: { minX: -16, maxX: 32, minY: 64, maxY: 79, minZ: -16, maxZ: 32 },
    limitPreset: "expanded" as const,
  },
  bounds: { minX: -16, maxX: 32, minY: 64, maxY: 79, minZ: -16, maxZ: 32 },
  cells: [
    {
      x: 1,
      y: 64,
      z: 2,
      state: "minecraft:stone",
      observedAt: 1_700_000_000_000,
      source: "vision",
      evidence: "seen",
      stateComplete: true,
      freshness: "FRESH",
      sessionId: "sess-1",
      traversed: false,
      modified: false,
      risk: false,
    },
  ],
  markers: [
    {
      id: "res-1",
      type: "resource" as const,
      kind: "ore",
      label: "iron_ore",
      worldId: "world",
      dimension: "overworld",
      pos: { x: 2, y: 64, z: 3 },
      locationKind: "exact" as const,
      observedAt: 1_700_000_000_000,
      source: "scan",
      gone: false,
      data: { id: "res-1", label: "iron_ore" },
    },
  ],
  pathHeatmap: [
    {
      bx: 0,
      by: 0,
      bz: 0,
      x: 1,
      y: 64,
      z: 2,
      outMask: 1 << 21,
      hits: 5,
      lastVisitedAt: 1_700_000_000_000,
      flags: 1,
    },
    {
      bx: 1,
      by: 0,
      bz: 0,
      x: 2,
      y: 64,
      z: 2,
      outMask: 1 << 4,
      hits: 3,
      lastVisitedAt: 1_700_000_000_000,
      flags: 0,
    },
  ],
  stats: {
    sections: 1,
    observedCells: 1,
    airCells: 0,
    solidCells: 1,
    staleCells: 0,
    latestObservedAt: 1_700_000_000_000,
  },
};

export const skillActivitySample = {
  authorJobs: [],
  manageCalls: [],
  learningTriggers: [],
};

export const affectStatusSample = {
  enabled: true as const,
  vector: {
    energy: 0.85,
    boredom: 0.25,
    frustration: 0.15,
    satisfaction: 0.5,
    curiosity: 0.7,
  },
  labels: ["curious"],
  summary: "curious (0.70)",
  stalled: false,
  reviewDue: false,
  stageOnlineMinutes: 12,
  stalledOnlineMinutes: 0,
  runsSinceLastProgress: 0,
};

export const agendaListSample = {
  items: [
    {
      id: "ag_1",
      text: "Explore the northern valley",
      kind: "goal" as const,
      horizon: "soon" as const,
      status: "active" as const,
      note: "Linked to current stage",
      workspaceId: "ws_1",
      attempts: 1,
      createdAt: 1_000,
      updatedAt: 2_000,
    },
    {
      id: "ag_2",
      text: "Check eastern cave entrance",
      kind: "question" as const,
      horizon: "later" as const,
      status: "open" as const,
      attempts: 0,
      createdAt: 1_500,
      updatedAt: 1_500,
    },
  ],
};

export const skillMetricsSample = {
  enabled: true,
  scope: "all" as const,
  runId: null,
  coreSessionId: "ses_1",
  totalRecorded: 4,
  summary: {
    total: 4,
    decided: 3,
    completed: 1,
    failed: 1,
    rejected: 1,
    unknown: 1,
    cancelled: 0,
    failureCount: 2,
    failureRate: 2 / 3,
  },
  runs: [
    {
      runId: "run-2",
      total: 2,
      decided: 1,
      completed: 0,
      failed: 0,
      rejected: 1,
      unknown: 1,
      cancelled: 0,
      failureCount: 1,
      failureRate: 1,
      firstAtMs: 2_000,
      lastAtMs: 2_500,
      failedSkills: ["gridworld.craft.table"],
    },
    {
      runId: "run-1",
      total: 2,
      decided: 2,
      completed: 1,
      failed: 1,
      rejected: 0,
      unknown: 0,
      cancelled: 0,
      failureCount: 1,
      failureRate: 0.5,
      firstAtMs: 1_000,
      lastAtMs: 1_500,
      failedSkills: ["gridworld.move.step"],
    },
  ],
  skills: [
    {
      namespace: "gridworld",
      skillId: "craft.table",
      version: "1.0.0",
      kind: "derived" as const,
      total: 1,
      decided: 1,
      completed: 0,
      failed: 0,
      rejected: 1,
      unknown: 0,
      cancelled: 0,
      failureCount: 1,
      failureRate: 1,
      topErrors: [{ code: "invalid_input", count: 1 }],
      lastInvokedAt: 2_500,
      lastFailedAt: 2_500,
    },
    {
      namespace: "gridworld",
      skillId: "move.step",
      version: "1.0.0",
      kind: "base" as const,
      total: 3,
      decided: 2,
      completed: 1,
      failed: 1,
      rejected: 0,
      unknown: 1,
      cancelled: 0,
      failureCount: 1,
      failureRate: 0.5,
      topErrors: [
        { code: "blocked", count: 1 },
        { code: "operation_unknown", count: 1 },
      ],
      lastInvokedAt: 2_000,
      lastFailedAt: 1_500,
    },
  ],
  failures: [
    {
      id: "pre:tc_2",
      atMs: 2_500,
      runId: "run-2",
      turnId: "turn-2",
      toolCallId: "tc_2",
      stepCallId: "s2",
      namespace: "gridworld",
      skillId: "craft.table",
      version: "1.0.0",
      kind: "derived" as const,
      source: "sequence" as const,
      status: "rejected" as const,
      durationMs: 4,
      errorCode: "invalid_input",
      errorMessage: "missing wood planks",
      summary: "missing wood planks",
    },
    {
      id: "exec_9:call:root",
      atMs: 2_000,
      runId: "run-2",
      turnId: "turn-2",
      executionId: "exec_9",
      namespace: "gridworld",
      skillId: "move.step",
      version: "1.0.0",
      kind: "base" as const,
      source: "execute" as const,
      status: "unknown" as const,
      errorCode: "operation_unknown",
      errorMessage: "socket dropped during swing",
    },
    {
      id: "exec_1:call:root",
      atMs: 1_500,
      runId: "run-1",
      turnId: "turn-1",
      toolCallId: "tc_1",
      executionId: "exec_1",
      namespace: "gridworld",
      skillId: "move.step",
      version: "1.0.0",
      kind: "base" as const,
      source: "execute" as const,
      status: "failed" as const,
      durationMs: 85,
      errorCode: "blocked",
      errorMessage: "target cell is blocked by wall",
    },
  ],
};

export const sessionEvaluationSample = {
  sessionKey: "alpha",
  supported: true,
  evaluator: {
    evaluatorId: "stellaris.spi.v1",
    displayName: "Stellaris SPI",
    supportedSources: ["save_file", "live_memory"],
    saveFileExtensions: [".sav"],
  },
  latest: {
    schemaVersion: 1,
    evaluatorId: "stellaris.spi.v1",
    evaluatorName: "Stellaris SPI",
    evaluatedAt: 1_700_000_000_000,
    gameTimeLabel: "2215.01.01",
    gameTimeNumeric: 15,
    sourceKind: "save_file",
    sourceRef: "autosave_2215.sav",
    provenance: "omniscient_save",
    overall: {
      score: 68.4,
      maxScore: 100,
      grade: "B",
      tier: "competent",
      label: "SPI",
      summary: "Solid expansion with slight science deficit",
    },
    dimensions: [
      {
        id: "l1",
        label: "Execution Health",
        score: 92,
        maxScore: 100,
        weight: 0.25,
        metrics: [
          {
            id: "success_rate",
            label: "Success Rate",
            value: 92,
            formattedValue: "92%",
            targetLabel: "≥ 85%",
            status: "ok",
          },
        ],
      },
      {
        id: "l3",
        label: "Galaxy AI Standing",
        score: null,
        maxScore: 100,
        status: "unavailable",
        note: "Unavailable in live mode",
        metrics: [],
      },
    ],
    diagnostics: [
      {
        severity: "warn",
        code: "science_lag",
        title: "Research behind era benchmark",
        detail: "Monthly research output is 18 vs target 45.",
      },
    ],
    metadata: { difficulty: "ensign" },
    locales: {
      zh: {
        evaluatorName: "示例综合评分器",
        overallLabel: "综合分",
        overallSummary: "扩张稳健，科研略有滞后",
        dimensions: {
          l1: { label: "执行健康度" },
          l3: { label: "同图对比分位", note: "实时模式暂不可用" },
        },
        metrics: {
          success_rate: { label: "操作成功率", formattedValue: "92%", targetLabel: "≥ 85%" },
        },
        diagnostics: {
          science_lag: { title: "科研落后于基准", detail: "月科研 18，目标 45。" },
        },
        metadataLabels: { difficulty: "游戏难度" },
        metadataValues: { difficulty: "少尉" },
        tierLabels: { competent: "合格" },
      },
    },
  },
  history: [
    {
      evaluatedAt: 1_700_000_000_000,
      gameTimeLabel: "2215.01.01",
      gameTimeNumeric: 15,
      sourceKind: "save_file",
      sourceRef: "autosave_2215.sav",
      provenance: "omniscient_save",
      score: 68.4,
      maxScore: 100,
      grade: "B",
      tier: "competent",
      dimensionScores: { l1: 92, l3: null },
    },
  ],
  updatedAt: 1_700_000_000_000,
} satisfies SessionEvaluationView;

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
    path.endsWith("/upgrade") ||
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
  if (path.endsWith("/agenda")) return agendaListSample;
  if (path.endsWith("/affect")) return { affect: method === "PUT" ? affectStatusSample : null };
  if (path.endsWith("/audit")) return { items: [] };
  if (path.endsWith("/settings/token-usage")) return tokenUsageSettingsSample;
  if (path.endsWith("/token-usage")) {
    return method === "DELETE"
      ? { cleared: true, deleted: 0 }
      : tokenUsageQuerySample;
  }
  if (/\/runs\/[^/]+$/.test(path)) return runDetailSample;
  if (path.endsWith("/runs")) return { items: [] };
  if (path.endsWith("/executions")) return { items: [] };
  if (path.endsWith("/skills")) return { items: [] };
  if (path.endsWith("/skill-activity")) return skillActivitySample;
  if (path.endsWith("/skill-metrics")) return skillMetricsSample;
  if (path.endsWith("/reflexes")) return { items: [] };
  if (path.endsWith("/reflex-activity")) return { designJobs: [] };
  if (path.endsWith("/blueprints")) return blueprintListSample;
  if (path.endsWith("/blueprints/gate")) return blueprintDetailSample;
  if (path.endsWith("/blueprints/east%20arch")) return {
    ...blueprintDetailSample, blueprint: { ...blueprintDetailSample.blueprint, ...blueprintListSample.blueprints[1] },
  };
  if (path.endsWith("/voxel-map/summary")) return voxelSummarySample;
  if (path.endsWith("/voxel-map/region")) return voxelRegionSample;
  if (path.endsWith("/evaluation") || path.endsWith("/evaluation/run")) {
    return sessionEvaluationSample;
  }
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

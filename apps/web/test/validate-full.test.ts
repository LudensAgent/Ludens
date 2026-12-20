import { describe, expect, it } from "vitest";
import {
  ResponseValidationError,
  parseAuditPage,
  parseCatalogEntry,
  parseConnectionSchema,
  parseExecution,
  parseHealth,
  parseInterrupt,
  parseMessageAccepted,
  parseNextMode,
  parseOperationAccepted,
  parsePackageDetail,
  parsePaginated,
  parsePlanResponse,
  parseProfile,
  parseProvider,
  parseProviderCheck,
  parseReflex,
  parseReflexActivity,
  parseRemoved,
  parseRun,
  parseRunDetail,
  parseSessionDetail,
  parseSessionSpec,
  parseSessionState,
  parseSkill,
  parseSkillActivity,
  parseTicket,
  parseWorkspace,
  parseWorld,
} from "@ludensagent/web/api/validate";

const skillRef = { namespace: "ns", skillId: "s", version: "1" };

const catalogEntry = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "md",
  manifestDigest: "fd",
  state: "enabled",
  allowlist: {
    approvedAt: "2026-11-20T00:00:00.000Z",
    approvedBy: "operator",
    digest: "digest",
  },
  upgradeAvailable: true,
} as const;

const record = {
  ...catalogEntry,
  allowlist: catalogEntry.allowlist,
  state: "enabled",
  steps: [
    { step: "precheck", status: "done", at: "t", evidenceRef: "e" },
    { step: "knowledge", status: "failed", at: "t", error: "bad" },
  ],
  knowledgeDomains: ["gridworld"],
  contractRefs: ["c@1"],
  baseRegistrations: [
    { skillRef, registrationId: "reg", releaseStatus: "published" },
  ],
  history: [{ action: "install", at: "t", by: "operator", result: "ok" }],
} as const;

const installPlan = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "md",
  manifestDigest: "fd",
  manifest: {
    skillNamespace: "gridworld",
    assets: {
      knowledge: [],
      contracts: [],
      skills: { base: [], derived: [] },
      observationContracts: [],
      eventContracts: [],
    },
    provenance: { publisher: "p", source: "s", builtAt: "t" },
  },
  knowledgeDomains: [{ domainId: "gridworld", title: "Grid", description: "d" }],
  knowledge: [{}],
  contracts: [{}],
  baseSkills: [{}],
  observationContracts: [{}],
  eventContracts: [{}],
  integrity: { files: 2, verified: 2 },
  allowlist: { runtimeTrusted: true, approved: true, digest: "d" },
} as const;

const childTemplate = {
  reasoning: { enabled: true, effort: "medium" },
  maxModelCalls: 2,
  maxToolCalls: 3,
  maxDurationMs: 100,
  maxOutputTokens: 1_000,
};

const workspace = {
  workspaceId: "ws",
  sessionId: "core",
  revision: 2,
  taskRef: "task",
  lifecycle: "active",
  summary: "s",
  findings: [{ statement: "f", kind: "extracted", evidenceRefs: ["e"] }],
  constraints: [{ text: "c", evidenceRefs: ["e"] }],
  uncertainties: ["u"],
  conflicts: ["c"],
  createdAt: 1,
  updatedAt: 2,
};

describe("workspace responses", () => {
  it("preserves goal records without an active workspace and normalizes older responses", () => {
    const project = {
      ...workspace, horizon: "project", goal: "Map the valley",
      milestones: [{ id: "m1", title: "Find the pass", status: "deferred", successCriterion: "Locate a marker", evidence: "First report", note: "Check again", updatedAt: 3 }],
      constraints: [{ id: "c1", text: "Stay on the trail", appliesWhen: "It snows", revisitWhen: "Snow melts", evidenceRefs: ["observation"] }],
    };
    const stage = {
      workspaceId: "w2", sessionId: "core", revision: 3, horizon: "stage", lifecycle: "suspended",
      parentWorkspaceId: "ws", parentMilestoneId: "m1", goal: "Find markers", exitCriterion: "Record a marker",
      switchKind: "blocked", switchReason: "The trail is closed", currentMethod: "Read tracks",
      checklist: [{ id: "step", text: "Inspect tracks", status: "blocked", evidence: "Tracks disappear", note: "Rain", updatedAt: 4 }],
      anchors: [{ id: "a1", label: "Trailhead", location: "East ridge", note: "Red post", createdAt: 3 }],
      needs: [{ resource: "rope", quantity: 2, note: "For the climb" }],
      detour: { reason: "Find shelter", resumeAnchorId: "a1", note: "Before dark", startedAt: 4 },
    };
    expect(parseWorkspace({ workspace: null, workspaces: [project, stage] })).toEqual({ workspace: null, workspaces: [project, stage] });
    expect(parseWorkspace({ workspace: stage })).toEqual({ workspace: stage, workspaces: [stage] });
    expect(parseWorkspace({ workspace: null })).toEqual({ workspace: null, workspaces: [] });
    expect(parseWorkspace({ workspace, workspaces: [] }).workspaces).toEqual([]);
  });

  it.each([
    ["horizon", { horizon: "week" }],
    ["exitCriterion", { exitCriterion: 17 }],
    ["milestones[0].status", { milestones: [{ id: "m", title: "Map", status: "blocked" }] }],
    ["checklist[0].status", { checklist: [{ id: "c", text: "Inspect", status: "deferred" }] }],
    ["anchors[0].location", { anchors: [{ id: "a", label: "Bridge", location: 10 }] }],
    ["needs[0].quantity", { needs: [{ resource: "rope", quantity: "2" }] }],
    ["detour.reason", { detour: { note: "No reason supplied" } }],
    ["constraints[0].revisitWhen", { constraints: [{ text: "Wait", revisitWhen: false }] }],
    ["findings[0].statement", { findings: [{ kind: "inferred" }] }],
  ] as const)("identifies an invalid listed workspace field at %s", (field, invalid) => {
    expect(() => parseWorkspace({ workspace: null, workspaces: [workspace, { ...workspace, ...invalid }] }))
      .toThrow(`workspaceResponse.workspaces[1].${field}`);
  });

  it("rejects a present non-array workspace list", () => {
    expect(() => parseWorkspace({ workspace, workspaces: null })).toThrow("workspaceResponse.workspaces must be an array");
  });
});

describe("validator full paths", () => {
  it("accepts rich payloads for every parser", () => {
    expect(
      parseHealth({
        status: "ok",
        version: "0.1.0",
        uptimeMs: 1,
        sessions: [{ sessionKey: "s", phase: "running", packageId: "p" }],
        packages: 1,
        sessionCount: 1,
        gate: "open",
        activeRuns: 1,
      }).packages
    ).toBe(1);
    expect(parseCatalogEntry(catalogEntry).allowlist?.digest).toBe("digest");
    expect(
      parsePackageDetail({
        packageId: "ludens.gridworld",
        record,
        catalog: catalogEntry,
        plan: { ok: true, plan: installPlan },
        registrations: [
          {
            ref: skillRef,
            registrationId: "reg",
            recordedReleaseStatus: "published",
            currentReleaseStatus: "published",
          },
        ],
        affectedDerivedSkills: 2,
      }).affectedDerivedSkills
    ).toBe(2);
    expect(
      parseConnectionSchema({
        packageId: "p",
        adapterId: "a",
        schema: { type: "object" },
        secretFields: ["key"],
      }).secretFields
    ).toEqual(["key"]);
    expect(
      parseOperationAccepted({ operationId: "op", status: "running" }).status
    ).toBe("running");
    expect(parsePlanResponse({ plan: { ok: true, plan: installPlan } }).plan.ok).toBe(true);
    expect(parseRemoved({ removed: true }).removed).toBe(true);
    expect(
      parseMessageAccepted({
        accepted: true,
        trigger: "user_input",
        annotation: "operator_message",
      }).annotation
    ).toBe("operator_message");
    expect(parseNextMode({ mode: "fast" }).mode).toBe("fast");
    expect(
      parseInterrupt({ interrupted: true, runId: "r" }).runId
    ).toBe("r");

    expect(
      parseProvider({
        providerId: "local",
        kind: "deepseek",
        baseUrl: "https://example.test/v1",
        extraHeaders: { "x-extra": "v" },
        reasoningEffort: "high",
        createdAt: "t",
        revision: 1,
        hasApiKey: true,
        apiKeyMask: "••••test",
      }).reasoningEffort
    ).toBe("high");
    expect(
      parseProviderCheck({
        ok: false,
        latencyMs: 1,
        code: "auth",
        message: "bad",
        retryable: true,
      }).ok
    ).toBe(false);

    expect(
      parseProfile({
        profileId: "alpha",
        displayName: "Alpha",
        persona: "Calm.",
        locale: "zh-CN",
        models: {
          provider: { providerId: "local", baseUrl: "https://example.test/v1" },
          fast: "fast",
          deliberate: "deep",
          fastTemplate: childTemplate,
          deliberateTemplate: childTemplate,
        },
        memoryScope: "shared_across_worlds",
        createdAt: "t",
        revision: 1,
        hasApiKey: true,
      }).models.fastTemplate?.maxToolCalls
    ).toBe(3);

    expect(
      parseSessionState({
        sessionKey: "alpha",
        phase: "running",
        coreSessionId: "core",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "p",
        worldKey: "w",
        memoryPartition: { kind: "shared", profileId: "alpha" },
        world: { worldKey: "w", worldId: "w", generation: "g" },
        createdAt: 1,
        updatedAt: 2,
        lastObservedAt: 2,
        pausedIntervals: [{ from: 1, to: 2 }, { from: 3 }],
        offlineIntervals: [{ from: 4, to: 5 }],
        briefDelivered: true,
        lastRunEndedAt: 6,
        lastError: "err",
      }).memoryPartition.kind
    ).toBe("shared");

    const spec = {
      sessionKey: "alpha",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "p",
      connection: { seed: 1 },
      worldKey: "w",
      brief: {
        goal: { description: "g", constraints: ["c"] },
        note: "n",
      },
      limits: {
        maxRunsPerHour: 1,
        maxTokensPerHour: 2,
        maxCostPerDay: 3,
        maxConsecutiveFailedRuns: 4,
        maxPendingEvents: 5,
      },
      grants: { allowedNamespaces: ["ns"], effectLimits: { a: 1 } },
      driver: {
        idleHeartbeatSeconds: 1,
        maxIdleHeartbeatSeconds: 2,
        activeWorkspaceFollowupSeconds: 0,
        activeWorkspaceMaxIdleSeconds: 60,
        maxScheduleWakeupSeconds: 300,
        shortActionWaitMs: 6000,
        prePlanDelayMs: 0,
        modeDefaults: { scheduled: "deliberate", game_event: "fast" },
        reflexEnabled: true,
        reflexCooldownSeconds: 3,
        skillDerivationEnabled: true,
        idleWakeupEscalateConsecutive: 0,
        idleWakeupEscalateWindowSeconds: 0,
        emergencyFastRouting: false,
        hazardQuietMs: 0,
        hazardRecoveryFallbackMs: 0,
        sequenceDefaultOnError: "continue",
      },
      retrospective: {
        enabled: true,
        items: { "builtin.stage_stalled": false, "adapter.custom": true },
        minIntervalMs: 120000,
        builtInThresholds: {
          minOnlineMs: 1800000,
          cooldownOnlineMs: 900000,
          stageStalledMs: 600000,
        },
      },
      memoryPartition: { kind: "shared", profileId: "alpha" },
      createdAt: "t",
      revision: 2,
    };
    const parsedSpec = parseSessionSpec(spec);
    expect(parsedSpec.brief?.note).toBe("n");
    expect(parsedSpec.driver).toEqual(spec.driver);
    expect(parsedSpec.retrospective).toEqual(spec.retrospective);
    expect(() =>
      parseSessionSpec({
        ...spec,
        driver: { ...spec.driver, sequenceDefaultOnError: "invalid" },
      })
    ).toThrow(ResponseValidationError);
    expect(() =>
      parseSessionSpec({
        ...spec,
        retrospective: { items: { "builtin.stage_stalled": "yes" } },
      })
    ).toThrow(ResponseValidationError);

    const detail = {
      state: {
        sessionKey: "alpha",
        phase: "running",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "p",
        worldKey: "w",
        memoryPartition: { kind: "world", profileId: "alpha", worldKey: "w" },
        world: { worldKey: "w", worldId: "w", generation: "g" },
        createdAt: 1,
        updatedAt: 2,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      },
      spec,
      driver: {
        active: true,
        limited: false,
        lastRunEndedAt: 1,
        pendingMissedWakeups: 0,
        runsThisWindow: 1,
        lastError: "err",
      },
      mode: "deliberate",
      counters: {
        runsThisWindow: 1,
        activeRun: { runId: "r" },
        openExecutions: 1,
      },
      limits: { maxRunsPerHour: 1, maxTokensPerHour: 2, maxCostPerDay: 3 },
    };
    expect(parseSessionDetail(detail).mode).toBe("deliberate");
    expect(
      parseSessionDetail({
        ...detail,
        spec: null,
        driver: null,
        mode: null,
        limits: null,
      }).spec
    ).toBeNull();

    const run = {
      id: "r",
      turnId: "t",
      reasoningMode: "fast",
      modeDecisionSource: "agent_request",
      status: "failed",
      modelCallCount: 1,
      toolCallCount: 2,
      createdAt: 1,
      startedAt: 1,
      finishedAt: 2,
      failure: { code: "e", message: "m" },
      trigger: {
        type: "game_event",
        reason: "r",
        annotation: "a",
        externalExecutionId: "e",
        event: { id: "1" },
      },
      usage: { available: false, reason: "x" },
    };
    expect(parseRun(run).failure?.code).toBe("e");
    expect(parseRun({ ...run, failure: {}, trigger: { type: "scheduled" } }).trigger?.type).toBe("scheduled");
    expect(
      parseRunDetail({
        run,
        transcript: [
          {
            sequence: 1,
            appendedAt: 1,
            message: {
              id: "m1",
              role: "assistant",
              content: "hi",
              createdAt: 1,
              metadata: { runId: "r" },
              toolCalls: [{ id: "c", name: "skill__execute", arguments: {} }],
              toolCallId: "c",
            },
          },
          { sequence: 2, appendedAt: 2, message: { role: "user" } },
        ],
        transcriptScope: "session_recent",
        contextSnapshot: null,
        contextTrace: { available: true },
      }).contextTrace.available
    ).toBe(true);

    expect(
      parseExecution({
        ref: {
          externalExecutionId: "e",
          sessionId: "s",
          turnId: "t",
          runId: "r",
          toolCallId: "c",
          capability: "cap",
          status: "completed",
          startedAt: 1,
          updatedAt: 2,
        },
        journal: {
          phase: "completed",
          lastIssue: { code: "c", message: "m" },
          lastKnown: {},
          progressHistory: {},
        },
      }).ref.status
    ).toBe("completed");
    expect(
      parseExecution({ ref: { externalExecutionId: "e" }, journal: null }).journal
    ).toBeNull();

    expect(
      parseWorld({
        worldId: "w",
        generation: "g",
        revision: "r",
        summary: "s",
        items: [
          { subject: { id: "s" }, property: { namespace: "n", name: "p" }, state: { status: "known" }, ref: {} },
        ],
        diagnostics: { completeness: "complete" },
      }).items
    ).toHaveLength(1);

    const objectProperty = parseWorld({
      worldId: "w",
      generation: "g",
      revision: "r",
      summary: "",
      items: [{ property: { namespace: "gridworld", name: "position" } }],
    });
    expect(objectProperty.items[0]?.property).toEqual({
      namespace: "gridworld",
      name: "position",
    });

    expect(
      parseSkill({
        kind: "base",
        namespace: "ns",
        skillId: "s",
        version: "1",
        contentHash: "h",
        candidateRevision: 1,
        releases: [
          {
            releaseId: "r",
            status: "published",
            publishedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }).releases
    ).toHaveLength(1);
    expect(
      parseSkill({
        namespace: "ns",
        skillId: "s",
        version: "1",
        contentHash: "h",
        releases: null,
      }).releases
    ).toBeNull();

    const parsedActivity = parseSkillActivity({
      authorJobs: [
        {
          jobId: "skauth_1",
          sessionId: "ses_1",
          mode: "derive",
          intent: "Batch drop items",
          targetSkills: ["item.toss"],
          status: "completed",
          stage: "finished",
          createdAt: 100,
          updatedAt: 200,
          completedAt: 200,
          modelCalls: 2,
          toolCalls: 3,
          candidateRef: {
            namespace: "minecraft.java",
            skillId: "batch_drop",
            version: "1.0.0",
            contentHash: "sha256:abc",
          },
          validationStatus: "valid",
          summary: "Validated candidate.",
        },
      ],
      manageCalls: [
        {
          callId: "tc_1",
          runId: "run_1",
          at: 150,
          toolName: "skill__author",
          operation: "derive",
          targetSkill: "batch_drop",
          status: "running",
          summary: "started",
        },
      ],
      learningTriggers: [
        {
          runId: "run_1",
          at: 140,
          event: "ludens.learning.opportunity",
          reasoningMode: "deliberate",
          status: "completed",
          summary: "{\"kind\":\"setback\"}",
        },
      ],
    });
    expect(parsedActivity.authorJobs).toHaveLength(1);
    expect(parsedActivity.manageCalls[0]?.toolName).toBe("skill__author");
    expect(parsedActivity.learningTriggers[0]?.event).toBe(
      "ludens.learning.opportunity"
    );

    expect(parseWorkspace({ workspace }).workspace?.findings?.[0]?.statement).toBe(
      "f"
    );

    expect(
      parseReflex({
        id: "r",
        eventType: "trap",
        skill: skillRef,
        createdAt: 1,
        expiresAt: 2,
        maxTriggers: 1,
        cooldownSeconds: 1,
        triggerCount: 0,
        lastTriggeredAt: 1,
      }).lastTriggeredAt
    ).toBe(1);

    const parsedIrReflex = parseReflex({
      id: "ord_ir",
      eventType: "player.hurt",
      conditions: [
        { field: "payload.health", op: "lt", value: 16 },
        { field: "payload.sourceName", op: "in", value: ["skeleton"] },
        { field: "payload.sourceEntityId", op: "exists", value: true },
      ],
      program: {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: {
          type: "sequence",
          steps: [
            {
              type: "call",
              callId: "step_1",
              target: skillRef,
              inputs: {
                from: { type: "ref", source: "input", path: ["payload", "sourceEntityId"] },
                prev: { type: "ref", source: "call", callId: "step_0", path: ["out"] },
                cfg: { type: "object", fields: { flag: { type: "literal", value: true } } },
                list: { type: "array", items: [{ type: "literal", value: 1 }] },
              },
            },
            {
              type: "if",
              condition: {
                op: "and",
                values: [
                  {
                    op: "compare",
                    cmp: "lt",
                    left: { type: "literal", value: 1 },
                    right: { type: "literal", value: 2 },
                  },
                  {
                    op: "not",
                    value: { op: "exists", value: { type: "literal", value: null } },
                  },
                ],
              },
              onFalse: "stop",
              onUnknown: "continue",
              then: {
                type: "foreach",
                over: { type: "array", items: [] },
                itemAs: "x",
                maxItems: 2,
                body: {
                  type: "repeat",
                  maxIterations: 2,
                  until: {
                    op: "or",
                    values: [{ op: "exists", value: { type: "ref", source: "item", path: [] } }],
                  },
                  body: { type: "sequence", steps: [] },
                },
              },
            },
          ],
        },
        outputs: { ok: { type: "literal", value: true } },
      },
      summarySkills: ["item.equip", "move.retreat"],
      interruptActive: true,
      note: "Low-health retreat",
      createdAt: 10,
      expiresAt: 20,
      maxTriggers: 30,
      cooldownSeconds: 8,
      triggerCount: 5,
      preemptedCount: 1,
      lastPreemptedAt: 15,
      rejectedCount: 2,
      lastTriggeredAt: 15,
    });
    expect(parsedIrReflex.note).toBe("Low-health retreat");
    expect(parsedIrReflex.summarySkills).toEqual(["item.equip", "move.retreat"]);
    expect(parsedIrReflex.program?.root.type).toBe("sequence");
    expect(parsedIrReflex.preemptedCount).toBe(1);
    expect(parsedIrReflex.rejectedCount).toBe(2);

    const parsedReflexActivity = parseReflexActivity({
      designJobs: [
        {
          jobId: "rflxdes_1",
          sessionId: "ses_1",
          intent: "Retreat when hurt",
          status: "completed",
          attempts: 2,
          createdAt: 100,
          updatedAt: 200,
          completedAt: 200,
          summary: "Compiled order",
          mountedOrderIds: ["ord_ir"],
          reusedOrderIds: [],
          replacedOrderIds: ["ord_old"],
          missingFacts: [],
        },
      ],
    });
    expect(parsedReflexActivity.designJobs[0]?.mountedOrderIds).toEqual(["ord_ir"]);

    expect(
      parseAuditPage({
        items: [
          {
            at: "t",
            actor: "operator",
            action: "install",
            target: "p",
            params: {},
            result: { ok: true, code: "c" },
            requestId: "r",
          },
        ],
        nextCursor: "offset:1",
        skipped: 1,
      }).items
    ).toHaveLength(1);

    expect(parseTicket({ ticket: "t", expiresAt: 1, sessions: ["a"] }).sessions).toEqual(["a"]);
    expect(
      parsePaginated(parseRun)({
        items: [run],
        nextCursor: "offset:1",
      }).nextCursor
    ).toBe("offset:1");
  });

  it("covers union error branches", () => {
    const baseOrder = {
      id: "r",
      eventType: "e",
      createdAt: 1,
      expiresAt: 2,
      maxTriggers: 1,
      cooldownSeconds: 1,
      triggerCount: 0,
    };
    const baseProg = {
      format: "ludens.skill-ir",
      schemaVersion: 1,
    };
    const cases: readonly (() => unknown)[] = [
      () => parsePlanResponse({ plan: { ok: "yes" } }),
      () => parseProviderCheck({ ok: "yes" }),
      () =>
        parseReflex({
          ...baseOrder,
          conditions: [{ field: "payload.x", op: "eq", value: {} }],
        }),
      () =>
        parseReflex({
          ...baseOrder,
          program: { ...baseProg, format: "other", root: { type: "sequence", steps: [] } },
        }),
      () =>
        parseReflex({
          ...baseOrder,
          program: { ...baseProg, schemaVersion: 2, root: { type: "sequence", steps: [] } },
        }),
      () =>
        parseReflex({
          ...baseOrder,
          program: { ...baseProg, root: { type: "unknown_node" } },
        }),
      () =>
        parseReflex({
          ...baseOrder,
          program: {
            ...baseProg,
            root: {
              type: "if",
              condition: { op: "unknown_op" },
              then: { type: "sequence", steps: [] },
            },
          },
        }),
      () =>
        parseReflex({
          ...baseOrder,
          program: {
            ...baseProg,
            root: { type: "sequence", steps: [] },
            outputs: { bad: { type: "literal", value: {} } },
          },
        }),
      () =>
        parseReflex({
          ...baseOrder,
          program: {
            ...baseProg,
            root: { type: "sequence", steps: [] },
            outputs: { bad: { type: "unknown_expr" } },
          },
        }),
    ];
    for (const parse of cases) {
      expect(parse).toThrow();
    }
  });

  it("accepts minimal payloads with optional fields omitted", () => {
    const minimalCatalog = {
      packageId: "p",
      packageVersion: "1",
      adapterId: "a",
      gameId: "g",
      moduleId: "m",
      runtimeVersion: "1",
      moduleDigest: "d",
      manifestDigest: "d",
      state: "available",
      allowlist: null,
      upgradeAvailable: false,
    };
    const minimalRecord = {
      ...minimalCatalog,
      allowlist: undefined,
      steps: [{ step: "precheck", status: "done", at: "t" }],
      knowledgeDomains: [],
      contractRefs: [],
      baseRegistrations: [],
      history: [],
    };
    const minimalPlan = {
      packageId: "p",
      packageVersion: "1",
      adapterId: "a",
      gameId: "g",
      moduleId: "m",
      runtimeVersion: "1",
      moduleDigest: "d",
      manifestDigest: "d",
      manifest: {},
      knowledgeDomains: [{ domainId: "d" }],
      knowledge: [],
      contracts: [],
      baseSkills: [],
      observationContracts: [],
      eventContracts: [],
      integrity: { files: 0, verified: 0 },
      allowlist: { runtimeTrusted: false, approved: false },
    };
    expect(() => parseCatalogEntry(minimalCatalog)).not.toThrow();
    expect(() =>
      parsePackageDetail({
        packageId: "p",
        record: minimalRecord,
        catalog: minimalCatalog,
        plan: { ok: true, plan: minimalPlan },
        registrations: [],
        affectedDerivedSkills: 0,
      })
    ).not.toThrow();
    expect(() =>
      parseProvider({
        providerId: "p",
        kind: "openai-compatible",
        baseUrl: "https://example.test/v1",
        createdAt: "t",
        revision: 1,
        hasApiKey: false,
      })
    ).not.toThrow();
    expect(() =>
      parseProviderCheck({ ok: true, latencyMs: 1, finishReason: "stop" })
    ).not.toThrow();
    expect(() =>
      parseProviderCheck({
        ok: false,
        latencyMs: 1,
        code: "auth",
        message: "bad",
      })
    ).not.toThrow();
    expect(() =>
      parseProfile({
        profileId: "a",
        displayName: "A",
        persona: "",
        models: {
          provider: { providerId: "p" },
          fast: "f",
          deliberate: "d",
          fastTemplate: { maxModelCalls: 1 },
          deliberateTemplate: { reasoning: { enabled: true } },
        },
        memoryScope: "per_world",
        createdAt: "t",
        revision: 1,
        hasApiKey: false,
      })
    ).not.toThrow();
    expect(() =>
      parseSessionSpec({
        sessionKey: "s",
        profileId: "p",
        profileRevision: 1,
        packageId: "pkg",
        connection: null,
        worldKey: "w",
        brief: {},
        limits: {},
        grants: { allowedNamespaces: [] },
        driver: {},
      })
    ).not.toThrow();
    expect(() =>
      parseRun({
        id: "r",
        turnId: "t",
        reasoningMode: "fast",
        status: "running",
        modelCallCount: 0,
        toolCallCount: 0,
        createdAt: 1,
        trigger: null,
        usage: { available: true },
      })
    ).not.toThrow();
    expect(() =>
      parseWorld({
        worldId: "w",
        generation: "g",
        revision: "r",
        summary: "",
        items: [{}],
      })
    ).not.toThrow();
    expect(() =>
      parseWorkspace({
        workspace: { workspaceId: "w", sessionId: "s", revision: 1 },
      })
    ).not.toThrow();
    expect(() =>
      parseReflex({
        id: "r",
        eventType: "trap",
        createdAt: 1,
        expiresAt: 2,
        maxTriggers: 1,
        cooldownSeconds: 1,
        triggerCount: 0,
      })
    ).not.toThrow();
    expect(() =>
      parseAuditPage({
        items: [{ at: "t", actor: "a", action: "x", result: { ok: false } }],
      })
    ).not.toThrow();
    expect(() =>
      parseSessionDetail({
        state: {
          sessionKey: "s",
          phase: "created",
          profileId: "p",
          profileRevision: 1,
          packageId: "pkg",
          worldKey: "w",
          memoryPartition: { kind: "world", profileId: "p", worldKey: "w" },
          world: { worldKey: "w", worldId: "w", generation: "g" },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        },
        spec: null,
        driver: null,
        mode: null,
        counters: { runsThisWindow: 0, activeRun: null, openExecutions: 0 },
        limits: null,
      })
    ).not.toThrow();

    const baseDetail = {
      state: {
        sessionKey: "s",
        phase: "created",
        profileId: "p",
        profileRevision: 1,
        packageId: "pkg",
        worldKey: "w",
        memoryPartition: { kind: "world", profileId: "p", worldKey: "w" },
        world: { worldKey: "w", worldId: "w", generation: "g" },
        createdAt: 1,
        updatedAt: 1,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      },
      spec: null,
      driver: null,
      mode: null,
      counters: { runsThisWindow: 0, activeRun: null, openExecutions: 0 },
      limits: null,
    };
    const parsedWithEffective = parseSessionDetail({
      ...baseDetail,
      effectiveDriver: {
        idleHeartbeatSeconds: 10,
        reflexEnabled: false,
        sequenceDefaultOnError: "continue",
      },
    });
    expect(parsedWithEffective.effectiveDriver).toEqual({
      idleHeartbeatSeconds: 10,
      reflexEnabled: false,
      sequenceDefaultOnError: "continue",
    });
    expect(
      parseSessionDetail({ ...baseDetail, effectiveDriver: null }).effectiveDriver
    ).toBeNull();
    expect(() =>
      parseSessionDetail({
        ...baseDetail,
        effectiveDriver: { sequenceDefaultOnError: "invalid" },
      })
    ).toThrow();
  });
});

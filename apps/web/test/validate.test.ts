import { describe, expect, it } from "vitest";
import {
  parseAffectResponse,
  parseAffectUpdateResponse,
  parseAgendaList,
  parseCatalogEntry,
  parseHealth,
  parseLlmTraceSummary,
  parsePackageDetail,
  parsePaginated,
  parseProfile,
  parseProvider,
  parseRun,
  parseRunDetail,
  parseSessionDetail,
  parseSessionEvaluation,
  parseSessionState,
  parseSkillMetrics,
  parseTicket,
  parseWorkspace,
  ResponseValidationError,
} from "@ludensagent/web/api/validate";
import {
  affectStatusSample,
  agendaListSample,
  healthSample,
  packageDetailSample,
  profileSample,
  providerSample,
  runDetailSample,
  runSample,
  sessionDetailSample,
  sessionEvaluationSample,
  sessionStateSample,
  skillMetricsSample,
} from "./api-samples";

describe("response validation", () => {
  it("accepts the documented samples", () => {
    expect(parseHealth(healthSample).status).toBe("ok");
    expect(parsePackageDetail(packageDetailSample).packageId).toBe(
      "ludens.gridworld"
    );
    expect(parseSessionState(sessionStateSample).sessionKey).toBe("alpha");
    expect(parseSessionDetail(sessionDetailSample).state.phase).toBe("created");
    expect(
      parseSessionDetail({
        ...sessionDetailSample,
        spec: {
          ...sessionDetailSample.spec,
          actionThought: {
            enabled: true,
            maxChars: 100,
            promptGuidance: "用中文表达想法",
            emitOnTextOnlyStep: false,
          },
        },
      }).spec?.actionThought
    ).toEqual({
      enabled: true,
      maxChars: 100,
      promptGuidance: "用中文表达想法",
      emitOnTextOnlyStep: false,
    });
    expect(parseRun(runSample).id).toBe("run-1");
    expect(parseSkillMetrics(skillMetricsSample).summary.failureRate).toBeCloseTo(2 / 3);
    expect(
      parseSessionDetail({
        ...sessionDetailSample,
        spec: {
          ...sessionDetailSample.spec,
          debug: { llmTrace: true, skillMetrics: true },
        },
      }).spec?.debug
    ).toEqual({ llmTrace: true, skillMetrics: true });
    expect(parseRunDetail(runDetailSample).run.id).toBe("run-1");
    expect(parseProvider(providerSample).providerId).toBe("local");
    expect(parseProfile(profileSample).profileId).toBe("alpha");
    expect(
      parseProfile({
        ...profileSample,
        models: {
          ...profileSample.models,
          fastTemplate: {
            reasoning: { enabled: true, effort: "low" },
            thinkingGuidance: "Keep internal thinking concise.",
            maxModelCalls: 50,
            context: { mode: "fast", budget: { maxInputTokens: 256_000, maxOutputTokens: 4_000 } },
          },
          retrospectiveTemplate: {
            reasoning: { enabled: true, effort: "max" },
            thinkingGuidance: "Macro review only.",
            maxModelCalls: 6,
            maxOutputTokens: 16_000,
          },
        },
      }).models
    ).toMatchObject({
      fastTemplate: {
        reasoning: { enabled: true, effort: "low" },
        thinkingGuidance: "Keep internal thinking concise.",
        maxModelCalls: 50,
      },
      retrospectiveTemplate: {
        reasoning: { enabled: true, effort: "max" },
        thinkingGuidance: "Macro review only.",
        maxModelCalls: 6,
        maxOutputTokens: 16_000,
      },
    });
    expect(parseWorkspace({ workspace: null }).workspace).toBeNull();
    expect(parseAgendaList(agendaListSample).items).toHaveLength(2);
    expect(parseAffectResponse({ affect: null }).affect).toBeNull();
    expect(
      parseAffectUpdateResponse({ affect: affectStatusSample }).affect.vector.curiosity
    ).toBe(0.7);
    expect(
      parseSessionDetail({
        ...sessionDetailSample,
        spec: {
          ...sessionDetailSample.spec,
          affect: { enabled: true, stallOnlineMinutes: 15, frustrationReviewThreshold: 0.65 },
        },
        affectStatus: affectStatusSample,
      })
    ).toMatchObject({
      spec: { affect: { enabled: true, stallOnlineMinutes: 15, frustrationReviewThreshold: 0.65 } },
      affectStatus: { enabled: true, labels: ["curious"] },
    });
    expect(
      parseTicket({ ticket: "t", expiresAt: 1, sessions: ["alpha"] }).ticket
    ).toBe("t");
    expect(parsePaginated(parseRun)({ items: [runSample] }).items).toHaveLength(
      1
    );
    expect(parseCatalogEntry({
      packageId: "p",
      packageVersion: "1",
      adapterId: "a",
      gameId: "g",
      moduleId: "m",
      runtimeVersion: "1",
      moduleDigest: "d",
      manifestDigest: "m",
      state: "enabled",
      allowlist: null,
      upgradeAvailable: false,
    }).state).toBe("enabled");
  });

  const malformed: readonly {
    readonly name: string;
    readonly parse: () => unknown;
  }[] = [
    { name: "health without a version", parse: () => parseHealth({ ...healthSample, version: 1 }) },
    { name: "health with a non-ok status", parse: () => parseHealth({ ...healthSample, status: "down" }) },
    {
      name: "package with an unknown state",
      parse: () =>
        parseCatalogEntry({
          packageId: "p",
          packageVersion: "1",
          adapterId: "a",
          gameId: "g",
          moduleId: "m",
          runtimeVersion: "1",
          moduleDigest: "d",
          manifestDigest: "m",
          state: "exploded",
          allowlist: null,
          upgradeAvailable: false,
        }),
    },
    {
      name: "package detail without a plan outcome",
      parse: () => parsePackageDetail({ ...packageDetailSample, plan: { ok: "yes" } }),
    },
    {
      name: "session with an unknown partition kind",
      parse: () =>
        parseSessionState({
          ...sessionStateSample,
          memoryPartition: { kind: "other", profileId: "alpha" },
        }),
    },
    {
      name: "session without a valid partition",
      parse: () =>
        parseSessionState({
          ...sessionStateSample,
          memoryPartition: { kind: "world", profileId: "alpha" },
        }),
    },
    {
      name: "session detail with an unknown mode",
      parse: () => parseSessionDetail({ ...sessionDetailSample, mode: "turbo" }),
    },
    {
      name: "run without usage",
      parse: () => parseRun({ ...runSample, usage: undefined }),
    },
    {
      name: "run detail with an unknown transcript scope",
      parse: () =>
        parseRunDetail({ ...runDetailSample, transcriptScope: "everything" }),
    },
    {
      name: "provider with an unknown kind",
      parse: () => parseProvider({ ...providerSample, kind: "anthropic" }),
    },
    {
      name: "profile with an unknown memory scope",
      parse: () => parseProfile({ ...profileSample, memoryScope: "global" }),
    },
    {
      name: "profile template with non-string thinkingGuidance",
      parse: () =>
        parseProfile({
          ...profileSample,
          models: {
            ...profileSample.models,
            fastTemplate: { thinkingGuidance: 42 },
          },
        }),
    },
    {
      name: "workspace without a revision",
      parse: () =>
        parseWorkspace({
          workspace: { workspaceId: "w", sessionId: "s" },
        }),
    },
    {
      name: "ticket without sessions",
      parse: () => parseTicket({ ticket: "t", expiresAt: 1 }),
    },
    {
      name: "page without items",
      parse: () => parsePaginated(parseRun)({ nextCursor: "x" }),
    },
    {
      name: "skill metrics with invalid scope",
      parse: () => parseSkillMetrics({ ...skillMetricsSample, scope: "bad" }),
    },
    {
      name: "skill metrics with invalid invocation status",
      parse: () =>
        parseSkillMetrics({
          ...skillMetricsSample,
          failures: [{ ...skillMetricsSample.failures[0], status: "completed" }],
        }),
    },
    {
      name: "session spec with non-boolean debug.skillMetrics",
      parse: () =>
        parseSessionDetail({
          ...sessionDetailSample,
          spec: {
            ...sessionDetailSample.spec,
            debug: { skillMetrics: "yes" },
          },
        }),
    },
    {
      name: "agenda item with unknown status",
      parse: () =>
        parseAgendaList({
          items: [{ ...agendaListSample.items[0], status: "archived" }],
        }),
    },
    {
      name: "affect status with enabled=false",
      parse: () =>
        parseAffectUpdateResponse({
          affect: { ...affectStatusSample, enabled: false },
        }),
    },
    {
      name: "affect status with non-numeric frustration",
      parse: () =>
        parseAffectResponse({
          affect: {
            ...affectStatusSample,
            vector: { ...affectStatusSample.vector, frustration: "high" },
          },
        }),
    },
  ];

  for (const testCase of malformed) {
    it(`rejects ${testCase.name}`, () => {
      expect(testCase.parse).toThrow(ResponseValidationError);
    });
  }

  it("parses optional usage on llm trace summaries and rejects invalid usage fields", () => {
    const summary = parseLlmTraceSummary({
      callId: "mcall_1",
      at: "2026-11-25T10:00:00.000Z",
      atMs: 1_795_600_800_000,
      model: "deepseek-flash",
      messageCount: 12,
      toolCount: 25,
      maxOutputTokens: 2000,
      durationMs: 900,
      status: "success",
      usage: {
        inputTokens: 10_000,
        outputTokens: 120,
        totalTokens: 10_120,
        cacheReadTokens: 8_960,
        cacheMissTokens: 1_040,
        cacheWriteTokens: 512,
      },
    });
    expect(summary.usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 120,
      totalTokens: 10_120,
      cacheReadTokens: 8_960,
      cacheMissTokens: 1_040,
      cacheWriteTokens: 512,
    });
    expect(() =>
      parseLlmTraceSummary({
        callId: "mcall_bad",
        at: "2026-11-25T10:00:00.000Z",
        atMs: 1,
        model: "m",
        messageCount: 1,
        toolCount: 0,
        maxOutputTokens: 100,
        durationMs: 10,
        status: "success",
        usage: { inputTokens: "bad", outputTokens: 0, totalTokens: 0 },
      })
    ).toThrow();
  });

  it("parses optional Session-lifetime steh telemetry on session detail and rejects malformed fields", () => {
    const parsed = parseSessionDetail({
      ...sessionDetailSample,
      steh: {
        firstAtMs: 1_000,
        latestSegmentStartAt: 121_000,
        tailWindowStartAt: 241_000,
        sealedWindows: [
          {
            endAt: 120_999,
            actionsPerHour: 180,
            eTokPerHour: 5_400_000,
            eTokPerCall: 6_800,
          },
        ],
        tailCalls: [{ at: 245_000, eTok: 6_400, operationId: "mcall_9" }],
        tailActions: [{ at: 246_000, count: 1, operationId: "tb_9" }],
      },
    });
    expect(parsed.steh).toEqual({
      firstAtMs: 1_000,
      latestSegmentStartAt: 121_000,
      tailWindowStartAt: 241_000,
      sealedWindows: [
        {
          endAt: 120_999,
          actionsPerHour: 180,
          eTokPerHour: 5_400_000,
          eTokPerCall: 6_800,
        },
      ],
      tailCalls: [{ at: 245_000, eTok: 6_400, operationId: "mcall_9" }],
      tailActions: [{ at: 246_000, count: 1, operationId: "tb_9" }],
    });

    expect(() =>
      parseSessionDetail({
        ...sessionDetailSample,
        steh: {
          sealedWindows: [{ endAt: "bad", actionsPerHour: 0, eTokPerHour: 0, eTokPerCall: 0 }],
          tailCalls: [],
          tailActions: [],
        },
      })
    ).toThrow(ResponseValidationError);
  });

  const stehV2Base = {
    firstAtMs: 0,
    latestSegmentStartAt: 0,
    tailWindowStartAt: 240_000,
    sealedWindows: [
      {
        endAt: 120_999,
        actionsPerHour: 180,
        eTokPerHour: 5_400_000,
        eTokPerCall: 6_800,
        callsPerHour: 120,
        runsPerHour: 30,
        eTokPerAction: 12_500,
        breakdown: {
          hitBase: 1_000,
          hitGrowth: 200,
          missBreak: 300,
          missDelta: 400,
          missTail: 50,
          out: 60,
        },
      },
    ],
    tailCalls: [
      {
        at: 245_000,
        eTok: 6_400,
        operationId: "mcall_9",
        runId: "run-9",
        inputTokens: 6_000,
        cacheReadTokens: 4_800,
        cacheMissTokens: 1_200,
        outputTokens: 200,
      },
    ],
    tailActions: [],
    weights: { hit: 0.02, miss: 1, out: 4, model: "deepseek-flash" },
    breakdown: {
      hitBase: 1_000,
      hitGrowth: 200,
      missBreak: 300,
      missDelta: 400,
      missTail: 50,
      out: 60,
    },
    epochBalance: {
      epochs: 3,
      observedLength: 12.5,
      optimalLength: 9,
      balanceIndex: 1.1,
      excessETokPerCall: 42.5,
      breakEvenVsShort5: 16.2,
      balanceZone: "balanced",
    },
  };

  it.each([
    {
      name: "accepts all v2.0 optional steh fields",
      steh: stehV2Base,
      accepted: true,
    },
    {
      name: "accepts a legacy steh payload without v2.0 fields",
      steh: {
        sealedWindows: [
          {
            endAt: 120_999,
            actionsPerHour: 180,
            eTokPerHour: 5_400_000,
            eTokPerCall: 6_800,
          },
        ],
        tailCalls: [{ at: 245_000, eTok: 6_400 }],
        tailActions: [],
      },
      accepted: true,
    },
    {
      name: "rejects a non-numeric weight",
      steh: { ...stehV2Base, weights: { hit: "0.02", miss: 1, out: 4 } },
      accepted: false,
    },
    {
      name: "rejects negative hit weight",
      steh: { ...stehV2Base, weights: { hit: -0.01, miss: 1, out: 4 } },
      accepted: false,
    },
    {
      name: "rejects zero or negative miss weight",
      steh: { ...stehV2Base, weights: { hit: 0.02, miss: 0, out: 4 } },
      accepted: false,
    },
    {
      name: "rejects negative out weight",
      steh: { ...stehV2Base, weights: { hit: 0.02, miss: 1, out: -1 } },
      accepted: false,
    },
    {
      name: "rejects a non-finite breakdown term",
      steh: {
        ...stehV2Base,
        breakdown: { ...stehV2Base.breakdown, missTail: Number.NaN },
      },
      accepted: false,
    },
    {
      name: "rejects an unknown balance zone",
      steh: {
        ...stehV2Base,
        epochBalance: { ...stehV2Base.epochBalance, balanceZone: "drifting" },
      },
      accepted: false,
    },
    {
      name: "rejects a non-numeric callsPerHour",
      steh: {
        ...stehV2Base,
        sealedWindows: [
          { ...stehV2Base.sealedWindows[0], callsPerHour: "fast" },
        ],
      },
      accepted: false,
    },
    {
      name: "rejects a non-string tail-call runId",
      steh: {
        ...stehV2Base,
        tailCalls: [{ ...stehV2Base.tailCalls[0], runId: 9 }],
      },
      accepted: false,
    },
    {
      name: "rejects a non-numeric tail-call token count",
      steh: {
        ...stehV2Base,
        tailCalls: [{ ...stehV2Base.tailCalls[0], inputTokens: "many" }],
      },
      accepted: false,
    },
    {
      name: "accepts all v2.1 optional pacing, rawTokens, actionQuality, and subagent fields",
      steh: {
        ...stehV2Base,
        windowMs: 300_000,
        tailSlackMs: 30_000,
        maxGapMs: 900_000,
        quietWindows: 2,
        onlineMs: 1_200_000,
        sealedWindows: [
          {
            ...stehV2Base.sealedWindows[0],
            rawTokens: { cacheHit: 50_000, cacheMiss: 5_000, output: 1_000 },
            quietBefore: 1,
          },
        ],
        tailActions: [
          { at: 246_000, count: 6, dispatches: 1, rejected: 0, operationId: "tb_seq" },
        ],
        rawTokens: { cacheHit: 50_000, cacheMiss: 5_000, output: 1_000 },
        actionQuality: {
          dispatches: 3,
          units: 10,
          rejected: 1,
          stepsPerDispatch: 5,
          rejectRate: 0.3333,
        },
        subagent: {
          calls: 2,
          totalETok: 4_000,
          eTokShare: 0.15,
          rawTokens: { cacheHit: 1_000, cacheMiss: 2_000, output: 500 },
          latestAt: 250_000,
        },
      },
      accepted: true,
    },
    {
      name: "rejects negative tailAction dispatches",
      steh: {
        ...stehV2Base,
        tailActions: [{ at: 246_000, count: 1, dispatches: -1 }],
      },
      accepted: false,
    },
    {
      name: "rejects negative tailAction rejected count",
      steh: {
        ...stehV2Base,
        tailActions: [{ at: 246_000, count: 0, rejected: -1 }],
      },
      accepted: false,
    },
    {
      name: "rejects negative sealedWindow quietBefore",
      steh: {
        ...stehV2Base,
        sealedWindows: [{ ...stehV2Base.sealedWindows[0], quietBefore: -1 }],
      },
      accepted: false,
    },
    {
      name: "rejects non-positive windowMs",
      steh: { ...stehV2Base, windowMs: 0 },
      accepted: false,
    },
    {
      name: "rejects out-of-range subagent eTokShare",
      steh: {
        ...stehV2Base,
        subagent: {
          calls: 1,
          totalETok: 100,
          eTokShare: 1.5,
          rawTokens: { cacheHit: 0, cacheMiss: 100, output: 0 },
        },
      },
      accepted: false,
    },
    {
      name: "rejects negative rawTokens cacheHit",
      steh: {
        ...stehV2Base,
        rawTokens: { cacheHit: -1, cacheMiss: 100, output: 0 },
      },
      accepted: false,
    },
  ])("$name", ({ steh, accepted }) => {
    if (accepted) {
      expect(
        parseSessionDetail({ ...sessionDetailSample, steh }).steh
      ).toEqual(steh);
    } else {
      expect(() =>
        parseSessionDetail({ ...sessionDetailSample, steh })
      ).toThrow(ResponseValidationError);
    }
  });
});

describe("supportsBlueprints capability validation", () => {
  it("parses boolean supportsBlueprints on catalog entries and session states and rejects non-booleans", () => {
    const catalogBase = {
      packageId: "ludens.stellaris",
      packageVersion: "0.1.0",
      adapterId: "stellaris",
      gameId: "stellaris",
      moduleId: "@ludensagent/stellaris-adapter",
      runtimeVersion: "0.1.0",
      moduleDigest: "m1",
      manifestDigest: "f1",
      state: "enabled",
      allowlist: null,
      upgradeAvailable: false,
    };
    expect(
      parseCatalogEntry({ ...catalogBase, supportsBlueprints: false }).supportsBlueprints
    ).toBe(false);
    expect(
      parseCatalogEntry({ ...catalogBase, supportsBlueprints: true }).supportsBlueprints
    ).toBe(true);
    expect(() =>
      parseCatalogEntry({ ...catalogBase, supportsBlueprints: "yes" })
    ).toThrow(ResponseValidationError);

    expect(
      parseSessionState({ ...sessionStateSample, supportsBlueprints: false }).supportsBlueprints
    ).toBe(false);
    expect(
      parseSessionState({ ...sessionStateSample, supportsBlueprints: true }).supportsBlueprints
    ).toBe(true);
    expect(() =>
      parseSessionState({ ...sessionStateSample, supportsBlueprints: 1 })
    ).toThrow(ResponseValidationError);
  });
});

describe("developer evaluation response validation", () => {
  it("parses valid SessionEvaluationView payloads and supportsEvaluation capability flags", () => {
    const parsed = parseSessionEvaluation(sessionEvaluationSample);
    expect(parsed.supported).toBe(true);
    expect(parsed.latest?.overall.score).toBe(68.4);
    expect(parsed.latest?.dimensions[1]?.score).toBeNull();
    expect(parsed.latest?.dimensions[1]?.status).toBe("unavailable");
    expect(parsed.latest?.locales?.["zh"]?.overallLabel).toBe("综合分");
    expect(parsed.latest?.locales?.["zh"]?.metadataValues?.["difficulty"]).toBe("少尉");
    expect(parsed.history).toHaveLength(1);

    const withoutLocales = parseSessionEvaluation({
      ...sessionEvaluationSample,
      latest: { ...sessionEvaluationSample.latest, locales: undefined },
    });
    expect(withoutLocales.latest?.locales).toBeUndefined();

    expect(
      parseSessionEvaluation({
        sessionKey: "alpha",
        supported: false,
        latest: null,
        history: [],
        updatedAt: null,
      }).supported
    ).toBe(false);

    expect(
      parseSessionState({ ...sessionStateSample, supportsEvaluation: true }).supportsEvaluation
    ).toBe(true);
    expect(() =>
      parseSessionState({ ...sessionStateSample, supportsEvaluation: "yes" })
    ).toThrow(ResponseValidationError);
  });

  it.each([
    {
      name: "invalid schemaVersion",
      input: {
        ...sessionEvaluationSample,
        latest: { ...sessionEvaluationSample.latest, schemaVersion: 2 },
      },
    },
    {
      name: "invalid provenance",
      input: {
        ...sessionEvaluationSample,
        latest: { ...sessionEvaluationSample.latest, provenance: "guessed" },
      },
    },
    {
      name: "invalid sourceKind",
      input: {
        ...sessionEvaluationSample,
        latest: { ...sessionEvaluationSample.latest, sourceKind: "manual" },
      },
    },
    {
      name: "invalid diagnostic severity",
      input: {
        ...sessionEvaluationSample,
        latest: {
          ...sessionEvaluationSample.latest,
          diagnostics: [{ severity: "fatal", code: "x", title: "x", detail: "x" }],
        },
      },
    },
    {
      name: "non-numeric history score",
      input: {
        ...sessionEvaluationSample,
        history: [{ ...sessionEvaluationSample.history[0], score: "high" }],
      },
    },
    {
      name: "blank locale tag",
      input: {
        ...sessionEvaluationSample,
        latest: { ...sessionEvaluationSample.latest, locales: { "  ": {} } },
      },
    },
    {
      name: "malformed locale dimension overlay",
      input: {
        ...sessionEvaluationSample,
        latest: {
          ...sessionEvaluationSample.latest,
          locales: { zh: { dimensions: { l1: { label: 123 } } } },
        },
      },
    },
    {
      name: "malformed locale metadataLabels",
      input: {
        ...sessionEvaluationSample,
        latest: {
          ...sessionEvaluationSample.latest,
          locales: { zh: { metadataLabels: { difficulty: 99 } } },
        },
      },
    },
  ])("rejects $name", ({ input }) => {
    expect(() => parseSessionEvaluation(input)).toThrow(ResponseValidationError);
  });
});

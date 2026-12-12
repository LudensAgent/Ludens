import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  CandidateView,
  ExactSkillView,
  RegistryContext,
  RegistryEvidenceRecord,
  RegistrySkillSummary,
  SkillDefinition,
  TrialRecord,
} from "@ludensagent/capabilities/registry";
import {
  createCatalogHygieneDetector,
  createExecutionLifecycleObservation,
  createRegistryLearningDetectorRegistrations,
  createSkillLifecycleReader,
  createSkillUnderperformingDetector,
  createUntriedCandidateDetector,
  type RegistryFact,
  type SkillLifecycleRegistryPort,
} from "@ludensagent/composition/skill-lifecycle";
import type {
  LearningDetector,
  LearningDetectorContext,
  LearningFact,
  LearningSignal,
} from "@ludensagent/composition/learning-signals";

const START = Date.parse("2026-11-20T00:00:00.000Z");
const MINUTE = 60_000;
const GAME_VERSION = { scheme: "gridworld.semver", value: "1.0.0" };

function fakeHash(label: string): string {
  const hex = Buffer.from(label, "utf8").toString("hex");
  return `sha256:${hex.padEnd(64, "0").slice(0, 64)}`;
}

const HASH_A = fakeHash("a");
const HASH_B = fakeHash("b");
const REF_A: SkillRef = {
  namespace: "n",
  skillId: "a",
  version: "1",
  contentHash: HASH_A,
};
const REF_B: SkillRef = {
  namespace: "n",
  skillId: "b",
  version: "1",
  contentHash: HASH_B,
};
const CONTEXT: RegistryContext = {
  actorId: "composition",
  source: "test",
  permissions: ["registry.read", "registry.candidate.read"],
  readableNamespaces: ["n"],
};

type LifecycleRecord = ExactSkillView["lifecycle"][number];
type SkillRelease = ExactSkillView["releases"][number];

function context(onlineAt: number): LearningDetectorContext {
  return { sessionKey: "s", onlineAt, wallAt: START + onlineAt };
}

function registryFact(at: number, data: RegistryFact): LearningFact {
  return { source: "registry", at, data };
}

function sessionRun(at: number): LearningFact {
  return {
    source: "session",
    at,
    data: { kind: "run_finished", runId: `r${at}` },
  };
}

function lifecycleRecord(
  overrides: Partial<LifecycleRecord> = {}
): LifecycleRecord {
  return {
    lifecycleId: "lc-1",
    objectType: "candidate",
    objectId: "cand-1",
    ref: REF_A,
    operation: "create_candidate",
    fromStatus: null,
    toStatus: "open",
    actorId: "agent",
    source: "test",
    mutationId: "m-1",
    recordedAt: new Date(START).toISOString(),
    aggregateRevision: 1,
    reason: null,
    evidenceRefs: [],
    ...overrides,
  };
}

function trialRecord(
  trialId: string,
  outcome: TrialRecord["outcome"]
): TrialRecord {
  return {
    trialId,
    ref: REF_A,
    contentHash: HASH_A,
    outcome,
    environment: { gameVersion: GAME_VERSION, environmentRevision: null },
    evidenceRefs: [],
    recordedBy: "agent",
    source: "test",
    recordedAt: new Date(START).toISOString(),
    mutationId: `${trialId}-m`,
  };
}

function releaseRecord(overrides: Partial<SkillRelease> = {}): SkillRelease {
  return {
    releaseId: "rel-1",
    ref: REF_A,
    releaseRevision: 1,
    origin: { type: "candidate", candidateRevision: 1 },
    publishedBy: "agent",
    source: "test",
    publishedAt: new Date(START).toISOString(),
    validationRecordIds: ["validation-1"],
    trialRecordIds: ["trial-1"],
    dependencyLock: [],
    policyRef: null,
    status: "active",
    mutationId: "release-m",
    aggregateRevision: 1,
    ...overrides,
  };
}

function candidateView(
  overrides: Partial<CandidateView> = {}
): CandidateView {
  return {
    candidate: {
      candidateId: "cand-1",
      namespace: "n",
      skillId: "a",
      candidateRevision: 1,
      ref: REF_A,
      createdBy: "agent",
      source: "test",
      createdAt: new Date(START).toISOString(),
      changeSummary: "test",
      aggregateRevision: 1,
    },
    status: "open",
    definition: {} as never,
    lineage: {
      lineageId: "lineage-1",
      candidateId: "cand-1",
      candidateRevision: 1,
      ref: REF_A,
      relation: "derived-from",
      sources: [REF_B],
      createdBy: "agent",
      source: "test",
      createdAt: new Date(START).toISOString(),
      aggregateRevision: 1,
    },
    validationRecordIds: ["validation-1"],
    trialRecordIds: ["trial-1"],
    ...overrides,
  };
}

function definitionFor(ref: SkillRef): SkillDefinition {
  const ir = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "call",
      callId: "call",
      target: REF_B,
      inputs: {},
    },
    outputs: {},
  };
  return {
    kind: "derived",
    namespace: ref.namespace,
    skillId: ref.skillId,
    version: ref.version,
    contentSchemaVersion: 1,
    contentHash: ref.contentHash,
    gameVersionRequirement: {
      type: "exact",
      scheme: "gridworld.semver",
      value: "1.0.0",
    },
    description: "test definition",
    inputContract: { id: "input", version: "1" },
    outputContract: { id: "output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "artifact",
        version: "1",
        content: JSON.stringify(ir),
      },
    },
    dependencyRefs: [REF_B],
    lineage: { relation: "derived-from", sources: [REF_B] },
  };
}

function exactView(overrides: Partial<ExactSkillView> = {}): ExactSkillView {
  return {
    definition: {} as never,
    baseRegistration: null,
    releases: [releaseRecord()],
    lifecycle: [lifecycleRecord()],
    defaultReleaseId: "rel-1",
    aggregateRevision: 1,
    ...overrides,
  };
}

function createPort(): {
  readonly calls: string[];
  readonly exactRefs: SkillRef[];
  readonly registry: {
    getCatalogRevision: () => Promise<number>;
    listAuthorized: (scope: unknown, context: RegistryContext) => Promise<unknown[]>;
    getExact: (ref: SkillRef, context: RegistryContext) => Promise<ExactSkillView>;
    getCandidate: (namespace: string, skillId: string, revision: number, context: RegistryContext) => Promise<CandidateView>;
    getEvidenceRecord: (
      recordId: string,
      context: RegistryContext
    ) => Promise<RegistryEvidenceRecord | null>;
  };
  bump(): void;
} {
  const calls: string[] = [];
  const exactRefs: SkillRef[] = [];
  let revision = 1;
  return {
    calls,
    exactRefs,
    registry: {
      async getCatalogRevision() {
        calls.push("getCatalogRevision");
        return revision;
      },
      async listAuthorized(_scope, _context) {
        calls.push("listAuthorized");
        return [
          {
            kind: "derived",
            namespace: "n",
            skillId: "a",
            version: "1",
            contentHash: HASH_A,
            candidateRevision: 1,
          },
        ];
      },
      async getExact(_ref, _context) {
        calls.push("getExact");
        exactRefs.push(_ref);
        return exactView({
          releases: [
            releaseRecord({
              validationRecordIds: ["validation-1", "missing-validation"],
            }),
          ],
        });
      },
      async getCandidate(_namespace, _skillId, _revision, _context) {
        calls.push("getCandidate");
        return candidateView();
      },
      async getEvidenceRecord(recordId) {
        calls.push("getEvidenceRecord");
        if (recordId === "trial-1") {
          return trialRecord("trial-1", "observed");
        }
        if (recordId === "validation-1") {
          return {
            validationId: "validation-1",
            ref: REF_A,
            contentHash: HASH_A,
            validatorId: "validator",
            validatorVersion: "1",
            status: "passed",
            diagnostics: [],
            evidenceRefs: [],
            recordedBy: "agent",
            source: "test",
            recordedAt: new Date(START).toISOString(),
            mutationId: "validation-m",
          };
        }
        return null;
      },
    },
    bump() {
      revision += 1;
    },
  };
}

function createPagedPort() {
  const summaries: RegistrySkillSummary[] = [
    ...["a", "b", "c", "d", "e", "f"].map((skillId) => ({
      ...REF_A,
      kind: "base" as const,
      skillId,
      contentHash: fakeHash(skillId),
    })),
    ...[1, 2, 3, 4, 5].map((candidateRevision) => ({
      ...REF_A,
      kind: "derived" as const,
      skillId: "z_cand",
      version: String(candidateRevision),
      contentHash: fakeHash(`z-${candidateRevision}`),
      candidateRevision,
    })),
  ];
  const reads: string[] = [];
  let revision = 1;
  let releaseStatus: SkillRelease["status"] = "active";
  const registry: SkillLifecycleRegistryPort = {
    async getCatalogRevision() {
      reads.push("revision");
      return revision;
    },
    async listAuthorized() {
      reads.push("list");
      return summaries;
    },
    async getExact(ref) {
      const label = `${ref.skillId}@${ref.version}`;
      reads.push(label);
      return exactView({
        lifecycle: [lifecycleRecord({ ref, lifecycleId: label, objectId: label })],
        releases:
          label === "z_cand@1"
            ? [releaseRecord({
                ref,
                status: releaseStatus,
                validationRecordIds: [],
                trialRecordIds: [],
              })]
            : [],
      });
    },
    async getCandidate(namespace, skillId, candidateRevision) {
      const ref = {
        namespace,
        skillId,
        version: String(candidateRevision),
        contentHash: fakeHash(`z-${candidateRevision}`),
      };
      return candidateView({
        candidate: {
          ...candidateView().candidate,
          namespace,
          skillId,
          candidateRevision,
          ref,
        },
        status: candidateRevision === 5 ? "open" : "superseded",
        lineage: null,
        validationRecordIds: [],
        trialRecordIds: [],
      });
    },
    async getEvidenceRecord() {
      return null;
    },
  };
  return {
    registry,
    reads,
    bump() {
      revision += 1;
    },
    deprecateRelease() {
      releaseStatus = "deprecated";
      revision += 1;
    },
  };
}

describe("skill lifecycle", () => {
  it("projects lifecycle events and registry facts from read-only calls", async () => {
    const port = createPort();
    const reader = createSkillLifecycleReader({
      registry: port.registry as never,
      context: CONTEXT,
      namespaces: ["n"],
      clock: () => START,
    });
    const first = await reader.poll();
    assert.ok(
      first.observations.some(
        (observation) =>
          observation.source === "registry" &&
          observation.operation === "create"
      )
    );
    assert.ok(
      first.observations.some(
        (observation) => observation.operation === "trial"
      )
    );
    const kinds = first.facts.map(
      (fact) => (fact.data as RegistryFact).kind
    );
    assert.ok(kinds.includes("candidate"));
    assert.ok(kinds.includes("trial"));
    assert.ok(kinds.includes("release"));
    assert.ok(kinds.includes("catalog"));
    assert.ok(
      first.facts.every(
        (fact) => fact.source === "registry" && fact.at === START
      )
    );
    for (const method of [
      "getCatalogRevision",
      "listAuthorized",
      "getExact",
      "getCandidate",
      "getEvidenceRecord",
    ]) {
      assert.ok(port.calls.includes(method), method);
    }
    for (const ref of port.exactRefs) {
      assert.deepEqual(Object.keys(ref).sort(), [
        "contentHash",
        "namespace",
        "skillId",
        "version",
      ]);
    }

    const second = await reader.poll();
    assert.deepEqual(second, { observations: [], facts: [] });

    port.bump();
    const third = await reader.poll();
    assert.equal(third.observations.length, 0);
    assert.ok(
      third.facts.some(
        (fact) => (fact.data as RegistryFact).kind === "candidate"
      )
    );
    assert.ok(
      !third.facts.some(
        (fact) => (fact.data as RegistryFact).kind === "trial"
      )
    );
  });

  it("attaches the skill definition kind to release facts", async () => {
    const baseDefinition: SkillDefinition = {
      ...definitionFor(REF_A),
      kind: "base",
      execution: { type: "base", contract: { id: "base", version: "1" } },
      lineage: null,
    };
    const cases = [
      { label: "base", definition: baseDefinition, expected: "base" },
      { label: "derived", definition: definitionFor(REF_A), expected: "derived" },
      { label: "legacy view without kind", definition: {} as never, expected: undefined },
    ] as const;
    for (const scenario of cases) {
      const reader = createSkillLifecycleReader({
        registry: {
          ...createPort().registry,
          listAuthorized: async () => [{
            kind: "derived" as const,
            namespace: REF_A.namespace,
            skillId: REF_A.skillId,
            version: REF_A.version,
            contentHash: REF_A.contentHash,
            candidateRevision: 1,
          }],
          getExact: async () => exactView({ definition: scenario.definition }),
        },
        context: CONTEXT,
        namespaces: ["n"],
        clock: () => START,
      });
      const { facts } = await reader.poll();
      const release = facts
        .map((fact) => fact.data as RegistryFact)
        .find((fact) => fact.kind === "release");
      assert.ok(release?.kind === "release", scenario.label);
      assert.equal(release.skillKind, scenario.expected, scenario.label);
    }
  });

  it("only touches read methods on the registry port", async () => {
    const port = createPort();
    const readNames = new Set([
      "getCatalogRevision",
      "listAuthorized",
      "getExact",
      "getCandidate",
      "getEvidenceRecord",
    ]);
    const guarded = new Proxy(port.registry, {
      get(target, property, receiver) {
        if (typeof property === "string" && !readNames.has(property)) {
          throw new Error(`unexpected registry access: ${property}`);
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const reader = createSkillLifecycleReader({
      registry: guarded as never,
      context: CONTEXT,
      namespaces: ["n"],
      clock: () => START,
    });
    await reader.poll();
  });

  it("scans derived heads first and rotates through the same revision", async () => {
    const port = createPagedPort();
    const reader = createSkillLifecycleReader({
      registry: port.registry,
      context: CONTEXT,
      namespaces: ["n"],
      maxRefs: 4,
    });
    const batches = [
      ["z_cand@5", "a@1", "b@1", "c@1"],
      ["d@1", "e@1", "f@1", "z_cand@1"],
      ["z_cand@2", "z_cand@3", "z_cand@4"],
    ];
    let signature: string | undefined;
    for (const [index, expected] of batches.entries()) {
      const result = await reader.poll();
      assert.deepEqual(result.observations.map((entry) => entry.objectId), expected);
      assert.deepEqual(
        port.reads.splice(0).filter((read) => read.includes("@")),
        expected
      );
      const facts = result.facts.map((fact) => fact.data as RegistryFact);
      const catalog = facts.filter((fact) => fact.kind === "catalog");
      assert.deepEqual(
        facts.filter((fact) => fact.kind === "release").map((fact) => fact.releaseId),
        index === 1 ? ["rel-1"] : []
      );
      assert.deepEqual(
        catalog.map((fact) => fact.candidateCount),
        index === 2 ? [1] : []
      );
      signature = catalog[0]?.signature;
    }

    assert.deepEqual(await reader.poll(), { observations: [], facts: [] });
    assert.deepEqual(port.reads.splice(0), ["revision"]);
    port.deprecateRelease();
    await reader.poll();
    const completed = await reader.poll();
    assert.deepEqual(port.reads.filter((read) => read.includes("@")), [
      "z_cand@5", "a@1", "b@1", "c@1", "d@1", "e@1", "f@1", "z_cand@1",
    ]);
    const facts = completed.facts.map((fact) => fact.data as RegistryFact);
    const release = facts.find((fact) => fact.kind === "release");
    assert.equal(release?.status, "deprecated");
    const catalog = facts.find((fact) => fact.kind === "catalog");
    assert.ok(catalog);
    assert.notEqual(catalog.signature, signature);
  });

  it("requires a passed latest validation for an open, unpublished candidate", async () => {
    const port = createPort();
    const passed = await port.registry.getEvidenceRecord("validation-1", CONTEXT);
    assert.ok(passed !== null && "validationId" in passed);
    const cases = [
      { label: "no validation", ids: [], ready: false },
      { label: "newer validation failed", ids: ["passed", "failed"], ready: false },
      { label: "newer record unavailable", ids: ["passed", "missing"], ready: false },
      { label: "newer validation passed", ids: ["failed", "passed"], ready: true },
      { label: "superseded", ids: ["passed"], superseded: true, ready: false },
      { label: "published", ids: ["passed"], published: true, ready: false },
    ];
    for (const scenario of cases) {
      const reader = createSkillLifecycleReader({
        registry: {
          ...port.registry,
          getExact: async () => exactView({ releases: scenario.published ? [releaseRecord()] : [] }),
          getCandidate: async () => candidateView({
            validationRecordIds: scenario.ids, trialRecordIds: [],
            status: scenario.superseded ? "superseded" : "open",
          }),
          getEvidenceRecord: async (id: string) => id === "passed" ? passed : id === "failed"
            ? { ...passed, validationId: "failed", status: "failed" as const } : null,
        } as never,
        context: CONTEXT, namespaces: ["n"], clock: () => START,
      });
      const { facts } = await reader.poll();
      const candidate = facts.map((fact) => fact.data as RegistryFact).find((fact) => fact.kind === "candidate");
      assert.equal(candidate?.readyForTrial, scenario.ready, scenario.label);
    }
  });

  it("reminds at Runs 10, 40 and 100 while the revision remains eligible", () => {
    const candidate = {
      kind: "candidate",
      ref: REF_A,
      candidateRevision: 1,
      createdAt: new Date(START).toISOString(),
      hasTrial: false,
      hasValidation: true,
      readyForTrial: true,
      mutationId: "m-1",
    } satisfies RegistryFact;
    const unready = { ...candidate, readyForTrial: false };
    const trial = {
      kind: "trial",
      ref: REF_A,
      trialId: "trial-1",
      outcome: "observed",
      recordedAt: new Date(START).toISOString(),
      mutationId: "trial-m",
    } satisfies RegistryFact;
    const scenarios = [
      { label: "eligible throughout", initial: candidate, updates: [], reminders: [10, 40, 100] },
      { label: "initially ineligible", initial: unready, updates: [], reminders: [] },
      { label: "trial received", initial: candidate, updates: [[11, trial]], reminders: [10] },
      { label: "became ineligible", initial: candidate, updates: [[11, unready]], reminders: [10] },
      {
        label: "revalidated",
        initial: candidate,
        updates: [[11, unready], [25, candidate]],
        reminders: [10, 40, 100],
      },
    ] satisfies {
      label: string;
      initial: RegistryFact;
      updates: [number, RegistryFact][];
      reminders: number[];
    }[];
    for (const { label, initial, updates, reminders } of scenarios) {
      const detector = createUntriedCandidateDetector();
      assert.deepEqual(detector.onFact(registryFact(0, initial), context(0)), []);
      const pendingUpdates = new Map<number, RegistryFact>(updates);
      for (let run = 1; run <= 120; run += 1) {
        const update = pendingUpdates.get(run);
        if (update !== undefined) {
          assert.deepEqual(detector.onFact(registryFact(run, update), context(run)), []);
        }
        const signals = detector.onFact(sessionRun(run), context(run));
        assert.deepEqual(
          signals.map((signal) => [signal.kind, signal.facts.runsSinceCandidate, signal.evidenceRefs]),
          reminders.some((threshold) => threshold === run)
            ? [["untried_candidate", run, [{ type: "registry_mutation", mutationId: "m-1" }]]]
            : [],
          `${label} at Run ${run}`
        );
      }
    }
  });

  it("resumes the remaining reminders from legacy and current snapshots", () => {
    const candidate = {
      key: `n/a@1#${HASH_A}:1`,
      ref: REF_A,
      candidateRevision: 1,
      atRun: 0,
      readyForTrial: true,
      hasTrial: false,
    };
    const scenarios = [
      { label: "legacy reported", runs: 10, saved: { reported: true }, expected: [40, 100] },
      { label: "legacy unreported", runs: 0, saved: { reported: false }, expected: [10, 40, 100] },
      { label: "current reported twice", runs: 40, saved: { reportCount: 2 }, expected: [100] },
      { label: "current ineligible", runs: 10, saved: { readyForTrial: false, reportCount: 1 }, expected: [] },
    ];
    for (const { label, runs, saved, expected } of scenarios) {
      const detector = createUntriedCandidateDetector();
      detector.restore!({ runs, candidates: [{ ...candidate, ...saved }] });
      for (let run = runs + 1; run <= 120; run += 1) {
        assert.deepEqual(
          detector.onFact(sessionRun(run), context(run)).map((signal) => signal.facts.runsSinceCandidate),
          expected.some((threshold) => threshold === run) ? [run] : [],
          `${label} at Run ${run}`
        );
      }
    }
    for (const reportCount of [-1, 1.5, 4]) {
      const detector = createUntriedCandidateDetector();
      assert.throws(
        () => detector.restore!({ runs: 10, candidates: [{ ...candidate, reportCount }] }),
        /report count is invalid/
      );
    }
  });

  it("restores the untried candidate run counter", () => {
    const first = createUntriedCandidateDetector();
    first.onFact(
      registryFact(0, {
        kind: "candidate",
        ref: REF_A,
        candidateRevision: 1,
        createdAt: new Date(START).toISOString(),
        hasTrial: false,
        hasValidation: true,
        readyForTrial: true,
      }),
      context(0)
    );
    for (let run = 1; run <= 5; run += 1) {
      first.onFact(sessionRun(run), context(run));
    }
    const second = createUntriedCandidateDetector();
    second.restore!(first.snapshot!());
    let signals: readonly LearningSignal[] = [];
    for (let run = 6; run <= 10; run += 1) {
      signals = second.onFact(sessionRun(run), context(run));
    }
    assert.equal(signals.length, 1);
  });

  it("reports an underperforming release below 25% success", () => {
    const detector = createSkillUnderperformingDetector();
    detector.onFact(
      registryFact(0, {
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "active",
        publishedAt: new Date(START).toISOString(),
        mutationId: "release-m",
      }),
      context(0)
    );
    let signals: readonly LearningSignal[] = [];
    for (let index = 0; index < 4; index += 1) {
      signals = detector.onFact(
        registryFact(index, {
          kind: "trial",
          ref: REF_A,
          trialId: `t${index}`,
          releaseId: "rel-1",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: `t${index}-m`,
        }),
        context(index)
      );
    }
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.facts.trials, 4);
    assert.equal(signals[0]!.facts.successRate, 0);

    const healthy = createSkillUnderperformingDetector();
    healthy.onFact(
      registryFact(0, {
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "active",
        publishedAt: new Date(START).toISOString(),
        mutationId: "release-m",
      }),
      context(0)
    );
    let none: readonly LearningSignal[] = [];
    for (let index = 0; index < 4; index += 1) {
      none = healthy.onFact(
        registryFact(index, {
          kind: "trial",
          ref: REF_A,
          trialId: `h${index}`,
          releaseId: "rel-1",
          outcome: index === 0 ? "observed" : "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: `h${index}-m`,
        }),
        context(index)
      );
    }
    assert.deepEqual(none, []);

    const inactive = createSkillUnderperformingDetector();
    inactive.onFact(
      registryFact(0, {
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "deprecated",
        publishedAt: new Date(START).toISOString(),
        mutationId: "release-m",
      }),
      context(0)
    );
    for (let index = 0; index < 4; index += 1) {
      assert.deepEqual(
        inactive.onFact(
          registryFact(index, {
            kind: "trial",
            ref: REF_A,
            trialId: `d${index}`,
            releaseId: "rel-1",
            outcome: "failed",
            recordedAt: new Date(START).toISOString(),
            mutationId: `d${index}-m`,
          }),
          context(index)
        ),
        []
      );
    }
  });

  it("only reports underperformance for derived or legacy releases, never base skills", () => {
    const cases = [
      { label: "base", skillKind: "base" as const, priorKind: undefined, expected: 0 },
      { label: "base after derived", skillKind: "base" as const, priorKind: "derived" as const, expected: 0 },
      { label: "derived", skillKind: "derived" as const, priorKind: undefined, expected: 1 },
      { label: "legacy omitted kind", skillKind: undefined, priorKind: undefined, expected: 1 },
    ];
    for (const scenario of cases) {
      const detector = createSkillUnderperformingDetector();
      const activeRelease = (skillKind: "base" | "derived" | undefined): RegistryFact => ({
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "active",
        publishedAt: new Date(START).toISOString(),
        mutationId: `release-${skillKind ?? "legacy"}-m`,
        ...(skillKind === undefined ? {} : { skillKind }),
      });
      if (scenario.priorKind !== undefined) {
        assert.deepEqual(
          detector.onFact(registryFact(0, activeRelease(scenario.priorKind)), context(0)),
          [],
          scenario.label
        );
      }
      detector.onFact(registryFact(0, activeRelease(scenario.skillKind)), context(0));
      let signals: readonly LearningSignal[] = [];
      for (let index = 0; index < 4; index += 1) {
        signals = detector.onFact(
          registryFact(index, {
            kind: "trial",
            ref: REF_A,
            trialId: `${scenario.label}-t${index}`,
            releaseId: "rel-1",
            outcome: "failed",
            recordedAt: new Date(START).toISOString(),
            mutationId: `${scenario.label}-m${index}`,
          }),
          context(index)
        );
      }
      assert.equal(signals.length, scenario.expected, scenario.label);
    }
  });

  it("uses L4 execution outcomes for released skills", () => {
    const detector = createSkillUnderperformingDetector();
    detector.onFact(
      registryFact(0, {
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "active",
        publishedAt: new Date(START).toISOString(),
        mutationId: "release-m",
      }),
      context(0)
    );
    const execution = (
      index: number,
      status: "completed" | "failed" | "cancelled",
      ref: SkillRef = REF_A
    ): readonly LearningSignal[] =>
      detector.onFact(
        {
          source: "execution",
          at: index,
          data: { executionId: `x${index}`, skillRef: ref, status },
        },
        context(index)
      );
    const signals: LearningSignal[] = [];
    for (let index = 0; index < 4; index += 1) {
      signals.push(...execution(index, "failed"));
    }
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.facts.origin, "l4");
    assert.deepEqual(signals[0]!.evidenceRefs, [
      { type: "execution", executionId: "x3" },
    ]);

    const healthy = createSkillUnderperformingDetector();
    healthy.onFact(
      registryFact(0, {
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "active",
        publishedAt: new Date(START).toISOString(),
        mutationId: "release-m",
      }),
      context(0)
    );
    let none: readonly LearningSignal[] = [];
    for (let index = 0; index < 4; index += 1) {
      none = healthy.onFact(
        {
          source: "execution",
          at: index,
          data: {
            executionId: `h${index}`,
            skillRef: REF_A,
            status: index < 2 ? "completed" : "failed",
          },
        },
        context(index)
      );
    }
    assert.deepEqual(none, []);

    assert.deepEqual(
      healthy.onFact(
        {
          source: "execution",
          at: 4,
          data: {
            executionId: "cancelled",
            skillRef: REF_A,
            status: "cancelled",
          },
        },
        context(4)
      ),
      []
    );
    assert.deepEqual(
      healthy.onFact(
        {
          source: "execution",
          at: 5,
          data: {
            executionId: "unreleased",
            skillRef: REF_B,
            status: "failed",
          },
        },
        context(5)
      ),
      []
    );
  });

  it("maps L4 terminal events to lifecycle observations", () => {
    const event = {
      eventId: "l4-e",
      executionId: "exec-1",
      revision: 1,
      occurredAt: START,
      type: "completed",
      summary: "done",
      status: "completed",
      resultRefs: [],
    };
    const observation = createExecutionLifecycleObservation({
      event: event as never,
      skillRef: REF_A,
    });
    assert.equal(observation?.source, "l4");
    assert.equal(observation?.operation, "execution_completed");
    assert.equal(observation?.objectId, "exec-1");
    assert.equal(
      createExecutionLifecycleObservation({
        event: { ...event, type: "progress" } as never,
        skillRef: REF_A,
      }),
      null
    );
    assert.equal(
      createExecutionLifecycleObservation({
        event: { ...event, type: "failed", status: "failed" } as never,
        skillRef: REF_A,
      })?.operation,
      "execution_failed"
    );
    assert.throws(
      () =>
        createExecutionLifecycleObservation({
          event: { ...event, occurredAt: -1 } as never,
          skillRef: REF_A,
        }),
      Error
    );
  });

  it("restores underperforming outcomes", () => {
    const first = createSkillUnderperformingDetector();
    first.onFact(
      registryFact(0, {
        kind: "release",
        ref: REF_A,
        releaseId: "rel-1",
        status: "active",
        publishedAt: new Date(START).toISOString(),
        mutationId: "release-m",
      }),
      context(0)
    );
    for (let index = 0; index < 3; index += 1) {
      first.onFact(
        registryFact(index, {
          kind: "trial",
          ref: REF_A,
          trialId: `r${index}`,
          releaseId: "rel-1",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: `r${index}-m`,
        }),
        context(index)
      );
    }
    const second = createSkillUnderperformingDetector();
    second.restore!(first.snapshot!());
    assert.equal(
      second.onFact(
        registryFact(3, {
          kind: "trial",
          ref: REF_A,
          trialId: "r3",
          releaseId: "rel-1",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: "r3-m",
        }),
        context(3)
      ).length,
      1
    );
  });

  it("reports catalog hygiene at the interval with a changed signature", () => {
    const detector = createCatalogHygieneDetector();
    const catalog = (
      at: number,
      signature: string,
      values: Partial<{
        candidateCount: number;
        conflictCount: number;
        retirableCount: number;
      }> = {}
    ): readonly LearningSignal[] =>
      detector.onFact(
        registryFact(at, {
          kind: "catalog",
          candidateCount: values.candidateCount ?? 8,
          conflictCount: values.conflictCount ?? 0,
          comparisonDifferenceCount: 0,
          retirableCount: values.retirableCount ?? 0,
          signature,
        }),
        context(at)
      );
    assert.equal(catalog(0, "s1").length, 1);
    assert.deepEqual(catalog(31 * MINUTE, "s1"), []);
    assert.equal(catalog(62 * MINUTE, "s2").length, 1);
    assert.deepEqual(
      catalog(80 * MINUTE, "s3", { candidateCount: 1, conflictCount: 0 }),
      []
    );
    assert.equal(
      catalog(92 * MINUTE, "s4", { candidateCount: 1, conflictCount: 3 })
        .length,
      1
    );
  });

  it("restores catalog hygiene state and lists registrations", () => {
    const first = createCatalogHygieneDetector();
    first.onFact(
      registryFact(0, {
        kind: "catalog",
        candidateCount: 8,
        conflictCount: 0,
        comparisonDifferenceCount: 0,
        retirableCount: 0,
        signature: "s1",
      }),
      context(0)
    );
    const second = createCatalogHygieneDetector();
    second.restore!(first.snapshot!());
    assert.deepEqual(
      second.onFact(
        registryFact(10 * MINUTE, {
          kind: "catalog",
          candidateCount: 8,
          conflictCount: 0,
          comparisonDifferenceCount: 0,
          retirableCount: 0,
          signature: "s2",
        }),
        context(10 * MINUTE)
      ),
      []
    );
    const registrations = createRegistryLearningDetectorRegistrations();
    assert.deepEqual(
      registrations.map((entry) => entry.id),
      ["untried-candidate", "skill-underperforming", "catalog-hygiene"]
    );
    assert.deepEqual(
      registrations.map((entry) => entry.create("session").id),
      registrations.map((entry) => entry.id)
    );
  });

  it("handles base summaries, missing evidence, namespace mismatch and status changes", async () => {
    let revision = 1;
    let status: "active" | "deprecated" = "active";
    const port = {
      async getCatalogRevision() {
        return revision;
      },
      async listAuthorized() {
        return [
          {
            kind: "base",
            namespace: "n",
            skillId: "base",
            version: "1",
            contentHash: HASH_B,
          },
          ...Array.from({ length: 16 }, (_, index) => ({
            kind: "derived",
            namespace: "n",
            skillId: `c${index}`,
            version: "1",
            contentHash: fakeHash(`n/c${index}`),
            candidateRevision: 1,
          })),
          {
            kind: "derived",
            namespace: "m",
            skillId: "other",
            version: "1",
            contentHash: fakeHash("m/other"),
            candidateRevision: 1,
          },
          {
            kind: "derived",
            namespace: "m",
            skillId: "other2",
            version: "1",
            contentHash: fakeHash("m/other2"),
            candidateRevision: 1,
          },
          {
            kind: "derived",
            namespace: "n",
            skillId: "b",
            version: "1",
            contentHash: HASH_B,
            candidateRevision: 1,
          },
        ];
      },
      async getExact(ref: SkillRef) {
        return exactView({
          definition:
            ref.skillId === "c2"
              ? { ...definitionFor(ref), contentHash: fakeHash("mismatch") }
              : definitionFor(ref),
          releases: [
            releaseRecord({
              ref,
              status,
              trialRecordIds: ["missing", "bad"],
            }),
          ],
          lifecycle: [],
        });
      },
      async getCandidate(namespace: string, skillId: string) {
        const ref = {
          namespace,
          skillId,
          version: "1",
          contentHash: fakeHash(`n/${skillId}`),
        };
        return candidateView({
          candidate: {
            ...candidateView().candidate,
            namespace,
            skillId,
            ref,
          },
          lineage:
            skillId === "c1"
              ? null
              : {
                  lineageId: `lineage-${skillId}`,
                  candidateId: `cand-${skillId}`,
                  candidateRevision: 1,
                  ref,
                  relation: "derived-from",
                  // A self-source makes the retirement assessment throw;
                  // other candidates compare against a different source.
                  sources: [skillId === "c0" ? ref : REF_B],
                  createdBy: "agent",
                  source: "test",
                  createdAt: new Date(START).toISOString(),
                  aggregateRevision: 1,
                },
          trialRecordIds:
            skillId === "c0"
              ? ["candidate-trial"]
              : skillId === "c3"
                ? ["trial-c3"]
                : [],
        });
      },
      async getEvidenceRecord(recordId: string) {
        if (recordId === "candidate-trial") {
          return trialRecord("candidate-trial", "observed");
        }
        if (recordId.startsWith("trial-")) {
          const skillId = recordId.slice("trial-".length);
          const ref = {
            namespace: "n",
            skillId,
            version: "1",
            contentHash: fakeHash(`n/${skillId}`),
          };
          return {
            ...trialRecord(recordId, "observed"),
            ref,
            contentHash: ref.contentHash,
          };
        }
        if (recordId === "bad") {
          return { trialId: "bad", outcome: "invalid" } as never;
        }
        return null;
      },
    };
    const reader = createSkillLifecycleReader({
      registry: port as never,
      context: CONTEXT,
      namespaces: ["n", "m"],
      clock: () => START,
      gameVersion: GAME_VERSION,
      environmentRevision: "rev-1",
    });
    const first = await reader.poll();
    assert.ok(
      first.observations.some(
        (observation) => observation.operation === "trial"
      )
    );
    const facts = first.facts.map((fact) => fact.data as RegistryFact);
    assert.equal(
      facts.filter((fact) => fact.kind === "candidate").length,
      19
    );
    assert.ok(
      facts.some(
        (fact) => fact.kind === "release" && fact.status === "active"
      )
    );
    assert.ok(
      facts.some(
        (fact) => fact.kind === "trial" && fact.trialId === "candidate-trial"
      )
    );

    revision += 1;
    status = "deprecated";
    const second = await reader.poll();
    assert.ok(
      second.facts.some((fact) => {
        const data = fact.data as RegistryFact;
        return data.kind === "release" && data.status === "deprecated";
      })
    );
  });

  it("does not consume the revision when a projection fails", async () => {
    const base = createPort();
    let fail = true;
    const port = {
      ...base.registry,
      async getExact(ref: SkillRef, ctx: RegistryContext) {
        if (fail) {
          throw new Error("projection failed");
        }
        return base.registry.getExact(ref, ctx);
      },
    };
    const reader = createSkillLifecycleReader({
      registry: port as never,
      context: CONTEXT,
      namespaces: ["n"],
      clock: () => START,
    });
    await assert.rejects(() => reader.poll(), /projection failed/);
    fail = false;
    const recovered = await reader.poll();
    assert.ok(recovered.observations.length > 0);
    assert.ok(recovered.facts.length > 0);
  });

  it("discards a projection when the catalog revision interleaves", async () => {
    const base = createPort();
    const revisions = [1, 2, 2, 2];
    const port = {
      ...base.registry,
      async getCatalogRevision() {
        return revisions.shift() ?? 2;
      },
    };
    const reader = createSkillLifecycleReader({
      registry: port as never,
      context: CONTEXT,
      namespaces: ["n"],
      clock: () => START,
    });
    const first = await reader.poll();
    assert.deepEqual(first, { observations: [], facts: [] });
    const second = await reader.poll();
    assert.ok(second.observations.length > 0);
    assert.ok(second.facts.length > 0);
  });

  it("restarts an interleaved scan and retries discarded historical reads", async () => {
    const port = createPagedPort();
    let interleaveVersion: string | undefined = "4";
    const reader = createSkillLifecycleReader({
      registry: {
        ...port.registry,
        async getExact(ref, ctx) {
          const result = await port.registry.getExact(ref, ctx);
          if (ref.skillId === "z_cand" && ref.version === interleaveVersion) {
            interleaveVersion = undefined;
            port.bump();
          }
          return result;
        },
      },
      context: CONTEXT,
      namespaces: ["n"],
      maxRefs: 4,
    });
    await reader.poll();
    await reader.poll();
    assert.deepEqual(await reader.poll(), { observations: [], facts: [] });

    port.reads.length = 0;
    const restarted = await reader.poll();
    assert.deepEqual(port.reads.filter((read) => read.includes("@")), [
      "z_cand@5", "a@1", "b@1", "c@1",
    ]);
    assert.deepEqual(restarted.observations, []);
    await reader.poll();
    const completed = await reader.poll();
    assert.deepEqual(completed.observations.map((entry) => entry.objectId), [
      "z_cand@2", "z_cand@3", "z_cand@4",
    ]);
    assert.deepEqual(
      completed.facts
        .map((fact) => fact.data as RegistryFact)
        .filter((fact) => fact.kind === "catalog")
        .map((fact) => fact.candidateCount),
      [1]
    );
    assert.deepEqual(await reader.poll(), { observations: [], facts: [] });

    port.bump();
    interleaveVersion = "1";
    await reader.poll();
    assert.deepEqual(await reader.poll(), { observations: [], facts: [] });
    port.reads.length = 0;
    await reader.poll();
    await reader.poll();
    assert.deepEqual(port.reads.filter((read) => read.includes("@")), [
      "z_cand@5", "a@1", "b@1", "c@1", "d@1", "e@1", "f@1", "z_cand@1",
    ]);
    assert.deepEqual(await reader.poll(), { observations: [], facts: [] });
  });

  it("restores populated state when a later projection fails", async () => {
    const base = createPort();
    let fail = false;
    const port = {
      ...base.registry,
      async getExact(ref: SkillRef, ctx: RegistryContext) {
        if (fail) {
          throw new Error("late projection failure");
        }
        return base.registry.getExact(ref, ctx);
      },
    };
    const reader = createSkillLifecycleReader({
      registry: port as never,
      context: CONTEXT,
      namespaces: ["n"],
      clock: () => START,
    });
    const first = await reader.poll();
    assert.ok(first.observations.length > 0);
    base.bump();
    fail = true;
    await assert.rejects(() => reader.poll(), /late projection failure/);
    fail = false;
    const second = await reader.poll();
    assert.equal(second.observations.length, 0);
    assert.ok(second.facts.length > 0);
  });

  it("validates reader options", () => {
    const port = createPort();
    assert.throws(
      () => createSkillLifecycleReader(null as never),
      Error
    );
    assert.throws(
      () =>
        createSkillLifecycleReader({
          registry: null as never,
          context: CONTEXT,
          namespaces: ["n"],
        }),
      Error
    );
    assert.throws(
      () =>
        createSkillLifecycleReader({
          registry: port.registry as never,
          context: CONTEXT,
          namespaces: [],
        }),
      Error
    );
    assert.throws(
      () =>
        createSkillLifecycleReader({
          registry: port.registry as never,
          context: CONTEXT,
          namespaces: ["n"],
          maxRefs: 0,
        }),
      Error
    );
    assert.throws(
      () =>
        createSkillLifecycleReader({
          registry: port.registry as never,
          context: CONTEXT,
          namespaces: ["n"],
          clock: 1 as never,
        }),
      Error
    );
  });

  it("bounds untried candidates and underperforming state", () => {
    const untried = createUntriedCandidateDetector();
    for (let index = 0; index < 257; index += 1) {
      untried.onFact(
        registryFact(0, {
          kind: "candidate",
          ref: { ...REF_A, skillId: `c${index}` },
          candidateRevision: 1,
          createdAt: new Date(START).toISOString(),
          hasTrial: false,
          hasValidation: true,
          readyForTrial: true,
        }),
        context(0)
      );
    }
    assert.equal(
      (untried.snapshot!() as { candidates: unknown[] }).candidates.length,
      256
    );

    const under = createSkillUnderperformingDetector();
    for (let index = 0; index < 257; index += 1) {
      under.onFact(
        registryFact(0, {
          kind: "release",
          ref: { ...REF_A, skillId: `r${index}` },
          releaseId: `rel-${index}`,
          status: "active",
          publishedAt: new Date(START).toISOString(),
          mutationId: `rel-${index}-m`,
        }),
        context(0)
      );
    }
    assert.equal(
      (under.snapshot!() as { released: unknown[] }).released.length,
      256
    );
    for (let index = 0; index < 4_097; index += 1) {
      under.onFact(
        registryFact(index, {
          kind: "trial",
          ref: REF_A,
          trialId: `t${index}`,
          releaseId: "rel-256",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: `t${index}-m`,
        }),
        context(index)
      );
    }
    const snapshot = under.snapshot!() as { seenTrials: unknown[] };
    assert.equal(snapshot.seenTrials.length, 4_096);
    assert.deepEqual(
      under.onFact(
        registryFact(4_098, {
          kind: "trial",
          ref: REF_A,
          trialId: "t4096",
          releaseId: "rel-256",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: "dup-m",
        }),
        context(4_098)
      ),
      []
    );
  });

  it("ignores malformed detector facts and snapshots", () => {
    const untried = createUntriedCandidateDetector();
    assert.deepEqual(
      untried.onFact({ source: "registry", at: 0, data: null }, context(0)),
      []
    );
    assert.deepEqual(
      untried.onFact(
        { source: "session", at: 0, data: { kind: "other" } },
        context(0)
      ),
      []
    );
    assert.deepEqual(
      untried.onFact({ source: "execution", at: 0, data: {} }, context(0)),
      []
    );
    assert.throws(
      () => untried.restore!({ runs: "x", candidates: [] }),
      Error
    );
    assert.throws(
      () => untried.restore!({ runs: 0, candidates: [null] }),
      Error
    );
    assert.throws(
      () =>
        untried.restore!({
          runs: 0,
          candidates: [
            { key: "k", ref: {}, candidateRevision: 1, atRun: 0 },
          ],
        }),
      Error
    );

    const under = createSkillUnderperformingDetector();
    assert.deepEqual(
      under.onFact({ source: "session", at: 0, data: {} }, context(0)),
      []
    );
    assert.deepEqual(
      under.onFact({ source: "registry", at: 0, data: null }, context(0)),
      []
    );
    assert.deepEqual(
      under.onFact(
        registryFact(0, {
          kind: "catalog",
          candidateCount: 0,
          conflictCount: 0,
          comparisonDifferenceCount: 0,
          retirableCount: 0,
          signature: "s",
        }),
        context(0)
      ),
      []
    );
    assert.deepEqual(
      under.onFact(
        registryFact(0, {
          kind: "trial",
          ref: REF_A,
          trialId: "t",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: "t-m",
        }),
        context(0)
      ),
      []
    );
    assert.deepEqual(
      under.onFact(
        registryFact(0, {
          kind: "trial",
          ref: REF_A,
          trialId: "t",
          releaseId: "missing",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: "t-m",
        }),
        context(0)
      ),
      []
    );
    assert.throws(
      () => under.restore!({ released: [null], outcomes: [], seenTrials: [] }),
      Error
    );
    assert.throws(
      () =>
        under.restore!({
          released: [],
          outcomes: [[1, []]],
          seenTrials: [],
        }),
      Error
    );
    assert.throws(
      () =>
        under.restore!({
          released: [],
          outcomes: [["r", ["bad"]]],
          seenTrials: [],
        }),
      Error
    );
    assert.throws(
      () =>
        under.restore!({
          released: [],
          outcomes: [],
          seenTrials: [1],
        }),
      Error
    );

    const catalog = createCatalogHygieneDetector();
    assert.deepEqual(
      catalog.onFact({ source: "session", at: 0, data: {} }, context(0)),
      []
    );
    assert.deepEqual(
      catalog.onFact({ source: "registry", at: 0, data: null }, context(0)),
      []
    );
    assert.deepEqual(
      catalog.onFact(
        registryFact(0, {
          kind: "trial",
          ref: REF_A,
          trialId: "t",
          outcome: "failed",
          recordedAt: new Date(START).toISOString(),
          mutationId: "t-m",
        }),
        context(0)
      ),
      []
    );
    assert.throws(
      () => catalog.restore!({ lastSignaledAt: "x", lastSignature: 1 }),
      Error
    );
    assert.throws(
      () => catalog.restore!({ lastSignaledAt: 0, lastSignature: "" }),
      Error
    );
    assert.throws(
      () => createCatalogHygieneDetector({ intervalMs: -1 }),
      Error
    );
    assert.throws(
      () =>
        createCatalogHygieneDetector({ candidateThreshold: 1.5 }),
      Error
    );
    assert.equal(
      catalog.onFact(
        registryFact(0, {
          kind: "catalog",
          candidateCount: 8,
          conflictCount: 0,
          comparisonDifferenceCount: 0,
          retirableCount: 0,
          signature: "after-restore",
        }),
        context(0)
      ).length,
      1
    );
  });

  it("rejects malformed detector snapshots", () => {
    const detectors: LearningDetector[] = [
      createUntriedCandidateDetector(),
      createSkillUnderperformingDetector(),
      createCatalogHygieneDetector(),
    ];
    for (const detector of detectors) {
      assert.throws(() => detector.restore!(null), Error, detector.id);
      assert.throws(() => detector.restore!([]), Error, detector.id);
    }
  });
});

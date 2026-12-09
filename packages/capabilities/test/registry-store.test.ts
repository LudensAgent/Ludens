import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  SkillDefinition,
  SkillDefinitionInput,
} from "@ludensagent/capabilities/registry";
import type {
  BaseRegistration,
  CandidateRevision,
  LifecycleRecord,
  LineageRecord,
  SkillRelease,
  TrialRecord,
  UsageRecord,
  ValidationRecord,
} from "@ludensagent/capabilities/registry/types";
import { RegistryError } from "@ludensagent/capabilities/registry";
import {
  canonicalizeJson,
  withContentHash,
} from "@ludensagent/capabilities/registry/content-hash";
import {
  skillIdentityKey,
  skillRefKey,
} from "@ludensagent/capabilities/registry/identity";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import {
  candidateKey,
  createEmptyState,
  mutationKey,
  STORE_SCHEMA_VERSION,
} from "@ludensagent/capabilities/storage/store";
import type {
  AggregateState,
  MutationReceipt,
} from "@ludensagent/capabilities/storage/store";

import { fixtureHash } from "./helpers.ts";

interface MutableState {
  schemaVersion: typeof STORE_SCHEMA_VERSION;
  registryRevision: number;
  aggregates: Record<string, AggregateState>;
  definitions: Record<string, SkillDefinition>;
  baseRegistrations: Record<string, BaseRegistration>;
  candidates: Record<string, CandidateRevision>;
  releases: Record<string, SkillRelease>;
  defaultReleases: Record<string, string>;
  lifecycle: LifecycleRecord[];
  lineages: Record<string, LineageRecord>;
  validations: Record<string, ValidationRecord>;
  trials: Record<string, TrialRecord>;
  usages: Record<string, UsageRecord>;
  mutations: Record<string, MutationReceipt>;
}

const definition = withContentHash({
  kind: "base",
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "exact",
    scheme: "fixture-build",
    value: "r1",
  },
  description: "Move to a block.",
  inputContract: { id: "fixture.move.input", version: "1" },
  outputContract: { id: "fixture.move.output", version: "1" },
  execution: {
    type: "base",
    contract: { id: "fixture.move.exec", version: "1" },
  },
  dependencyRefs: [],
  lineage: null,
});

const ref: SkillRef = {
  namespace: definition.namespace,
  skillId: definition.skillId,
  version: definition.version,
  contentHash: definition.contentHash,
};

const identity = skillIdentityKey(ref.namespace, ref.skillId);
const definitionKey = skillRefKey(ref);

function emptyState(): MutableState {
  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    registryRevision: 0,
    aggregates: {},
    definitions: {},
    baseRegistrations: {},
    candidates: {},
    releases: {},
    defaultReleases: {},
    lifecycle: [],
    lineages: {},
    validations: {},
    trials: {},
    usages: {},
    mutations: {},
  };
}

function stateWithDefinition(): MutableState {
  const state = emptyState();
  state.registryRevision = 1;
  state.aggregates[identity] = {
    revision: 1,
    candidateRevision: 0,
    releaseRevision: 0,
  };
  state.definitions[definitionKey] = definition;
  return state;
}

const derivedDefinition = withContentHash({
  kind: "derived",
  namespace: "fixture.game",
  skillId: "harvest",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "one_of",
    scheme: "fixture-build",
    values: ["r1", "r2"],
  },
  description: "Harvest a visible block.",
  inputContract: { id: "fixture.harvest.input", version: "1" },
  outputContract: { id: "fixture.harvest.output", version: "1" },
  execution: {
    type: "derived",
    artifact: {
      id: "fixture.harvest.ir",
      version: "1",
      content: '{"sequence":[]}',
    },
  },
  dependencyRefs: [ref],
  lineage: { relation: "derived-from", sources: [ref] },
});

const derivedRef: SkillRef = {
  namespace: derivedDefinition.namespace,
  skillId: derivedDefinition.skillId,
  version: derivedDefinition.version,
  contentHash: derivedDefinition.contentHash,
};

const derivedDefinitionKey = skillRefKey(derivedRef);
const derivedIdentity = skillIdentityKey(
  derivedRef.namespace,
  derivedRef.skillId,
);
const candidateId = candidateKey(derivedRef.namespace, derivedRef.skillId, 1);
const publishMutationKey = mutationKey("agent-1", "m-publish");
const recordedAt = "2026-11-17T00:00:00.000Z";

const baseRegistration: BaseRegistration = {
  registrationId: definitionKey,
  ref,
  providerId: "provider-1",
  providerRegistrationRevision: "1",
  contract: { id: "fixture.move.exec", version: "1" },
  implementation: {
    implementationId: "fixture.move.impl",
    implementationVersion: "1",
    bindingKey: "binding:fixture.move",
  },
  status: "registered",
  registeredBy: "provider-1",
  source: "fixture",
  registeredAt: recordedAt,
  aggregateRevision: 1,
};

const candidate: CandidateRevision = {
  candidateId,
  namespace: derivedRef.namespace,
  skillId: derivedRef.skillId,
  candidateRevision: 1,
  ref: derivedRef,
  createdBy: "agent-1",
  source: "fixture",
  createdAt: recordedAt,
  changeSummary: "initial candidate",
  aggregateRevision: 2,
};

const lineage: LineageRecord = {
  lineageId: "lineage-1",
  candidateId,
  candidateRevision: 1,
  ref: derivedRef,
  relation: "derived-from",
  sources: [ref],
  createdBy: "agent-1",
  source: "fixture",
  createdAt: recordedAt,
  aggregateRevision: 2,
};

const validation: ValidationRecord = {
  validationId: "validation-1",
  ref: derivedRef,
  contentHash: derivedRef.contentHash,
  validatorId: "validator-1",
  validatorVersion: "1",
  status: "passed",
  diagnostics: [],
  evidenceRefs: ["evidence:validation"],
  recordedBy: "validator-1",
  source: "fixture",
  recordedAt,
  mutationId: "m-validation",
};

const trial: TrialRecord = {
  trialId: "trial-1",
  ref: derivedRef,
  contentHash: derivedRef.contentHash,
  outcome: "observed",
  environment: {
    gameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
  },
  evidenceRefs: ["evidence:trial"],
  recordedBy: "trial-service",
  source: "fixture",
  recordedAt,
  mutationId: "m-trial",
};

const release: SkillRelease = {
  releaseId: "release-1",
  ref: derivedRef,
  releaseRevision: 1,
  origin: { type: "candidate", candidateRevision: 1 },
  publishedBy: "agent-1",
  source: "fixture",
  publishedAt: recordedAt,
  validationRecordIds: ["validation-1"],
  trialRecordIds: ["trial-1"],
  dependencyLock: [ref],
  policyRef: null,
  status: "active",
  mutationId: "m-publish",
  aggregateRevision: 2,
};

const usage: UsageRecord = {
  usageId: "usage-1",
  ref: derivedRef,
  releaseId: "release-1",
  executionId: null,
  summary: "used in a fixture execution",
  recordedBy: "agent-1",
  source: "fixture",
  recordedAt,
  mutationId: "m-usage",
};

const lifecycle: readonly LifecycleRecord[] = [
  {
    lifecycleId: "lifecycle-definition",
    objectType: "definition",
    objectId: definitionKey,
    ref,
    operation: "register",
    fromStatus: null,
    toStatus: "registered",
    actorId: "provider-1",
    source: "fixture",
    mutationId: "m-register",
    recordedAt,
    aggregateRevision: 1,
    reason: null,
    evidenceRefs: [],
  },
  {
    lifecycleId: "lifecycle-register",
    objectType: "base_registration",
    objectId: definitionKey,
    ref,
    operation: "register",
    fromStatus: null,
    toStatus: "registered",
    actorId: "provider-1",
    source: "fixture",
    mutationId: "m-register",
    recordedAt,
    aggregateRevision: 1,
    reason: null,
    evidenceRefs: [],
  },
  {
    lifecycleId: "lifecycle-candidate",
    objectType: "candidate",
    objectId: candidateId,
    ref: derivedRef,
    operation: "create_candidate",
    fromStatus: null,
    toStatus: "open",
    actorId: "agent-1",
    source: "fixture",
    mutationId: "m-candidate",
    recordedAt,
    aggregateRevision: 2,
    reason: null,
    evidenceRefs: [],
  },
  {
    lifecycleId: "lifecycle-publish",
    objectType: "release",
    objectId: "release-1",
    ref: derivedRef,
    operation: "publish",
    fromStatus: null,
    toStatus: "active",
    actorId: "agent-1",
    source: "fixture",
    mutationId: "m-publish",
    recordedAt,
    aggregateRevision: 2,
    reason: null,
    evidenceRefs: ["evidence:validation"],
  },
];

function fullState(): MutableState {
  const state = emptyState();
  state.registryRevision = 2;
  state.aggregates[identity] = {
    revision: 1,
    candidateRevision: 0,
    releaseRevision: 0,
  };
  state.aggregates[derivedIdentity] = {
    revision: 2,
    candidateRevision: 1,
    releaseRevision: 1,
  };
  state.definitions[definitionKey] = definition;
  state.definitions[derivedDefinitionKey] = derivedDefinition;
  state.baseRegistrations[definitionKey] = baseRegistration;
  state.candidates[candidateId] = candidate;
  state.lineages["lineage-1"] = lineage;
  state.validations["validation-1"] = validation;
  state.trials["trial-1"] = trial;
  state.releases["release-1"] = release;
  state.defaultReleases[derivedIdentity] = "release-1";
  state.usages["usage-1"] = usage;
  state.lifecycle.push(...lifecycle);
  state.mutations[publishMutationKey] = {
    key: publishMutationKey,
    actorId: "agent-1",
    mutationId: "m-publish",
    operation: "publish",
    fingerprint: fixtureHash("c"),
    result: { ref: derivedRef, recordIds: ["release-1"] },
  };
  state.mutations[mutationKey("provider-1", "m-register")] = {
    key: mutationKey("provider-1", "m-register"),
    actorId: "provider-1",
    mutationId: "m-register",
    operation: "register",
    fingerprint: fixtureHash("a"),
    result: { ref, recordIds: [definitionKey, "lifecycle-register"] },
  };
  return state;
}

function hashStateForTest(state: unknown): string {
  const canonical = canonicalizeJson(state, "state");
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

async function writeEnvelope(
  filePath: string,
  state: unknown,
): Promise<void> {
  await writeFile(
    filePath,
    JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      stateHash: hashStateForTest(state),
      state,
    }),
    "utf8",
  );
}

function expectCode(code: RegistryError["code"]) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof RegistryError, `expected RegistryError`);
    assert.equal(error.code, code);
    return true;
  };
}

async function withTempDir(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-registry-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("memory store serializes open, commit, close", async () => {
  const store = createMemoryRegistryStore();
  const initial = await store.open();
  assert.deepEqual(initial, createEmptyState());

  const next = stateWithDefinition();
  await store.commit(next, { expectedAggregates: { [identity]: 0 } });
  await assert.rejects(
    store.open(),
    expectCode("storage_busy"),
    "a second open must be rejected",
  );

  assert.equal(await store.readMutation("agent-1", "missing"), null);
  await assert.rejects(
    store.readMutation("", "missing"),
    expectCode("invalid_input"),
  );
  await assert.rejects(
    store.readMutation("agent-1", ""),
    expectCode("invalid_input"),
  );
  await store.close();
  const reopened = await store.open();
  assert.equal(
    reopened.definitions[definitionKey]?.contentHash,
    definition.contentHash,
  );
  await store.close();

  await assert.rejects(
    store.commit(next, { expectedAggregates: { [identity]: 0 } }),
    expectCode("storage_io_error"),
    "commit after close must fail",
  );
  await assert.rejects(
    store.readMutation("agent-1", "missing"),
    expectCode("storage_io_error"),
    "readMutation after close must fail",
  );
});

test("file store persists and recovers an exact definition", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    assert.deepEqual(await store.open(), createEmptyState());

    await store.commit(stateWithDefinition(), {
      expectedAggregates: { [identity]: 0 },
    });
    await store.close();

    const raw = await readFile(filePath, "utf8");
    const envelope = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(envelope.schemaVersion, STORE_SCHEMA_VERSION);
    assert.match(String(envelope.stateHash), /^sha256:[0-9a-f]{64}$/);

    const entries = await readdir(directory);
    assert.equal(
      entries.some((entry) => entry.endsWith(".tmp")),
      false,
      "commit must not leave temporary files",
    );
    assert.equal(entries.includes("registry.json.lock"), false);

    const reopened = createFileRegistryStore({ filePath });
    const recovered = await reopened.open();
    assert.equal(
      recovered.definitions[definitionKey]?.contentHash,
      definition.contentHash,
    );
    assert.ok(Object.isFrozen(recovered));
    await reopened.close();
  });
});

test("file store recovers a complete registry snapshot", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    await writeEnvelope(filePath, fullState());

    const store = createFileRegistryStore({ filePath });
    const recovered = await store.open();
    assert.equal(Object.keys(recovered.definitions).length, 2);
    assert.equal(recovered.releases["release-1"]?.status, "active");
    assert.equal(recovered.defaultReleases[derivedIdentity], "release-1");
    assert.equal(recovered.candidates[candidateId]?.candidateRevision, 1);
    assert.equal(recovered.lineages["lineage-1"]?.sources[0]?.skillId, "move");
    assert.equal(recovered.validations["validation-1"]?.status, "passed");
    assert.equal(recovered.trials["trial-1"]?.outcome, "observed");
    assert.equal(recovered.usages["usage-1"]?.executionId, null);
    assert.equal(recovered.mutations[publishMutationKey]?.operation, "publish");
    assert.equal(recovered.lifecycle.length, 4);
    await store.close();
  });
});

test("recovery rejects inconsistent record references", async () => {
  const cases: readonly {
    id: string;
    mutate: (state: MutableState) => void;
    code: RegistryError["code"];
  }[] = [
    {
      id: "unknown state field",
      mutate: (state) => {
        (state as unknown as Record<string, unknown>).extra = 1;
      },
      code: "storage_corrupt",
    },
    {
      id: "unsupported state schema",
      mutate: (state) => {
        (state as { schemaVersion: number }).schemaVersion = 2;
      },
      code: "unsupported_schema",
    },
    {
      id: "zero state schema",
      mutate: (state) => {
        (state as { schemaVersion: number }).schemaVersion = 0;
      },
      code: "storage_corrupt",
    },
    {
      id: "negative registry revision",
      mutate: (state) => {
        state.registryRevision = -1;
      },
      code: "storage_corrupt",
    },
    {
      id: "aggregate exceeds registry revision",
      mutate: (state) => {
        state.aggregates[identity] = {
          ...state.aggregates[identity]!,
          revision: 99,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "aggregate unknown field",
      mutate: (state) => {
        state.aggregates[identity] = {
          ...state.aggregates[identity]!,
          extra: 1,
        } as unknown as AggregateState;
      },
      code: "storage_corrupt",
    },
    {
      id: "definitions is not a map",
      mutate: (state) => {
        state.definitions = [] as unknown as Record<string, SkillDefinition>;
      },
      code: "storage_corrupt",
    },
    {
      id: "definition unknown field",
      mutate: (state) => {
        state.definitions[definitionKey] = {
          ...definition,
          extra: true,
        } as unknown as SkillDefinition;
      },
      code: "storage_corrupt",
    },
    {
      id: "definition content schema unsupported",
      mutate: (state) => {
        state.definitions[definitionKey] = {
          ...definition,
          contentSchemaVersion: 2,
        } as unknown as SkillDefinition;
      },
      code: "unsupported_schema",
    },
    {
      id: "definition content schema invalid",
      mutate: (state) => {
        state.definitions[definitionKey] = {
          ...definition,
          contentSchemaVersion: 0,
        } as unknown as SkillDefinition;
      },
      code: "storage_corrupt",
    },
    {
      id: "definition hash malformed",
      mutate: (state) => {
        state.definitions[definitionKey] = {
          ...definition,
          contentHash: "sha256:bad",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "definition semantics invalid",
      mutate: (state) => {
        state.definitions[definitionKey] = {
          ...definition,
          description: "",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "definition hash mismatch",
      mutate: (state) => {
        state.definitions[definitionKey] = {
          ...definition,
          contentHash: fixtureHash("e"),
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "definition map key mismatch",
      mutate: (state) => {
        delete state.definitions[definitionKey];
        state.definitions.wrong = definition;
      },
      code: "storage_corrupt",
    },
    {
      id: "base registration unknown field",
      mutate: (state) => {
        state.baseRegistrations[definitionKey] = {
          ...baseRegistration,
          extra: 1,
        } as unknown as BaseRegistration;
      },
      code: "storage_corrupt",
    },
    {
      id: "base registration references derived",
      mutate: (state) => {
        state.baseRegistrations[definitionKey] = {
          ...baseRegistration,
          ref: derivedRef,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "candidate id mismatch",
      mutate: (state) => {
        state.candidates[candidateId] = {
          ...candidate,
          candidateId: "other",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "candidate references base",
      mutate: (state) => {
        state.candidates[candidateId] = { ...candidate, ref };
      },
      code: "storage_corrupt",
    },
    {
      id: "candidate exceeds counters",
      mutate: (state) => {
        state.aggregates[derivedIdentity] = {
          ...state.aggregates[derivedIdentity]!,
          candidateRevision: 0,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release references missing base registration",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          origin: { type: "base", registrationId: "missing" },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release references missing candidate",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          origin: { type: "candidate", candidateRevision: 9 },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release origin tag invalid",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          origin: { type: "other" },
        } as unknown as SkillRelease;
      },
      code: "storage_corrupt",
    },
    {
      id: "release references missing validation",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          validationRecordIds: ["missing"],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "validation content hash mismatch",
      mutate: (state) => {
        state.validations["validation-1"] = {
          ...validation,
          contentHash: fixtureHash("d"),
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release references missing trial",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          trialRecordIds: ["missing"],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release dependency missing",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          dependencyLock: [{ ...ref, skillId: "missing" }],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release exceeds counters",
      mutate: (state) => {
        state.aggregates[derivedIdentity] = {
          ...state.aggregates[derivedIdentity]!,
          releaseRevision: 0,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "default release missing",
      mutate: (state) => {
        state.defaultReleases[derivedIdentity] = "missing";
      },
      code: "storage_corrupt",
    },
    {
      id: "default release wrong identity",
      mutate: (state) => {
        delete state.defaultReleases[derivedIdentity];
        state.defaultReleases[identity] = "release-1";
      },
      code: "storage_corrupt",
    },
    {
      id: "default release not active",
      mutate: (state) => {
        state.releases["release-1"] = { ...release, status: "deprecated" };
      },
      code: "storage_corrupt",
    },
    {
      id: "lineage candidate missing",
      mutate: (state) => {
        state.lineages["lineage-1"] = {
          ...lineage,
          candidateId: "missing",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lineage revision mismatch",
      mutate: (state) => {
        state.lineages["lineage-1"] = {
          ...lineage,
          candidateRevision: 9,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lineage source missing",
      mutate: (state) => {
        state.lineages["lineage-1"] = {
          ...lineage,
          sources: [{ ...ref, skillId: "missing" }],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lineage sources empty",
      mutate: (state) => {
        state.lineages["lineage-1"] = {
          ...lineage,
          sources: [],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lineage exceeds aggregate revision",
      mutate: (state) => {
        state.lineages["lineage-1"] = {
          ...lineage,
          aggregateRevision: 99,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "base registration exceeds aggregate revision",
      mutate: (state) => {
        state.baseRegistrations[definitionKey] = {
          ...baseRegistration,
          aggregateRevision: 99,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "validation id mismatch",
      mutate: (state) => {
        state.validations["validation-1"] = {
          ...validation,
          validationId: "other",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "validation ref missing",
      mutate: (state) => {
        state.validations["validation-1"] = {
          ...validation,
          ref: { ...derivedRef, skillId: "missing" },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "trial id mismatch",
      mutate: (state) => {
        state.trials["trial-1"] = { ...trial, trialId: "other" };
      },
      code: "storage_corrupt",
    },
    {
      id: "trial content hash mismatch",
      mutate: (state) => {
        state.trials["trial-1"] = {
          ...trial,
          contentHash: fixtureHash("d"),
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "trial environment invalid",
      mutate: (state) => {
        state.trials["trial-1"] = {
          ...trial,
          environment: {
            gameVersion: { scheme: "", value: "r1" },
            environmentRevision: null,
          },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "trial environment unknown field",
      mutate: (state) => {
        state.trials["trial-1"] = {
          ...trial,
          environment: {
            gameVersion: { scheme: "fixture-build", value: "r1" },
            environmentRevision: null,
            extra: 1,
          },
        } as unknown as TrialRecord;
      },
      code: "storage_corrupt",
    },
    {
      id: "usage release missing",
      mutate: (state) => {
        state.usages["usage-1"] = {
          ...usage,
          releaseId: "missing",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "usage ref mismatch",
      mutate: (state) => {
        state.usages["usage-1"] = { ...usage, ref };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle operation invalid",
      mutate: (state) => {
        state.lifecycle[0] = {
          ...state.lifecycle[0]!,
          operation: "restore",
        } as unknown as LifecycleRecord;
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle object missing",
      mutate: (state) => {
        state.lifecycle[1] = {
          ...state.lifecycle[1]!,
          objectId: "missing",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle revision exceeds aggregate",
      mutate: (state) => {
        state.lifecycle[0] = {
          ...state.lifecycle[0]!,
          aggregateRevision: 99,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation key mismatch",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          key: "wrong",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation fingerprint invalid",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          fingerprint: "bad",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation unknown field",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          extra: 1,
        } as unknown as MutationReceipt;
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation result references missing record",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          result: { ref: derivedRef, recordIds: ["missing"] },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation result ref mismatch",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          result: { ref, recordIds: ["release-1"] },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation record mutationId mismatch",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          mutationId: "other",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation result has no records",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          result: { ref: derivedRef, recordIds: [] },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "mutation result unknown field",
      mutate: (state) => {
        state.mutations[publishMutationKey] = {
          ...state.mutations[publishMutationKey]!,
          result: {
            ref: derivedRef,
            recordIds: ["release-1"],
            extra: 1,
          } as unknown as MutationReceipt["result"],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle is not an array",
      mutate: (state) => {
        state.lifecycle = "no" as unknown as LifecycleRecord[];
      },
      code: "storage_corrupt",
    },
    {
      id: "default release id is not a string",
      mutate: (state) => {
        state.defaultReleases[derivedIdentity] =
          1 as unknown as string;
      },
      code: "storage_corrupt",
    },
    {
      id: "string array is not an array",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          validationRecordIds: "no" as unknown as readonly string[],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "string array contains non-string",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          validationRecordIds: [1] as unknown as readonly string[],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "ref is malformed",
      mutate: (state) => {
        state.candidates[candidateId] = {
          ...candidate,
          ref: { ...derivedRef, contentHash: "sha256:bad" },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "ref array is not an array",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          dependencyLock: "no" as unknown as readonly SkillRef[],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "registration id mismatch",
      mutate: (state) => {
        state.baseRegistrations[definitionKey] = {
          ...baseRegistration,
          registrationId: "other",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release id mismatch",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          releaseId: "other",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lineage id mismatch",
      mutate: (state) => {
        state.lineages["lineage-1"] = {
          ...lineage,
          lineageId: "other",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "usage id mismatch",
      mutate: (state) => {
        state.usages["usage-1"] = { ...usage, usageId: "other" };
      },
      code: "storage_corrupt",
    },
    {
      id: "candidate identity mismatch",
      mutate: (state) => {
        delete state.candidates[candidateId];
        state.candidates["other-id"] = {
          ...candidate,
          candidateId: "other-id",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release base origin mismatch",
      mutate: (state) => {
        state.releases["release-1"] = {
          ...release,
          origin: { type: "base", registrationId: definitionKey },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release candidate content mismatch",
      mutate: (state) => {
        const otherDefinition = withContentHash({
          kind: "derived",
          namespace: derivedDefinition.namespace,
          skillId: derivedDefinition.skillId,
          version: derivedDefinition.version,
          gameVersionRequirement: derivedDefinition.gameVersionRequirement,
          description: "Harvest differently.",
          inputContract: derivedDefinition.inputContract,
          outputContract: derivedDefinition.outputContract,
          execution: derivedDefinition.execution,
          dependencyRefs: derivedDefinition.dependencyRefs,
          lineage: derivedDefinition.lineage,
        } as unknown as SkillDefinitionInput);
        const otherRef: SkillRef = {
          namespace: otherDefinition.namespace,
          skillId: otherDefinition.skillId,
          version: otherDefinition.version,
          contentHash: otherDefinition.contentHash,
        };
        state.definitions[skillRefKey(otherRef)] = otherDefinition;
        state.candidates[candidateId] = {
          ...candidate,
          ref: otherRef,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release validation content mismatch",
      mutate: (state) => {
        state.validations["base-validation"] = {
          ...validation,
          validationId: "base-validation",
          ref,
          contentHash: ref.contentHash,
        };
        state.releases["release-1"] = {
          ...release,
          validationRecordIds: ["validation-1", "base-validation"],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "release trial content mismatch",
      mutate: (state) => {
        state.trials["base-trial"] = {
          ...trial,
          trialId: "base-trial",
          ref,
          contentHash: ref.contentHash,
        };
        state.releases["release-1"] = {
          ...release,
          trialRecordIds: ["trial-1", "base-trial"],
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle candidate object missing",
      mutate: (state) => {
        state.lifecycle[2] = {
          ...state.lifecycle[2]!,
          objectId: "missing",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle candidate ref mismatch",
      mutate: (state) => {
        state.lifecycle[2] = {
          ...state.lifecycle[2]!,
          ref,
          aggregateRevision: 1,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle ref has no aggregate",
      mutate: (state) => {
        state.lifecycle[1] = {
          ...state.lifecycle[1]!,
          ref: { ...ref, namespace: "other.game" },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle release object missing",
      mutate: (state) => {
        state.lifecycle[3] = {
          ...state.lifecycle[3]!,
          objectId: "missing",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "candidate namespace mismatch",
      mutate: (state) => {
        state.candidates[candidateId] = {
          ...candidate,
          namespace: "other.game",
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle base registration ref mismatch",
      mutate: (state) => {
        state.lifecycle[1] = {
          ...state.lifecycle[1]!,
          ref: { ...ref, version: "1.0.1", contentHash: fixtureHash("b") },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle release ref mismatch",
      mutate: (state) => {
        const otherDefinition = withContentHash({
          kind: "derived",
          namespace: derivedDefinition.namespace,
          skillId: derivedDefinition.skillId,
          version: derivedDefinition.version,
          gameVersionRequirement: derivedDefinition.gameVersionRequirement,
          description: "Harvest another way.",
          inputContract: derivedDefinition.inputContract,
          outputContract: derivedDefinition.outputContract,
          execution: derivedDefinition.execution,
          dependencyRefs: derivedDefinition.dependencyRefs,
          lineage: derivedDefinition.lineage,
        } as unknown as SkillDefinitionInput);
        state.lifecycle[3] = {
          ...state.lifecycle[3]!,
          ref: {
            namespace: otherDefinition.namespace,
            skillId: otherDefinition.skillId,
            version: otherDefinition.version,
            contentHash: otherDefinition.contentHash,
          },
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "lifecycle revision out of order",
      mutate: (state) => {
        state.lifecycle[3] = {
          ...state.lifecycle[3]!,
          aggregateRevision: 1,
        };
      },
      code: "storage_corrupt",
    },
    {
      id: "prototype-named default key",
      mutate: (state) => {
        Object.defineProperty(state.defaultReleases, "__proto__", {
          value: "release-1",
          enumerable: true,
          configurable: true,
        });
      },
      code: "storage_corrupt",
    },
  ];

  for (const entry of cases) {
    await withTempDir(async (directory) => {
      const filePath = join(directory, "registry.json");
      const state = fullState();
      entry.mutate(state);
      await writeEnvelope(filePath, state);
      const store = createFileRegistryStore({ filePath });
      await assert.rejects(store.open(), expectCode(entry.code), entry.id);
    });
  }
});

test("file store fails closed on corrupt or unsupported snapshots", async () => {
  const cases: readonly {
    id: string;
    prepare: (filePath: string) => Promise<void>;
    code: RegistryError["code"];
  }[] = [
    {
      id: "invalid JSON",
      prepare: (filePath) => writeFile(filePath, "{", "utf8"),
      code: "storage_corrupt",
    },
    {
      id: "non-object envelope",
      prepare: (filePath) => writeFile(filePath, "[]", "utf8"),
      code: "storage_corrupt",
    },
    {
      id: "unsupported envelope schema",
      prepare: (filePath) =>
        writeFile(
          filePath,
          JSON.stringify({
            schemaVersion: 2,
            stateHash: fixtureHash("a"),
            state: {},
          }),
          "utf8",
        ),
      code: "unsupported_schema",
    },
    {
      id: "malformed state hash",
      prepare: (filePath) =>
        writeFile(
          filePath,
          JSON.stringify({
            schemaVersion: STORE_SCHEMA_VERSION,
            stateHash: "sha256:bad",
            state: emptyState(),
          }),
          "utf8",
        ),
      code: "storage_corrupt",
    },
    {
      id: "missing envelope schema",
      prepare: (filePath) =>
        writeFile(
          filePath,
          JSON.stringify({
            stateHash: fixtureHash("a"),
            state: emptyState(),
          }),
          "utf8",
        ),
      code: "storage_corrupt",
    },
    {
      id: "non-numeric envelope schema",
      prepare: (filePath) =>
        writeFile(
          filePath,
          JSON.stringify({
            schemaVersion: "1",
            stateHash: fixtureHash("a"),
            state: emptyState(),
          }),
          "utf8",
        ),
      code: "storage_corrupt",
    },
    {
      id: "unknown envelope field",
      prepare: (filePath) =>
        writeFile(
          filePath,
          JSON.stringify({
            schemaVersion: STORE_SCHEMA_VERSION,
            stateHash: fixtureHash("a"),
            state: emptyState(),
            extra: 1,
          }),
          "utf8",
        ),
      code: "storage_corrupt",
    },
    {
      id: "state is not canonical JSON",
      prepare: (filePath) =>
        writeFile(
          filePath,
          `{"schemaVersion":${STORE_SCHEMA_VERSION},"stateHash":"${fixtureHash(
            "a",
          )}","state":{"schemaVersion":${STORE_SCHEMA_VERSION},"registryRevision":-0,"aggregates":{},"definitions":{},"baseRegistrations":{},"candidates":{},"releases":{},"defaultReleases":{},"lifecycle":[],"lineages":{},"validations":{},"trials":{},"usages":{},"mutations":{}}}`,
          "utf8",
        ),
      code: "storage_corrupt",
    },
    {
      id: "state hash mismatch",
      prepare: (filePath) =>
        writeFile(
          filePath,
          JSON.stringify({
            schemaVersion: STORE_SCHEMA_VERSION,
            stateHash: fixtureHash("a"),
            state: stateWithDefinition(),
          }),
          "utf8",
        ),
      code: "storage_corrupt",
    },
    {
      id: "unsupported state schema",
      prepare: (filePath) => {
        const state = stateWithDefinition();
        (state as { schemaVersion: number }).schemaVersion = 2;
        (state as unknown as Record<string, unknown>).futureField = true;
        return writeEnvelope(filePath, state);
      },
      code: "unsupported_schema",
    },
    {
      id: "tampered definition hash",
      prepare: (filePath) => {
        const state = stateWithDefinition();
        state.definitions[definitionKey] = {
          ...definition,
          contentHash: fixtureHash("e"),
        };
        return writeEnvelope(filePath, state);
      },
      code: "storage_corrupt",
    },
    {
      id: "missing aggregate",
      prepare: (filePath) => {
        const state = stateWithDefinition();
        state.aggregates = {};
        return writeEnvelope(filePath, state);
      },
      code: "storage_corrupt",
    },
    {
      id: "default pointer to missing release",
      prepare: (filePath) => {
        const state = stateWithDefinition();
        state.defaultReleases[identity] = "missing-release";
        return writeEnvelope(filePath, state);
      },
      code: "storage_corrupt",
    },
  ];

  for (const entry of cases) {
    await withTempDir(async (directory) => {
      const filePath = join(directory, "registry.json");
      await entry.prepare(filePath);
      const store = createFileRegistryStore({ filePath });
      await assert.rejects(store.open(), expectCode(entry.code), entry.id);
      assert.equal(
        (await readdir(directory)).includes("registry.json.lock"),
        false,
        `${entry.id}: failed open must release the lock`,
      );
    });
  }
});

test("file store enforces one writer and fails closed on stale locks", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const first = createFileRegistryStore({ filePath });
    await first.open();

    const second = createFileRegistryStore({ filePath });
    await assert.rejects(
      second.open(),
      expectCode("storage_busy"),
      "a live lock must reject a second writer",
    );

    await first.close();
    const third = createFileRegistryStore({ filePath });
    await third.open();
    await third.close();

    await writeFile(
      `${filePath}.lock`,
      JSON.stringify({ pid: 999999 }),
      "utf8",
    );
    const fourth = createFileRegistryStore({ filePath });
    await assert.rejects(
      fourth.open(),
      expectCode("storage_busy"),
      "a stale lock must fail closed instead of being reclaimed",
    );
    await rm(`${filePath}.lock`, { force: true });
    await fourth.open();
    await fourth.close();

    assert.equal(
      (await readdir(directory)).includes("registry.json.lock"),
      false,
    );
  });
});

test("commit before open fails without creating a snapshot", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await assert.rejects(
      store.commit(stateWithDefinition(), {
        expectedAggregates: { [identity]: 0 },
      }),
      expectCode("storage_io_error"),
    );
    await assert.rejects(readFile(filePath, "utf8"));
    await store.close();
  });
});

test("file store serializes commits and rejects stale revisions", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await store.open();

    const first = stateWithDefinition();
    const second = stateWithDefinition();
    (second as { registryRevision: number }).registryRevision = 2;

    const results = await Promise.allSettled([
      store.commit(first, { expectedAggregates: { [identity]: 0 } }),
      store.commit(second, { expectedAggregates: { [identity]: 0 } }),
    ]);
    const fulfilled = results.filter((entry) => entry.status === "fulfilled");
    const rejected = results.filter((entry) => entry.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const reason = rejected[0]?.status === "rejected"
      ? rejected[0].reason
      : undefined;
    assert.ok(reason instanceof RegistryError);
    assert.equal(reason.code, "revision_conflict");

    await store.close();
  });
});

test("file store reads mutation receipts from the committed snapshot", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    await writeEnvelope(filePath, fullState());
    const store = createFileRegistryStore({ filePath });
    await store.open();

    const receipt = await store.readMutation("agent-1", "m-publish");
    assert.equal(receipt?.operation, "publish");
    assert.equal(receipt?.fingerprint, fixtureHash("c"));
    assert.equal(await store.readMutation("agent-1", "missing"), null);

    await store.close();
  });
});

test("file store validates state before committing", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await store.open();

    const unsupported = stateWithDefinition();
    (unsupported as { schemaVersion: number }).schemaVersion = 2;
    await assert.rejects(
      store.commit(unsupported, { expectedAggregates: { [identity]: 0 } }),
      expectCode("unsupported_schema"),
    );

    const tampered = stateWithDefinition();
    tampered.definitions[definitionKey] = {
      ...definition,
      description: "",
    };
    await assert.rejects(
      store.commit(tampered, { expectedAggregates: { [identity]: 0 } }),
      expectCode("storage_corrupt"),
    );

    await assert.rejects(readFile(filePath, "utf8"));

    await store.commit(stateWithDefinition(), {
      expectedAggregates: { [identity]: 0 },
    });
    await store.close();
  });
});

test("file store ignores leftover temporary files", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    await writeFile(
      join(directory, "registry.json.interrupted.tmp"),
      '{"partial":',
      "utf8",
    );

    const store = createFileRegistryStore({ filePath });
    assert.deepEqual(await store.open(), createEmptyState());
    await store.commit(stateWithDefinition(), {
      expectedAggregates: { [identity]: 0 },
    });
    await store.close();

    const reopened = createFileRegistryStore({ filePath });
    const recovered = await reopened.open();
    assert.equal(
      recovered.definitions[definitionKey]?.contentHash,
      definition.contentHash,
    );
    await reopened.close();
  });
});

test("memory store validates commits and expected revisions", async () => {
  const store = createMemoryRegistryStore();
  await store.open();

  const tampered = stateWithDefinition();
  tampered.definitions[definitionKey] = {
    ...definition,
    description: "",
  };
  await assert.rejects(
    store.commit(tampered, { expectedAggregates: { [identity]: 0 } }),
    expectCode("storage_corrupt"),
  );

  await store.commit(stateWithDefinition(), {
    expectedAggregates: { [identity]: 0 },
  });

  const stale = stateWithDefinition();
  (stale as { registryRevision: number }).registryRevision = 2;
  await assert.rejects(
    store.commit(stale, { expectedAggregates: { [identity]: 0 } }),
    expectCode("revision_conflict"),
  );

  await assert.rejects(
    store.commit(stateWithDefinition(), {
      expectedAggregates: { [identity]: Number.NaN },
    }),
    expectCode("invalid_input"),
  );

  await assert.rejects(
    store.commit(
      stateWithDefinition(),
      {} as unknown as { expectedAggregates: Record<string, number> },
    ),
    expectCode("invalid_input"),
  );

  const unchanged = stateWithDefinition();
  await assert.rejects(
    store.commit(unchanged, { expectedAggregates: { [identity]: 1 } }),
    expectCode("invalid_input"),
  );

  await store.close();
});

test("file store validates commit options and mutation reads", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await assert.rejects(
      store.readMutation("agent-1", "m-publish"),
      expectCode("storage_io_error"),
    );
    await store.open();
    await assert.rejects(
      store.commit(stateWithDefinition(), {
        expectedAggregates: { [identity]: Number.NaN },
      }),
      expectCode("invalid_input"),
    );
    await assert.rejects(
      store.commit(
        stateWithDefinition(),
        {} as unknown as { expectedAggregates: Record<string, number> },
      ),
      expectCode("invalid_input"),
    );
    await assert.rejects(
      store.readMutation("", "m-publish"),
      expectCode("invalid_input"),
    );
    await assert.rejects(
      store.readMutation("agent-1", ""),
      expectCode("invalid_input"),
    );
    await store.close();
  });
});

test("memory store close waits for an in-flight commit", async () => {
  const store = createMemoryRegistryStore();
  await store.open();

  const commit = store.commit(stateWithDefinition(), {
    expectedAggregates: { [identity]: 0 },
  });
  const close = store.close();
  await Promise.all([commit, close]);

  const reopened = await store.open();
  assert.equal(
    reopened.definitions[definitionKey]?.contentHash,
    definition.contentHash,
  );
  await store.close();
});

test("file store checks only declared aggregate revisions", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    await writeEnvelope(filePath, fullState());

    const store = createFileRegistryStore({ filePath });
    await store.open();
    const advance = fullState();
    advance.registryRevision = 3;
    advance.aggregates[identity] = {
      ...advance.aggregates[identity]!,
      revision: 2,
    };
    await store.commit(advance, {
      expectedAggregates: { [identity]: 1 },
    });
    await store.close();

    const reopened = createFileRegistryStore({ filePath });
    await reopened.open();

    const undeclared = fullState();
    undeclared.registryRevision = 4;
    undeclared.aggregates[identity] = {
      ...undeclared.aggregates[identity]!,
      revision: 2,
    };
    undeclared.aggregates[derivedIdentity] = {
      ...undeclared.aggregates[derivedIdentity]!,
      revision: 3,
    };
    await assert.rejects(
      reopened.commit(undeclared, {
        expectedAggregates: { [identity]: 2 },
      }),
      expectCode("invalid_input"),
    );

    await reopened.close();
  });
});

test("file store rejects aggregate rollback and removal", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await store.open();

    await store.commit(stateWithDefinition(), {
      expectedAggregates: { [identity]: 0 },
    });

    const raised = stateWithDefinition();
    raised.registryRevision = 2;
    raised.aggregates[identity] = {
      ...raised.aggregates[identity]!,
      revision: 2,
    };
    await store.commit(raised, {
      expectedAggregates: { [identity]: 1 },
    });

    const rolledBack = stateWithDefinition();
    rolledBack.registryRevision = 3;
    rolledBack.aggregates[identity] = {
      ...rolledBack.aggregates[identity]!,
      revision: 1,
    };
    await assert.rejects(
      store.commit(rolledBack, {
        expectedAggregates: { [identity]: 2 },
      }),
      expectCode("invalid_input"),
    );

    const withGhost = raised;
    withGhost.registryRevision = 3;
    withGhost.aggregates.ghost = {
      revision: 0,
      candidateRevision: 0,
      releaseRevision: 0,
    };
    await store.commit(withGhost, {
      expectedAggregates: { [identity]: 2, ghost: 0 },
    });

    const removed = stateWithDefinition();
    removed.registryRevision = 4;
    removed.aggregates[identity] = {
      ...removed.aggregates[identity]!,
      revision: 2,
    };
    await assert.rejects(
      store.commit(removed, {
        expectedAggregates: { [identity]: 2, ghost: 0 },
      }),
      expectCode("invalid_input"),
    );

    await store.close();
  });
});

test("file store close waits for an in-flight commit", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await store.open();

    const commit = store.commit(stateWithDefinition(), {
      expectedAggregates: { [identity]: 0 },
    });
    const close = store.close();
    await Promise.all([commit, close]);

    assert.equal(
      (await readdir(directory)).includes("registry.json.lock"),
      false,
    );

    const reopened = createFileRegistryStore({ filePath });
    const recovered = await reopened.open();
    assert.equal(
      recovered.definitions[definitionKey]?.contentHash,
      definition.contentHash,
    );
    await reopened.close();
  });
});

test("file store requires commits to advance the registry revision", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    await writeEnvelope(filePath, fullState());
    const store = createFileRegistryStore({ filePath });
    await store.open();
    await assert.rejects(
      store.commit(fullState(), {
        expectedAggregates: {
          [identity]: 1,
          [derivedIdentity]: 2,
        },
      }),
      expectCode("invalid_input"),
    );
    await store.close();
  });
});

test("file store rejects invalid options and I/O failures", async () => {
  assert.throws(
    () => createFileRegistryStore({ filePath: "" }),
    expectCode("invalid_input"),
  );

  await withTempDir(async (directory) => {
    const unreadable = join(directory, "snapshot-directory");
    await mkdir(unreadable);
    const unreadableStore = createFileRegistryStore({ filePath: unreadable });
    await assert.rejects(
      unreadableStore.open(),
      expectCode("storage_io_error"),
    );
    await assert.rejects(readFile(`${unreadable}.lock`, "utf8"));

    const target = join(directory, "target.json");
    const store = createFileRegistryStore({ filePath: target });
    await store.open();
    await mkdir(target);
    const failure = await store
      .commit(stateWithDefinition(), {
        expectedAggregates: { [identity]: 0 },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    assert.ok(failure instanceof RegistryError);
    assert.equal(failure.code, "storage_io_error");
    assert.equal(
      failure.detail.commitState,
      "unknown",
      "a failed rename has an unknown commit outcome",
    );
    await assert.rejects(
      store.readMutation("agent-1", "m-publish"),
      expectCode("storage_io_error"),
      "an unknown outcome must close the store until reconciled",
    );
    assert.equal(
      (await readdir(directory)).some((entry) => entry.endsWith(".tmp")),
      false,
      "failed commit must remove its temporary file",
    );
    await store.close();
    await rm(target, { recursive: true, force: true });
  });
});

test("file store treats malformed live locks as busy", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const lockPath = `${filePath}.lock`;

    await writeFile(lockPath, "{not-json", "utf8");
    const store = createFileRegistryStore({ filePath });
    await assert.rejects(store.open(), expectCode("storage_busy"));

    await writeFile(lockPath, JSON.stringify({ pid: "1" }), "utf8");
    await assert.rejects(store.open(), expectCode("storage_busy"));

    await rm(lockPath, { force: true });
    await mkdir(lockPath);
    await assert.rejects(store.open(), expectCode("storage_busy"));

    await rm(lockPath, { recursive: true, force: true });
    await writeFile(lockPath, JSON.stringify({ pid: 0 }), "utf8");
    const recovered = createFileRegistryStore({ filePath });
    await assert.rejects(recovered.open(), expectCode("storage_busy"));
    await rm(lockPath, { force: true });
    await recovered.open();
    await recovered.close();
  });
});

test("file store rejects a second open on the same instance", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await store.open();
    await assert.rejects(store.open(), expectCode("storage_busy"));
    await store.close();
  });
});

test("file store reports invalid paths and lock release failures", async () => {
  await withTempDir(async (directory) => {
    const invalidPath = join(directory, "bad\u0000name.json");
    const invalidStore = createFileRegistryStore({ filePath: invalidPath });
    await assert.rejects(
      invalidStore.open(),
      expectCode("storage_io_error"),
    );

    const blocker = join(directory, "blocker");
    await writeFile(blocker, "file", "utf8");
    const blockedStore = createFileRegistryStore({
      filePath: join(blocker, "registry.json"),
    });
    await assert.rejects(
      blockedStore.open(),
      expectCode("storage_io_error"),
    );

    const filePath = join(directory, "registry.json");
    const store = createFileRegistryStore({ filePath });
    await store.open();
    await rm(`${filePath}.lock`, { force: true });
    await mkdir(`${filePath}.lock`);
    await assert.rejects(store.close(), expectCode("storage_io_error"));
    await rm(`${filePath}.lock`, { recursive: true, force: true });
  });
});

test("file store retries transient Windows EPERM/EBUSY/EACCES rename errors without closing", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "registry.json");
    const { rename: fsRename } = await import("node:fs/promises");
    let failures = 0;
    const store = createFileRegistryStore({
      filePath,
      async rename(from, to) {
        if (failures < 3) {
          failures += 1;
          const code = failures === 1 ? "EPERM" : failures === 2 ? "EBUSY" : "EACCES";
          throw Object.assign(new Error(`transient ${code}`), { code });
        }
        await fsRename(from, to);
      },
    });
    const initial = await store.open();
    const next = {
      ...initial,
      registryRevision: initial.registryRevision + 1,
    };
    await store.commit(next, { expectedAggregates: {} });
    assert.equal(failures, 3);
    await store.close();
  });
});

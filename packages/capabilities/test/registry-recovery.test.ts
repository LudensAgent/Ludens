import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

const writerScript = `
import { createSkillRegistry } from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";

const filePath = process.env.LUDENS_REGISTRY_FILE;
const provider = {
  actorId: "provider-1",
  source: "restart",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
    "registry.lifecycle",
  ],
  providerId: "provider-1",
};
const agent = {
  actorId: "agent-1",
  source: "restart",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ],
};
const publisher = {
  actorId: "publisher-1",
  source: "restart",
  permissions: ["registry.read", "registry.publish"],
};

let sequence = 0;
const registry = createSkillRegistry({
  store: createFileRegistryStore({ filePath }),
  clock: () => "2026-11-17T00:00:00.000Z",
  idFactory: () => \`id-\${(sequence += 1)}\`,
  lockedClosureValidator: { validate: () => ({ status: "valid" }) },
});
await registry.open();

const baseInput = {
  kind: "base",
  namespace: "restart.game",
  skillId: "move",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "exact",
    scheme: "restart-build",
    value: "r1",
  },
  description: "Move to a block.",
  inputContract: { id: "restart.move.input", version: "1" },
  outputContract: { id: "restart.move.output", version: "1" },
  execution: {
    type: "base",
    contract: { id: "restart.move.exec", version: "1" },
  },
  dependencyRefs: [],
  lineage: null,
};
const hashedBase = withContentHash(baseInput);
const baseRef = {
  namespace: hashedBase.namespace,
  skillId: hashedBase.skillId,
  version: hashedBase.version,
  contentHash: hashedBase.contentHash,
};
await registry.registerBase(
  {
    definition: baseInput,
    providerRegistrationRevision: "1",
    contract: { id: "restart.move.exec", version: "1" },
    implementation: {
      implementationId: "restart.move.impl",
      implementationVersion: "1",
      bindingKey: "binding:restart.move",
    },
    mutationId: "m-register",
    expectedRevision: 0,
  },
  provider,
);
await registry.recordValidation(
  {
    ref: baseRef,
    validatorId: "validator-1",
    validatorVersion: "1",
    status: "passed",
    evidenceRefs: ["evidence:base"],
    mutationId: "m-validation-base",
    expectedRevision: 1,
  },
  provider,
);

const candidateInput = {
  kind: "derived",
  namespace: "restart.game",
  skillId: "harvest",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "one_of",
    scheme: "restart-build",
    values: ["r1", "r2"],
  },
  description: "Harvest a block.",
  inputContract: { id: "restart.harvest.input", version: "1" },
  outputContract: { id: "restart.harvest.output", version: "1" },
  execution: {
    type: "derived",
    artifact: {
      id: "restart.harvest.ir",
      version: "1",
      content: '{"sequence":[]}',
    },
  },
  dependencyRefs: [baseRef],
  lineage: { relation: "derived-from", sources: [baseRef] },
};
const created = await registry.createCandidate(
  {
    definition: candidateInput,
    changeSummary: "restart candidate",
    mutationId: "m-candidate",
    expectedRevision: 0,
  },
  agent,
);
await registry.recordValidation(
  {
    ref: created.ref,
    validatorId: "validator-1",
    validatorVersion: "1",
    status: "passed",
    evidenceRefs: ["evidence:candidate"],
    mutationId: "m-validation-candidate",
    expectedRevision: 1,
  },
  provider,
);
await registry.recordTrial(
  {
    ref: created.ref,
    outcome: "observed",
    environment: {
      gameVersion: { scheme: "restart-build", value: "r1" },
      environmentRevision: "env-1",
    },
    evidenceRefs: ["evidence:trial"],
    mutationId: "m-trial",
    expectedRevision: 2,
  },
  agent,
);

const baseRelease = await registry.publish(
  {
    target: { type: "base", ref: baseRef },
    policyRef: "policy:restart",
    mutationId: "m-publish-base",
    expectedRevision: 2,
  },
  publisher,
);
const candidateRelease = await registry.publish(
  {
    target: {
      type: "candidate",
      namespace: "restart.game",
      skillId: "harvest",
      candidateRevision: 1,
    },
    mutationId: "m-publish-candidate",
    expectedRevision: 3,
  },
  publisher,
);
await registry.recordUsage(
  {
    ref: created.ref,
    releaseId: candidateRelease.recordIds[0],
    executionId: "exec-1",
    summary: "used after publish",
    mutationId: "m-usage",
    expectedRevision: 4,
  },
  agent,
);
await registry.close();

process.stdout.write(
  JSON.stringify({
    baseRef,
    candidateRef: created.ref,
    baseReleaseId: baseRelease.recordIds[0],
    candidateReleaseId: candidateRelease.recordIds[0],
    candidatePublishLifecycleId: candidateRelease.recordIds[1],
  }),
);
`;

const readerScript = `
import { createSkillRegistry } from "@ludensagent/capabilities/registry";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";

const filePath = process.env.LUDENS_REGISTRY_FILE;
const baseRef = JSON.parse(process.env.LUDENS_BASE_REF);
const candidateRef = JSON.parse(process.env.LUDENS_CANDIDATE_REF);
const reader = {
  actorId: "reader-1",
  source: "restart",
  permissions: ["registry.read"],
};
const agent = {
  actorId: "agent-1",
  source: "restart",
  permissions: ["registry.read", "registry.candidate.read"],
};
const publisher = {
  actorId: "publisher-1",
  source: "restart",
  permissions: ["registry.read"],
};

const registry = createSkillRegistry({
  store: createFileRegistryStore({ filePath }),
});
await registry.open();
const baseView = await registry.getExact(baseRef, reader);
const candidateView = await registry.getExact(candidateRef, reader);
const candidate = await registry.getCandidate(
  "restart.game",
  "harvest",
  1,
  agent,
);
const receipt = await registry.getMutation(
  "m-publish-candidate",
  publisher,
);
await registry.close();

const store = createFileRegistryStore({ filePath });
const state = await store.open();
await store.close();

process.stdout.write(
  JSON.stringify({
    baseHash: baseView.definition.contentHash,
    baseReleaseStatus: baseView.releases[0]?.status,
    baseDefaultRelease: baseView.defaultReleaseId,
    candidateHash: candidateView.definition.contentHash,
    candidateReleaseStatus: candidateView.releases[0]?.status,
    candidateDefaultRelease: candidateView.defaultReleaseId,
    candidateStatus: candidate.status,
    lineageRelation: candidate.lineage?.relation,
    lineageSources: candidate.lineage?.sources,
    validationCount: Object.keys(state.validations).length,
    trialCount: Object.keys(state.trials).length,
    usageCount: Object.keys(state.usages).length,
    lifecycleCount: state.lifecycle.length,
    defaultPointerCount: Object.keys(state.defaultReleases).length,
    receiptOperation: receipt?.operation,
    receiptRecordIds: receipt?.recordIds,
  }),
);
`;

test("an independent process recovers registry facts after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-registry-e3-"));
  const filePath = join(directory, "registry.json");

  try {
    const written = JSON.parse(
      execFileSync(
        process.execPath,
        ["--input-type=module", "-e", writerScript],
        {
          cwd: packageDirectory,
          env: { ...process.env, LUDENS_REGISTRY_FILE: filePath },
          encoding: "utf8",
        },
      ).trim(),
    );

    const summary = JSON.parse(
      execFileSync(
        process.execPath,
        ["--input-type=module", "-e", readerScript],
        {
          cwd: packageDirectory,
          env: {
            ...process.env,
            LUDENS_REGISTRY_FILE: filePath,
            LUDENS_BASE_REF: JSON.stringify(written.baseRef),
            LUDENS_CANDIDATE_REF: JSON.stringify(written.candidateRef),
          },
          encoding: "utf8",
        },
      ).trim(),
    );

    assert.equal(summary.baseHash, written.baseRef.contentHash);
    assert.equal(summary.baseReleaseStatus, "active");
    assert.equal(summary.baseDefaultRelease, written.baseReleaseId);
    assert.equal(summary.candidateHash, written.candidateRef.contentHash);
    assert.equal(summary.candidateReleaseStatus, "active");
    assert.equal(summary.candidateDefaultRelease, written.candidateReleaseId);
    assert.equal(summary.candidateStatus, "open");
    assert.equal(summary.lineageRelation, "derived-from");
    assert.deepEqual(summary.lineageSources, [written.baseRef]);
    assert.equal(summary.validationCount, 2);
    assert.equal(summary.trialCount, 1);
    assert.equal(summary.usageCount, 1);
    assert.equal(summary.lifecycleCount, 4);
    assert.equal(summary.defaultPointerCount, 2);
    assert.equal(summary.receiptOperation, "publish");
    assert.deepEqual(summary.receiptRecordIds, [
      written.candidateReleaseId,
      written.candidatePublishLifecycleId,
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

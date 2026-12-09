/**
 * Fixture-level composition tests. Local envelopes and helpers model future
 * domain shapes only; they are not production contracts. Shared behavior is
 * exercised through the public contract parsers.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseDomainOperationDeclaration,
  parseEvidenceRef,
  parseProvenance,
  parseResourceDiagnostics,
  parseResourceRef,
  parseResourceScope,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";

function sameDependency(
  left: { ref: ResourceRef; epoch: string },
  right: { ref: ResourceRef; epoch: string },
): boolean {
  return (
    left.epoch === right.epoch &&
    left.ref.providerId === right.ref.providerId &&
    left.ref.resourceType === right.ref.resourceType &&
    left.ref.resourceId === right.ref.resourceId &&
    left.ref.revision === right.ref.revision &&
    left.ref.contentHash === right.ref.contentHash
  );
}

function isPinned(ref: ResourceRef): boolean {
  return ref.revision !== undefined || ref.contentHash !== undefined;
}

test("opaque revisions and epochs keep exact dependencies distinct", () => {
  const v7 = parseResourceRef({
    providerId: "fixture.projects:design",
    resourceType: "fixture.project.blueprint",
    resourceId: "blueprint:house",
    revision: "v7",
    contentHash: "sha256:v7",
  });
  const v8 = parseResourceRef({ ...v7, revision: "v8" });
  const sameRevisionDifferentHash = parseResourceRef({
    ...v7,
    contentHash: "sha256:v7-other",
  });
  const worldR4 = parseResourceRef({
    providerId: "fixture.spatial:facts",
    resourceType: "fixture.spatial.window",
    resourceId: "site-1",
    revision: "r4",
  });
  const beforeReset = { ref: worldR4, epoch: "world-epoch-7" };
  const afterReset = { ref: worldR4, epoch: "world-epoch-8" };

  assert.equal(
    sameDependency({ ref: v7, epoch: "e1" }, { ref: v8, epoch: "e1" }),
    false,
  );
  assert.equal(sameDependency(beforeReset, afterReset), false);
  assert.equal(
    sameDependency(
      { ref: v7, epoch: "e1" },
      { ref: sameRevisionDifferentHash, epoch: "e1" },
    ),
    false,
  );
  assert.equal(v7.revision, "v7");
  assert.equal(v8.revision, "v8");
  assert.equal(worldR4.revision, "r4");
});

function resolveExact(
  versions: readonly ResourceRef[],
  requested: ResourceRef,
): { readonly status: "resolved"; readonly ref: ResourceRef }
  | { readonly status: "unavailable" } {
  if (!isPinned(requested)) {
    return { status: "unavailable" };
  }
  const match = versions.find(
    (candidate) =>
      candidate.revision === requested.revision &&
      candidate.contentHash === requested.contentHash,
  );
  return match === undefined
    ? { status: "unavailable" }
    : { status: "resolved", ref: match };
}

test("fixture wrappers keep missing anchors discovery-only and avoid latest fallback", () => {
  const discovered = parseResourceRef({
    providerId: "fixture.projects:design",
    resourceType: "fixture.project.blueprint",
    resourceId: "blueprint:house",
  });
  const pinned = parseResourceRef({
    ...discovered,
    revision: "v7",
  });
  const latest = parseResourceRef({
    ...discovered,
    revision: "v8",
  });
  const versions = [latest];

  assert.equal(isPinned(discovered), false);
  assert.equal(isPinned(pinned), true);
  assert.deepEqual(resolveExact(versions, discovered), {
    status: "unavailable",
  });
  assert.deepEqual(resolveExact(versions, pinned), {
    status: "unavailable",
  });
  assert.deepEqual(resolveExact(versions, latest), {
    status: "resolved",
    ref: latest,
  });
});

test("project ownership and world evidence scope remain separate", () => {
  const projectScope = parseResourceScope({
    type: "project",
    projectId: "project:1",
  });
  const worldScope = parseResourceScope({
    type: "world",
    worldId: "world:1",
  });
  const siteEvidence = parseEvidenceRef({
    id: "evidence:site-r4",
    source: {
      providerId: "fixture.spatial:facts",
      resourceType: "fixture.spatial.window",
      resourceId: "site-1",
      revision: "r4",
    },
    relation: "observed_at",
  });

  assert.notDeepEqual(projectScope, worldScope);
  assert.equal(siteEvidence.source.revision, "r4");
  // Holding an evidence ref does not turn project scope into world permission.
  assert.deepEqual(projectScope, { type: "project", projectId: "project:1" });
});

test("domain role stays local when provenance kind is the same", () => {
  const goalProvenance = parseProvenance({
    kind: "user_supplied",
    recordedAt: 100,
    sourceId: "user:brief",
  });
  const observationProvenance = parseProvenance({
    kind: "user_supplied",
    recordedAt: 101,
    sourceId: "user:photo",
  });
  const desiredDesign = { role: "desired-design", provenance: goalProvenance };
  const progressEvidence = {
    role: "progress-evidence",
    provenance: observationProvenance,
  };

  assert.equal(desiredDesign.provenance.kind, progressEvidence.provenance.kind);
  assert.notEqual(desiredDesign.role, progressEvidence.role);
});

test("complete diagnostics do not absorb local undetermined facts", () => {
  const diagnostics = parseResourceDiagnostics({
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  });
  const spatialAssessment = {
    status: "undetermined" as const,
    covered: ["site:shape"],
    unread: ["site:subsurface"],
  };

  assert.equal(diagnostics.completeness, "complete");
  assert.equal(spatialAssessment.status, "undetermined");
  assert.deepEqual(spatialAssessment.unread, ["site:subsurface"]);
});

test("borrowed fixtures release only their own subscription and do not execute", () => {
  const borrowedService = {
    closed: false,
    close() {
      this.closed = true;
    },
  };
  const subscription = {
    released: false,
    release() {
      this.released = true;
    },
  };
  const factsPort = {
    borrowedService,
    describe() {
      return {
        operations: [
          parseDomainOperationDeclaration({
            operationId: "fixture.spatial.readWindow",
            contractVersion: "1.0.0",
            inputSchema: {
              schemaId: "fixture.spatial.ref",
              revision: "r1",
            },
            outputSchema: {
              schemaId: "fixture.spatial.window",
              revision: "r2",
            },
          }),
        ],
      };
    },
    subscribe() {
      return () => {
        subscription.release();
      };
    },
  };

  const unsubscribe = factsPort.subscribe();
  unsubscribe();
  assert.equal(subscription.released, true);
  assert.equal(borrowedService.closed, false);
  assert.equal("close" in factsPort, false);
  assert.equal(
    factsPort.describe().operations[0]?.operationId,
    "fixture.spatial.readWindow",
  );
  borrowedService.close();
  assert.equal(borrowedService.closed, true);
});

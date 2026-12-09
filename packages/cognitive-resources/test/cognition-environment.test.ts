import assert from "node:assert/strict";
import { test } from "node:test";

import {
  appendFacilityHistory,
  assessMaintenanceState,
  assessOperationalState,
  assessProductionState,
  compareFacilityStructures,
  createFacilityIdentity,
  createFacilityStructure,
  createImprovementCandidate,
  createMaintenanceCandidate,
  diagnoseFault,
  type FacilityComponent,
  type FacilityIdentity,
} from "@ludensagent/cognitive-resources/cognition";
import { evidence, expectInvalid } from "./cognition-test-helpers.ts";

const SPATIAL_ENTITY = {
  providerId: "spatial",
  resourceType: "entity",
  resourceId: "field-1",
  revision: "r1",
};
const BLUEPRINT = {
  providerId: "cognitive",
  resourceType: "blueprint",
  resourceId: "blueprint-1",
  revision: "rev-7",
};
const WATER = {
  providerId: "world",
  resourceType: "material",
  resourceId: "water",
};
const MEMORY = {
  providerId: "memory",
  resourceType: "episode",
  resourceId: "repair-2026-11-18",
  revision: "r1",
};

function identity(
  overrides: Partial<FacilityIdentity> = {},
): FacilityIdentity {
  return {
    id: "facility-1",
    projectId: "project-1",
    ownerScope: { type: "project", projectId: "project-1" },
    domain: "agriculture",
    facilityType: "irrigated-field",
    spatialRefs: [SPATIAL_ENTITY],
    recognitionEvidence: [evidence("recognition")],
    recognizedAt: 1,
    confidence: { kind: "qualitative", level: "medium" },
    status: "confirmed",
    lifecycle: "active",
    ...overrides,
  };
}

function component(
  id: string,
  kind = "plot",
  observedState: FacilityComponent["observedState"] = "present",
): FacilityComponent {
  return {
    id,
    kind,
    name: id,
    spatialRefs: [SPATIAL_ENTITY],
    observedState,
    evidence: [evidence(id)],
  };
}

test("facility identity is evidence-backed and separate from spatial entities", () => {
  const facility = createFacilityIdentity(identity());
  assert.notEqual(facility.id, SPATIAL_ENTITY.resourceId);
  assert.deepEqual(facility.spatialRefs, [SPATIAL_ENTITY]);
  expectInvalid(
    () =>
      createFacilityIdentity(
        identity({ status: "confirmed", recognitionEvidence: [] }),
      ),
    "facility.recognitionEvidence",
    "confirmed without evidence",
  );
  const candidate = createFacilityIdentity(
    identity({ status: "candidate", recognitionEvidence: [] }),
  );
  assert.equal(candidate.status, "candidate");
  expectInvalid(
    () =>
      createFacilityIdentity({
        ...identity(),
        unexpected: true,
      } as never),
    "facility.unexpected",
    "unknown identity field",
  );
  assert.ok(Object.isFrozen(facility.spatialRefs));
  assert.ok(Object.isFrozen(facility.recognitionEvidence));
  const assessed = createFacilityIdentity(
    identity({
      currentAssessmentRef: {
        providerId: "cognitive",
        resourceType: "assessment",
        resourceId: "assessment-1",
        revision: "r1",
      },
      note: "recognized from two observations",
    }),
  );
  assert.equal(assessed.currentAssessmentRef?.resourceId, "assessment-1");
  assert.equal(assessed.note, "recognized from two observations");
  const withoutProject = createFacilityIdentity(
    identity({ id: "facility-2", projectId: undefined }),
  );
  assert.equal(withoutProject.projectId, undefined);
});

test("environment constructors reject missing identity, duplicates and bad refs", () => {
  expectInvalid(
    () => createFacilityIdentity(identity({ id: "" })),
    "facility.id",
    "empty facility id",
  );
  const base = createFacilityStructure({
    facilityId: "f",
    components: [component("a"), component("b")],
    relations: [],
    unknownComponentKinds: [],
    evidence: [],
    asOf: 1,
  });
  expectInvalid(
    () =>
      createFacilityStructure({
        ...base,
        components: [component("a"), component("a")],
      }),
    "structure.components",
    "duplicate component",
  );
  expectInvalid(
    () =>
      createFacilityStructure({
        ...base,
        relations: [
          {
            id: "r",
            kind: "feeds",
            fromComponentId: "a",
            toComponentId: "b",
            evidence: [],
          },
          {
            id: "r",
            kind: "feeds",
            fromComponentId: "a",
            toComponentId: "b",
            evidence: [],
          },
        ],
      }),
    "structure.relations",
    "duplicate relation",
  );
});

test("facility structure references components and preserves unknowns", () => {
  const structure = createFacilityStructure({
    facilityId: "facility-1",
    components: [
      component("soil"),
      component("water", "irrigation", "unknown"),
    ],
    relations: [
      {
        id: "flow",
        kind: "irrigates",
        fromComponentId: "water",
        toComponentId: "soil",
        evidence: [evidence("flow")],
      },
    ],
    unknownComponentKinds: ["drainage"],
    evidence: [evidence("structure")],
    asOf: 1,
  });
  assert.equal(structure.components[1]?.observedState, "unknown");
  assert.deepEqual(structure.unknownComponentKinds, ["drainage"]);
  expectInvalid(
    () =>
      createFacilityStructure({
        ...structure,
        relations: [
          {
            id: "bad",
            kind: "supports",
            fromComponentId: "missing",
            toComponentId: "soil",
            evidence: [],
          },
        ],
      }),
    "structure.relations",
    "relation to missing component",
  );
  expectInvalid(
    () =>
      createFacilityStructure({
        ...structure,
        unknownComponentKinds: ["drainage", "drainage"],
      }),
    "structure.unknownComponentKinds",
    "duplicate unknown kind",
  );
});

test("structure changes are derived from two observations without mutation", () => {
  const before = createFacilityStructure({
    facilityId: "facility-1",
    components: [component("soil"), component("water", "irrigation")],
    relations: [
      {
        id: "flow",
        kind: "irrigates",
        fromComponentId: "water",
        toComponentId: "soil",
        evidence: [evidence("flow")],
      },
    ],
    unknownComponentKinds: ["drainage"],
    evidence: [
      {
        ...evidence("before"),
        source: {
          ...evidence("before").source,
          revision: "r1",
          contentHash: "hash-1",
        },
      },
      {
        id: "no-excerpt",
        source: {
          providerId: "world:test",
          resourceType: "observation",
          resourceId: "obs-raw",
        },
        relation: "supports",
      },
    ],
    asOf: 1,
  });
  const after = createFacilityStructure({
    facilityId: "facility-1",
    components: [
      component("soil", "plot", "unavailable"),
      component("channel", "irrigation"),
    ],
    relations: [
      {
        id: "new-flow",
        kind: "irrigates",
        fromComponentId: "channel",
        toComponentId: "soil",
        evidence: [evidence("new-flow")],
      },
    ],
    unknownComponentKinds: ["pump"],
    coverage: { status: "complete" },
    evidence: [evidence("after"), evidence("before")],
    asOf: 2,
  });
  const change = compareFacilityStructures(before, after);
  assert.deepEqual(change.addedComponentIds, ["channel"]);
  assert.deepEqual(change.removedComponentIds, ["water"]);
  assert.deepEqual(change.stateChanges, [
    { componentId: "soil", previous: "present", current: "unavailable" },
  ]);
  assert.deepEqual(change.addedRelationIds, ["new-flow"]);
  assert.deepEqual(change.removedRelationIds, ["flow"]);
  assert.deepEqual(change.addedUnknownComponentKinds, ["pump"]);
  assert.deepEqual(change.removedUnknownComponentKinds, ["drainage"]);
  assert.equal(change.evidence.length, 4);
  assert.equal(change.previousAsOf, 1);
  assert.equal(change.currentAsOf, 2);
  // Partial coverage cannot prove removal; the component stays unconfirmed.
  const partial = compareFacilityStructures(before, {
    ...after,
    coverage: {
      status: "partial",
      unobservedSpatialRefs: [SPATIAL_ENTITY],
    },
  });
  assert.deepEqual(partial.removedComponentIds, []);
  assert.deepEqual(partial.unconfirmedAbsentComponentIds, ["water"]);
  assert.deepEqual(partial.removedRelationIds, []);
  assert.deepEqual(partial.unconfirmedAbsentRelationIds, ["flow"]);
  // The change is a new record; both observations keep their components.
  assert.equal(before.components.length, 2);
  assert.equal(after.components.length, 2);
  expectInvalid(
    () =>
      compareFacilityStructures(before, {
        ...after,
        facilityId: "other",
      }),
    "structure.facilityId",
    "mismatched facility",
  );
  expectInvalid(
    () =>
      compareFacilityStructures(before, {
        ...after,
        asOf: 0,
      }),
    "structure.asOf",
    "observation moved backwards",
  );
});

test("operational state separates unknown, stale, degraded and damaged", () => {
  assert.equal(
    assessOperationalState("f", []).status,
    "unknown",
  );
  assert.equal(
    assessOperationalState("f", [
      { id: "o1", status: "unknown", observedAt: 1, evidence: [] },
    ]).status,
    "unknown",
  );
  const stale = assessOperationalState(
    "f",
    [{ id: "o1", status: "operational", observedAt: 1, evidence: [] }],
    { now: 10, staleAfterMs: 5 },
  );
  assert.equal(stale.status, "stale");
  assert.equal(stale.reasons[0], "all operational observations are stale");
  // An observation explicitly marked stale is stale evidence, not unknown.
  assert.equal(
    assessOperationalState("f", [
      { id: "o1", status: "stale", observedAt: 10, evidence: [] },
    ]).status,
    "stale",
  );
  assert.equal(
    assessOperationalState("f", [
      { id: "o1", status: "stale", observedAt: 10, evidence: [] },
      { id: "o2", status: "operational", observedAt: 11, evidence: [] },
    ]).status,
    "operational",
  );
  expectInvalid(
    () =>
      assessOperationalState(
        "f",
        [{ id: "o1", status: "operational", observedAt: 1, evidence: [] }],
        { now: 10 },
      ),
    "options",
    "now without staleAfterMs",
  );
  expectInvalid(
    () =>
      assessOperationalState(
        "f",
        [{ id: "o1", status: "operational", observedAt: 1, evidence: [] }],
        { now: Number.POSITIVE_INFINITY, staleAfterMs: 5 },
      ),
    "options.now",
    "non-finite now",
  );
  expectInvalid(
    () =>
      assessOperationalState(
        "f",
        [{ id: "o1", status: "operational", observedAt: 1, evidence: [] }],
        { now: 10, staleAfterMs: -1 },
      ),
    "options.staleAfterMs",
    "negative staleAfterMs",
  );

  const damaged = assessOperationalState("f", [
    { id: "o1", status: "operational", observedAt: 2, evidence: [] },
    { id: "o2", status: "damaged", observedAt: 3, evidence: [] },
  ]);
  assert.equal(damaged.status, "damaged");

  const conflict = assessOperationalState("f", [
    { id: "o1", status: "operational", observedAt: 2, evidence: [] },
    { id: "o2", status: "inactive", observedAt: 3, evidence: [] },
  ]);
  assert.equal(conflict.status, "degraded");
  assert.equal(conflict.reasons.length, 1);

  // An unknown observation prevents claiming a complete operational state.
  const mixedUnknown = assessOperationalState("f", [
    { id: "o1", status: "operational", observedAt: 2, evidence: [] },
    { id: "o2", status: "unknown", observedAt: 3, evidence: [] },
  ]);
  assert.equal(mixedUnknown.status, "unknown");
  assert.ok(mixedUnknown.reasons.includes(
    "operational and unknown observations are mixed",
  ));
  // A definite adverse state remains adverse despite another unknown.
  assert.equal(
    assessOperationalState("f", [
      { id: "o1", status: "damaged", observedAt: 2, evidence: [] },
      { id: "o2", status: "unknown", observedAt: 3, evidence: [] },
    ]).status,
    "damaged",
  );
});

test("production state keeps input availability and observed output distinct", () => {
  const unknownInput = assessProductionState(
    "f",
    [{ resource: WATER, status: "unknown", evidence: [] }],
    { observedAt: 1, observedOutput: 4, evidence: [] },
  );
  assert.equal(unknownInput.status, "unknown");

  const blocked = assessProductionState(
    "f",
    [
      {
        resource: WATER,
        status: "unavailable",
        evidence: [evidence("dry")],
      },
    ],
    { observedAt: 1, observedOutput: 0, evidence: [] },
  );
  assert.equal(blocked.status, "blocked");

  const productive = assessProductionState(
    "f",
    [
      {
        resource: WATER,
        status: "available",
        reason: "reservoir is full",
        evidence: [],
      },
    ],
    {
      observedAt: 2,
      observedOutput: 4,
      expectedOutput: 10,
      unit: "wheat",
      throughput: 0.5,
      cycleMs: 120_000,
      downtimeMs: 0,
      evidence: [evidence("harvest")],
    },
  );
  assert.equal(productive.status, "productive");
  assert.equal(productive.observedOutput, 4);
  assert.equal(productive.expectedOutput, 10);
  assert.equal(productive.status === "productive", true);
  assert.equal(productive.availability[0]?.reason, "reservoir is full");

  const idle = assessProductionState(
    "f",
    [{ resource: WATER, status: "available", evidence: [] }],
    { observedAt: 2, observedOutput: 0, evidence: [] },
  );
  assert.equal(idle.status, "idle");

  assert.equal(
    assessProductionState("f", [], undefined).status,
    "unknown",
  );
  assert.equal(
    assessProductionState(
      "f",
      [{ resource: WATER, status: "stale", evidence: [] }],
      { observedAt: 2, observedOutput: 1, evidence: [] },
    ).status,
    "stale",
  );
  const noOutput = assessProductionState(
    "f",
    [{ resource: WATER, status: "available", evidence: [] }],
    { observedAt: 2, evidence: [] },
  );
  assert.equal(noOutput.status, "unknown");

  const stale = assessProductionState(
    "f",
    [{ resource: WATER, status: "available", evidence: [] }],
    { observedAt: 1, observedOutput: 1, evidence: [] },
    { now: 10, staleAfterMs: 2 },
  );
  assert.equal(stale.status, "stale");
});

test("maintenance state never treats repair evidence as verified recovery", () => {
  assert.equal(assessMaintenanceState("f", []).status, "unknown");
  const repair = assessMaintenanceState("f", [
    {
      id: "repair",
      kind: "repair-evidence",
      observedAt: 1,
      evidence: [evidence("repair")],
    },
  ]);
  assert.equal(repair.status, "inspection-required");
  const defect = assessMaintenanceState("f", [
    {
      id: "defect",
      kind: "known-defect",
      observedAt: 2,
      evidence: [evidence("defect")],
    },
    {
      id: "repair",
      kind: "repair-evidence",
      observedAt: 1,
      evidence: [],
    },
  ]);
  assert.equal(defect.status, "repair-required");
  const overdue = assessMaintenanceState("f", [
    {
      id: "overdue",
      kind: "overdue",
      observedAt: 2,
      evidence: [],
    },
  ]);
  assert.equal(overdue.status, "overdue");
  const ok = assessMaintenanceState("f", [
    {
      id: "inspection",
      kind: "inspection-passed",
      observedAt: 2,
      evidence: [evidence("inspection")],
    },
  ]);
  assert.equal(ok.status, "ok");
  // A passed inspection plus an unknown signal is not a complete "ok".
  assert.equal(
    assessMaintenanceState("f", [
      {
        id: "inspection",
        kind: "inspection-passed",
        observedAt: 2,
        evidence: [evidence("inspection")],
      },
      {
        id: "unknown",
        kind: "unknown",
        observedAt: 3,
        evidence: [],
      },
    ]).status,
    "unknown",
  );
  // A definite defect still dominates an unknown signal.
  assert.equal(
    assessMaintenanceState("f", [
      {
        id: "defect",
        kind: "known-defect",
        observedAt: 2,
        evidence: [evidence("defect")],
      },
      {
        id: "unknown",
        kind: "unknown",
        observedAt: 3,
        evidence: [],
      },
    ]).status,
    "repair-required",
  );
  // A later inspection verifies recovery; an earlier one cannot.
  assert.equal(
    assessMaintenanceState("f", [
      {
        id: "repair",
        kind: "repair-evidence",
        observedAt: 1,
        evidence: [evidence("repair")],
      },
      {
        id: "inspection",
        kind: "inspection-passed",
        observedAt: 2,
        evidence: [evidence("inspection")],
      },
    ]).status,
    "ok",
  );
  assert.equal(
    assessMaintenanceState("f", [
      {
        id: "inspection",
        kind: "inspection-passed",
        observedAt: 1,
        evidence: [evidence("inspection")],
      },
      {
        id: "repair",
        kind: "repair-evidence",
        observedAt: 2,
        evidence: [evidence("repair")],
      },
    ]).status,
    "inspection-required",
  );
  const inspection = assessMaintenanceState("f", [
    {
      id: "inspection",
      kind: "inspection-required",
      observedAt: 2,
      evidence: [],
    },
  ]);
  assert.equal(inspection.status, "inspection-required");
  const withHistory = assessMaintenanceState(
    "f",
    [
      {
        id: "overdue",
        kind: "overdue",
        severity: "high",
        observedAt: 2,
        evidence: [],
        note: "past the service interval",
      },
    ],
    { historyRefs: [BLUEPRINT] },
  );
  assert.equal(withHistory.status, "overdue");
  assert.deepEqual(withHistory.historyRefs, [BLUEPRINT]);
  assert.equal(
    assessMaintenanceState("f", [
      { id: "unknown", kind: "unknown", observedAt: 2, evidence: [] },
    ]).status,
    "unknown",
  );
  const stale = assessMaintenanceState(
    "f",
    [
      {
        id: "inspection",
        kind: "inspection-passed",
        observedAt: 1,
        evidence: [],
      },
    ],
    { now: 10, staleAfterMs: 2 },
  );
  assert.equal(stale.status, "stale");
});

test("fault diagnosis keeps multiple candidates and counter-evidence", () => {
  const diagnosis = diagnoseFault({
    facilityId: "facility-1",
    symptom: "no harvest",
    diagnosedAt: 3,
    evidence: [evidence("symptom")],
    candidates: [
      {
        id: "water",
        cause: "irrigation blocked",
        status: "supported",
        confidence: { kind: "qualitative", level: "medium" },
        supporting: [evidence("dry-channel")],
        counter: [],
        requiredObservations: ["check water source"],
        impact: "irrigation cannot reach the plots",
      },
      {
        id: "soil",
        cause: "soil damaged",
        status: "hypothesis",
        confidence: { kind: "unknown" },
        supporting: [evidence("cracked-soil")],
        counter: [evidence("healthy-sample")],
        requiredObservations: ["sample more plots"],
        mitigations: ["inspect drainage"],
      },
    ],
  });
  assert.equal(diagnosis.status, "diagnosed");
  assert.equal(diagnosis.candidates.length, 2);
  assert.equal(diagnosis.candidates[1]?.counter.length, 1);
  assert.equal(diagnosis.evidence.length, 4);
  expectInvalid(
    () =>
      diagnoseFault({
        facilityId: "f",
        symptom: "x",
        diagnosedAt: 1,
        candidates: [],
      }),
    "diagnosis.candidates",
    "no candidates",
  );
  const contradicted = diagnoseFault({
    facilityId: "f",
    symptom: "x",
    diagnosedAt: 1,
    candidates: [
      {
        id: "c",
        cause: "x",
        status: "contradicted",
        confidence: { kind: "unknown" },
        supporting: [],
        counter: [evidence("counter")],
        requiredObservations: [],
      },
    ],
  });
  assert.equal(contradicted.status, "unknown");
  assert.equal(
    diagnoseFault({
      facilityId: "f",
      symptom: "x",
      diagnosedAt: 1,
      candidates: [
        {
          id: "c",
          cause: "x",
          status: "hypothesis",
          confidence: { kind: "unknown" },
          supporting: [evidence("hint")],
          counter: [],
          requiredObservations: ["observe again"],
        },
      ],
    }).status,
    "hypothesis",
  );
  expectInvalid(
    () =>
      diagnoseFault({
        facilityId: "f",
        symptom: "x",
        diagnosedAt: 1,
        candidates: [
          {
            id: "c",
            cause: "x",
            status: "contradicted",
            confidence: { kind: "unknown" },
            supporting: [],
            counter: [],
            requiredObservations: [],
          },
        ],
      }),
    "diagnosis.candidates[0].counter",
    "contradicted without counter",
  );
  expectInvalid(
    () =>
      diagnoseFault({
        facilityId: "f",
        symptom: "x",
        diagnosedAt: 1,
        candidates: [
          {
            id: "c",
            cause: "x",
            status: "supported",
            confidence: { kind: "unknown" },
            supporting: [evidence("s")],
            counter: [],
            requiredObservations: [],
          },
          {
            id: "c",
            cause: "y",
            status: "hypothesis",
            confidence: { kind: "unknown" },
            supporting: [],
            counter: [],
            requiredObservations: [],
          },
        ],
      }),
    "diagnosis.candidates[1].id",
    "duplicate candidate id",
  );
  expectInvalid(
    () =>
      diagnoseFault({
        facilityId: "f",
        symptom: "x",
        diagnosedAt: 1,
        candidates: [
          {
            id: "c",
            cause: "x",
            status: "supported",
            confidence: { kind: "unknown" },
            supporting: [],
            counter: [],
            requiredObservations: [],
          },
        ],
      }),
    "diagnosis.candidates[0].supporting",
    "supported without evidence",
  );
});

test("improvement candidates reference designs without mutating them", () => {
  const candidate = createImprovementCandidate({
    id: "improve-1",
    kind: "throughput",
    description: "add a second irrigation channel",
    references: [BLUEPRINT],
    evidence: [evidence("throughput")],
    status: "suggested",
  });
  assert.equal(candidate.status, "suggested");
  assert.deepEqual(candidate.references, [BLUEPRINT]);
  assert.ok(Object.isFrozen(candidate));
  expectInvalid(
    () =>
      createImprovementCandidate({
        ...candidate,
        status: "selected" as never,
      }),
    "improvement.status",
    "selected improvement",
  );
  expectInvalid(
    () => createImprovementCandidate({ ...candidate, id: "" }),
    "improvement",
    "empty improvement id",
  );
  expectInvalid(
    () =>
      createImprovementCandidate({
        ...candidate,
        references: [SPATIAL_ENTITY],
      }),
    "improvement.references",
    "spatial entity reference",
  );
});

test("maintenance candidates are suggestions only and never execute", () => {
  const candidate = createMaintenanceCandidate({
    id: "maintain-1",
    facilityId: "facility-1",
    description: "inspect the blocked irrigation channel",
    status: "suggested",
    urgency: "medium",
    references: [BLUEPRINT],
    evidence: [evidence("fault")],
  });
  assert.equal(candidate.status, "suggested");
  assert.equal(candidate.urgency, "medium");
  const noUrgency = createMaintenanceCandidate({
    id: "maintain-2",
    facilityId: "facility-1",
    description: "review the inspection log",
    status: "suggested",
    references: [],
    evidence: [],
  });
  assert.equal(noUrgency.urgency, undefined);
  assert.ok(Object.isFrozen(candidate));
  assert.equal(Object.hasOwn(candidate, "execute"), false);
  expectInvalid(
    () =>
      createMaintenanceCandidate({
        ...candidate,
        status: "approved" as never,
      }),
    "maintenance.status",
    "approved maintenance candidate",
  );
  expectInvalid(
    () =>
      createMaintenanceCandidate({ ...candidate, facilityId: "" }),
    "maintenance.facilityId",
    "empty facility id",
  );
  expectInvalid(
    () =>
      createMaintenanceCandidate({ ...candidate, description: "" }),
    "maintenance",
    "empty description",
  );
});

test("facility history is append-only and references evidence", () => {
  const history = appendFacilityHistory(
    { facilityId: "facility-1", events: [] },
    {
      id: "e1",
      facilityId: "facility-1",
      kind: "identity",
      at: 1,
      summary: "recognized",
      evidence: [evidence("recognition")],
      references: [SPATIAL_ENTITY],
    },
  );
  const next = appendFacilityHistory(history, {
    id: "e2",
    facilityId: "facility-1",
    kind: "maintenance",
    at: 2,
    summary: "repaired but not verified",
    evidence: [evidence("repair")],
    // History references Memory entries instead of copying them.
    references: [BLUEPRINT, MEMORY],
  });
  assert.equal(history.events.length, 1);
  assert.equal(next.events.length, 2);
  assert.deepEqual(next.events[1]?.references, [BLUEPRINT, MEMORY]);
  assert.ok(Object.isFrozen(next.events[1]?.references));
  expectInvalid(
    () =>
      appendFacilityHistory(
        { facilityId: "facility-1", events: [], unexpected: true },
        { id: "e", facilityId: "facility-1", kind: "review", at: 1,
          summary: "x", evidence: [], references: [] },
      ),
    "history.unexpected",
    "unknown initial history field",
  );
  expectInvalid(
    () =>
      appendFacilityHistory(next, {
        id: "e4",
        facilityId: "facility-1",
        kind: "review",
        at: 3,
        summary: "x",
        evidence: [],
        references: [],
        unexpected: true,
      }),
    "history.event.unexpected",
    "unknown event field",
  );
  expectInvalid(
    () =>
      appendFacilityHistory(
        {
          facilityId: "facility-1",
          events: [
            {
              id: "x",
              facilityId: "other",
              kind: "review",
              at: 1,
              summary: "x",
              evidence: [],
              references: [],
            },
          ],
        },
        { id: "e", facilityId: "facility-1", kind: "review", at: 2,
          summary: "x", evidence: [], references: [] },
      ),
    "history.events[0].facilityId",
    "initial event for another facility",
  );
  expectInvalid(
    () =>
      appendFacilityHistory(
        {
          facilityId: "facility-1",
          events: [
            { id: "x", facilityId: "facility-1", kind: "review", at: 1,
              summary: "x", evidence: [], references: [] },
            { id: "x", facilityId: "facility-1", kind: "review", at: 2,
              summary: "x", evidence: [], references: [] },
          ],
        },
        { id: "e", facilityId: "facility-1", kind: "review", at: 3,
          summary: "x", evidence: [], references: [] },
      ),
    "history.events[1].id",
    "duplicate initial event id",
  );
  expectInvalid(
    () =>
      appendFacilityHistory(next, {
        id: "e5",
        facilityId: "facility-1",
        kind: "review",
        at: -1,
        summary: "x",
        evidence: [],
        references: [],
      }),
    "history.event.at",
    "negative history time",
  );
  expectInvalid(
    () =>
      appendFacilityHistory(next, {
        id: "e6",
        facilityId: "facility-1",
        kind: "review",
        at: 3,
        summary: "",
        evidence: [],
        references: [],
      }),
    "history.event.summary",
    "empty history summary",
  );
  // Append order is not rewritten when an event describes an earlier time.
  const backfilled = appendFacilityHistory(next, {
    id: "e0",
    facilityId: "facility-1",
    kind: "review",
    at: 0,
    summary: "recorded later about an earlier observation",
    evidence: [],
    references: [],
  });
  assert.deepEqual(
    backfilled.events.map((entry) => entry.id),
    ["e1", "e2", "e0"],
  );
  expectInvalid(
    () =>
      appendFacilityHistory(next, {
        id: "e3",
        facilityId: "other",
        kind: "review",
        at: 3,
        summary: "wrong facility",
        evidence: [],
        references: [],
      }),
    "history.event.facilityId",
    "history facility mismatch",
  );
  expectInvalid(
    () =>
      appendFacilityHistory(next, {
        id: "e2",
        facilityId: "facility-1",
        kind: "review",
        at: 3,
        summary: "duplicate",
        evidence: [],
        references: [],
      }),
    "history.event.id",
    "duplicate history id",
  );
});

test("production and transport facilities share the generic core", () => {
  const production = createFacilityIdentity(
    identity({
      id: "factory-1",
      domain: "production",
      facilityType: "processing-line",
      spatialRefs: [],
    }),
  );
  const transport = createFacilityIdentity(
    identity({
      id: "road-1",
      domain: "transportation",
      facilityType: "road-link",
      spatialRefs: [SPATIAL_ENTITY],
    }),
  );
  const factoryStructure = createFacilityStructure({
    facilityId: production.id,
    components: [
      component("input", "buffer", "present"),
      component("machine", "processor", "present"),
      component("output", "buffer", "unknown"),
    ],
    relations: [
      {
        id: "feeds",
        kind: "feeds",
        fromComponentId: "input",
        toComponentId: "machine",
        evidence: [],
      },
    ],
    unknownComponentKinds: [],
    evidence: [],
    asOf: 1,
  });
  const roadStructure = createFacilityStructure({
    facilityId: transport.id,
    components: [
      component("a", "endpoint", "present"),
      component("b", "endpoint", "present"),
    ],
    relations: [
      {
        id: "connects",
        kind: "connects",
        fromComponentId: "a",
        toComponentId: "b",
        evidence: [evidence("route")],
      },
    ],
    unknownComponentKinds: ["signage"],
    evidence: [],
    asOf: 1,
  });
  const blockedRoad = assessOperationalState(transport.id, [
    {
      id: "o1",
      status: "blocked",
      observedAt: 2,
      evidence: [evidence("obstruction")],
      cause: "fallen tree",
    },
  ]);
  const productionState = assessProductionState(
    production.id,
    [{ resource: WATER, status: "available", evidence: [] }],
    { observedAt: 3, observedOutput: 5, expectedOutput: 5, evidence: [] },
  );
  assert.equal(factoryStructure.components[2]?.observedState, "unknown");
  assert.equal(roadStructure.unknownComponentKinds.length, 1);
  assert.equal(blockedRoad.status, "blocked");
  assert.ok(blockedRoad.reasons.includes("fallen tree"));
  assert.equal(productionState.status, "productive");
});

test("rangeland and storage fixtures stay in the same generic core", () => {
  const rangeland = createFacilityIdentity(
    identity({
      id: "pasture-1",
      domain: "husbandry",
      facilityType: "fenced-pasture",
      spatialRefs: [SPATIAL_ENTITY],
    }),
  );
  const storage = createFacilityIdentity(
    identity({
      id: "store-1",
      domain: "logistics",
      facilityType: "storage-room",
      spatialRefs: [SPATIAL_ENTITY],
    }),
  );
  const rangelandStructure = createFacilityStructure({
    facilityId: rangeland.id,
    components: [component("fence"), component("pasture"), component("water")],
    relations: [
      {
        id: "contains",
        kind: "contains",
        fromComponentId: "fence",
        toComponentId: "pasture",
        evidence: [],
      },
    ],
    // Animal count and capacity are not observed; they stay unknown.
    unknownComponentKinds: ["animal-count", "forage-capacity"],
    evidence: [evidence("rangeland")],
    asOf: 1,
  });
  const storageStructure = createFacilityStructure({
    facilityId: storage.id,
    components: [component("racks"), component("door", "access", "unknown")],
    relations: [],
    unknownComponentKinds: ["capacity", "contents"],
    evidence: [evidence("storage")],
    asOf: 1,
  });
  const storageOperational = assessOperationalState(storage.id, [
    { id: "door", status: "unknown", observedAt: 1, evidence: [] },
  ]);
  assert.equal(rangelandStructure.unknownComponentKinds.length, 2);
  assert.equal(storageStructure.components[1]?.observedState, "unknown");
  assert.equal(storageStructure.unknownComponentKinds.length, 2);
  // An unobserved storage capacity/contents state is unknown, never zero.
  assert.equal(storageOperational.status, "unknown");
  assert.equal(
    assessProductionState(
      rangeland.id,
      [{ resource: WATER, status: "available", evidence: [] }],
      { observedAt: 2, evidence: [] },
    ).status,
    "unknown",
  );
});

test("farm fixture composes structure, production, maintenance and improvement", () => {
  const facility = createFacilityIdentity(identity());
  const structure = createFacilityStructure({
    facilityId: facility.id,
    components: [
      component("soil"),
      { ...component("water", "irrigation"), reason: "shared source" },
    ],
    relations: [
      {
        id: "flow",
        kind: "irrigates",
        fromComponentId: "water",
        toComponentId: "soil",
        evidence: [evidence("flow")],
        description: "channel feeds the plot",
      },
    ],
    unknownComponentKinds: [],
    evidence: [evidence("structure")],
    asOf: 2,
  });
  const production = assessProductionState(
    facility.id,
    [{ resource: WATER, status: "available", evidence: [] }],
    { observedAt: 3, observedOutput: 2, expectedOutput: 2, evidence: [] },
  );
  const maintenance = assessMaintenanceState(facility.id, [
    {
      id: "repair",
      kind: "repair-evidence",
      observedAt: 4,
      evidence: [evidence("repair")],
    },
  ]);
  const improvement = createImprovementCandidate({
    id: "improve-1",
    kind: "reliability",
    description: "add drainage",
    references: [BLUEPRINT],
    evidence: [evidence("fault")],
    status: "suggested",
  });
  assert.equal(structure.relations.length, 1);
  assert.equal(production.status, "productive");
  assert.equal(maintenance.status, "inspection-required");
  assert.equal(improvement.status, "suggested");
  assert.equal(Object.hasOwn(production, "execute"), false);
});

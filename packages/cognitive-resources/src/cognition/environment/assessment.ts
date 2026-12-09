/**
 * Evidence aggregation for operational, production and maintenance state.
 * Unknown and stale never become operational, productive or healthy.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  MaintenanceSignal,
  MaintenanceState,
  OperationalObservation,
  OperationalState,
  ProductionAvailability,
  ProductionObservation,
  ProductionState,
  StalenessOptions,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import {
  parseMaintenanceSignal,
  parseOperationalObservation,
  parseProductionAvailability,
  parseProductionObservation,
  parseStalenessOptions,
} from "@ludensagent/cognitive-resources/cognition/environment/validation";
import {
  assertKnownKeys,
  deepFreeze,
  readBoundedArray,
  readNonEmptyString,
  readRecord,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import { parseResourceRefArray } from "@ludensagent/cognitive-resources/cognition/record-validation";

const MAX_ARRAY_ENTRIES = 256;

function assertMaintenanceOptionKeys(
  object: Record<string, unknown>,
): void {
  assertKnownKeys(
    object,
    ["now", "staleAfterMs", "historyRefs"] as const,
    "options",
  );
}

function isStale(at: number, options: StalenessOptions): boolean {
  return (
    options.now !== undefined &&
    options.staleAfterMs !== undefined &&
    options.now - at > options.staleAfterMs
  );
}

function readObservations(
  value: unknown,
  path: string,
): readonly OperationalObservation[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parseOperationalObservation(entry, `${path}[${index}]`),
  );
}

export function assessOperationalState(
  facilityIdValue: unknown,
  observationsValue: unknown,
  options: unknown = {},
): OperationalState {
  const facilityId = readNonEmptyString(facilityIdValue, "facilityId");
  const observations = readObservations(
    observationsValue,
    "observations",
  );
  const staleness = parseStalenessOptions(options);
  if (observations.length === 0) {
    return deepFreeze({
      facilityId,
      status: "unknown" as const,
      evidence: [],
      reasons: ["no operational observation"],
    });
  }
  // An observation explicitly marked stale is no more current than an old
  // timestamp; it must never fall through to the generic unknown branch.
  const current = observations.filter(
    (entry) =>
      entry.status !== "stale" && !isStale(entry.observedAt, staleness),
  );
  const evidence = observations.flatMap((entry) => entry.evidence);
  if (current.length === 0) {
    return deepFreeze({
      facilityId,
      status: "stale" as const,
      observedAt: Math.max(...observations.map((entry) => entry.observedAt)),
      evidence,
      reasons: ["all operational observations are stale"],
    });
  }
  const precedence = [
    "damaged",
    "blocked",
    "degraded",
    "inactive",
    "operational",
  ] as const;
  const statuses = new Set(current.map((entry) => entry.status));
  const status = precedence.find((candidate) => statuses.has(candidate));
  if (status === undefined) {
    return deepFreeze({
      facilityId,
      status: "unknown" as const,
      observedAt: Math.max(...current.map((entry) => entry.observedAt)),
      evidence,
      reasons: ["operational observations are unknown"],
    });
  }
  const conflict = status === "inactive" && statuses.has("operational");
  // A definite adverse state stays adverse, but an "operational" claim is not
  // complete when another current observation is explicitly unknown.
  if (status === "operational" && statuses.has("unknown")) {
    return deepFreeze({
      facilityId,
      status: "unknown" as const,
      observedAt: Math.max(...current.map((entry) => entry.observedAt)),
      evidence,
      reasons: ["operational and unknown observations are mixed"],
    });
  }
  const causes = [
    ...new Set(
      current.flatMap((entry) =>
        entry.cause === undefined ? [] : [entry.cause],
      ),
    ),
  ];
  return deepFreeze({
    facilityId,
    status: conflict ? "degraded" : status,
    observedAt: Math.max(...current.map((entry) => entry.observedAt)),
    evidence,
    reasons: [
      ...(conflict
        ? ["conflicting operational and inactive observations"]
        : []),
      ...causes,
    ],
  });
}

export function assessProductionState(
  facilityIdValue: unknown,
  availabilityValue: unknown,
  observationValue: unknown,
  options: unknown = {},
): ProductionState {
  const facilityId = readNonEmptyString(facilityIdValue, "facilityId");
  const availability = readBoundedArray(
    availabilityValue,
    "availability",
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProductionAvailability(entry, `availability[${index}]`),
  );
  const observation =
    observationValue === undefined
      ? undefined
      : parseProductionObservation(observationValue, "observation");
  const staleness = parseStalenessOptions(options);
  const availabilityEvidence = availability.flatMap((entry) => entry.evidence);
  if (observation === undefined) {
    return deepFreeze({
      facilityId,
      status: "unknown" as const,
      availability,
      evidence: availabilityEvidence,
      reasons: ["no production observation"],
    });
  }
  const evidence = [...availabilityEvidence, ...observation.evidence];
  if (isStale(observation.observedAt, staleness)) {
    return deepFreeze({
      facilityId,
      status: "stale" as const,
      availability,
      observedAt: observation.observedAt,
      evidence,
      reasons: ["production observation is stale"],
    });
  }
  if (availability.some((entry) => entry.status === "stale")) {
    return deepFreeze({
      facilityId,
      status: "stale" as const,
      availability,
      observedAt: observation.observedAt,
      evidence,
      reasons: ["input availability is stale"],
    });
  }
  if (availability.some((entry) => entry.status === "unknown")) {
    return deepFreeze({
      facilityId,
      status: "unknown" as const,
      availability,
      observedAt: observation.observedAt,
      evidence,
      reasons: ["input availability is unknown"],
    });
  }
  if (availability.some((entry) => entry.status === "unavailable")) {
    return deepFreeze({
      facilityId,
      status: "blocked" as const,
      availability,
      observedAt: observation.observedAt,
      evidence,
      reasons: ["required input is unavailable"],
    });
  }
  return deepFreeze({
    facilityId,
    status:
      observation.observedOutput === undefined
        ? "unknown"
        : observation.observedOutput > 0
          ? "productive"
          : "idle",
    availability,
    ...(observation.observedOutput === undefined
      ? {}
      : { observedOutput: observation.observedOutput }),
    ...(observation.expectedOutput === undefined
      ? {}
      : { expectedOutput: observation.expectedOutput }),
    ...(observation.throughput === undefined
      ? {}
      : { throughput: observation.throughput }),
    ...(observation.cycleMs === undefined
      ? {}
      : { cycleMs: observation.cycleMs }),
    ...(observation.downtimeMs === undefined
      ? {}
      : { downtimeMs: observation.downtimeMs }),
    ...(observation.unit === undefined ? {} : { unit: observation.unit }),
    observedAt: observation.observedAt,
    evidence,
    reasons:
      observation.observedOutput === undefined
        ? ["output was not observed"]
        : [],
  });
}

export function assessMaintenanceState(
  facilityIdValue: unknown,
  signalsValue: unknown,
  options: unknown = {},
): MaintenanceState {
  const facilityId = readNonEmptyString(facilityIdValue, "facilityId");
  const optionsObject = readRecord(options, "options");
  assertMaintenanceOptionKeys(optionsObject);
  const parsedOptions = parseStalenessOptions({
    ...(optionsObject.now === undefined ? {} : { now: optionsObject.now }),
    ...(optionsObject.staleAfterMs === undefined
      ? {}
      : { staleAfterMs: optionsObject.staleAfterMs }),
  });
  const historyRefs =
    optionsObject.historyRefs === undefined
      ? []
      : parseResourceRefArray(
          optionsObject.historyRefs,
          "options.historyRefs",
        );
  const signals = readBoundedArray(
    signalsValue,
    "signals",
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseMaintenanceSignal(entry, `signals[${index}]`),
  );
  const evidence: EvidenceRef[] = signals.flatMap((entry) => entry.evidence);
  const base = {
    facilityId,
    historyRefs,
  };
  if (signals.length === 0) {
    return deepFreeze({
      ...base,
      status: "unknown" as const,
      signals,
      evidence,
      reasons: ["no maintenance observation"],
    });
  }
  const current = signals.filter(
    (entry) => !isStale(entry.observedAt, parsedOptions),
  );
  if (current.length === 0) {
    return deepFreeze({
      ...base,
      status: "stale" as const,
      signals,
      evidence,
      reasons: ["all maintenance observations are stale"],
    });
  }
  const kinds = new Set(current.map((entry) => entry.kind));
  const state = (
    status: MaintenanceState["status"],
    reasons: readonly string[],
  ): MaintenanceState =>
    deepFreeze({ ...base, status, signals, evidence, reasons });
  if (kinds.has("overdue")) {
    return state("overdue", ["maintenance is overdue"]);
  }
  if (kinds.has("known-defect")) {
    return state("repair-required", ["a known defect is present"]);
  }
  if (kinds.has("inspection-required")) {
    return state("inspection-required", ["inspection is required"]);
  }
  if (kinds.has("repair-evidence")) {
    const latestRepair = Math.max(
      ...current
        .filter((entry) => entry.kind === "repair-evidence")
        .map((entry) => entry.observedAt),
    );
    const latestInspection = Math.max(
      -Infinity,
      ...current
        .filter((entry) => entry.kind === "inspection-passed")
        .map((entry) => entry.observedAt),
    );
    // Only an inspection at or after the repair verifies recovery; an older
    // inspection cannot retroactively clear a later repair.
    if (latestInspection >= latestRepair) {
      if (kinds.has("unknown")) {
        return state("unknown", [
          "repair was verified but other maintenance evidence is unknown",
        ]);
      }
      return state("ok", ["repair was verified by a later inspection"]);
    }
    return state("inspection-required", [
      "repair evidence exists but recovery is not verified",
    ]);
  }
  if (kinds.has("inspection-passed")) {
    if (kinds.has("unknown")) {
      return state("unknown", [
        "inspection passed but other maintenance evidence is unknown",
      ]);
    }
    return state("ok", []);
  }
  return state("unknown", ["maintenance evidence is unknown"]);
}

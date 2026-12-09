/**
 * Fault diagnosis with multiple candidates, counter-evidence and explicit
 * unknowns. It never declares a single cause without supporting evidence and
 * never starts repair.
 */

import type {
  FaultDiagnosis,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import { parseFaultDiagnosisInput } from "@ludensagent/cognitive-resources/cognition/environment/validation";
import { deepFreeze } from "@ludensagent/cognitive-resources/cognition/validation-support";

export type { FaultDiagnosisInput } from "@ludensagent/cognitive-resources/cognition/environment/types";

export function diagnoseFault(input: unknown): FaultDiagnosis {
  const parsed = parseFaultDiagnosisInput(input);
  const supported = parsed.candidates.some(
    (candidate) => candidate.status === "supported",
  );
  const hypothesis = parsed.candidates.some(
    (candidate) => candidate.status === "hypothesis",
  );
  return deepFreeze({
    facilityId: parsed.facilityId,
    symptom: parsed.symptom,
    status: supported ? "diagnosed" : hypothesis ? "hypothesis" : "unknown",
    candidates: parsed.candidates,
    evidence: [
      ...(parsed.evidence ?? []),
      ...parsed.candidates.flatMap((candidate) => [
        ...candidate.supporting,
        ...candidate.counter,
      ]),
    ],
    diagnosedAt: parsed.diagnosedAt,
  });
}

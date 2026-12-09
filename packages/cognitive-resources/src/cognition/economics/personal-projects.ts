/**
 * P6 Personal Project candidates. Acceptance is an explicit Agent/L7 decision;
 * this module never creates a Project, starts work or requires economic return.
 */

import {
  parsePersonalProjectCandidate,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  PersonalProjectCandidate,
  PersonalProjectCandidateStatus,
} from "@ludensagent/cognitive-resources/cognition/economics/types";
import { invalid } from "@ludensagent/cognitive-resources/cognition/validation-support";

export function createPersonalProjectCandidate(
  candidate: PersonalProjectCandidate,
): PersonalProjectCandidate {
  const parsed = parsePersonalProjectCandidate(candidate);
  if (parsed.status !== "candidate") {
    throw invalid(
      "candidate.status",
      "must start as candidate; decisions are explicit",
    );
  }
  return parsed;
}

export interface PersonalProjectDecisionOptions {
  readonly at: number;
  readonly note?: string;
  readonly evidence?: readonly EvidenceRef[];
}

export function decidePersonalProjectCandidate(
  candidate: PersonalProjectCandidate,
  decision: Exclude<PersonalProjectCandidateStatus, "candidate">,
  options: PersonalProjectDecisionOptions,
): PersonalProjectCandidate {
  const parsed = parsePersonalProjectCandidate(candidate);
  if (parsed.status !== "candidate" && parsed.status !== "deferred") {
    throw invalid(
      "candidate.status",
      `cannot decide a ${parsed.status} candidate`,
    );
  }
  if (!Number.isSafeInteger(options.at) || options.at < parsed.createdAt) {
    throw invalid("options.at", "must not precede candidate creation");
  }
  return parsePersonalProjectCandidate({
    ...parsed,
    status: decision,
    decidedAt: options.at,
    ...(options.note === undefined ? {} : { note: options.note }),
    ...(options.evidence === undefined
      ? {}
      : { evidence: [...parsed.evidence, ...options.evidence] }),
  });
}

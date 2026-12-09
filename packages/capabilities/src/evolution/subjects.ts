/**
 * Exact-ref validation shared by L6.5 analysis inputs.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import {
  readArray,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";

export function readExactRefs(
  value: unknown,
  path: string,
  maxSubjects: number,
): readonly SkillRef[] {
  const refs = readArray(value, path).map((entry, index) =>
    validateSkillRef(entry, `${path}[${index}]`),
  );
  if (refs.length === 0) {
    throw invalidInput(path, "must contain at least one exact SkillRef");
  }
  if (refs.length > maxSubjects) {
    throw invalidInput(path, "exceeds the subject limit");
  }
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = skillRefKey(ref);
    if (seen.has(key)) {
      throw invalidInput(path, "must not contain duplicate exact SkillRefs");
    }
    seen.add(key);
  }
  return refs;
}

export function assertSingleNamespace(refs: readonly SkillRef[]): string {
  const namespace = refs[0]!.namespace;
  if (refs.some((ref) => ref.namespace !== namespace)) {
    throw invalidInput(
      "subjects",
      "must share one namespace; cross-namespace analysis is not supported",
    );
  }
  return namespace;
}

export function missingSubjectKey(
  refs: readonly SkillRef[],
  allowed: ReadonlySet<string>,
): string | null {
  return refs.map(skillRefKey).find((key) => !allowed.has(key)) ?? null;
}

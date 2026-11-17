/**
 * Deterministic, explainable discovery matching.
 *
 * This module is intentionally small: no embeddings, vector search, LLM
 * reranking, popularity, or strategy recommendation. Given the same catalog
 * and query it always produces the same order.
 */

import type { SkillRef } from "@ludens/capabilities/contracts";

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

/** Compare strings by Unicode code point, not UTF-16 code unit. */
export function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0)!);
  const rightPoints = Array.from(right, (character) =>
    character.codePointAt(0)!,
  );
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) {
      return leftPoints[index] < rightPoints[index] ? -1 : 1;
    }
  }
  return leftPoints.length - rightPoints.length;
}

export function compareSkillRefs(left: SkillRef, right: SkillRef): number {
  return (
    compareCodePoints(left.namespace, right.namespace) ||
    compareCodePoints(left.skillId, right.skillId) ||
    compareCodePoints(left.version, right.version) ||
    compareCodePoints(left.contentHash, right.contentHash)
  );
}

function tokens(value: string): ReadonlySet<string> {
  return new Set(
    value
      .toLowerCase()
      .match(TOKEN_PATTERN)
      ?.filter((token) => token.length > 0) ?? [],
  );
}

export interface SearchableSkill {
  readonly ref: SkillRef;
  readonly description: string;
}

/**
 * Return a match rank for one Skill, or `null` when the query does not match.
 * Ranks: 1 exact skillId, 2 exact namespace, 3 every query token is a complete
 * description token, 4 other stable-field substring/token match. An empty
 * query matches everything at rank 0.
 */
export function searchRank(
  skill: SearchableSkill,
  normalizedQuery: string,
): number | null {
  if (normalizedQuery.length === 0) {
    return 0;
  }
  if (skill.ref.skillId.toLowerCase() === normalizedQuery) {
    return 1;
  }
  if (skill.ref.namespace.toLowerCase() === normalizedQuery) {
    return 2;
  }

  const queryTokens = [...tokens(normalizedQuery)];
  if (queryTokens.length === 0) {
    return null;
  }

  const descriptionTokens = tokens(skill.description);
  if (queryTokens.every((token) => descriptionTokens.has(token))) {
    return 3;
  }

  const identityText =
    `${skill.ref.namespace} ${skill.ref.skillId}`.toLowerCase();
  const combinedText = `${identityText} ${skill.description.toLowerCase()}`;
  if (
    skill.description.toLowerCase().includes(normalizedQuery) ||
    identityText.includes(normalizedQuery) ||
    queryTokens.every((token) => combinedText.includes(token))
  ) {
    return 4;
  }

  return null;
}

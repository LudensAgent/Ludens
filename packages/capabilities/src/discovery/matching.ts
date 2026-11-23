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

const MIN_DESCRIPTION_FALLBACK_TOKEN = 3;
const DESCRIPTION_FALLBACK_STOPWORDS: ReadonlySet<string> = new Set([
  "all", "also", "and", "are", "been", "both", "but", "can", "does", "each",
  "for", "from", "had", "has", "have", "her", "his", "how", "into", "its",
  "may", "more", "most", "must", "new", "not", "now", "old", "one", "only",
  "onto", "our", "out", "per", "some", "such", "than", "that", "the", "them",
  "then", "they", "this", "too", "two", "used", "via", "was", "were", "what",
  "when", "who", "will", "with", "without", "you", "your",
]);

interface TierRankInput {
  readonly tier: 3 | 4 | 5;
  readonly fullSkillIdMatch: boolean;
  readonly idHits: number;
  readonly matchedHits: number;
  readonly queryCount: number;
}

function tierRank(input: TierRankInput): number {
  const bonus =
    ((input.fullSkillIdMatch ? 4 : 0) +
      (2 * input.idHits) / input.queryCount +
      input.matchedHits / input.queryCount) /
    8;
  return input.tier + (1 - bonus) * 0.5;
}

/**
 * Return a match rank for one Skill, or `null` when the query does not match.
 * Lower values rank first:
 * - 0: empty query
 * - 1: exact `skillId`
 * - 2: exact `namespace`
 * - [3, 3.5]: every query token matches a complete `skillId` or description token
 * - [4, 4.5]: substring or all-token substring match in `skillId` + description
 * - [5, 5.5]: partial token fallback (`skillId` token >= 2 chars or non-stopword
 *   description token >= 3 chars)
 *
 * Non-exact namespace substrings are intentionally excluded from ranks 3-5 so
 * a word such as "mine" does not match every Skill in a "mineworld.game"
 * namespace and create empty continuation pages. Within tiers 3-5, multi-term
 * queries rank deterministically by full `skillId` match, `skillId` token
 * coverage, and total matched token coverage before tie-breaking by `SkillRef`.
 */
export function searchRank(
  skill: SearchableSkill,
  normalizedQuery: string,
): number | null {
  if (normalizedQuery.length === 0) {
    return 0;
  }
  const skillIdLower = skill.ref.skillId.toLowerCase();
  if (skillIdLower === normalizedQuery) {
    return 1;
  }
  if (skill.ref.namespace.toLowerCase() === normalizedQuery) {
    return 2;
  }

  const queryTokens = [...tokens(normalizedQuery)];
  if (queryTokens.length === 0) {
    return null;
  }

  const queryTokenSet = new Set(queryTokens);
  const skillIdTokens = tokens(skill.ref.skillId);
  const descriptionTokens = tokens(skill.description);
  const fullSkillIdMatch =
    skillIdTokens.size > 0 &&
    [...skillIdTokens].every((token) => queryTokenSet.has(token));

  let idHits = 0;
  let exactHits = 0;
  for (const token of queryTokens) {
    const inId = skillIdTokens.has(token);
    if (inId) {
      idHits += 1;
    }
    if (inId || descriptionTokens.has(token)) {
      exactHits += 1;
    }
  }
  if (exactHits === queryTokens.length) {
    return tierRank({
      tier: 3,
      fullSkillIdMatch,
      idHits,
      matchedHits: exactHits,
      queryCount: queryTokens.length,
    });
  }

  const descriptionLower = skill.description.toLowerCase();
  const skillText = `${skillIdLower} ${descriptionLower}`;
  if (
    skillIdLower.includes(normalizedQuery) ||
    descriptionLower.includes(normalizedQuery) ||
    queryTokens.every((token) => skillText.includes(token))
  ) {
    return tierRank({
      tier: 4,
      fullSkillIdMatch,
      idHits,
      matchedHits: exactHits,
      queryCount: queryTokens.length,
    });
  }

  const standaloneWords = new Set(
    normalizedQuery
      .split(/\s+/)
      .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
      .filter((word) => word.length > 0 && /^[\p{L}\p{N}]+$/u.test(word)),
  );
  let fallbackIdHits = 0;
  let fallbackMatchedHits = 0;
  for (const token of queryTokens) {
    if (token.length < 2) {
      continue;
    }
    const inId = skillIdTokens.has(token);
    const inDescription =
      !DESCRIPTION_FALLBACK_STOPWORDS.has(token) &&
      (token.length >= 5 ||
        (token.length >= MIN_DESCRIPTION_FALLBACK_TOKEN &&
          standaloneWords.has(token))) &&
      descriptionTokens.has(token);
    if (inId) {
      fallbackIdHits += 1;
    }
    if (inId || inDescription) {
      fallbackMatchedHits += 1;
    }
  }
  if (fallbackMatchedHits > 0) {
    return tierRank({
      tier: 5,
      fullSkillIdMatch:
        fullSkillIdMatch && fallbackIdHits === skillIdTokens.size,
      idHits: fallbackIdHits,
      matchedHits: fallbackMatchedHits,
      queryCount: queryTokens.length,
    });
  }

  return null;
}

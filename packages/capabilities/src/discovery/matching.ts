/**
 * Deterministic, explainable discovery matching.
 *
 * This module is intentionally small: no embeddings, vector search, LLM
 * reranking, popularity, or strategy recommendation. Given the same catalog
 * and query it always produces the same order.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";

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

function stemCandidates(token: string): readonly string[] {
  if (DESCRIPTION_FALLBACK_STOPWORDS.has(token)) {
    return [token];
  }
  if (token.length >= 5 && token.endsWith("ies")) {
    return [token, `${token.slice(0, -3)}y`];
  }
  if (token.length >= 5 && token.endsWith("es")) {
    return [token, token.slice(0, -2), token.slice(0, -1)];
  }
  if (token.length >= 4 && /[^sui]s$/.test(token)) {
    return [token, token.slice(0, -1)];
  }
  if (
    (token.length >= 6 && token.endsWith("ing")) ||
    (token.length >= 5 && token.endsWith("ed") && !token.endsWith("eed"))
  ) {
    const stem = token.slice(0, token.endsWith("ing") ? -3 : -2);
    return stem.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(stem)
      ? [token, stem, `${stem}e`, stem.slice(0, -1)]
      : [token, stem, `${stem}e`];
  }
  return [token];
}

interface TierRankInput {
  readonly tier: 3 | 4 | 5;
  readonly fullSkillIdMatch: boolean;
  readonly idHits: number;
  readonly matchedHits: number;
  readonly queryCount: number;
  readonly stemFallback?: boolean;
}

function tierRank(input: TierRankInput): number {
  const bonus =
    ((input.fullSkillIdMatch ? 4 : 0) +
      (2 * input.idHits) / input.queryCount +
      input.matchedHits / input.queryCount) /
    8;
  if (input.tier === 3) {
    return input.tier + (1 - bonus) * 0.5;
  }
  // Reserve the upper half of each fallback tier for weaker inflection matches.
  return input.tier + (input.stemFallback ? 0.25 : 0) + (1 - bonus) * 0.25;
}

/**
 * Return a match rank for one Skill, or `null` when the query does not match.
 * Lower values rank first:
 * - 0: empty query
 * - 1: exact `skillId`
 * - 2: exact `namespace`
 * - [3, 3.5]: every query token matches a complete `skillId` or description token
 * - [4, 4.5]: every query token matches by substring or inflection
 * - [5, 5.5]: at least one eligible token matches exactly or by inflection
 *
 * Ranks 3-5 search the `skillId` and description. In tier 4, all-literal
 * matches rank first. In tier 5, any exact token ranks ahead of stem-only
 * matches. Full `skillId` match, `skillId` coverage, and total coverage
 * determine the order within each band before tie-breaking by `SkillRef`.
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

  const skillIdStems = new Set([...skillIdTokens].flatMap(stemCandidates));
  const descriptionStems = new Set(
    [...descriptionTokens]
      .filter((token) => !DESCRIPTION_FALLBACK_STOPWORDS.has(token))
      .flatMap(stemCandidates),
  );
  const termMatches = queryTokens.map((token) => {
    const stems = DESCRIPTION_FALLBACK_STOPWORDS.has(token)
      ? []
      : stemCandidates(token);
    return {
      token,
      inId: skillIdTokens.has(token),
      inDescription: descriptionTokens.has(token),
      inText: skillText.includes(token),
      stemInId: stems.some((stem) => skillIdStems.has(stem)),
      stemInDescription: stems.some((stem) => descriptionStems.has(stem)),
    };
  });
  if (
    termMatches.every((term) => term.inText || term.stemInId || term.stemInDescription)
  ) {
    return tierRank({
      tier: 4,
      fullSkillIdMatch,
      idHits:
        idHits +
        termMatches.filter((term) => !term.inId && term.stemInId).length * 0.5,
      matchedHits:
        queryTokens.length - termMatches.filter((term) => !term.inText).length * 0.5,
      queryCount: queryTokens.length,
      stemFallback: true,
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
  let exactFallback = false;
  for (const { token, inId, inDescription, stemInId, stemInDescription } of termMatches) {
    if (token.length < 2) {
      continue;
    }
    const descriptionEligible =
      !DESCRIPTION_FALLBACK_STOPWORDS.has(token) &&
      (token.length >= 5 ||
        (token.length >= MIN_DESCRIPTION_FALLBACK_TOKEN &&
          standaloneWords.has(token)));
    const stemIdFallback = token.length >= MIN_DESCRIPTION_FALLBACK_TOKEN && stemInId;
    if (inId || (descriptionEligible && inDescription)) {
      exactFallback = true;
      fallbackIdHits += Number(inId);
      fallbackMatchedHits += 1;
    } else if (
      stemIdFallback ||
      (descriptionEligible && stemInDescription)
    ) {
      fallbackIdHits += stemIdFallback ? 0.5 : 0;
      fallbackMatchedHits += 0.5;
    }
  }
  if (fallbackMatchedHits > 0) {
    return tierRank({
      tier: 5,
      fullSkillIdMatch:
        fullSkillIdMatch && [...skillIdTokens].every((token) => token.length >= 2),
      idHits: fallbackIdHits,
      matchedHits: fallbackMatchedHits,
      queryCount: queryTokens.length,
      stemFallback: !exactFallback,
    });
  }

  return null;
}

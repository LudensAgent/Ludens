import type { TokenEstimator } from "@ludensagent/core/context/types.ts";

export const TRUNCATION_MARKER = "[…truncated…]";

export interface TruncatedText {
  content: string;
  tokenCount: number;
}

/**
 * Deterministically keeps the head and tail of `text` within a token budget.
 * Returns null when not even the marker fits.
 */
export function truncateTextToTokens(
  text: string,
  availableTokens: number,
  estimator: TokenEstimator,
  marker = TRUNCATION_MARKER
): TruncatedText | null {
  if (availableTokens <= 0) {
    return null;
  }
  const tokenCount = estimator.estimateText(text);
  if (tokenCount <= availableTokens) {
    return { content: text, tokenCount };
  }
  const markerText = ` ${marker} `;
  const markerTokens = estimator.estimateText(markerText);
  if (markerTokens > availableTokens) {
    return null;
  }

  const characters = Array.from(text);
  const build = (keep: number): string => {
    const head = Math.ceil(keep / 2);
    const tail = Math.floor(keep / 2);
    const headText = characters.slice(0, head).join("");
    const tailText = characters.slice(characters.length - tail).join("");
    return `${headText}${markerText}${tailText}`;
  };

  let low = 0;
  let high = characters.length;
  let best = build(0);
  let bestTokens = estimator.estimateText(best);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = build(middle);
    const tokens = estimator.estimateText(candidate);
    if (tokens <= availableTokens) {
      best = candidate;
      bestTokens = tokens;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return { content: best, tokenCount: bestTokens };
}

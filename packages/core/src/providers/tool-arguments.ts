/**
 * Shared tolerant parser for provider-emitted tool-call argument JSON.
 *
 * Some OpenAI-compatible providers (notably DeepSeek-flash) occasionally
 * append one or more redundant closing braces after an otherwise complete,
 * deeply nested JSON object. Strict `JSON.parse` rejects that, which would
 * surface as a spurious tool-argument error. This parser recovers ONLY that
 * exact defect; every other malformed shape (concatenated objects, trailing
 * prose, truncated input, non-object roots, inner syntax errors) keeps the
 * original parse error so callers can re-emit correct JSON.
 */

import { isRecord } from "@ludensagent/core/protocol/guards.ts";

export interface ParsedToolArguments {
  arguments: Record<string, unknown>;
  rawArguments: string;
  argumentsError?: string;
}

function firstNonWhitespaceIndex(text: string): number {
  let index = 0;
  while (index < text.length && /\s/.test(text[index]!)) {
    index += 1;
  }
  return index;
}

/**
 * Returns the parsed root object when the input is exactly one complete JSON
 * object followed only by redundant closing braces and whitespace.
 */
function recoverObjectWithTrailingBraces(
  rawArguments: string,
): Record<string, unknown> | undefined {
  const start = firstNonWhitespaceIndex(rawArguments);
  if (rawArguments[start] !== "{") {
    return undefined;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < rawArguments.length; i += 1) {
    const ch = rawArguments[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }

  if (end <= start) {
    return undefined;
  }

  // `+` requires at least one character, so an empty tail (no extra braces)
  // and any non-brace trailing text are both rejected here.
  const tail = rawArguments.slice(end + 1).trim();
  if (!/^[}\s]+$/.test(tail)) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(rawArguments.slice(start, end + 1));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseToolArguments(rawArguments: string): ParsedToolArguments {
  if (rawArguments.trim() === "") {
    return { arguments: {}, rawArguments };
  }

  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (isRecord(parsed)) {
      return { arguments: parsed, rawArguments };
    }
    return {
      arguments: {},
      rawArguments,
      argumentsError: "Tool arguments must be a JSON object",
    };
  } catch (error) {
    const recovered = recoverObjectWithTrailingBraces(rawArguments);
    if (recovered !== undefined) {
      return { arguments: recovered, rawArguments };
    }
    return {
      arguments: {},
      rawArguments,
      argumentsError:
        error instanceof Error ? error.message : "Invalid tool arguments JSON",
    };
  }
}

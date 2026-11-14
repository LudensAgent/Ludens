import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type { ToolDefinition } from "@ludens/core/protocol/model.ts";
import { ContextError } from "@ludens/core/context/errors.ts";
import type {
  ContextEntry,
  TokenEstimator,
  TokenEstimatorOptions,
} from "@ludens/core/context/types.ts";

/**
 * Starting values only. They are deliberately conservative (CJK, digits,
 * punctuation, and JSON are not divided by four) and must be calibrated
 * against real provider usage before being treated as production-accurate.
 */
export const DEFAULT_TOKEN_ESTIMATOR_OPTIONS: Required<TokenEstimatorOptions> =
  {
    asciiCharsPerToken: 4,
    cjkCharsPerToken: 1,
    digitCharsPerToken: 1,
    punctuationCharsPerToken: 1,
    jsonCharsPerToken: 1,
    otherCharsPerToken: 1,
    messageOverhead: 4,
    toolOverhead: 8,
    safetyRatio: 1.1,
  };

type CharacterClass = "ascii" | "cjk" | "digit" | "punctuation" | "other";

type ResolvedOptions = Required<TokenEstimatorOptions>;

function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x11ff) ||
    (codePoint >= 0x2e80 && codePoint <= 0x2fff) ||
    (codePoint >= 0x3000 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3130 && codePoint <= 0x318f) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef) ||
    (codePoint >= 0x20000 && codePoint <= 0x3ffff)
  );
}

function isAsciiWhitespace(codePoint: number): boolean {
  return (
    codePoint === 0x09 ||
    codePoint === 0x0a ||
    codePoint === 0x0d ||
    codePoint === 0x20
  );
}

function classify(codePoint: number): CharacterClass {
  if (isCjkCodePoint(codePoint)) {
    return "cjk";
  }
  if (codePoint >= 0x30 && codePoint <= 0x39) {
    return "digit";
  }
  if (
    (codePoint >= 0x41 && codePoint <= 0x5a) ||
    (codePoint >= 0x61 && codePoint <= 0x7a) ||
    codePoint === 0x5f ||
    isAsciiWhitespace(codePoint)
  ) {
    return "ascii";
  }
  if (codePoint >= 0x21 && codePoint <= 0x7e) {
    return "punctuation";
  }
  return "other";
}

function invalidOptions(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

function assertPositiveFinite(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    throw invalidOptions(`${label} must be a positive finite number`);
  }
  return value;
}

function assertNonNegativeFinite(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw invalidOptions(`${label} must be a non-negative finite number`);
  }
  return value;
}

function optionValue(
  input: Partial<TokenEstimatorOptions>,
  key: keyof TokenEstimatorOptions,
  fallback: number
): number {
  return input[key] === undefined ? fallback : (input[key] as number);
}

function resolveOptions(
  input: Partial<TokenEstimatorOptions>
): ResolvedOptions {
  return {
    asciiCharsPerToken: assertPositiveFinite(
      optionValue(
        input,
        "asciiCharsPerToken",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.asciiCharsPerToken
      ),
      "asciiCharsPerToken"
    ),
    cjkCharsPerToken: assertPositiveFinite(
      optionValue(
        input,
        "cjkCharsPerToken",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.cjkCharsPerToken
      ),
      "cjkCharsPerToken"
    ),
    digitCharsPerToken: assertPositiveFinite(
      optionValue(
        input,
        "digitCharsPerToken",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.digitCharsPerToken
      ),
      "digitCharsPerToken"
    ),
    punctuationCharsPerToken: assertPositiveFinite(
      optionValue(
        input,
        "punctuationCharsPerToken",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.punctuationCharsPerToken
      ),
      "punctuationCharsPerToken"
    ),
    jsonCharsPerToken: assertPositiveFinite(
      optionValue(
        input,
        "jsonCharsPerToken",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.jsonCharsPerToken
      ),
      "jsonCharsPerToken"
    ),
    otherCharsPerToken: assertPositiveFinite(
      optionValue(
        input,
        "otherCharsPerToken",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.otherCharsPerToken
      ),
      "otherCharsPerToken"
    ),
    messageOverhead: assertNonNegativeFinite(
      optionValue(
        input,
        "messageOverhead",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.messageOverhead
      ),
      "messageOverhead"
    ),
    toolOverhead: assertNonNegativeFinite(
      optionValue(
        input,
        "toolOverhead",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.toolOverhead
      ),
      "toolOverhead"
    ),
    safetyRatio: assertPositiveFinite(
      optionValue(
        input,
        "safetyRatio",
        DEFAULT_TOKEN_ESTIMATOR_OPTIONS.safetyRatio
      ),
      "safetyRatio"
    ),
  };
}

/**
 * Creates a deterministic estimator for preselecting context.
 *
 * It is intentionally not a real tokenizer. The final assembled request is
 * re-estimated with the same rules and the result is still a hard-budget
 * boundary; provider usage is recorded separately and never written back as
 * an estimate. The optional `model` argument is reserved for a future
 * tokenizer and is ignored by this heuristic implementation.
 */
export function createTokenEstimator(
  options: Partial<TokenEstimatorOptions> = {}
): TokenEstimator {
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw invalidOptions("token estimator options must be an object");
  }
  const resolved = resolveOptions(options);
  if (resolved.safetyRatio < 1) {
    throw invalidOptions("safetyRatio must be at least 1");
  }

  const weights: Record<CharacterClass, number> = {
    ascii: resolved.asciiCharsPerToken,
    cjk: resolved.cjkCharsPerToken,
    digit: resolved.digitCharsPerToken,
    punctuation: resolved.punctuationCharsPerToken,
    other: resolved.otherCharsPerToken,
  };

  const countText = (text: string): number => {
    if (typeof text !== "string") {
      throw invalidOptions("text must be a string");
    }
    let weighted = 0;
    for (const character of text) {
      // Iterating a string yields whole code points, so codePointAt(0) exists.
      weighted += 1 / weights[classify(character.codePointAt(0)!)];
    }
    return weighted;
  };

  const countJson = (serialized: string): number =>
    serialized.length / resolved.jsonCharsPerToken;

  const estimateText = (text: string): number =>
    Math.ceil(countText(text) * resolved.safetyRatio);

  return {
    estimateText,

    estimateMessage(message: MindMessage): number {
      if (typeof message !== "object" || message === null) {
        throw invalidOptions("message must be an object");
      }
      let raw = resolved.messageOverhead;
      if (message.content !== undefined) {
        raw += countText(message.content);
      }
      if (message.reasoningContent !== undefined) {
        raw += countText(message.reasoningContent);
      }
      if (message.toolCallId !== undefined) {
        raw += countText(message.toolCallId);
      }
      for (const call of message.toolCalls ?? []) {
        raw += countText(call.id);
        raw += countText(call.name);
        // Mirror the provider mapper: malformed arguments are sent as their
        // retained raw JSON, not as the empty parsed object.
        const serialized =
          call.argumentsError !== undefined && call.rawArguments !== undefined
            ? call.rawArguments
            : JSON.stringify(call.arguments);
        raw += countJson(serialized);
      }
      return Math.ceil(raw * resolved.safetyRatio);
    },

    estimateTool(definition: ToolDefinition): number {
      if (typeof definition !== "object" || definition === null) {
        throw invalidOptions("tool definition must be an object");
      }
      const raw =
        resolved.toolOverhead +
        countText(definition.name) +
        countText(definition.description) +
        countJson(JSON.stringify(definition.parameters));
      return Math.ceil(raw * resolved.safetyRatio);
    },
  };
}

/**
 * Estimates the provider-visible cost of a dynamic context entry.
 *
 * Metadata is counted conservatively even though the default assembler renders
 * id, title, type, freshness, provenance, content, references, and a provenance
 * note for extracted/summary entries; overestimating is safer than
 * under-budgeting the request. References are counted because they carry
 * evidence identifiers into the prompt.
 */
export function estimateEntryTokens(
  entry: ContextEntry,
  estimator: TokenEstimator
): number {
  let tokens = estimator.estimateText(entry.content);
  if (entry.title !== undefined) {
    tokens += estimator.estimateText(entry.title);
  }
  if ((entry.references?.length ?? 0) > 0) {
    tokens += estimator.estimateText(entry.references?.join(" ") ?? "");
  }
  if (entry.metadata !== undefined) {
    tokens += estimator.estimateText(JSON.stringify(entry.metadata));
  }
  if (!Number.isFinite(tokens) || tokens < 0) {
    throw new ContextError(
      "invalid_request",
      "token estimator returned an invalid value"
    );
  }
  return tokens;
}

import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import type {
  ContextEntry,
  TokenEstimator,
  TokenEstimatorOptions,
} from "@ludensagent/core/context/types.ts";

/**
 * Starting values only. They are deliberately conservative (CJK, digits,
 * punctuation, and arbitrary JSON arguments are not divided by four) and must be calibrated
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

type SerializeJson = (value: Record<string, unknown>) => string;
const requestEstimatorFactories = new WeakMap<TokenEstimator, TokenEstimator & {
  configure: (serialize: SerializeJson, weights: Map<string, number>) => TokenEstimator;
}>();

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
  const explicitJsonRatio = options.jsonCharsPerToken !== undefined;
  if (resolved.safetyRatio < 1) {
    throw invalidOptions("safetyRatio must be at least 1");
  }

  const weights: Record<CharacterClass, number> = {
    ascii: 1 / resolved.asciiCharsPerToken,
    cjk: 1 / resolved.cjkCharsPerToken,
    digit: 1 / resolved.digitCharsPerToken,
    punctuation: 1 / resolved.punctuationCharsPerToken,
    other: 1 / resolved.otherCharsPerToken,
  };

  const countText = (text: string): number => {
    if (typeof text !== "string") {
      throw invalidOptions("text must be a string");
    }
    let weighted = 0;
    for (let index = 0; index < text.length;) {
      const codePoint = text.codePointAt(index)!;
      weighted += weights[classify(codePoint)];
      index += codePoint > 0xffff ? 2 : 1;
    }
    return weighted;
  };

  const configure = (
    serializeJson: (value: Record<string, unknown>) => string,
    textWeights?: Map<string, number>
  ): TokenEstimator => {
    const weight = (text: string) => {
      if (textWeights === undefined) return countText(text);
      const cached = textWeights.get(text);
      if (cached !== undefined) return cached;
      const value = countText(text);
      textWeights.set(text, value);
      return value;
    };
    // Each slot retains one immutable string per owner. Replacing a field on a
    // mutable message or tool invalidates it, even when the object is reused.
    const memoizedTextField = () => {
      if (textWeights !== undefined) return (_owner: object, text: string) => weight(text);
      const costs = new WeakMap<object, { text: string; weight: number }>();
      return (owner: object, text: string) => {
        const cached = costs.get(owner);
        if (cached !== undefined && cached.text === text) return cached.weight;
        const weight = countText(text);
        costs.set(owner, { text, weight });
        return weight;
      };
    };
    const contentWeight = memoizedTextField();
    const reasoningWeight = memoizedTextField();
    const idWeight = memoizedTextField();
    const nameWeight = memoizedTextField();

    const countJson = (serialized: string): number =>
      serialized.length / resolved.jsonCharsPerToken;

    const estimateText = (text: string): number =>
      Math.ceil(weight(text) * resolved.safetyRatio);

    return {
      estimateText,

      estimateMessage(message: MindMessage): number {
        if (typeof message !== "object" || message === null) {
          throw invalidOptions("message must be an object");
        }
        let raw = resolved.messageOverhead;
        if (message.content !== undefined) {
          raw += contentWeight(message, message.content);
        }
        if (message.reasoningContent !== undefined) {
          raw += reasoningWeight(message, message.reasoningContent);
        }
        if (message.toolCallId !== undefined) {
          raw += idWeight(message, message.toolCallId);
        }
        for (const call of message.toolCalls ?? []) {
          raw += idWeight(call, call.id);
          raw += nameWeight(call, call.name);
          // Mirror the provider mapper: malformed arguments are sent as their
          // retained raw JSON, not as the empty parsed object.
          const serialized =
            call.argumentsError !== undefined && call.rawArguments !== undefined
              ? call.rawArguments
              : serializeJson(call.arguments);
          raw += countJson(serialized);
        }
        return Math.ceil(raw * resolved.safetyRatio);
      },

      estimateTool(definition: ToolDefinition): number {
        if (typeof definition !== "object" || definition === null) {
          throw invalidOptions("tool definition must be an object");
        }
        // Keep a conservative allowance for small JSON schemas. Larger static
        // definitions use the same weights as documentation, including syntax.
        // Explicit JSON calibration and dynamic call arguments stay unchanged.
        const schema = serializeJson(definition.parameters);
        const jsonCost = countJson(schema);
        const schemaCost = explicitJsonRatio ? jsonCost : Math.min(jsonCost, Math.max(128, weight(schema)));
        const raw =
          resolved.toolOverhead +
          nameWeight(definition, definition.name) +
          contentWeight(definition, definition.description) +
          schemaCost;
        return Math.ceil(raw * resolved.safetyRatio);
      },
    };
  };

  const estimator = configure(JSON.stringify);
  requestEstimatorFactories.set(estimator, { ...estimator, configure });
  return estimator;
}

/** Only immutable text weights cross awaits. Object caches belong to the final synchronous pass. */
export function createRequestSizing(base: TokenEstimator) {
  const weights = new Map<string, number>();
  const registered = requestEstimatorFactories.get(base);
  const factory = registered !== undefined &&
    registered.estimateMessage === base.estimateMessage &&
    registered.estimateTool === base.estimateTool &&
    registered.estimateText === base.estimateText
    ? registered.configure
    : undefined;
  const json = new WeakMap<object, string>();
  const serializeJson: SerializeJson = (value) => {
    const cached = json.get(value);
    if (cached !== undefined) return cached;
    const serialized = JSON.stringify(value);
    json.set(value, serialized);
    return serialized;
  };
  const initial = factory?.(JSON.stringify, weights) ?? base;
  const final = factory?.(serializeJson, weights) ?? base;
  const memoize = <T>(
    cache: { get(key: T): number | undefined; set(key: T, tokens: number): unknown },
    estimate: (key: T, model?: string) => number
  ) => (key: T, model?: string) => {
    if (model !== undefined) return estimate(key, model);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const tokens = estimate(key);
    cache.set(key, tokens);
    return tokens;
  };
  const estimator: TokenEstimator = {
    estimateText: memoize(new Map<string, number>(), final.estimateText.bind(final)),
    estimateMessage: memoize(new WeakMap<MindMessage, number>(), final.estimateMessage.bind(final)),
    estimateTool: memoize(new WeakMap<ToolDefinition, number>(), final.estimateTool.bind(final)),
  };
  return {
    initial,
    estimator,
    historicalViews: new WeakMap<MindMessage, MindMessage>(),
    serializeJson,
    heuristic: factory !== undefined,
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

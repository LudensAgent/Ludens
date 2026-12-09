import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import type { SkillIrLimits } from "@ludensagent/capabilities/ir/types";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import {
  assertKnownKeys,
  readPlainObject,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import { readSkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import {
  failure,
  SkillValidationFailure,
} from "@ludensagent/capabilities/validation/diagnostics";
import {
  DEFAULT_SKILL_JS_LIMITS,
  SKILL_JS_FORMAT,
  SKILL_JS_SCHEMA_VERSION,
  type SkillJsDocument,
  type SkillJsLimits,
  type SkillJsRuntimeLimits,
} from "@ludensagent/capabilities/js/types";

export function detectDerivedArtifactFormat(content: string): string | null {
  try {
    const value: unknown = JSON.parse(content);
    return value &&
      typeof value === "object" &&
      "format" in value &&
      typeof value.format === "string"
      ? value.format
      : null;
  } catch {
    return null;
  }
}

export function parseDerivedArtifact(
  content: string,
  limits?: { ir: SkillIrLimits; js: SkillJsLimits },
) {
  return detectDerivedArtifactFormat(content) === SKILL_JS_FORMAT
    ? parseSkillJs(content, limits?.js)
    : parseSkillIr(content, limits?.ir);
}

const runtimeRanges = {
  maxCalls: [1, 64],
  maxDurationMs: [100, 180_000],
  maxSleepMsPerCall: [1, 10_000],
  maxTotalSleepMs: [1, 60_000],
} as const;

export function readRuntimeLimits(value: unknown): SkillJsRuntimeLimits {
  const limits = readPlainObject(value, "js.limits");
  const unsupported = Object.keys(limits).find((key) => !Object.hasOwn(runtimeRanges, key));
  if (unsupported !== undefined) {
    throw invalidInput(
      `js.limits.${unsupported}`,
      `is not a supported field. Allowed keys are ${Object.keys(runtimeRanges).join(", ")}`,
    );
  }
  for (const [key, [min, max]] of Object.entries(runtimeRanges)) {
    const n = limits[key];
    if (
      n !== undefined &&
      (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max)
    ) {
      throw failure(
        "invalid_ir",
        "js.limits." + key,
        `must be an integer in ${min}..${max}`,
      );
    }
  }
  return limits;
}

export function parseSkillJs(content: string, limits: SkillJsLimits = {}) {
  const bounds = { ...DEFAULT_SKILL_JS_LIMITS, ...limits };
  try {
    const obj = readPlainObject(JSON.parse(content), "js");
    assertKnownKeys(
      obj,
      [
        "format",
        "schemaVersion",
        "inputSchema",
        "outputSchema",
        "dependencies",
        "code",
        "verify",
        "limits",
      ],
      "js",
    );
    if (
      obj.format !== SKILL_JS_FORMAT ||
      obj.schemaVersion !== SKILL_JS_SCHEMA_VERSION
    )
      throw failure("invalid_ir", "js", "unsupported format or version");
    const body = (value: unknown, key: string, max: number) => {
      if (
        typeof value !== "string" ||
        !value.trim() ||
        Buffer.byteLength(value) > max
      )
        throw failure(
          "invalid_ir",
          "js." + key,
          "expected non-empty source within the byte limit",
        );
      return value;
    };
    const entries = Object.entries(
      readPlainObject(obj.dependencies, "js.dependencies"),
    );
    if (entries.length > bounds.maxDependencies)
      throw failure("invalid_ir", "js.dependencies", "too many dependencies");
    const dependencies = Object.fromEntries(
      entries.map(([alias, ref]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(alias))
          throw failure(
            "invalid_ir",
            "js.dependencies",
            "invalid dependency alias",
          );
        return [
          alias,
          validateSkillRef(ref, "js.dependencies." + alias),
        ] as const;
      }),
    );
    // Pin configured runtime defaults in the parsed document consumed by L4.
    const configured = {
      ...(limits.maxExecutionMs === undefined
        ? {}
        : { maxDurationMs: limits.maxExecutionMs }),
      ...(limits.maxSleepMsPerCall === undefined
        ? {}
        : { maxSleepMsPerCall: limits.maxSleepMsPerCall }),
      ...(limits.maxTotalSleepMs === undefined
        ? {}
        : { maxTotalSleepMs: limits.maxTotalSleepMs }),
    };
    const requested =
      obj.limits === undefined ? undefined : readRuntimeLimits(obj.limits);
    const runtimeLimits =
      Object.keys(configured).length === 0
        ? requested
        : readRuntimeLimits({ ...configured, ...requested });
    for (const key of [
      "maxDurationMs",
      "maxSleepMsPerCall",
      "maxTotalSleepMs",
    ] as const) {
      if (
        configured[key] !== undefined &&
        (runtimeLimits?.[key] ?? 0) > configured[key]
      ) {
        throw failure(
          "budget_exceeded",
          "js.limits." + key,
          "requested limit exceeds configured maximum",
        );
      }
    }
    const document: SkillJsDocument = {
      format: SKILL_JS_FORMAT,
      schemaVersion: SKILL_JS_SCHEMA_VERSION,
      dependencies,
      code: body(obj.code, "code", bounds.maxSourceBytes),
      ...(obj.verify === undefined
        ? {}
        : { verify: body(obj.verify, "verify", bounds.maxVerifyBytes) }),
      ...(obj.inputSchema === undefined
        ? {}
        : {
            inputSchema: readSkillDataSchema(obj.inputSchema, "js.inputSchema"),
          }),
      ...(obj.outputSchema === undefined
        ? {}
        : {
            outputSchema: readSkillDataSchema(
              obj.outputSchema,
              "js.outputSchema",
            ),
          }),
      ...(runtimeLimits === undefined ? {} : { limits: runtimeLimits }),
    };
    return { ok: true, document } as const;
  } catch (error) {
    const issue =
      error instanceof SkillValidationFailure
        ? error
        : failure(
            "invalid_ir",
            "js",
            error instanceof SyntaxError
              ? "must be valid JSON"
              : error instanceof Error
                ? error.message
                : "invalid JS artifact",
          );
    return { ok: false, diagnostics: [issue.diagnostic()] } as const;
  }
}

/**
 * L6.3 invocation resolver.
 *
 * One deep operation binds an exact Skill, its validated transitive closure,
 * the invocation inputs, trusted environment, authorization requirements, and
 * budget request/grant into an immutable FixedExecutionDescription. It never
 * executes a Skill, creates an execution id, or holds runtime state.
 */

import type { GameVersion, SkillRef } from "@ludensagent/capabilities/contracts";
import { matchGameVersion } from "@ludensagent/capabilities/contracts";
import type { RegistryContext, SkillRegistry } from "@ludensagent/capabilities/registry";
import {
  deepFreeze,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import type { ContractResolver } from "@ludensagent/capabilities/validation/contracts";
import { validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import {
  SkillValidationFailure,
  failure,
} from "@ludensagent/capabilities/validation/diagnostics";
import type { SkillValidationDiagnostic } from "@ludensagent/capabilities/validation/diagnostics";
import { SKILL_VALIDATION_LIMIT_KEYS } from "@ludensagent/capabilities/validation/validator";
import {
  buildSkillClosure,
  SKILL_CLOSURE_LIMIT_KEYS,
  type SkillClosureLimits,
  type SkillClosureResult,
} from "@ludensagent/capabilities/resolution/dependency-graph";
import {
  buildFixedDescription,
  buildSequenceFixedDescription,
  computeStaticBudgetRequest,
  type FixedExecutionDescription,
  type StaticBudgetGrant,
  type StaticBudgetRequest,
} from "@ludensagent/capabilities/resolution/fixed-description";
import {
  SKILL_IR_FORMAT,
  type SkillCondition,
  type SkillIrDocument,
  type SkillIrLimits,
  type SkillIrNode,
  type SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import {
  readContractDefinition,
  readSkillDataSchema,
  type ContractDefinition,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import {
  describeSignature,
  truncateSignature,
} from "@ludensagent/capabilities/validation/schema-description";
import {
  validateIrDocument,
  type SkillCallContract,
} from "@ludensagent/capabilities/validation/validator";

const DEFAULT_MAX_INPUT_BYTES = 64_000;
const MAX_INPUT_NODES = 256;
const MAX_INPUT_DEPTH = 16;

export interface TrustedBindingView {
  readonly readOnly?: boolean;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
  readonly available: boolean;
}

/**
 * Invocation environment supplied by trusted composition. Query/IR/model text
 * can never populate these fields.
 */
export interface TrustedResolveEnvironment {
  readonly actualGameVersion?: GameVersion;
  readonly environmentRevision: string;
  readonly allowedNamespaces: readonly string[];
  readonly bindings: readonly TrustedBindingView[];
  readonly authorization: {
    readonly grantRef: string;
    readonly allowedNamespaces: readonly string[];
  };
  readonly budget: StaticBudgetGrant;
}

export interface SkillResolutionLimits extends SkillClosureLimits {
  readonly maxInputBytes?: number;
}

export interface SkillResolverOptions {
  readonly registry: SkillRegistry;
  readonly context: RegistryContext;
  readonly contractResolver: ContractResolver;
  readonly limits?: SkillResolutionLimits;
}

export type ResolveStatus =
  | "resolved"
  | "invalid"
  | "unknown"
  | "unavailable"
  | "denied"
  | "not_found"
  | "stale";

export type SkillResolutionErrorCode = SkillValidationDiagnostic["code"];

export interface ResolveFailure {
  readonly status: Exclude<ResolveStatus, "resolved">;
  readonly code: SkillResolutionErrorCode;
  readonly root: SkillRef | null;
  readonly diagnostics: readonly SkillValidationDiagnostic[];
  /** Compact 1-line trusted inputContract signature when an input check failed. */
  readonly inputSignature?: string;
}

export type ResolveResult =
  | {
      readonly status: "resolved";
      readonly description: FixedExecutionDescription;
      /** Compact 1-line root inputContract signature for downstream input error hints. */
      readonly inputSignature?: string;
    }
  | ResolveFailure;

export interface SkillResolver {
  resolve(
    ref: SkillRef,
    inputs: unknown,
    env: TrustedResolveEnvironment,
  ): Promise<ResolveResult>;

  /**
   * Resolve an Agent-authored one-shot sequence. Every step is an exact Skill
   * with IR-typed inputs; a condition stops the remaining steps when it is
   * false or unknown. The result is one fixed description with a synthetic
   * sequence root.
   */
  resolveSequence(
    plan: SequencePlan,
    env: TrustedResolveEnvironment,
  ): Promise<ResolveResult>;

  /**
   * Resolve a standalone L6.3 IR program (such as a standing-order reflex) with
   * explicit root input/output schemas and validated runtime inputs into one
   * fixed execution description backed by a synthetic root node.
   */
  resolveIrProgram(
    plan: IrProgramPlan,
    env: TrustedResolveEnvironment,
  ): Promise<ResolveResult>;
}

export interface SequenceStepPlan {
  readonly callId: string;
  readonly ref: SkillRef;
  readonly inputs: Readonly<Record<string, SkillValueExpression>>;
  readonly condition?: SkillCondition;
}

export interface SequencePlan {
  readonly planId: string;
  readonly steps: readonly SequenceStepPlan[];
  readonly onError?: "continue" | "stop";
}

export interface IrProgramLimits extends SkillIrLimits {
  readonly maxInputBytes?: number;
}

export interface IrProgramPlan {
  readonly planId: string;
  readonly document: SkillIrDocument;
  readonly inputSchema: Extract<SkillDataSchema, { readonly type: "object" }>;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly outputSchema?: SkillDataSchema;
  readonly limits?: IrProgramLimits;
}

export const MAX_SEQUENCE_STEPS = 16;
const EMPTY_OBJECT_SCHEMA: SkillDataSchema = { type: "object", fields: {} };
export const SEQUENCE_PLAN_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_RESOLVE_SIGNATURE_CHARS = 480;
const RESOLVE_SIGNATURE_TRUNCATION = " ...(truncated; read inputContract)";
const SEQUENCE_DIAGNOSTIC_STEP_RE =
  /^(?:ir\.root\.)?steps\[(\d+)\](?:\.then)?\.inputs(?:$|\.|\[)/;

function boundedInputSignature(
  skillId: string,
  schema: SkillDataSchema,
): string {
  return truncateSignature(
    `${skillId}(${describeSignature(schema)})`,
    MAX_RESOLVE_SIGNATURE_CHARS,
    RESOLVE_SIGNATURE_TRUNCATION,
  );
}

function skillClosureFailure(
  closure: Exclude<SkillClosureResult, { status: "valid" }>,
  root: SkillRef,
): ResolveFailure {
  const first = closure.diagnostics[0]!;
  const failingRef = first.relatedRefs?.[0];
  const rootMissing =
    closure.status === "invalid" &&
    first.code === "skill_not_found" &&
    first.path === "definition" &&
    failingRef !== undefined &&
    skillRefKey(failingRef) === skillRefKey(root);
  const status: Exclude<ResolveStatus, "resolved"> =
    first.code === "permission_denied"
      ? "denied"
      : rootMissing
        ? "not_found"
        : closure.status;
  return {
    status,
    code: first.code,
    root,
    diagnostics: closure.diagnostics,
  };
}

/**
 * Namespace, version and binding checks shared by a single Skill and every
 * step of a sequence.
 */
function closureEnvironmentFailure(
  closure: Extract<SkillClosureResult, { status: "valid" }>,
  env: TrustedResolveEnvironment,
): ResolveFailure | undefined {
  const root = closure.root;
  if (env.actualGameVersion === undefined) {
    return failureResult(
      "unknown",
      "version_unknown",
      root,
      "environment.actualGameVersion",
      "game-version compatibility is unknown (no trusted actual game version)",
    );
  }
  const verifyTargets = new Set(
    closure.nodes
      .flatMap((node) => node.verifyCallTargets ?? [])
      .map(skillRefKey),
  );
  for (const node of closure.nodes) {
    if (!env.allowedNamespaces.includes(node.ref.namespace)) {
      return failureResult(
        "denied",
        "namespace_denied",
        root,
        "definition.namespace",
        `namespace ${node.ref.namespace} is not in the trusted environment scope`,
        [node.ref],
      );
    }
    if (!env.authorization.allowedNamespaces.includes(node.ref.namespace)) {
      return failureResult(
        "denied",
        "permission_denied",
        root,
        "definition.namespace",
        `namespace ${node.ref.namespace} is not covered by the invocation grant`,
        [node.ref],
      );
    }
    const match = matchGameVersion(
      node.gameVersionRequirement,
      env.actualGameVersion,
    );
    if (match.status === "incompatible") {
      return failureResult(
        "invalid",
        "version_incompatible",
        root,
        "definition.gameVersionRequirement",
        "the Skill game-version requirement does not match the trusted actual game version",
        [node.ref],
      );
    }
    if (match.status === "unknown") {
      return failureResult(
        "unknown",
        "version_unknown",
        root,
        "definition.gameVersionRequirement",
        `game-version compatibility is unknown (${match.reason})`,
        [node.ref],
      );
    }
    if (node.kind === "base") {
      const registration = node.analysis.view.baseRegistration!;
      const binding = env.bindings.find(
        (entry) =>
          entry.bindingKey === registration.implementation.bindingKey,
      );
      if (binding === undefined) {
        return failureResult(
          "unknown",
          "binding_unknown",
          root,
          "baseRegistration.implementation",
          "no trusted binding view confirms this base implementation",
          [node.ref],
        );
      }
      if (
        binding.implementationId !==
          registration.implementation.implementationId ||
        binding.implementationVersion !==
          registration.implementation.implementationVersion
      ) {
        return failureResult(
          "unavailable",
          "binding_unknown",
          root,
          "baseRegistration.implementation",
          "the trusted binding identity does not match the registration",
          [node.ref],
        );
      }
      if (
        binding.readOnly === false &&
        verifyTargets.has(skillRefKey(node.ref))
      ) {
        return failureResult(
          "denied",
          "permission_denied",
          root,
          "environment.bindings",
          "verification requires a read-only binding",
          [node.ref],
        );
      }
      if (!binding.available) {
        return failureResult(
          "unavailable",
          "binding_unknown",
          root,
          "baseRegistration.implementation",
          "the trusted binding view reports this implementation as unavailable",
          [node.ref],
        );
      }
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw failure("invalid_input", path, "must be an object");
  }
  return value;
}

function assertKnownKeys(
  object: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(object).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw failure(
      "invalid_input",
      `${path}.${unknown}`,
      "is not a supported field",
    );
  }
}

function readString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw failure("invalid_input", path, "must be a non-empty string");
  }
  return value;
}

function readStringArray(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string" && entry.length > 0)
  ) {
    throw failure(
      "invalid_input",
      path,
      "must be an array of non-empty strings",
    );
  }
  return [...new Set(value as string[])].sort();
}

function readPositiveInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw failure("invalid_input", path, "must be a positive integer");
  }
  return value;
}

function readGameVersion(value: unknown, path: string): GameVersion {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["scheme", "value"], path);
  return {
    scheme: readString(object.scheme, `${path}.scheme`),
    value: readString(object.value, `${path}.value`),
  };
}

function readBindings(value: unknown): TrustedBindingView[] {
  if (!Array.isArray(value)) {
    throw failure("invalid_input", "environment.bindings", "must be an array");
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const path = `environment.bindings[${index}]`;
    const object = readRecord(entry, path);
    assertKnownKeys(
      object,
      [
        "bindingKey",
        "implementationId",
        "implementationVersion",
        "available",
        "readOnly",
      ],
      path,
    );
    const bindingKey = readString(object.bindingKey, `${path}.bindingKey`);
    if (seen.has(bindingKey)) {
      throw failure("invalid_input", `${path}.bindingKey`, "must be unique");
    }
    seen.add(bindingKey);
    if (object.readOnly !== undefined && typeof object.readOnly !== "boolean") {
      throw failure("invalid_input", path + ".readOnly", "must be a boolean");
    }
    if (typeof object.available !== "boolean") {
      throw failure("invalid_input", `${path}.available`, "must be a boolean");
    }
    return {
      bindingKey,
      implementationId: readString(
        object.implementationId,
        `${path}.implementationId`,
      ),
      implementationVersion: readString(
        object.implementationVersion,
        `${path}.implementationVersion`,
      ),
      available: object.available,
      ...(object.readOnly === undefined ? {} : { readOnly: object.readOnly }),
    };
  });
}

function readEnvironment(value: unknown): TrustedResolveEnvironment {
  const object = readRecord(value, "environment");
  assertKnownKeys(
    object,
    [
      "actualGameVersion",
      "environmentRevision",
      "allowedNamespaces",
      "bindings",
      "authorization",
      "budget",
    ],
    "environment",
  );
  const actualGameVersion =
    object.actualGameVersion === undefined
      ? undefined
      : readGameVersion(object.actualGameVersion, "environment.actualGameVersion");
  const authorization = readRecord(
    object.authorization,
    "environment.authorization",
  );
  assertKnownKeys(
    authorization,
    ["grantRef", "allowedNamespaces"],
    "environment.authorization",
  );
  const budget = readRecord(object.budget, "environment.budget");
  assertKnownKeys(
    budget,
    [
      "budgetRef",
      "maxClosureNodes",
      "maxDepth",
      "maxCalls",
      "maxLoopIterations",
    ],
    "environment.budget",
  );
  return deepFreeze({
    ...(actualGameVersion === undefined ? {} : { actualGameVersion }),
    environmentRevision: readString(
      object.environmentRevision,
      "environment.environmentRevision",
    ),
    allowedNamespaces: readStringArray(
      object.allowedNamespaces,
      "environment.allowedNamespaces",
    ),
    bindings: readBindings(object.bindings),
    authorization: {
      grantRef: readString(
        authorization.grantRef,
        "environment.authorization.grantRef",
      ),
      allowedNamespaces: readStringArray(
        authorization.allowedNamespaces,
        "environment.authorization.allowedNamespaces",
      ),
    },
    budget: {
      budgetRef: readString(budget.budgetRef, "environment.budget.budgetRef"),
      maxClosureNodes: readPositiveInteger(
        budget.maxClosureNodes,
        "environment.budget.maxClosureNodes",
      ),
      maxDepth: readPositiveInteger(
        budget.maxDepth,
        "environment.budget.maxDepth",
      ),
      maxCalls: readPositiveInteger(
        budget.maxCalls,
        "environment.budget.maxCalls",
      ),
      maxLoopIterations: readPositiveInteger(
        budget.maxLoopIterations,
        "environment.budget.maxLoopIterations",
      ),
    },
  });
}

function cloneJsonValue(
  value: unknown,
  path: string,
  depth: number,
  state: { nodes: number },
  stack: Set<object>,
): unknown {
  if (depth > MAX_INPUT_DEPTH) {
    throw failure("resolver_limit_exceeded", path, "input is too deep");
  }
  state.nodes += 1;
  if (state.nodes > MAX_INPUT_NODES) {
    throw failure(
      "resolver_limit_exceeded",
      path,
      "input has too many values",
    );
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw failure("contract_mismatch", path, "must be a finite number");
    }
    if (Object.is(value, -0)) {
      throw failure("contract_mismatch", path, "must not be -0");
    }
    return value;
  }
  if (typeof value !== "object") {
    throw failure("contract_mismatch", path, "must be a JSON value");
  }
  if (stack.has(value)) {
    throw failure("contract_mismatch", path, "must not contain a cycle");
  }
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const clone: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) {
          throw failure("contract_mismatch", path, "must not be sparse");
        }
        clone.push(
          cloneJsonValue(
            value[index],
            `${path}[${index}]`,
            depth + 1,
            state,
            stack,
          ),
        );
      }
      return clone;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw failure("contract_mismatch", path, "must be a plain object");
    }
    const clone: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value)) {
      clone[key] = cloneJsonValue(
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
        depth + 1,
        state,
        stack,
      );
    }
    return clone;
  } finally {
    stack.delete(value);
  }
}

function exceededBudget(request: StaticBudgetRequest, grant: StaticBudgetGrant): string {
  return (["maxClosureNodes", "maxDepth", "maxCalls", "maxLoopIterations"] as const)
    .flatMap((field) => {
      const requested = field === "maxClosureNodes" ? request.closureNodes : request[field];
      return requested > grant[field] ? [`${field} requested=${requested}, granted=${grant[field]}`] : [];
    })
    .join("; ");
}

function failureResult(
  status: Exclude<ResolveStatus, "resolved">,
  code: SkillResolutionErrorCode,
  root: SkillRef | null,
  path: string,
  message: string,
  relatedRefs?: readonly SkillRef[],
): ResolveFailure {
  return {
    status,
    code,
    root,
    diagnostics: [
      {
        code,
        severity: "error",
        path,
        message,
        ...(relatedRefs === undefined ? {} : { relatedRefs }),
      },
    ],
  };
}

function splitResolutionLimits(limits: SkillResolutionLimits | undefined): {
  readonly closureLimits: SkillClosureLimits;
  readonly maxInputBytes: number;
} {
  if (
    limits !== undefined &&
    (typeof limits !== "object" || limits === null || Array.isArray(limits))
  ) {
    throw failure("invalid_input", "limits", "must be an object");
  }
  const allowed = new Set<string>([
    ...SKILL_VALIDATION_LIMIT_KEYS,
    ...SKILL_CLOSURE_LIMIT_KEYS,
    "maxInputBytes",
  ]);
  const closureLimits: Record<string, number> = {};
  let maxInputBytes = DEFAULT_MAX_INPUT_BYTES;
  for (const [key, value] of Object.entries(limits ?? {})) {
    if (!allowed.has(key)) {
      throw failure(
        "invalid_input",
        `limits.${key}`,
        "is not a supported field",
      );
    }
    if (value === undefined) {
      continue;
    }
    const positive = readPositiveInteger(value, `limits.${key}`);
    if (key === "maxInputBytes") {
      maxInputBytes = positive;
    } else {
      closureLimits[key] = positive;
    }
  }
  return {
    closureLimits: closureLimits as SkillClosureLimits,
    maxInputBytes,
  };
}

export function createSkillResolver(
  options: SkillResolverOptions,
): SkillResolver {
  if (typeof options !== "object" || options === null) {
    throw failure("invalid_input", "options", "must be an object");
  }
  if (
    typeof options.registry !== "object" ||
    options.registry === null ||
    typeof options.registry.getExact !== "function"
  ) {
    throw failure("invalid_input", "options.registry", "must provide getExact");
  }
  if (typeof options.context !== "object" || options.context === null) {
    throw failure("invalid_input", "options.context", "must be an object");
  }
  if (
    typeof options.contractResolver !== "object" ||
    options.contractResolver === null ||
    typeof options.contractResolver.resolve !== "function"
  ) {
    throw failure(
      "invalid_input",
      "options.contractResolver",
      "must provide resolve",
    );
  }
  const { closureLimits, maxInputBytes } = splitResolutionLimits(
    options.limits,
  );
  const reader = {
    getExact: (ref: SkillRef) =>
      options.registry.getExact(ref, options.context),
  };

  return {
    async resolve(refValue, inputsValue, envValue): Promise<ResolveResult> {
      let root: SkillRef;
      try {
        root = validateSkillRef(refValue, "ref");
      } catch (error) {
        return failureResult(
          "invalid",
          "invalid_skill_ref",
          null,
          "ref",
          error instanceof Error ? error.message : String(error),
        );
      }

      let env: TrustedResolveEnvironment;
      try {
        env = readEnvironment(envValue);
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? error
            : new SkillValidationFailure(
                "invalid_input",
                "environment",
                error instanceof Error ? error.message : String(error),
              );
        return {
          status: "invalid",
          code: diagnosed.code,
          root,
          diagnostics: [diagnosed.diagnostic()],
        };
      }

      const closure = await buildSkillClosure(root, {
        reader,
        contractResolver: options.contractResolver,
        limits: closureLimits,
      });
      if (closure.status !== "valid") {
        return skillClosureFailure(closure, root);
      }

      // A fixed description always pins the trusted actual game version and
      // every closure node's namespace, version and binding.
      const actualGameVersion = env.actualGameVersion;
      if (actualGameVersion === undefined) {
        return failureResult(
          "unknown",
          "version_unknown",
          root,
          "environment.actualGameVersion",
          "game-version compatibility is unknown (no trusted actual game version)",
        );
      }
      const envFailure = closureEnvironmentFailure(closure, env);
      if (envFailure !== undefined) {
        return envFailure;
      }

      const rootNode = closure.nodes.find(
        (node) => skillRefKey(node.ref) === skillRefKey(root),
      )!;
      const rootInputSignature = boundedInputSignature(
        root.skillId,
        rootNode.analysis.inputContract.input,
      );

      let inputs: unknown;
      try {
        const state = { nodes: 0 };
        const clone = cloneJsonValue(
          inputsValue,
          "inputs",
          0,
          state,
          new Set<object>(),
        );
        if (
          Buffer.byteLength(JSON.stringify(clone), "utf8") > maxInputBytes
        ) {
          throw failure(
            "resolver_limit_exceeded",
            "inputs",
            "input exceeds the byte limit",
          );
        }
        validateDataValue(
          rootNode.analysis.inputContract.input,
          clone,
          "inputs",
        );
        inputs = deepFreeze(clone);
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? error
            : new SkillValidationFailure(
                "contract_mismatch",
                "inputs",
                error instanceof Error ? error.message : String(error),
              );
        return {
          status: "invalid",
          code: diagnosed.code,
          root,
          diagnostics: [diagnosed.diagnostic()],
          ...(diagnosed.code === "contract_mismatch"
            ? { inputSignature: rootInputSignature }
            : {}),
        };
      }

      const budgetRequest = computeStaticBudgetRequest(closure.nodes);
      const exceeded = exceededBudget(budgetRequest, env.budget);
      if (exceeded) {
        return failureResult(
          "denied",
          "budget_exceeded",
          root,
          "budget",
          exceeded,
        );
      }

      return {
        status: "resolved",
        description: buildFixedDescription({
          closure,
          inputs,
          environment: {
            actualGameVersion,
            environmentRevision: env.environmentRevision,
            allowedNamespaces: env.allowedNamespaces,
          },
          authorization: env.authorization,
          budgetRequest,
          budgetGrant: env.budget,
        }),
        inputSignature: rootInputSignature,
      };
    },

    async resolveSequence(
      planValue: SequencePlan,
      envValue: TrustedResolveEnvironment,
    ): Promise<ResolveResult> {
      let env: TrustedResolveEnvironment;
      try {
        env = readEnvironment(envValue);
      } catch (error) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "environment",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (env.actualGameVersion === undefined) {
        return failureResult(
          "unknown",
          "version_unknown",
          null,
          "environment.actualGameVersion",
          "game-version compatibility is unknown (no trusted actual game version)",
        );
      }
      const actualGameVersion = env.actualGameVersion;

      const plan: unknown = planValue;
      if (!isRecord(plan)) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "plan",
          "must be an object",
        );
      }
      const planId = plan.planId;
      if (
        typeof planId !== "string" ||
        !SEQUENCE_PLAN_ID_PATTERN.test(planId)
      ) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "plan.planId",
          "must be 1-64 chars of letters, digits, dot, underscore or dash",
        );
      }
      const rawSteps = plan.steps;
      if (
        !Array.isArray(rawSteps) ||
        rawSteps.length < 1 ||
        rawSteps.length > MAX_SEQUENCE_STEPS
      ) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "plan.steps",
          `must contain 1-${MAX_SEQUENCE_STEPS} steps`,
        );
      }

      const rawOnError = plan.onError;
      if (
        rawOnError !== undefined &&
        rawOnError !== "stop" &&
        rawOnError !== "continue"
      ) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "plan.onError",
          'must be "continue" or "stop"',
        );
      }
      const onError: "continue" | "stop" | undefined = rawOnError;

      const callIds = new Set<string>();
      const steps: SequenceStepPlan[] = [];
      for (let index = 0; index < rawSteps.length; index += 1) {
        const raw: unknown = rawSteps[index];
        if (!isRecord(raw)) {
          return failureResult(
            "invalid",
            "invalid_input",
            null,
            `plan.steps[${index}]`,
            "must be an object",
          );
        }
        const callId = raw.callId;
        if (
          typeof callId !== "string" ||
          !SEQUENCE_PLAN_ID_PATTERN.test(callId) ||
          callIds.has(callId)
        ) {
          return failureResult(
            "invalid",
            "invalid_input",
            null,
            `plan.steps[${index}].callId`,
            "must be a unique 1-64 char identifier",
          );
        }
        callIds.add(callId);
        let ref: SkillRef;
        try {
          ref = validateSkillRef(raw.ref, `plan.steps[${index}].ref`);
        } catch (error) {
          return failureResult(
            "invalid",
            "invalid_skill_ref",
            null,
            `plan.steps[${index}].ref`,
            error instanceof Error ? error.message : String(error),
          );
        }
        if (!isRecord(raw.inputs)) {
          return failureResult(
            "invalid",
            "invalid_input",
            ref,
            `plan.steps[${index}].inputs`,
            "must be an object",
          );
        }
        steps.push({
          callId,
          ref,
          inputs: raw.inputs as Readonly<Record<string, SkillValueExpression>>,
          ...(raw.condition === undefined
            ? {}
            : { condition: raw.condition as SkillCondition }),
        });
      }

      const closures: Extract<
        SkillClosureResult,
        { status: "valid" }
      >[] = [];
      const callContracts = new Map<string, SkillCallContract>();
      for (const [index, step] of steps.entries()) {
        const closure = await buildSkillClosure(step.ref, {
          reader,
          contractResolver: options.contractResolver,
          limits: closureLimits,
        });
        if (closure.status !== "valid") {
          const failure = skillClosureFailure(closure, step.ref);
          return {
            ...failure,
            diagnostics: failure.diagnostics.map((diagnostic) => ({
              ...diagnostic,
              path: `steps[${index}].${diagnostic.path}`,
            })),
          };
        }
        const envFailure = closureEnvironmentFailure(closure, env);
        if (envFailure !== undefined) {
          return envFailure;
        }
        const rootNode = closure.nodes.find(
          (node) => skillRefKey(node.ref) === skillRefKey(step.ref),
        )!;
        const input = rootNode.analysis.inputContract;
        const output = rootNode.analysis.outputContract;
        closures.push(closure);
        callContracts.set(skillRefKey(step.ref), { input, output });
      }

      const callNodes = steps.map((step) => ({
        type: "call" as const,
        callId: step.callId,
        target: step.ref,
        inputs: step.inputs,
      }));
      const unknownStopMode =
        onError === "continue" ? ("continue" as const) : ("stop" as const);
      const ir: SkillIrDocument = {
        format: SKILL_IR_FORMAT,
        schemaVersion: 1,
        root: {
          type: "sequence",
          ...(onError === undefined ? {} : { onError }),
          steps: steps.map((step, index) =>
            step.condition === undefined
              ? callNodes[index]!
              : {
                  type: "if" as const,
                  condition: step.condition,
                  then: callNodes[index]!,
                  onFalse: "stop" as const,
                  onUnknown: unknownStopMode,
                },
          ),
        },
        outputs: {},
      };
      const serializedIr = JSON.stringify(ir);
      if (Buffer.byteLength(serializedIr, "utf8") > maxInputBytes) {
        return failureResult(
          "invalid",
          "resolver_limit_exceeded",
          steps[0]!.ref,
          "plan.steps",
          "sequence inputs exceed the byte limit",
        );
      }
      const parsed = parseSkillIr(serializedIr);
      if (!parsed.ok) {
        return {
          status: "invalid",
          code: parsed.diagnostics[0]!.code,
          root: steps[0]!.ref,
          diagnostics: parsed.diagnostics,
        };
      }
      try {
        validateIrDocument({
          document: parsed.document,
          input: EMPTY_OBJECT_SCHEMA,
          output: EMPTY_OBJECT_SCHEMA,
          callContracts,
        });
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? error
            : new SkillValidationFailure(
                "invalid_ir",
                "ir",
                error instanceof Error ? error.message : String(error),
              );
        const stepMatch =
          diagnosed.code === "contract_mismatch"
            ? SEQUENCE_DIAGNOSTIC_STEP_RE.exec(diagnosed.path)
            : null;
        const failingStep =
          stepMatch === null ? undefined : steps[Number(stepMatch[1])];
        const stepContract =
          failingStep === undefined
            ? undefined
            : callContracts.get(skillRefKey(failingStep.ref));
        const stepSignature =
          failingStep !== undefined && stepContract !== undefined
            ? boundedInputSignature(
                failingStep.ref.skillId,
                stepContract.input.input,
              )
            : undefined;
        return {
          status: "invalid",
          code: diagnosed.code,
          root: steps[0]!.ref,
          diagnostics: [diagnosed.diagnostic()],
          ...(stepSignature === undefined
            ? {}
            : { inputSignature: stepSignature }),
        };
      }

      const requests = closures.map((entry) =>
        computeStaticBudgetRequest(entry.nodes),
      );
      const budgetRequest = {
        closureNodes:
          requests.reduce((sum, entry) => sum + entry.closureNodes, 0) + 1,
        maxDepth: Math.max(
          1,
          parsed.maxDepth,
          ...requests.map((entry) => entry.maxDepth),
        ),
        maxCalls:
          requests.reduce((sum, entry) => sum + entry.maxCalls, 0) +
          steps.length,
        maxLoopIterations: requests.reduce(
          (sum, entry) => sum + entry.maxLoopIterations,
          0,
        ),
        runtimeEnforcementRequired: true,
      };
      const exceeded = exceededBudget(budgetRequest, env.budget);
      if (exceeded) {
        return failureResult(
          "denied",
          "budget_exceeded",
          steps[0]!.ref,
          "budget",
          exceeded,
        );
      }

      return {
        status: "resolved",
        description: buildSequenceFixedDescription({
          planId,
          ir: parsed.document,
          closures,
          inputs: {},
          environment: {
            actualGameVersion,
            environmentRevision: env.environmentRevision,
            allowedNamespaces: env.allowedNamespaces,
          },
          authorization: env.authorization,
          budgetRequest,
          budgetGrant: env.budget,
          maxDepth: parsed.maxDepth,
          callSites: parsed.callSites,
        }),
      };
    },

    async resolveIrProgram(
      planValue: IrProgramPlan,
      envValue: TrustedResolveEnvironment,
    ): Promise<ResolveResult> {
      let env: TrustedResolveEnvironment;
      try {
        env = readEnvironment(envValue);
      } catch (error) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "environment",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (env.actualGameVersion === undefined) {
        return failureResult(
          "unknown",
          "version_unknown",
          null,
          "environment.actualGameVersion",
          "game-version compatibility is unknown (no trusted actual game version)",
        );
      }
      const actualGameVersion = env.actualGameVersion;

      const plan: unknown = planValue;
      if (!isRecord(plan)) {
        return failureResult("invalid", "invalid_input", null, "plan", "must be an object");
      }
      const planId = plan.planId;
      if (typeof planId !== "string" || !SEQUENCE_PLAN_ID_PATTERN.test(planId)) {
        return failureResult(
          "invalid",
          "invalid_input",
          null,
          "plan.planId",
          "must be 1-64 chars of letters, digits, dot, underscore or dash",
        );
      }
      if (!isRecord(plan.document)) {
        return failureResult("invalid", "invalid_input", null, "plan.document", "must be an object");
      }
      let inputSchema: SkillDataSchema;
      let outputSchema: SkillDataSchema;
      try {
        inputSchema = readSkillDataSchema(plan.inputSchema, "plan.inputSchema");
        if (inputSchema.type !== "object") {
          throw failure("invalid_input", "plan.inputSchema", "must be an object schema");
        }
        outputSchema =
          plan.outputSchema === undefined
            ? { type: "object", fields: {}, additional: true }
            : readSkillDataSchema(plan.outputSchema, "plan.outputSchema");
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? error
            : new SkillValidationFailure(
                "invalid_input",
                "plan.inputSchema",
                error instanceof Error ? error.message : String(error),
              );
        return {
          status: "invalid",
          code: diagnosed.code,
          root: null,
          diagnostics: [diagnosed.diagnostic()],
        };
      }

      let rawLimits: Record<string, unknown> | undefined;
      if (plan.limits !== undefined) {
        if (!isRecord(plan.limits)) {
          return failureResult("invalid", "invalid_input", null, "plan.limits", "must be an object");
        }
        rawLimits = plan.limits;
      }
      const rawMaxBytes = rawLimits?.maxInputBytes;
      const effectiveMaxInputBytes =
        typeof rawMaxBytes === "number" &&
        Number.isSafeInteger(rawMaxBytes) &&
        rawMaxBytes > 0
          ? Math.min(rawMaxBytes, maxInputBytes)
          : maxInputBytes;
      const irParseLimits: SkillIrLimits | undefined =
        rawLimits === undefined
          ? undefined
          : (() => {
              const { maxInputBytes: _ignored, ...rest } = rawLimits;
              return rest as SkillIrLimits;
            })();
      let serializedIr: string;
      try {
        serializedIr = JSON.stringify(plan.document);
      } catch (error) {
        return failureResult(
          "invalid",
          "invalid_ir",
          null,
          "plan.document",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (Buffer.byteLength(serializedIr, "utf8") > effectiveMaxInputBytes) {
        return failureResult(
          "invalid",
          "resolver_limit_exceeded",
          null,
          "plan.document",
          "IR document exceeds the byte limit",
        );
      }
      const parsed = parseSkillIr(serializedIr, irParseLimits);
      if (!parsed.ok) {
        return {
          status: "invalid",
          code: parsed.diagnostics[0]!.code,
          root: null,
          diagnostics: parsed.diagnostics,
        };
      }

      const targets: SkillRef[] = [];
      const seenTargets = new Set<string>();
      const collectTargets = (node: SkillIrNode): number => {
        switch (node.type) {
          case "call": {
            const key = skillRefKey(node.target);
            if (!seenTargets.has(key)) {
              seenTargets.add(key);
              targets.push(node.target);
            }
            return 0;
          }
          case "sequence":
            return node.steps.reduce((sum, step) => sum + collectTargets(step), 0);
          case "if":
            return (
              collectTargets(node.then) +
              (node.else === undefined ? 0 : collectTargets(node.else)) +
              (node.unknown === undefined ? 0 : collectTargets(node.unknown))
            );
          case "foreach":
            return node.maxItems + collectTargets(node.body);
          case "repeat":
            return node.maxIterations + collectTargets(node.body);
        }
      };
      const irLoopIterations = collectTargets(parsed.document.root);
      if (targets.length === 0) {
        return failureResult(
          "invalid",
          "invalid_ir",
          null,
          "plan.document.root",
          "IR program must contain at least one call target",
        );
      }

      const closures: Extract<SkillClosureResult, { status: "valid" }>[] = [];
      const callContracts = new Map<string, SkillCallContract>();
      for (const target of targets) {
        const closure = await buildSkillClosure(target, {
          reader,
          contractResolver: options.contractResolver,
          limits: closureLimits,
        });
        if (closure.status !== "valid") {
          return skillClosureFailure(closure, target);
        }
        const envFailure = closureEnvironmentFailure(closure, env);
        if (envFailure !== undefined) {
          return envFailure;
        }
        const rootNode = closure.nodes.find(
          (node) => skillRefKey(node.ref) === skillRefKey(target),
        )!;
        closures.push(closure);
        callContracts.set(skillRefKey(target), {
          input: rootNode.analysis.inputContract,
          output: rootNode.analysis.outputContract,
        });
      }

      try {
        validateIrDocument({
          document: parsed.document,
          input: inputSchema,
          output: outputSchema,
          callContracts,
        });
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? error
            : new SkillValidationFailure(
                "invalid_ir",
                "ir",
                error instanceof Error ? error.message : String(error),
              );
        return {
          status: "invalid",
          code: diagnosed.code,
          root: targets[0]!,
          diagnostics: [diagnosed.diagnostic()],
        };
      }

      let inputs: unknown;
      try {
        const clone = cloneJsonValue(
          plan.inputs,
          "inputs",
          0,
          { nodes: 0 },
          new Set<object>(),
        );
        if (Buffer.byteLength(JSON.stringify(clone), "utf8") > effectiveMaxInputBytes) {
          throw failure("resolver_limit_exceeded", "inputs", "input exceeds the byte limit");
        }
        validateDataValue(inputSchema, clone, "inputs");
        inputs = deepFreeze(clone);
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? error
            : new SkillValidationFailure(
                "contract_mismatch",
                "inputs",
                error instanceof Error ? error.message : String(error),
              );
        return {
          status: "invalid",
          code: diagnosed.code,
          root: targets[0]!,
          diagnostics: [diagnosed.diagnostic()],
        };
      }

      const requests = closures.map((entry) => computeStaticBudgetRequest(entry.nodes));
      const budgetRequest = {
        closureNodes: requests.reduce((sum, entry) => sum + entry.closureNodes, 0) + 1,
        maxDepth: Math.max(1, parsed.maxDepth, ...requests.map((entry) => entry.maxDepth)),
        maxCalls: requests.reduce((sum, entry) => sum + entry.maxCalls, 0) + parsed.callSites,
        maxLoopIterations:
          requests.reduce((sum, entry) => sum + entry.maxLoopIterations, 0) + irLoopIterations,
        runtimeEnforcementRequired: true,
      };
      const exceeded = exceededBudget(budgetRequest, env.budget);
      if (exceeded) {
        return failureResult("denied", "budget_exceeded", targets[0]!, "budget", exceeded);
      }

      return {
        status: "resolved",
        description: buildSequenceFixedDescription({
          planId,
          ir: parsed.document,
          closures,
          inputs,
          environment: {
            actualGameVersion,
            environmentRevision: env.environmentRevision,
            allowedNamespaces: env.allowedNamespaces,
          },
          authorization: env.authorization,
          budgetRequest,
          budgetGrant: env.budget,
          maxDepth: parsed.maxDepth,
          callSites: parsed.callSites,
        }),
      };
    },
  };
}

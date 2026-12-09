/**
 * Fixed-description admission checks.
 *
 * L4 accepts only a complete, immutable L6.3 description. It re-checks the
 * supported schema, exact closure/order/edges, node identities, base
 * implementation identities, and budget bounds. It never resolves, repairs,
 * or selects a different version.
 */

import {
  FIXED_EXECUTION_FORMAT,
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
  type FixedExecutionNode,
} from "@ludensagent/capabilities/resolution/fixed-description";
import { SKILL_IR_FORMAT } from "@ludensagent/capabilities/ir/types";
import type {
  SkillIrDocument,
  SkillIrNode,
} from "@ludensagent/capabilities/ir/types";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  SUPPORTED_FIXED_EXECUTION_SCHEMA_VERSION,
} from "@ludensagent/execution/contracts";
import { executionFailure } from "@ludensagent/execution/errors";

import { readRuntimeLimits } from "@ludensagent/capabilities/js/parser";
import { readSkillDataSchema } from "@ludensagent/capabilities/validation/contracts";

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

export function skillRefKey(ref: SkillRef): string {
  return [
    ref.namespace,
    ref.skillId,
    ref.version,
    ref.contentHash,
  ].join("\u0000");
}

export function sameSkillRef(left: SkillRef, right: SkillRef): boolean {
  return skillRefKey(left) === skillRefKey(right);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function assertBudgetInteger(value: unknown, path: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw executionFailure(
      "invalid_description",
      `${path} must be a non-negative safe integer`,
    );
  }
  return value;
}

function assertRef(ref: unknown, path: string): asserts ref is SkillRef {
  if (typeof ref !== "object" || ref === null) {
    throw executionFailure(
      "invalid_description",
      `${path} must be a SkillRef object`,
    );
  }
  const candidate = ref as Record<string, unknown>;
  for (const field of [
    "namespace",
    "skillId",
    "version",
    "contentHash",
  ] as const) {
    if (!isNonEmptyString(candidate[field])) {
      throw executionFailure(
        "invalid_description",
        `${path}.${field} must be a non-empty string`,
      );
    }
  }
}

export function collectIrTargets(
  node: SkillIrNode,
  targets: SkillRef[],
): void {
  switch (node.type) {
    case "sequence":
      for (const step of node.steps) {
        collectIrTargets(step, targets);
      }
      return;
    case "call":
      targets.push(node.target);
      return;
    case "if":
      collectIrTargets(node.then, targets);
      if (node.else !== undefined) {
        collectIrTargets(node.else, targets);
      }
      if (node.unknown !== undefined) {
        collectIrTargets(node.unknown, targets);
      }
      return;
    case "foreach":
    case "repeat":
      collectIrTargets(node.body, targets);
      return;
    default: {
      const forged = node as unknown as { readonly type?: unknown };
      throw executionFailure(
        "unsupported_schema",
        `unsupported IR node ${String(forged.type)}`,
      );
    }
  }
}

function assertIrDocument(
  ir: unknown,
  path: string,
  knownRefs: ReadonlySet<string>,
): asserts ir is SkillIrDocument {
  if (typeof ir !== "object" || ir === null) {
    throw executionFailure(
      "invalid_description",
      `${path} must be an IR document`,
    );
  }
  const document = ir as Record<string, unknown>;
  if (document.format !== SKILL_IR_FORMAT) {
    throw executionFailure(
      "unsupported_schema",
      `${path}.format is unsupported`,
    );
  }
  if (document.schemaVersion !== 1) {
    throw executionFailure(
      "unsupported_schema",
      `${path}.schemaVersion is unsupported`,
    );
  }
  if (typeof document.root !== "object" || document.root === null) {
    throw executionFailure(
      "invalid_description",
      `${path}.root must be an IR node`,
    );
  }
  const targets: SkillRef[] = [];
  collectIrTargets(document.root as SkillIrNode, targets);
  for (const target of targets) {
    assertRef(target, `${path}.root call target`);
    if (!knownRefs.has(skillRefKey(target))) {
      throw executionFailure(
        "invalid_description",
        `${path} calls ${target.skillId} which is not in the fixed closure`,
      );
    }
  }
}

function assertNode(
  node: FixedExecutionNode,
  path: string,
  knownRefs: ReadonlySet<string>,
): void {
  const candidate = node as unknown as Record<string, unknown>;
  assertRef(candidate.ref, `${path}.ref`);
  if (candidate.versionMatch === undefined) {
    throw executionFailure(
      "invalid_description",
      `${path}.versionMatch must be present`,
    );
  }
  const versionMatch = candidate.versionMatch as Record<string, unknown>;
  if (versionMatch.status !== "compatible") {
    throw executionFailure(
      "invalid_description",
      `${path} is not version-compatible`,
    );
  }
  if (candidate.kind === "base") {
    const base = candidate.base as Record<string, unknown> | undefined;
    if (base === undefined) {
      throw executionFailure(
        "invalid_description",
        `${path}.base is required for a base node`,
      );
    }
    for (const field of [
      "registrationId",
      "providerId",
      "providerRegistrationRevision",
    ] as const) {
      if (!isNonEmptyString(base[field])) {
        throw executionFailure(
          "invalid_description",
          `${path}.base.${field} must be a non-empty string`,
        );
      }
    }
    const implementation = base.implementation as
      | Record<string, unknown>
      | undefined;
    if (implementation === undefined) {
      throw executionFailure(
        "invalid_description",
        `${path}.base.implementation is required`,
      );
    }
    for (const field of [
      "implementationId",
      "implementationVersion",
      "bindingKey",
    ] as const) {
      if (!isNonEmptyString(implementation[field])) {
        throw executionFailure(
          "invalid_description",
          `${path}.base.implementation.${field} must be a non-empty string`,
        );
      }
    }
    return;
  }
  if (node.kind === "derived") {
    const derived = node.derived;
    if (!derived || typeof derived !== "object") {
      throw executionFailure(
        "invalid_description",
        `${path}.derived is required for a derived node`,
      );
    }
    if (
      !isNonEmptyString(derived.artifactId) ||
      !isNonEmptyString(derived.artifactVersion)
    ) {
      throw executionFailure(
        "invalid_description",
        `${path}.derived artifact identity is malformed`,
      );
    }
    if (derived.kind === "js") {
      const {
        js,
        jsSchemaVersion,
        maxCalls,
        maxDurationMs,
        outputSchema,
        dependencyInputSchemas,
      } = derived;
      if (
        jsSchemaVersion !== 1 ||
        js?.format !== "ludens.skill-js" ||
        js.schemaVersion !== 1 ||
        typeof js.code !== "string" ||
        !js.code.trim() ||
        (js.verify !== undefined &&
          (typeof js.verify !== "string" || !js.verify.trim())) ||
        !Number.isSafeInteger(maxCalls) ||
        maxCalls < 0 ||
        !Number.isSafeInteger(maxDurationMs) ||
        maxDurationMs < 1 ||
        !js.dependencies ||
        typeof js.dependencies !== "object" ||
        Array.isArray(js.dependencies) ||
        !dependencyInputSchemas ||
        typeof dependencyInputSchemas !== "object" ||
        Array.isArray(dependencyInputSchemas)
      ) {
        throw executionFailure(
          "invalid_description",
          `${path} contains an invalid JS artifact`,
        );
      }
      try {
        if (js.limits !== undefined) readRuntimeLimits(js.limits);
        readSkillDataSchema(outputSchema, "outputSchema");
        if (
          Object.keys(dependencyInputSchemas).length !==
          Object.keys(js.dependencies).length
        )
          throw Error("dependency schema count differs from alias count");
        for (const [alias, ref] of Object.entries(js.dependencies)) {
          assertRef(ref, alias);
          if (
            !knownRefs.has(skillRefKey(ref)) ||
            !Object.hasOwn(dependencyInputSchemas, alias)
          )
            throw Error(
              `missing fixed dependency or input schema for ${alias}`,
            );
          readSkillDataSchema(dependencyInputSchemas[alias], alias);
        }
      } catch (error) {
        throw executionFailure("invalid_description", String(error));
      }
      return;
    }
    if (derived.kind !== undefined && derived.kind !== "ir")
      throw executionFailure(
        "unsupported_schema",
        "Unsupported derived artifact kind",
      );
    assertIrDocument(derived.ir, `${path}.derived.ir`, knownRefs);
    return;
  }
  throw executionFailure(
    "invalid_description",
    `${path}.kind must be "base" or "derived"`,
  );
}

export interface InlineNodeMap {
  readonly nodes: ReadonlyMap<string, FixedExecutionNode>;
}

/**
 * Reject any description L4 cannot execute exactly. This is structural
 * revalidation of the stored trusted description, not a re-resolution.
 */
export function verifyFixedDescription(
  description: FixedExecutionDescription,
): InlineNodeMap {
  if (typeof description !== "object" || description === null) {
    throw executionFailure(
      "invalid_description",
      "fixed execution description must be an object",
    );
  }
  if (description.format !== FIXED_EXECUTION_FORMAT) {
    throw executionFailure(
      "unsupported_schema",
      "fixed execution description format is unsupported",
    );
  }
  if (
    description.schemaVersion !== SUPPORTED_FIXED_EXECUTION_SCHEMA_VERSION
  ) {
    throw executionFailure(
      "unsupported_schema",
      "fixed execution description schema version is unsupported",
    );
  }
  if (!SHA256_PATTERN.test(description.fingerprint)) {
    throw executionFailure(
      "invalid_description",
      "fixed execution description fingerprint is malformed",
    );
  }
  if (!SHA256_PATTERN.test(description.closureFingerprint)) {
    throw executionFailure(
      "invalid_description",
      "closure fingerprint is malformed",
    );
  }
  assertRef(description.root, "description.root");
  if (!Array.isArray(description.nodes) || description.nodes.length === 0) {
    throw executionFailure(
      "invalid_description",
      "description.nodes must be a non-empty array",
    );
  }

  const nodes = new Map<string, FixedExecutionNode>();
  for (const node of description.nodes) {
    if (typeof node !== "object" || node === null) {
      throw executionFailure(
        "invalid_description",
        "description.nodes[] must contain node objects",
      );
    }
    assertRef(node.ref, "description.nodes[].ref");
    const key = skillRefKey(node.ref);
    if (nodes.has(key)) {
      throw executionFailure(
        "invalid_description",
        `duplicate fixed node ${node.ref.skillId}`,
      );
    }
    nodes.set(key, node);
  }
  if (!nodes.has(skillRefKey(description.root))) {
    throw executionFailure(
      "invalid_description",
      "the root Skill is missing from the fixed closure",
    );
  }

  const knownRefs = new Set(nodes.keys());
  for (const node of nodes.values()) {
    assertNode(node, `description node ${node.ref.skillId}`, knownRefs);
  }

  if (
    !Array.isArray(description.order) ||
    description.order.length !== description.nodes.length
  ) {
    throw executionFailure(
      "invalid_description",
      "description.order must list every fixed node exactly once",
    );
  }
  const ordered = new Set<string>();
  for (const ref of description.order) {
    assertRef(ref, "description.order[]");
    const key = skillRefKey(ref);
    if (!nodes.has(key) || ordered.has(key)) {
      throw executionFailure(
        "invalid_description",
        "description.order does not match the fixed closure",
      );
    }
    ordered.add(key);
  }

  for (const edge of description.edges ?? []) {
    assertRef(edge.from, "description.edges[].from");
    assertRef(edge.to, "description.edges[].to");
    if (
      !knownRefs.has(skillRefKey(edge.from)) ||
      !knownRefs.has(skillRefKey(edge.to))
    ) {
      throw executionFailure(
        "invalid_description",
        "description edge references a node outside the closure",
      );
    }
  }

  for (const node of nodes.values()) {
    if (node.kind !== "derived" || node.derived.kind !== "js") continue;
    const aliases = new Set(
      Object.values(node.derived.js.dependencies).map(skillRefKey),
    );
    const edges = new Set(
      description.edges
        .filter((edge) => sameSkillRef(edge.from, node.ref))
        .map((edge) => skillRefKey(edge.to)),
    );
    if (
      aliases.size !== edges.size ||
      [...aliases].some((key) => !edges.has(key))
    )
      throw executionFailure(
        "invalid_description",
        "JS dependencies differ from fixed edges",
      );
  }
  const request = description.budget?.request;
  const granted = description.budget?.granted;
  if (request === undefined || granted === undefined) {
    throw executionFailure(
      "invalid_description",
      "fixed budget request and grant are required",
    );
  }
  // Validate the numeric shape before comparing: a NaN or non-integer bound
  // would silently disable every later comparison.
  const requestedClosureNodes = assertBudgetInteger(
    request.closureNodes,
    "description.budget.request.closureNodes",
  );
  assertBudgetInteger(
    request.maxDepth,
    "description.budget.request.maxDepth",
  );
  assertBudgetInteger(
    request.maxCalls,
    "description.budget.request.maxCalls",
  );
  assertBudgetInteger(
    request.maxLoopIterations,
    "description.budget.request.maxLoopIterations",
  );
  const grantedClosureNodes = assertBudgetInteger(
    granted.maxClosureNodes,
    "description.budget.granted.maxClosureNodes",
  );
  assertBudgetInteger(
    granted.maxDepth,
    "description.budget.granted.maxDepth",
  );
  assertBudgetInteger(
    granted.maxCalls,
    "description.budget.granted.maxCalls",
  );
  assertBudgetInteger(
    granted.maxLoopIterations,
    "description.budget.granted.maxLoopIterations",
  );
  if (requestedClosureNodes !== description.nodes.length) {
    throw executionFailure(
      "invalid_description",
      "the requested closure size does not match the fixed node count",
    );
  }
  if (
    requestedClosureNodes > grantedClosureNodes ||
    request.maxDepth > granted.maxDepth ||
    request.maxCalls > granted.maxCalls ||
    request.maxLoopIterations > granted.maxLoopIterations
  ) {
    throw executionFailure(
      "budget_exhausted",
      "the static budget request exceeds the granted budget",
    );
  }
  if (
    !isNonEmptyString(description.environment.environmentRevision) ||
    typeof description.environment.actualGameVersion !== "object" ||
    description.environment.actualGameVersion === null ||
    !isNonEmptyString(description.environment.actualGameVersion.scheme) ||
    !isNonEmptyString(description.environment.actualGameVersion.value)
  ) {
    throw executionFailure(
      "invalid_description",
      "the trusted environment snapshot is malformed",
    );
  }
  if (
    typeof description.authorization !== "object" ||
    description.authorization === null ||
    !isNonEmptyString(description.authorization.grantRef)
  ) {
    throw executionFailure(
      "invalid_description",
      "the fixed authorization reference is malformed",
    );
  }
  if (
    !Array.isArray(description.environment.allowedNamespaces) ||
    !description.environment.allowedNamespaces.every(isNonEmptyString)
  ) {
    throw executionFailure(
      "invalid_description",
      "the fixed environment namespace scope is malformed",
    );
  }
  if (
    !Array.isArray(description.authorization.requiredNamespaces) ||
    !description.authorization.requiredNamespaces.every(isNonEmptyString) ||
    !Array.isArray(description.authorization.allowedNamespaces) ||
    !description.authorization.allowedNamespaces.every(isNonEmptyString)
  ) {
    throw executionFailure(
      "invalid_description",
      "the fixed authorization namespace scope is malformed",
    );
  }

  const { fingerprint, ...body } = description;
  if (computeFixedDescriptionFingerprint(body) !== fingerprint) {
    throw executionFailure(
      "invalid_description",
      "fixed execution description fingerprint does not match its content",
    );
  }

  return { nodes };
}

/**
 * L6.3 dependency closure over exact SkillRefs.
 *
 * The graph is built only from Registry exact reads and each definition's
 * declared runtime dependencies. Lineage is never a runtime edge. The builder
 * never resolves `latest`, selects an alternative version, or reads the
 * Registry store directly.
 */

import { createHash } from "node:crypto";

import type { SkillJsDocument } from "@ludensagent/capabilities/js/types";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import type {
  GameVersionRequirement,
  SkillKind,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import type { SkillDefinition } from "@ludensagent/capabilities/registry";
import type { ContractResolver } from "@ludensagent/capabilities/validation/contracts";
import {
  SkillValidationFailure,
  failure,
} from "@ludensagent/capabilities/validation/diagnostics";
import type {
  SkillValidationDiagnostic,
  SkillValidationErrorCode,
} from "@ludensagent/capabilities/validation/diagnostics";
import {
  createSkillValidator,
  SKILL_VALIDATION_LIMIT_KEYS,
  SKILL_VALIDATOR_ID,
  SKILL_VALIDATOR_VERSION,
  type SkillExactReader,
  type SkillValidationAnalysis,
  type SkillValidationLimits,
} from "@ludensagent/capabilities/validation/validator";

/**
 * Closure ordering is a local determinism contract, not a Discovery concern;
 * keeping it here preserves the L6.3 -> L6.1 dependency direction.
 */
function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0)!);
  const rightPoints = Array.from(right, (character) =>
    character.codePointAt(0)!,
  );
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) {
      return leftPoints[index]! < rightPoints[index]! ? -1 : 1;
    }
  }
  return leftPoints.length - rightPoints.length;
}

function compareSkillRefs(left: SkillRef, right: SkillRef): number {
  return (
    compareCodePoints(left.namespace, right.namespace) ||
    compareCodePoints(left.skillId, right.skillId) ||
    compareCodePoints(left.version, right.version) ||
    compareCodePoints(left.contentHash, right.contentHash)
  );
}

export const SKILL_CLOSURE_FORMAT = "ludens.skill-closure" as const;
export const SKILL_CLOSURE_SCHEMA_VERSION = 1 as const;

export interface SkillClosureLimits extends SkillValidationLimits {
  readonly maxClosureNodes?: number;
  readonly maxClosureEdges?: number;
  readonly maxClosureDepth?: number;
  readonly maxTotalArtifactBytes?: number;
}

export interface SkillClosureOptions {
  readonly reader: SkillExactReader;
  readonly contractResolver: ContractResolver;
  readonly limits?: SkillClosureLimits;
}

export interface SkillClosureNode {
  readonly ref: SkillRef;
  readonly kind: SkillKind;
  readonly definition: SkillDefinition;
  readonly gameVersionRequirement: GameVersionRequirement;
  readonly analysis: SkillValidationAnalysis;
  readonly js?: SkillJsDocument;
  readonly outputSchema?: SkillDataSchema;
  readonly dependencyInputSchemas?: Readonly<Record<string, SkillDataSchema>>;
  readonly verifyCallTargets?: readonly SkillRef[];
}

export interface SkillClosureEdge {
  readonly from: SkillRef;
  readonly to: SkillRef;
}

export type SkillClosureFailureStatus = "invalid" | "unknown" | "unavailable";

export type SkillClosureResult =
  | {
      readonly status: "valid";
      readonly root: SkillRef;
      readonly order: readonly SkillRef[];
      readonly edges: readonly SkillClosureEdge[];
      readonly nodes: readonly SkillClosureNode[];
      readonly fingerprint: string;
      readonly validator: {
        readonly validatorId: string;
        readonly validatorVersion: string;
      };
      readonly diagnostics: readonly [];
    }
  | {
      readonly status: SkillClosureFailureStatus;
      readonly root: SkillRef;
      readonly diagnostics: readonly SkillValidationDiagnostic[];
    };

interface ResolvedClosureLimits {
  readonly maxClosureNodes: number;
  readonly maxClosureEdges: number;
  readonly maxClosureDepth: number;
  readonly maxTotalArtifactBytes: number;
}

const DEFAULT_CLOSURE_LIMITS: ResolvedClosureLimits = Object.freeze({
  maxClosureNodes: 256,
  maxClosureEdges: 512,
  maxClosureDepth: 32,
  maxTotalArtifactBytes: 256_000,
});

export const SKILL_CLOSURE_LIMIT_KEYS = [
  "maxClosureNodes",
  "maxClosureEdges",
  "maxClosureDepth",
  "maxTotalArtifactBytes",
] as const;

const CLOSURE_LIMIT_SET: ReadonlySet<string> = new Set(
  SKILL_CLOSURE_LIMIT_KEYS,
);

const VALIDATION_LIMIT_SET: ReadonlySet<string> = new Set(
  SKILL_VALIDATION_LIMIT_KEYS,
);

class ClosureFailure extends Error {
  readonly status: SkillClosureFailureStatus;
  readonly diagnostics: readonly SkillValidationDiagnostic[];

  constructor(
    status: SkillClosureFailureStatus,
    diagnostics: readonly SkillValidationDiagnostic[],
  ) {
    super(diagnostics[0]!.message);
    this.name = "ClosureFailure";
    this.status = status;
    this.diagnostics = diagnostics;
  }
}

function splitLimits(limits: SkillClosureLimits | undefined): {
  readonly closure: ResolvedClosureLimits;
  readonly validator: SkillValidationLimits;
} {
  const closure: Record<string, number> = { ...DEFAULT_CLOSURE_LIMITS };
  const validator: Record<string, number> = {};
  if (limits !== undefined) {
    if (typeof limits !== "object" || limits === null || Array.isArray(limits)) {
      throw failure("invalid_input", "limits", "must be an object");
    }
    for (const [key, value] of Object.entries(limits)) {
      if (!CLOSURE_LIMIT_SET.has(key) && !VALIDATION_LIMIT_SET.has(key)) {
        throw failure(
          "invalid_input",
          `limits.${key}`,
          "is not a supported field",
        );
      }
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw failure(
          "invalid_input",
          `limits.${key}`,
          "must be a positive integer",
        );
      }
      if (CLOSURE_LIMIT_SET.has(key)) {
        closure[key] = value;
      } else {
        validator[key] = value;
      }
    }
  }
  return {
    closure: closure as unknown as ResolvedClosureLimits,
    validator: validator as SkillValidationLimits,
  };
}

function refLabel(ref: SkillRef): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`;
}

function limitFailure(
  code: SkillValidationErrorCode,
  message: string,
): ClosureFailure {
  return new ClosureFailure("invalid", [
    failure(code, "closure", message).diagnostic(),
  ]);
}

function fingerprintOf(
  nodes: readonly SkillClosureNode[],
  edges: readonly SkillClosureEdge[],
): string {
  const payload = {
    format: SKILL_CLOSURE_FORMAT,
    schemaVersion: SKILL_CLOSURE_SCHEMA_VERSION,
    validator: {
      validatorId: SKILL_VALIDATOR_ID,
      validatorVersion: SKILL_VALIDATOR_VERSION,
    },
    nodes: nodes.map((node) => {
      const base = node.analysis.view.baseRegistration;
      const derived =
        node.definition.kind === "derived" &&
        node.definition.execution.type === "derived"
          ? node.definition.execution.artifact
          : null;
      return [
        node.ref.namespace,
        node.ref.skillId,
        node.ref.version,
        node.ref.contentHash,
        node.kind,
        node.gameVersionRequirement,
        base === null
          ? null
          : [
              base.registrationId,
              base.providerId,
              base.providerRegistrationRevision,
              base.contract.id,
              base.contract.version,
              base.implementation.implementationId,
              base.implementation.implementationVersion,
              base.implementation.bindingKey,
            ],
        derived === null
          ? null
          : [
              derived.id,
              derived.version,
              ...(node.js
                ? [node.js.format, node.js.schemaVersion]
                : [node.analysis.ir!.schemaVersion]),
              node.analysis.callSites,
              node.analysis.maxDepth,
            ],
      ];
    }),
    edges: edges.map((edge) => [
      edge.from.namespace,
      edge.from.skillId,
      edge.from.version,
      edge.from.contentHash,
      edge.to.namespace,
      edge.to.skillId,
      edge.to.version,
      edge.to.contentHash,
    ]),
  };
  const canonical = canonicalizeJson(payload, "closure");
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${digest}`;
}

/**
 * Build and validate the full transitive closure for one exact root.
 *
 * Every node is read and validated by the L3-B validator. Cycles are detected
 * over full four-field refs; a repeated logical Skill at another version is a
 * different node, so only an exact-ref cycle is rejected. The result is
 * deterministic: dependencies are visited in full-ref order and returned in a
 * dependency-first topological order.
 */
export async function buildSkillClosure(
  root: SkillRef,
  options: SkillClosureOptions,
): Promise<SkillClosureResult> {
  if (typeof options !== "object" || options === null) {
    throw failure("invalid_input", "options", "must be an object");
  }
  if (
    typeof options.reader !== "object" ||
    options.reader === null ||
    typeof options.reader.getExact !== "function"
  ) {
    throw failure("invalid_input", "options.reader", "must provide getExact");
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
  const limits = splitLimits(options.limits);
  const validator = createSkillValidator({
    reader: options.reader,
    contractResolver: options.contractResolver,
    limits: limits.validator,
  });

  const nodes = new Map<string, SkillClosureNode>();
  const logicalRefs = new Map<string, SkillRef>();
  const edges: SkillClosureEdge[] = [];
  const edgeKeys = new Set<string>();
  const order: SkillRef[] = [];
  const stackKeys: string[] = [];
  const stackRefs: SkillRef[] = [];
  let totalArtifactBytes = 0;

  const addEdge = (from: SkillRef, to: SkillRef): void => {
    const key = `${skillRefKey(from)}->${skillRefKey(to)}`;
    if (edgeKeys.has(key)) {
      return;
    }
    if (edges.length >= limits.closure.maxClosureEdges) {
      throw limitFailure(
        "dependency_limit_exceeded",
        "dependency edge count exceeds the closure limit",
      );
    }
    edgeKeys.add(key);
    edges.push({ from, to });
  };

  const visit = async (
    ref: SkillRef,
    parent: SkillRef | null,
    depth: number,
  ): Promise<void> => {
    const key = skillRefKey(ref);
    const cycleIndex = stackKeys.indexOf(key);
    if (cycleIndex >= 0) {
      const cycle = [...stackRefs.slice(cycleIndex), ref];
      throw new ClosureFailure("invalid", [
        new SkillValidationFailure(
          "dependency_cycle",
          "definition.dependencyRefs",
          `dependency cycle: ${cycle.map(refLabel).join(" -> ")}`,
          cycle,
        ).diagnostic(),
      ]);
    }
    if (parent !== null) {
      addEdge(parent, ref);
    }
    if (nodes.has(key)) {
      return;
    }
    // The Registry forbids multiple content identities for one logical Skill
    // version. Detect the conflict at the closure boundary as well, because
    // the builder accepts an arbitrary exact-read seam.
    const logicalKey = JSON.stringify([
      ref.namespace,
      ref.skillId,
      ref.version,
    ]);
    const existingLogical = logicalRefs.get(logicalKey);
    if (
      existingLogical !== undefined &&
      existingLogical.contentHash !== ref.contentHash
    ) {
      throw new ClosureFailure("invalid", [
        new SkillValidationFailure(
          "content_identity_mismatch",
          "definition.contentHash",
          "the same logical Skill version has different content identities",
          [existingLogical, ref],
        ).diagnostic(),
      ]);
    }
    logicalRefs.set(logicalKey, ref);
    if (nodes.size >= limits.closure.maxClosureNodes) {
      throw limitFailure(
        "dependency_limit_exceeded",
        "closure node count exceeds the limit",
      );
    }
    if (depth > limits.closure.maxClosureDepth) {
      throw limitFailure(
        "dependency_limit_exceeded",
        "closure depth exceeds the limit",
      );
    }

    const outcome = await validator.validate(ref);
    if (outcome.status !== "valid") {
      // The validator always returns a diagnostic for a non-valid outcome.
      const first = outcome.diagnostics[0]!;
      throw new ClosureFailure(outcome.status, [
        { ...first, relatedRefs: [ref] },
      ]);
    }

    const analysis = outcome.analysis;
    if (
      analysis.view.definition.kind === "derived" &&
      analysis.view.definition.execution.type === "derived"
    ) {
      totalArtifactBytes += Buffer.byteLength(
        analysis.view.definition.execution.artifact.content,
        "utf8",
      );
      if (totalArtifactBytes > limits.closure.maxTotalArtifactBytes) {
        throw limitFailure(
          "dependency_limit_exceeded",
          "total artifact bytes exceed the closure limit",
        );
      }
    }

    nodes.set(key, {
      ref,
      kind: analysis.view.definition.kind,
      definition: analysis.view.definition,
      gameVersionRequirement: analysis.view.definition.gameVersionRequirement,
      analysis,
      ...(analysis.js
        ? {
            js: analysis.js,
            outputSchema: analysis.outputContract.output,
            dependencyInputSchemas: Object.fromEntries(
              Object.entries(analysis.js.dependencies).map(([alias, ref]) => [
                alias,
                analysis.callContracts.get(skillRefKey(ref))!.input.input,
              ]),
            ),
            verifyCallTargets: analysis.verifyCallTargets ?? [],
          }
        : {}),
    });

    stackKeys.push(key);
    stackRefs.push(ref);
    try {
      const dependencies = [...analysis.directDependencyRefs].sort(
        compareSkillRefs,
      );
      for (const dependency of dependencies) {
        await visit(dependency, ref, depth + 1);
      }
    } finally {
      stackKeys.pop();
      stackRefs.pop();
    }
    order.push(ref);
  };

  try {
    await visit(root, null, 0);
  } catch (error) {
    if (error instanceof ClosureFailure) {
      return {
        status: error.status,
        root,
        diagnostics: error.diagnostics,
      };
    }
    return {
      status: "unavailable",
      root,
      diagnostics: [
        {
          code: "validation_unavailable",
          severity: "error",
          path: "closure",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }

  const sortedNodes = [...nodes.values()].sort((left, right) =>
    compareSkillRefs(left.ref, right.ref),
  );
  const sortedEdges = [...edges].sort(
    (left, right) =>
      compareSkillRefs(left.from, right.from) ||
      compareSkillRefs(left.to, right.to),
  );
  return {
    status: "valid",
    root,
    order,
    edges: sortedEdges,
    nodes: sortedNodes,
    fingerprint: fingerprintOf(sortedNodes, sortedEdges),
    validator: {
      validatorId: SKILL_VALIDATOR_ID,
      validatorVersion: SKILL_VALIDATOR_VERSION,
    },
    diagnostics: [],
  };
}

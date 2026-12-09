/**
 * Immutable, invocation-bound execution description handed to L4.
 *
 * It pins the exact root and transitive closure, the parsed IR, base contract
 * and implementation identities, validated inputs, the trusted environment
 * snapshot, authorization requirements, and the static budget request/grant.
 * It carries no execution id, program counter, cancellation state, or actual
 * budget consumption; those belong to L4/P6.
 *
 * The builder is an internal seam called only by `resolve` after every node
 * passed the namespace, version, and binding checks. `versionMatch` and
 * `bindingAvailability` therefore record facts established by those checks;
 * do not build a description from an unchecked closure.
 */

import {
  DEFAULT_SKILL_JS_LIMITS,
  type SKILL_JS_SCHEMA_VERSION,
  type SkillJsDocument,
} from "@ludensagent/capabilities/js/types";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import { createHash } from "node:crypto";

import type {
  GameVersion,
  GameVersionRequirement,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import type { SkillIrDocument, SkillIrNode } from "@ludensagent/capabilities/ir/types";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type { ContractRef } from "@ludensagent/capabilities/registry";
import {
  deepFreeze,
  skillRefKey,
} from "@ludensagent/capabilities/registry/identity";
import type {
  SkillClosureNode,
  SkillClosureResult,
} from "@ludensagent/capabilities/resolution/dependency-graph";

export const FIXED_EXECUTION_FORMAT = "ludens.fixed-execution" as const;
export const FIXED_EXECUTION_SCHEMA_VERSION = 1 as const;

export interface StaticBudgetRequest {
  readonly closureNodes: number;
  readonly maxDepth: number;
  /** Static call-site count, not a runtime call count. */
  readonly maxCalls: number;
  /** Sum of declared foreach/repeat bounds, not a strict runtime count. */
  readonly maxLoopIterations: number;
  readonly runtimeEnforcementRequired: boolean;
}

export interface StaticBudgetGrant {
  readonly budgetRef: string;
  readonly maxClosureNodes: number;
  readonly maxDepth: number;
  readonly maxCalls: number;
  readonly maxLoopIterations: number;
}

export interface FixedImplementationBinding {
  readonly implementationId: string;
  readonly implementationVersion: string;
  readonly bindingKey: string;
}

export interface FixedBaseExecution {
  readonly registrationId: string;
  readonly providerId: string;
  readonly providerRegistrationRevision: string;
  readonly contract: ContractRef;
  readonly implementation: FixedImplementationBinding;
  readonly bindingAvailability: "available";
}

export type FixedDerivedExecution =
  | FixedDerivedIrExecution
  | FixedDerivedJsExecution;

export interface FixedDerivedJsExecution {
  readonly kind: "js";
  readonly artifactId: string;
  readonly artifactVersion: string;
  readonly jsSchemaVersion: typeof SKILL_JS_SCHEMA_VERSION;
  readonly js: SkillJsDocument;
  readonly outputSchema: SkillDataSchema;
  readonly dependencyInputSchemas: Readonly<Record<string, SkillDataSchema>>;
  readonly maxDepth: number;
  readonly callSites: number;
  readonly maxCalls: number;
  readonly maxDurationMs: number;
}

export interface FixedDerivedIrExecution {
  readonly kind?: "ir";
  readonly artifactId: string;
  readonly artifactVersion: string;
  readonly irSchemaVersion: number;
  readonly ir: SkillIrDocument;
  readonly maxDepth: number;
  readonly callSites: number;
}

export type FixedExecutionNode =
  | {
      readonly ref: SkillRef;
      readonly kind: "base";
      readonly gameVersionRequirement: GameVersionRequirement;
      readonly versionMatch: { readonly status: "compatible" };
      readonly base: FixedBaseExecution;
    }
  | {
      readonly ref: SkillRef;
      readonly kind: "derived";
      readonly gameVersionRequirement: GameVersionRequirement;
      readonly versionMatch: { readonly status: "compatible" };
      readonly derived: FixedDerivedExecution;
    };

export interface FixedExecutionDescription {
  readonly format: typeof FIXED_EXECUTION_FORMAT;
  readonly schemaVersion: typeof FIXED_EXECUTION_SCHEMA_VERSION;
  readonly root: SkillRef;
  readonly closureFingerprint: string;
  readonly order: readonly SkillRef[];
  readonly nodes: readonly FixedExecutionNode[];
  readonly edges: readonly { readonly from: SkillRef; readonly to: SkillRef }[];
  readonly inputs: unknown;
  readonly environment: {
    readonly actualGameVersion: GameVersion;
    readonly environmentRevision: string;
    readonly allowedNamespaces: readonly string[];
  };
  readonly authorization: {
    readonly grantRef: string;
    readonly requiredNamespaces: readonly string[];
    readonly allowedNamespaces: readonly string[];
  };
  readonly budget: {
    readonly request: StaticBudgetRequest;
    readonly granted: StaticBudgetGrant;
  };
  readonly validator: {
    readonly validatorId: string;
    readonly validatorVersion: string;
  };
  readonly fingerprint: string;
}

export interface BuildFixedDescriptionInput {
  readonly closure: Extract<SkillClosureResult, { status: "valid" }>;
  readonly inputs: unknown;
  readonly environment: {
    readonly actualGameVersion: GameVersion;
    readonly environmentRevision: string;
    readonly allowedNamespaces: readonly string[];
  };
  readonly authorization: {
    readonly grantRef: string;
    readonly allowedNamespaces: readonly string[];
  };
  readonly budgetRequest: StaticBudgetRequest;
  readonly budgetGrant: StaticBudgetGrant;
}

function loopBounds(node: SkillIrNode): number {
  switch (node.type) {
    case "sequence":
      return node.steps.reduce((sum, step) => sum + loopBounds(step), 0);
    case "call":
      return 0;
    case "if":
      return Math.max(
        loopBounds(node.then),
        node.else === undefined ? 0 : loopBounds(node.else),
        node.unknown === undefined ? 0 : loopBounds(node.unknown),
      );
    case "foreach":
      return node.maxItems + loopBounds(node.body);
    case "repeat":
      return node.maxIterations + loopBounds(node.body);
  }
}

function closureNodeBudgetDepth(
  node: SkillClosureNode,
  byKey: ReadonlyMap<string, SkillClosureNode>,
  memo: Map<string, number>,
): number {
  const key = skillRefKey(node.ref);
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  if (!node.js) {
    memo.set(key, node.analysis.maxDepth);
    return node.analysis.maxDepth;
  }
  if (node.analysis.callSites === 0) {
    memo.set(key, 0);
    return 0;
  }
  // Cycle-free closure is guaranteed by buildSkillClosure; guard memo defensively.
  memo.set(key, 1);
  let childMax = 0;
  for (const dep of Object.values(node.js.dependencies)) {
    const target = byKey.get(skillRefKey(dep));
    if (target !== undefined) {
      childMax = Math.max(childMax, closureNodeBudgetDepth(target, byKey, memo));
    }
  }
  const depth = 1 + childMax;
  memo.set(key, depth);
  return depth;
}

export function computeStaticBudgetRequest(
  nodes: readonly SkillClosureNode[],
): StaticBudgetRequest {
  const byKey = new Map(nodes.map((node) => [skillRefKey(node.ref), node]));
  const depthMemo = new Map<string, number>();
  const maxDepth = nodes.reduce(
    (max, node) => Math.max(max, closureNodeBudgetDepth(node, byKey, depthMemo)),
    0,
  );
  const maxCalls = nodes.reduce(
    (sum, node) =>
      sum + Math.max(node.analysis.callSites, node.js?.limits?.maxCalls ?? 0),
    0,
  );
  const maxLoopIterations = nodes.reduce(
    (sum, node) =>
      sum + (node.analysis.ir === null ? 0 : loopBounds(node.analysis.ir.root)),
    0,
  );
  return {
    closureNodes: nodes.length,
    maxDepth,
    maxCalls,
    maxLoopIterations,
    runtimeEnforcementRequired:
      nodes.some((node) => node.js) || maxCalls > 0 || maxLoopIterations > 0,
  };
}

function fixedNode(node: SkillClosureNode): FixedExecutionNode {
  if (node.kind === "base") {
    // The closure validator already rejects an unregistered base.
    const registration = node.analysis.view.baseRegistration!;
    return {
      ref: node.ref,
      kind: "base",
      gameVersionRequirement: node.gameVersionRequirement,
      versionMatch: { status: "compatible" },
      base: {
        registrationId: registration.registrationId,
        providerId: registration.providerId,
        providerRegistrationRevision: registration.providerRegistrationRevision,
        contract: {
          id: registration.contract.id,
          version: registration.contract.version,
        },
        implementation: {
          implementationId: registration.implementation.implementationId,
          implementationVersion:
            registration.implementation.implementationVersion,
          bindingKey: registration.implementation.bindingKey,
        },
        bindingAvailability: "available",
      },
    };
  }

  // Validation pinned this artifact and its effective contracts.
  const execution = node.definition.execution as Extract<
    typeof node.definition.execution,
    { readonly type: "derived" }
  >;
  const ir = node.analysis.ir!;
  return {
    ref: node.ref,
    kind: "derived",
    gameVersionRequirement: node.gameVersionRequirement,
    versionMatch: { status: "compatible" },
    derived: node.js
      ? {
          kind: "js",
          artifactId: execution.artifact.id,
          artifactVersion: execution.artifact.version,
          jsSchemaVersion: node.js.schemaVersion,
          js: node.js,
          outputSchema: node.outputSchema!,
          dependencyInputSchemas: node.dependencyInputSchemas!,
          maxDepth: node.analysis.maxDepth,
          callSites: node.analysis.callSites,
          maxCalls: node.js.limits?.maxCalls ?? node.analysis.callSites,
          maxDurationMs:
            node.js.limits?.maxDurationMs ??
            DEFAULT_SKILL_JS_LIMITS.maxExecutionMs,
        }
      : {
          artifactId: execution.artifact.id,
          artifactVersion: execution.artifact.version,
          irSchemaVersion: ir.schemaVersion,
          ir,
          maxDepth: node.analysis.maxDepth,
          callSites: node.analysis.callSites,
        },
  };
}

/**
 * Recompute the stable description fingerprint from a body the caller reads
 * back from durable material. It lets a consumer verify that no field was
 * altered after resolution without depending on Resolver internals.
 */
export function computeFixedDescriptionFingerprint(
  body: Omit<FixedExecutionDescription, "fingerprint">,
): string {
  const digest = createHash("sha256")
    .update(canonicalizeJson(body, "fixed-execution"), "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * Build and freeze the fixed description. The fingerprint covers the whole
 * description except itself; inputs/environment/grant/budget are invocation
 * data and never enter a SkillDefinition or content hash.
 */
export const SEQUENCE_NAMESPACE = "ludens.sequence" as const;
export const SEQUENCE_VALIDATOR_ID = "ludens.sequence" as const;
export const SEQUENCE_VALIDATOR_VERSION = "1" as const;

export interface BuildSequenceFixedDescriptionInput {
  readonly planId: string;
  readonly ir: SkillIrDocument;
  readonly closures: readonly Extract<SkillClosureResult, { status: "valid" }>[];
  readonly inputs: unknown;
  readonly environment: {
    readonly actualGameVersion: GameVersion;
    readonly environmentRevision: string;
    readonly allowedNamespaces: readonly string[];
  };
  readonly authorization: {
    readonly grantRef: string;
    readonly allowedNamespaces: readonly string[];
  };
  readonly budgetRequest: StaticBudgetRequest;
  readonly budgetGrant: StaticBudgetGrant;
  readonly maxDepth: number;
  readonly callSites: number;
}

function sequenceHash(value: unknown): string {
  return createHash("sha256")
    .update(canonicalizeJson(value, "sequence"), "utf8")
    .digest("hex");
}

/**
 * Build the fixed description for a trusted one-shot sequence. The root is a
 * synthetic derived node whose IR calls exact, already-resolved Skills; every
 * step closure passed namespace, version, binding and contract validation
 * before this builder is called.
 */
export function buildSequenceFixedDescription(
  input: BuildSequenceFixedDescriptionInput,
): FixedExecutionDescription {
  const root: SkillRef = {
    namespace: SEQUENCE_NAMESPACE,
    skillId: input.planId,
    version: "1",
    contentHash: `sha256:${sequenceHash(input.ir)}`,
  };
  const requirement: GameVersionRequirement = {
    type: "exact",
    scheme: input.environment.actualGameVersion.scheme,
    value: input.environment.actualGameVersion.value,
  };
  const rootNode: FixedExecutionNode = {
    ref: root,
    kind: "derived",
    gameVersionRequirement: requirement,
    versionMatch: { status: "compatible" },
    derived: {
      artifactId: `${SEQUENCE_NAMESPACE}/${input.planId}`,
      artifactVersion: "1",
      irSchemaVersion: input.ir.schemaVersion,
      ir: input.ir,
      maxDepth: input.maxDepth,
      callSites: input.callSites,
    },
  };

  const seen = new Set<string>([skillRefKey(root)]);
  const nodes: FixedExecutionNode[] = [rootNode];
  const order: SkillRef[] = [root];
  const edges: { from: SkillRef; to: SkillRef }[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: SkillRef, to: SkillRef): void => {
    const key = `${skillRefKey(from)}->${skillRefKey(to)}`;
    if (edgeKeys.has(key)) {
      return;
    }
    edgeKeys.add(key);
    edges.push({ from, to });
  };
  for (const closure of input.closures) {
    for (const node of closure.nodes) {
      if (seen.has(skillRefKey(node.ref))) {
        continue;
      }
      seen.add(skillRefKey(node.ref));
      nodes.push(fixedNode(node));
    }
    for (const ref of closure.order) {
      if (!order.some((entry) => skillRefKey(entry) === skillRefKey(ref))) {
        order.push(ref);
      }
    }
    for (const edge of closure.edges) {
      addEdge(edge.from, edge.to);
    }
    addEdge(root, closure.root);
  }

  // The synthetic root is trusted composition, not a Skill the session grant
  // must cover; only the real step namespaces are required.
  const requiredNamespaces = [
    ...new Set(
      nodes
        .map((node) => node.ref.namespace)
        .filter((namespace) => namespace !== SEQUENCE_NAMESPACE),
    ),
  ].sort();
  const body = {
    format: FIXED_EXECUTION_FORMAT,
    schemaVersion: FIXED_EXECUTION_SCHEMA_VERSION,
    root,
    closureFingerprint: `sha256:${sequenceHash({
      root,
      closures: input.closures.map((closure) => closure.fingerprint),
      ir: input.ir,
    })}`,
    order,
    nodes,
    edges,
    inputs: input.inputs,
    environment: input.environment,
    authorization: {
      grantRef: input.authorization.grantRef,
      requiredNamespaces,
      allowedNamespaces: [...input.authorization.allowedNamespaces],
    },
    budget: {
      // L4 checks the request against the exact fixed node count; step
      // closures may share dependencies, so the deduplicated count wins.
      request: { ...input.budgetRequest, closureNodes: nodes.length },
      granted: input.budgetGrant,
    },
    validator: {
      validatorId: SEQUENCE_VALIDATOR_ID,
      validatorVersion: SEQUENCE_VALIDATOR_VERSION,
    },
  };
  return deepFreeze({
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  });
}

export interface SequenceStepMatchInput {
  readonly callId: string;
  readonly ref: SkillRef;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly condition?: unknown;
}

/**
 * Verify a sequence start request against the fixed description. This lives
 * beside the synthetic-root builder so the IR layout knowledge stays in one
 * module; Core compares the result instead of reconstructing the layout.
 */
export function sequenceMatchesDescription(
  steps: readonly SequenceStepMatchInput[],
  description: FixedExecutionDescription,
): boolean {
  if (description.root.namespace !== SEQUENCE_NAMESPACE) {
    return false;
  }
  const rootNode = description.nodes.find(
    (node) =>
      canonicalizeJson(node.ref, "sequence") ===
      canonicalizeJson(description.root, "sequence"),
  );
  if (rootNode?.kind !== "derived") {
    return false;
  }
  if (rootNode.derived.kind === "js") return false;
  const root = rootNode.derived.ir.root;
  if (root.type !== "sequence" || root.steps.length !== steps.length) {
    return false;
  }
  return steps.every((step, index) => {
    const node = root.steps[index]!;
    const call =
      node.type === "call"
        ? node
        : node.type === "if"
          ? node.then
          : undefined;
    if (call?.type !== "call") {
      return false;
    }
    const condition = node.type === "if" ? node.condition : undefined;
    const conditionsMatch =
      condition === undefined
        ? step.condition === undefined
        : step.condition !== undefined &&
          canonicalizeJson(condition, "sequence") ===
            canonicalizeJson(step.condition, "sequence");
    return (
      canonicalizeJson(call.target, "sequence") ===
        canonicalizeJson(step.ref, "sequence") &&
      canonicalizeJson(call.inputs, "sequence") ===
        canonicalizeJson(step.inputs, "sequence") &&
      conditionsMatch
    );
  });
}

export function buildFixedDescription(
  input: BuildFixedDescriptionInput,
): FixedExecutionDescription {
  const nodes = input.closure.nodes.map(fixedNode);
  const requiredNamespaces = [
    ...new Set(input.closure.nodes.map((node) => node.ref.namespace)),
  ].sort();
  const body = {
    format: FIXED_EXECUTION_FORMAT,
    schemaVersion: FIXED_EXECUTION_SCHEMA_VERSION,
    root: input.closure.root,
    closureFingerprint: input.closure.fingerprint,
    order: input.closure.order,
    nodes,
    edges: input.closure.edges,
    inputs: input.inputs,
    environment: input.environment,
    authorization: {
      grantRef: input.authorization.grantRef,
      requiredNamespaces,
      allowedNamespaces: [...input.authorization.allowedNamespaces],
    },
    budget: {
      request: input.budgetRequest,
      granted: input.budgetGrant,
    },
    validator: input.closure.validator,
  };
  return deepFreeze({
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  });
}

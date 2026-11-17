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

import { createHash } from "node:crypto";

import type {
  GameVersion,
  GameVersionRequirement,
  SkillRef,
} from "@ludens/capabilities/contracts";
import type { SkillIrDocument, SkillIrNode } from "@ludens/capabilities/ir/types";
import { canonicalizeJson } from "@ludens/capabilities/registry/content-hash";
import type { ContractRef } from "@ludens/capabilities/registry";
import { deepFreeze } from "@ludens/capabilities/registry/identity";
import type {
  SkillClosureNode,
  SkillClosureResult,
} from "@ludens/capabilities/resolution/dependency-graph";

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

export interface FixedDerivedExecution {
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

export function computeStaticBudgetRequest(
  nodes: readonly SkillClosureNode[],
): StaticBudgetRequest {
  const maxDepth = nodes.reduce(
    (max, node) => Math.max(max, node.analysis.maxDepth),
    0,
  );
  const maxCalls = nodes.reduce(
    (sum, node) => sum + node.analysis.callSites,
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
    runtimeEnforcementRequired: maxCalls > 0 || maxLoopIterations > 0,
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
        providerRegistrationRevision:
          registration.providerRegistrationRevision,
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

  // A validated derived node always has a derived execution and parsed IR.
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
    derived: {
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

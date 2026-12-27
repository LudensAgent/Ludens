import {
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
  type FixedExecutionNode,
} from "@ludensagent/capabilities/resolution/fixed-description";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { SkillIrDocument } from "@ludensagent/capabilities/ir/types";
import type {
  AdapterEffectDeclaration,
  AdapterEffectReserveReply,
  AdapterEffectReserveRequest,
  AdapterEffectSettleRequest,
  AdapterEnvironmentSnapshot,
  AdapterOperationLookup,
  AdapterOperationProgress,
  AdapterOperationRequest,
  AdapterOperationResult,
  AdapterValidationRequest,
  AdapterValidationResult,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  SkillAdapterPort,
  SkillGrantAuthority,
  SkillExecutionRuntime,
  SkillExecutionStatus,
} from "@ludensagent/execution/contracts";

export const BASE_REF = {
  namespace: "example.game",
  skillId: "gather",
  version: "1.0.0",
  contentHash: "hash-gather-1",
} as const;

export const IMPLEMENTATION: BaseImplementationIdentity = {
  registrationId: "reg-1",
  providerRegistrationRevision: "rev-1",
  bindingKey: "binding.gather",
  implementationId: "impl.gather",
  implementationVersion: "1.0.0",
};

/** Recompute the fingerprint after intentional test mutations. */
export function sealDescription(
  body: Omit<FixedExecutionDescription, "fingerprint">,
): FixedExecutionDescription {
  return {
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  };
}

export function environment(
  overrides: Partial<AdapterEnvironmentSnapshot> = {},
): AdapterEnvironmentSnapshot {
  return {
    adapterId: "adapter.test",
    gameId: "example",
    gameVersion: { scheme: "example.semver", value: "1.0.0" },
    environmentRevision: "env-r1",
    ...overrides,
  };
}

export function fixedDescription(input?: {
  readonly ref?: typeof BASE_REF;
  readonly implementation?: BaseImplementationIdentity;
  readonly budget?: {
    readonly maxCalls: number;
    readonly maxLoopIterations: number;
    readonly maxDepth: number;
  };
  readonly requiredNamespaces?: readonly string[];
  readonly allowedNamespaces?: readonly string[];
}): FixedExecutionDescription {
  const ref = input?.ref ?? BASE_REF;
  const implementation = input?.implementation ?? IMPLEMENTATION;
  const budget = input?.budget ?? {
    maxCalls: 5,
    maxLoopIterations: 5,
    maxDepth: 4,
  };
  const required = input?.requiredNamespaces ?? [ref.namespace];
  const allowed = input?.allowedNamespaces ?? [ref.namespace];
  const node: FixedExecutionNode = {
    ref,
    kind: "base",
    gameVersionRequirement: {
      type: "exact",
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" },
    base: {
      registrationId: "reg-1",
      providerId: "provider.example",
      providerRegistrationRevision: "rev-1",
      contract: { id: "example.contract", version: "1" },
      implementation: {
        bindingKey: implementation.bindingKey,
        implementationId: implementation.implementationId,
        implementationVersion: implementation.implementationVersion,
      },
      bindingAvailability: "available",
    },
  };
  return sealDescription({
    format: "ludens.fixed-execution",
    schemaVersion: 1,
    root: ref,
    closureFingerprint: `sha256:${"b".repeat(64)}`,
    order: [ref],
    nodes: [node],
    edges: [],
    inputs: { target: "tree" },
    environment: {
      actualGameVersion: { scheme: "example.semver", value: "1.0.0" },
      environmentRevision: "env-r1",
      allowedNamespaces: allowed,
    },
    authorization: {
      grantRef: "grant-1",
      requiredNamespaces: required,
      allowedNamespaces: allowed,
    },
    budget: {
      request: {
        closureNodes: 1,
        maxDepth: 1,
        maxCalls: budget.maxCalls,
        maxLoopIterations: budget.maxLoopIterations,
        runtimeEnforcementRequired: false,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: budget.maxDepth,
        maxCalls: budget.maxCalls,
        maxLoopIterations: budget.maxLoopIterations,
      },
    },
    validator: { validatorId: "validator.test", validatorVersion: "1" },
  });
}

export interface IrDescriptionOptions {
  readonly maxCalls?: number;
  readonly maxLoopIterations?: number;
  readonly maxDepth?: number;
  readonly inputs?: unknown;
  readonly baseRefs?: readonly SkillRef[];
}

/**
 * Build a derived-root FixedExecutionDescription over a supplied schema-1 IR.
 * Every supplied base ref becomes a closure node with the shared test
 * implementation identity.
 */
export function irFixedDescription(
  ir: SkillIrDocument,
  refs: readonly SkillRef[] = [BASE_REF],
  options: IrDescriptionOptions & { readonly root?: SkillRef } = {},
): FixedExecutionDescription {
  const root = options.root ?? DERIVED_REF;
  const base = fixedDescription();
  const baseNode = base.nodes[0]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "base" }
  >;
  const baseNodes: FixedExecutionNode[] = refs.map((ref) => ({
    ...baseNode,
    ref,
    base: { ...baseNode.base },
  }));
  const maxCalls = options.maxCalls ?? 8;
  const maxLoopIterations = options.maxLoopIterations ?? 8;
  const maxDepth = options.maxDepth ?? 4;
  const derivedNode: FixedExecutionNode = {
    ref: root,
    kind: "derived",
    gameVersionRequirement: {
      type: "exact",
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" },
    derived: {
      artifactId: "artifact.ir-test",
      artifactVersion: "1.0.0",
      irSchemaVersion: 1,
      ir,
      maxDepth,
      callSites: maxCalls,
    },
  };
  const nodes = [...baseNodes, derivedNode];
  return sealDescription({
    format: "ludens.fixed-execution",
    schemaVersion: 1,
    root,
    closureFingerprint: `sha256:${"e".repeat(64)}`,
    order: nodes.map((node) => node.ref),
    nodes,
    edges: refs.map((ref) => ({ from: root, to: ref })),
    inputs: options.inputs ?? {},
    environment: base.environment,
    authorization: base.authorization,
    budget: {
      request: {
        closureNodes: nodes.length,
        maxDepth,
        maxCalls,
        maxLoopIterations,
        runtimeEnforcementRequired: true,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: nodes.length + 8,
        maxDepth,
        maxCalls,
        maxLoopIterations,
      },
    },
    validator: base.validator,
  });
}

export const NESTED_CHILD_REF = {
  namespace: "example.game",
  skillId: "nested_child",
  version: "1.0.0",
  contentHash: "hash-nested-child-1",
} as const;

export function nestedIrFixedDescription(
  childIr: SkillIrDocument,
  rootIr: SkillIrDocument,
  options: IrDescriptionOptions = {},
): FixedExecutionDescription {
  const base = fixedDescription();
  const baseNode = base.nodes[0]! as Extract<
    FixedExecutionDescription["nodes"][number],
    { kind: "base" }
  >;
  const maxCalls = options.maxCalls ?? 8;
  const maxLoopIterations = options.maxLoopIterations ?? 8;
  const maxDepth = options.maxDepth ?? 4;
  const derivedNode = (
    ref: SkillRef,
    ir: SkillIrDocument,
  ): FixedExecutionNode => ({
    ref,
    kind: "derived",
    gameVersionRequirement: {
      type: "exact",
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" },
    derived: {
      artifactId: `artifact.${ref.skillId}`,
      artifactVersion: "1.0.0",
      irSchemaVersion: 1,
      ir,
      maxDepth,
      callSites: 1,
    },
  });
  const baseRefs = options.baseRefs ?? [BASE_REF];
  const baseNodes: FixedExecutionNode[] = baseRefs.map((ref) => ({
    ...baseNode,
    ref,
    base: { ...baseNode.base },
  }));
  const nodes = [
    ...baseNodes,
    derivedNode(NESTED_CHILD_REF, childIr),
    derivedNode(DERIVED_REF, rootIr),
  ];
  const namespaces = [...new Set([
    ...baseRefs.map((ref) => ref.namespace),
    NESTED_CHILD_REF.namespace,
    DERIVED_REF.namespace,
  ])];
  const { fingerprint: _fingerprint, ...body } = base;
  return sealDescription({
    ...body,
    root: DERIVED_REF,
    closureFingerprint: `sha256:${"f".repeat(64)}`,
    order: nodes.map((node) => node.ref),
    nodes,
    edges: [
      { from: DERIVED_REF, to: NESTED_CHILD_REF },
      ...baseRefs.map((ref) => ({
        from: NESTED_CHILD_REF,
        to: ref,
      })),
    ],
    environment: {
      ...base.environment,
      allowedNamespaces: namespaces,
    },
    authorization: {
      ...base.authorization,
      requiredNamespaces: namespaces,
      allowedNamespaces: namespaces,
    },
    inputs: options.inputs ?? { value: 5 },
    budget: {
      request: {
        closureNodes: nodes.length,
        maxDepth,
        maxCalls,
        maxLoopIterations,
        runtimeEnforcementRequired: true,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: nodes.length + 8,
        maxDepth,
        maxCalls,
        maxLoopIterations,
      },
    },
  });
}

export const DERIVED_REF = {
  namespace: "example.game",
  skillId: "gather_and_report",
  version: "1.0.0",
  contentHash: "hash-gather-report-1",
} as const;

/**
 * A real FixedExecutionDescription shaped as a derived root that calls one
 * base Skill. Used by admission and interpreter tests.
 */
export function derivedFixedDescription(): FixedExecutionDescription {
  const base = fixedDescription();
  const baseNode = base.nodes[0]!;
  const ir = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "call",
      callId: "call-1",
      target: BASE_REF,
      inputs: {
        target: { type: "literal", value: "tree" },
      },
    },
    outputs: {},
  } as const;
  const derivedNode: FixedExecutionNode = {
    ref: DERIVED_REF,
    kind: "derived",
    gameVersionRequirement: {
      type: "exact",
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" },
    derived: {
      artifactId: "artifact.gather-report",
      artifactVersion: "1.0.0",
      irSchemaVersion: 1,
      ir,
      maxDepth: 2,
      callSites: 1,
    },
  };
  const { fingerprint: _ignored, ...body } = base;
  return sealDescription({
    ...body,
    root: DERIVED_REF,
    closureFingerprint: `sha256:${"c".repeat(64)}`,
    order: [DERIVED_REF, BASE_REF],
    nodes: [baseNode, derivedNode],
    edges: [{ from: DERIVED_REF, to: BASE_REF }],
    inputs: {},
    budget: {
      request: {
        closureNodes: 2,
        maxDepth: 2,
        maxCalls: 2,
        maxLoopIterations: 0,
        runtimeEnforcementRequired: true,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 10,
        maxLoopIterations: 10,
      },
    },
  });
}

export interface FakeAdapterOptions {
  readonly binding?: { portId: string; scopeId: string };
  readonly environment?: AdapterEnvironmentSnapshot;
  readonly implementation?: BaseSkillImplementation | null;
  readonly result?: AdapterOperationResult;
  readonly effects?: readonly AdapterEffectDeclaration[];
  readonly invokeDelayMs?: number;
  readonly onInvoke?: (operationId: string) => void;
  readonly invoke?: (
    request: AdapterOperationRequest,
  ) => Promise<AdapterOperationResult>;
  readonly reserveEffect?: (
    request: AdapterEffectReserveRequest,
  ) => Promise<AdapterEffectReserveReply>;
  readonly settleEffect?: (
    request: AdapterEffectSettleRequest,
  ) => Promise<void>;
  readonly getOperationStatus?: (
    operationId: string,
    signal?: AbortSignal,
  ) => Promise<AdapterOperationLookup>;
  readonly validate?: (
    request: AdapterValidationRequest,
  ) => Promise<AdapterValidationResult>;
  readonly environmentError?: Error;
  readonly implementationError?: Error;
  /**
   * Adapter progress support. A fake without this option models an older
   * adapter that does not implement `subscribeOperationProgress`.
   */
  readonly progress?: {
    /** Events emitted while the named operation is invoking, in order. */
    readonly onInvoke?: (
      operationId: string,
    ) => readonly AdapterOperationProgress[];
    /** Simulates an Adapter that cannot establish the optional stream. */
    readonly subscribeThrows?: boolean;
    /** Simulates a throwing teardown after a valid result. */
    readonly unsubscribeThrows?: boolean;
  };
}

export interface FakeAdapter {
  readonly port: SkillAdapterPort;
  readonly invocations: string[];
  readonly reservations: string[];
  readonly settlements: string[];
  readonly implementation: BaseSkillImplementation;
  /** Emit one progress event outside an invoke (for stale/late tests). */
  emitProgress(operationId: string, event: AdapterOperationProgress): void;
}

export function completedResult(
  operationId: string,
  output: unknown = { gathered: 1 },
): AdapterOperationResult {
  return {
    operationId,
    status: "completed",
    summary: "operation completed",
    observedAt: 1_000,
    evidence: [
      { ref: "evidence:1", kind: "observation", observedAt: 1_000 },
    ],
    consumedEffects: [],
    effectsKnown: true,
    output,
  };
}

export function createFakeAdapter(
  options: FakeAdapterOptions = {},
): FakeAdapter {
  const invocations: string[] = [];
  const reservations: string[] = [];
  const settlements: string[] = [];
  const progressListeners = new Map<
    string,
    Set<(event: AdapterOperationProgress) => void>
  >();
  const emitProgress = (
    operationId: string,
    event: AdapterOperationProgress,
  ): void => {
    const listeners = progressListeners.get(operationId);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) listener(event);
  };
  const implementation: BaseSkillImplementation = {
    identity: IMPLEMENTATION,
    ...(options.effects === undefined
      ? {}
      : {
          declareEffects: () => [...options.effects!],
        }),
    async invoke(request) {
      invocations.push(request.operationId);
      options.onInvoke?.(request.operationId);
      if (options.invokeDelayMs !== undefined) {
        await new Promise((resolve) =>
          setTimeout(resolve, options.invokeDelayMs),
        );
      }
      if (options.progress?.onInvoke !== undefined) {
        for (const event of options.progress.onInvoke(request.operationId)) {
          emitProgress(request.operationId, event);
        }
      }
      if (options.invoke !== undefined) {
        return options.invoke(request);
      }
      return (
        options.result ?? completedResult(request.operationId)
      );
    },
  };
  const port: SkillAdapterPort = {
    binding: options.binding ?? { portId: "port.test", scopeId: "s1" },
    async getEnvironment() {
      if (options.environmentError !== undefined) {
        throw options.environmentError;
      }
      return options.environment ?? environment();
    },
    async getBaseImplementation() {
      if (options.implementationError !== undefined) {
        throw options.implementationError;
      }
      if (options.implementation === null) {
        return null;
      }
      return options.implementation ?? implementation;
    },
    ...(options.getOperationStatus === undefined
      ? {}
      : {
          async getOperationStatus(operationId: string, signal?: AbortSignal) {
            return options.getOperationStatus!(operationId, signal);
          },
        }),
    ...(options.validate === undefined
      ? {}
      : {
          async validate(request: AdapterValidationRequest) {
            return options.validate!(request);
          },
        }),
    ...(options.reserveEffect === undefined
      ? {}
      : {
          async reserveEffect(request: AdapterEffectReserveRequest) {
            reservations.push(request.operationId);
            return options.reserveEffect!(request);
          },
        }),
    ...(options.settleEffect === undefined
      ? {}
      : {
          async settleEffect(request: AdapterEffectSettleRequest) {
            settlements.push(request.operationId);
            return options.settleEffect!(request);
          },
        }),
    ...(options.progress === undefined
      ? {}
      : {
          subscribeOperationProgress(
            operationId: string,
            listener: (event: AdapterOperationProgress) => void,
          ) {
            if (options.progress?.subscribeThrows === true) {
              throw new Error("progress subscription failed");
            }
            const listeners = progressListeners.get(operationId) ?? new Set();
            listeners.add(listener);
            progressListeners.set(operationId, listeners);
            return () => {
              const current = progressListeners.get(operationId);
              if (current !== undefined) {
                current.delete(listener);
                if (current.size === 0) {
                  progressListeners.delete(operationId);
                }
              }
              if (options.progress?.unsubscribeThrows === true) {
                throw new Error("progress unsubscribe failed");
              }
            };
          },
        }),
  };
  return {
    port,
    invocations,
    reservations,
    settlements,
    implementation,
    emitProgress,
  };
}

export const allowAllGrants: SkillGrantAuthority = {
  async check(request) {
    return {
      allowed: true,
      grantRef: request.grantRef,
      allowedNamespaces: [...request.requiredNamespaces],
    };
  },
};

export const denyAllGrants: SkillGrantAuthority = {
  async check() {
    return {
      allowed: false,
      code: "revoked",
      reason: "grant was revoked",
    };
  },
};

export async function waitForStatus(
  runtime: SkillExecutionRuntime,
  executionId: string,
  expected: SkillExecutionStatus,
  timeoutMs = 2_000,
): Promise<Awaited<ReturnType<SkillExecutionRuntime["getStatus"]>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await runtime.getStatus(executionId);
    if (status !== null && status.status === expected) {
      return status;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${executionId} to reach ${expected}; last status ${status?.status ?? "missing"}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

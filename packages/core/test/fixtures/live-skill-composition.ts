/**
 * Controlled live MindRuntime composition for L6.6-C E2 evidence.
 *
 * Every authoritative component is the real one: `createMindRuntimeInst`,
 * the L6 Registry/Resolver, the L4 `createSkillExecutionRuntime` and material
 * store, the P6 `ExecutionRuntime`/Journal, the P2 Dispatcher policy, the P7
 * `createSkillCapabilityProvider`/resource tools, and the `skill__*` bridge.
 *
 * Replaceable by the guidance: the model (deterministic scripted provider)
 * and the game world (`SkillAdapterPort`). The Registry holds a real base
 * registration and a real candidate/publish lifecycle for the derived
 * release; its validation and trial records are trusted fixture inputs
 * supplied by composition, not evidence produced by the Adapter.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillDiscovery,
  type SkillDiscovery,
} from "@ludensagent/capabilities/discovery";
import { createSkillValidator } from "@ludensagent/capabilities/validation/validator";
import {
  createSkillLockedClosureValidator,
  createSkillResolver,
  type TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import {
  createSkillRegistry,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type {
  AdapterEffectDeclaration,
  AdapterEffectReserveReply,
  AdapterEffectReserveRequest,
  AdapterEnvironmentSnapshot,
  AdapterOperationLookup,
  AdapterOperationRequest,
  AdapterOperationResult,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  SkillAdapterPort,
  SkillGrantAuthority,
  SkillGrantDecision,
} from "@ludensagent/execution";
import {
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  type ExecutionMaterialStore,
  type SkillExecutionRuntime,
} from "@ludensagent/execution";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import type { ExecutionRuntime } from "@ludensagent/core/execution/types.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type {
  ResourceBinding,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import { createSkillCapabilityProvider } from "@ludensagent/core/extensions/capability-provider.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import type {
  MindRuntimeInst,
  MindRuntimeInstOptions,
  MindRuntimeStateSnapshotOptions,
  MindRuntimeToolPackageOptions,
} from "@ludensagent/core/runtime/types.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import { createSkillExecutionPort } from "@ludensagent/core/skill-execution/port.ts";
import { createSkillExecutionTools } from "@ludensagent/core/skill-execution/tools.ts";
import { createSkillManagementTools } from "@ludensagent/core/skill-management/tools.ts";
import type {
  ToolAccessPolicy,
  ToolAccessRequest,
} from "@ludensagent/core/tools/dispatcher.ts";
import type {
  ContractDefinition,
  ContractResolver,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import type { SkillDefinitionInput } from "@ludensagent/capabilities/registry";
import {
  createFakeProvider,
  type FakeProvider,
} from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";

export const LIVE_NAMESPACE = "live.game";
export const LIVE_ADAPTER_ID = "live-adapter";
export const LIVE_GAME_ID = "live-game";
export const LIVE_GAME_VERSION = {
  scheme: "live.semver",
  value: "1.0.0",
} as const;
export const LIVE_ENVIRONMENT_REVISION = "env-live-r1";
export const LIVE_GRANT_REF = "grant-live";
export const LIVE_PORT_ID = "live-port";
export const LIVE_SCOPE_ID = "live-scope-1";
export const LIVE_WORLD_KEY = "live-world-1";
export const LIVE_PRINCIPAL_KEY = "live-user-1";
export const LIVE_BASE_SKILL_ID = "observe";
export const LIVE_DERIVED_SKILL_ID = "survey";
export const LIVE_IMPLEMENTATION = {
  implementationId: "live.observe.impl",
  implementationVersion: "1",
  bindingKey: "binding:live.observe",
} as const;

export const providerContext: RegistryContext = {
  actorId: "live-provider",
  source: "fixture",
  permissions: ["registry.read", "registry.base.register"],
  providerId: "live-provider",
};

export const agentContext: RegistryContext = {
  actorId: "live-agent",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
  ],
};

export const evidenceContext: RegistryContext = {
  actorId: "live-recorder",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.evidence.validation",
    "registry.evidence.trial",
  ],
};

export const publisherContext: RegistryContext = {
  actorId: "live-publisher",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

export const readerContext: RegistryContext = {
  actorId: "live-reader",
  source: "fixture",
  permissions: ["registry.read", "registry.candidate.read"],
};

const stringSchema: SkillDataSchema = { type: "string" };
const observeInput: SkillDataSchema = {
  type: "object",
  fields: { target: stringSchema },
};
const observeOutput: SkillDataSchema = {
  type: "object",
  fields: { result: stringSchema },
};
const surveyInput: SkillDataSchema = observeInput;
const surveyOutput: SkillDataSchema = {
  type: "object",
  fields: { first: stringSchema, second: stringSchema },
};
const surveyThreeOutput: SkillDataSchema = {
  type: "object",
  fields: {
    first: stringSchema,
    second: stringSchema,
    third: stringSchema,
  },
};

function contractResolver(): ContractResolver {
  const map = new Map<string, ContractDefinition>();
  for (const id of [
    "live.observe.input",
    "live.observe.output",
    "live.survey.input",
    "live.survey.output",
  ]) {
    map.set(`${id}@1`, {
      ref: { id, version: "1" },
      input: id.includes("survey") ? surveyInput : observeInput,
      output: id.endsWith("observe.output")
        ? observeOutput
        : id.endsWith("survey.output")
          ? surveyOutput
          : id.endsWith("observe.input")
            ? observeInput
            : surveyInput,
    });
  }
  map.set("live.survey.three.output@1", {
    ref: { id: "live.survey.three.output", version: "1" },
    input: surveyInput,
    output: surveyThreeOutput,
  });
  map.set("live.observe.exec@1", {
    ref: { id: "live.observe.exec", version: "1" },
    input: observeInput,
    output: observeOutput,
  });
  return {
    async resolve(ref) {
      return map.get(`${ref.id}@${ref.version}`) ?? null;
    },
  };
}

export function liveBaseDefinition(): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: LIVE_NAMESPACE,
    skillId: LIVE_BASE_SKILL_ID,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: LIVE_GAME_VERSION.scheme,
      value: LIVE_GAME_VERSION.value,
    },
    description: "Observe one named target and report the observed name.",
    inputContract: { id: "live.observe.input", version: "1" },
    outputContract: { id: "live.observe.output", version: "1" },
    execution: {
      type: "base",
      contract: { id: "live.observe.exec", version: "1" },
    },
    dependencyRefs: [],
    lineage: null,
  };
}

function liveSurveyIr(
  baseRef: SkillRef,
  schemaVersion: 1 | 2 = 1,
): unknown {
  return {
    format: "ludens.skill-ir",
    schemaVersion,
    root: {
      type: "sequence",
      steps: [
        {
          type: "call",
          callId: "first",
          target: baseRef,
          inputs: {
            target: { type: "ref", source: "input", path: ["target"] },
          },
        },
        {
          type: "call",
          callId: "second",
          target: baseRef,
          inputs: {
            target: { type: "literal", value: "birch" },
          },
        },
      ],
    },
    outputs: {
      first: {
        type: "ref",
        source: "call",
        callId: "first",
        path: ["result"],
      },
      second: {
        type: "ref",
        source: "call",
        callId: "second",
        path: ["result"],
      },
    },
  };
}

export function liveDerivedDefinition(
  baseRef: SkillRef,
  schemaVersion: 1 | 2 = 1,
): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: LIVE_NAMESPACE,
    skillId: LIVE_DERIVED_SKILL_ID,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: LIVE_GAME_VERSION.scheme,
      values: [LIVE_GAME_VERSION.value],
    },
    description: "Survey two named targets through the base observation.",
    inputContract: { id: "live.survey.input", version: "1" },
    outputContract: { id: "live.survey.output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "live.survey.ir",
        version: "1",
        content: JSON.stringify(liveSurveyIr(baseRef, schemaVersion)),
      },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  };
}

function liveThreeCallIr(baseRef: SkillRef): unknown {
  const call = (callId: string, target: string) => ({
    type: "call",
    callId,
    target: baseRef,
    inputs: { target: { type: "literal", value: target } },
  });
  return {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        call("first", "oak"),
        call("second", "birch"),
        call("third", "cedar"),
      ],
    },
    outputs: {
      first: {
        type: "ref",
        source: "call",
        callId: "first",
        path: ["result"],
      },
      second: {
        type: "ref",
        source: "call",
        callId: "second",
        path: ["result"],
      },
      third: {
        type: "ref",
        source: "call",
        callId: "third",
        path: ["result"],
      },
    },
  };
}

export function liveThreeCallDefinition(
  baseRef: SkillRef,
): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: LIVE_NAMESPACE,
    skillId: "survey_three",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: LIVE_GAME_VERSION.scheme,
      values: [LIVE_GAME_VERSION.value],
    },
    description: "Survey three targets in order.",
    inputContract: { id: "live.observe.input", version: "1" },
    outputContract: {
      id: "live.survey.three.output",
      version: "1",
    },
    execution: {
      type: "derived",
      artifact: {
        id: "live.survey.three.ir",
        version: "1",
        content: JSON.stringify(liveThreeCallIr(baseRef)),
      },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  };
}

function liveLoopIr(baseRef: SkillRef): unknown {
  return {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "repeat",
      maxIterations: 2,
      body: {
        type: "call",
        callId: "loop",
        target: baseRef,
        inputs: {
          target: { type: "ref", source: "input", path: ["target"] },
        },
      },
    },
    outputs: { result: { type: "literal", value: "looped" } },
  };
}

export function liveLoopDefinition(baseRef: SkillRef): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: LIVE_NAMESPACE,
    skillId: "survey_loop",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: LIVE_GAME_VERSION.scheme,
      values: [LIVE_GAME_VERSION.value],
    },
    description: "Repeat the base observation twice.",
    inputContract: { id: "live.observe.input", version: "1" },
    outputContract: { id: "live.observe.output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "live.survey.loop.ir",
        version: "1",
        content: JSON.stringify(liveLoopIr(baseRef)),
      },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  };
}

export function refOf(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

export interface LiveSkillCatalog {
  readonly registry: SkillRegistry;
  readonly discovery: SkillDiscovery;
  readonly baseRef: SkillRef;
  readonly derivedRef: SkillRef;
  readonly loopRef?: SkillRef;
  readonly threeRef?: SkillRef;
  readonly contractResolver: ContractResolver;
  readonly baseRegistrationId: string;
}

export interface LiveCatalogOptions {
  /** Use schema 2 to model a definition the L4 interpreter cannot admit. */
  readonly derivedIrSchema?: 1 | 2;
  /** Durable Registry file; recovery opens the same file without mutations. */
  readonly registryFile?: string;
  /** Defaults to true. Recovery sets false to reopen committed content. */
  readonly initialize?: boolean;
  /** Also publish a small repeat-loop Derived Skill for E3 recovery. */
  readonly includeLoop?: boolean;
  /** Also publish a three-call Derived Skill for nested recovery. */
  readonly includeThreeCall?: boolean;
}

export async function createLiveSkillCatalog(
  options: LiveCatalogOptions = {},
): Promise<LiveSkillCatalog> {
  const contracts = contractResolver();
  let registry: SkillRegistry | undefined;
  const lockedClosureValidator = createSkillLockedClosureValidator({
    registry: () => {
      if (registry === undefined) {
        throw new Error("registry is not ready");
      }
      return registry;
    },
    context: agentContext,
    contractResolver: contracts,
  });
  registry = createSkillRegistry({
    store:
      options.registryFile === undefined
        ? createMemoryRegistryStore()
        : createFileRegistryStore({ filePath: options.registryFile }),
    lockedClosureValidator,
    idFactory: sequentialRecordIds(),
  });
  await registry.open();

  const baseDefinition = liveBaseDefinition();
  const baseRef = refOf(baseDefinition);
  const derivedDefinition = liveDerivedDefinition(
    baseRef,
    options.derivedIrSchema ?? 1,
  );
  const derivedRef = refOf(derivedDefinition);
  const loopDefinition = liveLoopDefinition(baseRef);
  const loopRef = refOf(loopDefinition);
  const threeDefinition = liveThreeCallDefinition(baseRef);
  const threeRef = refOf(threeDefinition);

  if (options.initialize !== false) {
    await registry.registerBase(
      {
        definition: baseDefinition,
        providerRegistrationRevision: "1",
        contract: { id: "live.observe.exec", version: "1" },
        implementation: { ...LIVE_IMPLEMENTATION },
        mutationId: "m-live-base",
        expectedRevision: 0,
      },
      providerContext,
    );
    await registry.createCandidate(
      {
        definition: derivedDefinition,
        changeSummary: "live survey candidate",
        mutationId: "m-live-survey",
        expectedRevision: 0,
      },
      agentContext,
    );
    if ((options.derivedIrSchema ?? 1) === 1) {
      await registry.recordValidation(
        {
          ref: derivedRef,
          validatorId: "validator.live",
          validatorVersion: "1",
          status: "passed",
          mutationId: "m-live-survey-validation",
          expectedRevision: 1,
        },
        evidenceContext,
      );
      await registry.recordTrial(
        {
          ref: derivedRef,
          outcome: "observed",
          environment: {
            gameVersion: LIVE_GAME_VERSION,
            environmentRevision: LIVE_ENVIRONMENT_REVISION,
          },
          evidenceRefs: ["evidence:live-survey-trial"],
          mutationId: "m-live-survey-trial",
          expectedRevision: 2,
        },
        evidenceContext,
      );
      await registry.publish(
        {
          target: {
            type: "candidate",
            namespace: LIVE_NAMESPACE,
            skillId: LIVE_DERIVED_SKILL_ID,
            candidateRevision: 1,
          },
          mutationId: "m-live-survey-publish",
          expectedRevision: 3,
        },
        publisherContext,
      );
    }
    if (options.includeLoop === true) {
      await registry.createCandidate(
        {
          definition: loopDefinition,
          changeSummary: "live loop candidate",
          mutationId: "m-live-loop",
          expectedRevision: 0,
        },
        agentContext,
      );
      await registry.recordValidation(
        {
          ref: loopRef,
          validatorId: "validator.live",
          validatorVersion: "1",
          status: "passed",
          mutationId: "m-live-loop-validation",
          expectedRevision: 1,
        },
        evidenceContext,
      );
      await registry.recordTrial(
        {
          ref: loopRef,
          outcome: "observed",
          environment: {
            gameVersion: LIVE_GAME_VERSION,
            environmentRevision: LIVE_ENVIRONMENT_REVISION,
          },
          evidenceRefs: ["evidence:live-loop-trial"],
          mutationId: "m-live-loop-trial",
          expectedRevision: 2,
        },
        evidenceContext,
      );
      await registry.publish(
        {
          target: {
            type: "candidate",
            namespace: LIVE_NAMESPACE,
            skillId: "survey_loop",
            candidateRevision: 1,
          },
          mutationId: "m-live-loop-publish",
          expectedRevision: 3,
        },
        publisherContext,
      );
    }
    if (options.includeThreeCall === true) {
      await registry.createCandidate(
        {
          definition: threeDefinition,
          changeSummary: "live three-call candidate",
          mutationId: "m-live-three",
          expectedRevision: 0,
        },
        agentContext,
      );
      await registry.recordValidation(
        {
          ref: threeRef,
          validatorId: "validator.live",
          validatorVersion: "1",
          status: "passed",
          mutationId: "m-live-three-validation",
          expectedRevision: 1,
        },
        evidenceContext,
      );
      await registry.recordTrial(
        {
          ref: threeRef,
          outcome: "observed",
          environment: {
            gameVersion: LIVE_GAME_VERSION,
            environmentRevision: LIVE_ENVIRONMENT_REVISION,
          },
          evidenceRefs: ["evidence:live-three-trial"],
          mutationId: "m-live-three-trial",
          expectedRevision: 2,
        },
        evidenceContext,
      );
      await registry.publish(
        {
          target: {
            type: "candidate",
            namespace: LIVE_NAMESPACE,
            skillId: "survey_three",
            candidateRevision: 1,
          },
          mutationId: "m-live-three-publish",
          expectedRevision: 3,
        },
        publisherContext,
      );
    }
  }

  const exact = await registry.getExact(baseRef, readerContext);
  const baseRegistrationId = exact.baseRegistration?.registrationId;
  if (baseRegistrationId === undefined) {
    throw new Error("the live base registration is missing");
  }

  const discovery = createSkillDiscovery({
    registry,
    context: {
      registryContext: readerContext,
      actualGameVersion: LIVE_GAME_VERSION,
      namespaceScope: [LIVE_NAMESPACE],
    },
  });

  return {
    registry,
    discovery,
    baseRef,
    derivedRef,
    ...(options.includeLoop === true ? { loopRef } : {}),
    ...(options.includeThreeCall === true ? { threeRef } : {}),
    contractResolver: contracts,
    baseRegistrationId,
  };
}

function sequentialRecordIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `live-record-${counter}`;
  };
}

export interface ControlledAdapterOptions {
  /** Returned for every base identity instead of the controlled observe impl. */
  readonly implementation?: BaseSkillImplementation | null;
  /** Overrides the default deterministic observe invocation. */
  readonly invoke?: (
    request: AdapterOperationRequest,
  ) => Promise<AdapterOperationResult>;
  readonly getEnvironment?: (
    call: number,
  ) => AdapterEnvironmentSnapshot | Promise<AdapterEnvironmentSnapshot>;
  readonly getOperationStatus?: (
    operationId: string,
    signal?: AbortSignal,
  ) => Promise<AdapterOperationLookup>;
  /** Effects declared by the default controlled base implementation. */
  readonly effects?: readonly AdapterEffectDeclaration[];
  readonly reserveEffect?: (
    request: AdapterEffectReserveRequest,
  ) => Promise<AdapterEffectReserveReply>;
}

export interface ControlledAdapter {
  readonly port: SkillAdapterPort;
  readonly invocations: AdapterOperationRequest[];
  readonly environmentCalls: AdapterEnvironmentSnapshot[];
  readonly implementationRequests: BaseImplementationIdentity[];
  readonly operationStatusQueries: string[];
}

export function controlledEnvironment(
  overrides: Partial<AdapterEnvironmentSnapshot> = {},
): AdapterEnvironmentSnapshot {
  return {
    adapterId: LIVE_ADAPTER_ID,
    gameId: LIVE_GAME_ID,
    gameVersion: LIVE_GAME_VERSION,
    environmentRevision: LIVE_ENVIRONMENT_REVISION,
    ...overrides,
  };
}

export function createControlledAdapter(
  options: ControlledAdapterOptions = {},
): ControlledAdapter {
  const clock = (): number => 1_000;
  const invocations: AdapterOperationRequest[] = [];
  const environmentCalls: AdapterEnvironmentSnapshot[] = [];
  const implementationRequests: BaseImplementationIdentity[] = [];
  const operationStatusQueries: string[] = [];
  const binding = {
    portId: LIVE_PORT_ID,
    scopeId: LIVE_SCOPE_ID,
  };

  const defaultInvoke = async (
    request: AdapterOperationRequest,
  ): Promise<AdapterOperationResult> => {
    const target =
      typeof request.inputs.target === "string" ? request.inputs.target : "";
    return {
      operationId: request.operationId,
      status: "completed",
      summary: `observed ${target}`,
      observedAt: clock(),
      evidence: [
        {
          ref: `evidence:${request.operationId}:observed`,
          kind: "observation",
          observedAt: clock(),
        },
      ],
      consumedEffects: [],
      effectsKnown: true,
      output: { result: target },
    };
  };

  const port: SkillAdapterPort = {
    binding,
    async getEnvironment() {
      const call = environmentCalls.length;
      const snapshot =
        options.getEnvironment === undefined
          ? controlledEnvironment()
          : await options.getEnvironment(call);
      environmentCalls.push(snapshot);
      return snapshot;
    },
    async getBaseImplementation(identity) {
      implementationRequests.push(identity);
      if (options.implementation === null) {
        return null;
      }
      if (options.implementation !== undefined) {
        return options.implementation;
      }
      if (
        identity.implementationId !== LIVE_IMPLEMENTATION.implementationId ||
        identity.implementationVersion !==
          LIVE_IMPLEMENTATION.implementationVersion ||
        identity.bindingKey !== LIVE_IMPLEMENTATION.bindingKey
      ) {
        return null;
      }
      return {
        identity,
        ...(options.effects === undefined
          ? {}
          : { declareEffects: () => [...options.effects!] }),
        async invoke(request) {
          invocations.push(request);
          if (options.invoke !== undefined) {
            return options.invoke(request);
          }
          return defaultInvoke(request);
        },
      };
    },
    ...(options.getOperationStatus === undefined
      ? {}
      : {
          async getOperationStatus(operationId: string, signal?: AbortSignal) {
            operationStatusQueries.push(operationId);
            return options.getOperationStatus!(operationId, signal);
          },
        }),
    ...(options.reserveEffect === undefined
      ? {}
      : {
          async reserveEffect(request: AdapterEffectReserveRequest) {
            return options.reserveEffect!(request);
          },
        }),
  };
  return {
    port,
    invocations,
    environmentCalls,
    implementationRequests,
    operationStatusQueries,
  };
}

export interface ControlledGrantOptions {
  readonly denyReason?: string;
  readonly denyOperation?: boolean;
}

export interface ControlledGrant {
  readonly authority: SkillGrantAuthority;
  deny(reason?: string): void;
}

export function createControlledGrant(
  options: ControlledGrantOptions = {},
): ControlledGrant {
  let denied = options.denyReason;
  const authority: SkillGrantAuthority = {
    async check(request): Promise<SkillGrantDecision> {
      if (
        options.denyOperation === true &&
        request.operation !== undefined
      ) {
        return {
          allowed: false,
          code: "grant_revoked",
          reason: "the per-action grant was revoked",
        };
      }
      if (denied !== undefined) {
        return { allowed: false, code: "grant_revoked", reason: denied };
      }
      return {
        allowed: true,
        grantRef: LIVE_GRANT_REF,
        allowedNamespaces: [LIVE_NAMESPACE],
      };
    },
  };
  return {
    authority,
    deny(reason = "the grant was revoked") {
      denied = reason;
    },
  };
}

/**
 * Allow admission and the first `maxAllowedOperations` per-action checks,
 * then deny every later operation. Used to prove a Derived Skill cannot
 * widen its parent grant between child calls.
 */
export function createOperationLimitedGrant(
  maxAllowedOperations: number,
): ControlledGrant {
  let operations = 0;
  const authority: SkillGrantAuthority = {
    async check(request) {
      if (request.operation !== undefined) {
        operations += 1;
        if (operations > maxAllowedOperations) {
          return {
            allowed: false,
            code: "grant_revoked",
            reason: "the parent grant was revoked before this child call",
          };
        }
      }
      return {
        allowed: true,
        grantRef: LIVE_GRANT_REF,
        allowedNamespaces: [LIVE_NAMESPACE],
      };
    },
  };
  return {
    authority,
    deny() {
      throw new Error("deny is not supported on the operation-limited grant");
    },
  };
}

export function trustedEnvironment(
  overrides: Partial<TrustedResolveEnvironment> = {},
): TrustedResolveEnvironment {
  return {
    actualGameVersion: LIVE_GAME_VERSION,
    environmentRevision: LIVE_ENVIRONMENT_REVISION,
    allowedNamespaces: [LIVE_NAMESPACE],
    bindings: [
      {
        ...LIVE_IMPLEMENTATION,
        available: true,
      },
    ],
    authorization: {
      grantRef: LIVE_GRANT_REF,
      allowedNamespaces: [LIVE_NAMESPACE],
    },
    budget: {
      budgetRef: "budget-live",
      maxClosureNodes: 16,
      maxDepth: 4,
      maxCalls: 8,
      maxLoopIterations: 8,
    },
    ...overrides,
  };
}

export interface LiveCompositionOptions {
  /**
   * Test-built catalog. Supplying it transfers ownership: the harness
   * `shutdown` closes its Registry. Without it the harness opens its own.
   */
  readonly catalog?: LiveSkillCatalog;
  /** Borrowed Session storage. The caller initializes and closes it. */
  readonly storage?: SessionStorage;
  /** Borrowed L4 material store. */
  readonly materialStore?: ExecutionMaterialStore;
  /** Borrowed P6 Journal. */
  readonly journal?: ExecutionJournal;
  readonly adapter?: ControlledAdapter;
  /** Arbitrary controlled port, used by the durable recovery harness. */
  readonly adapterPort?: SkillAdapterPort;
  readonly grant?: ControlledGrant;
  readonly accessPolicy?: ToolAccessPolicy;
  readonly toolPackages?: MindRuntimeToolPackageOptions;
  /** Narrow the trusted resolve budget without changing the Skill content. */
  readonly budget?: TrustedResolveEnvironment["budget"];
  /**
   * Bounded synchronous wait for a short execution. Omitted keeps the
   * immediate handoff used by most harness tests.
   */
  readonly shortActionWaitMs?: number;
  /** Optional session default `onError` policy for `skill__sequence`. */
  readonly defaultSequenceOnError?: "stop" | "continue";
  /** Wall clock. Recovery must use real time across processes. */
  readonly clock?: () => number;
  readonly provider?: FakeProvider;
  /** P2 state snapshot declaration and online resolver. */
  readonly stateSnapshot?: MindRuntimeStateSnapshotOptions;
  /** Extra committed resource providers (for example world-state facts). */
  readonly resourceProviders?: readonly ResourceProvider[];
}

export interface LiveComposition {
  readonly runtime: MindRuntimeInst;
  readonly storage: SessionStorage;
  readonly catalog: LiveSkillCatalog;
  readonly adapter: ControlledAdapter;
  readonly grant: ControlledGrant;
  readonly materialStore: ExecutionMaterialStore;
  readonly journal: ExecutionJournal;
  /** Every P6 execution id reserved through the composed Journal. */
  readonly journalExecutionIds: readonly string[];
  readonly l4: SkillExecutionRuntime;
  shutdown(): Promise<void>;
}

/**
 * Wrap the real Journal to record reserved execution ids. The wrapper only
 * observes; reads and writes still go to the composed Journal.
 */
function recordJournalExecutions(journal: ExecutionJournal): {
  journal: ExecutionJournal;
  ids: string[];
} {
  const ids: string[] = [];
  return {
    ids,
    journal: {
      reserve: async (record) => {
        const result = await journal.reserve(record);
        if (!ids.includes(record.executionId)) {
          ids.push(record.executionId);
        }
        return result;
      },
      get: (executionId) => journal.get(executionId),
      findByKey: (binding, sessionId, key) =>
        journal.findByKey(binding, sessionId, key),
      compareAndSet: (record, expectedVersion) =>
        journal.compareAndSet(record, expectedVersion),
      listPending: (input) => journal.listPending(input),
    },
  };
}

/**
 * Compose the live Runtime. The harness owns the L6 catalog it creates and
 * exposes it for test setup; injected stores/adapter remain caller-owned.
 * `shutdown` disposes the Runtime, the Session storage, the L4 runtime, and
 * the catalog Registry. It never closes injected stores or the Adapter.
 */
export async function createLiveComposition(
  options: LiveCompositionOptions = {},
): Promise<LiveComposition> {
  const catalog = options.catalog ?? (await createLiveSkillCatalog());
  const clock = options.clock ?? createClock(1_000);
  const materialStore =
    options.materialStore ?? createInMemoryExecutionMaterialStore();
  const journal = options.journal ?? createInMemoryExecutionJournal();
  const recordedJournal = recordJournalExecutions(journal);
  const adapter = options.adapter ?? createControlledAdapter();
  const grant = options.grant ?? createControlledGrant();
  const adapterPort = options.adapterPort ?? adapter.port;
  const capabilityProvider = createSkillCapabilityProvider({
    id: "live-skills",
    discovery: catalog.discovery,
    contractResolver: catalog.contractResolver,
    // The default controlled port binds this exact implementation. Injected ports
    // supply no such proof and must remain unknown to capability discovery.
    ...(options.adapter === undefined && options.adapterPort === undefined
      ? { executionBindings: [{ ...LIVE_IMPLEMENTATION, registrationId: catalog.baseRegistrationId }] }
      : {}),
    executionToolName: "skill__execute",
    compatibility: "compatible_or_unknown",
    clock,
  });

  const resolver = createSkillResolver({
    registry: catalog.registry,
    context: agentContext,
    contractResolver: catalog.contractResolver,
  });

  const l4 = createSkillExecutionRuntime({ store: materialStore, clock });

  const port = createSkillExecutionPort({
    runtime: l4,
    materialStore,
    adapter: adapterPort,
    grantAuthority: grant.authority,
    clock,
  });

  const executionBinding = {
    portId: adapterPort.binding.portId,
    scopeId: adapterPort.binding.scopeId,
  };
  const resourceBinding: ResourceBinding = {
    adapterId: LIVE_ADAPTER_ID,
    worldKey: LIVE_WORLD_KEY,
    executionBindingKey: deriveExecutionBindingKey(executionBinding),
  };
  const gameAdapter: GameAdapterPort = {
    manifest: {
      adapterId: LIVE_ADAPTER_ID,
      gameId: LIVE_GAME_ID,
      gameVersion: LIVE_GAME_VERSION.value,
      extensionVersion: "1.0.0",
      capabilities: ["skill"],
      eventTypes: [],
    },
    getResourceProviders: () => [
      capabilityProvider,
      ...(options.resourceProviders ?? []),
    ],
  };

  const provider =
    options.provider ?? createFakeProvider([]);

  const managementTools = createSkillManagementTools({
    registry: catalog.registry,
    reader: {
      getExact: (ref) => catalog.registry.getExact(ref, readerContext),
    },
    evidenceReader: {
      getEvidenceRecord: (id) =>
        catalog.registry.getEvidenceRecord(id, readerContext),
    },
    validator: createSkillValidator({
      reader: {
        getExact: (ref) => catalog.registry.getExact(ref, readerContext),
      },
      contractResolver: catalog.contractResolver,
    }),
    materialStore,
    resolveOutputContract: async (contract) =>
      catalog.contractResolver.resolve(contract).then(
        (definition) => definition?.output ?? null,
      ),
    contexts: {
      candidate: agentContext,
      evidence: evidenceContext,
      publish: publisherContext,
      lifecycle: {
        actorId: "live-admin",
        source: "fixture",
        permissions: ["registry.read", "registry.lifecycle"],
      },
    },
  });

  const ownsStorage = options.storage === undefined;
  const storage = options.storage ?? createInMemorySessionStorage();
  if (ownsStorage) {
    await storage.init();
  }

  const runtimeOptions: MindRuntimeInstOptions = {
    model: provider,
    storage,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    profiles: buildReasoningProfiles({
      provider: "fake",
      models: { fast: "fast-model", deliberate: "deliberate-model" },
      fast: {
        ...DEFAULT_FAST_REASONING_TEMPLATE,
        maxModelCalls: 12,
      },
    }),
    clock,
    ...(options.toolPackages === undefined
      ? {}
      : { toolPackages: options.toolPackages }),
    adapter: {
      adapter: gameAdapter,
      binding: resourceBinding,
      principalKey: LIVE_PRINCIPAL_KEY,
    },
    execution: {
      journal: recordedJournal.journal,
      port,
      tools: (executionRuntime: ExecutionRuntime, { handles }) => {
        return createSkillExecutionTools({
          execution: executionRuntime,
          runtime: l4,
          materialStore,
          adapter: adapterPort,
          handles,
          resolve: {
            resolve: (ref, inputs, env) =>
              resolver.resolve(ref, inputs, env),
            resolveSequence: (plan, env) =>
              resolver.resolveSequence(plan, env),
          },
          environmentFor: () =>
            Promise.resolve(
              trustedEnvironment(
                options.budget === undefined
                  ? {}
                  : { budget: options.budget },
              ),
            ),
          ...(options.shortActionWaitMs === undefined
            ? {}
            : { terminalWaitMs: options.shortActionWaitMs }),
          ...(options.defaultSequenceOnError === undefined
            ? {}
            : { defaultSequenceOnError: options.defaultSequenceOnError }),
          clock,
        });
      },
    },
    tools: {
      initial: [...managementTools],
      // The controlled harness authorizes its own tool set unless a test
      // supplies a narrower policy. Production compositions must choose a
      // policy explicitly; this default is test-support only.
      accessPolicy: options.accessPolicy ?? allowAllTools,
      defaultTimeoutMs: 10_000,
    },
    ...(options.stateSnapshot === undefined
      ? {}
      : { stateSnapshot: options.stateSnapshot }),
  };

  const runtime = createMindRuntimeInst(runtimeOptions);

  return {
    runtime,
    storage,
    catalog,
    adapter,
    grant,
    materialStore,
    journal,
    journalExecutionIds: recordedJournal.ids,
    l4,
    async shutdown() {
      try {
        await runtime.shutdown();
      } finally {
        if (ownsStorage) {
          await storage.close();
        }
        await l4.shutdown();
        await catalog.registry.close();
      }
    },
  };
}


/**
 * Allow every tool. Tests that need a denial supply their own policy.
 */
export const allowAllTools: ToolAccessPolicy = {
  async check(_request: ToolAccessRequest) {
    return { allowed: true as const };
  },
};

/** Deny one tool name and allow the rest. */
export function denyTool(name: string): ToolAccessPolicy {
  return {
    async check(request) {
      return request.tool.name === name
        ? {
            allowed: false as const,
            code: "permission_denied" as const,
            reason: `${name} is not authorized`,
          }
        : { allowed: true as const };
    },
  };
}

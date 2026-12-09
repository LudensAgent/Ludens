import { createContextPorts } from "@ludensagent/core/extensions/context-router.ts";
import { createResourceTools } from "@ludensagent/core/extensions/resource-tools.ts";
import {
  createResourceService,
  type ResourceService,
  type ResourceView,
} from "@ludensagent/core/extensions/resources.ts";
import type { ContextPorts } from "@ludensagent/core/context/types.ts";
import type {
  ResourceAccessContext,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import { providerMatchesAccess } from "@ludensagent/core/extensions/validation.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";
import {
  SubagentError,
  type DelegatedResearchResources,
  type ResearchTaskInput,
  type DelegatedResourcesOptions,
  type DelegationAdmissionPolicy,
  type ResearchBudget,
  type ResearchGrant,
} from "@ludensagent/core/subagents/types.ts";

const MAX_TASK_CHARS = 20_000;
const MAX_INPUT_TEXT_CHARS = 16_000;
const MAX_INPUT_REFS = 32;
const MAX_INPUT_TOOL_NAMES = 32;

/**
 * Parses the model-supplied research task. Trusted runtime configuration is
 * never read from this object.
 */
export function readResearchTaskInput(
  value: unknown
): ResearchTaskInput | undefined {
  if (!isRecord(value) || !isNonEmptyString(value.task)) {
    return undefined;
  }
  if (value.task.length > MAX_TASK_CHARS) {
    return undefined;
  }
  for (const field of ["instructions", "contextExcerpt"] as const) {
    const item = value[field];
    if (
      item !== undefined &&
      (typeof item !== "string" || item.length > MAX_INPUT_TEXT_CHARS)
    ) {
      return undefined;
    }
  }
  if (value.inputRefs !== undefined) {
    if (
      !Array.isArray(value.inputRefs) ||
      value.inputRefs.length > MAX_INPUT_REFS
    ) {
      return undefined;
    }
    for (const ref of value.inputRefs) {
      if (
        !isRecord(ref) ||
        !isNonEmptyString(ref.providerId) ||
        !isNonEmptyString(ref.documentId) ||
        (ref.version !== undefined && typeof ref.version !== "string") ||
        (ref.section !== undefined && typeof ref.section !== "string") ||
        (ref.contentHash !== undefined &&
          typeof ref.contentHash !== "string")
      ) {
        return undefined;
      }
    }
  }
  if (
    value.requestedToolNames !== undefined &&
    (!isStringArray(value.requestedToolNames) ||
      value.requestedToolNames.length > MAX_INPUT_TOOL_NAMES)
  ) {
    return undefined;
  }
  return {
    task: value.task,
    ...(value.instructions === undefined
      ? {}
      : { instructions: value.instructions as string }),
    ...(value.contextExcerpt === undefined
      ? {}
      : { contextExcerpt: value.contextExcerpt as string }),
    ...(value.inputRefs === undefined
      ? {}
      : {
          inputRefs:
            value.inputRefs as NonNullable<ResearchTaskInput["inputRefs"]>,
        }),
    ...(value.requestedToolNames === undefined
      ? {}
      : {
          requestedToolNames:
            value.requestedToolNames as readonly string[],
        }),
  };
}

function invalidBudget(message: string): SubagentError {
  return new SubagentError("invalid_budget", message);
}

function invalidGrant(message: string): SubagentError {
  return new SubagentError("invalid_grant", message);
}

function invalidPolicy(message: string): SubagentError {
  return new SubagentError("invalid_policy", message);
}

function readInteger(
  input: Record<string, unknown>,
  field: string,
  label: string,
  allowZero: boolean,
  error: (message: string) => SubagentError
): number {
  const value = input[field];
  const valid = allowZero
    ? isNonNegativeInteger(value)
    : isPositiveInteger(value);
  if (!valid) {
    throw error(
      `${label}.${field} must be a ${
        allowZero ? "non-negative" : "positive"
      } integer`
    );
  }
  return value as number;
}

export function validateResearchBudget(input: unknown): ResearchBudget {
  if (!isRecord(input)) {
    throw invalidBudget("research budget must be an object");
  }
  return {
    maxModelCalls: readInteger(input, "maxModelCalls", "budget", false, invalidBudget),
    maxToolCalls: readInteger(input, "maxToolCalls", "budget", true, invalidBudget),
    maxDurationMs: readInteger(input, "maxDurationMs", "budget", false, invalidBudget),
    maxInputTokensPerCall: readInteger(
      input,
      "maxInputTokensPerCall",
      "budget",
      false,
      invalidBudget
    ),
    maxOutputTokensPerCall: readInteger(
      input,
      "maxOutputTokensPerCall",
      "budget",
      false,
      invalidBudget
    ),
    maxTotalInputTokens: readInteger(
      input,
      "maxTotalInputTokens",
      "budget",
      false,
      invalidBudget
    ),
    maxTotalOutputTokens: readInteger(
      input,
      "maxTotalOutputTokens",
      "budget",
      false,
      invalidBudget
    ),
    maxResultBytes: readInteger(input, "maxResultBytes", "budget", false, invalidBudget),
    maxEvidenceItems: readInteger(
      input,
      "maxEvidenceItems",
      "budget",
      true,
      invalidBudget
    ),
  };
}

function readStringArray(
  value: unknown,
  label: string,
  error: (message: string) => SubagentError
): string[] {
  if (
    !isStringArray(value) ||
    value.some((item) => item.length === 0)
  ) {
    throw error(`${label} must be an array of non-empty strings`);
  }
  return [...new Set(value)];
}

function readBinding(value: unknown): NonNullable<ResearchGrant["binding"]> {
  if (!isPlainObject(value)) {
    throw invalidGrant("grant.binding must be an object");
  }
  for (const field of [
    "adapterId",
    "worldKey",
    "executionBindingKey",
  ] as const) {
    if (!isNonEmptyString(value[field])) {
      throw invalidGrant(`grant.binding.${field} must be a non-empty string`);
    }
  }
  return {
    adapterId: value.adapterId as string,
    worldKey: value.worldKey as string,
    executionBindingKey: value.executionBindingKey as string,
  };
}

export function validateResearchGrant(input: unknown): ResearchGrant {
  if (!isRecord(input)) {
    throw invalidGrant("research grant must be an object");
  }
  if (!isNonEmptyString(input.delegationId)) {
    throw invalidGrant("grant.delegationId must be a non-empty string");
  }
  if (!isNonEmptyString(input.ownerSessionId)) {
    throw invalidGrant("grant.ownerSessionId must be a non-empty string");
  }
  if (!isNonEmptyString(input.principalKey)) {
    throw invalidGrant("grant.principalKey must be a non-empty string");
  }
  if (
    typeof input.expiresAt !== "number" ||
    !Number.isFinite(input.expiresAt) ||
    input.expiresAt <= 0
  ) {
    throw invalidGrant("grant.expiresAt must be a positive timestamp");
  }
  if (!isNonEmptyString(input.authorizationVersion)) {
    throw invalidGrant("grant.authorizationVersion must be a non-empty string");
  }
  const providerIds = readStringArray(input.providerIds, "grant.providerIds", invalidGrant);
  const toolNames = readStringArray(input.toolNames, "grant.toolNames", invalidGrant);
  if (toolNames.length === 0) {
    throw invalidGrant("grant.toolNames must name at least one tool");
  }
  return {
    delegationId: input.delegationId,
    ownerSessionId: input.ownerSessionId,
    principalKey: input.principalKey,
    ...(input.binding === undefined
      ? {}
      : { binding: readBinding(input.binding) }),
    providerIds,
    toolNames,
    expiresAt: input.expiresAt,
    authorizationVersion: input.authorizationVersion,
  };
}

export function validateDelegationAdmissionPolicy(
  input: unknown
): DelegationAdmissionPolicy {
  if (!isRecord(input)) {
    throw invalidPolicy("admission policy must be an object");
  }
  return {
    maxActivePerOwner: readInteger(
      input,
      "maxActivePerOwner",
      "policy",
      false,
      invalidPolicy
    ),
    maxActiveGlobal: readInteger(
      input,
      "maxActiveGlobal",
      "policy",
      false,
      invalidPolicy
    ),
    maxStartsPerParentRun: readInteger(
      input,
      "maxStartsPerParentRun",
      "policy",
      true,
      invalidPolicy
    ),
    budgetWindowMs: readInteger(
      input,
      "budgetWindowMs",
      "policy",
      false,
      invalidPolicy
    ),
    maxModelCallsPerOwnerWindow: readInteger(
      input,
      "maxModelCallsPerOwnerWindow",
      "policy",
      true,
      invalidPolicy
    ),
    maxToolCallsPerOwnerWindow: readInteger(
      input,
      "maxToolCallsPerOwnerWindow",
      "policy",
      true,
      invalidPolicy
    ),
  };
}

function failedDelegation(reason: string): ToolHandlerResult {
  return {
    status: "failed",
    content: reason,
    metadata: { errorCode: "delegation_denied" },
  };
}

function grantedProviders(
  view: ResourceView,
  access: ResourceAccessContext,
  providerIds: readonly string[]
): ResourceProvider[] {
  const byId = new Map(view.providers.map((provider) => [provider.id, provider]));
  return providerIds.map((id) => {
    const provider = byId.get(id);
    if (provider === undefined) {
      throw new SubagentError(
        "provider_not_granted",
        `provider ${id} is not present in the authorized view`
      );
    }
    if (!providerMatchesAccess(access, provider)) {
      throw new SubagentError(
        "provider_not_granted",
        `provider ${id} is not authorized for the granted binding`
      );
    }
    return provider;
  });
}

function parentToolEligible(
  parentTools: ToolRegistry,
  name: string
): boolean {
  const tool = parentTools.get(name);
  return (
    tool !== undefined &&
    tool.sideEffect === "none" &&
    tool.executionMode === "immediate" &&
    tool.availability === "available"
  );
}

function guardTool(
  tool: RegisteredTool,
  options: {
    childSessionId: string;
    delegationId: string;
    generation: number;
    inactiveReason: () => SubagentError | undefined;
  }
): RegisteredTool {
  return {
    ...tool,
    handler: async (args, context: ToolCallContext) => {
      if (context.sessionId !== options.childSessionId) {
        return failedDelegation(
          "tool call does not belong to the delegated child session"
        );
      }
      const inactive = options.inactiveReason();
      if (inactive !== undefined) {
        return {
          status: "failed",
          content: inactive.message,
          metadata: { errorCode: inactive.code },
        };
      }
      const result = await tool.handler(args, context);
      return {
        status: result.status,
        content: result.content,
        ...(result.externalExecutionId === undefined
          ? {}
          : { externalExecutionId: result.externalExecutionId }),
        metadata: {
          ...(result.metadata ?? {}),
          delegationId: options.delegationId,
          resourceGeneration: options.generation,
        },
      };
    },
  };
}

function createGuardedService(
  inner: ResourceService,
  inactiveReason: () => SubagentError | undefined
): ResourceService {
  const assertActive = (): void => {
    const inactive = inactiveReason();
    if (inactive !== undefined) {
      throw inactive;
    }
  };
  return {
    access: inner.access,
    createCallContext(signal) {
      assertActive();
      return inner.createCallContext(signal);
    },
    async query(queryInput, call) {
      assertActive();
      return inner.query(queryInput, call);
    },
    async read(request, call) {
      assertActive();
      return inner.read(request, call);
    },
    async listCapabilities(listInput, call) {
      assertActive();
      return inner.listCapabilities(listInput, call);
    },
  };
}

/**
 * P3 retrieval cannot bypass the delegated tool allowlist: search ports exist
 * only with resource__query, and read/list are removed unless their tools are
 * granted. The guarded service re-checks the grant on every call.
 */
function createRestrictedPorts(
  service: ResourceService,
  providers: readonly ResourceProvider[],
  canRead: boolean
): ContextPorts | undefined {
  const base = createContextPorts({
    service,
    isAvailable: (source) =>
      providers.some((provider) => provider.kind === source),
  });
  const ports: ContextPorts = {
    ...(base.memory === undefined ? {} : { memory: base.memory }),
    ...(base.worldState === undefined
      ? {}
      : { worldState: base.worldState }),
    ...(base.cognitive === undefined
      ? {}
      : { cognitive: base.cognitive }),
    ...(base.knowledge === undefined
      ? {}
      : {
          knowledge: {
            search: base.knowledge.search,
            ...(canRead && base.knowledge.read !== undefined
              ? { read: base.knowledge.read }
              : {}),
          },
        }),
    ...(base.capability === undefined
      ? {}
      : {
          capability: {
            search: base.capability.search,
            ...(canRead && base.capability.read !== undefined
              ? { read: base.capability.read }
              : {}),
          },
        }),
  };
  return Object.keys(ports).length === 0 ? undefined : ports;
}

/**
 * Builds fresh child-bound resource tools and P3 ports. The child service uses
 * the parent principal/binding but its own session id, so a copied parent
 * handler or a parent-session tool call cannot pass the checks. The fixed view
 * is captured once and never re-reads a live registry.
 */
export function createDelegatedResearchResources(
  options: DelegatedResourcesOptions
): DelegatedResearchResources {
  if (!isRecord(options as unknown)) {
    throw new SubagentError(
      "invalid_grant",
      "delegated resource options must be an object"
    );
  }
  if (!isNonEmptyString(options.childSessionId)) {
    throw new SubagentError(
      "invalid_grant",
      "childSessionId must be a non-empty string"
    );
  }
  const grant = validateResearchGrant(options.grant);
  if (options.childSessionId === grant.ownerSessionId) {
    throw new SubagentError(
      "invalid_grant",
      "childSessionId must differ from the owner session"
    );
  }
  if (!Array.isArray(options.approvedToolNames) || !isStringArray(options.approvedToolNames)) {
    throw new SubagentError(
      "invalid_grant",
      "approvedToolNames must be a string array"
    );
  }
  const parentTools = options.parentTools;
  if (
    typeof parentTools?.get !== "function" ||
    typeof parentTools.list !== "function" ||
    typeof parentTools.snapshot !== "function"
  ) {
    throw new SubagentError(
      "invalid_grant",
      "parentTools must be a tool registry snapshot"
    );
  }
  const view = options.view;
  if (
    !isRecord(view as unknown) ||
    !isNonNegativeInteger(view.generation) ||
    !Array.isArray(view.providers) ||
    !isRecord(view.info as unknown) ||
    !view.providers.every((provider) => isRecord(provider as unknown))
  ) {
    throw new SubagentError(
      "invalid_grant",
      "view must be a committed resource view"
    );
  }
  const clock = options.clock ?? (() => Date.now());
  if (typeof clock !== "function") {
    throw new SubagentError("invalid_grant", "clock must be a function");
  }
  if (
    options.isGrantActive !== undefined &&
    typeof options.isGrantActive !== "function"
  ) {
    throw new SubagentError(
      "invalid_grant",
      "isGrantActive must be a function"
    );
  }
  if (
    options.currentAuthorizationVersion !== undefined &&
    typeof options.currentAuthorizationVersion !== "function"
  ) {
    throw new SubagentError(
      "invalid_grant",
      "currentAuthorizationVersion must be a function"
    );
  }
  if (
    options.releaseLease !== undefined &&
    typeof options.releaseLease !== "function"
  ) {
    throw new SubagentError(
      "invalid_grant",
      "releaseLease must be a function"
    );
  }
  const requestedToolNames =
    options.requestedToolNames === undefined
      ? undefined
      : readStringArray(
          options.requestedToolNames,
          "requestedToolNames",
          invalidGrant
        );

  let active = true;
  const inactiveReason = (): SubagentError | undefined => {
    if (!active) {
      return new SubagentError(
        "delegation_denied",
        "delegation grant is released"
      );
    }
    if (clock() >= grant.expiresAt) {
      return new SubagentError(
        "delegation_expired",
        "delegation grant is expired"
      );
    }
    if (options.isGrantActive !== undefined) {
      try {
        if (options.isGrantActive() === false) {
          return new SubagentError(
            "delegation_denied",
            "delegation grant is revoked"
          );
        }
      } catch {
        return new SubagentError(
          "delegation_denied",
          "delegation revocation check failed"
        );
      }
    }
    if (options.currentAuthorizationVersion !== undefined) {
      try {
        if (
          options.currentAuthorizationVersion() !==
          grant.authorizationVersion
        ) {
          return new SubagentError(
            "delegation_denied",
            "delegation authorization version changed"
          );
        }
      } catch {
        return new SubagentError(
          "delegation_denied",
          "delegation authorization check failed"
        );
      }
    }
    return undefined;
  };
  const assertActive = (): void => {
    const inactive = inactiveReason();
    if (inactive !== undefined) {
      throw inactive;
    }
  };
  assertActive();

  const access: ResourceAccessContext = {
    sessionId: options.childSessionId,
    principalKey: grant.principalKey,
    ...(grant.binding === undefined ? {} : { binding: grant.binding }),
  };
  const providers = grantedProviders(view, access, grant.providerIds);
  const approved = new Set(options.approvedToolNames);

  const fixedView: ResourceView = {
    generation: view.generation,
    providers,
    info: {
      ...view.info,
      providerIds: [...grant.providerIds],
      toolNames: [...grant.toolNames],
    },
  };
  const innerService = createResourceService({
    access,
    view: () => fixedView,
    clock,
  });
  const service = createGuardedService(innerService, inactiveReason);
  const availableChildTools = new Map(
    createResourceTools({
      service,
      worldStateAvailable: providers.some(
        (provider) => provider.kind === "worldState",
      ),
    }).map((tool) => [tool.name, tool])
  );

  const requested = new Set(requestedToolNames ?? grant.toolNames);
  const selectedTools: RegisteredTool[] = [];
  for (const name of grant.toolNames) {
    if (!requested.has(name)) {
      continue;
    }
    if (!approved.has(name)) {
      throw new SubagentError(
        "tool_not_delegable",
        `tool ${name} is not runtime-approved for delegation`
      );
    }
    if (!parentToolEligible(parentTools, name)) {
      throw new SubagentError(
        "tool_not_delegable",
        `tool ${name} is not an eligible read-only tool in the parent task`
      );
    }
    const childTool = availableChildTools.get(name);
    if (childTool === undefined) {
      throw new SubagentError(
        "tool_not_delegable",
        `tool ${name} has no delegated implementation`
      );
    }
    selectedTools.push(
      guardTool(childTool, {
        childSessionId: options.childSessionId,
        delegationId: grant.delegationId,
        generation: view.generation,
        inactiveReason,
      })
    );
  }

  fixedView.info.toolNames = selectedTools.map((tool) => tool.name);
  const tools = createToolRegistry();
  for (const tool of selectedTools) {
    tools.register(tool);
  }
  const selectedNames = new Set(selectedTools.map((tool) => tool.name));
  const ports =
    selectedNames.has("resource__query") && providers.length > 0
      ? createRestrictedPorts(
          service,
          providers,
          selectedNames.has("resource__read")
        )
      : undefined;

  let released = false;
  return {
    childSessionId: options.childSessionId,
    delegationId: grant.delegationId,
    generation: view.generation,
    tools,
    ...(ports === undefined ? {} : { ports }),
    isActive: () => inactiveReason() === undefined,
    async release() {
      if (released) {
        return;
      }
      released = true;
      active = false;
      options.releaseLease?.();
    },
  };
}

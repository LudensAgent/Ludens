import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { ToolError } from "@ludensagent/core/tools/errors.ts";
import {
  TOOL_AVAILABILITIES,
  TOOL_CATEGORIES,
  TOOL_EXECUTION_MODES,
  TOOL_SIDE_EFFECTS,
} from "@ludensagent/core/tools/types.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { validateToolParameterSchema } from "@ludensagent/core/tools/validation.ts";

/**
 * Provider-compatible tool name rule required by the Tool contract.
 *
 * Providers still validate their own wire format (see the OpenAI mapper);
 * this rule lets the runtime reject incompatible names before a tool can reach
 * any model request.
 */
const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const TOOL_CATEGORY_SET: ReadonlySet<string> = new Set(TOOL_CATEGORIES);
const EXECUTION_MODE_SET: ReadonlySet<string> = new Set(TOOL_EXECUTION_MODES);
const SIDE_EFFECT_SET: ReadonlySet<string> = new Set(TOOL_SIDE_EFFECTS);
const AVAILABILITY_SET: ReadonlySet<string> = new Set(TOOL_AVAILABILITIES);

/** Shared provider-facing tool name check used at registration boundaries. */
export function isToolName(value: unknown): value is string {
  return typeof value === "string" && TOOL_NAME_PATTERN.test(value);
}

/**
 * Stores runtime tool definitions and exposes provider-facing definitions.
 *
 * Registered tools are treated as immutable by the registry: get() and list()
 * return shallow copies so a caller cannot rename, re-flag, or replace the
 * stashed permission list. Nested parameter and metadata values must also be
 * treated as immutable by callers.
 */
export interface ToolRegistry {
  /** Validates and stores a tool. Throws ToolError on invalid or duplicate definitions. */
  register(tool: RegisteredTool): void;

  /** Removes a tool by exact name. Returns whether it existed. */
  unregister(name: string): boolean;

  /** Returns a shallow copy of the registered tool, if any. */
  get(name: string): RegisteredTool | undefined;

  /** Returns shallow copies of all registered tools in registration order. */
  list(): RegisteredTool[];

  /**
   * Returns provider-facing definitions only (name, description, parameters).
   * Excludes unavailable/unknown tools and returns deep copies of the exported
   * fields. Default order is by name; `registration` exposes append order so a
   * newly disclosed tool never reorders existing definitions.
   */
  definitions(options?: {
    order?: "name" | "registration";
  }): ToolDefinition[];

  /**
   * Returns an independent registry containing the tools registered at this
   * moment. Handlers, versions, availability, and permission declarations are
   * pinned; later changes to the source registry do not affect the snapshot.
   */
  snapshot(): ToolRegistry;
}

/** Pins the package version and content associated with a visible tool set. */
export interface ToolExposurePackageRef {
  readonly id: string;
  readonly version: string;
  readonly contentHash: string;
}

/**
 * Model-call exposure evidence attached to a restricted registry view.
 * Guidance is runtime context, never a world observation, Memory entry, or
 * permission grant. Diagnostics are trace evidence and are not prompt text.
 */
export interface ToolExposureMetadata {
  /** Monotonic disclosure revision within the current Run. */
  readonly revision: number;

  /** Accepted packages pinned to this Model Call, in stable order. */
  readonly packages: readonly ToolExposurePackageRef[];

  /** Bounded package usage guidance, present only in progressive mode. */
  readonly guidance?: string;

  readonly diagnostics: readonly string[];
}

/**
 * A restricted ToolRegistry that is also the exact set used for dispatch.
 * Consumers must not substitute a different registry between request building
 * and execution of the returned tool batch.
 */
export interface ToolExposureSnapshot extends ToolRegistry {
  readonly exposure: ToolExposureMetadata;
}

export function isToolExposureSnapshot(
  value: unknown
): value is ToolExposureSnapshot {
  if (!isRecord(value)) {
    return false;
  }
  for (const method of [
    "register",
    "unregister",
    "get",
    "list",
    "definitions",
    "snapshot",
  ] as const) {
    if (typeof value[method] !== "function") {
      return false;
    }
  }
  if (!isRecord(value.exposure)) {
    return false;
  }
  const exposure = value.exposure;
  if (
    !isNonNegativeInteger(exposure.revision) ||
    !Array.isArray(exposure.packages) ||
    !isStringArray(exposure.diagnostics)
  ) {
    return false;
  }
  for (const entry of exposure.packages) {
    if (
      !isRecord(entry) ||
      !isNonEmptyString(entry.id) ||
      !isNonEmptyString(entry.version) ||
      !isNonEmptyString(entry.contentHash)
    ) {
      return false;
    }
  }
  const guidance = exposure.guidance;
  return guidance === undefined || typeof guidance === "string";
}

function invalidDefinition(message: string): ToolError {
  return new ToolError("invalid_tool_definition", message);
}

function assertEnumField(
  tool: Record<string, unknown>,
  field: string,
  allowed: ReadonlySet<string>
): void {
  const value = tool[field];
  if (typeof value !== "string" || !allowed.has(value)) {
    throw invalidDefinition(`tool ${String(tool.name)} has an invalid ${field}`);
  }
}

function assertDefinition(tool: unknown): asserts tool is RegisteredTool {
  if (!isRecord(tool)) {
    throw invalidDefinition("tool must be an object");
  }
  if (!isToolName(tool.name)) {
    throw new ToolError(
      "invalid_tool_name",
      `Invalid tool name: ${String(tool.name)}`
    );
  }
  if (!isNonEmptyString(tool.description) || tool.description.trim().length === 0) {
    throw invalidDefinition(`tool ${tool.name} must have a non-empty description`);
  }
  const schemaProblems = validateToolParameterSchema(tool.parameters);
  if (schemaProblems.length > 0) {
    throw invalidDefinition(
      `tool ${tool.name} has an invalid parameters schema: ${schemaProblems.join("; ")}`
    );
  }
  assertEnumField(tool, "category", TOOL_CATEGORY_SET);
  assertEnumField(tool, "executionMode", EXECUTION_MODE_SET);
  assertEnumField(tool, "sideEffect", SIDE_EFFECT_SET);
  assertEnumField(tool, "availability", AVAILABILITY_SET);
  if (!isNonEmptyString(tool.version)) {
    throw invalidDefinition(`tool ${tool.name} must have a non-empty version`);
  }
  if (!isStringArray(tool.permissions)) {
    throw invalidDefinition(
      `tool ${tool.name} permissions must be a string array`
    );
  }
  if (
    tool.timeoutMs !== undefined &&
    !isPositiveInteger(tool.timeoutMs)
  ) {
    throw invalidDefinition(
      `tool ${tool.name} timeoutMs must be a positive integer`
    );
  }
  if (tool.metadata !== undefined && !isPlainObject(tool.metadata)) {
    throw invalidDefinition(`tool ${tool.name} metadata must be an object`);
  }
  if (
    tool.externalExecutionOwner !== undefined &&
    tool.externalExecutionOwner !== "legacy" &&
    tool.externalExecutionOwner !== "p6"
  ) {
    throw invalidDefinition(
      `tool ${tool.name} externalExecutionOwner must be "legacy" or "p6"`
    );
  }
  if (
    tool.validateArguments !== undefined &&
    typeof tool.validateArguments !== "function"
  ) {
    throw invalidDefinition(
      `tool ${tool.name} validateArguments must be a function`
    );
  }
  if (typeof tool.handler !== "function") {
    throw invalidDefinition(`tool ${tool.name} handler must be a function`);
  }
}

function copyTool(tool: RegisteredTool): RegisteredTool {
  return { ...tool, permissions: [...tool.permissions] };
}

/**
 * Deep-copies a schema and sorts object keys. The provider sees the same bytes
 * for every registration regardless of how a tool author wrote the literal.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      copy[key] = canonicalize(value[key]);
    }
    return copy;
  }
  return value;
}

function toDefinition(tool: RegisteredTool): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    parameters: canonicalize(tool.parameters) as Record<string, unknown>,
  };
}

export function createToolRegistry(): ToolRegistry {
  const tools = new Map<string, RegisteredTool>();

  return {
    register(tool) {
      assertDefinition(tool);
      if (tools.has(tool.name)) {
        throw new ToolError(
          "duplicate_tool",
          `Tool already registered: ${tool.name}`
        );
      }
      tools.set(tool.name, {
        ...copyTool(tool),
        description: tool.description.trim(),
        parameters: canonicalize(tool.parameters) as Record<string, unknown>,
      });
    },

    unregister(name) {
      return tools.delete(name);
    },

    get(name) {
      const tool = tools.get(name);
      return tool === undefined ? undefined : copyTool(tool);
    },

    list() {
      return [...tools.values()].map(copyTool);
    },

    definitions(options = {}) {
      const order = options.order ?? "name";
      if (order !== "name" && order !== "registration") {
        throw invalidDefinition("definitions order must be name or registration");
      }
      const ordered =
        order === "name"
          ? [...tools.values()].sort((a, b) =>
              a.name < b.name ? -1 : a.name > b.name ? 1 : 0
            )
          : [...tools.values()];
      return ordered
        .filter(
          (tool) =>
            tool.availability === "available" ||
            tool.availability === "limited"
        )
        .map(toDefinition);
    },

    snapshot() {
      const copy = createToolRegistry();
      for (const tool of tools.values()) {
        copy.register(copyTool(tool));
      }
      return copy;
    },
  };
}

import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";
import type { ToolDisclosureController } from "@ludensagent/core/tool-packages/controller.ts";
import { isToolPackageError } from "@ludensagent/core/tool-packages/errors.ts";
import {
  TOOL_PACKAGE_LIMITS,
  TOOL_PACKAGE_TOOL_NAMES,
} from "@ludensagent/core/tool-packages/types.ts";

export interface ToolPackageToolsOptions {
  readonly controller: ToolDisclosureController;
}

const MAX_MESSAGE_CHARS = 400;

function bounded(message: string): string {
  return message.length <= MAX_MESSAGE_CHARS
    ? message
    : `${message.slice(0, MAX_MESSAGE_CHARS - 3)}...`;
}

function failure(error: unknown, toolName: string): ToolHandlerResult {
  if (isToolPackageError(error)) {
    return {
      status: "failed",
      content: JSON.stringify({
        status: "rejected",
        reasonCode: error.code,
        message: bounded(error.message),
        ...(error.details === undefined
          ? {}
          : { details: error.details }),
      }),
      metadata: {
        toolName,
        errorCode: error.code,
        ...(error.details === undefined
          ? {}
          : { details: error.details }),
      },
    };
  }
  if (error instanceof Error && error.name === "AbortError") {
    return {
      status: "cancelled",
      content: "Tool package request was cancelled",
      metadata: { toolName, errorCode: "aborted" },
    };
  }
  return {
    status: "failed",
    content: `Tool package request failed: ${bounded(errorMessage(error))}`,
    metadata: { toolName, errorCode: "handler_error" },
  };
}

function completed(
  toolName: string,
  value: unknown,
  metadata: Record<string, unknown>
): ToolHandlerResult {
  return {
    status: "completed",
    content: JSON.stringify(value),
    metadata: { toolName, ...metadata },
  };
}

const DISCOVER_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    query: { type: "string", maxLength: 200 },
    limit: { type: "integer", minimum: 1, maximum: 20 },
    cursor: { type: "string", maxLength: 20 },
  },
  additionalProperties: false,
};

const READ_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    packageId: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxIdChars,
    },
    version: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxVersionChars,
    },
    documentId: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxIdChars,
    },
    section: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxIdChars,
    },
    cursor: { type: "string", maxLength: 20 },
    maxChars: { type: "integer", minimum: 1, maximum: 8_000 },
  },
  required: ["packageId"],
  additionalProperties: false,
};

const LOAD_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    packageId: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxIdChars,
    },
    version: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxVersionChars,
    },
  },
  required: ["packageId"],
  additionalProperties: false,
};

const UNLOAD_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    packageId: {
      type: "string",
      maxLength: TOOL_PACKAGE_LIMITS.maxIdChars,
    },
  },
  required: ["packageId"],
  additionalProperties: false,
};

function packageIdOf(args: Record<string, unknown>): string {
  return typeof args.packageId === "string" ? args.packageId : "";
}

/**
 * Creates the four stable management tools. They only route an
 * Agent-selected package operation; they never choose a package or run a
 * package's tools.
 */
export function createToolPackageTools(
  options: ToolPackageToolsOptions
): RegisteredTool[] {
  const controller = options.controller;

  return [
    {
      name: TOOL_PACKAGE_TOOL_NAMES.discover,
      description:
        "Search the trusted system tool package catalog. Returns a bounded page with ids, purposes, versions, availability, and match reasons.",
      parameters: DISCOVER_PARAMETERS,
      category: "information",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => {
        try {
          const result = controller.discover(context, {
            ...(typeof args.query === "string" ? { query: args.query } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
            ...(typeof args.cursor === "string"
              ? { cursor: args.cursor }
              : {}),
          });
          return Promise.resolve(
            completed(TOOL_PACKAGE_TOOL_NAMES.discover, result, {
              itemCount: result.items.length,
              total: result.total,
              truncated: result.nextCursor !== undefined,
              truncatedByBudget:
                result.truncatedByBudget === true,
              responseChars: JSON.stringify(result).length,
            })
          );
        } catch (error) {
          return Promise.resolve(
            failure(error, TOOL_PACKAGE_TOOL_NAMES.discover)
          );
        }
      },
    },
    {
      name: TOOL_PACKAGE_TOOL_NAMES.read,
      description:
        "Read one trusted package's index or documentation page by packageId, documentId, and optional section. Returns truncation and cursor evidence.",
      parameters: READ_PARAMETERS,
      category: "knowledge",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => {
        try {
          const result = controller.read(context, {
            packageId: packageIdOf(args),
            ...(typeof args.version === "string"
              ? { version: args.version }
              : {}),
            ...(typeof args.documentId === "string"
              ? { documentId: args.documentId }
              : {}),
            ...(typeof args.section === "string"
              ? { section: args.section }
              : {}),
            ...(typeof args.cursor === "string"
              ? { cursor: args.cursor }
              : {}),
            ...(typeof args.maxChars === "number"
              ? { maxChars: args.maxChars }
              : {}),
          });
          return Promise.resolve(
            completed(TOOL_PACKAGE_TOOL_NAMES.read, result, {
              // `kind` is reserved for persisted message metadata; keep the
              // read shape under a distinct diagnostic key.
              readKind: result.kind,
              truncated: result.kind === "page" && result.truncated,
            })
          );
        } catch (error) {
          return Promise.resolve(
            failure(error, TOOL_PACKAGE_TOOL_NAMES.read)
          );
        }
      },
    },
    {
      name: TOOL_PACKAGE_TOOL_NAMES.load,
      description:
        "Request enabling one trusted package for later model calls in this Run. The accepted change takes effect after this tool batch is committed.",
      parameters: LOAD_PARAMETERS,
      category: "capability",
      executionMode: "immediate",
      sideEffect: "session",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => {
        try {
          const decision = controller.prepareLoad(
            context,
            packageIdOf(args),
            typeof args.version === "string" ? args.version : undefined
          );
          return Promise.resolve(
            completed(TOOL_PACKAGE_TOOL_NAMES.load, decision, {
              status: decision.status,
              packageId: decision.packageId,
              resolvedVersion: decision.resolvedVersion,
            })
          );
        } catch (error) {
          return Promise.resolve(
            failure(error, TOOL_PACKAGE_TOOL_NAMES.load)
          );
        }
      },
    },
    {
      name: TOOL_PACKAGE_TOOL_NAMES.unload,
      description:
        "Request removing one package's contribution from later model calls in this Run. Shared or resident tools remain visible.",
      parameters: UNLOAD_PARAMETERS,
      category: "capability",
      executionMode: "immediate",
      sideEffect: "session",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => {
        try {
          const decision = controller.prepareUnload(
            context,
            packageIdOf(args)
          );
          return Promise.resolve(
            completed(TOOL_PACKAGE_TOOL_NAMES.unload, decision, {
              status: decision.status,
              packageId: decision.packageId,
            })
          );
        } catch (error) {
          return Promise.resolve(
            failure(error, TOOL_PACKAGE_TOOL_NAMES.unload)
          );
        }
      },
    },
  ];
}

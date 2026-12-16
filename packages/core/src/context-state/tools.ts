import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import {
  completedToolResult,
  toolFailure,
} from "@ludensagent/core/context-state/tool-response.ts";
import {
  CONTEXT_STATE_TOOL_NAMES,
  DEFAULT_CONTEXT_ARTIFACT_LIMITS,
  type ContextArtifactAccess,
} from "@ludensagent/core/context-state/types.ts";

export interface ContextStateToolsOptions {
  readonly access: ContextArtifactAccess;

  /** Provider-facing schema bound; defaults to the artifact limit. */
  readonly maxRefChars?: number;
  readonly maxPageChars?: number;

  /** Trusted binding forwarded to every read. */
  readonly worldBindingKey?: string;
}

/**
 * A bounded Reader for already-existing result artifacts. It only re-reads
 * persisted evidence; it never executes a game action, selects a goal, or
 * creates a new artifact for its own page.
 */
export function createContextStateTools(
  options: ContextStateToolsOptions
): RegisteredTool[] {
  const access = options.access;
  const worldBindingKey = options.worldBindingKey;
  const maxRefChars =
    options.maxRefChars ?? DEFAULT_CONTEXT_ARTIFACT_LIMITS.maxRefChars;
  const maxPageChars =
    options.maxPageChars ?? DEFAULT_CONTEXT_ARTIFACT_LIMITS.maxPageChars;
  const readParameters: Record<string, unknown> = {
    type: "object",
    properties: {
      artifactRef: {
        type: "string",
        minLength: 1,
        maxLength: maxRefChars,
        description:
          "Short artifact handle (art_N) or canonical ctx-artifact:... reference from a projected tool result.",
      },
      contentHash: { type: "string", maxLength: 80 },
      offset: { type: "integer", minimum: 0 },
      maxChars: {
        type: "integer",
        minimum: 1,
        maximum: maxPageChars,
      },
      cursor: { type: "string", maxLength: 512 },
    },
    required: ["artifactRef"],
    additionalProperties: false,
  };

  return [
    {
      name: CONTEXT_STATE_TOOL_NAMES.read,
      description:
        "Read a bounded page from an existing context artifact reference (short art_N handle or ctx-artifact:... ref from a projected tool result). Returns the source message, status, hash, coverage, and an inline page; it does not execute or re-fetch the original tool.",
      parameters: readParameters,
      category: "information",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      metadata: { contextState: "reader" },
      handler: async (args, context) => {
        const contentHash =
          typeof args.contentHash === "string"
            ? args.contentHash
            : undefined;
        const offset =
          typeof args.offset === "number" &&
          Number.isInteger(args.offset)
            ? args.offset
            : undefined;
        const maxChars =
          typeof args.maxChars === "number" &&
          Number.isInteger(args.maxChars)
            ? args.maxChars
            : undefined;
        const cursor =
          typeof args.cursor === "string" ? args.cursor : undefined;
        try {
          const page = await access.read(
            {
              artifactRef:
                typeof args.artifactRef === "string"
                  ? args.artifactRef
                  : "",
              ...(contentHash === undefined ? {} : { contentHash }),
              ...(offset === undefined ? {} : { offset }),
              ...(maxChars === undefined ? {} : { maxChars }),
              ...(cursor === undefined ? {} : { cursor }),
            },
            {
              sessionId: context.sessionId,
              ...(worldBindingKey === undefined
                ? {}
                : { worldBindingKey }),
            }
          );
          const { artifactHandle, ...restPage } = page;
          const modelPage =
            artifactHandle === undefined
              ? restPage
              : { ...restPage, artifactRef: artifactHandle };
          return completedToolResult(
            CONTEXT_STATE_TOOL_NAMES.read,
            modelPage,
            {
              artifactId: page.artifactRef,
              contentHash: page.contentHash,
              pageOffset: page.page.offset,
              pageEndOffset: page.page.endOffset,
              pageReachedEnd: !page.page.truncated,
              truncated: page.page.truncated,
              truncatedByBudget: page.page.truncatedByBudget,
              responseChars: JSON.stringify(modelPage).length,
              ...(page.cacheHit === undefined
                ? {}
                : { cacheHit: page.cacheHit }),
              // Marks the result as a read page, not a new artifact body.
              contextArtifactPage: true,
            }
          );
        } catch (error) {
          return toolFailure(error, {
            toolName: CONTEXT_STATE_TOOL_NAMES.read,
            failureLabel: "artifact read failed",
            cancelledMessage: "artifact read was cancelled",
          });
        }
      },
    },
  ];
}

import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { isPositiveInteger } from "@ludensagent/core/protocol/guards.ts";
import { AGENDA_HORIZONS, AGENDA_KINDS, type AgendaLimits, type AgendaStore } from "@ludensagent/core/context-state/agenda-types.ts";
import { assertAgendaFields, resolveAgendaLimits } from "@ludensagent/core/context-state/agenda-store.ts";
import { WorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state/types.ts";
import { completedToolResult, toolFailure } from "@ludensagent/core/context-state/tool-response.ts";

function formatAgendaRelativeAge(now: number, timestamp: number): string | undefined {
  if (!Number.isFinite(now) || !Number.isFinite(timestamp) || timestamp <= 0) {
    return undefined;
  }
  const deltaMs = Math.max(0, now - timestamp);
  if (deltaMs < 60_000) {
    return `${Math.floor(deltaMs / 1_000)}sec ago`;
  }
  if (deltaMs < 3_600_000) {
    return `${Math.floor(deltaMs / 60_000)}min ago`;
  }
  if (deltaMs < 172_800_000) {
    return `${Math.floor(deltaMs / 3_600_000)}h ago`;
  }
  return `${Math.floor(deltaMs / 86_400_000)}d ago`;
}

export function createAgendaTools(options: { store: AgendaStore; limits?: Partial<AgendaLimits>; clock?: () => number }): RegisteredTool[] {
  const { store } = options;
  const limits = resolveAgendaLimits(options.limits);
  const clock = options.clock ?? Date.now;
  const fields = {
    text: { type: "string", minLength: 1, maxLength: limits.maxTextChars },
    kind: { type: "string", enum: [...AGENDA_KINDS] },
    horizon: { type: "string", enum: [...AGENDA_HORIZONS] },
    note: { type: "string", minLength: 1, maxLength: limits.maxNoteChars },
  };
  const name = CONTEXT_STATE_TOOL_NAMES.agenda;
  return [{
    name,
    description: "Record future stage goals, ideas, and open questions. Observed facts, hazards, and blockers belong in workspace findings or memory. Add a single text or batch of items. Use done or drop for explicit decisions.",
    category: "memory", executionMode: "immediate", sideEffect: "session", metadata: { contextState: "agenda" },
    permissions: [], version: "1.0.0", availability: "available",
    parameters: {
      type: "object", required: ["operation"], additionalProperties: false,
      properties: {
        operation: { type: "string", enum: ["add", "update", "done", "drop", "list"] },
        ...fields,
        items: { type: "array", minItems: 1, maxItems: limits.maxBatchAdd,
          items: { type: "object", properties: fields, required: ["text"], additionalProperties: false } },
        id: { type: "string" }, status: { type: "string", enum: ["open", "active", "all"] },
        limit: { type: "integer", minimum: 1 },
      },
    },
    async handler(args, context) {
      try {
        context.signal.throwIfAborted();
        const { operation, id } = args;
        if (operation === "add") {
          const inputs = args.items === undefined ? [args] : args.items;
          if (!Array.isArray(inputs) || !inputs.length || inputs.length > limits.maxBatchAdd) {
            throw new WorkingContextError("invalid_request", "invalid agenda batch size");
          }
          const items = inputs.map((value: unknown) => {
            assertAgendaFields(value, limits);
            if (value.text === undefined) throw new WorkingContextError("invalid_request", "text is required");
            const { text, kind, horizon, note } = value;
            return { text, ...(kind && { kind }), ...(horizon && { horizon }), ...(note && { note }) };
          });
          return completedToolResult(name, { items: await store.add(items) }, { operation });
        }
        if (operation === "list") {
          const { status = "open", limit } = args;
          if (status !== "open" && status !== "active" && status !== "all") throw new WorkingContextError("invalid_request", "invalid list status");
          if (limit !== undefined && !isPositiveInteger(limit)) throw new WorkingContextError("invalid_request", "invalid list limit");
          const now = clock();
          const items = (await store.list({ status, ...(limit === undefined ? {} : { limit }) })).map(item => {
            const createdAge = formatAgendaRelativeAge(now, item.createdAt);
            const updatedAge = formatAgendaRelativeAge(now, item.updatedAt);
            return {
              ...item,
              ...(createdAge === undefined ? {} : { createdAge }),
              ...(updatedAge === undefined ? {} : { updatedAge }),
            };
          });
          return completedToolResult(name, { items }, { operation });
        }
        if (typeof id !== "string" || !id.trim()) throw new WorkingContextError("invalid_request", "id is required");
        assertAgendaFields(args, limits);
        const { text, kind, horizon, note } = args;
        if (operation === "update") {
          const item = await store.update({ id, ...(text && { text }), ...(kind && { kind }), ...(horizon && { horizon }), ...(note && { note }) });
          return completedToolResult(name, { item }, { operation });
        }
        if (operation === "done" || operation === "drop") {
          const item = await store.setStatus(id, operation === "done" ? "done" : "dropped", note === undefined ? {} : { note });
          return completedToolResult(name, { item }, { operation });
        }
        throw new WorkingContextError("invalid_request", "unknown agenda operation");
      } catch (error) {
        return toolFailure(error, { toolName: name, failureLabel: "agenda request failed", cancelledMessage: "agenda request cancelled" });
      }
    },
  }];
}

import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { isPositiveInteger, isRecord } from "@ludensagent/core/protocol/guards.ts";
import {
  AGENDA_HORIZONS, AGENDA_KINDS,
  type AgendaBatchOp, type AgendaBatchResult, type AgendaLimits, type AgendaStore,
} from "@ludensagent/core/context-state/agenda-types.ts";
import { assertAgendaFields, resolveAgendaLimits } from "@ludensagent/core/context-state/agenda-store.ts";
import { WorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state/types.ts";
import { completedToolResult, toolFailure } from "@ludensagent/core/context-state/tool-response.ts";

async function runAgendaBatch(store: AgendaStore, ops: readonly AgendaBatchOp[]): Promise<AgendaBatchResult[]> {
  if (store.batch !== undefined) return store.batch(ops);
  const results: AgendaBatchResult[] = [];
  for (const entry of ops) {
    if (entry.op === "add") {
      const [added] = await store.add([entry]);
      results.push(added);
    } else if (entry.op === "update") {
      results.push(await store.update(entry));
    } else {
      results.push(await store.setStatus(
        entry.id,
        entry.op === "done" ? "done" : "dropped",
        entry.note === undefined ? {} : { note: entry.note },
      ));
    }
  }
  return results;
}

function parseAgendaBatchOp(value: unknown, limits: AgendaLimits): AgendaBatchOp {
  if (!isRecord(value)) throw new WorkingContextError("invalid_request", "agenda batch op must be an object");
  const { op, id } = value;
  assertAgendaFields(value, limits);
  const { text, kind, horizon, note, checkAfterSeconds } = value;
  if (op === "add") {
    if (text === undefined) throw new WorkingContextError("invalid_request", "text is required for add op");
    return {
      op, text, ...(kind && { kind }), ...(horizon && { horizon }), ...(note && { note }),
      ...(checkAfterSeconds !== undefined && { checkAfterSeconds }),
    };
  }
  if (op === "update" || op === "done" || op === "drop") {
    if (typeof id !== "string" || !id.trim()) throw new WorkingContextError("invalid_request", "id is required");
    if (op === "update") {
      if (text === undefined && note === undefined && kind === undefined && horizon === undefined && checkAfterSeconds === undefined) {
        throw new WorkingContextError("invalid_request", "update requires a change");
      }
      return {
        op, id, ...(text && { text }), ...(kind && { kind }), ...(horizon && { horizon }), ...(note && { note }),
        ...(checkAfterSeconds !== undefined && { checkAfterSeconds }),
      };
    }
    return { op, id, ...(note && { note }) };
  }
  throw new WorkingContextError(
    "invalid_request",
    `unknown agenda batch op "${String(op)}"; expected one of: add, update, done, drop`,
  );
}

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
    checkAfterSeconds: {
      type: "integer",
      minimum: 0,
      maximum: limits.maxCheckAfterSeconds,
      description: `Optional non-blocking reminder delay in seconds (1..${limits.maxCheckAfterSeconds}; 0 on update clears it). Does not pause actions; surfaces as [DUE] once elapsed.`,
    },
  };
  const name = CONTEXT_STATE_TOOL_NAMES.agenda;
  return [{
    name,
    description: "Record future stage goals, ideas, open questions, or non-blocking timed reminders (checkAfterSeconds; surfaces [DUE] without pausing actions). Observed facts, hazards, and blockers belong in workspace findings or memory. Use add (single text or items), update, done/drop (id or ids), batch (mixed ops), or list.",
    category: "memory", executionMode: "immediate", sideEffect: "session", metadata: { contextState: "agenda" },
    permissions: [], version: "1.0.0", availability: "available",
    parameters: {
      type: "object", required: ["operation"], additionalProperties: false,
      properties: {
        operation: { type: "string", enum: ["add", "update", "done", "drop", "batch", "list"] },
        ...fields,
        items: { type: "array", minItems: 1, maxItems: limits.maxBatchAdd,
          items: { type: "object", properties: fields, required: ["text"], additionalProperties: false } },
        ids: { type: "array", minItems: 1, maxItems: limits.maxBatchAdd,
          items: { type: "string", minLength: 1 } },
        ops: { type: "array", minItems: 1, maxItems: limits.maxBatchAdd,
          items: {
            type: "object",
            required: ["op"],
            additionalProperties: false,
            properties: {
              op: { type: "string", enum: ["add", "update", "done", "drop"] },
              id: { type: "string" },
              ...fields,
            },
          } },
        id: { type: "string" }, status: { type: "string", enum: ["open", "active", "all"] },
        limit: { type: "integer", minimum: 1 },
      },
    },
    async handler(args, context) {
      try {
        context.signal.throwIfAborted();
        if ("operations" in args || "batch" in args) {
          throw new WorkingContextError(
            "invalid_request",
            'context__agenda does not accept "operations" or "batch"; use operation: "batch" with ops: [{ op: "add"|"update"|"done"|"drop", ... }]',
          );
        }
        const { operation, id } = args;
        if (typeof operation !== "string" || operation.length === 0) {
          throw new WorkingContextError(
            "invalid_request",
            "operation is required; expected one of: add, update, done, drop, batch, list",
          );
        }
        if (operation === "add") {
          const inputs = args.items === undefined ? [args] : args.items;
          if (!Array.isArray(inputs) || !inputs.length || inputs.length > limits.maxBatchAdd) {
            throw new WorkingContextError(
              "invalid_request",
              `invalid agenda batch size (expected 1..${limits.maxBatchAdd} items)`,
            );
          }
          const items = inputs.map((value: unknown) => {
            assertAgendaFields(value, limits);
            if (value.text === undefined) {
              const hasEditHint = isRecord(value) && ("op" in value || "id" in value);
              throw new WorkingContextError(
                "invalid_request",
                hasEditHint
                  ? 'text is required for add; use operation:"batch" with ops or operation:"done"|"drop" with id/ids to update existing items'
                  : "text is required",
              );
            }
            const { text, kind, horizon, note, checkAfterSeconds } = value;
            return {
              text, ...(kind && { kind }), ...(horizon && { horizon }), ...(note && { note }),
              ...(checkAfterSeconds !== undefined && { checkAfterSeconds }),
            };
          });
          return completedToolResult(name, { items: await store.add(items) }, { operation });
        }
        if (operation === "batch") {
          if (!Array.isArray(args.ops) || !args.ops.length || args.ops.length > limits.maxBatchAdd) {
            throw new WorkingContextError(
              "invalid_request",
              `operation "batch" requires a non-empty ops array (1..${limits.maxBatchAdd} entries with op: "add"|"update"|"done"|"drop")`,
            );
          }
          const parsedOps = args.ops.map((entry: unknown) => parseAgendaBatchOp(entry, limits));
          return completedToolResult(name, { items: await runAgendaBatch(store, parsedOps) }, { operation });
        }
        if (operation === "list") {
          const { status = "open", limit } = args;
          if (status !== "open" && status !== "active" && status !== "all") throw new WorkingContextError("invalid_request", "invalid list status");
          if (limit !== undefined && !isPositiveInteger(limit)) throw new WorkingContextError("invalid_request", "invalid list limit");
          const now = clock();
          const items = (await store.list({ status, ...(limit === undefined ? {} : { limit }) })).map(item => {
            const createdAge = formatAgendaRelativeAge(now, item.createdAt);
            const updatedAge = formatAgendaRelativeAge(now, item.updatedAt);
            const hasReminder = item.checkAfterAt !== undefined;
            const due = hasReminder ? now >= item.checkAfterAt! : undefined;
            const checkInSeconds = hasReminder && !due
              ? Math.ceil((item.checkAfterAt! - now) / 1_000)
              : undefined;
            return {
              ...item,
              ...(createdAge === undefined ? {} : { createdAge }),
              ...(updatedAge === undefined ? {} : { updatedAge }),
              ...(due === undefined ? {} : { due }),
              ...(checkInSeconds === undefined ? {} : { checkInSeconds }),
            };
          });
          return completedToolResult(name, { items }, { operation });
        }
        if ((operation === "done" || operation === "drop") && args.ids !== undefined) {
          if (id !== undefined) throw new WorkingContextError("invalid_request", "provide either id or ids, not both");
          if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > limits.maxBatchAdd) {
            throw new WorkingContextError("invalid_request", "invalid agenda batch size");
          }
          const ids = args.ids.map((entry: unknown) => {
            if (typeof entry !== "string" || !entry.trim()) throw new WorkingContextError("invalid_request", "id is required");
            return entry;
          });
          if (new Set(ids).size !== ids.length) throw new WorkingContextError("invalid_request", "duplicate agenda id in ids");
          assertAgendaFields(args, limits);
          const { note } = args;
          const batchOps: AgendaBatchOp[] = ids.map(itemId => ({ op: operation, id: itemId, ...(note && { note }) }));
          return completedToolResult(name, { items: await runAgendaBatch(store, batchOps) }, { operation });
        }
        if (typeof id !== "string" || !id.trim()) throw new WorkingContextError("invalid_request", "id is required");
        assertAgendaFields(args, limits);
        const { text, kind, horizon, note, checkAfterSeconds } = args;
        if (operation === "update") {
          const item = await store.update({
            id, ...(text && { text }), ...(kind && { kind }), ...(horizon && { horizon }), ...(note && { note }),
            ...(checkAfterSeconds !== undefined && { checkAfterSeconds }),
          });
          return completedToolResult(name, { item }, { operation });
        }
        if (operation === "done" || operation === "drop") {
          const item = await store.setStatus(id, operation === "done" ? "done" : "dropped", note === undefined ? {} : { note });
          return completedToolResult(name, { item }, { operation });
        }
        throw new WorkingContextError(
          "invalid_request",
          `unknown agenda operation "${operation}"; expected one of: add, update, done, drop, batch, list`,
        );
      } catch (error) {
        return toolFailure(error, { toolName: name, failureLabel: "agenda request failed", cancelledMessage: "agenda request cancelled" });
      }
    },
  }];
}

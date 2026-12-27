import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { renameWithRetry } from "@ludensagent/core/fs";
import { isNonNegativeInteger, isPositiveInteger, isRecord } from "@ludensagent/core/protocol/guards.ts";
import { WorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import {
  AGENDA_HORIZONS, AGENDA_KINDS, AGENDA_STATUSES, DEFAULT_AGENDA_LIMITS,
  type AgendaAddInput, type AgendaBatchOp, type AgendaBatchResult, type AgendaItem,
  type AgendaLimits, type AgendaPersistence, type AgendaRecord, type AgendaStore,
  type AgendaUpdateInput,
} from "@ludensagent/core/context-state/agenda-types.ts";

function invalid(message: string) {
  return new WorkingContextError("invalid_request", message);
}

const POSITIVE_AGENDA_LIMITS = [
  "maxOpenItems", "maxHistoryItems", "maxTextChars", "maxNoteChars", "maxBatchAdd", "maxCheckAfterSeconds",
] as const;

export function resolveAgendaLimits(options: Partial<AgendaLimits> = {}): AgendaLimits {
  for (const name of Object.keys(options)) {
    if (!(name in DEFAULT_AGENDA_LIMITS)) throw invalid(name + " must be a positive integer agenda limit");
  }
  const limits: AgendaLimits = { ...DEFAULT_AGENDA_LIMITS, ...options };
  for (const name of POSITIVE_AGENDA_LIMITS) {
    if (!isPositiveInteger(limits[name])) throw invalid(name + " must be a positive integer agenda limit");
  }
  if (options.minLaterReserve === undefined) {
    limits.minLaterReserve = Math.min(DEFAULT_AGENDA_LIMITS.minLaterReserve, Math.floor(limits.maxOpenItems / 3));
  }
  if (!isNonNegativeInteger(limits.minLaterReserve) || limits.minLaterReserve > limits.maxOpenItems) {
    throw invalid("minLaterReserve must be a non-negative integer within maxOpenItems");
  }
  return limits;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function assertAgendaFields(value: unknown, limits: AgendaLimits): asserts value is Partial<AgendaAddInput> {
  if (!isRecord(value)) throw invalid("agenda item must be an object");
  if (value.text !== undefined && (!hasText(value.text) || value.text.length > limits.maxTextChars)) {
    throw invalid(`text must be a non-empty string within maxTextChars (${limits.maxTextChars} characters)`);
  }
  if (value.note !== undefined && (!hasText(value.note) || value.note.length > limits.maxNoteChars)) {
    throw invalid("note must be a non-empty string within maxNoteChars");
  }
  if (value.kind !== undefined && !AGENDA_KINDS.some(kind => kind === value.kind)) throw invalid("invalid agenda kind");
  if (value.horizon !== undefined && !AGENDA_HORIZONS.some(horizon => horizon === value.horizon)) throw invalid("invalid agenda horizon");
  if (value.checkAfterSeconds !== undefined && (
    !isNonNegativeInteger(value.checkAfterSeconds) || value.checkAfterSeconds > limits.maxCheckAfterSeconds
  )) {
    throw invalid(`checkAfterSeconds must be an integer between 0 and ${limits.maxCheckAfterSeconds}`);
  }
}

function validStoredItem(item: unknown): item is AgendaItem {
  return isRecord(item) && typeof item.id === "string" && /^ag_[1-9]\d*$/.test(item.id) &&
    hasText(item.text) && AGENDA_KINDS.some(kind => kind === item.kind) &&
    AGENDA_HORIZONS.some(horizon => horizon === item.horizon) &&
    AGENDA_STATUSES.some(status => status === item.status) && isNonNegativeInteger(item.attempts) &&
    isNonNegativeInteger(item.createdAt) && isNonNegativeInteger(item.updatedAt) &&
    (item.workspaceId === undefined || hasText(item.workspaceId)) && (item.note === undefined || hasText(item.note)) &&
    (item.checkAfterAt === undefined || isPositiveInteger(item.checkAfterAt));
}

export function createInMemoryAgendaPersistence(): AgendaPersistence {
  let saved: AgendaRecord | null = null;
  return {
    async load() { return structuredClone(saved); },
    async save(record) { saved = structuredClone(record); },
  };
}

export function createFileAgendaPersistence({ filePath }: { filePath: string }): AgendaPersistence {
  return {
    async load() {
      const data = await fs.readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (data === null) return null;
      const record: unknown = JSON.parse(data);
      if (!isRecord(record) || !isNonNegativeInteger(record.lastId) || !Array.isArray(record.items) ||
        !record.items.every(validStoredItem) || new Set(record.items.map(item => item.id)).size !== record.items.length) {
        throw new Error("Invalid persisted agenda");
      }
      return { lastId: record.lastId, items: record.items };
    },
    async save(record) {
      await fs.mkdir(dirname(filePath), { recursive: true });
      const temp = filePath + ".tmp";
      await fs.writeFile(temp, JSON.stringify(record), "utf8");
      await renameWithRetry(fs, temp, filePath);
    },
  };
}

function keywords(text: string) {
  const tokens = new Set<string>();
  for (const run of text.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(run)) {
      const chars = [...run];
      chars.slice(1).forEach((char, i) => tokens.add(chars[i] + char));
    } else {
      tokens.add(run);
    }
  }
  return tokens;
}

function normalize(text: string) {
  return text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

function isLive(item: AgendaItem) {
  return item.status === "open" || item.status === "active";
}

function findItem(items: AgendaItem[], id: string) {
  const item = items.find(entry => entry.id === id);
  if (!item) throw invalid("unknown agenda item: " + id);
  return item;
}

function release(item: AgendaItem, now: number) {
  item.status = "open";
  delete item.workspaceId;
  item.updatedAt = now;
}

export function createAgendaStore(options: {
  persistence?: AgendaPersistence;
  limits?: Partial<AgendaLimits>;
  clock?: () => number;
} = {}): AgendaStore {
  const persistence = options.persistence ?? createInMemoryAgendaPersistence();
  const limits = resolveAgendaLimits(options.limits);
  const clock = options.clock ?? Date.now;
  let pending = Promise.resolve();
  const load = async (): Promise<AgendaRecord> => (await persistence.load()) ?? { items: [], lastId: 0 };

  function write<T>(mutate: (record: AgendaRecord, now: number) => T): Promise<T> {
    const result = pending.then(async () => {
      const record = structuredClone(await load());
      const now = clock();
      const value = mutate(record, now);
      const live = record.items.filter(isLive);
      const excess = live.length - limits.maxOpenItems;
      if (excess > 0) {
        const oldestFirst = (a: AgendaItem, b: AgendaItem) => a.createdAt - b.createdAt;
        const openLater = live.filter(item => item.status === "open" && item.horizon === "later").sort(oldestFirst);
        const openSoon = live.filter(item => item.status === "open" && item.horizon === "soon").sort(oldestFirst);
        let liveLaterCount = live.filter(item => item.horizon === "later").length;
        for (let remaining = excess; remaining > 0; remaining--) {
          const target = liveLaterCount > limits.minLaterReserve && openLater.length > 0
            ? openLater.shift()
            : openSoon.length > 0
              ? openSoon.shift()
              : openLater.shift();
          if (!target) break;
          if (target.horizon === "later") liveLaterCount--;
          target.status = "dropped";
          delete target.checkAfterAt;
          target.updatedAt = now;
        }
      }
      const overflow = record.items.length - limits.maxOpenItems - limits.maxHistoryItems;
      if (overflow > 0) {
        const oldest = record.items.filter(item => !isLive(item)).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, overflow);
        record.items = record.items.filter(item => !oldest.includes(item));
      }
      await persistence.save(record);
      return value;
    });
    pending = result.then(() => {}, () => {});
    return result;
  }

  function applyStatus(item: AgendaItem, status: AgendaItem["status"], items: AgendaItem[], now: number) {
    if (status === "active") {
      items.filter(other => other !== item && other.status === "active").forEach(other => release(other, now));
      delete item.checkAfterAt;
    } else {
      delete item.workspaceId;
      if (status === "done" || status === "dropped") {
        delete item.checkAfterAt;
      }
    }
    item.status = status;
    item.updatedAt = now;
  }

  const list: AgendaStore["list"] = async ({ status = "all", limit } = {}) => {
    await pending;
    if (limit !== undefined && !isPositiveInteger(limit)) throw invalid("limit must be a positive integer");
    if (status !== "all" && !AGENDA_STATUSES.includes(status)) throw invalid("invalid agenda status");
    const { items } = await load();
    const now = clock();
    const isDue = (item: AgendaItem) =>
      item.status === "open" && item.checkAfterAt !== undefined && now >= item.checkAfterAt;
    return items.filter(item => status === "all" || item.status === status).sort((a, b) =>
      Number(isDue(b)) - Number(isDue(a)) ||
      Number(b.horizon === "soon") - Number(a.horizon === "soon") ||
      b.updatedAt - a.updatedAt).slice(0, limit);
  };

  function addOne(record: AgendaRecord, input: AgendaAddInput, now: number): { item: AgendaItem; deduplicated: boolean } {
    assertAgendaFields(input, limits);
    if (input.text === undefined) throw invalid("text is required");
    if (input.checkAfterSeconds === 0) {
      throw invalid(`checkAfterSeconds must be between 1 and ${limits.maxCheckAfterSeconds} on add (use update with 0 to clear)`);
    }
    const text = normalize(input.text);
    const tokens = keywords(text);
    const existing = record.items.find(item => {
      if (!isLive(item)) return false;
      const other = normalize(item.text);
      if (other === text) return true;
      const otherTokens = keywords(other);
      const shared = [...tokens].filter(word => otherTokens.has(word)).length;
      return shared >= Math.max(3, Math.ceil(Math.min(tokens.size, otherTokens.size) * 0.8));
    });
    if (existing) {
      existing.updatedAt = now;
      if (existing.note === undefined && input.note !== undefined) existing.note = input.note;
      if (input.checkAfterSeconds !== undefined) {
        existing.checkAfterAt = now + input.checkAfterSeconds * 1_000;
      }
      return { item: existing, deduplicated: true };
    }
    const item: AgendaItem = {
      id: "ag_" + ++record.lastId, text: input.text, kind: input.kind ?? "goal",
      horizon: input.horizon ?? "later", status: "open", attempts: 0, createdAt: now, updatedAt: now,
      ...(input.note === undefined ? {} : { note: input.note }),
      ...(input.checkAfterSeconds === undefined ? {} : { checkAfterAt: now + input.checkAfterSeconds * 1_000 }),
    };
    record.items.push(item);
    return { item, deduplicated: false };
  }

  function updateOne(items: AgendaItem[], input: AgendaUpdateInput, now: number): AgendaItem {
    assertAgendaFields(input, limits);
    const item = findItem(items, input.id);
    const { text, note, kind, horizon, checkAfterSeconds } = input;
    if (
      text === undefined &&
      note === undefined &&
      kind === undefined &&
      horizon === undefined &&
      checkAfterSeconds === undefined
    ) throw invalid("update requires a change");
    if (text !== undefined) item.text = text;
    if (note !== undefined) item.note = note;
    if (kind !== undefined) item.kind = kind;
    if (horizon !== undefined) item.horizon = horizon;
    if (checkAfterSeconds !== undefined) {
      if (checkAfterSeconds === 0) delete item.checkAfterAt;
      else item.checkAfterAt = now + checkAfterSeconds * 1_000;
    }
    item.updatedAt = now;
    return item;
  }

  function setStatusOne(
    items: AgendaItem[],
    id: string,
    status: AgendaItem["status"],
    opts: { note?: string },
    now: number,
  ): AgendaItem {
    if (!AGENDA_STATUSES.includes(status)) throw invalid("invalid agenda status");
    assertAgendaFields(opts, limits);
    const item = findItem(items, id);
    applyStatus(item, status, items, now);
    if (opts.note !== undefined) item.note = opts.note;
    return item;
  }

  return {
    async add(inputs) {
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > limits.maxBatchAdd) throw invalid("invalid agenda batch size");
      const receipts = await write((record, now) => {
        record.lastId = Math.max(record.lastId, ...record.items.map(item => Number(item.id.slice(3))));
        return inputs.map(input => addOne(record, input, now));
      });
      return receipts.map(({ item, deduplicated }) => ({ ...item, deduplicated }));
    },
    update(input) {
      return write(({ items }, now) => updateOne(items, input, now));
    },
    setStatus(id, status, opts = {}) {
      return write(({ items }, now) => setStatusOne(items, id, status, opts, now));
    },
    async batch(ops: readonly AgendaBatchOp[]): Promise<AgendaBatchResult[]> {
      if (!Array.isArray(ops) || !ops.length || ops.length > limits.maxBatchAdd) throw invalid("invalid agenda batch size");
      const receipts = await write((record, now) => {
        record.lastId = Math.max(record.lastId, ...record.items.map(item => Number(item.id.slice(3))));
        return ops.map((entry): { item: AgendaItem; deduplicated?: boolean } => {
          if (entry.op === "add") return addOne(record, entry, now);
          if (entry.op === "update") return { item: updateOne(record.items, entry, now) };
          if (entry.op === "done" || entry.op === "drop") {
            return {
              item: setStatusOne(
                record.items,
                entry.id,
                entry.op === "done" ? "done" : "dropped",
                entry.note === undefined ? {} : { note: entry.note },
                now,
              ),
            };
          }
          throw invalid("unknown agenda batch op");
        });
      });
      return receipts.map(({ item, deduplicated }) =>
        deduplicated === undefined ? { ...item } : { ...item, deduplicated });
    },
    activateForWorkspace(id, workspaceId) {
      return write(({ items }, now) => {
        if (!hasText(workspaceId)) throw invalid("workspaceId is required");
        const item = findItem(items, id);
        applyStatus(item, "active", items, now);
        item.workspaceId = workspaceId;
        item.attempts++;
        return item;
      });
    },
    releaseWorkspace(workspaceId) {
      return write(({ items }, now) => {
        items.filter(item => item.status === "active" && item.workspaceId === workspaceId).forEach(item => release(item, now));
      });
    },
    list,
    async listOpen(limit) {
      const items = await list({ status: "open", ...(limit === undefined ? {} : { limit }) });
      return items.map(({ createdAt: _createdAt, ...summary }) => summary);
    },
    async get(id) {
      await pending;
      return (await load()).items.find(item => item.id === id) ?? null;
    },
  };
}

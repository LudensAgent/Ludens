import {
  appendJsonLines,
  readJsonLines,
  statOrNull,
  truncateTrailingPartial,
} from "@ludensagent/core/session/session-io.ts";
import type { SessionIo } from "@ludensagent/core/session/session-io.ts";
import type { createTranscriptRecords } from "@ludensagent/core/session/transcript-index.ts";
import type {
  ExecutionRef,
  MindRun,
  MindTurn,
  SessionId,
} from "@ludensagent/core/session/types.ts";

type Collections = {
  turns: Map<string, MindTurn>;
  runs: Map<string, MindRun>;
  executions: Map<string, ExecutionRef>;
  transcript: ReturnType<typeof createTranscriptRecords>;
};

type Fingerprint = {
  size: number;
  mtimeMs: number;
  ctimeMs: number | undefined;
};

type JsonlSnapshot<T> = {
  collection: T;
  lineCount: number;
  trailingPartial: boolean;
};

type CacheSlot<T> = {
  cached?: {
    snapshot: JsonlSnapshot<T>;
    fingerprint: Fingerprint;
  };
};

type SessionSlots = { [K in keyof Collections]: CacheSlot<Collections[K]> };

const MAX_CACHED_SESSIONS = 16;

export type SessionCache = ReturnType<typeof createSessionCache>;

export function createSessionCache(isOpen: () => boolean) {
  const sessions = new Map<SessionId, SessionSlots>();
  return {
    slots(sessionId: SessionId) {
      if (!isOpen()) return undefined;

      const slots = sessions.get(sessionId) ?? {
        turns: {},
        runs: {},
        executions: {},
        transcript: {},
      };
      sessions.delete(sessionId);
      sessions.set(sessionId, slots);
      if (sessions.size > MAX_CACHED_SESSIONS) {
        const [oldest] = sessions.keys();
        sessions.delete(oldest);
      }
      return slots;
    },
    clear() {
      sessions.clear();
    },
  };
}

export async function jsonlFingerprint(io: SessionIo, path: string) {
  const stat = await statOrNull(io, path);
  if (stat === null) return null;
  const { size, mtimeMs, ctimeMs } = stat;
  if (typeof size !== "number" || typeof mtimeMs !== "number") return undefined;
  return { size, mtimeMs, ctimeMs };
}

export function createJsonlCollection<K extends keyof Collections, Entry>(
  io: SessionIo,
  cache: SessionCache | undefined,
  options: {
    kind: K;
    path: (sessionId: SessionId) => string;
    corruptCode: "session_corrupt" | "transcript_corrupt";
    label: string;
    create: () => Collections[K];
    parse: (value: unknown, sessionId: SessionId, index: number) => Entry;
    add: (collection: Collections[K], entry: Entry) => void;
  }
) {
  type Collection = Collections[K];
  const read = async (
    sessionId: SessionId,
    path: string,
    slot: CacheSlot<Collection> | undefined
  ): Promise<JsonlSnapshot<Collection>> => {
    let current;
    if (slot) {
      current = await jsonlFingerprint(io, path).catch((error: unknown) => {
        delete slot.cached;
        throw error;
      });
      const cached = slot.cached;
      if (
        current && cached &&
        current.size === cached.fingerprint.size &&
        current.mtimeMs === cached.fingerprint.mtimeMs &&
        current.ctimeMs === cached.fingerprint.ctimeMs
      ) {
        return cached.snapshot;
      }
      delete slot.cached;
      if (current === null) return { collection: options.create(), lineCount: 0, trailingPartial: false };
    }

    const result = await readJsonLines(io, path, options.corruptCode, options.label);
    const collection = options.create();
    result.entries.forEach((raw, index) =>
      options.add(collection, options.parse(raw, sessionId, index))
    );
    const snapshot = {
      collection,
      lineCount: result.entries.length,
      trailingPartial: result.trailingPartial,
    };
    if (slot && current) {
      slot.cached = { snapshot, fingerprint: current };
    }
    return snapshot;
  };

  return {
    read(sessionId: SessionId) {
      return read(sessionId, options.path(sessionId), cache?.slots(sessionId)?.[options.kind]);
    },
    async append<Result>(
      sessionId: SessionId,
      prepare: (collection: Collection) => { records: readonly unknown[]; result: Result }
    ) {
      const path = options.path(sessionId);
      const slot = cache?.slots(sessionId)?.[options.kind];
      const repaired = await truncateTrailingPartial(io, path).catch((error: unknown) => {
        if (slot) delete slot.cached;
        throw error;
      });
      if (repaired && slot) delete slot.cached;

      const { collection, lineCount } = await read(sessionId, path, slot);
      const { records, result } = prepare(collection);
      const lines = await appendJsonLines(io, path, records).catch((error: unknown) => {
        if (slot) delete slot.cached;
        throw error;
      });
      if (slot) {
        delete slot.cached;
        // The append already succeeded. Cache bookkeeping cannot undo it.
        try {
          const current = await jsonlFingerprint(io, path);
          if (current) {
            const added = lines.map((line, index) =>
              options.parse(JSON.parse(line) as unknown, sessionId, lineCount + index)
            );
            added.forEach((entry) => options.add(collection, entry));
            slot.cached = {
              snapshot: {
                collection,
                lineCount: lineCount + lines.length,
                trailingPartial: false,
              },
              fingerprint: current,
            };
          }
        } catch {
          // An unreadable or invalid append is checked again on the next read.
          delete slot.cached;
        }
      }
      return result;
    },
  };
}

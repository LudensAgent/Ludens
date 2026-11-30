import {
  appendJsonLines,
  readJsonLines,
  statOrNull,
  truncateTrailingPartial,
} from "@ludens/core/session/session-io.ts";
import type { SessionIo } from "@ludens/core/session/session-io.ts";
import type {
  ExecutionRef,
  MindRun,
  MindTurn,
  SessionId,
  TranscriptEntry,
} from "@ludens/core/session/types.ts";

type Records = {
  turns: MindTurn;
  runs: MindRun;
  executions: ExecutionRef;
  transcript: TranscriptEntry;
};

type Fingerprint = {
  size: number;
  mtimeMs: number;
  ctimeMs: number | undefined;
};

type JsonlSnapshot<T> = {
  entries: readonly T[];
  trailingPartial: boolean;
};

type CacheSlot<T> = {
  cached?: {
    snapshot: JsonlSnapshot<T>;
    fingerprint: Fingerprint;
  };
};

type SessionSlots = { [K in keyof Records]: CacheSlot<Records[K]> };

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

async function fingerprint(io: SessionIo, path: string) {
  const stat = await statOrNull(io, path);
  if (stat === null) return null;
  const { size, mtimeMs, ctimeMs } = stat;
  if (typeof size !== "number" || typeof mtimeMs !== "number") return undefined;
  return { size, mtimeMs, ctimeMs };
}

export function createJsonlCollection<K extends keyof Records>(
  io: SessionIo,
  cache: SessionCache | undefined,
  options: {
    kind: K;
    path: (sessionId: SessionId) => string;
    corruptCode: "session_corrupt" | "transcript_corrupt";
    label: string;
    parse: (value: unknown, sessionId: SessionId, index: number) => Records[K];
    fold?: (entries: Records[K][]) => Records[K][];
  }
) {
  type Entry = Records[K];
  const read = async (
    sessionId: SessionId,
    path: string,
    slot: CacheSlot<Entry> | undefined
  ): Promise<JsonlSnapshot<Entry>> => {
    let current;
    if (slot) {
      current = await fingerprint(io, path).catch((error: unknown) => {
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
      if (current === null) return { entries: [], trailingPartial: false };
    }

    const result = await readJsonLines(io, path, options.corruptCode, options.label);
    const entries = result.entries.map((raw, index) => options.parse(raw, sessionId, index));
    const snapshot = {
      entries: options.fold ? options.fold(entries) : entries,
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
      prepare: (entries: readonly Entry[]) => { records: readonly unknown[]; result: Result }
    ) {
      const path = options.path(sessionId);
      const slot = cache?.slots(sessionId)?.[options.kind];
      const repaired = await truncateTrailingPartial(io, path).catch((error: unknown) => {
        if (slot) delete slot.cached;
        throw error;
      });
      if (repaired && slot) delete slot.cached;

      const { entries } = await read(sessionId, path, slot);
      const { records, result } = prepare(entries);
      const lines = await appendJsonLines(io, path, records).catch((error: unknown) => {
        if (slot) delete slot.cached;
        throw error;
      });
      if (slot) {
        delete slot.cached;
        // The append already succeeded. Cache bookkeeping cannot undo it.
        try {
          const current = await fingerprint(io, path);
          if (current) {
            const added = lines.map((line, index) =>
              options.parse(JSON.parse(line) as unknown, sessionId, entries.length + index)
            );
            const combined = [...entries, ...added];
            slot.cached = {
              snapshot: {
                entries: options.fold ? options.fold(combined) : combined,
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

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionIo } from "@ludensagent/core/session/session-io.ts";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/core/session/session-io.ts";
import { parseStoredMessage } from "@ludensagent/core/session/stored-message.ts";
import type { ActiveContextStore } from "@ludensagent/core/session/storage.ts";
import type {
  ActiveContextItem,
  ActiveContextSnapshot,
  DocumentReference,
  SessionId,
  TranscriptSequence,
} from "@ludensagent/core/session/types.ts";

function corrupt(message: string): SessionError {
  return new SessionError("session_corrupt", message);
}


function parseDocumentReference(
  raw: unknown,
  label: string
): DocumentReference {
  if (!isRecord(raw)) {
    throw corrupt(`${label} must be an object`);
  }
  if (!isNonEmptyString(raw.id)) {
    throw corrupt(`${label}.id must be a non-empty string`);
  }
  if (
    raw.source !== "skill" &&
    raw.source !== "knowledge" &&
    raw.source !== "file"
  ) {
    throw corrupt(`${label}.source is invalid`);
  }
  if (!isNonEmptyString(raw.documentId)) {
    throw corrupt(`${label}.documentId must be a non-empty string`);
  }
  if (!isNonEmptyString(raw.contentHash)) {
    throw corrupt(`${label}.contentHash must be a non-empty string`);
  }
  const optionalStrings = ["section", "version", "summary", "relevance"] as const;
  for (const field of optionalStrings) {
    if (raw[field] !== undefined && typeof raw[field] !== "string") {
      throw corrupt(`${label}.${field} must be a string`);
    }
  }
  return {
    id: raw.id,
    source: raw.source,
    documentId: raw.documentId,
    contentHash: raw.contentHash,
    ...(raw.section === undefined ? {} : { section: raw.section as string }),
    ...(raw.version === undefined ? {} : { version: raw.version as string }),
    ...(raw.summary === undefined ? {} : { summary: raw.summary as string }),
    ...(raw.relevance === undefined
      ? {}
      : { relevance: raw.relevance as string }),
  };
}

function parseItem(raw: unknown, label: string): ActiveContextItem {
  if (!isRecord(raw)) {
    throw corrupt(`${label} must be an object`);
  }
  if (!isRecord(raw.message)) {
    throw corrupt(`${label}.message must be an object`);
  }
  if (
    raw.transcriptSequence !== undefined &&
    !isNonNegativeInteger(raw.transcriptSequence)
  ) {
    throw corrupt(`${label}.transcriptSequence is invalid`);
  }

  let coversSequences: ActiveContextItem["coversSequences"];
  if (raw.coversSequences !== undefined) {
    if (!isRecord(raw.coversSequences)) {
      throw corrupt(`${label}.coversSequences must be an object`);
    }
    const { fromSequence, toSequence } = raw.coversSequences;
    if (
      !isNonNegativeInteger(fromSequence) ||
      !isNonNegativeInteger(toSequence)
    ) {
      throw corrupt(`${label}.coversSequences is invalid`);
    }
    coversSequences = { fromSequence, toSequence };
  }

  return {
    message: parseStoredMessage(raw.message, `${label}.message`),
    ...(raw.transcriptSequence === undefined
      ? {}
      : { transcriptSequence: raw.transcriptSequence as TranscriptSequence }),
    ...(coversSequences === undefined ? {} : { coversSequences }),
  };
}

export function parseActiveContextSnapshot(
  value: unknown
): ActiveContextSnapshot {
  if (!isRecord(value)) {
    throw corrupt("active context snapshot must be an object");
  }
  const raw = value;
  if (!isNonEmptyString(raw.sessionId)) {
    throw corrupt("active context sessionId must be a non-empty string");
  }
  if (!isNonNegativeInteger(raw.version)) {
    throw corrupt("active context version is invalid");
  }
  if (!isNonNegativeInteger(raw.transcriptAnchor)) {
    throw corrupt("active context transcriptAnchor is invalid");
  }
  if (!Array.isArray(raw.items)) {
    throw corrupt("active context items must be an array");
  }
  if (!Array.isArray(raw.documentRefs)) {
    throw corrupt("active context documentRefs must be an array");
  }
  const items = raw.items as unknown[];
  const documentRefs = raw.documentRefs as unknown[];
  if (!isNonNegativeInteger(raw.createdAt)) {
    throw corrupt("active context createdAt is invalid");
  }
  if (!isNonNegativeInteger(raw.updatedAt)) {
    throw corrupt("active context updatedAt is invalid");
  }
  for (const field of ["tokenCount", "budgetTokens"] as const) {
    if (raw[field] !== undefined && !isNonNegativeInteger(raw[field])) {
      throw corrupt(`active context ${field} is invalid`);
    }
  }
  if (raw.checkpointId !== undefined && !isNonEmptyString(raw.checkpointId)) {
    throw corrupt("active context checkpointId is invalid");
  }

  return {
    sessionId: raw.sessionId,
    version: raw.version,
    transcriptAnchor: raw.transcriptAnchor,
    items: items.map((item, index) =>
      parseItem(item, `active context items[${index}]`)
    ),
    documentRefs: documentRefs.map((ref, index) =>
      parseDocumentReference(ref, `active context documentRefs[${index}]`)
    ),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(raw.tokenCount === undefined
      ? {}
      : { tokenCount: raw.tokenCount as number }),
    ...(raw.budgetTokens === undefined
      ? {}
      : { budgetTokens: raw.budgetTokens as number }),
    ...(raw.checkpointId === undefined
      ? {}
      : { checkpointId: raw.checkpointId as string }),
  };
}

export function createFileActiveContextStore(
  io: SessionIo
): ActiveContextStore {
  return {
    async load(sessionId: SessionId) {
      const value = await readJsonFile(io, io.activeContextJson(sessionId), {
        missing: "null",
        corruptCode: "session_corrupt",
        label: "active-context.json",
      });
      if (value === null) {
        return null;
      }
      if (!isRecord(value)) {
        throw corrupt("active-context.json must be an object");
      }
      if (value.formatVersion !== 1) {
        throw corrupt(
          "active-context.json has an unsupported format version"
        );
      }
      if (!isRecord(value.snapshot)) {
        throw corrupt("active-context.json.snapshot must be an object");
      }
      const snapshot = parseActiveContextSnapshot(value.snapshot);
      if (snapshot.sessionId !== sessionId) {
        throw corrupt(
          "active-context.json sessionId does not match the session"
        );
      }
      return snapshot;
    },

    async save(snapshot: ActiveContextSnapshot) {
      await writeJsonAtomic(io, io.activeContextJson(snapshot.sessionId), {
        formatVersion: 1,
        snapshot,
      });
    },
  };
}

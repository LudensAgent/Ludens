import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
  isExecutionStatus,
  type ExecutionBinding,
  type ExecutionOrigin,
  type ExecutionStatus,
} from "@ludensagent/core/execution/types.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type {
  ResearchEvidenceReceipt,
  ResearchReportInput,
  ResearchRunStatus,
  ResearchUsageSummary,
} from "@ludensagent/core/subagents/types.ts";
import type { DocumentReference } from "@ludensagent/core/session/types.ts";

export interface ResearchArtifact {
  taskId: string;
  revision: number;
  savedAt: number;
  status: ResearchRunStatus;
  /** SHA-256 over the bounded artifact content (including this field excluded). */
  contentHash: string;
  report?: ResearchReportInput;
  evidence: readonly ResearchEvidenceReceipt[];
  references: readonly DocumentReference[];
  completeness: "complete" | "partial";
  truncated: boolean;
  omitted?: {
    conclusions: number;
    evidence: number;
    references: number;
    limitations: number;
  };
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  usage: ResearchUsageSummary;
  failure?: { code: string; message: string };
}

/**
 * Minimal persistent facts owned by the compute Port. P6 Journal remains the
 * authority for acceptance, notice delivery, and Ref projection.
 */
export interface ResearchExecutionRecord {
  taskId: string;
  fingerprint: string;
  origin: ExecutionOrigin;
  binding: ExecutionBinding;
  capability: string;
  acceptedAt: number;
  updatedAt: number;
  revision: number;
  status: ExecutionStatus;
  workerEpoch: string;
  specDigest: string;
  generation: number;
  grantDelegationId: string;
  grantAuthorizationVersion: string;
  profileProvider: string;
  profileModel: string;
  profileMode: string;
  budgetReservationId?: string;
  summary: string;
  cancelRequestedAt?: number;
  resultRef?: string;
  failure?: { code: string; message: string };
  artifact?: ResearchArtifact;
  usage?: ResearchUsageSummary;
  diagnostics?: readonly string[];
}

export interface ResearchArtifactStore {
  get(taskId: string): Promise<ResearchExecutionRecord | null>;
  put(record: ResearchExecutionRecord): Promise<void>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Reference in-memory store for tests and single-process composition. A file
 * backend can implement the same interface for restart recovery.
 */
export function createInMemoryResearchArtifactStore(): ResearchArtifactStore {
  const records = new Map<string, ResearchExecutionRecord>();
  return {
    async get(taskId) {
      const record = records.get(taskId);
      return record === undefined ? null : clone(record);
    },
    async put(record) {
      records.set(record.taskId, clone(record));
    },
  };
}

const ARTIFACT_FORMAT_VERSION = 1;
const RUN_STATUSES = new Set<ResearchRunStatus>([
  "completed",
  "failed",
  "cancelled",
  "timeout",
  "budget_exhausted",
] satisfies ResearchRunStatus[]);

function invalidRecord(reason: string): Error {
  return new Error(`research artifact record is invalid: ${reason}`);
}

function requireValid(condition: boolean, reason: string): void {
  if (!condition) {
    throw invalidRecord(reason);
  }
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
  );
}

function parseUsage(value: unknown): ResearchUsageSummary | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  if (
    !isNonNegativeInteger(value.usageReportedCalls) ||
    !isNonNegativeInteger(value.usageMissingCalls) ||
    !isNonNegativeInteger(value.unsettledCalls)
  ) {
    return undefined;
  }
  if (
    value.reportedInputTokens !== undefined &&
    !isNonNegativeInteger(value.reportedInputTokens)
  ) {
    return undefined;
  }
  if (
    value.reportedOutputTokens !== undefined &&
    !isNonNegativeInteger(value.reportedOutputTokens)
  ) {
    return undefined;
  }
  return {
    usageReportedCalls: value.usageReportedCalls,
    usageMissingCalls: value.usageMissingCalls,
    unsettledCalls: value.unsettledCalls,
    ...(value.reportedInputTokens === undefined
      ? {}
      : { reportedInputTokens: value.reportedInputTokens }),
    ...(value.reportedOutputTokens === undefined
      ? {}
      : { reportedOutputTokens: value.reportedOutputTokens }),
  };
}

function parseFailure(
  value: unknown,
  label: string
): { code: string; message: string } | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw invalidRecord(`${label} failure is invalid`);
  }
  const code = value.code;
  const message = value.message;
  if (!isNonEmptyString(code)) {
    throw invalidRecord(`${label} failure code is invalid`);
  }
  if (typeof message !== "string") {
    throw invalidRecord(`${label} failure message is invalid`);
  }
  return { code, message };
}

function parseArtifact(
  value: unknown,
  taskId: string
): ResearchArtifact | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    throw invalidRecord("artifact facts are invalid");
  }
  requireValid(value.taskId === taskId, "artifact task id does not match");
  requireValid(
    isNonNegativeInteger(value.revision),
    "artifact revision is invalid"
  );
  requireValid(
    isNonNegativeFiniteNumber(value.savedAt),
    "artifact savedAt is invalid"
  );
  requireValid(
    typeof value.status === "string",
    "artifact status is invalid"
  );
  requireValid(
    RUN_STATUSES.has(value.status as ResearchRunStatus),
    "artifact status is unsupported"
  );
  requireValid(
    isNonEmptyString(value.contentHash),
    "artifact content hash is invalid"
  );
  requireValid(
    Array.isArray(value.evidence),
    "artifact evidence is invalid"
  );
  requireValid(
    Array.isArray(value.references),
    "artifact references are invalid"
  );
  requireValid(
    value.completeness === "complete" || value.completeness === "partial",
    "artifact completeness is invalid"
  );
  requireValid(
    typeof value.truncated === "boolean",
    "artifact truncated flag is invalid"
  );
  requireValid(
    isNonNegativeInteger(value.modelCalls),
    "artifact model call count is invalid"
  );
  requireValid(
    isNonNegativeInteger(value.toolCalls),
    "artifact tool call count is invalid"
  );
  requireValid(
    isNonNegativeFiniteNumber(value.durationMs),
    "artifact duration is invalid"
  );
  if (parseUsage(value.usage) === undefined) {
    throw invalidRecord("artifact usage is invalid");
  }
  if (value.omitted !== undefined) {
    if (!isPlainObject(value.omitted)) {
      throw invalidRecord("artifact omission counts are invalid");
    }
    requireValid(
      isNonNegativeInteger(value.omitted.conclusions),
      "artifact omitted conclusions are invalid"
    );
    requireValid(
      isNonNegativeInteger(value.omitted.evidence),
      "artifact omitted evidence is invalid"
    );
    requireValid(
      isNonNegativeInteger(value.omitted.references),
      "artifact omitted references are invalid"
    );
    requireValid(
      isNonNegativeInteger(value.omitted.limitations),
      "artifact omitted limitations are invalid"
    );
  }
  parseFailure(value.failure, "artifact");
  if (value.report !== undefined) {
    if (!isPlainObject(value.report)) {
      throw invalidRecord("artifact report is invalid");
    }
    requireValid(
      typeof value.report.summary === "string",
      "artifact report summary is invalid"
    );
    const conclusions = value.report.conclusions;
    if (!Array.isArray(conclusions)) {
      throw invalidRecord("artifact report conclusions are invalid");
    }
    for (const conclusion of conclusions) {
      if (!isPlainObject(conclusion)) {
        throw invalidRecord("artifact conclusion is invalid");
      }
      requireValid(
        typeof conclusion.statement === "string",
        "artifact conclusion statement is invalid"
      );
      requireValid(
        conclusion.kind === "supported" ||
          conclusion.kind === "inference" ||
          conclusion.kind === "insufficient_evidence",
        "artifact conclusion kind is invalid"
      );
      requireValid(
        isStringArray(conclusion.evidenceIds),
        "artifact conclusion evidence is invalid"
      );
    }
    requireValid(
      isStringArray(value.report.limitations),
      "artifact report limitations are invalid"
    );
  }
  return value as unknown as ResearchArtifact;
}

function parseStoredRecord(
  value: unknown,
  expectedTaskId: string
): ResearchExecutionRecord {
  if (!isPlainObject(value) || value.taskId !== expectedTaskId) {
    throw invalidRecord("task id does not match its file");
  }
  if (!isPlainObject(value.origin)) {
    throw invalidRecord("origin is invalid");
  }
  requireValid(
    isNonEmptyString(value.origin.sessionId),
    "origin session id is invalid"
  );
  requireValid(
    isNonEmptyString(value.origin.turnId),
    "origin turn id is invalid"
  );
  requireValid(
    isNonEmptyString(value.origin.runId),
    "origin run id is invalid"
  );
  requireValid(
    isNonEmptyString(value.origin.toolCallId),
    "origin tool call id is invalid"
  );
  if (!isPlainObject(value.binding)) {
    throw invalidRecord("binding is invalid");
  }
  requireValid(
    isNonEmptyString(value.binding.portId),
    "binding port id is invalid"
  );
  requireValid(
    isNonEmptyString(value.binding.scopeId),
    "binding scope id is invalid"
  );
  requireValid(
    isNonEmptyString(value.fingerprint),
    "fingerprint is invalid"
  );
  requireValid(
    isNonEmptyString(value.capability),
    "capability is invalid"
  );
  requireValid(
    isNonEmptyString(value.workerEpoch),
    "worker epoch is invalid"
  );
  requireValid(
    isNonEmptyString(value.specDigest),
    "spec digest is invalid"
  );
  requireValid(
    isNonEmptyString(value.grantDelegationId),
    "grant delegation id is invalid"
  );
  requireValid(
    isNonEmptyString(value.grantAuthorizationVersion),
    "grant authorization version is invalid"
  );
  requireValid(
    isNonEmptyString(value.profileProvider),
    "profile provider is invalid"
  );
  requireValid(
    isNonEmptyString(value.profileModel),
    "profile model is invalid"
  );
  requireValid(
    isNonEmptyString(value.profileMode),
    "profile mode is invalid"
  );
  requireValid(
    typeof value.summary === "string",
    "summary is invalid"
  );
  requireValid(
    isExecutionStatus(value.status),
    "record status is invalid"
  );
  requireValid(
    isNonNegativeFiniteNumber(value.acceptedAt),
    "accepted timestamp is invalid"
  );
  requireValid(
    isNonNegativeFiniteNumber(value.updatedAt),
    "updated timestamp is invalid"
  );
  requireValid(
    isNonNegativeInteger(value.revision),
    "record revision is invalid"
  );
  requireValid(
    isNonNegativeInteger(value.generation),
    "record generation is invalid"
  );
  if (
    value.budgetReservationId !== undefined &&
    !isNonEmptyString(value.budgetReservationId)
  ) {
    throw invalidRecord("budget reservation id is invalid");
  }
  if (
    value.cancelRequestedAt !== undefined &&
    !isNonNegativeFiniteNumber(value.cancelRequestedAt)
  ) {
    throw invalidRecord("cancel timestamp is invalid");
  }
  if (
    value.resultRef !== undefined &&
    !isNonEmptyString(value.resultRef)
  ) {
    throw invalidRecord("result ref is invalid");
  }
  if (
    value.diagnostics !== undefined &&
    !isStringArray(value.diagnostics)
  ) {
    throw invalidRecord("diagnostics are invalid");
  }
  parseFailure(value.failure, "record");
  if (value.usage !== undefined && parseUsage(value.usage) === undefined) {
    throw invalidRecord("record usage is invalid");
  }
  parseArtifact(value.artifact, expectedTaskId);
  return value as unknown as ResearchExecutionRecord;
}

function fileNameFor(taskId: string): string {
  return `${encodeURIComponent(taskId)}.json`;
}

export interface FileResearchArtifactStoreOptions {
  dataDir: string;
}

/**
 * Durable artifact backend for restart recovery. Writes are atomic and reads
 * validate the stored envelope before exposing a record.
 */
export function createFileResearchArtifactStore(
  options: FileResearchArtifactStoreOptions
): ResearchArtifactStore {
  if (!isPlainObject(options) || !isNonEmptyString(options.dataDir)) {
    throw new TypeError(
      "file artifact store dataDir must be a non-empty string"
    );
  }
  const dataDir = options.dataDir;
  let prepared: Promise<void> | undefined;
  const ensureDir = async (): Promise<void> => {
    if (prepared === undefined) {
      prepared = mkdir(dataDir, { recursive: true }).then(() => undefined);
    }
    try {
      await prepared;
    } catch (error) {
      prepared = undefined;
      throw error;
    }
  };

  return {
    async get(taskId) {
      if (!isNonEmptyString(taskId)) {
        throw new TypeError("research taskId must be a non-empty string");
      }
      const name = fileNameFor(taskId);
      let raw: string;
      try {
        raw = await readFile(join(dataDir, name), "utf8");
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") {
          return null;
        }
        throw new Error(`research artifact file ${name} is unreadable`, {
          cause: error,
        });
      }
      try {
        const envelope = JSON.parse(raw) as unknown;
        if (
          !isPlainObject(envelope) ||
          envelope.formatVersion !== ARTIFACT_FORMAT_VERSION
        ) {
          throw invalidRecord("unsupported format version");
        }
        return parseStoredRecord(envelope.record, taskId);
      } catch (error) {
        throw new Error(`research artifact file ${name} is unreadable`, {
          cause: error,
        });
      }
    },

    async put(record) {
      if (!isPlainObject(record) || !isNonEmptyString(record.taskId)) {
        throw new TypeError("research record must have a task id");
      }
      const name = fileNameFor(record.taskId);
      const path = join(dataDir, name);
      const temporary = `${path}.tmp-${randomUUID()}`;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        await ensureDir();
        handle = await open(temporary, "w");
        await handle.writeFile(
          JSON.stringify({
            formatVersion: ARTIFACT_FORMAT_VERSION,
            record,
          }),
          "utf8"
        );
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporary, path);
      } catch (error) {
        if (handle !== undefined) {
          await handle.close().catch(() => undefined);
        }
        await unlink(temporary).catch(() => undefined);
        throw new Error(`research artifact file ${name} is not writable`, {
          cause: error,
        });
      }
    },
  };
}

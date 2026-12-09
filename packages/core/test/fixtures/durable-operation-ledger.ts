/**
 * Durable test Adapter ledger for L6.6-E recovery evidence.
 *
 * One file per operationId, written with a temporary file + fsync + rename.
 * It is the Adapter's own authority: it stores the request fingerprint,
 * implementation identity, environment identity, status, and result. It never
 * stores the Skill Registry, P6 execution state, or L4 material.
 */

import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";

import type {
  AdapterEffectDeclaration,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseImplementationIdentity,
} from "@ludensagent/execution";

export const OPERATION_LEDGER_FORMAT = "ludens.test.operation-ledger";
export const OPERATION_LEDGER_VERSION = 1;
export const EFFECT_LEDGER_FORMAT = "ludens.test.effect-ledger";
export const EFFECT_LEDGER_VERSION = 1;

export interface DurableEffectRecord {
  readonly format: typeof EFFECT_LEDGER_FORMAT;
  readonly version: typeof EFFECT_LEDGER_VERSION;
  readonly operationId: string;
  readonly reservationFingerprint: string;
  readonly identity: BaseImplementationIdentity;
  readonly reserved: readonly AdapterEffectDeclaration[];
  readonly consumed: readonly AdapterEffectDeclaration[];
  readonly outcome?: AdapterOperationStatus;
  readonly reserveCalls: number;
  readonly settleCalls: number;
  /** Actual first reservations (idempotent retries do not increment). */
  readonly appliedReservations: number;
  /** Actual first settlements (idempotent retries do not increment). */
  readonly appliedSettlements: number;
  readonly settled: boolean;
  readonly updatedAt: number;
}

export interface DurableOperationEntry {
  readonly format: typeof OPERATION_LEDGER_FORMAT;
  readonly version: typeof OPERATION_LEDGER_VERSION;
  readonly operationId: string;
  readonly requestFingerprint: string;
  readonly identity: BaseImplementationIdentity;
  readonly environmentAdapterId: string;
  readonly environmentRevision: string;
  readonly status: "dispatching" | AdapterOperationResult["status"];
  /** Invoke attempts, including idempotent repeats for the same id. */
  readonly invocations: number;
  /** Actual side-effect executions (never greater than one). */
  readonly executions: number;
  readonly executed: boolean;
  readonly inputs?: Readonly<Record<string, unknown>>;
  /** 1-based dispatch order inside the process that invoked the operation. */
  readonly invokeOrdinal?: number;
  /** Number of exact-id status lookups served for this operation. */
  readonly lookupCount?: number;
  readonly result?: AdapterOperationResult;
  readonly updatedAt: number;
}

export class OperationLedgerError extends Error {
  readonly code: "corrupt" | "unsupported_schema";

  constructor(code: "corrupt" | "unsupported_schema", message: string) {
    super(message);
    this.name = "OperationLedgerError";
    this.code = code;
  }
}

export interface DurableOperationLedger {
  readonly dir: string;
  read(operationId: string): Promise<DurableOperationEntry | null>;
  write(entry: DurableOperationEntry): Promise<void>;
  list(): Promise<DurableOperationEntry[]>;
  readEffect(operationId: string): Promise<DurableEffectRecord | null>;
  writeEffect(record: DurableEffectRecord): Promise<void>;
  listEffects(): Promise<DurableEffectRecord[]>;
}

const EFFECT_PREFIX = "effect-";

function fileName(operationId: string): string {
  return `${encodeURIComponent(operationId)}.json`;
}

function effectFileName(operationId: string): string {
  return `${EFFECT_PREFIX}${encodeURIComponent(operationId)}.json`;
}

function validateEntry(value: unknown): DurableOperationEntry {
  if (typeof value !== "object" || value === null) {
    throw new OperationLedgerError("corrupt", "ledger entry is not an object");
  }
  const entry = value as Partial<DurableOperationEntry>;
  if (entry.format !== OPERATION_LEDGER_FORMAT) {
    throw new OperationLedgerError(
      "unsupported_schema",
      "ledger format is unsupported",
    );
  }
  if (entry.version !== OPERATION_LEDGER_VERSION) {
    throw new OperationLedgerError(
      "unsupported_schema",
      "ledger version is unsupported",
    );
  }
  if (typeof entry.operationId !== "string" || entry.operationId.length === 0) {
    throw new OperationLedgerError("corrupt", "ledger operationId is invalid");
  }
  const identity = entry.identity;
  if (
    typeof entry.requestFingerprint !== "string" ||
    typeof entry.environmentAdapterId !== "string" ||
    typeof entry.environmentRevision !== "string" ||
    typeof entry.status !== "string" ||
    typeof entry.invocations !== "number" ||
    entry.invocations < 0 ||
    typeof entry.executions !== "number" ||
    entry.executions < 0 ||
    typeof entry.executed !== "boolean" ||
    typeof entry.updatedAt !== "number" ||
    typeof identity !== "object" ||
    identity === null ||
    typeof identity.registrationId !== "string" ||
    typeof identity.providerRegistrationRevision !== "string" ||
    typeof identity.bindingKey !== "string" ||
    typeof identity.implementationId !== "string" ||
    typeof identity.implementationVersion !== "string" ||
    (entry.inputs !== undefined &&
      (typeof entry.inputs !== "object" ||
        entry.inputs === null ||
        Array.isArray(entry.inputs))) ||
    (entry.invokeOrdinal !== undefined &&
      (typeof entry.invokeOrdinal !== "number" ||
        !Number.isInteger(entry.invokeOrdinal) ||
        entry.invokeOrdinal < 0)) ||
    (entry.lookupCount !== undefined &&
      (typeof entry.lookupCount !== "number" ||
        !Number.isInteger(entry.lookupCount) ||
        entry.lookupCount < 0))
  ) {
    throw new OperationLedgerError("corrupt", "ledger entry fields are invalid");
  }
  return entry as DurableOperationEntry;
}

function isEffectArray(value: unknown): value is AdapterEffectDeclaration[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { effectKey?: unknown }).effectKey === "string" &&
        typeof (item as { amount?: unknown }).amount === "number",
    )
  );
}

function validateEffect(value: unknown): DurableEffectRecord {
  if (typeof value !== "object" || value === null) {
    throw new OperationLedgerError("corrupt", "effect record is not an object");
  }
  const record = value as Partial<DurableEffectRecord>;
  if (record.format !== EFFECT_LEDGER_FORMAT) {
    throw new OperationLedgerError(
      "unsupported_schema",
      "effect record format is unsupported",
    );
  }
  if (record.version !== EFFECT_LEDGER_VERSION) {
    throw new OperationLedgerError(
      "unsupported_schema",
      "effect record version is unsupported",
    );
  }
  const identity = record.identity;
  if (
    typeof record.operationId !== "string" ||
    typeof record.reservationFingerprint !== "string" ||
    typeof record.reserveCalls !== "number" ||
    typeof record.settleCalls !== "number" ||
    typeof record.appliedReservations !== "number" ||
    typeof record.appliedSettlements !== "number" ||
    typeof record.settled !== "boolean" ||
    typeof record.updatedAt !== "number" ||
    !isEffectArray(record.reserved) ||
    !isEffectArray(record.consumed) ||
    (record.outcome !== undefined && typeof record.outcome !== "string") ||
    typeof identity !== "object" ||
    identity === null ||
    typeof identity.registrationId !== "string" ||
    typeof identity.providerRegistrationRevision !== "string" ||
    typeof identity.bindingKey !== "string" ||
    typeof identity.implementationId !== "string" ||
    typeof identity.implementationVersion !== "string"
  ) {
    throw new OperationLedgerError(
      "corrupt",
      "effect record fields are invalid",
    );
  }
  return record as DurableEffectRecord;
}

export function effectReservationFingerprint(input: {
  identity: BaseImplementationIdentity;
  effects: readonly AdapterEffectDeclaration[];
}): string {
  const canonical = JSON.stringify([
    input.identity.registrationId,
    input.identity.providerRegistrationRevision,
    input.identity.bindingKey,
    input.identity.implementationId,
    input.identity.implementationVersion,
    [...input.effects].sort((left, right) =>
      left.effectKey < right.effectKey
        ? -1
        : left.effectKey > right.effectKey
          ? 1
          : 0,
    ),
  ]);
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

export function operationFingerprint(input: {
  identity: BaseImplementationIdentity;
  inputs: Readonly<Record<string, unknown>>;
}): string {
  const canonical = JSON.stringify([
    input.identity.registrationId,
    input.identity.providerRegistrationRevision,
    input.identity.bindingKey,
    input.identity.implementationId,
    input.identity.implementationVersion,
    input.inputs,
  ]);
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

export function createFileOperationLedger(
  dir: string,
): DurableOperationLedger {
  let prepared: Promise<void> | undefined;
  const ensureDir = async (): Promise<void> => {
    if (prepared === undefined) {
      prepared = mkdir(dir, { recursive: true }).then(() => undefined);
    }
    await prepared;
  };

  return {
    dir,
    async read(operationId) {
      await ensureDir();
      try {
        const raw = await readFile(join(dir, fileName(operationId)), "utf8");
        return validateEntry(JSON.parse(raw) as unknown);
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "ENOENT"
        ) {
          return null;
        }
        if (error instanceof OperationLedgerError) {
          throw error;
        }
        throw new OperationLedgerError(
          "corrupt",
          `ledger entry ${operationId} is unreadable`,
        );
      }
    },
    async write(entry) {
      await ensureDir();
      const path = join(dir, fileName(entry.operationId));
      const temporary = `${path}.tmp`;
      const handle = await open(temporary, "w");
      try {
        await handle.writeFile(`${JSON.stringify(entry, null, 2)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
    },
    async readEffect(operationId) {
      await ensureDir();
      try {
        const raw = await readFile(
          join(dir, effectFileName(operationId)),
          "utf8",
        );
        return validateEffect(JSON.parse(raw) as unknown);
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "ENOENT"
        ) {
          return null;
        }
        if (error instanceof OperationLedgerError) {
          throw error;
        }
        throw new OperationLedgerError(
          "corrupt",
          `effect record ${operationId} is unreadable`,
        );
      }
    },
    async writeEffect(record) {
      await ensureDir();
      const path = join(dir, effectFileName(record.operationId));
      const temporary = `${path}.tmp`;
      const handle = await open(temporary, "w");
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, path);
    },
    async list() {
      await ensureDir();
      const names = await readdir(dir);
      const entries: DurableOperationEntry[] = [];
      for (const name of names) {
        if (!name.endsWith(".json") || name.startsWith(EFFECT_PREFIX)) {
          continue;
        }
        const operationId = decodeURIComponent(name.slice(0, -5));
        const entry = await this.read(operationId);
        if (entry !== null) {
          entries.push(entry);
        }
      }
      return entries;
    },
    async listEffects() {
      await ensureDir();
      const names = await readdir(dir);
      const records: DurableEffectRecord[] = [];
      for (const name of names) {
        if (
          !name.endsWith(".json") ||
          !name.startsWith(EFFECT_PREFIX)
        ) {
          continue;
        }
        const operationId = decodeURIComponent(
          name.slice(EFFECT_PREFIX.length, -5),
        );
        const record = await this.readEffect(operationId);
        if (record !== null) {
          records.push(record);
        }
      }
      return records;
    },
  };
}

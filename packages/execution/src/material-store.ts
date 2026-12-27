/**
 * L4 execution material store.
 *
 * The store is the authority for the fixed description, program state,
 * budget ledger, and execution report. P6 Journal remains the authority for
 * external handoff and Notice delivery. The two are linked by the stable
 * executionId; neither overwrites the other's facts.
 */

import { SEQUENCE_NAMESPACE } from "@ludensagent/capabilities/resolution/fixed-description";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import type {
  ExecutionMaterial,
  ExecutionMaterialStore,
  MaterialCreateResult,
} from "@ludensagent/execution/contracts";
import {
  EXECUTION_MATERIAL_FORMAT,
  EXECUTION_MATERIAL_SCHEMA_VERSION,
} from "@ludensagent/execution/contracts";
import { executionFailure } from "@ludensagent/execution/errors";

const MATERIAL_FORMAT_VERSION = 1;
const MAX_PENDING_PAGE = 100;
const MAX_CACHED_TERMINAL_MATERIALS = 512;
const MATERIAL_LOAD_BATCH = 32;
const DEFAULT_MATERIAL_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic L4 material identity. Both the trusted start handler and the
 * P6 ExecutionPort mapping compute the same reference from the origin-bound
 * idempotency key, so material is persisted before P6 dispatch without
 * mixing unstable values into the P6 request fingerprint.
 *
 * The hashed envelope is byte-identical to the canonical JSON object used by
 * earlier L6.4 builds (keys sorted, both values defined), so existing file
 * store records and P6 idempotency keys remain addressable.
 */
export function deriveMaterialRef(input: {
  readonly sessionId: string;
  readonly idempotencyKey: string;
}): string {
  return `mat_${sha256(
    `{"idempotencyKey":${JSON.stringify(input.idempotencyKey)},"sessionId":${JSON.stringify(input.sessionId)}}`,
  )}`;
}

export function resultRefFor(materialRef: string): string {
  return `execution:${materialRef}`;
}

function cloneMaterial(material: ExecutionMaterial): ExecutionMaterial {
  return structuredClone(material);
}

function sameMaterialIdentity(
  left: ExecutionMaterial | DurableMaterialEntry,
  right: ExecutionMaterial,
): boolean {
  return (
    left.materialRef === right.materialRef &&
    left.sessionId === right.sessionId &&
    left.descriptionFingerprint === right.descriptionFingerprint &&
    left.binding.portId === right.binding.portId &&
    left.binding.scopeId === right.binding.scopeId &&
    left.executionId === right.executionId
  );
}

function isTerminalMaterial(material: ExecutionMaterial): boolean {
  return (
    material.report.status === "completed" ||
    material.report.status === "failed" ||
    material.report.status === "cancelled"
  );
}

function shapeFailure(message: string): Error {
  return executionFailure("persistence_failure", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function assertNonEmptyString(value: unknown, path: string): void {
  if (!isNonEmptyString(value)) {
    throw shapeFailure(`${path} must be a non-empty string`);
  }
}

function assertStringArray(value: unknown, path: string): void {
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    throw shapeFailure(`${path} must be an array of strings`);
  }
}

function assertBindingShape(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be a binding object`);
  }
  assertNonEmptyString(value.portId, `${path}.portId`);
  assertNonEmptyString(value.scopeId, `${path}.scopeId`);
}

function assertRefShape(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be a SkillRef object`);
  }
  for (const field of [
    "namespace",
    "skillId",
    "version",
    "contentHash",
  ] as const) {
    assertNonEmptyString(value[field], `${path}.${field}`);
  }
}

function assertEnvironmentShape(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be an environment snapshot`);
  }
  assertNonEmptyString(value.adapterId, `${path}.adapterId`);
  assertNonEmptyString(
    value.environmentRevision,
    `${path}.environmentRevision`,
  );
  if (!isRecord(value.gameVersion)) {
    throw shapeFailure(`${path}.gameVersion must be an object`);
  }
  assertNonEmptyString(value.gameVersion.scheme, `${path}.gameVersion.scheme`);
  assertNonEmptyString(value.gameVersion.value, `${path}.gameVersion.value`);
}

function assertEffects(
  value: unknown,
  path: string,
): asserts value is readonly { effectKey: string; amount: number }[] {
  if (
    !Array.isArray(value) ||
    value.some(
      (entry) =>
        !isRecord(entry) ||
        !isNonEmptyString(entry.effectKey) ||
        typeof entry.amount !== "number" ||
        !Number.isFinite(entry.amount) ||
        entry.amount < 0,
    )
  ) {
    throw shapeFailure(`${path} must be effect declarations`);
  }
}

function assertDescriptionShape(
  value: unknown,
  path: string,
): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be a fixed description`);
  }
  if (value.format !== "ludens.fixed-execution") {
    throw shapeFailure(`${path}.format is unsupported`);
  }
  if (value.schemaVersion !== 1) {
    throw executionFailure(
      "unsupported_schema",
      `${path}.schemaVersion is unsupported`,
    );
  }
  assertNonEmptyString(value.fingerprint, `${path}.fingerprint`);
  assertNonEmptyString(
    value.closureFingerprint,
    `${path}.closureFingerprint`,
  );
  assertRefShape(value.root, `${path}.root`);
  if (!Array.isArray(value.nodes) || value.nodes.length === 0) {
    throw shapeFailure(`${path}.nodes must be a non-empty array`);
  }
  if (!Array.isArray(value.order)) {
    throw shapeFailure(`${path}.order must be an array`);
  }
  if (!isRecord(value.environment)) {
    throw shapeFailure(`${path}.environment must be an object`);
  }
  if (!isRecord(value.authorization)) {
    throw shapeFailure(`${path}.authorization must be an object`);
  }
  if (!isRecord(value.budget)) {
    throw shapeFailure(`${path}.budget must be an object`);
  }
  if (!isRecord(value.validator)) {
    throw shapeFailure(`${path}.validator must be an object`);
  }
}

const PROGRAM_PHASES = new Set([
  "admitted",
  "dispatching",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);

const REPORT_STATUSES = new Set([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);

const COMPLETENESS = new Set(["complete", "partial", "unknown"]);
const EFFECT_ENFORCEMENT = new Set(["none", "estimated", "strict"]);

function assertProgramShape(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be a program state`);
  }
  if (typeof value.phase !== "string" || !PROGRAM_PHASES.has(value.phase)) {
    throw shapeFailure(`${path}.phase is invalid`);
  }
  assertStringArray(value.programCounter, `${path}.programCounter`);
  if (!isRecord(value.calls)) {
    throw shapeFailure(`${path}.calls must be an object`);
  }
  if (typeof value.cancellationRequested !== "boolean") {
    throw shapeFailure(`${path}.cancellationRequested must be a boolean`);
  }
  if (value.completedLoopIterations !== undefined) {
    assertStringArray(
      value.completedLoopIterations,
      `${path}.completedLoopIterations`,
    );
  }
  if (value.trace !== undefined) {
    if (
      !Array.isArray(value.trace) ||
      value.trace.length > 512 ||
      value.trace.some(
        (entry) =>
          !isRecord(entry) ||
          !isNonEmptyString(entry.path) ||
          !isNonEmptyString(entry.node),
      )
    ) {
      throw shapeFailure(`${path}.trace must be bounded trace entries`);
    }
  }
  if (value.pendingOperation !== undefined) {
    const pending = value.pendingOperation;
    if (!isRecord(pending)) {
      throw shapeFailure(`${path}.pendingOperation must be an object`);
    }
    assertNonEmptyString(pending.path, `${path}.pendingOperation.path`);
    assertNonEmptyString(
      pending.operationId,
      `${path}.pendingOperation.operationId`,
    );
    if (pending.status !== "prepared" && pending.status !== "dispatching") {
      throw shapeFailure(`${path}.pendingOperation.status is invalid`);
    }
    if (!isRecord(pending.implementation)) {
      throw shapeFailure(
        `${path}.pendingOperation.implementation must be an object`,
      );
    }
    if (pending.callId !== undefined) {
      assertNonEmptyString(
        pending.callId,
        `${path}.pendingOperation.callId`,
      );
    }
    if (pending.ref !== undefined) {
      assertRefShape(pending.ref, `${path}.pendingOperation.ref`);
    }
  }
}

function assertBudgetShape(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be a budget state`);
  }
  for (const field of [
    "calls",
    "loopIterations",
    "maxDepthObserved",
  ] as const) {
    if (
      typeof value[field] !== "number" ||
      !Number.isInteger(value[field]) ||
      (value[field] as number) < 0
    ) {
      throw shapeFailure(`${path}.${field} must be a non-negative integer`);
    }
  }
  if (!isRecord(value.effects)) {
    throw shapeFailure(`${path}.effects must be an object`);
  }
  for (const [effectKey, entry] of Object.entries(value.effects)) {
    if (
      !isRecord(entry) ||
      typeof entry.reserved !== "number" ||
      typeof entry.consumed !== "number" ||
      !Number.isFinite(entry.reserved) ||
      !Number.isFinite(entry.consumed) ||
      entry.reserved < 0 ||
      entry.consumed < 0
    ) {
      throw shapeFailure(
        `${path}.effects.${effectKey} must contain non-negative totals`,
      );
    }
  }
}

function assertReportShape(value: unknown, path: string): void {
  if (!isRecord(value)) {
    throw shapeFailure(`${path} must be an execution report`);
  }
  assertNonEmptyString(value.materialRef, `${path}.materialRef`);
  assertRefShape(value.root, `${path}.root`);
  assertNonEmptyString(
    value.descriptionFingerprint,
    `${path}.descriptionFingerprint`,
  );
  assertNonEmptyString(
    value.interpreterVersion,
    `${path}.interpreterVersion`,
  );
  if (typeof value.startedAt !== "number") {
    throw shapeFailure(`${path}.startedAt must be a number`);
  }
  if (typeof value.status !== "string" || !REPORT_STATUSES.has(value.status)) {
    throw shapeFailure(`${path}.status is invalid`);
  }
  if (!Array.isArray(value.calls)) {
    throw shapeFailure(`${path}.calls must be an array`);
  }
  assertEffects(value.observedEffects, `${path}.observedEffects`);
  assertEffects(value.expectedEffects, `${path}.expectedEffects`);
  if (!Array.isArray(value.domainValidations)) {
    throw shapeFailure(`${path}.domainValidations must be an array`);
  }
  if (!isRecord(value.budgetRequested)) {
    throw shapeFailure(`${path}.budgetRequested must be an object`);
  }
  if (!isRecord(value.budgetGranted)) {
    throw shapeFailure(`${path}.budgetGranted must be an object`);
  }
  assertBudgetShape(value.budgetConsumed, `${path}.budgetConsumed`);
  if (!isRecord(value.validator)) {
    throw shapeFailure(`${path}.validator must be an object`);
  }
  assertNonEmptyString(
    value.validator.validatorId,
    `${path}.validator.validatorId`,
  );
  assertNonEmptyString(
    value.validator.validatorVersion,
    `${path}.validator.validatorVersion`,
  );
  if (
    typeof value.effectEnforcement !== "string" ||
    !EFFECT_ENFORCEMENT.has(value.effectEnforcement)
  ) {
    throw shapeFailure(`${path}.effectEnforcement is invalid`);
  }
  if (
    typeof value.completeness !== "string" ||
    !COMPLETENESS.has(value.completeness)
  ) {
    throw shapeFailure(`${path}.completeness is invalid`);
  }
  assertStringArray(value.evidenceRefs, `${path}.evidenceRefs`);
  assertStringArray(value.untriedPaths, `${path}.untriedPaths`);
  assertEnvironmentShape(value.environment, `${path}.environment`);
  assertBindingShape(value.binding, `${path}.binding`);
}

function assertMaterialShape(value: unknown): ExecutionMaterial {
  if (!isRecord(value)) {
    throw shapeFailure("execution material is not an object");
  }
  if (value.format !== EXECUTION_MATERIAL_FORMAT) {
    throw shapeFailure("execution material format is unsupported");
  }
  if (value.schemaVersion !== EXECUTION_MATERIAL_SCHEMA_VERSION) {
    throw executionFailure(
      "unsupported_schema",
      "execution material schema version is unsupported",
    );
  }
  assertNonEmptyString(value.materialRef, "material.materialRef");
  assertNonEmptyString(value.sessionId, "material.sessionId");
  assertNonEmptyString(
    value.descriptionFingerprint,
    "material.descriptionFingerprint",
  );
  for (const field of ["version", "createdAt", "updatedAt"] as const) {
    if (
      typeof value[field] !== "number" ||
      !Number.isInteger(value[field]) ||
      (value[field] as number) < 0
    ) {
      throw shapeFailure(`material.${field} must be a non-negative integer`);
    }
  }
  if (value.executionId !== null && !isNonEmptyString(value.executionId)) {
    throw shapeFailure("material.executionId must be null or a string");
  }
  if (value.origin !== null && !isRecord(value.origin)) {
    throw shapeFailure("material.origin must be null or an object");
  }
  assertDescriptionShape(value.description, "material.description");
  assertBindingShape(value.binding, "material.binding");
  assertEnvironmentShape(value.environment, "material.environment");
  assertProgramShape(value.program, "material.program");
  assertBudgetShape(value.budget, "material.budget");
  assertReportShape(value.report, "material.report");
  return value as unknown as ExecutionMaterial;
}

interface MaterialPersistence {
  load(visit: (material: ExecutionMaterial, fileName: string) => void): Promise<void>;
  loadOne(fileName: string, materialRef: string): Promise<ExecutionMaterial>;
  save(material: ExecutionMaterial): Promise<void>;
  remove(materialRef: string, fileName?: string): Promise<void>;
}

interface MaterialRetentionPolicy {
  readonly retentionMs?: number;
  readonly maxTerminalMaterials?: number;
  readonly pruneIntervalMs?: number;
  readonly clock?: () => number;
}

type DurableMaterialEntry = Pick<
  ExecutionMaterial,
  "materialRef" | "executionId" | "version" | "sessionId" | "descriptionFingerprint" |
  "createdAt" | "updatedAt" | "binding"
> & { fileName: string };

function createStoreWithPersistence(
  persistence?: MaterialPersistence,
  retention?: MaterialRetentionPolicy,
): ExecutionMaterialStore {
  const materials = new Map<string, ExecutionMaterial | DurableMaterialEntry>();
  const executionIdToMaterialId = new Map<string, string>();
  const pending = new Map<string, ExecutionMaterial>();
  const terminals = new Map<string, ExecutionMaterial>();
  const retentionMs = retention?.retentionMs ?? 0;
  const maxTerminalMaterials = retention?.maxTerminalMaterials ?? 0;
  const pruneIntervalMs = retention?.pruneIntervalMs ?? DEFAULT_MATERIAL_PRUNE_INTERVAL_MS;
  const clock = retention?.clock ?? Date.now;
  let lastPrunedAtMs: number | undefined;
  let loaded = persistence === undefined;
  let lifecycle: Promise<void> = Promise.resolve();

  const withLock = <T>(task: () => Promise<T>): Promise<T> => {
    const run = lifecycle.then(task, task);
    lifecycle = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const cacheTerminal = (material: ExecutionMaterial): void => {
    terminals.delete(material.materialRef);
    terminals.set(material.materialRef, material);
    if (terminals.size > MAX_CACHED_TERMINAL_MATERIALS) {
      terminals.delete(terminals.keys().next().value!);
    }
  };

  const remember = (material: ExecutionMaterial, fileName?: string): void => {
    // Detach index strings: a substring returned by JSON.parse can otherwise
    // keep the backing string of the entire durable envelope alive.
    const entry = persistence === undefined ? material : structuredClone({
      materialRef: material.materialRef,
      executionId: material.executionId,
      version: material.version,
      sessionId: material.sessionId,
      descriptionFingerprint: material.descriptionFingerprint,
      createdAt: material.createdAt,
      updatedAt: material.updatedAt,
      binding: { portId: material.binding.portId, scopeId: material.binding.scopeId },
      fileName: fileName ?? fileNameFor(material.materialRef),
    });
    materials.set(entry.materialRef, entry);
    if (entry.executionId !== null) {
      executionIdToMaterialId.set(entry.executionId, entry.materialRef);
    }
    if (isTerminalMaterial(material)) {
      pending.delete(entry.materialRef);
      if (persistence) cacheTerminal(material);
    } else {
      terminals.delete(entry.materialRef);
      pending.set(entry.materialRef, material);
    }
  };

  const materialFor = async (ref: string): Promise<ExecutionMaterial | undefined> => {
    const entry = materials.get(ref);
    if (!entry || "report" in entry) return entry;
    const active = pending.get(ref);
    if (active) return active;
    let material = terminals.get(ref);
    if (!material) {
      material = await persistence!.loadOne(entry.fileName, ref);
      if (!sameMaterialIdentity(entry, material) || entry.version !== material.version ||
          entry.createdAt !== material.createdAt || entry.updatedAt !== material.updatedAt ||
          !isTerminalMaterial(material)) {
        throw shapeFailure(`material record ${entry.fileName} no longer matches its indexed revision`);
      }
    }
    cacheTerminal(material);
    return material;
  };

  const ensureLoaded = async (): Promise<void> => {
    if (loaded) return;
    // Durable records created before this invariant existed must not leave
    // execution lookups ambiguous; fail closed instead of picking one.
    let conflict: Error | undefined;
    let count = 0;
    try {
      await persistence!.load((material, name) => {
        if (!conflict && material.executionId !== null) {
          const boundRef = executionIdToMaterialId.get(material.executionId);
          if (boundRef !== undefined) {
            conflict = executionFailure("persistence_failure", "execution id is already bound to another material", {
              details: { executionId: material.executionId, materialRefs: [boundRef, material.materialRef] },
            });
          }
        }
        remember(material, name);
        count++;
      });
      // Unreadable envelopes take precedence over duplicate bindings.
      if (conflict) throw conflict;
    } catch (error) {
      materials.clear();
      pending.clear();
      terminals.clear();
      executionIdToMaterialId.clear();
      throw error;
    }
    // Different filename encodings can restore the same material ref. As with
    // get(), its last durable record determines the surviving binding.
    if (materials.size < count) {
      for (const [id, ref] of executionIdToMaterialId) {
        if (materials.get(ref)!.executionId !== id) executionIdToMaterialId.delete(id);
      }
    }
    loaded = true;
    await pruneExpired(true);
  };

  const pruneExpired = async (force: boolean): Promise<void> => {
    if (
      persistence === undefined ||
      (retentionMs <= 0 && maxTerminalMaterials <= 0)
    ) {
      return;
    }
    const now = clock();
    const cutoffMs = retentionMs > 0 ? now - retentionMs : 0;
    if (!force && lastPrunedAtMs !== undefined && now - lastPrunedAtMs < pruneIntervalMs) {
      return;
    }
    lastPrunedAtMs = now;
    interface PrunableMaterial {
      readonly ref: string;
      readonly executionId: string | null;
      readonly updatedAt: number;
      readonly fileName?: string;
    }
    const toRemove: PrunableMaterial[] = [];
    const surviving: PrunableMaterial[] = [];
    for (const [ref, entry] of materials) {
      if (pending.has(ref)) continue;
      if ("report" in entry && !isTerminalMaterial(entry)) continue;
      const item: PrunableMaterial = {
        ref,
        executionId: entry.executionId,
        updatedAt: entry.updatedAt,
        ...("fileName" in entry ? { fileName: entry.fileName } : {}),
      };
      if (retentionMs > 0 && cutoffMs > 0 && entry.updatedAt < cutoffMs) {
        toRemove.push(item);
      } else {
        surviving.push(item);
      }
    }
    if (maxTerminalMaterials > 0 && surviving.length > maxTerminalMaterials) {
      surviving.sort(
        (left, right) =>
          left.updatedAt - right.updatedAt || left.ref.localeCompare(right.ref)
      );
      const overflow = surviving.length - maxTerminalMaterials;
      for (let i = 0; i < overflow; i += 1) {
        toRemove.push(surviving[i]!);
      }
    }
    for (const item of toRemove) {
      try {
        await persistence.remove(item.ref, item.fileName);
        materials.delete(item.ref);
        terminals.delete(item.ref);
        if (
          item.executionId !== null &&
          executionIdToMaterialId.get(item.executionId) === item.ref
        ) {
          executionIdToMaterialId.delete(item.executionId);
        }
      } catch {
        // Best-effort retention cleanup; keep entry indexed if disk removal fails.
      }
    }
  };

  const create = (
    input: ExecutionMaterial,
  ): Promise<MaterialCreateResult> =>
    withLock(async () => {
      await ensureLoaded();
      const material = assertMaterialShape(input);
      if (material.version !== 0) {
        throw executionFailure(
          "invalid_input",
          "new execution material must start at version 0",
        );
      }
      const existing = await materialFor(material.materialRef);
      if (existing !== undefined) {
        return sameMaterialIdentity(existing, material)
          ? { kind: "existing", material: cloneMaterial(existing) }
          : {
              kind: "conflict",
              reason:
                "material reference already exists for a different invocation",
              executionIds:
                existing.executionId === null ? [] : [existing.executionId],
            };
      }
      // create() is part of the store contract, not only the runtime path:
      // a recovered or directly composed material may already carry an
      // execution id, so it must uphold the same binding rule as update.
      if (
        material.executionId !== null &&
        executionIdToMaterialId.has(material.executionId)
      ) {
        return {
          kind: "conflict",
          reason: "execution id is already bound to another material",
          executionIds: [material.executionId],
        };
      }
      const stored = cloneMaterial(material);
      await persistence?.save(stored);
      remember(stored);
      if (isTerminalMaterial(stored)) {
        await pruneExpired(false);
      }
      return { kind: "created", material: cloneMaterial(stored) };
    });

  const get = (materialRef: string): Promise<ExecutionMaterial | null> =>
    withLock(async () => {
      await ensureLoaded();
      const material = await materialFor(materialRef);
      return material === undefined ? null : cloneMaterial(material);
    });

  const findByExecutionId = (
    executionId: string,
  ): Promise<ExecutionMaterial | null> =>
    withLock(async () => {
      await ensureLoaded();
      const ref = executionIdToMaterialId.get(executionId);
      const material = ref === undefined ? undefined : await materialFor(ref);
      return material === undefined ? null : cloneMaterial(material);
    });

  const update = (
    input: ExecutionMaterial,
    expectedVersion: number,
  ): Promise<void> =>
    withLock(async () => {
      await ensureLoaded();
      const material = assertMaterialShape(input);
      if (
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 0 ||
        material.version !== expectedVersion + 1
      ) {
        throw executionFailure(
          "invalid_input",
          "execution material version must advance by exactly one",
        );
      }
      const existing = materials.get(material.materialRef);
      if (existing === undefined) {
        throw executionFailure(
          "material_missing",
          `execution material ${material.materialRef} does not exist`,
        );
      }
      if (existing.version !== expectedVersion) {
        throw executionFailure(
          "material_conflict",
          `execution material ${material.materialRef} is at version ${existing.version}`,
        );
      }
      if (
        existing.executionId !== null &&
        material.executionId !== existing.executionId
      ) {
        throw executionFailure(
          "material_conflict",
          "execution id linkage is immutable once established",
        );
      }
      if (
        existing.sessionId !== material.sessionId ||
        existing.descriptionFingerprint !== material.descriptionFingerprint ||
        existing.createdAt !== material.createdAt ||
        existing.binding.portId !== material.binding.portId ||
        existing.binding.scopeId !== material.binding.scopeId
      ) {
        throw executionFailure(
          "material_conflict",
          "execution material identity fields are immutable",
        );
      }
      if (material.updatedAt < existing.updatedAt) {
        throw executionFailure(
          "invalid_input",
          "execution material updatedAt must not move backwards",
        );
      }
      if (
        existing.executionId === null &&
        material.executionId !== null &&
        executionIdToMaterialId.has(material.executionId)
      ) {
        throw executionFailure(
          "material_conflict",
          "execution id is already bound to another material",
          { details: { executionId: material.executionId } },
        );
      }
      const stored = cloneMaterial(material);
      await persistence?.save(stored);
      remember(stored);
      if (isTerminalMaterial(stored)) {
        await pruneExpired(false);
      }
    });

  const listPending = (limit: number): Promise<ExecutionMaterial[]> =>
    withLock(async () => {
      await ensureLoaded();
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_PENDING_PAGE
      ) {
        throw executionFailure(
          "invalid_input",
          `pending material limit must be between 1 and ${MAX_PENDING_PAGE}`,
        );
      }
      return [...pending.values()]
        .sort((left, right) => {
          if (left.createdAt !== right.createdAt) {
            return left.createdAt - right.createdAt;
          }
          return left.materialRef < right.materialRef ? -1 : 1;
        })
        .slice(0, limit)
        .map(cloneMaterial);
    });

  const remove = (materialRef: string): Promise<void> =>
    withLock(async () => {
      await ensureLoaded();
      await persistence?.remove(materialRef);
      const executionId = materials.get(materialRef)?.executionId;
      if (executionId != null) {
        executionIdToMaterialId.delete(executionId);
      }
      materials.delete(materialRef);
      pending.delete(materialRef);
      terminals.delete(materialRef);
    });

  return {
    create,
    get,
    findByExecutionId,
    update,
    listPending,
    delete: remove,
  };
}

export function createInMemoryExecutionMaterialStore(): ExecutionMaterialStore {
  return createStoreWithPersistence();
}

export interface FileExecutionMaterialStoreOptions {
  readonly dataDir: string;
  /** Maximum age of terminal material files to retain on disk; omitted or 0 disables age pruning. */
  readonly retentionMs?: number;
  /** Maximum count of terminal material files to retain on disk; omitted or 0 disables count pruning. */
  readonly maxTerminalMaterials?: number;
  /** Minimum interval between retention pruning sweeps. Defaults to 1 hour. */
  readonly pruneIntervalMs?: number;
  readonly clock?: () => number;
}

function fileNameFor(materialRef: string): string {
  return `${encodeURIComponent(materialRef)}.json`;
}

function materialRefFromFileName(fileName: string): string | null {
  if (!fileName.endsWith(".json")) {
    return null;
  }
  try {
    return decodeURIComponent(fileName.slice(0, -5));
  } catch {
    return null;
  }
}

/**
 * Durable material store. Writes use a temporary file, fsync, and rename so a
 * crash cannot leave a partially written material as authoritative.
 */
export function createFileExecutionMaterialStore(
  options: FileExecutionMaterialStoreOptions,
): ExecutionMaterialStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw executionFailure(
      "invalid_input",
      "file material store dataDir must be a non-empty string",
    );
  }
  const dataDir = options.dataDir;
  if (
    options.retentionMs !== undefined &&
    (typeof options.retentionMs !== "number" ||
      !Number.isFinite(options.retentionMs) ||
      options.retentionMs < 0)
  ) {
    throw executionFailure(
      "invalid_input",
      "file material store retentionMs must be a non-negative finite number",
    );
  }
  if (
    options.maxTerminalMaterials !== undefined &&
    (typeof options.maxTerminalMaterials !== "number" ||
      !Number.isFinite(options.maxTerminalMaterials) ||
      !Number.isInteger(options.maxTerminalMaterials) ||
      options.maxTerminalMaterials < 0)
  ) {
    throw executionFailure(
      "invalid_input",
      "file material store maxTerminalMaterials must be a non-negative integer",
    );
  }
  if (
    options.pruneIntervalMs !== undefined &&
    (typeof options.pruneIntervalMs !== "number" ||
      !Number.isFinite(options.pruneIntervalMs) ||
      options.pruneIntervalMs < 0)
  ) {
    throw executionFailure(
      "invalid_input",
      "file material store pruneIntervalMs must be a non-negative finite number",
    );
  }
  let prepared: Promise<void> | undefined;

  const ensureDir = async (): Promise<void> => {
    if (prepared === undefined) {
      prepared = mkdir(dataDir, { recursive: true }).then(
        () => undefined,
      );
    }
    try {
      await prepared;
    } catch (error) {
      prepared = undefined;
      throw executionFailure(
        "persistence_failure",
        "material store directory could not be created",
        { cause: error },
      );
    }
  };

  const loadOne = async (name: string, materialRef: string): Promise<ExecutionMaterial> => {
    try {
      const raw = await readFile(join(dataDir, name), "utf8");
      const envelope: unknown = JSON.parse(raw);
      if (!isRecord(envelope) || envelope.formatVersion !== MATERIAL_FORMAT_VERSION) {
        throw new Error("unsupported material record format");
      }
      const material = assertMaterialShape(envelope.material);
      if (material.materialRef !== materialRef) {
        throw new Error("material record reference does not match its file name");
      }
      return material;
    } catch (error) {
      throw executionFailure("persistence_failure", `material record ${name} is unreadable`, { cause: error });
    }
  };

  return createStoreWithPersistence({
    loadOne,
    async load(visit) {
      let names: string[];
      try {
        await ensureDir();
        names = await readdir(dataDir);
      } catch (error) {
        throw executionFailure(
          "persistence_failure",
          "material store directory is unreadable",
          { cause: error },
        );
      }
      for (let start = 0; start < names.length; start += MATERIAL_LOAD_BATCH) {
        const batch = names.slice(start, start + MATERIAL_LOAD_BATCH).flatMap((name) => {
          const ref = materialRefFromFileName(name);
          return ref === null ? [] : [{ name, ref }];
        });
        // Apply both successes and errors in readdir order, including aliases.
        const results = await Promise.allSettled(batch.map(({ name, ref }) => loadOne(name, ref)));
        for (const [i, result] of results.entries()) {
          if (result.status === "rejected") throw result.reason;
          visit(result.value, batch[i]!.name);
        }
      }
    },

    async save(material) {
      const path = join(dataDir, fileNameFor(material.materialRef));
      const temporary = `${path}.tmp-${randomUUID()}`;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        await ensureDir();
        handle = await open(temporary, "w");
        await handle.writeFile(
          JSON.stringify({
            formatVersion: MATERIAL_FORMAT_VERSION,
            material,
          }),
          "utf8",
        );
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporary, path);
      } catch (error) {
        // Close before removal (Windows cannot unlink an open handle).
        // Cleanup failures are secondary; the primary failure below already
        // carries the diagnostic for this save.
        if (handle !== undefined) {
          await Promise.allSettled([handle.close()]);
        }
        await Promise.allSettled([rm(temporary, { force: true })]);
        throw executionFailure(
          "persistence_failure",
          `material ${material.materialRef} could not be saved`,
          { cause: error, details: { materialRef: material.materialRef } },
        );
      }
    },

    async remove(materialRef, fileName) {
      try {
        await ensureDir();
        await rm(join(dataDir, fileName ?? fileNameFor(materialRef)), { force: true });
      } catch (error) {
        throw executionFailure(
          "persistence_failure",
          `material ${materialRef} could not be removed`,
          { cause: error, details: { materialRef } },
        );
      }
    },
  }, {
    ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
    ...(options.maxTerminalMaterials === undefined
      ? {}
      : { maxTerminalMaterials: options.maxTerminalMaterials }),
    ...(options.pruneIntervalMs === undefined ? {} : { pruneIntervalMs: options.pruneIntervalMs }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
}

/** Only a one-shot sequence exposes direct step outputs, never nested skill internals. */
export function sequenceSteps(material: ExecutionMaterial) {
  const { report, program } = material;
  if (report.root.namespace !== SEQUENCE_NAMESPACE) return undefined;
  return report.calls.filter((call) =>
    /^root\/steps\[\d+\](?:\/then)?$/.test(call.path),
  ).map((call) => {
    const result = program.calls[call.path];
    return {
      ...call,
      ...(result?.output === undefined ? {} : { output: result.output }),
      ...(result?.error === undefined ? {} : { error: result.error }),
      ...(result?.effectsKnown === undefined ? {} : { effectsKnown: result.effectsKnown }),
    };
  });
}

/** The report is the authoritative executable result artifact. */
export function serializeReport(material: ExecutionMaterial): string {
  const { report } = material;
  const steps = sequenceSteps(material);
  if (!steps) return JSON.stringify(report);
  const byPath = new Map(steps.map((step) => [step.path, step]));
  return JSON.stringify({
    ...report,
    calls: report.calls.map((call) => byPath.get(call.path) ?? call),
  });
}

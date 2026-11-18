/**
 * Durable controlled SkillAdapterPort for L6.6-E.
 *
 * It persists every operation in a file ledger before/after the side effect,
 * answers `getOperationStatus` from that ledger, and never invokes the same
 * operationId twice. Crash checkpoints are injected by the test writer; the
 * adapter itself is only test support.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import type {
  AdapterEffectDeclaration,
  AdapterEffectReserveReply,
  AdapterEffectReserveRequest,
  AdapterEffectSettleRequest,
  AdapterEnvironmentSnapshot,
  AdapterOperationLookup,
  AdapterOperationRequest,
  AdapterOperationResult,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  SkillAdapterPort,
} from "@ludens/execution";
import {
  EFFECT_LEDGER_FORMAT,
  EFFECT_LEDGER_VERSION,
  effectReservationFingerprint,
  operationFingerprint,
  type DurableEffectRecord,
  type DurableOperationEntry,
  type DurableOperationLedger,
} from "./durable-operation-ledger.ts";

export interface DurableAdapterOptions {
  readonly ledger: DurableOperationLedger;
  readonly environment: AdapterEnvironmentSnapshot;
  readonly binding?: { readonly portId: string; readonly scopeId: string };
  readonly identity: Omit<BaseImplementationIdentity, "registrationId">;
  readonly supportsStatusQuery?: boolean;
  readonly resultStatus?: "completed" | "unknown" | "failed";
  /** Simulates a disconnected Adapter during recovery. */
  readonly environmentError?: boolean;
  /** Keeps the operation in flight so cancellation can race the dispatch. */
  readonly slowMs?: number;
  /** Effect declarations for the controlled base implementation. */
  readonly effects?: readonly AdapterEffectDeclaration[];
  /** Effects actually consumed on a completed operation. */
  readonly consumedEffects?: readonly AdapterEffectDeclaration[];
  /** Called after a first, successful settlement. */
  readonly onSettled?: (operationId: string) => void;
  /** Called whenever the Adapter observes an operation id. */
  readonly onOperation?: (operationId: string) => void | Promise<void>;
  /**
   * Per-dispatch lookup script. Key is the 1-based dispatch ordinal; the
   * array is consumed by successive getOperationStatus calls for that
   * operation. The last entry repeats.
   */
  readonly lookupPlan?: Readonly<
    Record<
      string,
      ReadonlyArray<
        { readonly status: "unknown" } | {
          readonly status: "known";
          readonly effectsKnown: boolean;
          readonly wrongOperationId?: boolean;
        }
      >
    >
  >;
  readonly onCheckpoint?: (
    checkpoint: string,
    operationId: string,
  ) => void | Promise<void>;
  readonly clock?: () => number;
}

function canonicalEffects(
  effects: readonly AdapterEffectDeclaration[],
): string {
  return JSON.stringify(
    [...effects]
      .sort((left, right) =>
        left.effectKey < right.effectKey
          ? -1
          : left.effectKey > right.effectKey
            ? 1
            : 0,
      )
      .map((effect) => [effect.effectKey, effect.amount]),
  );
}

export interface DurableControlledAdapter {
  readonly port: SkillAdapterPort;
  readonly effectsDir: string;
  invokeCount(): Promise<number>;
  effectRecords(): Promise<DurableEffectRecord[]>;
}

export function createDurableControlledAdapter(
  options: DurableAdapterOptions,
): DurableControlledAdapter {
  const clock = options.clock ?? (() => 1_000);
  const binding = options.binding ?? {
    portId: "live-port",
    scopeId: "live-scope-1",
  };
  const effectsDir = join(options.ledger.dir, "effects");
  let prepared: Promise<void> | undefined;
  const ensureEffects = async (): Promise<void> => {
    if (prepared === undefined) {
      prepared = mkdir(effectsDir, { recursive: true }).then(() => undefined);
    }
    await prepared;
  };
  const checkpoint = async (
    name: string,
    operationId: string,
  ): Promise<void> => {
    await options.onCheckpoint?.(name, operationId);
  };

  let invokeOrdinalCounter = 0;

  const implementation = (identity: BaseImplementationIdentity): BaseSkillImplementation => ({
    identity,
    ...(options.effects === undefined
      ? {}
      : { declareEffects: () => [...options.effects!] }),
    async invoke(request: AdapterOperationRequest): Promise<AdapterOperationResult> {
      await options.onOperation?.(request.operationId);
      const fingerprint = operationFingerprint({
        identity: request.implementation,
        inputs: request.inputs,
      });
      const existing = await options.ledger.read(request.operationId);
      if (existing !== null) {
        if (
          existing.requestFingerprint !== fingerprint ||
          existing.identity.implementationId !==
            request.implementation.implementationId ||
          existing.identity.implementationVersion !==
            request.implementation.implementationVersion ||
          existing.identity.bindingKey !== request.implementation.bindingKey ||
          existing.environmentAdapterId !== options.environment.adapterId ||
          existing.environmentRevision !==
            options.environment.environmentRevision
        ) {
          throw new Error("operation ledger identity or request mismatch");
        }
        await options.ledger.write({
          ...existing,
          invocations: existing.invocations + 1,
          updatedAt: clock(),
        });
        if (existing.result !== undefined) {
          await checkpoint("after-result", request.operationId);
          return existing.result;
        }
        return {
          operationId: request.operationId,
          status: "unknown",
          summary: "the previous operation has no recorded result",
          observedAt: clock(),
          evidence: [],
          consumedEffects: [],
          effectsKnown: false,
        };
      }

      await checkpoint("before-invoke", request.operationId);
      invokeOrdinalCounter += 1;
      const dispatching: DurableOperationEntry = {
        format: "ludens.test.operation-ledger",
        version: 1,
        operationId: request.operationId,
        requestFingerprint: fingerprint,
        identity: request.implementation,
        environmentAdapterId: options.environment.adapterId,
        environmentRevision: options.environment.environmentRevision,
        status: "dispatching",
        invocations: 1,
        executions: 0,
        executed: false,
        inputs: { ...request.inputs },
        invokeOrdinal: invokeOrdinalCounter,
        lookupCount: 0,
        updatedAt: clock(),
      };
      await options.ledger.write(dispatching);
      await checkpoint("after-dispatch", request.operationId);

      const target =
        typeof request.inputs.target === "string" ? request.inputs.target : "";
      await ensureEffects();
      await appendFile(
        join(effectsDir, `${encodeURIComponent(request.operationId)}.json`),
        `${JSON.stringify({ operationId: request.operationId, target })}\n`,
        "utf8",
      );
      await options.ledger.write({
        ...dispatching,
        executions: 1,
        executed: true,
        updatedAt: clock(),
      });
      await checkpoint("after-execute", request.operationId);
      if (options.slowMs !== undefined) {
        // Deliberately ignore the abort signal: the Adapter cannot confirm
        // the stop, so a cancellation request must not be reported as
        // confirmed.
        await new Promise((resolve) => setTimeout(resolve, options.slowMs));
      }

      const status = options.resultStatus ?? "completed";
      const result: AdapterOperationResult = {
        operationId: request.operationId,
        status,
        summary:
          status === "completed"
            ? `observed ${target}`
            : status === "unknown"
              ? "the adapter cannot confirm the effect boundary"
              : "the adapter failed the operation",
        observedAt: clock(),
        evidence: [
          {
            ref: `evidence:${request.operationId}:observed`,
            kind: "observation",
            observedAt: clock(),
          },
        ],
        consumedEffects:
          status === "completed"
            ? [...(options.consumedEffects ?? options.effects ?? [])]
            : [],
        effectsKnown: status !== "unknown",
        ...(status === "completed" ? { output: { result: target } } : {}),
      };
      await options.ledger.write({
        ...dispatching,
        status,
        executions: 1,
        executed: true,
        result,
        updatedAt: clock(),
      });
      await checkpoint(`after-result#${dispatching.invokeOrdinal}`, request.operationId);
      await checkpoint("after-result", request.operationId);
      return result;
    },
  });

  const port: SkillAdapterPort = {
    binding,
    async getEnvironment() {
      if (options.environmentError === true) {
        throw new Error("the Adapter connection is not available");
      }
      return options.environment;
    },
    async getBaseImplementation(identity) {
      if (
        identity.implementationId !== options.identity.implementationId ||
        identity.implementationVersion !==
          options.identity.implementationVersion ||
        identity.bindingKey !== options.identity.bindingKey
      ) {
        return null;
      }
      return implementation(identity);
    },
    ...(options.effects === undefined
      ? {}
      : {
          async reserveEffect(
            request: AdapterEffectReserveRequest,
          ): Promise<AdapterEffectReserveReply> {
            await options.onOperation?.(request.operationId);
            const fingerprint = effectReservationFingerprint({
              identity: request.implementation,
              effects: request.effects,
            });
            const existing = await options.ledger.readEffect(
              request.operationId,
            );
            const base: DurableEffectRecord =
              existing ?? {
                format: EFFECT_LEDGER_FORMAT,
                version: EFFECT_LEDGER_VERSION,
                operationId: request.operationId,
                reservationFingerprint: fingerprint,
                identity: request.implementation,
                reserved: [...request.effects],
                consumed: [],
                reserveCalls: 0,
                settleCalls: 0,
                appliedReservations: 0,
                appliedSettlements: 0,
                settled: false,
                updatedAt: clock(),
              };
            const next: DurableEffectRecord = {
              ...base,
              reserveCalls: base.reserveCalls + 1,
              appliedReservations:
                existing === null
                  ? base.appliedReservations + 1
                  : base.appliedReservations,
              updatedAt: clock(),
            };
            await options.ledger.writeEffect(next);
            if (existing === null) {
              await checkpoint("after-effect-reserve", request.operationId);
            }
            if (
              existing !== null &&
              existing.reservationFingerprint !== fingerprint
            ) {
              throw new Error(
                "effect reservation conflicts with the recorded request",
              );
            }
            return { kind: "reserved" };
          },
          async settleEffect(
            request: AdapterEffectSettleRequest,
          ): Promise<void> {
            const existing = await options.ledger.readEffect(
              request.operationId,
            );
            if (existing === null) {
              throw new Error("effect settlement without a reservation");
            }
            if (
              canonicalEffects(existing.reserved) !==
              canonicalEffects(request.reserved)
            ) {
              await options.ledger.writeEffect({
                ...existing,
                settleCalls: existing.settleCalls + 1,
                updatedAt: clock(),
              });
              throw new Error(
                "effect settlement reservation mismatch",
              );
            }
            const conflicting =
              existing.settled &&
              (existing.outcome !== request.outcome ||
                canonicalEffects(existing.consumed) !==
                  canonicalEffects(request.consumed));
            if (conflicting) {
              await options.ledger.writeEffect({
                ...existing,
                settleCalls: existing.settleCalls + 1,
                updatedAt: clock(),
              });
              throw new Error(
                "effect settlement conflicts with the recorded settlement",
              );
            }
            if (!existing.settled && request.outcome === "unknown") {
              await options.ledger.writeEffect({
                ...existing,
                settleCalls: existing.settleCalls + 1,
                updatedAt: clock(),
              });
              throw new Error("unknown outcome cannot settle effects");
            }
            if (existing.settled) {
              await options.ledger.writeEffect({
                ...existing,
                settleCalls: existing.settleCalls + 1,
                updatedAt: clock(),
              });
              return;
            }
            await options.ledger.writeEffect({
              ...existing,
              consumed: [...request.consumed],
              outcome: request.outcome,
              settled: true,
              settleCalls: existing.settleCalls + 1,
              appliedSettlements: existing.appliedSettlements + 1,
              updatedAt: clock(),
            });
            options.onSettled?.(request.operationId);
          },
        }),
    ...(options.supportsStatusQuery === false
      ? {}
      : {
          async getOperationStatus(
            operationId: string,
          ): Promise<AdapterOperationLookup> {
            const entry = await options.ledger.read(operationId);
            if (entry === null) {
              return {
                status: "unknown",
                reason: "operation is not in the ledger",
              };
            }
            const lookups = entry.lookupCount ?? 0;
            const plan =
              entry.invokeOrdinal === undefined
                ? undefined
                : options.lookupPlan?.[String(entry.invokeOrdinal)];
            const step =
              plan === undefined
                ? undefined
                : plan[Math.min(lookups, plan.length - 1)];
            await options.ledger.write({
              ...entry,
              lookupCount: lookups + 1,
              updatedAt: clock(),
            });
            if (step?.status === "unknown") {
              return {
                status: "unknown",
                reason: "the adapter cannot confirm the lookup yet",
              };
            }
            if (entry.result === undefined) {
              return {
                status: "unknown",
                reason: "operation has no recorded result",
              };
            }
            return {
              status: "known",
              result:
                step?.status === "known"
                  ? {
                      ...entry.result,
                      operationId: step.wrongOperationId
                        ? "op_wrong_identity"
                        : entry.result.operationId,
                      effectsKnown: step.effectsKnown,
                    }
                  : entry.result,
            };
          },
        }),
  };

  return {
    port,
    effectsDir,
    async invokeCount() {
      const entries = await options.ledger.list();
      return entries.reduce((sum, entry) => sum + entry.executions, 0);
    },
    effectRecords() {
      return options.ledger.listEffects();
    },
  };
}

import type { MessagePort } from "node:worker_threads";

import {
  DomainProviderError,
  type ProviderHealth,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldModelCallContext,
  WorldModelProvider,
} from "@ludensagent/cognitive-resources/world";
import type { WorkerSqliteWorldModelProviderOptions } from "@ludensagent/cognitive-resources/world/sqlite/worker-provider";

type WorldMethod = Exclude<keyof WorldModelProvider, "identity" | "health" | "close">;

export type WorldCall = {
  [Method in WorldMethod]: {
    readonly method: Method;
    readonly input: Parameters<WorldModelProvider[Method]>[0];
  };
}[WorldMethod];

export type WorldOperation = WorldCall | { readonly method: "health" } | { readonly method: "close" };

type WorldResults = {
  [Method in WorldMethod]: Awaited<ReturnType<WorldModelProvider[Method]>>;
} & { health: ProviderHealth; close: void };

export type WorldResult<Operation extends WorldOperation> = WorldResults[Operation["method"]];

export interface WorldWorkerRequest {
  readonly id: number;
  readonly operation: WorldOperation;
  readonly context?: Omit<WorldModelCallContext, "signal">;
  readonly cancellation?: Int32Array<SharedArrayBuffer>;
}

type WorldWorkerError =
  | {
      readonly kind: "domain";
      readonly code: DomainProviderError["code"];
      readonly message: string;
      readonly retryable: boolean;
      readonly details?: DomainProviderError["details"];
    }
  | { readonly kind: "error"; readonly name: string; readonly message: string };

export type WorldWorkerResponse =
  | { readonly type: "result"; readonly id: number; readonly value: WorldResult<WorldOperation> }
  | { readonly type: "error"; readonly id: number; readonly error: WorldWorkerError }
  | { readonly type: "startupError"; readonly error: WorldWorkerError }
  | { readonly type: "clockRequest" };

export interface WorldWorkerData {
  readonly options: Omit<WorkerSqliteWorldModelProviderOptions, "clock">;
  readonly clock?: {
    readonly port: MessagePort;
    readonly ready: Int32Array<SharedArrayBuffer>;
  };
}

export type WorldWorkerClockResult =
  | { readonly type: "time"; readonly time: number }
  | { readonly type: "error"; readonly error: WorldWorkerError };

export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { name?: unknown }).name === "AbortError";
}

export function serializeError(error: unknown): WorldWorkerError {
  if (error instanceof DomainProviderError) {
    return {
      kind: "domain",
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      details: error.details,
    };
  }
  return error instanceof Error
    ? { kind: "error", name: error.name, message: error.message }
    : { kind: "error", name: "Error", message: String(error) };
}

export function deserializeError(error: WorldWorkerError): Error {
  if (error.kind === "domain") {
    return new DomainProviderError(error.code, error.message, {
      retryable: error.retryable,
      details: error.details,
    });
  }
  if (error.name === "AbortError") {
    return new DOMException(error.message, "AbortError");
  }
  const result = new Error(error.message);
  result.name = error.name;
  return result;
}

// The caller and worker arbitrate cancellation at the SQLite commit boundary.
export const REQUEST_PENDING = 0;
export const REQUEST_CANCELLED = 1;
export const REQUEST_COMMITTING = 2;

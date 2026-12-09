import type { DatabaseSync } from "node:sqlite";
import type { MessagePort } from "node:worker_threads";

import {
  DomainProviderError,
  type DomainCallContext,
  type DomainProvider,
} from "@ludensagent/cognitive-resources/contracts";

// Shared SQLite transport. Only the provider-specific entry points know the operations or options.
export type Method<P extends DomainProvider> = Exclude<keyof P, keyof DomainProvider> & string;
type Operation<P, K extends keyof P> = Extract<P[K], (...args: never[]) => Promise<unknown>>;
export type Inputs<P, K extends keyof P> = Parameters<Operation<P, K>> extends [...infer A, DomainCallContext] ? Readonly<A> : never;
export type Result<P, K extends keyof P> = Awaited<ReturnType<Operation<P, K>>>;
export type ProviderCall<P extends DomainProvider> = {
  [K in Method<P>]: { readonly method: K; readonly args: Inputs<P, K> };
}[Method<P>];

export interface SqliteWorkerOptions {
  readonly filePath: string;
  readonly providerId?: string;
  /** Interval for passive WAL checkpoints on the worker's write connection. Defaults to 5 seconds. */
  readonly checkpointIntervalMs?: number;
}

export interface SqliteWorkerHooks {
  configure(db: DatabaseSync): void;
  beforeCommit(): void;
}

export const REQUEST_PENDING = 0;
export const REQUEST_CANCELLED = 1;
export const REQUEST_COMMITTING = 2;

export interface SqliteWorkerData {
  readonly options: SqliteWorkerOptions;
  readonly clock?: { port: MessagePort; ready: Int32Array<SharedArrayBuffer> };
}

export interface SqliteWorkerRequest {
  readonly id: number;
  readonly method: string;
  readonly args: readonly unknown[];
  readonly context?: DomainCallContext;
  readonly cancellation?: Int32Array<SharedArrayBuffer>;
}

type WireError =
  | {
      kind: "domain";
      message: string;
      code: DomainProviderError["code"];
      retryable: boolean;
      details?: DomainProviderError["details"];
      cause?: WireError;
    }
  | { kind: "error"; error: Error; name: string; properties: object }
  | { kind: "value"; value: unknown };

export function serializeError(error: unknown): WireError {
  if (error instanceof DomainProviderError) {
    return {
      kind: "domain",
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      details: error.details,
      cause: error.cause === undefined ? undefined : serializeError(error.cause),
    };
  }
  return error instanceof Error
    ? { kind: "error", error, name: error.name, properties: { ...error } }
    : { kind: "value", value: error };
}

export function deserializeError(error: WireError): unknown {
  if (error.kind === "domain") {
    return new DomainProviderError(error.code, error.message, {
      retryable: error.retryable,
      details: error.details,
      cause: error.cause === undefined ? undefined : deserializeError(error.cause),
    });
  }
  if (error.kind === "value") return error.value;
  const native = Object.assign(error.error, error.properties);
  if (native.name !== error.name) native.name = error.name;
  return native;
}

export type Reply = { ok: true; value: unknown } | { ok: false; error: WireError };
export type WorkerMessage =
  | { type: "reply"; id: number; reply: Reply }
  | { type: "clock" };

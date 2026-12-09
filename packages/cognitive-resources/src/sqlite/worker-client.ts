import { MessageChannel, Worker } from "node:worker_threads";

import {
  DomainProviderError,
  type DomainCallContext,
  type DomainProvider,
  type ProviderHealth,
} from "@ludensagent/cognitive-resources/contracts";
import {
  REQUEST_CANCELLED,
  REQUEST_PENDING,
  deserializeError,
  serializeError,
  type Inputs,
  type Method,
  type Reply,
  type Result,
  type SqliteWorkerData,
  type SqliteWorkerOptions,
  type SqliteWorkerRequest,
  type WorkerMessage,
} from "./worker-protocol.ts";

export async function openSqliteWorker<P extends DomainProvider>(
  url: URL,
  domain: P["identity"]["domain"],
  options: SqliteWorkerOptions,
  clock?: () => number,
) {
  const channel = clock && {
    ports: new MessageChannel(),
    ready: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
  };
  const worker = new Worker(url, {
    workerData: {
      options,
      clock: channel && { port: channel.ports.port2, ready: channel.ready },
    } satisfies SqliteWorkerData,
    transferList: channel ? [channel.ports.port2] : [],
  });
  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: unknown): void;
    cleanup?(): void;
  }>();
  const preparing = new Set<Promise<unknown>>();
  let nextId = 0;
  let failure: DomainProviderError | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  let closeSent = false;
  const identity = new Promise<P["identity"]>((resolve, reject) => {
    pending.set(0, { resolve: (value) => resolve(value as P["identity"]), reject });
  });

  function fail(cause: unknown) {
    failure ??= new DomainProviderError("provider_unavailable", `${domain} SQLite worker failed`, {
      retryable: true, cause,
    });
    for (const entry of pending.values()) {
      entry.cleanup?.();
      entry.reject(failure);
    }
    pending.clear();
  }
  const exited = new Promise<void>((resolve) => worker.once("exit", (code) => {
    if (!closeSent || pending.size > 0) fail(new Error(`worker exited (${code})`));
    closed = true;
    channel?.ports.port1.close();
    resolve();
  }));
  worker.on("error", fail);
  worker.on("message", (message: WorkerMessage) => {
    if (message.type === "clock") {
      if (!channel || !clock) return;
      try {
        channel.ports.port1.postMessage({ ok: true, value: clock() } satisfies Reply);
      } catch (error) {
        try {
          channel.ports.port1.postMessage({ ok: false, error: serializeError(error) } satisfies Reply);
        } catch {
          channel.ports.port1.postMessage({
            ok: false,
            error: serializeError(new Error("SQLite clock reply could not be serialized")),
          } satisfies Reply);
        }
      } finally {
        Atomics.store(channel.ready, 0, 1);
        Atomics.notify(channel.ready, 0);
      }
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    entry.cleanup?.();
    if (!pending.size && closing === undefined) worker.unref();
    if (message.reply.ok) entry.resolve(message.reply.value);
    else entry.reject(deserializeError(message.reply.error));
  });

  const opened = await identity.catch(async (error: unknown) => {
    worker.ref();
    await exited;
    throw error;
  });
  function send<T>(method: string, args: readonly unknown[], context?: DomainCallContext): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const signal = context?.signal instanceof AbortSignal ? context.signal : undefined;
      const cancellation = signal && new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const cancel = () => {
        if (cancellation) Atomics.compareExchange(cancellation, 0, REQUEST_PENDING, REQUEST_CANCELLED);
      };
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      pending.set(id, { resolve: (value) => resolve(value as T), reject, cleanup });
      worker.ref();
      try {
        worker.postMessage({
          id, method, args, cancellation,
          context: signal ? { ...context!, signal: undefined } : context,
        } satisfies SqliteWorkerRequest);
      } catch (cause) {
        pending.delete(id);
        cleanup();
        if (!pending.size) worker.unref();
        reject(new DomainProviderError("invalid_input", `${domain} SQLite request could not be serialized`, { cause }));
      }
    });
  }

  return {
    identity: opened,
    call<K extends Method<P>>(
      method: K,
      args: Inputs<P, K> | (() => Promise<Inputs<P, K>>),
      context: DomainCallContext,
    ): Promise<Result<P, K>> {
      if (failure || closing) {
        return Promise.reject(failure ?? new DomainProviderError(
          "provider_unavailable",
          `${domain} provider ${opened.providerId} is ${closed ? "closed" : "closing"}`,
          { retryable: true },
        ));
      }
      if (typeof args !== "function") return send(method, args, context);
      const prepared = args().then((inputs) => {
        if (failure) throw failure;
        return send<Result<P, K>>(method, inputs, context);
      }).finally(() => preparing.delete(prepared));
      preparing.add(prepared);
      return prepared;
    },
    async health(): Promise<ProviderHealth> {
      if (failure) return { status: "unavailable", reason: failure.message };
      if (closing) return { status: "unavailable", reason: closed ? "provider is closed" : "provider is closing" };
      return send<ProviderHealth>("health", []).catch(() => ({ status: "unavailable", reason: `${domain} SQLite worker is unavailable` }));
    },
    close() {
      closing ??= (async () => {
        try {
          if (preparing.size > 0) await Promise.allSettled(preparing);
          if (!failure) {
            closeSent = true;
            await send<void>("close", []);
          }
        } finally {
          worker.ref();
          await exited;
        }
      })();
      return closing;
    },
  };
}

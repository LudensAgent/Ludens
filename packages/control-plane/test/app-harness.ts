import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import type { LifecycleResult } from "@ludensagent/composition/packages";
import type { SessionServiceOptions } from "@ludensagent/composition/session-service";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import { createAuditLog, type AuditLog } from "@ludensagent/control-plane/audit";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import {
  createControlPlaneApp,
  type ControlPlaneApp,
} from "@ludensagent/control-plane/app";
import type { OperationRecord } from "@ludensagent/control-plane/operations";
import {
  createControlPlaneServer,
  type ControlPlaneServer,
} from "@ludensagent/control-plane/server";

export const TOKEN = "t".repeat(32);
export const AUTH = { authorization: `Bearer ${TOKEN}` };

export interface AppHarness {
  readonly app: ControlPlaneApp;
  readonly server: ControlPlaneServer;
  readonly audit: AuditLog;
  readonly url: string;
  readonly dataDir: string;
}

export function errorCodeOf(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

export async function startApp(options: {
  readonly providerFetch?: typeof fetch;
  readonly clock?: () => number;
  readonly modules?: readonly GameAdapterModule[];
  readonly workspaceStoreFor?: SessionServiceOptions["workspaceStoreFor"];
  readonly eventBufferSize?: number;
  readonly streamHeartbeatMs?: number;
  readonly runPollMs?: number;
  readonly worldGeneration?: string;
} = {}): Promise<AppHarness> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-"));
  const { config } = await loadControlPlaneConfig({
    dataDir,
    port: 0,
    readFile: async () => null,
    ...(options.worldGeneration === undefined
      ? {}
      : { worldGeneration: options.worldGeneration }),
  });
  const audit = createAuditLog({
    filePath: join(dataDir, "deployment", "audit.jsonl"),
  });
  const app = await createControlPlaneApp({
    config,
    modules: options.modules ?? [createGridworldAdapterModule()],
    ...(options.providerFetch === undefined
      ? {}
      : { providerFetch: options.providerFetch }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.workspaceStoreFor === undefined
      ? {}
      : { workspaceStoreFor: options.workspaceStoreFor }),
    ...(options.eventBufferSize === undefined
      ? {}
      : { eventBufferSize: options.eventBufferSize }),
    ...(options.streamHeartbeatMs === undefined
      ? {}
      : { streamHeartbeatMs: options.streamHeartbeatMs }),
    ...(options.runPollMs === undefined
      ? {}
      : { runPollMs: options.runPollMs }),
    audit,
  });
  const server = createControlPlaneServer({
    config,
    token: TOKEN,
    routes: app.routes,
    audit,
    streamTickets: app.streamTickets,
    health: () => app.health(),
  });
  const address = await server.start();
  return { app, server, audit, url: address.url, dataDir };
}

export async function stopApp(harness: AppHarness): Promise<void> {
  await harness.server.close();
  await harness.app.close();
  await harness.audit.close();
  await rm(harness.dataDir, { recursive: true, force: true });
}

export async function postJson(
  url: string,
  path: string,
  body: unknown,
  key: string = `key-${Math.random().toString(16).slice(2)}`
): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      ...AUTH,
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  });
}

export async function putJson(
  url: string,
  path: string,
  body: unknown,
  key: string = `key-${Math.random().toString(16).slice(2)}`
): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "PUT",
    headers: {
      ...AUTH,
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  });
}

export async function deleteJson(
  url: string,
  path: string,
  key: string = `key-${Math.random().toString(16).slice(2)}`
): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "DELETE",
    headers: { ...AUTH, "idempotency-key": key },
  });
}

export async function waitForOperation(
  app: ControlPlaneApp,
  operationId: string,
  timeoutMs = 15_000
): Promise<OperationRecord> {
  const started = Date.now();
  for (;;) {
    const record = app.operations.get(operationId);
    if (record !== null && record.status !== "running") {
      return record;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`operation ${operationId} did not settle`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function profileDraft(overrides: Record<string, unknown> = {}) {
  return {
    profileId: "alpha",
    displayName: "Alpha",
    persona: "I am patient and observant.",
    models: {
      provider: { providerId: "openai" },
      fast: "fast-model",
      deliberate: "deliberate-model",
    },
    memoryScope: "per_world",
    ...overrides,
  };
}

export function providerDraft(overrides: Record<string, unknown> = {}) {
  return {
    providerId: "openai",
    kind: "openai-compatible",
    baseUrl: "https://example.test/v1",
    ...overrides,
  };
}

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { AuditLog } from "@ludensagent/control-plane/audit";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import type { IdempotencyStore } from "@ludensagent/control-plane/idempotency";
import {
  createControlPlaneServer,
  type ControlPlaneServer,
} from "@ludensagent/control-plane/server";

const TOKEN = "t".repeat(32);
const AUTH = { authorization: `Bearer ${TOKEN}` };

const echoRoute: ControlRoute = {
  method: "POST",
  path: "/api/v1/_test/echo",
  handler: (context) => ({
    status: 201,
    body: {
      echo: context.body,
      id: context.params["id"] ?? null,
      requestId: context.requestId,
      actor: context.actor,
    },
    headers: { "x-test-header": "present" },
  }),
};

const readRoute: ControlRoute = {
  method: "GET",
  path: "/api/v1/_test/items/:id",
  handler: (context) => ({
    status: 200,
    body: { id: context.params["id"] },
  }),
};

interface Harness {
  readonly server: ControlPlaneServer;
  readonly url: string;
  readonly dataDir: string;
}

async function start(
  options: {
    readonly requireToken?: boolean;
    readonly maxBodyBytes?: number;
    readonly staticDir?: string;
    readonly routes?: readonly ControlRoute[];
    /** `null` omits the token option entirely. */
    readonly token?: string | null;
    readonly audit?: AuditLog;
    readonly idempotency?: IdempotencyStore;
    readonly onError?: (error: unknown) => void;
    readonly shutdownDrainMs?: number;
  } = {}
): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-control-"));
  const { config } = await loadControlPlaneConfig({
    dataDir,
    port: 0,
    requireToken: options.requireToken ?? true,
    ...(options.maxBodyBytes === undefined
      ? {}
      : { maxBodyBytes: options.maxBodyBytes }),
    ...(options.staticDir === undefined
      ? {}
      : { staticDir: options.staticDir }),
    readFile: async () => null,
  });
  const server = createControlPlaneServer({
    config,
    ...(options.token === null ? {} : { token: options.token ?? TOKEN }),
    routes: options.routes ?? [echoRoute, readRoute],
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.idempotency === undefined
      ? {}
      : { idempotency: options.idempotency }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    ...(options.shutdownDrainMs === undefined
      ? {}
      : { shutdownDrainMs: options.shutdownDrainMs }),
  });
  const address = await server.start();
  return { server, url: address.url, dataDir };
}

async function stop(harness: Harness): Promise<void> {
  await harness.server.close();
  await rm(harness.dataDir, { recursive: true, force: true });
}

function errorCode(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

async function post(
  url: string,
  headers: Readonly<Record<string, string>>,
  body?: string
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

describe("control-plane server", () => {
  it("drains an in-flight response before closing", async () => {
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolveEntered) => {
      started = resolveEntered;
    });
    const slowRoute: ControlRoute = {
      method: "GET",
      path: "/api/v1/_test/slow",
      handler: async () => {
        started();
        await new Promise<void>((resolveRelease) => {
          release = resolveRelease;
        });
        return { status: 200, body: { ok: true } };
      },
    };
    const harness = await start({
      requireToken: false,
      routes: [slowRoute],
      shutdownDrainMs: 5_000,
    });
    try {
      const pending = fetch(`${harness.url}/api/v1/_test/slow`);
      await entered;
      const closing = harness.server.close();
      release();
      const response = await pending;
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      await closing;
    } finally {
      await harness.server.close().catch(() => undefined);
      await rm(harness.dataDir, { recursive: true, force: true });
    }
  });

  it("returns a generic 500 when a handler throws", async () => {
    const errors: unknown[] = [];
    const failing: ControlRoute = {
      method: "GET",
      path: "/api/v1/_test/fail",
      handler: () => {
        throw new Error("boom");
      },
    };
    const harness = await start({
      requireToken: false,
      routes: [failing],
      onError: (error) => errors.push(error),
    });
    try {
      const response = await fetch(`${harness.url}/api/v1/_test/fail`);
      assert.equal(response.status, 500);
      assert.equal(errorCode(await response.json()), "internal_error");
      assert.equal(errors.length, 1);
    } finally {
      await stop(harness);
    }
  });

  it("destroys in-flight responses after the drain timeout", async () => {
    const slowRoute: ControlRoute = {
      method: "GET",
      path: "/api/v1/_test/never",
      handler: async () => {
        await new Promise(() => undefined);
        return { status: 200, body: {} };
      },
    };
    const harness = await start({
      requireToken: false,
      routes: [slowRoute],
      shutdownDrainMs: 10,
    });
    try {
      const pending = fetch(`${harness.url}/api/v1/_test/never`).catch(
        (error: unknown) => error
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      const startedAt = Date.now();
      await harness.server.close();
      assert.ok(Date.now() - startedAt < 2_000);
      assert.ok((await pending) instanceof Error);
    } finally {
      await harness.server.close().catch(() => undefined);
      await rm(harness.dataDir, { recursive: true, force: true });
    }
  });

  it("authenticates API requests", async () => {
    const harness = await start();
    try {
      const cases = [
        { name: "missing", headers: {}, status: 401 },
        {
          name: "wrong token",
          headers: { authorization: `Bearer ${"x".repeat(32)}` },
          status: 401,
        },
        {
          name: "wrong scheme",
          headers: { authorization: `Basic ${TOKEN}` },
          status: 401,
        },
        { name: "valid", headers: AUTH, status: 200 },
      ];
      for (const entry of cases) {
        const response = await fetch(`${harness.url}/api/v1/health`, {
          headers: entry.headers,
        });
        assert.equal(response.status, entry.status, entry.name);
        if (entry.status === 401) {
          assert.equal(errorCode(await response.json()), "unauthorized");
        }
      }
      const ok = await fetch(`${harness.url}/api/v1/health`, { headers: AUTH });
      const body = (await ok.json()) as Record<string, unknown>;
      assert.equal(body.status, "ok");
      assert.deepEqual(body.sessions, []);
      assert.equal(typeof body.uptimeMs, "number");
    } finally {
      await stop(harness);
    }
  });

  it("serves HEAD without a body and rejects unknown routes/methods", async () => {
    const harness = await start();
    try {
      const head = await fetch(`${harness.url}/api/v1/health`, {
        method: "HEAD",
        headers: AUTH,
      });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      const missing = await fetch(`${harness.url}/api/v1/missing`, {
        headers: AUTH,
      });
      assert.equal(missing.status, 404);
      assert.equal(errorCode(await missing.json()), "not_found");
      const method = await post(`${harness.url}/api/v1/health`, {
        ...AUTH,
        "idempotency-key": "k",
        "content-type": "application/json",
      }, "{}");
      assert.equal(method.status, 405);
      assert.equal(errorCode(await method.json()), "method_not_allowed");
      assert.equal(method.headers.get("allow"), "GET");
    } finally {
      await stop(harness);
    }
  });

  it("validates request bodies", async () => {
    const harness = await start({ maxBodyBytes: 1024 });
    try {
      const cases = [
        {
          name: "malformed JSON",
          headers: { "content-type": "application/json", "idempotency-key": "a" },
          body: "{",
          status: 400,
          code: "invalid_json",
        },
        {
          name: "wrong media type",
          headers: { "content-type": "text/plain", "idempotency-key": "b" },
          body: "text",
          status: 415,
          code: "unsupported_media_type",
        },
        {
          name: "oversized body",
          headers: { "content-type": "application/json", "idempotency-key": "c" },
          body: JSON.stringify({ pad: "p".repeat(2_000) }),
          status: 413,
          code: "payload_too_large",
        },
      ];
      for (const entry of cases) {
        const response = await post(
          `${harness.url}/api/v1/_test/echo`,
          { ...AUTH, ...entry.headers },
          entry.body
        );
        assert.equal(response.status, entry.status, entry.name);
        assert.equal(errorCode(await response.json()), entry.code, entry.name);
      }
    } finally {
      await stop(harness);
    }
  });

  it("requires and replays Idempotency-Key for state changes", async () => {
    const harness = await start();
    try {
      const cases = [
        {
          name: "missing key",
          key: undefined,
          body: "{}",
          status: 400,
          code: "idempotency_key_required",
        },
        {
          name: "first request",
          key: "same",
          body: JSON.stringify({ value: 1 }),
          status: 201,
        },
        {
          name: "replay",
          key: "same",
          body: JSON.stringify({ value: 1 }),
          status: 201,
          replayed: true,
        },
        {
          name: "conflict",
          key: "same",
          body: JSON.stringify({ value: 2 }),
          status: 409,
          code: "idempotency_conflict",
        },
      ];
      let firstBody: unknown;
      for (const entry of cases) {
        const response = await post(
          `${harness.url}/api/v1/_test/echo`,
          {
            ...AUTH,
            "content-type": "application/json",
            ...(entry.key === undefined ? {} : { "idempotency-key": entry.key }),
          },
          entry.body
        );
        assert.equal(response.status, entry.status, entry.name);
        assert.equal(
          response.headers.get("idempotency-replayed"),
          entry.replayed === true ? "true" : null,
          entry.name
        );
        if (entry.status === 201) {
          assert.equal(
            response.headers.get("x-test-header"),
            "present",
            entry.name
          );
        }
        if (entry.code !== undefined) {
          assert.equal(errorCode(await response.json()), entry.code, entry.name);
        } else {
          const body = await response.json();
          if (entry.name === "first request") {
            firstBody = body;
          } else if (entry.replayed === true) {
            assert.deepEqual(body, firstBody, entry.name);
          }
        }
      }
      const longKey = await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "k".repeat(201),
        },
        "{}"
      );
      assert.equal(longKey.status, 400);
      assert.equal(errorCode(await longKey.json()), "invalid_idempotency_key");
    } finally {
      await stop(harness);
    }
  });

  it("treats a different query string as a different request", async () => {
    const harness = await start();
    try {
      const first = await post(
        `${harness.url}/api/v1/_test/echo?value=1`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "query",
        },
        "{}"
      );
      assert.equal(first.status, 201);
      const second = await post(
        `${harness.url}/api/v1/_test/echo?value=2`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "query",
        },
        "{}"
      );
      assert.equal(second.status, 409);
      assert.equal(errorCode(await second.json()), "idempotency_conflict");
    } finally {
      await stop(harness);
    }
  });

  it("reports a concurrent duplicate as in flight", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await start({
      routes: [
        {
          method: "POST",
          path: "/api/v1/_test/slow",
          handler: async () => {
            await gate;
            return { status: 201, body: { done: true } };
          },
        },
      ],
    });
    try {
      const first = post(
        `${harness.url}/api/v1/_test/slow`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "slow",
        },
        "{}"
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      const second = await post(
        `${harness.url}/api/v1/_test/slow`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "slow",
        },
        "{}"
      );
      assert.equal(second.status, 409);
      assert.equal(errorCode(await second.json()), "idempotency_in_progress");
      release?.();
      const firstResponse = await first;
      assert.equal(firstResponse.status, 201);
    } finally {
      release?.();
      await stop(harness);
    }
  });

  it("audits every state-changing outcome, including failures and replays", async () => {
    const harness = await start();
    try {
      await post(
        `${harness.url}/api/v1/_test/echo`,
        { "content-type": "application/json", "idempotency-key": "unauth" },
        "{}"
      );
      await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "ok",
        },
        JSON.stringify({ value: 1 })
      );
      await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "ok",
        },
        JSON.stringify({ value: 1 })
      );
      await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "bad",
        },
        "{"
      );
      await post(
        `${harness.url}/api/v1/_test/echo`,
        { ...AUTH, "content-type": "application/json" },
        "{}"
      );
      await post(
        `${harness.url}/api/v1/unknown`,
        { ...AUTH, "content-type": "application/json" },
        "{}"
      );
      const text = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      const entries = text
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(entries.length, 6);
      const codes = entries
        .map((entry) => (entry.result as Record<string, unknown>)["code"])
        .filter((code): code is string => typeof code === "string");
      assert.deepEqual(
        [...new Set(codes)].sort(),
        [
          "idempotency_key_required",
          "invalid_json",
          "not_found",
          "unauthorized",
        ]
      );
      const replay = entries.find(
        (entry) =>
          typeof entry.params === "object" &&
          entry.params !== null &&
          (entry.params as Record<string, unknown>)["idempotentReplay"] === true
      );
      assert.ok(replay !== undefined);
    } finally {
      await stop(harness);
    }
  });

  it("records redacted audit entries for state changes", async () => {
    const harness = await start();
    try {
      await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "audit",
          "x-request-id": "request-a",
        },
        JSON.stringify({
          apiKey: "super-secret",
          connection: { password: "p" },
          note: "visible",
        })
      );
      const text = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      assert.match(text, /"actor":"operator"/);
      assert.match(text, /"action":"POST \/api\/v1\/_test\/echo"/);
      assert.match(text, /"requestId":"request-a"/);
      assert.match(text, /"apiKey":"\[redacted\]"/);
      assert.match(text, /"connection":"\[redacted\]"/);
      assert.match(text, /"note":"visible"/);
      assert.doesNotMatch(text, /super-secret/);
    } finally {
      await stop(harness);
    }
  });

  it("keeps the real result when the audit write fails", async () => {
    const errors: unknown[] = [];
    const audit: AuditLog = {
      async append() {
        throw new Error("disk full");
      },
      async read() {
        return { entries: [], skipped: 0 };
      },
      async close() {
        return undefined;
      },
    };
    const harness = await start({
      audit,
      onError: (error) => {
        errors.push(error);
      },
    });
    try {
      const response = await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "audit-fail",
        },
        "{}"
      );
      assert.equal(response.status, 201);
      assert.equal(
        response.headers.get("x-ludens-audit-failed"),
        "true"
      );
      const replay = await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "audit-fail",
        },
        "{}"
      );
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.ok(errors.length >= 2);
    } finally {
      await stop(harness);
    }
  });

  it("maps whitelisted domain errors and hides everything else", async () => {
    const harness = await start({
      routes: [
        {
          method: "GET",
          path: "/api/v1/_test/domain",
          handler: () => {
            throw { code: "profile_not_found", message: "missing" };
          },
        },
        {
          method: "GET",
          path: "/api/v1/_test/package",
          handler: () => {
            throw { code: "sessions_active", message: "sessions are running" };
          },
        },
        {
          method: "GET",
          path: "/api/v1/_test/broken",
          handler: () => {
            throw new Error("boom");
          },
        },
        {
          method: "GET",
          path: "/api/v1/_test/fs",
          handler: () => {
            throw { code: "ENOENT", message: "C:\\secret\\path" };
          },
        },
      ],
    });
    try {
      const domain = await fetch(`${harness.url}/api/v1/_test/domain`, {
        headers: AUTH,
      });
      assert.equal(domain.status, 404);
      assert.equal(errorCode(await domain.json()), "profile_not_found");
      const packageError = await fetch(`${harness.url}/api/v1/_test/package`, {
        headers: AUTH,
      });
      assert.equal(packageError.status, 409);
      assert.equal(errorCode(await packageError.json()), "sessions_active");
      const broken = await fetch(`${harness.url}/api/v1/_test/broken`, {
        headers: AUTH,
      });
      assert.equal(broken.status, 500);
      assert.equal(errorCode(await broken.json()), "internal_error");
      const fs = await fetch(`${harness.url}/api/v1/_test/fs`, {
        headers: AUTH,
      });
      assert.equal(fs.status, 500);
      const fsBody = (await fs.json()) as { error: { message: string } };
      assert.equal(fsBody.error.message, "the control plane failed");
      assert.doesNotMatch(JSON.stringify(fsBody), /secret/);
    } finally {
      await stop(harness);
    }
  });

  it("does not replay a transient 5xx and allows the same key to retry", async () => {
    let calls = 0;
    const harness = await start({
      routes: [
        {
          method: "POST",
          path: "/api/v1/_test/flaky",
          handler: () => {
            calls += 1;
            if (calls === 1) {
              throw new HttpError(503, "gate_timeout", "try again");
            }
            return { status: 201, body: { calls } };
          },
        },
      ],
    });
    try {
      const headers = {
        ...AUTH,
        "content-type": "application/json",
        "idempotency-key": "flaky",
      };
      const first = await post(`${harness.url}/api/v1/_test/flaky`, headers, "{}");
      assert.equal(first.status, 503);
      const second = await post(`${harness.url}/api/v1/_test/flaky`, headers, "{}");
      assert.equal(second.status, 201);
      assert.deepEqual(await second.json(), { calls: 2 });
    } finally {
      await stop(harness);
    }
  });

  it("can run without authentication on a trusted local machine", async () => {
    const harness = await start({ requireToken: false });
    const port = Number(new URL(harness.url).port);
    try {
      const response = await fetch(`${harness.url}/api/v1/_test/items/42`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { id: "42" });
      const raw = (host: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const socket = connect(port, "127.0.0.1");
          let text = "";
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => {
            text += chunk;
          });
          socket.on("end", () => resolve(text));
          socket.on("error", reject);
          socket.write(
            `GET /api/v1/_test/items/42 HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`
          );
        });
      const rebound = await raw("evil.example");
      assert.match(rebound, /403/);
      assert.match(rebound, /host_not_allowed/);
      assert.match(await raw("localhost"), /200 OK/);
      assert.match(await raw("[::1]:9999"), /200 OK/);
    } finally {
      await stop(harness);
    }
  });

  it("serves static assets and falls back to the SPA entry point", async () => {
    const staticDir = await mkdtemp(join(tmpdir(), "ludens-static-"));
    await mkdir(staticDir, { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<h1>console</h1>", "utf8");
    await writeFile(join(staticDir, "app.js"), "console.log(1)", "utf8");
    const harness = await start({ staticDir });
    try {
      const index = await fetch(`${harness.url}/`);
      assert.equal(index.status, 200);
      assert.match(index.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(await index.text(), "<h1>console</h1>");
      const asset = await fetch(`${harness.url}/app.js`);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get("content-type") ?? "", /javascript/);
      const spa = await fetch(`${harness.url}/sessions/abc`);
      assert.equal(spa.status, 200);
      assert.equal(await spa.text(), "<h1>console</h1>");
      const missingAsset = await fetch(`${harness.url}/missing.js`);
      assert.equal(missingAsset.status, 404);
      const api = await fetch(`${harness.url}/api/v1/unknown`, {
        headers: AUTH,
      });
      assert.equal(api.status, 404);
      assert.match(api.headers.get("content-type") ?? "", /application\/json/);
    } finally {
      await stop(harness);
      await rm(staticDir, { recursive: true, force: true });
    }
  });

  it("replaces an invalid request id and closes idempotently", async () => {
    const harness = await start();
    try {
      const response = await fetch(`${harness.url}/api/v1/_test/items/7`, {
        headers: { ...AUTH, "x-request-id": "bad id!" },
      });
      const body = (await response.json()) as Record<string, unknown>;
      assert.match(response.headers.get("x-request-id") ?? "", /^req[_-]/);
      assert.equal(body.id, "7");
    } finally {
      await stop(harness);
    }
    await assert.doesNotReject(() => harness.server.close());
  });

  it("rejects API requests when token authentication is required but unset", async () => {
    const harness = await start({ token: null });
    try {
      const response = await fetch(`${harness.url}/api/v1/health`, {
        headers: AUTH,
      });
      assert.equal(response.status, 401);
    } finally {
      await stop(harness);
    }
  });

  it("supports empty results and typed handler errors", async () => {
    const harness = await start({
      routes: [
        {
          method: "GET",
          path: "/api/v1/_test/empty",
          handler: () => ({ status: 204 }),
        },
        {
          method: "GET",
          path: "/api/v1/_test/conflict",
          handler: () => {
            throw new HttpError(422, "invalid_state", "nope", { step: "x" });
          },
        },
      ],
    });
    try {
      const empty = await fetch(`${harness.url}/api/v1/_test/empty`, {
        headers: AUTH,
      });
      assert.equal(empty.status, 204);
      assert.equal(await empty.text(), "");
      const conflict = await fetch(`${harness.url}/api/v1/_test/conflict`, {
        headers: AUTH,
      });
      assert.equal(conflict.status, 422);
      assert.equal(errorCode(await conflict.json()), "invalid_state");
    } finally {
      await stop(harness);
    }
  });

  it("returns 404 outside the API when static hosting is disabled", async () => {
    const harness = await start();
    try {
      const response = await fetch(`${harness.url}/unknown`);
      assert.equal(response.status, 404);
      assert.equal(errorCode(await response.json()), "not_found");
    } finally {
      await stop(harness);
    }
  });

  it("reuses the address on repeated start and rejects a busy port", async () => {
    const harness = await start();
    try {
      const first = await harness.server.start();
      const again = await harness.server.start();
      assert.deepEqual(again, first);
      const port = Number(new URL(harness.url).port);
      const otherDir = await mkdtemp(join(tmpdir(), "ludens-control-"));
      const { config } = await loadControlPlaneConfig({
        dataDir: otherDir,
        port,
        readFile: async () => null,
      });
      const conflicting = createControlPlaneServer({
        config,
        token: TOKEN,
        routes: [],
      });
      await assert.rejects(() => conflicting.start());
      await conflicting.close();
      await rm(otherDir, { recursive: true, force: true });
    } finally {
      await stop(harness);
    }
  });

  it("answers malformed HTTP requests with 400", async () => {
    const harness = await start();
    const port = Number(new URL(harness.url).port);
    try {
      const received = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        let text = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          text += chunk;
        });
        socket.on("end", () => resolve(text));
        socket.on("error", reject);
        socket.write("GARBAGE\r\n\r\n");
      });
      assert.match(received, /400 Bad Request/);
    } finally {
      await stop(harness);
    }
  });

  it("rejects malformed percent-encoding in a path parameter", async () => {
    const harness = await start();
    const port = Number(new URL(harness.url).port);
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1");
        let text = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          text += chunk;
        });
        socket.on("end", () => resolve(text));
        socket.on("error", reject);
        socket.write(
          `GET /api/v1/_test/items/%E0%A4%A HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`
        );
      });
      assert.match(raw, / 400 /);
      assert.match(raw, /invalid_path/);
    } finally {
      await stop(harness);
    }
  });

  it("shares one listen attempt when start is called concurrently", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-control-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      readFile: async () => null,
    });
    const server = createControlPlaneServer({
      config,
      token: TOKEN,
      routes: [readRoute],
    });
    try {
      const [first, second] = await Promise.all([
        server.start(),
        server.start(),
      ]);
      assert.deepEqual(first, second);
      const response = await fetch(`${first.url}/api/v1/_test/items/1`, {
        headers: AUTH,
      });
      assert.equal(response.status, 200);
    } finally {
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("accepts a state-changing request with an empty body", async () => {
    const harness = await start();
    try {
      const response = await post(
        `${harness.url}/api/v1/_test/echo`,
        { ...AUTH, "idempotency-key": "empty" }
      );
      assert.equal(response.status, 201);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.echo, undefined);
      const text = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      assert.doesNotMatch(text, /"params"/);
    } finally {
      await stop(harness);
    }
  });

  it("returns raw bytes from a handler", async () => {
    const harness = await start({
      routes: [
        {
          method: "GET",
          path: "/api/v1/_test/public",
          handler: () => ({
            status: 200,
            body: new Uint8Array([1, 2, 3]),
            headers: { "content-type": "application/octet-stream" },
          }),
        },
      ],
    });
    try {
      const response = await fetch(`${harness.url}/api/v1/_test/public`, {
        headers: AUTH,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(
        [...new Uint8Array(await response.arrayBuffer())],
        [1, 2, 3]
      );
    } finally {
      await stop(harness);
    }
  });

  it("rejects an empty configured token", async () => {
    const harness = await start({ token: "" });
    try {
      const response = await fetch(`${harness.url}/api/v1/health`, {
        headers: AUTH,
      });
      assert.equal(response.status, 401);
    } finally {
      await stop(harness);
    }
  });

  it("merges health extras and uses the supplied version", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-control-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      readFile: async () => null,
    });
    const server = createControlPlaneServer({
      config,
      token: TOKEN,
      version: "9.9.9",
      health: () => ({ sessions: [{ key: "one" }], extra: true }),
      routes: [],
    });
    const address = await server.start();
    try {
      const response = await fetch(`${address.url}/api/v1/health`, {
        headers: AUTH,
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.version, "9.9.9");
      assert.deepEqual(body.sessions, [{ key: "one" }]);
      assert.equal(body.extra, true);
    } finally {
      await server.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("answers 500 when response finalization fails", async () => {
    const errors: unknown[] = [];
    const idempotency: IdempotencyStore = {
      begin() {
        return { kind: "new" };
      },
      complete() {
        throw new Error("completion failed");
      },
      abort() {
        throw new Error("abort failed");
      },
    };
    const harness = await start({
      idempotency,
      onError: (error) => {
        errors.push(error);
      },
    });
    try {
      const response = await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "finalize",
        },
        "{}"
      );
      assert.equal(response.status, 500);
      assert.equal(errorCode(await response.json()), "internal_error");
      assert.equal(errors.length, 2);
      const text = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      assert.match(text, /"code":"internal_error"/);
      assert.doesNotMatch(text, /"ok":true/);
    } finally {
      await stop(harness);
    }
  });

  it("audits state-changing requests outside the API prefix", async () => {
    const harness = await start();
    try {
      const outside = await post(
        `${harness.url}/foo`,
        { ...AUTH, "content-type": "application/json" },
        "{}"
      );
      assert.equal(outside.status, 404);
      const otherVersion = await post(
        `${harness.url}/api/v2/x`,
        { ...AUTH, "content-type": "application/json" },
        "{}"
      );
      assert.equal(otherVersion.status, 404);
      const text = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      assert.match(text, /"action":"POST \/foo"/);
      assert.match(text, /"action":"POST \/api\/v2\/x"/);
      assert.match(text, /"code":"not_found"/);
    } finally {
      await stop(harness);
    }
  });

  it("audits a failure inside the idempotency store", async () => {
    const errors: unknown[] = [];
    const idempotency: IdempotencyStore = {
      begin() {
        throw new Error("store unavailable");
      },
      complete() {
        return undefined;
      },
      abort() {
        return undefined;
      },
    };
    const harness = await start({
      idempotency,
      onError: (error) => {
        errors.push(error);
      },
    });
    try {
      const response = await post(
        `${harness.url}/api/v1/_test/echo`,
        {
          ...AUTH,
          "content-type": "application/json",
          "idempotency-key": "k",
        },
        "{}"
      );
      assert.equal(response.status, 500);
      assert.equal(errorCode(await response.json()), "internal_error");
      assert.equal(errors.length, 1);
      const text = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      assert.match(text, /"code":"internal_error"/);
    } finally {
      await stop(harness);
    }
  });
});

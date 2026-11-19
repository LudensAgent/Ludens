import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AUTH,
  errorCodeOf,
  postJson,
  providerDraft,
  startApp,
  stopApp,
} from "./app-harness.ts";

describe("audit read route", { timeout: 15_000 }, () => {
  it("lists redacted entries with cursor pagination", async () => {
    const harness = await startApp();
    try {
      const first = await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft({ providerId: "first" }),
        secret: { apiKey: "sk-secret-value" },
      });
      assert.equal(first.status, 201);
      const second = await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft({ providerId: "second" }),
      });
      assert.equal(second.status, 201);

      const page = await fetch(`${harness.url}/api/v1/audit?limit=1`, {
        headers: AUTH,
      });
      assert.equal(page.status, 200);
      const body = (await page.json()) as {
        items: Array<Record<string, unknown>>;
        nextCursor?: string;
        skipped: number;
      };
      assert.equal(body.items.length, 1);
      assert.equal(body.nextCursor, "offset:1");
      assert.equal(body.skipped, 0);
      assert.equal(body.items[0]!["actor"], "operator");
      assert.equal(body.items[0]!["action"], "POST /api/v1/providers");
      assert.equal(
        (body.items[0]!["result"] as Record<string, unknown>)["ok"],
        true
      );
      assert.equal(JSON.stringify(body).includes("sk-secret-value"), false);

      const next = await fetch(
        `${harness.url}/api/v1/audit?limit=1&cursor=offset:1`,
        { headers: AUTH }
      );
      assert.equal(next.status, 200);
      const nextBody = (await next.json()) as {
        items: Array<Record<string, unknown>>;
      };
      assert.equal(nextBody.items.length, 1);
      assert.notEqual(
        nextBody.items[0]!["requestId"],
        body.items[0]!["requestId"]
      );
    } finally {
      await stopApp(harness);
    }
  });

  it("audits rejected requests as anonymous and requires bearer auth", async () => {
    const harness = await startApp();
    try {
      const created = await postJson(
        harness.url,
        "/api/v1/providers",
        { provider: providerDraft() },
        "authorized-1"
      );
      // The helper adds auth; issue an explicitly unauthenticated request.
      const anonymous = await fetch(`${harness.url}/api/v1/providers`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "anonymous-1",
        },
        body: JSON.stringify({ provider: providerDraft({ providerId: "anon" }) }),
      });
      assert.equal(anonymous.status, 401);
      assert.equal(created.status, 201);

      const unauthorized = await fetch(`${harness.url}/api/v1/audit`);
      assert.equal(unauthorized.status, 401);

      const page = await fetch(`${harness.url}/api/v1/audit?limit=10`, {
        headers: AUTH,
      });
      const body = (await page.json()) as {
        items: Array<Record<string, unknown>>;
      };
      const actors = body.items.map((entry) => entry["actor"]);
      assert.ok(actors.includes("anonymous"));
      assert.ok(actors.includes("operator"));
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects an invalid limit", async () => {
    const harness = await startApp();
    try {
      const response = await fetch(`${harness.url}/api/v1/audit?limit=0`, {
        headers: AUTH,
      });
      assert.equal(response.status, 400);
      assert.equal(errorCodeOf(await response.json()), "invalid_limit");
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects an invalid cursor and an unknown order", async () => {
    const harness = await startApp();
    try {
      const cursor = await fetch(
        `${harness.url}/api/v1/audit?cursor=garbage`,
        { headers: AUTH }
      );
      assert.equal(cursor.status, 400);
      assert.equal(errorCodeOf(await cursor.json()), "invalid_cursor");

      const order = await fetch(`${harness.url}/api/v1/audit?order=sideways`, {
        headers: AUTH,
      });
      assert.equal(order.status, 400);
      assert.equal(errorCodeOf(await order.json()), "invalid_input");
    } finally {
      await stopApp(harness);
    }
  });

  it("supports oldest-first order explicitly", async () => {
    const harness = await startApp();
    try {
      await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft({ providerId: "first" }),
      });
      await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft({ providerId: "second" }),
      });

      const response = await fetch(
        `${harness.url}/api/v1/audit?order=asc&limit=1`,
        { headers: AUTH }
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        items: Array<Record<string, unknown>>;
        nextCursor?: string;
      };
      assert.equal(body.items.length, 1);
      assert.equal(body.nextCursor, "offset:1");
      assert.equal(body.items[0]!["actor"], "operator");
    } finally {
      await stopApp(harness);
    }
  });
});

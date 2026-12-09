import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import {
  createRouteTable,
  domainErrorStatus,
  HttpError,
  isDomainError,
  readJsonBody,
  serveStaticFile,
} from "@ludensagent/control-plane/http";

function message(
  headers: Readonly<Record<string, string>>,
  chunks: readonly Buffer[] = []
): IncomingMessage {
  const stream = Object.assign(new PassThrough(), { headers });
  for (const chunk of chunks) {
    stream.write(chunk);
  }
  stream.end();
  return stream as unknown as IncomingMessage;
}

describe("route table", () => {
  it("matches params in order and reports allowed methods", () => {
    const table = createRouteTable([
      { method: "GET", path: "/api/v1/items/:id", handler: () => ({ status: 200 }) },
      { method: "POST", path: "/api/v1/items", handler: () => ({ status: 201 }) },
    ]);
    const match = table.match("GET", "/api/v1/items/abc");
    assert.equal(match.kind, "matched");
    if (match.kind === "matched") {
      assert.deepEqual(match.params, { id: "abc" });
    }
    assert.deepEqual(table.match("DELETE", "/api/v1/items"), {
      kind: "method_not_allowed",
      allowed: ["POST"],
    });
    assert.deepEqual(table.match("GET", "/api/v1/other"), {
      kind: "not_found",
    });
  });

  it("rejects duplicate and malformed route declarations", () => {
    assert.throws(
      () =>
        createRouteTable([
          { method: "GET", path: "/a", handler: () => ({ status: 200 }) },
          { method: "GET", path: "/a", handler: () => ({ status: 200 }) },
        ]),
      /duplicate route/
    );
    assert.throws(
      () =>
        createRouteTable([
          { method: "GET", path: "a", handler: () => ({ status: 200 }) },
        ]),
      /must start with/
    );
  });

  it("reports malformed percent-encoding in a parameter", () => {
    const table = createRouteTable([
      { method: "GET", path: "/items/:id", handler: () => ({ status: 200 }) },
    ]);
    assert.deepEqual(table.match("GET", "/items/%E0%A4%A"), {
      kind: "invalid_path",
      message: "path parameter is not valid percent-encoding",
    });
  });
});

describe("request bodies", () => {
  it("rejects an invalid content length", async () => {
    assert.deepEqual(
      await readJsonBody(message({ "content-length": "abc" }), 1024),
      {
        ok: false,
        status: 400,
        code: "invalid_content_length",
        message: "invalid Content-Length",
      }
    );
  });

  it("rejects a chunked body above the limit", async () => {
    const result = await readJsonBody(
      message({ "content-type": "application/json" }, [Buffer.alloc(2000, 1)]),
      1024
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 413);
      assert.equal(result.code, "payload_too_large");
    }
  });

  it("reports a stream read failure", async () => {
    const stream = Object.assign(new PassThrough(), { headers: {} });
    stream.destroy(new Error("connection reset"));
    const result = await readJsonBody(stream as unknown as IncomingMessage, 1024);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 400);
      assert.equal(result.code, "body_read_failed");
    }
  });

  it("returns an empty body for an empty request", async () => {
    assert.deepEqual(await readJsonBody(message({}), 1024), {
      ok: true,
      raw: "",
      body: undefined,
    });
  });

  it("accepts structured JSON media types", async () => {
    const result = await readJsonBody(
      message(
        { "content-type": "application/ld+json" },
        [Buffer.from('{"a":1}')]
      ),
      1024
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.body, { a: 1 });
    }
  });

  it("rejects a non-JSON media type and invalid JSON", async () => {
    const media = await readJsonBody(
      message({ "content-type": "text/plain" }, [Buffer.from("text")]),
      1024
    );
    assert.equal(media.ok, false);
    if (!media.ok) {
      assert.equal(media.status, 415);
      assert.equal(media.code, "unsupported_media_type");
    }
    const malformed = await readJsonBody(
      message({ "content-type": "application/json" }, [Buffer.from("{")]),
      1024
    );
    assert.equal(malformed.ok, false);
    if (!malformed.ok) {
      assert.equal(malformed.status, 400);
      assert.equal(malformed.code, "invalid_json");
    }
  });
});

describe("static files", () => {
  it("does not follow a symlink outside the static root", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-http-"));
    const outside = await mkdtemp(join(tmpdir(), "ludens-outside-"));
    await writeFile(join(outside, "secret.txt"), "secret", "utf8");
    try {
      try {
        await symlink(outside, join(dir, "escape"), "junction");
      } catch {
        t.skip("symlinks are not supported on this platform");
        return;
      }
      assert.equal(await serveStaticFile(dir, "/escape/secret.txt"), null);
      try {
        await symlink(join(outside, "missing"), join(dir, "dangling"));
        assert.equal(await serveStaticFile(dir, "/dangling"), null);
      } catch {
        // File symlinks may require additional platform privileges.
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("serves files, directory indexes and rejects unsafe paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-http-"));
    await mkdir(join(dir, "nested"), { recursive: true });
    await mkdir(join(dir, "empty"), { recursive: true });
    await writeFile(join(dir, "index.html"), "index", "utf8");
    await writeFile(join(dir, "asset.css"), "body{}", "utf8");
    await writeFile(join(dir, "asset.unknown"), "binary", "utf8");
    await writeFile(join(dir, "nested", "index.html"), "nested", "utf8");
    try {
      const index = await serveStaticFile(dir, "/");
      assert.equal(index?.status, 200);
      assert.equal(String(index?.body), "index");
      assert.match(String(index?.headers?.["content-type"]), /text\/html/);
      const asset = await serveStaticFile(dir, "/asset.css");
      assert.match(String(asset?.headers?.["content-type"]), /text\/css/);
      const nested = await serveStaticFile(dir, "/nested/");
      assert.equal(String(nested?.body), "nested");
      assert.equal(await serveStaticFile(dir, "/empty/"), null);
      assert.equal(await serveStaticFile(dir, "/missing.css"), null);
      assert.equal(
        await serveStaticFile(join(dir, "missing-root"), "/"),
        null
      );
      assert.equal(await serveStaticFile(dir, "/%E0%A4%A"), null);
      assert.equal(await serveStaticFile(dir, "/%00"), null);
      assert.equal(
        await serveStaticFile(dir, "/%2e%2e%2f%2e%2e%2fsecret"),
        null
      );
      const unknown = await serveStaticFile(dir, "/asset.unknown");
      assert.match(
        String(unknown?.headers?.["content-type"]),
        /application\/octet-stream/
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("errors", () => {
  it("carries optional HttpError details", () => {
    const withDetails = new HttpError(409, "conflict", "message", { field: "x" });
    assert.equal(withDetails.status, 409);
    assert.deepEqual(withDetails.details, { field: "x" });
    const withoutDetails = new HttpError(400, "bad", "message");
    assert.equal(withoutDetails.details, undefined);
  });

  it("maps only whitelisted domain codes", () => {
    const cases = [
      { code: "profile_not_found", status: 404 },
      { code: "revision_conflict", status: 409 },
      { code: "invalid_configuration", status: 400 },
      { code: "gate_timeout", status: 503 },
      { code: "sessions_active", status: 409 },
      { code: "manifest_invalid", status: 422 },
      { code: "registry_unavailable", status: 503 },
      { code: "session_busy", status: 409 },
      { code: "invalid_transition", status: 409 },
      { code: "unknown_domain_code", status: 500 },
    ];
    for (const entry of cases) {
      assert.equal(domainErrorStatus(entry.code), entry.status, entry.code);
    }
    assert.equal(
      isDomainError({ code: "not_found", message: "missing" }),
      true
    );
    assert.equal(isDomainError({ code: "ENOENT", message: "path" }), false);
    assert.equal(isDomainError({ code: "", message: "missing" }), false);
    assert.equal(isDomainError({ code: "not_found" }), false);
    assert.equal(isDomainError(null), false);
  });
});

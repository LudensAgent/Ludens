import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  AUDIT_ENTRY_LIMIT,
  AUDIT_STRING_LIMIT,
  createAuditLog,
  redactAuditValue,
} from "@ludensagent/control-plane/audit";

function entry(n: number, params?: unknown) {
  return {
    at: new Date(1_000 + n).toISOString(),
    actor: "operator",
    action: "POST /api/v1/test",
    target: `target-${n}`,
    params,
    result: { ok: true },
    requestId: `req-${n}`,
  };
}

describe("audit redaction", () => {
  it("replaces secret-shaped values and bounds the copy", () => {
    const long = "x".repeat(AUDIT_STRING_LIMIT + 50);
    const redacted = redactAuditValue({
      apiKey: "key",
      "API-KEY": "key",
      connection: { host: "local" },
      nested: { token: "t", visible: true },
      list: Array.from({ length: AUDIT_ENTRY_LIMIT + 10 }, (_, i) => i),
      deep: { a: { b: { c: { d: { e: 1 } } } } },
      long,
      unsupported: () => undefined,
    }) as Record<string, unknown>;
    assert.equal(redacted.apiKey, "[redacted]");
    assert.equal(redacted["API-KEY"], "[redacted]");
    assert.equal(redacted.connection, "[redacted]");
    assert.deepEqual(redacted.nested, {
      token: "[redacted]",
      visible: true,
    });
    assert.equal((redacted.list as unknown[]).length, AUDIT_ENTRY_LIMIT);
    assert.equal(redacted.long, `${"x".repeat(AUDIT_STRING_LIMIT)}…`);
    assert.deepEqual(redacted.deep, { a: { b: { c: "[truncated]" } } });
    assert.equal(redacted.unsupported, "[unsupported]");
  });

  it("redacts URL credentials, secret-shaped values and __proto__ keys", () => {
    const input = JSON.parse(
      '{"url":"https://user:pass@host/x?api_key=SK123&ok=1","value":"sk-live-456789","bearer":"Bearer abcdef","__proto__":{"polluted":true}}'
    ) as Record<string, unknown>;
    const redacted = redactAuditValue(input) as Record<string, unknown>;
    assert.doesNotMatch(String(redacted.url), /user|pass|SK123/);
    assert.match(String(redacted.url), /host\/x/);
    assert.match(String(redacted.url), /ok=1/);
    assert.equal(redacted.value, "[redacted]");
    assert.equal(redacted.bearer, "[redacted]");
    assert.equal(redactAuditValue("http://["), "http://[");
    assert.equal(Object.prototype.hasOwnProperty.call(redacted, "__proto__"), true);
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(redacted, "__proto__")?.value,
      { polluted: true }
    );
  });

  it("passes through primitives and null", () => {
    assert.equal(redactAuditValue(null), null);
    assert.equal(redactAuditValue(true), true);
    assert.equal(redactAuditValue(42), 42);
    assert.equal(redactAuditValue("ok"), "ok");
  });

  it("caps the number of object keys", () => {
    const wide: Record<string, number> = {};
    for (let index = 0; index < AUDIT_ENTRY_LIMIT + 10; index += 1) {
      wide[`k${index}`] = index;
    }
    const redacted = redactAuditValue(wide) as Record<string, unknown>;
    assert.equal(Object.keys(redacted).length, AUDIT_ENTRY_LIMIT + 1);
    assert.equal(redacted["…"], "[truncated]");
  });
});

describe("audit log", () => {
  it("appends JSON lines and paginates with a cursor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    const filePath = join(dir, "audit.jsonl");
    const log = createAuditLog({ filePath });
    for (let index = 0; index < 5; index += 1) {
      await log.append(entry(index));
    }
    const first = await log.read({ limit: 2 });
    assert.equal(first.entries.length, 2);
    assert.equal(first.nextCursor, "offset:2");
    const second = await log.read({ cursor: first.nextCursor, limit: 2 });
    assert.deepEqual(
      second.entries.map((value) => value.target),
      ["target-2", "target-3"]
    );
    assert.equal(second.nextCursor, "offset:4");
    const third = await log.read({ cursor: second.nextCursor, limit: 2 });
    assert.deepEqual(third.entries.map((value) => value.target), ["target-4"]);
    assert.equal(third.nextCursor, undefined);
    assert.equal(third.skipped, 0);
    await log.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("paginates raw lines correctly around corrupt entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    const filePath = join(dir, "audit.jsonl");
    const log = createAuditLog({ filePath });
    await log.append(entry(0));
    await appendFile(filePath, "corrupt-a\n", "utf8");
    await log.append(entry(1));
    await appendFile(filePath, "{\"unexpected\":true}\n", "utf8");
    await log.append(entry(2));
    await log.append(entry(3));
    const first = await log.read({ limit: 2 });
    assert.deepEqual(
      first.entries.map((value) => value.target),
      ["target-0", "target-1"]
    );
    assert.equal(first.skipped, 1);
    assert.equal(first.nextCursor, "offset:3");
    const second = await log.read({ cursor: first.nextCursor, limit: 2 });
    assert.deepEqual(
      second.entries.map((value) => value.target),
      ["target-2", "target-3"]
    );
    assert.equal(second.skipped, 1);
    assert.equal(second.nextCursor, undefined);
    await log.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("recursively redacts request parameters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    const filePath = join(dir, "audit.jsonl");
    const log = createAuditLog({ filePath });
    await log.append(
      entry(0, {
        apiKey: "secret",
        connection: { password: "p" },
        label: "visible",
      })
    );
    const text = await readFile(filePath, "utf8");
    assert.match(text, /"apiKey":"\[redacted\]"/);
    assert.match(text, /"connection":"\[redacted\]"/);
    assert.doesNotMatch(text, /secret/);
    assert.match(text, /"label":"visible"/);
    await log.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("rotates once the size bound is reached", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    const filePath = join(dir, "audit.jsonl");
    const log = createAuditLog({ filePath, maxBytes: 300 });
    await log.append(entry(0, { pad: "p".repeat(120) }));
    await log.append(entry(1, { pad: "p".repeat(120) }));
    await log.append(entry(2, { pad: "p".repeat(120) }));
    const rotated = await readFile(`${filePath}.1`, "utf8");
    const current = await readFile(filePath, "utf8");
    // Each entry exceeds maxBytes / 2, so every append rotates and keeps only
    // the previous entry in the single backup file.
    assert.match(rotated, /target-1/);
    assert.doesNotMatch(rotated, /target-0|target-2/);
    assert.match(current, /target-2/);
    const page = await log.read();
    assert.deepEqual(page.entries.map((value) => value.target), ["target-2"]);
    await log.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("serializes concurrent appends and skips corrupt lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    const filePath = join(dir, "audit.jsonl");
    const log = createAuditLog({ filePath });
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => log.append(entry(index)))
    );
    await appendFile(filePath, "not-json\n{\"unexpected\":true}\n", "utf8");
    const page = await log.read({ limit: 50 });
    assert.equal(page.entries.length, 10);
    assert.deepEqual(
      page.entries.map((value) => value.target),
      Array.from({ length: 10 }, (_, index) => `target-${index}`)
    );
    assert.equal(page.skipped, 2);
    await log.close();
    await assert.rejects(() => log.append(entry(99)), /closed/);
    await rm(dir, { recursive: true, force: true });
  });

  it("returns an empty page when no file exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    const log = createAuditLog({ filePath: join(dir, "missing.jsonl") });
    const page = await log.read();
    assert.deepEqual(page, { entries: [], skipped: 0 });
    await log.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("surfaces a non-missing read error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-audit-"));
    // The audit path is a directory, so reading it fails with EISDIR.
    const log = createAuditLog({ filePath: dir });
    await assert.rejects(() => log.read());
    await log.close();
    await rm(dir, { recursive: true, force: true });
  });
});

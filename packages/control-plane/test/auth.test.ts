import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  ConsoleAuthError,
  loadOrCreateConsoleToken,
  MIN_CONSOLE_TOKEN_LENGTH,
  verifyBearerToken,
} from "@ludensagent/control-plane/auth";

const VALID = "a".repeat(MIN_CONSOLE_TOKEN_LENGTH);

describe("console token", () => {
  it("creates once and reuses the token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-auth-"));
    const tokenFile = join(dir, "secrets", "console-token");
    const created = await loadOrCreateConsoleToken({ tokenFile });
    assert.equal(created.length, 64);
    assert.match(created, /^[0-9a-f]{64}$/);
    assert.equal((await readFile(tokenFile, "utf8")).trim(), created);
    const reused = await loadOrCreateConsoleToken({ tokenFile });
    assert.equal(reused, created);
    await rm(dir, { recursive: true, force: true });
  });

  it("uses the winning token when first-start writes race", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-auth-"));
    const tokenFile = join(dir, "secrets", "console-token");
    const winner = "b".repeat(64);
    const token = await loadOrCreateConsoleToken({
      tokenFile,
      async generate() {
        await writeFile(tokenFile, `${winner}\n`, "utf8");
        return "c".repeat(64);
      },
    });
    assert.equal(token, winner);
    await rm(dir, { recursive: true, force: true });
  });

  it("fails closed on an invalid existing or generated token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-auth-"));
    const weakFile = join(dir, "weak-token");
    await writeFile(weakFile, "short\n", "utf8");
    await assert.rejects(
      () => loadOrCreateConsoleToken({ tokenFile: weakFile }),
      (error: unknown) =>
        error instanceof ConsoleAuthError && error.code === "token_invalid"
    );
    const spacedFile = join(dir, "spaced-token");
    await writeFile(spacedFile, `${"a".repeat(20)} ${"b".repeat(20)}\n`, "utf8");
    await assert.rejects(
      () => loadOrCreateConsoleToken({ tokenFile: spacedFile }),
      (error: unknown) =>
        error instanceof ConsoleAuthError && error.code === "token_invalid"
    );
    await assert.rejects(
      () =>
        loadOrCreateConsoleToken({
          tokenFile: join(dir, "generated-token"),
          generate: () => "short",
        }),
      (error: unknown) =>
        error instanceof ConsoleAuthError && error.code === "token_invalid"
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("rethrows non-missing token-file read errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-auth-"));
    // Reading a directory fails with EISDIR rather than ENOENT.
    await assert.rejects(() => loadOrCreateConsoleToken({ tokenFile: dir }));
    await rm(dir, { recursive: true, force: true });
  });
});

describe("bearer verification", () => {
  const cases = [
    { name: "valid", header: `Bearer ${VALID}`, ok: true },
    { name: "lowercase scheme", header: `bearer ${VALID}`, ok: true },
    { name: "extra whitespace", header: `Bearer   ${VALID}  `, ok: true },
    { name: "wrong token", header: `Bearer ${"b".repeat(32)}`, ok: false },
    { name: "missing header", header: undefined, ok: false },
    { name: "wrong scheme", header: `Basic ${VALID}`, ok: false },
    { name: "empty credential", header: "Bearer ", ok: false },
  ];

  it("accepts only a matching bearer credential", () => {
    for (const entry of cases) {
      assert.equal(
        verifyBearerToken(entry.header, VALID),
        entry.ok,
        entry.name
      );
    }
  });
});

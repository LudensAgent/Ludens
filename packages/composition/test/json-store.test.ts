import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";

async function withDir(
  run: (directory: string) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-json-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("json store helpers", () => {
  it("round-trips a value atomically", async () => {
    await withDir(async (directory) => {
      const path = join(directory, "nested", "value.json");
      await writeJsonAtomic(path, { hello: "world" });
      assert.deepEqual(await readJsonFile(path), { hello: "world" });
    });
  });

  it("returns undefined for a missing file and fails on corrupt JSON", async () => {
    await withDir(async (directory) => {
      assert.equal(
        await readJsonFile(join(directory, "missing.json")),
        undefined
      );
      const path = join(directory, "corrupt.json");
      await writeFile(path, "{", "utf8");
      await assert.rejects(readJsonFile(path), SyntaxError);
    });
  });

  it("propagates read and serialization failures", async () => {
    await withDir(async (directory) => {
      await assert.rejects(readJsonFile(directory), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "EISDIR");
        return true;
      });
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      await assert.rejects(
        writeJsonAtomic(join(directory, "cycle.json"), cyclic),
        TypeError
      );
    });
  });

  it("leaves no temporary file when the rename target is a directory", async () => {
    await withDir(async (directory) => {
      const target = join(directory, "target.json");
      await mkdir(target);
      await assert.rejects(writeJsonAtomic(target, { value: 1 }));
      const entries = await readdir(directory);
      assert.deepEqual(entries, ["target.json"]);
    });
  });
});

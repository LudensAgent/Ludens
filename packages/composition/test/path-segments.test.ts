import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  assertNoCaseCollision,
  assertSafePathSegment,
  invalidPath,
} from "@ludensagent/composition/path-segments";

describe("safe path segments", () => {
  it("accepts ordinary identifiers", () => {
    for (const value of ["alpha", "alpha-1", "a_b.c", "A"]) {
      assert.equal(assertSafePathSegment(value, "field"), value);
    }
  });

  it("rejects unsafe identifiers", () => {
    const cases: readonly [unknown, string][] = [
      ["", "empty"],
      [".", "dot"],
      ["..", "dot-dot"],
      ["a/b", "slash"],
      ["a\\b", "backslash"],
      ["a:b", "colon"],
      ["a\u0000b", "control"],
      ["name.", "trailing dot"],
      ["name ", "trailing space"],
      ["CON", "reserved"],
      ["com1.txt", "reserved with extension"],
      ["a".repeat(129), "too long"],
      [7, "not a string"],
    ];
    for (const [value, label] of cases) {
      assert.throws(
        () => assertSafePathSegment(value, "field"),
        /field/,
        label
      );
    }
  });

  it("detects case-fold collisions with and without a suffix", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ludens-segments-"));
    try {
      assert.doesNotThrow(() =>
        assertNoCaseCollision(join(directory, "missing"), "alpha", "field")
      );
      await writeFile(join(directory, "Alpha.json"), "{}", "utf8");
      await mkdir(join(directory, "Beta"));
      assert.throws(
        () => assertNoCaseCollision(directory, "alpha", "field", ".json"),
        /collides/
      );
      assert.doesNotThrow(() =>
        assertNoCaseCollision(directory, "alpha", "field")
      );
      assert.doesNotThrow(() =>
        assertNoCaseCollision(directory, "Alpha", "field", ".json")
      );
      assert.throws(
        () => assertNoCaseCollision(directory, "beta", "field"),
        /collides/
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("exposes the invalid-path error factory", () => {
    assert.throws(() => invalidPath("field", "is invalid"), /field is invalid/);
  });
});

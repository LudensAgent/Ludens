import assert from "node:assert/strict";
import test from "node:test";

import { renameWithRetry } from "@ludensagent/core/fs";

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error(`rename failed with ${code}`), { code });
}

test("renames once when the rename succeeds", async () => {
  const attempts: string[] = [];
  await renameWithRetry(
    {
      async rename(from, to) {
        attempts.push(`${from}->${to}`);
      },
    },
    "from",
    "to"
  );
  assert.deepEqual(attempts, ["from->to"]);
});

test("retries transient sharing violations and then succeeds", async () => {
  const cases = [
    { name: "EPERM", code: "EPERM", failures: 1 },
    { name: "EBUSY", code: "EBUSY", failures: 2 },
    { name: "EACCES", code: "EACCES", failures: 3 },
  ];
  for (const { name, code, failures } of cases) {
    const attempts: number[] = [];
    await renameWithRetry(
      {
        async rename() {
          attempts.push(attempts.length + 1);
          if (attempts.length <= failures) {
            throw codedError(code);
          }
        },
      },
      "from",
      "to",
      { baseDelayMs: 0 }
    );
    assert.equal(attempts.length, failures + 1, name);
  }
});

test("does not retry a permanent or unclassified failure", async () => {
  const cases = [
    { name: "ENOENT", error: codedError("ENOENT") },
    { name: "no code", error: new Error("no code") },
    { name: "non-string code", error: Object.assign(new Error("bad"), { code: 17 }) },
  ];
  for (const { name, error } of cases) {
    let attempts = 0;
    await assert.rejects(
      renameWithRetry(
        {
          async rename() {
            attempts += 1;
            throw error;
          },
        },
        "from",
        "to",
        { baseDelayMs: 0 }
      ),
      (thrown: unknown) => thrown === error
    );
    assert.equal(attempts, 1, name);
  }
});

test("gives up after the bounded attempt budget", async () => {
  let attempts = 0;
  await assert.rejects(
    renameWithRetry(
      {
        async rename() {
          attempts += 1;
          throw codedError("EPERM");
        },
      },
      "from",
      "to",
      { maxAttempts: 3, baseDelayMs: 0 }
    ),
    (error: unknown) =>
      error instanceof Error && /EPERM/.test(error.message)
  );
  assert.equal(attempts, 3);
});

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createFileSkillAuthorJobStore,
  readPersistedSkillAuthorJobs,
} from "@ludensagent/composition/skill-author-store";
import type { SkillAuthorJobRecord } from "@ludensagent/core/skill-management";

function sampleJob(index: number): SkillAuthorJobRecord {
  return {
    jobId: `skauth_${index}`,
    sessionId: "ses_1",
    mode: "derive",
    intent: `Derive skill ${index}`,
    targetSkills: ["block.mine"],
    status: "completed",
    stage: "finished",
    createdAt: 1_000 + index,
    updatedAt: 2_000 + index,
    completedAt: 2_000 + index,
    modelCalls: 2,
    toolCalls: 3,
  };
}

describe("createFileSkillAuthorJobStore", () => {
  it("handles ENOENT, corrupt JSON, atomic persistence, bounding, and concurrent saves", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-skauth-store-"));
    try {
      const store = createFileSkillAuthorJobStore({ dataDir });
      assert.deepEqual(await store.load("sess-1"), []);
      assert.deepEqual(await readPersistedSkillAuthorJobs(dataDir, "sess-1"), []);

      // Concurrent saves serialize cleanly without temp-file collision.
      const batchA = Array.from({ length: 40 }, (_, i) => sampleJob(i + 1));
      const batchB = Array.from({ length: 35 }, (_, i) => sampleJob(i + 10));
      await Promise.all([
        store.save("sess-1", batchA),
        store.save("sess-1", batchB),
      ]);
      const loaded = await store.load("sess-1");
      assert.equal(loaded.length, 32);
      assert.equal(loaded[0]?.jobId, "skauth_13");
      assert.equal(loaded[31]?.jobId, "skauth_44");

      // Corrupt JSON or invalid entries fail safely instead of crashing startup.
      const filePath = join(dataDir, "sessions", "sess-corrupt", "skill-author-jobs.json");
      await mkdir(join(dataDir, "sessions", "sess-corrupt"), { recursive: true });
      await writeFile(filePath, "{not-valid-json", "utf8");
      assert.deepEqual(
        await readPersistedSkillAuthorJobs(dataDir, "sess-corrupt"),
        [],
      );

      await writeFile(
        filePath,
        JSON.stringify([{ bad: true }, sampleJob(99)]),
        "utf8",
      );
      const filtered = await readPersistedSkillAuthorJobs(dataDir, "sess-corrupt");
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0]?.jobId, "skauth_99");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects unsafe sessionKey path segments", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-skauth-path-"));
    try {
      const store = createFileSkillAuthorJobStore({ dataDir });
      for (const badKey of ["..", ".", "a/b", "a\\b", ""]) {
        await assert.rejects(() => store.load(badKey));
        await assert.rejects(() => store.save(badKey, []));
        await assert.rejects(() => readPersistedSkillAuthorJobs(dataDir, badKey));
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

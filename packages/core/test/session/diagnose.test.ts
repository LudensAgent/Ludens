import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { nodeFileOps } from "@ludensagent/core/session/session-io.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import {
  assistantToolCall,
  createClock,
  createIds,
  expectSessionError,
  userMessage,
} from "./helpers.ts";

interface Ctx {
  dataDir: string;
  manager: SessionManager;
  cleanup(): Promise<void>;
}

async function setup(): Promise<Ctx> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-diagnose-"));
  const storage = createFileSessionStorage({ dataDir });
  await storage.init();
  return {
    dataDir,
    manager: createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    }),
    cleanup: async () => {
      await storage.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function sessionDir(ctx: Ctx, sessionId: string): string {
  return join(ctx.dataDir, "sessions", sessionId);
}

function sessionJson(ctx: Ctx, sessionId: string): string {
  return join(sessionDir(ctx, sessionId), "session.json");
}

function activeContextJson(ctx: Ctx, sessionId: string): string {
  return join(sessionDir(ctx, sessionId), "active-context.json");
}

function transcriptJsonl(ctx: Ctx, sessionId: string): string {
  return join(sessionDir(ctx, sessionId), "transcript.jsonl");
}

function issueCodes(
  diagnosis: Awaited<ReturnType<SessionManager["diagnose"]>>
): string[] {
  return diagnosis.issues.map((issue) => issue.code);
}

test("inspect reports malformed envelopes and stray checkpoint files", async () => {
  const ctx = await setup();
  try {
    const session = await ctx.manager.create("world_1");
    await ctx.manager.appendMessages(session.id, [userMessage("msg_user")]);

    const originalSession = await readFile(
      sessionJson(ctx, session.id),
      "utf8"
    );
    await writeFile(
      sessionJson(ctx, session.id),
      JSON.stringify({ formatVersion: 1, session: null }),
      "utf8"
    );
    assert.ok(
      issueCodes(await ctx.manager.diagnose(session.id)).includes(
        "session_corrupt"
      )
    );
    await writeFile(
      sessionJson(ctx, session.id),
      JSON.stringify({ formatVersion: 2, session: null }),
      "utf8"
    );
    assert.ok(
      issueCodes(await ctx.manager.diagnose(session.id)).includes(
        "unsupported_format_version"
      )
    );
    await writeFile(sessionJson(ctx, session.id), originalSession, "utf8");

    const originalTranscript = await readFile(
      transcriptJsonl(ctx, session.id),
      "utf8"
    );
    await writeFile(transcriptJsonl(ctx, session.id), "{bad}\n", "utf8");
    const corruptTranscript = await ctx.manager.diagnose(session.id);
    assert.equal(
      corruptTranscript.issues.filter(
        (issue) => issue.code === "transcript_corrupt"
      ).length,
      1
    );
    await writeFile(
      transcriptJsonl(ctx, session.id),
      originalTranscript,
      "utf8"
    );

    await writeFile(
      activeContextJson(ctx, session.id),
      JSON.stringify({ formatVersion: 1, snapshot: null }),
      "utf8"
    );
    assert.ok(
      issueCodes(await ctx.manager.diagnose(session.id)).includes(
        "session_corrupt"
      )
    );
    await writeFile(activeContextJson(ctx, session.id), "{", "utf8");
    assert.ok(
      issueCodes(await ctx.manager.diagnose(session.id)).includes(
        "session_corrupt"
      )
    );

    const checkpointDir = join(sessionDir(ctx, session.id), "checkpoints");
    await writeFile(join(checkpointDir, "not-a-checkpoint.txt"), "x", "utf8");
    await writeFile(
      join(checkpointDir, "000000000001-ckpt_bad.json"),
      JSON.stringify({
        formatVersion: 1,
        checkpoint: { id: "ckpt_bad" },
      }),
      "utf8"
    );
    assert.ok(
      issueCodes(await ctx.manager.diagnose(session.id)).includes(
        "checkpoint_invalid"
      )
    );
  } finally {
    await ctx.cleanup();
  }
});

test("file storage init failures surface as storage_unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-init-fail-"));
  try {
    const storage = createFileSessionStorage({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        mkdir: async () => {
          throw new Error("mkdir failed");
        },
      },
    });
    await expectSessionError(storage.init(), "storage_unavailable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports a clean session without errors", async () => {
  const ctx = await setup();
  try {
    const session = await ctx.manager.create("world_1");
    await ctx.manager.appendMessages(session.id, [userMessage("msg_user")]);
    const diagnosis = await ctx.manager.diagnose(session.id);
    assert.equal(
      diagnosis.issues.filter((issue) => issue.severity === "error").length,
      0
    );
  } finally {
    await ctx.cleanup();
  }
});

test("reports a missing session directory", async () => {
  const ctx = await setup();
  try {
    await expectSessionError(
      ctx.manager.diagnose("ses_missing"),
      "session_not_found"
    );
  } finally {
    await ctx.cleanup();
  }
});

test("reports a missing or corrupt session.json", async () => {
  const ctx = await setup();
  try {
    const session = await ctx.manager.create("world_1");
    await unlink(sessionJson(ctx, session.id));
    const missing = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(missing).includes("session_corrupt"));

    await writeFile(
      sessionJson(ctx, session.id),
      "{",
      "utf8"
    );
    const corrupt = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(corrupt).includes("session_corrupt"));
  } finally {
    await ctx.cleanup();
  }
});

test("reports transcript corruption, version mismatch, and trailing lines", async () => {
  const ctx = await setup();
  try {
    const corrupted = await ctx.manager.create("world_1");
    await ctx.manager.appendMessages(corrupted.id, [
      userMessage("msg_user"),
    ]);
    const firstLine = (
      await readFile(transcriptJsonl(ctx, corrupted.id), "utf8")
    ).trim();
    const entry = JSON.parse(firstLine) as {
      formatVersion: number;
      sequence: number;
      appendedAt: number;
      message: unknown;
    };
    await appendFile(
      transcriptJsonl(ctx, corrupted.id),
      JSON.stringify({ ...entry, sequence: 3 }) + "\n",
      "utf8"
    );
    const gap = await ctx.manager.diagnose(corrupted.id);
    assert.ok(issueCodes(gap).includes("transcript_sequence_invalid"));

    const session = await ctx.manager.create("world_2");
    await ctx.manager.appendMessages(session.id, [userMessage("msg_user")]);

    const stored = JSON.parse(
      await readFile(sessionJson(ctx, session.id), "utf8")
    ) as { formatVersion: number; session: { transcriptVersion: number } };
    stored.session.transcriptVersion = 5;
    await writeFile(sessionJson(ctx, session.id), JSON.stringify(stored), "utf8");
    const mismatch = await ctx.manager.diagnose(session.id);
    assert.ok(
      mismatch.issues.some(
        (issue) => issue.code === "transcript_version_mismatch"
      )
    );

    await appendFile(transcriptJsonl(ctx, session.id), '{"partial"', "utf8");
    const trailing = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(trailing).includes("trailing_partial_line"));
  } finally {
    await ctx.cleanup();
  }
});

test("reports active context problems", async () => {
  const ctx = await setup();
  try {
    const session = await ctx.manager.create("world_1");
    await ctx.manager.appendMessages(session.id, [userMessage("msg_user")]);
    const [message] = await ctx.manager.getTranscript(session.id);
    await ctx.manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });

    const original = await readFile(activeContextJson(ctx, session.id), "utf8");
    await unlink(activeContextJson(ctx, session.id));
    const missing = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(missing).includes("active_context_missing"));

    const active = JSON.parse(original) as {
      formatVersion: number;
      snapshot: { version: number };
    };
    active.snapshot.version = 9;
    await writeFile(
      activeContextJson(ctx, session.id),
      JSON.stringify(active),
      "utf8"
    );
    const mismatch = await ctx.manager.diagnose(session.id);
    assert.ok(
      mismatch.issues.some(
        (issue) => issue.code === "active_context_version_mismatch"
      )
    );
  } finally {
    await ctx.cleanup();
  }
});

test("reports checkpoint corruption and duplicate versions", async () => {
  const ctx = await setup();
  try {
    const session = await ctx.manager.create("world_1");
    await ctx.manager.appendMessages(session.id, [userMessage("msg_user")]);
    const [message] = await ctx.manager.getTranscript(session.id);
    await ctx.manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    await ctx.manager.saveCheckpoint(session.id, {
      reason: "manual",
      snapshot: {
        transcriptAnchor: 1,
        items: [{ message, transcriptSequence: 1 }],
        documentRefs: [],
      },
      removedMessageIds: [],
      preservedReferences: [],
      tokensBefore: 1,
      tokensAfter: 1,
    });

    const checkpointDir = join(sessionDir(ctx, session.id), "checkpoints");
    await writeFile(
      join(checkpointDir, "000000000099-ckpt_bad.json"),
      "{",
      "utf8"
    );
    const corrupted = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(corrupted).includes("checkpoint_invalid"));

    const validCheckpointJson = (await readFile(
      join(checkpointDir, "000000000002-ckpt_1.json"),
      "utf8"
    )) as string;

    const readSavedCheckpoint = () =>
      JSON.parse(validCheckpointJson) as {
        formatVersion: number;
        checkpoint: {
          id: string;
          sessionId: string;
          snapshot: Record<string, unknown> & {
            version: number;
            checkpointId: string;
          };
          [key: string]: unknown;
        };
      };

    const corruptVariants: Array<{
      name: string;
      file: string;
      mutate(checkpoint: {
        snapshot: Record<string, unknown>;
        [key: string]: unknown;
      }): void;
    }> = [
      {
        name: "checkpoint id does not match its file name",
        file: "000000000098-ckpt_mismatch.json",
        mutate(checkpoint) {
          checkpoint.id = "ckpt_other";
        },
      },
      {
        name: "checkpoint content is semantically invalid",
        file: "000000000097-ckpt_semantic.json",
        mutate(checkpoint) {
          checkpoint.id = "ckpt_semantic";
          checkpoint.sessionId = "ses_other";
          checkpoint.snapshot = {
            ...checkpoint.snapshot,
            version: 97,
            checkpointId: "ckpt_semantic",
          };
        },
      },
    ];

    for (const variant of corruptVariants) {
      const content = readSavedCheckpoint();
      variant.mutate(content.checkpoint);
      await writeFile(
        join(checkpointDir, variant.file),
        JSON.stringify(content),
        "utf8"
      );
      const diagnosis = await ctx.manager.diagnose(session.id);
      assert.ok(
        diagnosis.issues.some(
          (issue) =>
            issue.code === "checkpoint_invalid" &&
            issue.refs?.includes(variant.file) === true
        ),
        variant.name
      );
    }

    const collisionVersions = [95, 96];
    for (const version of collisionVersions) {
      const content = readSavedCheckpoint();
      content.checkpoint.id = "ckpt_shared";
      content.checkpoint.snapshot = {
        ...content.checkpoint.snapshot,
        version,
        checkpointId: "ckpt_shared",
      };
      await writeFile(
        join(
          checkpointDir,
          `${String(version).padStart(12, "0")}-ckpt_shared.json`
        ),
        JSON.stringify(content),
        "utf8"
      );
    }
    const collision = await ctx.manager.diagnose(session.id);
    const collidingFiles = collision.issues
      .filter(
        (issue) =>
          issue.code === "checkpoint_invalid" &&
          issue.refs?.some((ref) => ref.endsWith("-ckpt_shared.json")) === true
      )
      .flatMap((issue) => issue.refs ?? []);
    assert.deepEqual(
      collidingFiles,
      ["000000000096-ckpt_shared.json"],
      "only the higher-version colliding file is flagged"
    );

    const duplicateContent = readSavedCheckpoint();
    duplicateContent.checkpoint.id = "ckpt_dup";
    duplicateContent.checkpoint.snapshot.checkpointId = "ckpt_dup";
    await writeFile(
      join(checkpointDir, "000000000002-ckpt_dup.json"),
      JSON.stringify(duplicateContent),
      "utf8"
    );
    const duplicate = await ctx.manager.diagnose(session.id);
    assert.ok(
      issueCodes(duplicate).includes("duplicate_checkpoint_version")
    );
  } finally {
    await ctx.cleanup();
  }
});

test("reports run, turn, execution, and artifact issues", async () => {
  const ctx = await setup();
  try {
    const session = await ctx.manager.create("world_1");
    const turn = await ctx.manager.createTurn(session.id, {
      type: "user_input",
      content: "go",
    });
    const run = await ctx.manager.createRun(session.id, turn.id, "fast");

    const active = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(active).includes("non_terminal_run"));
    assert.ok(
      issueCodes(active).includes("non_terminal_turn_without_run") === false
    );

    await ctx.manager.updateRunStatus(session.id, run.id, "running");
    await ctx.manager.updateRunStatus(session.id, run.id, "completed");
    const mismatch = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(mismatch).includes("turn_run_state_mismatch"));

    await ctx.manager.createTurn(session.id, {
      type: "scheduled",
      reason: "tick",
    });
    const orphan = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(orphan).includes("non_terminal_turn_without_run"));

    const executionTurn = await ctx.manager.createTurn(session.id, {
      type: "scheduled",
      reason: "exec",
    });
    await ctx.manager.updateTurnStatus(
      session.id,
      executionTurn.id,
      "running"
    );
    const executionRun = await ctx.manager.createRun(
      session.id,
      executionTurn.id,
      "fast"
    );
    await ctx.manager.appendMessages(session.id, [
      assistantToolCall("msg_assistant", "call_1", undefined, {
        metadata: { sessionId: session.id, turnId: executionTurn.id, runId: executionRun.id },
      }),
    ]);
    await ctx.manager.recordExecutionRef({
      externalExecutionId: "exec_1",
      sessionId: session.id,
      turnId: executionTurn.id,
      runId: executionRun.id,
      toolCallId: "call_1",
      capability: "move_to",
      status: "running",
      startedAt: 1,
      updatedAt: 2,
    });
    const withExecution = await ctx.manager.diagnose(session.id);
    assert.ok(issueCodes(withExecution).includes("open_external_execution"));

    await writeFile(
      join(sessionDir(ctx, session.id), ".tmp-artifact"),
      "x",
      "utf8"
    );
    const withArtifact = await ctx.manager.diagnose(session.id);
    assert.ok(
      issueCodes(withArtifact).includes("temporary_artifact_present")
    );
  } finally {
    await ctx.cleanup();
  }
});

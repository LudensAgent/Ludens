import assert from "node:assert/strict";
import test from "node:test";

import type { ModelRequest } from "@ludens/core/protocol";
import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createLiveComposition,
  createLiveSkillCatalog,
  LIVE_BASE_SKILL_ID,
  LIVE_NAMESPACE,
} from "../fixtures/live-skill-composition.ts";
import {
  createQueuedProvider,
  createSessionWhenIdle,
  runWhenIdle,
  toolCall,
  toolResult,
} from "../fixtures/live-skill-test-helpers.ts";

function runtimeContextOf(request: ModelRequest | undefined): string {
  return (request?.messages ?? [])
    .filter((message) => (message.content ?? "").includes("<runtime_context>"))
    .map((message) => message.content ?? "")
    .join("\n");
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test("a read Skill contract persists once in the runtime context", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_query", "resource__query", {
        source: "capability",
        query: "observe",
        limit: 10,
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await createSessionWhenIdle(
      composition,
      "world-skill-usage"
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "query capabilities" },
    });
    assert.equal(
      runtimeContextOf(provider.requests.at(-1)).includes(
        "Skill contracts read in this Session"
      ),
      false,
      "a capability query does not confirm a contract"
    );

    const query = await toolResult(composition, session, "call_query");
    assert.equal(query.metadata?.toolResultStatus, "completed");
    const page = JSON.parse(query.content ?? "{}") as {
      entries: Array<{
        metadata?: { resourceProviderId?: string; documentId?: string };
      }>;
    };
    const found = page.entries.find((item) =>
      JSON.stringify(item).includes(LIVE_BASE_SKILL_ID)
    );
    const providerId = found?.metadata?.resourceProviderId;
    const documentId = found?.metadata?.documentId;
    assert.ok(
      providerId !== undefined && documentId !== undefined,
      "the capability page must carry the exact document ref"
    );
    const documentRef = {
      providerId,
      documentId,
      version: catalog.baseRef.version,
      contentHash: catalog.baseRef.contentHash,
    };

    provider.push(
      toolResponse([
        toolCall("call_read", "resource__read", {
          documentRef,
          mode: "exact",
        }),
      ]),
      textResponse("done")
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read the observe contract" },
    });
    const read = await toolResult(composition, session, "call_read");
    assert.equal(read.metadata?.toolResultStatus, "completed");

    const refLine = `${LIVE_NAMESPACE}/${LIVE_BASE_SKILL_ID}@${catalog.baseRef.version} #${catalog.baseRef.contentHash}`;
    const context = runtimeContextOf(provider.requests.at(-1));
    assert.match(context, /Skill contracts read in this Session/);
    assert.equal(countOf(context, refLine), 1);
    assert.match(context, /observe\(target: string\)/);

    // A later Run repeats the same exact read; the tail still lists one entry.
    provider.push(
      toolResponse([
        toolCall("call_read_again", "resource__read", {
          documentRef,
          mode: "exact",
        }),
      ]),
      textResponse("done")
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read it again" },
    });
    const again = await toolResult(composition, session, "call_read_again");
    assert.equal(again.metadata?.toolResultStatus, "completed");
    const after = runtimeContextOf(provider.requests.at(-1));
    assert.equal(countOf(after, refLine), 1);
  } finally {
    await composition.shutdown();
  }
});

import assert from "node:assert/strict";
import test from "node:test";

import type { ModelRequest } from "@ludensagent/core/protocol";
import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createControlledAdapter,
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

test("discovery and a rejected exact invocation retain input signatures without recording a document read", async () => {
  for (const source of ["mismatch", "unbound", "list"] as const) {
    const catalog = await createLiveSkillCatalog();
    const provider = createQueuedProvider();
    const composition = await createLiveComposition({
      catalog, provider,
      ...(source === "unbound" ? { adapter: createControlledAdapter({ implementation: null }) } : {}),
    });
    try {
      const session = await createSessionWhenIdle(composition, `world-${source}`);
      const call = source !== "mismatch"
        ? toolCall("list", "capability__list", { limit: 20 })
        : toolCall("mismatch", "skill__execute", { skill: catalog.baseRef, inputs: {} });
      provider.push(toolResponse([call]), textResponse("done"));
      await runWhenIdle(composition, { trigger: { type: "user_input", content: source } });
      const result = await toolResult(composition, session, call.id);
      if (source === "mismatch") {
        assert.match(result.content ?? "", /expected inputContract: observe\(target: string\)/);
      } else {
        const page: { items: Array<{ skill?: string; ref?: string; signature?: string; availability: string; availabilityReason?: string }> } =
          JSON.parse(result.content ?? "{}");
        const base = page.items.find(item => item.skill === LIVE_BASE_SKILL_ID);
        assert.ok(base, source);
        assert.match(base.ref ?? "", /^doc_[0-9a-f]{4}_\d+$/, source);
        assert.equal(base.signature, "observe(target: string)", source);
        assert.equal(base.availability, source === "unbound" ? "unknown" : "available", source);
        if (source === "unbound") assert.match(base.availabilityReason ?? "", /no trusted execution binding proof/);
      }
      const tail = runtimeContextOf(provider.requests.at(-1));
      if (source === "unbound") assert.doesNotMatch(tail, /Discovered skills in this Session/);
      else assert.match(tail, /Discovered skills in this Session[^]*observe[^\n]*target: string/, source);
      assert.doesNotMatch(tail, /Skill contracts read in this Session/, source);
    } finally {
      await composition.shutdown();
    }
  }
});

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
        ref?: string;
        metadata?: { resourceProviderId?: string };
      }>;
    };
    const found = page.entries.find((item) =>
      JSON.stringify(item).includes(LIVE_BASE_SKILL_ID)
    );
    const ref = found?.ref;
    assert.ok(
      ref !== undefined,
      "the capability page must carry a short document handle"
    );

    provider.push(
      toolResponse([
        toolCall("call_read", "resource__read", {
          ref,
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
    const readPayload = JSON.parse(read.content ?? "{}") as {
      ref?: string;
      entry?: { skill?: string };
    };
    const skillHandle = readPayload.entry?.skill;
    const docHandle = readPayload.ref;
    assert.equal(
      skillHandle,
      LIVE_BASE_SKILL_ID,
      "resource__read must project the unambiguous readable skill name"
    );
    assert.ok(
      docHandle !== undefined && /^doc_[0-9a-f]{4}_\d+$/.test(docHandle),
      "resource__read must project the boot-scoped doc handle"
    );

    const refLine = `- ${LIVE_BASE_SKILL_ID}(target: string) [ref: ${docHandle}]`;
    const context = runtimeContextOf(provider.requests.at(-1));
    assert.match(context, /Skill contracts read in this Session/);
    assert.equal(countOf(context, refLine), 1);
    assert.equal(context.includes("sha256:"), false);
    assert.match(context, /observe\(target: string\)/);

    // A later Run repeats the same exact read; the tail still lists one entry.
    provider.push(
      toolResponse([
        toolCall("call_read_again", "resource__read", {
          ref,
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

import assert from "node:assert/strict";
import test from "node:test";

import { createGameExtensionRegistry } from "@ludensagent/core/extensions/adapter-registry.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import type { KnowledgeProvider } from "@ludensagent/core/extensions/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { knowledgeEntry } from "../extensions/helpers.ts";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

interface ProviderState {
  entered: ReturnType<typeof deferred>;
  gate: ReturnType<typeof deferred>;
  finished?: ReturnType<typeof deferred>;
  mode: "wait" | "fast";
  content: string;
}

function provider(id: string, state: ProviderState): KnowledgeProvider {
  return {
    id,
    kind: "knowledge",
    scope: "general",
    async search() {
      state.entered.resolve();
      const captured = state.content;
      if (state.mode === "wait") {
        await state.gate.promise;
      }
      state.finished?.resolve();
      return {
        entries: [
          knowledgeEntry({
            id: `${id}_entry`,
            content: captured,
          }),
        ],
        references: [],
        truncated: false,
        completeness: "complete" as const,
        issues: [],
      };
    },
  };
}

test("an in-flight resource query blocks updates and late results stay out of the view", async () => {
  const tools = createToolRegistry();
  let generation = 0;
  const registry = createGameExtensionRegistry({
    sessionId: "ses_p7",
    access: { sessionId: "ses_p7", principalKey: "principal_p7" },
    tools,
    lifecycleGuard: {
      async tryExclusive(_change, commit) {
        return { status: "applied", value: await commit() };
      },
    },
    clock: () => 1_000,
    generateRequestId: () => `req_${++generation}`,
  });
  const firstState: ProviderState = {
    entered: deferred(),
    gate: deferred(),
    mode: "wait",
    content: "first committed fact",
  };
  const first = provider("knowledge_1", firstState);
  await registry.registerProvider(first);
  const committedGeneration = registry.getActive()?.generation;
  assert.equal(committedGeneration, 1);

  const query = registry.query(
    { source: "knowledge", query: "rules" },
    registry.createCallContext()
  );
  await firstState.entered.promise;

  const secondState: ProviderState = {
    entered: deferred(),
    gate: deferred(),
    mode: "fast",
    content: "second committed fact",
  };
  const second = provider("knowledge_2", secondState);
  let blocked: unknown;
  try {
    await registry.registerProvider(second);
  } catch (error) {
    blocked = error;
  }
  assert.equal(blocked instanceof ExtensionError, true);
  assert.equal(
    (blocked as ExtensionError).code,
    "activation_blocked"
  );
  assert.deepEqual(
    (blocked as ExtensionError).details?.blockers,
    [
      {
        kind: "inflight_query",
        reason: "a resource query is still in flight",
      },
    ]
  );

  firstState.gate.resolve();
  const result = await query;
  assert.equal(result.entries[0]?.content, "first committed fact");
  await registry.registerProvider(second);
  const afterRegister = registry.getActive()?.generation;
  assert.equal(afterRegister, 2);

  const controller = new AbortController();
  const lateState: ProviderState = {
    entered: deferred(),
    gate: deferred(),
    finished: deferred(),
    mode: "wait",
    content: "LATE FACT FROM A CANCELLED QUERY",
  };
  const late = provider("knowledge_3", lateState);
  await registry.registerProvider(late);
  const generationBeforeLate = registry.getActive()?.generation;
  const lateQuery = registry.query(
    { source: "knowledge", query: "late" },
    registry.createCallContext(controller.signal)
  );
  await lateState.entered.promise;
  controller.abort();
  await assert.rejects(
    lateQuery,
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "cancelled"
  );
  lateState.mode = "fast";
  lateState.content = "replacement fact";
  lateState.gate.resolve();
  await lateState.finished!.promise;

  assert.equal(registry.getActive()?.generation, generationBeforeLate);
  const nextState: ProviderState = {
    entered: deferred(),
    gate: deferred(),
    mode: "fast",
    content: "new committed fact",
  };
  await registry.registerProvider(provider("knowledge_4", nextState));
  assert.equal(
    registry.getActive()?.generation,
    generationBeforeLate! + 1
  );
  const afterCancellation = await registry.query(
    { source: "knowledge", query: "after" },
    registry.createCallContext()
  );
  assert.equal(
    afterCancellation.entries.some((entry) =>
      entry.content.includes("LATE FACT")
    ),
    false
  );
  await registry.shutdown();
});

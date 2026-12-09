import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import type {
  AgentBuildInput,
  AgentRequestBuilder,
} from "@ludensagent/core/agent/types.ts";
import type { ModelRequest } from "@ludensagent/core/protocol/model.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolExposureSnapshot } from "@ludensagent/core/tools/registry.ts";
import {
  createAgentHarness,
  runInputOf,
  textResponse,
} from "./helpers.ts";

function captureBuilder(captured: AgentBuildInput[]): AgentRequestBuilder {
  return {
    async build(input): Promise<ModelRequest> {
      captured.push(input);
      return {
        requestId: "mcall_1",
        model: "fake-model",
        messages: [
          {
            id: "msg_request",
            role: "user",
            content: "go",
            createdAt: 1,
            metadata: { sessionId: input.sessionId },
          },
        ],
        tools: input.tools,
        maxOutputTokens: 32,
        metadata: {
          sessionId: input.sessionId,
          turnId: input.turnId,
          runId: input.runId,
          modelCallId: "mcall_1",
        },
      };
    },
  };
}

test("agent loop passes exposure guidance from the same tool snapshot", async () => {
  const cases: Array<{
    name: string;
    guidance?: string;
    expected: string | undefined;
  }> = [
    { name: "with guidance", guidance: "PACKAGE GUIDE", expected: "PACKAGE GUIDE" },
    { name: "without guidance", expected: undefined },
  ];

  for (const testCase of cases) {
    const captured: AgentBuildInput[] = [];
    const builder = captureBuilder(captured);
    const harness = await createAgentHarness({
      responses: [textResponse("done")],
      requestBuilder: builder,
    });
    try {
      const baseSnapshot = harness.registry.snapshot();
      const exposure: ToolExposureSnapshot = {
        ...baseSnapshot,
        exposure: {
          revision: 1,
          packages: [
            { id: "pkg", version: "1.0.0", contentHash: "hash" },
          ],
          diagnostics: [],
          ...(testCase.guidance === undefined
            ? {}
            : { guidance: testCase.guidance }),
        },
      };
      const tools: ToolRegistry = {
        ...harness.registry,
        snapshot: () => exposure,
      };
      const loop = createAgentLoop({
        sessions: harness.manager,
        tools,
        dispatcher: harness.dispatcher,
        provider: harness.provider,
        requestBuilder: builder,
      });

      const result = await loop.run(
        runInputOf(harness),
        new AbortController().signal
      );

      assert.equal(result.endReason, "final_response", testCase.name);
      assert.equal(captured.length, 1, testCase.name);
      assert.deepEqual(
        captured[0]!.tools.map((tool) => tool.name),
        [],
        testCase.name
      );
      assert.equal(
        captured[0]!.toolGuidance,
        testCase.expected,
        testCase.name
      );
    } finally {
      await harness.cleanup();
    }
  }
});

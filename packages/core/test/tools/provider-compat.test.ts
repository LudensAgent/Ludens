import assert from "node:assert/strict";
import test from "node:test";

import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { toOpenAiChatRequest } from "@ludensagent/core/providers/openai-chat-mapper.ts";
import { ToolError } from "@ludensagent/core/tools/errors.ts";
import { registerExampleTools } from "@ludensagent/core/tools/examples/index.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { baseRequest } from "../helpers.ts";
import { testTool } from "./helpers.ts";

test("registry definitions are accepted by provider request validation", () => {
  const registry = createToolRegistry();
  registerExampleTools(registry);
  registry.register(
    testTool({ name: "example__hidden", availability: "unavailable" })
  );

  const definitions = registry.definitions();
  const request = baseRequest({ tools: definitions });
  assert.doesNotThrow(() => validateModelRequest(request));
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    ["example__add", "example__echo", "example__sleep"]
  );
});

test("definitions map to OpenAI-compatible tools without runtime fields", () => {
  const registry = createToolRegistry();
  registerExampleTools(registry);
  const request = baseRequest({ tools: registry.definitions() });
  const body = toOpenAiChatRequest(request);

  assert.ok(Array.isArray(body.tools));
  assert.deepEqual(
    body.tools?.map((tool) => tool.function.name),
    ["example__add", "example__echo", "example__sleep"]
  );
  for (const tool of body.tools ?? []) {
    assert.deepEqual(Object.keys(tool.function).sort(), [
      "description",
      "name",
      "parameters",
    ]);
  }
});

test("registry and OpenAI mapper agree on the tool-name boundary", () => {
  const acceptedName = "a".repeat(64);
  const registry = createToolRegistry();
  assert.doesNotThrow(() =>
    registry.register(testTool({ name: acceptedName }))
  );
  const acceptedRequest = baseRequest({ tools: registry.definitions() });
  assert.doesNotThrow(() => validateModelRequest(acceptedRequest));
  assert.doesNotThrow(() => toOpenAiChatRequest(acceptedRequest));

  const rejectedNames = ["a".repeat(65), "bad.name", "bad:name"];
  for (const name of rejectedNames) {
    assert.throws(
      () => createToolRegistry().register(testTool({ name })),
      (error: unknown) =>
        error instanceof ToolError && error.code === "invalid_tool_name",
      `registry rejects ${name}`
    );
    const request = baseRequest({
      tools: [{ name, description: "x", parameters: { type: "object" } }],
    });
    // validateModelRequest only checks non-emptiness; the mapper owns the wire rule.
    assert.doesNotThrow(() => validateModelRequest(request));
    assert.throws(
      () => toOpenAiChatRequest(request),
      (error: unknown) =>
        isProviderError(error) && error.code === "invalid_request",
      `mapper rejects ${name}`
    );
  }
});

test("runtime-only fields never reach the provider payload", () => {
  const runtimeTool: RegisteredTool = testTool({
    name: "test__runtime_fields",
    metadata: { origin: "test" },
    permissions: ["secret:scope"],
    timeoutMs: 50,
  });
  const registry = createToolRegistry();
  registry.register(runtimeTool);

  const request = baseRequest({ tools: registry.definitions() });
  const serialized = JSON.stringify(toOpenAiChatRequest(request));

  assert.doesNotMatch(serialized, /secret:scope/);
  assert.doesNotMatch(serialized, /origin/);
  assert.doesNotMatch(serialized, /timeout/);
  assert.doesNotMatch(serialized, /handler/);
});

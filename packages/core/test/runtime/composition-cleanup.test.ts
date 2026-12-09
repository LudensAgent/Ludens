import assert from "node:assert/strict";
import test from "node:test";

import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type {
  ExecutionPort,
  ExternalExecutionEvent,
} from "@ludensagent/core/execution/types.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludensagent/core/extensions/types.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import { isMindRuntimeError } from "@ludensagent/core/runtime/errors.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { TOOL_PACKAGE_TOOL_NAMES } from "@ludensagent/core/tool-packages/index.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { createFakeProvider } from "../agent/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import { createRuntimeHarness } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 2,
  },
});

const binding: ResourceBinding = {
  adapterId: "adapter_cleanup",
  worldKey: "world_cleanup",
  executionBindingKey: "exec_cleanup",
};

function adapterWithTools(
  tools: readonly RegisteredTool[],
  shutdown: () => Promise<void>,
  executionPort?: ExecutionPort
): GameAdapterPort {
  const adapter: GameAdapterPort = {
    manifest: {
      adapterId: "adapter_cleanup",
      gameId: "game_cleanup",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: [],
    },
    getToolProviders: () => [{ getTools: () => [...tools] }],
    shutdown,
  };
  if (executionPort !== undefined) {
    return {
      ...adapter,
      getExecutionPort: () => executionPort,
    };
  }
  return adapter;
}

function trackedPort(): {
  port: ExecutionPort;
  listeners: () => number;
  subscribes: () => number;
} {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  let subscribes = 0;
  return {
    listeners: () => listeners.size,
    subscribes: () => subscribes,
    port: {
      binding: {
        portId: "port_cleanup",
        scopeId: "scope_cleanup",
      },
      async start() {
        return {
          kind: "rejected",
          code: "not_used",
          reason: "not used in this test",
        };
      },
      async getStatus() {
        return { kind: "unknown", reason: "not used in this test" };
      },
      async cancel() {
        return { kind: "requested" };
      },
      subscribe(listener) {
        subscribes += 1;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

test("composition failure releases adapter and execution resources", async () => {
  let adapterShutdowns = 0;
  const tracked = trackedPort();
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      adapter: {
        adapter: adapterWithTools(
          [
            testTool({
              name: TOOL_PACKAGE_TOOL_NAMES.load,
            }),
          ],
          async () => {
            adapterShutdowns += 1;
          },
          tracked.port
        ),
        binding: {
          ...binding,
          executionBindingKey: deriveExecutionBindingKey(tracked.port.binding),
        },
        principalKey: "user_cleanup",
      },
      execution: {
        journal: createInMemoryExecutionJournal(),
      },
      toolPackages: {
        mode: "progressive",
        packages: [],
      },
    }
  );
  try {
    const runtime = createMindRuntimeInst(harness.options);
    await assert.rejects(
      runtime.createSession({ worldSessionId: "world_cleanup" }),
      (error: unknown) => {
        assert.ok(isMindRuntimeError(error));
        assert.equal(error.code, "invalid_configuration");
        assert.match(error.message, /tool disclosure configuration is invalid/);
        return true;
      }
    );
    assert.equal(adapterShutdowns, 1);
    assert.equal(tracked.subscribes(), 1);
    assert.equal(tracked.listeners(), 0);
    await runtime.shutdown();
  } finally {
    await harness.cleanup();
  }
});

test("composition cleanup failure preserves the original error", async () => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      adapter: {
        adapter: adapterWithTools(
          [testTool({ name: TOOL_PACKAGE_TOOL_NAMES.unload })],
          async () => {
            throw new Error("adapter shutdown boom");
          }
        ),
        binding,
        principalKey: "user_cleanup",
      },
      toolPackages: {
        mode: "progressive",
        packages: [],
      },
    }
  );
  try {
    const runtime = createMindRuntimeInst(harness.options);
    await assert.rejects(
      runtime.createSession({ worldSessionId: "world_cleanup" }),
      (error: unknown) => {
        assert.ok(isMindRuntimeError(error));
        assert.equal(error.code, "invalid_configuration");
        assert.match(error.message, /tool disclosure configuration is invalid/);
        assert.match(error.message, /composition cleanup failed/);
        assert.match(error.message, /adapter shutdown boom/);
        return true;
      }
    );
    await runtime.shutdown();
  } finally {
    await harness.cleanup();
  }
});

test("a corrected composition can be retried without leftover listeners", async () => {
  const tracked = trackedPort();
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      adapter: {
        adapter: adapterWithTools(
          [testTool({ name: TOOL_PACKAGE_TOOL_NAMES.discover })],
          async () => undefined,
          tracked.port
        ),
        binding: {
          ...binding,
          executionBindingKey: deriveExecutionBindingKey(
            tracked.port.binding
          ),
        },
        principalKey: "user_cleanup",
      },
      execution: {
        journal: createInMemoryExecutionJournal(),
      },
      toolPackages: {
        mode: "progressive",
        packages: [],
      },
    }
  );
  let first: ReturnType<typeof createMindRuntimeInst> | undefined;
  let second: ReturnType<typeof createMindRuntimeInst> | undefined;
  try {
    first = createMindRuntimeInst(harness.options);
    await assert.rejects(
      first.createSession({ worldSessionId: "world_cleanup" })
    );
    assert.equal(tracked.subscribes(), 1);
    assert.equal(tracked.listeners(), 0);
    await first.shutdown();

    second = createMindRuntimeInst({
      ...harness.options,
      adapter: {
        adapter: adapterWithTools([], async () => undefined, tracked.port),
        binding: {
          ...binding,
          executionBindingKey: deriveExecutionBindingKey(
            tracked.port.binding
          ),
        },
        principalKey: "user_cleanup",
      },
    });
    const session = await second.createSession({
      worldSessionId: "world_cleanup",
    });
    assert.ok(session.id.length > 0);
    assert.equal(tracked.subscribes(), 2);
    assert.equal(tracked.listeners(), 1);
    await second.shutdown();
    assert.equal(tracked.listeners(), 0);
  } finally {
    await first?.shutdown();
    await second?.shutdown();
    await harness.cleanup();
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import { createProviderRegistry } from "@ludensagent/core/providers/provider-registry.ts";

function createProvider(id: string): ModelProvider {
  return {
    id,
    async generate() {
      throw new Error("not used in registry tests");
    },
  };
}

function assertRegistryError(code: string) {
  return (error: unknown): boolean => {
    assert.equal(isProviderError(error), true);
    if (!isProviderError(error)) {
      return false;
    }
    assert.equal(error.code, code);
    return true;
  };
}

test("registers, reads, requires, and lists providers", () => {
  const registry = createProviderRegistry();
  const provider = createProvider("test");

  registry.register(provider);

  assert.equal(registry.get("test"), provider);
  assert.equal(registry.require("test"), provider);
  assert.deepEqual(registry.list(), [provider]);

  const list = registry.list();
  list.length = 0;
  assert.equal(registry.list().length, 1);
});

test("rejects duplicate, missing, and empty provider ids", () => {
  const registry = createProviderRegistry();
  registry.register(createProvider("test"));

  assert.throws(
    () => registry.register(createProvider("test")),
    assertRegistryError("provider_already_registered")
  );
  assert.throws(
    () => registry.require("missing"),
    assertRegistryError("provider_not_found")
  );
  assert.throws(
    () => registry.register(createProvider("")),
    assertRegistryError("configuration")
  );
});

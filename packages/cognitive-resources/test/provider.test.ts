import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DomainProviderError,
  isDomainProviderError,
  parseDomainProviderIdentity,
  parseDomainProviderIdentityFor,
  parseProviderHealth,
  parseProviderLifecycleState,
  parseProviderLifecycleStateFor,
  type DomainProvider,
  type DomainProviderIdentity,
  type ProviderDomain,
  type ProviderLifecycleState,
} from "@ludensagent/cognitive-resources/contracts";

function identity(domain: ProviderDomain = "memory") {
  return {
    providerId: `${domain}:fixture`,
    domain,
    implementationVersion: "1.2.3",
    contractVersion: "0.1.0",
  };
}

function expectInvalid(
  action: () => unknown,
  path: string,
  caseId: string,
): void {
  try {
    action();
  } catch (error) {
    assert.ok(
      error instanceof DomainProviderError,
      `${caseId}: expected DomainProviderError`,
    );
    assert.equal(error.code, "invalid_input", `${caseId}: code`);
    assert.equal(
      String(error.details?.field ?? "").startsWith(path),
      true,
      `${caseId}: field path`,
    );
    return;
  }
  assert.fail(`${caseId}: expected invalid_input`);
}

test("provider identity is stable and domain-scoped", () => {
  const memory = parseDomainProviderIdentity(identity("memory"));
  const knowledge = parseDomainProviderIdentity(identity("knowledge"));
  assert.deepEqual(memory, identity("memory"));
  assert.equal(memory.domain, "memory");
  assert.equal(knowledge.domain, "knowledge");
  assert.ok(Object.isFrozen(memory));
});

test("explicit expected-domain parsers bind future domains without widening defaults", () => {
  const expectedDomain = "fixture.spatial" as const;
  const rawIdentity = {
    providerId: "fixture.spatial:facts",
    domain: expectedDomain,
    implementationVersion: "0.1.0",
    contractVersion: "0.1.0",
  };
  const parsed: DomainProviderIdentity<typeof expectedDomain> =
    parseDomainProviderIdentityFor(rawIdentity, expectedDomain);
  assert.deepEqual(parsed, rawIdentity);
  assert.ok(Object.isFrozen(parsed));

  const provider: DomainProvider<typeof expectedDomain> = {
    identity: parsed,
    async health() {
      return { status: "healthy" };
    },
  };
  assert.equal(provider.identity.domain, expectedDomain);
  assert.equal(provider.close, undefined);

  const rawLifecycle = {
    providerId: "fixture.spatial:facts",
    domain: expectedDomain,
    status: "active",
  };
  const lifecycle: ProviderLifecycleState<typeof expectedDomain> =
    parseProviderLifecycleStateFor(rawLifecycle, expectedDomain);
  assert.deepEqual(lifecycle, rawLifecycle);

  expectInvalid(
    () => parseDomainProviderIdentity(rawIdentity),
    "identity.domain",
    "default identity parser rejects future domain",
  );
  expectInvalid(
    () => parseProviderLifecycleState(rawLifecycle),
    "lifecycle.domain",
    "default lifecycle parser rejects future domain",
  );
  expectInvalid(
    () =>
      parseDomainProviderIdentityFor(
        rawIdentity,
        "fixture.construction",
      ),
    "identity.domain",
    "expected domain mismatch",
  );
  expectInvalid(
    () =>
      parseProviderLifecycleStateFor(
        rawLifecycle,
        "fixture.construction",
      ),
    "lifecycle.domain",
    "expected lifecycle domain mismatch",
  );
  expectInvalid(
    () => parseDomainProviderIdentityFor(rawIdentity, ""),
    "expectedDomain",
    "empty expected domain",
  );
  expectInvalid(
    () => parseDomainProviderIdentityFor(rawIdentity, " fixture.spatial"),
    "identity.domain",
    "expected domain is compared exactly",
  );
  expectInvalid(
    () =>
      parseDomainProviderIdentityFor(
        { ...rawIdentity, extra: true },
        expectedDomain,
      ),
    "identity.extra",
    "expected-domain parser still rejects unknown fields",
  );
});

test("composition-owned lifecycle states cover every stage", () => {
  const statuses = [
    "constructed",
    "initialized",
    "registered",
    "active",
    "degraded",
    "unavailable",
    "deactivated",
    "closed",
  ] as const;
  for (const status of statuses) {
    assert.deepEqual(
      parseProviderLifecycleState({
        providerId: "memory:fixture",
        domain: "memory",
        status,
      }),
      { providerId: "memory:fixture", domain: "memory", status },
    );
  }
});

test("provider health distinguishes healthy, degraded and unavailable", () => {
  assert.deepEqual(parseProviderHealth({ status: "healthy" }), {
    status: "healthy",
  });
  assert.deepEqual(
    parseProviderHealth({ status: "degraded", reason: "slow index" }),
    { status: "degraded", reason: "slow index" },
  );
  assert.deepEqual(parseProviderHealth({ status: "unavailable" }), {
    status: "unavailable",
  });
  assert.ok(Object.isFrozen(parseProviderHealth({ status: "healthy" })));
});

test("all domain provider error codes are closed and retryability is explicit", () => {
  const codes = [
    "invalid_input",
    "not_found",
    "permission_denied",
    "provider_unavailable",
    "provider_degraded",
    "timeout",
    "cancelled",
    "storage_error",
    "source_unavailable",
    "stale_reference",
    "unsupported_operation",
  ] as const;
  for (const code of codes) {
    const error = new DomainProviderError(code, code, {
      retryable: code === "provider_unavailable",
    });
    assert.equal(error.code, code);
    assert.equal(isDomainProviderError(error), true);
    assert.equal(
      error.retryable,
      code === "provider_unavailable",
      `${code}: retryable is explicit`,
    );
  }
});

test("invalid provider identity and health values fail with field paths", () => {
  const cases: readonly {
    id: string;
    path: string;
    run: () => unknown;
  }[] = [
    {
      id: "identity not object",
      path: "identity",
      run: () => parseDomainProviderIdentity(null),
    },
    {
      id: "identity unknown domain",
      path: "identity.domain",
      run: () =>
        parseDomainProviderIdentity({ ...identity(), domain: "world" }),
    },
    {
      id: "identity lifecycle is not identity",
      path: "identity.lifecycleStatus",
      run: () =>
        parseDomainProviderIdentity({
          ...identity(),
          lifecycleStatus: "active",
        }),
    },
    {
      id: "identity missing provider",
      path: "identity.providerId",
      run: () =>
        parseDomainProviderIdentity({
          ...identity(),
          providerId: "",
        }),
    },
    {
      id: "identity unknown field",
      path: "identity.extra",
      run: () =>
        parseDomainProviderIdentity({ ...identity(), extra: true }),
    },
    {
      id: "identity provider precedence over domain",
      path: "identity.providerId",
      run: () =>
        parseDomainProviderIdentity({
          ...identity(),
          providerId: "",
          domain: "world",
        }),
    },
    {
      id: "lifecycle unknown status",
      path: "lifecycle.status",
      run: () =>
        parseProviderLifecycleState({
          providerId: "memory:fixture",
          domain: "memory",
          status: "running",
        }),
    },
    {
      id: "lifecycle unknown field",
      path: "lifecycle.identity",
      run: () =>
        parseProviderLifecycleState({
          providerId: "memory:fixture",
          domain: "memory",
          status: "active",
          identity: true,
        }),
    },
    {
      id: "lifecycle provider precedence over domain",
      path: "lifecycle.providerId",
      run: () =>
        parseProviderLifecycleState({
          providerId: "",
          domain: "world",
          status: "running",
        }),
    },
    {
      id: "health unknown status",
      path: "health.status",
      run: () => parseProviderHealth({ status: "ok" }),
    },
    {
      id: "health empty reason",
      path: "health.reason",
      run: () =>
        parseProviderHealth({ status: "degraded", reason: "" }),
    },
    {
      id: "health unknown field",
      path: "health.extra",
      run: () => parseProviderHealth({ status: "healthy", extra: 1 }),
    },
  ];
  for (const entry of cases) {
    expectInvalid(entry.run, entry.path, entry.id);
  }
});

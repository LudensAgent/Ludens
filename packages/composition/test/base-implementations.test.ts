import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BaseImplementationError,
  createPackageBaseImplementations,
} from "@ludensagent/composition/base-implementations";
import type { ExactSkillView, SkillRegistry } from "@ludensagent/capabilities/registry";
import type { PackageRecord } from "@ludensagent/composition/packages/types";

type BaseRegistration = NonNullable<ExactSkillView["baseRegistration"]>;

const REF = {
  namespace: "gridworld",
  skillId: "grid.move",
  version: "1.0.0",
  contentHash: "sha256:abc",
};

function packageRecord(): PackageRecord {
  return {
    packageId: "ludens.gridworld",
    packageVersion: "1.0.0",
    adapterId: "gridworld",
    moduleId: "@ludensagent/gridworld-adapter",
    runtimeVersion: "0.1.0",
    moduleDigest: "sha256:m",
    manifestDigest: "sha256:f",
    state: "enabled",
    steps: [],
    knowledgeDomains: [],
    contractRefs: [],
    baseRegistrations: [
      {
        skillRef: REF,
        registrationId: "registration-1",
        releaseStatus: "published",
      },
    ],
    history: [],
  };
}

function baseRegistration(
  overrides: Partial<BaseRegistration> = {}
): BaseRegistration {
  return {
    registrationId: "registration-1",
    ref: REF,
    providerId: "ludens.gridworld",
    providerRegistrationRevision: "r1",
    contract: { id: "grid.contract", version: "1.0.0" },
    implementation: {
      implementationId: "gridworld.move",
      implementationVersion: "1.0.0",
      bindingKey: "gridworld/base/move_step",
    },
    status: "registered",
    registeredBy: "operator",
    source: "test",
    registeredAt: "2026-11-20T00:00:00.000Z",
    aggregateRevision: 1,
    ...overrides,
  };
}

function registryReturning(
  baseRegistration: BaseRegistration | null
): SkillRegistry {
  return {
    async getExact(): Promise<ExactSkillView> {
      return {
        definition: {} as ExactSkillView["definition"],
        baseRegistration,
        releases: [],
        lifecycle: [],
        defaultReleaseId: null,
        aggregateRevision: 1,
      };
    },
  } as unknown as SkillRegistry;
}

describe("base implementation catalog", () => {
  it("builds identity-only entries from exact registrations and throws on invoke", async () => {
    const catalog = await createPackageBaseImplementations({
      registry: registryReturning(baseRegistration()),
      record: packageRecord(),
      actorId: "composition:test",
    });
    assert.equal(catalog.entries.length, 1);
    assert.deepEqual(catalog.entries[0].identity, {
      registrationId: "registration-1",
      providerRegistrationRevision: "r1",
      bindingKey: "gridworld/base/move_step",
      implementationId: "gridworld.move",
      implementationVersion: "1.0.0",
    });
    await assert.rejects(
      catalog.entries[0].invoke({} as never),
      (error: unknown) => {
        assert.ok(error instanceof BaseImplementationError);
        assert.equal(error.code, "not_bound");
        return true;
      }
    );
  });

  it("fails closed on a missing or mismatched registration", async () => {
    await assert.rejects(
      createPackageBaseImplementations({
        registry: registryReturning(null),
        record: packageRecord(),
        actorId: "composition:test",
      }),
      (error: unknown) => {
        assert.ok(error instanceof BaseImplementationError);
        assert.equal(error.code, "missing_registration");
        return true;
      }
    );
    await assert.rejects(
      createPackageBaseImplementations({
        registry: registryReturning(
          baseRegistration({ registrationId: "other" })
        ),
        record: packageRecord(),
        actorId: "composition:test",
      }),
      (error: unknown) => {
        assert.ok(error instanceof BaseImplementationError);
        assert.equal(error.code, "registration_mismatch");
        return true;
      }
    );
  });
});

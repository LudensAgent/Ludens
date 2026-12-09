import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  AgentProfile,
  ProfileSecret,
  ProfileStore,
  SessionSpecStore,
} from "@ludensagent/composition/profiles";
import type { SessionStateStore } from "@ludensagent/composition/session-state";
import {
  createRouteTable,
  type RequestContext,
} from "@ludensagent/control-plane/http";
import { createProfileRoutes } from "@ludensagent/control-plane/profile-routes";

const PROFILE: AgentProfile = {
  profileId: "alpha",
  displayName: "Alpha",
  persona: "I am patient.",
  models: {
    provider: { providerId: "openai" },
    fast: "fast",
    deliberate: "deliberate",
  },
  memoryScope: "per_world",
  createdAt: "2026-01-01T00:00:00.000Z",
  revision: 1,
};

function context(body: unknown): RequestContext {
  const raw = JSON.stringify(body);
  return {
    method: "PUT",
    pathname: "/api/v1/profiles/alpha",
    url: new URL("http://localhost/api/v1/profiles/alpha"),
    params: { profileId: "alpha" },
    body,
    rawBody: raw,
    headers: {},
    requestId: "req",
    actor: "operator",
  };
}

function fakeProfiles(options: {
  readonly previousSecret: ProfileSecret | null;
  readonly failFirstSecretWrite: boolean;
  readonly failRollback?: boolean;
  readonly calls: ProfileSecret[];
  readonly removed: string[];
}): ProfileStore {
  let failed = false;
  return {
    async create() {
      return PROFILE;
    },
    async update() {
      return { ...PROFILE, revision: 2 };
    },
    async get() {
      return PROFILE;
    },
    async list() {
      return [PROFILE];
    },
    async setSecret(_profileId, secret) {
      options.calls.push(secret);
      if (options.failFirstSecretWrite && !failed) {
        failed = true;
        throw new Error("secret write failed");
      }
      if (options.failRollback === true) {
        throw new Error("rollback failed");
      }
    },
    async getSecret() {
      return options.previousSecret;
    },
    async remove() {
      options.removed.push("alpha");
      if (options.failRollback === true) {
        throw new Error("rollback failed");
      }
      return true;
    },
  };
}

const SPECS = {
  async list() {
    return [];
  },
} as unknown as SessionSpecStore;
const STATES = {
  async list() {
    return [];
  },
} as unknown as SessionStateStore;

function handlerFor(profiles: ProfileStore) {
  const table = createRouteTable(
    createProfileRoutes({ profiles, specs: SPECS, states: STATES })
  );
  const match = table.match("PUT", "/api/v1/profiles/alpha");
  assert.equal(match.kind, "matched");
  if (match.kind !== "matched") {
    throw new Error("route missing");
  }
  return match.route.handler;
}

describe("profile secret rollback", () => {
  it("restores the previous secret when the update write fails", async () => {
    const calls: ProfileSecret[] = [];
    const profiles = fakeProfiles({
      previousSecret: { apiKey: "old-key" },
      failFirstSecretWrite: true,
      calls,
      removed: [],
    });
    await assert.rejects(
      async () => {
        await handlerFor(profiles)(
          context({
            revision: 1,
            profile: { ...PROFILE },
            secret: { apiKey: "new-key" },
          })
        );
      },
      /secret write failed/
    );
    assert.deepEqual(calls, [
      { apiKey: "new-key" },
      { apiKey: "old-key" },
    ]);
  });

  it("clears a secret that did not exist before a failed update", async () => {
    const calls: ProfileSecret[] = [];
    const profiles = fakeProfiles({
      previousSecret: null,
      failFirstSecretWrite: true,
      calls,
      removed: [],
    });
    await assert.rejects(
      async () => {
        await handlerFor(profiles)(
          context({
            revision: 1,
            profile: { ...PROFILE },
            secret: { apiKey: "new-key" },
          })
        );
      },
      /secret write failed/
    );
    assert.deepEqual(calls, [{ apiKey: "new-key" }, {}]);
  });

  it("keeps the original error when rollback itself fails", async () => {
    const profiles = fakeProfiles({
      previousSecret: null,
      failFirstSecretWrite: true,
      failRollback: true,
      calls: [],
      removed: [],
    });
    await assert.rejects(
      async () => {
        await handlerFor(profiles)(
          context({
            revision: 1,
            profile: { ...PROFILE },
            secret: { apiKey: "new-key" },
          })
        );
      },
      /secret write failed/
    );
    const postProfiles = fakeProfiles({
      previousSecret: null,
      failFirstSecretWrite: true,
      failRollback: true,
      calls: [],
      removed: [],
    });
    const table = createRouteTable(
      createProfileRoutes({ profiles: postProfiles, specs: SPECS, states: STATES })
    );
    const match = table.match("POST", "/api/v1/profiles");
    assert.equal(match.kind, "matched");
    if (match.kind !== "matched") {
      throw new Error("route missing");
    }
    await assert.rejects(
      async () => {
        await match.route.handler(
          context({
            profile: { ...PROFILE },
            secret: { apiKey: "new-key" },
          })
        );
      },
      /secret write failed/
    );
  });

  it("keeps the original error when restoring an old secret fails", async () => {
    const calls: ProfileSecret[] = [];
    const profiles = fakeProfiles({
      previousSecret: { apiKey: "old-key" },
      failFirstSecretWrite: true,
      failRollback: true,
      calls,
      removed: [],
    });
    await assert.rejects(
      async () => {
        await handlerFor(profiles)(
          context({
            revision: 1,
            profile: { ...PROFILE },
            secret: { apiKey: "new-key" },
          })
        );
      },
      /secret write failed/
    );
    assert.deepEqual(calls, [
      { apiKey: "new-key" },
      { apiKey: "old-key" },
    ]);
  });

  it("removes a newly created Profile when its secret write fails", async () => {
    const calls: ProfileSecret[] = [];
    const removed: string[] = [];
    const profiles = fakeProfiles({
      previousSecret: null,
      failFirstSecretWrite: true,
      calls,
      removed,
    });
    const table = createRouteTable(
      createProfileRoutes({ profiles, specs: SPECS, states: STATES })
    );
    const match = table.match("POST", "/api/v1/profiles");
    assert.equal(match.kind, "matched");
    if (match.kind !== "matched") {
      throw new Error("route missing");
    }
    await assert.rejects(
      async () => {
        await match.route.handler(
          context({
            profile: { ...PROFILE },
            secret: { apiKey: "new-key" },
          })
        );
      },
      /secret write failed/
    );
    assert.deepEqual(removed, ["alpha"]);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AUTH,
  deleteJson,
  errorCodeOf as errorCode,
  postJson,
  profileDraft,
  putJson,
  startApp,
  stopApp,
  type AppHarness,
} from "./app-harness.ts";

async function createProfile(
  harness: AppHarness,
  overrides: Record<string, unknown> = {},
  secret?: Record<string, unknown>
): Promise<Response> {
  return postJson(
    harness.url,
    "/api/v1/profiles",
    {
      profile: profileDraft(overrides),
      ...(secret === undefined ? {} : { secret }),
    }
  );
}

describe("profile routes", { timeout: 15_000 }, () => {
  it("creates, reads, updates and lists profiles without secrets", async () => {
    const harness = await startApp();
    try {
      const created = await createProfile(harness, {}, { apiKey: "sk-test" });
      assert.equal(created.status, 201);
      const createdBody = (await created.json()) as Record<string, unknown>;
      assert.equal(createdBody.hasApiKey, true);
      assert.equal(createdBody.revision, 1);
      assert.equal("apiKey" in createdBody, false);

      const fetched = await fetch(`${harness.url}/api/v1/profiles/alpha`, {
        headers: AUTH,
      });
      assert.equal(fetched.status, 200);
      const fetchedBody = (await fetched.json()) as Record<string, unknown>;
      assert.equal(fetchedBody.hasApiKey, true);
      assert.equal(JSON.stringify(fetchedBody).includes("sk-test"), false);

      const updated = await putJson(
        harness.url,
        "/api/v1/profiles/alpha",
        {
          revision: 1,
          profile: profileDraft({ persona: "I am patient." }),
        }
      );
      assert.equal(updated.status, 200);
      const updatedBody = (await updated.json()) as Record<string, unknown>;
      assert.equal(updatedBody.revision, 2);
      assert.equal(updatedBody.persona, "I am patient.");

      const withSecret = await putJson(
        harness.url,
        "/api/v1/profiles/alpha",
        {
          revision: 2,
          profile: profileDraft({ persona: "I am patient." }),
          secret: { apiKey: "new-key" },
        }
      );
      assert.equal(withSecret.status, 200);
      assert.equal(
        ((await withSecret.json()) as Record<string, unknown>).hasApiKey,
        true
      );

      const stale = await putJson(
        harness.url,
        "/api/v1/profiles/alpha",
        { revision: 1, profile: profileDraft() }
      );
      assert.equal(stale.status, 409);
      assert.equal(errorCode(await stale.json()), "revision_conflict");

      await createProfile(harness, { profileId: "beta" });
      const first = await fetch(`${harness.url}/api/v1/profiles?limit=1`, {
        headers: AUTH,
      });
      const firstPage = (await first.json()) as {
        items: unknown[];
        nextCursor?: string;
      };
      assert.equal(firstPage.items.length, 1);
      assert.equal(typeof firstPage.nextCursor, "string");
      const second = await fetch(
        `${harness.url}/api/v1/profiles?limit=1&cursor=${firstPage.nextCursor}`,
        { headers: AUTH }
      );
      const secondPage = (await second.json()) as { items: unknown[] };
      assert.equal(secondPage.items.length, 1);
    } finally {
      await stopApp(harness);
    }
  });

  it("refuses to delete a Profile referenced by a Session", async () => {
    const harness = await startApp();
    try {
      await createProfile(harness);
      await harness.app.specs.create(
        {
          sessionKey: "session-1",
          profileId: "alpha",
          profileRevision: 1,
          packageId: "ludens.gridworld",
          connection: { seed: 7 },
          worldKey: "world-1",
          limits: {},
          grants: { allowedNamespaces: ["gridworld"] },
          driver: {},
        },
        { profileId: "alpha", memoryScope: "per_world", revision: 1 }
      );
      const blocked = await deleteJson(
        harness.url,
        "/api/v1/profiles/alpha"
      );
      assert.equal(blocked.status, 409);
      assert.equal(errorCode(await blocked.json()), "profile_in_use");

      await createProfile(harness, { profileId: "beta" });
      const stale = await deleteJson(
        harness.url,
        "/api/v1/profiles/beta?revision=9"
      );
      assert.equal(stale.status, 409);
      assert.equal(errorCode(await stale.json()), "revision_conflict");
      const removed = await deleteJson(
        harness.url,
        "/api/v1/profiles/beta?revision=1"
      );
      assert.equal(removed.status, 200);
      const missing = await fetch(`${harness.url}/api/v1/profiles/beta`, {
        headers: AUTH,
      });
      assert.equal(missing.status, 404);
    } finally {
      await stopApp(harness);
    }
  });

  it("refuses to delete a Profile referenced by a Session state record", async () => {
    const harness = await startApp();
    try {
      await createProfile(harness);
      await harness.app.states.create({
        sessionKey: "session-1",
        phase: "running",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        worldKey: "world-1",
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-1",
        },
        world: {
          worldKey: "world-1",
          worldId: "world-1",
          generation: "gen-1",
        },
        createdAt: 1,
        updatedAt: 1,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      });
      const blocked = await deleteJson(
        harness.url,
        "/api/v1/profiles/alpha"
      );
      assert.equal(blocked.status, 409);
      assert.equal(errorCode(await blocked.json()), "profile_in_use");
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects invalid profile input and missing revisions", async () => {
    const harness = await startApp();
    try {
      const response = await postJson(harness.url, "/api/v1/profiles", {
        profile: { profileId: "bad" },
      });
      assert.equal(response.status, 400);
      assert.equal(errorCode(await response.json()), "invalid_input");
      const badSecret = await postJson(harness.url, "/api/v1/profiles", {
        profile: profileDraft({ profileId: "secret-bad" }),
        secret: { apiKey: 42 },
      });
      assert.equal(badSecret.status, 400);
      const missingProfile = await fetch(
        `${harness.url}/api/v1/profiles/secret-bad`,
        { headers: AUTH }
      );
      assert.equal(missingProfile.status, 404);
      await createProfile(harness);
      const badUpdateSecret = await putJson(
        harness.url,
        "/api/v1/profiles/alpha",
        {
          revision: 1,
          profile: profileDraft({ persona: "should not persist" }),
          secret: { apiKey: 42 },
        }
      );
      assert.equal(badUpdateSecret.status, 400);
      const unchanged = await fetch(
        `${harness.url}/api/v1/profiles/alpha`,
        { headers: AUTH }
      );
      const unchangedBody = (await unchanged.json()) as Record<string, unknown>;
      assert.equal(unchangedBody.revision, 1);
      assert.equal(unchangedBody.persona, profileDraft().persona);
      const missingRevision = await putJson(
        harness.url,
        "/api/v1/profiles/alpha",
        { profile: profileDraft() }
      );
      assert.equal(missingRevision.status, 400);
      assert.equal(errorCode(await missingRevision.json()), "invalid_input");
      const missing = await deleteJson(
        harness.url,
        "/api/v1/profiles/missing"
      );
      assert.equal(missing.status, 404);
      assert.equal(errorCode(await missing.json()), "profile_not_found");
    } finally {
      await stopApp(harness);
    }
  });
});

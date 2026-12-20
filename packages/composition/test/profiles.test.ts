import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_DRIVER_CONFIG,
  DEFAULT_IDLE_HEARTBEAT_SECONDS,
  DEFAULT_PRE_PLAN_DELAY_MS,
  DEFAULT_SHORT_ACTION_WAIT_MS,
  MAX_CONSTRAINTS,
  MAX_THINKING_GUIDANCE_CHARS,
  CompositionStoreError,
  createProfileStore,
  createSessionSpecStore,
  resolveEffectiveDriverConfig,
  resolveMemoryPartition,
  validateAdapterDefaultDriverConfig,
  validateSessionSpec,
  type AdapterDefaultDriverConfig,
  type AgentProfileDraft,
  type SessionSpec,
  type SessionSpecStore,
} from "@ludensagent/composition/profiles";
import {
  buildSessionReasoningProfiles,
  buildSessionRetrospectiveProfile,
} from "@ludensagent/composition/session-service";
import type { MemoryPartitionScope } from "@ludensagent/composition/stores";

const CLOCK = Date.UTC(2026, 10, 20, 0, 0, 0);

function profileDraft(
  overrides: Partial<AgentProfileDraft> = {}
): AgentProfileDraft {
  return {
    profileId: "alpha",
    displayName: "Alpha",
    persona: "I am curious and careful.",
    models: {
      provider: { providerId: "openai-compatible", baseUrl: "https://example.test/v1" },
      fast: "fast-model",
      deliberate: "deliberate-model",
    },
    memoryScope: "per_world",
    ...overrides,
  };
}

function sessionSpec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    sessionKey: "session-1",
    profileId: "alpha",
    profileRevision: 1,
    packageId: "ludens.gridworld",
    connection: { seed: 7 },
    worldKey: "world-1",
    limits: {},
    grants: { allowedNamespaces: ["gridworld"] },
    driver: {},
    ...overrides,
  };
}

it("validates affect configuration including effective cooldown defaults", () => {
  for (const [field, min, max] of [
    ["stallOnlineMinutes", 1, 240], ["stallRuns", 2, 50], ["frustrationReviewThreshold", 0.1, 1],
    ["boredomReviewThreshold", 0.1, 1], ["reviewCooldownMinMinutes", 5, 240],
    ["reviewCooldownMaxMinutes", 5, 240], ["reviewCooldownRuns", 1, 50], ["overdueStageMinutes", 5, 480],
  ] as const) {
    for (const value of [min, max]) {
      const affect = { enabled: true, reviewCooldownMinMinutes: 5, reviewCooldownMaxMinutes: 240, [field]: value };
      assert.deepEqual(validateSessionSpec({ ...sessionSpec(), affect }).affect, affect, field);
    }
    for (const value of [min - 1, max + 1, Infinity, NaN, "1", null]) {
      assert.throws(() => validateSessionSpec({ ...sessionSpec(), affect: { enabled: false, [field]: value } }), /affect/, field);
    }
  }
  for (const affect of [null, [], {}, { enabled: 1 }, { enabled: true, extra: 1 }, { enabled: true, stallRuns: 2.5 },
    { enabled: true, reviewCooldownMinMinutes: 46 }, { enabled: true, reviewCooldownMaxMinutes: 29 }]) {
    assert.throws(() => validateSessionSpec({ ...sessionSpec(), affect }), /affect/);
  }
});

async function withDataDir(
  run: (dataDir: string) => Promise<void>
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-profiles-"));
  try {
    await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function createSession(
  store: SessionSpecStore,
  overrides: Partial<SessionSpec> = {}
) {
  const spec = sessionSpec(overrides);
  return store.create(spec, {
    profileId: spec.profileId,
    memoryScope: "per_world",
    revision: spec.profileRevision,
  });
}

async function expectCode(
  code: CompositionStoreError["code"],
  run: () => Promise<unknown>,
  label?: string
): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(
      error instanceof CompositionStoreError,
      `expected CompositionStoreError, got ${String(error)}`
    );
    assert.equal(error.code, code);
    return true;
  }, label);
}

function expectInvalid(
  run: () => Promise<unknown>,
  label?: string
): Promise<void> {
  return expectCode("invalid_input", run, label);
}

describe("Agent Profile store", () => {
  it("creates, reads, updates and lists profiles", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const created = await store.create(profileDraft());
      assert.equal(created.revision, 1);
      assert.equal(created.createdAt, new Date(CLOCK).toISOString());
      assert.deepEqual(await store.get("alpha"), created);

      const updated = await store.update("alpha", 1, {
        ...profileDraft(),
        persona: "I am patient.",
      });
      assert.equal(updated.revision, 2);
      assert.equal(updated.persona, "I am patient.");
      assert.deepEqual(await store.list(), [updated]);
    });
  });

  it("keeps persona text byte-for-byte and rejects malformed text", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const persona = "  I value evidence.é你好🙂  ";
      const created = await store.create(
        profileDraft({ profileId: "alpha", persona, locale: "zh-CN" })
      );
      assert.equal(created.persona, persona);
      assert.equal(created.locale, "zh-CN");

      const invalidPersonas = [
        "a".repeat(16_001),
        `before${String.fromCharCode(0xd800)}after`,
        `before${String.fromCharCode(0xdc00)}after`,
        `nul${String.fromCharCode(0)}byte`,
      ];
      for (const [index, value] of invalidPersonas.entries()) {
        await expectInvalid(
          () =>
            store.create(profileDraft({ profileId: "beta", persona: value })),
          `invalid persona[${index}]`
        );
      }
      await assert.rejects(
        readFile(join(dataDir, "profiles", "beta.json"), "utf8"),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "ENOENT");
          return true;
        }
      );
    });
  });

  it("fails closed on duplicate ids, case collisions and revision conflicts", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      await store.create(profileDraft());
      await expectCode("already_exists", () => store.create(profileDraft()));
      await expectInvalid(() =>
        store.create(profileDraft({ profileId: "ALPHA" }))
      );
      await expectCode("revision_conflict", () =>
        store.update("alpha", 99, profileDraft())
      );
      await assert.rejects(
        store.update("alpha", 1, profileDraft({ profileId: "other" })),
        CompositionStoreError
      );
      await expectCode("not_found", () =>
        store.update("missing", 1, profileDraft({ profileId: "missing" }))
      );
    });
  });

  it("validates provider and model configuration", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const invalid: AgentProfileDraft[] = [
        profileDraft({ displayName: " " }),
        profileDraft({ locale: "" }),
        profileDraft({
          models: {
            ...profileDraft().models,
            provider: { providerId: "x", baseUrl: "ftp://example.test" },
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            provider: { providerId: "x", baseUrl: "not a url" },
          },
        }),
        profileDraft({
          models: { ...profileDraft().models, fast: "" },
        }),
        profileDraft({
          models: { ...profileDraft().models, deliberate: "" },
        }),
        profileDraft({
          memoryScope: "world" as never,
        }),
      ];
      for (const [index, draft] of invalid.entries()) {
        await expectInvalid(
          () => store.create(draft),
          `invalid profile[${index}]`
        );
      }
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      await expectInvalid(() =>
        store.create(
          profileDraft({
            models: {
              ...profileDraft().models,
              fastTemplate: cyclic as never,
            },
          })
        )
      );
    });
  });

  it("stores secrets outside the profile read model", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      await store.create(profileDraft());
      await store.setSecret("alpha", { apiKey: "sk-secret" });
      assert.deepEqual(await store.getSecret("alpha"), {
        apiKey: "sk-secret",
      });
      const onDisk = await readFile(
        join(dataDir, "profiles", "alpha.json"),
        "utf8"
      );
      assert.equal(onDisk.includes("sk-secret"), false);
      const secretOnDisk = await readFile(
        join(dataDir, "secrets", "profiles", "alpha.json"),
        "utf8"
      );
      assert.equal(secretOnDisk.includes("sk-secret"), true);
      assert.equal(await store.getSecret("missing"), null);
    });
  });

  it("removes a profile and its secret with revision CAS", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir });
      await store.create(profileDraft());
      await store.setSecret("alpha", { apiKey: "profile-key" });
      await expectCode("revision_conflict", () => store.remove("alpha", 2));
      assert.notEqual(await store.getSecret("alpha"), null);
      assert.equal(await store.remove("alpha", 1), true);
      assert.equal(await store.get("alpha"), null);
      assert.equal(await store.getSecret("alpha"), null);
      assert.equal(await store.remove("alpha"), false);
    });
  });

  it("survives a store restart and fails closed on corrupt files", async () => {
    await withDataDir(async (dataDir) => {
      const first = createProfileStore({ dataDir, clock: () => CLOCK });
      const created = await first.create(profileDraft());
      const second = createProfileStore({ dataDir });
      assert.deepEqual(await second.get("alpha"), created);

      await writeFile(
        join(dataDir, "profiles", "alpha.json"),
        "{ not json",
        "utf8"
      );
      await expectCode("corrupt", () => second.get("alpha"));
      await expectCode("corrupt", () => second.list());

      await writeFile(
        join(dataDir, "profiles", "alpha.json"),
        JSON.stringify({ ...created, revision: 0 }),
        "utf8"
      );
      await expectCode("corrupt", () => second.get("alpha"));
      await writeFile(
        join(dataDir, "profiles", "alpha.json"),
        JSON.stringify({ ...created, displayName: 7 }),
        "utf8"
      );
      await expectCode("corrupt", () => second.get("alpha"));
      await writeFile(
        join(dataDir, "profiles", "null.json"),
        "null",
        "utf8"
      );
      await expectCode("corrupt", () => second.get("null"));
      await rm(join(dataDir, "profiles", "null.json"));
      await writeFile(
        join(dataDir, "profiles", "alpha.json"),
        JSON.stringify(created),
        "utf8"
      );
      await mkdir(join(dataDir, "profiles", "nested"));
      await writeFile(join(dataDir, "profiles", "notes.md"), "x", "utf8");
      assert.equal((await second.list()).length, 1);
    });
  });

  it("rejects malformed profile, secret and template shapes", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const invalid: unknown[] = [
        null,
        profileDraft({ profileId: "beta", displayName: 7 as never }),
        profileDraft({ locale: "x".repeat(65) }),
        profileDraft({ models: null as never }),
        profileDraft({
          models: {
            ...profileDraft().models,
            provider: null as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            provider: { providerId: "" },
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            fastTemplate: "text" as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            fastTemplate: { toJSON: () => 5 } as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            fastTemplate: { maxModelCalls: Number.POSITIVE_INFINITY } as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            fastTemplate: { stamp: new Date(0) } as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            fastTemplate: { boxed: new Map([["k", 1]]) } as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            fastTemplate: (() => {
              const root: Record<string, unknown> = {};
              let cursor = root;
              for (let depth = 0; depth < 20; depth += 1) {
                const next: Record<string, unknown> = {};
                cursor.next = next;
                cursor = next;
              }
              return root;
            })() as never,
          },
        }),
        profileDraft({
          models: {
            ...profileDraft().models,
            deliberateTemplate: null as never,
          },
        }),
      ];
      for (const [index, draft] of invalid.entries()) {
        await expectInvalid(
          () => store.create(draft as AgentProfileDraft),
          `invalid profile shape[${index}]`
        );
      }
      await assert.rejects(
        readFile(join(dataDir, "profiles", "beta.json"), "utf8"),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "ENOENT");
          return true;
        }
      );
      await expectInvalid(() => store.setSecret("alpha", null as never));
      await expectInvalid(() =>
        store.setSecret("alpha", { apiKey: 7 as never })
      );
      await store.setSecret("alpha", {});
      assert.deepEqual(await store.getSecret("alpha"), {});
      await writeFile(
        join(dataDir, "secrets", "profiles", "alpha.json"),
        JSON.stringify({ apiKey: 5 }),
        "utf8"
      );
      await expectCode("corrupt", () => store.getSecret("alpha"));
      const minimal = await store.create(
        profileDraft({
          profileId: "minimal",
          models: {
            provider: { providerId: "openai-compatible" },
            fast: "fast-model",
            deliberate: "deliberate-model",
            fastTemplate: {
              maxModelCalls: 2,
              nested: { flag: true, items: [1, null, "x"] },
            } as never,
            deliberateTemplate: {},
          },
        })
      );
      assert.deepEqual(minimal.models.provider, {
        providerId: "openai-compatible",
      });
      assert.deepEqual(minimal.models.fastTemplate, {
        maxModelCalls: 2,
        nested: { flag: true, items: [1, null, "x"] },
      });
    });
  });

  it("rejects an empty dataDir", () => {
    assert.throws(
      () => createProfileStore({ dataDir: "" }),
      CompositionStoreError
    );
    assert.throws(
      () => createProfileStore(null as never),
      CompositionStoreError
    );
    assert.throws(
      () => createSessionSpecStore(null as never),
      CompositionStoreError
    );
  });
});

describe("Memory partition resolution", () => {
  const cases: ReadonlyArray<{
    profileId: string;
    memoryScope: "per_world" | "shared_across_worlds";
    worldKey: string;
    expected: ReturnType<typeof resolveMemoryPartition>;
  }> = [
    {
      profileId: "alpha",
      memoryScope: "per_world",
      worldKey: "world-1",
      expected: { kind: "world", profileId: "alpha", worldKey: "world-1" },
    },
    {
      profileId: "alpha",
      memoryScope: "per_world",
      worldKey: "world-2",
      expected: { kind: "world", profileId: "alpha", worldKey: "world-2" },
    },
    {
      profileId: "alpha",
      memoryScope: "shared_across_worlds",
      worldKey: "world-1",
      expected: { kind: "shared", profileId: "alpha" },
    },
    {
      profileId: "alpha",
      memoryScope: "shared_across_worlds",
      worldKey: "world-2",
      expected: { kind: "shared", profileId: "alpha" },
    },
    {
      profileId: "beta",
      memoryScope: "shared_across_worlds",
      worldKey: "world-1",
      expected: { kind: "shared", profileId: "beta" },
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.memoryScope} ${testCase.profileId}/${testCase.worldKey}`, () => {
      assert.deepEqual(
        resolveMemoryPartition(
          {
            profileId: testCase.profileId,
            memoryScope: testCase.memoryScope,
          },
          testCase.worldKey
        ),
        testCase.expected
      );
    });
  }

  it("isolates worlds under per_world and shares under shared", () => {
    const worldA = resolveMemoryPartition(
      { profileId: "alpha", memoryScope: "per_world" },
      "world-1"
    );
    const worldB = resolveMemoryPartition(
      { profileId: "alpha", memoryScope: "per_world" },
      "world-2"
    );
    assert.notDeepEqual(worldA, worldB);
    const sharedA = resolveMemoryPartition(
      { profileId: "alpha", memoryScope: "shared_across_worlds" },
      "world-1"
    );
    const sharedB = resolveMemoryPartition(
      { profileId: "alpha", memoryScope: "shared_across_worlds" },
      "world-2"
    );
    assert.deepEqual(sharedA, sharedB);
  });

  it("rejects unsafe identifiers", () => {
    const unsafe = [
      "",
      "..",
      "a/b",
      "a\\b",
      "a:b",
      "CON",
      "name.",
      "name ",
      `nul${String.fromCharCode(0)}`,
      "a".repeat(129),
    ];
    for (const [index, value] of unsafe.entries()) {
      assert.throws(
        () =>
          resolveMemoryPartition(
            { profileId: "alpha", memoryScope: "per_world" },
            value
          ),
        CompositionStoreError,
        `unsafe worldKey[${index}]`
      );
      assert.throws(
        () =>
          resolveMemoryPartition(
            { profileId: value, memoryScope: "per_world" },
            "world-1"
          ),
        CompositionStoreError,
        `unsafe profileId[${index}]`
      );
    }
    assert.throws(
      () =>
        resolveMemoryPartition(
          { profileId: "alpha", memoryScope: "nope" as never },
          "world-1"
        ),
      CompositionStoreError
    );
  });
});

describe("Session Spec store", () => {
  it("creates, reads, updates, lists and restarts", async () => {
    await withDataDir(async (dataDir) => {
      const store = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      const created = await createSession(store);
      assert.equal(created.revision, 1);
      assert.deepEqual(await store.get("session-1"), created);

      const updated = await store.update("session-1", 1, {
        ...sessionSpec(),
        brief: { goal: { description: "Look around." } },
      });
      assert.equal(updated.revision, 2);
      assert.deepEqual(await store.list(), [updated]);

      const restarted = createSessionSpecStore({ dataDir });
      assert.deepEqual(await restarted.get("session-1"), updated);
    });
  });

  it("rejects duplicate, colliding and stale session keys", async () => {
    await withDataDir(async (dataDir) => {
      const store = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      await createSession(store);
      await expectCode("already_exists", () => createSession(store));
      await expectInvalid(() =>
        createSession(store, { sessionKey: "SESSION-1" })
      );
      await expectCode("revision_conflict", () =>
        store.update("session-1", 5, sessionSpec())
      );
      await expectInvalid(() =>
        store.update("session-1", 1, sessionSpec({ profileId: "beta" }))
      );
      await expectInvalid(() =>
        store.update("session-1", 1, sessionSpec({ worldKey: "world-2" }))
      );
      await assert.rejects(
        store.update("session-1", 1, sessionSpec({ sessionKey: "other" })),
        CompositionStoreError
      );
      await expectCode("not_found", () =>
        store.update("missing", 1, sessionSpec({ sessionKey: "missing" }))
      );
    });
  });

  it("persists the resolved partition and survives Profile edits", async () => {
    await withDataDir(async (dataDir) => {
      const profiles = createProfileStore({ dataDir, clock: () => CLOCK });
      await profiles.create(profileDraft({ profileId: "alpha" }));
      const store = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      const partition: MemoryPartitionScope = {
        kind: "world",
        profileId: "alpha",
        worldKey: "world-1",
      };
      const created = await store.create(sessionSpec(), {
        profileId: "alpha",
        memoryScope: "per_world",
        revision: 1,
      });
      assert.deepEqual(created.memoryPartition, partition);

      await profiles.update("alpha", 1, {
        ...profileDraft({ profileId: "alpha" }),
        memoryScope: "shared_across_worlds",
      });
      const restarted = createSessionSpecStore({ dataDir });
      assert.deepEqual((await restarted.get("session-1"))?.memoryPartition, partition);

      await expectInvalid(() =>
        store.create(sessionSpec({ sessionKey: "session-2" }), {
          profileId: "beta",
          memoryScope: "per_world",
          revision: 1,
        })
      );
      await expectInvalid(() =>
        store.create(sessionSpec({ sessionKey: "session-3" }), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 2,
        })
      );
      const shared = await store.create(
        sessionSpec({ sessionKey: "session-5" }),
        {
          profileId: "alpha",
          memoryScope: "shared_across_worlds",
          revision: 1,
        }
      );
      assert.deepEqual(shared.memoryPartition, {
        kind: "shared",
        profileId: "alpha",
      });
    });
  });

  it("rejects records stored under a different identity", async () => {
    await withDataDir(async (dataDir) => {
      const profiles = createProfileStore({ dataDir, clock: () => CLOCK });
      await profiles.create(profileDraft());
      const profilePath = join(dataDir, "profiles", "alpha.json");
      const stored = JSON.parse(await readFile(profilePath, "utf8"));
      await writeFile(
        profilePath,
        JSON.stringify({ ...stored, profileId: "beta" }),
        "utf8"
      );
      await expectCode("corrupt", () => profiles.get("alpha"));
      await expectCode("corrupt", () => profiles.list());

      const sessions = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      await createSession(sessions);
      const specPath = join(dataDir, "sessions", "session-1", "spec.json");
      const persisted = JSON.parse(await readFile(specPath, "utf8"));
      await writeFile(
        specPath,
        JSON.stringify({ ...persisted, sessionKey: "other" }),
        "utf8"
      );
      await expectCode("corrupt", () => sessions.get("session-1"));
      await expectCode("corrupt", () => sessions.list());
    });
  });

  it("uses a short idle heartbeat and a bounded short-action wait", () => {
    assert.equal(DEFAULT_IDLE_HEARTBEAT_SECONDS, 10);
    assert.equal(DEFAULT_SHORT_ACTION_WAIT_MS, 6_000);
  });

  it("defaults the pre_plan delay to 45s and validates driver.prePlanDelayMs bounds", () => {
    assert.equal(DEFAULT_PRE_PLAN_DELAY_MS, 45_000);
    for (const value of [0, 1_000, 45_000, 600_000]) {
      assert.equal(
        validateSessionSpec(
          sessionSpec({ driver: { prePlanDelayMs: value } })
        ).driver.prePlanDelayMs,
        value,
        `driver.prePlanDelayMs=${value} must be accepted`
      );
    }
    for (const value of [-1, 1.5, 600_001, "45000"]) {
      assert.throws(
        () =>
          validateSessionSpec(
            sessionSpec({ driver: { prePlanDelayMs: value } as never })
          ),
        (error: unknown) =>
          error instanceof CompositionStoreError &&
          error.message.includes("driver.prePlanDelayMs"),
        `driver.prePlanDelayMs=${String(value)} must be rejected`
      );
    }
  });

  it("validates brief, limits, grants and driver config", () => {
    const valid: SessionSpec[] = [
      sessionSpec({
        brief: {
          goal: { description: "Explore.", constraints: ["stay safe"] },
          note: "Operator note.",
        },
        limits: {
          maxRunsPerHour: 10,
          maxTokensPerHour: 1_000,
          maxCostPerDay: 5,
          maxConsecutiveFailedRuns: 2,
          maxPendingEvents: 8,
        },
        grants: {
          allowedNamespaces: ["gridworld"],
          effectLimits: { moves: 10 },
        },
        driver: {
          idleHeartbeatSeconds: 0,
          maxIdleHeartbeatSeconds: 60,
          shortActionWaitMs: 1_500,
          prePlanDelayMs: 300_000,
          modeDefaults: { first_run: "deliberate" },
          reflexEnabled: true,
          reflexCooldownSeconds: 0,
          skillDerivationEnabled: true,
        },
      }),
      sessionSpec({ brief: {}, limits: {}, driver: { skillDerivationEnabled: false } }),
      sessionSpec({ brief: {}, limits: {}, driver: {} }),
      sessionSpec({ grants: { allowedNamespaces: [] } }),
    ];
    for (const spec of valid) {
      assert.deepEqual(validateSessionSpec(spec), spec);
    }

    const invalid: unknown[] = [
      sessionSpec({ brief: { goal: { description: " " } } }),
      sessionSpec({
        brief: {
          goal: {
            description: "x",
            constraints: Array.from(
              { length: MAX_CONSTRAINTS + 1 },
              (_, index) => `c${index}`
            ),
          },
        },
      }),
      sessionSpec({ brief: { note: "x".repeat(4_001) } }),
      sessionSpec({ limits: { maxRunsPerHour: 0 } }),
      sessionSpec({ limits: { maxCostPerDay: 1.5 } }),
      sessionSpec({
        grants: {
          allowedNamespaces: ["gridworld"],
          effectLimits: { moves: 0 },
        },
      }),
      sessionSpec({
        driver: {
          idleHeartbeatSeconds: 120,
          maxIdleHeartbeatSeconds: 60,
        },
      }),
      sessionSpec({
        driver: { modeDefaults: { unknown: "fast" } } as never,
      }),
      sessionSpec({
        driver: { modeDefaults: { first_run: "deep" as never } },
      }),
      sessionSpec({ driver: { reflexEnabled: "yes" as never } }),
      sessionSpec({ driver: { skillDerivationEnabled: "yes" as never } }),
      sessionSpec({ driver: { idleHeartbeatSeconds: -1 } }),
      sessionSpec({ driver: { shortActionWaitMs: -1 } }),
      sessionSpec({ driver: { shortActionWaitMs: 1.5 } }),
      sessionSpec({ driver: { shortActionWaitMs: 20_001 } }),
      sessionSpec({ profileRevision: 0 }),
      sessionSpec({ profileId: "../escape" }),
      sessionSpec({ worldKey: "CON" }),
      sessionSpec({
        connection: { bytes: "x".repeat(20_000) },
      }),
    ];
    for (const [index, spec] of invalid.entries()) {
      assert.throws(
        () => validateSessionSpec(spec),
        CompositionStoreError,
        `invalid session spec[${index}]`
      );
    }

    const moreInvalid: unknown[] = [
      null,
      sessionSpec({ brief: null as never }),
      sessionSpec({ brief: { goal: null as never } }),
      sessionSpec({
        brief: {
          goal: {
            description: "x",
            constraints: "not-an-array" as never,
          },
        },
      }),
      sessionSpec({
        brief: {
          goal: { description: "x", constraints: [7] as never },
        },
      }),
      sessionSpec({ limits: null as never }),
      sessionSpec({ limits: { maxTokensPerHour: 0 } }),
      sessionSpec({ limits: { maxPendingEvents: 1.5 } }),
      sessionSpec({ grants: null as never }),
      sessionSpec({
        grants: {
          allowedNamespaces: ["gridworld"],
          effectLimits: "none" as never,
        },
      }),
      sessionSpec({
        grants: {
          allowedNamespaces: ["gridworld"],
          effectLimits: { "": 1 },
        },
      }),
      sessionSpec({ driver: null as never }),
      sessionSpec({
        driver: { modeDefaults: "fast" as never },
      }),
      sessionSpec({
        driver: { maxIdleHeartbeatSeconds: 0 },
      }),
      sessionSpec({
        driver: { maxIdleHeartbeatSeconds: 1.5 },
      }),
      sessionSpec({ connection: undefined }),
      sessionSpec({ sessionKey: "" }),
      sessionSpec({ packageId: ".." }),
    ];
    for (const [index, spec] of moreInvalid.entries()) {
      assert.throws(
        () => validateSessionSpec(spec),
        CompositionStoreError,
        `invalid session shape[${index}]`
      );
    }

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.throws(
      () => validateSessionSpec(sessionSpec({ connection: cyclic })),
      CompositionStoreError
    );
  });

  it("fails closed on corrupt session files and empty dataDir", async () => {
    assert.throws(
      () => createSessionSpecStore({ dataDir: "" }),
      CompositionStoreError
    );
    await withDataDir(async (dataDir) => {
      const store = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      await createSession(store);
      const revisionZero = {
        ...sessionSpec(),
        createdAt: new Date(CLOCK).toISOString(),
        revision: 0,
      };
      await writeFile(
        join(dataDir, "sessions", "session-1", "spec.json"),
        JSON.stringify(revisionZero),
        "utf8"
      );
      await expectCode("corrupt", () => store.get("session-1"));
      await writeFile(
        join(dataDir, "sessions", "session-1", "spec.json"),
        JSON.stringify({ sessionKey: "session-1" }),
        "utf8"
      );
      await expectCode("corrupt", () => store.get("session-1"));
      const persisted = {
        ...sessionSpec(),
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-1",
        },
      };
      await writeFile(
        join(dataDir, "sessions", "session-1", "spec.json"),
        JSON.stringify(persisted),
        "utf8"
      );
      await expectCode("corrupt", () => store.get("session-1"));
      const base = {
        ...sessionSpec(),
        createdAt: new Date(CLOCK).toISOString(),
        revision: 1,
      };
      const partitionCases: readonly [unknown, string][] = [
        [{ kind: "shared", profileId: "alpha" }, "shared"],
        [{ kind: "world", profileId: "beta", worldKey: "world-1" }, "profile"],
        [{ kind: "world", profileId: "alpha", worldKey: "world-2" }, "world"],
        [{ kind: "other", profileId: "alpha" }, "kind"],
        [null, "object"],
      ];
      for (const [memoryPartition, label] of partitionCases) {
        await writeFile(
          join(dataDir, "sessions", "session-1", "spec.json"),
          JSON.stringify({ ...base, memoryPartition }),
          "utf8"
        );
        if (label === "shared") {
          assert.deepEqual(
            (await store.get("session-1"))?.memoryPartition,
            memoryPartition
          );
        } else {
          await expectCode(
            "corrupt",
            () => store.get("session-1"),
            `partition ${label}`
          );
        }
      }
      await writeFile(
        join(dataDir, "sessions", "session-1", "spec.json"),
        "null",
        "utf8"
      );
      await expectCode("corrupt", () => store.get("session-1"));
    });
  });

  it("propagates unexpected directory read failures", async () => {
    await withDataDir(async (dataDir) => {
      await writeFile(join(dataDir, "sessions"), "not a directory", "utf8");
      await writeFile(join(dataDir, "profiles"), "not a directory", "utf8");
      await assert.rejects(
        createSessionSpecStore({ dataDir }).list(),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "ENOTDIR");
          return true;
        }
      );
      await assert.rejects(
        createProfileStore({ dataDir }).list(),
        (error: unknown) => {
          assert.equal((error as { code?: unknown }).code, "ENOTDIR");
          return true;
        }
      );
    });
    await withDataDir(async (dataDir) => {
      const store = createSessionSpecStore({ dataDir });
      await mkdir(join(dataDir, "sessions", "session-1", "spec.json"), {
        recursive: true,
      });
      await assert.rejects(store.get("session-1"), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "EISDIR");
        return true;
      });
    });
  });

  it("returns empty lists when no directories exist yet", async () => {
    await withDataDir(async (dataDir) => {
      assert.deepEqual(
        await createSessionSpecStore({ dataDir }).list(),
        []
      );
      assert.deepEqual(await createProfileStore({ dataDir }).list(), []);
    });
  });

  it("ignores non-spec directories and files when listing", async () => {
    await withDataDir(async (dataDir) => {
      const store = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      await createSession(store);
      await mkdir(join(dataDir, "sessions", "empty"), { recursive: true });
      await writeFile(
        join(dataDir, "sessions", "ignored.txt"),
        "x",
        "utf8"
      );
      assert.equal((await store.list()).length, 1);
    });
  });

  it("validates and round-trips template thinkingGuidance through buildSessionReasoningProfiles", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const guidance =
        "Keep internal thinking concise (~60-150 words): verify current facts, constraints, prior errors, and exact parameter semantics.";
      const created = await store.create(
        profileDraft({
          profileId: "flash-balanced",
          models: {
            provider: { providerId: "deepseek-flash" },
            fast: "deepseek-flash",
            deliberate: "deepseek-flash",
            fastTemplate: {
              reasoning: { enabled: true, effort: "low" },
              thinkingGuidance: guidance,
            },
            deliberateTemplate: {
              reasoning: { enabled: true, effort: "low" },
              thinkingGuidance: "",
            },
          },
        })
      );
      assert.equal(created.models.fastTemplate?.thinkingGuidance, guidance);
      const reloaded = await store.get("flash-balanced");
      assert.equal(reloaded?.models.fastTemplate?.thinkingGuidance, guidance);
      assert.equal(reloaded?.models.deliberateTemplate?.thinkingGuidance, "");

      const built = buildSessionReasoningProfiles(reloaded!.models);
      assert.deepEqual(built.fast.reasoning, { enabled: true, effort: "low" });
      assert.deepEqual(built.deliberate.reasoning, {
        enabled: true,
        effort: "low",
      });
      assert.equal(built.fast.thinkingGuidance, guidance);
      assert.equal(built.deliberate.thinkingGuidance, undefined);

      for (const [label, badValue] of [
        ["non-string", 7],
        ["too-long", "x".repeat(MAX_THINKING_GUIDANCE_CHARS + 1)],
        ["nul", `bad\u0000text`],
        ["lone-surrogate", `bad${String.fromCharCode(0xd800)}`],
      ] as const) {
        await expectInvalid(
          () =>
            store.create(
              profileDraft({
                profileId: "bad-guidance",
                models: {
                  ...profileDraft().models,
                  fastTemplate: { thinkingGuidance: badValue as never },
                },
              })
            ),
          `fastTemplate.thinkingGuidance ${label}`
        );
      }
    });
  });

  it("propagates template maxOutputTokens and context.budget.maxOutputTokens symmetrically when only one is supplied, while rejecting explicit mismatches", () => {
    const built = buildSessionReasoningProfiles({
      provider: { providerId: "deepseek" },
      fast: "deepseek-flash",
      deliberate: "deepseek-flash",
      fastTemplate: { maxOutputTokens: 4_000 },
      deliberateTemplate: { maxOutputTokens: 12_000 },
    });
    assert.equal(built.fast.maxOutputTokens, 4_000);
    assert.equal(built.fast.context.budget.maxOutputTokens, 4_000);
    assert.equal(built.deliberate.maxOutputTokens, 12_000);
    assert.equal(built.deliberate.context.budget.maxOutputTokens, 12_000);

    const contextOnly = buildSessionReasoningProfiles({
      provider: { providerId: "deepseek" },
      fast: "deepseek-flash",
      deliberate: "deepseek-flash",
      fastTemplate: {
        context: {
          mode: "fast",
          budget: { maxInputTokens: 32_000, maxOutputTokens: 2_048 },
          maxHistoryMessages: 40,
          maxDynamicEntries: 16,
          retrieval: "minimal",
        },
      },
      deliberateTemplate: {
        context: {
          mode: "deliberate",
          budget: { maxInputTokens: 64_000, maxOutputTokens: 6_144 },
          maxHistoryMessages: 80,
          historyRetainMessages: 24,
          maxDynamicEntries: 24,
          retrieval: "full",
        },
      },
    });
    assert.equal(contextOnly.fast.maxOutputTokens, 2_048);
    assert.equal(contextOnly.fast.context.budget.maxOutputTokens, 2_048);
    assert.equal(contextOnly.fast.context.historyRetainMessages, 12);
    assert.equal(contextOnly.deliberate.maxOutputTokens, 6_144);
    assert.equal(contextOnly.deliberate.context.budget.maxOutputTokens, 6_144);

    assert.throws(
      () =>
        buildSessionReasoningProfiles({
          provider: { providerId: "deepseek" },
          fast: "deepseek-flash",
          deliberate: "deepseek-flash",
          fastTemplate: {
            maxOutputTokens: 4_000,
            context: {
              ...built.fast.context,
              budget: { ...built.fast.context.budget, maxOutputTokens: 2_000 },
            },
          },
        }),
      /maxOutputTokens must match context\.budget\.maxOutputTokens/
    );
  });
});

describe("Retrospective template", () => {
  const retrospectiveGuidance =
    "Compare cumulative stage expenditure against milestone progress before choosing the next stage.";

  function sameModelModels(
    overrides: Partial<ReturnType<typeof profileDraft>["models"]> = {}
  ): ReturnType<typeof profileDraft>["models"] {
    return {
      provider: { providerId: "deepseek-flash" },
      fast: "deepseek-flash",
      deliberate: "deepseek-flash",
      deliberateTemplate: {
        reasoning: { enabled: true, effort: "low" },
      },
      ...overrides,
    };
  }

  it("validates, persists, and round-trips retrospectiveTemplate", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const retrospectiveTemplate = {
        reasoning: { enabled: true, effort: "high" as const },
        thinkingGuidance: retrospectiveGuidance,
      };
      const created = await store.create(
        profileDraft({
          profileId: "retro",
          models: sameModelModels({ retrospectiveTemplate }),
        })
      );
      assert.deepEqual(created.models.retrospectiveTemplate, retrospectiveTemplate);
      const reloaded = await store.get("retro");
      assert.deepEqual(
        reloaded?.models.retrospectiveTemplate,
        retrospectiveTemplate
      );

      const omitted = await store.create(
        profileDraft({
          profileId: "no-retro",
          models: sameModelModels(),
        })
      );
      assert.equal(omitted.models.retrospectiveTemplate, undefined);
      assert.equal(
        (await store.get("no-retro"))?.models.retrospectiveTemplate,
        undefined
      );
    });
  });

  it("rejects invalid retrospectiveTemplate values", async () => {
    await withDataDir(async (dataDir) => {
      const store = createProfileStore({ dataDir, clock: () => CLOCK });
      const cases: ReadonlyArray<readonly [string, unknown]> = [
        ["non-object", "text"],
        [
          "excessive thinkingGuidance",
          { thinkingGuidance: "x".repeat(MAX_THINKING_GUIDANCE_CHARS + 1) },
        ],
        ["non-string thinkingGuidance", { thinkingGuidance: 42 }],
      ];
      for (const [index, [label, value]] of cases.entries()) {
        await expectInvalid(
          () =>
            store.create(
              profileDraft({
                profileId: `bad-retro-${index}`,
                models: sameModelModels({
                  retrospectiveTemplate: value as never,
                }),
              })
            ),
          label
        );
      }
    });
  });

  it("returns undefined when retrospectiveTemplate is omitted", () => {
    assert.equal(
      buildSessionRetrospectiveProfile(sameModelModels()),
      undefined
    );
  });

  it("applies retrospective overrides only to the retrospective profile", () => {
    const models = sameModelModels({
      fastTemplate: {
        reasoning: { enabled: true, effort: "low" },
        thinkingGuidance: "Fast guidance.",
      },
      retrospectiveTemplate: {
        reasoning: { enabled: true, effort: "high" },
        thinkingGuidance: retrospectiveGuidance,
      },
    });
    const normal = buildSessionReasoningProfiles(models);
    assert.deepEqual(normal.fast.reasoning, { enabled: true, effort: "low" });
    assert.deepEqual(normal.deliberate.reasoning, {
      enabled: true,
      effort: "low",
    });
    assert.equal(normal.fast.thinkingGuidance, "Fast guidance.");
    assert.equal(normal.deliberate.thinkingGuidance, undefined);

    const retrospective = buildSessionRetrospectiveProfile(models);
    assert.equal(retrospective?.mode, "deliberate");
    assert.equal(retrospective?.model, "deepseek-flash");
    assert.deepEqual(retrospective?.reasoning, {
      enabled: true,
      effort: "high",
    });
    assert.equal(retrospective?.thinkingGuidance, retrospectiveGuidance);

    // Building the retrospective profile must not mutate the shared templates.
    const normalAgain = buildSessionReasoningProfiles(models);
    assert.deepEqual(normalAgain.fast.reasoning, {
      enabled: true,
      effort: "low",
    });
    assert.deepEqual(normalAgain.deliberate.reasoning, {
      enabled: true,
      effort: "low",
    });
  });
});

describe("AdapterDefaultDriverConfig, 3-layer driver resolution, and retrospective validation", () => {
  const validAdapterDriver = (
    overrides: Partial<AdapterDefaultDriverConfig> = {}
  ): AdapterDefaultDriverConfig => ({
    idleHeartbeatSeconds: 30,
    maxIdleHeartbeatSeconds: 180,
    activeWorkspaceFollowupSeconds: 0,
    activeWorkspaceMaxIdleSeconds: 180,
    maxScheduleWakeupSeconds: 120,
    shortActionWaitMs: 6_000,
    prePlanDelayMs: 0,
    reflexEnabled: false,
    reflexCooldownSeconds: 5,
    idleWakeupEscalateConsecutive: 0,
    idleWakeupEscalateWindowSeconds: 0,
    emergencyFastRouting: false,
    hazardQuietMs: 0,
    hazardRecoveryFallbackMs: 0,
    sequenceDefaultOnError: "continue",
    ...overrides,
  });

  it("validates canonical AdapterDefaultDriverConfig and rejects missing or malformed fields", () => {
    const validated = validateAdapterDefaultDriverConfig(
      validAdapterDriver({
        modeDefaults: { agent_wakeup: "deliberate" },
        skillDerivationEnabled: true,
      })
    );
    assert.equal(validated.sequenceDefaultOnError, "continue");
    assert.equal(validated.skillDerivationEnabled, true);
    assert.deepEqual(validated.modeDefaults, { agent_wakeup: "deliberate" });

    const invalidCases: ReadonlyArray<readonly [string, unknown]> = [
      ["missing required field", (() => {
        const copy = { ...validAdapterDriver() } as Record<string, unknown>;
        delete copy.sequenceDefaultOnError;
        return copy;
      })()],
      ["unknown extra field", { ...validAdapterDriver(), unknownKey: 1 }],
      ["invalid sequenceDefaultOnError", { ...validAdapterDriver(), sequenceDefaultOnError: "retry" }],
      ["idleHeartbeatSeconds > maxIdleHeartbeatSeconds", validAdapterDriver({ idleHeartbeatSeconds: 200, maxIdleHeartbeatSeconds: 100 })],
      ["negative hazardQuietMs", validAdapterDriver({ hazardQuietMs: -1 })],
    ];
    for (const [label, candidate] of invalidCases) {
      assert.throws(
        () => validateAdapterDefaultDriverConfig(candidate),
        CompositionStoreError,
        label
      );
    }
  });

  it("merges DEFAULT_DRIVER_CONFIG <- adapterDefault <- specDriver across 3 layers", () => {
    const adapterDefault = validAdapterDriver({
      modeDefaults: { agent_wakeup: "deliberate", execution_completed: "fast" },
      skillDerivationEnabled: false,
    });
    const resolved = resolveEffectiveDriverConfig(adapterDefault, {
      idleHeartbeatSeconds: 45,
      sequenceDefaultOnError: "stop",
      modeDefaults: { execution_completed: "deliberate" },
    });
    assert.equal(resolved.idleHeartbeatSeconds, 45);
    assert.equal(resolved.maxIdleHeartbeatSeconds, 180);
    assert.equal(resolved.activeWorkspaceFollowupSeconds, 0);
    assert.equal(resolved.reflexEnabled, false);
    assert.equal(resolved.emergencyFastRouting, false);
    assert.equal(resolved.sequenceDefaultOnError, "stop");
    assert.equal(resolved.modeDefaults.agent_wakeup, "deliberate");
    assert.equal(resolved.modeDefaults.execution_completed, "deliberate");

    // Sparse operator override of maxIdleHeartbeatSeconds below adapter idle clamps idle safely.
    const clamped = resolveEffectiveDriverConfig(adapterDefault, {
      maxIdleHeartbeatSeconds: 20,
    });
    assert.equal(clamped.idleHeartbeatSeconds, 20);
    assert.equal(clamped.maxIdleHeartbeatSeconds, 20);

    // Without adapterDefault, core defaults apply.
    const coreOnly = resolveEffectiveDriverConfig(undefined, {});
    assert.deepEqual(coreOnly, DEFAULT_DRIVER_CONFIG);
  });

  it("validates and round-trips new DriverConfig fields and SessionSpec.retrospective", async () => {
    await withDataDir(async (dataDir) => {
      const store = createSessionSpecStore({ dataDir, clock: () => CLOCK });
      const created = await store.create(
        sessionSpec({
          driver: {
            idleHeartbeatSeconds: 20,
            maxIdleHeartbeatSeconds: 120,
            activeWorkspaceFollowupSeconds: 0,
            activeWorkspaceMaxIdleSeconds: 60,
            maxScheduleWakeupSeconds: 300,
            idleWakeupEscalateConsecutive: 0,
            idleWakeupEscalateWindowSeconds: 0,
            emergencyFastRouting: false,
            hazardQuietMs: 0,
            hazardRecoveryFallbackMs: 0,
            sequenceDefaultOnError: "continue",
          },
          retrospective: {
            enabled: true,
            items: {
              "builtin.stage_stalled": false,
              "adapter.custom": true,
            },
            minIntervalMs: 300_000,
            builtInThresholds: {
              minOnlineMs: 1_800_000,
              cooldownOnlineMs: 900_000,
              stageStalledMs: 600_000,
            },
          },
        }),
        { profileId: "alpha", memoryScope: "per_world", revision: 1 }
      );
      assert.equal(created.driver.sequenceDefaultOnError, "continue");
      assert.equal(created.driver.activeWorkspaceFollowupSeconds, 0);
      assert.deepEqual(created.retrospective, {
        enabled: true,
        items: { "builtin.stage_stalled": false, "adapter.custom": true },
        minIntervalMs: 300_000,
        builtInThresholds: {
          minOnlineMs: 1_800_000,
          cooldownOnlineMs: 900_000,
          stageStalledMs: 600_000,
        },
      });
      assert.deepEqual(await store.get("session-1"), created);
    });

    const invalidRetroCases: ReadonlyArray<readonly [string, unknown]> = [
      ["unknown retrospective key", { bogus: true }],
      ["non-boolean item toggle", { items: { "builtin.stage_stalled": "yes" } }],
      ["negative minIntervalMs", { minIntervalMs: -1 }],
      ["unknown builtInThresholds key", { builtInThresholds: { extra: 100 } }],
      ["zero stageStalledMs", { builtInThresholds: { stageStalledMs: 0 } }],
    ];
    for (const [label, retro] of invalidRetroCases) {
      assert.throws(
        () =>
          validateSessionSpec({
            ...sessionSpec(),
            retrospective: retro as never,
          }),
        CompositionStoreError,
        label
      );
    }
  });
});

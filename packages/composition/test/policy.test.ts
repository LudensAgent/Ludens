import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BLUEPRINT_TOOL_NAME_SET,
  createToolAccessPolicy,
  DEFAULT_ALLOWED_TOOLS,
  resolveDefaultAllowedTools,
} from "@ludensagent/composition/access-policy";
import { SCHEDULE_WAKEUP_TOOL_NAME } from "@ludensagent/composition/wakeups";
import {
  createSessionGrantAuthority,
  type SessionGrantConfig,
} from "@ludensagent/composition/grants";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import {
  deriveEnvironmentBindingId,
  stampedSourcesForSession,
} from "@ludensagent/composition/events";
import { startObservationFeed } from "@ludensagent/composition/observations";
import type { GameAdapterHost } from "@ludensagent/composition/adapter-module";
import type { GameSignal } from "@ludensagent/core/events";
import type { ContextPromptInput } from "@ludensagent/core/context/types.ts";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";

const BINDING = { portId: "p", scopeId: "s" };
const ROOT = {
  namespace: "test",
  skillId: "work",
  version: "1.0.0",
  contentHash: "hash",
};

function grant(overrides: Partial<SessionGrantConfig> = {}): SessionGrantConfig {
  return {
    sessionId: "session-1",
    grantRef: "grant-1",
    allowedNamespaces: ["test"],
    ...overrides,
  };
}

describe("createSessionGrantAuthority", () => {
  it("allows a trusted configured grant", async () => {
    const authority = createSessionGrantAuthority([grant()]);
    assert.deepEqual(
      await authority.check({
        sessionId: "session-1",
        grantRef: "grant-1",
        root: ROOT,
        requiredNamespaces: ["test"],
      }),
      { allowed: true, grantRef: "grant-1", allowedNamespaces: ["test"] }
    );
  });

  it("denies unknown, foreign, revoked and uncovered grants", async () => {
    const authority = createSessionGrantAuthority([
      grant(),
      grant({ grantRef: "revoked", revoked: true }),
      grant({ grantRef: "limited", allowedNamespaces: ["other"] }),
    ]);
    const cases = [
      {
        name: "missing",
        request: {
          sessionId: "session-1",
          grantRef: "missing",
          root: ROOT,
          requiredNamespaces: ["test"],
        },
        code: "grant_not_found",
      },
      {
        name: "foreign",
        request: {
          sessionId: "session-2",
          grantRef: "grant-1",
          root: ROOT,
          requiredNamespaces: ["test"],
        },
        code: "grant_session_mismatch",
      },
      {
        name: "revoked",
        request: {
          sessionId: "session-1",
          grantRef: "revoked",
          root: ROOT,
          requiredNamespaces: ["test"],
        },
        code: "grant_revoked",
      },
      {
        name: "namespace",
        request: {
          sessionId: "session-1",
          grantRef: "limited",
          root: ROOT,
          requiredNamespaces: ["test"],
        },
        code: "namespace_not_granted",
      },
    ] as const;
    for (const testCase of cases) {
      const result = await authority.check(testCase.request);
      assert.equal(result.allowed, false, testCase.name);
      if (!result.allowed) {
        assert.equal(result.code, testCase.code, testCase.name);
      }
    }
  });

  it("binds configured grants to the composition-created Session id", async () => {
    const authority = createSessionGrantAuthority(
      [grant({ sessionId: undefined })],
      "ses_generated"
    );
    assert.equal(
      (
        await authority.check({
          sessionId: "ses_generated",
          grantRef: "grant-1",
          root: ROOT,
          requiredNamespaces: ["test"],
        })
      ).allowed,
      true
    );
    const foreign = await authority.check({
      sessionId: "session-1",
      grantRef: "grant-1",
      root: ROOT,
      requiredNamespaces: ["test"],
    });
    assert.equal(foreign.allowed, false);
    if (!foreign.allowed) {
      assert.equal(foreign.code, "grant_session_mismatch");
    }
  });

  it("returns configured effect limits", async () => {
    const authority = createSessionGrantAuthority([
      grant({
        effectLimits: [{ effectKey: "energy", amount: 2 }],
      }),
    ]);
    const result = await authority.check({
      sessionId: "session-1",
      grantRef: "grant-1",
      root: ROOT,
      requiredNamespaces: ["test"],
    });
    assert.equal(result.allowed, true);
    if (result.allowed) {
      assert.deepEqual(result.effectLimits, [
        { effectKey: "energy", amount: 2 },
      ]);
    }
  });

  it("enforces per-grant operation budgets", async () => {
    const authority = createSessionGrantAuthority([
      grant({ maxCalls: 1 }),
    ]);
    const operation = {
      implementation: {
        registrationId: "r",
        providerRegistrationRevision: "1",
        bindingKey: "b",
        implementationId: "i",
        implementationVersion: "1",
      },
      namespace: "test",
      inputs: {},
    };
    const request = {
      sessionId: "session-1",
      grantRef: "grant-1",
      root: ROOT,
      requiredNamespaces: ["test"],
      operation,
    } as const;
    assert.equal((await authority.check(request)).allowed, true);
    const second = await authority.check(request);
    assert.equal(second.allowed, false);
    if (!second.allowed) {
      assert.equal(second.code, "grant_exhausted");
    }
  });

  it("rejects malformed and duplicate configuration", () => {
    assert.throws(
      () => createSessionGrantAuthority([grant({ grantRef: "" })]),
      /grantRef/
    );
    assert.throws(
      () => createSessionGrantAuthority([grant(), grant()]),
      /duplicate/
    );
    assert.throws(
      () => createSessionGrantAuthority([grant({ sessionId: undefined })]),
      /bound Session id/
    );
    assert.throws(
      () =>
        createSessionGrantAuthority([
          grant({ sessionId: "one" }),
          grant({ grantRef: "grant-2", sessionId: "two" }),
        ]),
      /share one Session id/
    );
  });
});

describe("createToolAccessPolicy", () => {
  it("pauses precisely the three allowlisted dispatch tools during a macro retrospective", async () => {
    const dispatch = ["skill__execute", "skill__sequence", "skill__queue_next"];
    const open = ["world__status", "resource__query", "resource__read", "capability__list",
      "skill__status", "skill__result", "skill__cancel", "cognitive__analyze", "context__read",
      "context__workspace", "context__agenda", "context__commit", "memory__record", "blueprint__plan",
      "blueprint__design", "skill__author", "skill__manage"];
    let active = true;
    const policy = createToolAccessPolicy({ isMacroRetrospectiveActive: () => active });
    const restricted = createToolAccessPolicy({ allowedTools: open, isMacroRetrospectiveActive: () => active });
    for (active of [true, false]) {
      for (const name of new Set([...dispatch, ...open, ...DEFAULT_ALLOWED_TOOLS, "unknown__tool"])) {
        const request = { tool: { name } as never, context: {} as never };
        const decision = await policy.check(request);
        const label = `${name}, gate active=${active}`;
        if (name === "unknown__tool") {
          assert.equal(!decision.allowed && decision.code, "permission_denied", label);
        } else if (dispatch.includes(name) && active) {
          assert.ok(!decision.allowed, label);
          assert.equal(decision.code, "unavailable", label);
          assert.match(decision.reason, /reaffirmApproach to keep the current plan.*resume immediately on the next turn/, label);
        } else {
          assert.deepEqual(decision, { allowed: true }, label);
        }
        if (dispatch.includes(name)) {
          const excluded = await restricted.check(request);
          assert.equal(!excluded.allowed && excluded.code, "permission_denied", label);
        }
      }
    }
  });

  it("allows documented tools and denies unknown ones", async () => {
    const policy = createToolAccessPolicy();
    const allow = await policy.check({
      tool: { name: DEFAULT_ALLOWED_TOOLS[0] } as never,
      context: {} as never,
    });
    assert.deepEqual(allow, { allowed: true });
    assert.equal(DEFAULT_ALLOWED_TOOLS.includes(SCHEDULE_WAKEUP_TOOL_NAME), true);
    assert.equal(DEFAULT_ALLOWED_TOOLS.includes("memory__record"), true);
    assert.equal(DEFAULT_ALLOWED_TOOLS.includes("cognitive__analyze"), true);
    assert.deepEqual(
      await policy.check({
        tool: { name: "memory__record" } as never,
        context: {} as never,
      }),
      { allowed: true }
    );
    assert.deepEqual(
      await policy.check({
        tool: { name: SCHEDULE_WAKEUP_TOOL_NAME } as never,
        context: {} as never,
      }),
      { allowed: true }
    );
    const deny = await policy.check({
      tool: { name: "unknown__tool" } as never,
      context: {} as never,
    });
    assert.equal(deny.allowed, false);
    if (!deny.allowed) {
      assert.equal(deny.code, "permission_denied");
    }
  });

  it("accepts an explicit narrower list", async () => {
    const policy = createToolAccessPolicy({ allowedTools: ["only"] });
    assert.deepEqual(
      await policy.check({
        tool: { name: "only" } as never,
        context: {} as never,
      }),
      { allowed: true }
    );
    assert.equal(
      (
        await policy.check({
          tool: { name: "other" } as never,
          context: {} as never,
        })
      ).allowed,
      false
    );
  });

  it("filters blueprint and skill-derivation tools via resolveDefaultAllowedTools", async () => {
    assert.equal(resolveDefaultAllowedTools(), DEFAULT_ALLOWED_TOOLS);
    const noBlueprints = resolveDefaultAllowedTools({ blueprintsEnabled: false });
    assert.equal(noBlueprints.some((name) => BLUEPRINT_TOOL_NAME_SET.has(name)), false);
    const noDerivation = resolveDefaultAllowedTools({
      skillDerivationEnabled: false,
      blueprintsEnabled: false,
    });
    assert.equal(noDerivation.includes("skill__manage"), false);
    assert.equal(noDerivation.includes("blueprint__plan"), false);
    const policy = createToolAccessPolicy({ allowedTools: noBlueprints });
    for (const toolName of ["blueprint__plan", "blueprint__design"]) {
      const result = await policy.check({
        tool: { name: toolName } as never,
        context: {} as never,
      });
      assert.equal(result.allowed, false, toolName);
      if (!result.allowed) {
        assert.equal(result.code, "permission_denied", toolName);
      }
    }
    assert.deepEqual(
      await policy.check({
        tool: { name: "context__workspace" } as never,
        context: {} as never,
      }),
      { allowed: true }
    );
  });
});

describe("createCompositionPrompts", () => {
  const autonomyClosing =
    "You choose goals, methods, trade-offs, and when to continue, pause, or change direction.\n" +
    "The framework provides capabilities, facts, constraints, and feedback; it does not choose your goals or strategy.";

  it("places operator persona first, keeps the prompt byte-stable, and closes with autonomy rules", () => {
    const cases: readonly {
      label: string;
      persona: string | undefined;
      expectedPrefix: string;
    }[] = [
      {
        label: "default (no persona)",
        persona: undefined,
        expectedPrefix: "Evidence rules:",
      },
      {
        label: "whitespace-only persona",
        persona: "   \n\t  ",
        expectedPrefix: "Evidence rules:",
      },
      {
        label: "trimmed operator persona",
        persona: "  A careful explorer.  ",
        expectedPrefix:
          "Operator-provided identity:\nA careful explorer.\n\nEvidence rules:",
      },
    ];

    for (const testCase of cases) {
      const prompts = createCompositionPrompts(testCase.persona);
      const first = prompts.systemPrompt({} as ContextPromptInput);
      const second = prompts.systemPrompt({} as ContextPromptInput);
      assert.equal(first, second, `${testCase.label}: byte-stable`);
      assert.ok(
        first.startsWith(testCase.expectedPrefix),
        `${testCase.label}: starts with expected prefix`
      );
      assert.ok(
        first.endsWith(autonomyClosing),
        `${testCase.label}: ends with autonomy statement`
      );
      assert.doesNotMatch(
        first,
        /skill__|knowledge body|gridworld/,
        `${testCase.label}: excludes dynamic/game content`
      );
      assert.doesNotMatch(
        first,
        /^You are Ludens/,
        `${testCase.label}: omits hardcoded Ludens intro`
      );
      assert.match(
        first,
        /On tool-call turns, keep prose empty or to one brief sentence/,
        `${testCase.label}: includes concise tool-call output rule`
      );
      assert.match(
        first,
        /Call independent read-only\/lookup tools in parallel/,
        `${testCase.label}: includes parallel lookup and sequence guidance`
      );
      assert.match(
        first,
        /asynchronous skill-authoring tools are visible.*without blocking ongoing actions/i,
        `${testCase.label}: documents non-blocking skill authoring without leaking tool names`
      );
    }

    const prompts = createCompositionPrompts();
    const fast = prompts.runtimeInstructions({
      profile: { mode: "fast" },
    } as ContextPromptInput);
    const deliberate = prompts.runtimeInstructions({
      profile: { mode: "deliberate" },
    } as ContextPromptInput);
    assert.equal(fast, "");
    assert.equal(deliberate, "");
    assert.equal(fast, deliberate, "runtimeInstructions stays mode-invariant for prefix caching");
  });

  it("keeps game-agnostic trade-off and standing-response guidance stable across modes", () => {
    const prompts = createCompositionPrompts();
    const fast = prompts.systemPrompt({
      profile: { mode: "fast" },
    } as ContextPromptInput);
    const deliberate = prompts.systemPrompt({
      profile: { mode: "deliberate" },
    } as ContextPromptInput);
    assert.equal(fast, deliberate);
    assert.doesNotMatch(fast, /\b(?:minecraft|pickaxe|iron|shield|zombie|furnace)\b/i);
    assert.match(
      fast,
      /^Evidence rules:\n- Distinguish request acceptance, execution start, execution completion, observed state change, and goal completion\.\n- A successful function return does not prove that the intended outcome happened\.\n- Separate external knowledge, direct observation, your own inference, and learned skills\.\n/
    );
    const [evidence, output] = fast.split("\n\nOutput rules:\n");
    assert.match(evidence, /stale or prior-session observations.*unverified estimates until re-observed.*weigh verification cost/);
    assert.match(output, /scarce or high-tier gear.*weigh consumption, replacement scarcity, and available lower-cost alternatives.*consult cognitive analysis tools when visible/);
    assert.match(output, /cheap, easily replaceable tools near zero durability.*finish using, repair-combine, or discard/i);
    assert.match(output, /standing-response \(reflex\) tools are visible.*reflex__design.*compiles an IR standing order.*whether to design, renew, or clear reflexes is always your choice/);
    assert.ok(fast.endsWith(autonomyClosing));
  });
});

describe("event sources", () => {
  it("derives a stable binding id", () => {
    const input = {
      packageId: "pkg",
      adapterId: "adapter",
      gameId: "game",
      world: { worldKey: "w", worldId: "w", generation: "g" },
    };
    assert.match(
      deriveEnvironmentBindingId(input),
      /^envbind:sha256:[0-9a-f]{64}$/
    );
    assert.equal(deriveEnvironmentBindingId(input), deriveEnvironmentBindingId(input));
    assert.notEqual(
      deriveEnvironmentBindingId(input),
      deriveEnvironmentBindingId({
        ...input,
        world: { ...input.world, generation: "g2" },
      })
    );
  });

  it("stamps one or many signals and preserves null", () => {
    const signal: GameSignal = {
      id: "e1",
      sessionId: "s",
      gameId: "g",
      source: "src",
      category: "world",
      type: "t",
      urgency: "normal",
      summary: "fact",
      timestamp: 1,
      payload: null,
    };
    const normalize = (
      result: GameSignal | GameSignal[] | null
    ) => {
      const sources = stampedSourcesForSession({
        eventSource: {
          source: {
            id: "src",
            async subscribe() {
              return () => undefined;
            },
          },
          createNormalizer: () => ({ normalize: () => result }),
        },
        environmentBindingId: "binding",
      })({ sessionId: "s" });
      return sources[0]!.normalizer.normalize(null);
    };
    const single = normalize(signal) as GameSignal;
    assert.equal(single.environmentBindingId, "binding");
    const many = normalize([signal]) as GameSignal[];
    assert.equal(many[0]?.environmentBindingId, "binding");
    assert.equal(normalize(null), null);
  });

  it("drops and reports a signal with a foreign binding", () => {
    const signal: GameSignal = {
      id: "e1",
      sessionId: "s",
      gameId: "g",
      source: "src",
      category: "world",
      type: "t",
      urgency: "normal",
      summary: "fact",
      timestamp: 1,
      payload: null,
      environmentBindingId: "foreign",
    };
    const violations: GameSignal[] = [];
    const sources = stampedSourcesForSession({
      eventSource: {
        source: {
          id: "src",
          async subscribe() {
            return () => undefined;
          },
        },
        createNormalizer: () => ({ normalize: () => signal }),
      },
      environmentBindingId: "binding",
      onBindingViolation: (event) => violations.push(event),
    })({ sessionId: "s" });
    assert.equal(sources[0]!.normalizer.normalize(null), null);
    assert.equal(violations.length, 1);
    assert.equal(violations[0]?.id, "e1");
  });

  it("returns no sources without an adapter event source", () => {
    const sources = stampedSourcesForSession({
      environmentBindingId: "binding",
    })({ sessionId: "s" });
    assert.deepEqual(sources, []);
  });
});

describe("observation feed", () => {
  it("ingests batches without starting work and stops on close", async () => {
    const batches: WorldObservationBatch[] = [];
    let listener: ((batch: WorldObservationBatch) => void) | undefined;
    const ingested: unknown[] = [];
    const host = {
      subscribeObservations(callback: (batch: WorldObservationBatch) => void) {
        listener = callback;
        return () => undefined;
      },
    } as unknown as GameAdapterHost;
    const provider = {
      async ingest(batch: WorldObservationBatch) {
        ingested.push(batch.cursor);
        return { accepted: 1 } as never;
      },
    } as never;
    const trusted = {
      expectedAdapterId: "adapter",
      world: { worldId: "w", generation: "g" },
    };
    const observationBatch = (cursor: string) => ({
      world: { worldId: "w", generation: "g", adapterId: "adapter" } as never,
      observations: [],
      cursor,
    });
    const stop = startObservationFeed({
      host,
      provider,
      scope: { type: "global" },
      ...trusted,
      onIngested: (result) => batches.push(result as never),
    });
    listener?.(observationBatch("c1"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(ingested, ["c1"]);
    assert.equal(batches.length, 1);
    stop();
    listener?.(observationBatch("c2"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(ingested, ["c1"]);
  });

  it("rejects a batch from another environment", async () => {
    let listener: ((batch: WorldObservationBatch) => void) | undefined;
    const rejected: string[] = [];
    const ingested: unknown[] = [];
    const host = {
      subscribeObservations(callback: (batch: WorldObservationBatch) => void) {
        listener = callback;
        return () => undefined;
      },
    } as unknown as GameAdapterHost;
    startObservationFeed({
      host,
      provider: {
        async ingest() {
          ingested.push("ingested");
          return {} as never;
        },
      } as never,
      scope: { type: "global" },
      expectedAdapterId: "adapter",
      world: { worldId: "w", generation: "g" },
      onRejected: (reason) => rejected.push(reason),
    });
    listener?.({
      world: {
        worldId: "other",
        generation: "g",
        adapterId: "adapter",
      } as never,
      observations: [],
      cursor: "c1",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ingested.length, 0);
    assert.equal(rejected.length, 1);
  });

  it("reports ingest failures and handles a missing stream", async () => {
    let listener: ((batch: WorldObservationBatch) => void) | undefined;
    const errors: unknown[] = [];
    const host = {
      subscribeObservations(callback: (batch: WorldObservationBatch) => void) {
        listener = callback;
        return () => undefined;
      },
    } as unknown as GameAdapterHost;
    const provider = {
      async ingest() {
        throw new Error("ingest failed");
      },
    } as never;
    const trusted = {
      expectedAdapterId: "adapter",
      world: { worldId: "w", generation: "g" },
    };
    const stop = startObservationFeed({
      host,
      provider,
      scope: { type: "global" },
      ...trusted,
      onError: (error) => errors.push(error),
    });
    listener?.({
      world: { worldId: "w", generation: "g", adapterId: "adapter" } as never,
      observations: [],
      cursor: "c1",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(errors.length, 1);
    stop();
    assert.equal(
      startObservationFeed({
        host: {} as GameAdapterHost,
        provider,
        scope: { type: "global" },
        expectedAdapterId: "adapter",
        world: { worldId: "w", generation: "g" },
      })(),
      undefined
    );
  });
});

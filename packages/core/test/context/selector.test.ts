import assert from "node:assert/strict";
import test from "node:test";

import { ContextError } from "@ludensagent/core/context/errors.ts";
import { groupMessages } from "@ludensagent/core/context/groups.ts";
import { selectContext } from "@ludensagent/core/context/selector.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextEntry,
  ContextMessageGroup,
  ContextProfile,
  ContextSelectionRequest,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { MindTrigger } from "@ludensagent/core/session/types.ts";

const estimator = createTokenEstimator({
  asciiCharsPerToken: 4,
  cjkCharsPerToken: 1,
  digitCharsPerToken: 1,
  punctuationCharsPerToken: 1,
  jsonCharsPerToken: 1,
  otherCharsPerToken: 1,
  messageOverhead: 0,
  toolOverhead: 0,
  safetyRatio: 1,
});

const profile = (options: {
  maxInputTokens?: number;
  maxHistoryMessages?: number;
  maxDynamicEntries?: number;
} = {}): ContextProfile => ({
  mode: "fast",
  budget: {
    maxInputTokens: options.maxInputTokens ?? 10_000,
    maxOutputTokens: 100,
  },
  maxHistoryMessages: options.maxHistoryMessages ?? 10,
  maxDynamicEntries: options.maxDynamicEntries ?? 10,
  retrieval: "minimal",
});

const user = (
  id: string,
  content = "hello",
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "user",
  content,
  createdAt: 1,
  ...overrides,
});

const assistant = (
  id: string,
  content = "done",
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "assistant",
  content,
  createdAt: 2,
  ...overrides,
});

const assistantCall = (
  id: string,
  callId: string,
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "assistant",
  createdAt: 2,
  toolCalls: [{ id: callId, name: "inspect", arguments: {} }],
  ...overrides,
});

const at = (message: MindMessage, sequence: number) => ({
  message,
  transcriptSequence: sequence,
});

const scheduled: MindTrigger = { type: "scheduled", reason: "x" };

function request(
  overrides: Partial<ContextSelectionRequest> = {}
): ContextSelectionRequest {
  return {
    profile: profile(),
    trigger: scheduled,
    focus: {},
    signals: [],
    groups: [],
    activeExecutions: [],
    retrievedEntries: [],
    estimator,
    fixedTokens: 0,
    now: 100,
    ...overrides,
  };
}

function expectContextError(
  fn: () => unknown,
  code: ContextError["code"],
  label: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof ContextError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("selection retains mandatory focus, executions, and the current turn", () => {
  const trigger: MindTrigger = { type: "user_input", content: "go" };
  const groups = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    trigger,
    entries: [
      at(user("msg_u1", "old", { metadata: { turnId: "turn_0" } }), 1),
      at(assistant("msg_a1", "old reply"), 2),
      at(user("msg_u2", "go", { metadata: { turnId: "turn_1" } }), 3),
      at(assistant("msg_a2", "working", { metadata: { turnId: "turn_1" } }), 4),
    ],
  });

  const result = selectContext(
    request({
      trigger,
      groups,
      focus: {
        goal: {
          id: "goal_1",
          description: "reach safety",
          status: "active",
          constraints: ["do not attack"],
        },
        stateSummary: "standing near the gate",
        activeTaskIds: ["task_1"],
        importantDecisions: [
          { id: "decision_1", summary: "avoid the north road" },
        ],
      },
      activeExecutions: [
        {
          externalExecutionId: "exec_1",
          status: "running",
          capability: "move",
        },
      ],
    })
  );

  assert.deepEqual(
    result.history.map((message) => message.id),
    ["msg_u1", "msg_a1", "msg_u2", "msg_a2"]
  );
  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    [
      "goal:goal_1",
      "state:summary",
      "state:tasks",
      "decision:decision_1",
      "execution:exec_1",
    ]
  );
  assert.deepEqual(result.droppedGroups, []);
  assert.deepEqual(result.droppedEntries, []);
  assert.equal(result.historyTokens, 7);
  assert.deepEqual(
    result.dynamicEntries.map((entry) => [entry.id, entry.origin]),
    [
      ["goal:goal_1", "focus"],
      ["state:summary", "focus"],
      ["state:tasks", "focus"],
      ["decision:decision_1", "focus"],
      ["execution:exec_1", "focus"],
    ]
  );
  assert.equal(result.dynamicEntries[0].references?.includes("goal:goal_1"), true);
  assert.equal(
    result.dynamicEntries[0].references?.includes("constraint:goal_1:0"),
    true
  );
});

test("selection trims whole groups and drops incomplete history", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_u1"), 1),
      at(assistant("msg_a1"), 2),
      at(user("msg_u2"), 3),
      at(assistant("msg_a2"), 4),
    ],
  });
  const trimmed = selectContext(
    request({ groups, profile: profile({ maxHistoryMessages: 2 }) })
  );
  assert.deepEqual(
    trimmed.history.map((message) => message.id),
    ["msg_u2", "msg_a2"]
  );
  assert.deepEqual(
    trimmed.droppedGroups.map((group) => [group.groupId, group.reason]),
    [
      ["group:seq:2", "max_history"],
      ["group:seq:1", "max_history"],
    ]
  );
  assert.deepEqual(
    trimmed.trimmedMessageIds,
    ["msg_u1", "msg_a1"]
  );

  const incomplete = groupMessages({
    estimator,
    entries: [at(assistantCall("msg_call", "call_1"), 1)],
  });
  const dropped = selectContext(request({ groups: incomplete }));
  assert.deepEqual(dropped.history, []);
  assert.deepEqual(
    dropped.droppedGroups.map((group) => [group.groupId, group.reason]),
    [["group:seq:1", "incomplete"]]
  );
});

test("a pinned incomplete group is invalid context", () => {
  const groups = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    entries: [
      at(
        assistantCall("msg_call", "call_1", { metadata: { turnId: "turn_1" } }),
        1
      ),
    ],
  });
  expectContextError(
    () => selectContext(request({ groups })),
    "invalid_context",
    "pinned incomplete group"
  );
});

test("selection respects the hard input budget at group boundaries", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_u1"), 1),
      at(assistant("msg_a1"), 2),
      at(user("msg_u2"), 3),
      at(assistant("msg_a2"), 4),
    ],
  });
  const result = selectContext(
    request({
      groups,
      profile: profile({ maxInputTokens: 15 }),
    })
  );

  // The first crossing trims to the low watermark (80% of the history pool),
  // so both oldest single-message groups are dropped whole instead of only
  // the two-token group.
  assert.deepEqual(
    result.history.map((message) => message.id),
    ["msg_u2", "msg_a2"]
  );
  assert.deepEqual(result.trimmedMessageIds, ["msg_u1", "msg_a1"]);
  assert.deepEqual(result.droppedGroups, [
    { groupId: "group:seq:1", reason: "over_limit" },
    { groupId: "group:seq:2", reason: "over_limit" },
  ]);

  expectContextError(
    () =>
      selectContext(
        request({
          groups,
          profile: profile({ maxInputTokens: 5 }),
          fixedTokens: 10,
        })
      ),
    "budget_exhausted",
    "fixed tokens over budget"
  );

  const pinned = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    entries: [
      at(user("msg_u", "hello", { metadata: { turnId: "turn_1" } }), 1),
    ],
  });
  expectContextError(
    () =>
      selectContext(
        request({
          groups: pinned,
          profile: profile({ maxInputTokens: 11 }),
        })
      ),
    "budget_exhausted",
    "pinned turn plus trigger over budget"
  );
});

function tokenGroup(sequence: number, tokens: number): ContextMessageGroup {
  return {
    id: `group:seq:${sequence}`,
    messages: [
      { id: `msg_g${sequence}`, role: "user", content: "", createdAt: 1 },
    ],
    tokenCount: tokens,
    importance: 1,
    freshness: "recent",
    pinned: false,
    complete: true,
    firstSequence: sequence,
    lastSequence: sequence,
  };
}

test("token hysteresis trims to the low watermark and holds the boundary", () => {
  const groups = Array.from({ length: 13 }, (_, index) =>
    tokenGroup(index + 1, 100)
  );
  const wide = profile({ maxInputTokens: 1000 });
  const pinned = { ...tokenGroup(0, 50), pinned: true };
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly groups: ContextMessageGroup[];
    readonly profile: ContextProfile;
    readonly previous?: string;
    readonly fixedTokens?: number;
    readonly start: string | undefined;
    readonly messages: readonly string[];
    readonly trimmed?: number;
  }> = [
    {
      label: "first crossing trims to the low watermark",
      groups: groups.slice(0, 10),
      profile: wide,
      start: "group:seq:6",
      messages: ["msg_g6", "msg_g7", "msg_g8", "msg_g9", "msg_g10"],
    },
    {
      label: "a small append holds the boundary",
      groups: groups.slice(0, 11),
      profile: wide,
      previous: "group:seq:6",
      start: "group:seq:6",
      messages: [
        "msg_g6",
        "msg_g7",
        "msg_g8",
        "msg_g9",
        "msg_g10",
        "msg_g11",
      ],
      trimmed: 5,
    },
    {
      label: "crossing the high watermark again moves the boundary",
      groups,
      profile: wide,
      previous: "group:seq:6",
      start: "group:seq:9",
      messages: ["msg_g9", "msg_g10", "msg_g11", "msg_g12", "msg_g13"],
    },
    {
      label: "a stale boundary falls back to the count window",
      groups: groups.slice(0, 10),
      profile: wide,
      previous: "group:seq:99",
      start: "group:seq:6",
      messages: ["msg_g6", "msg_g7", "msg_g8", "msg_g9", "msg_g10"],
    },
    {
      label: "the count window wins when it moves past the boundary",
      groups: groups.slice(0, 11),
      profile: profile({ maxInputTokens: 1000, maxHistoryMessages: 5 }),
      previous: "group:seq:6",
      start: "group:seq:7",
      messages: ["msg_g7", "msg_g8", "msg_g9", "msg_g10", "msg_g11"],
    },
    {
      label: "fixed overhead growth trims from the carried boundary",
      groups: groups.slice(0, 11),
      profile: wide,
      previous: "group:seq:6",
      fixedTokens: 200,
      start: "group:seq:8",
      messages: ["msg_g8", "msg_g9", "msg_g10", "msg_g11"],
    },
    {
      label: "pinned groups stay while the optional boundary holds",
      groups: [pinned, ...groups.slice(0, 11)],
      profile: wide,
      previous: "group:seq:6",
      start: "group:seq:6",
      messages: [
        "msg_g0",
        "msg_g6",
        "msg_g7",
        "msg_g8",
        "msg_g9",
        "msg_g10",
        "msg_g11",
      ],
    },
    {
      label: "no optional history omits the boundary",
      groups: [{ ...tokenGroup(1, 100), complete: false }],
      profile: wide,
      start: undefined,
      messages: [],
    },
  ];
  for (const entry of cases) {
    const result = selectContext(
      request({
        groups: entry.groups,
        profile: entry.profile,
        ...(entry.previous === undefined
          ? {}
          : { previousHistoryStartGroupId: entry.previous }),
        ...(entry.fixedTokens === undefined
          ? {}
          : { fixedTokens: entry.fixedTokens }),
      })
    );
    assert.equal(result.historyStartGroupId, entry.start, entry.label);
    assert.deepEqual(
      result.history.map((message) => message.id),
      entry.messages,
      entry.label
    );
    if (entry.trimmed !== undefined) {
      assert.equal(
        result.trimmedMessageIds.length,
        entry.trimmed,
        entry.label
      );
    }
  }
});

test("a terminal continuation supersedes only starts for the same execution before signal admission", () => {
  const start = "continuation:started:job:1:100";
  const terminal = "continuation:terminal:job:1:2";
  const running = "continuation:started:job:10:200";
  for (const [label, ids, limit, expected] of [
    ["terminal arrives last", [start, running, terminal], 3, [terminal, running]],
    ["replayed starts cannot use a slot", [terminal, running, start, "continuation:started:job:1:101"], 2, [running, terminal]],
    ["no terminal", [start, running], 2, [running, start]],
    ["similar signal is not terminal evidence", [start, "continuation:terminal:job:1:"], 2, ["continuation:terminal:job:1:", start]],
  ] as const) {
    const result = selectContext(request({
      profile: profile({ maxDynamicEntries: limit }),
      signals: ids.map((id, createdAt) => ({ id, kind: "event", summary: id, createdAt })),
    }));
    assert.deepEqual(result.dynamicEntries.filter(entry => entry.origin === "signal").map(entry => entry.sourceId),
      expected, label);
  }
});

test("signals are selected newest-first within the optional cap", () => {
  const result = selectContext(
    request({
      profile: profile({ maxDynamicEntries: 2 }),
      signals: [
        { id: "s1", kind: "event", summary: "one", createdAt: 1 },
        { id: "s2", kind: "observation", summary: "two", createdAt: 2 },
        { id: "s3", kind: "execution", summary: "three", createdAt: 3 },
      ],
    })
  );

  assert.deepEqual(
    result.dynamicEntries.map((entry) => [entry.id, entry.origin]),
    [
      ["trigger:scheduled", "trigger"],
      ["signal:s3", "signal"],
      ["signal:s2", "signal"],
    ]
  );
  assert.deepEqual(
    result.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["signal:s1", "max_dynamic_entries"]]
  );

  const tight = selectContext(
    request({
      profile: profile({ maxInputTokens: 12 }),
      signals: [
        { id: "s1", kind: "event", summary: "one", createdAt: 1 },
      ],
    })
  );
  assert.deepEqual(tight.droppedEntries.map((item) => item.entry.id), [
    "signal:s1",
  ]);
  assert.equal(tight.droppedEntries[0].reason, "over_limit");
});

test("retrieval fits the tail budget and never displaces history", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_u1"), 1),
      at(user("msg_u2"), 2),
      at(user("msg_u3"), 3),
    ],
  });
  const retrieved: ContextEntry = {
    id: "retrieved_1",
    type: "knowledge",
    source: "knowledge",
    content: "abcd",
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
  };

  // The mandatory trigger consumes the tail share, leaving no room for
  // retrieval. It is dropped; history stays intact.
  const tight = selectContext(
    request({
      groups,
      profile: profile({ maxInputTokens: 30 }),
      retrievedEntries: [retrieved],
    })
  );
  assert.deepEqual(
    tight.history.map((message) => message.id),
    ["msg_u1", "msg_u2", "msg_u3"]
  );
  assert.deepEqual(
    tight.dynamicEntries.map((entry) => [entry.id, entry.origin]),
    [["trigger:scheduled", "trigger"]]
  );
  assert.deepEqual(
    tight.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["retrieved_1", "over_limit"]]
  );
  assert.deepEqual(tight.droppedGroups, []);

  // With a larger budget the same entry fits the tail share and is selected,
  // still without removing any history group.
  const roomy = selectContext(
    request({
      groups,
      profile: profile({ maxInputTokens: 100 }),
      retrievedEntries: [retrieved],
    })
  );
  assert.deepEqual(
    roomy.history.map((message) => message.id),
    ["msg_u1", "msg_u2", "msg_u3"]
  );
  assert.deepEqual(
    roomy.dynamicEntries.map((entry) => [entry.id, entry.origin]),
    [
      ["trigger:scheduled", "trigger"],
      ["retrieved_1", "retrieval"],
    ]
  );

  const tooLarge: ContextEntry = {
    ...retrieved,
    id: "retrieved_large",
    content: "a".repeat(100),
  };
  const oversized = selectContext(
    request({
      groups,
      profile: profile({ maxInputTokens: 100 }),
      retrievedEntries: [tooLarge],
    })
  );
  assert.deepEqual(
    oversized.history.map((message) => message.id),
    ["msg_u1", "msg_u2", "msg_u3"]
  );
  assert.deepEqual(oversized.droppedEntries.map((item) => item.entry.id), [
    "retrieved_large",
  ]);
  assert.equal(oversized.droppedEntries[0].reason, "over_limit");
  assert.deepEqual(oversized.droppedGroups, []);
});

test("triggers become explicit dynamic facts without unknown payloads", () => {
  const scheduledResult = selectContext(
    request({ trigger: { type: "scheduled", reason: "maintenance" } })
  );
  assert.equal(scheduledResult.dynamicEntries[0].id, "trigger:scheduled");
  assert.match(
    scheduledResult.dynamicEntries[0].content,
    /maintenance/
  );

  const gameEvent = selectContext(
    request({
      trigger: {
        type: "game_event",
        event: "rain started",
        payload: { secret: "do not leak" },
      },
    })
  );
  assert.equal(gameEvent.dynamicEntries[0].id, "trigger:event");
  assert.match(gameEvent.dynamicEntries[0].content, /rain started/);
  assert.match(gameEvent.dynamicEntries[0].content, /Payload omitted/);
  assert.equal(
    gameEvent.dynamicEntries[0].content.includes("secret"),
    false
  );

  const wakeupEvent = selectContext(
    request({
      trigger: {
        type: "game_event",
        event: "ludens.learning.opportunity",
        payload: {
          eventIds: ["evt_1"],
          summary: "opportunityId=opp_1\nkind=repeated_success_sequence",
          urgency: "high",
          secret: "never serialized",
        },
      },
    })
  );
  assert.equal(wakeupEvent.dynamicEntries[0].id, "trigger:event");
  assert.match(
    wakeupEvent.dynamicEntries[0].content,
    /Game event: ludens\.learning\.opportunity\nSummary: opportunityId=opp_1 kind=repeated_success_sequence/
  );
  assert.equal(wakeupEvent.dynamicEntries[0].content.includes("secret"), false);
  assert.equal(
    wakeupEvent.dynamicEntries[0].content.includes("Payload omitted"),
    false
  );

  const truncatedWakeup = selectContext(
    request({
      trigger: {
        type: "game_event",
        event: "ludens.learning.opportunity",
        payload: {
          eventIds: ["evt_2"],
          summary: "x".repeat(2_000),
        },
      },
    })
  );
  assert.ok(truncatedWakeup.dynamicEntries[0].content.endsWith("..."));
  assert.ok(truncatedWakeup.dynamicEntries[0].content.length < 1_300);

  for (const invalidPayload of [
    undefined,
    { eventIds: ["evt_bad"], summary: 123 },
    { eventIds: ["evt_blank"], summary: "   \n  " },
  ]) {
    const omitted = selectContext(
      request({
        trigger: {
          type: "game_event",
          event: "ludens.malformed",
          payload: invalidPayload,
        },
      })
    );
    assert.match(omitted.dynamicEntries[0].content, /Payload omitted/);
  }

  // Wakeup summary deduplication against selected history observations:
  const longSummary =
    "kind=skill_execution_completed executionId=exec_99 capability=move.travel_to status=completed observedAt=1764042000000";
  const dedupCases: ReadonlyArray<{
    readonly label: string;
    readonly eventIds: readonly string[];
    readonly summary: string;
    readonly historyRefs: ReadonlyArray<readonly string[]>;
    readonly maxHistoryMessages?: number;
    readonly expectCompact: boolean;
  }> = [
    {
      label: "single eventId present in selected history omits duplicate summary",
      eventIds: ["evt_obs_1"],
      summary: longSummary,
      historyRefs: [["evt_obs_1"]],
      expectCompact: true,
    },
    {
      label: "coalesced eventIds all present across selected history messages omit summary",
      eventIds: ["evt_obs_1", "evt_obs_2"],
      summary: longSummary,
      historyRefs: [["evt_obs_1"], ["evt_obs_2", "evt_obs_3"]],
      expectCompact: true,
    },
    {
      label: "missing eventId after history trim restores full wakeup summary",
      eventIds: ["evt_obs_old", "evt_obs_new"],
      summary: longSummary,
      historyRefs: [["evt_obs_old"], ["evt_obs_new"]],
      maxHistoryMessages: 1,
      expectCompact: false,
    },
    {
      label: "tiny summary shorter than compact placeholder stays verbatim",
      eventIds: ["evt_tiny"],
      summary: "ok",
      historyRefs: [["evt_tiny"]],
      expectCompact: false,
    },
  ];
  for (const tc of dedupCases) {
    const groups = groupMessages({
      estimator,
      entries: tc.historyRefs.map((refs, idx) =>
        at(
          user(`msg_ev_${idx}`, "[Event observation]", {
            metadata: { kind: "runtime_notice", contextRefs: [...refs] },
          }),
          idx + 1
        )
      ),
    });
    const out = selectContext(
      request({
        groups,
        profile: profile({
          ...(tc.maxHistoryMessages === undefined
            ? {}
            : { maxHistoryMessages: tc.maxHistoryMessages }),
        }),
        trigger: {
          type: "game_event",
          event: "ludens.execution.completed",
          payload: {
            eventIds: [...tc.eventIds],
            summary: tc.summary,
          },
        },
      })
    );
    const triggerFact = out.dynamicEntries.find((e) => e.id === "trigger:event");
    assert.ok(triggerFact !== undefined, tc.label);
    if (tc.expectCompact) {
      assert.equal(
        triggerFact.content,
        "Game event: ludens.execution.completed\nDetails: in history.",
        tc.label
      );
    } else {
      assert.equal(
        triggerFact.content,
        `Game event: ludens.execution.completed\nSummary: ${tc.summary}`,
        tc.label
      );
    }
  }

  const withSignal = selectContext(
    request({
      trigger: { type: "game_event", event: "rain started", payload: {} },
      signals: [
        { id: "event_1", kind: "event", summary: "rain started", createdAt: 1 },
      ],
    })
  );
  assert.deepEqual(
    withSignal.dynamicEntries.map((entry) => entry.id),
    ["trigger:event", "signal:event_1"],
    "the trigger fact must survive even when a signal exists"
  );

  const completed = selectContext(
    request({
      trigger: {
        type: "execution_completed",
        externalExecutionId: "exec_1",
        result: { secret: "do not leak" },
      },
    })
  );
  assert.equal(completed.dynamicEntries[0].id, "trigger:execution:exec_1");
  assert.match(completed.dynamicEntries[0].content, /completed/);
  assert.equal(
    completed.dynamicEntries[0].content.includes("do not leak"),
    false
  );

  const failed = selectContext(
    request({
      trigger: {
        type: "execution_failed",
        externalExecutionId: "exec_2",
        error: new Error("boom"),
      },
    })
  );
  assert.match(failed.dynamicEntries[0].content, /failed/);
  assert.match(failed.dynamicEntries[0].content, /Error details omitted/);
});

test("execution triggers keep both trigger and signal facts", () => {
  const result = selectContext(
    request({
      trigger: {
        type: "execution_completed",
        externalExecutionId: "exec_1",
        result: {},
      },
      signals: [
        { id: "event", kind: "event", summary: "unrelated", createdAt: 1 },
        {
          id: "exec_without_ref",
          kind: "execution",
          summary: "other",
          createdAt: 2,
        },
        {
          id: "exec_signal",
          kind: "execution",
          summary: "done",
          createdAt: 3,
          references: ["execution:exec_1"],
        },
      ],
    })
  );

  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    [
      "trigger:execution:exec_1",
      "signal:exec_signal",
      "signal:exec_without_ref",
      "signal:event",
    ]
  );
});

test("retrieved duplicates and the optional dynamic cap are recorded", () => {
  const retrieved: ContextEntry = {
    id: "retrieved_1",
    type: "memory",
    source: "memory",
    content: "abcd",
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
  };

  const duplicate = selectContext(
    request({ retrievedEntries: [retrieved, { ...retrieved }] })
  );
  assert.deepEqual(
    duplicate.dynamicEntries.map((entry) => entry.id),
    ["trigger:scheduled", "retrieved_1"]
  );
  assert.deepEqual(
    duplicate.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["retrieved_1", "duplicate"]]
  );

  const capped = selectContext(
    request({
      profile: profile({ maxDynamicEntries: 0 }),
      retrievedEntries: [retrieved],
    })
  );
  assert.deepEqual(
    capped.dynamicEntries.map((entry) => entry.id),
    ["trigger:scheduled"]
  );
  assert.deepEqual(
    capped.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["retrieved_1", "max_dynamic_entries"]]
  );
});

test("user input must already be present in the transcript", () => {
  const groups = groupMessages({
    estimator,
    entries: [at(assistant("msg_a1"), 1)],
  });
  expectContextError(
    () =>
      selectContext(
        request({
          groups,
          trigger: { type: "user_input", content: "go" },
        })
      ),
    "invalid_context",
    "missing current user input"
  );
});

test("the newest optional history group is not displaced by retrieval", () => {
  const groups = groupMessages({
    estimator,
    entries: [at(user("msg_u1"), 1)],
  });
  const retrieved: ContextEntry = {
    id: "retrieved_1",
    type: "knowledge",
    source: "knowledge",
    content: "abcdefghij",
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
  };

  const result = selectContext(
    request({
      groups,
      profile: profile({ maxInputTokens: 13 }),
      retrievedEntries: [retrieved],
    })
  );

  assert.deepEqual(
    result.history.map((message) => message.id),
    ["msg_u1"]
  );
  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    ["trigger:scheduled"]
  );
  assert.deepEqual(
    result.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["retrieved_1", "over_limit"]]
  );
});

test("an incomplete group is a hard history window boundary", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_u1"), 1),
      at(assistant("msg_a1"), 2),
      at(assistantCall("msg_call", "call_1"), 3),
    ],
  });
  const result = selectContext(request({ groups }));

  assert.deepEqual(result.history, []);
  assert.deepEqual(
    result.droppedGroups.map((group) => [group.groupId, group.reason]),
    [
      ["group:seq:3", "incomplete"],
      ["group:seq:2", "max_history"],
      ["group:seq:1", "max_history"],
    ]
  );
});

test("cross-source dynamic ids are deduplicated", () => {
  const result = selectContext(
    request({
      signals: [
        { id: "s1", kind: "event", summary: "one", createdAt: 2 },
      ],
      retrievedEntries: [
        {
          id: "signal:s1",
          type: "memory",
          source: "memory",
          content: "duplicate",
          createdAt: 1,
          provenance: "source",
          freshness: "recent",
        },
      ],
    })
  );

  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    ["trigger:scheduled", "signal:s1"]
  );
  assert.deepEqual(
    result.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["signal:s1", "duplicate"]]
  );
});

test("pinned messages may exceed maxHistoryMessages", () => {
  const groups = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    entries: [
      at(
        user("msg_u", "hello", { metadata: { turnId: "turn_1" } }),
        1
      ),
      at(
        assistant("msg_a", "done", { metadata: { turnId: "turn_1" } }),
        2
      ),
    ],
  });
  const result = selectContext(
    request({
      groups,
      profile: profile({ maxHistoryMessages: 1 }),
    })
  );
  assert.deepEqual(
    result.history.map((message) => message.id),
    ["msg_u", "msg_a"]
  );
});

test("a too-large newest group stops the optional history window", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_u1"), 1),
      at(assistant("msg_a1"), 2),
      at(
        {
          id: "msg_call",
          role: "assistant",
          createdAt: 3,
          toolCalls: [
            { id: "c1", name: "inspect", arguments: {} },
            { id: "c2", name: "inspect", arguments: {} },
          ],
        },
        3
      ),
      at(
        {
          id: "msg_t1",
          role: "tool",
          toolCallId: "c1",
          content: "ok",
          createdAt: 4,
        },
        4
      ),
      at(
        {
          id: "msg_t2",
          role: "tool",
          toolCallId: "c2",
          content: "ok",
          createdAt: 5,
        },
        5
      ),
    ],
  });

  const result = selectContext(
    request({ groups, profile: profile({ maxHistoryMessages: 2 }) })
  );
  assert.deepEqual(result.history, []);
  assert.deepEqual(
    result.droppedGroups.map((group) => [group.groupId, group.reason]),
    [
      ["group:seq:3", "max_history"],
      ["group:seq:2", "max_history"],
      ["group:seq:1", "max_history"],
    ]
  );
});

test("focus execution ids are merged with open execution refs", () => {
  const result = selectContext(
    request({
      focus: {
        activeExternalExecutionIds: ["exec_focus", "exec_open"],
      },
      activeExecutions: [
        {
          externalExecutionId: "exec_open",
          status: "running",
          capability: "move",
        },
      ],
    })
  );

  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    [
      "execution:exec_open",
      "execution:exec_focus",
      "trigger:scheduled",
    ]
  );
  assert.match(
    result.dynamicEntries[1].content,
    /is unknown/
  );
});

test("trigger facts remain mandatory when the dynamic cap is zero", () => {
  const result = selectContext(
    request({
      profile: profile({ maxDynamicEntries: 0 }),
      trigger: { type: "game_event", event: "rain", payload: {} },
      signals: [
        { id: "event_1", kind: "event", summary: "rain", createdAt: 1 },
      ],
    })
  );
  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    ["trigger:event"]
  );
  assert.deepEqual(
    result.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["signal:event_1", "max_dynamic_entries"]]
  );
});

test("duplicate dynamic ids and mismatched user input are rejected", () => {
  const duplicateSignals = selectContext(
    request({
      signals: [
        { id: "s1", kind: "event", summary: "one", createdAt: 1 },
        { id: "s1", kind: "event", summary: "two", createdAt: 2 },
      ],
    })
  );
  assert.deepEqual(
    duplicateSignals.dynamicEntries.map((entry) => entry.id),
    ["trigger:scheduled", "signal:s1"]
  );
  assert.deepEqual(
    duplicateSignals.droppedEntries.map((item) => [
      item.entry.id,
      item.reason,
    ]),
    [["signal:s1", "duplicate"]]
  );

  expectContextError(
    () =>
      selectContext(
        request({
          focus: {
            importantDecisions: [
              { id: "d1", summary: "one" },
              { id: "d1", summary: "two" },
            ],
          },
        })
      ),
    "invalid_context",
    "duplicate focus ids"
  );

  const pinned = groupMessages({
    estimator,
    trigger: { type: "user_input", content: "old" },
    entries: [at(user("msg_u", "old"), 1)],
  });
  expectContextError(
    () =>
      selectContext(
        request({
          groups: pinned,
          trigger: { type: "user_input", content: "new" },
        })
      ),
    "invalid_context",
    "mismatched user input"
  );

  const accepted = selectContext(
    request({
      groups: pinned,
      trigger: { type: "user_input", content: "old" },
    })
  );
  assert.deepEqual(
    accepted.history.map((message) => message.id),
    ["msg_u"]
  );
});

test("selection validates boundary input", () => {
  const base = request();
  const baseProfile = profile();
  const group = (
    overrides: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    id: "group_1",
    messages: [],
    pinned: false,
    complete: true,
    tokenCount: 0,
    ...overrides,
  });
  const cases: Array<{ name: string; value: unknown }> = [
    { name: "null request", value: null },
    { name: "invalid profile", value: { ...base, profile: null } },
    {
      name: "invalid mode",
      value: { ...base, profile: { ...baseProfile, mode: "other" } },
    },
    {
      name: "invalid budget object",
      value: { ...base, profile: { ...baseProfile, budget: null } },
    },
    {
      name: "invalid max input",
      value: {
        ...base,
        profile: {
          ...baseProfile,
          budget: { maxInputTokens: 0, maxOutputTokens: 1 },
        },
      },
    },
    {
      name: "invalid max output",
      value: {
        ...base,
        profile: {
          ...baseProfile,
          budget: { maxInputTokens: 1, maxOutputTokens: 0 },
        },
      },
    },
    {
      name: "invalid max history",
      value: { ...base, profile: { ...baseProfile, maxHistoryMessages: -1 } },
    },
    {
      name: "invalid max dynamic",
      value: { ...base, profile: { ...baseProfile, maxDynamicEntries: -1 } },
    },
    {
      name: "invalid max tools",
      value: { ...base, profile: { ...baseProfile, maxToolDefinitions: 0 } },
    },
    {
      name: "invalid retrieval",
      value: { ...base, profile: { ...baseProfile, retrieval: "other" } },
    },
    { name: "invalid fixed tokens", value: { ...base, fixedTokens: -1 } },
    { name: "invalid now", value: { ...base, now: -1 } },
    { name: "invalid groups", value: { ...base, groups: "no" } },
    { name: "non-object group", value: { ...base, groups: [null] } },
    {
      name: "invalid group id",
      value: { ...base, groups: [group({ id: "" })] },
    },
    {
      name: "invalid group messages",
      value: { ...base, groups: [group({ messages: "no" })] },
    },
    {
      name: "invalid group pinned",
      value: { ...base, groups: [group({ pinned: "yes" })] },
    },
    {
      name: "invalid group complete",
      value: { ...base, groups: [group({ complete: "yes" })] },
    },
    {
      name: "invalid group message",
      value: {
        ...base,
        groups: [group({ messages: [{ id: "", role: "user", createdAt: 1 }] })],
      },
    },
    {
      name: "duplicate group id",
      value: {
        ...base,
        groups: [group(), group()],
      },
    },
    {
      name: "duplicate message id",
      value: {
        ...base,
        groups: [
          group({
            messages: [
              { id: "msg_1", role: "user", createdAt: 1 },
              { id: "msg_1", role: "assistant", createdAt: 2 },
            ],
          }),
        ],
      },
    },
    {
      name: "invalid group tokens",
      value: { ...base, groups: [group({ tokenCount: -1 })] },
    },
    {
      name: "missing active executions",
      value: { ...base, activeExecutions: undefined },
    },
    {
      name: "invalid active executions",
      value: { ...base, activeExecutions: "no" },
    },
    {
      name: "invalid execution fact",
      value: { ...base, activeExecutions: [{ externalExecutionId: "" }] },
    },
    {
      name: "invalid execution status",
      value: {
        ...base,
        activeExecutions: [
          { externalExecutionId: "exec_1", status: "other" },
        ],
      },
    },
    {
      name: "invalid execution capability",
      value: {
        ...base,
        activeExecutions: [
          {
            externalExecutionId: "exec_1",
            status: "running",
            capability: 1,
          },
        ],
      },
    },
    {
      name: "invalid estimator",
      value: { ...base, estimator: null },
    },
    {
      name: "incomplete estimator",
      value: { ...base, estimator: { estimateText: () => 1 } },
    },
    {
      name: "invalid estimator value",
      value: {
        ...base,
        estimator: {
          estimateText: () => Number.NaN,
          estimateMessage: () => 1,
          estimateTool: () => 1,
        },
      },
    },
    { name: "invalid signals", value: { ...base, signals: "no" } },
    {
      name: "invalid signal shape",
      value: { ...base, signals: [{ id: "s" }] },
    },
    {
      name: "invalid retrieved entries",
      value: { ...base, retrievedEntries: "no" },
    },
    {
      name: "invalid retrieved entry",
      value: { ...base, retrievedEntries: [{ id: "r" }] },
    },
    {
      name: "invalid current turn",
      value: { ...base, currentTurnId: 1 },
    },
    {
      name: "invalid focus",
      value: { ...base, focus: null },
    },
    {
      name: "invalid focus goal type",
      value: { ...base, focus: { goal: "no" } },
    },
    {
      name: "invalid focus goal id",
      value: { ...base, focus: { goal: { description: "d" } } },
    },
    {
      name: "invalid focus goal description",
      value: { ...base, focus: { goal: { id: "g" } } },
    },
    {
      name: "invalid focus goal status",
      value: { ...base, focus: { goal: { id: "g", description: "d", status: 1 } } },
    },
    {
      name: "invalid focus constraints",
      value: {
        ...base,
        focus: { goal: { id: "g", description: "d", constraints: "no" } },
      },
    },
    {
      name: "invalid workspace body",
      value: { ...base, focus: { stateBody: 1 } },
    },
    {
      name: "invalid state summary",
      value: { ...base, focus: { stateSummary: 1 } },
    },
    {
      name: "invalid active tasks",
      value: { ...base, focus: { activeTaskIds: [1] } },
    },
    {
      name: "empty active task id",
      value: { ...base, focus: { activeTaskIds: [""] } },
    },
    {
      name: "invalid active executions",
      value: { ...base, focus: { activeExternalExecutionIds: [1] } },
    },
    {
      name: "empty execution id",
      value: { ...base, focus: { activeExternalExecutionIds: [""] } },
    },
    {
      name: "invalid decisions list",
      value: { ...base, focus: { importantDecisions: "no" } },
    },
    {
      name: "invalid decision shape",
      value: { ...base, focus: { importantDecisions: [{ id: "d" }] } },
    },
    {
      name: "invalid decision references",
      value: {
        ...base,
        focus: {
          importantDecisions: [
            { id: "d", summary: "s", references: [1] },
          ],
        },
      },
    },
    {
      name: "invalid trigger object",
      value: { ...base, trigger: null },
    },
    {
      name: "invalid trigger type value",
      value: { ...base, trigger: { type: 1 } },
    },
    {
      name: "invalid user trigger",
      value: { ...base, trigger: { type: "user_input" } },
    },
    {
      name: "invalid game event trigger",
      value: { ...base, trigger: { type: "game_event" } },
    },
    {
      name: "invalid execution trigger",
      value: { ...base, trigger: { type: "execution_completed" } },
    },
    {
      name: "invalid scheduled trigger",
      value: { ...base, trigger: { type: "scheduled" } },
    },
    {
      name: "invalid trigger type",
      value: { ...base, trigger: { type: "other" } },
    },
    {
      name: "retain watermark above high watermark",
      value: {
        ...base,
        profile: { ...base.profile, historyRetainMessages: 11 },
      },
    },
    {
      name: "zero tail budget ratio",
      value: { ...base, profile: { ...base.profile, tailBudgetRatio: 0 } },
    },
    {
      name: "tail budget ratio above one",
      value: { ...base, profile: { ...base.profile, tailBudgetRatio: 1.2 } },
    },
  ];

  for (const { name, value } of cases) {
    expectContextError(
      () => selectContext(value as never),
      "invalid_request",
      name
    );
  }
});

test("unexpected caller errors propagate unchanged", () => {
  const throwing = Object.defineProperty({}, "id", {
    get() {
      throw new Error("signal boom");
    },
  });
  assert.throws(
    () => selectContext(request({ signals: [throwing as never] })),
    /signal boom/
  );
});

test("retrieved entry metadata is included in the token estimate", () => {
  const result = selectContext(
    request({
      retrievedEntries: [
        {
          id: "retrieved_meta",
          type: "memory",
          source: "memory",
          content: "abcd",
          createdAt: 1,
          provenance: "source",
          freshness: "recent",
          metadata: { origin: "test" },
        },
      ],
    })
  );
  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    ["trigger:scheduled", "retrieved_meta"]
  );
});

test("execution facts dedupe and exclude the trigger execution", () => {
  const result = selectContext(
    request({
      trigger: {
        type: "execution_completed",
        externalExecutionId: "exec_1",
        result: {},
      },
      activeExecutions: [
        {
          externalExecutionId: "exec_1",
          status: "running",
          capability: "move",
        },
        {
          externalExecutionId: "exec_open",
          status: "running",
          capability: "move",
        },
        {
          externalExecutionId: "exec_open",
          status: "running",
          capability: "move",
        },
      ],
    })
  );

  assert.deepEqual(
    result.dynamicEntries.map((entry) => entry.id),
    ["execution:exec_open", "trigger:execution:exec_1"]
  );
});

test("current turn correlation accepts a normalized user message", () => {
  const groups = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    trigger: { type: "user_input", content: "new" },
    entries: [
      at(user("msg_u", "old", { metadata: { turnId: "turn_1" } }), 1),
    ],
  });
  const result = selectContext(
    request({
      groups,
      trigger: { type: "user_input", content: "new" },
      currentTurnId: "turn_1",
    })
  );
  assert.deepEqual(
    result.history.map((message) => message.id),
    ["msg_u"]
  );
});

test("assistant turn correlation cannot satisfy user-input verification", () => {
  const groups = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    trigger: { type: "user_input", content: "new" },
    entries: [
      at(user("msg_u", "old"), 1),
      at(
        assistant("msg_a", "reply", { metadata: { turnId: "turn_1" } }),
        2
      ),
    ],
  });
  expectContextError(
    () =>
      selectContext(
        request({
          groups,
          trigger: { type: "user_input", content: "new" },
          currentTurnId: "turn_1",
        })
      ),
    "invalid_context",
    "assistant-only turn correlation"
  );
});

test("retrieval is dropped instead of trimming history", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_u1"), 1),
      at(user("msg_u2"), 2),
      at(user("msg_u3"), 3),
    ],
  });
  const retrieved: ContextEntry = {
    id: "retrieved_1",
    type: "knowledge",
    source: "knowledge",
    content: "abcdefghijkl",
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
  };

  const result = selectContext(
    request({
      groups,
      profile: profile({ maxInputTokens: 17 }),
      retrievedEntries: [retrieved],
    })
  );

  assert.deepEqual(
    result.history.map((message) => message.id),
    ["msg_u1", "msg_u2", "msg_u3"]
  );
  assert.deepEqual(
    result.dynamicEntries.map((entry) => [entry.id, entry.origin]),
    [["trigger:scheduled", "trigger"]]
  );
  assert.deepEqual(
    result.droppedEntries.map((item) => [item.entry.id, item.reason]),
    [["retrieved_1", "over_limit"]]
  );
  assert.deepEqual(result.droppedGroups, []);
});

test("selection re-checks the hard budget after reassembly estimates", () => {
  let calls = 0;
  const unstable = {
    estimateText: () => {
      calls += 1;
      return calls > 2 ? 10_000 : 1;
    },
    estimateMessage: () => 1,
    estimateTool: () => 1,
  };

  expectContextError(
    () =>
      selectContext(
        request({
          estimator: unstable,
        })
      ),
    "budget_exhausted",
    "reassembly estimate exceeds budget"
  );
});

test("selection is deterministic for identical inputs", () => {
  const groups = groupMessages({
    estimator,
    entries: [at(user("msg_u1"), 1), at(assistant("msg_a1"), 2)],
  });
  const input = request({
    groups,
    signals: [
      { id: "s1", kind: "event", summary: "one", createdAt: 1 },
      { id: "s2", kind: "event", summary: "two", createdAt: 1 },
    ],
    retrievedEntries: [
      {
        id: "r1",
        type: "memory",
        source: "memory",
        content: "one",
        createdAt: 1,
        provenance: "source",
        freshness: "recent",
      },
      {
        id: "r2",
        type: "memory",
        source: "memory",
        content: "two",
        createdAt: 1,
        provenance: "source",
        freshness: "recent",
      },
    ],
  });

  assert.deepEqual(selectContext(input), selectContext(input));
});

test("selection distinguishes running executions from unconfirmed unknown executions", () => {
  const result = selectContext(
    request({
      activeExecutions: [
        { externalExecutionId: "exec_live", status: "running", capability: "move" },
        { externalExecutionId: "exec_stale", status: "unknown", capability: "place" },
      ],
    })
  );
  const runningEntry = result.dynamicEntries.find(
    (entry) => entry.id === "execution:exec_live"
  );
  const unknownEntry = result.dynamicEntries.find(
    (entry) => entry.id === "execution:exec_stale"
  );
  assert.ok(runningEntry !== undefined);
  assert.equal(runningEntry.title, "External execution");
  assert.equal(runningEntry.origin, "focus");
  assert.match(runningEntry.content, /External execution exec_live is running\./);
  assert.ok(unknownEntry !== undefined);
  assert.equal(unknownEntry.title, "Unconfirmed execution (not active)");
  assert.equal(unknownEntry.origin, "runtime");
  assert.match(unknownEntry.content, /is unknown \(not confirmed running/);
});

test("selection caps detailed unconfirmed executions to the latest two with one overflow summary", () => {
  const cases = [
    {
      name: "three unconfirmed executions emit two detailed and one overflow listing the older id",
      unknownCount: 3,
      expectedDetailed: ["exec_u2", "exec_u3"],
      expectedOverflow: /1 older unconfirmed execution\(s\).*latest: exec_u1\)\./,
    },
    {
      name: "eight unconfirmed executions emit two detailed and truncate overflow ids beyond four",
      unknownCount: 8,
      expectedDetailed: ["exec_u7", "exec_u8"],
      expectedOverflow: /6 older unconfirmed execution\(s\).*latest: exec_u3, exec_u4, exec_u5, exec_u6, \+2 older\)\./,
    },
  ] as const;

  for (const entry of cases) {
    const unknownExecs = Array.from({ length: entry.unknownCount }, (_, index) => ({
      externalExecutionId: `exec_u${index + 1}`,
      status: "unknown" as const,
      capability: "skill__execute",
    }));
    const result = selectContext(
      request({
        activeExecutions: [
          { externalExecutionId: "exec_run_1", status: "running", capability: "move" },
          ...unknownExecs,
        ],
      })
    );
    const detailedUnknown = result.dynamicEntries.filter(
      (item) => item.title === "Unconfirmed execution (not active)"
    );
    assert.deepEqual(
      detailedUnknown.map((item) => item.sourceId),
      [...entry.expectedDetailed],
      entry.name
    );
    const overflow = result.dynamicEntries.find(
      (item) => item.id === "execution:unconfirmed-overflow"
    );
    assert.ok(overflow !== undefined, entry.name);
    assert.equal(overflow.origin, "runtime", entry.name);
    assert.match(overflow.content, entry.expectedOverflow, entry.name);
    assert.ok(
      result.dynamicEntries.some((item) => item.id === "execution:exec_run_1"),
      entry.name
    );
  }
});

test("the snapshot keeps pose, assets, and other signals across entry and token limits", () => {
  // Each entry costs two units (title and content), including the mandatory trigger.
  for (const [label, slots, tokens, split] of [
    ["full entry cap still splits within budget", 2, 20, true],
    ["last available tokens", 3, 6, false],
    ["both parts fit exactly", 3, 8, true],
  ] as const) {
    const { dynamicEntries } = selectContext(request({
      profile: { ...profile({ maxDynamicEntries: slots, maxInputTokens: tokens }), tailBudgetRatio: 1 },
      estimator: { ...estimator, estimateText: () => 1 },
      signals: [
        { id: "session.state-inventory", kind: "observation", source: "world", summary: "- inventory: cord x4", createdAt: 2 },
        { id: "session.state-snapshot", kind: "observation", source: "world", summary: "- position: gate", createdAt: 2 },
        { id: "earlier", kind: "observation", summary: "Bridge observed", createdAt: 1 },
      ],
    }));
    const signals = dynamicEntries.filter((entry) => entry.origin === "signal");
    assert.equal(signals.length, split ? 3 : 2, label);
    const pose = signals.find((entry) => entry.id === "signal:session.state-snapshot");
    const assets = signals.find((entry) => entry.id === "signal:session.state-inventory");
    assert.match(pose!.content, /position: gate/, label);
    assert.equal(assets !== undefined, split, label);
    assert.match((assets ?? pose)!.content, /inventory: cord x4/, label);
    assert.ok(signals.some((entry) => entry.content.includes("Bridge observed")), label);
  }
});

test("inventory splits from the pose snapshot even when the entry cap is full", () => {
  const { dynamicEntries } = selectContext(request({
    profile: { ...profile({ maxDynamicEntries: 2, maxInputTokens: 20 }), tailBudgetRatio: 1 },
    estimator: { ...estimator, estimateText: () => 1 },
    signals: [
      { id: "session.state-inventory", kind: "observation", source: "world", summary: "- inventory: cord x4", createdAt: 2 },
      { id: "session.state-snapshot", kind: "observation", source: "world", summary: "- position: gate", createdAt: 2 },
      { id: "earlier", kind: "observation", summary: "Bridge observed", createdAt: 1 },
    ],
  }));
  const signals = dynamicEntries.filter((entry) => entry.origin === "signal");
  const pose = signals.find((entry) => entry.id === "signal:session.state-snapshot");
  const assets = signals.find((entry) => entry.id === "signal:session.state-inventory");
  assert.equal(signals.length, 3, "the combined observation splits into two entries at the cap");
  assert.match(pose!.content, /position: gate/);
  assert.match(assets!.content, /inventory: cord x4/);
});

test("ambient observation signals reserve continuity and memory slots with work-conserving backfill", () => {
  const bridge: ContextEntry = {
    id: "signal:session.slid-history-bridge",
    type: "signal",
    source: "session",
    content: "Slid-out history excerpt: death at (92,82,46)",
    importance: 2,
    createdAt: 50,
    provenance: "extracted",
    freshness: "historical",
    references: ["transcript:msg_1"],
    synthetic: true,
  };
  const memoryEntry = (id: string, content = "lesson", createdAt = 60): ContextEntry => ({
    id,
    type: "memory",
    source: "memory",
    content,
    importance: 2,
    createdAt,
    provenance: "source",
    freshness: "recent",
  });
  const ambient = Array.from({ length: 15 }, (_, index) => ({
    id: `obs_${index}`,
    kind: "observation" as const,
    summary: `obs ${index}`,
    createdAt: index + 1,
  }));

  for (const [label, maxDynamicEntries, signals, retrievedEntries, maxInputTokens, expectedRetrieved, expectedSignalCount] of [
    [
      "14 cap with 15 ambient observations preserves bridge + 2 memories",
      14,
      ambient,
      [memoryEntry("mem_1", "lesson 1", 70), memoryEntry("mem_2", "lesson 2", 80), memoryEntry("mem_3", "lesson 3", 90), bridge],
      10_000,
      ["signal:session.slid-history-bridge", "mem_3", "mem_2"],
      11,
    ],
    [
      "8 cap reserves 2 slots against ambient observations",
      8,
      ambient.slice(0, 10),
      [memoryEntry("mem_1"), bridge],
      10_000,
      ["signal:session.slid-history-bridge", "mem_1"],
      6,
    ],
    [
      "event signals are never displaced by retrieval reservation",
      6,
      Array.from({ length: 6 }, (_, index) => ({
        id: `evt_${index}`,
        kind: "event" as const,
        summary: `evt ${index}`,
        createdAt: index + 1,
      })),
      [bridge, memoryEntry("mem_1")],
      10_000,
      [],
      6,
    ],
    [
      "oversized retrieved entries backfill deferred ambient observations without wasting slots",
      6,
      ambient.slice(0, 6),
      [memoryEntry("mem_huge", "x".repeat(4_000))],
      200,
      [],
      6,
    ],
    [
      "combined pose+inventory deferred observation reports both parts when dropped at cap",
      4,
      [
        ...ambient.slice(3, 6),
        { id: "session.state-snapshot", kind: "observation" as const, source: "world", summary: "- position: (0,0,0)", createdAt: 1 },
        { id: "session.state-inventory", kind: "observation" as const, source: "world", summary: "- inventory: dirt x1", createdAt: 1 },
      ],
      [bridge],
      10_000,
      ["signal:session.slid-history-bridge"],
      3,
    ],
  ] as const) {
    const result = selectContext(
      request({
        profile: { ...profile({ maxDynamicEntries, maxInputTokens }), tailBudgetRatio: 1 },
        signals: [...signals],
        retrievedEntries: [...retrievedEntries],
      })
    );
    const gotRetrieved = result.dynamicEntries
      .filter((entry) => entry.origin === "retrieval")
      .map((entry) => entry.id);
    const gotSignals = result.dynamicEntries.filter((entry) => entry.origin === "signal");
    assert.deepEqual(gotRetrieved, expectedRetrieved, label);
    assert.equal(gotSignals.length, expectedSignalCount, label);
    if (label.startsWith("combined pose+inventory")) {
      assert.deepEqual(
        result.droppedEntries.map((item) => [item.entry.id, item.reason]),
        [
          ["signal:session.state-snapshot", "max_dynamic_entries"],
          ["signal:session.state-inventory", "max_dynamic_entries"],
        ],
        label
      );
    }
  }
});

test("continuation calls reword triggers, omit turn-start-only signals, and annotate wakeup notes", () => {
  const triggerCases: Array<{
    readonly label: string;
    readonly trigger: Exclude<MindTrigger, { type: "user_input" }>;
    readonly expectedId: string;
    readonly expectedTitle: string;
    readonly expectedContent: string;
    readonly expectedRef?: string;
  }> = [
    {
      label: "scheduled trigger",
      trigger: { type: "scheduled", reason: "idle_heartbeat" },
      expectedId: "trigger:scheduled",
      expectedTitle: "Continuing turn (scheduled trigger)",
      expectedContent:
        "Continuing current turn (initial trigger: idle_heartbeat; handle the latest tool results above — this is not a new wakeup).",
    },
    {
      label: "game_event with wakeup payload",
      trigger: {
        type: "game_event",
        event: "colony.ready",
        payload: { eventIds: ["evt_1"], summary: "Colony ship arrived." },
      },
      expectedId: "trigger:event",
      expectedTitle: "Continuing turn (game event)",
      expectedContent:
        "Continuing current turn (initial game event: colony.ready; handle the latest tool results above — this is not a new event).",
    },
    {
      label: "execution_completed trigger",
      trigger: {
        type: "execution_completed",
        externalExecutionId: "exec_42",
        result: { ok: true },
      },
      expectedId: "trigger:execution:exec_42",
      expectedTitle: "Continuing turn (execution completed)",
      expectedContent:
        "Continuing current turn (initial trigger: external execution exec_42 completed; handle the latest tool results above).",
      expectedRef: "execution:exec_42",
    },
    {
      label: "execution_failed trigger",
      trigger: {
        type: "execution_failed",
        externalExecutionId: "exec_99",
        error: { code: "boom" },
      },
      expectedId: "trigger:execution:exec_99",
      expectedTitle: "Continuing turn (execution failed)",
      expectedContent:
        "Continuing current turn (initial trigger: external execution exec_99 failed; handle the latest tool results above).",
      expectedRef: "execution:exec_99",
    },
  ];

  const groupsWithEventRef = groupMessages({
    estimator,
    entries: [
      at(
        assistant("msg_ev", "noted", {
          metadata: { contextRefs: ["evt_1"] },
        }),
        1
      ),
    ],
  });

  for (const tc of triggerCases) {
    const result = selectContext(
      request({
        trigger: tc.trigger,
        groups: tc.trigger.type === "game_event" ? groupsWithEventRef : [],
        isContinuationCall: true,
      })
    );
    const entry = result.dynamicEntries.find((item) => item.origin === "trigger");
    assert.ok(entry !== undefined, tc.label);
    assert.equal(entry.id, tc.expectedId, tc.label);
    assert.equal(entry.title, tc.expectedTitle, tc.label);
    assert.equal(entry.content, tc.expectedContent, tc.label);
    if (tc.expectedRef !== undefined) {
      assert.deepEqual(entry.references, [tc.expectedRef], tc.label);
    }
  }

  const baseSignals = [
    {
      id: "session:s1:idle_heartbeat",
      kind: "event" as const,
      source: "idle_heartbeat",
      summary: '{"idleSeconds":60}',
      createdAt: 90,
    },
    {
      id: "session:s1:offline:100",
      kind: "event" as const,
      source: "offline",
      summary: "session was offline for 10m",
      createdAt: 91,
    },
    {
      id: "session:s1:agent_wakeup:w1",
      kind: "event" as const,
      source: "agent_self_note",
      summary: "Check colony construction progress",
      createdAt: 92,
    },
    {
      id: "session:s1:agent_wakeup:w2",
      kind: "event" as const,
      summary: "Unsourced self note",
      createdAt: 93,
    },
    {
      id: "pending_event:evt_urgent",
      kind: "event" as const,
      source: "game",
      summary: "[live high event] border friction",
      createdAt: 94,
    },
    {
      id: "session.state-snapshot",
      kind: "observation" as const,
      source: "world",
      summary: "date=2205.01.01",
      createdAt: 95,
    },
  ];

  const call1 = selectContext(request({ signals: baseSignals }));
  assert.deepEqual(
    call1.dynamicEntries
      .filter((entry) => entry.origin === "signal")
      .map((entry) => entry.id)
      .sort(),
    [
      "signal:pending_event:evt_urgent",
      "signal:session.state-snapshot",
      "signal:session:s1:agent_wakeup:w1",
      "signal:session:s1:agent_wakeup:w2",
      "signal:session:s1:idle_heartbeat",
      "signal:session:s1:offline:100",
    ]
  );

  const call2 = selectContext(
    request({ signals: baseSignals, isContinuationCall: true })
  );
  const call2Signals = call2.dynamicEntries.filter(
    (entry) => entry.origin === "signal"
  );
  assert.deepEqual(
    call2Signals.map((entry) => entry.id).sort(),
    [
      "signal:pending_event:evt_urgent",
      "signal:session.state-snapshot",
      "signal:session:s1:agent_wakeup:w1",
      "signal:session:s1:agent_wakeup:w2",
    ]
  );
  assert.equal(call2.droppedEntries.length, 0);

  const w1 = call2Signals.find(
    (entry) => entry.id === "signal:session:s1:agent_wakeup:w1"
  );
  assert.equal(
    w1?.title,
    "initial turn-start wakeup note from agent_self_note (same turn continuing)"
  );
  assert.equal(
    w1?.content,
    "[Initial turn-start wakeup note — same turn continuing, not a new wakeup] Check colony construction progress"
  );
  assert.equal(w1?.freshness, "recent");

  const w2 = call2Signals.find(
    (entry) => entry.id === "signal:session:s1:agent_wakeup:w2"
  );
  assert.equal(
    w2?.title,
    "initial turn-start wakeup note (same turn continuing)"
  );

  expectContextError(
    () =>
      selectContext(
        request({ isContinuationCall: "yes" as unknown as boolean })
      ),
    "invalid_request",
    "non-boolean isContinuationCall is rejected"
  );
});

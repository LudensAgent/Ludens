import assert from "node:assert/strict";
import test from "node:test";

import { createSessionEventBinding } from "@ludensagent/core/events/source-binding.ts";
import type { SessionEventDiagnostic } from "@ludensagent/core/events/source-binding.ts";
import type {
  GameSignal,
  PublishResult,
} from "@ludensagent/core/events/types.ts";
import { validateGameSignal } from "@ludensagent/core/events/validation.ts";
import { EventError } from "@ludensagent/core/events/errors.ts";
import {
  createFakeEventSource,
  createFakeNormalizer,
} from "./helpers.ts";

const SESSION = "session-1";
const BINDING = "binding-1";

function setup(options: {
  readonly capabilities?: {
    sourceEpoch?: string;
    supportsReplay?: boolean;
  };
  readonly replay?: (cursor: {
    sourceEpoch: string;
    sequence: number;
  }) => AsyncIterable<unknown>;
  readonly publish?: (signal: GameSignal) => PublishResult;
  readonly retainListener?: boolean;
  readonly maxTrackedEventIds?: number;
  readonly throwDiagnostics?: boolean;
  readonly onError?: (error: unknown, raw: unknown) => void;
  /** null omits the binding filter entirely. */
  readonly bindingId?: string | null;
} = {}) {
  const source = createFakeEventSource({
    ...(options.capabilities === undefined
      ? {}
      : { capabilities: options.capabilities }),
    ...(options.replay === undefined ? {} : { replay: options.replay }),
    ...(options.retainListener === undefined
      ? {}
      : { retainListener: options.retainListener }),
  });
  const published: GameSignal[] = [];
  const diagnostics: SessionEventDiagnostic[] = [];
  const binding = createSessionEventBinding({
    sessionId: SESSION,
    source: source.source,
    normalizer: createFakeNormalizer({
      sessionId: SESSION,
      source: "fake-source",
      gameId: "fake-game",
    }),
    publisher: {
      async publishSignal(signal) {
        published.push(signal);
        return (
          options.publish?.(signal) ?? {
            eventId: signal.id,
            accepted: true,
            duplicate: false,
            queueSize: published.length,
          }
        );
      },
    },
    ...(options.bindingId === undefined
      ? { environmentBindingId: BINDING }
      : options.bindingId === null
        ? {}
        : { environmentBindingId: options.bindingId }),
    ...(options.maxTrackedEventIds === undefined
      ? {}
      : { maxTrackedEventIds: options.maxTrackedEventIds }),
    ...(options.onError === undefined
      ? {}
      : { onError: options.onError }),
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
      if (options.throwDiagnostics === true) {
        throw new Error("diagnostic observer failed");
      }
    },
  });
  return { source, published, diagnostics, binding };
}

function raw(
  id: string,
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    type: "entity_moved",
    sourceEpoch: "epoch-1",
    sourceEventId: `evt-${id}`,
    sequence: 1,
    environmentBindingId: BINDING,
    payload: null,
    ...extras,
  };
}

test("source identity, duplicates, stale epoch/binding, and gaps are explicit", async () => {
  const value = setup({ capabilities: { sourceEpoch: "epoch-1" } });
  await value.binding.start();
  assert.equal(value.binding.currentEpoch(), "epoch-1");

  await value.source.emit(raw("e1", { sequence: 1 }));
  await value.source.emit(raw("e2", { sequence: 2 }));
  assert.equal(value.published.length, 2);
  assert.equal(value.published[0]?.sourceEpoch, "epoch-1");
  assert.equal(value.published[0]?.sourceEventId, "evt-e1");
  assert.equal(value.published[0]?.sequence, 1);
  assert.equal(value.published[0]?.environmentBindingId, BINDING);

  await value.source.emit(raw("e1", { sequence: 1 }));
  assert.equal(value.published.length, 2);
  assert.ok(
    value.diagnostics.some((item) => item.kind === "duplicate_event"),
  );

  await value.source.emit(raw("e4", { sequence: 4 }));
  assert.equal(value.published.length, 3);
  assert.ok(
    value.diagnostics.some(
      (item) =>
        item.kind === "sequence_gap" &&
        item.expected === 3 &&
        item.received === 4,
    ),
  );

  await value.source.emit(raw("old-epoch", { sourceEpoch: "epoch-0" }));
  await value.source.emit(raw("old-binding", { environmentBindingId: "b0" }));
  await value.source.emit(
    raw("missing-binding", { environmentBindingId: undefined }),
  );
  await value.source.emit(raw("other-session", { sessionId: "session-2" }));
  assert.equal(value.published.length, 3);
  assert.ok(
    value.diagnostics.some((item) => item.kind === "stale_epoch"),
  );
  assert.ok(
    value.diagnostics.some(
      (item) =>
        item.kind === "stale_binding" && item.actual === "b0",
    ),
  );
  assert.ok(
    value.diagnostics.some(
      (item) =>
        item.kind === "stale_binding" && item.actual === "(missing)",
    ),
  );
  assert.ok(
    value.diagnostics.some((item) => item.kind === "stale_session"),
  );
  assert.equal(value.binding.isRunning(), true);
  await value.binding.stop();
  assert.equal(value.binding.isRunning(), false);
  await value.binding.start();
  assert.equal(value.binding.isRunning(), true);
  await value.binding.dispose();
});

test("source identity fields are validated at the event boundary", () => {
  const normalizer = createFakeNormalizer({ sessionId: SESSION });
  const signal = normalizer.normalize(raw("valid")) as GameSignal;
  assert.doesNotThrow(() => validateGameSignal(signal));
  for (const invalid of [
    { ...signal, sequence: -1 },
    { ...signal, sequence: 1.5 },
    { ...signal, sourceEpoch: 1 },
    { ...signal, sourceEventId: "" },
    { ...signal, environmentBindingId: 2 },
  ]) {
    assert.throws(
      () => validateGameSignal(invalid),
      (error: unknown) =>
        error instanceof EventError &&
        error.code === "invalid_input",
    );
  }
});

test("a queue-dropped event remains retryable by the source", async () => {
  let calls = 0;
  const value = setup({
    capabilities: { sourceEpoch: "epoch-1" },
    publish: (signal) => {
      calls += 1;
      return calls === 1
        ? {
            eventId: signal.id,
            accepted: false,
            duplicate: false,
            dropped: ["queue-full"],
            queueSize: 0,
          }
        : {
            eventId: signal.id,
            accepted: true,
            duplicate: false,
            queueSize: 1,
          };
    },
  });
  await value.binding.start();
  await value.source.emit(raw("retry", { sequence: 1 }));
  await value.source.emit(raw("retry", { sequence: 1 }));
  assert.equal(calls, 2);
  assert.ok(
    value.diagnostics.some((item) => item.kind === "queue_dropped"),
  );
  assert.equal(
    value.diagnostics.some((item) => item.kind === "duplicate_event"),
    false,
  );
  await value.binding.dispose();
});

test("queue drop and coalesce diagnostics are preserved", async () => {
  const value = setup({
    capabilities: { sourceEpoch: "epoch-1" },
    publish: (signal) => ({
      eventId: signal.id,
      accepted: true,
      duplicate: false,
      dropped: ["dropped-1", "dropped-2"],
      coalescedEventIds: ["coalesced-1"],
      coalesceCount: 2,
      queueSize: 1,
    }),
  });
  await value.binding.start();
  await value.source.emit(raw("e1"));
  assert.ok(
    value.diagnostics.some(
      (item) =>
        item.kind === "queue_dropped" &&
        item.eventIds.length === 2,
    ),
  );
  assert.ok(
    value.diagnostics.some(
      (item) =>
        item.kind === "queue_coalesced" &&
        item.eventIds[0] === "coalesced-1" &&
        item.coalesceCount === 2,
    ),
  );
  await value.binding.dispose();
});

test("reconnect adopts a new source epoch and isolates stale listeners", async () => {
  const capabilities: { sourceEpoch?: string; supportsReplay?: boolean } = {
    sourceEpoch: "epoch-1",
  };
  const value = setup({ capabilities, retainListener: true });
  await value.binding.start();
  await value.source.emit(raw("e1", { sequence: 1 }));
  assert.equal(value.published.length, 1);

  const staleListener = value.source.listenerCount();
  capabilities.sourceEpoch = "epoch-2";
  await value.binding.reconnect();
  assert.equal(value.binding.currentEpoch(), "epoch-2");
  // The source retains its stale listener; ingress generation isolation must
  // ensure it cannot publish after reconnect.
  assert.equal(value.source.listenerCount(), staleListener + 1);

  await value.source.emit(
    raw("e2", { sourceEpoch: "epoch-2", sequence: 1 }),
  );
  await value.source.emit(
    raw("e3", { sourceEpoch: "epoch-1", sequence: 2 }),
  );
  assert.equal(value.published.length, 2);
  await value.binding.dispose();
});

test("live signals follow the advertised source epoch without resubscribing", async (t) => {
  const cases = [
    {
      name: "new epoch starts at sequence one",
      liveEpoch: "epoch-2",
      signalEpoch: "epoch-2",
      nextSequence: 2,
      published: ["initial", "first", "next"],
      rejection: undefined,
    },
    {
      name: "late old-epoch signal is rejected before any new-epoch signal",
      liveEpoch: "epoch-2",
      signalEpoch: "epoch-1",
      nextSequence: 1,
      published: ["initial", "next"],
      rejection: { expected: "epoch-2", actual: "epoch-1" },
    },
    {
      name: "unadvertised epoch cannot reset tracking",
      liveEpoch: "epoch-1",
      signalEpoch: "epoch-2",
      nextSequence: 9,
      published: ["initial", "next"],
      rejection: { expected: "epoch-1", actual: "epoch-2" },
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      let liveEpoch = "epoch-1";
      const value = setup({
        capabilities: {
          get sourceEpoch() {
            return liveEpoch;
          },
        },
      });
      await value.binding.start();
      await value.source.emit(raw("initial", { sequence: 8 }));

      liveEpoch = scenario.liveEpoch;
      await value.source.emit(
        raw("first", {
          sourceEpoch: scenario.signalEpoch,
          sourceEventId: "evt-initial",
        }),
      );
      assert.equal(value.binding.currentEpoch(), scenario.liveEpoch);
      assert.deepEqual(
        value.diagnostics,
        scenario.rejection === undefined
          ? []
          : [{
              kind: "stale_epoch",
              sourceId: "fake-source",
              ...scenario.rejection,
            }],
      );

      if (scenario.liveEpoch === "epoch-1") {
        await value.source.emit(raw("stale", { sequence: 8 }));
        assert.deepEqual(value.diagnostics.at(-1), {
          kind: "stale_sequence",
          sourceId: "fake-source",
          sourceEpoch: "epoch-1",
          sequence: 8,
          lastSequence: 8,
        });
      }
      await value.source.emit(
        raw("next", {
          sourceEpoch: scenario.liveEpoch,
          sequence: scenario.nextSequence,
        }),
      );
      assert.deepEqual(
        value.published.map((signal) => signal.id),
        scenario.published,
      );
      assert.equal(value.source.subscribeCount, 1);
      await value.binding.dispose();
    });
  }
});

test("a binding without an environment filter omits binding metadata", () => {
  const value = setup({ bindingId: null });
  assert.deepEqual(value.binding.routeMetadata(), {
    sessionId: SESSION,
    sourceId: "fake-source",
    ownership: "borrowed-source",
  });
});

test("source mismatch, limited identity, route metadata, and disposed lifecycle", async () => {
  const value = setup({ capabilities: { sourceEpoch: "epoch-1" } });
  await value.binding.start();
  await value.source.emit(raw("wrong-source", { source: "other-source" }));
  await value.source.emit({
    id: "limited",
    type: "entity_moved",
    payload: null,
    environmentBindingId: BINDING,
  });
  assert.equal(value.published.length, 1);
  assert.ok(
    value.diagnostics.some((item) => item.kind === "stale_source"),
  );
  assert.ok(
    value.diagnostics.some(
      (item) =>
        item.kind === "identity_limited" &&
        item.missing.length === 3,
    ),
  );
  assert.deepEqual(value.binding.routeMetadata(), {
    sessionId: SESSION,
    sourceId: "fake-source",
    sourceEpoch: "epoch-1",
    environmentBindingId: BINDING,
    ownership: "borrowed-source",
  });
  await value.binding.dispose();
  await assert.rejects(
    value.binding.start(),
    (error: unknown) =>
      error instanceof EventError && error.code === "invalid_input",
  );
  await assert.rejects(
    value.binding.reconnect(),
    (error: unknown) =>
      error instanceof EventError && error.code === "invalid_input",
  );
});

test("epoch adoption, tracking bounds, stale sequence, and null normalization", async () => {
  const value = setup({
    maxTrackedEventIds: 1,
    throwDiagnostics: true,
  });
  await value.binding.start();
  await value.source.emit(
    raw("a", { sourceEpoch: "epoch-9", sequence: 1 }),
  );
  assert.equal(value.binding.currentEpoch(), "epoch-9");
  await value.source.emit(
    raw("b", { sourceEpoch: "epoch-9", sequence: 1 }),
  );
  assert.equal(value.published.length, 1);
  assert.ok(
    value.diagnostics.some((item) => item.kind === "stale_sequence"),
  );

  await value.source.emit({ type: "no-identity" });
  assert.equal(value.published.length, 1);

  await value.source.emit(
    raw("c", { sourceEpoch: "epoch-9", sequence: 2 }),
  );
  assert.equal(value.published.length, 2);
  await value.binding.dispose();
});

test("replay handles missing cursor, stale epoch, duplicates, nulls, and publish errors", async () => {
  const errors: unknown[] = [];
  const value = setup({
    capabilities: { sourceEpoch: "epoch-1", supportsReplay: true },
    replay: async function* () {
      yield { type: "no-identity" };
      yield raw("dup", { sequence: 1 });
      yield raw("dup", { sequence: 1 });
      yield raw("stale-epoch", { sourceEpoch: "epoch-2", sequence: 2 });
      yield [raw("arr-1", { sequence: 3 })];
      yield raw("boom", { sequence: 4 });
      yield raw("good", { sequence: 5 });
    },
    publish: (signal) => {
      if (signal.id === "boom") {
        throw new Error("publish failed");
      }
      return {
        eventId: signal.id,
        accepted: true,
        duplicate: false,
        queueSize: 1,
      };
    },
    onError: (error) => {
      errors.push(error);
      throw new Error("replay observer failed");
    },
  });

  const missingCursor = await value.binding.replay();
  assert.equal(missingCursor.unavailable, true);
  const staleEpoch = await value.binding.replay({
    sourceEpoch: "epoch-0",
    sequence: 0,
  });
  assert.equal(staleEpoch.unavailable, true);
  assert.match(staleEpoch.reason ?? "", /no longer active/);

  const replayed = await value.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 0,
  });
  assert.equal(replayed.replayed, 3);
  assert.equal(errors.length, 1);
  assert.ok(
    value.diagnostics.some((item) => item.kind === "duplicate_event"),
  );
  await value.binding.dispose();
});

test("replay respects declared support, lifecycle, and the live epoch", async () => {
  const unsupported = setup({
    capabilities: { sourceEpoch: "epoch-1", supportsReplay: false },
    replay: async function* () {
      yield raw("r1", { sequence: 1 });
    },
  });
  const declared = await unsupported.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 0,
  });
  assert.equal(declared.unavailable, true);
  assert.match(declared.reason ?? "", /declares/);
  await unsupported.binding.dispose();

  const value = setup({
    replay: async function* () {
      yield raw("r1", { sequence: 2 });
    },
  });
  await value.binding.start();
  await value.source.emit(raw("live", { sequence: 1 }));
  const whileRunning = await value.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 0,
  });
  assert.equal(whileRunning.unavailable, true);
  assert.match(whileRunning.reason ?? "", /stop the live/);

  await value.binding.stop();
  const oldEpoch = await value.binding.replay({
    sourceEpoch: "epoch-0",
    sequence: 0,
  });
  assert.equal(oldEpoch.unavailable, true);
  assert.match(oldEpoch.reason ?? "", /not the active epoch/);

  await value.binding.dispose();
  const disposed = await value.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 0,
  });
  assert.equal(disposed.unavailable, true);
  assert.match(disposed.reason ?? "", /disposed/);
});

test("replay accepts a cursor for the new live epoch and stays within it", async () => {
  const capabilities = { sourceEpoch: "epoch-1", supportsReplay: true };
  const value = setup({
    capabilities,
    replay: async function* () {
      yield raw("replayed", {
        sourceEpoch: "epoch-2",
        sourceEventId: "evt-live",
      });
      capabilities.sourceEpoch = "epoch-3";
      yield raw("third-epoch", { sourceEpoch: "epoch-3" });
    },
  });
  await value.binding.start();
  await value.source.emit(raw("live", { sequence: 8 }));
  await value.binding.stop();
  capabilities.sourceEpoch = "epoch-2";

  const oldCursor = await value.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 8,
  });
  assert.deepEqual(oldCursor, {
    replayed: 0,
    unavailable: true,
    reason: "the requested source epoch is no longer active",
  });
  const newCursor = await value.binding.replay({
    sourceEpoch: "epoch-2",
    sequence: 1,
  });
  assert.deepEqual(newCursor, { replayed: 1, unavailable: false });
  assert.deepEqual(
    value.published.map((signal) => signal.id),
    ["live", "replayed"],
  );
  await value.binding.dispose();
});

test("maxTrackedEventIds must be a positive integer", () => {
  assert.throws(
    () => setup({ maxTrackedEventIds: 0 }),
    (error: unknown) =>
      error instanceof EventError && error.code === "invalid_input",
  );
});

test("replay is bounded by the declared source cursor or declared unavailable", async () => {
  const unsupported = setup({ capabilities: { sourceEpoch: "epoch-1" } });
  const unavailable = await unsupported.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 1,
  });
  assert.equal(unavailable.unavailable, true);
  assert.equal(unavailable.replayed, 0);
  await unsupported.binding.dispose();

  const supported = setup({
    capabilities: { sourceEpoch: "epoch-1", supportsReplay: true },
    replay: async function* () {
      yield raw("r2", { sequence: 2 });
      yield raw("r3", { sequence: 3 });
    },
  });
  const replayed = await supported.binding.replay({
    sourceEpoch: "epoch-1",
    sequence: 1,
  });
  assert.equal(replayed.unavailable, false);
  assert.equal(replayed.replayed, 2);
  assert.deepEqual(
    supported.published.map((signal) => signal.id),
    ["r2", "r3"],
  );
  await supported.binding.dispose();
});

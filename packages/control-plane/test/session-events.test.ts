import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  SessionObserver,
  SessionObserverEvent,
} from "@ludensagent/composition/session-runtime";
import { createEventHub } from "@ludensagent/control-plane/event-hub";
import { createSessionEventProjector } from "@ludensagent/control-plane/session-events";

describe("session event projection", () => {
  it("projects every supported observer fact", async () => {
    const hub = createEventHub();
    let listener: ((event: SessionObserverEvent) => void) | undefined;
    let unsubscribed = 0;
    const observer: SessionObserver = {
      subscribe(next) {
        listener = next;
        return () => {
          unsubscribed += 1;
        };
      },
      history: () => [],
    };
    const projector = createSessionEventProjector({
      hub,
      adapterHealth: (sessionKey) =>
        sessionKey === "s1" ? { state: "ready" } : null,
    });
    projector.observe("s1", observer);
    projector.observe("s1", observer);
    const emit = (event: SessionObserverEvent): void => {
      listener?.(event);
    };

    emit({ kind: "execution:progress", at: 4, payload: { executionId: "e1" } });
    emit({ kind: "execution:completed", at: 5, payload: { executionId: "e1" } });
    emit({
      kind: "observation_ingested",
      at: 6,
      payload: {
        result: {
          revision: "r1",
          results: [
            { observationId: "a", status: "accepted" },
            { observationId: "b", status: "accepted" },
          ],
          diagnostics: { issues: [] },
        },
        batch: { cursor: "c1" },
      },
    });
    emit({ kind: "observation_rejected", at: 7, payload: { rejected: 1 } });
    emit({ kind: "observation_ingest_failed", at: 8, payload: { error: "x" } });
    emit({
      kind: "model:before",
      at: 9,
      payload: { model: "fast" },
      eventId: "evt-1",
      runId: "run-1",
      turnId: "turn-1",
      operationId: "call-1",
    });
    emit({ kind: "model:after", at: 10, payload: { model: "fast" } });
    emit({ kind: "context:build_after", at: 11, payload: { truncated: false } });
    emit({ kind: "tool:batch_before", at: 12, payload: { callCount: 1 } });
    emit({ kind: "tool:batch_after", at: 13, payload: { callCount: 1 } });
    emit({ kind: "event:decision", at: 14, payload: { handling: "passive" } });
    emit({ kind: "skill:lifecycle", at: 15, payload: { mutation: "publish" } });
    emit({ kind: "subagent:finished", at: 16, payload: {} });

    const types = hub
      .history({ sessionKey: "s1" })
      .map((event) => event.type);
    assert.deepEqual(types, [
      "execution.progress",
      "execution.result",
      "world.ingest",
      "world.ingest",
      "world.ingest",
      "model.call",
      "model.call",
      "context.built",
      "tool.batch",
      "tool.batch",
      "event.decision",
      "skill.lifecycle",
    ]);

    const firstIngest = hub.history({ sessionKey: "s1" })[2]!;
    assert.deepEqual(firstIngest.data, {
      revision: "r1",
      accepted: 2,
      duplicate: 0,
      late: 0,
      rejected: 0,
      failed: 0,
      conflicts: 0,
      issueCodes: [],
    });
    assert.deepEqual(hub.history({ sessionKey: "s1" })[3]!.data, {
      revision: null,
      accepted: 0,
      duplicate: 0,
      late: 0,
      rejected: 1,
      failed: 0,
      conflicts: 0,
      issueCodes: [],
      reason: null,
    });
    assert.deepEqual(hub.history({ sessionKey: "s1" })[4]!.data, {
      revision: null,
      accepted: 0,
      duplicate: 0,
      late: 0,
      rejected: 0,
      failed: 1,
      conflicts: 0,
      issueCodes: [],
      error: "x",
    });
    const modelBefore = hub.history({ sessionKey: "s1" })[5]!;
    assert.deepEqual(modelBefore.data, {
      phase: "before",
      occurredAt: 9,
      model: "fast",
      eventId: "evt-1",
      runId: "run-1",
      turnId: "turn-1",
      operationId: "call-1",
      ttftMs: null,
    });
    assert.deepEqual(hub.history({ sessionKey: "s1" })[8]!.data, {
      phase: "before",
      occurredAt: 12,
      callCount: 1,
      argumentSummaries: null,
    });
    assert.deepEqual(hub.history({ sessionKey: "s1" })[9]!.data, {
      phase: "after",
      occurredAt: 13,
      callCount: 1,
      argumentSummaries: null,
    });

    await projector.publishState({ sessionKey: "s1", phase: "running" }, "start");
    await projector.publishState({ sessionKey: "s2", phase: "paused" }, "pause");
    assert.equal(
      hub
        .history({ sessionKey: "s1" })
        .some((event) => event.type === "adapter.health"),
      true
    );
    assert.equal(
      hub
        .history({ sessionKey: "s2" })
        .some((event) => event.type === "adapter.health"),
      false
    );
    projector.close();
    assert.equal(unsubscribed, 1);

    const noHealthHub = createEventHub();
    const noHealth = createSessionEventProjector({ hub: noHealthHub });
    let noHealthListener: ((event: SessionObserverEvent) => void) | undefined;
    noHealth.observe("s1", {
      subscribe(next) {
        noHealthListener = next;
        return () => undefined;
      },
      history: () => [],
    });
    noHealthListener?.({
      kind: "observation_ingested",
      at: 1,
      payload: {
        result: {
          revision: "r1",
          results: [
            { observationId: "a", status: "accepted" },
            { observationId: "b", status: "duplicate" },
            { observationId: "c", status: "rejected" },
          ],
          diagnostics: {
            issues: [{ code: "world_conflict" }, { code: "other" }],
          },
        },
        batch: { cursor: "c1" },
      },
    });
    const ingest = noHealthHub.history({ sessionKey: "s1" })[0]!;
    assert.deepEqual(ingest.data, {
      revision: "r1",
      accepted: 1,
      duplicate: 1,
      late: 0,
      rejected: 1,
      failed: 0,
      conflicts: 1,
      issueCodes: ["world_conflict", "other"],
    });
    await noHealth.publishState(
      { sessionKey: "s1", phase: "running" },
      "observed"
    );
    noHealth.close();
  });

  it("replays retained history once and skips duplicate sequences", () => {
    const hub = createEventHub();
    const history: SessionObserverEvent[] = [
      {
        kind: "observation_ingested",
        at: 1,
        sequence: 1,
        payload: {
          result: {
            revision: "r1",
            results: [{ observationId: "a", status: "accepted" }],
            diagnostics: { issues: [] },
          },
          batch: {},
        },
      },
      {
        kind: "model:before",
        at: 2,
        sequence: 2,
        payload: { model: "fast" },
      },
    ];
    let listener: ((event: SessionObserverEvent) => void) | undefined;
    const projector = createSessionEventProjector({ hub });
    projector.observe("s1", {
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      history: () => history,
    });
    listener?.({ ...history[1]!, sequence: 2 });
    listener?.({ kind: "model:after", at: 3, sequence: 3, payload: {} });
    const types = hub
      .history({ sessionKey: "s1" })
      .map((event) => event.type);
    assert.deepEqual(types, ["world.ingest", "model.call", "model.call"]);
    projector.close();
  });

  it("replaces a stale observer and detaches a stopped runtime", () => {
    const hub = createEventHub();
    const unsubscribed: string[] = [];
    const observer = (id: string) => ({
      subscribe(listener: (event: SessionObserverEvent) => void) {
        void listener;
        return () => {
          unsubscribed.push(id);
        };
      },
      history: () => [],
    });
    const projector = createSessionEventProjector({ hub });
    const first = observer("first");
    projector.observe("s1", first);
    projector.observe("s1", first);
    assert.deepEqual(unsubscribed, []);

    const second = observer("second");
    projector.observe("s1", second);
    assert.deepEqual(unsubscribed, ["first"]);

    projector.detach("s1");
    assert.deepEqual(unsubscribed, ["first", "second"]);
    projector.detach("s1");
    assert.deepEqual(unsubscribed, ["first", "second"]);

    projector.observe("s1", first);
    projector.close();
    assert.deepEqual(unsubscribed, ["first", "second", "first"]);
  });

  it("forwards execution scope and tool batch actionSummary into SSE projections", () => {
    const hub = createEventHub();
    let listener: ((event: SessionObserverEvent) => void) | undefined;
    const projector = createSessionEventProjector({ hub });
    projector.observe("s-scope", {
      subscribe(next) {
        listener = next;
        return () => undefined;
      },
      history: () => [],
    });

    listener?.({
      kind: "model:after",
      at: 100,
      scope: "subagent",
      operationId: "mc-sub",
      payload: { model: "deepseek-flash" },
    });
    listener?.({
      kind: "tool:batch_after",
      at: 200,
      scope: "main",
      operationId: "tb-seq",
      payload: {
        callCount: 1,
        durationMs: 12,
        statusCounts: { running: 1 },
        actionSummary: { dispatches: 1, units: 5, rejected: 0 },
      },
    });

    const events = hub.history({ sessionKey: "s-scope" });
    assert.equal(events.length, 2);
    assert.equal((events[0]!.data as Record<string, unknown>)["scope"], "subagent");
    assert.deepEqual(
      (events[1]!.data as Record<string, unknown>)["actionSummary"],
      { dispatches: 1, units: 5, rejected: 0 }
    );
    assert.equal((events[1]!.data as Record<string, unknown>)["scope"], "main");
    projector.close();
  });
});

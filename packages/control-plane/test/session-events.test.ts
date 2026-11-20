import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  SessionObserver,
  SessionObserverEvent,
} from "@ludens/composition/session-runtime";
import { createEventHub } from "@ludens/control-plane/event-hub";
import { createSessionEventProjector } from "@ludens/control-plane/session-events";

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
    emit({ kind: "observation_ingested", at: 6, payload: { accepted: 2 } });
    emit({ kind: "observation_rejected", at: 7, payload: { rejected: 1 } });
    emit({ kind: "observation_ingest_failed", at: 8, payload: { error: "x" } });
    emit({ kind: "model:before", at: 9, payload: { model: "fast" } });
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
    });
    const ingest = noHealthHub.history({ sessionKey: "s1" })[0]!;
    assert.deepEqual(ingest.data, {
      revision: "r1",
      accepted: 1,
      duplicate: 1,
      late: 0,
      rejected: 1,
      conflicts: 1,
      issueCodes: ["world_conflict", "other"],
    });
    await noHealth.publishState(
      { sessionKey: "s1", phase: "running" },
      "observed"
    );
    noHealth.close();
  });
});

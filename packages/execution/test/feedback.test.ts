import assert from "node:assert/strict";
import test from "node:test";

import { createSkillFeedbackConsumer } from "@ludensagent/execution";

test("feedback delivers only declared types for the matching binding", async () => {
  const consumer = createSkillFeedbackConsumer();
  const received: string[] = [];
  const unsubscribe = consumer.subscribe(
    {
      allowedTypes: ["hurt", "item_drop"],
      environmentBindingId: "binding-1",
    },
    (event) => {
      received.push(`${event.type}:${event.sourceId}`);
    },
  );

  assert.equal(
    await consumer.deliver({
      type: "hurt",
      sourceId: "adapter-1",
      environmentBindingId: "binding-1",
      observedAt: 1_000,
    }),
    1,
  );
  assert.equal(
    await consumer.deliver({
      type: "chat",
      sourceId: "adapter-1",
      environmentBindingId: "binding-1",
      observedAt: 1_000,
    }),
    0,
  );
  assert.equal(
    await consumer.deliver({
      type: "item_drop",
      sourceId: "adapter-1",
      environmentBindingId: "binding-2",
      observedAt: 1_000,
    }),
    0,
  );
  assert.deepEqual(received, ["hurt:adapter-1"]);

  unsubscribe();
  assert.equal(
    await consumer.deliver({
      type: "hurt",
      sourceId: "adapter-1",
      environmentBindingId: "binding-1",
      observedAt: 1_000,
    }),
    0,
  );
});

test("feedback without a binding filter accepts identity-rich facts", async () => {
  const consumer = createSkillFeedbackConsumer();
  const received: unknown[] = [];
  consumer.subscribe({ allowedTypes: ["item_drop"] }, (event) => {
    received.push(event);
  });
  assert.equal(
    await consumer.deliver({
      type: "item_drop",
      sourceId: "adapter-1",
      sourceEpoch: "epoch-1",
      sourceEventId: "evt-1",
      environmentBindingId: "binding-9",
      observedAt: 1_000,
      payload: { item: "wood" },
    }),
    1,
  );
  assert.deepEqual(received, [
    {
      type: "item_drop",
      sourceId: "adapter-1",
      sourceEpoch: "epoch-1",
      sourceEventId: "evt-1",
      environmentBindingId: "binding-9",
      observedAt: 1_000,
      payload: { item: "wood" },
    },
  ]);
});

test("a throwing feedback handler does not break other subscribers", async () => {
  const errors: unknown[] = [];
  const consumer = createSkillFeedbackConsumer({
    onError: (error) => errors.push(error),
  });
  const received: string[] = [];
  consumer.subscribe({ allowedTypes: ["hurt"] }, () => {
    throw new Error("handler failed");
  });
  consumer.subscribe({ allowedTypes: ["hurt"] }, (event) => {
    received.push(event.type);
  });
  assert.equal(
    await consumer.deliver({
      type: "hurt",
      sourceId: "adapter-1",
      observedAt: 1_000,
    }),
    1,
  );
  assert.deepEqual(received, ["hurt"]);
  assert.equal(errors.length, 1);
});

test("a throwing feedback error observer cannot break routing", async () => {
  const consumer = createSkillFeedbackConsumer({
    onError: () => {
      throw new Error("observer failed");
    },
  });
  const received: string[] = [];
  consumer.subscribe({ allowedTypes: ["hurt"] }, () => {
    throw new Error("handler failed");
  });
  consumer.subscribe({ allowedTypes: ["hurt"] }, (event) => {
    received.push(event.type);
  });
  assert.equal(
    await consumer.deliver({
      type: "hurt",
      sourceId: "adapter-1",
      observedAt: 1_000,
    }),
    1,
  );
  assert.deepEqual(received, ["hurt"]);
});

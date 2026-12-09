import assert from "node:assert/strict";
import test from "node:test";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import {
  createTokenCalibrator,
  scaleTokenEstimator,
} from "@ludensagent/core/context/token-calibration.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextProfile,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

test("calibration learns a bounded per-session factor", () => {
  const calibrator = createTokenCalibrator({ smoothing: 0.25, maxFactor: 4 });
  assert.equal(calibrator.factor("ses_a"), 1);

  calibrator.observe({
    sessionId: "ses_a",
    estimatedInputTokens: 1_000,
    reportedInputTokens: 2_000,
  });
  assert.equal(calibrator.factor("ses_a"), 2);

  calibrator.observe({
    sessionId: "ses_a",
    estimatedInputTokens: 1_000,
    reportedInputTokens: 3_000,
  });
  assert.equal(calibrator.factor("ses_a"), 2.25);

  calibrator.observe({
    sessionId: "ses_a",
    estimatedInputTokens: 1_000,
    reportedInputTokens: 9_000,
  });
  assert.equal(calibrator.factor("ses_a"), 2.6875);

  const clamped = createTokenCalibrator({ maxFactor: 4 });
  clamped.observe({
    sessionId: "ses_a",
    estimatedInputTokens: 1_000,
    reportedInputTokens: 9_000,
  });
  assert.equal(clamped.factor("ses_a"), 4);

  assert.equal(calibrator.factor("ses_b"), 1);
});

test("calibration learns downward correction for systematic over-estimation within minFactor", () => {
  const calibrator = createTokenCalibrator({ smoothing: 0.5, minFactor: 0.5 });
  calibrator.observe({
    sessionId: "ses_over",
    estimatedInputTokens: 2_000,
    reportedInputTokens: 1_200,
  });
  assert.equal(calibrator.factor("ses_over"), 0.6);

  calibrator.observe({
    sessionId: "ses_over",
    estimatedInputTokens: 4_000,
    reportedInputTokens: 1_000,
  });
  // Clamped ratio is 0.5; EMA with smoothing=0.5 gives (0.6 + 0.5) / 2 = 0.55.
  assert.equal(calibrator.factor("ses_over"), 0.55);
});

test("calibration ignores small and invalid observations", () => {
  const calibrator = createTokenCalibrator();
  calibrator.observe({
    sessionId: "ses_a",
    estimatedInputTokens: 100,
    reportedInputTokens: 200,
  });
  calibrator.observe({
    sessionId: "ses_a",
    estimatedInputTokens: 1_000,
    reportedInputTokens: 500,
  });
  calibrator.observe({
    sessionId: "ses_a",
    estimatedInputTokens: Number.NaN,
    reportedInputTokens: 2_000,
  });
  assert.equal(calibrator.factor("ses_a"), 1);
});

test("calibration evicts the least recently used session", () => {
  const calibrator = createTokenCalibrator({ maxSessions: 2 });
  for (const sessionId of ["ses_a", "ses_b"] as const) {
    calibrator.observe({
      sessionId,
      estimatedInputTokens: 1_000,
      reportedInputTokens: 2_000,
    });
  }
  assert.equal(calibrator.factor("ses_a"), 2);
  calibrator.observe({
    sessionId: "ses_c",
    estimatedInputTokens: 1_000,
    reportedInputTokens: 2_000,
  });
  assert.equal(calibrator.factor("ses_b"), 1);
  assert.equal(calibrator.factor("ses_a"), 2);
});

test("scaled estimators keep the original instance at factor one and scale both directions", () => {
  const base = createTokenEstimator();
  assert.equal(scaleTokenEstimator(base, 1), base);
  assert.equal(scaleTokenEstimator(base, 0), base);
  assert.equal(scaleTokenEstimator(base, -1), base);
  assert.equal(scaleTokenEstimator(base, Number.NaN), base);

  const stub: TokenEstimator = {
    estimateText: (text) => (text.length === 0 ? 0 : 10),
    estimateMessage: () => 5,
    estimateTool: () => 7,
  };
  const scaledUp = scaleTokenEstimator(stub, 2);
  assert.equal(scaledUp.estimateText(""), 0);
  assert.equal(scaledUp.estimateText("x"), 20);
  assert.equal(
    scaledUp.estimateMessage({
      id: "msg",
      role: "user",
      content: "x",
      createdAt: 1,
    }),
    10
  );
  assert.equal(
    scaledUp.estimateTool({ name: "tool", description: "x", parameters: {} }),
    14
  );

  const scaledDown = scaleTokenEstimator(stub, 0.5);
  assert.equal(scaledDown.estimateText("x"), 5);
  assert.equal(
    scaledDown.estimateMessage({
      id: "msg",
      role: "user",
      content: "x",
      createdAt: 1,
    }),
    3
  );
  assert.equal(
    scaledDown.estimateTool({ name: "tool", description: "x", parameters: {} }),
    4
  );
});

const profile: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 10_000, maxOutputTokens: 100 },
  maxHistoryMessages: 10,
  maxDynamicEntries: 5,
  retrieval: "minimal",
};

const message: MindMessage = {
  id: "msg_user",
  role: "user",
  content: "go",
  createdAt: 1,
};

test("the engine applies the calibrated factor to build estimates", async () => {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  await base.manager.appendMessages(session.id, [message]);
  const estimator = createTokenEstimator();
  const prompts = {
    systemPrompt: () => "SYSTEM",
    runtimeInstructions: () => "RUNTIME",
  };
  const engine = createContextEngine({
    sessions: base.manager,
    prompts,
    validateModelRequest,
    tokenEstimator: estimator,
  });
  const calibrated = createContextEngine({
    sessions: base.manager,
    prompts,
    validateModelRequest,
    tokenEstimator: estimator,
    tokenCalibration: { factor: () => 2 },
  });
  const build = (
    target: typeof engine,
    call: string
  ): Promise<Awaited<ReturnType<typeof engine.buildRequest>>> =>
    target.buildRequest({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      modelCallId: call,
      model: "fake-model",
      profile,
      trigger: { type: "scheduled", reason: "tick" },
      focus: {},
    });
  try {
    const plain = await build(engine, "mcall_1");
    const scaled = await build(calibrated, "mcall_2");
    assert.equal(plain.trace.tokenCalibration, undefined);
    assert.equal(scaled.trace.tokenCalibration?.factor, 2);
    assert.equal(
      scaled.request.metadata?.estimatedInputTokens,
      plain.request.metadata?.estimatedInputTokens,
      "calibration observes the unscaled base estimate"
    );
    assert.equal(
      scaled.trace.tokenCalibration?.estimatedInputTokens,
      plain.request.metadata?.estimatedInputTokens
    );
    assert.ok(
      scaled.breakdown.total > plain.breakdown.total,
      "calibrated estimates must be larger"
    );
  } finally {
    await base.cleanup();
  }
});

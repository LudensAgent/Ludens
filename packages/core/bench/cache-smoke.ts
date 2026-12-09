/**
 * Real-provider prompt-cache smoke run.
 *
 * Replays a reduced 12-call context script against a real OpenAI-compatible
 * provider and compares provider-reported cache-hit tokens with the offline
 * prefix prediction from the build trace. It also exercises the C6 per-session
 * token calibrator and reports the final factor. The full 10x6 script (tool
 * package, mindset switch, compaction) runs offline in `cache-replay.ts`;
 * switching a real session to a second model mid-run is not part of this
 * smoke because the available provider does not guarantee interchangeable
 * models.
 *
 * The API key is read from DEEPSEEK_API_KEY and is never printed. Optional
 * unit prices (USD per million tokens) may be provided through
 * DEEPSEEK_PRICE_INPUT_HIT_PER_M, DEEPSEEK_PRICE_INPUT_MISS_PER_M, and
 * DEEPSEEK_PRICE_OUTPUT_PER_M; without them, no cost is claimed.
 *
 * Usage: DEEPSEEK_API_KEY=... node bench/cache-smoke.ts [--out <markdown>]
 */
import { writeFile } from "node:fs/promises";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { createTokenCalibrator } from "@ludensagent/core/context/token-calibration.ts";
import type { ContextProfile } from "@ludensagent/core/context/types.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { createDeepSeekProvider } from "@ludensagent/core/providers/deepseek-provider.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import { mean, parseOutPath, percent } from "./helpers.ts";

const CALLS = 12;
const WORKSPACE_COMMIT_CALL = 6;

const PROFILE: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 16_000, maxOutputTokens: 64 },
  maxHistoryMessages: 20,
  maxDynamicEntries: 8,
  retrieval: "minimal",
};

const estimator = createTokenEstimator();

const TOOLS: ToolDefinition[] = [
  {
    name: "world__observe",
    description: "Read the current observation.",
    parameters: {
      type: "object",
      properties: { radius: { type: "integer" } },
      additionalProperties: false,
    },
  },
];

interface Row {
  call: number;
  note: string;
  predictedPrefixTokens: number;
  predictedPrefixBytes: number;
  predictedRatio: number;
  providerInputTokens: number;
  providerHitTokens: number;
  providerMissTokens: number;
  providerOutputTokens: number;
  actualRatio: number;
}

function optionalPrice(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function main(): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new Error("DEEPSEEK_API_KEY is not set");
  }
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  const provider = createDeepSeekProvider({
    apiKey,
    timeoutMs: 120_000,
  });

  const storage = createInMemorySessionStorage();
  await storage.init();
  let clockValue = 1_000;
  const clock = (): number => {
    clockValue += 1;
    return clockValue;
  };
  let idSequence = 0;
  const manager = createSessionManager({
    storage,
    clock,
    generateId: (prefix) => `${prefix}_${++idSequence}`,
  });
  const session = await manager.create("cache_smoke_world");
  await manager.appendMessages(session.id, [
    {
      id: "msg_brief",
      role: "user",
      content: "Survey the area and report only observable facts.",
      createdAt: clock(),
    },
  ]);
  const calibrator = createTokenCalibrator();
  const engine = createContextEngine({
    sessions: manager,
    prompts: {
      systemPrompt: () =>
        "You are a game agent. Choose goals and methods yourself. Report evidence, not assumptions.",
      runtimeInstructions: () =>
        "Use the observe tool before making claims about the world.",
    },
    validateModelRequest,
    tokenEstimator: estimator,
    tokenCalibration: calibrator,
    clock,
    generateMessageId: (prefix) => `${prefix}_${++idSequence}`,
  });

  const rows: Row[] = [];
  for (let call = 1; call <= CALLS; call += 1) {
    const note = call === WORKSPACE_COMMIT_CALL ? "workspace commit" : "";
    const result = await engine.buildRequest({
      sessionId: session.id,
      turnId: `turn_${call}`,
      runId: "run_1",
      modelCallId: `mcall_${call}`,
      model,
      profile: PROFILE,
      trigger: { type: "scheduled", reason: "survey tick" },
      focus: {
        stateSummary:
          call >= WORKSPACE_COMMIT_CALL
            ? "Workspace revision 2 is active."
            : "Workspace revision 1 is active.",
      },
      tools: TOOLS,
    });
    const response = await provider.generate(result.request);
    const usage = response.usage;
    const inputTokens = usage?.inputTokens ?? 0;
    const hitTokens = usage?.cacheReadTokens ?? 0;
    const missTokens = usage?.cacheMissTokens ?? 0;
    const estimatedInputTokens =
      result.request.metadata?.estimatedInputTokens;
    if (typeof estimatedInputTokens === "number") {
      calibrator.observe({
        sessionId: session.id,
        estimatedInputTokens,
        reportedInputTokens: inputTokens,
      });
    }
    rows.push({
      call,
      note,
      predictedPrefixTokens: result.trace.cache?.cacheablePrefixTokens ?? 0,
      predictedPrefixBytes: result.trace.cache?.cacheablePrefixBytes ?? 0,
      predictedRatio: result.trace.cache?.cacheablePrefixRatio ?? 0,
      providerInputTokens: inputTokens,
      providerHitTokens: hitTokens,
      providerMissTokens: missTokens,
      providerOutputTokens: usage?.outputTokens ?? 0,
      actualRatio: inputTokens === 0 ? 0 : hitTokens / inputTokens,
    });

    const callId = `call_${call}`;
    const createdAt = clock();
    const messages: MindMessage[] = [
      {
        id: `msg_call_${call}`,
        role: "assistant",
        toolCalls: [
          { id: callId, name: "world__observe", arguments: { radius: 1 } },
        ],
        createdAt,
      },
      {
        id: `msg_tool_${call}`,
        role: "tool",
        toolCallId: callId,
        content: `Observation ${call}: an open field with a stone outcrop and a shallow stream. No hostiles are visible.`,
        createdAt: createdAt + 1,
      },
    ];
    await manager.appendMessages(session.id, messages);
  }

  const markdown = renderReport({
    model,
    rows,
    calibrationFactor: calibrator.factor(session.id),
    hitPrice: optionalPrice("DEEPSEEK_PRICE_INPUT_HIT_PER_M"),
    missPrice: optionalPrice("DEEPSEEK_PRICE_INPUT_MISS_PER_M"),
    outputPrice: optionalPrice("DEEPSEEK_PRICE_OUTPUT_PER_M"),
  });
  const outPath = parseOutPath(process.argv.slice(2));
  if (outPath === undefined) {
    process.stdout.write(markdown);
  } else {
    await writeFile(outPath, markdown, "utf8");
    process.stdout.write(`wrote ${outPath}\n`);
  }
  await storage.close();
}

function renderReport(input: {
  model: string;
  rows: Row[];
  calibrationFactor: number;
  hitPrice: number | undefined;
  missPrice: number | undefined;
  outputPrice: number | undefined;
}): string {
  const lines: string[] = [];
  lines.push("# Real-provider prompt-cache smoke");
  lines.push("");
  lines.push(`Model: \`${input.model}\`. Calls: ${input.rows.length}.`);
  lines.push("");
  lines.push(
    "`Predicted prefix` is the offline C0-1 estimate; provider hit/miss tokens come from the provider response. They are different measurements and are shown side by side."
  );
  lines.push("");
  lines.push(
    "| Call | Note | Predicted prefix | Predicted bytes | Predicted ratio | Provider input | Provider hit | Provider miss | Actual hit ratio |"
  );
  lines.push("|---:|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const row of input.rows) {
    lines.push(
      `| ${row.call} | ${row.note} | ${row.predictedPrefixTokens} | ${row.predictedPrefixBytes} | ${percent(row.predictedRatio)} | ${row.providerInputTokens} | ${row.providerHitTokens} | ${row.providerMissTokens} | ${percent(row.actualRatio)} |`
    );
  }
  const steady = input.rows.filter((row) => row.call >= 2);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(
    `- Mean predicted ratio (call 2+): ${percent(mean(steady.map((row) => row.predictedRatio)))}.`
  );
  lines.push(
    `- Mean provider hit ratio (call 2+): ${percent(mean(steady.map((row) => row.actualRatio)))}.`
  );
  lines.push(
    `- Final token calibration factor: ${input.calibrationFactor.toFixed(3)}.`
  );
  const totalInput = input.rows.reduce(
    (total, row) => total + row.providerInputTokens,
    0
  );
  const totalHit = input.rows.reduce(
    (total, row) => total + row.providerHitTokens,
    0
  );
  const totalMiss = input.rows.reduce(
    (total, row) => total + row.providerMissTokens,
    0
  );
  const totalOutput = input.rows.reduce(
    (total, row) => total + row.providerOutputTokens,
    0
  );
  lines.push(
    `- Totals: input ${totalInput}, cache hit ${totalHit}, cache miss ${totalMiss}, output ${totalOutput}.`
  );
  if (totalInput > 0 && totalHit + totalMiss !== totalInput) {
    lines.push(
      "- Note: hit + miss does not equal input; the provider may report them on a different basis."
    );
  }
  if (
    input.hitPrice !== undefined &&
    input.missPrice !== undefined &&
    input.outputPrice !== undefined
  ) {
    const cost =
      (totalHit / 1_000_000) * input.hitPrice +
      (totalMiss / 1_000_000) * input.missPrice +
      (totalOutput / 1_000_000) * input.outputPrice;
    lines.push("");
    lines.push(
      `- Estimated cost at the supplied unit prices: $${cost.toFixed(6)}.`
    );
  } else {
    lines.push("");
    lines.push(
      "- Cost not computed: no unit prices were supplied. Use the account's current price sheet with the reported hit/miss tokens."
    );
  }
  return `${lines.join("\n")}\n`;
}

await main();

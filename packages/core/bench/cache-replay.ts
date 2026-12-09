/**
 * Offline prompt-cache replay benchmark.
 *
 * Runs a fixed script against the P3 Context Engine and reports, per Model
 * Call, how much of the request could have been served from the previous
 * request's prefix. The script covers the cases named in the C0 baseline:
 * tool package loading, workspace revisions, execution-completed triggers,
 * and one compaction.
 *
 * This is a measurement tool. It does not estimate provider pricing and it
 * never fabricates provider cache-hit tokens; those require a real provider
 * run (C0-4).
 *
 * Usage: node bench/cache-replay.ts [--out <markdown-path>]
 */
import { writeFile } from "node:fs/promises";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import {
  DEFAULT_DELIBERATE_CONTEXT_PROFILE,
  DEFAULT_FAST_CONTEXT_PROFILE,
  type ContextEntry,
  type ContextProfile,
} from "@ludensagent/core/context/types.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { MindTrigger } from "@ludensagent/core/session/types.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import { compareStrings, mean, parseOutPath, percent } from "./helpers.ts";

const RUNS = 10;
const CALLS_PER_RUN = 6;
function parsePositiveArg(name: string): number | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  const value = Number(process.argv[index + 1]);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * Use the shipped context profiles so the replay measures the same high/low
 * watermarks and tail share that production Runs receive. `--history-high`
 * and `--history-low` override the deliberate watermarks for sensitivity runs.
 */
const historyHigh = parsePositiveArg("--history-high");
const historyLow = parsePositiveArg("--history-low");
const PROFILE: ContextProfile = {
  ...DEFAULT_DELIBERATE_CONTEXT_PROFILE,
  ...(historyHigh === undefined
    ? {}
    : { maxHistoryMessages: historyHigh }),
  ...(historyLow === undefined
    ? {}
    : { historyRetainMessages: historyLow }),
};
const FAST_PROFILE: ContextProfile = DEFAULT_FAST_CONTEXT_PROFILE;

const estimator = createTokenEstimator();

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>
): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: "object", properties, additionalProperties: false },
  };
}

const BASE_TOOLS: ToolDefinition[] = [
  tool("world__observe", "Read the current observation.", {
    radius: { type: "integer" },
  }),
  tool("world__move", "Move in one direction.", {
    direction: { type: "string" },
  }),
  tool("resource__query", "Query a named knowledge or memory source.", {
    question: { type: "string" },
    source: { type: "string" },
  }),
  tool("skill__execute", "Execute a published skill.", {
    skillId: { type: "string" },
    input: { type: "object" },
  }),
  tool("tool_package__load", "Load a progressively disclosed tool package.", {
    packageId: { type: "string" },
  }),
];

const PACKAGE_TOOL = tool("crafting__deposit", "Deposit a crafted item.", {
  itemId: { type: "string" },
  count: { type: "integer" },
});

interface BuildRow {
  run: number;
  call: number;
  totalTokens: number;
  prefixTokens: number;
  prefixBytes: number;
  ratio: number;
  firstDivergent: string;
  historyIndex?: number;
  /** First transcript message included in the request, for window diagnostics. */
  firstHistoryId?: string;
  /** Unread transcript range recorded by the build, for window diagnostics. */
  unread?: string;
  trigger: string;
  notes: string[];
  /** Scenario cause behind the first divergent segment. */
  cause: string;
}

/** Classifies the scripted event that made the segments differ. */
function causeOf(input: {
  firstDivergent: string;
  historyIndex: number | undefined;
  call: number;
  notes: string[];
  previousHistoryCount: number;
}): string {
  if (input.firstDivergent === "baseline") {
    return "baseline";
  }
  if (input.firstDivergent === "model") {
    return "mindset switch";
  }
  if (input.notes.includes("tool package loaded")) {
    return "tool list change";
  }
  if (input.notes.includes("compaction before this call")) {
    return "compaction";
  }
  if (input.notes.includes("mindset switch")) {
    return "mindset switch";
  }
  if (input.call === 1 || input.notes.includes("workspace commit")) {
    return "run start or workspace revision";
  }
  if (
    input.firstDivergent === "history" &&
    input.historyIndex === 0 &&
    input.previousHistoryCount > 0
  ) {
    return "history window shift";
  }
  return "append-only growth";
}

function parseWarmup(argv: string[]): number {
  const index = argv.indexOf("--warmup");
  if (index === -1) {
    return 0;
  }
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("--warmup must be a non-negative integer");
  }
  return value;
}

async function main(): Promise<void> {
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
  const session = await manager.create("cache_replay_world");

  let workspaceRevision = 1;
  // Retrieval is a Run snapshot (C5), so the script keeps it stable within a
  // Run; a new Run retrieves again.
  const retrievalEpoch = 1;
  const memoryPort = {
    async search(): Promise<{
      entries: ContextEntry[];
      references: [];
    }> {
      return {
        entries: [
          {
            id: `memory:epoch_${retrievalEpoch}`,
            type: "memory",
            source: "memory",
            title: "Recent observation",
            content: `The north ridge looked different at epoch ${retrievalEpoch}.`,
            createdAt: 1,
            provenance: "source",
            freshness: "recent",
          },
        ],
        references: [],
      };
    },
  };
  const engine = createContextEngine({
    sessions: manager,
    prompts: {
      systemPrompt: () =>
        "You are a game agent. Choose goals, methods, and trade-offs yourself.",
      runtimeInstructions: () =>
        "Use tools to observe before acting. Report blockers as evidence.",
    },
    ports: { memory: memoryPort },
    validateModelRequest,
    clock,
    generateMessageId: (prefix) => `${prefix}_${++idSequence}`,
  });

  const rows: BuildRow[] = [];
  let loadedPackages = false;
  let transcriptSequence = 0;

  const appendTurn = async (): Promise<void> => {
    transcriptSequence += 1;
    const callId = `call_${transcriptSequence}`;
    const createdAt = clock();
    const messages: MindMessage[] = [
      {
        id: `msg_call_${transcriptSequence}`,
        role: "assistant",
        toolCalls: [
          {
            id: callId,
            name: "world__observe",
            arguments: { radius: transcriptSequence % 4 },
          },
        ],
        createdAt,
      },
      {
        id: `msg_tool_${transcriptSequence}`,
        role: "tool",
        toolCallId: callId,
        content: `Observed tile ${transcriptSequence}: an open field east of a stone outcrop, with a shallow stream beyond the ridge and tracks that suggest recent traffic. No hostiles are visible.`,
        createdAt: createdAt + 1,
      },
    ];
    await manager.appendMessages(session.id, messages);
  };

  const appendOperatorMessage = async (run: number): Promise<void> => {
    await manager.appendMessages(session.id, [
      {
        id: `msg_operator_${run}`,
        role: "user",
        content: `Operator note for run ${run}: the shared world remains available; continue at your own discretion.`,
        createdAt: clock(),
      },
    ]);
  };

  const warmup = parseWarmup(process.argv.slice(2));
  for (let index = 0; index < warmup; index += 1) {
    await appendTurn();
  }

  let runtimeGuidance = "";
  let previousHistoryCount = 0;
  for (let run = 1; run <= RUNS; run += 1) {
    if (run === 3 || run === 10) {
      await appendOperatorMessage(run);
    }
    const fastRun = run === 8;
    const model = fastRun ? "offline-replay-fast-model" : "offline-replay-model";
    const activeProfile = fastRun ? FAST_PROFILE : PROFILE;
    const trigger: MindTrigger =
      run === 1
        ? { type: "scheduled", reason: "first autonomous run" }
        : {
            type: "execution_completed",
            externalExecutionId: `exec_${run - 1}`,
            result: { status: "completed" },
          };
    for (let call = 1; call <= CALLS_PER_RUN; call += 1) {
      const notes: string[] = [];
      if (fastRun) {
        notes.push("mindset switch");
      }
      if (run === 1 && call === 4) {
        workspaceRevision = 2;
        notes.push("workspace commit");
      }
      if (run === 4 && call === 5) {
        loadedPackages = true;
        runtimeGuidance =
          "Crafting package: crafting__deposit stores a finished item.";
        notes.push("tool package loaded");
      }
      if (run === 6 && call === 2) {
        workspaceRevision = 3;
        notes.push("workspace commit");
      }
      if (run === 6 && call === 3) {
        await engine.compact({
          sessionId: session.id,
          reason: "maintenance",
          targetTokens: 2_200,
          focus: { stateSummary: "Workspace revision 3 is active." },
        });
        notes.push("compaction before this call");
      }

      const tools = [...BASE_TOOLS, ...(loadedPackages ? [PACKAGE_TOOL] : [])]
        .sort((left, right) => compareStrings(left.name, right.name));
      const result = await engine.buildRequest({
        sessionId: session.id,
        turnId: `turn_${run}_${call}`,
        runId: `run_${run}`,
        modelCallId: `mcall_${run}_${call}`,
        model,
        profile: activeProfile,
        trigger,
        focus: {
          stateSummary: `Workspace revision ${workspaceRevision} is active.`,
          activeTaskIds: ["task_survey"],
        },
        retrievalPlan: {
          sources: ["memory"],
          query: "recent observations near the ridge",
          limit: 2,
        },
        ...(runtimeGuidance.length === 0 ? {} : { runtimeGuidance }),
        tools,
      });
      const cache = result.trace.cache;
      if (cache === undefined) {
        throw new Error("context trace is missing cache attribution");
      }
      const firstDivergent = cache.previous?.firstDivergent ?? "baseline";
      const historyIndex = cache.previous?.firstDivergentHistoryIndex;
      const cause = causeOf({
        firstDivergent,
        historyIndex,
        call,
        notes,
        previousHistoryCount,
      });
      rows.push({
        run,
        call,
        totalTokens: cache.totalTokens,
        prefixTokens: cache.cacheablePrefixTokens,
        prefixBytes: cache.cacheablePrefixBytes,
        ratio: cache.cacheablePrefixRatio,
        firstDivergent,
        ...(historyIndex === undefined ? {} : { historyIndex }),
        firstHistoryId: result.request.messages.find((message) =>
          message.id.startsWith("msg_")
        )?.id,
        ...(result.trace.unreadHistory === undefined
          ? {}
          : {
              unread: `${result.trace.unreadHistory.fromSequence}-${result.trace.unreadHistory.toSequence}`,
            }),
        trigger: trigger.type,
        notes,
        cause,
      });
      previousHistoryCount = cache.segments.history.length;
      await appendTurn();
    }
  }

  const markdown = renderReport(rows, warmup);
  const outPath = parseOutPath(process.argv.slice(2));
  if (outPath === undefined) {
    process.stdout.write(markdown);
  } else {
    await writeFile(outPath, markdown, "utf8");
    process.stdout.write(`wrote ${outPath}\n`);
  }
  await storage.close();
}

function renderReport(rows: BuildRow[], warmup: number): string {
  const lines: string[] = [];
  lines.push("# Prompt-cache replay baseline");
  lines.push("");
  lines.push(
    "Generated by `node bench/cache-replay.ts`. Ratios use the core token estimator and the request-prefix fingerprint from the build trace; they are not provider-reported tokens."
  );
  lines.push("");
  lines.push(
    `Script: ${RUNS} Runs x ${CALLS_PER_RUN} Model Calls, one tool-package load, two workspace revisions, one mindset switch, one compaction, and one retrieval snapshot per Run.`
  );
  lines.push(
    `Warm-up: ${warmup} pre-filled turns before Run 1 (0 = cold start).`
  );
  lines.push(
    `History watermarks: deliberate H=${PROFILE.maxHistoryMessages}/L=${PROFILE.historyRetainMessages ?? "H"}, fast H=${FAST_PROFILE.maxHistoryMessages}/L=${FAST_PROFILE.historyRetainMessages ?? "H"}; tail share ${PROFILE.tailBudgetRatio ?? 1}.`
  );
  lines.push("");
  lines.push("## Per-call attribution");
  lines.push("");
  lines.push(
    "| Run | Call | Total tokens | Cacheable prefix | Prefix bytes | Ratio | First divergent | History start | Unread | Notes |"
  );
  lines.push("|---:|---:|---:|---:|---:|---:|---|---|---|---|");
  for (const row of rows) {
    const divergence =
      row.firstDivergent === "history" && row.historyIndex !== undefined
        ? `history@${row.historyIndex}`
        : row.firstDivergent;
    lines.push(
      `| ${row.run} | ${row.call} | ${row.totalTokens} | ${row.prefixTokens} | ${row.prefixBytes} | ${percent(row.ratio)} | ${divergence} | ${row.firstHistoryId ?? ""} | ${row.unread ?? ""} | ${row.notes.join(", ")} |`
    );
  }

  const runInternal = rows.filter(
    (row) => row.call >= 2 && row.firstDivergent !== "baseline"
  );
  const runFirst = rows.filter(
    (row) => row.call === 1 && row.firstDivergent !== "baseline"
  );
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(
    `- Run-internal calls (2-${CALLS_PER_RUN}, with a previous call): mean cacheable prefix ${percent(mean(runInternal.map((row) => row.ratio)))} over ${runInternal.length} calls.`
  );
  lines.push(
    `- First call of a Run (with a previous Run): mean cacheable prefix ${percent(mean(runFirst.map((row) => row.ratio)))} over ${runFirst.length} calls.`
  );
  const ordinaryInternal = runInternal.filter(
    (row) =>
      row.cause !== "tool list change" &&
      row.cause !== "compaction" &&
      row.cause !== "mindset switch"
  );
  lines.push(
    `- Ordinary run-internal calls (excluding tool-list, compaction, and mindset events): mean cacheable prefix ${percent(mean(ordinaryInternal.map((row) => row.ratio)))} over ${ordinaryInternal.length} calls.`
  );
  lines.push("");
  lines.push("### First divergent segment counts");
  lines.push("");
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.firstDivergent, (counts.get(row.firstDivergent) ?? 0) + 1);
  }
  for (const [segment, count] of [...counts.entries()].sort((a, b) =>
    compareStrings(a[0], b[0])
  )) {
    lines.push(`- ${segment}: ${count}`);
  }
  lines.push("");
  lines.push("### Loss attribution by scenario cause");
  lines.push("");
  lines.push("| Cause | Calls | Estimated uncached tokens |");
  lines.push("|---|---:|---:|");
  const byCause = new Map<string, { calls: number; tokens: number }>();
  for (const row of rows) {
    const current = byCause.get(row.cause) ?? { calls: 0, tokens: 0 };
    byCause.set(row.cause, {
      calls: current.calls + 1,
      tokens: current.tokens + (row.totalTokens - row.prefixTokens),
    });
  }
  for (const [cause, value] of [...byCause.entries()].sort((a, b) =>
    compareStrings(a[0], b[0])
  )) {
    lines.push(`| ${cause} | ${value.calls} | ${value.tokens} |`);
  }
  lines.push("");
  lines.push("### Notes on what this report can and cannot show");
  lines.push("");
  lines.push(
    "- This script exercises the request layout, the history window, the tool list, triggers, a mindset switch, and compaction. It does not exercise projection rewriting (B4); that requires the runtime composition and is recorded separately."
  );
  lines.push(
    "- The baseline is a regression reference, not a provider cost claim. Provider-reported hit and miss tokens are recorded by the C0-4 smoke run when an API key is available."
  );
  return `${lines.join("\n")}\n`;
}

await main();

import { DEFAULT_SKILL_JS_LIMITS } from "@ludensagent/capabilities/js/types";
import type { FixedExecutionNode } from "@ludensagent/capabilities/resolution/fixed-description";
import { validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import type { AdmissionResult } from "@ludensagent/execution/admission";
import type { AdapterValidationResult } from "@ludensagent/execution/contracts";
import { collectIrTargets, skillRefKey } from "@ludensagent/execution/description";
import {
  interpretSkillIr,
  type InterpreterHooks,
  type CallRequest,
} from "@ludensagent/execution/interpreter";
import { isSkillExecutionError } from "@ludensagent/execution/errors";

import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import type { NodeOutcome } from "@ludensagent/execution/interpreter";

export interface JsRunnerOptions {
  readonly pokeIntervalMs?: number;
  readonly pokeTimeoutMs?: number;
  readonly maxDurationMs?: number;
  readonly onLog?: (message: string) => void;
  readonly onProgress?: (fraction: number, summary: string) => void;
}

export async function runJsPhase(
  options: JsRunnerOptions & {
    phase: "code" | "verify";
    source: string;
    inputs: Readonly<Record<string, unknown>>;
    output?: unknown;
    signal: AbortSignal;
    maxDurationMs: number;
    maxSleepMsPerCall?: number;
    maxTotalSleepMs?: number;
    onSleep?: (ms: number) => void;
    call(alias: unknown, args: unknown, signal: AbortSignal): Promise<unknown>;
  },
): Promise<NodeOutcome> {
  const { phase, source, inputs, output } = options;
  const worker = new Worker(
    new URL("./js-sandbox-worker.mjs", import.meta.url),
    {
      workerData: { phase, source, inputs, output },
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
      },
    },
  );
  const controller = new AbortController();
  const { signal } = controller;
  let inFlight: Promise<unknown> | undefined;
  const result = await new Promise<NodeOutcome>((resolve) => {
    let settled = false;
    let ready = false;
    let sequence = 0;
    let totalSleep = 0;
    let pong: NodeJS.Timeout | undefined;
    const settle = (outcome: NodeOutcome) => {
      if (settled) return;
      settled = true;
      // A completed child call can leave a sustained control active.
      if (outcome.status !== "completed" || inFlight !== undefined)
        controller.abort();
      clearInterval(interval);
      clearTimeout(pong);
      clearTimeout(wall);
      options.signal.removeEventListener("abort", cancel);
      resolve(outcome);
    };
    const fail = (code: string, message: string) =>
      settle({ status: "failed", code, message });
    const cancel = () =>
      settle({
        status: "cancelled",
        code: "cancelled",
        message: "Execution was cancelled.",
      });
    const interval = setInterval(() => {
      if (!ready || pong) return;
      worker.postMessage({ type: "poke", id: ++sequence });
      pong = setTimeout(
        () => fail("js_cpu_timeout", "Worker did not respond to the watchdog."),
        options.pokeTimeoutMs ?? 2500,
      );
    }, options.pokeIntervalMs ?? 1500);
    const wall = setTimeout(
      () => fail("js_timeout", "JS execution exceeded its wall-clock limit."),
      options.maxDurationMs,
    );
    worker.on("error", (error) =>
      fail(
        "code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY"
          ? "js_memory_limit"
          : "js_runtime_error",
        error.message,
      ),
    );
    worker.on("exit", (code) =>
      fail("js_runtime_error", `Worker exited unexpectedly (${code}).`),
    );
    worker.on(
      "message",
      async ({
        type,
        id,
        data,
      }: {
        type: string;
        id: number;
        data: string;
      }) => {
        if (settled) return;
        try {
          if (type === "ready") {
            ready = true;
            return;
          }
          if (type === "pong" && id === sequence) {
            clearTimeout(pong);
            pong = undefined;
            return;
          }
          if (type === "error") return fail("js_runtime_error", data);
          if (type === "invalid") return fail("invalid_output", data);
          if (type === "done") {
            if (Buffer.byteLength(data) > 32768)
              return fail("invalid_output", "Output exceeds byte limit.");
            return settle({ status: "completed", output: JSON.parse(data) });
          }
          if (type === "log") {
            return options.onLog?.(
              new TextDecoder().decode(Buffer.from(data).subarray(0, 256), {
                stream: true,
              }),
            );
          }
          const payload: unknown = JSON.parse(data);
          if (!Array.isArray(payload))
            return fail("js_runtime_error", "Expected an API argument list");
          const [first, second]: unknown[] = payload;
          if (type === "progress") {
            if (
              phase === "code" &&
              typeof first === "number" &&
              first >= 0 &&
              first <= 1 &&
              typeof second === "string"
            )
              options.onProgress?.(first, second);
            return;
          }
          if (type !== "call" && type !== "sleep")
            return fail("js_runtime_error", "Invalid worker message");
          let value;
          if (type === "sleep") {
            if (
              typeof first !== "number" ||
              !Number.isFinite(first) ||
              first < 1 ||
              first > Math.min(options.maxSleepMsPerCall ?? 5000, 10000) ||
              totalSleep + first >
                Math.min(
                  options.maxTotalSleepMs ?? 30000,
                  phase === "verify" ? 10000 : 60000,
                )
            ) {
              worker.postMessage({
                id,
                ok: false,
                data: "Sleep limit exceeded",
              });
              return;
            }
            totalSleep += first;
            options.onSleep?.(first);
            await delay(first, undefined, { signal });
          } else {
            inFlight = options.call(first, second, signal);
            value = await inFlight;
            inFlight = undefined;
          }
          if (!settled)
            worker.postMessage({
              id,
              ok: true,
              data: JSON.stringify(value ?? null),
            });
        } catch (error) {
          if (error instanceof JsBoundaryFailure) return settle(error.outcome);
          fail(
            "js_runtime_error",
            error instanceof Error ? error.message : String(error),
          );
        }
      },
    );
    options.signal.addEventListener("abort", cancel, { once: true });
    if (options.signal.aborted) cancel();
  });
  await worker.terminate();
  if (inFlight)
    await Promise.race([
      inFlight.catch(() => undefined),
      delay(2000, undefined, { ref: false }),
    ]);
  return result;
}

class JsBoundaryFailure extends Error {
  readonly outcome: NodeOutcome;
  constructor(outcome: NodeOutcome) {
    super();
    this.outcome = outcome;
  }
}
type DerivedNode = Extract<FixedExecutionNode, { kind: "derived" }>;
interface Invocation {
  admission: AdmissionResult;
  hooks: InterpreterHooks;
  node: DerivedNode;
  request: CallRequest;
  signal: AbortSignal;
  readOnly?: boolean;
  maxDepth: number;
  hasCallBudget(): boolean;
  executionId: string;
  clock: () => number;
  options?: JsRunnerOptions | undefined;
  recordValidation(result: AdapterValidationResult): Promise<void>;
}

function readOnlyClosure(
  node: FixedExecutionNode,
  admission: AdmissionResult,
  visited = new Set<string>(),
): boolean {
  const key = skillRefKey(node.ref);
  if (node.kind === "base")
    return admission.implementations.get(key)?.readOnly === true;
  if (visited.has(key)) return true;
  visited.add(key);
  const refs =
    node.derived.kind === "js"
      ? Object.values(node.derived.js.dependencies)
      : [];
  if (node.derived.kind !== "js") collectIrTargets(node.derived.ir.root, refs);
  return refs.every((ref) =>
    readOnlyClosure(admission.nodes.get(skillRefKey(ref))!, admission, visited),
  );
}

const rejected = (code: string, message: string) => ({
  ok: false,
  status: "rejected",
  summary: message,
  error: { code, message },
});

export async function runSkillJs(inv: Invocation): Promise<NodeOutcome> {
  const { derived } = inv.node;
  if (derived.kind !== "js") throw Error("Expected a JS skill");
  const { js } = derived;
  let calls = 0;
  let sequence = 0;
  let slept = 0;
  const expires =
    Date.now() +
    Math.min(
      derived.maxDurationMs,
      inv.options?.maxDurationMs ?? Infinity,
      DEFAULT_SKILL_JS_LIMITS.maxExecutionMs,
    );
  const phaseRun = (
    phase: "code" | "verify",
    source: string,
    output?: unknown,
  ) =>
    runJsPhase({
      ...inv.options,
      phase,
      source,
      output,
      inputs: inv.request.inputs,
      signal: inv.signal,
      maxDurationMs: Math.max(1, expires - Date.now()),
      maxSleepMsPerCall:
        js.limits?.maxSleepMsPerCall ??
        DEFAULT_SKILL_JS_LIMITS.maxSleepMsPerCall,
      maxTotalSleepMs:
        Math.min(
          js.limits?.maxTotalSleepMs ?? DEFAULT_SKILL_JS_LIMITS.maxTotalSleepMs,
          60000,
        ) - slept,
      onSleep: (ms) => {
        slept += ms;
      },
      async call(alias, args, signal) {
        try {
          inv.hooks.checkCancelled();
          if (
            typeof alias !== "string" ||
            !Object.hasOwn(js.dependencies, alias)
          )
            return rejected("dependency_missing", "unknown dependency alias");
          const ref = js.dependencies[alias]!;
          const target = inv.admission.nodes.get(skillRefKey(ref))!;
          if (
            !args ||
            typeof args !== "object" ||
            Array.isArray(args) ||
            Buffer.byteLength(JSON.stringify(args)) > 64000
          )
            return rejected(
              "invalid_input",
              "Expected a bounded JSON input object",
            );
          try {
            validateDataValue(
              derived.dependencyInputSchemas[alias]!,
              args,
              alias,
            );
          } catch (error) {
            return rejected("invalid_input", String(error));
          }
          const depth = inv.request.depth + 1;
          if (!inv.hasCallBudget())
            throw new JsBoundaryFailure({
              status: "failed",
              code: "budget_exceeded",
              message: `session execution call budget exceeded during ${phase} call to "${alias}"`,
            });
          if (depth > inv.maxDepth)
            throw new JsBoundaryFailure({
              status: "failed",
              code: "budget_exceeded",
              message: `JS call depth budget exceeded during ${phase} call to "${alias}" (depth ${depth} > maxDepth=${inv.maxDepth})`,
            });
          if (++calls > derived.maxCalls)
            throw new JsBoundaryFailure({
              status: "failed",
              code: "budget_exceeded",
              message: `JS call budget exceeded during ${phase} call to "${alias}" (call ${calls} > maxCalls=${derived.maxCalls}; raise js.limits.maxCalls or reduce api.call count across code and verify)`,
            });
          const readOnly = inv.readOnly === true || phase === "verify";
          if (readOnly && !readOnlyClosure(target, inv.admission))
            return rejected(
              "verify_write_denied",
              "verify phase permits only read-only zero-effect calls",
            );
          const seq = ++sequence;
          const request = {
            path: `${inv.request.path}/${phase}#${seq}`,
            callId: `${phase}_${seq}_${alias}`,
            depth,
            ref,
            inputs: args as Readonly<Record<string, unknown>>,
          };
          const hooks: InterpreterHooks = {
            ...inv.hooks,
            checkCancelled() {
              inv.hooks.checkCancelled();
              if (signal.aborted)
                throw new JsBoundaryFailure({
                  status: "cancelled",
                  code: "cancelled",
                  message: "Execution cancelled",
                });
            },
            callBase: (req, base, childSignal, childReadOnly) =>
              inv.hooks.callBase(
                req,
                base,
                childSignal ? AbortSignal.any([signal, childSignal]) : signal,
                readOnly || childReadOnly === true,
              ),
            callJsDerived: (req, node) =>
              runSkillJs({ ...inv, request: req, node, signal, readOnly }),
          };
          let outcome;
          if (target.kind === "base")
            outcome = await hooks.callBase(request, target);
          else {
            await hooks.accountCall(depth);
            outcome =
              target.derived.kind === "js"
                ? await hooks.callJsDerived!(request, target)
                : (
                    await interpretSkillIr(
                      {
                        nodes: inv.admission.nodes,
                        hooks,
                        countChildDepth: true,
                      },
                      target.derived.ir,
                      request.inputs,
                      request.path,
                      depth,
                    )
                  ).outcome;
            await hooks.recordDerivedCall(request, outcome);
          }
          if (outcome.status === "cancelled")
            throw new JsBoundaryFailure({ ...outcome, code: "cancelled" });
          const recorded = hooks.memoized(request.path);
          if (
            outcome.status === "unknown" ||
            (outcome.status === "completed" &&
              outcome.stopReason === "effect_boundary_unknown")
          ) {
            const prefix = "Operation effects remain unconfirmed";
            const detail = [
              recorded?.summary,
              outcome.status === "unknown" ? outcome.message : undefined,
            ]
              .map((text) => text?.trim())
              .find((text) => text && text !== prefix) ?? prefix;
            throw new JsBoundaryFailure({
              status: "unknown",
              code: "effect_boundary_unknown",
              message: detail.startsWith(prefix) ? detail : `${prefix}: ${detail}`,
            });
          }
          if (outcome.status === "completed")
            return {
              ok: true,
              status: "completed",
              output: outcome.output,
              summary: recorded?.summary ?? "Call completed",
            };
          if (
            [
              "budget_exceeded",
              "budget_exhausted",
              "effect_budget_exhausted",
            ].includes(outcome.code)
          )
            throw new JsBoundaryFailure({
              ...outcome,
              code: "budget_exceeded",
            });
          if (
            outcome.code === "verify_write_denied" ||
            recorded?.status === "rejected"
          )
            return {
              ...rejected(outcome.code, outcome.message),
              summary: recorded?.summary ?? outcome.message,
              output: recorded?.output,
            };
          return {
            ok: false,
            status: outcome.status,
            summary: recorded?.summary ?? outcome.message,
            output: outcome.output ?? recorded?.output,
            error: { code: outcome.code, message: outcome.message },
          };
        } catch (error) {
          if (
            isSkillExecutionError(error) &&
            ["budget_exhausted", "cancelled"].includes(error.code)
          )
            throw new JsBoundaryFailure({
              status: error.code === "cancelled" ? "cancelled" : "failed",
              code: error.code === "cancelled" ? error.code : "budget_exceeded",
              message: error.message,
            });
          throw error;
        }
      },
    });
  const result = await phaseRun("code", js.code);
  if (result.status !== "completed") return result;
  try {
    validateDataValue(derived.outputSchema, result.output, "output");
  } catch (error) {
    return { status: "failed", code: "invalid_output", message: String(error) };
  }
  if (js.verify === undefined) return result;
  const verified = await phaseRun("verify", js.verify, result.output);
  if (
    verified.status === "unknown" ||
    verified.status === "cancelled" ||
    (verified.status === "failed" && verified.code === "budget_exceeded")
  )
    return verified;
  const value = verified.output;
  const shape =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    (!("reason" in value) || typeof value.reason === "string") &&
    (!("evidence" in value) ||
      (value.evidence !== null &&
        typeof value.evidence === "object" &&
        !Array.isArray(value.evidence)));
  const valid = verified.status === "completed" && shape && value.ok === true;
  const summary =
    verified.status !== "completed"
      ? verified.message
      : !shape
        ? "Invalid JS verification result"
        : "reason" in value && typeof value.reason === "string"
          ? value.reason
          : valid
            ? "JS skill post-verification passed."
            : "JS skill post-verification failed.";
  await inv.recordValidation({
    valid,
    summary,
    evidence: [
      {
        ref: `js-verify:${inv.executionId}:${inv.request.path}`,
        kind: "skill_js_verify",
        observedAt: inv.clock(),
      },
    ],
  });
  return valid
    ? result
    : {
        status: "failed",
        code: "verify_failed",
        message: summary,
        output: result.output,
      };
}

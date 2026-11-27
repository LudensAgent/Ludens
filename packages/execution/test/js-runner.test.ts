import assert from "node:assert/strict";
import test from "node:test";
import { runJsPhase } from "@ludens/execution/js-runner";

for (const [label, code, expected] of [
  ["arithmetic", "return inputs.x * 3;", 12],
  ["host sleep yields", "await api.sleep(10); return 5;", 5],
  ["frozen prototypes", "return Object.isFrozen(Array.prototype);", true],
  [
    "Date and RegExp work as frozen intrinsics",
    `return {
      clockWorks: Number.isFinite(Date.now()),
      epoch: new Date(0).toISOString(),
      matches: new RegExp("^item[0-9]+$").test("item42"),
      locked: ["Date", "RegExp"].map(name => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        return [
          Object.isFrozen(descriptor.value),
          Object.isFrozen(descriptor.value.prototype),
          descriptor.writable,
          descriptor.configurable,
        ];
      }),
    };`,
    {
      clockWorks: true,
      epoch: "1970-01-01T00:00:00.000Z",
      matches: true,
      locked: [[true, true, false, false], [true, true, false, false]],
    },
  ],
  [
    "dynamic compilation blocked",
    "try { new Function('return 1') } catch {return true}",
    true,
  ],
] as const) {
  test(label, async () => {
    const result = await runJsPhase({
      phase: "code",
      source: code,
      inputs: { x: 4 },
      signal: new AbortController().signal,
      maxDurationMs: 3000,
      call: async () => ({}),
    });
    assert.deepEqual(result, { status: "completed", output: expected });
  });
}
for (const [label, source, expected] of [
  ["synchronous work misses watchdog", "while(true) {}", "js_cpu_timeout"],
  [
    "wall deadline interrupts awaiting host",
    "await api.sleep(4000); return {}",
    "js_timeout",
  ],
  ["cyclic output", "const x={}; x.x=x; return x", "invalid_output"],
  ["invalid nested output", "return {a:undefined}", "invalid_output"],
  ["oversize UTF-8 output", "return '猫'.repeat(16000)", "invalid_output"],
  [
    "attempt to mutate prototype",
    "Array.prototype.changed=true; return {}",
    "js_runtime_error",
  ],
] as const) {
  test(label, async () => {
    const result = await runJsPhase({
      phase: "code",
      source,
      inputs: {},
      signal: new AbortController().signal,
      maxDurationMs: expected === "js_timeout" ? 300 : 3000,
      pokeIntervalMs: 50,
      pokeTimeoutMs: 120,
      call: async () => ({}),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, expected);
  });
}

test("bounded logs and throttled progress accompany filtered data", async () => {
  const logs: string[] = [];
  const progress: number[] = [];
  const result = await runJsPhase({
    phase: "code",
    inputs: { values: [1, 2, 3] },
    signal: new AbortController().signal,
    maxDurationMs: 3000,
    call: async () => ({}),
    onLog: (msg) => logs.push(msg),
    onProgress: (n) => progress.push(n),
    source:
      "for(let i=0;i<40;i++) api.log('猫'.repeat(100)); api.progress(0.5,'half');api.progress(0.51,'half');return inputs.values.filter(n=>n>1).map(n=>n*2)",
  });
  assert.deepEqual(result, { status: "completed", output: [4, 6] });
  assert.deepEqual(progress, [0.5]);
  assert.equal(logs.length, 32);
  assert.ok(logs.every((msg) => msg === "猫".repeat(85)));
});

test("abort wakes a sleeping worker", async () => {
  const controller = new AbortController();
  const result = await runJsPhase({
    phase: "code",
    source: "api.log('ready'); await api.sleep(4000);return {}",
    inputs: {},
    signal: controller.signal,
    maxDurationMs: 1500,
    onLog: () => controller.abort(),
    call: async () => ({}),
  });
  assert.equal(result.status, "cancelled");
});

for (const [label, source, maxTotalSleepMs] of [
  ["negative sleep", "try {await api.sleep(-1)} catch {return true}", 100],
  [
    "per-call sleep limit",
    "try {await api.sleep(21)} catch {return true}",
    100,
  ],
  [
    "total sleep limit",
    "await api.sleep(10); try {await api.sleep(6)} catch {return true}",
    15,
  ],
] as const) {
  test(label, async () => {
    const result = await runJsPhase({
      phase: "code",
      source,
      inputs: {},
      signal: new AbortController().signal,
      maxDurationMs: 1000,
      maxSleepMsPerCall: 20,
      maxTotalSleepMs,
      call: async () => ({}),
    });
    assert.deepEqual(result, { status: "completed", output: true });
  });
}

test("watchdog accepts pongs throughout an Adapter call", async () => {
  const result = await runJsPhase({
    phase: "code",
    source: "return await api.call('read')",
    inputs: {},
    signal: new AbortController().signal,
    pokeIntervalMs: 40,
    pokeTimeoutMs: 120,
    maxDurationMs: 2000,
    call: async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { ok: true };
    },
  });
  assert.deepEqual(result, { status: "completed", output: { ok: true } });
});

test("wall-clock deadline aborts an in-flight Adapter request", async () => {
  let aborted = false;
  const result = await runJsPhase({
    phase: "code",
    source: "return await api.call('read')",
    inputs: {},
    signal: new AbortController().signal,
    maxDurationMs: 300,
    call: async (_alias, _args, signal) =>
      new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve({});
          },
          { once: true },
        ),
      ),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "js_timeout");
  assert.equal(aborted, true);
});
test("VM omits process, module loading globals, WebAssembly and eval", async () => {
  const result = await runJsPhase({
    phase: "code",
    source:
      "return [typeof process,typeof require,typeof WebAssembly,typeof eval]",
    inputs: {},
    signal: new AbortController().signal,
    maxDurationMs: 2000,
    call: async () => ({}),
  });
  assert.deepEqual(result, {
    status: "completed",
    output: ["undefined", "undefined", "undefined", "undefined"],
  });
});
test("worker V8 heap exhaustion has a distinct failure code", async () => {
  const result = await runJsPhase({
    phase: "code",
    source:
      "const live=[]; for(let i=0;i<32;i++) live.push(Array(1000000).fill(i)); return live.length",
    inputs: {},
    signal: new AbortController().signal,
    maxDurationMs: 10000,
    call: async () => ({}),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "js_memory_limit");
});

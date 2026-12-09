import assert from "node:assert/strict";
import test from "node:test";
import { runJsPhase } from "@ludensagent/execution/js-runner";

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

test("invalid JSON output and api.call input diagnostics name the offending property and reason", async () => {
  const outputCases = [
    [
      "undefined optional property",
      "return { ok: true, block: undefined }",
      'Expected bounded JSON output: property "block" is undefined (omit optional keys instead of setting undefined)',
    ],
    [
      "undefined root return",
      "return undefined",
      "Expected bounded JSON output: root value is undefined",
    ],
    [
      "non-finite number property",
      "return { score: Number.NaN }",
      'Expected bounded JSON output: property "score" is non-finite number',
    ],
    [
      "function property",
      "return { fn: () => 1 }",
      'Expected bounded JSON output: property "fn" is function',
    ],
    [
      "symbol property",
      "return { sym: Symbol('s') }",
      'Expected bounded JSON output: property "sym" is symbol',
    ],
    [
      "empty-string key undefined",
      "return { '': undefined }",
      'Expected bounded JSON output: property "" is undefined (omit optional keys instead of setting undefined)',
    ],
    [
      "cyclic output",
      "const x = {}; x.self = x; return x",
      "Expected bounded JSON output: cyclic or non-serializable value",
    ],
    [
      "oversize character output",
      "return 'a'.repeat(33000)",
      "Expected bounded JSON output: exceeds 32768-character output limit",
    ],
    [
      "throwing getter stays sanitized",
      "return { get bad() { throw new Error('secret-getter-boom'); } }",
      "Expected bounded JSON output",
    ],
    [
      "re-entrant toJSON calling api.call cannot corrupt outer output reason",
      "return { toJSON() { api.call('use', { bad: undefined }); throw new Error('inner'); } }",
      "Expected bounded JSON output",
    ],
  ] as const;

  for (const [label, source, expectedMessage] of outputCases) {
    const result = await runJsPhase({
      phase: "code",
      source,
      inputs: {},
      signal: new AbortController().signal,
      maxDurationMs: 3000,
      call: async () => ({}),
    });
    assert.equal(result.status, "failed", label);
    assert.equal(result.code, "invalid_output", label);
    assert.equal(result.message, expectedMessage, label);
  }

  const inputCases = [
    [
      "undefined optional input property",
      "return await api.call('use', { item: 'bread', inventorySlot: undefined });",
      'Expected bounded JSON inputs: property "inventorySlot" is undefined (omit optional keys instead of setting undefined)',
    ],
    [
      "oversize input payload",
      "return await api.call('use', { blob: 'a'.repeat(65000) });",
      "Expected bounded JSON inputs: exceeds 64512-character input limit",
    ],
    [
      "cyclic input payload",
      "const c = {}; c.self = c; return await api.call('use', c);",
      "Expected bounded JSON inputs: cyclic or non-serializable value",
    ],
    [
      "throwing getter in input stays sanitized",
      "return await api.call('use', { get bad() { throw new Error('secret'); } });",
      "Expected bounded JSON inputs",
    ],
  ] as const;

  for (const [label, source, expectedMessage] of inputCases) {
    const inputDiag = await runJsPhase({
      phase: "code",
      source,
      inputs: {},
      signal: new AbortController().signal,
      maxDurationMs: 3000,
      call: async () => ({ ok: true }),
    });
    assert.equal(inputDiag.status, "completed", label);
    assert.deepEqual(
      inputDiag.output,
      {
        ok: false,
        status: "rejected",
        summary: expectedMessage,
        error: { code: "invalid_input", message: expectedMessage },
      },
      label,
    );
  }
});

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

for (const [label, source, expectedStatus, expectedCode] of [
  ["normal completion", "return {};", "completed", undefined],
  ["cancellation", "api.log('ready'); return {};", "cancelled", "cancelled"],
  [
    "wall timeout",
    "await api.sleep(4000); return {};",
    "failed",
    "js_timeout",
  ],
  [
    "runtime error",
    "throw new Error('skill failed');",
    "failed",
    "js_runtime_error",
  ],
  ["invalid output", "return undefined;", "failed", "invalid_output"],
] as const) {
  test(`sustained child signal on ${label}`, async () => {
    const controller = new AbortController();
    let childSignal: AbortSignal | undefined;
    let abortCount = 0;
    const result = await runJsPhase({
      phase: "code",
      source: `await api.call('hold'); ${source}`,
      inputs: {},
      signal: controller.signal,
      maxDurationMs: expectedCode === "js_timeout" ? 750 : 3000,
      onLog: () => controller.abort(),
      call: async (_alias, _args, signal) => {
        childSignal = signal;
        signal.addEventListener("abort", () => abortCount++);
        return {};
      },
    });
    assert.equal(result.status, expectedStatus);
    assert.equal("code" in result ? result.code : undefined, expectedCode);
    assert.ok(childSignal);
    assert.equal(childSignal.aborted, expectedStatus !== "completed");
    assert.equal(abortCount, expectedStatus === "completed" ? 0 : 1);
  });
}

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

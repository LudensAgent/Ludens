import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

const context = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});
const { phase, source, inputs, output } = workerData;
const port = parentPort;
// Only primitives cross the realm boundary. The transport stays in a lexical
// closure and never returns a host object, exception or promise to skill code.
function installBridge(send, initial, verified, phase) {
  "use strict";
  const pending = new Map();
  let sequence = 0;
  const encodeJson = (value, maxLength, prefix, limitLabel) => {
    let reason = null;
    let rootVisited = false;
    try {
      const payload = JSON.stringify(value, (key, item) => {
        const isRoot = !rootVisited;
        rootVisited = true;
        const label = isRoot
          ? "value"
          : `property ${JSON.stringify(key.slice(0, 64))}`;
        if (item === undefined) {
          reason = isRoot
            ? "root value is undefined"
            : `${label} is undefined (omit optional keys instead of setting undefined)`;
          throw Error(reason);
        }
        if (typeof item === "function" || typeof item === "symbol") {
          reason = `${label} is ${typeof item}`;
          throw Error(reason);
        }
        if (typeof item === "number" && !Number.isFinite(item)) {
          reason = `${label} is non-finite number`;
          throw Error(reason);
        }
        return item;
      });
      if (maxLength !== undefined && payload.length > maxLength) {
        reason = `exceeds ${maxLength}-character ${limitLabel} limit`;
        throw Error(reason);
      }
      return { ok: true, payload };
    } catch (error) {
      const detail =
        reason ??
        (error instanceof TypeError ? "cyclic or non-serializable value" : null);
      return {
        ok: false,
        message: detail ? `${prefix}: ${detail}` : prefix,
      };
    }
  };
  let queue = Promise.resolve();
  const request = (method, args) => {
    const encoded = encodeJson(
      args,
      64512,
      "Expected bounded JSON inputs",
      "input",
    );
    if (!encoded.ok) {
      if (method !== "call") return Promise.reject(Error(encoded.message));
      return Promise.resolve({
        ok: false,
        status: "rejected",
        summary: encoded.message,
        error: { code: "invalid_input", message: encoded.message },
      });
    }
    const payload = encoded.payload;
    const operation = queue.then(
      () =>
        new Promise((resolve, reject) => {
          const id = ++sequence;
          pending.set(id, { resolve, reject });
          send(method, id, payload);
        }),
    );
    queue = operation.then(
      () => {},
      () => {},
    );
    return operation;
  };
  const api = {
    call: (alias, args = {}) => request("call", [alias, args]),
    sleep: (ms) => request("sleep", [ms]),
    log: (message) => {
      if (typeof message === "string") send("log", 0, message.slice(0, 256));
    },
  };
  if (phase === "code")
    api.progress = (fraction, summary = "") => {
      if (
        Number.isFinite(fraction) &&
        fraction >= 0 &&
        fraction <= 1 &&
        typeof summary === "string"
      ) {
        const encoded = encodeJson(
          [fraction, summary.slice(0, 256)],
          undefined,
          "Expected bounded JSON progress",
          "progress",
        );
        if (encoded.ok) send("progress", 0, encoded.payload);
      }
    };
  const allowed = new Set([
    "Object",
    "Array",
    "Function",
    "Promise",
    "Map",
    "Set",
    "Number",
    "String",
    "Boolean",
    "Date",
    "RegExp",
    "Math",
    "JSON",
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "EvalError",
    "ReferenceError",
    "URIError",
    "Symbol",
    "Infinity",
    "NaN",
    "undefined",
    "isFinite",
    "isNaN",
    "parseInt",
    "parseFloat",
    "globalThis",
  ]);
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (!allowed.has(key)) delete globalThis[key];
    else {
      const value = globalThis[key];
      if (
        (typeof value === "function" || typeof value === "object") &&
        value !== globalThis
      ) {
        if (value.prototype) Object.freeze(value.prototype);
        Object.freeze(value);
        Object.defineProperty(globalThis, key, {
          value,
          writable: false,
          configurable: false,
        });
      }
    }
  }
  return {
    run: async (fn) => {
      let result;
      try {
        const args = [JSON.parse(initial)];
        if (phase === "verify") args.push(JSON.parse(verified));
        result = await fn(...args, Object.freeze(api));
        await queue;
      } catch (error) {
        await queue;
        send("error", 0, String(error).slice(0, 1024));
        return;
      }
      try {
        if (phase === "verify") {
          const plain = (value) =>
            value !== null &&
            typeof value === "object" &&
            (Object.getPrototypeOf(value) === Object.prototype ||
              Object.getPrototypeOf(value) === null);
          if (
            !plain(result) ||
            ("evidence" in result && !plain(result.evidence))
          ) {
            send("error", 0, "Invalid JS verification result");
            return;
          }
        }
        const encoded = encodeJson(
          result,
          32768,
          "Expected bounded JSON output",
          "output",
        );
        if (!encoded.ok) {
          send("invalid", 0, encoded.message);
          return;
        }
        send("done", 0, encoded.payload);
      } catch {
        send("invalid", 0, "Expected bounded JSON output");
      }
    },
    reply: (id, ok, data) => {
      const item = pending.get(id);
      pending.delete(id);
      if (ok) item.resolve(JSON.parse(data));
      else item.reject(Error(data));
    },
  };
}
const bootstrap = vm.runInContext(`(${installBridge.toString()})`, context);
let logCount = 0;
let lastProgress = -Infinity;
const bridge = bootstrap(
  (type, id, data) => {
    if (type === "log" && ++logCount > 32) return;
    if (type === "progress") {
      if (Date.now() - lastProgress < 250) return;
      lastProgress = Date.now();
    }
    if (typeof data === "string") port.postMessage({ type, id, data });
  },
  JSON.stringify(inputs),
  JSON.stringify(output),
  phase,
);
port.on("message", (message) => {
  if (message.type === "poke")
    port.postMessage({ type: "pong", id: message.id });
  else bridge.reply(message.id, message.ok, message.data);
});
port.postMessage({ type: "ready" });
const parameters = phase === "verify" ? "inputs,output,api" : "inputs,api";
const fn = vm.runInContext(
  `(async function(${parameters}) { "use strict";\n${source}\n})`,
  context,
);
void bridge.run(fn);

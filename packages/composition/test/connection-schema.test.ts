import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ConnectionSchemaError,
  validateConnection,
} from "@ludensagent/composition/connection-schema";

const SCHEMA = {
  type: "object",
  properties: {
    seed: { type: "number" },
    tokenCount: { type: "integer", minimum: 0, maximum: 10 },
    mode: { type: "string", enum: ["a", "b"], maxLength: 4 },
    nested: {
      type: "object",
      properties: { flag: { type: "boolean" } },
      required: ["flag"],
      additionalProperties: false,
    },
    list: { type: "array", items: { type: "string" } },
  },
  required: ["seed"],
  additionalProperties: false,
} as const;

describe("connection schema validation", () => {
  it("accepts valid connections", () => {
    assert.doesNotThrow(() =>
      validateConnection(SCHEMA, {
        seed: 1.5,
        tokenCount: 10,
        mode: "a",
        nested: { flag: true },
        list: ["x", "y"],
      })
    );
    assert.doesNotThrow(() => validateConnection(SCHEMA, { seed: 0 }));
  });

  it("rejects invalid connections", () => {
    const cases: readonly [unknown, string][] = [
      [null, "not an object"],
      [{}, "required"],
      [{ seed: "1" }, "type"],
      [{ seed: 1, tokenCount: 11 }, "maximum"],
      [{ seed: 1, tokenCount: -1 }, "minimum"],
      [{ seed: 1, tokenCount: 1.5 }, "type"],
      [{ seed: 1, mode: "c" }, "enum"],
      [{ seed: 1, mode: "abcde" }, "at least"],
      [{ seed: 1, nested: {} }, "required"],
      [{ seed: 1, nested: { flag: true, extra: 1 } }, "allowed"],
      [{ seed: 1, list: [1] }, "type"],
      [{ seed: 1, extra: 1 }, "allowed"],
    ];
    for (const [value, label] of cases) {
      assert.throws(
        () => validateConnection(SCHEMA, value),
        ConnectionSchemaError,
        label
      );
    }
  });

  it("rejects unsupported schema keywords and malformed nodes", () => {
    assert.throws(
      () => validateConnection({ type: "object", patternProperties: {} }, {}),
      /not supported/
    );
    assert.throws(() => validateConnection(null, {}), /schema node/);
    assert.throws(
      () => validateConnection({ type: "unknown" }, 1),
      /unsupported type/
    );
    assert.throws(
      () => validateConnection({ enum: "a" }, 1),
      /enum must be an array/
    );
    assert.throws(
      () => validateConnection({ type: "object", properties: [] }, {}),
      /properties must be an object/
    );
    assert.throws(
      () => validateConnection({ type: "object", required: [1] }, {}),
      /required must be/
    );
    assert.throws(
      () => validateConnection({ type: "array", items: { type: "number" } }, ["x"]),
      /type/
    );
  });

  it("supports additionalProperties schemas and scalar nodes", () => {
    assert.doesNotThrow(() =>
      validateConnection(
        { type: "object", additionalProperties: { type: "number" } },
        { a: 1, b: 2 }
      )
    );
    assert.throws(
      () =>
        validateConnection(
          { type: "object", additionalProperties: { type: "number" } },
          { a: "x" }
        ),
      /type/
    );
    assert.doesNotThrow(() => validateConnection({ type: "null" }, null));
    assert.doesNotThrow(() =>
      validateConnection({ enum: [{ a: 1 }] }, { a: 1 })
    );
    assert.throws(
      () => validateConnection({ enum: [{ a: 1 }] }, { a: 2 }),
      /must be one of/
    );
    const protoPayload = JSON.parse('{"__proto__":{"seed":1}}') as Record<
      string,
      unknown
    >;
    assert.throws(() => validateConnection(SCHEMA, protoPayload), /required/);
    const inherited = Object.create({ seed: 1 }) as Record<string, unknown>;
    assert.throws(() => validateConnection(SCHEMA, inherited), /required/);
    assert.doesNotThrow(() =>
      validateConnection({ type: "string", minLength: 2 }, "ok")
    );
    assert.throws(
      () => validateConnection({ type: "string", minLength: 3 }, "ok"),
      /at least/
    );
  });
});

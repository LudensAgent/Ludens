import { describe, expect, it } from "vitest";
import {
  ConnectionSchemaError,
  initialConnectionValues,
  parseConnectionSchema,
  validateConnection,
} from "@ludensagent/console/pages/connection-schema";

const schema = {
  type: "object",
  required: ["mode", "level", "token"],
  properties: {
    mode: { type: "string", title: "连接模式", description: "sandbox or fixture", default: "sandbox" },
    port: { type: "integer", minimum: 1, maximum: 65_535, default: 25_565 },
    ratio: { type: "number", minimum: 0, maximum: 1 },
    secure: { type: "boolean", default: true },
    level: { type: "string", enum: ["low", "high"], title: "等级", description: "difficulty" },
    token: { type: "string", format: "password" },
    apiKey: { type: "string", writeOnly: true },
    region: { type: "string", enum: ["a", "b"], default: "a" },
    bank: { type: "integer", enum: [1, 2], default: 1 },
    code: { type: "string", pattern: "^[a-z]+$", minLength: 2, maxLength: 4 },
    step: { type: "integer", multipleOf: 5 },
    nested: { type: "object" },
    weird: { type: 5 },
  },
};

const supported = {
  ...schema,
  properties: Object.fromEntries(
    Object.entries(schema.properties).filter(
      ([key]) => key !== "nested" && key !== "weird"
    )
  ),
};

describe("connection schema", () => {
  it("parses the supported subset and reports unsupported fields", () => {
    const parsed = parseConnectionSchema(schema, ["apiKey"]);
    expect(parsed.fields.map((field) => field.key)).toEqual([
      "mode",
      "port",
      "ratio",
      "secure",
      "level",
      "token",
      "apiKey",
      "region",
      "bank",
      "code",
      "step",
    ]);
    expect(parsed.unsupported).toEqual([
      { key: "nested", type: "object" },
      { key: "weird", type: "unknown" },
    ]);

    const byKey = new Map(parsed.fields.map((field) => [field.key, field]));
    expect(byKey.get("mode")).toMatchObject({
      label: "连接模式",
      type: "string",
      required: true,
      secret: false,
    });
    expect(byKey.get("port")).toMatchObject({
      type: "integer",
      required: false,
      minimum: 1,
      maximum: 65_535,
      defaultValue: 25_565,
    });
    expect(byKey.get("secure")).toMatchObject({ type: "boolean", defaultValue: true });
    expect(byKey.get("level")).toMatchObject({
      type: "enum",
      enumValues: ["low", "high"],
      required: true,
    });
    expect(byKey.get("region")).toMatchObject({
      label: "region",
      type: "enum",
      enumValues: ["a", "b"],
      defaultValue: "a",
    });
    expect(byKey.get("bank")).toMatchObject({
      type: "enum",
      enumValues: [1, 2],
      defaultValue: 1,
    });
    expect(byKey.get("code")).toMatchObject({
      type: "string",
      pattern: "^[a-z]+$",
      minLength: 2,
      maxLength: 4,
    });
    expect(byKey.get("step")).toMatchObject({ type: "integer", multipleOf: 5 });
    expect(byKey.get("token")?.secret).toBe(true);
    expect(byKey.get("apiKey")?.secret).toBe(true);
  });

  it("rejects a schema that is not an object of properties", () => {
    const cases: readonly unknown[] = [
      null,
      { type: "array", properties: {} },
      { type: "object" },
      { type: "object", properties: [] },
    ];
    for (const value of cases) {
      expect(() => parseConnectionSchema(value, []), JSON.stringify(value)).toThrow(
        ConnectionSchemaError
      );
    }
    expect(parseConnectionSchema({ type: "object", properties: {} }, [])).toEqual({
      fields: [],
      unsupported: [],
    });
    expect(
      parseConnectionSchema(
        { type: "object", properties: { broken: "not-a-schema" } },
        []
      ).unsupported
    ).toEqual([{ key: "broken", type: "unknown" }]);
    expect(
      parseConnectionSchema(
        { type: "object", properties: { badEnum: { enum: [{}] } } },
        []
      ).unsupported
    ).toEqual([{ key: "badEnum", type: "invalid enum" }]);
  });

  it("builds initial values from defaults", () => {
    const parsed = parseConnectionSchema(supported, []);
    const values = initialConnectionValues(parsed.fields);
    expect(values).toMatchObject({
      mode: "sandbox",
      port: "25565",
      ratio: "",
      secure: true,
      level: "",
      token: "",
      region: "a",
      bank: "1",
    });
  });

  it("validates and coerces supported values", () => {
    const parsed = parseConnectionSchema(supported, []);
    const valid = validateConnection(parsed, {
      mode: "sandbox",
      port: "25565",
      ratio: "0.5",
      secure: false,
      level: "high",
      token: "secret token",
      apiKey: "",
      bank: "2",
      code: "abcd",
      step: "10",
      nested: "",
    });
    expect(valid.errors).toEqual({});
    expect(valid.value).toEqual({
      mode: "sandbox",
      port: 25_565,
      ratio: 0.5,
      secure: false,
      level: "high",
      token: "secret token",
      bank: 2,
      code: "abcd",
      step: 10,
    });

    const invalid = validateConnection(parsed, {
      mode: "",
      port: "1.5",
      ratio: "2",
      secure: false,
      level: "sideways",
      token: "",
    });
    expect(invalid.errors).toMatchObject({
      mode: "此项为必填。",
      port: "请输入整数。",
      ratio: "不得大于 1。",
      level: "请选择允许的取值。",
      token: "此项为必填。",
    });
  });

  it("does not invent values for unsupported fields", () => {
    const parsed = parseConnectionSchema(schema, []);
    const result = validateConnection(parsed, {
      mode: "sandbox",
      level: "low",
      token: "t",
    });
    expect(result.errors).toEqual({});
    expect(result.value).not.toHaveProperty("nested");
    expect(result.value).not.toHaveProperty("weird");
  });

  it("enforces enum value types and string / numeric constraints", () => {
    const parsed = parseConnectionSchema(supported, []);
    const base = { mode: "sandbox", level: "low", token: "t" };

    expect(
      validateConnection(parsed, { ...base, bank: "2" }).value.bank
    ).toBe(2);
    expect(
      validateConnection(parsed, { ...base, bank: "3" }).errors.bank
    ).toBe("请选择允许的取值。");

    expect(
      validateConnection(parsed, { ...base, code: "a" }).errors.code
    ).toBe("至少需要 2 个字符。");
    expect(
      validateConnection(parsed, { ...base, code: "ABCD" }).errors.code
    ).toBe("格式不符合要求。");
    expect(
      validateConnection(parsed, { ...base, code: "abcde" }).errors.code
    ).toBe("最多允许 4 个字符。");
    expect(
      validateConnection(parsed, { ...base, code: "ab" }).value.code
    ).toBe("ab");

    expect(
      validateConnection(parsed, { ...base, step: "7" }).errors.step
    ).toBe("必须是 5 的倍数。");
    expect(
      validateConnection(parsed, { ...base, step: "10" }).value.step
    ).toBe(10);
  });

  it("reports an invalid pattern without accepting the value", () => {
    const parsed = parseConnectionSchema(
      {
        type: "object",
        properties: { code: { type: "string", pattern: "[" } },
      },
      []
    );
    const result = validateConnection(parsed, { code: "x" });
    expect(result.errors.code).toBe("连接 schema 的 pattern 无效。");
  });

  it("marks composition keywords as unsupported", () => {
    const parsed = parseConnectionSchema(
      {
        type: "object",
        properties: {
          choice: { type: "string", oneOf: [{ const: "a" }] },
          fixed: { const: "x" },
        },
      },
      []
    );
    expect(parsed.unsupported).toEqual([
      { key: "choice", type: "keyword oneOf" },
      { key: "fixed", type: "keyword const" },
    ]);
  });

  it("rejects out-of-range and non-numeric numbers", () => {
    const parsed = parseConnectionSchema(supported, []);
    const below = validateConnection(parsed, {
      mode: "x",
      port: "0",
      level: "low",
      token: "t",
    });
    expect(below.errors.port).toBe("不得小于 1。");

    const notNumber = validateConnection(parsed, {
      mode: "x",
      port: "abc",
      level: "low",
      token: "t",
    });
    expect(notNumber.errors.port).toBe("请输入有效数字。");
  });

  it("uses format and writeOnly as secret hints without leaking values", () => {
    const parsed = parseConnectionSchema(supported, []);
    const result = validateConnection(parsed, {
      mode: "x",
      level: "low",
      token: "token-value",
      apiKey: "api-value",
    });
    expect(result.value.token).toBe("token-value");
    expect(result.value.apiKey).toBe("api-value");
    expect(parsed.fields.filter((field) => field.secret).map((field) => field.key)).toEqual([
      "token",
      "apiKey",
    ]);
  });
});

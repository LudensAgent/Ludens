import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import {
  describeDataSchema,
  describeSignature,
  truncateSignature,
} from "@ludensagent/capabilities/validation/schema-description";

interface DescriptionCase {
  readonly id: string;
  readonly schema: SkillDataSchema;
  readonly expected: readonly string[];
}

// Expected lines are literal projections of the schema shape, not
// recomputations of the formatter.
const cases: readonly DescriptionCase[] = [
  {
    id: "flat object with a required and an optional field",
    schema: {
      type: "object",
      fields: {
        direction: { type: "string" },
        distance: { type: "number" },
        timeoutMs: { type: "number" },
      },
      optional: ["timeoutMs"],
    },
    expected: [
      "Root type: object",
      "- direction: string (required)",
      "- distance: number (required)",
      "- timeoutMs: number (optional)",
      "additional fields: rejected",
    ],
  },
  {
    id: "nested object fields and extra-field rule",
    schema: {
      type: "object",
      fields: {
        position: {
          type: "object",
          fields: {
            x: { type: "number" },
            y: { type: "number" },
            z: { type: "number" },
          },
        },
      },
    },
    expected: [
      "Root type: object",
      "- position: object (required)",
      "  - x: number (required)",
      "  - y: number (required)",
      "  - z: number (required)",
      "  additional fields: rejected",
      "additional fields: rejected",
    ],
  },
  {
    id: "array of objects with maxItems and an optional element field",
    schema: {
      type: "object",
      fields: {
        waypoints: {
          type: "array",
          items: {
            type: "object",
            fields: {
              x: { type: "number" },
              label: { type: "string" },
            },
            optional: ["label"],
          },
          maxItems: 16,
        },
      },
    },
    expected: [
      "Root type: object",
      "- waypoints: array<object> (required, maxItems 16)",
      "  - item: object",
      "    - x: number (required)",
      "    - label: string (optional)",
      "    additional fields: rejected",
      "additional fields: rejected",
    ],
  },
  {
    id: "open object at the root and in a nested field",
    schema: {
      type: "object",
      fields: {
        meta: {
          type: "object",
          fields: { tag: { type: "string" } },
          additional: true,
        },
      },
      additional: true,
    },
    expected: [
      "Root type: object",
      "- meta: object (required)",
      "  - tag: string (required)",
      "  additional fields: allowed",
      "additional fields: allowed",
    ],
  },
  {
    id: "nested arrays with maxItems",
    schema: {
      type: "array",
      items: { type: "array", items: { type: "number" }, maxItems: 4 },
      maxItems: 2,
    },
    expected: [
      "Root type: array<array<number>> (maxItems 2)",
      "- item: array<number> (maxItems 4)",
      "  - item: number",
    ],
  },
  {
    id: "primitive root",
    schema: { type: "boolean" },
    expected: ["Root type: boolean"],
  },
  {
    id: "empty object",
    schema: { type: "object", fields: {} },
    expected: ["Root type: object", "additional fields: rejected"],
  },
  {
    id: "object with requiredAnyOf group",
    schema: {
      type: "object",
      fields: {
        fromEntityId: { type: "string" },
        fromPosition: {
          type: "object",
          fields: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" } },
        },
        distance: { type: "number", minimum: 2, maximum: 24, unit: "block" },
      },
      optional: ["fromEntityId", "fromPosition", "distance"],
      requiredAnyOf: [["fromEntityId", "fromPosition"]],
    },
    expected: [
      "Root type: object",
      "- fromEntityId: string (optional)",
      "- fromPosition: object (optional)",
      "  - x: number (required)",
      "  - y: number (required)",
      "  - z: number (required)",
      "  additional fields: rejected",
      "- distance: number (optional; unit block; range [2, 24])",
      "require at least one of: fromEntityId | fromPosition",
      "additional fields: rejected",
    ],
  },
];

test("describeDataSchema renders the trusted contract structure", () => {
  for (const entry of cases) {
    assert.deepEqual(describeDataSchema(entry.schema), entry.expected, entry.id);
  }
});

test("describeDataSchema renders a constrained scalar root", () => {
  assert.deepEqual(
    describeDataSchema({
      type: "number",
      enum: [1, 2],
      integer: true,
      minimum: 1,
      maximum: 2,
      unit: "block",
      description: "steps",
    }),
    [
      "Root type: number (integer; unit block; range [1, 2]; one of: 1, 2)",
      "Description: steps",
    ],
  );
});

test("describeDataSchema renders a bounded array root", () => {
  assert.deepEqual(
    describeDataSchema({
      type: "array",
      items: { type: "string" },
      maxItems: 3,
    }),
    ["Root type: array<string> (maxItems 3)", "- item: string"],
  );
});

test("describeDataSchema renders scalar constraints and descriptions", () => {
  const schema: SkillDataSchema = {
    type: "object",
    description: "bounded probe",
    fields: {
      direction: {
        type: "string",
        enum: ["N", "S"],
        description: "compass direction",
      },
      distance: {
        type: "number",
        integer: true,
        minimum: 1,
        maximum: 8,
        unit: "block",
      },
      notes: {
        type: "array",
        items: { type: "number", minimum: 0, maximum: 5, unit: "block" },
        maxItems: 2,
        description: "optional notes",
      },
    },
  };
  assert.deepEqual(describeDataSchema(schema), [
    "Root type: object",
    "Description: bounded probe",
    '- direction: string (required; one of: "N", "S"; compass direction)',
    "- distance: number (required; integer; unit block; range [1, 8])",
    "- notes: array<number> (required, maxItems 2; optional notes)",
    "  - item: number (unit block; range [0, 5])",
    "additional fields: rejected",
  ]);

  // The exact contract read discloses every allowed value; only the listing
  // signature is capped.
  const manyValues = Array.from({ length: 20 }, (_, index) => `v${index}`);
  const manySchema: SkillDataSchema = {
    type: "object",
    fields: { mode: { type: "string", enum: manyValues } },
  };
  const lines = describeDataSchema(manySchema);
  assert.ok(lines.some((line) => line.includes('"v19"')));
  assert.equal(lines.some((line) => line.includes("...")), false);

  // Nested array bounds stay visible on the item line.
  const nestedArrays: SkillDataSchema = {
    type: "object",
    fields: {
      grid: {
        type: "array",
        items: { type: "array", items: { type: "number" }, maxItems: 4 },
        maxItems: 2,
      },
    },
  };
  assert.deepEqual(describeDataSchema(nestedArrays), [
    "Root type: object",
    "- grid: array<array<number>> (required, maxItems 2)",
    "  - item: array<number> (maxItems 4)",
    "    - item: number",
    "additional fields: rejected",
  ]);
});

test("describeSignature renders a compact one-line contract summary", () => {
  const signatureCases: ReadonlyArray<{
    readonly id: string;
    readonly schema: SkillDataSchema;
    readonly expected: string;
  }> = [
    {
      id: "primitive root",
      schema: { type: "number" },
      expected: "number",
    },
    {
      id: "unbounded array root",
      schema: { type: "array", items: { type: "string" } },
      expected: "array<string>",
    },
    {
      id: "bounded array root",
      schema: { type: "array", items: { type: "string" }, maxItems: 3 },
      expected: "array<string>[max 3]",
    },
    {
      id: "flat fields with 1-level nested object expansion",
      schema: {
        type: "object",
        fields: {
          name: { type: "string" },
          tags: {
            type: "array",
            items: { type: "number" },
            maxItems: 2,
          },
          nested: { type: "object", fields: { x: { type: "number" } } },
        },
        optional: ["tags"],
      },
      expected: "name: string, tags?: array<number>[max 2], nested: {x: number}",
    },
    {
      id: "nested object expands 1 level with compact enums and collapses depth 2",
      schema: {
        type: "object",
        fields: {
          target: {
            type: "object",
            fields: {
              kind: { type: "string", enum: ["feet", "cell"] },
              position: {
                type: "object",
                fields: { x: { type: "number" }, y: { type: "number" } },
              },
              radius: { type: "number", minimum: 0, maximum: 8 },
            },
            optional: ["position", "radius"],
          },
        },
      },
      expected: 'target: {kind: {"feet"|"cell"}, position?: object, radius?: number}',
    },
    {
      id: "constrained scalars",
      schema: {
        type: "object",
        fields: {
          direction: { type: "string", enum: ["N", "S"] },
          distance: {
            type: "number",
            integer: true,
            minimum: 1,
            maximum: 8,
            unit: "block",
          },
        },
      },
      expected: 'direction: string {"N"|"S"}, distance: int block [1,8]',
    },
    {
      id: "long enum is capped in the signature",
      schema: {
        type: "object",
        fields: {
          mode: {
            type: "string",
            enum: Array.from({ length: 10 }, (_, index) => `v${index}`),
          },
        },
      },
      expected:
        'mode: string {"v0"|"v1"|"v2"|"v3"|"v4"|"v5"|"v6"|"v7"|...}',
    },
    {
      id: "open bounds",
      schema: {
        type: "object",
        fields: {
          lower: { type: "number", minimum: 1 },
          upper: { type: "number", maximum: 8 },
        },
      },
      expected: "lower: number [1,inf], upper: number [-inf,8]",
    },
    {
      id: "object with requiredAnyOf group",
      schema: {
        type: "object",
        fields: {
          fromEntityId: { type: "string" },
          fromPosition: {
            type: "object",
            fields: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" } },
          },
          distance: { type: "number", minimum: 2, maximum: 24, unit: "block" },
        },
        optional: ["fromEntityId", "fromPosition", "distance"],
        requiredAnyOf: [["fromEntityId", "fromPosition"]],
      },
      expected:
        "fromEntityId?: string, fromPosition?: {x: number, y: number, z: number}, distance?: number block [2,24]; require one of (fromEntityId|fromPosition)",
    },
  ];
  for (const entry of signatureCases) {
    assert.equal(describeSignature(entry.schema), entry.expected, entry.id);
  }
});

test("truncateSignature snaps to top-level field boundaries and never splits enums or surrogate pairs", () => {
  const suffix = " ...(truncated)";
  const cases: readonly {
    readonly id: string;
    readonly text: string;
    readonly maxChars: number;
    readonly expected: string;
  }[] = [
    {
      id: "returns text unchanged when within budget",
      text: "op(a: string, b: number)",
      maxChars: 40,
      expected: "op(a: string, b: number)",
    },
    {
      id: "snaps back to top-level comma instead of cutting inside an enum",
      text: 'op(a: string, b: string {"alpha"|"beta"|"gamma"|"delta"}, c: number)',
      maxChars: 52,
      expected: "op(a: string ...(truncated)",
    },
    {
      id: "ignores commas inside nested object braces when finding a top-level boundary",
      text: "op(target: {x: number, y: number, z: number}, extra: string, more: boolean)",
      maxChars: 70,
      expected: "op(target: {x: number, y: number, z: number} ...(truncated)",
    },
    {
      id: "snaps to semicolon boundary before require-one-of clause",
      text: "retreat(fromEntityId?: string, fromPosition?: {x: number, y: number}; require one of (fromEntityId|fromPosition))",
      maxChars: 100,
      expected: "retreat(fromEntityId?: string, fromPosition?: {x: number, y: number} ...(truncated)",
    },
    {
      id: "falls back safely without splitting a UTF-16 surrogate pair when no boundary fits",
      text: `${"a".repeat(20)}🎯tail_segment_beyond_budget`,
      maxChars: 36,
      expected: `${"a".repeat(20)} ...(truncated)`,
    },
  ];
  for (const entry of cases) {
    const actual = truncateSignature(entry.text, entry.maxChars, suffix);
    assert.equal(actual, entry.expected, entry.id);
    assert.ok(actual.length <= entry.maxChars, `${entry.id}: length ${actual.length} > ${entry.maxChars}`);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(actual),
      false,
      `${entry.id}: no lone surrogates`,
    );
  }
});

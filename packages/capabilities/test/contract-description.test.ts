import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillDataSchema } from "@ludens/capabilities/validation/contracts";
import {
  describeDataSchema,
  describeSignature,
} from "@ludens/capabilities/validation/schema-description";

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
];

test("describeDataSchema renders the trusted contract structure", () => {
  for (const entry of cases) {
    assert.deepEqual(describeDataSchema(entry.schema), entry.expected, entry.id);
  }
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
      id: "flat fields",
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
      expected: "name: string, tags?: array<number>[max 2], nested: object",
    },
  ];
  for (const entry of signatureCases) {
    assert.equal(describeSignature(entry.schema), entry.expected, entry.id);
  }
});

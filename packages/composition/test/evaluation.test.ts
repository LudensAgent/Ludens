import assert from "node:assert/strict";
import test from "node:test";

import {
  EVALUATION_CAPABILITY,
  resolveAdapterEvaluationSupport,
  validateAdapterEvaluationDeclaration,
  validateAdapterEvaluationReport,
  validateEvaluationSpecShape,
  type AdapterEvaluationReport,
  type AdapterEvaluationSpec,
} from "@ludensagent/composition/evaluation";

function validSpec(): AdapterEvaluationSpec {
  return {
    evaluatorId: "demo.score.v1",
    displayName: "Demo Score",
    supportedSources: ["save_file", "live_memory"],
    saveFileExtensions: [".sav"],
    probeLatestSave: async () => undefined,
    evaluate: async () => validReport(),
  };
}

function validReport(): AdapterEvaluationReport {
  return {
    schemaVersion: 1,
    evaluatorId: "demo.score.v1",
    evaluatorName: "Demo Score",
    evaluatedAt: 1_700_000_000_000,
    gameTimeLabel: "Day 12",
    gameTimeNumeric: 12,
    sourceKind: "save_file",
    sourceRef: "autosave.sav",
    provenance: "omniscient_save",
    overall: {
      score: 74.5,
      maxScore: 100,
      grade: "B",
      tier: "competent",
      label: "Overall Index",
      summary: "Steady expansion",
    },
    dimensions: [
      {
        id: "economy",
        label: "Economy",
        score: 80,
        maxScore: 100,
        weight: 0.5,
        metrics: [
          {
            id: "output",
            label: "Monthly Output",
            value: 120,
            formattedValue: "+120/mo",
            status: "ok",
          },
        ],
      },
      {
        id: "peers",
        label: "Peer Standing",
        score: null,
        maxScore: 100,
        status: "unavailable",
        note: "Requires save file",
        metrics: [],
      },
    ],
    diagnostics: [
      {
        severity: "warn",
        code: "hoard",
        title: "Resource hoard",
        detail: "Stockpile high",
      },
    ],
    metadata: { difficulty: "ensign", peers: 8, live: false, note: null },
  };
}

test("validateEvaluationSpecShape validates required fields, sources, extensions, and callbacks", () => {
  const cases: readonly {
    readonly label: string;
    readonly spec: unknown;
    readonly expectedMatch: RegExp | undefined;
  }[] = [
    { label: "undefined omitted", spec: undefined, expectedMatch: undefined },
    { label: "valid full spec", spec: validSpec(), expectedMatch: undefined },
    {
      label: "valid minimal spec without optional fields",
      spec: {
        evaluatorId: "min.v1",
        displayName: "Minimal",
        supportedSources: ["live_memory"],
        evaluate: async () => validReport(),
      },
      expectedMatch: undefined,
    },
    { label: "non-object", spec: null, expectedMatch: /must be an object/ },
    { label: "array", spec: [], expectedMatch: /must be an object/ },
    {
      label: "blank evaluatorId",
      spec: { ...validSpec(), evaluatorId: "   " },
      expectedMatch: /evaluatorId must be a non-empty string/,
    },
    {
      label: "missing displayName",
      spec: { ...validSpec(), displayName: "" },
      expectedMatch: /displayName must be a non-empty string/,
    },
    {
      label: "empty supportedSources",
      spec: { ...validSpec(), supportedSources: [] },
      expectedMatch: /supportedSources must be a non-empty array/,
    },
    {
      label: "unsupported source token",
      spec: { ...validSpec(), supportedSources: ["video_stream"] },
      expectedMatch: /unsupported source "video_stream"/,
    },
    {
      label: "invalid saveFileExtensions without dot",
      spec: { ...validSpec(), saveFileExtensions: ["sav"] },
      expectedMatch: /dot-prefixed extensions/,
    },
    {
      label: "invalid saveFileExtensions dot only",
      spec: { ...validSpec(), saveFileExtensions: ["."] },
      expectedMatch: /dot-prefixed extensions/,
    },
    {
      label: "non-function probeLatestSave",
      spec: { ...validSpec(), probeLatestSave: "yes" },
      expectedMatch: /probeLatestSave must be a function/,
    },
    {
      label: "missing evaluate function",
      spec: { ...validSpec(), evaluate: undefined },
      expectedMatch: /evaluate must be a function/,
    },
  ];

  for (const row of cases) {
    const issue = validateEvaluationSpecShape(row.spec);
    if (row.expectedMatch === undefined) {
      assert.equal(issue, undefined, row.label);
    } else {
      assert.match(issue ?? "", row.expectedMatch, row.label);
    }
  }
});

test("validateAdapterEvaluationDeclaration and resolveAdapterEvaluationSupport enforce capability consistency", () => {
  const spec = validSpec();
  const cases: readonly {
    readonly label: string;
    readonly supported: readonly string[];
    readonly unsupported: readonly string[];
    readonly evaluation?: AdapterEvaluationSpec;
    readonly expected: boolean | RegExp;
  }[] = [
    {
      label: "opted out cleanly (omitted)",
      supported: ["skill"],
      unsupported: [EVALUATION_CAPABILITY],
      expected: false,
    },
    {
      label: "opted out cleanly (unmentioned)",
      supported: ["skill"],
      unsupported: [],
      expected: false,
    },
    {
      label: "opted in with capability and spec",
      supported: ["skill", EVALUATION_CAPABILITY],
      unsupported: [],
      evaluation: spec,
      expected: true,
    },
    {
      label: "opted in with spec even without explicit supported token",
      supported: ["skill"],
      unsupported: [],
      evaluation: spec,
      expected: true,
    },
    {
      label: "declared both supported and unsupported",
      supported: [EVALUATION_CAPABILITY],
      unsupported: [EVALUATION_CAPABILITY],
      evaluation: spec,
      expected: /both supported and unsupported/,
    },
    {
      label: "declared unsupported while supplying evaluation",
      supported: [],
      unsupported: [EVALUATION_CAPABILITY],
      evaluation: spec,
      expected: /unsupported while supplying evaluation/,
    },
    {
      label: "declared supported without supplying evaluation",
      supported: [EVALUATION_CAPABILITY],
      unsupported: [],
      expected: /supported without supplying evaluation/,
    },
  ];

  for (const row of cases) {
    const module = {
      capabilities: { supported: row.supported, unsupported: row.unsupported },
      ...(row.evaluation === undefined ? {} : { evaluation: row.evaluation }),
    };
    if (typeof row.expected === "boolean") {
      assert.equal(validateAdapterEvaluationDeclaration(module), undefined, row.label);
      assert.equal(resolveAdapterEvaluationSupport(module), row.expected, row.label);
    } else {
      assert.match(validateAdapterEvaluationDeclaration(module) ?? "", row.expected, row.label);
      assert.throws(() => resolveAdapterEvaluationSupport(module), TypeError, row.label);
    }
  }
});

test("validateAdapterEvaluationReport rejects malformed adapter outputs and accepts valid reports", () => {
  const base = validReport();
  const cases: readonly {
    readonly label: string;
    readonly report: unknown;
    readonly expectedMatch: RegExp | undefined;
  }[] = [
    { label: "valid report", report: base, expectedMatch: undefined },
    { label: "non-object", report: "bad", expectedMatch: /must be an object/ },
    {
      label: "wrong schemaVersion",
      report: { ...base, schemaVersion: 2 },
      expectedMatch: /schemaVersion must be 1/,
    },
    {
      label: "empty gameTimeLabel",
      report: { ...base, gameTimeLabel: "" },
      expectedMatch: /gameTimeLabel must be a non-empty string/,
    },
    {
      label: "non-finite evaluatedAt",
      report: { ...base, evaluatedAt: Number.NaN },
      expectedMatch: /evaluatedAt must be a finite number/,
    },
    {
      label: "non-finite gameTimeNumeric",
      report: { ...base, gameTimeNumeric: Number.POSITIVE_INFINITY },
      expectedMatch: /gameTimeNumeric must be a finite number/,
    },
    {
      label: "invalid sourceKind",
      report: { ...base, sourceKind: "manual" },
      expectedMatch: /sourceKind is invalid/,
    },
    {
      label: "invalid provenance",
      report: { ...base, provenance: "guessed" },
      expectedMatch: /provenance is invalid/,
    },
    {
      label: "missing overall object",
      report: { ...base, overall: null },
      expectedMatch: /overall must be an object/,
    },
    {
      label: "non-positive overall maxScore",
      report: { ...base, overall: { ...base.overall, maxScore: 0 } },
      expectedMatch: /maxScore > 0/,
    },
    {
      label: "empty overall label",
      report: { ...base, overall: { ...base.overall, label: " " } },
      expectedMatch: /overall\.label must be a non-empty string/,
    },
    {
      label: "dimensions not array",
      report: { ...base, dimensions: {} },
      expectedMatch: /dimensions must be an array/,
    },
    {
      label: "dimension not object",
      report: { ...base, dimensions: [null] },
      expectedMatch: /dimension must be an object/,
    },
    {
      label: "dimension missing label",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, label: "" }] },
      expectedMatch: /id and label must be non-empty/,
    },
    {
      label: "dimension NaN score",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, score: Number.NaN }] },
      expectedMatch: /score must be finite or null/,
    },
    {
      label: "dimension maxScore <= 0",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, maxScore: 0 }] },
      expectedMatch: /maxScore must be > 0/,
    },
    {
      label: "dimension metrics not array",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, metrics: null }] },
      expectedMatch: /metrics must be an array/,
    },
    {
      label: "metric not object",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, metrics: [null] }] },
      expectedMatch: /metric must be an object/,
    },
    {
      label: "metric missing formattedValue",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, metrics: [{ id: "m", label: "M", value: 1 }] }] },
      expectedMatch: /requires id, label, and formattedValue/,
    },
    {
      label: "metric NaN value",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, metrics: [{ id: "m", label: "M", value: Number.NaN, formattedValue: "x" }] }] },
      expectedMatch: /value must be finite or null/,
    },
    {
      label: "metric invalid status",
      report: { ...base, dimensions: [{ ...base.dimensions[0]!, metrics: [{ id: "m", label: "M", value: 1, formattedValue: "1", status: "great" }] }] },
      expectedMatch: /status is invalid/,
    },
    {
      label: "diagnostics not array",
      report: { ...base, diagnostics: "none" },
      expectedMatch: /diagnostics must be an array/,
    },
    {
      label: "diagnostic not object",
      report: { ...base, diagnostics: [42] },
      expectedMatch: /diagnostic must be an object/,
    },
    {
      label: "diagnostic invalid severity",
      report: { ...base, diagnostics: [{ severity: "fatal", code: "x", title: "x", detail: "x" }] },
      expectedMatch: /severity is invalid/,
    },
    {
      label: "diagnostic empty code",
      report: { ...base, diagnostics: [{ severity: "warn", code: "", title: "x", detail: "x" }] },
      expectedMatch: /requires non-empty code, title, and detail/,
    },
    {
      label: "valid report with complete locales overlay",
      report: {
        ...base,
        locales: {
          zh: {
            evaluatorName: "示例评分器",
            gameTimeLabel: "第 12 天",
            overallLabel: "综合指数",
            overallSummary: "稳步扩张",
            dimensions: {
              economy: { label: "经济", note: "产出稳定" },
              peers: { label: "同图分位" },
            },
            metrics: {
              output: { label: "月产出", formattedValue: "+120/月", targetLabel: "权重 50%" },
            },
            diagnostics: {
              hoard: { title: "资源囤积", detail: "库存过高" },
            },
            metadataLabels: { difficulty: "难度" },
            metadataValues: { difficulty: "少尉" },
            tierLabels: { competent: "合格" },
          },
        },
      },
      expectedMatch: undefined,
    },
    {
      label: "locales not object",
      report: { ...base, locales: [] },
      expectedMatch: /report\.locales must be an object/,
    },
    {
      label: "locales blank tag",
      report: { ...base, locales: { "   ": {} } },
      expectedMatch: /non-empty locale tags/,
    },
    {
      label: "locales overlay not object",
      report: { ...base, locales: { zh: "bad" } },
      expectedMatch: /report\.locales\.zh must be an object/,
    },
    {
      label: "locales scalar field non-string",
      report: { ...base, locales: { zh: { overallLabel: 123 } } },
      expectedMatch: /report\.locales\.zh\.overallLabel must be a string/,
    },
    {
      label: "locales dimensions not object",
      report: { ...base, locales: { zh: { dimensions: [] } } },
      expectedMatch: /report\.locales\.zh\.dimensions must be an object/,
    },
    {
      label: "locales dimension entry not object",
      report: { ...base, locales: { zh: { dimensions: { economy: "经济" } } } },
      expectedMatch: /report\.locales\.zh\.dimensions\.economy must be an object/,
    },
    {
      label: "locales metric field non-string",
      report: { ...base, locales: { zh: { metrics: { output: { label: 42 } } } } },
      expectedMatch: /report\.locales\.zh\.metrics\.output\.label must be a string/,
    },
    {
      label: "locales diagnostic field non-string",
      report: { ...base, locales: { zh: { diagnostics: { hoard: { detail: null } } } } },
      expectedMatch: /report\.locales\.zh\.diagnostics\.hoard\.detail must be a string/,
    },
    {
      label: "locales metadataLabels not object",
      report: { ...base, locales: { zh: { metadataLabels: "bad" } } },
      expectedMatch: /report\.locales\.zh\.metadataLabels must be an object/,
    },
    {
      label: "locales tierLabels non-string value",
      report: { ...base, locales: { zh: { tierLabels: { strong: 100 } } } },
      expectedMatch: /report\.locales\.zh\.tierLabels\.strong must be a string/,
    },
  ];

  for (const row of cases) {
    const issue = validateAdapterEvaluationReport(row.report);
    if (row.expectedMatch === undefined) {
      assert.equal(issue, undefined, row.label);
    } else {
      assert.match(issue ?? "", row.expectedMatch, row.label);
    }
  }
});

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { env } from "node:process";
import { deflateRawSync } from "node:zlib";

const it: (name: string, run: () => Promise<void>) => unknown =
  (env.VITEST ? await import("vitest") : await import("node:test")).it;
const decoderPath = "../src/voxel-atlas/data/section-payload";
const decoderUrl = new URL(`${decoderPath}.ts`, import.meta.url);

// The standalone Node runner needs file extensions that Vite resolves in app source.
const hooks = env.VITEST ? undefined : registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === decoderPath && context.parentURL === import.meta.url) {
      return nextResolve(decoderUrl.href, context);
    }
    if (specifier === "../palette-bits" && context.parentURL === decoderUrl.href) {
      return nextResolve(new URL("../palette-bits.ts", decoderUrl).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { decodeSectionPayload, maxObservedAtInPayload } = await import("../src/voxel-atlas/data/section-payload");
hooks?.deregister();

const base = {
  gv: "1.20.1",
  dim: "the_nether",
  cx: -2,
  cz: 4,
  sy: 0,
  palette: ["minecraft:air", "minecraft:oak_log[axis=y,waterlogged=false]"],
  bits: 1,
  cells: Buffer.from([0b00000100, ...new Uint8Array(511)]).toString("base64"),
  revision: 7,
};
const bitmap = (firstByte: number) => Buffer.from([firstByte, ...new Uint8Array(511)]).toString("base64");
const modern = {
  ...base,
  v: 2,
  explored: bitmap(0b00000101),
  traversed: bitmap(0b00000001),
  stale: bitmap(0b00000100),
  risk: bitmap(0b00000100),
  modified: bitmap(0b00000100),
};
const fresh = {
  stateComplete: true,
  evidence: "seen",
  observedAt: 1740.25,
  observedWorldTick: undefined,
  source: "vision",
  sessionId: "survey",
  originObservationId: undefined,
  sequence: 4,
  actionId: undefined,
  revision: 7,
  freshness: "FRESH",
  staleReason: undefined,
  validUntil: 2300,
};
const stale = {
  ...fresh,
  stateComplete: false,
  evidence: "confirmed_effect",
  observedAt: 1720.5,
  observedWorldTick: 64.5,
  source: "agent_action",
  originObservationId: 80,
  sequence: 3,
  actionId: "dig-4",
  revision: 6,
  freshness: "STALE",
  staleReason: "expired",
  validUntil: 2200,
};
const compactFresh = { i: 0, sc: true, e: "seen", at: 1740.25, s: "vision", ses: "survey", seq: 4, r: 7, f: "FRESH", vu: 2300 };
const compactStale = {
  i: 2, sc: false, e: "confirmed_effect", at: 1720.5, wt: 64.5, s: "agent_action",
  ses: "survey", oid: 80, seq: 3, act: "dig-4", r: 6, f: "STALE", sr: "expired", vu: 2200,
};
const v2 = { ...modern, evidence: [compactFresh, compactStale] };
const legacyEvidence = { revision: 7, freshness: "FRESH", validUntil: 2300, observation: fresh };
const v3Strings = [
  "seen", "confirmed_effect", "vision", "agent_action", "survey",
  "dig-4", "FRESH", "STALE", "expired",
];

function v3Evidence(edit?: (columns: Buffer) => void) {
  // Two rows, with each pair of values occupying one column in wire order.
  const columns = Buffer.alloc(126);
  columns.writeUInt16LE(2, 2);
  columns.set([1, 0], 4);
  [0, 1, 2, 3, 4, 4, -1, 5, 6, 7, -1, 8].forEach((value, index) =>
    columns.writeInt16LE(value, 6 + index * 2)
  );
  [
    1740.25, 1720.5, NaN, 64.5, NaN, 80, 4, 3, 7, 6, 2300, 2200,
  ].forEach((value, index) => columns.writeDoubleLE(value, 30 + index * 8));
  edit?.(columns);
  return { strings: v3Strings, columns: deflateRawSync(columns).toString("base64") };
}

const v3 = { ...modern, v: 3, rr: 1, evidence: v3Evidence() };

it("decodes the palette, history bits, and evidence columns in modern v2 and v3 sections", async () => {
  for (const raw of [v2, v3]) {
    const section = await decodeSectionPayload(raw);
    assert.deepEqual(
      [section.dim, section.cx, section.cz, section.sy, section.bits],
      ["the_nether", -2, 4, 0, 1],
      `v${raw.v} metadata`
    );
    assert.deepEqual(section.palette, ["minecraft:air", "minecraft:oak_log[axis=y,waterlogged=false]"]);
    assert.equal(section.cells.length, 512);
    assert.equal(section.cells[0], 0b00000100);
    assert.equal(section.traversed?.[0], 0b00000001);
    assert.equal(section.risk?.[0], 0b00000100);
    assert.equal(section.modified?.[0], 0b00000100);
    assert.deepEqual(section.evidence, [{ index: 0, evidence: fresh }, { index: 2, evidence: stale }], `v${raw.v} evidence`);
  }
  const empty = await decodeSectionPayload({
    ...v3,
    explored: bitmap(0),
    evidence: { strings: [], columns: deflateRawSync(Buffer.alloc(0)).toString("base64") },
  });
  assert.deepEqual(empty.evidence, []);
});

it("decodes legacy v1 and v2 observations and both compact v1 forms", async () => {
  const { i, ...shortFields } = compactFresh;
  const cases = [
    { name: "v1 canonical air", v: 1, i: 0, e: { ...legacyEvidence, observation: { ...fresh, state: { name: "air" } } }, expected: fresh },
    {
      name: "v1 sorted properties",
      v: 1,
      i: 2,
      e: {
        revision: 6, freshness: "STALE", staleReason: "expired", validUntil: 2200,
        observation: { ...stale, state: { name: "minecraft:oak_log", properties: { waterlogged: false, axis: "y" } } },
      },
      expected: stale,
    },
    { name: "legacy v2 without state", v: 2, i: 0, e: legacyEvidence, expected: fresh },
    { name: "legacy v2 serialized state", v: 2, i: 0, e: { ...legacyEvidence, observation: { ...fresh, state: "minecraft:air" } }, expected: fresh },
    { name: "compact v1 long keys", v: 1, i: 0, e: fresh, expected: fresh },
    { name: "compact v1 short keys", v: 1, i, e: shortFields, expected: fresh },
  ];
  for (const test of cases) {
    const section = await decodeSectionPayload({ ...base, v: test.v, evidence: [{ i: test.i, e: test.e }] });
    assert.deepEqual(section.evidence, [{ index: test.i, evidence: test.expected }], test.name);
    assert.equal(section.traversed, undefined, test.name);
  }
});

it("rejects malformed section metadata and legacy observations", async () => {
  const cases = [
    { name: "null section", raw: null, message: /payload/ },
    { name: "array section", raw: [], message: /payload/ },
    { name: "unsupported version", raw: { ...v2, v: 99 }, message: /99/ },
    { name: "wrong palette type", raw: { ...v2, palette: null }, message: /palette/ },
    { name: "empty palette", raw: { ...v2, palette: [] }, message: /palette/ },
    { name: "empty palette entry", raw: { ...v2, palette: [""] }, message: /palette/ },
    { name: "invalid bit width", raw: { ...v2, bits: 2 }, message: /位宽/ },
    { name: "packed cells length", raw: { ...v2, cells: "AA==" }, message: /数据长度/ },
    { name: "fractional revision", raw: { ...v2, revision: 0.5 }, message: /revision/ },
    { name: "text coordinate", raw: { ...v2, cx: "-2" }, message: /cx/ },
    { name: "non-array records", raw: { ...v2, evidence: {} }, message: /evidence/ },
    { name: "non-object record", raw: { ...v2, evidence: [0] }, message: /evidence/ },
    { name: "non-boolean flag", raw: { ...v2, evidence: [{ ...compactFresh, sc: 1 }] }, message: /sc/ },
    { name: "missing timestamp", raw: { ...v2, evidence: [{ ...compactFresh, at: null }] }, message: /at/ },
    { name: "bad legacy outer row", raw: { ...base, v: 1, evidence: [null] }, message: /evidence/ },
    { name: "bad legacy evidence", raw: { ...base, v: 1, evidence: [{ i: 0, e: [] }] }, message: /evidence/ },
    { name: "missing v1 state", raw: { ...base, v: 1, evidence: [{ i: 0, e: legacyEvidence }] }, message: /state|状态/ },
    {
      name: "invalid legacy observation",
      raw: { ...base, v: 2, evidence: [{ i: 0, e: { ...legacyEvidence, observation: null } }] },
      message: /observation/,
    },
    {
      name: "legacy state disagrees with palette",
      raw: { ...base, v: 1, evidence: [{ i: 0, e: { ...legacyEvidence, observation: { ...fresh, state: "minecraft:stone" } } }] },
      message: /调色板/,
    },
  ];
  for (const { name, raw, message } of cases) {
    await assert.rejects(() => decodeSectionPayload(raw), message, name);
  }
});

it("rejects invalid compressed columns and disagreements between bitmaps and evidence", async () => {
  const evidence = v3.evidence;
  const cases = [
    { name: "invalid evidence shape", patch: { evidence: null }, message: /evidence/ },
    { name: "invalid string table type", patch: { evidence: { ...evidence, strings: {} } }, message: /evidence/ },
    { name: "truncated base64 text", patch: { evidence: { ...evidence, columns: "AA=" } }, message: /Base64/ },
    { name: "corrupt base64 text", patch: { evidence: { ...evidence, columns: "%%==" } }, message: /Base64/ },
    { name: "corrupt deflate stream", patch: { evidence: { ...evidence, columns: "/w==" } }, message: TypeError },
    {
      name: "decompressed byte cap",
      patch: { evidence: { ...evidence, columns: deflateRawSync(Buffer.alloc(4096 * 63 + 1)).toString("base64") } },
      message: /最大长度/,
    },
    {
      name: "misaligned columns",
      patch: { evidence: { ...evidence, columns: deflateRawSync(Buffer.alloc(127)).toString("base64") } },
      message: /列长度/,
    },
    { name: "oversized string table", patch: { evidence: { ...evidence, strings: new Array(13).fill("extra") } }, message: /字符串表大小/ },
    { name: "out-of-range string index", patch: { evidence: v3Evidence((bytes) => bytes.writeInt16LE(42, 6)) }, message: /字符串索引 42/ },
    { name: "out-of-range optional index", patch: { evidence: v3Evidence((bytes) => bytes.writeInt16LE(-2, 18)) }, message: /字符串索引 -2/ },
    { name: "invalid stateComplete", patch: { evidence: v3Evidence((bytes) => bytes.writeUInt8(2, 4)) }, message: /stateComplete/ },
    { name: "invalid source enum", patch: { evidence: v3Evidence((bytes) => bytes.writeInt16LE(4, 10)) }, message: /s 必须为/ },
    { name: "non-finite observedAt", patch: { evidence: v3Evidence((bytes) => bytes.writeDoubleLE(Infinity, 30)) }, message: /at 必须为/ },
    { name: "out-of-range cell index", patch: { evidence: v3Evidence((bytes) => bytes.writeUInt16LE(4096, 0)) }, message: /4096/ },
    { name: "duplicate cell index", patch: { evidence: v3Evidence((bytes) => bytes.writeUInt16LE(0, 2)) }, message: /重复格/ },
    { name: "missing traversed bitmap", patch: { traversed: undefined }, message: /traversed/ },
    { name: "wrong risk bitmap length", patch: { risk: "AA==" }, message: /risk 位图长度/ },
    { name: "explored lacks evidence bit", patch: { explored: bitmap(1) }, message: /未标记/ },
    { name: "explored has extra bit", patch: { explored: bitmap(0b00000111) }, message: /explored 位图有 3 格/ },
  ];
  for (const { name, patch, message } of cases) {
    await assert.rejects(() => decodeSectionPayload({ ...v3, ...patch }), message, name);
  }
  await assert.rejects(
    () => decodeSectionPayload({ ...v2, evidence: [{ ...compactFresh, i: -1 }, compactStale] }),
    /-1 超出/,
    "negative modern v2 cell index"
  );
});

it("selects the largest finite observation time and prioritizes v3 binary evidence", async () => {
  const cases = [
    { name: "absent payload", payload: null, expected: -Infinity },
    { name: "empty payload", payload: "", expected: -Infinity },
    { name: "no timestamp in v2", payload: '{"v":2}', expected: -Infinity },
    { name: "modern v2", payload: JSON.stringify(v2), expected: 1740.25 },
    { name: "legacy v2 skips non-finite decimal", payload: `{"v":2,"evidence":[{"observedAt":${"9".repeat(320)}},{"observedAt":-12.5}]}`, expected: -12.5 },
    { name: "v3", payload: JSON.stringify(v3), expected: 1740.25 },
    { name: "v3 timestamps ignore text decoys", payload: JSON.stringify({
      ...v3,
      evidence: {
        ...v3.evidence,
        strings: [...v3Strings, 'text "at":900000'],
        at: 999999,
      },
    }), expected: 1740.25 },
    { name: "v3 skips non-finite time", payload: JSON.stringify({
      ...v3,
      evidence: v3Evidence((bytes) => bytes.writeDoubleLE(NaN, 30)),
    }), expected: 1720.5 },
    { name: "malformed v3 JSON", payload: '{"v":3,', expected: -Infinity },
    { name: "corrupt v3 columns", payload: JSON.stringify({ ...v3, evidence: { ...v3.evidence, columns: "/w==" } }), expected: -Infinity },
    { name: "nested version key in v2", payload: '{"v":2,"metadata":{"v":3},"evidence":[{"at":17}]}', expected: 17 },
    { name: "array is not a v3 section", payload: '[{"v":3}]', expected: -Infinity },
  ];
  for (const { name, payload, expected } of cases) {
    assert.equal(await maxObservedAtInPayload(payload), expected, name);
  }
});

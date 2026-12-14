import {
  STATE_SNAPSHOT_FIELDS,
  type ContextEntry,
  type ContextSignal,
  type StateSnapshotDeclaration,
  type StateSnapshotField,
} from "@ludensagent/core/context/types.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import {
  parseAssetCounts,
  parseAssetDurability,
  parsePosition3D,
  type WorkspaceRuntimeFacts,
} from "@ludensagent/core/context-state/workspace-overview.ts";
import type { ResourceService } from "@ludensagent/core/extensions/resources.ts";
import { worldStateEntryFromDomain } from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { OfflineSinceResolver } from "@ludensagent/core/extensions/types.ts";
import {
  metadataField,
  worldObservedAt,
  worldProperty,
  worldSubject,
  worldSubjectIdentity,
  worldValue,
} from "@ludensagent/core/extensions/world-facts.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { ExecutionRef } from "@ludensagent/core/session/types.ts";
import {
  worldPropertyKeyText,
  worldSubjectId,
  type WorldFreshnessPolicy,
  type WorldIngestionResult,
  type WorldObservationBatch,
} from "@ludensagent/cognitive-resources/world";

/**
 * P2: one bounded, facts-only state snapshot for the next Model Call.
 *
 * The snapshot states what was observed and when. It never recommends, ranks,
 * selects, or starts work. Fields come from the adapter's declaration; absent
 * fields stay absent instead of being fabricated.
 */
export const STATE_SNAPSHOT_MAX_TOKENS = 2_000;
export const STATE_SNAPSHOT_QUERY_LIMIT = 12;
export const STATE_SNAPSHOT_TIMEOUT_MS = 1_500;
export const STATE_SNAPSHOT_MAX_VALUE_CHARS = 1_200;

const estimator = createTokenEstimator();
/** Reserve for the rendered id, title and wrapper around the summary. */
const ENTRY_OVERHEAD_TOKENS = 16;
const MAX_VALUE_CHARS = STATE_SNAPSHOT_MAX_VALUE_CHARS;
const MAX_SNAPSHOT_QUERY_CHARS = 256;
const MAX_FALLBACK_FACTS = 6;
const MAX_RUNNING_EXECUTIONS = 5;
const MAX_NON_RUNNING_EXECUTIONS = 3;
const TRUNCATION_MARKER = "- (snapshot truncated)";
/** Slots whose facts belong to the world rather than the Agent's subject. */
const WORLD_SCOPED_FIELDS: ReadonlySet<StateSnapshotField> = new Set([
  "dimension",
  "nearby",
]);

export type StateSnapshotExecution = Pick<
  ExecutionRef,
  "capability" | "startedAt" | "updatedAt"
> & {
  readonly status: ExecutionRef["status"] | "unknown";
};

export interface StateSnapshotInput {
  readonly declaration?: StateSnapshotDeclaration;
  readonly facts: readonly ContextEntry[];
  readonly executions: readonly StateSnapshotExecution[];
  readonly online: boolean | undefined;
  /** A world-state availability problem to report in the snapshot. */
  readonly unavailable?: string;
  /** Execution storage was unreadable during this build. */
  readonly executionsUnavailable?: boolean;
  readonly now: number;
}

function truncateValue(value: string): string {
  return value.length <= MAX_VALUE_CHARS
    ? value
    : `${value.slice(0, MAX_VALUE_CHARS - 1)}…`;
}

function observedTimestamp(entry: ContextEntry): number | undefined {
  return worldObservedAt(
    isRecord(entry.metadata) ? entry.metadata : undefined,
  );
}

function observedLabel(entry: ContextEntry): string {
  const observed = observedTimestamp(entry);
  return observed === undefined
    ? `recordedAt ${entry.createdAt}`
    : `observedAt ${observed}`;
}

function formatCoord(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

// Guard through a sign on the left so a token like `v-12.345` cannot match at `12`.
const HIGH_PRECISION_DECIMAL = /(?<![\w.][+-]?)-?\d+\.\d{3,}(?![\w.])/g;

function formatScalarFloat(raw: string): string {
  const rounded = Math.round(Number(raw) * 100) / 100;
  return Number.isFinite(rounded) ? String(rounded) : raw;
}

const QUALIFIER_FREE_STACK_RE =
  /^([A-Za-z0-9_.: -]+?)\s+x(\d+)\s+\[([A-Za-z0-9_.:-]+)\]$/;
const DURABLE_ENTRY_RE =
  /^([A-Za-z0-9_.: -]+?)\s+x(\d+)\s+(\([^()]+\)(?:\s+\([^()]+\))*)(?:\s+\[([^\[\]]+)\])?$/;
const DURABILITY_RATIO_RE =
  /^(?:(?:dur|durability)\s*[:=]?\s*)?(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(?:\s*(?:dur|durability))?$/i;
const DURABILITY_NO_MAX_RE =
  /^(?:(\d+(?:\.\d+)?)\s*\/\s*\?|(?:dur|durability)\s*[:=]?\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*(?:dur|durability))$/i;
const SLOT_ROLE_QUALIFIER_RE = /^(?:off[-_]?hand|main[-_]?hand|equipped|worn)$/i;
const TRAILING_EMPTY_SLOTS_RE = /\s+\(\s*(\d+)\s+empty\b.*\)\s*$/i;
const MAX_COMPACTED_SLOT_BREAKDOWN = 3;
const MAX_COMPACTED_DURABLE_SLOT_BREAKDOWN = 6;

interface DurableInventoryItem {
  readonly label: string;
  readonly qty: number;
  readonly remaining: number;
  readonly max: number | undefined;
  readonly durText: string;
  readonly metaText: string;
  readonly slotLabel: string | undefined;
  readonly groupKey: string;
  readonly rawSegment: string;
}

function splitTopLevelCommas(text: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let parens = 0;
  let brackets = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") parens += 1;
    else if (ch === ")" && parens > 0) parens -= 1;
    else if (ch === "[") brackets += 1;
    else if (ch === "]" && brackets > 0) brackets -= 1;
    else if (ch === "," && parens === 0 && brackets === 0) {
      segments.push(text.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(text.slice(start));
  return segments;
}

function parseDurableInventoryItem(rawSegment: string): DurableInventoryItem | undefined {
  const match = DURABLE_ENTRY_RE.exec(rawSegment);
  if (match === null) return undefined;
  const label = match[1]!;
  const qty = Number(match[2]!);
  if (!Number.isSafeInteger(qty) || qty < 1) return undefined;

  const metaParts: string[] = [];
  let durability: { readonly remaining: number; readonly max: number | undefined; readonly text: string } | undefined;
  for (const parenMatch of match[3]!.matchAll(/\(([^()]+)\)/g)) {
    for (const rawPart of parenMatch[1]!.split(/[,;]/)) {
      const part = rawPart.trim();
      if (part.length === 0) continue;
      const ratioMatch = DURABILITY_RATIO_RE.exec(part);
      if (ratioMatch !== null) {
        if (durability !== undefined) return undefined;
        const remaining = Number(ratioMatch[1]!);
        const max = Number(ratioMatch[2]!);
        if (!Number.isFinite(remaining) || !Number.isFinite(max)) return undefined;
        durability = { remaining, max, text: `${ratioMatch[1]!}/${ratioMatch[2]!}` };
        continue;
      }
      const noMaxMatch = DURABILITY_NO_MAX_RE.exec(part);
      if (noMaxMatch !== null) {
        if (durability !== undefined) return undefined;
        const rawRemaining = noMaxMatch[1] ?? noMaxMatch[2] ?? noMaxMatch[3]!;
        const remaining = Number(rawRemaining);
        if (!Number.isFinite(remaining)) return undefined;
        durability = {
          remaining,
          max: undefined,
          text: noMaxMatch[1] !== undefined ? `${noMaxMatch[1]}/?` : part,
        };
        continue;
      }
      metaParts.push(part);
    }
  }
  if (durability === undefined) return undefined;

  const rawSlot = match[4]?.trim();
  const slotLabel = rawSlot !== undefined && rawSlot.length > 0 ? rawSlot : undefined;
  let slotMeta = "";
  if (slotLabel !== undefined) {
    const spaceIdx = slotLabel.search(/\s/);
    if (spaceIdx >= 0) {
      slotMeta = slotLabel.slice(spaceIdx + 1).trim().replace(/\s+/g, " ").toLowerCase();
    } else if (SLOT_ROLE_QUALIFIER_RE.test(slotLabel)) {
      slotMeta = slotLabel.toLowerCase();
    }
  }
  const metaText = metaParts.join("; ");
  return {
    label,
    qty,
    remaining: durability.remaining,
    max: durability.max,
    durText: durability.text,
    metaText,
    slotLabel,
    groupKey: `${label}\0${metaText}\0${slotMeta}`,
    rawSegment,
  };
}

function compareSlotId(left: string | undefined, right: string | undefined): number {
  if (left === right) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left.localeCompare(right, "en", { numeric: true }) || (left < right ? -1 : 1);
}

function compareDurableItems(left: DurableInventoryItem, right: DurableInventoryItem): number {
  const leftRatio = left.max !== undefined && left.max > 0 ? left.remaining / left.max : -1;
  const rightRatio = right.max !== undefined && right.max > 0 ? right.remaining / right.max : -1;
  if (leftRatio !== rightRatio) return rightRatio - leftRatio;
  if (left.remaining !== right.remaining) return right.remaining - left.remaining;
  return compareSlotId(left.slotLabel, right.slotLabel);
}

/**
 * Coalesces duplicate qualifier-free `<item> x<qty> [<slot>]` entries and
 * duplicate durability-annotated entries sharing the same item name and
 * non-durability metadata signature, preserving order of first appearance,
 * single-item formatting, non-matching qualified items, and trailing capacity
 * notes. Durable groups sort slots highest durability first and stay bounded,
 * keeping both top high-durability slots and the two lowest-durability slots
 * visible when collapsed so worn copies remain addressable.
 */
function compactInventorySummary(raw: string): string {
  if (!raw.includes(",")) {
    return raw;
  }
  const suffixMatch = TRAILING_EMPTY_SLOTS_RE.exec(raw);
  const trailingSuffix = suffixMatch?.[0] ?? "";
  const body =
    suffixMatch === null ? raw : raw.slice(0, raw.length - trailingSuffix.length);
  const segments = splitTopLevelCommas(body);
  if (segments.length < 2) {
    return raw;
  }

  interface StackItem {
    readonly label: string;
    readonly qty: number;
    readonly slot: string;
    readonly rawSegment: string;
  }
  const groupedStacks = new Map<string, StackItem[]>();
  const groupedDurables = new Map<string, DurableInventoryItem[]>();
  const order: Array<
    | { readonly kind: "stack"; readonly label: string }
    | { readonly kind: "durable"; readonly groupKey: string }
    | { readonly kind: "verbatim"; readonly text: string }
  > = [];
  let hasDuplicate = false;

  for (const segment of segments) {
    const trimmed = segment.trim();
    const stackMatch = QUALIFIER_FREE_STACK_RE.exec(trimmed);
    if (stackMatch !== null) {
      const label = stackMatch[1]!;
      const qty = Number(stackMatch[2]!);
      const slot = stackMatch[3]!;
      if (!Number.isSafeInteger(qty) || qty < 0) {
        order.push({ kind: "verbatim", text: trimmed });
        continue;
      }
      const existing = groupedStacks.get(label);
      if (existing === undefined) {
        groupedStacks.set(label, [{ label, qty, slot, rawSegment: trimmed }]);
        order.push({ kind: "stack", label });
      } else {
        existing.push({ label, qty, slot, rawSegment: trimmed });
        hasDuplicate = true;
      }
      continue;
    }

    const durable = parseDurableInventoryItem(trimmed);
    if (durable === undefined) {
      order.push({ kind: "verbatim", text: trimmed });
      continue;
    }
    const existing = groupedDurables.get(durable.groupKey);
    if (existing === undefined) {
      groupedDurables.set(durable.groupKey, [durable]);
      order.push({ kind: "durable", groupKey: durable.groupKey });
    } else {
      existing.push(durable);
      hasDuplicate = true;
    }
  }

  if (!hasDuplicate) {
    return raw;
  }

  const formatDurableEntry = (item: DurableInventoryItem): string => {
    const dur = item.qty > 1 ? `${item.durText}x${item.qty}` : item.durText;
    return item.slotLabel === undefined ? dur : `${item.slotLabel}:${dur}`;
  };

  const rendered = order.map((node) => {
    if (node.kind === "verbatim") {
      return node.text;
    }
    if (node.kind === "stack") {
      const stacks = groupedStacks.get(node.label)!;
      if (stacks.length === 1) {
        return stacks[0]!.rawSegment;
      }
      const total = stacks.reduce((sum, item) => sum + item.qty, 0);
      const slots = stacks.slice(0, MAX_COMPACTED_SLOT_BREAKDOWN).map((item) => `${item.slot}:${item.qty}`).join(",");
      const omitted = stacks.length - MAX_COMPACTED_SLOT_BREAKDOWN;
      return `${node.label} x${total} [${slots}${omitted > 0 ? `,+${omitted} slots` : ""}]`;
    }
    const items = groupedDurables.get(node.groupKey)!;
    if (items.length === 1) {
      return items[0]!.rawSegment;
    }
    const sorted = [...items].sort(compareDurableItems);
    const total = sorted.reduce((sum, item) => sum + item.qty, 0);
    const first = sorted[0]!;
    const slotsText = sorted.length <= MAX_COMPACTED_DURABLE_SLOT_BREAKDOWN
      ? sorted.map(formatDurableEntry).join(", ")
      : [
          ...sorted.slice(0, MAX_COMPACTED_DURABLE_SLOT_BREAKDOWN - 2).map(formatDurableEntry),
          `+${sorted.length - MAX_COMPACTED_DURABLE_SLOT_BREAKDOWN} more`,
          ...sorted.slice(-2).map(formatDurableEntry),
        ].join(", ");
    const metaSuffix = first.metaText.length > 0 ? ` (${first.metaText})` : "";
    return `${first.label} x${total}${metaSuffix} [${slotsText}]`;
  });

  return `${rendered.join(", ")}${trailingSuffix}`;
}

/** Summarizes identifiable occupied slots in a capacity-constrained inventory. */
function summarizeInventoryComposition(raw: string): string | undefined {
  const capacity = TRAILING_EMPTY_SLOTS_RE.exec(raw);
  if (capacity === null || Number(capacity[1]) > 2) return undefined;

  type Group = {
    slots: Set<string>;
    count: number;
    remaining: number;
    maximum: number;
  };
  const bulk = new Map<string, Group>();
  const worn = new Map<string, Group>();
  // A compacted slot list contains commas, just like the list of items.
  const entries = /(?:^|,\s*)([\w.:-][\w.: -]*?)\s+x(\d+)(?:\s+\((\d+)\/(\d+)\))?\s+\[([\w.:-]+(?:,\s*[\w.:-]+)*)\](?=\s*(?:,|$))/g;
  for (const match of raw.slice(0, capacity.index).trim().matchAll(entries)) {
    const name = match[1]!;
    const quantity = Number(match[2]);
    const hasDurability = match[3] !== undefined;
    const cur = Number(match[3] ?? 0);
    const max = Number(match[4] ?? 0);
    if (!Number.isSafeInteger(quantity) || quantity < 1) continue;
    if (hasDurability && (!Number.isSafeInteger(max * quantity) || max === 0 || cur / max >= 0.35)) continue;

    const refs = match[5]!.split(/,\s*/);
    const slots = refs.length === 1
      ? [{ id: refs[0]!, count: quantity }]
      : refs.flatMap((ref) => {
          const split = /^(.+):([1-9]\d*)$/.exec(ref);
          return split === null ? [] : [{ id: split[1]!, count: Number(split[2]) }];
        });
    if (slots.length !== refs.length || slots.reduce((sum, slot) => sum + slot.count, 0) !== quantity) {
      continue;
    }

    const groups = hasDurability ? worn : bulk;
    const group = groups.get(name) ?? { slots: new Set<string>(), count: 0, remaining: 0, maximum: 0 };
    for (const slot of slots) {
      if (group.slots.has(slot.id)) continue;
      group.slots.add(slot.id);
      group.count += slot.count;
      group.remaining += cur * slot.count;
      group.maximum += max * slot.count;
    }
    groups.set(name, group);
  }

  const sections: string[] = [];
  for (const [label, groups] of [["multi-stack items", bulk], ["worn duplicates", worn]] as const) {
    const isWorn = label === "worn duplicates";
    const top = [...groups]
      .filter(([, item]) => isWorn ? item.count >= 2 : item.slots.size >= 2)
      .sort(([, a], [, b]) => b.slots.size - a.slots.size)
      .slice(0, 2)
      .map(([label, item]) => {
        const name = label.length > 48 ? `${label.slice(0, 47)}…` : label;
        const slots = `${item.slots.size} ${item.slots.size === 1 ? "slot" : "slots"}`;
        return isWorn
          ? `${name} x${item.count} (${slots}, combined ${item.remaining}/${item.maximum} durability)`
          : `${name} (${slots}, x${item.count})`;
      });
    if (top.length > 0) sections.push(`${label}: ${top.join(", ")}`);
  }
  return sections.length > 0 ? sections.join(" | ") : undefined;
}

function isFreshSlotFact(entry: ContextEntry): boolean {
  const origin = entry.metadata?.origin;
  return (entry.freshness === "current" || entry.freshness === "recent") &&
    entry.provenance === "source" && (origin === undefined || origin === "observed" || origin === "reported");
}

/**
 * Displays tagged JSON positions containing only finite x/y/z coordinates at
 * one decimal place and coalesces duplicate qualifier-free inventory stacks.
 * In other plain text, delimited decimals with at least three fractional digits
 * are rounded to two. `extractWorkspaceRuntimeFacts` uses the raw entries.
 */
function formatSnapshotValue(raw: string, slot?: StateSnapshotField): string {
  if (slot === "position" && raw.startsWith("json ")) {
    const braceStart = raw.indexOf("{");
    if (braceStart !== -1 && raw.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(raw.slice(braceStart));
        if (isRecord(parsed)) {
          const keys = Object.keys(parsed);
          if (
            keys.length === 3 &&
            typeof parsed.x === "number" &&
            Number.isFinite(parsed.x) &&
            typeof parsed.y === "number" &&
            Number.isFinite(parsed.y) &&
            typeof parsed.z === "number" &&
            Number.isFinite(parsed.z)
          ) {
            return `(${formatCoord(parsed.x)}, ${formatCoord(parsed.y)}, ${formatCoord(parsed.z)})`;
          }
        }
      } catch {
        // Keep raw value when JSON cannot be parsed.
      }
    }
  }
  if (raw.startsWith("{") || raw.startsWith("[") || raw.startsWith("json ")) {
    return truncateValue(raw);
  }
  const compact = slot === "inventory"
    ? compactInventorySummary(raw)
    : raw.replace(HIGH_PRECISION_DECIMAL, formatScalarFloat);
  return truncateValue(compact);
}

function matchesSelf(
  entry: ContextEntry,
  self: NonNullable<StateSnapshotDeclaration["selfSubject"]>,
): boolean {
  const identity = worldSubjectIdentity(entry);
  return identity?.kind === self.kind && identity.id === self.id;
}

function sharedObservedAtOf(timestamps: readonly (number | undefined)[]): number | undefined {
  const counts = new Map<number, number>();
  let bestTs: number | undefined;
  let bestCount = 0;
  for (const ts of timestamps) {
    if (ts === undefined) {
      continue;
    }
    const next = (counts.get(ts) ?? 0) + 1;
    counts.set(ts, next);
    if (next > bestCount || (next === bestCount && bestTs !== undefined && ts > bestTs)) {
      bestCount = next;
      bestTs = ts;
    }
  }
  return bestCount >= 2 ? bestTs : undefined;
}

function factLine(
  entry: ContextEntry,
  slot?: StateSnapshotField,
): string {
  const name =
    (slot === "food" ? "food meter" : slot) ??
    [worldSubject(entry), worldProperty(entry)]
      .filter((part): part is string => part !== undefined)
      .join(" · ");
  const raw = worldValue(entry);
  const value = formatSnapshotValue(raw, slot);
  const counts = slot === "inventory" && isFreshSlotFact(entry) ? parseAssetCounts(raw, "complete") : undefined;
  const empty = counts !== undefined && [...counts.values()].every((quantity) => quantity === 0)
    ? (entry.metadata?.origin === "reported" ? " (0 carried items reported)" : " (0 carried items)")
    : "";
  return `- ${name === "" ? "fact" : name}: ${value}${empty}`;
}

function fieldFact(
  facts: readonly ContextEntry[],
  slot: StateSnapshotField,
  property: string,
  self: StateSnapshotDeclaration["selfSubject"],
): ContextEntry | undefined {
  // An adapter may declare either the full `namespace:name` or the bare name.
  const exact = facts.filter((entry) => worldProperty(entry) === property);
  const candidates =
    exact.length > 0
      ? exact
      : facts.filter((entry) => {
          const name = worldProperty(entry);
          return name !== undefined && name.endsWith(`:${property}`);
        });
  if (candidates.length === 0) {
    return undefined;
  }
  if (self === undefined || WORLD_SCOPED_FIELDS.has(slot)) {
    return candidates[0];
  }
  // A declared self subject is authoritative: another subject's fact must not
  // be presented as the Agent's own state.
  return candidates.find((entry) => matchesSelf(entry, self));
}

function onlineLabel(online: boolean | undefined): string {
  return online === undefined ? "unknown" : online ? "online" : "offline";
}

function renderSnapshot(input: StateSnapshotInput, splitInventory: boolean) {
  const lines: string[] = [];
  const inventory: string[] = [];
  const timing: string[] = [];
  if (input.unavailable !== undefined) {
    lines.push(
      `- world facts: unavailable (${truncateValue(input.unavailable)})`,
    );
  }
  const declaration = input.declaration;
  const selectedFacts: Array<{ entry: ContextEntry; slot?: StateSnapshotField }> = [];
  if (declaration?.fields !== undefined) {
    for (const slot of STATE_SNAPSHOT_FIELDS) {
      const property = declaration.fields[slot];
      if (property === undefined) {
        continue;
      }
      const fact = fieldFact(
        input.facts,
        slot,
        property,
        declaration.selfSubject,
      );
      if (fact !== undefined) {
        selectedFacts.push({ entry: fact, slot });
      }
    }
  } else {
    for (const fact of input.facts.slice(0, MAX_FALLBACK_FACTS)) {
      selectedFacts.push({ entry: fact });
    }
  }
  const running = input.executions
    .filter((execution) => execution.status === "running")
    .sort((left, right) => right.startedAt - left.startedAt)
    .slice(0, MAX_RUNNING_EXECUTIONS);
  const nonRunning = input.executions
    .filter((execution) => execution.status !== "running")
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, MAX_NON_RUNNING_EXECUTIONS);
  const recent: Array<{ latest: StateSnapshotExecution; count: number }> = [];
  for (const execution of nonRunning) {
    const previous = recent.at(-1);
    if (previous?.latest.capability === execution.capability && previous.latest.status === execution.status) {
      previous.count += 1;
    } else {
      recent.push({ latest: execution, count: 1 });
    }
  }
  // The header supplies the observation time for lines without an explicit
  // observation or recording time. Count only the execution updates we render.
  const sharedObservedAt = sharedObservedAtOf([
    ...selectedFacts.map(({ entry }) => observedTimestamp(entry)),
    ...running.map(({ updatedAt }) => updatedAt),
    ...recent.map(({ latest }) => latest.updatedAt),
  ]);
  for (const item of selectedFacts) {
    const value = factLine(item.entry, item.slot);
    const sharedTime = sharedObservedAt !== undefined && observedTimestamp(item.entry) === sharedObservedAt;
    const time = sharedTime ? "" : ` (${observedLabel(item.entry)})`;
    const asset = splitInventory && (item.slot === "inventory" || item.slot === "dimension");
    if (asset) {
      inventory.push(value);
      timing.push(`${item.slot}${sharedTime ? " (snapshot time)" : time}`);
    } else {
      lines.push(value + time);
    }
    if (item.slot === "inventory" && isFreshSlotFact(item.entry)) {
      const structure = summarizeInventoryComposition(worldValue(item.entry));
      if (structure !== undefined) {
        const originNote = item.entry.metadata?.origin === "reported" ? " (reported)" : "";
        const line = `- inventory_structure: ${structure}${originNote}`;
        (asset ? inventory : lines).push(line);
      }
    }
  }

  for (const execution of running) {
    const time = execution.updatedAt === sharedObservedAt ? "" : `, observedAt ${execution.updatedAt}`;
    lines.push(
      `- running: ${execution.capability} (started ${execution.startedAt}${time})`,
    );
  }
  for (const { latest, count } of recent) {
    const time = `observedAt ${latest.updatedAt}`;
    const sharedTime = latest.updatedAt === sharedObservedAt;
    const suffix = count === 1
      ? (sharedTime ? "" : ` (${time})`)
      : ` x${count} (latest ${sharedTime ? "at snapshot time" : time})`;
    lines.push(`- last: ${latest.capability} ${latest.status}${suffix}`);
  }
  if (input.executionsUnavailable === true) {
    lines.push("- executions: unavailable");
  }

  if (timing.length > 0) lines.unshift(`- Asset observation times: ${timing.join(", ")}`);
  if (lines.length === 0) return { signal: undefined, inventorySignal: undefined };
  const headerTimestamp =
    sharedObservedAt === undefined ? "" : `; observedAt ${sharedObservedAt}`;
  const header = `Runtime state snapshot (facts only; online: ${onlineLabel(
    input.online,
  )}${headerTimestamp}).`;
  const markerTokens = estimator.estimateText(TRUNCATION_MARKER);
  // Each signal is independently bounded. A long pose or execution history
  // cannot change which inventory facts appear in the anchor.
  const boundedSummary = (facts: string[], heading?: string) => {
    const kept = heading === undefined ? [] : [heading];
    let used = estimator.estimateText(heading ?? "") + ENTRY_OVERHEAD_TOKENS + markerTokens;
    for (const line of facts) {
      const tokens = estimator.estimateText(line);
      if (used + tokens > STATE_SNAPSHOT_MAX_TOKENS) {
        kept.push(TRUNCATION_MARKER);
        break;
      }
      kept.push(line);
      used += tokens;
    }
    return kept.join("\n");
  };
  const signal: ContextSignal = {
    id: "session.state-snapshot",
    kind: "observation",
    summary: boundedSummary(lines, header),
    source: "world",
    createdAt: input.now,
  };
  const inventorySignal = inventory.length === 0 ? undefined : {
    ...signal,
    id: "session.state-inventory",
    summary: boundedSummary(inventory),
  };
  return { signal, inventorySignal };
}

export function createStateSnapshotSignal(input: StateSnapshotInput): ContextSignal | undefined {
  return renderSnapshot(input, false).signal;
}

export { createStateSnapshotSignal as buildStateSnapshotSignal };

export function buildStateSnapshotSignals(input: StateSnapshotInput): {
  readonly signal: ContextSignal | undefined;
  readonly inventorySignal: ContextSignal | undefined;
} {
  return renderSnapshot(input, true);
}

interface CachedSnapshotField {
  readonly entry: ContextEntry;
  readonly verifiedAt?: number;
  readonly observationId?: string;
  readonly recentAfterMs?: number;
  readonly maxAgeMs?: number;
}

interface StateSnapshotCacheReader {
  isWarm(): boolean;
  seed(facts: readonly ContextEntry[]): void;
  read(now: number, online: boolean | undefined): Promise<readonly ContextEntry[] | undefined>;
}

export interface StateSnapshotCache {
  readonly declaration: StateSnapshotDeclaration;
  ingest(batch: WorldObservationBatch, result: WorldIngestionResult, providerId: string): void;
}

// The runtime passes through the declaration object. Keep storage associated
// with a session-owned copy without adding fields to the adapter declaration.
const snapshotCaches = new WeakMap<StateSnapshotDeclaration, StateSnapshotCacheReader>();

/**
 * Creates a session-local declaration and caches at most one fact per slot.
 * Pass the returned declaration to the reader and feed the cache trusted
 * observations after ingestion in that session's world generation. Warm reads
 * project freshness and availability from retained evidence.
 */
export function createStateSnapshotCache(
  declaration: StateSnapshotDeclaration,
  options: {
    readonly freshnessPolicy?: WorldFreshnessPolicy;
    readonly offlineSince?: OfflineSinceResolver;
  } = {},
): StateSnapshotCache {
  const { selfSubject, fields } = declaration;
  const cachedDeclaration = {
    ...(selfSubject === undefined ? {} : { selfSubject: { ...selfSubject } }),
    ...(fields === undefined ? {} : { fields: { ...fields } }),
  };
  const slotsByName = new Map<string, { slot: StateSnapshotField; property: string }[]>();
  for (const slot of STATE_SNAPSHOT_FIELDS) {
    const property = cachedDeclaration.fields?.[slot];
    if (property === undefined) continue;
    const name = property.slice(property.indexOf(":") + 1);
    const matches = slotsByName.get(name) ?? [];
    matches.push({ slot, property });
    slotsByName.set(name, matches);
  }
  const slots = [...slotsByName.values()].flat();
  const facts = new Map<StateSnapshotField, CachedSnapshotField>();
  let warm = false;
  let offlineBoundary: number | undefined;
  let wasOffline = false;

  function retain(slot: StateSnapshotField, entry: ContextEntry, observationId?: string, sourceId?: string) {
    const verifiedAt = observedTimestamp(entry);
    const subject = worldSubjectIdentity(entry);
    const property = worldProperty(entry);
    const origin = metadataField(entry.metadata, "origin");
    const rule = options.freshnessPolicy?.rules.find((candidate) =>
      (candidate.property === undefined || worldPropertyKeyText(candidate.property) === property) &&
      (candidate.subjectKind === undefined || candidate.subjectKind === subject?.kind) &&
      (candidate.origin === undefined || candidate.origin === origin) &&
      (candidate.sourceId === undefined || candidate.sourceId === sourceId)
    );
    facts.set(slot, {
      entry,
      verifiedAt,
      observationId,
      recentAfterMs: rule?.recentAfterMs,
      maxAgeMs: rule?.maxAgeMs,
    });
  }

  if (fields !== undefined) {
    snapshotCaches.set(cachedDeclaration, {
      isWarm: () => warm,
      seed(entries) {
        if (warm) return;
        for (const { slot, property } of slots) {
          if (facts.has(slot)) continue;
          const entry = fieldFact(entries, slot, property, selfSubject);
          if (entry !== undefined) retain(slot, entry);
        }
        warm = true;
      },
      async read(now, online) {
        if (!warm && facts.size === 0) return undefined;
        const offline = online === false;
        if (offline && !wasOffline) offlineBoundary = Math.max(offlineBoundary ?? now, now);
        wasOffline = offline;
        const reportedBoundary = await options.offlineSince?.();
        if (reportedBoundary !== undefined) {
          offlineBoundary = Math.max(offlineBoundary ?? reportedBoundary, reportedBoundary);
        }
        return [...facts.values()].map(({ entry, verifiedAt, recentAfterMs, maxAgeMs }) => {
          if (entry.freshness !== "current" && entry.freshness !== "recent") return entry;
          const age = verifiedAt === undefined ? 0 : now - verifiedAt;
          const missedOffline = offline || (offlineBoundary !== undefined &&
            (verifiedAt === undefined || verifiedAt < offlineBoundary));
          if (missedOffline || (maxAgeMs !== undefined && age > maxAgeMs)) {
            return {
              ...entry,
              content: `${entry.title === undefined ? "" : `${entry.title}: `}stale; last known ${worldValue(entry)}`,
              freshness: "unknown",
              metadata: {
                ...entry.metadata,
                stateStatus: "stale",
                ...(verifiedAt === undefined ? {} : { lastVerifiedAt: verifiedAt }),
                reason: missedOffline ? "offline_gap" : "freshness_window_exceeded",
              },
            };
          }
          return recentAfterMs !== undefined && age > recentAfterMs && entry.freshness === "current"
            ? { ...entry, freshness: "recent" }
            : entry;
        });
      },
    });
  }

  return {
    declaration: cachedDeclaration,
    ingest(batch, result, providerId) {
      if (slots.length === 0) return;
      batch.observations.forEach((observation, index) => {
        if (result.results[index]?.status !== "accepted") return;
        const { subject, property, origin } = observation;
        if (origin !== "observed" && origin !== "reported") return;
        const candidates = slotsByName.get(property.name);
        if (candidates === undefined) return;
        const qualifiedProperty = worldPropertyKeyText(property);
        const subjectId = worldSubjectId(subject);
        const isSelf = selfSubject === undefined ||
          (subject.kind === selfSubject.kind && subjectId === selfSubject.id);

        const verifiedAt = observation.observedAt ?? observation.assertedAt ?? observation.recordedAt;
        const { observationId, evidenceRefs } = observation;
        for (const { slot, property: name } of candidates) {
          if ((name !== property.name && name !== qualifiedProperty) || (!isSelf && !WORLD_SCOPED_FIELDS.has(slot))) continue;
          const previous = facts.get(slot);
          if (observation.kind === "retraction") {
            if (previous !== undefined &&
                (previous.observationId === observation.targetObservationId ||
                  (previous.observationId === undefined && worldProperty(previous.entry) === qualifiedProperty &&
                    matchesSelf(previous.entry, { kind: subject.kind, id: subjectId })))) {
              facts.delete(slot);
            }
            continue;
          }
          if (previous?.verifiedAt !== undefined && previous.verifiedAt > verifiedAt &&
              (previous.observationId === undefined || previous.observationId !== observation.supersedesObservationId)) continue;
          const entry = worldStateEntryFromDomain({
            subject,
            property,
            ref: { providerId, resourceType: "world-assertion", resourceId: observationId },
            state: {
              status: "known",
              value: observation.value,
              origin,
              freshness: { status: "current", verifiedAt },
              confidence: observation.confidence ?? { kind: "unknown" },
              evidenceRefs,
              assertions: [],
            },
          }, observation.recordedAt);
          retain(slot, entry, observationId, observation.source.sourceId);
        }
      });
      warm ||= facts.size === slots.length;
    },
  };
}

export interface StateSnapshotReadInput {
  /** Committed resource view used when a warm cache is unavailable. */
  readonly service: ResourceService | undefined;
  /** Pass the cache's declaration to enable warm in-memory reads. */
  readonly declaration?: StateSnapshotDeclaration;
  readonly online?: () => boolean | undefined | Promise<boolean | undefined>;
  readonly executions: () => Promise<readonly StateSnapshotExecution[]>;
  readonly signal?: AbortSignal;
  readonly now: number;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function declaredFieldQuery(
  declaration: StateSnapshotDeclaration | undefined,
): string {
  const fields = declaration?.fields;
  if (fields === undefined) {
    return "";
  }
  const unique = new Set(
    STATE_SNAPSHOT_FIELDS.map((slot) => fields[slot]?.trim()).filter(
      (property): property is string =>
        property !== undefined && property.length > 0,
    ),
  );
  const query = [...unique].join(" ");
  return query.length <= MAX_SNAPSHOT_QUERY_CHARS ? query : "";
}

function hasMissingSelfField(
  facts: readonly ContextEntry[],
  fields: NonNullable<StateSnapshotDeclaration["fields"]>,
  self: NonNullable<StateSnapshotDeclaration["selfSubject"]>,
): boolean {
  return STATE_SNAPSHOT_FIELDS.some((slot) => {
    if (WORLD_SCOPED_FIELDS.has(slot)) {
      return false;
    }
    const property = fields[slot];
    return (
      property !== undefined &&
      property.trim().length > 0 &&
      fieldFact(facts, slot, property, self) === undefined
    );
  });
}

/**
 * Extracts position, fresh dimension and carried durability from declared slots.
 * Fresh inventory counts retain their observed or reported provenance.
 */
export function extractWorkspaceRuntimeFacts(
  facts: readonly ContextEntry[],
  declaration?: StateSnapshotDeclaration
): WorkspaceRuntimeFacts | undefined {
  const fields = declaration?.fields;
  if (fields === undefined) {
    return undefined;
  }
  const posProp = fields.position;
  const posFact =
    posProp === undefined
      ? undefined
      : fieldFact(facts, "position", posProp, declaration?.selfSubject);
  const currentPosition = posFact === undefined || posFact.metadata?.stateStatus === "stale"
    ? undefined
    : parsePosition3D(worldValue(posFact));

  const invProp = fields.inventory;
  const invFact =
    invProp === undefined
      ? undefined
      : fieldFact(facts, "inventory", invProp, declaration?.selfSubject);
  const inventory = invFact !== undefined && isFreshSlotFact(invFact) ? worldValue(invFact) : undefined;
  const origin = invFact?.metadata?.origin === "reported" ? "reported" : "observed";
  const assetCounts = inventory === undefined ? undefined : parseAssetCounts(inventory, "complete");
  const carriedDurability = inventory === undefined ? undefined : parseAssetDurability(inventory, "complete");
  const hasDurability = !!carriedDurability?.size;
  const partialCounts = inventory !== undefined && assetCounts === undefined ? parseAssetCounts(inventory, "partial") : undefined;
  const partialWear = inventory !== undefined && !hasDurability ? parseAssetDurability(inventory, "partial") : undefined;
  const hasPartialCounts = !!partialCounts?.size;
  const hasPartialWear = !!partialWear?.size;

  const dimProp = fields.dimension;
  const dimFact = dimProp === undefined ? undefined : fieldFact(facts, "dimension", dimProp, declaration?.selfSubject);
  const space = dimFact !== undefined && isFreshSlotFact(dimFact) ? worldValue(dimFact).trim() : "";
  const currentSpace = space.length > 0 && space.toLowerCase() !== "unknown" ? space : undefined;

  if (currentPosition === undefined && assetCounts === undefined && currentSpace === undefined &&
    !hasDurability && !hasPartialCounts && !hasPartialWear) {
    return undefined;
  }
  return {
    ...(currentPosition === undefined ? {} : { currentPosition }),
    ...(currentSpace === undefined ? {} : { currentSpace }),
    ...(hasDurability ? { carriedDurability } : {}),
    ...(assetCounts === undefined ? {} : origin === "reported" ? { reportedAssetCounts: assetCounts } : { assetCounts }),
    ...(hasPartialCounts ? { partialAssetCounts: partialCounts } : {}),
    ...(hasPartialWear ? { partialCarriedDurability: partialWear } : {}),
    ...(hasPartialCounts || hasPartialWear ? { carriedOrigin: origin } : {}),
  };
}

export interface StateSnapshotReadResult {
  readonly inventorySignal?: ContextSignal;
  readonly signal: ContextSignal | undefined;
  readonly runtimeFacts: WorkspaceRuntimeFacts | undefined;
}

/**
 * Reads one bounded snapshot and its derived read-only workspace runtime facts
 * under a shared world-state deadline.
 */
async function readSnapshot(
  input: StateSnapshotReadInput,
  splitInventory: boolean,
): Promise<StateSnapshotReadResult> {
  if (isAborted(input.signal)) {
    return { signal: undefined, runtimeFacts: undefined };
  }
  let facts: readonly ContextEntry[] = [];
  let unavailable: string | undefined;
  const cache = input.declaration === undefined ? undefined : snapshotCaches.get(input.declaration);
  if (!cache?.isWarm() && input.service !== undefined) {
    const timeout = AbortSignal.timeout(STATE_SNAPSHOT_TIMEOUT_MS);
    const signal =
      input.signal === undefined
        ? timeout
        : AbortSignal.any([input.signal, timeout]);
    const fields = input.declaration?.fields;
    const self = input.declaration?.selfSubject;
    const snapshotFields = fields === undefined ? undefined : STATE_SNAPSHOT_FIELDS.flatMap((slot) => {
      const property = fields[slot];
      if (property === undefined || property.trim().length === 0) {
        return [];
      }
      return [{
        property,
        ...(self === undefined || WORLD_SCOPED_FIELDS.has(slot) ? {} : { subject: self }),
      }];
    });
    try {
      const result = await input.service.query(
        {
          source: "worldState",
          query: declaredFieldQuery(input.declaration),
          limit: STATE_SNAPSHOT_QUERY_LIMIT,
        },
        input.service.createCallContext(signal),
        snapshotFields,
      );
      facts = result.entries;
      const selfQuery = self?.id.trim();
      if (
        result.truncated &&
        fields !== undefined &&
        self !== undefined &&
        selfQuery !== undefined &&
        selfQuery.length > 0 &&
        selfQuery.length <= MAX_SNAPSHOT_QUERY_CHARS &&
        !isAborted(signal) &&
        hasMissingSelfField(facts, fields, self)
      ) {
        const selfResult = await input.service
          .query(
            {
              source: "worldState",
              query: selfQuery,
              limit: STATE_SNAPSHOT_QUERY_LIMIT,
            },
            input.service.createCallContext(signal),
            snapshotFields?.filter((field) => field.subject !== undefined),
          )
          .catch(() => undefined);
        if (isAborted(input.signal)) {
          return { signal: undefined, runtimeFacts: undefined };
        }
        if (selfResult !== undefined) {
          const seen = new Set(facts.map((entry) => entry.id));
          facts = [
            ...facts,
            ...selfResult.entries.filter((entry) => !seen.has(entry.id)),
          ];
        }
      }
    } catch (error) {
      if (isAborted(input.signal)) {
        return { signal: undefined, runtimeFacts: undefined };
      }
      unavailable = errorMessage(error);
    }
    if (timeout.aborted && !isAborted(input.signal)) {
      unavailable = "state snapshot timed out";
    }
    if (unavailable === undefined && !isAborted(input.signal)) cache?.seed(facts);
  }
  if (isAborted(input.signal)) {
    return { signal: undefined, runtimeFacts: undefined };
  }

  let executions: readonly StateSnapshotExecution[] = [];
  let executionsUnavailable = false;
  try {
    executions = await input.executions();
  } catch {
    executionsUnavailable = true;
  }
  if (isAborted(input.signal)) {
    return { signal: undefined, runtimeFacts: undefined };
  }

  let online: boolean | undefined;
  if (input.online !== undefined) {
    try {
      online = await input.online();
    } catch {
      online = undefined;
    }
  }
  if (cache !== undefined && !isAborted(input.signal)) {
    try {
      facts = (await cache.read(input.now, online)) ?? facts;
    } catch (error) {
      facts = [];
      unavailable = errorMessage(error);
    }
  }
  if (isAborted(input.signal)) {
    return { signal: undefined, runtimeFacts: undefined };
  }

  const { signal, inventorySignal } = renderSnapshot({
    ...(input.declaration === undefined ? {} : { declaration: input.declaration }),
    facts,
    executions,
    online,
    ...(unavailable === undefined ? {} : { unavailable }),
    executionsUnavailable,
    now: input.now,
  }, splitInventory);
  return {
    signal,
    ...(inventorySignal === undefined ? {} : { inventorySignal }),
    runtimeFacts: extractWorkspaceRuntimeFacts(facts, input.declaration),
  };
}

export function readStateSnapshotWithFacts(input: StateSnapshotReadInput): Promise<StateSnapshotReadResult> {
  return readSnapshot(input, true);
}

/**
 * Reads one bounded snapshot for a Model Call. The world-state query is
 * deadline-bounded; execution and online reads are local and re-check
 * cancellation. A slow or failing provider never blocks the call: its absence
 * is reported as an availability fact.
 */
export async function readStateSnapshotSignal(
  input: StateSnapshotReadInput,
): Promise<ContextSignal | undefined> {
  return (await readSnapshot(input, false)).signal;
}

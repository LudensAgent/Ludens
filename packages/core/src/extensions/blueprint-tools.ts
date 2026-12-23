/**
 * `blueprint__plan` tool — game-agnostic 3D spatial target declaration and
 * read-only construction reconciliation.
 *
 * A blueprint is an Agent-authored target-state table mapping integer 3D cells
 * to an expected material label or `"empty"` (required-empty opening/clearance).
 * Reconciliation compares declared cells against supplied or stored observations
 * without guessing unobserved cells, creating action queues, or mutating world
 * state.
 */

import {
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES,
  L5_TOOL_MAX_RESPONSE_BYTES,
  assertResponseLimit,
  boundedMessage,
  boundedResponse,
  failureResult,
  isRecord,
} from "@ludensagent/core/extensions/l5-tool-support.ts";
import { validateToolArguments } from "@ludensagent/core/tools/validation.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

export const BLUEPRINT_TOOL_NAMES = {
  plan: "blueprint__plan",
  design: "blueprint__design",
} as const;

export const DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
export const MAX_BLUEPRINT_TOOL_RESPONSE_BYTES = L5_TOOL_MAX_RESPONSE_BYTES;

export const MAX_SPATIAL_BLUEPRINTS = 32;
/** Max inline cells for manual `blueprint__plan(operation:"define", cells:[...])`. */
export const MAX_BLUEPRINT_CELLS = 128;
/** Max cells supported by large blueprints (directory store, `blueprint__design`, regions). */
export const MAX_LARGE_BLUEPRINT_CELLS = 16_384;
const MAX_OBSERVED_CELLS = 256;
const DEFAULT_MAX_RECONCILE_ITEMS = 24;
const MAX_RECONCILE_ITEMS = 64;
const LARGE_BLUEPRINT_INLINE_THRESHOLD = 64;

class BlueprintInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlueprintInputError";
  }
}

class BlueprintCellRoleError extends BlueprintInputError {
  readonly stored: boolean;

  constructor(message: string, stored = false) {
    super(message);
    this.stored = stored;
  }
}

export function normalizeBlueprintSpaceId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "unknown") return undefined;
  if (trimmed.length > 120) throw new BlueprintInputError("spaceId exceeds max length 120");
  return trimmed;
}

export interface SpatialCellCoord {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SpatialBlueprintCell extends SpatialCellCoord {
  /** Expected material label, or `"empty"` for a required-empty opening/clearance. */
  readonly expect: string;
  readonly role?: "subgrade";
  /** Optional game-agnostic block/cell state properties (e.g. facing, half, axis). */
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
}

export interface SpatialPhaseProgressSnapshot {
  readonly phaseId: string;
  readonly title: string;
  readonly status: "completed" | "in_progress" | "pending" | "blocked_unobserved";
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly misplaced: number;
  readonly unobserved: number;
}

export interface SpatialMaterialProgress {
  readonly total: number;
  readonly matched: number;
  readonly remaining: number;
}

type ObservedCellStatus = "matched" | "missing" | "misplaced";

export interface SpatialBlueprintCompletionBaseline {
  readonly completedAt: number;
  /** Declared solid cells confirmed occupied at completion, keyed by coordinate. */
  readonly intactSolidKeys: readonly string[];
  readonly matchedSolidCount: number;
  readonly toleratedWrongMaterialCount: number;
  readonly toleratedOccupiedEmptyCount: number;
  /** True when captured from a substantially-built uncompleted blueprint (solids-only integrity). */
  readonly uncompletedBaseline?: true;
}

export interface SpatialBlueprintProgress {
  readonly blueprintId: string;
  readonly revision: number;
  readonly status: SpatialBlueprintLifecycleStatus;
  readonly statusReason?: string;
  readonly currentPhaseId?: string;
  readonly lastReconciledAt?: number;
  readonly totalCells: number;
  readonly matchedCells: number;
  readonly missingCells: number;
  readonly misplacedCells: number;
  readonly unobservedCells: number;
  /** Per-material counts over solid targets only. A match requires an observed placement. */
  readonly materialProgress?: Readonly<Record<string, SpatialMaterialProgress>>;
  /** Last reconciled outcomes by coordinate, used to update overlapping phases and layers. */
  readonly observedCellStatuses?: Readonly<Record<string, ObservedCellStatus>>;
  /** Misplaced coordinates last observed with a source that can transform in place. */
  readonly observedInPlaceTransforms?: Readonly<Record<string, true>>;
  readonly completionBaseline?: SpatialBlueprintCompletionBaseline;
  readonly phases?: readonly SpatialPhaseProgressSnapshot[];
  readonly updatedAt: number;
}

export interface SpatialBlueprintBounds {
  readonly min: SpatialCellCoord;
  readonly max: SpatialCellCoord;
}

export type SpatialBlueprintLifecycleStatus =
  | "planned"
  | "in_progress"
  | "paused"
  | "completed"
  | "abandoned";

const VALID_LIFECYCLE_STATUSES: ReadonlySet<string> = new Set([
  "planned",
  "in_progress",
  "paused",
  "completed",
  "abandoned",
]);

export interface SpatialConstructionPhase {
  readonly phaseId: string;
  readonly title: string;
  readonly goal?: string;
  readonly dependsOn?: readonly string[];
  readonly cells: readonly SpatialCellCoord[];
  readonly suggestedVantage?: SpatialCellCoord;
  readonly note?: string;
}

export interface SpatialConstructionRoute {
  readonly phases: readonly SpatialConstructionPhase[];
  readonly prerequisites?: readonly string[];
  readonly warnings?: readonly string[];
  readonly designedBy?: string;
}

export interface SpatialBlueprintRecord {
  readonly blueprintId: string;
  readonly spaceId?: string;
  readonly revision: number;
  readonly title: string;
  readonly note?: string;
  readonly status?: SpatialBlueprintLifecycleStatus;
  readonly statusReason?: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: Readonly<Record<string, number>>;
  readonly route?: SpatialConstructionRoute;
  readonly progress?: SpatialBlueprintProgress;
  readonly updatedAt: number;
}

export interface SpatialBlueprintStore {
  get(blueprintId: string): Promise<SpatialBlueprintRecord | null>;
  list(): Promise<readonly SpatialBlueprintRecord[]>;
  save(record: SpatialBlueprintRecord): Promise<void>;
  delete(blueprintId: string): Promise<boolean>;
  /** Optional incremental progress update, including completion and reopening. */
  saveProgress?(progress: SpatialBlueprintProgress): Promise<void>;
  getProgress?(blueprintId: string): Promise<SpatialBlueprintProgress | null>;
}

function isIntegrityStatusReason(reason?: string): boolean {
  return reason?.startsWith("Observed structural damage:") === true || reason?.startsWith("Observed clearance obstruction:") === true;
}

function hasCompletedBaseline(record: Pick<SpatialBlueprintRecord, "progress">): boolean {
  const baseline = record.progress?.completionBaseline;
  return baseline !== undefined && baseline.uncompletedBaseline !== true;
}

export function withBlueprintProgress(
  record: SpatialBlueprintRecord,
  progress: SpatialBlueprintProgress
): SpatialBlueprintRecord {
  const promote = progress.status === "completed" && record.status !== "completed" && record.status !== "abandoned";
  const reopen = record.status === "completed" && progress.status === "in_progress";
  const recordIntegrity =
    (record.status === undefined || record.status === "planned" || record.status === "in_progress") &&
    progress.status === "in_progress" &&
    isIntegrityStatusReason(progress.statusReason);
  return {
    ...record,
    progress,
    ...(promote ? {
      status: "completed",
      ...(isIntegrityStatusReason(record.statusReason) ? { statusReason: undefined } : {}),
      updatedAt: progress.updatedAt,
    } : {}),
    ...(reopen || recordIntegrity
      ? { status: "in_progress", statusReason: progress.statusReason, updatedAt: progress.updatedAt }
      : {}),
  };
}

export function createInMemorySpatialBlueprintStore(): SpatialBlueprintStore {
  const records = new Map<string, SpatialBlueprintRecord>();
  const progresses = new Map<string, SpatialBlueprintProgress>();
  return {
    async get(blueprintId) {
      const rec = records.get(blueprintId);
      if (rec === undefined) return null;
      const prog = progresses.get(blueprintId);
      return prog === undefined ? rec : { ...rec, progress: prog };
    },
    async list() {
      return [...records.values()]
        .map((rec) => {
          const prog = progresses.get(rec.blueprintId);
          return prog === undefined ? rec : { ...rec, progress: prog };
        })
        .sort((left, right) => left.blueprintId.localeCompare(right.blueprintId));
    },
    async save(record) {
      records.set(record.blueprintId, record);
      if (record.progress !== undefined) {
        progresses.set(record.blueprintId, record.progress);
      } else {
        progresses.delete(record.blueprintId);
      }
    },
    async delete(blueprintId) {
      progresses.delete(blueprintId);
      return records.delete(blueprintId);
    },
    async saveProgress(progress) {
      const existing = records.get(progress.blueprintId);
      if (
        existing !== undefined &&
        (existing.revision !== progress.revision ||
          (existing.status === "abandoned" && progress.status === "in_progress"))
      ) {
        return;
      }
      progresses.set(progress.blueprintId, progress);
      if (existing !== undefined) {
        records.set(progress.blueprintId, withBlueprintProgress(existing, progress));
      }
    },
    async getProgress(blueprintId) {
      return progresses.get(blueprintId) ?? records.get(blueprintId)?.progress ?? null;
    },
  };
}

export interface SpatialBlueprintObservedCell extends SpatialCellCoord {
  readonly status: string;
  readonly actual: string | null;
  readonly empty: boolean;
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
}

export interface BlueprintIntegrityAuditResult {
  readonly degraded: boolean;
  readonly baselineSolidCount: number;
  readonly breachedSolidCount: number;
  readonly integrityRatio: number;
  readonly breachedCells: readonly SpatialBlueprintCell[];
  readonly missingByMaterial: Readonly<Record<string, number>>;
  readonly obstructedEmptyCount?: number;
  readonly obstructedEmptyCells?: readonly (SpatialBlueprintCell & { readonly actual: string })[];
  readonly obstructedByMaterial?: Readonly<Record<string, number>>;
  readonly progress?: SpatialBlueprintProgress;
}

export interface BlueprintInPlaceTransformation {
  /** Observed source material labels that convert directly into `to` in place without clearing to empty first. */
  readonly from: readonly string[];
  /** Target blueprint `expect` label produced by the in-place transformation. */
  readonly to: string;
  /** Optional placeable source label from `from` used to fill an `"empty"` cell before transforming it into `to` in place. */
  readonly placeWhenEmpty?: string;
}

export interface BlueprintEquivalentMaterialGroup {
  /**
   * At least two distinct, trimmed, non-empty solid material labels.
   * Equivalent groups are disjoint. All groups exclude "empty" and in-place transformation targets.
   */
  readonly members: readonly string[];
  /**
   * Optional canonical material label used for placement and saved targets.
   */
  readonly placeWith?: string;
}

export interface BlueprintCropMaturityRule {
  readonly crop: string;
  readonly property?: string;
  readonly matureValue?: string | number | boolean;
  /** Canonical item label used to plant this crop on bare substrate. */
  readonly plantWith?: string;
  /** Optional subset of `substrateLabels` this crop can be planted on; omit when compatible with all declared substrates. */
  readonly substrates?: readonly string[];
}

export interface BlueprintCultivationRules {
  readonly substrateLabels: readonly string[];
  readonly crops: readonly BlueprintCropMaturityRule[];
}

export interface CompiledBlueprintCultivationRules {
  readonly substrateLabels: ReadonlySet<string>;
  readonly crops: ReadonlyMap<string, BlueprintCropMaturityRule>;
  readonly plantableItems: readonly string[];
  /** Plantable items filtered by each declared substrate label. */
  readonly plantableItemsBySubstrate: ReadonlyMap<string, readonly string[]>;
}

export interface SpatialActorPose {
  readonly actorPosition: SpatialCellCoord;
  readonly actorEyePosition?: SpatialCellCoord;
}

export type BlueprintPlacementFace = "up" | "down" | "north" | "south" | "east" | "west";

export interface BlueprintPlacementStateRules {
  /**
   * Returns only placement-controlled state properties for a blueprint cell,
   * dropping neighbor-derived or runtime properties so reconciliation never
   * false-triggers rework and `next_batch` emits clean copyable properties.
   */
  readonly filterPlacementProperties?: (
    expect: string,
    properties?: Readonly<Record<string, string | number | boolean>>,
  ) => Readonly<Record<string, string | number | boolean>> | undefined;
  /**
   * Returns the subset of support faces that can physically produce the cell's
   * target block and properties. Return undefined when all 6 faces are valid.
   */
  readonly allowedSupportFaces?: (
    cell: SpatialBlueprintCell,
  ) => readonly BlueprintPlacementFace[] | undefined;
  /**
   * Returns the anchor cell coordinate when this cell is automatically spawned
   * by placing another planned cell in the same blueprint (e.g. upper half of
   * a 2-block door or head half of a 2-block bed).
   */
  readonly autoSpawnAnchorOf?: (
    cell: SpatialBlueprintCell,
    plannedByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  ) => SpatialCellCoord | undefined;
}

export interface BlueprintToolsOptions {
  readonly store: SpatialBlueprintStore;
  readonly resolveSpaceId?: () => string | undefined | Promise<string | undefined>;
  /** Optional live actor position and eye height used when callers omit both pose arguments. */
  readonly resolveActorPose?: () => SpatialActorPose | undefined | Promise<SpatialActorPose | undefined>;
  /** Expose local definition when a designer is unavailable. Defaults to true. */
  readonly allowManualDefine?: boolean;
  readonly sessionId?: string;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
  /** Occupied labels that do not provide solid support or occlude sightlines. */
  readonly nonSupportingLabels?: readonly string[];
  /** Fluid labels used for integrity checks, placement hints, and exclusion from apron grading. */
  readonly fluidLabels?: readonly string[];
  readonly inPlaceTransformations?: readonly BlueprintInPlaceTransformation[];
  readonly equivalentMaterialGroups?: readonly BlueprintEquivalentMaterialGroup[];
  readonly cultivationRules?: BlueprintCultivationRules;
  /** Additional observed material labels accepted for cells with role "subgrade". */
  readonly subgradeMaterialGroup?: BlueprintEquivalentMaterialGroup;
  /** Trimmed occupied labels that satisfy clearance targets while retaining their physical occupancy. */
  readonly toleratedEmptyLabels?: readonly string[];
  /** Optional domain-supplied placement orientation & state reconciliation rules. */
  readonly placementStateRules?: BlueprintPlacementStateRules;
  /** Horizontal half-width of the actor's hitbox in cell units. Defaults to 0.3. */
  readonly actorHorizontalRadius?: number;
  /** Receives the latest records after blueprint or progress changes. */
  readonly onChanged?: (records: readonly SpatialBlueprintRecord[]) => void;
  /**
   * Reads observed cells within blueprint bounds and nearby support. Reconcile
   * and next_batch can overlay non-empty spot observations on this evidence.
   * Explicit regions and explicit empty observation lists bypass this read.
   */
  readonly readObservedRegion?: (
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ) => Promise<readonly SpatialBlueprintObservedCell[]>;
}

/** Indexes the adapter's substrate labels, crop maturity rules, and planting items. */
export function compileBlueprintCultivationRules(
  rules?: BlueprintCultivationRules,
): CompiledBlueprintCultivationRules | undefined {
  if (rules === undefined) return undefined;
  if (!isRecord(rules)) throw new BlueprintInputError("cultivationRules must be an object");
  if (!Array.isArray(rules.substrateLabels) || rules.substrateLabels.length === 0) {
    throw new BlueprintInputError("cultivationRules.substrateLabels must be a non-empty array");
  }
  const substrateLabels = new Set<string>();
  for (const [index, label] of rules.substrateLabels.entries()) {
    if (typeof label !== "string" || label.length === 0 || label.trim() !== label || label === "empty" ||
      substrateLabels.has(label)) {
      throw new BlueprintInputError(
        `cultivationRules.substrateLabels[${index}] must be a unique non-empty trimmed label other than "empty"`,
      );
    }
    substrateLabels.add(label);
  }
  if (!Array.isArray(rules.crops)) throw new BlueprintInputError("cultivationRules.crops must be an array");
  const crops = new Map<string, BlueprintCropMaturityRule>();
  const plantableItems = new Set<string>();
  const plantablesBySubstrateSets = new Map<string, Set<string>>(
    [...substrateLabels].map((label) => [label, new Set<string>()]),
  );
  for (const [index, rule] of rules.crops.entries()) {
    const path = `cultivationRules.crops[${index}]`;
    if (!isRecord(rule)) throw new BlueprintInputError(`${path} must be an object`);
    const { crop, property, matureValue, plantWith, substrates } = rule;
    if (typeof crop !== "string" || crop.length === 0 || crop.trim() !== crop || crop === "empty" || crops.has(crop)) {
      throw new BlueprintInputError(`${path}.crop must be a unique non-empty trimmed label other than "empty"`);
    }
    let validSubstrates: readonly string[] | undefined;
    if (substrates !== undefined) {
      if (!Array.isArray(substrates) || substrates.length === 0) {
        throw new BlueprintInputError(`${path}.substrates must be a non-empty array of declared substrateLabels`);
      }
      const seenSubstrates = new Set<string>();
      for (const [sIndex, sub] of substrates.entries()) {
        if (typeof sub !== "string" || !substrateLabels.has(sub) || seenSubstrates.has(sub)) {
          throw new BlueprintInputError(
            `${path}.substrates[${sIndex}] must be a unique label declared in cultivationRules.substrateLabels`,
          );
        }
        seenSubstrates.add(sub);
      }
      validSubstrates = Object.freeze([...seenSubstrates]);
    }
    if (plantWith !== undefined) {
      if (typeof plantWith !== "string" || plantWith.length === 0 || plantWith.trim() !== plantWith || plantWith === "empty") {
        throw new BlueprintInputError(`${path}.plantWith must be a non-empty trimmed label other than "empty"`);
      }
      plantableItems.add(plantWith);
      for (const sub of validSubstrates ?? substrateLabels) {
        plantablesBySubstrateSets.get(sub)!.add(plantWith);
      }
    }
    const compiledCrop: BlueprintCropMaturityRule = {
      crop,
      ...(plantWith === undefined ? {} : { plantWith }),
      ...(validSubstrates === undefined ? {} : { substrates: validSubstrates }),
    };
    if (property === undefined && matureValue === undefined) {
      crops.set(crop, compiledCrop);
      continue;
    }
    if (typeof property !== "string" || property.length === 0 || property.trim() !== property) {
      throw new BlueprintInputError(`${path}.property must be a non-empty trimmed string when a maturity rule is declared`);
    }
    if (!(typeof matureValue === "boolean" || (typeof matureValue === "number" && Number.isFinite(matureValue)) ||
      (typeof matureValue === "string" && matureValue.length > 0 && matureValue.trim() === matureValue))) {
      throw new BlueprintInputError(`${path}.matureValue must be a boolean, finite number, or non-empty trimmed string`);
    }
    crops.set(crop, { ...compiledCrop, property, matureValue });
  }
  const plantableItemsBySubstrate = new Map<string, readonly string[]>(
    [...plantablesBySubstrateSets.entries()].map(([sub, items]) => [sub, Object.freeze([...items])]),
  );
  return { substrateLabels, crops, plantableItems: Object.freeze([...plantableItems]), plantableItemsBySubstrate };
}

/** Validates domain declarations and indexes the observed sources by target label. */
export function compileBlueprintInPlaceTransformations(transformations?: readonly BlueprintInPlaceTransformation[]) {
  return compileBlueprintTransformationRules(transformations).inPlaceTransformations;
}

function compileBlueprintTransformationRules(transformations?: readonly BlueprintInPlaceTransformation[]) {
  const inPlaceTransformations = new Map<string, Set<string>>();
  const emptyPlacementByTarget = new Map<string, string>();
  if (transformations !== undefined && !Array.isArray(transformations)) {
    throw new BlueprintInputError("inPlaceTransformations must be an array");
  }
  for (const [index, transformation] of (transformations ?? []).entries()) {
    const path = `inPlaceTransformations[${index}]`;
    if (!isRecord(transformation)) {
      throw new BlueprintInputError(`${path} must be an object`);
    }
    const to = typeof transformation.to === "string" ? transformation.to.trim() : "";
    if (to === "" || to === "empty") {
      throw new BlueprintInputError(`${path}.to must be a non-empty material label other than "empty"`);
    }
    if (!Array.isArray(transformation.from) || transformation.from.length === 0) {
      throw new BlueprintInputError(`${path}.from must be a non-empty array`);
    }
    const { placeWhenEmpty } = transformation;
    const sources = inPlaceTransformations.get(to) ?? new Set<string>();
    let hasPlacementSource = false;
    for (const [sourceIndex, label] of transformation.from.entries()) {
      const from = typeof label === "string" ? label.trim() : "";
      if (from === "" || from === "empty" || from === to) {
        throw new BlueprintInputError(
          `${path}.from[${sourceIndex}] must be a non-empty material label other than "empty" or the target label`
        );
      }
      sources.add(from);
      if (from === placeWhenEmpty) hasPlacementSource = true;
    }
    if (placeWhenEmpty !== undefined) {
      if (typeof placeWhenEmpty !== "string" || !hasPlacementSource) {
        throw new BlueprintInputError(`${path}.placeWhenEmpty must be a non-empty trimmed label in from`);
      }
      emptyPlacementByTarget.set(to, placeWhenEmpty);
    }
    inPlaceTransformations.set(to, sources);
  }
  return { inPlaceTransformations, emptyPlacementByTarget };
}

/** Validates domain declarations and indexes equivalent labels by member. */
export function compileBlueprintEquivalentMaterials(
  groups?: readonly BlueprintEquivalentMaterialGroup[],
  inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, ReadonlySet<string>> {
  return compileBlueprintEquivalentMaterialRules(groups, inPlaceTransformations).equivalentMaterials;
}

export function compileBlueprintEquivalentMaterialRules(
  groups?: readonly BlueprintEquivalentMaterialGroup[],
  inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const equivalentMaterials = new Map<string, ReadonlySet<string>>();
  const equivalentPlaceWithByTarget = new Map<string, string>();
  if (groups !== undefined && !Array.isArray(groups)) {
    throw new BlueprintInputError("equivalentMaterialGroups must be an array");
  }
  for (const [index, group] of (groups ?? []).entries()) {
    const { members, placeWith } = readBlueprintMaterialGroup(
      group, `equivalentMaterialGroups[${index}]`, inPlaceTransformations,
    );
    for (const [memberIndex, member] of [...members].entries()) {
      if (equivalentMaterials.has(member)) {
        throw new BlueprintInputError(
          `equivalentMaterialGroups[${index}].members[${memberIndex}] duplicates equivalent material "${member}"`,
        );
      }
      equivalentMaterials.set(member, members);
      if (placeWith !== undefined) equivalentPlaceWithByTarget.set(member, placeWith);
    }
  }
  return { equivalentMaterials, equivalentPlaceWithByTarget };
}

function readBlueprintMaterialGroup(
  group: unknown,
  path: string,
  inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  if (!isRecord(group)) throw new BlueprintInputError(`${path} must be an object`);
  if (!Array.isArray(group.members) || group.members.length < 2) {
    throw new BlueprintInputError(`${path}.members must be an array of at least two labels`);
  }
  const members = new Set<string>();
  for (const [index, member] of group.members.entries()) {
    const memberPath = `${path}.members[${index}]`;
    if (typeof member !== "string" || member.length === 0 || member.trim() !== member || member === "empty") {
      throw new BlueprintInputError(`${memberPath} must be a non-empty trimmed label other than "empty"`);
    }
    if (members.has(member)) throw new BlueprintInputError(`${memberPath} duplicates material "${member}"`);
    if (inPlaceTransformations?.has(member)) {
      throw new BlueprintInputError(`${memberPath} cannot include inPlaceTransformations target "${member}"`);
    }
    members.add(member);
  }
  const { placeWith } = group;
  if (placeWith !== undefined && (typeof placeWith !== "string" || !members.has(placeWith))) {
    throw new BlueprintInputError(`${path}.placeWith must be a non-empty trimmed label in members`);
  }
  return { members, placeWith };
}

export function compileBlueprintSubgradeMaterialRules(
  group?: BlueprintEquivalentMaterialGroup,
  inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>,
  equivalentPlaceWithByTarget?: ReadonlyMap<string, string>,
): {
  readonly subgradeMaterials: ReadonlySet<string>;
  readonly defaultPlaceWith?: string;
  readonly acceptedPlaceableMaterials: readonly string[];
} | undefined {
  if (group === undefined) return undefined;
  const { members, placeWith } = readBlueprintMaterialGroup(group, "subgradeMaterialGroup", inPlaceTransformations);
  const acceptedPlaceableMaterials = [...new Set([...members].map(
    (member) => equivalentPlaceWithByTarget?.get(member) ?? member,
  ))].slice(0, 8);
  return {
    subgradeMaterials: members,
    ...(placeWith === undefined ? {} : {
      defaultPlaceWith: equivalentPlaceWithByTarget?.get(placeWith) ?? placeWith,
    }),
    acceptedPlaceableMaterials,
  };
}

function matchesSolidBlueprintCell(
  { expect, role }: SpatialBlueprintCell,
  actual: string,
  equivalentMaterials?: ReadonlyMap<string, ReadonlySet<string>>,
  subgradeMaterials?: ReadonlySet<string>,
): boolean {
  return actual === expect || equivalentMaterials?.get(expect)?.has(actual) === true ||
    (role === "subgrade" && subgradeMaterials?.has(actual) === true);
}

function filterControlledCellProperties(
  expect: string,
  properties: Readonly<Record<string, string | number | boolean>> | undefined,
  placementStateRules?: BlueprintPlacementStateRules,
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (properties === undefined) return undefined;
  const filtered = placementStateRules?.filterPlacementProperties !== undefined
    ? placementStateRules.filterPlacementProperties(expect, properties)
    : properties;
  if (filtered === undefined) return undefined;
  return Object.keys(filtered).length === 0 ? undefined : filtered;
}

function propertyScalarMatches(
  expected: string | number | boolean,
  actual: string | number | boolean | undefined,
): boolean {
  if (actual === undefined) return false;
  if (actual === expected) return true;
  if (typeof expected === "boolean" || typeof actual === "boolean") {
    return String(actual) === String(expected);
  }
  return false;
}

function matchBlueprintCellPlacementState(
  target: SpatialBlueprintCell,
  obs: SpatialBlueprintObservedCell,
  placementStateRules?: BlueprintPlacementStateRules,
):
  | { readonly matched: true }
  | {
      readonly matched: false;
      readonly expectedProperties: Readonly<Record<string, string | number | boolean>>;
      readonly actualProperties: Readonly<Record<string, string | number | boolean>>;
    } {
  const expectedProperties = filterControlledCellProperties(
    target.expect,
    target.properties,
    placementStateRules,
  );
  if (expectedProperties === undefined) return { matched: true };
  // Historical spatial memory reads may omit block state properties; avoid
  // fabricating wrong_state mismatches without live property evidence.
  if (obs.properties === undefined) return { matched: true };
  let mismatch = false;
  const actualProperties: Record<string, string | number | boolean> = {};
  for (const [key, expectedVal] of Object.entries(expectedProperties)) {
    const actualVal = obs.properties[key];
    if (actualVal !== undefined) actualProperties[key] = actualVal;
    if (!propertyScalarMatches(expectedVal, actualVal)) mismatch = true;
  }
  return mismatch ? { matched: false, expectedProperties, actualProperties } : { matched: true };
}

function resolveAllowedFacesForCell(
  cell: SpatialBlueprintCell,
  placementStateRules?: BlueprintPlacementStateRules,
): ReadonlySet<BlueprintPlacementFace> | undefined {
  const faces = placementStateRules?.allowedSupportFaces?.(cell);
  return faces !== undefined && faces.length > 0 ? new Set(faces) : undefined;
}

function isObservedFluidOccupyingNonFluidTarget(
  target: SpatialBlueprintCell,
  obs: SpatialBlueprintObservedCell,
  fluidLabels?: ReadonlySet<string>,
): boolean {
  return (
    fluidLabels !== undefined &&
    target.expect !== "empty" &&
    !fluidLabels.has(target.expect) &&
    !obs.empty &&
    obs.actual !== null &&
    fluidLabels.has(obs.actual)
  );
}

function isNonSourceObservedFluid(
  target: SpatialBlueprintCell,
  obs: SpatialBlueprintObservedCell,
  fluidLabels?: ReadonlySet<string>,
): boolean {
  if (
    fluidLabels === undefined ||
    !fluidLabels.has(target.expect) ||
    obs.empty ||
    obs.actual !== target.expect
  ) {
    return false;
  }
  const rawLevel = obs.properties?.level;
  if (rawLevel === undefined) return false;
  const numericLevel = typeof rawLevel === "number" ? rawLevel : Number(rawLevel);
  return Number.isFinite(numericLevel) && numericLevel !== 0;
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function canTransformInPlace(
  transformations: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  actual: string | null | undefined,
  expect: string,
): boolean {
  return actual != null && transformations?.get(expect)?.has(actual) === true;
}

export function matchesBlueprintSpaceEvidence(
  record: Pick<SpatialBlueprintRecord, "cells">,
  observations: readonly SpatialBlueprintObservedCell[],
  options?: {
    readonly inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly equivalentMaterials?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly subgradeMaterials?: ReadonlySet<string>;
  },
): boolean {
  const solids = record.cells.filter((cell) => cell.expect !== "empty");
  if (solids.length === 0) return false;
  const observed = new Map(observations
    .filter((cell) => cell.status === "observed")
    .map((cell) => [cellKey(cell.x, cell.y, cell.z), cell] as const));
  let observedSolids = 0;
  let matchedSolids = 0;
  for (const target of solids) {
    const cell = observed.get(cellKey(target.x, target.y, target.z));
    if (cell === undefined) continue;
    observedSolids++;
    const { actual, empty } = cell;
    if (!empty && actual !== null && (
      matchesSolidBlueprintCell(target, actual, options?.equivalentMaterials, options?.subgradeMaterials) ||
      canTransformInPlace(options?.inPlaceTransformations, actual, target.expect)
    )) matchedSolids++;
  }
  return observedSolids > 0 && matchedSolids >= 1 && matchedSolids >= Math.ceil(observedSolids * 0.25);
}

function isBaselineBreach(
  evidence: Pick<SpatialBlueprintProgress, "observedCellStatuses" | "observedInPlaceTransforms">,
  key: string,
): boolean {
  const status = evidence.observedCellStatuses?.[key];
  return status === "missing" || (status === "misplaced" && evidence.observedInPlaceTransforms?.[key] === true);
}

function readNonEmptyString(
  value: unknown,
  label: string,
  maxLength: number
): string {
  if (typeof value !== "string") {
    throw new BlueprintInputError(`${label} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new BlueprintInputError(`${label} must be 1..${maxLength} characters`);
  }
  return trimmed;
}

function readIntegerCoord(value: unknown, label: string): SpatialCellCoord {
  if (!isRecord(value)) {
    throw new BlueprintInputError(`${label} must be an object with integer x, y, z`);
  }
  const { x, y, z } = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof z !== "number" ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(z)
  ) {
    throw new BlueprintInputError(`${label} coordinates x, y, z must be integers`);
  }
  return { x, y, z };
}

function readFinitePoint(value: unknown, label: string): SpatialCellCoord {
  if (!isRecord(value)) {
    throw new BlueprintInputError(`${label} must be an object with finite x, y, z`);
  }
  const { x, y, z } = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof z !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new BlueprintInputError(`${label} coordinates x, y, z must be finite numbers`);
  }
  return { x, y, z };
}

function readOptionalCellProperties(
  value: unknown,
  label: string
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new BlueprintInputError(`${label} must be an object`);
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return undefined;
  if (entries.length > 16) {
    throw new BlueprintInputError(`${label} must not exceed 16 properties`);
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of entries) {
    const key = readNonEmptyString(k, `${label} key`, 40);
    if (
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "string" && v.length <= 64)
    ) {
      out[key] = v;
    } else {
      throw new BlueprintInputError(
        `${label}.${key} must be a string, finite number, or boolean`
      );
    }
  }
  return out;
}

export function readBlueprintCellRole(
  value: unknown, expect: string, label: string, source: "input" | "storage" = "input",
): SpatialBlueprintCell["role"] {
  if (value === undefined) return undefined;
  if (value !== "subgrade") {
    throw new BlueprintCellRoleError(`${label} must be "subgrade" when provided`, source === "storage");
  }
  if (expect === "empty") {
    throw new BlueprintCellRoleError(`${label} cannot be used with expect "empty"`, source === "storage");
  }
  return value;
}

export function parseSpatialBlueprintCells(
  value: unknown,
  maxCells = MAX_BLUEPRINT_CELLS
): readonly SpatialBlueprintCell[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BlueprintInputError("cells must be a non-empty array");
  }
  if (value.length > maxCells) {
    throw new BlueprintInputError(
      `cells must not exceed ${maxCells} entries`
    );
  }
  const seen = new Set<string>();
  const cells: SpatialBlueprintCell[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    const coord = readIntegerCoord(entry, `cells[${index}]`);
    const rec = entry as Record<string, unknown>;
    const expect = readNonEmptyString(rec.expect, `cells[${index}].expect`, 80);
    const role = readBlueprintCellRole(rec.role, expect, `cells[${index}].role`);
    const properties = readOptionalCellProperties(
      rec.properties,
      `cells[${index}].properties`
    );
    const key = cellKey(coord.x, coord.y, coord.z);
    if (seen.has(key)) {
      throw new BlueprintInputError(
        `cells[${index}] duplicates coordinate (${key}); each cell may appear once`
      );
    }
    seen.add(key);
    cells.push({
      x: coord.x,
      y: coord.y,
      z: coord.z,
      expect,
      ...(role === undefined ? {} : { role }),
      ...(properties === undefined ? {} : { properties }),
    });
  }
  return cells;
}

export function buildBlueprintMetadata(
  cells: readonly SpatialBlueprintCell[]
): {
  readonly bounds: SpatialBlueprintBounds;
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: Readonly<Record<string, number>>;
} {
  let minX = cells[0]!.x;
  let minY = cells[0]!.y;
  let minZ = cells[0]!.z;
  let maxX = minX;
  let maxY = minY;
  let maxZ = minZ;
  let solidCount = 0;
  let emptyCount = 0;
  const counts = new Map<string, number>();
  for (const cell of cells) {
    if (cell.x < minX) minX = cell.x;
    if (cell.y < minY) minY = cell.y;
    if (cell.z < minZ) minZ = cell.z;
    if (cell.x > maxX) maxX = cell.x;
    if (cell.y > maxY) maxY = cell.y;
    if (cell.z > maxZ) maxZ = cell.z;
    if (cell.expect === "empty") {
      emptyCount += 1;
    } else {
      solidCount += 1;
    }
    counts.set(cell.expect, (counts.get(cell.expect) ?? 0) + 1);
  }
  return {
    bounds: {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    },
    solidCount,
    emptyCount,
    countsByExpect: Object.fromEntries(counts),
  };
}

const MAX_ROUTE_PHASES = 24;

export function parseSpatialConstructionRoute(
  raw: unknown,
  validCellKeys?: ReadonlySet<string>,
  label = "route"
): SpatialConstructionRoute {
  if (!isRecord(raw)) {
    throw new BlueprintInputError(`${label} must be an object`);
  }
  if (!Array.isArray(raw.phases) || raw.phases.length === 0) {
    throw new BlueprintInputError(`${label}.phases must be a non-empty array`);
  }
  if (raw.phases.length > MAX_ROUTE_PHASES) {
    throw new BlueprintInputError(
      `${label}.phases must not exceed ${MAX_ROUTE_PHASES} entries`
    );
  }
  const seenIds = new Set<string>();
  const phases: SpatialConstructionPhase[] = [];
  for (let i = 0; i < raw.phases.length; i += 1) {
    const entry = raw.phases[i];
    if (!isRecord(entry)) {
      throw new BlueprintInputError(`${label}.phases[${i}] must be an object`);
    }
    const phaseId = readNonEmptyString(
      entry.phaseId,
      `${label}.phases[${i}].phaseId`,
      64
    );
    if (seenIds.has(phaseId)) {
      throw new BlueprintInputError(
        `${label}.phases[${i}] duplicates phaseId "${phaseId}"`
      );
    }
    seenIds.add(phaseId);
    const title = readNonEmptyString(
      entry.title,
      `${label}.phases[${i}].title`,
      120
    );
    const goal =
      entry.goal === undefined
        ? undefined
        : readNonEmptyString(entry.goal, `${label}.phases[${i}].goal`, 300);
    const note =
      entry.note === undefined
        ? undefined
        : readNonEmptyString(entry.note, `${label}.phases[${i}].note`, 500);
    let dependsOn: string[] | undefined;
    if (entry.dependsOn !== undefined) {
      if (!Array.isArray(entry.dependsOn) || entry.dependsOn.length > MAX_ROUTE_PHASES) {
        throw new BlueprintInputError(
          `${label}.phases[${i}].dependsOn must be an array of up to ${MAX_ROUTE_PHASES} phaseIds`
        );
      }
      dependsOn = entry.dependsOn.map((dep, depIdx) =>
        readNonEmptyString(dep, `${label}.phases[${i}].dependsOn[${depIdx}]`, 64)
      );
    }
    if (!Array.isArray(entry.cells) || entry.cells.length === 0) {
      throw new BlueprintInputError(
        `${label}.phases[${i}].cells must be a non-empty array`
      );
    }
    if (entry.cells.length > MAX_LARGE_BLUEPRINT_CELLS) {
      throw new BlueprintInputError(
        `${label}.phases[${i}].cells exceeds max ${MAX_LARGE_BLUEPRINT_CELLS}`
      );
    }
    const phaseCellSeen = new Set<string>();
    const phaseCells: SpatialCellCoord[] = [];
    for (let c = 0; c < entry.cells.length; c += 1) {
      const coord = readIntegerCoord(
        entry.cells[c],
        `${label}.phases[${i}].cells[${c}]`
      );
      const key = cellKey(coord.x, coord.y, coord.z);
      if (validCellKeys !== undefined && !validCellKeys.has(key)) {
        throw new BlueprintInputError(
          `${label}.phases[${i}].cells[${c}] (${key}) does not exist in blueprint cells[]`
        );
      }
      if (phaseCellSeen.has(key)) continue;
      phaseCellSeen.add(key);
      phaseCells.push(coord);
    }
    const suggestedVantage =
      entry.suggestedVantage === undefined
        ? undefined
        : readIntegerCoord(
            entry.suggestedVantage,
            `${label}.phases[${i}].suggestedVantage`
          );
    phases.push({
      phaseId,
      title,
      ...(goal === undefined ? {} : { goal }),
      ...(dependsOn === undefined || dependsOn.length === 0
        ? {}
        : { dependsOn }),
      cells: phaseCells,
      ...(suggestedVantage === undefined ? {} : { suggestedVantage }),
      ...(note === undefined ? {} : { note }),
    });
  }

  // Validate DAG: every dependsOn target must exist and no cycles may occur.
  const depsById = new Map<string, readonly string[]>();
  for (const phase of phases) {
    for (const dep of phase.dependsOn ?? []) {
      if (!seenIds.has(dep)) {
        throw new BlueprintInputError(
          `${label}.phases "${phase.phaseId}" dependsOn unknown phase "${dep}"`
        );
      }
      if (dep === phase.phaseId) {
        throw new BlueprintInputError(
          `${label}.phases "${phase.phaseId}" cannot depend on itself`
        );
      }
    }
    depsById.set(phase.phaseId, phase.dependsOn ?? []);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new BlueprintInputError(
        `${label}.phases contains a dependency cycle involving "${id}"`
      );
    }
    visiting.add(id);
    for (const dep of depsById.get(id) ?? []) {
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const phase of phases) visit(phase.phaseId);

  const readStringList = (
    value: unknown,
    field: string,
    maxLen: number
  ): readonly string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 24) {
      throw new BlueprintInputError(`${field} must be an array of up to 24 strings`);
    }
    const out = value
      .map((item, idx) => readNonEmptyString(item, `${field}[${idx}]`, maxLen));
    return out.length === 0 ? undefined : out;
  };
  const prerequisites = readStringList(
    raw.prerequisites,
    `${label}.prerequisites`,
    200
  );
  const warnings = readStringList(raw.warnings, `${label}.warnings`, 300);
  const designedBy =
    raw.designedBy === undefined
      ? undefined
      : readNonEmptyString(raw.designedBy, `${label}.designedBy`, 120);

  return {
    phases,
    ...(prerequisites === undefined ? {} : { prerequisites }),
    ...(warnings === undefined ? {} : { warnings }),
    ...(designedBy === undefined ? {} : { designedBy }),
  };
}

export interface SummarizeObservedSiteOptions {
  /** Adapter labels for occupied cells that cannot support a foundation. */
  readonly nonSupportingLabels?: readonly string[];
  /** Surface labels that take precedence over clearable cover. */
  readonly fluidLabels?: readonly string[];
}

type DesignColumnSurface = SpatialCellCoord & (
  | { readonly kind: "solid"; readonly mat: string }
  | { readonly kind: "fluid"; readonly mat: string }
  | { readonly kind: "open_pit" }
);

/** Factual terrain and support observations for a design site and its perimeter. */
export function summarizeObservedSiteForDesign(
  bounds: SpatialBlueprintBounds,
  observedCells: readonly SpatialBlueprintObservedCell[],
  options?: SummarizeObservedSiteOptions
): string {
  const { min, max } = bounds;
  const spanX = max.x - min.x + 1;
  const spanZ = max.z - min.z + 1;
  const totalVolume = spanX * spanZ * (max.y - min.y + 1);
  const nonSupporting = new Set(options?.nonSupportingLabels ?? []);
  const fluids = new Set(options?.fluidLabels ?? []);
  const isCover = (mat: string) => nonSupporting.has(mat) && !fluids.has(mat);
  const footprint = new Map<string, Map<number, SpatialBlueprintObservedCell>>();
  const apron = new Map<string, Map<number, SpatialBlueprintObservedCell>>();
  const materials = new Map<string, { count: number; samples: string[] }>();
  let observedCount = 0;
  let staleCount = 0;
  let emptyCount = 0;
  for (const cell of observedCells) {
    const { x, y, z } = cell;
    if (x < min.x - 2 || x > max.x + 2 || z < min.z - 2 || z > max.z + 2 || y < min.y - 3) continue;
    const inFootprint = x >= min.x && x <= max.x && z >= min.z && z <= max.z;
    if (y > (inFootprint ? max.y : max.y + 1)) continue;
    const inVolume = inFootprint && y >= min.y;
    if (cell.status !== "observed") {
      if (inVolume && cell.status === "stale") staleCount += 1;
      continue;
    }
    const columns = inFootprint ? footprint : apron;
    const key = `${x},${z}`;
    const column = columns.get(key) ?? new Map<number, SpatialBlueprintObservedCell>();
    column.set(y, cell);
    columns.set(key, column);
    if (!inVolume) continue;
    observedCount += 1;
    if (cell.empty) {
      emptyCount += 1;
    } else if (cell.actual !== null) {
      const material = materials.get(cell.actual) ?? { count: 0, samples: [] };
      material.count += 1;
      if (material.samples.length < 6) material.samples.push(`(${x},${y},${z})`);
      materials.set(cell.actual, material);
    }
  }

  const readSurface = (
    column: ReadonlyMap<number, SpatialBlueprintObservedCell>
  ): DesignColumnSurface | undefined => {
    let lowestEmpty: SpatialBlueprintObservedCell | undefined;
    let hasSurfaceMaterial = false;
    for (const cell of [...column.values()].sort((a, b) => b.y - a.y)) {
      if (cell.empty) {
        lowestEmpty = cell;
      } else if (cell.actual !== null && !isCover(cell.actual)) {
        hasSurfaceMaterial = true;
        const above = column.get(cell.y + 1);
        if (!above || above.empty || (above.actual !== null && isCover(above.actual))) {
          const kind = fluids.has(cell.actual) ? "fluid" : "solid";
          return { x: cell.x, y: cell.y, z: cell.z, kind, mat: cell.actual };
        }
      }
    }
    if (!hasSurfaceMaterial && lowestEmpty) {
      return { x: lowestEmpty.x, y: lowestEmpty.y, z: lowestEmpty.z, kind: "open_pit" };
    }
    return undefined;
  };

  const surfaces = new Map<string, DesignColumnSurface>();
  const columnTops = new Map<number, Array<{ x: number; z: number; mat: string }>>();
  const fluidTops = new Map<string, { mat: string; y: number; cols: DesignColumnSurface[] }>();
  for (const [key, column] of footprint) {
    const surface = readSurface(column);
    if (!surface) continue;
    surfaces.set(key, surface);
    if (surface.kind === "solid") {
      const level = columnTops.get(surface.y) ?? [];
      level.push(surface);
      columnTops.set(surface.y, level);
    } else if (surface.kind === "fluid" && surface.y >= min.y) {
      const { mat, y } = surface;
      const groupKey = `${y}:${mat}`;
      const group = fluidTops.get(groupKey) ?? { mat, y, cols: [] };
      group.cols.push(surface);
      fluidTops.set(groupKey, group);
    }
  }

  const lines: string[] = [
    `Observed ${observedCount}/${totalVolume} cells (${observedCount - emptyCount} non-empty, ${emptyCount} empty${staleCount > 0 ? `, ${staleCount} stale` : ""}).`,
  ];
  const rankedMaterials = [...materials].sort((a, b) => b[1].count - a[1].count);
  if (rankedMaterials.length > 0) {
    const topMats = rankedMaterials.slice(0, 10).map(([mat, { count }]) => `${mat}:${count}`);
    lines.push(`Observed materials: ${topMats.join(", ")}`);
    const cover = rankedMaterials.filter(([mat]) => isCover(mat));
    if (cover.length > 0) {
      const labels = cover.slice(0, 8).map(([mat, { count, samples }]) =>
        `${mat}:${count}@${samples.slice(0, 3).join(",")}`
      );
      if (cover.length > labels.length) labels.push(`+${cover.length - labels.length} more labels`);
      lines.push(`Clearable cover / non-supporting cells: ${labels.join(" | ")}`);
    }
  }
  const span = (cols: readonly Pick<SpatialCellCoord, "x" | "z">[]) => {
    let minX = cols[0]!.x;
    let maxX = minX;
    let minZ = cols[0]!.z;
    let maxZ = minZ;
    for (const col of cols) {
      if (col.x < minX) minX = col.x;
      if (col.x > maxX) maxX = col.x;
      if (col.z < minZ) minZ = col.z;
      if (col.z > maxZ) maxZ = col.z;
    }
    return `spanning x=${minX}..${maxX} z=${minZ}..${maxZ}`;
  };
  const coordinates = (entries: DesignColumnSurface[], limit: number, includeMaterial = true) => {
    const samples = entries.sort((a, b) => a.z - b.z || a.x - b.x).slice(0, limit).map(cell =>
      cell.kind === "open_pit"
        ? `(${cell.x},<${cell.y},${cell.z}:open_pit)`
        : `(${cell.x},${cell.y},${cell.z}${includeMaterial ? `:${cell.mat}` : ""})`
    );
    return samples.join(", ") + (entries.length > limit ? `,+${entries.length - limit} more` : "");
  };
  if (fluidTops.size > 0) {
    const groups = [...fluidTops.values()]
      .sort((a, b) => b.cols.length - a.cols.length || b.y - a.y || a.mat.localeCompare(b.mat))
      .map(({ mat, y, cols }) =>
        `${mat} y=${y}: ${cols.length} ${cols.length === 1 ? "col" : "cols"} ${span(cols)} at ${coordinates(cols, 8, false)}`
      );
    lines.push(`Observed fluid surfaces: ${groups.join(" | ")}`);
  }
  const levels = [...columnTops.entries()].sort((a, b) => b[0] - a[0]).slice(0, 6);
  if (levels.length > 0) {
    lines.push("Observed exposed top surfaces by elevation y:");
    for (const [y, cols] of levels) {
      const mats = new Map<string, number>();
      for (const col of cols) {
        mats.set(col.mat, (mats.get(col.mat) ?? 0) + 1);
      }
      const dominant = [...mats.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([m, c]) => `${m}:${c}`)
        .join(",");
      lines.push(`  y=${y}: ${cols.length} cols ${span(cols)} (${dominant})`);
    }
  }
  const minorityCoords = [...materials]
    .filter(([mat, { count }]) => count <= 20 && !nonSupporting.has(mat) && !fluids.has(mat))
    .sort((a, b) => a[1].count - b[1].count)
    .slice(0, 24)
    .map(([mat, { count, samples }]) =>
      `${mat}@${samples.join(",")}${count > samples.length ? `,+${count - samples.length}` : ""}`
    );
  if (minorityCoords.length > 0) {
    lines.push(`Notable local cells: ${minorityCoords.join(" | ")}`);
  }

  const modalGroundY = [...columnTops]
    .sort(([yA, colsA], [yB, colsB]) => colsB.length - colsA.length || yA - yB)[0]?.[0];
  if (modalGroundY !== undefined) {
    // Air observed only above ground leaves support unresolved in both the pit list and the heightmap.
    for (const [key, surface] of surfaces) {
      if (surface.kind === "open_pit" && surface.y > modalGroundY) surfaces.delete(key);
    }
    const pits = [...surfaces.values()].filter(cell =>
      cell.kind === "open_pit" || (cell.kind === "solid" && cell.y < modalGroundY)
    );
    const mounds = [...surfaces.values()].filter(cell => cell.kind === "solid" && cell.y > modalGroundY);
    if (pits.length > 0) {
      lines.push(`Depressions / pits below ground y=${modalGroundY} (${pits.length} col(s)): ${coordinates(pits, 24)}`);
    }
    if (mounds.length > 0) {
      lines.push(`Elevated mounds / structures above y=${modalGroundY} (${mounds.length} col(s)): ${coordinates(mounds, 16)}`);
    }
  }
  if (apron.size > 0) {
    const apronPits: DesignColumnSurface[] = [];
    let minApronY = Infinity;
    let maxApronY = -Infinity;
    let measured = 0;
    for (const column of apron.values()) {
      const surface = readSurface(column);
      if (!surface) continue;
      if (surface.kind !== "open_pit") {
        minApronY = Math.min(minApronY, surface.y);
        maxApronY = Math.max(maxApronY, surface.y);
        measured += 1;
      }
      if (modalGroundY === undefined) continue;
      const drop = surface.kind === "open_pit"
        ? column.get(modalGroundY)?.empty && column.get(modalGroundY - 1)?.empty
        : surface.y <= modalGroundY - 2;
      if (drop) apronPits.push(surface);
    }
    const prefix = "Observed perimeter apron (1..2 cells outside siteBounds): ";
    if (apronPits.length && modalGroundY !== undefined) {
      lines.push(`${prefix}${apronPits.length} adjacent pit/drop col(s) below y=${modalGroundY - 1} at ${coordinates(apronPits, 16)}`);
    } else if (measured > 0) {
      const unresolved = apron.size - measured;
      lines.push(`${prefix}${apron.size} cols at y=${minApronY}..${maxApronY}${unresolved ? ` (${unresolved} with unresolved support)` : ""}`);
    } else {
      lines.push(`${prefix}${apron.size} cols with no observed supporting surface`);
    }
  }

  if (spanX * spanZ <= 1024) {
    const fluidLegend = fluids.size > 0 ? " y~fluid," : "";
    lines.push(`Top-surface heightmap (rows z=${min.z}..${max.z}, cols x=${min.x}..${max.x}; y:mat,${fluidLegend} pit<lowest observed empty y, ~ if support unresolved, ? if unobserved):`);
    for (let z = min.z; z <= max.z; z += 1) {
      const row: string[] = [];
      for (let x = min.x; x <= max.x; x += 1) {
        const key = `${x},${z}`;
        const surface = surfaces.get(key);
        if (!surface) row.push(footprint.has(key) ? "~" : "?");
        else if (surface.kind === "open_pit") row.push(`pit<${surface.y}`);
        else row.push(`${surface.y}${surface.kind === "fluid" ? "~" : ":"}${surface.mat.slice(0, 4)}`);
      }
      lines.push(`  z=${z}: ${row.join(" ")}`);
    }
  }
  return lines.join("\n");
}

function parseBlueprintProgress(raw: unknown, label: string): SpatialBlueprintProgress {
  const isCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const isTimestamp = (value: unknown) => typeof value === "number" && Number.isFinite(value);
  if (!isRecord(raw) || typeof raw.blueprintId !== "string" || !isCount(raw.revision) || raw.revision === 0 ||
    typeof raw.status !== "string" || !VALID_LIFECYCLE_STATUSES.has(raw.status) ||
    !isTimestamp(raw.updatedAt) || (raw.lastReconciledAt !== undefined && !isTimestamp(raw.lastReconciledAt)) ||
    ![raw.totalCells, raw.matchedCells, raw.missingCells, raw.misplacedCells, raw.unobservedCells].every(isCount)) {
    throw new Error(`${label} is invalid`);
  }
  if (raw.statusReason !== undefined) readNonEmptyString(raw.statusReason, `${label}.statusReason`, 300);
  if (raw.currentPhaseId !== undefined) readNonEmptyString(raw.currentPhaseId, `${label}.currentPhaseId`, 64);
  if (raw.observedCellStatuses !== undefined && (!isRecord(raw.observedCellStatuses) ||
    !Object.values(raw.observedCellStatuses).every((status) => status === "matched" || status === "missing" || status === "misplaced"))) {
    throw new Error(`${label}.observedCellStatuses is invalid`);
  }
  const statuses = raw.observedCellStatuses;
  if (raw.observedInPlaceTransforms !== undefined && (!isRecord(raw.observedInPlaceTransforms) ||
    !isRecord(statuses) || !Object.entries(raw.observedInPlaceTransforms).every(([key, value]) =>
      value === true && statuses[key] === "misplaced"))) {
    throw new Error(`${label}.observedInPlaceTransforms is invalid`);
  }
  if (raw.materialProgress !== undefined && (!isRecord(raw.materialProgress) ||
    !Object.values(raw.materialProgress).every((value) =>
      isRecord(value) && [value.total, value.matched, value.remaining].every(isCount)))) {
    throw new Error(`${label}.materialProgress is invalid`);
  }
  if (raw.phases !== undefined && (!Array.isArray(raw.phases) || !raw.phases.every((phase: unknown) =>
    isRecord(phase) && typeof phase.phaseId === "string" && typeof phase.title === "string" &&
    (phase.status === "completed" || phase.status === "in_progress" ||
      phase.status === "pending" || phase.status === "blocked_unobserved") &&
    [phase.total, phase.matched, phase.missing, phase.misplaced, phase.unobserved].every(isCount)))) {
    throw new Error(`${label}.phases is invalid`);
  }
  const baseline = raw.completionBaseline;
  if (baseline !== undefined && (!isRecord(baseline) || !isTimestamp(baseline.completedAt) ||
    !Array.isArray(baseline.intactSolidKeys) || baseline.intactSolidKeys.length > MAX_LARGE_BLUEPRINT_CELLS ||
    !baseline.intactSolidKeys.every((key: unknown) => typeof key === "string" && /^-?\d+,-?\d+,-?\d+$/.test(key)) ||
    ![baseline.matchedSolidCount, baseline.toleratedWrongMaterialCount, baseline.toleratedOccupiedEmptyCount].every(isCount) ||
    (baseline.uncompletedBaseline !== undefined && baseline.uncompletedBaseline !== true))) {
    throw new Error(`${label}.completionBaseline is invalid`);
  }
  return raw as unknown as SpatialBlueprintProgress;
}

/**
 * Strictly validates an untrusted persisted blueprint record at the storage
 * boundary so corrupt files fail closed rather than silently overwriting data.
 */
export function parseSpatialBlueprintRecord(
  raw: unknown,
  label = "blueprint"
): SpatialBlueprintRecord {
  try {
    if (!isRecord(raw)) {
      throw new Error(`${label} must be an object`);
    }
    const blueprintId = readNonEmptyString(
      raw.blueprintId,
      `${label}.blueprintId`,
      80
    );
    const title = readNonEmptyString(raw.title, `${label}.title`, 160);
    if (raw.spaceId !== undefined && typeof raw.spaceId !== "string") {
      throw new Error(`${label}.spaceId must be a string`);
    }
    const spaceId = normalizeBlueprintSpaceId(raw.spaceId);
    const note =
      raw.note === undefined
        ? undefined
        : readNonEmptyString(raw.note, `${label}.note`, 500);
    const status =
      raw.status === undefined
        ? undefined
        : typeof raw.status === "string" && VALID_LIFECYCLE_STATUSES.has(raw.status)
          ? (raw.status as SpatialBlueprintLifecycleStatus)
          : (() => {
              throw new Error(`${label}.status is invalid`);
            })();
    const statusReason =
      raw.statusReason === undefined
        ? undefined
        : readNonEmptyString(raw.statusReason, `${label}.statusReason`, 300);
    if (
      typeof raw.revision !== "number" ||
      !Number.isInteger(raw.revision) ||
      raw.revision < 1
    ) {
      throw new Error(`${label}.revision must be a positive integer`);
    }
    if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
      throw new Error(`${label}.updatedAt must be a finite timestamp`);
    }
    const cells = parseSpatialBlueprintCells(raw.cells, MAX_LARGE_BLUEPRINT_CELLS);
    const validKeys = new Set(cells.map((c) => cellKey(c.x, c.y, c.z)));
    const route =
      raw.route === undefined
        ? undefined
        : parseSpatialConstructionRoute(raw.route, validKeys, `${label}.route`);
    const derived = buildBlueprintMetadata(cells);
    const progress = raw.progress === undefined ? undefined : parseBlueprintProgress(raw.progress, `${label}.progress`);
    return {
      blueprintId,
      revision: raw.revision,
      title,
      ...(spaceId === undefined ? {} : { spaceId }),
      ...(note === undefined ? {} : { note }),
      ...(status === undefined ? {} : { status }),
      ...(statusReason === undefined ? {} : { statusReason }),
      bounds: derived.bounds,
      cells,
      solidCount: derived.solidCount,
      emptyCount: derived.emptyCount,
      countsByExpect: derived.countsByExpect,
      ...(route === undefined ? {} : { route }),
      ...(progress === undefined ? {} : { progress }),
      updatedAt: raw.updatedAt,
    };
  } catch (error) {
    // Storage corruption must stay distinct from invalid planning arguments.
    if (error instanceof BlueprintCellRoleError) throw new BlueprintCellRoleError(error.message, true);
    if (error instanceof BlueprintInputError) {
      throw new Error(error.message);
    }
    throw error;
  }
}

function readObservedCells(
  value: unknown,
  emptyLabels: ReadonlySet<string>
): Map<string, SpatialBlueprintObservedCell> {
  if (!Array.isArray(value)) {
    throw new BlueprintInputError("observed must be an array");
  }
  if (value.length > MAX_OBSERVED_CELLS) {
    throw new BlueprintInputError(
      `observed must not exceed ${MAX_OBSERVED_CELLS} entries`
    );
  }
  const map = new Map<string, SpatialBlueprintObservedCell>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isRecord(entry)) {
      throw new BlueprintInputError(`observed[${index}] must be an object`);
    }
    // Support either flat `{ x, y, z, actual|label|block }` or `{ position: { x, y, z }, actual|label|block }`.
    const coord =
      entry.position !== undefined
        ? readIntegerCoord(entry.position, `observed[${index}].position`)
        : readIntegerCoord(entry, `observed[${index}]`);
    const status =
      typeof entry.status === "string" && entry.status.trim().length > 0
        ? entry.status.trim()
        : "observed";
    const rawActual =
      entry.actual !== undefined
        ? entry.actual
        : entry.label !== undefined
          ? entry.label
          : entry.block;
    let actual: string | null = null;
    if (rawActual === null || rawActual === undefined) {
      actual = null;
    } else if (typeof rawActual === "string") {
      actual = rawActual.trim().length === 0 ? null : rawActual.trim();
    } else {
      throw new BlueprintInputError(
        `observed[${index}].actual must be a string or null`
      );
    }
    const empty =
      entry.empty === true ||
      (actual !== null && emptyLabels.has(actual));
    const key = cellKey(coord.x, coord.y, coord.z);
    const existing = map.get(key);
    // When concatenating overlapping observation windows from multiple vantages,
    // never let a non-observed (occluded/not_loaded) entry overwrite a direct observation.
    if (existing !== undefined && existing.status === "observed" && status !== "observed") {
      continue;
    }
    const properties = entry.properties;
    if (properties !== undefined && !isRecord(properties)) {
      throw new BlueprintInputError(`observed[${index}].properties must be an object`);
    }
    const propertyEntries = properties === undefined ? undefined : Object.entries(properties).map(([name, value]) => {
      if (typeof value !== "string" && typeof value !== "boolean" &&
        !(typeof value === "number" && Number.isFinite(value))) {
        throw new BlueprintInputError(`observed[${index}].properties.${name} must be a string, finite number, or boolean`);
      }
      return [name, value] as const;
    });
    map.set(key, {
      x: coord.x,
      y: coord.y,
      z: coord.z,
      status,
      actual,
      empty,
      ...(propertyEntries === undefined ? {} : { properties: Object.fromEntries(propertyEntries) }),
    });
  }
  return map;
}

function readOptionalReachLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0.5 ||
    value > 64
  ) {
    throw new BlueprintInputError("reachLimit must be a number between 0.5 and 64");
  }
  return value;
}

function readOptionalMaxItems(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_RECONCILE_ITEMS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_RECONCILE_ITEMS
  ) {
    throw new BlueprintInputError(
      `maxItems must be an integer between 1 and ${MAX_RECONCILE_ITEMS}`
    );
  }
  return value;
}

function summarizeBlueprint(
  record: SpatialBlueprintRecord,
  acceptedSubgradeMaterials?: readonly string[],
): Record<string, unknown> {
  const subgradeCells = acceptedSubgradeMaterials !== undefined && acceptedSubgradeMaterials.length > 0
    ? record.cells.filter(({ role }) => role === "subgrade").length
    : 0;
  return {
    blueprintId: record.blueprintId,
    revision: record.revision,
    status: record.status ?? "planned",
    ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
    title: record.title,
    ...(record.note === undefined ? {} : { note: record.note }),
    bounds: record.bounds,
    totalCells: record.cells.length,
    solidCount: record.solidCount,
    emptyCount: record.emptyCount,
    countsByExpect: record.countsByExpect,
    ...(subgradeCells > 0
      ? { subgradeCells, subgradeAcceptedMaterials: acceptedSubgradeMaterials }
      : {}),
    ...(record.route === undefined
      ? {}
      : {
          routePhases: record.route.phases.map((phase) => ({
            phaseId: phase.phaseId,
            title: phase.title,
            cellCount: phase.cells.length,
            ...(phase.dependsOn === undefined || phase.dependsOn.length === 0
              ? {}
              : { dependsOn: phase.dependsOn }),
            ...(phase.suggestedVantage === undefined
              ? {}
              : { suggestedVantage: phase.suggestedVantage }),
          })),
          ...(record.route.prerequisites === undefined
            ? {}
            : { prerequisites: record.route.prerequisites }),
          ...(record.route.warnings === undefined
            ? {}
            : { warnings: record.route.warnings }),
        }),
    updatedAt: record.updatedAt,
  };
}

function pointDistance(left: SpatialCellCoord, right: SpatialCellCoord): number {
  return Math.hypot(right.x - left.x, right.y - left.y, right.z - left.z);
}

function computeDistance(actor: SpatialCellCoord, cell: SpatialCellCoord): number {
  return Math.round(pointDistance(actor, { x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }) * 100) / 100;
}

function expandShapeToCells(raw: unknown): readonly SpatialBlueprintCell[] {
  if (!isRecord(raw)) {
    throw new BlueprintInputError("shape must be an object");
  }
  const kind = raw.kind;
  const material = readNonEmptyString(raw.material, "shape.material", 80);
  if (material === "empty") {
    throw new BlueprintInputError("shape.material must be a solid material label, not \"empty\"");
  }
  if (kind === "hollow_frame") {
    const origin = readIntegerCoord(raw.origin, "shape.origin");
    const plane = raw.plane;
    if (plane !== "xy" && plane !== "zy" && plane !== "xz") {
      throw new BlueprintInputError("shape.plane must be one of \"xy\", \"zy\", \"xz\"");
    }
    const interiorWidth = raw.interiorWidth;
    const interiorHeight = raw.interiorHeight;
    if (
      typeof interiorWidth !== "number" ||
      !Number.isInteger(interiorWidth) ||
      interiorWidth < 1 ||
      interiorWidth > 21
    ) {
      throw new BlueprintInputError("shape.interiorWidth must be an integer between 1 and 21");
    }
    if (
      typeof interiorHeight !== "number" ||
      !Number.isInteger(interiorHeight) ||
      interiorHeight < 1 ||
      interiorHeight > 21
    ) {
      throw new BlueprintInputError("shape.interiorHeight must be an integer between 1 and 21");
    }
    const omitCorners = raw.omitCorners === true;
    const includeInteriorEmpty = raw.includeInteriorEmpty !== false;
    const outerW = interiorWidth + 2;
    const outerH = interiorHeight + 2;
    const cells: SpatialBlueprintCell[] = [];
    for (let u = 0; u < outerW; u += 1) {
      for (let v = 0; v < outerH; v += 1) {
        const onU = u === 0 || u === outerW - 1;
        const onV = v === 0 || v === outerH - 1;
        const isCorner = onU && onV;
        if (isCorner && omitCorners) {
          continue;
        }
        const isBorder = onU || onV;
        if (!isBorder && !includeInteriorEmpty) {
          continue;
        }
        const coord: SpatialCellCoord =
          plane === "xy"
            ? { x: origin.x + u, y: origin.y + v, z: origin.z }
            : plane === "zy"
              ? { x: origin.x, y: origin.y + v, z: origin.z + u }
              : { x: origin.x + u, y: origin.y, z: origin.z + v };
        cells.push({
          ...coord,
          expect: isBorder ? material : "empty",
        });
      }
    }
    if (cells.length > MAX_BLUEPRINT_CELLS) {
      throw new BlueprintInputError(
        `shape expands to ${cells.length} cells, exceeding max ${MAX_BLUEPRINT_CELLS}`
      );
    }
    return cells;
  }
  if (kind === "box") {
    const min = readIntegerCoord(raw.min, "shape.min");
    const max = readIntegerCoord(raw.max, "shape.max");
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new BlueprintInputError("shape.min must be <= shape.max on every axis");
    }
    const volume =
      (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
    if (volume > MAX_BLUEPRINT_CELLS) {
      throw new BlueprintInputError(
        `shape box volume ${volume} exceeds max ${MAX_BLUEPRINT_CELLS}`
      );
    }
    const hollow = raw.hollow === true;
    const includeInteriorEmpty = raw.includeInteriorEmpty !== false;
    const cells: SpatialBlueprintCell[] = [];
    for (let x = min.x; x <= max.x; x += 1) {
      for (let y = min.y; y <= max.y; y += 1) {
        for (let z = min.z; z <= max.z; z += 1) {
          const onShell =
            x === min.x ||
            x === max.x ||
            y === min.y ||
            y === max.y ||
            z === min.z ||
            z === max.z;
          if (hollow && !onShell) {
            if (includeInteriorEmpty) {
              cells.push({ x, y, z, expect: "empty" });
            }
            continue;
          }
          cells.push({ x, y, z, expect: material });
        }
      }
    }
    return cells;
  }
  throw new BlueprintInputError("shape.kind must be \"hollow_frame\" or \"box\"");
}

function readObservedRegion(
  value: unknown,
  emptyLabels: ReadonlySet<string>
): Map<string, SpatialBlueprintObservedCell> {
  if (!isRecord(value)) {
    throw new BlueprintInputError("observedRegion must be an object");
  }
  const min = readIntegerCoord(value.min, "observedRegion.min");
  const max = readIntegerCoord(value.max, "observedRegion.max");
  if (min.x > max.x || min.y > max.y || min.z > max.z) {
    throw new BlueprintInputError(
      "observedRegion.min must be <= observedRegion.max on every axis"
    );
  }
  const volume =
    (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
  if (volume > MAX_OBSERVED_CELLS) {
    throw new BlueprintInputError(
      `observedRegion volume ${volume} exceeds max ${MAX_OBSERVED_CELLS}`
    );
  }
  const map = new Map<string, SpatialBlueprintObservedCell>();
  for (let x = min.x; x <= max.x; x += 1) {
    for (let y = min.y; y <= max.y; y += 1) {
      for (let z = min.z; z <= max.z; z += 1) {
        map.set(cellKey(x, y, z), {
          x,
          y,
          z,
          status: "observed",
          actual: null,
          empty: true,
        });
      }
    }
  }
  if (value.occludedCells !== undefined) {
    if (!Array.isArray(value.occludedCells)) {
      throw new BlueprintInputError("observedRegion.occludedCells must be an array");
    }
    if (value.occludedCells.length > MAX_OBSERVED_CELLS) {
      throw new BlueprintInputError(
        `observedRegion.occludedCells length ${value.occludedCells.length} exceeds max ${MAX_OBSERVED_CELLS}`
      );
    }
    for (let i = 0; i < value.occludedCells.length; i += 1) {
      const coord = readIntegerCoord(
        value.occludedCells[i],
        `observedRegion.occludedCells[${i}]`
      );
      map.set(cellKey(coord.x, coord.y, coord.z), {
        ...coord,
        status: "occluded",
        actual: null,
        empty: false,
      });
    }
  }
  if (value.solidCells !== undefined) {
    const solids = readObservedCells(value.solidCells, emptyLabels);
    for (const [key, entry] of solids.entries()) {
      map.set(key, entry);
    }
  }
  return map;
}

// The dispatcher validates its JSON Schema subset inline. The model can share
// named coordinate/observation types and read a single type for related fields.
function planParameters(compact: boolean, allowManualDefine: boolean): Record<string, unknown> {
  type Schema = Record<string, unknown>;
  const compactExecution = compact && !allowManualDefine;
  const integer = { type: "integer" };
  const number = { type: "number" };
  const string = { type: "string" };
  const boolean = { type: "boolean" };
  const array = (items: Schema) => ({ type: "array", items });
  const strings = array(string);
  const reference = (pointer: string, schema: Schema) => compact ? { $ref: pointer } : schema;
  const stringList = compactExecution ? strings : reference("#/$defs/strings", strings);
  const object = (fields: Record<string, Schema>, required: string[], open = false) => {
    const properties: Record<string, Schema> = {};
    const patternProperties: Record<string, Schema> = {};
    for (const [names, schema] of Object.entries(fields)) {
      if (compact && names.includes("|")) {
        patternProperties[`^(${names})$`] = schema;
      } else {
        for (const name of names.split("|")) properties[name] = schema;
      }
    }
    const grouped = Object.keys(patternProperties).length > 0;
    return {
      type: "object",
      properties,
      ...(grouped ? { patternProperties } : {}),
      ...(required.length ? { required } : {}),
      ...(open || compact ? {} : { additionalProperties: false }),
    };
  };
  const point = (type: Schema) => object(
    compactExecution ? { "x|y|z": type } : { x: type, y: type, z: type },
    ["x", "y", "z"]
  );
  const cell = point(integer);
  const xyz = reference("#/$defs/xyz", cell);
  const position = point(number);
  const observed = array(object({
    "x|y|z": integer,
    position: xyz,
    "actual|label|block": { type: ["string", "null"] },
    empty: boolean,
    status: compact ? string : { type: "string", maxLength: 40 },
  }, [], true));
  const shape = object({
    kind: { type: "string", enum: ["hollow_frame", "box"] },
    material: string,
    "origin|min|max": xyz,
    plane: { type: "string", enum: ["xy", "zy", "xz"] },
    "interiorWidth|interiorHeight": integer,
    "omitCorners|includeInteriorEmpty|hollow": boolean,
  }, ["kind", "material"]);
  const parameters = object({
    operation: {
      type: "string",
      enum: [
        ...(allowManualDefine ? ["define"] : []),
        "reconcile", "next_batch", "apron_batch", "get_phase", "get", "list", "delete", "pause", "resume", "abandon", "complete",
      ],
    },
    ...(compactExecution ? {
      "blueprintId|phaseId|reason": string,
      "sliceY|offset|limit|maxCells|maxItems": integer,
    } : {
      blueprintId: string,
      phaseId: string,
      sliceY: integer,
      offset: integer,
      limit: integer,
      maxCells: integer,
      ...(allowManualDefine ? { title: string, note: string } : {}),
      reason: string,
    }),
    ...(allowManualDefine ? {
      route: object({
        phases: array(object({
          "phaseId|title|goal|note": string,
          dependsOn: stringList,
          cells: compact ? array(xyz) : { ...array(xyz), minItems: 1, maxItems: MAX_BLUEPRINT_CELLS },
          suggestedVantage: xyz,
        }, ["phaseId", "title", "cells"])),
        prerequisites: stringList,
        warnings: stringList,
      }, ["phases"]),
      // P0 ignores patternProperties. Defer the closed shape's field checks
      // to the expanded schema used by the dispatcher's validateArguments hook.
      shape: compact ? { allOf: [shape] } : shape,
      cells: array(object({ "x|y|z": integer, expect: string, role: { type: "string", enum: ["subgrade"] } },
        ["x", "y", "z", "expect"])),
    } : {}),
    observed,
    observedRegion: object({
      min: xyz,
      max: xyz,
      solidCells: reference("#/properties/observed", observed),
      occludedCells: array(xyz),
    }, ["min", "max"]),
    emptyLabels: stringList,
    actorPosition: position,
    actorEyePosition: reference("#/properties/actorPosition", position),
    reachLimit: number,
    ...(compactExecution ? {} : { maxItems: integer }),
  }, ["operation"]);
  return compact ? { ...parameters, $defs: { xyz: cell, ...(compactExecution ? {} : { strings }) } } : parameters;
}

type OrthogonalFace = "up" | "down" | "east" | "west" | "south" | "north";

interface OrthogonalDirection {
  readonly face: OrthogonalFace;
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}

/**
 * Vector from support cell to target cell: a support at (target - d) exposes
 * `face` toward target.
 */
const ORTHOGONAL_DIRECTIONS: readonly OrthogonalDirection[] = [
  { face: "up", dx: 0, dy: 1, dz: 0 },
  { face: "north", dx: 0, dy: 0, dz: -1 },
  { face: "south", dx: 0, dy: 0, dz: 1 },
  { face: "east", dx: 1, dy: 0, dz: 0 },
  { face: "west", dx: -1, dy: 0, dz: 0 },
  { face: "down", dx: 0, dy: -1, dz: 0 },
];

function isCellSealed({ x, y, z }: SpatialCellCoord, solidKeys: Pick<ReadonlySet<string>, "has">): boolean {
  return ORTHOGONAL_DIRECTIONS.every(({ dx, dy, dz }) =>
    solidKeys.has(cellKey(x + dx, y + dy, z + dz))
  );
}

function classifyVerticalHeadroomEmptyKeys(cells: readonly SpatialBlueprintCell[], nonSupportingLabels?: ReadonlySet<string>): {
  verticalHeadroomKeys: ReadonlySet<string>; stepHeadroomKeys: ReadonlySet<string>;
} {
  const solidKeys = new Set<string>();
  const emptyKeys = new Set<string>();
  for (const { x, y, z, expect } of cells) {
    const key = cellKey(x, y, z);
    if (expect === "empty") emptyKeys.add(key);
    else if (!nonSupportingLabels?.has(expect)) solidKeys.add(key);
  }
  const verticalHeadroomKeys = new Set<string>();
  const stepHeadroomKeys = new Set<string>();
  for (const { x, y, z, expect } of cells) {
    if (expect !== "empty") continue;
    const below = cellKey(x, y - 1, z);
    const directlySupported = solidKeys.has(below);
    if (!directlySupported && !(emptyKeys.has(below) && solidKeys.has(cellKey(x, y - 2, z)))) continue;
    const supportY = directlySupported ? y - 1 : y - 2;
    const key = cellKey(x, y, z);
    verticalHeadroomKeys.add(key);
    if (ORTHOGONAL_DIRECTIONS.some(({ dx, dy, dz }) => dy === 0 && [-1, 1].some((rise) =>
      solidKeys.has(cellKey(x + dx, supportY + rise, z + dz)) &&
      emptyKeys.has(cellKey(x + dx, supportY + rise + 1, z + dz))
    ))) stepHeadroomKeys.add(key);
  }
  return { verticalHeadroomKeys, stepHeadroomKeys };
}

interface ObservedSupportFact {
  readonly support: SpatialCellCoord;
  readonly face: OrthogonalFace;
  readonly visibleFromEye?: boolean;
  readonly occludedBy?: SpatialCellCoord;
  readonly requiredEyeCondition?: string;
}

function supportFaceSamplePoint(
  support: SpatialCellCoord,
  face: OrthogonalFace
): SpatialCellCoord {
  const offset = 1e-3;
  if (face === "up") return { x: support.x + 0.5, y: support.y + 1 + offset, z: support.z + 0.5 };
  if (face === "down") return { x: support.x + 0.5, y: support.y - offset, z: support.z + 0.5 };
  if (face === "east") return { x: support.x + 1 + offset, y: support.y + 0.5, z: support.z + 0.5 };
  if (face === "west") return { x: support.x - offset, y: support.y + 0.5, z: support.z + 0.5 };
  if (face === "south") return { x: support.x + 0.5, y: support.y + 0.5, z: support.z + 1 + offset };
  return { x: support.x + 0.5, y: support.y + 0.5, z: support.z - offset };
}

type SolidAt = (x: number, y: number, z: number) => boolean;

function findFirstOccludingCell(
  eye: SpatialCellCoord,
  end: SpatialCellCoord,
  support: SpatialCellCoord,
  target: SpatialCellCoord,
  solidAt: SolidAt
): SpatialCellCoord | undefined {
  let cx = Math.floor(eye.x);
  let cy = Math.floor(eye.y);
  let cz = Math.floor(eye.z);
  const endX = Math.floor(end.x);
  const endY = Math.floor(end.y);
  const endZ = Math.floor(end.z);
  const dx = end.x - eye.x;
  const dy = end.y - eye.y;
  const dz = end.z - eye.z;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dx);
  const tDeltaY = stepY === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dy);
  const tDeltaZ = stepZ === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dz);
  let tMaxX =
    stepX > 0 ? (cx + 1 - eye.x) / dx : stepX < 0 ? (eye.x - cx) / -dx : Number.POSITIVE_INFINITY;
  let tMaxY =
    stepY > 0 ? (cy + 1 - eye.y) / dy : stepY < 0 ? (eye.y - cy) / -dy : Number.POSITIVE_INFINITY;
  let tMaxZ =
    stepZ > 0 ? (cz + 1 - eye.z) / dz : stepZ < 0 ? (eye.z - cz) / -dz : Number.POSITIVE_INFINITY;

  for (let steps = 0; steps < 64; steps += 1) {
    if (solidAt(cx, cy, cz) &&
      (cx !== support.x || cy !== support.y || cz !== support.z) &&
      (cx !== target.x || cy !== target.y || cz !== target.z)) {
      return { x: cx, y: cy, z: cz };
    }
    if (cx === endX && cy === endY && cz === endZ) {
      return undefined;
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (!Number.isFinite(nextT) || nextT > 1 + 1e-6) {
      return undefined;
    }
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      cx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      cy += stepY;
      tMaxY += tDeltaY;
    } else {
      cz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return undefined;
}

function expandBoundsForEye(
  bounds: SpatialBlueprintBounds,
  args: Record<string, unknown>
): SpatialBlueprintBounds {
  if (args.actorEyePosition === undefined) {
    return bounds;
  }
  const eye = readFinitePoint(args.actorEyePosition, "actorEyePosition");
  const reach = readOptionalReachLimit(args.reachLimit) ?? 4.5;
  const maxPad = Math.min(12, Math.ceil(reach + 2));
  const expandMin = (lo: number, eyeCoord: number): number =>
    eyeCoord < lo - 1 ? Math.max(lo - maxPad, eyeCoord + 1) : lo;
  const expandMax = (hi: number, eyeCoord: number): number =>
    eyeCoord > hi + 1 ? Math.min(hi + maxPad, eyeCoord - 1) : hi;
  const eyeX = Math.floor(eye.x);
  const eyeY = Math.floor(eye.y);
  const eyeZ = Math.floor(eye.z);
  return {
    min: {
      x: expandMin(bounds.min.x, eyeX),
      y: expandMin(bounds.min.y, eyeY),
      z: expandMin(bounds.min.z, eyeZ),
    },
    max: {
      x: expandMax(bounds.max.x, eyeX),
      y: expandMax(bounds.max.y, eyeY),
      z: expandMax(bounds.max.z, eyeZ),
    },
  };
}

function evaluateSupportFaceVisibility(
  eye: SpatialCellCoord,
  support: SpatialCellCoord,
  face: OrthogonalFace,
  target: SpatialCellCoord,
  solidAt: SolidAt
): {
  readonly visible: boolean;
  readonly occludedBy?: SpatialCellCoord;
  readonly requiredEyeCondition?: string;
} {
  const epsilon = 1e-4;
  let halfSpaceOk = false;
  let requiredEyeCondition: string | undefined;
  if (face === "up") {
    const plane = support.y + 1;
    halfSpaceOk = eye.y > plane + epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.y > ${plane.toFixed(2)} (current ${eye.y.toFixed(2)})`;
  } else if (face === "down") {
    const plane = support.y;
    halfSpaceOk = eye.y < plane - epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.y < ${plane.toFixed(2)} (current ${eye.y.toFixed(2)})`;
  } else if (face === "east") {
    const plane = support.x + 1;
    halfSpaceOk = eye.x > plane + epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.x > ${plane.toFixed(2)} (current ${eye.x.toFixed(2)})`;
  } else if (face === "west") {
    const plane = support.x;
    halfSpaceOk = eye.x < plane - epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.x < ${plane.toFixed(2)} (current ${eye.x.toFixed(2)})`;
  } else if (face === "south") {
    const plane = support.z + 1;
    halfSpaceOk = eye.z > plane + epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.z > ${plane.toFixed(2)} (current ${eye.z.toFixed(2)})`;
  } else {
    const plane = support.z;
    halfSpaceOk = eye.z < plane - epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.z < ${plane.toFixed(2)} (current ${eye.z.toFixed(2)})`;
  }
  if (!halfSpaceOk) {
    return {
      visible: false,
      ...(requiredEyeCondition === undefined ? {} : { requiredEyeCondition }),
    };
  }
  const occluder = findFirstOccludingCell(eye, supportFaceSamplePoint(support, face), support, target, solidAt);
  if (occluder !== undefined) {
    return {
      visible: false,
      occludedBy: occluder,
      requiredEyeCondition: `clear line of sight to support (${support.x},${support.y},${support.z}) face ${face} (blocked by observed solid at (${occluder.x},${occluder.y},${occluder.z}))`,
    };
  }
  return { visible: true };
}

function findPlacementSupport(
  target: SpatialCellCoord,
  solidAt: SolidAt,
  eye?: SpatialCellCoord,
  reachLimit?: number,
  allowedFaces?: ReadonlySet<BlueprintPlacementFace>,
): Pick<ObservedSupportFact, "support" | "face"> | undefined {
  for (const { dx, dy, dz, face } of ORTHOGONAL_DIRECTIONS) {
    if (allowedFaces !== undefined && !allowedFaces.has(face)) continue;
    const support = { x: target.x - dx, y: target.y - dy, z: target.z - dz };
    if (!solidAt(support.x, support.y, support.z)) continue;
    if (eye !== undefined && (
      (reachLimit !== undefined && pointDistance(eye, supportFaceSamplePoint(support, face)) > reachLimit) ||
      !evaluateSupportFaceVisibility(eye, support, face, target, solidAt).visible
    )) continue;
    return { support, face };
  }
  return undefined;
}

function canSeeClearFace(
  cell: SpatialCellCoord,
  eye: SpatialCellCoord,
  solidAt: SolidAt,
  reachLimit?: number
): boolean {
  return ORTHOGONAL_DIRECTIONS.some(({ dx, dy, dz, face }) => {
    const adjacent = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
    return !solidAt(adjacent.x, adjacent.y, adjacent.z) &&
      (reachLimit === undefined || pointDistance(eye, supportFaceSamplePoint(cell, face)) <= reachLimit) &&
      evaluateSupportFaceVisibility(eye, cell, face, adjacent, solidAt).visible;
  });
}

function readOptionalSliceY(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new BlueprintInputError("sliceY must be an integer");
  }
  return value;
}

function findIncompletePhase(
  phases: readonly SpatialConstructionPhase[],
  progress: readonly SpatialPhaseProgressSnapshot[] = []
): SpatialConstructionPhase | undefined {
  const statuses = new Map(progress.map(({ phaseId, status }) => [phaseId, status]));
  const isActionable = (phaseId: string) => {
    const status = statuses.get(phaseId);
    return status !== "completed" && status !== "blocked_unobserved";
  };
  return phases.find(({ phaseId, dependsOn = [] }) => isActionable(phaseId) && !dependsOn.some(isActionable)) ??
    phases.find(({ phaseId, dependsOn = [] }) =>
      statuses.get(phaseId) === "blocked_unobserved" && dependsOn.every((id) => statuses.get(id) === "completed")
    );
}

function computeSolidComponents(
  solidMap: ReadonlyMap<string, SpatialBlueprintCell>
): { readonly componentByKey: Map<string, number>; readonly componentCount: number } {
  const componentByKey = new Map<string, number>();
  let componentCount = 0;
  for (const [startKey, startCell] of solidMap.entries()) {
    if (componentByKey.has(startKey)) continue;
    const compId = componentCount;
    componentCount += 1;
    const queue: SpatialBlueprintCell[] = [startCell];
    componentByKey.set(startKey, compId);
    for (let head = 0; head < queue.length; head += 1) {
      const curr = queue[head]!;
      for (const dir of ORTHOGONAL_DIRECTIONS) {
        const nk = cellKey(curr.x + dir.dx, curr.y + dir.dy, curr.z + dir.dz);
        if (componentByKey.has(nk)) continue;
        const neighbor = solidMap.get(nk);
        if (neighbor === undefined) continue;
        componentByKey.set(nk, compId);
        queue.push(neighbor);
      }
    }
  }
  return { componentByKey, componentCount };
}

function computeAllPhaseProgress(
  phases: readonly SpatialConstructionPhase[],
  observedCellStatuses: Readonly<Record<string, ObservedCellStatus>>
) {
  return phases.map((phase) => {
    const counts = { matched: 0, missing: 0, misplaced: 0, unobserved: 0 };
    for (const { x, y, z } of phase.cells) {
      counts[observedCellStatuses[cellKey(x, y, z)] ?? "unobserved"] += 1;
    }
    const status: SpatialPhaseProgressSnapshot["status"] =
      counts.matched === phase.cells.length ? "completed"
        : counts.missing === 0 && counts.misplaced === 0 ? "blocked_unobserved"
        : counts.matched > 0 ? "in_progress"
        : "pending";
    return {
      phaseId: phase.phaseId,
      title: phase.title,
      status,
      total: phase.cells.length,
      ...counts,
      ...(phase.dependsOn === undefined || phase.dependsOn.length === 0 ? {} : { dependsOn: phase.dependsOn }),
      ...(phase.suggestedVantage === undefined ? {} : { suggestedVantage: phase.suggestedVantage }),
      ...(phase.note === undefined ? {} : { note: phase.note }),
    };
  });
}

function minBreachesForDegradation(baselineSolidCount: number): number {
  return baselineSolidCount <= 3 ? 1 : Math.min(12, Math.max(4, Math.ceil(baselineSolidCount * 0.06)));
}

function evaluateCompletionReadiness(
  record: SpatialBlueprintRecord,
  observedCellStatuses: Readonly<Record<string, ObservedCellStatus>>,
  observedInPlaceTransforms: Readonly<Record<string, true>>,
  observedMap: ReadonlyMap<string, SpatialBlueprintObservedCell>,
  observedSolidKeys: ReadonlySet<string>,
  nonSupportingLabels?: ReadonlySet<string>,
  buriedSubgradeKeys?: ReadonlySet<string>,
) {
  const { solidCount, emptyCount } = record;
  const { verticalHeadroomKeys, stepHeadroomKeys } = classifyVerticalHeadroomEmptyKeys(record.cells, nonSupportingLabels);
  const baseline = record.progress?.completionBaseline;
  const baselineKeys = baseline?.intactSolidKeys ?? [];
  const matchedKeys: string[] = [];
  const intactSubstitutedKeys: string[] = [];
  let buriedUnobservedSubgrade = 0;
  const counts = {
    intactSolids: 0, matchedSolids: 0, wrongMaterialSolids: 0, missingSolids: 0,
    unobservedSolids: 0, exposedOccupiedEmpty: 0, unobservedEmpty: 0,
    exposedOccupiedHeadroom: 0, exposedOccupiedStepHeadroom: 0,
  };
  for (const cell of record.cells) {
    const key = cellKey(cell.x, cell.y, cell.z);
    const status = observedCellStatuses[key];
    if (cell.expect === "empty") {
      if (status === undefined) counts.unobservedEmpty += 1;
      else if (status === "misplaced" && !isCellSealed(cell, observedSolidKeys)) {
        counts.exposedOccupiedEmpty += 1;
        if (verticalHeadroomKeys.has(key)) counts.exposedOccupiedHeadroom += 1;
        if (stepHeadroomKeys.has(key)) counts.exposedOccupiedStepHeadroom += 1;
      }
    } else if (status === "matched") {
      matchedKeys.push(key);
    } else if (status === "misplaced") {
      counts.wrongMaterialSolids += 1;
      if (!observedInPlaceTransforms[key]) intactSubstitutedKeys.push(key);
    } else if (status === "missing") {
      if (!isCellSealed(cell, observedSolidKeys)) counts.missingSolids += 1;
    } else if (buriedSubgradeKeys?.has(key)) {
      buriedUnobservedSubgrade += 1;
    } else {
      counts.unobservedSolids += 1;
    }
  }
  const verifiableSolidCount = Math.max(0, solidCount - buriedUnobservedSubgrade);
  counts.matchedSolids = matchedKeys.length;
  counts.intactSolids = matchedKeys.length + counts.wrongMaterialSolids;
  const limits = {
    minIntactSolids: verifiableSolidCount >= 8
      ? Math.min(verifiableSolidCount - 2, Math.ceil(verifiableSolidCount * 0.88)) : Math.ceil(verifiableSolidCount * 0.90),
    minMatchedSolids: verifiableSolidCount >= 8
      ? Math.min(verifiableSolidCount - 2, Math.ceil(verifiableSolidCount * 0.85)) : Math.ceil(verifiableSolidCount * 0.85),
    maxWrongMaterialSolids: Math.max(3, Math.ceil(verifiableSolidCount * 0.10)),
    maxMissingSolids: Math.max(3, Math.ceil(verifiableSolidCount * 0.06)),
    maxUnobservedSolids: Math.max(3, Math.ceil(verifiableSolidCount * 0.20)),
    maxExposedOccupiedEmpty: Math.max(solidCount === 0 ? 2 : 4, Math.ceil(emptyCount * 0.04)),
    maxOccupiedHeadroom: verticalHeadroomKeys.size <= 24 ? 0 : Math.min(2, Math.floor(verticalHeadroomKeys.size * 0.02)),
    maxOccupiedStepHeadroom: 0,
    ...(solidCount === 0 ? { maxUnobservedEmpty: Math.max(2, Math.ceil(emptyCount * 0.20)) } : {}),
  };
  const meetsSolidMinimums = counts.intactSolids >= limits.minIntactSolids && counts.matchedSolids >= limits.minMatchedSolids;
  const meetsHeadroomLimits = counts.exposedOccupiedHeadroom <= limits.maxOccupiedHeadroom &&
    counts.exposedOccupiedStepHeadroom <= limits.maxOccupiedStepHeadroom;
  if (baselineKeys.length === 0) {
    const canComplete = meetsSolidMinimums && meetsHeadroomLimits && counts.wrongMaterialSolids <= limits.maxWrongMaterialSolids &&
      counts.missingSolids <= limits.maxMissingSolids && counts.unobservedSolids <= limits.maxUnobservedSolids &&
      counts.exposedOccupiedEmpty <= limits.maxExposedOccupiedEmpty &&
      (limits.maxUnobservedEmpty === undefined || counts.unobservedEmpty <= limits.maxUnobservedEmpty);
    return { canComplete, counts, limits, matchedKeys, intactSubstitutedKeys };
  }
  const repairEvidence = baselineKeys.some((key) => {
    const cell = observedMap.get(key);
    return cell?.status === "observed" && !cell.empty && cell.actual !== null && !observedInPlaceTransforms[key];
  });
  const evidence = { observedCellStatuses, observedInPlaceTransforms };
  const breachedBaselineSolids = baselineKeys.filter((key) => isBaselineBreach(evidence, key)).length;
  const maxBreachedBaselineSolids = baselineKeys.length <= 3
    ? 0 : Math.floor(minBreachesForDegradation(baselineKeys.length) / 2);
  const repairEmptyLimit = Math.max(limits.maxExposedOccupiedEmpty, baseline?.toleratedOccupiedEmptyCount ?? 0);
  const canComplete = meetsSolidMinimums && meetsHeadroomLimits && repairEvidence && breachedBaselineSolids <= maxBreachedBaselineSolids &&
    counts.exposedOccupiedEmpty <= repairEmptyLimit;
  return {
    canComplete, counts, limits, matchedKeys, intactSubstitutedKeys,
    repair: { breachedBaselineSolids, maxBreachedBaselineSolids, repairEmptyLimit, repairEvidence },
  };
}

export function reconcileBlueprintData(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  autoObserved?: readonly SpatialBlueprintObservedCell[],
  nonSupportingLabels?: ReadonlySet<string>,
  inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>,
  toleratedEmptyLabels?: ReadonlySet<string>,
  equivalentMaterials?: ReadonlyMap<string, ReadonlySet<string>>,
  subgradeMaterials?: ReadonlySet<string>,
  equivalentPlaceWithByTarget?: ReadonlyMap<string, string>,
  fluidLabels?: ReadonlySet<string>,
  placementStateRules?: BlueprintPlacementStateRules,
) {
  return reconcileBlueprint(record, args, readBlueprintObservations(args, autoObserved), record, {
    nonSupportingLabels, inPlaceTransformations, toleratedEmptyLabels,
    equivalentMaterials, subgradeMaterials, equivalentPlaceWithByTarget, fluidLabels,
    placementStateRules,
  }).data;
}

interface BlueprintObservationRules {
  readonly nonSupportingLabels?: ReadonlySet<string>;
  readonly inPlaceTransformations?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly toleratedEmptyLabels?: ReadonlySet<string>;
  readonly equivalentMaterials?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly subgradeMaterials?: ReadonlySet<string>;
  readonly equivalentPlaceWithByTarget?: ReadonlyMap<string, string>;
  readonly fluidLabels?: ReadonlySet<string>;
  readonly placementStateRules?: BlueprintPlacementStateRules;
}

/** Captures the initial observation ledger and completion evidence for a new revision. */
export function reconcileBlueprintInitialProgress(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  observations: readonly SpatialBlueprintObservedCell[],
  options: BlueprintObservationRules,
): SpatialBlueprintProgress {
  const reconciliation = reconcileBlueprint(record, args, readBlueprintObservations(args, observations), record, options);
  return reconciliationProgress(record, reconciliation, record.updatedAt, options.equivalentPlaceWithByTarget);
}

function readBlueprintObservations(
  args: Record<string, unknown>,
  autoObserved?: Iterable<SpatialBlueprintObservedCell>,
) {
  const emptyLabels = new Set<string>(["empty"]);
  if (args.emptyLabels !== undefined) {
    if (!Array.isArray(args.emptyLabels) || args.emptyLabels.length > 16) {
      throw new BlueprintInputError(
        "emptyLabels must be an array of at most 16 strings"
      );
    }
    for (let i = 0; i < args.emptyLabels.length; i += 1) {
      emptyLabels.add(
        readNonEmptyString(args.emptyLabels[i], `emptyLabels[${i}]`, 80)
      );
    }
  }
  const observedMap = args.observedRegion === undefined
    ? new Map<string, SpatialBlueprintObservedCell>()
    : readObservedRegion(args.observedRegion, emptyLabels);
  if (args.observedRegion === undefined && autoObserved !== undefined) {
    for (const entry of autoObserved) {
      const key = cellKey(entry.x, entry.y, entry.z);
      if (observedMap.get(key)?.status === "observed" && entry.status !== "observed") continue;
      observedMap.set(key, {
        ...entry,
        empty: entry.empty || (entry.actual !== null && emptyLabels.has(entry.actual)),
      });
    }
  }
  if (args.observed !== undefined) {
    for (const [key, entry] of readObservedCells(args.observed, emptyLabels)) {
      if (args.observedRegion !== undefined &&
        observedMap.get(key)?.status === "observed" && entry.status !== "observed") continue;
      observedMap.set(key, entry);
    }
  }
  return observedMap;
}

function isObservedSupport(cell: SpatialBlueprintObservedCell, nonSupportingLabels?: ReadonlySet<string>) {
  return cell.status === "observed" && !cell.empty && cell.actual !== null && !nonSupportingLabels?.has(cell.actual);
}

function indexObservedSolids(observed: ReadonlyMap<string, SpatialBlueprintObservedCell>, nonSupportingLabels?: ReadonlySet<string>) {
  const keys = new Set<string>();
  for (const [key, cell] of observed) {
    if (isObservedSupport(cell, nonSupportingLabels)) keys.add(key);
  }
  return keys;
}

function reconcileBlueprint(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  observedMap: ReadonlyMap<string, SpatialBlueprintObservedCell>,
  wholeBlueprint: SpatialBlueprintRecord,
  rules: BlueprintObservationRules,
  preservePriorObservations = false,
  observedSolidKeys = indexObservedSolids(observedMap, rules.nonSupportingLabels),
) {
  const { nonSupportingLabels, inPlaceTransformations, toleratedEmptyLabels,
    equivalentMaterials, subgradeMaterials, equivalentPlaceWithByTarget, fluidLabels,
    placementStateRules } = rules;
  const actorPosition =
    args.actorPosition === undefined
      ? undefined
      : readFinitePoint(args.actorPosition, "actorPosition");
  const actorEyePosition =
    args.actorEyePosition === undefined
      ? undefined
      : readFinitePoint(args.actorEyePosition, "actorEyePosition");
  const distanceOrigin = actorEyePosition ?? actorPosition;
  const reachLimit = readOptionalReachLimit(args.reachLimit);
  const maxItems = readOptionalMaxItems(args.maxItems);

  const solidAt: SolidAt = (x, y, z) => observedSolidKeys.has(cellKey(x, y, z));
  const wholeCellByKey = new Map(wholeBlueprint.cells.map((cell) => [cellKey(cell.x, cell.y, cell.z), cell]));
  const solidTargetMap = new Map<string, SpatialBlueprintCell>();
  const allowedFacesByKey = new Map<string, ReadonlySet<BlueprintPlacementFace>>();
  const requiredEmptyKeys = new Set<string>();
  for (const cell of record.cells) {
    const key = cellKey(cell.x, cell.y, cell.z);
    if (cell.expect === "empty") {
      requiredEmptyKeys.add(key);
    } else {
      solidTargetMap.set(key, cell);
      const allowedFaces = resolveAllowedFacesForCell(cell, placementStateRules);
      if (allowedFaces !== undefined) allowedFacesByKey.set(key, allowedFaces);
    }
  }

  // BFS build-wave connectivity from already-observed solid cells through the
  // orientation-compatible neighbor graph of solid blueprint targets.
  const buildWaveByKey = new Map<string, number>();
  const bfsQueue: SpatialBlueprintCell[] = [];
  for (const [key, cell] of solidTargetMap.entries()) {
    if (observedSolidKeys.has(key)) {
      buildWaveByKey.set(key, 0);
      bfsQueue.push(cell);
      continue;
    }
    const allowedFaces = allowedFacesByKey.get(key);
    const touchesObservedSolid = ORTHOGONAL_DIRECTIONS.some((dir) =>
      (allowedFaces === undefined || allowedFaces.has(dir.face)) &&
      observedSolidKeys.has(
        cellKey(cell.x - dir.dx, cell.y - dir.dy, cell.z - dir.dz)
      )
    );
    if (touchesObservedSolid) {
      buildWaveByKey.set(key, 1);
      bfsQueue.push(cell);
    }
  }
  for (let head = 0; head < bfsQueue.length; head += 1) {
    const current = bfsQueue[head]!;
    const currentWave = buildWaveByKey.get(
      cellKey(current.x, current.y, current.z)
    )!;
    for (const dir of ORTHOGONAL_DIRECTIONS) {
      const nextKey = cellKey(
        current.x + dir.dx,
        current.y + dir.dy,
        current.z + dir.dz
      );
      if (buildWaveByKey.has(nextKey)) continue;
      const nextCell = solidTargetMap.get(nextKey);
      if (nextCell === undefined) continue;
      const nextAllowedFaces = allowedFacesByKey.get(nextKey);
      if (nextAllowedFaces !== undefined && !nextAllowedFaces.has(dir.face)) continue;
      buildWaveByKey.set(nextKey, currentWave + 1);
      bfsQueue.push(nextCell);
    }
  }

  // Connected-component IDs across all solid blueprint targets so temporary
  // bridge/corner cells connecting separate components can be surfaced.
  const { componentByKey } = computeSolidComponents(solidTargetMap);

  const scopedCounts = { matched: 0, missing: 0, misplaced: 0, unobserved: 0 };
  const materials = new Map<string, SpatialMaterialProgress>();
  const scoped = record.cells.length < wholeBlueprint.cells.length;
  const spotCheck = args.operation === "reconcile" && args.phaseId === undefined &&
    args.sliceY === undefined && args.observedRegion === undefined &&
    Array.isArray(args.observed) && args.observed.length > 0;
  const observedCellStatuses: Record<string, ObservedCellStatus> = {};
  const observedInPlaceTransforms: Record<string, true> = {};
  const overall = { matched: 0, missing: 0, misplaced: 0, unobserved: 0 };
  const missing: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly actual: string;
    readonly distance?: number;
    readonly withinReach?: boolean;
    readonly buildWave?: number;
    readonly sealed?: true;
    readonly needsTemporarySupport?: boolean;
    readonly allowedFaces?: readonly BlueprintPlacementFace[];
    readonly observedSupports?: readonly ObservedSupportFact[];
  }> = [];
  const misplaced: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly actual: string;
    readonly reason: "occupied_required_empty" | "wrong_material" | "wrong_state";
    readonly expectedProperties?: Readonly<Record<string, string | number | boolean>>;
    readonly actualProperties?: Readonly<Record<string, string | number | boolean>>;
    readonly inPlaceTransform?: true;
    readonly distance?: number;
    readonly withinReach?: boolean;
  }> = [];
  const unobserved: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly status: string;
  }> = [];

  for (const target of wholeBlueprint.cells) {
    const key = cellKey(target.x, target.y, target.z);
    const canonicalExpect = equivalentPlaceWithByTarget?.get(target.expect) ?? target.expect;
    const obs = observedMap.get(key);
    const outsideScope = scoped && !solidTargetMap.has(key) && !requiredEmptyKeys.has(key);
    const observed = obs?.status === "observed" && (target.expect === "empty" || obs.empty || obs.actual !== null);
    const preserveStatus = (outsideScope && args.operation === "reconcile") ||
      (!observed && (preservePriorObservations || (obs === undefined && (outsideScope || spotCheck))));
    let status: ObservedCellStatus | "unobserved" = "unobserved";
    let stateMismatch:
      | {
          readonly expectedProperties: Readonly<Record<string, string | number | boolean>>;
          readonly actualProperties: Readonly<Record<string, string | number | boolean>>;
        }
      | undefined;
    if (preserveStatus) {
      status = wholeBlueprint.progress?.observedCellStatuses?.[key] ?? "unobserved";
    } else if (observed) {
      const nonSourceFluid = isNonSourceObservedFluid(target, obs, fluidLabels);
      const fluidOccupyingSolid = isObservedFluidOccupyingNonFluidTarget(target, obs, fluidLabels);
      let matches = false;
      if (target.expect === "empty") {
        matches = obs.empty || (obs.actual !== null && toleratedEmptyLabels?.has(obs.actual) === true);
      } else if (
        !obs.empty &&
        obs.actual !== null &&
        !nonSourceFluid &&
        matchesSolidBlueprintCell(target, obs.actual, equivalentMaterials, subgradeMaterials)
      ) {
        const stateCheck = matchBlueprintCellPlacementState(target, obs, placementStateRules);
        matches = stateCheck.matched;
        if (!stateCheck.matched) {
          stateMismatch = {
            expectedProperties: stateCheck.expectedProperties,
            actualProperties: stateCheck.actualProperties,
          };
        }
      }
      // Grading an occupied, passable cell needs a placement support just like filling an empty cell.
      const passableFill = args.operation === "apron_batch" && target.role === "subgrade" &&
        obs.actual !== null && nonSupportingLabels?.has(obs.actual);
      status = matches ? "matched" : obs.empty || passableFill || nonSourceFluid || fluidOccupyingSolid ? "missing" : "misplaced";
    }
    const inPlaceTransform = status === "misplaced" && stateMismatch === undefined && (preserveStatus
      ? wholeBlueprint.progress?.observedInPlaceTransforms?.[key] === true
      : canTransformInPlace(inPlaceTransformations, obs?.actual, target.expect));
    if (inPlaceTransform) observedInPlaceTransforms[key] = true;
    overall[status] += 1;
    if (status !== "unobserved") observedCellStatuses[key] = status;
    if (outsideScope) continue;
    scopedCounts[status] += 1;
    if (status === "unobserved") {
      unobserved.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: canonicalExpect,
        status: obs?.status ?? "not_provided",
      });
      continue;
    }
    // Ledger entries can contribute to counts without supplying current geometry.
    if (status === "matched" || !observed) continue;
    const dist =
      distanceOrigin === undefined
        ? undefined
        : computeDistance(distanceOrigin, target);
    const withinReach =
      dist !== undefined && reachLimit !== undefined
        ? dist <= reachLimit
        : undefined;

    if (target.expect === "empty") {
      misplaced.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: "empty",
        actual: obs.actual ?? "unknown",
        reason: "occupied_required_empty",
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
      });
    } else if (status === "missing") {
      const sealed = isCellSealed(target, observedSolidKeys);
      const allowedFaces = allowedFacesByKey.get(key);
      const observedSupports: ObservedSupportFact[] = [];
      let touchedDisallowedSolid = false;
      for (const dir of ORTHOGONAL_DIRECTIONS) {
        if (sealed) break;
        const support: SpatialCellCoord = {
          x: target.x - dir.dx,
          y: target.y - dir.dy,
          z: target.z - dir.dz,
        };
        if (!observedSolidKeys.has(cellKey(support.x, support.y, support.z))) {
          continue;
        }
        if (allowedFaces !== undefined && !allowedFaces.has(dir.face)) {
          touchedDisallowedSolid = true;
          continue;
        }
        if (actorEyePosition === undefined) {
          observedSupports.push({ support, face: dir.face });
        } else {
          const vis = evaluateSupportFaceVisibility(
            actorEyePosition,
            support,
            dir.face,
            target,
            solidAt
          );
          observedSupports.push({
            support,
            face: dir.face,
            visibleFromEye: vis.visible,
            ...(vis.occludedBy === undefined ? {} : { occludedBy: vis.occludedBy }),
            ...(vis.requiredEyeCondition === undefined
              ? {}
              : { requiredEyeCondition: vis.requiredEyeCondition }),
          });
        }
      }
      const wave = buildWaveByKey.get(key);
      missing.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: canonicalExpect,
        actual: obs.actual ?? "empty",
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
        ...(sealed ? { sealed: true } : {}),
        ...(wave === undefined ? { needsTemporarySupport: true } : { buildWave: wave }),
        ...(allowedFaces !== undefined && observedSupports.length === 0 && touchedDisallowedSolid
          ? { allowedFaces: [...allowedFaces] }
          : {}),
        ...(observedSupports.length === 0 ? {} : { observedSupports }),
      });
    } else {
      misplaced.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: inPlaceTransform ? target.expect : canonicalExpect,
        actual: obs.actual ?? "unknown",
        reason: stateMismatch !== undefined ? "wrong_state" : "wrong_material",
        ...(stateMismatch === undefined ? {} : stateMismatch),
        ...(inPlaceTransform ? { inPlaceTransform: true } : {}),
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
      });
    }
  }

  // Order missing cells bottom-up (y ascending), then nearest to actor.
  missing.sort((left, right) => {
    if (left.y !== right.y) return left.y - right.y;
    if (
      left.distance !== undefined &&
      right.distance !== undefined &&
      left.distance !== right.distance
    ) {
      return left.distance - right.distance;
    }
    if (left.x !== right.x) return left.x - right.x;
    return left.z - right.z;
  });
  misplaced.sort((left, right) => {
    if (left.y !== right.y) return left.y - right.y;
    if (left.x !== right.x) return left.x - right.x;
    return left.z - right.z;
  });

  // Partition missing cells into actionable factual geometry buckets.
  const readyNow: Array<SpatialBlueprintCell & Pick<ObservedSupportFact, "support" | "face"> & { distance?: number }> = [];
  const needsVantage: Array<SpatialBlueprintCell & {
    distance?: number;
    outOfReach?: boolean;
    reachLimit?: number;
    requiredEyeConditions?: readonly string[];
  }> = [];
  const waitingOnBlueprint: Array<Record<string, unknown>> = [];
  const disconnectedMissing: typeof missing = [];
  const autoSpawnedPartnerKeys = new Set<string>();

  for (const item of missing) {
    if (item.sealed) continue;
    const itemKey = cellKey(item.x, item.y, item.z);
    const targetCell = solidTargetMap.get(itemKey);
    const autoSpawnAnchor = targetCell === undefined
      ? undefined
      : placementStateRules?.autoSpawnAnchorOf?.(targetCell, wholeCellByKey);
    if (
      autoSpawnAnchor !== undefined &&
      observedCellStatuses[cellKey(autoSpawnAnchor.x, autoSpawnAnchor.y, autoSpawnAnchor.z)] !== "matched"
    ) {
      autoSpawnedPartnerKeys.add(itemKey);
      waitingOnBlueprint.push({
        x: item.x,
        y: item.y,
        z: item.z,
        expect: item.expect,
        autoSpawnedBy: autoSpawnAnchor,
        ...(item.buildWave === undefined ? {} : { buildWave: item.buildWave }),
      });
      continue;
    }
    const supports = item.observedSupports ?? [];
    if (supports.length > 0) {
      const visibleSupport =
        actorEyePosition === undefined
          ? supports[0]
          : supports.find((entry) => entry.visibleFromEye === true);
      const reachOk = item.withinReach !== false;
      if (visibleSupport !== undefined && reachOk) {
        readyNow.push({
          x: item.x,
          y: item.y,
          z: item.z,
          expect: item.expect,
          support: visibleSupport.support,
          face: visibleSupport.face,
          ...(item.distance === undefined ? {} : { distance: item.distance }),
        });
      } else {
        const requiredEyeConditions = supports
          .map((entry) => entry.requiredEyeCondition)
          .filter((entry): entry is string => entry !== undefined);
        needsVantage.push({
          x: item.x,
          y: item.y,
          z: item.z,
          expect: item.expect,
          ...(item.distance === undefined ? {} : { distance: item.distance }),
          ...(item.withinReach === false && reachLimit !== undefined
            ? { outOfReach: true, reachLimit }
            : {}),
          ...(requiredEyeConditions.length === 0
            ? {}
            : { requiredEyeConditions }),
        });
      }
    } else if (item.buildWave !== undefined) {
      waitingOnBlueprint.push({
        x: item.x,
        y: item.y,
        z: item.z,
        expect: item.expect,
        buildWave: item.buildWave,
      });
    } else {
      disconnectedMissing.push(item);
    }
  }
  waitingOnBlueprint.sort((a, b) => {
    const wa = Number(a.buildWave ?? 0);
    const wb = Number(b.buildWave ?? 0);
    if (wa !== wb) return wa - wb;
    const ya = Number(a.y ?? 0);
    const yb = Number(b.y ?? 0);
    if (ya !== yb) return ya - yb;
    const xa = Number(a.x ?? 0);
    const xb = Number(b.x ?? 0);
    if (xa !== xb) return xa - xb;
    return Number(a.z ?? 0) - Number(b.z ?? 0);
  });

  // Compute non-required-empty bridge/corner cells that connect disconnected
  // blueprint components to observed solids or to another blueprint component.
  const tempCandidateMap = new Map<
    string,
    {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly bridgesToObservedSolid: boolean;
      readonly connectedTargets: SpatialCellCoord[];
      readonly componentSet: Set<number>;
    }
  >();
  for (const target of disconnectedMissing) {
    const allowedFaces = allowedFacesByKey.get(cellKey(target.x, target.y, target.z));
    for (const dir of ORTHOGONAL_DIRECTIONS) {
      if (allowedFaces !== undefined && !allowedFaces.has(dir.face)) continue;
      const cx = target.x - dir.dx;
      const cy = target.y - dir.dy;
      const cz = target.z - dir.dz;
      const cKey = cellKey(cx, cy, cz);
      if (
        observedSolidKeys.has(cKey) ||
        solidTargetMap.has(cKey) ||
        requiredEmptyKeys.has(cKey)
      ) {
        continue;
      }
      let bridgesToObservedSolid = false;
      const componentSet = new Set<number>();
      for (const nDir of ORTHOGONAL_DIRECTIONS) {
        const nk = cellKey(cx + nDir.dx, cy + nDir.dy, cz + nDir.dz);
        if (observedSolidKeys.has(nk)) {
          bridgesToObservedSolid = true;
        }
        const compId = componentByKey.get(nk);
        if (compId !== undefined) {
          componentSet.add(compId);
        }
      }
      if (!bridgesToObservedSolid && componentSet.size < 2) {
        continue;
      }
      const existing = tempCandidateMap.get(cKey);
      if (existing === undefined) {
        tempCandidateMap.set(cKey, {
          x: cx,
          y: cy,
          z: cz,
          bridgesToObservedSolid,
          connectedTargets: [{ x: target.x, y: target.y, z: target.z }],
          componentSet,
        });
      } else if (
        !existing.connectedTargets.some(
          (pt) => pt.x === target.x && pt.y === target.y && pt.z === target.z
        )
      ) {
        existing.connectedTargets.push({
          x: target.x,
          y: target.y,
          z: target.z,
        });
      }
    }
  }
  const temporarySupportCandidates = [...tempCandidateMap.values()]
    .sort((a, b) => {
      if (a.bridgesToObservedSolid !== b.bridgesToObservedSolid) {
        return a.bridgesToObservedSolid ? -1 : 1;
      }
      if (a.y !== b.y) return a.y - b.y;
      if (a.x !== b.x) return a.x - b.x;
      return a.z - b.z;
    })
    .slice(0, 12)
    .map((entry) => ({
      x: entry.x,
      y: entry.y,
      z: entry.z,
      bridgesToObservedSolid: entry.bridgesToObservedSolid,
      enablesTargets: entry.connectedTargets.slice(0, 4),
    }));

  // Group remaining solid targets, required-empty interior cells, and
  // temporary-support bridge candidates by elevation layer (ascending Y) with
  // exact upward-face eye-height threshold (`eye.y > y`).
  const layerMap = new Map<
    number,
    {
      readonly targets: SpatialCellCoord[];
      readonly requiredEmpty: SpatialCellCoord[];
      readonly temporarySupports: SpatialCellCoord[];
    }
  >();
  const ensureLayer = (y: number) => {
    let layer = layerMap.get(y);
    if (layer === undefined) {
      layer = { targets: [], requiredEmpty: [], temporarySupports: [] };
      layerMap.set(y, layer);
    }
    return layer;
  };
  for (const item of missing) {
    ensureLayer(item.y).targets.push({ x: item.x, y: item.y, z: item.z });
  }
  for (const cell of record.cells) {
    if (cell.expect === "empty") {
      ensureLayer(cell.y).requiredEmpty.push({ x: cell.x, y: cell.y, z: cell.z });
    }
  }
  for (const cand of temporarySupportCandidates) {
    ensureLayer(cand.y).temporarySupports.push({
      x: cand.x,
      y: cand.y,
      z: cand.z,
    });
  }
  let layerGuideTruncated = false;
  const layerGuide = [...layerMap.entries()]
    .sort(([ya], [yb]) => ya - yb)
    .map(([y, layer]) => {
      const targetsTruncated = layer.targets.length > maxItems;
      const requiredEmptyTruncated = layer.requiredEmpty.length > maxItems;
      const temporarySupportsTruncated = layer.temporarySupports.length > maxItems;
      if (targetsTruncated || requiredEmptyTruncated || temporarySupportsTruncated) {
        layerGuideTruncated = true;
      }
      return {
        y,
        minEyeYForUpFace: y,
        ...(actorEyePosition === undefined
          ? {}
          : { upFaceVisibleFromCurrentEye: actorEyePosition.y > y + 1e-4 }),
        targets: targetsTruncated ? layer.targets.slice(0, maxItems) : layer.targets,
        ...(targetsTruncated ? { totalTargets: layer.targets.length } : {}),
        ...(layer.requiredEmpty.length === 0
          ? {}
          : {
              requiredEmptyCells: requiredEmptyTruncated
                ? layer.requiredEmpty.slice(0, maxItems)
                : layer.requiredEmpty,
              ...(requiredEmptyTruncated
                ? { totalRequiredEmptyCells: layer.requiredEmpty.length }
                : {}),
            }),
        ...(layer.temporarySupports.length === 0
          ? {}
          : {
              temporarySupportCells: temporarySupportsTruncated
                ? layer.temporarySupports.slice(0, maxItems)
                : layer.temporarySupports,
              ...(temporarySupportsTruncated
                ? { totalTemporarySupportCells: layer.temporarySupports.length }
                : {}),
            }),
      };
    });

  const complete = scopedCounts.matched === record.cells.length;
  const phases = wholeBlueprint.route?.phases ?? [];
  const phaseProgress = computeAllPhaseProgress(phases, observedCellStatuses);
  const nextPhase = findIncompletePhase(phases, phaseProgress);
  const nextSnapshot = phaseProgress.find((phase) => phase.phaseId === nextPhase?.phaseId);
  let resumePhase;
  if (nextPhase !== undefined && nextSnapshot !== undefined) {
    const missingByKey = new Map(missing.map((m) => [cellKey(m.x, m.y, m.z), m]));
    const misplacedByKey = new Map(misplaced.map((m) => [cellKey(m.x, m.y, m.z), m]));
    const remainingCells = nextPhase.cells.flatMap(({ x, y, z }) => {
      const key = cellKey(x, y, z);
      const miss = missingByKey.get(key);
      const misp = misplacedByKey.get(key);
      if (miss !== undefined) return [{ x, y, z, expect: miss.expect, actual: miss.actual, action: "fill_or_place" }];
      if (misp !== undefined) return [{ x, y, z, expect: misp.expect, actual: misp.actual, action: misp.reason }];
      return [];
    });
    resumePhase = {
      phaseId: nextPhase.phaseId,
      title: nextPhase.title,
      status: nextSnapshot.status,
      ...(nextPhase.goal === undefined ? {} : { goal: nextPhase.goal }),
      ...(nextPhase.suggestedVantage === undefined ? {} : { suggestedVantage: nextPhase.suggestedVantage }),
      ...(nextPhase.note === undefined ? {} : { note: nextPhase.note }),
      remainingCount: nextSnapshot.missing + nextSnapshot.misplaced + nextSnapshot.unobserved,
      remainingCells: remainingCells.slice(0, maxItems),
    };
  }

  const buriedSubgradeKeys = new Set<string>();
  for (const target of wholeBlueprint.cells) {
    if (target.role !== "subgrade" || target.expect === "empty") continue;
    const key = cellKey(target.x, target.y, target.z);
    if (observedCellStatuses[key] !== undefined) continue;
    const aboveKey = cellKey(target.x, target.y + 1, target.z);
    const aboveTarget = wholeCellByKey.get(aboveKey);
    const abovePlannedEmpty = aboveTarget?.expect === "empty";
    const coveredByObservedSolid = !abovePlannedEmpty && observedSolidKeys.has(aboveKey);
    const coveredByBlueprintSolid = aboveTarget !== undefined &&
      aboveTarget.expect !== "empty" &&
      !nonSupportingLabels?.has(aboveTarget.expect) &&
      observedCellStatuses[aboveKey] === "matched";
    if (coveredByObservedSolid || coveredByBlueprintSolid) {
      buriedSubgradeKeys.add(key);
    }
  }
  for (const target of wholeBlueprint.cells) {
    if (target.expect === "empty") continue;
    const key = cellKey(target.x, target.y, target.z);
    if (buriedSubgradeKeys.has(key)) continue;
    const canonicalExpect = equivalentPlaceWithByTarget?.get(target.expect) ?? target.expect;
    const prior = materials.get(canonicalExpect);
    const total = (prior?.total ?? 0) + 1;
    const matched = (prior?.matched ?? 0) + Number(observedCellStatuses[key] === "matched");
    materials.set(canonicalExpect, { total, matched, remaining: total - matched });
  }

  const completion = evaluateCompletionReadiness(
    wholeBlueprint, observedCellStatuses, observedInPlaceTransforms, observedMap, observedSolidKeys,
    nonSupportingLabels, buriedSubgradeKeys,
  );
  const data = {
    operation: "reconcile",
    blueprintId: record.blueprintId,
    revision: record.revision,
    status: overall.matched === wholeBlueprint.cells.length && record.status !== "abandoned"
      ? "completed" : record.status ?? "planned",
    ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
    title: record.title,
    bounds: record.bounds,
    complete,
    canComplete: completion.canComplete,
    ...(complete
      ? {
          note: scoped ? "All cells in scope matched." : "All blueprint cells matched.",
        }
      : {}),
    counts: {
      total: record.cells.length,
      ...scopedCounts,
    },
    materialProgress: Object.fromEntries(materials),
    ...(phaseProgress.length === 0 ? {} : { phaseProgress }),
    ...(resumePhase === undefined ? {} : { resumePhase }),
    constructionAnalysis: {
      counts: {
        readyNow: readyNow.length,
        needsVantage: needsVantage.length,
        waitingOnBlueprint: waitingOnBlueprint.length,
        needsTemporarySupport: disconnectedMissing.length,
      },
      readyNow: readyNow.slice(0, maxItems),
      needsVantage: needsVantage.slice(0, maxItems),
      waitingOnBlueprint: waitingOnBlueprint.slice(0, maxItems),
      needsTemporarySupport: disconnectedMissing
        .slice(0, maxItems)
        .map(({ x, y, z, expect, allowedFaces }) => ({
          x, y, z, expect,
          ...(allowedFaces === undefined ? {} : { allowedFaces }),
        })),
      ...(temporarySupportCandidates.length === 0
        ? {}
        : { temporarySupportCandidates }),
      ...(layerGuide.length === 0 ? {} : { layerGuide }),
    },
    missing: missing.slice(0, maxItems),
    misplaced: misplaced.slice(0, maxItems),
    unobserved: unobserved.slice(0, maxItems),
    truncated:
      missing.length > maxItems ||
      misplaced.length > maxItems ||
      unobserved.length > maxItems ||
      layerGuideTruncated,
  };
  return {
    data, observedCellStatuses, observedInPlaceTransforms, overall, completion,
    geometry: {
      actorPosition, actorEyePosition, reachLimit, observedMap, observedSolidKeys,
      allowedFacesByKey, autoSpawnedPartnerKeys,
      missing, misplaced, unobserved, readyNow, needsVantage,
    },
  };
}

type ReconcilePayload = ReturnType<typeof reconcileBlueprint>["data"] & {
  readonly canComplete: boolean;
  readonly status: SpatialBlueprintLifecycleStatus;
  readonly statusReason?: string;
};

interface CompactLayerGuideEntry {
  readonly y: number;
  readonly minEyeYForUpFace: number;
  readonly upFaceVisibleFromCurrentEye?: boolean;
  readonly targetCount: number;
  readonly requiredEmptyCount?: number;
  readonly temporarySupportCount?: number;
}

const RECONCILE_BUDGET_SAMPLE_LIMITS = [12, 6, 3, 0] as const;

function fitsResponseBudget(value: unknown, maxResponseBytes: number): boolean {
  return Buffer.byteLength(JSON.stringify(value), "utf8") <= maxResponseBytes;
}

function fitReconcileResponseToBudget(
  payload: ReconcilePayload,
  maxResponseBytes: number,
): Record<string, unknown> {
  if (fitsResponseBudget(payload, maxResponseBytes)) return payload;

  const { constructionAnalysis } = payload;
  const compactLayerGuide: readonly CompactLayerGuideEntry[] | undefined =
    constructionAnalysis.layerGuide?.map((entry) => {
      const requiredEmptyCount =
        entry.totalRequiredEmptyCells ?? entry.requiredEmptyCells?.length;
      const temporarySupportCount =
        entry.totalTemporarySupportCells ?? entry.temporarySupportCells?.length;
      return {
        y: entry.y,
        minEyeYForUpFace: entry.minEyeYForUpFace,
        ...(entry.upFaceVisibleFromCurrentEye === undefined
          ? {}
          : { upFaceVisibleFromCurrentEye: entry.upFaceVisibleFromCurrentEye }),
        targetCount: entry.totalTargets ?? entry.targets.length,
        ...(requiredEmptyCount !== undefined && requiredEmptyCount > 0
          ? { requiredEmptyCount }
          : {}),
        ...(temporarySupportCount !== undefined && temporarySupportCount > 0
          ? { temporarySupportCount }
          : {}),
      };
    });

  let candidate: Record<string, unknown> = payload;
  if (compactLayerGuide !== undefined) {
    candidate = {
      ...payload,
      constructionAnalysis: {
        ...constructionAnalysis,
        layerGuide: compactLayerGuide,
      },
      truncated: true,
    };
    if (fitsResponseBudget(candidate, maxResponseBytes)) return candidate;
  }

  for (const limit of RECONCILE_BUDGET_SAMPLE_LIMITS) {
    candidate = {
      ...payload,
      ...(payload.resumePhase === undefined
        ? {}
        : {
            resumePhase: {
              ...payload.resumePhase,
              remainingCells: payload.resumePhase.remainingCells.slice(0, limit),
            },
          }),
      constructionAnalysis: {
        ...constructionAnalysis,
        readyNow: constructionAnalysis.readyNow.slice(0, limit),
        needsVantage: constructionAnalysis.needsVantage.slice(0, limit),
        waitingOnBlueprint: constructionAnalysis.waitingOnBlueprint.slice(0, limit),
        needsTemporarySupport: constructionAnalysis.needsTemporarySupport.slice(0, limit),
        ...(constructionAnalysis.temporarySupportCandidates === undefined
          ? {}
          : {
              temporarySupportCandidates:
                constructionAnalysis.temporarySupportCandidates.slice(0, limit),
            }),
        ...(compactLayerGuide === undefined ? {} : { layerGuide: compactLayerGuide }),
      },
      missing: payload.missing.slice(0, limit),
      misplaced: payload.misplaced.slice(0, limit),
      unobserved: payload.unobserved.slice(0, limit),
      truncated: true,
    };
    if (fitsResponseBudget(candidate, maxResponseBytes)) return candidate;
  }

  return candidate;
}

function findCandidateVantages(
  geometry: ReturnType<typeof reconcileBlueprint>["geometry"],
  cellByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  excludeKeys?: ReadonlySet<string>,
) {
  const { actorPosition, observedMap, observedSolidKeys, allowedFacesByKey, autoSpawnedPartnerKeys, missing, misplaced, unobserved } = geometry;
  const keep = (cell: SpatialCellCoord) => excludeKeys === undefined || !excludeKeys.has(cellKey(cell.x, cell.y, cell.z));
  const remaining = [
    ...missing.flatMap((cell) => cell.sealed || autoSpawnedPartnerKeys.has(cellKey(cell.x, cell.y, cell.z)) || !keep(cell) ? [] : [{ ...cell, kind: "missing" as const }]),
    ...misplaced.flatMap((cell) => keep(cell) ? [{ ...cell, kind: "misplaced" as const }] : []),
    ...unobserved.flatMap((cell) => keep(cell) ? [{ ...cell, kind: "unobserved" as const }] : []),
  ];
  if (remaining.length === 0 || observedSolidKeys.size === 0) {
    return { candidateVantages: [], stepReachableVantage: undefined };
  }
  const vantageReach = geometry.reachLimit ?? 4.2;
  const comfortableReach = Math.max(1.5, vantageReach - 0.5);
  // Include the neighborhood for stance eligibility and any cell
  // whose face can be reached from the candidate eye.
  const searchReach = Math.max(vantageReach, 4.2);
  const horizontal = Math.max(4, Math.floor(searchReach + 0.5));
  const minY = Math.min(-3, Math.ceil(1.62 - searchReach - 1));
  const maxY = Math.max(3, Math.floor(1.62 + searchReach));
  const { min, max } = buildBlueprintMetadata(remaining).bounds;
  const lowX = min.x - horizontal, highX = max.x + horizontal;
  const lowY = min.y - maxY - 1, highY = max.y - minY + 1; // include headroom and footing
  const lowZ = min.z - horizontal, highZ = max.z + horizontal;
  const exactOffsets = [lowX, highX, lowY, highY, lowZ, highZ].every(Number.isSafeInteger);
  const searchVolume = (2 * horizontal + 1) ** 2 * (maxY - minY + 1);
  // Small target sets historically count every reachable face once a stance is eligible.
  // A face sample lies 0.001 outside its cell and can fall just across the integer window.
  const fringe = remaining.length <= searchVolume ? 1 : 0;
  const width = 2 * (horizontal + fringe) + 1, height = maxY - minY + 1 + 2 * fringe;
  const buckets = new Map<string, typeof remaining>();
  const intersectingBuckets = (low: number, high: number, size: number) => {
    const first = Math.floor(low / size), last = Math.floor(high / size);
    return first === last ? [first] : [first, last];
  };
  for (const target of exactOffsets ? remaining : []) {
    const xs = intersectingBuckets(target.x - horizontal - fringe, target.x + horizontal + fringe, width);
    const ys = intersectingBuckets(target.y - maxY - fringe, target.y - minY + fringe, height);
    const zs = intersectingBuckets(target.z - horizontal - fringe, target.z + horizontal + fringe, width);
    for (const bx of xs) {
      for (const by of ys) {
        for (const bz of zs) {
          const key = cellKey(bx, by, bz);
          const bucket = buckets.get(key);
          if (bucket === undefined) buckets.set(key, [target]);
          else bucket.push(target);
        }
      }
    }
  }

  // Numeric columns serve both stance checks and every voxel crossed by a visibility ray.
  // True is supporting solid, false is confirmed clearance, and absent is neither.
  const columns = new Map<number, Map<number, Map<number, boolean>>>();
  const clearCells: SpatialCellCoord[] = [];
  const indexCell = (key: string, cell: SpatialBlueprintObservedCell) => {
    const solid = observedSolidKeys.has(key);
    if (!solid && (cell.status !== "observed" || !cell.empty || (cellByKey.get(key)?.expect ?? "empty") !== "empty")) return;
    let byZ = columns.get(cell.x);
    if (byZ === undefined) {
      byZ = new Map();
      columns.set(cell.x, byZ);
    }
    let column = byZ.get(cell.z);
    if (column === undefined) {
      column = new Map();
      byZ.set(cell.z, column);
    }
    column.set(cell.y, solid);
    if (!solid) clearCells.push(cell);
  };
  const nx = highX - lowX + 1, ny = highY - lowY + 1, nz = highZ - lowZ + 1;
  if (exactOffsets && nx * ny * nz < observedMap.size) {
    for (let dx = 0; dx < nx; dx++) {
      for (let dz = 0; dz < nz; dz++) {
        for (let dy = 0; dy < ny; dy++) {
          const key = cellKey(lowX + dx, lowY + dy, lowZ + dz);
          const cell = observedMap.get(key);
          if (cell !== undefined) indexCell(key, cell);
        }
      }
    }
  } else {
    for (const [key, cell] of observedMap) {
      if (!exactOffsets || (cell.x >= lowX && cell.x <= highX && cell.y >= lowY && cell.y <= highY &&
        cell.z >= lowZ && cell.z <= highZ)) indexCell(key, cell);
    }
  }

  const solidAt: SolidAt = (x, y, z) => columns.get(x)?.get(z)?.get(y) === true;
  // Beyond safe integers several distinct offsets can address the same cell. Keep the
  // original neighborhood multiplicity for records already stored at those coordinates.
  const roundedTargets = !exactOffsets && !fringe
    ? new Map(remaining.map((target) => [cellKey(target.x, target.y, target.z), target])) : undefined;
  const candidateVantages = [];
  for (const { x, y, z } of clearCells) {
    const column = columns.get(x)!.get(z)!;
    if (column.get(y + 1) !== false || column.get(y - 1) !== true) continue;
    let nearby = exactOffsets
      ? buckets.get(cellKey(Math.floor(x / width), Math.floor(y / height), Math.floor(z / width)))
      : remaining;
    if (roundedTargets !== undefined) {
      nearby = [];
      for (let dx = -horizontal; dx <= horizontal; dx++) {
        for (let dy = minY; dy <= maxY; dy++) {
          for (let dz = -horizontal; dz <= horizontal; dz++) {
            const target = roundedTargets.get(cellKey(x + dx, y + dy, z + dz));
            if (target !== undefined) nearby.push(target);
          }
        }
      }
    }
    if (nearby === undefined) continue;
    const eye = { x: x + 0.5, y: y + 1.62, z: z + 0.5 };
    const canReach = (target: typeof remaining[number], reach: number) => target.kind === "missing"
      ? findPlacementSupport(
          target, solidAt, eye, reach, allowedFacesByKey.get(cellKey(target.x, target.y, target.z)),
        ) !== undefined
      : canSeeClearFace(target, eye, solidAt, reach);
    let eligible = false;
    let reachableTargets = 0;
    let comfortableTargets = 0;
    for (const target of nearby) {
      const dx = Math.abs(target.x - x), dy = target.y - y, dz = Math.abs(target.z - z);
      if (dx <= horizontal && dz <= horizontal && dy >= minY && dy <= maxY) eligible = true;
      else if (exactOffsets && (!fringe || dx > horizontal + 1 || dz > horizontal + 1 || dy < minY - 1 || dy > maxY + 1)) continue;
      if (!canReach(target, vantageReach)) continue;
      reachableTargets++;
      if (canReach(target, comfortableReach)) comfortableTargets++;
    }
    if (eligible && reachableTargets > 0) candidateVantages.push({
      x, y, z, reachableTargets, comfortableTargets,
      ...(actorPosition === undefined ? {} : {
        distanceFromActor: pointDistance(actorPosition, { x: x + 0.5, y, z: z + 0.5 }),
      }),
    });
  }
  candidateVantages.sort((left, right) =>
    right.reachableTargets - left.reachableTargets ||
    right.comfortableTargets - left.comfortableTargets ||
    (left.distanceFromActor ?? 0) - (right.distanceFromActor ?? 0) ||
    left.y - right.y || left.x - right.x || left.z - right.z
  );
  const top = candidateVantages.slice(0, 3);
  const actorFloorY = actorPosition === undefined ? undefined : Math.floor(actorPosition.y);
  const stepReachableVantage =
    actorFloorY !== undefined &&
    top.length > 0 &&
    !top.some((vantage) => Math.abs(vantage.y - actorFloorY) <= 1)
      ? candidateVantages.find((vantage) => Math.abs(vantage.y - actorFloorY) <= 1)
      : undefined;
  const publicVantage = ({ comfortableTargets, ...vantage }: typeof top[number]) => vantage;
  return {
    candidateVantages: top.map(publicVantage),
    stepReachableVantage: stepReachableVantage === undefined ? undefined : publicVantage(stepReachableVantage),
  };
}

function lastMaterialProgress(
  record: SpatialBlueprintRecord,
  equivalentPlaceWithByTarget: ReadonlyMap<string, string>,
): Readonly<Record<string, SpatialMaterialProgress>> {
  const progress = record.progress?.materialProgress ?? Object.fromEntries(
    Object.entries(record.countsByExpect)
      .filter(([material]) => material !== "empty")
      .map(([material, total]) => [material, { total, matched: 0, remaining: total }])
  );
  const canonical = new Map<string, SpatialMaterialProgress>();
  for (const [label, { total, matched, remaining }] of Object.entries(progress)) {
    const material = equivalentPlaceWithByTarget.get(label) ?? label;
    const prior = canonical.get(material);
    canonical.set(material, {
      total: total + (prior?.total ?? 0), matched: matched + (prior?.matched ?? 0),
      remaining: remaining + (prior?.remaining ?? 0),
    });
  }
  return Object.fromEntries(canonical);
}

function formatIntegrityStatusReason(input: {
  readonly baselineSolidCount: number;
  readonly breachedSolidCount: number;
  readonly missingCounts: ReadonlyMap<string, number>;
  readonly obstructedEmptyCount: number;
  readonly obstructionCounts?: ReadonlyMap<string, number>;
  readonly solidDegraded: boolean;
  readonly clearanceDegraded: boolean;
}): string {
  const {
    baselineSolidCount, breachedSolidCount, missingCounts,
    obstructedEmptyCount, obstructionCounts, solidDegraded, clearanceDegraded,
  } = input;
  const integrityRatio = baselineSolidCount === 0 ? 1 : (baselineSolidCount - breachedSolidCount) / baselineSolidCount;
  const materials = [...missingCounts].map(([label, count]) => `${label} x${count}`).join(", ");
  const structural = `Observed structural damage: ${breachedSolidCount}/${baselineSolidCount} intact solid cells breached`;
  const obstructionMaterials = obstructionCounts === undefined
    ? ""
    : [...obstructionCounts].map(([label, count]) => `${label} x${count}`).join(", ");
  const clearance = obstructionMaterials.length > 0
    ? `${obstructedEmptyCount} required empty cell(s) blocked (${obstructionMaterials})`
    : `${obstructedEmptyCount} required empty cell(s) blocked`;
  let reason = solidDegraded
    ? `${structural} (${(integrityRatio * 100).toFixed(1)}% intact${materials.length > 0 ? `; missing ${materials}` : ""})`
    : `Observed clearance obstruction: ${clearance}`;
  if (solidDegraded && clearanceDegraded) {
    reason = `${structural} (missing ${materials}); ${clearance}`;
    // Keep both counts visible when long material lists exceed the status reason budget.
    if (reason.length > 300) reason = `${structural} (missing ${materials.slice(0, 150)}); ${clearance}`;
  }
  return reason.slice(0, 300);
}

function reconciliationProgress(
  record: SpatialBlueprintRecord,
  { data, observedCellStatuses, observedInPlaceTransforms, overall, completion }: ReturnType<typeof reconcileBlueprint>,
  now: number,
  equivalentPlaceWithByTarget?: ReadonlyMap<string, string>,
): SpatialBlueprintProgress {
  const status = record.status === "abandoned" || record.status === "completed" ? record.status
    : overall.matched === record.cells.length ? "completed" : record.status ?? "in_progress";
  const existingBaseline = record.progress?.completionBaseline;
  const priorReason = record.statusReason ?? record.progress?.statusReason;
  let statusReason: string | undefined = status === "completed" && record.status !== "completed" &&
    isIntegrityStatusReason(priorReason) ? undefined : record.statusReason;
  if (status === "in_progress" && isIntegrityStatusReason(priorReason) && existingBaseline !== undefined) {
    const intactSet = new Set(existingBaseline.intactSolidKeys);
    const missingCounts = new Map<string, number>();
    let breachedSolidCount = 0;
    const hadClearance = priorReason?.startsWith("Observed clearance obstruction:") === true ||
      priorReason?.includes("required empty cell(s) blocked") === true;
    let obstructedEmptyCount = 0;
    for (const { x, y, z, expect } of record.cells) {
      const key = cellKey(x, y, z);
      const cellStatus = observedCellStatuses[key];
      if (expect === "empty") {
        if (hadClearance && cellStatus === "misplaced") obstructedEmptyCount += 1;
        continue;
      }
      if (!intactSet.has(key)) continue;
      if (cellStatus === "missing" || (cellStatus === "misplaced" && observedInPlaceTransforms[key] === true)) {
        breachedSolidCount += 1;
        const canonicalExpect = equivalentPlaceWithByTarget?.get(expect) ?? expect;
        missingCounts.set(canonicalExpect, (missingCounts.get(canonicalExpect) ?? 0) + 1);
      }
    }
    const solidDegraded = breachedSolidCount > 0 || (obstructedEmptyCount === 0 && intactSet.size > 0);
    statusReason = formatIntegrityStatusReason({
      baselineSolidCount: intactSet.size,
      breachedSolidCount,
      missingCounts,
      obstructedEmptyCount,
      solidDegraded,
      clearanceDegraded: obstructedEmptyCount > 0,
    });
  }
  const completionBaseline =
    status === "completed" && overall.matched === record.cells.length &&
    (existingBaseline === undefined || existingBaseline.uncompletedBaseline === true)
      ? {
          completedAt: now,
          intactSolidKeys: [...completion.matchedKeys].sort(),
          matchedSolidCount: completion.counts.matchedSolids,
          toleratedWrongMaterialCount: 0,
          toleratedOccupiedEmptyCount: 0,
        }
      : existingBaseline;
  return {
    blueprintId: record.blueprintId,
    revision: record.revision,
    status,
    ...(statusReason === undefined ? {} : { statusReason }),
    ...(data.resumePhase === undefined ? {} : { currentPhaseId: data.resumePhase.phaseId }),
    lastReconciledAt: now,
    totalCells: record.cells.length,
    matchedCells: overall.matched,
    missingCells: overall.missing,
    misplacedCells: overall.misplaced,
    unobservedCells: overall.unobserved,
    materialProgress: data.materialProgress,
    observedCellStatuses,
    ...(Object.keys(observedInPlaceTransforms).length === 0 ? {} : { observedInPlaceTransforms }),
    ...(completionBaseline === undefined ? {} : { completionBaseline }),
    ...(data.phaseProgress === undefined ? {} : { phases: data.phaseProgress }),
    updatedAt: now,
  };
}

/** Checks structural targets and exposed clearances against fresh evidence, excluding declared crops. */
export function auditBlueprintIntegrity(
  record: SpatialBlueprintRecord,
  observations: readonly SpatialBlueprintObservedCell[],
  options: BlueprintObservationRules & {
    readonly clock?: () => number;
    readonly ignoreClearance?: boolean;
    readonly cultivationRules?: CompiledBlueprintCultivationRules;
  } = {},
): BlueprintIntegrityAuditResult {
  const solids = record.cells.filter((cell) => cell.expect !== "empty" && !options.cultivationRules?.crops.has(cell.expect));
  const savedKeys = new Set(record.progress?.completionBaseline?.intactSolidKeys);
  const prior = record.progress?.observedCellStatuses;
  const priorTransforms = record.progress?.observedInPlaceTransforms;
  const confirmed = solids.filter(({ x, y, z }) => {
    const key = cellKey(x, y, z);
    if (savedKeys.size > 0) return savedKeys.has(key);
    const status = prior?.[key];
    return status === "matched" || (status === "misplaced" && priorTransforms?.[key] !== true);
  });
  const baseline = savedKeys.size > 0 || confirmed.length > 0 ? confirmed : solids;
  const baselineSolidCount = baseline.length;
  const observed = new Map(observations.filter((obs) => obs.status === "observed")
    .map((obs) => [cellKey(obs.x, obs.y, obs.z), obs]));
  const breachedCells = baseline.filter((target) => {
    const obs = observed.get(cellKey(target.x, target.y, target.z));
    if (obs === undefined) return false;
    return obs.empty || isNonSourceObservedFluid(target, obs, options.fluidLabels) ||
      isObservedFluidOccupyingNonFluidTarget(target, obs, options.fluidLabels) || (obs.actual !== null &&
      !matchesSolidBlueprintCell(target, obs.actual, options.equivalentMaterials, options.subgradeMaterials) &&
      canTransformInPlace(options.inPlaceTransformations, obs.actual, target.expect));
  });
  const breachedSolidCount = breachedCells.length;
  const integrityRatio = baselineSolidCount === 0 ? 1 : (baselineSolidCount - breachedSolidCount) / baselineSolidCount;
  const solidDegraded = breachedSolidCount >= minBreachesForDegradation(baselineSolidCount);
  const missingCounts = new Map<string, number>();
  for (const { expect } of breachedCells) {
    const canonicalExpect = options.equivalentPlaceWithByTarget?.get(expect) ?? expect;
    missingCounts.set(canonicalExpect, (missingCounts.get(canonicalExpect) ?? 0) + 1);
  }
  const missingByMaterial = Object.fromEntries(missingCounts);
  const observedSolidKeys = new Set([...observed].filter(([, obs]) => !obs.empty && obs.actual !== "empty" &&
    !(obs.actual !== null && options.nonSupportingLabels?.has(obs.actual))).map(([key]) => key));
  const { verticalHeadroomKeys, stepHeadroomKeys } = classifyVerticalHeadroomEmptyKeys(record.cells, options.nonSupportingLabels);
  const obstructionCounts = new Map<string, number>();
  let obstructedVerticalHeadroomCount = 0;
  let obstructedStepHeadroomCount = 0;
  const obstructedEmptyCells = options.ignoreClearance === true ? [] : record.cells.flatMap((target) => {
    if (target.expect !== "empty") return [];
    const key = cellKey(target.x, target.y, target.z);
    const obs = observed.get(key);
    if (!obs || !observedSolidKeys.has(key) || (obs.actual !== null && options.toleratedEmptyLabels?.has(obs.actual)) ||
      isCellSealed(target, observedSolidKeys)) return [];
    const headroom = verticalHeadroomKeys.has(key);
    const toleratedPriorClearance =
      record.progress?.completionBaseline !== undefined &&
      (record.status === "completed" || record.progress.completionBaseline.toleratedOccupiedEmptyCount > 0) &&
      prior?.[key] === "misplaced";
    if (!headroom && toleratedPriorClearance) return [];
    if (headroom) obstructedVerticalHeadroomCount++;
    if (stepHeadroomKeys.has(key)) obstructedStepHeadroomCount++;
    const actual = obs.actual ?? "unknown";
    obstructionCounts.set(actual, (obstructionCounts.get(actual) ?? 0) + 1);
    return [{ ...target, actual }];
  });
  const obstructedEmptyCount = obstructedEmptyCells.length;
  const clearanceDegraded = options.ignoreClearance !== true && (obstructedStepHeadroomCount > 0 ||
    obstructedVerticalHeadroomCount >= (verticalHeadroomKeys.size <= 8 ? 1 : 2) ||
    obstructedEmptyCount >= (record.emptyCount <= 6 ? 2 : Math.min(8, Math.max(3, Math.ceil(record.emptyCount * 0.15)))));
  const degraded = solidDegraded || clearanceDegraded;
  const result = { degraded, baselineSolidCount, breachedSolidCount, integrityRatio, breachedCells, missingByMaterial,
    ...(obstructedEmptyCount > 0 ? { obstructedEmptyCount, obstructedEmptyCells, obstructedByMaterial: Object.fromEntries(obstructionCounts) } : {}),
  };
  if (!degraded) return result;

  const reconciliation = reconcileBlueprint(record, {}, readBlueprintObservations({}, observed.values()), record, options, true);
  const statusReason = formatIntegrityStatusReason({
    baselineSolidCount,
    breachedSolidCount,
    missingCounts,
    obstructedEmptyCount,
    obstructionCounts,
    solidDegraded,
    clearanceDegraded,
  });
  const completionBaseline = record.progress?.completionBaseline ?? {
    completedAt: record.updatedAt,
    intactSolidKeys: baseline.map(({ x, y, z }) => cellKey(x, y, z)).sort(),
    matchedSolidCount: solids.filter(({ x, y, z }) => prior?.[cellKey(x, y, z)] === "matched").length,
    toleratedWrongMaterialCount: solids.filter(({ x, y, z }) => prior?.[cellKey(x, y, z)] === "misplaced").length,
    toleratedOccupiedEmptyCount: record.cells.filter(({ x, y, z, expect }) =>
      expect === "empty" && prior?.[cellKey(x, y, z)] === "misplaced").length,
    ...(options.ignoreClearance === true ? { uncompletedBaseline: true as const } : {}),
  };
  return {
    ...result,
    progress: {
      ...reconciliationProgress(record, reconciliation, (options.clock ?? Date.now)(), options.equivalentPlaceWithByTarget),
      status: "in_progress",
      statusReason,
      completionBaseline,
    },
  };
}

export interface BlueprintCultivationSummary {
  readonly substrateTotal: number;
  readonly observedSubstrateCount: number;
  readonly bareCount: number;
  readonly bareCoords: readonly SpatialCellCoord[];
  /** Shared substrate label when all observed bare cells use one substrate. */
  readonly bareSubstrateLabel?: string;
  /** Declared planting items compatible with the observed bare substrate(s). */
  readonly plantableItems: readonly string[];
  readonly matureCount: number;
  readonly matureByCrop: Readonly<Record<string, number>>;
  readonly growingCount: number;
  readonly unverifiedStageCount: number;
  readonly minorMissingCount: number;
  readonly minorMissingCells: readonly (SpatialCellCoord & { readonly expect: string })[];
  readonly minorObstructedCount?: number;
  readonly minorObstructedCells?: readonly (SpatialCellCoord & { readonly actual: string })[];
}

/** Summarizes directly observed substrate, crop stages, and breaches below the reopening threshold. */
export function summarizeBlueprintCultivation(
  record: SpatialBlueprintRecord,
  observations: readonly SpatialBlueprintObservedCell[],
  options: BlueprintObservationRules & {
    readonly cultivationRules?: CompiledBlueprintCultivationRules;
    /** Integrity result for this record, observation window and rules. */
    readonly audit?: BlueprintIntegrityAuditResult;
  } = {},
): BlueprintCultivationSummary {
  let substrateTotal = 0;
  let observedSubstrateCount = 0;
  let bareCount = 0;
  let matureCount = 0;
  let growingCount = 0;
  let unverifiedStageCount = 0;
  const bareCoords: SpatialCellCoord[] = [];
  const bareSubstrates = new Set<string>();
  const matureByCrop = new Map<string, number>();
  const { cultivationRules, equivalentPlaceWithByTarget } = options;
  if (cultivationRules !== undefined) {
    const observedByKey = new Map(observations.filter(({ status }) => status === "observed")
      .map((cell) => [cellKey(cell.x, cell.y, cell.z), cell] as const));
    for (const { x, y, z, expect } of record.cells) {
      if (!cultivationRules.substrateLabels.has(expect)) continue;
      substrateTotal++;
      const substrate = observedByKey.get(cellKey(x, y, z));
      if (substrate === undefined || substrate.empty || substrate.actual !== expect) continue;
      observedSubstrateCount++;
      const above = observedByKey.get(cellKey(x, y + 1, z));
      if (above === undefined) continue;
      if (above.empty || above.actual === "empty") {
        bareCount++;
        bareSubstrates.add(expect);
        if (bareCoords.length < 32) bareCoords.push({ x, y, z });
        continue;
      }
      const crop = above.actual === null ? undefined : cultivationRules.crops.get(above.actual);
      if (crop === undefined) continue;
      if (crop.property !== undefined) {
        if (above.properties === undefined || !Object.prototype.hasOwnProperty.call(above.properties, crop.property)) {
          unverifiedStageCount++;
          continue;
        }
        if (String(above.properties[crop.property]) !== String(crop.matureValue)) {
          growingCount++;
          continue;
        }
      }
      matureCount++;
      matureByCrop.set(crop.crop, (matureByCrop.get(crop.crop) ?? 0) + 1);
    }
  }

  let compatiblePlantables: readonly string[] = Object.freeze([]);
  if (bareCount > 0 && cultivationRules !== undefined) {
    const matched = new Set<string>();
    for (const sub of bareSubstrates) {
      for (const item of cultivationRules.plantableItemsBySubstrate.get(sub) ?? []) {
        matched.add(item);
      }
    }
    compatiblePlantables = Object.freeze([...matched]);
  }
  const bareSubstrateLabel = bareSubstrates.size === 1 ? [...bareSubstrates][0] : undefined;

  const audit = options.audit ?? auditBlueprintIntegrity(record, observations, options);
  const minorMissingCount = audit.degraded ? 0 : audit.breachedSolidCount;
  const minorMissingCells = minorMissingCount === 0 ? [] : audit.breachedCells.slice(0, 4)
    .map(({ x, y, z, expect }) => ({ x, y, z, expect: equivalentPlaceWithByTarget?.get(expect) ?? expect }));
  return {
    substrateTotal, observedSubstrateCount, bareCount, bareCoords,
    ...(bareSubstrateLabel === undefined ? {} : { bareSubstrateLabel }),
    matureCount,
    plantableItems: compatiblePlantables,
    matureByCrop: Object.fromEntries(matureByCrop), growingCount, unverifiedStageCount, minorMissingCount, minorMissingCells,
    ...(!audit.degraded && audit.obstructedEmptyCells?.length ? {
      minorObstructedCount: audit.obstructedEmptyCells.length,
      minorObstructedCells: audit.obstructedEmptyCells.slice(0, 4).map(({ x, y, z, actual }) => ({ x, y, z, actual })),
    } : {}),
  };
}

export const FACILITY_APRON_WIDTH = 6;
export const MIN_FACILITY_APRON_FOOTPRINT = 25;
export const MIN_FACILITY_APRON_SOLIDS = 25;

export function isFacilityApronEligible(
  record: Pick<SpatialBlueprintRecord, "status" | "bounds" | "solidCount">,
): boolean {
  const { min, max } = record.bounds;
  const footprint = (max.x - min.x + 1) * (max.z - min.z + 1);
  return record.status === "completed" &&
    ((footprint >= MIN_FACILITY_APRON_FOOTPRINT && record.solidCount >= MIN_FACILITY_APRON_SOLIDS) ||
      (record.solidCount >= 4 && (max.y - min.y + 1 >= 3 || footprint >= 6)));
}

export interface FacilityApronRoughnessOptions {
  readonly apronWidth?: number;
  readonly nonSupportingLabels?: ReadonlySet<string>;
  readonly fluidLabels?: ReadonlySet<string>;
  /** Fixture/workstation/container labels exempt from pillar and floating-remnant classification. */
  readonly toleratedEmptyLabels?: ReadonlySet<string>;
}

export interface FacilityApronMaterialCell extends SpatialCellCoord {
  readonly material?: string;
}

export interface FacilityApronPitPatch {
  readonly bounds: SpatialBlueprintBounds;
  readonly pitColumns: number;
  readonly rimY: number;
  readonly fillCellsEstimate: number;
}

export interface FacilityApronRoughnessSummary {
  readonly eligible: boolean;
  readonly apronWidth: number;
  readonly observedApronColumns: number;
  readonly pitCount: number;
  readonly pillarCount: number;
  readonly floatingRemnantCount: number;
  readonly pitSampleCoords: readonly SpatialCellCoord[];
  readonly pillarSampleCoords: readonly FacilityApronMaterialCell[];
  readonly floatingSampleCoords: readonly FacilityApronMaterialCell[];
  readonly priorityPatch?: FacilityApronPitPatch;
  readonly patches?: readonly FacilityApronPitPatch[];
}

/** Summarizes observed surface geometry around a completed facility. */
export function summarizeFacilityApronTerrain(
  record: SpatialBlueprintRecord,
  allRecords: readonly SpatialBlueprintRecord[],
  observations: readonly SpatialBlueprintObservedCell[],
  options?: FacilityApronRoughnessOptions,
): FacilityApronRoughnessSummary {
  return summarizeApronTerrain(record, allRecords, observations, isFacilityApronEligible(record), options).summary;
}

/** Summarizes the terrain around a point where the actor stands. */
export function summarizeAnchorApronTerrain(
  anchor: { readonly anchorId: string; readonly label: string; readonly coord: SpatialCellCoord; readonly spaceId?: string },
  allRecords: readonly SpatialBlueprintRecord[],
  observations: readonly SpatialBlueprintObservedCell[],
  options?: FacilityApronRoughnessOptions,
): FacilityApronRoughnessSummary {
  const { x, y, z } = anchor.coord;
  const sill = { x, y: y - 1, z };
  const bounds = { min: sill, max: { x, y: y + 1, z } };
  const coveredByFacility = allRecords.some((record) => {
    if (!isFacilityApronEligible(record) || !sharesBlueprintSpace(anchor.spaceId, record.spaceId)) return false;
    const { min, max } = record.bounds;
    return Math.max(min.x - x, x - max.x, min.y - y, y - max.y, min.z - z, z - max.z, 0) <= 2;
  });
  return summarizeApronTerrain({ bounds, cells: [], spaceId: anchor.spaceId },
    allRecords, observations, !coveredByFacility, { ...options, pointSill: sill }).summary;
}

function sharesBlueprintSpace(left: string | undefined, right: string | undefined): boolean {
  return left === undefined || right === undefined || right === left;
}

const GRADING_APRON_WIDTH = 4;

function gradingObservationBounds({ min, max }: SpatialBlueprintBounds): SpatialBlueprintBounds {
  return {
    min: { x: min.x - GRADING_APRON_WIDTH, y: min.y - 5, z: min.z - GRADING_APRON_WIDTH },
    max: { x: max.x + GRADING_APRON_WIDTH, y: Math.min(max.y + 2, min.y + 4), z: max.z + GRADING_APRON_WIDTH },
  };
}

function summarizeApronTerrain(
  record: Pick<SpatialBlueprintRecord, "bounds" | "cells" | "spaceId"> & { readonly blueprintId?: string },
  allRecords: readonly SpatialBlueprintRecord[],
  observations: Iterable<SpatialBlueprintObservedCell>,
  eligible: boolean,
  options?: FacilityApronRoughnessOptions & { pointSill?: SpatialCellCoord; fillMaterial?: string },
): { summary: FacilityApronRoughnessSummary; cells: SpatialBlueprintCell[]; undercutColumns: number } {
  const { pointSill, fillMaterial, nonSupportingLabels, fluidLabels, toleratedEmptyLabels, apronWidth = FACILITY_APRON_WIDTH } = options ?? {};
  if (!Number.isInteger(apronWidth) || apronWidth < 1 || apronWidth > 12) {
    throw new BlueprintInputError("apronWidth must be an integer in 1..12");
  }
  if (!eligible) {
    return {
      cells: [], undercutColumns: 0,
      summary: {
        eligible: false, apronWidth, observedApronColumns: 0,
        pitCount: 0, pillarCount: 0, floatingRemnantCount: 0,
        pitSampleCoords: [], pillarSampleCoords: [], floatingSampleCoords: [],
      },
    };
  }

  const { min, max } = record.bounds;
  const bandMinY = min.y - 5;
  const bandMaxY = Math.min(max.y + 2, min.y + 4);
  const columnKey = (x: number, z: number) => `${x},${z}`;
  const distance = ({ x, z }: Pick<SpatialCellCoord, "x" | "z">) =>
    Math.max(min.x - x, x - max.x, min.z - z, z - max.z, 0);
  const otherFootprints = allRecords.filter((other) =>
    other.blueprintId !== record.blueprintId && other.status !== "abandoned" &&
    sharesBlueprintSpace(record.spaceId, other.spaceId)
  );
  const footprints = [record, ...otherFootprints];
  const containsColumn = ({ min, max }: SpatialBlueprintBounds, x: number, z: number) =>
    x >= min.x && x <= max.x && z >= min.z && z <= max.z;
  const occupancy = new Map<string, "solid" | "passable">();
  const fluidKeys = new Set<string>();
  const materials = new Map<string, string>();
  const columns = new Map<string, Pick<SpatialCellCoord, "x" | "z">>();
  for (const { x, y, z, status, actual, empty } of observations) {
    if (status !== "observed" || y < bandMinY - 1 || y > bandMaxY + 1 ||
      distance({ x, z }) > apronWidth + 1) continue;
    const key = cellKey(x, y, z);
    const fluid = !empty && actual !== null && fluidLabels?.has(actual) === true;
    if (fluid) fluidKeys.add(key);
    else fluidKeys.delete(key);
    if (empty || actual === "empty" || fluid || (actual !== null && nonSupportingLabels?.has(actual))) {
      occupancy.set(key, "passable");
    } else {
      occupancy.set(key, "solid");
    }
    if (actual !== null && actual !== "empty") materials.set(key, actual);
    else materials.delete(key);
    columns.set(columnKey(x, z), { x, z });
  }

  type Surface = SpatialCellCoord & { readonly kind: "solid" | "open_drop" | "sill" | "fluid" };
  const surfaces = new Map<string, Surface>();
  const sillMinY = min.y - 1;
  const sillMaxY = min.y + 1;
  // Target cells supply sill heights even where the live read omitted the footprint.
  for (const blueprint of footprints) {
    for (const { x, y, z, expect } of blueprint.cells) {
      if (y < sillMinY || y > sillMaxY || distance({ x, z }) > apronWidth + 1 ||
        expect === "empty" || nonSupportingLabels?.has(expect) || fluidLabels?.has(expect)) continue;
      const key = columnKey(x, z);
      if (y < (surfaces.get(key)?.y ?? Infinity)) surfaces.set(key, { x, y, z, kind: "sill" });
    }
  }
  if (pointSill !== undefined) {
    surfaces.set(columnKey(pointSill.x, pointSill.z), { ...pointSill, kind: "sill" });
  }

  const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  const materialCell = (x: number, y: number, z: number): FacilityApronMaterialCell => {
    const material = materials.get(cellKey(x, y, z));
    return { x, y, z, ...(material === undefined ? {} : { material }) };
  };
  const apron: Surface[] = [];
  const floatingRemnants: FacilityApronMaterialCell[] = [];
  const targets = new Map<string, SpatialBlueprintCell>();
  const clear = (x: number, y: number, z: number) =>
    targets.set(cellKey(x, y, z), { x, y, z, expect: "empty" });
  const fillObserved = (x: number, y: number, z: number, expect: string) => {
    const key = cellKey(x, y, z);
    if (occupancy.get(key) !== "passable" || fluidKeys.has(key)) return false;
    targets.set(key, { x, y, z, expect, role: "subgrade" });
    return true;
  };
  for (const [key, { x, z }] of columns) {
    if (surfaces.has(key)) continue;
    if (footprints.some(({ bounds }) => containsColumn(bounds, x, z))) {
      for (let y = sillMaxY; y >= sillMinY; y--) {
        if (occupancy.get(cellKey(x, y, z)) !== "solid") continue;
        surfaces.set(key, { x, y, z, kind: "sill" });
        break;
      }
      continue;
    }
    const inApron = distance({ x, z }) <= apronWidth;
    const floating = new Set<number>();
    if (inApron) {
      const scanMinY = Math.max(bandMinY, min.y - 2);
      for (let y = bandMaxY; y >= scanMinY; y--) {
        if (occupancy.get(cellKey(x, y, z)) !== "solid") continue;
        const top = y;
        while (y > scanMinY && occupancy.get(cellKey(x, y - 1, z)) === "solid") y--;
        if (top - y >= 3 || occupancy.get(cellKey(x, top + 1, z)) === "solid" ||
          occupancy.get(cellKey(x, y - 1, z)) !== "passable" ||
          directions.filter(([dx, dz]) => occupancy.get(cellKey(x + dx, top, z + dz)) === "solid").length > 1
        ) continue;
        let containsFixture = false;
        if (toleratedEmptyLabels !== undefined && toleratedEmptyLabels.size > 0) {
          for (let remnant = y; remnant <= top; remnant++) {
            const mat = materials.get(cellKey(x, remnant, z));
            if (mat !== undefined && toleratedEmptyLabels.has(mat)) {
              containsFixture = true;
              break;
            }
          }
        }
        if (containsFixture) continue;
        for (let lower = y - 2; lower >= bandMinY; lower--) {
          if (occupancy.get(cellKey(x, lower, z)) !== "solid") continue;
          floatingRemnants.push(materialCell(x, top, z));
          for (let remnant = y; remnant <= top; remnant++) {
            floating.add(remnant);
            if (fillMaterial !== undefined) clear(x, remnant, z);
          }
          break;
        }
      }
    }
    let surface: Surface | undefined;
    let hasSolid = false;
    for (let y = bandMaxY; y >= bandMinY; y--) {
      if (floating.has(y)) continue;
      const key = cellKey(x, y, z);
      const solid = occupancy.get(key) === "solid";
      if (!solid && (hasSolid || !fluidKeys.has(key))) continue;
      hasSolid ||= solid;
      const above = occupancy.get(cellKey(x, y + 1, z));
      if (above === "passable" || (y === bandMaxY && above !== "solid")) {
        surface = { x, y, z, kind: solid ? "solid" : "fluid" };
        break;
      }
    }
    if (!surface && !hasSolid && [bandMinY, bandMinY + 1, bandMinY + 2].every((y) =>
      occupancy.get(cellKey(x, y, z)) === "passable"
    )) {
      surface = { x, y: bandMinY - 1, z, kind: "open_drop" };
    }
    if (surface === undefined) continue;
    surfaces.set(key, surface);
    if (inApron) apron.push(surface);
  }

  const neighbors = ({ x, z }: SpatialCellCoord) =>
    directions.map(([dx, dz]) => surfaces.get(columnKey(x + dx, z + dz)));
  const isRaisedEdge = (neighbor: Surface | undefined, y: number): neighbor is Surface =>
    neighbor !== undefined && neighbor.kind !== "open_drop" && neighbor.kind !== "fluid" && neighbor.y - y >= 2;
  const localRimY = (members: readonly Surface[]) => {
    const heights = members.flatMap((member) => neighbors(member)
      .filter((neighbor) => isRaisedEdge(neighbor, member.y))
      .map(({ y }) => y)).sort((a, b) => a - b);
    return heights[Math.floor((heights.length - 1) / 2)] ?? min.y;
  };
  const candidates = new Map(apron.filter(({ x, y, z, kind }) => kind !== "fluid" && directions.filter(([dx, dz]) => {
    for (let step = 1; step <= apronWidth; step++) {
      if (isRaisedEdge(surfaces.get(columnKey(x + dx * step, z + dz * step)), y)) return true;
    }
    return false;
  }).length >= 3).map((surface) => [columnKey(surface.x, surface.z), surface]));

  const pits: Surface[] = [];
  for (const [key, seed] of candidates) {
    const component = [seed];
    let hasAbruptEdge = false;
    candidates.delete(key);
    for (let i = 0; i < component.length; i++) {
      const member = component[i]!;
      hasAbruptEdge ||= neighbors(member).some((neighbor) => isRaisedEdge(neighbor, member.y));
      for (const [dx, dz] of directions) {
        const neighborKey = columnKey(member.x + dx, member.z + dz);
        const neighbor = candidates.get(neighborKey);
        if (neighbor === undefined) continue;
        candidates.delete(neighborKey);
        component.push(neighbor);
      }
    }
    if (!hasAbruptEdge) continue;
    const openHorizonCount = component.filter((member) => distance(member) === apronWidth &&
      directions.some(([dx, dz]) => {
        const x = member.x + dx;
        const z = member.z + dz;
        return distance({ x, z }) === apronWidth + 1 && !isRaisedEdge(surfaces.get(columnKey(x, z)), member.y);
      })).length;
    const retained = component.length > 16 && openHorizonCount >= 4
      ? component.filter((member) => distance(member) <= 2 &&
        neighbors(member).some((neighbor) => neighbor?.kind === "sill" && neighbor.y - member.y >= 2))
      : component;
    for (const member of retained) pits.push(member);
    if (fillMaterial !== undefined) {
      const targetY = Math.min(localRimY(retained), min.y);
      for (const pit of retained) {
        for (let y = Math.max(bandMinY, pit.y + 1); y <= targetY; y++) fillObserved(pit.x, y, pit.z, fillMaterial);
      }
    }
  }

  const pillars = apron.filter((surface) => {
    const { x, y, z, kind } = surface;
    if (kind !== "solid" || occupancy.get(cellKey(x, y - 1, z)) !== "solid") return false;
    if (toleratedEmptyLabels !== undefined && toleratedEmptyLabels.size > 0) {
      const topMat = materials.get(cellKey(x, y, z));
      const belowMat = materials.get(cellKey(x, y - 1, z));
      if ((topMat !== undefined && toleratedEmptyLabels.has(topMat)) ||
        (belowMat !== undefined && toleratedEmptyLabels.has(belowMat))) {
        return false;
      }
    }
    const adjacent = neighbors(surface).filter((neighbor) => neighbor !== undefined);
    return adjacent.filter((neighbor) => y - neighbor.y >= 2).length >= 3 &&
      adjacent.every((neighbor) => neighbor.y <= y);
  });
  pits.sort((a, b) => distance(a) - distance(b) || a.y - b.y || a.x - b.x || a.z - b.z);
  const nearestTallest = (a: SpatialCellCoord, b: SpatialCellCoord) =>
    distance(a) - distance(b) || b.y - a.y || a.x - b.x || a.z - b.z;
  pillars.sort(nearestTallest);
  floatingRemnants.sort(nearestTallest);

  let undercutColumns = 0;
  if (fillMaterial !== undefined) {
    const pillarKeys = new Set(pillars.map(({ x, z }) => columnKey(x, z)));
    for (const pillar of pillars) {
      const rim = neighbors(pillar).flatMap((neighbor) => neighbor !== undefined && neighbor.kind !== "open_drop" &&
        !pillarKeys.has(columnKey(neighbor.x, neighbor.z)) ? [neighbor.y] : []);
      const rimY = rim.length ? Math.max(...rim) : min.y - 1;
      for (let y = rimY + 1; y <= pillar.y; y++) {
        if (occupancy.get(cellKey(pillar.x, y, pillar.z)) === "solid") clear(pillar.x, y, pillar.z);
      }
    }
    const definedKeys = new Set(record.cells.map(({ x, y, z }) => cellKey(x, y, z)));
    for (const { x, y, z, expect } of record.cells) {
      if (y !== min.y || (x !== min.x && x !== max.x && z !== min.z && z !== max.z) ||
        expect === "empty" || nonSupportingLabels?.has(expect) || fluidLabels?.has(expect) ||
        otherFootprints.some(({ bounds }) => containsColumn(bounds, x, z))) continue;
      for (let below = y - 1; below >= y - 4; below--) {
        if (definedKeys.has(cellKey(x, below, z)) || !fillObserved(x, below, z, fillMaterial)) break;
        if (below === y - 1) undercutColumns++;
      }
    }
  }

  const patches: FacilityApronPitPatch[] = [];
  const overlapsPatch = (x0: number, x1: number, z0: number, z1: number) => patches.some(({ bounds }) =>
    x1 >= bounds.min.x && x0 <= bounds.max.x && z1 >= bounds.min.z && z0 <= bounds.max.z);
  const pitByCol = new Map(pits.map((pit) => [columnKey(pit.x, pit.z), pit]));
  for (const [seedKey, seed] of pitByCol) {
    if (patches.length === 4) break;
    pitByCol.delete(seedKey);
    if (overlapsPatch(seed.x, seed.x, seed.z, seed.z)) continue;
    const patchPits = [seed];
    let minPitX = seed.x;
    let maxPitX = seed.x;
    let minPitZ = seed.z;
    let maxPitZ = seed.z;
    const addToPatch = (key: string, pit: Surface) => {
      const nextMinX = Math.min(minPitX, pit.x);
      const nextMaxX = Math.max(maxPitX, pit.x);
      const nextMinZ = Math.min(minPitZ, pit.z);
      const nextMaxZ = Math.max(maxPitZ, pit.z);
      // A component can wrap around a corner. Its rectangular patch stays on one side of the facility.
      if (nextMaxX - nextMinX + 1 > 8 || nextMaxZ - nextMinZ + 1 > 8 ||
        (nextMaxX >= min.x && nextMinX <= max.x && nextMaxZ >= min.z && nextMinZ <= max.z) ||
        overlapsPatch(nextMinX, nextMaxX, nextMinZ, nextMaxZ)
      ) return;
      patchPits.push(pit);
      pitByCol.delete(key);
      minPitX = nextMinX;
      maxPitX = nextMaxX;
      minPitZ = nextMinZ;
      maxPitZ = nextMaxZ;
    };
    for (let i = 0; i < patchPits.length; i++) {
      const { x, z } = patchPits[i]!;
      for (const [dx, dz] of directions) {
        const key = columnKey(x + dx, z + dz);
        const pit = pitByCol.get(key);
        if (pit !== undefined) addToPatch(key, pit);
      }
    }
    for (const [key, pit] of pitByCol) {
      if (patchPits.length >= 4) break;
      addToPatch(key, pit);
    }
    const rimY = localRimY(patchPits);
    const minPitY = Math.max(bandMinY, Math.min(...patchPits.map(({ y }) => y)));
    const padMinX = minPitX > max.x ? minPitX : Math.max(minPitX - 1, min.x - apronWidth);
    const padMaxX = maxPitX < min.x ? maxPitX : Math.min(maxPitX + 1, max.x + apronWidth);
    const padMinZ = minPitZ > max.z ? minPitZ : Math.max(minPitZ - 1, min.z - apronWidth);
    const padMaxZ = maxPitZ < min.z ? maxPitZ : Math.min(maxPitZ + 1, max.z + apronWidth);
    const pad = !overlapsPatch(padMinX, padMaxX, padMinZ, padMaxZ);
    patches.push({
      bounds: {
        min: { x: pad ? padMinX : minPitX, y: minPitY, z: pad ? padMinZ : minPitZ },
        max: { x: pad ? padMaxX : maxPitX, y: Math.max(rimY + 1, minPitY + 1), z: pad ? padMaxZ : maxPitZ },
      },
      pitColumns: patchPits.length,
      rimY,
      fillCellsEstimate: patchPits.reduce((sum, { y }) => sum + Math.max(1, rimY - Math.max(y, bandMinY)), 0),
    });
  }
  const summary = {
    eligible: true,
    apronWidth,
    observedApronColumns: apron.length,
    pitCount: pits.length,
    pillarCount: pillars.length,
    floatingRemnantCount: floatingRemnants.length,
    pitSampleCoords: pits.slice(0, 6).map(({ x, y, z }) => ({ x, y: Math.max(y, bandMinY), z })),
    pillarSampleCoords: pillars.slice(0, 6).map(({ x, y, z }) => materialCell(x, y, z)),
    floatingSampleCoords: floatingRemnants.slice(0, 6),
    ...(patches.length === 0 ? {} : { priorityPatch: patches[0], patches }),
  };
  return { summary, cells: [...targets.values()], undercutColumns };
}

export function createBlueprintTools(
  options: BlueprintToolsOptions
): RegisteredTool[] {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES
  );
  const clock = options.clock ?? Date.now;
  const boundSessionId = options.sessionId;
  const allowManualDefine = options.allowManualDefine ?? true;
  const nonSupportingLabels = new Set(options.nonSupportingLabels);
  const cultivationRules = compileBlueprintCultivationRules(options.cultivationRules);
  const { inPlaceTransformations, emptyPlacementByTarget } = compileBlueprintTransformationRules(options.inPlaceTransformations);
  const { equivalentMaterials, equivalentPlaceWithByTarget } =
    compileBlueprintEquivalentMaterialRules(options.equivalentMaterialGroups, inPlaceTransformations);
  const subgradeRules = compileBlueprintSubgradeMaterialRules(
    options.subgradeMaterialGroup, inPlaceTransformations, equivalentPlaceWithByTarget,
  );
  const { subgradeMaterials, acceptedPlaceableMaterials = [] } = subgradeRules ?? {};
  const readLabels = (name: "toleratedEmptyLabels" | "fluidLabels") => {
    const labels = options[name];
    if (labels !== undefined && !Array.isArray(labels)) {
      throw new BlueprintInputError(`${name} must be an array`);
    }
    return new Set(Array.from(labels ?? [], (label: unknown, index) => {
      if (typeof label !== "string" || label.length === 0 || label.trim() !== label || label === "empty") {
        throw new BlueprintInputError(`${name}[${index}] must be a non-empty trimmed label other than "empty"`);
      }
      return label;
    }));
  };
  const toleratedEmptyLabels = readLabels("toleratedEmptyLabels");
  const fluidLabels = readLabels("fluidLabels");
  const placementStateRules = options.placementStateRules;
  const apronOptions = { apronWidth: GRADING_APRON_WIDTH, nonSupportingLabels, fluidLabels, toleratedEmptyLabels };
  const observationRules: BlueprintObservationRules = {
    nonSupportingLabels, inPlaceTransformations, toleratedEmptyLabels,
    equivalentMaterials, subgradeMaterials, equivalentPlaceWithByTarget, fluidLabels,
    ...(placementStateRules === undefined ? {} : { placementStateRules }),
  };
  const actorHorizontalRadius = options.actorHorizontalRadius ?? 0.3;
  if (!Number.isFinite(actorHorizontalRadius) || actorHorizontalRadius < 0 || actorHorizontalRadius > 2) {
    throw new BlueprintInputError("actorHorizontalRadius must be finite and between 0 and 2");
  }

  const reconcileProgress = (record: SpatialBlueprintRecord, reconciliation: ReturnType<typeof reconcileBlueprint>) => {
    const damage = record.status === "completed"
      ? auditBlueprintIntegrity(record, [...reconciliation.geometry.observedMap.values()], {
          ...observationRules, cultivationRules, clock,
        }).progress
      : undefined;
    if (damage === undefined) {
      return {
        progress: reconciliationProgress(record, reconciliation, clock(), equivalentPlaceWithByTarget),
        canComplete: reconciliation.data.canComplete,
      };
    }
    const { observedMap, observedSolidKeys } = reconciliation.geometry;
    const { canComplete } = evaluateCompletionReadiness(
      { ...record, progress: damage }, damage.observedCellStatuses ?? {}, damage.observedInPlaceTransforms ?? {},
      observedMap, observedSolidKeys, nonSupportingLabels
    );
    return { progress: damage, canComplete };
  };

  const persistProgress = async (
    record: SpatialBlueprintRecord,
    progress: SpatialBlueprintProgress,
    evidence?: {
      readonly observedMap: ReadonlyMap<string, SpatialBlueprintObservedCell>;
      readonly signal: AbortSignal;
    },
  ) => {
    if (evidence?.signal.aborted) return false;
    const liveSpaceId = evidence !== undefined && record.spaceId === undefined && options.resolveSpaceId !== undefined
      ? normalizeBlueprintSpaceId(await options.resolveSpaceId())
      : undefined;
    if (evidence?.signal.aborted) return false;
    if (evidence !== undefined && liveSpaceId !== undefined && matchesBlueprintSpaceEvidence(
      record, [...evidence.observedMap.values()], observationRules,
    )) {
      const latest = await options.store.get(record.blueprintId);
      if (evidence.signal.aborted) return false;
      if (latest?.revision !== record.revision) return true;
      await options.store.save({ ...withBlueprintProgress(latest, progress), spaceId: latest.spaceId ?? liveSpaceId });
    } else if (options.store.saveProgress === undefined) {
      await options.store.save(withBlueprintProgress(record, progress));
    } else {
      await options.store.saveProgress(progress);
    }
    if (options.onChanged !== undefined) options.onChanged(await options.store.list());
    return true;
  };

  const readPlanningObservations = (bounds: SpatialBlueprintBounds, args: Record<string, unknown>, signal: AbortSignal) =>
    args.observedRegion === undefined && options.readObservedRegion !== undefined &&
    (args.observed === undefined || (Array.isArray(args.observed) && args.observed.length > 0))
      ? options.readObservedRegion(expandBoundsForEye(bounds, args), signal)
      : undefined;

  const readApronEvidence = async (bounds: SpatialBlueprintBounds, args: Record<string, unknown>, signal: AbortSignal) => {
    const observations = await readPlanningObservations(gradingObservationBounds(bounds), args, signal);
    if (signal.aborted) return;
    const allRecords = await options.store.list();
    if (!signal.aborted) return { observations, allRecords };
  };

  const cancelled = (): ToolHandlerResult => ({
    status: "cancelled",
    content: "Blueprint planning call was cancelled",
    metadata: { toolName: BLUEPRINT_TOOL_NAMES.plan, errorCode: "cancelled" },
  });

  const saveBlueprint = async (
    record: SpatialBlueprintRecord,
    args: Record<string, unknown>,
    signal: AbortSignal
  ) => {
    const checkProgress = args.operation === "define" || args.operation === "resume";
    const explicitObservation = args.observed !== undefined || args.observedRegion !== undefined;
    const autoObserved = checkProgress && !explicitObservation
      ? await options.readObservedRegion?.(expandBoundsForEye(record.bounds, args), signal) : undefined;
    const reconciliation = checkProgress && (explicitObservation || autoObserved !== undefined)
      ? reconcileBlueprint(record, args, readBlueprintObservations(args, autoObserved), record, observationRules)
      : undefined;

    const progress = reconciliation === undefined
      ? undefined
      : reconciliationProgress(record, reconciliation, clock(), equivalentPlaceWithByTarget);
    const saved = progress === undefined ? record : withBlueprintProgress(record, progress);
    await options.store.save(progress !== undefined && options.store.saveProgress !== undefined ? record : saved);
    if (progress !== undefined && options.store.saveProgress !== undefined) {
      await persistProgress(record, progress);
    } else if (options.onChanged !== undefined) {
      options.onChanged(await options.store.list());
    }
    if (reconciliation === undefined) return { saved, reconciliation: undefined };
    const { data } = reconciliation;
    return {
      saved,
      reconciliation: {
        complete: data.complete,
        counts: data.counts,
        materialProgress: data.materialProgress,
        phaseProgress: data.phaseProgress,
        resumePhase: data.resumePhase,
        constructionAnalysis: data.constructionAnalysis,
        missing: data.missing,
        misplaced: data.misplaced,
        unobserved: data.unobserved,
      },
    };
  };

  const resolveEffectivePoseArgs = async (
    rawArgs: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (rawArgs.actorPosition !== undefined || options.resolveActorPose === undefined) {
      return rawArgs;
    }
    if (rawArgs.actorEyePosition !== undefined) {
      const eye = readFinitePoint(rawArgs.actorEyePosition, "actorEyePosition");
      const pose = await options.resolveActorPose();
      const actorPosition =
        pose !== undefined && (pose.actorEyePosition === undefined || pointDistance(eye, pose.actorEyePosition) <= 2.5)
          ? pose.actorPosition
          : { x: eye.x, y: Math.round((eye.y - 1.62) * 100) / 100, z: eye.z };
      return {
        ...rawArgs,
        actorPosition,
      };
    }
    const pose = await options.resolveActorPose();
    if (pose === undefined) return rawArgs;
    return {
      ...rawArgs,
      actorPosition: pose.actorPosition,
      ...(pose.actorEyePosition === undefined ? {} : { actorEyePosition: pose.actorEyePosition }),
    };
  };

  const dispatchParameters = planParameters(false, allowManualDefine);
  const tool: RegisteredTool = {
    name: BLUEPRINT_TOOL_NAMES.plan,
    description: allowManualDefine
      ? `Fast, single-call local 3D placement. define (<=${MAX_BLUEPRINT_CELLS} cells, no subagent) uses title, cells or single-material shape, route,note. ` +
        "Use blueprintId except list (blueprint__design). next_batch plans builds, apron_batch plans perimeter grading; omit pose for live position, maxCells/reachLimit optional. " +
        "reconcile checks observed/observedRegion, get_phase reads phase/slice, get/list/delete, pause/resume/abandon(reason). complete verifies builds."
      : "Step-by-step execution helper for spatial plans from blueprint__design. Pass blueprintId (except list): next_batch gives ready-to-place steps with reachable support/vantage (omit pose for live position; maxCells 1..24), apron_batch plans perimeter grading (read-only), reconcile checks progress, get_phase/get/list inspect, pause/resume/abandon/delete manage, complete verifies completion.",
    parameters: planParameters(true, allowManualDefine),
    validateArguments: (args) => validateToolArguments(dispatchParameters, args),
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    handler: async (
      args: Record<string, unknown>,
      context: ToolCallContext
    ): Promise<ToolHandlerResult> => {
      if (context.signal.aborted) return cancelled();
      if (
        boundSessionId !== undefined &&
        context.sessionId !== boundSessionId
      ) {
        return {
          status: "failed",
          content:
            "Blueprint planning is bound to another Session and cannot use its trusted scope",
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.plan,
            errorCode: "blueprint_access_denied",
          },
        };
      }
      try {
        const operation = args.operation;
        if (operation === "define" && !allowManualDefine) {
          return {
            status: "failed",
            content: "Manual blueprint definition is disabled when blueprint__design is available; delegate layout creation or revision to blueprint__design.",
            metadata: { toolName: BLUEPRINT_TOOL_NAMES.plan, errorCode: "manual_define_disabled" },
          };
        }
        if (operation === "list") {
          const all = await options.store.list();
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "list",
              blueprints: all.map((entry) => summarizeBlueprint(entry, acceptedPlaceableMaterials)),
            },
            maxResponseBytes,
            { operation: "list", blueprintCount: all.length }
          );
        }

        const blueprintId = readNonEmptyString(
          args.blueprintId,
          "blueprintId",
          80
        );

        if (operation === "get") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const inlineCells = record.cells.length <= LARGE_BLUEPRINT_INLINE_THRESHOLD;
          const { observedCellStatuses: _omit, observedInPlaceTransforms: _transforms, ...progress } = record.progress ?? {};
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "get",
              blueprint: {
                ...summarizeBlueprint(record, acceptedPlaceableMaterials),
                ...(record.progress === undefined ? {} : { progress }),
                ...(inlineCells
                  ? { cells: record.cells }
                  : {
                      cellsTruncated: true,
                      note: `Blueprint has ${record.cells.length} cells (omitted from inline view to keep context compact). Use operation:"get_phase" or operation:"next_batch" to read one construction phase or reachable batch at a time.`,
                    }),
              },
            },
            maxResponseBytes,
            { operation: "get", blueprintId, cellsTruncated: !inlineCells }
          );
        }

        if (operation === "get_phase") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const phases = record.route?.phases ?? [];
          if (phases.length === 0) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} has no phased construction route`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "no_route",
              },
            };
          }
          const phaseId = readNonEmptyString(args.phaseId, "phaseId", 64);
          const phase = phases.find((p) => p.phaseId === phaseId);
          if (phase === undefined) {
            return {
              status: "failed",
              content: boundedMessage(`phase "${phaseId}" not found in blueprint ${blueprintId}`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const offset =
            args.offset === undefined
              ? 0
              : typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0
                ? args.offset
                : (() => {
                    throw new BlueprintInputError("offset must be a non-negative integer");
                  })();
          const limit =
            args.limit === undefined
              ? 24
              : typeof args.limit === "number" &&
                  Number.isInteger(args.limit) &&
                  args.limit >= 1 &&
                  args.limit <= 128
                ? args.limit
                : (() => {
                    throw new BlueprintInputError("limit must be an integer between 1 and 128");
                  })();
          const cellByKey = new Map(
            record.cells.map((c) => [cellKey(c.x, c.y, c.z), c])
          );
          const sliceY = readOptionalSliceY(args.sliceY);
          const phaseCells = phase.cells
            .map((coord) => cellByKey.get(cellKey(coord.x, coord.y, coord.z)))
            .filter((cell) => cell !== undefined)
            .filter((cell) => sliceY === undefined || cell.y === sliceY)
            .sort((a, b) => Number(a.expect === "empty") - Number(b.expect === "empty"));
          const emptyCount = phaseCells.filter((cell) => cell.expect === "empty").length;
          const slice = phaseCells.slice(offset, offset + limit);
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "get_phase",
              blueprintId,
              phase: {
                phaseId: phase.phaseId,
                title: phase.title,
                ...(phase.goal === undefined ? {} : { goal: phase.goal }),
                ...(phase.dependsOn === undefined ? {} : { dependsOn: phase.dependsOn }),
                ...(phase.suggestedVantage === undefined
                  ? {}
                  : { suggestedVantage: phase.suggestedVantage }),
                ...(phase.note === undefined ? {} : { note: phase.note }),
                totalCells: phaseCells.length,
                solidCount: phaseCells.length - emptyCount,
                emptyCount,
                offset,
                returned: slice.length,
                hasMore: offset + slice.length < phaseCells.length,
                cells: slice,
              },
            },
            maxResponseBytes,
            { operation: "get_phase", blueprintId, phaseId }
          );
        }

        if (operation === "next_batch" || operation === "apron_batch") {
          const record = await options.store.get(blueprintId);
          if (context.signal.aborted) return cancelled();
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          if (operation === "apron_batch" && record.status === "abandoned") {
            return {
              status: "failed",
              content: boundedMessage(`Cannot plan perimeter grading for abandoned blueprint ${blueprintId}.`),
              metadata: { toolName: BLUEPRINT_TOOL_NAMES.plan, errorCode: "abandoned_blueprint" },
            };
          }
          const isApron = operation === "apron_batch";
          const defaultMaxCells = isApron ? 8 : 12;
          const upperMaxCells = isApron ? 16 : 24;
          const rawMaxCells = args.maxCells ?? (isApron ? undefined : args.limit);
          const maxCells =
            rawMaxCells === undefined
              ? defaultMaxCells
              : typeof rawMaxCells === "number" &&
                  Number.isInteger(rawMaxCells) &&
                  rawMaxCells >= 1 &&
                  rawMaxCells <= upperMaxCells
                ? rawMaxCells
                : (() => {
                    throw new BlueprintInputError(`maxCells must be an integer between 1 and ${upperMaxCells}`);
                  })();
          const poseArgs = await resolveEffectivePoseArgs(args);
          if (context.signal.aborted) return cancelled();
          const batchArgs = {
            ...poseArgs,
            ...((poseArgs.actorPosition !== undefined || poseArgs.actorEyePosition !== undefined) && poseArgs.reachLimit === undefined
              ? { reachLimit: 4.2 }
              : {}),
            maxItems: Math.min(MAX_RECONCILE_ITEMS, Math.max(maxCells * 3, 32)),
          };
          const selectBatch = (
            { data: reconciled, geometry }: Pick<ReturnType<typeof reconcileBlueprint>, "data" | "geometry">,
            cellByKey: ReadonlyMap<string, SpatialBlueprintCell>,
          ) => {
            const { actorPosition, actorEyePosition, observedSolidKeys, allowedFacesByKey, autoSpawnedPartnerKeys, misplaced, readyNow, missing } = geometry;
            const overlapsHorizontally = ({ x, z }: SpatialCellCoord) =>
              actorPosition !== undefined &&
              actorPosition.x - actorHorizontalRadius < x + 1 - 1e-6 &&
              actorPosition.x + actorHorizontalRadius > x + 1e-6 &&
              actorPosition.z - actorHorizontalRadius < z + 1 - 1e-6 &&
              actorPosition.z + actorHorizontalRadius > z + 1e-6;
            const overlapsActor = (cell: SpatialCellCoord) =>
              actorPosition !== undefined && overlapsHorizontally(cell) &&
              actorPosition.y < cell.y + 1 - 1e-6 && actorPosition.y + 1.8 - 1e-6 > cell.y;
            const isStandingSupport = (cell: SpatialCellCoord) =>
              actorPosition !== undefined && cell.y === Math.floor(actorPosition.y - 1e-4) &&
              overlapsHorizontally(cell);

            type BatchStep = Record<string, unknown> & { action: string; expect: string };
            const batch: BatchStep[] = [];
            const deferredOutOfReach: Array<Record<string, unknown>> = [];
            const deferredOverlap: Array<Record<string, unknown>> = [];
            const deferredUnderfoot: BatchStep[] = [];
            const deferredCleanup = [];
            let sealedClearCount = 0;
            const deferredPlacements = [];
            const placedKeys = new Set<string>();
            const clearedKeys = new Set<string>();
            const simulatedSolidKeys = {
              has: (key: string) => placedKeys.has(key) || (observedSolidKeys.has(key) && !clearedKeys.has(key)),
            };
            const solidAt: SolidAt = (x, y, z) => simulatedSolidKeys.has(cellKey(x, y, z));
            const plannedPlacementKeys = new Set<string>();
            const placementEdit = (key: string) => {
              const obs = operation === "apron_batch" ? geometry.observedMap.get(key) : undefined;
              return obs && !obs.empty && obs.actual !== null
                ? { action: "clear_then_place", actual: obs.actual }
                : { action: "place_or_set", actual: "empty" };
            };
            const canClearForPlacement = (cell: SpatialCellCoord, action: string) =>
              action !== "clear_then_place" || actorEyePosition === undefined || canSeeClearFace(cell, actorEyePosition, solidAt);
            const recordPlacement = (key: string, expect: string) => {
              plannedPlacementKeys.add(key);
              if (!nonSupportingLabels.has(expect)) {
                placedKeys.add(key);
              }
            };
            const placementTarget = (key: string, expect: string) => {
              const base = emptyPlacementByTarget.get(expect);
              const cell = cellByKey.get(key);
              const properties = cell === undefined
                ? undefined
                : filterControlledCellProperties(cell.expect, cell.properties, placementStateRules);
              const target = base === undefined
                ? { expect, ...(properties === undefined ? {} : { properties }) }
                : { expect: base, targetExpect: expect };
              if (cell?.role !== "subgrade") return target;
              return {
                ...target,
                role: cell.role,
                ...(acceptedPlaceableMaterials.length === 0 && operation !== "apron_batch" ? {} : {
                  acceptedMaterials: [target.expect, ...acceptedPlaceableMaterials.filter((label) => label !== target.expect)]
                    .slice(0, 8),
                }),
              };
            };

            const cleanup = [...misplaced].sort((left, right) =>
              Number(isStandingSupport(left)) - Number(isStandingSupport(right)) ||
              right.y - left.y || (left.distance ?? 0) - (right.distance ?? 0) ||
              left.x - right.x || left.z - right.z
            );
            const pendingClears = new Set(cleanup.flatMap(({ x, y, z, expect }) =>
              expect === "empty" ? [cellKey(x, y, z)] : []
            ));
            const comparePlacementOrder = (
              left: SpatialCellCoord & { distance?: number },
              right: SpatialCellCoord & { distance?: number }
            ) =>
              left.y - right.y || (right.distance ?? 0) - (left.distance ?? 0) ||
              left.x - right.x || left.z - right.z;

            // Fixed two-stage construction pipeline for next_batch:
            //   Stage 1 ("clear"): pure clearing/excavation batches (top-down, near-to-far)
            //                      for all required-empty obstructions AND wrong-material blocks.
            //   Stage 2 ("place"): strict layer-by-layer DAG placement & in-place transform batches
            //                      (bottom-up, far-to-near) once clearing is complete.
            if (operation === "next_batch") {
              const removals = cleanup.filter((item) => item.expect === "empty" || !item.inPlaceTransform);
              const transforms = cleanup.filter((item) => item.inPlaceTransform === true);
              const pendingRemovalKeys = new Set(removals.map(({ x, y, z }) => cellKey(x, y, z)));
              const handledRemovalKeys = new Set<string>();
              const makeRemovalEntry = (item: (typeof removals)[number]) => {
                const { x, y, z, expect, actual, reason, expectedProperties, actualProperties, distance, withinReach } = item;
                const key = cellKey(x, y, z);
                const target = expect === "empty"
                  ? { expect: "empty" as const }
                  : placementTarget(key, expect);
                return {
                  x, y, z, ...target, actual, action: "clear" as const,
                  ...(reason === "wrong_state" ? {
                    reason,
                    ...(expectedProperties === undefined ? {} : { expectedProperties }),
                    ...(actualProperties === undefined ? {} : { actualProperties }),
                  } : {}),
                  ...(distance === undefined ? {} : { distance }),
                  ...(withinReach === undefined ? {} : { withinReach }),
                };
              };

              // Stage 1: iterative pure-clear unlocking (top-down, near-to-far)
              while (batch.length < maxCells) {
                let addedInWave = false;
                for (const item of removals) {
                  if (batch.length >= maxCells) break;
                  const { x, y, z } = item;
                  const key = cellKey(x, y, z);
                  if (handledRemovalKeys.has(key)) continue;
                  if (isCellSealed(item, simulatedSolidKeys)) continue;
                  if (actorEyePosition !== undefined && !canSeeClearFace(item, actorEyePosition, solidAt)) continue;
                  const entry = makeRemovalEntry(item);
                  if (overlapsActor(item)) {
                    deferredOverlap.push({ ...entry, overlapsActor: true });
                    handledRemovalKeys.add(key);
                  } else if (item.withinReach === false) {
                    deferredOutOfReach.push(entry);
                    handledRemovalKeys.add(key);
                  } else {
                    const aboveKey = cellKey(x, y + 1, z);
                    if (
                      observedSolidKeys.has(key) &&
                      pendingRemovalKeys.has(aboveKey) &&
                      simulatedSolidKeys.has(aboveKey) &&
                      !isCellSealed({ x, y: y + 1, z }, simulatedSolidKeys)
                    ) {
                      continue;
                    }
                    if (isStandingSupport(item)) {
                      deferredUnderfoot.push(entry);
                      handledRemovalKeys.add(key);
                    } else {
                      batch.push(entry);
                      handledRemovalKeys.add(key);
                      pendingClears.delete(key);
                      pendingRemovalKeys.delete(key);
                      clearedKeys.add(key);
                      addedInWave = true;
                    }
                  }
                }
                if (!addedInWave) break;
              }

              let unscheduledReachableRemovals = 0;
              for (const item of removals) {
                const { x, y, z } = item;
                const key = cellKey(x, y, z);
                if (handledRemovalKeys.has(key)) continue;
                const entry = makeRemovalEntry(item);
                if (isCellSealed(item, simulatedSolidKeys)) {
                  sealedClearCount += 1;
                  deferredCleanup.push({ ...entry, reason: "sealed", occludedBy: { x, y: y + 1, z } });
                } else if (actorEyePosition !== undefined && !canSeeClearFace(item, actorEyePosition, solidAt)) {
                  deferredCleanup.push({ ...entry, reason: "occluded" });
                } else if (overlapsActor(item)) {
                  deferredOverlap.push({ ...entry, overlapsActor: true });
                } else if (item.withinReach === false) {
                  deferredOutOfReach.push(entry);
                } else {
                  // Truncated by maxCells or waiting on an un-cleared block directly above.
                  unscheduledReachableRemovals += 1;
                }
              }

              if (batch.length === 0 && deferredUnderfoot.length > 0) {
                const underfoot = deferredUnderfoot.shift()!;
                batch.push(underfoot);
                const uk = cellKey(Number(underfoot.x), Number(underfoot.y), Number(underfoot.z));
                clearedKeys.add(uk);
                pendingClears.delete(uk);
                pendingRemovalKeys.delete(uk);
              }

              // Exclude non-removal targets when searching vantages for remaining Stage 1 removals.
              const nonRemovalExcludeKeys = new Set<string>([
                ...missing.map(({ x, y, z }) => cellKey(x, y, z)),
                ...transforms.map(({ x, y, z }) => cellKey(x, y, z)),
                ...geometry.unobserved.map(({ x, y, z }) => cellKey(x, y, z)),
                ...clearedKeys,
              ]);
              const remainingActionableClearCount =
                (deferredCleanup.length - sealedClearCount) +
                deferredOutOfReach.length +
                deferredOverlap.length +
                deferredUnderfoot.length +
                unscheduledReachableRemovals;

              // Stage 1A: reachable pure-clear batch -> return immediately without mixing placements.
              if (batch.length > 0) {
                const reachableNowCount = batch.length;
                const scheduledKeys = new Set<string>([
                  ...clearedKeys,
                  ...batch.map((item) => cellKey(Number(item.x), Number(item.y), Number(item.z))),
                ]);
                const hasUnreachableRemovals = (deferredCleanup.length - sealedClearCount) > 0 || deferredOutOfReach.length > 0;
                const hasUnreachableStage2 =
                  geometry.needsVantage.length > 0 ||
                  missing.some((item) => !item.sealed && item.withinReach === false) ||
                  transforms.some((item) =>
                    !isCellSealed(item, simulatedSolidKeys) &&
                    (item.withinReach === false ||
                      (actorEyePosition !== undefined && !canSeeClearFace(item, actorEyePosition, solidAt)))
                  );
                const nextVantages = !reconciled.complete
                  ? (hasUnreachableRemovals
                      ? findCandidateVantages(geometry, cellByKey, nonRemovalExcludeKeys).candidateVantages.slice(0, 2)
                      : remainingActionableClearCount === 0 && hasUnreachableStage2
                        ? findCandidateVantages(geometry, cellByKey, scheduledKeys).candidateVantages.slice(0, 2)
                        : [])
                  : [];
                const needsSupportCount =
                  reconciled.constructionAnalysis.counts.waitingOnBlueprint +
                  reconciled.constructionAnalysis.counts.needsTemporarySupport;
                return {
                  batch, batchMode: "clear" as const, candidateVantages: [], stepReachableVantage: undefined, nextVantages,
                  needsSupportCount, actorOverlapSkipped: deferredOverlap.length, reachableNowCount,
                  outOfReachCount: deferredOutOfReach.length,
                  needsVantageItems: deferredCleanup,
                  sealedClearCount, sealedMissingCount: missing.filter((item) => item.sealed).length,
                  occludedClearCount: deferredCleanup.length - sealedClearCount,
                };
              }

              // Stage 1B: no clear steps reachable from current pose, but non-sealed removals remain.
              // Keep executable `batch` empty so callers never receive out-of-reach or actor-overlapping
              // steps as executable work; surface them via `needsVantageItems` and `candidateVantages`.
              // Fall through to Stage 2 only when all remaining removals are sealed or un-clearable.
              if (remainingActionableClearCount > 0) {
                const removalVantages = findCandidateVantages(geometry, cellByKey, nonRemovalExcludeKeys);
                if (
                  removalVantages.candidateVantages.length > 0 ||
                  deferredOutOfReach.length > 0 ||
                  deferredOverlap.length > 0
                ) {
                  const needsSupportCount =
                    reconciled.constructionAnalysis.counts.waitingOnBlueprint +
                    reconciled.constructionAnalysis.counts.needsTemporarySupport;
                  return {
                    batch, batchMode: "clear" as const,
                    candidateVantages: removalVantages.candidateVantages,
                    stepReachableVantage: removalVantages.stepReachableVantage,
                    nextVantages: [],
                    needsSupportCount, actorOverlapSkipped: deferredOverlap.length, reachableNowCount: 0,
                    outOfReachCount: deferredOutOfReach.length,
                    needsVantageItems: [
                      ...deferredCleanup,
                      ...deferredOutOfReach.map((item) => ({ ...item, reason: "out_of_reach" })),
                      ...deferredOverlap.map((item) => ({ ...item, reason: "actor_overlap" })),
                    ],
                    sealedClearCount, sealedMissingCount: missing.filter((item) => item.sealed).length,
                    occludedClearCount: deferredCleanup.length - sealedClearCount,
                  };
                }
              }

              // Stage 2 ("place"): in-place transforms + strict layer-by-layer DAG placements
              // (ordered bottom-up, farthest-to-nearest via comparePlacementOrder).
              const orderedTransforms = [...transforms].sort(comparePlacementOrder);
              for (const item of orderedTransforms) {
                const { x, y, z, expect, actual, distance, withinReach } = item;
                const key = cellKey(x, y, z);
                const aboveKey = cellKey(x, y + 1, z);
                if (pendingClears.has(aboveKey)) continue;
                const properties = cellByKey.get(key)?.properties;
                const entry = {
                  x, y, z, expect,
                  ...(properties === undefined ? {} : { properties }),
                  actual, action: "transform_in_place" as const,
                  ...(distance === undefined ? {} : { distance }),
                  ...(withinReach === undefined ? {} : { withinReach }),
                };
                if (isCellSealed(item, simulatedSolidKeys)) {
                  sealedClearCount += 1;
                  deferredCleanup.push({ ...entry, reason: "sealed", occludedBy: { x, y: y + 1, z } });
                } else if (actorEyePosition !== undefined && !canSeeClearFace(item, actorEyePosition, solidAt)) {
                  deferredCleanup.push({ ...entry, reason: "occluded" });
                } else if (overlapsActor(item)) {
                  deferredOverlap.push({ ...entry, overlapsActor: true });
                } else if (withinReach === false) {
                  deferredOutOfReach.push(entry);
                } else if (batch.length < maxCells) {
                  batch.push(entry);
                  if (nonSupportingLabels.has(expect)) clearedKeys.add(key);
                  recordPlacement(key, expect);
                }
              }
            } else {
              // apron_batch preserves single-pass cleanup + grading behavior.
              for (const item of cleanup) {
                const { x, y, z, expect, actual, distance, withinReach } = item;
                const key = cellKey(x, y, z);
                const aboveKey = cellKey(x, y + 1, z);
                const overheadPending = pendingClears.has(aboveKey);
                if (item.inPlaceTransform && overheadPending) continue;
                const action = expect === "empty" ? "clear" : item.inPlaceTransform ? "transform_in_place" : "clear_then_place";
                const properties = cellByKey.get(key)?.properties;
                const target = action === "clear_then_place" ? placementTarget(key, expect) : {
                  expect,
                  ...(properties === undefined ? {} : { properties }),
                };
                const entry = {
                  x, y, z, ...target, actual, action,
                  ...(distance === undefined ? {} : { distance }),
                  ...(withinReach === undefined ? {} : { withinReach }),
                };
                if (isCellSealed(item, simulatedSolidKeys)) {
                  sealedClearCount += 1;
                  deferredCleanup.push({ ...entry, reason: "sealed", occludedBy: { x, y: y + 1, z } });
                } else if (actorEyePosition !== undefined && !canSeeClearFace(item, actorEyePosition, solidAt)) {
                  deferredCleanup.push({ ...entry, reason: "occluded" });
                } else if (overlapsActor(item)) {
                  deferredOverlap.push({ ...entry, overlapsActor: true });
                } else if (withinReach === false) {
                  deferredOutOfReach.push(entry);
                } else if (expect === "empty" && observedSolidKeys.has(key) && overheadPending && observedSolidKeys.has(aboveKey)) {
                  continue;
                } else if (expect === "empty" && isStandingSupport(item)) {
                  deferredUnderfoot.push(entry);
                } else if (batch.length < maxCells) {
                  batch.push(entry);
                  pendingClears.delete(key);
                  if (!item.inPlaceTransform || nonSupportingLabels.has(expect)) clearedKeys.add(key);
                  if (expect !== "empty") recordPlacement(key, target.expect);
                }
              }
            }

            const unfinishedLowerSolidKeys = new Set<string>();
            const unfinishedObservedLowerSolids: Array<{ readonly key: string; readonly x: number; readonly y: number; readonly z: number }> = [];
            if (operation === "next_batch") {
              const isHorizontallyEnclosed = (x: number, y: number, z: number) =>
                [
                  cellKey(x + 1, y, z),
                  cellKey(x - 1, y, z),
                  cellKey(x, y, z + 1),
                  cellKey(x, y, z - 1),
                ].every((nk) => {
                  if (observedSolidKeys.has(nk)) return true;
                  const neighbor = cellByKey.get(nk);
                  return neighbor !== undefined && neighbor.expect !== "empty" && !nonSupportingLabels.has(neighbor.expect);
                });
              for (const item of [...geometry.missing, ...geometry.misplaced, ...geometry.unobserved]) {
                const key = cellKey(item.x, item.y, item.z);
                const target = cellByKey.get(key);
                if (target === undefined || target.expect === "empty" || nonSupportingLabels.has(target.expect)) continue;
                if ("sealed" in item && item.sealed) continue;
                if (isCellSealed(item, observedSolidKeys)) continue;
                if (isHorizontallyEnclosed(item.x, item.y, item.z)) {
                  unfinishedLowerSolidKeys.add(key);
                }
              }
              for (const item of [...geometry.missing, ...geometry.misplaced]) {
                const key = cellKey(item.x, item.y, item.z);
                const target = cellByKey.get(key);
                if (target === undefined || target.expect === "empty" || nonSupportingLabels.has(target.expect)) continue;
                if ("sealed" in item && item.sealed) continue;
                if (autoSpawnedPartnerKeys.has(key)) continue;
                const allowedFaces = allowedFacesByKey.get(key);
                if (allowedFaces !== undefined && allowedFaces.size === 1 && allowedFaces.has("down")) continue;
                if (isCellSealed(item, observedSolidKeys)) continue;
                if (overlapsActor(item)) continue;
                unfinishedObservedLowerSolids.push({ key, x: item.x, y: item.y, z: item.z });
              }
            }
            const capsUnfinishedLowerSolid = (cell: SpatialCellCoord) => {
              const belowKey = cellKey(cell.x, cell.y - 1, cell.z);
              return unfinishedLowerSolidKeys.has(belowKey) && !placedKeys.has(belowKey);
            };
            // Strict phase-wide layer-by-layer barrier: finish every observed non-sealed solid
            // at y-1 across the active phase before placing layer y (released by deadlock fail-safe if y-1 has no vantage).
            const blocksLowerLayer = (cell: SpatialCellCoord) => {
              if (operation !== "next_batch") return false;
              const target = cellByKey.get(cellKey(cell.x, cell.y, cell.z));
              if (target === undefined || target.expect === "empty" || nonSupportingLabels.has(target.expect)) return false;
              return unfinishedObservedLowerSolids.some((lower) =>
                lower.y === cell.y - 1 && !placedKeys.has(lower.key)
              );
            };

            const placements = [];
            const deferredLayerBarrierReady: Array<typeof readyNow[number] & BatchStep> = [];
            const deferredLayerBarrierKeys = new Set<string>();
            for (const item of readyNow) {
              const key = cellKey(item.x, item.y, item.z);
              const entry = {
                ...item, ...placementTarget(key, item.expect), ...placementEdit(key),
              };
              if (overlapsActor(item)) {
                deferredOverlap.push({ ...entry, overlapsActor: true });
              } else if (capsUnfinishedLowerSolid(item)) {
                continue;
              } else if (blocksLowerLayer(item)) {
                deferredLayerBarrierKeys.add(key);
                deferredLayerBarrierReady.push(entry);
              } else if (placements.length < maxCells - batch.length) {
                placements.push(entry);
              }
            }
            // Keep the nearest eligible slice, then check its faces in execution order.
            placements.sort(comparePlacementOrder);
            for (const item of placements) {
              const { x, y, z, expect, distance, support, face } = item;
              const key = cellKey(x, y, z);
              const allowedFaces = allowedFacesByKey.get(key);
              const originalVisible = simulatedSolidKeys.has(cellKey(support.x, support.y, support.z)) &&
                (allowedFaces === undefined || allowedFaces.has(face)) &&
                (actorEyePosition === undefined ||
                  evaluateSupportFaceVisibility(actorEyePosition, support, face, item, solidAt).visible);
              const placement = originalVisible ? { support, face }
                : findPlacementSupport(item, solidAt, actorEyePosition, undefined, allowedFaces);
              if (placement === undefined || !canClearForPlacement(item, item.action)) {
                deferredPlacements.push({ x, y, z, expect, distance, reason: "occluded" });
                continue;
              }
              batch.push({ ...item, ...placement });
              recordPlacement(key, expect);
            }

            // Recheck adjacent cells each wave. Earlier placements change the
            // sightlines and solid supports available to steps that follow.
            const sealedMissing = missing.filter((item) => item.sealed);
            const chainCandidates = missing.filter((item) => {
              const key = cellKey(item.x, item.y, item.z);
              return !item.sealed && !autoSpawnedPartnerKeys.has(key) && item.withinReach !== false && !overlapsActor(item) &&
                !plannedPlacementKeys.has(key);
            }).sort(comparePlacementOrder);
            let chainedWithoutObservedSupport = 0;
            const deferredLayerBarrierChain: typeof chainCandidates = [];
            const runChaining = (candidates: typeof chainCandidates, enforceLowerLayerBarrier: boolean) => {
              while (placedKeys.size > 0 && batch.length < maxCells) {
                const waveSupports = new Set(placedKeys);
                const beforeWave = batch.length;
                for (const item of candidates) {
                  if (batch.length >= maxCells) break;
                  const { x, y, z, expect, distance, withinReach } = item;
                  const key = cellKey(x, y, z);
                  if (plannedPlacementKeys.has(key) || capsUnfinishedLowerSolid(item)) continue;
                  if (enforceLowerLayerBarrier && blocksLowerLayer(item)) {
                    if (!deferredLayerBarrierKeys.has(key)) {
                      deferredLayerBarrierKeys.add(key);
                      deferredLayerBarrierChain.push(item);
                    }
                    continue;
                  }
                  const allowedFaces = allowedFacesByKey.get(key);
                  const touchesPlaced = ORTHOGONAL_DIRECTIONS.some(({ dx, dy, dz, face }) =>
                    (allowedFaces === undefined || allowedFaces.has(face)) &&
                    waveSupports.has(cellKey(x - dx, y - dy, z - dz))
                  );
                  if (!touchesPlaced) continue;
                  const placement = findPlacementSupport(item, solidAt, actorEyePosition, undefined, allowedFaces);
                  if (placement === undefined) continue;
                  const edit = placementEdit(key);
                  if (!canClearForPlacement(item, edit.action)) continue;
                  const target = placementTarget(key, expect);
                  batch.push({
                    x, y, z, ...target, ...edit, ...placement, chainedFromBatch: true,
                    ...(distance === undefined ? {} : { distance }),
                    ...(withinReach === undefined ? {} : { withinReach }),
                  });
                  recordPlacement(key, target.expect);
                  if (item.observedSupports === undefined) chainedWithoutObservedSupport += 1;
                }
                if (batch.length === beforeWave) break;
              }
            };
            runChaining(chainCandidates, true);

            // Re-check any layer-barrier-deferred ready/chained cells whose lower layer just finished in this batch.
            const failedBarrierReadyKeys = new Set<string>();
            while (batch.length < maxCells) {
              const beforeUnlock = batch.length;
              let failedInUnlock = false;
              const unlockedBarrierReady = deferredLayerBarrierReady
                .filter((item) => {
                  const key = cellKey(item.x, item.y, item.z);
                  return !plannedPlacementKeys.has(key) && !failedBarrierReadyKeys.has(key) && !blocksLowerLayer(item);
                })
                .slice(0, maxCells - batch.length)
                .sort(comparePlacementOrder);
              for (const item of unlockedBarrierReady) {
                if (batch.length >= maxCells) break;
                const { x, y, z, expect, distance, support, face } = item;
                const key = cellKey(x, y, z);
                const allowedFaces = allowedFacesByKey.get(key);
                const originalVisible = simulatedSolidKeys.has(cellKey(support.x, support.y, support.z)) &&
                  (allowedFaces === undefined || allowedFaces.has(face)) &&
                  (actorEyePosition === undefined ||
                    evaluateSupportFaceVisibility(actorEyePosition, support, face, item, solidAt).visible);
                const placement = originalVisible ? { support, face }
                  : findPlacementSupport(item, solidAt, actorEyePosition, undefined, allowedFaces);
                if (placement === undefined || !canClearForPlacement(item, String(item.action))) {
                  deferredPlacements.push({ x, y, z, expect, distance, reason: "occluded" });
                  failedBarrierReadyKeys.add(key);
                  deferredLayerBarrierKeys.delete(key);
                  failedInUnlock = true;
                  continue;
                }
                batch.push({ ...item, ...placement });
                recordPlacement(key, expect);
                deferredLayerBarrierKeys.delete(key);
              }
              if (deferredLayerBarrierChain.length > 0 && batch.length < maxCells) {
                runChaining(deferredLayerBarrierChain, true);
              }
              if (batch.length === beforeUnlock && !failedInUnlock) break;
            }

            // Fail-safe against deadlock: if the lower-layer barrier left the batch empty
            // and no candidate vantage can reach any unblocked lower cell, release the barrier.
            const activeBarrierKeys = new Set(
              [...deferredLayerBarrierKeys].filter((key) => !plannedPlacementKeys.has(key) && !failedBarrierReadyKeys.has(key))
            );
            const vantageSearchBeforeFallback = batch.length === 0 && !reconciled.complete
              ? findCandidateVantages(geometry, cellByKey, activeBarrierKeys.size > 0 ? activeBarrierKeys : undefined)
              : undefined;
            if (
              batch.length === 0 &&
              activeBarrierKeys.size > 0 &&
              (vantageSearchBeforeFallback?.candidateVantages.length ?? 0) === 0
            ) {
              const releasedReady = deferredLayerBarrierReady
                .filter((item) => {
                  const key = cellKey(item.x, item.y, item.z);
                  return !plannedPlacementKeys.has(key) && !failedBarrierReadyKeys.has(key);
                })
                .slice(0, maxCells)
                .sort(comparePlacementOrder);
              for (const item of releasedReady) {
                const { x, y, z, expect, distance, support, face } = item;
                const key = cellKey(x, y, z);
                const allowedFaces = allowedFacesByKey.get(key);
                const originalVisible = simulatedSolidKeys.has(cellKey(support.x, support.y, support.z)) &&
                  (allowedFaces === undefined || allowedFaces.has(face)) &&
                  (actorEyePosition === undefined ||
                    evaluateSupportFaceVisibility(actorEyePosition, support, face, item, solidAt).visible);
                const placement = originalVisible ? { support, face }
                  : findPlacementSupport(item, solidAt, actorEyePosition, undefined, allowedFaces);
                if (placement === undefined || !canClearForPlacement(item, String(item.action))) {
                  deferredPlacements.push({ x, y, z, expect, distance, reason: "occluded" });
                  continue;
                }
                batch.push({ ...item, ...placement });
                recordPlacement(key, expect);
                deferredLayerBarrierKeys.delete(key);
              }
              if (deferredLayerBarrierChain.length > 0 && batch.length < maxCells) {
                runChaining(deferredLayerBarrierChain, false);
              }
            }

            const needsVantageItems = [...deferredCleanup, ...geometry.needsVantage, ...deferredPlacements]
              .filter((item) => !plannedPlacementKeys.has(cellKey(item.x, item.y, item.z)));
            const needsSupportCount =
              reconciled.constructionAnalysis.counts.waitingOnBlueprint +
              reconciled.constructionAnalysis.counts.needsTemporarySupport - chainedWithoutObservedSupport;
            // Leave standing supports in place while another step uses this vantage.
            if (batch.length === 0 && deferredUnderfoot.length > 0) batch.push(deferredUnderfoot[0]!);
            const reachableNowCount = batch.length;
            const remainingBarrierKeys = new Set(
              [...deferredLayerBarrierKeys].filter((key) => {
                if (plannedPlacementKeys.has(key)) return false;
                const cell = cellByKey.get(key);
                return cell !== undefined && blocksLowerLayer(cell);
              })
            );
            const vantageSearch = reachableNowCount === 0 && !reconciled.complete
              ? (vantageSearchBeforeFallback !== undefined && activeBarrierKeys.size === remainingBarrierKeys.size
                  ? vantageSearchBeforeFallback
                  : findCandidateVantages(geometry, cellByKey, remainingBarrierKeys.size > 0 ? remainingBarrierKeys : undefined))
              : { candidateVantages: [], stepReachableVantage: undefined };
            const { candidateVantages, stepReachableVantage } = vantageSearch;
            const scheduledKeys = new Set<string>([
              ...plannedPlacementKeys,
              ...clearedKeys,
              ...remainingBarrierKeys,
              ...batch.map((item) => cellKey(Number(item.x), Number(item.y), Number(item.z))),
            ]);
            const nextVantages =
              operation === "next_batch" &&
              reachableNowCount > 0 &&
              !reconciled.complete &&
              (needsVantageItems.length > 0 || deferredOutOfReach.length > 0 || remainingBarrierKeys.size > 0)
                ? findCandidateVantages(geometry, cellByKey, scheduledKeys).candidateVantages.slice(0, 2)
                : [];
            const actorOverlapSkipped = deferredOverlap.length;
            const outOfReachCount =
              deferredOutOfReach.length +
              geometry.needsVantage.filter((item) =>
                !plannedPlacementKeys.has(cellKey(item.x, item.y, item.z)) &&
                item.outOfReach === true
              ).length;
            if (batch.length === 0) {
              needsVantageItems.push(...sealedMissing.map(({ x, y, z, expect, actual }) => ({
                x, y, z, expect, actual, action: "place_or_set", reason: "sealed",
              })));
            }

            const hasStage2Targets =
              missing.length > 0 || cleanup.some((item) => item.inPlaceTransform === true);
            const finalBatchMode =
              operation === "next_batch" && batch.length === 0 && !hasStage2Targets && deferredCleanup.length > 0
                ? ("clear" as const)
                : ("place" as const);
            const includeDeferredInNeedsVantage = operation === "apron_batch" || batch.length === 0;
            return {
              batch, batchMode: finalBatchMode, candidateVantages, stepReachableVantage, nextVantages, needsSupportCount, actorOverlapSkipped, reachableNowCount, outOfReachCount,
              needsVantageItems: includeDeferredInNeedsVantage ? [
                ...needsVantageItems,
                ...deferredOutOfReach.map((item) => ({ ...item, reason: "out_of_reach" })),
                ...deferredOverlap.map((item) => ({ ...item, reason: "actor_overlap" })),
              ] : needsVantageItems,
              sealedClearCount, sealedMissingCount: sealedMissing.length, occludedClearCount: deferredCleanup.length - sealedClearCount,
            };
          };

          if (operation === "apron_batch") {
            const evidence = await readApronEvidence(record.bounds, args, context.signal);
            if (evidence === undefined || context.signal.aborted) return cancelled();
            const observedMap = readBlueprintObservations(args, evidence.observations);
            const fillMaterial = subgradeRules?.defaultPlaceWith ?? acceptedPlaceableMaterials[0] ??
              Object.entries(record.countsByExpect)
                .filter(([label]) => label !== "empty" && !nonSupportingLabels.has(label) && !fluidLabels.has(label))
                .sort((a, b) => b[1] - a[1])[0]?.[0] ?? "solid";
            const { summary, cells, undercutColumns } = summarizeApronTerrain(
              record, evidence.allRecords, observedMap.values(), true, { ...apronOptions, fillMaterial },
            );
            const clearTargets = cells.filter(({ expect }) => expect === "empty").length;
            const counts = {
              total: cells.length, clearTargets, fillTargets: cells.length - clearTargets,
              pitColumns: summary.pitCount, pillarColumns: summary.pillarCount,
              floatingRemnants: summary.floatingRemnantCount, undercutColumns, reachableNow: 0,
            };
            const metadata = { operation, blueprintId };
            if (cells.length === 0) {
              return boundedResponse(BLUEPRINT_TOOL_NAMES.plan, {
                operation, blueprintId, complete: true, counts, batch: [],
                hint: "No rough perimeter pits, pillars, or sill undercuts observed within 4 cells of bounds.",
              }, maxResponseBytes, metadata);
            }
            const grading = {
              blueprintId, revision: record.revision, title: record.title, updatedAt: record.updatedAt,
              ...buildBlueprintMetadata(cells), cells,
            };
            const reconciliation = reconcileBlueprint(grading, batchArgs, observedMap, grading, {
              ...observationRules, toleratedEmptyLabels: undefined, nonSupportingLabels: new Set([...nonSupportingLabels, ...fluidLabels]),
            });
            const { batch, reachableNowCount, candidateVantages, needsVantageItems, needsSupportCount, actorOverlapSkipped } =
              selectBatch(reconciliation, new Map(cells.map((cell) => [cellKey(cell.x, cell.y, cell.z), cell])));
            return boundedResponse(BLUEPRINT_TOOL_NAMES.plan, {
              operation, blueprintId, complete: false, counts: { ...counts, reachableNow: reachableNowCount },
              batch,
              ...(candidateVantages.length ? { candidateVantages } : {}),
              ...(needsVantageItems.length ? { needsVantageCount: needsVantageItems.length, needsVantageSample: needsVantageItems.slice(0, 6) } : {}),
              ...(needsSupportCount > 0 ? { needsSupportCount } : {}),
              ...(actorOverlapSkipped > 0 ? { actorOverlapSkipped } : {}),
            }, maxResponseBytes, metadata);
          }

          const requestedPhaseId =
            args.phaseId === undefined
              ? undefined
              : readNonEmptyString(args.phaseId, "phaseId", 64);
          const sliceY = readOptionalSliceY(args.sliceY);

          // Scope observation reads to the active phase bounds when possible so
          // huge 16x16x16 blueprints reconcile fast without scanning the whole structure.
          const phases = record.route?.phases ?? [];
          const cellByKey = new Map(record.cells.map((cell) => [cellKey(cell.x, cell.y, cell.z), cell]));
          const { verticalHeadroomKeys } = classifyVerticalHeadroomEmptyKeys(record.cells, nonSupportingLabels);
          const isClearanceBreach = (progress: SpatialBlueprintProgress, key: string) => {
            if (progress.status !== "in_progress" || progress.completionBaseline === undefined ||
              progress.completionBaseline.uncompletedBaseline === true ||
              cellByKey.get(key)?.expect !== "empty" || progress.observedCellStatuses?.[key] !== "misplaced") return false;
            const reason = record.status === "completed" ? progress.statusReason : record.statusReason;
            return verticalHeadroomKeys.has(key) || reason?.startsWith("Observed clearance obstruction:") === true ||
              reason?.includes("required empty cell(s) blocked") === true;
          };
          const phaseHasBreach = (phase: SpatialConstructionPhase, progress: SpatialBlueprintProgress | undefined) => {
            if (progress?.status !== "in_progress" || progress.completionBaseline === undefined) return false;
            const intactKeys = new Set(progress.completionBaseline.intactSolidKeys);
            return phase.cells.some(({ x, y, z }) => {
              const key = cellKey(x, y, z);
              return (sliceY === undefined || y === sliceY) &&
                ((intactKeys.has(key) && isBaselineBreach(progress, key)) || isClearanceBreach(progress, key));
            });
          };
          const phaseWithBreach = (progress: SpatialBlueprintProgress | undefined) =>
            phases.find((phase) => phaseHasBreach(phase, progress));
          let activePhase =
            requestedPhaseId !== undefined
              ? phases.find((p) => p.phaseId === requestedPhaseId)
              : phaseWithBreach(record.progress) ?? findIncompletePhase(phases, record.progress?.phases);
          if (requestedPhaseId !== undefined && activePhase === undefined) {
            return {
              status: "failed",
              content: boundedMessage(`phase "${requestedPhaseId}" not found in blueprint ${blueprintId}`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }

          const cellsForPhase = (phase: SpatialConstructionPhase | undefined) => {
            const cells = phase === undefined ? record.cells
              : phase.cells
                  .map((coord) => cellByKey.get(cellKey(coord.x, coord.y, coord.z)))
                  .filter((cell) => cell !== undefined);
            return sliceY === undefined ? cells : cells.filter((cell) => cell.y === sliceY);
          };
          const scopedCells = cellsForPhase(activePhase);
          const completionHint = 'canComplete: true. You may call blueprint__plan(operation:"complete") now.';
          if (scopedCells.length === 0) {
            const { data: { canComplete } } = reconcileBlueprint(
              { ...record, cells: [] }, args, readBlueprintObservations(args), record, observationRules,
            );
            return boundedResponse(
              BLUEPRINT_TOOL_NAMES.plan,
              {
                operation: "next_batch",
                blueprintId,
                ...(activePhase === undefined ? {} : { phaseId: activePhase.phaseId }),
                batch: [],
                complete: true,
                canComplete,
                ...(canComplete ? { hint: completionHint } : {}),
                materialProgress: lastMaterialProgress(record, equivalentPlaceWithByTarget),
                note: "No target cells match the requested phase/slice filter.",
              },
              maxResponseBytes,
              { operation: "next_batch", blueprintId, batchSize: 0 }
            );
          }
          type PhaseEvidence = { observedMap: Map<string, SpatialBlueprintObservedCell>; solidKeys: Set<string> };
          const mergeWindow = (auto?: readonly SpatialBlueprintObservedCell[], prior?: PhaseEvidence): PhaseEvidence => {
            const observedMap = readBlueprintObservations(args, auto);
            if (prior === undefined) return { observedMap, solidKeys: indexObservedSolids(observedMap, nonSupportingLabels) };
            for (const [key, cell] of observedMap) {
              if (cell.status !== "observed" && prior.observedMap.get(key)?.status === "observed") continue;
              prior.observedMap.set(key, cell);
              if (isObservedSupport(cell, nonSupportingLabels)) prior.solidKeys.add(key);
              else prior.solidKeys.delete(key);
            }
            return prior;
          };
          let cumulative: PhaseEvidence | undefined;
          let explicit: PhaseEvidence | undefined;
          const evaluatePhase = async (
            cells: readonly SpatialBlueprintCell[],
            wholeBlueprint: SpatialBlueprintRecord
          ) => {
            const scopedRecord = { ...wholeBlueprint, ...buildBlueprintMetadata(cells), cells };
            const autoObserved = await readPlanningObservations(scopedRecord.bounds, args, context.signal);
            const evidence = autoObserved === undefined
              ? (explicit ??= mergeWindow())
              : (cumulative = mergeWindow(autoObserved, cumulative));
            const reconciliation = reconcileBlueprint(
              scopedRecord,
              batchArgs,
              evidence.observedMap,
              wholeBlueprint,
              observationRules,
              wholeBlueprint.status === "in_progress" && hasCompletedBaseline(wholeBlueprint),
              evidence.solidKeys,
            );
            const { progress, canComplete } = reconcileProgress(wholeBlueprint, reconciliation);
            const { geometry, data } = reconciliation;
            const baselineKeys = new Set(progress.completionBaseline?.intactSolidKeys);
            const isBaselineCell = ({ x, y, z }: SpatialCellCoord) => baselineKeys.has(cellKey(x, y, z));
            const repairScope = progress.status === "in_progress" && cells.some(({ x, y, z }) => {
              const key = cellKey(x, y, z);
              return (baselineKeys.has(key) && isBaselineBreach(progress, key)) || isClearanceBreach(progress, key);
            });
            const repairGeometry = repairScope ? {
              ...geometry,
              missing: geometry.missing.filter(isBaselineCell),
              misplaced: geometry.misplaced.filter((item) => (item.inPlaceTransform && isBaselineCell(item)) ||
                isClearanceBreach(progress, cellKey(item.x, item.y, item.z))),
              readyNow: geometry.readyNow.filter(isBaselineCell),
              needsVantage: geometry.needsVantage.filter(isBaselineCell),
              unobserved: geometry.unobserved.filter(isBaselineCell),
            } : geometry;
            return {
              reconciliation, progress, canComplete, repairScope,
              observedBreachCount: repairGeometry.missing.length + repairGeometry.misplaced.length,
              ...selectBatch({ data, geometry: repairGeometry }, cellByKey),
            };
          };

          const isDeferredBlocked = (evaluation: Awaited<ReturnType<typeof evaluatePhase>>) => {
            if (evaluation.reachableNowCount > 0) return false;
            const sealedCount = evaluation.sealedClearCount + evaluation.sealedMissingCount;
            if (evaluation.repairScope) {
              const remaining = evaluation.observedBreachCount;
              return evaluation.candidateVantages.length === 0 && remaining > 0 && remaining === sealedCount;
            }
            const { total, matched, missing, misplaced, unobserved } = evaluation.reconciliation.data.counts;
            const remaining = missing + misplaced;
            const sealedOrUnobserved = evaluation.candidateVantages.length === 0 &&
              missing === evaluation.sealedMissingCount && misplaced === evaluation.sealedClearCount &&
              (sealedCount > 0 || (matched > 0 && unobserved > 0));
            const nearComplete = evaluation.candidateVantages.length === 0 &&
              total >= 6 && matched >= Math.ceil(total * 0.90) &&
              remaining > 0 && remaining <= Math.max(2, Math.ceil(total * 0.06));
            return sealedOrUnobserved || nearComplete;
          };
          let served = await evaluatePhase(scopedCells, record);
          const repairPhase = requestedPhaseId === undefined ? phaseWithBreach(served.progress) : undefined;
          if (repairPhase !== undefined && repairPhase !== activePhase) {
            activePhase = repairPhase;
            served = await evaluatePhase(cellsForPhase(repairPhase), withBlueprintProgress(record, served.progress));
          }
          // When no explicit phase was pinned and fresh observations confirm the
          // selected phase just completed, advance immediately without an extra round-trip.
          if (
            requestedPhaseId === undefined &&
            sliceY === undefined &&
            phases.length > 1 &&
            activePhase !== undefined &&
            !served.repairScope &&
            served.reconciliation.data.complete
          ) {
            const nextIncomplete = findIncompletePhase(phases, served.progress.phases);
            if (nextIncomplete !== undefined && nextIncomplete !== activePhase) {
              activePhase = nextIncomplete;
              served = await evaluatePhase(cellsForPhase(nextIncomplete), withBlueprintProgress(record, served.progress));
            }
          }
          let progress = served.progress;
          let deferredUnobservedPhases: string[] = [];
          let deferredBlockedPhases: string[] = [];
          const { counts, resumePhase } = served.reconciliation.data;
          let canComplete = served.canComplete;
          const unobservedOnly = counts.unobserved > 0 && counts.missing === 0 && counts.misplaced === 0;
          const deferredBlocked = isDeferredBlocked(served);
          const actorFloorY = served.reconciliation.geometry.actorPosition === undefined
            ? undefined
            : Math.floor(served.reconciliation.geometry.actorPosition.y);
          const remoteElevationRepair =
            served.repairScope &&
            served.reachableNowCount === 0 &&
            served.stepReachableVantage === undefined &&
            actorFloorY !== undefined &&
            served.candidateVantages.length > 0 &&
            served.candidateVantages.every((vantage) => Math.abs(vantage.y - actorFloorY) >= 4);
          if (requestedPhaseId === undefined && sliceY === undefined && phases.length > 1 && activePhase !== undefined) {
            if (served.repairScope && actorFloorY !== undefined && (deferredBlocked || remoteElevationRepair)) {
              const candidates = phases
                .slice(phases.indexOf(activePhase) + 1)
                .filter((phase) => phaseHasBreach(phase, progress));
              const deferred = new Map([[activePhase.phaseId, true]]);
              for (const candidate of candidates) {
                if (cumulative !== undefined && cumulative.observedMap === served.reconciliation.geometry.observedMap) {
                  cumulative = { observedMap: new Map(cumulative.observedMap), solidKeys: new Set(cumulative.solidKeys) };
                }
                const evaluated = await evaluatePhase(cellsForPhase(candidate), { ...record, progress });
                progress = evaluated.progress;
                canComplete = evaluated.canComplete;
                if (isDeferredBlocked(evaluated)) {
                  deferred.set(candidate.phaseId, true);
                } else if (
                  evaluated.batch.length > 0 ||
                  (deferredBlocked && evaluated.observedBreachCount > 0)
                ) {
                  activePhase = candidate;
                  served = evaluated;
                  deferredBlockedPhases = [...deferred.keys()];
                  break;
                }
              }
            } else if (!served.repairScope && (unobservedOnly || deferredBlocked)) {
              // Fresh observations can reveal actionable work outside the phase selected from the saved checkpoint.
              const preferred = unobservedOnly && (resumePhase?.status === "pending" || resumePhase?.status === "in_progress")
                ? phases.find((phase) => phase.phaseId === resumePhase.phaseId) : undefined;
              const candidates = deferredBlocked ? phases.slice(phases.indexOf(activePhase) + 1) : [];
              if (preferred !== undefined) candidates.unshift(preferred);
              const deferred = new Map([[activePhase.phaseId, !unobservedOnly]]);
              for (const candidate of new Set(candidates)) {
                if (candidate !== preferred) {
                  const completed = new Set(progress.phases?.filter((phase) => phase.status === "completed").map((phase) => phase.phaseId));
                  if (completed.has(candidate.phaseId) ||
                    candidate.dependsOn?.some((dependency) => !completed.has(dependency) && !deferred.has(dependency))) continue;
                }

                // The originally served window remains the binding evidence if every later phase is blocked.
                if (cumulative !== undefined && cumulative.observedMap === served.reconciliation.geometry.observedMap) {
                  cumulative = { observedMap: new Map(cumulative.observedMap), solidKeys: new Set(cumulative.solidKeys) };
                }
                const evaluated = await evaluatePhase(cellsForPhase(candidate), { ...record, progress });
                progress = evaluated.progress;
                canComplete = evaluated.canComplete;
                const { missing, misplaced } = evaluated.reconciliation.data.counts;
                if (isDeferredBlocked(evaluated)) {
                  deferred.set(candidate.phaseId, missing + misplaced > 0);
                } else if (evaluated.batch.length > 0 || missing > 0 || misplaced > 0) {
                  activePhase = candidate;
                  served = evaluated;
                  deferredUnobservedPhases = [...deferred].flatMap(([phaseId, blocked]) => blocked ? [] : [phaseId]);
                  deferredBlockedPhases = [...deferred].flatMap(([phaseId, blocked]) => blocked ? [phaseId] : []);
                  break;
                }
              }
            }
          }
          if (requestedPhaseId === undefined && sliceY === undefined && activePhase !== undefined &&
              (deferredBlockedPhases.length > 0 || deferredUnobservedPhases.length > 0)) {
            progress = { ...progress, currentPhaseId: activePhase.phaseId };
          }
          if (!await persistProgress(record, progress, {
            observedMap: served.reconciliation.geometry.observedMap, signal: context.signal,
          })) return cancelled();

          const {
            reconciliation: { data: reconciled, geometry }, batch, batchMode, candidateVantages, stepReachableVantage, nextVantages,
            needsVantageItems, needsSupportCount, actorOverlapSkipped, reachableNowCount, outOfReachCount, sealedClearCount, sealedMissingCount, occludedClearCount,
            repairScope, observedBreachCount,
          } = served;
          const phaseProgress = reconciled.phaseProgress?.find((phase) => phase.phaseId === activePhase?.phaseId);
          const phaseComplete = phaseProgress === undefined ? reconciled.complete : phaseProgress.status === "completed";
          const needsVantageCount = needsVantageItems.length;
          const sealedHint = [
            sealedClearCount > 0
              ? `${sealedClearCount} cleanup cell(s)`
              : undefined,
            sealedMissingCount > 0 && batch.length === 0 ? `${sealedMissingCount} missing cell(s)` : undefined,
          ].filter((label) => label !== undefined).join(" and ");
          const cleanupHint = [
            sealedHint.length > 0
              ? `${sealedHint} are completely enclosed by adjacent solid blocks (no exposed face from any vantage; see needsVantageSample).`
              : undefined,
            occludedClearCount > 0
              ? `${occludedClearCount} cleanup cell(s) have no face visible from your current eye position. See needsVantageSample.`
              : undefined,
          ].filter((hint) => hint !== undefined).join(" ");

          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "next_batch",
              blueprintId,
              revision: record.revision,
              status: progress.status,
              ...(progress.statusReason === undefined ? {} : { statusReason: progress.statusReason }),
              ...(activePhase === undefined
                ? {}
                : {
                    phase: {
                      phaseId: activePhase.phaseId,
                      title: activePhase.title,
                      ...(activePhase.goal === undefined ? {} : { goal: activePhase.goal }),
                      ...(activePhase.suggestedVantage === undefined
                        ? {}
                        : { suggestedVantage: activePhase.suggestedVantage }),
                      ...(activePhase.note === undefined ? {} : { note: activePhase.note }),
                    },
                  }),
              ...(deferredUnobservedPhases.length === 0 ? {} : { deferredUnobservedPhases }),
              ...(deferredBlockedPhases.length === 0 ? {} : { deferredBlockedPhases }),
              phaseComplete,
              canComplete,
              countsScope: activePhase !== undefined ? "phase" : sliceY !== undefined ? "slice" : "blueprint",
              counts: reconciled.counts,
              materialProgressScope: "blueprint",
              materialProgress: reconciled.materialProgress,
              ...(phaseComplete || reconciled.complete ? {} : { batchMode }),
              batch,
              ...(needsVantageCount > 0
                ? {
                    needsVantageCount,
                    needsVantageSample: needsVantageItems.slice(0, 6),
                  }
                : {}),
              ...(needsSupportCount > 0 ? { needsSupportCount } : {}),
              ...(candidateVantages.length > 0 ? { candidateVantages } : {}),
              ...(stepReachableVantage === undefined ? {} : { stepReachableVantage }),
              ...(nextVantages.length > 0 ? { nextVantages } : {}),
              ...(actorOverlapSkipped > 0 ? { actorOverlapSkipped } : {}),
              unobservedCount: reconciled.counts.unobserved,
              ...(reconciled.counts.unobserved > 0
                ? { unobservedSample: reconciled.unobserved.slice(0, 8) }
                : {}),
              hint:
                canComplete && reachableNowCount === 0
                  ? `${completionHint}${cleanupHint.length > 0 ? ` ${cleanupHint}` : ""} Any remaining minor work is optional.`
                  : batch.length > 0
                    ? batchMode === "clear"
                      ? 'If you need a batch-editing skill, look it up with capability__list({ query: "batch" }). Clear stage: submit all listed clear/mine steps in order (top-down, near-to-far) in one batch call. Placements begin automatically once clearing finishes.' +
                        (nextVantages.length > 0 ? " After this batch, nextVantages[0] reaches additional remaining cells in this phase." : "") +
                        (canComplete ? ` ${completionHint}` : "")
                      : 'If you need a batch-editing skill, look it up with capability__list({ query: "batch" }). Place stage: submit the listed steps in order in one batch call (bottom-up, far-to-near).' +
                        (batch.some(({ action }) => action === "transform_in_place")
                          ? " transform_in_place steps use a tool or item in place, without raw block placement or clearing to empty first." : "") +
                        (batch.some(({ expect }) => fluidLabels.has(expect))
                          ? " Fluid targets use a fluid item or container instead of solid block placement." : "") +
                        " Orientation-independent placements may omit support and face hints if the skill resolves visible adjacent supports." +
                        (nextVantages.length > 0 ? " After this batch, nextVantages[0] reaches additional remaining cells in this phase." : "") +
                        (canComplete ? ` ${completionHint}` : "")
                    : phaseComplete
                      ? 'This phase is complete! Call operation:"next_batch" (without phaseId) to advance to the next incomplete phase.'
                      : reconciled.complete
                        ? "This layer matches its targets. Other targets in this phase still lack a confirmed match."
                        : repairScope && observedBreachCount === 0
                          ? "Re-observe the known breaches before planning placements."
                          : cleanupHint.length > 0
                            ? `${cleanupHint}${stepReachableVantage === undefined ? "" : " Use stepReachableVantage for a same-level move without climbing/dropping."}`
                            : actorOverlapSkipped > 0 && needsVantageItems.length > 0 && needsVantageItems.every((item) => "reason" in item && item.reason === "actor_overlap")
                              ? "Remaining ready cells overlap your current standing position (see needsVantageSample) — step aside first before placing/editing them." +
                                (stepReachableVantage === undefined ? "" : " Use stepReachableVantage for a same-level move without climbing/dropping.")
                              : outOfReachCount > 0 && outOfReachCount === needsVantageCount
                                ? `All ${outOfReachCount} remaining ready cell(s) are outside the ${geometry.reachLimit} block reach limit (see needsVantageSample); reposition before editing.` +
                                  (stepReachableVantage === undefined ? "" : " Use stepReachableVantage for a same-level move without climbing/dropping.")
                                : needsVantageCount > 0
                                  ? `${needsVantageCount} missing cell(s) have solid supports that are out of reach or not visible from your current eye position (see needsVantageSample); reposition before placing.` +
                                    (stepReachableVantage === undefined ? "" : " Use stepReachableVantage for a same-level move without climbing/dropping.")
                                  : needsSupportCount > 0
                                    ? `${needsSupportCount} missing cell(s) currently have no observed solid adjacent support; build lower/adjacent supports first or inspect surrounding ground.`
                                    : "Remaining cells in this phase are unobserved; move closer or look at them first.",
            },
            maxResponseBytes,
            {
              operation: "next_batch",
              blueprintId,
              ...(activePhase === undefined ? {} : { phaseId: activePhase.phaseId }),
              batchSize: batch.length,
              phaseComplete,
            }
          );
        }

        if (operation === "delete") {
          const deleted = await options.store.delete(blueprintId);
          if (deleted && options.onChanged !== undefined) {
            options.onChanged(await options.store.list());
          }
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "delete",
              blueprintId,
              deleted,
            },
            maxResponseBytes,
            { operation: "delete", blueprintId, deleted }
          );
        }

        if (operation === "pause" || operation === "abandon" || operation === "resume" || operation === "complete") {
          const existing = await options.store.get(blueprintId);
          if (existing === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const reason =
            args.reason === undefined
              ? undefined
              : readNonEmptyString(args.reason, "reason", 300);
          const lifecycle = {
            revision: existing.revision + 1,
            status: ({ pause: "paused", abandon: "abandoned", resume: "in_progress", complete: "completed" } as const)[operation],
            ...(operation === "resume" || reason === undefined ? {} : { statusReason: reason }),
            updatedAt: clock(),
          };
          if (operation === "complete") {
            const autoObserved = args.observed === undefined && args.observedRegion === undefined
              ? await readPlanningObservations(existing.bounds, args, context.signal) : undefined;
            if (context.signal.aborted) return cancelled();
            const { solidCount, emptyCount } = existing;
            const reconciliation = autoObserved !== undefined || args.observed !== undefined ||
              args.observedRegion !== undefined || existing.progress !== undefined ||
              options.readObservedRegion !== undefined || solidCount === 0
              ? reconcileBlueprint(existing, args, readBlueprintObservations(args, autoObserved), existing, observationRules,
                  hasCompletedBaseline(existing) && (existing.progress?.completionBaseline?.intactSolidKeys.length ?? 0) > 0)
              : undefined;
            if (reconciliation !== undefined) {
              const { geometry, completion: { canComplete, counts, limits, matchedKeys, intactSubstitutedKeys, repair } } = reconciliation;
              const progress = reconciliationProgress(existing, reconciliation, lifecycle.updatedAt, equivalentPlaceWithByTarget);
              if (!canComplete) {
                const reopened = existing.status === "completed";
                await persistProgress(existing, {
                  ...progress,
                  status: reopened ? "in_progress" : existing.status ?? "in_progress",
                  ...(reopened ? {
                    statusReason: `Completion tolerance exceeded: ${counts.intactSolids}/${solidCount} intact solids, ${counts.missingSolids} open holes, ${counts.exposedOccupiedEmpty} exposed occupied clearances.`,
                  } : {}),
                });
                const revisionTool = allowManualDefine ? "define or blueprint__design" : "blueprint__design";
                const guidance = `Finish placements or remove scaffolding via next_batch, revise the blueprint with ${revisionTool}, or use abandon to retire it.`;
                const diagnostics = {
                  blueprintId, solidCount, emptyCount, counts, limits, guidance,
                  ...(repair === undefined ? {} : { repair }),
                };
                const exposedOccupied = geometry.misplaced.filter((cell) =>
                  cell.expect === "empty" && !isCellSealed(cell, geometry.observedSolidKeys)
                );
                const wrongMaterial = geometry.misplaced.filter((cell) => cell.expect !== "empty");
                const sample = ({ x, y, z, expect, actual }: { x: number; y: number; z: number; expect: string; actual: string }) =>
                  ({ x, y, z, expect, actual });
                const detailed = JSON.stringify({
                  ...diagnostics,
                  missing: geometry.missing.filter((cell) => !cell.sealed).slice(0, 3).map(sample),
                  misplaced: [...exposedOccupied, ...wrongMaterial].slice(0, 3).map(sample),
                });
                const summary = JSON.stringify(diagnostics);
                return {
                  status: "failed",
                  content: [detailed, summary, guidance].find((message) => Buffer.byteLength(message) <= maxResponseBytes)
                    ?? guidance.slice(0, maxResponseBytes),
                  metadata: { toolName: BLUEPRINT_TOOL_NAMES.plan, errorCode: "incomplete_blueprint" },
                };
              }
              const { statusReason: _oldReason, ...record } = existing;
              const spaceId = record.spaceId ?? normalizeBlueprintSpaceId(await options.resolveSpaceId?.());
              if (context.signal.aborted) return cancelled();
              const { statusReason: _oldProgressReason, ...checkpoint } = progress;
              const completionBaseline: SpatialBlueprintCompletionBaseline = {
                completedAt: lifecycle.updatedAt,
                intactSolidKeys: [...matchedKeys, ...intactSubstitutedKeys].sort(),
                matchedSolidCount: counts.matchedSolids,
                toleratedWrongMaterialCount: intactSubstitutedKeys.length,
                toleratedOccupiedEmptyCount: counts.exposedOccupiedEmpty,
              };
              const completed: SpatialBlueprintRecord = {
                ...record, ...lifecycle, progress: { ...checkpoint, ...lifecycle, completionBaseline },
                ...(spaceId === undefined ? {} : { spaceId }),
              };
              const { intactSolidKeys, ...baselineSummary } = completionBaseline;
              const summary = {
                operation, blueprint: summarizeBlueprint(completed, acceptedPlaceableMaterials),
                completionBaseline: { ...baselineSummary, intactSolidCount: intactSolidKeys.length },
              };
              const { counts: reconciledCounts, complete, missing, misplaced, unobserved } = reconciliation.data;
              const metadata = { operation, blueprintId, revision: completed.revision, status: completed.status };
              const compact = { counts: reconciledCounts, complete };
              const details = { ...compact, missing: missing.slice(0, 4), misplaced: misplaced.slice(0, 4), unobserved: unobserved.slice(0, 4) };
              const completionResponse = (evidence: typeof compact, apronSummary?: Record<string, unknown>) =>
                boundedResponse(BLUEPRINT_TOOL_NAMES.plan, { ...summary, reconciliation: evidence, apronSummary }, maxResponseBytes, metadata);
              const detailed = completionResponse(details);
              let response = detailed.status === "completed" ? detailed : completionResponse(compact);
              if (response.status !== "completed") return response;
              if (options.readObservedRegion !== undefined && args.observed === undefined && args.observedRegion === undefined &&
                  isFacilityApronEligible(completed)) {
                const evidence = await readApronEvidence(completed.bounds, {}, context.signal).catch(() => undefined);
                if (context.signal.aborted) return cancelled();
                if (evidence?.observations?.length) {
                  const { pitCount, pillarCount, floatingRemnantCount, priorityPatch } =
                    summarizeFacilityApronTerrain(completed, evidence.allRecords, evidence.observations, apronOptions);
                  if (pitCount >= 2 || pillarCount + floatingRemnantCount >= 1) {
                    const withApron = completionResponse(detailed.status === "completed" ? details : compact, {
                      pitCount, pillarCount, floatingRemnantCount, ...(priorityPatch ? { priorityPatch } : {}),
                      hint: 'Observed rough perimeter terrain within 4 cells of bounds; optional blueprint__plan(operation:"apron_batch", blueprintId) computes reachable subgrade fill and pillar-clear steps.',
                    });
                    if (withApron.status === "completed") response = withApron;
                  }
                }
              }
              await options.store.save(completed);
              options.onChanged?.(await options.store.list());
              return response;
            }
          }
          const { statusReason: _oldReason, ...record } = existing;
          const spaceId = operation === "complete" && record.spaceId === undefined
            ? normalizeBlueprintSpaceId(await options.resolveSpaceId?.())
            : record.spaceId;
          if (context.signal.aborted) return cancelled();
          let updated = { ...record, ...lifecycle, ...(spaceId === undefined ? {} : { spaceId }) };
          if (record.progress !== undefined) {
            const { statusReason: _oldProgressReason, completionBaseline, ...checkpoint } = record.progress;
            updated = {
              ...updated,
              progress: {
                ...checkpoint,
                ...(operation === "resume" || operation === "abandon" || completionBaseline === undefined
                  ? {}
                  : { completionBaseline }),
                ...lifecycle,
              },
            };
          }
          const { saved, reconciliation } = await saveBlueprint(updated, args, context.signal);
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation,
              blueprint: summarizeBlueprint(saved, acceptedPlaceableMaterials),
              ...(operation === "resume" && reconciliation === undefined ? {
                materialProgress: lastMaterialProgress(updated, equivalentPlaceWithByTarget),
                lastReconciledAt: updated.progress?.lastReconciledAt,
              } : {}),
              reconciliation,
            },
            maxResponseBytes,
            {
              operation,
              blueprintId,
              revision: updated.revision,
              status: saved.status,
            }
          );
        }

        if (operation === "define") {
          const title = readNonEmptyString(args.title, "title", 160);
          const note =
            args.note === undefined
              ? undefined
              : readNonEmptyString(args.note, "note", 500);
          if (args.shape !== undefined && args.cells !== undefined) {
            throw new BlueprintInputError(
              "provide either shape or cells for operation:\"define\", not both"
            );
          }
          const requestedCells =
            args.shape !== undefined
              ? expandShapeToCells(args.shape)
              : parseSpatialBlueprintCells(args.cells);
          const cells = requestedCells.map((cell) => {
            const canonicalExpect = equivalentPlaceWithByTarget.get(cell.expect);
            return canonicalExpect === undefined || canonicalExpect === cell.expect
              ? cell
              : { ...cell, expect: canonicalExpect };
          });
          const validKeys = new Set(cells.map((c) => cellKey(c.x, c.y, c.z)));
          const route =
            args.route === undefined
              ? undefined
              : parseSpatialConstructionRoute(args.route, validKeys, "route");
          const existing = await options.store.get(blueprintId);
          if (existing === null) {
            const current = await options.store.list();
            if (current.length >= MAX_SPATIAL_BLUEPRINTS) {
              return {
                status: "failed",
                content: boundedMessage(
                  `blueprint limit (${MAX_SPATIAL_BLUEPRINTS}) reached; delete an unused blueprint first`
                ),
                metadata: {
                  toolName: BLUEPRINT_TOOL_NAMES.plan,
                  errorCode: "limit_reached",
                },
              };
            }
          }
          const derived = buildBlueprintMetadata(cells);
          const revision = (existing?.revision ?? 0) + 1;
          const spaceId = normalizeBlueprintSpaceId(await options.resolveSpaceId?.()) ?? existing?.spaceId;
          if (context.signal.aborted) return cancelled();
          const updatedAt = clock();
          const record: SpatialBlueprintRecord = {
            blueprintId,
            revision,
            title,
            ...(spaceId === undefined ? {} : { spaceId }),
            ...(note === undefined ? {} : { note }),
            status: "planned",
            bounds: derived.bounds,
            cells,
            solidCount: derived.solidCount,
            emptyCount: derived.emptyCount,
            countsByExpect: derived.countsByExpect,
            ...(route === undefined ? {} : { route: { ...route, designedBy: "agent:manual" } }),
            ...(existing?.progress === undefined ? {} : {
              progress: {
                blueprintId, revision, status: "planned", totalCells: cells.length,
                matchedCells: 0, missingCells: 0, misplacedCells: 0, unobservedCells: cells.length, updatedAt,
              },
            }),
            updatedAt,
          };
          const { saved, reconciliation } = await saveBlueprint(record, args, context.signal);
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "define",
              blueprint: {
                ...summarizeBlueprint(saved, acceptedPlaceableMaterials),
                ...(args.shape !== undefined ? { cells: record.cells } : {}),
              },
              reconciliation,
            },
            maxResponseBytes,
            {
              operation: "define",
              blueprintId,
              revision: record.revision,
              totalCells: cells.length,
            }
          );
        }

        if (operation === "reconcile") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const phaseId = args.phaseId === undefined ? undefined : readNonEmptyString(args.phaseId, "phaseId", 64);
          const sliceY = readOptionalSliceY(args.sliceY);
          const phases = record.route?.phases ?? [];
          const phase = phaseId === undefined ? undefined : phases.find((entry) => entry.phaseId === phaseId);
          if (phaseId !== undefined && phase === undefined) {
            return {
              status: "failed",
              content: boundedMessage(phases.length === 0
                ? `blueprint ${blueprintId} has no phased construction route`
                : `phase "${phaseId}" not found in blueprint ${blueprintId}`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: phases.length === 0 ? "no_route" : "not_found",
              },
            };
          }
          const phaseKeys = phase === undefined ? undefined
            : new Set(phase.cells.map(({ x, y, z }) => cellKey(x, y, z)));
          const scopedCells = phaseKeys === undefined && sliceY === undefined ? record.cells
            : record.cells.filter(({ x, y, z }) =>
                (sliceY === undefined || y === sliceY) && (phaseKeys?.has(cellKey(x, y, z)) ?? true)
              );
          if (scopedCells.length === 0) {
            const { data: { canComplete } } = reconcileBlueprint(
              { ...record, cells: [] }, args, readBlueprintObservations(args), record, observationRules,
            );
            return boundedResponse(BLUEPRINT_TOOL_NAMES.plan, {
              operation, blueprintId, revision: record.revision,
              complete: true,
              canComplete,
              counts: { total: 0, matched: 0, missing: 0, misplaced: 0, unobserved: 0 },
              materialProgress: lastMaterialProgress(record, equivalentPlaceWithByTarget),
              note: "No target cells match the requested phase/slice filter.",
            }, maxResponseBytes, { operation, blueprintId, complete: true });
          }
          const scopedRecord = scopedCells === record.cells ? record
            : { ...record, ...buildBlueprintMetadata(scopedCells), cells: scopedCells };
          const poseArgs = await resolveEffectivePoseArgs(args);
          if (context.signal.aborted) return cancelled();
          const autoObserved = await readPlanningObservations(scopedRecord.bounds, poseArgs, context.signal);
          const reconciliation = reconcileBlueprint(scopedRecord, poseArgs, readBlueprintObservations(poseArgs, autoObserved), record, observationRules,
            record.status === "in_progress" && hasCompletedBaseline(record));
          const { progress, canComplete } = reconcileProgress(record, reconciliation);
          if (!await persistProgress(record, progress, {
            observedMap: reconciliation.geometry.observedMap, signal: context.signal,
          })) return cancelled();
          const reconciled = { ...reconciliation.data, canComplete, status: progress.status, statusReason: progress.statusReason };
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            fitReconcileResponseToBudget(reconciled, maxResponseBytes),
            maxResponseBytes,
            {
              operation, blueprintId, complete: reconciled.complete,
              missingCount: reconciled.counts.missing,
              misplacedCount: reconciled.counts.misplaced,
              unobservedCount: reconciled.counts.unobserved,
            },
          );
        }

        return {
          status: "failed",
          content: boundedMessage(
            `unsupported blueprint__plan operation: ${String(operation)}`
          ),
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.plan,
            errorCode: "invalid_arguments",
          },
        };
      } catch (error) {
        if (context.signal.aborted) return cancelled();
        if (error instanceof BlueprintInputError && !(error instanceof BlueprintCellRoleError && error.stored)) {
          return {
            status: "failed",
            content: `Blueprint planning arguments are invalid: ${boundedMessage(error.message)}`,
            metadata: {
              toolName: BLUEPRINT_TOOL_NAMES.plan,
              errorCode: "invalid_arguments",
            },
          };
        }
        return failureResult(
          error instanceof Error ? error : new Error(errorMessage(error)),
          BLUEPRINT_TOOL_NAMES.plan,
          "Blueprint planning"
        );
      }
    },
  };

  return [tool];
}

/** Sums confirmed solid placements across unfinished blueprints, including paused work. */
export function aggregatePlacedBlueprintMaterials(
  records: readonly SpatialBlueprintRecord[]
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { status, progress } of records) {
    if (
      status === "completed" || status === "abandoned" || progress?.materialProgress === undefined ||
      progress.status === "completed" || progress.status === "abandoned"
    ) continue;
    for (const [material, { matched }] of Object.entries(progress.materialProgress)) {
      if (matched > 0) counts.set(material, (counts.get(material) ?? 0) + matched);
    }
  }
  return counts;
}

/**
 * Formats the most recently updated active spatial blueprints into a compact,
 * game-agnostic per-Y coordinate reference for the ephemeral runtime context
 * tail (never mutating the system prompt or breaking prompt cache).
 */
export function formatActiveBlueprintsTail(
  records: readonly SpatialBlueprintRecord[],
  summarizedBlueprintIds?: ReadonlySet<string>,
  acceptedSubgradeMaterials?: readonly string[],
): string | undefined {
  const visible = records.filter((record) => {
    const status = record.status ?? "planned";
    return (status === "planned" || status === "in_progress") && record.progress?.status !== "completed";
  });
  if (visible.length === 0) {
    return undefined;
  }
  const latest = [...visible]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 2);
  const lines: string[] = [
    latest.every(({ blueprintId }) => summarizedBlueprintIds?.has(blueprintId))
      ? "Active spatial blueprints."
      : "Active spatial blueprint (reference coordinates — EMPTY cells are declared required-empty; temp-bridge cells connect disconnected frame parts):",
  ];

  for (const record of latest) {
    if (summarizedBlueprintIds?.has(record.blueprintId)) {
      const progress = record.progress;
      lines.push(`${record.blueprintId} [${record.status ?? "planned"}]${progress === undefined ? "" :
        ` ${progress.matchedCells}/${progress.totalCells} matched`}`);
      continue;
    }
    const solidMap = new Map<string, SpatialBlueprintCell>();
    const requiredEmptyKeys = new Set<string>();
    for (const cell of record.cells) {
      const k = cellKey(cell.x, cell.y, cell.z);
      if (cell.expect === "empty") {
        requiredEmptyKeys.add(k);
      } else {
        solidMap.set(k, cell);
      }
    }

    // Connected components of solid cells so corner/bridge cells between
    // disconnected components (e.g. cornerless hollow frames) are surfaced.
    const { componentByKey: compByKey, componentCount: nextComp } =
      computeSolidComponents(solidMap);

    const bridgeByKey = new Map<string, SpatialCellCoord>();
    if (nextComp > 1) {
      for (const cell of solidMap.values()) {
        for (const dir of ORTHOGONAL_DIRECTIONS) {
          const bx = cell.x + dir.dx;
          const by = cell.y + dir.dy;
          const bz = cell.z + dir.dz;
          const bk = cellKey(bx, by, bz);
          if (solidMap.has(bk) || requiredEmptyKeys.has(bk) || bridgeByKey.has(bk)) {
            continue;
          }
          const touched = new Set<number>();
          for (const nd of ORTHOGONAL_DIRECTIONS) {
            const cid = compByKey.get(cellKey(bx + nd.dx, by + nd.dy, bz + nd.dz));
            if (cid !== undefined) touched.add(cid);
          }
          if (touched.size >= 2) {
            bridgeByKey.set(bk, { x: bx, y: by, z: bz });
          }
        }
      }
    }

    const layers = new Map<
      number,
      {
        readonly solidsByMaterial: Map<string, string[]>;
        readonly empties: string[];
        readonly bridges: string[];
      }
    >();
    const getLayer = (y: number) => {
      let entry = layers.get(y);
      if (entry === undefined) {
        entry = { solidsByMaterial: new Map(), empties: [], bridges: [] };
        layers.set(y, entry);
      }
      return entry;
    };
    for (const cell of record.cells) {
      const layer = getLayer(cell.y);
      const coordStr = `(${cell.x},${cell.y},${cell.z})`;
      if (cell.expect === "empty") {
        layer.empties.push(coordStr);
      } else {
        const list = layer.solidsByMaterial.get(cell.expect);
        if (list === undefined) {
          layer.solidsByMaterial.set(cell.expect, [coordStr]);
        } else {
          list.push(coordStr);
        }
      }
    }
    for (const bridge of bridgeByKey.values()) {
      getLayer(bridge.y).bridges.push(`(${bridge.x},${bridge.y},${bridge.z})`);
    }

    const statusBadge = record.status === "in_progress" ? " [IN_PROGRESS]" : "";
    const remainingPhases = record.progress?.phases?.filter((phase) => phase.status !== "completed") ?? [];
    const occlusionNote = remainingPhases.length > 0 && remainingPhases.every((phase) => phase.status === "blocked_unobserved")
      ? " [all remaining cells occluded/unobserved — verify and complete or abandon]"
      : "";
    const progressBadge = (() => {
      if (record.progress === undefined) return "";
      const detailBits: string[] = [];
      if (record.emptyCount > 0) detailBits.push("incl. empty");
      if (record.progress.missingCells > 0) detailBits.push(`${record.progress.missingCells} missing`);
      if (record.progress.misplacedCells > 0) detailBits.push(`${record.progress.misplacedCells} misplaced`);
      if (record.progress.unobservedCells > 0) detailBits.push(`${record.progress.unobservedCells} unobs`);
      const phaseTag =
        record.progress.currentPhaseId === undefined
          ? ""
          : ` @${record.progress.currentPhaseId}`;
      const detailTag = detailBits.length > 0 ? ` (${detailBits.join(", ")})` : "";
      return `, progress=${record.progress.matchedCells}/${record.progress.totalCells}${phaseTag}${detailTag}`;
    })();
    lines.push(
      `${record.blueprintId} "${record.title}"${statusBadge} [(${record.bounds.min.x},${record.bounds.min.y},${record.bounds.min.z})..(${record.bounds.max.x},${record.bounds.max.y},${record.bounds.max.z}), ${record.solidCount} solid, ${record.emptyCount} empty${progressBadge}]${occlusionNote}:`
    );
    const materialProgress = record.progress?.materialProgress;
    const subgradeCount = acceptedSubgradeMaterials !== undefined && acceptedSubgradeMaterials.length > 0
      ? record.cells.filter(({ role }) => role === "subgrade").length
      : 0;
    const subgradeNote = subgradeCount > 0
      ? `subgrade (${subgradeCount} cells) accepts: ${acceptedSubgradeMaterials!.slice(0, 4).join("/")}`
      : undefined;
    let emittedMaterials = false;
    if (materialProgress !== undefined) {
      const materials = Object.keys(materialProgress).sort();
      const shown = materials.slice(0, 6).map((material) => {
        const { matched, total, remaining } = materialProgress[material]!;
        return `${material} ${matched}/${total} placed (${remaining} remaining)`;
      });
      if (shown.length < materials.length) shown.push(`+${materials.length - shown.length} more`);
      if (shown.length > 0) {
        lines.push(`  materials: ${shown.join(", ")}${subgradeNote === undefined ? "" : ` | ${subgradeNote}`}`);
        emittedMaterials = true;
      }
    }
    if (!emittedMaterials && subgradeNote !== undefined) {
      lines.push(`  ${subgradeNote}`);
    }
    if (record.route !== undefined && record.route.phases.length > 0) {
      const chain = record.route.phases
        .map((p) => `${p.phaseId}(${p.cells.length})`)
        .join(" -> ");
      lines.push(`  route: ${chain}`);
    }
    // Keep large blueprints compact in the ephemeral tail — fetch per-phase
    // slices on demand via blueprint__plan(operation:"next_batch"|"get_phase").
    if (record.cells.length > 32) {
      lines.push(
        `  (large blueprint: ${record.cells.length} cells persisted on disk; use blueprint__plan(operation:"next_batch", blueprintId:"${record.blueprintId}"))`
      );
      continue;
    }
    const sortedY = [...layers.keys()].sort((a, b) => a - b).slice(0, 8);
    for (const y of sortedY) {
      const layer = layers.get(y)!;
      const segments: string[] = [];
      for (const [mat, coords] of layer.solidsByMaterial.entries()) {
        const shown = coords.slice(0, 6).join(",");
        const more = coords.length > 6 ? `,+${coords.length - 6}` : "";
        segments.push(`${mat}@${shown}${more}`);
      }
      if (layer.bridges.length > 0) {
        segments.push(`temp-bridge@${layer.bridges.slice(0, 4).join(",")}`);
      }
      if (layer.empties.length > 0) {
        const shown = layer.empties.slice(0, 6).join(",");
        const more =
          layer.empties.length > 6 ? `,+${layer.empties.length - 6}` : "";
        segments.push(`EMPTY@${shown}${more}`);
      }
      lines.push(`  y=${y} (up-face of y=${y - 1} needs eye.y>${y}): ${segments.join(" | ")}`);
    }
    if (layers.size > 8) {
      lines.push(`  ... +${layers.size - 8} more elevation layers`);
    }
  }
  if (visible.length > latest.length) {
    lines.push(
      `(+${visible.length - latest.length} more active blueprint${visible.length - latest.length === 1 ? "" : "s"}; call blueprint__plan(operation:"list"))`,
    );
  }

  const text = lines.join("\n");
  if (text.length <= 1_400) return text;
  const cutAtNewline = text.lastIndexOf("\n", 1_396);
  const cut = cutAtNewline > 0 ? cutAtNewline : 1_397;
  return `${text.slice(0, cut)}\n...`;
}

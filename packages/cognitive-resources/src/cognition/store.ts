/**
 * Cohesive cognitive asset store seam.
 *
 * The store keeps immutable snapshots of projects, plans, designs, blueprints,
 * construction plans, assessments and plan attempts. It never deletes or
 * rewrites an earlier snapshot: revisions accumulate, exact refs resolve only
 * to a stored revision, and `latest` is an explicit request. Queries return
 * bounded summaries, never full assets.
 *
 * This is an in-memory seam suitable for tests and composition. A persistent
 * backend can implement the same interface without changing L5.5 callers.
 */

import type {
  EvidenceRef,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { CognitiveAssessmentStatus } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type {
  CognitiveProject,
  ProjectStatus,
} from "@ludensagent/cognitive-resources/cognition/projects/types";
import type {
  Plan,
  PlanStatus,
} from "@ludensagent/cognitive-resources/cognition/planning/types";
import type { DesignStudy } from "@ludensagent/cognitive-resources/cognition/design/types";
import type { Blueprint } from "@ludensagent/cognitive-resources/cognition/blueprint/types";
import type { ConstructionPlan } from "@ludensagent/cognitive-resources/cognition/construction/types";
import type {
  Assessment,
  PlanAttempt,
  PlanAttemptStatus,
} from "@ludensagent/cognitive-resources/cognition/assessment/types";
import type {
  BehavioralTrait,
  StockPolicy,
} from "@ludensagent/cognitive-resources/cognition/economics/types";
import type {
  LearningApplicationStatus,
  LearningRecord,
  LearningReviewStatus,
} from "@ludensagent/cognitive-resources/cognition/learning/types";
import {
  parseLearningRecord,
} from "@ludensagent/cognitive-resources/cognition/learning/validation";
import {
  learningScopeKey,
} from "@ludensagent/cognitive-resources/cognition/learning/canonical";
import {
  parseBehavioralTrait,
  parseStockPolicy,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import { parseResourceRef } from "@ludensagent/cognitive-resources/contracts/validation";
import { parseCognitiveProject } from "@ludensagent/cognitive-resources/cognition/projects/validation";
import { parsePlan } from "@ludensagent/cognitive-resources/cognition/planning/validation";
import { parseDesignStudy } from "@ludensagent/cognitive-resources/cognition/design/validation";
import { parseBlueprint } from "@ludensagent/cognitive-resources/cognition/blueprint/validation";
import { parseConstructionPlan } from "@ludensagent/cognitive-resources/cognition/construction/validation";
import {
  parseAssessment,
  parsePlanAttempt,
} from "@ludensagent/cognitive-resources/cognition/assessment/validation";
import {
  deepFreeze,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

export const COGNITIVE_ASSET_TYPES = [
  "project",
  "plan",
  "design",
  "blueprint",
  "construction-plan",
  "assessment",
  "plan-attempt",
  "stock-policy",
  "behavioral-trait",
  "learning-record",
] as const;

export type CognitiveAssetType = (typeof COGNITIVE_ASSET_TYPES)[number];

export type CognitiveAsset =
  | { readonly type: "project"; readonly value: CognitiveProject }
  | { readonly type: "plan"; readonly value: Plan }
  | { readonly type: "design"; readonly value: DesignStudy }
  | { readonly type: "blueprint"; readonly value: Blueprint }
  | {
      readonly type: "construction-plan";
      readonly value: ConstructionPlan;
    }
  | { readonly type: "assessment"; readonly value: Assessment }
  | { readonly type: "plan-attempt"; readonly value: PlanAttempt }
  | { readonly type: "stock-policy"; readonly value: StockPolicy }
  | { readonly type: "behavioral-trait"; readonly value: BehavioralTrait }
  | { readonly type: "learning-record"; readonly value: LearningRecord };

export type CognitiveAssetStatus =
  | { readonly kind: "project"; readonly value: ProjectStatus }
  | { readonly kind: "plan"; readonly value: PlanStatus }
  | {
      readonly kind: "assessment";
      readonly value: CognitiveAssessmentStatus;
    }
  | {
      readonly kind: "plan-attempt";
      readonly value: PlanAttemptStatus;
    }
  | {
      readonly kind: "learning-record";
      readonly value: {
        readonly review: LearningReviewStatus;
        readonly application: LearningApplicationStatus;
      };
    };

export interface CognitiveAssetSummary {
  readonly ref: ResourceRef;
  readonly type: CognitiveAssetType;
  readonly title: string;
  readonly summary: string;
  readonly status?: CognitiveAssetStatus;
  readonly projectId?: string;
  readonly updatedAt: number;
  /** Bounded references to evidence; not the evidence payload. */
  readonly references: readonly ResourceRef[];
}

export interface CognitiveAssetQuery {
  readonly text?: string;
  readonly types?: readonly CognitiveAssetType[];
  readonly projectId?: string;
  /** Trusted caller scope; omitted means the trusted global view. */
  readonly scope?: ResourceScope;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface CognitiveAssetPage {
  readonly items: readonly CognitiveAssetSummary[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
}

export interface CognitiveAssetSnapshot {
  /** Version 1 predates learning records; version 2 accepts them. */
  readonly version: 1 | 2;
  readonly providerId: string;
  readonly snapshots: readonly {
    readonly ref: ResourceRef;
    readonly asset: CognitiveAsset;
    readonly storedAt: number;
  }[];
}

export interface CognitiveAssetEntry {
  readonly asset: CognitiveAsset;
  readonly ref: ResourceRef;
  /** Time recorded by an exact snapshot read (with mode omitted). */
  readonly storedAt?: number;
  /** Effective project association; derived from a stored target if needed. */
  readonly projectId?: string;
}

export interface CognitiveAssetStore {
  readonly providerId: string;
  put(asset: CognitiveAsset): ResourceRef;
  /** Trusted snapshot membership for persistence, independent of read visibility. */
  hasStoredRef?(ref: ResourceRef): boolean;
  get(
    ref: ResourceRef,
    mode?: "exact" | "latest",
    scope?: ResourceScope,
  ): CognitiveAssetEntry | undefined;
  query(query: CognitiveAssetQuery): CognitiveAssetPage;
  /** Omitting options gives callers their own editable snapshot. */
  snapshot(options?: { readonly immutable: true }): CognitiveAssetSnapshot;
}

export interface CognitiveAssetStoreOptions {
  readonly providerId: string;
  readonly maxSnapshots?: number;
  readonly snapshot?: CognitiveAssetSnapshot;
  readonly clock?: () => number;
}

const MAX_SUMMARY_CHARS = 2_000;
const MAX_TITLE_CHARS = 500;
const MAX_QUERY_TEXT_CHARS = 2_000;
const MAX_REFERENCES = 8;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;

const storeSnapshots = new WeakSet<CognitiveAssetSnapshot>();

/** Only immutable snapshots issued by this store have already passed asset validation. */
export function isValidatedStoreSnapshot(snapshot: CognitiveAssetSnapshot): boolean {
  return storeSnapshots.has(snapshot);
}

function bounded(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function parseAssetValue(asset: CognitiveAsset): CognitiveAsset {
  const type = (asset as { readonly type?: unknown } | null)?.type;
  if (!COGNITIVE_ASSET_TYPES.includes(type as CognitiveAssetType)) {
    throw invalid("asset.type", "is unsupported");
  }
  switch (asset.type) {
    case "project":
      return {
        type: "project",
        value: parseCognitiveProject(asset.value, "asset.project"),
      };
    case "plan":
      return { type: "plan", value: parsePlan(asset.value, "asset.plan") };
    case "design":
      return {
        type: "design",
        value: parseDesignStudy(asset.value, "asset.design"),
      };
    case "blueprint":
      return {
        type: "blueprint",
        value: parseBlueprint(asset.value, "asset.blueprint"),
      };
    case "construction-plan":
      return {
        type: "construction-plan",
        value: parseConstructionPlan(asset.value, "asset.constructionPlan"),
      };
    case "assessment":
      return {
        type: "assessment",
        value: parseAssessment(asset.value, "asset.assessment"),
      };
    case "plan-attempt":
      return {
        type: "plan-attempt",
        value: parsePlanAttempt(asset.value, "asset.planAttempt"),
      };
    case "stock-policy":
      return {
        type: "stock-policy",
        value: parseStockPolicy(asset.value, "asset.stockPolicy"),
      };
    case "behavioral-trait":
      return {
        type: "behavioral-trait",
        value: parseBehavioralTrait(asset.value, "asset.behavioralTrait"),
      };
    case "learning-record":
      return {
        type: "learning-record",
        value: parseLearningRecord(asset.value, "asset.learningRecord"),
      };
  }
}

function parseAsset(asset: CognitiveAsset): CognitiveAsset {
  return Object.freeze(parseAssetValue(asset));
}

function currentRevision<
  T extends { readonly id: string },
>(revisions: readonly T[], currentRevisionId: string): T {
  const current = revisions.find(
    (revision) => revision.id === currentRevisionId,
  );
  if (current === undefined) {
    throw invalid("asset.revision", "chain is inconsistent");
  }
  return current;
}

function assetRevision(asset: CognitiveAsset): string {
  switch (asset.type) {
    case "project":
      return `p${asset.value.updatedAt}`;
    case "plan":
    case "blueprint":
    case "construction-plan":
    case "stock-policy":
    case "behavioral-trait":
    case "learning-record":
      return asset.value.currentRevisionId;
    case "design":
      return asset.value.revision;
    case "assessment":
      return `a${asset.value.createdAt}`;
    case "plan-attempt":
      return `t${asset.value.completedAt}`;
  }
}

function assetRef(
  providerId: string,
  asset: CognitiveAsset,
): ResourceRef {
  return Object.freeze({
    providerId,
    resourceType: asset.type,
    resourceId: asset.value.id,
    revision: assetRevision(asset),
  });
}

function directProjectId(
  asset: CognitiveAsset,
): string | undefined {
  switch (asset.type) {
    case "project":
      return asset.value.id;
    case "plan":
    case "design":
    case "blueprint":
    case "construction-plan":
    case "assessment":
      return asset.value.projectId;
    case "plan-attempt":
      return asset.value.projectId;
    case "stock-policy":
    case "behavioral-trait":
    case "learning-record":
      return undefined;
  }
}

function assetTitle(asset: CognitiveAsset): string {
  switch (asset.type) {
    case "project":
      return bounded(asset.value.title, MAX_TITLE_CHARS);
    case "plan":
      return bounded(`Plan ${asset.value.id}`, MAX_TITLE_CHARS);
    case "design":
      return bounded(`Design ${asset.value.id}`, MAX_TITLE_CHARS);
    case "blueprint":
      return bounded(
        `Blueprint ${asset.value.id}: ${
          currentRevision(
            asset.value.revisions,
            asset.value.currentRevisionId,
          ).intent.statement
        }`,
        MAX_TITLE_CHARS,
      );
    case "construction-plan":
      return bounded(`Construction ${asset.value.id}`, MAX_TITLE_CHARS);
    case "assessment":
      return bounded(
        `Assessment ${asset.value.kind} ${asset.value.id}`,
        MAX_TITLE_CHARS,
      );
    case "plan-attempt":
      return bounded(`Plan attempt ${asset.value.id}`, MAX_TITLE_CHARS);
    case "stock-policy":
      return bounded(`Stock policy ${asset.value.id}`, MAX_TITLE_CHARS);
    case "behavioral-trait":
      return bounded(
        `Behavioral trait ${
          currentRevision(
            asset.value.revisions,
            asset.value.currentRevisionId,
          ).name
        }`,
        MAX_TITLE_CHARS,
      );
    case "learning-record":
      return bounded(
        `Learning record ${asset.value.id}: ${
          currentRevision(
            asset.value.revisions,
            asset.value.currentRevisionId,
          ).proposal.input.summary
        }`,
        MAX_TITLE_CHARS,
      );
  }
}

function assetSummaryText(asset: CognitiveAsset): string {
  switch (asset.type) {
    case "project":
      return `status ${asset.value.status}; ${asset.value.milestones.length} milestones; ${asset.value.blockers.length} blockers`;
    case "plan": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return `status ${current.status}; ${current.activities.length} activities; ${current.assumptions.length} assumptions`;
    }
    case "design":
      return `${asset.value.requirements.length} requirements; ${asset.value.alternatives.length} alternatives`;
    case "blueprint": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return `${current.components.length} components; ${current.relations.length} relations`;
    }
    case "construction-plan": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return `completeness ${current.diagnostics.completeness}; ${current.tasks.length} tasks; ${current.blockers.length} blockers; ${current.resourceEstimate.unknownEntryIds.length} unknown resource entries`;
    }
    case "assessment":
      return asset.value.summary;
    case "plan-attempt":
      return `status ${asset.value.status}; ${asset.value.outcome.length} outcome refs; ${asset.value.blockers.length} blockers`;
    case "stock-policy": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return `status ${current.status}; ${current.targets.length} targets`;
    }
    case "behavioral-trait": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return `status ${current.status}; ${current.contexts.length} contexts; ${current.supporting.length} supports; ${current.counter.length} counter-evidence`;
    }
    case "learning-record": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return [
        `review ${current.review.status}`,
        `application ${current.application.status}`,
        `${current.proposal.evidence.length} supports`,
        `${current.proposal.counterEvidence.length} counter-evidence`,
        `target ${current.proposal.input.target.kind}`,
      ].join("; ");
    }
  }
}

function assetStatus(
  asset: CognitiveAsset,
): CognitiveAssetStatus | undefined {
  switch (asset.type) {
    case "project":
      return { kind: "project", value: asset.value.status };
    case "plan":
      return {
        kind: "plan",
        value: currentRevision(
          asset.value.revisions,
          asset.value.currentRevisionId,
        ).status,
      };
    case "assessment":
      return { kind: "assessment", value: asset.value.status };
    case "plan-attempt":
      return { kind: "plan-attempt", value: asset.value.status };
    case "learning-record": {
      const current = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      );
      return {
        kind: "learning-record",
        value: {
          review: current.review.status,
          application: current.application.status,
        },
      };
    }
    case "construction-plan":
    case "design":
    case "blueprint":
    case "stock-policy":
    case "behavioral-trait":
      return undefined;
  }
}

function createdAtOfCurrent(value: {
  readonly revisions: readonly {
    readonly id: string;
    readonly createdAt: number;
  }[];
  readonly currentRevisionId: string;
}): number {
  return currentRevision(value.revisions, value.currentRevisionId).createdAt;
}

function assetUpdatedAt(asset: CognitiveAsset): number {
  switch (asset.type) {
    case "project":
      return asset.value.updatedAt;
    case "plan":
    case "blueprint":
    case "construction-plan":
    case "stock-policy":
    case "behavioral-trait":
    case "learning-record":
      return createdAtOfCurrent(asset.value);
    case "design":
      return asset.value.createdAt;
    case "assessment":
      return asset.value.createdAt;
    case "plan-attempt":
      return asset.value.completedAt;
  }
}

function assetEvidence(asset: CognitiveAsset): readonly EvidenceRef[] {
  switch (asset.type) {
    case "project":
      return asset.value.evidence;
    case "plan":
      return currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      ).evidence;
    case "design":
      return asset.value.evidence;
    case "blueprint":
      return currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      ).provenance.evidence;
    case "construction-plan":
      return currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      ).evidence;
    case "assessment":
      return asset.value.evidence;
    case "plan-attempt":
      return [...asset.value.evidence, ...asset.value.outcome];
    case "stock-policy":
      return currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      ).evidence;
    case "behavioral-trait":
      return currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      ).evidence;
    case "learning-record": {
      const proposal = currentRevision(
        asset.value.revisions,
        asset.value.currentRevisionId,
      ).proposal;
      return [...proposal.evidence, ...proposal.counterEvidence].map(
        (entry, index) => ({
          id: `learning-evidence-${index}`,
          source: entry.ref,
          relation: entry.relation,
        }),
      );
    }
  }
}

function summarize(
  ref: ResourceRef,
  asset: CognitiveAsset,
  projectId: string | undefined,
): CognitiveAssetSummary {
  const references = [
    ...new Map(
      assetEvidence(asset).map((entry) => [
        JSON.stringify([
          entry.source.providerId,
          entry.source.resourceType,
          entry.source.resourceId,
          entry.source.revision,
          entry.source.contentHash,
        ]),
        entry.source,
      ]),
    ).values(),
  ].slice(0, MAX_REFERENCES);
  const status = assetStatus(asset);
  return {
    ref,
    type: asset.type,
    title: assetTitle(asset),
    summary: bounded(assetSummaryText(asset), MAX_SUMMARY_CHARS),
    ...(status === undefined ? {} : { status }),
    ...(projectId === undefined ? {} : { projectId }),
    updatedAt: assetUpdatedAt(asset),
    references,
  };
}


function refKey(
  ref: Pick<ResourceRef, "resourceType" | "resourceId">,
  revision?: string,
): string {
  return JSON.stringify([ref.resourceType, ref.resourceId, revision]);
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  if (!/^\d+$/.test(cursor)) {
    throw invalid("cursor", "is invalid");
  }
  return Number(cursor);
}

function restoredRef(
  providerId: string,
  asset: CognitiveAsset,
  ref: ResourceRef,
): ResourceRef {
  const parsed = parseResourceRef(ref, "snapshot.ref");
  if (parsed.contentHash !== undefined) {
    throw invalid(
      "snapshot.ref.contentHash",
      "must be absent from a derived asset ref",
    );
  }
  const expected = assetRef(providerId, asset);
  if (
    parsed.providerId !== providerId ||
    parsed.resourceType !== expected.resourceType ||
    parsed.resourceId !== expected.resourceId ||
    parsed.revision !== expected.revision
  ) {
    throw invalid("snapshot.ref", "does not match its asset");
  }
  return expected;
}

interface OutboundReference {
  readonly ref: ResourceRef;
  readonly field: string;
  readonly projectId?: string;
}

function outboundReferences(asset: CognitiveAsset): OutboundReference[] {
  switch (asset.type) {
    case "project":
      return [
        ...(asset.value.currentPlanRef === undefined
          ? []
          : [{
              ref: asset.value.currentPlanRef,
              field: "currentPlanRef",
              projectId: asset.value.id,
            }]),
        ...(asset.value.currentBlueprintRef === undefined
          ? []
          : [{
              ref: asset.value.currentBlueprintRef,
              field: "currentBlueprintRef",
              projectId: asset.value.id,
            }]),
      ];
    case "plan":
      return asset.value.revisions.flatMap((revision) =>
        [revision.designRef, revision.blueprintRef]
          .filter((ref): ref is ResourceRef => ref !== undefined)
          .map((ref) => ({
            ref,
            field: `plan.${
              ref === revision.designRef ? "designRef" : "blueprintRef"
            }`,
            projectId: asset.value.projectId,
          })),
      );
    case "blueprint":
      return asset.value.revisions.flatMap((revision) =>
        revision.provenance.designRef === undefined
          ? []
          : [{
              ref: revision.provenance.designRef,
              field: "blueprint.designRef",
              projectId: asset.value.projectId,
            }],
      );
    case "construction-plan":
      return asset.value.revisions.map((revision) => ({
        ref: revision.blueprintRef,
        field: "constructionPlan.blueprintRef",
        projectId: asset.value.projectId,
      }));
    case "assessment":
      return [{
        ref: asset.value.target,
        field: "assessment.target",
        ...(asset.value.projectId === undefined
          ? {}
          : { projectId: asset.value.projectId }),
      }];
    case "plan-attempt":
      return [{
        ref: asset.value.planRef,
        field: "planAttempt.planRef",
        ...(asset.value.projectId === undefined
          ? {}
          : { projectId: asset.value.projectId }),
      }];
    case "design":
      return [];
    case "stock-policy":
    case "behavioral-trait":
      // Long-lived economic records carry evidence, not project targets; they
      // do not establish cross-project structural references.
      return [];
    case "learning-record":
      // Evidence and target refs are associations, never ownership. They stay
      // out of the project-association graph.
      return [];
  }
}

function assertProjectAssociation(
  asset: CognitiveAsset,
  projectIdOfStored: (ref: ResourceRef) => string | undefined,
): void {
  const owner = directProjectId(asset);
  if (owner === undefined) {
    return;
  }
  for (const reference of outboundReferences(asset)) {
    const referencedProject = projectIdOfStored(reference.ref);
    if (
      referencedProject !== undefined &&
      referencedProject !== owner
    ) {
      throw invalid(
        `asset.${reference.field}`,
        "must reference an asset owned by the same project",
      );
    }
  }
}

export function createInMemoryCognitiveAssetStore(
  options: CognitiveAssetStoreOptions,
): CognitiveAssetStore {
  const providerId = options.providerId;
  const maxSnapshots = options.maxSnapshots ?? 10_000;
  const clock = options.clock ?? Date.now;
  if (!Number.isInteger(maxSnapshots) || maxSnapshots < 1) {
    throw invalid("maxSnapshots", "must be a positive integer");
  }
  if (
    options.snapshot !== undefined &&
    (options.snapshot.version !== 1 && options.snapshot.version !== 2)
  ) {
    throw invalid("snapshot.version", "is unsupported");
  }
  if (
    options.snapshot !== undefined &&
    options.snapshot.providerId !== providerId
  ) {
    throw invalid("snapshot.providerId", "does not match the store");
  }
  if ((options.snapshot?.snapshots.length ?? 0) > maxSnapshots) {
    throw invalid("snapshot", "exceeds maxSnapshots");
  }

  type StoredEntry = CognitiveAssetSnapshot["snapshots"][number];
  const snapshots: StoredEntry[] = [];
  const persistedEntries: StoredEntry[] = [];
  const byRefKey = new Map<string, StoredEntry>();
  const revisionsByAsset = new Map<string, number[]>();
  // A null owner means incoming references name more than one project.
  const incomingOwners = new Map<string, string | null>();
  const indirectReferences = new Set<OutboundReference>();
  const circular = Symbol("circular project association");
  type Owner = string | null | typeof circular | Set<string>;
  // All refs waiting on the same missing target share a set. Resolving that
  // target publishes the owner to every dependent, including forward chains.
  const projectsByRef = new Map<string, Owner>();
  let hasCircularReferences = false;
  let timestampsRoundTrip = true;
  let queryOrder: number[] | undefined;
  let immutableSnapshot: CognitiveAssetSnapshot | undefined;

  function associate(key: string, owner: Owner): Owner {
    let waiting = projectsByRef.get(key);
    if (!(waiting instanceof Set)) {
      projectsByRef.set(key, owner);
      if (owner instanceof Set) owner.add(key);
      return owner;
    }
    if (waiting === owner) {
      owner = circular;
      hasCircularReferences = true;
    } else if (owner instanceof Set && owner.size < waiting.size) {
      // Moving the smaller unresolved set bounds work across arbitrary insertion orders.
      [owner, waiting] = [waiting, owner];
    }
    for (const ref of waiting) {
      projectsByRef.set(ref, owner);
      if (owner instanceof Set) owner.add(ref);
    }
    return owner;
  }

  function append(entry: StoredEntry): void {
    const { asset, ref } = entry;
    const index = snapshots.length;
    snapshots.push(Object.freeze(entry));
    timestampsRoundTrip &&= Number.isSafeInteger(entry.storedAt) &&
      entry.storedAt >= 0 && !Object.is(entry.storedAt, -0);
    const exactKey = refKey(ref, ref.revision);
    byRefKey.set(exactKey, entry);
    const key = refKey(ref);
    const revisions = revisionsByAsset.get(key);
    if (revisions === undefined) {
      revisionsByAsset.set(key, [index]);
    } else {
      revisions.push(index);
    }

    for (const reference of outboundReferences(asset)) {
      const { ref: target, projectId } = reference;
      if (projectId === undefined || target.providerId !== providerId) continue;
      // Incoming checks match exact or unversioned targets, independent of a hash.
      const targetKey = refKey(target, target.revision);
      const owner = incomingOwners.get(targetKey);
      incomingOwners.set(targetKey, owner === undefined || owner === projectId ? projectId : null);
      // Direct owners are checked when either endpoint is inserted. Only these
      // targets can inherit an owner later through a third asset.
      if (
        target.contentHash === undefined &&
        (target.resourceType === "assessment" || target.resourceType === "plan-attempt")
      ) {
        indirectReferences.add(reference);
      }
    }
    let owner: Owner = directProjectId(asset) ?? null;
    if (owner === null && (asset.type === "assessment" || asset.type === "plan-attempt")) {
      const target = asset.type === "assessment" ? asset.value.target : asset.value.planRef;
      if (target.providerId === providerId && target.contentHash === undefined) {
        const targetKey = refKey(target, target.revision);
        const known = projectsByRef.get(targetKey);
        if (known === undefined) {
          owner = new Set([targetKey]);
          projectsByRef.set(targetKey, owner);
        } else {
          owner = known;
        }
      }
    }
    owner = associate(exactKey, owner);
    // Unversioned structural references resolve to the first stored revision.
    if (revisions === undefined) associate(key, owner);
    queryOrder = undefined;
    immutableSnapshot = undefined;
  }

  function assertScope(asset: CognitiveAsset, restoring: boolean): void {
    if (asset.type !== "project" && asset.type !== "learning-record") return;
    const key = refKey({ resourceType: asset.type, resourceId: asset.value.id });
    const first = revisionsByAsset.get(key)?.[0];
    if (first === undefined) return;
    const prior = snapshots[first]!.asset;
    if (
      prior.type === "learning-record" && asset.type === "learning-record" &&
      learningScopeKey(prior.value.ownerScope) !== learningScopeKey(asset.value.ownerScope)
    ) {
      throw invalid(
        restoring ? "snapshot.learningRecordScope" : "asset.learningRecord.ownerScope",
        "must not change across learning record revisions",
      );
    }
    if (
      prior.type === "project" && asset.type === "project" &&
      learningScopeKey(prior.value.scope.resourceScope) !== learningScopeKey(asset.value.scope.resourceScope)
    ) {
      throw invalid(
        restoring ? "snapshot.projectScope" : "asset.project.scope.resourceScope",
        "must not change across project revisions",
      );
    }
  }

  const trusted = options.snapshot !== undefined && isValidatedStoreSnapshot(options.snapshot);
  for (const entry of options.snapshot?.snapshots ?? []) {
    const asset = trusted ? entry.asset : parseAsset(entry.asset);
    const ref = trusted ? entry.ref : restoredRef(providerId, asset, entry.ref);
    if (byRefKey.has(refKey(ref, ref.revision))) {
      throw invalid("snapshot", "contains duplicate asset refs");
    }
    append({ ref, asset, storedAt: entry.storedAt });
    if (trusted) persistedEntries.push(entry);
  }
  // Index every target first, including forward references in restored files.
  for (const { asset } of snapshots) {
    if (asset.type === "learning-record" && options.snapshot?.version === 1) {
      throw invalid("snapshot", "version 1 does not support learning records");
    }
    assertProjectAssociation(asset, projectIdOfStored);
    assertScope(asset, true);
  }

  function projectIdOfStored(ref: ResourceRef): string | undefined {
    if (ref.providerId !== providerId || ref.contentHash !== undefined) return undefined;
    const owner = projectsByRef.get(refKey(ref, ref.revision));
    if (owner === circular) throw new RangeError("cyclic cognitive asset project association");
    return typeof owner === "string" ? owner : undefined;
  }

  function conflictsWithIncoming(key: string, projectId: string): boolean {
    const owner = incomingOwners.get(key);
    return owner !== undefined && owner !== projectId;
  }

  function scopeMatches(
    requested: Extract<
      ResourceScope,
      { type: "agent" | "world" | "session" | "adapter" }
    >,
    candidate: ResourceScope,
  ): boolean {
    return learningScopeKey(requested) === learningScopeKey(candidate);
  }

  function visible(
    { asset, ref }: StoredEntry,
    scope: ResourceScope | undefined,
  ): boolean {
    if (asset.type === "learning-record") {
      const owner = asset.value.ownerScope;
      // The trusted global view may see global-owned learning records; it
      // never reveals another owner's records. Every explicit scope must match
      // exactly, including global.
      if (scope === undefined) {
        return owner.type === "global";
      }
      return learningScopeKey(scope) === learningScopeKey(owner);
    }
    if (scope === undefined || scope.type === "global") {
      return true;
    }
    if (scope.type === "project") {
      return projectIdOfStored(ref) === scope.projectId;
    }
    const projectId = projectIdOfStored(ref);
    if (projectId === undefined) {
      return false;
    }
    const projectKey = refKey({ resourceType: "project", resourceId: projectId });
    const first = revisionsByAsset.get(projectKey)?.[0];
    const project = first === undefined ? undefined : snapshots[first]!.asset;
    return project?.type === "project" && scopeMatches(scope, project.value.scope.resourceScope);
  }

  return {
    providerId,

    hasStoredRef(ref) {
      return ref.providerId === providerId && ref.revision !== undefined &&
        ref.contentHash === undefined && byRefKey.has(refKey(ref, ref.revision));
    },

    put(asset: CognitiveAsset): ResourceRef {
      const parsed = parseAsset(asset);
      assertScope(parsed, false);
      assertProjectAssociation(parsed, projectIdOfStored);
      const ref = assetRef(providerId, parsed);
      const exactKey = refKey(ref, ref.revision);
      const projectId = directProjectId(parsed);
      if (
        projectId !== undefined &&
        (conflictsWithIncoming(exactKey, projectId) || conflictsWithIncoming(refKey(ref), projectId))
      ) {
        throw invalid("asset.projectId", "conflicts with a stored cross-project reference");
      }
      const existing = byRefKey.get(exactKey);
      if (existing !== undefined) {
        if (
          JSON.stringify(existing.asset) === JSON.stringify(parsed)
        ) {
          return existing.ref;
        }
        throw invalid(
          "asset.revision",
          "already exists with different content",
        );
      }
      if (snapshots.length >= maxSnapshots) {
        throw invalid("store", "snapshot limit reached");
      }
      append({ ref, asset: parsed, storedAt: clock() });
      return ref;
    },

    get(
      ref: ResourceRef,
      mode?: "exact" | "latest",
      scope?: ResourceScope,
    ): CognitiveAssetEntry | undefined {
      if (ref.providerId !== providerId) {
        return undefined;
      }
      let found: StoredEntry | undefined;
      if (mode === "latest") {
        const revisions = revisionsByAsset.get(refKey(ref));
        if (revisions === undefined) return undefined;
        for (let i = revisions.length - 1; i >= 0; i--) {
          const entry = snapshots[revisions[i]!]!;
          if (visible(entry, scope)) {
            found = entry;
            break;
          }
        }
      } else if (ref.revision !== undefined && ref.contentHash === undefined) {
        found = byRefKey.get(refKey(ref, ref.revision));
        if (found !== undefined && !visible(found, scope)) return undefined;
      }
      if (found === undefined) return undefined;
      const projectId = projectIdOfStored(found.ref);
      return {
        asset: mode === undefined ? structuredClone(found.asset) : found.asset,
        ref: found.ref,
        ...(mode === undefined ? { storedAt: found.storedAt } : {}),
        ...(projectId === undefined ? {} : { projectId }),
      };
    },

    query(query: CognitiveAssetQuery): CognitiveAssetPage {
      const offset = parseCursor(query.cursor);
      if (
        query.limit !== undefined &&
        (!Number.isInteger(query.limit) || query.limit < 1)
      ) {
        throw invalid("limit", "must be a positive integer");
      }
      const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
      const text = query.text?.trim().toLowerCase() ?? "";
      if (text.length > MAX_QUERY_TEXT_CHARS) {
        throw invalid(
          "text",
          `must be at most ${MAX_QUERY_TEXT_CHARS} characters`,
        );
      }
      if (hasCircularReferences) throw new RangeError("cyclic cognitive asset project association");
      queryOrder ??= Array.from(revisionsByAsset.values(), (revisions) => revisions[revisions.length - 1]!)
        .sort((left, right) => snapshots[right]!.storedAt - snapshots[left]!.storedAt || right - left);
      const items: CognitiveAssetSummary[] = [];
      let matched = 0;
      for (const index of queryOrder) {
        const entry = snapshots[index]!;
        const { asset, ref } = entry;
        if (query.types !== undefined && !query.types.includes(asset.type)) continue;
        if (!visible(entry, query.scope)) continue;
        const projectId = projectIdOfStored(ref);
        if (query.projectId !== undefined && query.projectId !== projectId) continue;
        if (
          text.length > 0 &&
          !assetTitle(asset).toLowerCase().includes(text) &&
          !bounded(assetSummaryText(asset), MAX_SUMMARY_CHARS).toLowerCase().includes(text)
        ) continue;
        if (matched++ < offset) continue;
        if (items.length === limit) {
          return { items, nextCursor: String(offset + limit), truncated: true };
        }
        items.push(summarize(ref, asset, projectId));
      }
      return { items, truncated: false };
    },

    snapshot(options): CognitiveAssetSnapshot {
      if (options?.immutable) {
        if (immutableSnapshot === undefined) {
          // Preserve snapshot()'s JSON representation. Only new assets need
          // detaching; older generations can share their frozen entries.
          for (let i = persistedEntries.length; i < snapshots.length; i++) {
            const entry = snapshots[i]!;
            persistedEntries.push(Object.freeze({
              ...entry,
              asset: deepFreeze(JSON.parse(JSON.stringify(entry.asset)) as CognitiveAsset),
            }));
          }
          immutableSnapshot = Object.freeze({
            version: 2, providerId, snapshots: Object.freeze(persistedEntries.slice()),
          });
          let valid = timestampsRoundTrip;
          for (const reference of indirectReferences) {
            const owner = projectsByRef.get(refKey(reference.ref, reference.ref.revision));
            if (owner === undefined || owner === null || owner instanceof Set) continue;
            if (owner !== reference.projectId) {
              valid = false;
              break;
            }
            indirectReferences.delete(reference);
          }
          // Leave invalid snapshots unmarked so storage reports the original
          // validation error, after its generation and envelope checks.
          if (valid && providerId.length > 0) storeSnapshots.add(immutableSnapshot);
        }
        return immutableSnapshot;
      }
      return {
        version: 2,
        providerId,
        snapshots: snapshots.map((entry) => ({
          ref: entry.ref,
          asset: JSON.parse(JSON.stringify(entry.asset)) as CognitiveAsset,
          storedAt: entry.storedAt,
        })),
      };
    },
  };
}

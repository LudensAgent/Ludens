/**
 * Shared validation for immutable, append-only revision chains.
 *
 * Plans and blueprints both keep every earlier revision and append a new one.
 * They share the same linear-chain invariants: one root, one successor per
 * revision, timestamps never move backwards, and the current id names the
 * last revision.
 */

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import { invalid } from "@ludensagent/cognitive-resources/cognition/validation-support";

export interface RevisionLink {
  readonly id: string;
  /** Opaque revision label. */
  readonly revision: string;
  readonly supersedes?: string;
  readonly createdAt: number;
}

export interface RevisionAsset<TRevision extends RevisionLink> {
  readonly id: string;
  readonly projectId: string;
  readonly revisions: readonly TRevision[];
  readonly currentRevisionId: string;
}

export interface RevisionDocument<TRevision extends RevisionLink> {
  readonly id: string;
  readonly revisions: readonly TRevision[];
  readonly currentRevisionId: string;
}

/**
 * Appends one revision and re-validates the resulting asset. The caller has
 * already parsed and validated the new revision.
 */
export function appendRevisionDocument<
  TRevision extends RevisionLink,
  TAsset extends RevisionDocument<TRevision>,
>(
  asset: TAsset,
  revision: TRevision,
  expectedCurrentRevisionId: string,
  parseAsset: (value: unknown) => TAsset,
): TAsset {
  if (expectedCurrentRevisionId !== asset.currentRevisionId) {
    throw invalid(
      "options.expectedCurrentRevisionId",
      "does not match the current revision",
    );
  }
  if (asset.revisions.some((entry) => entry.id === revision.id)) {
    throw invalid(
      "revision.id",
      `revision ${revision.id} already exists`,
    );
  }
  if (
    asset.revisions.some((entry) => entry.revision === revision.revision)
  ) {
    throw invalid(
      "revision.revision",
      `revision label ${revision.revision} already exists`,
    );
  }
  return parseAsset({
    ...asset,
    revisions: [
      ...asset.revisions,
      { ...revision, supersedes: asset.currentRevisionId },
    ],
    currentRevisionId: revision.id,
  });
}

export function appendRevisionAsset<
  TRevision extends RevisionLink,
  TAsset extends RevisionAsset<TRevision>,
>(
  asset: TAsset,
  revision: TRevision,
  expectedCurrentRevisionId: string,
  parseAsset: (value: unknown) => TAsset,
): TAsset {
  return appendRevisionDocument(
    asset,
    revision,
    expectedCurrentRevisionId,
    parseAsset,
  );
}

export function readRevisionAsset<TRevision extends RevisionLink>(
  asset: RevisionAsset<TRevision>,
  revisionId: string,
  path = "revision",
): TRevision {
  const revision = asset.revisions.find((entry) => entry.id === revisionId);
  if (revision === undefined) {
    throw new DomainProviderError(
      "not_found",
      `${path} ${revisionId} does not exist`,
      { details: { field: path, id: revisionId } },
    );
  }
  return revision;
}

export function currentRevisionDocument<TRevision extends RevisionLink>(
  document: RevisionDocument<TRevision>,
): TRevision {
  // assertLinearRevisionChain guarantees that the current id is stored.
  return document.revisions.find(
    (entry) => entry.id === document.currentRevisionId,
  )!;
}

export function currentRevisionAsset<TRevision extends RevisionLink>(
  asset: RevisionAsset<TRevision>,
): TRevision {
  return currentRevisionDocument(asset);
}

export function assertLinearRevisionChain(
  revisions: readonly RevisionLink[],
  currentRevisionId: string,
  path: string,
): void {
  const byId = new Map<string, RevisionLink>();
  const labels = new Set<string>();
  revisions.forEach((revision, index) => {
    if (byId.has(revision.id)) {
      throw invalid(
        `${path}.revisions[${index}].id`,
        "must not repeat another revision id",
      );
    }
    if (labels.has(revision.revision)) {
      throw invalid(
        `${path}.revisions[${index}].revision`,
        "must not repeat another revision label",
      );
    }
    byId.set(revision.id, revision);
    labels.add(revision.revision);
  });

  const roots = revisions.filter(
    (revision) => revision.supersedes === undefined,
  );
  if (roots.length !== 1) {
    throw invalid(
      `${path}.revisions`,
      "must contain exactly one root revision",
    );
  }

  const childOf = new Map<string, RevisionLink>();
  for (const revision of revisions) {
    if (revision.supersedes === undefined) {
      continue;
    }
    if (!byId.has(revision.supersedes)) {
      throw invalid(
        `${path}.revisions`,
        `revision ${revision.id} supersedes unknown revision ${revision.supersedes}`,
      );
    }
    if (childOf.has(revision.supersedes)) {
      throw invalid(
        `${path}.revisions`,
        `revision ${revision.supersedes} is superseded more than once`,
      );
    }
    childOf.set(revision.supersedes, revision);
  }

  let current: RevisionLink | undefined = roots[0];
  let previous: RevisionLink = roots[0]!;
  let count = 1;
  while (current !== undefined) {
    const next = childOf.get(current.id);
    if (next !== undefined && next.createdAt < current.createdAt) {
      throw invalid(
        `${path}.revisions`,
        "revision timestamps must not move backwards",
      );
    }
    previous = current;
    current = next;
    if (current !== undefined) {
      count += 1;
    }
  }
  if (count !== revisions.length) {
    throw invalid(
      `${path}.revisions`,
      "must form one linear revision chain",
    );
  }
  if (previous.id !== currentRevisionId) {
    throw invalid(
      `${path}.currentRevisionId`,
      "must name the last revision in the chain",
    );
  }
}

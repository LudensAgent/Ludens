/**
 * Shared readers for versioned cognition assets.
 *
 * Plans, blueprints and design studies all carry evidence arrays, resource
 * refs and unique-id collections. Keeping these readers here prevents each
 * asset module from reimplementing slightly different validation.
 */

import {
  parseEvidenceRef,
  parseResourceRef,
  type EvidenceRef,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  invalid,
  readBoundedArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

const MAX_ARRAY_ENTRIES = 256;

export function parseEvidenceArray(
  value: unknown,
  path: string,
): readonly EvidenceRef[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parseEvidenceRef(entry, `${path}[${index}]`),
  );
}

export function parseOptionalEvidence(
  value: Record<string, unknown>,
  path: string,
): readonly EvidenceRef[] | undefined {
  if (value.evidence === undefined) {
    return undefined;
  }
  return parseEvidenceArray(value.evidence, `${path}.evidence`);
}

export function parseResourceRefArray(
  value: unknown,
  path: string,
): readonly ResourceRef[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parseResourceRef(entry, `${path}[${index}]`),
  );
}

export function collectIds<T extends { readonly id: string }>(
  items: readonly T[],
  path: string,
  label: string,
): Map<string, T> {
  const byId = new Map<string, T>();
  items.forEach((item, index) => {
    if (byId.has(item.id)) {
      throw invalid(
        `${path}[${index}].id`,
        `must not repeat another ${label} id`,
      );
    }
    byId.set(item.id, item);
  });
  return byId;
}

/**
 * Parses a ref that must name a specific resource type. `requireRevision`
 * additionally requires an exact revision anchor, preventing a
 * "latest"-style binding from silently changing under an old plan.
 */
export function parseTypedResourceRef(
  value: unknown,
  expectedType: string,
  path: string,
  requireRevision = false,
): ResourceRef {
  const ref = parseResourceRef(value, path);
  if (ref.resourceType !== expectedType) {
    throw invalid(
      `${path}.resourceType`,
      `must be "${expectedType}"`,
    );
  }
  if (requireRevision && ref.revision === undefined) {
    throw invalid(
      `${path}.revision`,
      "must anchor an exact revision",
    );
  }
  return ref;
}

export function parseExactRevisionRef(
  value: unknown,
  expectedType: string,
  path: string,
): ResourceRef {
  return parseTypedResourceRef(value, expectedType, path, true);
}

export function sameResourceRef(
  left: ResourceRef | undefined,
  right: ResourceRef | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    left.providerId === right.providerId &&
    left.resourceType === right.resourceType &&
    left.resourceId === right.resourceId &&
    left.revision === right.revision &&
    left.contentHash === right.contentHash
  );
}

/** Ambiguity-free identity key for a resource ref. */
export function resourceKey(resource: ResourceRef): string {
  return JSON.stringify([
    resource.providerId,
    resource.resourceType,
    resource.resourceId,
    resource.revision ?? "",
    resource.contentHash ?? "",
  ]);
}

import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";

/**
 * Generic readers for world-state fact entries. The P7 provider already
 * carries the evidence surface; these keep every projection (status tool,
 * state snapshot) reading the same subject/property/time fields.
 */

export function metadataField(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function worldSubject(entry: ContextEntry): string | undefined {
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const subject = metadata?.subject;
  if (isRecord(subject)) {
    const id =
      metadataField(subject, "entityId") ??
      metadataField(subject, "objectId");
    if (id !== undefined) {
      const kind = metadataField(subject, "kind");
      return kind === undefined ? id : `${kind} ${id}`;
    }
  }
  const title = entry.title;
  if (title === undefined) {
    return undefined;
  }
  const [subjectText] = title.split(" · ");
  return subjectText === undefined || subjectText.length === 0
    ? undefined
    : subjectText;
}

export function worldProperty(entry: ContextEntry): string | undefined {
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const property = metadata?.property;
  if (isRecord(property)) {
    const namespace = metadataField(property, "namespace");
    const name = metadataField(property, "name");
    if (namespace !== undefined && name !== undefined) {
      return `${namespace}:${name}`;
    }
    if (name !== undefined) {
      return name;
    }
  }
  const title = entry.title;
  if (title === undefined) {
    return undefined;
  }
  const [, propertyText] = title.split(" · ");
  return propertyText;
}

export function worldValue(entry: ContextEntry): string {
  const prefix = entry.title === undefined ? undefined : `${entry.title}: `;
  return prefix !== undefined && entry.content.startsWith(prefix)
    ? entry.content.slice(prefix.length)
    : entry.content;
}

export function worldObservedAt(
  metadata: Record<string, unknown> | undefined,
): number | undefined {
  const freshness = metadata?.freshness;
  if (isRecord(freshness)) {
    for (const key of ["verifiedAt", "recordedAt", "lastVerifiedAt"]) {
      const value = freshness[key];
      if (typeof value === "number") {
        return value;
      }
    }
  }
  // Stale world facts keep their last verification time at the metadata top
  // level instead of a freshness object.
  const lastVerifiedAt = metadata?.lastVerifiedAt;
  return typeof lastVerifiedAt === "number" ? lastVerifiedAt : undefined;
}

/** The raw subject identity used to match an adapter-declared self subject. */
export function worldSubjectIdentity(
  entry: ContextEntry,
): { kind: string; id: string } | undefined {
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const subject = metadata?.subject;
  if (!isRecord(subject)) {
    return undefined;
  }
  const kind = metadataField(subject, "kind");
  const id =
    metadataField(subject, "entityId") ?? metadataField(subject, "objectId");
  return kind === undefined || id === undefined ? undefined : { kind, id };
}

/**
 * Shared P3/P7 projection of L5.5 cognitive summaries and provider-local read
 * identity. Keeping both here prevents the P7 adapter from depending on the P3
 * adapter and keeps one document-id format.
 */

import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import {
  COGNITIVE_ASSET_TYPES,
  type CognitiveAssetSummary,
  type CognitiveAssetType,
} from "@ludensagent/cognitive-resources/cognition";

const DOCUMENT_PREFIX = "cognitive:";
const DEFAULT_MAX_CONTENT_CHARS = 2_000;
const MAX_TITLE_CHARS = 200;

function bounded(
  text: string,
  maxChars: number,
): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function cognitiveDocumentId(
  type: CognitiveAssetType,
  resourceId: string,
): string {
  return `${DOCUMENT_PREFIX}${type}:${resourceId}`;
}

export function decodeCognitiveDocumentId(
  documentId: string,
): {
  readonly type: CognitiveAssetType;
  readonly resourceId: string;
} | null {
  if (!documentId.startsWith(DOCUMENT_PREFIX)) {
    return null;
  }
  const rest = documentId.slice(DOCUMENT_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0 || separator === rest.length - 1) {
    return null;
  }
  const type = rest.slice(0, separator);
  if (!COGNITIVE_ASSET_TYPES.includes(type as CognitiveAssetType)) {
    return null;
  }
  return {
    type: type as CognitiveAssetType,
    resourceId: rest.slice(separator + 1),
  };
}

/**
 * Projects one bounded L5.5 summary into a P3 state entry. The metadata keeps
 * both the exact domain ref and the provider-local read identity, so a detail
 * expansion does not require guessing an id format.
 */
export function cognitiveSummaryEntry(
  summary: CognitiveAssetSummary,
  providerId: string,
  createdAt: number,
  maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
): ContextEntry {
  const content = [
    `asset=${summary.type}`,
    `status=${summary.status?.value ?? "unknown"}`,
    `statusKind=${summary.status?.kind ?? "none"}`,
    `project=${summary.projectId ?? "none"}`,
    `updatedAt=${summary.updatedAt}`,
    summary.summary,
  ].join("\n");
  const documentId = cognitiveDocumentId(
    summary.type,
    summary.ref.resourceId,
  );
  return {
    id: `cognitive:${providerId}:${summary.type}:${summary.ref.resourceId}:${summary.ref.revision ?? ""}`,
    type: "state",
    source: "cognitive",
    sourceId: providerId,
    sourceVersion: summary.ref.revision,
    title: bounded(
      summary.title,
      Math.min(MAX_TITLE_CHARS, Math.max(1, maxContentChars)),
    ),
    content: bounded(content, Math.max(1, maxContentChars)),
    createdAt,
    references: [
      `${documentId}:${summary.ref.revision ?? ""}`,
      ...summary.references.map(
        (reference) =>
          `${reference.providerId}:${reference.resourceType}:${reference.resourceId}`,
      ),
    ],
    provenance: "summary",
    freshness: "unknown",
    synthetic: true,
    metadata: {
      cognitiveRef: summary.ref,
      cognitiveReadRef: {
        providerId,
        documentId,
        ...(summary.ref.revision === undefined
          ? {}
          : { version: summary.ref.revision }),
        ...(summary.ref.contentHash === undefined
          ? {}
          : { contentHash: summary.ref.contentHash }),
      },
      assetType: summary.type,
      ...(summary.status === undefined
        ? {}
        : {
            status: summary.status.value,
            statusKind: summary.status.kind,
          }),
      ...(summary.projectId === undefined
        ? {}
        : { projectId: summary.projectId }),
      assetUpdatedAt: summary.updatedAt,
      evidenceReferences: summary.references,
    },
  };
}

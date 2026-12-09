/**
 * Shared vocabulary for validating knowledge declarations.
 *
 * The input boundary (provider) and the stored-record boundary (backend)
 * throw different error codes, but they must agree on which keys, authorities
 * and verification labels exist. Keeping that vocabulary in one module stops
 * the two boundaries from drifting apart.
 */

import type { Provenance } from "@ludensagent/cognitive-resources/contracts/types";
import type {
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludensagent/cognitive-resources/knowledge/contracts";

export const APPLICABILITY_KEYS = [
  "gameVersion",
  "edition",
  "modVersion",
  "loader",
  "environmentRevision",
] as const;

export const AUTHORITIES: readonly KnowledgeSourceAuthority[] = [
  "official",
  "community",
  "unknown",
];

export const VERIFICATIONS: readonly KnowledgeVerification[] = [
  "verified",
  "unverified",
  "disputed",
];

export function isOneOf<T extends string>(
  value: unknown,
  values: readonly T[],
): value is T {
  return (
    typeof value === "string" &&
    (values as readonly string[]).includes(value)
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Provenance of an external knowledge source. The source ref needs a
 * provider id; when the source declares no provider, the opaque
 * `knowledge:source` label records "unspecified external source" instead of
 * attributing the text to this provider.
 */
export function externalSourceProvenance(input: {
  readonly canonicalId: string;
  readonly sourceProviderId?: string;
  readonly sourceRevision?: string;
  readonly fetchedAt: number;
}): Provenance {
  return {
    kind: "external_source",
    recordedAt: input.fetchedAt,
    sourceId: input.canonicalId,
    sourceRef: {
      providerId: input.sourceProviderId ?? "knowledge:source",
      resourceType: "source",
      resourceId: input.canonicalId,
      ...(input.sourceRevision === undefined
        ? {}
        : { revision: input.sourceRevision }),
    },
  };
}

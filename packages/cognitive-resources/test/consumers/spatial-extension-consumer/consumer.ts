/**
 * Compile-only fixture: a future spatial facts port can reuse shared
 * identity/operation/reference declarations without becoming a DomainProvider.
 * All spatial shapes, epochs and result states here are test-local sketches.
 */

import {
  parseDomainOperationDeclaration,
  parseDomainProviderIdentityFor,
  parseProviderLifecycleStateFor,
  parseResourceRef,
  type DomainOperationDeclaration,
  type DomainProvider,
  type DomainProviderIdentity,
  type ProviderLifecycleState,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";

export type FixtureSpatialShape =
  | { readonly kind: "planar"; readonly axes: "xy" | "xz" }
  | { readonly kind: "topology"; readonly nodeCount: number };

export interface FixtureSpatialDependency {
  readonly ref: ResourceRef;
  readonly epoch: string;
}

export type FixtureSpatialReadResult =
  | {
      readonly status: "observed";
      readonly ref: ResourceRef;
      readonly shape: FixtureSpatialShape;
      readonly epoch: string;
    }
  | { readonly status: "observed-empty"; readonly epoch: string }
  | { readonly status: "unknown"; readonly reason: string }
  | {
      readonly status: "unread";
      readonly reason: "nonresident" | "not-subscribed";
    }
  | { readonly status: "failed"; readonly message: string };

export interface FixtureSpatialFactsPort {
  describe(): {
    readonly identity: DomainProviderIdentity<"fixture.spatial">;
    readonly lifecycle: ProviderLifecycleState<"fixture.spatial">;
    readonly operations: readonly DomainOperationDeclaration[];
    readonly shape: FixtureSpatialShape;
  };
  readWindow(ref: ResourceRef): FixtureSpatialReadResult;
  validateRefs(refs: readonly ResourceRef[]): {
    readonly valid: readonly ResourceRef[];
    readonly staleEpochs: readonly string[];
  };
  subscribe(): () => void;
}

const expectedDomain = "fixture.spatial" as const;
const identity = parseDomainProviderIdentityFor(
  {
    providerId: "fixture.spatial:facts",
    domain: "fixture.spatial",
    implementationVersion: "0.1.0",
    contractVersion: "0.1.0",
  },
  expectedDomain,
);
const lifecycle = parseProviderLifecycleStateFor(
  {
    providerId: identity.providerId,
    domain: expectedDomain,
    status: "active",
  },
  expectedDomain,
);
const operations = [
  parseDomainOperationDeclaration({
    operationId: "fixture.spatial.readWindow",
    contractVersion: "1.0.0",
    inputSchema: {
      schemaId: "fixture.spatial.ref",
      revision: "schema-r1",
    },
    outputSchema: {
      schemaId: "fixture.spatial.window",
      revision: "schema-r2",
    },
  }),
] as const;

const siteRef = parseResourceRef({
  providerId: "fixture.spatial:facts",
  resourceType: "fixture.spatial.window",
  resourceId: "site-1",
  revision: "world-r4",
});

export function sameFixtureDependency(
  left: FixtureSpatialDependency,
  right: FixtureSpatialDependency,
): boolean {
  return (
    left.epoch === right.epoch &&
    left.ref.providerId === right.ref.providerId &&
    left.ref.resourceType === right.ref.resourceType &&
    left.ref.resourceId === right.ref.resourceId &&
    left.ref.revision === right.ref.revision
  );
}

export function createFixtureSpatialFactsPort(): FixtureSpatialFactsPort {
  return {
    describe() {
      return {
        identity,
        lifecycle,
        operations,
        shape: { kind: "topology", nodeCount: 4 },
      };
    },
    readWindow(ref) {
      return {
        status: "observed",
        ref,
        shape: { kind: "planar", axes: "xz" },
        epoch: "world-epoch-7",
      };
    },
    validateRefs(refs) {
      return { valid: refs, staleEpochs: [] };
    },
    subscribe() {
      return () => {
        // Release only this fixture's subscription.
      };
    },
  };
}

export const fixtureSpatialFacts = createFixtureSpatialFactsPort();
export const fixtureSiteRef = siteRef;

// A borrowed facts port owns no provider lifecycle and is not a DomainProvider.
// @ts-expect-error missing provider identity/health is intentional.
export const borrowedFactsAsProvider: DomainProvider<"fixture.spatial"> =
  fixtureSpatialFacts;

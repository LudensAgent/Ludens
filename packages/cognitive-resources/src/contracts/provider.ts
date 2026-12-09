/**
 * Domain provider identity, lifecycle and health contracts.
 *
 * Lifecycle ownership belongs to the Core composition: it constructs,
 * initializes, registers, activates, deactivates and closes a provider.
 * `close?()` on a domain provider is called at most once by that owner; L5
 * does not introduce an Extension Host, scheduler or duplicate lifecycle
 * state machine.
 *
 * Replacement semantics: `providerId` stays stable across restarts and
 * implementation upgrades; implementation/contract versions change
 * separately. Replacing a backend is not assumed to preserve old ResourceRefs:
 * a migration must define alias/mapping or issue new references, must be
 * explicit and read-only/atomic while it runs, and must not pretend that old
 * refs silently resolve to new content. Hot replacement is unsupported in
 * L5.0; the composition deactivates/closes and registers a replacement.
 */

import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts/types";

export const PROVIDER_DOMAINS = ["memory", "knowledge"] as const;

export type ProviderDomain = (typeof PROVIDER_DOMAINS)[number];

export const PROVIDER_LIFECYCLE_STATUSES = [
  "constructed",
  "initialized",
  "registered",
  "active",
  "degraded",
  "unavailable",
  "deactivated",
  "closed",
] as const;

export type ProviderLifecycleStatus =
  (typeof PROVIDER_LIFECYCLE_STATUSES)[number];

export const PROVIDER_HEALTH_STATUSES = [
  "healthy",
  "degraded",
  "unavailable",
] as const;

/**
 * Stable provider identity. Lifecycle status is deliberately not part of it:
 * it is a composition-owned current fact that can change without changing
 * identity.
 *
 * `D` may name a future domain for type composition, but the default runtime
 * parsers still accept only `PROVIDER_DOMAINS`. A trusted composition must use
 * the explicit expected-domain parser before treating a new domain as bound.
 */
export interface DomainProviderIdentity<
  D extends string = ProviderDomain,
> {
  /** Stable and unique inside one Registry/Composition scope. */
  readonly providerId: string;
  readonly domain: D;
  readonly implementationVersion: string;
  readonly contractVersion: string;
}

export const DOMAIN_PROVIDER_IDENTITY_KEYS = [
  "providerId",
  "domain",
  "implementationVersion",
  "contractVersion",
] as const satisfies readonly (keyof DomainProviderIdentity)[];

const _identityKeysComplete: Exclude<
  keyof DomainProviderIdentity,
  (typeof DOMAIN_PROVIDER_IDENTITY_KEYS)[number]
> extends never
  ? true
  : never = true;
void _identityKeysComplete;

/** Composition-owned lifecycle state paired with a stable identity. */
export interface ProviderLifecycleState<
  D extends string = ProviderDomain,
> {
  readonly providerId: string;
  readonly domain: D;
  readonly status: ProviderLifecycleStatus;
}

export const PROVIDER_LIFECYCLE_STATE_KEYS = [
  "providerId",
  "domain",
  "status",
] as const satisfies readonly (keyof ProviderLifecycleState)[];

const _lifecycleStateKeysComplete: Exclude<
  keyof ProviderLifecycleState,
  (typeof PROVIDER_LIFECYCLE_STATE_KEYS)[number]
> extends never
  ? true
  : never = true;
void _lifecycleStateKeysComplete;

/**
 * Trusted call context for a domain provider. Scope, actor and permissions
 * are supplied by Core composition, never by model arguments. The provider
 * honors `signal` for cancellation; timeout enforcement belongs to the
 * caller/Core adapter, not to the domain provider.
 */
export interface DomainCallContext {
  readonly scope: ResourceScope;
  readonly actorId?: string;
  readonly signal?: AbortSignal;
}

/**
 * Diagnostic health only: it is not executable capability, authorization or
 * proof that a resource exists. It must be light, must not disclose
 * credentials, and `degraded` may still allow some functions.
 */
export type ProviderHealth =
  | { readonly status: "healthy" }
  | { readonly status: "degraded"; readonly reason?: string }
  | { readonly status: "unavailable"; readonly reason?: string };

const _healthStatusesComplete: Exclude<
  ProviderHealth["status"],
  (typeof PROVIDER_HEALTH_STATUSES)[number]
> extends never
  ? true
  : never = true;
void _healthStatusesComplete;

/**
 * Minimal domain provider surface. Domain modules extend this with their own
 * store/retrieve or discover/search/read methods; they must not add a
 * universal resource operation set here.
 */
export interface DomainProvider<
  D extends string = ProviderDomain,
> {
  readonly identity: DomainProviderIdentity<D>;
  health(): Promise<ProviderHealth>;
  close?(): Promise<void>;
}

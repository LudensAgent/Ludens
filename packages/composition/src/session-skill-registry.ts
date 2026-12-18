/**
 * Layered per-Session Skill Registry facade.
 *
 * Deployment-level Base Skills live read-only in `baseRegistry` (managed solely
 * by PackageLifecycle). All Agent-authored Derived Skills (candidates,
 * revisions, validation/trial/usage evidence, published releases, and lifecycle
 * transitions) live exclusively inside this Session's isolated `RegistryStore`.
 *
 * Derived Skills in Session A are invisible to Session B and cannot shadow any
 * Base Skill identity. Locked-closure validation runs against the layered
 * facade so Derived Skills may depend on Base Skills and same-Session Derived
 * Skills, never on Derived Skills from another Session.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  RegistryError,
  createSkillRegistry,
  type LockedClosureValidator,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import type { RegistryStore } from "@ludensagent/capabilities/storage/store";

export interface SessionSkillRegistryOptions {
  readonly baseRegistry: SkillRegistry;
  readonly store: RegistryStore;
  /**
   * Optional allowlist (or dynamic resolver) of exact Base Skill refs visible
   * to this Session. When multiple versions of the same adapter package
   * coexist in `baseRegistry`, scoping by the Session's bound package record
   * prevents a Session from seeing Base Skills from another version slot.
   */
  readonly allowedBaseRefs?:
    | readonly SkillRef[]
    | (() => readonly SkillRef[] | undefined);
  readonly lockedClosureValidator?:
    | LockedClosureValidator
    | ((layeredRegistry: SkillRegistry) => LockedClosureValidator);
  readonly clock?: () => string;
  readonly idFactory?: () => string;
}

function exactSkillRefKey(ref: {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly contentHash: string;
}): string {
  return `${ref.namespace}|${ref.skillId}|${ref.version}|${ref.contentHash}`;
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof RegistryError && error.code === "not_found";
}

function baseReadContextFor(
  context: RegistryContext,
  namespace: string
): RegistryContext {
  return {
    actorId: context.actorId,
    source: context.source,
    permissions: ["registry.read"],
    readableNamespaces: [namespace],
  };
}

export function createSessionSkillRegistry(
  options: SessionSkillRegistryOptions
): SkillRegistry {
  let facade: SkillRegistry;
  let cachedClosureValidator: LockedClosureValidator | undefined;
  const resolveClosureValidator = (): LockedClosureValidator | undefined => {
    if (options.lockedClosureValidator === undefined) {
      return undefined;
    }
    if (typeof options.lockedClosureValidator === "function") {
      const factory = options.lockedClosureValidator;
      return {
        validate(input) {
          cachedClosureValidator ??= factory(facade);
          return cachedClosureValidator.validate(input);
        },
      };
    }
    return options.lockedClosureValidator;
  };

  const baseRegistry = options.baseRegistry;

  const resolveAllowedBaseRefKeys = (): ReadonlySet<string> | undefined => {
    const raw =
      typeof options.allowedBaseRefs === "function"
        ? options.allowedBaseRefs()
        : options.allowedBaseRefs;
    if (raw === undefined) {
      return undefined;
    }
    return new Set(raw.map((ref) => exactSkillRefKey(ref)));
  };

  const isAllowedBaseRef = (ref: {
    readonly namespace: string;
    readonly skillId: string;
    readonly version: string;
    readonly contentHash: string;
  }): boolean => {
    const allowed = resolveAllowedBaseRefKeys();
    return allowed === undefined || allowed.has(exactSkillRefKey(ref));
  };

  const readBaseDefinition = async (
    ref: { readonly namespace: string; readonly skillId: string; readonly version: string; readonly contentHash: string }
  ) => {
    if (!isAllowedBaseRef(ref)) {
      return null;
    }
    try {
      const view = await baseRegistry.getExact(ref, {
        actorId: "session-skill-registry",
        source: "composition",
        permissions: ["registry.read"],
        readableNamespaces: [ref.namespace],
      });
      return view.definition.kind === "base" ? view.definition : null;
    } catch {
      return null;
    }
  };

  const isBaseSkillRef = async (
    ref: { readonly namespace: string; readonly skillId: string; readonly version: string; readonly contentHash: string }
  ): Promise<boolean> => (await readBaseDefinition(ref)) !== null;

  const closureValidator = resolveClosureValidator();
  const derivedRegistry = createSkillRegistry({
    store: options.store,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.idFactory === undefined
      ? {}
      : { idFactory: options.idFactory }),
    ...(closureValidator === undefined
      ? {}
      : { lockedClosureValidator: closureValidator }),
    resolveExternalDefinition: readBaseDefinition,
  });

  const assertNotBaseTarget = async (
    ref: unknown,
    operation: string
  ): Promise<void> => {
    if (
      typeof ref === "object" &&
      ref !== null &&
      typeof (ref as Record<string, unknown>).namespace === "string" &&
      typeof (ref as Record<string, unknown>).skillId === "string" &&
      typeof (ref as Record<string, unknown>).version === "string" &&
      typeof (ref as Record<string, unknown>).contentHash === "string" &&
      (await isBaseSkillRef(
        ref as {
          readonly namespace: string;
          readonly skillId: string;
          readonly version: string;
          readonly contentHash: string;
        }
      ))
    ) {
      throw new RegistryError(
        "permission_denied",
        `base skills cannot be ${operation} through a session-scoped registry`
      );
    }
  };

  facade = {
    open() {
      return derivedRegistry.open();
    },

    close() {
      return derivedRegistry.close();
    },

    async getExact(ref, context) {
      try {
        const derivedView = await derivedRegistry.getExact(ref, context);
        if (derivedView.definition.kind === "derived") {
          return derivedView;
        }
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }
      }
      if (!isAllowedBaseRef(ref)) {
        throw new RegistryError(
          "not_found",
          `skill ${ref.namespace}/${ref.skillId}@${ref.version} not found`
        );
      }
      const baseView = await baseRegistry.getExact(ref, context);
      if (baseView.definition.kind !== "base") {
        throw new RegistryError(
          "not_found",
          `skill ${ref.namespace}/${ref.skillId}@${ref.version} not found`
        );
      }
      return baseView;
    },

    getCandidate(namespace, skillId, candidateRevision, context) {
      return derivedRegistry.getCandidate(
        namespace,
        skillId,
        candidateRevision,
        context
      );
    },

    async getEvidenceRecord(recordId, context) {
      const derivedRecord = await derivedRegistry.getEvidenceRecord(
        recordId,
        context
      );
      if (derivedRecord !== null) {
        return derivedRecord;
      }
      return baseRegistry.getEvidenceRecord(recordId, context);
    },

    async listAuthorized(scope, context) {
      const allowed = resolveAllowedBaseRefKeys();
      const [baseSummaries, derivedSummaries] = await Promise.all([
        baseRegistry.listAuthorized(
          { ...scope, includeCandidates: false },
          context
        ),
        derivedRegistry.listAuthorized(scope, context),
      ]);
      return [
        ...baseSummaries.filter(
          (summary) =>
            summary.kind === "base" &&
            (allowed === undefined || allowed.has(exactSkillRefKey(summary)))
        ),
        ...derivedSummaries.filter((summary) => summary.kind === "derived"),
      ];
    },

    async getCatalogRevision(context) {
      const [baseRev, derivedRev] = await Promise.all([
        baseRegistry.getCatalogRevision(context),
        derivedRegistry.getCatalogRevision(context),
      ]);
      return baseRev + derivedRev;
    },

    async registerBase() {
      throw new RegistryError(
        "permission_denied",
        "base skills cannot be registered through a session-scoped registry"
      );
    },

    async createCandidate(input, context) {
      if (
        context.permissions.includes("registry.candidate.write") &&
        typeof input === "object" &&
        input !== null &&
        typeof input.definition === "object" &&
        input.definition !== null &&
        typeof input.definition.namespace === "string" &&
        input.definition.namespace.length > 0 &&
        typeof input.definition.skillId === "string" &&
        input.definition.skillId.length > 0
      ) {
        const { namespace, skillId } = input.definition;
        const readable =
          context.readableNamespaces === undefined ||
          context.readableNamespaces.includes(namespace);
        if (readable) {
          const allowed = resolveAllowedBaseRefKeys();
          const baseEntries = await baseRegistry.listAuthorized(
            { namespaces: [namespace], includeCandidates: false },
            baseReadContextFor(context, namespace)
          );
          if (
            baseEntries.some(
              (entry) =>
                entry.kind === "base" &&
                entry.skillId === skillId &&
                (allowed === undefined || allowed.has(exactSkillRefKey(entry)))
            )
          ) {
            throw new RegistryError(
              "identity_conflict",
              `derived skill ${namespace}/${skillId} cannot shadow a base skill`
            );
          }
        }
      }
      return derivedRegistry.createCandidate(input, context);
    },

    reviseCandidate(input, context) {
      return derivedRegistry.reviseCandidate(input, context);
    },

    recordValidation(input, context) {
      return derivedRegistry.recordValidation(input, context);
    },

    recordTrial(input, context) {
      return derivedRegistry.recordTrial(input, context);
    },

    recordUsage(input, context) {
      return derivedRegistry.recordUsage(input, context);
    },

    async publish(input, context) {
      if (
        typeof input === "object" &&
        input !== null &&
        typeof input.target === "object" &&
        input.target !== null &&
        input.target.type === "base"
      ) {
        throw new RegistryError(
          "permission_denied",
          "base skills cannot be published through a session-scoped registry"
        );
      }
      return derivedRegistry.publish(input, context);
    },

    async deprecate(input, context) {
      await assertNotBaseTarget(input?.ref, "deprecated");
      return derivedRegistry.deprecate(input, context);
    },

    async disable(input, context) {
      await assertNotBaseTarget(input?.ref, "disabled");
      return derivedRegistry.disable(input, context);
    },

    async enable(input, context) {
      await assertNotBaseTarget(input?.ref, "enabled");
      return derivedRegistry.enable(input, context);
    },

    async revokeRegistration(input, context) {
      await assertNotBaseTarget(input?.ref, "revoked");
      return derivedRegistry.revokeRegistration(input, context);
    },

    getMutation(mutationId, context) {
      return derivedRegistry.getMutation(mutationId, context);
    },
  };

  return facade;
}

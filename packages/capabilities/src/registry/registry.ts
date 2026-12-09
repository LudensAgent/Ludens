/**
 * Cohesive L6.1 Skill Registry facade.
 *
 * The Registry records Skill assets and lifecycle facts. It never chooses
 * which Skill an Agent should use, resolves dependencies, grants execution
 * permission, or runs a Skill. Trusted actors, sources, permissions, and
 * provider identities come from the injected context, never from payloads.
 */

import { createHash, randomUUID } from "node:crypto";

import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { RegistryError, invalidInput } from "@ludensagent/capabilities/registry/errors";
import {
  CONTENT_HASH_PATTERN,
  assertKnownKeys,
  deepFreeze,
  readArray,
  readIdentifier,
  readNonEmptyString,
  readPlainObject,
  skillIdentityKey,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { REGISTRY_PERMISSIONS } from "@ludensagent/capabilities/registry/types";
import type {
  BaseRegistration,
  CandidateRevision,
  CandidateView,
  ContractRef,
  CreateCandidateInput,
  ExactSkillView,
  ImplementationBinding,
  LifecycleOperation,
  LifecycleRecord,
  LineageRecord,
  LockedClosureValidation,
  LockedClosureValidator,
  MutationOutcome,
  PublishInput,
  RecordTrialInput,
  RecordUsageInput,
  RecordValidationInput,
  RegisterBaseInput,
  RegistryContext,
  RegistryEvidenceRecord,
  RegistryMutationView,
  RegistryPermission,
  RegistryReadScope,
  RegistrySkillSummary,
  ReleaseLifecycleInput,
  ReleaseStatus,
  ReviseCandidateInput,
  SkillDefinition,
  SkillDefinitionInput,
  SkillRelease,
  TrialRecord,
  UsageRecord,
  ValidationRecord,
} from "@ludensagent/capabilities/registry/types";
import type { GameVersion, SkillRef } from "@ludensagent/capabilities/contracts";
import {
  candidateKey,
  mutationKey,
} from "@ludensagent/capabilities/storage/store";
import type {
  AggregateState,
  MutationReceipt,
  RegistryState,
  RegistryStore,
} from "@ludensagent/capabilities/storage/store";

const EMPTY_AGGREGATE: AggregateState = deepFreeze({
  revision: 0,
  candidateRevision: 0,
  releaseRevision: 0,
});

export interface SkillRegistryOptions {
  readonly store: RegistryStore;
  readonly clock?: () => string;
  readonly idFactory?: () => string;
  readonly lockedClosureValidator?: LockedClosureValidator;
  /**
   * Optional read-only resolver for exact external Skill definitions (for
   * example deployment Base Skills when this Registry stores only per-Session
   * Derived Skills). Resolved immutable definitions are snapshotted into
   * `state.definitions` so the persisted store stays referentially complete
   * without duplicating base registrations or releases.
   */
  readonly resolveExternalDefinition?: (
    ref: SkillRef,
  ) => SkillDefinition | null | Promise<SkillDefinition | null>;
}

export interface SkillRegistry {
  open(): Promise<void>;
  close(): Promise<void>;
  getExact(ref: SkillRef, context: RegistryContext): Promise<ExactSkillView>;
  getCandidate(
    namespace: string,
    skillId: string,
    candidateRevision: number,
    context: RegistryContext,
  ): Promise<CandidateView>;
  /**
   * Read one immutable validation/trial/usage record by its exact id. Unknown
   * ids return null. Draft evidence returns null without candidate-read
   * permission, unless the caller created the candidate or recorded the
   * evidence. A record in an unreadable namespace throws `not_found`, the same
   * as other namespace-scoped reads.
   */
  getEvidenceRecord(
    recordId: string,
    context: RegistryContext,
  ): Promise<RegistryEvidenceRecord | null>;
  listAuthorized(
    scope: RegistryReadScope,
    context: RegistryContext,
  ): Promise<readonly RegistrySkillSummary[]>;
  /**
   * Monotonic committed catalog revision. Every successful mutation advances
   * it. Consumers use equal before/after values as bounded evidence that their
   * multi-read projection did not interleave with a Registry mutation; it is
   * not a transaction handle and does not grant any permission by itself.
   */
  getCatalogRevision(context: RegistryContext): Promise<number>;
  registerBase(
    input: RegisterBaseInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  createCandidate(
    input: CreateCandidateInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  reviseCandidate(
    input: ReviseCandidateInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  recordValidation(
    input: RecordValidationInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  recordTrial(
    input: RecordTrialInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  recordUsage(
    input: RecordUsageInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  publish(
    input: PublishInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  deprecate(
    input: ReleaseLifecycleInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  disable(
    input: ReleaseLifecycleInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  enable(
    input: ReleaseLifecycleInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  revokeRegistration(
    input: ReleaseLifecycleInput,
    context: RegistryContext,
  ): Promise<MutationOutcome>;
  getMutation(
    mutationId: string,
    context: RegistryContext,
  ): Promise<RegistryMutationView | null>;
}

interface StateChanges {
  readonly definitions?: RegistryState["definitions"];
  readonly baseRegistrations?: RegistryState["baseRegistrations"];
  readonly candidates?: RegistryState["candidates"];
  readonly releases?: RegistryState["releases"];
  readonly defaultReleases?: RegistryState["defaultReleases"];
  readonly lifecycle?: readonly LifecycleRecord[];
  readonly lineages?: RegistryState["lineages"];
  readonly validations?: RegistryState["validations"];
  readonly trials?: RegistryState["trials"];
  readonly usages?: RegistryState["usages"];
}

interface MutationPlan {
  readonly ref: SkillRef;
  readonly recordIds: readonly string[];
  readonly changes: StateChanges;
  readonly aggregateChanges?: Partial<AggregateState>;
  readonly externalDefinitions?: Readonly<Record<string, SkillDefinition>>;
}

type MutationPlanner = (
  state: RegistryState,
  aggregate: AggregateState,
) => MutationPlan | Promise<MutationPlan>;

function readRegistryContext(value: unknown): RegistryContext {
  const object = readPlainObject(value, "context");
  assertKnownKeys(
    object,
    ["actorId", "source", "permissions", "providerId", "readableNamespaces"],
    "context",
  );

  const permissions = readArray(
    object.permissions,
    "context.permissions",
  ).map((entry: unknown, index: number) => {
    if (
      typeof entry !== "string" ||
      !REGISTRY_PERMISSIONS.includes(entry as RegistryPermission)
    ) {
      throw invalidInput(
        `context.permissions[${index}]`,
        "is not a supported permission",
      );
    }
    return entry as RegistryPermission;
  });

  const readableNamespaces =
    object.readableNamespaces === undefined
      ? undefined
      : readArray(
          object.readableNamespaces,
          "context.readableNamespaces",
        ).map((entry: unknown, index: number) =>
          readNonEmptyString(
            entry,
            `context.readableNamespaces[${index}]`,
          ),
        );

  return deepFreeze({
    actorId: readNonEmptyString(object.actorId, "context.actorId"),
    source: readNonEmptyString(object.source, "context.source"),
    permissions: [...new Set(permissions)],
    ...(object.providerId === undefined
      ? {}
      : {
          providerId: readNonEmptyString(
            object.providerId,
            "context.providerId",
          ),
        }),
    ...(readableNamespaces === undefined ? {} : { readableNamespaces }),
  });
}

function requirePermission(
  context: RegistryContext,
  permission: RegistryPermission,
): void {
  if (!context.permissions.includes(permission)) {
    throw new RegistryError(
      "permission_denied",
      `context is missing ${permission}`,
      { field: "context.permissions" },
    );
  }
}

function assertReadableNamespace(
  context: RegistryContext,
  namespace: string,
): void {
  if (
    context.readableNamespaces !== undefined &&
    !context.readableNamespaces.includes(namespace)
  ) {
    throw new RegistryError(
      "not_found",
      `namespace ${namespace} is not readable in this context`,
      { objectType: "definition", objectId: namespace },
    );
  }
}

function readInteger(value: unknown, path: string, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum
  ) {
    throw invalidInput(path, `must be an integer >= ${minimum}`);
  }
  return value;
}

function readMutationId(value: unknown): string {
  return readNonEmptyString(value, "input.mutationId");
}

function readExpectedRevision(value: unknown): number {
  return readInteger(value, "input.expectedRevision", 0);
}

function readStringArray(
  value: unknown,
  path: string,
  defaultValue: readonly string[] = [],
): readonly string[] {
  if (value === undefined) {
    return defaultValue;
  }
  return readArray(value, path).map((entry: unknown, index: number) =>
    readNonEmptyString(entry, `${path}[${index}]`),
  );
}

function readEvidenceRefs(
  value: unknown,
  path: string,
): readonly string[] {
  const refs = readStringArray(value, path);
  if (new Set(refs).size !== refs.length) {
    throw invalidInput(path, "must not contain duplicates");
  }
  return refs;
}

function readOptionalNullableString(
  value: unknown,
  path: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return readNonEmptyString(value, path);
}

function readContractRef(value: unknown, path: string): ContractRef {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["id", "version"], path);
  return deepFreeze({
    id: readNonEmptyString(object.id, `${path}.id`),
    version: readNonEmptyString(object.version, `${path}.version`),
  });
}

function readImplementation(
  value: unknown,
  path: string,
): ImplementationBinding {
  const object = readPlainObject(value, path);
  assertKnownKeys(
    object,
    ["implementationId", "implementationVersion", "bindingKey"],
    path,
  );
  return deepFreeze({
    implementationId: readNonEmptyString(
      object.implementationId,
      `${path}.implementationId`,
    ),
    implementationVersion: readNonEmptyString(
      object.implementationVersion,
      `${path}.implementationVersion`,
    ),
    bindingKey: readNonEmptyString(
      object.bindingKey,
      `${path}.bindingKey`,
    ),
  });
}

function readGameVersion(value: unknown, path: string): GameVersion {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["scheme", "value"], path);
  return deepFreeze({
    scheme: readNonEmptyString(object.scheme, `${path}.scheme`),
    value: readNonEmptyString(object.value, `${path}.value`),
  });
}

function readDeclaredContentHash(value: unknown): string {
  const text = readNonEmptyString(value, "input.declaredContentHash");
  if (!CONTENT_HASH_PATTERN.test(text)) {
    throw invalidInput(
      "input.declaredContentHash",
      "must match sha256:<64 lowercase hex characters>",
    );
  }
  return text;
}

function assertDeclaredHash(
  definition: SkillDefinition,
  declared: string | undefined,
): void {
  if (declared !== undefined && declared !== definition.contentHash) {
    throw new RegistryError(
      "content_hash_mismatch",
      "declared content hash does not match the canonical definition",
      {
        objectType: "definition",
        objectId: skillRefKey({
          namespace: definition.namespace,
          skillId: definition.skillId,
          version: definition.version,
          contentHash: definition.contentHash,
        }),
        field: "declaredContentHash",
      },
    );
  }
}

function definitionRef(definition: SkillDefinition): SkillRef {
  return deepFreeze({
    namespace: definition.namespace,
    skillId: definition.skillId,
    version: definition.version,
    contentHash: definition.contentHash,
  });
}

type NormalizedRegisterBaseInput = Omit<RegisterBaseInput, "definition"> & {
  readonly definition: SkillDefinition;
};
type NormalizedCreateCandidateInput = Omit<
  CreateCandidateInput,
  "definition"
> & { readonly definition: SkillDefinition };
type NormalizedReviseCandidateInput = Omit<
  ReviseCandidateInput,
  "definition"
> & { readonly definition: SkillDefinition };

function readRegisterBaseInput(
  value: unknown,
): NormalizedRegisterBaseInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    [
      "definition",
      "providerRegistrationRevision",
      "contract",
      "implementation",
      "mutationId",
      "expectedRevision",
      "declaredContentHash",
    ],
    "input",
  );
  const definition = withContentHash(
    object.definition as SkillDefinitionInput,
  );
  if (definition.kind !== "base") {
    throw invalidInput("input.definition.kind", 'must be "base"');
  }
  return deepFreeze({
    definition,
    providerRegistrationRevision: readNonEmptyString(
      object.providerRegistrationRevision,
      "input.providerRegistrationRevision",
    ),
    contract: readContractRef(object.contract, "input.contract"),
    implementation: readImplementation(
      object.implementation,
      "input.implementation",
    ),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
    ...(object.declaredContentHash === undefined
      ? {}
      : {
          declaredContentHash: readDeclaredContentHash(
            object.declaredContentHash,
          ),
        }),
  });
}

function readCreateCandidateInput(
  value: unknown,
): NormalizedCreateCandidateInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    [
      "definition",
      "changeSummary",
      "evidenceRefs",
      "mutationId",
      "expectedRevision",
      "declaredContentHash",
    ],
    "input",
  );
  const definition = withContentHash(
    object.definition as SkillDefinitionInput,
  );
  if (definition.kind !== "derived") {
    throw invalidInput("input.definition.kind", 'must be "derived"');
  }
  const evidenceRefs =
    object.evidenceRefs === undefined
      ? undefined
      : readEvidenceRefs(object.evidenceRefs, "input.evidenceRefs");
  if (evidenceRefs !== undefined && evidenceRefs.length > 32) {
    throw invalidInput("input.evidenceRefs", "has too many entries");
  }
  return deepFreeze({
    definition,
    changeSummary: readNonEmptyString(
      object.changeSummary,
      "input.changeSummary",
    ),
    ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
    ...(object.declaredContentHash === undefined
      ? {}
      : {
          declaredContentHash: readDeclaredContentHash(
            object.declaredContentHash,
          ),
        }),
  });
}

function readReviseCandidateInput(
  value: unknown,
): NormalizedReviseCandidateInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    [
      "namespace",
      "skillId",
      "candidateRevision",
      "definition",
      "changeSummary",
      "evidenceRefs",
      "mutationId",
      "expectedRevision",
      "declaredContentHash",
    ],
    "input",
  );
  const definition = withContentHash(
    object.definition as SkillDefinitionInput,
  );
  if (definition.kind !== "derived") {
    throw invalidInput("input.definition.kind", 'must be "derived"');
  }
  const evidenceRefs =
    object.evidenceRefs === undefined
      ? undefined
      : readEvidenceRefs(object.evidenceRefs, "input.evidenceRefs");
  if (evidenceRefs !== undefined && evidenceRefs.length > 32) {
    throw invalidInput("input.evidenceRefs", "has too many entries");
  }
  const namespace = readIdentifier(object.namespace, "input.namespace");
  const skillId = readIdentifier(object.skillId, "input.skillId");
  if (
    definition.namespace !== namespace ||
    definition.skillId !== skillId
  ) {
    throw invalidInput(
      "input.definition",
      "namespace and skillId must match the candidate identity",
    );
  }
  return deepFreeze({
    namespace,
    skillId,
    candidateRevision: readInteger(
      object.candidateRevision,
      "input.candidateRevision",
      1,
    ),
    definition,
    changeSummary: readNonEmptyString(
      object.changeSummary,
      "input.changeSummary",
    ),
    ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
    ...(object.declaredContentHash === undefined
      ? {}
      : {
          declaredContentHash: readDeclaredContentHash(
            object.declaredContentHash,
          ),
        }),
  });
}

function readRecordValidationInput(value: unknown): RecordValidationInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    [
      "ref",
      "validatorId",
      "validatorVersion",
      "status",
      "diagnostics",
      "evidenceRefs",
      "mutationId",
      "expectedRevision",
    ],
    "input",
  );
  const status = object.status;
  if (status !== "passed" && status !== "failed") {
    throw invalidInput("input.status", 'must be "passed" or "failed"');
  }
  return deepFreeze({
    ref: validateSkillRef(object.ref, "input.ref"),
    validatorId: readNonEmptyString(object.validatorId, "input.validatorId"),
    validatorVersion: readNonEmptyString(
      object.validatorVersion,
      "input.validatorVersion",
    ),
    status,
    diagnostics: readStringArray(object.diagnostics, "input.diagnostics"),
    evidenceRefs: readEvidenceRefs(object.evidenceRefs, "input.evidenceRefs"),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
  });
}

function readRecordTrialInput(value: unknown): RecordTrialInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    [
      "ref",
      "outcome",
      "environment",
      "evidenceRefs",
      "mutationId",
      "expectedRevision",
    ],
    "input",
  );
  const outcome = object.outcome;
  if (
    outcome !== "observed" &&
    outcome !== "inconclusive" &&
    outcome !== "failed"
  ) {
    throw invalidInput(
      "input.outcome",
      'must be "observed", "inconclusive", or "failed"',
    );
  }
  const environment = readPlainObject(object.environment, "input.environment");
  assertKnownKeys(
    environment,
    ["gameVersion", "environmentRevision"],
    "input.environment",
  );
  return deepFreeze({
    ref: validateSkillRef(object.ref, "input.ref"),
    outcome,
    environment: deepFreeze({
      gameVersion: readGameVersion(
        environment.gameVersion,
        "input.environment.gameVersion",
      ),
      environmentRevision: readOptionalNullableString(
        environment.environmentRevision,
        "input.environment.environmentRevision",
      ),
    }),
    evidenceRefs: readEvidenceRefs(object.evidenceRefs, "input.evidenceRefs"),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
  });
}

function readRecordUsageInput(value: unknown): RecordUsageInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    [
      "ref",
      "releaseId",
      "executionId",
      "summary",
      "mutationId",
      "expectedRevision",
    ],
    "input",
  );
  return deepFreeze({
    ref: validateSkillRef(object.ref, "input.ref"),
    releaseId: readNonEmptyString(object.releaseId, "input.releaseId"),
    executionId: readOptionalNullableString(
      object.executionId,
      "input.executionId",
    ),
    summary: readNonEmptyString(object.summary, "input.summary"),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
  });
}

function readPublishInput(value: unknown): PublishInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    ["target", "policyRef", "mutationId", "expectedRevision"],
    "input",
  );
  const targetObject = readPlainObject(object.target, "input.target");

  let target: PublishInput["target"];
  if (targetObject.type === "candidate") {
    assertKnownKeys(
      targetObject,
      ["type", "namespace", "skillId", "candidateRevision"],
      "input.target",
    );
    target = deepFreeze({
      type: "candidate" as const,
      namespace: readIdentifier(
        targetObject.namespace,
        "input.target.namespace",
      ),
      skillId: readIdentifier(
        targetObject.skillId,
        "input.target.skillId",
      ),
      candidateRevision: readInteger(
        targetObject.candidateRevision,
        "input.target.candidateRevision",
        1,
      ),
    });
  } else if (targetObject.type === "base") {
    assertKnownKeys(targetObject, ["type", "ref"], "input.target");
    target = deepFreeze({
      type: "base" as const,
      ref: validateSkillRef(targetObject.ref, "input.target.ref"),
    });
  } else {
    throw invalidInput("input.target.type", 'must be "candidate" or "base"');
  }

  return deepFreeze({
    target,
    policyRef:
      object.policyRef === undefined || object.policyRef === null
        ? null
        : readNonEmptyString(object.policyRef, "input.policyRef"),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
  });
}

function readReleaseLifecycleInput(
  value: unknown,
): ReleaseLifecycleInput {
  const object = readPlainObject(value, "input");
  assertKnownKeys(
    object,
    ["ref", "reason", "evidenceRefs", "mutationId", "expectedRevision"],
    "input",
  );
  const evidenceRefs =
    object.evidenceRefs === undefined
      ? undefined
      : readEvidenceRefs(object.evidenceRefs, "input.evidenceRefs");
  if (evidenceRefs !== undefined && evidenceRefs.length > 32) {
    throw invalidInput("input.evidenceRefs", "has too many entries");
  }
  return deepFreeze({
    ref: validateSkillRef(object.ref, "input.ref"),
    reason: readNonEmptyString(object.reason, "input.reason"),
    ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
    mutationId: readMutationId(object.mutationId),
    expectedRevision: readExpectedRevision(object.expectedRevision),
  });
}

function readScope(value: unknown): RegistryReadScope {
  const object = readPlainObject(value, "scope");
  assertKnownKeys(object, ["namespaces", "includeCandidates"], "scope");
  if (
    object.includeCandidates !== undefined &&
    typeof object.includeCandidates !== "boolean"
  ) {
    throw invalidInput("scope.includeCandidates", "must be a boolean");
  }
  return deepFreeze({
    ...(object.namespaces === undefined
      ? {}
      : {
          namespaces: readStringArray(
            object.namespaces,
            "scope.namespaces",
          ),
        }),
    ...(object.includeCandidates === undefined
      ? {}
      : { includeCandidates: object.includeCandidates }),
  });
}

function fingerprintOf(operation: string, payload: unknown): string {
  const canonical = canonicalizeJson({ operation, payload }, "mutation");
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${digest}`;
}

function outcomeFromReceipt(receipt: MutationReceipt): MutationOutcome {
  return deepFreeze({
    mutationId: receipt.mutationId,
    operation: receipt.operation,
    ref: receipt.result.ref,
    recordIds: receipt.result.recordIds,
  });
}

function nextState(
  state: RegistryState,
  identity: string,
  aggregateChanges: Partial<AggregateState>,
  changes: StateChanges,
  receipt: MutationReceipt,
  extraAggregates?: Readonly<Record<string, AggregateState>>,
): RegistryState {
  const current = state.aggregates[identity] ?? EMPTY_AGGREGATE;
  return deepFreeze({
    ...state,
    registryRevision: state.registryRevision + 1,
    aggregates: {
      ...state.aggregates,
      ...extraAggregates,
      [identity]: {
        ...current,
        ...aggregateChanges,
        revision: current.revision + 1,
      },
    },
    definitions: changes.definitions ?? state.definitions,
    baseRegistrations:
      changes.baseRegistrations ?? state.baseRegistrations,
    candidates: changes.candidates ?? state.candidates,
    releases: changes.releases ?? state.releases,
    defaultReleases: changes.defaultReleases ?? state.defaultReleases,
    lifecycle: changes.lifecycle ?? state.lifecycle,
    lineages: changes.lineages ?? state.lineages,
    validations: changes.validations ?? state.validations,
    trials: changes.trials ?? state.trials,
    usages: changes.usages ?? state.usages,
    mutations: { ...state.mutations, [receipt.key]: receipt },
  });
}

function assertNoVersionConflict(
  state: RegistryState,
  definition: SkillDefinition,
): void {
  for (const existing of Object.values(state.definitions)) {
    if (
      existing.namespace === definition.namespace &&
      existing.skillId === definition.skillId &&
      existing.version === definition.version &&
      existing.contentHash !== definition.contentHash
    ) {
      throw new RegistryError(
        "identity_conflict",
        "the same Skill version already has different content",
        {
          objectType: "definition",
          objectId: `${definition.namespace}/${definition.skillId}@${definition.version}`,
        },
      );
    }
  }
}

async function assertRefsResolved(
  state: RegistryState,
  refs: readonly SkillRef[],
  path: string,
  externalDefinitions: Record<string, SkillDefinition>,
  resolveExternalDefinition?: (
    ref: SkillRef,
  ) => SkillDefinition | null | Promise<SkillDefinition | null>,
): Promise<void> {
  for (const ref of refs) {
    const key = skillRefKey(ref);
    if (
      state.definitions[key] !== undefined ||
      externalDefinitions[key] !== undefined
    ) {
      continue;
    }
    const resolved =
      resolveExternalDefinition === undefined
        ? null
        : await resolveExternalDefinition(ref);
    if (
      resolved === null ||
      skillRefKey(definitionRef(resolved)) !== key
    ) {
      throw new RegistryError(
        "not_found",
        `${path} references an unknown exact Skill definition`,
        {
          objectType: "definition",
          objectId: key,
          field: path,
        },
      );
    }
    externalDefinitions[key] = resolved;
  }
}

async function assertCandidateDefinitionResolved(
  state: RegistryState,
  definition: SkillDefinition,
  resolveExternalDefinition?: (
    ref: SkillRef,
  ) => SkillDefinition | null | Promise<SkillDefinition | null>,
): Promise<Readonly<Record<string, SkillDefinition>>> {
  assertNoVersionConflict(state, definition);
  const externalDefinitions: Record<string, SkillDefinition> = {};
  await assertRefsResolved(
    state,
    definition.dependencyRefs,
    "definition.dependencyRefs",
    externalDefinitions,
    resolveExternalDefinition,
  );
  await assertRefsResolved(
    state,
    definition.lineage?.sources ?? [],
    "definition.lineage.sources",
    externalDefinitions,
    resolveExternalDefinition,
  );
  return externalDefinitions;
}

function buildCandidateRecords(
  aggregateRevision: number,
  context: RegistryContext,
  definition: SkillDefinition,
  ref: SkillRef,
  candidateRevision: number,
  changeSummary: string,
  createdAt: string,
): { readonly candidate: CandidateRevision; readonly lineage: LineageRecord } {
  const candidateId = candidateKey(
    definition.namespace,
    definition.skillId,
    candidateRevision,
  );
  const candidate: CandidateRevision = deepFreeze({
    candidateId,
    namespace: definition.namespace,
    skillId: definition.skillId,
    candidateRevision,
    ref,
    createdBy: context.actorId,
    source: context.source,
    createdAt,
    changeSummary,
    aggregateRevision,
  });
  const lineage: LineageRecord = deepFreeze({
    lineageId: `lineage:${candidateId}`,
    candidateId,
    candidateRevision,
    ref,
    relation: definition.lineage!.relation,
    sources: definition.lineage!.sources,
    createdBy: context.actorId,
    source: context.source,
    createdAt,
    aggregateRevision,
  });
  return { candidate, lineage };
}

function notFoundDefinition(ref: SkillRef): RegistryError {
  return new RegistryError(
    "not_found",
    "exact Skill definition does not exist",
    { objectType: "definition", objectId: skillRefKey(ref) },
  );
}

function lifecycleRecord(
  state: RegistryState,
  values: {
    readonly objectType: LifecycleRecord["objectType"];
    readonly objectId: string;
    readonly ref: SkillRef;
    readonly operation: LifecycleOperation;
    readonly fromStatus: string | null;
    readonly toStatus: string;
    readonly actorId: string;
    readonly source: string;
    readonly mutationId: string;
    readonly recordedAt: string;
    readonly aggregate: AggregateState;
    readonly reason?: string | null;
    readonly evidenceRefs?: readonly string[];
  },
): LifecycleRecord {
  return deepFreeze({
    lifecycleId: `lifecycle:${state.registryRevision + 1}:${values.operation}:${values.objectId}`,
    objectType: values.objectType,
    objectId: values.objectId,
    ref: values.ref,
    operation: values.operation,
    fromStatus: values.fromStatus,
    toStatus: values.toStatus,
    actorId: values.actorId,
    source: values.source,
    mutationId: values.mutationId,
    recordedAt: values.recordedAt,
    aggregateRevision: values.aggregate.revision + 1,
    reason: values.reason ?? null,
    evidenceRefs: values.evidenceRefs ?? [],
  });
}

export function createSkillRegistry(
  options: SkillRegistryOptions,
): SkillRegistry {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.store !== "object" ||
    options.store === null
  ) {
    throw invalidInput("options", "requires an injected RegistryStore");
  }

  const store = options.store;
  const clock = options.clock ?? (() => new Date().toISOString());
  const idFactory = options.idFactory ?? (() => randomUUID());
  const lockedClosureValidator = options.lockedClosureValidator;
  const resolveExternalDefinition = options.resolveExternalDefinition;
  let state: RegistryState | undefined;
  let opened = false;
  let mutationQueue: Promise<void> = Promise.resolve();

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = mutationQueue.then(task, task);
    mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const currentState = (): RegistryState => {
    if (!opened || state === undefined) {
      throw new RegistryError(
        "storage_io_error",
        "registry is not open",
        { retryable: true, commitState: "not_committed" },
      );
    }
    return state;
  };

  const runMutation = (
    context: RegistryContext,
    operation: string,
    mutationId: string,
    expectedRevision: number,
    namespace: string,
    skillId: string,
    payload: unknown,
    planner: MutationPlanner,
  ): Promise<MutationOutcome> => {
    const identity = skillIdentityKey(namespace, skillId);
    const key = mutationKey(context.actorId, mutationId);
    const fingerprint = fingerprintOf(operation, payload);

    return serialize(async () => {
      const committed = currentState();
      const existing = committed.mutations[key];
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new RegistryError(
            "mutation_conflict",
            "mutation id was reused with a different payload",
            {
              mutationId,
              objectId: key,
              commitState: "committed",
            },
          );
        }
        return outcomeFromReceipt(existing);
      }

      const aggregate = committed.aggregates[identity] ?? EMPTY_AGGREGATE;
      if (aggregate.revision !== expectedRevision) {
        throw new RegistryError(
          "revision_conflict",
          "expected revision is stale",
          {
            expectedRevision,
            actualRevision: aggregate.revision,
            objectId: identity,
            commitState: "not_committed",
          },
        );
      }

      const plan = await planner(committed, aggregate);
      const receipt: MutationReceipt = {
        key,
        actorId: context.actorId,
        mutationId,
        operation,
        fingerprint,
        result: deepFreeze({
          ref: plan.ref,
          recordIds: plan.recordIds,
        }),
      };
      const extraAggregates: Record<string, AggregateState> = {};
      const expectedAggregates: Record<string, number> = {
        [identity]: expectedRevision,
      };
      for (const externalDef of Object.values(plan.externalDefinitions ?? {})) {
        const extIdentity = skillIdentityKey(
          externalDef.namespace,
          externalDef.skillId,
        );
        if (
          extIdentity !== identity &&
          committed.aggregates[extIdentity] === undefined &&
          extraAggregates[extIdentity] === undefined
        ) {
          extraAggregates[extIdentity] = {
            revision: 1,
            candidateRevision: 0,
            releaseRevision: 0,
          };
          expectedAggregates[extIdentity] = 0;
        }
      }
      const next = nextState(
        committed,
        identity,
        plan.aggregateChanges ?? {},
        plan.changes,
        receipt,
        extraAggregates,
      );

      await store.commit(next, { expectedAggregates });
      state = next;
      return outcomeFromReceipt(receipt);
    });
  };

  const transitionRelease = (
    inputValue: unknown,
    contextValue: unknown,
    operation: "deprecate" | "disable" | "enable",
    allowedFrom: readonly ReleaseStatus[],
    toStatus: "deprecated" | "disabled" | "active",
    allowRegistrationFallback: boolean,
  ): Promise<MutationOutcome> => {
    const context = readRegistryContext(contextValue);
    requirePermission(context, "registry.lifecycle");
    const input = readReleaseLifecycleInput(inputValue);
    const ref = input.ref;
    const identity = skillIdentityKey(ref.namespace, ref.skillId);

    return runMutation(
      context,
      operation,
      input.mutationId,
      input.expectedRevision,
      ref.namespace,
      ref.skillId,
      { ref, reason: input.reason, evidenceRefs: input.evidenceRefs ?? [] },
      (committed, aggregate) => {
        const key = skillRefKey(ref);
        const releases = Object.values(committed.releases).filter(
          (release) => skillRefKey(release.ref) === key,
        );
        if (releases.length === 0) {
          if (
            !allowRegistrationFallback ||
            (toStatus !== "disabled" && toStatus !== "active")
          ) {
            throw new RegistryError(
              "not_found",
              "release does not exist",
              { objectType: "release", objectId: key },
            );
          }
          const registration = Object.values(
            committed.baseRegistrations,
          ).find((entry) => skillRefKey(entry.ref) === key);
          if (registration === undefined) {
            throw new RegistryError(
              "not_found",
              "base registration does not exist",
              { objectType: "base_registration", objectId: key },
            );
          }
          const expectedRegistrationStatus =
            toStatus === "disabled" ? "registered" : "disabled";
          const nextRegistrationStatus =
            toStatus === "disabled" ? ("disabled" as const) : ("registered" as const);
          if (registration.status !== expectedRegistrationStatus) {
            throw new RegistryError(
              "release_conflict",
              "base registration status does not allow this operation",
              {
                objectType: "base_registration",
                objectId: registration.registrationId,
              },
            );
          }
          const record = lifecycleRecord(committed, {
            objectType: "base_registration",
            objectId: registration.registrationId,
            ref: registration.ref,
            operation,
            fromStatus: registration.status,
            toStatus: nextRegistrationStatus,
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: clock(),
            aggregate,
            reason: input.reason,
            evidenceRefs: input.evidenceRefs,
          });
          return {
            ref: registration.ref,
            recordIds: [record.lifecycleId],
            changes: {
              baseRegistrations: {
                ...committed.baseRegistrations,
                [registration.registrationId]: deepFreeze({
                  ...registration,
                  status: nextRegistrationStatus,
                }),
              },
              lifecycle: [...committed.lifecycle, record],
            },
          };
        }
        const release = releases.find((entry) =>
          allowedFrom.includes(entry.status),
        );
        if (release === undefined) {
          throw new RegistryError(
            "release_conflict",
            "release status does not allow this operation",
            { objectType: "release", objectId: key },
          );
        }

        let updatedBaseRegistrations: RegistryState["baseRegistrations"] | undefined;
        if (toStatus === "active" && release.origin.type === "base") {
          const registration =
            committed.baseRegistrations[release.origin.registrationId];
          if (registration !== undefined) {
            if (registration.status === "revoked") {
              throw new RegistryError(
                "release_conflict",
                "base registration is revoked and cannot be re-enabled",
                {
                  objectType: "base_registration",
                  objectId: registration.registrationId,
                },
              );
            }
            if (registration.status === "disabled") {
              updatedBaseRegistrations = {
                ...committed.baseRegistrations,
                [registration.registrationId]: deepFreeze({
                  ...registration,
                  status: "registered" as const,
                }),
              };
            }
          }
        }

        const defaults = { ...committed.defaultReleases };
        if (toStatus === "active") {
          const currentDefaultId = defaults[identity];
          const currentDefault =
            currentDefaultId === undefined
              ? undefined
              : committed.releases[currentDefaultId];
          if (currentDefault === undefined || currentDefault.status !== "active") {
            defaults[identity] = release.releaseId;
          }
        } else if (defaults[identity] === release.releaseId) {
          delete defaults[identity];
        }
        const record = lifecycleRecord(committed, {
          objectType: "release",
          objectId: release.releaseId,
          ref: release.ref,
          operation,
          fromStatus: release.status,
          toStatus,
          actorId: context.actorId,
          source: context.source,
          mutationId: input.mutationId,
          recordedAt: clock(),
          aggregate,
          reason: input.reason,
          evidenceRefs: input.evidenceRefs,
        });

        return {
          ref: release.ref,
          recordIds: [record.lifecycleId],
          changes: {
            ...(updatedBaseRegistrations === undefined
              ? {}
              : { baseRegistrations: updatedBaseRegistrations }),
            releases: {
              ...committed.releases,
              [release.releaseId]: deepFreeze({
                ...release,
                status: toStatus,
              }),
            },
            defaultReleases: defaults,
            lifecycle: [...committed.lifecycle, record],
          },
        };
      },
    );
  };

  return {
    async open() {
      if (opened) {
        throw new RegistryError(
          "storage_busy",
          "registry is already open",
        );
      }
      state = await store.open();
      opened = true;
    },

    close() {
      return serialize(async () => {
        if (!opened) {
          return;
        }
        await store.close();
        opened = false;
        state = undefined;
      });
    },

    async getExact(ref, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.read");
      const exactRef = validateSkillRef(ref, "ref");
      assertReadableNamespace(context, exactRef.namespace);
      const committed = currentState();
      const key = skillRefKey(exactRef);
      const definition = committed.definitions[key];
      if (definition === undefined) {
        throw notFoundDefinition(exactRef);
      }

      const releases = Object.values(committed.releases).filter(
        (release) => skillRefKey(release.ref) === key,
      );
      const candidates = Object.values(committed.candidates).filter(
        (candidate) => skillRefKey(candidate.ref) === key,
      );
      const baseRegistration =
        Object.values(committed.baseRegistrations).find(
          (registration) => skillRefKey(registration.ref) === key,
        ) ?? null;
      const canSeeDrafts =
        context.permissions.includes("registry.candidate.read") ||
        candidates.some(
          (candidate) => candidate.createdBy === context.actorId,
        );
      if (
        releases.length === 0 &&
        baseRegistration === null &&
        !canSeeDrafts
      ) {
        throw notFoundDefinition(exactRef);
      }
      const identity = skillIdentityKey(
        exactRef.namespace,
        exactRef.skillId,
      );

      return deepFreeze({
        definition,
        baseRegistration,
        releases,
        lifecycle: committed.lifecycle.filter(
          (record) => skillRefKey(record.ref) === key,
        ),
        defaultReleaseId: committed.defaultReleases[identity] ?? null,
        aggregateRevision:
          committed.aggregates[identity]?.revision ?? 0,
      });
    },

    async getCandidate(
      namespaceValue,
      skillIdValue,
      candidateRevisionValue,
      contextValue,
    ) {
      const context = readRegistryContext(contextValue);
      const namespace = readIdentifier(namespaceValue, "namespace");
      const skillId = readIdentifier(skillIdValue, "skillId");
      const candidateRevision = readInteger(
        candidateRevisionValue,
        "candidateRevision",
        1,
      );
      assertReadableNamespace(context, namespace);
      const committed = currentState();
      const candidateId = candidateKey(namespace, skillId, candidateRevision);
      const candidate = committed.candidates[candidateId];
      if (candidate === undefined) {
        throw new RegistryError(
          "not_found",
          "candidate revision does not exist",
          { objectType: "candidate", objectId: candidateId },
        );
      }
      if (
        !context.permissions.includes("registry.candidate.read") &&
        candidate.createdBy !== context.actorId
      ) {
        throw new RegistryError(
          "not_found",
          "candidate revision does not exist",
          { objectType: "candidate", objectId: candidateId },
        );
      }

      const definition =
        committed.definitions[skillRefKey(candidate.ref)];
      if (definition === undefined) {
        throw new RegistryError(
          "storage_corrupt",
          "candidate references a missing definition",
          { objectType: "candidate", objectId: candidateId },
        );
      }

      const lineage =
        Object.values(committed.lineages).find(
          (record) =>
            record.candidateId === candidateId &&
            record.candidateRevision === candidate.candidateRevision,
        ) ?? null;
      const validationRecordIds = Object.values(committed.validations)
        .filter(
          (record) =>
            record.contentHash === candidate.ref.contentHash &&
            skillRefKey(record.ref) === skillRefKey(candidate.ref),
        )
        .map((record) => record.validationId);
      const trialRecordIds = Object.values(committed.trials)
        .filter(
          (record) =>
            record.contentHash === candidate.ref.contentHash &&
            skillRefKey(record.ref) === skillRefKey(candidate.ref),
        )
        .map((record) => record.trialId);

      const aggregate =
        committed.aggregates[skillIdentityKey(namespace, skillId)];
      const status =
        aggregate !== undefined &&
        aggregate.candidateRevision === candidate.candidateRevision
          ? "open"
          : "superseded";

      return deepFreeze({
        candidate,
        status,
        definition,
        lineage,
        validationRecordIds,
        trialRecordIds,
      });
    },

    async getEvidenceRecord(recordIdValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.read");
      const recordId = readNonEmptyString(recordIdValue, "recordId");
      const committed = currentState();
      const record: RegistryEvidenceRecord | undefined = Object.hasOwn(
        committed.validations,
        recordId,
      )
        ? committed.validations[recordId]
        : Object.hasOwn(committed.trials, recordId)
          ? committed.trials[recordId]
          : Object.hasOwn(committed.usages, recordId)
            ? committed.usages[recordId]
            : undefined;
      if (record === undefined) {
        return null;
      }
      assertReadableNamespace(context, record.ref.namespace);
      const key = skillRefKey(record.ref);
      const hasPublicIdentity =
        Object.values(committed.releases).some(
          (release) => skillRefKey(release.ref) === key,
        ) ||
        Object.values(committed.baseRegistrations).some(
          (registration) => skillRefKey(registration.ref) === key,
        );
      if (!hasPublicIdentity) {
        const candidate = Object.values(committed.candidates).find(
          (entry) => skillRefKey(entry.ref) === key,
        );
        const canSeeDraft =
          context.permissions.includes("registry.candidate.read") ||
          candidate?.createdBy === context.actorId ||
          record.recordedBy === context.actorId;
        if (!canSeeDraft) {
          return null;
        }
      }
      return deepFreeze(record);
    },

    async listAuthorized(scopeValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.read");
      const scope = readScope(scopeValue);
      const committed = currentState();
      const summaries: RegistrySkillSummary[] = [];

      const namespaceAllowed = (namespace: string): boolean =>
        (scope.namespaces === undefined ||
          scope.namespaces.includes(namespace)) &&
        (context.readableNamespaces === undefined ||
          context.readableNamespaces.includes(namespace));

      for (const definition of Object.values(committed.definitions)) {
        if (!namespaceAllowed(definition.namespace)) {
          continue;
        }
        const key = skillRefKey(definitionRef(definition));
        const hasRelease = Object.values(committed.releases).some(
          (release) => skillRefKey(release.ref) === key,
        );
        const hasBaseRegistration =
          Object.values(committed.baseRegistrations).some(
            (registration) => skillRefKey(registration.ref) === key,
          );
        const candidates = Object.values(committed.candidates).filter(
          (candidate) => skillRefKey(candidate.ref) === key,
        );
        // Only report a candidate head the caller may read. Reporting the
        // global highest revision would leak another actor's private revision
        // and hand callers a revision their own getCandidate call must reject.
        const visibleCandidates = context.permissions.includes(
          "registry.candidate.read",
        )
          ? candidates
          : candidates.filter(
              (candidate) => candidate.createdBy === context.actorId,
            );
        const candidateVisible =
          scope.includeCandidates === true && visibleCandidates.length > 0;
        if (!hasRelease && !hasBaseRegistration && !candidateVisible) {
          continue;
        }
        const highestCandidate = candidateVisible
          ? Math.max(
              ...visibleCandidates.map(
                (candidate) => candidate.candidateRevision,
              ),
            )
          : undefined;
        summaries.push(
          deepFreeze({
            kind: definition.kind,
            namespace: definition.namespace,
            skillId: definition.skillId,
            version: definition.version,
            contentHash: definition.contentHash,
            ...(highestCandidate === undefined
              ? {}
              : { candidateRevision: highestCandidate }),
          }),
        );
      }

      return summaries;
    },

    async getCatalogRevision(contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.read");
      return currentState().registryRevision;
    },

    registerBase(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.base.register");
      if (context.providerId === undefined) {
        throw new RegistryError(
          "base_registration_forbidden",
          "base registration requires a trusted provider identity",
        );
      }
      const input = readRegisterBaseInput(inputValue);
      assertDeclaredHash(input.definition, input.declaredContentHash);
      const definition = input.definition;
      const ref = definitionRef(definition);
      const registrationId = `base:${skillRefKey(ref)}`;
      const providerId = context.providerId;

      return runMutation(
        context,
        "register_base",
        input.mutationId,
        input.expectedRevision,
        definition.namespace,
        definition.skillId,
        {
          definition,
          providerRegistrationRevision:
            input.providerRegistrationRevision,
          contract: input.contract,
          implementation: input.implementation,
        },
        (committed, aggregate) => {
          assertNoVersionConflict(committed, definition);
          if (
            Object.values(committed.baseRegistrations).some(
              (registration) =>
                skillRefKey(registration.ref) === skillRefKey(ref),
            )
          ) {
            throw new RegistryError(
              "identity_conflict",
              "base definition is already registered",
              {
                objectType: "base_registration",
                objectId: registrationId,
              },
            );
          }
          const registration: BaseRegistration = deepFreeze({
            registrationId,
            ref,
            providerId,
            providerRegistrationRevision:
              input.providerRegistrationRevision,
            contract: input.contract,
            implementation: input.implementation,
            status: "registered",
            registeredBy: context.actorId,
            source: context.source,
            registeredAt: clock(),
            aggregateRevision: aggregate.revision + 1,
          });
          const record = lifecycleRecord(committed, {
            objectType: "base_registration",
            objectId: registrationId,
            ref,
            operation: "register",
            fromStatus: null,
            toStatus: "registered",
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: clock(),
            aggregate,
          });
          return {
            ref,
            recordIds: [skillRefKey(ref), registrationId],
            changes: {
              definitions: {
                ...committed.definitions,
                [skillRefKey(ref)]: definition,
              },
              baseRegistrations: {
                ...committed.baseRegistrations,
                [registrationId]: registration,
              },
              lifecycle: [...committed.lifecycle, record],
            },
          };
        },
      );
    },

    createCandidate(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.candidate.write");
      const input = readCreateCandidateInput(inputValue);
      assertDeclaredHash(input.definition, input.declaredContentHash);
      const definition = input.definition;
      const ref = definitionRef(definition);

      return runMutation(
        context,
        "create_candidate",
        input.mutationId,
        input.expectedRevision,
        definition.namespace,
        definition.skillId,
        {
          definition,
          changeSummary: input.changeSummary,
          evidenceRefs: input.evidenceRefs ?? [],
        },
        async (committed, aggregate) => {
          if (aggregate.candidateRevision > 0) {
            throw new RegistryError(
              "candidate_state_conflict",
              "a candidate head already exists; use reviseCandidate",
              {
                objectType: "candidate",
                objectId: candidateKey(
                  definition.namespace,
                  definition.skillId,
                  aggregate.candidateRevision,
                ),
              },
            );
          }
          const externalDefinitions = await assertCandidateDefinitionResolved(
            committed,
            definition,
            resolveExternalDefinition,
          );
          const candidateRevision = aggregate.candidateRevision + 1;
          const { candidate, lineage } = buildCandidateRecords(
            aggregate.revision + 1,
            context,
            definition,
            ref,
            candidateRevision,
            input.changeSummary,
            clock(),
          );
          const candidateId = candidate.candidateId;
          const record = lifecycleRecord(committed, {
            objectType: "candidate",
            objectId: candidateId,
            ref,
            operation: "create_candidate",
            fromStatus: null,
            toStatus: "open",
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: clock(),
            aggregate,
            evidenceRefs: input.evidenceRefs,
          });
          return {
            ref,
            recordIds: [
              skillRefKey(ref),
              candidateId,
              lineage.lineageId,
            ],
            aggregateChanges: { candidateRevision },
            externalDefinitions,
            changes: {
              definitions: {
                ...committed.definitions,
                ...externalDefinitions,
                [skillRefKey(ref)]: definition,
              },
              candidates: {
                ...committed.candidates,
                [candidateId]: candidate,
              },
              lineages: {
                ...committed.lineages,
                [lineage.lineageId]: lineage,
              },
              lifecycle: [...committed.lifecycle, record],
            },
          };
        },
      );
    },

    reviseCandidate(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.candidate.write");
      const input = readReviseCandidateInput(inputValue);
      assertDeclaredHash(input.definition, input.declaredContentHash);
      const definition = input.definition;
      const ref = definitionRef(definition);

      return runMutation(
        context,
        "revise_candidate",
        input.mutationId,
        input.expectedRevision,
        input.namespace,
        input.skillId,
        {
          namespace: input.namespace,
          skillId: input.skillId,
          candidateRevision: input.candidateRevision,
          definition,
          changeSummary: input.changeSummary,
          evidenceRefs: input.evidenceRefs ?? [],
        },
        async (committed, aggregate) => {
          const previousId = candidateKey(
            input.namespace,
            input.skillId,
            input.candidateRevision,
          );
          const previous = committed.candidates[previousId];
          if (previous === undefined) {
            throw new RegistryError(
              "not_found",
              "candidate revision does not exist",
              { objectType: "candidate", objectId: previousId },
            );
          }
          if (aggregate.candidateRevision !== input.candidateRevision) {
            throw new RegistryError(
              "candidate_state_conflict",
              "candidate revision is not the current head",
              { objectType: "candidate", objectId: previousId },
            );
          }
          const externalDefinitions = await assertCandidateDefinitionResolved(
            committed,
            definition,
            resolveExternalDefinition,
          );

          const candidateRevision = aggregate.candidateRevision + 1;
          const { candidate, lineage } = buildCandidateRecords(
            aggregate.revision + 1,
            context,
            definition,
            ref,
            candidateRevision,
            input.changeSummary,
            clock(),
          );
          const candidateId = candidate.candidateId;
          const superseded = lifecycleRecord(committed, {
            objectType: "candidate",
            objectId: previousId,
            ref: previous.ref,
            operation: "revise_candidate",
            fromStatus: "open",
            toStatus: "superseded",
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: clock(),
            aggregate,
          });
          const created = lifecycleRecord(committed, {
            objectType: "candidate",
            objectId: candidateId,
            ref,
            operation: "revise_candidate",
            fromStatus: null,
            toStatus: "open",
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: clock(),
            aggregate,
            evidenceRefs: input.evidenceRefs,
          });

          return {
            ref,
            recordIds: [
              skillRefKey(ref),
              candidateId,
              lineage.lineageId,
            ],
            aggregateChanges: { candidateRevision },
            externalDefinitions,
            changes: {
              definitions: {
                ...committed.definitions,
                ...externalDefinitions,
                [skillRefKey(ref)]: definition,
              },
              candidates: {
                ...committed.candidates,
                [candidateId]: candidate,
              },
              lineages: {
                ...committed.lineages,
                [lineage.lineageId]: lineage,
              },
              lifecycle: [
                ...committed.lifecycle,
                superseded,
                created,
              ],
            },
          };
        },
      );
    },

    recordValidation(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.evidence.validation");
      const input = readRecordValidationInput(inputValue);
      const validationId = `validation:${idFactory()}`;

      return runMutation(
        context,
        "record_validation",
        input.mutationId,
        input.expectedRevision,
        input.ref.namespace,
        input.ref.skillId,
        {
          ref: input.ref,
          validatorId: input.validatorId,
          validatorVersion: input.validatorVersion,
          status: input.status,
          diagnostics: input.diagnostics ?? [],
          evidenceRefs: input.evidenceRefs ?? [],
        },
        (committed) => {
          if (committed.definitions[skillRefKey(input.ref)] === undefined) {
            throw notFoundDefinition(input.ref);
          }
          const record: ValidationRecord = deepFreeze({
            validationId,
            ref: input.ref,
            contentHash: input.ref.contentHash,
            validatorId: input.validatorId,
            validatorVersion: input.validatorVersion,
            status: input.status,
            diagnostics: input.diagnostics ?? [],
            evidenceRefs: input.evidenceRefs ?? [],
            recordedBy: context.actorId,
            source: context.source,
            recordedAt: clock(),
            mutationId: input.mutationId,
          });
          return {
            ref: input.ref,
            recordIds: [validationId],
            changes: {
              validations: {
                ...committed.validations,
                [validationId]: record,
              },
            },
          };
        },
      );
    },

    recordTrial(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.evidence.trial");
      const input = readRecordTrialInput(inputValue);
      const trialId = `trial:${idFactory()}`;

      return runMutation(
        context,
        "record_trial",
        input.mutationId,
        input.expectedRevision,
        input.ref.namespace,
        input.ref.skillId,
        {
          ref: input.ref,
          outcome: input.outcome,
          environment: input.environment,
          evidenceRefs: input.evidenceRefs ?? [],
        },
        (committed) => {
          if (committed.definitions[skillRefKey(input.ref)] === undefined) {
            throw notFoundDefinition(input.ref);
          }
          const record: TrialRecord = deepFreeze({
            trialId,
            ref: input.ref,
            contentHash: input.ref.contentHash,
            outcome: input.outcome,
            environment: {
              gameVersion: input.environment.gameVersion,
              environmentRevision:
                input.environment.environmentRevision ?? null,
            },
            evidenceRefs: input.evidenceRefs ?? [],
            recordedBy: context.actorId,
            source: context.source,
            recordedAt: clock(),
            mutationId: input.mutationId,
          });
          return {
            ref: input.ref,
            recordIds: [trialId],
            changes: {
              trials: { ...committed.trials, [trialId]: record },
            },
          };
        },
      );
    },

    recordUsage(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.evidence.usage");
      const input = readRecordUsageInput(inputValue);
      const usageId = `usage:${idFactory()}`;

      return runMutation(
        context,
        "record_usage",
        input.mutationId,
        input.expectedRevision,
        input.ref.namespace,
        input.ref.skillId,
        {
          ref: input.ref,
          releaseId: input.releaseId,
          executionId: input.executionId ?? null,
          summary: input.summary,
        },
        (committed) => {
          const release = committed.releases[input.releaseId];
          if (release === undefined) {
            throw new RegistryError(
              "not_found",
              "release does not exist",
              { objectType: "release", objectId: input.releaseId },
            );
          }
          if (skillRefKey(release.ref) !== skillRefKey(input.ref)) {
            throw new RegistryError(
              "evidence_mismatch",
              "usage ref does not match the release",
              { objectType: "release", objectId: input.releaseId },
            );
          }
          const record: UsageRecord = deepFreeze({
            usageId,
            ref: input.ref,
            releaseId: input.releaseId,
            executionId: input.executionId ?? null,
            summary: input.summary,
            recordedBy: context.actorId,
            source: context.source,
            recordedAt: clock(),
            mutationId: input.mutationId,
          });
          return {
            ref: input.ref,
            recordIds: [usageId],
            changes: {
              usages: { ...committed.usages, [usageId]: record },
            },
          };
        },
      );
    },

    publish(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.publish");
      const input = readPublishInput(inputValue);
      const target = input.target;
      const namespace =
        target.type === "candidate"
          ? target.namespace
          : target.ref.namespace;
      const skillId =
        target.type === "candidate" ? target.skillId : target.ref.skillId;

      return runMutation(
        context,
        "publish",
        input.mutationId,
        input.expectedRevision,
        namespace,
        skillId,
        { target, policyRef: input.policyRef },
        async (committed, aggregate) => {
          let definition: SkillDefinition;
          let origin: SkillRelease["origin"];

          if (target.type === "candidate") {
            const candidateId = candidateKey(
              target.namespace,
              target.skillId,
              target.candidateRevision,
            );
            const candidate = committed.candidates[candidateId];
            if (candidate === undefined) {
              throw new RegistryError(
                "not_found",
                "candidate revision does not exist",
                { objectType: "candidate", objectId: candidateId },
              );
            }
            if (aggregate.candidateRevision !== target.candidateRevision) {
              throw new RegistryError(
                "candidate_state_conflict",
                "candidate revision is not the current head",
                { objectType: "candidate", objectId: candidateId },
              );
            }
            const found =
              committed.definitions[skillRefKey(candidate.ref)];
            if (found === undefined) {
              throw new RegistryError(
                "storage_corrupt",
                "candidate references a missing definition",
                { objectType: "candidate", objectId: candidateId },
              );
            }
            definition = found;
            origin = deepFreeze({
              type: "candidate" as const,
              candidateRevision: target.candidateRevision,
            });
          } else {
            const found = committed.definitions[skillRefKey(target.ref)];
            if (found === undefined) {
              throw notFoundDefinition(target.ref);
            }
            const registration = Object.values(
              committed.baseRegistrations,
            ).find(
              (entry) =>
                skillRefKey(entry.ref) === skillRefKey(target.ref),
            );
            if (registration === undefined) {
              throw new RegistryError(
                "not_found",
                "base registration does not exist",
                {
                  objectType: "base_registration",
                  objectId: skillRefKey(target.ref),
                },
              );
            }
            if (registration.status !== "registered") {
              throw new RegistryError(
                "release_conflict",
                "base registration is not active",
                {
                  objectType: "base_registration",
                  objectId: registration.registrationId,
                },
              );
            }
            definition = found;
            origin = deepFreeze({
              type: "base" as const,
              registrationId: registration.registrationId,
            });
          }

          const ref = definitionRef(definition);
          const key = skillRefKey(ref);
          if (
            Object.values(committed.releases).some(
              (release) => skillRefKey(release.ref) === key,
            )
          ) {
            throw new RegistryError(
              "release_conflict",
              "exact content already has a release",
              { objectType: "release", objectId: key },
            );
          }

          const passedValidations = Object.values(
            committed.validations,
          ).filter(
            (record) =>
              record.status === "passed" &&
              record.contentHash === ref.contentHash &&
              skillRefKey(record.ref) === key,
          );
          if (passedValidations.length === 0) {
            throw new RegistryError(
              "evidence_missing",
              "a passed validation record bound to this content is required",
              { objectType: "definition", objectId: key },
            );
          }

          let trialRecordIds: readonly string[] = [];
          if (origin.type === "candidate") {
            const observedTrials = Object.values(committed.trials).filter(
              (record) =>
                record.outcome === "observed" &&
                record.contentHash === ref.contentHash &&
                skillRefKey(record.ref) === key,
            );
            if (observedTrials.length === 0) {
              throw new RegistryError(
                "evidence_missing",
                "an observed trial record bound to this content is required for a derived release",
                { objectType: "definition", objectId: key },
              );
            }
            trialRecordIds = observedTrials.map(
              (record) => record.trialId,
            );
          }

          if (definition.dependencyRefs.length > 0) {
            if (lockedClosureValidator === undefined) {
              throw new RegistryError(
                "dependency_validation_unavailable",
                "locked-closure validation is not available",
                { objectType: "definition", objectId: key },
              );
            }
            let closure: LockedClosureValidation;
            try {
              closure = await lockedClosureValidator.validate({
                root: ref,
                dependencies: definition.dependencyRefs,
                gameVersionRequirement:
                  definition.gameVersionRequirement,
              });
            } catch (error) {
              throw new RegistryError(
                "dependency_validation_unavailable",
                `locked-closure validation failed: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                { objectType: "definition", objectId: key },
              );
            }
            if (
              closure === null ||
              typeof closure !== "object" ||
              typeof closure.status !== "string"
            ) {
              throw new RegistryError(
                "dependency_validation_unavailable",
                "locked-closure validation returned an unsupported result",
                { objectType: "definition", objectId: key },
              );
            }
            if (
              closure.status === "unavailable" &&
              typeof closure.reason !== "string"
            ) {
              throw new RegistryError(
                "dependency_validation_unavailable",
                "locked-closure validation returned an unsupported result",
                { objectType: "definition", objectId: key },
              );
            }
            if (
              closure.status === "invalid" &&
              (!Array.isArray(closure.diagnostics) ||
                !closure.diagnostics.every(
                  (entry) => typeof entry === "string",
                ))
            ) {
              throw new RegistryError(
                "dependency_validation_unavailable",
                "locked-closure validation returned an unsupported result",
                { objectType: "definition", objectId: key },
              );
            }
            if (closure.status === "unavailable") {
              throw new RegistryError(
                "dependency_validation_unavailable",
                `locked-closure validation is unavailable: ${closure.reason}`,
                { objectType: "definition", objectId: key },
              );
            }
            if (closure.status === "invalid") {
              throw new RegistryError(
                "dependency_validation_failed",
                `locked-closure validation failed: ${closure.diagnostics.join(
                  "; ",
                )}`,
                { objectType: "definition", objectId: key },
              );
            }
            if (closure.status !== "valid") {
              throw new RegistryError(
                "dependency_validation_unavailable",
                "locked-closure validation returned an unsupported result",
                { objectType: "definition", objectId: key },
              );
            }
          }

          const identity = skillIdentityKey(ref.namespace, ref.skillId);
          const releaseRevision = aggregate.releaseRevision + 1;
          const releaseId = `release:${identity}:${releaseRevision}`;
          const releaseAt = clock();
          const release: SkillRelease = deepFreeze({
            releaseId,
            ref,
            releaseRevision,
            origin,
            publishedBy: context.actorId,
            source: context.source,
            publishedAt: releaseAt,
            validationRecordIds: passedValidations.map(
              (record) => record.validationId,
            ),
            trialRecordIds,
            dependencyLock: definition.dependencyRefs,
            policyRef: input.policyRef ?? null,
            status: "active",
            mutationId: input.mutationId,
            aggregateRevision: aggregate.revision + 1,
          });
          const record = lifecycleRecord(committed, {
            objectType: "release",
            objectId: releaseId,
            ref,
            operation: "publish",
            fromStatus: null,
            toStatus: "active",
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: releaseAt,
            aggregate,
            evidenceRefs: [
              ...release.validationRecordIds,
              ...release.trialRecordIds,
            ],
          });

          return {
            ref,
            recordIds: [releaseId, record.lifecycleId],
            aggregateChanges: { releaseRevision },
            changes: {
              releases: {
                ...committed.releases,
                [releaseId]: release,
              },
              defaultReleases: {
                ...committed.defaultReleases,
                [identity]: releaseId,
              },
              lifecycle: [...committed.lifecycle, record],
            },
          };
        },
      );
    },

    deprecate(inputValue, contextValue) {
      return transitionRelease(
        inputValue,
        contextValue,
        "deprecate",
        ["active"],
        "deprecated",
        false,
      );
    },

    disable(inputValue, contextValue) {
      return transitionRelease(
        inputValue,
        contextValue,
        "disable",
        ["active", "deprecated"],
        "disabled",
        true,
      );
    },

    enable(inputValue, contextValue) {
      return transitionRelease(
        inputValue,
        contextValue,
        "enable",
        ["disabled"],
        "active",
        true,
      );
    },

    revokeRegistration(inputValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.lifecycle");
      const input = readReleaseLifecycleInput(inputValue);
      const ref = input.ref;
      const identity = skillIdentityKey(ref.namespace, ref.skillId);

      return runMutation(
        context,
        "revoke",
        input.mutationId,
        input.expectedRevision,
        ref.namespace,
        ref.skillId,
        { ref, reason: input.reason, evidenceRefs: input.evidenceRefs ?? [] },
        (committed, aggregate) => {
          const key = skillRefKey(ref);
          const registration = Object.values(
            committed.baseRegistrations,
          ).find((entry) => skillRefKey(entry.ref) === key);
          if (registration === undefined) {
            throw new RegistryError(
              "not_found",
              "base registration does not exist",
              { objectType: "base_registration", objectId: key },
            );
          }
          if (
            context.providerId !== undefined &&
            context.providerId !== registration.providerId
          ) {
            throw new RegistryError(
              "permission_denied",
              "provider does not own this registration",
              { objectType: "base_registration", objectId: key },
            );
          }
          if (registration.status === "revoked") {
            throw new RegistryError(
              "release_conflict",
              "registration is already revoked",
              { objectType: "base_registration", objectId: key },
            );
          }

          const releases = Object.values(committed.releases).filter(
            (release) => skillRefKey(release.ref) === key,
          );
          const nextReleases: Record<string, SkillRelease> = {
            ...committed.releases,
          };
          const lifecycle: LifecycleRecord[] = [...committed.lifecycle];
          const defaults = { ...committed.defaultReleases };
          const defaultReleaseId = defaults[identity];
          if (
            defaultReleaseId !== undefined &&
            releases.some(
              (release) => release.releaseId === defaultReleaseId,
            )
          ) {
            delete defaults[identity];
          }

          const registrationLifecycle = lifecycleRecord(committed, {
            objectType: "base_registration",
            objectId: registration.registrationId,
            ref,
            operation: "revoke",
            fromStatus: registration.status,
            toStatus: "revoked",
            actorId: context.actorId,
            source: context.source,
            mutationId: input.mutationId,
            recordedAt: clock(),
            aggregate,
            reason: input.reason,
            evidenceRefs: input.evidenceRefs,
          });
          lifecycle.push(registrationLifecycle);

          const recordIds: string[] = [
            registration.registrationId,
            registrationLifecycle.lifecycleId,
          ];
          for (const release of releases) {
            if (release.status === "revoked") {
              continue;
            }
            nextReleases[release.releaseId] = deepFreeze({
              ...release,
              status: "revoked" as const,
            });
            const releaseLifecycle = lifecycleRecord(committed, {
              objectType: "release",
              objectId: release.releaseId,
              ref,
              operation: "revoke",
              fromStatus: release.status,
              toStatus: "revoked",
              actorId: context.actorId,
              source: context.source,
              mutationId: input.mutationId,
              recordedAt: clock(),
              aggregate,
              reason: input.reason,
              evidenceRefs: input.evidenceRefs,
            });
            lifecycle.push(releaseLifecycle);
            recordIds.push(releaseLifecycle.lifecycleId);
          }

          return {
            ref,
            recordIds,
            changes: {
              baseRegistrations: {
                ...committed.baseRegistrations,
                [registration.registrationId]: deepFreeze({
                  ...registration,
                  status: "revoked" as const,
                }),
              },
              releases: nextReleases,
              defaultReleases: defaults,
              lifecycle,
            },
          };
        },
      );
    },

    async getMutation(mutationIdValue, contextValue) {
      const context = readRegistryContext(contextValue);
      requirePermission(context, "registry.read");
      const mutationId = readNonEmptyString(
        mutationIdValue,
        "mutationId",
      );
      const receipt =
        currentState().mutations[
          mutationKey(context.actorId, mutationId)
        ] ??
        (await store.readMutation(context.actorId, mutationId));
      if (receipt === null) {
        return null;
      }
      return deepFreeze({
        mutationId: receipt.mutationId,
        actorId: receipt.actorId,
        operation: receipt.operation,
        ref: receipt.result.ref,
        recordIds: receipt.result.recordIds,
      });
    },
  };
}

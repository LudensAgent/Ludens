/**
 * Operator package lifecycle: install, enable, disable, uninstall, retry.
 *
 * The saga follows L3-E §3.1/§3.2: every step is idempotent, a failure stops
 * the saga in `install_failed` / `uninstall_failed`, and `retry` resumes from
 * the first unfinished step. Installing or enabling never creates a Session,
 * starts a Run or grants a Skill; those remain Agent/Session decisions.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  RegistryError,
  type ExactSkillView,
  type RegistryContext,
} from "@ludensagent/capabilities/registry";
import {
  canonicalizeJson,
  withContentHash,
} from "@ludensagent/capabilities/registry/content-hash";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import { createSkillValidator } from "@ludensagent/capabilities/validation/validator";
import {
  isDomainProviderError,
  type DomainCallContext,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeIngestionInput,
  KnowledgeIngestionResult,
} from "@ludensagent/cognitive-resources/knowledge";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import {
  AdmissionGateError,
  createAdmissionGate,
  type AdmissionGate,
} from "@ludensagent/composition/packages/admission-gate";
import {
  toCatalogEntry,
  type AdapterCatalog,
} from "@ludensagent/composition/packages/catalog";
import { sha256Digest } from "@ludensagent/composition/packages/digest";
import { createPackageLoader } from "@ludensagent/composition/packages/loader";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { PackageStateError } from "@ludensagent/composition/packages/state-store";
import type { PackageStateStore } from "@ludensagent/composition/packages/state-store";
import {
  comparePackageVersions,
  packageSlotKey,
  type ActivationOutcome,
  type BaseSkillPlan,
  type CatalogEntry,
  type InstallPlan,
  type InstallStep,
  type LifecycleResult,
  type OperatorRef,
  type PackageBaseRegistrationRecord,
  type PackageDetail,
  type PackageErrorCode,
  type PackageLifecycle,
  type PackageRecord,
  type PackageRegistrationDetail,
  type PlanOutcome,
} from "@ludensagent/composition/packages/types";

export interface PackageLifecycleOptions {
  readonly catalog: AdapterCatalog;
  readonly stateStore: PackageStateStore;
  readonly stores: Pick<DeploymentStores, "registry" | "knowledge">;
  /** Trusted L6 provider identity; never derived from packageId. */
  readonly providerIdFor: (packageId: string) => string;
  /** Shared deployment gate; a private one is created when omitted. */
  readonly gate?: AdmissionGate;
  /** Active-Session seam; F4 supplies the real query. Defaults to none. */
  readonly isPackageInUse?: (
    packageId: string,
    packageVersion?: string,
    options?: { readonly includeStopped?: boolean }
  ) => boolean | Promise<boolean>;
  readonly clock?: () => number;
  readonly now?: () => string;
  readonly publishBase?: boolean;
  readonly gateTimeoutMs?: number;
}

function gateFailureCode(error: AdmissionGateError): PackageErrorCode {
  return error.code === "gate_timeout" ? "gate_timeout" : "invalid_state";
}

class SagaFailure extends Error {
  readonly code: PackageErrorCode;
  readonly step: InstallStep;

  constructor(code: PackageErrorCode, step: InstallStep, message: string) {
    super(message);
    this.name = "SagaFailure";
    this.code = code;
    this.step = step;
  }
}

function failure(
  code: PackageErrorCode,
  step: InstallStep | undefined,
  record: PackageRecord | null
): LifecycleResult {
  return {
    ok: false,
    code,
    ...(step === undefined ? {} : { step }),
    record,
  };
}

function skillKey(ref: SkillRef): string {
  return `${ref.namespace}|${ref.skillId}|${ref.version}|${ref.contentHash}`;
}

function stepAttempt(record: PackageRecord, step: InstallStep): number {
  return record.steps.filter((entry) => entry.step === step).length + 1;
}

function stepCompleted(record: PackageRecord, step: InstallStep): boolean {
  return record.steps.some(
    (entry) =>
      entry.step === step &&
      (entry.status === "done" || entry.status === "skipped")
  );
}

function mutationId(
  packageId: string,
  version: string,
  step: InstallStep | "disable" | "enable",
  skillId: string,
  attempt: number
): string {
  return `pkg:${packageId}@${version}:${step}:${skillId}:${attempt}`;
}

/**
 * L3-C §2.3.2 per-registration declaration hash. It binds the trusted
 * provider identity and the exact SkillRef (including contentHash), and never
 * the packageVersion.
 */
function providerRegistrationRevision(
  skill: BaseSkillPlan,
  providerId: string,
  contentHash: string
): string {
  const canonical = canonicalizeJson(
    {
      format: "ludens.base-registration-declaration",
      schemaVersion: 1,
      canonicalizationVersion: 1,
      providerId,
      ref: {
        namespace: skill.definition.namespace,
        skillId: skill.definition.skillId,
        version: skill.definition.version,
        contentHash,
      },
      implementation: {
        bindingKey: skill.asset.bindingKey,
        implementationId: skill.asset.implementationId,
        implementationVersion: skill.asset.implementationVersion,
      },
    },
    "providerRegistrationRevision"
  );
  return sha256Digest(new TextEncoder().encode(canonical));
}

/**
 * The exact ref used for Registry lookups. The content hash comes from L6's
 * public rule; L6 still recomputes and owns it when `registerBase` runs.
 */
function exactRefFor(definition: BaseSkillPlan["definition"]): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

function planContractRefs(plan: InstallPlan): readonly string[] {
  return [
    ...plan.contracts,
    ...plan.observationContracts,
    ...plan.eventContracts,
  ].map((contract) => `${contract.id}@${contract.version}`);
}

function planContracts(plan: InstallPlan): ReadonlyMap<string, unknown> {
  const map = new Map<string, unknown>();
  for (const contract of plan.contracts) {
    map.set(`${contract.id}@${contract.version}`, contract.definition);
  }
  for (const contract of plan.observationContracts) {
    map.set(`${contract.id}@${contract.version}`, contract.schema);
  }
  for (const contract of plan.eventContracts) {
    map.set(`${contract.id}@${contract.version}`, contract.schema);
  }
  return map;
}

function mapStepError(
  error: unknown,
  step: InstallStep
): SagaFailure {
  if (error instanceof SagaFailure) {
    return error;
  }
  if (isDomainProviderError(error)) {
    return new SagaFailure(
      "knowledge_ingest_failed",
      step,
      error.message
    );
  }
  if (error instanceof RegistryError) {
    const conflicts = new Set([
      "identity_conflict",
      "revision_conflict",
      "release_conflict",
      "candidate_state_conflict",
    ]);
    if (conflicts.has(error.code)) {
      return new SagaFailure("registration_conflict", step, error.message);
    }
    if (
      error.code === "evidence_missing" ||
      error.code === "invalid_input"
    ) {
      return new SagaFailure("validation_failed", step, error.message);
    }
    return new SagaFailure("registry_unavailable", step, error.message);
  }
  return new SagaFailure(
    "io_error",
    step,
    error instanceof Error ? error.message : String(error)
  );
}

/**
 * L5's ingestion contract signals an existing document with `invalid_input`
 * on `source.canonicalId`. The check deliberately does not depend on the
 * provider's message language.
 */
function isDocumentExists(error: unknown): boolean {
  return (
    isDomainProviderError(error) &&
    error.code === "invalid_input" &&
    error.details?.field === "source.canonicalId"
  );
}

function registrationRecord(
  ref: SkillRef,
  registrationId: string,
  releaseStatus: string
): PackageBaseRegistrationRecord {
  return { skillRef: ref, registrationId, releaseStatus };
}

export function createPackageLifecycle(
  options: PackageLifecycleOptions
): PackageLifecycle {
  for (const field of ["catalog", "stateStore", "stores"] as const) {
    if (options?.[field] === undefined) {
      throw new Error(`package lifecycle requires ${field}`);
    }
  }
  if (typeof options.providerIdFor !== "function") {
    throw new Error("package lifecycle requires providerIdFor");
  }
  const catalog = options.catalog;
  const stateStore = options.stateStore;
  const registry = options.stores.registry;
  const knowledge = options.stores.knowledge;
  const clock = options.clock ?? Date.now;
  const now = options.now ?? (() => new Date().toISOString());
  const publishBase = options.publishBase ?? true;
  const gate =
    options.gate ??
    createAdmissionGate({
      ...(options.gateTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.gateTimeoutMs }),
    });
  const loader = createPackageLoader({
    isTrustedModule: (facts) => catalog.isTrustedModule(facts),
  });

  const { serialize } = createSerialQueue();

  const packageRecordsFor = (packageId: string): readonly PackageRecord[] =>
    Object.values(stateStore.read().packages)
      .filter((record) => record.packageId === packageId)
      .sort((left, right) =>
        comparePackageVersions(left.packageVersion, right.packageVersion)
      );

  const resolveDefaultVersion = (packageId: string): string | undefined => {
    const snapshot = stateStore.read();
    const configured = snapshot.defaultVersions?.[packageId];
    if (configured !== undefined) {
      const hasConfigured =
        catalog.get(packageId, configured) !== undefined ||
        Object.values(snapshot.packages).some(
          (record) =>
            record.packageId === packageId && record.packageVersion === configured
        );
      if (hasConfigured) {
        return configured;
      }
    }
    const enabledRecords = packageRecordsFor(packageId).filter(
      (record) => record.state === "enabled"
    );
    if (enabledRecords.length > 0) {
      return enabledRecords[enabledRecords.length - 1]!.packageVersion;
    }
    const catalogVersions = catalog.listVersions(packageId);
    if (catalogVersions.length > 0) {
      return catalogVersions[catalogVersions.length - 1]!.packageVersion;
    }
    const allRecords = packageRecordsFor(packageId);
    return allRecords[allRecords.length - 1]?.packageVersion;
  };

  const recordOf = (
    packageId: string,
    packageVersion?: string
  ): PackageRecord | undefined => {
    const snapshot = stateStore.read();
    if (packageVersion !== undefined) {
      const bySlot = snapshot.packages[packageSlotKey(packageId, packageVersion)];
      if (bySlot !== undefined) {
        return bySlot;
      }
      const legacy = snapshot.packages[packageId];
      if (legacy !== undefined && legacy.packageVersion === packageVersion) {
        return legacy;
      }
      return Object.values(snapshot.packages).find(
        (record) =>
          record.packageId === packageId &&
          record.packageVersion === packageVersion
      );
    }
    const defaultVersion = snapshot.defaultVersions?.[packageId];
    if (defaultVersion !== undefined) {
      const preferred = recordOf(packageId, defaultVersion);
      if (preferred !== undefined) {
        return preferred;
      }
    }
    const bare = snapshot.packages[packageId];
    if (bare !== undefined) {
      return bare;
    }
    const allRecords = packageRecordsFor(packageId);
    return allRecords[allRecords.length - 1];
  };

  /** Runs one operator action under the gate and maps gate/store failures. */
  const runGated = async (
    step: InstallStep | undefined,
    action: () => Promise<LifecycleResult>,
    current: () => PackageRecord | null
  ): Promise<LifecycleResult> => {
    try {
      return await gate.runExclusive(action);
    } catch (error) {
      if (error instanceof AdmissionGateError) {
        return failure(gateFailureCode(error), step, current());
      }
      if (error instanceof PackageStateError) {
        return failure(error.code, step, current());
      }
      throw error;
    }
  };

  const save = async (
    record: PackageRecord,
    saveOptions?: {
      readonly replaceInPlace?: boolean;
      readonly defaultVersion?: string | null;
    }
  ): Promise<void> => {
    await stateStore.mutate((current) => {
      const slotKey = packageSlotKey(record.packageId, record.packageVersion);
      let storageKey: string;
      if (current.packages[slotKey] !== undefined) {
        storageKey = slotKey;
      } else if (
        current.packages[record.packageId] !== undefined &&
        (current.packages[record.packageId]!.packageVersion ===
          record.packageVersion ||
          saveOptions?.replaceInPlace === true)
      ) {
        storageKey = record.packageId;
      } else if (
        Object.values(current.packages).some(
          (other) => other.packageId === record.packageId
        )
      ) {
        storageKey = slotKey;
      } else {
        storageKey = record.packageId;
      }
      const nextPackages = { ...current.packages, [storageKey]: record };
      let nextDefaults: Record<string, string> | undefined =
        current.defaultVersions === undefined
          ? undefined
          : { ...current.defaultVersions };
      if (saveOptions?.defaultVersion !== undefined) {
        if (saveOptions.defaultVersion === null) {
          if (nextDefaults !== undefined) {
            delete nextDefaults[record.packageId];
            if (Object.keys(nextDefaults).length === 0) {
              nextDefaults = undefined;
            }
          }
        } else {
          nextDefaults = {
            ...(nextDefaults ?? {}),
            [record.packageId]: saveOptions.defaultVersion,
          };
        }
      }
      return {
        next: {
          revision: current.revision + 1,
          packages: nextPackages,
          ...(nextDefaults === undefined
            ? {}
            : { defaultVersions: nextDefaults }),
        },
        value: undefined,
      };
    });
  };

  const contextFor = (
    namespace: string,
    permissions: RegistryContext["permissions"],
    providerId?: string
  ): RegistryContext => ({
    actorId: "composition",
    source: "composition",
    permissions,
    ...(providerId === undefined ? {} : { providerId }),
    readableNamespaces: [namespace],
  });

  const readerContext = (namespace: string): RegistryContext =>
    contextFor(namespace, ["registry.read", "registry.candidate.read"]);

  const readExact = async (
    ref: SkillRef
  ): Promise<ExactSkillView | null> => {
    try {
      return await registry.getExact(ref, readerContext(ref.namespace));
    } catch (error) {
      if (error instanceof RegistryError && error.code === "not_found") {
        return null;
      }
      throw error;
    }
  };

  /**
   * L3-B §5.3 rule 7 forbids guessing `expectedRevision`. A new exact ref has
   * aggregate revision 0 only when the `(namespace, skillId)` identity is new;
   * any existing version of the identity is an unsupported upgrade here.
   */
  const assertNewSkillIdentity = async (ref: SkillRef): Promise<void> => {
    const summaries = await registry.listAuthorized(
      { namespaces: [ref.namespace], includeCandidates: false },
      readerContext(ref.namespace)
    );
    const existing = summaries.find(
      (summary) =>
        summary.namespace === ref.namespace && summary.skillId === ref.skillId
    );
    if (existing !== undefined) {
      throw new SagaFailure(
        "registration_conflict",
        "register",
        `Skill identity ${ref.namespace}/${ref.skillId} already exists at version ${existing.version}; a different version requires an explicit upgrade`
      );
    }
  };

  const planFor = async (
    packageId: string,
    record: PackageRecord | undefined,
    packageVersion?: string
  ): Promise<PlanOutcome> => {
    const entry = catalog.get(packageId, packageVersion);
    if (entry === undefined) {
      return {
        ok: false,
        code: "not_found",
        step: "precheck",
        reason:
          packageVersion === undefined
            ? `package "${packageId}" is not in the adapter catalog`
            : `package "${packageId}@${packageVersion}" is not in the adapter catalog`,
      };
    }
    return loader.plan(entry.module, { installed: record ?? null });
  };

  const catalogMatchesRecord = (
    entry: NonNullable<ReturnType<AdapterCatalog["get"]>>,
    record: PackageRecord
  ): boolean =>
    entry.moduleDigest === record.moduleDigest &&
    entry.manifestDigest === record.manifestDigest &&
    entry.packageVersion === record.packageVersion &&
    entry.adapterId === record.adapterId &&
    entry.runtimeVersion === record.runtimeVersion;

  const crossPackageConflict = async (
    plan: InstallPlan
  ): Promise<string | undefined> => {
    const refs = planContractRefs(plan);
    const mine = planContracts(plan);
    for (const other of Object.values(stateStore.read().packages)) {
      if (
        other.packageId === plan.packageId ||
        (other.state !== "installed" && other.state !== "enabled")
      ) {
        continue;
      }
      const shared = refs.filter((ref) => other.contractRefs.includes(ref));
      if (shared.length === 0) {
        continue;
      }
      const otherEntry =
        catalog.get(other.packageId, other.packageVersion) ??
        catalog.get(other.packageId);
      if (otherEntry === undefined) {
        return `cannot revalidate installed package "${other.packageId}"`;
      }
      const otherPlan = await loader.plan(otherEntry.module, {
        installed: other,
      });
      if (
        !otherPlan.ok ||
        otherPlan.plan.moduleDigest !== other.moduleDigest ||
        otherPlan.plan.manifestDigest !== other.manifestDigest
      ) {
        return `cannot revalidate installed package "${other.packageId}"`;
      }
      const theirs = planContracts(otherPlan.plan);
      for (const ref of shared) {
        if (
          canonicalizeJson(mine.get(ref), "contract") !==
          canonicalizeJson(theirs.get(ref), "contract")
        ) {
          return `contract "${ref}" conflicts with package "${other.packageId}"`;
        }
      }
    }
    return undefined;
  };

  const checkInUse = async (
    packageId: string,
    packageVersion: string | undefined,
    step: InstallStep | undefined,
    record: PackageRecord,
    includeStopped = false
  ): Promise<LifecycleResult | undefined> => {
    if (options.isPackageInUse === undefined) {
      return undefined;
    }
    let inUse: boolean;
    try {
      inUse = await options.isPackageInUse(packageId, packageVersion, {
        includeStopped,
      });
    } catch {
      return failure(
        "io_error",
        step,
        record
      );
    }
    return inUse ? failure("sessions_active", step, record) : undefined;
  };

  const ingestAsset = async (
    input: KnowledgeIngestionInput,
    context: DomainCallContext
  ): Promise<KnowledgeIngestionResult> => {
    try {
      return await knowledge.ingest(input, context);
    } catch (error) {
      if (isDocumentExists(error)) {
        return await knowledge.update(input, context);
      }
      throw error;
    }
  };

  const knowledgeInput = (
    plan: InstallPlan,
    assetIndex: number
  ): KnowledgeIngestionInput => {
    const asset = plan.knowledge[assetIndex]!;
    return {
      domain: asset.domain,
      source: {
        canonicalId: asset.canonicalId,
        ...(asset.asset.sourceRevision === undefined
          ? {}
          : { sourceRevision: asset.asset.sourceRevision }),
        fetchedAt: clock(),
        authority: asset.asset.authority,
      },
      ...(asset.asset.title === undefined ? {} : { title: asset.asset.title }),
      content: asset.content,
      contentMediaType: asset.asset.mediaType,
      ...(asset.asset.applicability === undefined
        ? {}
        : { applicability: asset.asset.applicability }),
      ...(asset.asset.verification === undefined
        ? {}
        : { verification: asset.asset.verification }),
    };
  };

  const isSkillRefReferencedByOtherSlot = (
    refKey: string,
    excludingPackageId: string,
    excludingVersion: string
  ): boolean => {
    const activeStates = new Set(["installing", "installed", "enabled"]);
    for (const other of Object.values(stateStore.read().packages)) {
      if (
        other.packageId === excludingPackageId &&
        other.packageVersion === excludingVersion
      ) {
        continue;
      }
      if (!activeStates.has(other.state)) {
        continue;
      }
      if (
        other.baseRegistrations.some(
          (registration) => skillKey(registration.skillRef) === refKey
        )
      ) {
        return true;
      }
    }
    return false;
  };

  const installWindow = async (
    packageId: string,
    actor: OperatorRef,
    allowUpgrade = false,
    packageVersion?: string
  ): Promise<LifecycleResult> => {
    const existing = recordOf(packageId, packageVersion);
    const outcome = await planFor(packageId, existing, packageVersion);
    if (!outcome.ok) {
      return failure(outcome.code, outcome.step, existing ?? null);
    }
    const plan = outcome.plan;
    const siblingRecords = packageRecordsFor(packageId).filter(
      (record) => record.packageVersion !== plan.packageVersion
    );
    const isMultiVersionSibling =
      packageVersion !== undefined && siblingRecords.length > 0;
    const isUpgrade =
      allowUpgrade &&
      existing !== undefined &&
      (existing.state === "available" ||
        existing.state === "install_failed" ||
        existing.state === "installed");
    const replaceInPlace =
      isUpgrade &&
      (packageVersion === undefined ||
        existing.packageVersion === plan.packageVersion);
    const inUseUnchecked =
      isUpgrade &&
      existing.state === "installed" &&
      options.isPackageInUse === undefined;
    if (isUpgrade && existing.state === "installed") {
      const inUse = await checkInUse(
        packageId,
        existing.packageVersion,
        "precheck",
        existing,
        false
      );
      if (inUse !== undefined) {
        return inUse;
      }
    }
    if (
      existing !== undefined &&
      !isUpgrade &&
      (existing.moduleDigest !== plan.moduleDigest ||
        existing.manifestDigest !== plan.manifestDigest)
    ) {
      return failure("registration_conflict", "precheck", existing);
    }
    const mutationVersion = isUpgrade
      ? `${plan.packageVersion}#${plan.manifestDigest.slice(7, 19)}`
      : plan.packageVersion;
    const conflict = await crossPackageConflict(plan);
    if (conflict !== undefined) {
      return failure("registration_conflict", "precheck", existing ?? null);
    }
    let providerId: string;
    try {
      providerId = options.providerIdFor(packageId);
    } catch {
      return failure("identity_mismatch", "precheck", existing ?? null);
    }
    if (typeof providerId !== "string" || providerId.length === 0) {
      return failure("identity_mismatch", "precheck", existing ?? null);
    }
    const contracts = planContracts(plan);
    const contractResolver = {
      async resolve(ref: { readonly id: string; readonly version: string }) {
        const found = contracts.get(`${ref.id}@${ref.version}`);
        return found !== undefined &&
          typeof found === "object" &&
          found !== null &&
          "ref" in found
          ? (found as ContractDefinition)
          : null;
      },
    };

    const sameDigestAsExisting =
      existing !== undefined &&
      existing.packageVersion === plan.packageVersion &&
      existing.moduleDigest === plan.moduleDigest &&
      existing.manifestDigest === plan.manifestDigest;
    const resumingSameUpgrade =
      isUpgrade &&
      existing.state === "install_failed" &&
      sameDigestAsExisting;
    const priorRegistrations = existing?.baseRegistrations ?? [];
    const registrations = new Map<string, PackageBaseRegistrationRecord>();
    if (!isUpgrade || resumingSameUpgrade) {
      for (const registration of priorRegistrations) {
        registrations.set(skillKey(registration.skillRef), registration);
      }
    }
    const priorForSteps =
      isUpgrade && !resumingSameUpgrade ? undefined : existing;
    const startAction = isUpgrade ? "upgrade_started" : "install_started";
    const doneAction = isUpgrade ? "upgrade" : "install";
    const failAction = isUpgrade ? "upgrade_failed" : "install_failed";

    let working: PackageRecord = {
      packageId,
      packageVersion: plan.packageVersion,
      adapterId: plan.adapterId,
      moduleId: plan.moduleId,
      runtimeVersion: plan.runtimeVersion,
      moduleDigest: plan.moduleDigest,
      manifestDigest: plan.manifestDigest,
      state: "installing",
      steps: priorForSteps?.steps ?? [],
      knowledgeDomains: plan.knowledgeDomains.map((domain) => domain.domainId),
      contractRefs: planContractRefs(plan),
      baseRegistrations: [...registrations.values()],
      history: [
        ...(existing?.history ?? []),
        {
          action: startAction,
          at: now(),
          by: actor.actorId,
          result: "installing",
        },
        ...(inUseUnchecked
          ? [
              {
                action: "in_use_check",
                at: now(),
                by: actor.actorId,
                result: "unavailable",
              },
            ]
          : []),
      ],
    };
    await save(working, { replaceInPlace });
    if (!stepCompleted(priorForSteps ?? working, "precheck")) {
      working = {
        ...working,
        steps: [
          ...working.steps,
          {
            step: "precheck",
            status: "done",
            at: now(),
            evidenceRef: "plan verified",
          },
        ],
      };
      await save(working, { replaceInPlace });
    }

    const recordStep = async (
      step: InstallStep,
      status: "done" | "skipped" | "failed",
      detail?: string
    ): Promise<void> => {
      working = {
        ...working,
        baseRegistrations: [...registrations.values()],
        steps: [
          ...working.steps,
          {
            step,
            status,
            at: now(),
            ...(status === "failed" ? { error: detail } : {}),
            ...(status === "done" && detail !== undefined
              ? { evidenceRef: detail }
              : {}),
          },
        ],
      };
      await save(working, { replaceInPlace });
    };

    let currentStep: InstallStep = "knowledge";
    try {
      let liveDisabledRegistration = false;
      let liveDisabledRelease = false;
      for (const skill of plan.baseSkills) {
        const view = await readExact(exactRefFor(skill.definition));
        if (view === null) continue;
        if (view.baseRegistration?.status === "disabled") {
          liveDisabledRegistration = true;
        }
        if (view.releases[0]?.status === "disabled") {
          liveDisabledRelease = true;
        }
      }
      for (const step of [
        "knowledge",
        "register",
        "validate",
        "publish",
      ] as const) {
        currentStep = step;
        const mustReactivate =
          (step === "register" && liveDisabledRegistration) ||
          (step === "publish" && publishBase && liveDisabledRelease);
        if (!mustReactivate && stepCompleted(priorForSteps ?? working, step)) {
          await recordStep(step, "skipped", "already completed");
          continue;
        }
        if (step === "knowledge") {
          const context: DomainCallContext = {
            scope: { type: "global" },
            actorId: actor.actorId,
          };
          for (let index = 0; index < plan.knowledge.length; index += 1) {
            await ingestAsset(knowledgeInput(plan, index), context);
          }
          await recordStep(step, "done", `${plan.knowledge.length} document(s)`);
          continue;
        }
        if (step === "register") {
          const context = contextFor(
            plan.manifest.skillNamespace,
            ["registry.read", "registry.base.register"],
            providerId
          );
          for (const skill of plan.baseSkills) {
            const ref = exactRefFor(skill.definition);
            const found = await readExact(ref);
            const registration = found?.baseRegistration;
            if (registration !== null && registration !== undefined) {
              if (
                registration.providerId !== providerId ||
                registration.contract.id !==
                  skill.definition.execution.contract.id ||
                registration.contract.version !==
                  skill.definition.execution.contract.version ||
                registration.implementation.bindingKey !==
                  skill.asset.bindingKey ||
                registration.implementation.implementationId !==
                  skill.asset.implementationId ||
                registration.implementation.implementationVersion !==
                  skill.asset.implementationVersion
              ) {
                throw new SagaFailure(
                  "registration_conflict",
                  "register",
                  `base registration for ${skill.asset.skillId} does not match the package declaration`
                );
              }
              if (registration.status === "disabled") {
                await registry.enable(
                  {
                    ref,
                    reason: "package_reinstalled",
                    mutationId: mutationId(
                      packageId,
                      mutationVersion,
                      "enable",
                      skill.asset.skillId,
                      stepAttempt(working, "register")
                    ),
                    expectedRevision: found!.aggregateRevision,
                  },
                  contextFor(plan.manifest.skillNamespace, [
                    "registry.read",
                    "registry.lifecycle",
                  ])
                );
                const enabledView = await readExact(ref);
                registrations.set(
                  skillKey(ref),
                  registrationRecord(
                    enabledView!.baseRegistration!.ref,
                    enabledView!.baseRegistration!.registrationId,
                    enabledView!.baseRegistration!.status
                  )
                );
                continue;
              }
              registrations.set(
                skillKey(ref),
                registrationRecord(
                  registration.ref,
                  registration.registrationId,
                  registration.status
                )
              );
              continue;
            }
            let expectedRevision = 0;
            if (isUpgrade || isMultiVersionSibling) {
              const existingSummaries = await registry.listAuthorized(
                { namespaces: [ref.namespace], includeCandidates: false },
                readerContext(ref.namespace)
              );
              const matchingIdentities = existingSummaries.filter(
                (summary) =>
                  summary.namespace === ref.namespace &&
                  summary.skillId === ref.skillId
              );
              for (const existingIdentity of matchingIdentities) {
                const priorView = await readExact({
                  namespace: existingIdentity.namespace,
                  skillId: existingIdentity.skillId,
                  version: existingIdentity.version,
                  contentHash: existingIdentity.contentHash,
                });
                if (
                  priorView !== null &&
                  priorView.aggregateRevision > expectedRevision
                ) {
                  expectedRevision = priorView.aggregateRevision;
                }
              }
            } else {
              await assertNewSkillIdentity(ref);
            }
            await registry.registerBase(
              {
                definition: skill.definition,
                providerRegistrationRevision: providerRegistrationRevision(
                  skill,
                  providerId,
                  ref.contentHash
                ),
                contract: skill.definition.execution.contract,
                implementation: {
                  bindingKey: skill.asset.bindingKey,
                  implementationId: skill.asset.implementationId,
                  implementationVersion: skill.asset.implementationVersion,
                },
                mutationId: mutationId(
                  packageId,
                  mutationVersion,
                  "register",
                  skill.asset.skillId,
                  stepAttempt(working, "register")
                ),
                expectedRevision,
              },
              context
            );
            const registered = await readExact(ref);
            if (registered?.baseRegistration == null) {
              throw new SagaFailure(
                "registry_unavailable",
                "register",
                `base registration for ${skill.asset.skillId} is missing after registration`
              );
            }
            registrations.set(
              skillKey(ref),
              registrationRecord(
                registered.baseRegistration.ref,
                registered.baseRegistration.registrationId,
                registered.baseRegistration.status
              )
            );
          }
          await recordStep(step, "done", `${plan.baseSkills.length} registration(s)`);
          continue;
        }
        if (step === "validate") {
          const context = contextFor(
            plan.manifest.skillNamespace,
            ["registry.read", "registry.evidence.validation"]
          );
          const validator = createSkillValidator({
            reader: {
              getExact: (ref) =>
                registry.getExact(ref, readerContext(ref.namespace)),
            },
            contractResolver,
          });
          for (const skill of plan.baseSkills) {
            const ref = exactRefFor(skill.definition);
            const view = await readExact(ref);
            if (view === null) {
              throw new SagaFailure(
                "registry_unavailable",
                "validate",
                `base registration for ${skill.asset.skillId} is missing`
              );
            }
            if (view.releases.length > 0) {
              const release = view.releases[0]!;
              registrations.set(
                skillKey(ref),
                registrationRecord(
                  view.baseRegistration!.ref,
                  view.baseRegistration!.registrationId,
                  release.status
                )
              );
              continue;
            }
            const validation = await validator.validate(ref);
            if (validation.status !== "valid") {
              throw new SagaFailure(
                "validation_failed",
                "validate",
                `skill ${skill.asset.skillId} is ${validation.status}: ${validation.diagnostics
                  .map((diagnostic) => diagnostic.message)
                  .join("; ")}`
              );
            }
            await registry.recordValidation(
              {
                ref,
                validatorId: validation.validatorId,
                validatorVersion: validation.validatorVersion,
                status: "passed",
                diagnostics: [],
                mutationId: mutationId(
                  packageId,
                  mutationVersion,
                  "validate",
                  skill.asset.skillId,
                  stepAttempt(working, "validate")
                ),
                expectedRevision: view.aggregateRevision,
              },
              context
            );
          }
          await recordStep(step, "done", `${plan.baseSkills.length} validation(s)`);
          continue;
        }
        const context = contextFor(plan.manifest.skillNamespace, [
          "registry.read",
          "registry.publish",
        ]);
        const enableContext = contextFor(plan.manifest.skillNamespace, [
          "registry.read",
          "registry.lifecycle",
        ]);
        let published = 0;
        let reused = 0;
        for (const skill of plan.baseSkills) {
          const ref = exactRefFor(skill.definition);
          const view = await readExact(ref);
          if (view === null) {
            throw new SagaFailure(
              "registry_unavailable",
              "publish",
              `base registration for ${skill.asset.skillId} is missing`
            );
          }
          const existingRelease = view.releases[0];
          if (existingRelease !== undefined) {
            if (publishBase && existingRelease.status === "disabled") {
              await registry.enable(
                {
                  ref,
                  reason: "package_reinstalled",
                  mutationId: mutationId(
                    packageId,
                    mutationVersion,
                    "enable",
                    skill.asset.skillId,
                    stepAttempt(working, "publish")
                  ),
                  expectedRevision: view.aggregateRevision,
                },
                enableContext
              );
              const enabledView = await readExact(ref);
              published += 1;
              registrations.set(
                skillKey(ref),
                registrationRecord(
                  enabledView!.baseRegistration!.ref,
                  enabledView!.baseRegistration!.registrationId,
                  enabledView!.releases[0]?.status ?? "active"
                )
              );
              continue;
            }
            reused += 1;
            registrations.set(
              skillKey(ref),
              registrationRecord(
                view.baseRegistration!.ref,
                view.baseRegistration!.registrationId,
                existingRelease.status
              )
            );
            continue;
          }
          if (!publishBase) {
            reused += 1;
            registrations.set(
              skillKey(ref),
              registrationRecord(
                view.baseRegistration!.ref,
                view.baseRegistration!.registrationId,
                "registered"
              )
            );
            continue;
          }
          await registry.publish(
            {
              target: { type: "base", ref },
              mutationId: mutationId(
                packageId,
                mutationVersion,
                "publish",
                skill.asset.skillId,
                stepAttempt(working, "publish")
              ),
              expectedRevision: view.aggregateRevision,
            },
            context
          );
          const publishedView = await readExact(ref);
          published += 1;
          registrations.set(
            skillKey(ref),
            registrationRecord(
              publishedView!.baseRegistration!.ref,
              publishedView!.baseRegistration!.registrationId,
              publishedView!.releases[0]?.status ?? "active"
            )
          );
        }
        await recordStep(
          step,
          "done",
          publishBase
            ? `${published} published, ${reused} reused`
            : `register-only: ${reused} reused`
        );
      }

      if (isUpgrade) {
        currentStep = "disable_releases";
        const newSkillIds = new Set(
          plan.baseSkills.map(
            (skill) =>
              `${skill.definition.namespace}|${skill.definition.skillId}`
          )
        );
        const superseded = new Map<string, SkillRef>();
        for (const prior of priorRegistrations) {
          const refKey = skillKey(prior.skillRef);
          if (!registrations.has(refKey)) {
            superseded.set(refKey, prior.skillRef);
          }
        }
        if (plan.baseSkills.length > 0) {
          const existingSummaries = await registry.listAuthorized(
            {
              namespaces: [plan.manifest.skillNamespace],
              includeCandidates: false,
            },
            readerContext(plan.manifest.skillNamespace)
          );
          for (const summary of existingSummaries) {
            if (summary.kind !== "base") {
              continue;
            }
            if (!newSkillIds.has(`${summary.namespace}|${summary.skillId}`)) {
              continue;
            }
            const ref: SkillRef = {
              namespace: summary.namespace,
              skillId: summary.skillId,
              version: summary.version,
              contentHash: summary.contentHash,
            };
            const refKey = skillKey(ref);
            if (!registrations.has(refKey)) {
              superseded.set(refKey, ref);
            }
          }
        }
        let disabledSuperseded = 0;
        for (const [refKey, ref] of superseded) {
          if (
            isSkillRefReferencedByOtherSlot(
              refKey,
              packageId,
              plan.packageVersion
            )
          ) {
            continue;
          }
          const view = await readExact(ref);
          if (view === null) {
            continue;
          }
          if (
            view.baseRegistration !== null &&
            view.baseRegistration.providerId !== providerId
          ) {
            continue;
          }
          const active = view.releases.filter(
            (release) =>
              release.status === "active" || release.status === "deprecated"
          );
          if (active.length === 0) {
            continue;
          }
          await registry.disable(
            {
              ref,
              reason: "package_upgraded",
              mutationId: mutationId(
                packageId,
                mutationVersion,
                "disable",
                `${ref.skillId}@${ref.version}`,
                stepAttempt(working, "disable_releases")
              ),
              expectedRevision: view.aggregateRevision,
            },
            contextFor(ref.namespace, ["registry.read", "registry.lifecycle"])
          );
          disabledSuperseded += 1;
        }
        if (disabledSuperseded > 0) {
          await recordStep(
            "disable_releases",
            "done",
            `${disabledSuperseded} superseded release(s)`
          );
        }
      }

      working = {
        ...working,
        state: "installed",
        baseRegistrations: [...registrations.values()],
        steps: [
          ...working.steps,
          { step: "commit", status: "done", at: now() },
        ],
        history: [
          ...working.history,
          {
            action: doneAction,
            at: now(),
            by: actor.actorId,
            result: "installed",
          },
        ],
      };
      await save(working, { replaceInPlace });
      return { ok: true, record: working };
    } catch (error) {
      const mapped = mapStepError(error, currentStep);
      working = {
        ...working,
        state: "install_failed",
        baseRegistrations: [...registrations.values()],
        steps: [
          ...working.steps,
          {
            step: mapped.step,
            status: "failed",
            at: now(),
            error: mapped.message,
          },
        ],
        history: [
          ...working.history,
          {
            action: failAction,
            at: now(),
            by: actor.actorId,
            result: mapped.code,
          },
        ],
      };
      await save(working, { replaceInPlace });
      return failure(mapped.code, mapped.step, working);
    }
  };

  const install = (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> =>
    serialize(async () => {
      const record = recordOf(packageId, packageVersion);
      const state = record?.state ?? "available";
      if (state !== "available" && state !== "install_failed") {
        return failure("invalid_state", "precheck", record ?? null);
      }
      return runGated(
        "precheck",
        () => installWindow(packageId, actor, false, packageVersion),
        () => recordOf(packageId, packageVersion) ?? null
      );
    });

  const upgrade = (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> =>
    serialize(async () => {
      const record = recordOf(packageId, packageVersion);
      const state = record?.state ?? "available";
      if (
        state !== "available" &&
        state !== "install_failed" &&
        state !== "installed"
      ) {
        return failure("invalid_state", "precheck", record ?? null);
      }
      return runGated(
        "precheck",
        () => installWindow(packageId, actor, true, packageVersion),
        () => recordOf(packageId, packageVersion) ?? null
      );
    });

  const uninstallWindow = async (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> => {
    const record = recordOf(packageId, packageVersion);
    if (record === undefined) {
      return failure("not_found", "disable_releases", null);
    }
    if (record.state !== "installed" && record.state !== "uninstall_failed") {
      return failure("invalid_state", "disable_releases", record);
    }
    const inUse = await checkInUse(
      packageId,
      record.packageVersion,
      "disable_releases",
      record,
      true
    );
    if (inUse !== undefined) {
      return inUse;
    }
    const inUseUnchecked = options.isPackageInUse === undefined;
    let working: PackageRecord = {
      ...record,
      state: "uninstalling",
      history: [
        ...record.history,
        {
          action: "uninstall_started",
          at: now(),
          by: actor.actorId,
          result: "uninstalling",
        },
        ...(inUseUnchecked
          ? [
              {
                action: "in_use_check",
                at: now(),
                by: actor.actorId,
                result: "unavailable",
              },
            ]
          : []),
      ],
    };
    await save(working);
    const registrations = new Map<string, PackageBaseRegistrationRecord>();
    for (const registration of record.baseRegistrations) {
      registrations.set(skillKey(registration.skillRef), registration);
    }
    try {
      const context = contextFor(
        record.baseRegistrations[0]?.skillRef.namespace ?? "composition",
        ["registry.read", "registry.lifecycle"]
      );
      for (const registration of record.baseRegistrations) {
        const refKey = skillKey(registration.skillRef);
        const view = await readExact(registration.skillRef);
        if (view === null) {
          throw new SagaFailure(
            "registry_unavailable",
            "disable_releases",
            `base registration for ${registration.skillRef.skillId} is missing`
          );
        }
        if (
          isSkillRefReferencedByOtherSlot(
            refKey,
            record.packageId,
            record.packageVersion
          )
        ) {
          // Keep shared base skill releases active for sibling adapter versions.
          const current =
            view.releases[0]?.status ??
            view.baseRegistration?.status ??
            "active";
          registrations.set(
            refKey,
            registrationRecord(
              registration.skillRef,
              registration.registrationId,
              current
            )
          );
          continue;
        }
        const active = view.releases.filter(
          (release) =>
            release.status === "active" || release.status === "deprecated"
        );
        if (active.length === 0) {
          const current = view.releases[0]?.status ?? view.baseRegistration?.status ?? "registered";
          registrations.set(
            refKey,
            registrationRecord(
              registration.skillRef,
              registration.registrationId,
              current
            )
          );
          continue;
        }
        await registry.disable(
          {
            ref: registration.skillRef,
            reason: "package_uninstalled",
            mutationId: mutationId(
              packageId,
              record.packageVersion,
              "disable",
              registration.skillRef.skillId,
              stepAttempt(working, "disable_releases")
            ),
            expectedRevision: view.aggregateRevision,
          },
          context
        );
        registrations.set(
          refKey,
          registrationRecord(
            registration.skillRef,
            registration.registrationId,
            "disabled"
          )
        );
      }
      working = {
        ...working,
        state: "available",
        baseRegistrations: [...registrations.values()],
        steps: [
          ...working.steps,
          { step: "disable_releases", status: "done", at: now() },
        ],
        history: [
          ...working.history,
          {
            action: "uninstall",
            at: now(),
            by: actor.actorId,
            result: "available",
          },
        ],
      };
      const snapshot = stateStore.read();
      let defaultUpdate: string | null | undefined;
      if (snapshot.defaultVersions?.[packageId] === record.packageVersion) {
        const remainingEnabled = packageRecordsFor(packageId).filter(
          (other) =>
            other.packageVersion !== record.packageVersion &&
            other.state === "enabled"
        );
        defaultUpdate =
          remainingEnabled.length > 0
            ? remainingEnabled[remainingEnabled.length - 1]!.packageVersion
            : null;
      }
      await save(
        working,
        defaultUpdate === undefined ? undefined : { defaultVersion: defaultUpdate }
      );
      return { ok: true, record: working };
    } catch (error) {
      const mapped = mapStepError(error, "disable_releases");
      working = {
        ...working,
        state: "uninstall_failed",
        baseRegistrations: [...registrations.values()],
        steps: [
          ...working.steps,
          {
            step: mapped.step,
            status: "failed",
            at: now(),
            error: mapped.message,
          },
        ],
        history: [
          ...working.history,
          {
            action: "uninstall_failed",
            at: now(),
            by: actor.actorId,
            result: mapped.code,
          },
        ],
      };
      await save(working);
      return failure(mapped.code, mapped.step, working);
    }
  };

  const uninstall = (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> =>
    serialize(() =>
      runGated(
        "disable_releases",
        () => uninstallWindow(packageId, actor, packageVersion),
        () => recordOf(packageId, packageVersion) ?? null
      )
    );

  const enable = (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> =>
    serialize(async () => {
      const record = recordOf(packageId, packageVersion);
      if (record === undefined) {
        return failure("not_found", undefined, null);
      }
      if (record.state !== "installed") {
        return failure("invalid_state", undefined, record);
      }
      const entry = catalog.get(packageId, record.packageVersion) ?? catalog.get(packageId);
      if (entry === undefined) {
        return failure("not_found", undefined, record);
      }
      if (!catalogMatchesRecord(entry, record)) {
        return failure("digest_mismatch", undefined, record);
      }
      return runGated(
        undefined,
        async () => {
          const next: PackageRecord = {
            ...record,
            state: "enabled",
            allowlist: {
              approvedAt: now(),
              approvedBy: actor.actorId,
              digest: entry.moduleDigest,
            },
            history: [
              ...record.history,
              {
                action: "enable",
                at: now(),
                by: actor.actorId,
                result: "enabled",
              },
            ],
          };
          await save(next);
          return { ok: true as const, record: next };
        },
        () => record
      );
    });

  const disable = (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> =>
    serialize(async () => {
      const record = recordOf(packageId, packageVersion);
      if (record === undefined) {
        return failure("not_found", undefined, null);
      }
      if (record.state !== "enabled") {
        return failure("invalid_state", undefined, record);
      }
      const inUse = await checkInUse(
        packageId,
        record.packageVersion,
        undefined,
        record
      );
      if (inUse !== undefined) {
        return inUse;
      }
      const inUseUnchecked = options.isPackageInUse === undefined;
      return runGated(
        undefined,
        async () => {
          const { allowlist: _removed, ...rest } = record;
          const next: PackageRecord = {
            ...rest,
            state: "installed",
            history: [
              ...record.history,
              {
                action: "disable",
                at: now(),
                by: actor.actorId,
                result: "installed",
              },
              ...(inUseUnchecked
                ? [
                    {
                      action: "in_use_check",
                      at: now(),
                      by: actor.actorId,
                      result: "unavailable",
                    },
                  ]
                : []),
            ],
          };
          const snapshot = stateStore.read();
          let defaultUpdate: string | null | undefined;
          if (snapshot.defaultVersions?.[packageId] === record.packageVersion) {
            const remainingEnabled = packageRecordsFor(packageId).filter(
              (other) =>
                other.packageVersion !== record.packageVersion &&
                other.state === "enabled"
            );
            defaultUpdate =
              remainingEnabled.length > 0
                ? remainingEnabled[remainingEnabled.length - 1]!.packageVersion
                : null;
          }
          await save(
            next,
            defaultUpdate === undefined ? undefined : { defaultVersion: defaultUpdate }
          );
          return { ok: true as const, record: next };
        },
        () => record
      );
    });

  const isFailedUpgrade = (record: PackageRecord): boolean => {
    for (let index = record.history.length - 1; index >= 0; index -= 1) {
      const action = record.history[index]!.action;
      if (action === "upgrade_started" || action === "upgrade_failed") {
        return true;
      }
      if (action === "install_started" || action === "install_failed") {
        return false;
      }
    }
    return false;
  };

  const retry = (
    packageId: string,
    actor: OperatorRef,
    packageVersion?: string
  ): Promise<LifecycleResult> => {
    const record = recordOf(packageId, packageVersion);
    if (record === undefined) {
      return Promise.resolve(failure("not_found", undefined, null));
    }
    if (record.state === "install_failed") {
      return isFailedUpgrade(record)
        ? upgrade(packageId, actor, packageVersion)
        : install(packageId, actor, packageVersion);
    }
    if (record.state === "uninstall_failed") {
      return uninstall(packageId, actor, packageVersion);
    }
    return Promise.resolve(failure("invalid_state", undefined, record));
  };

  const setDefaultVersion = (
    packageId: string,
    packageVersion: string,
    actor: OperatorRef
  ): Promise<LifecycleResult> =>
    serialize(async () => {
      const record = recordOf(packageId, packageVersion);
      if (record === undefined) {
        return failure("not_found", undefined, null);
      }
      if (record.state !== "enabled") {
        return failure("invalid_state", undefined, record);
      }
      const next: PackageRecord = {
        ...record,
        history: [
          ...record.history,
          {
            action: "set_default_version",
            at: now(),
            by: actor.actorId,
            result: packageVersion,
          },
        ],
      };
      await save(next, { defaultVersion: packageVersion });
      return { ok: true as const, record: next };
    });

  const deriveNamespaces = (record: PackageRecord): readonly string[] => [
    ...new Set(record.baseRegistrations.map((entry) => entry.skillRef.namespace)),
  ];

  const affectedDerivedSkills = async (
    record: PackageRecord | undefined
  ): Promise<number | null> => {
    if (record === undefined || record.baseRegistrations.length === 0) {
      return 0;
    }
    const namespaces = deriveNamespaces(record);
    const baseKeys = new Set(
      record.baseRegistrations.map((entry) => skillKey(entry.skillRef))
    );
    try {
      const summaries = await registry.listAuthorized(
        { namespaces, includeCandidates: false },
        {
          ...readerContext(namespaces[0] ?? "composition"),
          readableNamespaces: namespaces,
        }
      );
      let count = 0;
      for (const summary of summaries) {
        if (summary.kind !== "derived") {
          continue;
        }
        const view = await readExact({
          namespace: summary.namespace,
          skillId: summary.skillId,
          version: summary.version,
          contentHash: summary.contentHash,
        });
        if (
          view !== null &&
          view.definition.kind === "derived" &&
          view.definition.dependencyRefs.some((ref) =>
            baseKeys.has(skillKey(ref))
          )
        ) {
          count += 1;
        }
      }
      return count;
    } catch {
      // The Registry read failed; the count is unknown, not zero.
      return null;
    }
  };

  return {
    async listCatalog(): Promise<readonly CatalogEntry[]> {
      return catalog.list().map((entry) => {
        const versionsForPkg = catalog.listVersions(entry.packageId);
        const record =
          recordOf(entry.packageId, entry.packageVersion) ??
          (versionsForPkg.length === 1 ? recordOf(entry.packageId) : undefined);
        return toCatalogEntry(entry, record, {
          isDefault: resolveDefaultVersion(entry.packageId) === entry.packageVersion,
        });
      });
    },

    async inspect(packageId, packageVersion): Promise<PackageDetail> {
      const record = recordOf(packageId, packageVersion);
      const entry = catalog.get(packageId, packageVersion);
      const plan = await planFor(packageId, record, packageVersion);
      const registrations: PackageRegistrationDetail[] = [];
      for (const registration of record?.baseRegistrations ?? []) {
        const view = await readExact(registration.skillRef);
        registrations.push({
          ref: registration.skillRef,
          registrationId: registration.registrationId,
          recordedReleaseStatus: registration.releaseStatus,
          currentReleaseStatus:
            view?.releases[0]?.status ??
            view?.baseRegistration?.status ??
            "missing",
        });
      }
      return {
        packageId,
        record: record ?? null,
        catalog:
          entry === undefined
            ? null
            : toCatalogEntry(entry, record, {
                isDefault:
                  resolveDefaultVersion(entry.packageId) === entry.packageVersion,
              }),
        plan,
        registrations,
        affectedDerivedSkills: await affectedDerivedSkills(record),
      };
    },

    plan(packageId, packageVersion) {
      return planFor(packageId, recordOf(packageId, packageVersion), packageVersion);
    },

    install,
    enable,
    disable,
    uninstall,
    upgrade,
    retry,
    setDefaultVersion,
    getDefaultVersion(packageId) {
      return resolveDefaultVersion(packageId);
    },

    async resolveActivation(input): Promise<ActivationOutcome> {
      const exactRecord = recordOf(input.packageId, input.packageVersion);
      const recordsForPkg = packageRecordsFor(input.packageId);
      const record =
        exactRecord ??
        (recordsForPkg.length === 1 ? recordsForPkg[0] : undefined);
      if (record === undefined) {
        return {
          ok: false,
          code: "not_found",
          reason: `package "${input.packageId}@${input.packageVersion}" is not installed`,
        };
      }
      if (record.state !== "enabled") {
        return {
          ok: false,
          code: "invalid_state",
          reason: `package "${input.packageId}" is ${record.state}, not enabled`,
        };
      }
      if (
        input.packageVersion !== record.packageVersion ||
        input.adapterId !== record.adapterId ||
        input.runtimeVersion !== record.runtimeVersion
      ) {
        return {
          ok: false,
          code: "digest_mismatch",
          reason: "the requested package identity does not match the enabled record",
        };
      }
      if (
        record.allowlist === undefined ||
        record.allowlist.digest !== record.moduleDigest
      ) {
        return {
          ok: false,
          code: "allowlist_denied",
          reason: "the enabled record has no matching operator approval",
        };
      }
      const entry =
        catalog.get(input.packageId, input.packageVersion) ??
        catalog.get(input.packageId);
      if (entry === undefined) {
        return {
          ok: false,
          code: "not_found",
          reason: `package "${input.packageId}" is not in the adapter catalog`,
        };
      }
      if (!catalogMatchesRecord(entry, record)) {
        return {
          ok: false,
          code: "digest_mismatch",
          reason: "the catalog entry changed after the package was approved",
        };
      }
      return {
        ok: true,
        activation: {
          packageId: input.packageId,
          allowedNamespaces: [entry.manifest.skillNamespace],
          knowledgeDomains: record.knowledgeDomains,
        },
      };
    },
  };
}

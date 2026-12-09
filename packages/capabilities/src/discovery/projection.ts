/**
 * Rebuildable catalog projection over the L6.1 Registry public API.
 *
 * The projection is never persisted and never becomes a second source of
 * truth. It re-reads authorized summaries and hydrates each exact SkillRef on
 * demand with bounded concurrency. Lifecycle and permission state therefore
 * reflect the current Registry snapshot rather than a stale cache.
 */

import {
  matchGameVersion,
} from "@ludensagent/capabilities/contracts";
import type {
  GameVersion,
  GameVersionMatch,
  SkillKind,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import {
  mapRegistryError,
  SkillDiscoveryError,
} from "@ludensagent/capabilities/discovery/errors";
import type {
  SkillDiscoveryCandidate,
  SkillDiscoveryDocument,
  SkillDiscoveryExecution,
  SkillDiscoveryImplementationBinding,
  SkillDiscoveryIssue,
  SkillDiscoveryItem,
  SkillDiscoveryOwner,
  SkillDiscoveryRelease,
} from "@ludensagent/capabilities/discovery/types";
import { parseDerivedArtifact } from "@ludensagent/capabilities/js/parser";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import { RegistryError } from "@ludensagent/capabilities/registry/errors";
import {
  deepFreeze,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import type {
  CandidateView,
  ExactSkillView,
  RegistryContext,
  RegistrySkillSummary,
  SkillDefinition,
  SkillRegistry,
} from "@ludensagent/capabilities/registry";

type BaseRegistration = NonNullable<ExactSkillView["baseRegistration"]>;
type SkillRelease = ExactSkillView["releases"][number];

const DOCUMENT_PREFIX = "skill.";
const MAX_ISSUES = 16;
const MAX_ISSUE_MESSAGE = 300;
const TRUNCATION_MARKER = "\n[truncated]";
const MAX_DEPENDENCY_DEPTH = 16;
const MAX_DEPENDENCY_NODES = 64;

type CandidateValidationStatus = SkillDiscoveryItem["candidateValidationStatus"];
type VersionRequirement = SkillDefinition["gameVersionRequirement"];
type CatalogDependency = {
  readonly definition: SkillDefinition;
  readonly implementation?: SkillDiscoveryImplementationBinding;
};

interface DependencyClosure {
  readonly requirements: readonly VersionRequirement[];
  readonly implementations: readonly SkillDiscoveryImplementationBinding[];
}

export interface CatalogBuildOptions {
  readonly namespaces: readonly string[] | undefined;
  readonly kind: SkillKind | undefined;
  readonly includeCandidates: boolean;
  readonly includeInactive: boolean;
  readonly maxCatalogEntries: number;
  readonly maxHydrationConcurrency: number;
}

export interface HydratedCatalogEntry {
  readonly ref: SkillRef;
  readonly kind: SkillKind;
  readonly definition: SkillDefinition;
  readonly baseRegistration: BaseRegistration | null;
  readonly release: SkillRelease | null;
  readonly defaultReleaseId: string | null;
  readonly candidate: CandidateView | null;
  readonly candidateValidationStatus?: CandidateValidationStatus;
  readonly dependencyClosure?: DependencyClosure;
}

export interface CatalogBuildResult {
  readonly entries: readonly HydratedCatalogEntry[];
  readonly issues: readonly SkillDiscoveryIssue[];
}

export function discoveryIssue(
  code: SkillDiscoveryIssue["code"],
  message: string,
  options: {
    readonly retryable?: boolean;
    readonly ref?: SkillRef;
  } = {},
): SkillDiscoveryIssue {
  const bounded =
    message.length <= MAX_ISSUE_MESSAGE
      ? message
      : `${message.slice(0, MAX_ISSUE_MESSAGE - 3)}...`;
  return {
    code,
    retryable: options.retryable ?? false,
    message: bounded,
    ...(options.ref === undefined ? {} : { ref: options.ref }),
  };
}

export function boundIssues(
  issues: readonly SkillDiscoveryIssue[],
): SkillDiscoveryIssue[] {
  return issues.slice(0, MAX_ISSUES);
}

function summaryRef(summary: RegistrySkillSummary): SkillRef {
  return deepFreeze({
    namespace: summary.namespace,
    skillId: summary.skillId,
    version: summary.version,
    contentHash: summary.contentHash,
  });
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const index = next;
        next += 1;
        if (index >= items.length) {
          return;
        }
        results[index] = await run(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

function isNotFound(error: unknown): boolean {
  return error instanceof RegistryError && error.code === "not_found";
}

function issueForHydrationFailure(
  error: unknown,
  ref: SkillRef,
): SkillDiscoveryIssue {
  const mapped = mapRegistryError(error);
  if (mapped.code === "not_found") {
    return discoveryIssue(
      "record_changed_during_read",
      "the authorized catalog summary is no longer readable as the same exact Skill",
      { ref },
    );
  }
  return discoveryIssue("read_unavailable", mapped.message, {
    retryable: mapped.detail.retryable === true,
    ref,
  });
}

function matchesKind(
  definition: SkillDefinition,
  kind: SkillKind | undefined,
): boolean {
  return kind === undefined || definition.kind === kind;
}

function defaultVisible(entry: {
  readonly baseRegistration: BaseRegistration | null;
  readonly release: SkillRelease | null;
  readonly candidate: CandidateView | null;
}): boolean {
  const releaseVisible = entry.release?.status === "active";
  const baseVisible =
    entry.release === null &&
    entry.baseRegistration !== null &&
    entry.baseRegistration.status === "registered";
  const candidateVisible =
    entry.candidate !== null && entry.candidate.status === "open";
  return releaseVisible || baseVisible || candidateVisible;
}

function anyVisible(entry: {
  readonly baseRegistration: BaseRegistration | null;
  readonly release: SkillRelease | null;
  readonly candidate: CandidateView | null;
}): boolean {
  return (
    entry.baseRegistration !== null ||
    entry.release !== null ||
    entry.candidate !== null
  );
}

async function hydrateSummary(
  registry: SkillRegistry,
  context: RegistryContext,
  summary: RegistrySkillSummary,
  options: CatalogBuildOptions,
  views: Map<string, ExactSkillView>,
): Promise<
  | {
      readonly kind: "ok";
      readonly entry: HydratedCatalogEntry;
      readonly issue?: SkillDiscoveryIssue;
    }
  | { readonly kind: "issue"; readonly issue: SkillDiscoveryIssue }
  | { readonly kind: "hidden" }
> {
  const ref = summaryRef(summary);
  const key = skillRefKey(ref);
  let view: ExactSkillView;
  try {
    view = await registry.getExact(ref, context);
  } catch (error) {
    return {
      kind: "issue",
      issue: issueForHydrationFailure(error, ref),
    };
  }

  if (skillRefKey(view.definition) !== key) {
    return {
      kind: "issue",
      issue: discoveryIssue(
        "record_changed_during_read",
        "exact read returned a different Skill identity than the catalog summary",
        { ref },
      ),
    };
  }
  views.set(key, view);

  if (!matchesKind(view.definition, options.kind)) {
    return { kind: "hidden" };
  }

  const release = view.releases[0] ?? null;
  let candidate: CandidateView | null = null;
  let candidateIssue: SkillDiscoveryIssue | undefined;

  if (options.includeCandidates && summary.candidateRevision !== undefined) {
    try {
      const found = await registry.getCandidate(
        summary.namespace,
        summary.skillId,
        summary.candidateRevision,
        context,
      );
      if (
        skillRefKey(found.candidate.ref) !== key ||
        found.candidate.candidateRevision !== summary.candidateRevision
      ) {
        candidateIssue = discoveryIssue(
          "record_changed_during_read",
          "candidate read returned a different revision or identity",
          { ref },
        );
      } else {
        candidate = found;
      }
    } catch (error) {
      candidateIssue = isNotFound(error)
        ? discoveryIssue(
            "record_changed_during_read",
            "an authorized candidate summary disappeared before its exact read",
            { ref },
          )
        : issueForHydrationFailure(error, ref);
    }
  }

  const visible = options.includeInactive
    ? anyVisible({ baseRegistration: view.baseRegistration, release, candidate })
    : defaultVisible({ baseRegistration: view.baseRegistration, release, candidate });

  if (!visible) {
    return candidateIssue === undefined
      ? { kind: "hidden" }
      : { kind: "issue", issue: candidateIssue };
  }

  return {
    kind: "ok",
    entry: {
      ref,
      kind: view.definition.kind,
      definition: view.definition,
      baseRegistration: view.baseRegistration,
      release,
      defaultReleaseId: view.defaultReleaseId,
      candidate,
    },
    ...(candidateIssue === undefined ? {} : { issue: candidateIssue }),
  };
}

async function readDependencyClosure(
  entry: HydratedCatalogEntry,
  readDependency: (ref: SkillRef, key: string) => Promise<CatalogDependency | null>,
): Promise<DependencyClosure | undefined> {
  const ancestors = new Set([skillRefKey(entry.ref)]);
  const subtreeDepths = new Map<string, number>();
  const requirements: VersionRequirement[] = [];
  const implementations = new Map<string, SkillDiscoveryImplementationBinding>();

  async function visit(ref: SkillRef, depth: number): Promise<number | undefined> {
    const key = skillRefKey(ref);
    if (depth > MAX_DEPENDENCY_DEPTH || ancestors.has(key)) {
      return undefined;
    }
    const knownDepth = subtreeDepths.get(key);
    if (knownDepth !== undefined) {
      // A shared subtree can be reached later through a longer path.
      return depth + knownDepth <= MAX_DEPENDENCY_DEPTH ? knownDepth : undefined;
    }
    if (requirements.length >= MAX_DEPENDENCY_NODES) {
      return undefined;
    }
    const dependency = await readDependency(ref, key);
    if (dependency === null) {
      return undefined;
    }
    requirements.push(dependency.definition.gameVersionRequirement);
    const implementation = dependency.implementation;
    if (implementation !== undefined) {
      const { bindingKey, implementationId, implementationVersion } = implementation;
      implementations.set(
        `${bindingKey}\0${implementationId}\0${implementationVersion}`,
        { bindingKey, implementationId, implementationVersion },
      );
    }

    ancestors.add(key);
    let subtreeDepth = 0;
    for (const child of dependency.definition.dependencyRefs) {
      const childDepth = await visit(child, depth + 1);
      if (childDepth === undefined) {
        return undefined;
      }
      subtreeDepth = Math.max(subtreeDepth, childDepth + 1);
    }
    ancestors.delete(key);
    subtreeDepths.set(key, subtreeDepth);
    return subtreeDepth;
  }

  for (const ref of entry.definition.dependencyRefs) {
    if (await visit(ref, 1) === undefined) {
      return undefined;
    }
  }
  return {
    requirements,
    implementations: deepFreeze([...implementations.values()]),
  };
}

function createCatalogFactHydrator(
  registry: SkillRegistry,
  context: RegistryContext,
  views: ReadonlyMap<string, ExactSkillView>,
  entries: readonly HydratedCatalogEntry[],
) {
  const catalogEntries = new Map(entries.map((entry) => [skillRefKey(entry.ref), entry]));
  const validations = new Map<string, Promise<CandidateValidationStatus>>();
  const candidateSummaries = new Map<string, Promise<readonly RegistrySkillSummary[]>>();
  const dependencyReads = new Map<string, Promise<CatalogDependency | null>>();

  async function readValidationStatus(
    candidate: CandidateView | null,
  ): Promise<CandidateValidationStatus> {
    if (candidate === null) {
      return undefined;
    }
    const recordId = candidate.validationRecordIds.at(-1);
    if (recordId === undefined) {
      return "none";
    }
    let status = validations.get(recordId);
    if (status === undefined) {
      status = registry.getEvidenceRecord(recordId, context).then(
        (record) =>
          record !== null && "validationId" in record ? record.status : undefined,
        () => undefined,
      );
      validations.set(recordId, status);
    }
    return status;
  }

  async function readDependency(
    ref: SkillRef,
    key: string,
  ): Promise<CatalogDependency | null> {
    const view = views.get(key) ?? (await registry.getExact(ref, context));
    const { definition, baseRegistration, releases } = view;
    if (skillRefKey(definition) !== key) {
      return null;
    }
    const active = releases.some((release) => release.status === "active");
    if (definition.kind === "base") {
      return baseRegistration?.status === "registered" && (releases.length === 0 || active)
        ? { definition, implementation: baseRegistration.implementation }
        : null;
    }
    if (active) {
      return { definition };
    }

    let candidate = catalogEntries.get(key)?.candidate ?? null;
    if (candidate === null) {
      let summaries = candidateSummaries.get(ref.namespace);
      if (summaries === undefined) {
        summaries = registry.listAuthorized({
          namespaces: [ref.namespace],
          includeCandidates: true,
        }, context);
        candidateSummaries.set(ref.namespace, summaries);
      }
      const summary = (await summaries).find((summary) => skillRefKey(summary) === key);
      if (summary?.candidateRevision === undefined) {
        return null;
      }
      candidate = await registry.getCandidate(
        ref.namespace,
        ref.skillId,
        summary.candidateRevision,
        context,
      );
      if (
        skillRefKey(candidate.candidate.ref) !== key ||
        candidate.candidate.candidateRevision !== summary.candidateRevision
      ) {
        return null;
      }
    }
    return candidate.status === "open" && await readValidationStatus(candidate) === "passed"
      ? { definition }
      : null;
  }

  function readCachedDependency(ref: SkillRef, key: string) {
    let read = dependencyReads.get(key);
    if (read === undefined) {
      read = readDependency(ref, key).catch(() => null);
      dependencyReads.set(key, read);
    }
    return read;
  }

  return async (entry: HydratedCatalogEntry): Promise<HydratedCatalogEntry> => {
    const candidateValidationStatus = await readValidationStatus(entry.candidate);
    const dependencyClosure =
      entry.kind === "derived" &&
      (entry.release?.status === "active" ||
        (entry.candidate?.status === "open" && candidateValidationStatus === "passed"))
        ? await readDependencyClosure(entry, readCachedDependency)
        : undefined;
    return { ...entry, candidateValidationStatus, dependencyClosure };
  };
}

/**
 * Build the visible catalog for one query scope. Returns only visible entries;
 * issues explain anything that could not be read. The caller must treat a
 * non-empty issue list as `partial` and must not claim a complete snapshot.
 */
export async function buildCatalog(
  registry: SkillRegistry,
  context: RegistryContext,
  options: CatalogBuildOptions,
): Promise<CatalogBuildResult> {
  let beforeRevision: number;
  let summaries: readonly RegistrySkillSummary[];
  try {
    beforeRevision = await registry.getCatalogRevision(context);
    summaries = await registry.listAuthorized(
      {
        ...(options.namespaces === undefined
          ? {}
          : { namespaces: options.namespaces }),
        includeCandidates: options.includeCandidates,
      },
      context,
    );
  } catch (error) {
    throw mapRegistryError(error);
  }

  if (summaries.length > options.maxCatalogEntries) {
    throw new SkillDiscoveryError(
      "catalog_limit_exceeded",
      `authorized catalog contains ${summaries.length} entries, exceeding the bounded limit of ${options.maxCatalogEntries}`,
      { retryable: false },
    );
  }

  const views = new Map<string, ExactSkillView>();
  const hydrated = await mapConcurrent(
    summaries,
    options.maxHydrationConcurrency,
    (summary) => hydrateSummary(registry, context, summary, options, views),
  );

  const entries: HydratedCatalogEntry[] = [];
  const issues: SkillDiscoveryIssue[] = [];
  let readFailure = false;
  for (const result of hydrated) {
    if (result.kind === "ok") {
      entries.push(result.entry);
      if (result.issue !== undefined) {
        issues.push(result.issue);
      }
    } else if (result.kind === "issue") {
      readFailure = true;
      issues.push(result.issue);
    }
  }

  const withFacts = await mapConcurrent(
    entries,
    options.maxHydrationConcurrency,
    createCatalogFactHydrator(registry, context, views, entries),
  );
  let afterRevision: number;
  try {
    afterRevision = await registry.getCatalogRevision(context);
  } catch (error) {
    throw mapRegistryError(error);
  }
  if (beforeRevision !== afterRevision) {
    // Keep the coherence signal even when the bounded issue list is full.
    issues.unshift(
      discoveryIssue(
        "catalog_changed",
        "the authorized catalog changed while the page was being projected",
        { retryable: true },
      ),
    );
  }

  if (entries.length === 0 && readFailure) {
    throw new SkillDiscoveryError(
      "read_unavailable",
      "no authorized catalog entry could be read",
      { retryable: true },
    );
  }

  return { entries: withFacts, issues };
}

/**
 * Hydrate one exact ref for a read. Candidate facts are requested with
 * `includeCandidates`; the Registry still enforces who may see them.
 */
export async function readCatalogEntry(
  registry: SkillRegistry,
  context: RegistryContext,
  ref: SkillRef,
): Promise<HydratedCatalogEntry | null> {
  const exactRef = validateSkillRef(ref);
  let view: ExactSkillView;
  try {
    view = await registry.getExact(exactRef, context);
  } catch (error) {
    const mapped = mapRegistryError(error);
    if (mapped.code === "not_found") {
      return null;
    }
    throw mapped;
  }

  if (skillRefKey(view.definition) !== skillRefKey(exactRef)) {
    throw new SkillDiscoveryError(
      "record_changed_during_read",
      "exact read returned a different Skill identity than the request",
      { objectType: "definition", objectId: skillRefKey(exactRef) },
    );
  }

  const release = view.releases[0] ?? null;
  let candidate: CandidateView | null = null;

  let summaries: readonly RegistrySkillSummary[];
  try {
    summaries = await registry.listAuthorized(
      {
        namespaces: [exactRef.namespace],
        includeCandidates: true,
      },
      context,
    );
  } catch (error) {
    throw mapRegistryError(error);
  }
  const summary = summaries.find(
    (entry) =>
      skillRefKey(summaryRef(entry)) === skillRefKey(exactRef) &&
      entry.candidateRevision !== undefined,
  );
  if (summary?.candidateRevision !== undefined) {
    let found: CandidateView;
    try {
      found = await registry.getCandidate(
        summary.namespace,
        summary.skillId,
        summary.candidateRevision,
        context,
      );
    } catch (error) {
      throw isNotFound(error)
        ? new SkillDiscoveryError(
            "record_changed_during_read",
            "an authorized candidate summary disappeared before its exact read",
            { objectType: "candidate", objectId: exactRef.skillId },
          )
        : mapRegistryError(error);
    }
    if (
      skillRefKey(found.candidate.ref) !== skillRefKey(exactRef) ||
      found.candidate.candidateRevision !== summary.candidateRevision
    ) {
      throw new SkillDiscoveryError(
        "record_changed_during_read",
        "candidate read returned a different revision or identity",
        { objectType: "candidate", objectId: exactRef.skillId },
      );
    }
    candidate = found;
  }

  const hydrateFacts = createCatalogFactHydrator(registry, context, new Map(), []);
  return hydrateFacts({
    ref: exactRef,
    kind: view.definition.kind,
    definition: view.definition,
    baseRegistration: view.baseRegistration,
    release,
    defaultReleaseId: view.defaultReleaseId,
    candidate,
  });
}

export function encodeSkillDocumentId(ref: SkillRef): string {
  const payload = JSON.stringify([
    ref.namespace,
    ref.skillId,
    ref.version,
    ref.contentHash,
  ]);
  return `${DOCUMENT_PREFIX}${Buffer.from(payload, "utf8").toString(
    "base64url",
  )}`;
}

/**
 * Decode a provider-local document id back to the exact SkillRef. Returns null
 * for anything that is not a valid Skill identity, so a namespaced P7
 * identity or arbitrary string is never mistaken for a SkillRef.
 */
export function decodeSkillDocumentId(value: string): SkillRef | null {
  if (!value.startsWith(DOCUMENT_PREFIX)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(DOCUMENT_PREFIX.length), "base64url").toString(
        "utf8",
      ),
    );
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 4 ||
    !parsed.every((item) => typeof item === "string")
  ) {
    return null;
  }
  const [namespace, skillId, version, contentHash] = parsed as string[];
  try {
    return validateSkillRef(
      { namespace, skillId, version, contentHash },
      "documentId",
    );
  } catch {
    return null;
  }
}

function ownerOf(entry: HydratedCatalogEntry): SkillDiscoveryOwner {
  const registration = entry.baseRegistration;
  return {
    registration:
      registration === null
        ? null
        : {
            registrationId: registration.registrationId,
            providerId: registration.providerId,
            providerRegistrationRevision:
              registration.providerRegistrationRevision,
            registeredBy: registration.registeredBy,
            source: registration.source,
            status: registration.status,
            implementation: {
              implementationId: registration.implementation.implementationId,
              implementationVersion:
                registration.implementation.implementationVersion,
              bindingKey: registration.implementation.bindingKey,
            },
          },
    candidateOwnerId: entry.candidate?.candidate.createdBy ?? null,
    candidateSource: entry.candidate?.candidate.source ?? null,
  };
}

function releaseOf(
  entry: HydratedCatalogEntry,
): SkillDiscoveryRelease | null {
  const release = entry.release;
  if (release === null) {
    return null;
  }
  return {
    releaseId: release.releaseId,
    status: release.status,
    releaseRevision: release.releaseRevision,
    publishedAt: release.publishedAt,
    publishedBy: release.publishedBy,
    isDefault: entry.defaultReleaseId === release.releaseId,
    validationRecordIds: release.validationRecordIds,
    trialRecordIds: release.trialRecordIds,
  };
}

function candidateOf(
  entry: HydratedCatalogEntry,
): SkillDiscoveryCandidate | null {
  const candidate = entry.candidate;
  if (candidate === null) {
    return null;
  }
  return {
    candidateRevision: candidate.candidate.candidateRevision,
    status: candidate.status,
    createdBy: candidate.candidate.createdBy,
    source: candidate.candidate.source,
    createdAt: candidate.candidate.createdAt,
  };
}

/**
 * Epoch milliseconds from the committed release/candidate record. Absent when
 * no record exists or the stored timestamp is invalid; callers must not infer
 * 1970 or gameplay time from absence.
 */
function timestampOf(entry: HydratedCatalogEntry): number | undefined {
  const text =
    entry.release?.publishedAt ?? entry.candidate?.candidate.createdAt;
  if (text === undefined) {
    return undefined;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function derivedArtifactFactsOf(entry: HydratedCatalogEntry): {
  readonly inlineInputSchema?: SkillDataSchema;
  readonly artifactFormat?: "ludens.skill-ir" | "ludens.skill-js";
  readonly hasVerify?: boolean;
} {
  if (
    entry.definition.kind !== "derived" ||
    entry.definition.execution.type !== "derived"
  ) {
    return {};
  }
  const content = entry.definition.execution.artifact.content;
  const parsed = parseDerivedArtifact(content);
  if (!parsed.ok) {
    return {};
  }
  const doc = parsed.document;
  return {
    ...(doc.inputSchema === undefined ? {} : { inlineInputSchema: doc.inputSchema }),
    artifactFormat: doc.format,
    ...(doc.format === "ludens.skill-js" ? { hasVerify: doc.verify !== undefined } : {}),
  };
}

export function toDiscoveryItem(
  entry: HydratedCatalogEntry,
  actualGameVersion: GameVersion | undefined,
): SkillDiscoveryItem {
  const createdAt = timestampOf(entry);
  const artifactFacts = derivedArtifactFactsOf(entry);
  const compatibility = matchGameVersion(
    entry.definition.gameVersionRequirement,
    actualGameVersion,
  );
  const { candidateValidationStatus, dependencyClosure } = entry;
  const requiredImplementations =
    compatibility.status === "compatible" &&
    dependencyClosure?.requirements.every(
      (requirement) =>
        matchGameVersion(requirement, actualGameVersion).status === "compatible",
    )
      ? dependencyClosure.implementations
      : undefined;
  return {
    ref: entry.ref,
    kind: entry.kind,
    gameVersionRequirement: entry.definition.gameVersionRequirement,
    compatibility,
    description: entry.definition.description,
    release: releaseOf(entry),
    candidate: candidateOf(entry),
    owner: ownerOf(entry),
    documentId: encodeSkillDocumentId(entry.ref),
    inputContract: entry.definition.inputContract,
    dependencyRefs: entry.definition.dependencyRefs,
    ...(entry.definition.lineage === null
      ? {}
      : { lineageSources: entry.definition.lineage.sources }),
    ...(candidateValidationStatus === undefined ? {} : { candidateValidationStatus }),
    ...(requiredImplementations === undefined ? {} : { requiredImplementations }),
    ...artifactFacts,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

function formatRequirement(entry: HydratedCatalogEntry): string {
  const requirement = entry.definition.gameVersionRequirement;
  return requirement.type === "exact"
    ? `exact ${requirement.scheme}:${requirement.value}`
    : `one_of ${requirement.scheme}:[${requirement.values.join(", ")}]`;
}

function formatCompatibility(compatibility: GameVersionMatch): string {
  return compatibility.status === "compatible"
    ? "compatible"
    : compatibility.status === "incompatible"
      ? `incompatible (${compatibility.reason})`
      : `unknown (${compatibility.reason})`;
}

function boundText(value: string, maxChars: number): {
  readonly text: string;
  readonly truncated: boolean;
} {
  if (value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  return {
    text:
      maxChars > TRUNCATION_MARKER.length
        ? `${value.slice(0, maxChars - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
        : value.slice(0, maxChars),
    truncated: true,
  };
}

function executionOf(
  entry: HydratedCatalogEntry,
  maxArtifactChars: number,
): SkillDiscoveryExecution {
  const execution = entry.definition.execution;
  if (execution.type === "base") {
    return { type: "base", contract: execution.contract };
  }
  const artifact = boundText(execution.artifact.content, maxArtifactChars);
  return {
    type: "derived",
    artifact: {
      id: execution.artifact.id,
      version: execution.artifact.version,
      content: artifact.text,
      contentTruncated: artifact.truncated,
    },
  };
}

export function toDiscoveryDocument(
  entry: HydratedCatalogEntry,
  actualGameVersion: GameVersion | undefined,
  limits: {
    readonly maxDocumentChars: number;
    readonly maxArtifactChars: number;
  },
): SkillDiscoveryDocument {
  const compatibility = matchGameVersion(
    entry.definition.gameVersionRequirement,
    actualGameVersion,
  );
  const release = releaseOf(entry);
  const candidate = candidateOf(entry);
  const owner = ownerOf(entry);
  const lineage =
    entry.definition.lineage === null
      ? null
      : {
          relation: entry.definition.lineage.relation,
          sources: entry.definition.lineage.sources,
        };

  const lines = [
    `Skill ${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version}`,
    `Kind: ${entry.kind}`,
    `Content hash: ${entry.ref.contentHash}`,
    `Game version requirement: ${formatRequirement(entry)}`,
    `Compatibility: ${formatCompatibility(compatibility)}`,
    release === null
      ? "Release: none"
      : `Release: ${release.releaseId} (${release.status}${release.isDefault ? ", default" : ""})`,
    candidate === null
      ? "Candidate: none visible"
      : `Candidate: revision ${candidate.candidateRevision} (${candidate.status})`,
    owner.registration === null
      ? "Registration owner: none"
      : `Registration owner: ${owner.registration.providerId} (${owner.registration.status})`,
    owner.candidateOwnerId === null
      ? "Candidate owner: none"
      : `Candidate owner: ${owner.candidateOwnerId}`,
    lineage === null
      ? "Lineage: none"
      : `Lineage: ${lineage.relation} [${lineage.sources
          .map(
            (source) =>
              `${source.namespace}/${source.skillId}@${source.version}`,
          )
          .join(", ")}]`,
    entry.definition.dependencyRefs.length === 0
      ? "Dependencies: none"
      : `Dependencies: [${entry.definition.dependencyRefs
          .map(
            (dependency) =>
              `${dependency.namespace}/${dependency.skillId}@${dependency.version}#${dependency.contentHash}`,
          )
          .join(", ")}]`,
    `Description: ${entry.definition.description}`,
  ];
  const bounded = boundText(lines.join("\n"), limits.maxDocumentChars);
  const createdAt = timestampOf(entry);
  const { inlineInputSchema } = derivedArtifactFactsOf(entry);

  return {
    ref: entry.ref,
    kind: entry.kind,
    description: entry.definition.description,
    gameVersionRequirement: entry.definition.gameVersionRequirement,
    compatibility,
    release,
    candidate,
    owner,
    lineage,
    dependencyRefs: entry.definition.dependencyRefs,
    inputContract: entry.definition.inputContract,
    ...(inlineInputSchema === undefined ? {} : { inlineInputSchema }),
    outputContract: entry.definition.outputContract,
    execution: executionOf(entry, limits.maxArtifactChars),
    evidence: {
      releaseValidationRecordIds: release?.validationRecordIds ?? [],
      releaseTrialRecordIds: release?.trialRecordIds ?? [],
      candidateValidationRecordIds:
        entry.candidate?.validationRecordIds ?? [],
      candidateTrialRecordIds: entry.candidate?.trialRecordIds ?? [],
    },
    ...(createdAt === undefined ? {} : { createdAt }),
    content: bounded.text,
    truncated: bounded.truncated,
    documentId: encodeSkillDocumentId(entry.ref),
  };
}


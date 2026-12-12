/**
 * Skill-layer wiring for one deployment.
 *
 * The Registry remains the only Skill asset store; Discovery, Validator,
 * Resolver, the P7 capability provider, and the bounded management tool are
 * composed over it. Namespace scope is explicit: an omitted scope would make
 * Discovery fail-open, so it is required here.
 */

import { isOptionalField, type ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import { describeSignature } from "@ludensagent/capabilities/validation/schema-description";
import {
  createSkillValidator,
  type SkillValidationFailureStatus,
  type SkillValidator,
} from "@ludensagent/capabilities/validation/validator";
import {
  createSkillDiscovery,
  type SkillDiscoveryItem,
  type SkillDiscoveryListInput,
} from "@ludensagent/capabilities/discovery";
import {
  createSkillLockedClosureValidator,
  createSkillResolver,
  type SkillValidationDiagnostic,
  type StaticBudgetGrant,
} from "@ludensagent/capabilities/resolution";
import { buildSkillClosure } from "@ludensagent/capabilities/resolution/dependency-graph";
import { computeStaticBudgetRequest } from "@ludensagent/capabilities/resolution/fixed-description";
import {
  RegistryError,
  type LockedClosureValidator,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import type { GameVersion, SkillRef } from "@ludensagent/capabilities/contracts";
import { resultRefFor, type ExecutionMaterialStore } from "@ludensagent/execution";
import type {
  SkillAuthorJobRecord,
  SkillAuthorJobStore,
  SkillAuthorSubagentHandle,
  SkillAuthorSubagentLimits,
} from "@ludensagent/core/skill-management";
import {
  createSkillAuthorSubagent,
  createSkillEvidenceRecorder,
  createSkillManagementTools,
  SKILL_MANAGE_TOOL_NAME,
  type SkillAuthorCatalogSummaryEntry,
  type SkillAuthorContractDetail,
} from "@ludensagent/core/skill-management";
import type { ReasoningRequest } from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import {
  createSkillCapabilityProvider,
  type TrustedExecutionBinding,
} from "@ludensagent/core/extensions";
import type { RegisteredTool } from "@ludensagent/core/tools";
import type { ToolPackageInput } from "@ludensagent/core/tool-packages";
import type { CapabilityProvider } from "@ludensagent/core/extensions";
import type { ReflexDesignSkillContract } from "@ludensagent/composition/reflex-design";

export const DERIVED_SKILL_CONTRACT_REF = Object.freeze({
  id: "ludens.core/derived",
  version: "1.0.0",
});

/**
 * Built-in generic contract for Agent-authored derived Skills.
 *
 * Accepts an extensible JSON object input and requires at least one string
 * `skill` identifier field in the output so trial evidence binds the execution
 * output to a literal declared in the derived IR document.
 */
export const BUILTIN_DERIVED_SKILL_CONTRACTS: readonly ContractDefinition[] =
  Object.freeze([
    {
      ref: DERIVED_SKILL_CONTRACT_REF,
      input: { type: "object", fields: {}, additional: true },
      output: {
        type: "object",
        fields: {
          skill: {
            type: "string",
            description:
              "Literal identifier matching the derived Skill's declared output.",
          },
        },
        additional: true,
      },
    },
  ]);

const SKILL_AUTHORING_GUIDE_DOC_ID = "skill-authoring-guide";

const SKILL_AUTHORING_GUIDE_CONTENT = [
  "# Authoring & Publishing Reusable Derived Skills (`skill__manage`)",
  "",
  "Use `skill__manage` when you choose to turn a repeated multi-step routine into a reusable, persisted derived Skill. Each call executes exactly one operation.",
  "",
  "## Lifecycle",
  "1. Use skill__author to derive, revise or merge a candidate and validate its exact revision. For direct authoring use skill__manage derive/revise followed by validate.",
  "2. Run skill__execute with the candidateRef and inputs matching its compact signature. Wait for the trial execution to finish.",
  "3. To release it, explicitly call skill__manage with op promote_after_trial and payload {executionId}. Separate record_trial and publish operations are also available.",
  "",
  "Use `ludens.skill-js` for derived Skills (computations, array filtering/sorting, branching, settling waits, and read-only verify post-checks). For event-triggered reactive reflexes, use `reflex__design` (which compiles Schema-1 Skill IR programs directly onto standing orders).",
  "Example JS artifact (substitute a discovered read-only dependency with matching contracts):",
  "api.call returns { ok: true, output } or { ok: false, error, summary }. Check ok before using output in code and verify.",
  JSON.stringify({
    format: "ludens.skill-js", schemaVersion: 1,
    inputSchema: { type: "object", fields: {} },
    outputSchema: { type: "object", fields: { ok: { type: "boolean" }, count: { type: "number" }, reason: { type: "string" } }, optional: ["count", "reason"] },
    dependencies: { read: "example.read_values" },
    code: "const r = await api.call('read', {}); if (r.ok === false) return { ok: false, reason: r.error?.message ?? r.summary }; return { ok: true, count: r.output.values.length };",
    verify: "if (!output.ok) return { ok: false, reason: output.reason }; const r = await api.call('read', {}); if (r.ok === false) return { ok: false, reason: r.error?.message ?? r.summary }; return { ok: r.output.values.length === output.count };",
  }),
  "",
  "## Parameterized Derived Skills (`inputSchema` + Schema-1 IR)",
  "- `inputContract` / `outputContract` default to `{ \"id\": \"ludens.core/derived\", \"version\": \"1.0.0\" }` when omitted.",
  "- `definition.namespace` MUST be one of this session's authorized namespaces (same namespace as base Skills returned by `capability__list`/`inspect`; omitted defaults automatically when a single namespace is active). Never invent a namespace from the `skillId` prefix.",
  "- To accept caller inputs (`source: \"input\"`) and iterate over arrays (`type: \"foreach\"` with `source: \"item\"`), declare an object `inputSchema` directly inside the IR document (or on `definition.inputSchema`). It is statically type-checked, persisted with the Skill, and exposed in `capability__list` and `resource__read(section: \"inputContract\")`.",
  "- Keep `inputSchema` minimal and ergonomic (prefer <= 4 required top-level fields; bake constant tuning knobs as IR literals and mark rarely-overridden parameters in `optional`).",
  "- Reuse, `revise`, or `merge` existing open candidates for the same task instead of creating duplicate skillIds under a different category prefix, and never derive probe/temporary dummy skills (`*_probe*`, `*_tmp`).",
  "- `gameVersionRequirement`, `dependencyRefs`, and `lineage` default automatically from the session version and IR call targets when omitted (at least one `call` node is required so `lineage` can be derived).",
  "- IMPORTANT: IR `outputs` MUST include at least one literal field (e.g. `\"skill\": { \"type\": \"literal\", \"value\": \"<skillId>\" }`) so `record_trial` records `outcome: \"observed\"` instead of `inconclusive`.",
  "",
  "## Schema-1 Skill IR Quick Reference (`format: \"ludens.skill-ir\"`, `schemaVersion: 1`)",
  "Allowed node types (strict keys; unknown fields are rejected):",
  "- `call`: `{ \"type\": \"call\", \"callId\": \"<unique>\", \"target\": \"domain.action\", \"inputs\": { \"<field>\": <Expr> } }`",
  "- `sequence`: `{ \"type\": \"sequence\", \"steps\": [ <Node>, ... ] }` (steps must be non-empty)",
  "- `if`: `{ \"type\": \"if\", \"condition\": <Cond>, \"then\": <Node>, \"else\"?: <Node>, \"unknown\"?: <Node>, \"onFalse\"?: \"continue\"|\"stop\", \"onUnknown\"?: \"continue\"|\"stop\" }`",
  "- `foreach`: `{ \"type\": \"foreach\", \"over\": <RefExpr>, \"itemAs\": \"<label>\", \"maxItems\": 1..100, \"body\": <Node> }`",
  "- `repeat`: `{ \"type\": \"repeat\", \"maxIterations\": 1..100, \"body\": <Node>, \"until\"?: <Cond> }`",
  "Allowed `<Expr>` forms:",
  "- `{ \"type\": \"literal\", \"value\": string | number | boolean | null }`",
  "- `{ \"type\": \"ref\", \"source\": \"input\" | \"item\", \"path\": [\"field\", ...] }`",
  "- `{ \"type\": \"ref\", \"source\": \"call\", \"callId\": \"<priorCallId>\", \"path\": [\"field\", ...] }` (only fields declared in the target Skill's outputContract — check `inspect` `verify.outputKeys` first; if empty, do not read call outputs in IR)",
  "- `{ \"type\": \"object\", \"fields\": { \"<k>\": <Expr> } }` | `{ \"type\": \"array\", \"items\": [ <Expr>, ... ] }` (non-empty)",
  "Allowed `<Cond>` forms:",
  "- `{ \"op\": \"compare\", \"cmp\": \"eq\"|\"neq\"|\"lt\"|\"lte\"|\"gt\"|\"gte\", \"left\": <Expr>, \"right\": <Expr> }`",
  "- `{ \"op\": \"exists\", \"value\": <RefExpr> }` | `{ \"op\": \"not\", \"value\": <Cond> }` | `{ \"op\": \"and\"|\"or\", \"values\": [<Cond>, <Cond>, ...] }`",
  "",
  "## Parameterized `foreach` `derive` Payload Example (Schema-1 IR)",
  "```json",
  "{",
  "  \"op\": \"derive\",",
  "  \"payload\": {",
  "    \"changeSummary\": \"Batch-apply one skill across a caller-supplied list of items\",",
  "    \"definition\": {",
  "      \"kind\": \"derived\",",
  "      \"namespace\": \"<your-namespace>\",",
  "      \"skillId\": \"my.batch_routine\",",
  "      \"version\": \"1.0.0\",",
  "      \"description\": \"Run domain.action once for each caller-supplied entry.\",",
  "      \"execution\": {",
  "        \"type\": \"derived\",",
  "        \"artifact\": {",
  "          \"id\": \"my.batch_routine\",",
  "          \"version\": \"1.0.0\",",
  "          \"content\": {",
  "            \"format\": \"ludens.skill-ir\",",
  "            \"schemaVersion\": 1,",
  "            \"inputSchema\": {",
  "              \"type\": \"object\",",
  "              \"fields\": {",
  "                \"entries\": {",
  "                  \"type\": \"array\",",
  "                  \"maxItems\": 16,",
  "                  \"items\": {",
  "                    \"type\": \"object\",",
  "                    \"fields\": {",
  "                      \"target\": { \"type\": \"string\" },",
  "                      \"count\": { \"type\": \"number\", \"integer\": true, \"minimum\": 1 }",
  "                    }",
  "                  }",
  "                }",
  "              }",
  "            },",
  "            \"root\": {",
  "              \"type\": \"foreach\",",
  "              \"over\": { \"type\": \"ref\", \"source\": \"input\", \"path\": [\"entries\"] },",
  "              \"itemAs\": \"entry\",",
  "              \"maxItems\": 16,",
  "              \"body\": {",
  "                \"type\": \"call\",",
  "                \"callId\": \"step_item\",",
  "                \"target\": \"domain.action\",",
  "                \"inputs\": {",
  "                  \"target\": { \"type\": \"ref\", \"source\": \"item\", \"path\": [\"target\"] },",
  "                  \"count\": { \"type\": \"ref\", \"source\": \"item\", \"path\": [\"count\"] }",
  "                }",
  "              }",
  "            },",
  "            \"outputs\": {",
  "              \"skill\": { \"type\": \"literal\", \"value\": \"my.batch_routine\" }",
  "            }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
  "```",
  "",
  "## Follow-up Ops",
  "- `validate`: `{ \"ref\": \"my.batch_routine\" }`",
  "- `revise` (fix validation/logic issues on an existing candidate): `{ \"changeSummary\": \"...\", \"definition\": { ..., \"version\": \"1.0.1\" } }` (`namespace`, `skillId`, `candidateRevision`, `mutationId`, and `expectedRevision` are auto-resolved when omitted; always bump `definition.version` and `artifact.version` on content changes to avoid `identity_conflict`).",
  "- Trial: `skill__execute({ \"skill\": \"my.batch_routine\", \"inputs\": { \"entries\": [...] } })` -> note `executionId`",
  "- `record_trial`: `{ \"ref\": \"my.batch_routine\", \"executionId\": \"exec_...\" }`",
  "- `publish`: `{ \"ref\": \"my.batch_routine\" }`",
  "- `inspect`: `{ \"ref\": \"domain.action\" }` returns exact `SkillRef` and behavior profile.",
].join("\n");

/**
 * Progressive-disclosure metadata for the stable skill bridge and management
 * tool. It documents already-registered tools; loading it authorizes nothing.
 */
export function createSkillToolPackage(): ToolPackageInput {
  return {
    manifest: {
      id: "skill-access",
      version: "1.0.0",
      title: "Skill access",
      description:
        "Discover authorized Skills, execute one exact Skill or one one-shot sequence, observe or cancel its execution, read a bounded result, and perform one Skill management operation.",
      tags: ["skill", "capability", "execution"],
      toolNames: [
        "skill__execute",
        "skill__sequence",
        "skill__status",
        "skill__cancel",
        "skill__result",
        "skill__manage",
        "skill__author",
      ],
      quickGuide:
        "skill__execute runs one discovered Skill by readable skill name from capability__list or sk_N plus inputs. Issue at most one mutating skill__execute or skill__sequence call per turn. You may issue independent read-only skill__execute calls in parallel in one turn. Active executions auto notify on completion so never poll skill__status or schedule wakeups to wait; use skill__queue_next or end turn. skill__sequence runs 1 to 16 ordered steps back to back in one turn (e.g. homogeneous batches, parameterized repeats, or ordered chains) with $from step refs and optional when, avoiding per-step model round-trips. skill__status cancel result take executionId. To author, revise, merge, or review derived JS Skills (`ludens.skill-js`) asynchronously without blocking live gameplay (including after learning_opportunity signals or ludens.learning.opportunity wakeups when you choose to abstract a repeated workflow or failure workaround), call skill__author({ mode: 'derive' | 'revise' | 'merge' | 'retire_review', intent, targetSkills?, desiredSkillId? }) — returns immediately and auto-notifies when validated. For event-triggered standing reflexes, use reflex__design instead. Use skill__manage for direct single ops (promote_after_trial, record_trial, publish, inspect, retire); system_tools__read packageId skill-access documentId skill-authoring-guide documents schema-1 JS authoring. Discover via capability__list and read inputs via resource__read section inputContract.",
      documents: [
        {
          id: SKILL_AUTHORING_GUIDE_DOC_ID,
          title: "Derived Skill authoring and publishing guide",
        },
      ],
    },
    documents: [
      {
        id: SKILL_AUTHORING_GUIDE_DOC_ID,
        title: "Derived Skill authoring and publishing guide",
        sections: [
          {
            id: "workflow",
            title: "Derived Skill lifecycle and schema-1 JS and IR formats",
            content: SKILL_AUTHORING_GUIDE_CONTENT,
          },
        ],
      },
    ],
  };
}

export function createDeploymentLockedClosureValidator(options: {
  readonly registry: () => SkillRegistry;
  readonly contracts: readonly ContractDefinition[];
  readonly namespaces: readonly string[];
}): LockedClosureValidator {
  const contractMap = new Map<string, ContractDefinition>();
  for (const contract of BUILTIN_DERIVED_SKILL_CONTRACTS) {
    contractMap.set(`${contract.ref.id}@${contract.ref.version}`, contract);
  }
  for (const contract of options.contracts) {
    contractMap.set(`${contract.ref.id}@${contract.ref.version}`, contract);
  }
  return createSkillLockedClosureValidator({
    registry: options.registry,
    context: {
      actorId: "composition-closure-validator",
      source: "composition",
      permissions: ["registry.read", "registry.candidate.read"],
      readableNamespaces: [...new Set(options.namespaces)],
    },
    contractResolver: {
      async resolve(ref) {
        return contractMap.get(`${ref.id}@${ref.version}`) ?? null;
      },
    },
  });
}

/**
 * Trusted execution binding plus the adapter-declared read-only effect fact.
 * `readOnly` is supplied by the Session from the live implementation catalog;
 * it is never inferred from a Skill id or model text.
 */
export type SkillLayerExecutionBinding = TrustedExecutionBinding & {
  readonly readOnly?: boolean;
};

export interface SkillLayerOptions {
  readonly registry: SkillRegistry;
  /** Explicit namespaces the Agent may discover. Never omitted. */
  readonly namespaces: readonly string[];
  readonly contracts: readonly ContractDefinition[];
  readonly materialStore: ExecutionMaterialStore;
  readonly gameVersion?: GameVersion;
  /**
   * Live base implementations bound by this Session's adapter. Supplied from
   * the acquired execution binding; never derived from model text. The
   * Session-level `readOnly` fact (from the adapter implementation catalog) is
   * carried with the binding so authoring can report it accurately.
   */
  readonly executionBindings?: readonly SkillLayerExecutionBinding[];
  /** Optional hook notified when skill__manage creates, revises, or publishes a Skill. */
  readonly onSkillRefMutated?: (
    ref: SkillRef,
    kind?: "candidate" | "release",
    details?: { readonly inputSignature?: string },
  ) => void;
  /** Optional isolated asynchronous Skill authoring subagent configuration. */
  readonly authoringSubagent?: {
    readonly model: ModelProvider;
    readonly modelName: string;
    readonly reasoning?: ReasoningRequest;
    readonly principalKey: string;
    readonly store?: SkillAuthorJobStore;
    readonly storeScopeKey?: string;
    readonly onJobUpdated?: (record: SkillAuthorJobRecord) => void;
    readonly onJobCompleted?: (record: SkillAuthorJobRecord) => void;
    readonly limits?: SkillAuthorSubagentLimits;
    /** Optional conversational-authoring thinking guidance; defaults in core. */
    readonly thinkingGuidance?: string;
    /** Optional conversational repair-turn thinking guidance; defaults in core. */
    readonly repairThinkingGuidance?: string;
    /** Optional conversational attempt cap (core clamps to 1..8). */
    readonly maxConversationalAttempts?: number;
  };
  /**
   * Optional session static execution budget enforced during candidate
   * validation and candidate discovery so derived Skills whose transitive
   * closure exceeds the session ceiling (for example sum(maxCalls) > 64) fail
   * validation immediately and are never advertised as runnable candidates.
   */
  readonly budget?: StaticBudgetGrant;
  readonly clock?: () => number;
}

export interface SkillLayer {
  readonly discovery: ReturnType<typeof createSkillDiscovery>;
  readonly validator: ReturnType<typeof createSkillValidator>;
  readonly resolver: ReturnType<typeof createSkillResolver>;
  readonly capabilityProvider: CapabilityProvider;
  readonly managementTools: readonly RegisteredTool[];
  readonly skillAuthor?: SkillAuthorSubagentHandle;
  readonly readerContext: RegistryContext;
  readonly recordExecutionEvidence: (executionId: string, sessionId: string) => Promise<void>;
  /** Authoritative active-release Skill contracts for the isolated `reflex__design` IR compiler. */
  readonly listReflexSkillContracts: () => Promise<readonly ReflexDesignSkillContract[]>;
}

export function createSkillLayer(options: SkillLayerOptions): SkillLayer {
  if (options.namespaces.length === 0) {
    throw new Error(
      "skill namespace scope must be explicit; an empty scope is not authorized"
    );
  }
  const clock = options.clock ?? Date.now;
  const contextFor = (
    permissions: RegistryContext["permissions"]
  ): RegistryContext => ({
    actorId: "composition-agent",
    source: "composition",
    permissions,
    readableNamespaces: [...options.namespaces],
  });
  const readerContext = contextFor(["registry.read", "registry.candidate.read"]);
  const candidateContext = contextFor([
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
  ]);
  const evidenceContext = contextFor([
    "registry.read",
    "registry.candidate.read",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
  ]);
  const publishContext = contextFor(["registry.read", "registry.publish"]);
  const lifecycleContext = contextFor(["registry.read", "registry.lifecycle"]);

  const contracts = new Map<string, ContractDefinition>();
  for (const contract of BUILTIN_DERIVED_SKILL_CONTRACTS) {
    contracts.set(`${contract.ref.id}@${contract.ref.version}`, contract);
  }
  for (const contract of options.contracts) {
    contracts.set(`${contract.ref.id}@${contract.ref.version}`, contract);
  }
  const contractResolver = {
    async resolve(ref: { readonly id: string; readonly version: string }) {
      return contracts.get(`${ref.id}@${ref.version}`) ?? null;
    },
  };
  const resolveOutputContract = async (contract: ContractDefinition["ref"]) =>
    (await contractResolver.resolve(contract))?.output ?? null;
  const recorder = createSkillEvidenceRecorder({
    registry: options.registry,
    materialStore: options.materialStore,
    resolveOutputContract,
  });
  const evidenceWrites = new Map<string, Promise<void>>();
  const recordExecutionEvidence: SkillLayer["recordExecutionEvidence"] = async (executionId, sessionId) => {
    const material = await options.materialStore.findByExecutionId(executionId);
    if (material === null || material.sessionId !== sessionId) return;
    const { status, root: ref } = material.report;
    if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
    if (!options.namespaces.includes(ref.namespace)) return;

    const identity = `${ref.namespace}/${ref.skillId}`;
    const previous = evidenceWrites.get(identity);
    const write = (previous?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
      let trialWriteAttempted = false;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const view = await options.registry.getExact(ref, evidenceContext).catch(() => null);
          if (view === null || view.definition.kind !== "derived") return;

          const evidence = { executionId, sessionId, ref, expectedRevision: view.aggregateRevision };
          const activeRelease = view.releases.find((release) => release.status === "active");
          if (activeRelease !== undefined) {
            // Promotion may have won the race with the trial write.
            if (trialWriteAttempted) return;
            const mutationId = `auto_usage:${executionId}`;
            if (await options.registry.getMutation(mutationId, evidenceContext) === null) {
              await recorder.recordUsage({ ...evidence, mutationId, releaseId: activeRelease.releaseId }, evidenceContext);
            }
            return;
          }
          if (
            view.releases.length > 0 ||
            view.lifecycle.filter((entry) => entry.objectType === "candidate").at(-1)?.toStatus !== "open"
          ) return;

          const candidates = await options.registry.listAuthorized(
            { namespaces: [ref.namespace], includeCandidates: true },
            readerContext,
          );
          const exactKey = skillRefKey(ref);
          const head = candidates.find((item) => item.candidateRevision !== undefined && skillRefKey(item) === exactKey);
          if (head?.candidateRevision === undefined) return;
          const candidate = await options.registry.getCandidate(ref.namespace, ref.skillId, head.candidateRevision, readerContext);
          if (candidate.status !== "open") return;

          const resultRef = resultRefFor(material.materialRef);
          for (const id of candidate.trialRecordIds) {
            const record = await options.registry.getEvidenceRecord(id, readerContext);
            if (record !== null && "trialId" in record && record.evidenceRefs.includes(resultRef)) return;
          }
          trialWriteAttempted = true;
          await recorder.recordTrial({ ...evidence, mutationId: `auto_trial:${executionId}` }, evidenceContext);
          return;
        } catch (error) {
          if (attempt === 3 || !(error instanceof RegistryError && error.code === "revision_conflict")) {
            throw error;
          }
        }
      }
    }).finally(() => {
      if (evidenceWrites.get(identity) === write) evidenceWrites.delete(identity);
    });
    evidenceWrites.set(identity, write);
    await write;
  };

  const discovery = createSkillDiscovery({
    registry: options.registry,
    context: {
      registryContext: readerContext,
      ...(options.gameVersion === undefined
        ? {}
        : { actualGameVersion: options.gameVersion }),
      namespaceScope: [...options.namespaces],
    },
    limits: {},
  });
  const resolveSkillName = async (identifier: string): Promise<SkillRef | null> => {
    const trimmed = identifier.trim();
    if (trimmed.length === 0) return null;
    const matches: {
      readonly ref: SkillRef;
      readonly active: boolean;
      readonly openCandidate: boolean;
    }[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const page = await discovery.list({
        includeCandidates: true,
        compatibility: "compatible_or_unknown",
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const item of page.items) {
        const qualified = `${item.ref.namespace}/${item.ref.skillId}`;
        const versioned = `${qualified}@${item.ref.version}`;
        const shortVersioned = `${item.ref.skillId}@${item.ref.version}`;
        const exact = `${versioned}#${item.ref.contentHash}`;
        if (
          item.ref.skillId !== trimmed &&
          qualified !== trimmed &&
          versioned !== trimmed &&
          shortVersioned !== trimmed &&
          exact !== trimmed
        ) {
          continue;
        }
        const active =
          (item.kind === "base" &&
            item.owner.registration?.status === "registered") ||
          (item.release !== null && item.release.status === "active");
        const openCandidate = !active && item.candidate !== null;
        matches.push({ ref: item.ref, active, openCandidate });
      }
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    if (matches.length === 0) return null;
    const activeMatches = matches.filter((entry) => entry.active);
    const candidateMatches = matches.filter((entry) => entry.openCandidate);
    // Fail closed when an active release coexists with an open candidate for
    // the same name so management ops never silently target the wrong version.
    if (activeMatches.length > 0 && candidateMatches.length > 0) return null;
    if (activeMatches.length === 1 && candidateMatches.length === 0) {
      return activeMatches[0]!.ref;
    }
    if (candidateMatches.length === 1 && activeMatches.length === 0) {
      return candidateMatches[0]!.ref;
    }
    return matches.length === 1 ? matches[0]!.ref : null;
  };
  const baseValidator = createSkillValidator({
    reader: {
      getExact: (ref) => options.registry.getExact(ref, readerContext),
    },
    contractResolver,
  });
  type ClosureBudgetCheckResult =
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly status: SkillValidationFailureStatus;
        readonly diagnostics: readonly SkillValidationDiagnostic[];
      };
  const closureBudgetCache = new Map<string, ClosureBudgetCheckResult>();
  const checkClosureBudget = async (
    ref: SkillRef,
  ): Promise<ClosureBudgetCheckResult> => {
    const budget = options.budget;
    if (budget === undefined) return { ok: true };
    const cacheKey = skillRefKey(ref);
    const cached = closureBudgetCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const closure = await buildSkillClosure(ref, {
      reader: {
        getExact: (target) => options.registry.getExact(target, readerContext),
      },
      contractResolver,
    });
    if (closure.status !== "valid") {
      const result: ClosureBudgetCheckResult = {
        ok: false,
        status: closure.status,
        diagnostics: closure.diagnostics,
      };
      if (closure.status === "invalid") {
        if (closureBudgetCache.size >= 512) closureBudgetCache.clear();
        closureBudgetCache.set(cacheKey, result);
      }
      return result;
    }
    const request = computeStaticBudgetRequest(closure.nodes);
    const exceeded = (
      ["maxClosureNodes", "maxDepth", "maxCalls", "maxLoopIterations"] as const
    )
      .flatMap((field) => {
        const requested =
          field === "maxClosureNodes" ? request.closureNodes : request[field];
        return requested > budget[field]
          ? [`${field} requested=${requested}, granted=${budget[field]}`]
          : [];
      })
      .join("; ");
    const result: ClosureBudgetCheckResult =
      exceeded.length > 0
        ? {
            ok: false,
            status: "invalid",
            diagnostics: [
              {
                code: "budget_exceeded",
                severity: "error",
                path: "budget",
                message: `${exceeded} (closure static budget sums maxCalls across root and every derived dependency; call base skills directly or lower js.limits.maxCalls across dependencies so the closure total fits within maxCalls=${budget.maxCalls})`,
              },
            ],
          }
        : { ok: true };
    if (closureBudgetCache.size >= 512) closureBudgetCache.clear();
    closureBudgetCache.set(cacheKey, result);
    return result;
  };
  const validator: SkillValidator =
    options.budget === undefined
      ? baseValidator
      : {
          async validate(ref) {
            const outcome = await baseValidator.validate(ref);
            if (outcome.status !== "valid") return outcome;
            const closureCheck = await checkClosureBudget(outcome.root);
            if (closureCheck.ok) return outcome;
            return {
              status: closureCheck.status,
              root: outcome.root,
              contentHash: outcome.contentHash,
              validatorId: outcome.validatorId,
              validatorVersion: outcome.validatorVersion,
              diagnostics: closureCheck.diagnostics,
            };
          },
        };
  const resolver = createSkillResolver({
    registry: options.registry,
    context: readerContext,
    contractResolver,
  });
  const capabilityProvider = createSkillCapabilityProvider({
    id: "l6-skills",
    discovery,
    async candidateTrialStatus(ref, revision) {
      const view = await options.registry.getCandidate(ref.namespace, ref.skillId, revision, readerContext);
      const latest = view.validationRecordIds.at(-1);
      if (view.status !== "open" || latest === undefined) return;
      const record = await options.registry.getEvidenceRecord(latest, readerContext);
      if (record === null || !("validationId" in record) || record.status !== "passed") return;
      if (options.budget !== undefined) {
        const budgetCheck = await checkClosureBudget(ref);
        if (!budgetCheck.ok) return;
      }
      return view.trialRecordIds.length ? "tried" : "untried";
    },
    contractResolver,
    executionToolName: "skill__execute",
    ...(options.executionBindings === undefined
      ? {}
      : { executionBindings: options.executionBindings }),
    compatibility: "compatible_or_unknown",
    clock,
  });
  const managementTools = createSkillManagementTools({
    registry: options.registry,
    reader: {
      async getExact(ref) {
        const view = await options.registry.getExact(ref, readerContext);
        const contract = await contractResolver.resolve(view.definition.outputContract);
        return contract === null ? view : { ...view, outputSchema: contract.output };
      },
    },
    evidenceReader: {
      getEvidenceRecord: (recordId) =>
        options.registry.getEvidenceRecord(recordId, readerContext),
    },
    validator,
    materialStore: options.materialStore,
    resolveOutputContract,
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publishContext,
      lifecycle: lifecycleContext,
    },
    resolveSkillName,
    defaultDerivedContract: DERIVED_SKILL_CONTRACT_REF,
    authoringGuideHint:
      "Read the JS verification and parameterized IR `foreach` examples via `system_tools__read({ packageId: 'skill-access', documentId: 'skill-authoring-guide' })`.",
    ...(options.gameVersion === undefined
      ? {}
      : { defaultGameVersion: options.gameVersion }),
    ...(options.onSkillRefMutated === undefined
      ? {}
      : { onSkillRefMutated: options.onSkillRefMutated }),
  });

  const manageTool = managementTools.find(
    (item) => item.name === SKILL_MANAGE_TOOL_NAME,
  );
  const listOpenCandidates = async () => {
    const activeKeys = new Set<string>();
    const headByKey = new Map<
      string,
      {
        readonly ref: SkillRef;
        readonly candidateRevision: number;
        readonly description: string;
        readonly signature?: string;
      }
    >();
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const page = await discovery.list({
        includeCandidates: true,
        compatibility: "compatible_or_unknown",
        limit: 50,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const item of page.items) {
        const key = `${item.ref.namespace}/${item.ref.skillId}`;
        const isActiveBase =
          item.kind === "base" &&
          item.owner.registration?.status === "registered";
        const isActiveRelease =
          item.release !== null && item.release.status === "active";
        if (isActiveBase || isActiveRelease) {
          activeKeys.add(key);
          headByKey.delete(key);
          continue;
        }
        if (item.candidate === null || item.release !== null || activeKeys.has(key)) {
          continue;
        }
        const prev = headByKey.get(key);
        if (prev !== undefined && item.candidate.candidateRevision <= prev.candidateRevision) {
          continue;
        }
        const signature =
          item.inlineInputSchema === undefined
            ? undefined
            : describeSignature(item.inlineInputSchema);
        headByKey.set(key, {
          ref: item.ref,
          candidateRevision: item.candidate.candidateRevision,
          description: item.description,
          ...(signature === undefined ? {} : { signature }),
        });
      }
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    const heads = [...headByKey.values()].slice(0, 64);
    const out: {
      readonly ref: SkillRef;
      readonly candidateRevision: number;
      readonly description: string;
      readonly signature?: string;
      readonly validationStatus?: string;
    }[] = [];
    for (const head of heads) {
      const doc = await discovery.read(head.ref).catch(() => null);
      const validationIds = doc?.evidence.candidateValidationRecordIds ?? [];
      const latestValidationId = validationIds[validationIds.length - 1];
      let validationStatus: string | undefined;
      if (latestValidationId !== undefined) {
        const record = await options.registry
          .getEvidenceRecord(latestValidationId, readerContext)
          .catch(() => null);
        if (record !== null && "validationId" in record) {
          validationStatus = record.status;
          if (validationStatus === "passed" && options.budget !== undefined) {
            const budgetCheck = await checkClosureBudget(head.ref).catch(() => null);
            if (budgetCheck !== null && !budgetCheck.ok) {
              validationStatus = "failed";
            }
          }
        }
      }
      out.push({
        ...head,
        ...(validationStatus === undefined ? {} : { validationStatus }),
      });
    }
    return out;
  };
  const readCandidateSignature = async (ref: SkillRef) => {
    const doc = await discovery.read(ref).catch(() => null);
    if (doc === null) return undefined;
    const schema = doc.inlineInputSchema ?? (await contractResolver.resolve(doc.inputContract))?.input;
    if (schema?.type !== "object") return undefined;
    return {
      signature: describeSignature(schema),
      requiredInputKeys: Object.keys(schema.fields).filter((key) => !isOptionalField(schema, key)),
    };
  };
  const readOnlyBindingKeys = new Set(
    (options.executionBindings ?? []).flatMap((binding) =>
      binding.readOnly === true ? [binding.bindingKey] : [],
    ),
  );
  const isActiveDiscoveryItem = (item: SkillDiscoveryItem): boolean =>
    (item.kind === "base" &&
      item.owner.registration?.status === "registered") ||
    (item.release !== null && item.release.status === "active");
  const isReadOnlyDiscoveryItem = (item: SkillDiscoveryItem): boolean => {
    const bindingKeys =
      item.kind === "base"
        ? item.owner.registration === null
          ? []
          : [item.owner.registration.implementation.bindingKey]
        : (item.requiredImplementations ?? []).map(
            (binding) => binding.bindingKey,
          );
    return (
      bindingKeys.length > 0 &&
      bindingKeys.every((key) => readOnlyBindingKeys.has(key))
    );
  };
  const compareDiscoveryRefs = (a: SkillRef, b: SkillRef): number =>
    a.namespace.localeCompare(b.namespace) ||
    a.skillId.localeCompare(b.skillId) ||
    a.version.localeCompare(b.version) ||
    a.contentHash.localeCompare(b.contentHash);
  const listAllDiscoveryItems = async (
    query: SkillDiscoveryListInput,
  ): Promise<readonly SkillDiscoveryItem[]> => {
    const items: SkillDiscoveryItem[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const page = await discovery.list({
        ...query,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      items.push(...page.items);
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    return items;
  };
  /**
   * Compact active-Skill catalog for conversational authoring. Base Skills are
   * active when registered; derived Skills when they have an active release.
   * One entry per skillId, preferring an active release, sorted by skillId.
   */
  const listCatalogSummary = async (): Promise<
    readonly SkillAuthorCatalogSummaryEntry[]
  > => {
    const items = await listAllDiscoveryItems({
      namespaces: [...options.namespaces],
      includeCandidates: false,
      compatibility: "compatible_or_unknown",
    });
    const bySkillId = new Map<string, SkillDiscoveryItem>();
    for (const item of items) {
      if (!isActiveDiscoveryItem(item)) continue;
      const existing = bySkillId.get(item.ref.skillId);
      if (existing === undefined) {
        bySkillId.set(item.ref.skillId, item);
        continue;
      }
      const existingReleased = existing.release?.status === "active";
      const candidateReleased = item.release?.status === "active";
      if (
        (candidateReleased && !existingReleased) ||
        (candidateReleased === existingReleased &&
          compareDiscoveryRefs(item.ref, existing.ref) < 0)
      ) {
        bySkillId.set(item.ref.skillId, item);
      }
    }
    return [...bySkillId.values()]
      .sort(
        (a, b) =>
          a.ref.skillId.localeCompare(b.ref.skillId) ||
          compareDiscoveryRefs(a.ref, b.ref),
      )
      .map((item) => ({
        skillId: item.ref.skillId,
        description: item.description,
        readOnly: isReadOnlyDiscoveryItem(item),
      }));
  };
  const discoveryItemMatches = (
    ref: SkillRef,
    identifier: string,
  ): boolean => {
    const qualified = `${ref.namespace}/${ref.skillId}`;
    const versioned = `${qualified}@${ref.version}`;
    return (
      identifier === ref.skillId ||
      identifier === qualified ||
      identifier === versioned ||
      identifier === `${ref.skillId}@${ref.version}` ||
      identifier === `${versioned}#${ref.contentHash}`
    );
  };
  const detailFromDocument = async (
    document: NonNullable<
      Awaited<ReturnType<typeof discovery.read>>
    >,
    readOnly: boolean,
  ): Promise<SkillAuthorContractDetail> => {
    const artifact =
      document.execution.type === "derived" &&
      !document.execution.artifact.contentTruncated
        ? (() => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(document.execution.artifact.content);
            } catch {
              return undefined;
            }
            if (
              typeof parsed !== "object" ||
              parsed === null ||
              Array.isArray(parsed) ||
              (parsed as Record<string, unknown>).format !== "ludens.skill-js"
            ) {
              return undefined;
            }
            const record = parsed as Record<string, unknown>;
            return {
              ...(typeof record.code === "string" && record.code.trim().length > 0
                ? { code: record.code }
                : {}),
              ...(typeof record.verify === "string" &&
              record.verify.trim().length > 0
                ? { verify: record.verify }
                : {}),
              ...(typeof record.outputSchema === "object" &&
              record.outputSchema !== null &&
              !Array.isArray(record.outputSchema)
                ? { outputSchema: record.outputSchema }
                : {}),
            };
          })()
        : undefined;
    const inputSchema =
      document.inlineInputSchema ??
      (await contractResolver.resolve(document.inputContract))?.input;
    const outputSchema =
      artifact?.outputSchema ??
      (await contractResolver.resolve(document.outputContract))?.output;
    return {
      ref: document.ref,
      description: document.description,
      readOnly,
      inputContractRef: `${document.inputContract.id}@${document.inputContract.version}`,
      outputContractRef: `${document.outputContract.id}@${document.outputContract.version}`,
      ...(inputSchema === undefined ? {} : { inputSchema }),
      ...(outputSchema === undefined ? {} : { outputSchema }),
      ...(artifact?.code === undefined ? {} : { existingCode: artifact.code }),
      ...(artifact?.verify === undefined
        ? {}
        : { existingVerify: artifact.verify }),
    };
  };
  /**
   * Authoritative read-only contract facts for one named or exact Skill. A
   * readable name resolves to the active release, falling back to the latest
   * open candidate head when no active release exists (so revising an open
   * candidate sees its existing code, verify, and schemas).
   */
  const readSkillContracts = async (
    skillIdOrRef: string | SkillRef,
  ): Promise<SkillAuthorContractDetail | undefined> => {
    try {
      if (typeof skillIdOrRef !== "string") {
        const document = await discovery.read(skillIdOrRef).catch(() => null);
        if (document === null) return undefined;
        const view = await options.registry
          .getExact(skillIdOrRef, readerContext)
          .catch(() => null);
        const readOnly =
          view !== null &&
          view.definition.kind === "base" &&
          view.baseRegistration !== null &&
          readOnlyBindingKeys.has(
            view.baseRegistration.implementation.bindingKey,
          );
        return await detailFromDocument(document, readOnly);
      }
      const identifier = skillIdOrRef.trim();
      if (identifier.length === 0) return undefined;
      const items = await listAllDiscoveryItems({
        namespaces: [...options.namespaces],
        includeCandidates: true,
        compatibility: "compatible_or_unknown",
      });
      const matches = items.filter((item) =>
        discoveryItemMatches(item.ref, identifier),
      );
      if (matches.length === 0) return undefined;
      const activeMatches = matches.filter(isActiveDiscoveryItem);
      const item =
        activeMatches.length > 0
          ? [...activeMatches].sort((a, b) =>
              compareDiscoveryRefs(a.ref, b.ref),
            )[0]
          : (() => {
              const openCandidates = matches.filter(
                (entry) =>
                  entry.release === null && entry.candidate?.status === "open",
              );
              const pool = openCandidates.length > 0 ? openCandidates : matches;
              return [...pool].sort(
                (a, b) =>
                  (b.candidate?.candidateRevision ?? -1) -
                    (a.candidate?.candidateRevision ?? -1) ||
                  compareDiscoveryRefs(a.ref, b.ref),
              )[0];
            })();
      if (item === undefined) return undefined;
      const document = await discovery.read(item.ref).catch(() => null);
      if (document === null) return undefined;
      return await detailFromDocument(
        document,
        isReadOnlyDiscoveryItem(item),
      );
    } catch {
      return undefined;
    }
  };
  const skillAuthor =
    options.authoringSubagent === undefined || manageTool === undefined
      ? undefined
      : createSkillAuthorSubagent({
          model: options.authoringSubagent.model,
          modelName: options.authoringSubagent.modelName,
          ...(options.authoringSubagent.reasoning === undefined
            ? {}
            : { reasoning: options.authoringSubagent.reasoning }),
          capabilityProvider,
          managementTool: manageTool,
          principalKey: options.authoringSubagent.principalKey,
          authoringGuideContent: SKILL_AUTHORING_GUIDE_CONTENT,
          allowedNamespaces: options.namespaces,
          listOpenCandidates,
          readCandidateSignature,
          readSkillContracts,
          listCatalogSummary,
          ...(options.authoringSubagent.thinkingGuidance === undefined
            ? {}
            : { thinkingGuidance: options.authoringSubagent.thinkingGuidance }),
          ...(options.authoringSubagent.repairThinkingGuidance === undefined
            ? {}
            : {
                repairThinkingGuidance:
                  options.authoringSubagent.repairThinkingGuidance,
              }),
          ...(options.authoringSubagent.maxConversationalAttempts === undefined
            ? {}
            : {
                maxConversationalAttempts:
                  options.authoringSubagent.maxConversationalAttempts,
              }),
          ...(options.authoringSubagent.store === undefined
            ? {}
            : { store: options.authoringSubagent.store }),
          ...(options.authoringSubagent.storeScopeKey === undefined
            ? {}
            : { storeScopeKey: options.authoringSubagent.storeScopeKey }),
          ...(options.authoringSubagent.onJobUpdated === undefined
            ? {}
            : { onJobUpdated: options.authoringSubagent.onJobUpdated }),
          ...(options.authoringSubagent.onJobCompleted === undefined
            ? {}
            : { onJobCompleted: options.authoringSubagent.onJobCompleted }),
          ...(options.authoringSubagent.limits === undefined
            ? {}
            : { limits: options.authoringSubagent.limits }),
          clock,
        });

  const listReflexSkillContracts = async (): Promise<
    readonly ReflexDesignSkillContract[]
  > => {
    const items = await listAllDiscoveryItems({
      namespaces: [...options.namespaces],
      includeCandidates: false,
      compatibility: "compatible_or_unknown",
    });
    const active = [...items]
      .filter(isActiveDiscoveryItem)
      .sort((a, b) => compareDiscoveryRefs(a.ref, b.ref));
    const emptyObjectSchema = { type: "object" as const, fields: {} };
    const contractsOut: ReflexDesignSkillContract[] = [];
    for (const item of active) {
      const document = await discovery.read(item.ref).catch(() => null);
      if (document === null) continue;
      const resolvedInput = await contractResolver.resolve(document.inputContract);
      const resolvedOutput = await contractResolver.resolve(document.outputContract);
      const inputSchema =
        document.inlineInputSchema ?? resolvedInput?.input ?? emptyObjectSchema;
      const outputSchema = resolvedOutput?.output ?? emptyObjectSchema;
      const inputContract: ContractDefinition = {
        ref: document.inputContract,
        input: inputSchema,
        output: resolvedInput?.output ?? outputSchema,
      };
      const outputContract: ContractDefinition = {
        ref: document.outputContract,
        input: resolvedOutput?.input ?? inputSchema,
        output: outputSchema,
      };
      contractsOut.push({
        ref: document.ref,
        description: document.description,
        readOnly: isReadOnlyDiscoveryItem(item),
        inputContract,
        outputContract,
      });
    }
    return contractsOut;
  };

  return {
    discovery,
    validator,
    resolver,
    capabilityProvider,
    managementTools:
      skillAuthor === undefined
        ? managementTools
        : [...managementTools, skillAuthor.tool],
    ...(skillAuthor === undefined ? {} : { skillAuthor }),
    readerContext,
    recordExecutionEvidence,
    listReflexSkillContracts,
  };
}

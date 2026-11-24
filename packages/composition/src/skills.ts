/**
 * Skill-layer wiring for one deployment.
 *
 * The Registry remains the only Skill asset store; Discovery, Validator,
 * Resolver, the P7 capability provider, and the bounded management tool are
 * composed over it. Namespace scope is explicit: an omitted scope would make
 * Discovery fail-open, so it is required here.
 */

import type { ContractDefinition } from "@ludens/capabilities/validation/contracts";
import { createSkillValidator } from "@ludens/capabilities/validation/validator";
import { createSkillDiscovery } from "@ludens/capabilities/discovery";
import {
  createSkillLockedClosureValidator,
  createSkillResolver,
} from "@ludens/capabilities/resolution";
import {
  type LockedClosureValidator,
  type RegistryContext,
  type SkillRegistry,
} from "@ludens/capabilities/registry";
import type { GameVersion, SkillRef } from "@ludens/capabilities/contracts";
import type { ExecutionMaterialStore } from "@ludens/execution";
import { createSkillManagementTools } from "@ludens/core/skill-management";
import {
  createSkillCapabilityProvider,
  type TrustedExecutionBinding,
} from "@ludens/core/extensions";
import type { RegisteredTool } from "@ludens/core/tools";
import type { ToolPackageInput } from "@ludens/core/tool-packages";
import type { CapabilityProvider } from "@ludens/core/extensions";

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
  "1. `derive` — create a derived Skill candidate composing existing Skills (readable names like `domain.action` or exact `SkillRef`s).",
  "2. `validate` — statically validate the candidate (`expectedRevision: 1`).",
  "3. `skill__execute` — run one live trial of the candidate by its `skillId` to obtain an `executionId`.",
  "4. `record_trial` — record observed trial evidence from that `executionId` (`expectedRevision: 2`).",
  "5. `publish` — publish the validated, trialed candidate as an active release (`expectedRevision: 3`).",
  "",
  "## Built-in Derived Contract",
  "- `inputContract` / `outputContract` default to `{ \"id\": \"ludens.core/derived\", \"version\": \"1.0.0\" }` when omitted.",
  "- Built-in `ludens.core/derived@1.0.0` input has `fields: {}` — ideal for self-contained macros whose step inputs are `literal` or prior `call` refs. If your derived Skill forwards caller `input` refs (`source: \"input\"`), set `inputContract` to a matching existing contract (inspect any base Skill with `op: \"inspect\"`).",
  "- `gameVersionRequirement`, `dependencyRefs`, and `lineage` default automatically from the session version and IR call targets when omitted.",
  "- IMPORTANT: IR `outputs` MUST include at least one literal field (e.g. `\"skill\": { \"type\": \"literal\", \"value\": \"<skillId>\" }`) so `record_trial` records `outcome: \"observed\"` instead of `inconclusive`.",
  "",
  "## Minimal `derive` Payload (Schema-1 IR, self-contained macro)",
  "```json",
  "{",
  "  \"op\": \"derive\",",
  "  \"payload\": {",
  "    \"mutationId\": \"derive-my-routine-1\",",
  "    \"expectedRevision\": 0,",
  "    \"changeSummary\": \"Compose two existing steps into one reusable skill\",",
  "    \"definition\": {",
  "      \"kind\": \"derived\",",
  "      \"namespace\": \"<your-namespace>\",",
  "      \"skillId\": \"my.routine\",",
  "      \"version\": \"1.0.0\",",
  "      \"description\": \"Short factual description of what this composed skill does.\",",
  "      \"execution\": {",
  "        \"type\": \"derived\",",
  "        \"artifact\": {",
  "          \"id\": \"my.routine\",",
  "          \"version\": \"1.0.0\",",
  "          \"content\": {",
  "            \"format\": \"ludens.skill-ir\",",
  "            \"schemaVersion\": 1,",
  "            \"root\": {",
  "              \"type\": \"sequence\",",
  "              \"steps\": [",
  "                { \"type\": \"call\", \"callId\": \"s1\", \"target\": \"domain.step_a\", \"inputs\": { \"arg\": { \"type\": \"literal\", \"value\": \"example\" } } },",
  "                { \"type\": \"call\", \"callId\": \"s2\", \"target\": \"domain.step_b\", \"inputs\": { \"prev\": { \"type\": \"ref\", \"source\": \"call\", \"callId\": \"s1\", \"path\": [\"field\"] } } }",
  "              ]",
  "            },",
  "            \"outputs\": {",
  "              \"skill\": { \"type\": \"literal\", \"value\": \"my.routine\" }",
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
  "- `validate`: `{ \"ref\": \"my.routine\", \"mutationId\": \"val-1\", \"expectedRevision\": 1 }`",
  "- Trial: `skill__execute({ \"skill\": \"my.routine\", \"inputs\": { ... } })` -> note `executionId`",
  "- `record_trial`: `{ \"ref\": \"my.routine\", \"executionId\": \"exec_...\", \"mutationId\": \"trial-1\", \"expectedRevision\": 2 }`",
  "- `publish`: `{ \"target\": { \"type\": \"candidate\", \"namespace\": \"<your-namespace>\", \"skillId\": \"my.routine\", \"candidateRevision\": 1 }, \"mutationId\": \"pub-1\", \"expectedRevision\": 3 }` (or shorthand `{ \"ref\": \"my.routine\", \"mutationId\": \"pub-1\", \"expectedRevision\": 3 }`)",
  "- `inspect`: `{ \"ref\": \"domain.action\" }` returns exact `SkillRef` (`namespace`, `skillId`, `version`, `contentHash`) and behavior profile.",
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
      ],
      quickGuide:
        "skill__execute runs one discovered Skill by readable skill name from capability__list or sk_N plus inputs. Issue at most one skill__execute or skill__sequence per turn. Active executions auto notify on completion so never poll skill__status or schedule wakeups to wait; use skill__queue_next or end turn. skill__sequence runs 1 to 16 ordered steps back to back with $from step refs and optional when. skill__status cancel result take executionId; skill__manage runs one asset op and system_tools__read packageId skill-access documentId skill-authoring-guide documents deriving and publishing Skills. Discover via capability__list and read inputs via resource__read section inputContract.",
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
            title: "Derived Skill lifecycle and Schema-1 IR format",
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

export interface SkillLayerOptions {
  readonly registry: SkillRegistry;
  /** Explicit namespaces the Agent may discover. Never omitted. */
  readonly namespaces: readonly string[];
  readonly contracts: readonly ContractDefinition[];
  readonly materialStore: ExecutionMaterialStore;
  readonly gameVersion?: GameVersion;
  /**
   * Live base implementations bound by this Session's adapter. Supplied from
   * the acquired execution binding; never derived from model text.
   */
  readonly executionBindings?: readonly TrustedExecutionBinding[];
  /** Optional hook notified when skill__manage creates, revises, or publishes a Skill. */
  readonly onSkillRefMutated?: (ref: SkillRef) => void;
  readonly clock?: () => number;
}

export interface SkillLayer {
  readonly discovery: ReturnType<typeof createSkillDiscovery>;
  readonly validator: ReturnType<typeof createSkillValidator>;
  readonly resolver: ReturnType<typeof createSkillResolver>;
  readonly capabilityProvider: CapabilityProvider;
  readonly managementTools: readonly RegisteredTool[];
  readonly readerContext: RegistryContext;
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
        if (item.ref.skillId !== trimmed && qualified !== trimmed) continue;
        const active =
          (item.kind === "base" &&
            item.owner.registration?.status === "registered") ||
          (item.release !== null && item.release.status === "active");
        const openCandidate = item.candidate !== null;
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
  const validator = createSkillValidator({
    reader: {
      getExact: (ref) => options.registry.getExact(ref, readerContext),
    },
    contractResolver,
  });
  const resolver = createSkillResolver({
    registry: options.registry,
    context: readerContext,
    contractResolver,
  });
  const capabilityProvider = createSkillCapabilityProvider({
    id: "l6-skills",
    discovery,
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
      getExact: (ref) => options.registry.getExact(ref, readerContext),
    },
    evidenceReader: {
      getEvidenceRecord: (recordId) =>
        options.registry.getEvidenceRecord(recordId, readerContext),
    },
    validator,
    materialStore: options.materialStore,
    resolveOutputContract: async (contract) => {
      const definition = await contractResolver.resolve(contract);
      return definition?.output ?? null;
    },
    contexts: {
      candidate: candidateContext,
      evidence: evidenceContext,
      publish: publishContext,
      lifecycle: lifecycleContext,
    },
    resolveSkillName,
    defaultDerivedContract: DERIVED_SKILL_CONTRACT_REF,
    ...(options.gameVersion === undefined
      ? {}
      : { defaultGameVersion: options.gameVersion }),
    ...(options.onSkillRefMutated === undefined
      ? {}
      : { onSkillRefMutated: options.onSkillRefMutated }),
  });

  return {
    discovery,
    validator,
    resolver,
    capabilityProvider,
    managementTools,
    readerContext,
  };
}

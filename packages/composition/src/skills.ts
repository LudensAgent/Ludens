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
  createSkillResolver,
} from "@ludens/capabilities/resolution";
import {
  type RegistryContext,
  type SkillRegistry,
} from "@ludens/capabilities/registry";
import type { GameVersion } from "@ludens/capabilities/contracts";
import type { ExecutionMaterialStore } from "@ludens/execution";
import { createSkillManagementTools } from "@ludens/core/skill-management";
import {
  createSkillCapabilityProvider,
  type TrustedExecutionBinding,
} from "@ludens/core/extensions";
import type { RegisteredTool } from "@ludens/core/tools";
import type { ToolPackageInput } from "@ludens/core/tool-packages";
import type { CapabilityProvider } from "@ludens/core/extensions";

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
        "skill__execute runs one discovered Skill by name (e.g. domain.action or namespace/skillId@version), sk_N handle from capability__list, or exact SkillRef + inputs (no environment/grant/provider/namespace fields). Running/queued executions auto-notify on completion — do not poll skill__status or schedule wakeups merely to wait; stage follow-up with skill__queue_next or end turn. skill__sequence runs 1-16 ordered steps back-to-back without inter-step pauses; inputs may reference prior outputs via {\"$from\":{\"step\":\"<id>\",\"path\":\"field\"}}, with optional when condition and tighter limits (maxCalls/maxDepth/maxLoopIterations). skill__status/cancel/result take executionId. skill__manage performs one named asset op. Discover Skills via capability__list (named <domain>.<action>, search action words like mine/move/look/craft/place); read input fields via resource__read(ref: doc_N, section: inputContract).",
      documents: [],
    },
    documents: [],
  };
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

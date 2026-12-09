import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import type {
  ExactSkillView,
  SkillDefinitionInput,
} from "@ludensagent/capabilities/registry";

export const baseDefinition = {
  kind: "base",
  namespace: "fixture.game",
  skillId: "move",
  version: "1.0.0",
  gameVersionRequirement: {
    type: "exact",
    scheme: "fixture-build",
    value: "r1",
  },
  description: "Move to a block.",
  inputContract: { id: "fixture.move.input", version: "1" },
  outputContract: { id: "fixture.move.output", version: "1" },
  execution: {
    type: "base",
    contract: { id: "fixture.move.exec", version: "1" },
  },
  dependencyRefs: [],
  lineage: null,
} satisfies SkillDefinitionInput;

export const baseRef = (() => {
  const hashed = withContentHash(baseDefinition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  } satisfies SkillRef;
})();

export const baseRegistration = {
  registrationId: "registration-1",
  ref: baseRef,
  providerId: "provider-1",
  providerRegistrationRevision: "1",
  contract: { id: "fixture.move.exec", version: "1" },
  implementation: {
    implementationId: "fixture.move",
    implementationVersion: "1",
    bindingKey: "fixture.binding",
  },
  status: "registered" as const,
  registeredBy: "provider-1",
  source: "fixture",
  registeredAt: "2026-11-17T00:00:00.000Z",
  aggregateRevision: 1,
};

export function irDocument(options: {
  readonly target?: SkillRef;
  readonly outputs?: Readonly<Record<string, unknown>>;
  readonly steps?: number;
} = {}): string {
  const target = options.target ?? baseRef;
  const outputs = options.outputs ?? {
    reached: { type: "literal", value: true },
  };
  const steps = options.steps ?? 1;
  const calls = Array.from({ length: steps }, (_, index) => ({
    type: "call",
    callId: `call-${index + 1}`,
    target,
    inputs: {},
  }));
  return JSON.stringify({
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: { type: "sequence", steps: calls },
    outputs,
  });
}

export function derivedDefinition(options: {
  readonly skillId?: string;
  readonly version?: string;
  readonly description?: string;
  readonly content?: string;
  readonly dependencyRefs?: readonly SkillRef[];
  readonly lineage?: {
    readonly relation: "derived-from" | "combined-from" | "adapted-from";
    readonly sources: readonly SkillRef[];
  };
  readonly gameVersionRequirement?: SkillDefinitionInput["gameVersionRequirement"];
} = {}): SkillDefinitionInput {
  const dependencies = options.dependencyRefs ?? [baseRef];
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId: options.skillId ?? "travel",
    version: options.version ?? "1.0.0",
    gameVersionRequirement: options.gameVersionRequirement ?? {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: options.description ?? "Travel safely through a corridor.",
    inputContract: { id: "fixture.travel.input", version: "1" },
    outputContract: { id: "fixture.travel.output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "fixture.travel.ir",
        version: "1",
        content: options.content ?? irDocument(),
      },
    },
    dependencyRefs: [...dependencies],
    lineage: options.lineage ?? {
      relation: "derived-from",
      sources: [...dependencies],
    },
  } as SkillDefinitionInput;
}

export function refOf(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

export function viewOf(definition: SkillDefinitionInput): ExactSkillView {
  const hashed = withContentHash(definition);
  return {
    definition: hashed,
    baseRegistration:
      definition.kind === "base" ? baseRegistration : null,
    releases: [],
    lifecycle: [],
    defaultReleaseId: null,
    aggregateRevision: 1,
  };
}

export function readerOf(
  definitions: readonly {
    readonly ref: SkillRef;
    readonly definition: SkillDefinitionInput;
  }[],
) {
  const byKey = new Map(
    definitions.map((entry) => [
      `${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version}`,
      entry,
    ]),
  );
  return {
    async getExact(ref: SkillRef): Promise<ExactSkillView> {
      const found = byKey.get(`${ref.namespace}/${ref.skillId}@${ref.version}`);
      if (found === undefined || found.ref.contentHash !== ref.contentHash) {
        throw new Error("fixture exact read failed");
      }
      return viewOf(found.definition);
    },
  };
}

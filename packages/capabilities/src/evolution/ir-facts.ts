/**
 * Bounded IR facts shared by evolution profile and derivation guards.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { parseDerivedArtifact } from "@ludensagent/capabilities/js/parser";
import { inspectJsBodies } from "@ludensagent/capabilities/js/validator";
import type { SkillIrNode } from "@ludensagent/capabilities/ir/types";
import type { SkillDefinition } from "@ludensagent/capabilities/registry";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";

export interface EvolutionIrFact {
  readonly format: string;
  readonly schemaVersion: number;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly callSites: number;
  readonly callTargets: readonly SkillRef[];
}

export interface EvolutionIrFacts {
  readonly summary: EvolutionIrFact;
  readonly outputKeys: readonly string[];
  /**
   * Root outputs whose expression is a literal. These are identity-bound
   * expected values, unlike a caller-supplied expectation.
   */
  readonly literalOutputs: Readonly<Record<string, unknown>>;
}

export function collectSkillCallTargets(
  node: SkillIrNode,
  targets: SkillRef[],
  seen: Set<string>,
): void {
  switch (node.type) {
    case "call":
      if (!seen.has(skillRefKey(node.target))) {
        seen.add(skillRefKey(node.target));
        targets.push(node.target);
      }
      return;
    case "sequence":
      for (const step of node.steps) {
        collectSkillCallTargets(step, targets, seen);
      }
      return;
    case "if":
      collectSkillCallTargets(node.then, targets, seen);
      if (node.else !== undefined) {
        collectSkillCallTargets(node.else, targets, seen);
      }
      if (node.unknown !== undefined) {
        collectSkillCallTargets(node.unknown, targets, seen);
      }
      return;
    case "foreach":
    case "repeat":
      collectSkillCallTargets(node.body, targets, seen);
      return;
  }
}

export function derivedFactsOfDefinition(
  definition: SkillDefinition,
): EvolutionIrFacts | null {
  if (definition.kind !== "derived") {
    return null;
  }
  const content = definition.execution.artifact.content;
  const parsed = parseDerivedArtifact(content);
  if (!parsed.ok) return null;
  if (!("nodeCount" in parsed)) {
    const doc = parsed.document;
    try {
      const { nodeCount, maxDepth, callSites } = inspectJsBodies(doc);
      return {
        summary: {
          format: doc.format,
          schemaVersion: doc.schemaVersion,
          nodeCount,
          maxDepth,
          callSites,
          callTargets: Object.values(doc.dependencies),
        },
        outputKeys:
          doc.outputSchema?.type === "object"
            ? Object.keys(doc.outputSchema.fields).sort()
            : [],
        literalOutputs: {},
      };
    } catch {
      return null;
    }
  }
  const callTargets: SkillRef[] = [];
  collectSkillCallTargets(parsed.document.root, callTargets, new Set());
  const literalOutputs: Record<string, unknown> = {};
  for (const [key, expression] of Object.entries(parsed.document.outputs)) {
    if (expression.type === "literal") {
      literalOutputs[key] = expression.value;
    }
  }
  return {
    summary: {
      format: parsed.document.format,
      schemaVersion: parsed.document.schemaVersion,
      nodeCount: parsed.nodeCount,
      maxDepth: parsed.maxDepth,
      callSites: parsed.callSites,
      callTargets,
    },
    outputKeys: Object.keys(parsed.document.outputs).sort(),
    literalOutputs,
  };
}


export const irFactsOfDefinition = derivedFactsOfDefinition;

/** Root output keys from a derived Skill's exact IR, or null for base Skills. */
export function irOutputKeysOfDefinition(
  definition: SkillDefinition,
): readonly string[] | null {
  const facts = irFactsOfDefinition(definition);
  return facts === null ? null : facts.outputKeys;
}


/** Identity-bound literal root outputs, or null for base Skills. */
export function irLiteralOutputsOfDefinition(
  definition: SkillDefinition,
): Readonly<Record<string, unknown>> | null {
  const facts = irFactsOfDefinition(definition);
  return facts === null ? null : facts.literalOutputs;
}

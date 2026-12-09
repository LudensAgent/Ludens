/**
 * Data-only gridworld package assets used by tests and by F2 installation
 * fixtures. The same declarations are mirrored as JSON under `assets/`.
 *
 * Nothing here describes a goal, task, route, or recommended action.
 */

import type {
  ContractDefinition,
} from "@ludensagent/capabilities/validation/contracts";
import type { BaseSkillDefinitionInput } from "@ludensagent/capabilities/registry";
import {
  GRIDWORLD_GAME_ID,
  GRIDWORLD_GAME_VERSION,
  GRIDWORLD_MODULE_ID,
  GRIDWORLD_NAMESPACE,
  GRIDWORLD_PACKAGE_ID,
  GRIDWORLD_PACKAGE_VERSION,
  GRIDWORLD_RUNTIME_VERSION,
} from "@ludensagent/gridworld-adapter/gridworld";

export const GRIDWORLD_CONTRACT_IDS = {
  targetInput: "ludens.gridworld.contract.target.input",
  itemInput: "ludens.gridworld.contract.item.input",
  moveOutput: "ludens.gridworld.contract.move.output",
  itemOutput: "ludens.gridworld.contract.item.output",
  execMove: "ludens.gridworld.contract.exec.move",
  execPick: "ludens.gridworld.contract.exec.pick",
  execDrop: "ludens.gridworld.contract.exec.drop",
} as const;

const targetInput = {
  type: "object" as const,
  fields: {
    target: { type: "string" as const },
  },
};

const itemInput = {
  type: "object" as const,
  fields: {
    item: { type: "string" as const },
  },
};

const moveOutput = {
  type: "object" as const,
  fields: {
    result: { type: "string" as const },
  },
};

const itemOutput = {
  type: "object" as const,
  fields: {
    item: { type: "string" as const },
    count: { type: "number" as const },
  },
};

export const GRIDWORLD_CONTRACTS: readonly ContractDefinition[] = [
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.targetInput, version: "1" },
    input: targetInput,
    output: targetInput,
  },
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.itemInput, version: "1" },
    input: itemInput,
    output: itemInput,
  },
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.moveOutput, version: "1" },
    input: moveOutput,
    output: moveOutput,
  },
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.itemOutput, version: "1" },
    input: itemOutput,
    output: itemOutput,
  },
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.execMove, version: "1" },
    input: targetInput,
    output: moveOutput,
  },
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.execPick, version: "1" },
    input: itemInput,
    output: itemOutput,
  },
  {
    ref: { id: GRIDWORLD_CONTRACT_IDS.execDrop, version: "1" },
    input: itemInput,
    output: itemOutput,
  },
];

export type GridworldBaseVariant = "move_step" | "pick" | "drop";

export const GRIDWORLD_BASE_VARIANTS: Readonly<
  Record<string, GridworldBaseVariant>
> = Object.freeze({
  "grid.move_step": "move_step",
  "grid.pick": "pick",
  "grid.drop": "drop",
});

/** Resolve a packaged base Skill id to its definition without guessing. */
export function gridworldBaseDefinitionFor(
  skillId: string
): BaseSkillDefinitionInput {
  const variant = GRIDWORLD_BASE_VARIANTS[skillId];
  if (variant === undefined) {
    throw new Error(`unknown gridworld base Skill id: ${skillId}`);
  }
  return gridworldBaseDefinition(variant);
}

export function gridworldBaseDefinition(
  skillId: GridworldBaseVariant
): BaseSkillDefinitionInput {
  const move = skillId === "move_step";
  return {
    kind: "base",
    namespace: GRIDWORLD_NAMESPACE,
    skillId: `grid.${skillId}`,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: GRIDWORLD_GAME_VERSION.scheme,
      value: GRIDWORLD_GAME_VERSION.value,
    },
    description: move
      ? "Move the agent one neutral grid cell in a named direction."
      : skillId === "pick"
        ? "Pick up one item present at the agent's cell."
        : "Drop one held item at the agent's cell.",
    inputContract: move
      ? { id: GRIDWORLD_CONTRACT_IDS.targetInput, version: "1" }
      : { id: GRIDWORLD_CONTRACT_IDS.itemInput, version: "1" },
    outputContract: move
      ? { id: GRIDWORLD_CONTRACT_IDS.moveOutput, version: "1" }
      : { id: GRIDWORLD_CONTRACT_IDS.itemOutput, version: "1" },
    execution: {
      type: "base",
      contract: {
        id: move
          ? GRIDWORLD_CONTRACT_IDS.execMove
          : skillId === "pick"
            ? GRIDWORLD_CONTRACT_IDS.execPick
            : GRIDWORLD_CONTRACT_IDS.execDrop,
        version: "1",
      },
    },
    dependencyRefs: [],
    lineage: null,
  };
}

export const GRIDWORLD_BASE_SKILLS = [
  {
    path: "skills/base/move-step.skill.json",
    skillId: "grid.move_step",
    version: "1.0.0",
    bindingKey: "gridworld/base/move_step",
    implementationId: "gridworld.base.move_step",
    implementationVersion: "1.0.0",
  },
  {
    path: "skills/base/pick.skill.json",
    skillId: "grid.pick",
    version: "1.0.0",
    bindingKey: "gridworld/base/pick",
    implementationId: "gridworld.base.pick",
    implementationVersion: "1.0.0",
  },
  {
    path: "skills/base/drop.skill.json",
    skillId: "grid.drop",
    version: "1.0.0",
    bindingKey: "gridworld/base/drop",
    implementationId: "gridworld.base.drop",
    implementationVersion: "1.0.0",
  },
] as const;

export const GRIDWORLD_KNOWLEDGE_DOMAIN = {
  domainId: "gridworld.mechanics",
  title: "Gridworld mechanics",
  description: "Static facts about neutral grid cells, items, and movement.",
  authority: "official" as const,
};

export const GRIDWORLD_INTEGRITY_FILES = [
  {
    path: "knowledge/mechanics/grid.md",
    sha256: "sha256:99ce3634fcc42e11ba79985bb759e34ed60f9da68b0e32c210d20d4ecb4f9ac9",
    bytes: 678,
  },
  {
    path: "knowledge/items/token.md",
    sha256: "sha256:63b0bbb185fa7a8309cd885c91444ea58a79c0a9429ce362ebfbb21ae1621f07",
    bytes: 616,
  },
  {
    path: "contracts/target.input.contract.json",
    sha256: "sha256:97bfae4d8812c885817fa5aee6e628b2bcee1944524995a80ff91ed8c4d512d8",
    bytes: 289,
  },
  {
    path: "contracts/item.input.contract.json",
    sha256: "sha256:206583875aeb9a00b0af439f3ee535e274df6e194fccd10ece1cc2924b8202d7",
    bytes: 283,
  },
  {
    path: "contracts/move.output.contract.json",
    sha256: "sha256:7fa89e5c9c0171ccb86a935d296eadffeb4c0f9b913edac4b2a478ec6e9421a8",
    bytes: 288,
  },
  {
    path: "contracts/item.output.contract.json",
    sha256: "sha256:dbedb7f15d336f63a20a45334d862162515751d2328becaa15fcd14685d4a6be",
    bytes: 358,
  },
  {
    path: "contracts/exec.move.contract.json",
    sha256: "sha256:e180ef7850af32cd07b455a1031a31e37dd6b36e5331768db5a37dd1dcf0a4ee",
    bytes: 286,
  },
  {
    path: "contracts/exec.pick.contract.json",
    sha256: "sha256:69e0ff1d5a8153ed5bc7bea715e0da6a375194efde8829a39fbc36a76a8be62f",
    bytes: 319,
  },
  {
    path: "contracts/exec.drop.contract.json",
    sha256: "sha256:04fb1b0e44f6e86f52fc15c96fc9d3149d180a44fe864425a29d973f5d3f9ec9",
    bytes: 319,
  },
  {
    path: "skills/base/move-step.skill.json",
    sha256: "sha256:afbfb78ebe3c8b4d32e22c680ff60501e46a5b7f4896c5d2469f206ecef9f3e3",
    bytes: 905,
  },
  {
    path: "skills/base/pick.skill.json",
    sha256: "sha256:02bdecbae46dae1c08f3d98579eb55bf14616015ba598d6dbd27bcffb767896b",
    bytes: 875,
  },
  {
    path: "skills/base/drop.skill.json",
    sha256: "sha256:b7677aac155595cf5586909171d631e85e556b28adf3d3ff40c1107ecbc9e82a",
    bytes: 869,
  },
  {
    path: "events/trap.schema.json",
    sha256: "sha256:fb60926c0e2762665bc6dec3b8509898bb1d0920b8b04be4707d86aada52630e",
    bytes: 314,
  },
] as const;

export const GRIDWORLD_MANIFEST = {
  format: "ludens.game",
  manifestSchemaVersion: 1,
  packageId: GRIDWORLD_PACKAGE_ID,
  packageVersion: GRIDWORLD_PACKAGE_VERSION,
  game: {
    gameId: GRIDWORLD_GAME_ID,
    supportedVersions: {
      type: "exact",
      scheme: GRIDWORLD_GAME_VERSION.scheme,
      value: GRIDWORLD_GAME_VERSION.value,
    },
  },
  skillNamespace: GRIDWORLD_NAMESPACE,
  adapter: {
    adapterId: "gridworld",
    runtimeVersion: GRIDWORLD_RUNTIME_VERSION,
    runtime: { language: "typescript", moduleId: GRIDWORLD_MODULE_ID },
  },
  dependencies: [],
  assets: {
    knowledgeDomains: [GRIDWORLD_KNOWLEDGE_DOMAIN],
    knowledge: [
      {
        assetId: "grid-mechanics",
        domainId: GRIDWORLD_KNOWLEDGE_DOMAIN.domainId,
        path: "knowledge/mechanics/grid.md",
        mediaType: "text/markdown",
        title: "Grid mechanics",
        authority: "official",
      },
      {
        assetId: "token-items",
        domainId: GRIDWORLD_KNOWLEDGE_DOMAIN.domainId,
        path: "knowledge/items/token.md",
        mediaType: "text/markdown",
        title: "Token items",
        authority: "official",
      },
    ],
    contracts: Object.values(GRIDWORLD_CONTRACT_IDS).map((id) => ({
      id,
      version: "1",
      path: `contracts/${id.replace("ludens.gridworld.contract.", "")}.contract.json`,
    })),
    skills: {
      base: GRIDWORLD_BASE_SKILLS.map((skill) => ({ ...skill })),
      derived: [],
    },
    observationContracts: [],
    eventContracts: [
      {
        id: "ludens.gridworld.event.trap",
        version: "1",
        path: "events/trap.schema.json",
      },
    ],
  },
  integrity: {
    algorithm: "sha256",
    files: GRIDWORLD_INTEGRITY_FILES,
  },
  provenance: {
    publisher: "ludens",
    source: "repo",
    builtAt: "2026-11-20T00:00:00Z",
  },
  gameSpecific: {},
} as const;

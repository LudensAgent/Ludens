/**
 * Pure blueprint lifecycle operations.
 *
 * A revision is an immutable target-state asset. Revising appends a new
 * revision and leaves every earlier revision intact; plans that reference v1
 * keep referencing v1 until the caller explicitly replans.
 */

import {
  parseBlueprint,
  parseBlueprintRevisionInput,
  parseCreateBlueprintInput,
  parseReviseBlueprintOptions,
} from "@ludensagent/cognitive-resources/cognition/blueprint/validation";
import {
  appendRevisionAsset,
  currentRevisionAsset,
  readRevisionAsset,
} from "@ludensagent/cognitive-resources/cognition/revision-chain";
import type {
  Blueprint,
  BlueprintRevision,
  BlueprintRevisionInput,
  CreateBlueprintInput,
  ReviseBlueprintOptions,
} from "@ludensagent/cognitive-resources/cognition/blueprint/types";

export function createBlueprint(input: CreateBlueprintInput): Blueprint {
  const parsed = parseCreateBlueprintInput(input);
  return parseBlueprint({
    id: parsed.id,
    projectId: parsed.projectId,
    revisions: [{ ...parsed.revision }],
    currentRevisionId: parsed.revision.id,
  });
}

export function reviseBlueprint(
  blueprint: Blueprint,
  revision: BlueprintRevisionInput,
  options: ReviseBlueprintOptions,
): Blueprint {
  const current = parseBlueprint(blueprint);
  const parsedRevision = parseBlueprintRevisionInput(revision);
  const parsedOptions = parseReviseBlueprintOptions(options);
  return appendRevisionAsset(
    current,
    parsedRevision,
    parsedOptions.expectedCurrentRevisionId,
    parseBlueprint,
  );
}

export function readBlueprintRevision(
  blueprint: Blueprint,
  revisionId: string,
): BlueprintRevision {
  return readRevisionAsset(
    parseBlueprint(blueprint),
    revisionId,
    "blueprint revision",
  );
}

export function currentBlueprintRevision(
  blueprint: Blueprint,
): BlueprintRevision {
  return currentRevisionAsset(parseBlueprint(blueprint));
}

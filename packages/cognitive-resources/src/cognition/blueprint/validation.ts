/**
 * Runtime validation for blueprint assets.
 *
 * Target-state bounds may reference a spatial frame, but a topological
 * representation cannot carry metric bounds. Relations must name existing
 * components, and every revision belongs to one linear revision chain.
 */

import {
  parseEvidenceRef,
  parseResourceRef,
  type EvidenceRef,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import { parseSpatialBounds } from "@ludensagent/cognitive-resources/spatial";
import { parseValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/validation";
import { parseProjectConstraint } from "@ludensagent/cognitive-resources/cognition/projects/validation";
import { assertLinearRevisionChain } from "@ludensagent/cognitive-resources/cognition/revision-chain";
import {
  collectIds,
  parseEvidenceArray,
  parseExactRevisionRef,
  parseOptionalEvidence,
  parseResourceRefArray,
  parseTypedResourceRef,
  sameResourceRef,
} from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readNonNegativeNumber,
  readOneOf,
  readOptionalString,
  readRecord,
  readStringArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  BLUEPRINT_ATTRIBUTE_KEYS,
  BLUEPRINT_COMPONENT_KEYS,
  BLUEPRINT_INTENT_KEYS,
  BLUEPRINT_KEYS,
  BLUEPRINT_LEVEL_KEYS,
  BLUEPRINT_PROVENANCE_KEYS,
  BLUEPRINT_RELATION_KEYS,
  BLUEPRINT_DETAIL_LEVELS,
  BLUEPRINT_DOMAIN_EXTENSION_KEYS,
  BLUEPRINT_REPRESENTATION_KINDS,
  BLUEPRINT_REVISION_INPUT_KEYS,
  BLUEPRINT_REVISION_KEYS,
  CREATE_BLUEPRINT_INPUT_KEYS,
  REVISE_BLUEPRINT_OPTIONS_KEYS,
  type Blueprint,
  type BlueprintAttribute,
  type BlueprintComponent,
  type BlueprintDetailLevel,
  type BlueprintDomainExtensionRef,
  type BlueprintIntent,
  type BlueprintLevel,
  type BlueprintProvenance,
  type BlueprintRelation,
  type BlueprintRepresentation,
  type BlueprintRevision,
  type BlueprintRevisionInput,
  type CreateBlueprintInput,
  type ReviseBlueprintOptions,
} from "@ludensagent/cognitive-resources/cognition/blueprint/types";
import type { ProjectConstraint } from "@ludensagent/cognitive-resources/cognition/projects/types";
import type { ValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/types";

const MAX_ID_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_KIND_CHARS = 200;
const MAX_ARRAY_ENTRIES = 256;

export function parseBlueprintLevel(
  value: unknown,
  path = "level",
): BlueprintLevel {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_LEVEL_KEYS, path);
  const label = readOptionalString(object, "label", path, MAX_ID_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    index: readNonNegativeInteger(object.index, `${path}.index`),
    ...(object.height === undefined
      ? {}
      : { height: readNonNegativeNumber(object.height, `${path}.height`) }),
    ...(label === undefined ? {} : { label }),
  });
}

export function parseBlueprintRepresentation(
  value: unknown,
  path = "representation",
): BlueprintRepresentation {
  const object = readRecord(value, path);
  const kind = readOneOf(
    object.kind,
    BLUEPRINT_REPRESENTATION_KINDS,
    `${path}.kind`,
  );
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);

  if (kind === "planar-2d") {
    assertKnownKeys(object, ["kind", "frameRef", "note"], path);
    return deepFreeze({
      kind,
      ...(object.frameRef === undefined
        ? {}
        : {
            frameRef: parseResourceRef(
              object.frameRef,
              `${path}.frameRef`,
            ),
          }),
      ...(note === undefined ? {} : { note }),
    });
  }
  if (kind === "layered") {
    assertKnownKeys(object, ["kind", "frameRef", "levels", "note"], path);
    const levels = readBoundedArray(
      object.levels,
      `${path}.levels`,
      MAX_ARRAY_ENTRIES,
    ).map((entry, index) =>
      parseBlueprintLevel(entry, `${path}.levels[${index}]`),
    );
    const levelIds = new Set<string>();
    const levelIndices = new Set<number>();
    levels.forEach((level, index) => {
      if (levelIds.has(level.id)) {
        throw invalid(
          `${path}.levels[${index}].id`,
          "must not repeat another level id",
        );
      }
      if (levelIndices.has(level.index)) {
        throw invalid(
          `${path}.levels[${index}].index`,
          "must not repeat another level index",
        );
      }
      levelIds.add(level.id);
      levelIndices.add(level.index);
    });
    return deepFreeze({
      kind,
      ...(object.frameRef === undefined
        ? {}
        : {
            frameRef: parseResourceRef(
              object.frameRef,
              `${path}.frameRef`,
            ),
          }),
      levels,
      ...(note === undefined ? {} : { note }),
    });
  }
  if (kind === "voxel-3d") {
    assertKnownKeys(object, ["kind", "frameRef", "note"], path);
    return deepFreeze({
      kind,
      frameRef: parseResourceRef(
        object.frameRef,
        `${path}.frameRef`,
      ),
      ...(note === undefined ? {} : { note }),
    });
  }
  if (kind === "continuous-3d") {
    assertKnownKeys(
      object,
      ["kind", "frameRef", "units", "note"],
      path,
    );
    return deepFreeze({
      kind,
      frameRef: parseResourceRef(
        object.frameRef,
        `${path}.frameRef`,
      ),
      units: readBoundedString(object.units, `${path}.units`, 100),
      ...(note === undefined ? {} : { note }),
    });
  }
  if (kind === "extension") {
    assertKnownKeys(
      object,
      [
        "kind",
        "extensionId",
        "schemaId",
        "schemaRevision",
        "frameRef",
        "contentRef",
        "note",
      ],
      path,
    );
    const contentRef =
      object.contentRef === undefined
        ? undefined
        : parseResourceRef(object.contentRef, `${path}.contentRef`);
    if (
      contentRef !== undefined &&
      contentRef.revision === undefined &&
      contentRef.contentHash === undefined
    ) {
      throw invalid(
        `${path}.contentRef`,
        "must carry a revision or contentHash anchor",
      );
    }
    return deepFreeze({
      kind,
      extensionId: readBoundedString(
        object.extensionId,
        `${path}.extensionId`,
        500,
      ),
      schemaId: readBoundedString(
        object.schemaId,
        `${path}.schemaId`,
        500,
      ),
      schemaRevision: readBoundedString(
        object.schemaRevision,
        `${path}.schemaRevision`,
        200,
      ),
      ...(object.frameRef === undefined
        ? {}
        : {
            frameRef: parseResourceRef(
              object.frameRef,
              `${path}.frameRef`,
            ),
          }),
      ...(contentRef === undefined ? {} : { contentRef }),
      ...(note === undefined ? {} : { note }),
    });
  }
  if (kind === "native-geometry") {
    assertKnownKeys(
      object,
      [
        "kind",
        "schemaId",
        "schemaRevision",
        "frameRef",
        "contentRef",
        "note",
      ],
      path,
    );
    return deepFreeze({
      kind,
      schemaId: readBoundedString(
        object.schemaId,
        `${path}.schemaId`,
        500,
      ),
      schemaRevision: readBoundedString(
        object.schemaRevision,
        `${path}.schemaRevision`,
        200,
      ),
      ...(object.frameRef === undefined
        ? {}
        : {
            frameRef: parseResourceRef(
              object.frameRef,
              `${path}.frameRef`,
            ),
          }),
      ...(object.contentRef === undefined
        ? {}
        : {
            contentRef: parseTypedResourceRef(
              object.contentRef,
              "native-geometry",
              `${path}.contentRef`,
            ),
          }),
      ...(note === undefined ? {} : { note }),
    });
  }
  assertKnownKeys(object, ["kind", "nodes", "note"], path);
  return deepFreeze({
    kind: "topological" as const,
    nodes: readStringArray(
      object.nodes,
      `${path}.nodes`,
      MAX_ARRAY_ENTRIES,
      MAX_ID_CHARS,
    ),
    ...(note === undefined ? {} : { note }),
  });
}

export function parseBlueprintAttribute(
  value: unknown,
  path = "attribute",
): BlueprintAttribute {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_ATTRIBUTE_KEYS, path);
  return deepFreeze({
    key: readBoundedString(object.key, `${path}.key`, MAX_ID_CHARS),
    value: readBoundedString(object.value, `${path}.value`, MAX_TEXT_CHARS),
  });
}

export function parseBlueprintComponent(
  value: unknown,
  path = "component",
): BlueprintComponent {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_COMPONENT_KEYS, path);
  const role = readOptionalString(object, "role", path, MAX_ID_CHARS);
  const levelRef = readOptionalString(object, "levelRef", path, MAX_ID_CHARS);
  const attributes =
    object.attributes === undefined
      ? undefined
      : readBoundedArray(
          object.attributes,
          `${path}.attributes`,
          MAX_ARRAY_ENTRIES,
        ).map((entry, index) =>
          parseBlueprintAttribute(entry, `${path}.attributes[${index}]`),
        );
  if (attributes !== undefined) {
    const keys = new Set<string>();
    attributes.forEach((attribute, index) => {
      if (keys.has(attribute.key)) {
        throw invalid(
          `${path}.attributes[${index}].key`,
          "must not repeat another attribute key",
        );
      }
      keys.add(attribute.key);
    });
  }
  const requirementIds =
    object.requirementIds === undefined
      ? undefined
      : readStringArray(
          object.requirementIds,
          `${path}.requirementIds`,
          MAX_ARRAY_ENTRIES,
          MAX_ID_CHARS,
        );
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readBoundedString(object.kind, `${path}.kind`, MAX_KIND_CHARS),
    label: readBoundedString(
      object.label,
      `${path}.label`,
      MAX_TEXT_CHARS,
    ),
    ...(role === undefined ? {} : { role }),
    ...(levelRef === undefined ? {} : { levelRef }),
    ...(object.bounds === undefined
      ? {}
      : { bounds: parseSpatialBounds(object.bounds, `${path}.bounds`) }),
    ...(attributes === undefined ? {} : { attributes }),
    ...(requirementIds === undefined ? {} : { requirementIds }),
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseBlueprintRelation(
  value: unknown,
  path = "relation",
): BlueprintRelation {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_RELATION_KEYS, path);
  const fromComponentId = readBoundedString(
    object.fromComponentId,
    `${path}.fromComponentId`,
    MAX_ID_CHARS,
  );
  const toComponentId = readBoundedString(
    object.toComponentId,
    `${path}.toComponentId`,
    MAX_ID_CHARS,
  );
  if (fromComponentId === toComponentId) {
    throw invalid(
      `${path}.toComponentId`,
      "must not reference the same component as fromComponentId",
    );
  }
  const description = readOptionalString(
    object,
    "description",
    path,
    MAX_TEXT_CHARS,
  );
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readBoundedString(object.kind, `${path}.kind`, MAX_KIND_CHARS),
    fromComponentId,
    toComponentId,
    ...(description === undefined ? {} : { description }),
    ...(object.spatialRelationRef === undefined
      ? {}
      : {
          spatialRelationRef: parseTypedResourceRef(
            object.spatialRelationRef,
            "spatial-relation",
            `${path}.spatialRelationRef`,
          ),
        }),
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseBlueprintIntent(
  value: unknown,
  path = "intent",
): BlueprintIntent {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_INTENT_KEYS, path);
  const requirementIds =
    object.requirementIds === undefined
      ? undefined
      : readStringArray(
          object.requirementIds,
          `${path}.requirementIds`,
          MAX_ARRAY_ENTRIES,
          MAX_ID_CHARS,
        );
  return deepFreeze({
    statement: readBoundedString(
      object.statement,
      `${path}.statement`,
      MAX_TEXT_CHARS,
    ),
    ...(requirementIds === undefined ? {} : { requirementIds }),
    ...(object.designRef === undefined
      ? {}
      : {
          designRef: parseExactRevisionRef(
            object.designRef,
            "design",
            `${path}.designRef`,
          ),
        }),
    ...(object.designAlternativeId === undefined
      ? {}
      : {
          designAlternativeId: readBoundedString(
            object.designAlternativeId,
            `${path}.designAlternativeId`,
            MAX_ID_CHARS,
          ),
        }),
  });
}

export function parseBlueprintProvenance(
  value: unknown,
  path = "provenance",
): BlueprintProvenance {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_PROVENANCE_KEYS, path);
  return deepFreeze({
    recordedAt: readNonNegativeInteger(
      object.recordedAt,
      `${path}.recordedAt`,
    ),
    ...(object.designRef === undefined
      ? {}
      : {
          designRef: parseExactRevisionRef(
            object.designRef,
            "design",
            `${path}.designRef`,
          ),
        }),
    ...(object.designAlternativeId === undefined
      ? {}
      : {
          designAlternativeId: readBoundedString(
            object.designAlternativeId,
            `${path}.designAlternativeId`,
            MAX_ID_CHARS,
          ),
        }),
    requirementIds: readStringArray(
      object.requirementIds,
      `${path}.requirementIds`,
      MAX_ARRAY_ENTRIES,
      MAX_ID_CHARS,
    ),
    spatialRefs: parseResourceRefArray(
      object.spatialRefs,
      `${path}.spatialRefs`,
    ),
    knowledgeRefs: parseResourceRefArray(
      object.knowledgeRefs,
      `${path}.knowledgeRefs`,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

function assertComponentBounds(
  component: BlueprintComponent,
  representation: BlueprintRepresentation,
  path: string,
): void {
  if (component.bounds === undefined) {
    return;
  }
  if (representation.kind === "topological") {
    throw invalid(
      `${path}.bounds`,
      "must be absent for a topological representation",
    );
  }
  // Metric representations expose an optional frame. A component may carry
  // its own frame when the representation omits one.
  const frameRef =
    "frameRef" in representation ? representation.frameRef : undefined;
  if (frameRef === undefined) {
    return;
  }
  const boundsFrame = component.bounds.frameRef;
  if (
    boundsFrame.providerId !== frameRef.providerId ||
    boundsFrame.resourceType !== frameRef.resourceType ||
    boundsFrame.resourceId !== frameRef.resourceId ||
    boundsFrame.revision !== frameRef.revision ||
    boundsFrame.contentHash !== frameRef.contentHash
  ) {
    throw invalid(
      `${path}.bounds.frameRef`,
      "must match the representation frameRef",
    );
  }
}

function assertDesignBasis(
  intent: BlueprintIntent,
  provenance: BlueprintProvenance,
  path: string,
): void {
  const intentHasRef = intent.designRef !== undefined;
  const intentHasAlternative = intent.designAlternativeId !== undefined;
  if (intentHasRef !== intentHasAlternative) {
    throw invalid(
      `${path}.intent.designRef`,
      "and designAlternativeId must be present together",
    );
  }
  const provenanceHasRef = provenance.designRef !== undefined;
  const provenanceHasAlternative =
    provenance.designAlternativeId !== undefined;
  if (provenanceHasRef !== provenanceHasAlternative) {
    throw invalid(
      `${path}.provenance.designRef`,
      "and designAlternativeId must be present together",
    );
  }
  if (intentHasRef) {
    if (!provenanceHasRef) {
      throw invalid(
        `${path}.provenance.designRef`,
        "must be present when the intent names a design",
      );
    }
    if (!sameResourceRef(intent.designRef, provenance.designRef)) {
      throw invalid(
        `${path}.provenance.designRef`,
        "must match the intent designRef",
      );
    }
    if (intent.designAlternativeId !== provenance.designAlternativeId) {
      throw invalid(
        `${path}.provenance.designAlternativeId`,
        "must match the intent designAlternativeId",
      );
    }
  }
  if (intent.requirementIds !== undefined) {
    const provenanceIds = new Set(provenance.requirementIds);
    for (const requirementId of intent.requirementIds) {
      if (!provenanceIds.has(requirementId)) {
        throw invalid(
          `${path}.provenance.requirementIds`,
          `must include intent requirement ${requirementId}`,
        );
      }
    }
  }
}

export function parseBlueprintDomainExtension(
  value: unknown,
  path = "domainExtension",
): BlueprintDomainExtensionRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_DOMAIN_EXTENSION_KEYS, path);
  return deepFreeze({
    domainId: readBoundedString(object.domainId, `${path}.domainId`, 500),
    schemaRevision: readBoundedString(
      object.schemaRevision,
      `${path}.schemaRevision`,
      200,
    ),
  });
}

interface BlueprintRevisionBody {
  readonly id: string;
  readonly revision: string;
  readonly intent: BlueprintIntent;
  readonly components: readonly BlueprintComponent[];
  readonly relations: readonly BlueprintRelation[];
  readonly constraints: readonly ProjectConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly representation: BlueprintRepresentation;
  readonly domainExtension?: BlueprintDomainExtensionRef;
  readonly detailLevel?: BlueprintDetailLevel;
  readonly provenance: BlueprintProvenance;
  readonly createdAt: number;
}

function parseRevisionBody(
  object: Record<string, unknown>,
  path: string,
): BlueprintRevisionBody {
  const intent = parseBlueprintIntent(object.intent, `${path}.intent`);
  const components = readBoundedArray(
    object.components,
    `${path}.components`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseBlueprintComponent(entry, `${path}.components[${index}]`),
  );
  const componentById = collectIds(
    components,
    `${path}.components`,
    "component",
  );
  const relations = readBoundedArray(
    object.relations ?? [],
    `${path}.relations`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseBlueprintRelation(entry, `${path}.relations[${index}]`),
  );
  collectIds(relations, `${path}.relations`, "relation");
  relations.forEach((relation, index) => {
    for (const side of ["fromComponentId", "toComponentId"] as const) {
      if (!componentById.has(relation[side])) {
        throw invalid(
          `${path}.relations[${index}].${side}`,
          `references unknown component ${relation[side]}`,
        );
      }
    }
  });
  const constraints: readonly ProjectConstraint[] = readBoundedArray(
    object.constraints ?? [],
    `${path}.constraints`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectConstraint(entry, `${path}.constraints[${index}]`),
  );
  collectIds(constraints, `${path}.constraints`, "constraint");
  const validation: readonly ValidationCondition[] = readBoundedArray(
    object.validation ?? [],
    `${path}.validation`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseValidationCondition(entry, `${path}.validation[${index}]`),
  );
  collectIds(validation, `${path}.validation`, "validation condition");
  const representation = parseBlueprintRepresentation(
    object.representation,
    `${path}.representation`,
  );
  components.forEach((component, index) =>
    assertComponentBounds(
      component,
      representation,
      `${path}.components[${index}]`,
    ),
  );
  const levelIds =
    representation.kind === "layered"
      ? new Set(representation.levels.map((level) => level.id))
      : undefined;
  components.forEach((component, index) => {
    if (levelIds === undefined) {
      if (component.levelRef !== undefined) {
        throw invalid(
          `${path}.components[${index}].levelRef`,
          "must be absent for non-layered representations",
        );
      }
      return;
    }
    if (component.levelRef === undefined) {
      throw invalid(
        `${path}.components[${index}].levelRef`,
        "must be present for a layered representation",
      );
    }
    if (!levelIds.has(component.levelRef)) {
      throw invalid(
        `${path}.components[${index}].levelRef`,
        `references unknown level ${component.levelRef}`,
      );
    }
  });
  const domainExtension =
    object.domainExtension === undefined
      ? undefined
      : parseBlueprintDomainExtension(
          object.domainExtension,
          `${path}.domainExtension`,
        );
  const detailLevel =
    object.detailLevel === undefined
      ? undefined
      : readOneOf(
          object.detailLevel,
          BLUEPRINT_DETAIL_LEVELS,
          `${path}.detailLevel`,
        );
  const provenance = parseBlueprintProvenance(
    object.provenance,
    `${path}.provenance`,
  );
  assertDesignBasis(intent, provenance, path);

  return {
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(
      object.revision,
      `${path}.revision`,
      MAX_ID_CHARS,
    ),
    intent,
    components,
    relations,
    constraints,
    validation,
    representation,
    ...(domainExtension === undefined ? {} : { domainExtension }),
    ...(detailLevel === undefined ? {} : { detailLevel }),
    provenance,
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
  };
}

export function parseBlueprintRevision(
  value: unknown,
  path = "revision",
): BlueprintRevision {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_REVISION_KEYS, path);
  const body = parseRevisionBody(object, path);
  const supersedes =
    object.supersedes === undefined
      ? undefined
      : readBoundedString(
          object.supersedes,
          `${path}.supersedes`,
          MAX_ID_CHARS,
        );
  return deepFreeze({
    ...body,
    ...(supersedes === undefined ? {} : { supersedes }),
  });
}

export function parseBlueprintRevisionInput(
  value: unknown,
  path = "revision",
): BlueprintRevisionInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_REVISION_INPUT_KEYS, path);
  return deepFreeze(parseRevisionBody(object, path));
}

export function parseBlueprint(
  value: unknown,
  path = "blueprint",
): Blueprint {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLUEPRINT_KEYS, path);
  const revisions = readBoundedArray(
    object.revisions,
    `${path}.revisions`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseBlueprintRevision(entry, `${path}.revisions[${index}]`),
  );
  const currentRevisionId = readBoundedString(
    object.currentRevisionId,
    `${path}.currentRevisionId`,
    MAX_ID_CHARS,
  );
  assertLinearRevisionChain(revisions, currentRevisionId, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
    revisions,
    currentRevisionId,
  });
}

export function parseCreateBlueprintInput(
  value: unknown,
  path = "blueprint",
): CreateBlueprintInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, CREATE_BLUEPRINT_INPUT_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
    revision: parseBlueprintRevisionInput(
      object.revision,
      `${path}.revision`,
    ),
  });
}

export function parseReviseBlueprintOptions(
  value: unknown,
  path = "options",
): ReviseBlueprintOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, REVISE_BLUEPRINT_OPTIONS_KEYS, path);
  return deepFreeze({
    expectedCurrentRevisionId: readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    ),
  });
}

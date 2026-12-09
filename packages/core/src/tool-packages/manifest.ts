import { createHash } from "node:crypto";

import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import {
  isNonEmptyString,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { isToolName } from "@ludensagent/core/tools/registry.ts";
import { ToolPackageError } from "@ludensagent/core/tool-packages/errors.ts";
import {
  TOOL_PACKAGE_LIMITS,
  type ToolPackage,
  type ToolPackageDocument,
  type ToolPackageDocumentDescriptor,
  type ToolPackageDocumentInput,
  type ToolPackageDocumentSection,
  type ToolPackageManifest,
  type ToolPackageManifestInput,
} from "@ludensagent/core/tool-packages/types.ts";

const PACKAGE_ID_PATTERN = /^[a-z][a-z0-9_-]*$/;
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const tokenEstimator = createTokenEstimator();

function invalid(message: string): never {
  throw new ToolPackageError("invalid_package", message);
}

function requireString(
  value: unknown,
  label: string,
  maxChars: number
): string {
  if (!isNonEmptyString(value) || value.trim().length === 0) {
    invalid(`${label} must be a non-empty string`);
  }
  if (value.length > maxChars) {
    invalid(`${label} must be at most ${maxChars} characters`);
  }
  return value;
}

function requireTrimmedString(
  value: unknown,
  label: string,
  maxChars: number
): string {
  const text = requireString(value, label, maxChars);
  if (text !== text.trim()) {
    invalid(`${label} must not have leading or trailing whitespace`);
  }
  return text;
}

function requirePattern(
  value: unknown,
  label: string,
  pattern: RegExp,
  maxChars: number
): string {
  const text = requireTrimmedString(value, label, maxChars);
  if (!pattern.test(text)) {
    invalid(`${label} has an invalid format`);
  }
  return text;
}

function requireTokenBound(
  value: string,
  label: string,
  maxTokens: number
): string {
  if (tokenEstimator.estimateText(value) > maxTokens) {
    invalid(`${label} must be at most ${maxTokens} estimated tokens`);
  }
  return value;
}

function hashOf(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

function uniqueStrings(
  values: readonly string[],
  label: string
): readonly string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      invalid(`${label} must not contain duplicates`);
    }
    seen.add(value);
  }
  return values;
}

function parseDocumentHeader(
  value: Record<string, unknown>,
  label: string,
  seenIds: Set<string>
): { id: string; title: string } {
  const id = requirePattern(
    value.id,
    `${label}.id`,
    DOCUMENT_ID_PATTERN,
    TOOL_PACKAGE_LIMITS.maxIdChars
  );
  if (seenIds.has(id)) {
    invalid(`${label} has duplicate id ${id}`);
  }
  seenIds.add(id);
  return {
    id,
    title: requireString(
      value.title,
      `${label}.title`,
      TOOL_PACKAGE_LIMITS.maxTitleChars
    ),
  };
}

function parseSection(
  value: unknown,
  documentId: string,
  index: number,
  seenIds: Set<string>
): ToolPackageDocumentSection {
  if (!isRecord(value)) {
    invalid(`document ${documentId} section ${index} must be an object`);
  }
  const id = requirePattern(
    value.id,
    `document ${documentId} section ${index} id`,
    DOCUMENT_ID_PATTERN,
    TOOL_PACKAGE_LIMITS.maxIdChars
  );
  if (seenIds.has(id)) {
    invalid(`document ${documentId} has duplicate section id ${id}`);
  }
  seenIds.add(id);
  return {
    id,
    title: requireString(
      value.title,
      `document ${documentId} section ${id} title`,
      TOOL_PACKAGE_LIMITS.maxSectionTitleChars
    ),
    content: requireString(
      value.content,
      `document ${documentId} section ${id} content`,
      TOOL_PACKAGE_LIMITS.maxPackageContentChars
    ),
  };
}

function parseDocument(
  value: unknown,
  index: number,
  seenIds: Set<string>,
  budget: { remainingChars: number }
): ToolPackageDocument {
  if (!isRecord(value)) {
    invalid(`documents[${index}] must be an object`);
  }
  const { id, title } = parseDocumentHeader(
    value,
    `documents[${index}]`,
    seenIds
  );

  if (!Array.isArray(value.sections) || value.sections.length === 0) {
    invalid(`document ${id} must have at least one section`);
  }
  if (value.sections.length > TOOL_PACKAGE_LIMITS.maxSectionsPerDocument) {
    invalid(
      `document ${id} must have at most ${TOOL_PACKAGE_LIMITS.maxSectionsPerDocument} sections`
    );
  }
  const sectionIds = new Set<string>();
  const sections = value.sections.map((section, sectionIndex) =>
    parseSection(section, id, sectionIndex, sectionIds)
  );
  for (const section of sections) {
    budget.remainingChars -= section.content.length;
    if (budget.remainingChars < 0) {
      invalid(
        `package document content exceeds ${TOOL_PACKAGE_LIMITS.maxPackageContentChars} characters`
      );
    }
  }
  return {
    id,
    title,
    sections,
    contentHash: hashOf({ id, title, sections }),
  };
}

function parseTags(value: unknown): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!isStringArray(value)) {
    invalid("manifest.tags must be a string array");
  }
  if (value.length > TOOL_PACKAGE_LIMITS.maxTags) {
    invalid(
      `manifest.tags must have at most ${TOOL_PACKAGE_LIMITS.maxTags} entries`
    );
  }
  for (const tag of uniqueStrings(value, "manifest.tags")) {
    if (tag.trim().length === 0) {
      invalid("manifest.tags must not contain empty tags");
    }
    if (tag.length > TOOL_PACKAGE_LIMITS.maxTagChars) {
      invalid(
        `manifest.tags entries must be at most ${TOOL_PACKAGE_LIMITS.maxTagChars} characters`
      );
    }
  }
  return [...value];
}

function parseToolNames(value: unknown): readonly string[] {
  if (!isStringArray(value)) {
    invalid("manifest.toolNames must be a string array");
  }
  if (value.length > TOOL_PACKAGE_LIMITS.maxToolNames) {
    invalid(
      `manifest.toolNames must have at most ${TOOL_PACKAGE_LIMITS.maxToolNames} entries`
    );
  }
  for (const name of uniqueStrings(value, "manifest.toolNames")) {
    if (!isToolName(name)) {
      invalid(`manifest.toolNames contains an invalid tool name: ${name}`);
    }
  }
  return [...value];
}

type ParsedManifest = Omit<
  ToolPackageManifestInput,
  "tags" | "documents"
> & {
  readonly tags: readonly string[];
  readonly documents: readonly ToolPackageDocumentDescriptor[];
};

function parseManifest(value: unknown): ParsedManifest {
  if (!isRecord(value)) {
    invalid("manifest must be an object");
  }
  const id = requirePattern(
    value.id,
    "manifest.id",
    PACKAGE_ID_PATTERN,
    TOOL_PACKAGE_LIMITS.maxIdChars
  );
  const version = requireTrimmedString(
    value.version,
    "manifest.version",
    TOOL_PACKAGE_LIMITS.maxVersionChars
  );
  const title = requireString(
    value.title,
    "manifest.title",
    TOOL_PACKAGE_LIMITS.maxTitleChars
  );
  const description = requireTokenBound(
    requireString(
      value.description,
      "manifest.description",
      TOOL_PACKAGE_LIMITS.maxDescriptionChars
    ),
    "manifest.description",
    TOOL_PACKAGE_LIMITS.maxDescriptionTokens
  );
  const quickGuide = requireTokenBound(
    requireString(
      value.quickGuide,
      "manifest.quickGuide",
      TOOL_PACKAGE_LIMITS.maxQuickGuideChars
    ),
    "manifest.quickGuide",
    TOOL_PACKAGE_LIMITS.maxQuickGuideTokens
  );
  const guideOnly = value.guideOnly;
  if (guideOnly !== undefined && typeof guideOnly !== "boolean") {
    invalid("manifest.guideOnly must be a boolean");
  }
  const toolNames = parseToolNames(value.toolNames);
  if (toolNames.length === 0 && guideOnly !== true) {
    invalid(
      "manifest.toolNames may be empty only when guideOnly is explicitly true"
    );
  }
  if (toolNames.length > 0 && guideOnly === true) {
    invalid(
      "manifest.guideOnly packages must not contribute tools; omit guideOnly for a tool package"
    );
  }
  if (!Array.isArray(value.documents)) {
    invalid("manifest.documents must be an array");
  }
  if (value.documents.length > TOOL_PACKAGE_LIMITS.maxDocuments) {
    invalid(
      `manifest.documents must have at most ${TOOL_PACKAGE_LIMITS.maxDocuments} entries`
    );
  }
  const descriptorIds = new Set<string>();
  const documents = value.documents.map((descriptor, index) => {
    if (!isRecord(descriptor)) {
      invalid(`manifest.documents[${index}] must be an object`);
    }
    return parseDocumentHeader(
      descriptor,
      `manifest.documents[${index}]`,
      descriptorIds
    );
  });
  return {
    id,
    version,
    title,
    description,
    tags: parseTags(value.tags),
    toolNames,
    quickGuide,
    ...(guideOnly === true ? { guideOnly: true } : {}),
    documents,
  };
}

/**
 * Validates trusted composition input and returns an immutable package.
 *
 * The validator rejects paths, handlers, and executable references: a package
 * can only name tools that are already registered elsewhere.
 */
export function defineToolPackage(input: unknown): ToolPackage {
  if (!isRecord(input)) {
    invalid("package input must be an object");
  }
  const manifest = parseManifest(input.manifest);
  if (!Array.isArray(input.documents)) {
    invalid("documents must be an array");
  }
  if (input.documents.length > TOOL_PACKAGE_LIMITS.maxDocuments) {
    invalid(
      `documents must have at most ${TOOL_PACKAGE_LIMITS.maxDocuments} entries`
    );
  }
  const contentBudget = {
    remainingChars: TOOL_PACKAGE_LIMITS.maxPackageContentChars,
  };
  const documentIds = new Set<string>();
  const documents = input.documents.map((document, index) =>
    parseDocument(document, index, documentIds, contentBudget)
  );

  const { documents: declaredDescriptors, ...manifestFields } = manifest;
  if (documents.length !== declaredDescriptors.length) {
    invalid("manifest.documents must describe every package document");
  }
  const descriptors = new Map(
    declaredDescriptors.map((descriptor) => [descriptor.id, descriptor])
  );
  for (const document of documents) {
    const descriptor = descriptors.get(document.id);
    if (descriptor === undefined) {
      invalid(
        `manifest.documents is missing descriptor for document ${document.id}`
      );
    }
    if (descriptor.title !== document.title) {
      invalid(
        `manifest.documents title mismatch for document ${document.id}`
      );
    }
  }

  const normalizedManifest: ToolPackageManifest = {
    ...manifestFields,
    documents: documents.map((document) => ({
      id: document.id,
      title: document.title,
    })),
  };
  const contentHash = hashOf({
    manifest: normalizedManifest,
    documents: documents.map((document) => ({
      id: document.id,
      contentHash: document.contentHash,
    })),
  });

  return {
    manifest: normalizedManifest,
    documents,
    contentHash,
  };
}

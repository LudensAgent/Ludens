import { createHash, randomUUID } from "node:crypto";

import type { DocumentReference } from "@ludensagent/core/session/types.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { ResourceRef } from "@ludensagent/core/extensions/types.ts";
import type {
  RegisteredTool,
  ToolCallContext,
} from "@ludensagent/core/tools/types.ts";
import type { ResearchEvidenceReceipt } from "@ludensagent/core/subagents/types.ts";

const DEFAULT_MAX_EXCERPT_CHARS = 400;
const DEFAULT_MAX_REFERENCES = 64;
const DOCUMENT_SOURCES: ReadonlySet<string> = new Set([
  "skill",
  "knowledge",
  "file",
]);

export interface EvidenceLedgerOptions {
  maxEvidenceItems: number;
  maxExcerptChars?: number;
  maxReferences?: number;
  clock?: () => number;
  generateId?: () => string;
}

export interface EvidenceLedger {
  /**
   * Stages evidence for one completed tool result. IDs become visible to the
   * report tool only after the Tool batch commit calls `commitToolCalls`.
   */
  recordToolResult(input: {
    toolName: string;
    toolCallId: string;
    content: string;
    metadata?: Record<string, unknown>;
    args: Record<string, unknown>;
  }): string[];

  /** Promotes staged results after their Tool messages are persisted. */
  commitToolCalls(toolCallIds: readonly string[]): number;

  recordSuppliedContext(
    excerpt: string
  ): ResearchEvidenceReceipt | undefined;

  get(id: string): ResearchEvidenceReceipt | undefined;
  list(): ResearchEvidenceReceipt[];
  references(): DocumentReference[];
}

interface PendingResult {
  receipt: ResearchEvidenceReceipt;
  references: DocumentReference[];
}

function hashContent(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function copyReceipt(
  receipt: ResearchEvidenceReceipt
): ResearchEvidenceReceipt {
  return {
    ...receipt,
    ...(receipt.ref === undefined ? {} : { ref: { ...receipt.ref } }),
  };
}

function readReferences(
  value: unknown,
  maxReferences: number
): DocumentReference[] {
  if (!isRecord(value) || !Array.isArray(value.references)) {
    return [];
  }
  const found: DocumentReference[] = [];
  for (const item of value.references.slice(0, maxReferences * 4)) {
    if (!isRecord(item)) {
      continue;
    }
    if (
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.documentId) ||
      !isNonEmptyString(item.contentHash) ||
      typeof item.source !== "string" ||
      !DOCUMENT_SOURCES.has(item.source)
    ) {
      continue;
    }
    found.push({
      id: item.id,
      source: item.source as DocumentReference["source"],
      documentId: item.documentId,
      contentHash: item.contentHash,
      ...(isNonEmptyString(item.section) ? { section: item.section } : {}),
      ...(isNonEmptyString(item.version) ? { version: item.version } : {}),
      ...(isNonEmptyString(item.summary) ? { summary: item.summary } : {}),
      ...(isNonEmptyString(item.relevance)
        ? { relevance: item.relevance }
        : {}),
    });
  }
  return found;
}

/** Extracts a validated `ResourceRef` from runtime metadata or Tool Result JSON. */
function parseResourceRef(value: unknown): ResourceRef | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    !isNonEmptyString(value.providerId) ||
    !isNonEmptyString(value.documentId)
  ) {
    return undefined;
  }
  return {
    providerId: value.providerId,
    documentId: value.documentId,
    ...(isNonEmptyString(value.version) ? { version: value.version } : {}),
    ...(isNonEmptyString(value.section) ? { section: value.section } : {}),
    ...(isNonEmptyString(value.contentHash)
      ? { contentHash: value.contentHash }
      : {}),
  };
}

/** Uses the resolved ref from runtime metadata or Tool Result, never model arguments. */
function resolvedRef(value: unknown): ResourceRef | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return parseResourceRef(value.ref);
}

function observedAt(value: unknown): number | undefined {
  if (!isRecord(value) || !isRecord(value.entry)) {
    return undefined;
  }
  const createdAt = value.entry.createdAt;
  return typeof createdAt === "number" && Number.isFinite(createdAt)
    ? createdAt
    : undefined;
}

function exposureFor(
  toolName: string
): ResearchEvidenceReceipt["exposure"] {
  if (toolName === "resource__read") {
    return "section";
  }
  if (toolName === "resource__query" || toolName === "capability__list") {
    return "snippet";
  }
  return "tool_result";
}

function withEvidenceIds(content: string, ids: readonly string[]): string {
  if (ids.length === 0) {
    return `${content}\nEvidence budget reached; cite only earlier IDs.`;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (isPlainObject(parsed)) {
      return JSON.stringify({ ...parsed, evidenceIds: ids });
    }
  } catch {
    // Non-JSON content gets a bounded textual suffix instead.
  }
  return `${content}\nEvidence IDs: ${ids.join(", ")}`;
}

/**
 * Runtime-owned evidence ledger. IDs are allocated only for material the
 * child actually received and that was later committed to its Transcript:
 * completed Tool results and explicitly supplied context. References, hashes,
 * and exposure labels are derived from Tool Results, never from model
 * arguments.
 */
export function createEvidenceLedger(
  options: EvidenceLedgerOptions
): EvidenceLedger {
  if (!isRecord(options)) {
    throw new TypeError("evidence ledger options must be an object");
  }
  if (!isPositiveInteger(options.maxEvidenceItems)) {
    throw new RangeError("maxEvidenceItems must be a positive integer");
  }
  const maxExcerptChars =
    options.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  if (!isNonNegativeInteger(maxExcerptChars)) {
    throw new RangeError("maxExcerptChars must be a non-negative integer");
  }
  const maxReferences =
    options.maxReferences ?? DEFAULT_MAX_REFERENCES;
  if (!isPositiveInteger(maxReferences)) {
    throw new RangeError("maxReferences must be a positive integer");
  }
  const clock = options.clock ?? (() => Date.now());
  if (typeof clock !== "function") {
    throw new TypeError("clock must be a function");
  }
  const generateId =
    options.generateId ?? (() => `ev_${randomUUID()}`);
  if (typeof generateId !== "function") {
    throw new TypeError("generateId must be a function");
  }

  const pending = new Map<string, PendingResult>();
  const receipts: ResearchEvidenceReceipt[] = [];
  const byId = new Map<string, ResearchEvidenceReceipt>();
  const references = new Map<string, DocumentReference>();
  let issued = 0;

  const addReference = (reference: DocumentReference): void => {
    if (references.size >= maxReferences) {
      return;
    }
    if (!references.has(reference.id)) {
      references.set(reference.id, { ...reference });
    }
  };

  const buildReceipt = (
    input: Omit<
      ResearchEvidenceReceipt,
      "id" | "retrievedAt" | "excerpt"
    > & { excerpt: string }
  ): ResearchEvidenceReceipt => ({
    id: generateId(),
    ...input,
    excerpt:
      input.excerpt.length <= maxExcerptChars
        ? input.excerpt
        : `${input.excerpt.slice(0, Math.max(0, maxExcerptChars - 3))}...`,
    retrievedAt: clock(),
  });

  const commit = (receipt: ResearchEvidenceReceipt): void => {
    receipts.push(receipt);
    byId.set(receipt.id, receipt);
  };

  return {
    recordToolResult(input) {
      if (!isRecord(input) || !isNonEmptyString(input.content)) {
        return [];
      }
      if (issued >= options.maxEvidenceItems) {
        return [];
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.content);
      } catch {
        parsed = undefined;
      }
      // Prefer runtime-only `ResourceToolResultMetadata` (resolvedRef/references)
      // when present, falling back to unprojected JSON content for custom tools.
      const refFromMetadata = isRecord(input.metadata)
        ? parseResourceRef(input.metadata.resolvedRef)
        : undefined;
      const ref = refFromMetadata ?? resolvedRef(parsed);
      const observed = observedAt(parsed);
      const metadataReferences = readReferences(input.metadata, maxReferences);
      const extractedReferences =
        metadataReferences.length > 0
          ? metadataReferences
          : readReferences(parsed, maxReferences);
      const receipt = buildReceipt({
        source: "tool_result",
        exposure: exposureFor(input.toolName),
        toolCallId: input.toolCallId,
        ...(ref === undefined ? {} : { ref }),
        ...(observed === undefined ? {} : { observedAt: observed }),
        contentHash: hashContent(input.content),
        excerpt: input.content,
      });
      pending.set(input.toolCallId, {
        receipt,
        references: extractedReferences,
      });
      issued += 1;
      return [receipt.id];
    },

    commitToolCalls(toolCallIds) {
      let committed = 0;
      for (const toolCallId of toolCallIds) {
        const staged = pending.get(toolCallId);
        if (staged === undefined) {
          continue;
        }
        pending.delete(toolCallId);
        commit(staged.receipt);
        for (const reference of staged.references) {
          addReference(reference);
        }
        committed += 1;
      }
      return committed;
    },

    recordSuppliedContext(excerpt) {
      if (!isNonEmptyString(excerpt) || issued >= options.maxEvidenceItems) {
        return undefined;
      }
      const receipt = buildReceipt({
        source: "supplied_context",
        exposure: "supplied_excerpt",
        contentHash: hashContent(excerpt),
        excerpt,
      });
      commit(receipt);
      issued += 1;
      return receipt;
    },

    get(id) {
      const receipt = byId.get(id);
      return receipt === undefined ? undefined : copyReceipt(receipt);
    },

    list() {
      return receipts.map(copyReceipt);
    },

    references() {
      return [...references.values()].map((reference) => ({
        ...reference,
      }));
    },
  };
}

/**
 * Wraps completed child tool results with runtime evidence IDs. It does not
 * create evidence for failed or cancelled calls, and it never registers the
 * private report tool. Staged evidence becomes citable only after the batch
 * commit invokes `commitToolCalls`.
 */
export function attachEvidence(
  tools: readonly RegisteredTool[],
  ledger: EvidenceLedger,
  isReportTool: (name: string) => boolean
): RegisteredTool[] {
  return tools.map((tool) => {
    if (isReportTool(tool.name)) {
      return tool;
    }
    return {
      ...tool,
      handler: async (args, context: ToolCallContext) => {
        const result = await tool.handler(args, context);
        if (result.status !== "completed") {
          return result;
        }
        const ids = ledger.recordToolResult({
          toolName: tool.name,
          toolCallId: context.toolCallId,
          content: result.content,
          ...(result.metadata === undefined
            ? {}
            : { metadata: result.metadata }),
          args,
        });
        return {
          ...result,
          content: withEvidenceIds(result.content, ids),
        };
      },
    };
  });
}

/**
 * Dependency-free Markdown structure parser for Knowledge ingestion.
 *
 * It preserves heading hierarchy, tables, lists, fenced code blocks, and
 * original order. Content is split into bounded chunks at block boundaries;
 * a single oversized block (for example a long table or code block) is kept
 * whole rather than cut through its semantics. Files are read by the caller:
 * fetching and parsing are deliberately separate.
 */

import { knowledgeHash } from "@ludensagent/cognitive-resources/knowledge/hash";
import {
  KnowledgeParseError,
  KNOWLEDGE_PARSER_VERSION,
} from "@ludensagent/cognitive-resources/knowledge/ingestion";
import type {
  ParsedKnowledgeChunk,
  ParsedKnowledgeDocument,
  ParsedKnowledgeSection,
} from "@ludensagent/cognitive-resources/knowledge/ingestion";

const MAX_CHUNK_CHARS = 1_200;
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const OPEN_FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_PATTERN = /^(`{3,}|~{3,})\s*$/;

interface FenceStep {
  readonly fence: string | undefined;
  readonly inside: boolean;
}

/**
 * Shared fence state machine. Only a marker-only closing fence can close an
 * open block; an info string such as ```js inside a fence is content.
 */
function advanceFence(
  line: string,
  fence: string | undefined,
): FenceStep {
  if (fence !== undefined) {
    const close = CLOSE_FENCE_PATTERN.exec(line.trim());
    if (close !== null) {
      const marker = close[1];
      if (marker[0] === fence[0] && marker.length >= fence.length) {
        return { fence: undefined, inside: true };
      }
    }
    return { fence, inside: true };
  }
  const open = OPEN_FENCE_PATTERN.exec(line);
  return open === null
    ? { fence: undefined, inside: false }
    : { fence: open[2], inside: true };
}

export interface MarkdownParseOptions {
  readonly title?: string;
  readonly parserVersion?: number;
}

interface SectionDraft {
  readonly headingPath: readonly string[];
  readonly parentOrderIndex?: number;
  readonly lines: readonly string[];
}

function charCount(value: string): number {
  return Array.from(value).length;
}

function splitBlocks(lines: readonly string[]): readonly string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | undefined;

  for (const line of lines) {
    const step = advanceFence(line, fence);
    fence = step.fence;
    if (step.inside) {
      current.push(line);
      continue;
    }
    if (line.trim().length === 0) {
      if (current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) {
    blocks.push(current.join("\n"));
  }
  return blocks
    .map((block) => block.replace(/^\n+|\n+$/g, ""))
    .filter((block) => block.length > 0);
}

function chunkBlocks(blocks: readonly string[]): readonly string[] {
  const chunks: string[] = [];
  let current = "";

  for (const block of blocks) {
    if (current.length === 0) {
      current = block;
      continue;
    }
    if (charCount(current) + 2 + charCount(block) <= MAX_CHUNK_CHARS) {
      current = `${current}\n\n${block}`;
      continue;
    }
    chunks.push(current);
    current = block;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function parseChunks(bodyLines: readonly string[]): readonly ParsedKnowledgeChunk[] {
  return chunkBlocks(splitBlocks(bodyLines)).map((content, orderIndex) => ({
    orderIndex,
    content,
    contentHash: knowledgeHash(content),
    charCount: charCount(content),
  }));
}

/**
 * Parses a Markdown document into sections and bounded chunks. Throws
 * `KnowledgeParseError` for empty content or a malformed structure; a parser
 * failure must never be stored as an empty document.
 */
export function parseMarkdownDocument(
  content: string,
  options: MarkdownParseOptions = {},
): ParsedKnowledgeDocument {
  if (typeof content !== "string") {
    throw new KnowledgeParseError("document content must be a string");
  }
  const normalized = content.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) {
    throw new KnowledgeParseError("document content must be non-empty");
  }

  const sections: SectionDraft[] = [];
  const headingStack: {
    readonly level: number;
    readonly text: string;
    readonly sectionIndex: number;
  }[] = [];
  let currentLines: string[] = [];
  let currentHeadingPath: readonly string[] = [];
  let currentParentOrderIndex: number | undefined;
  let fence: string | undefined;
  let firstH1: string | undefined;

  const flush = (): void => {
    if (
      currentHeadingPath.length > 0 ||
      currentLines.some((line) => line.trim().length > 0)
    ) {
      sections.push({
        headingPath: currentHeadingPath,
        ...(currentParentOrderIndex === undefined
          ? {}
          : { parentOrderIndex: currentParentOrderIndex }),
        lines: currentLines,
      });
    }
    currentLines = [];
  };

  for (const line of normalized.split("\n")) {
    const step = advanceFence(line, fence);
    fence = step.fence;
    if (step.inside) {
      currentLines.push(line);
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(line);
    if (headingMatch !== null) {
      flush();
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      if (level === 1 && firstH1 === undefined) {
        firstH1 = text;
      }
      let last = headingStack[headingStack.length - 1];
      while (last !== undefined && last.level >= level) {
        headingStack.pop();
        last = headingStack[headingStack.length - 1];
      }
      const sectionIndex = sections.length;
      currentParentOrderIndex = last?.sectionIndex;
      headingStack.push({ level, text, sectionIndex });
      currentHeadingPath = headingStack.map((entry) => entry.text);
      currentLines = [line];
      continue;
    }
    currentLines.push(line);
  }
  flush();

  const parsedSections: ParsedKnowledgeSection[] = sections.map(
    (section, orderIndex) => {
      const sectionContent = section.lines
        .join("\n")
        .replace(/^\n+|\n+$/g, "");
      const startsWithHeading =
        section.lines.length > 0 &&
        HEADING_PATTERN.test(section.lines[0]);
      const bodyLines = startsWithHeading
        ? section.lines.slice(1)
        : section.lines;
      return {
        headingPath: section.headingPath,
        ...(section.parentOrderIndex === undefined
          ? {}
          : { parentOrderIndex: section.parentOrderIndex }),
        orderIndex,
        content: sectionContent,
        contentHash: knowledgeHash(sectionContent),
        chunks: parseChunks(bodyLines),
      };
    },
  );

  return {
    title: options.title ?? firstH1 ?? "Untitled document",
    contentHash: knowledgeHash(normalized),
    parserVersion: options.parserVersion ?? KNOWLEDGE_PARSER_VERSION,
    sections: parsedSections,
  };
}

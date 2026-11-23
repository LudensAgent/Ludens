/**
 * First `KnowledgeContentParser` adapter. It is source-agnostic: callers pass
 * already-read content plus a media type; the parser never reads files or the
 * network. A different parser backend can replace it without touching the
 * provider or the domain contracts.
 */

import type { KnowledgeContentParser } from "@ludens/cognitive-resources/knowledge/ports";
import { parseMarkdownDocument } from "@ludens/cognitive-resources/knowledge/markdown";
import type { ParsedKnowledgeDocument } from "@ludens/cognitive-resources/knowledge/ingestion";

function supportsMarkdown(mediaType: string): boolean {
  return mediaType === "text/markdown" || mediaType === "text/plain";
}

export function createMarkdownContentParser(): KnowledgeContentParser {
  return {
    supports: supportsMarkdown,
    async parse(input): Promise<ParsedKnowledgeDocument> {
      if (!supportsMarkdown(input.mediaType)) {
        throw new Error(`unsupported knowledge media type ${input.mediaType}`);
      }
      return parseMarkdownDocument(input.content, {
        ...(input.title === undefined ? {} : { title: input.title }),
      });
    },
  };
}

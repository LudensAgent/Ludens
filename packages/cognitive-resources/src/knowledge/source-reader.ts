/**
 * First `KnowledgeSourceReader` adapter for local files.
 *
 * It reads bytes only; parsing is a separate port. The source identity,
 * revision and fetchedAt come from the caller/trusted configuration and are
 * preserved unchanged. HTTP or repository readers can be added later without
 * changing the parser or the provider.
 *
 * Returned content is LF-normalized and `contentHash` hashes exactly that
 * returned text, so snapshot verification never compares a normalized hash
 * against raw CRLF bytes.
 */

import { readFile } from "node:fs/promises";

import { knowledgeHash } from "@ludensagent/cognitive-resources/knowledge/hash";
import type {
  KnowledgeSourceContent,
  KnowledgeSourceReader,
  KnowledgeSourceRef,
} from "@ludensagent/cognitive-resources/knowledge/ports";

export function createLocalKnowledgeSourceReader(): KnowledgeSourceReader {
  return {
    async read(source: KnowledgeSourceRef): Promise<KnowledgeSourceContent> {
      const raw = await readFile(source.location, "utf8");
      const content = raw.replace(/\r\n?/g, "\n");
      return {
        source: source.source,
        content,
        mediaType: source.mediaType,
        contentHash: knowledgeHash(content),
      };
    },
  };
}

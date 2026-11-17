import { createHash } from "node:crypto";

/** Stable content hash used by Knowledge identities and parser output. */
export function knowledgeHash(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

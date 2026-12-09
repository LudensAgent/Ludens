/**
 * Small JSON persistence helpers shared by F3 Session stores.
 *
 * Writes are atomic: a temporary file is written and fsynced, then renamed
 * over the target. Reads fail closed on malformed JSON or on a shape the
 * owning store rejects; a corrupt file is never silently replaced.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

import { renameWithRetry } from "@ludensagent/core/fs";

export async function readJsonFile(
  path: string
): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(text) as unknown;
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  options: { readonly mode?: number; readonly compact?: boolean } = {}
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const text = options.compact
    ? JSON.stringify(value)
    : JSON.stringify(value, null, 2);
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(
    temporary,
    "w",
    options.mode === undefined ? 0o666 : options.mode
  );
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
  try {
    await renameWithRetry({ rename }, temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  if (process.platform !== "win32") {
    const directoryHandle = await open(directory, "r");
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  }
}

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, truncate, unlink } from "node:fs/promises";
import { join } from "node:path";

import { renameWithRetry } from "@ludensagent/core/fs";
import { SessionError } from "@ludensagent/core/session/errors.ts";

interface FileStat {
  isDirectory(): boolean;
  isFile(): boolean;
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly ctimeMs?: number;
}

export interface FileOps {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  /** Read up to length bytes immediately before end, which defaults to EOF. */
  readTail?(path: string, length: number, end?: number): Promise<{
    offset: number;
    bytes: Uint8Array;
  }>;
  writeFile(path: string, data: string): Promise<void>;
  appendFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  truncate(path: string, length: number): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<FileStat>;
  unlink(path: string): Promise<void>;
  rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean }
  ): Promise<void>;
}

async function appendFileWithSync(path: string, data: string): Promise<void> {
  const handle = await open(path, "a");
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeFileWithSync(path: string, data: string): Promise<void> {
  const handle = await open(path, "w");
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export const nodeFileOps: FileOps = {
  mkdir: async (path, options) => {
    await mkdir(path, options);
  },
  readFile: (path, encoding) => readFile(path, encoding),
  async readTail(path, length, end) {
    const handle = await open(path, "r");
    try {
      const limit = end ?? (await handle.stat()).size;
      const offset = Math.max(0, limit - length);
      const bytes = Buffer.alloc(limit - offset);
      let count = 0;
      while (count < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes, count, bytes.length - count, offset + count
        );
        if (bytesRead === 0) break;
        count += bytesRead;
      }
      return { offset, bytes: bytes.subarray(0, count) };
    } finally {
      await handle.close();
    }
  },
  writeFile: writeFileWithSync,
  appendFile: appendFileWithSync,
  rename: (from, to) => rename(from, to),
  truncate: (path, length) => truncate(path, length),
  readdir: (path) => readdir(path),
  stat: (path) => stat(path),
  unlink: (path) => unlink(path),
  rm: (path, options) => rm(path, options),
};

export interface FileIoOptions {
  dataDir: string;
  fileOps?: FileOps;
}

export interface SessionIo {
  readonly dataDir: string;
  readonly fileOps: FileOps;
  readonly sessionsDir: string;

  sessionDir(sessionId: string): string;
  sessionJson(sessionId: string): string;
  turnsJsonl(sessionId: string): string;
  runsJsonl(sessionId: string): string;
  executionsJsonl(sessionId: string): string;
  transcriptJsonl(sessionId: string): string;
  activeContextJson(sessionId: string): string;
  checkpointsDir(sessionId: string): string;
  checkpointFile(
    sessionId: string,
    version: number,
    checkpointId: string
  ): string;
}

export function createSessionIo(options: FileIoOptions): SessionIo {
  const dataDir = options.dataDir;
  const fileOps = options.fileOps ?? nodeFileOps;
  const sessionsDir = join(dataDir, "sessions");

  const sessionDir = (sessionId: string): string => {
    assertSafePathSegment(sessionId, "sessionId");
    return join(sessionsDir, sessionId);
  };

  return {
    dataDir,
    fileOps,
    sessionsDir,
    sessionDir,
    sessionJson: (sessionId) => join(sessionDir(sessionId), "session.json"),
    turnsJsonl: (sessionId) => join(sessionDir(sessionId), "turns.jsonl"),
    runsJsonl: (sessionId) => join(sessionDir(sessionId), "runs.jsonl"),
    executionsJsonl: (sessionId) =>
      join(sessionDir(sessionId), "executions.jsonl"),
    transcriptJsonl: (sessionId) =>
      join(sessionDir(sessionId), "transcript.jsonl"),
    activeContextJson: (sessionId) =>
      join(sessionDir(sessionId), "active-context.json"),
    checkpointsDir: (sessionId) =>
      join(sessionDir(sessionId), "checkpoints"),
    checkpointFile: (sessionId, version, checkpointId) => {
      assertSafePathSegment(checkpointId, "checkpointId");
      if (!Number.isInteger(version) || version < 0) {
        throw new SessionError(
          "invalid_input",
          "checkpoint version must be a non-negative integer"
        );
      }
      const padded = String(version).padStart(12, "0");
      return join(
        sessionDir(sessionId),
        "checkpoints",
        `${padded}-${checkpointId}.json`
      );
    },
  };
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const WINDOWS_RESERVED =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isSafePathSegment(value: string): boolean {
  if (!SAFE_SEGMENT.test(value)) {
    return false;
  }
  return !WINDOWS_RESERVED.test(value);
}

export function assertSafePathSegment(value: string, label: string): void {
  if (!isSafePathSegment(value)) {
    throw new SessionError(
      "invalid_input",
      `${label} must be a safe path segment`
    );
  }
}

export function isValidWorldSessionId(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (value.length > 256) {
    return false;
  }
  return !/[\u0000-\u001f\u007f]/.test(value);
}

export function assertWorldSessionId(value: string): void {
  if (!isValidWorldSessionId(value)) {
    throw new SessionError(
      "invalid_input",
      "worldSessionId must be a non-empty string without control characters"
    );
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function storageUnavailable(message: string, cause: unknown): SessionError {
  return new SessionError("storage_unavailable", message, { cause });
}

export interface ReadJsonOptions {
  /** Return null on ENOENT instead of throwing. */
  missing: "null" | "error";
  corruptCode: "session_corrupt" | "transcript_corrupt" | "checkpoint_invalid";
  label: string;
}

export async function readJsonFile(
  io: SessionIo,
  path: string,
  options: ReadJsonOptions
): Promise<unknown | null> {
  let text: string;
  try {
    text = await io.fileOps.readFile(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      if (options.missing === "null") {
        return null;
      }
      throw new SessionError(
        "session_not_found",
        `${options.label} does not exist`
      );
    }
    throw storageUnavailable(`failed to read ${options.label}`, error);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new SessionError(
      options.corruptCode,
      `${options.label} is not valid JSON`,
      { cause: error }
    );
  }

  // `missing: "null"` means a missing file, not a file whose JSON value is
  // null. Session, active-context, and checkpoint files must be objects.
  if (parsed === null) {
    throw new SessionError(
      options.corruptCode,
      `${options.label} must not be null`
    );
  }
  return parsed;
}

export async function writeJsonAtomic(
  io: SessionIo,
  path: string,
  value: unknown
): Promise<void> {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new SessionError(
      "invalid_input",
      "value is not JSON serializable",
      { cause: error }
    );
  }
  if (text === undefined) {
    throw new SessionError("invalid_input", "value is not JSON serializable");
  }

  const tempPath = `${path}.tmp-${randomUUID()}`;
  try {
    await io.fileOps.writeFile(tempPath, text);
    await renameWithRetry(io.fileOps, tempPath, path);
  } catch (error) {
    await io.fileOps.unlink(tempPath).catch(() => undefined);
    throw storageUnavailable("failed to write JSON file", error);
  }
}

export interface JsonLinesReadResult {
  entries: unknown[];
  trailingPartial: boolean;
}

export async function readJsonLines(
  io: SessionIo,
  path: string,
  corruptCode: "session_corrupt" | "transcript_corrupt" | "checkpoint_invalid",
  label: string
): Promise<JsonLinesReadResult> {
  let text: string;
  try {
    text = await io.fileOps.readFile(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return { entries: [], trailingPartial: false };
    }
    throw storageUnavailable(`failed to read ${label}`, error);
  }

  if (text.length === 0) {
    return { entries: [], trailingPartial: false };
  }

  const trailingPartial = !text.endsWith("\n");
  const lines = text.split("\n");
  // Ignore the final segment: it is either the empty string after the last
  // newline or an incomplete line that the next append will truncate.
  lines.pop();

  const entries: unknown[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.length === 0) {
      throw new SessionError(
        corruptCode,
        `${label} contains an empty line at ${index + 1}`
      );
    }
    try {
      entries.push(JSON.parse(line) as unknown);
    } catch (error) {
      throw new SessionError(
        corruptCode,
        `${label} contains invalid JSON at line ${index + 1}`,
        { cause: error }
      );
    }
  }

  return { entries, trailingPartial };
}

/** Truncate an incomplete final JSONL line. Returns true when a repair happened. */
export async function truncateTrailingPartial(
  io: SessionIo,
  path: string
): Promise<boolean> {
  let keepByteLength = 0;
  try {
    if (io.fileOps.readTail) {
      let tail = await io.fileOps.readTail(path, 1);
      if (tail.bytes.length === 0 || tail.bytes[0] === 0x0a) return false;

      // A UTF-8 continuation byte cannot be an ASCII newline.
      while (tail.offset > 0) {
        tail = await io.fileOps.readTail(path, 64 * 1024, tail.offset);
        const newline = tail.bytes.lastIndexOf(0x0a);
        if (newline !== -1) {
          keepByteLength = tail.offset + newline + 1;
          break;
        }
      }
    } else {
      const text = await io.fileOps.readFile(path, "utf8");
      if (text.length === 0 || text.endsWith("\n")) return false;
      keepByteLength = Buffer.byteLength(text.slice(0, text.lastIndexOf("\n") + 1));
    }
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw storageUnavailable("failed to read JSONL file", error);
  }
  try {
    await io.fileOps.truncate(path, keepByteLength);
  } catch (error) {
    throw storageUnavailable("failed to truncate partial JSONL line", error);
  }
  return true;
}

export async function appendJsonLines(
  io: SessionIo,
  path: string,
  values: readonly unknown[]
): Promise<string[]> {
  if (values.length === 0) {
    return [];
  }
  const lines = values.map((value) => JSON.stringify(value) ?? "");
  const text = `${lines.join("\n")}\n`;
  try {
    await io.fileOps.appendFile(path, text);
  } catch (error) {
    throw storageUnavailable("failed to append JSONL records", error);
  }
  return lines;
}

export async function readdirOrEmpty(
  io: SessionIo,
  path: string
): Promise<string[]> {
  try {
    return await io.fileOps.readdir(path);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return [];
    }
    throw storageUnavailable("failed to list directory", error);
  }
}

export async function statOrNull(
  io: SessionIo,
  path: string
): Promise<FileStat | null> {
  try {
    return await io.fileOps.stat(path);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return null;
    }
    throw storageUnavailable("failed to stat path", error);
  }
}

export async function listSessionArtifacts(
  io: SessionIo,
  sessionId: string
): Promise<string[]> {
  const dir = io.sessionDir(sessionId);
  const names = await readdirOrEmpty(io, dir);
  const artifacts = names.filter((name) => name.startsWith(".tmp-"));
  const checkpointNames = await readdirOrEmpty(io, io.checkpointsDir(sessionId));
  for (const name of checkpointNames) {
    if (name.includes(".tmp-")) {
      artifacts.push(`checkpoints/${name}`);
    }
  }
  return artifacts.sort();
}

export interface AtomicSessionOptions {
  sessionId: string;
  session: unknown;
}

/**
 * Create a session directory atomically: write session.json into a temp
 * directory, then rename the directory into place.
 */
export async function createSessionDirectory(
  io: SessionIo,
  options: AtomicSessionOptions
): Promise<void> {
  const finalDir = io.sessionDir(options.sessionId);
  const existing = await statOrNull(io, finalDir);
  if (existing !== null) {
    throw new SessionError(
      "session_already_exists",
      `session ${options.sessionId} already exists`
    );
  }

  const tempDir = join(io.sessionsDir, `.tmp-${randomUUID()}`);
  try {
    await io.fileOps.mkdir(tempDir, { recursive: true });
    await io.fileOps.mkdir(join(tempDir, "checkpoints"), { recursive: true });
    await writeJsonAtomic(io, join(tempDir, "session.json"), {
      formatVersion: 1,
      session: options.session,
    });
    await renameWithRetry(io.fileOps, tempDir, finalDir);
  } catch (error) {
    await io.fileOps.rm(tempDir, { recursive: true, force: true }).catch(
      () => undefined
    );
    if (error instanceof SessionError) {
      throw error;
    }
    if (isErrno(error, "EEXIST") || isErrno(error, "ENOTEMPTY")) {
      throw new SessionError(
        "session_already_exists",
        `session ${options.sessionId} already exists`,
        { cause: error }
      );
    }
    throw storageUnavailable("failed to create session directory", error);
  }
}

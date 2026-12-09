/**
 * Durable file-backed store for asynchronous `skill__author` subagent jobs.
 *
 * Persists bounded job records per sessionKey under
 * `<dataDir>/sessions/<sessionKey>/skill-author-jobs.json` using atomic
 * temp-file renames so the Console and Session recovery read consistent facts.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { assertSafePathSegment } from "@ludensagent/composition/path-segments";
import {
  SKILL_AUTHOR_JOB_STATUSES,
  SKILL_AUTHOR_MODES,
  type SkillAuthorJobRecord,
  type SkillAuthorJobStore,
} from "@ludensagent/core/skill-management";

export interface FileSkillAuthorJobStoreOptions {
  readonly dataDir: string;
}

const MAX_PERSISTED_JOBS = 32;
const VALID_MODES = new Set<string>(SKILL_AUTHOR_MODES);
const VALID_STATUSES = new Set<string>(SKILL_AUTHOR_JOB_STATUSES);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSkillAuthorJobRecord(value: unknown): value is SkillAuthorJobRecord {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.jobId === "string" &&
    value.jobId.length > 0 &&
    typeof value.sessionId === "string" &&
    value.sessionId.length > 0 &&
    typeof value.mode === "string" &&
    VALID_MODES.has(value.mode) &&
    typeof value.intent === "string" &&
    Array.isArray(value.targetSkills) &&
    value.targetSkills.every((item) => typeof item === "string") &&
    typeof value.status === "string" &&
    VALID_STATUSES.has(value.status) &&
    typeof value.stage === "string" &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    typeof value.modelCalls === "number" &&
    Number.isFinite(value.modelCalls) &&
    typeof value.toolCalls === "number" &&
    Number.isFinite(value.toolCalls)
  );
}

function jobsFilePath(dataDir: string, sessionKey: string): string {
  assertSafePathSegment(sessionKey, "sessionKey");
  return join(dataDir, "sessions", sessionKey, "skill-author-jobs.json");
}

export async function readPersistedSkillAuthorJobs(
  dataDir: string,
  sessionKey: string,
): Promise<readonly SkillAuthorJobRecord[]> {
  const filePath = jobsFilePath(dataDir, sessionKey);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .filter(isSkillAuthorJobRecord)
    .slice(-MAX_PERSISTED_JOBS);
}

export function createFileSkillAuthorJobStore(
  options: FileSkillAuthorJobStoreOptions,
): SkillAuthorJobStore {
  const chainsByScope = new Map<string, Promise<void>>();
  let writeSeq = 0;

  const chainFor = (scopeKey: string): Promise<void> =>
    chainsByScope.get(scopeKey) ?? Promise.resolve();

  return {
    async load(scopeKey) {
      assertSafePathSegment(scopeKey, "sessionKey");
      await chainFor(scopeKey);
      return readPersistedSkillAuthorJobs(options.dataDir, scopeKey);
    },
    async save(scopeKey, jobs) {
      const filePath = jobsFilePath(options.dataDir, scopeKey);
      const bounded = jobs.slice(-MAX_PERSISTED_JOBS);
      const next = chainFor(scopeKey).then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        writeSeq += 1;
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${writeSeq}.tmp`;
        await writeFile(tmpPath, JSON.stringify(bounded, null, 2) + "\n", "utf8");
        await rename(tmpPath, filePath);
      });
      const settled = next.catch(() => undefined);
      chainsByScope.set(scopeKey, settled);
      try {
        await next;
      } finally {
        if (chainsByScope.get(scopeKey) === settled) {
          chainsByScope.delete(scopeKey);
        }
      }
    },
  };
}

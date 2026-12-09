import type { CheckpointReason } from "@ludensagent/core/session/types.ts";

const CHECKPOINT_FILE = /^(\d{12})-([A-Za-z0-9_-]+)\.json$/;

const CHECKPOINT_REASONS: ReadonlySet<CheckpointReason> = new Set([
  "initial",
  "compaction",
  "manual",
  "recovery",
]);

export function isCheckpointReason(
  value: unknown
): value is CheckpointReason {
  return (
    typeof value === "string" &&
    CHECKPOINT_REASONS.has(value as CheckpointReason)
  );
}

export interface CheckpointFileName {
  name: string;
  version: number;
  id: string;
}

export function parseCheckpointFileName(
  name: string
): CheckpointFileName | null {
  const match = CHECKPOINT_FILE.exec(name);
  if (match === null) {
    return null;
  }
  return {
    name,
    version: Number(match[1]),
    id: match[2],
  };
}

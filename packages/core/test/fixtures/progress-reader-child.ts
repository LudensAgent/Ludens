/**
 * Independent-process reader for L6.6-E progress durability.
 *
 * Usage:
 *   node progress-reader-child.ts <journalDir> <materialsDir> <executionId>
 *
 * It opens the durable P6 Journal and L4 material in a new OS process and
 * prints the persisted progress history plus the final material status. It
 * never starts or resumes an execution.
 */

import { createFileExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createFileExecutionMaterialStore } from "@ludensagent/execution";

const [journalDir, materialsDir, executionId] = process.argv.slice(2);
if (
  journalDir === undefined ||
  materialsDir === undefined ||
  executionId === undefined
) {
  throw new Error("usage: progress-reader-child <journal> <materials> <executionId>");
}

const journal = createFileExecutionJournal({ dataDir: journalDir });
const materials = createFileExecutionMaterialStore({ dataDir: materialsDir });
const record = await journal.get(executionId);
const material = await materials.findByExecutionId(executionId);

console.log(
  JSON.stringify({
    pid: process.pid,
    node: process.version,
    executionId: record?.executionId ?? null,
    progressHistory: record?.progressHistory ?? null,
    lastKnown: record?.lastKnown ?? null,
    materialStatus: material?.report.status ?? null,
    materialRef: material?.materialRef ?? null,
  }),
);

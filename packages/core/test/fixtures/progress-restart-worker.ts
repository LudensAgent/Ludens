import {
  runProgressRestartRead,
  runProgressRestartRecovery,
  runProgressRestartWrite,
  type ProgressRestartRecoveryInput,
} from "./progress-restart.ts";

const [mode, dataDir, payload] = process.argv.slice(2);

try {
  if (mode === "write" && dataDir !== undefined) {
    process.stdout.write(JSON.stringify(await runProgressRestartWrite(dataDir)));
  } else if (
    mode === "recover" &&
    dataDir !== undefined &&
    payload !== undefined
  ) {
    const input = JSON.parse(payload) as Omit<
      ProgressRestartRecoveryInput,
      "dataDir"
    >;
    process.stdout.write(
      JSON.stringify(await runProgressRestartRecovery({ ...input, dataDir })),
    );
  } else if (
    mode === "read" &&
    dataDir !== undefined &&
    payload !== undefined
  ) {
    process.stdout.write(
      JSON.stringify(
        await runProgressRestartRead(dataDir, JSON.parse(payload).executionId),
      ),
    );
  } else {
    process.stderr.write(
      "usage: progress-restart-worker.ts write <dataDir> | recover <dataDir> <json> | read <dataDir> <json>\n",
    );
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(
    `${mode ?? "unknown"} phase failed: ${
      error instanceof Error ? error.stack ?? error.message : String(error)
    }\n`,
  );
  process.exitCode = 1;
}

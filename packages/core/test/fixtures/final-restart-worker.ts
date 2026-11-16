import {
  runRestartRead,
  runRestartWrite,
  type RestartReadInput,
} from "./final-restart.ts";

const [mode, dataDir, payload] = process.argv.slice(2);

if (mode === "write" && dataDir !== undefined) {
  process.stdout.write(
    JSON.stringify(await runRestartWrite(dataDir))
  );
} else if (mode === "read" && dataDir !== undefined && payload !== undefined) {
  const input = JSON.parse(payload) as Omit<RestartReadInput, "dataDir">;
  process.stdout.write(
    JSON.stringify(await runRestartRead({ ...input, dataDir }))
  );
} else {
  process.stderr.write(
    "usage: final-restart-worker.ts write <dataDir> | read <dataDir> <json>\n"
  );
  process.exitCode = 2;
}

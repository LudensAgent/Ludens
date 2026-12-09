import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildReasoningProfiles,
  createInMemorySessionStorage,
  createMindRuntimeInst,
} from "@ludensagent/core";
import { matchGameVersion as matchGameVersionFromRoot } from "@ludensagent/capabilities";
import { matchGameVersion } from "@ludensagent/capabilities/contracts";

const verifyVersionContract = () => {
  const exact = {
    type: "exact",
    scheme: "fixture-build",
    value: "fixture-r1",
  };
  const oneOf = {
    type: "one_of",
    scheme: "fixture-build",
    values: ["fixture-r1", "fixture-r2"],
  };
  const actual = { scheme: "fixture-build", value: "fixture-r2" };

  assert.deepEqual(
    matchGameVersion(exact, { scheme: "fixture-build", value: "fixture-r1" }),
    { status: "compatible" },
  );
  assert.equal(matchGameVersionFromRoot, matchGameVersion);
  assert.deepEqual(matchGameVersion(oneOf, actual), { status: "compatible" });
  assert.deepEqual(
    matchGameVersion(exact, { scheme: "fixture-build", value: "fixture-r2" }),
    { status: "incompatible", reason: "version_mismatch" },
  );
  assert.deepEqual(matchGameVersion(oneOf, undefined), {
    status: "unknown",
    reason: "actual_version_unavailable",
  });
  assert.deepEqual(
    matchGameVersion(exact, { scheme: "fixture-semver", value: "fixture-r1" }),
    { status: "unknown", reason: "version_scheme_mismatch" },
  );
  assert.throws(
    () =>
      matchGameVersion(
        { type: "range", scheme: "fixture-build", range: "*" },
        actual,
      ),
    (error) => error instanceof TypeError && /requirement\.type/.test(error.message),
  );
};

const verifyCoreLifecycle = async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  try {
    const runtime = createMindRuntimeInst({
      model: {
        id: "l6e-consumer-fixture",
        async generate() {
          throw new Error("the L6.0-E consumer must not call the model");
        },
      },
      storage,
      prompts: {
        systemPrompt: () => "SYSTEM",
        runtimeInstructions: () => "",
      },
      profiles: buildReasoningProfiles({
        provider: "l6e-consumer-fixture",
        models: { fast: "fixture-fast", deliberate: "fixture-deliberate" },
      }),
      clock: () => 1_000,
    });

    try {
      const session = await runtime.createSession({
        worldSessionId: "world_l6e_consumer",
      });
      const status = await runtime.getSessionStatus(session.id);
      assert.equal(status.runtimeState, "active");
      await runtime.closeSession(session.id);
      assert.equal(
        (await runtime.getSessionStatus(session.id)).sessionStatus,
        "closed",
      );
    } finally {
      const report = await runtime.shutdown();
      assert.equal(report.status, "completed");
      assert.deepEqual(report.failed, []);
      assert.deepEqual(report.pending, []);
    }
  } finally {
    await storage.close();
  }
};

const verifyPublicResolution = () => {
  const repoRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  const coreResolved = realpathSync(
    fileURLToPath(import.meta.resolve("@ludensagent/core")),
  );
  const contractsResolved = realpathSync(
    fileURLToPath(import.meta.resolve("@ludensagent/capabilities/contracts")),
  );

  assert.equal(
    coreResolved,
    join(repoRoot, "packages", "core", "src", "index.ts"),
    `core resolved to an unexpected path: ${coreResolved}`,
  );
  assert.equal(
    contractsResolved,
    join(
      repoRoot,
      "packages",
      "capabilities",
      "src",
      "contracts",
      "index.ts",
    ),
    `contracts resolved to an unexpected path: ${contractsResolved}`,
  );
  return { coreResolved, contractsResolved };
};

verifyVersionContract();
await verifyCoreLifecycle();
const resolution = verifyPublicResolution();

console.log(
  JSON.stringify({
    status: "ok",
    contracts: resolution.contractsResolved,
    core: resolution.coreResolved,
  }),
);

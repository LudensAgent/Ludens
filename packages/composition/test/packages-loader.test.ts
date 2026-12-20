import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";

import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import {
  computeManifestDigest,
  computeModuleDigest,
  PackageValidationError,
  createPackageLoader,
  parseGameManifest,
  type PackageErrorCode,
  type TrustedModuleFacts,
} from "@ludensagent/composition/packages";
import {
  REFERENCE,
  addIntegrityEntry,
  editAsset,
  editManifest,
  list,
  moduleAssets,
  record,
  rehash,
  tempPackage,
} from "./packages-fixtures.ts";

async function snapshot(root: string): Promise<readonly string[]> {
  const entries: string[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        entries.push(`${relative}/`);
        await walk(join(current, entry.name), `${relative}/`);
      } else {
        const info = await stat(join(current, entry.name));
        entries.push(`${relative}:${info.size}:${info.mtimeMs}`);
      }
    }
  };
  await walk(root, "");
  return entries.sort();
}

async function expectFailure(
  module: GameAdapterModule,
  code: PackageErrorCode,
  reason?: RegExp
): Promise<void> {
  const outcome = await createPackageLoader().plan(module);
  assert.equal(outcome.ok, false, "expected the plan to fail");
  if (outcome.ok) {
    return;
  }
  assert.equal(outcome.code, code);
  if (reason !== undefined) {
    assert.match(outcome.reason, reason);
  }
}

async function withPackage(
  mutate: ((dir: string) => Promise<void>) | undefined,
  run: (module: GameAdapterModule) => Promise<void>,
  moduleOverride?: Partial<GameAdapterModule>
): Promise<void> {
  const created = await tempPackage(mutate, moduleOverride);
  try {
    await run(created.module);
  } finally {
    await rm(created.dir, { recursive: true, force: true });
  }
}

describe("package loader", () => {
  it("plans the reference gridworld package without writing anything", async (t) => {
    const outcome = await createPackageLoader().plan(REFERENCE);
    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }
    const { plan } = outcome;
    assert.equal(plan.packageId, "ludens.gridworld");
    assert.equal(plan.packageVersion, "1.0.0");
    assert.equal(plan.adapterId, "gridworld");
    assert.equal(plan.gameId, "gridworld");
    assert.equal(plan.moduleId, "@ludensagent/gridworld-adapter");
    assert.equal(plan.runtimeVersion, "0.1.0");
    assert.deepEqual(
      plan.knowledgeDomains.map((domain) => domain.domainId),
      ["gridworld.mechanics"]
    );
    assert.deepEqual(
      plan.knowledge.map((asset) => asset.asset.path),
      ["knowledge/mechanics/grid.md", "knowledge/items/token.md"]
    );
    assert.equal(plan.contracts.length, 7);
    assert.deepEqual(
      plan.baseSkills.map((skill) => skill.asset.skillId),
      ["grid.move_step", "grid.pick", "grid.drop"]
    );
    assert.equal(plan.baseSkills[0]?.definition.kind, "base");
    assert.match(plan.moduleDigest, /^sha256:[0-9a-f]{64}$/);
    assert.match(plan.manifestDigest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(plan.integrity, { files: 13, verified: 13 });
    assert.deepEqual(plan.allowlist, { runtimeTrusted: true, approved: false });

    await t.test("digests are stable across plans", async () => {
      const again = await createPackageLoader().plan(REFERENCE);
      assert.equal(again.ok, true);
      if (again.ok) {
        assert.equal(again.plan.moduleDigest, plan.moduleDigest);
        assert.equal(again.plan.manifestDigest, plan.manifestDigest);
      }
    });

    const installed = {
      packageId: "ludens.gridworld",
      packageVersion: "1.0.0",
      adapterId: "gridworld",
      runtimeVersion: "0.1.0",
      moduleDigest: plan.moduleDigest,
    };

    await t.test("reports an existing operator approval", async () => {
      const approved = await createPackageLoader().plan(REFERENCE, {
        installed: {
          ...installed,
          allowlist: {
            approvedAt: "2026-11-20T00:00:00Z",
            approvedBy: "operator",
            digest: plan.moduleDigest,
          },
        },
      });
      assert.equal(approved.ok, true);
      if (approved.ok) {
        assert.deepEqual(approved.plan.allowlist, {
          runtimeTrusted: true,
          approved: true,
          digest: plan.moduleDigest,
        });
      }
    });

    await t.test("reports a mismatched approval digest as not approved", async () => {
      const approved = await createPackageLoader().plan(REFERENCE, {
        installed: {
          ...installed,
          allowlist: {
            approvedAt: "2026-11-20T00:00:00Z",
            approvedBy: "operator",
            digest: "sha256:stale",
          },
        },
      });
      assert.equal(approved.ok, true);
      if (approved.ok) {
        assert.equal(approved.plan.allowlist.approved, false);
      }
    });

    await t.test("binds approval to the package identity", async () => {
      const approved = await createPackageLoader().plan(REFERENCE, {
        installed: {
          ...installed,
          packageVersion: "0.9.0",
          allowlist: {
            approvedAt: "2026-11-20T00:00:00Z",
            approvedBy: "operator",
            digest: plan.moduleDigest,
          },
        },
      });
      assert.equal(approved.ok, true);
      if (approved.ok) {
        assert.equal(approved.plan.allowlist.approved, false);
      }
    });

    await t.test("rejects modules outside the trusted catalog", async () => {
      const denied = await createPackageLoader({
        isTrustedModule: () => false,
      }).plan(REFERENCE);
      assert.equal(denied.ok, false);
      if (!denied.ok) {
        assert.equal(denied.code, "allowlist_denied");
      }
    });

    await t.test("checks the full trusted identity", async () => {
      let captured: TrustedModuleFacts | undefined;
      const outcome = await createPackageLoader({
        isTrustedModule: (facts) => {
          captured = facts;
          return true;
        },
      }).plan(REFERENCE);
      assert.equal(outcome.ok, true);
      assert.deepEqual(captured, {
        moduleId: "@ludensagent/gridworld-adapter",
        adapterId: "gridworld",
        gameId: "gridworld",
        runtimeVersion: "0.1.0",
        packageId: "ludens.gridworld",
        packageVersion: "1.0.0",
        moduleDigest: plan.moduleDigest,
        manifestDigest: plan.manifestDigest,
      });
    });

    await t.test("does not modify the package directory", async () => {
      const created = await tempPackage();
      try {
        const before = await snapshot(created.dir);
        const outcome = await createPackageLoader().plan(created.module);
        assert.equal(outcome.ok, true);
        assert.deepEqual(await snapshot(created.dir), before);
      } finally {
        await rm(created.dir, { recursive: true, force: true });
      }
    });
  });

  it("enforces Skill versions inside the package support set", async (t) => {
    await t.test("accepts a package that supports more versions", async () => {
      await withPackage(
        (dir) =>
          editManifest(dir, (manifest) => {
            record(manifest.game).supportedVersions = {
              type: "one_of",
              scheme: "gridworld.semver",
              values: ["1.0.0", "2.0.0"],
            };
          }),
        async (module) => {
          const outcome = await createPackageLoader().plan(module);
          assert.equal(outcome.ok, true, JSON.stringify(outcome));
        }
      );
    });

    await t.test("rejects a Skill that claims an unsupported version", async () => {
      await withPackage(
        async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(value.definition).gameVersionRequirement = {
              type: "one_of",
              scheme: "gridworld.semver",
              values: ["1.0.0", "2.0.0"],
            };
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        (module) => expectFailure(module, "asset_invalid", /compatible/),
      );
    });

    await t.test("rejects a different version scheme", async () => {
      await withPackage(
        async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(record(value.definition).gameVersionRequirement).scheme =
              "other-semver";
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        (module) => expectFailure(module, "asset_invalid", /compatible/)
      );
    });
  });

  it("accepts a minimal package without optional fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-minimal-"));
    try {
      await mkdir(join(dir, "assets"), { recursive: true });
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src", "index.ts"), "export {};\n");
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "@ludens/minimal",
          exports: { ".": "./src/index.ts" },
        })
      );
      await writeFile(
        join(dir, "assets", "ludens.game.json"),
        JSON.stringify({
          format: "ludens.game",
          manifestSchemaVersion: 1,
          packageId: "ludens.minimal",
          packageVersion: "1.0.0",
          game: {
            gameId: "minimal",
            supportedVersions: {
              type: "exact",
              scheme: "minimal",
              value: "1",
            },
          },
          skillNamespace: "minimal",
          adapter: {
            adapterId: "minimal",
            runtimeVersion: "1.0.0",
            runtime: { language: "typescript", moduleId: "@ludens/minimal" },
          },
          assets: {
            knowledgeDomains: [
              { domainId: "minimal.mechanics", authority: "unknown" },
            ],
            knowledge: [],
            contracts: [],
            skills: { base: [], derived: [] },
            observationContracts: [],
            eventContracts: [],
          },
          integrity: { algorithm: "sha256", files: [] },
          provenance: {
            publisher: "ludens",
            source: "repo",
            builtAt: "2026-11-20T00:00:00Z",
          },
        })
      );
      const outcome = await createPackageLoader().plan({
        ...REFERENCE,
        learningSignals: undefined,
        descriptor: {
          moduleId: "@ludens/minimal",
          adapterId: "minimal",
          gameId: "minimal",
          runtimeVersion: "1.0.0",
        },
        packageRoot: pathToFileURL(`${join(dir, "assets")}/`),
      });
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      if (outcome.ok) {
        assert.deepEqual(outcome.plan.knowledgeDomains, [
          {
            domainId: "minimal.mechanics",
            authority: "unknown",
          },
        ]);
        assert.equal(outcome.plan.knowledge.length, 0);
        assert.equal(outcome.plan.baseSkills.length, 0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts one_of versions, applicability and observation contracts", async () => {
    await withPackage(
      async (dir) => {
        await mkdir(join(dir, "assets", "observation"), { recursive: true });
        await writeFile(
          join(dir, "assets", "observation", "world.schema.json"),
          JSON.stringify({
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
          })
        );
        await editManifest(dir, (manifest) => {
          record(manifest.game).supportedVersions = {
            type: "one_of",
            scheme: "gridworld.semver",
            values: ["1.0.0"],
          };
          const knowledge = list(record(manifest.assets).knowledge);
          knowledge[0] = {
            ...record(knowledge[0]),
            canonicalId: "package:ludens.gridworld/grid-mechanics",
            sourceRevision: "upstream-1",
            verification: "verified",
            applicability: {
              gameVersion: "1.0.0",
              edition: "base",
              modVersion: "1",
              loader: "native",
              environmentRevision: "env-gridworld-r1",
            },
          };
          record(manifest.assets).observationContracts = [
            {
              id: "ludens.gridworld.observation.world",
              version: "1",
              path: "observation/world.schema.json",
            },
          ];
        });
        await addIntegrityEntry(dir, "observation/world.schema.json");
      },
      async (module) => {
        const outcome = await createPackageLoader().plan(module);
        assert.equal(outcome.ok, true, JSON.stringify(outcome));
        if (outcome.ok) {
          assert.equal(outcome.plan.observationContracts.length, 1);
          assert.equal(outcome.plan.knowledge.length, 2);
          assert.deepEqual(outcome.plan.knowledge[0]?.asset.applicability, {
            gameVersion: "1.0.0",
            edition: "base",
            modVersion: "1",
            loader: "native",
            environmentRevision: "env-gridworld-r1",
          });
        }
      }
    );
  });

  it("rejects manifest shape and v1-unsupported features", async (t) => {
    const cases: readonly {
      readonly name: string;
      readonly mutate: (dir: string) => Promise<void>;
      readonly code: PackageErrorCode;
      readonly reason?: RegExp;
    }[] = [
      {
        name: "unknown top-level field",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.extra = true;
          }),
        code: "manifest_invalid",
        reason: /manifest\.extra/,
      },
      {
        name: "missing skillNamespace",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            delete manifest.skillNamespace;
          }),
        code: "manifest_invalid",
        reason: /skillNamespace/,
      },
      {
        name: "bad packageId",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.packageId = "Bad ID";
          }),
        code: "manifest_invalid",
      },
      {
        name: "non-string packageId",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.packageId = 5;
          }),
        code: "manifest_invalid",
      },
      {
        name: "null dependencies",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.dependencies = null;
          }),
        code: "manifest_invalid",
        reason: /dependencies/,
      },
      {
        name: "null gameSpecific",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.gameSpecific = null;
          }),
        code: "manifest_invalid",
        reason: /gameSpecific/,
      },
      {
        name: "assets is not an object",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.assets = [];
          }),
        code: "manifest_invalid",
      },
      {
        name: "knowledgeDomains is not an array",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(manifest.assets).knowledgeDomains = {};
          }),
        code: "manifest_invalid",
      },
      {
        name: "latest base skill version",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const base = list(record(record(manifest.assets).skills).base);
            record(base[0]).version = "latest";
          }),
        code: "manifest_invalid",
        reason: /latest/,
      },
      {
        name: "bad packageVersion",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.packageVersion = "1.0";
          }),
        code: "manifest_invalid",
      },
      {
        name: "wrong format",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.format = "other";
          }),
        code: "manifest_invalid",
      },
      {
        name: "unsupported schema version",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.manifestSchemaVersion = 2;
          }),
        code: "unsupported",
      },
      {
        name: "unsupported runtime language",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(record(manifest.adapter).runtime).language = "python";
          }),
        code: "unsupported",
      },
      {
        name: "invalid version requirement",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(record(manifest.game).supportedVersions).type = "range";
          }),
        code: "manifest_invalid",
      },
      {
        name: "empty one_of values",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const requirement = record(
              record(manifest.game).supportedVersions
            );
            requirement.type = "one_of";
            requirement.values = [];
            delete requirement.value;
          }),
        code: "manifest_invalid",
        reason: /must not be empty/,
      },
      {
        name: "duplicate one_of values",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(record(manifest.game).supportedVersions).type = "one_of";
            record(record(manifest.game).supportedVersions).values = [
              "1.0.0",
              "1.0.0",
            ];
            delete record(record(manifest.game).supportedVersions).value;
          }),
        code: "manifest_invalid",
      },
      {
        name: "malformed dependency",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.dependencies = [{ packageId: "x", version: {} }];
          }),
        code: "manifest_invalid",
      },
      {
        name: "non-empty dependencies",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.dependencies = [
              { packageId: "x", version: { type: "exact", value: "1.0.0" } },
            ];
          }),
        code: "unsupported",
        reason: /dependencies/,
      },
      {
        name: "one_of dependency",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.dependencies = [
              {
                packageId: "x",
                version: { type: "one_of", values: ["1.0.0", "2.0.0"] },
              },
            ];
          }),
        code: "unsupported",
        reason: /dependencies/,
      },
      {
        name: "empty dependency version set",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.dependencies = [
              { packageId: "x", version: { type: "one_of", values: [] } },
            ];
          }),
        code: "manifest_invalid",
        reason: /non-empty and unique/,
      },
      {
        name: "unknown authority",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const knowledge = list(record(manifest.assets).knowledge);
            record(knowledge[0]).authority = "vendor";
          }),
        code: "manifest_invalid",
        reason: /authority/,
      },
      {
        name: "unsupported media type",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const knowledge = list(record(manifest.assets).knowledge);
            record(knowledge[0]).mediaType = "text/html";
          }),
        code: "manifest_invalid",
        reason: /mediaType/,
      },
      {
        name: "invalid verification",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const knowledge = list(record(manifest.assets).knowledge);
            record(knowledge[0]).verification = "maybe";
          }),
        code: "manifest_invalid",
        reason: /verification/,
      },
      {
        name: "derived skill assets",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(record(manifest.assets).skills).derived = [
              { path: "skills/derived/x.skill.json", skillId: "x", version: "1" },
            ];
          }),
        code: "unsupported",
      },
      {
        name: "absolute knowledge path",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            list(record(manifest.assets).knowledge)[0] = {
              ...record(list(record(manifest.assets).knowledge)[0]),
              path: "/etc/passwd",
            };
          }),
        code: "path_unsafe",
      },
      {
        name: "traversal knowledge path",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            list(record(manifest.assets).knowledge)[0] = {
              ...record(list(record(manifest.assets).knowledge)[0]),
              path: "../secret.md",
            };
        }),
        code: "path_unsafe",
      },
      {
        name: "empty path segment",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            list(record(manifest.assets).knowledge)[0] = {
              ...record(list(record(manifest.assets).knowledge)[0]),
              path: "knowledge//grid.md",
            };
          }),
        code: "path_unsafe",
      },
      {
        name: "oversized gameSpecific",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            manifest.gameSpecific = { blob: "x".repeat(70_000) };
          }),
        code: "manifest_invalid",
      },
      {
        name: "bad provenance timestamp",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(manifest.provenance).builtAt = "yesterday";
          }),
        code: "manifest_invalid",
      },
      {
        name: "unsupported integrity algorithm",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(manifest.integrity).algorithm = "md5";
          }),
        code: "unsupported",
      },
      {
        name: "negative byte count",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            record(list(record(manifest.integrity).files)[0]).bytes = -1;
          }),
        code: "manifest_invalid",
      },
      {
        name: "duplicate integrity path",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const files = list(record(manifest.integrity).files);
            files.push({ ...record(files[0]) });
          }),
        code: "manifest_invalid",
      },
    ];
    for (const entry of cases) {
      await t.test(entry.name, async () => {
        await withPackage(entry.mutate, (module) =>
          expectFailure(module, entry.code, entry.reason)
        );
      });
    }
  });

  it("rejects module identity mismatches", async (t) => {
    const cases: readonly {
      readonly name: string;
      readonly override: Partial<GameAdapterModule["descriptor"]>;
    }[] = [
      { name: "adapterId", override: { adapterId: "other" } },
      { name: "gameId", override: { gameId: "other" } },
      { name: "runtimeVersion", override: { runtimeVersion: "9.9.9" } },
      { name: "moduleId", override: { moduleId: "@ludens/other" } },
    ];
    for (const entry of cases) {
      await t.test(entry.name, async () => {
        await withPackage(
          undefined,
          (module) => expectFailure(module, "identity_mismatch"),
          { descriptor: { ...REFERENCE.descriptor, ...entry.override } }
        );
      });
    }

    await t.test("packageRoot must be a directory URL", async () => {
      await expectFailure(
        { ...REFERENCE, packageRoot: pathToFileURL("/tmp/ludens.game.json") },
        "identity_mismatch",
        /directory URL/
      );
    });

    await t.test("module must be an object", async () => {
      await expectFailure(null as never, "identity_mismatch", /descriptor/);
    });

    await t.test("descriptor must be an object", async () => {
      await expectFailure(
        { ...REFERENCE, descriptor: null as never },
        "identity_mismatch",
        /descriptor/
      );
    });

    await t.test("descriptor fields must be non-empty strings", async () => {
      await expectFailure(
        { ...REFERENCE, descriptor: { ...REFERENCE.descriptor, moduleId: "" } },
        "identity_mismatch",
        /moduleId/
      );
    });

    await t.test("packageRoot must be a URL", async () => {
      await expectFailure(
        { ...REFERENCE, packageRoot: "/tmp" as never },
        "identity_mismatch",
        /must be a URL/
      );
    });

    await t.test("module shape", async () => {
      await expectFailure(
        { ...REFERENCE, createHost: undefined as never },
        "identity_mismatch",
        /createHost/
      );
      await expectFailure(
        { ...REFERENCE, capabilities: {} as never },
        "identity_mismatch",
        /capabilities/
      );
      await expectFailure(
        { ...REFERENCE, connectionSchema: null as never },
        "identity_mismatch",
        /connectionSchema/
      );
      await expectFailure(
        { ...REFERENCE, learningSignals: {} as never },
        "asset_invalid",
        /learningSignals/
      );
      await expectFailure(
        {
          ...REFERENCE,
          blueprintDesign: "invalid" as never,
        },
        "identity_mismatch",
        /blueprintDesign must be an object/
      );
      await expectFailure(
        {
          ...REFERENCE,
          blueprintDesign: {
            domainId: "test",
            representation: "voxel-3d",
            designPrompt: "   ",
          },
        },
        "identity_mismatch",
        /blueprintDesign\.designPrompt/
      );
    });

    await t.test("unexpected failures become failed plans", async () => {
      const throwing = Object.defineProperty({ ...REFERENCE }, "createHost", {
        get() {
          throw new Error("boom");
        },
      }) as GameAdapterModule;
      await expectFailure(throwing, "asset_invalid", /boom/);
    });
  });

  it("rejects invalid assets and integrity", async (t) => {
    const cases: readonly {
      readonly name: string;
      readonly mutate: (dir: string) => Promise<void>;
      readonly code: PackageErrorCode;
      readonly reason?: RegExp;
    }[] = [
      {
        name: "tampered asset fails integrity before parsing",
        mutate: async (dir) => {
          await writeFile(
            join(dir, "assets", "contracts/exec.move.contract.json"),
            "x".repeat(286)
          );
        },
        code: "integrity_mismatch",
        reason: /sha256/,
      },
      {
        name: "invalid manifest JSON",
        mutate: async (dir) => {
          await writeFile(join(dir, "assets", "ludens.game.json"), "{");
        },
        code: "manifest_invalid",
        reason: /valid JSON/,
      },
      {
        name: "event schema is not an object",
        mutate: async (dir) => {
          await mkdir(join(dir, "assets", "events"), { recursive: true });
          await writeFile(join(dir, "assets", "events", "bad.json"), "[]");
          await editManifest(dir, (manifest) => {
            record(manifest.assets).eventContracts = [
              {
                id: "ludens.gridworld.event.bad",
                version: "1",
                path: "events/bad.json",
              },
            ];
          });
          await addIntegrityEntry(dir, "events/bad.json");
        },
        code: "asset_invalid",
        reason: /JSON object/,
      },
      {
        name: "invalid UTF-8 asset JSON",
        mutate: async (dir) => {
          await writeFile(
            join(dir, "assets", "contracts/exec.move.contract.json"),
            Buffer.from([0xff, 0xfe])
          );
          await rehash(dir, "contracts/exec.move.contract.json");
        },
        code: "asset_invalid",
        reason: /UTF-8/,
      },
      {
        name: "skill file is not an object",
        mutate: async (dir) => {
          await writeFile(
            join(dir, "assets", "skills/base/move-step.skill.json"),
            "[]"
          );
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /JSON object/,
      },
      {
        name: "skill file missing definition",
        mutate: async (dir) => {
          await writeFile(
            join(dir, "assets", "skills/base/move-step.skill.json"),
            JSON.stringify({ implementation: {} })
          );
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /definition/,
      },
      {
        name: "skill definition is derived",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            value.definition = {
              kind: "derived",
              namespace: "gridworld",
              skillId: "grid.move_step",
              version: "1.0.0",
              gameVersionRequirement: {
                type: "exact",
                scheme: "gridworld.semver",
                value: "1.0.0",
              },
              description: "A derived declaration.",
              inputContract: {
                id: "ludens.gridworld.contract.target.input",
                version: "1",
              },
              outputContract: {
                id: "ludens.gridworld.contract.move.output",
                version: "1",
              },
              execution: {
                type: "derived",
                artifact: { id: "artifact", version: "1", content: "x" },
              },
              lineage: {
                relation: "derived-from",
                sources: [
                  {
                    namespace: "gridworld",
                    skillId: "grid.pick",
                    version: "1.0.0",
                    contentHash: `sha256:${"a".repeat(64)}`,
                  },
                ],
              },
              dependencyRefs: [],
            };
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /must be "base"/,
      },
      {
        name: "implementation is not an object",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            value.implementation = [];
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /implementation/,
      },
      {
        name: "unknown implementation field",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(value.implementation).extra = true;
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /extra/,
      },
      {
        name: "missing integrity coverage",
        mutate: async (dir) => {
          await editManifest(dir, (manifest) => {
            const files = list(record(manifest.integrity).files);
            files.splice(
              files.findIndex(
                (file) =>
                  record(file).path === "knowledge/items/token.md"
              ),
              1
            );
          });
        },
        code: "integrity_mismatch",
        reason: /not covered/,
      },
      {
        name: "content digest mismatch",
        mutate: async (dir) => {
          const path = join(dir, "assets", "knowledge/items/token.md");
          await writeFile(path, "x".repeat(616));
        },
        code: "integrity_mismatch",
        reason: /sha256/,
      },
      {
        name: "byte count mismatch",
        mutate: async (dir) => {
          await editManifest(dir, (manifest) => {
            const files = list(record(manifest.integrity).files);
            const entry = record(
              files.find(
                (file) =>
                  record(file).path === "knowledge/mechanics/grid.md"
              )
            );
            entry.bytes = Number(entry.bytes) + 1;
          });
        },
        code: "integrity_mismatch",
        reason: /bytes/,
      },
      {
        name: "missing asset file",
        mutate: async (dir) => {
          await rm(join(dir, "assets/knowledge/mechanics/grid.md"));
        },
        code: "integrity_mismatch",
      },
      {
        name: "undeclared knowledge domain",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const knowledge = list(record(manifest.assets).knowledge);
            knowledge[0] = {
              ...record(knowledge[0]),
              domainId: "missing.domain",
            };
          }),
        code: "asset_invalid",
        reason: /undeclared domain/,
      },
      {
        name: "canonicalId outside the package",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const knowledge = list(record(manifest.assets).knowledge);
            knowledge[0] = {
              ...record(knowledge[0]),
              canonicalId: "package:other/doc",
            };
          }),
        code: "asset_invalid",
        reason: /canonicalId/,
      },
      {
        name: "sourceRevision equals packageVersion",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const knowledge = list(record(manifest.assets).knowledge);
            knowledge[0] = {
              ...record(knowledge[0]),
              sourceRevision: "1.0.0",
            };
          }),
        code: "asset_invalid",
        reason: /packageVersion/,
      },
      {
        name: "invalid UTF-8 knowledge",
        mutate: async (dir) => {
          await writeFile(
            join(dir, "assets/knowledge/items/token.md"),
            Buffer.from([0xff, 0xfe, 0x00])
          );
          await rehash(dir, "knowledge/items/token.md");
        },
        code: "asset_invalid",
        reason: /UTF-8/,
      },
      {
        name: "contract ref mismatch",
        mutate: async (dir) => {
          await editAsset(dir, "contracts/exec.move.contract.json", (value) => {
            record(value.ref).id = "other";
          });
          await rehash(dir, "contracts/exec.move.contract.json");
        },
        code: "asset_invalid",
        reason: /contract/,
      },
      {
        name: "skill namespace mismatch",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(value.definition).namespace = "other";
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /namespace/,
      },
      {
        name: "skill id mismatch",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(value.definition).skillId = "grid.other";
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /skillId/,
      },
      {
        name: "skill dependency refs",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(value.definition).dependencyRefs = [
              {
                namespace: "gridworld",
                skillId: "grid.pick",
                version: "1.0.0",
                contentHash: `sha256:${"a".repeat(64)}`,
              },
            ];
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /dependencies/,
      },
      {
        name: "missing contract reference",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(record(value.definition).inputContract).id =
              "ludens.gridworld.contract.missing";
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /missing contract/,
      },
      {
        name: "incompatible game version",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(record(value.definition).gameVersionRequirement).value =
              "9.9.9";
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /compatible/,
      },
      {
        name: "implementation mismatch",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            record(value.implementation).implementationVersion = "2.0.0";
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /manifest list entry/,
      },
      {
        name: "unknown skill field",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            value.extra = true;
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /extra/,
      },
      {
        name: "invalid skill definition",
        mutate: async (dir) => {
          await editAsset(dir, "skills/base/move-step.skill.json", (value) => {
            value.definition = {};
          });
          await rehash(dir, "skills/base/move-step.skill.json");
        },
        code: "asset_invalid",
        reason: /definition/,
      },
      {
        name: "duplicate contract identity",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const contracts = list(record(manifest.assets).contracts);
            contracts.push({ ...record(contracts[0]) });
          }),
        code: "manifest_invalid",
        reason: /duplicate/,
      },
      {
        name: "duplicate base skill identity",
        mutate: (dir) =>
          editManifest(dir, (manifest) => {
            const base = list(record(record(manifest.assets).skills).base);
            base.push({ ...record(base[0]) });
          }),
        code: "manifest_invalid",
        reason: /duplicate/,
      },
    ];
    for (const entry of cases) {
      await t.test(entry.name, async () => {
        await withPackage(entry.mutate, (module) =>
          expectFailure(module, entry.code, entry.reason)
        );
      });
    }
  });

  it("rejects an asset symlink escape", async (t) => {
    const created = await tempPackage();
    const outside = await mkdtemp(join(tmpdir(), "ludens-outside-"));
    try {
      const secret = join(outside, "secret.md");
      await writeFile(secret, "outside\n");
      const target = join(created.dir, "assets", "knowledge/items/token.md");
      await rm(target);
      try {
        await symlink(secret, target, "file");
      } catch {
        t.skip("file symlinks are not permitted on this platform");
        return;
      }
      await expectFailure(created.module, "path_unsafe", /link/);
    } finally {
      await rm(created.dir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("validates learning signal declarations", async (t) => {
    const addEventContract = async (
      dir: string,
      eventType: string | null,
      fields: readonly (string | { name: string; type: string })[] = []
    ): Promise<void> => {
      await mkdir(join(dir, "assets", "events"), { recursive: true });
      const schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          ...(eventType === null
            ? { kind: { type: "string" } }
            : { type: { enum: [eventType] } }),
          ...Object.fromEntries(
            fields.map((field) =>
              typeof field === "string"
                ? [field, { type: "string" }]
                : [field.name, { type: field.type }]
            )
          ),
        },
      };
      await writeFile(
        join(dir, "assets", "events", "trap.schema.json"),
        JSON.stringify(schema)
      );
      await editManifest(dir, (manifest) => {
        record(manifest.assets).eventContracts = [
          {
            id: "ludens.gridworld.event.trap",
            version: "1",
            path: "events/trap.schema.json",
          },
        ];
      });
      await addIntegrityEntry(dir, "events/trap.schema.json");
    };

    await t.test("accepts a declared event type", async () => {
      await withPackage(
        (dir) => addEventContract(dir, "trap.entered"),
        async (module) => {
          const outcome = await createPackageLoader().plan(module);
          assert.equal(outcome.ok, true, JSON.stringify(outcome));
        },
        {
          learningSignals: [
            {
              eventType: "trap.entered",
              category: "setback",
              severity: "severe",
            },
          ],
        }
      );
    });

    await t.test("accepts declared event fields", async () => {
      await withPackage(
        (dir) =>
          addEventContract(dir, "trap.entered", [
            { name: "cell", type: "string" },
            { name: "damage", type: "number" },
          ]),
        async (module) => {
          const outcome = await createPackageLoader().plan(module);
          assert.equal(outcome.ok, true, JSON.stringify(outcome));
        },
        {
          learningSignals: [
            {
              eventType: "trap.entered",
              category: "setback",
              severity: "notable",
              magnitudeField: "damage",
              factFields: ["cell"],
            },
          ],
        }
      );
    });

    await t.test("accepts an event schema without a type enum", async () => {
      await withPackage(
        (dir) => addEventContract(dir, null),
        async (module) => {
          const outcome = await createPackageLoader().plan(module);
          assert.equal(outcome.ok, true, JSON.stringify(outcome));
        },
        { learningSignals: undefined }
      );
    });

    await t.test("rejects non-number magnitude and non-scalar fact fields", async (t) => {
      const cases: readonly unknown[][] = [
        [
          {
            eventType: "x",
            category: "setback",
            severity: "notable",
            magnitudeField: "label",
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            factFields: ["blob"],
          },
        ],
      ];
      for (const [index, signal] of cases.entries()) {
        await t.test(`type mismatch #${index}`, async () => {
          await withPackage(
            (dir) =>
              addEventContract(dir, "x", [
                { name: "label", type: "string" },
                { name: "blob", type: "object" },
              ]),
            (module) =>
              expectFailure(module, "asset_invalid", /learningSignals/),
            { learningSignals: signal as never }
          );
        });
      }
    });

    await t.test("accepts an integer magnitude field", async () => {
      await withPackage(
        (dir) =>
          addEventContract(dir, "trap.entered", [
            { name: "damage", type: "integer" },
          ]),
        async (module) => {
          const outcome = await createPackageLoader().plan(module);
          assert.equal(outcome.ok, true, JSON.stringify(outcome));
        },
        {
          learningSignals: [
            {
              eventType: "trap.entered",
              category: "setback",
              severity: "notable",
              magnitudeField: "damage",
            },
          ],
        }
      );
    });

    await t.test("rejects an undeclared event type", async () => {
      await withPackage(
        (dir) => addEventContract(dir, "trap.entered"),
        (module) =>
          expectFailure(module, "asset_invalid", /not declared by an event contract/),
        {
          learningSignals: [
            {
              eventType: "other.event",
              category: "setback",
              severity: "severe",
            },
          ],
        }
      );
    });

    await t.test("rejects a declaration without event contracts", async () => {
      await withPackage(undefined, (module) =>
        expectFailure(module, "asset_invalid", /not declared by an event contract/),
        {
          learningSignals: [
            {
              eventType: "trap.entered",
              category: "setback",
              severity: "severe",
            },
          ],
        }
      );
    });

    await t.test("rejects malformed declarations", async (t) => {
      const signals: readonly unknown[] = [
        [{}],
        [{ eventType: "", category: "setback", severity: "severe" }],
        [{ eventType: "x", category: "other", severity: "severe" }],
        [{ eventType: "x", category: "setback", severity: "notable" }],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            magnitudeField: "missing",
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            factFields: ["missing"],
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            factFields: ["cell", "cell"],
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            advice: "go left",
          },
        ],
        [{ eventType: "x", category: "setback", severity: "info" }],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            magnitudeField: 1,
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            magnitudeField: "",
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            factFields: "cell",
          },
        ],
        [
          {
            eventType: "x",
            category: "setback",
            severity: "severe",
            factFields: [1],
          },
        ],
        [
          { eventType: "x", category: "setback", severity: "severe" },
          { eventType: "x", category: "setback", severity: "severe" },
        ],
        ["not an object"],
      ];
      for (const [index, signal] of signals.entries()) {
        await t.test(`malformed declaration #${index}`, async () => {
          await withPackage(
            (dir) => addEventContract(dir, "x", ["cell"]),
            (module) =>
              expectFailure(module, "asset_invalid", /learningSignals/),
            { learningSignals: signal as never }
          );
        });
      }
    });

    await t.test("rejects a schema without the 2020-12 dialect", async () => {
      await withPackage(
        async (dir) => {
          await mkdir(join(dir, "assets", "events"), { recursive: true });
          await writeFile(
            join(dir, "assets", "events", "wrong.schema.json"),
            JSON.stringify({ $schema: "https://json-schema.org/draft-07/schema#" })
          );
          await editManifest(dir, (manifest) => {
            record(manifest.assets).eventContracts = [
              {
                id: "ludens.gridworld.event.wrong",
                version: "1",
                path: "events/wrong.schema.json",
              },
            ];
          });
          await addIntegrityEntry(dir, "events/wrong.schema.json");
        },
        (module) => expectFailure(module, "asset_invalid", /\$schema/),
        { learningSignals: undefined }
      );
    });
  });

  it("computes and verifies digests", async (t) => {
    await t.test("manifest digest is the sha256 of the raw bytes", async () => {
      const bytes = await readFile(
        join(moduleAssets(), "ludens.game.json")
      );
      const outcome = await createPackageLoader().plan(REFERENCE);
      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(
          outcome.plan.manifestDigest,
          `sha256:${createHash("sha256").update(bytes).digest("hex")}`
        );
        assert.equal(computeManifestDigest(bytes), outcome.plan.manifestDigest);
      }
    });

    await t.test("module digest covers package.json and the entry", async () => {
      const digest = await computeModuleDigest(REFERENCE);
      assert.match(digest, /^sha256:[0-9a-f]{64}$/);
      const changed = await tempPackage(async (dir) => {
        await writeFile(
          join(dir, "package.json"),
          JSON.stringify({
            name: REFERENCE.descriptor.moduleId,
            version: "0.2.0",
            type: "module",
            exports: { ".": "./src/index.ts" },
          })
        );
      });
      try {
        const other = await computeModuleDigest(changed.module);
        assert.notEqual(other, digest);
      } finally {
        await rm(changed.dir, { recursive: true, force: true });
      }
    });

    await t.test("resolves string, conditional and main entries", async () => {
      const variants: readonly Record<string, unknown>[] = [
        {
          name: REFERENCE.descriptor.moduleId,
          exports: "./src/index.ts",
        },
        {
          name: REFERENCE.descriptor.moduleId,
          exports: { ".": { import: "./src/index.ts" } },
        },
        {
          name: REFERENCE.descriptor.moduleId,
          exports: { ".": { default: "./src/index.ts" } },
        },
        {
          name: REFERENCE.descriptor.moduleId,
          exports: { ".": { node: "./src/index.ts" } },
        },
        {
          name: REFERENCE.descriptor.moduleId,
          exports: { ".": { browser: "./src/index.ts" } },
          main: "./src/index.ts",
        },
        {
          name: REFERENCE.descriptor.moduleId,
          exports: 5,
          main: "./src/index.ts",
        },
        {
          name: REFERENCE.descriptor.moduleId,
          exports: { ".": 5 },
          main: "./src/index.ts",
        },
        {
          name: REFERENCE.descriptor.moduleId,
          main: "./src/index.ts",
        },
      ];
      for (const packageJson of variants) {
        const dir = await mkdtemp(join(tmpdir(), "ludens-digest-"));
        try {
          await mkdir(join(dir, "src"), { recursive: true });
          await writeFile(join(dir, "src", "index.ts"), "export {};\n");
          await writeFile(
            join(dir, "package.json"),
            JSON.stringify(packageJson)
          );
          const digest = await computeModuleDigest({
            ...REFERENCE,
            packageRoot: pathToFileURL(`${join(dir, "assets")}/`),
          });
          assert.match(
            digest,
            /^sha256:[0-9a-f]{64}$/,
            JSON.stringify(packageJson)
          );
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    await t.test("matches an independently constructed digest", async () => {
      const root = fileURLToPath(new URL("../", REFERENCE.packageRoot));
      const packageJson = await readFile(join(root, "package.json"));
      const entry = await readFile(join(root, "src", "index.ts"));
      const sha = (bytes: Uint8Array): string =>
        createHash("sha256").update(bytes).digest("hex");
      const canonical = JSON.stringify({
        algorithm: "sha256",
        files: {
          "package.json": `sha256:${sha(packageJson)}`,
          "src/index.ts": `sha256:${sha(entry)}`,
        },
        moduleId: "@ludensagent/gridworld-adapter",
      });
      const expected = `sha256:${createHash("sha256")
        .update(canonical, "utf8")
        .digest("hex")}`;
      assert.equal(await computeModuleDigest(REFERENCE), expected);
    });

    await t.test("module digest rejects malformed package metadata", async () => {
      const cases: readonly {
        readonly name: string;
        readonly content: string | Uint8Array;
        readonly code: string;
        readonly reason: RegExp;
      }[] = [
        {
          name: "non-object package.json",
          content: "[]",
          code: "identity_mismatch",
          reason: /must be an object/,
        },
        {
          name: "invalid JSON",
          content: "{",
          code: "identity_mismatch",
          reason: /valid JSON/,
        },
        {
          name: "invalid UTF-8 package.json",
          content: Buffer.from([0xff, 0xfe]),
          code: "identity_mismatch",
          reason: /valid JSON/,
        },
        {
          name: "entry is the package root",
          content: JSON.stringify({
            name: REFERENCE.descriptor.moduleId,
            exports: { ".": "./" },
          }),
          code: "identity_mismatch",
          reason: /outside the module package/,
        },
        {
          name: "entry is package.json",
          content: JSON.stringify({
            name: REFERENCE.descriptor.moduleId,
            exports: { ".": "./package.json" },
          }),
          code: "identity_mismatch",
          reason: /package\.json itself/,
        },
        {
          name: "missing entry",
          content: JSON.stringify({
            name: REFERENCE.descriptor.moduleId,
            exports: { ".": "./src/missing.ts" },
          }),
          code: "io_error",
          reason: /cannot read the module entry/,
        },
      ];
      for (const entry of cases) {
        const dir = await mkdtemp(join(tmpdir(), "ludens-digest-"));
        try {
          await writeFile(join(dir, "package.json"), entry.content);
          await assert.rejects(
            computeModuleDigest({
              ...REFERENCE,
              packageRoot: pathToFileURL(`${join(dir, "assets")}/`),
            }),
            (error: unknown) =>
              error instanceof PackageValidationError &&
              error.code === entry.code &&
              entry.reason.test(error.message),
            entry.name
          );
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    await t.test("module digest fails closed", async () => {
      const missing = await mkdtemp(join(tmpdir(), "ludens-digest-"));
      const custom = {
        ...REFERENCE,
        descriptor: { ...REFERENCE.descriptor, moduleId: "@ludens/no-entry" },
        packageRoot: pathToFileURL(`${missing}/assets/`),
      };
      try {
        await assert.rejects(
          computeModuleDigest(custom),
          (error: unknown) =>
            error instanceof PackageValidationError && error.code === "io_error"
        );
        await writeFile(
          join(missing, "package.json"),
          JSON.stringify({ name: "wrong.name" })
        );
        await assert.rejects(
          computeModuleDigest(custom),
          (error: unknown) =>
            error instanceof PackageValidationError &&
            error.code === "identity_mismatch" &&
            /does not match moduleId/.test(error.message)
        );
        await writeFile(
          join(missing, "package.json"),
          JSON.stringify({ name: "@ludens/no-entry" })
        );
        await assert.rejects(
          computeModuleDigest(custom),
          (error: unknown) =>
            error instanceof PackageValidationError &&
            error.code === "identity_mismatch"
        );
        await writeFile(
          join(missing, "package.json"),
          JSON.stringify({
            name: "@ludens/no-entry",
            exports: { ".": "../../outside.js" },
          })
        );
        await assert.rejects(
          computeModuleDigest(custom),
          (error: unknown) =>
            error instanceof PackageValidationError &&
            error.code === "identity_mismatch"
        );
      } finally {
        await rm(missing, { recursive: true, force: true });
      }
    });
  });

  it("exposes a non-throwing manifest parser for direct validation", () => {
    const parsed = parseGameManifest(
      JSON.parse(
        JSON.stringify({
          format: "ludens.game",
          manifestSchemaVersion: 1,
          packageId: "ludens.example",
          packageVersion: "1.0.0",
          game: {
            gameId: "example",
            supportedVersions: { type: "exact", scheme: "example", value: "1" },
          },
          skillNamespace: "example",
          adapter: {
            adapterId: "example",
            runtimeVersion: "1.0.0",
            runtime: { language: "typescript", moduleId: "@ludens/example" },
          },
          dependencies: [],
          assets: {
            knowledgeDomains: [],
            knowledge: [],
            contracts: [],
            skills: { base: [], derived: [] },
            observationContracts: [],
            eventContracts: [],
          },
          integrity: { algorithm: "sha256", files: [] },
          provenance: {
            publisher: "ludens",
            source: "repo",
            builtAt: "2026-11-20T00:00:00Z",
          },
          gameSpecific: {},
        })
      )
    );
    assert.equal(parsed.packageId, "ludens.example");
    assert.equal(Object.isFrozen(parsed), true);
  });
});

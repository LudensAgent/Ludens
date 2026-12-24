import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";

import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import {
  AdmissionGateError,
  createAdapterCatalog,
  createAdmissionGate,
  createPackageLifecycle,
  createPackageStateStore,
  type AdmissionGate,
  type OperatorRef,
  type PackageLifecycle,
  type PackageLifecycleOptions,
  type PackageRecord,
} from "@ludensagent/composition/packages";
import {
  createDeploymentStores,
  type KnowledgeStore,
} from "@ludensagent/composition/stores";
import { RegistryError } from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import {
  GRIDWORLD_BASE_SKILLS,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import type { KnowledgeIngestionInput } from "@ludensagent/cognitive-resources/knowledge";
import type { SkillRegistry } from "@ludensagent/capabilities/registry";
import {
  REFERENCE,
  editManifest,
  list,
  readJson,
  record,
  rehash,
  tempPackage,
  writeJson,
} from "./packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";
const OPERATOR: OperatorRef = { actorId: "operator", source: "test" };
const NOW = "2026-11-20T02:00:00Z";
const EPOCH = 1_763_686_400_000;

interface Controls {
  failIngest?: boolean;
  ingestPlainError?: boolean;
  ingestThrowString?: boolean;
  ingestExistsError?: boolean;
  failRegister?: boolean;
  registerNoop?: boolean;
  registerError?:
    | "identity_conflict"
    | "evidence_missing"
    | "storage_io_error";
  getExactError?: boolean;
  corruptValidationView?: boolean;
  vanishAfterRegister?: boolean;
  vanishAfterValidate?: boolean;
  failDisable?: boolean;
}

interface Fixture {
  readonly dir: string;
  readonly dataDir: string;
  readonly catalog: Awaited<ReturnType<typeof createAdapterCatalog>>;
  readonly stateStore: ReturnType<typeof createPackageStateStore>;
  readonly lifecycle: PackageLifecycle;
  readonly stores: Awaited<ReturnType<typeof createDeploymentStores>>;
  readonly controls: Controls;
  readonly cleanup: () => Promise<void>;
}

function knowledgeWithFailures(
  base: KnowledgeStore,
  controls: Controls
): KnowledgeStore {
  return {
    ...base,
    ingest(input, context) {
      if (controls.ingestThrowString === true) {
        return Promise.reject("string failure");
      }
      if (controls.ingestExistsError === true) {
        return Promise.reject(
          new DomainProviderError("invalid_input", "le document existe déjà", {
            details: { field: "source.canonicalId" },
          })
        );
      }
      if (controls.ingestPlainError === true) {
        return Promise.reject(new Error("plain failure"));
      }
      if (controls.failIngest === true) {
        return Promise.reject(
          new DomainProviderError("storage_error", "ingest failed")
        );
      }
      return base.ingest(input, context);
    },
    update(input, context) {
      return base.update(input, context);
    },
  };
}

function registryWithFailures(
  base: SkillRegistry,
  controls: Controls
): SkillRegistry {
  let registerCalls = 0;
  let validationCalls = 0;
  let hideNextRead = false;
  let hiding = false;
  return {
    ...base,
    recordValidation(input, context) {
      validationCalls += 1;
      if (controls.vanishAfterValidate === true && validationCalls === 3) {
        hiding = true;
      }
      return base.recordValidation(input, context);
    },
    registerBase(input, context) {
      registerCalls += 1;
      if (controls.vanishAfterRegister === true && registerCalls === 3) {
        hideNextRead = true;
      }
      if (controls.failRegister === true) {
        return Promise.reject(
          new RegistryError("storage_io_error", "register failed")
        );
      }
      if (controls.registerError !== undefined) {
        return Promise.reject(
          new RegistryError(controls.registerError, "injected")
        );
      }
      if (controls.registerNoop === true) {
        const hashed = withContentHash(input.definition);
        return Promise.resolve({
          mutationId: input.mutationId,
          operation: "register_base",
          ref: {
            namespace: hashed.namespace,
            skillId: hashed.skillId,
            version: hashed.version,
            contentHash: hashed.contentHash,
          },
          recordIds: [],
        });
      }
      return base.registerBase(input, context);
    },
    getExact(ref, context) {
      if (controls.getExactError === true) {
        return Promise.reject(
          new RegistryError("permission_denied", "injected read failure")
        );
      }
      if (hiding) {
        return Promise.reject(
          new RegistryError("not_found", "registration vanished")
        );
      }
      const pending = base.getExact(ref, context);
      if (hideNextRead) {
        hideNextRead = false;
        hiding = true;
      }
      return pending.then((view) => {
        if (
          controls.corruptValidationView === true &&
          ref.skillId === "grid.move_step"
        ) {
          return {
            ...view,
            definition: {
              ...view.definition,
              inputContract: { id: "missing.contract", version: "1" },
            },
          };
        }
        return view;
      });
    },
    disable(input, context) {
      if (controls.failDisable === true) {
        return Promise.reject(
          new RegistryError("storage_io_error", "disable injected")
        );
      }
      return base.disable(input, context);
    },
  };
}

async function fixture(
  options: {
    readonly modules?: readonly GameAdapterModule[];
    readonly inUse?: (packageId: string) => boolean | Promise<boolean>;
    readonly gate?: AdmissionGate;
    readonly providerIdFor?: (packageId: string) => string;
    readonly publishBase?: boolean;
  } = {}
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-lifecycle-"));
  const dataDir = join(dir, "data");
  const stores = await createDeploymentStores({
    dataDir,
    clock: () => EPOCH,
  });
  const controls: Controls = {};
  const catalog = await createAdapterCatalog(options.modules ?? [REFERENCE]);
  const stateStore = createPackageStateStore({
    path: join(dataDir, "deployment", "packages.json"),
    clock: () => NOW,
  });
  await stateStore.open();
  const lifecycleOptions: PackageLifecycleOptions = {
    catalog,
    stateStore,
    stores: {
      registry: registryWithFailures(stores.registry, controls),
      knowledge: knowledgeWithFailures(stores.knowledge, controls),
    },
    providerIdFor: options.providerIdFor ?? (() => PACKAGE_ID),
    clock: () => EPOCH,
    now: () => NOW,
    ...(options.inUse === undefined ? {} : { isPackageInUse: options.inUse }),
    ...(options.gate === undefined ? {} : { gate: options.gate }),
    ...(options.publishBase === undefined
      ? {}
      : { publishBase: options.publishBase }),
  };
  return {
    dir,
    dataDir,
    catalog,
    stateStore,
    stores,
    controls,
    lifecycle: createPackageLifecycle(lifecycleOptions),
    cleanup: async () => {
      await stores.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function releaseStatus(
  stores: Fixture["stores"],
  skillId: string
): Promise<string | undefined> {
  const summary = (
    await stores.registry.listAuthorized(
      { namespaces: ["gridworld"] },
      {
        actorId: "test",
        source: "test",
        permissions: ["registry.read"],
        readableNamespaces: ["gridworld"],
      }
    )
  ).find((entry) => entry.skillId === skillId && entry.kind === "base");
  if (summary === undefined) {
    return undefined;
  }
  const view = await stores.registry.getExact(
    {
      namespace: summary.namespace,
      skillId: summary.skillId,
      version: summary.version,
      contentHash: summary.contentHash,
    },
    {
      actorId: "test",
      source: "test",
      permissions: ["registry.read"],
      readableNamespaces: ["gridworld"],
    }
  );
  return view.releases[0]?.status ?? view.baseRegistration?.status;
}

async function installGridworld(
  lifecycle: PackageLifecycle
): Promise<PackageRecord> {
  const result = await lifecycle.install(PACKAGE_ID, OPERATOR);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) {
    throw new Error("install failed");
  }
  return result.record;
}

describe("admission gate", () => {
  it("drains active runs, closes during the task, and reopens", async () => {
    const gate = createAdmissionGate({ timeoutMs: 500 });
    let taskStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      taskStarted = resolve;
    });
    let releaseTask!: () => void;
    const endRun = gate.beginRun();
    assert.equal(gate.activeRuns(), 1);
    const task = gate.runExclusive(async () => {
      taskStarted();
      await new Promise<void>((resolve) => {
        releaseTask = resolve;
      });
      return gate.state();
    });
    endRun();
    await started;
    assert.throws(() => gate.beginRun(), AdmissionGateError);
    releaseTask();
    assert.equal(await task, "closed");
    assert.equal(gate.state(), "open");
    const release = gate.beginRun();
    assert.equal(gate.activeRuns(), 1);
    release();
    assert.equal(gate.activeRuns(), 0);
  });

  it("ignores a repeated release of the same admission", () => {
    const gate = createAdmissionGate();
    const endRun = gate.beginRun();
    endRun();
    endRun();
    assert.equal(gate.activeRuns(), 0);
  });

  it("waits for an active run and then proceeds", async () => {
    const gate = createAdmissionGate({ timeoutMs: 500 });
    const endRun = gate.beginRun();
    const task = gate.runExclusive(async () => "done");
    await new Promise<void>((resolve) => setImmediate(resolve));
    endRun();
    assert.equal(await task, "done");
    assert.equal(gate.state(), "open");
  });

  it("times out without running the task", async () => {
    const gate = createAdmissionGate({ timeoutMs: 0 });
    const endRun = gate.beginRun();
    await assert.rejects(
      gate.runExclusive(async () => undefined),
      (error: unknown) =>
        error instanceof AdmissionGateError && error.code === "gate_timeout"
    );
    assert.equal(gate.state(), "open");
    endRun();
  });
});

describe("package lifecycle", () => {
  it("installs the package, ingest knowledge and publishes base Skills", async () => {
    const fx = await fixture();
    try {
      const plan = await fx.lifecycle.plan(PACKAGE_ID);
      assert.equal(plan.ok, true);
      const record = await installGridworld(fx.lifecycle);
      assert.equal(record.state, "installed");
      assert.deepEqual(
        record.steps.map((step) => [step.step, step.status]),
        [
          ["precheck", "done"],
          ["knowledge", "done"],
          ["register", "done"],
          ["validate", "done"],
          ["publish", "done"],
          ["commit", "done"],
        ]
      );
      assert.equal(record.knowledgeDomains.length, 1);
      assert.equal(record.contractRefs.length, 8);
      assert.equal(record.baseRegistrations.length, 3);
      assert.ok(
        record.baseRegistrations.every(
          (entry) => entry.releaseStatus === "active"
        )
      );
      assert.equal(await releaseStatus(fx.stores, "grid.move_step"), "active");
      assert.equal(
        record.steps.find((step) => step.step === "publish")?.evidenceRef,
        "3 published, 0 reused"
      );

      const found = await fx.stores.knowledge.search(
        { query: "token" },
        { scope: { type: "global" } }
      );
      assert.ok(found.items.length > 0);

      const persisted = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
      });
      await persisted.open();
      assert.equal(persisted.read().packages[PACKAGE_ID]?.state, "installed");
    } finally {
      await fx.cleanup();
    }
  });

  it("creates no Session and no Run on install or enable", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const enabled = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enabled.ok, true);
      assert.deepEqual(await readdir(join(fx.dataDir, "sessions")), []);
      const pending = await fx.stores.journal.listPending({ limit: 10 });
      assert.deepEqual(pending.records, []);
    } finally {
      await fx.cleanup();
    }
  });

  it("enables, exposes activation facts, and disables", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const entry = fx.catalog.list()[0]!;
      const enabled = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enabled.ok, true);
      if (enabled.ok) {
        assert.equal(enabled.record.state, "enabled");
        assert.equal(enabled.record.allowlist?.digest, entry.moduleDigest);
      }
      const activation = await fx.lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(activation.ok, true);
      if (activation.ok) {
        assert.deepEqual(activation.activation.allowedNamespaces, ["gridworld"]);
        assert.deepEqual(activation.activation.knowledgeDomains, [
          "gridworld.mechanics",
        ]);
      }
      const disabled = await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
      assert.equal(disabled.ok, true);
      if (disabled.ok) {
        assert.equal(disabled.record.state, "installed");
        assert.equal(disabled.record.allowlist, undefined);
        assert.ok(
          disabled.record.history.some(
            (entry) =>
              entry.action === "in_use_check" &&
              entry.result === "unavailable"
          )
        );
      }
      const rejected = await fx.lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(rejected.ok, false);
      if (!rejected.ok) {
        assert.equal(rejected.code, "invalid_state");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("uninstalls without deleting knowledge or revoking registrations", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, true, JSON.stringify(uninstall));
      if (uninstall.ok) {
        assert.equal(uninstall.record.state, "available");
        assert.equal(uninstall.record.allowlist, undefined);
        assert.ok(
          uninstall.record.baseRegistrations.every(
            (entry) => entry.releaseStatus === "disabled"
          )
        );
        assert.ok(
          uninstall.record.history.some(
            (entry) =>
              entry.action === "in_use_check" &&
              entry.result === "unavailable"
          )
        );
      }
      assert.equal(await releaseStatus(fx.stores, "grid.move_step"), "disabled");
      const found = await fx.stores.knowledge.search(
        { query: "token" },
        { scope: { type: "global" } }
      );
      assert.ok(found.items.length > 0);

      const enable = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enable.ok, false);
      if (!enable.ok) {
        assert.equal(enable.code, "invalid_state");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("reinstalls after uninstall, reactivating disabled releases while skipping earlier steps", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
      await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      const reinstall = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(reinstall.ok, true, JSON.stringify(reinstall));
      if (reinstall.ok) {
        const tail = reinstall.record.steps.slice(-5);
        assert.deepEqual(
          tail.map((step) => [step.step, step.status]),
          [
            ["knowledge", "skipped"],
            ["register", "skipped"],
            ["validate", "skipped"],
            ["publish", "done"],
            ["commit", "done"],
          ]
        );
        assert.ok(
          reinstall.record.baseRegistrations.every(
            (entry) => entry.releaseStatus === "active"
          )
        );
        assert.equal(
          await releaseStatus(fx.stores, "grid.move_step"),
          "active"
        );
      }
      const enabled = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enabled.ok, true);
    } finally {
      await fx.cleanup();
    }
  });

  it("reinstalls under publishBase:false by reactivating disabled base registrations", async () => {
    const fx = await fixture({ publishBase: false });
    try {
      await installGridworld(fx.lifecycle);
      const first = fx.stateStore.read().packages[PACKAGE_ID]!.baseRegistrations[0]!;
      const view = await fx.stores.registry.getExact(first.skillRef, {
        actorId: "operator",
        source: "test",
        permissions: ["registry.read"],
      });
      await fx.stores.registry.disable(
        {
          ref: first.skillRef,
          reason: "disable_unpublished_base",
          mutationId: "disable-unpub-base-1",
          expectedRevision: view.aggregateRevision,
        },
        {
          actorId: "operator",
          source: "test",
          permissions: ["registry.read", "registry.lifecycle"],
        }
      );
      await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      const reinstall = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(reinstall.ok, true, JSON.stringify(reinstall));
      if (reinstall.ok) {
        const tail = reinstall.record.steps.slice(-5);
        assert.deepEqual(
          tail.map((step) => [step.step, step.status]),
          [
            ["knowledge", "skipped"],
            ["register", "done"],
            ["validate", "skipped"],
            ["publish", "skipped"],
            ["commit", "done"],
          ]
        );
        assert.ok(
          reinstall.record.baseRegistrations.every(
            (entry) => entry.releaseStatus === "registered"
          )
        );
      }
      const restored = await fx.stores.registry.getExact(first.skillRef, {
        actorId: "operator",
        source: "test",
        permissions: ["registry.read"],
      });
      assert.equal(restored.baseRegistration?.status, "registered");
    } finally {
      await fx.cleanup();
    }
  });

  it("reactivates releases disabled directly in L6 even when cached package record still says active", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const first = fx.stateStore.read().packages[PACKAGE_ID]!.baseRegistrations[0]!;
      const view = await fx.stores.registry.getExact(first.skillRef, {
        actorId: "operator",
        source: "test",
        permissions: ["registry.read"],
      });
      await fx.stores.registry.disable(
        {
          ref: first.skillRef,
          reason: "out_of_band_disable",
          mutationId: "oob-disable-1",
          expectedRevision: view.aggregateRevision,
        },
        {
          actorId: "operator",
          source: "test",
          permissions: ["registry.read", "registry.lifecycle"],
        }
      );
      // Simulate a stale cached PackageRecord left in available state with releaseStatus still "active".
      const stale = fx.stateStore.read().packages[PACKAGE_ID]!;
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: { ...stale, state: "available" },
          },
        },
        value: undefined,
      }));
      const reinstall = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(reinstall.ok, true, JSON.stringify(reinstall));
      assert.equal(
        await releaseStatus(fx.stores, first.skillRef.skillId),
        "active"
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects a reinstall with different content", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
      await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);

      const changed = await changedPackage();
      try {
        const nextStore = createPackageStateStore({
          path: join(fx.dataDir, "deployment", "packages.json"),
          clock: () => NOW,
        });
        await nextStore.open();
        const nextCatalog = await createAdapterCatalog([changed.module]);
        const nextLifecycle = createPackageLifecycle({
          catalog: nextCatalog,
          stateStore: nextStore,
          stores: {
            registry: fx.stores.registry,
            knowledge: fx.stores.knowledge,
          },
          providerIdFor: () => PACKAGE_ID,
          clock: () => EPOCH,
          now: () => NOW,
        });
        const reinstall = await nextLifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(reinstall.ok, false);
        if (!reinstall.ok) {
          assert.equal(reinstall.code, "registration_conflict");
        }
        assert.equal(nextStore.read().packages[PACKAGE_ID]?.state, "available");
      } finally {
        await rm(changed.dir, { recursive: true, force: true });
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("retries a failed knowledge step and resumes from it", async () => {
    const fx = await fixture();
    try {
      fx.controls.failIngest = true;
      const failed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.code, "knowledge_ingest_failed");
        assert.equal(failed.step, "knowledge");
        assert.equal(failed.record?.state, "install_failed");
      }
      fx.controls.failIngest = false;
      const retried = await fx.lifecycle.retry(PACKAGE_ID, OPERATOR);
      assert.equal(retried.ok, true, JSON.stringify(retried));
      if (retried.ok) {
        assert.equal(retried.record.state, "installed");
        assert.equal(retried.record.steps.at(-5)?.status, "done");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("skips completed steps after a later failure and a restart", async () => {
    const fx = await fixture();
    try {
      fx.controls.failRegister = true;
      const failed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.code, "registry_unavailable");
        assert.equal(failed.step, "register");
      }
      fx.controls.failRegister = false;

      const restarted = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await restarted.open();
      assert.equal(
        restarted.read().packages[PACKAGE_ID]?.state,
        "install_failed"
      );
      const restartedLifecycle = createPackageLifecycle({
        catalog: fx.catalog,
        stateStore: restarted,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH,
        now: () => NOW,
      });
      const retried = await restartedLifecycle.retry(PACKAGE_ID, OPERATOR);
      assert.equal(retried.ok, true, JSON.stringify(retried));
      if (retried.ok) {
        const knowledgeStep = retried.record.steps
          .filter((entry) => entry.step === "knowledge")
          .at(-1);
        assert.equal(knowledgeStep?.status, "skipped");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("uses update when the knowledge document already exists", async () => {
    const fx = await fixture();
    try {
      const plan = await fx.lifecycle.plan(PACKAGE_ID);
      assert.equal(plan.ok, true);
      if (!plan.ok) {
        return;
      }
      const asset = plan.plan.knowledge[0]!;
      const input: KnowledgeIngestionInput = {
        domain: asset.domain,
        source: {
          canonicalId: asset.canonicalId,
          fetchedAt: EPOCH,
          authority: asset.asset.authority,
        },
        ...(asset.asset.title === undefined
          ? {}
          : { title: asset.asset.title }),
        content: "# stale content\n",
        contentMediaType: asset.asset.mediaType,
      };
      await fx.stores.knowledge.ingest(input, {
        scope: { type: "global" },
      });
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, true, JSON.stringify(installed));

      const localized = await fixture();
      try {
        const localizedPlan = await localized.lifecycle.plan(PACKAGE_ID);
        assert.equal(localizedPlan.ok, true);
        if (localizedPlan.ok) {
          for (const localizedAsset of localizedPlan.plan.knowledge) {
            await localized.stores.knowledge.ingest(
              {
                domain: localizedAsset.domain,
                source: {
                  canonicalId: localizedAsset.canonicalId,
                  fetchedAt: EPOCH,
                  authority: localizedAsset.asset.authority,
                },
                content: "# stale\n",
                contentMediaType: localizedAsset.asset.mediaType,
              },
              { scope: { type: "global" } }
            );
          }
          localized.controls.ingestExistsError = true;
          const localizedInstall = await localized.lifecycle.install(
            PACKAGE_ID,
            OPERATOR
          );
          assert.equal(
            localizedInstall.ok,
            true,
            JSON.stringify(localizedInstall)
          );
        }
      } finally {
        await localized.cleanup();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("uses the default clock and timestamp sources", async () => {
    const fx = await fixture();
    try {
      const lifecycle = createPackageLifecycle({
        catalog: fx.catalog,
        stateStore: fx.stateStore,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
      });
      const installed = await lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, true, JSON.stringify(installed));
    } finally {
      await fx.cleanup();
    }
  });

  it("times out when active Runs do not drain", async () => {
    const gate = createAdmissionGate({ timeoutMs: 0 });
    const fx = await fixture({ gate });
    try {
      const endRun = gate.beginRun();
      const result = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "gate_timeout");
      }
      assert.equal(fx.stateStore.read().packages[PACKAGE_ID], undefined);
      endRun();
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, true);
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses disable and uninstall while a Session uses the package", async () => {
    const fx = await fixture({ inUse: () => true });
    try {
      await installGridworld(fx.lifecycle);
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, false);
      if (!uninstall.ok) {
        assert.equal(uninstall.code, "sessions_active");
      }
      const enable = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      // Session-in-use does not block enabling; it blocks taking the package
      // away from a running Session.
      assert.equal(enable.ok, true);
      const disable = await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
      assert.equal(disable.ok, false);
      if (!disable.ok) {
        assert.equal(disable.code, "sessions_active");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects activation when the catalog digest changes", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      const current = fx.stateStore.read().packages[PACKAGE_ID]!;
      const bogus = `sha256:${"0".repeat(64)}`;
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: {
              ...current,
              moduleDigest: bogus,
              allowlist: { ...current.allowlist!, digest: bogus },
            },
          },
        },
        value: undefined,
      }));
      const activation = await fx.lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(activation.ok, false);
      if (!activation.ok) {
        assert.equal(activation.code, "digest_mismatch");
      }

      const weakened = fx.stateStore.read().packages[PACKAGE_ID]!;
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: {
              ...weakened,
              allowlist: {
                ...weakened.allowlist!,
                digest: `sha256:${"1".repeat(64)}`,
              },
            },
          },
        },
        value: undefined,
      }));
      const rejected = await fx.lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(rejected.ok, false);
      if (!rejected.ok) {
        assert.equal(rejected.code, "allowlist_denied");
      }
      const enable = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enable.ok, false);
      if (!enable.ok) {
        assert.equal(enable.code, "invalid_state");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("reports catalog state, package detail, and retry state guards", async () => {
    const fx = await fixture();
    try {
      const before = await fx.lifecycle.listCatalog();
      assert.equal(before.length, 1);
      assert.equal(before[0]?.state, "available");
      assert.equal(before[0]?.upgradeAvailable, false);

      const missing = await fx.lifecycle.install("ludens.missing", OPERATOR);
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.equal(missing.code, "not_found");
      }
      const retryMissing = await fx.lifecycle.retry("ludens.missing", OPERATOR);
      assert.equal(retryMissing.ok, false);
      if (!retryMissing.ok) {
        assert.equal(retryMissing.code, "not_found");
      }

      await installGridworld(fx.lifecycle);
      const detail = await fx.lifecycle.inspect(PACKAGE_ID);
      assert.equal(detail.record?.state, "installed");
      assert.equal(detail.catalog?.state, "installed");
      assert.equal(detail.registrations.length, 3);
      assert.ok(
        detail.registrations.every(
          (entry) => entry.currentReleaseStatus === "active"
        )
      );
      assert.equal(detail.affectedDerivedSkills, 0);
      const retryInstalled = await fx.lifecycle.retry(PACKAGE_ID, OPERATOR);
      assert.equal(retryInstalled.ok, false);
      if (!retryInstalled.ok) {
        assert.equal(retryInstalled.code, "invalid_state");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects conflicting contracts across installed packages", async () => {
    const conflicting = await alternatePackage(false);
    try {
      const fx = await fixture({ modules: [REFERENCE, conflicting.module] });
      try {
        await installGridworld(fx.lifecycle);
        const install = await fx.lifecycle.install(
          "ludens.gridworld.alt",
          OPERATOR
        );
        assert.equal(install.ok, false);
        if (!install.ok) {
          assert.equal(install.code, "registration_conflict");
        }
        assert.equal(
          fx.stateStore.read().packages["ludens.gridworld.alt"],
          undefined
        );
      } finally {
        await fx.cleanup();
      }
    } finally {
      await rm(conflicting.dir, { recursive: true, force: true });
    }

    const compatible = await alternatePackage(true);
    try {
      const fx = await fixture({ modules: [REFERENCE, compatible.module] });
      try {
        await installGridworld(fx.lifecycle);
        const install = await fx.lifecycle.install(
          "ludens.gridworld.alt",
          OPERATOR
        );
        assert.equal(install.ok, true, JSON.stringify(install));
      } finally {
        await fx.cleanup();
      }
    } finally {
      await rm(compatible.dir, { recursive: true, force: true });
    }
  });

  it("reports a publish policy of register-only", async () => {
    const fx = await fixture({ publishBase: false });
    try {
      const installed = await installGridworld(fx.lifecycle);
      assert.equal(installed.state, "installed");
      assert.ok(
        installed.baseRegistrations.every(
          (entry) => entry.releaseStatus === "registered"
        )
      );
      const detail = await fx.lifecycle.inspect(PACKAGE_ID);
      assert.ok(
        detail.registrations.every(
          (entry) => entry.currentReleaseStatus === "registered"
        )
      );
      assert.equal(
        installed.steps.find((step) => step.step === "publish")?.evidenceRef,
        "register-only: 3 reused"
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("maps a stale state store to a failure", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const external = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await external.open();
      await external.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: state.packages,
        },
        value: undefined,
      }));
      const enabled = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enabled.ok, false);
      if (!enabled.ok) {
        assert.equal(enabled.code, "state_conflict");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("validates lifecycle options", () => {
    assert.throws(
      () => createPackageLifecycle({} as never),
      /requires catalog/
    );
    assert.throws(
      () =>
        createPackageLifecycle({
          catalog: { list: () => [], get: () => undefined, isTrustedModule: () => true },
        } as never),
      /requires stateStore/
    );
    assert.throws(
      () =>
        createPackageLifecycle({
          catalog: { list: () => [], get: () => undefined, isTrustedModule: () => true },
          stateStore: {} as never,
        } as never),
      /requires stores/
    );
    assert.throws(
      () =>
        createPackageLifecycle({
          catalog: { list: () => [], get: () => undefined, isTrustedModule: () => true },
          stateStore: {} as never,
          stores: {} as never,
        } as never),
      /requires providerIdFor/
    );
  });

  it("adopts existing registrations and releases after a step reset", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      const record = fx.stateStore.read().packages[PACKAGE_ID]!;
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: { ...record, steps: [] },
          },
        },
        value: undefined,
      }));
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, true, JSON.stringify(installed));
      if (installed.ok) {
        assert.deepEqual(
          installed.record.steps.map((step) => [step.step, step.status]),
          [
            ["precheck", "done"],
            ["knowledge", "done"],
            ["register", "done"],
            ["validate", "done"],
            ["publish", "done"],
            ["commit", "done"],
          ]
        );
        assert.ok(
          installed.record.baseRegistrations.every(
            (entry) => entry.releaseStatus === "active"
          )
        );
        assert.equal(
          await releaseStatus(fx.stores, "grid.move_step"),
          "active"
        );
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects an existing registration that does not match", async () => {
    const fx = await fixture();
    try {
      const skill = GRIDWORLD_BASE_SKILLS[0]!;
      const definition = gridworldBaseDefinitionFor(skill.skillId);
      await fx.stores.registry.registerBase(
        {
          definition,
          providerRegistrationRevision: "manual",
          contract: definition.execution.contract,
          implementation: {
            bindingKey: skill.bindingKey,
            implementationId: skill.implementationId,
            implementationVersion: "9.9.9",
          },
          mutationId: "manual-register",
          expectedRevision: 0,
        },
        {
          actorId: "test",
          source: "test",
          permissions: ["registry.base.register"],
          providerId: PACKAGE_ID,
        }
      );
      const install = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(install.ok, false);
      if (!install.ok) {
        assert.equal(install.code, "registration_conflict");
        assert.equal(install.step, "register");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("records the frozen provider registration revision", async () => {
    const fx = await fixture();
    try {
      const record = await installGridworld(fx.lifecycle);
      const registration = record.baseRegistrations[0]!;
      const view = await fx.stores.registry.getExact(registration.skillRef, {
        actorId: "test",
        source: "test",
        permissions: ["registry.read"],
        readableNamespaces: ["gridworld"],
      });
      const skill = GRIDWORLD_BASE_SKILLS[0]!;
      const canonical = JSON.stringify({
        canonicalizationVersion: 1,
        format: "ludens.base-registration-declaration",
        implementation: {
          bindingKey: skill.bindingKey,
          implementationId: skill.implementationId,
          implementationVersion: skill.implementationVersion,
        },
        providerId: PACKAGE_ID,
        ref: {
          contentHash: registration.skillRef.contentHash,
          namespace: registration.skillRef.namespace,
          skillId: registration.skillRef.skillId,
          version: registration.skillRef.version,
        },
        schemaVersion: 1,
      });
      const expected = `sha256:${createHash("sha256")
        .update(canonical, "utf8")
        .digest("hex")}`;
      assert.equal(
        view.baseRegistration?.providerRegistrationRevision,
        expected
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("fails closed when another version of a Skill identity exists", async () => {
    const fx = await fixture();
    try {
      const skill = GRIDWORLD_BASE_SKILLS[0]!;
      const base = gridworldBaseDefinitionFor(skill.skillId);
      const next = { ...base, version: "2.0.0" };
      await fx.stores.registry.registerBase(
        {
          definition: next,
          providerRegistrationRevision: "manual",
          contract: base.execution.contract,
          implementation: {
            bindingKey: skill.bindingKey,
            implementationId: skill.implementationId,
            implementationVersion: skill.implementationVersion,
          },
          mutationId: "manual-v2",
          expectedRevision: 0,
        },
        {
          actorId: "test",
          source: "test",
          permissions: ["registry.base.register"],
          providerId: PACKAGE_ID,
        }
      );
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, false);
      if (!installed.ok) {
        assert.equal(installed.code, "registration_conflict");
        assert.equal(installed.step, "register");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("maps registry failures to lifecycle codes", async (t) => {
    const cases: readonly {
      readonly name: string;
      readonly control: NonNullable<Controls["registerError"]>;
      readonly code: string;
    }[] = [
      { name: "identity conflict", control: "identity_conflict", code: "registration_conflict" },
      { name: "missing evidence", control: "evidence_missing", code: "validation_failed" },
      { name: "storage error", control: "storage_io_error", code: "registry_unavailable" },
    ];
    for (const entry of cases) {
      await t.test(entry.name, async () => {
        const fx = await fixture();
        try {
          fx.controls.registerError = entry.control;
          const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
          assert.equal(installed.ok, false);
          if (!installed.ok) {
            assert.equal(installed.code, entry.code);
          }
        } finally {
          await fx.cleanup();
        }
      });
    }
  });

  it("maps an unexpected knowledge error and a missing post-registration", async (t) => {
    await t.test("plain knowledge error", async () => {
      const fx = await fixture();
      try {
        fx.controls.ingestPlainError = true;
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "io_error");
        }
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("non-Error knowledge failure", async () => {
      const fx = await fixture();
      try {
        fx.controls.ingestThrowString = true;
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "io_error");
        }
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("registration vanished", async () => {
      const fx = await fixture();
      try {
        fx.controls.registerNoop = true;
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "registry_unavailable");
        }
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("unexpected read failure", async () => {
      const fx = await fixture();
      try {
        fx.controls.getExactError = true;
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "registry_unavailable");
        }
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects an empty or failing trusted provider id", async (t) => {
    await t.test("empty id", async () => {
      const fx = await fixture({ providerIdFor: () => "" });
      try {
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "identity_mismatch");
          assert.equal(installed.step, "precheck");
        }
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("throwing resolver", async () => {
      const fx = await fixture({
        providerIdFor: () => {
          throw new Error("provider mapping missing");
        },
      });
      try {
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "identity_mismatch");
        }
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("fails when a registration vanishes mid-saga", async (t) => {
    await t.test("before validation", async () => {
      const fx = await fixture();
      try {
        fx.controls.vanishAfterRegister = true;
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "registry_unavailable");
          assert.equal(installed.step, "validate");
        }
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("before publish", async () => {
      const fx = await fixture();
      try {
        fx.controls.vanishAfterValidate = true;
        const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
        assert.equal(installed.ok, false);
        if (!installed.ok) {
          assert.equal(installed.code, "registry_unavailable");
          assert.equal(installed.step, "publish");
        }
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("reports a validation failure", async () => {
    const fx = await fixture();
    try {
      fx.controls.corruptValidationView = true;
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, false);
      if (!installed.ok) {
        assert.equal(installed.code, "validation_failed");
        assert.equal(installed.step, "validate");
        assert.equal(installed.record?.state, "install_failed");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects installing an already enabled package", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, false);
      if (!installed.ok) {
        assert.equal(installed.code, "invalid_state");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects enabling when the recorded digest no longer matches", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const record = fx.stateStore.read().packages[PACKAGE_ID]!;
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: {
              ...record,
              moduleDigest: `sha256:${"9".repeat(64)}`,
            },
          },
        },
        value: undefined,
      }));
      const enabled = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enabled.ok, false);
      if (!enabled.ok) {
        assert.equal(enabled.code, "digest_mismatch");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("reports missing packages and state guards", async () => {
    const fx = await fixture();
    try {
      const plan = await fx.lifecycle.plan("ludens.missing");
      assert.equal(plan.ok, false);
      if (!plan.ok) {
        assert.equal(plan.code, "not_found");
      }
      const missing = await fx.lifecycle.install("ludens.missing", OPERATOR);
      assert.equal(missing.ok, false);
      const enable = await fx.lifecycle.enable("ludens.missing", OPERATOR);
      assert.equal(enable.ok, false);
      if (!enable.ok) {
        assert.equal(enable.code, "not_found");
      }
      const disable = await fx.lifecycle.disable("ludens.missing", OPERATOR);
      assert.equal(disable.ok, false);
      if (!disable.ok) {
        assert.equal(disable.code, "not_found");
      }
      const uninstall = await fx.lifecycle.uninstall("ludens.missing", OPERATOR);
      assert.equal(uninstall.ok, false);
      if (!uninstall.ok) {
        assert.equal(uninstall.code, "not_found");
      }
      const activation = await fx.lifecycle.resolveActivation({
        packageId: "ludens.missing",
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(activation.ok, false);
      if (!activation.ok) {
        assert.equal(activation.code, "not_found");
      }
      const detail = await fx.lifecycle.inspect("ludens.missing");
      assert.equal(detail.record, null);
      assert.equal(detail.catalog, null);
      assert.equal(detail.plan.ok, false);

      await installGridworld(fx.lifecycle);
      const disableInstalled = await fx.lifecycle.disable(
        PACKAGE_ID,
        OPERATOR
      );
      assert.equal(disableInstalled.ok, false);
      if (!disableInstalled.ok) {
        assert.equal(disableInstalled.code, "invalid_state");
      }
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      const uninstallEnabled = await fx.lifecycle.uninstall(
        PACKAGE_ID,
        OPERATOR
      );
      assert.equal(uninstallEnabled.ok, false);
      if (!uninstallEnabled.ok) {
        assert.equal(uninstallEnabled.code, "invalid_state");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("uninstalls when a release is already disabled", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const record = fx.stateStore.read().packages[PACKAGE_ID]!;
      const registration = record.baseRegistrations[0]!;
      const context = {
        actorId: "test",
        source: "test",
        permissions: ["registry.read", "registry.lifecycle"] as const,
        readableNamespaces: ["gridworld"],
      };
      const view = await fx.stores.registry.getExact(
        registration.skillRef,
        { ...context, permissions: [...context.permissions] }
      );
      await fx.stores.registry.disable(
        {
          ref: registration.skillRef,
          reason: "manual",
          mutationId: "manual-disable",
          expectedRevision: view.aggregateRevision,
        },
        { ...context, permissions: [...context.permissions] }
      );
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, true, JSON.stringify(uninstall));
      if (uninstall.ok) {
        assert.equal(
          uninstall.record.baseRegistrations[0]?.releaseStatus,
          "disabled"
        );
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("retries a failed uninstall", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      fx.controls.failDisable = true;
      const failed = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.code, "registry_unavailable");
        assert.equal(failed.step, "disable_releases");
        assert.equal(failed.record?.state, "uninstall_failed");
      }
      fx.controls.failDisable = false;
      const retried = await fx.lifecycle.retry(PACKAGE_ID, OPERATOR);
      assert.equal(retried.ok, true, JSON.stringify(retried));
      if (retried.ok) {
        assert.equal(retried.record.state, "available");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("counts derived Skills that depend on the package", async () => {
    const fx = await fixture();
    try {
      const record = await installGridworld(fx.lifecycle);
      const baseRef = record.baseRegistrations[0]!.skillRef;
      const summary = {
        kind: "derived" as const,
        namespace: "gridworld",
        skillId: "grid.derived",
        version: "1.0.0",
        contentHash: `sha256:${"d".repeat(64)}`,
      };
      const view = {
        definition: {
          kind: "derived",
          dependencyRefs: [baseRef],
        },
        baseRegistration: null,
        releases: [],
        lifecycle: [],
        defaultReleaseId: null,
        aggregateRevision: 0,
      } as never;
      const derivedRegistry: SkillRegistry = {
        ...fx.stores.registry,
        listAuthorized: () =>
          Promise.resolve([
            summary,
            {
              kind: "base" as const,
              namespace: "gridworld",
              skillId: "grid.move_step",
              version: "1.0.0",
              contentHash: baseRef.contentHash,
            },
          ]),
        getExact: (ref, context) =>
          ref.skillId === "grid.derived"
            ? Promise.resolve(view)
            : fx.stores.registry.getExact(ref, context),
      };
      const lifecycle = createPackageLifecycle({
        catalog: fx.catalog,
        stateStore: fx.stateStore,
        stores: {
          registry: derivedRegistry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH,
        now: () => NOW,
      });
      assert.equal((await lifecycle.inspect(PACKAGE_ID)).affectedDerivedSkills, 1);

      const failingRegistry: SkillRegistry = {
        ...fx.stores.registry,
        listAuthorized: () => Promise.reject(new Error("unavailable")),
      };
      const failingLifecycle = createPackageLifecycle({
        catalog: fx.catalog,
        stateStore: fx.stateStore,
        stores: {
          registry: failingRegistry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH,
        now: () => NOW,
      });
      assert.equal(
        (await failingLifecycle.inspect(PACKAGE_ID)).affectedDerivedSkills,
        null
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("maps a stale state store during install", async () => {
    const fx = await fixture();
    try {
      const external = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await external.open();
      await external.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: state.packages,
        },
        value: undefined,
      }));
      const installed = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(installed.ok, false);
      if (!installed.ok) {
        assert.equal(installed.code, "state_conflict");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects activation with a mismatched identity or missing catalog", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const emptyStore = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await emptyStore.open();
      const emptyCatalog = await createAdapterCatalog([]);
      const emptyLifecycle = createPackageLifecycle({
        catalog: emptyCatalog,
        stateStore: emptyStore,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH,
        now: () => NOW,
      });
      const enableMissing = await emptyLifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enableMissing.ok, false);
      if (!enableMissing.ok) {
        assert.equal(enableMissing.code, "not_found");
      }

      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      const mismatch = await fx.lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "9.9.9",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) {
        assert.equal(mismatch.code, "digest_mismatch");
      }

      const enabledStore = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await enabledStore.open();
      const enabledLifecycle = createPackageLifecycle({
        catalog: emptyCatalog,
        stateStore: enabledStore,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH,
        now: () => NOW,
      });
      const missing = await enabledLifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.equal(missing.code, "not_found");
      }
      const plan = await enabledLifecycle.plan(PACKAGE_ID);
      assert.equal(plan.ok, false);
      assert.equal((await enabledLifecycle.inspect(PACKAGE_ID)).catalog, null);
    } finally {
      await fx.cleanup();
    }
  });

  it("maps gate timeouts during enable and disable", async () => {
    const gate = createAdmissionGate({ timeoutMs: 0 });
    const fx = await fixture({ gate });
    try {
      await installGridworld(fx.lifecycle);
      const endRun = gate.beginRun();
      const enable = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enable.ok, false);
      if (!enable.ok) {
        assert.equal(enable.code, "gate_timeout");
      }
      endRun();
      assert.equal((await fx.lifecycle.enable(PACKAGE_ID, OPERATOR)).ok, true);

      const endSecond = gate.beginRun();
      const disable = await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
      assert.equal(disable.ok, false);
      if (!disable.ok) {
        assert.equal(disable.code, "gate_timeout");
      }
      endSecond();
      assert.equal((await fx.lifecycle.disable(PACKAGE_ID, OPERATOR)).ok, true);

      const endThird = gate.beginRun();
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, false);
      if (!uninstall.ok) {
        assert.equal(uninstall.code, "gate_timeout");
      }
      endThird();
    } finally {
      await fx.cleanup();
    }
  });

  it("propagates unexpected operator failures", async (t) => {
    const throwingStore = (
      base: ReturnType<typeof createPackageStateStore>
    ): ReturnType<typeof createPackageStateStore> => ({
      ...base,
      mutate: () => Promise.reject(new Error("unexpected store failure")),
    });
    const build = (
      fx: Fixture,
      stateStore: ReturnType<typeof createPackageStateStore>
    ): PackageLifecycle =>
      createPackageLifecycle({
        catalog: fx.catalog,
        stateStore,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH,
        now: () => NOW,
      });

    await t.test("install", async () => {
      const fx = await fixture();
      try {
        await assert.rejects(
          build(fx, throwingStore(fx.stateStore)).install(PACKAGE_ID, OPERATOR),
          /unexpected store failure/
        );
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("uninstall", async () => {
      const fx = await fixture();
      try {
        await installGridworld(fx.lifecycle);
        await assert.rejects(
          build(fx, throwingStore(fx.stateStore)).uninstall(
            PACKAGE_ID,
            OPERATOR
          ),
          /unexpected store failure/
        );
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("enable", async () => {
      const fx = await fixture();
      try {
        await installGridworld(fx.lifecycle);
        await assert.rejects(
          build(fx, throwingStore(fx.stateStore)).enable(PACKAGE_ID, OPERATOR),
          /unexpected store failure/
        );
      } finally {
        await fx.cleanup();
      }
    });

    await t.test("disable", async () => {
      const fx = await fixture();
      try {
        await installGridworld(fx.lifecycle);
        await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
        await assert.rejects(
          build(fx, throwingStore(fx.stateStore)).disable(PACKAGE_ID, OPERATOR),
          /unexpected store failure/
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("maps an in-use query failure", async () => {
    const fx = await fixture({
      inUse: () => {
        throw new Error("session service unavailable");
      },
    });
    try {
      await installGridworld(fx.lifecycle);
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, false);
      if (!uninstall.ok) {
        assert.equal(uninstall.code, "io_error");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("installs rich knowledge and observation/event schema assets", async () => {
    const rich = await richPackage();
    try {
      const fx = await fixture({ modules: [rich.module] });
      try {
        const installed = await fx.lifecycle.install(
          "ludens.gridworld.rich",
          OPERATOR
        );
        assert.equal(installed.ok, true, JSON.stringify(installed));
        if (installed.ok) {
          assert.equal(installed.record.knowledgeDomains.length, 1);
          assert.deepEqual(installed.record.contractRefs, [
            "ludens.gridworld.rich.observation.world@1",
            "ludens.gridworld.rich.event.signal@1",
          ]);
          assert.equal(installed.record.baseRegistrations.length, 0);
        }
        const detail = await fx.lifecycle.inspect("ludens.gridworld.rich");
        assert.equal(detail.affectedDerivedSkills, 0);
        assert.equal(detail.registrations.length, 0);
        const found = await fx.stores.knowledge.search(
          { query: "facts" },
          { scope: { type: "global" } }
        );
        assert.ok(found.items.length > 0);
      } finally {
        await fx.cleanup();
      }
    } finally {
      await rm(rich.dir, { recursive: true, force: true });
    }
  });

  it("fails cross-package revalidation", async (t) => {
    await t.test("missing catalog entry for an installed package", async () => {
      const compatible = await alternatePackage(true);
      try {
        const fx = await fixture({
          modules: [REFERENCE, compatible.module],
        });
        try {
          await installGridworld(fx.lifecycle);
          const otherStore = createPackageStateStore({
            path: join(fx.dataDir, "deployment", "packages.json"),
            clock: () => NOW,
          });
          await otherStore.open();
          const otherCatalog = await createAdapterCatalog([
            compatible.module,
          ]);
          const otherLifecycle = createPackageLifecycle({
            catalog: otherCatalog,
            stateStore: otherStore,
            stores: {
              registry: fx.stores.registry,
              knowledge: fx.stores.knowledge,
            },
            providerIdFor: () => PACKAGE_ID,
            clock: () => EPOCH,
            now: () => NOW,
          });
          const install = await otherLifecycle.install(
            "ludens.gridworld.alt",
            OPERATOR
          );
          assert.equal(install.ok, false);
          if (!install.ok) {
            assert.equal(install.code, "registration_conflict");
          }
        } finally {
          await fx.cleanup();
        }
      } finally {
        await rm(compatible.dir, { recursive: true, force: true });
      }
    });

    await t.test("installed package shares no contracts", async () => {
      const compatible = await alternatePackage(true);
      const rich = await richPackage();
      try {
        const fx = await fixture({
          modules: [rich.module, compatible.module],
        });
        try {
          const richInstall = await fx.lifecycle.install(
            "ludens.gridworld.rich",
            OPERATOR
          );
          assert.equal(richInstall.ok, true, JSON.stringify(richInstall));
          const install = await fx.lifecycle.install(
            "ludens.gridworld.alt",
            OPERATOR
          );
          assert.equal(install.ok, true, JSON.stringify(install));
        } finally {
          await fx.cleanup();
        }
      } finally {
        await rm(compatible.dir, { recursive: true, force: true });
        await rm(rich.dir, { recursive: true, force: true });
      }
    });

    await t.test("installed record digest no longer matches", async () => {
      const compatible = await alternatePackage(true);
      try {
        const fx = await fixture({
          modules: [REFERENCE, compatible.module],
        });
        try {
          await installGridworld(fx.lifecycle);
          const record = fx.stateStore.read().packages[PACKAGE_ID]!;
          await fx.stateStore.mutate((state) => ({
            next: {
              revision: state.revision + 1,
              packages: {
                ...state.packages,
                [PACKAGE_ID]: {
                  ...record,
                  moduleDigest: `sha256:${"7".repeat(64)}`,
                },
              },
            },
            value: undefined,
          }));
          const install = await fx.lifecycle.install(
            "ludens.gridworld.alt",
            OPERATOR
          );
          assert.equal(install.ok, false);
          if (!install.ok) {
            assert.equal(install.code, "registration_conflict");
          }
        } finally {
          await fx.cleanup();
        }
      } finally {
        await rm(compatible.dir, { recursive: true, force: true });
      }
    });
  });

  it("fails uninstall when a recorded registration is missing", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const record = fx.stateStore.read().packages[PACKAGE_ID]!;
      const broken = {
        ...record.baseRegistrations[0]!,
        skillRef: {
          ...record.baseRegistrations[0]!.skillRef,
          contentHash: `sha256:${"f".repeat(64)}`,
        },
      };
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: {
              ...record,
              baseRegistrations: [
                broken,
                ...record.baseRegistrations.slice(1),
              ],
            },
          },
        },
        value: undefined,
      }));
      const detail = await fx.lifecycle.inspect(PACKAGE_ID);
      assert.equal(detail.registrations[0]?.currentReleaseStatus, "missing");
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, false);
      if (!uninstall.ok) {
        assert.equal(uninstall.code, "registry_unavailable");
        assert.equal(uninstall.record?.state, "uninstall_failed");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("maps a stale state store during disable", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      const external = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await external.open();
      await external.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: state.packages,
        },
        value: undefined,
      }));
      const disabled = await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
      assert.equal(disabled.ok, false);
      if (!disabled.ok) {
        assert.equal(disabled.code, "state_conflict");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("maps a stale state store during uninstall", async () => {
    const fx = await fixture();
    try {
      await installGridworld(fx.lifecycle);
      const external = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await external.open();
      await external.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: state.packages,
        },
        value: undefined,
      }));
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, false);
      if (!uninstall.ok) {
        assert.equal(uninstall.code, "state_conflict");
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("upgrades an installed package in place when only stopped sessions exist and preserves approval gates", async () => {
    const fx = await fixture();
    const bumped = await sameVersionBumpedSkillPackage("1.1.0");
    try {
      await installGridworld(fx.lifecycle);
      const firstEnable = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(firstEnable.ok, true, JSON.stringify(firstEnable));

      const oldRecord = fx.stateStore.read().packages[PACKAGE_ID]!;
      const oldMoveRef = oldRecord.baseRegistrations.find(
        (entry) => entry.skillRef.skillId === "grid.move_step"
      )!.skillRef;

      // Simulate restarting with an updated catalog build of the same packageVersion.
      let activeRunningSession = true;
      const hasStoppedSession = true;
      const nextStore = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await nextStore.open();
      const nextCatalog = await createAdapterCatalog([bumped.module]);
      const nextLifecycle = createPackageLifecycle({
        catalog: nextCatalog,
        stateStore: nextStore,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        isPackageInUse: (_pkg, _ver, opts) =>
          opts?.includeStopped === true
            ? activeRunningSession || hasStoppedSession
            : activeRunningSession,
        clock: () => EPOCH + 1000,
        now: () => NOW,
      });

      const listedBefore = await nextLifecycle.listCatalog();
      assert.equal(listedBefore[0]?.state, "enabled");
      assert.equal(listedBefore[0]?.upgradeAvailable, true);

      // Cannot upgrade directly while enabled — operator must disable first.
      const upgradeWhileEnabled = await nextLifecycle.upgrade(
        PACKAGE_ID,
        OPERATOR
      );
      assert.equal(upgradeWhileEnabled.ok, false);
      if (!upgradeWhileEnabled.ok) {
        assert.equal(upgradeWhileEnabled.code, "invalid_state");
      }

      // Stop running session so disable succeeds; stopped session remains.
      activeRunningSession = false;
      const disabled = await nextLifecycle.disable(PACKAGE_ID, OPERATOR);
      assert.equal(disabled.ok, true, JSON.stringify(disabled));

      // Security gate: enable before upgrade must still fail with digest_mismatch.
      const enableBeforeUpgrade = await nextLifecycle.enable(
        PACKAGE_ID,
        OPERATOR
      );
      assert.equal(enableBeforeUpgrade.ok, false);
      if (!enableBeforeUpgrade.ok) {
        assert.equal(enableBeforeUpgrade.code, "digest_mismatch");
      }

      // Uninstall remains blocked by the stopped session.
      const blockedUninstall = await nextLifecycle.uninstall(
        PACKAGE_ID,
        OPERATOR
      );
      assert.equal(blockedUninstall.ok, false);
      if (!blockedUninstall.ok) {
        assert.equal(blockedUninstall.code, "sessions_active");
      }

      // Active running session must still block in-place upgrade without mutating state.
      activeRunningSession = true;
      const blockedUpgrade = await nextLifecycle.upgrade(PACKAGE_ID, OPERATOR);
      assert.equal(blockedUpgrade.ok, false);
      if (!blockedUpgrade.ok) {
        assert.equal(blockedUpgrade.code, "sessions_active");
      }
      assert.equal(
        nextStore.read().packages[PACKAGE_ID]?.moduleDigest,
        oldRecord.moduleDigest
      );

      // With only stopped sessions, in-place upgrade succeeds and disables superseded release.
      activeRunningSession = false;
      const upgraded = await nextLifecycle.upgrade(PACKAGE_ID, OPERATOR);
      assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
      if (upgraded.ok) {
        assert.equal(upgraded.record.state, "installed");
        assert.equal(upgraded.record.allowlist, undefined);
        assert.equal(
          upgraded.record.moduleDigest,
          nextCatalog.get(PACKAGE_ID)?.moduleDigest
        );
        assert.equal(
          upgraded.record.manifestDigest,
          nextCatalog.get(PACKAGE_ID)?.manifestDigest
        );
        assert.ok(
          upgraded.record.steps.some(
            (step) => step.step === "disable_releases" && step.status === "done"
          )
        );
        assert.ok(
          upgraded.record.history.some(
            (entry) => entry.action === "upgrade_started"
          )
        );
        assert.ok(
          upgraded.record.history.some(
            (entry) =>
              entry.action === "upgrade" && entry.result === "installed"
          )
        );
        const newMove = upgraded.record.baseRegistrations.find(
          (entry) => entry.skillRef.skillId === "grid.move_step"
        );
        assert.equal(newMove?.skillRef.version, "1.1.0");
        assert.equal(newMove?.releaseStatus, "active");
      }

      // Old superseded release is disabled while new version and unchanged skills stay active.
      const readCtx = {
        actorId: "operator",
        source: "test",
        permissions: ["registry.read" as const],
      };
      const oldView = await fx.stores.registry.getExact(oldMoveRef, readCtx);
      assert.equal(oldView.releases[0]?.status, "disabled");
      const newRecord = nextStore.read().packages[PACKAGE_ID]!;
      const newMoveRef = newRecord.baseRegistrations.find(
        (entry) => entry.skillRef.skillId === "grid.move_step"
      )!.skillRef;
      const newView = await fx.stores.registry.getExact(newMoveRef, readCtx);
      assert.equal(newView.releases[0]?.status, "active");
      assert.equal(await releaseStatus(fx.stores, "grid.pick"), "active");

      // Knowledge was updated in place.
      const foundKnowledge = await fx.stores.knowledge.search(
        { query: "upgraded-knowledge-marker" },
        { scope: { type: "global" } }
      );
      assert.ok(foundKnowledge.items.length > 0);

      // Explicit operator enable approves new digests and activation succeeds.
      const enabledAfter = await nextLifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(enabledAfter.ok, true, JSON.stringify(enabledAfter));
      if (enabledAfter.ok) {
        assert.equal(
          enabledAfter.record.allowlist?.digest,
          nextCatalog.get(PACKAGE_ID)?.moduleDigest
        );
      }
      const activated = await nextLifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: "gridworld",
        runtimeVersion: "0.1.0",
      });
      assert.equal(activated.ok, true, JSON.stringify(activated));
    } finally {
      await rm(bumped.dir, { recursive: true, force: true });
      await fx.cleanup();
    }
  });

  it("resumes a failed in-place upgrade via retry without losing upgrade semantics", async () => {
    const fx = await fixture();
    const bumped = await sameVersionBumpedSkillPackage("1.1.0");
    try {
      await installGridworld(fx.lifecycle);
      const oldMoveRef = fx.stateStore
        .read()
        .packages[PACKAGE_ID]!.baseRegistrations.find(
          (entry) => entry.skillRef.skillId === "grid.move_step"
        )!.skillRef;

      const nextControls: Controls = { failRegister: true };
      const nextStore = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await nextStore.open();
      const nextCatalog = await createAdapterCatalog([bumped.module]);
      const nextLifecycle = createPackageLifecycle({
        catalog: nextCatalog,
        stateStore: nextStore,
        stores: {
          registry: registryWithFailures(fx.stores.registry, nextControls),
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH + 2000,
        now: () => NOW,
      });

      const failed = await nextLifecycle.upgrade(PACKAGE_ID, OPERATOR);
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.code, "registry_unavailable");
        assert.equal(failed.step, "register");
        assert.equal(failed.record?.state, "install_failed");
        assert.ok(
          failed.record?.history.some(
            (entry) => entry.action === "upgrade_failed"
          )
        );
      }

      nextControls.failRegister = false;
      const retried = await nextLifecycle.retry(PACKAGE_ID, OPERATOR);
      assert.equal(retried.ok, true, JSON.stringify(retried));
      if (retried.ok) {
        assert.equal(retried.record.state, "installed");
        const latestKnowledge = retried.record.steps
          .filter((step) => step.step === "knowledge")
          .at(-1);
        assert.equal(latestKnowledge?.status, "skipped");
        assert.ok(
          retried.record.baseRegistrations.some(
            (entry) =>
              entry.skillRef.skillId === "grid.move_step" &&
              entry.skillRef.version === "1.1.0"
          )
        );
      }
      const oldView = await fx.stores.registry.getExact(oldMoveRef, {
        actorId: "operator",
        source: "test",
        permissions: ["registry.read"],
      });
      assert.equal(oldView.releases[0]?.status, "disabled");
    } finally {
      await rm(bumped.dir, { recursive: true, force: true });
      await fx.cleanup();
    }
  });

  it("preserves shared base releases referenced by a sibling version during in-place upgrade", async () => {
    const sibling = await tempPackage(
      async (dir) => {
        await editManifest(dir, (manifest) => {
          manifest.packageVersion = "2.0.0";
          record(manifest.adapter).runtimeVersion = "2.0.0";
        });
      },
      {
        descriptor: {
          ...REFERENCE.descriptor,
          runtimeVersion: "2.0.0",
        },
      }
    );
    const bumpedV1 = await sameVersionBumpedSkillPackage("1.1.0");
    const fx = await fixture({ modules: [REFERENCE, sibling.module] });
    try {
      const inst1 = await fx.lifecycle.install(PACKAGE_ID, OPERATOR, "1.0.0");
      assert.equal(inst1.ok, true, JSON.stringify(inst1));
      const inst2 = await fx.lifecycle.install(PACKAGE_ID, OPERATOR, "2.0.0");
      assert.equal(inst2.ok, true, JSON.stringify(inst2));
      const en2 = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR, "2.0.0");
      assert.equal(en2.ok, true, JSON.stringify(en2));

      const sharedMoveRef = fx.stateStore
        .read()
        .packages[PACKAGE_ID]!.baseRegistrations.find(
          (entry) => entry.skillRef.skillId === "grid.move_step"
        )!.skillRef;

      const nextStore = createPackageStateStore({
        path: join(fx.dataDir, "deployment", "packages.json"),
        clock: () => NOW,
      });
      await nextStore.open();
      const nextCatalog = await createAdapterCatalog([
        bumpedV1.module,
        sibling.module,
      ]);
      const nextLifecycle = createPackageLifecycle({
        catalog: nextCatalog,
        stateStore: nextStore,
        stores: {
          registry: fx.stores.registry,
          knowledge: fx.stores.knowledge,
        },
        providerIdFor: () => PACKAGE_ID,
        clock: () => EPOCH + 3000,
        now: () => NOW,
      });

      const upgraded = await nextLifecycle.upgrade(
        PACKAGE_ID,
        OPERATOR,
        "1.0.0"
      );
      assert.equal(upgraded.ok, true, JSON.stringify(upgraded));

      const sharedView = await fx.stores.registry.getExact(sharedMoveRef, {
        actorId: "operator",
        source: "test",
        permissions: ["registry.read"],
      });
      assert.equal(
        sharedView.releases[0]?.status,
        "active",
        "sibling 2.0.0 still references grid.move_step@1.0.0"
      );
    } finally {
      await rm(sibling.dir, { recursive: true, force: true });
      await rm(bumpedV1.dir, { recursive: true, force: true });
      await fx.cleanup();
    }
  });
});

async function sameVersionBumpedSkillPackage(
  bumpedVersion: string
): Promise<{
  readonly dir: string;
  readonly module: GameAdapterModule;
}> {
  return tempPackage(async (dir) => {
    const manifestPath = join(dir, "assets", "ludens.game.json");
    const manifest = await readJson(manifestPath);
    const assets = record(manifest.assets);
    const base = list(record(assets.skills).base);
    const moveEntry = record(
      base.find((item) => record(item).skillId === "grid.move_step")
    );
    moveEntry.version = bumpedVersion;
    const skillRelPath = String(moveEntry.path);
    const skillPath = join(dir, "assets", skillRelPath);
    const skillDef = await readJson(skillPath);
    record(skillDef.definition).version = bumpedVersion;
    await writeJson(skillPath, skillDef);

    const knowledgeList = list(assets.knowledge);
    const firstKnowledgeRelPath = String(record(knowledgeList[0]).path);
    const knowledgePath = join(dir, "assets", firstKnowledgeRelPath);
    const existingDoc = await readFile(knowledgePath, "utf8");
    await writeFile(
      knowledgePath,
      `${existingDoc}\nupgraded-knowledge-marker\n`,
      "utf8"
    );

    record(manifest.provenance).builtAt = "2026-11-20T04:00:00Z";
    await writeJson(manifestPath, manifest);
    await rehash(dir, skillRelPath);
    await rehash(dir, firstKnowledgeRelPath);
  });
}

async function richPackage(): Promise<{
  readonly dir: string;
  readonly module: GameAdapterModule;
}> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-rich-"));
  await mkdir(join(dir, "assets", "knowledge"), { recursive: true });
  await mkdir(join(dir, "assets", "observation"), { recursive: true });
  await mkdir(join(dir, "assets", "events"), { recursive: true });
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "index.ts"), "export {};\n");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@ludens/gridworld-rich",
      exports: { ".": "./src/index.ts" },
    })
  );
  const schema = JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
  });
  await writeFile(join(dir, "assets", "knowledge", "facts.md"), "# Facts\n");
  await writeFile(join(dir, "assets", "knowledge", "plain.md"), "plain facts\n");
  await writeFile(
    join(dir, "assets", "observation", "world.schema.json"),
    schema
  );
  await writeFile(join(dir, "assets", "events", "signal.schema.json"), schema);
  const integrity = async (path: string): Promise<Record<string, unknown>> => {
    const bytes = await readFile(join(dir, "assets", path));
    return {
      path,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      bytes: bytes.byteLength,
    };
  };
  const manifest = {
    format: "ludens.game",
    manifestSchemaVersion: 1,
    packageId: "ludens.gridworld.rich",
    packageVersion: "1.0.0",
    game: {
      gameId: "gridworld",
      supportedVersions: {
        type: "exact",
        scheme: "gridworld.semver",
        value: "1.0.0",
      },
    },
    skillNamespace: "gridworld.rich",
    adapter: {
      adapterId: "gridworld-rich",
      runtimeVersion: "0.1.0",
      runtime: { language: "typescript", moduleId: "@ludens/gridworld-rich" },
    },
    dependencies: [],
    assets: {
      knowledgeDomains: [
        {
          domainId: "gridworld.rich",
          title: "Rich facts",
          description: "Static facts with applicability metadata.",
          authority: "community",
        },
      ],
      knowledge: [
        {
          assetId: "facts",
          domainId: "gridworld.rich",
          path: "knowledge/facts.md",
          mediaType: "text/markdown",
          title: "Facts",
          canonicalId: "package:ludens.gridworld.rich/facts",
          sourceRevision: "upstream-1",
          authority: "community",
          verification: "verified",
          applicability: { gameVersion: "1.0.0", edition: "base" },
        },
        {
          assetId: "plain",
          domainId: "gridworld.rich",
          path: "knowledge/plain.md",
          mediaType: "text/plain",
          authority: "unknown",
        },
      ],
      contracts: [],
      skills: { base: [], derived: [] },
      observationContracts: [
        {
          id: "ludens.gridworld.rich.observation.world",
          version: "1",
          path: "observation/world.schema.json",
        },
      ],
      eventContracts: [
        {
          id: "ludens.gridworld.rich.event.signal",
          version: "1",
          path: "events/signal.schema.json",
        },
      ],
    },
    integrity: {
      algorithm: "sha256",
      files: [
        await integrity("knowledge/facts.md"),
        await integrity("knowledge/plain.md"),
        await integrity("observation/world.schema.json"),
        await integrity("events/signal.schema.json"),
      ],
    },
    provenance: {
      publisher: "ludens",
      source: "repo",
      builtAt: "2026-11-20T00:00:00Z",
    },
    gameSpecific: {},
  };
  await writeJson(join(dir, "assets", "ludens.game.json"), manifest);
  return {
    dir,
    module: {
      ...REFERENCE,
      learningSignals: undefined,
      descriptor: {
        moduleId: "@ludens/gridworld-rich",
        adapterId: "gridworld-rich",
        gameId: "gridworld",
        runtimeVersion: "0.1.0",
      },
      packageRoot: pathToFileURL(`${join(dir, "assets")}/`),
    },
  };
}

async function changedPackage(): Promise<{
  readonly dir: string;
  readonly module: GameAdapterModule;
}> {
  return tempPackage((dir) =>
    editManifest(dir, (manifest) => {
      manifest.packageVersion = "1.0.1";
      record(manifest.provenance).builtAt = "2026-11-20T03:00:00Z";
    })
  );
}

async function alternatePackage(
  identicalContract: boolean
): Promise<{ readonly dir: string; readonly module: GameAdapterModule }> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-alt-"));
  await mkdir(join(dir, "assets", "contracts"), { recursive: true });
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "index.ts"), "export {};\n");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@ludens/gridworld-alt",
      exports: { ".": "./src/index.ts" },
    })
  );
  const shared = identicalContract
    ? {
        ref: { id: "ludens.gridworld.contract.exec.move", version: "1" },
        input: { type: "object", fields: { target: { type: "string" } } },
        output: { type: "object", fields: { result: { type: "string" } } },
      }
    : {
        ref: { id: "ludens.gridworld.contract.exec.move", version: "1" },
        input: { type: "object", fields: { target: { type: "number" } } },
        output: { type: "object", fields: { result: { type: "string" } } },
      };
  const contractPath = join(
    dir,
    "assets",
    "contracts",
    "shared.contract.json"
  );
  await writeFile(contractPath, JSON.stringify(shared));
  const bytes = await readFile(contractPath);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const manifest = {
    format: "ludens.game",
    manifestSchemaVersion: 1,
    packageId: "ludens.gridworld.alt",
    packageVersion: "1.0.0",
    game: {
      gameId: "gridworld",
      supportedVersions: {
        type: "exact",
        scheme: "gridworld.semver",
        value: "1.0.0",
      },
    },
    skillNamespace: "gridworld.alt",
    adapter: {
      adapterId: "gridworld-alt",
      runtimeVersion: "0.1.0",
      runtime: { language: "typescript", moduleId: "@ludens/gridworld-alt" },
    },
    dependencies: [],
    assets: {
      knowledgeDomains: [],
      knowledge: [],
      contracts: [
        {
          id: "ludens.gridworld.contract.exec.move",
          version: "1",
          path: "contracts/shared.contract.json",
        },
      ],
      skills: { base: [], derived: [] },
      observationContracts: [],
      eventContracts: [],
    },
    integrity: {
      algorithm: "sha256",
      files: [
        {
          path: "contracts/shared.contract.json",
          sha256: digest,
          bytes: bytes.byteLength,
        },
      ],
    },
    provenance: {
      publisher: "ludens",
      source: "repo",
      builtAt: "2026-11-20T00:00:00Z",
    },
    gameSpecific: {},
  };
  await writeJson(join(dir, "assets", "ludens.game.json"), manifest);
  return {
    dir,
    module: {
      ...REFERENCE,
      learningSignals: undefined,
      descriptor: {
        moduleId: "@ludens/gridworld-alt",
        adapterId: "gridworld-alt",
        gameId: "gridworld",
        runtimeVersion: "0.1.0",
      },
      packageRoot: pathToFileURL(`${join(dir, "assets")}/`),
    },
  };
}

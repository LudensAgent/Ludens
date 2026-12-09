import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type {
  AdapterHostInput,
  AdapterLease,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import {
  formatAdapterConformanceReport,
  runAdapterConformance,
  type AdapterConformanceHarness,
  type ConformanceOperationCase,
} from "@ludensagent/composition/conformance";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GridworldHost,
  GRIDWORLD_BASE_SKILLS,
} from "@ludensagent/gridworld-adapter";
import type { BaseImplementationIdentity } from "@ludensagent/execution";

const BINDING = { portId: "conformance-port", scopeId: "conformance-world" };
const WORLD = {
  worldKey: "world-conformance",
  worldId: "world-conformance",
  generation: "generation-1",
};

const directories: string[] = [];

after(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "conformance-"));
  directories.push(directory);
  return directory;
}

function identityFor(bindingKey: string): BaseImplementationIdentity {
  const declaration = GRIDWORLD_BASE_SKILLS.find(
    (entry) => entry.bindingKey === bindingKey
  );
  if (declaration === undefined) {
    throw new Error(`unknown gridworld binding ${bindingKey}`);
  }
  return {
    registrationId: `registration:${declaration.skillId}`,
    providerRegistrationRevision: "revision-1",
    bindingKey: declaration.bindingKey,
    implementationId: declaration.implementationId,
    implementationVersion: declaration.implementationVersion,
  };
}

const IMPLEMENTATIONS = createGridworldImplementations(identityFor);

function gridworldCases(): readonly ConformanceOperationCase[] {
  return [
    {
      name: "move-completed",
      bindingKey: "gridworld/base/move_step",
      inputs: { target: "east" },
      expectedStatus: "completed",
    },
    {
      name: "move-rejected",
      bindingKey: "gridworld/base/move_step",
      inputs: { target: "north" },
      expectedStatus: "rejected",
      expectedErrorCode: "blocked",
    },
    {
      name: "injected-failure",
      bindingKey: "gridworld/base/move_step",
      inputs: { target: "east" },
      expectedStatus: "failed",
      expectedErrorCode: "injected_failure",
      prepare(host: GameAdapterHost) {
        (host as GridworldHost).injectFault("failed");
      },
    },
    {
      name: "unconfirmed-outcome",
      bindingKey: "gridworld/base/move_step",
      inputs: { target: "east" },
      expectedStatus: "unknown",
      expectedErrorCode: "outcome_unconfirmed",
      prepare(host: GameAdapterHost) {
        (host as GridworldHost).injectFault("unknown");
      },
    },
    {
      name: "cancelled-before-dispatch",
      bindingKey: "gridworld/base/move_step",
      inputs: { target: "east" },
      expectedStatus: "cancelled",
      expectedErrorCode: "cancelled",
      abort: "before",
    },
    {
      name: "cancelled-after-start",
      bindingKey: "gridworld/base/move_step",
      inputs: { target: "east" },
      expectedStatus: "cancelled",
      expectedErrorCode: "cancelled",
      abort: "after_start",
    },
  ];
}

async function gridworldHarness(
  module: GameAdapterModule = createGridworldAdapterModule()
): Promise<AdapterConformanceHarness> {
  return {
    module,
    binding: BINDING,
    dataDir: await dataDir(),
    worldIdentity: WORLD,
    connection: { operationDelayMs: 20 },
    implementations: IMPLEMENTATIONS,
    operations: gridworldCases(),
    events: [
      {
        name: "trap",
        raw: {
          type: "trap_triggered",
          summary: "agent triggered a trap at 3,4",
          payload: {
            cell: { x: 3, y: 4 },
            cause: "trap_cell",
            damage: 1,
          },
          sequence: 1,
          sourceEpoch: "epoch-gridworld-1",
        },
        prepare(host: GameAdapterHost) {
          (host as GridworldHost).injectFault("failed");
        },
      },
    ],
    eventFields: {
      trap_triggered: ["cause", "damage", "cell"],
    },
  };
}

function statusOf(
  report: Awaited<ReturnType<typeof runAdapterConformance>>,
  id: string
): string {
  const found = report.checks.find((entry) => entry.id === id);
  return found?.status ?? "missing";
}

describe("adapter conformance suite", () => {
  it("passes for the reference gridworld adapter", async () => {
    const report = await runAdapterConformance(await gridworldHarness());
    assert.equal(
      report.passed,
      true,
      formatAdapterConformanceReport(report)
    );
    for (const entry of report.checks) {
      assert.notEqual(
        entry.status,
        "fail",
        `${entry.id}: ${entry.messages.join("; ")}`
      );
    }
    for (const id of ["C1", "C2", "C3", "C4", "C5", "C7", "C8", "C9", "C11"]) {
      assert.equal(statusOf(report, id), "pass", `${id}\n${formatAdapterConformanceReport(report)}`);
    }
    // The reference gridworld strictly reserves no effects and owns no
    // transport, so C6 and C10 cannot be verified on it. They stay visible as
    // skips; the Minecraft adapter supplies real fixtures for both.
    assert.equal(statusOf(report, "C6"), "skip");
    assert.equal(statusOf(report, "C10"), "skip");
    // `passed` means no violation was observed; `complete` stays false while
    // any check is skipped.
    assert.equal(report.passed, true);
    assert.equal(report.complete, false);
    assert.match(
      formatAdapterConformanceReport(report),
      /^passed=true complete=false/
    );
  });

  it("rejects a lease that exposes getEventSource", async () => {
    const base = createGridworldAdapterModule();
    const module: GameAdapterModule = {
      ...base,
      async createHost(input: AdapterHostInput): Promise<GameAdapterHost> {
        const host = await base.createHost(input);
        return new Proxy(host, {
          get(target, property) {
            if (property === "openLease") {
              return (binding: Parameters<GameAdapterHost["openLease"]>[0]): AdapterLease => {
                const lease = target.openLease(binding);
                return {
                  ...lease,
                  gameAdapterPort: {
                    ...lease.gameAdapterPort,
                    getEventSource: (() => {
                      throw new Error("forbidden");
                    }) as never,
                  },
                };
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };
    const report = await runAdapterConformance(await gridworldHarness(module));
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "C1"), "fail");
    assert.match(
      formatAdapterConformanceReport(report),
      /getEventSource/
    );
  });

  it("rejects a capability declared unsupported while the host provides it", async () => {
    const base = createGridworldAdapterModule();
    const module: GameAdapterModule = {
      ...base,
      capabilities: {
        supported: base.capabilities.supported.filter(
          (capability) => capability !== "spatial"
        ),
        unsupported: [...base.capabilities.unsupported, "spatial"],
      },
    };
    const report = await runAdapterConformance(await gridworldHarness(module));
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "C8"), "fail");
  });

  it("rejects a fixture set that does not exercise every status", async () => {
    const harness = await gridworldHarness();
    const report = await runAdapterConformance({
      ...harness,
      operations: [
        {
          name: "only-completed",
          bindingKey: "gridworld/base/move_step",
          inputs: { target: "east" },
          expectedStatus: "completed",
        },
      ],
    });
    assert.equal(report.passed, false);
    assert.equal(statusOf(report, "C3"), "fail");
    assert.match(
      formatAdapterConformanceReport(report),
      /no operation case exercises rejected, failed, unknown, cancelled/
    );
  });
});

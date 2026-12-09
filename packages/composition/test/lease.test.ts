import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  AdapterLease,
  GameAdapterHost,
} from "@ludensagent/composition/adapter-module";
import { createLeaseManager } from "@ludensagent/composition/lease";
import type {
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution";

const BINDING: ExecutionBindingRef = { portId: "p", scopeId: "s" };

interface Counts {
  opens: number;
  initializes: number;
  rawShutdowns: number;
  hostShutdowns: number;
}

function manifest() {
  return {
    adapterId: "test",
    gameId: "test",
    extensionVersion: "1.0.0",
    capabilities: [],
    eventTypes: [],
  };
}

function fullSkillPort(binding: ExecutionBindingRef): SkillAdapterPort {
  return {
    binding,
    async getEnvironment() {
      return {
        adapterId: "test",
        gameId: "test",
        gameVersion: { scheme: "test", value: "1" },
        environmentRevision: "r1",
      };
    },
    async getBaseImplementation() {
      return null;
    },
    async validate() {
      return { valid: true, summary: "ok", evidence: [] };
    },
    async validateInputs() {
      return { valid: true, issues: [] };
    },
    async getOperationStatus() {
      return { status: "unknown" };
    },
    subscribeOperationProgress() {
      return () => undefined;
    },
    async readOperationProgress() {
      return {
        kind: "unsupported",
        operationId: "op",
        reason: "test",
      };
    },
    async reserveEffect() {
      return { kind: "unsupported", reason: "test" };
    },
    async settleEffect() {
      return undefined;
    },
  };
}

// The optional-method branches need both shapes; expose a small control seam.
function createHost(): {
  host: GameAdapterHost;
  counts: Counts;
  setFull(value: boolean): void;
  setFailNext(value: boolean): void;
  setGate(value: Promise<void> | undefined): void;
} {
  const counts: Counts = {
    opens: 0,
    initializes: 0,
    rawShutdowns: 0,
    hostShutdowns: 0,
  };
  let full = false;
  let failNext = false;
  let gate: Promise<void> | undefined;
  return {
    counts,
    setFull(value) {
      full = value;
    },
    setFailNext(value) {
      failNext = value;
    },
    setGate(value) {
      gate = value;
    },
    host: {
      openLease(binding): AdapterLease {
        counts.opens += 1;
        return {
          gameAdapterPort: {
            manifest: manifest(),
            ...(full
              ? {
                  getToolProviders: () => [],
                  getResourceProviders: () => [],
                  getInitialContext: async () => ({ summary: "test" }),
                }
              : {}),
            async initialize() {
              counts.initializes += 1;
              if (gate !== undefined) {
                await gate;
              }
              if (failNext) {
                failNext = false;
                throw new Error("initialize failed");
              }
            },
            async shutdown() {
              counts.rawShutdowns += 1;
            },
          },
          skillAdapterPort: full
            ? fullSkillPort(binding)
            : {
                binding,
                async getEnvironment() {
                  return {
                    adapterId: "test",
                    gameId: "test",
                    gameVersion: { scheme: "test", value: "1" },
                    environmentRevision: "r1",
                  };
                },
                async getBaseImplementation() {
                  return null;
                },
              },
        };
      },
      async readEnvironmentIdentity() {
        return {
          world: { worldKey: "w", worldId: "w", generation: "g" },
          adapterId: "test",
          gameId: "test",
          gameVersion: "1",
          environmentRevision: "r1",
          sourceEpoch: "e1",
        };
      },
      readHealth() {
        return { state: "ready", since: 0 };
      },
      async shutdown() {
        counts.hostShutdowns += 1;
      },
    },
  };
}

describe("createLeaseManager", () => {
  it("shares one host initialization across leases", async () => {
    const { host, counts } = createHost();
    const manager = createLeaseManager(host);
    const first = manager.acquire(BINDING);
    const second = manager.acquire(BINDING);
    await first.gameAdapterPort.initialize?.();
    await second.gameAdapterPort.initialize?.();
    assert.equal(counts.opens, 2);
    assert.equal(counts.initializes, 1);
    assert.equal(manager.activeCount(), 2);
    await first.gameAdapterPort.shutdown?.();
    await first.gameAdapterPort.shutdown?.();
    assert.equal(manager.activeCount(), 1);
    assert.equal(counts.rawShutdowns, 0);
    assert.equal(counts.hostShutdowns, 0);
    await second.gameAdapterPort.shutdown?.();
    assert.equal(manager.activeCount(), 0);
    assert.equal(counts.rawShutdowns, 1);
    assert.equal(counts.hostShutdowns, 1);
  });

  it("reopens the host when a new lease is acquired", async () => {
    const { host, counts } = createHost();
    const manager = createLeaseManager(host);
    const first = manager.acquire(BINDING);
    await first.gameAdapterPort.initialize?.();
    await first.gameAdapterPort.shutdown?.();
    const second = manager.acquire(BINDING);
    await second.gameAdapterPort.initialize?.();
    assert.equal(counts.initializes, 2);
    await second.gameAdapterPort.shutdown?.();
    await manager.close();
    await manager.close();
    assert.equal(counts.hostShutdowns, 2);
  });

  it("fails closed on initialize failure and releases the lease", async () => {
    const { host, counts, setFailNext } = createHost();
    const manager = createLeaseManager(host);
    const lease = manager.acquire(BINDING);
    setFailNext(true);
    await assert.rejects(
      () => lease.gameAdapterPort.initialize!(),
      /initialize failed/
    );
    assert.equal(manager.activeCount(), 0);
    assert.equal(counts.rawShutdowns, 1);
    assert.equal(counts.hostShutdowns, 1);
    await lease.gameAdapterPort.shutdown?.();
    assert.equal(counts.rawShutdowns, 1);
    await assert.rejects(
      () => lease.gameAdapterPort.initialize!(),
      /already released/
    );
  });

  it("does not close the host while another initialized lease remains", async () => {
    const { host, counts, setFailNext } = createHost();
    const manager = createLeaseManager(host);
    const first = manager.acquire(BINDING);
    const second = manager.acquire(BINDING);
    setFailNext(true);
    await assert.rejects(
      () => first.gameAdapterPort.initialize!(),
      /initialize failed/
    );
    assert.equal(manager.activeCount(), 1);
    await second.gameAdapterPort.initialize?.();
    assert.equal(counts.initializes, 2);
    await second.gameAdapterPort.shutdown?.();
    assert.equal(counts.hostShutdowns, 1);
  });

  it("serializes concurrent initialize calls", async () => {
    const { host, counts, setGate } = createHost();
    const manager = createLeaseManager(host);
    const first = manager.acquire(BINDING);
    const second = manager.acquire(BINDING);
    let release: () => void = () => undefined;
    setGate(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const firstInit = first.gameAdapterPort.initialize!();
    const secondInit = second.gameAdapterPort.initialize!();
    release();
    await Promise.all([firstInit, secondInit]);
    assert.equal(counts.initializes, 1);
    await first.gameAdapterPort.shutdown?.();
    await second.gameAdapterPort.shutdown?.();
  });

  it("releases every waiter when a shared initialize fails", async () => {
    const { host, counts, setGate, setFailNext } = createHost();
    const manager = createLeaseManager(host);
    const first = manager.acquire(BINDING);
    const second = manager.acquire(BINDING);
    let release: () => void = () => undefined;
    setGate(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    setFailNext(true);
    const firstInit = first.gameAdapterPort.initialize!();
    const secondInit = second.gameAdapterPort.initialize!();
    release();
    await assert.rejects(() => firstInit, /initialize failed/);
    await assert.rejects(() => secondInit, /initialize failed/);
    assert.equal(counts.initializes, 1);
    assert.equal(manager.activeCount(), 0);
    assert.equal(counts.hostShutdowns, 1);
  });

  it("cleans up a failed reopen", async () => {
    const { host, counts, setFailNext } = createHost();
    const manager = createLeaseManager(host);
    const first = manager.acquire(BINDING);
    await first.gameAdapterPort.initialize?.();
    await first.gameAdapterPort.shutdown?.();
    const second = manager.acquire(BINDING);
    setFailNext(true);
    await assert.rejects(
      () => second.gameAdapterPort.initialize!(),
      /initialize failed/
    );
    assert.equal(manager.activeCount(), 0);
    assert.equal(counts.hostShutdowns, 2);
    await assert.rejects(
      () => second.gameAdapterPort.initialize!(),
      /already released/
    );
  });

  it("refuses to close with active leases or acquire when closed", async () => {
    const { host } = createHost();
    const manager = createLeaseManager(host);
    const lease = manager.acquire(BINDING);
    await assert.rejects(() => manager.close(), /active lease/);
    await lease.gameAdapterPort.shutdown?.();
    await manager.close();
    assert.throws(() => manager.acquire(BINDING), /closed/);
  });

  it("delegates optional adapter and skill methods", async () => {
    const { host, setFull } = createHost();
    setFull(true);
    const manager = createLeaseManager(host);
    const lease = manager.acquire(BINDING);
    assert.deepEqual(lease.gameAdapterPort.getToolProviders?.(), []);
    assert.deepEqual(lease.gameAdapterPort.getResourceProviders?.(), []);
    assert.equal(
      (await lease.skillAdapterPort.getEnvironment()).adapterId,
      "test"
    );
    assert.equal(
      await lease.skillAdapterPort.getBaseImplementation({
        registrationId: "r",
        providerRegistrationRevision: "1",
        bindingKey: "b",
        implementationId: "i",
        implementationVersion: "1",
      }),
      null
    );
    assert.deepEqual(
      await lease.gameAdapterPort.getInitialContext?.(),
      { summary: "test" }
    );
    assert.equal(
      (await lease.skillAdapterPort.validate?.({
        expected: {},
        observed: {},
      }))?.valid,
      true
    );
    assert.deepEqual(
      await lease.skillAdapterPort.validateInputs?.({
        implementation: {
          registrationId: "r",
          providerRegistrationRevision: "1",
          bindingKey: "b",
          implementationId: "i",
          implementationVersion: "1",
        },
        inputs: {},
      }),
      { valid: true, issues: [] }
    );
    assert.equal(
      (await lease.skillAdapterPort.getOperationStatus?.("op"))?.status,
      "unknown"
    );
    const stop = lease.skillAdapterPort.subscribeOperationProgress?.(
      "op",
      () => undefined
    );
    stop?.();
    assert.equal(
      (await lease.skillAdapterPort.readOperationProgress?.({
        operationId: "op",
      }))?.kind,
      "unsupported"
    );
    assert.deepEqual(
      await lease.skillAdapterPort.reserveEffect?.({
        operationId: "op",
        implementation: {
          registrationId: "r",
          providerRegistrationRevision: "1",
          bindingKey: "b",
          implementationId: "i",
          implementationVersion: "1",
        },
        effects: [],
      }),
      { kind: "unsupported", reason: "test" }
    );
    await lease.skillAdapterPort.settleEffect?.({
      operationId: "op",
      reserved: [],
      consumed: [],
      outcome: "completed",
    });
  });
});


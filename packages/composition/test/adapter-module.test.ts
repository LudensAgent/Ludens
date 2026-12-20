import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createAdapterModuleValidator as rootExport } from "@ludensagent/composition";
import type {
  AdapterLease,
  AdapterModuleValidationFailureCode,
  AdapterModuleValidationInput,
  GameAdapterHost,
  GameAdapterModule,
  GamePackageManifestIdentity,
} from "@ludensagent/composition/adapter-module";
import {
  BLUEPRINT_CAPABILITY,
  createAdapterModuleValidator,
  resolveAdapterBlueprintSupport,
  resolveAdapterSpatialOptions,
} from "@ludensagent/composition/adapter-module";
import type { ExecutionBindingRef, SkillAdapterPort } from "@ludensagent/execution";

const BINDING: ExecutionBindingRef = {
  portId: "grid-port",
  scopeId: "grid-scope-1",
};

function baseModule(): GameAdapterModule {
  return {
    descriptor: {
      moduleId: "@ludensagent/gridworld-adapter",
      runtimeVersion: "0.1.0",
      adapterId: "gridworld",
      gameId: "gridworld",
    },
    packageRoot: new URL("file:///gridworld/"),
    capabilities: {
      supported: ["skill", "observation"],
      unsupported: ["clock"],
    },
    connectionSchema: {
      type: "object",
      properties: { seed: { type: "number" } },
      additionalProperties: false,
    },
    async createHost() {
      throw new Error("not used by the validator");
    },
  };
}

function baseManifest(): GamePackageManifestIdentity {
  return {
    packageId: "ludens.gridworld",
    packageVersion: "1.0.0",
    adapter: {
      adapterId: "gridworld",
      runtimeVersion: "0.1.0",
      runtime: { moduleId: "@ludensagent/gridworld-adapter" },
    },
    game: { gameId: "gridworld" },
  };
}

function baseLease(): AdapterLease {
  const skillAdapterPort: SkillAdapterPort = {
    binding: { ...BINDING },
    async getEnvironment() {
      return {
        adapterId: "gridworld",
        gameId: "gridworld",
        gameVersion: { scheme: "gridworld.semver", value: "1.0.0" },
        environmentRevision: "env-1",
      };
    },
    async getBaseImplementation() {
      return null;
    },
  };
  return {
    gameAdapterPort: {
      manifest: {
        adapterId: "gridworld",
        gameId: "gridworld",
        extensionVersion: "0.1.0",
        capabilities: ["skill"],
        eventTypes: ["entity_entered"],
      },
    },
    skillAdapterPort,
  };
}

function baseHost(): GameAdapterHost {
  return {
    openLease() {
      return baseLease();
    },
    async readEnvironmentIdentity() {
      return {
        world: { worldKey: "world-1", worldId: "world-1", generation: "gen-1" },
        adapterId: "gridworld",
        gameId: "gridworld",
        gameVersion: "1.0.0",
        environmentRevision: "env-1",
        sourceEpoch: "epoch-1",
      };
    },
    readHealth() {
      return { state: "ready", since: 1 };
    },
    async shutdown() {
      return undefined;
    },
  };
}

function validInput(): AdapterModuleValidationInput {
  return {
    module: baseModule(),
    manifest: baseManifest(),
    host: baseHost(),
    lease: baseLease(),
    binding: { ...BINDING },
  };
}

interface Case {
  readonly name: string;
  readonly build: () => AdapterModuleValidationInput;
  readonly code?: AdapterModuleValidationFailureCode;
}

const cases: readonly Case[] = [
  {
    name: "accepts a consistent module, manifest, host and lease",
    build: validInput,
  },
  {
    name: "rejects an empty module id",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          descriptor: { ...input.module.descriptor, moduleId: "" },
        },
      };
    },
  },
  {
    name: "rejects a non-URL package root",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          packageRoot: "file:///gridworld/" as unknown as URL,
        },
      };
    },
  },
  {
    name: "rejects a manifest adapterId mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: {
          ...input.manifest,
          adapter: { ...input.manifest.adapter, adapterId: "other" },
        },
      };
    },
  },
  {
    name: "rejects a manifest moduleId mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: {
          ...input.manifest,
          adapter: {
            ...input.manifest.adapter,
            runtime: { moduleId: "@ludens/other-adapter" },
          },
        },
      };
    },
  },
  {
    name: "rejects a manifest adapter without a runtime module id",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: {
          ...input.manifest,
          adapter: {
            adapterId: input.manifest.adapter.adapterId,
            runtimeVersion: input.manifest.adapter.runtimeVersion,
          } as never,
        },
      };
    },
  },
  {
    name: "rejects a manifest gameId mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: { ...input.manifest, game: { gameId: "other" } },
      };
    },
  },
  {
    name: "rejects a module adapterId mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          descriptor: { ...input.module.descriptor, adapterId: "other" },
        },
      };
    },
  },
  {
    name: "rejects a runtime gameId mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        lease: {
          ...input.lease,
          gameAdapterPort: {
            ...input.lease.gameAdapterPort,
            manifest: {
              ...input.lease.gameAdapterPort.manifest,
              gameId: "other",
            },
          },
        },
      };
    },
  },
  {
    name: "rejects a manifest runtimeVersion mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: {
          ...input.manifest,
          adapter: { ...input.manifest.adapter, runtimeVersion: "9.9.9" },
        },
      };
    },
  },
  {
    name: "rejects a runtime extensionVersion mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        lease: {
          ...input.lease,
          gameAdapterPort: {
            ...input.lease.gameAdapterPort,
            manifest: {
              ...input.lease.gameAdapterPort.manifest,
              extensionVersion: "9.9.9",
            },
          },
        },
      };
    },
  },
  {
    name: "rejects an empty package id",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return { ...input, manifest: { ...input.manifest, packageId: "" } };
    },
  },
  {
    name: "rejects a lease that exposes getEventSource",
    code: "forbidden_port_method",
    build: () => {
      const input = validInput();
      const gameAdapterPort = {
        ...input.lease.gameAdapterPort,
        getEventSource() {
          return undefined;
        },
      };
      return {
        ...input,
        lease: {
          ...input.lease,
          gameAdapterPort:
            gameAdapterPort as unknown as AdapterLease["gameAdapterPort"],
        },
      };
    },
  },
  {
    name: "rejects a lease that exposes getExecutionPort",
    code: "forbidden_port_method",
    build: () => {
      const input = validInput();
      const gameAdapterPort = {
        ...input.lease.gameAdapterPort,
        getExecutionPort() {
          return undefined;
        },
      };
      return {
        ...input,
        lease: {
          ...input.lease,
          gameAdapterPort:
            gameAdapterPort as unknown as AdapterLease["gameAdapterPort"],
        },
      };
    },
  },
  {
    name: "rejects a skill adapter binding mismatch",
    code: "binding_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        lease: {
          ...input.lease,
          skillAdapterPort: {
            ...input.lease.skillAdapterPort,
            binding: { portId: "other", scopeId: BINDING.scopeId },
          },
        },
      };
    },
  },
  {
    name: "rejects a skill adapter that cannot report its environment",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        lease: {
          ...input.lease,
          skillAdapterPort: {
            binding: { ...BINDING },
            getBaseImplementation: async () => null,
          } as unknown as SkillAdapterPort,
        },
      };
    },
  },
  {
    name: "rejects a host without openLease",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: { ...input.host, openLease: undefined } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects an event source without createNormalizer",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: {
          ...input.host,
          eventSource: {
            source: { id: "grid", async subscribe() { return () => undefined; } },
          },
        } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects spatial facts without validateRefs",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: {
          ...input.host,
          spatialFacts: {
            describe: async () => undefined,
            readWindow: async () => undefined,
          },
        } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects an empty packageVersion",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return { ...input, manifest: { ...input.manifest, packageVersion: "" } };
    },
  },
  {
    name: "rejects a manifest without an adapter declaration",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      const manifest = { ...input.manifest } as Record<string, unknown>;
      delete manifest.adapter;
      return { ...input, manifest: manifest as never };
    },
  },
  {
    name: "rejects a manifest adapter with empty identity",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: {
          ...input.manifest,
          adapter: {
            adapterId: "",
            runtimeVersion: "",
            runtime: { moduleId: "" },
          },
        },
      };
    },
  },
  {
    name: "rejects a manifest without a game declaration",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      const manifest = { ...input.manifest } as Record<string, unknown>;
      delete manifest.game;
      return { ...input, manifest: manifest as never };
    },
  },
  {
    name: "rejects a manifest game with an empty gameId",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        manifest: { ...input.manifest, game: { gameId: "" } },
      };
    },
  },
  {
    name: "rejects a runtime adapterId mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        lease: {
          ...input.lease,
          gameAdapterPort: {
            ...input.lease.gameAdapterPort,
            manifest: {
              ...input.lease.gameAdapterPort.manifest,
              adapterId: "runtime-other",
            },
          },
        },
      };
    },
  },
  {
    name: "rejects a module runtimeVersion mismatch",
    code: "identity_mismatch",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          descriptor: { ...input.module.descriptor, runtimeVersion: "0.2.0" },
        },
      };
    },
  },
  {
    name: "rejects an empty module runtimeVersion",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          descriptor: { ...input.module.descriptor, runtimeVersion: "" },
        },
      };
    },
  },
  {
    name: "rejects an empty module adapterId",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          descriptor: { ...input.module.descriptor, adapterId: "" },
        },
      };
    },
  },
  {
    name: "rejects an empty module gameId",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          descriptor: { ...input.module.descriptor, gameId: "" },
        },
      };
    },
  },
  {
    name: "rejects a missing capability declaration",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      const module = { ...input.module } as Record<string, unknown>;
      delete module.capabilities;
      return { ...input, module: module as unknown as GameAdapterModule };
    },
  },
  {
    name: "rejects a capability declaration with an empty entry",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          capabilities: { supported: [""], unsupported: [] },
        },
      };
    },
  },
  {
    name: "rejects an unsupported capability list that is not an array",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          capabilities: {
            supported: ["skill"],
            unsupported: "clock" as unknown as readonly string[],
          },
        },
      };
    },
  },
  {
    name: "rejects a missing connection schema",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          connectionSchema: null as unknown as Record<string, unknown>,
        },
      };
    },
  },
  {
    name: "rejects a module without createHost",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        module: {
          ...input.module,
          createHost: undefined as unknown as GameAdapterModule["createHost"],
        },
      };
    },
  },
  {
    name: "rejects a missing manifest",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return { ...input, manifest: null as unknown as GamePackageManifestIdentity };
    },
  },
  {
    name: "rejects a non-object host",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return { ...input, host: null as unknown as GameAdapterHost };
    },
  },
  {
    name: "rejects a host without readEnvironmentIdentity",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      const host = { ...input.host } as Record<string, unknown>;
      delete host.readEnvironmentIdentity;
      return { ...input, host: host as unknown as GameAdapterHost };
    },
  },
  {
    name: "rejects a host without readHealth",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      const host = { ...input.host } as Record<string, unknown>;
      delete host.readHealth;
      return { ...input, host: host as unknown as GameAdapterHost };
    },
  },
  {
    name: "rejects a host without shutdown",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      const host = { ...input.host } as Record<string, unknown>;
      delete host.shutdown;
      return { ...input, host: host as unknown as GameAdapterHost };
    },
  },
  {
    name: "rejects a non-object event source",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: { ...input.host, eventSource: "grid" } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects an event source without a source id",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: {
          ...input.host,
          eventSource: {
            source: { id: "", async subscribe() { return () => undefined; } },
            createNormalizer() {
              return { normalize: () => null };
            },
          },
        } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects a non-object spatial facts port",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: { ...input.host, spatialFacts: "grid" } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects a non-function observation subscriber",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: {
          ...input.host,
          subscribeObservations: "grid",
        } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects a non-function bindRetrospectiveHook",
    code: "invalid_host",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: {
          ...input.host,
          bindRetrospectiveHook: "not-a-function",
        } as unknown as GameAdapterHost,
      };
    },
  },
  {
    name: "rejects a missing lease",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return { ...input, lease: null as unknown as AdapterLease };
    },
  },
  {
    name: "rejects a lease without skillAdapterPort",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      const lease = { ...input.lease } as Record<string, unknown>;
      delete lease.skillAdapterPort;
      return { ...input, lease: lease as unknown as AdapterLease };
    },
  },
  {
    name: "rejects a missing binding",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return { ...input, binding: null as unknown as ExecutionBindingRef };
    },
  },
  {
    name: "rejects a binding with an empty portId",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return { ...input, binding: { portId: "", scopeId: BINDING.scopeId } };
    },
  },
  {
    name: "rejects a lease without a runtime manifest",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      const gameAdapterPort = { ...input.lease.gameAdapterPort } as Record<
        string,
        unknown
      >;
      delete gameAdapterPort.manifest;
      return {
        ...input,
        lease: {
          ...input.lease,
          gameAdapterPort:
            gameAdapterPort as unknown as AdapterLease["gameAdapterPort"],
        },
      };
    },
  },
  {
    name: "rejects a skill adapter without getBaseImplementation",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      return {
        ...input,
        lease: {
          ...input.lease,
          skillAdapterPort: {
            ...input.lease.skillAdapterPort,
            getBaseImplementation: undefined,
          } as unknown as SkillAdapterPort,
        },
      };
    },
  },
  {
    name: "rejects a non-object validation input",
    code: "invalid_input",
    build: () => null as unknown as AdapterModuleValidationInput,
  },
  {
    name: "rejects a missing module descriptor",
    code: "invalid_input",
    build: () => {
      const input = validInput();
      const module = { ...input.module } as Record<string, unknown>;
      delete module.descriptor;
      return { ...input, module: module as unknown as GameAdapterModule };
    },
  },
  {
    name: "accepts a host with a stable event source and spatial facts",
    build: () => {
      const input = validInput();
      return {
        ...input,
        host: {
          ...input.host,
          eventSource: {
            source: { id: "grid", async subscribe() { return () => undefined; } },
            createNormalizer() {
              return { normalize: () => null };
            },
          },
          spatialFacts: {
            describe: async () => ({}) as never,
            readWindow: async () => ({}) as never,
            validateRefs: async () => ({}) as never,
          },
          bindRetrospectiveHook: () => () => undefined,
        },
      };
    },
  },
];

describe("createAdapterModuleValidator", () => {
  const validator = createAdapterModuleValidator();

  it("exports the validator from the package root", () => {
    assert.equal(rootExport, createAdapterModuleValidator);
  });

  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = validator.validate(testCase.build());
      if (testCase.code === undefined) {
        assert.deepEqual(result, { valid: true });
        return;
      }
      assert.equal(result.valid, false);
      if (!result.valid) {
        assert.equal(result.code, testCase.code);
        assert.ok(result.reason.length > 0);
      }
    });
  }
});

describe("resolveAdapterSpatialOptions", () => {
  const ENVIRONMENT = {
    packageId: "gridworld.pkg",
    adapterId: "gridworld",
    gameId: "gridworld",
    worldKey: "world-1",
    worldId: "world-1",
    generation: "gen-1",
    environmentBindingId: "env-binding-1",
    sourceId: "gridworld-source",
    sourceEpoch: "1",
  };
  const WORLD = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };
  const FRAME = {
    providerId: "gridworld.spatial",
    resourceType: "spatial-frame",
    resourceId: "grid/frame/v1",
    revision: "v1",
  };
  const OPTIONS = {
    space: { spaceId: "overworld", representation: "voxel-3d", frameRef: FRAME },
    target: {
      kind: "metric-window" as const,
      bounds: {
        kind: "bounds-3d" as const,
        frameRef: FRAME,
        min: [0, 0, 0] as const,
        max: [1, 1, 1] as const,
      },
    },
    sourceProviderId: "gridworld.spatial",
  };
  const HOST = {
    spatialFacts: {
      async describe() {
        throw new Error("not used");
      },
      async readWindow() {
        throw new Error("not used");
      },
      async validateRefs() {
        throw new Error("not used");
      },
    },
  } as unknown as Pick<GameAdapterHost, "spatialFacts">;

  it("returns options only when the module supplies them and the host has facts", () => {
    const seen: unknown[] = [];
    assert.deepEqual(
      resolveAdapterSpatialOptions({
        module: {
          spatialFor: (input) => {
            seen.push(input);
            return OPTIONS as never;
          },
        },
        host: HOST,
        environment: ENVIRONMENT,
        world: WORLD,
        dimension: "overworld",
      }),
      OPTIONS
    );
    assert.deepEqual(seen[0], {
      environment: ENVIRONMENT,
      world: WORLD,
      dimension: "overworld",
    });

    assert.equal(
      resolveAdapterSpatialOptions({
        module: {},
        host: HOST,
        environment: ENVIRONMENT,
        world: WORLD,
      }),
      undefined
    );
    assert.equal(
      resolveAdapterSpatialOptions({
        module: { spatialFor: () => OPTIONS as never },
        host: { spatialFacts: undefined },
        environment: ENVIRONMENT,
        world: WORLD,
      }),
      undefined
    );
    assert.equal(
      resolveAdapterSpatialOptions({
        module: { spatialFor: () => undefined },
        host: HOST,
        environment: ENVIRONMENT,
        world: WORLD,
      }),
      undefined
    );
  });

  it("fails closed on a malformed module answer", () => {
    const space = {
      spaceId: "overworld",
      representation: "voxel-3d",
      frameRef: FRAME,
    };
    const cases: Array<[string, unknown, RegExp]> = [
      ["answer", "not-an-object", /space and target objects/],
      ["space", {}, /space and target objects|invalid space\/frame/],
      [
        "representation",
        {
          space: { ...space, representation: "flat" },
          target: OPTIONS.target,
          sourceProviderId: "gridworld.spatial",
        },
        /invalid space\/frame/,
      ],
      [
        "target",
        {
          space,
          target: { kind: "metric-window" },
          sourceProviderId: "gridworld.spatial",
        },
        /bounds|metric-window/i,
      ],
      [
        "source",
        { space, target: OPTIONS.target, sourceProviderId: "" },
        /no sourceProviderId/,
      ],
    ];
    for (const [label, value, pattern] of cases) {
      assert.throws(
        () =>
          resolveAdapterSpatialOptions({
            module: { spatialFor: () => value as never },
            host: HOST,
            environment: ENVIRONMENT,
            world: WORLD,
          }),
        pattern,
        label
      );
    }
  });

  it("accepts declared limits and rejects malformed limits", () => {
    const limits = {
      maxElements: 100,
      maxPartitions: 4,
      maxGraphNodes: 10,
      maxGraphEdges: 10,
      maxRelationCandidates: 4,
      maxSnapshotBytes: 1_000,
      maxScratchBytes: 1_000,
      maxResultBytes: 1_000,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    };
    const accepted = resolveAdapterSpatialOptions({
      module: {
        spatialFor: () => ({ ...OPTIONS, limits }) as never,
      },
      host: HOST,
      environment: ENVIRONMENT,
      world: WORLD,
    });
    assert.deepEqual(accepted?.limits, limits);

    assert.throws(
      () =>
        resolveAdapterSpatialOptions({
          module: {
            spatialFor: () =>
              ({ ...OPTIONS, limits: { ...limits, extra: 1 } }) as never,
          },
          host: HOST,
          environment: ENVIRONMENT,
          world: WORLD,
        }),
      /extra|unsupported|unknown/i
    );
  });

  it("normalizes nonStandableMaterials and coverageQueryNote and rejects malformed values", () => {
    const accepted = resolveAdapterSpatialOptions({
      module: {
        spatialFor: () =>
          ({
            ...OPTIONS,
            nonStandableMaterials: [" Fluid_A ", "hazard_b"],
            coverageQueryNote: "  Use macro coverage inspection for full-map gaps.  ",
          }) as never,
      },
      host: HOST,
      environment: ENVIRONMENT,
      world: WORLD,
    });
    assert.deepEqual(accepted?.nonStandableMaterials, ["fluid_a", "hazard_b"]);
    assert.equal(accepted?.coverageQueryNote, "Use macro coverage inspection for full-map gaps.");

    for (const [label, extra, pattern] of [
      ["non-array nonStandableMaterials", { nonStandableMaterials: "fluid_a" }, /nonStandableMaterials/],
      ["empty material entry", { nonStandableMaterials: ["  "] }, /nonStandableMaterials\[0\]/],
      ["too many materials", { nonStandableMaterials: Array.from({ length: 65 }, (_, i) => `m_${i}`) }, /at most 64/],
      ["blank coverageQueryNote", { coverageQueryNote: "   " }, /coverageQueryNote/],
      ["oversized coverageQueryNote", { coverageQueryNote: "x".repeat(241) }, /coverageQueryNote/],
    ] as const) {
      assert.throws(
        () =>
          resolveAdapterSpatialOptions({
            module: { spatialFor: () => ({ ...OPTIONS, ...extra }) as never },
            host: HOST,
            environment: ENVIRONMENT,
            world: WORLD,
          }),
        pattern,
        label,
      );
    }
  });

  it("does not call the module hook without host facts", () => {
    let called = false;
    assert.equal(
      resolveAdapterSpatialOptions({
        module: {
          spatialFor: () => {
            called = true;
            return OPTIONS as never;
          },
        },
        host: { spatialFacts: undefined },
        environment: ENVIRONMENT,
        world: WORLD,
      }),
      undefined
    );
    assert.equal(called, false);
  });

  it("validates and freezes optional recallVocabulary concepts", () => {
    const recallVocabulary = [
      {
        concept: "dark_cavern",
        aliases: ["cave", "cavern"],
        predicate: {
          enclosure: "enclosed",
          minHorizontalSpan: 3,
          includeTags: ["stone"],
          excludeTags: ["light:artificial"],
        },
        spaceIds: ["overworld"],
      },
    ];
    const accepted = resolveAdapterSpatialOptions({
      module: {
        spatialFor: () => ({ ...OPTIONS, recallVocabulary }) as never,
      },
      host: HOST,
      environment: ENVIRONMENT,
      world: WORLD,
    });
    assert.ok(accepted?.recallVocabulary);
    assert.equal(Object.isFrozen(accepted.recallVocabulary), true);
    assert.deepEqual(accepted.recallVocabulary, recallVocabulary);

    const invalidCases: Array<[string, unknown, RegExp]> = [
      ["non-array", "cave", /recallVocabulary must be an array/],
      [
        "more than 64 concepts",
        Array.from({ length: 65 }, (_, index) => ({
          concept: `concept_${index}`,
          aliases: [`term_${index}`],
          predicate: { includeTags: ["tag:a"] },
        })),
        /at most 64 concepts/,
      ],
      [
        "empty aliases",
        [{ concept: "empty_aliases", aliases: [], predicate: { includeTags: ["tag:a"] } }],
        /aliases/,
      ],
      [
        "unknown predicate field",
        [{ concept: "bad_pred", aliases: ["cave"], predicate: { unknownKey: 1 } }],
        /unknown|unsupported|predicate/i,
      ],
    ];
    for (const [label, badVocabulary, pattern] of invalidCases) {
      assert.throws(
        () =>
          resolveAdapterSpatialOptions({
            module: {
              spatialFor: () =>
                ({ ...OPTIONS, recallVocabulary: badVocabulary }) as never,
            },
            host: HOST,
            environment: ENVIRONMENT,
            world: WORLD,
          }),
        pattern,
        label
      );
    }
  });
});

describe("resolveAdapterBlueprintSupport", () => {
  const validSpec = {
    domainId: "voxel.test",
    representation: "voxel-3d",
    designPrompt: "Factual placement rules.",
  } as const;

  it("enables spatial blueprints strictly when blueprintDesign is supplied and fails closed on contradictions", () => {
    const validCases: readonly {
      readonly label: string;
      readonly module: Pick<GameAdapterModule, "capabilities" | "blueprintDesign">;
      readonly expected: boolean;
    }[] = [
      {
        label: "omits blueprintDesign (default off)",
        module: { capabilities: { supported: ["skill"], unsupported: [] } },
        expected: false,
      },
      {
        label: "declares blueprint unsupported without blueprintDesign",
        module: {
          capabilities: { supported: ["skill"], unsupported: [BLUEPRINT_CAPABILITY] },
        },
        expected: false,
      },
      {
        label: "supplies blueprintDesign without explicit capability token",
        module: {
          capabilities: { supported: ["skill", "spatial"], unsupported: [] },
          blueprintDesign: validSpec,
        },
        expected: true,
      },
      {
        label: "supplies blueprintDesign with blueprint in capabilities.supported",
        module: {
          capabilities: { supported: ["skill", BLUEPRINT_CAPABILITY], unsupported: [] },
          blueprintDesign: validSpec,
        },
        expected: true,
      },
    ];
    for (const tc of validCases) {
      assert.equal(resolveAdapterBlueprintSupport(tc.module), tc.expected, tc.label);
    }

    const invalidCases: readonly [
      string,
      Pick<GameAdapterModule, "capabilities" | "blueprintDesign">,
      RegExp,
    ][] = [
      [
        "supported without blueprintDesign",
        { capabilities: { supported: [BLUEPRINT_CAPABILITY], unsupported: [] } },
        /supported without supplying blueprintDesign/,
      ],
      [
        "unsupported with blueprintDesign",
        {
          capabilities: { supported: [], unsupported: [BLUEPRINT_CAPABILITY] },
          blueprintDesign: validSpec,
        },
        /unsupported while supplying blueprintDesign/,
      ],
      [
        "both supported and unsupported",
        {
          capabilities: {
            supported: [BLUEPRINT_CAPABILITY],
            unsupported: [BLUEPRINT_CAPABILITY],
          },
          blueprintDesign: validSpec,
        },
        /both supported and unsupported/,
      ],
      [
        "non-object blueprintDesign",
        {
          capabilities: { supported: [], unsupported: [] },
          blueprintDesign: "bad" as never,
        },
        /blueprintDesign must be an object/,
      ],
      [
        "empty blueprintDesign.designPrompt",
        {
          capabilities: { supported: [], unsupported: [] },
          blueprintDesign: { ...validSpec, designPrompt: "   " },
        },
        /blueprintDesign\.designPrompt must be a non-empty string/,
      ],
    ];
    const validator = createAdapterModuleValidator();
    for (const [label, candidate, pattern] of invalidCases) {
      assert.throws(() => resolveAdapterBlueprintSupport(candidate), pattern, label);
      const result = validator.validate({
        ...validInput(),
        module: { ...baseModule(), ...candidate },
      });
      assert.equal(result.valid, false, `${label}: validator must reject`);
      if (!result.valid) {
        assert.equal(result.code, "invalid_input", label);
        assert.match(result.reason, pattern, label);
      }
    }
  });
});

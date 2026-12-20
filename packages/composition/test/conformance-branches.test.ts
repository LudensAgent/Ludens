/**
 * Failure-branch coverage for the adapter conformance suite.
 *
 * Each case builds a controlled adapter module/host/lease that violates one
 * contract property and asserts which check must catch it. The gridworld
 * happy path lives in `conformance.test.ts`; this file proves the checks do
 * not pass silently on malformed behavior.
 */

import assert from "node:assert/strict";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  type ConformanceEventCase,
  type ConformanceOperationCase,
} from "@ludensagent/composition/conformance";
import type {
  AdapterOperationProgressReplay,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  SkillAdapterPort,
} from "@ludensagent/execution";
import type { GameAdapterManifest } from "@ludensagent/core/extensions";
import type {
  GameEventNormalizer,
  GameEventSource,
} from "@ludensagent/core/events";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
} from "@ludensagent/gridworld-adapter";

const BINDING = { portId: "branches-port", scopeId: "branches-world" };
const WORLD = {
  worldKey: "world-branches",
  worldId: "world-branches",
  generation: "generation-1",
};
const MANIFEST: GameAdapterManifest = {
  adapterId: "gridworld",
  gameId: "gridworld",
  gameVersion: "1.0.0",
  extensionVersion: "0.1.0",
  capabilities: [],
  eventTypes: [],
};

const directories: string[] = [];

after(async () => {
  await Promise.all(
    directories.map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "conformance-branches-"));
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

const MOVE = identityFor("gridworld/base/move_step");
const PICK = identityFor("gridworld/base/pick");
const DROP = identityFor("gridworld/base/drop");

function sameIdentity(
  left: BaseImplementationIdentity,
  right: BaseImplementationIdentity
): boolean {
  return (
    left.registrationId === right.registrationId &&
    left.providerRegistrationRevision === right.providerRegistrationRevision &&
    left.bindingKey === right.bindingKey &&
    left.implementationId === right.implementationId &&
    left.implementationVersion === right.implementationVersion
  );
}

function resultOf(
  operationId: string,
  status: AdapterOperationStatus,
  summary = "outcome",
  errorCode?: string
): AdapterOperationResult {
  return {
    operationId,
    status,
    summary,
    observedAt: 1,
    evidence: [],
    consumedEffects: [],
    effectsKnown: true,
    ...(errorCode === undefined
      ? {}
      : { error: { code: errorCode, message: summary } }),
  };
}

function implementationWith(
  invoke: BaseSkillImplementation["invoke"],
  identity: BaseImplementationIdentity = MOVE
): BaseSkillImplementation {
  return { identity, invoke };
}

function scripted(
  status: AdapterOperationStatus,
  options: {
    readonly summary?: string;
    readonly errorCode?: string;
    readonly operationId?: string;
  } = {},
  identity: BaseImplementationIdentity = MOVE
): BaseSkillImplementation {
  return implementationWith(async (request) => {
    return resultOf(
      options.operationId ?? request.operationId,
      status,
      options.summary ?? "outcome",
      options.errorCode
    );
  }, identity);
}

function caseFor(
  name: string,
  expectedStatus: AdapterOperationStatus,
  overrides: Partial<ConformanceOperationCase> = {}
): ConformanceOperationCase {
  return {
    name,
    bindingKey: MOVE.bindingKey,
    inputs: {},
    expectedStatus,
    ...overrides,
  };
}

interface FakeOptions {
  readonly module?: Partial<GameAdapterModule>;
  readonly manifest?: Partial<GameAdapterManifest>;
  readonly portExtra?: Readonly<Record<string, unknown>>;
  readonly skillPort?: Partial<SkillAdapterPort>;
  readonly implementations?: readonly BaseSkillImplementation[];
  readonly eventSource?: GameAdapterHost["eventSource"];
  readonly spatialFacts?: GameAdapterHost["spatialFacts"];
  readonly observations?: GameAdapterHost["subscribeObservations"];
  readonly operations?: readonly ConformanceOperationCase[];
  readonly events?: readonly ConformanceEventCase[];
  readonly eventFields?: Readonly<Record<string, readonly string[]>>;
  readonly transportWrites?: () => number;
  readonly onShutdown?: () => void;
}

function createHost(options: FakeOptions): GameAdapterHost {
  const implementations = options.implementations ?? [scripted("completed")];
  return {
    openLease(binding) {
      const lease: AdapterLease = {
        gameAdapterPort: {
          manifest: { ...MANIFEST, ...options.manifest },
          ...options.portExtra,
        } as AdapterLease["gameAdapterPort"],
        skillAdapterPort: {
          binding: { ...binding },
          async getEnvironment() {
            return {
              adapterId: "gridworld",
              gameId: "gridworld",
              gameVersion: { scheme: "gridworld.semver", value: "1.0.0" },
              environmentRevision: "revision-1",
            };
          },
          async getBaseImplementation(identity) {
            return (
              implementations.find((entry) =>
                sameIdentity(entry.identity, identity)
              ) ?? null
            );
          },
          ...options.skillPort,
        },
      };
      return lease;
    },
    ...(options.eventSource === undefined
      ? {}
      : { eventSource: options.eventSource }),
    ...(options.spatialFacts === undefined
      ? {}
      : { spatialFacts: options.spatialFacts }),
    ...(options.observations === undefined
      ? {}
      : { subscribeObservations: options.observations }),
    async readEnvironmentIdentity() {
      return {
        world: WORLD,
        adapterId: "gridworld",
        gameId: "gridworld",
        gameVersion: "1.0.0",
        environmentRevision: "revision-1",
        sourceEpoch: "1",
      };
    },
    readHealth() {
      return { state: "ready", since: 0 };
    },
    async shutdown() {
      options.onShutdown?.();
    },
  };
}

function fakeModule(options: FakeOptions): GameAdapterModule {
  const base = createGridworldAdapterModule();
  return {
    ...base,
    ...options.module,
    async createHost(_input: AdapterHostInput): Promise<GameAdapterHost> {
      return createHost(options);
    },
  };
}

async function fakeHarness(
  options: FakeOptions = {}
): Promise<AdapterConformanceHarness> {
  const implementations =
    options.implementations ?? [scripted("completed")];
  return {
    module: fakeModule(options),
    binding: BINDING,
    dataDir: await dataDir(),
    worldIdentity: WORLD,
    connection: {},
    implementations,
    operations: options.operations ?? [],
    events: options.events ?? [],
    ...(options.eventFields === undefined
      ? {}
      : { eventFields: options.eventFields }),
    ...(options.transportWrites === undefined
      ? {}
      : { transportWrites: options.transportWrites }),
  };
}

function statusOf(
  report: Awaited<ReturnType<typeof runAdapterConformance>>,
  id: string
): string {
  return report.checks.find((entry) => entry.id === id)?.status ?? "missing";
}

function eventSource(
  normalize: (sessionId: string, raw: unknown) => unknown
): GameAdapterHost["eventSource"] {
  return {
    source: {
      id: "branch-events",
      async subscribe() {
        return () => undefined;
      },
    } satisfies GameEventSource,
    createNormalizer(sessionId) {
      return {
        normalize: (raw) => normalize(sessionId, raw),
      } as GameEventNormalizer;
    },
  };
}

const EVENT_FIXTURE: ConformanceEventCase = {
  name: "fact",
  raw: { type: "trap_triggered" },
  // The fake normalizer is stateless; the seam proves it is re-evaluated
  // after an external host interaction.
  prepare() {},
};

interface BranchCase {
  readonly name: string;
  readonly check: string;
  readonly status: "pass" | "fail" | "skip";
  readonly message?: RegExp;
  build(): Promise<AdapterConformanceHarness>;
}

const CASES: readonly BranchCase[] = [
  {
    name: "C1 rejects an unreadable package",
    check: "C1",
    status: "fail",
    message: /package loader rejected/,
    async build() {
      return fakeHarness({
        module: { packageRoot: new URL("file:///definitely/missing/") },
      });
    },
  },
  {
    name: "C1 rejects a descriptor mismatch",
    check: "C1",
    status: "fail",
    message: /adapterId/,

    async build() {
      const base = createGridworldAdapterModule();
      return fakeHarness({
        module: {
          descriptor: { ...base.descriptor, adapterId: "other-adapter" },
        },
      });
    },
  },
  {
    name: "C1 rejects a lease manifest extension mismatch",
    check: "C1",
    status: "fail",
    message: /extensionVersion mismatch/,
    async build() {
      return fakeHarness({ manifest: { extensionVersion: "9.9.9" } });
    },
  },
  {
    name: "C1 rejects a lease manifest adapter mismatch",
    check: "C1",
    status: "fail",
    message: /adapterId mismatch: lease manifest/,
    async build() {
      return fakeHarness({ manifest: { adapterId: "other-adapter" } });
    },
  },
  {
    name: "C1 rejects a lease manifest game mismatch",
    check: "C1",
    status: "fail",
    message: /gameId mismatch: lease manifest/,
    async build() {
      return fakeHarness({ manifest: { gameId: "other-game" } });
    },
  },
  {
    name: "C1 rejects a binding mismatch",
    check: "C1",
    status: "fail",
    message: /binding\.portId does not match/,
    async build() {
      return fakeHarness({
        skillPort: { binding: { portId: "other", scopeId: "other" } },
      });
    },
  },
  {
    name: "C1 rejects a raw lease with getExecutionPort",
    check: "C1",
    status: "fail",
    message: /must not implement getExecutionPort/,
    async build() {
      return fakeHarness({
        portExtra: { getExecutionPort: () => undefined },
      });
    },
  },
  {
    name: "C2 rejects a missing trusted implementation",
    check: "C2",
    status: "fail",
    message: /has no matching trusted implementation/,
    async build() {
      return fakeHarness({ implementations: [scripted("completed")] });
    },
  },
  {
    name: "C2 rejects a lease that hides an implementation",
    check: "C2",
    status: "fail",
    message: /did not return the trusted implementation/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("completed", {}, MOVE),
          scripted("completed", {}, PICK),
          scripted("completed", {}, DROP),
        ],
        skillPort: {
          async getBaseImplementation() {
            return null;
          },
        },
      });
    },
  },
  {
    name: "C2 rejects a changed identity field",
    check: "C2",
    status: "fail",
    message: /identity mismatch/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("completed", {}, MOVE),
          scripted("completed", {}, PICK),
          scripted("completed", {}, DROP),
        ],
        skillPort: {
          async getBaseImplementation(identity) {
            return {
              identity: { ...identity, registrationId: "changed" },
              async invoke() {
                return resultOf("op", "completed");
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C2 rejects skill support with no base skill declaration",
    check: "C2",
    status: "fail",
    message: /declares skill support but the package declares no base skill/,
    async build() {
      const directory = await dataDir();
      await mkdir(join(directory, "src"), { recursive: true });
      await writeFile(
        join(directory, "package.json"),
        `${JSON.stringify(
          {
            name: "@ludensagent/gridworld-adapter",
            version: "0.1.0",
            type: "module",
            exports: { ".": "./src/index.ts" },
          },
          null,
          2
        )}\n`
      );
      await writeFile(join(directory, "src", "index.ts"), "export {};\n");
      const source = fileURLToPath(
        new URL(
          "../../testing/gridworld-adapter/assets/",
          import.meta.url
        )
      );
      const target = join(directory, "assets");
      await cp(source, target, { recursive: true });
      const manifestPath = join(target, "ludens.game.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        assets: { skills: { base: unknown[] } };
        integrity: { files: { path: string }[] };
      };
      manifest.assets.skills.base = [];
      manifest.integrity.files = manifest.integrity.files.filter(
        (entry) => !entry.path.startsWith("skills/")
      );
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      return fakeHarness({
        module: {
          packageRoot: new URL("assets/", pathToFileURL(`${directory}/`)),
        },
        implementations: [],
      });
    },
  },
  {
    name: "C2 rejects a matching binding with a different version",
    check: "C2",
    status: "fail",
    message: /has no manifest base skill/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("completed", {}, {
            ...MOVE,
            implementationVersion: "9.9.9",
          }),
          scripted("completed", {}, PICK),
          scripted("completed", {}, DROP),
        ],
      });
    },
  },
  {
    name: "C2 rejects an implementation with no manifest skill",
    check: "C2",
    status: "fail",
    message: /has no manifest base skill/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("completed", {}, MOVE),
          scripted("completed", {}, PICK),
          scripted("completed", {}, DROP),
          scripted("completed", {}, { ...MOVE, bindingKey: "extra/base" }),
        ],
      });
    },
  },
  {
    name: "C3 rejects a changed operationId",
    check: "C3",
    status: "fail",
    message: /does not match the request/,
    async build() {
      return fakeHarness({
        implementations: [scripted("completed", { operationId: "other" })],
        operations: [caseFor("one", "completed")],
      });
    },
  },
  {
    name: "C3 rejects a completed result carrying an error",
    check: "C3",
    status: "fail",
    message: /completed result carries an error/,
    async build() {
      return fakeHarness({
        implementations: [scripted("completed", { errorCode: "unexpected" })],
        operations: [caseFor("one", "completed")],
      });
    },
  },
  {
    name: "C3 rejects a failure without an error code",
    check: "C3",
    status: "fail",
    message: /has no distinguishable error code/,
    async build() {
      return fakeHarness({
        implementations: [scripted("rejected")],
        operations: [caseFor("one", "rejected")],
      });
    },
  },
  {
    name: "C3 rejects an unexpected error code",
    check: "C3",
    status: "fail",
    message: /expected error code expected_code/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("rejected", { errorCode: "actual_code" }),
        ],
        operations: [
          caseFor("one", "rejected", { expectedErrorCode: "expected_code" }),
        ],
      });
    },
  },
  {
    name: "C3 rejects one summary mapping to several codes",
    check: "C3",
    status: "fail",
    message: /same summary maps to multiple error codes/,
    async build() {
      let calls = 0;
      return fakeHarness({
        implementations: [
          implementationWith(async (request) => {
            calls += 1;
            return resultOf(
              request.operationId,
              "rejected",
              "same summary",
              calls === 1 ? "first_code" : "second_code"
            );
          }),
        ],
        operations: [
          caseFor("one", "rejected"),
          caseFor("two", "rejected"),
        ],
      });
    },
  },
  {
    name: "C3 reports an operation that never settles",
    check: "C3",
    status: "fail",
    message: /did not settle within 20ms/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(() => new Promise(() => undefined)),
        ],
        operations: [caseFor("slow", "completed", { timeoutMs: 20 })],
      });
    },
  },
  {
    name: "C4 rejects an unknown operation",
    check: "C4",
    status: "fail",
    message: /returned unknown_operation/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request): Promise<AdapterOperationProgressReplay> {
            return {
              kind: "unknown_operation",
              operationId: request.operationId,
              reason: "missing",
            };
          },
        },
      });
    },
  },
  {
    name: "C4 accepts a missing record for a pre-dispatch rejection",
    check: "C4",
    status: "skip",
    async build() {
      return fakeHarness({
        implementations: [
          scripted("rejected", { errorCode: "blocked" }),
        ],
        operations: [
          caseFor("one", "rejected", { expectedErrorCode: "blocked" }),
        ],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "unknown_operation",
              operationId: request.operationId,
              reason: "never dispatched",
            };
          },
        },
      });
    },
  },
  {
    name: "C4 probes a recorded rejection when no dispatched case exists",
    check: "C4",
    status: "fail",
    message: /expected a rejected request/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("rejected", { errorCode: "blocked" }),
        ],
        operations: [
          caseFor("one", "rejected", { expectedErrorCode: "blocked" }),
        ],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "rejected",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 accepts a missing record for a pre-dispatch abort",
    check: "C4",
    status: "skip",
    async build() {
      return fakeHarness({
        implementations: [
          scripted("unknown", { errorCode: "aborted_before_dispatch" }),
        ],
        operations: [
          caseFor("one", "unknown", {
            abort: "before",
            expectedErrorCode: "aborted_before_dispatch",
          }),
        ],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "unknown_operation",
              operationId: request.operationId,
              reason: "never dispatched",
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects an inconsistent retention gap",
    check: "C4",
    status: "fail",
    message: /retentionGap=false does not match/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 5,
                events: [],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects a latestSequence below the last event",
    check: "C4",
    status: "fail",
    message: /latestSequence is not a valid sequence/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 0,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects an invalid retained-sequence marker",
    check: "C4",
    status: "fail",
    message: /firstRetainedSequence is not a positive integer/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 0,
                firstRetainedSequence: 0,
                events: [],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects a cursor without hasMore",
    check: "C4",
    status: "fail",
    message: /nextCursor is set without hasMore/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [],
                retentionGap: false,
                hasMore: false,
                nextCursor: "next",
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects hasMore without a cursor",
    check: "C4",
    status: "fail",
    message: /hasMore is true but no cursor/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 2,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: true,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects repeated progress events",
    check: "C4",
    status: "fail",
    message: /paging repeated an event/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            const event = {
              operationId: request.operationId,
              sequence: 1,
              eventId: "event-1",
              occurredAt: 1,
              environmentRevision: "revision-1",
              summary: "step",
            };
            return request.cursor === undefined
              ? {
                  kind: "page",
                  page: {
                    operationId: request.operationId,
                    environmentRevision: "revision-1",
                    latestSequence: 2,
                    firstRetainedSequence: 1,
                    events: [event],
                    retentionGap: false,
                    hasMore: true,
                    nextCursor: "next",
                  },
                }
              : {
                  kind: "page",
                  page: {
                    operationId: request.operationId,
                    environmentRevision: "revision-1",
                    latestSequence: 2,
                    firstRetainedSequence: 1,
                    events: [event],
                    retentionGap: false,
                    hasMore: false,
                    nextCursor: null,
                  },
                };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects a non-page replay while paging",
    check: "C4",
    status: "fail",
    message: /returned invalid_cursor/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return request.cursor === undefined
              ? {
                  kind: "page",
                  page: {
                    operationId: request.operationId,
                    environmentRevision: "revision-1",
                    latestSequence: 2,
                    firstRetainedSequence: 1,
                    events: [
                      {
                        operationId: request.operationId,
                        sequence: 1,
                        eventId: "event-1",
                        occurredAt: 1,
                        environmentRevision: "revision-1",
                        summary: "step",
                      },
                    ],
                    retentionGap: false,
                    hasMore: true,
                    nextCursor: "next",
                  },
                }
              : {
                  kind: "invalid_cursor",
                  operationId: request.operationId,
                  reason: "bad",
                };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects replay that ignores both request fields",
    check: "C4",
    status: "fail",
    message: /expected a rejected request/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 passes a correctly reported retention gap",
    check: "C4",
    status: "pass",
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            if (
              request.afterSequence !== undefined &&
              request.cursor !== undefined
            ) {
              return {
                kind: "invalid_request",
                operationId: request.operationId,
                reason: "use one position",
              };
            }
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 5,
                firstRetainedSequence: 5,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 5,
                    eventId: "event-5",
                    occurredAt: 5,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: true,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 accepts invalid_cursor for a both-position probe",
    check: "C4",
    status: "pass",
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            if (
              request.afterSequence !== undefined &&
              request.cursor !== undefined
            ) {
              return {
                kind: "invalid_cursor",
                operationId: request.operationId,
                reason: "choose one position",
              };
            }
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects a page naming another operation",
    check: "C4",
    status: "fail",
    message: /names another operation/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: "other-operation",
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects invalid progress event fields",
    check: "C4",
    status: "fail",
    message: /is not a positive integer/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 0,
                    eventId: "",
                    occurredAt: 1,
                    environmentRevision: "",
                    summary: "step",
                  },
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-1",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: "event-2",
                    occurredAt: 1,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 rejects paging that never terminates",
    check: "C4",
    status: "fail",
    message: /paging did not terminate/,
    async build() {
      let sequence = 0;
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            if (
              request.afterSequence !== undefined &&
              request.cursor !== undefined
            ) {
              return {
                kind: "invalid_request",
                operationId: request.operationId,
                reason: "use one position",
              };
            }
            sequence += 1;
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: sequence,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence,
                    eventId: `event-${sequence}`,
                    occurredAt: sequence,
                    environmentRevision: "revision-1",
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: true,
                nextCursor: `cursor-${sequence}`,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 fails closed on a page without an event array",
    check: "C4",
    status: "fail",
    message: /carries no event array/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: undefined as never,
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 fails closed on an event without identity fields",
    check: "C4",
    status: "fail",
    message: /an event has no eventId/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [
                  {
                    operationId: request.operationId,
                    sequence: 1,
                    eventId: undefined as never,
                    occurredAt: 1,
                    environmentRevision: undefined as never,
                    summary: "step",
                  },
                ],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 fails closed on a malformed page object",
    check: "C4",
    status: "fail",
    message: /page 0 is malformed/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: null as never,
              operationId: request.operationId,
            } as never;
          },
        },
      });
    },
  },
  {
    name: "C4 fails closed on a malformed event object",
    check: "C4",
    status: "fail",
    message: /a progress event is malformed/,
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 1,
                firstRetainedSequence: 1,
                events: [null as never],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 skips when no progress was retained",
    check: "C4",
    status: "skip",
    async build() {
      return fakeHarness({
        operations: [caseFor("one", "completed")],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 0,
                firstRetainedSequence: null,
                events: [],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C4 skips when no operation settles",
    check: "C4",
    status: "skip",
    async build() {
      return fakeHarness({
        operations: [],
        skillPort: {
          async readOperationProgress(request) {
            return {
              kind: "page",
              page: {
                operationId: request.operationId,
                environmentRevision: "revision-1",
                latestSequence: 0,
                firstRetainedSequence: null,
                events: [],
                retentionGap: false,
                hasMore: false,
                nextCursor: null,
              },
            };
          },
        },
      });
    },
  },
  {
    name: "C5 skips without a cancellation case",
    check: "C5",
    status: "skip",
    async build() {
      return fakeHarness({ operations: [caseFor("one", "completed")] });
    },
  },
  {
    name: "C5 rejects a completed result after an abort",
    check: "C5",
    status: "fail",
    message: /expected cancelled or unknown/,
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        operations: [
          caseFor("abort", "cancelled", { abort: "after_start" }),
        ],
      });
    },
  },
  {
    name: "C5 reports a cancellation that never settles",
    check: "C5",
    status: "fail",
    message: /did not settle/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(() => new Promise(() => undefined)),
        ],
        operations: [
          caseFor("abort", "cancelled", {
            abort: "after_start",
            timeoutMs: 20,
          }),
        ],
      });
    },
  },
  {
    name: "C3 fails closed on a completed result without evidence",
    check: "C3",
    status: "fail",
    message: /no observable evidence/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(async (request) => {
            const result = resultOf(request.operationId, "completed");
            return { ...result, evidence: undefined as never };
          }),
        ],
        operations: [caseFor("one", "completed")],
      });
    },
  },
  {
    name: "C3 fails closed on a malformed error",
    check: "C3",
    status: "fail",
    message: /no distinguishable error code/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(async (request) => {
            const result = resultOf(request.operationId, "rejected", "blocked");
            return { ...result, error: {} as never };
          }),
        ],
        operations: [caseFor("one", "rejected")],
      });
    },
  },
  {
    name: "C3 fails closed on a null result",
    check: "C3",
    status: "fail",
    message: /malformed result/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(async () => null as never),
        ],
        operations: [caseFor("one", "completed")],
      });
    },
  },
  {
    name: "C3 reports an unknown binding key",
    check: "C3",
    status: "fail",
    message: /no trusted implementation has bindingKey/,
    async build() {
      return fakeHarness({
        operations: [
          caseFor("unknown", "completed", { bindingKey: "missing/base" }),
        ],
      });
    },
  },
  {
    name: "C3 reports a lease that hides the executed implementation",
    check: "C3",
    status: "fail",
    message: /lease returned no implementation/,
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        operations: [caseFor("one", "completed")],
        skillPort: {
          async getBaseImplementation() {
            return null;
          },
        },
      });
    },
  },
  {
    name: "C3 rejects a completed result without evidence",
    check: "C3",
    status: "fail",
    message: /completed result carries no observable evidence/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(async (request) => ({
            ...resultOf(request.operationId, "completed"),
            evidence: [],
          })),
        ],
        operations: [caseFor("one", "completed")],
      });
    },
  },
  {
    name: "C3 rejects an unexpected status",
    check: "C3",
    status: "fail",
    message: /expected completed, got rejected/,
    async build() {
      return fakeHarness({
        implementations: [
          scripted("rejected", { errorCode: "blocked" }),
        ],
        operations: [caseFor("one", "completed")],
      });
    },
  },
  {
    name: "C5 passes a delayed abort that settles as cancelled",
    check: "C5",
    status: "pass",
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(async (request) => {
            await new Promise<void>((resolve) => {
              request.signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return resultOf(
              request.operationId,
              "cancelled",
              "cancelled",
              "cancelled"
            );
          }),
        ],
        operations: [
          caseFor("abort", "cancelled", {
            abort: "after_start",
            abortAfterMs: 20,
            timeoutMs: 200,
          }),
        ],
      });
    },
  },
  {
    name: "C6 passes repeated reservation without settlement",
    check: "C6",
    status: "pass",
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        skillPort: {
          async reserveEffect() {
            return { kind: "reserved" as const };
          },
        },
      });
    },
  },
  {
    name: "C7 rejects a fact discarded for one Session",
    check: "C7",
    status: "fail",
    message: /discarded the fact/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource((sessionId) =>
          sessionId.endsWith(".a")
            ? {
                id: "signal",
                sessionId,
                gameId: "gridworld",
                source: "branch-events",
                category: "world",
                type: "trap",
                urgency: "normal",
                summary: "fact",
                timestamp: 1,
                payload: null,
              }
            : null
        ),
      });
    },
  },
  {
    name: "C8 rejects a spatial claim while the host exposes facts",
    check: "C8",
    status: "fail",
    message: /spatial is declared unsupported/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: [], unsupported: ["spatial"] } },
        spatialFacts: {} as never,
      });
    },
  },
  {
    name: "C8 rejects an empty unsupported capability name",
    check: "C8",
    status: "fail",
    message: /unsupported capability name is empty/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: [], unsupported: [""] } },
      });
    },
  },
  {
    name: "C6 passes repeated reservation and settlement",
    check: "C6",
    status: "pass",
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        skillPort: {
          async reserveEffect() {
            return { kind: "reserved" as const };
          },
          async settleEffect() {
            return undefined;
          },
        },
      });
    },
  },
  {
    name: "C6 skips when the reservation is rejected",
    check: "C6",
    status: "skip",
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        skillPort: {
          async reserveEffect() {
            return { kind: "rejected" as const, reason: "effect limit" };
          },
        },
      });
    },
  },
  {
    name: "C6 skips without reserveEffect",
    check: "C6",
    status: "skip",
    async build() {
      return fakeHarness();
    },
  },
  {
    name: "C6 rejects a missing implementation catalog",
    check: "C6",
    status: "fail",
    message: /no trusted implementation/,
    async build() {
      return fakeHarness({
        implementations: [],
        skillPort: { async reserveEffect() { return { kind: "unsupported", reason: "none" }; } },
      });
    },
  },
  {
    name: "C6 rejects a lease hiding the implementation",
    check: "C6",
    status: "fail",
    message: /returned no implementation/,
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        skillPort: {
          async getBaseImplementation() {
            return null;
          },
          async reserveEffect() {
            return { kind: "unsupported", reason: "none" };
          },
        },
      });
    },
  },
  {
    name: "C6 rejects non-idempotent reservation",
    check: "C6",
    status: "fail",
    message: /replied differently/,
    async build() {
      let calls = 0;
      return fakeHarness({
        implementations: [scripted("completed")],
        skillPort: {
          async reserveEffect() {
            calls += 1;
            return calls === 1
              ? { kind: "reserved" as const }
              : { kind: "rejected" as const, reason: "second reply differs" };
          },
        },
      });
    },
  },
  {
    name: "C6 rejects a throwing settlement",
    check: "C6",
    status: "fail",
    message: /settleEffect was not idempotent/,
    async build() {
      return fakeHarness({
        implementations: [scripted("completed")],
        skillPort: {
          async reserveEffect() {
            return { kind: "reserved" as const };
          },
          async settleEffect() {
            throw new Error("settle failed");
          },
        },
      });
    },
  },
  {
    name: "C7 skips without an event source",
    check: "C7",
    status: "skip",
    async build() {
      return fakeHarness({ events: [EVENT_FIXTURE] });
    },
  },
  {
    name: "C7 skips without event fixtures",
    check: "C7",
    status: "skip",
    async build() {
      return fakeHarness({
        eventSource: eventSource(() => ({
          id: "signal",
          sessionId: "s",
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: "fact",
          timestamp: 1,
          payload: null,
        })),
      });
    },
  },
  {
    name: "C7 rejects a discarded fact",
    check: "C7",
    status: "fail",
    message: /discarded the fact/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource(() => null),
      });
    },
  },
  {
    name: "C7 rejects an unstable signal count",
    check: "C7",
    status: "fail",
    message: /different number of signals/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource((sessionId) => {
          const signal = {
            id: "signal",
            sessionId,
            gameId: "gridworld",
            source: "branch-events",
            category: "world",
            type: "trap",
            urgency: "normal" as const,
            summary: "fact",
            timestamp: 1,
            payload: null,
          };
          return sessionId.endsWith(".a") ? [signal] : [signal, signal];
        }),
      });
    },
  },
  {
    name: "C7 rejects an empty summary",
    check: "C7",
    status: "fail",
    message: /no factual summary/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource((sessionId) => ({
          id: "signal",
          sessionId,
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: "   ",
          timestamp: 1,
          payload: null,
        })),
      });
    },
  },
  {
    name: "C7 rejects an unknown handling hint",
    check: "C7",
    status: "fail",
    message: /is not a contract value/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource((sessionId) => ({
          id: "signal",
          sessionId,
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: "fact",
          timestamp: 1,
          payload: null,
          handlingHint: "invented",
        })),
      });
    },
  },
  {
    name: "C7 rejects Session-dependent handling",
    check: "C7",
    status: "fail",
    message: /different handling for another Session/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource((sessionId) => ({
          id: "signal",
          sessionId,
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: sessionId.endsWith(".a") ? "fact" : "different fact",
          timestamp: 1,
          payload: null,
        })),
      });
    },
  },
  {
    name: "C7 rejects a normalizer that produces no signal",
    check: "C7",
    status: "fail",
    message: /produced no signals/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource(() => []),
      });
    },
  },
  {
    name: "C7 rejects handling that changes with host state",
    check: "C7",
    status: "fail",
    message: /handling changed with host state/,
    async build() {
      let changed = false;
      return fakeHarness({
        events: [
          {
            name: "fact",
            raw: {},
            prepare() {
              changed = true;
            },
          },
        ],
        eventSource: eventSource((sessionId) => ({
          id: "signal",
          sessionId,
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: changed ? "changed" : "fact",
          timestamp: 1,
          payload: null,
        })),
      });
    },
  },
  {
    name: "C7 rejects a payload-derived Session id",
    check: "C7",
    status: "fail",
    message: /did not use the trusted Session id/,
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource(() => ({
          id: "signal",
          sessionId: "payload-session",
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: "fact",
          timestamp: 1,
          payload: null,
        })),
      });
    },
  },
  {
    name: "C7 passes a fact-only handling hint",
    check: "C7",
    status: "pass",
    async build() {
      return fakeHarness({
        events: [EVENT_FIXTURE],
        eventSource: eventSource((sessionId) => ({
          id: "signal",
          sessionId,
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: "fact",
          timestamp: 1,
          payload: null,
          handlingHint: "passive",
        })),
      });
    },
  },
  {
    name: "C8 rejects a clock claim the host cannot express",
    check: "C8",
    status: "fail",
    message: /host contract exposes no clock surface/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: ["clock"], unsupported: [] } },
      });
    },
  },
  {
    name: "C8 rejects observation support without a stream",
    check: "C8",
    status: "fail",
    message: /observation is declared supported/,
    async build() {
      return fakeHarness({
        module: {
          capabilities: { supported: ["observation"], unsupported: [] },
        },
      });
    },
  },
  {
    name: "C8 rejects an observation stream declared unsupported",
    check: "C8",
    status: "fail",
    message: /observation is declared unsupported/,
    async build() {
      return fakeHarness({
        module: {
          capabilities: { supported: [], unsupported: ["observation"] },
        },
        observations: () => () => undefined,
      });
    },
  },
  {
    name: "C7 skips without an Agent-state seam",
    check: "C7",
    status: "skip",
    async build() {
      return fakeHarness({
        events: [{ name: "fact", raw: { type: "trap_triggered" } }],
        eventSource: eventSource((sessionId) => ({
          id: "signal",
          sessionId,
          gameId: "gridworld",
          source: "branch-events",
          category: "world",
          type: "trap",
          urgency: "normal",
          summary: "fact",
          timestamp: 1,
          payload: null,
        })),
      });
    },
  },
  {
    name: "C8 rejects an empty capability name",
    check: "C8",
    status: "fail",
    message: /capability name is empty/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: [""], unsupported: [] } },
      });
    },
  },
  {
    name: "C8 rejects a capability declared twice",
    check: "C8",
    status: "fail",
    message: /declared both supported and unsupported/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: ["skill"], unsupported: ["skill"] } },
      });
    },
  },
  {
    name: "C8 rejects event support without a source",
    check: "C8",
    status: "fail",
    message: /event is declared supported/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: ["event"], unsupported: [] } },
      });
    },
  },
  {
    name: "C8 rejects an event source declared unsupported",
    check: "C8",
    status: "fail",
    message: /event is declared unsupported/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: [], unsupported: ["event"] } },
        eventSource: eventSource(() => null),
      });
    },
  },
  {
    name: "C8 rejects blueprint support without blueprintDesign",
    check: "C8",
    status: "fail",
    message: /declares blueprint supported without supplying blueprintDesign/,
    async build() {
      return fakeHarness({
        module: { capabilities: { supported: ["blueprint"], unsupported: [] } },
      });
    },
  },
  {
    name: "C8 rejects blueprintDesign declared unsupported",
    check: "C8",
    status: "fail",
    message: /declares blueprint unsupported while supplying blueprintDesign/,
    async build() {
      return fakeHarness({
        module: {
          capabilities: { supported: [], unsupported: ["blueprint"] },
          blueprintDesign: {
            domainId: "test.voxel",
            representation: "voxel-3d",
            designPrompt: "Factual rules.",
          },
        },
      });
    },
  },
  {
    name: "C9 skips without operation cases",
    check: "C9",
    status: "skip",
    async build() {
      return fakeHarness();
    },
  },
  {
    name: "C9 rejects a slow synchronous segment",
    check: "C9",
    status: "fail",
    message: /synchronous segment took/,
    async build() {
      return fakeHarness({
        implementations: [
          implementationWith(async (request) => {
            const until = performance.now() + 60;
            while (performance.now() < until) {
              // Deliberate synchronous work before the first await.
            }
            return resultOf(request.operationId, "completed");
          }),
        ],
        operations: [caseFor("slow", "completed", { timeoutMs: 200 })],
      });
    },
  },
  {
    name: "C10 skips without a write counter",
    check: "C10",
    status: "skip",
    async build() {
      return fakeHarness();
    },
  },
  {
    name: "C10 rejects writes without an invoke",
    check: "C10",
    status: "fail",
    message: /game-action write/,
    async build() {
      return fakeHarness({ transportWrites: () => 2 });
    },
  },
  {
    name: "C10 passes when no write was observed",
    check: "C10",
    status: "pass",
    async build() {
      return fakeHarness({ transportWrites: () => 0 });
    },
  },
  {
    name: "C11 skips when no signal is declared",
    check: "C11",
    status: "skip",
    async build() {
      return fakeHarness({ module: { learningSignals: [] } });
    },
  },
  {
    name: "C11 skips without declared event fields",
    check: "C11",
    status: "skip",
    async build() {
      return fakeHarness();
    },
  },
  {
    name: "C11 passes for declared fact-only signals",
    check: "C11",
    status: "pass",
    async build() {
      return fakeHarness({
        eventFields: { trap_triggered: ["cause", "damage"] },
      });
    },
  },
  {
    name: "C11 rejects an undeclared event type",
    check: "C11",
    status: "fail",
    message: /undeclared event type/,
    async build() {
      return fakeHarness({ eventFields: {} });
    },
  },
  {
    name: "C11 rejects a field the event does not declare",
    check: "C11",
    status: "fail",
    message: /field cause is not declared/,
    async build() {
      return fakeHarness({ eventFields: { trap_triggered: [] } });
    },
  },
];

describe("adapter conformance failure branches", () => {
  for (const entry of CASES) {
    it(entry.name, async () => {
      const report = await runAdapterConformance(await entry.build());
      const formatted = formatAdapterConformanceReport(report);
      assert.equal(
        statusOf(report, entry.check),
        entry.status,
        `${entry.check}: ${formatted}`
      );
      if (entry.message !== undefined) {
        assert.match(formatted, entry.message);
      }
    });
  }

  it("aborts an operation that exceeds its bound", async () => {
    let signal: AbortSignal | undefined;
    const harness = await fakeHarness({
      implementations: [
        implementationWith((request) => {
          signal = request.signal;
          return new Promise(() => undefined);
        }),
      ],
      operations: [caseFor("slow", "completed", { timeoutMs: 20 })],
    });
    await runAdapterConformance(harness);
    assert.equal(signal?.aborted, true);
  });

  it("releases the raw lease opened for inspection", async () => {
    let releases = 0;
    const harness = await fakeHarness({
      portExtra: {
        async shutdown() {
          releases += 1;
        },
      },
    });
    await runAdapterConformance(harness);
    assert.equal(releases, 2);
  });

  it("shuts the host down when lease initialization fails", async () => {
    let shutdowns = 0;
    const harness = await fakeHarness({
      portExtra: {
        async initialize() {
          throw new Error("init failed");
        },
      },
      onShutdown() {
        shutdowns += 1;
      },
    });
    await assert.rejects(
      runAdapterConformance(harness),
      /init failed/
    );
    assert.equal(shutdowns, 1);
  });
});

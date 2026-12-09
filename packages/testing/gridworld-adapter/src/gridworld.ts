/**
 * Minimal original grid world used to validate the composition contracts.
 *
 * It is a test double, not a production game. Cells and items use neutral
 * names, the world has no clock (declared unsupported), and nothing here
 * contains goals, tasks, walkthroughs, or strategy.
 */

import type {
  AdapterEnvironmentFacts,
  AdapterHealth,
  AdapterHostInput,
  AdapterLease,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import type { GameAdapterPort } from "@ludensagent/core/extensions";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
} from "@ludensagent/core/events";
import type { SessionId } from "@ludensagent/core/protocol";
import type {
  WorldObservationBatch,
  WorldObservationInput,
  WorldPropertyKey,
  WorldPropertyValue,
  WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world";
import type { SpatialFactsPort } from "@ludensagent/cognitive-resources/spatial";
import {
  createSectionedVoxelSpatialFactsPort,
  type SectionedVoxelKey,
  type SectionedVoxelLease,
  type SectionedVoxelSection,
  type SectionedVoxelSource,
  type SectionedVoxelWindow,
} from "@ludensagent/core/extensions";
import type {
  AdapterOperationProgress,
  AdapterOperationProgressReplay,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution";

export const GRIDWORLD_ADAPTER_ID = "gridworld";
export const GRIDWORLD_GAME_ID = "gridworld";
export const GRIDWORLD_RUNTIME_VERSION = "0.1.0";
export const GRIDWORLD_MODULE_ID = "@ludensagent/gridworld-adapter";
export const GRIDWORLD_PACKAGE_ID = "ludens.gridworld";
export const GRIDWORLD_PACKAGE_VERSION = "1.0.0";
export const GRIDWORLD_NAMESPACE = "gridworld";
export const GRIDWORLD_GAME_VERSION = {
  scheme: "gridworld.semver",
  value: "1.0.0",
} as const;
export const GRIDWORLD_ENVIRONMENT_REVISION = "env-gridworld-r1";
export const GRIDWORLD_EVENT_SOURCE_ID = "gridworld-events";
export const GRIDWORLD_BASE_BINDINGS = {
  move: "gridworld/base/move_step",
  pick: "gridworld/base/pick",
  drop: "gridworld/base/drop",
} as const;

/** Neutral item identity used by the gridworld test package. */
export const GRIDWORLD_ITEM = "item.token";

export const GRIDWORLD_WIDTH = 8;
export const GRIDWORLD_HEIGHT = 8;

export const GRIDWORLD_SPATIAL_FRAME = {
  providerId: "gridworld.spatial",
  resourceType: "frame",
  resourceId: "grid",
} as const;

export const GRIDWORLD_SPATIAL_SPACE = {
  spaceId: "grid",
  representation: "voxel-3d" as const,
  frameRef: GRIDWORLD_SPATIAL_FRAME,
};

export interface GridworldConnection {
  readonly seed?: number;
  readonly tokenCount?: number;
  readonly fault?: GridworldFault;
  /**
   * Test-only simulation of operation latency. The reference adapter executes
   * synchronously; a delay keeps an execution observably running while the
   * caller processes its acceptance. It never changes gameplay outcomes.
   */
  readonly operationDelayMs?: number;
  /** Trap cells; entering one emits `trap_triggered`. */
  readonly traps?: readonly { readonly x: number; readonly y: number }[];
}

export type GridworldFault =
  | "failed"
  | "unknown"
  | "timeout"
  | "disconnect";

const CONNECTION_KEYS = new Set([
  "seed",
  "tokenCount",
  "fault",
  "operationDelayMs",
  "traps",
]);
const FAULTS = new Set(["failed", "unknown", "timeout", "disconnect"]);

function readConnection(value: unknown): GridworldConnection {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("gridworld connection must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CONNECTION_KEYS.has(key)) {
      throw new Error(`gridworld connection has an unknown field: ${key}`);
    }
  }
  const seed = record.seed;
  if (seed !== undefined && (typeof seed !== "number" || !Number.isFinite(seed))) {
    throw new Error("gridworld connection.seed must be a finite number");
  }
  const tokenCount = record.tokenCount;
  if (
    tokenCount !== undefined &&
    (typeof tokenCount !== "number" ||
      !Number.isSafeInteger(tokenCount) ||
      tokenCount < 0 ||
      tokenCount > 16)
  ) {
    throw new Error(
      "gridworld connection.tokenCount must be an integer between 0 and 16"
    );
  }
  const operationDelayMs = record.operationDelayMs;
  if (
    operationDelayMs !== undefined &&
    (typeof operationDelayMs !== "number" ||
      !Number.isSafeInteger(operationDelayMs) ||
      operationDelayMs < 0 ||
      operationDelayMs > 60_000)
  ) {
    throw new Error(
      "gridworld connection.operationDelayMs must be an integer between 0 and 60000"
    );
  }
  const rawTraps = record.traps;
  let traps: readonly { x: number; y: number }[] | undefined;
  if (rawTraps !== undefined) {
    if (!Array.isArray(rawTraps)) {
      throw new Error("gridworld connection.traps must be an array");
    }
    traps = rawTraps.map((entry, index) => {
      if (
        typeof entry !== "object" ||
        entry === null ||
        typeof (entry as { x?: unknown }).x !== "number" ||
        typeof (entry as { y?: unknown }).y !== "number" ||
        !Number.isSafeInteger((entry as { x: number }).x) ||
        !Number.isSafeInteger((entry as { y: number }).y) ||
        (entry as { x: number }).x < 0 ||
        (entry as { y: number }).y < 0 ||
        (entry as { x: number }).x >= GRIDWORLD_WIDTH ||
        (entry as { y: number }).y >= GRIDWORLD_HEIGHT
      ) {
        throw new Error(`gridworld connection.traps[${index}] is invalid`);
      }
      const x = (entry as { x: number }).x;
      const y = (entry as { y: number }).y;
      return { x, y };
    });
  }
  const fault = record.fault;
  if (fault !== undefined && (typeof fault !== "string" || !FAULTS.has(fault))) {
    throw new Error(
      "gridworld connection.fault must be failed, unknown, timeout or disconnect"
    );
  }
  return {
    ...(seed === undefined ? {} : { seed }),
    ...(tokenCount === undefined ? {} : { tokenCount }),
    ...(fault === undefined ? {} : { fault: fault as GridworldFault }),
    ...(operationDelayMs === undefined ? {} : { operationDelayMs }),
    ...(traps === undefined ? {} : { traps }),
  };
}

interface GridworldState {
  readonly width: number;
  readonly height: number;
  readonly solid: ReadonlySet<string>;
  agent: { x: number; y: number };
  inventory: Record<string, number>;
  readonly tokens: Map<string, { x: number; y: number }>;
  readonly traps: ReadonlySet<string>;
  revision: number;
  sourceEpoch: string;
}

function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

function createState(connection: GridworldConnection): GridworldState {
  const solid = new Set<string>();
  for (let x = 0; x < GRIDWORLD_WIDTH; x += 1) {
    solid.add(cellKey(x, 0));
    solid.add(cellKey(x, GRIDWORLD_HEIGHT - 1));
  }
  for (let y = 0; y < GRIDWORLD_HEIGHT; y += 1) {
    solid.add(cellKey(0, y));
    solid.add(cellKey(GRIDWORLD_WIDTH - 1, y));
  }
  solid.add(cellKey(4, 4));
  const tokenCount = connection.tokenCount ?? 2;
  const tokens = new Map<string, { x: number; y: number }>();
  for (let index = 0; index < tokenCount; index += 1) {
    const x = 1 + ((index * 3 + (connection.seed ?? 0)) % 5);
    const y = 1 + ((index * 2 + (connection.seed ?? 0)) % 5);
    tokens.set(`token-${index + 1}`, { x, y });
  }
  return {
    width: GRIDWORLD_WIDTH,
    height: GRIDWORLD_HEIGHT,
    solid,
    agent: { x: 1, y: 1 },
    inventory: {},
    tokens,
    traps: new Set(
      (connection.traps ?? []).map((trap) => cellKey(trap.x, trap.y))
    ),
    revision: 0,
    sourceEpoch: "epoch-gridworld-1",
  };
}

const DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

function inventoryList(inventory: Record<string, number>): string {
  return Object.keys(inventory)
    .sort()
    .map((kind) => `${kind}:${inventory[kind]}`)
    .join(",");
}

function observationBatch(
  state: GridworldState,
  world: AdapterHostInput["worldIdentity"],
  now: number
): WorldObservationBatch {
  const worldFacts = {
    worldId: world.worldId,
    generation: world.generation,
    adapterId: GRIDWORLD_ADAPTER_ID,
    gameId: GRIDWORLD_GAME_ID,
    environmentRevision: GRIDWORLD_ENVIRONMENT_REVISION,
  };
  const source = {
    kind: "direct_observation" as const,
    recordedAt: now,
    sourceId: GRIDWORLD_ADAPTER_ID,
  };
  const assertion = (
    observationId: string,
    subject: WorldSubjectRef,
    property: WorldPropertyKey,
    value: WorldPropertyValue
  ): WorldObservationInput => ({
    kind: "assertion",
    observationId,
    world: worldFacts,
    subject,
    property,
    origin: "observed",
    observedAt: now,
    assertedAt: now,
    recordedAt: now,
    source,
    evidenceRefs: [],
    value,
    sourceSequence: state.revision,
  });
  const agent: WorldSubjectRef = {
    kind: "entity",
    entityId: "agent",
    worldId: world.worldId,
    generation: world.generation,
  };
  const observations: WorldObservationInput[] = [
    assertion(
      `gridworld:${state.revision}:agent-position`,
      agent,
      { namespace: "gridworld", name: "position" },
      {
        type: "json",
        schemaId: "gridworld.position",
        value: { x: state.agent.x, y: state.agent.y },
      }
    ),
    assertion(
      `gridworld:${state.revision}:agent-inventory`,
      agent,
      { namespace: "gridworld", name: "inventory" },
      {
        type: "json",
        schemaId: "gridworld.inventory",
        value: { items: inventoryList(state.inventory) },
      }
    ),
  ];
  for (const [tokenId, position] of [...state.tokens.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    observations.push(
      assertion(
        `gridworld:${state.revision}:token:${tokenId}`,
        {
          kind: "object",
          objectId: tokenId,
          worldId: world.worldId,
          generation: world.generation,
        },
        { namespace: "gridworld", name: "item" },
        {
          type: "json",
          schemaId: "gridworld.item",
          value: { kind: "item.token", x: position.x, y: position.y },
        }
      )
    );
  }
  return {
    world: worldFacts,
    observations,
    cursor: `revision:${state.revision}`,
  };
}

interface RawEvent {
  readonly type: "entity_entered" | "item_changed" | "trap_triggered";
  readonly summary: string;
  readonly payload: Record<string, unknown>;
}

interface GridworldLedgerEntry {
  readonly result: AdapterOperationResult;
  readonly progress: readonly AdapterOperationProgress[];
}

export class GridworldHost implements GameAdapterHost {
  private readonly state: GridworldState;
  private readonly world: AdapterHostInput["worldIdentity"];
  private readonly implementations: readonly BaseSkillImplementation[];
  readonly eventSource: {
    readonly source: GameEventSource;
    createNormalizer(sessionId: SessionId): GameEventNormalizer;
  };
  readonly spatialFacts: SpatialFactsPort;
  private readonly health: {
    state: AdapterHealth["state"];
    since: number;
    detail?: string;
  };
  private readonly ledger = new Map<string, GridworldLedgerEntry>();
  private readonly progressListeners = new Map<
    string,
    Set<(event: AdapterOperationProgress) => void>
  >();
  private readonly observationListeners = new Set<
    (batch: WorldObservationBatch) => void
  >();
  private readonly eventListeners = new Set<(raw: unknown) => void>();
  private readonly clock: () => number;
  private faults: GridworldFault | undefined;
  private readonly operationDelayMs: number;
  private eventSequence = 0;
  private nextTokenId = 1_000;
  private closed = false;

  constructor(input: AdapterHostInput, connection: GridworldConnection) {
    this.state = createState(connection);
    this.world = input.worldIdentity;
    this.implementations = input.baseImplementations.entries;
    this.clock = input.clock ?? Date.now;
    this.faults = connection.fault;
    this.operationDelayMs = connection.operationDelayMs ?? 0;
    this.health = {
      state: "ready",
      since: this.clock(),
    };
    const host = this;
    const source: GameEventSource = {
      id: GRIDWORLD_EVENT_SOURCE_ID,
      get capabilities() {
        return {
          sourceEpoch: host.state.sourceEpoch,
          supportsReplay: false,
        };
      },
      subscribe: async (listener) => {
        host.eventListeners.add(listener);
        return () => {
          host.eventListeners.delete(listener);
        };
      },
    };
    this.eventSource = {
      source,
      createNormalizer: (sessionId) => ({
        normalize: (raw) => this.normalizeEvent(sessionId, raw),
      }),
    };
    this.spatialFacts = createSectionedVoxelSpatialFactsPort({
      source: this.spatialSource(),
      sectionSize: 8,
    });
  }

  openLease(binding: ExecutionBindingRef): AdapterLease {
    if (this.closed) {
      this.reconnect();
    }
    const host = this;
    const gameAdapterPort: GameAdapterPort = {
      manifest: {
        adapterId: GRIDWORLD_ADAPTER_ID,
        gameId: GRIDWORLD_GAME_ID,
        gameVersion: GRIDWORLD_GAME_VERSION.value,
        extensionVersion: GRIDWORLD_RUNTIME_VERSION,
        capabilities: ["skill", "observation", "spatial", "event"],
        eventTypes: ["entity_entered", "item_changed", "trap_triggered"],
      },
      getResourceProviders: () => [],
      getInitialContext: async () => ({
        summary:
          "A bounded grid. Observation facts report positions and inventory; there is no game clock, so time-dependent mechanics are unsupported. No goal or task is supplied.",
        capabilities: ["skill", "observation", "spatial", "event"],
        gameVersion: GRIDWORLD_GAME_VERSION.value,
      }),
      async shutdown() {
        return undefined;
      },
    };
    const skillAdapterPort: SkillAdapterPort = {
      binding: { ...binding },
      async getEnvironment() {
        return {
          adapterId: GRIDWORLD_ADAPTER_ID,
          gameId: GRIDWORLD_GAME_ID,
          gameVersion: GRIDWORLD_GAME_VERSION,
          environmentRevision: GRIDWORLD_ENVIRONMENT_REVISION,
          capabilities: ["skill", "observation", "spatial", "event"],
        };
      },
      async getBaseImplementation(identity) {
        const entry = host.implementations.find((candidate) =>
          sameIdentity(candidate.identity, identity)
        );
        if (entry === undefined) {
          return null;
        }
        return {
          identity: entry.identity,
          invoke: (request) =>
            host.invoke(
              request.operationId,
              entry.identity,
              request.inputs,
              request.signal
            ),
        };
      },
      async getOperationStatus(operationId) {
        const entry = host.ledger.get(operationId);
        return entry === undefined
          ? { status: "unknown", reason: "operation was not recorded" }
          : { status: "known", result: entry.result };
      },
      subscribeOperationProgress(operationId, listener) {
        let listeners = host.progressListeners.get(operationId);
        if (listeners === undefined) {
          listeners = new Set();
          host.progressListeners.set(operationId, listeners);
        }
        listeners.add(listener);
        let settled = false;
        return () => {
          if (settled) {
            return;
          }
          settled = true;
          listeners?.delete(listener);
          if (listeners?.size === 0) {
            host.progressListeners.delete(operationId);
          }
        };
      },
      async readOperationProgress(request) {
        return host.readProgress(request);
      },
      async reserveEffect() {
        return {
          kind: "unsupported",
          reason: "gridworld base skills declare no effects",
        };
      },
      async settleEffect() {
        return undefined;
      },
    };
    return { gameAdapterPort, skillAdapterPort };
  }

  subscribeObservations(listener: (batch: WorldObservationBatch) => void) {
    this.observationListeners.add(listener);
    listener(observationBatch(this.state, this.world, this.clock()));
    return () => {
      this.observationListeners.delete(listener);
    };
  }

  async readEnvironmentIdentity(): Promise<AdapterEnvironmentFacts> {
    return {
      world: { ...this.world },
      adapterId: GRIDWORLD_ADAPTER_ID,
      gameId: GRIDWORLD_GAME_ID,
      gameVersion: GRIDWORLD_GAME_VERSION.value,
      environmentRevision: GRIDWORLD_ENVIRONMENT_REVISION,
      sourceEpoch: this.state.sourceEpoch,
    };
  }

  readHealth(): AdapterHealth {
    return { ...this.health };
  }

  reconnect(): void {
    this.closed = false;
    this.state.sourceEpoch = `${this.state.sourceEpoch}+reconnect`;
    this.health.state = "ready";
    this.health.since = this.clock();
  }

  injectFault(fault: GridworldFault): void {
    this.faults = fault;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.health.state = "disconnected";
    this.health.since = this.clock();
    this.observationListeners.clear();
    this.progressListeners.clear();
  }

  private takeFault(): GridworldFault | undefined {
    const fault = this.faults;
    this.faults = undefined;
    return fault;
  }

  async readProgress(request: {
    readonly operationId: string;
    readonly afterSequence?: number;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<AdapterOperationProgressReplay> {
    const entry = this.ledger.get(request.operationId);
    if (entry === undefined) {
      return {
        kind: "unknown_operation",
        operationId: request.operationId,
        reason: "operation was not recorded",
      };
    }
    if (request.afterSequence !== undefined && request.cursor !== undefined) {
      return {
        kind: "invalid_request",
        operationId: request.operationId,
        reason: "use afterSequence or cursor, not both",
      };
    }
    let after = request.afterSequence ?? 0;
    if (request.cursor !== undefined) {
      const match = /^seq:(\d+)$/.exec(request.cursor);
      if (match === null) {
        return {
          kind: "invalid_cursor",
          operationId: request.operationId,
          reason: "cursor must be seq:<number>",
        };
      }
      after = Number(match[1]);
    }
    const limit = Math.min(Math.max(request.limit ?? 16, 1), 64);
    const retained = entry.progress;
    const firstRetainedSequence =
      retained.length === 0 ? null : retained[0]!.sequence;
    const events = retained
      .filter((event) => event.sequence > after)
      .slice(0, limit);
    const latestSequence =
      retained.length === 0
        ? 0
        : retained[retained.length - 1]!.sequence;
    const hasMore =
      events.length > 0 && events[events.length - 1]!.sequence < latestSequence;
    return {
      kind: "page",
      page: {
        operationId: request.operationId,
        environmentRevision: GRIDWORLD_ENVIRONMENT_REVISION,
        latestSequence,
        firstRetainedSequence,
        events,
        retentionGap:
          firstRetainedSequence !== null && after < firstRetainedSequence - 1,
        hasMore,
        nextCursor: hasMore
          ? `seq:${events[events.length - 1]!.sequence}`
          : null,
      },
    };
  }

  async invoke(
    operationId: string,
    identity: BaseImplementationIdentity,
    inputs: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined
  ): Promise<AdapterOperationResult> {
    if (this.operationDelayMs > 0 && signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, this.operationDelayMs);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    const now = this.clock();
    const base = (
      status: AdapterOperationStatus,
      summary: string,
      extras: {
        output?: unknown;
        error?: { code: string; message: string };
      } = {}
    ): AdapterOperationResult => ({
      operationId,
      status,
      summary,
      observedAt: now,
      evidence: [
        {
          ref: `gridworld:operation:${operationId}`,
          kind: "operation",
          observedAt: now,
        },
      ],
      consumedEffects: [],
      effectsKnown: true,
      ...(extras.output === undefined ? {} : { output: extras.output }),
      ...(extras.error === undefined ? {} : { error: extras.error }),
    });
    const progress = (
      stage: string,
      fraction: number,
      summary: string
    ): AdapterOperationProgress => ({
      operationId,
      sequence: 0,
      eventId: "",
      occurredAt: now,
      environmentRevision: GRIDWORLD_ENVIRONMENT_REVISION,
      stage,
      fraction,
      summary,
    });
    if (this.closed) {
      const result = base("failed", "the host is shut down", {
        error: { code: "host_shutdown", message: "the host is shut down" },
      });
      this.ledger.set(operationId, { result, progress: [] });
      return result;
    }
    if (this.health.state !== "ready") {
      const result = base("failed", "the connection is not available", {
        error: {
          code: "connection_unavailable",
          message: `connection is ${this.health.state}`,
        },
      });
      this.ledger.set(operationId, { result, progress: [] });
      return result;
    }
    if (signal?.aborted === true) {
      const result = base("cancelled", "operation was cancelled before dispatch", {
        error: { code: "cancelled", message: "operation was cancelled" },
      });
      this.ledger.set(operationId, { result, progress: [] });
      return result;
    }
    const kind =
      identity.bindingKey === GRIDWORLD_BASE_BINDINGS.move
        ? "move"
        : identity.bindingKey === GRIDWORLD_BASE_BINDINGS.pick
          ? "pick"
          : identity.bindingKey === GRIDWORLD_BASE_BINDINGS.drop
            ? "drop"
            : undefined;
    if (kind === undefined) {
      const result = base("failed", "unknown base implementation", {
        error: { code: "unknown_implementation", message: "unknown implementation" },
      });
      this.ledger.set(operationId, { result, progress: [] });
      return result;
    }
    const fault = this.takeFault();
    if (fault === "failed" || fault === "timeout") {
      const code = fault === "timeout" ? "operation_timeout" : "injected_failure";
      const result = base("failed", `injected ${fault}`, {
        error: { code, message: `injected ${fault}` },
      });
      this.ledger.set(operationId, { result, progress: [] });
      return result;
    }

    let result: AdapterOperationResult;
    if (kind === "move") {
      const target = inputs.target;
      if (typeof target !== "string" || DIRECTIONS[target] === undefined) {
        result = base("rejected", "target must be north, south, east or west", {
          error: { code: "invalid_target", message: "unsupported direction" },
        });
      } else {
        const [dx, dy] = DIRECTIONS[target]!;
        const x = this.state.agent.x + dx;
        const y = this.state.agent.y + dy;
        if (
          x < 0 ||
          y < 0 ||
          x >= this.state.width ||
          y >= this.state.height ||
          this.state.solid.has(cellKey(x, y))
        ) {
          result = base("rejected", "the target cell is blocked", {
            error: { code: "blocked", message: "the target cell is blocked" },
          });
        } else {
          this.state.agent = { x, y };
          this.state.revision += 1;
          this.emit({
            type: "entity_entered",
            summary: `agent entered cell ${x},${y}`,
            payload: { entityId: "agent", x, y, direction: target },
          });
          if (this.state.traps.has(cellKey(x, y))) {
            this.emit({
              type: "trap_triggered",
              summary: `agent triggered a trap at ${x},${y}`,
              payload: {
                cell: { x, y },
                cause: "trap_cell",
                damage: 1,
              },
            });
          }
          this.publishObservations();
          result = base("completed", `moved ${target}`, {
            output: { result: `moved:${target}` },
          });
        }
      }
    } else if (inputs.item !== GRIDWORLD_ITEM) {
      result = base("rejected", "the requested item is not present here", {
        error: { code: "invalid_item", message: "unsupported item identity" },
      });
    } else if (kind === "pick") {
      const token = [...this.state.tokens.entries()].find(
        ([, position]) =>
          position.x === this.state.agent.x && position.y === this.state.agent.y
      );
      if (token === undefined) {
        result = base("rejected", "no item is present at this cell", {
          error: { code: "no_item", message: "no item is present" },
        });
      } else {
        this.state.tokens.delete(token[0]);
        this.state.inventory[GRIDWORLD_ITEM] =
          (this.state.inventory[GRIDWORLD_ITEM] ?? 0) + 1;
        this.state.revision += 1;
        this.emit({
          type: "item_changed",
          summary: `picked ${GRIDWORLD_ITEM}`,
          payload: {
            item: GRIDWORLD_ITEM,
            count: this.state.inventory[GRIDWORLD_ITEM],
          },
        });
        this.publishObservations();
        result = base("completed", `picked one ${GRIDWORLD_ITEM}`, {
          output: {
            item: GRIDWORLD_ITEM,
            count: this.state.inventory[GRIDWORLD_ITEM],
          },
        });
      }
    } else {
      const count = this.state.inventory[GRIDWORLD_ITEM] ?? 0;
      if (count === 0) {
        result = base("rejected", `no ${GRIDWORLD_ITEM} is held`, {
          error: { code: "no_item", message: "no item is held" },
        });
      } else {
        const tokenId = `token-${this.nextTokenId}`;
        this.nextTokenId += 1;
        this.state.tokens.set(tokenId, { ...this.state.agent });
        const next = count - 1;
        if (next === 0) {
          delete this.state.inventory[GRIDWORLD_ITEM];
        } else {
          this.state.inventory[GRIDWORLD_ITEM] = next;
        }
        this.state.revision += 1;
        this.emit({
          type: "item_changed",
          summary: `dropped ${GRIDWORLD_ITEM}`,
          payload: { item: GRIDWORLD_ITEM, count: next },
        });
        this.publishObservations();
        result = base("completed", `dropped one ${GRIDWORLD_ITEM}`, {
          output: { item: GRIDWORLD_ITEM, count: next },
        });
      }
    }

    if (fault === "disconnect") {
      this.health.state = "disconnected";
      this.health.since = now;
    }
    if (
      (fault === "unknown" || fault === "disconnect") &&
      result.status === "completed"
    ) {
      const detail =
        fault === "disconnect"
          ? "the connection ended before the outcome was confirmed"
          : "the outcome could not be confirmed";
      // An unconfirmed boundary must not keep the completed claim: the output
      // is no longer trustworthy and the effect boundary is unknown.
      result = {
        operationId: result.operationId,
        status: "unknown",
        summary: `${result.summary}; ${detail}`,
        observedAt: result.observedAt,
        evidence: result.evidence,
        consumedEffects: result.consumedEffects,
        effectsKnown: false,
        error: {
          code: "outcome_unconfirmed",
          message: "the effect boundary was not confirmed",
        },
      };
    }

    const events: AdapterOperationProgress[] = [
      {
        ...progress("admitted", 0, "operation admitted"),
        sequence: 1,
        eventId: `${operationId}:1`,
      },
      {
        ...progress("applied", 1, "operation applied"),
        sequence: 2,
        eventId: `${operationId}:2`,
      },
    ];
    this.ledger.set(operationId, { result, progress: events });
    const listeners = this.progressListeners.get(operationId);
    if (listeners !== undefined) {
      for (const event of events) {
        for (const listener of listeners) {
          listener(event);
        }
      }
    }
    return result;
  }

  private emit(raw: RawEvent): void {
    this.eventSequence += 1;
    for (const listener of this.eventListeners) {
      listener({
        ...raw,
        sequence: this.eventSequence,
        sourceEpoch: this.state.sourceEpoch,
      });
    }
  }

  private publishObservations(): void {
    const batch = observationBatch(this.state, this.world, this.clock());
    for (const listener of this.observationListeners) {
      listener(batch);
    }
  }

  private normalizeEvent(
    sessionId: SessionId,
    raw: unknown
  ): GameSignal | GameSignal[] | null {
    if (typeof raw !== "object" || raw === null) {
      return null;
    }
    const event = raw as {
      readonly type?: unknown;
      readonly summary?: unknown;
      readonly payload?: unknown;
      readonly sequence?: unknown;
      readonly sourceEpoch?: unknown;
    };
    if (
      (event.type !== "entity_entered" &&
        event.type !== "item_changed" &&
        event.type !== "trap_triggered") ||
      typeof event.summary !== "string"
    ) {
      return null;
    }
    const sequence =
      typeof event.sequence === "number" && Number.isSafeInteger(event.sequence)
        ? event.sequence
        : undefined;
    return {
      id: `${GRIDWORLD_EVENT_SOURCE_ID}:${sequence ?? 0}`,
      sessionId,
      gameId: GRIDWORLD_GAME_ID,
      source: GRIDWORLD_EVENT_SOURCE_ID,
      category: "world",
      type: event.type,
      urgency: "normal",
      summary: event.summary,
      timestamp: this.clock(),
      payload: event.payload ?? null,
      ...(typeof event.sourceEpoch === "string"
        ? { sourceEpoch: event.sourceEpoch }
        : {}),
      ...(sequence === undefined ? {} : { sourceEventId: String(sequence), sequence }),
    };
  }

  private spatialSource(): SectionedVoxelSource {
    const host = this;
    const version = () => `r${this.state.revision}`;
    return {
      providerId: "gridworld.spatial",
      get sourceEpoch() {
        return host.state.sourceEpoch;
      },
      worldId: this.world.worldId,
      generation: this.world.generation,
      worldKey: this.world.worldKey,
      sourceId: GRIDWORLD_EVENT_SOURCE_ID,
      describeSpace(_spaceId: string) {
        return {
          frame: {
            kind: "metric-3d",
            axes: [
              { name: "x", unit: "cell", direction: "+x" },
              { name: "y", unit: "cell", direction: "+y" },
              { name: "z", unit: "cell", direction: "+z" },
            ],
            unit: "cell",
            revision: "grid-1",
          },
          maxSectionWindow: 4,
          limitations: ["one vertical layer; unobserved cells are not reported"],
        };
      },
      async acquireWindow(input): Promise<SectionedVoxelLease> {
        const sections: SectionedVoxelSection[] = input.keys
          .filter((key) => key.cx === 0 && key.cz === 0 && key.sy === 0)
          .map((key: SectionedVoxelKey) => ({
            key,
            version: version(),
            residency: "resident" as const,
            cells: cellsFor(host.state),
          }));
        const window: SectionedVoxelWindow = {
          sections,
          observedAt: host.clock(),
          recordedAt: host.clock(),
        };
        return {
          read: () => window,
          release: async () => undefined,
        };
      },
      async validateSections(input) {
        return input.keys.map((key) => ({
          key,
          version: version(),
          status:
            key.cx === 0 && key.cz === 0 && key.sy === 0
              ? ("unchanged" as const)
              : ("unavailable" as const),
        }));
      },
    };
  }
}

function cellsFor(state: GridworldState) {
  const cells = [];
  for (let z = 0; z < state.height; z += 1) {
    for (let x = 0; x < state.width; x += 1) {
      const solid = state.solid.has(cellKey(x, z));
      cells.push({
        x,
        y: 0,
        z,
        state: solid ? ("solid" as const) : ("empty" as const),
        material: solid ? "cell.solid" : "cell.open",
      });
    }
  }
  return cells;
}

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

export function createGridworldAdapterModule(): GameAdapterModule {
  return {
    descriptor: {
      moduleId: GRIDWORLD_MODULE_ID,
      runtimeVersion: GRIDWORLD_RUNTIME_VERSION,
      adapterId: GRIDWORLD_ADAPTER_ID,
      gameId: GRIDWORLD_GAME_ID,
    },
    packageRoot: new URL("../assets/", import.meta.url),
    capabilities: {
      supported: ["skill", "observation", "spatial", "event"],
      unsupported: ["clock"],
    },
    connectionSchema: {
      type: "object",
      properties: {
        seed: { type: "number" },
        tokenCount: { type: "number" },
        fault: {
          type: "string",
          enum: ["failed", "unknown", "timeout", "disconnect"],
        },
        operationDelayMs: {
          type: "integer",
          minimum: 0,
          maximum: 60_000,
        },
        traps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              x: { type: "integer", minimum: 0, maximum: 7 },
              y: { type: "integer", minimum: 0, maximum: 7 },
            },
            required: ["x", "y"],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    learningSignals: [
      {
        eventType: "trap_triggered",
        category: "setback",
        severity: "severe",
        factFields: ["cause", "damage"],
      },
    ],
    async createHost(input) {
      return new GridworldHost(input, readConnection(input.connection));
    },
  };
}

/**
 * Builds the trusted implementation catalog. Composition supplies the exact
 * L6 registration identity for each binding; the adapter never invents
 * registration ids, revisions, or versions. The entries declare identity
 * only: `GridworldHost.getBaseImplementation` replaces `invoke` with the
 * dispatch bound to the shared host state, so the placeholder never runs.
 */
export function createGridworldImplementations(
  identityFor: (bindingKey: string) => BaseImplementationIdentity
): readonly BaseSkillImplementation[] {
  return Object.values(GRIDWORLD_BASE_BINDINGS).map((bindingKey) => {
    const identity = identityFor(bindingKey);
    return {
      identity,
      async invoke(request) {
        throw new Error(
          "gridworld implementations are bound by the host; invoke the lease port"
        );
      },
    };
  });
}

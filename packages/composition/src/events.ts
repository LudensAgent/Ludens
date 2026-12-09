/**
 * Trusted per-Session event sources.
 *
 * The adapter's shared source object is borrowed and never replaced. The
 * composition wraps its normalizer so every signal carries the trusted
 * environment binding identity. A signal that claims a different binding is
 * reported and dropped rather than silently re-stamped.
 */

import { createHash } from "node:crypto";

import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type {
  AdapterEventSource,
  AdapterWorldIdentity,
} from "@ludensagent/composition/adapter-module";
import type {
  GameEventNormalizer,
  GameSignal,
} from "@ludensagent/core/events";
import type {
  MindRuntimeSessionEventContext,
  MindRuntimeSessionEventSource,
} from "@ludensagent/core/runtime";

export interface EnvironmentBindingInput {
  readonly packageId: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly world: AdapterWorldIdentity;
}

/**
 * Frozen L3-D formula:
 * "envbind:sha256:" + sha256(canonicalJson({
 *   format: "ludens.environment-binding", schemaVersion: 1,
 *   packageId, adapterId, gameId, worldKey, worldId, generation
 * }))
 */
export function deriveEnvironmentBindingId(
  input: EnvironmentBindingInput
): string {
  const canonical = canonicalizeJson({
    format: "ludens.environment-binding",
    schemaVersion: 1,
    packageId: input.packageId,
    adapterId: input.adapterId,
    gameId: input.gameId,
    worldKey: input.world.worldKey,
    worldId: input.world.worldId,
    generation: input.world.generation,
  });
  return `envbind:sha256:${createHash("sha256")
    .update(canonical, "utf8")
    .digest("hex")}`;
}

export interface StampedSourceOptions {
  readonly eventSource?: AdapterEventSource;
  readonly environmentBindingId: string;
  /** Reports a signal that claimed a different trusted binding. */
  readonly onBindingViolation?: (signal: GameSignal) => void;
  /**
   * Read-only observer of normalized, stamped signals. It never creates a
   * second ingress: P5 remains the only delivery path.
   */
  readonly onSignal?: (signal: GameSignal) => void;
}

export function stampedSourcesForSession(
  input: StampedSourceOptions
): (
  context: MindRuntimeSessionEventContext
) => readonly MindRuntimeSessionEventSource[] {
  const { eventSource, environmentBindingId } = input;
  const stampOne = (signal: GameSignal): GameSignal | undefined => {
    if (
      signal.environmentBindingId !== undefined &&
      signal.environmentBindingId !== environmentBindingId
    ) {
      input.onBindingViolation?.(signal);
      return undefined;
    }
    return { ...signal, environmentBindingId };
  };
  const stamp = (
    result: GameSignal | GameSignal[] | null
  ): GameSignal | GameSignal[] | null => {
    if (result === null) {
      return null;
    }
    if (!Array.isArray(result)) {
      const value = stampOne(result);
      if (value !== undefined) {
        input.onSignal?.(value);
        return value;
      }
      return null;
    }
    const stamped = result.flatMap((signal) => {
      const value = stampOne(signal);
      if (value === undefined) {
        return [];
      }
      input.onSignal?.(value);
      return [value];
    });
    return stamped;
  };
  return (context) => {
    if (eventSource === undefined) {
      return [];
    }
    const inner: GameEventNormalizer = eventSource.createNormalizer(
      context.sessionId
    );
    return [
      {
        source: eventSource.source,
        normalizer: {
          normalize(raw: unknown) {
            return stamp(inner.normalize(raw));
          },
        },
        environmentBindingId,
      },
    ];
  };
}

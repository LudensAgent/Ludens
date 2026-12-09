/**
 * Pure Hindsight MemoryProvider factory.
 *
 * Composes the contract-validating `createMemoryProvider` over
 * `createHindsightMemoryBackend` so all scope, exact-read, cancellation, and
 * input validation guarantees match the SQLite provider identically.
 */

import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory/contracts";
import { createMemoryProvider } from "@ludensagent/cognitive-resources/memory/sqlite/provider";
import {
  DEFAULT_HINDSIGHT_PROVIDER_ID,
  createHindsightMemoryBackend,
  type HindsightMemoryBackendOptions,
} from "@ludensagent/cognitive-resources/memory/hindsight/backend";

import { invalidInput } from "@ludensagent/cognitive-resources/memory/sqlite/shared";

export type HindsightMemoryProviderOptions = HindsightMemoryBackendOptions;

export function createHindsightMemoryProvider(
  options: HindsightMemoryProviderOptions,
): MemoryProvider {
  if (typeof options !== "object" || options === null) {
    throw invalidInput("options", "must be an object");
  }
  const providerId = options.providerId ?? DEFAULT_HINDSIGHT_PROVIDER_ID;
  const backend = createHindsightMemoryBackend({
    ...options,
    providerId,
  });
  return createMemoryProvider({ backend, providerId });
}

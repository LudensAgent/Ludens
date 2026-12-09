import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import type {
  ResourceProvider,
  ResourceQueryLimits,
} from "@ludensagent/core/extensions/types.ts";
import { TEST_ACCESS } from "./helpers.ts";

export const TEST_LIMITS: ResourceQueryLimits = {
  maxProviders: 4,
  maxConcurrent: 2,
  maxItems: 12,
  maxContentChars: 8_000,
  maxResponseBytes: 32_000,
  maxReadChars: 4_000,
  timeoutMs: 1_000,
};

export function resourceView(
  providers: readonly ResourceProvider[],
  generation = 1
): ResourceView {
  return {
    generation,
    providers,
    info: {
      generation,
      sessionId: TEST_ACCESS.sessionId,
      providerIds: providers.map((provider) => provider.id),
      toolNames: [],
      catalogRevision: String(generation),
    },
  };
}

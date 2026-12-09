import { ProviderError } from "@ludensagent/core/protocol/errors.ts";
import { isNonEmptyString } from "@ludensagent/core/protocol/guards.ts";
import type { ProviderId } from "@ludensagent/core/protocol/ids.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";

export interface ProviderRegistry {
  register(provider: ModelProvider): void;
  get(providerId: ProviderId): ModelProvider | undefined;
  require(providerId: ProviderId): ModelProvider;
  list(): ModelProvider[];
}

export function createProviderRegistry(): ProviderRegistry {
  const providers = new Map<ProviderId, ModelProvider>();

  return {
    register(provider) {
      if (!isNonEmptyString(provider.id)) {
        throw new ProviderError({
          code: "configuration",
          message: "Provider id must be a non-empty string",
        });
      }
      if (providers.has(provider.id)) {
        throw new ProviderError({
          code: "provider_already_registered",
          message: `Provider already registered: ${provider.id}`,
          providerId: provider.id,
        });
      }
      providers.set(provider.id, provider);
    },

    get(providerId) {
      return providers.get(providerId);
    },

    require(providerId) {
      const provider = providers.get(providerId);
      if (provider === undefined) {
        throw new ProviderError({
          code: "provider_not_found",
          message: `Provider not found: ${providerId}`,
          providerId,
        });
      }
      return provider;
    },

    list() {
      return [...providers.values()];
    },
  };
}

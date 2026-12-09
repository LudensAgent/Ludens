import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import {
  createOpenAiCompatibleProvider,
} from "@ludensagent/core/providers/openai-compatible-provider.ts";
import type {
  OpenAiCompatibleProviderOptions,
} from "@ludensagent/core/providers/openai-compatible-provider.ts";

export type DeepSeekProviderOptions = Omit<
  OpenAiCompatibleProviderOptions,
  "id" | "baseUrl" | "apiKey" | "reasoningDialect"
> & {
  apiKey: string;

  /** Default: https://api.deepseek.com */
  baseUrl?: string;
};

export function createDeepSeekProvider(
  options: DeepSeekProviderOptions
): ModelProvider {
  const { baseUrl, apiKey, defaultReasoning, ...rest } = options;

  return createOpenAiCompatibleProvider({
    ...rest,
    id: "deepseek",
    baseUrl: baseUrl ?? "https://api.deepseek.com",
    apiKey,
    reasoningDialect: "deepseek",
    defaultReasoning:
      defaultReasoning === undefined
        ? { enabled: false }
        : defaultReasoning,
  });
}

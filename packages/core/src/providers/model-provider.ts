import type { ProviderId } from "@ludensagent/core/protocol/ids.ts";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol/model.ts";

export interface ModelProvider {
  readonly id: ProviderId;

  /**
   * Wire features the provider is configured to send. A request without the
   * required metadata can still omit them; this is not a claim that the
   * endpoint honors the field.
   */
  readonly capabilities?: {
    readonly promptCacheKey?: boolean;
    readonly user?: boolean;
  };

  generate(
    request: ModelRequest,
    signal?: AbortSignal
  ): Promise<ModelResponse>;
}

import type { ProviderId } from "../protocol/ids.ts";
import type { ModelRequest, ModelResponse } from "../protocol/model.ts";

export interface ModelProvider {
  readonly id: ProviderId;

  generate(
    request: ModelRequest,
    signal?: AbortSignal
  ): Promise<ModelResponse>;
}

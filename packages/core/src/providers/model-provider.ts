import type { ProviderId } from "@ludens/core/protocol/ids.ts";
import type { ModelRequest, ModelResponse } from "@ludens/core/protocol/model.ts";

export interface ModelProvider {
  readonly id: ProviderId;

  generate(
    request: ModelRequest,
    signal?: AbortSignal
  ): Promise<ModelResponse>;
}

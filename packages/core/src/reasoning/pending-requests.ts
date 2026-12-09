import type { SessionId } from "@ludensagent/core/session/types.ts";
import type {
  PendingModeRequest,
  ReasoningRequestStore,
} from "@ludensagent/core/reasoning/types.ts";

function copyRequest(request: PendingModeRequest): PendingModeRequest {
  return { ...request };
}

/**
 * Default request store. It keeps only the newest request per session and
 * deliberately does not persist: the current mode remains durable in P1, while
 * an unconsumed request is short-lived state.
 */
export function createInMemoryReasoningRequestStore(): ReasoningRequestStore {
  const requests = new Map<SessionId, PendingModeRequest>();

  return {
    async put(request) {
      requests.set(request.sessionId, copyRequest(request));
    },

    async peek(sessionId) {
      const request = requests.get(sessionId);
      return request === undefined ? null : copyRequest(request);
    },

    async acknowledge(sessionId, requestId) {
      const request = requests.get(sessionId);
      if (request === undefined || request.id !== requestId) {
        return false;
      }
      requests.delete(sessionId);
      return true;
    },
  };
}

import type {
  ExternalExecutionId,
  MessageId,
  SessionId,
} from "@ludensagent/core/protocol/ids.ts";
import {
  isToolResultStatus,
  type ToolResultStatus,
} from "@ludensagent/core/protocol/message.ts";
import { EXECUTION_START_UNKNOWN_CODE } from "@ludensagent/core/execution/errors.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { ExecutionOrigin } from "@ludensagent/core/execution/types.ts";

export type ReceiptInspection =
  | { state: "pending" }
  | {
      state: "settled";
      receiptMessageId: MessageId;
      /** Status already reported to the Agent by the original Tool Result. */
      receiptStatus?: ToolResultStatus;
      /**
       * True when the original Tool Result already reported `executionStatus:
       * "unknown"` inline (e.g. an unconfirmed outcome returned inside the
       * synchronous wait window). Terminal notices still deliver later, while
       * a duplicate `important_event` carrying the same unknown outcome can be
       * settled without re-waking the Agent.
       */
      receiptUnknownOutcome?: boolean;
      externalExecutionId?: ExternalExecutionId;
    }
  | { state: "missing"; reason: string };

/**
 * Read-only admission barrier for execution notices.
 *
 * `settled` means the original Assistant tool batch is fully paired: every
 * ToolCall in that message has a persisted Tool Result, including a synthetic
 * unknown result written by P1. A terminal execution notice must not enter the
 * transcript while its batch is still pending.
 */
export interface ExecutionReceiptBarrier {
  inspect(origin: ExecutionOrigin): Promise<ReceiptInspection>;
  /**
   * Optional transcript lookup for runtime-notice observations already
   * persisted when another concurrent P5 processor consumed the notice.
   */
  findObservationMessageIds?(
    sessionId: SessionId,
    noticeId: string
  ): Promise<readonly MessageId[]>;
}

export function createExecutionReceiptBarrier(deps: {
  sessions: Pick<SessionManager, "getTranscript">;
}): ExecutionReceiptBarrier {
  return {
    async inspect(origin) {
      const transcript = await deps.sessions.getTranscript(origin.sessionId);
      const owner = transcript.find(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some(
            (call) => call.id === origin.toolCallId
          ) === true
      );
      if (owner === undefined) {
        return {
          state: "missing",
          reason: `tool call ${origin.toolCallId} has no assistant message`,
        };
      }
      if (
        owner.metadata?.runId !== origin.runId ||
        owner.metadata?.turnId !== origin.turnId
      ) {
        return {
          state: "missing",
          reason: `tool call ${origin.toolCallId} belongs to another run or turn`,
        };
      }

      const results = new Map(
        transcript
          .filter((message) => message.role === "tool")
          .map((message) => [message.toolCallId!, message])
      );
      // The owner was found through this batch, so toolCalls exists.
      const unpaired = owner.toolCalls!.filter(
        (call) => !results.has(call.id)
      );
      if (unpaired.length > 0) {
        return { state: "pending" };
      }

      const receipt = results.get(origin.toolCallId);
      const metadata = isRecord(receipt!.metadata)
        ? receipt!.metadata
        : {};
      const status = metadata.toolResultStatus;
      const uncertainStart =
        metadata.executionStatus === "unknown" ||
        metadata.errorCode === EXECUTION_START_UNKNOWN_CODE;
      const externalExecutionId = metadata.externalExecutionId;
      return {
        state: "settled",
        // Every call in the owner batch just passed the pairing check.
        receiptMessageId: receipt!.id,
        ...(isToolResultStatus(status) && !uncertainStart
          ? { receiptStatus: status }
          : {}),
        ...(metadata.executionStatus === "unknown"
          ? { receiptUnknownOutcome: true }
          : {}),
        ...(isNonEmptyString(externalExecutionId)
          ? { externalExecutionId }
          : {}),
      };
    },
    async findObservationMessageIds(sessionId, noticeId) {
      const transcript = await deps.sessions.getTranscript(sessionId);
      return transcript
        .filter(
          (message) =>
            message.role === "user" &&
            message.metadata?.source === "event" &&
            message.metadata?.kind === "runtime_notice" &&
            message.metadata?.contextRefs?.includes(noticeId) === true
        )
        .map((message) => message.id);
    },
  };
}

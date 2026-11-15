import type { EventManager } from "../../packages/core/src/events/event-manager.ts";
import { createExecutionNoticeBridge } from "../../packages/core/src/execution/notice-bridge.ts";
import { createExecutionReceiptBarrier } from "../../packages/core/src/execution/receipt-barrier.ts";
import { createInMemoryExecutionJournal } from "../../packages/core/src/execution/journal.ts";
import { createExecutionRuntime } from "../../packages/core/src/execution/runtime.ts";
import type {
  ExecutionOriginValidator,
  ExecutionRuntime,
  ExternalExecutionRequest,
} from "../../packages/core/src/execution/types.ts";
import type { SessionId } from "../../packages/core/src/protocol/ids.ts";
import type { SessionManager } from "../../packages/core/src/session/session-manager.ts";
import {
  createInMemoryResearchArtifactStore,
  type ResearchArtifactStore,
} from "../../packages/core/src/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  type ResearchWorkSpec,
  type SubagentExecutionPort,
} from "../../packages/core/src/subagents/execution-port.ts";
import {
  SubagentError,
  type IsolatedResearchRunner,
} from "../../packages/core/src/subagents/types.ts";
import type { SharedAdmissionWindow } from "../../packages/core/src/subagents/types.ts";
import { createResearchTools } from "../../packages/core/src/subagents/tools.ts";
import type { RegisteredTool } from "../../packages/core/src/tools/types.ts";
import { observeSessionReady } from "../../packages/core/src/hooks/wrappers.ts";
import type { MindSession } from "../../packages/core/src/session/types.ts";
import type { HookManager } from "../../packages/core/src/hooks/types.ts";

export interface ResearchRuntimeCompositionOptions {
  sessions: SessionManager;
  events: Pick<EventManager, "publish" | "process" | "evaluate" | "wakeup">;
  runner: IsolatedResearchRunner;
  resolveWork: (
    request: ExternalExecutionRequest
  ) => ResearchWorkSpec | Promise<ResearchWorkSpec>;
  originValidator: ExecutionOriginValidator;
  clock?: () => number;
  generateId?: (prefix: string) => string;
  generateEpoch?: () => string;
  generateExecutionId?: () => string;
  /** Optional shared admission window: child research holds a read lease. */
  admission?: SharedAdmissionWindow;

  /** Optional observation manager for the session-ready seam. */
  hooks?: HookManager;
}

export interface ResearchRuntimeComposition {
  artifacts: ResearchArtifactStore;
  port: SubagentExecutionPort;
  runtime: ExecutionRuntime;
  tools: RegisteredTool[];
  deliverPending(sessionId: SessionId): Promise<number>;
  reportSessionReady(
    session: Pick<MindSession, "id" | "worldSessionId" | "gameAdapterId">,
    restored: boolean
  ): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/**
 * Reference composition for a single-process research runtime: fixed compute
 * binding, real P6 runtime/Journal, private artifact store, main-Agent tools,
 * and P5 notice delivery. It is an application wiring example, not a second
 * workflow engine.
 */
export function createResearchRuntimeComposition(
  options: ResearchRuntimeCompositionOptions
): ResearchRuntimeComposition {
  const clock = options.clock ?? (() => Date.now());
  const admission = options.admission;
  const artifacts = createInMemoryResearchArtifactStore();
  const journal = createInMemoryExecutionJournal();
  const port = createSubagentExecutionPort({
    runner: options.runner,
    artifacts,
    resolveWork: async (request) => {
      const spec = await options.resolveWork(request);
      if (admission === undefined) {
        return spec;
      }
      const acquired = admission.acquireReadLease({
        ownerSessionId: request.sessionId,
        kind: "subagent",
      });
      if (acquired.kind !== "acquired") {
        let cleanup = "";
        try {
          await spec.resources.release();
        } catch (error) {
          cleanup = `; resource release failed: ${errorMessage(error)}`;
        }
        throw new SubagentError(
          "admission_busy",
          `research admission is blocked: ${acquired.blockers
            .map((blocker) => blocker.reason)
            .join("; ")}${cleanup}`
        );
      }
      const release = spec.resources.release.bind(spec.resources);
      return {
        ...spec,
        resources: {
          ...spec.resources,
          async release() {
            try {
              await release();
            } finally {
              admission.releaseReadLease(acquired.lease);
            }
          },
        },
      };
    },
    clock,
    ...(options.generateId === undefined
      ? {}
      : { generateId: options.generateId }),
    ...(options.generateEpoch === undefined
      ? {}
      : { generateEpoch: options.generateEpoch }),
  });
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: options.originValidator,
    sessions: options.sessions,
    clock,
    ...(options.generateExecutionId === undefined
      ? {}
      : { generateExecutionId: options.generateExecutionId }),
  });
  const tools = createResearchTools({ runtime, artifacts });
  const bridge = createExecutionNoticeBridge({
    journal,
    barrier: createExecutionReceiptBarrier({
      sessions: options.sessions,
    }),
    events: options.events,
    context: async (sessionId, now) => {
      const session = await options.sessions.get(sessionId);
      return {
        sessionId,
        now,
        sessionStatus: session?.status ?? "closed",
      };
    },
    eventForNotice: async (notice) => {
      const record = await artifacts.get(notice.executionId);
      const artifact = record?.artifact;
      const report = artifact?.report;
      const parts = [
        `Research ${record?.status ?? notice.type}`,
        ...(artifact === undefined
          ? []
          : [`completeness=${artifact.completeness}`]),
        ...(report === undefined
          ? []
          : [
              `summary: ${report.summary}`,
              ...(report.conclusions.length === 0
                ? []
                : [
                    `conclusions: ${report.conclusions
                      .map(
                        (conclusion) =>
                          `[${conclusion.kind}] ${conclusion.statement}`
                      )
                      .join("; ")}`,
                  ]),
              ...(report.limitations.length === 0
                ? []
                : [`limitations: ${report.limitations.join("; ")}`]),
            ]),
        ...(artifact === undefined || artifact.evidence.length === 0
          ? []
          : [
              `evidence: ${artifact.evidence
                .map((receipt) => receipt.id)
                .join(", ")}`,
            ]),
        ...(notice.resultRefs.length === 0
          ? []
          : [`result: ${notice.resultRefs.join(", ")}`]),
      ];
      const summary = parts.join(" | ");
      return {
        id: notice.id,
        sessionId: notice.origin.sessionId,
        source: "research",
        category: "research",
        type: `research_${notice.type}`,
        urgency: "normal",
        summary:
          summary.length <= 1_500
            ? summary
            : `${summary.slice(0, 1_497)}...`,
        payload: {
          executionId: notice.executionId,
          status: record?.status ?? notice.type,
          ...(artifact === undefined
            ? {}
            : {
                completeness: artifact.completeness,
                truncated: artifact.truncated,
                evidenceIds: artifact.evidence.map((receipt) => receipt.id),
              }),
          resultRefs: [...notice.resultRefs],
        },
        createdAt: notice.occurredAt,
        evidence: { source: "direct_observation" },
        handlingHint: "fast_wakeup",
      };
    },
    clock,
  });

  const deliverPending = async (sessionId: SessionId): Promise<number> => {
    let cursor: string | undefined;
    let delivered = 0;
    do {
      const page = await journal.listPending({
        sessionId,
        limit: 50,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const record of page.records) {
        for (const entry of record.notifications) {
          if (entry.stage === "settled") {
            continue;
          }
          const result = await bridge.deliver(entry.notice);
          if (result.stage === "observed") {
            delivered += 1;
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return delivered;
  };

  return {
    artifacts,
    port,
    runtime,
    tools,
    deliverPending,
    reportSessionReady(session, restored) {
      observeSessionReady(
        {
          session: {
            id: session.id,
            worldSessionId: session.worldSessionId,
            ...(session.gameAdapterId === undefined
              ? {}
              : { gameAdapterId: session.gameAdapterId }),
          },
          restored,
        },
        {
          clock,
          ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
        }
      );
    },
  };
}

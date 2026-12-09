import {
  isNonEmptyString,
  isPlainObject,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type { ToolCall, ToolResult } from "@ludensagent/core/protocol/message.ts";
import type { ToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolArgumentIssue,
  ToolCallContext,
  ToolContext,
} from "@ludensagent/core/tools/types.ts";
import type { EvidenceLedger } from "@ludensagent/core/subagents/evidence.ts";
import type {
  ResearchBudget,
  ResearchConclusionInput,
  ResearchReportInput,
} from "@ludensagent/core/subagents/types.ts";

export const REPORT_TOOL_NAME = "subagent__report";

const MAX_SUMMARY_CHARS = 4_000;
const MAX_STATEMENT_CHARS = 1_000;
const MAX_LIMITATION_CHARS = 1_000;
const MAX_CONCLUSIONS = 32;
const MAX_LIMITATIONS = 16;
const MAX_EVIDENCE_PER_CONCLUSION = 8;

export const REPORT_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string", maxLength: MAX_SUMMARY_CHARS },
    conclusions: {
      type: "array",
      maxItems: MAX_CONCLUSIONS,
      items: {
        type: "object",
        properties: {
          statement: { type: "string", maxLength: MAX_STATEMENT_CHARS },
          kind: {
            type: "string",
            enum: ["supported", "inference", "insufficient_evidence"],
          },
          evidenceIds: {
            type: "array",
            items: { type: "string", maxLength: 256 },
            maxItems: MAX_EVIDENCE_PER_CONCLUSION,
          },
        },
        required: ["statement", "kind", "evidenceIds"],
        additionalProperties: false,
      },
    },
    limitations: {
      type: "array",
      maxItems: MAX_LIMITATIONS,
      items: { type: "string", maxLength: MAX_LIMITATION_CHARS },
    },
  },
  required: ["summary", "conclusions", "limitations"],
  additionalProperties: false,
};

export interface ReportToolState {
  report?: ResearchReportInput;
  submitted: boolean;
}

function issue(path: string, message: string): ToolArgumentIssue {
  return { path, message };
}

export function validateReportArguments(
  args: Record<string, unknown>,
  ledger: EvidenceLedger,
  budget: ResearchBudget
): ToolArgumentIssue[] {
  const issues: ToolArgumentIssue[] = [];
  if (!isNonEmptyString(args.summary)) {
    issues.push(issue("summary", "summary must be a non-empty string"));
  } else if (args.summary.length > MAX_SUMMARY_CHARS) {
    issues.push(issue("summary", "summary is too long"));
  }
  if (!Array.isArray(args.conclusions)) {
    issues.push(issue("conclusions", "conclusions must be an array"));
  } else {
    if (args.conclusions.length > MAX_CONCLUSIONS) {
      issues.push(issue("conclusions", "too many conclusions"));
    }
    args.conclusions.forEach((raw, index) => {
      const path = `conclusions[${index}]`;
      if (!isPlainObject(raw)) {
        issues.push(issue(path, "conclusion must be an object"));
        return;
      }
      if (
        !isNonEmptyString(raw.statement) ||
        raw.statement.length > MAX_STATEMENT_CHARS
      ) {
        issues.push(issue(`${path}.statement`, "invalid statement"));
      }
      if (
        raw.kind !== "supported" &&
        raw.kind !== "inference" &&
        raw.kind !== "insufficient_evidence"
      ) {
        issues.push(issue(`${path}.kind`, "invalid conclusion kind"));
      }
      if (!isStringArray(raw.evidenceIds)) {
        issues.push(issue(`${path}.evidenceIds`, "evidenceIds must be strings"));
        return;
      }
      if (raw.evidenceIds.length > MAX_EVIDENCE_PER_CONCLUSION) {
        issues.push(issue(`${path}.evidenceIds`, "too many evidence ids"));
      }
      const seen = new Set<string>();
      for (const id of raw.evidenceIds) {
        if (seen.has(id)) {
          issues.push(issue(`${path}.evidenceIds`, `duplicate evidence id ${id}`));
        }
        seen.add(id);
        if (ledger.get(id) === undefined) {
          issues.push(issue(`${path}.evidenceIds`, `unknown evidence id ${id}`));
        }
      }
      if (raw.kind === "supported" && raw.evidenceIds.length === 0) {
        issues.push(
          issue(`${path}.evidenceIds`, "supported conclusions need evidence")
        );
      }
    });
  }
  if (!isStringArray(args.limitations)) {
    issues.push(issue("limitations", "limitations must be strings"));
  } else {
    if (args.limitations.length > MAX_LIMITATIONS) {
      issues.push(issue("limitations", "too many limitations"));
    }
    if (args.limitations.some((item) => item.length > MAX_LIMITATION_CHARS)) {
      issues.push(issue("limitations", "limitation is too long"));
    }
  }
  if (issues.length === 0) {
    const bytes = Buffer.byteLength(JSON.stringify(args));
    if (bytes > budget.maxResultBytes) {
      issues.push(
        issue("summary", "report exceeds the result byte budget")
      );
    }
  }
  return issues;
}

function normalizeReport(args: Record<string, unknown>): ResearchReportInput {
  const conclusions = args.conclusions as Array<Record<string, unknown>>;
  return {
    summary: args.summary as string,
    conclusions: conclusions.map(
      (item): ResearchConclusionInput => ({
        statement: item.statement as string,
        kind: item.kind as ResearchConclusionInput["kind"],
        evidenceIds: [...(item.evidenceIds as string[])],
      })
    ),
    limitations: [...(args.limitations as string[])],
  };
}

/**
 * Private terminal tool for one child Run. A valid call stores an immutable
 * candidate; the Runner ends the Run only after the Agent Loop commits the
 * complete tool batch.
 */
export function createReportTool(options: {
  ledger: EvidenceLedger;
  budget: ResearchBudget;
  childSessionId: string;
  state: ReportToolState;
}): RegisteredTool {
  return {
    name: REPORT_TOOL_NAME,
    description:
      "Submit one structured research report with summary, conclusions (supported conclusions must cite evidence ids), and limitations.",
    parameters: REPORT_PARAMETERS,
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1",
    permissions: [],
    validateArguments: (args) =>
      validateReportArguments(args, options.ledger, options.budget),
    handler: async (args, context: ToolCallContext) => {
      if (context.sessionId !== options.childSessionId) {
        return {
          status: "failed",
          content: "Report tool is bound to another Session",
          metadata: { errorCode: "resource_access_denied" },
        };
      }
      if (options.state.submitted) {
        return {
          status: "failed",
          content: "A report has already been submitted",
          metadata: { errorCode: "report_already_submitted" },
        };
      }
      options.state.report = normalizeReport(args);
      options.state.submitted = true;
      return {
        status: "completed",
        content: "Report accepted.",
        metadata: {
          reportSubmitted: true,
          conclusionCount: options.state.report.conclusions.length,
          limitationCount: options.state.report.limitations.length,
        },
      };
    },
  };
}

function failedBatch(
  call: ToolCall,
  message: string
): ToolResult {
  return {
    callId: call.id,
    status: "failed",
    content: message,
    metadata: { errorCode: "report_must_be_alone" },
  };
}

/**
 * The report tool must be the only call in its batch. A mixed batch is
 * rejected for every call without executing any of them, so no side effect
 * can commit alongside the report.
 */
export function createReportBatchGuard(
  inner: ToolDispatcher
): ToolDispatcher {
  return {
    async dispatch(
      calls: ToolCall[],
      context: ToolContext,
      tools?: ToolRegistry
    ): Promise<ToolResult[]> {
      const reportCalls = calls.filter(
        (call) => call.name === REPORT_TOOL_NAME
      );
      if (reportCalls.length === 0) {
        return inner.dispatch(calls, context, tools);
      }
      if (calls.length !== 1) {
        return calls.map((call) =>
          failedBatch(
            call,
            "subagent__report must be the only call in its batch"
          )
        );
      }
      return inner.dispatch(calls, context, tools);
    },
  };
}

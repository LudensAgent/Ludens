/**
 * `skill__author` — game-agnostic asynchronous Skill authoring/merging Subagent.
 *
 * The Main Agent decides *when* and *what* derived Skill to author, revise,
 * merge, or review for retirement. Invoking `skill__author` starts an isolated
 * background worker and returns immediately (`status: "running"`) so the live
 * gameplay loop is never blocked by multi-turn Schema-1 IR authoring or static
 * validation retries.
 *
 * Security & autonomy boundaries:
 * - The isolated subagent has access ONLY to read-only Skill discovery
 *   (`capability__list`, `resource__read`), non-publishing `skill__manage`
 *   operations (`inspect`, `conflict`, `compare`, `derive`, `revise`,
 *   `validate`, `assess_publish`, `assess_retirement`), and its terminal
 *   `author__finish` report tool.
 * - It CANNOT execute game actions, publish Skills, record trials, retire
 *   releases, or mutate World/Workspace state.
 * - Authoritative `candidateRef` and `validationStatus` facts are captured
 *   directly from real `skill__manage` tool outputs, never fabricated from
 *   unverified model text.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";

import type { SkillRef } from "@ludens/capabilities/contracts";
import { encodeSkillDocumentId } from "@ludens/capabilities/discovery";
import {
  DEFAULT_RESOURCE_QUERY_LIMITS,
  type CapabilityPage,
  type CapabilityProvider,
  type ResourceCallContext,
  type ResourceQueryResult,
} from "@ludens/core/extensions";
import { isSkillDescriptorUnrunnable } from "@ludens/core/extensions/tool-projection.ts";
import {
  errorMessage,
  type MindMessage,
  type ModelCallId,
  type ReasoningRequest,
  type SessionId,
  type ToolDefinition,
} from "@ludens/core/protocol";
import type { ModelProvider } from "@ludens/core/providers";
import type { DerivedSkillCoverage } from "@ludens/core/skill-management/types.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools";

export const SKILL_AUTHOR_TOOL_NAME = "skill__author";

export const SKILL_AUTHOR_OPERATIONS = [
  "start",
  "status",
  "list",
  "cancel",
] as const;

export type SkillAuthorOperation = (typeof SKILL_AUTHOR_OPERATIONS)[number];

export const SKILL_AUTHOR_MODES = [
  "derive",
  "revise",
  "merge",
  "retire_review",
] as const;

export type SkillAuthorMode = (typeof SKILL_AUTHOR_MODES)[number];

export const SKILL_AUTHOR_JOB_STATUSES = [
  "running",
  "completed",
  "failed",
  "cancelled",
  "disconnected",
] as const;

export type SkillAuthorJobStatus = (typeof SKILL_AUTHOR_JOB_STATUSES)[number];

/** Subagent-permitted `skill__manage` operations (never publishes or executes). */
export const SKILL_AUTHOR_ALLOWED_MANAGE_OPS = new Set<string>([
  "inspect",
  "conflict",
  "compare",
  "derive",
  "revise",
  "validate",
  "assess_publish",
  "assess_retirement",
]);

export interface SkillAuthorJobRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly mode: SkillAuthorMode;
  readonly intent: string;
  readonly targetSkills: readonly string[];
  readonly desiredSkillId?: string;
  readonly status: SkillAuthorJobStatus;
  readonly stage: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly candidateRef?: SkillRef;
  readonly validationStatus?: string;
  readonly summary?: string;
  readonly artifactFormat?: "ludens.skill-ir" | "ludens.skill-js";
  readonly hasVerify?: boolean;
  readonly inputHint?: string;
  readonly requiredInputKeys?: readonly string[];
  readonly trialSuggestion?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly sourceRunId?: string;
}

export interface SkillAuthorJobStore {
  load(scopeKey: string): Promise<readonly SkillAuthorJobRecord[]>;
  save(
    scopeKey: string,
    jobs: readonly SkillAuthorJobRecord[],
  ): Promise<void>;
}

export interface SkillAuthorSubagentLimits {
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly maxDurationMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxStoredJobs?: number;
}

export interface SkillAuthorOpenCandidateSummary {
  readonly ref: SkillRef;
  readonly candidateRevision: number;
  readonly description: string;
  readonly signature?: string;
  readonly validationStatus?: string;
}

export interface SkillAuthorSubagentOptions {
  readonly model: ModelProvider;
  readonly modelName: string;
  readonly reasoning?: ReasoningRequest;
  readonly capabilityProvider: CapabilityProvider;
  readonly managementTool: RegisteredTool;
  readonly principalKey: string;
  readonly authoringGuideContent?: string;
  readonly allowedNamespaces?: readonly string[];
  /**
   * Optional read-only listing of currently open derived candidates in this
   * session so the subagent can reuse, revise, or merge existing candidates
   * instead of inventing duplicate skillIds under different category prefixes.
   */
  readonly listOpenCandidates?: () => Promise<
    readonly SkillAuthorOpenCandidateSummary[]
  >;
  /**
   * Resolves the input signature of an exact derived Skill for catalog
   * coverage and the required top-level keys for a candidate trial handoff.
   */
  readonly readCandidateSignature?: (
    ref: SkillRef,
  ) => Promise<
    | string
    | { readonly signature: string; readonly requiredInputKeys: readonly string[] }
    | undefined
  >;
  readonly store?: SkillAuthorJobStore;
  /**
   * Optional stable persistence key (e.g. sessionKey) shared across core
   * sessionId rotations. Defaults to each call's `sessionId`.
   */
  readonly storeScopeKey?: string;
  readonly onJobUpdated?: (record: SkillAuthorJobRecord) => void;
  readonly onJobCompleted?: (record: SkillAuthorJobRecord) => void;
  readonly limits?: SkillAuthorSubagentLimits;
  readonly clock?: () => number;
  readonly generateId?: () => string;
}

export interface SkillAuthorSubagentHandle {
  readonly tool: RegisteredTool & {
    /** Stored intent budget for composition tools that assemble a job brief. */
    readonly maxIntentChars?: number;
    /** Read-only session catalog for background triage. Outside the model's tool schema. */
    readonly listDerivedSkillCoverage?: (sessionId: SessionId, signal: AbortSignal) => Promise<readonly DerivedSkillCoverage[]>;
  };
  reconcileDisconnected(
    sessionId: string,
  ): Promise<readonly SkillAuthorJobRecord[]>;
  readJobs(sessionId: string): readonly SkillAuthorJobRecord[];
  dispose(): Promise<void>;
}

const DEFAULT_MAX_MODEL_CALLS = 20;
const DEFAULT_MAX_TOOL_CALLS = 44;
const DEFAULT_MAX_DURATION_MS = 360_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 12_288;
const DEFAULT_MAX_STORED_JOBS = 64;
const MAX_INTENT_CHARS = 6_000;
const MAX_CONSTRAINTS_CHARS = 4_000;
const MAX_TARGET_SKILLS = 16;
const MAX_TOOL_RESULT_CHARS = 16_000;
const MAX_CAPABILITY_DESCRIPTION_CHARS = 120;
const MAX_CAPABILITY_SIGNATURE_CHARS = 160;
const MAX_SUMMARY_CHARS = 1_600;
const MAX_INPUT_HINT_CHARS = 1_000;
const MAX_TRIAL_SUGGESTION_CHARS = 800;
const MAX_LIMITATIONS_CHARS = 1_000;
const MAX_TAIL_SUMMARY_CHARS = 120;
const MAX_LENGTH_RECOVERY_RETRIES = 2;
const RECENT_TAIL_WINDOW_MS = 2 * 60_000;
const AUTHOR_NOTIFICATION_GUIDANCE =
  'You are automatically notified on completion or failure. Do not poll skill__author(operation:"status") to check progress. Use status for details after a notice or to diagnose a specific issue.';
const UNTRIED_VALIDATED_TAIL_WINDOW_MS = 30 * 60_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSkillRefObject(value: unknown): value is SkillRef {
  return (
    isPlainRecord(value) &&
    typeof value.namespace === "string" &&
    value.namespace.length > 0 &&
    typeof value.skillId === "string" &&
    value.skillId.length > 0 &&
    typeof value.version === "string" &&
    value.version.length > 0 &&
    typeof value.contentHash === "string" &&
    value.contentHash.length > 0
  );
}

function boundedText(value: string, maxChars: number): string {
  return value.length <= maxChars
    ? value
    : `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

interface CompactCapabilityItem {
  readonly name: string;
  readonly documentId?: string;
  readonly kind: string;
  readonly availability?: string;
  readonly description?: string;
  readonly signature?: string;
}

/**
 * Project a capability list/search page into compact, valid JSON
 * within `maxChars` so the subagent never sees mid-JSON chopped text.
 */
function formatCapabilityListPage(
  page: CapabilityPage | ResourceQueryResult,
  maxChars: number = MAX_TOOL_RESULT_CHARS,
): string {
  const compactItems: CompactCapabilityItem[] =
    "items" in page
      ? page.items.map((item) => {
          const documentId =
            typeof item.documentRef?.documentId === "string" &&
            item.documentRef.documentId.length > 0
              ? item.documentRef.documentId
              : undefined;
          const description =
            typeof item.description === "string" &&
            item.description.trim().length > 0
              ? boundedText(
                  item.description.trim(),
                  MAX_CAPABILITY_DESCRIPTION_CHARS,
                )
              : undefined;
          const signature =
            typeof item.signature === "string" &&
            item.signature.trim().length > 0
              ? boundedText(
                  item.signature.trim(),
                  MAX_CAPABILITY_SIGNATURE_CHARS,
                )
              : undefined;
          return {
            name: item.name,
            ...(documentId === undefined ? {} : { documentId }),
            kind: item.kind,
            ...(item.availability !== "available"
              ? { availability: item.availability }
              : {}),
            ...(description === undefined ? {} : { description }),
            ...(signature === undefined ? {} : { signature }),
          };
        })
      : page.entries.map((entry) => {
          const documentId =
            typeof entry.sourceId === "string" && entry.sourceId.length > 0
              ? entry.sourceId
              : undefined;
          const description =
            typeof entry.content === "string" && entry.content.trim().length > 0
              ? boundedText(
                  entry.content.trim(),
                  MAX_CAPABILITY_DESCRIPTION_CHARS,
                )
              : undefined;
          const title =
            typeof entry.title === "string" && entry.title.trim().length > 0
              ? entry.title.trim()
              : entry.id;
          return {
            name: title,
            ...(documentId === undefined ? {} : { documentId }),
            kind: entry.type,
            ...(description === undefined ? {} : { description }),
          };
        });
  const nextCursor =
    typeof page.nextCursor === "string" && page.nextCursor.length > 0
      ? page.nextCursor
      : undefined;
  const providerTruncatedWithoutCursor =
    page.truncated === true && nextCursor === undefined;
  const serialize = (
    items: readonly CompactCapabilityItem[],
    locallyTruncated: boolean,
  ): string => {
    const truncated = locallyTruncated || providerTruncatedWithoutCursor;
    const emitCursor = !locallyTruncated && nextCursor !== undefined;
    return JSON.stringify({
      items,
      totalReturned: items.length,
      hasMore: emitCursor || truncated,
      ...(emitCursor ? { nextCursor } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  };

  const full = serialize(compactItems, false);
  if (full.length <= maxChars) {
    return full;
  }

  // Binary-search the largest item prefix that fits within maxChars so the
  // returned payload is always valid JSON rather than mid-string truncated.
  let low = 1;
  let high = compactItems.length - 1;
  let best = serialize([], true);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = serialize(compactItems.slice(0, mid), true);
    if (candidate.length <= maxChars) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** Read only contracts whose identifiers occur in the delegated request. */
async function prefetchContracts(
  provider: CapabilityProvider,
  job: SkillAuthorJobRecord,
  constraints: string | undefined,
  context: ResourceCallContext,
): Promise<string[]> {
  if (!provider.read) return [];
  const prose = [...job.targetSkills, job.intent, constraints, job.desiredSkillId].join(" ");
  const mentions = new Set([...job.targetSkills, ...(prose.match(/[\w-]+(?:[./@:#][\w-]+)*/g) ?? [])]);
  const matches = new Map<string, { name: string; priority: number }>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    context.signal.throwIfAborted();
    const request = { limit: 50, ...(cursor && { cursor }) };
    const page: CapabilityPage | ResourceQueryResult = provider.list
      ? await provider.list(request, context)
      : await provider.search({ ...request, query: "" }, context);
    const entries = "items" in page
      ? page.items.filter(item => item.kind === "skill").map(item => ({
          name: item.name, id: item.id, ref: item.skillRef, documentId: item.documentRef?.documentId,
        }))
      : page.entries.filter(entry => entry.type === "skill").map(entry => ({
          name: entry.title ?? entry.id, id: entry.id, ref: undefined, documentId: entry.sourceId,
        }));
    for (const { name, id, ref, documentId } of entries) {
      if (!documentId) continue;
      const qualified = ref && `${ref.namespace}/${ref.skillId}`;
      const versioned = ref && `${qualified}@${ref.version}`;
      const aliases = [name, id, documentId, ref?.skillId, qualified, versioned, ref && `${ref.skillId}@${ref.version}`,
        ref && `${versioned}#${ref.contentHash}`];
      if (aliases.some(alias => alias && mentions.has(alias))) {
        const target = job.targetSkills.findIndex(skill => aliases.includes(skill));
        matches.set(documentId, { name: versioned ?? name, priority: target < 0 ? Infinity : target });
      }
    }
    cursor = page.nextCursor;
  } while (cursor && pages < 4 && (matches.size < 5 || job.targetSkills.length > 0));
  const selected = [...matches].sort(([, left], [, right]) => left.priority - right.priority).slice(0, 5);
  const lineBudget = Math.floor(2900 / Math.max(1, selected.length));
  const lines = await Promise.all(selected.map(async ([documentId, { name }]) => {
    const ref = { providerId: provider.id, documentId };
    const [read, document] = await Promise.all([
      provider.read!({ ref: { ...ref, section: "inputContract" }, mode: "latest" }, context).catch(() => undefined),
      provider.read!({ ref, mode: "latest" }, context).catch(() => undefined),
    ]);
    if (!read?.entry.content) return;
    const line = `${name}: ${read.entry.content}`;
    // The Skill provider exposes output contract identity on the whole document.
    const output = document?.entry.metadata?.outputContract;
    const outputRef = isPlainRecord(output) && typeof output.id === "string" && typeof output.version === "string"
      ? `\noutputContract ref: ${output.id}@${output.version}` : "";
    if (!read.truncated && line.length <= lineBudget) {
      return line.length + outputRef.length <= lineBudget ? line + outputRef : line;
    }
    const lookup = documentId.length < lineBudget / 2 ? ` documentId=${documentId}` : "";
    const suffix = ` [partial; read inputContract${lookup}]`;
    return boundedText(line, lineBudget - suffix.length) + suffix;
  }));
  const contracts = lines.filter(line => line !== undefined);
  return contracts.length ? ["", "Pre-fetched authoritative input contracts", ...contracts] : [];
}

function failTool(code: string, message: string): ToolHandlerResult {
  return {
    status: "failed",
    content: JSON.stringify({ error: code, message }),
    metadata: { errorCode: code },
  };
}

function okTool(payload: unknown): ToolHandlerResult {
  return {
    status: "completed",
    content: JSON.stringify(payload),
    metadata: {},
  };
}

export function createMemorySkillAuthorJobStore(): SkillAuthorJobStore {
  const bySession = new Map<string, readonly SkillAuthorJobRecord[]>();
  return {
    async load(sessionId) {
      return bySession.get(sessionId) ?? [];
    },
    async save(sessionId, jobs) {
      bySession.set(sessionId, [...jobs]);
    },
  };
}

/**
 * Compact ephemeral tail projection for the Main Agent so it knows whether a
 * background Skill authoring subagent is active or recently finished without
 * breaking prompt caches. Returns undefined when idle.
 */
export function formatSkillAuthorJobsTail(
  jobs: readonly SkillAuthorJobRecord[],
  now: number,
): string | undefined {
  const relevant = jobs.filter((job) => {
    if (job.status === "running") return true;
    const windowMs = job.status === "completed" && job.candidateRef !== undefined &&
      isPassingValidationStatus(job.validationStatus)
      ? UNTRIED_VALIDATED_TAIL_WINDOW_MS
      : RECENT_TAIL_WINDOW_MS;
    return now - (job.completedAt ?? job.updatedAt) <= windowMs;
  });
  if (relevant.length === 0) {
    return undefined;
  }
  const lines = relevant.slice(-3).map((job) => {
    const refPart =
      job.candidateRef === undefined
        ? ""
        : ` candidate=${job.candidateRef.namespace}/${job.candidateRef.skillId}@${job.candidateRef.version}`;
    const valPart =
      job.validationStatus === undefined
        ? ""
        : ` validation=${job.validationStatus}`;
    const errPart =
      job.errorCode === undefined ? "" : ` errorCode=${job.errorCode}`;
    const errorMessagePart =
      job.errorMessage === undefined
        ? ""
        : ` errorMessage=${boundedText(job.errorMessage, MAX_TAIL_SUMMARY_CHARS)}`;
    const summaryPart =
      job.summary === undefined || job.summary === job.errorMessage
        ? ""
        : ` — ${boundedText(job.summary, MAX_TAIL_SUMMARY_CHARS)}`;
    const inputPart =
      job.status === "completed" && job.inputHint !== undefined
        ? ` | inputs: ${boundedText(job.inputHint, MAX_TAIL_SUMMARY_CHARS)}`
        : "";
    return `- [${job.status}] ${job.jobId} (${job.mode}, stage=${job.stage}${refPart}${valPart}${errPart})${errorMessagePart}${summaryPart}${inputPart}`;
  });
  return [
    `Background Skill authoring subagent status. ${AUTHOR_NOTIFICATION_GUIDANCE}`,
    ...lines,
  ].join("\n");
}

function buildSubagentTools(): ToolDefinition[] {
  return [
    {
      name: "capability__list",
      description:
        "List or search authorized Skills in the current session to inspect available base and derived Skills, documentIds, and compact input signatures.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional keyword search." },
          limit: { type: "number", description: "Max items (default 25, max 50)." },
          cursor: { type: "string", description: "Optional pagination cursor." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "resource__read",
      description:
        "Read one Skill document or its authoritative `inputContract` section using a `documentId` returned by `capability__list`.",
      parameters: {
        type: "object",
        properties: {
          documentId: { type: "string" },
          section: {
            type: "string",
            description: "Set to 'inputContract' to read exact input schema fields.",
          },
          cursor: { type: "string" },
        },
        required: ["documentId"],
        additionalProperties: false,
      },
    },
    {
      name: "skill__manage",
      description:
        "Execute one bounded non-publishing Skill management operation (`inspect`, `conflict`, `compare`, `derive`, `revise`, `validate`, `assess_publish`, `assess_retirement`). Publishing, trial recording, and release retirement are forbidden in this worker.",
      parameters: {
        type: "object",
        properties: {
          op: {
            type: "string",
            enum: [...SKILL_AUTHOR_ALLOWED_MANAGE_OPS],
          },
          payload: { type: "object" },
        },
        required: ["op", "payload"],
        additionalProperties: false,
      },
    },
    {
      name: "author__finish",
      description:
        "Finish the authoring job and return a concise factual handoff to the Main Agent. Call exactly once when done.",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["completed", "cannot_complete"] },
          summary: { type: "string", description: "Factual summary of work performed." },
          inputHint: {
            type: "string",
            description: "Compact caller input example for the authored candidate, if any.",
          },
          trialSuggestion: {
            type: "string",
            description: "Brief note on how the Main Agent can verify the candidate via skill__execute.",
          },
          limitations: {
            type: "string",
            description: "Observed blockers or gaps when status is cannot_complete.",
          },
        },
        required: ["status", "summary"],
        additionalProperties: false,
      },
    },
  ];
}

function buildSystemPrompt(
  authoringGuideContent?: string,
  allowedNamespaces?: readonly string[],
): string {
  const parts = [
    "You are an isolated asynchronous Skill Authoring Subagent working for a parent Agent.",
    "Your job is to inspect existing Skills/contracts and author, revise, merge, or review derived Skills WITHOUT blocking the parent Agent's live gameplay.",
    "Hard rules:",
    "1. You CANNOT execute game actions, publish Skills, record trials, or retire releases. Only produce and validate a candidate (or produce an analysis report for `retire_review`).",
    "2. Before calling `skill__manage({ op: 'derive' | 'revise' })`, use the pre-fetched authoritative input contracts when complete. Inspect missing or partial contracts via `capability__list` and `resource__read({ documentId, section: 'inputContract' })` so every IR/JS call input matches the real contract. One unfiltered `capability__list({ limit: 50 })` returning `hasMore: false` gives the COMPLETE authorized Skill catalog — do NOT repeat keyword searches for missing capabilities once `hasMore: false` on an unfiltered list.",
    "The parent Agent observes live runtime state. If no read-only Base Skill exposes the self-state, vitals, position, or target context the intent needs, declare those values as typed caller inputs in the candidate's inputContract (using `inputSchema`).",
    "Prefer ludens.skill-js for arithmetic, filtering/sorting arrays, dynamic branching, settling waits, or read-only verification. Use ludens.skill-ir for requested IR or simple declarative compositions.",
    "JS documents contain format, schemaVersion: 1, inputSchema, outputSchema, dependencies (alias to skill), code, optional verify and limits.",
    "`js.limits` fields are optional integers. Use maxCalls 1..64 (shared across BOTH `code` and `verify` `api.call` invocations combined — e.g., 2 calls in `code` plus 1 in `verify` requires `maxCalls >= 3`), maxDurationMs 100..180000, maxSleepMsPerCall 1..10000 (default 5000), and maxTotalSleepMs 1..60000 (default 30000). `verify` can sleep at most 10000 ms total. Closure static budget sums `maxCalls` across the root and every transitive derived dependency (base skills contribute 0) and must fit within the session budget (default maxCalls=64, maxClosureNodes=32, maxDepth=32); prefer calling base skills directly instead of chaining many derived wrappers, or keep per-dependency `js.limits.maxCalls` small so the closure sum fits.",
    "Both inputSchema and outputSchema use SkillDataSchema object syntax `{ type: \"object\", fields: { ... }, optional?: [\"fieldName\"] }` (never per-field `\"required\": true/false`). Code uses inputs, api.call(alias, inputs), api.sleep(ms), api.log(msg), api.progress(fraction, summary). In verify use only read-only api.call, api.sleep and api.log, and return {ok, reason?, evidence?}. Use line-numbered syntax, AST and TS diagnostics to revise the reported line and validate again before finishing.",
    "When passing optional inputs to api.call in ludens.skill-js, construct the object with conditional spread (e.g. { req: inputs.req, ...(inputs.opt !== undefined ? { opt: inputs.opt } : {}) }) or Object.assign instead of mutating a narrow object literal.",
    "In retire_review, use inspect and assess_retirement and return objective facts. For merge declare lineage {relation:'combined-from', sources} using the exact source refs.",
    "3. For `merge`, inspect and compare/conflict-check the target Skills first, then derive a clean unified parameterized candidate.",
    "4. Do NOT waste turns sending dummy or schema-probe `derive` calls; use the authoring reference below directly and author the real candidate.",
    "Target <= 450 tokens of reasoning for inspection, validation, and finish steps and <= 900 tokens for derive and revise steps. Skip repeated contract summaries when the contracts are already in context and omit line-by-line dry-runs. Keep `ludens.skill-js` `code` and `verify` compact (typically < 80 lines of code) so the tool-call JSON fits within `maxOutputTokens`.",
    "If `derive` or `revise` fails with a JSON, syntax, schema, or limit error, fix the reported error and retry immediately while model and tool budget remains.",
    "5. When `derive` or `revise` returns a candidate `ref`, ALWAYS call `skill__manage({ op: 'validate', payload: { ref } })` with that exact ref before calling `author__finish`. If validation reports errors, use the diagnostics to revise and validate again within budget. Once validation passes, call `author__finish` immediately.",
    "6. Prefer <= 4 required top-level inputs and use literals for fixed tuning values. Preserve caller-relevant optional controls from target Base Skills (tool or item selectors, safety floors, mode flags) as concise Schema-1 fields listed in `optional`. Pass them through when supplied. Shorten descriptions to fit the argument budget.",
    "7. skill__manage(derive/revise) rejects a skillId matching a `kind: \"base\"` Skill in its namespace. Base Skills are adapter-backed and immutable. Do NOT author thin single-base-skill wrappers (such as `*_reliable`, `*_robust`, `*_verified`, or `*_safe` that merely add pre-flight checks or retries around a single base action). If the requested intent only patches or wraps one base Skill without composing multiple capabilities or a genuine multi-step procedure, finish immediately with `author__finish({ status: \"cannot_complete\", ... })` explaining that single-base reliability belongs in Agent experience/strategy or the Adapter. Otherwise, `revise` a matching open derived wrapper or `derive` a workflow composing multiple capabilities with a new `skillId`.",
    "Before calling `derive`, check any existing open derived candidates listed in the prompt: reuse, `revise`, or `merge` an existing candidate for the same task instead of inventing duplicate skillIds under a different category prefix (e.g. `category_b.<task>` when `category_a.<task>` already exists). Never create probe or temporary dummy skills (`*_probe*`, `*_tmp`).",
    "8. Never fabricate validation results or refs. When finished (or blocked), call `author__finish` once with a concise factual handoff.",
  ];
  const namespaces = (allowedNamespaces ?? []).filter(
    (entry) => entry.trim().length > 0,
  );
  if (namespaces.length > 0) {
    parts.push(
      `Authorized Skill namespaces for this session: ${namespaces.join(", ")}. Always set \`definition.namespace\` to one of these namespaces (never invent a namespace from the skillId prefix).`,
    );
  }
  if (
    authoringGuideContent !== undefined &&
    authoringGuideContent.trim().length > 0
  ) {
    parts.push("\n--- Skill Authoring Reference ---\n" + authoringGuideContent.trim());
  }
  return parts.join("\n");
}

function extractManageFacts(
  op: string,
  result: ToolHandlerResult,
): {
  readonly candidateRef?: SkillRef;
  readonly validationStatus?: string;
  readonly artifactFormat?: "ludens.skill-ir" | "ludens.skill-js";
  readonly hasVerify?: boolean;
  readonly inputSignature?: string;
} {
  if (result.status !== "completed") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.content);
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) {
    return {};
  }
  if (op === "derive" || op === "revise" || op === "inspect") {
    const ref = isSkillRefObject(parsed.ref)
      ? parsed.ref
      : isPlainRecord(parsed.outcome) && isSkillRefObject(parsed.outcome.ref)
        ? parsed.outcome.ref
        : undefined;
    return ref === undefined ? {} : {
      candidateRef: ref,
      ...(parsed.format === "ludens.skill-js" || parsed.format === "ludens.skill-ir" ? { artifactFormat: parsed.format } : {}),
      ...(typeof parsed.hasVerify === "boolean" ? { hasVerify: parsed.hasVerify } : {}),
      ...(typeof parsed.inputSignature === "string" ? { inputSignature: parsed.inputSignature } : {}),
    };
  }
  if (op === "validate") {
    const validation = isPlainRecord(parsed.validation)
      ? parsed.validation
      : parsed;
    const status =
      typeof validation.status === "string" ? validation.status : undefined;
    const ref = isSkillRefObject(parsed.ref) ? parsed.ref : isSkillRefObject(validation.root)
      ? validation.root
      : isPlainRecord(parsed.outcome) && isSkillRefObject(parsed.outcome.ref)
        ? parsed.outcome.ref
        : undefined;
    return {
      ...(ref === undefined ? {} : { candidateRef: ref }),
      ...(status === undefined ? {} : { validationStatus: status }),
    };
  }
  return {};
}

function isPassingValidationStatus(status: string | undefined): boolean {
  return status === "passed" || status === "valid";
}

export function createSkillAuthorSubagent(
  options: SkillAuthorSubagentOptions,
): SkillAuthorSubagentHandle {
  const clock = options.clock ?? Date.now;
  const generateId =
    options.generateId ?? (() => `skauth_${randomUUID().slice(0, 12)}`);
  const store = options.store ?? createMemorySkillAuthorJobStore();
  const scopeKeyOf = (sessionId: string): string =>
    options.storeScopeKey ?? sessionId;
  const maxModelCalls = Math.max(
    1,
    Math.floor(options.limits?.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS),
  );
  const maxToolCalls = Math.max(
    1,
    Math.floor(options.limits?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS),
  );
  const maxDurationMs = Math.max(
    1_000,
    Math.floor(options.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS),
  );
  const reasoning: ReasoningRequest | undefined =
    options.reasoning?.enabled && options.reasoning.effort === undefined
      ? { ...options.reasoning, effort: "low" }
      : options.reasoning;
  const maxOutputTokens = Math.max(
    256,
    Math.floor(options.limits?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
  );
  const maxStoredJobs = Math.max(
    1,
    Math.floor(options.limits?.maxStoredJobs ?? DEFAULT_MAX_STORED_JOBS),
  );

  const jobsByScope = new Map<string, SkillAuthorJobRecord[]>();
  const scopeLocks = new Map<string, Promise<void>>();
  const activeControllers = new Map<
    string,
    { readonly scopeKey: string; readonly controller: AbortController }
  >();
  const activeWorkers = new Set<Promise<void>>();
  let disposed = false;

  const readSkillInputs = async (ref: SkillRef) => {
    const contract = await Promise.resolve().then(() => options.readCandidateSignature?.(ref)).catch(() => undefined);
    return {
      signature: (typeof contract === "string" ? contract : contract?.signature)?.trim(),
      requiredInputKeys: typeof contract === "object" ? contract.requiredInputKeys : undefined,
    };
  };

  const withScopeLock = async <T>(
    scopeKey: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = scopeLocks.get(scopeKey) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    scopeLocks.set(scopeKey, settled);
    try {
      return await run;
    } finally {
      if (scopeLocks.get(scopeKey) === settled) {
        scopeLocks.delete(scopeKey);
      }
    }
  };

  const ensureLoadedUnlocked = async (
    scopeKey: string,
  ): Promise<SkillAuthorJobRecord[]> => {
    const existing = jobsByScope.get(scopeKey);
    if (existing !== undefined) {
      return existing;
    }
    const loaded = [...(await store.load(scopeKey))].slice(-maxStoredJobs);
    jobsByScope.set(scopeKey, loaded);
    return loaded;
  };

  const persistJobUnlocked = async (
    scopeKey: string,
    record: SkillAuthorJobRecord,
  ): Promise<void> => {
    if (disposed) {
      return;
    }
    const list = await ensureLoadedUnlocked(scopeKey);
    const index = list.findIndex((item) => item.jobId === record.jobId);
    if (index >= 0) {
      list[index] = record;
    } else {
      list.push(record);
    }
    if (list.length > maxStoredJobs) {
      list.splice(0, list.length - maxStoredJobs);
    }
    jobsByScope.set(scopeKey, list);
    await store.save(scopeKey, list);
    if (disposed) {
      return;
    }
    try {
      options.onJobUpdated?.(record);
    } catch {
      // Observer hooks never crash the background worker.
    }
  };

  const persistJob = async (
    scopeKey: string,
    record: SkillAuthorJobRecord,
  ): Promise<void> =>
    withScopeLock(scopeKey, () => persistJobUnlocked(scopeKey, record));

  const runWorker = async (
    scopeKey: string,
    initialJob: SkillAuthorJobRecord,
    constraints: string | undefined,
    parentContext: ToolCallContext,
    controller: AbortController,
  ): Promise<void> => {
    let job = initialJob;
    let modelCalls = 0;
    let toolCalls = 0;
    let lengthRetries = 0;
    const explorationLimit = maxModelCalls >= 10 && job.mode !== "retire_review"
      ? Math.floor(maxModelCalls * 0.6) : Infinity;
    let warnedAt: number | undefined;
    let attemptedCandidate = false;
    let candidateRef: SkillRef | undefined;
    const artifacts = new Map<string, ReturnType<typeof extractManageFacts>>();
    let validationStatus: string | undefined;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("skill authoring subagent timed out"));
    }, maxDurationMs);

    const resourceContextFor = (requestId: string): ResourceCallContext => ({
      access: {
        sessionId: parentContext.sessionId as SessionId,
        principalKey: options.principalKey,
      },
      generation: 0,
      requestId,
      signal: controller.signal,
      limits: DEFAULT_RESOURCE_QUERY_LIMITS,
    });

    const briefSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    const interrupted = briefSignal.aborted ? Promise.resolve() : once(briefSignal, "abort");
    const desiredSkillId = job.desiredSkillId;
    const bareDesiredSkillId = desiredSkillId?.split("/").at(-1);
    const [existingCandidates, contractLines, baseCollision] = await Promise.all([
      Promise.race([
        Promise.resolve().then(() => options.listOpenCandidates?.()).then(heads => heads?.slice(0, 64) ?? []).catch(() => []),
        interrupted.then(() => []),
      ]),
      Promise.race([
        prefetchContracts(options.capabilityProvider, job, constraints, {
          ...resourceContextFor(`skauth_prefetch_${job.jobId}`), signal: briefSignal,
        }).catch(() => []),
        interrupted.then(() => []),
      ]),
      job.mode !== "retire_review" && bareDesiredSkillId
        ? Promise.race([
            Promise.resolve().then(() => options.capabilityProvider.search({ query: bareDesiredSkillId, limit: 50 }, {
              ...resourceContextFor(`skauth_base_check_${job.jobId}`), signal: briefSignal,
            })).then((page) => page.entries.some((entry) => {
              const meta = entry.metadata;
              if (entry.type !== "skill" || meta?.skillKind !== "base") return false;
              const ref = meta.skillRef;
              return isSkillRefObject(ref) && ref.skillId === bareDesiredSkillId &&
                (desiredSkillId === ref.skillId || desiredSkillId === `${ref.namespace}/${ref.skillId}`);
            })).catch(() => false),
            interrupted.then(() => false),
          ])
        : false,
    ]);
    const existingCandidateLines =
      existingCandidates.length === 0
        ? []
        : [
            "",
            "Existing open derived candidates in this session (inspect, revise, or merge instead of creating duplicates under another category prefix):",
            ...existingCandidates.map((entry) => {
              const val =
                entry.validationStatus === undefined
                  ? ""
                  : `, validation=${entry.validationStatus}`;
              const sig =
                entry.signature === undefined
                  ? ""
                  : `, inputs: ${boundedText(entry.signature, 160)}`;
              return `- ${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version} (rev ${entry.candidateRevision}${val}${sig}) — ${boundedText(entry.description, 100)}`;
            }),
          ];

    const userPromptLines = [
      `Mode: ${job.mode}`,
      `Intent: ${job.intent}`,
      ...(desiredSkillId === undefined
        ? []
        : [`Desired skillId: ${desiredSkillId}`]),
      ...(baseCollision ? [
        `Desired skillId "${desiredSkillId}" collides with an immutable base Skill. Base Skills are adapter-backed and immutable; do NOT author a thin single-base-skill wrapper. If the intent only wraps one base Skill without composing multiple capabilities or a genuine multi-step procedure, call author__finish({ status: "cannot_complete", ... }) explaining that single-base reliability belongs in Agent experience/strategy or the Adapter. Otherwise compose multiple capabilities with a new skillId.`,
      ] : []),
      ...(job.targetSkills.length === 0
        ? []
        : [`Target Skills: ${job.targetSkills.join(", ")}`]),
      ...(constraints === undefined ? [] : [`Constraints: ${constraints}`]),
      ...contractLines,
      ...existingCandidateLines,
      "",
      ...(options.reasoning?.enabled ? ["Keep reasoning focused on exact contract compliance and reported validation errors."] : []),
      "Use the supplied contracts and inspect additional contracts as needed. Finish with `author__finish`.",
    ];

    const messages: MindMessage[] = [
      {
        id: `msg_sys_${job.jobId}`,
        role: "system",
        content: buildSystemPrompt(
          options.authoringGuideContent,
          options.allowedNamespaces,
        ),
        createdAt: clock(),
      },
      {
        id: `msg_usr_${job.jobId}`,
        role: "user",
        content: userPromptLines.join("\n"),
        createdAt: clock(),
      },
    ];
    const tools = buildSubagentTools();

    const appendTurnNotice = (notice: string) => {
      const last = messages.at(-1);
      if (last?.role === "tool") {
        // Starting a new user turn would drop prior tool-call reasoning from the DeepSeek request.
        messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${notice}` };
      }
    };

    const finishJob = async (
      patch: Partial<SkillAuthorJobRecord> & {
        readonly status: SkillAuthorJobStatus;
        readonly stage: string;
      },
    ): Promise<void> => {
      const now = clock();
      const artifact = candidateRef && artifacts.get(candidateRef.contentHash);
      const validatedRef = patch.status === "completed" && isPassingValidationStatus(validationStatus)
        ? candidateRef
        : undefined;
      const contract = validatedRef && await readSkillInputs(validatedRef);
      const signature = contract?.signature;
      let inputHint = patch.inputHint;
      if (candidateRef && artifact?.inputSignature !== undefined) {
        inputHint = boundedText(`${candidateRef.skillId}(${artifact.inputSignature})`, MAX_INPUT_HINT_CHARS);
      } else if (candidateRef && signature && !inputHint?.includes(signature)) {
        inputHint = boundedText(
          `${candidateRef.skillId}(${signature})${inputHint ? ` | ${inputHint}` : ""}`,
          MAX_INPUT_HINT_CHARS,
        );
      }
      let trialSuggestion = validatedRef ? patch.trialSuggestion : undefined;
      if (validatedRef) {
        const { namespace, skillId, version, contentHash } = validatedRef;
        const skill = JSON.stringify(`${namespace}/${skillId}@${version}#${contentHash}`);
        const calls = `skill__execute({ skill: ${skill}, inputs: trialInputs }) → skill__manage({ op: "promote_after_trial", payload: { executionId } })`;
        // The executor also accepts the exact ref object if its literal cannot fit.
        const handoff = calls.length <= MAX_TRIAL_SUGGESTION_CHARS ? calls : calls.replace(skill, "candidateRef");
        const usage = "Supply trialInputs from the input contract and executionId from the completed trial.";
        const remaining = MAX_TRIAL_SUGGESTION_CHARS - handoff.length - 1;
        trialSuggestion = remaining >= usage.length
          ? `${handoff} ${boundedText(trialSuggestion ? `${usage} ${trialSuggestion}` : usage, remaining)}`
          : handoff;
      }
      job = {
        ...job,
        ...patch,
        ...(artifact?.artifactFormat ? { artifactFormat: artifact.artifactFormat } : {}),
        ...(artifact?.hasVerify === undefined ? {} : { hasVerify: artifact.hasVerify }),
        ...(inputHint === undefined ? {} : { inputHint }),
        ...(contract?.requiredInputKeys === undefined ? {} : { requiredInputKeys: contract.requiredInputKeys }),
        ...(trialSuggestion === undefined ? {} : { trialSuggestion }),
        modelCalls,
        toolCalls,
        ...(candidateRef === undefined ? {} : { candidateRef }),
        ...(validationStatus === undefined ? {} : { validationStatus }),
        updatedAt: now,
        completedAt: now,
      };
      activeControllers.delete(job.jobId);
      if (disposed) {
        return;
      }
      try {
        await persistJob(scopeKey, job);
      } catch {
        // Persistence errors on terminal updates must never leak unhandled rejections.
      }
      if (!disposed) {
        try {
          options.onJobCompleted?.(job);
        } catch {
          // Completion callback failures never leak unhandled rejections.
        }
      }
    };

    try {
      while (modelCalls < maxModelCalls) {
        if (controller.signal.aborted) {
          await finishJob({
            status: timedOut ? "failed" : "cancelled",
            stage: job.stage,
            errorCode: timedOut ? "timeout" : "cancelled",
            errorMessage: timedOut
              ? `skill authoring exceeded ${maxDurationMs}ms`
              : "skill authoring job was cancelled",
          });
          return;
        }

        modelCalls += 1;
        const response = await options.model.generate(
          {
            requestId: `mcall_skauth_${job.jobId}_${modelCalls}` as ModelCallId,
            model: options.modelName,
            messages,
            tools,
            maxOutputTokens,
            ...(reasoning === undefined ? {} : { reasoning }),
            metadata: {
              subagent: SKILL_AUTHOR_TOOL_NAME,
              jobId: job.jobId,
              mode: job.mode,
            },
          },
          controller.signal,
        );

        const assistantCalls = response.toolCalls ?? [];
        // Retry a truncated, tool-less response against the same cached transcript.
        if (assistantCalls.length > 0) messages.push({
          id: `msg_ast_${job.jobId}_${modelCalls}`,
          role: "assistant",
          content: response.content ?? "",
          ...(response.reasoningContent === undefined
            ? {}
            : { reasoningContent: response.reasoningContent }),
          toolCalls: assistantCalls,
          createdAt: clock(),
        });

        const canRecoverLength = response.finishReason === "length" &&
          lengthRetries < MAX_LENGTH_RECOVERY_RETRIES && modelCalls < maxModelCalls;
        let incomplete = assistantCalls.length === 0;
        if (incomplete && !canRecoverLength) {
          const fallbackSummary =
            (response.content ?? "").trim() ||
            "Skill authoring worker stopped without calling author__finish.";
          const hasValidatedCandidate =
            job.mode === "retire_review" ||
            (candidateRef !== undefined &&
              isPassingValidationStatus(validationStatus));
          await finishJob({
            status: hasValidatedCandidate ? "completed" : "failed",
            stage: "finished",
            summary: boundedText(fallbackSummary, MAX_SUMMARY_CHARS),
            ...(hasValidatedCandidate
              ? {}
              : {
                  errorCode:
                    response.finishReason === "length"
                      ? "output_truncated"
                      : "incomplete_handoff",
                  errorMessage:
                    response.finishReason === "length"
                      ? "Worker output repeatedly hit maxOutputTokens before completing a tool call."
                      : "Worker ended without producing a validated candidate or calling author__finish.",
                }),
          });
          return;
        }

        for (const call of assistantCalls) {
          if (controller.signal.aborted) {
            await finishJob({
              status: timedOut ? "failed" : "cancelled",
              stage: job.stage,
              errorCode: timedOut ? "timeout" : "cancelled",
              errorMessage: timedOut
                ? `skill authoring exceeded ${maxDurationMs}ms`
                : "skill authoring job was cancelled",
            });
            return;
          }

          const args = call.arguments;
          const toolParams = tools.find((tool) => tool.name === call.name)?.parameters;
          const required = toolParams?.required;
          const rawProps = toolParams?.properties;
          const declaredProps =
            typeof rawProps === "object" &&
            rawProps !== null &&
            !Array.isArray(rawProps)
              ? (rawProps as Record<string, unknown>)
              : undefined;
          const argKeys = Object.keys(args);
          const singleWrapped =
            argKeys.length === 1 &&
            (argKeys[0] === "arguments" ||
              argKeys[0] === "input" ||
              argKeys[0] === "params") &&
            declaredProps !== undefined &&
            !Object.hasOwn(declaredProps, argKeys[0]);
          const missing =
            (response.finishReason === "length" || call.name === "author__finish") &&
            Array.isArray(required)
              ? required.find((key: string) => !Object.hasOwn(args, key))
              : undefined;
          let inputError;
          if (call.argumentsError !== undefined) {
            inputError = { error: "invalid_arguments", message: `Invalid arguments JSON for ${call.name}: ${call.argumentsError}. Re-emit valid JSON matching the tool schema.` };
          } else if (call.name === "skill__manage" && (typeof args.op !== "string" || !args.op.trim())) {
            inputError = { error: "invalid_input", message: 'Expected top-level { op, payload } object. Do not wrap it inside an "arguments" string.' };
          } else if (singleWrapped) {
            inputError = { error: "invalid_input", message: `Expected top-level ${call.name} arguments object. Do not wrap it inside "${argKeys[0]}".` };
          } else if (missing !== undefined) {
            inputError = { error: "invalid_input", message: `Missing required ${call.name} argument: ${missing}.` };
          } else if (call.name === "author__finish" && args.status !== "completed" && args.status !== "cannot_complete") {
            inputError = { error: "invalid_input", message: 'Invalid author__finish status: expected "completed" or "cannot_complete".' };
          }
          if (inputError !== undefined) {
            incomplete = true;
            if (call.name !== "author__finish" && toolCalls >= maxToolCalls) {
              messages.push({
                id: `msg_tool_${job.jobId}_${toolCalls}`,
                role: "tool",
                toolCallId: call.id,
                content: JSON.stringify({
                  error: "budget_exceeded",
                  message: `tool call budget (${maxToolCalls}) exhausted; call author__finish now.`,
                }),
                createdAt: clock(),
                metadata: { toolName: call.name },
              });
              continue;
            }
            if (call.name !== "author__finish") {
              toolCalls += 1;
            }
            messages.push({
              id: `msg_tool_${job.jobId}_argerr_${call.id}`,
              role: "tool",
              toolCallId: call.id,
              content: JSON.stringify(inputError),
              createdAt: clock(),
              metadata: { toolName: call.name },
            });
            continue;
          }

          if (call.name === "author__finish") {
            const reportStatus =
              args.status === "completed" ? "completed" : "cannot_complete";
            const summary =
              typeof args.summary === "string" && args.summary.trim().length > 0
                ? boundedText(args.summary.trim(), MAX_SUMMARY_CHARS)
                : "Skill authoring finished.";
            const inputHint =
              typeof args.inputHint === "string" &&
              args.inputHint.trim().length > 0
                ? boundedText(args.inputHint.trim(), MAX_INPUT_HINT_CHARS)
                : undefined;
            const trialSuggestion =
              typeof args.trialSuggestion === "string" &&
              args.trialSuggestion.trim().length > 0
                ? boundedText(
                    args.trialSuggestion.trim(),
                    MAX_TRIAL_SUGGESTION_CHARS,
                  )
                : undefined;
            const limitations =
              typeof args.limitations === "string" &&
              args.limitations.trim().length > 0
                ? boundedText(args.limitations.trim(), MAX_LIMITATIONS_CHARS)
                : undefined;
            const evidenceSatisfied =
              job.mode === "retire_review" ||
              (candidateRef !== undefined &&
                isPassingValidationStatus(validationStatus));
            if (reportStatus === "completed" && !evidenceSatisfied) {
              await finishJob({
                status: "failed",
                stage: "finished",
                summary,
                ...(inputHint === undefined ? {} : { inputHint }),
                ...(trialSuggestion === undefined ? {} : { trialSuggestion }),
                errorCode: "validation_required",
                errorMessage:
                  limitations ??
                  `author__finish claimed completed without a validated candidate (candidateRef=${candidateRef === undefined ? "missing" : `${candidateRef.namespace}/${candidateRef.skillId}@${candidateRef.version}`}, validationStatus=${validationStatus ?? "none"})`,
              });
              return;
            }
            await finishJob({
              status: reportStatus === "completed" ? "completed" : "failed",
              stage: "finished",
              summary,
              ...(inputHint === undefined ? {} : { inputHint }),
              ...(trialSuggestion === undefined ? {} : { trialSuggestion }),
              ...(reportStatus === "cannot_complete"
                ? {
                    errorCode: "cannot_complete",
                    errorMessage: limitations ?? summary,
                  }
                : {}),
            });
            return;
          }

          if (toolCalls >= maxToolCalls) {
            messages.push({
              id: `msg_tool_${job.jobId}_${toolCalls}`,
              role: "tool",
              toolCallId: call.id,
              content: JSON.stringify({
                error: "budget_exceeded",
                message: `tool call budget (${maxToolCalls}) exhausted; call author__finish now.`,
              }),
              createdAt: clock(),
              metadata: { toolName: call.name },
            });
            continue;
          }
          toolCalls += 1;

          let toolResultContent: string;

          try {
            if (call.name === "capability__list") {
              job = { ...job, stage: "inspecting", modelCalls, toolCalls, updatedAt: clock() };
              await persistJob(scopeKey, job);
              const limit =
                typeof args.limit === "number" && Number.isFinite(args.limit)
                  ? Math.min(50, Math.max(1, Math.floor(args.limit)))
                  : 25;
              const query =
                typeof args.query === "string" && args.query.trim().length > 0
                  ? args.query.trim()
                  : undefined;
              const cursor =
                typeof args.cursor === "string" && args.cursor.length > 0
                  ? args.cursor
                  : undefined;
              const callCtx = resourceContextFor(`skauth_list_${toolCalls}`);
              if (options.capabilityProvider.list !== undefined) {
                const page = await options.capabilityProvider.list(
                  {
                    limit,
                    ...(query === undefined ? {} : { query }),
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                  callCtx,
                );
                toolResultContent = formatCapabilityListPage(page);
              } else {
                const page = await options.capabilityProvider.search(
                  {
                    query: query ?? "",
                    limit,
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                  callCtx,
                );
                toolResultContent = formatCapabilityListPage(page);
              }
            } else if (call.name === "resource__read") {
              job = { ...job, stage: "inspecting", modelCalls, toolCalls, updatedAt: clock() };
              await persistJob(scopeKey, job);
              const documentId =
                typeof args.documentId === "string" ? args.documentId : "";
              if (
                documentId.length === 0 ||
                options.capabilityProvider.read === undefined
              ) {
                toolResultContent = JSON.stringify({
                  error: "invalid_input",
                  message: "documentId must be a non-empty string",
                });
              } else {
                const section =
                  typeof args.section === "string" && args.section.length > 0
                    ? args.section
                    : undefined;
                const cursor =
                  typeof args.cursor === "string" && args.cursor.length > 0
                    ? args.cursor
                    : undefined;
                const readRes = await options.capabilityProvider.read(
                  {
                    ref: {
                      providerId: options.capabilityProvider.id,
                      documentId,
                      ...(section === undefined ? {} : { section }),
                    },
                    mode: "latest",
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                  resourceContextFor(`skauth_read_${toolCalls}`),
                );
                toolResultContent = boundedText(
                  JSON.stringify(readRes ?? { found: false }),
                  MAX_TOOL_RESULT_CHARS,
                );
              }
            } else if (call.name === "skill__manage") {
              const op = typeof args.op === "string" ? args.op : "";
              if (!SKILL_AUTHOR_ALLOWED_MANAGE_OPS.has(op)) {
                toolResultContent = JSON.stringify({
                  error: "permission_denied",
                  message: `Operation "${op}" is forbidden inside the skill authoring subagent. Only non-publishing analysis/derivation/validation operations are permitted.`,
                });
              } else {
                const nextStage =
                  op === "validate"
                    ? "validating"
                    : op === "derive" || op === "revise"
                      ? "authoring"
                      : "inspecting";
                job = { ...job, stage: nextStage, modelCalls, toolCalls, updatedAt: clock() };
                await persistJob(scopeKey, job);
                attemptedCandidate ||= op === "derive" || op === "revise";
                const manageResult = await options.managementTool.handler(
                  {
                    op,
                    payload: isPlainRecord(args.payload) ? args.payload : {},
                  },
                  {
                    ...parentContext,
                    toolCallId: `skauth_${job.jobId}_${toolCalls}`,
                    signal: controller.signal,
                  },
                );
                const facts = extractManageFacts(op, manageResult);
                if (facts.candidateRef && facts.artifactFormat) artifacts.set(facts.candidateRef.contentHash, facts);
                if (op === "derive" || op === "revise") {
                  if (facts.candidateRef !== undefined) {
                    candidateRef = facts.candidateRef;
                    // Any newly derived or revised candidate invalidates prior
                    // validation evidence until `validate` runs on this ref.
                    validationStatus = undefined;
                  }
                } else if (op === "validate") {
                  if (facts.candidateRef !== undefined) {
                    candidateRef = facts.candidateRef;
                  }
                  if (facts.validationStatus !== undefined) {
                    validationStatus = facts.validationStatus;
                  }
                }
                toolResultContent = boundedText(
                  JSON.stringify({
                    status: manageResult.status,
                    content: manageResult.content,
                    ...(manageResult.metadata === undefined
                      ? {}
                      : { metadata: manageResult.metadata }),
                  }),
                  MAX_TOOL_RESULT_CHARS,
                );
              }
            } else {
              toolResultContent = JSON.stringify({
                error: "unknown_tool",
                message: `Tool "${call.name}" is not available in the skill authoring subagent.`,
              });
            }
          } catch (toolError) {
            if (controller.signal.aborted) {
              throw toolError;
            }
            toolResultContent = boundedText(
              JSON.stringify({
                error: "tool_error",
                message: errorMessage(toolError),
              }),
              MAX_TOOL_RESULT_CHARS,
            );
          }

          messages.push({
            id: `msg_tool_${job.jobId}_${toolCalls}`,
            role: "tool",
            toolCallId: call.id,
            content: toolResultContent,
            createdAt: clock(),
            metadata: { toolName: call.name },
          });
        }

        if (!attemptedCandidate && !controller.signal.aborted) {
          if (warnedAt !== undefined && modelCalls >= warnedAt + 2) {
            const summary = `No derive or revise attempt after ${modelCalls} model calls, including two calls following the exploration notice.`;
            await finishJob({ status: "failed", stage: "finished", errorCode: "exploration_budget_exhausted", summary, errorMessage: summary });
            return;
          }
          if (warnedAt === undefined && modelCalls >= explorationLimit && messages.at(-1)?.role === "tool") {
            warnedAt = modelCalls;
            appendTurnNotice("Exploration budget exhausted. Submit a candidate with derive or revise on the next call, or finish with the specific missing contract facts.");
          }
        }
        if (canRecoverLength && incomplete) {
          lengthRetries += 1;
          if (assistantCalls.length > 0) appendTurnNotice(
            "The output token limit was reached. Use the reasoning target for this step and emit compact code in a complete tool call. Retry only the incomplete call.",
          );
        }
        if (assistantCalls.length > 0 && maxModelCalls >= 2 && modelCalls === maxModelCalls - 1) {
          appendTurnNotice(
            candidateRef !== undefined && isPassingValidationStatus(validationStatus)
              ? `Budget notice: 1 model call remaining. You already have a validated candidate (${candidateRef.namespace}/${candidateRef.skillId}@${candidateRef.version}). Call author__finish(status: 'completed', ...) now.`
              : "Budget notice: 1 model call remaining. Call author__finish now (status: 'completed' only if you have a validated candidate, otherwise 'cannot_complete' with factual blockers).",
          );
        }
      }

      await finishJob({
        status: "failed",
        stage: job.stage,
        errorCode: "budget_exceeded",
        errorMessage: `skill authoring reached maxModelCalls (${maxModelCalls}) without calling author__finish`,
        ...(candidateRef !== undefined
          ? {
              summary: `Reached model call limit after authoring ${candidateRef.namespace}/${candidateRef.skillId}@${candidateRef.version} (validation=${validationStatus ?? "unknown"}).`,
            }
          : {}),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        await finishJob({
          status: timedOut ? "failed" : "cancelled",
          stage: job.stage,
          errorCode: timedOut ? "timeout" : "cancelled",
          errorMessage: timedOut
            ? `skill authoring exceeded ${maxDurationMs}ms`
            : "skill authoring job was cancelled",
        });
        return;
      }
      await finishJob({
        status: "failed",
        stage: job.stage,
        errorCode: "subagent_error",
        errorMessage: boundedText(errorMessage(error), 400),
      });
    } finally {
      clearTimeout(timer);
      activeControllers.delete(job.jobId);
    }
  };

  const tool: SkillAuthorSubagentHandle["tool"] = {
    maxIntentChars: MAX_INTENT_CHARS,
    async listDerivedSkillCoverage(sessionId, signal) {
      const provider = options.capabilityProvider;
      if (!provider.read || disposed) return [];
      const context = {
        access: { sessionId, principalKey: options.principalKey }, signal,
        requestId: `skauth_coverage_${randomUUID()}`, generation: 0, limits: DEFAULT_RESOURCE_QUERY_LIMITS,
      };
      const documents = new Map<string, { revision?: number; summary?: string; signature?: string }>();
      const unavailable = new Set<string>();
      const candidates = await options.listOpenCandidates?.() ?? [];
      for (const candidate of candidates) {
        if (isPassingValidationStatus(candidate.validationStatus)) {
          documents.set(encodeSkillDocumentId(candidate.ref), {
            revision: candidate.candidateRevision,
            summary: candidate.description,
            signature: candidate.signature,
          });
        }
      }
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
        signal.throwIfAborted();
        const page: ResourceQueryResult = await provider.search({ query: "", limit: 50, ...(cursor && { cursor }) }, context);
        for (const entry of page.entries) {
          const meta = entry.metadata;
          if (entry.sourceId && meta && isSkillDescriptorUnrunnable(meta)) unavailable.add(entry.sourceId);
          if (entry.sourceId && meta?.skillKind === "derived" && isPlainRecord(meta.release) && meta.release.status === "active") {
            documents.set(entry.sourceId, { summary: entry.content.split("\nDescription: ").at(1) });
          }
        }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      if (provider.list && documents.size > 0) {
        // The skill provider reports execution availability on descriptors, separately from document lifecycle metadata.
        const pending = new Set(documents.keys());
        let listCursor: string | undefined;
        do {
          signal.throwIfAborted();
          const page: CapabilityPage = await provider.list({ limit: 50, ...(listCursor && { cursor: listCursor }) }, context);
          for (const item of page.items) {
            const unrunnable = isSkillDescriptorUnrunnable(item);
            const ids = [
              item.documentRef?.providerId === provider.id ? item.documentRef.documentId : undefined,
              item.skillRef && encodeSkillDocumentId(item.skillRef),
            ];
            for (const id of ids) {
              if (id === undefined) continue;
              pending.delete(id);
              if (unrunnable) unavailable.add(id);
            }
          }
          listCursor = page.nextCursor;
        } while (listCursor && pending.size > 0);
      }
      const coverage: DerivedSkillCoverage[] = [];
      for (const [documentId, { revision, summary, signature }] of documents) {
        signal.throwIfAborted();
        if (unavailable.has(documentId)) continue;
        const doc = await provider.read({ ref: { providerId: provider.id, documentId }, mode: "latest" }, context);
        const meta = doc?.entry.metadata;
        if (meta?.skillKind !== "derived" || !isSkillRefObject(meta.skillRef)) continue;
        if (isSkillDescriptorUnrunnable(meta) || unavailable.has(encodeSkillDocumentId(meta.skillRef))) continue;
        // A compatibility-filtered list omits this exact document even when management still lists its candidate.
        if (isPlainRecord(meta.compatibility) && meta.compatibility.status === "incompatible") continue;
        const dependencies = Array.isArray(meta.dependencyRefs) ? meta.dependencyRefs.filter(isSkillRefObject) : [];
        const lineageSources = isPlainRecord(meta.lineage) && Array.isArray(meta.lineage.sources)
          ? meta.lineage.sources.filter(isSkillRefObject)
          : [];
        if (dependencies.length === 0 && lineageSources.length === 0) continue;
        const active = isPlainRecord(meta.release) && meta.release.status === "active";
        const validated = meta.release === null && revision !== undefined && isPlainRecord(meta.candidate) &&
          meta.candidate.status === "open" && meta.candidate.candidateRevision === revision;
        if (active || validated) {
          let inputHint = typeof meta.signature === "string" ? meta.signature.trim() : undefined;
          if (!inputHint) {
            const parameters = signature ?? (await readSkillInputs(meta.skillRef)).signature;
            if (parameters !== undefined) inputHint = `${meta.skillRef.skillId}(${parameters})`;
          }
          coverage.push({ ref: meta.skillRef, status: active ? "active" : "validated", dependencies,
            ...(lineageSources.length > 0 ? { lineageSources } : {}),
            ...(summary && { summary: boundedText(summary, 160) }),
            ...(inputHint && { inputHint: boundedText(inputHint, 140) }) });
        }
      }
      return coverage;
    },
    name: SKILL_AUTHOR_TOOL_NAME,
    description:
      "Run derived Skill authoring, revision, merging, or retirement review in a background subagent. Start returns {status:'running', jobId}. Use this tool for authoring only. Successful notices include any validated candidateRef for trial via skill__execute and promotion via skill__manage (promote_after_trial). " +
      `${AUTHOR_NOTIFICATION_GUIDANCE} Use list for job history and cancel to stop an active job.`,
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: [...SKILL_AUTHOR_OPERATIONS],
          description: "Default 'start'.",
        },
        mode: {
          type: "string",
          enum: [...SKILL_AUTHOR_MODES],
          description: "Required when operation='start'.",
        },
        intent: {
          type: "string",
          description:
            "Skill goal and behavior to author, revise, merge, or review.",
        },
        targetSkills: {
          type: "array",
          items: { type: "string" },
          description:
            "Skill names or refs to compose, revise, or merge (max 16).",
        },
        desiredSkillId: {
          type: "string",
          description: "Preferred skillId for the candidate.",
        },
        constraints: {
          type: "string",
          description: "Parameter, safety, or scope constraints.",
        },
        jobId: {
          type: "string",
          description: "Job id for status or cancel.",
        },
      },
      additionalProperties: false,
    },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "external",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 10_000,
    handler: async (args, context) => {
      if (disposed) {
        return failTool("unavailable", "skill authoring subagent is disposed");
      }
      const sessionId = context.sessionId;
      const scopeKey = scopeKeyOf(sessionId);
      const opRaw = args.operation === undefined ? "start" : args.operation;
      if (
        typeof opRaw !== "string" ||
        !(SKILL_AUTHOR_OPERATIONS as readonly string[]).includes(opRaw)
      ) {
        return failTool(
          "invalid_input",
          `operation must be one of ${SKILL_AUTHOR_OPERATIONS.join(", ")}`,
        );
      }
      const operation = opRaw as SkillAuthorOperation;

      return withScopeLock(scopeKey, async () => {
        if (disposed) {
          return failTool("unavailable", "skill authoring subagent is disposed");
        }
        const jobs = await ensureLoadedUnlocked(scopeKey);

        if (operation === "list") {
          return okTool({
            jobs: [...jobs].reverse(),
          });
        }

        if (operation === "status") {
          const jobId =
            typeof args.jobId === "string" && args.jobId.trim().length > 0
              ? args.jobId.trim()
              : undefined;
          const found =
            jobId === undefined
              ? jobs[jobs.length - 1]
              : jobs.find((item) => item.jobId === jobId);
          if (found === undefined) {
            return failTool(
              "not_found",
              jobId === undefined
                ? "no skill authoring jobs recorded for this session"
                : `skill authoring job "${jobId}" not found`,
            );
          }
          return okTool({ job: found });
        }

        if (operation === "cancel") {
          const jobId =
            typeof args.jobId === "string" && args.jobId.trim().length > 0
              ? args.jobId.trim()
              : jobs.find((item) => item.status === "running")?.jobId;
          if (jobId === undefined) {
            return failTool("not_found", "no running skill authoring job to cancel");
          }
          const active = activeControllers.get(jobId);
          if (active === undefined || active.scopeKey !== scopeKey) {
            return failTool(
              "invalid_state",
              `skill authoring job "${jobId}" is not currently running`,
            );
          }
          active.controller.abort(new Error("cancelled by agent"));
          return okTool({ cancelled: true, jobId });
        }

        // operation === "start"
        const running = jobs.find((item) => item.status === "running");
        if (running !== undefined) {
          return okTool({
            status: "already_running",
            jobId: running.jobId,
            mode: running.mode,
            stage: running.stage,
            message: `A skill authoring subagent (${running.jobId}, mode=${running.mode}, stage=${running.stage}) is already running in the background. ${AUTHOR_NOTIFICATION_GUIDANCE}`,
          });
        }

        if (
          typeof args.mode !== "string" ||
          !(SKILL_AUTHOR_MODES as readonly string[]).includes(args.mode)
        ) {
          return failTool(
            "invalid_input",
            `mode must be one of ${SKILL_AUTHOR_MODES.join(", ")}`,
          );
        }
        const mode = args.mode as SkillAuthorMode;
        if (typeof args.intent !== "string" || args.intent.trim().length === 0) {
          return failTool("invalid_input", "intent must be a non-empty string");
        }
        const intent = boundedText(args.intent.trim(), MAX_INTENT_CHARS);

        let targetSkills: string[] = [];
        if (args.targetSkills !== undefined) {
          if (
            !Array.isArray(args.targetSkills) ||
            args.targetSkills.length > MAX_TARGET_SKILLS ||
            !args.targetSkills.every(
              (entry) => typeof entry === "string" && entry.trim().length > 0,
            )
          ) {
            return failTool(
              "invalid_input",
              `targetSkills must be an array of up to ${MAX_TARGET_SKILLS} non-empty strings`,
            );
          }
          targetSkills = args.targetSkills.map((entry) => entry.trim());
        }

        const desiredSkillId =
          typeof args.desiredSkillId === "string" &&
          args.desiredSkillId.trim().length > 0
            ? boundedText(args.desiredSkillId.trim(), 120)
            : undefined;
        const constraints =
          typeof args.constraints === "string" &&
          args.constraints.trim().length > 0
            ? boundedText(args.constraints.trim(), MAX_CONSTRAINTS_CHARS)
            : undefined;

        const now = clock();
        const latestMatch = jobs.filter((job) =>
          job.mode === mode && job.intent === intent && job.desiredSkillId === desiredSkillId &&
          job.targetSkills.length === targetSkills.length &&
          job.targetSkills.every((target, index) => target === targetSkills[index]),
        ).at(-1);
        const previousFailure = latestMatch?.status === "failed" &&
          now - (latestMatch.completedAt ?? latestMatch.updatedAt) <= RECENT_TAIL_WINDOW_MS
          ? {
              jobId: latestMatch.jobId,
              stage: latestMatch.stage,
              errorCode: latestMatch.errorCode,
              errorMessage: latestMatch.errorMessage,
            }
          : undefined;
        const jobId = generateId();
        const initialRecord: SkillAuthorJobRecord = {
          jobId,
          sessionId,
          mode,
          intent,
          targetSkills,
          ...(desiredSkillId === undefined ? {} : { desiredSkillId }),
          status: "running",
          stage: "starting",
          createdAt: now,
          updatedAt: now,
          modelCalls: 0,
          toolCalls: 0,
          ...(context.runId === undefined ? {} : { sourceRunId: context.runId }),
        };

        await persistJobUnlocked(scopeKey, initialRecord);
        const controller = new AbortController();
        activeControllers.set(jobId, { scopeKey, controller });

        // Fire background worker asynchronously — never await inside the tool
        // handler so the Main Agent continues gameplay with zero blocking.
        const workerPromise = runWorker(
          scopeKey,
          initialRecord,
          constraints,
          context,
          controller,
        )
          .catch(() => undefined)
          .finally(() => {
            activeWorkers.delete(workerPromise);
          });
        activeWorkers.add(workerPromise);

        return okTool({
          status: "running",
          jobId,
          mode,
          ...(previousFailure === undefined ? {} : { previousFailure }),
          message: `Skill authoring subagent started in the background. ${AUTHOR_NOTIFICATION_GUIDANCE}` +
            (previousFailure === undefined
              ? ""
              : " A recent job with the same mode, intent, target skills, and desired skill ID failed."),
        });
      });
    },
  };

  return {
    tool,
    async reconcileDisconnected(sessionId) {
      const scopeKey = scopeKeyOf(sessionId);
      return withScopeLock(scopeKey, async () => {
        const list = await ensureLoadedUnlocked(scopeKey);
        let changed = false;
        const now = clock();
        const updated = list.map((job) => {
          if (job.status === "running" && !activeControllers.has(job.jobId)) {
            changed = true;
            return {
              ...job,
              status: "disconnected" as const,
              updatedAt: now,
              completedAt: now,
              errorCode: "disconnected",
              errorMessage:
                "Background skill authoring worker was interrupted before completing.",
            };
          }
          return job;
        });
        if (changed) {
          jobsByScope.set(scopeKey, updated);
          await store.save(scopeKey, updated);
        }
        return updated;
      });
    },
    readJobs(sessionId) {
      return jobsByScope.get(scopeKeyOf(sessionId)) ?? [];
    },
    async dispose() {
      disposed = true;
      for (const { controller } of activeControllers.values()) {
        controller.abort(new Error("session disposed"));
      }
      activeControllers.clear();
      if (activeWorkers.size > 0) {
        await Promise.allSettled([...activeWorkers]);
      }
      if (scopeLocks.size > 0) {
        await Promise.allSettled([...scopeLocks.values()]);
      }
    },
  };
}

/**
 * Agent-facing learning tools and delivery helpers (F3a-T4).
 *
 * Tools only list or change opportunity state. Delivery carries facts only:
 * passive opportunities become ContextSignals for the next Run tail; severe
 * or escalated opportunities become composition-owned P5 events. Neither path
 * executes a Skill, writes the Registry, or chooses a goal.
 */

import type { ContextSignal } from "@ludens/core/context";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
} from "@ludens/core/events";
import type { SessionId } from "@ludens/core/protocol";
import type { SkillAuthorJobRecord } from "@ludens/core/skill-management";
import type { RegisteredTool } from "@ludens/core/tools";
import type { ToolPackageInput } from "@ludens/core/tool-packages";
import type {
  EvidenceRef,
  LearningDeliverable,
  LearningOpportunity,
  LearningOpportunityStatus,
  LearningSignalHub,
} from "@ludens/composition/learning-signals";

export const LEARNING_OPPORTUNITY_TOOL_NAMES = {
  opportunities: "learning__opportunities",
  flag: "learning__flag",
} as const;

export const LEARNING_EVENT_SOURCE_ID = "ludens.learning";
export const LEARNING_EVENT_SOURCE_EPOCH = "learning-v1";
export const LEARNING_TAIL_LIMIT = 3;
/** One drain may deliver up to this many; only the first three are shown. */
export const LEARNING_TAIL_DRAIN_LIMIT = 12;
export const LEARNING_NOTE_MAX_CHARS = 200;

export interface LearningToolsOptions {
  readonly hub: LearningSignalHub;
  readonly sessionKey: string;
  readonly clock?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEvidenceRef(value: unknown): EvidenceRef | null {
  if (!isRecord(value) || typeof value.type !== "string") {
    return null;
  }
  switch (value.type) {
    case "execution":
      return typeof value.executionId === "string" &&
        value.executionId.length > 0
        ? { type: "execution", executionId: value.executionId }
        : null;
    case "event":
      return typeof value.eventId === "string" && value.eventId.length > 0
        ? { type: "event", eventId: value.eventId }
        : null;
    case "world_revision":
      return typeof value.revision === "string" && value.revision.length > 0
        ? { type: "world_revision", revision: value.revision }
        : null;
    case "registry_mutation":
      return typeof value.mutationId === "string" &&
        value.mutationId.length > 0
        ? { type: "registry_mutation", mutationId: value.mutationId }
        : null;
    case "memory_record":
      return typeof value.recordId === "string" && value.recordId.length > 0
        ? { type: "memory_record", recordId: value.recordId }
        : null;
    default:
      return null;
  }
}

function failed(content: string, errorCode = "invalid_arguments") {
  return {
    status: "failed" as const,
    content,
    metadata: { errorCode },
  };
}

function opportunityView(opportunity: LearningOpportunity): Record<string, unknown> {
  return {
    opportunityId: opportunity.opportunityId,
    kind: opportunity.kind,
    key: opportunity.key,
    severity: opportunity.severity,
    occurrences: opportunity.occurrences,
    firstSeenAt: opportunity.firstSeenAt,
    lastSeenAt: opportunity.lastSeenAt,
    facts: opportunity.facts,
    evidenceRefs: opportunity.evidenceRefs,
    relatedSkills: opportunity.relatedSkills,
    status: opportunity.status,
    deliveryCount: opportunity.deliveryCount,
    ...(opportunity.snoozedUntil === undefined
      ? {}
      : { snoozedUntil: opportunity.snoozedUntil }),
  };
}

/** Creates the two Agent tools; both only change opportunity state. */
export function createLearningTools(
  options: LearningToolsOptions
): RegisteredTool[] {
  const clock = options.clock ?? Date.now;
  const opportunitiesTool: RegisteredTool = {
    name: LEARNING_OPPORTUNITY_TOOL_NAMES.opportunities,
    description:
      "List, read, snooze, dismiss, or mark one learning opportunity addressed. This only changes opportunity state; it does not execute a Skill or change your goal.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["list", "read", "snooze", "dismiss", "mark_addressed"],
        },
        opportunityId: { type: "string" },
        status: {
          type: "string",
          enum: ["open", "delivered", "snoozed", "dismissed", "addressed"],
        },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        until: { type: "string", description: "ISO timestamp." },
        reason: { type: "string" },
        evidenceRef: { type: "object" },
      },
      required: ["op"],
      additionalProperties: false,
    },
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 5_000,
    async handler(args) {
      const op = args.op;
      if (
        op !== "list" &&
        op !== "read" &&
        op !== "snooze" &&
        op !== "dismiss" &&
        op !== "mark_addressed"
      ) {
        return failed("op must be list, read, snooze, dismiss, or mark_addressed.");
      }
      const opportunityId = args.opportunityId;
      if (
        op !== "list" &&
        (typeof opportunityId !== "string" || opportunityId.length === 0)
      ) {
        return failed("opportunityId is required for this operation.");
      }
      if (op === "list") {
        const status = args.status;
        if (
          status !== undefined &&
          status !== "open" &&
          status !== "delivered" &&
          status !== "snoozed" &&
          status !== "dismissed" &&
          status !== "addressed"
        ) {
          return failed("status is invalid.");
        }
        const limit = args.limit ?? 50;
        if (typeof limit !== "number" || !Number.isSafeInteger(limit)) {
          return failed("limit must be an integer.");
        }
        const opportunities = await options.hub.list(options.sessionKey, {
          ...(status === undefined
            ? {}
            : { status: status as LearningOpportunityStatus }),
          limit,
        });
        return {
          status: "completed",
          content: JSON.stringify({
            op: "list",
            opportunities: opportunities.map(opportunityView),
          }),
          metadata: { count: opportunities.length },
        };
      }
      if (op === "read") {
        const opportunity = await options.hub.get(
          options.sessionKey,
          opportunityId as string
        );
        return opportunity === null
          ? failed("learning opportunity was not found.", "not_found")
          : {
              status: "completed",
              content: JSON.stringify(opportunityView(opportunity)),
              metadata: { opportunityId: opportunity.opportunityId },
            };
      }
      if (op === "snooze") {
        const until = args.until;
        if (typeof until !== "string") {
          return failed("until must be an ISO timestamp.");
        }
        const untilMs = Date.parse(until);
        if (!Number.isFinite(untilMs)) {
          return failed("until must be an ISO timestamp.");
        }
        const updated = await options.hub.snooze(
          options.sessionKey,
          opportunityId as string,
          untilMs,
          clock()
        );
        return {
          status: "completed",
          content: JSON.stringify(opportunityView(updated)),
          metadata: { opportunityId: updated.opportunityId },
        };
      }
      if (op === "dismiss") {
        const reason = args.reason;
        if (typeof reason !== "string" || reason.length === 0) {
          return failed("reason is required.");
        }
        const updated = await options.hub.dismiss(
          options.sessionKey,
          opportunityId as string,
          reason,
          clock()
        );
        return {
          status: "completed",
          content: JSON.stringify(opportunityView(updated)),
          metadata: { opportunityId: updated.opportunityId },
        };
      }
      const evidenceRef = parseEvidenceRef(args.evidenceRef);
      if (evidenceRef === null) {
        return failed("evidenceRef is required and must be a known reference.");
      }
      const updated = await options.hub.markAddressed(
        options.sessionKey,
        opportunityId as string,
        evidenceRef,
        clock()
      );
      return {
        status: "completed",
        content: JSON.stringify(opportunityView(updated)),
        metadata: { opportunityId: updated.opportunityId },
      };
    },
  };

  const flagTool: RegisteredTool = {
    name: LEARNING_OPPORTUNITY_TOOL_NAMES.flag,
    description:
      "Record a fact you consider worth learning from, with evidence references. It creates a learning opportunity; it does not execute a Skill or change your goal.",
    parameters: {
      type: "object",
      properties: {
        note: {
          type: "string",
          minLength: 1,
          maxLength: LEARNING_NOTE_MAX_CHARS,
        },
        evidenceRefs: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "object" },
        },
        remindInSeconds: { type: "integer", minimum: 1, maximum: 3_600 },
      },
      required: ["note", "evidenceRefs"],
      additionalProperties: false,
    },
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 5_000,
    async handler(args) {
      const note = args.note;
      if (
        typeof note !== "string" ||
        note.length === 0 ||
        note.length > LEARNING_NOTE_MAX_CHARS
      ) {
        return failed(
          `note must be 1 to ${LEARNING_NOTE_MAX_CHARS} characters.`
        );
      }
      if (!Array.isArray(args.evidenceRefs) || args.evidenceRefs.length === 0) {
        return failed("evidenceRefs must contain 1 to 10 references.");
      }
      const evidenceRefs = args.evidenceRefs.map(parseEvidenceRef);
      if (evidenceRefs.some((entry) => entry === null)) {
        return failed("every evidenceRef must be a known reference.");
      }
      const remindInSeconds = args.remindInSeconds;
      if (
        remindInSeconds !== undefined &&
        (typeof remindInSeconds !== "number" ||
          !Number.isSafeInteger(remindInSeconds) ||
          remindInSeconds < 1 ||
          remindInSeconds > 3_600)
      ) {
        return failed("remindInSeconds must be an integer between 1 and 3600.");
      }
      const now = clock();
      const created = await options.hub.flag(
        options.sessionKey,
        {
          note,
          evidenceRefs: evidenceRefs as EvidenceRef[],
          ...(remindInSeconds === undefined
            ? {}
            : { remindAt: now + remindInSeconds * 1_000 }),
        },
        now
      );
      return {
        status: "completed",
        content: JSON.stringify(opportunityView(created)),
        metadata: { opportunityId: created.opportunityId },
      };
    },
  };

  return [opportunitiesTool, flagTool];
}

/** Progressive-disclosure metadata for the learning tools. */
export function createLearningToolPackage(): ToolPackageInput {
  return {
    manifest: {
      id: "learning",
      version: "1.0.0",
      title: "Learning opportunities",
      description:
        "List or change learning opportunity state and flag facts worth learning from.",
      tags: ["learning", "opportunity"],
      toolNames: Object.values(LEARNING_OPPORTUNITY_TOOL_NAMES),
      quickGuide:
        "learning__opportunities lists or changes one opportunity's state. learning__flag records a fact with evidence references. Neither executes a Skill.",
      documents: [],
    },
    documents: [],
  };
}

type PassiveLearningContextSignal = ContextSignal & { readonly opportunity?: LearningOpportunity };

/**
 * Passive opportunities become fact-only ContextSignals for the next Run
 * tail. At most three are shown; the rest remain delivered but hidden.
 */
export function learningContextSignals(
  deliverables: readonly LearningDeliverable[],
  clock: () => number
): PassiveLearningContextSignal[] {
  const shown = deliverables.slice(0, LEARNING_TAIL_LIMIT);
  const signals: PassiveLearningContextSignal[] = shown.map(({ opportunity }) => {
    const evidence = opportunity.evidenceRefs.map(({ type, ...ref }) =>
      `${type}:${Object.values(ref)[0]}`
    );
    const facts = Object.entries(opportunity.facts).slice(0, 5).map(([name, value]) =>
      `${name}=${String(value).replace(/\s+/g, " ").slice(0, 100)}`
    );
    const skills = opportunity.relatedSkills.map(ref => `${ref.namespace}/${ref.skillId}@${ref.version}`);
    return {
      id: `learning:${opportunity.opportunityId}`,
      kind: "event",
      source: "learning_opportunity",
      summary: [
        `[${opportunity.kind}] (${opportunity.opportunityId})`,
        `${opportunity.severity}, occurrences=${opportunity.occurrences}`,
        ...facts,
        ...skills,
        ...evidence.slice(0, 3),
        opportunity.kind === "repeated_success_sequence"
          ? "Options: inspect (learning__opportunities read) / skill__sequence / skill__author / skill__manage"
          : "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__set",
      ].join(" | "),
      opportunity,
      references: evidence,
      createdAt: clock(),
    };
  });
  if (deliverables.length > LEARNING_TAIL_LIMIT) {
    signals.push({
      id: "learning:additional-count",
      kind: "event",
      source: "learning_opportunity",
      summary: `Additional learning opportunities: ${deliverables.length - LEARNING_TAIL_LIMIT}`,
      createdAt: clock(),
    });
  }
  return signals;
}

export interface LearningEventSource {
  readonly source: GameEventSource;
  normalizerFor(sessionId: SessionId): GameEventNormalizer;
  /** Sends one severe/escalated opportunity to subscribed P5 ingress. */
  emit(deliverable: LearningDeliverable): boolean;
  /** Sends one terminal asynchronous `skill__author` subagent result to P5 ingress. */
  emitSkillAuthorResult(record: SkillAuthorJobRecord): boolean;
}

export interface LearningEventSourceOptions {
  readonly gameId: string;
  readonly clock?: () => number;
  /** Optional factual list of loadable tool-package IDs in this Session. */
  readonly availableToolPackages?: readonly string[];
}

/**
 * A composition-owned P5 source for severe/escalated opportunities. The
 * first occurrence of a severe opportunity requests a deliberate wakeup.
 * Repeated severe and escalated non-severe opportunities request a fast wakeup.
 */
export function createLearningEventSource(
  options: LearningEventSourceOptions
): LearningEventSource {
  const clock = options.clock ?? Date.now;
  const availableToolPackages =
    options.availableToolPackages === undefined
      ? []
      : [
          ...new Set(
            options.availableToolPackages
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0)
          ),
        ];
  const listeners = new Set<(raw: unknown) => void>();
  let sequence = 0;
  const source: GameEventSource = {
    id: LEARNING_EVENT_SOURCE_ID,
    capabilities: {
      sourceEpoch: LEARNING_EVENT_SOURCE_EPOCH,
      supportsReplay: false,
    },
    async subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const buildSignal = (
    sessionId: SessionId,
    raw: unknown
  ): GameSignal | null => {
    if (!isRecord(raw)) {
      return null;
    }
    const sequenceValue =
      typeof raw.sequence === "number" ? raw.sequence : 0;
    if (isRecord(raw.skillAuthorResult)) {
      const job = raw.skillAuthorResult as unknown as SkillAuthorJobRecord;
      if (typeof job.jobId !== "string" || typeof job.status !== "string") {
        return null;
      }
      const eventType =
        job.status === "completed"
          ? "ludens.skill_author.completed"
          : "ludens.skill_author.failed";
      return {
        id: `skill_author:${job.jobId}:${sequenceValue}`,
        sessionId,
        gameId: options.gameId,
        source: LEARNING_EVENT_SOURCE_ID,
        category: "learning",
        type: eventType,
        urgency: "normal",
        summary: JSON.stringify({
          jobId: job.jobId,
          mode: job.mode,
          status: job.status,
          ...(job.status === "completed"
            ? {}
            : {
                outcomeFact: "No validated candidate was delivered as a completed result. This job is insufficient evidence to mark a related learning opportunity addressed. You may retry skill__author with adjusted scope.",
              }),
          ...(job.candidateRef === undefined
            ? {}
            : { candidateRef: job.candidateRef }),
          ...(job.validationStatus === undefined
            ? {}
            : { validationStatus: job.validationStatus }),
          ...(job.summary === undefined ? {} : { summary: job.summary }),
          ...(job.inputHint === undefined ? {} : { inputHint: job.inputHint }),
          ...(job.trialSuggestion === undefined
            ? {}
            : { trialSuggestion: job.trialSuggestion }),
          ...(job.errorCode === undefined ? {} : { errorCode: job.errorCode }),
          ...(job.errorMessage === undefined
            ? {}
            : { errorMessage: job.errorMessage }),
        }),
        timestamp: clock(),
        payload: null,
        sourceEpoch: LEARNING_EVENT_SOURCE_EPOCH,
        sourceEventId: String(sequenceValue),
        sequence: sequenceValue,
        handlingHint: "fast_wakeup",
      };
    }
    if (!isRecord(raw.deliverable)) {
      return null;
    }
    const deliverable = raw.deliverable as unknown as LearningDeliverable;
    if (!isRecord(deliverable.opportunity)) {
      return null;
    }
    const opportunity = deliverable.opportunity;
    return {
      id: `learning:${opportunity.opportunityId}:${sequenceValue}`,
      sessionId,
      gameId: options.gameId,
      source: LEARNING_EVENT_SOURCE_ID,
      category: "learning",
      type: "ludens.learning.opportunity",
      urgency: opportunity.severity === "severe" ? "critical" : "high",
      summary: JSON.stringify({
        opportunityId: opportunity.opportunityId,
        kind: opportunity.kind,
        key: opportunity.key,
        severity: opportunity.severity,
        occurrences: opportunity.occurrences,
        facts: opportunity.facts,
        evidenceRefs: opportunity.evidenceRefs,
        relatedSkills: opportunity.relatedSkills,
        ...(availableToolPackages.length === 0
          ? {}
          : { availableToolPackages }),
      }),
      timestamp: clock(),
      payload: null,
      sourceEpoch: LEARNING_EVENT_SOURCE_EPOCH,
      sourceEventId: String(sequenceValue),
      sequence: sequenceValue,
      handlingHint:
        opportunity.severity === "severe" && opportunity.occurrences <= 1
          ? "deliberate_wakeup"
          : "fast_wakeup",
    };
  };
  return {
    source,
    normalizerFor(sessionId) {
      return {
        normalize(raw) {
          return buildSignal(sessionId, raw);
        },
      };
    },
    emit(deliverable) {
      if (listeners.size === 0) {
        return false;
      }
      sequence += 1;
      const raw = { deliverable, sequence };
      for (const listener of listeners) {
        listener(raw);
      }
      return true;
    },
    emitSkillAuthorResult(record) {
      if (listeners.size === 0) {
        return false;
      }
      sequence += 1;
      const raw = { skillAuthorResult: record, sequence };
      for (const listener of listeners) {
        listener(raw);
      }
      return true;
    },
  };
}

/**
 * Agent-facing learning tools and delivery helpers (F3a-T4).
 *
 * Passive opportunities feed background triage or the next Run tail. Severe
 * or escalated opportunities become composition-owned P5 events.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import type { ContextSignal } from "@ludensagent/core/context";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
} from "@ludensagent/core/events";
import type {
  MindMessage,
  ReasoningRequest,
  SessionId,
} from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { SkillAuthorJobRecord, SkillAuthorSubagentHandle } from "@ludensagent/core/skill-management";
import {
  createToolDispatcher,
  createToolRegistry,
  type RegisteredTool,
} from "@ludensagent/core/tools";
import type { ToolPackageInput } from "@ludensagent/core/tool-packages";
import { skillKeyOf } from "@ludensagent/composition/learning-detectors";
import {
  coveredLearningSkillRefs,
  matchesLearningDependencies,
  supportsLearningDependencyMatching,
} from "@ludensagent/composition/learning-signals";
import type {
  EvidenceRef,
  LearningDeliverable,
  LearningOpportunity,
  LearningOpportunityStatus,
  LearningSignalHub,
} from "@ludensagent/composition/learning-signals";

export const LEARNING_OPPORTUNITY_TOOL_NAMES = {
  opportunities: "learning__opportunities",
  flag: "learning__flag",
} as const;

export const LEARNING_EVENT_SOURCE_ID = "ludens.learning";
export const LEARNING_EVENT_SOURCE_EPOCH = "learning-v1";
export const LEARNING_TAIL_LIMIT = 3;
/** Maximum number of passive opportunities delivered in one drain. */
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

const OPPORTUNITY_GUIDANCE: Partial<Record<LearningOpportunity["kind"], string>> = {
  untried_candidate: "Trial option: skill__execute with the exact candidateRef, then skill__manage(promote_after_trial) with executionId.",
  repeated_success_sequence: "Options: inspect (learning__opportunities read) / skill__sequence / skill__author / skill__manage",
  repeated_preemption: "Options: inspect (learning__opportunities read) / reflex__list / reflex__clear / skill__author / skill__manage",
  recurring_failure: "Diagnose preconditions, inputs, or local terrain/state before treating a base Skill failure as a blanket ban; inspect (learning__opportunities read) / resource__query / adjust method or dismiss",
  skill_thrash: "Break oscillation by diagnosing the shared blocker or changing preconditions/method rather than banning a general capability; inspect (learning__opportunities read) / dismiss",
};

function skillCoverageDetails(summary?: string, inputHint?: string): string {
  return [
    summary?.slice(0, 160),
    inputHint && `Input: ${inputHint.slice(0, 140)}`,
  ].filter(Boolean).join(" ");
}

/**
 * Returns the detector's bounded-window count when the detector reports one.
 * Detectors that do not expose a windowed count leave `facts` without an
 * `occurrences` entry, so a caller must fall back to the lifetime count.
 */
function windowedOccurrences(facts: LearningOpportunity["facts"]): number | null {
  const value = facts.occurrences;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Passive opportunities become fact-only ContextSignals for the next Run
 * tail. Candidate trials require the main Agent's tools and retain their
 * exact references even when the general opportunity tail is full.
 */
export function learningContextSignals(
  deliverables: readonly (LearningDeliverable & { readonly matchingDerivedSkill?: string })[],
  clock: () => number
): PassiveLearningContextSignal[] {
  const shown = deliverables.filter(({ opportunity }, index) =>
    index < LEARNING_TAIL_LIMIT || opportunity.kind === "untried_candidate");
  const signals: PassiveLearningContextSignal[] = shown.map(({ opportunity, matchingDerivedSkill }) => {
    const evidence = opportunity.evidenceRefs.map(({ type, ...ref }) =>
      `${type}:${Object.values(ref)[0]}`
    );
    // A detector's windowed `occurrences` fact is the current activity count;
    // the opportunity's own `occurrences` accumulates for the Session's
    // lifetime. Show the windowed count once and drop the duplicate fact so
    // the Agent never reads a stale lifetime total as current recurrence.
    const recent = windowedOccurrences(opportunity.facts);
    const facts = Object.entries(opportunity.facts)
      .filter(([name]) => recent === null || name !== "occurrences")
      .slice(0, 5)
      .map(([name, value]) =>
        `${name}=${String(value).replace(/\s+/g, " ").slice(0, 100)}`
      );
    const untried = opportunity.kind === "untried_candidate";
    const skills = opportunity.relatedSkills.map(ref =>
      untried ? skillKeyOf(ref) : `${ref.namespace}/${ref.skillId}@${ref.version}`);
    const guidance = OPPORTUNITY_GUIDANCE[opportunity.kind] ??
      "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__design";
    return {
      id: `learning:${opportunity.opportunityId}`,
      kind: "event",
      source: "learning_opportunity",
      summary: [
        `[${opportunity.kind}] (${opportunity.opportunityId})`,
        recent === null
          ? `${opportunity.severity}, occurrences=${opportunity.occurrences}`
          : `${opportunity.severity}, recent=${recent}`,
        ...facts,
        ...skills,
        matchingDerivedSkill,
        (untried || opportunity.kind === "repeated_preemption" || matchingDerivedSkill === undefined) && guidance,
      ].filter(Boolean).join(" | "),
      opportunity,
      references: evidence.slice(0, 3),
      createdAt: clock(),
    };
  });
  if (deliverables.length > shown.length) {
    signals.push({
      id: "learning:additional-count",
      kind: "event",
      source: "learning_opportunity",
      summary: `Additional learning opportunities: ${deliverables.length - shown.length}`,
      createdAt: clock(),
    });
  }
  return signals;
}

export interface LearningTriageSubagentOptions {
  readonly model: ModelProvider;
  readonly modelName: string;
  readonly reasoning?: ReasoningRequest;
  readonly sessionId: SessionId;
  readonly learningOpportunitiesTool: RegisteredTool;
  readonly skillAuthorTool: SkillAuthorSubagentHandle["tool"];
  readonly capabilityListTool: RegisteredTool;
  readonly hasActiveAuthorJob: () => boolean;
  readonly onMainAgentSignal?: (signal: ContextSignal) => void;
  readonly clock?: () => number;
  readonly cooldownMs?: number;
  readonly authorJobCooldownMs?: number;
  readonly maxModelCalls?: number;
  readonly onError?: (error: unknown) => void;
  readonly onRunFinished?: (result: {
    readonly status: "completed" | "failed" | "aborted";
    readonly modelCalls: number;
    readonly toolCalls: number;
    readonly opportunityIds: readonly string[];
  }) => void;
}

export interface LearningTriageSubagent {
  canTrigger(): boolean;
  trigger(opportunities: readonly LearningOpportunity[]): boolean;
  isRunning(): boolean;
  dispose(): Promise<void>;
}

export function createLearningTriageSubagent(
  options: LearningTriageSubagentOptions
): LearningTriageSubagent {
  const clock = options.clock ?? Date.now;
  const cooldownMs = options.cooldownMs ?? 20 * 60_000;
  const authorJobCooldownMs = options.authorJobCooldownMs ?? 30 * 60_000;
  if (!Number.isFinite(authorJobCooldownMs) || authorJobCooldownMs < 0) {
    throw new RangeError("authorJobCooldownMs must be finite and non-negative.");
  }
  const maxModelCalls = options.maxModelCalls ?? 4;
  const active = new AbortController();
  let worker: Promise<void> | undefined;
  let lastCompletedAt: number | null = null;
  let lastAuthorJobStartedAt: number | null = null;
  const authorCooldownNotice = () => {
    if (lastAuthorJobStartedAt === null) return undefined;
    const remaining = authorJobCooldownMs - (clock() - lastAuthorJobStartedAt);
    if (remaining > 0) {
      return `Background skill authoring cooldown is active (${remaining} ms remaining). Opportunity review and explicit main-Agent skill__author requests remain available.`;
    }
  };
  const canTrigger = (): boolean =>
    !active.signal.aborted &&
    worker === undefined &&
    (lastCompletedAt === null || clock() - lastCompletedAt >= cooldownMs) &&
    !options.hasActiveAuthorJob();

  const notifyMainAgent = (opportunity: LearningOpportunity, matchingDerivedSkill?: string) => {
    if (active.signal.aborted || !options.onMainAgentSignal) return;
    const [signal] = learningContextSignals([{ delivery: "passive", opportunity, matchingDerivedSkill }], clock);
    options.onMainAgentSignal(signal);
  };
  const readCoverage = () => {
    const catalog = options.skillAuthorTool.listDerivedSkillCoverage;
    if (!catalog) return;
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(5_000)]);
    return Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return catalog(options.sessionId, signal);
      }),
      once(signal, "abort").then(() => []),
    ]).catch(error => {
      if (!signal.aborted) options.onError?.(error);
      return [];
    });
  };

  return {
    canTrigger,
    trigger(opportunities) {
      if (active.signal.aborted) return false;
      const background = opportunities.filter((opportunity) => opportunity.kind !== "untried_candidate");
      const reminders = opportunities.filter(opportunity => opportunity.kind === "untried_candidate");
      for (const opportunity of reminders) notifyMainAgent(opportunity);
      const runBackground = background.length > 0 && canTrigger();
      const matchBackground = runBackground && background.some(item => supportsLearningDependencyMatching(item.kind));
      const enrichReminders = reminders.length > 0 && options.onMainAgentSignal !== undefined;
      const coverageLoaded = options.skillAuthorTool.listDerivedSkillCoverage !== undefined;
      // Triage needs the derived-skill catalog even when dependency matching is
      // not applicable, so it can enforce Curator discipline guardrails.
      const coverage = runBackground || enrichReminders ? readCoverage() : undefined;
      if (enrichReminders && coverage) {
        void coverage.then(skills => {
          const candidates = new Map(skills
            .filter(skill => skill.status === "validated")
            .map(skill => [skillRefKey(skill.ref), skill]));
          for (const opportunity of reminders) {
            const match = opportunity.relatedSkills
              .map(ref => candidates.get(skillRefKey(ref)))
              .find(skill => skill !== undefined);
            const details = match && skillCoverageDetails(match.summary, match.inputHint);
            if (details) notifyMainAgent(opportunity, details);
          }
        }).catch(() => {
          // A reminder observer may fail after the base signal was delivered.
        });
      }
      if (!runBackground) return false;
      const opportunityIds = background.map((item) => item.opportunityId);
      worker = Promise.resolve().then(async () => {
        let status: "completed" | "failed" | "aborted" = "completed";
        let modelCalls = 0;
        let toolCalls = 0;
        try {
          const matchingSkills = new Map<string, string>();
          const derivedSkillIds = new Set<string>();
          if (coverage) {
            const skills = await coverage;
            active.signal.throwIfAborted();
            for (const skill of skills) {
              derivedSkillIds.add(skill.ref.skillId);
              derivedSkillIds.add(`${skill.ref.namespace}/${skill.ref.skillId}`);
            }
            if (matchBackground) {
              for (const opportunity of background) {
                const matches = skills.filter((skill) =>
                  matchesLearningDependencies(opportunity, skill.dependencies, skill.lineageSources)
                );
                const match = matches.find((skill) =>
                  coveredLearningSkillRefs(skill.dependencies, skill.lineageSources).size === opportunity.relatedSkills.length
                ) ?? matches.find((skill) => skill.status === "active") ?? matches[0];
                if (!match) continue;
                const { ref } = match;
                const candidate = match.status === "validated";
                const name = candidate ? skillKeyOf(ref) : `${ref.namespace}/${ref.skillId}@${ref.version}`;
                const description = [
                  `${match.status} derived skill ${name} covers the observed skill references.`,
                  skillCoverageDetails(match.summary, match.inputHint),
                  candidate && "Trial option: skill__execute with exact candidateRef, then skill__manage(promote_after_trial) with executionId.",
                ].filter(Boolean).join(" ");
                matchingSkills.set(opportunity.opportunityId, description);
                notifyMainAgent(opportunity, description);
              }
            }
          }
          const normalizeSkillIdentifier = (value: string): string => {
            const withoutVersion = (value.split("@")[0] ?? value).split("#")[0] ?? value;
            return withoutVersion.replace(":", "/");
          };
          const referencesDerivedSkill = (value: string): boolean =>
            derivedSkillIds.has(normalizeSkillIdentifier(value));
          const baseOnlyBlockedReason = (opportunity: LearningOpportunity): string | undefined => {
            const relatedIsDerived = opportunity.relatedSkills.some(ref =>
              referencesDerivedSkill(`${ref.namespace}/${ref.skillId}`)
            );
            const singleSkillFailure =
              opportunity.kind === "recurring_failure" ||
              opportunity.kind === "skill_underperforming" ||
              opportunity.kind === "skill_thrash" ||
              opportunity.kind === "effect_reverted";
            if (singleSkillFailure && opportunity.relatedSkills.length > 0 && !relatedIsDerived) {
              return "Triage cannot start skill__author to wrap a single base-skill failure or thrash signal. Dismiss or snooze it so the main Agent handles environment/strategy adaptation.";
            }
            if (
              opportunity.kind === "repeated_success_sequence" &&
              opportunity.facts.pattern === "single_skill_batch" &&
              !relatedIsDerived
            ) {
              return "Single base-skill batch repetition is not a multi-step capability gap; dismiss or snooze it instead of creating a thin wrapper.";
            }
            return undefined;
          };
          const runId = `run_triage_${randomUUID()}`;
          const registry = createToolRegistry();
          const learning = options.learningOpportunitiesTool;
          const capability = options.capabilityListTool;
          const author = options.skillAuthorTool;
          let searchedCapabilities = false;
          let authorStartInvoked = false;
          registry.register({
            ...learning,
            async handler(args, context) {
              if (args.op !== "read" && args.op !== "snooze" && args.op !== "dismiss") {
                return failed("Triage can only read, snooze, or dismiss learning opportunities.");
              }
              if (
                typeof args.opportunityId !== "string" ||
                !opportunityIds.includes(args.opportunityId)
              ) {
                return failed("Triage can only review opportunities provided in this run.");
              }
              return learning.handler(args, context);
            },
          });
          registry.register({
            ...capability,
            async handler(args, context) {
              const result = await capability.handler(args, context);
              searchedCapabilities ||= result.status === "completed";
              return result;
            },
          });
          registry.register({
            ...author,
            parameters: {
              ...author.parameters,
              properties: {
                ...(isRecord(author.parameters.properties) ? author.parameters.properties : {}),
                opportunityId: { type: "string", description: "Opportunity that motivated this background job." },
                coverageGap: { type: "string", description: "Specific requirement the matching derived skill leaves unmet." },
              },
            },
            async handler(args, context) {
              if (args.operation !== undefined && args.operation !== "start") {
                return failed("Triage can only start an authoring job.");
              }
              if (authorStartInvoked) {
                return failed("This triage run already invoked its one authoring job start.");
              }
              const cooldown = authorCooldownNotice();
              if (cooldown) return failed(cooldown);
              if (args.mode !== "derive" && args.mode !== "revise" && args.mode !== "merge") {
                return failed("Triage can only derive, revise, or merge skills.");
              }
              if (!searchedCapabilities) {
                return failed("Check existing skills via capability__list before starting an authoring job.");
              }
              const resolvedOpportunityId =
                args.opportunityId ?? (opportunityIds.length === 1 ? opportunityIds[0] : undefined);
              if (coverageLoaded) {
                if (args.mode === "revise") {
                  const requestedTargets = [
                    ...(Array.isArray(args.targetSkills)
                      ? args.targetSkills.filter((entry): entry is string => typeof entry === "string")
                      : []),
                    ...(typeof args.desiredSkillId === "string" ? [args.desiredSkillId] : []),
                  ];
                  if (!requestedTargets.some(referencesDerivedSkill)) {
                    return failed("Triage can only revise existing derived skills, not immutable base skills. Dismiss/snooze base-skill failures or derive a multi-step reusable workflow.");
                  }
                }
                if (
                  args.opportunityId !== undefined &&
                  (typeof args.opportunityId !== "string" || !opportunityIds.includes(args.opportunityId))
                ) {
                  return failed("Identify one of the supplied opportunityIds for this authoring request.");
                }
                if (
                  resolvedOpportunityId === undefined &&
                  background.some((item) => baseOnlyBlockedReason(item) !== undefined)
                ) {
                  return failed("Identify the supplied opportunityId for this authoring request when non-authorable base-skill opportunities are present.");
                }
                const motivating =
                  typeof resolvedOpportunityId === "string"
                    ? background.find((item) => item.opportunityId === resolvedOpportunityId)
                    : undefined;
                if (motivating) {
                  const blockedReason = baseOnlyBlockedReason(motivating);
                  if (blockedReason) {
                    return failed(blockedReason);
                  }
                }
              }
              if (options.hasActiveAuthorJob()) {
                return failed("A skill authoring job is already active.");
              }
              const { opportunityId: _opportunityId, coverageGap, ...request } = args;
              if (matchingSkills.size > 0) {
                if (typeof resolvedOpportunityId !== "string" || !opportunityIds.includes(resolvedOpportunityId)) {
                  return failed("Identify the supplied opportunityId for this authoring request.");
                }
                const existing = matchingSkills.get(resolvedOpportunityId);
                if (existing && (typeof coverageGap !== "string" || !coverageGap.trim())) {
                  return failed(`${existing} State the specific uncovered requirement in coverageGap to start a distinct authoring job.`);
                }
              }
              if (typeof coverageGap === "string" && coverageGap.trim()) {
                if (typeof request.intent !== "string" || !request.intent.trim()) {
                  return failed("intent must be a non-empty string");
                }
                const intent = `${request.intent.trim()}\nRequested difference: ${coverageGap.trim()}`;
                if (author.maxIntentChars !== undefined && intent.length > author.maxIntentChars) {
                  return failed(`Shorten intent and coverageGap to fit the ${author.maxIntentChars}-character author brief.`);
                }
                request.intent = intent;
              }
              authorStartInvoked = true;
              const result = await author.handler(request, context);
              if (result.status === "completed") lastAuthorJobStartedAt = clock();
              return result;
            },
          });
          const dispatcher = createToolDispatcher({
            registry,
            accessPolicy: {
              async check({ tool }) {
                return tool.permissions.length === 0
                  ? { allowed: true }
                  : {
                      allowed: false,
                      code: "permission_denied",
                      reason: "Triage has no additional tool permissions.",
                    };
              },
            },
          });
          const tools = registry.definitions({ order: "registration" });
          const messages: MindMessage[] = [];
          const append = (message: Omit<MindMessage, "id" | "createdAt">) => {
            messages.push({
              ...message,
              id: `msg_${runId}_${messages.length}`,
              createdAt: clock(),
            });
          };
          append({
            role: "system",
            content: [
              "You triage learning asynchronously in the background. Your only tools are learning__opportunities, capability__list, and skill__author. You cannot execute game actions or alter the main Agent's goals or workspace.",
              "Review the supplied opportunities as facts. Dismiss transient or obsolete noise with learning__opportunities({ op: 'dismiss', opportunityId, reason }). Snooze items that need more evidence with learning__opportunities({ op: 'snooze', opportunityId, until: ISO timestamp }).",
              "A repeated_preemption opportunity reports how many standing-order triggers interrupted active work and how many executions they cancelled. The main Agent decides whether to change its standing orders.",
              "Curator discipline: dismiss or snooze single base-skill failures. Base Skills are adapter-backed and immutable; recurring_failure, skill_thrash, and effect_reverted on base skills are environment/adapter facts for main-Agent memory, NOT targets for *_reliable or *_robust wrappers, and single_skill_batch repetition of one base Skill is equally forbidden. Start skill__author ONLY for: (1) maintaining existing derived skills (revise a failing derived skill, merge overlapping derived skills); or (2) deriving a genuine reusable multi-step workflow from a repeated_success_sequence that combines multiple distinct capabilities (distinctSkills >= 2, including recurring_workflow and cross_run_cycle patterns and repeatable 2+ step workflows spanning two or more distinct Skills across runs) and is not already covered. A workflow combining two or more distinct capabilities is NOT a thin wrapper merely because it has only two steps; never author a thin wrapper around a single base Skill. Check capability__list for existing base or derived skills first. At most one background job per run via skill__author({ mode: 'derive' | 'revise' | 'merge', intent, targetSkills?, desiredSkillId? }); after starting it, snooze the opportunity for about 10 minutes. Validated candidates notify the main Agent automatically.",
              "A matchingDerivedSkill shares the observed dependencies. If it covers this pattern, snooze that opportunity until coveredPatternSnoozeUntil. If a requirement remains unmet, give the opportunityId and specific coverageGap when starting an author job.",
              `Finish within ${maxModelCalls} model turns.`,
            ].join("\n"),
          });
          append({
            role: "user",
            content: JSON.stringify({
              now: new Date(clock()).toISOString(),
              backgroundAuthorCooldown: authorCooldownNotice(),
              opportunities: background.map(item => ({ ...opportunityView(item), matchingDerivedSkill: matchingSkills.get(item.opportunityId) })),
              ...(matchingSkills.size > 0 && { coveredPatternSnoozeUntil: new Date(clock() + 6 * 60 * 60_000).toISOString() }),
            }),
          });
          while (modelCalls < maxModelCalls) {
            active.signal.throwIfAborted();
            const signal = AbortSignal.any([active.signal, AbortSignal.timeout(90_000)]);
            modelCalls += 1;
            let onAbort: (() => void) | undefined;
            const interrupted = new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener("abort", onAbort, { once: true });
            });
            const response = await Promise.race([
              interrupted,
              Promise.resolve().then(() => {
                signal.throwIfAborted();
                return options.model.generate(
                  {
                    requestId: `mcall_${runId}_${modelCalls}`,
                    model: options.modelName,
                    messages: [...messages],
                    tools,
                    maxOutputTokens: 2_048,
                    ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
                    metadata: { subagent: "learning_triage", sessionId: options.sessionId },
                  },
                  signal
                );
              }),
            ]).finally(() => {
              if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
            });
            active.signal.throwIfAborted();
            if (response.finishReason === "error") {
              throw new Error("Learning triage model returned an error.");
            }
            const calls = response.toolCalls ?? [];
            if (calls.length === 0) break;
            append({
              role: "assistant",
              content: response.content ?? "",
              ...(response.reasoningContent === undefined ? {} : { reasoningContent: response.reasoningContent }),
              toolCalls: calls,
            });
            const results = await dispatcher.dispatch(calls, {
              sessionId: options.sessionId,
              runId,
              turnId: `turn_${runId}_${modelCalls}`,
              signal: active.signal,
            });
            active.signal.throwIfAborted();
            toolCalls += results.length;
            for (const result of results) {
              append({
                role: "tool",
                toolCallId: result.callId,
                content: result.content,
                metadata: { toolResultStatus: result.status },
              });
            }
          }
        } catch (error) {
          status = active.signal.aborted ? "aborted" : "failed";
          if (status === "failed") options.onError?.(error);
        } finally {
          lastCompletedAt = clock();
          worker = undefined;
          options.onRunFinished?.({ status, modelCalls, toolCalls, opportunityIds });
        }
      }).catch(() => {
        // Observer failures must not escape a detached worker.
      });
      return true;
    },
    isRunning: () => worker !== undefined,
    async dispose() {
      active.abort();
      await worker;
    },
  };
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
      const ref = job.candidateRef;
      const compact = (text: string, limit: number) => text.length <= limit
        ? text
        : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
      const candidate = ref === undefined
        ? "none"
        : compact(`${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`, 235);
      const validation = job.validationStatus ?? "unknown";
      const inputs = job.requiredInputKeys === undefined
        ? `Input hint: ${compact(job.inputHint ?? "see candidate inputContract", 140)}`
        : `Required inputs: ${compact(job.requiredInputKeys.join(", ") || "none", 140)}`;
      const completed = job.status === "completed";
      const trialReady = completed && ref !== undefined && (validation === "passed" || validation === "valid");
      const details = {
        jobId: job.jobId,
        mode: job.mode,
        status: job.status,
        validation,
        ...(ref === undefined ? {} : { candidateRef: ref, skillId: ref.skillId, version: ref.version }),
        ...(job.errorCode === undefined ? {} : { errorCode: job.errorCode }),
      };
      const prose = {
        ...(job.summary === undefined ? {} : { summary: job.summary }),
        ...(job.inputHint === undefined ? {} : { inputHint: job.inputHint }),
        ...(job.trialSuggestion === undefined ? {} : { trialSuggestion: job.trialSuggestion }),
        ...(job.errorMessage === undefined ? {} : { errorMessage: job.errorMessage }),
      };
      let payload: Record<string, unknown> = { ...details, ...prose };
      if (Buffer.byteLength(JSON.stringify(payload)) > 12_000) {
        const abbreviated = Object.fromEntries(
          Object.entries(prose).map(([key, value]) => [key, compact(value, 320)])
        );
        payload = { ...details, ...abbreviated, detailsTruncated: true };
        if (Buffer.byteLength(JSON.stringify(payload)) > 12_000) {
          payload = {
            jobId: job.jobId, mode: job.mode, status: job.status, validation: compact(validation, 24),
            ...abbreviated, detailsTruncated: true,
            refLookup: "Read the full job via skill__author({operation:'status', jobId}).",
          };
        }
      }
      const summary = [
        `skill__author ${compact(job.jobId, 60)} ${job.status}. candidateRef=${payload.refLookup ?? candidate}, validation=${compact(validation, 24)}.`,
        trialReady
          ? `${inputs}. Trial via skill__execute, then skill__manage(promote_after_trial) with ref and executionId.`
          : completed
            ? compact(job.summary ?? "Authoring review completed.", 160)
            : `${compact(job.errorCode ?? job.status, 40)}: ${compact(job.errorMessage ?? "Incomplete handoff", 70)}. Insufficient evidence to mark a related learning opportunity addressed.`,
      ].join(" ");
      return {
        id: `skill_author:${job.jobId}:${sequenceValue}`,
        sessionId,
        gameId: options.gameId,
        source: LEARNING_EVENT_SOURCE_ID,
        category: "learning",
        type: eventType,
        urgency: "normal",
        summary: compact(summary, 600),
        timestamp: clock(),
        payload,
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
    const recent = windowedOccurrences(opportunity.facts);
    const summaryFacts =
      recent === null
        ? opportunity.facts
        : Object.fromEntries(
            Object.entries(opportunity.facts).filter(([name]) => name !== "occurrences")
          );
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
        ...(recent === null
          ? { occurrences: opportunity.occurrences }
          : { recentOccurrences: recent, lifetimeOccurrences: opportunity.occurrences }),
        facts: summaryFacts,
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

/**
 * Pure project lifecycle operations.
 *
 * Every operation validates the full project before and after mutation. This
 * keeps stored records honest even when an asset store or a caller is buggy:
 * illegal transitions, dependency cycles, open blockers on completion and
 * evidence-free progress are rejected instead of being repaired silently.
 *
 * Nothing here starts work, chooses a strategy or changes a goal. Closing the
 * last blocker does not auto-activate the project; the Agent decides that via
 * an explicit transition.
 */

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import { parseExactRevisionRef } from "@ludensagent/cognitive-resources/cognition/record-validation";
import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import {
  invalid,
  readNonEmptyString,
  readOneOf,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseBlockerCloseOptions,
  parseCognitiveProject,
  parseMilestone,
  parseMilestoneStatus,
  parseMilestoneStatusOptions,
  parseProjectBlocker,
  parseProjectConstraint,
  parseProjectDependency,
  parseProjectDraft,
  parseProjectMutationOptions,
  parseProjectProgress,
  parseProjectTransitionOptions,
  parseResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/validation";
import {
  PROJECT_STATUSES,
  PROJECT_STATUS_TRANSITIONS,
  type BlockerCloseOptions,
  type CognitiveProject,
  type CreateProjectInput,
  type Milestone,
  type MilestoneStatus,
  type MilestoneStatusOptions,
  type ProjectBlocker,
  type ProjectConstraint,
  type ProjectDependency,
  type ProjectMutationOptions,
  type ProjectProgress,
  type ProjectStatus,
  type ProjectTransitionOptions,
  type ResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/types";

function notFound(path: string, id: string): DomainProviderError {
  return new DomainProviderError(
    "not_found",
    `${path} ${id} does not exist`,
    { details: { field: path, id } },
  );
}

function assertMutable(project: CognitiveProject): void {
  if (
    project.status === "completed" ||
    project.status === "abandoned"
  ) {
    throw invalid(
      "project.status",
      `cannot modify a ${project.status} project`,
    );
  }
}

function mergeEvidence(
  path: string,
  existing: readonly EvidenceRef[],
  incoming: readonly EvidenceRef[],
): readonly EvidenceRef[] {
  const byId = new Map<string, EvidenceRef>(
    existing.map((evidence) => [evidence.id, evidence]),
  );
  for (const evidence of incoming) {
    const prior = byId.get(evidence.id);
    if (prior === undefined) {
      byId.set(evidence.id, evidence);
      continue;
    }
    if (JSON.stringify(prior) !== JSON.stringify(evidence)) {
      throw invalid(
        path,
        `duplicates evidence id ${evidence.id} with different content`,
      );
    }
  }
  return [...byId.values()];
}

function hasNewEvidence(
  existing: readonly EvidenceRef[],
  incoming: readonly EvidenceRef[],
): boolean {
  const known = new Set(existing.map((item) => item.id));
  return incoming.some((item) => !known.has(item.id));
}

function commit(
  project: CognitiveProject,
  at: number,
  changes: Partial<CognitiveProject>,
): CognitiveProject {
  if (at < project.updatedAt) {
    throw invalid(
      "options.at",
      "must not precede project.updatedAt",
    );
  }
  return parseCognitiveProject({
    ...project,
    ...changes,
    updatedAt: at,
  });
}

function openBlockers(project: CognitiveProject): readonly ProjectBlocker[] {
  return project.blockers.filter((blocker) => blocker.status === "open");
}

/** Returns the frozen allowed-status list; it is a fact, not a command. */
export function nextProjectStatuses(
  status: ProjectStatus,
): readonly ProjectStatus[] {
  const parsed = readOneOf(status, PROJECT_STATUSES, "status");
  return PROJECT_STATUS_TRANSITIONS[parsed];
}

export function projectHasOpenBlockers(
  project: CognitiveProject,
): boolean {
  return openBlockers(parseCognitiveProject(project)).length > 0;
}

export function createProject(
  input: CreateProjectInput,
): CognitiveProject {
  return parseProjectDraft(input);
}

/**
 * Applies an explicit status transition. The caller is the Agent/L7 path; this
 * function never chooses a status on its own.
 */
export function transitionProject(
  project: CognitiveProject,
  next: ProjectStatus,
  options: ProjectTransitionOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  const target = readOneOf(next, PROJECT_STATUSES, "status");
  const parsedOptions = parseProjectTransitionOptions(options);
  const allowed = PROJECT_STATUS_TRANSITIONS[current.status];
  if (!allowed.includes(target)) {
    throw invalid(
      "status",
      `cannot transition from ${current.status} to ${target}`,
    );
  }

  const open = openBlockers(current);
  if (target === "blocked" && open.length === 0) {
    throw invalid(
      "status",
      "cannot block a project without an open blocker",
    );
  }

  const newEvidence = parsedOptions.evidence ?? [];
  const evidence =
    parsedOptions.evidence === undefined
      ? current.evidence
      : mergeEvidence(
          "options.evidence",
          current.evidence,
          parsedOptions.evidence,
        );

  if (target === "completed") {
    // Completion needs at least one evidence ref not already recorded on the
    // project. Re-submitting an old ref is not new completion evidence.
    if (!hasNewEvidence(current.evidence, newEvidence)) {
      throw invalid(
        "options.evidence",
        "must contain new completion evidence",
      );
    }
    if (open.length > 0) {
      throw invalid(
        "status",
        "cannot complete a project with open blockers",
      );
    }
    const unfinished = current.milestones.find(
      (milestone) =>
        milestone.status === "pending" ||
        milestone.status === "blocked",
    );
    if (unfinished !== undefined) {
      throw invalid(
        "status",
        `cannot complete a project with unfinished milestone ${unfinished.id}`,
      );
    }
  }

  return commit(current, parsedOptions.at, { status: target, evidence });
}

export function addMilestone(
  project: CognitiveProject,
  milestone: Milestone,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedMilestone = parseMilestone(milestone);
  const parsedOptions = parseProjectMutationOptions(options);
  if (
    current.milestones.some(
      (existing) => existing.id === parsedMilestone.id,
    )
  ) {
    throw invalid(
      "milestone.id",
      `milestone ${parsedMilestone.id} already exists`,
    );
  }
  return commit(current, parsedOptions.at, {
    milestones: [...current.milestones, parsedMilestone],
  });
}

export function updateMilestoneStatus(
  project: CognitiveProject,
  milestoneId: string,
  status: MilestoneStatus,
  options: MilestoneStatusOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const id = readNonEmptyString(milestoneId, "milestoneId");
  const target = parseMilestoneStatus(status);
  const parsedOptions = parseMilestoneStatusOptions(options);
  const index = current.milestones.findIndex(
    (milestone) => milestone.id === id,
  );
  if (index === -1) {
    throw notFound("milestone", id);
  }
  const existing = current.milestones[index];
  if (
    target === "reached" &&
    !hasNewEvidence(existing.evidence, parsedOptions.evidence ?? [])
  ) {
    throw invalid(
      "options.evidence",
      "must contain new evidence when marking a milestone reached",
    );
  }
  const evidence =
    parsedOptions.evidence === undefined
      ? existing.evidence
      : mergeEvidence(
          "options.evidence",
          existing.evidence,
          parsedOptions.evidence,
        );

  const { reachedAt: _previousReachedAt, ...withoutReachedAt } = existing;
  const updated: Milestone =
    target === "reached"
      ? {
          ...withoutReachedAt,
          status: target,
          evidence,
          reachedAt: parsedOptions.at,
        }
      : {
          ...withoutReachedAt,
          status: target,
          evidence,
        };

  const milestones = current.milestones.map((milestone, position) =>
    position === index ? updated : milestone,
  );
  return commit(current, parsedOptions.at, { milestones });
}

export function addDependency(
  project: CognitiveProject,
  dependency: ProjectDependency,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedDependency = parseProjectDependency(dependency);
  const parsedOptions = parseProjectMutationOptions(options);
  if (
    current.dependencies.some(
      (existing) => existing.id === parsedDependency.id,
    )
  ) {
    throw invalid(
      "dependency.id",
      `dependency ${parsedDependency.id} already exists`,
    );
  }
  return commit(current, parsedOptions.at, {
    dependencies: [...current.dependencies, parsedDependency],
  });
}

export function addResourceRequirement(
  project: CognitiveProject,
  requirement: ResourceRequirement,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedRequirement = parseResourceRequirement(requirement);
  const parsedOptions = parseProjectMutationOptions(options);
  if (
    current.resourceRequirements.some(
      (existing) => existing.id === parsedRequirement.id,
    )
  ) {
    throw invalid(
      "resourceRequirement.id",
      `resource requirement ${parsedRequirement.id} already exists`,
    );
  }
  return commit(current, parsedOptions.at, {
    resourceRequirements: [
      ...current.resourceRequirements,
      parsedRequirement,
    ],
  });
}

export function addConstraint(
  project: CognitiveProject,
  constraint: ProjectConstraint,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedConstraint = parseProjectConstraint(constraint);
  const parsedOptions = parseProjectMutationOptions(options);
  if (
    current.constraints.some(
      (existing) => existing.id === parsedConstraint.id,
    )
  ) {
    throw invalid(
      "constraint.id",
      `constraint ${parsedConstraint.id} already exists`,
    );
  }
  return commit(current, parsedOptions.at, {
    constraints: [...current.constraints, parsedConstraint],
  });
}

/**
 * Adds an open blocker. Resolved/waived blockers are recorded through
 * `closeBlocker` so a closure always carries evidence.
 */
export function addBlocker(
  project: CognitiveProject,
  blocker: ProjectBlocker,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedBlocker = parseProjectBlocker(blocker);
  const parsedOptions = parseProjectMutationOptions(options);
  if (parsedBlocker.status !== "open") {
    throw invalid(
      "blocker.status",
      "must be open; close an existing blocker instead",
    );
  }
  if (parsedBlocker.openedAt < current.createdAt) {
    throw invalid(
      "blocker.openedAt",
      "must not precede project.createdAt",
    );
  }
  if (parsedBlocker.openedAt > parsedOptions.at) {
    throw invalid(
      "blocker.openedAt",
      "must not be later than options.at",
    );
  }
  if (
    current.blockers.some(
      (existing) => existing.id === parsedBlocker.id,
    )
  ) {
    throw invalid(
      "blocker.id",
      `blocker ${parsedBlocker.id} already exists`,
    );
  }
  return commit(current, parsedOptions.at, {
    blockers: [...current.blockers, parsedBlocker],
  });
}

/**
 * Closes an open blocker. It does not change project status; the Agent decides
 * whether the project resumes.
 */
export function closeBlocker(
  project: CognitiveProject,
  blockerId: string,
  options: BlockerCloseOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const id = readNonEmptyString(blockerId, "blockerId");
  const parsedOptions = parseBlockerCloseOptions(options);
  const index = current.blockers.findIndex(
    (blocker) => blocker.id === id,
  );
  if (index === -1) {
    throw notFound("blocker", id);
  }
  const existing = current.blockers[index];
  if (existing.status !== "open") {
    throw invalid(
      "blocker.status",
      `blocker ${id} is already ${existing.status}`,
    );
  }
  const updated: ProjectBlocker = {
    ...existing,
    status: parsedOptions.status,
    evidence: mergeEvidence(
      "options.evidence",
      existing.evidence,
      parsedOptions.evidence,
    ),
    resolvedAt: parsedOptions.at,
  };
  const blockers = current.blockers.map((blocker, position) =>
    position === index ? updated : blocker,
  );
  return commit(current, parsedOptions.at, { blockers });
}

/**
 * Binds the project to an exact plan revision. The ref must have
 * `resourceType: "plan"` and an explicit revision anchor; "latest" is not a
 * stable project binding.
 */
export function setCurrentPlanRef(
  project: CognitiveProject,
  ref: ResourceRef,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedRef = parseExactRevisionRef(
    ref,
    "plan",
    "currentPlanRef",
  );
  const parsedOptions = parseProjectMutationOptions(options);
  return commit(current, parsedOptions.at, { currentPlanRef: parsedRef });
}

export function setCurrentBlueprintRef(
  project: CognitiveProject,
  ref: ResourceRef,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedRef = parseExactRevisionRef(
    ref,
    "blueprint",
    "currentBlueprintRef",
  );
  const parsedOptions = parseProjectMutationOptions(options);
  return commit(current, parsedOptions.at, {
    currentBlueprintRef: parsedRef,
  });
}

export function updateProjectProgress(
  project: CognitiveProject,
  progress: ProjectProgress,
  options: ProjectMutationOptions,
): CognitiveProject {
  const current = parseCognitiveProject(project);
  assertMutable(current);
  const parsedProgress = parseProjectProgress(progress);
  const parsedOptions = parseProjectMutationOptions(options);
  for (const key of ["activity", "coverage", "outcome"] as const) {
    if (parsedProgress[key].asOf > parsedOptions.at) {
      throw invalid(
        "progress.asOf",
        `${key} observation time must not be later than options.at`,
      );
    }
  }
  return commit(current, parsedOptions.at, { progress: parsedProgress });
}

import assert from "node:assert/strict";

import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  type WorkingContextPersistence,
} from "@ludensagent/core/context-state/workspace-store.ts";
import { isWorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type UpdateWorkingContextInput,
  type WorkingContextLimits,
  type WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import { createClock } from "../session/helpers.ts";

export const SESSION = "ses_1";

export function createIdFactory() {
  const counts = new Map<string, number>();
  return (prefix: "ws" | "wf" | "wc" | "dc"): string => {
    const next = (counts.get(prefix) ?? 0) + 1;
    counts.set(prefix, next);
    return `${prefix}_${next}`;
  };
}

export interface TestStore {
  store: WorkingContextStore;
  persistence: WorkingContextPersistence;
  limits: WorkingContextLimits;
}

export function createTestStore(
  options: {
    persistence?: WorkingContextPersistence;
    limits?: Partial<WorkingContextLimits>;
  } = {}
): TestStore {
  const persistence =
    options.persistence ?? createInMemoryWorkingContextPersistence();
  const limits = {
    ...DEFAULT_WORKING_CONTEXT_LIMITS,
    ...options.limits,
  };
  const store = createWorkingContextStore({
    persistence,
    limits,
    clock: createClock(),
    generateId: createIdFactory(),
    worldBindingKey: "world:test",
  });
  return { store, persistence, limits };
}

export async function publishOf(
  store: WorkingContextStore,
  sessionId: string,
  workspaceId: string,
  operationId: string
) {
  const candidate = await store.getCandidate(
    sessionId,
    workspaceId,
    operationId
  );
  return store.publishCandidate(sessionId, workspaceId, operationId, {
    status: "accepted_pending_commit",
    candidateId: candidate?.candidateId ?? "dc_missing",
    workspaceId,
    revision: candidate?.expectedRevision ?? 1,
  });
}

export async function expectWorkspaceError(
  promise: Promise<unknown>,
  code: string,
  label = code
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(isWorkingContextError(error), true, label);
    assert.equal(
      (error as { code: string }).code,
      code,
      label
    );
    return true;
  });
}

export async function expectCases(
  cases: Array<{
    label: string;
    run: () => Promise<unknown>;
    code: string;
  }>
): Promise<void> {
  for (const item of cases) {
    await expectWorkspaceError(item.run(), item.code, item.label);
  }
}

export function updateOf(
  revision: number,
  operationId: string,
  extra: Partial<UpdateWorkingContextInput> = {}
): UpdateWorkingContextInput {
  return {
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: revision,
    operationId,
    ...extra,
  };
}

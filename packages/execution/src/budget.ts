/**
 * Cumulative L4 compute/control and effect budget accounting.
 *
 * Parent and child calls share one ledger. Counters are incremented before
 * the corresponding side effect; effect reservations are never refunded
 * automatically when an operation outcome is unknown.
 */

import type { StaticBudgetGrant } from "@ludensagent/capabilities/resolution/fixed-description";
import type {
  AdapterEffectDeclaration,
  ExecutionBudgetState,
} from "@ludensagent/execution/contracts";
import { executionFailure } from "@ludensagent/execution/errors";

export function createBudgetState(): ExecutionBudgetState {
  return {
    calls: 0,
    loopIterations: 0,
    maxDepthObserved: 0,
    effects: {},
  };
}

function effectAmount(
  entries: readonly AdapterEffectDeclaration[],
  effectKey: string,
): number {
  return entries.reduce(
    (total, entry) =>
      entry.effectKey === effectKey ? total + entry.amount : total,
    0,
  );
}

function limitFor(
  limits: readonly AdapterEffectDeclaration[],
  effectKey: string,
): number | undefined {
  const matching = limits.filter((entry) => entry.effectKey === effectKey);
  if (matching.length === 0) {
    return undefined;
  }
  return matching.reduce((total, entry) => total + entry.amount, 0);
}

export function accountCall(
  state: ExecutionBudgetState,
  granted: StaticBudgetGrant,
): ExecutionBudgetState {
  const calls = state.calls + 1;
  if (calls > granted.maxCalls) {
    throw executionFailure(
      "budget_exhausted",
      `call budget ${granted.maxCalls} is exhausted`,
      { details: { calls, maxCalls: granted.maxCalls } },
    );
  }
  return { ...state, calls };
}

export function accountLoopIteration(
  state: ExecutionBudgetState,
  granted: StaticBudgetGrant,
): ExecutionBudgetState {
  const loopIterations = state.loopIterations + 1;
  if (loopIterations > granted.maxLoopIterations) {
    throw executionFailure(
      "budget_exhausted",
      `loop iteration budget ${granted.maxLoopIterations} is exhausted`,
      { details: { loopIterations, maxLoopIterations: granted.maxLoopIterations } },
    );
  }
  return { ...state, loopIterations };
}

export function observeDepth(
  state: ExecutionBudgetState,
  depth: number,
  granted: StaticBudgetGrant,
): ExecutionBudgetState {
  if (depth > granted.maxDepth) {
    throw executionFailure(
      "budget_exhausted",
      `nesting depth budget ${granted.maxDepth} is exhausted`,
      { details: { depth, maxDepth: granted.maxDepth } },
    );
  }
  const maxDepthObserved = Math.max(state.maxDepthObserved, depth);
  return maxDepthObserved === state.maxDepthObserved
    ? state
    : { ...state, maxDepthObserved };
}

export function reserveEffects(
  state: ExecutionBudgetState,
  requested: readonly AdapterEffectDeclaration[],
  limits: readonly AdapterEffectDeclaration[],
): ExecutionBudgetState {
  const effects: Record<string, { reserved: number; consumed: number }> = {
    ...state.effects,
  };
  for (const declaration of requested) {
    const current = effects[declaration.effectKey] ?? {
      reserved: 0,
      consumed: 0,
    };
    const limit = limitFor(limits, declaration.effectKey);
    const nextReserved = current.reserved + declaration.amount;
    if (limit !== undefined && current.consumed + nextReserved > limit) {
      throw executionFailure(
        "effect_budget_exhausted",
        `effect budget for ${declaration.effectKey} is exhausted`,
        {
          details: {
            effectKey: declaration.effectKey,
            requested: nextReserved,
            consumed: current.consumed,
            limit,
          },
        },
      );
    }
    effects[declaration.effectKey] = {
      reserved: nextReserved,
      consumed: current.consumed,
    };
  }
  return { ...state, effects };
}

function withReleased(
  state: ExecutionBudgetState,
  reserved: readonly AdapterEffectDeclaration[],
  consumed: readonly AdapterEffectDeclaration[],
): ExecutionBudgetState {
  const effects: Record<string, { reserved: number; consumed: number }> = {
    ...state.effects,
  };
  for (const declaration of reserved) {
    const current = effects[declaration.effectKey];
    if (current === undefined) {
      continue;
    }
    effects[declaration.effectKey] = {
      reserved: Math.max(0, current.reserved - declaration.amount),
      consumed: current.consumed,
    };
  }
  for (const declaration of consumed) {
    const current = effects[declaration.effectKey] ?? {
      reserved: 0,
      consumed: 0,
    };
    effects[declaration.effectKey] = {
      reserved: current.reserved,
      consumed: current.consumed + declaration.amount,
    };
  }
  return { ...state, effects };
}

/** Settle a known operation: release its reservation and record consumption. */
export function settleEffects(
  state: ExecutionBudgetState,
  reserved: readonly AdapterEffectDeclaration[],
  consumed: readonly AdapterEffectDeclaration[],
): ExecutionBudgetState {
  return withReleased(state, reserved, consumed);
}

/** A definitively rejected operation with no side effect releases reserves. */
export function releaseEffects(
  state: ExecutionBudgetState,
  reserved: readonly AdapterEffectDeclaration[],
): ExecutionBudgetState {
  return withReleased(state, reserved, []);
}

/** Reservations still held in the ledger, used for crash reconciliation. */
export function reservedDeclarations(
  state: ExecutionBudgetState,
): readonly AdapterEffectDeclaration[] {
  return Object.entries(state.effects).flatMap(([effectKey, entry]) =>
    entry.reserved > 0
      ? [{ effectKey, amount: entry.reserved }]
      : [],
  );
}

export function totalConsumed(
  state: ExecutionBudgetState,
  reserved: readonly AdapterEffectDeclaration[],
): readonly AdapterEffectDeclaration[] {
  const keys = new Set([
    ...Object.keys(state.effects),
    ...reserved.map((entry) => entry.effectKey),
  ]);
  return [...keys].flatMap((effectKey) => {
    const consumed = (state.effects[effectKey]?.consumed ?? 0) +
      effectAmount(reserved, effectKey);
    return consumed === 0 ? [] : [{ effectKey, amount: consumed }];
  });
}

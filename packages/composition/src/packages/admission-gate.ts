/**
 * Deployment-level admission gate.
 *
 * Installing, uninstalling, enabling or disabling a package drains active
 * Runs first, then closes the gate while the operator action runs. This is
 * composition's own call policy (L3-E §3.1); it does not depend on Core's
 * internal `ExtensionLifecycleGuard`. Session drivers report Run boundaries
 * through `beginRun`, and queue external events outside the gate (F3/F4).
 */

export type AdmissionGateState = "open" | "draining" | "closed";

export type AdmissionGateErrorCode = "gate_timeout" | "gate_closed";

export class AdmissionGateError extends Error {
  readonly code: AdmissionGateErrorCode;

  constructor(code: AdmissionGateErrorCode, message: string) {
    super(message);
    this.name = "AdmissionGateError";
    this.code = code;
  }
}

export interface AdmissionGate {
  state(): AdmissionGateState;
  /** Number of Runs currently holding an admission. */
  activeRuns(): number;
  /**
   * Marks one Run active. Throws `gate_closed` while an operator action is
   * draining or running. The returned function releases the admission once.
   */
  beginRun(): () => void;
  /**
   * Drains active Runs (bounded by the configured timeout), runs `task` with
   * the gate closed, then reopens it. Concurrent exclusive calls serialize.
   */
  runExclusive<T>(task: () => Promise<T>): Promise<T>;
}

export interface AdmissionGateOptions {
  readonly timeoutMs?: number;
  readonly clock?: () => number;
}

export function createAdmissionGate(
  options: AdmissionGateOptions = {}
): AdmissionGate {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const clock = options.clock ?? Date.now;
  let state: AdmissionGateState = "open";
  let active = 0;
  let exclusiveQueue: Promise<void> = Promise.resolve();
  const wakeups = new Set<() => void>();

  const wakeAll = (): void => {
    for (const wake of [...wakeups]) {
      wakeups.delete(wake);
      wake();
    }
  };

  const waitForIdle = (deadline: number): Promise<boolean> =>
    new Promise((resolve) => {
      const check = (): void => {
        if (active === 0) {
          wakeups.delete(check);
          resolve(true);
          return;
        }
        const remaining = deadline - clock();
        if (remaining <= 0) {
          wakeups.delete(check);
          resolve(false);
          return;
        }
        setTimeout(check, Math.min(remaining, 25));
      };
      wakeups.add(check);
      check();
    });

  return {
    state() {
      return state;
    },
    activeRuns() {
      return active;
    },
    beginRun() {
      if (state !== "open") {
        throw new AdmissionGateError(
          "gate_closed",
          `the deployment is ${state}; new Runs are not admitted`
        );
      }
      active += 1;
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        active -= 1;
        if (active === 0) {
          wakeAll();
        }
      };
    },
    async runExclusive<T>(task: () => Promise<T>): Promise<T> {
      const previous = exclusiveQueue;
      let release!: () => void;
      exclusiveQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      state = "draining";
      const idle = await waitForIdle(clock() + timeoutMs);
      if (!idle) {
        state = "open";
        release();
        throw new AdmissionGateError(
          "gate_timeout",
          "active Runs did not finish before the gate timeout"
        );
      }
      state = "closed";
      try {
        return await task();
      } finally {
        state = "open";
        release();
      }
    },
  };
}

/**
 * Ref-counted adapter lease over a shared composition-owned host.
 *
 * The host owns the connection and shared state. Each Session runtime gets one
 * lease. The first initialize opens the host view; the last shutdown releases
 * the underlying lease and shuts the host down. Repeated calls are idempotent,
 * and a new acquire after the host closed re-initializes it or fails closed.
 */

import type {
  AdapterLease,
  GameAdapterHost,
} from "@ludensagent/composition/adapter-module";
import type { GameAdapterPort } from "@ludensagent/core/extensions";
import type {
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution";

export interface AdapterLeaseManager {
  /** Opens one lease view. The caller must initialize it before use. */
  acquire(binding: ExecutionBindingRef): AdapterLease;
  /** Active leases (acquired but not yet shut down). */
  activeCount(): number;
  /**
   * Stops new acquisitions and closes the host if no lease remains. A manager
   * with active leases fails closed instead of closing under a live Session.
   */
  close(): Promise<void>;
}

interface LeaseState {
  released: boolean;
  initialized: boolean;
}

function skillAdapterPortView(port: SkillAdapterPort): SkillAdapterPort {
  return {
    binding: { ...port.binding },
    getEnvironment: (signal) => port.getEnvironment(signal),
    getBaseImplementation: (identity) => port.getBaseImplementation(identity),
    ...(port.validate === undefined
      ? {}
      : { validate: (request) => port.validate!(request) }),
    ...(port.validateInputs === undefined
      ? {}
      : { validateInputs: (request) => port.validateInputs!(request) }),
    ...(port.getOperationStatus === undefined
      ? {}
      : {
          getOperationStatus: (operationId, signal) =>
            port.getOperationStatus!(operationId, signal),
        }),
    ...(port.subscribeOperationProgress === undefined
      ? {}
      : {
          subscribeOperationProgress: (operationId, listener) =>
            port.subscribeOperationProgress!(operationId, listener),
        }),
    ...(port.readOperationProgress === undefined
      ? {}
      : {
          readOperationProgress: (request, signal) =>
            port.readOperationProgress!(request, signal),
        }),
    ...(port.reserveEffect === undefined
      ? {}
      : { reserveEffect: (request) => port.reserveEffect!(request) }),
    ...(port.settleEffect === undefined
      ? {}
      : { settleEffect: (request) => port.settleEffect!(request) }),
  };
}

export function createLeaseManager(host: GameAdapterHost): AdapterLeaseManager {
  let active = 0;
  let initialized = false;
  let initializing: Promise<void> | undefined;
  let hostClosed = false;
  let closed = false;

  const releaseLast = async (): Promise<void> => {
    initialized = false;
    if (!hostClosed) {
      hostClosed = true;
      await host.shutdown();
    }
  };

  return {
    acquire(binding) {
      if (closed) {
        throw new Error("the adapter lease manager is closed");
      }
      const raw = host.openLease(binding);
      const state: LeaseState = { released: false, initialized: false };
      active += 1;

      const gameAdapterPort: GameAdapterPort = {
        manifest: raw.gameAdapterPort.manifest,
        ...(raw.gameAdapterPort.getToolProviders === undefined
          ? {}
          : {
              getToolProviders: () =>
                raw.gameAdapterPort.getToolProviders!(),
            }),
        ...(raw.gameAdapterPort.getResourceProviders === undefined
          ? {}
          : {
              getResourceProviders: () =>
                raw.gameAdapterPort.getResourceProviders!(),
            }),
        ...(raw.gameAdapterPort.getInitialContext === undefined
          ? {}
          : {
              getInitialContext: () =>
                raw.gameAdapterPort.getInitialContext!(),
            }),
        async initialize() {
          if (state.released) {
            throw new Error("the adapter lease is already released");
          }
          if (state.initialized || initialized) {
            state.initialized = true;
            return;
          }
          const failLease = async (): Promise<void> => {
            state.released = true;
            active -= 1;
            if (active === 0) {
              await raw.gameAdapterPort.shutdown?.();
              await releaseLast();
            }
          };
          if (initializing !== undefined) {
            try {
              await initializing;
            } catch (error) {
              if (!state.released) {
                await failLease();
              }
              throw error;
            }
            initialized = true;
            state.initialized = true;
            return;
          }
          const attempt = (async () => {
            if (hostClosed) {
              hostClosed = false;
            }
            await raw.gameAdapterPort.initialize?.();
            initialized = true;
          })();
          initializing = attempt;
          try {
            await attempt;
            state.initialized = true;
          } catch (error) {
            await failLease();
            throw error;
          } finally {
            initializing = undefined;
          }
        },
        async shutdown() {
          if (state.released) {
            return;
          }
          state.released = true;
          active -= 1;
          if (active > 0) {
            return;
          }
          await raw.gameAdapterPort.shutdown?.();
          await releaseLast();
        },
      };

      return {
        gameAdapterPort,
        skillAdapterPort: skillAdapterPortView(raw.skillAdapterPort),
      };
    },

    activeCount() {
      return active;
    },

    async close() {
      if (closed) {
        return;
      }
      if (active > 0) {
        throw new Error(
          `cannot close the adapter lease manager with ${active} active lease(s)`
        );
      }
      closed = true;
      await releaseLast();
    },
  };
}

import { createContext, useContext, type ReactNode } from "react";
import type { ApiClient } from "@ludensagent/console/api/client";
import type { AuthStore } from "@ludensagent/console/auth/store";
import type { StreamStore } from "@ludensagent/console/stream/store";

export interface ConsoleServices {
  readonly api: ApiClient;
  readonly auth: AuthStore;
  readonly stream: StreamStore;
  /**
   * The active view declares which Session's events it needs. The shell keeps
   * the SSE ticket scoped to that Session so frames can be attributed.
   */
  setStreamSession(sessionKey: string | null): void;
  readonly developerMode?: boolean;
  setDeveloperMode?: (enabled: boolean) => void;
}

const ConsoleContext = createContext<ConsoleServices | null>(null);

export function ConsoleProvider({
  services,
  children,
}: {
  services: ConsoleServices;
  children: ReactNode;
}) {
  return (
    <ConsoleContext.Provider value={services}>
      {children}
    </ConsoleContext.Provider>
  );
}

export function useConsole(): ConsoleServices {
  const services = useContext(ConsoleContext);
  if (services === null) {
    throw new Error("useConsole must be used inside ConsoleProvider");
  }
  return services;
}

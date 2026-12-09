// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "@ludensagent/console/api/client";
import { createAuthStore } from "@ludensagent/console/auth/store";
import {
  ConsoleProvider,
  type ConsoleServices,
} from "@ludensagent/console/console-context";
import { NewSessionPage } from "@ludensagent/console/pages/new-session";
import {
  createStreamStore,
  type EventSourceLike,
} from "@ludensagent/console/stream/store";
import { profileSample, sessionDetailSample, sessionStateSample } from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  addEventListener(): void {
    // The wizard does not consume stream events.
  }
  close(): void {
    // Nothing to release.
  }
}

const catalogEntry = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "md",
  manifestDigest: "fd",
  state: "enabled",
  allowlist: null,
  upgradeAvailable: false,
};

const installPlan = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "md",
  manifestDigest: "fd",
  manifest: { skillNamespace: "gridworld" },
  knowledgeDomains: [{ domainId: "gridworld" }],
  knowledge: [],
  contracts: [],
  baseSkills: [],
  observationContracts: [],
  eventContracts: [],
  integrity: { files: 0, verified: 0 },
  allowlist: { runtimeTrusted: true, approved: true },
};

const packageDetail = {
  packageId: "ludens.gridworld",
  record: null,
  catalog: null,
  plan: { ok: true, plan: installPlan },
  registrations: [],
  affectedDerivedSkills: null,
};

const connectionSchema = {
  packageId: "ludens.gridworld",
  adapterId: "gridworld",
  schema: {
    type: "object",
    required: ["seed"],
    properties: {
      seed: { type: "integer", minimum: 1 },
      label: { type: "string" },
      secure: { type: "boolean", default: true },
    },
  },
  secretFields: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = input instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.location.hash = "#/sessions/new";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function submit(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("new session wizard", () => {
  it("restores a created Session from the URL after refresh", async () => {
    window.location.hash = "#/sessions/new?created=alpha";
    let createCalls = 0;
    const api = createApiClient({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input).split("?", 2)[0] ?? "";
        if (path.endsWith("/sessions/alpha") && (init?.method ?? "GET") === "GET") {
          return json({
            ...sessionDetailSample,
            state: { ...sessionDetailSample.state, phase: "running" },
          });
        }
        if (path.endsWith("/sessions") && init?.method === "POST") {
          createCalls += 1;
        }
        return json({ items: [] });
      }) as typeof fetch,
    });
    const services: ConsoleServices = {
      api,
      auth: createAuthStore(),
      stream: createStreamStore({
        issueTicket: (sessions) => api.issueStreamTicket(sessions),
        createEventSource: () => new FakeSource(),
      }),
      setStreamSession: () => undefined,
      developerMode: true,
    };
    act(() => {
      root.render(
        <ConsoleProvider services={services}>
          <NewSessionPage />
        </ConsoleProvider>
      );
    });
    await flush();
    await flush();

    expect(container.textContent).toContain("Session 已创建");
    expect(container.textContent).toContain("运行中");
    expect(createCalls).toBe(0);
  });

  it("shows a recoverable error when a restored Session is missing", async () => {
    window.location.hash = "#/sessions/new?created=missing";
    const api = createApiClient({
      fetch: (async (input: string | URL | Request) => {
        const path = String(input).split("?", 2)[0] ?? "";
        if (path.endsWith("/sessions/missing")) {
          return json(
            { error: { code: "session_not_found", message: "missing" } },
            404
          );
        }
        return json({ items: [] });
      }) as typeof fetch,
    });
    const services: ConsoleServices = {
      api,
      auth: createAuthStore(),
      stream: createStreamStore({
        issueTicket: (sessions) => api.issueStreamTicket(sessions),
        createEventSource: () => new FakeSource(),
      }),
      setStreamSession: () => undefined,
      developerMode: true,
    };
    act(() => {
      root.render(
        <ConsoleProvider services={services}>
          <NewSessionPage />
        </ConsoleProvider>
      );
    });
    await flush();

    expect(container.textContent).toContain("找不到该 Session");
    const back = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("返回新建向导")
    );
    expect(back).toBeDefined();
    act(() => back!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();
    expect(container.textContent).toContain("档案与适配器");
  });

  it("builds a spec, creates once and retries a failed start", async () => {
    const created: unknown[] = [];
    let startCalls = 0;
    const api = createApiClient({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input).split("?", 2)[0] ?? "";
        const method = init?.method ?? "GET";
        if (path.endsWith("/stream-ticket")) {
          return json({ ticket: "t", expiresAt: 1, sessions: [] });
        }
        if (path.endsWith("/profiles")) return json({ items: [profileSample] });
        if (path.endsWith("/adapters")) return json({ items: [catalogEntry] });
        if (path.endsWith("/connection-schema")) return json(connectionSchema);
        if (path.endsWith("/adapters/ludens.gridworld")) return json(packageDetail);
        if (path.endsWith("/sessions") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as {
            session: { sessionKey: string; worldKey: string };
          };
          created.push(body);
          return json(
            {
              ...sessionStateSample,
              sessionKey: body.session.sessionKey,
              worldKey: body.session.worldKey,
              world: {
                worldKey: body.session.worldKey,
                worldId: body.session.worldKey,
                generation: "default",
              },
              memoryPartition: {
                kind: "world",
                profileId: "alpha",
                worldKey: body.session.worldKey,
              },
            },
            201
          );
        }
        if (path.endsWith("/start") && method === "POST") {
          startCalls += 1;
          if (startCalls === 1) {
            return json(
              { error: { code: "invalid_transition", message: "cannot start" } },
              409
            );
          }
          return json({ ...sessionStateSample, sessionKey: "alpha", phase: "running" });
        }
        return json({ items: [] });
      }) as typeof fetch,
    });
    const services: ConsoleServices = {
      api,
      auth: createAuthStore(),
      stream: createStreamStore({
        issueTicket: (sessions) => api.issueStreamTicket(sessions),
        createEventSource: () => new FakeSource(),
      }),
      setStreamSession: () => undefined,
      developerMode: true,
    };
    act(() => {
      root.render(
        <ConsoleProvider services={services}>
          <NewSessionPage />
        </ConsoleProvider>
      );
    });
    await flush();
    await flush();

    const keyInput = container.querySelector('input[name="sessionKey"]') as HTMLInputElement;
    setValue(keyInput, "");
    await submit(container.querySelector("form")!);
    expect(container.textContent).toContain("「Session 标识」");

    const randomBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="随机生成 Session 名称"]'
    );
    expect(randomBtn).not.toBeNull();
    act(() => randomBtn!.click());
    expect(keyInput.value).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]{3}$/);

    setValue(keyInput, "alpha");
    await submit(container.querySelector("form")!);

    setValue(container.querySelector('input[name="seed"]')! as HTMLInputElement, "1");
    setValue(container.querySelector('input[name="worldKey"]')! as HTMLInputElement, "world-1");
    await submit(container.querySelector("form")!);

    expect(
      (container.querySelector('input[name="namespaces"]') as HTMLInputElement).value
    ).toBe("gridworld");
    const skillMetricsInput = container.querySelector(
      'input[name="skillMetrics"]'
    ) as HTMLInputElement;
    expect(skillMetricsInput).not.toBeNull();
    act(() => skillMetricsInput.click());
    await submit(container.querySelector("form")!);

    expect(container.textContent).toContain("Skill 失败率指标");
    expect(container.textContent).toContain("开启");

    const launch = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("创建并启动")
    );
    await act(async () => {
      launch!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    expect(created).toHaveLength(1);
    const body = created[0] as {
      session: {
        sessionKey: string;
        profileId: string;
        profileRevision: number;
        packageId: string;
        worldKey: string;
        connection: unknown;
        limits: unknown;
        grants: unknown;
        driver: unknown;
        debug?: unknown;
      };
    };
    expect(body.session).toMatchObject({
      sessionKey: "alpha",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "ludens.gridworld",
      worldKey: "world-1",
      connection: { seed: 1, secure: true },
      limits: { maxRunsPerHour: 120, maxConsecutiveFailedRuns: 5 },
      grants: { allowedNamespaces: ["gridworld"] },
      driver: { idleHeartbeatSeconds: 120, reflexEnabled: false },
      debug: { skillMetrics: true },
    });

    expect(container.textContent).toContain("启动失败");
    const retry = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("重试启动")
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    expect(startCalls).toBe(2);
    expect(created).toHaveLength(1);
    expect(container.textContent).toContain("运行中");
  });
});

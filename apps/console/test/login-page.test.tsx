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
import { LoginPage } from "@ludensagent/console/pages/login";
import { createStreamStore } from "@ludensagent/console/stream/store";
import { healthSample } from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

interface Harness {
  readonly container: HTMLDivElement;
  readonly root: Root;
  readonly auth: ReturnType<typeof createAuthStore>;
  readonly requests: string[];
}

function renderLogin(
  status: number,
  body: unknown,
  options: {
    readonly returnTo?: string;
    readonly failTransport?: boolean;
  } = {}
): Harness {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const auth = createAuthStore();
  const requests: string[] = [];
  const api = createApiClient({
    fetch: (async (input: string | URL | Request) => {
      requests.push(String(input));
      if (options.failTransport === true) {
        throw new TypeError("fetch failed");
      }
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const stream = createStreamStore({
    issueTicket: async () => ({ ticket: "t", expiresAt: 1, sessions: [] }),
  });
  const services: ConsoleServices = {
    api,
    auth,
    stream,
    setStreamSession: () => undefined,
  };
  act(() => {
    root.render(
      <ConsoleProvider services={services}>
        <LoginPage returnTo={options.returnTo} />
      </ConsoleProvider>
    );
  });
  return { container, root, auth, requests };
}

function setValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submit(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
    await Promise.resolve();
  });
}

let harness: Harness | undefined;

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  act(() => harness?.root.unmount());
  harness?.container.remove();
  harness = undefined;
});

describe("login page", () => {
  it("requires a token before calling the control plane", async () => {
    harness = renderLogin(200, healthSample);
    const form = harness.container.querySelector("form")!;
    await submit(form);

    expect(harness.requests).toEqual([]);
    expect(harness.container.textContent).toContain("请输入控制台 token");
  });

  it("reports a rejected token without signing in", async () => {
    harness = renderLogin(401, {
      error: { code: "unauthorized", message: "a valid bearer token is required" },
    });
    const input = harness.container.querySelector("input")!;
    const form = harness.container.querySelector("form")!;
    act(() => setValue(input, "wrong-token"));
    await submit(form);

    expect(harness.auth.getSnapshot().kind).toBe("probing");
    expect(harness.container.textContent).toContain("Token 不正确");
    expect(input.getAttribute("value") ?? input.value).toBe("wrong-token");
  });

  it("signs in after the control plane accepts the token and clears the field", async () => {
    harness = renderLogin(200, healthSample);
    const input = harness.container.querySelector("input")!;
    const form = harness.container.querySelector("form")!;
    act(() => setValue(input, "  good-token  "));
    await submit(form);

    expect(harness.requests).toEqual(["/api/v1/health"]);
    expect(harness.auth.getSnapshot()).toEqual({
      kind: "token",
      token: "good-token",
    });
    expect(harness.container.querySelector("input")!.value).toBe("");
  });

  it("returns to the requested route after sign-in", async () => {
    window.location.hash = "";
    harness = renderLogin(200, healthSample, {
      returnTo: "#/sessions/alpha",
    });
    const input = harness.container.querySelector("input")!;
    const form = harness.container.querySelector("form")!;
    act(() => setValue(input, "good-token"));
    await submit(form);

    expect(window.location.hash).toBe("#/sessions/alpha");
  });

  it("explains an unreachable control plane", async () => {
    harness = renderLogin(0, {}, { failTransport: true });
    const input = harness.container.querySelector("input")!;
    const form = harness.container.querySelector("form")!;
    act(() => setValue(input, "token"));
    await submit(form);

    expect(harness.container.textContent).toContain("无法连接控制面");
    expect(harness.auth.getSnapshot().kind).toBe("probing");
  });

  it("maps a known domain code to its operator description", async () => {
    harness = renderLogin(500, {
      error: { code: "internal_error", message: "the control plane failed" },
    });
    const input = harness.container.querySelector("input")!;
    const form = harness.container.querySelector("form")!;
    act(() => setValue(input, "token"));
    await submit(form);

    expect(harness.container.textContent).toContain("控制面内部错误");
    expect(harness.container.textContent).toContain("internal_error");
  });

  it("toggles token visibility on button click", () => {
    harness = renderLogin(200, healthSample);
    const input = harness.container.querySelector("input")!;
    const toggle = Array.from(harness.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "显示"
    );
    expect(toggle).toBeDefined();
    expect(input.type).toBe("password");
    act(() => toggle!.click());
    expect(input.type).toBe("text");
    expect(toggle!.textContent).toBe("隐藏");
    act(() => toggle!.click());
    expect(input.type).toBe("password");
  });
});

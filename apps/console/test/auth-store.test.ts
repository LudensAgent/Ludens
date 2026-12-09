import { describe, expect, it, vi } from "vitest";
import { createAuthStore } from "@ludensagent/console/auth/store";
import { authStore } from "@ludensagent/console/auth/session";

describe("auth store", () => {
  it("exports a shared store that starts probing", () => {
    expect(authStore.getSnapshot()).toEqual({
      kind: "probing",
      token: null,
    });
  });

  it("starts in the probing state and enters local mode", () => {
    const store = createAuthStore();
    expect(store.getSnapshot()).toEqual({ kind: "probing", token: null });
    expect(store.getToken()).toBeNull();

    store.useLocal();
    expect(store.getSnapshot()).toEqual({ kind: "local", token: null });
    expect(store.getToken()).toBeNull();
  });

  it("requires a token after a 401 probe", () => {
    const store = createAuthStore();
    store.requireLogin();
    expect(store.getSnapshot().kind).toBe("required");
  });

  it("stores a trimmed token and exposes it only through getSnapshot", () => {
    const store = createAuthStore();
    store.signIn("  secret-token  ");
    expect(store.getSnapshot()).toEqual({
      kind: "token",
      token: "secret-token",
    });
    expect(store.getToken()).toBe("secret-token");
  });

  it("rejects an empty token", () => {
    const store = createAuthStore();
    expect(() => store.signIn("   ")).toThrow();
    expect(store.getSnapshot().kind).toBe("probing");
  });

  it("signs out to the required state and can probe again", () => {
    const store = createAuthStore();
    store.signIn("token");
    store.signOut();
    expect(store.getSnapshot()).toEqual({ kind: "required", token: null });
    store.probe();
    expect(store.getSnapshot()).toEqual({ kind: "probing", token: null });
  });

  it("treats repeated transitions as no-ops", () => {
    const store = createAuthStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.probe();
    store.requireLogin();
    store.requireLogin();
    store.signOut();
    expect(listener).toHaveBeenCalledTimes(1);

    store.probe();
    store.useLocal();
    store.signOut();
    store.signOut();
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it("notifies subscribers only on changes and can unsubscribe", () => {
    const store = createAuthStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.useLocal();
    store.useLocal();
    expect(listener).toHaveBeenCalledTimes(1);

    store.probe();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    store.requireLogin();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

import { describe, expect, it } from "vitest";
import {
  isProtectedHash,
  resolveView,
  type View,
} from "@ludensagent/web/routing";

describe("resolveView", () => {
  const cases: readonly { readonly name: string; readonly hash: string; readonly view: View }[] = [
    { name: "empty hash defaults to overview", hash: "", view: { page: "overview" } },
    { name: "root hash is overview", hash: "#/", view: { page: "overview" } },
    { name: "overview", hash: "#/overview", view: { page: "overview" } },
    { name: "setup", hash: "#/setup", view: { page: "setup" } },
    { name: "setup rejects an id", hash: "#/setup/x", view: { page: "missing" } },
    { name: "sessions list", hash: "#/sessions", view: { page: "sessions" } },
    { name: "new session", hash: "#/sessions/new", view: { page: "sessions", id: "new" } },
    {
      name: "session tabs and runs",
      hash: "#/sessions/alpha?tab=llm&run=run-7",
      view: { page: "sessions", id: "alpha", tab: "llm", runId: "run-7" },
    },
    { name: "session without query", hash: "#/sessions/alpha", view: { page: "sessions", id: "alpha" } },
    { name: "adapters list", hash: "#/adapters", view: { page: "adapters" } },
    { name: "adapter detail", hash: "#/adapters/ludens.gridworld", view: { page: "adapters", id: "ludens.gridworld" } },
    { name: "profiles list", hash: "#/profiles", view: { page: "profiles" } },
    { name: "profile detail", hash: "#/profiles/new", view: { page: "profiles", id: "new" } },
    { name: "models", hash: "#/models", view: { page: "models" } },
    { name: "audit", hash: "#/audit", view: { page: "audit" } },
    { name: "settings", hash: "#/settings", view: { page: "settings" } },
    { name: "settings rejects an id", hash: "#/settings/x", view: { page: "missing" } },
    { name: "voxel atlas", hash: "#/voxel-atlas", view: { page: "voxel-atlas" } },
    {
      name: "voxel atlas with session",
      hash: "#/voxel-atlas?session=alpha",
      view: { page: "voxel-atlas", sessionKey: "alpha" },
    },
    {
      name: "voxel atlas with encoded session",
      hash: "#/voxel-atlas?session=a%20b",
      view: { page: "voxel-atlas", sessionKey: "a b" },
    },
    { name: "voxel atlas rejects extra segment", hash: "#/voxel-atlas/alpha", view: { page: "missing" } },
    { name: "voxel atlas rejects slash in session", hash: "#/voxel-atlas?session=a%2Fb", view: { page: "missing" } },
    { name: "voxel atlas rejects blank session", hash: "#/voxel-atlas?session=%20", view: { page: "missing" } },
    { name: "blueprint studio", hash: "#/blueprints", view: { page: "blueprints" } },
    { name: "blueprint session", hash: "#/blueprints?session=alpha", view: { page: "blueprints", sessionKey: "alpha" } },
    { name: "encoded blueprint id", hash: "#/blueprints?session=a%20b&id=arch%2050%25", view: { page: "blueprints", sessionKey: "a b", blueprintId: "arch 50%" } },
    ...["/alpha", "?id=orphan", "?session=a%2Fb", "?session=%20", "?session=a&id=x%5Cy", "?session=a&id=%2F", "?session=a&id=%20"].map((suffix) => ({
      name: `invalid blueprint route ${suffix}`, hash: `#/blueprints${suffix}`, view: { page: "missing" } as const,
    })),
    { name: "score analyzer", hash: "#/evaluation", view: { page: "evaluation" } },
    { name: "score analyzer with session", hash: "#/evaluation?session=alpha", view: { page: "evaluation", sessionKey: "alpha" } },
    { name: "score analyzer with encoded session", hash: "#/evaluation?session=a%20b", view: { page: "evaluation", sessionKey: "a b" } },
    ...["/alpha", "?session=a%2Fb", "?session=%20", "?session=x%5Cy"].map((suffix) => ({
      name: `invalid evaluation route ${suffix}`, hash: `#/evaluation${suffix}`, view: { page: "missing" } as const,
    })),
    { name: "encoded id", hash: "#/profiles/a%20b", view: { page: "profiles", id: "a b" } },
    { name: "login", hash: "#/login", view: { page: "login" } },
    {
      name: "login return target",
      hash: "#/login?return=%23%2Fsessions%2Falpha",
      view: { page: "login", returnTo: "#/sessions/alpha" },
    },
    { name: "login rejects unknown return target", hash: "#/login?return=https%3A%2F%2Fevil.test", view: { page: "login" } },
    { name: "login rejects nested return", hash: "#/login?return=%23%2Flogin", view: { page: "login" } },
    { name: "unknown page", hash: "#/nope", view: { page: "missing" } },
    { name: "extra segment", hash: "#/adapters/a/b", view: { page: "missing" } },
    { name: "empty id", hash: "#/adapters/", view: { page: "missing" } },
    { name: "path separator in id", hash: "#/adapters/a%2Fb", view: { page: "missing" } },
    { name: "backslash in id", hash: "#/adapters/a%5Cb", view: { page: "missing" } },
    { name: "blank id", hash: "#/adapters/%20", view: { page: "missing" } },
    { name: "malformed encoding", hash: "#/adapters/%E0%A4%A", view: { page: "missing" } },
    { name: "non-hash path", hash: "/overview", view: { page: "missing" } },
    { name: "hash without a leading slash", hash: "#overview", view: { page: "missing" } },
    { name: "login rejects an extra segment", hash: "#/login/x", view: { page: "missing" } },
    { name: "bare hash", hash: "#", view: { page: "overview" } },
    { name: "models rejects an id", hash: "#/models/x", view: { page: "missing" } },
    { name: "audit rejects an id", hash: "#/audit/x", view: { page: "missing" } },
    { name: "overview rejects a query id", hash: "#/overview/x", view: { page: "missing" } },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      expect(resolveView(testCase.hash)).toEqual(testCase.view);
    });
  }
});

describe("isProtectedHash", () => {
  it("accepts console routes and rejects login/missing", () => {
    expect(isProtectedHash("#/overview")).toBe(true);
    expect(isProtectedHash("#/sessions/alpha")).toBe(true);
    expect(isProtectedHash("#/voxel-atlas")).toBe(true);
    expect(isProtectedHash("#/voxel-atlas?session=alpha")).toBe(true);
    expect(isProtectedHash("#/evaluation")).toBe(true);
    expect(isProtectedHash("#/evaluation?session=alpha")).toBe(true);
    expect(isProtectedHash("#/login")).toBe(false);
    expect(isProtectedHash("#/missing")).toBe(false);
    expect(isProtectedHash("#/adapters/a/b")).toBe(false);
    expect(isProtectedHash("https://example.test")).toBe(false);
  });
});

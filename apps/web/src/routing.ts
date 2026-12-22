/**
 * Hash routing for the console.
 *
 * The shell is a single page: every route is a hash so static hosting works
 * without server-side rewrites. Path segments are decoded once and rejected
 * when they contain path separators or are empty, so a route can never be
 * confused with a storage path.
 */

export type View =
  | { readonly page: "overview" }
  | { readonly page: "setup" }
  | {
      readonly page: "sessions";
      readonly id?: string;
      readonly tab?: string;
      readonly runId?: string;
    }
  | { readonly page: "adapters"; readonly id?: string; readonly version?: string }
  | { readonly page: "models" }
  | { readonly page: "profiles"; readonly id?: string }
  | { readonly page: "audit" }
  | { readonly page: "settings" }
  | { readonly page: "voxel-atlas"; readonly sessionKey?: string }
  | { readonly page: "blueprints"; readonly sessionKey?: string; readonly blueprintId?: string }
  | { readonly page: "evaluation"; readonly sessionKey?: string }
  | { readonly page: "login"; readonly returnTo?: string }
  | { readonly page: "missing" };

function validSegment(value: string): boolean {
  return value.trim().length > 0 && !value.includes("/") && !value.includes("\\");
}

function safeId(encoded: string | undefined): string | null | undefined {
  if (encoded === undefined) {
    return undefined;
  }
  if (encoded === "") {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  return validSegment(decoded) ? decoded : null;
}

/**
 * Accepts a hash such as `#/sessions/alpha?tab=llm&run=run-1`. Unknown
 * shapes resolve to `missing`; no input throws.
 */
export function resolveView(hash: string): View {
  if (hash === "" || hash === "#") {
    return { page: "overview" };
  }
  if (!hash.startsWith("#")) {
    return { page: "missing" };
  }
  const [pathname = "", query = ""] = hash.slice(1).split("?", 2);
  if (!pathname.startsWith("/")) {
    return { page: "missing" };
  }
  const segments = pathname.slice(1).split("/");
  const [page, encodedId, ...rest] = segments;

  if (segments.length === 1 && page === "") {
    return { page: "overview" };
  }
  if (page === "login") {
    if (segments.length !== 1) {
      return { page: "missing" };
    }
    const returnTo = new URLSearchParams(query).get("return");
    return {
      page: "login",
      ...(returnTo !== null && isProtectedHash(returnTo)
        ? { returnTo }
        : {}),
    };
  }
  if (rest.length > 0) {
    return { page: "missing" };
  }
  const id = safeId(encodedId);
  if (id === null) {
    return { page: "missing" };
  }

  switch (page) {
    case "overview":
    case "setup":
      return id === undefined ? { page } : { page: "missing" };
    case "models":
      return id === undefined ? { page } : { page: "missing" };
    case "audit":
    case "settings":
      return id === undefined ? { page } : { page: "missing" };
    case "voxel-atlas":
    case "blueprints":
    case "evaluation": {
      if (id !== undefined) {
        return { page: "missing" };
      }
      const params = new URLSearchParams(query);
      const sessionKey = params.get("session");
      const blueprintId = page === "blueprints" ? params.get("id") : null;
      if ((sessionKey !== null && !validSegment(sessionKey)) ||
          (blueprintId !== null && (sessionKey === null || !validSegment(blueprintId)))) {
        return { page: "missing" };
      }
      if (sessionKey === null) return { page };
      return { page, sessionKey, ...(blueprintId === null ? {} : { blueprintId }) };
    }
    case "adapters": {
      if (id === undefined) {
        return { page };
      }
      const version = new URLSearchParams(query).get("version");
      return {
        page,
        id,
        ...(version !== null && version.trim().length > 0 && validSegment(version)
          ? { version }
          : {}),
      };
    }
    case "profiles":
      return { page, ...(id === undefined ? {} : { id }) };
    case "sessions": {
      if (id === undefined) {
        return { page };
      }
      const params = new URLSearchParams(query);
      const tab = params.get("tab");
      const runId = params.get("run");
      return {
        page,
        id,
        ...(tab === null || tab === "" ? {} : { tab }),
        ...(runId === null || runId === "" ? {} : { runId }),
      };
    }
    default:
      return { page: "missing" };
  }
}

/** A hash that a signed-in operator can be returned to after login. */
export function isProtectedHash(hash: string): boolean {
  if (!hash.startsWith("#/")) {
    return false;
  }
  const view = resolveView(hash);
  return view.page !== "missing" && view.page !== "login";
}


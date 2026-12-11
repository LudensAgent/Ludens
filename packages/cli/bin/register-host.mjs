/**
 * Node.js ESM loader hook preloaded via `--import` by `@ludensagent/ludens`.
 *
 * Maps the 7 built-in `@ludensagent/*` framework packages to the compiled JS
 * files bundled under `dist/runtime/@ludensagent/*` so:
 *   1. Main process, worker threads, and supervised/daemon children resolve
 *      internal `@ludensagent/*` imports cleanly inside `node_modules`.
 *   2. External game adapter plugins installed outside the package (e.g. under
 *      `~/.ludens/plugins`) resolve host `@ludensagent/*` framework imports to
 *      this exact running host instance, while third-party packages and
 *      external adapters (`@ludensagent/minecraft-adapter`,
 *      `@ludensagent/minecraft-3d-memory`, etc.) continue normal resolution.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HOST_PACKAGES = new Set([
  "@ludensagent/capabilities",
  "@ludensagent/cognitive-resources",
  "@ludensagent/composition",
  "@ludensagent/control-plane",
  "@ludensagent/core",
  "@ludensagent/execution",
  "@ludensagent/gridworld-adapter",
]);

const DEFAULT_RUNTIME_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../dist/runtime"
);

const exportsCache = new Map();

function extractTargetString(entry) {
  if (typeof entry === "string") {
    return entry;
  }
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    for (const key of ["node", "import", "default"]) {
      const candidate = extractTargetString(entry[key]);
      if (candidate !== undefined) {
        return candidate;
      }
    }
  }
  return undefined;
}

function loadExportsMap(pkgName, runtimeRoot) {
  const cacheKey = `${runtimeRoot}\0${pkgName}`;
  let cached = exportsCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const pkgDir = join(runtimeRoot, ...pkgName.split("/"));
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    cached = null;
  } else {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    cached = {
      pkgDir,
      exports:
        parsed && typeof parsed.exports === "object" && parsed.exports !== null
          ? parsed.exports
          : {},
    };
  }
  exportsCache.set(cacheKey, cached);
  return cached;
}

function splitScopedSpecifier(specifier) {
  if (!specifier.startsWith("@ludensagent/")) {
    return undefined;
  }
  const parts = specifier.split("/");
  if (parts.length < 2) {
    return undefined;
  }
  const pkgName = `${parts[0]}/${parts[1]}`;
  if (!HOST_PACKAGES.has(pkgName)) {
    return undefined;
  }
  const rest = parts.slice(2).join("/");
  return {
    pkgName,
    subpath: rest.length === 0 ? "." : `./${rest}`,
  };
}

function isExistingFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveHostPackageSpecifier(
  specifier,
  runtimeRoot = DEFAULT_RUNTIME_ROOT
) {
  const parsed = splitScopedSpecifier(specifier);
  if (parsed === undefined) {
    return undefined;
  }
  const entry = loadExportsMap(parsed.pkgName, runtimeRoot);
  if (!entry) {
    return undefined;
  }
  const { pkgDir, exports: exportsMap } = entry;
  const { subpath } = parsed;

  // 1. Exact export match (supports both string and conditional object targets)
  const exactTarget = extractTargetString(exportsMap[subpath]);
  if (exactTarget !== undefined) {
    const target = resolve(pkgDir, exactTarget);
    if (isExistingFile(target)) {
      return pathToFileURL(target).href;
    }
  }

  // 2. Wildcard export match (e.g. "./*": "./dist/*.js" or "./session/*": "./dist/session/*")
  for (const [pattern, rawEntry] of Object.entries(exportsMap)) {
    const targetPattern = extractTargetString(rawEntry);
    if (targetPattern === undefined) continue;
    const starIndex = pattern.indexOf("*");
    if (starIndex === -1) continue;
    const prefix = pattern.slice(0, starIndex);
    const suffix = pattern.slice(starIndex + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      const rawMapped = targetPattern.replace("*", matched);
      const candidates = [rawMapped];
      if (rawMapped.endsWith(".ts")) {
        candidates.push(`${rawMapped.slice(0, -3)}.js`);
      } else if (
        !rawMapped.endsWith(".js") &&
        !rawMapped.endsWith(".mjs") &&
        !rawMapped.endsWith(".json")
      ) {
        candidates.push(`${rawMapped}.js`, join(rawMapped, "index.js"));
      } else if (rawMapped.endsWith(".js")) {
        candidates.push(join(rawMapped.slice(0, -3), "index.js"));
      }
      for (const candidate of candidates) {
        const target = resolve(pkgDir, candidate);
        if (isExistingFile(target)) {
          return pathToFileURL(target).href;
        }
      }
    }
  }

  return undefined;
}

const isPreloaded = process.execArgv.some((arg) =>
  arg.includes("register-host.mjs")
);
if (isPreloaded) {
  if (typeof registerHooks !== "function") {
    throw new Error(
      `[ludens] Node.js >= 22.15.0 is required for standalone CLI execution (module.registerHooks unavailable on ${process.version}).`
    );
  }
  globalThis.__LUDENS_HOST_HOOKS_REGISTERED__ = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = resolveHostPackageSpecifier(specifier);
      if (url !== undefined) {
        return { url, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}

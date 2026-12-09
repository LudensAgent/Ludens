/**
 * Module and manifest digests.
 *
 * The module digest covers the entry file declared by the module package's
 * own `exports`/`main` and that package.json. It detects distribution
 * changes; it is not a signature. The exact formula is recorded in ADR 0029.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import { PackageValidationError } from "@ludensagent/composition/packages/manifest";

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exportTarget(packageJson: Readonly<Record<string, unknown>>): string {
  const exports = packageJson.exports;
  if (typeof exports === "string") {
    return exports;
  }
  if (isRecord(exports)) {
    const root = exports["."];
    if (typeof root === "string") {
      return root;
    }
    if (isRecord(root)) {
      for (const key of ["import", "default", "node"]) {
        const candidate = root[key];
        if (typeof candidate === "string") {
          return candidate;
        }
      }
    }
  }
  const main = packageJson.main;
  if (typeof main === "string") {
    return main;
  }
  throw new PackageValidationError(
    "identity_mismatch",
    "module.packageRoot",
    "the module package.json has no resolvable entry"
  );
}

function insideRoot(root: string, target: string): string {
  const path = relative(root, target);
  if (path.length === 0 || path.startsWith("..") || isAbsolute(path)) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      "the resolved entry is outside the module package"
    );
  }
  return path.split(sep).join("/");
}

async function readEntry(
  moduleId: string,
  packageRoot: URL
): Promise<{
  readonly packageJson: Uint8Array;
  readonly entryPath: string;
  readonly entry: Uint8Array;
}> {
  const rootDirUrl = new URL("../", packageRoot);
  const packageJsonUrl = new URL("package.json", rootDirUrl);
  let packageJson: Uint8Array;
  try {
    packageJson = await readFile(fileURLToPath(packageJsonUrl));
  } catch (error) {
    throw new PackageValidationError(
      "io_error",
      "module.packageRoot",
      `cannot read package.json: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const rootDir = fileURLToPath(rootDirUrl);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(packageJson));
  } catch {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      "package.json must be valid JSON"
    );
  }
  if (!isRecord(parsed)) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      "package.json must be an object"
    );
  }
  const declaredName = parsed.name;
  if (declaredName !== moduleId) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      `package.json name "${String(declaredName)}" does not match moduleId "${moduleId}"`
    );
  }
  const entryUrl = new URL(exportTarget(parsed), rootDirUrl);
  const entryPath = insideRoot(rootDir, fileURLToPath(entryUrl));
  let entry: Uint8Array;
  try {
    entry = await readFile(fileURLToPath(entryUrl));
  } catch (error) {
    throw new PackageValidationError(
      "io_error",
      "module.packageRoot",
      `cannot read the module entry: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return { packageJson, entryPath, entry };
}

/**
 * Computes `sha256(canonicalJson({algorithm, moduleId, files}))` where
 * `files` contains the digests of `package.json` and the resolved entry.
 * Paths are package-relative POSIX paths, sorted deterministically.
 */
export async function computeModuleDigest(
  module: GameAdapterModule
): Promise<string> {
  const { packageJson, entryPath, entry } = await readEntry(
    module.descriptor.moduleId,
    module.packageRoot
  );
  if (entryPath === "package.json") {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      "the module entry must not be package.json itself"
    );
  }
  const canonical = canonicalizeJson(
    {
      algorithm: "sha256",
      moduleId: module.descriptor.moduleId,
      files: {
        "package.json": sha256Digest(packageJson),
        [entryPath]: sha256Digest(entry),
      },
    },
    "moduleDigest"
  );
  return sha256Digest(new TextEncoder().encode(canonical));
}

export function computeManifestDigest(bytes: Uint8Array): string {
  return sha256Digest(bytes);
}

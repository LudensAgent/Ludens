/**
 * Shared fixtures for F2 package tests.
 *
 * `tempPackage` copies the gridworld reference assets into a temporary
 * package root so each case can tamper with a real on-disk package without
 * touching the workspace.
 */

import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

export const REFERENCE = createGridworldAdapterModule();

export function moduleAssets(): string {
  return fileURLToPath(REFERENCE.packageRoot);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error("expected an object");
  }
  return value;
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error("expected an array");
  }
  return value;
}

export async function readJson(
  path: string
): Promise<Record<string, unknown>> {
  return record(JSON.parse(await readFile(path, "utf8")));
}

export async function writeJson(
  path: string,
  value: Record<string, unknown>
): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2));
}

export interface TempPackage {
  readonly dir: string;
  readonly module: GameAdapterModule;
}

export async function tempPackage(
  mutate?: (dir: string) => Promise<void>,
  moduleOverride?: Partial<GameAdapterModule>
): Promise<TempPackage> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-package-"));
  await cp(moduleAssets(), join(dir, "assets"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: REFERENCE.descriptor.moduleId,
      version: "0.1.0",
      type: "module",
      exports: { ".": "./src/index.ts" },
    })
  );
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "index.ts"), "export {};\n");
  if (mutate !== undefined) {
    await mutate(dir);
  }
  return {
    dir,
    module: {
      ...REFERENCE,
      ...moduleOverride,
      packageRoot: pathToFileURL(`${join(dir, "assets")}/`),
    },
  };
}

export async function editManifest(
  dir: string,
  mutate: (manifest: Record<string, unknown>) => void
): Promise<void> {
  const path = join(dir, "assets", "ludens.game.json");
  const manifest = await readJson(path);
  mutate(manifest);
  await writeJson(path, manifest);
}

export async function editAsset(
  dir: string,
  relative: string,
  mutate: (value: Record<string, unknown>) => void
): Promise<void> {
  const path = join(dir, "assets", relative);
  const asset = await readJson(path);
  mutate(asset);
  await writeJson(path, asset);
}

export async function rehash(dir: string, relative: string): Promise<void> {
  const bytes = await readFile(join(dir, "assets", relative));
  const path = join(dir, "assets", "ludens.game.json");
  const manifest = await readJson(path);
  const files = list(record(manifest.integrity).files);
  const entry = record(files.find((file) => record(file).path === relative));
  entry.sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  entry.bytes = bytes.byteLength;
  await writeJson(path, manifest);
}

export async function addIntegrityEntry(
  dir: string,
  relative: string
): Promise<void> {
  const bytes = await readFile(join(dir, "assets", relative));
  const path = join(dir, "assets", "ludens.game.json");
  const manifest = await readJson(path);
  const files = list(record(manifest.integrity).files);
  const entry = {
    path: relative,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    bytes: bytes.byteLength,
  };
  const existing = files.findIndex(
    (value) => record(value).path === relative
  );
  if (existing === -1) {
    files.push(entry);
  } else {
    files[existing] = entry;
  }
  await writeJson(path, manifest);
}

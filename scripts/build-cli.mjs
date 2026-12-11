#!/usr/bin/env node
/**
 * Builds the standalone publishable `@ludensagent/ludens` CLI package under
 * `packages/cli/dist/`:
 *   1. Builds `@ludensagent/web` and copies `apps/web/dist` -> `packages/cli/dist/web`
 *   2. Transpiles all 7 runtime workspace packages' `src/` to pure ESM `.js`
 *      under `packages/cli/dist/runtime/@ludensagent/<pkg>/dist/` with relative
 *      `.ts` imports rewritten to `.js` and non-TS assets copied alongside
 *   3. Emits matching `package.json` export maps for `bin/register-host.mjs`
 *   4. Syncs root `LICENSE` and `NOTICE` into `packages/cli/`
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PKG_DIR = join(ROOT, "packages", "cli");
const CLI_DIST_DIR = join(CLI_PKG_DIR, "dist");
const WEB_DIST_SRC = join(ROOT, "apps", "web", "dist");
const WEB_DIST_DST = join(CLI_DIST_DIR, "web");
const RUNTIME_DST = join(CLI_DIST_DIR, "runtime");

const RUNTIME_WORKSPACES = [
  "packages/capabilities",
  "packages/cognitive-resources",
  "packages/execution",
  "packages/core",
  "packages/composition",
  "packages/control-plane",
  "packages/testing/gridworld-adapter",
];

const skipWeb = process.argv.includes("--skip-web");

function buildWebConsole() {
  if (skipWeb && existsSync(join(WEB_DIST_SRC, "index.html"))) {
    console.log("[build:cli] Skipping @ludensagent/web build (--skip-web)");
    return;
  }
  console.log("[build:cli] Building @ludensagent/web…");
  const isWin = process.platform === "win32";
  const result = spawnSync(
    isWin ? (process.env.ComSpec ?? "cmd.exe") : "npm",
    isWin
      ? ["/d", "/s", "/c", "npm", "--workspace", "@ludensagent/web", "run", "build"]
      : ["--workspace", "@ludensagent/web", "run", "build"],
    { cwd: ROOT, stdio: "inherit" }
  );
  if (result.status !== 0) {
    throw new Error(`@ludensagent/web build failed with exit code ${result.status ?? 1}`);
  }
}

async function walkFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function rewriteExportValue(value) {
  if (typeof value === "string") {
    return value
      .replace(/^\.\/src\//, "./dist/")
      .replace(/\.ts$/, ".js");
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const mapped = {};
    for (const [k, v] of Object.entries(value)) {
      mapped[k] = rewriteExportValue(v);
    }
    return mapped;
  }
  return value;
}

async function compileWorkspace(relPath) {
  const pkgRoot = join(ROOT, relPath);
  const pkgJson = JSON.parse(await readFile(join(pkgRoot, "package.json"), "utf8"));
  const pkgName = pkgJson.name;
  const targetPkgDir = join(RUNTIME_DST, ...pkgName.split("/"));
  const srcDir = join(pkgRoot, "src");
  const distDir = join(targetPkgDir, "dist");

  const files = await walkFiles(srcDir);
  let transpiledCount = 0;
  let copiedCount = 0;

  for (const file of files) {
    const rel = relative(srcDir, file);
    if (file.endsWith(".d.ts")) {
      continue;
    }
    if (extname(file) === ".ts") {
      const source = await readFile(file, "utf8");
      const out = ts.transpileModule(source, {
        fileName: file,
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          rewriteRelativeImportExtensions: true,
          verbatimModuleSyntax: true,
          erasableSyntaxOnly: true,
        },
      });
      const errors = (out.diagnostics ?? []).filter(
        (d) => d.category === ts.DiagnosticCategory.Error
      );
      if (errors.length > 0) {
        const msg = errors
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
          .join("; ");
        throw new Error(`Transpile failed for ${file}: ${msg}`);
      }
      const outFile = join(distDir, rel.replace(/\.ts$/, ".js"));
      await mkdir(dirname(outFile), { recursive: true });
      await writeFile(outFile, out.outputText, "utf8");
      transpiledCount += 1;
    } else {
      const outFile = join(distDir, rel);
      await mkdir(dirname(outFile), { recursive: true });
      await copyFile(file, outFile);
      copiedCount += 1;
    }
  }

  const assetsSrc = join(pkgRoot, "assets");
  if (existsSync(assetsSrc)) {
    await cp(assetsSrc, join(targetPkgDir, "assets"), { recursive: true });
  }

  const runtimePkgJson = {
    name: pkgJson.name,
    version: pkgJson.version,
    type: pkgJson.type ?? "module",
    exports: rewriteExportValue(pkgJson.exports ?? {}),
  };
  await mkdir(targetPkgDir, { recursive: true });
  await writeFile(
    join(targetPkgDir, "package.json"),
    `${JSON.stringify(runtimePkgJson, null, 2)}\n`,
    "utf8"
  );

  return { pkgName, transpiledCount, copiedCount };
}

async function main() {
  buildWebConsole();

  await rm(CLI_DIST_DIR, { recursive: true, force: true });
  await mkdir(CLI_DIST_DIR, { recursive: true });

  await cp(WEB_DIST_SRC, WEB_DIST_DST, { recursive: true });

  let totalTranspiled = 0;
  for (const ws of RUNTIME_WORKSPACES) {
    const result = await compileWorkspace(ws);
    totalTranspiled += result.transpiledCount;
    console.log(
      `[build:cli] ${result.pkgName}: ${result.transpiledCount} js, ${result.copiedCount} assets`
    );
  }

  await copyFile(join(ROOT, "LICENSE"), join(CLI_PKG_DIR, "LICENSE"));
  await copyFile(join(ROOT, "NOTICE"), join(CLI_PKG_DIR, "NOTICE"));

  console.log(
    `[build:cli] Done — ${totalTranspiled} modules compiled + Web Console bundled into packages/cli/dist/`
  );
}

await main();

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as ts from "typescript";

interface PackageManifest {
  readonly name?: string;
  readonly exports?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

const workspaceRoot = fileURLToPath(
  new URL("../../../../", import.meta.url),
);
const resourcesRoot = join(workspaceRoot, "packages/cognitive-resources");
const coreRoot = join(workspaceRoot, "packages/core");

const L5_PUBLIC_SUBPATHS = new Set([
  "@ludensagent/cognitive-resources/contracts",
  "@ludensagent/cognitive-resources/memory",
  "@ludensagent/cognitive-resources/memory-sqlite",
  "@ludensagent/cognitive-resources/knowledge",
  "@ludensagent/cognitive-resources/knowledge-sqlite",
  "@ludensagent/cognitive-resources/knowledge-local-source",
  "@ludensagent/cognitive-resources/world",
  "@ludensagent/cognitive-resources/world-sqlite",
  "@ludensagent/cognitive-resources/spatial",
  "@ludensagent/cognitive-resources/cognition",
  "@ludensagent/cognitive-resources/cognition/learning",
]);

const L5_EXPORT_KEYS = [
  "./contracts",
  "./contracts/*",
  "./knowledge",
  "./knowledge-local-source",
  "./knowledge-sqlite",
  "./knowledge/*",
  "./memory",
  "./memory-sqlite",
  "./memory/*",
  "./world",
  "./world-sqlite",
  "./world/*",
  "./spatial",
  "./spatial/contracts",
  "./spatial/*",
  "./cognition",
  "./cognition/contracts",
  "./cognition/projects",
  "./cognition/planning",
  "./cognition/design",
  "./cognition/blueprint",
  "./cognition/construction",
  "./cognition/assessment",
  "./cognition/economics",
  "./cognition/environment",
  "./cognition/learning",
  "./cognition/*",
];

function readManifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
}

function importSpecifiers(path: string, source: string): string[] {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

function sourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

test("L5 stays independent while Core depends on it one way", () => {
  const resourcesManifest = readManifest(join(resourcesRoot, "package.json"));
  const coreManifest = readManifest(join(coreRoot, "package.json"));

  assert.equal(resourcesManifest.name, "@ludensagent/cognitive-resources");
  assert.deepEqual(
    Object.keys(resourcesManifest.exports ?? {}).sort(),
    [...L5_EXPORT_KEYS].sort(),
    "L5 exposes only the declared public subpaths and internal wildcards",
  );
  assert.deepEqual(
    Object.keys(resourcesManifest.dependencies ?? {}),
    [],
    "L5 contracts package must not depend on backend packages",
  );
  const resourcesDependencies = {
    ...resourcesManifest.dependencies,
    ...resourcesManifest.devDependencies,
  };
  for (const forbidden of [
    "@ludensagent/core",
    "@ludensagent/capabilities",
  ]) {
    assert.equal(
      Object.hasOwn(resourcesDependencies, forbidden),
      false,
      `L5 must not depend on ${forbidden}`,
    );
  }
  assert.equal(
    coreManifest.dependencies?.["@ludensagent/cognitive-resources"],
    "0.1.0",
    "Core must declare the L5 public package",
  );

  for (const root of ["src", "test"]) {
    for (const path of sourceFiles(join(resourcesRoot, root))) {
      const source = readFileSync(path, "utf8");
      const inMemory = path.includes(`${join("src", "memory")}`);
      const inKnowledge = path.includes(`${join("src", "knowledge")}`);
      for (const specifier of importSpecifiers(path, source)) {
        assert.equal(
          specifier === "@ludensagent/core" ||
            specifier.startsWith("@ludensagent/core/"),
          false,
          `${path} must not import Core`,
        );
        assert.equal(
          specifier === "@ludensagent/capabilities" ||
            specifier.startsWith("@ludensagent/capabilities/"),
          false,
          `${path} must not import capabilities`,
        );
        assert.equal(
          specifier.startsWith("node:") ||
            specifier.startsWith(".") ||
            specifier.startsWith("@ludensagent/cognitive-resources"),
          true,
          `${path} must not import an external backend package: ${specifier}`,
        );
        if (inMemory) {
          assert.equal(
            specifier.startsWith("@ludensagent/cognitive-resources/knowledge"),
            false,
            `${path} must not import Knowledge`,
          );
        }
        if (inKnowledge) {
          assert.equal(
            specifier.startsWith("@ludensagent/cognitive-resources/memory"),
            false,
            `${path} must not import Memory`,
          );
        }
        if (specifier.startsWith(".")) {
          const resolved = resolve(dirname(path), specifier);
          assert.equal(
            resolved === resourcesRoot ||
              resolved.startsWith(`${resourcesRoot}${sep}`),
            true,
            `${path} relative import escapes the L5 package: ${specifier}`,
          );
          if (inMemory) {
            assert.equal(
              resolved.startsWith(
                join(resourcesRoot, "src", "knowledge") + sep,
              ),
              false,
              `${path} must not import Knowledge relatively`,
            );
          }
          if (inKnowledge) {
            assert.equal(
              resolved.startsWith(
                join(resourcesRoot, "src", "memory") + sep,
              ),
              false,
              `${path} must not import Memory relatively`,
            );
          }
        }
      }
    }
  }

  for (const root of ["src", "test"]) {
    for (const path of sourceFiles(join(coreRoot, root))) {
      const source = readFileSync(path, "utf8");
      for (const specifier of importSpecifiers(path, source)) {
        if (specifier.startsWith("@ludensagent/cognitive-resources")) {
          assert.equal(
            L5_PUBLIC_SUBPATHS.has(specifier),
            true,
            `${path} must use an L5 public subpath, got ${specifier}`,
          );
        }
        if (specifier.startsWith(".")) {
          const resolved = resolve(dirname(path), specifier);
          assert.equal(
            resolved.startsWith(`${resourcesRoot}${sep}`),
            false,
            `${path} must not import L5 internals relatively: ${specifier}`,
          );
        }
      }
    }
  }
});

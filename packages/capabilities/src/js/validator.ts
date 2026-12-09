import { Script } from "node:vm";
import ts from "typescript";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  DEFAULT_SKILL_JS_LIMITS,
  type SkillJsDocument,
  type SkillJsLimits,
} from "@ludensagent/capabilities/js/types";
import { readRuntimeLimits } from "@ludensagent/capabilities/js/parser";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import {
  failure,
  type SkillValidationErrorCode,
} from "@ludensagent/capabilities/validation/diagnostics";
import type { SkillCallContract } from "@ludensagent/capabilities/validation/validator";

const forbiddenNames = new Set(
  "arguments eval Function AsyncFunction GeneratorFunction Proxy Reflect WeakRef FinalizationRegistry SharedArrayBuffer Atomics WebAssembly globalThis global window self process require module exports Buffer __dirname __filename setTimeout setInterval setImmediate queueMicrotask fetch XMLHttpRequest WebSocket Worker".split(
    " ",
  ),
);
const forbiddenProperties = new Set(
  "__proto__ prototype constructor __defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__".split(
    " ",
  ),
);

export function inspectJsBodies(
  doc: SkillJsDocument,
  limits: SkillJsLimits = {},
) {
  const bounds = { ...DEFAULT_SKILL_JS_LIMITS, ...limits };
  let nodeCount = 0;
  let maxDepth = 0;
  let callSites = 0;
  let verifyCallSites = 0;
  const codeAliases = new Set<string>();
  const verifyAliases = new Set<string>();
  const bodies = (["code", "verify"] as const).flatMap((key) => {
    const body = doc[key];
    if (body === undefined) return [];
    const filename = key + ".js";
    const source = `async function __ludens_${key === "code" ? "skill" : "verify"}__(inputs, ${key === "verify" ? "output, " : ""}api) {\n${body}\n}`;
    const lastLine = body.split(/\r\n|[\r\n\u2028\u2029]/).length;
    const issue = (
      line: number,
      message: string,
      code: SkillValidationErrorCode = "invalid_ir",
    ) =>
      failure(
        code,
        `js.${key}:line:${Math.min(lastLine, Math.max(1, line))}`,
        message,
      );
    try {
      new Script(source, { filename });
    } catch (error) {
      const line = Number(
        /^[^\n]+?:(\d+)/.exec(
          error instanceof Error ? (error.stack ?? "") : "",
        )?.[1] ?? 2,
      );
      throw issue(
        line - 1,
        error instanceof Error ? error.message : "invalid syntax",
      );
    }
    return [{ key, filename, source, issue }];
  });
  for (const { key, filename, source, issue } of bodies) {
    const file = ts.createSourceFile(
      filename,
      source,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.JS,
    );
    const fn = file.statements[0];
    if (
      file.statements.length !== 1 ||
      !fn ||
      !ts.isFunctionDeclaration(fn) ||
      !fn.body ||
      fn.body.end !== source.length
    ) {
      throw issue(1, "expected a single function body");
    }
    let hasReturn = false;
    const visit = (node: ts.Node, depth: number, nested: boolean): void => {
      nodeCount++;
      maxDepth = Math.max(depth, maxDepth);
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
      const reject = (
        message: string,
        code?: SkillValidationErrorCode,
      ): never => {
        throw issue(line, message, code);
      };
      for (const comment of ts.getLeadingCommentRanges(source, node.pos) ??
        []) {
        if (
          /@ts-(?:ignore|expect-error|nocheck)\b/i.test(
            source.slice(comment.pos, comment.end),
          )
        ) {
          reject("TypeScript diagnostic directives are forbidden");
        }
      }
      if (depth > bounds.maxAstDepth) reject("AST nesting limit exceeded");
      if (ts.isReturnStatement(node) && !nested) hasReturn = true;
      if (
        [
          ts.SyntaxKind.ImportKeyword,
          ts.SyntaxKind.ImportDeclaration,
          ts.SyntaxKind.ExportDeclaration,
          ts.SyntaxKind.ExportAssignment,
          ts.SyntaxKind.WithStatement,
          ts.SyntaxKind.DebuggerStatement,
        ].includes(node.kind)
      ) {
        reject("forbidden construct: " + ts.SyntaxKind[node.kind]);
      }
      if (ts.isIdentifier(node)) {
        const p = node.parent;
        const propertyKey =
          ((ts.isPropertyAccessExpression(p) ||
            ts.isPropertyAssignment(p) ||
            ts.isPropertyDeclaration(p) ||
            ts.isMethodDeclaration(p) ||
            ts.isGetAccessorDeclaration(p) ||
            ts.isSetAccessorDeclaration(p)) &&
            p.name === node) ||
          (ts.isBindingElement(p) && p.propertyName === node);
        if (!propertyKey && forbiddenNames.has(node.text))
          reject("forbidden identifier: " + node.text);
        if (node.text === "api" && !propertyKey) {
          if (
            !ts.isPropertyAccessExpression(p) ||
            p.expression !== node ||
            !ts.isCallExpression(p.parent) ||
            p.parent.expression !== p
          )
            throw issue(line, "api requires a direct method call");
          const method = p.name.text;
          const arg = p.parent.arguments[0];
          if (method === "call") {
            if (!arg || !ts.isStringLiteralLike(arg))
              throw issue(
                line,
                "call target must be a static declared dependency alias",
              );
            if (!Object.hasOwn(doc.dependencies, arg.text))
              reject(
                "unknown dependency alias; declared: " +
                  Object.keys(doc.dependencies).join(", "),
                "dependency_missing",
              );
            (key === "verify" ? verifyAliases : codeAliases).add(arg.text);
            callSites++;
            if (key === "verify") verifyCallSites++;
            if (callSites > bounds.maxCallSites)
              reject("call site limit exceeded");
          } else if (method === "sleep") {
            const ms =
              arg &&
              (ts.isNumericLiteral(arg) || ts.isPrefixUnaryExpression(arg))
                ? Number(arg.getText().replaceAll("_", ""))
                : NaN;
            if (
              Number.isFinite(ms) &&
              (ms < 1 ||
                ms >
                  (doc.limits?.maxSleepMsPerCall ?? bounds.maxSleepMsPerCall))
            )
              reject("literal sleep exceeds permitted range");
          } else if (
            method !== "log" &&
            !(key === "code" && method === "progress")
          )
            reject("unsupported api method: " + method);
        }
      }
      const property = ts.isPropertyAccessExpression(node)
        ? node.name
        : ts.isElementAccessExpression(node)
          ? node.argumentExpression
          : undefined;
      if (
        property &&
        (ts.isStringLiteralLike(property) ||
          (ts.isPropertyAccessExpression(node) && ts.isIdentifier(property))) &&
        forbiddenProperties.has(property.text)
      )
        reject("forbidden property: " + property.text);
      ts.forEachChild(node, (child) =>
        visit(child, depth + 1, nested || ts.isFunctionLike(node)),
      );
    };
    fn.body.statements.forEach((statement) => visit(statement, 1, false));
    if (!hasReturn) throw issue(1, "function body must return a value");
  }
  return {
    nodeCount,
    maxDepth,
    callSites,
    verifyCallSites,
    codeAliases: [...codeAliases],
    verifyAliases: [...verifyAliases],
    referencedAliases: [...new Set([...codeAliases, ...verifyAliases])],
  };
}

function schemaType(schema: SkillDataSchema, asValue = false): string {
  if (schema.type === "array")
    return `Array<${schemaType(schema.items, asValue)}>`;
  if (schema.type === "object") {
    const fields = Object.entries(schema.fields).map(
      ([key, value]) =>
        `${JSON.stringify(key)}${schema.optional?.includes(key) ? "?" : ""}: ${schemaType(value, asValue)}`,
    );
    if (schema.additional) fields.push("[key: string]: unknown");
    if (!fields.length && !asValue) return "Record<string, never>";
    return "{ " + fields.join("; ") + " }";
  }
  return (
    schema.enum?.map((value) => JSON.stringify(value)).join(" | ") ??
    schema.type
  );
}

const library = `
interface Object {
  toString(): string;
}
interface Function {}
interface CallableFunction extends Function {}
interface NewableFunction extends Function {}
interface IArguments {
  length: number;
  [i: number]: unknown;
}
interface Boolean {}
interface Number {
  toString(radix?: number): string;
  toFixed(digits?: number): string;
}
interface RegExpMatchArray extends Array<string> { index?: number; input?: string; groups?: Record<string, string> }
interface RegExpExecArray extends RegExpMatchArray { index: number; input: string }
interface RegExp {
  test(value: string): boolean;
  exec(value: string): RegExpExecArray | null;
}
declare var RegExp: { new (pattern: string, flags?: string): RegExp };
interface String {
  readonly length: number;
  [i: number]: string;
  trim(): string;
  startsWith(s: string): boolean;
  endsWith(s: string): boolean;
  match(pattern: string | RegExp): RegExpMatchArray | null;
  replace(search: string | RegExp, replacement: string): string;
  replace(search: string | RegExp, replacer: (substring: string, ...args: unknown[]) => string): string;
  indexOf(s: string): number;
  lastIndexOf(s: string, position?: number): number;
  includes(s: string): boolean;
  padStart(maxLength: number, fillString?: string): string;
  padEnd(maxLength: number, fillString?: string): string;
  repeat(count: number): string;
  split(s: string | RegExp): string[];
  toLowerCase(): string;
  toUpperCase(): string;
  slice(start?: number, end?: number): string;
}
interface Symbol {}
declare var Symbol: { readonly iterator: unique symbol };
interface Iterable<T> {
  [Symbol.iterator](): Iterator<T>;
}
interface Iterator<T> {
  next(): { done?: false; value: T } | { done: true; value: undefined };
}
interface IterableIterator<T> extends Iterator<T>, Iterable<T> {}
interface ReadonlyArray<T> extends Iterable<T> {
  readonly length: number;
  readonly [n: number]: T;
  map<U>(fn: (item: T, index: number) => U): U[];
  flat<D extends number = 1>(depth?: D): unknown[];
  flatMap<U>(fn: (item: T, index: number) => U | readonly U[]): U[];
  filter(fn: (item: T, index: number) => unknown): T[];
  find(fn: (item: T) => unknown): T;
  at(index: number): T;
  indexOf(value: T): number;
  concat(...items: (T | T[])[]): T[];
  some(fn: (item: T) => unknown): boolean;
  every(fn: (item: T) => unknown): boolean;
  includes(value: T): boolean;
  join(sep?: string): string;
  slice(start?: number, end?: number): T[];
  forEach(fn: (item: T, index: number) => void): void;
  reduce<U>(fn: (acc: U, item: T) => U, initial: U): U;
}
interface Array<T> extends ReadonlyArray<T> {
  [n: number]: T;
  push(...values: T[]): number;
  pop(): T;
  shift(): T | undefined;
  unshift(...items: T[]): number;
  splice(start: number, deleteCount?: number, ...items: T[]): T[];
  sort(fn?: (a: T, b: T) => number): this;
}
declare var Array: {
  from<T>(items: Iterable<T>): T[];
  isArray(value: unknown): value is unknown[];
};
declare var Object: {
  assign<T extends object, U>(target: T, source: U): T & U;
  assign<T extends object, U, V>(target: T, source1: U, source2: V): T & U & V;
  assign<T extends object>(target: T, ...sources: Record<string, unknown>[]): T & Record<string, unknown>;
  fromEntries<T = unknown>(entries: Iterable<readonly [string, T]>): Record<string, T>;
  keys(value: object): string[];
  values<T>(value: Record<string, T>): T[];
  entries<T>(value: Record<string, T>): [string, T][];
  hasOwn(value: object, key: string): boolean;
};
declare var String: (value?: unknown) => string,
  Boolean: (value?: unknown) => boolean;
declare var Number: {
  (value?: unknown): number;
  readonly NaN: number;
  readonly MAX_SAFE_INTEGER: number;
  readonly MIN_SAFE_INTEGER: number;
  isFinite(value: unknown): boolean;
  isInteger(value: unknown): boolean;
  isNaN(value: unknown): boolean;
};
declare var Math: {
  readonly PI: number;
  readonly E: number;
  readonly LN2: number;
  readonly SQRT2: number;
  abs(n: number): number;
  floor(n: number): number;
  ceil(n: number): number;
  round(n: number): number;
  trunc(n: number): number;
  min(...values: number[]): number;
  max(...values: number[]): number;
  sign(n: number): number;
  sqrt(n: number): number;
  pow(n: number, p: number): number;
  hypot(...values: number[]): number;
  random(): number;
  log(n: number): number;
  exp(n: number): number;
  sin(n: number): number;
  cos(n: number): number;
  tan(n: number): number;
  atan2(y: number, x: number): number;
};
declare var JSON: {
  stringify(value: unknown): string;
  parse(text: string): unknown;
};
interface PromiseLike<T> {
  then<U>(fn: (value: T) => U | PromiseLike<U>): PromiseLike<U>;
}
interface Promise<T> extends PromiseLike<T> {
  then<U>(fn: (value: T) => U | PromiseLike<U>): Promise<U>;
}
declare var Promise: {
  new <T>(
    executor: (
      resolve: (value: T | PromiseLike<T>) => void,
      reject: (reason?: unknown) => void,
    ) => void,
  ): Promise<T>;
  resolve(): Promise<void>;
  resolve<T>(value: T): Promise<T>;
  all<T>(values: Promise<T>[]): Promise<T[]>;
};
interface Date {
  getTime(): number;
  toISOString(): string;
}
declare var Date: { new (value?: number | string): Date; now(): number };
interface Map<K, V> extends Iterable<[K, V]> {
  keys(): IterableIterator<K>;
  values(): IterableIterator<V>;
  entries(): IterableIterator<[K, V]>;
  clear(): void;
  delete(key: K): boolean;
  get(key: K): V;
  set(key: K, value: V): this;
  has(key: K): boolean;
  size: number;
}
declare var Map: {
  new <K = unknown, V = unknown>(items?: Iterable<[K, V]>): Map<K, V>;
};
interface Set<T> extends Iterable<T> {
  values(): IterableIterator<T>;
  clear(): void;
  delete(value: T): boolean;
  has(value: T): boolean;
  add(value: T): this;
  size: number;
}
declare var Set: { new <T = unknown>(items?: Iterable<T>): Set<T> };
interface Error {
  message: string;
  name: string;
}
declare var Error: { new (message?: string): Error },
  TypeError: typeof Error,
  RangeError: typeof Error;
type Record<K extends string | number | symbol, T> = { [P in K]: T };
type Partial<T> = { [P in keyof T]?: T[P] };
type Readonly<T> = { readonly [P in keyof T]: T[P] };
declare function parseInt(s: string, radix?: number): number;
declare function parseFloat(s: string): number;
declare function isNaN(n: number): boolean;
declare function isFinite(n: number): boolean;
`;

export interface JsDocumentValidationInput {
  readonly document: SkillJsDocument;
  readonly dependencyRefs: readonly SkillRef[];
  readonly input: SkillDataSchema;
  readonly output: SkillDataSchema;
  readonly callContracts: ReadonlyMap<string, SkillCallContract>;
  readonly limits?: SkillJsLimits;
}

export function validateJsDependencies(
  doc: SkillJsDocument,
  refs: readonly SkillRef[],
) {
  const aliases = new Set(Object.values(doc.dependencies).map(skillRefKey));
  const declared = new Set(refs.map(skillRefKey));
  for (const key of aliases)
    if (!declared.has(key))
      throw failure(
        "dependency_mismatch",
        "js.dependencies",
        "dependency differs from definition: " + key,
      );
  for (const key of declared)
    if (!aliases.has(key))
      throw failure(
        "dependency_missing",
        "js.dependencies",
        "missing declared dependency: " + key,
      );
}

export function validateJsDocument(input: JsDocumentValidationInput) {
  const doc = input.document;
  validateJsDependencies(doc, input.dependencyRefs);
  if (doc.limits) readRuntimeLimits(doc.limits);
  const facts = inspectJsBodies(doc, input.limits);
  const calls = Object.entries(doc.dependencies).map(([alias, ref]) => {
    const contract = input.callContracts.get(skillRefKey(ref));
    if (!contract)
      throw failure(
        "dependency_missing",
        "js.dependencies." + alias,
        "missing dependency contract",
      );
    return `call(alias:${JSON.stringify(alias)}, inputs:${schemaType(contract.input.input)}):Promise<SkillJsCallResult<${schemaType(contract.output.output, true)}>>;`;
  });
  const files = new Map([
    ["lib.ludens.d.ts", library],
    [
      "contracts.d.ts",
      `
      type SkillInputs = ${schemaType(doc.inputSchema ?? input.input, true)}; type SkillOutput = ${schemaType(doc.outputSchema ?? input.output)};
      type SkillJsCallResult<T> =
        | { readonly ok:true; readonly status:"completed"; readonly output:T; readonly summary:string }
        | { readonly ok:false; readonly status:"rejected"|"failed"|"unknown"|"cancelled"; readonly summary:string; readonly error?:{ readonly code:string; readonly message:string } };
      interface VerifyApi { ${calls.join("\n")} sleep(ms:number):Promise<void>;log(message:string):void }
      interface SkillJsApi extends VerifyApi { progress(fraction:number,summary?:string):void }
      type VerifyResult = {ok:boolean;reason?:string;evidence?:Record<string,unknown>};
    `,
    ],
    [
      "skill.ts",
      `async function __ludens_skill__(inputs:SkillInputs,api:SkillJsApi):Promise<SkillOutput>{\n${doc.code}\n}\nexport {};`,
    ],
  ]);
  if (doc.verify !== undefined)
    files.set(
      "verify.ts",
      `async function __ludens_verify__(inputs:SkillInputs,output:SkillOutput,api:VerifyApi):Promise<VerifyResult>{\n${doc.verify}\n}\nexport {};`,
    );
  const program = ts.createProgram(
    [...files.keys()],
    {
      noLib: true,
      noResolve: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      noImplicitReturns: true,
      strictNullChecks: false,
    },
    {
      getSourceFile(name, target) {
        const source = files.get(name);
        return source === undefined
          ? undefined
          : ts.createSourceFile(name, source, target);
      },
      getDefaultLibFileName: () => "lib.ludens.d.ts",
      writeFile() {},
      getCurrentDirectory: () => "",
      getDirectories: () => [],
      fileExists: (name) => files.has(name),
      readFile: (name) => files.get(name),
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
    },
  );
  const diagnostics = [];
  for (const [filename, key] of [
    ["skill.ts", "code"],
    ["verify.ts", "verify"],
  ] as const) {
    const file = program.getSourceFile(filename);
    if (!file) continue;
    for (const diagnostic of program.getSemanticDiagnostics(file).slice(0, 5 - diagnostics.length)) {
      const { line, character } = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      // The generated function declaration occupies the first line.
      const path = `js.${key}:line:${Math.max(1, line)}`;
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
      diagnostics.push({ path, text: `${path}:column:${character + 1} ${message}` });
    }
    if (diagnostics.length === 5) break;
  }
  if (diagnostics.length > 0) {
    // Share the 400-character public diagnostic budget across all locations.
    const chars = Math.floor(400 / diagnostics.length) - 1;
    throw failure("dataflow_invalid", diagnostics[0].path, diagnostics
      .map(({ text }) =>
        text.length <= chars
          ? text
          : text.slice(0, chars - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
      )
      .join("\n"));
  }
  return {
    ...facts,
    verifyCallTargets: facts.verifyAliases.map(
      (alias) => doc.dependencies[alias]!,
    ),
  };
}

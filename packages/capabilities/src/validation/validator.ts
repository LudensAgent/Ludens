/**
 * L6.3 static Skill validator.
 *
 * Validates one exact Skill definition and its direct IR call targets: kind and
 * execution representation, IR schema, contract mappings, scoped typed data
 * flow, conditions, and bounded control flow. It never executes a Skill, reads
 * an Adapter, or mutates the Registry.
 */

import { parseDerivedArtifact } from "@ludensagent/capabilities/js/parser";
import {
  SKILL_JS_FORMAT,
  SKILL_JS_LIMIT_KEYS,
  type SkillJsLimits,
  type SkillJsDocument,
} from "@ludensagent/capabilities/js/types";
import {
  validateJsDependencies,
  validateJsDocument,
} from "@ludensagent/capabilities/js/validator";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { SKILL_IR_LIMIT_KEYS } from "@ludensagent/capabilities/ir/types";
import type {
  SkillIrDocument,
  SkillIrLimits,
  SkillIrNode,
  SkillIrParseSuccess,
} from "@ludensagent/capabilities/ir/types";
import { RegistryError } from "@ludensagent/capabilities/registry/errors";
import type { ExactSkillView } from "@ludensagent/capabilities/registry";
import {
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import {
  validateCondition,
  validateExpressionRecord,
  expressionSchema,
  readContractDefinition,
  type ContractDefinition,
  type ContractResolver,
  type DataFlowScope,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import {
  SkillValidationFailure,
  failure,
} from "@ludensagent/capabilities/validation/diagnostics";
import type {
  SkillValidationDiagnostic,
  SkillValidationErrorCode,
} from "@ludensagent/capabilities/validation/diagnostics";

export const SKILL_VALIDATOR_ID = "ludens.skill-validator";
export const SKILL_VALIDATOR_VERSION = "1";

/** Narrow exact-read seam; the caller binds the trusted RegistryContext. */
export interface SkillExactReader {
  getExact(ref: SkillRef): Promise<ExactSkillView>;
}

export interface SkillValidationLimits extends SkillIrLimits, SkillJsLimits {
  readonly maxDiagnostics?: number;
}

export const SKILL_VALIDATION_LIMIT_KEYS = [
  ...SKILL_IR_LIMIT_KEYS,
  ...SKILL_JS_LIMIT_KEYS,
  "maxDiagnostics",
] as const;

export interface SkillValidationOptions {
  readonly reader: SkillExactReader;
  readonly contractResolver: ContractResolver;
  readonly limits?: SkillValidationLimits;
}

export interface IrDocumentValidationInput {
  readonly document: SkillIrDocument;
  readonly input: SkillDataSchema;
  readonly output: SkillDataSchema;
  readonly callContracts: ReadonlyMap<string, SkillCallContract>;
}

/**
 * Validate one standalone IR document against its root contracts and direct
 * call-target contracts. Used for a derived Skill and for a trusted one-shot
 * sequence root that has no Registry definition of its own.
 */
export function validateIrDocument(
  input: IrDocumentValidationInput,
): void {
  const scope: DataFlowScope = {
    input: input.input,
    item: null,
    calls: new Map(),
  };
  const finalScope = analyzeNode(
    input.document.root,
    scope,
    input.callContracts,
    "ir.root",
  );
  validateExpressionRecord(
    input.document.outputs,
    input.output,
    finalScope,
    "ir.outputs",
  );
}

export interface SkillCallContract {
  readonly input: ContractDefinition;
  readonly output: ContractDefinition;
}

export interface SkillValidationAnalysis {
  readonly view: ExactSkillView;
  readonly ir: SkillIrDocument | null;
  readonly js: SkillJsDocument | null;
  readonly verifyCallTargets?: readonly SkillRef[];
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly callSites: number;
  readonly directDependencyRefs: readonly SkillRef[];
  readonly inputContract: ContractDefinition;
  readonly outputContract: ContractDefinition;
  readonly callContracts: ReadonlyMap<string, SkillCallContract>;
}

export type SkillValidationFailureStatus =
  | "invalid"
  | "unknown"
  | "unavailable";

export type SkillValidationOutcome =
  | {
      readonly status: "valid";
      readonly root: SkillRef;
      readonly contentHash: string;
      readonly validatorId: string;
      readonly validatorVersion: string;
      readonly diagnostics: readonly [];
      readonly dependencyRefs: readonly SkillRef[];
      readonly analysis: SkillValidationAnalysis;
    }
  | {
      readonly status: SkillValidationFailureStatus;
      /** Null only when the caller supplied an invalid SkillRef. */
      readonly root: SkillRef | null;
      readonly contentHash: string | undefined;
      readonly validatorId: string;
      readonly validatorVersion: string;
      readonly diagnostics: readonly SkillValidationDiagnostic[];
    };

export interface SkillValidator {
  validate(ref: SkillRef): Promise<SkillValidationOutcome>;
}

interface ResolvedValidationLimits {
  readonly ir: SkillIrLimits;
  readonly js: SkillJsLimits;
  readonly maxDiagnostics: number;
}

function resolveValidationLimits(
  limits: SkillValidationLimits | undefined,
): ResolvedValidationLimits {
  if (limits === undefined) {
    return { ir: {}, js: {}, maxDiagnostics: 64 };
  }
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) {
    throw failure("invalid_input", "limits", "must be an object");
  }
  const maxDiagnostics = limits.maxDiagnostics ?? 64;
  if (!Number.isInteger(maxDiagnostics) || maxDiagnostics < 1) {
    throw failure(
      "invalid_input",
      "limits.maxDiagnostics",
      "must be a positive integer",
    );
  }
  const unknown = Object.keys(limits).find(
    (key) => !(SKILL_VALIDATION_LIMIT_KEYS as readonly string[]).includes(key),
  );
  if (unknown !== undefined) {
    throw failure(
      "invalid_input",
      `limits.${unknown}`,
      "is not a supported field",
    );
  }
  const ir: Record<string, number> = {};
  const js: Record<string, number> = {};
  for (const key of [...SKILL_IR_LIMIT_KEYS, ...SKILL_JS_LIMIT_KEYS]) {
    const value = limits[key];
    if (value === undefined) {
      continue;
    }
    if (!Number.isInteger(value) || value < 1) {
      throw failure(
        "invalid_input",
        `limits.${key}`,
        "must be a positive integer",
      );
    }
    if ((SKILL_IR_LIMIT_KEYS as readonly string[]).includes(key))
      ir[key] = value;
    if ((SKILL_JS_LIMIT_KEYS as readonly string[]).includes(key))
      js[key] = value;
  }
  return { ir, js, maxDiagnostics };
}

function failureStatus(
  code: SkillValidationErrorCode,
): SkillValidationFailureStatus {
  if (code === "validation_unavailable") {
    return "unavailable";
  }
  if (code === "binding_unknown") {
    return "unknown";
  }
  if (code === "permission_denied") {
    return "unavailable";
  }
  return "invalid";
}

async function readExact(
  reader: SkillExactReader,
  ref: SkillRef,
  path: string,
): Promise<ExactSkillView> {
  try {
    return await reader.getExact(ref);
  } catch (error) {
    if (error instanceof RegistryError) {
      if (error.code === "not_found") {
        throw failure("skill_not_found", path, "exact Skill definition does not exist");
      }
      if (error.code === "permission_denied") {
        throw failure("permission_denied", path, "exact read is not authorized");
      }
    }
    throw failure(
      "validation_unavailable",
      path,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function resolveContract(
  resolver: ContractResolver,
  ref: { readonly id: string; readonly version: string },
  path: string,
): Promise<ContractDefinition> {
  let value: unknown;
  try {
    value = await resolver.resolve(ref);
  } catch (error) {
    throw failure(
      "validation_unavailable",
      path,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (value === null) {
    throw failure(
      "contract_not_found",
      path,
      `contract ${ref.id}@${ref.version} is not available`,
    );
  }
  return readContractDefinition(value, ref);
}

function collectCallTargets(
  node: SkillIrNode,
  targets: SkillRef[],
  seen: Set<string>,
): void {
  switch (node.type) {
    case "sequence":
      node.steps.forEach((step) => collectCallTargets(step, targets, seen));
      return;
    case "call": {
      const key = skillRefKey(node.target);
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(node.target);
      }
      return;
    }
    case "if":
      collectCallTargets(node.then, targets, seen);
      if (node.else !== undefined) {
        collectCallTargets(node.else, targets, seen);
      }
      if (node.unknown !== undefined) {
        collectCallTargets(node.unknown, targets, seen);
      }
      return;
    case "foreach":
    case "repeat":
      collectCallTargets(node.body, targets, seen);
      return;
  }
}

function cloneScope(
  scope: DataFlowScope,
  itemOverride?: SkillDataSchema | null,
): DataFlowScope {
  return {
    input: scope.input,
    item: itemOverride === undefined ? scope.item : itemOverride,
    calls: new Map(scope.calls),
  };
}

/**
 * Analyse one node and return the values available after it on the successful
 * path. Branch and loop-local call outputs deliberately do not escape: the IR
 * has no merge or loop-result syntax in schema 1.
 */
function analyzeNode(
  node: SkillIrNode,
  scope: DataFlowScope,
  callContracts: ReadonlyMap<string, SkillCallContract>,
  path: string,
): DataFlowScope {
  switch (node.type) {
    case "sequence": {
      let current = scope;
      node.steps.forEach((step, index) => {
        current = analyzeNode(
          step,
          current,
          callContracts,
          `${path}.steps[${index}]`,
        );
      });
      return current;
    }
    case "call": {
      // The factory resolves every reachable call target before analysis.
      const contract = callContracts.get(
        skillRefKey(node.target),
      ) as SkillCallContract;
      validateExpressionRecord(
        node.inputs,
        contract.input.input,
        scope,
        `${path}.inputs`,
      );
      const calls = new Map(scope.calls);
      calls.set(node.callId, contract.output.output);
      return { ...scope, calls };
    }
    case "if": {
      validateCondition(node.condition, scope, `${path}.condition`);
      const thenScope = analyzeNode(
        node.then,
        cloneScope(scope),
        callContracts,
        `${path}.then`,
      );
      if (node.else !== undefined) {
        analyzeNode(node.else, cloneScope(scope), callContracts, `${path}.else`);
      }
      if (node.unknown !== undefined) {
        analyzeNode(
          node.unknown,
          cloneScope(scope),
          callContracts,
          `${path}.unknown`,
        );
      }
      // A guarded step whose false and unknown paths both stop cannot fall
      // through, so its then-outputs are available to later sequence steps.
      return node.onFalse === "stop" &&
        node.onUnknown === "stop" &&
        node.else === undefined &&
        node.unknown === undefined
        ? thenScope
        : scope;
    }
    case "foreach": {
      const over = expressionSchema(node.over, scope, `${path}.over`);
      if (over.type !== "array") {
        throw failure(
          "dataflow_invalid",
          `${path}.over`,
          "foreach collection must be an array",
        );
      }
      analyzeNode(
        node.body,
        cloneScope(scope, over.items),
        callContracts,
        `${path}.body`,
      );
      return scope;
    }
    case "repeat": {
      const bodyScope = analyzeNode(
        node.body,
        cloneScope(scope),
        callContracts,
        `${path}.body`,
      );
      if (node.until !== undefined) {
        validateCondition(node.until, bodyScope, `${path}.until`);
      }
      return scope;
    }
  }
}

function validateDefinition(
  view: ExactSkillView,
  ref: SkillRef,
  contracts: {
    readonly input: ContractDefinition;
    readonly output: ContractDefinition;
  },
  callContracts: ReadonlyMap<string, SkillCallContract>,
  limits: SkillJsLimits,
  js: SkillJsDocument | undefined,
  parsedIr: SkillIrParseSuccess | undefined,
): SkillValidationAnalysis {
  const definition = view.definition;
  if (skillRefKey(definition) !== skillRefKey(ref)) {
    throw failure(
      "content_identity_mismatch",
      "definition",
      "exact read returned a different Skill identity",
    );
  }

  if (definition.kind === "base") {
    if (definition.execution.type !== "base") {
      throw failure(
        "invalid_ir",
        "definition.execution",
        "base definition must use a base execution contract",
      );
    }
    const registration = view.baseRegistration;
    if (registration === null) {
      throw failure(
        "binding_unknown",
        "definition",
        "base definition has no trusted registration",
      );
    }
    if (skillRefKey(registration.ref) !== skillRefKey(ref)) {
      throw failure(
        "content_identity_mismatch",
        "baseRegistration.ref",
        "registration does not match the exact SkillRef",
      );
    }
    if (registration.status !== "registered") {
      throw failure(
        "binding_unknown",
        "baseRegistration.status",
        "base registration is not active",
      );
    }
    if (
      registration.contract.id !== definition.execution.contract.id ||
      registration.contract.version !== definition.execution.contract.version
    ) {
      throw failure(
        "contract_mismatch",
        "baseRegistration.contract",
        "registration contract does not match the definition execution contract",
      );
    }
    return {
      view,
      ir: null,
      js: null,
      nodeCount: 0,
      maxDepth: 0,
      callSites: 0,
      directDependencyRefs: definition.dependencyRefs,
      inputContract: contracts.input,
      outputContract: contracts.output,
      callContracts,
    };
  }

  // The factory validates the derived execution representation and parses the
  // artifact before calling this function.
  if (js) {
    const inputContract = applyInlineInputSchema(
      contracts.input,
      js.inputSchema,
    );
    const outputContract = js.outputSchema
      ? { ...contracts.output, output: js.outputSchema }
      : contracts.output;
    const { nodeCount, maxDepth, callSites, verifyCallTargets } =
      validateJsDocument({
        document: js,
        dependencyRefs: definition.dependencyRefs,
        input: inputContract.input,
        output: outputContract.output,
        callContracts,
        limits,
      });
    return {
      view,
      js,
      ir: null,
      inputContract,
      outputContract,
      callContracts,
      nodeCount,
      maxDepth,
      callSites,
      verifyCallTargets,
      directDependencyRefs: definition.dependencyRefs,
    };
  }
  const parsed = parsedIr as SkillIrParseSuccess;

  const targets: SkillRef[] = [];
  collectCallTargets(parsed.document.root, targets, new Set());
  const targetKeys = new Set(targets.map(skillRefKey));
  const declaredKeys = new Set(definition.dependencyRefs.map(skillRefKey));
  for (const target of targets) {
    if (!declaredKeys.has(skillRefKey(target))) {
      throw failure(
        "dependency_mismatch",
        "definition.dependencyRefs",
        "an IR call target is not declared as a runtime dependency",
      );
    }
  }
  for (const declared of definition.dependencyRefs) {
    if (!targetKeys.has(skillRefKey(declared))) {
      throw failure(
        "dependency_mismatch",
        "definition.dependencyRefs",
        "a declared dependency is not used by any IR call target",
      );
    }
  }

  const effectiveInputContract = applyInlineInputSchema(
    contracts.input,
    parsed.document.inputSchema,
  );

  validateIrDocument({
    document: parsed.document,
    input: effectiveInputContract.input,
    output: contracts.output.output,
    callContracts,
  });

  return {
    view,
    ir: parsed.document,
    js: null,
    nodeCount: parsed.nodeCount,
    maxDepth: parsed.maxDepth,
    callSites: parsed.callSites,
    directDependencyRefs: definition.dependencyRefs,
    inputContract: effectiveInputContract,
    outputContract: contracts.output,
    callContracts,
  };
}

function applyInlineInputSchema(
  base: ContractDefinition,
  inlineSchema: SkillDataSchema | undefined,
): ContractDefinition {
  if (inlineSchema === undefined) {
    return base;
  }
  const { inputConstraints: _droppedConstraints, ...rest } = base;
  return { ...rest, input: inlineSchema };
}

export function createSkillValidator(
  options: SkillValidationOptions,
): SkillValidator {
  if (typeof options !== "object" || options === null) {
    throw failure("invalid_input", "options", "must be an object");
  }
  if (
    typeof options.reader !== "object" ||
    options.reader === null ||
    typeof options.reader.getExact !== "function"
  ) {
    throw failure("invalid_input", "options.reader", "must provide getExact");
  }
  if (
    typeof options.contractResolver !== "object" ||
    options.contractResolver === null ||
    typeof options.contractResolver.resolve !== "function"
  ) {
    throw failure(
      "invalid_input",
      "options.contractResolver",
      "must provide resolve",
    );
  }
  const limits = resolveValidationLimits(options.limits);
  const reader = options.reader;

  return {
    async validate(refValue): Promise<SkillValidationOutcome> {
      let root: SkillRef;
      try {
        root = validateSkillRef(refValue, "ref");
      } catch (error) {
        return {
          status: "invalid",
          root: null,
          contentHash: undefined,
          validatorId: SKILL_VALIDATOR_ID,
          validatorVersion: SKILL_VALIDATOR_VERSION,
          diagnostics: [
            {
              code: "invalid_skill_ref",
              severity: "error",
              path: "ref",
              message:
                error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }

      try {
        const view = await readExact(reader, root, "definition");
        const definition = view.definition;
        const inputContract = await resolveContract(
          options.contractResolver,
          definition.inputContract,
          "definition.inputContract",
        );
        const outputContract = await resolveContract(
          options.contractResolver,
          definition.outputContract,
          "definition.outputContract",
        );

        const callContracts = new Map<string, SkillCallContract>();
        let js: SkillJsDocument | undefined;
        let parsedIr: SkillIrParseSuccess | undefined;
        if (definition.kind === "derived") {
          if (definition.execution.type !== "derived") {
            throw failure(
              "invalid_ir",
              "definition.execution",
              "derived definition must use a derived execution artifact",
            );
          }
          // Read every direct target before analysis so input/output contract
          // lookups are resolved once and stay exact.
          const content = definition.execution.artifact.content;
          const rootArtifact = parseDerivedArtifact(content, limits);
          if (!rootArtifact.ok) {
            const first = rootArtifact.diagnostics[0]!;
            throw new SkillValidationFailure(
              first.code,
              first.path,
              first.message,
            );
          }
          const targets: SkillRef[] = [];
          if ("nodeCount" in rootArtifact) {
            parsedIr = rootArtifact;
            collectCallTargets(rootArtifact.document.root, targets, new Set());
          } else {
            js = rootArtifact.document;
            validateJsDependencies(js, definition.dependencyRefs);
            targets.push(...definition.dependencyRefs);
          }
          for (const target of targets) {
            const targetKey = skillRefKey(target);
            const targetView = await readExact(
              reader,
              target,
              "call.target",
            );
            if (skillRefKey(targetView.definition) !== targetKey) {
              throw failure(
                "content_identity_mismatch",
                "call.target",
                "call target resolved to a different identity",
              );
            }
            const baseTargetInput = await resolveContract(
              options.contractResolver,
              targetView.definition.inputContract,
              "call.target.inputContract",
            );
            let targetInput = baseTargetInput;
            let inlineOutput: SkillDataSchema | undefined;
            if (
              targetView.definition.kind === "derived" &&
              targetView.definition.execution.type === "derived"
            ) {
              const content = targetView.definition.execution.artifact.content;
              const targetArtifact = parseDerivedArtifact(content, limits);
              if (!targetArtifact.ok) {
                const first = targetArtifact.diagnostics[0]!;
                throw new SkillValidationFailure(
                  first.code,
                  first.path,
                  first.message,
                );
              }
              if (targetArtifact.document.format === SKILL_JS_FORMAT)
                inlineOutput = targetArtifact.document.outputSchema;
              targetInput = applyInlineInputSchema(
                baseTargetInput,
                targetArtifact.document.inputSchema,
              );
            }
            const targetOutput = await resolveContract(
              options.contractResolver,
              targetView.definition.outputContract,
              "call.target.outputContract",
            );
            callContracts.set(targetKey, {
              input: targetInput,
              output: inlineOutput
                ? { ...targetOutput, output: inlineOutput }
                : targetOutput,
            });
          }
        }

        const analysis = validateDefinition(
          view,
          root,
          { input: inputContract, output: outputContract },
          callContracts,
          limits.js,
          js,
          parsedIr,
        );
        return {
          status: "valid",
          root,
          contentHash: root.contentHash,
          validatorId: SKILL_VALIDATOR_ID,
          validatorVersion: SKILL_VALIDATOR_VERSION,
          diagnostics: [],
          dependencyRefs: analysis.directDependencyRefs,
          analysis,
        };
      } catch (error) {
        const diagnosed =
          error instanceof SkillValidationFailure
            ? (error as SkillValidationFailure)
            : new SkillValidationFailure(
                "validation_unavailable",
                "definition",
                error instanceof Error ? error.message : String(error),
              );
        return {
          status: failureStatus(diagnosed.code),
          root,
          contentHash: root.contentHash,
          validatorId: SKILL_VALIDATOR_ID,
          validatorVersion: SKILL_VALIDATOR_VERSION,
          diagnostics: [diagnosed.diagnostic()].slice(
            0,
            limits.maxDiagnostics,
          ),
        };
      }
    },
  };
}

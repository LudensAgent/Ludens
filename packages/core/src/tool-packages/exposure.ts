import { estimateRuntimeMessageTokens } from "@ludens/core/context/guidance.ts";
import { createTokenEstimator } from "@ludens/core/context/token-estimator.ts";
import {
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludens/core/protocol/guards.ts";
import {
  createToolRegistry,
  type ToolExposureMetadata,
  type ToolExposurePackageRef,
  type ToolExposureSnapshot,
  type ToolRegistry,
} from "@ludens/core/tools/registry.ts";
import type { RegisteredTool } from "@ludens/core/tools/types.ts";
import { ToolPackageError } from "@ludens/core/tool-packages/errors.ts";
import {
  TOOL_PACKAGE_TOOL_NAMES,
  type ToolDisclosureLimits,
  type ToolDisclosureRunLimits,
  type ToolPackageCatalog,
} from "@ludens/core/tool-packages/types.ts";

export const DEFAULT_TOOL_DISCLOSURE_LIMITS = {
  maxVisibleTools: 32,
  maxActivePackages: 8,
  maxSchemaTokens: 8_000,
  maxGuidanceTokens: 1_200,
  maxQuickGuideChars: 4_000,
} as const satisfies ToolDisclosureLimits;

const MAX_DIAGNOSTICS = 32;
const MAX_DIAGNOSTIC_CHARS = 400;
const tokenEstimator = createTokenEstimator();

function boundedDiagnostic(message: string): string {
  return message.length <= MAX_DIAGNOSTIC_CHARS
    ? message
    : `${message.slice(0, MAX_DIAGNOSTIC_CHARS - 3)}...`;
}

const MANAGEMENT_DESCRIPTIONS: Record<
  keyof typeof TOOL_PACKAGE_TOOL_NAMES,
  string
> = {
  discover: "discover searches the package catalog",
  read: "read reads package documentation",
  load: "load enables a package for later model calls",
  unload: "unload removes a package's tools from later model calls",
};

export interface ToolExposureInput {
  /** Source registry. The result is an independent restricted snapshot. */
  readonly registry: ToolRegistry;
  readonly catalog: ToolPackageCatalog;

  /** Tools always visible regardless of active packages. */
  readonly residentToolNames: readonly string[];

  /** Packages accepted for this Model Call. */
  readonly activePackageIds: readonly string[];

  /** Monotonic Run-scoped disclosure revision. */
  readonly revision: number;

  /** Caller-owned trace entries, such as preload skips. Never prompt text. */
  readonly diagnostics?: readonly string[];

  /** Effective Run-profile constraints; tighter than the static limits. */
  readonly runLimits?: ToolDisclosureRunLimits;

  readonly limits?: Partial<ToolDisclosureLimits>;
}

export interface ToolExposureResult {
  /** The exact ToolRegistry to pass to both request building and dispatch. */
  readonly snapshot: ToolExposureSnapshot;

  /** Guidance carried by the snapshot, absent when nothing applies. */
  readonly guidance?: string;

  readonly diagnostics: readonly string[];
}

function invalidConfiguration(message: string): never {
  throw new ToolPackageError("invalid_configuration", message);
}

function budgetExceeded(
  message: string,
  details?: Record<string, unknown>
): never {
  throw new ToolPackageError("budget_exceeded", message, { details });
}

export function validateToolDisclosureLimits(
  value: unknown
): ToolDisclosureLimits {
  if (value === undefined) {
    return { ...DEFAULT_TOOL_DISCLOSURE_LIMITS };
  }
  if (!isRecord(value)) {
    invalidConfiguration("disclosure limits must be an object");
  }
  const field = <K extends keyof ToolDisclosureLimits>(
    key: K
  ): ToolDisclosureLimits[K] | unknown =>
    value[key] === undefined
      ? DEFAULT_TOOL_DISCLOSURE_LIMITS[key]
      : value[key];
  const limits: ToolDisclosureLimits = {
    maxVisibleTools: field("maxVisibleTools") as number,
    maxActivePackages: field("maxActivePackages") as number,
    maxSchemaTokens: field("maxSchemaTokens") as number,
    maxGuidanceTokens: field("maxGuidanceTokens") as number,
    maxQuickGuideChars: field("maxQuickGuideChars") as number,
  };
  for (const [name, bound] of Object.entries(limits)) {
    if (!isPositiveInteger(bound)) {
      invalidConfiguration(
        `disclosure limits.${name} must be a positive integer`
      );
    }
  }
  return limits;
}

function withExposure(
  registry: ToolRegistry,
  exposure: ToolExposureMetadata
): ToolExposureSnapshot {
  return {
    ...registry,
    exposure,
    // Provider-facing order is append order: residents first, then packages
    // in load order, so a newly loaded package never reorders old tools.
    // Default is append order; an explicit order still wins.
    definitions: (options) =>
      registry.definitions({ order: options?.order ?? "registration" }),
    snapshot: () => withExposure(registry.snapshot(), exposure),
  };
}

/**
 * Builds the Model Call tool projection from resident tools and accepted
 * packages. It never registers tools in the source registry, chooses goals, or
 * enables packages by itself.
 */
export function createToolExposureSnapshot(
  input: ToolExposureInput
): ToolExposureResult {
  const rawInput: unknown = input;
  if (!isRecord(rawInput)) {
    invalidConfiguration("exposure input must be an object");
  }
  const rawRegistry = rawInput.registry;
  if (
    !isRecord(rawRegistry) ||
    typeof rawRegistry.get !== "function" ||
    typeof rawRegistry.snapshot !== "function"
  ) {
    invalidConfiguration("exposure input.registry must be a ToolRegistry");
  }
  const registry = rawRegistry as unknown as ToolRegistry;
  const rawCatalog = rawInput.catalog;
  if (!isRecord(rawCatalog) || typeof rawCatalog.get !== "function") {
    invalidConfiguration("exposure input.catalog must be a ToolPackageCatalog");
  }
  const catalog = rawCatalog as unknown as ToolPackageCatalog;
  if (!isStringArray(rawInput.residentToolNames)) {
    invalidConfiguration(
      "exposure input.residentToolNames must be a string array"
    );
  }
  if (!isStringArray(rawInput.activePackageIds)) {
    invalidConfiguration(
      "exposure input.activePackageIds must be a string array"
    );
  }
  if (!isNonNegativeInteger(rawInput.revision)) {
    invalidConfiguration(
      "exposure input.revision must be a non-negative integer"
    );
  }
  if (
    rawInput.diagnostics !== undefined &&
    !isStringArray(rawInput.diagnostics)
  ) {
    invalidConfiguration(
      "exposure input.diagnostics must be a string array"
    );
  }
  let runLimits: ToolDisclosureRunLimits | undefined;
  if (rawInput.runLimits !== undefined) {
    const rawRunLimits = rawInput.runLimits;
    if (!isRecord(rawRunLimits)) {
      invalidConfiguration("exposure input.runLimits must be an object");
    }
    if (
      rawRunLimits.maxVisibleTools !== undefined &&
      !isPositiveInteger(rawRunLimits.maxVisibleTools)
    ) {
      invalidConfiguration(
        "exposure input.runLimits.maxVisibleTools must be a positive integer"
      );
    }
    if (
      rawRunLimits.fixedTokens !== undefined &&
      (!isRecord(rawRunLimits.fixedTokens) ||
        !isPositiveInteger(rawRunLimits.fixedTokens.maxInputTokens) ||
        typeof rawRunLimits.fixedTokens.systemPrompt !== "string" ||
        typeof rawRunLimits.fixedTokens.baseRuntimeInstructions !==
          "string")
    ) {
      invalidConfiguration(
        "exposure input.runLimits.fixedTokens is invalid"
      );
    }
    runLimits = {
      ...(rawRunLimits.maxVisibleTools === undefined
        ? {}
        : { maxVisibleTools: rawRunLimits.maxVisibleTools }),
      ...(rawRunLimits.fixedTokens === undefined
        ? {}
        : {
            fixedTokens: {
              maxInputTokens:
                rawRunLimits.fixedTokens.maxInputTokens as number,
              systemPrompt:
                rawRunLimits.fixedTokens.systemPrompt as string,
              baseRuntimeInstructions:
                rawRunLimits.fixedTokens
                  .baseRuntimeInstructions as string,
            },
          }),
    };
  }
  const limits = validateToolDisclosureLimits(rawInput.limits);
  const base = registry.snapshot();
  const diagnostics: string[] = [];
  let diagnosticsTruncated = false;
  const diagnose = (message: string): void => {
    if (diagnostics.length < MAX_DIAGNOSTICS - 1) {
      diagnostics.push(boundedDiagnostic(message));
    } else if (!diagnosticsTruncated) {
      diagnosticsTruncated = true;
      diagnostics.push("additional diagnostics omitted");
    }
  };
  for (const message of (rawInput.diagnostics ?? []).slice(
    0,
    MAX_DIAGNOSTICS / 2
  )) {
    diagnose(message);
  }
  const visible = new Map<string, RegisteredTool>();

  const addTool = (name: string, source: string): boolean => {
    if (visible.has(name)) {
      return true;
    }
    const tool = base.get(name);
    if (tool === undefined) {
      diagnose(`${source}: tool ${name} is not registered`);
      return false;
    }
    if (
      tool.availability !== "available" &&
      tool.availability !== "limited"
    ) {
      diagnose(`${source}: tool ${name} is ${tool.availability}`);
      return false;
    }
    visible.set(name, tool);
    return true;
  };

  const residents = [...new Set(rawInput.residentToolNames)];
  for (const name of residents) {
    addTool(name, "resident");
  }

  const activeIds = [...new Set(rawInput.activePackageIds)];
  if (activeIds.length > limits.maxActivePackages) {
    budgetExceeded(
      `exposure has ${activeIds.length} active packages; limit is ${limits.maxActivePackages}`,
      {
        activePackages: activeIds.length,
        maxActivePackages: limits.maxActivePackages,
        activePackageIds: activeIds,
      }
    );
  }
  const packages: ToolExposurePackageRef[] = [];
  const packageGuides: string[] = [];
  for (const packageId of activeIds) {
    const pkg = catalog.get(packageId);
    if (pkg === undefined) {
      diagnose(`active package ${packageId} is not registered`);
      continue;
    }
    let contributed = false;
    for (const name of pkg.manifest.toolNames) {
      if (addTool(name, `package ${pkg.manifest.id}`)) {
        contributed = true;
      }
    }
    if (pkg.manifest.guideOnly !== true && !contributed) {
      diagnose(
        `active package ${pkg.manifest.id} contributes no visible tools`
      );
      continue;
    }
    packages.push({
      id: pkg.manifest.id,
      version: pkg.manifest.version,
      contentHash: pkg.contentHash,
    });
    packageGuides.push(
      `[${pkg.manifest.id}@${pkg.manifest.version}] ${pkg.manifest.quickGuide}`
    );
  }

  const assigned = new Set<string>(residents);
  for (const pkg of catalog.list()) {
    for (const name of pkg.manifest.toolNames) {
      assigned.add(name);
    }
  }
  for (const tool of base.list()) {
    if (
      (tool.availability === "available" ||
        tool.availability === "limited") &&
      !assigned.has(tool.name)
    ) {
      diagnose(
        `tool ${tool.name} is not disclosed: add it to residentToolNames or a package`
      );
    }
  }

  const activeIdSet = new Set(activeIds);
  const unloadedSummary = visible.has(TOOL_PACKAGE_TOOL_NAMES.discover)
    ? catalog
        .list()
        .filter((pkg) => !activeIdSet.has(pkg.manifest.id))
        .map((pkg) => `${pkg.manifest.id} (${pkg.manifest.title})`)
    : [];
  const management = (
    Object.keys(TOOL_PACKAGE_TOOL_NAMES) as Array<
      keyof typeof TOOL_PACKAGE_TOOL_NAMES
    >
  )
    .filter((key) => visible.has(TOOL_PACKAGE_TOOL_NAMES[key]))
    .map((key) => MANAGEMENT_DESCRIPTIONS[key]);
  const guidance = [
    ...(management.length === 0
      ? []
      : [
          `System tool packages: ${management.join("; ")}.${
            unloadedSummary.length === 0
              ? ""
              : ` Unloaded packages: ${unloadedSummary.join("; ")}.`
          }`,
        ]),
    ...packageGuides,
  ].join("\n\n");

  const maxVisibleTools =
    runLimits?.maxVisibleTools === undefined
      ? limits.maxVisibleTools
      : Math.min(limits.maxVisibleTools, runLimits.maxVisibleTools);
  if (visible.size > maxVisibleTools) {
    budgetExceeded(
      `exposure has ${visible.size} visible tools; limit is ${maxVisibleTools}`,
      {
        visibleTools: visible.size,
        maxVisibleTools,
        activePackageIds: activeIds,
      }
    );
  }
  if (guidance.length > limits.maxQuickGuideChars) {
    budgetExceeded(
      `exposure guidance has ${guidance.length} characters; limit is ${limits.maxQuickGuideChars}`,
      {
        guidanceChars: guidance.length,
        maxQuickGuideChars: limits.maxQuickGuideChars,
        activePackageIds: activeIds,
      }
    );
  }
  const guidanceTokens =
    guidance.length === 0 ? 0 : tokenEstimator.estimateText(guidance);
  if (guidanceTokens > limits.maxGuidanceTokens) {
    budgetExceeded(
      `exposure guidance has ${guidanceTokens} estimated tokens; limit is ${limits.maxGuidanceTokens}`,
      {
        guidanceTokens,
        maxGuidanceTokens: limits.maxGuidanceTokens,
        activePackageIds: activeIds,
      }
    );
  }

  const snapshotRegistry = createToolRegistry();
  for (const tool of visible.values()) {
    snapshotRegistry.register(tool);
  }
  const schemaTokens = snapshotRegistry
    .definitions()
    .reduce(
      (total, definition) => total + tokenEstimator.estimateTool(definition),
      0
    );
  if (schemaTokens > limits.maxSchemaTokens) {
    budgetExceeded(
      `exposure tool schemas have ${schemaTokens} estimated tokens; limit is ${limits.maxSchemaTokens}`,
      {
        schemaTokens,
        maxSchemaTokens: limits.maxSchemaTokens,
        activePackageIds: activeIds,
      }
    );
  }
  const fixedBudget = runLimits?.fixedTokens;
  if (fixedBudget !== undefined) {
    const systemTokens = tokenEstimator.estimateMessage({
      id: "mcall_system_probe",
      role: "system",
      content: fixedBudget.systemPrompt,
      createdAt: 0,
    });
    // The Context Engine composes base runtime instructions and tool guidance
    // into `system2`. Estimate that exact composed system message so admission
    // agrees with final request assembly.
    const runtimeTokens = estimateRuntimeMessageTokens(
      fixedBudget.baseRuntimeInstructions,
      guidance,
      tokenEstimator
    );
    const fixedTokens = systemTokens + runtimeTokens + schemaTokens;
    if (fixedTokens > fixedBudget.maxInputTokens) {
      budgetExceeded(
        `exposure fixed prompt, guidance, and tools have ${fixedTokens} estimated tokens; Run limit is ${fixedBudget.maxInputTokens}`,
        {
          systemTokens,
          runtimeTokens,
          schemaTokens,
          fixedTokens,
          maxInputTokens: fixedBudget.maxInputTokens,
          activePackageIds: activeIds,
        }
      );
    }
  }

  const exposure: ToolExposureMetadata = {
    revision: rawInput.revision,
    packages,
    ...(guidance.length === 0 ? {} : { guidance }),
    diagnostics,
  };
  return {
    snapshot: withExposure(snapshotRegistry, exposure),
    ...(guidance.length === 0 ? {} : { guidance }),
    diagnostics,
  };
}

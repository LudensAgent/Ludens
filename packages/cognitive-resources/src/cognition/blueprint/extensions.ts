/**
 * Pluggable Blueprint representation and domain extension contracts.
 *
 * The core stores declared extension identities and returns `unsupported`
 * when the composition has no descriptor or validator. It never interprets a
 * game-specific schema, generates layouts, or turns validation into execution.
 * Descriptors and validators are trusted composition inputs, not model output.
 */

import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts/types";
import { parseResourceRef } from "@ludensagent/cognitive-resources/contracts/validation";
import {
  assertKnownKeys,
  invalid,
  readBoundedArray,
  readRecord,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import type { BlueprintRevision } from "@ludensagent/cognitive-resources/cognition/blueprint/types";

export const BLUEPRINT_EXTENSION_KINDS = [
  "representation",
  "domain",
] as const;

export type BlueprintExtensionKind =
  (typeof BLUEPRINT_EXTENSION_KINDS)[number];

export const BLUEPRINT_EXTENSION_APPLICABILITY_KEYS = [
  "gameId",
  "gameVersion",
  "rulesVersion",
] as const;

export interface BlueprintExtensionApplicability {
  readonly gameId?: string;
  readonly gameVersion?: string;
  readonly rulesVersion?: string;
}

interface BlueprintExtensionRequirementBase {
  /** Stable extension/domain identity. */
  readonly id: string;
  /** Exact opaque schema/domain revision; never parsed semantically. */
  readonly schemaRevision: string;
}

export type BlueprintExtensionRequirement =
  | (BlueprintExtensionRequirementBase & {
      readonly kind: "representation";
      readonly schemaId: string;
    })
  | (BlueprintExtensionRequirementBase & {
      readonly kind: "domain";
      readonly schemaId?: never;
    });

export type BlueprintExtensionDescriptor =
  BlueprintExtensionRequirement & {
    /** Older revisions this implementation can still interpret. */
    readonly compatibleRevisions?: readonly string[];
    /** Extension dependencies that must also be supported. */
    readonly requires?: readonly BlueprintExtensionRequirement[];
    readonly capabilities?: readonly string[];
    readonly limitations?: readonly string[];
    readonly applicability?: BlueprintExtensionApplicability;
    readonly source?: ResourceRef;
    readonly description?: string;
  };

export type BlueprintExtensionUnsupportedReason =
  | "not_registered"
  | "applicability_unknown"
  | "applicability_mismatch";

export type BlueprintExtensionSupport =
  | {
      readonly status: "supported";
      readonly compatibility: "exact" | "compatible";
      readonly descriptor: BlueprintExtensionDescriptor;
    }
  | {
      readonly status: "unsupported";
      readonly compatibility: "unknown";
      readonly reason: BlueprintExtensionUnsupportedReason;
      readonly descriptor?: never;
    };

export const BLUEPRINT_VALIDATION_LAYERS = [
  "envelope",
  "representation",
  "domain",
  "context",
  "feasibility",
] as const;

export type BlueprintValidationLayer =
  (typeof BLUEPRINT_VALIDATION_LAYERS)[number];

export interface BlueprintValidationContext {
  /** Trusted current game/rules applicability; descriptive for validators. */
  readonly applicability?: BlueprintExtensionApplicability;
}

export interface BlueprintExtensionValidation {
  readonly requirement: BlueprintExtensionRequirement;
  /** Defaults to the extension kind; explicit layers stay separate. */
  readonly layer?: BlueprintValidationLayer;
  /** Bounded, non-executable findings; empty means valid. */
  readonly validate: (
    revision: BlueprintRevision,
    context: BlueprintValidationContext,
  ) => readonly string[];
}

export interface BlueprintExtensionAssessment {
  readonly status: "supported" | "unsupported";
  readonly requirements: readonly {
    readonly requirement: BlueprintExtensionRequirement;
    readonly support: BlueprintExtensionSupport;
  }[];
  readonly issues: readonly string[];
}

export interface BlueprintExtensionValidationResult {
  readonly status: "supported" | "unsupported" | "invalid";
  readonly findings: readonly string[];
  readonly unsupported: readonly BlueprintExtensionRequirement[];
}

export interface BlueprintExtensionRegistry {
  register(descriptor: BlueprintExtensionDescriptor): void;
  resolve(
    requirement: BlueprintExtensionRequirement,
    context?: BlueprintValidationContext,
  ): BlueprintExtensionSupport;
  assess(
    revision: BlueprintRevision,
    context?: BlueprintValidationContext,
  ): BlueprintExtensionAssessment;
  validate(
    revision: BlueprintRevision,
    context?: BlueprintValidationContext,
  ): BlueprintExtensionValidationResult;
}

export interface BlueprintExtensionRegistryOptions {
  readonly validators?: readonly BlueprintExtensionValidation[];
}

const MAX_EXTENSION_ITEMS = 32;
const MAX_EXTENSION_TEXT_CHARS = 500;
const MAX_FINDINGS = 64;

const REQUIREMENT_KEYS = [
  "kind",
  "id",
  "schemaId",
  "schemaRevision",
] as const;

const DESCRIPTOR_KEYS = [
  ...REQUIREMENT_KEYS,
  "compatibleRevisions",
  "requires",
  "capabilities",
  "limitations",
  "applicability",
  "source",
  "description",
] as const;

function keyOf(requirement: BlueprintExtensionRequirement): string {
  return JSON.stringify([
    requirement.kind,
    requirement.id,
    requirement.schemaId,
    requirement.schemaRevision,
  ]);
}

function boundedText(value: unknown, maxChars: number, path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxChars
  ) {
    throw invalid(path, `must be between 1 and ${maxChars} characters`);
  }
  return value;
}

function parseRequirementFields(
  record: Record<string, unknown>,
  path: string,
): BlueprintExtensionRequirement {
  const kind = record.kind;
  if (!BLUEPRINT_EXTENSION_KINDS.includes(kind as BlueprintExtensionKind)) {
    throw invalid(`${path}.kind`, "is not a supported extension kind");
  }
  const id = boundedText(record.id, MAX_EXTENSION_TEXT_CHARS, `${path}.id`);
  const schemaRevision = boundedText(
    record.schemaRevision,
    MAX_EXTENSION_TEXT_CHARS,
    `${path}.schemaRevision`,
  );
  if (kind === "representation") {
    return {
      kind,
      id,
      schemaId: boundedText(
        record.schemaId,
        MAX_EXTENSION_TEXT_CHARS,
        `${path}.schemaId`,
      ),
      schemaRevision,
    };
  }
  if (record.schemaId !== undefined) {
    throw invalid(
      `${path}.schemaId`,
      "must be absent for a domain extension",
    );
  }
  return { kind: "domain", id, schemaRevision };
}

function parseRequirement(
  value: unknown,
  path: string,
): BlueprintExtensionRequirement {
  const record = readRecord(value, path);
  assertKnownKeys(record, REQUIREMENT_KEYS, path);
  return parseRequirementFields(record, path);
}

function parseApplicability(
  value: BlueprintExtensionApplicability,
): BlueprintExtensionApplicability {
  const record = readRecord(value, "descriptor.applicability");
  assertKnownKeys(
    record,
    BLUEPRINT_EXTENSION_APPLICABILITY_KEYS,
    "descriptor.applicability",
  );
  return {
    ...(record.gameId === undefined
      ? {}
      : {
          gameId: boundedText(
            record.gameId as string,
            MAX_EXTENSION_TEXT_CHARS,
            "descriptor.applicability.gameId",
          ),
        }),
    ...(record.gameVersion === undefined
      ? {}
      : {
          gameVersion: boundedText(
            record.gameVersion as string,
            MAX_EXTENSION_TEXT_CHARS,
            "descriptor.applicability.gameVersion",
          ),
        }),
    ...(record.rulesVersion === undefined
      ? {}
      : {
          rulesVersion: boundedText(
            record.rulesVersion as string,
            MAX_EXTENSION_TEXT_CHARS,
            "descriptor.applicability.rulesVersion",
          ),
        }),
  };
}

function parseDescriptor(
  value: BlueprintExtensionDescriptor,
): BlueprintExtensionDescriptor {
  const record = readRecord(value, "descriptor");
  assertKnownKeys(record, DESCRIPTOR_KEYS, "descriptor");
  const base = parseRequirementFields(record, "descriptor");
  const compatibleRevisions =
    record.compatibleRevisions === undefined
      ? undefined
      : readBoundedArray(
          record.compatibleRevisions,
          "descriptor.compatibleRevisions",
          MAX_EXTENSION_ITEMS,
        ).map((revision, index) =>
          boundedText(
            revision,
            MAX_EXTENSION_TEXT_CHARS,
            `descriptor.compatibleRevisions[${index}]`,
          ),
        );
  const requires =
    record.requires === undefined
      ? undefined
      : readBoundedArray(
          record.requires,
          "descriptor.requires",
          MAX_EXTENSION_ITEMS,
        ).map((requirement, index) =>
          parseRequirement(requirement, `descriptor.requires[${index}]`),
        );
  const capabilities =
    record.capabilities === undefined
      ? undefined
      : readBoundedArray(
          record.capabilities,
          "descriptor.capabilities",
          MAX_EXTENSION_ITEMS,
        ).map((capability, index) =>
          boundedText(
            capability,
            MAX_EXTENSION_TEXT_CHARS,
            `descriptor.capabilities[${index}]`,
          ),
        );
  const limitations =
    record.limitations === undefined
      ? undefined
      : readBoundedArray(
          record.limitations,
          "descriptor.limitations",
          MAX_EXTENSION_ITEMS,
        ).map((limitation, index) =>
          boundedText(
            limitation,
            MAX_EXTENSION_TEXT_CHARS,
            `descriptor.limitations[${index}]`,
          ),
        );
  const applicability =
    value.applicability === undefined
      ? undefined
      : parseApplicability(value.applicability);
  const source =
    value.source === undefined
      ? undefined
      : parseResourceRef(value.source, "descriptor.source");
  return {
    ...base,
    ...(compatibleRevisions === undefined ? {} : { compatibleRevisions }),
    ...(requires === undefined ? {} : { requires }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(limitations === undefined ? {} : { limitations }),
    ...(applicability === undefined ? {} : { applicability }),
    ...(source === undefined ? {} : { source }),
    ...(value.description === undefined
      ? {}
      : {
          description: boundedText(
            value.description,
            MAX_EXTENSION_TEXT_CHARS,
            "descriptor.description",
          ),
        }),
  };
}

export function blueprintExtensionRequirements(
  revision: BlueprintRevision,
): readonly BlueprintExtensionRequirement[] {
  const requirements: BlueprintExtensionRequirement[] = [];
  if (revision.representation.kind === "extension") {
    requirements.push({
      kind: "representation",
      id: revision.representation.extensionId,
      schemaId: revision.representation.schemaId,
      schemaRevision: revision.representation.schemaRevision,
    });
  }
  if (revision.domainExtension !== undefined) {
    requirements.push({
      kind: "domain",
      id: revision.domainExtension.domainId,
      schemaRevision: revision.domainExtension.schemaRevision,
    });
  }
  return requirements;
}

function defaultLayer(
  requirement: BlueprintExtensionRequirement,
): BlueprintValidationLayer {
  return requirement.kind === "domain" ? "domain" : "representation";
}

export function createBlueprintExtensionRegistry(
  options: BlueprintExtensionRegistryOptions = {},
): BlueprintExtensionRegistry {
  const descriptors = new Map<string, BlueprintExtensionDescriptor>();
  const validators = new Map<
    string,
    Map<BlueprintValidationLayer, BlueprintExtensionValidation>
  >();

  for (const validator of options.validators ?? []) {
    const requirement = parseRequirement(
      validator.requirement,
      "validator.requirement",
    );
    const layer = validator.layer ?? defaultLayer(requirement);
    if (!BLUEPRINT_VALIDATION_LAYERS.includes(layer)) {
      throw invalid("validator.layer", "is not a supported validation layer");
    }
    const key = keyOf(requirement);
    const byLayer = validators.get(key) ?? new Map();
    if (byLayer.has(layer)) {
      throw invalid(
        "validator.layer",
        "must not register the same requirement and layer twice",
      );
    }
    byLayer.set(layer, {
      requirement,
      layer,
      validate: validator.validate,
    });
    validators.set(key, byLayer);
  }

  /**
   * Applicability is exact-match metadata. A descriptor that declares a
   * game/rules scope is supported only when the caller supplies a matching
   * trusted context; missing context is `applicability_unknown`, never
   * silently treated as applicable. Descriptors without applicability are
   * general and remain supported without context.
   */
  function applicabilityOf(
    descriptor: BlueprintExtensionDescriptor,
    context: BlueprintValidationContext | undefined,
  ): "applicable" | "unknown" | "mismatch" {
    const declared = descriptor.applicability;
    if (declared === undefined) {
      return "applicable";
    }
    const current = context?.applicability;
    if (current === undefined) {
      return "unknown";
    }
    for (const key of [
      "gameId",
      "gameVersion",
      "rulesVersion",
    ] as const) {
      const expected = declared[key];
      if (expected !== undefined && expected !== current[key]) {
        return "mismatch";
      }
    }
    return "applicable";
  }

  function resolve(
    requirement: BlueprintExtensionRequirement,
    context?: BlueprintValidationContext,
  ): BlueprintExtensionSupport {
    let inapplicable: "unknown" | "mismatch" | undefined;
    const exact = descriptors.get(keyOf(requirement));
    if (exact !== undefined) {
      const applicable = applicabilityOf(exact, context);
      if (applicable === "applicable") {
        return {
          status: "supported",
          compatibility: "exact",
          descriptor: exact,
        };
      }
      inapplicable = applicable;
    }
    for (const descriptor of descriptors.values()) {
      if (
        descriptor.kind === requirement.kind &&
        descriptor.id === requirement.id &&
        (requirement.kind === "domain" ||
          (descriptor.kind === "representation" &&
            descriptor.schemaId === requirement.schemaId)) &&
        descriptor.compatibleRevisions?.includes(
          requirement.schemaRevision,
        ) === true
      ) {
        const applicable = applicabilityOf(descriptor, context);
        if (applicable === "applicable") {
          return {
            status: "supported",
            compatibility: "compatible",
            descriptor,
          };
        }
        inapplicable ??= applicable;
      }
    }
    return {
      status: "unsupported",
      compatibility: "unknown",
      reason:
        inapplicable === "unknown"
          ? "applicability_unknown"
          : inapplicable === "mismatch"
            ? "applicability_mismatch"
            : "not_registered",
    };
  }

  function unsupportedIssue(
    requirement: BlueprintExtensionRequirement,
    support: BlueprintExtensionSupport,
  ): string {
    if (support.status === "supported") {
      return "";
    }
    if (support.reason === "applicability_unknown") {
      return `${requirement.kind} ${requirement.id}@${requirement.schemaRevision} has unverified applicability: no trusted game/rules context was supplied`;
    }
    if (support.reason === "applicability_mismatch") {
      return `${requirement.kind} ${requirement.id}@${requirement.schemaRevision} is not applicable to the current game/rules environment`;
    }
    return `${requirement.kind} ${requirement.id}@${requirement.schemaRevision} is not supported`;
  }

  function collect(
    requirement: BlueprintExtensionRequirement,
    seen: Set<string>,
    output: Map<string, BlueprintExtensionRequirement>,
    issues: string[],
    context: BlueprintValidationContext | undefined,
  ): void {
    const key = keyOf(requirement);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    output.set(key, requirement);
    const support = resolve(requirement, context);
    if (support.descriptor?.requires === undefined) {
      return;
    }
    for (const dependency of support.descriptor.requires) {
      const dependencySupport = resolve(dependency, context);
      if (dependencySupport.status === "unsupported") {
        issues.push(unsupportedIssue(dependency, dependencySupport));
      }
      collect(dependency, seen, output, issues, context);
    }
  }

  function assessRevision(
    revision: BlueprintRevision,
    context?: BlueprintValidationContext,
  ): BlueprintExtensionAssessment {
    const requirements = blueprintExtensionRequirements(revision);
    if (requirements.length === 0) {
      return { status: "supported", requirements: [], issues: [] };
    }
    const issues: string[] = [];
    const collected = new Map<string, BlueprintExtensionRequirement>();
    for (const requirement of requirements) {
      const support = resolve(requirement, context);
      if (support.status === "unsupported") {
        issues.push(unsupportedIssue(requirement, support));
      }
      collect(requirement, new Set(), collected, issues, context);
    }
    return {
      status: issues.length === 0 ? "supported" : "unsupported",
      requirements: [...collected.values()].map((requirement) => ({
        requirement,
        support: resolve(requirement, context),
      })),
      issues: [...new Set(issues)].slice(0, MAX_FINDINGS),
    };
  }

  return {
    register(descriptor: BlueprintExtensionDescriptor): void {
      const parsed = parseDescriptor(descriptor);
      const key = keyOf(parsed);
      if (descriptors.has(key)) {
        throw invalid(
          "descriptor",
          "must not register the same extension revision twice",
        );
      }
      descriptors.set(key, parsed);
    },

    resolve,

    assess: assessRevision,

    validate(
      revision: BlueprintRevision,
      context: BlueprintValidationContext = {},
    ): BlueprintExtensionValidationResult {
      const assessment = assessRevision(revision, context);
      if (assessment.status === "unsupported") {
        return {
          status: "unsupported",
          findings: assessment.issues,
          unsupported: assessment.requirements
            .filter((entry) => entry.support.status === "unsupported")
            .map((entry) => entry.requirement),
        };
      }
      if (assessment.requirements.length === 0) {
        return { status: "supported", findings: [], unsupported: [] };
      }
      const findings: string[] = [];
      const unsupported: BlueprintExtensionRequirement[] = [];
      for (const entry of assessment.requirements) {
        const validatorKey =
          entry.support.status === "supported"
            ? keyOf(entry.support.descriptor)
            : keyOf(entry.requirement);
        const byLayer = validators.get(validatorKey);
        if (byLayer === undefined || byLayer.size === 0) {
          unsupported.push(entry.requirement);
          findings.push(
            `no validator for ${entry.requirement.kind} ${entry.requirement.id}@${entry.requirement.schemaRevision}`,
          );
          continue;
        }
        for (const [layer, validator] of byLayer) {
          for (const finding of validator.validate(revision, context)) {
            findings.push(`[${layer}] ${finding}`);
          }
        }
      }
      if (unsupported.length > 0) {
        return {
          status: "unsupported",
          findings: findings.slice(0, MAX_FINDINGS),
          unsupported,
        };
      }
      return {
        status: findings.length === 0 ? "supported" : "invalid",
        findings: findings.slice(0, MAX_FINDINGS),
        unsupported: [],
      };
    },
  };
}

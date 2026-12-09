/**
 * L6.1 `LockedClosureValidator` implementation.
 *
 * The Registry already holds an exact, locked dependency set. This validator
 * only checks that the set matches the root's declared runtime dependencies
 * and that the full transitive closure is statically valid. It never resolves
 * `latest`, selects an alternative version, binds inputs or grants, creates an
 * invocation binding, or changes the Registry.
 */

import type {
  LockedClosureInput,
  LockedClosureValidation,
  LockedClosureValidator,
  RegistryContext,
  SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import type { ContractResolver } from "@ludensagent/capabilities/validation/contracts";
import { failure } from "@ludensagent/capabilities/validation/diagnostics";
import {
  buildSkillClosure,
  type SkillClosureLimits,
} from "@ludensagent/capabilities/resolution/dependency-graph";

export interface SkillLockedClosureValidatorOptions {
  /**
   * Lazy Registry provider. The composition creates the validator before the
   * Registry so it can be injected as `lockedClosureValidator`; the getter
   * must return the constructed Registry.
   */
  readonly registry: () => SkillRegistry;

  /** Trusted read context for the locked definitions. */
  readonly context: RegistryContext;

  readonly contractResolver: ContractResolver;
  readonly limits?: SkillClosureLimits;
}

const MAX_REASON_CHARS = 400;

function bounded(value: string): string {
  return value.length <= MAX_REASON_CHARS
    ? value
    : `${value.slice(0, MAX_REASON_CHARS - 3)}...`;
}

function renderDiagnostic(diagnostic: {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}): string {
  return bounded(`${diagnostic.code} ${diagnostic.path}: ${diagnostic.message}`);
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  return [...left].every((entry) => right.has(entry));
}

export function createSkillLockedClosureValidator(
  options: SkillLockedClosureValidatorOptions,
): LockedClosureValidator {
  if (typeof options !== "object" || options === null) {
    throw failure("invalid_input", "options", "must be an object");
  }
  if (typeof options.registry !== "function") {
    throw failure("invalid_input", "options.registry", "must be a lazy provider");
  }
  if (typeof options.context !== "object" || options.context === null) {
    throw failure("invalid_input", "options.context", "must be an object");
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

  return {
    async validate(input: LockedClosureInput): Promise<LockedClosureValidation> {
      try {
        const registry = options.registry();
        if (
          typeof registry !== "object" ||
          registry === null ||
          typeof registry.getExact !== "function"
        ) {
          return {
            status: "unavailable",
            reason: "locked-closure Registry is not available",
          };
        }
        const closure = await buildSkillClosure(input.root, {
          reader: {
            getExact: (ref) => registry.getExact(ref, options.context),
          },
          contractResolver: options.contractResolver,
          ...(options.limits === undefined ? {} : { limits: options.limits }),
        });
        // The L6.1 seam has no `unknown` status. An undecidable closure
        // (for example an inactive base registration) is reported as
        // unavailable rather than collapsed into invalid, so the Registry
        // maps it to dependency_validation_unavailable.
        if (closure.status === "unknown" || closure.status === "unavailable") {
          return {
            status: "unavailable",
            // The closure builder always returns a diagnostic here.
            reason: bounded(closure.diagnostics[0]!.message),
          };
        }
        if (closure.status !== "valid") {
          return {
            status: "invalid",
            diagnostics: closure.diagnostics.map(renderDiagnostic),
          };
        }

        const rootKey = skillRefKey(input.root);
        // A valid closure always contains its root; a missing root would
        // surface as an unavailable failure below rather than a false valid.
        const rootNode = closure.nodes.find(
          (node) => skillRefKey(node.ref) === rootKey,
        )!;
        const provided = new Set(input.dependencies.map(skillRefKey));
        const expected = new Set(
          rootNode.analysis.directDependencyRefs.map(skillRefKey),
        );
        if (!sameSet(provided, expected)) {
          return {
            status: "invalid",
            diagnostics: [
              "provided dependencies do not match the root's declared runtime dependencies",
            ],
          };
        }
        const providedRequirement = canonicalizeJson(
          input.gameVersionRequirement,
          "gameVersionRequirement",
        );
        const actualRequirement = canonicalizeJson(
          rootNode.gameVersionRequirement,
          "gameVersionRequirement",
        );
        if (providedRequirement !== actualRequirement) {
          return {
            status: "invalid",
            diagnostics: [
              "root game-version requirement does not match the definition",
            ],
          };
        }
        return { status: "valid" };
      } catch (error) {
        return {
          status: "unavailable",
          reason: bounded(
            error instanceof Error ? error.message : String(error),
          ),
        };
      }
    },
  };
}

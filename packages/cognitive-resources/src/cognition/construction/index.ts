/**
 * Construction planning: bounded candidate work, material/capability
 * requirements, resource estimates and blockers. Not an execution queue.
 */

export * from "@ludensagent/cognitive-resources/cognition/construction/types";
export * from "@ludensagent/cognitive-resources/cognition/construction/plan";
export * from "@ludensagent/cognitive-resources/cognition/construction/impact";
// The low-level assembly function is not re-exported from this barrel; callers
// of the public entry enter through planConstructionWithDomainPlanner so the
// Extension Gate runs. The wildcard deep path remains an internal seam, but
// assembly of an extension-declaring blueprint requires the module-private
// gate ticket issued only after registry validation.
export {
  parseConstructionPlanProposal,
  planConstructionWithDomainPlanner,
  replanConstructionPlan,
  type DomainPlannerOptions,
} from "@ludensagent/cognitive-resources/cognition/construction/domain";

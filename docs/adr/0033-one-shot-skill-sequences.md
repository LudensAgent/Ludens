# ADR 0033: One-shot Skill sequences

- Status: Accepted
- Date: 2026-11-21

## Context

P3 defines an Agent-authored one-shot sequence: ordered exact Skills, inputs
that may reference a prior step output, explicit preconditions that stop the
remaining steps, and one external execution with receipts. The existing L6
resolution binds one root Skill and its closure; L4 already interprets a
bounded derived-Skill IR with `sequence`, `call`, typed references and
conditions.

## Decision

1. Add `SkillResolver.resolveSequence(plan, env)`. It resolves every step
   independently with the existing closure, namespace, version, binding,
   contract, dataflow and budget checks, then builds one fixed description
   whose root is a synthetic derived node in the reserved `ludens.sequence`
   namespace. The synthetic root is trusted composition, so it is excluded
   from the grant's required namespaces; the step namespaces remain required.
2. The synthetic root's IR is a `sequence` of `call` nodes; a step with a
   precondition becomes an `if` whose `then` is the call. Schema 1 gains
   optional `onFalse`/`onUnknown: "stop"`. A false or unknown condition
   completes the execution with `stopReason` and untried branch/remaining
   paths instead of falling through as an empty-branch success.
3. `skill__sequence` uses the same material, P6 admission, status, result and
   cancel path as `skill__execute`. The P6 start port verifies the request
   against the persisted description through a capabilities-owned matcher.
4. The model-visible tool schema stays open; `readSkillSequenceArguments`
   validates the payload at the tool boundary so the resident tool-schema
   budget is not spent on a second copy of the step contract.

## Alternatives

- **One P6 execution per step.** Rejected: multiple external ids, multiple
  terminal notices, and model-free sequencing would not hold.
- **A new IR `stop`/`precondition` node.** Rejected for schema 1: an optional
  stop mode on `if` expresses the same bounded control without a new node
  kind.
- **Runtime-side precondition gate.** Rejected: it would duplicate IR dataflow
  and make receipts diverge from the interpreted plan.

## Consequences

- Schema-1 IR gains two optional fields; existing documents are unchanged.
- A plan is pinned by exact step refs and one description fingerprint; it is
  not registered as a reusable Skill.
- Agent-tightenable limits currently cover calls, depth and loop iterations;
  time and effect budgets remain trusted-grant concerns.
- The optional follow-on delegation ("next") is expressed as a later step
  whose `when` reads the prior step output; there is no separate field.

## Validation

`packages/capabilities/test/sequence-resolver.test.ts`,
`packages/execution/test/interpreter.test.ts`,
`packages/core/test/skill-execution/sequence-arguments.test.ts`,
`packages/core/test/runtime/live-skill-sequence.test.ts`, and the P6 bridge
tests cover resolution, dataflow, stop semantics, argument boundaries and the
end-to-end tool path with zero model calls between steps.

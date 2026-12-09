# CODING_STANDARDS.md --- Ludens Code Review Standards

This file is the **canonical Standards source** for `code-review` in `Ludens`.

> **Reviewer scope rule:** Read this file (plus at most one directly affected contract or ADR file when public contracts change). Do **not** scan `docs/adr/`, `docs/architecture/`, `ops/`, or `dev/`. Skip checks already enforced by `npm run typecheck` and `npm test`.

---

## 1. Hard Violations (Blocking)

Issues in this section block merge/commit and must be fixed (or explicitly rejected with documented justification).

### 1.1 Architectural & Game-Agnostic Boundaries
- `packages/core` (Cognitive Core) must not depend on any game-specific SDK, item name, recipe, action, or gameplay flow.
- Keep optional game concepts (inventory, crafting, combat, spatial maps, clocks, social systems) optional; represent capabilities accurately (`supported`, `partial`, `limited`, `unsupported`, `unavailable`, `unknown`) and never fabricate a capability to satisfy a schema.
- Keep game-specific types and rules inside adapters or game-specific knowledge namespaces.

### 1.2 Agent Autonomy Boundary
- Never encode gameplay loops, walkthroughs, survival/gathering/combat routines, or progression flows as mandatory code.
- Never silently choose goals, targets, methods, replacements, extra resource spending, or automatic rescue strategies on the Agent's behalf.
- Execution assistance must execute only the Agent-delegated bounded operation, preserve composable primitive actions, and report blockers/evidence instead of choosing a new strategy.
- Danger detection, reflection, interruption, and loop detection may report risks or stop invalid/cancelled/timed-out execution, but must not take over gameplay decisions or rewrite explicit goals.

### 1.3 Evidence, State, and Provenance Semantics
- Distinguish request acceptance, execution start, execution completion, observed state change, and goal completion. A successful return does not prove goal completion.
- Distinguish online/observing, paused, and offline states; mark unobservable offline changes as `unknown` and preserve real + game timestamps.
- Never write a plan as an experience, an inference as an observation, or system-performed assistance as an Agent-performed action.
- Knowledge retrieval must be read-only and must not create tasks, action queues, or automatic behavior.

### 1.4 Type Safety, Validation, Imports, and Documentation
- Validate unknown input once at the owning boundary and pass typed values inward.
- Avoid `any`. Prefer type inference; add explicit types on exports and public boundaries.
- In `packages/core`, import package modules through the package self-reference (`@ludensagent/core/<module>`), including same-directory source modules; do **not** use `./...` or `../...` for package modules. Test helpers under `packages/core/test` remain relative (`./helpers.ts` / `../helpers.ts`).
- Valid public subpaths of `@ludensagent/core`: `@ludensagent/core`, `/protocol`, `/providers`, `/fs`, `/session`, `/tools`, `/tool-packages`, `/context`, `/context-state`, `/agent`, `/reasoning`, `/events`, `/execution`, `/extensions`, `/hooks`, `/metrics`, `/subagents`, `/runtime`, `/skill-execution`, `/skill-management`. Wildcard subpaths (e.g. `@ludensagent/core/session/*`) are internal seams.
- In Effect generators, bind services to named variables before calling methods; avoid nested service yields.
- Do not add dead configuration switches that lack a real end-to-end call path.
- **All source-code comments, docstrings, and inline code documentation must be written in English.**

### 1.5 Testing & Verification Quality
- Test through public or explicitly confirmed seams; inject dependencies at seams instead of mocking internal collaborators.
- Derive expected values independently from specs, literals, or worked examples; never recompute expected values using implementation logic (no tautological tests).
- Cover failure, cancellation, timeout, permission, evidence, and negative autonomy cases as relevant to the change.
- For new or changed modules, target 100% line/function coverage and >=95% branch coverage (document justified defensive/unreachable exceptions).

---

## 2. Judgement Calls (Non-Blocking Unless Hiding a Defect)

The items below and the Fowler code-smell baseline are **advisory judgement calls**. During live-testing / bug-fix iterations, report them briefly without blocking commit or triggering another review round unless they mask a correctness, contract, or autonomy bug.

- Keep logic in one function unless extraction enables reuse, composition, or clarifies a genuinely complex boundary; avoid trivial one-use wrappers and speculative abstractions.
- Prefer functional array methods (`map`, `filter`, `flatMap`) with type guards.
- Avoid `try/catch` where practical; preserve diagnostic error causes.
- Prefer Bun APIs where appropriate and follow the existing `src/config` self-export pattern.
- Documented repo rules always override the Fowler smell baseline (for example, keeping cohesive logic in one function overrides suggestions to over-extract one-use helpers).

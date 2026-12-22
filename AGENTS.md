# AGENTS.md --- Ludens Development Rules

This file defines mandatory development rules for all contributors and
coding agents working on Ludens.

> **Core principle:** The framework provides reliable, composable
> capabilities, facts, constraints, and feedback. The Agent chooses its
> goals, strategies, trade-offs, and learning direction.

## 1. Project Boundaries

Ludens is a game-agnostic autonomous game Agent framework.

-   **Cognitive Core:** motivation, goals, projects, planning, economic
    cognition, evaluation, personality, attention, emotion, reflection,
    and learning.
-   **Game Abstraction:** normalized game state, entities, assets,
    actions, capabilities, constraints, transformations, locations,
    events, and time.
-   **Game Adapter:** game-specific observation, atomic actions, events,
    clock, knowledge, capability declarations, and result verification.
-   **Shared Infrastructure:** memory, skills, execution runtime, LLM
    gateway, scheduler, external channels, observability, persistence,
    and recovery.

The Cognitive Core must not depend on a specific game's SDK, item names,
recipes, actions, or gameplay flow. New games should be integrated
through adapters and semantic mappings, not by adding game-specific
logic to the core.

## 2. Agent Autonomy Is a Hard Constraint

### 2.1 Keep gameplay decisions with the Agent

The Agent decides:

-   What goal to pursue and where to go.
-   Which method, mechanic, object, or tool to use.
-   Action order, resource investment, and risk tolerance.
-   Whether to continue, pause, change direction, or abandon a goal.
-   Whether to gather extra resources, craft, build, explore, or create
    a long-term project.

Do not encode complete gameplay loops, walkthroughs, survival routines,
gathering strategies, combat strategies, or progression flows as
mandatory code.

Do not silently choose goals, methods, targets, replacements, or
additional resource spending in the name of efficiency, reliability,
safety, or convenience.

### 2.2 Separate execution assistance from strategy

Execution assistance is allowed only when the Agent has selected the
goal and delegated a bounded operation.

For every assistance capability:

-   Document its scope, inputs, allowed methods, costs, side effects,
    failure modes, and cancellation behavior.
-   Execute only the delegated operation.
-   Preserve access to composable primitive actions.
-   Report blockers and evidence instead of choosing a new strategy.

For example, navigation may execute a destination selected by the Agent.
It must not choose the destination, gather resources along the route, or
start another activity.

**Rule of thumb:** If code stabilizes execution of an Agent-selected
action, it is assistance. If it chooses the goal, method, or additional
resource expenditure, it is strategy and belongs to the Agent or an
Agent-authored skill.

### 2.3 Safety, interruption, and repetition

-   Enforce input validation, permissions, physical limits, timeouts,
    cancellation, perception boundaries, and result verification.
-   Distinguish game rules, implementation limits, risk facts, and
    strategy recommendations.
-   Report gameplay risks; do not automatically take over gameplay
    responses. For example, danger detection must not silently trigger a
    rescue strategy.
-   Reflection or interruption may stop invalid, cancelled, or timed-out
    execution, but must not become a gameplay controller.
-   Loop detection may report repetition or ask the Agent to reconsider.
    It must not rewrite an explicit goal or strategy.

### 2.4 Evidence over claims

Distinguish request acceptance, execution start, execution completion,
observed state change, and goal completion.

A successful function return does not prove that the intended goal was
achieved. Record actual actions, costs, side effects, failures, and
observable evidence. Do not attribute system-performed work to the
Agent.

## 3. Knowledge, Memory, and Learning

### 3.1 Knowledge

-   Provide searchable, question-driven game knowledge. Retrieval must
    not create tasks, action queues, or automatic behavior.
-   Keep objective game documentation separate from operation manuals.
-   Game documentation describes objects, mechanics, conditions,
    effects, limitations, exceptions, sources, and version
    applicability.
-   Do not put walkthroughs, tactical recommendations, preparation
    lists, resource routes, or next-step instructions in the game
    encyclopedia.
-   Operation manuals describe actual APIs, parameters, permissions,
    assistance behavior, costs, side effects, failure meanings, and
    verification.
-   Label external knowledge, direct observations, personal experience,
    inference, implementation capabilities, and learned skills
    distinctly.
-   Reading a mechanic does not prove that a resource exists in the
    current world or that the Agent can perform the mechanic.

### 3.2 Memory and learning

-   Retrieve memory on demand; do not inject the entire history into
    every prompt.
-   Preserve provenance, timestamps, confidence, applicability, and
    verification status where relevant.
-   Separate episodic, semantic, procedural, economic, strategic,
    behavioral, and spatial memories as logical categories. They do not
    need separate databases by default.
-   Programs record what happened. The Agent forms the explanation and
    lesson.
-   Never write a plan as an experience, an inference as an observation,
    or system assistance as an Agent-performed action.
-   Skills must be Agent-learned or explicitly provided,
    permission-scoped, sandboxed, testable, and verifiable. Do not
    disguise predefined gameplay strategies as optional skills.
-   When a learned skill fails, investigate the learning, testing,
    verification, versioning, and retirement mechanisms before patching
    only that skill.

### 3.3 Online, paused, and offline state

Always distinguish whether the Agent was online and observing, paused,
or offline.

Never treat offline duration as gameplay personally experienced by the
Agent, as waiting, or as proof that nothing changed. Mark unobservable
offline changes as unknown and re-observe after reconnecting. Preserve
real timestamps and observed game time; do not rewrite history to
simplify timing.

## 4. Game-Agnostic Design

-   Do not assume every game has inventory, crafting, production,
    combat, a base, spatial maps, a clock, or social systems.
-   Capabilities must represent supported, partial, limited,
    unsupported, unavailable, and unknown states as appropriate.
-   Optional concepts must remain optional. Never fabricate a capability
    to satisfy a common schema.
-   Keep game-specific types and rules inside the relevant adapter or
    game-specific knowledge namespace.
-   Economic cognition may calculate asset quantities, costs, scarcity,
    and estimates. It must not automatically gather, craft, trade, farm,
    or create projects.
-   Planning and evaluation may provide candidates, costs, dependencies,
    risks, and evidence. The Agent makes the decision.
-   Before adding a feature, identify its architectural layer and
    explain whether it provides facts, capability, execution assistance,
    or strategy.

## 5. Prompts and Model Cost

-   Keep system prompts short and stable. Put identity, stable
    principles, output format, and stable tool guidance in the system
    message.
-   Put changing observations, current activity, contextual reminders,
    and dynamic skill indexes in the user message.
-   Place explanations next to the data they describe.
-   Keep action catalogs concise (`name + purpose`); retrieve detailed
    schemas on demand where practical.
-   Do not remove essential interaction, evidence, or context to save
    tokens.
-   Do not keep configuration switches that do not work through the
    complete call path.
-   Estimate budgets in tokens, not bytes. Verify cache savings using
    provider-reported cache-hit tokens and actual cost, not character
    counts.
-   After prompt changes, check both cache behavior and Agent feedback
    quality.

## 6. Development Workflow

### 6.1 Before changing code

1.  Read this file and the relevant architecture or contract
    documentation.
2.  Confirm scope, acceptance criteria, and out-of-scope work.
3.  Inspect `git status --short`, `git diff --stat`, and the current
    branch.
4.  Check whether target files contain uncommitted work from another
    contributor or agent.
5.  Do not overwrite, reset, clean, or commit other contributors'
    changes.
6.  For changes affecting autonomy boundaries, public contracts, or
    cross-layer architecture, explain the proposal and obtain approval
    before implementation.

### 6.2 Review Tiers, Fast-Track, and Skill Selection

Use review depth and skills proportional to the risk of the change. Specialized skills supplement `code-review`; they do not replace it.

#### Review tiers

Choose the smallest review tier that matches the actual change:

1.  **Full Review (Two-Axis `code-review`)** — mandatory when a change:
    - modifies public contracts, shared types, module boundaries, or dependency direction;
    - touches autonomy boundaries, permissions/sandbox, persistence/migration, or cross-layer architecture;
    - adds a new feature/batch, or exceeds localized bug-fix scope (e.g., >150 non-test changed lines or >5 source files);
    - merges a live-testing/fix branch into the main branch.
2.  **Fast-Track Review (Live-Testing & Localized Bug Fixes)** — allowed during live-testing / bug-fixing when **all** of the following hold:
    - localized bug fix, diagnostic/prompt wording refinement, or narrow edge-case fix;
    - no public contract, schema, module-boundary, persistence, or autonomy-boundary changes;
    - bounded diff (typically <=150 non-test changed lines across <=5 source files) with passing `typecheck` and focused regression tests.
    - Runs `code-review` in **focused mode**:
      - If there is no formal spec/issue document, explicitly pass `no spec` so the **Spec sub-agent is skipped** (instead of searching `docs/` or `ops/`).
      - Standards sub-agent reads **only** `CODING_STANDARDS.md` (with the diff inlined when small).
      - Only **Blocking** findings (correctness, failure/cancellation/evidence bugs, contract/type violations, autonomy leakage, missing/tautological tests) require rework. Non-blocking Fowler smells / minor style judgement calls are logged without blocking commit.
3.  **Live-Testing Checkpoint Batching (Test Branches)** — allowed on dedicated testing/fix branches (e.g., `fix/live-*`, `fix/pre-stream-*`):
    - While iterating rapidly against a live test environment, local `wip` / checkpoint commits are allowed after `npm run typecheck` (or affected workspace typecheck) and targeted tests pass, so fixes can be verified live immediately.
    - Before merging the branch into the main branch (or at the end of a testing round), run **one consolidated Full Two-Axis `code-review`** across the branch's cumulative diff (`<base>...HEAD`) and resolve all blocking findings.
    - Never merge unreviewed checkpoint/WIP commits into the main branch.

#### Mandatory: `code-review`

All mainline commits and branch merges must pass:

```bash
npx skills add mattpocock/skills --skill code-review
```

Run the command as needed to install or update the skill, then actually invoke and follow the installed `code-review` skill. Installing the skill is not itself a review.

The review must inspect the actual diff and the relevant surrounding code. Keep the review scope aligned with the task and changed behavior; do not expand a focused review into an unrelated repository-wide audit.

**Speed and scoping rules for every `code-review` run:**

-   **Standards allowlist:** Pass `CODING_STANDARDS.md` as the primary standards source (plus at most one directly affected contract/ADR file when public contracts change). Do **not** let sub-agents scan `docs/`, `ops/`, or `dev/`.
-   **Explicit Spec input:** Pass the exact spec file path or a concise 5--10 line acceptance summary inline; if no spec exists (typical for live-testing bug fixes), explicitly declare `no spec` so the Spec axis is skipped cleanly. Never let a sub-agent search the repository blindly for a spec.
-   **Narrow diff & clean context:** Pass the exact diff range (or inline the diff when small) and exclude lockfiles or generated artifacts from manual review input.
-   **Sub-agent efficiency:** Run enabled axes in parallel. Default review sub-agents to **Neon lowest reasoning tier** (`delegate_task` with `model: "gemini-4-neon"` and `options: { thought_level: "low" }` in T3 Code; or `Model: "Gemini Neon (Low)"` when falling back to native `invoke_subagent`). Never inherit High/Extra High reasoning or use `Model: "flash"` for routine `code-review` runs unless the user explicitly asks for a heavier tier.

Review applicable areas, including:

- correctness, edge cases, and failure paths;
- type safety, input validation, and API contracts;
- permissions, side effects, and resource usage;
- autonomy boundaries and game-specific leakage;
- evidence, state transitions, cancellation, and concurrency;
- relevant tests, regressions, and unnecessary complexity.

If installation or skill execution fails, stop before committing to mainline (or merging) and report the blocker. Do not replace the skill review with self-review, tests, or a generic checklist.

#### Conditional: `codebase-design`

Use this when a change modifies or introduces:

- module boundaries or dependency direction;
- public interfaces, contracts, or shared types;
- Mind Runtime, Context Engine, Agent Loop, or Adapter architecture;
- a cross-cutting refactor or a new subsystem.

Install when needed:

```bash
npx skills add mattpocock/skills --skill codebase-design
```

Use it to assess whether responsibilities are cohesive, interfaces are appropriately small, dependencies point in the intended direction, and the design avoids unnecessary abstraction. Do not run it for routine, localized bug fixes or documentation-only changes.

#### Conditional: `diagnosing-bugs`

Use this when the task is primarily root-cause analysis of a bug, intermittent failure, performance regression, deadlock, stuck execution, or unexpected state transition.

Install when needed:

```bash
npx skills add mattpocock/skills --skill diagnosing-bugs
```

Use it to establish a reproducible symptom, gather evidence, test competing hypotheses, identify the mechanism causing the failure, and add a focused regression test. Do not use it as a reason to broaden the task beyond the reported failure class.

#### Conditional: `differential-review`

Use an available differential-review skill for security-sensitive changes, permission or sandbox changes, persistence/migration changes, or high-risk cross-layer modifications. Review the final diff against the base revision and relevant call paths. This is an additional independent audit, not a replacement for `code-review`.

Only invoke this skill when it is installed and its instructions are available. Do not invent an installation command or claim it ran when it did not.

#### Skill selection rules

-   `code-review` is mandatory for all mainline commits and branch merges (Full or Fast-Track tier as defined above).
-   `codebase-design` is conditional on architectural or interface changes.
-   `diagnosing-bugs` is conditional on root-cause bug or performance investigations.
-   `differential-review` is conditional on security-sensitive or otherwise high-risk diffs.
-   Do not invoke every review skill on every task. Choose the smallest set that adequately covers the actual change.
-   If a required conditional skill is unavailable, report that limitation and use the mandatory review process; do not pretend the specialized review occurred.
-   Record the review tier, selected skills, and reason in the task summary.

### 6.3 Review → Fix → Review loop

For mainline commits and branch merges, follow this loop:

```text
Implement
  → Run relevant checks
  → Run code-review skill (Full or Fast-Track tier)
  → Run applicable specialized review skill(s)
  → Fix valid blocking findings within the approved scope
  → Run affected checks
  → Re-review (incremental diff + affected axis for localized fixes; full re-review only if scope/contracts changed)
  → Repeat until no valid blocking finding remains and the required review passes
  → Final diff and staging check
  → Commit / Merge
```

Rules:

-   Fix all valid **Blocking** findings (hard violations, correctness/evidence/autonomy bugs, missing tests). A blocking finding may be rejected only with a specific, documented reason.
-   Non-blocking judgement calls (such as advisory Fowler smells that do not hide a defect) may be noted and deferred without forcing an extra review round.
-   **Incremental re-review:** When fixes in response to review are small and localized (e.g., fixing 1--2 bounded defects or adding a test), re-review only the incremental fix diff and the affected axis rather than re-running a full two-axis audit from scratch. Re-run full review if a later edit alters contracts, architecture, or wide surrounding code.
-   Do not delete tests, hide code, weaken checks, or narrow review scope to obtain approval.
-   If a finding requires changing product or architecture boundaries, stop and ask for approval.
-   An empty result, failed tool call, ambiguous result, or "no findings" without an explicit approval according to the skill is not a pass.
-   Tests and review are separate gates: both must pass.
-   Specialized review findings must be resolved or explicitly documented; they cannot be ignored because the general review passed.
-   **No mainline commit or branch merge is allowed until the required `code-review` run explicitly passes, all applicable specialized reviews pass, and no valid blocking finding remains.** (Local checkpoint/WIP commits on live-testing branches are deferred to the branch-level consolidated review before merge.)

### 6.4 Commit gate and report

Before committing:

-   Run relevant tests, type checks, lint, build, and contract checks.
-   For reviewed commits/merges, confirm the final diff is exactly the diff reviewed.
-   Stage only files changed for this task using explicit paths; never use `git add .` or `git add -A`.
-   Inspect `git status --short` and `git diff --cached`.
-   Ensure no other contributor's work is staged.

Report the review in the task summary:

``` text
Code Review
- Review tier: [Full / Fast-Track / Checkpoint-WIP (deferred to branch merge)]
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: [name(s), or none]
- Reason for specialized review: [architecture / root-cause / security-risk / not applicable]
- Review rounds: N (note incremental rounds if any)
- Blocking findings fixed: N
- Remaining findings: none (or non-blocking / documented false positives)
- Final result: PASS (or DEFERRED on live-testing branch)
```

Never claim a review, test, or commit that did not happen.

## 7. Testing and Debugging

-   Fix the mechanism that causes a class of failures, not only one
    symptom.
-   Add tests for normal behavior, failure, cancellation, timeout,
    permission boundaries, and result evidence as relevant.
-   Add negative tests for autonomy constraints: verify that the system
    does not select goals, change targets, spend extra resources, or
    trigger gameplay strategies without authorization.
-   Do not change product principles or hide failures merely to make
    tests pass.
-   Before adding complexity for speculative, low-probability races or
    edge cases, explain the failure mode, likelihood, and cost, and
    obtain approval.

### 7.1 Test Seams, TDD, and Coverage

-   Use the `tdd` skill for feature work, bug fixes, and test
    restructuring. Follow its red → green → refactor rules and
    anti-patterns.
-   Before writing or rewriting tests, state the seams under test and
    what each seam catches and misses. Obtain confirmation for new or
    changed seams.
-   Write tests through agreed public or explicitly confirmed internal
    seams, not private implementation details. Inject dependencies at
    the seam; do not mock internal collaborators.
-   Use independent expected values derived from the spec, a
    known-good literal, or a worked example. Do not recompute the
    expected value with the same logic as the implementation.
-   Prefer table-driven tests with labeled cases. Failure output must
    identify the case, input, or status that failed.
-   Minimize the number of test blocks while maximizing behavioral and
    branch coverage. Consolidate repeated setup and assertions into
    tables instead of duplicating test bodies.
-   Do not reduce test count by deleting coverage. When consolidating,
    move each removed behavior into a table row or document why it is
    no longer relevant.
-   Record baseline and final coverage when restructuring an existing
    suite. Do not silently drop covered behavior.
-   For new or changed modules, target 100% line and function
    coverage and at least 95% branch coverage. Document justified
    exceptions and remaining defensive branches.
-   Run the coverage command after test changes, for example:
    `node --test --experimental-test-coverage "test/**/*.test.ts"`.
-   Report line, branch, and function coverage in the task summary,
    together with any uncovered branches.
-   Do not trade away failure diagnostics for fewer test blocks.
-   Coverage is a signal, not a target to game. Do not add
    tautological tests or assertions that recompute implementation
    logic.
-   Test-only changes follow the applicable `code-review` tier (typically
    Fast-Track for localized test-only updates, or deferred to branch merge
    on live-testing branches). Use `codebase-design` only when seams or
    module boundaries change.

## 8. Code Style

-   Keep logic in one function unless extraction enables reuse,
    composition, or clarifies a genuinely complex boundary.
-   Validate unknown input once at the owning boundary; pass typed
    values inward.
-   Avoid one-use helper functions unless they clarify a meaningful
    abstraction.
-   Avoid `try/catch` where practical.
-   Avoid `any`.
-   Prefer Bun APIs where appropriate, such as `Bun.file()`.
-   Prefer type inference; add explicit types when needed for exports or
    clarity.
-   Prefer functional array methods (`map`, `filter`, `flatMap`); use
    type guards in filters.
-   Follow the existing config self-export pattern in `src/config`.
-   Import package modules through the package self-reference
    (`@ludensagent/core/<module>`), including same-directory source modules;
    do not use `./...` or `../...` for package modules. Test helpers
    under `packages/core/test` remain relative (`../helpers.ts` /
    `./helpers.ts`). The public subpaths are `@ludensagent/core`,
    `@ludensagent/core/protocol`, `@ludensagent/core/providers`,
    `@ludensagent/core/fs`, `@ludensagent/core/session`, `@ludensagent/core/tools`,
    `@ludensagent/core/tool-packages`, `@ludensagent/core/context`,
    `@ludensagent/core/context-state`, `@ludensagent/core/agent`,
    `@ludensagent/core/reasoning`, `@ludensagent/core/events`,
    `@ludensagent/core/execution`, `@ludensagent/core/extensions`,
    `@ludensagent/core/hooks`, `@ludensagent/core/metrics`,
    `@ludensagent/core/subagents`, `@ludensagent/core/runtime`,
    `@ludensagent/core/skill-execution`, and `@ludensagent/core/skill-management`;
    wildcard subpaths such as
    `@ludensagent/core/session/*` are internal seams.
-   In Effect generators, bind services to named variables before
    calling methods; avoid nested service yields.
-   Avoid speculative abstractions, empty modules, and configuration
    options without a real call path.

**All source-code comments, docstrings, and inline code documentation
must be written in English.** User-facing product text may use the
language required by the product.

## 9. Documentation and Architecture Changes

-   Update relevant architecture, contract, and operation documentation
    when behavior or boundaries change.
-   Record significant architecture decisions as ADRs: context,
    decision, alternatives, consequences, and validation.
-   Keep game encyclopedias factual and operation manuals
    implementation-accurate.
-   Do not use comments or documentation to disguise a mismatch between
    promised and actual behavior.
-   Avoid unrelated refactors and broad rewrites during focused tasks.

## 10. Git and Parallel Work

Use Conventional Commits:

``` text
feat(scope): add capability discovery
fix(scope): preserve action cancellation
docs(scope): clarify adapter contract
test(scope): cover autonomy boundaries
refactor(scope): isolate observation mapping
perf(scope): reduce prompt construction cost
chore(scope): update development tooling
```

-   Use concise, lowercase, imperative English subjects. Optional body
    text may explain the rationale.
-   Never add Claude attribution, co-author lines, or generated-by
    markers. Never set Git author or committer to Claude.
-   Commit to mainline or merge a branch only after the required review
    gate (Full or Fast-Track per Section 6.2). Local checkpoint/WIP commits
    on live-testing branches are allowed after checks pass and must pass a
    consolidated Full review before merging.
-   Batch documentation follows the batch, not each edit. Keep progress,
    review, and other in-scope documentation updates uncommitted while a
    batch or phase is in progress, then commit them together with that
    batch's final state. Do not create a separate commit for every
    documentation update.
-   Stage explicit file paths only. Never use `git add .` or
    `git add -A`.
-   Do not use destructive workspace commands such as
    `git reset --hard`, `git checkout .`, or `git restore .` when they
    may discard others' work.
-   Do not edit the same file concurrently. Coordinate if another
    contributor has uncommitted changes.
-   For frequent conflicts, use a separate `git worktree` and branch per
    agent.
-   After conflict resolution or merge changes, review the resulting
    final diff; reviews of the original branches do not automatically
    approve the merged result.

## 11. Completion Summary

At the end of each task, report:

1.  What changed and why.
2.  Key files or modules affected.
3.  Tests and checks run, with results.
4.  Code-review skill used, number of review rounds, and final result.
5.  Known limitations or checks that could not run.
6.  Commit hash and message, only if a commit actually occurred.

------------------------------------------------------------------------

## Final Rule

**The system provides capabilities, facts, constraints, and feedback.
The Agent chooses goals, strategies, trade-offs, and learning
direction.**

**Every mainline change or branch merge follows: implement → test →
tiered code review (Full or Fast-Track) → fix blocking findings →
incremental/full re-review until approved → commit/merge.**

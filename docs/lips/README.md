# Ludens Improvement Proposals (LIP)

The Ludens Improvement Proposal (LIP) process is the formal mechanism for proposing, discussing, documenting, and standardizing significant changes to the Ludens project.

LIPs provide a structured and traceable record of architectural decisions, interface specifications, protocol definitions, development processes, and other important project-wide conventions.

This directory contains all LIP documents and serves as the canonical index of the proposal system.

## 1. Purpose

The LIP system aims to:

- Establish a consistent process for architectural decision-making.
- Document important design decisions and their rationale.
- Define stable interfaces and conventions across modules.
- Prevent conflicting or duplicated architectural specifications.
- Maintain historical records of design evolution.
- Provide a shared reference for contributors and coding agents.

A LIP is more than a design note. It is a version-controlled proposal with a defined scope, status, rationale, and acceptance criteria.

## 2. LIP Categories

Every LIP MUST belong to one of the following categories.

### 2.1 Standards Track

Standards Track LIPs define specifications that affect the architecture, behavior, interfaces, or compatibility of Ludens.

Examples:

- Core architecture specifications.
- Module boundaries and responsibilities.
- Runtime protocols.
- Tool and Skill interfaces.
- Memory and Knowledge contracts.
- Context management conventions.
- Adapter integration requirements.

Accepted Standards Track LIPs establish normative requirements for implementations within their defined scope.

### 2.2 Process

Process LIPs define project-wide development, governance, and contribution procedures.

Examples:

- Development workflows.
- Code review requirements.
- Release procedures.
- Versioning policies.
- LIP submission and acceptance procedures.

### 2.3 Informational

Informational LIPs document design principles, research, recommendations, or technical discussions that do not establish mandatory implementation requirements.

Examples:

- Architectural research.
- Design alternatives.
- Technical evaluations.
- Future development directions.

Informational LIPs MUST clearly distinguish recommendations from mandatory requirements.

## 3. Numbering

Each LIP MUST have a unique, permanent identifier.

The naming convention is:

`LIP-XXXX`

Where `XXXX` is a zero-padded four-digit number.

Examples:

- `LIP-0000`
- `LIP-0001`
- `LIP-0002`
- `LIP-0010`

### 3.1 Reserved Foundational Proposal

`LIP-0000` is reserved for the foundational specification of the LIP system.

It defines the canonical language convention for MindRuntime and serves as the first foundational architectural standard.

New proposals MUST start from `LIP-0001`.

### 3.2 Identifier Rules

- LIP identifiers MUST never be reused.
- Rejected or withdrawn identifiers MUST remain in the index.
- Existing identifiers MUST NOT change when a proposal is renamed.
- A proposal MUST retain its identifier throughout its lifecycle.

## 4. Proposal Metadata

Every LIP MUST include a metadata header.

The recommended format is:

| Field | Description |
|---|---|
| LIP | Unique proposal identifier |
| Title | Short descriptive title |
| Author | Proposal author or contributors |
| Status | Current lifecycle status |
| Type | Standards Track, Process, or Informational |
| Category | Primary architectural or project area |
| Created | Original creation date |
| Updated | Most recent substantive update |
| Requires | Related LIP dependencies |
| Supersedes | Previous proposals replaced by this proposal |
| Superseded-By | Proposal that replaces this one |

Example:

```yaml
LIP: 0001
Title: Example Architecture Specification
Author: Ludens Contributors
Status: Draft
Type: Standards Track
Category: Core Architecture
Created: 2026-11-15
Requires: LIP-0000
Supersedes: None
Superseded-By: None
```

Fields without applicable values MAY be omitted or set to `None`.

## 5. Proposal Lifecycle

LIPs follow a defined lifecycle.

### 5.1 Draft

The proposal is being developed.

- The author is responsible for its content.
- The specification may change substantially.
- Discussion and technical review are encouraged.
- It is not yet an accepted project requirement.

### 5.2 Proposed

The proposal is sufficiently complete for formal review.

- Its scope and rationale are clearly defined.
- Implementation requirements are documented.
- Dependencies and compatibility implications are identified.
- Contributors may review and provide feedback.

### 5.3 Accepted

The proposal has been approved as an official Ludens specification or project policy.

- Its requirements become authoritative within the stated scope.
- Implementations SHOULD follow the specification.
- Changes to the accepted specification require a documented revision.

For mandatory requirements, use normative language such as MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY.

### 5.4 Implemented

The accepted specification has been implemented and its acceptance criteria have been verified.

Implementation references SHOULD be recorded in the proposal.

### 5.5 Final

The specification is considered stable and complete.

- No outstanding implementation work remains within its declared scope.
- Its requirements are considered stable.
- Further changes SHOULD be introduced through a new proposal or a documented revision when necessary.

### 5.6 Rejected

The proposal was reviewed and explicitly rejected.

The document MUST remain available for historical reference.

The reason for rejection SHOULD be documented.

### 5.7 Withdrawn

The author or maintainers have withdrawn the proposal.

The reason SHOULD be documented.

### 5.8 Superseded

The proposal has been replaced by another LIP.

The replacement proposal MUST be referenced.

### 5.9 Lifecycle Summary

```text
Draft
  |
  v
Proposed
  |
  v
Accepted
  |
  v
Implemented
  |
  v
Final

Draft / Proposed
  |          |
  v          v
Rejected   Withdrawn

Accepted / Implemented / Final
  |
  v
Superseded
```

Not every proposal must reach Final. A proposal may remain Accepted or Implemented when its specification continues to evolve or its implementation is intentionally ongoing.

## 6. Proposal Structure

Every LIP SHOULD follow a consistent document structure.

Recommended sections:

1. Metadata
2. Abstract
3. Motivation
4. Specification
5. Rationale
6. Backwards Compatibility
7. Security Considerations
8. Implementation Plan
9. Acceptance Criteria
10. Non-goals
11. References

Not every section is mandatory for every proposal.

However, Standards Track LIPs MUST include:

- Abstract
- Motivation
- Specification
- Backwards Compatibility, or an explicit statement that it is not applicable
- Acceptance Criteria

Implementation plans SHOULD be included when the proposal requires changes to existing code.

## 7. Normative Language

Standards Track LIPs MUST use normative terminology consistently.

The following terms follow their conventional technical specification meanings:

| Term | Meaning |
|---|---|
| MUST | Absolute requirement |
| MUST NOT | Absolute prohibition |
| SHOULD | Recommended requirement with justified exceptions |
| SHOULD NOT | Discouraged behavior with justified exceptions |
| MAY | Optional behavior |

These terms MUST be interpreted as normative requirements only when used in the specification context.

Informational discussions and examples do not automatically establish implementation requirements.

## 8. Dependencies and Relationships

LIPs MAY depend on other LIPs.

The `Requires` field MUST identify prerequisite proposals when the current proposal depends on their specifications.

A proposal MUST NOT silently redefine or contradict an accepted LIP.

When a proposal changes an existing specification, it SHOULD:

- Reference the affected LIP.
- Explain the reason for the change.
- Identify compatibility implications.
- Describe migration requirements.
- Update the original proposal's relationship metadata when appropriate.

Where a proposal replaces an existing specification, use `Supersedes` and `Superseded-By` to maintain traceability.

## 9. Review and Acceptance

### 9.1 Proposal Creation

Contributors may create a new LIP when a change has significant architectural, behavioral, compatibility, or project-wide implications.

Routine bug fixes and implementation details do not necessarily require a LIP.

### 9.2 Review Requirements

Reviewers SHOULD evaluate:

- Architectural consistency.
- Responsibility boundaries.
- Interface compatibility.
- Cross-module impact.
- Implementation feasibility.
- Long-term maintainability.
- Security implications.
- Whether the proposal duplicates existing specifications.

### 9.3 Acceptance

A proposal may be marked Accepted after its technical scope, requirements, and implications have been reviewed and approved by the project maintainers.

A proposal MUST NOT be marked Accepted merely because an implementation has been completed.

Specification approval and implementation verification are separate stages.

### 9.4 Implementation Verification

After implementation:

- Verify the acceptance criteria.
- Record relevant implementation references.
- Identify incomplete requirements.
- Update the proposal status accordingly.

## 10. Relationship Between LIPs and Other Documentation

LIPs define authoritative project-level specifications within their scope.

Other documentation serves different purposes.

| Document Type | Responsibility |
|---|---|
| LIP | Formal specifications and architectural decisions |
| Architecture Documentation | Detailed architectural explanations |
| Development Documentation | Implementation guides and workflows |
| API Documentation | Concrete API usage and reference |
| Module Documentation | Module-specific responsibilities and behavior |
| Design Notes | Exploratory ideas and temporary discussions |
| Implementation Plans | Task breakdowns and progress tracking |

An implementation document MUST NOT silently override an accepted LIP.

When implementation reveals a necessary specification change, the relevant LIP SHOULD be revised or a new proposal SHOULD be created.

## 11. Directory Structure

LIPs are stored under:

```text
docs/
└── lips/
    ├── README.md
    ├── LIP-0000.md
    ├── LIP-0001.md
    ├── LIP-0002.md
    └── ...
```

Each proposal MUST be stored as an independent Markdown file.

The filename MUST match its proposal identifier.

Supporting materials MAY be stored in a dedicated subdirectory when necessary, but the primary specification MUST remain in the LIP document itself.

## 12. LIP Index

The following table tracks all registered proposals.

| LIP | Title | Type | Status |
|---|---|---|---|
| [LIP-0000](./LIP-0000.md) | MindRuntime Canonical Language Convention | Standards Track | Proposed |

New proposals MUST be added to this index when registered.

The index SHOULD be organized by numerical identifier.

Rejected, withdrawn, and superseded proposals MUST remain listed.

## 13. Maintenance Rules

- LIP identifiers are permanent.
- Accepted specifications MUST be maintained.
- Substantive revisions MUST be documented.
- Historical decisions MUST remain traceable.
- Normative requirements MUST have a clearly defined scope.
- New proposals SHOULD reuse existing terminology and specifications.
- Duplicate or conflicting proposals SHOULD be resolved before acceptance.

The LIP system SHOULD remain lightweight. Not every code change, feature, or bug fix requires a formal proposal.

## 14. Guiding Principle

LIPs exist to preserve the reasoning and boundaries behind Ludens architecture.

They are intended to prevent architectural drift, not to introduce unnecessary bureaucracy.

A good LIP should make it possible for a contributor or coding agent to understand:

- What is being standardized.
- Why the specification exists.
- Which components are affected.
- What implementations must satisfy.
- How compliance can be verified.

**LIPs define what Ludens is supposed to be; implementation documentation defines how it is built.**
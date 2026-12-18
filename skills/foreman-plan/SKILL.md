---
name: foreman-plan
description: Choose a planning depth for features, refactors, migrations and design decisions. Use for planning requests and implementation handoffs.
---

# foreman-plan

Inspect the relevant code, constraints and tests first. Choose the lightest workflow that covers the risk.
Ask only questions whose answers could change the outcome, scope or safety. Reuse decisions and approvals
the user already gave for this scope.

## Choose the workflow

### Direct work

For a clear, reversible fix or small refactor that follows an established pattern, implement and verify
without asking for a plan or design approval. If the user asked only for a plan, give the approach and
verification in a sentence or two and stop.

### Short plan

For an ordinary feature or moderate refactor, describe the change, boundaries and verification in a few
lines of chat. Recommend an approach and mention alternatives only when the choice matters. Ask once
for approval to execute the plan. On approval, proceed within scope.

### Detailed plan

For changes spanning systems, migrations, breaking contracts, sensitive data or costly reversals,
first explain the proposed design, material trade-offs and risks. Obtain design approval before preparing
the detailed plan. Once the design is agreed, prepare and validate the plan directly. Summarize the
outcomes, verification and rollback in chat. Ask for approval to execute the plan.

## Approval and scope

- Never ask separately for permission to draft the plan. Design approval alone does not authorize implementation.
- For an implementation request, plan approval authorizes execution within scope. Verify and report the result.
- Revisit only material changes to scope or risk. Preserve required safety checks and authorization for external actions.
- For planning-only requests, deliver the requested plan and stop. In a read-only mode, keep it in chat and wait for the explicit execution control.

## Plan documents

Save a file only for complex work or an explicit file request, and only when writes are allowed.
For a requested small plan, save the concise version without expanding it into a full handoff.
Follow the repository's conventions or use `docs/plans/YYYY-MM-DD-<topic>.md`.
When saving a plan, report its path and summarize the scope in one sentence.

For a detailed implementation handoff, inspect the baseline, relevant contracts, dependencies,
test commands and rollout constraints. Use [plan-template.md](plan-template.md) for the document.
Remove placeholders and instructional comments. The remaining sections apply only to detailed handoffs.

## Plan fidelity

The document is a generic repository artifact, not Foreman-specific. Do not add status, owner, model, harness, or agent-report sections.

Make each feature independently assignable when safe:

- Define outcome, scope, dependencies, acceptance criteria, representative test scenarios, and a component-and-contract implementation guide.
- Record the baseline commit or immutable ref the plan was researched against. Require implementation to stop when the working `HEAD` differs until the orchestrator validates or revises the plan.
- Use concrete path globs for mutation boundaries. Allowed globs are the exclusive write set; protected globs and symbols take precedence; every unlisted path requires escalation.
- Parallelize only along existing domain boundaries, never by inventing artificial path splits. Features are disjoint only when globs do not overlap and they share no generated artifact, manifest, migration, contract, database state, queue, flag, cache, environment configuration, CI surface, or other mutable side effect.
- Put shared contracts, migrations, dependencies, and utilities in an earlier serialized feature or wave. Later features depend on that owner instead of restating or duplicating the foundation.
- Give acceptance criteria and scenarios stable IDs with explicit coverage mapping. Include only scenarios that protect an acceptance criterion, plus concrete fixtures or inputs needed to reproduce them.
- Name existing exemplar paths or symbols and state which pattern to copy and what not to copy. Prefer existing components; add new layers only when an approved decision requires them.
- Include exact signatures, schema fragments, representative payloads, affected callers and versions, error behavior, and telemetry names when those contracts change.
- Require explicit concurrency and idempotency, security and privacy, observability, rollout and rollback, third-party dependency, documentation, and non-functional impact decisions. Default to `None` with a reason; add mechanisms only when decisions or acceptance criteria require them.
- State ordered intra-feature implementation steps when migration, compatibility, or delivery safety depends on sequence.
- Give each implementation agent gate prerequisites, exact quality commands, expected results, and required non-command evidence. If a required command cannot be discovered, record a blocking decision for the orchestrator; never silently omit it.
- Place an orchestrator verification checkpoint after every wave. Agent gate success permits checkpoint review only; the next wave starts only after the orchestrator independently reruns every listed feature and wave gate and verifies results and boundaries.
- Treat quality commands as minimum evidence, not the complete definition of done. Completion also requires every acceptance criterion and scenario to be satisfied. Worker claims never replace independent verification.
- Prefer existing patterns and the smallest sufficient design. Reject speculative abstractions, duplicated mechanisms, unrelated refactoring, and premature extensibility.

Keep guidance high-level enough to preserve engineering judgment. Do not prescribe line-by-line edits, exhaustive test matrices, or unsupported file changes.

## Validate the handoff

Before finishing, ensure:

- No unresolved placeholder, contradiction, or blocking decision remains.
- The baseline still matches implementation `HEAD`, or the plan was explicitly revalidated and revised.
- The dependency graph, execution waves, and every-wave checkpoints agree.
- Parallel features follow real domain boundaries, have exclusive non-overlapping path ownership, and share no hidden mutable resource.
- Acceptance criteria are observable, mapped to reproducible scenarios, and cover applicable happy, failure, edge, compatibility, and non-functional behavior without checklist padding.
- Relevant non-functional requirements have measurable budgets; non-applicable concerns have reasons.
- Implementation guidance names existing components, scoped exemplars, data flow, intra-feature sequence, migrations, and failure behavior without dictating code.
- Contract changes include enough exact shape, caller inventory, errors, and telemetry to prevent competing interpretations.
- Feature gates name prerequisites, exact repository commands, expected outcomes, and non-command evidence; unavailable required gates remain blocking.
- Concurrency, idempotency, security, privacy, observability, rollout, rollback, dependency, and documentation impacts are explicit.
- The plan contains everything an independent implementation agent needs without repeated orchestrator clarification.

Preserve unrelated work. Do not commit unless requested.

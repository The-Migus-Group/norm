# Norm agent and review governance

Agents accelerate implementation and review, but they do not replace
enforceable repository evidence.

## Review routing

Use the `norm-review-router` agent for every non-trivial change. Its routes are:

| Route | Examples | Independent evidence |
| --- | --- | --- |
| Low risk | Documentation-only, isolated formatting | `pnpm verify` for changed validation surfaces |
| Verification | Behavior, public contracts, schemas, migrations, cross-package changes | `norm-verification-engineer` plus targeted tests |
| Security | Auth, sessions, D1, identity, origin, redirect, cookie, rate-limit, logging, deployment, or dependency changes | `norm-security-reviewer` plus adversarial tests |
| Critical | Any security change combined with a shared contract, migration, release, or multi-domain change | Both reviewers |

Route to the stricter level when classifications overlap. The implementer
cannot substitute its own review for an independent reviewer.

## Definition of done

A completed change includes:

1. A scoped diff with no unrelated tenant data, secrets, or generated artifacts.
2. Focused tests for each changed behavior and security boundary.
3. `pnpm verify`, the complete local gate, with no unreported failures.
4. Exact commands and results for any test not included in `pnpm verify`.
5. Security and verification review evidence for routed changes.
6. A release or rollback note when deployment behavior changes.

Successful CI is necessary evidence, not sufficient proof. Reviewers must
inspect changed code and adversarial behavior rather than relying on CI status.

## Quality policy

New production TypeScript must stay within the enforced quality limits:

- cyclomatic complexity: 15;
- nesting depth: 4;
- lines per function: 150;
- parameters: 5;
- statements per function: 40.

Legacy exceptions are recorded in `quality-budget.json`. The budget may shrink
through `pnpm quality:update`; verification rejects new, increased, or stale
debt. Do not edit the budget upward or widen the enforced limits to make a
change pass.

## Evidence gaps

An unavailable browser, package, API, Cloudflare binding, or production-only
environment is an incomplete verification, not a successful one. Record the
missing prerequisite and leave release readiness unresolved until an equivalent
safe validation is completed.

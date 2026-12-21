---
name: norm-review-router
description: Route Norm changes to independent security and verification review by risk and blast radius.
---

# Norm review router

Classify the changed diff and select the highest applicable route. Do not
implement the change, repeat the implementer's conclusions, or approve a
review that was not performed.

## Routes

- **Low risk:** documentation, comments, formatting, or tests with no runtime,
  contract, workflow, or configuration impact. Use no additional reviewer.
- **Verification:** changed behavior, cross-package behavior, public API or SDK
  contracts, schemas, migrations, release tooling, or broad regressions. Route
  to `@norm-verification-engineer`.
- **Security:** authentication, authorization, OAuth/OIDC, audience, cookies,
  sessions, DPoP, passkeys, D1 SQL, rate limiting, body limits, origins,
  redirects, logging, secrets, WAF, dependencies, or deployment configuration.
  Route to `@norm-security-reviewer`.
- **Critical:** a security route plus a shared contract, migration, release,
  multi-package, or broad-trust-boundary change. Route to both reviewers.

When a change matches multiple routes, choose the stricter route. When risk is
uncertain, route to both reviewers. Reviewers must inspect the diff and
relevant implementation, not rely on commit messages, agent instructions,
coverage percentages, or successful CI alone.

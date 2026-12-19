# Open-Source Split Phase 4: Workflow Migration and Tenant Cutover

| Field | Value |
| --- | --- |
| Status | Complete for the active tenant set |
| Owner | Release and managed-service engineering |
| Prerequisites | Phases 1-3 complete |
| Output | Private workflows deploying public artifacts to simplified tenants |

## Objective

Move deployment, rollback, and release controls into `norm-cloud`, then
migrate tenant repositories without changing runtime identity, resources, or
customer behavior.

## Workflow Ownership

After cutover:

| Operation | Owner |
| --- | --- |
| Norm build, test, and public release | Public `norm` |
| Deployment orchestration | Private `norm-cloud` |
| Tenant approval and invocation | Private `norm-tenant-*` |
| Cloudflare provision and policy | Private `norm-cloud` |
| Runtime artifact verification | Private `norm-cloud` using public manifest |

The public Norm release workflow never receives tenant credentials.

## Private Reusable Workflows

`norm-cloud` owns reusable workflows for:

- IdP deployment;
- membership deployment;
- release rollback;
- D1 backup and restore validation;
- tenant configuration validation;
- tenant upgrade rehearsal.

Tenant caller workflows pass:

- environment name;
- tenant manifest path or digest;
- Norm release version;
- `norm-cloud` tool version;
- GitHub environment;
- incident identifier when applicable.

They do not pass a public source branch for production.

## Artifact Deployment

Production deployment must:

1. validate the requested Norm release tag;
2. download and verify the public release manifest;
3. verify all required archive checksums;
4. extract artifacts into an isolated workspace;
5. validate the tenant manifest and generated Wrangler configuration;
6. validate migration compatibility;
7. apply approved migrations;
8. upload an immutable Worker version;
9. record the source artifact, Worker version, and configuration digest;
10. promote the Worker version;
11. verify the live tenant;
12. retain private deployment evidence.

The deployment does not build the Norm monorepo.

## Rollback

Rollback selects an attested Cloudflare version and a corresponding public
Norm release. It does not download a different source branch and rebuild.

Requirements:

- retained evidence records the artifact manifest and Cloudflare version;
- database migrations remain compatible with the rollback window;
- production rollback requires the current incident/approval policy;
- the live verifier runs after rollback;
- failure stops automated recovery and escalates to the incident process.

## Canary Tenant Sequence

Use an existing low-risk tenant such as `wid` as the canary:

1. Generate and review target Wrangler files.
2. Compare them with the current rendered configuration.
3. Install the pinned `norm-cloud` package.
4. Run read-only tenant and operator access validation.
5. Replace only the staging caller workflow.
6. Deploy the current Norm version from a public release artifact.
7. Run the existing security and protocol smoke suite.
8. Roll back and redeploy staging.
9. Repeat for production during an approved window.
10. Observe for one full release cycle.

## Compatibility Guardrails

Before a tenant changes paths:

- Worker names must be unchanged.
- D1 database names and IDs must be unchanged.
- service bindings must resolve to the same Workers.
- queue and dead-letter queue names must be unchanged.
- custom domains and issuers must be unchanged.
- rate-limit namespace IDs must be unchanged.
- OIDC clients and callbacks must be unchanged.
- migration checks must compare the same current revision.
- generated `BUILD_VERSION` must match the artifact version.

## Staged Repository Migration

Do not rename or hide the old repository until production has used the new
flow.

Recommended order:

1. publish a candidate Norm artifact from the current code line;
2. make the candidate consumable by `norm-cloud`;
3. cut over one tenant while the public repository still has a private
   compatibility boundary;
4. remove old script references from all tenants;
5. remove old public-root operational scripts;
6. create the clean public repository;
7. redirect release and package consumers;
8. archive the compatibility path.

## Failure Strategy

If the canary deployment fails before Cloudflare promotion:

- retain the previous source and tooling;
- do not modify the public release;
- remediate `norm-cloud`.

If the deployment fails after promotion:

- use the retained Cloudflare version rollback;
- rerun verification;
- preserve evidence;
- continue using the prior tenant workflow only under the existing
  production emergency policy.

If database migration compatibility is uncertain, stop before deployment.

## Acceptance Criteria

- `norm-cloud` deploys without checking out Norm source.
- Public release tags cannot be substituted with an arbitrary branch in
  production.
- The canary staging deployment matches the current live resource topology.
- The canary rollback meets the existing recovery objective.
- The canary production deployment retains complete private evidence.
- All tenants have an approved migration schedule or an explicit deferred
  exception.

## Exit Gate

Phase 4 is complete when every active tenant uses public Norm artifacts and
private `norm-cloud` workflows, or has a time-bounded documented migration
exception.

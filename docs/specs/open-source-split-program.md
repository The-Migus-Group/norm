# Norm Open-Source Split Program

## Purpose

This program separates the open-source Norm runtime from the private tooling
used to operate Norm as a commercial managed service. The work is split into
implementation-ready specifications so that no phase requires the whole
repository migration to be held in one development session.

The desired end state is:

```text
norm              public  Norm runtime, migrations, SDK, tests, and release artifacts
norm-cloud        private Norm tenant and Cloudflare management library
norm-tenant-*     private tenant configuration and narrow operator entry points
norm-tenants      private optional registry of tenant repositories
```

`norm-cloud` consumes versioned Norm release artifacts. Norm has no dependency
on `norm-cloud`, tenant repositories, or tenant manifests.

## Goals

- Publish the Norm runtime under an open-source license from a clean history.
- Keep tenant management, fleet operations, release promotion, rollback,
  backups, provisioning, policy, and incident tooling private.
- Replace the current root collection of operational scripts with a private
  typed library and CLI.
- Preserve the existing `norm-tenant-*` repository model because it provides
  a clear tenant-specific source of truth.
- Remove the tenant-specific Wrangler command wrapper. Generated or checked-in
  Wrangler configuration should be consumed by native Wrangler commands.
- Let a self-hosting user build and deploy Norm without installing
  `norm-cloud`.
- Make local operators and GitHub workflows invoke the same validated commands
  and library functions.
- Make each migration phase independently verifiable and reversible.

## Non-goals

- Rewriting Norm's identity, OIDC, membership, or SDK behavior.
- Introducing a shared-host, multi-tenant Worker architecture.
- Turning `norm-cloud` into a general-purpose Cloudflare framework.
- Exposing private tenant data, operational policy, customer brands, or
  account-specific configuration.
- Removing security gates that are currently implemented by the operational
  tooling.

## Architectural Invariants

1. Norm and `norm-cloud` have one-way dependencies. `norm-cloud` consumes Norm
   artifacts; Norm never imports `norm-cloud`.
2. Tenant repositories pin versions. They do not depend on a moving branch or
   a local checkout.
3. `tenant.json` describes desired tenant state. It is not a command language
   and it does not contain secret values.
4. Wrangler remains the deployment interface. The private library may create
   ordinary Wrangler configuration, but it must not proxy Wrangler commands.
5. Public builds do not require Cloudflare credentials or tenant configuration.
6. Production operations consume an immutable, verified Norm artifact.
7. The public repository is created from a reviewed allowlist, not by making
   the current repository public and deleting private files from later
   commits.
8. All JavaScript/TypeScript package names use the `@the-migus-group` scope.
   `@norm` is not an organization or distribution target. Public package
   identities are `@the-migus-group/norm-idp`,
   `@the-migus-group/norm-api`, and `@the-migus-group/norm-sdk`.
9. Local CLI use and GitHub workflow use call the same typed commands and
   library behavior. HTTP and AI-agent channels are future context only.

## Target Dependency Flow

```text
public Norm source
  -> verified Norm release artifact
       -> norm-cloud typed library
            -> CLI invoked locally or by GitHub workflows
                 -> Cloudflare resources
```

The tenant repository pins:

- a Norm runtime version;
- an `@the-migus-group/norm-cloud` tooling version;
- the Wrangler version used by that tenant;
- the tenant manifest schema version.

## Minimal Wrangler Model

The current `tenant-wrangler.mjs` model is intentionally not carried forward.
After the tenant's Cloudflare resources exist, `norm-cloud` generates standard
Wrangler configuration files under a tenant repository-owned directory:

```text
wrangler/
  idp.staging.jsonc
  idp.production.jsonc
  member-api.staging.jsonc
  member-api.production.jsonc
```

These files are private-repository configuration, contain no secret values,
and are either checked in or generated with a deterministic check mode. They
are ordinary Wrangler inputs:

```text
pnpm exec wrangler tail --config wrangler/idp.staging.jsonc
pnpm exec wrangler deploy --config wrangler/idp.staging.jsonc
```

`norm-cloud` is responsible for validation and configuration generation. It
does not parse arbitrary Wrangler arguments, choose authentication on each
command, or shell out as a permanent wrapper around the Wrangler binary.

## Specifications

| Phase | Specification | Result |
| --- | --- | --- |
| 0 | [Boundary inventory and extraction rules](open-source-split-phase-0-boundary.md) | Every tracked path and operational capability has an approved owner |
| 1 | [Public core and release contract](open-source-split-phase-1-public-core.md) | Public Norm builds release artifacts without private tooling |
| 2 | [Private management library and CLI](open-source-split-phase-2-management-library.md) | Local operators and GitHub workflows use the same private commands |
| 3 | [Tenant repository simplification](open-source-split-phase-3-tenant-bundle.md) | Existing tenant bundles work without a Wrangler wrapper |
| 4 | [Workflow migration and cutover](open-source-split-phase-4-cutover.md) | Private workflows deploy verified public artifacts and tenants migrate safely |
| 5 | [Publication and post-split governance](open-source-split-phase-5-publication.md) | Norm is publishable from clean history with durable public/private controls |

## Dependency Graph

```text
Phase 0: boundary approved
  -> Phase 1: release artifacts proven
    -> Phase 2: private library consumes artifacts
      -> Phase 3: tenant bundles use direct Wrangler
        -> Phase 4: one production tenant cut over
          -> Phase 5: public repository publication
```

Phase 2 may begin after the Phase 1 artifact interface is frozen. Production
cutover is blocked until the Phase 0 history review and Phase 3 compatibility
checks pass.

## Global Acceptance Gates

- Public `pnpm verify` runs with no private repository access.
- The public release contains every runtime and migration input needed by a
  self-hosting deployment.
- `norm-cloud` can deploy a downloaded public artifact without checking out
  the Norm source repository.
- The same `norm-cloud` command produces the same normalized plan and result
  locally and in a GitHub workflow.
- A tenant repository runs native Wrangler directly.
- Existing tenant resources can be deployed and rolled back without
  renaming Workers, D1 databases, queues, namespaces, domains, or environments.
- Public history contains no tenant configuration, account IDs, credentials,
  private operations documentation, or removed operational tooling.
- A complete staging deploy, production deploy, rollback, and backup exercise
  passes through the new private management layer.

## Recommended Execution Order

1. Approve the Phase 0 path classification.
2. Freeze the public artifact manifest before moving private scripts.
3. Define the typed library and CLI/workflow contract tests.
4. Prove one artifact-only staging deployment from `norm-cloud`.
5. Remove the Wrangler wrapper from one canary tenant.
6. Migrate reusable workflows and remaining tenant repositories.
7. Exercise rollback and recovery through the new path.
8. Create and audit the clean public repository.
9. Publish only after a tenant production deployment is proven on the split
   architecture.

## Change Control

Each phase produces a pull request or small series of pull requests. A phase
must not combine a repository-history operation, package move, workflow
cutover, and production deployment in the same change.

Production migrations, secret changes, DNS/WAF changes, and Worker deployments
remain separately approved operations.

Possible future HTTP and AI-agent channels are documented only in
[Future `norm-cloud` Channels](open-source-split-future-channels.md). They do
not add work to the current program.

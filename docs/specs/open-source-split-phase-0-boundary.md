# Open-Source Split Phase 0: Boundary Inventory

| Field | Value |
| --- | --- |
| Status | Proposed |
| Owner | Engineering owner |
| Prerequisites | None |
| Output | Approved public/private path classification |

## Objective

Decide exactly which source, tests, schemas, documentation, configuration, and
history belong in the public Norm repository before moving files or changing
repository visibility.

## Scope

- Every tracked root file and directory.
- Root scripts and their direct imports.
- GitHub workflows.
- Package-local scripts.
- Documentation and schemas.
- Existing tenant-repository coupling.
- Git history and generated artifacts.

## Initial Classification

### Public runtime

Retain in the public repository:

- `packages/idp/src`;
- `packages/member-api/src`;
- `packages/app-sdk/src`;
- checked-in D1 migrations;
- package build, test, lint, and typecheck configuration;
- public contracts and runtime schemas;
- product specifications and self-hosting documentation;
- tests needed to verify the released runtime;
- direct local-development Cloudflare examples with placeholders.

Package-local scripts that are part of tests or build generation may remain
public. Operational scripts that provision or mutate a tenant move private.

### Private management

Move to `norm-cloud`:

- tenant manifest validation and schema;
- tenant scaffolding and tenant-set validation;
- Cloudflare provisioning, WAF, DNS, queue, domain, and namespace setup;
- backup and restore tooling;
- release provenance, attestation, promotion, and rollback;
- tenant member/bootstrap administration;
- environment and GitHub App setup;
- security exception and operator-policy administration;
- reusable tenant workflows;
- brand, application-origin, Lovable, and Supabase integration tooling.

### Public release support

Keep only the tooling required to produce and verify public release artifacts.
This includes version validation, archive creation, checksums, and a release
manifest. Private deployment evidence remains private.

## Script-Level Decisions

The phase must record one status for each current root script:

| Status | Meaning |
| --- | --- |
| `public-runtime` | Required by the public product or its tests |
| `public-release` | Required only to publish a public release |
| `private-library` | Becomes a library module in `norm-cloud` |
| `private-cli` | Becomes a narrow `norm-cloud` command |
| `private-workflow-only` | Called only by a private workflow |
| `deprecated` | Removed after compatibility requirements are satisfied |

For example, the intended initial decisions are:

- `run-oidc-roundtrip.mjs`: `public-runtime`;
- `release-version.mjs`: `public-release`;
- `idp-tenant-manifest.mjs`: `private-library`;
- `setup-idp-cloudflare.ps1`: `private-cli`;
- `tenant-wrangler.mjs`: `deprecated`;
- `release-provenance.mjs`: `private-library`;
- `validate-d1-migrations.mjs`: public-runtime if extracted from tenant
  context; otherwise `private-library`;

## Public Allowlist

Create a version-controlled allowlist used by the repository-export process.
The allowlist is explicit; a file absent from the allowlist does not enter the
public repository automatically.

Include:

- workspace and package manifests;
- lockfile;
- package source and migrations;
- public tests and build configuration;
- selected product and self-hosting documentation;
- license, security policy, contribution policy, and release metadata.

Runtime workspace packages must use `@the-migus-group/norm-idp`,
`@the-migus-group/norm-api`, and `@the-migus-group/norm-sdk`. The `@norm`
scope is not an available organization and must not remain as a legacy
placeholder.

Do not use a denylist as the history-boundary control.

## Documentation Review

Classify documents by audience:

| Audience | Destination |
| --- | --- |
| application developer | Public |
| self-hosting operator | Public, after tenant-specific details are removed |
| managed-service operator | Private |
| incident responder | Private unless the content is generic |
| internal architecture decision | Private by default |
| historical security review | Review for disclosure before publishing |

Existing documents may be rewritten rather than moved. Public documentation
must not instruct readers to install or invoke private tooling.

## History Review

Before publication:

- scan current and reachable history for secrets, tokens, account IDs, issuer
  domains, customer identifiers, callbacks, mail addresses, and private URLs;
- review commits that added or removed tenant examples;
- review generated configuration and large binary history;
- record the reviewed revision range and tooling used;
- remediate findings in the original private repository where necessary;
- build the public repository from an allowlisted working tree rather than
  from a simple mirror.

## Compatibility Inventory

Record the active external dependencies on current paths:

- tenant repositories that depend on the Norm Git repository;
- reusable workflow callers;
- direct references to root scripts;
- package consumers;
- release downloads;
- documentation links;
- operator commands.

No current path is removed until every active consumer has a documented
replacement or migration date.

## Work Items

### 0.1 Build the path inventory

Inventory tracked files, imports, workflow calls, and package scripts. Mark
generated files and files present only because of the private operations
model.

### 0.2 Approve ownership

Assign one classification and destination to every path. Resolve shared files
by separating public behavior from private orchestration.

### 0.3 Define the public allowlist

Create the file tree that will seed the public repository. Verify that the
tree builds before publication.

### 0.4 Review history and disclosure

Complete secret, tenant-data, and confidential-document review. Record
accepted historical exclusions.

### 0.5 Publish the compatibility map

For every moved or deprecated path, list the replacement package, command,
artifact, or documented manual procedure.

## Acceptance Criteria

- Every tracked file has one classification.
- No root script has an unknown external consumer.
- The proposed public tree passes `pnpm install --frozen-lockfile` and
  `pnpm verify`.
- The public allowlist is sufficient to build all release artifacts.
- No tenant configuration or credential is present in the allowlisted tree.
- `tenant-wrangler.mjs` is explicitly marked `deprecated`.
- A reviewed replacement exists for each active caller of a moved script.

## Exit Gate

Phase 0 is complete when the path inventory, public allowlist, destination map,
and history-review plan are approved.

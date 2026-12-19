# Open-Source Split Phase 1: Public Core and Release Contract

| Field | Value |
| --- | --- |
| Status | Local implementation complete; staging smoke pending |
| Owner | Product engineering |
| Prerequisites | Phase 0 boundary approval |
| Output | A source-complete public Norm workspace and immutable release artifacts |

## Objective

Make Norm independently buildable and deployable from its public source and
published releases. The public repository must not need `norm-cloud` to
compile, test, migrate, or perform a straightforward Cloudflare deployment.

## Public Workspace

The public workspace retains:

```text
packages/
  idp/
  member-api/
  app-sdk/
contracts/
  tenant-admin-api.json
docs/
pnpm-workspace.yaml
package.json
pnpm-lock.yaml
```

Workspace package names use the `@the-migus-group` organization scope:

```text
@the-migus-group/norm-idp
@the-migus-group/norm-api
@the-migus-group/norm-sdk
```

The unavailable `@norm` scope must not appear in package metadata, commands,
workflows, release configuration, documentation, or generated examples.

The root command surface is intentionally small:

```text
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm verify
pnpm deploy:idp
pnpm deploy:api
```

`deploy:*` is a thin documented Wrangler command for a user who has already
created the required Cloudflare resources. It does not provision resources,
resolve tenants, configure WAF, obtain credentials, or alter DNS.

## Public Cloudflare Configuration

Provide self-hosting examples:

```text
examples/cloudflare/
  idp.wrangler.jsonc.example
  api.wrangler.jsonc.example
  .env.example
```

Users copy and edit these files outside the source tree. Example configuration
contains placeholders and describes each required binding. Placeholder values
must fail outside explicit local development.

The release contains migration directories and built Worker entry points, but
does not contain account IDs, D1 IDs, issuer domains, or callbacks.

## Runtime Artifact Contract

Each Norm release must publish:

```text
norm-idp-<version>.tar.gz
norm-api-<version>.tar.gz
norm-sdk-<version>.tar.gz
release-manifest.json
SHA256SUMS
sbom.cdx.json
```

The manifest is versioned and must include:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Manifest contract version |
| `normVersion` | Semantic Norm version |
| `sourceCommit` | Exact public source commit |
| `idp` | IdP archive, entry point, migrations, checksum |
| `api` | API archive, entry point, migrations, checksum |
| `sdk` | SDK archive/package and checksum |
| `minimumWrangler` | Minimum supported Wrangler version |
| `minimumCompatibilityDate` | Minimum Worker compatibility date |
| `migrationBaseline` | Earliest supported migration state |

Archive paths are relative and stable. Consumers must verify every checksum
before use.

## Artifact Contents

The IdP archive contains:

- compiled runtime or source entry point;
- browser assets;
- migration SQL;
- package metadata;
- default configuration documentation.

The membership archive contains:

- compiled runtime or source entry point;
- migration SQL;
- package metadata;
- default configuration documentation.

The SDK archive contains:

- built JavaScript;
- declarations;
- package metadata;
- public usage documentation.

Private release evidence, tenant manifests, Cloudflare IDs, deployment
records, and `norm-cloud` scripts are excluded.

## Direct Deploy Flow

The FOSS documentation must support this sequence:

1. Create D1 databases and other required Cloudflare resources.
2. Copy an example Wrangler file.
3. Fill non-secret resource IDs and application origins.
4. Store secrets with Wrangler.
5. Apply the checked-in migrations with native Wrangler.
6. Run `pnpm build`.
7. Run `pnpm deploy:idp` or `pnpm deploy:member-api`.
8. Verify discovery, JWKS, health, and protected-resource behavior.

These commands are straightforward and user-operated. They are not presented
as a managed tenant lifecycle.

## Release Build

Public release automation:

1. checks out the exact release tag;
2. runs the full public verification;
3. builds each artifact once;
4. creates the release manifest;
5. generates checksums and SBOM;
6. uploads the release assets;
7. optionally publishes the public SDK package.

It does not deploy to Cloudflare or read tenant configuration.

## Compatibility Rules

- Artifact and package versions remain synchronized.
- A release artifact is immutable after publication.
- Breaking changes to the manifest use a new `schemaVersion`.
- Breaking runtime or binding changes use a major Norm version after `1.0`.
- Destructive D1 migrations require a separately documented forward migration.
- `norm-cloud` supports an explicit range of Norm artifact manifest versions.

## Work Items

### 1.1 Remove operational coupling

Identify public package scripts and build configuration that indirectly rely
on root tenant scripts. Replace them with package-local inputs or remove the
operational dependency.

### 1.2 Create release artifacts

Implement one release build that packages the IdP, membership API, and SDK.
The build must run from a clean checkout.

### 1.3 Define and validate the manifest

Add a typed manifest schema and verifier. The verifier rejects missing files,
unknown required fields, invalid versions, and checksum mismatch.

### 1.4 Add direct deploy documentation

Document native Cloudflare setup without `tenant.json`, private scripts, or
`norm-cloud`.

### 1.5 Publish self-contained SDK

Ensure the SDK package can be installed and used without private registry
credentials.

## Acceptance Criteria

- The Phase 0 public allowlist builds without private files.
- A fresh release can be downloaded and used without a source checkout.
- `pnpm build` and `pnpm verify` require no tenant or Cloudflare credentials.
- Every artifact passes checksum and manifest verification.
- A self-hosting smoke test creates an isolated Cloudflare deployment using
  only public artifacts, Wrangler, and the public documentation.
- `norm-cloud` is not referenced anywhere in the public runtime or release
  scripts.
- Every public package name and package filter uses
  `@the-migus-group`.

## Exit Gate

Phase 1 is complete when a release-candidate artifact passes an artifact-only
staging deployment performed outside the Norm source tree.

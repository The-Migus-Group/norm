# Open-Source Split Phase 1 Implementation

| Field | Value |
| --- | --- |
| Status | Local implementation complete; external staging smoke pending |
| Prerequisite | Phase 0 allowlist |
| Output | Public release archives and a direct Cloudflare self-hosting path |
| Exit gate | Artifact-only staging deployment from outside the source tree |

## Implemented Release Contract

Phase 1 adds a public `schemaVersion: 1` release manifest. The contract is
defined in
[`../../schemas/release-manifest.schema.json`](../../schemas/release-manifest.schema.json)
and validated by
[`../../scripts/release-artifacts.mjs`](../../scripts/release-artifacts.mjs).

Every release has:

```text
norm-idp-<version>.tar.gz
norm-api-<version>.tar.gz
norm-sdk-<version>.tar.gz
release-manifest.json
SHA256SUMS
sbom.cdx.json
```

The manifest records:

- the Norm version and exact source commit;
- stable archive names, entry points, migrations, browser assets, and
  configuration-example paths;
- SHA-256 digest and byte length for each archive;
- the SDK package, JavaScript entry point, and declaration entry point;
- minimum Wrangler and Worker compatibility versions;
- the earliest supported migration for each database.

Unknown manifest fields, stale package versions, malformed paths, unexpected
archive names, checksum drift, missing entry points, missing migrations,
package-name substitution, and stale source commits fail verification.
`SHA256SUMS` covers every published artifact except itself.

## Public Package Output

The IdP archive contains:

- the bundled Worker entry point and source map;
- compiled browser assets;
- all D1 migrations;
- sanitized package metadata;
- the public Cloudflare IdP example, secret-name list, and release README.

The membership API archive contains:

- the bundled Worker entry point and source map;
- all D1 migrations;
- sanitized package metadata;
- the public Cloudflare API example, secret-name list, and release README.

The SDK archive uses npm's standard `package/` tar layout and includes only
built JavaScript, declarations, package metadata, and README content. It is
installable without a package registry:

```bash
pnpm add ./norm-sdk-<version>.tar.gz
```

## Release Build

The public root commands are:

```bash
pnpm build
pnpm release:artifacts --source-commit=<git-object-id>
pnpm release:verify
pnpm release:build
```

`release:build` is the local source convenience command. GitHub Releases run
`pnpm verify`, package the existing verified build once, verify the resulting
manifest, attest the files, and upload them. Public packaging no longer imports
tenant provenance or deployment scripts.

Archive creation is a portable Node implementation with normalized relative
paths, deterministic ordering, zero timestamps, and a deterministic
CycloneDX SBOM. The SDK tarball has been installed and imported by an isolated
consumer.

## Direct Deployment

Public Wrangler examples are in
[`../../examples/cloudflare`](../../examples/cloudflare). Every account,
resource, domain, callback, and credential value is a placeholder. Secrets are
listed by name only.

The public self-hosting sequence is documented in
[`../self-hosting-cloudflare.md`](../self-hosting-cloudflare.md). It supports:

- verifying checksums and the release manifest;
- extracting immutable runtime artifacts;
- copying deployment-owned Wrangler configuration;
- storing secrets with native Wrangler;
- applying checked-in D1 migrations;
- deploying with `pnpm deploy:idp` or `pnpm deploy:api`;
- deploying an extracted release with native Wrangler and no source checkout;
- verifying IdP health/discovery/JWKS and the membership authentication
  boundary.

The thin root deploy commands only append the selected config to
`wrangler deploy`. They do not provision resources, inspect tenant manifests,
resolve credentials, alter DNS, or wrap arbitrary Wrangler commands. Both
commands have been exercised as non-mutating dry runs.

## Public Coupling Removed

The Phase 1 public export no longer depends on:

- tenant manifest parsing or tenant-set validation;
- Cloudflare provisioning, WAF, DNS, domain, Queue, or namespace scripts;
- private deployment or rollback workflows;
- private backup, operator-policy, or alert-policy inputs;
- private tenant release-provenance code;
- copied tenant Wrangler behavior.

Private transition checks run only in the current management repository. The
exported workflows and public `pnpm verify` do not contain those checks or the
management scripts.

Public reference validation also rejects a checked-in public file that links
to or invokes an excluded path. The managed-service IdP runbook is private;
self-hosters use the generic Cloudflare guide.

## Verification Evidence

Local Phase 1 verification includes:

- focused archive, manifest, checksum, SBOM, placeholder, and tamper tests;
- a real `pnpm build`;
- real IdP, API, and SDK archive creation;
- manifest and checksum verification;
- independent SDK archive installation and import;
- native-Wrangler dry runs through both root deploy commands;
- a clean allowlist-only export;
- `pnpm install --frozen-lockfile` in that export;
- complete public `pnpm verify` in that export;
- private management tests and validators in the current repository.

No Cloudflare resource, secret, Worker, DNS record, or WAF policy was changed.

## Acceptance Checklist

- [x] The public allowlist builds without private files.
- [x] Release archives contain all runtime, migration, browser, and SDK inputs.
- [x] A release can be downloaded, verified, and consumed without inferring
  paths from the monorepo.
- [x] Public build and verification require no tenant or Cloudflare
  credentials.
- [x] Archive manifest and checksum tampering fail closed.
- [x] Self-hosting examples and direct Wrangler commands are documented.
- [x] The SDK release archive installs without a registry.
- [x] Public package names and filters use `@the-migus-group`.
- [x] Public release scripts do not reference `norm-cloud`.
- [ ] A real isolated Cloudflare staging deployment is performed using only a
  downloaded release, Wrangler, and the public documentation.

The Phase 1 artifact interface is frozen for Phase 2 consumption. The final
exit-gate smoke remains a separately approved Cloudflare operation.

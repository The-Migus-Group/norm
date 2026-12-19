# Open-Source Split Phase 5: Publication and Governance

| Field | Value |
| --- | --- |
| Status | In progress — clean repository ready, initially private |
| Owner | Product and security owners |
| Prerequisites | Phase 4 production artifact cutover complete |
| Output | A publicly available Norm repository with a durable private boundary |

## Objective

Publish the Norm runtime from a reviewed, clean repository while retaining
the operational and managed-service intellectual property in `norm-cloud`.

## Repository Creation

Rename the existing repository to a private name such as `norm-cloud` only
after tenant and workflow dependencies are migrated. Do not reuse its history
as the public Norm history.

Create the public repository from the Phase 0 allowlist:

```text
The-Migus-Group/norm
```

The first public commit should be a complete, buildable snapshot. Preserve a
private release mapping from:

- old source commit;
- public source commit;
- Norm version;
- release manifest digest;
- review result.

## History and Secret Review

Before repository visibility changes:

- export the allowlisted tree to an isolated directory;
- verify file and generated-content inventories;
- scan for secrets, tenant identifiers, private URLs, and personal data;
- scan dependency and documentation history selected for publication;
- inspect large and encoded files;
- remove stale generated output and local configuration;
- record the scanner versions and result.

Making an existing repository public is not an acceptable substitute for the
clean export.

## Public Repository Contents

Required:

- runtime packages and migrations;
- tests and build configuration;
- release artifact automation;
- `LICENSE`;
- `README.md`;
- `SECURITY.md`;
- contribution and code-of-conduct policies as appropriate;
- package publishing configuration;
- self-hosting deployment examples.

Excluded:

- `norm-tenant-*` data or names;
- private account IDs and issuer domains;
- private `norm-cloud` implementation;
- tenant provisioning and rollout tooling;
- private workflows and operator policies;
- customer brands and migration tools;
- private incident or release evidence.

## License and Distribution

Select and approve an OSI-approved license before copying source. Apache-2.0 is
the default candidate because it permits commercial use and includes a patent
grant, but legal review or owner approval is required.

The public SDK must not retain an `UNLICENSED` package declaration. Public npm
distribution must use the `@the-migus-group` organization scope and match the
selected repository license and trademark policy. The published package names
are `@the-migus-group/norm-idp`, `@the-migus-group/norm-api`, and
`@the-migus-group/norm-sdk`.

The `Norm` name and any logo usage remain governed separately from source
licensing.

## Public Operational Support

The public repository should define:

- supported Node, pnpm, and Wrangler versions;
- supported upgrade and migration policy;
- the private reporting path for vulnerabilities;
- whether GitHub issues and pull requests accept support requests;
- the expected scope of self-hosting support;
- the separation between community product support and managed-service
  support.

Do not imply that opening a public issue creates a managed-service SLA.

## Private Boundary Maintenance

Add public tests that ensure private concerns do not return:

- no tenant manifest or tenant schema;
- no Cloudflare account-specific resource IDs;
- no `norm-cloud` dependency;
- no tenant deployment workflows;
- no private package registry requirement;
- no package name under the unavailable `@norm` scope;
- no tracked operational secrets or policy files;
- no public script that accepts a tenant manifest.

Review public pull requests for accidental operational feature additions.
Operational features that would benefit self-hosters must be deliberately
recast as generic, documented product functionality before inclusion.

## Release Transition

For the first public release:

1. build from the clean public repository;
2. reproduce the Phase 1 release artifacts;
3. compare runtime archive contents with the pre-public canary artifact;
4. run all public verification;
5. deploy one canary staging environment;
6. verify protocol, migration, and SDK compatibility;
7. publish the release;
8. update private `norm-cloud` to the public release endpoint;
9. retain old release access only for the compatibility window.

## Communication

The publication announcement should state:

- what is open source;
- what remains a private managed-service layer;
- how self-hosters deploy;
- the supported version and artifact contract;
- how vulnerabilities are reported;
- how managed-service support differs from community support.

## Acceptance Criteria

- The public repository builds from a clean clone with no private access.
- No historical content outside the allowlist is reachable from the public
  repository.
- Secret and sensitive-data scans have no unresolved findings.
- License and package metadata are consistent.
- Public artifacts match the pre-public release candidate byte-for-byte or
  have a reviewed, documented reason for differences.
- `norm-cloud` can consume the first public release.
- A public self-hosting procedure succeeds without private tooling.

## Exit Gate

Phase 5 is complete when the first public release is published, a clean clone
passes the public verification, and managed tenants continue to deploy through
the private control plane.

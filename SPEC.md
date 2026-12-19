# Norm Repository Specification

## Open-Source Split

The staged plan for separating the public Norm runtime from the private
managed-service control plane is defined in the
[Norm Open-Source Split Program](docs/specs/open-source-split-program.md).

That program is the sequencing and ownership specification for this
repository split. The tenant runtime, protocol, and package specifications
below remain the product behavior contracts until their migration-specific
updates are approved.

## Package Ownership

- **Norm IdP**: [`packages/idp/SPEC.md`](packages/idp/SPEC.md) — standalone
  passwordless OpenID Connect identity provider.
- **Norm membership API**:
  [`packages/member-api/README.md`](packages/member-api/README.md) — isolated
  membership, account, role, policy, and audit resource server.
- **Norm application SDK**:
  [`packages/app-sdk/README.md`](packages/app-sdk/README.md) — reviewed public
  browser OIDC and typed application API client.

## Product Boundary

Norm is deployable as a dedicated Cloudflare Worker and package-owned D1
database. Each customer deployment supplies its own canonical HTTPS issuer
domain, app origin, OIDC client, relying-party callback, mail sender, D1 IDs,
and secrets.

The source does not combine customer identities or share Cloudflare resources
between deployments. A single release can be deployed repeatedly with
deployment-specific configuration.

## Repository Shape

This repository uses the `packages/*` pnpm workspace layout. Identity and
application D1 data remain in separate Worker packages, while the browser SDK
contains no Worker bindings or tenant credentials.

The complete trust-boundary and deployment design is defined in
[`docs/application-platform-architecture.md`](docs/application-platform-architecture.md).

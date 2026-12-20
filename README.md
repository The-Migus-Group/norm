# Norm

Standalone, configurable OpenID Connect identity provider for passwordless
customer deployments.

## Requirements

- Node.js 22+
- pnpm 10
- Cloudflare Wrangler

## Install and verify

```bash
pnpm install
pnpm verify
```

The deployable runtime contains the [`IdP`](packages/idp) and
[`membership API`](packages/member-api). The [`application SDK`](packages/app-sdk)
is the browser/application integration package. Start with the IdP
[README](packages/idp/README.md), then review the
[self-hosting Cloudflare guide](docs/self-hosting-cloudflare.md) before
configuring a staging or production deployment.

## Deploy your own

Norm contains a complete single-deployment Cloudflare path:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm selfhost:init
pnpm selfhost:render \
  --input=.norm-self-host/deployment.json \
  --output=.norm-self-host
```

The renderer creates both Wrangler files from one deployment input. The
[self-hosting guide](docs/self-hosting-cloudflare.md) then covers D1 and Queue
creation, secret upload, migrations, public OIDC client creation, first
operator bootstrap, deploy, and live verification.

Verified release archives include the IdP, membership API, and installable SDK.
The release workflow publishes a versioned manifest, checksums, and CycloneDX
SBOM alongside the archives.

The fast inner loop for local development, the enforced coverage lanes, and
the `pnpm e2e` roundtrip are described in the
[dev loop guide](docs/dev-loop.md).

The complete identity, application API, browser SDK, trust-boundary, session,
and deployment design is documented in the
[Norm application platform architecture](docs/application-platform-architecture.md).

## License and support

Norm is licensed under the [Apache License 2.0](LICENSE). The repository
covers the runtime, migration archives, verification tooling, and SDK.

Opening an issue or contribution does not create an SLA. Provisioning,
deployment, and operation of a Norm installation are the responsibility of
the organization running it. See [CONTRIBUTING.md](CONTRIBUTING.md) for
contribution guidance and [SECURITY.md](SECURITY.md) for vulnerability
reporting.

Release maintainers should follow the
[release credential rotation runbook](docs/release-credentials.md).

## Domain model

`IDP_ISSUER` and `APP_ORIGIN` are deployment configuration, not source
constants. Non-development environments require one canonical HTTPS origin.
The passkey RP ID is derived from that issuer hostname, and CSRF, discovery,
callback, JWT, cookie, and WebAuthn behavior use the same configured origin.

The repository is hosted at
[The-Migus-Group/norm](https://github.com/The-Migus-Group/norm).

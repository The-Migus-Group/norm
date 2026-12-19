# @the-migus-group/norm-idp

Standalone Norm OpenID Connect identity provider.

## Requirements

- Node.js 22+
- pnpm 10
- Wrangler
- Chromium for the local FR-13 browser harness

## Install

```bash
pnpm install --frozen-lockfile
```

## Local setup

1. Build the Vite browser bundle.
2. Copy `.dev.vars.example` to `.dev.vars`.
3. Set local `BETTER_AUTH_SECRET` and `TEST_AUTH_SECRET`.
4. Set `IDP_ISSUER` and `APP_ORIGIN` to the same canonical origin.
5. Apply package D1 migrations.
6. Start Wrangler.
7. Run the FR-13 harness; it resets and seeds only the guarded local test
   identity/client through the development endpoint.

For local browser passkey tests, use `http://localhost:8791` for both origins;
Chromium rejects an IP address as a WebAuthn relying-party ID.

```bash
pnpm --filter @the-migus-group/norm-idp build:browser
pnpm --filter @the-migus-group/norm-idp db:migrate
pnpm --filter @the-migus-group/norm-idp dev
```

Remote seed commands require `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`, and the target `IDP_D1_DATABASE_ID`. They are disabled
in CI, require the exact target environment twice, and never target Wrangler's
local D1 state. Confidential-client seeding requires an interactive TTY and
displays the generated secret exactly once.

For a complete self-host bootstrap, use the root
`pnpm selfhost:seed-operator` command described in the
[self-hosting guide](../../docs/self-hosting-cloudflare.md). It seeds the
IdP identity, then the corresponding first active membership. Re-running it
for the same operator updates that bootstrap state idempotently.

```bash
pnpm --filter @the-migus-group/norm-idp seed:user \
  --email=person@example.com \
  --name="Person Name" \
  --environment=staging \
  --confirm-environment=staging

pnpm --filter @the-migus-group/norm-idp seed:client \
  --public-client \
  --client-id=staging-oidc-client \
  --redirect-uris-json='["https://app.example/callback"]' \
  --resource=https://api.example \
  --environment=staging \
  --confirm-environment=staging
```

## Verification

```bash
pnpm --filter @the-migus-group/norm-idp lint
pnpm --filter @the-migus-group/norm-idp typecheck
pnpm --filter @the-migus-group/norm-idp test
pnpm --filter @the-migus-group/norm-idp test:integration
pnpm --filter @the-migus-group/norm-idp build
```

## Cloudflare deployment

Follow the
[Self-host Norm on Cloudflare guide](../../docs/self-hosting-cloudflare.md).
It covers release verification, resource creation, copied Wrangler
configuration, secrets, migrations, native deployment, and live verification.
The release archives contain the Worker entry point, browser assets, migrations,
package metadata, and deployment examples.

From source, build before using the thin root deploy command:

```bash
pnpm build
pnpm deploy:idp -- ./path/to/idp.wrangler.jsonc
```

Account IDs, D1 IDs, issuer domains, callback URLs, Queue names, OIDC client
values, rate-limit namespace IDs, and secrets remain in deployment-owned
configuration. The public examples contain only placeholders.

Run the local browser roundtrip after starting the local Worker. The harness
automatically resets and seeds its test-only identity/client:

```powershell
$env:IDP_TEST_MAILBOX_SECRET = "<local TEST_AUTH_SECRET>"
pnpm --filter @the-migus-group/norm-idp test:roundtrip
```

The script emits a structured JSON result and never logs the plaintext client
secret or tokens. It requires Chromium:

```bash
pnpm --filter @the-migus-group/norm-idp exec playwright install chromium
```

## Deployment isolation

Norm source is reusable, while customer identities and infrastructure remain
isolated. Create a separate Worker deployment, D1 database, rate-limit
namespace, secret set, mail sender, OIDC client, and custom domain for each
customer. Set both `IDP_ISSUER` and `APP_ORIGIN` to that deployment's canonical
origin, with no path, query, fragment, or credentials. The passkey RP ID is
derived from the issuer hostname.

Use a tenant-owned issuer subdomain. It keeps cookies and passkey relying-party
identity separate from other customers. Within a deployment, every OIDC client
also carries its own sign-in and email branding in `oauthClient.metadata`;
global `Norm IdP` copy is not used for those pages.

## Contract

Package behavior and all endpoints are documented in [SPEC.md](SPEC.md). The
accepted implementation design remains in [TECH-SPEC.md](TECH-SPEC.md).

No production deploy is performed by this repository package. Staging and
production resource IDs and callback URIs remain operator inputs.

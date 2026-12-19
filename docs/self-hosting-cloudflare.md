# Self-host Norm on Cloudflare

Norm is a complete public Cloudflare runtime, not a client of `norm-cloud`.
A clean checkout can build the IdP, membership API, browser assets, and SDK
without a tenant manifest, private package, or managed-service credential.

This guide is the supported single-deployment path. `norm-cloud` remains a
private multi-tenant control plane for managed operators, approvals, release
policy, and customer policy. It is not a prerequisite for self-hosting.

## Canonical deployment

The simple public deployment uses:

- one IdP Worker and one membership API Worker;
- one D1 database per Worker;
- one email Queue and one dead-letter Queue;
- six IdP and five membership API rate-limit namespace IDs;
- two HTTPS custom domains under a Cloudflare zone;
- the public Norm OIDC client and browser application callback;
- SendGrid for passwordless email delivery;
- Turnstile for contact and audience submissions;
- `wrangler` for migrations, secret upload, deployment, and verification.

Norm supplies the identity and application API runtime plus the browser SDK; it
does not supply your application UI. The application origin and exact callback
URI must point to an app that uses the Norm SDK or implements the documented
OIDC/DPoP contract.

The first deployment intentionally uses public HTTPS fetches between the two
Workers. Do not add circular service bindings until both Workers already exist;
service bindings are an optional managed optimization, not a bootstrap
requirement.

The command examples use a POSIX shell. On PowerShell, replace `\` line
continuations with a backtick and assign the environment values with
`$env:NAME = "value"`.

Rate-limit namespace IDs are account-unique positive integers declared directly
in Wrangler configuration. They do not have a separate create command.

## Prerequisites

- Node.js 22 or later;
- pnpm 10;
- a Cloudflare account with permission to manage Workers, D1, Queues, Worker
  routes/custom domains, and secrets;
- an active Cloudflare zone containing the IdP and membership API hostnames;
- an HTTPS browser application origin and exact callback URI;
- a SendGrid account, verified sender, API key, and signed Event Webhook
  public key;
- a Turnstile widget whose allowed hostname includes the browser application
  origin.

Log Wrangler in once:

```bash
pnpm exec wrangler login
pnpm exec wrangler whoami
```

Record the selected Cloudflare account ID. Do not put account IDs, D1 IDs,
domains, callbacks, or secret values into tracked Norm source.

## 1. Build from a clean checkout

```bash
git clone https://github.com/The-Migus-Group/norm.git
cd norm
pnpm install --frozen-lockfile
pnpm build
```

`pnpm verify` runs the complete public quality gate. It is recommended before
production deployment but is not a substitute for the deployment checks below.

## 2. Create Cloudflare resources

Choose names that do not collide with another deployment in the account.

```bash
pnpm exec wrangler d1 create norm-example-idp
pnpm exec wrangler d1 create norm-example-member-api
pnpm exec wrangler queues create norm-example-magic-link-email
pnpm exec wrangler queues create norm-example-magic-link-email-dlq
```

Record both D1 database UUIDs from the `d1 create` output. The Queue consumer
and producer are attached by the IdP configuration during deployment; no
separate `queues consumer add` command is required.

Choose one positive integer as `rateLimitNamespaceBase`. Reserve its range
through `base + 14` for this deployment:

| Offsets | Bindings |
| --- | --- |
| `+0` through `+5` | IdP rate limits |
| `+10` through `+14` | membership API rate limits |

Do not reuse this range in another deployment in the same Cloudflare account.

## 3. Render deployment-owned Wrangler configuration

Copy the source-only deployment input into the ignored self-host directory:

```bash
pnpm selfhost:init
```

Use `-- --overwrite` only when intentionally replacing an existing ignored
input.

Edit `.norm-self-host/deployment.json` and replace every placeholder:

- `accountId`;
- D1 names and UUIDs;
- Worker names;
- Queue names;
- IdP and API HTTPS origins;
- canonical browser application origin;
- exact redirect URIs;
- public OIDC client ID;
- tenant ID/display name;
- sender address.

`idp.issuer` and the application API origins must be canonical HTTPS origins
without path, query, fragment, username, or password. Every redirect URI's
origin must appear in the application origin allowlist.

Render and validate both Worker configurations:

```bash
pnpm selfhost:render \
  --input=.norm-self-host/deployment.json \
  --output=.norm-self-host

pnpm selfhost:check \
  --input=.norm-self-host/deployment.json \
  --output=.norm-self-host
```

The renderer fails on placeholders, drift, invalid origins, and missing build
outputs. Re-run it with `--overwrite` after an intentional input change.

The generated files are:

- `.norm-self-host/idp.wrangler.jsonc`;
- `.norm-self-host/member-api.wrangler.jsonc`.

They are deployment-owned and ignored by Git.

For a release archive instead of a source checkout, verify `SHA256SUMS` and
`release-manifest.json`, extract the IdP/API archives, copy the included
`config/*.wrangler.jsonc.example` files, and set their `main`, migration, and
asset paths from the manifest. A source checkout at the same tag can verify the
downloaded assets with:

```bash
pnpm release:verify \
  --directory=.norm-self-host/release \
  --source-commit=<exact-40-or-64-character-tag-commit>
```

Do not guess paths from the source layout.
The release archives contain runtime, migrations, templates, and deployment
input. The root build/render/bootstrap scripts remain in the source repository;
run them from a checkout at the matching tag when using release-only Worker
artifacts.

## 4. Prepare secrets

Create two ignored files:

```text
.norm-self-host/idp.secrets.env
.norm-self-host/member-api.secrets.env
```

The IdP file contains:

```text
BETTER_AUTH_SECRET=<at least 32 random bytes>
SENDGRID_API_KEY=<SendGrid API key>
SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY=<one-line PEM public-key body>
INTERNAL_IDENTITY_SECRET=<at least 32 random bytes>
```

The membership API file contains:

```text
INTERNAL_IDENTITY_SECRET=<same value as IdP>
TURNSTILE_SECRET=<Turnstile secret key>
PERSON_ACTION_SECRET=<at least 32 random bytes>
```

Optional values:

- `BETTER_AUTH_SECRETS`: comma-separated versioned overlap secrets in
  `version:value` form for non-destructive key rotation;
- `SCIM_BEARER_TOKEN`: enables SCIM service authentication;
- `STRIPE_WEBHOOK_SECRET`: enables Stripe webhook signature verification.

Do not put these values in `deployment.json`, Wrangler `vars`, command-line
arguments, or Git. The generated configuration declares required secret names,
so the initial deploy fails rather than uploading an incomplete Worker.

Dry-run both complete package builds before applying remote migrations:

```bash
pnpm exec wrangler deploy --dry-run \
  --config .norm-self-host/member-api.wrangler.jsonc \
  --secrets-file .norm-self-host/member-api.secrets.env

pnpm exec wrangler deploy --dry-run \
  --config .norm-self-host/idp.wrangler.jsonc \
  --secrets-file .norm-self-host/idp.secrets.env
```

## 5. Apply migrations

```bash
pnpm exec wrangler d1 migrations apply <idp-database-name> \
  --config .norm-self-host/idp.wrangler.jsonc \
  --remote

pnpm exec wrangler d1 migrations apply <member-database-name> \
  --config .norm-self-host/member-api.wrangler.jsonc \
  --remote
```

Migrations are forward-only and baseline-controlled by
`release-manifest.json`. Review new SQL before upgrading an existing database.

## 6. Seed the public OIDC client and first operator

The remote seed tools are public, single-deployment commands. Set non-secret
D1 identifiers and the Cloudflare API token in the process environment:

```bash
export CLOUDFLARE_ACCOUNT_ID=<32-character-account-id>
export IDP_D1_DATABASE_ID=<idp-database-uuid>
export MEMBER_D1_DATABASE_ID=<member-database-uuid>
export CLOUDFLARE_API_TOKEN=<D1-edit-token>
```

PowerShell:

```powershell
$env:CLOUDFLARE_ACCOUNT_ID = "<32-character-account-id>"
$env:IDP_D1_DATABASE_ID = "<idp-database-uuid>"
$env:MEMBER_D1_DATABASE_ID = "<member-database-uuid>"
$env:CLOUDFLARE_API_TOKEN = "<D1-edit-token>"
```

Configure the public PKCE client and protected membership resource:

```bash
pnpm --filter @the-migus-group/norm-idp seed:client \
  --public-client \
  --client-id=<oidc-client-id> \
  --client-name="Example Norm" \
  --email-from-name="Example Norm" \
  --redirect-uris-json='["https://app.example.com/auth/callback"]' \
  --resource=https://api.example.com \
  --environment=production \
  --confirm-environment=production
```

The redirect list must match the application configuration. The protected API
resource is the `memberApi.origin` value, even when the application only calls
the SDK through one browser origin.

Bootstrap one active human operator:

```bash
pnpm selfhost:seed-operator \
  --issuer=https://idp.example.com \
  --email=operator@example.com \
  --name="Initial Operator" \
  --environment=production \
  --confirm-environment=production
```

This is a one-time bootstrap gate, but is idempotent for the same operator: it
creates/reuses the IdP identity and upserts that human membership with `member`,
`tenant_admin`, and `tenant_contact`. It refuses to create another initial
administrator after a different active human tenant administrator exists.
Later users can be provisioned through the Norm APIs or your own operator
process.

Configure the application client with the same values used above:

- issuer: `https://idp.example.com`;
- public client ID: `<oidc-client-id>`;
- API resource/origin: `https://api.example.com`;
- callback: `https://app.example.com/auth/callback`;
- allowed application origins: the values in `deployment.application`.

The installable browser SDK and examples are in [`packages/app-sdk`](../packages/app-sdk)
and in the SDK release archive.

## 7. Deploy

Deploy the membership API, then the IdP. Upload the secret files alongside the
code so the first live version is complete:

```bash
pnpm deploy:api -- \
  .norm-self-host/member-api.wrangler.jsonc \
  --secrets-file .norm-self-host/member-api.secrets.env

pnpm deploy:idp -- \
  .norm-self-host/idp.wrangler.jsonc \
  --secrets-file .norm-self-host/idp.secrets.env
```

The custom-domain routes are attached during these deployments. The IdP and
member API use normal HTTPS fetches for inter-Worker calls in this first-deploy
profile, avoiding the circular service-binding bootstrap problem.

To keep later secret updates versioned with code, continue supplying the same
ignored secret files during deploy. `wrangler secret put` is also supported, but
it creates and immediately deploys a Worker version.

## 8. Configure external providers

SendGrid:

- verify the sender used by `MAIL_FROM`;
- configure the signed Event Webhook URL at
  `https://<idp-host>/api/email-events/sendgrid`;
- use the corresponding Event Webhook public key in the IdP secret file.

Turnstile:

- allow the browser application hostnames;
- use the widget's secret in the membership API Worker;
- keep the public contact action `contact` separate from the audience action
  `audience`.

Stripe is optional:

- configure `POST https://<api-host>/webhooks/stripe`;
- set `STRIPE_WEBHOOK_SECRET`;
- keep the generated `STRIPE_WEBHOOK_RATE_LIMIT` binding.

## 9. Verify the deployment

Run all three deployment checks:

```bash
pnpm verify:idp:deployment \
  --issuer=https://idp.example.com \
  --environment=production \
  --build-version=<normVersion>

pnpm verify:member-api:deployment \
  --origin=https://api.example.com \
  --environment=production \
  --build-version=<normVersion>

pnpm verify:member-api:deployment \
  --origin=https://api.example.com \
  --environment=production \
  --build-version=<normVersion> \
  --require-auth
```

For a source checkout, the build version is:

```bash
node -p "require('./package.json').version"
```

For a release archive, use the exact `normVersion` from
`release-manifest.json`.

The IdP verification checks health, discovery, JWKS, HSTS, CSP, and the exact
build marker. The membership verification checks the health marker, a protected
`401` boundary, and `Cache-Control: no-store`.

Also verify:

```bash
curl --fail https://idp.example.com/healthz
curl --fail https://idp.example.com/.well-known/openid-configuration
curl --fail https://api.example.com/healthz
```

No public Norm verification command contacts private `norm-cloud`.

## 10. Upgrade and recover

For a source checkout:

1. move to the reviewed tag;
2. run `pnpm install --frozen-lockfile`;
3. run `pnpm verify` and `pnpm build`;
4. re-run `pnpm selfhost:check`;
5. apply forward migrations;
6. deploy API and IdP with the same secret files;
7. repeat live verification.

For release artifacts, keep the manifest, `SHA256SUMS`, both archives, rendered
configuration, and uploaded Worker version together. Prefer Worker version
rollback for code recovery; rollback does not restore D1 data or reverse
migrations. Back up D1 and test restoration before treating a backup as
recoverable.

Create recoverable exports:

```bash
pnpm exec wrangler d1 export <idp-database-name> \
  --remote \
  --output backups/idp.sql

pnpm exec wrangler d1 export <member-database-name> \
  --remote \
  --output backups/member-api.sql
```

Test restoration into a separate D1 database before production recovery:

```bash
pnpm exec wrangler d1 create norm-example-idp-restore
pnpm exec wrangler d1 execute norm-example-idp-restore \
  --remote \
  --file backups/idp.sql
```

Database recovery is a separate operator decision from Worker rollback.

## Support boundary

This repository documents and verifies the product and the generic
single-deployment path. It does not provision multiple customers, create tenant
manifests, configure customer WAF policy, manage GitHub environments, or create
a managed-service SLA. Those remain deployment-specific responsibilities or
private `norm-cloud` behavior.

# Self-host Norm on Cloudflare

Norm publishes a source-complete workspace and verified runtime archives. A
self-hosting operator needs no tenant manifest and no `norm-cloud` package.
Production provisioning and approvals remain the operator's responsibility.

## Prerequisites

- Node.js 22 or later;
- pnpm 10;
- Wrangler at or above the `minimumWrangler` value in the release manifest;
- a Cloudflare account on which you can create Workers, D1 databases, Queues,
  rate-limit namespaces, secrets, and custom domains;
- HTTPS origins for the IdP, membership API, and browser application;
- an email provider and verified sender domain if magic links are enabled.

The IdP and membership API are separate Workers and separate D1 databases.
Deploy one isolated pair for each trust domain.

## Choose source or release artifacts

From source, install and build:

```bash
pnpm install --frozen-lockfile
pnpm verify
```

For a release:

1. download the three `norm-*.tar.gz` archives,
   `release-manifest.json`, `sbom.cdx.json`, and `SHA256SUMS`;
2. validate `SHA256SUMS`;
3. run the Norm manifest verifier or inspect the documented manifest contract;
4. extract each archive into its own directory.

The SDK archive uses the standard npm `package/` wrapper and can be installed
directly:

```bash
pnpm add ./norm-sdk-X.Y.Z.tar.gz
```

Replace `X.Y.Z` with the version in the manifest.

The manifest is authoritative for:

- exact `normVersion` and source commit;
- Worker entry points, migration directories, and browser assets;
- SDK JavaScript and declaration entry points;
- archive sizes and SHA-256 values;
- minimum Wrangler and Worker compatibility versions;
- earliest supported IdP and membership migrations.

Do not infer archive paths from this repository's layout. Consumers must
resolve paths from the manifest.

## Create Cloudflare resources

Create the following non-secret resources before deployment:

| Runtime | Required resources |
| --- | --- |
| IdP | D1 database, two email Queues, six rate-limit namespaces, custom domain, OIDC client, passkey RP hostname |
| Membership API | D1 database, three rate-limit namespaces, custom domain |
| Shared | Worker names, issuer/client callback values, service bindings when Workers are co-located |

Use native Cloudflare or Wrangler commands to create resources. Record the
generated database and namespace IDs only in your private deployment-owned
configuration.

The queue names and D1 binding names in the example are not source constants:
replace them with the resources you created. Do not copy Cloudflare account
IDs, D1 IDs, issuer domains, or callbacks into Norm source.

## Prepare Wrangler configuration

Copy and rename one configuration per Worker:

```text
examples/cloudflare/idp.wrangler.jsonc.example
examples/cloudflare/api.wrangler.jsonc.example
examples/cloudflare/.env.example
```

For each file:

1. replace every `replace-with-*` value;
2. replace every `.invalid` origin;
3. set `main`, `assets.directory`, and `migrations_dir` to the extracted
   archive paths;
4. set `BUILD_VERSION` to the manifest's exact `normVersion`;
5. use the manifest's `minimumCompatibilityDate` or a newer supported date;
6. configure the Worker names, D1 IDs, Queue names, rate-limit namespaces,
   account ID, and custom-domain routes.

`IDP_ISSUER` and `APP_ORIGIN` must be the same canonical HTTPS origin with no
path, query, fragment, username, or password. `WEB_ORIGINS` is the
comma-separated browser origin allowlist.

The IdP configuration must provide:

- the `DB` and `ASSETS` bindings;
- six named rate-limit bindings;
- the `EMAIL_QUEUE` producer and Queue consumer;
- optional `MEMBER_API` service binding when `/v1/*` is served by the IdP;
- the daily signing-key rotation cron.

The membership API configuration must provide:

- the `APP_DB` binding;
- three named rate-limit bindings;
- optional `IDP_FETCHER` service binding;
- outbox and cleanup crons.

## Store secrets

The names in `.env.example` are exhaustive for the example deployment.
Store values with Wrangler rather than in configuration:

```bash
pnpm exec wrangler secret put BETTER_AUTH_SECRET --config ./idp.wrangler.jsonc
pnpm exec wrangler secret put BETTER_AUTH_SECRETS --config ./idp.wrangler.jsonc
pnpm exec wrangler secret put SENDGRID_API_KEY --config ./idp.wrangler.jsonc
pnpm exec wrangler secret put SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY --config ./idp.wrangler.jsonc
pnpm exec wrangler secret put INTERNAL_IDENTITY_SECRET --config ./idp.wrangler.jsonc

pnpm exec wrangler secret put INTERNAL_IDENTITY_SECRET --config ./api.wrangler.jsonc
pnpm exec wrangler secret put SCIM_BEARER_TOKEN --config ./api.wrangler.jsonc
pnpm exec wrangler secret put TURNSTILE_SECRET --config ./api.wrangler.jsonc
```

`BETTER_AUTH_SECRETS` is optional unless key material is being overlapped for
rotation. `SCIM_BEARER_TOKEN` and `TURNSTILE_SECRET` are required only when
those features are enabled. The `INTERNAL_IDENTITY_SECRET` value must be
identical on the IdP and membership API.

Never put secret values in a Wrangler file or in the Worker variables object.

## Apply migrations

From either an extracted release or the source workspace, apply the checked-in
migrations with native Wrangler:

```bash
pnpm exec wrangler d1 migrations apply <idp-database-name> \
  --config ./idp.wrangler.jsonc \
  --remote

pnpm exec wrangler d1 migrations apply <member-database-name> \
  --config ./api.wrangler.jsonc \
  --remote
```

The manifest's migration baseline is the earliest supported state. D1
migrations must remain forward-compatible; review new SQL before applying it
to an existing database.

Create the OIDC public client, protected API resource, and initial operator
identity only after the IdP migrations are applied. Production client values
must use exact callback and post-logout redirect URIs. Source-tree seeding
helpers are guarded by explicit environment confirmation and operator
credentials, but secret or identity values must never be added to the release
configuration.

## Build and deploy

When deploying from source:

```bash
pnpm build
pnpm deploy:idp -- ./idp.wrangler.jsonc
pnpm deploy:api -- ./api.wrangler.jsonc
```

When deploying an extracted release without the Norm source checkout, invoke
Wrangler directly:

```bash
pnpm exec wrangler deploy --config ./idp.wrangler.jsonc
pnpm exec wrangler deploy --config ./api.wrangler.jsonc
```

These commands upload the configured immutable Worker content. They do not
provision resources, resolve tenants, configure WAF policy, alter DNS, or fetch
credentials.

## Verify the deployment

Verify IdP health, discovery, and JWKS:

```bash
curl --fail https://idp.example/healthz
curl --fail https://idp.example/.well-known/openid-configuration
curl --fail https://idp.example/api/auth/jwks
```

Verify the membership API health and authentication boundary:

```bash
curl --fail https://api.example/healthz
curl -i https://api.example/v1/membership/me
```

The protected membership request must return `401`, disable caching, and
never return membership data without a valid DPoP-bound resource token.

From a source checkout, the equivalent release checks are:

```bash
pnpm verify:idp:deployment \
  --issuer=https://idp.example \
  --environment=production \
  --build-version=X.Y.Z

pnpm verify:member-api:deployment \
  --origin=https://api.example \
  --environment=production \
  --build-version=X.Y.Z \
  --require-auth
```

Replace all example origins and versions with the verified deployment values.

## Rollback and recovery

Keep the release manifest, `SHA256SUMS`, configuration digest, and uploaded
Worker version together. A rollback must select an attested previously deployed
Worker version and verify the live endpoints after promotion. Database rollback
is separate: only roll back runtime content when the older code is compatible
with the current D1 schema.

Back up D1 through approved Cloudflare procedures and test restoration in an
isolated database before treating a backup as recoverable.

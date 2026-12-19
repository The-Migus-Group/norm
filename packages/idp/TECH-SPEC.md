# Norm IdP Technical Specification

> This document records the accepted Phase 1 identity-provider baseline. Public
> browser-client refresh/logout behavior, the membership resource server,
> service-binding HMAC assertions, and shared deployment policy are defined in
> [the current application platform architecture](../../docs/application-platform-architecture.md).
>
> Update 2026-11-27: this is the accepted historical Phase 1 baseline. The
> current contract uses DPoP-bound JWT access tokens, resource claims supplied
> by Better Auth, and a single OIDC access token. Use `SPEC.md` and the
> application platform architecture for implemented behavior.

| Field | Value |
| --- | --- |
| Stage | D-2 — implementation contract |
| Status | Accepted 2026-11-21 — D-3 implementation authorized |
| Date | 2026-11-21 |
| Owner package | `packages/idp` |
| Issuer | Deployment-configured canonical HTTPS origin |
| Deployment | One Cloudflare Worker plus one D1 database |
| Identity flow | Seeded user -> magic link -> passkey enrollment -> passkey-first sign-in |
| Binding gate | FR-13 roundtrip green by 2026-11-25 |

## 1. Scope

This specification defines a new deployable IdP. It does not modify
CloudServers authentication, reuse the CloudServers user database, or turn an
existing CloudServers route into an OpenID Connect provider.

The service is the system of record for a deployment's customer identities.
The configured OIDC relying party remains responsible for roles, relations,
and any shadow user record.

Implementation must not begin until this D-2 document is reviewed and accepted.

## 2. Binding Decisions

| Decision | Phase 1 value |
| --- | --- |
| Worker shell | Hono on Cloudflare Workers |
| Auth/OIDC engine | Better Auth 1.7.28 + `@better-auth/oauth-provider` 1.7.28 |
| Passkeys | `@better-auth/passkey` 1.7.28 |
| Magic links | Built-in `magicLink` plugin |
| JWT signing | Better Auth JWT plugin backed by D1 |
| Signing algorithm | ES256 on P-256; RS256 is the rollback/fallback profile |
| Runtime compatibility | Cloudflare `nodejs_compat` is explicitly accepted |
| Database | One package-owned Cloudflare D1 database |
| Issuer | Per-deployment `IDP_ISSUER` |
| Auth base path | `/api/auth` |
| Public discovery path | `/.well-known/openid-configuration` |
| OIDC endpoint paths | Advertised Better Auth paths under `/api/auth/oauth2/*` |
| Password support | None |
| Public registration | Per-tenant (`ALLOW_PUBLIC_SIGNUP`); disabled by default |
| Magic-link signup | Creates an active, email-verified identity for unknown emails only when the tenant enables `ALLOW_PUBLIC_SIGNUP`; membership still requires an approved application |
| Client auth | External support for `client_secret_basic` and `client_secret_post` |
| Refresh tokens | Public-client `offline_access` grants; rotation enabled |
| Consent | Skipped for the one operator-owned static client |
| Session | HttpOnly, Secure, SameSite=Lax, fixed 7-day lifetime |
| Magic-link lifetime | 10 minutes, single use, token hashed at rest |
| Authorization-code lifetime | 5 minutes |
| Access-token lifetime | 15 minutes, opaque |
| ID-token lifetime | 5 minutes |
| Key rotation | Every 60 days with a 30-day previous-key overlap |

The requested endpoint names `/authorize`, `/token`, and `/userinfo` in the
BRD are reconciled through OIDC discovery. Supabase follows the advertised
URLs, so the canonical Phase 1 endpoints are:

- `/api/auth/oauth2/authorize`
- `/api/auth/oauth2/token`
- `/api/auth/oauth2/userinfo`

No undocumented alias layer is added. This preserves Better Auth's tested
endpoint ownership while the discovery document remains the external contract.

### 2.1 Approved deviations from the BRD

| BRD premise | Approved Phase 1 reconciliation |
| --- | --- |
| Password login and password schema | Replaced by seeded-user magic link plus passkey; no password field or verifier exists |
| Literal `/authorize`, `/token`, `/userinfo` names | Better Auth `/api/auth/oauth2/*` endpoints are canonical because discovery is authoritative |
| One `clients`/`authorization_codes`/`sessions` schema | Better Auth-generated D1 model owns equivalent tables; FR-8 mapping is binding |
| No Node APIs | Narrow `nodejs_compat` exception is approved for the vetted Better Auth dependency |
| Refresh machinery optional | Enabled for the public browser client; the historical confidential client retains its narrower grant |
| Both client-secret methods on one client | Hono transport adapter normalizes `client_secret_post` to canonical Basic |
| Unbranded minimal login page | IdP-owned Hono page; Better Auth provides behavior, not markup |

## 3. Architecture

```plaintext
Browser
  |
  | GET /api/auth/oauth2/authorize
  v
Hono Worker
  +-- /sign-in, /consent, /error, /sign-in/passkey
  +-- token-auth compatibility middleware
  +-- Cloudflare rate-limit bindings
  +-- structured logging + HSTS/security headers
  |
  v
Better Auth
  +-- OAuth/OIDC provider
  +-- magic-link plugin
  +-- passkey plugin
  +-- JWT/JWKS plugin
  |
  v
D1
  +-- identities
  +-- sessions
  +-- passkeys
  +-- verification/authorization transactions
  +-- clients, opaque tokens, consent metadata
  +-- signing keys
```

### 3.1 Package layout

```plaintext
packages/idp/
  TECH-SPEC.md
  RUNBOOK.md
  package.json
  wrangler.toml
  .dev.vars.example
  migrations/
  src/
    worker.ts
    auth.ts
    env.ts
    logging.ts
    rate-limits.ts
    token-auth.ts
    user-policy.ts
    pages/
      sign-in.ts
      passkey.ts
      consent.ts
      error.ts
    browser/
      auth-client.ts
      sign-in.ts
    email/
      mailer.ts
      sendgrid.ts
    test/
      test-mailbox.ts
  scripts/
    seed-client.ts
    seed-user.ts
    deprovision-user.ts
    oidc-roundtrip.ts
```

The package is included by the existing `packages/*` pnpm workspace rule. It
does not import `packages/worker`, `packages/webapp`, or their auth types.

## 4. Dependencies

Pin the following direct packages:

| Package | Version policy |
| --- | --- |
| `hono` | Workspace catalog version, initially `^4.13.8` |
| `better-auth` | `1.7.28` |
| `@better-auth/oauth-provider` | `1.7.28` |
| `@better-auth/passkey` | `1.7.28` |
| `jose` | Workspace catalog version |
| `zod` | `4.5.4` |
| `vite` | Workspace catalog version |
| `@cloudflare/workers-types` | Workspace catalog version |
| `@better-auth/passkey/client` | Exported by `@better-auth/passkey` 1.7.28 |

The Better Auth packages must remain on the same version. Upgrading one package
requires upgrading the set and rerunning the complete IdP test matrix.

The Worker uses `nodejs_compat` because Better Auth uses Node-compatible
`node:crypto` and `AsyncLocalStorage`. This is a runtime exception, not a Node
server, filesystem process, native module, or second deployment.

## 5. Cloudflare Configuration

### 5.1 Wrangler bindings

```toml
name = "norm-idp"
main = "src/worker.ts"
compatibility_date = "2026-07-08"
compatibility_flags = ["nodejs_compat"]

[[d1_databases]]
binding = "DB"
database_name = "norm-idp-local"
database_id = "local"
migrations_dir = "migrations"

[assets]
directory = "dist/browser"

[triggers]
crons = ["15 3 * * *"]
```

Required non-secret variables:

| Variable | Phase 1 value |
| --- | --- |
| `ENVIRONMENT` | `development`, `staging`, or `production` |
| `IDP_ISSUER` | Canonical customer-specific HTTPS origin |
| `APP_ORIGIN` | Same as `IDP_ISSUER` |
| `LOG_LEVEL` | `debug` in dev/staging, `info` in production |
| `MAIL_FROM` | Operator-approved address; no committed default secret |
| `IDP_OIDC_CLIENT_ID` | `TBD-CUSTOMER-OIDC-CLIENT` until supplied |
| `IDP_REDIRECT_URI` | `TBD-EXACT-RP-CALLBACK` until supplied |

Required secrets:

| Secret | Use |
| --- | --- |
| `BETTER_AUTH_SECRET` | Current auth/session/JWKS-private-key encryption key |
| `BETTER_AUTH_SECRETS` | Optional versioned overlap values for non-destructive secret rotation |
| `SENDGRID_API_KEY` | Magic-link delivery |

Staging and production startup must fail if `IDP_ISSUER` is a reserved
`.invalid` placeholder, or if `IDP_OIDC_CLIENT_ID` or `IDP_REDIRECT_URI` is
still a `TBD` placeholder. Development and scratch environments may use loopback
or explicit test placeholders.

Rate-limit bindings:

| Binding | Limit |
| --- | --- |
| Magic-link email cooldown | 1 send/60 seconds per normalized-email digest |
| `MAGIC_LINK_IP_RATE_LIMIT` | 30 requests/minute |
| `MAGIC_LINK_EMAIL_RATE_LIMIT` | 5 requests/rolling hour per normalized-email digest |
| `PASSKEY_RATE_LIMIT` | 20 requests/minute per IP |
| `TOKEN_IP_RATE_LIMIT` | 30 requests/minute per IP |
| `TOKEN_CLIENT_RATE_LIMIT` | 20 requests/minute per client |

### 5.2 Better Auth core configuration

```ts
betterAuth({
  database: env.DB,
  baseURL: env.IDP_ISSUER,
  basePath: "/api/auth",
  appName: "Norm IdP",
  secret: env.BETTER_AUTH_SECRET,
  secrets: parseVersionedSecrets(env.BETTER_AUTH_SECRETS),
  trustedOrigins: [env.IDP_ISSUER],
  emailAndPassword: { enabled: false },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 0,
    disableSessionRefresh: true,
    freshAge: 60 * 5,
    cookieCache: { enabled: false },
  },
  advanced: {
    useSecureCookies: true,
    cookiePrefix: "norm-idp",
    database: {
      generateId: "uuid",
    },
    cookies: {
      session_token: {
        name: "__Host-norm-idp-session",
        attributes: {
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: "lax",
        },
      },
    },
    ipAddress: {
      ipAddressHeaders: ["cf-connecting-ip"],
    },
  },
  disabledPaths: ["/token"],
});
```

Cloudflare rate-limit middleware is authoritative, so Better Auth's
process-local rate-limit store is disabled. Authentication route validation
continues to use Better Auth's built-in schemas.

### 5.3 Better Auth plugin wiring

The following options are binding; code may extract helpers but may not change
the semantics:

```ts
plugins: [
  magicLink({
    disableSignUp: !config.allowPublicSignup,
    expiresIn: 600,
    storeToken: "hashed",
    sendMagicLink: async ({ email, url }) => mailer.sendMagicLink({ email, url }),
  }),

  passkey({
    rpID: config.rpId,
    rpName: "Norm IdP",
    origin: [config.appOrigin],
    registration: {
      requireSession: true,
    },
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "required",
    },
  }),

  jwt({
    disableSettingJwtHeader: true,
    jwks: {
      jwksPath: "/jwks",
      keyPairConfig: {
        alg: "ES256",
      },
      rotationInterval: 60 * 60 * 24 * 60,
      gracePeriod: 60 * 60 * 24 * 30,
      disablePrivateKeyEncryption: false,
    },
  }),

  oauthProvider({
    loginPage: "/sign-in",
    consentPage: "/consent",
    scopes: ["openid", "profile", "email"],
    requireOpenId: true,
    grantTypes: ["authorization_code"],
    codeExpiresIn: 5 * 60,
    accessTokenExpiresIn: 15 * 60,
    idTokenExpiresIn: 5 * 60,
    allowDynamicClientRegistration: false,
    allowUnauthenticatedClientRegistration: false,
    cachedTrustedClients: new Set([env.IDP_OIDC_CLIENT_ID]),
    storeClientSecret: "hashed",
    storeTokens: "hashed",
    advertisedMetadata: {
      scopes_supported: ["openid", "profile", "email"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
      ],
    },
    clientPrivileges: async () => false,
    resourcePrivileges: async () => false,
    customIdTokenClaims: activeUserClaims,
    customAccessTokenClaims: activeUserClaims,
    customUserInfoClaims: activeUserInfoClaims,
  }),
]
```

`activeUserClaims` and `activeUserInfoClaims` are application functions that
query the authoritative status, add only scope-gated `email`, `email_verified`,
and `name`, and throw the specified OIDC/token failure when inactive. They never
map Better Auth roles or package metadata into identity claims.

The JWT plugin's browser-facing `/token` route and `set-auth-jwt` header are
disabled to prevent a normal login JWT from sharing the OIDC signing-key
profile.

## 6. Identity and Session Flow

### 6.1 Provisioning

Users are inserted only by the operator seed script. Magic links never create
users.

The seed operation:

1. Normalizes email with lowercase + trimmed ASCII-compatible validation.
2. Reuses an existing `user.id` for that normalized email; IDs are never
   reassigned.
3. Creates a UUID subject when the email is new.
4. Stores `name`, `email`, `emailVerified=0`, `status=active`, `createdAt`,
   and `updatedAt`.
5. Returns the opaque subject only after a successful parameterized D1 query.

No password or credential account row is created.

### 6.2 Magic-link bootstrap

`POST /api/auth/sign-in/magic-link`

```json
{
  "email": "person@example.com",
  "callbackURL": "https://auth.customer.example/sign-in/resume?...",
  "errorCallbackURL": "https://auth.customer.example/error",
  "metadata": {
    "flow": "oidc"
  }
}
```

Success is always the same shape for known, unknown, and disabled emails:

```json
{
  "status": true
}
```

Plugin configuration:

- `disableSignUp: !config.allowPublicSignup` (per-tenant, fail-closed default)
- `config.enforceSameBrowser` (`ENFORCE_SAME_BROWSER`; default true)
- `expiresIn: 600`
- `storeToken: "hashed"`
- generated URL rewritten by the mailer to the `/sign-in/email` interstitial,
  with the token moved into the URL fragment and a browser `binding` added
  when same-browser enforcement is enabled
- default single-use token consumption
- no raw token in application logs

Unless `ENFORCE_SAME_BROWSER=false`, a successful send also sets the
`__Host-norm-magic-link` cookie: a random 32-byte nonce, HttpOnly, Secure,
SameSite=Strict, Path=/, and Max-Age=600 (the link lifetime). A browser that
already holds a valid nonce keeps it, so every link it requested stays usable.
The emailed `binding` is the SHA-256 of that nonce. The cookie is set for
known, unknown, and disabled emails alike.

The browser is not trusted to supply `callbackURL`, `newUserCallbackURL`, or
`errorCallbackURL`. The Hono request adapter:

1. requires the signed `oauth_query` carried from the validated authorize
   request;
2. verifies its signature and expiration with Better Auth's public OAuth-query
   helper;
3. replaces the callback fields with fixed IdP-origin URLs derived in server
   code;
4. forwards only the sanitized body to Better Auth.

Negative tests reject an absolute external callback, protocol-relative URL,
path-prefix confusion, fragment injection, and a modified signed query.

The delivered link opens the confirmation interstitial:

```text
GET /sign-in/email?callbackURL=...&errorCallbackURL=...&binding=...#token=...
```

When enforcement is enabled, the interstitial rejects a missing or malformed
`binding`; when disabled, the confirmation page contains no binding field.
The token is in the URL fragment, so browsers never send it to the IdP, a
proxy, or request logs. SendGrid click tracking is disabled so the link is not
rewritten through a tracking host. The interstitial script copies the fragment
token into a hidden form field and strips the fragment from the address bar.
The page requires JavaScript; without it the button stays disabled.

The link is consumed only when the user submits the same-origin form:

```text
POST /api/auth/magic-link/verify
Content-Type: application/x-www-form-urlencoded

token=...&callbackURL=...&errorCallbackURL=...&binding=...
```

The POST passes the same-origin CSRF check and accepts only a form-urlencoded
body of at most 16 KB. When enforcement is enabled, it requires the
`__Host-norm-magic-link` cookie whose SHA-256 equals the posted `binding`
(constant-time comparison); a missing or mismatched binding redirects to the
generic error page before the token is looked up. Only then does it forward a
sanitized internal request to Better Auth. `GET /api/auth/magic-link/verify`
never consumes a token; it redirects to the generic error page. A cross-site
navigation or link prefetch therefore cannot directly consume a link. In
same-browser mode, a cross-site page cannot request a link for the victim's
browser (CSRF) or set its `__Host-` cookie, so a link requested by someone
else cannot sign the victim in to that
person's account, even if the victim opens it and presses the button. A link
opened in a different browser, device, or in-app webview fails with the
generic error page; the user requests a new link there.

Email sends cross a provider-neutral `EmailTransport` boundary. SendGrid is
the first adapter; template rendering and queue validation do not import
provider payload shapes. The queue binding is `EMAIL_QUEUE` (the existing
physical queue name is retained), and each routed recipient has a stable
`deliveryKey`. The magic-link verifier accepts `accepted`, `deferred`, and
`delivered`; terminal bounce, drop, failure, and superseded states are not
accepted. Supersession queries are restricted to `kind='magic_link'`, so a
contact or administrative delivery for the same address cannot invalidate a
login link.

On verification:

- the unknown-user case ends at the generic error page;
- an unverified existing user is promoted to `emailVerified=true`;
- a session is created only after the active-user policy hook approves it;
- the browser is sent to `/sign-in/resume` with the original signed
  authorization query, unless the account already holds a passkey, in which
  case the server resumes the signed authorization directly and sends the
  browser back to the relying party without rendering the enrollment page.

### 6.3 Passkey enrollment

The resumed login page calls Better Auth's `listPasskeys` API. The server also
performs this check when an email link is verified, so an account that already
holds a passkey never sees the enrollment page. A failed lookup falls back to
the enrollment page, which repeats the check in the browser.

If no passkey exists:

1. render a short enrollment page;
2. call `POST /api/auth/passkey/add-passkey`;
3. require an active, recently authenticated session;
4. require user verification;
5. continue the OIDC flow after success or explicit user deferral.

Configuration:

- `registration.requireSession: true`
- `rpID: config.rpId`, derived from the configured issuer hostname
- `origin: [config.appOrigin]`, matching the configured issuer
- resident key: `preferred`
- user verification: `required`

The page may offer “Continue without a passkey.” That choice clears only the
current prompt and does not create a permanent exemption; the user is asked
again on a future authorization attempt.

### 6.4 Passkey sign-in

`POST /api/auth/sign-in/passkey`

The page starts conditional UI where supported and also exposes an explicit
“Use passkey” action. Passkey sign-in creates a new IdP session, and the OAuth
provider client resumes the original signed authorization request.

If the passkey ceremony fails, the page offers the magic-link fallback. It does
not reveal whether an email has an account.

### 6.5 Logout

`POST /api/auth/sign-out` revokes the Better Auth session and clears the
`__Host-norm-idp-session` cookie. A deprovision operation also deletes all
sessions for that user and all pending OIDC grants/tokens.

## 7. OIDC Client Registration

The production client is static. Dynamic client registration, anonymous client
registration, client-management UI, and public client creation are disabled.

```json
{
  "client_id": "TBD-CUSTOMER-OIDC-CLIENT",
  "client_name": "Lovable application",
  "application_type": "web",
  "redirect_uris": ["TBD-EXACT-RP-CALLBACK"],
  "token_endpoint_auth_method": "client_secret_basic",
  "scope": "openid profile email",
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "require_pkce": true,
  "skip_consent": true
}
```

The seed script:

1. Generates 32 random bytes and base64url-encodes the client secret.
2. Stores `SHA-256(secret)` as unpadded base64url in `oauthClient.clientSecret`,
   matching Better Auth 1.7.28's configured `"hashed"` storage.
3. Uses `parameterized` D1 REST API statements for every value.
4. Refuses to run in CI, non-interactive output, or an environment without an
   explicit target-environment confirmation. It outputs the plaintext secret
   exactly once only on a TTY.
5. Never writes the plaintext secret to a file, log, migration, ticket, or
   documentation.

If output is interrupted, the command cannot recover the prior secret. The
operator uses an explicit `--rotate-client-secret` command, which atomically
stores the replacement hash and invalidates the old secret. A successful
command requires the operator to acknowledge that the value was delivered to
the RP; the acknowledgement records only timestamp, client ID, and target
environment.

The `oauthClient` row is the client configuration source of truth. Adding a
second client is another seed configuration plus deployment, not a schema or
route redesign.

### 7.1 Client-secret Basic/post compatibility adapter

Better Auth registers one `token_endpoint_auth_method` per client. The IdP row
uses `client_secret_basic` as its canonical internal method.

To satisfy the external contract, a Hono middleware wraps only
`POST /api/auth/oauth2/token`:

- `client_secret_basic`: forwarded unchanged;
- `client_secret_post`: validated as a single `application/x-www-form-urlencoded`
  submission, transformed to a standards-compliant Basic header, and the
  `client_secret` field is removed before Better Auth receives the request;
- both methods at once: reject `400 invalid_request`;
- repeated credentials or a malformed Basic header: reject
  `400 invalid_request`;
- discovery advertises both methods explicitly;
- credentials are never logged or copied into analytics.

This is a transport adapter, not a fork of Better Auth client verification.
Better Auth still performs client lookup, constant-time secret verification,
grant checks, and issuance.

## 8. Database Contract

The Better Auth generated D1 migration is the schema source. D-3 must commit
the generated migration after reviewing it; runtime `/migrate` endpoints are
forbidden.

### 8.1 FR-8 reconciliation

| FR-8 concept | Actual table/field |
| --- | --- |
| `users.id` | Better Auth `user.id` UUID |
| `users.email` | Better Auth `user.email`, unique and normalized |
| `users.status` | IdP-owned `user.status` additional field: `active` or `disabled` |
| Password hash/salt | Absent by design |
| `clients` | `oauthClient` |
| `authorization_codes` | Hashed records in Better Auth `verification` table, with a type discriminator in the record value |
| `sessions` | Better Auth `session` |
| `key_metadata` | Better Auth `jwks` table; private key encrypted with the current auth secret |
| Access tokens | `oauthAccessToken`, storing only a SHA-256 hash |
| Refresh tokens | `oauthRefreshToken` rows for public-client `offline_access`; hashed and rotated |
| Passkeys | `passkey` plugin table |
| Verification cleanup | Expired `verification` rows deleted by cron |

### 8.2 Core user extension

```ts
user: {
  additionalFields: {
    status: {
      type: ["active", "disabled"],
      required: true,
      defaultValue: "active",
      input: false,
      returned: true,
    },
  },
}
```

The status is server-owned. Browser requests, provider profiles, and magic-link
metadata cannot change it.

### 8.3 Atomic identity policy enforcement

The following D1 migration triggers are mandatory. They are the linearization
boundary for disabled-user correctness; application-level checks are
defense-in-depth and are never treated as sufficient by themselves.

| Trigger | When | Condition | Failure |
| --- | --- | --- | --- |
| `session_requires_active_user` | Before `session` insert | Related `user.status` is not `active` | Abort insert |
| `passkey_requires_active_user` | Before `passkey` insert/update | Related `user.status` is not `active` | Abort write |
| `authorization_code_requires_active_user` | Before `verification` insert whose JSON value has `type=authorization_code` | Referenced user is missing/disabled | Abort code creation |
| `access_token_requires_active_user` | Before `oauthAccessToken` insert with `userId` | Related user is missing/disabled | Abort token issuance |
| `refresh_token_requires_active_user` | Before `oauthRefreshToken` insert | Related user is missing/disabled | Abort token issuance |

The triggers compare inside the same D1 statement/transaction as the credential
write. The deprovision operation runs as a D1 batch that disables the user and
deletes existing sessions/tokens. Therefore:

- a credential write committed before deprovision is deleted by that batch;
- a credential write attempted after deprovision hits the trigger and aborts;
- a write cannot read `active`, yield to deprovision, and then commit usable
  state.

Implementation tests must prove these outcomes directly at the D1 layer, not
only through request handlers.

The same policy helper resolves an active user in three places:

1. `databaseHooks.session.create.before` rejects session creation when
   `user.status !== "active"`;
2. Hono middleware on `/api/auth/oauth2/authorize` and
   `/api/auth/oauth2/continue` allows anonymous requests to start login but
   rejects an existing session whose user is disabled;
3. `customIdTokenClaims`, `customAccessTokenClaims`, and
   `customUserInfoClaims` recheck status before token/claim issuance. Token
   issuance throws `access_denied`; UserInfo throws `401 invalid_token`.

Generic public failures:

- login: `Unable to sign in. Check your email or try again.`
- disabled account: never reveal the status on an unauthenticated page;
- token issuance: OIDC-correct error plus a PII-free internal event.

The provider stores the authorization transaction as a hashed `verification`
record. The implementation must pin Better Auth 1.7.28 and prove that each
record binds the code digest to:

- client ID;
- exact redirect URI;
- subject/user ID;
- session ID;
- granted scopes;
- nonce;
- PKCE challenge and method;
- resource set, if any;
- `auth_time`.

Token exchange rejects a wrong client, redirect, scope, session, or verifier
before issuance.

### 8.4 Disable, reactivate, and erase

The operator deprovision script submits one D1 batch with parameterized
statements. Temporary deprovisioning is called `disable` and is the atomic
operator action:

1. update `user.status=disabled`;
2. delete all `session` rows for the user;
3. delete or revoke `oauthAccessToken` rows for the user;
4. delete `oauthRefreshToken` rows if any exist;
5. delete unexpired authorization-code `verification` rows for the user;
6. delete passkey rows only if the operator is permanently retiring the
   identity rather than temporarily disabling it.

The stable `user.id` remains reserved and is never reassigned. Email changes
cannot be self-service in Phase 1.

Reactivation:

1. is an explicit operator command;
2. sets `status=active`;
3. does not restore old sessions, passkeys, codes, or tokens;
4. requires a fresh magic-link authentication.

Permanent erasure is a separate `erase` command and is never implemented by
setting `status=disabled`:

1. delete authorization transactions, access/refresh tokens, consents,
   sessions, passkeys, and any user-linked records;
2. delete the user row;
3. retain only an `identity_tombstone` row containing the stable UUID and
   timestamps, with no email/name/credentials;
4. prevent reuse of the tombstoned UUID.

This separation preserves recoverability for a mistaken disable while defining
the privacy-removal path when data erasure is actually required.

The IdP cannot revoke a Supabase/Lovable session after Supabase has already
minted it. Phase 1 guarantee is that deprovision prevents new RP sessions and
new IdP tokens. The consuming application remains responsible for terminating
or shortening an already-issued RP session according to its own security
policy; this boundary is disclosed in the interface runbook and is not
described as global sign-out.

## 9. Endpoint Contract

Paths below include the configured Better Auth base path.

| Method | Path | Owner | Purpose |
| --- | --- | --- | --- |
| GET | `/.well-known/openid-configuration` | Hono + Better Auth helper | OIDC discovery |
| GET | `/api/auth/oauth2/authorize` | Better Auth | Validate RP request and start/resume OIDC |
| POST | `/api/auth/sign-in/magic-link` | Magic-link plugin | Send bootstrap/recovery link; when enabled, sets the `__Host-norm-magic-link` browser-binding cookie |
| POST | `/api/auth/magic-link/verify` | Hono adapter + magic-link plugin | Consume hashed single-use link from the same-origin interstitial form and create session; optionally require the requesting browser |
| POST | `/api/auth/passkey/add-passkey` | Passkey plugin | Enroll passkey in active session |
| POST | `/api/auth/sign-in/passkey` | Passkey plugin | Passwordless sign-in |
| POST | `/api/auth/oauth2/continue` | OAuth provider | Resume after passkey enrollment/deferral |
| POST | `/api/auth/oauth2/token` | Better Auth + Hono adapter | Redeem code |
| GET/POST | `/api/auth/oauth2/userinfo` | Better Auth | Scope-limited identity claims |
| GET | `/api/auth/jwks` | JWT plugin | Current + overlap public keys |
| POST | `/api/auth/sign-out` | Better Auth | Revoke session |
| GET | `/sign-in` | Hono | Unbranded email/passkey login page |
| GET | `/sign-in/email` | Hono | Magic-link confirmation interstitial; token stays in the URL fragment; optionally requires `binding` |
| GET | `/sign-in/resume` | Hono | Post-magic-link passkey enrollment/resume |
| GET | `/consent` | Hono | Required provider page; unused for trusted static client |
| GET | `/error` | Hono | Generic protocol-safe error page |
| GET | `/healthz` | Hono | Liveness |

### 9.1 Discovery

`GET /.well-known/openid-configuration`

Required shape:

```json
{
  "issuer": "https://auth.customer.example",
  "authorization_endpoint": "https://auth.customer.example/api/auth/oauth2/authorize",
  "token_endpoint": "https://auth.customer.example/api/auth/oauth2/token",
  "userinfo_endpoint": "https://auth.customer.example/api/auth/oauth2/userinfo",
  "jwks_uri": "https://auth.customer.example/api/auth/jwks",
  "response_types_supported": ["code"],
  "subject_types_supported": ["public"],
  "id_token_signing_alg_values_supported": ["ES256"],
  "scopes_supported": ["openid", "profile", "email"],
  "claims_supported": [
    "sub",
    "iss",
    "aud",
    "exp",
    "iat",
    "auth_time",
    "nonce",
    "name",
    "email",
    "email_verified"
  ],
  "token_endpoint_auth_methods_supported": [
    "client_secret_basic",
    "client_secret_post"
  ],
  "code_challenge_methods_supported": ["S256"]
}
```

The issuer and every advertised URL must use literal HTTPS. The discovery
response is public and cacheable for 60 seconds, then `stale-while-revalidate`.

### 9.2 Authorize request

```text
GET /api/auth/oauth2/authorize
  ?response_type=code
  &client_id=TBD-CUSTOMER-OIDC-CLIENT
  &redirect_uri=https%3A%2F%2FTBD-SUPABASE-CALLBACK
  &scope=openid%20profile%20email
  &state=<opaque-state>
  &nonce=<opaque-nonce>
  &code_challenge=<base64url-SHA256(verifier)>
  &code_challenge_method=S256
```

Rules:

- unknown client: local IdP error page, no RP redirect;
- wrong/unknown redirect: local IdP error page, no open redirect;
- only `response_type=code`;
- only `S256`;
- `openid` is required;
- exact redirect-string match, with no custom validator that broadens hosts;
- `state` is echoed;
- `nonce` is persisted with the authorization transaction and copied to the ID
  token.

After successful login:

```text
302 Location: <registered-redirect-uri>?code=...&state=...&iss=https%3A%2F%2Fauth.customer.example
```

### 9.3 Token request

HTTP Basic:

```http
POST /api/auth/oauth2/token
Authorization: Basic base64(form-urlencode(client_id):form-urlencode(client_secret))
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&
code=<code>&
redirect_uri=<exact redirect>&
code_verifier=<verifier>
```

Post:

```http
POST /api/auth/oauth2/token
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&
client_id=<id>&
client_secret=<secret>&
code=<code>&
redirect_uri=<exact redirect>&
code_verifier=<verifier>
```

Success:

```json
{
  "id_token": "<signed-jwt>",
  "access_token": "<opaque-random-token>",
  "token_type": "Bearer",
  "expires_in": 900,
  "scope": "openid profile email"
}
```

No `refresh_token` is returned.

Required `id_token` claims:

```json
{
  "iss": "https://auth.customer.example",
  "sub": "<stable-user-uuid>",
  "aud": "<client-id>",
  "exp": 1795390000,
  "iat": 1795389700,
  "auth_time": 1795389600,
  "nonce": "<request-nonce>",
  "email": "person@example.com",
  "email_verified": true,
  "name": "Person Name"
}
```

`kid` is required in the JWT protected header. Email/profile claims are added
only when the corresponding scope was granted.

### 9.4 UserInfo

```http
GET /api/auth/oauth2/userinfo
Authorization: Bearer <opaque-access-token>
```

Response for all three scopes:

```json
{
  "sub": "<stable-user-uuid>",
  "name": "Person Name",
  "email": "person@example.com",
  "email_verified": true
}
```

Invalid, expired, disabled, revoked, or unknown access tokens return `401` with
`invalid_token` and a Bearer challenge.

### 9.5 Health

`GET /healthz`

```json
{
  "status": "ok",
  "environment": "production",
  "version": "<build-version>"
}
```

The endpoint does not query secrets or expose provider/database details.

## 10. Signing Keys

### 10.1 Profile

- Algorithm: `ES256`
- Curve: P-256
- key data: Better Auth `jwks` D1 table
- private keys: encrypted with Better Auth's current secret
- public keys: returned from `/api/auth/jwks`
- protected header: `alg`, `kid`, `typ`

Why ES256:

1. Better Auth supports it directly.
2. Supabase's OIDC verifier uses the discovery document's advertised
   `id_token_signing_alg_values_supported` values through its `go-oidc`
   provider verifier.
3. It is smaller and faster than RSA in the Workers runtime.

If the scratch Supabase proof fails specifically on ES256, change the one
JWT-plugin option to RS256, regenerate keys, and rerun the complete gate. No
route or claims code changes are allowed in that fallback.

### 10.2 Rotation

- rotation interval: 60 days, stricter than the 90-day maximum;
- grace period: 30 days, stricter than the required 14-day minimum;
- a scheduled cron runs daily and obtains the JWKS through the Better Auth
  in-process API to ensure due rotation occurs even without traffic;
- the same cron deletes expired verification, session, access-token,
  refresh-token, client-assertion, and grace-expired key rows;
- JWKS publishes old and new public keys during overlap;
- new tokens always carry the new key's `kid`;
- old JWTs remain verifiable until their 5-minute lifetime plus the overlap.

`BETTER_AUTH_SECRET` rotation is separate from JWT key rotation. Use
`BETTER_AUTH_SECRETS` with the new version first and old values retained for
decryption during overlap. Do not retire an old version until a key-rewrap
verification reports that no D1 row depends on decryption with it. Retain old
values for at least one full JWT grace/rotation cycle unless all dependent rows
were explicitly re-encrypted.

The scheduled handler is idempotent. A failed scheduled run:

1. emits a PII-free `key_rotation_failed` or `cleanup_failed` error;
2. returns failure to the Workers scheduler;
3. triggers an operator alert through the existing uptime/observability path;
4. does not delete a key still within its configured grace period.

### 10.3 Recovery

Key-loss recovery:

1. Put a new, valid `BETTER_AUTH_SECRET` value into the Worker only if the old
   key was actually lost and encrypted private-key recovery is impossible.
2. Generate a new signing key.
3. Republish only usable public keys.
4. Force reauthentication; old access/ID tokens expire in 15/5 minutes.
5. Restore D1 before treating key loss as a clean rotation.

The normal rotation path must never require this procedure.

## 11. Security Controls

### 11.1 Input validation

Validate all external input before use:

| Boundary | Controls |
| --- | --- |
| Magic-link email | String, trim/lowercase, max 254 chars, valid email shape; never interpolate into SQL |
| RP authorize query | Better Auth schemas plus exact registered redirect/client/scope/PKCE checks |
| Token body | Form-only, bounded body, cardinality checks, supported grant and client methods |
| Passkey payloads | Better Auth + SimpleWebAuthn origin, RP ID, challenge, signature, counter, and user-verification checks |
| Operator scripts | Email/UUID/URI allowlists, HTTPS-only redirect, parameterized D1 API calls |
| Environment | Startup rejects invalid issuer/origins and production placeholders |

All D1 application access uses Better Auth's adapter. Operator D1 HTTP requests
use `{ sql, params }` and never concatenate email, client ID, or redirect input.

### 11.2 Cookies and CSRF

- session cookie: HttpOnly, Secure, SameSite=Lax, no `Domain`;
- name: `__Host-norm-idp-session`;
- fixed Path=/;
- passkey challenge is bound to a short-lived secure cookie;
- unless `ENFORCE_SAME_BROWSER=false`, a magic link is bound to the requesting
  browser by the HttpOnly, Secure, SameSite=Strict
  `__Host-norm-magic-link` nonce cookie (Max-Age=600);
- magic-link verification and OAuth continuation validate `Origin` and signed
  `oauth_query`;
- no cross-origin CORS configuration in production;
- Hono CSRF protects IdP-owned forms.

### 11.3 Security headers

Use Hono `secureHeaders` with:

- HSTS: `max-age=63072000; includeSubDomains` after domain validation;
- CSP: `default-src 'self'; form-action 'self'; frame-ancestors 'none';`
  `object-src 'none'; base-uri 'self'`;
- `X-Content-Type-Options: nosniff`;
- `Referrer-Policy: no-referrer`;
- `Permissions-Policy` denying camera/microphone/geolocation;
- `X-Frame-Options: DENY`;
- no `X-Powered-By`.

Token and UserInfo responses receive `Cache-Control: no-store`.

### 11.4 Logging

One structured JSON line per request:

- normalized route template/pathname, never a raw query string
- method
- outcome
- status
- latency
- environment
- canonical registered `client_id` where known; reject/unrecognized IDs are
  represented as `client_id="unrecognized"` rather than logging the supplied
  value
- `kid` for token signing
- stable subject UUID

Never log:

- email address
- password data (none exists)
- magic-link token or URL
- passkey assertion/attestation data
- authorization code
- access token
- ID token
- client secret
- cookie value
- PKCE verifier

If an upstream library emits raw request/error data, the Hono error/log layer
must sanitize or disable that output.

Logs are retained for 30 days. Access is restricted to the operator, and stable
subject UUIDs are treated as pseudonymous identifiers in the privacy/retention
policy. Magic-link URLs, credential bodies, and response bodies are excluded at
the logging boundary rather than redacted after capture.

### 11.5 Rate limiting

Hono checks Cloudflare Rate Limit bindings before Better Auth:

- login by IP and by SHA-256 digest of normalized email;
- passkey ceremonies by IP;
- token by IP and by client identifier digest;
- limits fail closed for mutation and token issuance;
- `429` responses include `Retry-After`;
- email and raw client data are not included in limit keys exposed to logs.

If a required Rate Limit binding is absent or throws, affected login and token
routes return `503` rather than fail open. Public metadata and `/healthz` do not
depend on rate-limit bindings.

### 11.6 Endpoint security matrix

| Endpoint | Cookie/session | CSRF/Fetched metadata | Rate-limit key | Failure policy |
| --- | --- | --- | --- | --- |
| Magic-link send | Optionally sets binding nonce cookie | Same-origin `Origin`; JSON content type | IP + normalized-email digest | `503` on rate-limit or required delivery configuration failure |
| Magic-link verify | Sets session; optionally requires binding cookie | Same-origin form POST; form content type; when enabled, SHA-256 of binding cookie equals link `binding`; signed same-origin callback URL | IP | GET never consumes a token; enabled-mode missing or mismatched binding goes to the generic error page; `503` if session policy cannot read D1 |
| Passkey options | Session for enrollment | Same-origin for enrollment | IP | `503` on binding failure |
| Passkey verify | Creates/uses session | Better Auth challenge + origin + RP ID | IP | Fail closed |
| OAuth authorize | Reads optional session | Same-origin browser navigation; signed `oauth_query` | IP | Unknown/invalid input stays at local error page |
| OAuth continue | Requires active session | Requires signed `oauth_query` | IP | Disabled session fails closed |
| Token | None | Explicit browser-origin CORS for public-client exchange | IP + registered client | `503` on binding failure |
| Revoke | Public-client token | Explicit browser-origin CORS; client ID required | IP | Invalid/unknown token remains protocol-generic |
| UserInfo | Bearer access token | GET/POST bearer endpoint; explicit browser-origin CORS | Dedicated IP limit | Invalid token -> 401 |
| End-session | Optional ID-token hint/session | OIDC logout state and exact registered redirect | Provider policy | Invalid redirect fails closed |
| Sign-out | Requires session | Same-origin POST | IP | No credential-bearing redirect |
| `/healthz` | None | None | None | 200 or 503, no details |

The login, continue, logout, and browser POST handlers reject cross-site
`Sec-Fetch-Site` values unless the request has a valid same-origin marker.
The server never trusts a supplied `Host`, forwarded host, or `X-Forwarded-For`
to construct the issuer.

## 12. OIDC Claims

| Scope | ID token | UserInfo |
| --- | --- | --- |
| `openid` | `sub`, protocol claims | `sub` |
| `profile` | `name` | `name` |
| `email` | `email`, `email_verified` | `email`, `email_verified` |

`sub` is the immutable Better Auth user UUID. Changing an email does not change
`sub`. Roles and tenant relations are not IdP claims in Phase 1.

The IdP does not promise pairwise subjects. Static client identifiers receive
the same public subject for one user.

## 13. Placeholder Policy

Accepted architecture inputs:

- each deployment has its own canonical issuer domain;
- authentication is seeded magic link + passkey, with no passwords.

Still unresolved:

- exact Supabase/Lovable redirect URI;
- exact OIDC client ID;
- mail sender/domain verification;
- first seeded user email.

Until supplied:

- code and schema may refer to environment-variable placeholders;
- all positive roundtrip tests use a local test client/redirect;
- production startup and production seed commands fail closed on placeholder
  values;
- the production scratch deploy may complete only after the real values are
  injected.

Changing the real redirect or client ID does not require a code release; it
requires rerunning the seed/client-update operator command and rerunning the
roundtrip.

## 14. Acceptance and FR-13 Harness

`scripts/oidc-roundtrip.ts` exits `0` only when all required checks pass and
non-zero otherwise.

### 14.1 Requirement traceability

| Requirement | D-2 section | Required test IDs |
| --- | --- | --- |
| FR-1 Discovery | §9.1, §11.3 | `discovery.shape`, `discovery.endpoints`, `discovery.https` |
| FR-2 `/authorize` | §§6, 9.2 | `authorize.unknown-client`, `authorize.redirect-exact`, `authorize.code-pkce` |
| FR-3 Login UI/sessions | §§6.2-6.5, 11.2 | `auth.magic-link`, `auth.passkey-enroll`, `auth.passkey-signin`, `auth.logout` |
| FR-4 `/token` | §§7.1, 9.3, 10 | `token.basic`, `token.post`, `token.claims`, `token.pkce`, `token.replay-race` |
| FR-5 JWKS/rotation | §10 | `key.headers`, `key.overlap-live-jwks`, `key.new-kid`, `key.retention` |
| FR-6 `/userinfo` | §9.4, §12 | `userinfo.scopes`, `userinfo.invalid`, `userinfo.disabled` |
| FR-7 Client registration | §7 | `client.static`, `client.secret-hash`, `client.redirect-list`, `client.second-config` |
| FR-8 Identity store | §8 | `schema.generated`, `schema.seed`, `schema.triggers`, `schema.cleanup` |
| FR-9 Subject validity | §§6.1, 8.3-8.4, 12 | `subject.stable`, `subject.email-change`, `status.session-race`, `status.token-race` |
| FR-10 Security baseline | §11 | `security.headers`, `security.csrf`, `security.cookies`, `security.logs`, `security.ratelimits` |
| FR-11 Errors/observability | §§8.3, 11.4, 9 | `errors.taxonomy`, `errors.no-enumeration`, `logs.safe`, `healthz` |
| FR-12 Configuration | §§5, 13 | `config.local`, `config.identical`, `config.placeholder-fail` |
| FR-13 Automated roundtrip | §14 | `roundtrip.local`, `roundtrip.supabase`, all named negatives |
| FR-14 Token exchange | §17 | `token-exchange.absent` |
| A-1 | FR-1 trace | `discovery.*` |
| A-2 | FR-13 | `roundtrip.supabase` is the binding gate |
| A-3 | Negative matrix | `negative.*` |
| A-4 | FR-4/FR-5 | `token.claims`, `key.headers` |
| A-5 | FR-5 | `key.overlap-live-jwks` |
| A-6 | FR-9 | `status.authorize`, `status.token-race` |
| A-7 | FR-9/FR-12 | `subject.stable`, `subject.email-change` |
| A-8 | FR-10/FR-11 | `logs.safe`, `healthz` |
| A-9 | FR-12/runbook | `clean-checkout.scratch-deploy` |

The test runner emits a JSON artifact mapping every ID above to `passed`,
`failed`, or `skipped-with-reason`. A binding review does not accept a hand
summary or an unstructured console log.

### 14.2 Positive roundtrip

Positive flow:

1. Fetch `/.well-known/openid-configuration`.
2. Assert every advertised endpoint resolves.
3. Generate state, nonce, verifier, and S256 challenge.
4. GET the advertised authorization endpoint.
5. Submit the test email to the magic-link endpoint.
6. Read the link from the development-only test mailbox.
7. Verify the magic link in an isolated browser context.
8. Register a virtual passkey and resume OIDC.
9. Capture the authorization code and state.
10. Exchange with `client_secret_post`.
11. Exchange a separate flow with HTTP Basic.
12. Verify the ID token against the advertised JWKS.
13. Assert `kid`, issuer, audience, nonce, `auth_time`, subject, profile, and
    email claims.
14. Call UserInfo and compare `sub`.
15. Sign out and assert the IdP session is revoked.

This local flow uses the package test mailbox, virtual passkey, and test client.
It proves implementation behavior without an external RP dependency.

The binding RP flow is separate and mandatory:

1. configure the scratch Supabase project with this IdP's issuer, real client
   ID, and real client secret;
2. use the exact callback shown by Supabase/Lovable;
3. navigate the real Supabase custom-provider authorization route in a private
   browser context;
4. complete magic link, passkey enrollment or sign-in, code exchange, Supabase
   ID-token/JWKS validation, and broker UserInfo lookup;
5. assert the resulting Supabase identity has the same stable subject;
6. repeat after key rotation and prove the live Supabase cache sees the new
   `kid` without deleting/re-registering the provider.

`roundtrip.local` is useful for iteration but does not satisfy A-2.
`roundtrip.supabase` is the release/blocking evidence.

### 14.3 Negative matrix

| Case | Required result |
| --- | --- |
| Wrong PKCE verifier | `400 invalid_grant` |
| Reused code | `400 invalid_grant`; no duplicate tokens |
| Expired code | `400 invalid_grant` |
| Wrong redirect at authorize | Local IdP error, no attacker redirect |
| Redirect differs only by slash/query | Rejected exactly |
| Wrong client secret | `400/401 invalid_client`; no 5xx |
| Unknown client | Local error at authorize, `invalid_client` at token |
| Unknown email | Same generic magic-link response as known email |
| Disabled user at authorize | No code and generic account failure |
| Disable after authorize, before token | `access_denied`/`invalid_user`, no token |
| Invalid/expired access token | `401 invalid_token` |
| Both Basic and post credentials | `400 invalid_request` |
| Malformed/repeated Basic credentials | `400 invalid_request` |
| Unsupported grant | `400 unsupported_grant_type` |
| Token without PKCE | `invalid_request` |
| Production startup with `TBD-*` issuer/client/redirect/mail values | Startup failure |
| Production seed with placeholder values | Non-zero exit before any D1 write |
| Missing or failing Rate Limit binding | `503` on login/token; no fail-open |
| `/healthz` | 200 with no auth/database secret detail |

Add separate continuation cases:

| Case | Required result |
| --- | --- |
| Returning user signs in with passkey | Authorization resumes without magic link |
| New user enrolls passkey after magic link | Authorization resumes with state/nonce intact |
| New user explicitly defers passkey | Authorization resumes; a later login prompts again |
| Passkey ceremony fails | Generic error plus magic-link fallback |
| Passkey enrollment races with disable | Enrollment insert trigger aborts and no code is issued |

Key rotation rehearsal:

1. Seed current ES256 key.
2. Issue and verify a token.
3. Force rotation.
4. Fetch the **current live JWKS endpoint** and assert it has old and new
   keys.
5. Verify the old token against that live JWKS result, not a saved key.
6. Assert a new token uses the new `kid`.
7. Remove expired overlap only after the configured retention.
8. Repeat one real Supabase authorization after rotation.

Subject stability:

1. Sign in twice and compare `sub`.
2. Change a test user's email through an operator script.
3. Sign in again and assert the same `sub` with the new email claim.

Logs:

1. run valid and invalid flows;
2. assert no raw email, token, secret, code, verifier, passkey payload, or
   magic-link URL appears;
3. assert one request summary line is emitted.

### 14.4 Concurrency and race tests

The suite must run deterministic concurrent requests:

1. create one authorization code;
2. start at least 16 token-redemption requests concurrently;
3. assert exactly one succeeds;
4. assert every loser gets `invalid_grant`;
5. assert at most one opaque access-token row exists; zero is acceptable if
   Better Auth's replay policy revokes the winner's grant after detecting a
   concurrent reuse;
6. assert no duplicate token response or usable token exists;
7. assert no ID-token replay with a different client/redirect/verifier succeeds.

Run the analogous D1 trigger race tests:

1. hold a valid magic-link/passkey ceremony before the session write;
2. disable the user concurrently;
3. race the session insert against the disable batch;
4. assert no usable session exists whichever statement commits first.

Repeat for authorization-code creation, code redemption/token insertion, and
passkey enrollment. These tests are accepted only if their result is independent
of statement scheduling.

The session suite also starts from an existing browser session, completes a
fresh magic-link login, and asserts that the newly issued session identifier
differs from the pre-login identifier.

### 14.5 Clean-checkout gate

Before D-3 can be declared complete, a clean worktree test proves:

1. `pnpm install --frozen-lockfile`;
2. package typecheck, lint, unit tests, and build;
3. fresh local D1 creation and migrations;
4. seed test user/client using parameterized scripts;
5. local FR-13 roundtrip;
6. generated migration has no undocumented delta.

The command transcript and structured test artifact are retained as release
evidence. A developer checkout with existing `.wrangler` state is not sufficient.

## 15. Verification and Release Gates

Package-local commands:

```plaintext
pnpm --filter @the-migus-group/norm-idp lint
pnpm --filter @the-migus-group/norm-idp test
pnpm --filter @the-migus-group/norm-idp test:integration
pnpm --filter @the-migus-group/norm-idp test:roundtrip
pnpm --filter @the-migus-group/norm-idp typecheck
pnpm --filter @the-migus-group/norm-idp build
```

Required pre-implementation proof spike:

- Hono + Better Auth boots under `nodejs_compat`;
- D1 migrations apply;
- one seeded user can complete magic-link verification;
- a passkey can register and sign in;
- discovery/JWKS resolve;
- client Basic and post normalization both work;
- a code exchange yields an ES256 ID token that verifies from JWKS;
- D1 triggers fail closed during concurrent disable/session/code/token/passkey
  races;
- disabled-user checks fail closed at session, continue, token, and UserInfo
  stages;
- local and post-rotation live-JWKS tests pass.

No production deployment occurs from this repository task. The owner performs
the production Cloudflare deploy.

## 16. Runbook Requirements

`packages/idp/RUNBOOK.md` must be completed in D-3 and include:

- clean-checkout install/build commands;
- local/staging/production D1 creation and migration;
- `.dev.vars` setup;
- secret bootstrap and versioned secret rotation;
- signing-key rotation and overlap rehearsal;
- client seed and secret delivery;
- user seed/deprovision/reactivation;
- exact Supabase registration order;
- key loss;
- D1 backup/restore;
- email-provider outage;
- rate-limit response;
- rollback;
- log fields and safe querying.

## 17. Out of Scope

- Passwords or password reset
- Self-service registration
- Email change UI
- Admin UI
- MFA other than passkey authentication
- SAML, LDAP, SCIM
- Dynamic client registration
- Token exchange
- Multiple IdP Worker deployments for Phase 1
- Lovable/Supabase shadow user mapping
- Roles/relations in the ID token

## 18. D-2 Review Gate

- [x] Hono/Better Auth/`nodejs_compat` exception is accepted.
- [x] `/api/auth/oauth2/*` discovery-advertised endpoint convention is accepted.
- [x] ES256 with RS256 fallback is accepted.
- [x] Seeded magic-link/passkey flow is accepted.
- [x] The 15-minute opaque access token/no-refresh-token model is accepted.
- [x] Better Auth schema mapping to FR-8 is accepted.
- [x] Basic/post boundary adapter is accepted.
- [x] Placeholder production fail-closed policy is accepted.
- [x] FR-13 and A-1 through A-9 plan is accepted.
- [ ] The FR/A traceability matrix and structured test artifact contract are
  accepted.
- [ ] Security review signs off the disabled-user and client-secret boundaries.
- [ ] Verification review signs off the D1/replay/key-rotation tests.

Implementation is authorized. Security and verification checklist items remain
release gates during D-3 rather than approval blockers for starting code.

## 19. Evidence References

- Hono Cloudflare Workers: <https://hono.dev/docs/getting-started/cloudflare-workers>
- Better Auth Cloudflare guide: <https://www.better-auth.com/docs/guides/cloudflare>
- Better Auth OAuth provider:
  <https://www.better-auth.com/docs/plugins/oauth-provider>
- Better Auth magic links:
  <https://www.better-auth.com/docs/plugins/magic-link>
- Better Auth passkeys:
  <https://www.better-auth.com/docs/plugins/passkey>
- Better Auth JWT and rotation:
  <https://www.better-auth.com/docs/plugins/jwt>
- Supabase custom OIDC:
  <https://supabase.com/docs/guides/auth/custom-oauth-providers>
- Supabase OIDC token verification source:
  <https://github.com/supabase/auth/blob/master/internal/api/provider/oidc.go>
- `go-oidc` discovery algorithm behavior:
  <https://github.com/coreos/go-oidc/blob/v3/oidc/verify.go>

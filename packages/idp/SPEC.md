# Norm IdP — Package Specification

> The cross-package browser, resource-server, same-origin forwarding, and
> deployment contract is maintained in
> [the application platform architecture](../../docs/application-platform-architecture.md).
> This file defines the identity package specifically.

This package is the standalone, deployable identity provider for Norm. It owns
its Worker, D1 database, Better Auth schema, signing keys, login pages, operator
scripts, and test harness. It does not import or modify CloudServers host auth.

## Architecture

- Cloudflare Worker with Hono and `nodejs_compat`
- Better Auth 1.7.28
- `@better-auth/oauth-provider`, `@better-auth/passkey`, and the JWT plugin
- Package-owned D1 database and migrations
- Vite browser bundle in `dist/browser`
- SendGrid for non-development magic links; guarded in-memory test mailbox for
  local development
- Cloudflare Rate Limit bindings and explicit CORS allowlists for browser OIDC
  and same-origin application routes

The Worker entry point is `src/worker.ts`. Better Auth owns protocol behavior
under `/api/auth`. Narrow Hono adapters preserve the external client-secret
methods, signed-query UI contract, PII-safe responses, and disabled-user
failure behavior without replacing provider internals.

## Identity Policy

Public registration is disabled. Operators seed normalized email identities in
`user`; magic links never create a user. Password authentication is disabled.

User status is stable and server-owned:

- `active`: may create a session, passkey, authorization code, access token, or
  refresh token
- `disabled`: all credential writes are rejected atomically

Application checks exist in session hooks, authorize/continue middleware, and
OIDC claim callbacks. D1 triggers are the linearization boundary:

- `session_requires_active_user`
- `passkey_requires_active_user*`
- `authorization_code_requires_active_user`
- `access_token_requires_active_user`
- `refresh_token_requires_active_user`

The stable Better Auth UUID is the public `sub` and survives email changes.
Disable and erase are distinct operator actions. Disable retains the identity
while deleting sessions and pending/issued IdP grants. Erase removes linked
identity data and inserts only a UUID tombstone.

## Authentication

### Magic link

`POST /api/auth/sign-in/magic-link` accepts a normalized email and a
server-verified signed OAuth query. It always returns `{ "status": true }` for
known, unknown, and disabled addresses. Better Auth uses:

- `disableSignUp: !config.allowPublicSignup` — public sign-up is per-tenant
  via `ALLOW_PUBLIC_SIGNUP` and fails closed (disabled) when unset or invalid
- `config.enforceSameBrowser` — requesting-browser binding is per-tenant via
  `ENFORCE_SAME_BROWSER`, enabled by default; invalid values fail closed
- ten-minute expiry
- hashed token storage
- atomic single use

The mail layer delivers links only to existing users by default. When a
tenant enables public sign-up, unknown addresses also receive links and the
first verification creates an active, email-verified identity with no
membership. Disabled identities never receive links. IP, per-email, and
rolling-hour email rate limits apply before delivery, and the scheduled cleanup
deletes expired magic-link verification rows.

Server-derived callback URLs replace all browser-supplied callback fields.

The delivered link opens the `/sign-in/email` confirmation page with the token
in the URL fragment, so the token never reaches the IdP, proxy, or request
logs, and SendGrid click tracking is disabled. The page needs JavaScript to
move the token into its form. The link is consumed only when the user presses
the button, which sends a same-origin `POST /api/auth/magic-link/verify`; a
GET request, cross-site navigation, or link prefetch never signs the browser
in. Unless `ENFORCE_SAME_BROWSER=false`, the send also sets a 10-minute
`__Host-norm-magic-link` nonce cookie, the link carries its SHA-256 binding,
and verification requires the matching cookie. In that mode, a link opened in
a different browser, device, or in-app webview shows the generic error page.
Explicit opt-out is available for a compatibility exception.

An authorize request may carry `intent=membership` (preserved inside the
signed `oauth_query`). When present, the sign-in page, the email-verification
interstitial, and the delivered email use membership-application copy
("Continue your application") instead of plain sign-in copy, so an applicant
can tell which flow a link belongs to. The value is a strict server-side
enum; browser-supplied free text never reaches the email content.

All outbound transactional email uses the same IdP queue consumer and provider
transport boundary. The consumer accepts typed magic-link, contact,
membership-application-pending, membership-application-decision, and
person-action confirmation jobs;
arbitrary HTML and recipient-specific provider payloads are never accepted from
the member API. Contact and pending-application messages use a conservative
administrative shell; magic-link and decision messages use tenant branding.
Both forms always include text and HTML.

### Passkeys

- Enrollment: `POST /api/auth/passkey/add-passkey`
- List: `GET /api/auth/passkey/list-user-passkeys`
- Sign-in: `POST /api/auth/sign-in/passkey`

Enrollment requires an active session. The RP ID is derived from the hostname
of `IDP_ISSUER`; resident keys are preferred, and user verification is
required. After an email-link sign-in, the resume page offers enrollment or
explicit temporary deferral only when the account has no passkey; an account
that already holds a passkey is sent directly back to the application without
the enrollment page being shown. A later authorization prompts again. Passkey
failure presents the generic error plus magic-link fallback.

## OIDC Contract

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/.well-known/openid-configuration` | Root OIDC discovery |
| GET | `/api/auth/oauth2/authorize` | Authorization code + S256 PKCE |
| POST | `/api/auth/oauth2/continue` | Resume signed authorization after login/enrollment |
| POST | `/api/auth/oauth2/token` | DPoP-bound JWT access token + ES256 ID token |
| GET/POST | `/api/auth/oauth2/userinfo` | Scope-limited subject claims |
| POST | `/api/auth/oauth2/revoke` | Access/refresh token revocation |
| GET/POST | `/api/auth/oauth2/end-session` | RP-initiated logout |
| GET | `/api/auth/jwks` | Current and overlap public keys |
| POST | `/api/auth/sign-out` | Revoke the IdP session |
| GET | `/sign-in` | Email/passkey page |
| GET | `/sign-in/resume` | Enrollment, deferral, and continuation |
| GET | `/consent` | Required provider page; static client skips consent |
| GET | `/error` | Generic local protocol error |
| GET | `/healthz` | Safe liveness response |

Discovery advertises the Better Auth `/api/auth/oauth2/*` endpoints, not
aliases. The issuer is the configured canonical `IDP_ISSUER`. `APP_ORIGIN` must
match it exactly so cookies, CSRF checks, WebAuthn, callbacks, and OIDC metadata
share one trust origin.

Introspection is neither advertised nor routed: the membership API verifies
resource JWTs locally. This is a code-only profile with GET authorization and
ES256 ID tokens; it does not claim general OpenID Provider certification.

Authorize accepts only:

- `response_type=code`
- `client_id` registered exactly
- exact registered `redirect_uri`
- `openid` plus supported `profile` and `email` scopes
- PKCE `S256`
- one exact `resource` matching the configured membership API origin
- a 43-character `dpop_jkt` matching the browser proof key

The static client row is authoritative. The Hono token adapter supports:

- `client_secret_basic`: strict parse, forwarded semantically unchanged
- `client_secret_post`: exact single form values converted to canonical Basic
  before Better Auth; body secret removed
- both methods, duplicates, malformed Basic, or unsupported content type:
  `400 invalid_request`

Better Auth remains responsible for client lookup, secret verification, code
binding, PKCE, and token issuance.

### Tokens and claims

- Access token: RFC 9068-style JWT, 15 minutes, audience-scoped to the configured
  resource, with ES256 and `cnf.jkt`
- ID token: signed JWT, 5 minutes, ES256, required `kid`
- Refresh token: issued to the public client when `offline_access` is granted
  (30-day default), rotated on use. A successor cannot outlive its predecessor.
  Existing grants keep their stored deadline; rotation no longer extends it.
- Session: 7 days, fixed, no refresh

Revoking an unknown or already revoked token with valid client identification
returns the same empty `200` as a successful revocation
([RFC 7009 §2.2](https://www.rfc-editor.org/rfc/rfc7009#section-2.2)).
Invalid client credentials, malformed requests, and attempts to revoke a live
self-contained access JWT are still errors.

RP-initiated logout terminates the matching IdP session. Without a usable
hint, a browser must confirm; only registered post-logout URIs receive state.
`offline_access` grants survive session termination, so clients ending offline
access must explicitly revoke the refresh token. Logout is not immediate
revocation of every locally verified JWT.

Session bearer values are SHA-256/base64url hashed by the public D1 adapter
wrapper before storage. The browser receives Better Auth's signed raw bearer;
adapter lookups hash it before querying D1, so no raw session token is stored.

Allowed claim set:

| Scope | ID token / UserInfo claims |
| --- | --- |
| `openid` | Stable `sub` plus protocol claims |
| `profile` | `name` |
| `email` | `email`, `email_verified` |

Roles and tenant relations are absent from ID tokens and UserInfo. Better Auth
adds a membership snapshot to the resource access token through its
`customAccessTokenClaims` hook after an HMAC-authenticated membership lookup.
A disabled user yields no new code, token, or UserInfo response. The membership
API rechecks live version, status, DPoP binding, and server session policy.

## Signing Keys

The JWT plugin stores encrypted private keys in D1. New P-256 keys use ES256.
Rotation is 60 days with a 30-day overlap. The scheduled handler signs an
internal maintenance payload to force due rotation, publishes current and
overlap keys through JWKS, and deletes only grace-expired keys. ID tokens use the
latest unexpired `kid`.

Private-key encryption uses `BETTER_AUTH_SECRET` or the ordered
`BETTER_AUTH_SECRETS` version list. JWKS key rotation and auth-secret version
rotation are separate operations.

## Security

- HSTS, CSP, frame denial, referrer, permissions, and MIME headers
- Hono CSRF for browser mutation routes
- explicit CORS allowlists for discovery, JWKS, token/revocation, and composed
  application routes; no wildcard origin
- HttpOnly, Secure, SameSite=Lax `__Host-norm-idp-session`
- when same-browser enforcement is enabled, HttpOnly, Secure,
  SameSite=Strict `__Host-norm-magic-link` binding nonce (10 minutes)
- rate-limited magic-link IP/email, passkey IP, and token IP/client; required
  bindings fail closed with `503`
- the IdP-owned D1 cooldown allows one send per 60 seconds for each normalized
  email digest;
- the sign-in browser disables resubmission and shows a visible 60-second
  resend countdown after sending or receiving a 429;
- SendGrid delivery events are verified over raw signed payload bytes and stored
  as non-PII delivery state keyed by opaque delivery IDs;
- staging and production transactional sends are queued through the semantic
  `EMAIL_QUEUE` binding; the queue consumer owns retries and delivery state
  while browser responses remain generic;
- accepting a newer magic link supersedes older unconsumed magic-link
  verification identifiers for the same normalized email;
- `accepted`, `deferred`, and `delivered` are all valid unconsumed
  magic-link provider states; a normal provider `delivered` event never
  invalidates the link;
- each routed notification recipient has an opaque delivery row and a stable
  deduplication key so member-API outbox retries cannot create duplicate sends;
- transactional SendGrid payloads bypass provider suppression-list rejection;
  Norm's digest-only suppression table remains the authoritative local guard;
- bounced, dropped, and spam-reported addresses are recorded as digest-only
  suppressions and excluded from future delivery;
- the Cloudflare email binding is 5/minute because Workers Rate Limit
  `simple.period` only accepts 10 or 60 seconds. A parameterized D1 digest
  event ledger adds the binding-required 5/rolling-hour ceiling and fails closed.
- token requests and protected-resource requests require DPoP
- DPoP proofs bind the token, HTTP method, normalized URL, access-token hash,
  ES256 JWK thumbprint, age, and one-time `jti`
- `Cache-Control: no-store` on token and UserInfo responses
- one structured JSON request summary
- Better Auth diagnostics disabled; public responses omit internal detail
- email, token, secret, code, verifier, passkey payload, URL, and cookie values
  are excluded from logging

Staging and production configuration fail closed when the issuer uses a
reserved `.invalid` domain, or when `IDP_OIDC_CLIENT_ID` or `IDP_REDIRECT_URI`
remains a `TBD-*` placeholder.

## Database Compatibility Notes

The migration follows Better Auth 1.7.28's generated core, JWT, OAuth,
magic-link, and passkey model. A framework compatibility conflict is present:
Better Auth's runtime schema validator requires nullable `account.password`
even when `emailAndPassword` is disabled. The column exists only to satisfy the
validated COTS schema. Separate insert/update triggers reject every non-NULL
password write, so no password verifier can be stored and no password endpoint
is enabled.

Two narrow public adapters compensate for Better Auth 1.7.28's route behavior:

1. Better Auth sends the signed login query as the login URL's raw query, not a
   literal `oauth_query` parameter. Hono wraps it as `oauth_query` for the
   accepted UI contract.
2. Better Auth's `/oauth2/continue` endpoint is defined for signup/account/post-
   login pages. Hono resumes a completed login by replaying the signed query
   through the public authorize endpoint and returning Better Auth's resulting
   redirect as JSON.

Neither adapter patches or forks provider internals.

The D1 adapter hashes session bearers and caps a replacement refresh row at
the presented grant's stored expiry. For hinted logout it gives the provider
a request-local deletion reference for the session it looked up by ID. This
preserves Better Auth's deletion hooks without treating a stored digest as a
bearer. None of these adaptations modify provider internals.

Cloudflare rate-limit binding configuration is another platform compatibility
deviation: Wrangler rejects a 3600-second simple period. The binding remains
authoritative at 5/minute and an IdP-owned atomic D1 ledger enforces
5 sends in any rolling 60-minute window.

## Verification

Package tests cover:

- configuration and production placeholders
- generated-schema-shaped D1 model and disabled-user triggers
- token Basic/post adapter cardinality and malformed input
- active-user policy and OIDC claims
- exact redirect and unknown client behavior
- magic-link no-enumeration behavior
- DPoP-bound JWT access/ID token/UserInfo roundtrip
- wrong PKCE, serial replay, and 16-request replay race
- authorization errors, client/code binding and DPoP proof binding and replay
- refresh rotation, reuse invalidation, absolute expiry and disabled-user rejection
- RFC 7009 revocation, confirmed and hinted logout, and signed back-channel delivery
- fail-closed rate limits
- ES256 headers, JWKS overlap, 60-day rotation policy, and key selection
- PII/token-safe logs and response headers

These regressions cover the authorization-server and resource-server controls
in [OWASP ASVS V10](https://github.com/OWASP/ASVS/tree/v5.0.0/5.0/en),
[RFC 9700 §4.14](https://www.rfc-editor.org/rfc/rfc9700#section-4.14),
and [RFC 9449](https://www.rfc-editor.org/rfc/rfc9449). They are not a run of
the [OpenID Foundation conformance suite](https://openid.net/certification/testing/).

`scripts/oidc-roundtrip.ts` is the Playwright-capable FR-13 local harness. It
uses the development mailbox and a Chromium virtual passkey, performs magic-link
enrollment and passkey-first sign-in, exchanges both client-secret methods, and
emits a structured check artifact. The external Supabase/Lovable roundtrip is
still a release gate and is not performed by this implementation task.

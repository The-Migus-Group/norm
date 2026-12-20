# Norm application platform architecture

Norm is a tenant-isolated identity and application platform for browser
applications deployed on Cloudflare. It combines:

1. a passwordless OpenID Connect authorization server;
2. a separate application resource server for tenant membership and account
   data;
3. a reviewed browser SDK that performs an OIDC public-client exchange and
   calls the resource server with a DPoP-bound OIDC resource JWT.

Each tenant and environment has independent Workers, D1 databases, domains,
keys, secrets, rate-limit namespaces, OIDC clients, and deployment evidence.
Norm does not route multiple tenants through one shared-host application or one
shared customer identity database.

## Architecture

```text
Browser application
  |  OAuth authorization code + PKCE S256
  v
Norm identity Worker -------------------- Identity D1
  |  DPoP-bound identity access and refresh tokens
  |
  +-- same-origin /v1/* forwarding
  |     original authenticated request
  |               |
  |               v
  +-------- Membership Worker -------- Application D1
                  ^  local JWKS verification
                  |  DPoP OIDC resource JWT
Browser application
```

The same three logical boundaries also support a dedicated API hostname. In
that topology the browser calls the membership Worker directly. The membership
Worker locally verifies the resource-scoped OIDC JWT and does not call UserInfo
on ordinary protected requests. Membership snapshot claims are populated by
Better Auth at token issuance, while application state remains authoritative in
the membership D1 database.

The identity plane and application plane intentionally remain separate even
when both are composed behind one hostname. A Cloudflare service binding
changes the transport route, not data ownership or authorization authority.

## Components and responsibilities

### Identity plane: `@the-migus-group/norm-idp`

The identity Worker owns:

- passwordless authentication with magic links and passkeys;
- Better Auth server sessions;
- OIDC authorization, consent, token, revocation, UserInfo, and end-session
  endpoints;
- DPoP-bound JWT access tokens and rotating refresh tokens;
- ES256 signing keys and JWKS publication;
- active/disabled user policy;
- configured issuer, web origins, redirect URIs, passkey RP ID, and mail
  delivery;
- IdP-specific D1 data and scheduled token/key cleanup.

The browser cannot access identity D1. There is no password flow. Magic-link
sign-up for new email addresses is per-tenant and disabled by default; when a
tenant enables it (`ALLOW_PUBLIC_SIGNUP`), any email that verifies a magic
link creates an active, email-verified identity with no membership. Rate
limits and the scheduled verification cleanup bound that surface. Magic links
are bound to the requesting browser by default; a tenant must explicitly set
`ENFORCE_SAME_BROWSER=false` to opt out.

### Application plane: `@the-migus-group/norm-api`

The membership Worker owns:

- membership applications and approvals;
- active, pending, expired, and disabled membership states;
- tenant-scoped people, verified emails, external identifiers, and audited
  person merges;
- generic person-to-entity relations for subscribers, attendees, donors,
  sponsors, and integration-defined lifecycles;
- Stripe event ingestion and person/payment reconciliation;
- member, delegate-admin, and tenant-admin roles;
- profile and communication preferences;
- member directory listing consent, which is opt-in and set only by the member;
- privacy preference signals, which the member records on their own account and
  which are stored and returned but not yet acted on;
- a data export of the data the membership API holds about a member;
- deletion requests;
- browser session-policy values;
- administrative audit records.
- DPoP replay reservations and server-owned application sessions;
- SCIM 2.0 user and role-group provisioning;
- membership snapshot claims in the resource access token;

The application Worker is the authorization authority for application data.
Being authenticated is not sufficient for member or admin access:

- a protected request first receives a verified OIDC identity;
- the Worker looks up the matching `(issuer, subject)` membership in its D1;
- membership status and role requirements are applied by route.

The application Worker has no identity signing keys, Better Auth secrets, or
identity D1 binding.

Membership is an authorization relation, not the canonical customer or contact
record. A person can progress from unverified contact to verified email, IdP
identity, membership, and later non-member without losing newsletter, event,
donor, sponsor, or payment relations. See
[People and relationships](./people-and-relationships.md) for the lifecycle and
integration model.

### Browser client: `@the-migus-group/norm-sdk`

The SDK owns:

- authorization-code + PKCE `S256` login;
- state, nonce, and transient authorization-record validation;
- ID-token signature and claim validation;
- DPoP proof generation and resource-token attachment;
- refresh-token rotation deduplication;
- browser idle and maximum lifetime enforcement;
- token revocation and OIDC end-session navigation;
- typed JSON calls to the membership Worker.

The application never receives a D1 binding, Cloudflare API token, OIDC client
secret, identity secret, signing key, or privileged mail credential.

## Deployment topologies

### Dedicated API origin

```text
app.<tenant>.<zone>     -> browser application
login.<tenant>.<zone>   -> Norm identity Worker
api.<tenant>.<zone>     -> Norm membership Worker
```

The browser sends the same DPoP-bound OIDC resource token to the API origin.
The API Worker verifies the JWT locally and evaluates the current local
membership row and version. CORS is restricted to explicitly configured
application origins.

This topology keeps the public network boundary between identity and
application data explicit. It is the preferred production model when a
separate hostname is operationally acceptable.

### Shared origin with a service binding

```text
login.<tenant>.<zone>/api/auth/* -> Norm identity Worker
login.<tenant>.<zone>/v1/*       -> identity Worker
                                  -> service binding
                                  -> membership Worker
```

The identity Worker forwards the original request, retaining the DPoP method
and URL binding. The membership Worker verifies the OIDC resource JWT itself;
transport topology does not add trust.

The shared `INTERNAL_IDENTITY_SECRET` is used only for the membership Worker's
timestamped, body-bound identity lifecycle calls for admin and SCIM operations.
It is not an authentication assertion for browser application requests.

## End-to-end identity flow

1. The SDK creates random `state`, PKCE verifier, OIDC nonce, and an ES256 DPoP
   proof key.
2. Only the transient authorization record is mirrored to local storage for
   callback resilience. It expires after ten minutes and is not a session
   credential.
3. The browser is sent to the OIDC authorization endpoint with one resource
   audience and the DPoP JWK thumbprint.
4. The identity Worker authenticates the seeded user with magic link or
   passkey, applies active-user policy, and issues an authorization code.
5. The SDK exchanges the code with the code verifier and a token-endpoint DPoP
   proof.
6. The SDK verifies the returned ES256 ID token using the current JWKS:
   issuer, audience, subject, issued-at time, expiration, signature, and nonce.
7. Access and refresh tokens are stored in `sessionStorage`. Application code
   does not persist them to telemetry or ordinary local storage.
8. Better Auth issues a resource access JWT containing a membership snapshot.
9. Protected API calls attach `Authorization: DPoP <resource JWT>` plus a fresh
   proof. The resource server validates signature, audience, DPoP, membership
   version, server idle/max lifetime, current status, and route roles.

The OIDC client is public. PKCE is mandatory and no client secret is included
in browser source.

## Session and logout ownership

There are five distinct lifetimes:

| Control | Default | Authority |
| --- | ---: | --- |
| Better Auth server session | 7 days | IdP deployment configuration |
| OIDC access token | 15 minutes | IdP deployment configuration |
| OIDC refresh token | 30 days | IdP deployment configuration |
| Browser idle lifetime | 12 hours | membership application policy |
| Browser maximum lifetime | 7 days | membership application policy |

The IdP is authoritative for access-token and refresh-token lifetimes. The
membership API's public session policy reports those deployed values and may
store browser idle/max values. A tenant administrator cannot change IdP token
lifetimes through a runtime API; doing so returns a conflict and requires a
normal reviewed deployment cutover.

Logout performs all applicable operations:

1. clear browser token state;
2. revoke the current membership session plus the OIDC refresh grant;
3. navigate to the OIDC end-session endpoint;
4. optionally return to an exact registered post-logout redirect URI.

`POST /v1/account/logout` revokes the server-owned membership session. Full SDK
logout also revokes the OIDC tokens and invokes the identity end-session flow.

## Authorization model

### Membership states

- `pending`: authenticated identity without active application access;
- `active`: application member;
- `expired`: membership term ended;
- `disabled`: explicitly blocked membership.

Only an active membership can pass active-member or administrative role
checks. A disabled membership cannot be reactivated by approving a membership
application; reactivation is an explicit administrative operation.

### Roles

- `member`: base application membership;
- `delegate_admin`: may review applications and manage ordinary members;
- `tenant_admin`: may manage delegate/tenant roles and browser session policy.

A delegate cannot change a tenant admin or another delegate. The system
refuses to remove or disable the last active human tenant admin through the admin
API or SCIM, and checks this before the IdP identity changes.

A delegate also cannot:

- set a SCIM external ID when creating an identity;
- update an existing IdP user that has no membership record by creating an
  identity with its email; the IdP refuses this with `409 identity_conflict`;
- see external IDs in identity responses or audit records;
- change, inspect sessions for, or revoke passkeys of an identity that has no
  membership record;
- delete a member, which is a tenant-admin-only and permanent operation.

The IdP never moves an email or external ID from one identity to another; such
a request returns `409 identity_conflict`. A membership application uses the
email claim from the verified IdP token and is rejected without one.

Deleting a member through the admin API removes the membership, its profile,
and its applications, revokes the member's application sessions, and then
erases the identity through the IdP's signed internal erase endpoint. The
membership-side deletion and its audit record commit as one atomic batch before
the identity is erased, so an erase never happens without an audit trail. The
last active human tenant administrator cannot be deleted. Shared mailbox or
team-alias administrators remain valid break-glass admins after normal email
ownership verification, but never replace the human-admin invariant.

### Administrative transitions

Membership application review is transition-limited:

- only `pending` applications may be reviewed;
- approval and the membership upsert are coupled by a D1 trigger;
- a review version prevents duplicate or raced transitions;
- disabled memberships are not silently reactivated;
- administrative changes write tenant audit records.
- a pending application writes an email outbox event atomically with the
  application; active human tenant and delegate administrators are notified;
- approval and rejection write an outbox event atomically with the decision;
  the applicant receives a branded decision message.

An administrator may correct the details of a `pending` application. The
application's email is the applicant's verified sign-in identity and is not
editable. An edit and a review decision share the same review version, so an
edit that raced a decision is rejected instead of overwriting a reviewed
application.

## Data boundaries

### Identity D1

Identity D1 contains users, sessions, passkeys, OIDC clients/resources,
authorization codes, refresh-token state, signing keys, verification records,
SCIM external IDs, operator records, and rate-limit counters. Resource access
tokens are self-contained JWTs and are not stored.

### Application D1

Application D1 contains memberships, applications, profiles, communication
preferences, deletion-request state, browser policy, administrative audit
records, application sessions, DPoP replay reservations, SCIM mappings, membership
versions, and a durable email outbox. Membership rows use `(issuer, subject)` as the stable
identity link and carry only the identity projection needed for membership
operations. Member profiles contain tenant-specific preferences, including an
optional preferred name and generic affiliations, but do not duplicate the
identity email or identity display name. Raw identity credentials never enter
application D1.

SQL writes use prepared D1 statements and bound parameters. User-controlled
field names are never interpolated into SQL. The only dynamic update-fragment
assembly uses a closed set of schema-defined application fields: the membership
columns chosen by an administrative member update, and the profile columns
chosen by an administrative profile correction, each drawn from a fixed list.

### Browser storage

- transient PKCE authorization state: per-state record in `sessionStorage`,
  with a short-lived `localStorage` resilience copy;
- DPoP OIDC access/refresh tokens: `sessionStorage`;
- non-extractable DPoP private key: IndexedDB;
- no application authorization decision is trusted from browser state.

Browser tokens remain credentials. A consuming frontend must enforce a strict
content security policy, avoid unreviewed script injection, keep privileged
data off the browser, and never place token values in logs or analytics.

## Request validation and failure policy

The Workers fail closed for:

- missing or invalid canonical origin configuration;
- missing required rate-limit bindings;
- missing internal identity, membership signing, or SCIM secrets;
- absent or wrong OIDC audience;
- invalid/expired HMAC lifecycle requests;
- invalid JWT algorithms, audience, issuer, DPoP proof, replay, or confirmation;
- missing or revoked server application sessions (an idle/max-expired
  application session restarts only while the IdP session and DPoP proof
  remain valid);
- inactive or missing membership;
- malformed, oversized, or wrong-content-type JSON;
- non-canonical or disallowed CORS origins;
- invalid redirect, callback, issuer, or token-state data.

All membership API routes return `Cache-Control: no-store`. Identity token,
UserInfo, and session endpoints also prevent caching. Client and server error
bodies are generic; diagnostic fields are written only through allowlisted
structured logging.

Rate limiting is split by purpose:

- magic-link initiation and verification;
- passkey and authorization requests;
- OIDC token endpoint exchange and revocation;
- UserInfo/token validation;
- membership application submission;
- contact form submission, with a dedicated five-per-minute binding;
- general authenticated membership API traffic.

Membership API traffic is keyed by verified subject after authentication where
possible, and by a hashed IP before authentication. This avoids sharing the
low-volume OIDC token-endpoint bucket with normal API traffic.

## Tenant and environment isolation

Each staging or production environment defines:

- a Cloudflare account and zone;
- a dedicated identity Worker and D1;
- a dedicated membership Worker and D1 when the application API is enabled;
- one canonical HTTPS issuer;
- exact OIDC redirect and logout redirect URIs;
- allowed browser application origins;
- one public browser client and one configured relying-party client;
- independent rate-limit namespaces;
- independent mail configuration and secrets;
- an independent Turnstile secret and exact frontend hostname policy for
  contact and audience submission;
- deployment-owned evidence and an approval boundary appropriate to the
  operator.

Staging and production do not share secrets, users, signing keys, cookies,
rate-limit state, D1 databases, or domain policy. Deployment-owned configuration
is the source of truth: the public self-host renderer uses
`.norm-self-host/deployment.json`, while managed tenants may derive the same
runtime values through a private manifest. Customer-specific account IDs and
secrets are kept outside Norm's tracked runtime source.

## Frontend boundary

The frontend owns layout, content, route composition, and progressive UX. It
must obtain user, membership, and role state from `@the-migus-group/norm-sdk`, not from
query-string fixtures, email heuristics, or frontend role flags.

Recommended UI states are:

- anonymous;
- authenticated without membership;
- authenticated with pending, expired, or disabled membership;
- active member;
- delegate or tenant administrator.

The SDK may make route guards convenient, but every protected operation is
independently authorized by the membership Worker.

## Rationale and trade-offs

The public browser-client model keeps authentication and application APIs
independent of a frontend vendor and avoids introducing a confidential
session broker solely to hide an OIDC exchange. Browser token material remains
available to JavaScript, so the platform uses PKCE, DPoP proof-of-possession,
strict OIDC verification, short access lifetimes, refresh-token rotation,
server-owned session limits, revocation, service separation, and required
frontend script-security controls.

Locally verified JWT access tokens decouple normal resource requests from IdP
availability. Better Auth emits the membership snapshot only after checking an
active identity. Membership status and role-version changes are checked on
every protected application request. OIDC and application identity lifetimes
remain intentionally short because JWTs are self-contained.

## Operational requirements

Before an environment is release-ready:

- apply identity and membership migrations;
- set a SCIM bearer secret outside tracked source;
- set the same internal identity secret on both Workers for lifecycle and SCIM
  forwarding;
- seed public clients so exact logout redirect origins and end-session support
  are enabled;
- verify real OIDC callback and ID-token flows;
- verify disabled-user, membership, role, CORS, rate-limit, and logout tests;
- confirm WAF, DNS, mail, backup, rollback, and incident procedures;
- run `pnpm verify` from the repository root.

Production migrations, secret rotation, DNS/WAF changes, and deployments remain
operator-confirmed operations.

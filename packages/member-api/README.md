# Norm membership and relationship API

This Cloudflare Worker owns tenant application membership state in an isolated
D1 database. It is separate from the Norm IdP identity database.

## Routes

| Route | Authentication | Behavior |
| --- | --- | --- |
| `GET /healthz` | None | deployment health |
| `GET /v1/membership/me` | DPoP OIDC resource token | current active membership or pending application |
| `POST /v1/membership/applications` | DPoP OIDC access token | create/update a pending application |
| `POST /v1/newsletter/subscriptions` | Public + Turnstile | create a pending newsletter relation and send email confirmation |
| `POST /v1/newsletter/subscriptions/unsubscribe` | Public + Turnstile | send a signed unsubscribe confirmation without revealing list state |
| `GET /v1/newsletter/subscriptions/me/:listId` | Authenticated identity | read the caller's state for one list |
| `POST /v1/newsletter/subscriptions/me/:listId` | Authenticated identity | request or reuse a pending relationship and issue a private confirmation |
| `POST /v1/newsletter/subscriptions/me/:listId/confirmation` | Authenticated identity | resend a pending confirmation, subject to idempotency throttling |
| `DELETE /v1/newsletter/subscriptions/me/:listId` | Authenticated identity | withdraw from one list and cancel pending confirmation actions |
| `GET /v1/communications/lists` | Authenticated identity | list published communication entities and their configured relation types |
| `GET/POST/DELETE /v1/communications/me/:collection/:id` | Authenticated identity | read, request, or withdraw one configured communication list |
| `POST /v1/communications/me/:collection/:id/confirmation` | Authenticated identity | resend a pending list confirmation |
| `POST /v1/events/:eventId/registrations` | Public + Turnstile | create a pending event-attendee relation and send email confirmation |
| `POST /v1/engagement/actions/confirm` | Public signed action | verify an email and confirm its relation |
| `POST /v1/engagement/actions/preview` | Public signed action | safely preview the choices in a confirmation action |
| `GET /v1/people/me` | Authenticated DPoP OIDC token | the caller's person, relations, membership history, and payments |
| `GET /v1/session-policy` | Public | current browser/server session limits |
| `GET /v1/account/me` | DPoP OIDC resource token | account profile and deletion state |
| `PATCH /v1/account/me` | DPoP OIDC resource token | update profile and privacy signals; communication flags are read-only |
| `GET /v1/account/me/export` | DPoP OIDC resource token | the caller's own data held by this API |
| `POST /v1/account/me/deletion-request` | DPoP OIDC resource token | request deletion/eradication review |
| `POST /v1/account/logout` | DPoP OIDC resource token | revoke the current application session |
| `GET /v1/members` | Active member DPoP OIDC resource token | cursor-paginated member directory of members who consented to be listed, without email or administrative fields; includes filtered `totalCount` |
| `GET /v1/members/facets?field=country` | Active member DPoP OIDC resource token | distinct consented directory countries and their member counts |
| `GET /v1/admin/members` | Delegate/tenant admin | cursor-paginated membership list with filtered `totalCount` |
| `GET /v1/admin/members/summary` | Delegate/tenant admin | total membership counts by status |
| `POST /v1/admin/identities` | Delegate/tenant admin | create an identity and membership |
| `PATCH /v1/admin/identities/:subject` | Delegate/tenant admin | update or disable an identity |
| `GET/DELETE /v1/admin/identities/:subject/sessions` | Delegate/tenant admin | inspect or revoke identity sessions |
| `GET /v1/admin/identities/:subject/passkeys` | Delegate/tenant admin | inspect passkeys |
| `DELETE /v1/admin/identities/:subject/passkeys/:id` | Delegate/tenant admin | revoke a passkey |
| `PATCH /v1/admin/members/:subject` | Delegate/tenant admin | update status, roles, display name, or profile fields |
| `DELETE /v1/admin/members/:subject` | Tenant admin | delete membership authorization and erase its identity while retaining unrelated person relations |
| `GET /v1/admin/applications` | Delegate/tenant admin | list applications |
| `PATCH /v1/admin/applications/:id` | Delegate/tenant admin | correct a pending application's details |
| `POST /v1/admin/evidence-imports` | Delegate admin for 0.17 imports; tenant admin for prepared imports | import compatibility or prepared provider evidence as candidates, suppressions, or review proposals |
| `POST /v1/admin/communication-evidence-imports` | Tenant admin | import list-scoped provider-neutral communication evidence |
| `GET /v1/admin/evidence-imports` | Delegate/tenant admin | list evidence import batches and counts |
| `GET /v1/admin/evidence-imports/:id` | Delegate/tenant admin | read evidence-import job status |
| `GET /v1/admin/communications/candidates` | Delegate/tenant admin | list evidence-backed reconfirmation candidates |
| `GET /v1/admin/communications/suppressions` | Delegate/tenant admin | list authoritative communication suppressions |
| `GET /v1/admin/communications/summary` | Delegate/tenant admin | read list, overlap, identity, email, evidence, and export summaries |
| `GET /v1/admin/communications/reconciliation` | Delegate/tenant admin | page through masked reconciliation review details |
| `POST/GET /v1/admin/communications/reconfirmations...` | Delegate preview/read; tenant-admin execute/retry | compatibility preview, execute, inspect, or retry reconfirmation |
| `POST/GET /v1/admin/communications/reconfirmation-campaigns...` | Delegate preview/read; tenant-admin execute/retry/cancel | create immutable previews and process or cancel server-selected campaigns asynchronously |
| `GET /v1/admin/communications/exports` | Delegate/tenant admin | export one active, verified recipient audience as HubSpot-compatible CSV JSON |
| `POST /v1/admin/applications/:id` | Delegate/tenant admin | approve or reject |
| `GET /v1/admin/audit` | Delegate/tenant admin | cursor-paginated audit records |
| `GET /v1/admin/sessions` | Delegate/tenant admin | cursor-paginated application sessions |
| `DELETE /v1/admin/sessions/:id` | Delegate/tenant admin | revoke an application session |
| `PATCH /v1/admin/session-policy` | Tenant admin | update browser session limits |
| `GET/POST /v1/admin/people` | Delegate/tenant admin | filter people, optionally batch-expand emails, or create canonical people |
| `GET /v1/admin/people/:id` | Delegate/tenant admin | read a person's emails, identifiers, relations, memberships, and payments |
| `POST /v1/admin/people/:id/identifiers` | Delegate/tenant admin | map an external identifier such as a Stripe customer |
| `POST /v1/admin/people/:id/relationships` | Delegate/tenant admin | relate a person to an entity |
| `PATCH /v1/admin/relationships/:id` | Delegate/tenant admin | change relation state with history |
| `POST /v1/admin/people/:id/merge` | Tenant admin | auditably merge duplicate people |
| `GET /v1/admin/payments` | Delegate/tenant admin | list and filter provider payments |
| `PATCH /v1/admin/payments/:id` | Tenant admin | reconcile or ignore an unmatched payment |
| `POST /webhooks/stripe` | Stripe signature | idempotently ingest Stripe events |
| `GET/PUT/PATCH/DELETE /v1/admin/contact-routing` | Tenant admin | inspect, replace, update, or reset contact route catalogs and recipients |
| `GET /v1/collections/:collection` | Public projection, member, or admin | keyset-paginated entity list |
| `POST /v1/collections/:collection` | Delegate/tenant admin | create an entity |
| `GET /v1/collections/:collection/:id` | Public projection, member, or admin | read one entity |
| `PATCH /v1/collections/:collection/:id` | Delegate/tenant admin | update data/status with optional `If-Match` |
| `DELETE /v1/collections/:collection/:id` | Delegate/tenant admin | archive; tenant-admin-only purge blocked while relationships reference the entity |
| `/scim/v2/*` | Tenant SCIM bearer token | SCIM 2.0 User and Group provisioning |

The access token is a resource-scoped ES256 JWT verified locally against the IdP
JWKS. Better Auth adds membership ID, status, version, and role claims at token
issuance. The API creates a server-owned application session from the IdP
`sid` and DPoP confirmation. Authentication does not imply membership.
Pending applications participate in the live entitlement snapshot as
`membership_status=pending` with no roles, so a refreshed token can inspect its
own application through `GET /v1/membership/me`.
Membership entitlement mismatches are checked against the live API state on
every protected request and return `401 stale_membership_version`, allowing a
client to refresh its access token without discarding the refresh token. A
browser that returns after the idle or maximum lifetime
ended restarts its application session when its IdP session is still live and
its DPoP proof is valid; a revoked application session is never restarted and
fails closed.
All JSON mutations are bounded to 16 KB and checked for an exact JSON content
type. Membership-application writes have a dedicated IP limit; general API
traffic has a subject/IP keyed rate limit. Missing required rate-limit bindings
fail closed.

The resource audience, issuer, JWKS algorithm, signature, DPoP method/URL/token
hash, DPoP replay key, and DPoP thumbprint fail closed. Membership roles are in
the resource access token, not the ID token or UserInfo response. The API always
uses live D1 membership and version state for authorization.

## Data

The Worker binds `APP_DB` in Cloudflare and never calls the D1 REST API from
runtime. Migrations own people, verified emails, external identifiers, entity
relationships, action tokens, payments, memberships, applications, profiles, audit records,
application sessions, DPoP replay reservations, SCIM mappings, and membership
version state. The `email_outbox` table is the durable boundary for contact,
membership-application-pending, and membership-application-decision events.
`person_email_outbox` separately owns subscriber and attendee confirmation
delivery.
Contact bodies and application identifiers are retained in this tenant-owned
database until handoff, retry exhaustion, or retention cleanup. Handoff uses
the signed IdP `/internal/v1/email` route; provider delivery remains in the
IdP email database. Collection definitions are deployment-owned JSON supplied
through `ENTITY_COLLECTIONS_JSON`; the public self-host renderer defaults that
value to `{}` and a consumer can replace it with its supported collections.
`TENANT_ID` is the deployment identifier. Tracked source contains no customer
account IDs, issuer domains, or collection data; supply deployment-specific
values through configuration.

Membership remains the authorization authority, not the CRM record. A canonical
person can exist without a login, merge after an email is verified, retain
relations through membership expiry, and acquire payments from provider
integrations. See
[People and relationships](../../docs/people-and-relationships.md) for the
lifecycle, merge, entity, and Stripe mapping model.

The preproduction membership schema is maintained as one initial
migration. Recreate an existing preproduction member database before applying
that baseline; future production schema changes must be appended as new
additive migrations. Each migration must be purely additive: a migration that
both alters a table and replaces a trigger is rejected by the migration
validator, so separate them.

### Member search, totals, and facets

The member and admin list routes accept `q` for case-insensitive partial matching
across display name, email, employer, and job title, while preserving the
existing subject and geographic/affiliation predicates. D1's `member_search`
FTS5 trigram index supports queries of at least three characters; shorter
searches use escaped `LIKE` predicates across the four primary fields. Index synchronization triggers include profile
and identity edits. The existing status, role, geographic, affiliation, and
cursor filters still apply, and list responses include `totalCount` for the
entire filtered set rather than the current page.

`GET /v1/admin/members/summary` returns `total`, `pending`, `active`, `expired`,
and `disabled` for the current tenant. `GET /v1/members/facets?field=country`
returns `{ field, values: [{ value, count }] }` from active, opted-in directory
profiles. Both routes require their respective active-member or admin
authorization, and all responses remain `no-store`.

## Email outbox

Contact submissions, pending membership applications, and application
decisions persist an email event atomically with the member operation. The API
returns acceptance after the outbox write even when the IdP is temporarily
unavailable. A five-minute scheduled retry drains due rows in bounded batches.
Recipient addresses are resolved from live membership data for administrative
notifications, excluding shared identities and disabled members. Idempotent
deduplication keys prevent a retry from creating another IdP delivery record.
The member row stays retryable until the IdP reports that every recipient has
reached a terminal delivery state; a queue handoff alone is not completion.
External providers use at-least-once semantics around ambiguous network
timeouts, so an operator must reconcile rare duplicate attempts against the
opaque `deliveryId`.

## Generic collections

Each member API deployment is tenant-isolated. The canonical route is
`/v1/collections/:collection`; the equivalent
`/v1/tenants/:tenantId/collections/:collection` form also accepts the configured
tenant slug and rejects any other tenant path.

Only manifest-registered collections are available. A definition can enable a
public projection, name its public data fields, and supply an optional JSON
Schema:

```json
{
  "collections": {
    "jobs": {
      "publicRead": true,
      "publicFields": ["title", "location", "workMode", "closes"],
      "schema": {
        "type": "object",
        "required": ["title", "workMode", "closes"],
        "properties": {
          "title": { "type": "string" }
        }
      }
    }
  }
}
```

Anonymous and member requests only see `published` entities. Anonymous reads
receive only configured public fields; active members receive the full `data`
object. Active delegate and tenant administrators see every lifecycle state
and receive the full audit envelope. Public projections are never inferred
from arbitrary collection data and cannot be enabled without an explicit field
list.

Lists use `limit` (20 by default, 100 maximum), opaque keyset `cursor`,
`status`, `sort`, equality fields such as `data.workMode=remote`, and range
fields such as `data.closes_gte=2026-12-01`. Sorting accepts `createdAt`,
`updatedAt`, or a validated `data.field` path; prefix the value with `-` for
descending order.

Entity reads return weak ETags and conditional `If-None-Match` support.
Mutations return the saved entity with its version and optionally accept
`If-Match: W/"<version>"`; a stale write returns
`412 precondition_failed`. `DELETE` archives an entity by default. Only a
tenant administrator can add `?purge=true`.

## Person collection queries

`GET /v1/admin/people` composes bounded collection primitives without exposing
arbitrary SQL:

- person filters select a page by status, search text, exact email, or exact
  external identifier;
- relationship filters combine `relationType`, `relationStatus`,
  `entityCollection`, and `entityId` on the same current relationship row;
- `emailStatus` selects people with a matching email state;
- `include=emails` batch-expands the current page's email collection;
- `cursor` and `limit` provide the existing keyset pagination primitive.

When an email expansion is present, `emailStatus` also restricts the expanded
addresses. The API runs one page query and one email query, rather than loading
each person's aggregate independently. Results remain tenant-scoped, uncached,
and available only to active delegate or tenant administrators.

For a verified newsletter mailing list, filter one collection/entity tuple,
select active relationships and people, require verified emails, and expand:

```text
GET /v1/admin/people?relationType=newsletter_subscriber
  &relationStatus=active&entityCollection=newsletters&entityId=weekly
  &personStatus=active&emailStatus=verified&include=emails&limit=200
```

The query options are additive and require no migration. Deploy the API before
the SDK that uses them. For rollback, restore the SDK behavior first, then roll
back the API; no persisted data changes need to be reversed.

## Session and account policy

The live defaults are:

- Norm server session: 7 days;
- OIDC access token: 15 minutes;
- OIDC refresh token: 30 days;
- browser idle window: 12 hours;
- browser maximum: 7 days.

The public `GET /v1/session-policy` endpoint reports deployed IdP token
lifetimes and the current browser idle/max policy. A `tenant_admin` may update
only the browser policy with `PATCH /v1/admin/session-policy`. A request that
changes access-token or refresh-token lifetime is rejected and requires an IdP
deployment cutover. An ordinary member or delegate administrator cannot change
session policy.

Active members may update profile fields and privacy signals through
`PATCH /v1/account/me`; omitted fields are preserved. Communication
relationships are changed only through the generic communication or signed
action routes. Profile fields include an optional `state` (region or province),
which a membership application may also supply.

## Member directory consent

The member directory (`GET /v1/members`) lists only active members who
consented to be listed. Consent is the `directoryListing` boolean and is
opt-in:

- A membership application must state `directoryListing` explicitly as `true`
  or `false`; omitting it or sending a non-boolean is rejected. An approved
  application carries its choice into the member profile.
- A member may grant or withdraw consent at any time through
  `PATCH /v1/account/me`, and the change takes effect in the directory
  immediately. `GET /v1/account/me` reports the current value.
- Consent defaults to `false`. Existing members, and members created without
  an application (bootstrap, administrative, or SCIM provisioning), are not
  listed until they opt in themselves.
- Withdrawing consent removes the whole directory entry.
- Consent is the member's own choice. It is not an administrative field:
  administrators cannot set it on a member's behalf.

Consent is evaluated from the stored profile row and is never inferred, so a
member without a profile row is not listed. Only an explicit boolean `true`
counts; any other stored value is treated as no consent.

## Privacy signals

`globalPrivacyControl`, `doNotSellOrShare`, and `marketingConsent` are privacy
preference signals a member records on their own account. They are returned by
`GET /v1/account/me` and changed through `PATCH /v1/account/me`; an omitted
signal keeps its stored value.

These signals are recorded and returned only. The membership API does not act
on them and no marketing email is sent through it, so recording a signal does
not by itself stop any message. A signal must be sent for the signed-in member
only. It is never set by an administrator, taken from a membership
application, or given a default the member did not state.

Communication consent is authoritative in list-specific relationships.
`member_profile.newsletter` and `member_profile.jobBoardEmail` are read-only
compatibility projections derived from active `newsletter_subscriber` and
`jobs_email_subscriber` relationships. Client profile writes to either field
cannot change consent. Direct newsletter writes are rejected; legacy
`jobBoardEmail` input is accepted and ignored during the compatibility period.

Membership applications accept `newsletterRequested` and
`jobsEmailRequested` intents. A true intent creates or reuses a pending
relationship and sends a private confirmation. Approval only creates or
updates membership and profile projections; it never turns pending intent into
active consent. Legacy application `jobBoardEmail` and the removed `newsletter`
Boolean never grant communication consent.

List consent is independent of `marketingConsent`,
`globalPrivacyControl`, `jobBoardEmail`, and membership status. Authenticated
pending applicants, active members, and lapsed members can therefore read,
request, confirm, or withdraw their own list relationships. No provider
integration is authoritative here; Norm's relationship remains the
provider-neutral source of truth.

The 0012 migration repairs newsletter projections, 0013 removes
application-payload newsletter projection, and 0014 adds evidence/import jobs,
reconfirmation jobs, and the same read-only treatment for Jobs Email.
Migration 0015 adds list scope to evidence and asynchronous campaign snapshot,
person-state, and uniqueness tables. It is schema-only: upgrade alone does not
merge people, verify email, change relationships, or send mail.

Before applying 0015, record the D1 Time Travel bookmark and deployed Worker
release. Deploy the migration before the Worker that depends on it. Roll back
the Worker before using D1 recovery; the additive tables and columns remain
forward-only evidence. Do not drop or replay them in a rollback.

Prepared evidence imports accept reviewed canonical person mappings but never
merge on unverified email alone. Campaign preview snapshots are immutable and
tenant-scoped; execution is tenant-admin-only, bounded, idempotent, and
processed by the scheduled Worker in chunks. A campaign signed action requires
an explicit `update_preferences` or `decline_all` intent. Delivery remains
blocked for suppressed, unsubscribed, active, review-pending, or ambiguous
targets.

## Data export

`GET /v1/account/me/export` returns the data this API holds about the caller:
their membership, their membership application with its submitted payload,
their profile, privacy signals, canonical person, emails, external
identifiers, entity relationships, and payments.

- Every record is selected by the caller's own subject, so the export cannot
  return another member's data.
- It is a right of access, so it is not limited to active memberships. An
  expired or disabled member, or a pending applicant, can export the data they
  submitted. A caller with neither a membership nor an application receives
  `403 membership_not_found`.
- It is limited to data held by the membership API. The sign-in email, its
  verification state, identity creation time, and session history are held
  separately by the identity provider and are not included, so a complete
  access request also needs an identity-provider export.
- Administrative audit records are not included, because they are the
  organization's review records rather than data the member submitted.

The export is never cached and should not be logged or forwarded to another
service.
Deletion is a recorded
request, not an immediate erase;
the operator or delegated administrator completes identity revocation and data
eradication using the privacy procedures. Delegated administrators may review
membership applications and status, but email replacement is an explicit
operator procedure rather than a member-admin field.

`GET /v1/admin/members` filters on the server with `status`, `role`,
`country`, and `state`, alongside the `q` text search. `country` and `state`
match stored profile values exactly; a member with no stored value does not
match.

`PATCH /v1/admin/applications/:id` corrects the details of a `pending`
application and returns `409 application_already_reviewed` once it has a
decision. The application `email` is the verified sign-in identity and cannot
be changed through this route.

`DELETE /v1/admin/members/:subject` is tenant-admin-only and permanent. It
deletes the member record, profile, and applications, revokes the member's
application sessions, writes a `member_deleted` audit record, and then erases
the identity through the IdP's internal erase endpoint. The audit record is
written in the same atomic batch as the deletion, so a deletion that cannot be
audited changes nothing, and the identity is erased only after that batch has
committed. An audit detail records the former membership id, status, and roles,
but never the erased email or name. The last active human tenant administrator cannot
be deleted. If the identity erase cannot be completed after the member record
is removed, the response is `503 identity_erase_failed`; the administrator
should retry or complete the erase with the operator procedure.

Only a `tenant_admin` may supply or read SCIM `externalId` values through the
identity and audit endpoints. A delegate may change, inspect, or revoke
credentials only for identities that already have a membership record, and
`POST /v1/admin/identities` from a delegate can only create a new IdP identity
when the email has no membership record (an existing IdP user returns `409
identity_conflict`). A
request that would move an email or `externalId` to a different IdP identity
returns `409 identity_conflict` (SCIM `uniqueness`). A request that would
disable the last active human tenant administrator returns `409
last_tenant_admin_required` (SCIM `mutability`) before the IdP is changed.
`POST /v1/membership/applications` stores the email from the verified IdP
token and returns `400 email_mismatch` when the token has no email claim or
the submitted email differs.

## Deployment

Use the
[Self-host Norm on Cloudflare guide](../../docs/self-hosting-cloudflare.md)
to copy the public Wrangler example, create resource bindings, store secrets,
apply migrations, deploy, and verify the authentication boundary.

From source:

```bash
pnpm build
pnpm deploy:api -- ./path/to/api.wrangler.jsonc
```

The release manifest provides the compiled entry point, D1 migration directory,
minimum Wrangler version, minimum compatibility date, and archive checksum.
Worker names, D1 IDs, issuer and API origins, OIDC audience, allowed browser
origins, service bindings, and secrets remain in deployment-owned
configuration.

The IdP may forward `/v1/*` through a Cloudflare service binding when both
Workers share an origin, or the membership Worker may receive its own domain.
Both topologies verify the same DPoP-bound JWT and apply the same server policy.
The membership and IdP Workers share `INTERNAL_IDENTITY_SECRET` only for
timestamped, body-bound lifecycle forwarding from membership/SCIM operations.
The same channel supplies membership claims to Better Auth during access-token
issuance. `SCIM_BEARER_TOKEN` authenticates SCIM clients.

Audience workflows additionally require an `AUDIENCE_RATE_LIMIT` binding and
two deployment-owned values:

- `PUBLIC_APP_ORIGIN`, an exact allowed browser origin used for confirmation
  landing URLs;
- `PERSON_ACTION_SECRET`, a Wrangler secret of at least 32 bytes used only to
  sign one-time person-action tokens.

Public newsletter and event forms use the Turnstile action `audience`; the
existing contact form keeps the separate `contact` action.

Stripe ingestion requires the dedicated `STRIPE_WEBHOOK_RATE_LIMIT` binding and
is disabled unless `STRIPE_WEBHOOK_SECRET` is stored as a Worker secret. The
webhook signature is verified over the exact request body; it does not replace
the internal identity secret or expose a Stripe API key to the browser.

# Norm v1 data model

Status: proposed on `design/v1-data-model`. This is a Critical change under
[AGENT-GOVERNANCE.md](../../../.github/AGENT-GOVERNANCE.md). Nothing here is
applied to any environment until the review, rehearsal, and cutover steps below
are approved.

Proposed files:

| File | Becomes |
| --- | --- |
| [member-api-baseline.sql](member-api-baseline.sql) | `packages/member-api/migrations/0001_v1_baseline.sql` |
| [idp-baseline.sql](idp-baseline.sql) | `packages/idp/migrations/0001_v1_baseline.sql` |
| [idp-step-a.sql](idp-step-a.sql) | `packages/idp/migrations/0009_magic_link_email_cooldown_trigger.sql` |
| [idp-cutover.sql](idp-cutover.sql) | One-time Step B operator script |
| [idp-rollback.sql](idp-rollback.sql) | One-time Step B rollback operator script |

## Purpose

Norm v1 establishes the smallest durable model in which:

- a **person** is the canonical human;
- an **entity** is a reusable list, event, organization, membership plan,
  sponsorship, purpose, or integration object;
- a **relationship** records how a person or entity relates to another entity;
- an **account** is an optional authentication principal linked to a person
  or retained as an explicitly managed break-glass identity;
- an **entitlement** is derived from relationships rather than copied into a
  profile; and
- payments and lifecycle transitions have stronger evidence than an ordinary
  mutable projection.

Newsletter and Jobs Email subscription state is therefore never a profile
item. The canonical facts are:

```text
person --subscribed--> newsletter entity
person --subscribed--> jobs-email entity
person --event_attendee--> event entity
person --member--> membership-plan entity
person --employed_by--> organization entity
organization --sponsor--> sponsorship entity
```

The profile contains current personal facts and global privacy preferences. It
contains no communication subscription, membership, organization, event,
payment, or entitlement state.

## Why

The member-api schema grew by accretion, with a table or denormalized
projection per feature. The v0 model also demonstrates the target model
successfully: production-shaped data already uses membership-plan,
organization, event, newsletter, Jobs Email, and sponsorship entities.

| | member-api today | member-api v1 | IdP today | IdP v1 |
| --- | --- | --- | --- | --- |
| Migration files | 16 | 1 | 7 (0001–0005, 0007, 0008) | 1 |
| Lines of SQL | 1698 | 1550 | 393 | 420 |
| Canonical tables | 26 | 18 | 21 | 19 |
| Views | 1 | 7 | 0 | 0 |
| Triggers | 20 | 28 | 11 | 10 |
| Explicit indexes | 45 | 43 | 28 | 27 |

Canonical table counts include the FTS5 virtual table but not its internal
shadow tables. The v1 member baseline is not shorter in every dimension:
specialized payment and entitlement evidence is justified by the required
integrity rather than hidden inside generic JSON.

Signs of accretion in the current member-api schema:

- `membership_application_approval` is re-created in 6 of 16 migrations (0001,
  0004, 0006, 0010, 0013, 0014). Each version copies more profile and
  communication fields from the application payload into denormalized columns.
- Three tables hold a person's facts: `membership`, `member_profile`, and
  `person`. Two of them hold communication flags: `member_profile.newsletter`
  and `jobBoardEmail`, and the `person_relationship` rows that
  `syncMembershipCommunicationProjection` copies into them.
- The v0 model already has canonical `person_relationship` rows to
  `membership_plans`, `companies`, `events`, `newsletters`,
  `communication_lists`, and `sponsorships`, so membership, employment,
  attendance, subscription, and sponsorship must not be flattened back into
  profile or tenant-level membership fields.
- Four administrative/provider history mechanisms are present:
  `admin_audit`, `person_relationship_event`, `person_merge`, and
  `payment_event`. Two are outboxes: `email_outbox` and `person_email_outbox`.
  Two are job tables: `person_import_job` and `audience_migration_job`.
- Most current tables repeat `issuer` and several repeat `tenantId`, although
  each database serves exactly one tenant.
- `jobs_email_subscriber` and `newsletter_subscriber` are special-cased in the
  list resolver and account flags, even though both are "subscribed to a
  list".
- Contact routing has its own two tables plus merge logic for code defaults and
  overrides.
- A merge marks the source `merged` and leaves `merged` and `superseded` rows
  behind, so every read has to know to skip them.

The v1 trigger count is slightly higher because entitlement invalidation and
the payment ledger need explicit guards. Every v1 trigger protects a rule
listed under [Invariants](#invariants-sql-enforces), and there is at most one
trigger per table, timing, and event, because SQLite does not define the order
in which several triggers on one event run.

## Rules

1. **One database per tenant.** A singleton `tenant` row binds the database to
   one issuer and tenant. No other row repeats either value.
2. **People, entities, relationships.** A fact about a person is either a
   person attribute, an identifier, or a relationship to an entity. Kinds of
   things are data (collections, relation types, purposes, topics), not
   tables.
3. **SQL holds invariants, TypeScript holds workflows.** SQL enforces
   referential integrity, authorization safety, entitlement freshness, and
   append-only evidence. Approval, merge, payment application, entitlement
   derivation, subscription flows, imports, and routing are services behind
   one store layer.
4. **No cascades.** Every reference is a declared foreign key and none
   cascades. A missed step fails instead of leaving orphans. Apart from
   maintaining derived data (`account.version` and `member_search`), a rule
   changes another table in exactly two places, both security rules: deleting
   an account revokes its app sessions, and deleting a membership releases its
   roles.
5. **One graph, narrow ledgers.** One relationship model supports person-to-
   entity and entity-to-entity relations. Generic audit uses `event`. Financial
   events are a separate append-only ledger because monetary correctness
   requires stronger identity and amount evidence than administrative history.
6. **Never `REPLACE`.** `INSERT OR REPLACE`, `REPLACE INTO`,
   `UPDATE OR REPLACE`, and `ON CONFLICT REPLACE` delete conflicting rows
   without firing delete triggers, which would bypass the rules. The migration
   validator and the member-api lint configuration reject them (see
   [Validator epoch](#validator-epoch)).
7. **Projection, not authorization, is mutable.** A relationship row is the
   current-state index. Its subject, relation type, and target are immutable.
   State transitions are committed atomically with append-only `event`
   evidence. A relationship status may be updated only through that workflow.
8. **Wire contracts survive where useful.** IdP↔member-api entitlements,
   token claims, signed action links, and fail-closed error messages are
   preserved. Token role order becomes canonical (see
   [Accounts, roles, and entitlements](#accounts-roles-and-entitlements)).

## Kernel

| Table | Holds |
| --- | --- |
| `tenant` | Issuer and tenant binding; browser session policy |
| `person` | A human the tenant knows about: display name, profile attributes, and contact status (`active`, `suppressed`, `erased`) |
| `identifier` | How a person is reached or recognized: `email`, provider namespaces, and `person` merge aliases. Never IdP subjects |
| `account` | An IdP subject for a human or explicitly managed operator identity; `version` is the entitlement freshness counter |
| `account_role` | Administrative roles: `tenant_admin`, `delegate_admin`, `tenant_contact`, `delegate_contact` |
| `entity` | Anything a person or entity relates to: tenant, entitlement, purpose, contact topic, list, event, membership plan, organization, or sponsorship |
| `relationship_type` | Executable relation vocabulary, subject kind, target collection, and allowed states |
| `relationship` | `person-or-entity --relationType--> entity` with current status, attributes, source, and version |
| `event` | Append-only history of administrative actions, transitions, merges, and provider events |
| `payment` | Stable identity and reconciliation mapping for one provider payment |
| `payment_event` | Immutable monetary/provider event ledger used to derive payment state |
| `evidence` | Imported observations about a person; never grants access |
| `action` | Signed one-time links (confirm, cancel, preferences) |
| `outbox` | Every member-api email |
| `job` | Imports and audience migrations |
| `app_session`, `dpop_replay` | Browser sessions and DPoP replay protection |
| `member_search` | FTS5 trigram index over accounts |

| View | Answers |
| --- | --- |
| `effective_membership` | Which active membership-plan or benefit relationships currently make a human a member |
| `effective_entitlement` | Which direct or organization-derived entitlement codes apply to an account |
| `active_role` | Which explicit roles are effective now |
| `deliverable_identifier` | Where mail may go: an `unverified` or `verified` identifier of an `active` person, whose value has no `suppressed` owner row |
| `member_search_document` | The text indexed for each account |

A person's `status` governs contact, not access. Access comes from an account
plus effective membership and role/entitlement evaluation. `merged` is not a
status: a merged person is deleted, and the survivor keeps a `person`
identifier holding the old ID (see
[Merge](#merge)).

## Decisions

### Membership is a governed relationship

A membership is a `member` relationship from a person to a
membership-plan/benefit entity, never to the generic profile and never to a
free-standing Boolean. The relationship carries current status, term dates, and
product-specific attributes. Immutable `event` rows preserve renewals and
transitions such as `payment_confirmed`, `active`, `renewed`, `expired`, and
`cancelled`.

An application remains an `applicant` relationship to the `_tenant` entity.
Its payload lives in `attributesJson`, and its status is `pending`, `approved`,
or `rejected`.

`member` and `applicant` are **governed**:

- only trusted application/admin/SCIM or explicitly approved migration services
  may create them;
- a person may have at most one active `member` relationship, while retaining
  expired relationships and history;
- membership and application relationships never move to another person;
- a `member` target must provide the `entitlement:member` grant;
- `consent` is a governed person-to-purpose relationship with `granted` or
  `withdrawn` status.

Every other relation type is tenant-configured data in `relationship_type`.
Configuration still defines the vocabulary, but the name, subject kind,
target collection where applicable, and allowed states are executable and
versioned before any relationship is inserted. A configured type is immutable:
a semantic change uses a new reviewed type. Unknown type names fail at the
foreign key; wrong subjects, targets, and states fail in SQL triggers.

Approval moves from the SQL trigger into a TypeScript workflow. Within one
batch, the service:

- approves the applicant relationship;
- selects the approved membership-plan entity;
- applies any payment requirement;
- creates or transitions the `member` relationship;
- writes the profile fields from the payload to `person.attributesJson` and
  `displayName`;
- grants `purpose:directory_listing` consent only when the payload says
  `directoryListing: true`.

Approval never creates newsletter consent. Newsletter intent stays in the
relationship workflow. A payment is evidence for the transition, not permission
to skip application, reconciliation, or policy checks. SQL still blocks
approving an applicant whose effective membership is `disabled`, with the
existing message `disabled membership requires explicit reactivation`.

### Accounts, roles, and entitlements

`membership.rolesJson` is split:

- the IdP subject and mirrored identity fields become `account`;
- explicit administrative roles become `account_role`;
- `member` becomes a derived entitlement from the relationship graph; and
- a legacy `shared` account becomes an explicitly managed `operator` account.
  It may retain `tenant_admin` or `tenant_contact`, but it is not a human
  member and can never satisfy the last-human-administrator rule.

A human `account` requires one `person`. An `operator` account has no person
and cannot acquire person-derived membership, sponsorship, employment, or
communication relationships. This preserves legitimate break-glass operation
without pretending a shared mailbox is a person.

A human role lives and dies with that human's effective membership. Operator
roles are granted only by a tenant administrator and are never derived from a
relationship:

| Rule | Enforced by | Message |
| --- | --- | --- |
| Granting a human role needs a membership relationship | `account_role_after_insert` | `account roles require a membership` |
| A human role counts only while an effective membership is `active` | `active_role` | — |
| Operator accounts may hold only `tenant_admin` or `tenant_contact` | `account_role` workflow/check | `operator role is not allowed` |
| Operator roles cannot satisfy the last human administrator/contact check | last-holder service and SQL checks | existing last-holder messages |
| Deleting the membership releases the roles, after the last-holder check | `relationship_after_delete` | — |
| Roles are inserted and deleted, never updated, so every removal passes the last-holder rule | `account_role_before_update` | `account roles are insert-only` |

Entitlements are data-driven. A business entity may have a `grants`
relationship to an `_entitlements` entity:

```text
membership plan --grants--> entitlement:member
sponsorship plan --grants--> entitlement:sponsor_member
```

Norm recognizes two governed eligibility paths:

1. direct: `person --member--> benefit entity`, then `benefit --grants-->
   entitlement`;
2. organization: `person --employed_by--> organization`,
   `organization --sponsor--> sponsorship`, then
   `sponsorship --grants--> entitlement`.

The result is ABAC: the IdP receives an evaluated, current claim rather than a
frontend or profile flag. It is not possible to derive
`tenant_admin`/`delegate_admin`/contact roles or the base `member`
entitlement from sponsorship data. Organization sponsorship adds benefits to
people who already have an effective membership.

The entitlement contract remains compatible with v0:
`GET /internal/v1/entitlements/:subject` returns
`{membership_id, membership_status, membership_version, roles,
entitlements, account_kind}`, and the snapshot order is:

1. an effective membership relationship;
2. otherwise a pending applicant relationship, returning
   `{applicantId, 'pending', 0, [], [], 'human'}`;
3. otherwise an expired/disabled membership relationship;
4. otherwise `{null, 'none', 0, [], [], 'human'}`.

An operator account has an explicit final branch:

```text
{null, 'none', 0, authorizedOperatorRoles, [], 'operator'}
```

`authorizedOperatorRoles` is the stored `tenant_admin` and/or
`tenant_contact` subset. The account kind is returned by the internal
entitlement route, or resolved by a separate operator endpoint, so `none`
cannot be mistaken for a broken human account. Operator roles never become
person, membership, or sponsorship entitlements.

The fields are derived as follows:

- `membership_id` is the governed relationship that currently supplies the
  member entitlement.
- `membership_version` is `account.version`. The ETL keeps each old membership
  version.
- `roles` contains `member` plus explicit and derived non-administrative role
  codes in canonical alphabetical order.
- `entitlements` contains the full effective entitlement-code set.

The authorization Worker never trusts token roles alone. It rechecks the
current relationship graph and account version on each protected request.
An effective grant requires an active/current `grants` relationship and a
published benefit and entitlement entity.

The admin API still accepts `member` in role lists for compatibility and does
not store it.

`account.version` is a conservative freshness counter. It is bumped when:

- the account's email, display name, or person;
- an explicit role is inserted or deleted;
- a person's relationship can alter direct membership or employment;
- an organization benefit relationship changes; or
- an entity/grant definition used by a relationship changes.

Direct person changes are enforced in SQL. Transitive organization/grant
changes are invalidated by one service transaction and tested for over- and
under-invalidation. Because the ETL creates the graph in batches, it sets each
account version once, as its last step, to carry forward the legacy counter.

The stale-membership check (`id`, `status`, `version`) in member-api
[auth.ts](../../../packages/member-api/src/auth.ts) keeps working unchanged.

### Entities are partitioned between the tenant and Norm

A single `CHECK` partitions entities by collection and by ID:

| Collection | IDs | Managed by |
| --- | --- | --- |
| `_tenant` | `tenant` | Seeded; immutable |
| `_purposes` | `purpose:<slug>` | Seeded; immutable |
| `_entitlements` | `entitlement:<slug>` | Security-reviewed entitlement service |
| `_contact_topics` | `contact:<slug>` | Contact-routing service |
| Any name starting with a letter | UUIDs, never containing `:`, never `tenant` | Collections API |

An entity never changes its ID or collection (`entity identity is
immutable`), so no row crosses the partition after insert, and nothing
becomes the tenant anchor or a purpose. The tenant anchor and purposes cannot
be updated or deleted at all (`system entity is immutable`):
a new meaning is a new purpose.

The collections API already accepts only `^[a-z][a-z0-9_-]{0,63}$`, so tenant
code can never reach Norm's rows. Norm's IDs are readable and stable, so
services and the ETL address them without lookups.

The baseline seeds ten entities:

- `tenant`;
- three purposes: `purpose:directory_listing` and `purpose:marketing`
  (default withdrawn), and `purpose:sale_or_share` (default granted);
- `entitlement:member`, the base authorization claim used for effective
  membership;
- five contact topics: `contact:general`, `sponsorship`, `membership`,
  `events`, and `media`, in their current display order.

The tenant binding row is deliberately not part of tracked SQL because issuer
and tenant identifiers are deployment-owned. The v1 ETL inserts it for an
existing tenant; the self-host bootstrap inserts it for a new tenant. The
Worker fails closed until exactly one valid tenant row exists.

### Subscriptions are one relation type

`newsletter_subscriber` and `jobs_email_subscriber` become one relation type,
`subscribed`. A list declares what it is with
`dataJson.communication.kind` (`newsletter` or `jobs_email`), replacing
`communication.relationType`.

There are no account or profile subscription flags. Consumers that need
communication state query relationships:

- the two `member_profile` columns are removed;
- `syncMembershipCommunicationProjection`;
- `readAccountCommunicationFlags`; and
- all newsletter/jobs special cases in membership/profile responses.

A convenience API may aggregate active relationship counts, but it returns a
relationship-derived view and never becomes writable profile state.

### Profile contains personal facts only

The profile is a projection of `person`, not a second authorization or business
model. It may contain:

- current display/preferred name;
- location and biography;
- self-described job title;
- global privacy signals and consent outcomes; and
- deletion/erasure state.

It must not contain:

- newsletter or Jobs Email subscription flags;
- membership status, plan, term, or payment state;
- event attendance;
- sponsorship;
- payment ownership;
- organization membership; or
- derived authorization roles.

Employment is represented separately as
`person --employed_by--> organization`. Job title and dates that are specific
to that employment belong on that relationship. Event-specific organization
text remains a relationship attribute when it describes the registration
context rather than an enduring employer relationship.

An existing free-text employer value migrates by exact, normalized match to an
organization entity where possible. Otherwise the ETL may create one reviewed
organization entity per exact normalized value and an `employed_by`
relationship, or hold the value as unresolved evidence. It must not silently
leave an employer projection on `person`.

### Consent is a relationship to a purpose

The member-stated privacy fields become `consent` relationships to purpose
entities. A person with no consent relationship to a purpose has that
purpose's `dataJson.default` status.

| Today (`member_profile`) | v1 |
| --- | --- |
| `directoryListing = 1` | `consent` → `purpose:directory_listing`, `granted` |
| `marketingConsent = 1` | `consent` → `purpose:marketing`, `granted` |
| `doNotSellOrShare = 1` | `consent` → `purpose:sale_or_share`, `withdrawn` |
| `globalPrivacyControl = 1` | `person.attributesJson.globalPrivacyControl = true` |
| `deletionRequestedAt` | `person.erasureRequestedAt` |

GPC is a signal from the person's browser, not a consent decision, so it is a
person attribute rather than an attribute of a relationship that may not
exist.

The semantics in [member-api README](../../../packages/member-api/README.md)
are preserved:

- the values are member-stated only;
- `directoryListing` is opt-in and is never set by administrators;
- the values are recorded and returned, not enforced;
- GPC does not imply a withdrawal (see open questions).

### Identifiers and deliverability

`identifier` holds every way to reach or recognize a person:

- `email` values are stored normalized (`lower(trim(value))`). A verified
  email has exactly one owner; unverified, suppressed, and superseded rows may
  repeat across people.
- Every other namespace is globally unique regardless of status. Namespaces
  are lowercase and never `idp`: IdP subjects live in `account`.
- Namespace `person` holds merge aliases, written only by the merge batch.

`deliverable_identifier` is the only recipient source for mail. It excludes
suppressed and superseded identifiers and people who are not `active`, and it
excludes every row whose value has a suppressed owner row. A suppression
therefore stops mail to that address even when another person record still
lists it, and a suppression or erasure also stops mail already queued.

Only the owner of an email can be suppressed. A `suppressed` email row is
an owner row for its value: `identifier_owner_idx` allows one owner
(`verified` or `suppressed`) per value, so a value has at most one row
entitled to stop its mail. An unverified row written through a public path
therefore cannot silence an address that already has an owner. Send paths
filter the view to the namespace they send to.

A suppression does not require prior verification. Today a provider decision
such as a hard bounce, a spam report, or a global unsubscribe can suppress an
address the tenant has never verified, and the v1 keeps that behavior: the
decision is recorded on the owner row with the time it was made
(`suppressedAt`).

**Who may write a suppression is a store-layer rule, and SQL cannot enforce
it.** A suppressed row blocks mail to its value on every row, and it is an
owner row, so a writer that could set `status = 'suppressed'` on an address
nobody owns yet could pre-register it: mail to that address would stop, and
the real owner could no longer verify it, because `identifier_owner_idx`
allows one owner per value. SQL cannot tell a legitimate suppression from a
pre-registered one, because both are a suppressed row with a timestamp. So:

- Only two paths write `status = 'suppressed'`: the provider import, which
  applies a provider decision to the matched owner row, and an
  administrator's decision. No public path does: the contact form, profile
  updates, imports of untrusted data, and action links never write it.
- The store exposes no general `UPDATE identifier SET status`, so a path
  cannot reach the status by accident. It offers `verify`, `suppressed`,
  and `supersede` as named operations, and each has the authorization rule
  above.
- A suppression is reversible, so a mistake is not permanent. An
  administrator can release it, and verification of the address by its
  owner then succeeds.

This is a required test of the implementation change: a request through each
public path is refused when it attempts to write a suppressed row.

### Contact topics replace contact routing tables

`contact_route` and `contact_route_catalog` become `_contact_topics` entities
plus `handles` relationships:

- **Topics.** A topic's `dataJson` holds `displayName`, `description`,
  `sortOrder`, and `mode` (`tenant_contacts` or `custom`). The five defaults
  are seeded, so the catalog flag and the defaults-plus-overrides merge
  disappear.
- **Custom recipients.** These are `handles` relationships from a person to the
  topic.
- **Recipients at send time.** In `tenant_contacts` mode, recipients are the
  emails of accounts with an effective `tenant_contact` role. In `custom` mode,
  they are the emails of the handlers' accounts that hold an effective admin or
  contact role.
- **Fail-closed behavior is preserved.** An ineligible handler, an empty
  recipient set, or no published topics raises `ContactRoutingError`.
- **Deleting a topic.** A topic with handlers cannot be deleted until its
  `handles` relationships are removed; the foreign key enforces this.

### Organizations and sponsorships

Organizations are entities, not people or profile strings. This makes direct
employment, company contact, billing contact, sponsorship, and benefit
entitlement composable:

```text
person --employed_by--> organization
person --company_contact--> organization
person --billing_contact--> organization

organization --sponsor--> sponsorship entity
person --sponsor--> sponsorship entity
person --sponsor_contact--> sponsorship entity
```

The generalized `relationship` table permits either a person or an entity as
the subject and always targets an entity. `subjectPersonId` and
`subjectEntityId` are mutually exclusive. This retains one relationship
mechanism without encoding organization facts in a `person_relationship`
side table.

For a sponsorship paid on behalf of an organization:

1. create or validate the organization entity;
2. create or validate the sponsorship entity;
3. create the `organization --sponsor--> sponsorship` relationship;
4. optionally relate one or more people as sponsor/billing contacts;
5. attach immutable payment events to the sponsor relationship; and
6. transition the relationship to `paid_in_full`, `active`, `expired`, or
   `cancelled` through an append-only event.

The relationship event, not a payment webhook by itself, establishes the
business outcome. A sponsor-contact relationship is not the payer or beneficiary.

Employees acquire sponsorship entitlements only when all policy attributes are
true:

- the `employed_by` relationship is current;
- the person already has an effective membership;
- the organization's `sponsor` relationship is current and satisfies its
  payment policy;
- the dates overlap; and
- the sponsorship entity grants the requested entitlement.

This is a derived graph decision. No `sponsor_member` Boolean is copied to a
person profile or membership row. A tested invalidation path bumps the affected
accounts' freshness version whenever sponsorship, employment, or entitlement
grants change.

### Payments are a ledger

Payments require stronger assurance than ordinary relationship state:

- `payment` identifies one stable provider payment and its reconciled
  person/relationship mapping;
- `payment_event` is an append-only monetary ledger. Each accepted provider
  event has a unique provider event ID, signed `amountMinor`, currency,
  occurred time, provider status, and a hash/reference to source evidence;
- each event is bound by a composite foreign key to its payment's provider;
- event kinds enforce their monetary sign (`charge` positive;
  `refund`/`dispute`/`credit` negative; explicit adjustment/opening balance
  otherwise signed);
- provider identity, event identity, amount, currency, event type, and occurred
  time on `payment_event` are never updated or deleted;
- payment balance and status are derived from approved ledger events rather
  than edited as an independent fact; and
- reconciliation changes are recorded in `event`, but never rewrite a
  `payment_event`.

Examples of ledger event kinds are `charge`, `refund`, `dispute`, `credit`, and
`adjustment`. Their application to a relationship is policy:

```text
payment_event accepted
  -> payment reconciliation
  -> relationship policy evaluates ledger balance
  -> append relationship transition
  -> update current relationship projection
```

The payment ledger, relationship transition, and entitlement-version
invalidation commit in one D1 batch. Duplicate webhooks fail on the unique
provider-event key. An unmatched payment remains retained and cannot establish
a relationship.

### One history, one outbox, one job table

- **`event`** replaces `admin_audit`, `person_relationship_event`, and
  `person_merge`. It is append-only (both update and delete raise). It
  references rows by ID without foreign keys, because history outlives the rows
  it describes. `detailsJson` carries identifiers and coded values only, never
  emails, tokens, message bodies, free text, or other personal data. The admin
  audit API becomes a filtered read over `event`.
- **`payment_event`** is retained as the specialized financial ledger; it does
  not duplicate generic administrative audit.
- **`outbox`** replaces `email_outbox` and `person_email_outbox`, with four
  kinds. Person recipients are resolved through `deliverable_identifier` at
  send time, so no address is copied into the outbox. A `person_action`
  payload holds the preserved action ID, not a recipient address.
- **`job`** replaces `person_import_job` and
  `audience_migration_job`, distinguished by `kind`.

### Sessions

`app_session` drops `issuer` and is unique on
`(subject, idpSessionId, dpopJkt)`. Rows are revoked, never deleted: a revoked
row is the tombstone that stops a still-valid IdP token from starting the same
session again. Deleting an account revokes its sessions, because a re-created
account restarts at version 1 and could otherwise match an old session's
counter.

`tenant.browserIdleSeconds` and `browserMaxSeconds` replace `session_policy`.
Its access and refresh token columns are dropped: `GET` already overlays the
deployed environment values, and `PATCH` returns
`idp_policy_deployment_required` (409) unless they equal it.

### Relationship and payment integrity

All relationship identity fields are immutable after insert:

- subject person/entity;
- target entity;
- relation type;
- creation source; and
- stable external ID.

Status, dates, and relationship attributes are current-state projections. They
may change only through the relationship service, which atomically:

1. validates the transition from the configured vocabulary;
2. checks any membership/payment/organization prerequisite;
3. inserts one append-only `event`;
4. updates `relationship.status` and increments its version; and
5. invalidates entitlement freshness for affected accounts.

No normal transition deletes or recreates the relationship. Withdrawal,
suppression, expiration, cancellation, and completion become new events and
states. Merge is the only workflow that folds duplicate graph identities, and
its audit is append-only. SQL rejects direct deletion unless a pre-inserted
`relationship_merged` event names the source, target, and merge
batch; entity-to-entity relationships cannot use this escape and are never
deleted in an ordinary merge.

Payments are stricter:

- the payment provider identity and each accepted monetary event are immutable;
- refunds, disputes, credits, and adjustments are appended, never netted by
  editing an earlier event;
- the current balance/status is a view or explicitly refreshed projection of
  the ledger; and
- relationship transitions carry the payment/ledger references used by the
  policy decision.

This gives an append-only evidence chain without turning every current lookup
into event replay.

### Merge

Merging two records of the same human is one atomic D1 batch. The batch has no
reads that branch, and it is safe even if the world changes after the service's
precheck.

The precheck is a read. It returns `merge_conflict` (409) unless:

- the source and target are different people, and both are `active`;
- every governed relationship of the source has a twin of equal status on the
  target;
- no other relationship of the source has a twin on the target with a
  different status, except a `pending` row with a confirmed twin (see step 5).

**Governed relationships never move.** The batch then runs these steps in
order:

1. **Alias.** Insert a `person` identifier on the target whose value is the
   source ID. `identifier_before_insert` fails the batch unless both people
   are still active and distinct.
2. Re-point action, evidence, and payment references from source relationships
   that have a twin on the target to that twin.
3. Re-point action and evidence references from losing duplicate identifiers to
   the surviving identifier. The stronger status wins (`suppressed` >
   `verified` > `unverified` > `superseded`), so a suppression is never lost;
   on a tie the target's row wins. The surviving row must satisfy the table's
   rules, so a suppressed email keeps its place as the only row for its value
   among rows that mail could go to (see [identifiers](#identifiers-and-deliverability)).
4. Re-point person references on action, evidence, and payment.
5. **A settled status is never overwritten.** When the source and the target
   both hold a relationship to the same entity, there are two cases.
   - **Equal statuses, or a `pending` row with a confirmed twin.** There is
     no conflict. A `pending` row is waiting for the person to confirm, and its
     twin is the same relationship after that confirmation. This is the usual
     duplicate: a person signs up twice, confirms once, and the other record
     is still `pending`. The confirmed status is kept, whichever side holds
     it. When the target holds the pending row, the batch moves that one row
     from `pending` to the confirmed status, because otherwise the person
     would end up less confirmed than before. The confirmed names are the two
     today's code uses, `active` and `registered`, and a new confirmed name
     must be added to the merge service with its tests.
   - **Any other difference.** The merge stops with `merge_conflict`. It never
     chooses one settled status over another, apart from the confirmed case
     above, because status is an open
     vocabulary and several values mean "no" (`unsubscribed`, `suppressed`,
     `withdrawn`). A rule that ranked them by name would lose one it did not
     list. An administrator resolves the conflict explicitly.

   A conflict is therefore any differing pair that is not a `pending` row
   with a confirmed twin. A `pending` row never resolves against an opt-out in
   either direction: `pending` against `unsubscribed` is a conflict, and so
   is `unsubscribed` against `pending`. Rows that are not in conflict are
   folded in step 6.

The batch enforces this itself, so a merge that skipped or raced the precheck
is still refused: for each conflicting pair it inserts one `event` row with an
empty `action`, which the schema rejects, and the whole batch rolls back. A
merge without a conflict inserts nothing. Governed relationships are handled
by the steps that move and delete them, which already refuse a
differing-status twin.
6. Fold each non-conflicting source relationship's attributes into its twin
   (`json_patch`, with the target's values winning). This cannot lose an
   opt-out, because an opt-out is recorded in `status`, never only in
   attributes. Today's code writes `suppressionAuthoritative` together with a
   `suppressed` status, and it reads it only for that status.
7. Replace each source-only, non-governed relationship with a new relationship
   owned by the target. The old row is not updated: service, current-state
   references, and evidence are repointed to the new ID in one transaction,
   then the old row is deleted. This preserves the immutable subject identity.
8. Delete the losing duplicate identifiers, then move the rest, including
   aliases from earlier merges.
9. Move the source's accounts. This must precede step 10, because deleting the
   source's member relationship would release their roles. The precheck
   guarantees the memberships match, so `account_after_update` allows the move.
10. Record `relationship_merged` events for the remaining source relationships,
    then delete them. A governed relationship is deleted only while its twin
    still has the same status.
11. Fold the person: the target's display name and attributes win, except that
    a GPC signal or an erasure request on either side survives. Record a
    `person_merged` event (`merge-<source ID>`, with `sourcePersonId` and a
    coded `reason`), then delete the source. The delete fails on a foreign key
    if the source still owns anything.

A batch that races a suppression, an erasure, a concurrent merge, a membership
change, or a new application therefore fails whole, through the alias trigger,
the account move rule, a foreign key, or a unique constraint.

Aliases keep old IDs resolvable:

- a person is merged at most once, because alias values are unique;
- later merges move earlier aliases to the new survivor, so any old ID
  resolves in one lookup
  (`SELECT personId FROM identifier WHERE namespace = 'person' AND value = ?`);
- merge chains cannot form cycles, because the source no longer exists.

## Invariants SQL enforces

The member-api triggers are named `<table>_<timing>_<event>`. Each statement in
a trigger body enforces one rule:

| Rule | Triggers | Message |
| --- | --- | --- |
| Tenant binding is permanent | `tenant_before_update`, `tenant_before_delete` | `tenant binding is immutable` |
| Relationship vocabulary definitions are immutable | `relationship_type_before_update`, `relationship_type_before_delete` | `relationship type is immutable` |
| The tenant anchor and purposes are immutable | `entity_before_update`, `entity_before_delete` | `system entity is immutable` |
| An entity never changes its ID or collection | `entity_before_update` | `entity identity is immutable` |
| Archiving an entity cannot remove the last effective human administrator/contact | `entity_after_update` | existing last-holder messages |
| Relationship type, subject, target, and state are registered vocabulary | `relationship_type`, `relationship_before_insert`, `relationship_before_update` | `relationship subject kind is invalid`, `relationship target collection is invalid`, `relationship status is invalid` |
| A relationship never changes subject, type, or entity | `relationship_before_update` | `relationship identity is immutable` |
| A relationship state change advances its timestamp/version and has current event evidence | `relationship_before_update` | `relationship transition requires timestamp`, `relationship transition requires version increment`, `relationship transition requires event` |
| An ordinary relationship cannot be deleted | `relationship_before_delete` | `relationship deletion requires merge evidence` |
| Memberships and applications stay with their person | `relationship_before_update` | `governed relationships cannot move` |
| Approval never reactivates a disabled member | `relationship_before_update` | `disabled membership requires explicit reactivation` |
| Roles are inserted or deleted, never rewritten | `account_role_before_update` | `account roles are insert-only` |
| A human role needs an effective membership; operator roles are constrained | `account_role_after_insert` | `account roles require a membership`, `operator role is not allowed` |
| Deleting a membership releases its roles | `relationship_after_delete` | — |
| A role-bearing human account can move only to another effective membership; operator kinds retain only break-glass roles | `account_after_update` | `account roles require a matching membership`, `operator role is not allowed` |
| The last active human tenant administrator and contact remain | `entity_after_update`, `relationship_after_update`, `relationship_after_delete`, `account_role_after_delete`, `account_after_update` | `last active tenant administrator is required`, `last active tenant contact is required` |
| A merge goes from an active person to a different active person | `identifier_before_insert` | `person merge requires active people` |
| Direct entitlement freshness | `relationship_after_insert`, `relationship_after_update`, `relationship_after_delete`, `account_role_after_insert`, `account_role_after_delete`, `account_after_update` | — |
| Transitive organization/grant freshness | entitlement service transaction; tested view/query path | — |
| History is append-only | `event_before_update`, `event_before_delete` | `event history is append-only` |
| A payment keeps its provider identity and is never deleted | `payment_before_update`, `payment_before_delete` | `payment identity is immutable` |
| A payment mapping/reconciliation change has current event evidence | `payment_before_update` | `payment mapping requires event` |
| A payment event belongs to the same provider as its parent payment | composite foreign key | foreign key violation |
| Monetary event kinds enforce their documented sign | `payment_event` CHECK | CHECK violation |
| A payment ledger never changes currency | `payment_event_before_insert` | `payment ledger currency is immutable` |
| Monetary events are append-only | `payment_event_before_update`, `payment_event_before_delete` | `payment event ledger is append-only` |
| Deleting an account revokes its sessions | `account_after_delete` | — |
| Search follows accounts and people | `account_after_insert`, `account_after_update`, `account_after_delete`, `person_after_update` | — |

Three messages exist today and are kept byte-for-byte, because services and
tests match them with `includes()`: `disabled membership requires explicit
reactivation`, `last active tenant administrator is required`, and
`last active tenant contact is required`. The others are new. Services
precheck each rule and return their existing generic errors; the triggers are
the last line of defense.

The last-holder checks run per row. A statement that removes every holder
fails on the row that removes the last one, and a swap written as one
multi-row statement may fail closed, so services write swaps as grant, then
release.

The other invariants are `CHECK`s, unique indexes, and foreign keys:

- the entity partition;
- governed vocabulary, provenance, and placement;
- one relationship per person-or-entity subject, type, and entity;
- exactly one of `subjectPersonId` and `subjectEntityId`;
- one active `member` relationship per human;
- one owner per email among `verified` and `suppressed` rows, and globally
  unique non-email identifiers;
- a suppressed email records when it was suppressed;
- JSON-object columns;
- the state machines of `action`, `outbox`, and `job`.

## Old → new mapping

| Today | v1 |
| --- | --- |
| `membership` | `account` + `account_role`; identity subject and explicit roles move here. Human membership is read from the existing plan relationship graph, with a reviewed legacy-plan relation created only for an unmatched active v0 authorization. |
| `membership_application` | `applicant` relationship (same ID); payload in `attributesJson` |
| `member_profile` | `person.displayName` and personal `attributesJson`; consent relationships; `erasureRequestedAt`; employer becomes `employed_by`, while newsletter/jobs fields are dropped |
| `session_policy` | `tenant.browserIdleSeconds`, `browserMaxSeconds` |
| `admin_audit` | `event` |
| `dpop_replay` | `dpop_replay` |
| `app_session` | `app_session` without `issuer`; rows revoked, never deleted |
| `norm_entity` | `entity` (no `issuer` or `tenantId`) |
| `contact_route` | `_contact_topics` entities + `handles` relationships |
| `contact_route_catalog` | Removed (topics are seeded) |
| `email_outbox` | `outbox` |
| `member_search` | `member_search` over `account` |
| `person` | `person`; `merged` rows are not copied (see merge leftovers) |
| `person_email` | `identifier` (namespace `email`); `merged` rows are not copied |
| `person_identifier` | `identifier`; `active` → `verified`. Namespace `idp` rows become the `account.personId` link, not identifiers |
| `person_relationship` | `relationship`; source person becomes `subjectPersonId`; newsletter/jobs types become `subscribed`; membership keeps its plan target; company/sponsorship relations are normalized |
| v0 `membership` relation `contact_only` | `membership_interest` relationship to the same plan with `status = active` |
| v0 `membership` relation `cancelled` | `member` with `status = expired` plus a coded `legacy_cancelled` transition |
| `person_relationship_event` | `event` |
| `person_merge` | `event` (`person_merged`) + a `person` alias identifier on the survivor |
| `person_action` | `action` (IDs kept, so outstanding signed links stay valid) |
| `person_email_outbox` | `outbox` |
| `payment_record` | `payment` stable mapping + one explicitly marked `legacy_opening_balance` ledger event for the old current amount/status |
| `payment_event` | Historical provider-event references become `event` idempotency evidence; future monetary events use `payment_event` |
| `person_evidence` | `evidence` |
| `person_import_job` | `job` (`kind = 'import'`) |
| `audience_migration_job` | `job` (`kind = 'audience_migration'`) |

Columns dropped, and why:

| Column | Why |
| --- | --- |
| `issuer`, `tenantId` on every table | The `tenant` row holds them once |
| `person.source` | Provenance belongs to relationships and identifiers, which keep `source` |
| `person.mergedIntoId` | A merged person is deleted; the alias identifier replaces it |
| `person_email.emailDigest` | Emails are stored normalized and matched by value; no digest format to keep consistent |
| `person_merge.reason` | Free text; the `person_merged` event records a coded reason |
| `person_merge.detailsJson` | Always `{}` today; the `person_merged` event records the source ID and a coded reason |
| `membership_application.reviewVersion` | Not carried as a column. It is server-side only, so its old value need not survive, but every v1 write to an application must keep the same compare-and-set on `relationship.version` (see [ETL](#etl)) |
| `membership.identityDisplayName`, `member_profile.preferredName` | Become `person.displayName = COALESCE(preferredName, identityDisplayName)`, the expression the admin API already displays and searches |
| `member_profile.employer`, `primaryAffiliation` | Become `employed_by`/affiliation relationships to organization entities, with relation-specific job title/dates |
| `session_policy.accessTokenSeconds`, `refreshTokenSeconds` | Deployment values, never read from the database |

Merge leftovers. Today's merge is not atomic and leaves rows on the source
person. Existing data may contain `person.mergedIntoId` without a
corresponding `person_merge` audit row, so the ETL resolves every person ID
from the person graph first and uses `person_merge` only as corroborating audit
evidence. It follows `mergedIntoId` chains to the final survivor and then:

- re-points relationships, identifiers, evidence, actions (including
  `person_action.personEmailId`), payments, and accounts to the survivor;
- writes one `person` alias identifier per merged person ID on its survivor
  **before** it copies person status, because a merge alias requires an active
  survivor and a real survivor may have been suppressed or erased after the
  merge (the person load therefore ends with an `UPDATE` of `status`);
- drops `person_email` rows with status `merged` when the survivor has the same
  email, and otherwise loads them on the survivor as `unverified`;
- turns superseded relationships into `relationship_merged` events, after
  applying the merge rule to each leftover pair, so the row that is dropped
  never carries a status that should have been kept.

## API and SDK 1.0 changes

- **Admin member APIs** expose roles without `member` (still accepted on
  input), expose `kind = human|operator`, and no longer expose the legacy
  `identityKind`.
- **Internal entitlement responses** include `kind`; operator responses retain
  `{null, 'none', 0}`, return only stored break-glass roles, and return no
  graph-derived entitlements.
- **Profile privacy fields** keep their names and meaning; they are read from
  and written to consent relationships and the GPC attribute.
- **Profile communication/employment fields are removed.** Subscription and
  employment state is read through relationship APIs.
- **List configuration** uses `communication.kind` instead of
  `communication.relationType`. Existing lists are rewritten by the ETL.
- **Relationship APIs** use `subscribed` where they returned
  `newsletter_subscriber` or `jobs_email_subscriber`.
- **Organization sponsorship APIs** use the same relationship endpoints with
  entity subjects and target entities.
- **Person APIs** resolve merged person IDs through aliases.
- **Merge APIs** accept a coded reason instead of free text.
- **Contact routing admin** manages topics and handlers instead of routes and
  a catalog. The public contact form is unchanged.
- **The admin audit API** reads administrative actions from `event`. Its
  response shape is unchanged, but a history row that held free text now
  returns coded values only, and rows written after the cutover hold coded
  values from the start. Parity does not compare audit responses, so the
  window's smoke test reads one history row and one new row to confirm both.
- **Entitlements, token claims, signed action links, and error messages are
  unchanged**, except that token roles are in canonical order.

## IdP v1

The IdP schema already follows the current Better Auth 1.7.x schema pin, and
that stays. Two Norm
tables are removed:

- `rate_limit_bucket` is unused, because Workers rate-limit bindings enforce
  those limits.
- `magic_link_email_cooldown` is replaced by a `BEFORE INSERT` cooldown trigger
  on `magic_link_email_send`.

The cutover is in two steps and keeps sign-in available throughout, apart from
the seconds the step B import takes: wrangler warns that the database cannot
serve queries while a `--file` import runs, so sign-in requests that reach the
IdP in that moment fail and are retried by the client. The cutover is
independent of the member-api window.

### Step A: final pre-v1 bridge release

The final pre-v1 bridge release ships migration 0009 (the cooldown trigger)
and an IdP code change:

- one `INSERT` per magic-link email;
- `magic link email cooldown active` → `RateLimitRejected(60)`;
- `rolling email rate limit exhausted` → `RateLimitRejected` with an
  oldest-based retry;
- any other failure → `RateLimitUnavailable` (fail closed);
- the scheduled cleanup no longer touches `magic_link_email_cooldown`.

The migration is additive. Code deployed before it still works: the trigger can
only add rejections. In one millisecond-boundary race it adds a fail-closed
rejection.

### Step B: the epoch, once per tenant database

Step B runs with `wrangler d1 execute --file`, immediately before the first v1
IdP deploy. [idp-cutover.sql](idp-cutover.sql) contains only Step B; the
ordinary migration is [idp-step-a.sql](idp-step-a.sql), and rollback is the
separate [idp-rollback.sql](idp-rollback.sql). Each file is directly
executable without extracting SQL sections.

Before Step B runs, the operator records a D1 Time Travel bookmark, and a
read-only pre-flight confirms that:

- `/healthz` reports the bridge release or later on every request, so no worker still
  writes `magic_link_email_cooldown`. `/healthz` returns the `BUILD_VERSION`
  variable set at deploy, or `development` when it was not set, so it is
  trusted only if the release's deploy sets `BUILD_VERSION` to the release
  version, which the generated wrangler configuration does. A `development`
  value fails the pre-flight;
- `d1_migrations` lists exactly 0001–0005 and 0007–0009;
- the structural fingerprint equals 0001–0009 replayed from source.

The fingerprint compares structure (columns, foreign keys, indexes, `CHECK`s,
and normalized trigger and view SQL), never raw DDL text: replay and the
baseline declare the `magic_link_email_send` primary key in different places
while producing the same table. The pre-flight is a required step, not an
optional check: it is what proves the cooldown trigger is the one step A
creates. A trigger that only looks right, such as one whose cooldown words sit
in a comment, whose condition blocks nothing, or that fires on the wrong
event, is reported as drift.

The script opens with a guard that has no side effects. Unless step A is
applied, a trigger named `magic_link_email_send_cooldown` exists on
`magic_link_email_send`, and `d1_migrations` is exactly the eight expected
names, the guard raises `malformed JSON` and nothing changes. The guard checks
that the trigger exists on the right table. It does not judge the trigger's
body, and it must not test the trigger's behavior by inserting rows, because
a test that failed would leave rows behind and block a real sign-in. The
script then drops the two tables and resets `d1_migrations` to
`0001_v1_baseline.sql`. Afterwards the fingerprint equals the v1 baseline.
Step B is not re-runnable: a second run fails at the guard.

`wrangler d1 migrations apply` is meaningful only from a v1 tree, where it
finds nothing pending. Run from a pre-v1 tree, it would list the old files as
pending and fail at `0001` (`table "user" already exists`), and wrangler
stops at that first failure, so nothing changes.

**Rollback.** The step B rollback script restores the two tables (with their
triggers and index) and the eight migration names, so the fingerprint again
equals 0001–0009 replayed. Its guard requires `d1_migrations` to be exactly
`0001_v1_baseline.sql`. It is supported only while bridge-or-later code is
serving; returning to pre-bridge code requires restoring the Time Travel
bookmark instead.

### Validator epoch

[validate-d1-migrations.mjs](../../../scripts/validate-d1-migrations.mjs) is a
deployment control, so this change needs its own security review. At the
epoch it:

- replaces its immutable migration hashes and required triggers with the v1
  baselines;
- adds `account_role` and the legacy duplicate relationship cleanup statements
  to the reviewed `DELETE` allowlist. `account_role` is released when an
  effective membership is removed.
  `app_session` is not needed, because sessions are revoked by `UPDATE`;
- rejects `REPLACE` with
  `/\bREPLACE\s+INTO\b|\bOR\s+REPLACE\b|\bON\s+CONFLICT\s+REPLACE\b/i`.

The member-api ESLint configuration adds a matching `no-restricted-syntax`
rule for SQL string literals.

## Migration and rollout

The member-api moves to a **fresh D1 database** loaded by an ETL. Old databases
are never altered in place, so rollback is a binding change.

### Read-only mode

The final pre-v1 bridge release adds a member-api `MAINTENANCE_READ_ONLY`
switch. While it is on:

- member and admin writes, the contact form, and payment webhooks return a
  generic 503 (providers retry webhooks);
- reads and entitlements keep working, so sign-in keeps working: the IdP only
  reads from member-api;
- session machinery still writes: `app_session` inserts, activity updates,
  logout revocations, and `dpop_replay` inserts;
- the scheduled job still prunes expired `dpop_replay` rows, but stops flushing
  and cleaning up the outboxes.

### ETL

The ETL is TypeScript. It reads an export of the old database and writes the v1
database. It refuses to run unless every gate passes, and each gate writes
a report of the rows that fail it, keyed by person and entity IDs only, with
no email or free text:

| Gate | Remediation before the window |
| --- | --- |
| The schema fingerprint matches the approved v0 migration history | Investigate drift |
| Every row has the same `issuer` | — |
| `person.tenantId` is the tenant's ID or `legacy` (the 0011 backfill) | — |
| Every `rolesJson` and `affiliationsJson` is a JSON array, and roles use the known names (including the legacy bracketed format) | Fix the row through the admin API |
| Every `shared` `identityKind` is explicitly classified as an operator account | Approve the break-glass identity or remove it |
| Every legacy authorization subject resolves to at most one account/person projection | Resolve identity ambiguity |
| At most one authorization membership, application, and profile per subject; duplicate plans are allowed only as separate plan relationships | Merge or reconcile the subjects |
| Every application's subject resolves to at most one person; one without a person gets a new person and account | — |
| A trusted IdP identity email can be promoted to one verified owner without conflicting with another account or verified row | Merge the people or explicitly resolve ownership before the window |
| The `person.mergedIntoId` graph is acyclic and every target is active; `person_merge` is optional corroborating evidence | Repair the graph before the window |
| JSON object columns are objects | Fix the row |
| No personal data in anything mapped to `event`: `admin_audit` details, `person_relationship_event.attributesJson`, `person_merge.reason` (replaced by coded provenance), and payment reconciliation payloads | Codes only; personal/free text is retained only in its canonical person/entity relationship record |
| No entity ID is `tenant` or contains `:`; no tenant collection starts with `_`; every relationship's entity resolves | — |
| Every v0 relationship maps to one `relationship_type` with a valid subject kind, target collection, and state | Add the reviewed type mapping or resolve the row; unknown names never load |
| Membership/application governed sources are application, admin, SCIM, or approved migration provenance | — |
| Every v0 membership-plan `membership` relationship and v0 authorization membership is reconciled under an explicit plan mapping | Review missing/extra plan relationships; create a reviewed legacy plan only when necessary |
| Every legacy payment row has an approved opening-balance mapping and no event is fabricated as a provider-observed amount | Review the current-state mapping before creating the `legacy_opening_balance` event |
| Every legacy list entity that aliases a canonical list is named in a reviewed entity-alias manifest | Add/approve the alias before loading |
| Duplicate newsletter/jobs relationships after entity aliasing have a policy-compatible state pair | Resolve conflicts; do not rank an opt-out by name |
| Every employment/sponsorship inference identifies exactly one organization, or is retained as unresolved evidence | Review ambiguous company/organization mappings |
| Every custom contact recipient resolves to exactly one eligible account | Fix the route |
| No person holds two relationships to one entity with statuses that differ and are not `pending` with a confirmed twin | An administrator settles each pair in the old database before the window, keeping the opt-out (see below) |
| `app_session` has one issuer, equal to the member-api audience | — |
| No outbox row is `sending` | Wait one lease period after read-only |

What the ETL preserves:

- v0 `membership` IDs and versions as the account's entitlement legacy
  identity/version, and the existing membership-plan relationship IDs as
  canonical membership relationships;
- membership applications and action IDs;
- payment provider identities and old webhook references; old mutable payment
  state becomes one explicitly marked `legacy_opening_balance` ledger event
  rather than pretending v0 contained full event-level monetary history;
- every `app_session` row, including revoked tombstones; unexpired
  `dpop_replay` keys; and pending outbox rows;
- effective contact routes, materialized as topics;
- organization/company and event entities;
- membership, employment/affiliation, company-contact, sponsor, attendee, and
  communication relationships; and
- legacy source references as evidence, not as executable consent.

The ETL does not copy `member_profile.newsletter` or `jobBoardEmail`. It reads
the authoritative list relationships, unifies their relation type to
`subscribed`, and uses each list entity's `communication.kind`.

An approved legacy `shared` identity becomes an `operator` account with no
person and retains only its allowed break-glass roles. Its former `member`
role is not stored. The old person projection is retained only for real,
independent person relationships; otherwise it is recorded as migration
evidence and is not treated as a human account.

`person.employer` and profile job-title/affiliation data do not remain on the
person profile. Exact reviewed organization matches become `employed_by` or
affiliation relationships. The job title and effective dates that describe
that organization relationship are stored on the relationship. Unresolved
free text becomes evidence and is reported for repair.

For organization sponsorship, an explicit or uniquely inferred person-company
relationship can establish that the person was acting on behalf of that
organization. The ETL:

1. creates/identifies the organization;
2. converts the payer/representative relationship from
   `person -> sponsorship` into `organization -> sponsorship`;
3. retains the person as `sponsor_contact` or billing contact; and
4. writes an `organization_sponsor_mapping` migration event.

Ambiguous mappings are never guessed.

A pending `person_email_outbox` row becomes an `outbox` row of kind
`person_action` whose payload holds only the preserved `actionId`, as
`{"actionId": "..."}`. The address is not copied. Today's sender keeps the
address on the outbox row itself and re-reads only the action, to drop a
message whose action is consumed, cancelled, or expired. That is a change in
v1: the v1 sender resolves the address at send time from the action's
`identifierId` through `deliverable_identifier`, so a suppression or erasure
stops a queued message as well.

The ETL ends by setting `account.version`, because loading rows bumps it.

Two loads set values the old schema does not hold:

- A suppressed email row has no record of when it was suppressed, because the
  old table has no such column. The ETL sets `suppressedAt` to the row's
  `updatedAt` for every suppressed row it loads. That is an upper bound: any
  later write to the same row moves `updatedAt` past the real decision, so the
  value is never earlier than the suppression.
- A trusted v0 IdP membership identity proves the corresponding normalized
  person email for account linkage. The ETL promotes that existing identifier
  to `verified`; it does not promote a provider-delivered email or free-text
  CRM value. A conflict is a hard gate.
- Leftover relationship pairs left on one person by today's merges follow the
  merge rule above. Equal pairs, and a `pending` row with a confirmed twin,
  are loaded as one row with the confirmed status. Any other differing pair is
  reported by its gate, so an opt-out is never dropped with a superseded row.
  The old data cannot settle such a pair by itself: `supersededById` records
  only which row an old merge kept, and an old merge never compared statuses.
  So the ETL writes each failing pair to its report, with both statuses and
  the relationship, person and entity IDs. An administrator then settles each
  pair in the old database before the window, through the admin API endpoint
  that transitions a relationship by its ID, and reruns the ETL until the gate
  passes. The endpoint accepts either row of a pair, so the report is what
  makes the hidden row reachable. The safe resolution is to set the kept row
  to the opt-out when either row holds one, because that keeps the "no".

Application IDs are preserved so outstanding decision emails stay valid, and
the review lock is preserved with them. `membership_application.reviewVersion`
is never sent to a client: it is read and written inside one request to fence
a review against a racing edit and a stale decision email. The v1 flow keeps
that contract on `relationship.version`: a review or an edit reads the
version, and its `UPDATE` succeeds only `WHERE version = <the value read>`,
then increments it. The old counter is not carried forward, so the column
starts at its default for every loaded application.

### Parity

The old and new databases run side by side, and the following must match:

- the entitlement snapshot for every subject, comparing roles as sets;
- active/withdrawn/suppressed/candidate relationship counts for every current
  communication list;
- each legacy list alias resolves to exactly one canonical list and loses no
  authoritative withdrawal;
- membership-plan relationships and the v0 authorization snapshot are
  reconciled explicitly, including accounts with no plan and plan relationships
  with no account;
- organization employment, company contact, and sponsorship mapping counts;
- sponsor-derived entitlements for affected employed people;
- immutable payment-event totals and derived payment summaries;
- search facets and admin summaries;
- contact recipients for every topic.

Profile API responses no longer return `newsletter` or `jobBoardEmail`.
Applications that need those values must call relationship APIs; parity is
the absence of a profile copy plus the correct relationship result.

### Production window

Per tenant, with explicit confirmation of each production step:

1. Deploy the final pre-v1 bridge release everywhere, ahead of the window.
2. Rehearse the full window on staging with production-shaped data.
3. Enable read-only, wait one outbox lease period, then export.
4. Run the ETL, load the new database, and run parity.
5. Deploy 1.0 with `APP_DB` bound to the new database and read-only still on.
6. Smoke test.
7. Once the old version has drained, copy session changes written to the old
   database after the export: rows missing from v1 are inserted, a revocation
   on either side wins, and the earlier start and expiry win. Copy every
   `dpop_replay` key written to the old database after the export; a key that
   exists on neither side would otherwise let one access token be replayed,
   for at most its remaining lifetime.
8. Disable read-only.

The expected duration is well under the 2-hour budget. Sign-in stays up
throughout; member writes are unavailable while read-only is on.

**Rollback.** Until step 8, rollback rebinds the old database and redeploys the
pre-v1 bridge release, after copying session revocations back the same way, and the
`dpop_replay` keys written only to the new database, so a replay key is never
lost in either direction. After read-only is lifted, v1 holds writes the old
database lacks, so rollback is fix-forward. The old database is kept untouched
until the tenant signs off.

### V0 corpus rehearsal findings

A read-only aggregate rehearsal against a current production-shaped v0 corpus
was used to test the proposed transformations. No raw person, email, token,
payment, or relationship payload is part of the specification.

The rehearsal found:

- communication subscriptions are already canonical relationships, but older
  and current list entities coexist and substantially overlap;
- membership data exists in both the authorization projection and relationships
  to membership-plan entities, and those sets are not identical;
- there are current organization affiliations, company contacts, billing
  contacts, event attendance, and sponsorship relationships;
- sponsor records all need organization-context review; none currently contains
  an explicit company reference on the sponsorship entity or relationship;
- IdP-backed email rows are often still marked unverified in the v0 person
  model, so trusted IdP verification must be projected during ETL;
- merged person rows can exist without a corresponding `person_merge` audit
  row, so `mergedIntoId` is the migration authority for graph resolution;
- legacy shared identities can hold explicit tenant roles and therefore must
  be mapped to operator accounts, not rejected or fabricated as people; and
- the observed corpus has no payment events, so the v1 financial ledger cannot
  be migration-validated from that tenant alone.

The aggregate shape makes the main transforms mechanical with a small reviewed
exception set:

| v0 fact | Rehearsal result | v1 transform |
| --- | ---: | --- |
| Legacy newsletter relationships | 1,344 total; 1,339 already have a current-list twin | Keep the current row's authoritative state and retain the legacy row only as evidence |
| Legacy/current state pairs | 695 pending/active, 606 pending/suppressed, 38 unsubscribed/unsubscribed, 5 pending without a twin | Resolve 1,339 mechanically; review only the five unmatched pending rows |
| Authorization subjects to plan relationships | 2,238 matched; 17 authorization subjects without a plan; 39 plan relationships without an authorization subject | Create reviewed legacy-plan records for eligible human gaps; retain non-account plan history |
| Shared identities | 2 with break-glass roles | Map to operator accounts; never create membership or person entitlement |
| Merged people | 93; zero multi-hop targets; zero source relationships; zero `person_merge` audit rows | Resolve aliases directly from `mergedIntoId`, write migration evidence, and delete merged source rows |
| Sponsorship relationships | 5; every one maps to exactly one active company relation | Convert the five rows to three organization-to-sponsorship relations and retain people as sponsor contacts, subject to review |
| IdP email projection | 2,253 trusted human account emails need promotion; zero owner conflicts | Promote only those trusted IdP-backed identifiers to verified |
| Payments | 0 payment and payment-event rows | No tenant data to migrate; validate refunds/disputes with synthetic fixtures |

These are design constraints, not optional ETL conveniences:

1. Never recreate the authorization membership table as the canonical business
   membership.
2. Never treat a profile communication Boolean as evidence of consent.
3. Never infer organization sponsorship from a person relationship without an
   exact or explicitly approved company mapping.
4. Never invent trusted payment history from relationship state.
5. Never discard relationship history merely because the v0 row is missing a
   separate audit row.

The implementation adds synthetic financial-event, refund/dispute, operator
account, organization-sponsor, and entity-alias fixtures because the observed
v0 corpus does not exercise them all.

### Self-hosted tenants

[release-artifacts.mjs](../../../scripts/release-artifacts.mjs) records each
package's first migration as its `migrationBaseline`, which becomes
`0001_v1_baseline.sql`. Self-hosted tenants follow the same path: IdP step A,
then step B, then the member-api window with a new database binding and the
ETL. The migration section of
[self-hosting-cloudflare.md](../../self-hosting-cloudflare.md) gains these
steps. Each tenant runs the window independently, and tenant-specific values
stay in the tenant repositories.

## Validation evidence

The IdP baseline's node:sqlite validation remains applicable because this
revision does not change the IdP schema. The earlier member-api harness
validated the predecessor model and is **not** sufficient evidence for the
revised graph, sponsorship, and payment-ledger model.

The revised member-api baseline and ETL must be validated in one implementation
change. The harness runs with FTS5 trigram and foreign keys enabled. Merge and
payment/relationship transitions are emulated D1 batches: every statement in
one transaction, all or nothing.

IdP:

- Replaying 0001–0005, 0007, and 0008, then step A and step B, is
  structurally identical to the v1 baseline.
- The fingerprint detects drift.
- Step B preserves `magic_link_email_send` rows.
- The step B guard fails before any change without step A, or on a second run.
- The step B guard rejects a missing trigger, or a trigger of the right name on
  the wrong table. It does not judge the trigger's body; the fingerprint does,
  and it reports a trigger that only looks right as drift, while accepting the
  same trigger written with different whitespace.
- The step B rollback restores the exact pre-v1 schema and history.
- The three files are directly executable: Step A through a migration, then
  Step B and rollback through separate `--file` commands.
- Pre-bridge v0 code still behaves after step A. Its only new behavior is a
  fail-closed rejection in the millisecond-boundary race.
- Bridge code (single insert) enforces the cooldown and the rolling limit, and
  reports which limit applies first.

member-api:

- The baseline applies, integrity and foreign keys are clean, and the seeds are
  present in topic order.
- There is at most one trigger per table, timing, and event, each named
  `<table>_<timing>_<event>`.
- The baseline never uses `REPLACE`, and `REPLACE` would bypass the rules.
- The tenant binding is a permanent singleton.
- Entity collections and IDs are partitioned between the tenant and Norm; the
  tenant anchor and purposes are immutable, and nothing becomes one.
- Identifiers are normalized: one owner per email among verified and suppressed
  rows, other namespaces are unique, and a suppressed email records when it
  was suppressed.
- The person lifecycle has no merged state; merge aliases go from active to
  active.
- Governed relationship vocabulary, provenance, and placement are enforced.
- Exactly one relationship subject kind is present, and entity-to-entity
  relationships cannot bypass person/authorization rules.
- A human account maps to one person; an operator account maps to no person and
  cannot acquire person-derived relationships or roles.
- Approving an application never reactivates a disabled member.
- Human roles require an effective member entitlement and operator roles are
  limited to break-glass tenant roles.
- A membership plan grants `member` only through the explicit entitlement
  graph; a membership-plan relation with no grant does not create access.
- A sponsored organization grants a configured entitlement only through the
  current employed-by, sponsor, grant, payment, and date path.
- The last tenant administrator and contact are preserved. A contact-only loss
  reports the contact message, and a swap succeeds as grant, then release.
- Another holder, inactive holders, and delegate roles are unconstrained.
- `account.version` invalidates safely for every direct and transitive
  entitlement path, including organization grant changes.
- Event history is append-only and idempotent.
- Payments keep their provider identity and are never deleted.
- Every accepted monetary event is append-only, with replay-safe provider event
  identity and derived balance/status.
- A payment cannot establish or withdraw a relation without a relationship
  event and policy decision in the same batch.
- Actions, outbox, and jobs keep their state machines.
- Mail goes only to deliverable identifiers. A value has at most one owner
  (`verified` or `suppressed`), so a row for an address that already has an
  owner cannot take ownership by being suppressed.
- A suppression records when it was decided, and releasing one restores
  delivery. Who may write a suppression is a store-layer rule, which SQL
  cannot enforce (see [identifiers](#identifiers-and-deliverability)).
- Deleting an account revokes its app sessions and keeps the tombstones.
- Member search follows accounts and people without spurious re-indexing.
- Merge moves everything to the survivor, keeps the sole administrator's role,
  and deletes the source.
- A merge never overwrites a settled relationship status. It refuses a
  conflicting pair with `merge_conflict`, in either direction and for any
  status that means "no", and the batch refuses even without the precheck.
- The usual duplicate merges cleanly: a `pending` row with a confirmed twin
  is not a conflict, the confirmed status is kept whichever side holds it,
  and a `pending` row never resolves against an opt-out.
- Later merges flatten alias chains, and a person is merged at most once.
- Merge refuses to move a governed relationship, and SQL blocks it anyway.
- A failed merge leaves no partial state.
- A merge batch that races a change fails whole.

The implementation removes each of the following rules from a copy of the
baseline to prove the harness notices it, in addition to the new relationship,
organization, entitlement, and payment-ledger cases:

| Rule removed | Checks that failed |
| --- | --- |
| Entity identity is immutable | 2 |
| Merges require active people | 2 |
| Account delete revokes sessions | 1 |
| Last tenant administrator | 1 |
| Last tenant contact | 2 |
| Membership delete releases roles | 1 |
| Account moves need a matching membership | 3 |
| Roles need a membership | 1 |
| A suppressed email records when it was suppressed | 1 |
| Role insert bumps `account.version` | 1 |

The harness becomes schema tests in the implementation change. The ETL, the
session delta, and the parity suites are new tests there.

## Open questions

1. **Event retention.** Should `event` be kept indefinitely, or pruned past a
   retention period with a summarized checkpoint? Today's audit tables are
   kept indefinitely.
2. **Multiple accounts per person.** Merge can leave a person with several
   accounts. The admin console needs a person view that lists them.
3. **GPC.** Should `person.attributesJson.globalPrivacyControl` imply a
   `sale_or_share` withdrawal? Today it is recorded only, and merge keeps the
   signal if either side had it.
4. **Live drift.** Aggregate v0 schema and shape checks have run, but the
   release-time migration fingerprint, ETL dry-run, and full parity report have
   not yet run against a frozen tenant export.
5. **Topic deletion.** Should deleting a contact topic remove its `handles`
   relationships in the same batch, or require handlers to be removed first?
   The foreign key currently requires the latter.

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
| [idp-cutover.sql](idp-cutover.sql) | Step A: `packages/idp/migrations/0009_magic_link_email_cooldown_trigger.sql`. Step B and its rollback: one-time operator scripts run with `wrangler d1 execute --file` |

## Why

Norm's distinctive idea is that it tracks **people**, the **entities** they
relate to, and the **relationships** between them. The member-api schema grew
by accretion instead, with a table or trigger per feature. Measured against
`main` at v0.17.0:

| | member-api today | member-api v1 | IdP today | IdP v1 |
| --- | --- | --- | --- | --- |
| Migration files | 14 | 1 | 7 (0001–0005, 0007, 0008) | 1 |
| Lines of SQL | 1595 | 843 | 430 | 420 |
| Tables | 25 | 16 | 21 | 19 |
| Views | 1 | 3 | 0 | 0 |
| Triggers | 20 | 20 | 11 | 10 |
| Explicit indexes | 40 | 38 | 28 | 27 |

The v1 line counts include a comment on every rule.

Signs of accretion in the current member-api schema:

- `membership_application_approval` is re-created in 6 of 14 migrations (0001,
  0004, 0006, 0010, 0013, 0014). Each version copies more profile and
  communication fields from the application payload into denormalized columns.
- Three tables hold a person's facts: `membership`, `member_profile`, and
  `person`. Two of them hold communication flags: `member_profile.newsletter`
  and `jobBoardEmail`, and the `person_relationship` rows that
  `syncMembershipCommunicationProjection` copies into them.
- Four tables are histories: `admin_audit`, `person_relationship_event`,
  `person_merge`, and `payment_event`. Two are outboxes: `email_outbox` and
  `person_email_outbox`. Two are job tables: `person_import_job` and
  `communication_reconfirmation_job`.
- 23 of the 25 tables repeat `issuer` and 6 repeat `tenantId`, although each
  database serves exactly one tenant.
- `jobs_email_subscriber` and `newsletter_subscriber` are special-cased in the
  list resolver and account flags, even though both are "subscribed to a
  list".
- Contact routing has its own two tables plus merge logic for code defaults and
  overrides.
- A merge marks the source `merged` and leaves `merged` and `superseded` rows
  behind, so every read has to know to skip them.

The trigger count is unchanged, but the triggers do different work. Every v1
trigger guards a rule listed under [Invariants](#invariants-sql-enforces), and
there is at most one trigger per table, timing, and event, because SQLite does
not define the order in which several triggers on one event run.

## Rules

1. **One database per tenant.** A singleton `tenant` row binds the database to
   one issuer and tenant. No other row repeats either value.
2. **People, entities, relationships.** A fact about a person is either a
   person attribute, an identifier, or a relationship to an entity. Kinds of
   things are data (collections, relation types, purposes, topics), not
   tables.
3. **SQL holds invariants, TypeScript holds workflows.** SQL enforces
   referential integrity, authorization safety, entitlement freshness, and
   append-only history. Approval, merge, subscription flows, imports, and
   routing are services behind one store layer.
4. **No cascades.** Every reference is a declared foreign key and none
   cascades. A missed step fails instead of leaving orphans. Apart from
   maintaining derived data (`account.version` and `member_search`), a rule
   changes another table in exactly two places, both security rules: deleting
   an account revokes its app sessions, and deleting a membership releases its
   roles.
5. **One of each mechanism.** One history (`event`), one outbox, one job table,
   one identifier table, one relationship table.
6. **Never `REPLACE`.** `INSERT OR REPLACE`, `REPLACE INTO`,
   `UPDATE OR REPLACE`, and `ON CONFLICT REPLACE` delete conflicting rows
   without firing delete triggers, which would bypass the rules. The migration
   validator and the member-api lint configuration reject them (see
   [Validator epoch](#validator-epoch)).
7. **Wire contracts survive.** IdP↔member-api entitlements, token claims,
   signed action links, and fail-closed error messages are preserved. Token
   role order becomes canonical (see
   [Accounts, roles, and entitlements](#accounts-roles-and-entitlements)).

## Kernel

| Table | Holds |
| --- | --- |
| `tenant` | Issuer and tenant binding; browser session policy |
| `person` | A human the tenant knows about: display name, profile attributes, and contact status (`active`, `suppressed`, `erased`) |
| `identifier` | How a person is reached or recognized: `email`, provider namespaces, and `person` merge aliases. Never IdP subjects |
| `account` | An IdP subject that signs in as a person; `version` is the entitlement freshness counter |
| `account_role` | Administrative roles: `tenant_admin`, `delegate_admin`, `tenant_contact`, `delegate_contact` |
| `entity` | Anything a person relates to: the tenant, purposes, contact topics, and every tenant collection item |
| `relationship` | `person --relationType--> entity` with status, attributes, source, and version |
| `event` | Append-only history of administrative actions, transitions, merges, and provider events |
| `payment` | Reconciled state of each provider payment |
| `evidence` | Imported observations about a person; never grants access |
| `action` | Signed one-time links (confirm, cancel, preferences) |
| `outbox` | Every member-api email |
| `job` | Imports and reconfirmation campaigns |
| `app_session`, `dpop_replay` | Browser sessions and DPoP replay protection |
| `member_search` | FTS5 trigram index over accounts |

| View | Answers |
| --- | --- |
| `active_role` | Which roles are effective now: the account's person must be an active member |
| `deliverable_identifier` | Where mail may go: an `unverified` or `verified` identifier of an `active` person, whose value has no `suppressed` owner row |
| `member_search_document` | The text indexed for each account |

A person's `status` governs contact, not access. Access comes from accounts and
the member relationship. `merged` is not a status: a merged person is deleted,
and the survivor keeps a `person` identifier holding the old ID (see
[Merge](#merge)).

## Decisions

### Membership is a governed relationship

A membership is the `member` relationship from a person to the `tenant`
entity, with status `pending`, `active`, `expired`, or `disabled`. An
application is the `applicant` relationship to the same entity, with status
`pending`, `approved`, or `rejected`, and its form payload in
`attributesJson`. `UNIQUE (personId, relationType, entityId)` gives each
person at most one of each.

`member` and `applicant` are **governed**:

- SQL accepts them only toward `tenant`, and only from the `application`,
  `admin`, or `scim` sources, so imports and corpus data can never grant
  access.
- They never move to another person (`governed relationships cannot move`).
- `consent` is governed by status vocabulary (`granted`, `withdrawn`).

Every other relation type is an open vocabulary defined by collection
configuration.

Approval moves from the SQL trigger into a TypeScript approval service. Within
one batch, the service:

- approves the applicant relationship;
- upserts the member relationship;
- writes the profile fields from the payload to `person.attributesJson` and
  `displayName`;
- grants `purpose:directory_listing` consent only when the payload says
  `directoryListing: true`.

Approval never creates newsletter consent. Newsletter intent stays in the
payload, and the service sends confirmations through the normal subscription
flow. SQL still blocks approving an applicant whose membership is `disabled`,
with the existing message `disabled membership requires explicit
reactivation`.

### Accounts, roles, and entitlements

`membership.rolesJson` is split. Administrative roles become `account_role`
rows. `member` stops being a stored role because it is the relationship.
`identityKind` is dropped, and with it the human-admin triggers: v1 has no
shared identities, and the ETL gate refuses to run if any exist.

A role lives and dies with its person's membership:

| Rule | Enforced by | Message |
| --- | --- | --- |
| Granting a role needs a membership, in any status | `account_role_after_insert` | `account roles require a membership` |
| A role counts only while that membership is `active` | `active_role` | — |
| Deleting the membership releases the roles, after the last-holder check | `relationship_after_delete` | — |
| An account with roles moves only between people whose memberships have the same status | `account_after_update` | `account roles require a matching membership` |
| Roles are inserted and deleted, never updated, so every removal passes the last-holder rule | `account_role_before_update` | `account roles are insert-only` |

A role therefore can never be gained by moving an account, re-creating a
membership, or rewriting a role row. Deleting an account that still holds roles
fails on the foreign key, so roles are always released through the
last-holder check first.

The entitlement contract is unchanged.
`GET /internal/v1/entitlements/:subject` returns
`{membership_id, membership_status, membership_version, roles}`, and the
snapshot order is the same:

1. a non-expired member relationship;
2. otherwise a pending applicant relationship, returning
   `{applicantId, 'pending', 0, []}`;
3. otherwise an expired member relationship;
4. otherwise `{null, 'none', 0, []}`.

The fields are derived as follows:

- `membership_id` is the member relationship's `id`. The ETL keeps each old
  membership ID.
- `membership_version` is `account.version`. The ETL keeps each old membership
  version.
- `roles` is `member` followed by the account's `account_role` rows in
  alphabetical order, whenever the snapshot is a membership. Today's order is
  whatever `rolesJson` stored, so tokens carry the same roles in a canonical
  order. Consumers already treat roles as a set.

Token roles come from `account_role`, so pending, expired, and disabled members
keep their roles in tokens, as they do today. Authorization never trusts token
roles alone: member-api checks `active_role`, which requires an active
membership.

The admin API still accepts `member` in role lists for compatibility and does
not store it.

`account.version` is bumped by triggers on every change that can alter the
snapshot, and on nothing else:

- the account's email, display name, or person;
- role inserts and deletes;
- member relationship insert, delete, or status change.

Services never write `account.version`. Because the triggers bump it while the
ETL loads rows, the ETL sets every `account.version` once, as its last step, to
carry each legacy counter forward.

The stale-membership check (`id`, `status`, `version`) in member-api
[auth.ts](../../../packages/member-api/src/auth.ts) keeps working unchanged.

### Entities are partitioned between the tenant and Norm

A single `CHECK` partitions entities by collection and by ID:

| Collection | IDs | Managed by |
| --- | --- | --- |
| `_tenant` | `tenant` | Seeded; immutable |
| `_purposes` | `purpose:<slug>` | Seeded; immutable |
| `_contact_topics` | `contact:<slug>` | Contact-routing service |
| Any name starting with a letter | UUIDs, never containing `:`, never `tenant` | Collections API |

An entity never changes its ID or collection (`entity identity is
immutable`), so no row crosses the partition after insert, and nothing
becomes the membership anchor or a purpose. The membership anchor and the
purposes cannot be updated or deleted at all (`system entity is immutable`):
a new meaning is a new purpose.

The collections API already accepts only `^[a-z][a-z0-9_-]{0,63}$`, so tenant
code can never reach Norm's rows. Norm's IDs are readable and stable, so
services and the ETL address them without lookups.

The baseline seeds nine entities:

- `tenant`;
- three purposes: `purpose:directory_listing` and `purpose:marketing`
  (default withdrawn), and `purpose:sale_or_share` (default granted);
- five contact topics: `contact:general`, `sponsorship`, `membership`,
  `events`, and `media`, in their current display order.

### Subscriptions are one relation type

`newsletter_subscriber` and `jobs_email_subscriber` become one relation type,
`subscriber`. A list declares what it is with `dataJson.communication.kind`
(`newsletter` or `jobs_email`), replacing `communication.relationType`.

The account flags `newsletter` and `jobBoardEmail` are derived at read time
from active `subscriber` relationships to lists of each kind. This removes:

- the two `member_profile` columns;
- `syncMembershipCommunicationProjection`;
- the special cases in the list resolver and `readAccountCommunicationFlags`.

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

### Payments are a ledger

`payment` holds one row per provider payment, unique on
`(provider, providerPaymentId)`. SQL forbids deleting a payment and forbids
changing which provider payment a row describes. Status, amount, and owner
remain mutable through reconciliation and merge.

Every provider event that changes a payment is recorded in `event`, with
`idempotencyKey = payment:<provider>:<providerEventId>`. Duplicate webhooks are
therefore rejected by a unique index, not by a lookup.

### One history, one outbox, one job table

- **`event`** replaces `admin_audit`, `person_relationship_event`,
  `person_merge`, and `payment_event`. It is append-only (both update and
  delete raise). It references rows by ID without foreign keys, because history
  outlives the rows it describes. `detailsJson` carries identifiers and coded
  values only, never emails, tokens, message bodies, free text, or other
  personal data. The admin audit API becomes a filtered read over `event`.
- **`outbox`** replaces `email_outbox` and `person_email_outbox`, with four
  kinds. Person recipients are resolved through `deliverable_identifier` at
  send time, so no address is copied into the outbox. A `person_action`
  payload holds the preserved action ID, not a recipient address.
- **`job`** replaces `person_import_job` and
  `communication_reconfirmation_job`, distinguished by `kind`.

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
6. Fold each conflicting source relationship's attributes into its twin
   (`json_patch`, with the target's values winning). This cannot lose an
   opt-out, because an opt-out is recorded in `status`, never only in
   attributes. Today's code writes `suppressionAuthoritative` together with a
   `suppressed` status, and it reads it only for that status.
7. Move the source's non-conflicting, non-governed relationships.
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

The member-api has 20 triggers, named `<table>_<timing>_<event>`. Each
statement in a trigger body enforces one rule:

| Rule | Triggers | Message |
| --- | --- | --- |
| Tenant binding is permanent | `tenant_before_update`, `tenant_before_delete` | `tenant binding is immutable` |
| The membership anchor and purposes are immutable | `entity_before_update`, `entity_before_delete` | `system entity is immutable` |
| An entity never changes its ID or collection | `entity_before_update` | `entity identity is immutable` |
| A relationship never changes type or entity | `relationship_before_update` | `relationship type and entity are immutable` |
| Memberships and applications stay with their person | `relationship_before_update` | `governed relationships cannot move` |
| Approval never reactivates a disabled member | `relationship_before_update` | `disabled membership requires explicit reactivation` |
| Roles are inserted or deleted, never rewritten | `account_role_before_update` | `account roles are insert-only` |
| A role needs a membership | `account_role_after_insert` | `account roles require a membership` |
| Deleting a membership releases its roles | `relationship_after_delete` | — |
| An account with roles moves only between equal memberships | `account_after_update` | `account roles require a matching membership` |
| The last active tenant administrator and contact remain | `relationship_after_update`, `relationship_after_delete`, `account_role_after_delete` | `last active tenant administrator is required`, `last active tenant contact is required` |
| A merge goes from an active person to a different active person | `identifier_before_insert` | `person merge requires active people` |
| Entitlement freshness | `relationship_after_insert`, `relationship_after_update`, `relationship_after_delete`, `account_role_after_insert`, `account_role_after_delete`, `account_after_update` | — |
| History is append-only | `event_before_update`, `event_before_delete` | `event history is append-only` |
| A payment keeps its provider identity and is never deleted | `payment_before_update`, `payment_before_delete` | `payment ledger is append-only` |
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
- one relationship per person, type, and entity;
- one owner per email among `verified` and `suppressed` rows, and globally
  unique non-email identifiers;
- a suppressed email records when it was suppressed;
- JSON-object columns;
- the state machines of `action`, `outbox`, and `job`.

## Old → new mapping

| Today | v1 |
| --- | --- |
| `membership` | `member` relationship to `tenant` (same ID) + `account` + `account_role`; the `member` role and `identityKind` are dropped |
| `membership_application` | `applicant` relationship (same ID); payload in `attributesJson` |
| `member_profile` | `person.displayName` and `attributesJson`; consent relationships; `erasureRequestedAt`; communication flags derived |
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
| `person_relationship` | `relationship`; subscriber types unified; superseded rows become `relationship_merged` events |
| `person_relationship_event` | `event` |
| `person_merge` | `event` (`person_merged`) + a `person` alias identifier on the survivor |
| `person_action` | `action` (IDs kept, so outstanding signed links stay valid) |
| `person_email_outbox` | `outbox` |
| `payment_record` | `payment` |
| `payment_event` | `event` with a payment idempotency key |
| `person_evidence` | `evidence` |
| `person_import_job` | `job` (`kind = 'import'`) |
| `communication_reconfirmation_job` | `job` (`kind = 'reconfirmation'`) |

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
| `session_policy.accessTokenSeconds`, `refreshTokenSeconds` | Deployment values, never read from the database |

Merge leftovers. Today's merge is not atomic and leaves rows on the source
person. The ETL resolves every person ID through `person_merge`, following
chains to the final survivor, and then:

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
  input) and no longer expose `identityKind`.
- **Profile privacy fields** keep their names and meaning; they are read from
  and written to consent relationships and the GPC attribute.
- **List configuration** uses `communication.kind` instead of
  `communication.relationType`. Existing lists are rewritten by the ETL.
- **Relationship APIs** return `subscriber` where they returned
  `newsletter_subscriber` or `jobs_email_subscriber`.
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

The IdP schema already follows Better Auth 1.7.30, and that stays. Two Norm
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

### Step A: release 0.17.1

Release 0.17.1 ships migration 0009 (the cooldown trigger) and an IdP code
change:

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
IdP deploy. Before it runs, the operator records a D1 Time Travel bookmark,
and a read-only pre-flight confirms that:

- `/healthz` reports 0.17.1 or later on every request, so no worker still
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
finds nothing pending. Run from a 0.17.x tree, it would list the old files as
pending and fail at `0001` (`table "user" already exists`), and wrangler
stops at that first failure, so nothing changes.

**Rollback.** The step B rollback script restores the two tables (with their
triggers and index) and the eight migration names, so the fingerprint again
equals 0001–0009 replayed. Its guard requires `d1_migrations` to be exactly
`0001_v1_baseline.sql`. It is supported only while 0.17.1 or later is serving;
returning to 0.17.0 code requires restoring the Time Travel bookmark instead.

### Validator epoch

[validate-d1-migrations.mjs](../../../scripts/validate-d1-migrations.mjs) is a
deployment control, so this change needs its own security review. At the
epoch it:

- replaces its immutable migration hashes and required triggers with the v1
  baselines;
- adds `account_role` to the `DELETE` allowlist, which today holds only
  `member_search`, because deleting a membership releases its roles.
  `app_session` is not needed, because sessions are revoked by `UPDATE`;
- rejects `REPLACE` with
  `/\bREPLACE\s+INTO\b|\bOR\s+REPLACE\b|\bON\s+CONFLICT\s+REPLACE\b/i`.

The member-api ESLint configuration adds a matching `no-restricted-syntax`
rule for SQL string literals.

## Migration and rollout

The member-api moves to a **fresh D1 database** loaded by an ETL. Old databases
are never altered in place, so rollback is a binding change.

### Read-only mode

Release 0.17.1 adds a member-api `MAINTENANCE_READ_ONLY` switch. While it is
on:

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
| The schema fingerprint matches 0001–0014 replayed | Investigate drift |
| Every row has the same `issuer` | — |
| `person.tenantId` is the tenant's ID or `legacy` (the 0011 backfill) | — |
| Every `rolesJson` and `affiliationsJson` is a JSON array, and roles use the known names (including the legacy bracketed format) | Fix the row through the admin API |
| No `shared` `identityKind` | Remove the shared identity |
| At most one membership, application, and profile per person | Merge the people first |
| Every application's subject resolves to at most one person; one without a person gets a new person and account | — |
| No email is `verified` on two people, comparing normalized values across the `legacy:` and current digest formats | Merge the people, or demote one row |
| JSON object columns are objects | Fix the row |
| No personal data in anything mapped to `event`: `admin_audit` details, `person_relationship_event.attributesJson`, `person_merge.reason` (replaced by the coded `admin`), and payment event payloads | Codes only; free text is dropped |
| No entity ID is `tenant` or contains `:`; no tenant collection starts with `_`; every relationship's entity resolves | — |
| Governed sources are `application`, `admin`, or `scim` | — |
| Every custom contact recipient resolves to exactly one eligible account | Fix the route |
| No person holds two relationships to one entity with statuses that differ and are not `pending` with a confirmed twin | An administrator settles each pair in the old database before the window, keeping the opt-out (see below) |
| `app_session` has one issuer, equal to the member-api audience | — |
| No outbox row is `sending` | Wait one lease period after read-only |

What the ETL preserves:

- membership IDs and versions (as the member relationship ID and
  `account.version`), application IDs, action IDs, and payment provider
  identities;
- every `app_session` row, including revoked tombstones; unexpired
  `dpop_replay` keys; and pending outbox rows;
- effective contact routes, materialized as topics; seeded topics absent from
  a configured catalog are deleted.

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
- list membership and counts for every list;
- the `newsletter` and `jobBoardEmail` flags for every account;
- search facets and admin summaries;
- contact recipients for every topic.

### Production window

Per tenant, with explicit confirmation of each production step:

1. Deploy 0.17.1 everywhere, ahead of the window.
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

**Rollback.** Until step 8, rollback rebinds the old database and redeploys
0.17.1, after copying session revocations back the same way, and the
`dpop_replay` keys written only to the new database, so a replay key is never
lost in either direction. After read-only is lifted, v1 holds writes the old
database lacks, so rollback is fix-forward. The old database is kept untouched
until the tenant signs off.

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

A node:sqlite harness validated both baselines. It ran against SQLite 3.54.1
with FTS5 trigram and foreign keys on, and passed 43 of 43 checks. Merges run
as one emulated D1 batch: every statement in one transaction, all or nothing.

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
- 0.17.0 code still behaves after step A. Its only new behavior is a
  fail-closed rejection in the millisecond-boundary race.
- 0.17.1 code (single insert) enforces the cooldown and the rolling limit, and
  reports which limit applies first.

member-api:

- The baseline applies, integrity and foreign keys are clean, and the seeds are
  present in topic order.
- There is at most one trigger per table, timing, and event, each named
  `<table>_<timing>_<event>`.
- The baseline never uses `REPLACE`, and `REPLACE` would bypass the rules.
- The tenant binding is a permanent singleton.
- Entity collections and IDs are partitioned between the tenant and Norm; the
  membership anchor and purposes are immutable, and nothing becomes one.
- Identifiers are normalized: one owner per email among verified and suppressed
  rows, other namespaces are unique, and a suppressed email records when it
  was suppressed.
- The person lifecycle has no merged state; merge aliases go from active to
  active.
- Governed relationship vocabulary, provenance, and placement are enforced.
- Approving an application never reactivates a disabled member.
- Roles need a membership, count only while it is active, are released when it
  is deleted, and move only between memberships of the same status.
- The last tenant administrator and contact are preserved. A contact-only loss
  reports the contact message, and a swap succeeds as grant, then release.
- Another holder, inactive holders, and delegate roles are unconstrained.
- `account.version` tracks every entitlement input and nothing else.
- Event history is append-only and idempotent.
- Payments keep their provider identity and are never deleted.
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

Each rule was also removed from a copy of the baseline to confirm that the
harness notices:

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
4. **Payment scope.** Amount and status remain mutable through reconciliation,
   with each change recorded in `event`. Should refunds and disputes be
   separate rows instead?
5. **Live drift.** The read-only production pre-flight (`d1_migrations` names,
   the structural fingerprint against replay, and the ETL gate counts) has not
   run yet, because the WiD wrangler profile lacks account access.
6. **Topic deletion.** Should deleting a contact topic remove its `handles`
   relationships in the same batch, or require handlers to be removed first?
   The foreign key currently requires the latter.

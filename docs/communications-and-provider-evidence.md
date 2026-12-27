# Communication subscriptions and authoritative audience migration

## Architectural review

Identity remains the stable subject used by the IdP. It links to a canonical
`person` through an `idp` identifier, but a person, email, subscription, or
evidence record does not create login or membership access.

`membership` remains the authorization projection. `member_profile` remains a
compatibility projection for member-account data; `newsletter` and
`jobBoardEmail` are derived, read-only presentations of active list
relationships. They must not be written by profile or application APIs.

Four independent concepts stay separate:

| Concept | Canonical storage | Change authority |
| --- | --- | --- |
| Person | `person` | reviewed source import, IdP linkage |
| IdP email verification | `person_email.status = verified` | Norm identity process only |
| Communication consent | `person_relationship.status` per list | signed action, explicit withdrawal, or approved historical migration |
| Contact deliverability | `person_email_deliverability` | latest provider/current delivery evidence |

HubSpot delivery never makes an email identity-verified.

## Canonical states

Communication relationships use `candidate`, `pending`, `active`,
`unsubscribed`, or `suppressed`. Only `active` relationships are exportable.
A single signed action refers to one relationship: confirm activates that
relationship, cancel withdraws it, and a consumed action is single-use.

## Authoritative audience migration

A one-time, reviewed, immutable package converts approved historical consent
into active relationships. The package is prepared offline from a frozen
provider archive and an approved manifest, then submitted as:

- `POST /v1/admin/audience-migrations` with `{ action: "preview", batch }`;
- `POST /v1/admin/audience-migrations` with `{ action: "apply", previewId }`;
- `GET /v1/admin/audience-migrations/:id` to inspect the job.

Preview performs the exact identity and conflict checks with zero writes and
stores the immutable plan and counts. Apply requires a tenant administrator
and a still-current preview. Repeated apply of the same
`batchKey + packageSha256` is idempotent. The endpoint never sends email.

Identity resolution order:

1. prepared `personId` plus a valid trusted identity hint or coded
   `matchReason`;
2. exact trusted identifier;
3. existing provider object identifier;
4. otherwise an unmatched person is created only when the record is
   explicitly marked `unmatchedCreate`.

Records with multiple possible owners, a verified email owned by another
person, or a provider identifier owned by another person are held out of the
apply set as ambiguous. They never become candidate relationships. A later
repair uses the existing tenant-admin person and relationship tools with a
separate confirmation audit.

Relationship authority: positive authoritative consent creates or updates the
canonical list relationship to `active`; current explicit list unsubscribe
writes `unsubscribed`; current global or delivery suppression writes
`suppressed`; a later existing active, withdrawn, or suppressed state wins over
older historical evidence. Every change records source, observed time, package
ID and hash, the provider evidence reference, and the audit action
`authoritative_audience_migration_applied`.

## Contact deliverability

`person_email_deliverability` is a small indexed projection per
`(issuer, personEmailId, channel)` with statuses `delivered`, `dropped`,
`bounced`, `suppressed`, and `unknown`. A later outcome changes the status;
an older observation never regresses a newer one. The row is never copied to
`person_email.status`, no IdP route reads it, and membership/account merge and
recovery logic must not query it.

## Recipient export

`GET /v1/admin/communications/exports` returns one list-specific CSV. An
audience list exports a person only when:

- the person is active;
- the list relationship is active;
- an email exists;
- identity, email, global, and list suppression are absent; and
- `person_email.status = verified` **or**
  `person_email_deliverability.status = delivered`.

The identity-verified path supports future normal opt-ins; the deliverability
path supports the customer's approved legacy migration. Delivery is presented
as `Delivered by HubSpot`, never as verification.

## Migration and rollback

1. Record a D1 Time Travel bookmark and the deployed Worker release.
2. Apply migrations in immutable order. 0016 adds the deliverability
   projection and the migration job table, then removes the unused
   re-confirmation/campaign tables behind a zero-row guard: the migration
   aborts before dropping anything when any campaign row or campaign action
   exists.
3. Deploy the cleaned-up Worker, SDK, and IdP release.
4. Preview the authoritative package, review the counts and warnings, and
   have a tenant administrator apply it.
5. Export Newsletter and Jobs audiences independently.

A tenant with live re-confirmation data must not apply 0016 as-is: record the
production counts first, and produce a targeted data migration instead of
dropping evidence. Roll back the Worker before using D1 recovery; the new
tables are additive and forward-only. Do not edit published migration history.

## Operator workflow

Provider data is prepared offline into a reviewed package with an authority
block (package ID, SHA-256, approver, approval reference). A delegate cannot
preview or apply: both operations are tenant-admin-only. Ambiguous records are
excluded from apply and listed in the preview warnings. There is no generic
evidence-review queue; imported records are preapproved or excluded, never
pending.

Audit details contain action, list, counts, package identifiers, and raw
references. They do not contain tokens, raw contact payloads, or provider
credentials.

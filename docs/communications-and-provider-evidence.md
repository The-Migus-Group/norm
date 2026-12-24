# Communication subscriptions and provider evidence

## Architectural review

Identity remains the stable subject used by the IdP. It links to a canonical
`person` through an `idp` identifier, but a person, email, subscription, or
evidence record does not create login or membership access.

`membership` remains the authorization projection. `member_profile` remains a
compatibility projection for member-account data; `newsletter` and
`jobBoardEmail` are derived, read-only presentations of active list
relationships. They must not be written by profile or application APIs.

Existing `norm_entity`, `person_relationship`, `person_relationship_event`,
`person_action`, `person_email`, and `person_identifier` records already provide
the communication lifecycle. The only schema additions are append-only
`person_evidence`, provider-neutral import job state, and reconfirmation job
state. HubSpot semantics end at its adapter: after import, Norm stores
normalized evidence and uses relationship states and email suppression rules.

The legacy newsletter routes remain compatibility adapters. New behavior uses
configured communication-list entities and generic list routes. Provider APIs,
credentials, and CSV reconciliation stay server-side; the frontend receives
typed summaries and downloads recipient exports without interpreting evidence.

## Canonical states

Communication relationships use `candidate`, `pending`, `active`,
`unsubscribed`, or `suppressed`. Only `active` relationships with a verified
email are exportable. Import evidence can create `candidate` or `suppressed`
state; it can never create `active` state.

Suppression evidence from unsubscribe, global unsubscribe, bounce, quarantine,
or spam reports takes precedence over candidate evidence. Re-importing the
same provider object and observation is idempotent by fingerprint. A signed
confirmation is the only operation that may intentionally reactivate a
suppressed relationship, and the action that proves it must have been created
after the suppression was recorded.

## Migration and rollback

1. Apply the additive evidence and job migration.
2. Repair both compatibility profile projections from active relationships.
3. Deploy generic communication routes and the read-only profile boundary.
4. Convert application opt-ins to `newsletterRequested` and
   `jobsEmailRequested`; do not promote them during approval.
5. Import provider evidence as candidates and suppressions, then review
   ambiguous matches.
6. Run bulk reconfirmation previews, confirm scope, and then execute.
7. Export newsletter and Jobs audiences independently.
8. Remove legacy writable SDK fields only after compatibility callers migrate.

Rollback is a code rollback with the additive tables left in place. No
rollback migration drops evidence, relationship events, or import jobs. If
read-only profile projections need temporary compatibility, derive them from
the graph rather than restoring payload-based writes.

## Operator workflow

Provider data is submitted to the provider-neutral evidence-import endpoint
with a provider name and normalized contact facts. The HubSpot adapter accepts
contact IDs, normalized email, display name, segment memberships, recipient
history, subscription status/history, and suppression facts. Norm does not
need or retain HubSpot credentials.

For a candidate import:

1. Start or repeat an import job.
2. Inspect candidate and suppression summaries by provider and source.
3. Review ambiguous matches without automatically merging people.
4. Preview a reconfirmation selection and verify excluded suppressions.
5. Execute with explicit confirmation.
6. Inspect queued and failed counts, then retry failures.
7. Export each confirmed list separately.

Audit details contain action, list, counts, and identifiers. They do not
contain tokens, raw contact payloads, or provider credentials.

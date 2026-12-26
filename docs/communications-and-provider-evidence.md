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
`person_action`, `person_email`, and `person_identifier` records provide the
communication lifecycle. Append-only `person_evidence` now carries list scope,
match basis, confidence, and review state. Provider import jobs and asynchronous
reconfirmation campaign tables retain bounded, resumable progress without
changing the 0.17 records. HubSpot semantics end at its adapter: after import,
Norm stores normalized evidence and uses relationship states and email
suppression rules.

The legacy newsletter routes remain compatibility adapters. New behavior uses
configured communication-list entities and generic list routes. Provider APIs,
credentials, and CSV reconciliation stay server-side; the frontend receives
typed summaries and downloads recipient exports without interpreting evidence.

## Canonical states

Communication relationships use `candidate`, `pending`, `active`,
`unsubscribed`, or `suppressed`. Only `active` relationships with a verified
email are exportable. Import evidence can create `candidate` or `suppressed`
state; it can never create `active` state.

Suppression evidence from global unsubscribe, bounce, quarantine, or spam
reports takes precedence over candidate evidence. A list-specific historical
unsubscribe does not override a later signed active state, while a current
authoritative unsubscribe remains explicit. Re-importing the same provider
object, list, observation, and value is idempotent by fingerprint. A signed
confirmation is the only operation that may intentionally reactivate an
eligible relationship, and its action must remain live and unsuperseded.

## Migration and rollback

1. Record a D1 Time Travel bookmark and the deployed Worker release.
2. Apply migrations 0011 through 0015 in immutable order; 0015 is additive and
   has no data or email side effects.
3. Deploy generic communication routes and the read-only profile boundary.
4. Convert application opt-ins to `newsletterRequested` and
   `jobsEmailRequested`; do not promote them during approval.
5. Import a prepared, reviewed mapping as list-scoped evidence. Unverified
   email-only matches remain separate review candidates.
6. Run a server-selected campaign preview, verify scope and exclusions, and
   have a tenant administrator execute the immutable snapshot.
7. Let scheduled processing handle bounded chunks, inspect progress, and retry
   transient rows only.
8. Confirm selected lists with an explicit signed intent, or decline all.
9. Export newsletter and Jobs audiences independently.

Rollback the Worker before restoring D1. A rolled-back Worker must not depend
on new campaign columns or tables. No rollback migration drops evidence,
relationship events, import jobs, or campaign history. Prefer forward-only
repair and the existing tenant recovery process. If read-only profile
projections need temporary compatibility, derive them from the graph rather
than restoring payload-based writes.

## Operator workflow

Provider data is submitted to the provider-neutral evidence-import endpoint
with a provider name, batch key, and normalized list facts. A reviewed canonical
`personId` is accepted only by a tenant administrator and audited as a reviewed
mapping. A prepared `personId` without identity hints must include a coded
`matchReason`; a bare `personId` with no hint or reason is rejected and writes
nothing. Exact trusted identifiers, provider IDs, and unique verified email
ownership can resolve automatically; unverified or ambiguous email proposals do
not. The HubSpot adapter accepts the 0.17 contact shape and retains its
compatibility response. Norm does not need or retain HubSpot credentials.

For a candidate import:

1. Start or repeat an import job.
2. Inspect list, overlap, identity, email, provider, and batch summaries.
3. Review masked detail and explicitly map candidate evidence when needed.
4. Preview a server-selected reconfirmation campaign and verify exclusions.
5. Have a tenant administrator execute; a delegate cannot start production
   sends.
6. Inspect per-person progress and failure classes, then retry transient rows.
7. Accept only one signed `update_preferences` or `decline_all` action.
8. Export each confirmed list separately.

Audit details contain action, list, counts, and identifiers. They do not
contain tokens, raw contact payloads, or provider credentials.

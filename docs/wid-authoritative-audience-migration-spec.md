# Norm replacement specification: authoritative WiD audience migration

Target release: the next breaking Norm cleanup release after 0.18.

## Purpose

Replace the unused 0.17/0.18 evidence review and re-consent architecture with a
small, auditable, one-time migration path that:

1. converts the customer's approved historical consent into authoritative
   active communication relationships;
2. preserves current unsubscribe, bounce, quarantine, and spam suppression;
3. records HubSpot's latest delivery outcome as communication deliverability,
   not identity verification; and
4. exports independent Newsletter and Jobs Email audiences.

This is a cleanup/replacement specification. It is not a request to preserve
the re-consent implementation and add another layer.

Backward compatibility for the 0.17/0.18 evidence, review, and campaign APIs is
not required. The supported WiD caller surface did not use them. Do not keep
deprecated aliases, no-op adapters, dormant feature flags, or parallel request
models for those APIs.

The 0.16-to-0.18 change added approximately 14,399 lines across the Norm
repository. This specification is intentionally designed to remove most of
that surface, not rename it and leave it present.

## Production usage fact

For WiD, the only exercised production behavior is:

- sign-in;
- membership application submission; and
- membership application approval.

No WiD production user has:

- completed provider evidence review;
- run a re-confirmation campaign;
- consumed a multi-list communication-preference action;
- relied on candidate/suppression administration APIs; or
- used a 0.18 re-consent import.

Before removing any deployed tables or routes, Norm must execute read-only
guard checks and assert that no WiD production row makes this assumption false.
If the counts are non-zero, stop and provide a targeted data migration instead
of deleting records.

Also verify no other deployed tenant or maintained SDK caller depends on the
routes before a repository-wide deletion. If one exists, do not retain the
engine for WiD's convenience: stop and produce a separate consumer migration.

## Final product model

Keep four independent concepts:

| Concept | Canonical storage | Change authority |
| --- | --- | --- |
| Person | `person` | reviewed source import, IdP linkage |
| IdP email verification | `person_email.status = verified` | Norm identity process only |
| Communication consent | `person_relationship.status` per list | signed action, explicit withdrawal, or approved historical migration |
| Contact deliverability | new email-deliverability projection | latest provider/current delivery evidence |

Do not collapse these concepts. HubSpot delivery never makes an email
identity-verified.

## What must remain

Retain:

- OIDC sign-in and membership authorization;
- membership application submission and approval;
- canonical `person`, `person_email`, `person_identifier`, `norm_entity`, and
  `person_relationship` storage;
- the existing single-list subscription and withdrawal lifecycle only if WiD
  explicitly retains self-service communication controls;
- relationship events and audit;
- existing membership/profile projections derived from active relationships;
- the `newsletters` and `communication_lists` collection contract;
- list-specific recipient export;
- the outbox and signed action machinery for ordinary single-list requests.

Do not remove the original corpus/migration tables or source relationships.
They are production evidence and remain recoverable.

The single-list lifecycle is conditional, not an assumed dependency. If WiD
removes the public Newsletter/Jobs controls and the corresponding application
checkboxes, also remove:

- `newsletterRequested`;
- `newsletterListId`;
- `newsletterListCollection`;
- `jobsEmailRequested`;
- `jobsEmailListId`;
- `jobsEmailListCollection`;
- membership-application communication-intent processing;
- `subscribe`/`unsubscribe`, request/resend/withdraw routes and SDK methods;
- `person_action` and `person_email_outbox` only after verifying no other
  Norm feature uses them; and
- the WiD public audience form and communication-confirmation route.

The membership application itself and its approval trigger remain unchanged.

## What to remove or replace

The following 0.17/0.18 work is unused in WiD and must not remain as a second
implementation alongside the authoritative migration.

## 1. Remove the re-confirmation campaign subsystem

Delete:

- `packages/member-api/src/communication-campaigns.ts`;
- campaign registration from `communications.ts`;
- `processCommunicationCampaignBatch()` from the scheduled Worker;
- campaign tests and campaign-specific test fixtures;
- the campaign-specific IdP email variant;
- campaign SDK types and methods; and
- campaign documentation.

Also remove the 0.18 `docs/wid-0.18-reconsent-spec.md`. Replace it with this
specification; do not retain conflicting customer instructions in the
repository.

Remove routes:

- `POST /v1/admin/communications/reconfirmation-campaigns`;
- `GET /v1/admin/communications/reconfirmation-campaigns/:id`;
- `POST /v1/admin/communications/reconfirmation-campaigns/:id/retry`;
- `POST /v1/admin/communications/reconfirmation-campaigns/:id/cancel`;
- `/v1/admin/communications/campaigns` aliases.

Remove SDK methods:

- `adminPreviewReconfirmationCampaign`;
- `adminExecuteReconfirmationCampaign`;
- `adminReconfirmationCampaign`;
- `adminRetryReconfirmationCampaign`;
- `adminCancelReconfirmationCampaign`;
- `ReconfirmationCampaign`;
- `ReconfirmationCampaignSelection`.

## 2. Remove the older explicit-person re-confirmation subsystem

Delete the 0.17:

- `communication_reconfirmation_job` runtime use;
- `adminPreviewReconfirmation`;
- `adminExecuteReconfirmation`;
- `adminReconfirmation`;
- `adminRetryReconfirmation`;
- candidate-selection query and action issuance;
- `admin_reconfirmation` relationship-source logic; and
- related SDK types/methods.

Remove routes:

- `POST /v1/admin/communications/reconfirmations`;
- `GET /v1/admin/communications/reconfirmations/:id`;
- `POST /v1/admin/communications/reconfirmations/:id/retry`.

## 3. Replace generic candidate review

Delete:

- `/v1/admin/communications/candidates`;
- `/v1/admin/communications/suppressions`;
- `/v1/admin/communications/reconciliation`;
- `/v1/admin/evidence/:id/review`;
- candidate/suppression list SDK methods and types; and
- the identity-review UI contract built around
  `unverified_email_review`.

The replacement migration is reviewed as a complete immutable package before
apply. Ambiguous records are held out of the apply set; they do not become
candidate relationships and do not acquire a review queue in the live
database.

If an ambiguous record needs a later repair, use the existing explicit
tenant-admin person and relationship tools with a separate confirmation audit.
Do not restore a generic evidence-review subsystem.

## 4. Replace provider evidence import

Delete:

- `adminImportEvidence` and `HubSpotEvidenceImport`;
- `adminImportCommunicationEvidence` and
  `CommunicationEvidenceImport`;
- automatic candidate-person creation from provider evidence;
- candidate/suppression state inference from provider evidence;
- the 0.18 `communication-evidence.ts` module; and
- generic import/review APIs that accept arbitrary live provider evidence.

Replace them with one operation:

- `adminPreviewAudienceMigration`;
- `adminApplyAudienceMigration`;
- `adminAudienceMigrationJob`.

The replacement is for a reviewed, one-time authoritative package, not
arbitrary provider synchronization.

Replace `communications.ts` with two clear surfaces:

- ordinary single-list communication lifecycle, if retained; and
- authoritative audience migration, preview, and export.

Do not leave the old provider import branches, candidate-state helpers,
suppression-review helpers, and communication-reconciliation registration in
the same module behind dead branches.

## 5. Restore single-list action semantics

Remove:

- `selectionIntent`;
- `update_preferences`;
- `decline_all`;
- multi-relationship selected-ID confirmation;
- multi-list purpose
  `confirm_communication_preferences`;
- action-preview choices used for bulk selection;
- campaign ID on `person_action`; and
- the multi-list recipient choice UI behavior in WiD.

Restore:

- one action refers to one relationship;
- confirm activates that relationship;
- cancel withdraws that relationship;
- a signed action is single-use; and
- normal public/member list requests continue to use this lifecycle.

The existing recipient confirmation page should revert to a simple signed
single-list confirmation. Do not keep an unused multi-list branch “just in
case.”

## 6. Remove the campaign-specific schema after a guard check

Apply a cleanup migration only after read-only assertions prove these rows are
empty for the tenant:

```sql
SELECT COUNT(*) FROM communication_reconfirmation_job;
SELECT COUNT(*) FROM communication_reconfirmation_campaign;
SELECT COUNT(*) FROM communication_reconfirmation_campaign_person;
SELECT COUNT(*) FROM person_action WHERE campaignId IS NOT NULL;
```

If every count is zero:

- drop `communication_reconfirmation_campaign_person`;
- drop `communication_reconfirmation_campaign`;
- drop `communication_reconfirmation_job`;
- drop the campaign indexes; and
- remove `person_action.campaignId` by a tested table reconstruction or
  supported D1 `DROP COLUMN` operation after dropping its index.

If any count is non-zero, abort. Produce a tenant-specific migration report
before deleting anything.

Do not rewrite or delete the 0014/0015 migration files. Migrations are
immutable. Add 0016 or a later cleanup migration. For fresh installs, the
cleanup migration still runs after the old tables are created; that is less
elegant than a squashed baseline, but it is safe and reversible. Do not edit
published migration history.

## 7. Keep useful 0014/0015 pieces

Do not remove useful generic storage merely because it was introduced in the
same release:

- keep `person_evidence` for immutable source facts;
- keep list-scope `listCollection` and `listId`;
- keep `matchBasis`;
- keep `person_import_job` as an audit/job record; and
- keep stable evidence fingerprints.

Replace their runtime semantics:

- imported evidence is either preapproved or excluded, not pending/review;
- candidate counts are no longer part of the authoritative import response;
- `reviewStatus` values are not exposed as a live operator queue; new records
  are written as `approved` only;
- no generic candidate relationship is created from an evidence fact.

These structures are reused for audit/provenance, not for a second consent
workflow.

## Replacement authoritative migration contract

## Types

```ts
type AudienceMigrationAuthority = {
  kind: "approved_historical_migration";
  packageId: string;
  packageSha256: string;
  approvedBy: string;
  approvalReference: string;
};

type AudienceMigrationRecord = {
  provider: "hubspot" | "silkstart" | string;
  externalObjectId?: string;
  personId?: string;
  identityHints?: Array<{
    namespace: string;
    externalId: string;
  }>;
  matchReason?: string;
  email: string;
  displayName?: string;
  observedAt: string;
  relationships: Array<{
    listCollection: string;
    listId: string;
    status: "active" | "unsubscribed" | "suppressed";
    source: string;
    observedAt: string;
  }>;
  deliverability: {
    status: "delivered" | "dropped" | "bounced" | "suppressed" | "unknown";
    lastDeliveredAt?: string;
    observedAt: string;
  };
  globalUnsubscribed: boolean;
  rawReference: string;
};

type AudienceMigrationBatch = {
  authority: AudienceMigrationAuthority;
  provider: string;
  sourceReference: string;
  batchKey: string;
  records: AudienceMigrationRecord[];
};
```

```ts
type AudienceMigrationPreview = {
  packageId: string;
  packageSha256: string;
  people: {
    existingUnique: number;
    unmatchedCreate: number;
    ambiguousExcluded: number;
    noEmailExcluded: number;
  };
  relationships: Array<{
    listCollection: string;
    listId: string;
    activate: number;
    unsubscribe: number;
    suppress: number;
  }>;
  deliverability: {
    delivered: number;
    dropped: number;
    bounced: number;
    suppressed: number;
    unknown: number;
  };
  warnings: string[];
};
```

## API

Add:

```text
POST /v1/admin/audience-migrations
GET  /v1/admin/audience-migrations/:id
```

Request actions:

```ts
{ action: "preview", batch: AudienceMigrationBatch }
{ action: "apply", previewId: string }
```

Do not add campaign, candidate, evidence-review, retry, or confirmation
endpoints.

Responsibilities:

- preview performs the exact identity and conflict checks with zero writes;
- apply requires a tenant administrator and a still-current preview;
- repeated apply of the same `batchKey + packageSha256` is idempotent;
- a partial failure is reported by immutable batch/job state and can be retried
  safely by the same input; and
- the endpoint never sends email.

## Identity rules

Resolve in this order:

1. prepared `personId` plus a valid trusted identity hint or explicit coded
   `matchReason`;
2. exact trusted identifier;
3. existing provider object identifier; and
4. otherwise create an unmatched person only when the package explicitly marks
   that record `unmatchedCreate`.

Reject from apply:

- multiple possible person owners;
- a verified email owned by another person;
- a provider identifier owned by another person;
- missing required consent source;
- an expired/stale preview; or
- package/entity fingerprint mismatch.

Never use delivery as an identity match. Never merge from email alone.

## Relationship authority rules

For an approved migration record:

- positive authoritative consent creates or updates the canonical list
  relationship to `active`;
- current explicit list unsubscribe writes `unsubscribed`;
- current global or delivery suppression writes `suppressed`;
- a later existing active relationship event wins over older historical
  evidence;
- a later existing withdrawal/suppression wins over the migration;
- ambiguous identities create no relationship; and
- the historical legacy-list relationship remains unchanged.

Each relationship change writes:

- source;
- observed time;
- package ID/hash;
- provider evidence reference; and
- explicit audit action
  `authoritative_audience_migration_applied`.

## Contact deliverability

Add one small indexed projection:

```sql
person_email_deliverability (
  id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  personEmailId TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'communication',
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  lastDeliveredAt TEXT,
  lastOutcomeAt TEXT NOT NULL,
  observedAt TEXT NOT NULL,
  externalObjectId TEXT,
  sourceReference TEXT NOT NULL,
  UNIQUE (issuer, personEmailId, channel)
);
```

Allowed statuses:

- `delivered`;
- `dropped`;
- `bounced`;
- `suppressed`; and
- `unknown`.

Required behavior:

- HubSpot `DELIVERED` as the latest relevant event creates `delivered`;
- a later bounce/drop/suppression changes the status;
- a current hard bounce, quarantine, spam complaint, or global opt-out sets
  `suppressed`;
- the row is never copied to `person_email.status`;
- no IdP route reads it; and
- membership/account merge and recovery logic must not query it.

## Recipient export

Keep `GET /v1/admin/communications/exports`, but replace its policy.

For an audience list, select:

```text
active person
AND active list relationship
AND email exists
AND NOT identity/email/global/list suppression
AND (
  person_email.status = verified
  OR person_email_deliverability.status = delivered
)
```

The identity-verified path supports future normal opt-ins. The deliverability
path supports the customer's approved legacy migration.

The response is one list-specific CSV. Do not include pending/candidate
relationships.

Do not expose deliverability as “verified” in the UI. Label it:

> Delivered by HubSpot

## Scheduled worker cleanup

Remove campaign processing from the scheduled handler.

Retain only:

- replay cleanup;
- ordinary single-list action/outbox flushing only if WiD retains
  self-service subscription controls; and
- unrelated scheduled work.

Do not retain cron branches that only wake to inspect campaign tables.

## SDK cleanup

The next SDK must remove:

- `HubSpotEvidenceContact`;
- `HubSpotEvidenceImport`;
- `CommunicationEvidenceImport`;
- `CommunicationCandidate`;
- `CommunicationSuppression`;
- `CommunicationReconciliationSummary`;
- `CommunicationReconciliationItem`;
- `ReconfirmationCampaignSelection`;
- `ReconfirmationCampaign`;
- evidence candidate/suppression/review methods; and
- re-confirmation campaign methods.

Add only:

- `AudienceMigrationBatch`;
- `AudienceMigrationPreview`;
- `AudienceMigrationJob`;
- `adminPreviewAudienceMigration`;
- `adminApplyAudienceMigration`;
- `adminAudienceMigrationJob`;
- `CommunicationRecipientExport` extended with consent/deliverability counts.

Keep:

- `communicationLists`;
- `communicationState` only if self-service controls remain;
- ordinary request/resend/withdraw methods only if self-service controls
  remain;
- normal single-list `confirmAction` only if self-service controls remain;
- admin recipient export;
- person/relationship administration.

## WiD application cleanup implied by this change

Remove or revert:

- package import/review/campaign sections added to `/admin/newsletter`;
- campaign preview, execution, retry, and cancellation UI;
- `src/lib/communication-evidence-package.ts`;
- multi-list checkbox behavior in
  `engagement-confirmation.tsx`;
- “recovery” and “re-consent” copy; and
- campaign-specific tests/docs;
- the 0.18 audience preparation package format and provider-neutral candidate
  payloads; and
- the obsolete `docs/admin-audiences-ui-proposal.md` and
  `docs/norm-reconsent-workflow-proposal.md`.

The WiD application commit that added the 0.18 recovery UI must be cleaned in
the same release. A separate unused page or dead helper is not an acceptable
temporary state.

Replace the UI with:

- authoritative migration package validation;
- preview counts;
- one tenant-admin “Apply historical consent” action;
- 42-person identity review only where needed;
- delivery state and “Delivered by HubSpot” labels;
- separate Newsletter and Jobs exports; and
- no email-send monitor.

Normal public or member single-list sign-up/withdrawal remains only if the WiD
product explicitly retains those controls. It must be a product decision, not
a compatibility accident. If the controls are removed from WiD, remove the
corresponding `subscribe`, `unsubscribe`, request, resend, withdraw,
`person_action`, and `person_email_outbox` communication code in the same
cleanup instead of retaining unused infrastructure.

## Migration of existing WiD data

Use the current frozen archive and reviewed SilkStart manifest to build the
authoritative package:

- 3,904 distinct affirmative Newsletter contacts before suppression;
- 3,774 distinct affirmative Jobs contacts before suppression;
- 2,690 Newsletter active-consent targets;
- 2,670 Jobs active-consent targets;
- 2,406 Newsletter contacts with latest HubSpot `DELIVERED`;
- 2,391 Jobs contacts with latest HubSpot `DELIVERED`;
- 2,387 latest-delivered on both; and
- 42 ambiguous identities to exclude/hold for review.

The operator UI and tests may use these as reviewed expectations, not
hard-coded production logic.

## Cleanup validation

Before release:

1. Record production counts for every table to be removed.
2. Assert re-confirmation/campaign counts are zero.
3. Assert no active `person_action.campaignId`.
4. Assert no future application code calls removed SDK methods.
5. Remove dead imports, tests, schemas, docs, and routes in the same change.
6. Compare the remaining route count/SDK size to 0.18.
7. Run `knip`/quality checks and fail on unused public exports.
8. Run migration upgrade on a copy of WiD 0.18 production.
9. Verify sign-in, membership application, and approval are unchanged.
10. Verify no mail is sent during upgrade or authoritative import.

## Acceptance criteria

The replacement is complete when:

1. No candidate, evidence-review, re-confirmation, or campaign route exists in
   the public SDK/member API.
2. No campaign-specific Worker branch, email template, or action semantics
   remains.
3. The old campaign tables can be removed safely after zero-row guards pass.
4. A frozen authoritative package can preview and apply idempotently.
5. Historical positive evidence activates only the two selected list
   relationships.
6. Current suppression wins.
7. HubSpot delivery creates contact deliverability, never identity
   verification.
8. Recipient export accepts identity verification or current HubSpot delivery.
9. Existing sign-in, membership application, and application approval pass
   their regression tests unchanged.
10. Future single-list subscription/withdrawal continues to work.
11. The Norm SDK and docs expose the replacement surface only.
12. The WiD admin does not present any re-consent or campaign language.

## Non-goals

Do not:

- keep a dormant re-confirmation engine for future use;
- maintain two evidence-import APIs;
- retain a second candidate/review workflow;
- verify IdP ownership from provider delivery;
- send any communication during the authoritative import;
- merge people by email alone;
- alter membership/application state;
- rewrite the original migration;
- or remove the ordinary single-list lifecycle used by future sign-up and
  withdrawal.

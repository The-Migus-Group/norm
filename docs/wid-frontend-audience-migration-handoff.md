# Frontend cleanup spec: authoritative audience migration

This is the WiD application (frontend) change list required by
[`docs/wid-authoritative-audience-migration-spec.md`](./wid-authoritative-audience-migration-spec.md),
which the Norm platform change replaces in the same release. The backend no
longer ships the 0.17/0.18 evidence-review and re-consent surfaces; the
frontend must not keep any UI, route, copy, helper, or API call that depends on
them. Backward compatibility for those APIs is intentionally absent.

Norm version target: the next breaking Norm release after 0.18.

## 1. Remove entirely

Delete these features and every file, route, and test that only serves them.
Do not keep deprecated aliases, dormant feature flags, or dead helpers for
them "just in case."

- The package import/review/campaign sections added to `/admin/newsletter`.
- Campaign preview, execution, retry, and cancellation UI.
- `src/lib/communication-evidence-package.ts`.
- The 0.18 audience preparation package format and the provider-neutral
  candidate payloads that supported it.
- "recovery" and "re-consent" copy and any email-send monitor.
- Campaign-specific tests and documentation.
- The obsolete proposal docs
  `docs/admin-audiences-ui-proposal.md` and
  `docs/norm-reconsent-workflow-proposal.md` if the WiD repository still
  carries copies.

The WiD application commit that added the 0.18 recovery UI must be cleaned in
the same release. A separate unused page or dead helper is not an acceptable
temporary state.

## 2. SDK surface that no longer exists

The next `@the-migus-group/norm-sdk` removes the following client methods and
types. Remove every import, call site, and type reference:

### Methods

- `adminImportEvidence`
- `adminImportCommunicationEvidence`
- `adminEvidenceImport`
- `adminEvidenceImports`
- `adminReviewEvidence`
- `adminCommunicationCandidates`
- `adminCommunicationSuppressions`
- `adminCommunicationSummary`
- `adminCommunicationReconciliation`
- `adminPreviewReconfirmation`
- `adminExecuteReconfirmation`
- `adminReconfirmation`
- `adminRetryReconfirmation`
- `adminPreviewReconfirmationCampaign`
- `adminExecuteReconfirmationCampaign`
- `adminReconfirmationCampaign`
- `adminRetryReconfirmationCampaign`
- `adminCancelReconfirmationCampaign`

### Types

- `HubSpotEvidenceContact`
- `HubSpotEvidenceImport`
- `CommunicationEvidenceImport`
- `CommunicationEvidenceIdentifier`
- `CommunicationEvidenceRecord`
- `CommunicationListEvidence`
- `CommunicationCandidate`
- `CommunicationSuppression`
- `CommunicationQueryOptions`
- `CommunicationReconciliationSummary`
- `CommunicationReconciliationItem`
- `CommunicationReconfirmationJob`
- `EvidenceImportJob`
- `ReconfirmationCampaign`
- `ReconfirmationCampaignSelection`

## 3. SDK surface that changed

- `confirmAction(token)` is now single-use and single-relationship. The
  `selectedRelationshipIds` and `selectionIntent` parameters are removed; the
  backend rejects such payloads with `400 invalid_request`. Each confirmation
  link refers to exactly one list relationship.
- `previewAction(token)` still returns `choices`, but it contains at most one
  choice now. The multi-list checkbox behavior in
  `engagement-confirmation.tsx` must be removed; the recipient confirmation
  page reverts to a simple signed single-list confirm (or cancel) action with
  no `update_preferences`/`decline_all` intent picker.
- `CommunicationRecipientExport` now reports
  `identityVerifiedCount` and `deliveredByProviderCount`, and each recipient
  carries a `basis` of `"verified"` or `"delivered_by_provider"`.

## 4. New SDK surface for the replacement workflow

The authoritative migration is operated by a tenant administrator against a
reviewed, frozen package. The frontend exposes:

- `adminPreviewAudienceMigration(batch: AudienceMigrationBatch): Promise<AudienceMigrationJob>`
- `adminApplyAudienceMigration(previewId: string): Promise<AudienceMigrationJob>`
- `adminAudienceMigrationJob(jobId: string): Promise<AudienceMigrationJob>`

with types `AudienceMigrationAuthority`, `AudienceMigrationBatch`,
`AudienceMigrationRecord`, `AudienceMigrationRelationship`,
`AudienceMigrationPreview`, and `AudienceMigrationJob`.

The admin UI built on them is:

1. authoritative migration package validation (the authority block: package
   ID, SHA-256, approver, approval reference — plus per-record identity
   hints, per-list consent, and latest delivery outcome);
2. preview counts (existing people, unmatched creates, ambiguous exclusions,
   per-list activate/unsubscribe/suppress counts, deliverability counts, and
   warnings);
3. one tenant-admin "Apply historical consent" action;
4. a 42-person identity review surface only for the records the preview
   excluded as ambiguous — repaired through the existing tenant-admin person
   and relationship tools with a separate confirmation audit, never through a
   restored evidence-review queue;
5. delivery state shown with the label **Delivered by HubSpot**;
6. separate Newsletter and Jobs Email exports;
7. no email-send monitor.

Notes on behavior the UI must reflect:

- Preview performs zero data writes and stores an immutable plan valid for
  24 hours. Applying a stale preview returns
  `409 audience_migration_conflict`.
- Re-previewing the same `batchKey + packageSha256` returns the stored job;
  submitting *different* package content under the same batch key is a 409.
- Re-applying the same reviewed package is idempotent; a job ends `completed`
  or `failed` with per-record `failedRecords` in `details`.
- Ambiguous records are excluded from apply and listed in
  `preview.warnings`; they never become a candidate queue.
- The operation sends no email. The apply is tenant-admin-only; delegates
  receive `403`.

## 5. Product decision required before removing self-service controls

Normal public/member single-list sign-up and withdrawal still work. Whether
WiD keeps the public Newsletter/Jobs controls and the membership-application
checkboxes is a product decision, not a compatibility accident:

- If WiD **retains** them, the `subscribe`/`unsubscribe`,
  `requestNewsletterSubscription`, `resendNewsletterConfirmation`,
  `withdrawNewsletterSubscription`, `communicationState`,
  `requestCommunicationSubscription`, `resendCommunicationConfirmation`,
  `withdrawCommunicationSubscription`, and `confirmAction` surfaces continue
  to work unchanged.
- If WiD **removes** them, delete the corresponding forms, settings panels,
  application checkboxes (`newsletterRequested`, `jobsEmailRequested`, and
  their list fields), and any call sites in the same cleanup, and notify Norm
  so the backend can remove the corresponding `person_action`/`person_email_outbox`
  communication code in the same release.

If you remove them without telling the backend team, dead backend
infrastructure will remain deployed.

## 6. Acceptance checklist

1. No frontend code references any method or type from §2.
2. No route, menu item, modal, or copy mentions campaigns, re-confirmation,
   re-consent, recovery, evidence review, candidates, suppressions, or
   reconciliation summaries.
3. The engagement confirmation page is a simple single-list confirm/cancel
   with no multi-select behavior.
4. The admin audience page offers package validation, preview counts, one
   apply action, the 42-person ambiguity review path, "Delivered by HubSpot"
   labels, and separate Newsletter/Jobs exports — nothing else.
5. The self-service controls decision from §5 is recorded and its removals
   (if any) are complete in the same release.
6. Frontend tests no longer cover removed features and cover the new admin
   audience surface instead.

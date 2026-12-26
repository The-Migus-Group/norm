# Norm 0.18 specification: audience evidence reconciliation and bulk re-consent

## Purpose

Implement the Norm 0.18 capabilities required to let Women in Identity (`wid`)
reconcile its completed SilkStart migration with a read-only HubSpot evidence
archive, then run an auditable bulk re-consent campaign for two independent
communication audiences:

- Monthly Newsletter;
- Sponsor Job Board emails.

The result must be safe for the existing production database. Norm 0.18 must
not replay, delete, reinterpret, or rewrite the original production corpus
migration. It must not change membership authorization or IdP state merely
because historical marketing evidence was imported.

This specification is tenant-agnostic in the Norm implementation. WiD
is the first consumer and the acceptance target.

## Current production state

The WiD production member API is on Norm 0.17.0. Before the proposed 0.18 work:

- The production corpus migration is complete and already contains:
  - 2,380 reviewed corpus people;
  - 2,375 person emails imported as unverified;
  - 5,440 source identifiers;
  - 3,864 relationships;
  - 2,278 membership relationships.
- 1,344 historical SilkStart newsletter relationships remain on the historical
  `lists/wid-general-members-list` entity:
  - 1,306 pending;
  - 38 unsubscribed.
- Those relationships carry `consentEvidence: legacy_stale_projection`.
  They are evidence, not active consent.
- Existing active members are linked to canonical people through approved
  stable identity evidence, and current IdP/membership state is separately
  authoritative.
- Production HubSpot reconciliation has not been imported into Norm.
- The initial corpus migration must never be rerun as a response to this work.

## Production effect at a glance

| Operation/event | Effect required in 0.18 |
| --- | --- |
| Deploy/upgrade 0.18 | Schema and routes only; no person, membership, relationship, verification, or mail side effects |
| Import a prepared HubSpot/SilkStart evidence batch | Add evidence and at most candidate/suppressed list state; no active consent and no membership/IdP changes |
| Reuse an existing corpus person | Attach evidence by reviewed mapping/trusted identifier; preserve the person ID, identifiers, memberships, and historical relationships |
| Import an unmatched contact | Create a review-required candidate person and unverified email; do not merge or send automatically |
| Existing public/member list request | Preserve 0.17 behavior: request creates pending confirmation state |
| New membership application | Preserve 0.17 behavior: application remains pending; requested list relationships are pending and approval does not activate them |
| Recipient confirms a campaign | Verify the action email, activate only selected relationships, and update derived profile projections |
| Recipient selects neither | Explicitly unsubscribe every allowed campaign target |
| Historical or stale source says subscribed | Candidate evidence only |
| Current global opt-out, hard bounce, quarantine, or spam complaint | Suppress delivery state; never auto-activate or send the bulk campaign |

## Current 0.17 problems

### 1. Duplicate-person risk

`resolveImportedPerson()` currently searches provider identifiers, then
verified or suppressed emails. It does not match existing unverified corpus
emails. Most WiD corpus emails are unverified.

Importing the 4,309 HubSpot contacts with the current 0.17 importer would
therefore create duplicate candidate people for overlapping, unverified corpus
emails. This is unacceptable for approximately 2,271 SilkStart/HubSpot
email overlaps.

### 2. Evidence is not list-scoped

`HubSpotEvidenceImport` carries one `subscriptionStatus` for every
`targetLists` entry. It cannot represent:

- Newsletter subscribed, Jobs unsubscribed; or
- Newsletter unsubscribed, Jobs subscribed.

`person_evidence` also does not retain an entity/list reference for every
status fact. The relationship updates are list-specific, but the evidence
query and fingerprint are not.

### 3. Reconfirmation requires 200 explicit person IDs

The 0.17 preview endpoint accepts 1-200 explicit person IDs and executes all
selected people synchronously. The expected WiD eligible population is
approximately 2,500 people. An admin UI would otherwise need to page, select,
and start many jobs manually.

### 4. Multi-list confirmation is ambiguous

The 0.17 action supports a selected relationship array, but:

- selection of no relationships still consumes the action;
- unselected relationships remain `pending`;
- no explicit “decline all” intent exists; and
- the WiD app currently calls `confirmAction(token)` without first previewing
  the choices.

### 5. Identity review and suppression are too coarse

0.17 can review evidence, but its importer can attach a weak email-only match
to a new candidate person and later apply global suppression. The 0.18 import
must distinguish:

- an operator-prepared, reviewed canonical person mapping;
- an exact trusted identifier match;
- an exact verified-email match;
- an ambiguous email/name proposal;
- an unmatched candidate; and
- a suppression that applies globally to an email versus one list.

## Compatibility contract

### Existing corpus records

0.18 must preserve all existing:

- `person` IDs;
- `person_identifier` namespaces and external IDs;
- `person_email` values and verification state;
- historical `person_relationship` rows;
- membership and application records;
- migration fingerprints and source metadata; and
- legacy list entities.

The 0.18 upgrade must be additive and idempotent. It must not:

- rerun the WiD 0.14 corpus migration;
- rewrite the historical `lists/wid-general-members-list` entity;
- transition any existing legacy relationship to `active`;
- merge people solely because an imported email is equal;
- alter membership status, roles, application approval, or IdP verification;
- mark any historical `subscribed`, list-membership, delivery, open, or click
  fact as active consent; or
- make email addresses from historical data verified before a signed action.

### Current and future membership applications

Preserve current 0.17 behavior:

1. A membership application resolves its identity person before persistence.
2. `newsletterRequested: true` and `jobsEmailRequested: true` create pending
   list relationships and send private confirmation actions.
3. The application itself remains separate from the communication consent.
4. Approving or rejecting the membership application does not activate or
   withdraw these relationships.
5. `member_profile.newsletter` and `member_profile.jobBoardEmail` are derived
   projections of active canonical relationships and remain read-only.
6. `jobBoardEmail` and other legacy profile/communication booleans remain
   ignored for consent.

After 0.18, a future application must continue to:

- fail atomically if an explicitly requested list reference is invalid;
- create `pending`, not `active`, relationships;
- send one confirmation for each normal single-list request;
- remain unaffected by an unrelated bulk campaign; and
- be protected from duplicate live confirmation actions.

If a future applicant has historical evidence on the same email:

- a matching reviewed/IDP-linked person should be reused;
- the existing candidate/suppression history must remain attached;
- the application intent creates or updates only the explicitly requested
  list relationship;
- the list action cannot bypass a current suppression;
- acceptance of the action may verify the email, merge only according to the
  existing verified-email merge rules, and activate only the selected list.

An application-created relationship and a campaign-created relationship may
refer to the same canonical person/list. They are the same unique relationship,
not separate consent records. The most recent authoritative signed action,
explicit withdrawal, or suppression controls it. A campaign must not overwrite
or cancel an application action that is already live unless the duplicate
action guard chooses a single authoritative action for that relationship.

### Existing public subscribe and unsubscribe behavior

Preserve current public endpoints and signed-action semantics. A public request:

- remains Turnstile-protected;
- creates or updates `pending` or `unsubscribed` state;
- is non-enumerating; and
- never imports or activates historical evidence.

### Compatibility with a deployed 0.17 application

The first 0.18 release must:

- retain all 0.17 routes and request fields;
- regenerate the application SDK without removing existing methods;
- accept the existing `HubSpotEvidenceImport` shape;
- keep the existing 1-200 person-ID reconfirmation route;
- keep the existing `confirmAction(token, selectedRelationshipIds?)`
  calling form;
- keep existing action purposes and one-list action behavior; and
- add new operations without changing existing success/error behavior.

## Canonical communication lists

The WiD tenant is expected to publish:

| Audience | Collection | Entity ID | Relation type |
| --- | --- | --- | --- |
| Monthly Newsletter | `newsletters` | `monthly-newsletter` | `newsletter_subscriber` |
| Sponsor Job Board emails | `communication_lists` | `jobs-email` | `jobs_email_subscriber` |

The old `lists/wid-general-members-list` entity remains historical evidence.
Norm must not contain WiD-specific entity IDs in generic application code.

## How the data currently on disk augments the production database

This section is intentionally operational. It describes the data flow and
prevents the preparation tool from accidentally rerunning the already completed
SilkStart import.

### A. The two source inventories are different

#### SilkStart/migration inventory

The tenant repository already contains:

- the 40 reviewed SilkStart/member corpus artifacts;
- `artifacts/migration-output/manifest.v1.json`;
- the reviewed `plan.v1.json`, `exceptions.v1.json`, and source inventory; and
- the original production migration evidence and backups.

The migration manifest is not a second source to import. It is the current
production crosswalk:

- it contains deterministic Norm person IDs;
- it links those people to person email records;
- it records `wid_member_number`, `wid_external_user_id`, IdP import, and other
  source identifiers;
- it records historical membership, affiliation, attendance, sponsorship,
  and stale newsletter relationships; and
- it records which rows were exceptions or review items.

The production database already contains the accepted result. In this project,
the raw SilkStart files are immutable evidence and the migration manifest is
the matching index. They must not be replayed through a new generic evidence
import.

#### HubSpot archive

The HubSpot archive is new augmentation evidence. It contains:

- CRM contact records and HubSpot object IDs;
- current contact suppression properties;
- communication subscription status;
- historical list definitions and membership;
- marketing email definitions and per-recipient event history;
- retained recent source CSV imports and the complete import-history index;
- forms, files, and other provider archive evidence; and
- checksums/manifests that identify the exact snapshot.

The 913 MB archive must remain local and ignored by Git. It is not uploaded as
one payload and never exposed to the browser.

Of the 4,542 HubSpot contacts, 4,309 have an email and can participate in
communication-evidence import. The 233 without an email remain archive
evidence for this workflow: they cannot create a `person_email`, a re-consent
action, or a recipient export.

### B. Local preparation before any database call

Add a tenant-owned offline preparation tool. It receives only local paths and
has no database or HubSpot network access. Its output is a deterministic,
reviewable evidence package.

The preparation sequence is:

1. Verify archive checksums and reject a package if required files changed.
2. Load the already-applied migration manifest as the canonical-person index.
3. Build indexes by:
   - canonical Norm person ID;
   - `wid_member_number`;
   - `wid_external_user_id`;
   - normalized existing email; and
   - HubSpot contact object ID.
4. Read the seven retained recent HubSpot import CSVs and construct a
   normalized email -> `member_number` mapping. These CSVs provide the strongest
   available bridge to the production migration because every retained row has
   a member number.
5. Read the HubSpot contact JSONL and use the email as the key to attach a
   `hs_object_id` to the prepared row.
6. Read list membership, subscription status, marketing definitions, and event
   history to derive compact per-contact evidence for each target list.
7. Apply the identity policy and split the output into:
   - reviewed canonical-person mappings;
   - unique but operator-review-required mappings;
   - ambiguous mappings;
   - unmatched candidate people; and
   - global/list suppression.
8. Produce bounded payload batches, an aggregate plan, and per-batch/source
   fingerprints.

The preparation tool does not call Norm, create a person, issue an email, or
change consent. It generates a plan and payloads only.

### C. Match the HubSpot row to the right production person

For the seven recent files, use the following order:

1. Normalize the email and the `member_number`.
2. Resolve the member number against exactly one active
   `person_identifier` with namespace `wid_member_number`.
3. Resolve the email against existing production person emails.
4. If the member number and unique email match agree, record a high-confidence
   reviewed mapping.
5. If the member number resolves to one person but the email is absent or
   ambiguous, retain the stable-ID mapping and mark the email conflict for
   review. Do not merge the other people.
6. If there is no member-number mapping but the email resolves to exactly one
   canonical person, record a review-required unique-email proposal.
7. If no canonical person is found, prepare a new import-candidate person.
8. If more than one canonical person remains plausible, prepare an identity
   review row. Do not automatically select one.

The current retained 2026 files provide 3,424 distinct emails and 3,427 distinct
member numbers. In the current analysis:

- about 1,980 map through a unique current Norm identifier or unique existing
  email;
- the large set where both values exist agrees on the same person;
- about 1,438 recent rows remain unmatched and become candidate-person
  proposals; and
- a small number remain ambiguous or need operator review.

Across the complete historical audience, the candidate union is about 4,100
addresses. Norm must use reviewed mappings for existing members and create
candidate people only for the unmatched remainder. It must never turn an exact
email equality into an automatic merge.

Older HubSpot rows are weaker because HubSpot no longer retains 83 of 90
original import payloads. Where those rows lack a stable member number, the
preparation tool can only propose an exact-email mapping or create a reviewed
unmatched candidate.

### D. What the compacted HubSpot record contains

Do not send the raw 1,443,657 email-event rows to Norm one by one. The local
transform creates one bounded communication-evidence record per HubSpot
contact with compact list-scoped facts.

At most, each contact record carries:

- HubSpot `externalObjectId` (`hs_object_id`);
- normalized email and display-name hint;
- a prepared canonical `personId` when a reviewed mapping exists;
- trusted identity hints when available;
- an observation timestamp;
- per-list status and recent status history for:
  - `newsletters/monthly-newsletter`;
  - `communication_lists/jobs-email`;
- relevant list IDs and campaign IDs as evidence references;
- delivery, bounce, unsubscribe, quarantine, and spam facts;
- current global unsubscribe; and
- a source reference into the immutable archive manifest.

The list evidence is derived as follows:

- **Newsletter candidate evidence:** Monthly Newsletter status; newsletter
  list membership; newsletter recipient history; and reviewed SilkStart legacy
  Newsletter evidence.
- **Jobs candidate evidence:** Jobs campaign recipient history; Marketing
  Information status for the older Jobs program; and the documented 2026
  converged Jobs/Newsletter sends.
- **Global suppression:** global opt-out, current hard bounce, quarantine,
  and spam complaint.
- **List suppression:** the current applicable subscription opt-out for that
  list. A Monthly Newsletter opt-out does not automatically prove Jobs Email
  opt-out unless the preserved evidence establishes that scope.

Raw file assets, form definitions, company files, and historical UI screenshots
are preserved in the archive but are not communication evidence records.

### E. Database rows created by an approved evidence import

The evidence import may add the following:

| Norm table/primitive | Augmentation |
| --- | --- |
| `person` | Only for unmatched/review-required HubSpot candidates; not a member or login |
| `person_email` | Unverified HubSpot email for an unmatched candidate, or an additional unverified email for a reviewed person |
| `person_identifier` | `hubspot_contact:<tenant>:<objectId>` attached to the canonical or candidate person |
| `person_evidence` | Compact list/global facts with provider, external object, observed value/time, list scope, source reference, fingerprint, match basis, and review status |
| `person_relationship` | `candidate` or `suppressed` relationships on the two canonical communication lists |
| `person_import_job` | Batch counts, source reference, and completion/failure state |
| audit tables | Actor, counts, reviewed mapping, and import/review operation |

The evidence import must not insert or update:

- `membership`;
- `membership_application`;
- IdP users, passwords, sessions, MFA, passkeys, or roles;
- the historical legacy-list relationship;
- the migration ledger or migration fingerprints;
- payment records; or
- verified email state.

An unmatched HubSpot contact becoming a `person` does not make that person a
WiD member. It creates no application, no membership, no login, and no role.

### F. How the existing SilkStart data is augmented

Do not re-import 1,306 pending legacy newsletter relationships. Instead:

1. Resolve each legacy relationship's canonical `personId` already in Norm.
2. Preserve the old relationship and its `legacy_stale_projection` attributes.
3. Prepare a `candidate` relationship for
   `newsletters/monthly-newsletter`.
4. Mark the source as SilkStart legacy evidence and retain the original
   list/row reference.
5. Preserve each of the 38 historical SilkStart unsubscribes as negative
   evidence for Newsletter.
6. Do not turn the generic SilkStart `Subscribed` field into Jobs Email
   consent. Jobs candidates must come from independent HubSpot Jobs evidence or
   a later explicit operator-reviewed policy.

If HubSpot also contains the same person, deduplication uses the canonical
person ID and relationship uniqueness. The import adds more evidence and the
HubSpot identifier, not another person or another logical Newsletter
relationship.

### G. How later membership signup connects to imported evidence

0.18 must preserve this sequence for a person who first appears as a HubSpot
candidate and later joins WiD:

1. Norm signs in or creates the IdP identity.
2. `ensurePersonForIdentity()` resolves the existing candidate by stable
   identity or verified email according to current rules.
3. If a reviewed provider candidate is reused, the HubSpot identifier and
   evidence remain attached.
4. A verified IdP email may verify that person's email and use the existing
   verified-email merge rules. No provider evidence alone verifies it.
5. The membership application is saved separately.
6. Explicit `newsletterRequested` or `jobsEmailRequested` creates or updates
   only the requested canonical relationship as `pending`.
7. Application approval changes membership, not communication consent.
8. The signed communication action activates only the selected list.

If a bulk re-consent campaign is already live for that person/list, the
duplicate-action rule must reuse or supersede it deterministically. It must
not send two emails for the same pending choice.

### H. When database state becomes a recipient list

Candidate evidence does not become a recipient. The recipient state is reached
only in this order:

1. evidence import creates or updates `candidate`/`suppressed`;
2. a preview selects eligible canonical people;
3. execution creates `pending` relationships and one private signed action per
   person/scope;
4. the recipient selects Newsletter, Jobs, both, or neither;
5. `active` is set only for explicitly selected relationships;
6. a verified, active person/email with an active list relationship qualifies
   for export; and
7. Norm produces the list-specific CSV.

The browser never computes consent by comparing the source archive to the
database and never uploads historical `Subscribed` values as active recipients.

### I. What remains archive-only

The following stay in the immutable archive unless a later, separately
specified import requirement exists:

- the complete 1.44 million-event raw history;
- original HubSpot email bodies and file-manager assets;
- full CRM property payloads not relevant to communication evidence;
- complete import-history CSVs no longer retained by HubSpot;
- form dashboard files and unavailable form-submission bodies;
- company and deal records not selected for this communication workflow; and
- signed HubSpot download URLs or any token material.

They remain reproducibility evidence and can support later review. They are not
copied wholesale into D1 because doing so would be expensive, opaque, and
outside the recipient-authority model.

## Required 0.18 API and behavior

## 1. List-scoped communication evidence

Introduce a generic, provider-neutral import contract while retaining
`HubSpotEvidenceImport` as a compatibility adapter.

### New SDK types

```ts
type CommunicationListReference = {
  listCollection: string;
  listId: string;
};

type CommunicationListEvidence = {
  targetList: CommunicationListReference;
  status:
    | "subscribed"
    | "unsubscribed"
    | "not_specified"
    | "candidate"
    | "delivered"
    | "unknown";
  observedAt: string;
  history?: Array<{
    status: string;
    observedAt: string;
  }>;
  segmentMemberships?: string[];
  recipientHistory?: string[];
};

type CommunicationEvidenceIdentifier = {
  namespace: string;
  externalId: string;
};

type CommunicationEvidenceRecord = {
  provider: string;
  externalObjectId?: string;
  personId?: string;
  identityHints?: CommunicationEvidenceIdentifier[];
  matchReason?: string; // coded reviewed-mapping reason
  email?: string;
  displayName?: string;
  observedAt: string;
  listEvidence: CommunicationListEvidence[];
  globalUnsubscribed?: boolean;
  hardBounced?: boolean;
  quarantined?: boolean;
  spamReported?: boolean;
  deletedAt?: string | null;
  rawReference?: string;
};

type CommunicationEvidenceImport = {
  provider: string;
  sourceReference: string;
  batchKey: string;
  records: CommunicationEvidenceRecord[];
};
```

### Compatibility adapter

`adminImportEvidence(input: HubSpotEvidenceImport)` must continue to work.
Norm must normalize the old contact-level status into the new internal model:

- each old `targetLists` entry receives the old `subscriptionStatus`;
- the old contact-level suppression fields remain global; and
- the imported result retains the same response type.

Add a new method, name to be chosen consistently by the generated SDK, such as:

```ts
adminImportCommunicationEvidence(input: CommunicationEvidenceImport)
```

### Matching policy

For each evidence record, resolve the canonical person in this order:

1. **Prepared canonical mapping:** `personId` is accepted only if:
   - it exists in the same issuer and tenant;
   - the person is active;
   - its relation to the supplied source is supported by one or more reviewed
     identity hints, or the operation is explicitly recorded as a
     tenant-admin reviewed mapping; and
   - no conflicting unique identifier exists.
   - if the mapping has no identity hints, `matchReason` is required and must
     be a coded slug. A bare `personId` without hints or a reason is rejected
     before any evidence or email row is written.
2. **Trusted identifier:** exact active `namespace + externalId` match.
3. **Existing provider identifier:** exact `provider + externalObjectId`.
4. **Exact verified email:** only when exactly one active owner exists.
5. **Exact unverified email or name/email proposal:** create a match proposal
   and mark review required; do not merge automatically.
6. **Unmatched:** create an active import-candidate person and unverified
   person email, tagged with provider, source reference, and review-required
   attributes.

The prepared `personId` path is the required mechanism for the WiD production
package. The tenant preparation tool will derive it from the reviewed migration
manifest and stable `wid_member_number` or `wid_external_user_id` links. Norm
must audit this mapping as `reviewed_person_mapping`.

Records without an email remain outside this communication import. They cannot
create a `person_email` or reconfirmation action and must be counted as excluded.

No email-only match may merge people. A future public or IDP verified action
may still use the existing verified-email merge behavior.

### Evidence storage

Add list scope to `person_evidence` or a normalized child table. The persisted
model must answer:

- which canonical person owns the evidence;
- which email the evidence refers to;
- which list it applies to, if any;
- provider and external object;
- evidence kind, normalized value, and observed time;
- import job and raw source reference;
- match basis and confidence;
- review state; and
- fingerprint.

At minimum:

```sql
listCollection TEXT NULL,
listId TEXT NULL,
relationshipId TEXT NULL,
matchBasis TEXT NOT NULL,
```

The fingerprint must include the provider, external object, list reference,
evidence kind, normalized value, and observation time. A Newsletter and Jobs
evidence fact with the same value must not collide.

### Relationship state rules

For each list:

| New evidence | Existing relationship | Result |
| --- | --- | --- |
| candidate/subscribed/not-specified/delivered | none | `candidate` |
| candidate/subscribed/not-specified/delivered | `candidate`, `pending` | preserve current state |
| candidate/subscribed/not-specified/delivered | `active` | preserve `active` |
| candidate/subscribed/not-specified/delivered | `unsubscribed`, `suppressed` | preserve negative state |
| current authoritative unsubscribe | candidate/pending/none | `unsubscribed` or `suppressed` according to policy |
| global opt-out, hard bounce, quarantine, spam complaint | candidate/pending/active | `suppressed` |
| deleted provider object alone | any | no state change unless policy explicitly treats deletion as suppression |

An old historical unsubscribe must not override a later signed `active`
relationship unless it is the latest applicable state. Compare
`observedAt` with the relationship update/confirmation time.

A strong current contact-level suppression may:

- suppress the person email;
- transition the affected list relationships to `suppressed`;
- cancel pending actions; and
- block reconfirmation delivery.

If identity review is unresolved, Norm may suppress only the import-candidate
email/person. It must not suppress a canonical production person or their
verified email based solely on an ambiguous email match.

## 2. Reconciliation summaries and review

Add tenant-scoped, role-checked summary APIs for:

- active, candidate, pending, unsubscribed, and suppressed unique people by
  list;
- overlap across selected lists;
- candidate and suppression counts by provider/source;
- unmatched identity and ambiguous-identity counts;
- missing, unverified, verified, and suppressed email counts;
- evidence import jobs and per-batch results; and
- last recipient export per list.

Add paged review detail:

- canonical/matched person ID;
- candidate person ID, if unmatched;
- masked email or full email only to an authorized admin route;
- trusted identifiers present;
- match basis and confidence;
- review state;
- list states;
- evidence kinds and latest observation date; and
- suppression kinds.

Do not return raw provider payloads, action tokens, token claims, or audit
request bodies.

Extend evidence review so “approve/match” can:

- attach all evidence for a provider object to an existing canonical person;
- move the candidate provider identifier;
- move candidate list relationships when no conflicting relationship exists;
- supersede duplicate relationships and preserve their audit events; and
- leave the prior candidate person marked `merged` only after the reviewed
  mapping is explicit.

The existing `adminReviewEvidence()` contract may be extended, but 0.17
callers must keep working.

## 3. Server-selected reconfirmation campaigns

Keep the 0.17 1-200 explicit-person-ID endpoint. Add a campaign API that selects
server-side and processes asynchronously.

### Selection

```ts
type ReconfirmationCampaignSelection = {
  source: "all" | "hubspot" | "silkstart" | string;
  targetLists: CommunicationListReference[];
  relationshipStates?: Array<"candidate" | "pending">;
  reviewStates?: Array<"matched" | "approved">;
  excludeActive?: boolean;
  excludeSuppressed?: boolean;
  excludeUnsubscribed?: boolean;
};
```

Selection must:

- operate only on canonical active people in one tenant;
- deduplicate a person across list relationships;
- group each person into both-list, Newsletter-only, or Jobs-only scope;
- require resolved identity review or an approved canonical mapping;
- exclude suppressed emails and suppressed target relationships;
- exclude explicit list unsubscription unless policy explicitly reopens it;
- exclude active targets from the action while retaining them in the preview
  summary; and
- never select by arbitrary uploaded email list.

### Preview

`adminPreviewReconfirmationCampaign(selection)` must create an immutable
snapshot and return:

- campaign/preview ID and selection fingerprint;
- target lists;
- source snapshot and evidence cutoff;
- unique person count;
- both-list, first-list-only, and second-list-only counts;
- candidate, pending, active, unsubscribed, suppressed, missing-email,
  unverified, ambiguous, and review-pending exclusions;
- estimated action/outbox count; and
- created time and expiry.

Repeated identical preview requests may reuse an equivalent preview but must
not create duplicate executable actions.

### Approval and execution

Require `tenant_admin` to execute a campaign. Delegate administrators may read,
review evidence, prepare a preview, and export recipients, but may not start a
production send.

`adminExecuteReconfirmationCampaign(previewId)` must:

1. claim the preview idempotently;
2. reject expired, stale, previously executed, or materially changed previews;
3. persist all selected canonical person/list relationships in bounded campaign
   rows;
4. return `202` promptly;
5. process rows through the scheduled worker or an equivalent bounded queue;
6. create at most one live action for a person/campaign scope; and
7. use the existing outbox and retry behavior for email handoff.

Do not iterate thousands of people in one HTTP request. Process a bounded
chunk, for example 25-100 rows, per scheduled invocation.

### Campaign progress

Track per-person state:

- `previewed`;
- `queued`;
- `handoff_pending`;
- `handed_off`;
- `failed_transient`;
- `failed_terminal`;
- `confirmed`;
- `declined`;
- `expired`;
- `suppressed`;
- `withdrawn`; and
- `cancelled`.

Expose aggregate counts, failure classes, last progress time, and the
next-retry status. Do not expose recipient tokens.

Add a retry endpoint that retries only transient failure rows, with no
duplicate action while an unexpired action is live.

Add a tenant-admin-only cancellation endpoint:

```text
POST /v1/admin/communications/reconfirmation-campaigns/:campaignId/cancel
```

Cancellation is allowed only while the campaign is `preview` or `running`.
It atomically changes the campaign to `cancelled`, revokes only unconsumed
actions for that campaign, parks pending and in-flight emails, and moves every
unfinished person row to `cancelled`. A completed, failed, expired or already
cancelled campaign returns `campaign_conflict`. A replayed cancellation does
not mutate actions or emails.

## 4. Explicit multi-list confirmation

Keep the existing `selectedRelationshipIds` field, but add explicit intent:

```ts
type EngagementActionConfirmation = {
  token: string;
  selectedRelationshipIds?: string[];
  selectionIntent?: "update_preferences" | "decline_all";
};
```

For 0.17 compatibility:

- an omitted `selectionIntent` preserves legacy one-list action behavior;
- an existing call with a non-empty relationship list continues to activate
  exactly those relationships;
- the new multi-list campaign action must require one of the new intents and
  reject a legacy empty selection.

For a 0.18 multi-list campaign:

- `update_preferences` requires one or more allowed selected relationship IDs;
- every selected relationship becomes `active`;
- every unselected allowed relationship remains `candidate`/`pending` only if
  the campaign explicitly permits later review; otherwise transition it to
  `unsubscribed`;
- `decline_all` requires an empty selected set and transitions every allowed
  target to `unsubscribed`;
- selected IDs must be unique, allowed by the action, still eligible, and
  unsuperseded;
- no relationship outside the action can be changed;
- the action stores selected and declined relationship IDs in the audit event;
- the action is consumed exactly once; and
- replay, expired, cancelled, or superseded actions return `invalid_action`.

For WiD's bulk campaign, selecting neither must use `decline_all` and create
an explicit unsubscribe for both target lists.

### Multi-list action preview

Keep `POST /v1/engagement/actions/preview`. It must return only:

- purpose;
- allowed relationship IDs;
- relation type;
- collection/ID;
- public display name; and
- action expiry.

It must never return raw evidence, person ID, email address, or token material.

## 5. Reconfirmation email

For `confirm_communication_preferences`, add a purpose-specific transactional
email:

Subject:

> Women in Identity: confirm your email preferences

Required copy:

- the recipient chooses Monthly Newsletter and/or Sponsor Job Board emails;
- no communication preference changes until the recipient confirms;
- the action expires;
- the email is not marketing content; and
- the private signed link is the only confirmation mechanism.

Continue using the existing member-API to IdP internal email bridge and
outbox. Do not put list tokens, evidence, or recipient exports in the email
payload.

## 6. Additive schema

Add migrations with new immutable names after the 0.17 migrations. Do not
modify, rename, or replay:

- `0011_people_relationships.sql`;
- the production compatibility schema;
- `0012_runtime_people_schema.sql`; or
- `0014_communication_evidence.sql`.

Recommended additions:

```sql
communication_reconfirmation_campaign
communication_reconfirmation_campaign_person
```

and either list-scope columns on `person_evidence` or a child table:

```sql
person_evidence_scope
```

Backfill is not required to create active consent. A migration may safely index
and normalize nullable evidence scope, but it must leave existing rows intact.

### Campaign uniqueness

Enforce uniqueness for:

- campaign ID + person ID;
- campaign selection fingerprint while the campaign is preview/running;
- person + campaign purpose while a non-expired live action exists; and
- evidence fingerprint including list scope.

## 7. Upgrade and rollback behavior

### Upgrade

A 0.17 database must upgrade to 0.18 without requiring the original WiD
artifacts. Runtime routes may use the new columns/tables only after migration.

### Data compatibility

The 0.18 upgrade alone must cause:

- zero person merges;
- zero email-verification changes;
- zero membership changes;
- zero application changes;
- zero relationship status transitions; and
- zero emails sent.

All data and message effects begin only after a separate evidence import or
approved campaign execution.

### Rollback

Before applying the migration, document the D1 Time Travel bookmark and
worker release. Application rollback must not leave the worker writing to
columns/tables it cannot assume exist. Prefer forward-only SQL and restore by
the existing tenant recovery process.

## Required tests

## 1. Existing import compatibility

Add tests with a production-like person:

- person has an active membership/IdP identifier;
- email is unverified;
- a historical pending relationship exists on the old legacy list;
- HubSpot evidence targets the two new lists.

Verify:

- no new duplicate person is created for a prepared `personId` mapping;
- no email becomes verified;
- membership/IdP/application state is unchanged;
- the old relationship remains unchanged;
- new canonical list relationships become `candidate` or `suppressed` only;
- no email is sent; and
- a second idempotent import creates no duplicate evidence.

## 2. Weak and ambiguous matching

Verify:

- exact provider object reuse is idempotent;
- exact trusted identifier match can attach to a canonical person;
- exact verified email has deterministic ownership;
- one unverified email creates review-required evidence, not an automatic
  merge;
- multiple unverified email owners remain review-required;
- an ambiguous email cannot suppress a verified person's email; and
- a reviewed mapping can move evidence and candidate relationships without
  losing audit history.

## 3. List-scoped state

Verify:

- Newsletter subscribed / Jobs unsubscribed;
- Newsletter unsubscribed / Jobs subscribed;
- one list candidate and the other suppressed;
- global suppression affects both lists;
- a new list candidate does not downgrade active, unsubscribed, or suppressed
  state; and
- a later signed active state wins over an older historical unsubscribe.

## 4. Future membership applications

Verify with both list entities published:

- `jobsEmailRequested: true` creates a pending Jobs relationship and action;
- `newsletterRequested: true` creates a pending Newsletter relationship and
  action;
- approval does not activate either;
- a valid request is linked to an existing reviewed person when appropriate;
- a missing or ambiguous list configuration fails atomically;
- repeated application submission does not create duplicate live actions; and
- member-profile projections derive from canonical relationships.

## 5. Campaign scale and idempotency

Use at least 2,500 test rows:

- preview completes inside bounded API limits;
- execution returns quickly;
- scheduled processing handles bounded chunks;
- a person is selected once even when related to both lists;
- repeated execute returns conflict/idempotent success without duplicate mail;
- retry affects only transient rows;
- campaign progress is consistent; and
- no active/suppressed/unsubscribed person is accidentally selected.

## 6. Multi-list confirmation

Verify:

- Newsletter only;
- Jobs only;
- both;
- neither using `decline_all`;
- no selection without an explicit intent is rejected for a campaign action;
- duplicate or disallowed relationship IDs are rejected;
- stale or superseded action is rejected;
- email is verified only on successful signed confirmation;
- one and only one action is consumed;
- relationship events contain selected/declined list scope without token data;
  and
- member profile projections update correctly.

## 7. Authorization and privacy

Verify:

- anonymous and ordinary members cannot import, review, preview, execute, or
  export;
- delegate admins can review/preview/export but cannot execute a production
  campaign;
- only tenant admins can upload prepared evidence and execute a campaign;
- all campaign and evidence routes are tenant-scoped;
- raw evidence, tokens, recipient URLs, audit bodies, and internal headers
  never appear in responses/logs; and
- rate limits and request-size limits fail closed.

## 8. 0.17 SDK compatibility

Run the existing 0.17:

- `adminImportEvidence`;
- `adminCommunicationCandidates`;
- `adminCommunicationSuppressions`;
- `adminPreviewReconfirmation`;
- `adminExecuteReconfirmation`;
- `confirmAction(token, selectedRelationshipIds?)`;
- profile/list state; and
- active-recipient export tests.

All existing successful calls and error classes must remain compatible.

## Acceptance criteria

Norm 0.18 is complete when all of the following are true:

1. A 0.17 database upgrades with zero data or outbound-message side effects.
2. Existing WiD corpus people, historical list relationships, membership
   records, applications, and identifiers remain intact.
3. A prepared HubSpot/SilkStart package can attach evidence to existing
   canonical people using reviewed mappings without creating duplicate people.
4. Weak and ambiguous matches remain reviewable and cannot suppress or merge a
   canonical person automatically.
5. Newsletter and Jobs status are independently represented in evidence and
   relationships.
6. An operator can preview a deduplicated population larger than 2,000 people.
7. Execution is asynchronous, bounded, idempotent, tenant-admin-only, and
   resumable.
8. A recipient sees independent choices and can explicitly decline both.
9. Only a signed confirmation verifies an email and activates selected lists.
10. Historical delivery, list membership, profile Booleans, and migrated
    `Subscribed` values never become active consent.
11. Existing and future membership application behavior is unchanged.
12. 0.17 routes and SDK behavior remain compatible.
13. The SDK, OpenAPI/tenant contract, migrations, operator documentation, and
    email templates are generated and updated together.

## Non-goals

Do not:

- add a HubSpot API connector or write integration token to Norm;
- add WiD-specific semantics to generic Norm list code;
- activate consent during evidence import;
- send from the browser;
- modify the old migration or its recovery evidence;
- reinterpret membership as marketing consent;
- rewrite 0.17 history into 0.18 consent;
- auto-merge by email alone; or
- make the US HubSpot portal a source of truth.

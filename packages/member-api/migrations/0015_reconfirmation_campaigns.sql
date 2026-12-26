ALTER TABLE person_evidence ADD COLUMN listCollection TEXT;
ALTER TABLE person_evidence ADD COLUMN listId TEXT;
ALTER TABLE person_evidence ADD COLUMN matchBasis TEXT NOT NULL
  DEFAULT 'legacy_unspecified';

CREATE INDEX person_evidence_list_idx
  ON person_evidence(
    issuer, tenantId, listCollection, listId, reviewStatus, observedAt, id
  );
CREATE INDEX person_evidence_external_idx
  ON person_evidence(
    issuer, tenantId, provider, externalObjectId, reviewStatus, id
  );

ALTER TABLE person_import_job ADD COLUMN batchKey TEXT;
ALTER TABLE person_import_job ADD COLUMN sourceReference TEXT;
ALTER TABLE person_import_job ADD COLUMN excludedCount INTEGER NOT NULL DEFAULT 0
  CHECK (excludedCount >= 0);
ALTER TABLE person_action ADD COLUMN campaignId TEXT;

CREATE TABLE communication_reconfirmation_campaign (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN (
      'preview', 'running', 'completed', 'failed', 'expired', 'cancelled'
    )),
  selectionKey TEXT NOT NULL,
  selectionFingerprint TEXT NOT NULL,
  sourceSnapshot TEXT NOT NULL,
  selectionJson TEXT NOT NULL,
  targetListsJson TEXT NOT NULL,
  snapshotJson TEXT NOT NULL DEFAULT '[]',
  countsJson TEXT NOT NULL DEFAULT '{}',
  createdBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  expiresAt TEXT NOT NULL,
  claimedAt TEXT,
  completedAt TEXT
);

CREATE INDEX communication_reconfirmation_campaign_tenant_idx
  ON communication_reconfirmation_campaign(
    issuer, tenantId, status, createdAt, id
  );
CREATE UNIQUE INDEX communication_reconfirmation_campaign_live_idx
  ON communication_reconfirmation_campaign(
    issuer, tenantId, selectionKey
  )
  WHERE status IN ('preview', 'running');

CREATE TABLE communication_reconfirmation_campaign_person (
  id TEXT NOT NULL PRIMARY KEY,
  campaignId TEXT NOT NULL,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  personId TEXT NOT NULL,
  relationshipIdsJson TEXT NOT NULL,
  targetListsJson TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN (
      'previewed', 'queued', 'handoff_pending', 'handed_off',
      'failed_transient', 'failed_terminal', 'confirmed', 'declined',
      'expired', 'suppressed', 'withdrawn', 'cancelled'
    )),
  failureClass TEXT,
  attemptCount INTEGER NOT NULL DEFAULT 0 CHECK (attemptCount >= 0),
  actionId TEXT,
  nextRetryAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  completedAt TEXT,
  UNIQUE (campaignId, personId)
);

CREATE INDEX communication_reconfirmation_campaign_person_work_idx
  ON communication_reconfirmation_campaign_person(
    issuer, tenantId, campaignId, state, nextRetryAt, id
  );
CREATE INDEX communication_reconfirmation_campaign_person_action_idx
  ON communication_reconfirmation_campaign_person(issuer, actionId)
  WHERE actionId IS NOT NULL;

CREATE UNIQUE INDEX person_action_campaign_live_idx
  ON person_action(issuer, personId, purpose, campaignId)
  WHERE campaignId IS NOT NULL
    AND consumedAt IS NULL
    AND cancelledAt IS NULL;

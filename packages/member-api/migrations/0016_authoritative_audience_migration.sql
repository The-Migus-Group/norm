-- Authoritative audience migration schema. The new projection and job table
-- are additive. The re-confirmation/campaign cleanup is guarded: each dropped
-- table must be empty and no live campaign action may exist, or the migration
-- fails before touching anything.

CREATE TABLE person_email_deliverability (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  personEmailId TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'communication',
  status TEXT NOT NULL
    CHECK (status IN ('delivered', 'dropped', 'bounced', 'suppressed', 'unknown')),
  source TEXT NOT NULL,
  lastDeliveredAt TEXT,
  lastOutcomeAt TEXT NOT NULL,
  observedAt TEXT NOT NULL,
  externalObjectId TEXT,
  sourceReference TEXT NOT NULL,
  UNIQUE (issuer, personEmailId, channel)
);

CREATE INDEX person_email_deliverability_tenant_idx
  ON person_email_deliverability(issuer, tenantId, status, lastOutcomeAt, id);
CREATE INDEX person_email_deliverability_email_idx
  ON person_email_deliverability(issuer, personEmailId, channel, id);

CREATE TABLE audience_migration_job (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('preview', 'running', 'completed', 'failed')),
  action TEXT NOT NULL
    CHECK (action IN ('preview', 'apply')),
  packageId TEXT NOT NULL,
  packageSha256 TEXT NOT NULL,
  provider TEXT NOT NULL,
  sourceReference TEXT NOT NULL,
  batchKey TEXT NOT NULL,
  approvedBy TEXT NOT NULL,
  approvalReference TEXT NOT NULL,
  previewJson TEXT NOT NULL DEFAULT '{}',
  detailsJson TEXT NOT NULL DEFAULT '{}',
  createdBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  expiresAt TEXT,
  completedAt TEXT
);

CREATE INDEX audience_migration_job_tenant_idx
  ON audience_migration_job(issuer, tenantId, status, createdAt, id);
CREATE INDEX audience_migration_job_batch_idx
  ON audience_migration_job(issuer, tenantId, batchKey, packageSha256, id);

-- Guarded cleanup. The migration fails when any re-confirmation evidence
-- exists, so a tenant with real campaign history must not apply it blindly.
-- The guards are evaluated before any drop executes.
-- Zero-row cleanup guard. The insert writes a valid marker row only when every
-- removed surface is empty. When any re-confirmation evidence exists the
-- CASE yields the invalid status 'blocked', the CHECK constraint aborts the
-- migration before any drop statement runs, and no evidence is lost.
INSERT INTO audience_migration_job (
  id, issuer, tenantId, status, action, packageId, packageSha256, provider,
  sourceReference, batchKey, approvedBy, approvalReference, createdBy,
  createdAt
)
SELECT
  '00000000-0000-4000-8000-000000000016',
  'system',
  'system',
  CASE
    WHEN EXISTS (
      SELECT 1 FROM communication_reconfirmation_campaign
    ) OR EXISTS (
      SELECT 1 FROM communication_reconfirmation_campaign_person
    ) OR EXISTS (
      SELECT 1 FROM communication_reconfirmation_job
    ) OR EXISTS (
      SELECT 1 FROM person_action WHERE campaignId IS NOT NULL
    )
    THEN 'blocked'
    ELSE 'completed'
  END,
  'preview',
  '0016-cleanup-guard',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'norm',
  'migrations/0016',
  '0016-guard',
  'system',
  'migrations/0016',
  'system',
  '2026-12-26T00:00:00.000Z';

-- The guard row proves the removed surfaces were empty. Remove it so the job
-- table only holds operator-initiated migration jobs.
DELETE FROM audience_migration_job
WHERE id = '00000000-0000-4000-8000-000000000016';

DROP INDEX IF EXISTS person_action_campaign_live_idx;
DROP INDEX IF EXISTS
  communication_reconfirmation_campaign_person_action_idx;
DROP INDEX IF EXISTS communication_reconfirmation_campaign_person_work_idx;
DROP INDEX IF EXISTS
  communication_reconfirmation_campaign_tenant_idx;
DROP INDEX IF EXISTS communication_reconfirmation_campaign_live_idx;
DROP TABLE IF EXISTS communication_reconfirmation_campaign_person;
DROP TABLE IF EXISTS communication_reconfirmation_campaign;
DROP INDEX IF EXISTS communication_reconfirmation_job_tenant_idx;
DROP TABLE IF EXISTS communication_reconfirmation_job;
-- The campaign identifier column itself is removed once its partial index is
-- gone. The zero-row guard above proves no action ever carried a campaign.
ALTER TABLE person_action DROP COLUMN campaignId;

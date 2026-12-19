CREATE TABLE person (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  displayName TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'merged', 'suppressed', 'erased')),
  mergedIntoId TEXT,
  attributesJson TEXT NOT NULL DEFAULT '{}',
  source TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  erasedAt TEXT
);

CREATE INDEX person_issuer_idx
  ON person(issuer, updatedAt, id);
CREATE INDEX person_merged_idx
  ON person(issuer, mergedIntoId)
  WHERE mergedIntoId IS NOT NULL;
CREATE INDEX person_display_name_idx
  ON person(issuer, displayName);

CREATE TABLE person_email (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  personId TEXT NOT NULL,
  email TEXT NOT NULL,
  emailDigest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (status IN ('unverified', 'verified', 'suppressed', 'merged')),
  verifiedAt TEXT,
  source TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, personId, emailDigest)
);

CREATE INDEX person_email_person_idx
  ON person_email(issuer, personId, updatedAt);
CREATE INDEX person_email_digest_idx
  ON person_email(issuer, emailDigest);
CREATE UNIQUE INDEX person_email_verified_owner_idx
  ON person_email(issuer, emailDigest)
  WHERE status = 'verified';

CREATE TABLE person_identifier (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  personId TEXT NOT NULL,
  namespace TEXT NOT NULL,
  externalId TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'superseded')),
  source TEXT,
  verifiedAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, namespace, externalId)
);

CREATE INDEX person_identifier_person_idx
  ON person_identifier(issuer, personId, namespace);

CREATE TABLE person_relationship (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  personId TEXT NOT NULL,
  relationType TEXT NOT NULL,
  entityCollection TEXT NOT NULL,
  entityId TEXT NOT NULL,
  status TEXT NOT NULL,
  attributesJson TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL,
  externalId TEXT,
  startsAt TEXT,
  endsAt TEXT,
  supersededById TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, personId, relationType, entityCollection, entityId)
);

CREATE INDEX person_relationship_person_idx
  ON person_relationship(issuer, personId, updatedAt, id);
CREATE INDEX person_relationship_entity_idx
  ON person_relationship(
    issuer, entityCollection, entityId, relationType, status, updatedAt
  );
CREATE UNIQUE INDEX person_relationship_external_idx
  ON person_relationship(issuer, relationType, externalId)
  WHERE externalId IS NOT NULL;

CREATE TABLE person_relationship_event (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  relationshipId TEXT NOT NULL,
  actorSubject TEXT,
  action TEXT NOT NULL,
  fromStatus TEXT,
  toStatus TEXT NOT NULL,
  attributesJson TEXT NOT NULL DEFAULT '{}',
  createdAt TEXT NOT NULL
);

CREATE INDEX person_relationship_event_idx
  ON person_relationship_event(issuer, relationshipId, createdAt, id);

CREATE TABLE person_merge (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  sourcePersonId TEXT NOT NULL,
  targetPersonId TEXT NOT NULL,
  actorSubject TEXT,
  reason TEXT NOT NULL,
  detailsJson TEXT NOT NULL DEFAULT '{}',
  createdAt TEXT NOT NULL
);

CREATE INDEX person_merge_source_idx
  ON person_merge(issuer, sourcePersonId);
CREATE INDEX person_merge_target_idx
  ON person_merge(issuer, targetPersonId);

CREATE TABLE person_action (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  personId TEXT NOT NULL,
  personEmailId TEXT NOT NULL,
  relationshipId TEXT,
  purpose TEXT NOT NULL,
  targetStatus TEXT,
  payloadJson TEXT NOT NULL DEFAULT '{}',
  expiresAt TEXT NOT NULL,
  consumedAt TEXT,
  cancelledAt TEXT,
  createdAt TEXT NOT NULL
);

CREATE INDEX person_action_person_idx
  ON person_action(issuer, personId, createdAt);
CREATE INDEX person_action_email_pending_idx
  ON person_action(issuer, personEmailId, purpose, createdAt)
  WHERE consumedAt IS NULL AND cancelledAt IS NULL;
CREATE INDEX person_action_expiry_idx
  ON person_action(issuer, expiresAt);

CREATE TABLE person_email_outbox (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  actionId TEXT NOT NULL UNIQUE,
  recipientEmail TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sending', 'handed_off', 'failed')),
  attemptCount INTEGER NOT NULL DEFAULT 0 CHECK (attemptCount >= 0),
  nextAttemptAt INTEGER NOT NULL,
  leaseUntil INTEGER,
  lastError TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX person_email_outbox_due_idx
  ON person_email_outbox(state, nextAttemptAt, createdAt);
CREATE INDEX person_email_outbox_retention_idx
  ON person_email_outbox(state, updatedAt);

CREATE TABLE payment_record (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  personId TEXT,
  relationshipId TEXT,
  provider TEXT NOT NULL,
  providerPaymentId TEXT NOT NULL,
  providerCustomerId TEXT,
  paymentType TEXT NOT NULL,
  status TEXT NOT NULL,
  amountMinor INTEGER NOT NULL CHECK (amountMinor >= 0),
  currency TEXT NOT NULL,
  occurredAt TEXT,
  reconciliationStatus TEXT NOT NULL DEFAULT 'unmatched'
    CHECK (reconciliationStatus IN ('matched', 'unmatched', 'ignored')),
  matchMethod TEXT,
  referenceJson TEXT NOT NULL DEFAULT '{}',
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, provider, providerPaymentId)
);

CREATE INDEX payment_record_person_idx
  ON payment_record(issuer, personId, occurredAt, id);
CREATE INDEX payment_record_relationship_idx
  ON payment_record(issuer, relationshipId, occurredAt, id);
CREATE INDEX payment_record_reconciliation_idx
  ON payment_record(issuer, reconciliationStatus, updatedAt);
CREATE INDEX payment_record_customer_idx
  ON payment_record(issuer, provider, providerCustomerId)
  WHERE providerCustomerId IS NOT NULL;

CREATE TABLE payment_event (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  provider TEXT NOT NULL,
  providerEventId TEXT NOT NULL,
  paymentId TEXT,
  eventType TEXT NOT NULL,
  occurredAt TEXT NOT NULL,
  processedAt TEXT NOT NULL,
  UNIQUE (issuer, provider, providerEventId)
);

CREATE INDEX payment_event_payment_idx
  ON payment_event(issuer, provider, paymentId)
  WHERE paymentId IS NOT NULL;

-- Existing memberships are already backed by verified IdP identities. Project
-- them into the person model without changing membership as the authorization
-- authority or requiring a member data migration after deployment.
INSERT OR IGNORE INTO person (
  id, issuer, tenantId, displayName, status, attributesJson, source,
  createdAt, updatedAt
)
SELECT
  id,
  issuer,
  'legacy',
  identityDisplayName,
  'active',
  '{}',
  'membership_migration',
  createdAt,
  updatedAt
FROM membership;

INSERT OR IGNORE INTO person_identifier (
  id, issuer, personId, namespace, externalId, status, source,
  verifiedAt, createdAt, updatedAt
)
SELECT
  'idp-' || id,
  issuer,
  id,
  'idp',
  subject,
  'active',
  'membership_migration',
  createdAt,
  createdAt,
  updatedAt
FROM membership;

INSERT OR IGNORE INTO person_email (
  id, issuer, personId, email, emailDigest, status, verifiedAt, source,
  createdAt, updatedAt
)
SELECT
  'email-' || id,
  issuer,
  id,
  lower(trim(identityEmail)),
  'legacy:' || lower(hex(lower(trim(identityEmail)))),
  'verified',
  createdAt,
  'membership_migration',
  createdAt,
  updatedAt
FROM membership
WHERE identityEmail IS NOT NULL;

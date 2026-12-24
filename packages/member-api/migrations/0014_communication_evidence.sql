CREATE TABLE person_evidence (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  personId TEXT,
  personEmailId TEXT,
  relationshipId TEXT,
  provider TEXT NOT NULL,
  externalObjectId TEXT,
  evidenceKind TEXT NOT NULL,
  observedValueJson TEXT NOT NULL DEFAULT '{}',
  observedAt TEXT NOT NULL,
  importedBy TEXT NOT NULL,
  importJobId TEXT,
  rawReference TEXT,
  fingerprint TEXT NOT NULL,
  confidence INTEGER NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 100),
  reviewStatus TEXT NOT NULL DEFAULT 'pending'
    CHECK (reviewStatus IN ('pending', 'matched', 'approved', 'rejected')),
  createdAt TEXT NOT NULL,
  UNIQUE (issuer, tenantId, fingerprint)
);

CREATE INDEX person_evidence_person_idx
  ON person_evidence(issuer, tenantId, personId, createdAt, id);
CREATE INDEX person_evidence_provider_idx
  ON person_evidence(
    issuer, tenantId, provider, evidenceKind, reviewStatus, createdAt
  );
CREATE INDEX person_evidence_job_idx
  ON person_evidence(issuer, importJobId, id);
CREATE INDEX person_evidence_relationship_idx
  ON person_evidence(issuer, tenantId, relationshipId, id);

CREATE TABLE person_import_job (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('running', 'completed', 'failed')),
  importedCount INTEGER NOT NULL DEFAULT 0 CHECK (importedCount >= 0),
  duplicateCount INTEGER NOT NULL DEFAULT 0 CHECK (duplicateCount >= 0),
  candidateCount INTEGER NOT NULL DEFAULT 0 CHECK (candidateCount >= 0),
  suppressedCount INTEGER NOT NULL DEFAULT 0 CHECK (suppressedCount >= 0),
  reviewCount INTEGER NOT NULL DEFAULT 0 CHECK (reviewCount >= 0),
  failureCount INTEGER NOT NULL DEFAULT 0 CHECK (failureCount >= 0),
  detailsJson TEXT NOT NULL DEFAULT '{}',
  createdBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  completedAt TEXT
);

CREATE INDEX person_import_job_tenant_idx
  ON person_import_job(issuer, tenantId, createdAt, id);

CREATE TABLE communication_reconfirmation_job (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('preview', 'running', 'completed', 'failed')),
  selectedPersonIdsJson TEXT NOT NULL DEFAULT '[]',
  targetListsJson TEXT NOT NULL DEFAULT '[]',
  candidateCount INTEGER NOT NULL DEFAULT 0 CHECK (candidateCount >= 0),
  skippedSuppressedCount INTEGER NOT NULL DEFAULT 0
    CHECK (skippedSuppressedCount >= 0),
  queuedCount INTEGER NOT NULL DEFAULT 0 CHECK (queuedCount >= 0),
  failedCount INTEGER NOT NULL DEFAULT 0 CHECK (failedCount >= 0),
  detailsJson TEXT NOT NULL DEFAULT '{}',
  createdBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  completedAt TEXT
);

CREATE INDEX communication_reconfirmation_job_tenant_idx
  ON communication_reconfirmation_job(issuer, tenantId, createdAt, id);

DROP TRIGGER membership_application_approval;

CREATE TRIGGER membership_application_approval
AFTER UPDATE OF status ON membership_application
FOR EACH ROW
WHEN NEW.status = 'approved' AND OLD.status = 'pending'
BEGIN
  INSERT INTO membership (
    id, issuer, subject, identityEmail, identityDisplayName, status,
    rolesJson, identityKind, createdAt, updatedAt
  )
  VALUES (
    lower(hex(randomblob(4))) || '-' ||
      lower(hex(randomblob(2))) || '-4' ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      substr('89ab', abs(random()) % 4 + 1, 1) ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      lower(hex(randomblob(6))),
    NEW.issuer,
    NEW.subject,
    NEW.identityEmail,
    COALESCE(
      NULLIF(TRIM(NEW.identityDisplayName), ''),
      NULLIF(TRIM(
        COALESCE(json_extract(NEW.payloadJson, '$.firstName'), '') || ' ' ||
        COALESCE(json_extract(NEW.payloadJson, '$.lastName'), '')
      ), '')
    ),
    'active',
    '["member"]',
    'human',
    NEW.updatedAt,
    NEW.updatedAt
  )
  ON CONFLICT(issuer, subject) DO UPDATE SET
    identityEmail = excluded.identityEmail,
    identityDisplayName = excluded.identityDisplayName,
    status = 'active',
    updatedAt = excluded.updatedAt;

  INSERT INTO member_profile (
    issuer, subject, preferredName, country, state, employer,
    jobTitle, city, bio, primaryAffiliation, affiliationsJson,
    jobBoardEmail, newsletter, directoryListing, createdAt, updatedAt
  )
  VALUES (
    NEW.issuer,
    NEW.subject,
    NULLIF(trim(
      COALESCE(json_extract(NEW.payloadJson, '$.firstName'), '') || ' ' ||
      COALESCE(json_extract(NEW.payloadJson, '$.lastName'), '')
    ), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.country'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.state'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.employer'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.jobTitle'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.city'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.bio'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.primaryAffiliation'), ''),
    COALESCE(json_extract(NEW.payloadJson, '$.affiliations'), '[]'),
    CASE WHEN EXISTS (
      SELECT 1
      FROM person_identifier identifier
      JOIN person_relationship relationship
        ON relationship.issuer = identifier.issuer
       AND relationship.personId = identifier.personId
      WHERE identifier.issuer = NEW.issuer
        AND identifier.namespace = 'idp'
        AND identifier.externalId = NEW.subject
        AND identifier.status = 'active'
        AND relationship.relationType = 'jobs_email_subscriber'
        AND relationship.status = 'active'
        AND relationship.supersededById IS NULL
    ) THEN 1 ELSE 0 END,
    CASE WHEN EXISTS (
      SELECT 1
      FROM person_identifier identifier
      JOIN person_relationship relationship
        ON relationship.issuer = identifier.issuer
       AND relationship.personId = identifier.personId
      WHERE identifier.issuer = NEW.issuer
        AND identifier.namespace = 'idp'
        AND identifier.externalId = NEW.subject
        AND identifier.status = 'active'
        AND relationship.relationType = 'newsletter_subscriber'
        AND relationship.status = 'active'
        AND relationship.supersededById IS NULL
    ) THEN 1 ELSE 0 END,
    CASE WHEN json_type(NEW.payloadJson, '$.directoryListing') = 'true'
      THEN 1 ELSE 0 END,
    NEW.updatedAt,
    NEW.updatedAt
  )
  ON CONFLICT(issuer, subject) DO UPDATE SET
    preferredName = excluded.preferredName,
    country = excluded.country,
    state = excluded.state,
    employer = excluded.employer,
    primaryAffiliation = excluded.primaryAffiliation,
    affiliationsJson = excluded.affiliationsJson,
    jobBoardEmail = excluded.jobBoardEmail,
    newsletter = excluded.newsletter,
    directoryListing = excluded.directoryListing,
    jobTitle = excluded.jobTitle,
    city = excluded.city,
    bio = excluded.bio,
    updatedAt = excluded.updatedAt;
END;

UPDATE member_profile
SET
  newsletter = CASE WHEN EXISTS (
    SELECT 1
    FROM person_identifier identifier
    JOIN person_relationship relationship
      ON relationship.issuer = identifier.issuer
     AND relationship.personId = identifier.personId
    WHERE identifier.issuer = member_profile.issuer
      AND identifier.namespace = 'idp'
      AND identifier.externalId = member_profile.subject
      AND identifier.status = 'active'
      AND relationship.relationType = 'newsletter_subscriber'
      AND relationship.status = 'active'
      AND relationship.supersededById IS NULL
  ) THEN 1 ELSE 0 END,
  jobBoardEmail = CASE WHEN EXISTS (
    SELECT 1
    FROM person_identifier identifier
    JOIN person_relationship relationship
      ON relationship.issuer = identifier.issuer
     AND relationship.personId = identifier.personId
    WHERE identifier.issuer = member_profile.issuer
      AND identifier.namespace = 'idp'
      AND identifier.externalId = member_profile.subject
      AND identifier.status = 'active'
      AND relationship.relationType = 'jobs_email_subscriber'
      AND relationship.status = 'active'
      AND relationship.supersededById IS NULL
  ) THEN 1 ELSE 0 END;

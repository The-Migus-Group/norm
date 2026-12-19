CREATE TABLE membership (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  identityEmail TEXT,
  identityDisplayName TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'expired', 'disabled')),
  rolesJson TEXT NOT NULL DEFAULT '[]',
  identityKind TEXT NOT NULL DEFAULT 'human'
    CHECK (identityKind IN ('human', 'shared')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  externalId TEXT,
  scimManaged INTEGER NOT NULL DEFAULT 0 CHECK (scimManaged IN (0, 1)),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, subject)
);

CREATE INDEX membership_email_idx ON membership(identityEmail);
CREATE INDEX membership_status_idx ON membership(status);
CREATE UNIQUE INDEX membership_scim_external_id_idx
  ON membership(issuer, externalId)
  WHERE externalId IS NOT NULL;

CREATE TABLE membership_application (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  identityEmail TEXT NOT NULL,
  identityDisplayName TEXT,
  payloadJson TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewVersion INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, subject)
);

CREATE TABLE member_profile (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  preferredName TEXT,
  country TEXT,
  state TEXT,
  employer TEXT,
  primaryAffiliation TEXT,
  affiliationsJson TEXT NOT NULL DEFAULT '[]',
  jobBoardEmail INTEGER NOT NULL DEFAULT 0 CHECK (jobBoardEmail IN (0, 1)),
  newsletter INTEGER NOT NULL DEFAULT 0 CHECK (newsletter IN (0, 1)),
  deletionRequestedAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE session_policy (
  issuer TEXT NOT NULL PRIMARY KEY,
  accessTokenSeconds INTEGER NOT NULL,
  refreshTokenSeconds INTEGER NOT NULL,
  browserIdleSeconds INTEGER NOT NULL,
  browserMaxSeconds INTEGER NOT NULL,
  updatedBy TEXT,
  updatedAt TEXT NOT NULL
);

CREATE TABLE admin_audit (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  actorSubject TEXT NOT NULL,
  action TEXT NOT NULL,
  targetSubject TEXT,
  detailsJson TEXT NOT NULL DEFAULT '{}',
  createdAt TEXT NOT NULL
);

CREATE TABLE dpop_replay (
  key TEXT NOT NULL PRIMARY KEY,
  expiresAt TEXT NOT NULL
);

CREATE INDEX dpop_replay_expires_at_idx ON dpop_replay(expiresAt);

CREATE TABLE app_session (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  idpSessionId TEXT,
  dpopJkt TEXT NOT NULL,
  membershipVersion INTEGER NOT NULL,
  startedAt TEXT NOT NULL,
  lastActivityAt TEXT NOT NULL,
  expiresAt TEXT NOT NULL,
  revokedAt TEXT,
  createdAt TEXT NOT NULL,
  UNIQUE (issuer, subject, idpSessionId, dpopJkt)
);

CREATE INDEX app_session_subject_idx ON app_session(issuer, subject);
CREATE INDEX app_session_expiry_idx ON app_session(expiresAt);

CREATE TABLE norm_entity (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  tenantId TEXT NOT NULL,
  collection TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
  dataJson TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  createdBy TEXT NOT NULL,
  updatedBy TEXT
);

CREATE INDEX norm_entity_collection_idx
  ON norm_entity(issuer, tenantId, collection, status, updatedAt, id);
CREATE INDEX norm_entity_collection_created_idx
  ON norm_entity(issuer, tenantId, collection, createdAt, id);

CREATE TABLE contact_route (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  displayName TEXT NOT NULL,
  description TEXT,
  sortOrder INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('tenant_contacts', 'custom')),
  recipientsJson TEXT NOT NULL,
  updatedBy TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE contact_route_catalog (
  issuer TEXT NOT NULL PRIMARY KEY,
  updatedBy TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TRIGGER membership_application_preserve_disabled_member
BEFORE UPDATE OF status ON membership_application
FOR EACH ROW
WHEN NEW.status = 'approved'
  AND OLD.status = 'pending'
  AND EXISTS (
    SELECT 1
    FROM membership
    WHERE issuer = NEW.issuer
      AND subject = NEW.subject
      AND status = 'disabled'
  )
BEGIN
  SELECT RAISE(ABORT, 'disabled membership requires explicit reactivation');
END;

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
    NEW.identityDisplayName,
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
    primaryAffiliation, affiliationsJson, jobBoardEmail, newsletter,
    createdAt, updatedAt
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
    NULLIF(json_extract(NEW.payloadJson, '$.primaryAffiliation'), ''),
    COALESCE(json_extract(NEW.payloadJson, '$.affiliations'), '[]'),
    CASE WHEN json_extract(NEW.payloadJson, '$.jobBoardEmail') = 1 THEN 1 ELSE 0 END,
    CASE WHEN json_extract(NEW.payloadJson, '$.newsletter') = 1 THEN 1 ELSE 0 END,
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
    updatedAt = excluded.updatedAt;
END;

CREATE TRIGGER membership_version_after_update
AFTER UPDATE ON membership
WHEN
  OLD.status IS NOT NEW.status OR
  OLD.rolesJson IS NOT NEW.rolesJson OR
  OLD.identityDisplayName IS NOT NEW.identityDisplayName OR
  OLD.identityEmail IS NOT NEW.identityEmail
BEGIN
  UPDATE membership
  SET version = OLD.version + 1
  WHERE id = NEW.id;
END;

CREATE TRIGGER membership_preserve_last_tenant_admin_update
BEFORE UPDATE OF status, rolesJson ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND (
    NEW.status <> 'active'
    OR NOT EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_admin')
  )
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

CREATE TRIGGER membership_preserve_last_tenant_admin_delete
BEFORE DELETE ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

CREATE TRIGGER membership_preserve_last_tenant_contact_update
BEFORE UPDATE OF status, rolesJson ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_contact')
  AND (
    NEW.status <> 'active'
    OR NOT EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_contact')
  )
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_contact')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant contact is required');
END;

CREATE TRIGGER membership_preserve_last_tenant_contact_delete
BEFORE DELETE ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_contact')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_contact')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant contact is required');
END;

CREATE TRIGGER membership_preserve_last_human_tenant_admin_update
BEFORE UPDATE OF status, rolesJson, identityKind ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND OLD.identityKind = 'human'
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND (
    NEW.status <> 'active'
    OR NEW.identityKind <> 'human'
    OR NOT EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_admin')
  )
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

CREATE TRIGGER membership_preserve_last_human_tenant_admin_delete
BEFORE DELETE ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND OLD.identityKind = 'human'
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

CREATE TRIGGER membership_require_human_tenant_admin_insert
BEFORE INSERT ON membership
FOR EACH ROW
WHEN NEW.status = 'active'
  AND NEW.identityKind = 'shared'
  AND EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = NEW.issuer
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

CREATE TRIGGER membership_require_human_tenant_admin_update
BEFORE UPDATE OF status, rolesJson, identityKind ON membership
FOR EACH ROW
WHEN NEW.status = 'active'
  AND NEW.identityKind = 'shared'
  AND EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = NEW.issuer
      AND other.id <> NEW.id
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

-- Norm member-api v1 baseline (proposed packages/member-api/migrations/0001_v1_baseline.sql).
--
-- One D1 database per tenant. The `tenant` row binds the database to exactly
-- one issuer and tenant; no other table repeats either value.
--
-- The model is people, entities, and relationships:
--   person        a human the tenant knows about
--   identifier    how we reach or recognize a person (email, provider IDs,
--                 and the IDs of people merged into them)
--   account       an IdP subject that signs in as a person
--   entity        anything a person can relate to (the tenant itself, lists,
--                 purposes, contact topics, events, campaigns, ...)
--   relationship  person --relationType--> entity, with a status
--
-- Membership is the governed `member` relationship to the `tenant` entity;
-- an application is the governed `applicant` relationship to it.
--
-- SQL holds invariants only: referential integrity, authorization safety
-- (governed relationship vocabulary, last tenant administrator and contact),
-- entitlement freshness (account.version), and append-only history.
-- Business transitions (approval, merge, subscription flows, imports) live in
-- TypeScript services behind the store layer.
--
-- D1 enforces foreign keys. Every reference is declared, and no reference
-- cascades: removing a referenced row requires the service to move or remove
-- its dependents first, so a missed step fails instead of leaving orphans.
--
-- Layout: tables, then views, then rules (triggers), then seeds. There is at
-- most one trigger per table, timing, and event, because SQLite does not
-- define the order in which several triggers on one event run. Triggers are
-- named <table>_<timing>_<event>, and each statement in a body enforces the
-- rule commented above it. Triggers run once per row, and each run sees the
-- database as it is at that point in the statement.
--
-- Never use REPLACE (INSERT OR REPLACE, REPLACE INTO, UPDATE OR REPLACE, or
-- ON CONFLICT REPLACE). It deletes conflicting rows without firing delete
-- triggers, which would bypass the rules below. The migration validator and
-- the member-api lint configuration reject it.

-- Tables ---------------------------------------------------------------------

CREATE TABLE tenant (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  issuer TEXT NOT NULL CHECK (issuer <> ''),
  tenantId TEXT NOT NULL CHECK (tenantId <> ''),
  browserIdleSeconds INTEGER CHECK (browserIdleSeconds > 0),
  browserMaxSeconds INTEGER CHECK (browserMaxSeconds > 0),
  policyUpdatedBy TEXT,
  policyUpdatedAt TEXT,
  createdAt TEXT NOT NULL
);

-- status governs contact, not access: `suppressed` and `erased` people are
-- never contacted. Access comes from accounts and the member relationship,
-- which erasure removes. A merged person is deleted; the survivor keeps a
-- `person` identifier holding the old ID.
CREATE TABLE person (
  id TEXT NOT NULL PRIMARY KEY,
  displayName TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suppressed', 'erased')),
  attributesJson TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(attributesJson) AND json_type(attributesJson) = 'object'),
  erasureRequestedAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  erasedAt TEXT
);

CREATE INDEX person_updated_idx ON person(updatedAt, id);
CREATE INDEX person_display_name_idx ON person(displayName);

-- Email values are stored normalized. A verified email has exactly one owner;
-- every other namespace is globally unique regardless of status. IdP subjects
-- live in `account`, never here.
--
-- Namespace `person` holds merge aliases: value is the ID of a person merged
-- into personId. Only the merge batch writes them. Because they are globally
-- unique, a person is merged at most once; because later merges move them to
-- the new survivor, an old ID resolves in one lookup.
--
-- A suppressed email is the one case where a row for a value blocks mail to
-- that value on every other row (see deliverable_identifier). Only the unique
-- owner of a value may be suppressed, and a suppression is the exclusive owner
-- of its value, so an unverified row written through a public path can never
-- silence someone else's address. A suppression records when it was decided
-- (suppressedAt); it does not require prior verification, because a provider
-- decision such as a hard bounce or a spam report can fall on an address the
-- tenant has not verified.
CREATE TABLE identifier (
  id TEXT NOT NULL PRIMARY KEY,
  personId TEXT NOT NULL REFERENCES person(id),
  namespace TEXT NOT NULL
    CHECK (namespace <> '' AND namespace = lower(namespace) AND namespace <> 'idp'),
  value TEXT NOT NULL CHECK (value <> ''),
  status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (status IN ('unverified', 'verified', 'suppressed', 'superseded')),
  source TEXT,
  verifiedAt TEXT,
  suppressedAt TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (namespace, value, personId),
  CHECK (namespace <> 'email' OR value = lower(trim(value))),
  CHECK (status <> 'suppressed' OR suppressedAt IS NOT NULL)
);

CREATE UNIQUE INDEX identifier_owner_idx
  ON identifier(namespace, value)
  WHERE namespace <> 'email' OR status IN ('verified', 'suppressed');
CREATE INDEX identifier_person_idx ON identifier(personId, namespace);

-- An IdP subject that signs in as a person. email and displayName mirror the
-- IdP. version is the entitlement freshness counter: rules bump it on every
-- change to the entitlement snapshot. Services never write it; the ETL sets it
-- once, last, to carry each legacy counter forward.
CREATE TABLE account (
  subject TEXT NOT NULL PRIMARY KEY CHECK (subject <> ''),
  personId TEXT NOT NULL REFERENCES person(id),
  email TEXT CHECK (email IS NULL OR email = lower(trim(email))),
  displayName TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  externalId TEXT,
  scimManaged INTEGER NOT NULL DEFAULT 0 CHECK (scimManaged IN (0, 1)),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX account_person_idx ON account(personId);
CREATE INDEX account_email_idx ON account(email);
CREATE UNIQUE INDEX account_external_id_idx
  ON account(externalId)
  WHERE externalId IS NOT NULL;

-- Administrative roles. `member` is not a role: it is the member relationship.
-- A role lives and dies with its person's membership: it needs one to be
-- granted, is suspended while the membership is not active, and is released
-- when the membership is deleted. Rows are inserted and deleted, never
-- updated, so every removal passes the last-holder rule.
CREATE TABLE account_role (
  subject TEXT NOT NULL REFERENCES account(subject),
  role TEXT NOT NULL CHECK (
    role IN ('delegate_admin', 'tenant_admin', 'delegate_contact', 'tenant_contact')
  ),
  createdAt TEXT NOT NULL,
  PRIMARY KEY (subject, role)
) WITHOUT ROWID;

CREATE INDEX account_role_role_idx ON account_role(role, subject);

-- Entities are partitioned between the tenant and Norm by collection and by
-- ID, so neither side can ever address the other's rows. Collection names
-- that start with a letter belong to the tenant and are served by the
-- collections API, which accepts only configured names matching
-- ^[a-z][a-z0-9_-]{0,63}$ and mints UUID IDs. Names that start with `_`
-- belong to Norm, are managed by dedicated services, can never be reached
-- through that API, and use readable IDs that tenant IDs can never take:
--   _tenant          `tenant`, the singleton that anchors membership
--   _purposes        `purpose:<slug>`; dataJson.default is a person's status
--                    when they have no consent relationship to the purpose
--   _contact_topics  `contact:<slug>`; public contact-form topics, with
--                    `handles` relationships naming custom recipients
-- An entity never changes its ID or collection.
CREATE TABLE entity (
  id TEXT NOT NULL PRIMARY KEY,
  collection TEXT NOT NULL CHECK (collection <> ''),
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
  dataJson TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(dataJson) AND json_type(dataJson) = 'object'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  createdBy TEXT NOT NULL,
  updatedBy TEXT,
  CHECK (
    CASE collection
      WHEN '_tenant' THEN id = 'tenant'
      WHEN '_purposes' THEN id GLOB 'purpose:?*'
      WHEN '_contact_topics' THEN id GLOB 'contact:?*'
      ELSE substr(collection, 1, 1) <> '_' AND instr(id, ':') = 0 AND id <> 'tenant'
    END
  )
);

CREATE INDEX entity_collection_idx
  ON entity(collection, status, updatedAt, id);
CREATE INDEX entity_collection_created_idx
  ON entity(collection, createdAt, id);

-- relationType names the role; the entity names the thing. Most types are an
-- open vocabulary governed by collection configuration. `member`, `applicant`,
-- and `consent` are governed here because authorization and compliance read
-- them directly. Member and applicant relationships can only be created by the
-- application, admin, and SCIM paths, so imported or corpus data can never
-- grant access.
CREATE TABLE relationship (
  id TEXT NOT NULL PRIMARY KEY,
  personId TEXT NOT NULL REFERENCES person(id),
  relationType TEXT NOT NULL CHECK (relationType <> ''),
  entityId TEXT NOT NULL REFERENCES entity(id),
  status TEXT NOT NULL CHECK (status <> ''),
  attributesJson TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(attributesJson) AND json_type(attributesJson) = 'object'),
  source TEXT NOT NULL CHECK (source <> ''),
  externalId TEXT,
  startsAt TEXT,
  endsAt TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (personId, relationType, entityId),
  CHECK (
    relationType NOT IN ('member', 'applicant')
    OR (entityId = 'tenant' AND source IN ('application', 'admin', 'scim'))
  ),
  CHECK (
    relationType <> 'member'
    OR status IN ('pending', 'active', 'expired', 'disabled')
  ),
  CHECK (
    relationType <> 'applicant'
    OR status IN ('pending', 'approved', 'rejected')
  ),
  CHECK (relationType <> 'consent' OR status IN ('granted', 'withdrawn'))
);

CREATE INDEX relationship_person_idx
  ON relationship(personId, updatedAt, id);
CREATE INDEX relationship_entity_idx
  ON relationship(entityId, relationType, status, updatedAt);
CREATE INDEX relationship_type_idx
  ON relationship(relationType, status, updatedAt, id);
CREATE UNIQUE INDEX relationship_external_idx
  ON relationship(relationType, externalId)
  WHERE externalId IS NOT NULL;

CREATE TABLE job (
  id TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('import', 'reconfirmation')),
  status TEXT NOT NULL
    CHECK (status IN ('preview', 'running', 'completed', 'failed')),
  paramsJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(paramsJson)),
  resultJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(resultJson)),
  createdBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  completedAt TEXT,
  CHECK (kind = 'reconfirmation' OR status <> 'preview')
);

CREATE INDEX job_kind_idx ON job(kind, createdAt, id);

-- Imported observations about a person. Evidence never grants access.
CREATE TABLE evidence (
  id TEXT NOT NULL PRIMARY KEY,
  personId TEXT REFERENCES person(id),
  identifierId TEXT REFERENCES identifier(id),
  relationshipId TEXT REFERENCES relationship(id),
  jobId TEXT REFERENCES job(id),
  provider TEXT NOT NULL,
  externalObjectId TEXT,
  evidenceKind TEXT NOT NULL,
  observedValueJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(observedValueJson)),
  observedAt TEXT NOT NULL,
  importedBy TEXT NOT NULL,
  rawReference TEXT,
  fingerprint TEXT NOT NULL UNIQUE,
  confidence INTEGER NOT NULL DEFAULT 0 CHECK (confidence BETWEEN 0 AND 100),
  reviewStatus TEXT NOT NULL DEFAULT 'pending'
    CHECK (reviewStatus IN ('pending', 'matched', 'approved', 'rejected')),
  createdAt TEXT NOT NULL
);

CREATE INDEX evidence_person_idx ON evidence(personId, createdAt, id);
CREATE INDEX evidence_provider_idx
  ON evidence(provider, evidenceKind, reviewStatus, createdAt);
CREATE INDEX evidence_job_idx ON evidence(jobId, id);
CREATE INDEX evidence_relationship_idx ON evidence(relationshipId, id);

-- One append-only history for administrative actions, relationship
-- transitions, merges, and provider events. Identifiers and coded values only:
-- detailsJson must not contain emails, tokens, message bodies, free text, or
-- other personal data. References are deliberately not foreign keys: history
-- outlives the rows it describes. Provider webhooks dedupe through
-- idempotencyKey (`payment:<provider>:<providerEventId>`).
CREATE TABLE event (
  id TEXT NOT NULL PRIMARY KEY,
  createdAt TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL CHECK (action <> ''),
  personId TEXT,
  relationshipId TEXT,
  entityId TEXT,
  subject TEXT,
  fromStatus TEXT,
  toStatus TEXT,
  detailsJson TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(detailsJson) AND json_type(detailsJson) = 'object'),
  idempotencyKey TEXT
);

CREATE INDEX event_created_idx ON event(createdAt, id);
CREATE INDEX event_person_idx
  ON event(personId, createdAt, id)
  WHERE personId IS NOT NULL;
CREATE INDEX event_relationship_idx
  ON event(relationshipId, createdAt, id)
  WHERE relationshipId IS NOT NULL;
CREATE INDEX event_entity_idx
  ON event(entityId, createdAt, id)
  WHERE entityId IS NOT NULL;
CREATE INDEX event_subject_idx
  ON event(subject, createdAt, id)
  WHERE subject IS NOT NULL;
CREATE UNIQUE INDEX event_idempotency_idx
  ON event(idempotencyKey)
  WHERE idempotencyKey IS NOT NULL;

-- Reconciled state of each provider payment. Every provider event that
-- changes it is recorded in `event`.
CREATE TABLE payment (
  id TEXT NOT NULL PRIMARY KEY,
  personId TEXT REFERENCES person(id),
  relationshipId TEXT REFERENCES relationship(id),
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
  referenceJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(referenceJson)),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (provider, providerPaymentId)
);

CREATE INDEX payment_person_idx ON payment(personId, occurredAt, id);
CREATE INDEX payment_relationship_idx ON payment(relationshipId, occurredAt, id);
CREATE INDEX payment_reconciliation_idx
  ON payment(reconciliationStatus, updatedAt);
CREATE INDEX payment_customer_idx
  ON payment(provider, providerCustomerId)
  WHERE providerCustomerId IS NOT NULL;

-- Signed one-time links. The token is HMAC(secret, issuer, id, purpose,
-- expiresAt); preserving id keeps outstanding links valid across migrations.
CREATE TABLE action (
  id TEXT NOT NULL PRIMARY KEY,
  personId TEXT NOT NULL REFERENCES person(id),
  identifierId TEXT NOT NULL REFERENCES identifier(id),
  relationshipId TEXT REFERENCES relationship(id),
  purpose TEXT NOT NULL CHECK (
    purpose IN (
      'confirm_relationship',
      'cancel_relationship',
      'confirm_communication_preferences'
    )
  ),
  targetStatus TEXT,
  payloadJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payloadJson)),
  expiresAt TEXT NOT NULL,
  consumedAt TEXT,
  cancelledAt TEXT,
  createdAt TEXT NOT NULL,
  CHECK (consumedAt IS NULL OR cancelledAt IS NULL)
);

CREATE INDEX action_person_idx ON action(personId, createdAt);
CREATE INDEX action_pending_idx
  ON action(identifierId, purpose, createdAt)
  WHERE consumedAt IS NULL AND cancelledAt IS NULL;
CREATE INDEX action_relationship_idx
  ON action(relationshipId)
  WHERE relationshipId IS NOT NULL;
CREATE INDEX action_expiry_idx ON action(expiresAt);

-- One outbox for every member-api email. Person recipients are resolved
-- through deliverable_identifier at send time, so no address is copied here
-- and a suppression or erasure also stops mail already queued. `contact`
-- payloads hold the submitted message until retention.
CREATE TABLE outbox (
  id TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'contact',
      'membership_application_pending',
      'membership_application_decision',
      'person_action'
    )
  ),
  dedupeKey TEXT NOT NULL UNIQUE,
  payloadJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payloadJson)),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sending', 'handed_off', 'failed')),
  attemptCount INTEGER NOT NULL DEFAULT 0 CHECK (attemptCount >= 0),
  nextAttemptAt INTEGER NOT NULL,
  leaseUntil INTEGER,
  lastError TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX outbox_due_idx ON outbox(state, nextAttemptAt, createdAt);
CREATE INDEX outbox_retention_idx ON outbox(state, updatedAt);

-- A session may exist for a subject with no account (entitlement `none`).
-- Rows are revoked, never deleted: a revoked row is the tombstone that stops
-- a still-valid IdP token from starting the same session again.
CREATE TABLE app_session (
  id TEXT NOT NULL PRIMARY KEY,
  subject TEXT NOT NULL,
  idpSessionId TEXT,
  dpopJkt TEXT NOT NULL,
  membershipVersion INTEGER NOT NULL,
  startedAt TEXT NOT NULL,
  lastActivityAt TEXT NOT NULL,
  expiresAt TEXT NOT NULL,
  revokedAt TEXT,
  createdAt TEXT NOT NULL,
  UNIQUE (subject, idpSessionId, dpopJkt)
);

CREATE INDEX app_session_subject_idx ON app_session(subject);
CREATE INDEX app_session_expiry_idx ON app_session(expiresAt);

CREATE TABLE dpop_replay (
  key TEXT NOT NULL PRIMARY KEY,
  expiresAt TEXT NOT NULL
);

CREATE INDEX dpop_replay_expires_at_idx ON dpop_replay(expiresAt);

-- Substring search over accounts, maintained by the account and person rules.
-- The API joins results to the member relationship before returning anything.
CREATE VIRTUAL TABLE member_search USING fts5(
  searchId UNINDEXED,
  searchText,
  tokenize = 'trigram'
);

-- Views ----------------------------------------------------------------------

-- A role is effective only while its account's person is an active member.
-- Token roles come from account_role; this view decides whether they count.
CREATE VIEW active_role AS
SELECT role.subject, role.role
FROM account_role role
JOIN account ON account.subject = role.subject
JOIN relationship member
  ON member.personId = account.personId
 AND member.relationType = 'member'
 AND member.entityId = 'tenant'
 AND member.status = 'active';

-- The only identifiers mail may be sent to: not suppressed or superseded,
-- owned by an active person, and not a value with a suppressed owner row.
-- A suppression therefore stops mail to its address on every row that lists
-- it, so another person record cannot be used to reach an address whose owner
-- is suppressed. Every send path reads recipients from here, and filters to
-- the namespace it sends to.
CREATE VIEW deliverable_identifier AS
SELECT identifier.id, identifier.personId, identifier.namespace,
  identifier.value, identifier.status
FROM identifier
JOIN person ON person.id = identifier.personId AND person.status = 'active'
WHERE identifier.status IN ('unverified', 'verified')
  AND NOT EXISTS (
    SELECT 1 FROM identifier blocked
    WHERE blocked.namespace = identifier.namespace
      AND blocked.value = identifier.value
      AND blocked.status = 'suppressed'
  );

CREATE VIEW member_search_document AS
SELECT account.subject AS searchId,
  COALESCE(person.displayName, account.displayName, '') || ' ' ||
  COALESCE(account.email, '') || ' ' ||
  account.subject || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.employer'), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.jobTitle'), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.country'), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.state'), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.primaryAffiliation'), '')
    AS searchText
FROM account
JOIN person ON person.id = account.personId;

-- Rules ----------------------------------------------------------------------
--
-- Last-holder rule: once the tenant has an active tenant administrator or an
-- active tenant contact, it keeps at least one. Each check fires only when the
-- changed row was an active holder, so bootstrap and cleanup of inactive
-- holders are unaffected. Because checks run per row, a statement that removes
-- every holder fails on the row that removes the last one, and a swap written
-- as one multi-row statement may fail closed; write swaps as grant, then
-- release.
--
-- Entitlement freshness: the entitlement snapshot for a subject is derived
-- from its account, its roles, and its person's member relationship. Any change
-- to those inputs bumps account.version so app sessions detect staleness.

CREATE TRIGGER tenant_before_update
BEFORE UPDATE OF issuer, tenantId ON tenant
FOR EACH ROW
WHEN OLD.issuer IS NOT NEW.issuer OR OLD.tenantId IS NOT NEW.tenantId
BEGIN
  -- The database serves one issuer and tenant for life.
  SELECT RAISE(ABORT, 'tenant binding is immutable');
END;

CREATE TRIGGER tenant_before_delete
BEFORE DELETE ON tenant
FOR EACH ROW
BEGIN
  -- The database serves one issuer and tenant for life.
  SELECT RAISE(ABORT, 'tenant binding is immutable');
END;

CREATE TRIGGER entity_before_update
BEFORE UPDATE ON entity
FOR EACH ROW
BEGIN
  -- The membership anchor and purposes never change: a new meaning is a new
  -- purpose.
  SELECT RAISE(ABORT, 'system entity is immutable')
  WHERE OLD.collection IN ('_tenant', '_purposes');
  -- An entity never changes its ID or collection, so no row crosses the
  -- partition and no entity becomes the membership anchor or a purpose.
  SELECT RAISE(ABORT, 'entity identity is immutable')
  WHERE OLD.id IS NOT NEW.id OR OLD.collection IS NOT NEW.collection;
END;

CREATE TRIGGER entity_before_delete
BEFORE DELETE ON entity
FOR EACH ROW
WHEN OLD.collection IN ('_tenant', '_purposes')
BEGIN
  -- The membership anchor and purposes are never deleted, even when nothing
  -- references them. Foreign keys already keep every referenced entity.
  SELECT RAISE(ABORT, 'system entity is immutable');
END;

CREATE TRIGGER relationship_before_update
BEFORE UPDATE ON relationship
FOR EACH ROW
BEGIN
  -- A relationship never changes its type or the entity it links to.
  SELECT RAISE(ABORT, 'relationship type and entity are immutable')
  WHERE OLD.relationType IS NOT NEW.relationType
    OR OLD.entityId IS NOT NEW.entityId;
  -- Memberships and applications stay with their person. A merge requires the
  -- survivor to hold a twin of equal status instead of moving them.
  SELECT RAISE(ABORT, 'governed relationships cannot move')
  WHERE OLD.relationType IN ('member', 'applicant')
    AND OLD.personId IS NOT NEW.personId;
  -- Approving an application never reactivates a disabled member. ETL loads
  -- of historical approved applications are inserts and are not affected.
  SELECT RAISE(ABORT, 'disabled membership requires explicit reactivation')
  WHERE NEW.relationType = 'applicant'
    AND OLD.status = 'pending'
    AND NEW.status = 'approved'
    AND EXISTS (
      SELECT 1 FROM relationship member
      WHERE member.personId = NEW.personId
        AND member.relationType = 'member'
        AND member.status = 'disabled'
    );
END;

CREATE TRIGGER relationship_after_insert
AFTER INSERT ON relationship
FOR EACH ROW
WHEN NEW.relationType = 'member'
BEGIN
  -- Entitlement freshness.
  UPDATE account SET version = version + 1 WHERE personId = NEW.personId;
END;

CREATE TRIGGER relationship_after_update
AFTER UPDATE OF status ON relationship
FOR EACH ROW
WHEN OLD.relationType = 'member' AND OLD.status IS NOT NEW.status
BEGIN
  -- Last-holder rule.
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      WHERE account.personId = OLD.personId AND role.role = 'tenant_admin'
    )
    AND NOT EXISTS (SELECT 1 FROM active_role WHERE role = 'tenant_admin');
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      WHERE account.personId = OLD.personId AND role.role = 'tenant_contact'
    )
    AND NOT EXISTS (SELECT 1 FROM active_role WHERE role = 'tenant_contact');
  -- Entitlement freshness.
  UPDATE account SET version = version + 1 WHERE personId = NEW.personId;
END;

CREATE TRIGGER relationship_after_delete
AFTER DELETE ON relationship
FOR EACH ROW
WHEN OLD.relationType = 'member'
BEGIN
  -- Last-holder rule, checked before the roles are released below.
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      WHERE account.personId = OLD.personId AND role.role = 'tenant_admin'
    )
    AND NOT EXISTS (SELECT 1 FROM active_role WHERE role = 'tenant_admin');
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      WHERE account.personId = OLD.personId AND role.role = 'tenant_contact'
    )
    AND NOT EXISTS (SELECT 1 FROM active_role WHERE role = 'tenant_contact');
  -- Roles live and die with the membership.
  DELETE FROM account_role
  WHERE subject IN (SELECT subject FROM account WHERE personId = OLD.personId);
  -- Entitlement freshness.
  UPDATE account SET version = version + 1 WHERE personId = OLD.personId;
END;

CREATE TRIGGER account_role_before_update
BEFORE UPDATE ON account_role
FOR EACH ROW
BEGIN
  -- Roles are granted and released, never rewritten.
  SELECT RAISE(ABORT, 'account roles are insert-only');
END;

CREATE TRIGGER account_role_after_insert
AFTER INSERT ON account_role
FOR EACH ROW
BEGIN
  -- A role needs a membership to live and die with.
  SELECT RAISE(ABORT, 'account roles require a membership')
  WHERE NOT EXISTS (
    SELECT 1 FROM account
    JOIN relationship member
      ON member.personId = account.personId
     AND member.relationType = 'member'
    WHERE account.subject = NEW.subject
  );
  -- Entitlement freshness.
  UPDATE account SET version = version + 1 WHERE subject = NEW.subject;
END;

CREATE TRIGGER account_role_after_delete
AFTER DELETE ON account_role
FOR EACH ROW
BEGIN
  -- Last-holder rule.
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.role = 'tenant_admin'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN relationship member
        ON member.personId = account.personId
       AND member.relationType = 'member'
       AND member.status = 'active'
      WHERE account.subject = OLD.subject
    )
    AND NOT EXISTS (SELECT 1 FROM active_role WHERE role = 'tenant_admin');
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.role = 'tenant_contact'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN relationship member
        ON member.personId = account.personId
       AND member.relationType = 'member'
       AND member.status = 'active'
      WHERE account.subject = OLD.subject
    )
    AND NOT EXISTS (SELECT 1 FROM active_role WHERE role = 'tenant_contact');
  -- Entitlement freshness.
  UPDATE account SET version = version + 1 WHERE subject = OLD.subject;
END;

CREATE TRIGGER account_after_insert
AFTER INSERT ON account
FOR EACH ROW
BEGIN
  -- Member search follows accounts.
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText FROM member_search_document
  WHERE searchId = NEW.subject;
END;

CREATE TRIGGER account_after_update
AFTER UPDATE OF email, displayName, personId ON account
FOR EACH ROW
WHEN OLD.email IS NOT NEW.email
  OR OLD.displayName IS NOT NEW.displayName
  OR OLD.personId IS NOT NEW.personId
BEGIN
  -- An account keeps its roles only when it moves between people whose
  -- memberships have the same status, so a move never grants, revokes, or
  -- orphans a role.
  SELECT RAISE(ABORT, 'account roles require a matching membership')
  WHERE OLD.personId IS NOT NEW.personId
    AND EXISTS (SELECT 1 FROM account_role WHERE subject = NEW.subject)
    AND (
      SELECT status FROM relationship
      WHERE personId = OLD.personId AND relationType = 'member'
    ) IS NOT (
      SELECT status FROM relationship
      WHERE personId = NEW.personId AND relationType = 'member'
    );
  -- Entitlement freshness.
  UPDATE account SET version = version + 1 WHERE subject = NEW.subject;
  -- Member search follows accounts.
  DELETE FROM member_search WHERE searchId = OLD.subject;
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText FROM member_search_document
  WHERE searchId = NEW.subject;
END;

CREATE TRIGGER account_after_delete
AFTER DELETE ON account
FOR EACH ROW
BEGIN
  -- A recreated account restarts at version 1, so the old account's sessions
  -- are revoked rather than left to match the new counter.
  UPDATE app_session
  SET revokedAt = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE subject = OLD.subject AND revokedAt IS NULL;
  -- Member search follows accounts.
  DELETE FROM member_search WHERE searchId = OLD.subject;
END;

CREATE TRIGGER person_after_update
AFTER UPDATE OF displayName, attributesJson ON person
FOR EACH ROW
WHEN OLD.displayName IS NOT NEW.displayName
  OR OLD.attributesJson IS NOT NEW.attributesJson
BEGIN
  -- Member search follows people.
  DELETE FROM member_search
  WHERE searchId IN (SELECT subject FROM account WHERE personId = NEW.id);
  INSERT INTO member_search(searchId, searchText)
  SELECT document.searchId, document.searchText
  FROM member_search_document document
  JOIN account ON account.subject = document.searchId
  WHERE account.personId = NEW.id;
END;

CREATE TRIGGER identifier_before_insert
BEFORE INSERT ON identifier
FOR EACH ROW
WHEN NEW.namespace = 'person'
BEGIN
  -- A merge goes from an active person to a different active person. The
  -- alias is written while the source still exists, so a merge batch that
  -- raced a suppression or erasure of either side, or a merge of its target,
  -- fails whole. An alias may name no person so the ETL can carry legacy
  -- merged IDs.
  SELECT RAISE(ABORT, 'person merge requires active people')
  WHERE NEW.value = NEW.personId
    OR EXISTS (SELECT 1 FROM person WHERE id = NEW.value AND status <> 'active')
    OR NOT EXISTS (
      SELECT 1 FROM person WHERE id = NEW.personId AND status = 'active'
    );
END;

CREATE TRIGGER event_before_update
BEFORE UPDATE ON event
FOR EACH ROW
BEGIN
  -- History is append-only.
  SELECT RAISE(ABORT, 'event history is append-only');
END;

CREATE TRIGGER event_before_delete
BEFORE DELETE ON event
FOR EACH ROW
BEGIN
  -- History is append-only.
  SELECT RAISE(ABORT, 'event history is append-only');
END;

CREATE TRIGGER payment_before_update
BEFORE UPDATE OF provider, providerPaymentId ON payment
FOR EACH ROW
WHEN OLD.provider IS NOT NEW.provider
  OR OLD.providerPaymentId IS NOT NEW.providerPaymentId
BEGIN
  -- A payment never changes which provider payment it describes.
  SELECT RAISE(ABORT, 'payment ledger is append-only');
END;

CREATE TRIGGER payment_before_delete
BEFORE DELETE ON payment
FOR EACH ROW
BEGIN
  -- A payment is never deleted.
  SELECT RAISE(ABORT, 'payment ledger is append-only');
END;

-- Seeds ----------------------------------------------------------------------

-- `tenant` anchors membership. Purposes anchor consent; dataJson.default is
-- the effective status when a person has no consent relationship. Contact
-- topics start as Norm's defaults, routed to tenant contacts; tenants edit,
-- reorder, replace, or remove them.
WITH seed(id, collection, dataJson) AS (
  VALUES
    ('tenant', '_tenant', '{}'),
    ('purpose:directory_listing', '_purposes', '{"default":"withdrawn"}'),
    ('purpose:marketing', '_purposes', '{"default":"withdrawn"}'),
    ('purpose:sale_or_share', '_purposes', '{"default":"granted"}'),
    ('contact:general', '_contact_topics',
      '{"displayName":"General inquiry","sortOrder":0,"mode":"tenant_contacts"}'),
    ('contact:sponsorship', '_contact_topics',
      '{"displayName":"Sponsorship","sortOrder":1,"mode":"tenant_contacts"}'),
    ('contact:membership', '_contact_topics',
      '{"displayName":"Membership","sortOrder":2,"mode":"tenant_contacts"}'),
    ('contact:events', '_contact_topics',
      '{"displayName":"Events","sortOrder":3,"mode":"tenant_contacts"}'),
    ('contact:media', '_contact_topics',
      '{"displayName":"Media and press","sortOrder":4,"mode":"tenant_contacts"}')
)
INSERT INTO entity (
  id, collection, status, dataJson, version, createdAt, updatedAt, createdBy
)
SELECT id, collection, 'published', dataJson, 1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'system'
FROM seed;

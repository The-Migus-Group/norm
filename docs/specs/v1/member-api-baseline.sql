-- Norm member-api v1 baseline (proposed packages/member-api/migrations/0001_v1_baseline.sql).
--
-- One D1 database per tenant. The `tenant` row binds the database to exactly
-- one issuer and tenant; no other table repeats either value.
--
-- The model is people, entities, and relationships:
--   person        a human the tenant knows about
--   identifier    how we reach or recognize a person (email, provider IDs,
--                 and the IDs of people merged into them)
--   account       an IdP subject for a human or operator identity
--   entity        anything a person or entity can relate to
--   relationship  person-or-entity --relationType--> entity, with a status
--
-- Membership is a governed `member` relationship to a benefit-bearing entity
-- that grants entitlement:member. An application is the governed `applicant`
-- relationship to the tenant entity.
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

-- An IdP subject that signs in as a person or is an explicitly managed
-- operator identity. Human accounts require a person; operator accounts do
-- not. email and displayName mirror the IdP. version is a conservative
-- entitlement freshness counter.
CREATE TABLE account (
  subject TEXT NOT NULL PRIMARY KEY CHECK (subject <> ''),
  personId TEXT REFERENCES person(id),
  kind TEXT NOT NULL DEFAULT 'human'
    CHECK (kind IN ('human', 'operator')),
  email TEXT CHECK (email IS NULL OR email = lower(trim(email))),
  displayName TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  externalId TEXT,
  scimManaged INTEGER NOT NULL DEFAULT 0 CHECK (scimManaged IN (0, 1)),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  CHECK (
    (kind = 'human' AND personId IS NOT NULL)
    OR (kind = 'operator' AND personId IS NULL)
  )
);

CREATE INDEX account_person_idx ON account(personId);
CREATE INDEX account_email_idx ON account(email);
CREATE UNIQUE INDEX account_external_id_idx
  ON account(externalId)
  WHERE externalId IS NOT NULL;

-- Administrative roles. `member` is derived, never stored. Human roles live
-- and die with an effective membership. Operator accounts may hold only
-- tenant_admin or tenant_contact. Rows are inserted and deleted, never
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
--   _entitlements    `entitlement:<slug>`; grants used by authorization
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
      WHEN '_entitlements' THEN id GLOB 'entitlement:?*'
      WHEN '_contact_topics' THEN id GLOB 'contact:?*'
      ELSE substr(collection, 1, 1) <> '_' AND instr(id, ':') = 0 AND id <> 'tenant'
    END
  )
);

CREATE INDEX entity_collection_idx
  ON entity(collection, status, updatedAt, id);
CREATE INDEX entity_collection_created_idx
  ON entity(collection, createdAt, id);

-- Relationship names and state vocabularies are configured data, not
-- application guesses. The trusted ETL inserts tenant-specific open types
-- before it loads relationships.
CREATE TABLE relationship_type (
  name TEXT NOT NULL PRIMARY KEY
    CHECK (
      name <> '' AND name = lower(name)
      AND name NOT GLOB '*[^a-z0-9_]*'
    ),
  subjectKind TEXT NOT NULL
    CHECK (subjectKind IN ('person', 'entity', 'either')),
  targetCollection TEXT,
  statusesJson TEXT NOT NULL
    CHECK (
      json_valid(statusesJson)
      AND json_type(statusesJson) = 'array'
      AND json_array_length(statusesJson) > 0
    ),
  createdAt TEXT NOT NULL
);

-- relationType names the role; entityId names the target. Exactly one of
-- subjectPersonId and subjectEntityId is present, so one table supports both
-- person-to-entity and entity-to-entity relationships. Current state is a
-- mutable projection; subject, type, target, source, and creation time are
-- immutable. State transitions are committed with an append-only event.
CREATE TABLE relationship (
  id TEXT NOT NULL PRIMARY KEY,
  subjectPersonId TEXT REFERENCES person(id),
  subjectEntityId TEXT REFERENCES entity(id),
  relationType TEXT NOT NULL REFERENCES relationship_type(name),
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
  UNIQUE (subjectPersonId, relationType, entityId),
  UNIQUE (subjectEntityId, relationType, entityId),
  CHECK (
    (subjectPersonId IS NULL) <> (subjectEntityId IS NULL)
  ),
  CHECK (
    relationType <> 'applicant'
    OR (
      subjectPersonId IS NOT NULL
      AND entityId = 'tenant'
      AND source IN ('application', 'admin', 'scim', 'legacy_migration')
    )
  ),
  CHECK (
    relationType <> 'member'
    OR (
      subjectPersonId IS NOT NULL
      AND status IN ('pending', 'active', 'expired', 'disabled')
      AND source IN (
        'application', 'admin', 'scim', 'legacy_migration'
      )
    )
  ),
  CHECK (
    relationType <> 'applicant'
    OR status IN ('pending', 'approved', 'rejected')
  ),
  CHECK (
    relationType <> 'consent'
    OR (
      subjectPersonId IS NOT NULL
      AND status IN ('granted', 'withdrawn')
    )
  ),
  CHECK (
    relationType <> 'grants'
    OR (
      subjectEntityId IS NOT NULL
      AND status IN ('active', 'revoked')
      AND source IN ('security_config', 'legacy_migration')
    )
  ),
  CHECK (
    relationType <> 'subscribed'
    OR (
      subjectPersonId IS NOT NULL
      AND status IN ('pending', 'active', 'unsubscribed', 'suppressed')
    )
  ),
  CHECK (
    relationType <> 'employed_by'
    OR (
      subjectPersonId IS NOT NULL
      AND status IN ('active', 'leave', 'former', 'ended')
    )
  ),
  CHECK (
    relationType <> 'sponsor'
    OR status IN (
      'pending_payment', 'paid_in_full', 'active', 'expired', 'cancelled'
    )
  )
);

CREATE INDEX relationship_person_idx
  ON relationship(subjectPersonId, updatedAt, id)
  WHERE subjectPersonId IS NOT NULL;
CREATE INDEX relationship_subject_entity_idx
  ON relationship(subjectEntityId, updatedAt, id)
  WHERE subjectEntityId IS NOT NULL;
CREATE INDEX relationship_entity_idx
  ON relationship(entityId, relationType, status, updatedAt);
CREATE INDEX relationship_type_idx
  ON relationship(relationType, status, updatedAt, id);
CREATE UNIQUE INDEX relationship_external_idx
  ON relationship(relationType, externalId)
  WHERE externalId IS NOT NULL;
CREATE UNIQUE INDEX relationship_active_member_idx
  ON relationship(subjectPersonId)
  WHERE relationType = 'member' AND status = 'active';

CREATE TABLE job (
  id TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL
    CHECK (kind IN ('import', 'audience_migration')),
  status TEXT NOT NULL
    CHECK (status IN ('preview', 'running', 'completed', 'failed')),
  paramsJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(paramsJson)),
  resultJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(resultJson)),
  createdBy TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  completedAt TEXT,
  CHECK (kind = 'audience_migration' OR status <> 'preview')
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
-- transitions, and merges. Identifiers and coded values only:
-- detailsJson must not contain emails, tokens, message bodies, free text, or
-- other personal data. References are deliberately not foreign keys: history
-- outlives the rows it describes.
CREATE TABLE event (
  id TEXT NOT NULL PRIMARY KEY,
  createdAt TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL CHECK (action <> ''),
  personId TEXT,
  relationshipId TEXT,
  entityId TEXT,
  paymentId TEXT,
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
CREATE INDEX event_payment_idx
  ON event(paymentId, createdAt, id)
  WHERE paymentId IS NOT NULL;
CREATE INDEX event_subject_idx
  ON event(subject, createdAt, id)
  WHERE subject IS NOT NULL;
CREATE UNIQUE INDEX event_idempotency_idx
  ON event(idempotencyKey)
  WHERE idempotencyKey IS NOT NULL;

-- Stable identity and reconciliation mapping for a provider payment. Monetary
-- state is never edited here; it is derived from the payment_event ledger.
CREATE TABLE payment (
  id TEXT NOT NULL PRIMARY KEY,
  personId TEXT REFERENCES person(id),
  relationshipId TEXT REFERENCES relationship(id),
  provider TEXT NOT NULL,
  providerPaymentId TEXT NOT NULL,
  providerCustomerId TEXT,
  paymentType TEXT NOT NULL,
  reconciliationStatus TEXT NOT NULL DEFAULT 'unmatched'
    CHECK (reconciliationStatus IN ('matched', 'unmatched', 'ignored')),
  matchMethod TEXT,
  referenceJson TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(referenceJson)),
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (provider, providerPaymentId),
  UNIQUE (id, provider)
);

CREATE INDEX payment_person_idx ON payment(personId, createdAt, id);
CREATE INDEX payment_relationship_idx ON payment(relationshipId, createdAt, id);
CREATE INDEX payment_reconciliation_idx
  ON payment(reconciliationStatus, updatedAt);
CREATE INDEX payment_customer_idx
  ON payment(provider, providerCustomerId)
  WHERE providerCustomerId IS NOT NULL;

-- Immutable provider monetary events. amountMinor is signed: charges are
-- positive, refunds/credits are negative, and an adjustment is either. A
-- provider event is accepted once and never changed or deleted.
CREATE TABLE payment_event (
  id TEXT NOT NULL PRIMARY KEY,
  paymentId TEXT NOT NULL,
  provider TEXT NOT NULL,
  providerEventId TEXT NOT NULL,
  providerObjectId TEXT,
  eventType TEXT NOT NULL,
  amountMinor INTEGER NOT NULL,
  currency TEXT NOT NULL
    CHECK (currency = lower(currency) AND currency GLOB '???'),
  providerStatus TEXT NOT NULL CHECK (providerStatus <> ''),
  occurredAt TEXT NOT NULL,
  receivedAt TEXT NOT NULL,
  sourceHash TEXT NOT NULL CHECK (sourceHash <> ''),
  referenceJson TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(referenceJson) AND json_type(referenceJson) = 'object'),
  createdAt TEXT NOT NULL,
  UNIQUE (provider, providerEventId),
  FOREIGN KEY (paymentId, provider) REFERENCES payment(id, provider),
  CHECK (
    CASE eventType
      WHEN 'charge' THEN amountMinor > 0
      WHEN 'refund' THEN amountMinor < 0
      WHEN 'dispute' THEN amountMinor < 0
      WHEN 'credit' THEN amountMinor < 0
      WHEN 'adjustment' THEN 1
      WHEN 'legacy_opening_balance' THEN 1
      ELSE 0
    END
  )
);

CREATE INDEX payment_event_payment_idx
  ON payment_event(paymentId, occurredAt, id);
CREATE INDEX payment_event_occurred_idx
  ON payment_event(occurredAt, provider, id);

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
      'cancel_relationship'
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

-- The one definition of an effective authorization grant. Every entitlement
-- path uses this view, so an expired/revoked grant or archived entity cannot
-- remain effective in one path but not another.
CREATE VIEW effective_grant AS
SELECT grant_relation.id,
  grant_relation.subjectEntityId AS benefitEntityId,
  grant_relation.entityId AS entitlementId
FROM relationship grant_relation
JOIN entity benefit
  ON benefit.id = grant_relation.subjectEntityId
 AND benefit.status = 'published'
JOIN entity entitlement
  ON entitlement.id = grant_relation.entityId
 AND entitlement.collection = '_entitlements'
 AND entitlement.status = 'published'
WHERE grant_relation.relationType = 'grants'
  AND grant_relation.status = 'active'
  AND (
    grant_relation.startsAt IS NULL
    OR grant_relation.startsAt <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  )
  AND (
    grant_relation.endsAt IS NULL
    OR grant_relation.endsAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );

-- A human's effective membership comes from a current member relationship to
-- an entity that grants entitlement:member. Multiple plan relationships may
-- remain for history, but the unique partial index permits one active member
-- relationship per person.
CREATE VIEW effective_membership AS
SELECT membership.subjectPersonId AS personId,
  account.subject,
  membership.id AS relationshipId,
  membership.status,
  membership.startsAt,
  membership.endsAt
FROM relationship membership
JOIN account ON account.personId = membership.subjectPersonId
JOIN effective_grant grant_relation
  ON grant_relation.benefitEntityId = membership.entityId
 AND grant_relation.entitlementId = 'entitlement:member'
WHERE account.kind = 'human'
  AND membership.relationType = 'member'
  AND membership.status = 'active'
  AND (membership.startsAt IS NULL OR membership.startsAt <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  AND (membership.endsAt IS NULL OR membership.endsAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Direct benefit and organization-sponsored entitlements. Administrative
-- roles are not represented in this graph and cannot be granted by a tenant
-- entity.
CREATE VIEW effective_entitlement AS
WITH entitlement_path(subject, entitlementId, relationshipId) AS (
  SELECT account.subject, grant_relation.entitlementId, direct.id
  FROM account
  JOIN relationship direct
    ON direct.subjectPersonId = account.personId
   AND direct.relationType IN ('member', 'sponsor')
   AND (
     (direct.relationType = 'member' AND direct.status = 'active')
     OR (
       direct.relationType = 'sponsor'
       AND direct.status IN ('active', 'paid_in_full')
     )
   )
  JOIN effective_grant grant_relation
    ON grant_relation.benefitEntityId = direct.entityId
  WHERE account.kind = 'human'
    AND (
      direct.relationType = 'member'
      OR (
        direct.relationType = 'sponsor'
        AND grant_relation.entitlementId <> 'entitlement:member'
        AND EXISTS (
          SELECT 1 FROM effective_membership member
          WHERE member.subject = account.subject
        )
      )
    )
    AND (direct.startsAt IS NULL OR direct.startsAt <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    AND (direct.endsAt IS NULL OR direct.endsAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  UNION
  SELECT account.subject, grant_relation.entitlementId, sponsorship.id
  FROM account
  JOIN relationship employment
    ON employment.subjectPersonId = account.personId
   AND employment.relationType = 'employed_by'
   AND employment.status = 'active'
  JOIN entity organization
    ON organization.id = employment.entityId
   AND organization.status = 'published'
  JOIN relationship sponsorship
    ON sponsorship.subjectEntityId = employment.entityId
   AND sponsorship.relationType = 'sponsor'
   AND sponsorship.status IN ('active', 'paid_in_full')
  JOIN effective_grant grant_relation
    ON grant_relation.benefitEntityId = sponsorship.entityId
  WHERE account.kind = 'human'
    AND grant_relation.entitlementId <> 'entitlement:member'
    AND EXISTS (
      SELECT 1 FROM effective_membership member
      WHERE member.subject = account.subject
    )
    AND (employment.startsAt IS NULL OR employment.startsAt <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    AND (employment.endsAt IS NULL OR employment.endsAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    AND (sponsorship.startsAt IS NULL OR sponsorship.startsAt <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    AND (sponsorship.endsAt IS NULL OR sponsorship.endsAt > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)
SELECT subject, entitlementId, MIN(relationshipId) AS sourceRelationshipId
FROM entitlement_path
GROUP BY subject, entitlementId;

-- Explicit human roles are effective only while the person has a current
-- membership. An operator role is explicit and independent of membership.
CREATE VIEW active_role AS
SELECT role.subject, role.role
FROM account_role role
JOIN account ON account.subject = role.subject
WHERE account.kind = 'operator'
   OR EXISTS (
     SELECT 1 FROM effective_membership member
     WHERE member.subject = role.subject
   );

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
  COALESCE((
    SELECT group_concat(
      COALESCE(json_extract(organization.dataJson, '$.name'), ''), ' '
    )
    FROM relationship affiliation
    JOIN entity organization ON organization.id = affiliation.entityId
    WHERE affiliation.subjectPersonId = person.id
      AND affiliation.relationType IN ('employed_by', 'affiliation')
      AND affiliation.status = 'active'
  ), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.jobTitle'), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.country'), '') || ' ' ||
  COALESCE(json_extract(person.attributesJson, '$.state'), '')
    AS searchText
FROM account
JOIN person ON person.id = account.personId
WHERE account.kind = 'human';

-- Current payment state is derived only from immutable monetary events.
CREATE VIEW payment_summary AS
SELECT payment.id AS paymentId,
  payment.personId,
  payment.relationshipId,
  payment.provider,
  payment.providerPaymentId,
  payment.paymentType,
  payment.reconciliationStatus,
  MIN(payment_event.currency) AS currency,
  COALESCE(SUM(payment_event.amountMinor), 0) AS netAmountMinor,
  (
    SELECT latest.providerStatus
    FROM payment_event latest
    WHERE latest.paymentId = payment.id
    ORDER BY latest.occurredAt DESC, latest.receivedAt DESC, latest.id DESC
    LIMIT 1
  ) AS status,
  MIN(payment_event.occurredAt) AS firstOccurredAt,
  MAX(payment_event.occurredAt) AS lastOccurredAt
FROM payment
LEFT JOIN payment_event ON payment_event.paymentId = payment.id
 AND payment_event.provider = payment.provider
GROUP BY payment.id;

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

CREATE TRIGGER relationship_type_before_update
BEFORE UPDATE ON relationship_type
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'relationship type is immutable');
END;

CREATE TRIGGER relationship_type_before_delete
BEFORE DELETE ON relationship_type
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'relationship type is immutable');
END;

CREATE TRIGGER entity_before_update
BEFORE UPDATE ON entity
FOR EACH ROW
BEGIN
  -- The tenant anchor and purposes never change: a new meaning is a new entity.
  SELECT RAISE(ABORT, 'system entity is immutable')
  WHERE OLD.collection IN ('_tenant', '_purposes');
  -- An entity never changes its ID or collection, so no row crosses the
  -- partition and no entity becomes the tenant anchor or a purpose.
  SELECT RAISE(ABORT, 'entity identity is immutable')
  WHERE OLD.id IS NOT NEW.id OR OLD.collection IS NOT NEW.collection;
END;

CREATE TRIGGER entity_after_update
AFTER UPDATE OF status, dataJson ON entity
FOR EACH ROW
WHEN OLD.status IS NOT NEW.status OR OLD.dataJson IS NOT NEW.dataJson
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.status = 'published'
    AND NEW.status <> 'published'
    AND (
      OLD.id = 'entitlement:member'
      OR EXISTS (
        SELECT 1
        FROM account
        JOIN account_role role ON role.subject = account.subject
        JOIN relationship membership
          ON membership.subjectPersonId = account.personId
         AND membership.relationType = 'member'
        WHERE account.kind = 'human'
          AND role.role = 'tenant_admin'
          AND membership.entityId = OLD.id
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_admin' AND account.kind = 'human'
    );
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.status = 'published'
    AND NEW.status <> 'published'
    AND (
      OLD.id = 'entitlement:member'
      OR EXISTS (
        SELECT 1
        FROM account
        JOIN account_role role ON role.subject = account.subject
        JOIN relationship membership
          ON membership.subjectPersonId = account.personId
         AND membership.relationType = 'member'
        WHERE account.kind = 'human'
          AND role.role = 'tenant_contact'
          AND membership.entityId = OLD.id
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_contact' AND account.kind = 'human'
    );
  -- Entity definitions can change direct or transitive entitlement paths.
  -- Invalidation is conservative; authorization re-evaluates the live graph.
  UPDATE account SET version = version + 1;
  -- Organization names are part of member search.
  DELETE FROM member_search;
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText FROM member_search_document;
END;

CREATE TRIGGER entity_before_delete
BEFORE DELETE ON entity
FOR EACH ROW
WHEN OLD.collection IN ('_tenant', '_purposes')
BEGIN
  -- The tenant anchor and purposes are never deleted, even when nothing
  -- references them. Foreign keys already keep every referenced entity.
  SELECT RAISE(ABORT, 'system entity is immutable');
END;

CREATE TRIGGER relationship_before_insert
BEFORE INSERT ON relationship
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'relationship subject kind is invalid')
  WHERE EXISTS (
    SELECT 1 FROM relationship_type type
    WHERE type.name = NEW.relationType
      AND (
        (type.subjectKind = 'person' AND NEW.subjectPersonId IS NULL)
        OR (type.subjectKind = 'entity' AND NEW.subjectEntityId IS NULL)
      )
  );
  SELECT RAISE(ABORT, 'relationship target collection is invalid')
  WHERE EXISTS (
    SELECT 1 FROM relationship_type type
    WHERE type.name = NEW.relationType
      AND type.targetCollection IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM entity target
        WHERE target.id = NEW.entityId
          AND target.collection = type.targetCollection
      )
  );
  SELECT RAISE(ABORT, 'relationship status is invalid')
  WHERE EXISTS (
    SELECT 1 FROM relationship_type type
    WHERE type.name = NEW.relationType
      AND NOT EXISTS (
        SELECT 1 FROM json_each(type.statusesJson)
        WHERE value = NEW.status
      )
  );
END;

CREATE TRIGGER relationship_before_update
BEFORE UPDATE ON relationship
FOR EACH ROW
BEGIN
  -- A relationship never changes its subject, type, target, or provenance.
  SELECT RAISE(ABORT, 'relationship identity is immutable')
  WHERE OLD.subjectPersonId IS NOT NEW.subjectPersonId
    OR OLD.subjectEntityId IS NOT NEW.subjectEntityId
    OR OLD.relationType IS NOT NEW.relationType
    OR OLD.entityId IS NOT NEW.entityId
    OR OLD.source IS NOT NEW.source
    OR OLD.externalId IS NOT NEW.externalId
    OR OLD.createdAt IS NOT NEW.createdAt;
  -- Current state changes exactly once and have append-only transition
  -- evidence in the same batch.
  SELECT RAISE(ABORT, 'relationship transition requires version increment')
  WHERE (
      OLD.status IS NOT NEW.status
      OR OLD.startsAt IS NOT NEW.startsAt
      OR OLD.endsAt IS NOT NEW.endsAt
      OR OLD.attributesJson IS NOT NEW.attributesJson
    )
    AND NEW.version IS NOT OLD.version + 1;
  SELECT RAISE(ABORT, 'relationship transition requires timestamp')
  WHERE (
      OLD.status IS NOT NEW.status
      OR OLD.startsAt IS NOT NEW.startsAt
      OR OLD.endsAt IS NOT NEW.endsAt
      OR OLD.attributesJson IS NOT NEW.attributesJson
    )
    AND NEW.updatedAt IS OLD.updatedAt;
  SELECT RAISE(ABORT, 'relationship transition requires event')
  WHERE (
      OLD.status IS NOT NEW.status
      OR OLD.startsAt IS NOT NEW.startsAt
      OR OLD.endsAt IS NOT NEW.endsAt
      OR OLD.attributesJson IS NOT NEW.attributesJson
    )
    AND NOT EXISTS (
      SELECT 1 FROM event
      WHERE event.relationshipId = NEW.id
        AND event.fromStatus IS OLD.status
        AND event.toStatus IS NEW.status
        AND event.createdAt IS NEW.updatedAt
    );
  SELECT RAISE(ABORT, 'relationship version requires transition')
  WHERE OLD.version IS NOT NEW.version
    AND OLD.status IS NEW.status
    AND OLD.startsAt IS NEW.startsAt
    AND OLD.endsAt IS NEW.endsAt
    AND OLD.attributesJson IS NEW.attributesJson;
  SELECT RAISE(ABORT, 'relationship timestamp requires transition')
  WHERE OLD.updatedAt IS NOT NEW.updatedAt
    AND OLD.status IS NEW.status
    AND OLD.startsAt IS NEW.startsAt
    AND OLD.endsAt IS NEW.endsAt
    AND OLD.attributesJson IS NEW.attributesJson;
  SELECT RAISE(ABORT, 'relationship status is invalid')
  WHERE EXISTS (
    SELECT 1 FROM relationship_type type
    WHERE type.name = NEW.relationType
      AND NOT EXISTS (
        SELECT 1 FROM json_each(type.statusesJson)
        WHERE value = NEW.status
      )
  );
  -- Memberships and applications stay with their person. A merge requires the
  -- survivor to hold a twin of equal status instead of moving them.
  SELECT RAISE(ABORT, 'governed relationships cannot move')
  WHERE OLD.relationType IN ('member', 'applicant')
    AND OLD.subjectPersonId IS NOT NEW.subjectPersonId;
  -- Approving an application never reactivates a disabled member. ETL loads
  -- of historical approved applications are inserts and are not affected.
  SELECT RAISE(ABORT, 'disabled membership requires explicit reactivation')
  WHERE NEW.relationType = 'applicant'
    AND OLD.status = 'pending'
    AND NEW.status = 'approved'
    AND EXISTS (
      SELECT 1 FROM relationship member
      WHERE member.subjectPersonId = NEW.subjectPersonId
        AND member.relationType = 'member'
        AND member.status = 'disabled'
    );
END;

CREATE TRIGGER relationship_before_delete
BEFORE DELETE ON relationship
FOR EACH ROW
WHEN OLD.subjectPersonId IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM event merge_event
    WHERE merge_event.action = 'relationship_merged'
      AND merge_event.relationshipId = OLD.id
      AND merge_event.personId = OLD.subjectPersonId
      AND merge_event.actor IS NOT NULL
      AND json_extract(
        merge_event.detailsJson, '$.sourcePersonId'
      ) = OLD.subjectPersonId
      AND json_extract(
        merge_event.detailsJson, '$.targetPersonId'
      ) IS NOT NULL
      AND json_extract(
        merge_event.detailsJson, '$.mergeBatchId'
      ) IS NOT NULL
  )
BEGIN
  -- Ordinary terminal states stay as relationships. Only a person merge may
  -- retire a person-subject relationship, and only with its immutable audit.
  SELECT RAISE(ABORT, 'relationship deletion requires merge evidence');
END;

CREATE TRIGGER relationship_after_insert
AFTER INSERT ON relationship
FOR EACH ROW
WHEN NEW.relationType IN (
  'member', 'employed_by', 'affiliation', 'sponsor', 'grants'
)
BEGIN
  -- Person relationships invalidate one account. Entity relationships can
  -- affect transitive employment/organization grants, so they invalidate the
  -- tenant graph conservatively.
  UPDATE account SET version = version + 1
  WHERE kind = 'human'
    AND (
      personId = NEW.subjectPersonId
      OR NEW.subjectEntityId IS NOT NULL
    );
  DELETE FROM member_search
  WHERE searchId IN (
    SELECT subject FROM account WHERE personId = NEW.subjectPersonId
  );
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE searchId IN (
    SELECT subject FROM account WHERE personId = NEW.subjectPersonId
  );
END;

CREATE TRIGGER relationship_after_update
AFTER UPDATE OF status, startsAt, endsAt, attributesJson ON relationship
FOR EACH ROW
WHEN (
    OLD.status IS NOT NEW.status
    OR OLD.startsAt IS NOT NEW.startsAt
    OR OLD.endsAt IS NOT NEW.endsAt
    OR OLD.attributesJson IS NOT NEW.attributesJson
  )
  AND OLD.relationType IN (
    'member', 'employed_by', 'affiliation', 'sponsor', 'grants'
  )
BEGIN
  -- Last-holder rule.
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      LEFT JOIN relationship membership
        ON membership.subjectPersonId = account.personId
       AND membership.relationType = 'member'
      WHERE account.kind = 'human'
        AND (
          account.personId = OLD.subjectPersonId
          OR (
            OLD.relationType = 'grants'
            AND OLD.entityId = 'entitlement:member'
            AND membership.entityId = OLD.subjectEntityId
          )
        )
        AND role.role = 'tenant_admin'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_admin' AND account.kind = 'human'
    );
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      LEFT JOIN relationship membership
        ON membership.subjectPersonId = account.personId
       AND membership.relationType = 'member'
      WHERE account.kind = 'human'
        AND (
          account.personId = OLD.subjectPersonId
          OR (
            OLD.relationType = 'grants'
            AND OLD.entityId = 'entitlement:member'
            AND membership.entityId = OLD.subjectEntityId
          )
        )
        AND role.role = 'tenant_contact'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_contact' AND account.kind = 'human'
    );
  -- Entitlement freshness.
  UPDATE account SET version = version + 1
  WHERE kind = 'human'
    AND (
      personId = NEW.subjectPersonId
      OR NEW.subjectEntityId IS NOT NULL
    );
  DELETE FROM member_search
  WHERE searchId IN (
    SELECT subject FROM account WHERE personId = NEW.subjectPersonId
  );
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE searchId IN (
    SELECT subject FROM account WHERE personId = NEW.subjectPersonId
  );
END;

CREATE TRIGGER relationship_after_delete
AFTER DELETE ON relationship
FOR EACH ROW
WHEN OLD.relationType IN (
  'member', 'employed_by', 'affiliation', 'sponsor', 'grants'
)
BEGIN
  -- Last-holder rule, checked before the roles are released below.
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      WHERE account.kind = 'human'
        AND account.personId = OLD.subjectPersonId
        AND role.role = 'tenant_admin'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_admin' AND account.kind = 'human'
    );
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.status = 'active'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN account_role role ON role.subject = account.subject
      WHERE account.kind = 'human'
        AND account.personId = OLD.subjectPersonId
        AND role.role = 'tenant_contact'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_contact' AND account.kind = 'human'
    );
  -- Human roles live and die with effective membership.
  DELETE FROM account_role
  WHERE subject IN (
    SELECT subject FROM account
    WHERE kind = 'human'
      AND personId = OLD.subjectPersonId
      AND NOT EXISTS (
        SELECT 1 FROM effective_membership member
        WHERE member.subject = account.subject
      )
  );
  -- Entitlement freshness.
  UPDATE account SET version = version + 1
  WHERE kind = 'human'
    AND (
      personId = OLD.subjectPersonId
      OR OLD.subjectEntityId IS NOT NULL
    );
  DELETE FROM member_search
  WHERE searchId IN (
    SELECT subject FROM account WHERE personId = OLD.subjectPersonId
  );
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE searchId IN (
    SELECT subject FROM account WHERE personId = OLD.subjectPersonId
  );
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
  -- Human roles need an effective membership.
  SELECT RAISE(ABORT, 'account roles require a membership')
  WHERE EXISTS (
    SELECT 1 FROM account
    WHERE account.subject = NEW.subject
      AND account.kind = 'human'
  ) AND NOT EXISTS (
    SELECT 1 FROM effective_membership member
    WHERE member.subject = NEW.subject
  );
  -- Operator identities are break-glass only.
  SELECT RAISE(ABORT, 'operator role is not allowed')
  WHERE EXISTS (
    SELECT 1 FROM account
    WHERE account.subject = NEW.subject
      AND account.kind = 'operator'
      AND NEW.role NOT IN ('tenant_admin', 'tenant_contact')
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
      JOIN effective_membership member ON member.subject = account.subject
      WHERE account.subject = OLD.subject AND account.kind = 'human'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_admin' AND account.kind = 'human'
    );
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.role = 'tenant_contact'
    AND EXISTS (
      SELECT 1 FROM account
      JOIN effective_membership member ON member.subject = account.subject
      WHERE account.subject = OLD.subject AND account.kind = 'human'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_contact' AND account.kind = 'human'
    );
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
AFTER UPDATE OF email, displayName, personId, kind ON account
FOR EACH ROW
WHEN OLD.email IS NOT NEW.email
  OR OLD.displayName IS NOT NEW.displayName
  OR OLD.personId IS NOT NEW.personId
  OR OLD.kind IS NOT NEW.kind
BEGIN
  -- A role-bearing human account can move only to another effective member.
  -- Raw member status is insufficient because the destination plan might not
  -- grant entitlement:member.
  SELECT RAISE(ABORT, 'account roles require a matching membership')
  WHERE (OLD.personId IS NOT NEW.personId OR OLD.kind IS NOT NEW.kind)
    AND NEW.kind = 'human'
    AND EXISTS (SELECT 1 FROM account_role WHERE subject = NEW.subject)
    AND NOT EXISTS (
      SELECT 1 FROM effective_membership member
      WHERE member.subject = NEW.subject
    );
  -- Operator transitions cannot retain non-break-glass roles.
  SELECT RAISE(ABORT, 'operator role is not allowed')
  WHERE NEW.kind = 'operator'
    AND EXISTS (
      SELECT 1 FROM account_role role
      WHERE role.subject = NEW.subject
        AND role.role NOT IN ('tenant_admin', 'tenant_contact')
    );
  -- Converting a human admin/contact to an operator cannot remove the final
  -- human holder. Operator roles intentionally do not satisfy this check.
  SELECT RAISE(ABORT, 'last active tenant administrator is required')
  WHERE OLD.kind = 'human'
    AND NEW.kind = 'operator'
    AND EXISTS (
      SELECT 1 FROM account_role role
      WHERE role.subject = OLD.subject AND role.role = 'tenant_admin'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_admin' AND account.kind = 'human'
    );
  SELECT RAISE(ABORT, 'last active tenant contact is required')
  WHERE OLD.kind = 'human'
    AND NEW.kind = 'operator'
    AND EXISTS (
      SELECT 1 FROM account_role role
      WHERE role.subject = OLD.subject AND role.role = 'tenant_contact'
    )
    AND NOT EXISTS (
      SELECT 1 FROM active_role role
      JOIN account ON account.subject = role.subject
      WHERE role.role = 'tenant_contact' AND account.kind = 'human'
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
BEFORE UPDATE ON payment
FOR EACH ROW
BEGIN
  -- A payment never changes which provider payment it describes.
  SELECT RAISE(ABORT, 'payment identity is immutable')
  WHERE OLD.provider IS NOT NEW.provider
    OR OLD.providerPaymentId IS NOT NEW.providerPaymentId
    OR OLD.createdAt IS NOT NEW.createdAt;
  -- Owner and reconciliation changes are append-only audited.
  SELECT RAISE(ABORT, 'payment mapping requires event')
  WHERE (
      OLD.personId IS NOT NEW.personId
      OR OLD.relationshipId IS NOT NEW.relationshipId
      OR OLD.providerCustomerId IS NOT NEW.providerCustomerId
      OR OLD.paymentType IS NOT NEW.paymentType
      OR OLD.reconciliationStatus IS NOT NEW.reconciliationStatus
      OR OLD.matchMethod IS NOT NEW.matchMethod
      OR OLD.referenceJson IS NOT NEW.referenceJson
      OR OLD.updatedAt IS NOT NEW.updatedAt
    )
    AND NOT EXISTS (
      SELECT 1 FROM event
      WHERE event.paymentId = NEW.id
        AND event.action IN (
          'payment_reconciled', 'payment_merge_linked', 'person_merged'
        )
        AND event.createdAt IS NEW.updatedAt
    );
END;

CREATE TRIGGER payment_before_delete
BEFORE DELETE ON payment
FOR EACH ROW
BEGIN
  -- A payment is never deleted.
  SELECT RAISE(ABORT, 'payment identity is immutable');
END;

CREATE TRIGGER payment_event_before_insert
BEFORE INSERT ON payment_event
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM payment_event
  WHERE paymentId = NEW.paymentId AND currency IS NOT NEW.currency
)
BEGIN
  -- A payment ledger never mixes currencies.
  SELECT RAISE(ABORT, 'payment ledger currency is immutable');
END;

CREATE TRIGGER payment_event_before_update
BEFORE UPDATE ON payment_event
FOR EACH ROW
BEGIN
  -- Monetary evidence is immutable.
  SELECT RAISE(ABORT, 'payment event ledger is append-only');
END;

CREATE TRIGGER payment_event_before_delete
BEFORE DELETE ON payment_event
FOR EACH ROW
BEGIN
  -- Monetary evidence is never deleted.
  SELECT RAISE(ABORT, 'payment event ledger is append-only');
END;

-- Seeds ----------------------------------------------------------------------

-- `tenant` anchors applications. Entitlements and benefit grants determine
-- membership and derived access. Purposes anchor consent; dataJson.default is
-- the effective status when a person has no consent relationship. Contact
-- topics start as Norm's defaults, routed to tenant contacts; tenants edit,
-- reorder, replace, or remove them.
WITH seed(id, collection, dataJson) AS (
  VALUES
    ('tenant', '_tenant', '{}'),
    ('purpose:directory_listing', '_purposes', '{"default":"withdrawn"}'),
    ('purpose:marketing', '_purposes', '{"default":"withdrawn"}'),
    ('purpose:sale_or_share', '_purposes', '{"default":"granted"}'),
    ('entitlement:member', '_entitlements',
      '{"displayName":"Member","administrative":false}'),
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

WITH relationship_seed(
  name, subjectKind, targetCollection, statusesJson
) AS (
  VALUES
    ('applicant', 'person', '_tenant',
      '["pending","approved","rejected"]'),
    ('member', 'person', 'membership_plans',
      '["pending","active","expired","disabled"]'),
    ('membership_interest', 'person', 'membership_plans',
      '["active","ended"]'),
    ('consent', 'person', '_purposes',
      '["granted","withdrawn"]'),
    ('subscribed', 'person', NULL,
      '["pending","active","unsubscribed","suppressed"]'),
    ('employed_by', 'person', 'companies',
      '["active","leave","former","ended"]'),
    ('affiliation', 'person', 'companies',
      '["active","leave","former","ended"]'),
    ('company_contact', 'person', 'companies',
      '["active","former"]'),
    ('company_billing_contact', 'person', 'companies',
      '["active","former"]'),
    ('sponsor', 'either', 'sponsorships',
      '["pending_payment","paid_in_full","active","expired","cancelled"]'),
    ('sponsor_contact', 'person', 'sponsorships',
      '["active","former"]'),
    ('event_attendee', 'person', 'events',
      '["pending","registered","waitlisted","checked_in","attended","no_show","cancelled"]'),
    ('grants', 'entity', '_entitlements',
      '["active","revoked"]'),
    ('handles', 'person', '_contact_topics',
      '["active","inactive"]')
)
INSERT INTO relationship_type (
  name, subjectKind, targetCollection, statusesJson, createdAt
)
SELECT name, subjectKind, targetCollection, statusesJson,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM relationship_seed;

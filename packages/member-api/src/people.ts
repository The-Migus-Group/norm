import type { VerifiedIdentity } from "./auth.js";
import { constantTimeSecretEqual, sha256Base64Url } from "./internal-identity.js";

export type PersonStatus = "active" | "merged" | "suppressed" | "erased";
export type PersonEmailStatus =
  | "unverified"
  | "verified"
  | "suppressed"
  | "merged";

export interface PersonRecord {
  id: string;
  issuer: string;
  tenantId: string;
  displayName: string | null;
  status: PersonStatus;
  mergedIntoId: string | null;
  attributesJson: string;
  source: string | null;
  createdAt: string;
  updatedAt: string;
  erasedAt: string | null;
}

export interface PersonEmailRecord {
  id: string;
  personId: string;
  email: string;
  emailDigest: string;
  status: PersonEmailStatus;
  verifiedAt: string | null;
  source: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersonIdentifierRecord {
  id: string;
  personId: string;
  namespace: string;
  externalId: string;
  status: "active" | "superseded";
  source: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersonRelationshipRecord {
  id: string;
  personId: string;
  relationType: string;
  entityCollection: string;
  entityId: string;
  status: string;
  attributesJson: string;
  source: string;
  externalId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  supersededById?: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PersonRelationshipInput {
  personId: string;
  relationType: string;
  entityCollection: string;
  entityId: string;
  status: string;
  attributes: Record<string, unknown>;
  source: string;
  externalId?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface PersonPage {
  people: PersonListRecord[];
  nextCursor: string | null;
  totalCount: number;
}

export interface PersonListRecord extends PersonRecord {
  emails?: PersonEmailRecord[];
}

export interface PersonLookup {
  tenantId: string;
  q?: string;
  email?: string;
  identifier?: string;
  namespace?: string;
  relationType?: string;
  relationStatus?: string;
  entityCollection?: string;
  entityId?: string;
  personStatus?: Exclude<PersonStatus, "merged">;
  emailStatus?: PersonEmailStatus;
  includeEmails?: boolean;
  limit: number;
  cursor?: string;
}

export interface PersonActionRecord {
  id: string;
  personId: string;
  personEmailId: string;
  relationshipId: string | null;
  purpose: string;
  targetStatus: string | null;
  payloadJson: string;
  campaignId?: string | null;
  expiresAt: string;
  consumedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

export interface PersonMembershipRecord {
  id: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  status: "pending" | "active" | "expired" | "disabled";
  rolesJson: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export class PersonNotFoundError extends Error {
  constructor() {
    super("Person not found");
    this.name = "PersonNotFoundError";
  }
}

export class PersonMergeConflictError extends Error {
  constructor() {
    super("Person merge would create an invalid merge graph");
    this.name = "PersonMergeConflictError";
  }
}

export class EntityNotFoundError extends Error {
  constructor() {
    super("Relationship entity not found");
    this.name = "EntityNotFoundError";
  }
}

export class PersonActionInvalidError extends Error {
  constructor() {
    super("Person action is invalid or expired");
    this.name = "PersonActionInvalidError";
  }
}

export function normalizePersonEmail(value: string): string {
  return value.trim().toLowerCase();
}

export async function personEmailDigest(value: string): Promise<string> {
  return sha256Base64Url(normalizePersonEmail(value));
}

export async function ensurePersonForIdentity(
  database: D1Database,
  issuer: string,
  tenantId: string,
  identity: VerifiedIdentity,
): Promise<PersonRecord> {
  if (identity.email && identity.emailVerified === false) {
    throw new PersonNotFoundError();
  }
  const linked = await database.prepare(
    `SELECT personId
     FROM person_identifier
     WHERE issuer = ? AND namespace = 'idp' AND externalId = ? AND status = 'active'`,
  ).bind(issuer, identity.sub).first<{ personId: string }>();
  if (linked) {
    const person = await readCanonicalPerson(
      database,
      issuer,
      linked.personId,
      tenantId,
    );
    if (person.status !== "active") throw new PersonNotFoundError();
    await addIdentityDetails(database, issuer, tenantId, person, identity);
    const current = await database.prepare(
      `SELECT personId
       FROM person_identifier
       WHERE issuer = ? AND namespace = 'idp' AND externalId = ?`,
    ).bind(issuer, identity.sub).first<{ personId: string }>();
    return readCanonicalPerson(
      database,
      issuer,
      current?.personId ?? person.id,
      tenantId,
    );
  }

  const email = identity.email
    ? normalizePersonEmail(identity.email)
    : null;
  let person: PersonRecord | null = null;
  if (email) {
    const existing = await findPersonByEmail(
      database,
      issuer,
      email,
      { includeSuppressed: true },
    );
    if (existing) person = await readCanonicalPerson(
      database,
      issuer,
      existing.personId,
      tenantId,
    );
  }
  if (!person) {
    person = await createPerson(database, issuer, tenantId, {
      displayName: identity.name ?? null,
      source: "idp",
    });
  }
  if (person.status !== "active") throw new PersonNotFoundError();

  await addIdentityDetails(database, issuer, tenantId, person, identity);
  const identityRow = await database.prepare(
    `SELECT personId
     FROM person_identifier
     WHERE issuer = ? AND namespace = 'idp' AND externalId = ?`,
  ).bind(issuer, identity.sub).first<{ personId: string }>();
  if (!identityRow) throw new PersonNotFoundError();
  return readCanonicalPerson(database, issuer, identityRow.personId, tenantId);
}

export async function ensurePersonForContact(
  database: D1Database,
  issuer: string,
  tenantId: string,
  input: {
    email: string;
    displayName?: string | null;
    attributes?: Record<string, unknown>;
    source: string;
  },
): Promise<{ person: PersonRecord; email: PersonEmailRecord }> {
  const normalized = normalizePersonEmail(input.email);
    const existing = await findPersonByEmail(
      database,
      issuer,
      normalized,
      { includeSuppressed: true },
    );
  if (existing) {
    const person = await readCanonicalPerson(
      database,
      issuer,
      existing.personId,
      tenantId,
    );
    if ((input.displayName && !person.displayName) || input.attributes) {
      const attributes = input.attributes
        ? {
            ...JSON.parse(person.attributesJson) as Record<string, unknown>,
            ...input.attributes,
          }
        : JSON.parse(person.attributesJson) as Record<string, unknown>;
      await database.prepare(
        `UPDATE person SET displayName = ?, attributesJson = ?, updatedAt = ?
         WHERE issuer = ? AND id = ?`,
      ).bind(
        person.displayName ?? input.displayName?.trim() ?? null,
        JSON.stringify(attributes),
        new Date().toISOString(),
        issuer,
        person.id,
      ).run();
    }
    return {
      person: await readCanonicalPerson(database, issuer, person.id, tenantId),
      email: await requirePersonEmail(
        database,
        issuer,
        existing.id,
      ),
    };
  }
  const person = await createPerson(database, issuer, tenantId, {
    displayName: input.displayName ?? null,
    attributes: input.attributes,
    source: input.source,
  });
  const email = await createPersonEmail(
    database,
    issuer,
    person.id,
    normalized,
    "unverified",
    input.source,
  );
  return { person, email };
}

export async function findPersonByEmail(
  database: D1Database,
  issuer: string,
  email: string,
  options: { includeSuppressed?: boolean } = {},
): Promise<PersonEmailRecord | null> {
  const normalized = normalizePersonEmail(email);
  const digest = await personEmailDigest(normalized);
  const statusFilter = options.includeSuppressed
    ? "e.status != 'merged'"
    : "e.status NOT IN ('suppressed', 'merged')";
  return database.prepare(
    `SELECT e.id, e.personId, e.email, e.emailDigest, e.status,
       e.verifiedAt, e.source, e.createdAt, e.updatedAt
     FROM person_email e
     JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     WHERE e.issuer = ? AND p.status = 'active'
       AND ${statusFilter}
       AND (e.emailDigest = ? OR e.email = ?)
     ORDER BY CASE e.status WHEN 'verified' THEN 0 ELSE 1 END, e.createdAt, e.id
     LIMIT 1`,
  ).bind(issuer, digest, normalized).first<PersonEmailRecord>();
}

export async function readPerson(
  database: D1Database,
  issuer: string,
  personId: string,
): Promise<PersonRecord> {
  const person = await database.prepare(
    `SELECT id, issuer, tenantId, displayName, status, mergedIntoId,
       attributesJson, source, createdAt, updatedAt, erasedAt
     FROM person
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, personId).first<PersonRecord>();
  if (!person) throw new PersonNotFoundError();
  return person;
}

export async function readPersonAggregate(
  database: D1Database,
  issuer: string,
  personId: string,
): Promise<{
  person: PersonRecord;
  emails: PersonEmailRecord[];
  identifiers: PersonIdentifierRecord[];
  relationships: PersonRelationshipRecord[];
  memberships: PersonMembershipRecord[];
}> {
  const person = await readCanonicalPerson(database, issuer, personId);
  const sourceIds = await mergedPersonIds(database, issuer, person.id);
  const placeholders = sourceIds.map(() => "?").join(", ");
  const values = [issuer, ...sourceIds];
  const [emails, identifiers, relationships, memberships] = await Promise.all([
    database.prepare(
      `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
         createdAt, updatedAt
       FROM person_email
       WHERE issuer = ? AND personId IN (${placeholders})
       ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END, createdAt, id`,
    ).bind(...values).all<PersonEmailRecord>(),
    database.prepare(
      `SELECT id, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       FROM person_identifier
       WHERE issuer = ? AND personId IN (${placeholders})
       ORDER BY namespace, externalId`,
    ).bind(...values).all<PersonIdentifierRecord>(),
    database.prepare(
      `SELECT id, personId, relationType, entityCollection, entityId, status,
          attributesJson, source, externalId, startsAt, endsAt, supersededById,
          version, createdAt, updatedAt
       FROM person_relationship
       WHERE issuer = ? AND personId IN (${placeholders})
       ORDER BY updatedAt DESC, id`,
    ).bind(...values).all<PersonRelationshipRecord>(),
    database.prepare(
      `SELECT m.id, m.subject, m.identityEmail AS email,
         m.identityDisplayName AS displayName, m.status, m.rolesJson,
         m.version, m.createdAt, m.updatedAt
       FROM membership m
       WHERE m.issuer = ?
         AND EXISTS (
           SELECT 1
           FROM person_identifier i
           WHERE i.issuer = m.issuer
             AND i.namespace = 'idp'
             AND i.externalId = m.subject
             AND i.personId IN (${placeholders})
         )
       ORDER BY m.updatedAt DESC, m.id`,
    ).bind(issuer, ...sourceIds).all<PersonMembershipRecord>(),
  ]);
  return {
    person,
    emails: emails.results,
    identifiers: identifiers.results,
    relationships: relationships.results,
    memberships: memberships.results,
  };
}

export async function listPeople(
  database: D1Database,
  issuer: string,
  lookup: PersonLookup,
): Promise<PersonPage> {
  const { filters, values } = personListFilterState(issuer, lookup);
  const countFilters = [...filters];
  const countValues = [...values];
  const cursor = lookup.cursor ? decodePersonCursor(lookup.cursor) : null;
  if (lookup.cursor && !cursor) throw new PersonNotFoundError();
  if (cursor) {
    filters.push("(p.updatedAt < ? OR (p.updatedAt = ? AND p.id < ?))");
    values.push(cursor.updatedAt, cursor.updatedAt, cursor.id);
  }
  const count = await database.prepare(
    `SELECT COUNT(*) AS count
     FROM person p
     WHERE ${countFilters.join(" AND ")}`,
  ).bind(...countValues).first<{ count: number }>();
  const page = await database.prepare(
    `SELECT id, issuer, tenantId, displayName, status, mergedIntoId,
       attributesJson, source, createdAt, updatedAt, erasedAt
     FROM person p
     WHERE ${filters.join(" AND ")}
     ORDER BY p.updatedAt DESC, p.id DESC
     LIMIT ?`,
  ).bind(...values, lookup.limit + 1).all<PersonRecord>();
  const people = page.results.slice(0, lookup.limit);
  const expandedPeople = lookup.includeEmails
    ? await includePersonEmails(
        database,
        issuer,
        people,
        lookup.emailStatus,
      )
    : people;
  const last = people.at(-1);
  return {
    people: expandedPeople,
    totalCount: count?.count ?? 0,
    nextCursor: page.results.length > lookup.limit && last
      ? encodePersonCursor(last.id, last.updatedAt)
      : null,
  };
}

interface PersonFilterState {
  filters: string[];
  values: Array<string | number>;
}

function personListFilterState(
  issuer: string,
  lookup: PersonLookup,
): PersonFilterState {
  const state = {
    filters: [
      "p.issuer = ?",
      "p.tenantId = ?",
      "p.status != 'merged'",
    ],
    values: [issuer, lookup.tenantId],
  } satisfies PersonFilterState;
  appendPersonSearchFilter(state, lookup.q);
  appendPersonEmailFilter(state, lookup);
  appendPersonIdentifierFilter(state, lookup);
  appendPersonRelationshipFilter(state, lookup);
  if (lookup.personStatus) {
    state.filters.push("p.status = ?");
    state.values.push(lookup.personStatus);
  }
  return state;
}

function appendPersonSearchFilter(
  state: PersonFilterState,
  query: string | undefined,
): void {
  if (!query) return;
  state.filters.push(
    "(p.displayName LIKE ? ESCAPE '\\' OR EXISTS (" +
      "SELECT 1 FROM person_email e WHERE e.issuer = p.issuer " +
      "AND e.personId = p.id AND e.email LIKE ? ESCAPE '\\'))",
  );
  const escaped = `%${escapeLike(query)}%`;
  state.values.push(escaped, escaped);
}

function appendPersonEmailFilter(
  state: PersonFilterState,
  lookup: PersonLookup,
): void {
  if (!lookup.email && !lookup.emailStatus) return;
  const filters = ["e.issuer = p.issuer", "e.personId = p.id"];
  const values: Array<string> = [];
  if (lookup.email) {
    filters.push("e.email = ?");
    values.push(normalizePersonEmail(lookup.email));
  }
  if (lookup.emailStatus) {
    filters.push("e.status = ?");
    values.push(lookup.emailStatus);
  }
  state.filters.push(
    `EXISTS (SELECT 1 FROM person_email e
     WHERE ${filters.join(" AND ")})`,
  );
  state.values.push(...values);
}

function appendPersonIdentifierFilter(
  state: PersonFilterState,
  lookup: PersonLookup,
): void {
  if (!lookup.identifier && !lookup.namespace) return;
  const filters = ["i.issuer = p.issuer", "i.personId = p.id"];
  const values: Array<string> = [];
  if (lookup.identifier) {
    filters.push("i.externalId = ?");
    values.push(lookup.identifier);
  }
  if (lookup.namespace) {
    filters.push("i.namespace = ?");
    values.push(lookup.namespace);
  }
  state.filters.push(
    `EXISTS (SELECT 1 FROM person_identifier i
     WHERE ${filters.join(" AND ")})`,
  );
  state.values.push(...values);
}

function appendPersonRelationshipFilter(
  state: PersonFilterState,
  lookup: PersonLookup,
): void {
  if (
    !lookup.relationType &&
    !lookup.relationStatus &&
    !lookup.entityCollection
  ) {
    return;
  }
  const filters = [
    "r.issuer = p.issuer",
    "r.personId = p.id",
    "r.supersededById IS NULL",
  ];
  const values: Array<string> = [];
  if (lookup.relationType) {
    filters.push("r.relationType = ?");
    values.push(lookup.relationType);
  }
  if (lookup.relationStatus) {
    filters.push("r.status = ?");
    values.push(lookup.relationStatus);
  }
  if (lookup.entityCollection && lookup.entityId) {
    filters.push("r.entityCollection = ?", "r.entityId = ?");
    values.push(lookup.entityCollection, lookup.entityId);
  }
  state.filters.push(
    `EXISTS (SELECT 1 FROM person_relationship r
     WHERE ${filters.join(" AND ")})`,
  );
  state.values.push(...values);
}

async function includePersonEmails(
  database: D1Database,
  issuer: string,
  people: PersonRecord[],
  status?: PersonEmailStatus,
): Promise<PersonListRecord[]> {
  if (people.length === 0) return people;
  const placeholders = people.map(() => "?").join(", ");
  const values = [issuer, ...people.map((person) => person.id)];
  if (status) values.push(status);
  const result = await database.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId IN (${placeholders})
       ${status ? "AND status = ?" : ""}
     ORDER BY personId, CASE status WHEN 'verified' THEN 0 ELSE 1 END,
       createdAt, id`,
  ).bind(...values).all<PersonEmailRecord>();
  const emailsByPerson = new Map<string, PersonEmailRecord[]>();
  for (const email of result.results) {
    const emails = emailsByPerson.get(email.personId) ?? [];
    emails.push(email);
    emailsByPerson.set(email.personId, emails);
  }
  return people.map((person) => ({
    ...person,
    emails: emailsByPerson.get(person.id) ?? [],
  }));
}

export async function createPerson(
  database: D1Database,
  issuer: string,
  tenantId: string,
  input: {
    displayName?: string | null;
    attributes?: Record<string, unknown>;
    source: string;
  },
): Promise<PersonRecord> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await database.prepare(
    `INSERT INTO person (
       id, issuer, tenantId, displayName, status, attributesJson, source,
       createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
  ).bind(
    id,
    issuer,
    tenantId,
    input.displayName?.trim() || null,
    JSON.stringify(input.attributes ?? {}),
    input.source,
    now,
    now,
  ).run();
  return readPerson(database, issuer, id);
}

export async function createPersonEmail(
  database: D1Database,
  issuer: string,
  personId: string,
  email: string,
  status: Exclude<PersonEmailStatus, "merged">,
  source: string,
): Promise<PersonEmailRecord> {
  const normalized = normalizePersonEmail(email);
  const digest = await personEmailDigest(normalized);
  const existing = await database.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId = ? AND (emailDigest = ? OR email = ?)`,
  ).bind(issuer, personId, digest, normalized).first<PersonEmailRecord>();
  if (existing) {
    if (status === "verified") {
      await database.prepare(
        `UPDATE person_email
         SET status = CASE
               WHEN status = 'suppressed' THEN 'suppressed'
               ELSE 'verified'
             END,
             emailDigest = ?, verifiedAt = COALESCE(verifiedAt, ?),
             source = COALESCE(source, ?), updatedAt = ?
         WHERE issuer = ? AND id = ?`,
      ).bind(
        digest,
        new Date().toISOString(),
        source,
        new Date().toISOString(),
        issuer,
        existing.id,
      ).run();
      return requirePersonEmail(database, issuer, existing.id);
    }
    return existing;
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await database.prepare(
    `INSERT INTO person_email (
       id, issuer, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    issuer,
    personId,
    normalized,
    digest,
    status,
    status === "verified" ? now : null,
    source,
    now,
    now,
  ).run();
  return requirePersonEmail(database, issuer, id);
}

export async function addPersonIdentifier(
  database: D1Database,
  issuer: string,
  personId: string,
  input: {
    namespace: string;
    externalId: string;
    source: string;
    verified?: boolean;
  },
): Promise<PersonIdentifierRecord> {
  const person = await readPerson(database, issuer, personId);
  if (person.status !== "active") throw new PersonNotFoundError();
  const now = new Date().toISOString();
  await database.prepare(
    `INSERT INTO person_identifier (
       id, issuer, personId, namespace, externalId, status, source, verifiedAt,
       createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
     ON CONFLICT(issuer, namespace, externalId) DO UPDATE SET
       status = 'active',
       source = COALESCE(excluded.source, person_identifier.source),
       verifiedAt = COALESCE(excluded.verifiedAt, person_identifier.verifiedAt),
       updatedAt = excluded.updatedAt`,
  ).bind(
    crypto.randomUUID(),
    issuer,
    personId,
    input.namespace,
    input.externalId,
    input.source,
    input.verified === false ? null : now,
    now,
    now,
  ).run();
  const row = await database.prepare(
    `SELECT id, personId, namespace, externalId, status, source, verifiedAt,
       createdAt, updatedAt
     FROM person_identifier
     WHERE issuer = ? AND namespace = ? AND externalId = ?`,
  ).bind(issuer, input.namespace, input.externalId)
    .first<PersonIdentifierRecord>();
  if (!row) throw new PersonNotFoundError();
  return row;
}

export async function createOrUpdateRelationship(
  database: D1Database,
  issuer: string,
  tenantId: string,
  input: PersonRelationshipInput,
): Promise<PersonRelationshipRecord> {
  const person = await database.prepare(
    `SELECT 1 AS found
     FROM person
     WHERE issuer = ? AND id = ? AND status = 'active'`,
  ).bind(issuer, input.personId).first<{ found: number }>();
  if (!person) throw new PersonNotFoundError();
  await requirePublishedEntity(
    database,
    issuer,
    tenantId,
    input.entityCollection,
    input.entityId,
  );
  const existing = await database.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, version,
       createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND personId = ? AND relationType = ?
       AND entityCollection = ? AND entityId = ?`,
  ).bind(
    issuer,
    input.personId,
    input.relationType,
    input.entityCollection,
    input.entityId,
  ).first<PersonRelationshipRecord>();
  const now = new Date().toISOString();
  if (existing) {
    await database.prepare(
      `UPDATE person_relationship
       SET status = ?, attributesJson = ?, source = ?,
           externalId = COALESCE(?, externalId), startsAt = ?,
           endsAt = ?, version = version + 1, updatedAt = ?
       WHERE issuer = ? AND id = ?`,
    ).bind(
      input.status,
      JSON.stringify(input.attributes),
      input.source,
      input.externalId ?? null,
      input.startsAt ?? null,
      input.endsAt ?? null,
      now,
      issuer,
      existing.id,
    ).run();
    await insertRelationshipEvent(
      database,
      issuer,
      existing.id,
      null,
      existing.status === input.status ? "updated" : "status_changed",
      existing.status,
      input.status,
      input.attributes,
    );
    if (input.status !== "candidate" && input.status !== "pending") {
      await cancelPendingRelationshipActions(database, issuer, existing.id);
    }
    await syncMembershipCommunicationProjection(
      database,
      issuer,
      existing.personId,
      existing.relationType,
    );
    return requireRelationship(database, issuer, existing.id);
  }
  const id = crypto.randomUUID();
  await database.prepare(
    `INSERT INTO person_relationship (
       id, issuer, personId, relationType, entityCollection, entityId,
       status, attributesJson, source, externalId, startsAt, endsAt,
       createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    issuer,
    input.personId,
    input.relationType,
    input.entityCollection,
    input.entityId,
    input.status,
    JSON.stringify(input.attributes),
    input.source,
    input.externalId ?? null,
    input.startsAt ?? null,
    input.endsAt ?? null,
    now,
    now,
  ).run();
  await insertRelationshipEvent(
    database,
    issuer,
    id,
    null,
    "created",
    null,
    input.status,
    input.attributes,
  );
  await syncMembershipCommunicationProjection(
    database,
    issuer,
    input.personId,
    input.relationType,
  );
  return requireRelationship(database, issuer, id);
}

export async function transitionRelationship(
  database: D1Database,
  issuer: string,
  relationshipId: string,
  input: {
    status: string;
    attributes?: Record<string, unknown>;
    actorSubject?: string | null;
    action: string;
  },
): Promise<PersonRelationshipRecord> {
  const relationship = await requireRelationship(
    database,
    issuer,
    relationshipId,
  );
  const attributes = input.attributes ?? JSON.parse(
    relationship.attributesJson,
  ) as Record<string, unknown>;
  const now = new Date().toISOString();
  await database.prepare(
    `UPDATE person_relationship
     SET status = ?, attributesJson = ?, version = version + 1, updatedAt = ?
     WHERE issuer = ? AND id = ?`,
  ).bind(
    input.status,
    JSON.stringify(attributes),
    now,
    issuer,
    relationshipId,
  ).run();
  await insertRelationshipEvent(
    database,
    issuer,
    relationshipId,
    input.actorSubject ?? null,
    input.action,
    relationship.status,
    input.status,
    attributes,
  );
  if (input.status !== "candidate" && input.status !== "pending") {
    await cancelPendingRelationshipActions(database, issuer, relationshipId);
  }
  await syncMembershipCommunicationProjection(
    database,
    issuer,
    relationship.personId,
    relationship.relationType,
  );
  return requireRelationship(database, issuer, relationshipId);
}

export async function mergePeople(
  database: D1Database,
  issuer: string,
  sourcePersonId: string,
  targetPersonId: string,
  input: {
    actorSubject?: string | null;
    reason: string;
  },
): Promise<PersonRecord> {
  if (sourcePersonId === targetPersonId) return readPerson(
    database,
    issuer,
    targetPersonId,
  );
  const source = await readCanonicalPerson(database, issuer, sourcePersonId);
  const target = await readCanonicalPerson(database, issuer, targetPersonId);
  if (source.id === target.id) return target;
  if (source.status !== "active" || target.status !== "active") {
    throw new PersonMergeConflictError();
  }
  const now = new Date().toISOString();
  const mergedAttributes = mergedPersonAttributes(source, target);
  await database.prepare(
    `UPDATE person
     SET displayName = COALESCE(displayName, ?),
         attributesJson = ?, updatedAt = ?
     WHERE issuer = ? AND id = ?`,
  ).bind(
    source.displayName,
    JSON.stringify(mergedAttributes),
    now,
    issuer,
    target.id,
  ).run();
  await database.prepare(
    `UPDATE person_email
     SET status = 'merged', updatedAt = ?
     WHERE issuer = ? AND personId = ? AND EXISTS (
       SELECT 1 FROM person_email target
       WHERE target.issuer = person_email.issuer
         AND target.personId = ?
         AND target.emailDigest = person_email.emailDigest
     )`,
  ).bind(now, issuer, source.id, target.id).run();
  await database.prepare(
    `UPDATE person_email
     SET personId = ?, updatedAt = ?
     WHERE issuer = ? AND personId = ? AND status != 'merged'`,
  ).bind(target.id, now, issuer, source.id).run();
  await database.prepare(
    `UPDATE person_identifier
     SET status = 'superseded', updatedAt = ?
     WHERE issuer = ? AND personId = ? AND EXISTS (
       SELECT 1 FROM person_identifier target
       WHERE target.issuer = person_identifier.issuer
         AND target.personId = ?
         AND target.namespace = person_identifier.namespace
         AND target.externalId = person_identifier.externalId
     )`,
  ).bind(now, issuer, source.id, target.id).run();
  await database.prepare(
    `UPDATE person_identifier
     SET personId = ?, updatedAt = ?
     WHERE issuer = ? AND personId = ? AND status != 'superseded'`,
  ).bind(target.id, now, issuer, source.id).run();
  await database.prepare(
    `UPDATE person_relationship AS target
     SET attributesJson = json_patch(
       COALESCE((
         SELECT source.attributesJson
         FROM person_relationship source
         WHERE source.issuer = target.issuer
           AND source.personId = ?
           AND source.relationType = target.relationType
           AND source.entityCollection = target.entityCollection
           AND source.entityId = target.entityId
         LIMIT 1
       ), '{}'),
       target.attributesJson
     ), version = version + 1, updatedAt = ?
     WHERE target.issuer = ? AND target.personId = ? AND EXISTS (
       SELECT 1
       FROM person_relationship source
       WHERE source.issuer = target.issuer
         AND source.personId = ?
         AND source.relationType = target.relationType
         AND source.entityCollection = target.entityCollection
         AND source.entityId = target.entityId
     )`,
  ).bind(source.id, now, issuer, target.id, source.id).run();
  await database.prepare(
    `UPDATE person_relationship AS source
     SET supersededById = (
       SELECT target.id
       FROM person_relationship target
       WHERE target.issuer = source.issuer
         AND target.personId = ?
         AND target.relationType = source.relationType
         AND target.entityCollection = source.entityCollection
         AND target.entityId = source.entityId
     ), updatedAt = ?
     WHERE source.issuer = ? AND source.personId = ? AND EXISTS (
       SELECT 1
       FROM person_relationship target
       WHERE target.issuer = source.issuer
         AND target.personId = ?
         AND target.relationType = source.relationType
         AND target.entityCollection = source.entityCollection
         AND target.entityId = source.entityId
     )`,
  ).bind(target.id, now, issuer, source.id, target.id).run();
  await database.prepare(
    `UPDATE person_relationship
     SET personId = ?, updatedAt = ?
     WHERE issuer = ? AND personId = ? AND supersededById IS NULL
       AND NOT EXISTS (
       SELECT 1 FROM person_relationship target
       WHERE target.issuer = person_relationship.issuer
         AND target.personId = ?
         AND target.relationType = person_relationship.relationType
         AND target.entityCollection = person_relationship.entityCollection
         AND target.entityId = person_relationship.entityId
     )`,
  ).bind(target.id, now, issuer, source.id, target.id).run();
  await database.batch([
    database.prepare(
      `UPDATE person_action SET personId = ?
       WHERE issuer = ? AND personId = ?`,
    ).bind(target.id, issuer, source.id),
    database.prepare(
      `UPDATE payment_record SET personId = ?, updatedAt = ?
       WHERE issuer = ? AND personId = ?`,
    ).bind(target.id, now, issuer, source.id),
    mergedEvidenceStatement(database, issuer, source.id, target.id),
    database.prepare(
      `UPDATE person
       SET status = 'merged', mergedIntoId = ?, updatedAt = ?
       WHERE issuer = ? AND id = ?`,
    ).bind(target.id, now, issuer, source.id),
    database.prepare(
      `INSERT INTO person_merge (
         id, issuer, sourcePersonId, targetPersonId, actorSubject, reason,
         detailsJson, createdAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      issuer,
      source.id,
      target.id,
      input.actorSubject ?? null,
      input.reason,
      JSON.stringify({}),
      now,
    ),
  ]);
  return readPerson(database, issuer, target.id);
}

function mergedPersonAttributes(
  source: PersonRecord,
  target: PersonRecord,
): Record<string, unknown> {
  const attributes = {
    ...JSON.parse(source.attributesJson) as Record<string, unknown>,
    ...JSON.parse(target.attributesJson) as Record<string, unknown>,
  };
  delete attributes.importCandidate;
  delete attributes.matchStatus;
  return attributes;
}

function mergedEvidenceStatement(
  database: D1Database,
  issuer: string,
  sourcePersonId: string,
  targetPersonId: string,
): D1PreparedStatement {
  return database.prepare(
    `UPDATE person_evidence SET personId = ?
     WHERE issuer = ? AND personId = ?`,
  ).bind(targetPersonId, issuer, sourcePersonId);
}

export async function verifyActionToken(
  database: D1Database,
  issuer: string,
  token: string,
  secret: string,
): Promise<PersonActionRecord> {
  if (!secret || secret.length < 32) throw new PersonActionInvalidError();
  const [encodedId, signature] = token.split(".");
  if (!encodedId || !signature || token.split(".").length !== 2) {
    throw new PersonActionInvalidError();
  }
  let actionId: string;
  try {
    actionId = new TextDecoder().decode(base64UrlBytes(encodedId));
  } catch {
    throw new PersonActionInvalidError();
  }
  if (!actionId || actionId.length > 64) throw new PersonActionInvalidError();
  const action = await database.prepare(
    `SELECT id, personId, personEmailId, relationshipId, purpose,
       targetStatus, payloadJson, expiresAt, consumedAt, cancelledAt, createdAt
     FROM person_action
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, actionId).first<PersonActionRecord>();
  if (
    !action ||
    action.consumedAt ||
    action.cancelledAt ||
    Date.parse(action.expiresAt) <= Date.now()
  ) {
    throw new PersonActionInvalidError();
  }
  const expected = await actionSignature(
    secret,
    issuer,
    action.id,
    action.purpose,
    action.expiresAt,
  );
  if (!constantTimeSecretEqual(signature, expected)) {
    throw new PersonActionInvalidError();
  }
  return action;
}

export async function createActionToken(
  secret: string,
  issuer: string,
  action: Pick<PersonActionRecord, "id" | "purpose" | "expiresAt">,
): Promise<string> {
  if (!secret || secret.length < 32) {
    throw new PersonActionInvalidError();
  }
  const encodedId = bytesToBase64Url(new TextEncoder().encode(action.id));
  const signature = await actionSignature(
    secret,
    issuer,
    action.id,
    action.purpose,
    action.expiresAt,
  );
  return `${encodedId}.${signature}`;
}

export async function confirmPersonAction(
  database: D1Database,
  issuer: string,
  tenantId: string,
  token: string,
  options: {
    secret: string;
    selectedRelationshipIds?: string[];
    selectionIntent?: "update_preferences" | "decline_all";
  },
): Promise<{
  relationshipId: string | null;
  relationshipIds?: string[];
  personId: string;
}> {
  const action = await verifyActionToken(
    database,
    issuer,
    token,
    options.secret,
  );
  const personEmail = await requirePersonEmail(
    database,
    issuer,
    action.personEmailId,
  );
  const verified = await database.prepare(
    `SELECT e.id, e.personId
     FROM person_email e
     JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     WHERE e.issuer = ? AND e.emailDigest = ? AND e.status = 'verified'
       AND p.status = 'active'`,
  ).bind(issuer, personEmail.emailDigest).first<{
    id: string;
    personId: string;
  }>();
  const actionPerson = await readCanonicalPerson(
    database,
    issuer,
    action.personId,
    tenantId,
  );
  if (actionPerson.status !== "active") throw new PersonActionInvalidError();
  const preferenceTargets =
    action.purpose === "confirm_communication_preferences"
      ? await readCommunicationPreferenceTargets(
          database,
          issuer,
          {
            action,
            personId: actionPerson.id,
            selectedIds: options.selectedRelationshipIds ?? [],
            selectionIntent: options.selectionIntent,
          },
        )
      : null;
  let personId = actionPerson.id;
  if (verified && verified.personId !== personId) {
    const verifiedPerson = await readCanonicalPerson(
      database,
      issuer,
      verified.personId,
      tenantId,
    );
    if (verifiedPerson.status !== "active") throw new PersonActionInvalidError();
    await assertNoActionMergeConflict(
      database,
      issuer,
      action,
      actionPerson.id,
      verifiedPerson.id,
    );
    personId = verifiedPerson.id;
    await mergePeople(database, issuer, action.personId, personId, {
      reason: "verified_email",
    });
  }
  const now = new Date().toISOString();
  if (!verified && !preferenceTargets) {
    await database.prepare(
      `UPDATE person_email
       SET personId = ?, status = 'verified', emailDigest = ?,
           verifiedAt = COALESCE(verifiedAt, ?), updatedAt = ?
       WHERE issuer = ? AND id = ?`,
    ).bind(
      personId,
      await personEmailDigest(personEmail.email),
      now,
      now,
      issuer,
      personEmail.id,
    ).run();
  }
  if (preferenceTargets) {
    const relationshipIds = await consumeCommunicationPreferenceAction(
      database,
      issuer,
      action,
      {
        personId,
        targets: preferenceTargets,
        email: personEmail,
        verifyEmail: !verified,
      },
    );
    return { personId, relationshipId: null, relationshipIds };
  }
  await consumePersonAction(
    database,
    issuer,
    action,
    personId,
    action.purpose,
  );
  return { personId, relationshipId: action.relationshipId };
}

export async function previewPersonAction(
  database: D1Database,
  issuer: string,
  tenantId: string,
  token: string,
  secret: string,
): Promise<{
  purpose: string;
  expiresAt: string;
  choices: Array<{
    relationshipId: string;
    listCollection: string;
    listId: string;
    relationType: string;
    displayName: string | null;
  }>;
}> {
  const action = await verifyActionToken(database, issuer, token, secret);
  const person = await readCanonicalPerson(
    database,
    issuer,
    action.personId,
    tenantId,
  );
  if (person.status !== "active") throw new PersonActionInvalidError();
  const relationshipIds = actionRelationshipIds(action);
  if (relationshipIds.length === 0) {
    return {
      purpose: action.purpose,
      expiresAt: action.expiresAt,
      choices: [],
    };
  }
  const placeholders = relationshipIds.map(() => "?").join(", ");
  const rows = await database.prepare(
    `SELECT r.id AS relationshipId, r.relationType, r.entityCollection,
       r.entityId, e.dataJson
     FROM person_relationship r
     JOIN norm_entity e
       ON e.issuer = r.issuer AND e.collection = r.entityCollection
      AND e.id = r.entityId AND e.tenantId = ?
     WHERE r.issuer = ? AND r.personId = ? AND r.id IN (${placeholders})
       AND r.supersededById IS NULL
     ORDER BY r.entityCollection, r.entityId, r.id`,
  ).bind(
    tenantId,
    issuer,
    person.id,
    ...relationshipIds,
  ).all<{
    relationshipId: string;
    relationType: string;
    entityCollection: string;
    entityId: string;
    dataJson: string;
  }>();
  if (rows.results.length !== relationshipIds.length) {
    throw new PersonActionInvalidError();
  }
  return {
    purpose: action.purpose,
    expiresAt: action.expiresAt,
    choices: rows.results.map((row) => ({
      relationshipId: row.relationshipId,
      listCollection: row.entityCollection,
      listId: row.entityId,
      relationType: row.relationType,
      displayName: communicationDisplayName(row.dataJson),
    })),
  };
}

function actionRelationshipIds(action: PersonActionRecord): string[] {
  if (action.relationshipId) return [action.relationshipId];
  const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
  return Array.isArray(payload.relationshipIds)
    ? payload.relationshipIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
}

async function assertNoActionMergeConflict(
  database: D1Database,
  issuer: string,
  action: PersonActionRecord,
  sourcePersonId: string,
  targetPersonId: string,
): Promise<void> {
  const relationshipIds = actionRelationshipIds(action);
  if (relationshipIds.length === 0) return;
  const placeholders = relationshipIds.map(() => "?").join(", ");
  const rows = await database.prepare(
    `SELECT source.id, target.id AS conflictId
     FROM person_relationship source
     LEFT JOIN person_relationship target
       ON target.issuer = source.issuer
      AND target.personId = ?
      AND target.relationType = source.relationType
      AND target.entityCollection = source.entityCollection
      AND target.entityId = source.entityId
      AND target.id != source.id
      AND target.supersededById IS NULL
     WHERE source.issuer = ? AND source.personId = ?
       AND source.id IN (${placeholders})
       AND source.supersededById IS NULL`,
  ).bind(
    targetPersonId,
    issuer,
    sourcePersonId,
    ...relationshipIds,
  ).all<{ id: string; conflictId: string | null }>();
  if (
    rows.results.length !== relationshipIds.length ||
    rows.results.some((row) => row.conflictId !== null)
  ) {
    throw new PersonActionInvalidError();
  }
}

export async function hasLiveCommunicationPreferenceAction(
  database: D1Database,
  issuer: string,
  relationshipId: string,
): Promise<boolean> {
  const row = await database.prepare(
    `SELECT 1 AS found
     FROM person_action action
     WHERE action.issuer = ?
       AND action.purpose = 'confirm_communication_preferences'
       AND action.consumedAt IS NULL AND action.cancelledAt IS NULL
       AND action.expiresAt > ?
       AND EXISTS (
         SELECT 1
         FROM json_each(
           action.payloadJson, '$.relationshipIds'
         ) selected
         WHERE selected.value = ?
       )
     LIMIT 1`,
  ).bind(
    issuer,
    new Date().toISOString(),
    relationshipId,
  ).first<{ found: number }>();
  return Boolean(row);
}

function communicationDisplayName(dataJson: string): string | null {
  const data = JSON.parse(dataJson) as Record<string, unknown>;
  const communication =
    data.communication && typeof data.communication === "object"
      ? data.communication as Record<string, unknown>
      : {};
  if (typeof communication.displayName === "string") {
    return communication.displayName;
  }
  return typeof data.name === "string" ? data.name : null;
}

async function addIdentityDetails(
  database: D1Database,
  issuer: string,
  tenantId: string,
  person: PersonRecord,
  identity: VerifiedIdentity,
): Promise<void> {
  const now = new Date().toISOString();
  await database.prepare(
    `UPDATE person
     SET tenantId = ?,
         displayName = COALESCE(displayName, ?),
         attributesJson = json_remove(
           attributesJson, '$.importCandidate', '$.matchStatus'
         ),
         updatedAt = ?
     WHERE issuer = ? AND id = ?`,
  ).bind(
    tenantId,
    identity.name?.trim() || null,
    now,
    issuer,
    person.id,
  ).run();
  const identifier = await addPersonIdentifier(
    database,
    issuer,
    person.id,
    {
      namespace: "idp",
      externalId: identity.sub,
      source: "idp",
    },
  );
  if (identifier.personId !== person.id) {
    const target = await readCanonicalPerson(
      database,
      issuer,
      identifier.personId,
      tenantId,
    );
    if (target.id !== person.id) {
      await mergePeople(database, issuer, person.id, target.id, {
        reason: "identity_link",
      });
    }
  }
  if (identity.email) {
    const email = normalizePersonEmail(identity.email);
    const existing = await findPersonByEmail(database, issuer, email);
    let target = identifier.personId === person.id
      ? person.id
      : identifier.personId;
    if (existing && existing.personId !== target) {
      if (existing.status === "verified") {
        await mergePeople(database, issuer, target, existing.personId, {
          reason: "identity_verified_email",
        });
        target = existing.personId;
      } else {
        await mergePeople(database, issuer, existing.personId, target, {
          reason: "identity_verified_email",
        });
      }
    }
    const owner = await database.prepare(
      `SELECT e.id, e.personId, e.email, e.emailDigest, e.status,
         e.verifiedAt, e.source, e.createdAt, e.updatedAt
       FROM person_email e
       JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
       WHERE e.issuer = ? AND e.status = 'verified' AND e.email = ?
         AND p.status = 'active'`,
    ).bind(issuer, email).first<PersonEmailRecord>();
    if (!owner) {
      await createPersonEmail(
        database,
        issuer,
        target,
        email,
        "verified",
        "idp",
      );
    } else if (owner.personId !== target) {
      await mergePeople(database, issuer, target, owner.personId, {
        reason: "identity_verified_email",
      });
    }
    const current = await database.prepare(
      `SELECT personId
       FROM person_identifier
       WHERE issuer = ? AND namespace = 'idp' AND externalId = ?`,
    ).bind(issuer, identity.sub).first<{ personId: string }>();
    if (current) {
      await confirmPendingEmailActions(
        database,
        issuer,
        current.personId,
        email,
      );
    }
  }
}

async function requirePublishedEntity(
  database: D1Database,
  issuer: string,
  tenantId: string,
  collection: string,
  id: string,
): Promise<void> {
  const entity = await database.prepare(
    `SELECT 1 AS found
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ?
       AND id = ? AND status = 'published'`,
  ).bind(issuer, tenantId, collection, id).first<{ found: number }>();
  if (!entity) throw new EntityNotFoundError();
}

async function requireRelationship(
  database: D1Database,
  issuer: string,
  id: string,
): Promise<PersonRelationshipRecord> {
  const relationship = await database.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, version,
       createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, id).first<PersonRelationshipRecord>();
  if (!relationship) throw new PersonNotFoundError();
  return relationship;
}

async function insertRelationshipEvent(
  database: D1Database,
  issuer: string,
  relationshipId: string,
  actorSubject: string | null,
  action: string,
  fromStatus: string | null,
  toStatus: string,
  attributes: Record<string, unknown>,
): Promise<void> {
  await database.prepare(
    `INSERT INTO person_relationship_event (
       id, issuer, relationshipId, actorSubject, action, fromStatus, toStatus,
       attributesJson, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    issuer,
    relationshipId,
    actorSubject,
    action,
    fromStatus,
    toStatus,
    JSON.stringify(attributes),
    new Date().toISOString(),
  ).run();
}

async function cancelPendingRelationshipActions(
  database: D1Database,
  issuer: string,
  relationshipId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND consumedAt IS NULL AND cancelledAt IS NULL
         AND (
           relationshipId = ? OR (
             relationshipId IS NULL AND EXISTS (
               SELECT 1
               FROM json_each(payloadJson, '$.relationshipIds') selected
               WHERE selected.value = ?
             )
           )
         )`,
    ).bind(now, issuer, relationshipId, relationshipId),
    database.prepare(
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'superseded',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND cancelledAt = ?
             AND (
               relationshipId = ? OR EXISTS (
                 SELECT 1
                 FROM json_each(payloadJson, '$.relationshipIds') selected
                 WHERE selected.value = ?
               )
             )
         )`,
    ).bind(
      now,
      issuer,
      issuer,
      now,
      relationshipId,
      relationshipId,
    ),
  ]);
}

async function syncMembershipCommunicationProjection(
  database: D1Database,
  issuer: string,
  personId: string,
  relationType: string,
): Promise<void> {
  if (
    relationType !== "newsletter_subscriber" &&
    relationType !== "jobs_email_subscriber"
  ) return;
  const now = new Date().toISOString();
  await database.prepare(
    `UPDATE member_profile
     SET newsletter = CASE WHEN EXISTS (
           SELECT 1
           FROM person_relationship
           WHERE person_relationship.issuer = member_profile.issuer
             AND person_relationship.personId = ?
             AND person_relationship.relationType = 'newsletter_subscriber'
             AND person_relationship.status = 'active'
             AND person_relationship.supersededById IS NULL
         ) THEN 1 ELSE 0 END,
         jobBoardEmail = CASE WHEN EXISTS (
           SELECT 1
           FROM person_relationship
           WHERE person_relationship.issuer = member_profile.issuer
             AND person_relationship.personId = ?
             AND person_relationship.relationType = 'jobs_email_subscriber'
             AND person_relationship.status = 'active'
             AND person_relationship.supersededById IS NULL
         ) THEN 1 ELSE 0 END,
         updatedAt = ?
     WHERE issuer = ? AND EXISTS (
       SELECT 1
       FROM person_identifier identifier
       WHERE identifier.issuer = member_profile.issuer
         AND identifier.personId = ?
         AND identifier.namespace = 'idp'
         AND identifier.externalId = member_profile.subject
         AND identifier.status = 'active'
     )`,
  ).bind(personId, personId, now, issuer, personId).run();
}

async function requirePersonEmail(
  database: D1Database,
  issuer: string,
  id: string,
): Promise<PersonEmailRecord> {
  const row = await database.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, id).first<PersonEmailRecord>();
  if (!row) throw new PersonNotFoundError();
  return row;
}

export async function readCanonicalPerson(
  database: D1Database,
  issuer: string,
  personId: string,
  tenantId?: string,
): Promise<PersonRecord> {
  let person = await readPerson(database, issuer, personId);
  const visited = new Set<string>();
  while (person.status === "merged" && person.mergedIntoId) {
    if (visited.has(person.id)) throw new PersonMergeConflictError();
    visited.add(person.id);
    person = await readPerson(database, issuer, person.mergedIntoId);
  }
  if (tenantId && person.tenantId !== tenantId) {
    await database.prepare(
      `UPDATE person SET tenantId = ?, updatedAt = ?
       WHERE issuer = ? AND id = ?`,
    ).bind(tenantId, new Date().toISOString(), issuer, person.id).run();
    person = await readPerson(database, issuer, person.id);
  }
  return person;
}

async function confirmPendingEmailActions(
  database: D1Database,
  issuer: string,
  personId: string,
  email: string,
): Promise<void> {
  const actions = await database.prepare(
    `SELECT a.id, a.personId, a.personEmailId, a.relationshipId, a.purpose,
       a.targetStatus, a.payloadJson, a.expiresAt, a.consumedAt, a.cancelledAt,
       a.createdAt
     FROM person_action a
     JOIN person_email e
       ON e.issuer = a.issuer AND e.id = a.personEmailId
     LEFT JOIN person_relationship relationship
       ON relationship.issuer = a.issuer
      AND relationship.id = a.relationshipId
     WHERE a.issuer = ? AND a.purpose = 'confirm_relationship'
       AND a.consumedAt IS NULL AND a.cancelledAt IS NULL
       AND a.expiresAt > ?
      AND e.email = ?
      AND (
        relationship.id IS NULL OR
        relationship.relationType NOT LIKE '%_subscriber'
      )`,
  ).bind(issuer, new Date().toISOString(), normalizePersonEmail(email))
    .all<PersonActionRecord>();
  for (const action of actions.results) {
    if (!action.relationshipId || !action.targetStatus) continue;
    try {
      await consumePersonAction(
        database,
        issuer,
        action,
        personId,
        "verified_by_identity",
      );
    } catch (error) {
      if (!(error instanceof PersonActionInvalidError)) throw error;
    }
  }
}

async function consumePersonAction(
  database: D1Database,
  issuer: string,
  action: PersonActionRecord,
  personId: string,
  eventAction: string,
): Promise<void> {
  const now = new Date().toISOString();
  const claimId = crypto.randomUUID();
  const targetStatus = action.targetStatus;
  const relationship = action.relationshipId && targetStatus
    ? await requireRelationship(database, issuer, action.relationshipId)
    : null;
  if (!relationship || !targetStatus) {
    const consumed = await database.prepare(
      `UPDATE person_action
       SET consumedAt = ?, personId = ?
       WHERE issuer = ? AND id = ? AND consumedAt IS NULL AND cancelledAt IS NULL`,
    ).bind(now, personId, issuer, action.id).run();
    if (consumed.meta.changes !== 1) throw new PersonActionInvalidError();
    return;
  }
  const attributes = JSON.parse(relationship.attributesJson) as Record<string, unknown>;
  const [consumed] = await database.batch([
    database.prepare(
      `UPDATE person_action
       SET consumedAt = ?, personId = ?,
           payloadJson = json_set(payloadJson, '$.consumptionId', ?)
       WHERE issuer = ? AND id = ? AND consumedAt IS NULL AND cancelledAt IS NULL`,
    ).bind(now, personId, claimId, issuer, action.id),
    database.prepare(
      `UPDATE person_relationship
       SET personId = ?, status = ?, attributesJson = ?,
           version = version + 1, updatedAt = ?
       WHERE issuer = ? AND id = ? AND EXISTS (
         SELECT 1 FROM person_action
         WHERE issuer = ? AND id = ? AND consumedAt = ?
           AND json_extract(payloadJson, '$.consumptionId') = ?
       )`,
    ).bind(
      personId,
      targetStatus,
      JSON.stringify(attributes),
      now,
      issuer,
      relationship.id,
      issuer,
      action.id,
      now,
      claimId,
    ),
    database.prepare(
      `INSERT INTO person_relationship_event (
         id, issuer, relationshipId, actorSubject, action, fromStatus,
         toStatus, attributesJson, createdAt
       )
       SELECT ?, issuer, id, NULL, ?, ?, ?, attributesJson, ?
       FROM person_relationship
       WHERE issuer = ? AND id = ? AND EXISTS (
         SELECT 1 FROM person_action
         WHERE issuer = ? AND id = ? AND consumedAt = ?
           AND json_extract(payloadJson, '$.consumptionId') = ?
       )`,
    ).bind(
      crypto.randomUUID(),
      eventAction,
      relationship.status,
      targetStatus,
      now,
      issuer,
      relationship.id,
      issuer,
      action.id,
      now,
      claimId,
    ),
  ]);
  if (consumed.meta.changes !== 1) throw new PersonActionInvalidError();
  await syncMembershipCommunicationProjection(
    database,
    issuer,
    personId,
    relationship.relationType,
  );
}

async function readCommunicationPreferenceTargets(
  database: D1Database,
  issuer: string,
  input: {
    action: PersonActionRecord;
    personId: string;
    selectedIds: string[];
    selectionIntent: "update_preferences" | "decline_all" | undefined;
  },
): Promise<{
  selected: PersonRelationshipRecord[];
  declined: PersonRelationshipRecord[];
  campaignId: string | null;
  selectionIntent: "update_preferences" | "decline_all" | "legacy";
}> {
  const { action, personId, selectedIds, selectionIntent } = input;
  const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
  const allowed = Array.isArray(payload.relationshipIds)
    ? payload.relationshipIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const uniqueSelected = [...new Set(selectedIds)];
  const requiresIntent = payload.selectionIntentRequired === true;
  if (!communicationSelectionAllowed(selectedIds, uniqueSelected, allowed)) {
    throw new PersonActionInvalidError();
  }
  if (
    requiresIntent &&
    (
      !selectionIntent ||
      (
        selectionIntent === "update_preferences" &&
        uniqueSelected.length === 0
      ) ||
      (
        selectionIntent === "decline_all" &&
        uniqueSelected.length !== 0
      )
    )
  ) {
    throw new PersonActionInvalidError();
  }
  if (allowed.length === 0) {
    if (requiresIntent) throw new PersonActionInvalidError();
    return {
      selected: [],
      declined: [],
      campaignId: null,
      selectionIntent: "legacy",
    };
  }
  const placeholders = allowed.map(() => "?").join(", ");
  const result = await database.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, supersededById,
       version, createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND personId = ? AND id IN (${placeholders})
       AND status IN ('candidate', 'pending')
       AND supersededById IS NULL`,
  ).bind(issuer, personId, ...allowed).all<PersonRelationshipRecord>();
  if (result.results.length !== allowed.length) {
    throw new PersonActionInvalidError();
  }
  const selectedSet = new Set(uniqueSelected);
  const relationships = new Map(
    result.results.map((relationship) => [relationship.id, relationship]),
  );
  return {
    selected: uniqueSelected.map((id) => relationships.get(id)!),
    declined: requiresIntent
      ? result.results.filter((relationship) => !selectedSet.has(relationship.id))
      : [],
    campaignId: typeof payload.campaignId === "string"
      ? payload.campaignId
      : null,
    selectionIntent: selectionIntent ?? "legacy",
  };
}

function communicationSelectionAllowed(
  selectedIds: string[],
  uniqueSelected: string[],
  allowed: string[],
): boolean {
  return uniqueSelected.length === selectedIds.length &&
    uniqueSelected.every((id) => allowed.includes(id));
}

async function consumeCommunicationPreferenceAction(
  database: D1Database,
  issuer: string,
  action: PersonActionRecord,
  input: {
    personId: string;
    targets: {
      selected: PersonRelationshipRecord[];
      declined: PersonRelationshipRecord[];
      campaignId: string | null;
      selectionIntent: "update_preferences" | "decline_all" | "legacy";
    };
    email: PersonEmailRecord;
    verifyEmail: boolean;
  },
): Promise<string[]> {
  const { personId, targets, email, verifyEmail } = input;
  const now = new Date().toISOString();
  const claimId = crypto.randomUUID();
  const relationships = preferenceRelationshipTransitions(targets);
  const context = {
    database,
    issuer,
    action,
    personId,
    targets,
    email,
    now,
    claimId,
  };
  const statements = [communicationPreferenceClaimStatement(context)];
  if (verifyEmail) {
    statements.push(
      await communicationPreferenceEmailStatement(context),
    );
  }
  for (const relationship of relationships) {
    statements.push(...communicationPreferenceRelationshipStatements(
      context,
      relationship,
    ));
  }
  if (targets.campaignId) {
    statements.push(communicationPreferenceCampaignStatement(context));
  }
  const [consumed, ...updates] = await database.batch(statements);
  const expectedUpdates = 2 * relationships.length +
    Number(verifyEmail) + Number(Boolean(targets.campaignId));
  if (
    consumed?.meta.changes !== 1 ||
    updates.length !== expectedUpdates ||
    updates.some((update) => update.meta.changes !== 1)
  ) {
    throw new PersonActionInvalidError();
  }
  for (const { relationship } of relationships) {
    await syncMembershipCommunicationProjection(
      database,
      issuer,
      personId,
      relationship.relationType,
    );
  }
  return targets.selected.map((relationship) => relationship.id);
}

interface CommunicationPreferenceTargets {
  selected: PersonRelationshipRecord[];
  declined: PersonRelationshipRecord[];
  campaignId: string | null;
  selectionIntent: "update_preferences" | "decline_all" | "legacy";
}

interface CommunicationPreferenceTransition {
  relationship: PersonRelationshipRecord;
  status: "active" | "unsubscribed";
}

interface CommunicationPreferenceConsumption {
  database: D1Database;
  issuer: string;
  action: PersonActionRecord;
  personId: string;
  targets: CommunicationPreferenceTargets;
  email: PersonEmailRecord;
  now: string;
  claimId: string;
}

function preferenceRelationshipTransitions(
  targets: CommunicationPreferenceTargets,
): CommunicationPreferenceTransition[] {
  return [
    ...targets.selected.map((relationship) => ({
      relationship,
      status: "active" as const,
    })),
    ...targets.declined.map((relationship) => ({
      relationship,
      status: "unsubscribed" as const,
    })),
  ];
}

function communicationPreferenceClaimStatement(
  input: CommunicationPreferenceConsumption,
): D1PreparedStatement {
  const campaignGuard = input.targets.campaignId
    ? `AND NOT EXISTS (
         SELECT 1
         FROM json_each(person_action.payloadJson, '$.relationshipIds') allowed
         LEFT JOIN person_relationship relationship
           ON relationship.issuer = person_action.issuer
          AND relationship.id = allowed.value
          AND relationship.personId = ?
          AND relationship.status IN ('candidate', 'pending')
          AND relationship.supersededById IS NULL
         WHERE relationship.id IS NULL
       )`
    : "";
  return input.database.prepare(
    `UPDATE person_action
     SET consumedAt = ?, personId = ?,
         payloadJson = json_set(payloadJson, '$.consumptionId', ?)
     WHERE issuer = ? AND id = ? AND consumedAt IS NULL
       AND cancelledAt IS NULL ${campaignGuard}`,
  ).bind(
    input.now,
    input.personId,
    input.claimId,
    input.issuer,
    input.action.id,
    ...(input.targets.campaignId ? [input.personId] : []),
  );
}

async function communicationPreferenceEmailStatement(
  input: CommunicationPreferenceConsumption,
): Promise<D1PreparedStatement> {
  return input.database.prepare(
    `UPDATE person_email
     SET personId = ?, status = 'verified', emailDigest = ?,
         verifiedAt = COALESCE(verifiedAt, ?), updatedAt = ?
     WHERE issuer = ? AND id = ?
       AND EXISTS (
         SELECT 1 FROM person_action
         WHERE issuer = ? AND id = ? AND consumedAt = ?
           AND json_extract(payloadJson, '$.consumptionId') = ?
       )`,
  ).bind(
    input.personId,
    await personEmailDigest(input.email.email),
    input.now,
    input.now,
    input.issuer,
    input.email.id,
    input.issuer,
    input.action.id,
    input.now,
    input.claimId,
  );
}

function communicationPreferenceRelationshipStatements(
  input: CommunicationPreferenceConsumption,
  transition: CommunicationPreferenceTransition,
): D1PreparedStatement[] {
  const relationship = transition.relationship;
  return [
    input.database.prepare(
      `UPDATE person_relationship
       SET personId = ?, status = ?, version = version + 1, updatedAt = ?
       WHERE issuer = ? AND id = ? AND personId = ?
         AND status IN ('candidate', 'pending')
         AND supersededById IS NULL
         AND EXISTS (
           SELECT 1 FROM person_action
           WHERE issuer = ? AND id = ? AND consumedAt = ?
             AND json_extract(payloadJson, '$.consumptionId') = ?
         )`,
    ).bind(
      input.personId,
      transition.status,
      input.now,
      input.issuer,
      relationship.id,
      input.personId,
      input.issuer,
      input.action.id,
      input.now,
      input.claimId,
    ),
    input.database.prepare(
      `INSERT INTO person_relationship_event (
         id, issuer, relationshipId, actorSubject, action, fromStatus,
         toStatus, attributesJson, createdAt
       )
       SELECT ?, issuer, id, NULL, 'confirm_communication_preferences', ?,
         ?, json_set(
           attributesJson,
           '$.selectionIntent', ?,
           '$.campaignId', ?,
           '$.selectedRelationshipIds', json(?),
           '$.declinedRelationshipIds', json(?)
         ), ?
       FROM person_relationship
       WHERE issuer = ? AND id = ? AND status = ?
         AND EXISTS (
           SELECT 1 FROM person_action
           WHERE issuer = ? AND id = ? AND consumedAt = ?
             AND json_extract(payloadJson, '$.consumptionId') = ?
         )`,
    ).bind(
      crypto.randomUUID(),
      relationship.status,
      transition.status,
      input.targets.selectionIntent,
      input.targets.campaignId,
      JSON.stringify(input.targets.selected.map((selected) => selected.id)),
      JSON.stringify(input.targets.declined.map((declined) => declined.id)),
      input.now,
      input.issuer,
      relationship.id,
      transition.status,
      input.issuer,
      input.action.id,
      input.now,
      input.claimId,
    ),
  ];
}

function communicationPreferenceCampaignStatement(
  input: CommunicationPreferenceConsumption,
): D1PreparedStatement {
  return input.database.prepare(
    `UPDATE communication_reconfirmation_campaign_person
     SET state = ?, completedAt = ?, updatedAt = ?
     WHERE issuer = ? AND campaignId = ? AND actionId = ?
       AND EXISTS (
         SELECT 1 FROM person_action
         WHERE issuer = ? AND id = ? AND consumedAt = ?
           AND json_extract(payloadJson, '$.consumptionId') = ?
       )`,
  ).bind(
    input.targets.selectionIntent === "decline_all" ? "declined" : "confirmed",
    input.now,
    input.now,
    input.issuer,
    input.targets.campaignId,
    input.action.id,
    input.issuer,
    input.action.id,
    input.now,
    input.claimId,
  );
}

async function mergedPersonIds(
  database: D1Database,
  issuer: string,
  canonicalId: string,
): Promise<string[]> {
  const ids = [canonicalId];
  let found = true;
  while (found) {
    const placeholders = ids.map(() => "?").join(", ");
    const rows = await database.prepare(
      `SELECT id FROM person
       WHERE issuer = ? AND mergedIntoId IN (${placeholders})
         AND id NOT IN (${placeholders})`,
    ).bind(issuer, ...ids, ...ids).all<{ id: string }>();
    found = rows.results.length > 0;
    ids.push(...rows.results.map((row) => row.id));
  }
  return ids;
}

async function actionSignature(
  secret: string,
  issuer: string,
  id: string,
  purpose: string,
  expiresAt: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${issuer}\n${id}\n${purpose}\n${expiresAt}`),
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

function encodePersonCursor(id: string, updatedAt: string): string {
  return btoa(JSON.stringify({ id, updatedAt }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodePersonCursor(
  value: string,
): { id: string; updatedAt: string } | null {
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(base64UrlBytes(value)),
    ) as Record<string, unknown>;
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.updatedAt !== "string" ||
      Number.isNaN(Date.parse(parsed.updatedAt))
    ) {
      return null;
    }
    return { id: parsed.id, updatedAt: parsed.updatedAt };
  } catch {
    return null;
  }
}

function base64UrlBytes(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padding = "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(normalized + padding);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function bytesToBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

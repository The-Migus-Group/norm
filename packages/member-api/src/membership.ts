import type { VerifiedIdentity } from "./auth.js";
import { pendingApplicationOutboxStatement } from "./email-outbox.js";
import { parseMembershipRoles } from "./role-utils.js";

export interface MembershipRecord {
  id: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  status: "pending" | "active" | "expired" | "disabled";
  rolesJson: string;
  version: number;
}

export function toMembershipResponse(record: MembershipRecord) {
  return {
    id: record.id,
    subject: record.subject,
    email: record.email,
    displayName: record.displayName,
    status: record.status,
    roles: parseRoles(record.rolesJson),
    version: record.version,
  };
}

export async function findMembership(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<MembershipRecord | null> {
  return database.prepare(
    `SELECT id, subject, identityEmail AS email,
       identityDisplayName AS displayName, status, rolesJson, version
     FROM membership
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, identity.sub).first<MembershipRecord>();
}

export interface MembershipApplicationRecord {
  id: string;
  subject: string;
  email: string;
  identityDisplayName: string | null;
  payloadJson: string;
  status: "pending" | "approved" | "rejected";
}

export async function findMembershipApplication(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<MembershipApplicationRecord | null> {
  return database.prepare(
    `SELECT id, subject, identityEmail AS email, identityDisplayName,
       payloadJson, status
     FROM membership_application
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, identity.sub).first<MembershipApplicationRecord>();
}

// The export reads a member's own records. It selects only what the export
// returns, so it does not widen the shared finders used by other routes. The
// application is read even when there is no membership, because a pending
// applicant still owns the data they submitted.
export async function findAccountExportRows(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<{
  membership: {
    status: "pending" | "active" | "expired" | "disabled";
    rolesJson: string;
    version: number;
    createdAt: string;
    updatedAt: string;
  } | null;
  application: {
    status: "pending" | "approved" | "rejected";
    payloadJson: string;
    createdAt: string;
    updatedAt: string;
  } | null;
}> {
  const membership = await database.prepare(
    `SELECT status, rolesJson, version, createdAt, updatedAt
     FROM membership
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, identity.sub).first<{
    status: "pending" | "active" | "expired" | "disabled";
    rolesJson: string;
    version: number;
    createdAt: string;
    updatedAt: string;
  }>();
  const application = await database.prepare(
    `SELECT status, payloadJson, createdAt, updatedAt
     FROM membership_application
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, identity.sub).first<{
    status: "pending" | "approved" | "rejected";
    payloadJson: string;
    createdAt: string;
    updatedAt: string;
  }>();
  return { membership, application };
}

export function toPendingMembershipResponse(
  application: MembershipApplicationRecord,
) {
  const payload = JSON.parse(application.payloadJson) as Record<string, unknown>;
  if (
    typeof payload.firstName !== "string" ||
    typeof payload.lastName !== "string"
  ) {
    throw new Error("Membership application payload is invalid");
  }
  // An applicant who signed in with only an email address has a blank identity
  // name, so the name they submitted is shown instead.
  const identityDisplayName = application.identityDisplayName?.trim();
  return {
    id: application.id,
    subject: application.subject,
    email: application.email,
    displayName: identityDisplayName || `${payload.firstName} ${payload.lastName}`.trim(),
    status: "pending" as const,
    roles: [],
    version: 0,
  };
}

export async function saveApplication(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
  payload: Record<string, unknown>,
): Promise<string | null> {
  if (!identity.email) throw new Error("Verified identity email is required");
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const profilePayload = { ...payload };
  delete profilePayload.email;
  const [inserted] = await database.batch([
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, identityDisplayName, payloadJson,
         status, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT(issuer, subject) DO UPDATE SET
         id = excluded.id,
         identityEmail = excluded.identityEmail,
         identityDisplayName = excluded.identityDisplayName,
         payloadJson = excluded.payloadJson,
         status = 'pending',
         updatedAt = excluded.updatedAt
       WHERE membership_application.status = 'rejected'`,
    ).bind(
      id,
      issuer,
      identity.sub,
      identity.email.trim().toLowerCase(),
      identity.name?.trim() || null,
      JSON.stringify(profilePayload),
      now,
      now,
    ),
    pendingApplicationOutboxStatement(database, {
      id: outboxId,
      issuer,
      subject: identity.sub,
      updatedAt: now,
      now: Date.now(),
    }),
  ]);
  if (inserted.meta.changes !== 1) return null;
  return id;
}

export interface MemberProfileRecord {
  issuer: string;
  subject: string;
  preferredName: string | null;
  country: string | null;
  employer: string | null;
  primaryAffiliation: string | null;
  state: string | null;
  affiliationsJson: string;
  jobBoardEmail: number;
  newsletter: number;
  directoryListing: number;
  jobTitle: string | null;
  city: string | null;
  bio: string | null;
  globalPrivacyControl: number;
  doNotSellOrShare: number;
  marketingConsent: number;
  deletionRequestedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const PROFILE_TEXT_FIELDS = [
  "preferredName",
  "country",
  "employer",
  "primaryAffiliation",
  "state",
  "jobTitle",
  "city",
  "bio",
] as const;

const PROFILE_FLAG_FIELDS = [
  "directoryListing",
  "globalPrivacyControl",
  "doNotSellOrShare",
  "marketingConsent",
] as const;

export async function findMemberProfile(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<MemberProfileRecord | null> {
  return database.prepare(
    `SELECT issuer, subject, preferredName, country, employer, primaryAffiliation,
      state, affiliationsJson,
      CASE WHEN EXISTS (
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
      ) THEN 1 ELSE 0 END AS newsletter,
      CASE WHEN EXISTS (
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
      ) THEN 1 ELSE 0 END AS jobBoardEmail,
      directoryListing,
      jobTitle, city, bio, globalPrivacyControl, doNotSellOrShare, marketingConsent,
      deletionRequestedAt,
      createdAt, updatedAt
     FROM member_profile
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, identity.sub).first<MemberProfileRecord>();
}

export async function hasActiveNewsletterSubscription(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<boolean> {
  return hasActiveCommunicationSubscription(
    database,
    issuer,
    identity,
    "newsletter_subscriber",
  );
}

export async function hasActiveCommunicationSubscription(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
  relationType: string,
): Promise<boolean> {
  const row = await database.prepare(
    `SELECT 1 AS found
     FROM person_identifier identifier
     JOIN person_relationship relationship
       ON relationship.issuer = identifier.issuer
      AND relationship.personId = identifier.personId
     WHERE identifier.issuer = ? AND identifier.namespace = 'idp'
       AND identifier.externalId = ? AND identifier.status = 'active'
       AND relationship.relationType = ?
       AND relationship.status = 'active'
       AND relationship.supersededById IS NULL
     LIMIT 1`,
  ).bind(issuer, identity.sub, relationType).first<{ found: number }>();
  return row !== null;
}

export function communicationProjectionStatement(
  database: D1Database,
  issuer: string,
  subject: string,
): D1PreparedStatement {
  return database.prepare(
    `UPDATE member_profile
     SET newsletter = CASE WHEN EXISTS (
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
     ) THEN 1 ELSE 0 END
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, subject);
}

export async function syncCommunicationProjection(
  database: D1Database,
  issuer: string,
  personId: string,
  relationType: string,
): Promise<void> {
  if (
    relationType !== "newsletter_subscriber" &&
    relationType !== "jobs_email_subscriber"
  ) return;
  await syncCommunicationProjectionForPerson(database, issuer, personId);
}

export async function syncCommunicationProjectionForPerson(
  database: D1Database,
  issuer: string,
  personId: string,
): Promise<void> {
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

export async function upsertMemberProfile(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
  payload: Record<string, unknown>,
): Promise<MemberProfileRecord | null> {
  const now = new Date().toISOString();
  const existing = await findMemberProfile(database, issuer, identity);
  const has = (field: string) => Object.hasOwn(payload, field);
  await database.batch([
    database.prepare(
    `INSERT INTO member_profile (
       issuer, subject, ${PROFILE_TEXT_FIELDS.join(", ")}, affiliationsJson,
       ${PROFILE_FLAG_FIELDS.join(", ")}, createdAt, updatedAt
     ) VALUES (${Array(PROFILE_TEXT_FIELDS.length + PROFILE_FLAG_FIELDS.length + 5)
       .fill("?").join(", ")})
     ON CONFLICT(issuer, subject) DO UPDATE SET
       ${PROFILE_TEXT_FIELDS.map((field) => `${field} = excluded.${field}`).join(",\n       ")},
       affiliationsJson = excluded.affiliationsJson,
       ${PROFILE_FLAG_FIELDS.map((field) => `${field} = excluded.${field}`).join(",\n       ")},
       updatedAt = excluded.updatedAt`,
    ).bind(
      issuer,
      identity.sub,
      // An omitted field keeps its stored value; a present value replaces it.
      ...PROFILE_TEXT_FIELDS.map((field) =>
        has(field)
          ? typeof payload[field] === "string" ? payload[field] as string : null
          : existing?.[field] ?? null
      ),
      JSON.stringify(
        has("affiliations") && Array.isArray(payload.affiliations)
          ? payload.affiliations
          : existing
            ? JSON.parse(existing.affiliationsJson) as string[]
            : [],
      ),
      // A flag is stored only for an explicit boolean true. An omitted field
      // keeps its stored value, and a missing profile row can never turn a
      // preference or a consent on.
      ...PROFILE_FLAG_FIELDS.map((field) =>
        (has(field) ? payload[field] === true : existing?.[field] === 1) ? 1 : 0
      ),
      now,
      now,
    ),
    communicationProjectionStatement(database, issuer, identity.sub),
  ]);
  return findMemberProfile(database, issuer, identity);
}

export interface AdminProfileUpdate {
  country?: string | null;
  state?: string | null;
  employer?: string | null;
  primaryAffiliation?: string | null;
}

const PROFILE_COLUMNS = [
  "country",
  "state",
  "employer",
  "primaryAffiliation",
] as const;

// An administrator corrects specific profile fields. Omitted columns are
// preserved.
export async function updateMemberProfileFields(
  database: D1Database,
  issuer: string,
  subject: string,
  update: AdminProfileUpdate,
): Promise<MemberProfileRecord | null> {
  const now = new Date().toISOString();
  const columns = PROFILE_COLUMNS.filter((column) => update[column] !== undefined);
  if (columns.length === 0) return findMemberProfileBySubject(database, issuer, subject);
  const values = columns.map((column) => update[column] ?? null);
  await database.batch([
    database.prepare(
      `INSERT INTO member_profile (
         issuer, subject, ${columns.join(", ")}, createdAt, updatedAt
       ) VALUES (${["issuer", "subject", ...columns, "createdAt", "updatedAt"]
         .map(() => "?").join(", ")})
       ON CONFLICT(issuer, subject) DO UPDATE SET
         ${columns.map((column) => `${column} = excluded.${column}`).join(", ")},
         updatedAt = excluded.updatedAt`,
    ).bind(
      issuer,
      subject,
      ...values,
      now,
      now,
    ),
    communicationProjectionStatement(database, issuer, subject),
  ]);
  return findMemberProfileBySubject(database, issuer, subject);
}

async function findMemberProfileBySubject(
  database: D1Database,
  issuer: string,
  subject: string,
): Promise<MemberProfileRecord | null> {
  return database.prepare(
    `SELECT issuer, subject, preferredName, country, state, employer,
      primaryAffiliation, affiliationsJson,
      CASE WHEN EXISTS (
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
      ) THEN 1 ELSE 0 END AS newsletter,
      CASE WHEN EXISTS (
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
      ) THEN 1 ELSE 0 END AS jobBoardEmail,
      directoryListing, jobTitle, city, bio, globalPrivacyControl, doNotSellOrShare,
      marketingConsent, deletionRequestedAt,
      createdAt, updatedAt
     FROM member_profile
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, subject).first<MemberProfileRecord>();
}

export async function requestAccountDeletion(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database.prepare(
      `INSERT INTO member_profile (
         issuer, subject, affiliationsJson,
         jobBoardEmail, deletionRequestedAt, createdAt, updatedAt
       ) VALUES (?, ?, '[]', 0, ?, ?, ?)
       ON CONFLICT(issuer, subject) DO UPDATE SET
         deletionRequestedAt = excluded.deletionRequestedAt,
         updatedAt = excluded.updatedAt`,
    ).bind(
      issuer,
      identity.sub,
      now,
      now,
      now,
    ),
    communicationProjectionStatement(database, issuer, identity.sub),
    database.prepare(
      `INSERT INTO admin_audit (
         id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
       ) VALUES (?, ?, ?, 'account_deletion_requested', ?, '{}', ?)`,
    ).bind(
      crypto.randomUUID(),
      issuer,
      identity.sub,
      identity.sub,
      now,
    ),
  ]);
}

function parseRoles(value: string): string[] {
  return parseMembershipRoles(value);
}

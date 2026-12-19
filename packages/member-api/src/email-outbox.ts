import { parseMembershipRoles } from "./role-utils.js";

export type EmailOutboxKind =
  | "contact"
  | "membership_application_pending"
  | "membership_application_decision";

export interface ContactEmailPayload {
  id: string;
  subject: string;
  subjectLabel: string;
  recipients: string[];
  name: string;
  email: string;
  organization?: string;
  phone?: string;
  message: string;
}

export interface ApplicationEmailPayload {
  applicationId: string;
}

export interface ContactDispatchMessage extends ContactEmailPayload {
  tenantName: string;
}

export type EmailDispatchMessage =
  | {
      id: string;
      clientId: string;
      dedupeKey: string;
      kind: "contact";
      payload: ContactEmailPayload;
    }
  | {
      id: string;
      clientId: string;
      dedupeKey: string;
      kind: "membership_application_pending";
      payload: {
        applicationId: string;
        applicantName: string;
        applicantEmail: string;
        submittedAt: string;
        recipients: string[];
      };
    }
  | {
      id: string;
      clientId: string;
      dedupeKey: string;
      kind: "membership_application_decision";
      payload: {
        applicationId: string;
        applicantName: string;
        applicantEmail: string;
        status: "approved" | "rejected";
        recipients: string[];
      };
    };

export interface EmailDispatchReceipt {
  id: string;
  status: "accepted";
  queued: number;
  pending: number;
  failed: number;
  complete: boolean;
}

export interface EmailOutboxRow {
  id: string;
  issuer: string;
  kind: EmailOutboxKind;
  dedupeKey: string;
  payloadJson: string;
  state: "pending" | "sending" | "handed_off" | "failed";
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

interface ApplicationRow {
  id: string;
  email: string;
  displayName: string | null;
  payloadJson: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
}

interface AdminRecipientRow {
  email: string | null;
  rolesJson: string;
  identityKind: "human" | "shared";
}

export const EMAIL_OUTBOX_MAX_ATTEMPTS = 24;
export const EMAIL_OUTBOX_BATCH_SIZE = 20;

export class ObsoleteEmailOutboxEvent extends Error {
  constructor() {
    super("Email outbox event is obsolete");
    this.name = "ObsoleteEmailOutboxEvent";
  }
}

export function pendingApplicationOutboxStatement(
  database: D1Database,
  input: {
    id: string;
    issuer: string;
    subject: string;
    updatedAt: string;
    now: number;
  },
): D1PreparedStatement {
  return database.prepare(
    `INSERT OR IGNORE INTO email_outbox (
       id, issuer, kind, dedupeKey, payloadJson, state,
       attemptCount, nextAttemptAt, createdAt, updatedAt
     )
     SELECT ?, ?, 'membership_application_pending',
       'membership-application-pending:' || id || ':' || updatedAt,
       json_object('applicationId', id),
       'pending', 0, ?, ?, ?
     FROM membership_application
     WHERE issuer = ? AND subject = ? AND status = 'pending' AND updatedAt = ?`,
  ).bind(
    input.id,
    input.issuer,
    input.now,
    input.updatedAt,
    input.updatedAt,
    input.issuer,
    input.subject,
    input.updatedAt,
  );
}

export function applicationDecisionOutboxStatement(
  database: D1Database,
  input: {
    id: string;
    issuer: string;
    applicationId: string;
    status: "approved" | "rejected";
    updatedAt: string;
    reviewVersion: number;
    now: number;
  },
): D1PreparedStatement {
  return database.prepare(
    `INSERT OR IGNORE INTO email_outbox (
       id, issuer, kind, dedupeKey, payloadJson, state,
       attemptCount, nextAttemptAt, createdAt, updatedAt
     )
     SELECT ?, ?, 'membership_application_decision',
       'membership-application-decision:' || id || ':' || status,
       json_object('applicationId', id, 'status', status),
       'pending', 0, ?, ?, ?
     FROM membership_application
     WHERE issuer = ? AND id = ? AND status = ?
       AND updatedAt = ? AND reviewVersion = ?`,
  ).bind(
    input.id,
    input.issuer,
    input.now,
    input.updatedAt,
    input.updatedAt,
    input.issuer,
    input.applicationId,
    input.status,
    input.updatedAt,
    input.reviewVersion,
  );
}

export async function insertContactOutbox(
  database: D1Database,
  issuer: string,
  payload: ContactEmailPayload,
): Promise<void> {
  const now = new Date().toISOString();
  await database.prepare(
    `INSERT INTO email_outbox (
       id, issuer, kind, dedupeKey, payloadJson, state,
       attemptCount, nextAttemptAt, createdAt, updatedAt
     ) VALUES (?, ?, 'contact', ?, ?, 'pending', 0, ?, ?, ?)`,
  ).bind(
    payload.id,
    issuer,
    `contact:${payload.id}`,
    JSON.stringify(payload),
    Date.now(),
    now,
    now,
  ).run();
}

export async function readOutboxBatch(
  database: D1Database,
  issuer: string,
  now: number,
  onlyId?: string,
): Promise<EmailOutboxRow[]> {
  const idFilter = onlyId ? " AND id = ?" : "";
  const result = await database.prepare(
    `SELECT id, issuer, kind, dedupeKey, payloadJson, state,
       attemptCount, createdAt, updatedAt
     FROM email_outbox
     WHERE issuer = ?
       AND (
         (state = 'pending' AND nextAttemptAt <= ?)
         OR (state = 'sending' AND COALESCE(leaseUntil, 0) < ?)
       )
       ${idFilter}
     ORDER BY createdAt, id
     LIMIT ?`,
  ).bind(
    issuer,
    now,
    now,
    ...(onlyId ? [onlyId] : []),
    EMAIL_OUTBOX_BATCH_SIZE,
  ).all<EmailOutboxRow>();
  return result.results;
}

export async function claimOutbox(
  database: D1Database,
  row: EmailOutboxRow,
  now: number,
): Promise<boolean> {
  const result = await database.prepare(
    `UPDATE email_outbox
     SET state = 'sending',
         leaseUntil = ?,
         updatedAt = ?
     WHERE id = ? AND (
       (state = 'pending' AND nextAttemptAt <= ?)
       OR (state = 'sending' AND COALESCE(leaseUntil, 0) < ?)
     )`,
  ).bind(
    now + 5 * 60_000,
    new Date(now).toISOString(),
    row.id,
    now,
    now,
  ).run();
  return result.meta.changes === 1;
}

export async function markOutboxHandedOff(
  database: D1Database,
  row: EmailOutboxRow,
  now: number,
): Promise<void> {
  await database.prepare(
    `UPDATE email_outbox
     SET state = 'handed_off',
         attemptCount = attemptCount + 1,
         leaseUntil = NULL,
         lastError = NULL,
         updatedAt = ?
     WHERE id = ? AND state = 'sending'`,
  ).bind(new Date(now).toISOString(), row.id).run();
}

export async function markOutboxFailed(
  database: D1Database,
  row: EmailOutboxRow,
  now: number,
  errorName: string,
): Promise<void> {
  const attemptCount = row.attemptCount + 1;
  const delayMs = Math.min(1_000 * 2 ** Math.min(attemptCount, 10), 3_600_000);
  await database.prepare(
    `UPDATE email_outbox
     SET state = ?,
         attemptCount = ?,
         nextAttemptAt = ?,
         leaseUntil = NULL,
         lastError = ?,
         updatedAt = ?
     WHERE id = ? AND state = 'sending'`,
  ).bind(
    attemptCount >= EMAIL_OUTBOX_MAX_ATTEMPTS ? "failed" : "pending",
    attemptCount,
    now + delayMs,
    errorName.slice(0, 64),
    new Date(now).toISOString(),
    row.id,
  ).run();
}

export async function markOutboxDeferred(
  database: D1Database,
  row: EmailOutboxRow,
  now: number,
): Promise<void> {
  await database.prepare(
    `UPDATE email_outbox
     SET state = 'pending',
         attemptCount = attemptCount + 1,
         nextAttemptAt = ?,
         leaseUntil = NULL,
         lastError = NULL,
         updatedAt = ?
     WHERE id = ? AND state = 'sending'`,
  ).bind(
    now + 60_000,
    new Date(now).toISOString(),
    row.id,
  ).run();
}

export async function markOutboxTerminalFailure(
  database: D1Database,
  row: EmailOutboxRow,
  now: number,
): Promise<void> {
  await database.prepare(
    `UPDATE email_outbox
     SET state = 'failed',
         attemptCount = attemptCount + 1,
         leaseUntil = NULL,
         lastError = 'provider_delivery_failed',
         updatedAt = ?
     WHERE id = ? AND state = 'sending'`,
  ).bind(new Date(now).toISOString(), row.id).run();
}

export async function buildDispatchMessage(
  database: D1Database,
  clientId: string,
  row: EmailOutboxRow,
): Promise<EmailDispatchMessage> {
  if (row.kind === "contact") {
    const payload = parsePayload<ContactEmailPayload>(row.payloadJson);
    const contacts = await database.prepare(
      `SELECT identityEmail AS email, rolesJson, identityKind
       FROM membership
       WHERE issuer = ? AND status = 'active' AND identityEmail IS NOT NULL`,
    ).bind(row.issuer).all<AdminRecipientRow>();
    const allowed = new Set(contacts.results.flatMap((contact) => {
      const roles = parseRoles(contact.rolesJson);
      return roles.some((role) => [
        "tenant_admin",
        "delegate_admin",
        "tenant_contact",
        "delegate_contact",
      ].includes(role))
        ? [contact.email!.trim().toLowerCase()]
        : [];
    }));
    const recipients = payload.recipients.filter((email) => allowed.has(email));
    if (recipients.length === 0) throw new ObsoleteEmailOutboxEvent();
    return {
      id: row.id,
      clientId,
      dedupeKey: row.dedupeKey,
      kind: row.kind,
      payload: { ...payload, recipients },
    };
  }

  const source = parsePayload<ApplicationEmailPayload>(row.payloadJson);
  const application = await database.prepare(
    `SELECT id, identityEmail AS email, identityDisplayName AS displayName,
       payloadJson, status, createdAt
     FROM membership_application
     WHERE issuer = ? AND id = ?`,
  ).bind(row.issuer, source.applicationId).first<ApplicationRow>();
  if (!application) throw new Error("Email application source is unavailable");
  const profile = parseApplicationProfile(application);

  if (row.kind === "membership_application_pending") {
    if (application.status !== "pending") {
      throw new ObsoleteEmailOutboxEvent();
    }
    const administrators = await database.prepare(
      `SELECT identityEmail AS email, rolesJson, identityKind
       FROM membership
       WHERE issuer = ? AND status = 'active' AND identityEmail IS NOT NULL
       ORDER BY identityEmail`,
    ).bind(row.issuer).all<AdminRecipientRow>();
    const recipients = [...new Set(administrators.results.flatMap((administrator) => {
      if (administrator.identityKind !== "human") return [];
      const roles = parseRoles(administrator.rolesJson);
      return roles.includes("tenant_admin") || roles.includes("delegate_admin")
        ? [administrator.email!.trim().toLowerCase()]
        : [];
    }))];
    return {
      id: row.id,
      clientId,
      dedupeKey: row.dedupeKey,
      kind: row.kind,
      payload: {
        applicationId: application.id,
        applicantName: profile.displayName,
        applicantEmail: application.email.trim().toLowerCase(),
        submittedAt: application.createdAt,
        recipients,
      },
    };
  }

  if (application.status !== "approved" && application.status !== "rejected") {
    throw new Error("Email application decision is unavailable");
  }
  return {
    id: row.id,
    clientId,
    dedupeKey: row.dedupeKey,
    kind: row.kind,
    payload: {
      applicationId: application.id,
      applicantName: profile.displayName,
      applicantEmail: application.email.trim().toLowerCase(),
      status: application.status,
      recipients: [application.email.trim().toLowerCase()],
    },
  };
}

export async function cleanupEmailOutbox(
  database: D1Database,
  now: Date,
): Promise<void> {
  const handedOffCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60_000).toISOString();
  const failedCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
  await database.batch([
    database.prepare(
      `DELETE FROM email_outbox
       WHERE state = 'handed_off' AND updatedAt < ?`,
    ).bind(handedOffCutoff),
    database.prepare(
      `DELETE FROM email_outbox
       WHERE state = 'failed' AND updatedAt < ?`,
    ).bind(failedCutoff),
  ]);
}

function parsePayload<T>(value: string): T {
  return JSON.parse(value) as T;
}

function parseApplicationProfile(
  application: ApplicationRow,
): { displayName: string } {
  const payload = JSON.parse(application.payloadJson) as Record<string, unknown>;
  const firstName = typeof payload.firstName === "string" ? payload.firstName.trim() : "";
  const lastName = typeof payload.lastName === "string" ? payload.lastName.trim() : "";
  return {
    displayName: application.displayName?.trim() ||
      `${firstName} ${lastName}`.trim() ||
      application.email,
  };
}

function parseRoles(value: string): string[] {
  return parseMembershipRoles(value);
}

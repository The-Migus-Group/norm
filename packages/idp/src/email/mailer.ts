import type { Env, IdpConfig } from "../env.js";
import { logEvent } from "../logging.js";
import type { TenantBrand } from "../tenant.js";
import { isActiveUser } from "../user-policy.js";
import {
  renderContactEmail,
  renderMagicLinkEmail,
  renderMembershipApplicationDecisionEmail,
  renderMembershipApplicationPendingEmail,
  renderPersonActionEmail,
  type MagicLinkFlow,
} from "./template.js";
import { sha256Base64Url } from "../crypto.js";
import { normalizedEmailDigest } from "../rate-limits.js";
import {
  createEmailTransport,
  EmailDeliveryFailed,
} from "./provider.js";

export { EmailDeliveryFailed } from "./provider.js";

export interface MagicLinkMessage {
  email: string;
  url: string;
  flow: MagicLinkFlow;
  /** SHA-256 of the requesting browser's binding cookie nonce. */
  binding?: string;
  deliveryId?: string;
  countAttempt?: boolean;
}

export interface MagicLinkQueueMessage extends MagicLinkMessage {
  tenant: TenantBrand;
  deliveryId: string;
}

export interface ContactEmailMessage {
  id: string;
  tenantName: string;
  subject: string;
  subjectLabel: string;
  recipients: string[];
  name: string;
  email: string;
  organization?: string;
  phone?: string;
  message: string;
}

export interface ContactEmailQueueMessage extends ContactEmailMessage {
  kind: "contact";
}

export type RoutedEmailRequest =
  | {
      id: string;
      clientId: string;
      dedupeKey: string;
      kind: "contact";
      payload: Omit<ContactEmailMessage, "tenantName" | "recipients"> & {
        recipients: string[];
      };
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
    }
  | {
      id: string;
      clientId: string;
      dedupeKey: string;
      kind: "person_action";
      payload: {
        recipients: string[];
        purpose: string;
        relationType: string | null;
        entityCollection: string | null;
        entityId: string | null;
        url: string;
      };
    };

interface RoutedEmailQueueBase {
  deliveryId: string;
  recipient: string;
  tenant: TenantBrand;
}

export type RoutedEmailQueueMessage =
  | RoutedEmailQueueBase & {
      kind: "contact";
      payload: Omit<ContactEmailMessage, "recipients" | "tenantName">;
    }
  | RoutedEmailQueueBase & {
      kind: "membership_application_pending";
      payload: {
        applicationId: string;
        applicantName: string;
        applicantEmail: string;
        submittedAt: string;
      };
    }
  | RoutedEmailQueueBase & {
      kind: "membership_application_decision";
      payload: {
        applicationId: string;
        applicantName: string;
        applicantEmail: string;
        status: "approved" | "rejected";
      };
    }
  | RoutedEmailQueueBase & {
      kind: "person_action";
      payload: {
        purpose: string;
        relationType: string | null;
        entityCollection: string | null;
        entityId: string | null;
        url: string;
      };
    };

export interface EmailEnqueueResult {
  queued: number;
  pending: number;
  failed: number;
  complete: boolean;
}

export class EmailQueueMessageInvalid extends Error {
  constructor() {
    super("Email queue message is invalid");
    this.name = "EmailQueueMessageInvalid";
  }
}

interface CapturedMessage extends Omit<MagicLinkMessage, "binding"> {
  capturedAt: string;
}

interface CapturedContactMessage extends ContactEmailMessage {
  capturedAt: string;
}

interface CapturedRoutedMessage {
  kind: RoutedEmailQueueMessage["kind"];
  recipient: string;
  tenantName: string;
  subject: string;
  text: string;
  html: string;
  capturedAt: string;
}

const testMailbox: CapturedMessage[] = [];
const testContactMailbox: CapturedContactMessage[] = [];
const testRoutedMailbox: CapturedRoutedMessage[] = [];

export interface Mailer {
  sendMagicLink(message: MagicLinkMessage): Promise<void>;
}

export function createMailer(
  env: Env,
  config: IdpConfig,
  tenant: TenantBrand = {
    clientId: config.clientId,
    displayName: "Norm IdP",
    emailFromName: "Norm IdP",
  },
): Mailer {
  return {
    async sendMagicLink({ email, url, flow, binding, deliveryId, countAttempt = true }: MagicLinkMessage) {
      const userId = await userIdByEmail(env, email);
      if (userId && !(await isActiveUser(env, userId))) return;
      if (!userId && !config.allowPublicSignup) return;
      const emailDigest = await normalizedEmailDigest(email);
      const suppressed = await env.DB.prepare(
        `SELECT reason FROM email_suppression WHERE emailDigest = ?`,
      ).bind(emailDigest).first<{ reason: string }>();
      if (suppressed) {
        if (deliveryId) {
          await env.DB.prepare(
            `UPDATE email_delivery
             SET state = 'failed',
                 lastReason = 'suppressed',
                 updatedAt = ?
             WHERE id = ?`,
          ).bind(Date.now(), deliveryId).run();
        }
        return;
      }
      if (config.enforceSameBrowser && (!binding || !/^[A-Za-z0-9_-]{43}$/u.test(binding))) {
        throw new Error("Invalid magic-link delivery URL");
      }
      const landingUrl = magicLinkLandingUrl(
        url,
        config.issuer,
        config.enforceSameBrowser ? binding : undefined,
      );

      if (config.mailProvider === "test") {
        testMailbox.push({ email, url: landingUrl, flow, capturedAt: new Date().toISOString() });
        if (testMailbox.length > 100) testMailbox.shift();
        if (deliveryId) {
          const now = Date.now();
          await env.DB.prepare(
            `UPDATE email_delivery
             SET state = 'accepted',
                 attemptCount = CASE WHEN ? THEN attemptCount + 1 ELSE attemptCount END,
                 updatedAt = ?
             WHERE id = ?`,
          ).bind(countAttempt ? 1 : 0, now, deliveryId).run();
          await supersedeOlderMagicLinkDeliveries(env, deliveryId);
        }
        return;
      }

      const message = renderMagicLinkEmail(tenant, landingUrl, { flow });
      const result = await createEmailTransport(config).send({
        to: [{ email }],
        from: { email: config.mailFrom, name: tenant.emailFromName },
        subject: message.subject,
        text: message.text,
        html: message.html,
        category: "magic-link",
        ...(deliveryId ? {
          customArgs: { norm_delivery_id: deliveryId },
        } : {}),
      });
      if (deliveryId) {
        const now = Date.now();
        await env.DB.prepare(
          `UPDATE email_delivery
           SET state = 'accepted',
               providerMessageId = COALESCE(?, providerMessageId),
               attemptCount = CASE WHEN ? THEN attemptCount + 1 ELSE attemptCount END,
               lastStatusCode = ?,
               updatedAt = ?
           WHERE id = ?`,
        ).bind(
          result.providerMessageId,
          countAttempt ? 1 : 0,
          result.status,
          now,
          deliveryId,
        ).run();
        await supersedeOlderMagicLinkDeliveries(env, deliveryId);
      }
    },
  };
}

export async function sendContactEmail(
  config: IdpConfig,
  message: ContactEmailMessage,
): Promise<void> {
  if (config.mailProvider === "test") {
    testContactMailbox.push({
      ...message,
      recipients: [...message.recipients],
      capturedAt: new Date().toISOString(),
    });
    if (testContactMailbox.length > 100) testContactMailbox.shift();
    return;
  }
  const rendered = renderContactEmail({
    clientId: config.clientId,
    displayName: message.tenantName,
    emailFromName: message.tenantName,
  }, message);
  await createEmailTransport(config).send({
    to: message.recipients.map((email) => ({ email })),
    from: { email: config.mailFrom, name: message.tenantName },
    replyTo: { email: message.email, name: message.name },
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    category: "contact",
    customArgs: { norm_contact_id: message.id },
  });
}

export async function enqueueRoutedEmail(
  env: Env,
  request: RoutedEmailRequest,
  tenant: TenantBrand,
): Promise<EmailEnqueueResult> {
  const queue = emailQueue(env);
  if (!queue) throw new Error("Email queue unavailable");
  let enqueued = 0;
  let pending = 0;
  let failed = 0;
  for (const rawRecipient of request.payload.recipients) {
    const recipient = rawRecipient.trim().toLowerCase();
    const digest = await normalizedEmailDigest(recipient);
    const delivery = await createRoutedEmailDelivery(
      env,
      recipient,
      request.kind,
      `${request.dedupeKey}:${digest}`,
    );
    if (!delivery.deliveryId) continue;
    if (delivery.state === "accepted" || delivery.state === "delivered" || delivery.state === "deferred") {
      continue;
    }
    if (["failed", "bounced", "dropped"].includes(delivery.state)) {
      failed += 1;
      continue;
    }
    const deliveryId = delivery.deliveryId;
    const base = { deliveryId, recipient, tenant };
    const message: RoutedEmailQueueMessage = request.kind === "contact"
      ? {
          ...base,
          kind: request.kind,
          payload: {
            id: request.payload.id,
            subject: request.payload.subject,
            subjectLabel: request.payload.subjectLabel,
            name: request.payload.name,
            email: request.payload.email,
            ...(request.payload.organization ? { organization: request.payload.organization } : {}),
            ...(request.payload.phone ? { phone: request.payload.phone } : {}),
            message: request.payload.message,
          },
        }
      : request.kind === "membership_application_pending"
        ? {
            ...base,
            kind: request.kind,
            payload: {
              applicationId: request.payload.applicationId,
              applicantName: request.payload.applicantName,
              applicantEmail: request.payload.applicantEmail,
              submittedAt: request.payload.submittedAt,
            },
          }
        : request.kind === "membership_application_decision"
          ? {
            ...base,
            kind: request.kind,
            payload: {
              applicationId: request.payload.applicationId,
              applicantName: request.payload.applicantName,
              applicantEmail: request.payload.applicantEmail,
              status: request.payload.status,
            },
          }
          : {
              ...base,
              kind: request.kind,
              payload: {
                purpose: request.payload.purpose,
                relationType: request.payload.relationType,
                entityCollection: request.payload.entityCollection,
                entityId: request.payload.entityId,
                url: request.payload.url,
              },
            };
    await queue.send(message);
    enqueued += 1;
    pending += 1;
  }
  return {
    queued: enqueued,
    pending,
    failed,
    complete: pending === 0,
  };
}

async function createRoutedEmailDelivery(
  env: Env,
  recipient: string,
  kind: RoutedEmailRequest["kind"],
  deliveryKey: string,
): Promise<{ deliveryId: string | null; state: string }> {
  const emailDigest = await normalizedEmailDigest(recipient);
  const suppressed = await env.DB.prepare(
    `SELECT 1 FROM email_suppression WHERE emailDigest = ?`,
  ).bind(emailDigest).first<{ 1: number }>();
  if (suppressed) return { deliveryId: null, state: "suppressed" };
  const deliveryId = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO email_delivery (
       id, emailDigest, verificationIdentifier, providerMessageId, state,
       attemptCount, lastStatusCode, lastReason, createdAt, updatedAt,
       expiresAt, kind, deliveryKey
     ) VALUES (?, ?, NULL, NULL, 'pending', 0, NULL, NULL, ?, ?, ?, ?, ?)`,
  ).bind(
    deliveryId,
    emailDigest,
    now,
    now,
    now + 30 * 24 * 60 * 60_000,
    kind,
    deliveryKey,
  ).run();
  const existing = await env.DB.prepare(
    `SELECT id, state
     FROM email_delivery
     WHERE deliveryKey = ?`,
  ).bind(deliveryKey).first<{ id: string; state: string }>();
  if (!existing) throw new Error("Email delivery creation failed");
  return { deliveryId: existing.id, state: existing.state };
}

export async function createMagicLinkEmailDelivery(
  env: Env,
  email: string,
  url: string,
  allowPublicSignup = false,
): Promise<string | undefined> {
  const userId = await userIdByEmail(env, email);
  if (userId && !(await isActiveUser(env, userId))) return undefined;
  if (!userId && !allowPublicSignup) return undefined;
  const emailDigest = await normalizedEmailDigest(email);
  const suppressed = await env.DB.prepare(
    `SELECT reason FROM email_suppression WHERE emailDigest = ?`,
  ).bind(emailDigest).first<{ reason: string }>();
  if (suppressed) return undefined;
  let source: URL;
  try {
    source = new URL(url);
  } catch {
    throw new Error("Invalid magic-link delivery URL");
  }
  const token = source.searchParams.get("token");
  if (!token) throw new Error("Invalid magic-link delivery URL");

  const deliveryId = crypto.randomUUID();
  const now = Date.now();
  const verificationIdentifier = `magic-link:${await sha256Base64Url(token)}`;
  await env.DB.prepare(
    `INSERT INTO email_delivery
     (id, emailDigest, verificationIdentifier, providerMessageId, state, attemptCount,
      lastStatusCode, lastReason, createdAt, updatedAt, expiresAt)
     VALUES (?, ?, ?, NULL, 'pending', 0, NULL, NULL, ?, ?, ?)`,
  ).bind(
    deliveryId,
    emailDigest,
    verificationIdentifier,
    now,
    now,
    now + 30 * 24 * 60 * 60_000,
  ).run();
  return deliveryId;
}

async function supersedeOlderMagicLinkDeliveries(env: Env, deliveryId: string): Promise<void> {
  const current = await env.DB.prepare(
    `SELECT emailDigest, createdAt
     FROM email_delivery
     WHERE id = ?`,
  ).bind(deliveryId).first<{ emailDigest: string; createdAt: number }>();
  if (!current) return;

  const older = await env.DB.prepare(
    `SELECT verificationIdentifier
     FROM email_delivery
     WHERE emailDigest = ?
       AND kind = 'magic_link'
       AND createdAt < ?
       AND id != ?
       AND state IN ('pending', 'sending', 'accepted', 'deferred', 'delivered')`,
  ).bind(current.emailDigest, current.createdAt, deliveryId).all<{ verificationIdentifier: string | null }>();

  const statements = [
    env.DB.prepare(
      `UPDATE email_delivery
       SET state = 'superseded',
           updatedAt = ?
       WHERE emailDigest = ?
         AND kind = 'magic_link'
         AND createdAt < ?
         AND id != ?
         AND state IN ('pending', 'sending', 'accepted', 'deferred', 'delivered')`,
    ).bind(Date.now(), current.emailDigest, current.createdAt, deliveryId),
  ];
  for (const row of older.results) {
    if (row.verificationIdentifier) {
      statements.push(
        env.DB.prepare(
          `DELETE FROM verification WHERE identifier = ?`,
        ).bind(row.verificationIdentifier),
      );
    }
  }
  await env.DB.batch(statements);
}

export async function skipSupersededMagicLinkEmail(
  env: Env,
  deliveryId: string,
): Promise<boolean> {
  const current = await env.DB.prepare(
    `SELECT emailDigest, createdAt, verificationIdentifier
     FROM email_delivery
     WHERE id = ?`,
  ).bind(deliveryId).first<{
    emailDigest: string;
    createdAt: number;
    verificationIdentifier: string | null;
  }>();
  if (!current) return true;

  const newer = await env.DB.prepare(
    `SELECT id
     FROM email_delivery
     WHERE emailDigest = ?
       AND kind = 'magic_link'
       AND createdAt > ?
       AND id != ?
       AND state IN ('pending', 'sending', 'accepted', 'deferred', 'delivered')
     LIMIT 1`,
  ).bind(current.emailDigest, current.createdAt, deliveryId).first<{ id: string }>();
  if (!newer) return false;

  const statements = [
    env.DB.prepare(
      `UPDATE email_delivery
       SET state = 'superseded',
           updatedAt = ?
       WHERE id = ?`,
    ).bind(Date.now(), deliveryId),
  ];
  if (current.verificationIdentifier) {
    statements.push(
      env.DB.prepare(
        `DELETE FROM verification WHERE identifier = ?`,
      ).bind(current.verificationIdentifier),
    );
  }
  await env.DB.batch(statements);
  return true;
}

export async function enqueueMagicLinkEmail(
  env: Env,
  message: MagicLinkQueueMessage,
): Promise<void> {
  const queue = emailQueue(env);
  if (!queue) throw new Error("Magic-link email queue unavailable");
  await queue.send(message);
}

function emailQueue(env: Env): Env["EMAIL_QUEUE"] {
  return env.EMAIL_QUEUE ?? env.MAGIC_LINK_EMAIL_QUEUE;
}

function isMagicLinkQueueMessage(value: unknown): value is MagicLinkQueueMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.deliveryId !== "string" ||
    typeof candidate.email !== "string" ||
    typeof candidate.url !== "string" ||
    (candidate.flow !== "signin" && candidate.flow !== "membership") ||
    !candidate.tenant ||
    typeof candidate.tenant !== "object" ||
    Array.isArray(candidate.tenant)
  ) return false;
  const tenant = candidate.tenant as Record<string, unknown>;
  return typeof tenant.clientId === "string"
    && typeof tenant.displayName === "string"
    && typeof tenant.emailFromName === "string";
}

function isContactEmailQueueMessage(value: unknown): value is ContactEmailQueueMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.kind !== "contact" ||
    typeof candidate.id !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(candidate.id) ||
    typeof candidate.tenantName !== "string" ||
    candidate.tenantName.trim().length < 1 ||
    candidate.tenantName.length > 80 ||
    /[\r\n]/u.test(candidate.tenantName) ||
    typeof candidate.subject !== "string" ||
    candidate.subject.length < 1 ||
    candidate.subject.length > 64 ||
    !/^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/u.test(candidate.subject) ||
    typeof candidate.subjectLabel !== "string" ||
    candidate.subjectLabel.trim().length < 1 ||
    candidate.subjectLabel.length > 100 ||
    /[\r\n]/u.test(candidate.subjectLabel) ||
    !Array.isArray(candidate.recipients) ||
    candidate.recipients.length < 1 ||
    candidate.recipients.length > 50 ||
    !candidate.recipients.every(isSafeEmail) ||
    typeof candidate.name !== "string" ||
    candidate.name.trim().length < 1 ||
    candidate.name.length > 200 ||
    /[\r\n]/u.test(candidate.name) ||
    !isSafeEmail(candidate.email) ||
    typeof candidate.message !== "string" ||
    candidate.message.trim().length < 1 ||
    candidate.message.length > 8_000 ||
    (candidate.organization !== undefined &&
      (typeof candidate.organization !== "string" ||
        candidate.organization.trim().length < 1 ||
        candidate.organization.length > 200)) ||
    (candidate.phone !== undefined &&
      (typeof candidate.phone !== "string" ||
        candidate.phone.trim().length < 1 ||
        candidate.phone.length > 80))
  ) return false;
  return new Set(candidate.recipients).size === candidate.recipients.length;
}

function isRoutedEmailQueueMessage(value: unknown): value is RoutedEmailQueueMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.deliveryId !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(candidate.deliveryId) ||
    !isSafeEmail(candidate.recipient) ||
    !candidate.tenant ||
    typeof candidate.tenant !== "object" ||
    Array.isArray(candidate.tenant) ||
    !candidate.payload ||
    typeof candidate.payload !== "object" ||
    Array.isArray(candidate.payload)
  ) return false;
  const tenant = candidate.tenant as Record<string, unknown>;
  if (
    typeof tenant.clientId !== "string" ||
    typeof tenant.displayName !== "string" ||
    typeof tenant.emailFromName !== "string"
  ) return false;
  const payload = candidate.payload as Record<string, unknown>;
  if (candidate.kind === "contact") {
    return typeof payload.id === "string"
      && /^[0-9a-f-]{36}$/u.test(payload.id)
      && typeof payload.subject === "string"
      && payload.subject.length > 0
      && payload.subject.length <= 64
      && typeof payload.subjectLabel === "string"
      && payload.subjectLabel.length > 0
      && payload.subjectLabel.length <= 100
      && typeof payload.name === "string"
      && payload.name.length > 0
      && payload.name.length <= 200
      && !/[\r\n]/u.test(payload.name)
      && isSafeEmail(payload.email)
      && typeof payload.message === "string"
      && payload.message.length > 0
      && payload.message.length <= 8_000
      && (payload.organization === undefined ||
        (typeof payload.organization === "string" && payload.organization.length <= 200))
      && (payload.phone === undefined ||
        (typeof payload.phone === "string" && payload.phone.length <= 80));
  }
  if (candidate.kind === "person_action") {
    return typeof payload.purpose === "string" &&
      payload.purpose.length > 0 &&
      payload.purpose.length <= 100 &&
      (payload.relationType === null ||
        (typeof payload.relationType === "string" &&
          payload.relationType.length <= 64)) &&
      (payload.entityCollection === null ||
        (typeof payload.entityCollection === "string" &&
          payload.entityCollection.length <= 64)) &&
      (payload.entityId === null ||
        (typeof payload.entityId === "string" &&
          payload.entityId.length <= 240)) &&
      typeof payload.url === "string" &&
      payload.url.length <= 4096 &&
      /^https?:\/\//u.test(payload.url);
  }
  if (
    candidate.kind !== "membership_application_pending" &&
    candidate.kind !== "membership_application_decision"
  ) return false;
  if (
    typeof payload.applicationId !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(payload.applicationId) ||
    typeof payload.applicantName !== "string" ||
    payload.applicantName.length < 1 ||
    payload.applicantName.length > 200 ||
    /[\r\n]/u.test(payload.applicantName) ||
    !isSafeEmail(payload.applicantEmail)
  ) return false;
  if (candidate.kind === "membership_application_pending") {
    return typeof payload.submittedAt === "string"
      && payload.submittedAt.length <= 40
      && !Number.isNaN(Date.parse(payload.submittedAt));
  }
  return payload.status === "approved" || payload.status === "rejected";
}

export async function processMagicLinkEmailQueueMessage(
  env: Env,
  config: IdpConfig,
  value: unknown,
): Promise<void> {
  if (!isMagicLinkQueueMessage(value)) {
    throw new EmailQueueMessageInvalid();
  }
  const message = value;
  const suppressed = await env.DB.prepare(
    `SELECT es.reason
     FROM email_suppression AS es
     JOIN email_delivery AS ed ON ed.emailDigest = es.emailDigest
     WHERE ed.id = ?`,
  ).bind(message.deliveryId).first<{ reason: string }>();
  if (suppressed) {
    await env.DB.prepare(
      `UPDATE email_delivery
       SET state = 'failed',
           lastReason = 'suppressed',
           updatedAt = ?
       WHERE id = ?`,
    ).bind(Date.now(), message.deliveryId).run();
    return;
  }
  if (await skipSupersededMagicLinkEmail(env, message.deliveryId)) return;

  const now = Date.now();
  await env.DB.prepare(
    `UPDATE email_delivery
     SET state = 'sending',
         attemptCount = attemptCount + 1,
         updatedAt = ?
     WHERE id = ? AND state != 'failed'`,
  ).bind(now, message.deliveryId).run();

  try {
    await createMailer(env, config, message.tenant).sendMagicLink({
      email: message.email,
      url: message.url,
      flow: message.flow,
      binding: message.binding,
      deliveryId: message.deliveryId,
      countAttempt: false,
    });
    logEvent(config, "info", {
      event: "magic_link_queue_dispatch",
      environment: config.environment,
      outcome: "success",
      reason: "provider_accepted",
    });
  } catch (error) {
    if (!(error instanceof EmailDeliveryFailed)) {
      logEvent(config, "error", {
        event: "magic_link_queue_dispatch",
        environment: config.environment,
        outcome: "failure",
        reason: "provider_network_error",
      });
      throw error;
    }
    if (error instanceof EmailDeliveryFailed && (error.status === 429 || error.status >= 500)) {
      logEvent(config, "warn", {
        event: "magic_link_queue_dispatch",
        environment: config.environment,
        status: error.status,
        outcome: "failure",
        reason: "provider_retry",
      });
      throw error;
    }
    await env.DB.prepare(
      `UPDATE email_delivery
       SET state = 'failed',
           lastStatusCode = ?,
           lastReason = ?,
           updatedAt = ?
       WHERE id = ?`,
    ).bind(
      error.status,
      "provider_http_error",
      Date.now(),
      message.deliveryId,
    ).run();
    logEvent(config, "warn", {
      event: "magic_link_queue_dispatch",
      environment: config.environment,
      status: error.status,
      outcome: "failure",
      reason: "provider_http_error",
    });
  }
}

export async function processContactEmailQueueMessage(
  config: IdpConfig,
  value: unknown,
): Promise<void> {
  if (!isContactEmailQueueMessage(value)) {
    throw new EmailQueueMessageInvalid();
  }
  try {
    await sendContactEmail(config, value);
    logEvent(config, "info", {
      event: "contact_email_queue_dispatch",
      environment: config.environment,
      outcome: "success",
      reason: "provider_accepted",
    });
  } catch (error) {
    logEvent(config, error instanceof EmailDeliveryFailed ? "warn" : "error", {
      event: "contact_email_queue_dispatch",
      environment: config.environment,
      ...(error instanceof EmailDeliveryFailed ? { status: error.status } : {}),
      outcome: "failure",
      reason: error instanceof EmailDeliveryFailed
        && error.status !== 429
        && error.status < 500
        ? "provider_http_error"
        : "provider_retry",
    });
    throw error;
  }
}

export async function processRoutedEmailQueueMessage(
  env: Env,
  config: IdpConfig,
  value: unknown,
): Promise<void> {
  if (!isRoutedEmailQueueMessage(value)) {
    throw new EmailQueueMessageInvalid();
  }
  const delivery = await env.DB.prepare(
    `SELECT state, emailDigest, updatedAt
     FROM email_delivery
     WHERE id = ?`,
  ).bind(value.deliveryId).first<{
    state: string;
    emailDigest: string;
    updatedAt: number;
  }>();
  if (!delivery) throw new EmailQueueMessageInvalid();
  if (["accepted", "delivered", "deferred", "failed", "bounced", "dropped", "superseded"].includes(delivery.state)) {
    return;
  }
  const suppressed = await env.DB.prepare(
    `SELECT reason FROM email_suppression WHERE emailDigest = ?`,
  ).bind(delivery.emailDigest).first<{ reason: string }>();
  if (suppressed) {
    await env.DB.prepare(
      `UPDATE email_delivery
       SET state = 'failed', lastReason = 'suppressed', updatedAt = ?
       WHERE id = ?`,
    ).bind(Date.now(), value.deliveryId).run();
    return;
  }

  const now = Date.now();
  const claimed = await env.DB.prepare(
    `UPDATE email_delivery
     SET state = 'sending',
         attemptCount = attemptCount + 1,
         updatedAt = ?
     WHERE id = ?
       AND (
         state = 'pending'
         OR (state = 'sending' AND updatedAt < ?)
       )`,
  ).bind(now, value.deliveryId, now - 60_000).run();
  if (claimed.meta.changes !== 1) {
    throw new Error("Email delivery is already being processed");
  }

  const rendered = renderRoutedEmail(value);
  try {
    if (config.mailProvider === "test") {
      testRoutedMailbox.push({
        kind: value.kind,
        recipient: value.recipient,
        tenantName: value.tenant.displayName,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        capturedAt: new Date().toISOString(),
      });
      if (testRoutedMailbox.length > 100) testRoutedMailbox.shift();
    }
    const result = await createEmailTransport(config).send({
      to: [{ email: value.recipient }],
      from: { email: config.mailFrom, name: value.tenant.emailFromName },
      ...(rendered.replyTo ? { replyTo: rendered.replyTo } : {}),
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      category: rendered.category,
      customArgs: {
        norm_delivery_id: value.deliveryId,
        ...(value.kind === "contact" ? { norm_contact_id: value.payload.id } : {}),
      },
    });
    await env.DB.prepare(
      `UPDATE email_delivery
       SET state = 'accepted',
           providerMessageId = COALESCE(?, providerMessageId),
           lastStatusCode = ?,
           lastReason = NULL,
           updatedAt = ?
       WHERE id = ?`,
    ).bind(
      result.providerMessageId,
      result.status,
      Date.now(),
      value.deliveryId,
    ).run();
    logEvent(config, "info", {
      event: "email_queue_dispatch",
      environment: config.environment,
      delivery_id: value.deliveryId,
      outcome: "success",
      reason: "provider_accepted",
    });
  } catch (error) {
    if (error instanceof EmailDeliveryFailed && error.status !== 429 && error.status < 500) {
      await env.DB.prepare(
        `UPDATE email_delivery
         SET state = 'failed',
             lastStatusCode = ?,
             lastReason = 'provider_http_error',
             updatedAt = ?
         WHERE id = ?`,
      ).bind(error.status, Date.now(), value.deliveryId).run();
      logEvent(config, "warn", {
        event: "email_queue_dispatch",
        environment: config.environment,
        status: error.status,
        delivery_id: value.deliveryId,
        outcome: "failure",
        reason: "provider_http_error",
      });
      return;
    }
    logEvent(config, "error", {
      event: "email_queue_dispatch",
      environment: config.environment,
      ...(error instanceof EmailDeliveryFailed ? { status: error.status } : {}),
      delivery_id: value.deliveryId,
      outcome: "failure",
      reason: "provider_retry",
    });
    throw error;
  }
}

export async function processEmailQueueMessage(
  env: Env,
  config: IdpConfig,
  value: unknown,
): Promise<void> {
  if (isRoutedEmailQueueMessage(value)) {
    await processRoutedEmailQueueMessage(env, config, value);
    return;
  }
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).kind === "contact"
  ) {
    await processContactEmailQueueMessage(config, value);
    return;
  }
  await processMagicLinkEmailQueueMessage(env, config, value);
}

function renderRoutedEmail(message: RoutedEmailQueueMessage): {
  subject: string;
  text: string;
  html: string;
  category: string;
  replyTo?: { email: string; name: string };
} {
  if (message.kind === "contact") {
    const rendered = renderContactEmail(message.tenant, {
      ...message.payload,
    });
    return {
      ...rendered,
      category: "contact",
      replyTo: { email: message.payload.email, name: message.payload.name },
    };
  }
  if (message.kind === "membership_application_pending") {
    return {
      ...renderMembershipApplicationPendingEmail(message.tenant, {
        id: message.payload.applicationId,
        applicantName: message.payload.applicantName,
        applicantEmail: message.payload.applicantEmail,
        submittedAt: message.payload.submittedAt,
      }),
      category: "membership-application-pending",
    };
  }
  if (message.kind === "person_action") {
    return {
      ...renderPersonActionEmail(message.tenant, message.payload),
      category: "person-action",
    };
  }
  return {
    ...renderMembershipApplicationDecisionEmail(message.tenant, {
      applicantName: message.payload.applicantName,
      status: message.payload.status,
    }),
    category: "membership-application-decision",
  };
}

function magicLinkLandingUrl(value: string, issuer: string, binding?: string): string {
  const source = new URL(value);
  if (source.origin !== issuer || source.pathname !== "/api/auth/magic-link/verify") {
    throw new Error("Invalid magic-link delivery URL");
  }
  const token = source.searchParams.get("token");
  if (!token) throw new Error("Invalid magic-link delivery URL");
  // The fragment is never sent to the server, so request logs cannot capture the token.
  source.searchParams.delete("token");
  if (binding) source.searchParams.set("binding", binding);
  source.pathname = "/sign-in/email";
  source.hash = new URLSearchParams({ token }).toString();
  return source.toString();
}

async function userIdByEmail(env: Env, email: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT id FROM user WHERE email = ?")
    .bind(email.trim().toLowerCase())
    .first<{ id: string }>();
  return row?.id;
}

function isSafeEmail(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 254 &&
    /^[^\s@<>,\r\n]+@[^\s@<>,\r\n]+\.[^\s@<>,\r\n]+$/u.test(value);
}

export function listTestMailbox(): readonly CapturedMessage[] {
  return testMailbox.map((message) => ({ ...message }));
}

export function listTestContactMailbox(): readonly CapturedContactMessage[] {
  return testContactMailbox.map((message) => ({
    ...message,
    recipients: [...message.recipients],
  }));
}

export function listTestRoutedMailbox(): readonly CapturedRoutedMessage[] {
  return testRoutedMailbox.map((message) => ({ ...message }));
}

export function clearTestMailbox(): void {
  testMailbox.length = 0;
  testContactMailbox.length = 0;
  testRoutedMailbox.length = 0;
}

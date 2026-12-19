import type { Env } from "../env.js";
import { logEvent } from "../logging.js";
import type { IdpConfig } from "../env.js";
import * as EventWebhookModule from "@sendgrid/eventwebhook";

interface SendGridEventWebhook {
  convertPublicKeyToECDSA(publicKey: string): unknown;
  verifySignature(publicKey: unknown, payload: string | Buffer, signature: string, timestamp: string): boolean;
}

interface SendGridEventWebhookModule {
  EventWebhook: new () => SendGridEventWebhook;
}

export interface SendGridDeliveryEvent {
  event?: unknown;
  type?: unknown;
  email?: unknown;
  sg_event_id?: unknown;
  sg_message_id?: unknown;
  timestamp?: unknown;
  reason?: unknown;
  status?: unknown;
  unique_args?: unknown;
}

export function parseSendGridEventPayload(payload: unknown): SendGridDeliveryEvent[] | null {
  if (!Array.isArray(payload) || payload.length === 0 || payload.length > 100) return null;
  const events: SendGridDeliveryEvent[] = [];
  for (const item of payload) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    events.push(item as SendGridDeliveryEvent);
  }
  return events;
}

export function parsePemPublicKey(value: string): string {
  const compact = value
    .replace(/-----BEGIN PUBLIC KEY-----/gu, "")
    .replace(/-----END PUBLIC KEY-----/gu, "")
    .replace(/\s+/gu, "");
  if (!compact) throw new TypeError("SendGrid webhook public key is empty");
  if (value.includes("-----BEGIN PUBLIC KEY-----")) return value.trim();
  const lines = compact.match(/.{1,64}/gu)?.join("\n");
  if (!lines) throw new TypeError("SendGrid webhook public key is invalid");
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
}

export async function verifySendGridEventSignature(
  publicKeyPem: string,
  timestamp: string,
  payload: Uint8Array,
  signatureBase64: string,
  now = Date.now(),
): Promise<boolean> {
  const unixTimestamp = Number(timestamp);
  if (
    !/^\d{10}$/u.test(timestamp) ||
    !Number.isSafeInteger(unixTimestamp) ||
    Math.abs(now - unixTimestamp * 1_000) > 300_000
  ) return false;

  try {
    const eventWebhook = new (EventWebhookModule as unknown as SendGridEventWebhookModule).EventWebhook();
    const publicKey = eventWebhook.convertPublicKeyToECDSA(parsePemPublicKey(publicKeyPem));
    return eventWebhook.verifySignature(
      publicKey,
      new TextDecoder("utf-8").decode(payload),
      signatureBase64,
      timestamp,
    );
  } catch {
    return false;
  }
}

export async function processSendGridDeliveryEvents(
  env: Env,
  config: IdpConfig,
  events: SendGridDeliveryEvent[],
): Promise<number> {
  let processed = 0;
  for (const event of events) {
    const eventId = typeof event.sg_event_id === "string"
      ? event.sg_event_id
      : null;
    const eventType = typeof event.event === "string"
      ? event.event
      : null;
    if (!eventId || !eventType) continue;

    const uniqueArgs = event.unique_args && typeof event.unique_args === "object"
      ? event.unique_args as Record<string, unknown>
      : null;
    let deliveryId = typeof uniqueArgs?.norm_delivery_id === "string"
      ? uniqueArgs.norm_delivery_id
      : null;
    const providerMessageId = typeof event.sg_message_id === "string"
      ? event.sg_message_id
      : null;
    if (!deliveryId && providerMessageId) {
      try {
        for (const candidate of providerMessageIdCandidates(providerMessageId)) {
          const delivery = await env.DB.prepare(
            `SELECT id
             FROM email_delivery
             WHERE providerMessageId = ?
                OR providerMessageId LIKE ?
                OR ? LIKE providerMessageId || '%'
             LIMIT 1`,
          ).bind(candidate, `${candidate}%`, candidate).first<{ id: string }>();
          if (delivery) {
            deliveryId = delivery.id;
            break;
          }
        }
      } catch (error) {
        logEvent(config, "error", {
          event: "email_delivery_event_lookup",
          environment: config.environment,
          outcome: "failure",
          reason: "provider_message_lookup_failed",
          error_name: error instanceof Error ? error.name : "unknown",
          event_id: eventId,
          event_type: eventType,
        });
      }
    }
    const state = deliveryStateForEvent(eventType);
    const now = Date.now();

    try {
      const insertion = await env.DB.prepare(
        `INSERT OR IGNORE INTO email_delivery_event
         (eventId, deliveryId, eventType, receivedAt)
         VALUES (?, ?, ?, ?)`,
      ).bind(eventId, deliveryId, eventType, now).run();
      if (insertion.meta.changes === 0) continue;

      if (deliveryId && state) {
        await env.DB.prepare(
          `UPDATE email_delivery
           SET state = CASE WHEN state IN ('bounced', 'dropped', 'failed')
                            THEN state
                            ELSE ?
                       END,
               providerMessageId = COALESCE(providerMessageId, ?),
               lastReason = CASE WHEN ? IN ('bounce', 'blocked', 'dropped', 'spamreport')
                                 THEN ?
                                 ELSE lastReason
                            END,
               updatedAt = ?
           WHERE id = ?`,
        ).bind(
          state,
          providerMessageId,
          eventType,
          typeof event.reason === "string" ? event.reason.slice(0, 256) : null,
          now,
          deliveryId,
        ).run();
      }

      if (
        deliveryId &&
        (
          eventType === "spamreport" ||
          eventType === "dropped" ||
          (eventType === "bounce" && event.type !== "blocked")
        )
      ) {
        const delivery = await env.DB.prepare(
          `SELECT emailDigest FROM email_delivery WHERE id = ?`,
        ).bind(deliveryId).first<{ emailDigest: string }>();
        if (delivery) {
          const reason = eventType === "spamreport"
            ? "spam_report"
            : eventType === "dropped"
              ? "dropped"
              : "bounce";
          await env.DB.prepare(
            `INSERT INTO email_suppression
             (emailDigest, reason, suppressedAt, updatedAt)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(emailDigest) DO UPDATE SET
               reason = CASE
                 WHEN email_suppression.reason = 'spam_report' THEN 'spam_report'
                 ELSE excluded.reason
               END,
               updatedAt = excluded.updatedAt`,
          ).bind(
            delivery.emailDigest,
            reason,
            now,
            now,
          ).run();
        }
      }

      processed += 1;
      logEvent(config, "info", {
        event: "email_delivery_event",
        environment: config.environment,
        outcome: "success",
        reason: `provider_${eventType}`,
      });
    } catch (error) {
      if (eventId) {
        try {
          await env.DB.prepare(
            `DELETE FROM email_delivery_event WHERE eventId = ?`,
          ).bind(eventId).run();
        } catch {
          // Preserve the original persistence failure log below.
        }
      }
      logEvent(config, "error", {
        event: "email_delivery_event",
        environment: config.environment,
        outcome: "failure",
        reason: "delivery_event_persistence_failed",
        error_name: error instanceof Error ? error.name : "unknown",
        delivery_id: deliveryId,
        event_id: eventId,
        event_type: eventType,
      });
      throw new Error("Email delivery event persistence failed");
    }
  }
  return processed;
}

export function deliveryStateForEvent(eventType: string):
  "accepted" | "deferred" | "delivered" | "bounced" | "dropped" | "failed" | null {
  switch (eventType) {
    case "delivered":
      return "delivered";
    case "deferred":
      return "deferred";
    case "bounce":
    case "blocked":
      return "bounced";
    case "dropped":
    case "spamreport":
      return "dropped";
    case "processed":
      return "accepted";
    default:
      return null;
  }
}

function providerMessageIdCandidates(value: string): readonly string[] {
  const compact = value.trim().replace(/^<|>$/gu, "");
  const candidates = new Set<string>([compact]);
  const beforeAt = compact.split("@", 1)[0];
  if (beforeAt) candidates.add(beforeAt);
  const beforeDot = compact.split(".", 1)[0];
  if (beforeDot) candidates.add(beforeDot);
  return [...candidates].filter((candidate) => candidate.length > 0);
}


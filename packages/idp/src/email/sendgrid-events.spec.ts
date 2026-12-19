import { describe, expect, it } from "vitest";
import { resolveConfig } from "../env.js";
import { setupIdpEnvironment, teardownIdpEnvironment } from "../test/miniflare.js";
import {
  parseSendGridEventPayload,
  processSendGridDeliveryEvents,
  verifySendGridEventSignature,
} from "./sendgrid-events.js";
import worker from "../worker.js";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function derLength(length: number): Uint8Array {
  if (length < 128) return new Uint8Array([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derInteger(value: Uint8Array): Uint8Array {
  let scalar = value;
  while (scalar.length > 1 && scalar[0] === 0) scalar = scalar.slice(1);
  const prefixed = scalar[0]! & 0x80
    ? new Uint8Array([0, ...scalar])
    : scalar;
  return new Uint8Array([0x02, ...derLength(prefixed.length), ...prefixed]);
}

function p1363ToDer(signature: Uint8Array): Uint8Array {
  const r = derInteger(signature.slice(0, 32));
  const s = derInteger(signature.slice(32, 64));
  const sequence = new Uint8Array(r.length + s.length);
  sequence.set(r);
  sequence.set(s, r.length);
  return new Uint8Array([0x30, ...derLength(sequence.length), ...sequence]);
}

describe("SendGrid delivery events", () => {
  it("parses only bounded event arrays", () => {
    expect(parseSendGridEventPayload([{ event: "delivered" }])).toEqual([{ event: "delivered" }]);
    expect(parseSendGridEventPayload("delivered")).toBeNull();
    expect(parseSendGridEventPayload([])).toBeNull();
    expect(parseSendGridEventPayload(Array(101).fill({ event: "delivered" }))).toBeNull();
  });

  it("verifies a fresh signature and rejects altered or stale payloads", async () => {
    const keyPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const publicDer = await crypto.subtle.exportKey("spki", keyPair.publicKey);
    const publicPem = [
      "-----BEGIN PUBLIC KEY-----",
      bytesToBase64(new Uint8Array(publicDer)).match(/.{1,64}/gu)?.join("\n"),
      "-----END PUBLIC KEY-----",
    ].join("\n");
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const payload = new TextEncoder().encode('[{"event":"delivered"}]');
    const signed = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.privateKey,
      new Uint8Array([...new TextEncoder().encode(timestamp), ...payload]),
    );
    const signature = bytesToBase64(p1363ToDer(new Uint8Array(signed)));

    await expect(verifySendGridEventSignature(
      publicPem,
      timestamp,
      payload,
      signature,
    )).resolves.toBe(true);
    await expect(verifySendGridEventSignature(
      publicPem,
      timestamp,
      new TextEncoder().encode('[{"event":"bounce"}]'),
      signature,
    )).resolves.toBe(false);
    await expect(verifySendGridEventSignature(
      publicPem,
      String(Math.floor((Date.now() - 301_000) / 1_000)),
      payload,
      signature,
    )).resolves.toBe(false);
  });

  it("accepts a valid signed webhook at the actual Worker route", async () => {
    const test = await setupIdpEnvironment();
    try {
      const keyPair = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      const publicDer = await crypto.subtle.exportKey("spki", keyPair.publicKey);
      const publicPem = [
        "-----BEGIN PUBLIC KEY-----",
        bytesToBase64(new Uint8Array(publicDer)).match(/.{1,64}/gu)?.join("\n"),
        "-----END PUBLIC KEY-----",
      ].join("\n");
      test.env.SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY = publicPem;
      const now = Date.now();
      await test.db.prepare(
        `INSERT INTO email_delivery
         (id, emailDigest, verificationIdentifier, providerMessageId, state, attemptCount,
          lastStatusCode, lastReason, createdAt, updatedAt, expiresAt)
         VALUES (?, ?, NULL, ?, 'accepted', 1, 202, NULL, ?, ?, ?)`,
      ).bind(
        "delivery-route",
        "digest-route",
        "provider-message-route",
        now,
        now,
        now + 30 * 24 * 60 * 60_000,
      ).run();

      const timestamp = String(Math.floor(Date.now() / 1_000));
      const payloadText = JSON.stringify([{
        event: "delivered",
        sg_event_id: "event-route",
        sg_message_id: "provider-message-route",
        unique_args: { norm_delivery_id: "delivery-route" },
      }]);
      const payload = new TextEncoder().encode(payloadText);
      const signed = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        new Uint8Array([...new TextEncoder().encode(timestamp), ...payload]),
      );
      const signature = bytesToBase64(p1363ToDer(new Uint8Array(signed)));

      const response = await worker.fetch(
        new Request("https://auth.customer.example/api/email-events/sendgrid", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Twilio-Email-Event-Webhook-Timestamp": timestamp,
            "X-Twilio-Email-Event-Webhook-Signature": signature,
          },
          body: payloadText,
        }) as Parameters<NonNullable<typeof worker.fetch>>[0],
        test.env,
        {} as ExecutionContext,
      );

      expect(response.status).toBe(200);
      await expect(test.db.prepare(
        `SELECT state FROM email_delivery WHERE id = ?`,
      ).bind("delivery-route").first()).resolves.toEqual({ state: "delivered" });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("deduplicates event IDs and updates delivery state without recipient PII", async () => {
    const test = await setupIdpEnvironment();
    try {
      const now = Date.now();
      await test.db.prepare(
        `INSERT INTO email_delivery
         (id, emailDigest, verificationIdentifier, providerMessageId, state, attemptCount,
          lastStatusCode, lastReason, createdAt, updatedAt, expiresAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        "delivery-1",
        "digest-only",
        "magic-link:verification",
        null,
        "pending",
        1,
        null,
        null,
        now,
        now,
        now + 30 * 24 * 60 * 60_000,
      ).run();

      const event = [{
        event: "delivered",
        sg_event_id: "event-1",
        sg_message_id: "provider-message-1",
        email: "person@example.com",
        unique_args: { norm_delivery_id: "delivery-1" },
      }];
      const config = resolveConfig(test.env);

      await expect(processSendGridDeliveryEvents(test.env, config, event)).resolves.toBe(1);
      await expect(processSendGridDeliveryEvents(test.env, config, event)).resolves.toBe(0);
      await expect(test.db.prepare(
        `SELECT state, providerMessageId FROM email_delivery WHERE id = ?`,
      ).bind("delivery-1").first()).resolves.toEqual({
        state: "delivered",
        providerMessageId: "provider-message-1",
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("falls back to provider message ID when custom_args is missing", async () => {
    const test = await setupIdpEnvironment();
    try {
      const now = Date.now();
      await test.db.prepare(
        `INSERT INTO email_delivery
         (id, emailDigest, verificationIdentifier, providerMessageId, state, attemptCount,
          lastStatusCode, lastReason, createdAt, updatedAt, expiresAt)
         VALUES (?, ?, NULL, ?, 'accepted', 1, 202, NULL, ?, ?, ?)`,
      ).bind(
        "delivery-fallback",
        "digest-only",
        "provider-message-fallback",
        now,
        now,
        now + 30 * 24 * 60 * 60_000,
      ).run();
      const config = resolveConfig(test.env);

      await processSendGridDeliveryEvents(test.env, config, [{
        event: "delivered",
        sg_event_id: "event-fallback",
        sg_message_id: "provider-message-fallback.filter0001@geopod",
        email: "person@example.com",
      }]);

      await expect(test.db.prepare(
        `SELECT state, providerMessageId FROM email_delivery WHERE id = ?`,
      ).bind("delivery-fallback").first()).resolves.toEqual({
        state: "delivered",
        providerMessageId: "provider-message-fallback",
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("records spam reports as a digest-only suppression", async () => {
    const test = await setupIdpEnvironment();
    try {
      const now = Date.now();
      await test.db.prepare(
        `INSERT INTO email_delivery
         (id, emailDigest, verificationIdentifier, providerMessageId, state, attemptCount,
          lastStatusCode, lastReason, createdAt, updatedAt, expiresAt)
         VALUES (?, ?, NULL, NULL, 'delivered', 1, NULL, NULL, ?, ?, ?)`,
      ).bind(
        "delivery-suppression",
        "digest-only",
        now,
        now,
        now + 30 * 24 * 60 * 60_000,
      ).run();
      const config = resolveConfig(test.env);
      await processSendGridDeliveryEvents(test.env, config, [{
        event: "spamreport",
        sg_event_id: "event-spam",
        email: "person@example.com",
        unique_args: { norm_delivery_id: "delivery-suppression" },
      }]);

      await expect(test.db.prepare(
        `SELECT reason FROM email_suppression WHERE emailDigest = ?`,
      ).bind("digest-only").first()).resolves.toEqual({ reason: "spam_report" });
      await expect(test.db.prepare(
        `SELECT COUNT(*) AS count FROM email_suppression`,
      ).first<{ count: number }>()).resolves.toEqual({ count: 1 });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });
});

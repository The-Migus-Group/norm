import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../env.js";
import { seedIdentity, setupIdpEnvironment, teardownIdpEnvironment } from "../test/miniflare.js";
import {
  clearTestMailbox,
  createMagicLinkEmailDelivery,
  enqueueRoutedEmail,
  listTestRoutedMailbox,
  listTestContactMailbox,
  listTestMailbox,
  processContactEmailQueueMessage,
  processMagicLinkEmailQueueMessage,
  processEmailQueueMessage,
  processRoutedEmailQueueMessage,
  type ContactEmailQueueMessage,
  type MagicLinkQueueMessage,
} from "./mailer.js";
import { EmailDeliveryFailed, EmailQueueMessageInvalid } from "./mailer.js";
import { normalizedEmailDigest } from "../rate-limits.js";
import worker from "../worker.js";

describe("magic-link email queue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearTestMailbox();
  });

  it("processes one test-mode delivery and records accepted state", async () => {
    const test = await setupIdpEnvironment();
    try {
      await seedIdentity(test.db);
      const url = "https://auth.customer.example/api/auth/magic-link/verify?token=test-token";
      const deliveryId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        url,
      );
      expect(deliveryId).toBeTypeOf("string");
      if (!deliveryId) throw new Error("Delivery was not created");
      const message: MagicLinkQueueMessage = {
        email: "person@example.com",
        url,
        flow: "signin",
        binding: "A".repeat(43),
        deliveryId,
        tenant: {
          clientId: "test-oidc-client",
          displayName: "Test Tenant",
          emailFromName: "Test Tenant",
        },
      };

      await processMagicLinkEmailQueueMessage(test.env, resolveConfig(test.env), message);

      expect(listTestMailbox()).toHaveLength(1);
      await expect(test.db.prepare(
        `SELECT state, attemptCount FROM email_delivery WHERE id = ?`,
      ).bind(deliveryId).first()).resolves.toEqual({
        state: "accepted",
        attemptCount: 1,
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("processes contact mail separately from magic-link delivery state", async () => {
    const test = await setupIdpEnvironment();
    try {
      const message: ContactEmailQueueMessage = {
        kind: "contact",
        id: "11111111-1111-4111-8111-111111111111",
        tenantName: "Test Tenant",
        subject: "sponsorship",
        subjectLabel: "Sponsorship",
        recipients: ["one@example.com", "two@example.com"],
        name: "Person One",
        email: "person@example.com",
        organization: "Example",
        message: "Please contact me.",
      };

      await processContactEmailQueueMessage(resolveConfig(test.env), message);

      expect(listTestContactMailbox()).toEqual([expect.objectContaining({
        id: message.id,
        recipients: ["one@example.com", "two@example.com"],
        email: "person@example.com",
      })]);
      expect(listTestMailbox()).toHaveLength(0);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("renders and records tracked administrative mail through the shared transport", async () => {
    const test = await setupIdpEnvironment();
    try {
      const deliveryId = "33333333-3333-4333-8333-333333333333";
      const now = Date.now();
      await test.db.prepare(
        `INSERT INTO email_delivery (
           id, emailDigest, verificationIdentifier, providerMessageId, state,
           attemptCount, lastStatusCode, lastReason, createdAt, updatedAt,
           expiresAt, kind, deliveryKey
         ) VALUES (?, ?, NULL, NULL, 'pending', 0, NULL, NULL, ?, ?, ?, ?, ?)`,
      ).bind(
        deliveryId,
        await normalizedEmailDigest("admin@example.com"),
        now,
        now,
        now + 3_600_000,
        "membership_application_pending",
        "application-pending:test:admin",
      ).run();
      await processRoutedEmailQueueMessage(test.env, resolveConfig(test.env), {
        deliveryId,
        recipient: "admin@example.com",
        kind: "membership_application_pending",
        tenant: {
          clientId: "test-oidp-client",
          displayName: "Test Tenant",
          emailFromName: "Test Tenant",
        },
        payload: {
          applicationId: "44444444-4444-4444-8444-444444444444",
          applicantName: "Applicant One",
          applicantEmail: "applicant@example.com",
          submittedAt: "2026-12-10T00:00:00.000Z",
        },
      });

      expect(listTestRoutedMailbox()).toEqual([expect.objectContaining({
        kind: "membership_application_pending",
        recipient: "admin@example.com",
        tenantName: "Test Tenant",
        subject: "Membership application awaiting review: Applicant One",
      })]);
      expect(listTestRoutedMailbox()[0]?.html).toContain("Membership application awaiting review");
      expect(listTestRoutedMailbox()[0]?.text).toContain("Application: 44444444-4444-4444-8444-444444444444");
      await expect(test.db.prepare(
        "SELECT state, attemptCount, kind FROM email_delivery WHERE id = ?",
      ).bind(deliveryId).first()).resolves.toEqual({
        state: "accepted",
        attemptCount: 1,
        kind: "membership_application_pending",
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("renders signed person-action links through the routed email consumer", async () => {
    const test = await setupIdpEnvironment();
    try {
      const deliveryId = "33333333-3333-4333-8333-333333333334";
      const now = Date.now();
      await test.db.prepare(
        `INSERT INTO email_delivery (
           id, emailDigest, verificationIdentifier, providerMessageId, state,
           attemptCount, lastStatusCode, lastReason, createdAt, updatedAt,
           expiresAt, kind, deliveryKey
         ) VALUES (?, ?, NULL, NULL, 'pending', 0, NULL, NULL, ?, ?, ?, ?, ?)`,
      ).bind(
        deliveryId,
        await normalizedEmailDigest("person@example.com"),
        now,
        now,
        now + 3_600_000,
        "person_action",
        "person-action:test",
      ).run();
      await processRoutedEmailQueueMessage(test.env, resolveConfig(test.env), {
        deliveryId,
        recipient: "person@example.com",
        kind: "person_action",
        tenant: {
          clientId: "test-oidp-client",
          displayName: "Test Tenant",
          emailFromName: "Test Tenant",
        },
        payload: {
          purpose: "confirm_relationship",
          relationType: "newsletter_subscriber",
          entityCollection: "newsletters",
          entityId: "weekly",
          url: "https://app.example.com/engagement/confirm#token=test",
        },
      });
      expect(listTestRoutedMailbox()).toEqual([expect.objectContaining({
        kind: "person_action",
        recipient: "person@example.com",
        subject: "Test Tenant: Confirm your newsletter subscription",
        text: expect.stringContaining(
          "https://app.example.com/engagement/confirm#token=test",
        ),
      })]);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("fans routed mail out per recipient and reuses delivery records on retry", async () => {
    const test = await setupIdpEnvironment();
    const queued: unknown[] = [];
    test.env.EMAIL_QUEUE = {
      async send(message: unknown) {
        queued.push(message);
      },
    };
    try {
      const request = {
        id: "88888888-8888-4888-8888-888888888888",
        clientId: "test-oidc-client",
        dedupeKey: "application-pending:fanout",
        kind: "membership_application_pending" as const,
        payload: {
          applicationId: "99999999-9999-4999-8999-999999999999",
          applicantName: "Applicant One",
          applicantEmail: "applicant@example.com",
          submittedAt: "2026-12-10T00:00:00.000Z",
          recipients: ["one@example.com", "two@example.com"],
        },
      };
      const tenant = {
        clientId: "test-oidc-client",
        displayName: "Test Tenant",
        emailFromName: "Test Tenant",
      };
      const first = await enqueueRoutedEmail(test.env, request, tenant);
      const second = await enqueueRoutedEmail(test.env, request, tenant);
      expect(first).toEqual({
        queued: 2,
        pending: 2,
        failed: 0,
        complete: false,
      });
      expect(second).toEqual(first);
      expect(queued).toHaveLength(4);
      await expect(test.db.prepare(
        "SELECT COUNT(*) AS count FROM email_delivery WHERE kind = ?",
      ).bind("membership_application_pending").first()).resolves.toEqual({ count: 2 });

      await processEmailQueueMessage(test.env, resolveConfig(test.env), queued[0]);
      expect(listTestRoutedMailbox()).toHaveLength(1);
      const after = await enqueueRoutedEmail(test.env, request, tenant);
      expect(after).toEqual({
        queued: 1,
        pending: 1,
        failed: 0,
        complete: false,
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("rejects malformed routed queue messages", async () => {
    const test = await setupIdpEnvironment();
    try {
      await expect(processRoutedEmailQueueMessage(
        test.env,
        resolveConfig(test.env),
        { kind: "membership_application_pending" },
      )).rejects.toBeInstanceOf(EmailQueueMessageInvalid);
      await expect(processRoutedEmailQueueMessage(
        test.env,
        resolveConfig(test.env),
        {
          deliveryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          recipient: "admin@example.com",
          kind: "membership_application_pending",
          tenant: {
            clientId: "test-oidp-client",
            displayName: "Test Tenant",
            emailFromName: "Test Tenant",
          },
          payload: {
            applicationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            applicantName: "Applicant",
            applicantEmail: "applicant@example.com",
            submittedAt: "2026-12-10T00:00:00.000Z",
          },
        },
      )).rejects.toBeInstanceOf(EmailQueueMessageInvalid);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("retries transient tracked delivery failures and marks permanent failures", async () => {
    const test = await setupIdpEnvironment({
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "test-sendgrid-key",
    });
    try {
      const createDelivery = async (id: string) => {
        const now = Date.now();
        await test.db.prepare(
          `INSERT INTO email_delivery (
             id, emailDigest, verificationIdentifier, providerMessageId, state,
             attemptCount, lastStatusCode, lastReason, createdAt, updatedAt,
             expiresAt, kind, deliveryKey
           ) VALUES (?, ?, NULL, NULL, 'pending', 0, NULL, NULL, ?, ?, ?, ?, ?)`,
        ).bind(
          id,
          await normalizedEmailDigest("admin@example.com"),
          now,
          now,
          now + 3_600_000,
          "membership_application_pending",
          `application-pending:${id}`,
        ).run();
        return {
          deliveryId: id,
          recipient: "admin@example.com",
          kind: "membership_application_pending" as const,
          tenant: {
            clientId: "test-oidc-client",
            displayName: "Test Tenant",
            emailFromName: "Test Tenant",
          },
          payload: {
            applicationId: id,
            applicantName: "Applicant One",
            applicantEmail: "applicant@example.com",
            submittedAt: "2026-12-10T00:00:00.000Z",
          },
        };
      };

      const transientId = "55555555-5555-4555-8555-555555555555";
      const transient = await createDelivery(transientId);
      const fetchMock = vi.spyOn(globalThis, "fetch");
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(processRoutedEmailQueueMessage(
        test.env,
        resolveConfig(test.env),
        transient,
      )).rejects.toBeInstanceOf(EmailDeliveryFailed);
      await expect(test.db.prepare(
        "SELECT state, attemptCount FROM email_delivery WHERE id = ?",
      ).bind(transientId).first()).resolves.toEqual({
        state: "sending",
        attemptCount: 1,
      });

      await test.db.prepare(
        "UPDATE email_delivery SET updatedAt = ? WHERE id = ?",
      ).bind(Date.now() - 60_001, transientId).run();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));
      await processRoutedEmailQueueMessage(test.env, resolveConfig(test.env), transient);
      await expect(test.db.prepare(
        "SELECT state, attemptCount, lastStatusCode FROM email_delivery WHERE id = ?",
      ).bind(transientId).first()).resolves.toEqual({
        state: "accepted",
        attemptCount: 2,
        lastStatusCode: 202,
      });

      const permanentId = "66666666-6666-4666-8666-666666666666";
      const permanent = await createDelivery(permanentId);
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }));
      await processRoutedEmailQueueMessage(test.env, resolveConfig(test.env), permanent);
      await expect(test.db.prepare(
        "SELECT state, lastStatusCode, lastReason FROM email_delivery WHERE id = ?",
      ).bind(permanentId).first()).resolves.toEqual({
        state: "failed",
        lastStatusCode: 400,
        lastReason: "provider_http_error",
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("sends contact mail through SendGrid with retry behavior", async () => {
    const test = await setupIdpEnvironment({
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "test-sendgrid-key",
    });
    try {
      const message: ContactEmailQueueMessage = {
        kind: "contact",
        id: "22222222-2222-4222-8222-222222222222",
        tenantName: "Test Tenant",
        subject: "partner-events",
        subjectLabel: "Partner events",
        recipients: ["events@example.com"],
        name: "Person One",
        email: "person@example.com",
        message: "Partner event request",
      };
      const fetchMock = vi.spyOn(globalThis, "fetch");
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));
      const ack = vi.fn();
      const retry = vi.fn();
      await worker.queue?.({
        messages: [{ body: message, ack, retry }],
      } as unknown as MessageBatch<unknown>, test.env, {} as ExecutionContext);
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      const payload = JSON.parse(
        String(fetchMock.mock.calls[0]?.[1]?.body),
      ) as Record<string, unknown>;
      expect(payload).toMatchObject({
        personalizations: [{ to: [{ email: "events@example.com" }] }],
        from: { email: "no-reply@customer.example", name: "Test Tenant" },
        reply_to: { email: "person@example.com", name: "Person One" },
        mail_settings: {
          bypass_list_management: { enable: true },
        },
        tracking_settings: {
          click_tracking: { enable: false, enable_text: false },
          open_tracking: { enable: false },
          subscription_tracking: { enable: false },
        },
        custom_args: { norm_contact_id: message.id },
      });
      expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      const retryAck = vi.fn();
      const retryAgain = vi.fn();
      await worker.queue?.({
        messages: [{ body: message, ack: retryAck, retry: retryAgain }],
      } as unknown as MessageBatch<unknown>, test.env, {} as ExecutionContext);
      expect(retryAck).not.toHaveBeenCalled();
      expect(retryAgain).toHaveBeenCalledWith({ delaySeconds: 30 });

      fetchMock.mockRejectedValueOnce(new TypeError("network unavailable"));
      const networkAck = vi.fn();
      const networkRetry = vi.fn();
      await worker.queue?.({
        messages: [{ body: message, ack: networkAck, retry: networkRetry }],
      } as unknown as MessageBatch<unknown>, test.env, {} as ExecutionContext);
      expect(networkAck).not.toHaveBeenCalled();
      expect(networkRetry).toHaveBeenCalledWith({ delaySeconds: 30 });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("acks 202 sends and retries 503 sends through the real Queue batch handler", async () => {
    const test = await setupIdpEnvironment({
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "test-sendgrid-key",
    });
    try {
      await seedIdentity(test.db);
      const fetchMock = vi.spyOn(globalThis, "fetch");
      const baseUrl = "https://auth.customer.example/api/auth/magic-link/verify";
      const tenant = {
        clientId: "test-oidc-client",
        displayName: "Test Tenant",
        emailFromName: "Test Tenant",
      };

      const acceptedId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        `${baseUrl}?token=accepted-token`,
      );
      if (!acceptedId) throw new Error("Accepted delivery was not created");
      const acceptedAck = vi.fn();
      const acceptedRetry = vi.fn();
      fetchMock.mockResolvedValueOnce(new Response(null, {
        status: 202,
        headers: { "X-Message-Id": "provider-message-accepted" },
      }));
      await worker.queue?.({
        messages: [{
          body: {
            email: "person@example.com",
            url: `${baseUrl}?token=accepted-token`,
            flow: "signin",
            binding: "A".repeat(43),
            deliveryId: acceptedId,
            tenant,
          },
          ack: acceptedAck,
          retry: acceptedRetry,
        }],
      } as unknown as MessageBatch<unknown>, test.env, {} as ExecutionContext);
      expect(acceptedAck).toHaveBeenCalledOnce();
      expect(acceptedRetry).not.toHaveBeenCalled();
      await expect(test.db.prepare(
        `SELECT state, providerMessageId FROM email_delivery WHERE id = ?`,
      ).bind(acceptedId).first()).resolves.toEqual({
        state: "accepted",
        providerMessageId: "provider-message-accepted",
      });

      const retryId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        `${baseUrl}?token=retry-token`,
      );
      if (!retryId) throw new Error("Retry delivery was not created");
      const retryAck = vi.fn();
      const retryRetry = vi.fn();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await worker.queue?.({
        messages: [{
          body: {
            email: "person@example.com",
            url: `${baseUrl}?token=retry-token`,
            flow: "signin",
            binding: "A".repeat(43),
            deliveryId: retryId,
            tenant,
          },
          ack: retryAck,
          retry: retryRetry,
        }],
      } as unknown as MessageBatch<unknown>, test.env, {} as ExecutionContext);
      expect(retryAck).not.toHaveBeenCalled();
      expect(retryRetry).toHaveBeenCalledWith({ delaySeconds: 30 });

      const terminalId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        `${baseUrl}?token=terminal-token`,
      );
      if (!terminalId) throw new Error("Terminal delivery was not created");
      const terminalAck = vi.fn();
      const terminalRetry = vi.fn();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }));
      await worker.queue?.({
        messages: [{
          body: {
            email: "person@example.com",
            url: `${baseUrl}?token=terminal-token`,
            flow: "signin",
            binding: "A".repeat(43),
            deliveryId: terminalId,
            tenant,
          },
          ack: terminalAck,
          retry: terminalRetry,
        }],
      } as unknown as MessageBatch<unknown>, test.env, {} as ExecutionContext);
      expect(terminalAck).toHaveBeenCalledOnce();
      expect(terminalRetry).not.toHaveBeenCalled();
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("marks non-retryable provider HTTP failures and retries 5xx failures", async () => {
    const test = await setupIdpEnvironment({
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "test-sendgrid-key",
    });
    try {
      await seedIdentity(test.db);
      const url = "https://auth.customer.example/api/auth/magic-link/verify?token=test-token";
      const deliveryId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        url,
      );
      expect(deliveryId).toBeTypeOf("string");
      if (!deliveryId) throw new Error("Delivery was not created");
      const message: MagicLinkQueueMessage = {
        email: "person@example.com",
        url,
        flow: "signin",
        binding: "A".repeat(43),
        deliveryId,
        tenant: {
          clientId: "test-oidc-client",
          displayName: "Test Tenant",
          emailFromName: "Test Tenant",
        },
      };
      const fetchMock = vi.spyOn(globalThis, "fetch");

      fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }));
      await processMagicLinkEmailQueueMessage(test.env, resolveConfig(test.env), message);
      await expect(test.db.prepare(
        `SELECT state, lastStatusCode FROM email_delivery WHERE id = ?`,
      ).bind(deliveryId).first()).resolves.toEqual({
        state: "failed",
        lastStatusCode: 400,
      });

      await test.db.prepare(
        `UPDATE email_delivery SET state = 'pending', attemptCount = 0 WHERE id = ?`,
      ).bind(deliveryId).run();
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(processMagicLinkEmailQueueMessage(
        test.env,
        resolveConfig(test.env),
        message,
      )).rejects.toBeInstanceOf(EmailDeliveryFailed);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("does not create a delivery or queue a suppressed email", async () => {
    const test = await setupIdpEnvironment();
    try {
      await seedIdentity(test.db);
      await test.db.prepare(
        `INSERT INTO email_suppression
         (emailDigest, reason, suppressedAt, updatedAt)
         VALUES (?, 'spam_report', ?, ?)`,
      ).bind(
        await normalizedEmailDigest("person@example.com"),
        Date.now(),
        Date.now(),
      ).run();
      const deliveryId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        "https://auth.customer.example/api/auth/magic-link/verify?token=suppressed-token",
      );
      expect(deliveryId).toBeUndefined();
      expect(listTestMailbox()).toHaveLength(0);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("supersedes an older unconsumed link when a newer link is accepted", async () => {
    const test = await setupIdpEnvironment();
    try {
      await seedIdentity(test.db);
      const firstUrl = "https://auth.customer.example/api/auth/magic-link/verify?token=first-token";
      const secondUrl = "https://auth.customer.example/api/auth/magic-link/verify?token=second-token";
      const firstId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        firstUrl,
      );
      const secondId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        secondUrl,
      );
      expect(firstId).toBeTypeOf("string");
      expect(secondId).toBeTypeOf("string");
      if (!firstId || !secondId) throw new Error("Deliveries were not created");

      await test.db.prepare(
        `UPDATE email_delivery SET createdAt = createdAt + 1 WHERE id = ?`,
      ).bind(secondId).run();

      const firstMessage: MagicLinkQueueMessage = {
        email: "person@example.com",
        url: firstUrl,
        flow: "signin",
        binding: "A".repeat(43),
        deliveryId: firstId,
        tenant: {
          clientId: "test-oidc-client",
          displayName: "Test Tenant",
          emailFromName: "Test Tenant",
        },
      };
      const secondMessage: MagicLinkQueueMessage = {
        ...firstMessage,
        url: secondUrl,
        deliveryId: secondId,
      };

      await processMagicLinkEmailQueueMessage(test.env, resolveConfig(test.env), secondMessage);
      await expect(test.db.prepare(
        `SELECT state FROM email_delivery WHERE id = ?`,
      ).bind(firstId).first()).resolves.toEqual({ state: "superseded" });

      await processMagicLinkEmailQueueMessage(test.env, resolveConfig(test.env), firstMessage);
      expect(listTestMailbox()).toHaveLength(1);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("does not let contact or administrative mail supersede a magic link", async () => {
    const test = await setupIdpEnvironment();
    try {
      await seedIdentity(test.db);
      const url = "https://auth.customer.example/api/auth/magic-link/verify?token=only-link";
      const deliveryId = await createMagicLinkEmailDelivery(
        test.env,
        "person@example.com",
        url,
      );
      if (!deliveryId) throw new Error("Delivery was not created");
      const now = Date.now();
      const otherId = "77777777-7777-4777-8777-777777777777";
      await test.db.prepare(
        `INSERT INTO email_delivery (
           id, emailDigest, verificationIdentifier, providerMessageId, state,
           attemptCount, lastStatusCode, lastReason, createdAt, updatedAt,
           expiresAt, kind, deliveryKey
         ) VALUES (?, ?, NULL, NULL, 'accepted', 1, 202, NULL, ?, ?, ?, 'contact', ?)`,
      ).bind(
        otherId,
        await normalizedEmailDigest("person@example.com"),
        now + 1,
        now + 1,
        now + 3_600_000,
        `contact:${otherId}`,
      ).run();
      await processMagicLinkEmailQueueMessage(test.env, resolveConfig(test.env), {
        email: "person@example.com",
        url,
        flow: "signin",
        binding: "A".repeat(43),
        deliveryId,
        tenant: {
          clientId: "test-oidp-client",
          displayName: "Test Tenant",
          emailFromName: "Test Tenant",
        },
      });
      expect(listTestMailbox()).toHaveLength(1);
      await expect(test.db.prepare(
        "SELECT state FROM email_delivery WHERE id = ?",
      ).bind(otherId).first()).resolves.toEqual({ state: "accepted" });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });
});

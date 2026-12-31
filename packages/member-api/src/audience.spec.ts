import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationError } from "./auth.js";
import { TurnstileRejected } from "./contact.js";
import type { PersonEmailDispatchMessage } from "./audience.js";
import {
  mergePeople,
  PersonMergeConflictError,
  PersonNotFoundError,
  readCanonicalPerson,
} from "./people.js";
import { createApp } from "./worker.js";

function sqliteDatabase(): D1Database {
  const database = new DatabaseSync(":memory:");
  const migrations = resolve(import.meta.dirname, "../migrations");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(resolve(migrations, file), "utf8"));
  }
  const wrap = (sql: string) => {
    let parameters: SQLInputValue[] = [];
    const statement = {
      bind(...values: SQLInputValue[]) {
        parameters = values;
        return statement;
      },
      async first<T>() {
        return (database.prepare(sql).get(...parameters) as T | undefined) ?? null;
      },
      async all<T>() {
        return { results: database.prepare(sql).all(...parameters) as T[] } as D1Result<T>;
      },
      async run() {
        const changes = Number(database.prepare(sql).run(...parameters).changes);
        return { success: true, results: [], meta: { changes } } as unknown as D1Result;
      },
    };
    return statement;
  };
  return {
    prepare: (sql: string) => wrap(sql),
    async batch<T>(statements: D1PreparedStatement[]) {
      database.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const statement of statements) {
          results.push(
            await (statement as unknown as { run(): Promise<D1Result<T>> }).run(),
          );
        }
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

const issuer = "https://idp.example.com";
const origin = "http://localhost:8787";

function environment(database: D1Database) {
  return {
    APP_DB: database,
    BUILD_VERSION: "test",
    ENVIRONMENT: "development",
    IDP_ISSUER: issuer,
    IDP_CLIENT_ID: "test-client",
    TENANT_ID: "example",
    TENANT_NAME: "Example",
    ENTITY_COLLECTIONS_JSON: JSON.stringify({
      newsletters: { publicRead: false, publicFields: [] },
      events: { publicRead: true, publicFields: [] },
      campaigns: { publicRead: false, publicFields: [] },
    }),
    MEMBER_API_ORIGIN: origin,
    PUBLIC_APP_ORIGIN: "http://localhost:5173",
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
    ALLOWED_ORIGINS: "http://localhost:5173",
    PERSON_ACTION_SECRET: "person-action-secret-person-action-secret",
    TURNSTILE_SECRET: "test-turnstile-secret",
    AUDIENCE_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    MEMBER_API_IP_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    MEMBER_API_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    CONTACT_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
  } as unknown as Env;
}

async function publishEntity(
  database: D1Database,
  collection: string,
  id: string,
): Promise<void> {
  await database.prepare(
    `INSERT INTO norm_entity (
       id, issuer, tenantId, collection, status, dataJson, createdAt,
       updatedAt, createdBy
     ) VALUES (?, ?, 'example', ?, 'published', '{}', ?, ?, 'test')`,
  ).bind(
    id,
    issuer,
    collection,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  ).run();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("person-centered audience lifecycle", () => {
  it("rejects an oversized audience body before verification", async () => {
    const database = sqliteDatabase();
    const verify = vi.fn(async () => undefined);
    const app = createApp({ verifyAudienceTurnstile: verify });
    const response = await app.request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "20000",
        },
        body: "x".repeat(20_000),
      },
      environment(database),
    );

    expect(response.status).toBe(413);
    expect(verify).not.toHaveBeenCalled();
  });

  it("rejects an unreadable audience body as an invalid request", async () => {
    const database = sqliteDatabase();
    const verify = vi.fn(async () => undefined);
    const app = createApp({ verifyAudienceTurnstile: verify });
    const request = new Request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("stream failure"));
          },
        }),
        ...({ duplex: "half" } as RequestInit),
      },
    );
    const response = await app.request(
      request,
      undefined,
      environment(database),
    );

    expect(response.status).toBe(400);
    expect(verify).not.toHaveBeenCalled();
  });

  it("confirms a newsletter relation without creating an identity or membership", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    const dispatched: PersonEmailDispatchMessage[] = [];
    const app = createApp({
      verifyAudienceTurnstile: vi.fn(async () => undefined),
      dispatchPersonEmail: vi.fn(async (_env, message) => {
        dispatched.push(message);
        return {};
      }),
    });

    const subscribed = await app.request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.1",
        },
        body: JSON.stringify({
          email: " Person@Example.com ",
          displayName: "Person One",
          listId: "weekly",
          consent: true,
          turnstileToken: "turnstile",
        }),
      },
      environment(database),
    );
    expect(subscribed.status).toBe(202);
    await expect(database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).resolves.toEqual({ status: "pending" });
    await expect(database.prepare(
      "SELECT email, status FROM person_email",
    ).first()).resolves.toEqual({
      email: "person@example.com",
      status: "unverified",
    });
    await expect(database.prepare(
      "SELECT COUNT(*) AS count FROM membership",
    ).first()).resolves.toEqual({ count: 0 });
    expect(dispatched).toHaveLength(1);

    const token = new URL(dispatched[0]!.payload.url)
      .hash.slice(1)
      .split("=")[1]!;
    const confirmed = await app.request(
      `${origin}/v1/engagement/actions/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
      environment(database),
    );
    expect(confirmed.status).toBe(200);
    await expect(confirmed.json()).resolves.toMatchObject({
      status: "confirmed",
    });
    await expect(database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).resolves.toEqual({ status: "active" });
    await expect(database.prepare(
      "SELECT status, verifiedAt FROM person_email",
    ).first()).resolves.toMatchObject({ status: "verified" });
    const replay = await app.request(
      `${origin}/v1/engagement/actions/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
      environment(database),
    );
    expect(replay.status).toBe(400);

    const unsubscribe = await app.request(
      `${origin}/v1/newsletter/subscriptions/unsubscribe`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "person@example.com",
          listId: "weekly",
          turnstileToken: "turnstile",
        }),
      },
      environment(database),
    );
    expect(unsubscribe.status).toBe(202);
    expect(dispatched).toHaveLength(2);
    const unsubscribeToken = new URL(dispatched[1]!.payload.url)
      .hash.slice(1)
      .split("=")[1]!;
    const cancelled = await app.request(
      `${origin}/v1/engagement/actions/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: unsubscribeToken }),
      },
      environment(database),
    );
    expect(cancelled.status).toBe(200);
    await expect(database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).resolves.toEqual({ status: "unsubscribed" });
  });

  it("keeps authenticated newsletter operations independent of membership state", async () => {
    for (const membershipStatus of [
      "pending_applicant",
      "active",
      "expired",
    ] as const) {
      const database = sqliteDatabase();
      await publishEntity(database, "newsletters", "weekly");
      const subject = `${membershipStatus}-subject`;
      const email = `${membershipStatus}@example.com`;
      const now = "2026-01-01T00:00:00.000Z";
      if (membershipStatus === "pending_applicant") {
        await database.prepare(
          `INSERT INTO membership_application (
             id, issuer, subject, identityEmail, payloadJson, status,
             createdAt, updatedAt
           ) VALUES (?, ?, ?, ?, '{}', 'pending', ?, ?)`,
        ).bind(
          "pending-application",
          issuer,
          subject,
          email,
          now,
          now,
        ).run();
      } else {
        await database.prepare(
          `INSERT INTO membership (
             id, issuer, subject, identityEmail, status, rolesJson,
             createdAt, updatedAt
           ) VALUES (?, ?, ?, ?, ?, '["member"]', ?, ?)`,
        ).bind(
          `${membershipStatus}-membership`,
          issuer,
          subject,
          email,
          membershipStatus,
          now,
          now,
        ).run();
        await database.prepare(
          `INSERT INTO member_profile (
             issuer, subject, affiliationsJson, jobBoardEmail,
             globalPrivacyControl, doNotSellOrShare, marketingConsent,
             createdAt, updatedAt
           ) VALUES (?, ?, '[]', 0, 1, 1, 0, ?, ?)`,
        ).bind(issuer, subject, now, now).run();
      }
      const dispatched: PersonEmailDispatchMessage[] = [];
      const app = createApp({
        verifier: async () => ({ sub: subject, email }),
        dispatchPersonEmail: async (_env, message) => {
          dispatched.push(message);
          return {};
        },
      });
      const initial = await app.request(
        `${origin}/v1/newsletter/subscriptions/me/weekly`,
        { headers: { Authorization: "Bearer test" } },
        environment(database),
      );
      expect(initial.status, membershipStatus).toBe(200);
      await expect(initial.json()).resolves.toMatchObject({
        listId: "weekly",
        status: "none",
        relationshipId: null,
      });

      const requested = () => app.request(
        `${origin}/v1/newsletter/subscriptions/me/weekly`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            consentText: "Send this list",
            attributes: { placement: "settings" },
          }),
        },
        environment(database),
      );
      expect((await requested()).status, membershipStatus).toBe(202);
      expect((await requested()).status, membershipStatus).toBe(202);
      expect(await database.prepare(
        "SELECT status, COUNT(*) AS count FROM person_relationship",
      ).first()).toEqual({ status: "pending", count: 1 });
      expect(await database.prepare(
        "SELECT COUNT(*) AS count FROM person_action",
      ).first()).toEqual({ count: 1 });
      expect(dispatched).toHaveLength(1);
      expect(await database.prepare(
        "SELECT action, targetSubject FROM admin_audit",
      ).first()).toEqual({
        action: "newsletter_subscription_requested",
        targetSubject: subject,
      });
    }
  });

  it("rejects anonymous access to identity newsletter operations", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    const app = createApp({
      verifier: async (authorization) => {
        if (!authorization) throw new AuthenticationError();
        return {
          sub: "identity-1",
          email: "person@example.com",
        };
      },
    });
    const read = await app.request(
      `${origin}/v1/newsletter/subscriptions/me/weekly`,
      undefined,
      environment(database),
    );
    const request = await app.request(
      `${origin}/v1/newsletter/subscriptions/me/weekly`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      environment(database),
    );

    expect(read.status).toBe(401);
    expect(request.status).toBe(401);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person",
    ).first()).toEqual({ count: 0 });
  });

  it("resends idempotently and invalidates confirmation after withdrawal", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    const subject = "member";
    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, status, rolesJson,
         createdAt, updatedAt
       ) VALUES ('membership-1', ?, ?, 'member@example.com', 'active',
         '["member"]', ?, ?)`,
    ).bind(issuer, subject, now, now).run();
    const dispatched: PersonEmailDispatchMessage[] = [];
    const app = createApp({
      verifier: async () => ({ sub: subject, email: "member@example.com" }),
      dispatchPersonEmail: async (_env, message) => {
        dispatched.push(message);
        return {};
      },
    });
    const requested = await app.request(
      `${origin}/v1/newsletter/subscriptions/me/weekly`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      environment(database),
    );
    expect(requested.status).toBe(202);
    await database.prepare(
      "UPDATE person_action SET createdAt = ?",
    ).bind("2020-01-01T00:00:00.000Z").run();

    const resend = () => app.request(
      `${origin}/v1/newsletter/subscriptions/me/weekly/confirmation`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      environment(database),
    );
    expect((await resend()).status).toBe(202);
    expect((await resend()).status).toBe(202);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action",
    ).first()).toEqual({ count: 2 });
    expect(dispatched).toHaveLength(2);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action WHERE cancelledAt IS NOT NULL",
    ).first()).toEqual({ count: 1 });

    const token = new URL(dispatched[1]!.payload.url)
      .hash.slice(1)
      .split("=")[1]!;
    await database.prepare(
      "UPDATE person_action SET createdAt = ? WHERE cancelledAt IS NULL",
    ).bind("2020-01-01T00:00:00.000Z").run();
    const withdrawalRequest = app.request(
      `${origin}/v1/newsletter/subscriptions/me/weekly`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer test" },
      },
      environment(database),
    );
    const confirmationRequest = () => app.request(
      `${origin}/v1/engagement/actions/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
      environment(database),
    );
    const resendRequest = app.request(
      `${origin}/v1/newsletter/subscriptions/me/weekly/confirmation`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      environment(database),
    );
    const [withdrawn, firstConfirmation, secondConfirmation, racedResend] =
      await Promise.all([
      withdrawalRequest,
      confirmationRequest(),
      confirmationRequest(),
      resendRequest,
    ]);
    expect(withdrawn.status).toBe(200);
    await expect(withdrawn.json()).resolves.toMatchObject({
      status: "unsubscribed",
    });
    expect([200, 400]).toContain(firstConfirmation.status);
    expect([200, 400]).toContain(secondConfirmation.status);
    expect([200, 202, 409]).toContain(racedResend.status);
    const latestToken = new URL(dispatched.at(-1)!.payload.url)
      .hash.slice(1)
      .split("=")[1]!;
    const replay = await app.request(
      `${origin}/v1/engagement/actions/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: latestToken }),
      },
      environment(database),
    );
    expect(replay.status).toBe(400);
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "unsubscribed" });
    expect(await database.prepare(
      "SELECT action FROM admin_audit ORDER BY createdAt, action",
    ).all<{ action: string }>()).toEqual(expect.objectContaining({
      results: expect.arrayContaining([
        { action: "newsletter_subscription_requested" },
        { action: "newsletter_confirmation_resent" },
        { action: "newsletter_subscription_withdrawn" },
      ]),
    }));
  });

  it("creates pending application newsletter consent without approval activation", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const applicant = {
      sub: "applicant",
      email: "applicant@example.com",
      name: "Applicant One",
    };
    const dispatched: PersonEmailDispatchMessage[] = [];
    const applicantApp = createApp({
      verifier: async () => applicant,
      dispatchEmail: async () => undefined,
      dispatchPersonEmail: async (_env, message) => {
        dispatched.push(message);
        return {};
      },
    });
    const applicationEnv = {
      ...environment(database),
      INTERNAL_IDENTITY_SECRET: "internal-identity-secret-internal-identity-secret",
    } as unknown as Env;
    const legacy = await applicantApp.request(
      `${origin}/v1/membership/applications`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: "Applicant",
          lastName: "One",
          email: applicant.email,
          country: "Canada",
          jobBoardEmail: false,
          newsletter: true,
          directoryListing: false,
          termsAccepted: true,
          privacyAccepted: true,
        }),
      },
      applicationEnv,
    );
    expect(legacy.status).toBe(400);
    const submitted = await applicantApp.request(
      `${origin}/v1/membership/applications`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: "Applicant",
          lastName: "One",
          email: applicant.email,
          country: "Canada",
          jobBoardEmail: false,
          newsletterRequested: true,
          directoryListing: false,
          termsAccepted: true,
          privacyAccepted: true,
        }),
      },
      applicationEnv,
    );
    expect(submitted.status).toBe(202);
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "pending" });
    expect(dispatched).toHaveLength(1);

    const admin = "tenant-admin";
    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, status, rolesJson,
         createdAt, updatedAt
       ) VALUES ('admin-membership', ?, ?, 'admin@example.com', 'active',
         '["member","tenant_admin"]', ?, ?)`,
    ).bind(issuer, admin, now, now).run();
    const adminApp = createApp({
      verifier: async () => ({ sub: admin, email: "admin@example.com" }),
      dispatchEmail: async () => undefined,
    });
    const application = await database.prepare(
      "SELECT id FROM membership_application",
    ).first<{ id: string }>();
    const approved = await adminApp.request(
      `${origin}/v1/admin/applications/${application!.id}`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "approved" }),
      },
      applicationEnv,
    );
    expect(approved.status).toBe(200);
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "pending" });
    expect(await database.prepare(
      "SELECT newsletter FROM member_profile WHERE subject = ?",
    ).bind(applicant.sub).first()).toEqual({ newsletter: 0 });

    const token = new URL(dispatched[0]!.payload.url)
      .hash.slice(1)
      .split("=")[1]!;
    const confirmed = await applicantApp.request(
      `${origin}/v1/engagement/actions/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
      applicationEnv,
    );
    expect(confirmed.status).toBe(200);
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "active" });
    expect(await database.prepare(
      "SELECT newsletter FROM member_profile WHERE subject = ?",
    ).bind(applicant.sub).first()).toEqual({ newsletter: 1 });
  });

  it("upgrades an attendee contact into an identity while preserving registration", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "events", "annual-meeting");
    const app = createApp({
      verifyAudienceTurnstile: vi.fn(async () => undefined),
      dispatchPersonEmail: vi.fn(async () => ({})),
      verifier: async () => ({
        sub: "identity-1",
        email: "attendee@example.com",
        name: "Attendee One",
      }),
    });
    const registered = await app.request(
      `${origin}/v1/events/annual-meeting/registrations`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "attendee@example.com",
          displayName: "Attendee One",
          attendeeCount: 2,
          turnstileToken: "turnstile",
        }),
      },
      environment(database),
    );
    expect(registered.status).toBe(202);

    const identityView = await app.request(
      `${origin}/v1/people/me`,
      undefined,
      environment(database),
    );
    expect(identityView.status).toBe(200);
    await expect(identityView.json()).resolves.toMatchObject({
      displayName: "Attendee One",
      emails: [{ email: "attendee@example.com", status: "verified" }],
      relationships: [{
        relationType: "event_attendee",
        entity: { collection: "events", id: "annual-meeting" },
        status: "registered",
        attributes: { attendeeCount: 2 },
      }],
      memberships: [],
    });

    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, identityDisplayName, status,
         rolesJson, createdAt, updatedAt
       ) VALUES ('membership-1', ?, 'identity-1', 'attendee@example.com',
         'Attendee One', 'active', '["member"]', ?, ?)`,
    ).bind(issuer, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")
      .run();
    await database.prepare(
      `UPDATE membership SET status = 'expired'
       WHERE issuer = ? AND subject = 'identity-1'`,
    ).bind(issuer).run();
    const afterMembership = await app.request(
      `${origin}/v1/people/me`,
      undefined,
      environment(database),
    );
    await expect(afterMembership.json()).resolves.toMatchObject({
      memberships: [{ status: "expired" }],
      relationships: [{ status: "registered" }],
    });
  });

  it("requires fresh email proof for each public consent request", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('verified-person', ?, 'example', 'Verified', 'active', '{}',
         'test', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, verifiedAt, source,
         createdAt, updatedAt
       ) VALUES ('verified-email', ?, 'verified-person',
         'verified@example.com', 'legacy:verified', 'verified', ?, 'test', ?, ?)`,
    ).bind(issuer, now, now, now).run();
    const dispatch = vi.fn(async () => ({}));
    const app = createApp({
      verifyAudienceTurnstile: vi.fn(async () => undefined),
      dispatchPersonEmail: dispatch,
    });
    const response = await app.request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "verified@example.com",
          listId: "weekly",
          consent: true,
          turnstileToken: "turnstile",
        }),
      },
      environment(database),
    );
    expect(response.status).toBe(202);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "pending" });
  });

  it("preserves relations when duplicate verified contacts merge", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    await publishEntity(database, "campaigns", "spring-fund");
    const app = createApp({
      verifyAudienceTurnstile: vi.fn(async () => undefined),
      dispatchPersonEmail: vi.fn(async () => ({})),
      verifier: async () => ({
        sub: "identity-1",
        email: "donor@example.com",
        name: "Donor One",
      }),
    });
    await app.request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "donor@example.com",
          listId: "weekly",
          consent: true,
          turnstileToken: "turnstile",
        }),
      },
      environment(database),
    );
    const initialPerson = await database.prepare(
      "SELECT personId FROM person_email LIMIT 1",
    ).first<{ personId: string }>();
    expect(initialPerson).not.toBeNull();

    await app.request(
      `${origin}/v1/people/me`,
      undefined,
      environment(database),
    );
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       )
       SELECT 'donor-relation', ?, personId, 'donor', 'campaigns',
         'spring-fund', 'active', '{}', 'test', ?, ?
       FROM person_identifier WHERE issuer = ? AND namespace = 'idp'`,
    ).bind(
      issuer,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      issuer,
    ).run();

    const response = await app.request(
      `${origin}/v1/people/me`,
      undefined,
      environment(database),
    );
    await expect(response.json()).resolves.toMatchObject({
      relationships: expect.arrayContaining([
        expect.objectContaining({
          relationType: "newsletter_subscriber",
          status: "pending",
        }),
        expect.objectContaining({
          relationType: "donor",
          status: "active",
        }),
      ]),
    });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person WHERE status != 'merged'",
    ).first()).toEqual({ count: 1 });
  });

  it("repairs communication projections after merging people", async () => {
    const database = sqliteDatabase();
    const now = "2026-01-01T00:00:00.000Z";
    for (const [personId, subject] of [
      ["source-person", "source-subject"],
      ["target-person", "target-subject"],
    ] as const) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, 'example', ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(personId, issuer, personId, now, now).run();
      await database.prepare(
        `INSERT INTO person_identifier (
           id, issuer, personId, namespace, externalId, status, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, 'idp', ?, 'active', 'test', ?, ?)`,
      ).bind(
        `${personId}-identity`,
        issuer,
        personId,
        subject,
        now,
        now,
      ).run();
      await database.prepare(
        `INSERT INTO member_profile (
           issuer, subject, affiliationsJson, jobBoardEmail, newsletter,
           createdAt, updatedAt
         ) VALUES (?, ?, '[]', 0, 0, ?, ?)`,
      ).bind(issuer, subject, now, now).run();
    }
    for (const [relationId, relationType, entityId] of [
      ["source-newsletter", "newsletter_subscriber", "weekly"],
      ["source-jobs", "jobs_email_subscriber", "jobs"],
    ] as const) {
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, createdAt, updatedAt
         ) VALUES (?, ?, 'source-person', ?, 'communications', ?, 'active',
           '{}', 'test', ?, ?)`,
      ).bind(
        relationId,
        issuer,
        relationType,
        entityId,
        now,
        now,
      ).run();
    }

    await mergePeople(database, issuer, "source-person", "target-person", {
      reason: "duplicate",
    });

    expect(await database.prepare(
      `SELECT jobBoardEmail, newsletter
       FROM member_profile
       WHERE issuer = ? AND subject = 'target-subject'`,
    ).bind(issuer).first()).toEqual({
      jobBoardEmail: 1,
      newsletter: 1,
    });

    await database.prepare(
      `UPDATE member_profile
       SET jobBoardEmail = 0, newsletter = 0
       WHERE issuer = ? AND subject = 'target-subject'`,
    ).bind(issuer).run();
    await mergePeople(database, issuer, "source-person", "target-person", {
      reason: "duplicate_retry",
    });
    expect(await database.prepare(
      `SELECT jobBoardEmail, newsletter
       FROM member_profile
       WHERE issuer = ? AND subject = 'target-subject'`,
    ).bind(issuer).first()).toEqual({
      jobBoardEmail: 1,
      newsletter: 1,
    });
  });

  it("rejects cross-tenant person merges and canonical tenant mismatches", async () => {
    const database = sqliteDatabase();
    const now = "2026-01-01T00:00:00.000Z";
    for (const [personId, tenantId] of [
      ["source-person", "tenant-a"],
      ["target-person", "tenant-b"],
    ] as const) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(personId, issuer, tenantId, personId, now, now).run();
    }

    await expect(mergePeople(
      database,
      issuer,
      "source-person",
      "target-person",
      { reason: "duplicate", tenantId: "tenant-a" },
    )).rejects.toBeInstanceOf(PersonMergeConflictError);
    await expect(readCanonicalPerson(
      database,
      issuer,
      "source-person",
      "tenant-b",
    )).rejects.toBeInstanceOf(PersonNotFoundError);
    await expect(mergePeople(
      database,
      issuer,
      "target-person",
      "target-person",
      { reason: "duplicate", tenantId: "tenant-a" },
    )).rejects.toBeInstanceOf(PersonNotFoundError);
  });

  it("fails closed for missing rate-limit configuration and rejected Turnstile", async () => {
    const database = sqliteDatabase();
    await publishEntity(database, "newsletters", "weekly");
    const body = JSON.stringify({
      email: "person@example.com",
      listId: "weekly",
      consent: true,
      turnstileToken: "turnstile",
    });
    const missingRateLimit = createApp({
      verifyAudienceTurnstile: vi.fn(async () => undefined),
    });
    const unavailable = await missingRateLimit.request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      {
        ...environment(database),
        AUDIENCE_RATE_LIMIT: undefined,
      } as unknown as Env,
    );
    expect(unavailable.status).toBe(503);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person",
    ).first()).toEqual({ count: 0 });

    const rejectedTurnstile = createApp({
      verifyAudienceTurnstile: vi.fn(async () => {
        throw new TurnstileRejected();
      }),
    });
    const forbidden = await rejectedTurnstile.request(
      `${origin}/v1/newsletter/subscriptions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      environment(database),
    );
    expect(forbidden.status).toBe(403);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person",
    ).first()).toEqual({ count: 0 });
  });

  it("batches verified email expansion for an exact tenant relationship", async () => {
    const database = sqliteDatabase();
    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, identityDisplayName, status,
         rolesJson, createdAt, updatedAt
       ) VALUES ('delegate-membership', ?, 'delegate', 'delegate@example.com',
         'Delegate', 'active', '["member","delegate_admin"]', ?, ?)`,
    ).bind(issuer, now, now).run();
    for (const [id, tenantId, status] of [
      ["subscriber", "example", "active"],
      ["split-relationship", "example", "active"],
      ["suppressed-person", "example", "suppressed"],
      ["pending-subscriber", "example", "active"],
      ["unverified-subscriber", "example", "active"],
      ["superseded-subscriber", "example", "active"],
      ["other-tenant", "other", "active"],
    ]) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, ?, '{}', 'test', ?, ?)`,
      ).bind(id, issuer, tenantId, id, status, now, now).run();
    }
    for (const [id, personId, email, status] of [
      ["subscriber-verified", "subscriber", "subscriber@example.com", "verified"],
      ["subscriber-unverified", "subscriber", "alternate@example.com", "unverified"],
      ["split-email", "split-relationship", "split@example.com", "verified"],
      ["suppressed-email", "suppressed-person", "suppressed@example.com", "verified"],
      ["pending-email", "pending-subscriber", "pending@example.com", "verified"],
      ["unverified-email", "unverified-subscriber", "unverified@example.com", "unverified"],
      ["superseded-email", "superseded-subscriber", "superseded@example.com", "verified"],
      ["other-tenant-email", "other-tenant", "other@example.com", "verified"],
    ]) {
      await database.prepare(
        `INSERT INTO person_email (
           id, issuer, personId, email, emailDigest, status, verifiedAt,
           source, createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
      ).bind(
        id,
        issuer,
        personId,
        email,
        `legacy:${id}`,
        status,
        status === "verified" ? now : null,
        now,
        now,
      ).run();
    }
    for (const [
      id,
      personId,
      relationType,
      entityCollection,
      entityId,
      status,
      supersededById,
    ] of [
      ["subscriber-relation", "subscriber", "newsletter_subscriber", "newsletters", "weekly", "active", null],
      ["split-newsletter", "split-relationship", "newsletter_subscriber", "newsletters", "monthly", "active", null],
      ["split-donor", "split-relationship", "donor", "newsletters", "weekly", "active", null],
      ["suppressed-relation", "suppressed-person", "newsletter_subscriber", "newsletters", "weekly", "active", null],
      ["pending-relation", "pending-subscriber", "newsletter_subscriber", "newsletters", "weekly", "pending", null],
      ["unverified-relation", "unverified-subscriber", "newsletter_subscriber", "newsletters", "weekly", "active", null],
      ["superseded-relation", "superseded-subscriber", "newsletter_subscriber", "newsletters", "weekly", "active", "replacement"],
      ["other-tenant-relation", "other-tenant", "newsletter_subscriber", "newsletters", "weekly", "active", null],
    ]) {
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, supersededById, createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 'test', ?, ?, ?)`,
      ).bind(
        id,
        issuer,
        personId,
        relationType,
        entityCollection,
        entityId,
        status,
        supersededById,
        now,
        now,
      ).run();
    }
    const app = createApp({
      verifier: async () => ({
        sub: "delegate",
        email: "delegate@example.com",
        emailVerified: true,
      }),
    });
    const response = await app.request(
      `${origin}/v1/admin/people?relationType=newsletter_subscriber` +
        "&relationStatus=active&entityCollection=newsletters&entityId=weekly" +
        "&personStatus=active&emailStatus=verified&include=emails",
      { headers: { Authorization: "Bearer delegate" } },
      environment(database),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      people: [{
        id: "subscriber",
        displayName: "subscriber",
        status: "active",
        attributes: {},
        source: "test",
        createdAt: now,
        updatedAt: now,
        emails: [{
          id: "subscriber-verified",
          email: "subscriber@example.com",
          status: "verified",
          verifiedAt: now,
        }],
      }],
      totalCount: 1,
      nextCursor: null,
    });
    const invalid = await app.request(
      `${origin}/v1/admin/people?relationStatus=active`,
      { headers: { Authorization: "Bearer delegate" } },
      environment(database),
    );
    expect(invalid.status).toBe(400);

    const invalidCursor = await app.request(
      `${origin}/v1/admin/people?cursor=not-a-cursor`,
      { headers: { Authorization: "Bearer delegate" } },
      environment(database),
    );
    expect(invalidCursor.status).toBe(400);
    expect(invalidCursor.headers.get("Cache-Control")).toBe("no-store");

    const tenantOverride = await app.request(
      `${origin}/v1/admin/people?tenantId=other`,
      { headers: { Authorization: "Bearer delegate" } },
      environment(database),
    );
    expect(tenantOverride.status).toBe(400);
  });

  it("applies live member roles to admin people and merge operations", async () => {
    const database = sqliteDatabase();
    const now = "2026-01-01T00:00:00.000Z";
    for (const member of [
      ["ordinary", "active", '["member"]'],
      ["delegate", "active", '["member","delegate_admin"]'],
      ["disabled", "disabled", '["member","tenant_admin"]'],
    ]) {
      await database.prepare(
        `INSERT INTO membership (
           id, issuer, subject, identityEmail, identityDisplayName, status,
           rolesJson, createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        `membership-${member[0]}`,
        issuer,
        member[0],
        `${member[0]}@example.com`,
        member[0],
        member[1],
        member[2],
        now,
        now,
      ).run();
    }
    const request = (subject: string, path = "/v1/admin/people") => {
      const app = createApp({
        verifier: async () => ({
          sub: subject,
          email: `${subject}@example.com`,
          emailVerified: true,
        }),
      });
      return app.request(
        `${origin}${path}`,
        undefined,
        environment(database),
      );
    };
    expect((await request("ordinary")).status).toBe(403);
    expect((await request("disabled")).status).toBe(403);
    expect((await request("delegate")).status).toBe(200);

    const delegateApp = createApp({
      verifier: async () => ({
        sub: "delegate",
        email: "delegate@example.com",
        emailVerified: true,
      }),
    });
    const merge = await delegateApp.request(
      `${origin}/v1/admin/people/target/merge`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourcePersonId: "source",
          reason: "duplicate",
        }),
      },
      environment(database),
    );
    expect(merge.status).toBe(403);
  });
});

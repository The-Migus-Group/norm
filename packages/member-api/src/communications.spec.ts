import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedIdentity } from "./auth.js";
import {
  flushPersonEmailOutbox,
  type PersonEmailDispatchMessage,
} from "./audience.js";
import { processCommunicationCampaignBatch } from "./communication-campaigns.js";
import { createApp } from "./worker.js";
import type { AppBindings } from "./worker.js";
import { createActionToken } from "./people.js";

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

function sqliteBeforeReconfirmationMigration(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  const migrations = resolve(import.meta.dirname, "../migrations");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql") && name < "0015_")
    .sort()) {
    database.exec(readFileSync(resolve(migrations, file), "utf8"));
  }
  return database;
}

const issuer = "https://idp.example.com";
const origin = "http://localhost:8787";
const tenantId = "example";
const now = "2026-01-01T00:00:00.000Z";

function environment(database: D1Database) {
  return {
    APP_DB: database,
    BUILD_VERSION: "test",
    ENVIRONMENT: "development",
    IDP_ISSUER: issuer,
    IDP_CLIENT_ID: "test-client",
    TENANT_ID: tenantId,
    TENANT_NAME: "Example",
    ENTITY_COLLECTIONS_JSON: JSON.stringify({
      newsletters: { publicRead: false, publicFields: [] },
      communication_lists: { publicRead: false, publicFields: [] },
    }),
    MEMBER_API_ORIGIN: origin,
    PUBLIC_APP_ORIGIN: "http://localhost:5173",
    PERSON_ACTION_SECRET: "person-action-secret-person-action-secret",
    INTERNAL_IDENTITY_SECRET: "0123456789abcdef0123456789abcdef",
    ALLOWED_ORIGINS: "http://localhost:5173",
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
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
    AUDIENCE_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
  } as unknown as Env;
}

function identity(subject: string): VerifiedIdentity {
  return { sub: subject, email: `${subject}@example.com` };
}

function request(
  app: ReturnType<typeof createApp>,
  database: D1Database,
  method: string,
  path: string,
  body?: unknown,
) {
  return app.request(`${origin}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  }, environment(database));
}

async function publishList(
  database: D1Database,
  id: string,
  relationType: string,
  collection = "communication_lists",
): Promise<void> {
  await database.prepare(
    `INSERT INTO norm_entity (
       id, issuer, tenantId, collection, status, dataJson,
       createdAt, updatedAt, createdBy
     ) VALUES (?, ?, ?, ?, 'published', ?, ?, ?, 'test')`,
  ).bind(
    `${collection}:${id}`,
    issuer,
    tenantId,
    collection,
    JSON.stringify({
      communication: {
        relationType,
        displayName: id,
      },
    }),
    now,
    now,
  ).run();
  await database.prepare(
    `UPDATE norm_entity SET id = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(id, issuer, tenantId, `${collection}:${id}`).run();
}

async function seedAdmin(
  database: D1Database,
  subject = "root",
): Promise<void> {
  await database.prepare(
    `INSERT INTO membership (
       id, issuer, subject, identityEmail, identityDisplayName, status,
       rolesJson, createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
  ).bind(
    `membership-${subject}`,
    issuer,
    subject,
    `${subject}@example.com`,
    subject,
    '["member","tenant_admin"]',
    now,
    now,
  ).run();
}

function tokenFrom(
  dispatch: ReturnType<typeof vi.fn>,
  index = dispatch.mock.calls.length - 1,
): string {
  const message = dispatch.mock.calls[index]![1] as PersonEmailDispatchMessage;
  return new URL(message.payload.url).hash.slice(1)
    .split("&").find((value) => value.startsWith("token="))!
    .slice("token=".length);
}

afterEach(() => vi.unstubAllGlobals());

describe("generic communications", () => {
  it("confirms and withdraws two lists independently without membership", async () => {
    const database = sqliteDatabase();
    await publishList(database, "monthly", "newsletter_subscriber");
    await publishList(database, "jobs", "jobs_email_subscriber");
    const dispatchPersonEmail = vi.fn(async () => ({}));
    const app = createApp({
      verifier: async () => identity("subscriber"),
      dispatchPersonEmail,
    });

    for (const [listId, index] of [["monthly", 0], ["jobs", 1]] as const) {
      const response = await request(
        app,
        database,
        "POST",
        `/v1/communications/me/communication_lists/${listId}`,
        { attributes: { source: "test" } },
      );
      expect(response.status).toBe(202);
      const confirmed = await request(
        app,
        database,
        "POST",
        "/v1/engagement/actions/confirm",
        { token: tokenFrom(dispatchPersonEmail, index) },
      );
      expect(confirmed.status).toBe(200);
    }

    const other = createApp({
      verifier: async () => identity("different-subscriber"),
    });
    const otherState = await request(
      other,
      database,
      "GET",
      "/v1/communications/me/communication_lists/monthly",
    );
    await expect(otherState.json()).resolves.toMatchObject({
      status: "none",
      relationshipId: null,
    });

    const withdrawn = await request(
      app,
      database,
      "DELETE",
      "/v1/communications/me/communication_lists/monthly",
    );
    expect(withdrawn.status).toBe(200);
    expect(await database.prepare(
      "SELECT entityId, status FROM person_relationship ORDER BY entityId",
    ).all()).toEqual({
      results: [
        { entityId: "jobs", status: "active" },
        { entityId: "monthly", status: "unsubscribed" },
      ],
    });
    expect(await database.prepare("SELECT COUNT(*) AS count FROM membership")
      .first()).toEqual({ count: 0 });
    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, status, rolesJson,
         createdAt, updatedAt
       ) VALUES ('membership-subscriber', ?, 'subscriber',
         'subscriber@example.com', 'active', '["member"]', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO member_profile (
         issuer, subject, affiliationsJson, createdAt, updatedAt
       ) VALUES (?, 'subscriber', '[]', ?, ?)`,
    ).bind(issuer, now, now).run();
    const privacy = await request(
      app,
      database,
      "PATCH",
      "/v1/account/me",
      {
        globalPrivacyControl: true,
        doNotSellOrShare: true,
        marketingConsent: false,
      },
    );
    expect(privacy.status).toBe(200);
    expect(await database.prepare(
      `SELECT status FROM person_relationship
       WHERE entityId = 'jobs'`,
    ).first()).toEqual({ status: "active" });
  });

  it("imports HubSpot history as candidates and makes duplicate imports idempotent", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const input = {
      provider: "hubspot",
      sourceReference: "hubspot-snapshot",
      contacts: [{
        externalObjectId: "contact-1",
        email: "candidate@example.com",
        displayName: "Historical Contact",
        observedAt: "2026-12-01T00:00:00.000Z",
        subscriptionStatus: "not_specified",
        segmentMemberships: ["historical-monthly"],
        recipientHistory: ["send-1"],
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      }],
    };

    const first = await request(
      app, database, "POST", "/v1/admin/evidence-imports", input,
    );
    expect(first.status).toBe(202);
    await expect(first.json()).resolves.toMatchObject({
      status: "completed",
      importedCount: 3,
      duplicateCount: 0,
      candidateCount: 1,
      suppressedCount: 0,
    });
    const second = await request(
      app, database, "POST", "/v1/admin/evidence-imports", input,
    );
    await expect(second.json()).resolves.toMatchObject({
      importedCount: 0,
      duplicateCount: 3,
      candidateCount: 1,
    });
    expect(await database.prepare(
      "SELECT status, source FROM person_relationship",
    ).first()).toEqual({ status: "candidate", source: "hubspot_import" });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_evidence",
    ).first()).toEqual({ count: 3 });
    expect(await database.prepare(
      `SELECT externalId FROM person_identifier
       WHERE namespace = 'hubspot_contact'`,
    ).first()).toEqual({ externalId: "example:contact-1" });
    const legacyLists = encodeURIComponent(JSON.stringify([{
      listCollection: "communication_lists",
      listId: "monthly",
    }]));
    const legacySummary = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/summary?targetLists=${legacyLists}` +
        "&source=hubspot",
    );
    await expect(legacySummary.json()).resolves.toMatchObject({
      identity: { unmatched: 1, ambiguous: 0 },
    });
    const audit = await database.prepare(
      "SELECT detailsJson FROM admin_audit WHERE action = " +
        "'communication_evidence_imported'",
    ).first<{ detailsJson: string }>();
    expect(audit?.detailsJson).not.toContain("candidate@example.com");
    expect(audit?.detailsJson).not.toContain("hubspot-snapshot");
  });

  it("makes HubSpot negative evidence authoritative over candidate evidence", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const dispatchPersonEmail = vi.fn(async () => ({}));
    const app = createApp({
      verifier: async () => identity("root"),
      dispatchPersonEmail,
    });
    const base = {
      provider: "hubspot",
      sourceReference: "negative-history",
      contacts: [{
        externalObjectId: "contact-negative",
        email: "suppressed@example.com",
        displayName: "Suppressed",
        observedAt: "2026-12-02T00:00:00.000Z",
        subscriptionStatus: "unsubscribed",
        globalUnsubscribed: true,
        hardBounced: true,
        quarantined: true,
        spamReported: true,
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      }, {
        externalObjectId: "contact-history",
        email: "history@example.com",
        observedAt: "2026-12-02T00:00:01.000Z",
        subscriptionStatus: "not_specified",
        subscriptionHistory: [{
          status: "unsubscribed",
          observedAt: "2026-12-02T00:00:00.000Z",
        }],
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      }],
    };
    const imported = await request(
      app, database, "POST", "/v1/admin/evidence-imports", base,
    );
    expect(imported.status).toBe(202);
    expect(await database.prepare(
      "SELECT status, COUNT(*) AS count FROM person_relationship GROUP BY status",
    ).first()).toEqual({ status: "suppressed", count: 2 });
    expect(await database.prepare(
      "SELECT status FROM person_email WHERE email = 'suppressed@example.com'",
    ).first()).toEqual({ status: "suppressed" });

    await request(app, database, "POST", "/v1/admin/evidence-imports", {
      provider: "hubspot",
      sourceReference: "duplicate-external-object",
      contacts: [{
        externalObjectId: "contact-negative-copy",
        email: "suppressed@example.com",
        observedAt: "2026-12-03T00:00:00.000Z",
        subscriptionStatus: "not_specified",
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      }],
    });
    expect(await database.prepare(
      `SELECT COUNT(DISTINCT p.id) AS count
       FROM person p
       JOIN person_email e ON e.personId = p.id
       WHERE e.email = 'suppressed@example.com'`,
    ).first()).toEqual({ count: 1 });

    const subscriber = createApp({
      verifier: async () => identity("suppressed"),
      dispatchPersonEmail,
    });
    const requested = await request(
      subscriber,
      database,
      "POST",
      "/v1/communications/me/communication_lists/monthly",
      {},
    );
    expect(requested.status).toBe(202);
    expect(dispatchPersonEmail).not.toHaveBeenCalled();
    const reimported = await request(
      app,
      database,
      "POST",
      "/v1/admin/evidence-imports",
      base,
    );
    expect(reimported.status).toBe(202);
    expect(await database.prepare(
      `SELECT r.status, e.status AS emailStatus
       FROM person_relationship r
       JOIN person_email e
         ON e.issuer = r.issuer AND e.personId = r.personId
       WHERE e.email = 'suppressed@example.com'
         AND r.entityId = 'monthly'`,
    ).first()).toEqual({ status: "pending", emailStatus: "suppressed" });
    const olderSuppression = await request(
      app,
      database,
      "POST",
      "/v1/admin/evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "older-authoritative",
        contacts: [{
          externalObjectId: "older-contact",
          email: "suppressed@example.com",
          observedAt: "2026-01-01T00:00:00.000Z",
          subscriptionStatus: "unsubscribed",
          globalUnsubscribed: true,
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        }, {
          externalObjectId: "deleted-contact",
          email: "suppressed@example.com",
          observedAt: "2026-12-23T00:00:00.000Z",
          subscriptionStatus: "unknown",
          deletedAt: "2026-12-23T00:00:00.000Z",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        }],
      },
    );
    expect(olderSuppression.status).toBe(202);
    expect(await database.prepare(
      `SELECT r.status, e.status AS emailStatus
       FROM person_relationship r
       JOIN person_email e ON e.personId = r.personId
       WHERE e.email = 'suppressed@example.com'`,
    ).first()).toEqual({ status: "pending", emailStatus: "suppressed" });
  });

  it("keeps application communication intent pending through approval", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(
      database,
      "monthly",
      "newsletter_subscriber",
      "newsletters",
    );
    await publishList(database, "jobs", "jobs_email_subscriber");
    const dispatchPersonEmail = vi.fn(async () => ({}));
    const applicant = createApp({
      verifier: async () => identity("applicant"),
      dispatchPersonEmail,
    });
    const applied = await request(
      applicant,
      database,
      "POST",
      "/v1/membership/applications",
      {
        firstName: "Applicant",
        lastName: "One",
        email: "applicant@example.com",
        country: "Canada",
        jobBoardEmail: false,
        jobsEmailRequested: true,
        jobsEmailListCollection: "communication_lists",
        jobsEmailListId: "jobs",
        directoryListing: false,
        termsAccepted: true,
        privacyAccepted: true,
      },
    );
    expect(applied.status).toBe(202);
    const state = await request(
      applicant,
      database,
      "GET",
      "/v1/communications/me/communication_lists/jobs",
    );
    await expect(state.json()).resolves.toMatchObject({ status: "pending" });
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "pending" });

    const application = await database.prepare(
      "SELECT id FROM membership_application WHERE subject = 'applicant'",
    ).first<{ id: string }>();
    if (!application) throw new Error("application missing");
    const admin = createApp({
      verifier: async () => identity("root"),
      dispatchEmail: async () => undefined,
    });
    const approved = await request(
      admin,
      database,
      "POST",
      `/v1/admin/applications/${application.id}`,
      { status: "approved" },
    );
    expect(approved.status).toBe(200);
    expect(await database.prepare(
      "SELECT status FROM person_relationship",
    ).first()).toEqual({ status: "pending" });
    expect(await database.prepare(
      "SELECT jobBoardEmail FROM member_profile WHERE subject = 'applicant'",
    ).first()).toEqual({ jobBoardEmail: 0 });

    const invalidApplicant = createApp({
      verifier: async () => identity("invalid-applicant"),
      dispatchPersonEmail,
    });
    const invalid = await request(
      invalidApplicant,
      database,
      "POST",
      "/v1/membership/applications",
      {
        firstName: "Invalid",
        lastName: "Applicant",
        email: "invalid-applicant@example.com",
        country: "Canada",
        newsletterRequested: true,
        newsletterListCollection: "newsletters",
        newsletterListId: "monthly",
        jobsEmailRequested: true,
        jobsEmailListCollection: "communication_lists",
        jobsEmailListId: "missing",
        directoryListing: false,
        termsAccepted: true,
        privacyAccepted: true,
      },
    );
    expect(invalid.status).toBe(400);
    expect(await database.prepare(
      `SELECT COUNT(*) AS count
       FROM person_relationship r
       JOIN person_identifier i
         ON i.issuer = r.issuer AND i.personId = r.personId
       WHERE i.namespace = 'idp'
         AND i.externalId = 'invalid-applicant'`,
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM membership_application
       WHERE subject = 'invalid-applicant'`,
    ).first()).toEqual({ count: 0 });
  });

  it("keeps candidate and suppression views tenant-scoped", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    for (const [id, tenant] of [
      ["local-person", tenantId],
      ["foreign-person", "other-tenant"],
    ] as const) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(id, issuer, tenant, id, now, now).run();
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, createdAt, updatedAt
         ) VALUES (?, ?, ?, 'newsletter_subscriber', 'communication_lists',
           'monthly', 'candidate', '{}', 'hubspot_import', ?, ?)`,
      ).bind(`${id}-relationship`, issuer, id, now, now).run();
      await database.prepare(
        `INSERT INTO person_evidence (
           id, issuer, tenantId, personId, provider, externalObjectId,
           evidenceKind, observedValueJson, observedAt, importedBy, fingerprint,
           createdAt
         ) VALUES (?, ?, ?, ?, 'hubspot', ?, 'hubspot_segment_membership',
           '\"segment\"', ?, 'root', ?, ?)`,
      ).bind(
        `${id}-evidence`,
        issuer,
        tenant,
        id,
        `${id}-contact`,
        now,
        `${id}-fingerprint`,
        now,
      ).run();
    }
    const app = createApp({ verifier: async () => identity("root") });
    const response = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/candidates?source=hubspot",
    );
    await expect(response.json()).resolves.toMatchObject({
      candidates: [{ personId: "local-person" }],
      totalCount: 1,
    });
  });

  it("keeps duplicate-email imports separate without automatic merges", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    for (const suffix of ["a", "b"]) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(`duplicate-${suffix}`, issuer, tenantId, suffix, now, now).run();
      await database.prepare(
        `INSERT INTO person_email (
           id, issuer, personId, email, emailDigest, status, createdAt, updatedAt
         ) VALUES (?, ?, ?, 'duplicate@example.com', ?, 'unverified', ?, ?)`,
      ).bind(
        `email-${suffix}`,
        issuer,
        `duplicate-${suffix}`,
        `digest-${suffix}`,
        now,
        now,
      ).run();
    }
    const app = createApp({ verifier: async () => identity("root") });
    await request(app, database, "POST", "/v1/admin/evidence-imports", {
      provider: "hubspot",
      sourceReference: "ambiguous",
      contacts: [{
        externalObjectId: "contact-ambiguous",
        email: "duplicate@example.com",
        observedAt: "2026-12-03T00:00:00.000Z",
        subscriptionStatus: "not_specified",
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      }],
    });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person",
    ).first()).toEqual({ count: 3 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_merge",
    ).first()).toEqual({ count: 0 });

    const evidence = await database.prepare(
      `SELECT MIN(id) AS id
       FROM person_evidence
       WHERE externalObjectId = 'contact-ambiguous'`,
    ).first<{ id: string }>();
    if (!evidence) throw new Error("evidence missing");
    const reviewed = await request(
      app,
      database,
      "PATCH",
      `/v1/admin/evidence/${evidence.id}/review`,
      { personId: "duplicate-a", decision: "matched" },
    );
    expect(reviewed.status).toBe(200);
    const candidates = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/candidates?source=hubspot",
    );
    await expect(candidates.json()).resolves.toMatchObject({
      candidates: [{ personId: "duplicate-a" }],
    });
    expect(await database.prepare(
      `SELECT personId
       FROM person_identifier
       WHERE namespace = 'hubspot_contact'`,
    ).first()).toEqual({ personId: "duplicate-a" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_evidence
       WHERE externalObjectId = 'contact-ambiguous'
         AND personId != 'duplicate-a'`,
    ).first()).toEqual({ count: 0 });
    const reviewedAttributes = await database.prepare(
      `SELECT attributesJson FROM person
       WHERE id = 'duplicate-a'`,
    ).first<{ attributesJson: string }>();
    expect(reviewedAttributes?.attributesJson).not.toContain("importCandidate");
    const campaignPreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "hubspot",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    await expect(campaignPreview.json()).resolves.toMatchObject({
      uniquePersonCount: 1,
    });
  });

  it("bulk reconfirms only selected lists and excludes suppressed people", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await publishList(database, "jobs", "jobs_email_subscriber");
    const dispatchPersonEmail = vi.fn(async () => ({}));
    const app = createApp({
      verifier: async () => identity("root"),
      dispatchPersonEmail,
    });
    const targetLists = [
      { listCollection: "communication_lists", listId: "monthly" },
      { listCollection: "communication_lists", listId: "jobs" },
    ];
    const imported = await request(
      app, database, "POST", "/v1/admin/evidence-imports", {
        provider: "hubspot",
        sourceReference: "bulk",
        contacts: [
          {
            externalObjectId: "candidate",
            email: "bulk@example.com",
            observedAt: "2026-12-04T00:00:00.000Z",
            subscriptionStatus: "not_specified",
            targetLists,
          },
          {
            externalObjectId: "suppressed",
            email: "blocked@example.com",
            observedAt: "2026-12-04T00:00:00.000Z",
            subscriptionStatus: "unsubscribed",
            targetLists,
          },
        ],
      },
    );
    expect(imported.status).toBe(202);
    const people = await database.prepare(
      `SELECT p.id FROM person p
       JOIN person_identifier i ON i.issuer = p.issuer AND i.personId = p.id
       WHERE i.namespace = 'hubspot_contact'
       ORDER BY i.externalId`,
    ).all<{ id: string }>();
    const duplicateTargets = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: people.results.map((person) => person.id),
        targetLists: [targetLists[0]!, targetLists[0]!],
      },
    );
    expect(duplicateTargets.status).toBe(400);
    const previewResponse = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: people.results.map((person) => person.id),
        targetLists,
      },
    );
    const preview = await previewResponse.json() as {
      id: string;
      candidateCount: number;
      skippedSuppressedCount: number;
    };
    expect(preview).toMatchObject({
      candidateCount: 1,
      skippedSuppressedCount: 1,
    });
    const execute = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: preview.id },
    );
    expect(execute.status).toBe(202);
    const repeatedExecute = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: preview.id },
    );
    expect(repeatedExecute.status).toBe(409);
    const relationships = await database.prepare(
      `SELECT id, personId, entityId, status
       FROM person_relationship
       WHERE personId = ?
       ORDER BY entityId`,
    ).bind(people.results[0]!.id).all<{
      id: string;
      personId: string;
      entityId: string;
      status: string;
    }>();
    expect(relationships.results.map((row) => row.status)).toEqual([
      "pending",
      "pending",
    ]);
    const selected = relationships.results[0]!;
    const actionToken = tokenFrom(dispatchPersonEmail);
    const actionPreview = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/preview",
      { token: actionToken },
    );
    await expect(actionPreview.json()).resolves.toMatchObject({
      purpose: "confirm_communication_preferences",
      choices: [
        { listId: "jobs", displayName: "jobs" },
        { listId: "monthly", displayName: "monthly" },
      ],
    });
    const confirm = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      {
        token: actionToken,
        selectedRelationshipIds: [selected.id],
      },
    );
    expect(confirm.status).toBe(200);
    expect(await database.prepare(
      `SELECT entityId, status
       FROM person_relationship WHERE personId = ? ORDER BY entityId`,
    ).bind(selected.personId).all()).toEqual({
      results: [
        { entityId: "jobs", status: "active" },
        { entityId: "monthly", status: "pending" },
      ],
    });

    const secondPreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: [selected.personId],
        targetLists: [targetLists[0]!],
      },
    );
    const secondPreviewJob = await secondPreview.json() as { id: string };
    await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: secondPreviewJob.id },
    );
    const staleToken = tokenFrom(dispatchPersonEmail);
    const monthly = relationships.results.find(
      (relationship) => relationship.entityId === "monthly",
    )!;
    await request(
      app,
      database,
      "PATCH",
      `/v1/admin/relationships/${monthly.id}`,
      { status: "unsubscribed", action: "explicit_withdrawal" },
    );

    const withdrawnPreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: [selected.personId],
        targetLists: [targetLists[0]!],
      },
    );
    const withdrawnJob = await withdrawnPreview.json() as { id: string };
    const withdrawnExecute = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: withdrawnJob.id },
    );
    await expect(withdrawnExecute.json()).resolves.toMatchObject({
      queuedCount: 0,
      failedCount: 0,
    });

    await request(
      app,
      database,
      "PATCH",
      `/v1/admin/relationships/${monthly.id}`,
      { status: "pending", action: "operator_reopened" },
    );
    const staleConfirmation = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      {
        token: staleToken,
        selectedRelationshipIds: [monthly.id],
      },
    );
    expect(staleConfirmation.status).toBe(400);
    expect(await database.prepare(
      "SELECT status FROM person_relationship WHERE id = ?",
    ).bind(monthly.id).first()).toEqual({ status: "pending" });
  });

  it("retries failed reconfirmation people after an address is available", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const dispatchPersonEmail = vi.fn(async () => ({}));
    const app = createApp({
      verifier: async () => identity("root"),
      dispatchPersonEmail,
    });
    await request(app, database, "POST", "/v1/admin/evidence-imports", {
      provider: "hubspot",
      sourceReference: "retry",
      contacts: [{
        externalObjectId: "retry-contact",
        email: "retry@example.com",
        observedAt: "2026-12-05T00:00:00.000Z",
        subscriptionStatus: "not_specified",
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      }],
    });
    const person = await database.prepare(
      "SELECT personId AS id FROM person_identifier " +
        "WHERE namespace = 'hubspot_contact'",
    ).first<{ id: string }>();
    if (!person) throw new Error("imported person missing");
    await database.prepare(
      "DELETE FROM person_email WHERE personId = ?",
    ).bind(person.id).run();
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: [person.id],
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      },
    );
    const previewJob = await preview.json() as { id: string };
    const failed = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: previewJob.id },
    );
    await expect(failed.json()).resolves.toMatchObject({
      status: "failed",
      failedCount: 1,
      details: { failedPersonIds: [person.id] },
    });
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('retry-email', ?, ?, 'retry@example.com', 'retry-digest',
         'unverified', 'admin', ?, ?)`,
    ).bind(issuer, person.id, now, now).run();
    const retried = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmations/${previewJob.id}/retry`,
    );
    expect(retried.status).toBe(202);
    await expect(retried.json()).resolves.toMatchObject({
      status: "completed",
      queuedCount: 1,
      failedCount: 0,
    });
    expect(dispatchPersonEmail).toHaveBeenCalledTimes(1);
  });

  it("derives profile projections and exports only active verified recipients", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await publishList(database, "jobs", "jobs_email_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const personRows = [
      ["eligible", "newsletter_subscriber", "verified", "active"],
      ["pending", "jobs_email_subscriber", "verified", "pending"],
      ["unverified", "jobs_email_subscriber", "unverified", "active"],
    ] as const;
    for (const [id, relationType, emailStatus, relationStatus] of personRows) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(id, issuer, tenantId, id, now, now).run();
      await database.prepare(
        `INSERT INTO person_email (
           id, issuer, personId, email, emailDigest, status, verifiedAt,
           source, createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?, ?)`,
      ).bind(
        `${id}-email`,
        issuer,
        id,
        `${id}@example.com`,
        `${id}-digest`,
        emailStatus,
        emailStatus === "verified" ? now : null,
        now,
        now,
      ).run();
      const listId = relationType === "newsletter_subscriber" ? "monthly" : "jobs";
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'communication_lists', ?, ?, '{}', 'test', ?, ?)`,
      ).bind(
        `${id}-relationship`,
        issuer,
        id,
        relationType,
        listId,
        relationStatus,
        now,
        now,
      ).run();
    }
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('root-identifier', ?, 'eligible', 'idp', 'root', 'active',
         'test', ?, ?, ?)`,
    ).bind(issuer, now, now, now).run();
    await database.prepare(
      `INSERT INTO member_profile (
         issuer, subject, affiliationsJson, jobBoardEmail, newsletter,
         createdAt, updatedAt
       ) VALUES (?, 'root', '[]', 1, 0, ?, ?)`,
    ).bind(issuer, now, now).run();

    const newsletter = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/exports" +
        "?listCollection=communication_lists&listId=monthly&relationStatus=active",
    );
    await expect(newsletter.json()).resolves.toMatchObject({
      count: 1,
      recipients: [{
        personId: "eligible",
        email: "eligible@example.com",
      }],
    });
    const jobs = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/exports" +
        "?listCollection=communication_lists&listId=jobs&relationStatus=active",
    );
    await expect(jobs.json()).resolves.toMatchObject({ count: 0, recipients: [] });

    const account = await request(app, database, "GET", "/v1/account/me");
    await expect(account.json()).resolves.toMatchObject({
      profile: { newsletter: true, jobBoardEmail: false },
    });
    const rejected = await request(
      app, database, "PATCH", "/v1/account/me", { jobBoardEmail: true },
    );
    expect(rejected.status).toBe(200);
    await expect(rejected.json()).resolves.toMatchObject({ jobBoardEmail: false });
  });

  it("imports list-scoped evidence onto a reviewed canonical person", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber", "newsletters");
    await publishList(database, "jobs", "jobs_email_subscriber");
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('canonical', ?, ?, 'Canonical', 'active', '{}', 'corpus', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('canonical-email', ?, 'canonical', 'canonical@example.com',
         'canonical-digest', 'unverified', 'corpus', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('wid-member', ?, 'canonical', 'wid_member_number', '1234',
         'active', 'reviewed_manifest', ?, ?, ?)`,
    ).bind(issuer, now, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES (
         'legacy-relationship', ?, 'canonical', 'newsletter_subscriber',
         'lists', 'wid-general-members-list', 'pending',
         '{"consentEvidence":"legacy_stale_projection"}', 'corpus', ?, ?
       )`,
    ).bind(issuer, now, now).run();
    const app = createApp({ verifier: async () => identity("root") });
    const input = {
      provider: "hubspot",
      sourceReference: "prepared-reconciliation",
      batchKey: "wid-2026-12-24",
      records: [{
        provider: "hubspot",
        externalObjectId: "contact-canonical",
        personId: "canonical",
        identityHints: [{
          namespace: "wid_member_number",
          externalId: "1234",
        }],
        matchReason: "reviewed_person_mapping",
        email: "canonical@example.com",
        displayName: "Canonical",
        observedAt: "2026-12-20T00:00:00.000Z",
        listEvidence: [
          {
            targetList: {
              listCollection: "newsletters",
              listId: "monthly",
            },
            status: "subscribed",
            observedAt: "2026-12-20T00:00:00.000Z",
            history: [{
              status: "unsubscribed",
              observedAt: "2026-11-01T00:00:00.000Z",
            }],
          },
          {
            targetList: {
              listCollection: "communication_lists",
              listId: "jobs",
            },
            status: "unsubscribed",
            observedAt: "2026-12-20T00:00:00.000Z",
          },
        ],
      }],
    };

    const first = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      input,
    );
    expect(first.status).toBe(202);
    await expect(first.json()).resolves.toMatchObject({
      status: "completed",
      importedCount: 3,
      duplicateCount: 0,
      candidateCount: 0,
      reviewCount: 0,
      failureCount: 0,
    });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person WHERE status = 'active'`,
    ).first()).toEqual({ count: 1 });
    expect(await database.prepare(
      `SELECT status FROM person_email WHERE id = 'canonical-email'`,
    ).first()).toEqual({ status: "unverified" });
    expect(await database.prepare(
      `SELECT status, attributesJson
       FROM person_relationship WHERE id = 'legacy-relationship'`,
    ).first()).toMatchObject({ status: "pending" });
    expect(await database.prepare(
      `SELECT entityId, status
       FROM person_relationship
       WHERE id != 'legacy-relationship'
       ORDER BY entityId`,
    ).all()).toEqual({
      results: [
        { entityId: "jobs", status: "unsubscribed" },
        { entityId: "monthly", status: "candidate" },
      ],
    });
    expect(await database.prepare(
      `SELECT DISTINCT listCollection, listId
       FROM person_evidence ORDER BY listId`,
    ).all()).toEqual({
      results: [
        { listCollection: "communication_lists", listId: "jobs" },
        { listCollection: "newsletters", listId: "monthly" },
      ],
    });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_email_outbox",
    ).first()).toEqual({ count: 0 });
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('summary-scope-person', ?, ?, 'Scope', 'active', '{}',
         'test', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('summary-scope-email', ?, 'summary-scope-person',
         'summary-scope@example.com', 'summary-scope-digest', 'unverified',
         'test', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('summary-scope-jobs', ?, 'summary-scope-person',
         'jobs_email_subscriber', 'communication_lists', 'jobs',
         'candidate', '{}', 'test', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_evidence (
         id, issuer, tenantId, personId, provider, externalObjectId,
         listCollection, listId, relationshipId, evidenceKind,
         observedValueJson, observedAt, importedBy, fingerprint, confidence,
         reviewStatus, matchBasis, createdAt
       ) VALUES ('summary-scope-evidence', ?, ?, 'summary-scope-person',
         'hubspot', 'summary-scope-contact', 'newsletters', 'monthly',
         NULL, 'hubspot_communication_status', '\"subscribed\"', ?, 'root',
         'summary-scope-fingerprint', 100, 'matched',
         'reviewed_person_mapping', ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('unrelated-provider-candidate', ?, ?, 'Unrelated', 'active',
         '{"importCandidate":true}', 'silkstart_evidence', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('unrelated-provider-email', ?, 'unrelated-provider-candidate',
         'unrelated-provider@example.com', 'unrelated-provider-digest',
         'unverified', 'silkstart_evidence', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('unrelated-provider-jobs', ?, 'unrelated-provider-candidate',
         'jobs_email_subscriber', 'communication_lists', 'jobs',
         'candidate', '{}', 'silkstart_evidence', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_evidence (
         id, issuer, tenantId, personId, provider, externalObjectId,
         listCollection, listId, relationshipId, evidenceKind,
         observedValueJson, observedAt, importedBy, fingerprint, confidence,
         reviewStatus, matchBasis, createdAt
       ) VALUES ('unrelated-provider-evidence', ?, ?,
         'unrelated-provider-candidate', 'silkstart',
         'unrelated-provider-contact', 'communication_lists', 'jobs',
         'unrelated-provider-jobs', 'silkstart_communication_status',
         '\"candidate\"', ?, 'root', 'unrelated-provider-fingerprint',
         70, 'pending', 'unverified_email_review', ?)`,
    ).bind(issuer, tenantId, now, now).run();
    const targetLists = encodeURIComponent(JSON.stringify([
      { listCollection: "newsletters", listId: "monthly" },
      { listCollection: "communication_lists", listId: "jobs" },
    ]));
    const summary = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/summary?targetLists=${targetLists}` +
        "&source=hubspot",
    );
    await expect(summary.json()).resolves.toMatchObject({
      overlapCount: 1,
      identity: { unmatched: 0, ambiguous: 0 },
      emails: { unverified: 1 },
      evidence: [{ provider: "hubspot", evidenceFacts: 4 }],
    });
    const summaryBody = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/summary?targetLists=${targetLists}` +
        "&source=hubspot",
    );
    const summaryJson = await summaryBody.json() as {
      lists: Array<{
        listId: string;
        states: Record<string, number>;
      }>;
    };
    expect(summaryJson.lists.find((list) => list.listId === "jobs")
      ?.states.candidate).toBeUndefined();
    const scopedCandidates = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/candidates?source=hubspot" +
        "&listCollection=communication_lists&listId=jobs",
    );
    await expect(scopedCandidates.json()).resolves.toMatchObject({
      candidates: [],
      totalCount: 0,
    });
    const monthlyOnly = encodeURIComponent(JSON.stringify([
      { listCollection: "newsletters", listId: "monthly" },
    ]));
    const monthlySummary = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/summary?targetLists=${monthlyOnly}` +
        "&source=hubspot",
    );
    await expect(monthlySummary.json()).resolves.toMatchObject({
      evidence: [{ provider: "hubspot", evidenceFacts: 3 }],
    });
    const reconciliation = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/reconciliation?source=hubspot",
    );
    const reconciliationBody = await reconciliation.text();
    expect(reconciliationBody).toContain("c***@example.com");
    expect(reconciliationBody).not.toContain("canonical@example.com");
    const jobs = await request(
      app,
      database,
      "GET",
      "/v1/admin/evidence-imports?source=hubspot",
    );
    await expect(jobs.json()).resolves.toMatchObject({
      jobs: [{ provider: "hubspot", importedCount: 3 }],
    });

    const second = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      input,
    );
    await expect(second.json()).resolves.toMatchObject({
      importedCount: 0,
      duplicateCount: 3,
      failureCount: 0,
    });
    await database.prepare(
      `UPDATE person_relationship
       SET status = 'pending', updatedAt = ?
       WHERE personId = 'canonical' AND entityId = 'monthly'`,
    ).bind("2026-12-24T00:00:00.000Z").run();
    await database.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, createdAt
       ) VALUES (
         'newer-application-action', ?, 'canonical', 'canonical-email',
         (SELECT id FROM person_relationship
          WHERE personId = 'canonical' AND entityId = 'monthly'),
         'confirm_relationship', 'active', '{}', ?, ?
       )`,
    ).bind(
      issuer,
      "2030-01-01T00:00:00.000Z",
      "2026-12-24T00:00:00.000Z",
    ).run();
    const staleUnsubscribe = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "stale-unsubscribe",
        batchKey: "stale-unsubscribe",
        records: [{
          provider: "hubspot",
          externalObjectId: "stale-unsubscribe-contact",
          personId: "canonical",
          matchReason: "reviewed_manifest",
          email: "canonical@example.com",
          observedAt: "2026-01-15T00:00:00.000Z",
          listEvidence: [{
            targetList: {
              listCollection: "newsletters",
              listId: "monthly",
            },
            status: "unsubscribed",
            observedAt: "2026-01-15T00:00:00.000Z",
          }],
        }],
      },
    );
    expect(staleUnsubscribe.status).toBe(202);
    expect(await database.prepare(
      `SELECT status
       FROM person_relationship
       WHERE personId = 'canonical' AND entityId = 'monthly'`,
    ).first()).toEqual({ status: "pending" });
    expect(await database.prepare(
      `SELECT cancelledAt
       FROM person_action WHERE id = 'newer-application-action'`,
    ).first()).toEqual({ cancelledAt: null });
    const evidenceOnly = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "evidence-only",
        batchKey: "evidence-only",
        records: [
          {
            provider: "hubspot",
            externalObjectId: "contact-without-email",
            observedAt: "2026-12-21T00:00:00.000Z",
            listEvidence: [{
              targetList: {
                listCollection: "newsletters",
                listId: "monthly",
              },
              status: "unknown",
              observedAt: "2026-12-21T00:00:00.000Z",
            }],
          },
          {
            provider: "hubspot",
            externalObjectId: "mapped-without-email",
            personId: "canonical",
            matchReason: "reviewed_manifest",
            observedAt: "2026-12-21T00:00:00.000Z",
            listEvidence: [{
              targetList: {
                listCollection: "newsletters",
                listId: "monthly",
              },
              status: "unsubscribed",
              observedAt: "2026-12-21T00:00:00.000Z",
            },
            ],
            hardBounced: true,
          },
        ],
      },
    );
    await expect(evidenceOnly.json()).resolves.toMatchObject({
      status: "completed",
      importedCount: 0,
      candidateCount: 0,
      reviewCount: 1,
      excludedCount: 2,
    });
    expect(await database.prepare(
      `SELECT personId, personEmailId, matchBasis
       FROM person_evidence
       WHERE externalObjectId = 'contact-without-email'`,
    ).first()).toEqual({
      personId: null,
      personEmailId: null,
      matchBasis: "no_email",
    });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_email_outbox",
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT status
       FROM person_relationship
       WHERE personId = 'canonical' AND entityId = 'monthly'`,
    ).first()).toEqual({ status: "pending" });
    expect(await database.prepare(
      `SELECT status FROM person_email WHERE id = 'canonical-email'`,
    ).first()).toEqual({ status: "unverified" });
  });

  it("rejects a bare reviewed personId and audits a reasoned reviewed mapping", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('reviewed-person', ?, ?, 'Reviewed', 'active', '{}',
         'corpus', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    const app = createApp({ verifier: async () => identity("root") });
    const bare = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "bare-mapping",
        batchKey: "bare-mapping",
        records: [{
          provider: "hubspot",
          externalObjectId: "bare-contact",
          personId: "reviewed-person",
          email: "unrelated@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          listEvidence: [{
            targetList: {
              listCollection: "communication_lists",
              listId: "monthly",
            },
            status: "subscribed",
            observedAt: "2026-12-21T00:00:00.000Z",
          }],
        }],
      },
    );
    expect(bare.status).toBe(400);
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_email
       WHERE email = 'unrelated@example.com'`,
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_evidence
       WHERE externalObjectId = 'bare-contact'`,
    ).first()).toEqual({ count: 0 });

    const reasoned = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "reasoned-mapping",
        batchKey: "reasoned-mapping",
        records: [{
          provider: "hubspot",
          externalObjectId: "reasoned-contact",
          personId: "reviewed-person",
          matchReason: "reviewed_manifest",
          email: "reasoned@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          listEvidence: [{
            targetList: {
              listCollection: "communication_lists",
              listId: "monthly",
            },
            status: "subscribed",
            observedAt: "2026-12-21T00:00:00.000Z",
          }],
        }],
      },
    );
    expect(reasoned.status).toBe(202);
    await expect(reasoned.json()).resolves.toMatchObject({
      status: "completed",
      candidateCount: 0,
      failureCount: 0,
    });
    const audit = await database.prepare(
      `SELECT detailsJson FROM admin_audit
       WHERE action = 'communication_reviewed_person_mapping'`,
    ).first<{ detailsJson: string }>();
    expect(JSON.parse(audit!.detailsJson)).toMatchObject({
      personId: "reviewed-person",
      matchReason: "reviewed_manifest",
      identityHintCount: 0,
    });
  });

  it("keeps ambiguous unverified matches reviewable and locally suppressed", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('corpus-person', ?, ?, 'Corpus', 'active', '{}', 'corpus', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('corpus-email', ?, 'corpus-person', 'ambiguous@example.com',
         'ambiguous-digest', 'unverified', 'corpus', ?, ?)`,
    ).bind(issuer, now, now).run();
    const app = createApp({ verifier: async () => identity("root") });
    const imported = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "ambiguous-current",
        batchKey: "ambiguous-current",
        records: [{
          provider: "hubspot",
          externalObjectId: "ambiguous-contact",
          email: "ambiguous@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          listEvidence: [{
            targetList: {
              listCollection: "communication_lists",
              listId: "monthly",
            },
            status: "subscribed",
            observedAt: "2026-12-21T00:00:00.000Z",
          }],
          hardBounced: true,
        }],
      },
    );
    expect(imported.status).toBe(202);
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person WHERE status = 'active'`,
    ).first()).toEqual({ count: 2 });
    expect(await database.prepare(
      "SELECT status FROM person_email WHERE id = 'corpus-email'",
    ).first()).toEqual({ status: "unverified" });
    expect(await database.prepare(
      `SELECT e.status, e.personId
       FROM person_email e
       WHERE e.id != 'corpus-email'`,
    ).first<{ status: string; personId: string }>()).toMatchObject({
      status: "suppressed",
    });
    expect(await database.prepare(
      `SELECT matchBasis, reviewStatus
       FROM person_evidence
       WHERE evidenceKind = 'hubspot_communication_status'`,
    ).first()).toEqual({
      matchBasis: "unverified_email_review",
      reviewStatus: "pending",
    });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_merge`,
    ).first()).toEqual({ count: 0 });
    const targetLists = encodeURIComponent(JSON.stringify([{
      listCollection: "communication_lists",
      listId: "monthly",
    }]));
    const ambiguousSummary = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/summary?targetLists=${targetLists}` +
        "&source=hubspot",
    );
    await expect(ambiguousSummary.json()).resolves.toMatchObject({
      identity: { unmatched: 0, ambiguous: 1 },
    });

    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('corpus-trusted', ?, 'corpus-person', 'trusted_a',
         'same-input', 'active', 'reviewed', ?, ?, ?)`,
    ).bind(issuer, now, now, now).run();
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('second-trusted-person', ?, ?, 'Second', 'active', '{}',
         'test', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('second-trusted', ?, 'second-trusted-person', 'trusted_b',
         'other-input', 'active', 'reviewed', ?, ?, ?)`,
    ).bind(issuer, now, now, now).run();
    const conflicting = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "conflicting-hints",
        batchKey: "conflicting-hints",
        records: [{
          provider: "hubspot",
          externalObjectId: "conflicting-contact",
          identityHints: [
            { namespace: "trusted_a", externalId: "same-input" },
            { namespace: "trusted_b", externalId: "other-input" },
          ],
          email: "ambiguous@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          globalUnsubscribed: true,
          listEvidence: [{
            targetList: {
              listCollection: "communication_lists",
              listId: "monthly",
            },
            status: "subscribed",
            observedAt: "2026-12-21T00:00:00.000Z",
          }],
        }],
      },
    );
    await expect(conflicting.json()).resolves.toMatchObject({
      status: "failed",
      failureCount: 1,
      details: { failureClasses: { identity_conflict: 1 } },
    });
    expect(await database.prepare(
      `SELECT status FROM person_email WHERE id = 'corpus-email'`,
    ).first()).toEqual({ status: "unverified" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_evidence
       WHERE externalObjectId = 'conflicting-contact'`,
    ).first()).toEqual({ count: 0 });
  });

  it("reuses evidence-backed candidates without provider object IDs", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const input = {
      provider: "hubspot",
      sourceReference: "no-object-id",
      batchKey: "no-object-id",
      records: [{
        provider: "hubspot",
        email: "no-object@example.com",
        observedAt: "2026-12-21T00:00:00.000Z",
        listEvidence: [{
          targetList: {
            listCollection: "communication_lists",
            listId: "monthly",
          },
          status: "candidate",
          observedAt: "2026-12-21T00:00:00.000Z",
        }],
      }],
    };
    await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      input,
    );
    const repeated = await request(
      app,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      input,
    );
    await expect(repeated.json()).resolves.toMatchObject({
      importedCount: 0,
      duplicateCount: 1,
    });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count
       FROM person p
       JOIN person_email e ON e.personId = p.id
       WHERE e.email = 'no-object@example.com'`,
    ).first()).toEqual({ count: 1 });
    const targetLists = encodeURIComponent(JSON.stringify([{
      listCollection: "communication_lists",
      listId: "monthly",
    }]));
    const unmatchedSummary = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/summary?targetLists=${targetLists}` +
        "&source=hubspot",
    );
    await expect(unmatchedSummary.json()).resolves.toMatchObject({
      identity: { unmatched: 1, ambiguous: 0 },
    });
  });

  it("lets delegate administrators review but not import or execute campaigns", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await seedAdmin(database, "backup-root");
    await publishList(database, "monthly", "newsletter_subscriber");
    const tenantAdmin = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      tenantAdmin,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "all",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    expect(preview.status).toBe(200);
    const previewId = (await preview.json() as { id: string }).id;
    await database.prepare(
      `UPDATE membership
       SET rolesJson = '["member","delegate_admin"]', updatedAt = ?
       WHERE issuer = ? AND subject = 'root'`,
    ).bind(now, issuer).run();
    const delegate = createApp({ verifier: async () => identity("root") });
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('protected-person', ?, ?, 'Protected', 'active', '{}',
         'test', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, verifiedAt,
         source, createdAt, updatedAt
       ) VALUES ('protected-email', ?, 'protected-person',
         'protected@example.com', 'protected-digest', 'verified',
         ?, 'test', ?, ?)`,
    ).bind(issuer, now, now, now).run();
    const protectedImport = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "delegate-suppression",
        contacts: [{
          externalObjectId: "protected-contact",
          email: "protected@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          subscriptionStatus: "not_specified",
          globalUnsubscribed: true,
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        }],
      },
    );
    expect(protectedImport.status).toBe(403);
    expect(await database.prepare(
      "SELECT status FROM person_email WHERE id = 'protected-email'",
    ).first()).toEqual({ status: "verified" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_evidence
       WHERE externalObjectId = 'protected-contact'`,
    ).first()).toEqual({ count: 0 });
    const compatibleImport = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "delegate-compatible",
        contacts: [{
          externalObjectId: "candidate-contact",
          email: "delegate-candidate@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          subscriptionStatus: "subscribed",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        }],
      },
    );
    expect(compatibleImport.status).toBe(202);
    const legacyPerson = await database.prepare(
      `SELECT personId AS id FROM person_identifier
       WHERE namespace = 'hubspot_contact'
         AND externalId = 'example:candidate-contact'`,
    ).first<{ id: string }>();
    if (!legacyPerson) throw new Error("legacy candidate missing");
    const legacyPreview = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: [legacyPerson.id],
        targetLists: [{
          listCollection: "communication_lists",
          listId: "monthly",
        }],
      },
    );
    expect(legacyPreview.status).toBe(200);
    const legacyPreviewId = (
      await legacyPreview.json() as { id: string }
    ).id;
    const reviewedCandidate = await database.prepare(
      `SELECT id, personId
       FROM person_evidence
       WHERE externalObjectId = 'candidate-contact'
       LIMIT 1`,
    ).first<{ id: string; personId: string }>();
    if (!reviewedCandidate) throw new Error("review candidate missing");
    const reviewedMapping = await request(
      delegate,
      database,
      "PATCH",
      `/v1/admin/evidence/${reviewedCandidate.id}/review`,
      { personId: "protected-person", decision: "matched" },
    );
    expect(reviewedMapping.status).toBe(200);
    expect(await database.prepare(
      `SELECT status, personId
       FROM person_email
       WHERE email = 'delegate-candidate@example.com'`,
    ).first()).toEqual({
      status: "suppressed",
      personId: reviewedCandidate.personId,
    });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count
       FROM person_email
       WHERE personId = 'protected-person'
         AND email = 'delegate-candidate@example.com'`,
    ).first()).toEqual({ count: 0 });
    const attacker = createApp({
      verifier: async () => identity("delegate-candidate"),
    });
    const attackerAggregate = await request(
      attacker,
      database,
      "GET",
      "/v1/people/me",
    );
    expect(attackerAggregate.status).toBe(200);
    const attackerPerson = await attackerAggregate.json() as { id: string };
    expect(attackerPerson.id).not.toBe("protected-person");
    const compatibleLegacyExecute = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: legacyPreviewId },
    );
    expect(compatibleLegacyExecute.status).toBe(403);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_email_outbox",
    ).first()).toEqual({ count: 0 });
    const execute = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId },
    );
    expect(execute.status).toBe(403);
    const cancel = await request(
      delegate,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewId}/cancel`,
    );
    expect(cancel.status).toBe(403);
    const preparedImport = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/communication-evidence-imports",
      {
        provider: "hubspot",
        sourceReference: "delegate-forbidden",
        batchKey: "delegate-forbidden",
        records: [{
          provider: "hubspot",
          externalObjectId: "contact",
          email: "candidate@example.com",
          observedAt: "2026-12-21T00:00:00.000Z",
          listEvidence: [{
            targetList: {
              listCollection: "communication_lists",
              listId: "monthly",
            },
            status: "candidate",
            observedAt: "2026-12-21T00:00:00.000Z",
          }],
        }],
      },
    );
    expect(preparedImport.status).toBe(403);
    const read = await request(
      delegate,
      database,
      "GET",
      `/v1/admin/communications/reconfirmation-campaigns/${previewId}`,
    );
    expect(read.status).toBe(200);
    await database.prepare(
      `UPDATE membership
       SET rolesJson = '["member"]', updatedAt = ?
       WHERE issuer = ? AND subject = 'root'`,
    ).bind(now, issuer).run();
    const memberOnly = await request(
      delegate,
      database,
      "GET",
      `/v1/admin/communications/reconfirmation-campaigns/${previewId}`,
    );
    expect(memberOnly.status).toBe(403);
  });

  it("upgrades a 0.17 database without data or outbound side effects", () => {
    const database = sqliteBeforeReconfirmationMigration();
    database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('upgrade-person', ?, ?, 'Upgrade', 'active', '{}',
         'corpus', ?, ?)`,
    ).run(issuer, tenantId, now, now);
    database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('upgrade-email', ?, 'upgrade-person',
         'upgrade@example.com', 'upgrade-digest', 'unverified', 'corpus', ?, ?)`,
    ).run(issuer, now, now);
    database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('upgrade-identifier', ?, 'upgrade-person',
         'idp', 'upgrade-subject', 'active', 'reviewed', ?, ?, ?)`,
    ).run(issuer, now, now, now);
    database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('upgrade-relationship', ?, 'upgrade-person',
         'newsletter_subscriber', 'newsletters', 'legacy',
         'pending', '{}', 'corpus', ?, ?)`,
    ).run(issuer, now, now);
    database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, status, rolesJson,
         createdAt, updatedAt
       ) VALUES ('upgrade-membership', ?, 'upgrade-subject',
         'upgrade@example.com', 'active', '["member"]', ?, ?)`,
    ).run(issuer, now, now);
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status,
         createdAt, updatedAt
       ) VALUES ('upgrade-application', ?, 'upgrade-applicant',
         'upgrade-applicant@example.com', '{}', 'pending', ?, ?)`,
    ).run(issuer, now, now);
    database.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, createdAt
       ) VALUES ('upgrade-action', ?, 'upgrade-person', 'upgrade-email',
         'upgrade-relationship', 'confirm_relationship', 'active', '{}',
         ?, ?)`,
    ).run(issuer, "2030-01-01T00:00:00.000Z", now);
    const preservedRows: Array<[string, unknown[]]> = [
      "person",
      "person_email",
      "person_identifier",
      "person_relationship",
      "membership",
      "membership_application",
    ].map((table) => [
      table,
      database.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
    ]);
    const preservedAction = database.prepare(
      `SELECT id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, consumedAt, cancelledAt, createdAt
       FROM person_action ORDER BY id`,
    ).all();
    const before = database.prepare(
      `SELECT
         (SELECT COUNT(*) FROM person) AS people,
         (SELECT COUNT(*) FROM person_email) AS emails,
         (SELECT COUNT(*) FROM person_evidence) AS evidence,
         (SELECT COUNT(*) FROM person_relationship) AS relationships,
         (SELECT COUNT(*) FROM person_email_outbox) AS outbox`,
    ).get();
    const migration = readFileSync(resolve(
      import.meta.dirname,
      "../migrations/0015_reconfirmation_campaigns.sql",
    ), "utf8");
    database.exec(migration);
    expect(database.prepare(
      `SELECT
         (SELECT COUNT(*) FROM person) AS people,
         (SELECT COUNT(*) FROM person_email) AS emails,
         (SELECT COUNT(*) FROM person_evidence) AS evidence,
         (SELECT COUNT(*) FROM person_relationship) AS relationships,
         (SELECT COUNT(*) FROM person_email_outbox) AS outbox`,
    ).get()).toEqual(before);
    expect(database.prepare(
      "SELECT status FROM person_email WHERE id = 'upgrade-email'",
    ).get()).toEqual({ status: "unverified" });
    expect(database.prepare(
      `SELECT COUNT(*) AS count
       FROM communication_reconfirmation_campaign`,
    ).get()).toEqual({ count: 0 });
    for (const [table, rows] of preservedRows) {
      const after = database.prepare(
        `SELECT * FROM ${table} ORDER BY 1`,
      ).all();
      expect(after).toEqual(rows);
    }
    expect(database.prepare(
      `SELECT id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, consumedAt, cancelledAt, createdAt
       FROM person_action ORDER BY id`,
    ).all()).toEqual(preservedAction);
  });

  it("rejects a conflicting email merge before mutating the action identity", async () => {
    const database = sqliteDatabase();
    await publishList(database, "monthly", "newsletter_subscriber");
    const actionExpiresAt = "2030-01-01T00:00:00.000Z";
    for (const [id, status] of [
      ["source-person", "unverified"],
      ["verified-person", "verified"],
    ] as const) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(id, issuer, tenantId, id, now, now).run();
      await database.prepare(
        `INSERT INTO person_email (
           id, issuer, personId, email, emailDigest, status, verifiedAt,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, 'merge@example.com', 'shared-merge-digest', ?,
           ?, ?, ?)`,
      ).bind(
        `${id}-email`,
        issuer,
        id,
        status,
        status === "verified" ? now : null,
        now,
        now,
      ).run();
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, createdAt, updatedAt
         ) VALUES (?, ?, ?, 'newsletter_subscriber',
           'communication_lists', 'monthly', ?, '{}', 'test', ?, ?)`,
      ).bind(
        `${id}-relationship`,
        issuer,
        id,
        id === "source-person" ? "pending" : "active",
        now,
        now,
      ).run();
    }
    await database.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, createdAt
       ) VALUES ('merge-action', ?, 'source-person', 'source-person-email',
         'source-person-relationship', 'confirm_relationship', 'active',
         '{}', ?, ?)`,
    ).bind(issuer, actionExpiresAt, now).run();
    const token = await createActionToken(
      "person-action-secret-person-action-secret",
      issuer,
      {
        id: "merge-action",
        purpose: "confirm_relationship",
        expiresAt: actionExpiresAt,
      },
    );
    const app = createApp();
    const confirmed = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      { token },
    );
    expect(confirmed.status).toBe(400);
    expect(await database.prepare(
      "SELECT status, mergedIntoId FROM person WHERE id = 'source-person'",
    ).first()).toEqual({ status: "active", mergedIntoId: null });
    expect(await database.prepare(
      `SELECT consumedAt, cancelledAt FROM person_action
       WHERE id = 'merge-action'`,
    ).first()).toEqual({ consumedAt: null, cancelledAt: null });
    expect(await database.prepare(
      `SELECT supersededById FROM person_relationship
       WHERE id = 'source-person-relationship'`,
    ).first()).toEqual({ supersededById: null });
  });

  it("snapshots and processes large reconfirmation campaigns in bounded chunks", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber", "newsletters");
    await publishList(database, "jobs", "jobs_email_subscriber");
    await database.prepare(
      `WITH RECURSIVE sequence(value) AS (
         SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 2500
       )
       INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       )
       SELECT 'campaign-' || printf('%04d', value), ?, ?, 'Campaign Person',
         'active', '{}', 'prepared', ?, ?
       FROM sequence`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `WITH RECURSIVE sequence(value) AS (
         SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 2500
       )
       INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       )
       SELECT 'campaign-email-' || printf('%04d', value), ?,
         'campaign-' || printf('%04d', value),
         'campaign-' || printf('%04d', value) || '@example.com',
         'campaign-digest-' || printf('%04d', value),
         'unverified', 'prepared', ?, ?
       FROM sequence`,
    ).bind(issuer, now, now).run();
    for (const [listId, collection, relationType] of [
      ["monthly", "newsletters", "newsletter_subscriber"],
      ["jobs", "communication_lists", "jobs_email_subscriber"],
    ] as const) {
      await database.prepare(
        `WITH RECURSIVE sequence(value) AS (
           SELECT 1 UNION ALL SELECT value + 1 FROM sequence
           WHERE value < 2500
         )
         INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, createdAt, updatedAt
         )
         SELECT ? || printf('%04d', value), ?,
           'campaign-' || printf('%04d', value), ?, ?, ?,
           'candidate', '{}', 'communication_evidence', ?, ?
         FROM sequence`,
      ).bind(
        `${listId}-relationship-`,
        issuer,
        relationType,
        collection,
        listId,
        now,
        now,
      ).run();
    }
    await database.prepare(
      `WITH RECURSIVE sequence(value) AS (
         SELECT 1 UNION ALL SELECT value + 1 FROM sequence
         WHERE value < 2500
       )
       INSERT INTO person_evidence (
         id, issuer, tenantId, personId, provider, externalObjectId,
         listCollection, listId, relationshipId, evidenceKind,
         observedValueJson, observedAt, importedBy, fingerprint, confidence,
         reviewStatus, matchBasis, createdAt
       )
       SELECT 'campaign-evidence-' || printf('%04d', value), ?, ?,
         'campaign-' || printf('%04d', value), 'hubspot',
         'contact-' || printf('%04d', value), 'newsletters', 'monthly', NULL,
         'hubspot_communication_status', '\"subscribed\"', ?, 'root',
         'campaign-fingerprint-' || printf('%04d', value), 100,
         'matched', 'reviewed_person_mapping', ?
       FROM sequence`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
         `WITH RECURSIVE sequence(value) AS (
            SELECT 1 UNION ALL SELECT value + 1 FROM sequence
            WHERE value < 2500
          )
          INSERT INTO person_evidence (
            id, issuer, tenantId, personId, provider, externalObjectId,
            listCollection, listId, relationshipId, evidenceKind,
            observedValueJson, observedAt, importedBy, fingerprint, confidence,
            reviewStatus, matchBasis, createdAt
          )
          SELECT 'campaign-jobs-evidence-' || printf('%04d', value), ?, ?,
            'campaign-' || printf('%04d', value), 'hubspot',
            'contact-' || printf('%04d', value), 'communication_lists', 'jobs',
            'jobs-relationship-' || printf('%04d', value),
            'hubspot_communication_status', '\"subscribed\"', ?, 'root',
            'campaign-jobs-fingerprint-' || printf('%04d', value), 100,
            'matched', 'reviewed_person_mapping', ?
          FROM sequence`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
         `INSERT INTO person (
            id, issuer, tenantId, displayName, status, attributesJson, source,
            createdAt, updatedAt
          ) VALUES ('campaign-mixed', ?, ?, 'Mixed', 'active', '{}',
            'prepared', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
         `INSERT INTO person_email (
            id, issuer, personId, email, emailDigest, status, source,
            createdAt, updatedAt
          ) VALUES ('campaign-mixed-email', ?, 'campaign-mixed',
            'campaign-mixed@example.com', 'campaign-mixed-digest',
            'unverified', 'prepared', ?, ?)`,
    ).bind(issuer, now, now).run();
    for (const [id, collection, listId, relationType, status] of [
         ["mixed-monthly", "newsletters", "monthly",
           "newsletter_subscriber", "candidate"],
         ["mixed-jobs", "communication_lists", "jobs",
           "jobs_email_subscriber", "suppressed"],
    ] as const) {
         await database.prepare(
           `INSERT INTO person_relationship (
              id, issuer, personId, relationType, entityCollection, entityId,
              status, attributesJson, source, createdAt, updatedAt
            ) VALUES (?, ?, 'campaign-mixed', ?, ?, ?, ?, '{}',
              'communication_evidence', ?, ?)`,
         ).bind(
           id,
           issuer,
           relationType,
           collection,
           listId,
           status,
           now,
           now,
         ).run();
    }
    await database.prepare(
         `INSERT INTO person_evidence (
            id, issuer, tenantId, personId, provider, externalObjectId,
            listCollection, listId, relationshipId, evidenceKind,
            observedValueJson, observedAt, importedBy, fingerprint, confidence,
            reviewStatus, matchBasis, createdAt
          ) VALUES ('campaign-mixed-evidence', ?, ?, 'campaign-mixed',
            'hubspot', 'mixed-contact', 'newsletters', 'monthly',
            'mixed-monthly', 'hubspot_communication_status', '\"subscribed\"',
            ?, 'root', 'campaign-mixed-fingerprint', 100,
            'matched', 'reviewed_person_mapping', ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person (
            id, issuer, tenantId, displayName, status, attributesJson, source,
            createdAt, updatedAt
       ) VALUES ('campaign-wrong-type', ?, ?, 'Wrong Type', 'active', '{}',
            'prepared', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
            id, issuer, personId, email, emailDigest, status, source,
            createdAt, updatedAt
       ) VALUES ('campaign-wrong-email', ?, 'campaign-wrong-type',
            'wrong-type@example.com', 'wrong-type-digest', 'unverified',
            'prepared', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
            id, issuer, personId, relationType, entityCollection, entityId,
            status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('wrong-type-relationship', ?, 'campaign-wrong-type',
            'donor', 'newsletters', 'monthly', 'candidate', '{}',
            'communication_evidence', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_evidence (
            id, issuer, tenantId, personId, provider, externalObjectId,
            listCollection, listId, relationshipId, evidenceKind,
            observedValueJson, observedAt, importedBy, fingerprint, confidence,
            reviewStatus, matchBasis, createdAt
       ) VALUES ('wrong-type-evidence', ?, ?, 'campaign-wrong-type',
            'hubspot', 'wrong-type-contact', 'newsletters', 'monthly',
            'wrong-type-relationship', 'hubspot_communication_status',
            '\"subscribed\"', ?, 'root', 'wrong-type-fingerprint', 100,
            'matched', 'reviewed_person_mapping', ?)`,
    ).bind(issuer, tenantId, now, now).run();
    const dispatchPersonEmail = vi.fn(async () => ({}));
    dispatchPersonEmail.mockRejectedValueOnce(new Error("transient-test"));
    const app = createApp({
      verifier: async () => identity("root"),
      dispatchPersonEmail,
    });
    const selection = {
      source: "hubspot",
      targetLists: [
        { listCollection: "newsletters", listId: "monthly" },
        { listCollection: "communication_lists", listId: "jobs" },
      ],
    };
    const previewResponse = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json() as {
      id: string;
      uniquePersonCount: number;
      bothListCount: number;
    };
    expect(preview).toMatchObject({
      uniquePersonCount: 2501,
      bothListCount: 2500,
      firstListOnlyCount: 1,
    });
    const repeatedPreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
    await expect(repeatedPreview.json()).resolves.toMatchObject({
      id: preview.id,
    });
    await database.prepare(
      `UPDATE person_relationship
       SET status = 'pending', updatedAt = ?
       WHERE id = 'monthly-relationship-0001'`,
    ).bind("2026-12-24T00:00:00.000Z").run();
    const stale = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: preview.id },
    );
    expect(stale.status).toBe(409);
    await database.prepare(
      `UPDATE person_relationship
       SET status = 'candidate', updatedAt = ?
       WHERE id = 'monthly-relationship-0001'`,
    ).bind(now).run();
    const executed = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: preview.id },
    );
    expect(executed.status).toBe(202);
    const livePreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
    await expect(livePreview.json()).resolves.toMatchObject({
      id: preview.id,
      status: "running",
    });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_action`,
    ).first()).toEqual({ count: 0 });
    const processed = await processCommunicationCampaignBatch(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: dispatchPersonEmail },
    );
    expect(processed).toEqual({ processed: 50 });
    expect(dispatchPersonEmail).toHaveBeenCalledTimes(50);
    expect(await database.prepare(
      `SELECT COUNT(*) AS count
       FROM communication_reconfirmation_campaign_person`,
    ).first()).toEqual({ count: 50 });
    expect(await database.prepare(
      `SELECT status, COUNT(*) AS count
       FROM person_relationship
       WHERE personId = 'campaign-0001'
       GROUP BY status`,
    ).all()).toEqual({
      results: [{ status: "pending", count: 2 }],
    });
    expect((await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: preview.id },
    )).status).toBe(409);
    const secondProcessed = await processCommunicationCampaignBatch(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: dispatchPersonEmail },
    );
    expect(secondProcessed).toEqual({ processed: 50 });
    const partiallyProcessedPreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
    await expect(partiallyProcessedPreview.json()).resolves.toMatchObject({
      id: preview.id,
      status: "running",
    });
    const campaignProgress = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/reconfirmation-campaigns/${preview.id}`,
    );
    await expect(campaignProgress.json()).resolves.toMatchObject({
      progress: { failed_transient: 1 },
      failureClasses: { Error: 1 },
    });
    const campaignProgressBody = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/reconfirmation-campaigns/${preview.id}`,
    );
    const progress = await campaignProgressBody.json() as {
      nextRetryAt: string | null;
    };
    expect(progress.nextRetryAt).not.toBeNull();
    const retry = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${preview.id}/retry`,
      {},
    );
    expect(retry.status).toBe(202);
    await flushPersonEmailOutbox(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: dispatchPersonEmail },
    );
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action",
    ).first()).toEqual({ count: 100 });
    const concurrentRequest = createApp({
      verifyAudienceTurnstile: vi.fn(async () => undefined),
      dispatchPersonEmail,
    });
    const applicationRequest = await request(
      concurrentRequest,
      database,
      "POST",
      "/v1/newsletter/subscriptions",
      {
        email: "campaign-0001@example.com",
        listCollection: "newsletters",
        listId: "monthly",
        consent: true,
        turnstileToken: "test-turnstile",
      },
    );
    expect(applicationRequest.status).toBe(202);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action",
    ).first()).toEqual({ count: 100 });

    const firstAction = tokenFrom(dispatchPersonEmail, 0);
    const withoutIntent = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      { token: firstAction, selectedRelationshipIds: [] },
    );
    expect(withoutIntent.status).toBe(400);
    const firstTargets = await database.prepare(
      `SELECT r.id
       FROM person_relationship r
       WHERE r.personId = 'campaign-0001'
       ORDER BY r.entityId`,
    ).all<{ id: string }>();
    const duplicate = await request(
       app,
       database,
       "POST",
       "/v1/engagement/actions/confirm",
       {
         token: firstAction,
         selectedRelationshipIds: [
           firstTargets.results[0]!.id,
           firstTargets.results[0]!.id,
         ],
         selectionIntent: "update_preferences",
       },
    );
    expect(duplicate.status).toBe(400);
    expect(await database.prepare(
       `SELECT status FROM person_email
        WHERE personId = 'campaign-0001'`,
    ).first()).toEqual({ status: "unverified" });
    const update = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      {
        token: firstAction,
        selectedRelationshipIds: [firstTargets.results[0]!.id],
        selectionIntent: "update_preferences",
      },
    );
    expect(update.status).toBe(200);
    expect(await database.prepare(
      `SELECT entityId, status
       FROM person_relationship WHERE personId = 'campaign-0001'
       ORDER BY entityId`,
    ).all()).toEqual({
      results: [
        { entityId: "jobs", status: "active" },
        { entityId: "monthly", status: "unsubscribed" },
      ],
    });
    expect(await database.prepare(
      `SELECT status FROM person_email
       WHERE personId = 'campaign-0001'`,
    ).first()).toEqual({ status: "verified" });
    const actionEvent = await database.prepare(
      `SELECT attributesJson
       FROM person_relationship_event
       WHERE relationshipId = ? AND action =
         'confirm_communication_preferences'`,
    ).bind(firstTargets.results[0]!.id).first<{ attributesJson: string }>();
    expect(actionEvent?.attributesJson).toContain("selectedRelationshipIds");
    expect(actionEvent?.attributesJson).toContain("declinedRelationshipIds");
    expect(actionEvent?.attributesJson).not.toContain("token");
    expect((await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      {
        token: firstAction,
        selectedRelationshipIds: [firstTargets.results[0]!.id],
        selectionIntent: "update_preferences",
      },
    )).status).toBe(400);
    const declined = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      {
        token: tokenFrom(dispatchPersonEmail, 1),
        selectedRelationshipIds: [],
        selectionIntent: "decline_all",
      },
    );
    expect(declined.status).toBe(200);
    expect(await database.prepare(
      `SELECT status, COUNT(*) AS count
       FROM person_relationship WHERE personId = 'campaign-0002'
       GROUP BY status`,
    ).all()).toEqual({
      results: [{ status: "unsubscribed", count: 2 }],
    });
    await database.prepare(
      `UPDATE communication_reconfirmation_campaign
       SET expiresAt = '2000-01-01T00:00:00.000Z', updatedAt = ?
       WHERE id = ?`,
    ).bind(now, preview.id).run();
    await processCommunicationCampaignBatch(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: dispatchPersonEmail },
    );
    const expired = await request(
      app,
      database,
      "GET",
      `/v1/admin/communications/reconfirmation-campaigns/${preview.id}`,
    );
    await expect(expired.json()).resolves.toMatchObject({
      status: "expired",
    });
    const replacement = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
    expect(replacement.status).toBe(200);
    await expect(replacement.json()).resolves.toMatchObject({
      status: "preview",
    });
  }, 60_000);

  it("cancels a preview and rejects terminal campaign cancellation", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "all",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { id: string };
    const cancelPreview = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/cancel`,
    );
    expect(cancelPreview.status).toBe(200);
    await expect(cancelPreview.json()).resolves.toMatchObject({
      id: previewBody.id,
      status: "cancelled",
    });

    for (const terminal of ["completed", "failed", "expired"]) {
      await database.prepare(
        `INSERT INTO communication_reconfirmation_campaign (
           id, issuer, tenantId, status, selectionKey, selectionFingerprint,
           sourceSnapshot, selectionJson, targetListsJson, snapshotJson,
           countsJson, createdBy, createdAt, updatedAt, expiresAt
         ) VALUES (?, ?, ?, ?, 'terminal', 'terminal', '{}', '{}', '[]', '[]',
           '{}', 'root', ?, ?, ?)`,
      ).bind(
        `terminal-${terminal}`,
        issuer,
        tenantId,
        terminal,
        now,
        now,
        "2099-01-01T00:00:00.000Z",
      ).run();
      const terminalCancel = await request(
        app,
        database,
        "POST",
        `/v1/admin/communications/reconfirmation-campaigns/terminal-${terminal}/cancel`,
      );
      expect(terminalCancel.status).toBe(409);
    }
  });

  it("cancels a running reconfirmation campaign and rejects a second cancel", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "all",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { id: string };
    const execute = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: previewBody.id },
    );
    expect(execute.status).toBe(202);
    await expect(execute.json()).resolves.toMatchObject({
      id: previewBody.id,
      status: "running",
    });

    const cancelled = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    await expect(cancelled.json()).resolves.toMatchObject({
      id: previewBody.id,
      status: "cancelled",
    });
    expect(await database.prepare(
      `SELECT status FROM communication_reconfirmation_campaign WHERE id = ?`,
    ).bind(previewBody.id).first()).toEqual({ status: "cancelled" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count
       FROM communication_reconfirmation_campaign_person
       WHERE campaignId = ?`,
    ).bind(previewBody.id).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action",
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_email_outbox",
    ).first()).toEqual({ count: 0 });
    const audit = await database.prepare(
      `SELECT detailsJson FROM admin_audit
       WHERE action = 'communication_reconfirmation_campaign_cancelled'`,
    ).first<{ detailsJson: string }>();
    expect(JSON.parse(audit!.detailsJson)).toMatchObject({
      campaignId: previewBody.id,
    });

    const secondCancel = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/cancel`,
    );
    expect(secondCancel.status).toBe(409);
  });

  it("cancellation wins when it occurs during outbox dispatch", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('dispatch-race-person', ?, ?, 'Dispatch Race', 'active', '{}',
         'test', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, verifiedAt,
         source, createdAt, updatedAt
       ) VALUES ('dispatch-race-email', ?, 'dispatch-race-person',
         'dispatch-race@example.com', 'dispatch-race-digest', 'verified',
         ?, 'test', ?, ?)`,
    ).bind(issuer, now, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('dispatch-race-relationship', ?, 'dispatch-race-person',
         'newsletter_subscriber', 'communication_lists', 'monthly',
         'candidate', '{}', 'test', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_evidence (
         id, issuer, tenantId, personId, provider, externalObjectId,
         listCollection, listId, relationshipId, evidenceKind,
         observedValueJson, observedAt, importedBy, fingerprint, confidence,
         reviewStatus, matchBasis, createdAt
       ) VALUES ('dispatch-race-evidence', ?, ?, 'dispatch-race-person',
         'hubspot', 'dispatch-race-contact', 'communication_lists', 'monthly',
         'dispatch-race-relationship', 'hubspot_communication_status',
         '\"subscribed\"', ?, 'root', 'dispatch-race-fingerprint', 100,
         'matched', 'reviewed_person_mapping', ?)`,
    ).bind(issuer, tenantId, now, now).run();

    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "all",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { id: string };
    const execute = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: previewBody.id },
    );
    expect(execute.status).toBe(202);

    let cancellationStatus = 0;
    const dispatchPersonEmail = vi.fn(async () => {
      const cancelled = await request(
        app,
        database,
        "POST",
        `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/cancel`,
      );
      cancellationStatus = cancelled.status;
      return {};
    });
    await processCommunicationCampaignBatch(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: dispatchPersonEmail },
    );
    expect(cancellationStatus).toBe(200);
    expect(dispatchPersonEmail).toHaveBeenCalledTimes(1);
    expect(await database.prepare(
      `SELECT status FROM communication_reconfirmation_campaign WHERE id = ?`,
    ).bind(previewBody.id).first()).toEqual({ status: "cancelled" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_action
       WHERE campaignId = ? AND cancelledAt IS NULL`,
    ).bind(previewBody.id).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT state FROM person_email_outbox
       WHERE actionId IN (
         SELECT id FROM person_action WHERE campaignId = ?
       )`,
    ).bind(previewBody.id).first()).toEqual({ state: "handed_off" });
  });

  it("does not create campaign work after cancellation wins the race", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('race-person', ?, ?, 'Race', 'active', '{}',
         'test', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, verifiedAt,
         source, createdAt, updatedAt
       ) VALUES ('race-email', ?, 'race-person', 'race@example.com',
         'race-digest', 'verified', ?, 'test', ?, ?)`,
    ).bind(issuer, now, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('race-relationship', ?, 'race-person',
         'newsletter_subscriber', 'communication_lists', 'monthly',
         'candidate', '{}', 'test', ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_evidence (
         id, issuer, tenantId, personId, provider, externalObjectId,
         listCollection, listId, relationshipId, evidenceKind,
         observedValueJson, observedAt, importedBy, fingerprint, confidence,
         reviewStatus, matchBasis, createdAt
       ) VALUES ('race-evidence', ?, ?, 'race-person', 'hubspot',
         'race-contact', 'communication_lists', 'monthly',
         'race-relationship', 'hubspot_communication_status',
         '\"subscribed\"', ?, 'root', 'race-fingerprint', 100,
         'matched', 'reviewed_person_mapping', ?)`,
    ).bind(issuer, tenantId, now, now).run();

    const app = createApp({ verifier: async () => identity("root") });
    const selection = {
      source: "all",
      targetLists: [{
        listCollection: "communication_lists",
        listId: "monthly",
      }],
    };
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { id: string };
    const execute = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: previewBody.id },
    );
    expect(execute.status).toBe(202);
    const cancelled = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/cancel`,
    );
    expect(cancelled.status).toBe(200);

    const processed = await processCommunicationCampaignBatch(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: vi.fn(async () => ({})) },
    );
    expect(processed).toEqual({ processed: 0 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action",
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_email_outbox",
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT status FROM person_relationship WHERE id = 'race-relationship'`,
    ).first()).toEqual({ status: "candidate" });
  });

  it("rejects retry of an expired running campaign before the sweep", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "all",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { id: string };
    await database.prepare(
      `UPDATE communication_reconfirmation_campaign
       SET status = 'running', expiresAt = '2000-01-01T00:00:00.000Z',
           updatedAt = ?
       WHERE id = ?`,
    ).bind(now, previewBody.id).run();
    const retried = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/retry`,
    );
    expect(retried.status).toBe(409);
  });

  it("rejects cancellation of an expired campaign even before the sweep", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/communications/reconfirmation-campaigns",
      {
        action: "preview",
        selection: {
          source: "all",
          targetLists: [{
            listCollection: "communication_lists",
            listId: "monthly",
          }],
        },
      },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { id: string };
    await database.prepare(
      `UPDATE communication_reconfirmation_campaign
       SET expiresAt = '2000-01-01T00:00:00.000Z', updatedAt = ?
       WHERE id = ?`,
    ).bind(now, previewBody.id).run();
    const cancelled = await request(
      app,
      database,
      "POST",
      `/v1/admin/communications/reconfirmation-campaigns/${previewBody.id}/cancel`,
    );
    expect(cancelled.status).toBe(409);
    expect(await database.prepare(
      `SELECT status FROM communication_reconfirmation_campaign WHERE id = ?`,
    ).bind(previewBody.id).first()).toEqual({ status: "preview" });
  });
});

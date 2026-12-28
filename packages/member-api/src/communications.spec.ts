import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedIdentity } from "./auth.js";
import {
  flushPersonEmailOutbox,
  type PersonEmailDispatchMessage,
} from "./audience.js";
import { createApp } from "./worker.js";
import type { AppBindings } from "./worker.js";
import { sha256Base64Url } from "./internal-identity.js";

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

function sqliteBeforeAudienceMigration(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  const migrations = resolve(import.meta.dirname, "../migrations");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql") && name < "0016_")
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
  } as unknown as AppBindings;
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

const packageSha256 = "a".repeat(64);

function migrationBatch(overrides: Record<string, unknown> = {}) {
  return {
    authority: {
      kind: "approved_historical_migration" as const,
      packageId: "frozen-newsletter-package",
      packageSha256,
      approvedBy: "operations-lead",
      approvalReference: "approval-2026-12-01",
    },
    provider: "hubspot",
    sourceReference: "hubspot-archive-2026-11",
    batchKey: "newsletter-2026-12",
    records: [],
    ...overrides,
  };
}

function migrationRecord(overrides: Record<string, unknown> = {}) {
  return {
    provider: "hubspot",
    externalObjectId: "contact-1",
    email: "subscriber@example.com",
    displayName: "Subscriber One",
    observedAt: "2026-11-01T00:00:00.000Z",
    relationships: [{
      listCollection: "communication_lists",
      listId: "monthly",
      status: "active" as const,
      source: "silkstart_affirmative",
      observedAt: "2026-11-01T00:00:00.000Z",
    }],
    deliverability: {
      status: "delivered" as const,
      lastDeliveredAt: "2026-11-15T00:00:00.000Z",
      observedAt: "2026-11-15T00:00:00.000Z",
    },
    globalUnsubscribed: false,
    unmatchedCreate: true,
    rawReference: "archive-row-1",
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("generic communications", () => {
  it("lists communication audiences while skipping legacy corpus entities", async () => {
    const database = sqliteDatabase();
    await publishList(database, "monthly", "newsletter_subscriber");
    // Legacy migrated corpus row: a published list entity without the generic
    // communication envelope must not break the whole listing route.
    await database.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson,
         createdAt, updatedAt, createdBy
       ) VALUES (?, ?, ?, ?, 'published', ?, ?, ?, 'test')`,
    ).bind(
      "legacy-newsletter",
      issuer,
      tenantId,
      "lists",
      JSON.stringify({
        name: "WID members newsletter",
        slug: "wid-general-members-list",
        legacyState: "stale_2026_11_10_projection",
      }),
      now,
      now,
    ).run();
    const invalidRows = [
      ["malformed-newsletter", "newsletters", "{"],
      ["array-newsletter", "newsletters", JSON.stringify(["legacy"])],
      ["invalid-relation", "lists", JSON.stringify({
        communication: { relationType: "broadcast" },
      })],
    ] as const;
    for (const [id, collection, dataJson] of invalidRows) {
      await database.prepare(
        `INSERT INTO norm_entity (
           id, issuer, tenantId, collection, status, dataJson,
           createdAt, updatedAt, createdBy
         ) VALUES (?, ?, ?, ?, 'published', ?, ?, ?, 'test')`,
      ).bind(id, issuer, tenantId, collection, dataJson, now, now).run();
    }
    const app = createApp({
      verifier: async () => identity("admin"),
    });
    const response = await request(
      app,
      database,
      "GET",
      "/v1/communications/lists",
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      lists: [
        {
          collection: "communication_lists",
          id: "monthly",
          relationType: "newsletter_subscriber",
          displayName: "monthly",
        },
      ],
    });
  });

  it("lists newsletters without a configured relation type using the default", async () => {
    const database = sqliteDatabase();
    await database.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson,
         createdAt, updatedAt, createdBy
       ) VALUES ('fallback', ?, ?, 'newsletters', 'published', ?, ?, ?, 'test')`,
    ).bind(
      issuer,
      tenantId,
      JSON.stringify({ name: "Fallback newsletter" }),
      now,
      now,
    ).run();
    const app = createApp({
      verifier: async () => identity("admin"),
    });
    const response = await request(
      app,
      database,
      "GET",
      "/v1/communications/lists",
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      lists: [
        {
          collection: "newsletters",
          id: "fallback",
          relationType: "newsletter_subscriber",
          displayName: "Fallback newsletter",
        },
      ],
    });
  });

  it("returns communication_not_found for invalid single-list targets", async () => {
    const database = sqliteDatabase();
    const invalidRows = [
      ["malformed", "{"],
      ["array", JSON.stringify(["legacy"])],
      ["missing-relation", JSON.stringify({ name: "Missing relation" })],
      ["invalid-relation", JSON.stringify({
        communication: { relationType: "broadcast" },
      })],
    ] as const;
    for (const [id, dataJson] of invalidRows) {
      await database.prepare(
        `INSERT INTO norm_entity (
           id, issuer, tenantId, collection, status, dataJson,
           createdAt, updatedAt, createdBy
         ) VALUES (?, ?, ?, 'communication_lists', 'published', ?, ?, ?, 'test')`,
      ).bind(id, issuer, tenantId, dataJson, now, now).run();
    }

    const app = createApp({
      verifier: async () => identity("subscriber"),
    });
    for (const [id] of invalidRows) {
      const response = await request(
        app,
        database,
        "GET",
        `/v1/communications/me/communication_lists/${id}`,
      );
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({
        error: "communication_not_found",
      });
    }
  });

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

  it("requires a tenant administrator to preview or apply an audience migration", async () => {
    const database = sqliteDatabase();
    await publishList(database, "monthly", "newsletter_subscriber");
    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, status, rolesJson,
         createdAt, updatedAt
       ) VALUES ('membership-delegate', ?, 'delegate',
         'delegate@example.com', 'active', '["member","delegate_admin"]', ?, ?)`,
    ).bind(issuer, now, now).run();
    const delegate = createApp({
      verifier: async () => identity("delegate"),
    });
    const response = await request(
      delegate,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "preview", batch: migrationBatch({ records: [migrationRecord()] }) },
    );
    expect(response.status).toBe(403);
  });

  it("previews an authoritative package without writing data", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await publishList(database, "jobs", "jobs_email_subscriber");
    const app = createApp({ verifier: async () => identity("root") });

    const before = await database.prepare(
      `SELECT
         (SELECT COUNT(*) FROM person) AS people,
         (SELECT COUNT(*) FROM person_email) AS emails,
         (SELECT COUNT(*) FROM person_relationship) AS relationships,
         (SELECT COUNT(*) FROM person_evidence) AS evidence,
         (SELECT COUNT(*) FROM person_email_deliverability) AS deliverability`,
    ).first<Record<string, number>>();
    const response = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [
            migrationRecord(),
            migrationRecord({
              externalObjectId: "contact-2",
              email: "jobs-subscriber@example.com",
              rawReference: "archive-row-2",
              relationships: [{
                listCollection: "communication_lists",
                listId: "jobs",
                status: "active" as const,
                source: "silkstart_affirmative",
                observedAt: "2026-11-01T00:00:00.000Z",
              }],
            }),
          ],
        }),
      },
    );
    expect(response.status).toBe(200);
    const job = (await response.json()) as Record<string, unknown>;
    expect(job).toMatchObject({
      status: "preview",
      action: "preview",
      packageId: "frozen-newsletter-package",
      batchKey: "newsletter-2026-12",
    });
    expect(job.preview).toMatchObject({
      packageId: "frozen-newsletter-package",
      packageSha256,
      people: {
        existingUnique: 0,
        unmatchedCreate: 2,
        ambiguousExcluded: 0,
        noEmailExcluded: 0,
      },
      relationships: [
        expect.objectContaining({
          listId: "monthly",
          activate: 1,
        }),
        expect.objectContaining({
          listId: "jobs",
          activate: 1,
        }),
      ],
      deliverability: expect.objectContaining({ delivered: 2 }),
    });
    expect(await database.prepare(
      `SELECT
         (SELECT COUNT(*) FROM person) AS people,
         (SELECT COUNT(*) FROM person_email) AS emails,
         (SELECT COUNT(*) FROM person_relationship) AS relationships,
         (SELECT COUNT(*) FROM person_evidence) AS evidence,
         (SELECT COUNT(*) FROM person_email_deliverability) AS deliverability`,
    ).first<Record<string, number>>()).toEqual(before);
  });

  it("applies a reviewed package idempotently and creates authoritative relationships", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const dispatch = vi.fn(async () => ({}));
    const app = createApp({
      verifier: async () => identity("root"),
      dispatchPersonEmail: dispatch,
    });

    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({ records: [migrationRecord()] }),
      },
    );
    expect(preview.status).toBe(200);
    const previewJob = (await preview.json()) as Record<string, unknown>;
    expect(dispatch).not.toHaveBeenCalled();

    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: previewJob.id },
    );
    expect(applied.status).toBe(202);
    const applyJob = (await applied.json()) as Record<string, unknown>;
    expect(applyJob).toMatchObject({
      status: "completed",
      action: "apply",
      packageId: "frozen-newsletter-package",
    });
    expect(applyJob.details).toMatchObject({ appliedCount: 1, failedCount: 0 });
    expect(dispatch).not.toHaveBeenCalled();

    const relationship = await database.prepare(
      `SELECT r.status, r.source, r.supersededById
       FROM person_relationship r
       JOIN norm_entity e
         ON e.issuer = r.issuer AND e.collection = r.entityCollection
        AND e.id = r.entityId
       WHERE e.id = 'monthly'`,
    ).first<{ status: string; source: string; supersededById: string | null }>();
    expect(relationship).toMatchObject({
      status: "active",
      source: "audience_migration",
      supersededById: null,
    });
    const attributes = await database.prepare(
      `SELECT attributesJson FROM person_relationship
       WHERE source = 'audience_migration'`,
    ).first<{ attributesJson: string }>();
    expect(JSON.parse(attributes!.attributesJson)).toMatchObject({
      packageId: "frozen-newsletter-package",
      packageSha256,
      rawReference: "archive-row-1",
      source: "silkstart_affirmative",
    });
    const deliverability = await database.prepare(
      `SELECT status, source FROM person_email_deliverability`,
    ).first<{ status: string; source: string }>();
    expect(deliverability).toEqual({
      status: "delivered",
      source: "hubspot",
    });
    const emailStatus = await database.prepare(
      `SELECT status FROM person_email WHERE email = 'subscriber@example.com'`,
    ).first<{ status: string }>();
    expect(emailStatus).toEqual({ status: "unverified" });
    const audit = await database.prepare(
      `SELECT action FROM admin_audit WHERE action LIKE 'authoritative%'`,
    ).all<{ action: string }>();
    expect(audit.results.map((row) => row.action)).toEqual([
      "authoritative_audience_migration_applied",
    ]);

    // Re-preview of the same reviewed package returns the stored preview, and
    // a second apply of the same batchKey + package is idempotent.
    const repeatPreview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({ records: [migrationRecord()] }),
      },
    );
    expect(repeatPreview.status).toBe(200);
    expect(((await repeatPreview.json()) as Record<string, unknown>).id).not.toBeNull();
    const repeatApply = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: previewJob.id },
    );
    // Repeated apply of the same reviewed batchKey + packageSha256 is
    // idempotent: it returns the applied job and writes nothing new.
    expect(repeatApply.status).toBe(202);
    await expect((await repeatApply.json()) as Record<string, unknown>)
      .toMatchObject({
        status: "completed",
        action: "apply",
        packageId: "frozen-newsletter-package",
      });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person WHERE source LIKE '%audience_migration'",
    ).first()).toEqual({ count: 1 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_evidence",
    ).first()).toEqual({ count: 1 });
  });

  it("rejects an apply that is not preceded by a current preview", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    const app = createApp({ verifier: async () => identity("root") });
    const missing = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: "00000000-0000-4000-8000-000000000000" },
    );
    expect(missing.status).toBe(404);

    const expired = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: "00000000-0000-4000-8000-000000000016" },
    );
    expect(expired.status).toBe(404);
  });

  it("rejects a bare prepared personId without a hint or coded match reason", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const response = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            personId: "person-1",
            unmatchedCreate: false,
          })],
        }),
      },
    );
    expect(response.status).toBe(400);
  });

  it("holds ambiguous identities out of the apply set", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const sharedDigest = await sha256Base64Url("shared@example.com");
    for (const id of ["person-a", "person-b"]) {
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(id, issuer, tenantId, id, now, now).run();
      await database.prepare(
        `INSERT INTO person_email (
           id, issuer, personId, email, emailDigest, status, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, 'shared@example.com', ?,
           'unverified', 'test', ?, ?)`,
      ).bind(`${id}-email`, issuer, id, sharedDigest, now, now).run();
    }
    const app = createApp({ verifier: async () => identity("root") });
    const response = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            email: "shared@example.com",
            rawReference: "ambiguous-row",
          })],
        }),
      },
    );
    expect(response.status).toBe(200);
    const job = (await response.json()) as Record<string, unknown>;
    expect((job.preview as Record<string, Record<string, number>>).people).toMatchObject({
      existingUnique: 0,
      unmatchedCreate: 0,
      ambiguousExcluded: 1,
    });
    expect((job.preview as { warnings: string[] }).warnings.join(" ")).toContain("ambiguous");

    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    expect(await applied.json() as Record<string, unknown>).toMatchObject({
      status: "completed",
    });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_relationship`,
    ).first()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person`,
    ).first()).toEqual({ count: 2 });
  });

  it("keeps current suppression authoritative over historical activation", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            deliverability: {
              status: "suppressed" as const,
              observedAt: "2026-11-20T00:00:00.000Z",
            },
            globalUnsubscribed: true,
          })],
        }),
      },
    );
    expect(preview.status).toBe(200);
    const job = (await preview.json()) as Record<string, unknown>;
    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    expect(await database.prepare(
      `SELECT r.status FROM person_relationship r
       JOIN norm_entity e
         ON e.issuer = r.issuer AND e.collection = r.entityCollection
        AND e.id = r.entityId
       WHERE e.id = 'monthly'`,
    ).first<{ status: string }>()).toEqual({ status: "suppressed" });
    expect(await database.prepare(
      `SELECT status FROM person_email_deliverability`,
    ).first<{ status: string }>()).toEqual({ status: "suppressed" });
  });

  it("never lets provider delivery verify an email", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            deliverability: {
              status: "delivered" as const,
              lastDeliveredAt: "2026-11-15T00:00:00.000Z",
              observedAt: "2026-11-15T00:00:00.000Z",
            },
          })],
        }),
      },
    );
    const job = (await preview.json()) as Record<string, unknown>;
    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    const deliverability = await database.prepare(
      `SELECT personEmailId FROM person_email_deliverability`,
    ).first<{ personEmailId: string }>();
    expect(deliverability).not.toBeNull();
    expect(await database.prepare(
      `SELECT e.status
       FROM person_email e
       WHERE e.id = ?`,
    ).bind(deliverability!.personEmailId)
      .first<{ status: string }>()).toEqual({ status: "unverified" });
  });

  it("later existing active relationships win over older historical evidence", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('existing-person', ?, ?, 'Existing', 'active', '{}',
         'test', '2026-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    ).bind(issuer, tenantId).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('existing-identifier', ?, 'existing-person', 'silkstart',
         'member-1', 'active', 'test', ?, ?, ?)`,
    ).bind(issuer, now, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('existing-email', ?, 'existing-person',
         'existing@example.com', 'existing-digest', 'unverified', 'test',
         ?, ?)`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('existing-relationship', ?, 'existing-person',
         'newsletter_subscriber', 'communication_lists', 'monthly', 'active',
         '{}', 'test', ?, '2026-12-15T00:00:00.000Z')`,
    ).bind(issuer, now).run();

    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            email: "existing@example.com",
            externalObjectId: "contact-existing",
            personId: undefined,
            identityHints: [{
              namespace: "silkstart",
              externalId: "member-1",
            }],
            relationships: [{
              listCollection: "communication_lists",
              listId: "monthly",
              status: "unsubscribed" as const,
              source: "silkstart_unsubscribe",
              observedAt: "2026-06-01T00:00:00.000Z",
            }],
            unmatchedCreate: false,
            rawReference: "archive-existing",
          })],
        }),
      },
    );
    expect(preview.status).toBe(200);
    const job = (await preview.json()) as Record<string, unknown>;
    expect((job.preview as Record<string, Record<string, number>>).people).toMatchObject({ existingUnique: 1 });
    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    expect(await database.prepare(
      `SELECT status, updatedAt FROM person_relationship
       WHERE id = 'existing-relationship'`,
    ).first<{ status: string; updatedAt: string }>()).toEqual({
      status: "active",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
  });

  it("exports every active consent recipient with identity and delivery labels", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const rows = [
      ["verified-subscriber", "verified", null, "verified"],
      ["delivered-subscriber", "unverified", "delivered", "delivered_by_provider"],
      ["active-consent-subscriber", "unverified", null, "active_consent"],
      ["bounced-subscriber", "unverified", "bounced", null],
      ["suppressed-subscriber", "suppressed", "delivered", null],
      ["undelivered-subscriber", "unverified", null, null],
    ] as const;
    for (const [id, emailStatus, deliverability, basis] of rows) {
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
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId,
           status, attributesJson, source, createdAt, updatedAt
         ) VALUES (?, ?, ?, 'newsletter_subscriber', 'communication_lists',
           'monthly', 'active', '{}', 'test', ?, ?)`,
      ).bind(`${id}-relationship`, issuer, id, now, now).run();
      if (deliverability) {
        await database.prepare(
          `INSERT INTO person_email_deliverability (
             id, issuer, tenantId, personEmailId, channel, status, source,
             lastOutcomeAt, observedAt, sourceReference
           ) VALUES (?, ?, ?, ?, 'communication', ?, 'hubspot', ?, ?, 'archive')`,
        ).bind(
          `${id}-deliverability`,
          issuer,
          tenantId,
          `${id}-email`,
          deliverability,
          now,
          now,
        ).run();
      }
      void basis;
    }

    const response = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/exports" +
        "?listCollection=communication_lists&listId=monthly&relationStatus=active",
    );
    expect(response.status).toBe(200);
    const exportPayload = (await response.json()) as Record<string, unknown>;
    expect(exportPayload.count).toBe(4);
    expect(exportPayload.identityVerifiedCount).toBe(1);
    expect(exportPayload.deliveredByProviderCount).toBe(1);
    expect((exportPayload.recipients as Array<{ personId: string }>).map(
      (recipient: { personId: string }) => recipient.personId,
    ).sort()).toEqual([
      "active-consent-subscriber",
      "delivered-subscriber",
      "undelivered-subscriber",
      "verified-subscriber",
    ]);
    expect((exportPayload.recipients as Array<{ basis: string }>).map(
      (recipient) => recipient.basis,
    ).sort()).toEqual([
      "active_consent",
      "active_consent",
      "delivered_by_provider",
      "verified",
    ]);
    expect(exportPayload.content).toContain("delivered-subscriber@example.com");
    expect(exportPayload.content).not.toContain("bounced-subscriber@example.com");
  });

  it("upgrades a 0.18 database without data or outbound side effects", () => {
    const database = sqliteBeforeAudienceMigration();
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
    const before = database.prepare(
      `SELECT
         (SELECT COUNT(*) FROM person) AS people,
         (SELECT COUNT(*) FROM person_email) AS emails,
         (SELECT COUNT(*) FROM person_relationship) AS relationships,
         (SELECT COUNT(*) FROM person_evidence) AS evidence,
         (SELECT COUNT(*) FROM person_email_outbox) AS outbox`,
    ).get();
    const migration = readFileSync(resolve(
      import.meta.dirname,
      "../migrations/0016_authoritative_audience_migration.sql",
    ), "utf8");
    database.exec(migration);
    expect(database.prepare(
      `SELECT
         (SELECT COUNT(*) FROM person) AS people,
         (SELECT COUNT(*) FROM person_email) AS emails,
         (SELECT COUNT(*) FROM person_relationship) AS relationships,
         (SELECT COUNT(*) FROM person_evidence) AS evidence,
         (SELECT COUNT(*) FROM person_email_outbox) AS outbox`,
    ).get()).toEqual(before);
    expect(database.prepare(
      "SELECT status FROM person_email WHERE id = 'upgrade-email'",
    ).get()).toEqual({ status: "unverified" });
    expect(database.prepare(
      `SELECT COUNT(*) AS count FROM audience_migration_job`,
    ).get()).toEqual({ count: 0 });
    expect(database.prepare(
      `SELECT name FROM sqlite_master WHERE name LIKE 'communication_reconfirmation%'`,
    ).all()).toEqual([]);
    expect(database.prepare(
      `PRAGMA table_info(person_action)`,
    ).all().map((column) => column.name)).not.toContain("campaignId");
  });

  it("refuses the cleanup migration when re-confirmation evidence exists", () => {
    const database = sqliteBeforeAudienceMigration();
    database.prepare(
      `INSERT INTO communication_reconfirmation_campaign (
         id, issuer, tenantId, status, selectionKey, selectionFingerprint,
         sourceSnapshot, selectionJson, targetListsJson, createdBy, createdAt,
         updatedAt, expiresAt
       ) VALUES ('campaign', ?, ?, 'preview', 'key', 'fingerprint', '{}',
         '{}', '[]', 'root', ?, ?, '2030-01-01T00:00:00.000Z')`,
    ).run(issuer, tenantId, now, now);
    const migration = readFileSync(resolve(
      import.meta.dirname,
      "../migrations/0016_authoritative_audience_migration.sql",
    ), "utf8");
    expect(() => database.exec(migration)).toThrow();
    expect(database.prepare(
      `SELECT COUNT(*) AS count FROM communication_reconfirmation_campaign`,
    ).get()).toEqual({ count: 1 });
  });

  it("rejects a multi-list selection payload on the single-action confirm route", async () => {
    const database = sqliteDatabase();
    await publishList(database, "monthly", "newsletter_subscriber");
    const response = await request(
      createApp({ verifier: async () => identity("root") }),
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      {
        token: "AAAA.BBBB",
        selectedRelationshipIds: ["relationship-1"],
        selectionIntent: "update_preferences",
      },
    );
    expect(response.status).toBe(400);
  });

  it("rejects an apply whose email became verified to another person during the preview window", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });

    // A prepared mapping to person-p passes preview: nobody owns the verified
    // email yet.
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('person-p', ?, ?, 'Prepared', 'active', '{}', 'test', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('person-p-identifier', ?, 'person-p', 'silkstart',
         'member-p', 'active', 'test', ?, ?, ?)`,
    ).bind(issuer, now, now, now).run();
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            personId: "person-p",
            identityHints: [{
              namespace: "silkstart",
              externalId: "member-p",
            }],
            email: "victim@example.com",
            unmatchedCreate: false,
            rawReference: "window-row",
          })],
        }),
      },
    );
    expect(preview.status).toBe(200);
    const job = (await preview.json()) as Record<string, unknown>;
    expect((job.preview as Record<string, Record<string, number>>).people)
      .toMatchObject({ existingUnique: 1, ambiguousExcluded: 0 });

    // During the preview window the real address owner signs in and the email
    // becomes IdP-verified to a different person.
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('person-v', ?, ?, 'Victim', 'active', '{}', 'idp', ?, ?)`,
    ).bind(issuer, tenantId, now, now).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, verifiedAt,
         source, createdAt, updatedAt
       ) VALUES ('victim-email', ?, 'person-v', 'victim@example.com', ?,
         'verified', ?, 'idp', ?, ?)`,
    ).bind(
      issuer,
      await sha256Base64Url("victim@example.com"),
      now,
      now,
      now,
    ).run();

    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    const applyJob = (await applied.json()) as Record<string, unknown>;
    expect(applyJob).toMatchObject({ status: "failed" });
    expect(applyJob.details).toMatchObject({
      appliedCount: 0,
      failedCount: 1,
    });

    // The address verified to person-v was never attached to person-p and
    // never enters the recipient export.
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_email
       WHERE personId = 'person-p' AND emailDigest = ?`,
    ).bind(await sha256Base64Url("victim@example.com"))
      .first<{ count: number }>()).toEqual({ count: 0 });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_email_deliverability`,
    ).first<{ count: number }>()).toEqual({ count: 0 });
    const exported = await request(
      app,
      database,
      "GET",
      "/v1/admin/communications/exports" +
        "?listCollection=communication_lists&listId=monthly&relationStatus=active",
    );
    const exportPayload = (await exported.json()) as { content: string };
    expect(exportPayload.content).not.toContain("victim@example.com");
  });

  it("rejects duplicate rawReference values that would collapse distinct contacts", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const response = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [
            migrationRecord({
              externalObjectId: "contact-1",
              email: "first@example.com",
              rawReference: "shared-row",
            }),
            migrationRecord({
              externalObjectId: "contact-2",
              email: "second@example.com",
              rawReference: "shared-row",
            }),
          ],
        }),
      },
    );
    expect(response.status).toBe(400);
    // Nothing was previewed or written: the rejection happened at validation.
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM audience_migration_job`,
    ).first<{ count: number }>()).toEqual({ count: 0 });
  });

  it("applies two distinct unmatched contacts independently", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [
            migrationRecord({
              externalObjectId: "contact-1",
              email: "first@example.com",
              rawReference: "row-1",
            }),
            migrationRecord({
              externalObjectId: "contact-2",
              email: "second@example.com",
              rawReference: "row-2",
            }),
          ],
        }),
      },
    );
    expect(preview.status).toBe(200);
    const job = (await preview.json()) as Record<string, unknown>;
    expect((job.preview as Record<string, Record<string, number>>).people)
      .toMatchObject({ unmatchedCreate: 2 });
    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    expect((await applied.json()) as Record<string, unknown>)
      .toMatchObject({ status: "completed" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person
       WHERE source LIKE '%audience_migration'`,
    ).first<{ count: number }>()).toEqual({ count: 2 });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_evidence`,
    ).first<{ count: number }>()).toEqual({ count: 2 });
  });

  it("re-adopts a partially applied unmatched person on retry instead of colliding", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });
    const preview = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          records: [migrationRecord({
            externalObjectId: "contact-1",
            email: "retry@example.com",
            rawReference: "retry-row",
          })],
        }),
      },
    );
    const job = (await preview.json()) as Record<string, unknown>;

    // Simulate a crash after person creation but before the evidence row: a
    // partial record with the person but no evidence and no relationship.
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('partial-person', ?, ?, 'Retry', 'active', ?, 'hubspot_audience_migration', ?, ?)`,
    ).bind(
      issuer,
      tenantId,
      JSON.stringify({
        unmatchedCreate: true,
        packageId: "frozen-newsletter-package",
        packageSha256,
        batchKey: "newsletter-2026-12",
        rawReference: "retry-row",
      }),
      now,
      now,
    ).run();
    await database.prepare(
      `INSERT INTO person_email (
         id, issuer, personId, email, emailDigest, status, source,
         createdAt, updatedAt
       ) VALUES ('partial-email', ?, 'partial-person', 'retry@example.com',
         ?, 'unverified', 'hubspot_audience_migration', ?, ?)`,
    ).bind(issuer, await sha256Base64Url("retry@example.com"), now, now).run();

    const applied = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: job.id },
    );
    expect(applied.status).toBe(202);
    expect((await applied.json()) as Record<string, unknown>)
      .toMatchObject({ status: "completed" });
    // The retry adopted the partially applied person; no duplicate person was
    // created and the relationship landed on that person.
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person
       WHERE source LIKE '%audience_migration'`,
    ).first<{ count: number }>()).toEqual({ count: 1 });
    expect(await database.prepare(
      `SELECT personId FROM person_relationship
       WHERE source = 'audience_migration'`,
    ).first<{ personId: string }>()).toEqual({ personId: "partial-person" });
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person_evidence`,
    ).first<{ count: number }>()).toEqual({ count: 1 });
  });

  it("never adopts another batch's person when a rawReference is reused across batches", async () => {
    const database = sqliteDatabase();
    await seedAdmin(database);
    await publishList(database, "monthly", "newsletter_subscriber");
    const app = createApp({ verifier: async () => identity("root") });

    // Batch A applies one unmatched contact with rawReference row-1.
    const previewA = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          batchKey: "batch-a",
          records: [migrationRecord({
            externalObjectId: "contact-1",
            email: "first@example.com",
            rawReference: "row-1",
          })],
        }),
      },
    );
    const jobA = (await previewA.json()) as Record<string, unknown>;
    const appliedA = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: jobA.id },
    );
    expect(appliedA.status).toBe(202);
    const firstHolder = await database.prepare(
      `SELECT personId FROM person_email
       WHERE email = 'first@example.com'`,
    ).first<{ personId: string }>();

    // Batch B of the same package reuses rawReference row-1 for a different
    // contact. Its partial-retry anchor must not adopt batch A's person.
    const previewB = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      {
        action: "preview",
        batch: migrationBatch({
          batchKey: "batch-b",
          records: [migrationRecord({
            externalObjectId: "contact-2",
            email: "second@example.com",
            rawReference: "row-1",
          })],
        }),
      },
    );
    expect(previewB.status).toBe(200);
    const jobB = (await previewB.json()) as Record<string, unknown>;
    const appliedB = await request(
      app,
      database,
      "POST",
      "/v1/admin/audience-migrations",
      { action: "apply", previewId: jobB.id },
    );
    expect(appliedB.status).toBe(202);
    expect((await appliedB.json()) as Record<string, unknown>)
      .toMatchObject({ status: "completed" });

    const secondHolder = await database.prepare(
      `SELECT personId FROM person_email
       WHERE email = 'second@example.com'`,
    ).first<{ personId: string }>();
    expect(secondHolder!.personId).not.toEqual(firstHolder!.personId);
    expect(await database.prepare(
      `SELECT COUNT(*) AS count FROM person
       WHERE source LIKE '%audience_migration'`,
    ).first<{ count: number }>()).toEqual({ count: 2 });
  });

  it("keeps a consumed single-use action single-use", async () => {
    const database = sqliteDatabase();
    await publishList(database, "monthly", "newsletter_subscriber");
    const dispatchPersonEmail = vi.fn(async () => ({}));
    const app = createApp({
      verifier: async () => identity("subscriber"),
      dispatchPersonEmail,
    });
    const requested = await request(
      app,
      database,
      "POST",
      "/v1/communications/me/communication_lists/monthly",
      {},
    );
    expect(requested.status).toBe(202);
    const token = tokenFrom(dispatchPersonEmail);
    const first = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      { token },
    );
    expect(first.status).toBe(200);
    const second = await request(
      app,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      { token },
    );
    expect(second.status).toBe(400);
  });

  it("flushes outbox rows without campaign tables", async () => {
    const database = sqliteDatabase();
    const dispatchPersonEmail = vi.fn(async () => ({}));
    await flushPersonEmailOutbox(
      environment(database) as unknown as AppBindings,
      { dispatchEmail: dispatchPersonEmail },
    );
    expect(dispatchPersonEmail).not.toHaveBeenCalled();
  });
});

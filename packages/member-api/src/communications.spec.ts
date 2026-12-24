import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedIdentity } from "./auth.js";
import type { PersonEmailDispatchMessage } from "./audience.js";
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
    const confirmed = await request(
      subscriber,
      database,
      "POST",
      "/v1/engagement/actions/confirm",
      { token: tokenFrom(dispatchPersonEmail) },
    );
    expect(confirmed.status).toBe(200);
    const reimported = await request(
      app,
      database,
      "POST",
      "/v1/admin/evidence-imports",
      base,
    );
    expect(reimported.status).toBe(202);
    expect(await database.prepare(
      `SELECT r.status
       FROM person_relationship r
       JOIN person_email e
         ON e.issuer = r.issuer AND e.personId = r.personId
       WHERE e.email = 'suppressed@example.com'`,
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
});

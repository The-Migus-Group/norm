import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedIdentity } from "./auth.js";
import { createApp } from "./worker.js";

// A D1-shaped adapter over a real SQLite database. The admin review routes
// depend on trigger-enforced invariants and on batch atomicity, neither of
// which a hand-written query mock would reproduce faithfully.
function sqliteDatabase(options: { through?: string } = {}) {
  const database = new DatabaseSync(":memory:");
  const migrations = resolve(import.meta.dirname, "../migrations");
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    if (options.through && file > options.through) continue;
    database.exec(readFileSync(resolve(migrations, file), "utf8"));
  }
  // The migration under test is applied after the caller seeds earlier state.
  const applyMigration = (file: string) =>
    database.exec(readFileSync(resolve(migrations, file), "utf8"));
  const wrap = (sql: string) => {
    let parameters: SQLInputValue[] = [];
    const statement = {
      bind(...values: SQLInputValue[]) {
        parameters = values;
        return statement;
      },
      async first<T>() {
        const row = database.prepare(sql).get(...parameters) as T | undefined;
        return row ?? null;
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
          results.push(await (statement as unknown as { run(): Promise<D1Result<T>> }).run());
        }
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    async exec() {
      return { count: 0, duration: 0 } as D1ExecResult;
    },
    applyMigration,
  } as unknown as D1Database & { applyMigration(file: string): void };
}

const ISSUER = "https://idp.example.com";
const ORIGIN = "http://localhost:8787";
const ROOT = "root-subject";
const DELEGATE = "delegate-subject";
const MEMBER = "member-subject";

function identity(subject: string): VerifiedIdentity {
  return { sub: subject, email: `${subject}@example.com` };
}

function env(database: D1Database, overrides: Record<string, unknown> = {}) {
  return {
    APP_DB: database,
    BUILD_VERSION: "test",
    ENVIRONMENT: "development",
    IDP_ISSUER: ISSUER,
    IDP_CLIENT_ID: "test-client",
    TENANT_ID: "example",
    MEMBER_API_ORIGIN: ORIGIN,
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
    ALLOWED_ORIGINS: "http://localhost:5173",
    MEMBER_API_IP_RATE_LIMIT: { async limit() { return { success: true }; } } as RateLimit,
    MEMBER_API_RATE_LIMIT: { async limit() { return { success: true }; } } as RateLimit,
    INTERNAL_IDENTITY_SECRET: "0123456789abcdef0123456789abcdef",
    ...overrides,
  } as unknown as Env;
}

function seedMember(
  database: D1Database,
  subject: string,
  options: {
    status?: string;
    roles?: string[];
    identityKind?: "human" | "shared";
    email?: string | null;
    profile?: Record<string, string | number | null>;
  } = {},
) {
  const now = "2026-01-01T00:00:00.000Z";
  const roles = options.roles ?? ["member"];
  database.prepare(
    `INSERT INTO membership (
       id, issuer, subject, identityEmail, identityDisplayName, status, rolesJson,
       identityKind, createdAt, updatedAt
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    `member-${subject}`,
    ISSUER,
    subject,
    options.email === undefined ? `${subject}@example.com` : options.email,
    subject,
    options.status ?? "active",
    JSON.stringify(roles),
    options.identityKind ?? "human",
    now,
    now,
  ).run();
  if (options.profile) {
    const columns = Object.keys(options.profile);
    database.prepare(
      `INSERT INTO member_profile (issuer, subject, ${columns.join(", ")},
       affiliationsJson, createdAt, updatedAt)
       VALUES (?, ?, ${columns.map(() => "?").join(", ")}, '[]', ?, ?)`,
    ).bind(ISSUER, subject, ...Object.values(options.profile), now, now).run();
  }
}

async function listDirectory(
  instance: ReturnType<typeof createApp>,
  database: D1Database,
) {
  const response = await request(instance, database, "GET", "/v1/members");
  expect(response.status).toBe(200);
  const body = await response.json() as { members: Array<{ subject: string }> };
  return body.members.map((member) => member.subject).sort();
}

function request(
  app: ReturnType<typeof createApp>,
  database: D1Database,
  method: string,
  path: string,
  body?: unknown,
) {
  return app.request(`${ORIGIN}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  }, env(database));
}

describe("administrative member review", () => {
  async function fixture(options: {
    actor?: VerifiedIdentity;
    dispatchEmail?: NonNullable<Parameters<typeof createApp>[0]>["dispatchEmail"];
  } = {}) {
    const database = sqliteDatabase();
    seedMember(database, ROOT, { roles: ["member", "tenant_admin"] });
    seedMember(database, DELEGATE, { roles: ["member", "delegate_admin"] });
    seedMember(database, MEMBER, {
      profile: {
        country: "Canada",
        state: "Alberta",
        employer: "Norm",
        primaryAffiliation: "Calgary",
      },
    });
    seedMember(database, "other-subject", {
      profile: {
        country: "Canada",
        state: "Ontario",
        employer: null,
        primaryAffiliation: "Toronto",
      },
    });
    seedMember(database, "bare-subject");
    const instance = createApp({
      verifier: async () => options.actor ?? identity(ROOT),
      dispatchEmail: options.dispatchEmail,
    });
    return { database, instance };
  }

  it("filters members by status, country, and state on the server", async () => {
    const { database, instance } = await fixture();
    const subjects = async (query: string) => {
      const response = await request(instance, database, "GET", `/v1/admin/members${query}`);
      expect(response.status).toBe(200);
      const body = await response.json() as { members: Array<{ subject: string; state: string | null }> };
      return body.members.map((member) => member.subject);
    };

    expect(await subjects("?status=active&country=Canada&state=Alberta")).toEqual([MEMBER]);
    expect(await subjects("?state=Ontario")).toEqual(["other-subject"]);
    // Seeded rows share a timestamp, so tie-break order is not meaningful.
    expect((await subjects("?country=Canada")).sort()).toEqual(
      [MEMBER, "other-subject"].sort(),
    );
    // Members without a profile row or with a NULL value never match a filter,
    // so an exact match yields only the rows that store that value.
    expect(await subjects("?state=Alberta")).toEqual([MEMBER]);
    expect(await subjects("?state=Nomatch")).toEqual([]);
    // An empty filter value is rejected rather than treated as "no filter";
    // the SDK omits empty values, so clients send nothing instead.
    expect((await request(instance, database, "GET", "/v1/admin/members?state=")).status).toBe(400);
    expect((await request(instance, database, "GET", "/v1/admin/members?country=")).status).toBe(400);
    expect(await subjects("")).toHaveLength(5);

    const unfiltered = await request(instance, database, "GET", "/v1/admin/members");
    const body = await unfiltered.json() as {
      members: Array<{ subject: string; state: string | null }>;
    };
    expect(body.members.find((member) => member.subject === MEMBER)?.state).toBe("Alberta");
    expect(body.members.find((member) => member.subject === "bare-subject")?.state).toBeNull();

    const invalid = await request(instance, database, "GET", "/v1/admin/members?state=" + "x".repeat(101));
    expect(invalid.status).toBe(400);
  });

  it("searches all requested fields and returns counts, summaries, and country facets", async () => {
    const { database, instance } = await fixture();
    seedMember(database, "expired-subject", { status: "expired" });
    seedMember(database, "disabled-subject", { status: "disabled" });
    seedMember(database, "other-tenant", {
      profile: { country: "Atlantis", directoryListing: 1 },
    });
    database.prepare("UPDATE membership SET issuer = ? WHERE subject = ?")
      .bind("https://other-issuer.example.com", "other-tenant").run();
    database.prepare("UPDATE member_profile SET issuer = ? WHERE subject = ?")
      .bind("https://other-issuer.example.com", "other-tenant").run();
    database.prepare("UPDATE member_profile SET jobTitle = 'Principal Engineer' WHERE subject = ?")
      .bind(MEMBER).run();
    seedMember(database, "employer-only", { profile: { employer: "Northwind" } });

    for (const [subject, query] of [
      [MEMBER, "MEMBER-SUBJ"],
      ["other-subject", "OTHER-SUBJECT@EXA"],
      ["employer-only", "NORTHWI"],
    ] as const) {
      const response = await request(
        instance, database, "GET", `/v1/admin/members?q=${encodeURIComponent(query)}`,
      );
      expect(response.status).toBe(200);
      const body = await response.json() as { members: Array<{ subject: string }>; totalCount: number };
      expect(body.members.map((member) => member.subject)).toEqual([subject]);
      expect(body.totalCount).toBe(1);
    }
    const title = await request(instance, database, "GET", "/v1/admin/members?q=norm");
    await expect(title.json()).resolves.toMatchObject({
      members: [{ subject: MEMBER }],
      totalCount: 1,
    });
    const subject = await request(instance, database, "GET", "/v1/admin/members?q=bare-sub");
    await expect(subject.json()).resolves.toMatchObject({
      members: [{ subject: "bare-subject" }],
      totalCount: 1,
    });
    const literal = await request(
      instance, database, "GET", `/v1/admin/members?q=${encodeURIComponent('"100%"')}`,
    );
    expect(literal.status).toBe(200);
    await expect(literal.json()).resolves.toMatchObject({ members: [], totalCount: 0 });

    for (const query of ["?limit=1", "?country=Canada"]) {
      const response = await request(instance, database, "GET", `/v1/admin/members${query}`);
      const body = await response.json() as { members: unknown[]; totalCount: number; nextCursor: string | null };
      expect(body.totalCount).toBe(query === "?limit=1" ? 8 : 2);
      if (query === "?limit=1") {
        expect(body.nextCursor).not.toBeNull();
        const next = await request(
          instance, database, "GET", `/v1/admin/members?limit=1&cursor=${body.nextCursor}`,
        );
        await expect(next.json()).resolves.toMatchObject({ totalCount: 8 });
      } else {
        expect(body.nextCursor).toBeNull();
      }
    }
    const summary = await request(instance, database, "GET", "/v1/admin/members/summary");
    await expect(summary.json()).resolves.toEqual({
      total: 8, pending: 0, active: 6, expired: 1, disabled: 1,
    });
    const denied = createApp({ verifier: async () => identity(MEMBER) });
    expect((await request(denied, database, "GET", "/v1/admin/members/summary")).status).toBe(403);

    database.prepare("UPDATE member_profile SET jobTitle = 'Principal Engineer' WHERE subject = ?")
      .bind(MEMBER).run();
    const job = await request(instance, database, "GET", "/v1/admin/members?q=engineer");
    await expect(job.json()).resolves.toMatchObject({ members: [{ subject: MEMBER }], totalCount: 1 });

    database.prepare("UPDATE member_profile SET directoryListing = 1 WHERE subject = ?")
      .bind(MEMBER).run();
    const memberApp = createApp({ verifier: async () => identity(MEMBER) });
    const directory = await request(memberApp, database, "GET", "/v1/members?q=member-subj");
    const directoryBody = await directory.json();
    expect(directoryBody).toMatchObject({
      members: [{ subject: MEMBER }], totalCount: 1,
    });
    expect(JSON.stringify(directoryBody)).not.toContain("@example.com");
    const facets = await request(memberApp, database, "GET", "/v1/members/facets?field=country");
    await expect(facets.json()).resolves.toEqual({
      field: "country", values: [{ value: "Canada", count: 1 }],
    });
    expect((await request(memberApp, database, "GET", "/v1/members/facets?field=email")).status).toBe(400);
  });

  it("lets an ordinary active member list active directory projections", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });
    // Consent is stored as an explicit opt-in, so the listed member opts in
    // here rather than relying on the fixture default.
    database.prepare("UPDATE member_profile SET directoryListing = 1 WHERE subject = ?")
      .bind(MEMBER).run();
    // These consent too, so their exclusion below is caused by their
    // membership status rather than by a missing consent flag.
    seedMember(database, "expired-subject", {
      status: "expired",
      profile: {
        country: "Canada",
        state: "Quebec",
        primaryAffiliation: "Montreal",
        directoryListing: 1,
      },
    });
    seedMember(database, "disabled-subject", {
      status: "disabled",
      profile: {
        country: "Canada",
        state: "Nova Scotia",
        primaryAffiliation: "Halifax",
        directoryListing: 1,
      },
    });

    const response = await request(instance, database, "GET", "/v1/members");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      members: Array<Record<string, unknown>>;
      nextCursor: string | null;
    };
    expect(body.nextCursor).toBeNull();
    const subjects = body.members.map((member) => member.subject).sort();
    expect(subjects).toEqual([MEMBER]);
    expect(subjects).not.toContain("expired-subject");
    expect(subjects).not.toContain("disabled-subject");

    const member = body.members.find((entry) => entry.subject === MEMBER);
    expect(member).toMatchObject({
      subject: MEMBER,
      displayName: MEMBER,
      country: "Canada",
      state: "Alberta",
      employer: "Norm",
      primaryAffiliation: "Calgary",
      affiliations: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(member).not.toHaveProperty("email");
    expect(member).not.toHaveProperty("status");
    expect(member).not.toHaveProperty("roles");
    expect(member).not.toHaveProperty("rolesJson");
  });

  it("filters the member directory server-side", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });
    for (const subject of [MEMBER, "other-subject"]) {
      database.prepare("UPDATE member_profile SET directoryListing = 1 WHERE subject = ?")
        .bind(subject).run();
    }

    const response = await request(
      instance,
      database,
      "GET",
      "/v1/members?country=Canada&state=Alberta&primaryAffiliation=Calgary",
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      members: [
        {
          subject: MEMBER,
          country: "Canada",
          state: "Alberta",
          primaryAffiliation: "Calgary",
        },
      ],
      nextCursor: null,
    });

    const search = await request(instance, database, "GET", "/v1/members?q=Toronto");
    expect(search.status).toBe(200);
    const searchBody = await search.json() as {
      members: Array<{ subject: string }>;
    };
    expect(searchBody.members.map((member) => member.subject)).toEqual(["other-subject"]);

    expect((await request(instance, database, "GET", "/v1/members?state=")).status).toBe(400);
  });

  it("lets a member read and update listing consent on their own profile", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });

    // Unlisted by default, and reported as an explicit false.
    const before = await request(instance, database, "GET", "/v1/account/me");
    expect(before.status).toBe(200);
    await expect(before.json()).resolves.toMatchObject({
      profile: { directoryListing: false, country: "Canada" },
    });
    expect(await listDirectory(instance, database)).toEqual([]);

    const optedIn = await request(
      instance, database, "PATCH", "/v1/account/me", { directoryListing: true },
    );
    expect(optedIn.status).toBe(200);
    await expect(optedIn.json()).resolves.toMatchObject({
      directoryListing: true,
      country: "Canada",
      employer: "Norm",
    });
    expect(await listDirectory(instance, database)).toEqual([MEMBER]);

    // Turning it off later withdraws consent and removes the entry.
    const withdrawn = await request(
      instance, database, "PATCH", "/v1/account/me", { directoryListing: false },
    );
    expect(withdrawn.status).toBe(200);
    await expect(withdrawn.json()).resolves.toMatchObject({ directoryListing: false });
    expect(await listDirectory(instance, database)).toEqual([]);

    // An unrelated update must not grant or alter consent.
    database.prepare("UPDATE member_profile SET directoryListing = 1 WHERE subject = ?")
      .bind(MEMBER).run();
    const renamed = await request(
      instance, database, "PATCH", "/v1/account/me", { preferredName: "New Name" },
    );
    expect(renamed.status).toBe(200);
    await expect(renamed.json()).resolves.toMatchObject({
      preferredName: "New Name",
      directoryListing: true,
    });
    expect(await listDirectory(instance, database)).toEqual([MEMBER]);
  });

  it("derives newsletter state and rejects client writes to its profile projection", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });
    await database.prepare(
      "UPDATE member_profile SET newsletter = 1 WHERE subject = ?",
    ).bind(MEMBER).run();

    const stale = await request(instance, database, "GET", "/v1/account/me");
    await expect(stale.json()).resolves.toMatchObject({
      profile: { newsletter: false },
    });
    expect((await request(
      instance,
      database,
      "PATCH",
      "/v1/account/me",
      { newsletter: true },
    )).status).toBe(400);
    expect(await database.prepare(
      "SELECT newsletter FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).first()).toEqual({ newsletter: 1 });

    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('member-person', ?, 'example', 'Member', 'active', '{}',
         'test', ?, ?)`,
    ).bind(ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         verifiedAt, createdAt, updatedAt
       ) VALUES ('member-identity', ?, 'member-person', 'idp', ?, 'active',
         'test', ?, ?, ?)`,
    ).bind(ISSUER, MEMBER, now, now, now).run();
    await database.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson, createdAt,
         updatedAt, createdBy
       ) VALUES ('weekly', ?, 'example', 'newsletters', 'published', '{}',
         ?, ?, 'test')`,
    ).bind(ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('member-newsletter', ?, 'member-person',
         'newsletter_subscriber', 'newsletters', 'weekly', 'active', '{}',
         'legacy_stale_projection', ?, ?)`,
    ).bind(ISSUER, now, now).run();

    const derived = await request(instance, database, "GET", "/v1/account/me");
    await expect(derived.json()).resolves.toMatchObject({
      profile: { newsletter: true },
    });
    await database.prepare(
      "DELETE FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).run();
    const selfUpdated = await request(
      instance,
      database,
      "PATCH",
      "/v1/account/me",
      { employer: "Updated" },
    );
    expect(selfUpdated.status).toBe(200);
    expect(await database.prepare(
      "SELECT newsletter FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).first()).toEqual({ newsletter: 1 });

    await database.prepare(
      "DELETE FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).run();
    const admin = createApp({ verifier: async () => identity(ROOT) });
    const corrected = await request(
      admin,
      database,
      "PATCH",
      `/v1/admin/members/${MEMBER}`,
      { country: "Canada" },
    );
    expect(corrected.status).toBe(200);
    expect(await database.prepare(
      "SELECT newsletter FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).first()).toEqual({ newsletter: 1 });
  });

  it("rejects non-boolean listing consent on profiles", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });

    // A valid boolean is accepted first, so the rejections below are caused by
    // the value and not by an unrelated validation failure.
    expect((await request(
      instance, database, "PATCH", "/v1/account/me", { directoryListing: true },
    )).status).toBe(200);

    for (const value of ["true", 1, null, "yes"]) {
      const rejected = await request(
        instance, database, "PATCH", "/v1/account/me", { directoryListing: value },
      );
      expect(rejected.status, String(value)).toBe(400);
      // A rejected update leaves the previously stored consent untouched.
      await expect(database.prepare(
        "SELECT directoryListing FROM member_profile WHERE subject = ?",
      ).bind(MEMBER).first()).resolves.toEqual({ directoryListing: 1 });
    }
  });

  it("requires listing consent to be stated explicitly on an application", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const database = sqliteDatabase();
    let current = identity("fresh-applicant");
    const instance = createApp({ verifier: async () => current });
    const submit = (subject: string, extra: Record<string, unknown>) => {
      current = identity(subject);
      return instance.request(
        "http://localhost:8787/v1/membership/applications",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.10" },
          body: JSON.stringify({
            firstName: "Applicant", lastName: "One", email: current.email,
            country: "Canada", jobBoardEmail: false, newsletterRequested: false,
            termsAccepted: true, privacyAccepted: true, ...extra,
          }),
        },
        env(database),
      );
    };

    // The body is otherwise a valid application, so a rejection below can only
    // be caused by the directoryListing value itself.
    expect((await submit("valid-choice", { directoryListing: true })).status).toBe(202);

    // Omitting the field is not an implicit opt-in or opt-out; it is invalid.
    expect((await submit("fresh-applicant", {})).status).toBe(400);

    for (const value of ["true", 1, "yes"]) {
      expect((await submit(`invalid-${String(value)}`, { directoryListing: value })).status)
        .toBe(400);
    }
    await expect(database.prepare(
      "SELECT COUNT(*) AS count FROM membership_application",
    ).first()).resolves.toEqual({ count: 1 });

    // An explicit choice, either way, is stored for approval to carry over.
    // Each choice needs its own applicant, because a subject holds one
    // application at a time.
    expect((await submit("stated-false", { directoryListing: false })).status).toBe(202);
    const stored = await database.prepare(
      "SELECT subject, payloadJson FROM membership_application",
    ).all<{ subject: string; payloadJson: string }>();
    expect(Object.fromEntries(stored.results.map((row) => [
      row.subject, JSON.parse(row.payloadJson).directoryListing,
    ]))).toEqual({ "stated-false": false, "valid-choice": true });
  });

  it("round-trips the optional profile detail fields", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });

    // Unset fields read back as null rather than as an empty string.
    const before = await request(instance, database, "GET", "/v1/account/me");
    await expect(before.json()).resolves.toMatchObject({
      profile: { jobTitle: null, city: null, bio: null },
    });

    const saved = await request(instance, database, "PATCH", "/v1/account/me", {
      jobTitle: "Lead Architect", city: "San Francisco", bio: "Identity professional.",
    });
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({
      jobTitle: "Lead Architect",
      city: "San Francisco",
      bio: "Identity professional.",
      country: "Canada",
    });

    // A later update that omits the fields keeps them; an explicit null clears
    // one of them without touching the others.
    await request(instance, database, "PATCH", "/v1/account/me", { employer: "New Employer" });
    const kept = await request(instance, database, "GET", "/v1/account/me");
    await expect(kept.json()).resolves.toMatchObject({
      profile: { jobTitle: "Lead Architect", city: "San Francisco", employer: "New Employer" },
    });
    const cleared = await request(instance, database, "PATCH", "/v1/account/me", { bio: null });
    await expect(cleared.json()).resolves.toMatchObject({ bio: null, city: "San Francisco" });

    // Wrong types and over-length values are rejected and change nothing.
    expect((await request(
      instance, database, "PATCH", "/v1/account/me", { bio: "x".repeat(2001) },
    )).status).toBe(400);
    expect((await request(
      instance, database, "PATCH", "/v1/account/me", { jobTitle: 42 },
    )).status).toBe(400);
    await expect(database.prepare(
      "SELECT jobTitle, city, bio FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).first()).resolves.toEqual({
      jobTitle: "Lead Architect", city: "San Francisco", bio: null,
    });
  });

  it("records privacy preferences on the member's own account", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });

    // Nothing is recorded until the member states a preference.
    const before = await request(instance, database, "GET", "/v1/account/me");
    await expect(before.json()).resolves.toMatchObject({
      profile: {
        globalPrivacyControl: false, doNotSellOrShare: false, marketingConsent: false,
      },
    });

    const set = await request(instance, database, "PATCH", "/v1/account/me", {
      globalPrivacyControl: true, doNotSellOrShare: true,
    });
    expect(set.status).toBe(200);
    await expect(set.json()).resolves.toMatchObject({
      globalPrivacyControl: true, doNotSellOrShare: true,
      // Omitted preferences keep their stored value.
      marketingConsent: false,
      country: "Canada",
    });

    // A partial update changes only what it names.
    const partial = await request(instance, database, "PATCH", "/v1/account/me", {
      marketingConsent: true,
    });
    await expect(partial.json()).resolves.toMatchObject({
      globalPrivacyControl: true, doNotSellOrShare: true, marketingConsent: true,
    });

    // A signal can be withdrawn with an explicit false.
    const withdrawn = await request(instance, database, "PATCH", "/v1/account/me", {
      marketingConsent: false,
    });
    await expect(withdrawn.json()).resolves.toMatchObject({ marketingConsent: false });
    await expect(database.prepare(
      "SELECT globalPrivacyControl, doNotSellOrShare, marketingConsent FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).first()).resolves.toEqual({
      globalPrivacyControl: 1, doNotSellOrShare: 1, marketingConsent: 0,
    });

    // Only real booleans are accepted, and a rejected update changes nothing.
    for (const value of ["true", 1, null, "1"]) {
      expect((await request(
        instance, database, "PATCH", "/v1/account/me", { globalPrivacyControl: value },
      )).status, String(value)).toBe(400);
    }
    await expect(database.prepare(
      "SELECT globalPrivacyControl FROM member_profile WHERE subject = ?",
    ).bind(MEMBER).first()).resolves.toEqual({ globalPrivacyControl: 1 });

    // A privacy signal is the member's own statement. Even an administrator
    // cannot record one on a member's behalf: the request is made as a real
    // administrator so the body is actually parsed and rejected.
    const asAdmin = await fixture({ actor: identity(ROOT) });
    const tampered = await request(
      asAdmin.instance, asAdmin.database, "PATCH", "/v1/admin/members/other-subject",
      { globalPrivacyControl: true },
    );
    expect(tampered.status).toBe(400);
    // A legitimate administrative correction still works on the same route.
    expect((await request(
      asAdmin.instance, asAdmin.database, "PATCH", "/v1/admin/members/other-subject",
      { employer: "Corrected Employer" },
    )).status).toBe(200);
    await expect(asAdmin.database.prepare(
      "SELECT globalPrivacyControl FROM member_profile WHERE subject = 'other-subject'",
    ).first()).resolves.toEqual({ globalPrivacyControl: 0 });
  });

  it("exports only the caller's own data", async () => {
    const { database, instance } = await fixture({ actor: identity(MEMBER) });
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt
       ) VALUES ('application-mine', ?, ?, 'member-subject@example.com', ?, 'approved', ?, ?)`,
    ).bind(ISSUER, MEMBER, JSON.stringify({
      firstName: "Member", lastName: "One", country: "Canada", bio: "My own answer",
    }), now, now).run();
    // Another member's application and an internal audit record must not appear.
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt
       ) VALUES ('application-other', ?, 'other-subject', 'other@example.com', ?, 'pending', ?, ?)`,
    ).bind(ISSUER, JSON.stringify({ firstName: "Someone", lastName: "Else" }), now, now).run();
    database.prepare(
      `INSERT INTO admin_audit (id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt)
       VALUES ('audit-1', ?, ?, 'member_updated', ?, '{"note":"internal-review-note"}', ?)`,
    ).bind(ISSUER, ROOT, MEMBER, now).run();

    const response = await request(instance, database, "GET", "/v1/account/me/export");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json() as Record<string, unknown>;

    expect(body.membership).toEqual({
      status: "active", roles: ["member"], version: 1, createdAt: now, updatedAt: now,
    });
    expect(body.application).toMatchObject({
      status: "approved",
      submittedAt: now,
      payload: { firstName: "Member", bio: "My own answer" },
    });
    expect(body.profile).toMatchObject({
      country: "Canada", employer: "Norm", directoryListing: false,
      globalPrivacyControl: false, doNotSellOrShare: false, marketingConsent: false,
    });
    expect(typeof body.exportedAt).toBe("string");

    // Nothing about any other member, and no internal review records.
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("Someone Else");
    expect(serialized).not.toContain("other@example.com");
    expect(serialized).not.toContain("application-other");
    expect(serialized).not.toContain("internal-review-note");
    expect(serialized).not.toContain("root-subject");
    // Identity-provider data and administrative audit are not part of this export.
    expect(body).not.toHaveProperty("identity");
    expect(body).not.toHaveProperty("audit");
  });

  it("rejects an export without any membership record and allows it otherwise", async () => {
    const unknown = await fixture({ actor: identity("unknown-subject") });
    const denied = await request(unknown.instance, unknown.database, "GET", "/v1/account/me/export");
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toEqual({ error: "membership_not_found" });

    // A data export is a right of access, so an expired member can still export.
    const expired = await fixture({ actor: identity("expired-subject") });
    seedMember(expired.database, "expired-subject", { status: "expired" });
    const exported = await request(expired.instance, expired.database, "GET", "/v1/account/me/export");
    expect(exported.status).toBe(200);
    await expect(exported.json()).resolves.toMatchObject({
      membership: { status: "expired" },
      application: null,
      profile: { jobTitle: null, directoryListing: false },
    });

    // A pending applicant has no membership yet but still owns the data they
    // submitted, so they can export their own application.
    const applicant = await fixture({ actor: identity("applicant-subject") });
    applicant.database.prepare(
      `INSERT INTO membership_application (id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt)
       VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com', ?, 'pending', ?, ?)`,
    ).bind(
      ISSUER, JSON.stringify({ firstName: "Applicant", lastName: "One" }),
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z",
    ).run();
    const application = await request(
      applicant.instance, applicant.database, "GET", "/v1/account/me/export",
    );
    expect(application.status).toBe(200);
    await expect(application.json()).resolves.toMatchObject({
      membership: null,
      application: { status: "pending", payload: { firstName: "Applicant" } },
    });
  });

  it("does not grant listing consent to a member created without an application", async () => {
    const { database, instance } = await fixture({ actor: identity(DELEGATE) });

    // Administrative profile correction creates a profile row, but consent is
    // the member's own choice and is not an administrative field.
    const corrected = await request(
      instance, database, "PATCH", "/v1/admin/members/bare-subject", { country: "Canada" },
    );
    expect(corrected.status).toBe(200);
    expect(await database.prepare(
      "SELECT directoryListing FROM member_profile WHERE subject = 'bare-subject'",
    ).first()).toEqual({ directoryListing: 0 });

    const injected = await request(
      instance, database, "PATCH", "/v1/admin/members/bare-subject",
      { country: "Canada", directoryListing: true },
    );
    expect(injected.status).toBe(400);
    expect(await database.prepare(
      "SELECT directoryListing FROM member_profile WHERE subject = 'bare-subject'",
    ).first()).toEqual({ directoryListing: 0 });
  });

  it("rejects member directory access without an active membership", async () => {
    const { database, instance } = await fixture({ actor: identity("unknown-subject") });
    expect((await request(instance, database, "GET", "/v1/members")).status).toBe(403);

    const inactive = await fixture({ actor: identity("inactive-subject") });
    seedMember(inactive.database, "inactive-subject", { status: "disabled" });
    expect((await request(inactive.instance, inactive.database, "GET", "/v1/members")).status).toBe(403);
  });

  it("lists only members who consented, and nobody by default", async () => {
    const { database, instance } = await fixture({ actor: identity(ROOT) });

    // Active members with a profile, a profile carrying other preferences, and
    // no profile row at all are all unlisted until they explicitly opt in.
    expect(await listDirectory(instance, database)).toEqual([]);

    database.prepare(
      "UPDATE member_profile SET jobBoardEmail = 1, newsletter = 1 WHERE subject = ?",
    ).bind(MEMBER).run();
    expect(await listDirectory(instance, database)).toEqual([]);

    database.prepare(
      "UPDATE member_profile SET directoryListing = 1 WHERE subject = ?",
    ).bind(MEMBER).run();
    expect(await listDirectory(instance, database)).toEqual([MEMBER]);

    // Withdrawing consent removes the whole entry, not a reduced one.
    database.prepare(
      "UPDATE member_profile SET directoryListing = 0 WHERE subject = ?",
    ).bind(MEMBER).run();
    expect(await listDirectory(instance, database)).toEqual([]);

    // An active member that never had an application can opt in, but is never
    // listed on the strength of membership alone.
    database.prepare(
      `INSERT INTO member_profile (issuer, subject, directoryListing, affiliationsJson,
         jobBoardEmail, newsletter, createdAt, updatedAt)
       VALUES (?, ?, 1, '[]', 0, 0, ?, ?)`,
    ).bind(ISSUER, "bare-subject", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z").run();
    expect(await listDirectory(instance, database)).toEqual(["bare-subject"]);
  });

  it("carries the application's listing choice into the profile on approval", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    const apply = (subject: string, payload: Record<string, unknown>) =>
      database.prepare(
        `INSERT INTO membership_application (
           id, issuer, subject, identityEmail, identityDisplayName, payloadJson,
           status, createdAt, updatedAt
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).bind(
        `application-${subject}`,
        ISSUER,
        subject,
        `${subject}@example.com`,
        subject,
        JSON.stringify({ firstName: "First", lastName: "Last", country: "Canada", ...payload }),
        now,
        now,
      ).run();
    const consent = (subject: string) => database.prepare(
      "SELECT directoryListing FROM member_profile WHERE subject = ?",
    ).bind(subject).first<{ directoryListing: number }>();
    const approve = (subject: string) => request(
      instance, database, "POST", `/v1/admin/applications/application-${subject}`, { status: "approved" },
    );
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));

    // An explicit yes is carried over.
    apply("consenting", { directoryListing: true });
    expect((await approve("consenting")).status).toBe(200);
    expect(await consent("consenting")).toEqual({ directoryListing: 1 });

    // An explicit no, a missing key, a truthy non-boolean, and the JSON number
    // 1 (which SQLite would otherwise compare equal to the stored flag) are
    // all unlisted: only a JSON boolean true is consent.
    for (const [subject, payload] of [
      ["declining", { directoryListing: false }],
      ["missing", {}],
      ["malformed", { directoryListing: "true" }],
      ["numeric", { directoryListing: 1 }],
      ["truthy-string", { directoryListing: "yes" }],
    ] as Array<[string, Record<string, unknown>]>) {
      apply(subject, payload);
      expect((await approve(subject)).status, subject).toBe(200);
      expect(await consent(subject), subject).toEqual({ directoryListing: 0 });
    }
  });

  it("preserves the application's other profile data when carrying consent over", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt
       ) VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com', ?,
         'pending', ?, ?)`,
    ).bind(ISSUER, JSON.stringify({
      firstName: "First", lastName: "Last", country: "Canada",
      employer: "Norm", primaryAffiliation: "Calgary",
      affiliations: ["Calgary", "Edmonton"],
      jobBoardEmail: true, newsletter: false, directoryListing: true,
    }), now, now).run();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));

    expect((await request(
      instance, database, "POST", "/v1/admin/applications/application-1", { status: "approved" },
    )).status).toBe(200);

    expect(await database.prepare(
      "SELECT affiliationsJson, employer, jobBoardEmail, newsletter, directoryListing FROM member_profile WHERE subject = ?",
    ).bind("applicant-subject").first()).toEqual({
      affiliationsJson: '["Calgary","Edmonton"]',
      employer: "Norm",
      jobBoardEmail: 0,
      newsletter: 0,
      directoryListing: 1,
    });
  });

  it("places each approved application field in its own profile column", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    // Every field carries a distinct value, so a value written into the wrong
    // column (a shifted column list in the approval trigger) is detectable.
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, identityDisplayName, payloadJson,
         status, createdAt, updatedAt
       ) VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com',
         'Identity Name', ?, 'pending', ?, ?)`,
    ).bind(ISSUER, JSON.stringify({
      firstName: "First", lastName: "Last", country: "COUNTRY", state: "STATE",
      employer: "EMPLOYER", jobTitle: "JOBTITLE", city: "CITY", bio: "BIO",
      primaryAffiliation: "AFFILIATION", affiliations: ["AFFILIATION"],
      jobBoardEmail: true, newsletter: false, directoryListing: true,
    }), now, now).run();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));

    const response = await request(
      instance, database, "POST", "/v1/admin/applications/application-1", { status: "approved" },
    );

    expect(response.status).toBe(200);
    expect(await database.prepare(
      `SELECT preferredName, country, state, employer, jobTitle, city, bio,
         primaryAffiliation, affiliationsJson, jobBoardEmail, newsletter,
         directoryListing, globalPrivacyControl, doNotSellOrShare, marketingConsent
       FROM member_profile WHERE subject = 'applicant-subject'`,
    ).first()).toEqual({
      preferredName: "First Last",
      country: "COUNTRY",
      state: "STATE",
      employer: "EMPLOYER",
      jobTitle: "JOBTITLE",
      city: "CITY",
      bio: "BIO",
      primaryAffiliation: "AFFILIATION",
      affiliationsJson: '["AFFILIATION"]',
      jobBoardEmail: 0,
      newsletter: 0,
      directoryListing: 1,
      // Privacy signals are never taken from an application, even one that
      // happens to carry keys with these names.
      globalPrivacyControl: 0,
      doNotSellOrShare: 0,
      marketingConsent: 0,
    });
  });

  it("lets a delegate edit an ordinary member's profile and returns the updated record", async () => {
    const { database, instance } = await fixture({ actor: identity(DELEGATE) });

    const response = await request(
      instance,
      database,
      "PATCH",
      `/v1/admin/members/${MEMBER}`,
      { employer: "New Employer", state: "British Columbia", country: "Canada" },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({
      id: `member-${MEMBER}`,
      subject: MEMBER,
      displayName: MEMBER,
      email: `${MEMBER}@example.com`,
      status: "active",
      roles: ["member"],
      identityKind: "human",
      country: "Canada",
      state: "British Columbia",
      employer: "New Employer",
      primaryAffiliation: "Calgary",
      deletionRequestedAt: null,
      updatedAt: expect.any(String),
      version: 2,
    });
    expect(await database.prepare("SELECT employer, state, primaryAffiliation FROM member_profile WHERE subject = ?")
      .bind(MEMBER).first()).toEqual({
      employer: "New Employer",
      state: "British Columbia",
      primaryAffiliation: "Calgary",
    });
    const audit = await database.prepare("SELECT action, detailsJson FROM admin_audit").all<{ action: string; detailsJson: string }>();
    expect(audit.results.map(({ action }) => action)).toEqual(["member_updated"]);
  });

  it("returns an updated member after a status and role-only patch", async () => {
    const { database, instance } = await fixture();

    const response = await request(
      instance,
      database,
      "PATCH",
      "/v1/admin/members/bare-subject",
      { status: "expired", roles: ["member", "delegate_contact"] },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "member-bare-subject",
      subject: "bare-subject",
      displayName: "bare-subject",
      email: "bare-subject@example.com",
      status: "expired",
      roles: ["member", "delegate_contact"],
      identityKind: "human",
      country: null,
      state: null,
      employer: null,
      primaryAffiliation: null,
      deletionRequestedAt: null,
      updatedAt: expect.any(String),
      version: 2,
    });
  });

  it("preserves an omitted profile field and creates the profile when none exists", async () => {
    const { database, instance } = await fixture();

    const created = await request(instance, database, "PATCH", "/v1/admin/members/bare-subject", { country: "Canada" });
    expect(created.status).toBe(200);
    expect(await database.prepare("SELECT country, state FROM member_profile WHERE subject = ?")
      .bind("bare-subject").first()).toEqual({ country: "Canada", state: null });

    const cleared = await request(instance, database, "PATCH", `/v1/admin/members/${MEMBER}`, { state: null });
    expect(cleared.status).toBe(200);
    expect(await database.prepare("SELECT state, employer FROM member_profile WHERE subject = ?")
      .bind(MEMBER).first()).toEqual({ state: null, employer: "Norm" });
  });

  it("repairs legacy malformed role JSON during a member update", async () => {
    const { database, instance } = await fixture();
    database.prepare(
      "UPDATE membership SET rolesJson = ? WHERE issuer = ? AND subject = ?",
    ).bind("[member, delegate_admin]", ISSUER, MEMBER).run();

    const response = await request(
      instance,
      database,
      "PATCH",
      `/v1/admin/members/${MEMBER}`,
      { country: "Canada" },
    );

    expect(response.status).toBe(200);
    await expect(database.prepare(
      "SELECT rolesJson FROM membership WHERE subject = ?",
    ).bind(MEMBER).first()).resolves.toEqual({
      rolesJson: '["member","delegate_admin"]',
    });
  });

  it("projects an already verified subscriber onto an approved member profile", async () => {
      const { database, instance } = await fixture();
      const now = "2026-01-01T00:00:00.000Z";
      const subject = "subscriber-applicant";
      await database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES ('subscriber-person', ?, 'example', 'Subscriber', 'active',
           '{}', 'test', ?, ?)`,
      ).bind(ISSUER, now, now).run();
      await database.prepare(
        `INSERT INTO person_identifier (
           id, issuer, personId, namespace, externalId, status, source,
           verifiedAt, createdAt, updatedAt
         ) VALUES ('subscriber-identity', ?, 'subscriber-person', 'idp', ?,
           'active', 'test', ?, ?, ?)`,
      ).bind(ISSUER, subject, now, now, now).run();
      await database.prepare(
        `INSERT INTO person_email (
           id, issuer, personId, email, emailDigest, status, verifiedAt, source,
           createdAt, updatedAt
         ) VALUES ('subscriber-email', ?, 'subscriber-person',
           'subscriber@example.com', 'legacy:subscriber', 'verified', ?,
           'test', ?, ?)`,
      ).bind(ISSUER, now, now, now).run();
      await database.prepare(
        `INSERT INTO norm_entity (
           id, issuer, tenantId, collection, status, dataJson, createdAt,
           updatedAt, createdBy
         ) VALUES ('weekly', ?, 'example', 'newsletters', 'published', '{}',
           ?, ?, 'test')`,
      ).bind(ISSUER, now, now).run();
      await database.prepare(
        `INSERT INTO person_relationship (
           id, issuer, personId, relationType, entityCollection, entityId, status,
           attributesJson, source, createdAt, updatedAt
         ) VALUES ('subscriber-relation', ?, 'subscriber-person',
           'newsletter_subscriber', 'newsletters', 'weekly', 'active',
           '{}', 'test', ?, ?)`,
      ).bind(ISSUER, now, now).run();
      await database.prepare(
        `INSERT INTO membership_application (
           id, issuer, subject, identityEmail, identityDisplayName, payloadJson,
           status, createdAt, updatedAt
         ) VALUES ('subscriber-application', ?, ?, 'subscriber@example.com',
           'Subscriber', ?, 'pending', ?, ?)`,
      ).bind(
        ISSUER,
        subject,
        JSON.stringify({
          firstName: "Subscriber",
          lastName: "One",
          country: "Canada",
          jobBoardEmail: false,
          newsletter: false,
          directoryListing: false,
        }),
        now,
        now,
      ).run();

      const response = await request(
        instance,
        database,
        "POST",
        "/v1/admin/applications/subscriber-application",
        { status: "approved" },
      );
      expect(response.status).toBe(200);
      expect(await database.prepare(
        "SELECT newsletter FROM member_profile WHERE subject = ?",
      ).bind(subject).first()).toEqual({ newsletter: 1 });
  });

  it("does not activate legacy newsletter projections during application approval", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    const subject = "legacy-intent-applicant";
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES ('legacy-person', ?, 'example', 'Legacy', 'active', '{}',
         'test', ?, ?)`,
    ).bind(ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         createdAt, updatedAt
       ) VALUES ('legacy-identity', ?, 'legacy-person', 'idp', ?, 'active',
         'test', ?, ?)`,
    ).bind(ISSUER, subject, now, now).run();
    await database.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson, createdAt,
         updatedAt, createdBy
       ) VALUES ('weekly', ?, 'example', 'newsletters', 'published', '{}',
         ?, ?, 'test')`,
    ).bind(ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('legacy-pending', ?, 'legacy-person',
         'newsletter_subscriber', 'newsletters', 'weekly', 'pending', '{}',
         'legacy_stale_projection', ?, ?)`,
    ).bind(ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO member_profile (
         issuer, subject, affiliationsJson, newsletter, createdAt, updatedAt
       ) VALUES (?, ?, '[]', 1, ?, ?)`,
    ).bind(ISSUER, subject, now, now).run();
    await database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status,
         createdAt, updatedAt
       ) VALUES ('legacy-application', ?, ?, 'legacy@example.com', ?,
         'pending', ?, ?)`,
    ).bind(
      ISSUER,
      subject,
      JSON.stringify({
        firstName: "Legacy",
        lastName: "Applicant",
        country: "Canada",
        jobBoardEmail: false,
        newsletterRequested: false,
        directoryListing: false,
      }),
      now,
      now,
    ).run();

    const response = await request(
      instance,
      database,
      "POST",
      "/v1/admin/applications/legacy-application",
      { status: "approved" },
    );
    expect(response.status).toBe(200);
    expect(await database.prepare(
      "SELECT status, source FROM person_relationship WHERE id = 'legacy-pending'",
    ).first()).toEqual({
      status: "pending",
      source: "legacy_stale_projection",
    });
    expect(await database.prepare(
      "SELECT newsletter FROM member_profile WHERE subject = ?",
    ).bind(subject).first()).toEqual({ newsletter: 0 });
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM person_action",
    ).first()).toEqual({ count: 0 });
  });

  it("refuses to let a delegate edit a privileged member's profile", async () => {
    const { database, instance } = await fixture({ actor: identity(DELEGATE) });

    const response = await request(instance, database, "PATCH", `/v1/admin/members/${ROOT}`, {
      country: "Elsewhere",
    });

    expect(response.status).toBe(403);
    expect(await database.prepare("SELECT COUNT(*) AS count FROM admin_audit").first()).toEqual({ count: 0 });
  });

  it("rejects a member update with no editable fields", async () => {
    const { database, instance } = await fixture();
    const response = await request(instance, database, "PATCH", `/v1/admin/members/${MEMBER}`, {});
    expect(response.status).toBe(400);
  });

  it("records a deletion with its audit entry and erases the identity", async () => {
    const { database, instance } = await fixture();
    const personId = "person-member";
    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO person (
         id, issuer, tenantId, displayName, status, attributesJson, source,
         createdAt, updatedAt
       ) VALUES (?, ?, 'example', 'Member', 'active', '{}', 'test', ?, ?)`,
    ).bind(personId, ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO person_identifier (
         id, issuer, personId, namespace, externalId, status, source,
         createdAt, updatedAt
       ) VALUES ('identity-member', ?, ?, 'idp', ?, 'active', 'test', ?, ?)`,
    ).bind(ISSUER, personId, MEMBER, now, now).run();
    await database.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson, createdAt,
         updatedAt, createdBy
       ) VALUES ('weekly', ?, 'example', 'newsletters', 'published', '{}',
         ?, ?, 'test')`,
    ).bind(ISSUER, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId, status,
         attributesJson, source, createdAt, updatedAt
       ) VALUES ('newsletter-member', ?, ?, 'newsletter_subscriber',
         'newsletters', 'weekly', 'active', '{}', 'test', ?, ?)`,
    ).bind(ISSUER, personId, now, now).run();
    const erase = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", erase);

    const response = await request(instance, database, "DELETE", `/v1/admin/members/${MEMBER}`);

    expect(response.status, await response.clone().text()).toBe(204);
    expect(await database.prepare("SELECT id FROM membership WHERE subject = ?").bind(MEMBER).first()).toBeNull();
    expect(await database.prepare("SELECT subject FROM member_profile WHERE subject = ?").bind(MEMBER).first()).toBeNull();
    const audit = await database.prepare(
      "SELECT action, actorSubject, targetSubject, detailsJson FROM admin_audit",
    ).all<{ action: string; actorSubject: string; targetSubject: string; detailsJson: string }>();
    expect(audit.results).toEqual([expect.objectContaining({ action: "member_deleted", actorSubject: ROOT, targetSubject: MEMBER })]);
    // The audit describes what was removed without re-storing erased PII.
    const details = JSON.parse(audit.results[0]!.detailsJson) as Record<string, unknown>;
    expect(details).toEqual({ membershipId: `member-${MEMBER}`, status: "active", roles: ["member"] });
    expect(JSON.stringify(details)).not.toContain("@example.com");
    expect(erase).toHaveBeenCalledOnce();
    const [eraseUrl, eraseInit] = erase.mock.calls[0] as unknown as [URL, RequestInit];
    expect(eraseUrl.href).toBe(`${ISSUER}/internal/v1/identities/${MEMBER}`);
    expect(eraseInit.method).toBe("DELETE");
    expect(await database.prepare(
      "SELECT status FROM person WHERE id = ?",
    ).bind(personId).first()).toEqual({ status: "active" });
    expect(await database.prepare(
      "SELECT status FROM person_relationship WHERE id = 'newsletter-member'",
    ).first()).toEqual({ status: "active" });
    expect(await database.prepare(
      "SELECT status FROM person_identifier WHERE id = 'identity-member'",
    ).first()).toEqual({ status: "superseded" });
  });

  it("refuses to delete the last active tenant administrator", async () => {
    const { database, instance } = await fixture();
    const erase = vi.fn();
    vi.stubGlobal("fetch", erase);

    const response = await request(instance, database, "DELETE", `/v1/admin/members/${ROOT}`);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "last_tenant_admin_required" });
    expect(await database.prepare("SELECT id FROM membership WHERE subject = ?").bind(ROOT).first()).not.toBeNull();
    expect(erase).not.toHaveBeenCalled();
  });

  it("does not let a shared admin replace the required human admin", async () => {
    const database = sqliteDatabase();
    seedMember(database, ROOT, { roles: ["member", "tenant_admin"] });
    seedMember(database, "shared-admin", {
      roles: ["member", "tenant_admin"],
      identityKind: "shared",
    });
    const instance = createApp({ verifier: async () => identity(ROOT) });
    const erase = vi.fn();
    vi.stubGlobal("fetch", erase);

    const response = await request(
      instance,
      database,
      "DELETE",
      `/v1/admin/members/${ROOT}`,
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "last_tenant_admin_required",
    });
    expect(erase).not.toHaveBeenCalled();
  });

  it("allows removal of a shared admin while a human admin remains", async () => {
    const database = sqliteDatabase();
    seedMember(database, ROOT, { roles: ["member", "tenant_admin"] });
    seedMember(database, "shared-admin", {
      roles: ["member", "tenant_admin"],
      identityKind: "shared",
    });
    const instance = createApp({ verifier: async () => identity(ROOT) });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));

    const response = await request(
      instance,
      database,
      "DELETE",
      "/v1/admin/members/shared-admin",
    );

    expect(response.status).toBe(204);
  });

  it("refuses to let a delegate delete a member", async () => {
    const { database, instance } = await fixture({ actor: identity(DELEGATE) });
    const erase = vi.fn();
    vi.stubGlobal("fetch", erase);

    const response = await request(instance, database, "DELETE", `/v1/admin/members/${MEMBER}`);

    expect(response.status).toBe(403);
    expect(await database.prepare("SELECT id FROM membership WHERE subject = ?").bind(MEMBER).first()).not.toBeNull();
    expect(erase).not.toHaveBeenCalled();
  });

  it("does not erase the identity when the deletion cannot be audited", async () => {
    const { database, instance } = await fixture();
    await database.prepare(
      `CREATE TRIGGER reject_delete_audit BEFORE INSERT ON admin_audit
        WHEN NEW.action = 'member_deleted'
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`,
    ).run();
    const erase = vi.fn();
    vi.stubGlobal("fetch", erase);

    const response = await request(instance, database, "DELETE", `/v1/admin/members/${MEMBER}`);

    expect(response.status).toBe(503);
    expect(await database.prepare("SELECT id FROM membership WHERE subject = ?").bind(MEMBER).first()).not.toBeNull();
    expect(await database.prepare("SELECT subject FROM member_profile WHERE subject = ?").bind(MEMBER).first()).not.toBeNull();
    expect(erase).not.toHaveBeenCalled();
  });

  it("revokes the member's application sessions as part of a deletion", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO app_session (id, issuer, subject, idpSessionId, dpopJkt, membershipVersion, startedAt, lastActivityAt, expiresAt, createdAt)
        VALUES (?, ?, ?, 'idp-session', 'jkt', 1, ?, ?, ?, ?)`,
    ).bind("session-1", ORIGIN, MEMBER, now, now, "2030-01-01", now).run();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));

    await request(instance, database, "DELETE", `/v1/admin/members/${MEMBER}`);

    expect(await database.prepare("SELECT revokedAt FROM app_session WHERE id = 'session-1'").first())
      .toEqual({ revokedAt: expect.any(String) });
  });

  it("persists and dispatches a pending-application notification to active admins", async () => {
    const applicant = identity("applicant-subject");
    const dispatchEmail = vi.fn().mockResolvedValue({
      id: crypto.randomUUID(),
      status: "accepted",
      queued: 2,
      pending: 2,
      failed: 0,
      complete: false,
    });
    const { database, instance } = await fixture({
      actor: applicant,
      dispatchEmail,
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const response = await instance.request(
      "http://localhost:8787/v1/membership/applications",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.10",
        },
        body: JSON.stringify({
          firstName: "Applicant",
          lastName: "One",
          email: applicant.email,
          country: "Canada",
          jobBoardEmail: false,
          newsletterRequested: false,
          directoryListing: false,
          termsAccepted: true,
          privacyAccepted: true,
        }),
      },
      env(database),
    );
    expect(response.status).toBe(202);
    expect(dispatchEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "membership_application_pending",
        payload: expect.objectContaining({
          applicantEmail: "applicant-subject@example.com",
          recipients: ["delegate-subject@example.com", "root-subject@example.com"],
        }),
      }),
    );
    await expect(database.prepare(
      "SELECT kind, state FROM email_outbox",
    ).first()).resolves.toEqual({
      kind: "membership_application_pending",
      state: "pending",
    });
  });

  it("approves an application into an identity projection and member profile", async () => {
    const dispatchEmail = vi.fn().mockResolvedValue({
      id: crypto.randomUUID(),
      status: "accepted",
      queued: 0,
      pending: 0,
      failed: 0,
      complete: true,
    });
    const { database, instance } = await fixture({ dispatchEmail });
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, identityDisplayName, payloadJson,
         status, createdAt, updatedAt
       )
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).bind(
      "application-1",
      ISSUER,
      "applicant-subject",
      "applicant@example.com",
      "Identity Name",
      JSON.stringify({
        firstName: "Preferred",
        lastName: "Name",
        country: "Canada",
        state: "Alberta",
        employer: "Norm",
        primaryAffiliation: "Calgary",
        affiliations: ["Calgary", "Edmonton"],
        jobBoardEmail: true,
        newsletter: false,
        directoryListing: false,
      }),
      now,
      now,
    ).run();

    const response = await request(
      instance,
      database,
      "POST",
      "/v1/admin/applications/application-1",
      { status: "approved" },
    );

    expect(response.status).toBe(200);
    expect(await database.prepare(
      "SELECT identityEmail, identityDisplayName FROM membership WHERE subject = ?",
    ).bind("applicant-subject").first()).toEqual({
      identityEmail: "applicant@example.com",
      identityDisplayName: "Identity Name",
    });
    expect(await database.prepare(
      `SELECT preferredName, country, state, employer, primaryAffiliation,
         affiliationsJson, jobBoardEmail, newsletter
       FROM member_profile WHERE subject = ?`,
    ).bind("applicant-subject").first()).toEqual({
      preferredName: "Preferred Name",
      country: "Canada",
      state: "Alberta",
      employer: "Norm",
      primaryAffiliation: "Calgary",
      affiliationsJson: '["Calgary","Edmonton"]',
      jobBoardEmail: 0,
      newsletter: 0,
    });
    expect(dispatchEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "membership_application_decision",
        payload: expect.objectContaining({
          applicationId: "application-1",
          applicantEmail: "applicant@example.com",
          status: "approved",
          recipients: ["applicant@example.com"],
        }),
      }),
    );
    await expect(database.prepare(
      "SELECT state FROM email_outbox WHERE kind = 'membership_application_decision'",
    ).first()).resolves.toEqual({ state: "handed_off" });
  });

  it("carries a self-service applicant's submitted name into membership", async () => {
    // Someone who applies by magic link signs in with only an email address, so
    // the identity provider has no name for them yet: it issues an empty one.
    // The name typed on the application is then the only name held.
    const applicant: VerifiedIdentity = {
      sub: "applicant-subject", email: "applicant-subject@example.com", name: "",
    };
    const { database, instance } = await fixture();
    const applicantApp = createApp({ verifier: async () => applicant });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const applied = await applicantApp.request(
      `${ORIGIN}/v1/membership/applications`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2.10" },
        body: JSON.stringify({
          firstName: "Applicant", lastName: "One", email: applicant.email, country: "Canada",
          jobBoardEmail: false, newsletterRequested: false, directoryListing: false,
          termsAccepted: true, privacyAccepted: true,
        }),
      },
      env(database),
    );
    expect(applied.status).toBe(202);

    const pending = await applicantApp.request(`${ORIGIN}/v1/membership/me`, {}, env(database));
    expect(await pending.json()).toMatchObject({ displayName: "Applicant One", status: "pending" });

    const application = await database.prepare(
      "SELECT id FROM membership_application WHERE issuer = ? AND subject = ?",
    ).bind(ISSUER, "applicant-subject").first<{ id: string }>();
    if (!application) throw new Error("application was not persisted");
    const approved = await request(
      instance, database, "POST", `/v1/admin/applications/${application.id}`, { status: "approved" },
    );
    expect(approved.status).toBe(200);

    const membership = await applicantApp.request(`${ORIGIN}/v1/membership/me`, {}, env(database));
    expect(await membership.json()).toMatchObject({ displayName: "Applicant One", status: "active" });

    // The admin member list is the projection an operator reviews; it must not
    // report an approved applicant as nameless.
    const admin = await request(instance, database, "GET", "/v1/admin/members?q=applicant-sub");
    const listed = await admin.json() as { members: Array<{ displayName: string | null }> };
    expect(listed.members[0].displayName).toBe("Applicant One");
  });

  it("repairs members left nameless by an earlier approval", async () => {
    // A database migrated before the name carried over still holds members
    // who were approved with a blank identity name.
    const database = sqliteDatabase({ through: "0009_contact_routing_membership_index.sql" });
    const now = "2026-01-01T00:00:00.000Z";
    const approved = (issuer: string, subject: string, payload: Record<string, unknown>) => [
      database.prepare(
        `INSERT INTO membership (id, issuer, subject, identityEmail, identityDisplayName,
           status, rolesJson, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 'active', '["member"]', ?, ?)`,
      ).bind(`member-${subject}-${issuer.slice(8, 11)}`, issuer, subject, `${subject}@example.com`, null, now, now).run(),
      database.prepare(
        `INSERT INTO membership_application (id, issuer, subject, identityEmail,
           payloadJson, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)`,
      ).bind(`application-${subject}-${issuer.slice(8, 11)}`, issuer, subject, `${subject}@example.com`, JSON.stringify(payload), now, now).run(),
    ];
    const nameOf = (issuer: string, subject: string) => database.prepare(
      "SELECT identityDisplayName AS name FROM membership WHERE issuer = ? AND subject = ?",
    ).bind(issuer, subject).first<{ name: string | null }>();

    approved(ISSUER, "nameless", { firstName: "Ada", lastName: "Lovelace" });
    approved(ISSUER, "named", { firstName: "Submitted", lastName: "Name" });
    database.prepare("UPDATE membership SET identityDisplayName = 'Identity Name' WHERE subject = 'named'").run();
    approved(ISSUER, "unnamed-application", { country: "Canada" });
    approved("https://other-issuer.example.com", "other-tenant", { firstName: "Other", lastName: "Tenant" });
    // The same subject in another tenant must not lend this tenant a name.
    approved("https://other-issuer.example.com", "nameless", { firstName: "Not", lastName: "This Tenant" });
    database.prepare(
      `INSERT INTO membership (id, issuer, subject, identityEmail, status, rolesJson, createdAt, updatedAt)
       VALUES ('pending-member', ?, 'pending', 'pending@example.com', 'active', '["member"]', ?, ?)`,
    ).bind(ISSUER, now, now).run();
    database.prepare(
      `INSERT INTO membership_application (id, issuer, subject, identityEmail, payloadJson,
         status, createdAt, updatedAt)
       VALUES ('pending-application', ?, 'pending', 'pending@example.com', ?, 'pending', ?, ?)`,
    ).bind(ISSUER, JSON.stringify({ firstName: "Still", lastName: "Pending" }), now, now).run();

    const migration = "0010_application_approval_member_name.sql";
    database.applyMigration(migration);
    // Running it again changes nothing.
    database.applyMigration(migration);

    expect(await nameOf(ISSUER, "nameless")).toEqual({ name: "Ada Lovelace" });
    expect(await nameOf(ISSUER, "named")).toEqual({ name: "Identity Name" });
    expect(await nameOf(ISSUER, "unnamed-application")).toEqual({ name: null });
    // A pending application is admitted by approval, not by the repair.
    expect(await nameOf(ISSUER, "pending")).toEqual({ name: null });
    const OTHER = "https://other-issuer.example.com";
    expect(await nameOf(OTHER, "other-tenant")).toEqual({ name: "Other Tenant" });
    expect(await nameOf(OTHER, "nameless")).toEqual({ name: "Not This Tenant" });

    const repaired = createApp({ verifier: async () => identity("nameless") });
    const me = await request(repaired, database, "GET", "/v1/membership/me");
    await expect(me.json()).resolves.toMatchObject({ displayName: "Ada Lovelace", status: "active" });
  });

  it("repairs legacy newsletter projections from relationships only", async () => {
    const database = sqliteDatabase({ through: "0011_people_relationships.sql" });
    const now = "2026-01-01T00:00:00.000Z";
    for (const [personId, subject, newsletter, status] of [
      ["stale-person", "stale-subject", 1, null],
      ["active-person", "active-subject", 0, "active"],
      ["pending-person", "pending-subject", 1, "pending"],
    ] as const) {
      database.prepare(
        `INSERT INTO person (
           id, issuer, tenantId, displayName, status, attributesJson, source,
           createdAt, updatedAt
         ) VALUES (?, ?, 'example', ?, 'active', '{}', 'test', ?, ?)`,
      ).bind(personId, ISSUER, personId, now, now).run();
      database.prepare(
        `INSERT INTO person_identifier (
           id, issuer, personId, namespace, externalId, status, source,
           createdAt, updatedAt
         ) VALUES (?, ?, ?, 'idp', ?, 'active', 'test', ?, ?)`,
      ).bind(`${personId}-identity`, ISSUER, personId, subject, now, now).run();
      database.prepare(
        `INSERT INTO member_profile (
           issuer, subject, affiliationsJson, newsletter, createdAt, updatedAt
         ) VALUES (?, ?, '[]', ?, ?, ?)`,
      ).bind(ISSUER, subject, newsletter, now, now).run();
      if (status) {
        database.prepare(
          `INSERT INTO person_relationship (
             id, issuer, personId, relationType, entityCollection, entityId,
             status, attributesJson, source, createdAt, updatedAt
           ) VALUES (?, ?, ?, 'newsletter_subscriber', 'newsletters', 'weekly',
             ?, '{}', 'legacy_stale_projection', ?, ?)`,
        ).bind(`${personId}-relationship`, ISSUER, personId, status, now, now).run();
      }
    }

    database.applyMigration("0012_newsletter_projection_repair.sql");
    database.applyMigration("0012_newsletter_projection_repair.sql");

    expect(await database.prepare(
      "SELECT subject, newsletter FROM member_profile ORDER BY subject",
    ).all()).toEqual({
      results: [
        { subject: "active-subject", newsletter: 1 },
        { subject: "pending-subject", newsletter: 0 },
        { subject: "stale-subject", newsletter: 0 },
      ],
    });
  });

  it("edits a pending application's payload while keeping its verified email", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, identityDisplayName, payloadJson,
         status, createdAt, updatedAt
       )
       VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com',
         'Applicant One', ?, 'pending', ?, ?)`,
    ).bind(ISSUER, JSON.stringify({
      firstName: "Alcie",
      lastName: "Applicant",
      country: "Canada",
      termsAccepted: true,
    }), now, now).run();

    const response = await request(instance, database, "PATCH", "/v1/admin/applications/application-1", {
      firstName: "Alice",
      state: "Alberta",
      employer: "Norm",
    });

    expect(response.status).toBe(200);
    const body = await response.json() as { payload: Record<string, unknown>; updatedAt: string };
    expect(body.payload).toMatchObject({ firstName: "Alice", state: "Alberta", employer: "Norm" });
    expect(body.payload).not.toHaveProperty("email");
    expect(body.updatedAt).not.toBe(now);
    const audit = await database.prepare("SELECT action, targetSubject, detailsJson FROM admin_audit")
      .all<{ action: string; targetSubject: string; detailsJson: string }>();
    expect(audit.results).toEqual([{
      action: "application_updated",
      targetSubject: "applicant-subject",
      detailsJson: JSON.stringify({ applicationId: "application-1", fields: ["firstName", "state", "employer"] }),
    }]);
  });

  it("rejects an application edit that tries to change the verified email", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt
       )
       VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com',
         '{}', 'pending', ?, ?)`,
    ).bind(ISSUER, now, now).run();

    const response = await request(instance, database, "PATCH", "/v1/admin/applications/application-1", {
      email: "someone-else@example.com",
    });

    expect(response.status).toBe(400);
    expect(await database.prepare("SELECT payloadJson FROM membership_application").first()).toEqual({ payloadJson: "{}" });
  });

  it("refuses to edit an application that was already reviewed", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt
       )
       VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com',
         '{}', 'approved', ?, ?)`,
    ).bind(ISSUER, now, now).run();

    const response = await request(instance, database, "PATCH", "/v1/admin/applications/application-1", {
      firstName: "Alice",
    });
    const missing = await request(instance, database, "PATCH", "/v1/admin/applications/nope", {
      firstName: "Alice",
    });

    expect(response.status).toBe(409);
    expect(missing.status).toBe(404);
  });

  it("loses an edit that raced a review decision", async () => {
    const { database, instance } = await fixture();
    const now = "2026-01-01T00:00:00.000Z";
    database.prepare(
      `INSERT INTO membership_application (
         id, issuer, subject, identityEmail, payloadJson, status, createdAt, updatedAt
       )
       VALUES ('application-1', ?, 'applicant-subject', 'applicant@example.com',
         '{}', 'pending', ?, ?)`,
    ).bind(ISSUER, now, now).run();

    // A review decision lands between the route reading the application and
    // writing the corrected payload.
    const concurrentReview = vi.fn(
      () => database.prepare(
        "UPDATE membership_application SET reviewVersion = reviewVersion + 1 WHERE id = 'application-1'",
      ).run(),
    );
    const originalPrepare = database.prepare.bind(database);
    vi.spyOn(database, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("AND reviewVersion = ?") && !sql.includes("SELECT")) {
        concurrentReview();
      }
      return originalPrepare(sql);
    });

    const response = await request(instance, database, "PATCH", "/v1/admin/applications/application-1", {
      firstName: "Alice",
    });

    // The conflict must come from the interleaving, not from a stale fixture.
    expect(concurrentReview).toHaveBeenCalledOnce();
    expect(response.status).toBe(409);
    expect(await database.prepare("SELECT payloadJson FROM membership_application").first()).toEqual({ payloadJson: "{}" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
});

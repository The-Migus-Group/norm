import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { VerifiedIdentity } from "./auth.js";
import {
  TurnstileRejected,
  TurnstileUnavailable,
  verifyContactTurnstile,
} from "./contact.js";
import { createApp } from "./worker.js";
import { buildDispatchMessage, type EmailOutboxRow } from "./email-outbox.js";

function sqliteDatabase(onPrepare?: (sql: string) => void): D1Database {
  const database = new DatabaseSync(":memory:");
  const migrations = resolve(import.meta.dirname, "../migrations");
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    database.exec(readFileSync(resolve(migrations, file), "utf8"));
  }
  const wrap = (sql: string) => {
    onPrepare?.(sql);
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

function environment(
  database: D1Database,
  overrides: Record<string, unknown> = {},
) {
  return {
    APP_DB: database,
    BUILD_VERSION: "test",
    ENVIRONMENT: "development",
    IDP_ISSUER: issuer,
    TENANT_ID: "example",
    TENANT_NAME: "Example Organization",
    ENTITY_COLLECTIONS_JSON: "{}",
    MEMBER_API_ORIGIN: origin,
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
    ALLOWED_ORIGINS: "http://localhost:5173",
    TURNSTILE_SECRET: "test-turnstile-secret",
    CONTACT_RATE_LIMIT: { async limit() { return { success: true }; } } as RateLimit,
    MEMBER_API_RATE_LIMIT: { async limit() { return { success: true }; } } as RateLimit,
    ...overrides,
  } as unknown as Env;
}

function seedMember(
  database: D1Database,
  subject: string,
  roles: string[],
  status = "active",
) {
  const now = "2026-01-01T00:00:00.000Z";
  return database.prepare(
    `INSERT INTO membership (
       id, issuer, subject, identityEmail, identityDisplayName, status, rolesJson,
       createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    `member-${subject}`,
    issuer,
    subject,
    `${subject}@example.com`,
    subject,
    status,
    JSON.stringify(roles),
    now,
    now,
  ).run();
}

function identity(subject: string): VerifiedIdentity {
  return { sub: subject, email: `${subject}@example.com` };
}

describe("contact form API", () => {
  it("publishes only the approved subject catalog without authentication", async () => {
    const statements: string[] = [];
    const database = sqliteDatabase((sql) => statements.push(sql));
    const app = createApp();
    const response = await app.request(
      `${origin}/v1/contact/subjects`,
      undefined,
      environment(database),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      subjects: [
        { subject: "general", displayName: "General inquiry" },
        { subject: "sponsorship", displayName: "Sponsorship" },
        { subject: "membership", displayName: "Membership" },
        { subject: "events", displayName: "Events" },
        { subject: "media", displayName: "Media and press" },
      ],
    });
    expect(statements.some((sql) => /\bFROM membership\b/u.test(sql))).toBe(false);
  });

  it("rejects oversized and invalid requests before Turnstile verification", async () => {
    const database = sqliteDatabase();
    const verify = vi.fn();
    const app = createApp({ verifyContactTurnstile: verify });
    const oversized = "x".repeat(16_384);
    const response = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "general",
          name: "Person",
          email: "person@example.com",
          message: oversized,
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(response.status).toBe(400);
    expect(verify).not.toHaveBeenCalled();

    const invalidSubject = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "partnerships",
          name: "Person",
          email: "person@example.com",
          message: "Hello",
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(invalidSubject.status).toBe(400);
    expect(verify).not.toHaveBeenCalled();
  });

  it("fails closed when the contact rate-limit binding is missing", async () => {
    const database = sqliteDatabase();
    const verify = vi.fn();
    const app = createApp({ verifyContactTurnstile: verify });
    const response = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "general",
          name: "Person",
          email: "person@example.com",
          message: "Hello",
          turnstileToken: "token",
        }),
      },
      environment(database, { CONTACT_RATE_LIMIT: undefined }),
    );
    expect(response.status).toBe(503);
    expect(verify).not.toHaveBeenCalled();
  });

  it("requires Turnstile and does not dispatch a rejected request", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", ["member", "tenant_admin"]);
    const dispatch = vi.fn();
    const app = createApp({
      verifyContactTurnstile: async () => { throw new TurnstileRejected(); },
      dispatchContact: dispatch,
    });
    const response = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "sponsorship",
          name: "Person",
          email: "person@example.com",
          message: "Sponsorship request",
          "cf-turnstile-response": "token",
        }),
      },
      environment(database),
    );
    expect(response.status).toBe(403);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("routes submissions only to active tenant contacts by default", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", ["member", "tenant_admin"]);
    await seedMember(database, "contact", [
      "member",
      "tenant_contact",
    ]);
    await seedMember(database, "combined", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    await seedMember(
      database,
      "disabled",
      ["member", "tenant_admin", "tenant_contact"],
      "disabled",
    );
    const dispatch = vi.fn().mockResolvedValue(undefined);
    const app = createApp({
      verifyContactTurnstile: vi.fn().mockResolvedValue(undefined),
      dispatchContact: dispatch,
    });
    const response = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.1",
        },
        body: JSON.stringify({
          subject: "events",
          name: "Person",
          email: "Person@Example.com",
          organization: "Example",
          message: "Event request",
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(response.status).toBe(202);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        subject: "events",
        recipients: ["combined@example.com", "contact@example.com"],
        email: "person@example.com",
      }),
    );
    const outbox = await database.prepare(
      "SELECT kind, state, payloadJson FROM email_outbox",
    ).first<{ kind: string; state: string; payloadJson: string }>();
    expect(outbox).toMatchObject({
      kind: "contact",
      state: "handed_off",
    });
    expect(JSON.parse(outbox?.payloadJson ?? "{}")).toMatchObject({
      subject: "events",
      subjectLabel: "Events",
      recipients: ["combined@example.com", "contact@example.com"],
      name: "Person",
      email: "person@example.com",
      organization: "Example",
      message: "Event request",
    });
    expect(await database.prepare(
      "SELECT displayName, status FROM person",
    ).first()).toEqual({ displayName: "Person", status: "active" });
    expect(await database.prepare(
      "SELECT email, status FROM person_email",
    ).first()).toEqual({
      email: "person@example.com",
      status: "unverified",
    });
  });

  it("keeps an accepted contact durable when email dispatch is unavailable", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    await seedMember(database, "backup", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = createApp({
      verifyContactTurnstile: vi.fn().mockResolvedValue(undefined),
      dispatchContact: vi.fn().mockRejectedValue(new Error("provider unavailable")),
    });
    const response = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.2",
        },
        body: JSON.stringify({
          subject: "general",
          name: "Person",
          email: "person@example.com",
          message: "Please respond.",
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(response.status).toBe(202);
    const outbox = await database.prepare(
      "SELECT state, attemptCount, lastError, payloadJson FROM email_outbox",
    ).first<{
      state: string;
      attemptCount: number;
      lastError: string;
      payloadJson: string;
    }>();
    expect(outbox).toMatchObject({
      state: "pending",
      attemptCount: 1,
      lastError: "Error",
    });
    expect(JSON.parse(outbox?.payloadJson ?? "{}")).toMatchObject({
      subject: "general",
      email: "person@example.com",
    });
    await database.prepare(
      "UPDATE membership SET status = 'disabled' WHERE issuer = ? AND subject = ?",
    ).bind(issuer, "root").run();
    const outboxRow = await database.prepare(
      `SELECT id, issuer, kind, dedupeKey, payloadJson, state,
         attemptCount, createdAt, updatedAt
       FROM email_outbox`,
    ).first<EmailOutboxRow>();
    if (!outboxRow) throw new Error("Outbox row was not persisted");
    const retry = await buildDispatchMessage(database, "test-client", outboxRow);
    expect(retry).toMatchObject({
      payload: {
        recipients: ["backup@example.com"],
      },
    });
  });

  it("fails closed when no recipient is available", async () => {
    const database = sqliteDatabase();
    const dispatch = vi.fn();
    const app = createApp({
      verifyContactTurnstile: vi.fn().mockResolvedValue(undefined),
      dispatchContact: dispatch,
    });
    const response = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "general",
          name: "Person",
          email: "person@example.com",
          message: "Hello",
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(response.status).toBe(503);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("allows only tenant admins to override and reset routing", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", ["member", "tenant_admin"]);
    await seedMember(database, "sponsorship", ["member", "tenant_contact"]);
    await seedMember(database, "events", ["member", "delegate_contact"]);
    await seedMember(database, "delegate", ["member", "delegate_admin"]);
    const actor = vi.fn<() => Promise<VerifiedIdentity>>()
      .mockResolvedValueOnce(identity("delegate"))
      .mockResolvedValue(identity("root"));
    const app = createApp({ verifier: actor });

    const forbidden = await request(
      app,
      database,
      "GET",
      "/v1/admin/contact-routing",
    );
    expect(forbidden.status).toBe(403);

    const updated = await request(
      app,
      database,
      "PATCH",
      "/v1/admin/contact-routing/sponsorship",
      {
        mode: "custom",
        recipients: ["Sponsorship@Example.com", "events@example.com"],
      },
    );
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toMatchObject({
      subject: "sponsorship",
      mode: "custom",
      recipients: ["sponsorship@example.com", "events@example.com"],
    });

    const listed = await request(
      app,
      database,
      "GET",
      "/v1/admin/contact-routing",
    );
    expect(listed.status).toBe(200);
    const listing = await listed.json() as {
      routes: Array<{ subject: string; mode: string; recipients: string[] }>;
    };
    expect(listing.routes.find((route) => route.subject === "general")).toMatchObject({
      mode: "tenant_contacts",
      recipients: ["sponsorship@example.com"],
    });
    expect(listing.routes.find((route) => route.subject === "sponsorship")).toMatchObject({
      mode: "custom",
      recipients: ["sponsorship@example.com", "events@example.com"],
    });
    const audit = await database.prepare(
      `SELECT detailsJson
       FROM admin_audit
       WHERE action = 'contact_routing_updated'`,
    ).first<{ detailsJson: string }>();
    expect(JSON.parse(audit!.detailsJson)).toEqual({
      subject: "sponsorship",
      mode: "custom",
      recipientCount: 2,
    });
    expect(audit!.detailsJson).not.toContain("@");

    const reset = await request(
      app,
      database,
      "PATCH",
      "/v1/admin/contact-routing/sponsorship",
      { mode: "tenant_contacts" },
    );
    expect(reset.status).toBe(200);
    await expect(reset.json()).resolves.toMatchObject({
      subject: "sponsorship",
      mode: "tenant_contacts",
      recipients: ["sponsorship@example.com"],
    });
  });

  it("lets a tenant replace, use, and reset the contact route catalog", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    await seedMember(database, "partners", ["member", "delegate_contact"]);
    const app = createApp({
      verifier: async () => identity("root"),
      verifyContactTurnstile: vi.fn().mockResolvedValue(undefined),
      dispatchContact: vi.fn().mockResolvedValue(undefined),
    });

    const replaced = await request(
      app,
      database,
      "PUT",
      "/v1/admin/contact-routing",
      {
        routes: [
          {
            subject: "partners",
            displayName: "Partnerships",
            description: "Strategic work and collaborations",
            mode: "custom",
            recipients: ["Partners@Example.com"],
          },
          {
            subject: "member-help",
            displayName: "Member help",
            mode: "tenant_contacts",
          },
        ],
      },
    );
    expect(replaced.status).toBe(200);
    const replacement = await replaced.json() as {
      routes: Array<Record<string, unknown>>;
    };
    expect(replacement.routes).toHaveLength(2);
    expect(replacement.routes[0]).toMatchObject({
      subject: "partners",
      displayName: "Partnerships",
      description: "Strategic work and collaborations",
      mode: "custom",
      recipients: ["partners@example.com"],
    });
    expect(replacement.routes[1]).toMatchObject({
      subject: "member-help",
      displayName: "Member help",
      mode: "tenant_contacts",
    });

    const patched = await request(
      app,
      database,
      "PATCH",
      "/v1/admin/contact-routing/partners",
      { mode: "tenant_contacts" },
    );
    expect(patched.status).toBe(200);
    await expect(patched.json()).resolves.toMatchObject({
      subject: "partners",
      displayName: "Partnerships",
      mode: "tenant_contacts",
      recipients: ["root@example.com"],
    });

    const catalog = await app.request(
      `${origin}/v1/contact/subjects`,
      undefined,
      environment(database),
    );
    expect(catalog.status).toBe(200);
    await expect(catalog.json()).resolves.toEqual({
      subjects: [
        {
          subject: "partners",
          displayName: "Partnerships",
          description: "Strategic work and collaborations",
        },
        { subject: "member-help", displayName: "Member help" },
      ],
    });

    const submitted = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "partners",
          name: "Person",
          email: "person@example.com",
          message: "Let us work together.",
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(submitted.status).toBe(202);

    const unavailable = await app.request(
      `${origin}/v1/contact`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: "general",
          name: "Person",
          email: "person@example.com",
          message: "Old route",
          turnstileToken: "token",
        }),
      },
      environment(database),
    );
    expect(unavailable.status).toBe(400);

    const reset = await request(
      app,
      database,
      "DELETE",
      "/v1/admin/contact-routing",
    );
    expect(reset.status).toBe(200);
    const resetBody = await reset.json() as {
      routes: Array<{ subject: string }>;
    };
    expect(resetBody.routes.map((route) => route.subject)).toEqual([
      "general",
      "sponsorship",
      "membership",
      "events",
      "media",
    ]);
  });

  it("rejects invalid and duplicate customer route definitions", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    const app = createApp({ verifier: async () => identity("root") });

    const duplicate = await request(
      app,
      database,
      "PUT",
      "/v1/admin/contact-routing",
      {
        routes: [
          { subject: "help", displayName: "Help", mode: "tenant_contacts" },
          { subject: "help", displayName: "More help", mode: "tenant_contacts" },
        ],
      },
    );
    expect(duplicate.status).toBe(400);

    const invalidKey = await request(
      app,
      database,
      "PUT",
      "/v1/admin/contact-routing",
      {
        routes: [{
          subject: "../admin",
          displayName: "Invalid",
          mode: "tenant_contacts",
        }],
      },
    );
    expect(invalidKey.status).toBe(400);
    expect(await database.prepare(
      "SELECT COUNT(*) AS count FROM contact_route",
    ).first()).toEqual({ count: 0 });
  });

  it("rejects customer catalog recipients without an allowed role", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    await seedMember(database, "ordinary", ["member"]);
    const app = createApp({ verifier: async () => identity("root") });

    const response = await request(
      app,
      database,
      "PUT",
      "/v1/admin/contact-routing",
      {
        routes: [{
          subject: "help",
          displayName: "Help",
          mode: "custom",
          recipients: ["ordinary@example.com"],
        }],
      },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "invalid_recipient_role",
    });
  });

  it("rejects duplicate and empty custom recipient lists", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    await seedMember(database, "member", ["member"]);
    const app = createApp({ verifier: async () => identity("root") });

    for (const recipients of [
      [],
      ["same@example.com", "SAME@example.com"],
    ]) {
      const response = await request(
        app,
        database,
        "PATCH",
        "/v1/admin/contact-routing/events",
        { mode: "custom", recipients },
      );
      expect(response.status).toBe(400);
    }
  });

  it("preserves the last active tenant contact", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    const app = createApp({ verifier: async () => identity("root") });

    const patched = await request(
      app,
      database,
      "PATCH",
      "/v1/admin/members/root",
      { roles: ["member", "tenant_admin"] },
    );
    expect(patched.status).toBe(409);
    await expect(patched.json()).resolves.toEqual({
      error: "last_tenant_contact_required",
    });

    const deleted = await request(
      app,
      database,
      "DELETE",
      "/v1/admin/members/root",
    );
    expect(deleted.status).toBe(409);
    await expect(deleted.json()).resolves.toEqual({
      error: "last_tenant_contact_required",
    });
  });

  it("rejects custom recipients without an allowed active role", async () => {
    const database = sqliteDatabase();
    await seedMember(database, "root", [
      "member",
      "tenant_admin",
      "tenant_contact",
    ]);
    await seedMember(database, "ordinary", ["member"]);
    const app = createApp({ verifier: async () => identity("root") });

    const response = await request(
      app,
      database,
      "PATCH",
      "/v1/admin/contact-routing/general",
      {
        mode: "custom",
        recipients: ["ordinary@example.com"],
      },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "invalid_recipient_role",
    });
  });
});

describe("Turnstile verification", () => {
  it("fails closed when verification configuration is missing", async () => {
    await expect(verifyContactTurnstile({
      secret: undefined,
      token: "token",
      remoteIp: null,
      expectedHostnames: new Set(["localhost"]),
    })).rejects.toBeInstanceOf(TurnstileUnavailable);
  });

  it("requires a successful contact action on an allowed hostname", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(Response.json({
      success: true,
      action: "different-action",
      hostname: "localhost",
    }));
    await expect(verifyContactTurnstile({
      secret: "test-turnstile-secret",
      token: "token",
      remoteIp: null,
      expectedHostnames: new Set(["localhost"]),
      fetchImpl,
    })).rejects.toBeInstanceOf(TurnstileRejected);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

function request(
  app: ReturnType<typeof createApp>,
  database: D1Database,
  method: string,
  path: string,
  body?: unknown,
) {
  return app.request(
    `${origin}${path}`,
    {
      method,
      headers: body === undefined
        ? { Authorization: "DPoP token", DPoP: "proof" }
        : {
            Authorization: "DPoP token",
            DPoP: "proof",
            "Content-Type": "application/json",
          },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    environment(database),
  );
}

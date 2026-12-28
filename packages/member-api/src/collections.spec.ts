import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VerifiedIdentity } from "./auth.js";
import { createApp } from "./worker.js";

function sqliteDatabase(): D1Database {
  const database = new DatabaseSync(":memory:");
  const migrations = resolve(import.meta.dirname, "../migrations");
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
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
  } as unknown as D1Database;
}

const ISSUER = "https://idp.example.com";
const ORIGIN = "http://localhost:8787";
const ROOT = "root-subject";
const DELEGATE = "delegate-subject";
const MEMBER = "member-subject";
const DISABLED = "disabled-subject";

const collectionConfig: {
  jobs: {
    publicRead: boolean;
    publicFields: string[];
    schema: Record<string, unknown>;
  };
  members_only: {
    publicRead: boolean;
    publicFields: string[];
  };
} = {
  jobs: {
    publicRead: true,
    publicFields: ["title", "location", "closes", "workMode"],
    schema: {
      type: "object",
      additionalProperties: true,
      required: ["title", "workMode", "closes"],
      properties: {
        title: { type: "string", minLength: 1 },
        workMode: { enum: ["remote", "hybrid", "onsite"] },
        closes: { type: "string", minLength: 10 },
      },
    },
  },
  members_only: {
    publicRead: false,
    publicFields: [],
  },
};

afterEach(() => vi.restoreAllMocks());

function env(database: D1Database) {
  return {
    APP_DB: database,
    BUILD_VERSION: "test",
    ENVIRONMENT: "development",
    IDP_ISSUER: ISSUER,
    TENANT_ID: "example",
    ENTITY_COLLECTIONS_JSON: JSON.stringify(collectionConfig),
    MEMBER_API_ORIGIN: ORIGIN,
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
    ALLOWED_ORIGINS: "http://localhost:5173",
    MEMBER_API_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
  } as unknown as Env;
}

function seedMember(
  database: D1Database,
  subject: string,
  roles: string[],
  status = "active",
) {
  database.prepare(
    `INSERT INTO membership (
       id, issuer, subject, identityEmail, identityDisplayName, status, rolesJson,
       createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    `member-${subject}`,
    ISSUER,
    subject,
    `${subject}@example.com`,
    subject,
    status,
    JSON.stringify(roles),
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000Z",
  ).run();
}

function fixture() {
  const database = sqliteDatabase();
  seedMember(database, ROOT, ["member", "tenant_admin"]);
  seedMember(database, DELEGATE, ["member", "delegate_admin"]);
  seedMember(database, MEMBER, ["member"]);
  seedMember(database, DISABLED, ["member"], "disabled");
  const app = createApp({
    verifier: async (authorization) => {
      const subject = authorization?.replace(/^Bearer /u, "") ?? "";
      return { sub: subject, email: `${subject}@example.com` } satisfies VerifiedIdentity;
    },
  });
  const request = (
    method: string,
    path: string,
    options: { subject?: string; body?: unknown; headers?: HeadersInit } = {},
  ) => {
    const headers = new Headers(options.headers);
    if (options.subject) headers.set("Authorization", `Bearer ${options.subject}`);
    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    }, env(database));
  };
  return { database, request };
}

describe("entity collections", () => {
  it("enforces member, admin, public, and ETag projections", async () => {
    const { request } = fixture();
    const data = {
      title: "Principal Engineer",
      location: "Remote",
      workMode: "remote",
      closes: "2026-12-31",
      applyUrl: "https://jobs.example.test/apply",
      salary: "$180,000",
      internalNotes: "Do not expose publicly",
    };
    const created = await request("POST", "/v1/collections/jobs", {
      subject: DELEGATE,
      body: { data },
    });
    expect(created.status).toBe(201);
    const draft = await created.json() as { id: string; version: number };
    expect(draft.version).toBe(1);
    expect(created.headers.get("ETag")).toBe('W/"1"');

    const anonymousDraft = await request(
      "GET",
      `/v1/collections/jobs/${draft.id}`,
    );
    expect(anonymousDraft.status).toBe(404);

    const published = await request(
      "PATCH",
      `/v1/collections/jobs/${draft.id}`,
      {
        subject: DELEGATE,
        headers: { "If-Match": 'W/"1"' },
        body: { status: "published" },
      },
    );
    expect(published.status).toBe(200);
    const publishedRecord = await published.json() as {
      version: number;
      status: string;
    };
    expect(publishedRecord).toMatchObject({ status: "published", version: 2 });

    const publicRecord = await request(
      "GET",
      `/v1/tenants/example/collections/jobs/${draft.id}`,
    );
    expect(publicRecord.status).toBe(200);
    expect(publicRecord.headers.get("ETag")).toBe('W/"2"');
    expect(publicRecord.headers.get("Cache-Control")).toContain("public");
    await expect(publicRecord.json()).resolves.toMatchObject({
      data: {
        title: data.title,
        location: data.location,
        workMode: data.workMode,
        closes: data.closes,
      },
    });
    const publicBody = await request(
      "GET",
      `/v1/collections/jobs/${draft.id}`,
    );
    expect(
      JSON.stringify(await publicBody.json()),
    ).not.toContain(data.applyUrl);

    const memberRecord = await request(
      "GET",
      `/v1/collections/jobs/${draft.id}`,
      { subject: MEMBER },
    );
    await expect(memberRecord.json()).resolves.toMatchObject({
      data,
      version: 2,
    });

    const stale = await request(
      "PATCH",
      `/v1/collections/jobs/${draft.id}`,
      {
        subject: DELEGATE,
        headers: { "If-Match": 'W/"1"' },
        body: { data: { title: "Stale update" } },
      },
    );
    expect(stale.status).toBe(412);
    await expect(stale.json()).resolves.toEqual({
      error: "precondition_failed",
    });

    const notModified = await request(
      "GET",
      `/v1/collections/jobs/${draft.id}`,
      { headers: { "If-None-Match": 'W/"2"' } },
    );
    expect(notModified.status).toBe(304);

    const disabled = await request("GET", "/v1/collections/jobs", {
      subject: DISABLED,
    });
    expect(disabled.status).toBe(403);
  });

  it("uses keyset pagination, data filtering, and range sorting", async () => {
    const { request } = fixture();
    for (const [title, closes] of [
      ["First", "2026-12-01"],
      ["Second", "2026-12-15"],
      ["Third", "2027-01-01"],
    ]) {
      const response = await request("POST", "/v1/collections/jobs", {
        subject: ROOT,
        body: {
          status: "published",
          data: {
            title,
            closes,
            workMode: "remote",
            location: "Remote",
            internalRank: Number(title.length),
          },
        },
      });
      expect(response.status).toBe(201);
    }
    const ignored = await request("POST", "/v1/collections/jobs", {
      subject: ROOT,
      body: {
        status: "published",
        data: {
          title: "Office",
          closes: "2026-12-02",
          workMode: "onsite",
          location: "Chicago",
        },
      },
    });
    expect(ignored.status).toBe(201);

    const first = await request(
      "GET",
      "/v1/collections/jobs?limit=1&sort=data.closes&data.workMode=remote&data.closes_gte=2026-12-01",
    );
    expect(first.status).toBe(200);
    const firstPage = await first.json() as {
      items: Array<{ data: { title: string } }>;
      nextCursor: string;
    };
    expect(firstPage.items.map((item) => item.data.title)).toEqual(["First"]);
    expect(firstPage.nextCursor).toBeTruthy();

    const second = await request(
      "GET",
      `/v1/collections/jobs?limit=1&sort=data.closes&data.workMode=remote&data.closes_gte=2026-12-01&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
    );
    const secondPage = await second.json() as {
      items: Array<{ data: { title: string } }>;
      nextCursor: string;
    };
    expect(secondPage.items.map((item) => item.data.title)).toEqual(["Second"]);

    const third = await request(
      "GET",
      `/v1/collections/jobs?limit=1&sort=data.closes&data.workMode=remote&data.closes_gte=2026-12-01&cursor=${encodeURIComponent(secondPage.nextCursor)}`,
    );
    const thirdPage = await third.json() as {
      items: Array<{ data: { title: string } }>;
      nextCursor: string | null;
    };
    expect(thirdPage.items.map((item) => item.data.title)).toEqual(["Third"]);
    expect(thirdPage.nextCursor).toBeNull();

    const tenantMismatch = await request(
      "GET",
      "/v1/tenants/other/collections/jobs",
    );
    expect(tenantMismatch.status).toBe(404);
  });

  it("validates schemas and restricts archive and purge operations", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const { database, request } = fixture();
    const invalid = await request("POST", "/v1/collections/jobs", {
      subject: ROOT,
      body: {
        data: { title: "", workMode: "office", closes: "soon" },
      },
    });
    expect(invalid.status).toBe(422);
    await expect(invalid.json()).resolves.toEqual({ error: "invalid_record" });

    // A `$schema` declaration is ignored by the no-eval interpreter.
    const original = collectionConfig.jobs.schema;
    collectionConfig.jobs.schema = {
      ...original,
      $schema: "http://json-schema.org/draft-07/schema#",
      properties: {
        ...(original.properties as Record<string, unknown>),
        kind: { const: "job" },
        tags: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["label"],
            properties: {
              label: { type: "string", minLength: 1 },
              note: { type: ["string", "null"] },
            },
            additionalProperties: false,
          },
        },
        owner: {
          type: ["object", "null"],
          properties: {
            name: { type: "string", minLength: 1 },
          },
        },
      },
    };
    try {
      const created = await request("POST", "/v1/collections/jobs", {
        subject: ROOT,
        body: {
          data: {
            title: "Ref",
            workMode: "remote",
            closes: "2026-12-31",
            kind: "job",
            tags: [{ label: "Featured", note: null }],
            owner: null,
          },
        },
      });
      expect(created.status).toBe(201);
      const emptyItems = await request("POST", "/v1/collections/jobs", {
        subject: ROOT,
        body: {
          data: {
            title: "Ref",
            workMode: "remote",
            closes: "2026-12-31",
            kind: "job",
            tags: [],
            owner: null,
          },
        },
      });
      expect(emptyItems.status).toBe(422);
      await expect(emptyItems.json()).resolves.toEqual({
        error: "invalid_record",
      });
      const invalidNestedData = await request("POST", "/v1/collections/jobs", {
        subject: ROOT,
        body: {
          data: {
            title: "Ref",
            workMode: "remote",
            closes: "2026-12-31",
            kind: "event",
            tags: [{ label: "Featured", note: 42, unexpected: true }],
            owner: null,
          },
        },
      });
      expect(invalidNestedData.status).toBe(422);
      await expect(invalidNestedData.json()).resolves.toEqual({
        error: "invalid_record",
      });
    } finally {
      collectionConfig.jobs.schema = original;
    }

    collectionConfig.jobs.schema = {
      ...original,
      properties: {
        ...(original.properties as Record<string, unknown>),
        optional: { $ref: "#/definitions/missing" },
      },
    };
    try {
      const invalidCompile = await request("POST", "/v1/collections/jobs", {
        subject: ROOT,
        body: {
          data: { title: "Invalid", workMode: "remote", closes: "2026-12-31" },
        },
      });
      expect(invalidCompile.status).toBe(503);
      await expect(invalidCompile.json()).resolves.toEqual({
        error: "service_unavailable",
      });
    } finally {
      collectionConfig.jobs.schema = original;
    }

    const privateCollection = await request(
      "GET",
      "/v1/collections/members_only",
    );
    expect(privateCollection.status).toBe(401);
    const unauthenticatedWrite = await request(
      "POST",
      "/v1/collections/jobs",
      {
        body: {
          data: {
            title: "Public write",
            workMode: "remote",
            closes: "2026-12-31",
          },
        },
      },
    );
    expect(unauthenticatedWrite.status).toBe(401);

    const created = await request("POST", "/v1/collections/jobs", {
      subject: DELEGATE,
      body: {
        status: "published",
        data: {
          title: "Developer",
          workMode: "remote",
          closes: "2026-12-31",
        },
      },
    });
    const record = await created.json() as { id: string; version: number };
    const archive = await request(
      "DELETE",
      `/v1/collections/jobs/${record.id}`,
      { subject: DELEGATE },
    );
    expect(archive.status).toBe(204);

    const purgeDenied = await request(
      "DELETE",
      `/v1/collections/jobs/${record.id}?purge=true`,
      { subject: DELEGATE },
    );
    expect(purgeDenied.status).toBe(403);

    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId,
         status, attributesJson, source, createdAt, updatedAt
       ) VALUES ('job-relation', ?, 'person-1', 'applicant', 'jobs', ?,
         'active', '{}', 'test', ?, ?)`,
    ).bind(
      ISSUER,
      record.id,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ).run();
    const purgeInUse = await request(
      "DELETE",
      `/v1/collections/jobs/${record.id}?purge=true`,
      {
        subject: ROOT,
        headers: { "If-Match": 'W/"2"' },
      },
    );
    expect(purgeInUse.status).toBe(409);
    await database.prepare(
      "DELETE FROM person_relationship WHERE id = 'job-relation'",
    ).run();

    const purge = await request(
      "DELETE",
      `/v1/collections/jobs/${record.id}?purge=true`,
      {
        subject: ROOT,
        headers: { "If-Match": 'W/"2"' },
      },
    );
    expect(purge.status).toBe(204);
    const audit = await database.prepare(
      `SELECT action FROM admin_audit
       WHERE action LIKE 'entity_%'
       ORDER BY createdAt`,
    ).all<{ action: string }>();
    expect(audit.results.map((row) => row.action)).toEqual([
      "entity_created",
      "entity_created",
      "entity_archived",
      "entity_purged",
    ]);
    expect(errorLog).toHaveBeenCalledWith(
      "entity_schema_validation_failed",
      expect.objectContaining({
        outcome: "failure",
        route: "/v1/collections/jobs",
        violations: expect.any(Array),
      }),
    );
    expect(errorLog).toHaveBeenCalledWith(
      "entity_schema_configuration_invalid",
      {
        outcome: "failure",
        route: "/v1/collections/jobs",
        reason: "SchemaConfigurationError",
      },
    );
  });
});

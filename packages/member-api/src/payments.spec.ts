import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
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
const stripeSecret = "whsec_test_webhook_secret_32_bytes_long";

function environment(database: D1Database) {
  return {
    APP_DB: database,
    BUILD_VERSION: "test",
    ENVIRONMENT: "development",
    IDP_ISSUER: issuer,
    IDP_CLIENT_ID: "test-client",
    TENANT_ID: "example",
    TENANT_NAME: "Example",
    ENTITY_COLLECTIONS_JSON: "{}",
    MEMBER_API_ORIGIN: origin,
    PUBLIC_APP_ORIGIN: "http://localhost:5173",
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
    ALLOWED_ORIGINS: "http://localhost:5173",
    STRIPE_WEBHOOK_SECRET: stripeSecret,
    MEMBER_API_IP_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    STRIPE_WEBHOOK_RATE_LIMIT: {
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
    CONTACT_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
  } as unknown as Env;
}

async function stripeSignature(body: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(stripeSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  );
  const hex = [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestamp},v1=${hex}`;
}

async function seedPerson(database: D1Database): Promise<void> {
  const now = "2026-01-01T00:00:00.000Z";
  await database.prepare(
    `INSERT INTO person (
       id, issuer, tenantId, displayName, status, attributesJson, source,
       createdAt, updatedAt
     ) VALUES ('person-1', ?, 'example', 'Donor One', 'active', '{}',
       'test', ?, ?)`,
  ).bind(issuer, now, now).run();
}

describe("Stripe payment mapping", () => {
  it("validates signatures, maps payment metadata, and is idempotent", async () => {
    const database = sqliteDatabase();
    await seedPerson(database);
    const now = "2026-01-01T00:00:00.000Z";
    await database.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson, createdAt,
         updatedAt, createdBy
       ) VALUES ('spring-fund', ?, 'example', 'campaigns', 'published', '{}',
         ?, ?, 'test')`,
    ).bind(issuer, now, now).run();
    await database.prepare(
      `INSERT INTO person_relationship (
         id, issuer, personId, relationType, entityCollection, entityId, status,
         attributesJson, source, createdAt, updatedAt
       ) VALUES ('donor-relation', ?, 'person-1', 'donor', 'campaigns',
         'spring-fund', 'active', '{}', 'test', ?, ?)`,
    ).bind(issuer, now, now).run();
    const body = JSON.stringify({
      id: "evt_1",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "cs_1",
          payment_intent: "pi_1",
          amount_total: 12_500,
          currency: "USD",
          customer: "cus_1",
          client_reference_id: "ignored",
          metadata: {
            norm_person_id: "person-1",
            norm_payment_type: "donation",
            campaign: "spring-fund",
          },
          created: Math.floor(Date.now() / 1000),
        },
      },
    });
    const app = createApp();
    const signed = await stripeSignature(body);
    const request = (signature: string, payload = body) => app.request(
      `${origin}/webhooks/stripe`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": signature,
          "CF-Connecting-IP": "192.0.2.1",
        },
        body: payload,
      },
      environment(database),
    );

    expect((await request("t=1,v1=bad")).status).toBe(400);
    const accepted = await request(signed);
    expect(accepted.status).toBe(200);
    const duplicate = await request(signed);
    expect(duplicate.status).toBe(200);
    await expect(duplicate.json()).resolves.toMatchObject({ duplicate: true });
    await expect(database.prepare(
      `SELECT personId, providerPaymentId, paymentType, status, amountMinor,
         currency, reconciliationStatus, matchMethod
       FROM payment_record`,
    ).first()).resolves.toEqual({
      personId: "person-1",
      providerPaymentId: "pi_1",
      paymentType: "donation",
      status: "paid",
      amountMinor: 12_500,
      currency: "usd",
      reconciliationStatus: "matched",
      matchMethod: "metadata_person_id",
    });
    await expect(database.prepare(
      "SELECT COUNT(*) AS count FROM payment_event",
    ).first()).resolves.toEqual({ count: 1 });

    const relationBody = JSON.stringify({
      id: "evt_relation",
      type: "payment_intent.succeeded",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "pi_relation",
          amount: 5_000,
          currency: "usd",
          metadata: {
            norm_relationship_id: "donor-relation",
            norm_payment_type: "donation",
          },
          created: Math.floor(Date.now() / 1000),
        },
      },
    });
    expect((await request(
      await stripeSignature(relationBody),
      relationBody,
    )).status).toBe(200);
    expect(await database.prepare(
      `SELECT personId, relationshipId, matchMethod
       FROM payment_record WHERE providerPaymentId = 'pi_relation'`,
    ).first()).toEqual({
      personId: "person-1",
      relationshipId: "donor-relation",
      matchMethod: "relationship",
    });
  });

  it("retains unmatched payments for explicit administrative reconciliation", async () => {
    const database = sqliteDatabase();
    const eventBody = JSON.stringify({
      id: "evt_unmatched",
      type: "payment_intent.succeeded",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "pi_unmatched",
          amount: 2_500,
          currency: "cad",
          customer: "cus_unknown",
          receipt_email: "unknown@example.com",
          created: Math.floor(Date.now() / 1000),
          metadata: { norm_payment_type: "sponsorship" },
        },
      },
    });
    const verifier = async () => ({
      sub: "admin",
      email: "admin@example.com",
      name: "Admin",
    });
    await database.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, identityDisplayName, status,
         rolesJson, createdAt, updatedAt
       ) VALUES ('admin-membership', ?, 'admin', 'admin@example.com',
         'Admin', 'active', '["member","tenant_admin"]', ?, ?)`,
    ).bind(issuer, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")
      .run();
    await seedPerson(database);
    const app = createApp({ verifier });
    const ingested = await app.request(
      `${origin}/webhooks/stripe`,
      {
        method: "POST",
        headers: {
          "Stripe-Signature": await stripeSignature(eventBody),
          "Content-Type": "application/json",
        },
        body: eventBody,
      },
      environment(database),
    );
    expect(ingested.status).toBe(200);
    const payment = await database.prepare(
      "SELECT id, reconciliationStatus FROM payment_record",
    ).first<{ id: string; reconciliationStatus: string }>();
    expect(payment?.reconciliationStatus).toBe("unmatched");

    const reconciled = await app.request(
      `${origin}/v1/admin/payments/${payment!.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ personId: "person-1" }),
      },
      environment(database),
    );
    expect(reconciled.status).toBe(200);
    await expect(reconciled.json()).resolves.toMatchObject({
      personId: "person-1",
      reconciliationStatus: "matched",
      matchMethod: "admin",
    });
  });
});

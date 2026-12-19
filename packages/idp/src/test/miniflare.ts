import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";
import type { Env } from "../env.js";
import type { TenantBranding } from "../tenant.js";

class SuccessRateLimit implements RateLimit {
  async limit(): Promise<RateLimitOutcome> {
    return { success: true };
  }
}

class NoopEmailQueue {
  async send(): Promise<void> {}
}

export interface IdpTestEnvironment {
  mf: Miniflare;
  db: D1Database;
  env: Env;
}

export async function setupIdpEnvironment(
  overrides: Partial<Env> = {},
): Promise<IdpTestEnvironment> {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: ["DB"],
    compatibilityDate: "2026-07-08",
    compatibilityFlags: ["nodejs_compat"],
  });
  const db = await mf.getD1Database("DB");
  const migrations = resolve(import.meta.dirname, "../../migrations");
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    const migration = readFileSync(resolve(migrations, file), "utf8")
      .replace(/^--.*$/gmu, "");
    for (const statement of splitMigration(migration)) {
      await db.prepare(statement).run();
    }
  }
  const successLimit = new SuccessRateLimit();
  const env: Env = {
    DB: db,
    EMAIL_QUEUE: new NoopEmailQueue(),
    MAGIC_LINK_IP_RATE_LIMIT: successLimit,
    MAGIC_LINK_EMAIL_RATE_LIMIT: successLimit,
    PASSKEY_RATE_LIMIT: successLimit,
    TOKEN_IP_RATE_LIMIT: successLimit,
    TOKEN_CLIENT_RATE_LIMIT: successLimit,
    USERINFO_IP_RATE_LIMIT: successLimit,
    ENVIRONMENT: "development",
    IDP_ISSUER: "https://auth.customer.example",
    APP_ORIGIN: "https://auth.customer.example",
    WEB_ORIGINS: "https://app.customer.example",
    LOG_LEVEL: "debug",
    MAIL_FROM: "no-reply@customer.example",
    MAIL_PROVIDER: "test",
    SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY: "test-public-key",
    IDP_OIDC_CLIENT_ID: "test-oidc-client",
    IDP_REDIRECT_URI: "http://127.0.0.1:9393/callback",
    MEMBER_API_ORIGIN: "https://api.customer.example",
    INTERNAL_IDENTITY_SECRET:
      "0123456789abcdef0123456789abcdef0123456789abcdef",
    MEMBER_API: {
      async fetch() {
        return Response.json({
          membership_id: "member-1",
          membership_status: "active",
          membership_version: 1,
          roles: ["member"],
        });
      },
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef",
    TEST_AUTH_SECRET: "0123456789abcdef0123456789abcdef",
    BUILD_VERSION: "test",
    ...overrides,
  };
  return { mf, db, env };
}

function splitMigration(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  for (const line of sql.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    current += `${line}\n`;
    const isTrigger = /^CREATE\s+TRIGGER/imu.test(current);
    const statementEnd = trimmed.endsWith(";") && (!isTrigger || /^END;$/iu.test(trimmed));
    if (statementEnd) {
      statements.push(current.trim());
      current = "";
    }
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

export async function teardownIdpEnvironment(test: IdpTestEnvironment): Promise<void> {
  await test.mf.dispose();
}

export function failDatabaseQuery(db: D1Database, queryPrefix: string): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          if (sql.startsWith(queryPrefix)) throw new Error("D1 unavailable");
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function seedIdentity(db: D1Database, userId = "11111111-1111-4111-8111-111111111111"): Promise<void> {
  const timestamp = new Date().toISOString();
  await db.prepare(
    "INSERT INTO user (id, name, email, emailVerified, status, createdAt, updatedAt) VALUES (?, ?, ?, 1, 'active', ?, ?)",
  ).bind(userId, "Test Person", "person@example.com", timestamp, timestamp).run();
}

export async function seedClient(
  db: D1Database,
  clientSecretHash: string | null,
  options: {
    id?: string;
    clientId?: string;
    redirectUri?: string;
    branding?: TenantBranding;
    dpopBoundAccessTokens?: boolean;
  } = {},
): Promise<void> {
  const timestamp = new Date().toISOString();
  await db.prepare(
    `INSERT INTO oauthClient (
      id, clientId, clientSecret, disabled, skipConsent, scopes, redirectUris,
      postLogoutRedirectUris, enableEndSession, tokenEndpointAuthMethod,
      applicationType, grantTypes, responseTypes,
      requirePKCE, dpopBoundAccessTokens, createdAt, updatedAt, name, metadata
    ) VALUES (?, ?, ?, 0, 1, ?, ?, ?, 1, ?,
      'native', ?, ?, 1, ?, ?, ?, 'Local test', ?)`,
  ).bind(
    options.id ?? "22222222-2222-4222-8222-222222222222",
    options.clientId ?? "test-oidc-client",
    clientSecretHash,
    JSON.stringify(clientSecretHash === null
      ? ["openid", "profile", "email", "offline_access"] : ["openid", "profile", "email"]),
    JSON.stringify([options.redirectUri ?? "http://127.0.0.1:9393/callback"]),
    JSON.stringify([
      new URL(options.redirectUri ?? "http://127.0.0.1:9393/callback").origin,
    ]),
    clientSecretHash === null ? "none" : "client_secret_basic",
    JSON.stringify(clientSecretHash === null
      ? ["authorization_code", "refresh_token"] : ["authorization_code"]),
    JSON.stringify(["code"]),
    options.dpopBoundAccessTokens === false ? 0 : 1,
    timestamp,
    timestamp,
    JSON.stringify({
      displayName: "Local Test",
      emailFromName: "Local Test",
      ...(options.branding ? { branding: options.branding } : {}),
    }),
  ).run();
}

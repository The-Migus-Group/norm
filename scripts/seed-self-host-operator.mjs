#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { isMainModule } from "./is-main-module.mjs";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ACCOUNT_PATTERN = /^[0-9a-f]{32}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const SOURCE_ROLES = [
  "member",
  "tenant_admin",
  "tenant_contact",
];

export class SelfHostBootstrapError extends Error {
  constructor(message) {
    super(message);
    this.name = "SelfHostBootstrapError";
  }
}

function fail(message) {
  throw new SelfHostBootstrapError(message);
}

function stringValue(value, field, maxLength = 2048) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    fail(`${field} is required`);
  }
  return value;
}

function canonicalIssuer(value) {
  const text = stringValue(value, "issuer");
  let url;
  try {
    url = new URL(text);
  } catch {
    fail("issuer must be a URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    fail("issuer must be a canonical HTTPS origin");
  }
  return url.origin;
}

export function normalizeBootstrapEmail(value) {
  const email = stringValue(value, "email", 254).trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) fail("email must be a valid email address");
  return email;
}

function assertConfiguration(options) {
  if (
    typeof options.accountId !== "string" ||
    !ACCOUNT_PATTERN.test(options.accountId)
  ) {
    fail("accountId must be a 32-character Cloudflare account ID");
  }
  for (const [field, value] of [
    ["idpDatabaseId", options.idpDatabaseId],
    ["memberDatabaseId", options.memberDatabaseId],
  ]) {
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
      fail(`${field} must be a D1 database UUID`);
    }
  }
  const token = stringValue(options.apiToken, "apiToken");
  const name = stringValue(options.name, "name", 200).trim();
  if (!name) fail("name must not be blank");
  if (
    options.environment !== "staging" &&
    options.environment !== "production"
  ) {
    fail("environment must be staging or production");
  }
  if (options.confirmation !== options.environment) {
    fail(
      `--confirm-environment=${options.environment} is required`,
    );
  }
  return {
    ...options,
    apiToken: token,
    issuer: canonicalIssuer(options.issuer),
    email: normalizeBootstrapEmail(options.email),
    name,
  };
}

async function d1Batch(fetchImpl, target, statements) {
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/d1/database/${target.databaseId}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        statements.length === 1
          ? statements[0]
          : { batch: statements },
      ),
    },
  );
  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.success !== true || !payload.result) {
    fail("Cloudflare D1 bootstrap request failed");
  }
  const results = Array.isArray(payload.result)
    ? payload.result
    : [payload.result];
  if (
    results.length !== statements.length ||
    results.some(
      (result) =>
        result?.success !== true ||
        !Array.isArray(result.results),
    )
  ) {
    fail("Cloudflare D1 bootstrap statement failed");
  }
  return results.map((result) => result.results);
}

export async function seedSelfHostOperator(options) {
  const config = assertConfiguration(options);
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date().toISOString());
  const uuid = options.uuid ?? randomUUID;
  const timestamp = now();
  const idpTarget = {
    accountId: config.accountId,
    databaseId: config.idpDatabaseId,
    apiToken: config.apiToken,
  };
  const memberTarget = {
    accountId: config.accountId,
    databaseId: config.memberDatabaseId,
    apiToken: config.apiToken,
  };
  const candidateSubject = uuid();
  const [, identityRows] = await d1Batch(fetchImpl, idpTarget, [
    {
      sql: `INSERT INTO user (
        id, name, email, emailVerified, status, createdAt, updatedAt
      ) VALUES (?, ?, ?, 0, 'active', ?, ?)
      ON CONFLICT(email) DO NOTHING`,
      params: [
        candidateSubject,
        config.name,
        config.email,
        timestamp,
        timestamp,
      ],
    },
    {
      sql: "SELECT id, name, email, status FROM user WHERE email = ?",
      params: [config.email],
    },
  ]);
  const identity = identityRows?.[0];
  if (
    !identity ||
    typeof identity.id !== "string" ||
    identity.email !== config.email
  ) {
    fail("Unable to resolve the bootstrap identity");
  }
  if (identity.status !== "active") {
    fail("The bootstrap identity exists but is not active");
  }
  const [existingRows, adminRows] = await d1Batch(
    fetchImpl,
    memberTarget,
    [
      {
        sql: "SELECT id, subject, status, identityKind, rolesJson FROM membership WHERE issuer = ? AND subject = ?",
        params: [config.issuer, identity.id],
      },
      {
        sql: `SELECT subject
          FROM membership
          WHERE issuer = ?
            AND status = 'active'
            AND identityKind = 'human'
            AND json_valid(rolesJson)
            AND EXISTS (
              SELECT 1
              FROM json_each(rolesJson)
              WHERE value = 'tenant_admin'
            )`,
        params: [config.issuer],
      },
    ],
  );
  const otherAdmin = adminRows.find(
    (row) => row.subject !== identity.id,
  );
  if (otherAdmin) {
    fail(
      "An active human tenant administrator already exists; bootstrap is one-time",
    );
  }
  const existing = existingRows?.[0];
  if (
    existing &&
    existing.identityKind !== "human"
  ) {
    fail("The bootstrap membership is not a human membership");
  }
  const membershipId = existing?.id ?? uuid();
  const auditId = uuid();
  await d1Batch(fetchImpl, memberTarget, [
    {
      sql: `INSERT INTO membership (
        id, issuer, subject, identityEmail, identityDisplayName, status,
        rolesJson, identityKind, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, 'active', ?, 'human', ?, ?)
      ON CONFLICT(issuer, subject) DO UPDATE SET
        identityEmail = excluded.identityEmail,
        identityDisplayName = excluded.identityDisplayName,
        status = 'active',
        rolesJson = excluded.rolesJson,
        identityKind = 'human',
        version = membership.version + 1,
        updatedAt = excluded.updatedAt`,
      params: [
        membershipId,
        config.issuer,
        identity.id,
        config.email,
        config.name,
        JSON.stringify(SOURCE_ROLES),
        timestamp,
        timestamp,
      ],
    },
    {
      sql: `INSERT INTO admin_audit (
        id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
      ) VALUES (?, ?, ?, 'self_host_operator_bootstrapped', ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`,
      params: [
        auditId,
        config.issuer,
        identity.id,
        identity.id,
        JSON.stringify({
          source: "public-self-host-bootstrap",
          roles: SOURCE_ROLES,
        }),
        timestamp,
      ],
    },
  ]);
  return {
    subject: identity.id,
    environment: config.environment,
    issuer: config.issuer,
    roles: [...SOURCE_ROLES],
  };
}

function argument(name) {
  const prefix = `--${name}=`;
  const equal = process.argv.find((value) =>
    value.startsWith(prefix),
  );
  if (equal) return equal.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function requiredArgument(name) {
  const value = argument(name)?.trim();
  if (!value) fail(`--${name} is required`);
  return value;
}

async function run() {
  if (process.env.CI === "true") {
    fail("Self-host operator bootstrap is disabled in CI");
  }
  const accountId =
    argument("account-id") ??
    process.env.CLOUDFLARE_ACCOUNT_ID;
  const idpDatabaseId =
    argument("idp-database-id") ??
    process.env.IDP_D1_DATABASE_ID;
  const memberDatabaseId =
    argument("member-database-id") ??
    process.env.MEMBER_D1_DATABASE_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !idpDatabaseId || !memberDatabaseId || !apiToken) {
    fail(
      "CLOUDFLARE_ACCOUNT_ID, IDP_D1_DATABASE_ID, MEMBER_D1_DATABASE_ID, and CLOUDFLARE_API_TOKEN are required",
    );
  }
  const result = await seedSelfHostOperator({
    accountId,
    idpDatabaseId,
    memberDatabaseId,
    apiToken,
    issuer: requiredArgument("issuer"),
    email: requiredArgument("email"),
    name: requiredArgument("name"),
    environment: requiredArgument("environment"),
    confirmation: requiredArgument("confirm-environment"),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (await isMainModule(import.meta.url)) {
  run().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : "unknown bootstrap error"}\n`,
    );
    process.exitCode = 1;
  });
}

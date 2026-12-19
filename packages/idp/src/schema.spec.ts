import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupIdpEnvironment, teardownIdpEnvironment, seedIdentity, type IdpTestEnvironment } from "./test/miniflare.js";

describe("D1 disabled-user triggers", () => {
  let test: IdpTestEnvironment;
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeAll(async () => {
    test = await setupIdpEnvironment();
    await seedIdentity(test.db, userId);
  });
  afterAll(async () => teardownIdpEnvironment(test));

  it("atomically rejects session writes after disable", async () => {
    await test.db.prepare("UPDATE user SET status = 'disabled' WHERE id = ?").bind(userId).run();
    await expect(test.db.prepare(
      "INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("s1", future(), "token", now(), now(), userId).run()).rejects.toThrow();
  });

  it("rejects passkey inserts and updates for a disabled user", async () => {
    await expect(test.db.prepare(
      `INSERT INTO passkey (
        id, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt
      ) VALUES (?, ?, ?, ?, 0, 'singleDevice', 0, ?)`,
    ).bind("p1", "public", userId, "credential", now()).run()).rejects.toThrow();

    await test.db.prepare("UPDATE user SET status = 'active' WHERE id = ?").bind(userId).run();
    await test.db.prepare(
      `INSERT INTO passkey (
        id, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt
      ) VALUES (?, ?, ?, ?, 0, 'singleDevice', 0, ?)`,
    ).bind("p2", "public", userId, "credential-2", now()).run();
    await test.db.prepare("UPDATE user SET status = 'disabled' WHERE id = ?").bind(userId).run();
    await expect(test.db.prepare("UPDATE passkey SET counter = 1 WHERE id = 'p2'").run()).rejects.toThrow();
  });

  it("rejects disabled-user authorization code and token writes", async () => {
    const authorizationCode = JSON.stringify({
      type: "authorization_code",
      userId,
      query: { client_id: "test" },
    });
    await expect(test.db.prepare(
      "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("v-code", "code-hash", authorizationCode, future(), now(), now()).run()).rejects.toThrow();

    await test.db.prepare(
      `INSERT INTO oauthClient (
        id, clientId, redirectUris, tokenEndpointAuthMethod, applicationType,
        grantTypes, responseTypes, requirePKCE
      ) VALUES ('client-row', 'test', '[]', 'client_secret_basic', 'web', '[]', '[]', 1)`,
    ).run();

    await expect(test.db.prepare(
      `INSERT INTO oauthAccessToken (
        id, token, clientId, userId, expiresAt, createdAt, scopes
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("at1", "hash", "test", userId, future(), now(), "[]").run()).rejects.toThrow();
    await expect(test.db.prepare(
      `INSERT INTO oauthRefreshToken (
        id, token, clientId, userId, expiresAt, createdAt, scopes
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("rt1", "hash", "test", userId, future(), now(), "[]").run()).rejects.toThrow();
  });

  it("does not apply the authorization-code trigger to magic-link records", async () => {
    await expect(test.db.prepare(
      "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(
      "v-magic",
      "magic",
      JSON.stringify({ type: "magic-link", email: "person@example.com" }),
      future(),
      now(),
      now(),
    ).run()).resolves.toBeDefined();
  });

  it("forbids password writes required by the framework's compatibility column", async () => {
    await expect(test.db.prepare(
      `INSERT INTO account (
        id, accountId, providerId, userId, password, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind("account-1", "credential", "credential", userId, "verifier", now(), now()).run()).rejects.toThrow();
  });
});

function now(): string {
  return new Date().toISOString();
}

function future(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

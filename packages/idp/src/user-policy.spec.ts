import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearTestMailbox, createMailer, listTestMailbox } from "./email/mailer.js";
import { resolveConfig } from "./env.js";
import {
  failDatabaseQuery,
  setupIdpEnvironment,
  teardownIdpEnvironment,
  seedIdentity,
  type IdpTestEnvironment,
} from "./test/miniflare.js";
import { getActiveUser, isActiveUser, requireActiveSessionUser } from "./user-policy.js";

describe("active-user policy", () => {
  let test: IdpTestEnvironment;
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeAll(async () => {
    test = await setupIdpEnvironment();
    await seedIdentity(test.db, userId);
  });
  afterAll(async () => teardownIdpEnvironment(test));

  it("resolves active identities and fails closed after disable", async () => {
    await expect(getActiveUser(test.env, userId)).resolves.toMatchObject({
      id: userId,
      email: "person@example.com",
    });
    await test.db.prepare("UPDATE user SET status = 'disabled' WHERE id = ?").bind(userId).run();
    await expect(isActiveUser(test.env, userId)).resolves.toBe(false);
    await expect(requireActiveSessionUser(test.env, userId)).rejects.toThrow();
    await expect(getActiveUser(test.env, userId)).rejects.toThrow();
  });
});

describe("magic-link identity checks", () => {
  let test: IdpTestEnvironment;
  const userId = "11111111-1111-4111-8111-111111111111";
  const url = "https://auth.customer.example/api/auth/magic-link/verify?token=test-token";
  const binding = "b".repeat(43);

  beforeAll(async () => {
    test = await setupIdpEnvironment({ ENFORCE_SAME_BROWSER: "true" });
    await seedIdentity(test.db, userId);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearTestMailbox();
  });
  afterAll(async () => teardownIdpEnvironment(test));

  it("only sends to an active known identity", async () => {
    const mailer = createMailer(test.env, resolveConfig(test.env));
    await mailer.sendMagicLink({ email: " PERSON@example.com ", url, flow: "signin", binding });
    await mailer.sendMagicLink({ email: "unknown@example.com", url, flow: "signin", binding });
    await test.db.prepare("UPDATE user SET status = 'disabled' WHERE id = ?").bind(userId).run();
    await mailer.sendMagicLink({ email: "person@example.com", url, flow: "signin", binding });

    expect(listTestMailbox()).toHaveLength(1);
    expect(new URL(listTestMailbox()[0]!.url).searchParams.get("binding")).toBe(binding);
    await test.db.prepare("UPDATE user SET status = 'active' WHERE id = ?").bind(userId).run();
    await expect(
      mailer.sendMagicLink({ email: "person@example.com", url, flow: "signin", binding: "" }),
    ).rejects.toThrow("Invalid magic-link delivery URL");
    expect(listTestMailbox()).toHaveLength(1);
  });

  it("propagates database failures from either identity check", async () => {
    await test.db.prepare("UPDATE user SET status = 'active' WHERE id = ?").bind(userId).run();
    for (const failedQuery of ["SELECT id FROM user", "SELECT 1 AS active FROM user"]) {
      const env = { ...test.env, DB: failDatabaseQuery(test.db, failedQuery) };
      await expect(
        createMailer(env, resolveConfig(env)).sendMagicLink({ email: "person@example.com", url, flow: "signin", binding }),
      ).rejects.toThrow("D1 unavailable");
    }
    expect(listTestMailbox()).toHaveLength(0);
  });
});

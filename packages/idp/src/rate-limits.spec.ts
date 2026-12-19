import { describe, expect, it, vi } from "vitest";
import {
  enforceLimit,
  enforceMagicLinkEmailCooldown,
  enforceRollingEmailLimit,
  MAGIC_LINK_EMAIL_COOLDOWN_MS,
  normalizeEmail,
  normalizedEmailDigest,
  RateLimitRejected,
  RateLimitUnavailable,
} from "./rate-limits.js";
import { failDatabaseQuery, setupIdpEnvironment, teardownIdpEnvironment } from "./test/miniflare.js";

describe("Cloudflare rate-limit policy", () => {
  it("normalizes email keys without exposing the source email", async () => {
    expect(normalizeEmail("  PERSON@Example.COM ")).toBe("person@example.com");
    const first = await normalizedEmailDigest("PERSON@example.com");
    const second = await normalizedEmailDigest(" person@example.com ");
    expect(first).toBe(second);
    expect(first).not.toContain("person");
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });

  it("fails closed when a required binding is absent or throws", async () => {
    await expect(enforceLimit(undefined, "key")).rejects.toBeInstanceOf(RateLimitUnavailable);
    await expect(enforceLimit({
      async limit() {
        throw new Error("binding unavailable");
      },
    }, "key")).rejects.toBeInstanceOf(RateLimitUnavailable);
  });

  it("rejects an exhausted limit", async () => {
    await expect(enforceLimit({
      async limit() {
        return { success: false };
      },
    }, "key")).rejects.toBeInstanceOf(RateLimitRejected);
  });

  it("allows only one magic-link send per email during the cooldown", async () => {
    const test = await setupIdpEnvironment();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T18:00:00.000Z"));
    try {
      await expect(enforceMagicLinkEmailCooldown(test.env, "digest-only")).resolves.toBeUndefined();
      await expect(enforceMagicLinkEmailCooldown(test.env, "digest-only")).rejects.toMatchObject({
        retryAfterSeconds: 60,
      });
      vi.setSystemTime(new Date(Date.now() + MAGIC_LINK_EMAIL_COOLDOWN_MS));
      await expect(enforceMagicLinkEmailCooldown(test.env, "digest-only")).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      await teardownIdpEnvironment(test);
    }
  });

  it("fails closed when the magic-link cooldown database is unavailable", async () => {
    const test = await setupIdpEnvironment();
    try {
      test.env.DB = failDatabaseQuery(test.db, "INSERT INTO magic_link_email_cooldown");
      await expect(enforceMagicLinkEmailCooldown(test.env, "digest-only"))
        .rejects.toBeInstanceOf(RateLimitUnavailable);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("enforces five sends in a rolling hour atomically in D1", async () => {
    const test = await setupIdpEnvironment();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T18:50:00.000Z"));
    try {
      for (let count = 0; count < 5; count += 1) {
        await expect(enforceRollingEmailLimit(test.env, "digest-only")).resolves.toBeUndefined();
      }
      vi.setSystemTime(new Date(Date.now() + 20 * 60_000));
      await expect(enforceRollingEmailLimit(test.env, "digest-only")).rejects.toMatchObject({
        retryAfterSeconds: 2400,
      });
      vi.setSystemTime(new Date("2026-12-02T19:50:00.000Z"));
      await expect(enforceRollingEmailLimit(test.env, "digest-only")).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      await teardownIdpEnvironment(test);
    }
  });

  it("fails closed when the rolling email limit database is unavailable", async () => {
    const test = await setupIdpEnvironment();
    try {
      test.env.DB = failDatabaseQuery(test.db, "INSERT INTO magic_link_email_send");
      await expect(enforceRollingEmailLimit(test.env, "digest-only"))
        .rejects.toBeInstanceOf(RateLimitUnavailable);
    } finally {
      await teardownIdpEnvironment(test);
    }
  });
});

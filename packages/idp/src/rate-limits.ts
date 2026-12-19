import type { Env } from "./env.js";
import { sha256Base64Url } from "./crypto.js";

export class RateLimitUnavailable extends Error {
  constructor() {
    super("Rate limit service unavailable");
    this.name = "RateLimitUnavailable";
  }
}

export class RateLimitRejected extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = 60) {
    super("Rate limit exceeded");
    this.name = "RateLimitRejected";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const MAGIC_LINK_EMAIL_COOLDOWN_MS = 60_000;
export const MAGIC_LINK_EMAIL_ROLLING_WINDOW_MS = 3_600_000;

export async function enforceLimit(binding: RateLimit | undefined, key: string): Promise<void> {
  if (!binding) throw new RateLimitUnavailable();
  let result: RateLimitOutcome;
  try {
    result = await binding.limit({ key });
  } catch {
    throw new RateLimitUnavailable();
  }
  if (!result?.success) throw new RateLimitRejected();
}

function clientIp(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip && ip.length <= 128 ? ip : "unknown-ip";
}

export async function rateLimitIp(binding: RateLimit | undefined, request: Request, purpose: string): Promise<void> {
  const digest = await sha256Base64Url(clientIp(request));
  await enforceLimit(binding, `${purpose}:${digest}`);
}

export async function normalizedEmailDigest(email: string): Promise<string> {
  return sha256Base64Url(normalizeEmail(email));
}

export async function enforceMagicLinkEmailCooldown(env: Env, emailDigest: string): Promise<void> {
  const now = Date.now();
  const cutoff = now - MAGIC_LINK_EMAIL_COOLDOWN_MS;
  try {
    const accepted = await env.DB.prepare(
      `INSERT INTO magic_link_email_cooldown (id, sentAt, expiresAt)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          sentAt = excluded.sentAt,
          expiresAt = excluded.expiresAt
        WHERE magic_link_email_cooldown.sentAt <= ?
        RETURNING id`,
    ).bind(
      `magic-email-cooldown:${emailDigest}`,
      now,
      now + MAGIC_LINK_EMAIL_COOLDOWN_MS,
      cutoff,
    ).first<{ id: string }>();
    if (!accepted) throw new RateLimitRejected(MAGIC_LINK_EMAIL_COOLDOWN_MS / 1_000);
  } catch (error) {
    if (error instanceof RateLimitRejected) throw error;
    throw new RateLimitUnavailable();
  }
}

export async function enforceRollingEmailLimit(env: Env, emailDigest: string): Promise<void> {
  const now = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO magic_link_email_send (id, emailDigest, sentAt, expiresAt)
        VALUES (?, ?, ?, ?)`,
    ).bind(
      `magic-email:${emailDigest}:${crypto.randomUUID()}`,
      emailDigest,
      now,
      now + MAGIC_LINK_EMAIL_ROLLING_WINDOW_MS,
    ).run();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("rolling email rate limit exhausted")) {
      const oldest = await env.DB.prepare(
        `SELECT sentAt
         FROM magic_link_email_send
         WHERE emailDigest = ?
           AND sentAt > ?
         ORDER BY sentAt ASC
         LIMIT 1`,
      ).bind(emailDigest, now - MAGIC_LINK_EMAIL_ROLLING_WINDOW_MS).first<{ sentAt: number }>();
      const retryAfterSeconds = oldest
        ? Math.max(1, Math.ceil((oldest.sentAt + MAGIC_LINK_EMAIL_ROLLING_WINDOW_MS - now) / 1_000))
        : 60;
      throw new RateLimitRejected(retryAfterSeconds);
    }
    throw new RateLimitUnavailable();
  }
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

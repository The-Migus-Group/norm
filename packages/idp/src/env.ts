import { z } from "zod";

const versionedSecretSchema = z.object({
  version: z.number().int().positive(),
  value: z.string().min(32),
});

const envSchema = z.object({
  ENVIRONMENT: z.enum(["development", "staging", "production"]),
  IDP_ISSUER: z.string().min(1).max(2048),
  APP_ORIGIN: z.string().min(1).max(2048),
  WEB_ORIGINS: z.string().max(8192).optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]),
  MAIL_FROM: z.email(),
  MAIL_PROVIDER: z.enum(["sendgrid", "test"]),
  IDP_OIDC_CLIENT_ID: z.string().min(1).max(200),
  IDP_REDIRECT_URI: z.string().min(1).max(2048),
  MEMBER_API_ORIGIN: z.string().min(1).max(2048).optional(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_SECRETS: z.string().optional(),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(31_536_000).optional(),
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).optional(),
  OAUTH_REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(31_536_000).optional(),
  SENDGRID_API_KEY: z.string().optional(),
  SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY: z.string().optional(),
  TEST_AUTH_SECRET: z.string().min(16).optional(),
  INTERNAL_IDENTITY_SECRET: z.string().min(32).optional(),
  ALLOW_PUBLIC_SIGNUP: z.enum(["true", "false"]).optional(),
  ENFORCE_SAME_BROWSER: z.enum(["true", "false"]).optional(),
});

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  MEMBER_API?: Fetcher;
  EMAIL_QUEUE?: EmailQueue;
  /** Legacy binding retained for rolling deployments. */
  MAGIC_LINK_EMAIL_QUEUE?: EmailQueue;
  MAGIC_LINK_IP_RATE_LIMIT: RateLimit;
  MAGIC_LINK_EMAIL_RATE_LIMIT: RateLimit;
  PASSKEY_RATE_LIMIT: RateLimit;
  TOKEN_IP_RATE_LIMIT: RateLimit;
  TOKEN_CLIENT_RATE_LIMIT: RateLimit;
  USERINFO_IP_RATE_LIMIT: RateLimit;
  ENVIRONMENT: string;
  IDP_ISSUER: string;
  APP_ORIGIN: string;
  WEB_ORIGINS?: string;
  LOG_LEVEL: string;
  MAIL_FROM: string;
  MAIL_PROVIDER: string;
  IDP_OIDC_CLIENT_ID: string;
  IDP_REDIRECT_URI: string;
  MEMBER_API_ORIGIN?: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_SECRETS?: string;
  SESSION_TTL_SECONDS?: string;
  OAUTH_ACCESS_TOKEN_TTL_SECONDS?: string;
  OAUTH_REFRESH_TOKEN_TTL_SECONDS?: string;
  SENDGRID_API_KEY?: string;
  SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY?: string;
  TEST_AUTH_SECRET?: string;
  INTERNAL_IDENTITY_SECRET?: string;
  ALLOW_PUBLIC_SIGNUP?: string;
  ENFORCE_SAME_BROWSER?: string;
  BUILD_VERSION?: string;
}

export interface EmailQueue {
  send(message: unknown): Promise<void>;
}

export interface IdpConfig {
  environment: "development" | "staging" | "production";
  issuer: string;
  appOrigin: string;
  webOrigins: string[];
  rpId: string;
  logLevel: "debug" | "info" | "warn" | "error";
  mailFrom: string;
  mailProvider: "sendgrid" | "test";
  clientId: string;
  redirectUri: string;
  memberApiOrigin?: string;
  secret: string;
  secrets: Array<{ version: number; value: string }>;
  sessionTtlSeconds: number;
  oauthAccessTokenTtlSeconds: number;
  oauthRefreshTokenTtlSeconds: number;
  sendgridApiKey?: string;
  sendgridEventWebhookPublicKey?: string;
  testAuthSecret?: string;
  internalIdentitySecret?: string;
  allowPublicSignup: boolean;
  enforceSameBrowser: boolean;
}

export class ConfigurationError extends Error {
  constructor() {
    super("IdP configuration is unavailable");
    this.name = "ConfigurationError";
  }
}

export function parseVersionedSecrets(value: string | undefined): Array<{ version: number; value: string }> {
  if (!value?.trim()) return [];
  const parsed = value.split(",").map((entry) => {
    const separator = entry.indexOf(":");
    if (separator <= 0) throw new ConfigurationError();
    return {
      version: Number(entry.slice(0, separator)),
      value: entry.slice(separator + 1),
    };
  });
  const versions = new Set<number>();
  for (const secret of parsed) {
    versionedSecretSchema.parse(secret);
    if (versions.has(secret.version)) throw new ConfigurationError();
    versions.add(secret.version);
  }
  return parsed;
}

export function resolveConfig(env: Env): IdpConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success || !env.DB) throw new ConfigurationError();

  const data = parsed.data;
  if (data.ENVIRONMENT === "production" || data.ENVIRONMENT === "staging") {
    if (/^TBD(?:-|$)/.test(data.IDP_OIDC_CLIENT_ID) || /^TBD(?:-|$)/.test(data.IDP_REDIRECT_URI)) {
      throw new ConfigurationError();
    }
    if (!data.SENDGRID_API_KEY && data.MAIL_PROVIDER === "sendgrid") {
      throw new ConfigurationError();
    }
    if (!data.SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY) {
      throw new ConfigurationError();
    }
    if (
      data.MAIL_PROVIDER === "sendgrid" &&
      !env.EMAIL_QUEUE &&
      !env.MAGIC_LINK_EMAIL_QUEUE
    ) {
      throw new ConfigurationError();
    }
  }

  if (data.MAIL_PROVIDER === "test" && data.ENVIRONMENT !== "development") {
    throw new ConfigurationError();
  }

  const issuer = canonicalOrigin(data.IDP_ISSUER, data.ENVIRONMENT === "development");
  const appOrigin = canonicalOrigin(data.APP_ORIGIN, data.ENVIRONMENT === "development");
  const webOrigins = canonicalOriginList(data.WEB_ORIGINS, data.ENVIRONMENT === "development");
  const memberApiOrigin = data.MEMBER_API_ORIGIN
    ? canonicalOrigin(data.MEMBER_API_ORIGIN, data.ENVIRONMENT === "development")
    : undefined;
  if (!issuer || !appOrigin || issuer.href !== appOrigin.href) {
    throw new ConfigurationError();
  }
  if (data.MEMBER_API_ORIGIN && !memberApiOrigin) {
    throw new ConfigurationError();
  }
  if (
    data.ENVIRONMENT !== "development" &&
    (issuer.hostname === "invalid" || issuer.hostname.endsWith(".invalid"))
  ) {
    throw new ConfigurationError();
  }
  if (!isLiteralHttpsRedirect(data.IDP_REDIRECT_URI, data.ENVIRONMENT === "development")) {
    throw new ConfigurationError();
  }
  if (memberApiOrigin && !data.INTERNAL_IDENTITY_SECRET) {
    throw new ConfigurationError();
  }

  return {
    environment: data.ENVIRONMENT,
    issuer: issuer.origin,
    appOrigin: appOrigin.origin,
    webOrigins,
    rpId: issuer.hostname,
    logLevel: data.LOG_LEVEL,
    mailFrom: data.MAIL_FROM,
    mailProvider: data.MAIL_PROVIDER,
    clientId: data.IDP_OIDC_CLIENT_ID,
    redirectUri: data.IDP_REDIRECT_URI,
    memberApiOrigin: memberApiOrigin?.origin,
    secret: data.BETTER_AUTH_SECRET,
    secrets: parseVersionedSecrets(data.BETTER_AUTH_SECRETS),
    sessionTtlSeconds: data.SESSION_TTL_SECONDS ?? 60 * 60 * 24 * 7,
    oauthAccessTokenTtlSeconds: data.OAUTH_ACCESS_TOKEN_TTL_SECONDS ?? 900,
    oauthRefreshTokenTtlSeconds: data.OAUTH_REFRESH_TOKEN_TTL_SECONDS ?? 2_592_000,
    sendgridApiKey: data.SENDGRID_API_KEY,
    sendgridEventWebhookPublicKey: data.SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY,
    testAuthSecret: data.TEST_AUTH_SECRET,
    internalIdentitySecret: data.INTERNAL_IDENTITY_SECRET,
    allowPublicSignup: data.ALLOW_PUBLIC_SIGNUP === "true",
    enforceSameBrowser: data.ENFORCE_SAME_BROWSER !== "false",
  };
}

function canonicalOriginList(value: string | undefined, allowLoopbackHttp: boolean): string[] {
  if (!value?.trim()) return [];
  const origins = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  if (origins.length > 20) throw new ConfigurationError();
  return origins.map((entry) => {
    const origin = canonicalOrigin(entry, allowLoopbackHttp);
    if (!origin) throw new ConfigurationError();
    return origin.origin;
  });
}

function canonicalOrigin(value: string, allowLoopbackHttp: boolean): URL | undefined {
  try {
    const url = new URL(value);
    const allowedHttp =
      allowLoopbackHttp &&
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    if (
      (url.protocol !== "https:" && !allowedHttp) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}

function isLiteralHttpsRedirect(value: string, allowLoopbackHttp: boolean): boolean {
  if (/^TBD(?:-|$)/.test(value)) return allowLoopbackHttp;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return true;
    return (
      allowLoopbackHttp &&
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

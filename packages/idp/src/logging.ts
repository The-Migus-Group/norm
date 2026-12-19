import type { IdpConfig } from "./env.js";

type LogLevel = "debug" | "info" | "warn" | "error";
type SafeLogField = string | number | boolean | null;

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SAFE_KEYS = new Set([
  "event",
  "route",
  "method",
  "status",
  "duration_ms",
  "environment",
  "client_id",
  "subject_id",
  "kid",
  "outcome",
  "reason",
  "tenant_slug",
  "correlation_id",
  "operation",
  "action",
  "target_subject_id",
  "error_name",
  "delivery_id",
  "event_id",
  "event_type",
]);

export function logEvent(
  config: Pick<IdpConfig, "environment" | "logLevel">,
  level: LogLevel,
  fields: Record<string, SafeLogField>,
): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[config.logLevel]) return;
  const safe: Record<string, SafeLogField> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SAFE_KEYS.has(key) && (typeof value !== "string" || value.length <= 256)) {
      safe[key] = value;
    }
  }
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    ...safe,
  }));
}

export function normalizedRoute(pathname: string): string {
  const exact = new Set([
    "/",
    "/healthz",
    "/error",
    "/brand.css",
    "/sign-in",
    "/sign-in/resume",
    "/consent",
    "/.well-known/openid-configuration",
    "/api/auth/oauth2/authorize",
    "/api/auth/oauth2/continue",
    "/api/auth/oauth2/token",
    "/api/auth/oauth2/userinfo",
    "/api/auth/oauth2/consent",
    "/api/auth/sign-in/magic-link",
    "/api/auth/sign-in/passkey",
    "/api/auth/magic-link/verify",
    "/api/auth/passkey/list-user-passkeys",
    "/api/auth/jwks",
    "/api/auth/get-session",
    "/api/auth/sign-out",
    "/api/email-events/sendgrid",
    "/internal/v1/email",
    "/__test/mailbox",
  ]);
  if (exact.has(pathname)) return pathname;
  if (pathname.startsWith("/assets/")) return "/assets/*";
  if (pathname.startsWith("/api/auth/passkey/")) return "/api/auth/passkey/*";
  if (pathname.startsWith("/api/auth/")) return "/api/auth/*";
  if (pathname.startsWith("/v1/")) return "/v1/*";
  return "/unmatched";
}

export function safeClientId(config: IdpConfig, supplied: string | null): string | undefined {
  if (!supplied) return undefined;
  return supplied === config.clientId ? config.clientId : "unrecognized";
}

export function requestSubjectId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : undefined;
}

export function safeCorrelationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : undefined;
}

export function safeTenantSlug(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) && value.length <= 40
    ? value
    : undefined;
}

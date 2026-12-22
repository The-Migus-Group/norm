import { metadataResponse, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { createAuth, MAGIC_LINK_TTL_SECONDS, SESSION_COOKIE_NAME, type IdpAuth } from "./auth.js";
import {
  clearTestMailbox,
  EmailDeliveryFailed,
  EmailQueueMessageInvalid,
  enqueueRoutedEmail,
  listTestMailbox,
  processEmailQueueMessage,
} from "./email/mailer.js";
import { ConfigurationError, resolveConfig, type Env, type IdpConfig } from "./env.js";
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from "./body.js";
import { logEvent, normalizedRoute, requestSubjectId, safeClientId } from "./logging.js";
import { consentPage } from "./pages/consent.js";
import { tenantBrandCss } from "./pages/brand-css.js";
import { emailVerificationPage } from "./pages/email-verification.js";
import { plainPage } from "./pages/layout.js";
import { resumePage } from "./pages/resume.js";
import { signInPage } from "./pages/sign-in.js";
import { enforceLimit, enforceMagicLinkEmailCooldown, enforceRollingEmailLimit, normalizedEmailDigest, rateLimitIp, RateLimitRejected, RateLimitUnavailable } from "./rate-limits.js";
import { canonicalizeClientAuthentication, invalidRequest, readTokenForm, TokenRequestError } from "./token-auth.js";
import {
  constantTimeEqual,
  internalRequestDigest,
  signInternalRequest,
} from "./crypto.js";
import { randomBase64Url, sha256Base64Url } from "./crypto.js";
import { normalizeEmail } from "./rate-limits.js";
import { isActiveUser } from "./user-policy.js";
import { resolveTenantBrand, resolveTenantBrandByClientId } from "./tenant.js";
import {
  parseSendGridEventPayload,
  processSendGridDeliveryEvents,
  verifySendGridEventSignature,
} from "./email/sendgrid-events.js";

type HonoVariables = {
  config?: IdpConfig;
  clientIdForLog?: string;
  subjectIdForLog?: string;
};

const MAGIC_LINK_BINDING_COOKIE = "__Host-norm-magic-link";
const MAGIC_LINK_BINDING_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const MAX_BETTER_AUTH_BODY = 16_384;

const app = new Hono<{ Bindings: Env; Variables: HonoVariables }>();

app.use("*", secureHeaders({
  strictTransportSecurity: "max-age=63072000; includeSubDomains",
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    connectSrc: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
    objectSrc: ["'none'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'"],
  },
  referrerPolicy: "no-referrer",
  permissionsPolicy: {
    camera: false,
    microphone: false,
    geolocation: false,
  },
  // Popup sign-in requires the calling app to keep its window.opener handle.
  // "same-origin" severs it, and the browser then refuses to load our pages
  // inside the popup. "same-origin-allow-popups" keeps cross-origin popups
  // usable while still isolating us from any window we open ourselves.
  crossOriginOpenerPolicy: "same-origin-allow-popups",
  xFrameOptions: "DENY",
  removePoweredBy: true,
}));

app.use("*", async (c, next) => {
  const started = Date.now();
  let status = 500;
  let config: IdpConfig | undefined;
  try {
    config = resolveConfig(c.env);
    c.set("config", config);
    await next();
    status = c.res.status;
  } catch (error) {
    status = error instanceof RequestBodyTooLargeError ? 413 : 503;
    if (error instanceof RequestBodyTooLargeError) {
      return c.json({ error: "invalid_request" }, 413);
    }
    if (error instanceof ConfigurationError) {
      return c.json({ error: "service_unavailable" }, 503);
    }
    throw error;
  } finally {
    if (config) {
      logEvent(config, "info", {
        event: "request",
        route: normalizedRoute(new URL(c.req.url).pathname),
        method: c.req.method,
        status,
        duration_ms: Date.now() - started,
        environment: config.environment,
        outcome: status < 400 ? "success" : "failure",
        ...(c.get("clientIdForLog") ? { client_id: c.get("clientIdForLog")! } : {}),
        ...(c.get("subjectIdForLog") ? { subject_id: c.get("subjectIdForLog")! } : {}),
      });
    }
  }
  return;
});

for (const path of [
  "/api/auth/sign-in/magic-link",
  "/api/auth/magic-link/verify",
  "/api/auth/passkey/*",
  "/api/auth/sign-in/passkey",
  "/api/auth/oauth2/continue",
  "/api/auth/oauth2/consent",
  "/api/auth/sign-out",
] as const) {
  app.use(path, async (c, next) => {
    const config = requiredConfig(c.get("config"));
    return csrf({ origin: config.appOrigin })(c, next);
  });
}

for (const path of [
  "/.well-known/openid-configuration",
  "/api/auth/jwks",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/revoke",
  "/v1/*",
] as const) {
  app.use(path, async (c, next) => {
    const config = requiredConfig(c.get("config"));
    const origin = c.req.header("Origin");
    const allowedOrigin = origin && config.webOrigins.includes(origin) ? origin : undefined;
    if (c.req.method === "OPTIONS") {
      if (!allowedOrigin) return c.body(null, 403);
      return c.body(null, 204, {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": path === "/v1/*"
          ? "GET, POST, PATCH, DELETE, OPTIONS"
          : "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": path === "/v1/*"
          ? "Accept, Authorization, Content-Type, DPoP"
          : "Accept, Content-Type, DPoP",
        "Access-Control-Max-Age": "600",
        Vary: "Origin",
      });
    }
    await next();
    if (allowedOrigin) {
      c.res.headers.set("Access-Control-Allow-Origin", allowedOrigin);
      c.res.headers.append("Vary", "Origin");
    }
    return;
  });
}

app.all("/v1/*", async (c) => {
  if (!c.env.MEMBER_API) return c.notFound();
  const response = await c.env.MEMBER_API.fetch(c.req.raw);
  return new Response(response.body, response);
});

app.get("/healthz", (c) => {
  const config = requiredConfig(c.get("config"));
  return c.json({
    status: "ok",
    environment: config.environment,
    version: c.env.BUILD_VERSION ?? "development",
  });
});

app.get("/.well-known/openid-configuration", async (c) => {
  const config = requiredConfig(c.get("config"));
  const auth = createAuth(c.env, config, c.executionCtx);
  const metadata = await auth.api.getOpenIdConfig({ request: c.req.raw, asResponse: false });
  return metadataResponse(Object.fromEntries(
    Object.entries(metadata).filter(([field]) => !field.startsWith("introspection_endpoint")),
  ), { "Cache-Control": "public, max-age=60, stale-while-revalidate=60" });
});

app.get("/assets/*", async (c) => {
  if (!c.env.ASSETS) return c.notFound();
  const response = await c.env.ASSETS.fetch(c.req.raw);
  return response.status === 404 ? c.notFound() : response;
});

app.get("/brand.css", async (c) => {
  const config = requiredConfig(c.get("config"));
  const oauthQuery = c.req.query("oauth_query");
  if (!oauthQuery || !(await verifySignedOauthQuery(config, oauthQuery))) {
    return c.notFound();
  }
  const tenant = await resolveTenantBrand(c.env, oauthQuery);
  return c.body(tenantBrandCss(tenant), 200, {
    "Content-Type": "text/css; charset=utf-8",
    "Cache-Control": "no-store",
  });
});

app.get("/sign-in", async (c) => {
  const config = requiredConfig(c.get("config"));
  const oauthQuery = c.req.query("oauth_query");
  if (!oauthQuery || !(await verifySignedOauthQuery(config, oauthQuery))) {
    return c.redirect("/error?error=authorization_request");
  }
  const tenant = await resolveTenantBrand(c.env, oauthQuery);
  return c.html(signInPage(oauthQuery, tenant, {
    flow: magicLinkFlowFromOauthQuery(oauthQuery),
  }));
});

app.get("/sign-in/email", async (c) => {
  const config = requiredConfig(c.get("config"));
  const callback = c.req.query("callbackURL");
  const errorCallback = c.req.query("errorCallbackURL");
  const binding = c.req.query("binding");
  if (
    !callback ||
    !errorCallback ||
    (config.enforceSameBrowser && (!binding || !MAGIC_LINK_BINDING_PATTERN.test(binding)))
  ) {
    return c.redirect("/error?error=invalid_link");
  }
  const inspection = await inspectMagicLinkCallback(config, callback, errorCallback);
  if (!inspection.valid || !inspection.oauthQuery) {
    return c.redirect("/error?error=invalid_link");
  }
  const tenant = await resolveTenantBrand(c.env, inspection.oauthQuery);
  return c.html(emailVerificationPage(tenant, {
    callbackUrl: callback,
    errorCallbackUrl: errorCallback,
    binding: config.enforceSameBrowser ? binding : undefined,
    oauthQuery: inspection.oauthQuery,
    flow: magicLinkFlowFromOauthQuery(inspection.oauthQuery),
  }));
});

app.get("/sign-in/resume", async (c) => {
  const config = requiredConfig(c.get("config"));
  const oauthQuery = c.req.query("oauth_query");
  if (!oauthQuery || !(await verifySignedOauthQuery(config, oauthQuery))) {
    return c.redirect("/error?error=authorization_request");
  }
  return c.html(resumePage(oauthQuery, await resolveTenantBrand(c.env, oauthQuery)));
});

app.get("/consent", async (c) => {
  const config = requiredConfig(c.get("config"));
  const oauthQuery = c.req.query("oauth_query");
  if (!oauthQuery || !(await verifySignedOauthQuery(config, oauthQuery))) {
    return c.redirect("/error?error=authorization_request");
  }
  return c.html(consentPage(oauthQuery, await resolveTenantBrand(c.env, oauthQuery)));
});

app.get("/error", (c) =>
  c.html(plainPage("Unable to continue", "Unable to sign in. Check your email or try again."), 400));

app.post("/api/email-events/sendgrid", async (c) => {
  const config = requiredConfig(c.get("config"));
  const publicKey = config.sendgridEventWebhookPublicKey;
  if (!publicKey) {
    return noStore(Response.json({ error: "service_unavailable" }, { status: 503 }));
  }
  if (!c.req.header("Content-Type")?.toLowerCase().includes("application/json")) {
    return noStore(Response.json({ error: "invalid_request" }, { status: 400 }));
  }

  let text: string;
  try {
    text = await readBoundedRequestText(c.req.raw, 1_048_576);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    return noStore(Response.json({ error: "invalid_request" }, { status: 400 }));
  }

  const timestamp = c.req.header("X-Twilio-Email-Event-Webhook-Timestamp");
  const signature = c.req.header("X-Twilio-Email-Event-Webhook-Signature");
  if (!timestamp || !signature) {
    return noStore(Response.json({ error: "invalid_request" }, { status: 401 }));
  }
  const valid = await verifySendGridEventSignature(
    publicKey,
    timestamp,
    new TextEncoder().encode(text),
    signature,
  );
  if (!valid) {
    return noStore(Response.json({ error: "invalid_request" }, { status: 401 }));
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return noStore(Response.json({ error: "invalid_request" }, { status: 400 }));
  }
  const events = parseSendGridEventPayload(payload);
  if (!events) {
    return noStore(Response.json({ error: "invalid_request" }, { status: 400 }));
  }
  try {
    await processSendGridDeliveryEvents(c.env, config, events);
  } catch (error) {
    logEvent(config, "error", {
      event: "sendgrid_event_webhook",
      environment: config.environment,
      outcome: "failure",
      reason: "delivery_event_persistence_failed",
      error_name: error instanceof Error ? error.name : "unknown",
    });
    return noStore(Response.json({ error: "service_unavailable" }, { status: 503 }));
  }
  return noStore(Response.json({ status: "accepted" }, { status: 200 }));
});

app.post("/api/auth/sign-in/magic-link", async (c) => {
  const config = requiredConfig(c.get("config"));
  const body = await parseJsonBody(c.req.raw, magicLinkSchema, 4096);
  if (!body) return invalidRequest();

  const email = normalizeEmail(body.email);
  const oauthQuery = body.oauth_query;
  if (!(await verifySignedOauthQuery(config, oauthQuery))) return invalidRequest();
  const flow = magicLinkFlowFromOauthQuery(oauthQuery);
  const tenant = await resolveTenantBrand(c.env, oauthQuery);
  try {
    await rateLimitIp(c.env.MAGIC_LINK_IP_RATE_LIMIT, c.req.raw, "magic-ip");
    const emailDigest = await normalizedEmailDigest(email);
    await enforceLimit(c.env.MAGIC_LINK_EMAIL_RATE_LIMIT, `magic-email:${emailDigest}`);
    await enforceMagicLinkEmailCooldown(c.env, emailDigest);
    await enforceRollingEmailLimit(c.env, emailDigest);
  } catch (error) {
    return rateLimitFailure(error);
  }

  const sanitized = {
    email,
    callbackURL: `${config.issuer}/sign-in/resume?oauth_query=${encodeURIComponent(oauthQuery)}`,
    errorCallbackURL: `${config.issuer}/error`,
    metadata: { flow: "oidc", intent: flow },
  };
  let nonce: string | undefined;
  let magicLinkBinding: string | undefined;
  if (config.enforceSameBrowser) {
    const existingNonce = getCookie(c, MAGIC_LINK_BINDING_COOKIE);
    nonce = existingNonce && MAGIC_LINK_BINDING_PATTERN.test(existingNonce)
      ? existingNonce
      : randomBase64Url(32);
    magicLinkBinding = await sha256Base64Url(nonce);
  }
  const headers = new Headers(c.req.raw.headers);
  headers.set("Content-Type", "application/json");
  const request = new Request(c.req.url, {
    method: "POST",
    headers,
    body: JSON.stringify(sanitized),
  });
  const response = sanitizeAuthFailure(await createAuth(c.env, config, c.executionCtx, {
    tenant,
    magicLinkBinding,
  }).handler(request));
  if (!response.ok || !nonce) return response;
  const bound = new Response(response.body, response);
  bound.headers.append(
    "Set-Cookie",
    `${MAGIC_LINK_BINDING_COOKIE}=${nonce}; Max-Age=${MAGIC_LINK_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`,
  );
  return bound;
});

// Consuming a link only via a same-origin form POST (CSRF middleware above) prevents
// cross-site navigations from signing a browser into an attacker's account.
app.get("/api/auth/magic-link/verify", (c) => c.redirect("/error?error=invalid_link"));

app.post("/api/auth/magic-link/verify", async (c) => {
  const config = requiredConfig(c.get("config"));
  let form: URLSearchParams;
  try {
    form = await readTokenForm(c.req.raw);
  } catch {
    return c.redirect("/error?error=invalid_link");
  }
  const callback = form.get("callbackURL");
  const errorCallback = form.get("errorCallbackURL");
  const token = form.get("token");
  if (!token || !callback || !errorCallback) return c.redirect("/error?error=invalid_link");
  if (config.enforceSameBrowser) {
    const binding = form.get("binding");
    const nonce = getCookie(c, MAGIC_LINK_BINDING_COOKIE);
    if (!binding || !nonce || !constantTimeEqual(await sha256Base64Url(nonce), binding)) {
      logEvent(config, "warn", {
        event: "magic_link_verify_binding",
        environment: config.environment,
        status: 400,
        outcome: "failure",
        reason: "binding_mismatch",
      });
      return c.redirect("/error?error=invalid_link");
    }
  }

  const storedToken = await sha256Base64Url(token);
  const verificationIdentifier = `magic-link:${storedToken}`;
  const delivery = await c.env.DB.prepare(
    `SELECT state
     FROM email_delivery
     WHERE verificationIdentifier = ?`,
  ).bind(verificationIdentifier).first<{ state: string }>();
  if (
    !delivery ||
    !["accepted", "deferred", "delivered"].includes(delivery.state)
  ) {
    return c.redirect("/error?error=invalid_link");
  }
  const pending = await c.env.DB.prepare(
    "SELECT expiresAt FROM verification WHERE identifier = ?",
  ).bind(verificationIdentifier).first<{ expiresAt: string }>();
  const expired = pending
    ? new Date(pending.expiresAt).getTime() <= Date.now()
    : false;
  logEvent(config, pending ? "info" : "warn", {
    event: "magic_link_verify_lookup",
    environment: config.environment,
    status: pending ? (expired ? 410 : 200) : 404,
    outcome: pending && !expired ? "success" : "failure",
    reason: pending ? (expired ? "verification_expired" : "verification_found") : "verification_not_found",
  });
  if (!pending || expired) {
    return c.redirect("/error?error=invalid_link");
  }

  const inspection = await inspectMagicLinkCallback(config, callback, errorCallback);
  if (!inspection.nested) {
    logEvent(config, "warn", {
      event: "magic_link_verify_callback",
      environment: config.environment,
      status: 400,
      outcome: "failure",
      reason: "callback_parse_failed",
    });
    return c.redirect("/error?error=invalid_link");
  }
  const oauthQuery = inspection.oauthQuery;
  const callbackValidation = inspection.validation;
  logEvent(config, "warn", {
    event: "magic_link_verify_callback",
    environment: config.environment,
    status: inspection.valid
      ? 200
      : 400,
    outcome: inspection.valid
      ? "success"
      : "failure",
    reason:
      `callback_validation_o${callbackValidation.origin ? "1" : "0"}` +
      `_p${callbackValidation.pathname ? "1" : "0"}` +
      `_c${callbackValidation.parameterCount ? "1" : "0"}` +
      `_q${callbackValidation.oauthQuery ? "1" : "0"}` +
      `_s${callbackValidation.signedOauthQuery ? "1" : "0"}` +
      `_e${callbackValidation.errorCallback ? "1" : "0"}`,
  });
  if (
    !inspection.valid ||
    !oauthQuery ||
    !inspection.nested
  ) {
    return c.redirect("/error?error=invalid_link");
  }

  try {
    await rateLimitIp(c.env.MAGIC_LINK_IP_RATE_LIMIT, c.req.raw, "magic-verify-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }

  const sanitized = new URL(`${config.issuer}/api/auth/magic-link/verify`);
  sanitized.searchParams.set("token", token);
  sanitized.searchParams.set("callbackURL", `${config.issuer}/sign-in/resume?oauth_query=${encodeURIComponent(oauthQuery)}`);
  sanitized.searchParams.set("errorCallbackURL", `${config.issuer}/error`);
  const headers = new Headers(c.req.raw.headers);
  headers.delete("content-type");
  headers.delete("content-length");
  const response = await createAuth(c.env, config, c.executionCtx).handler(new Request(sanitized, {
    headers,
  }));
  logEvent(config, response.status >= 400 ? "warn" : "info", {
    event: "magic_link_verify_result",
    environment: config.environment,
    status: response.status,
    outcome: response.status < 400 ? "success" : "failure",
  });
  if (response.status >= 400) return c.redirect("/error?error=account_unavailable");

  // A user who already holds a passkey has nothing to do on the enrollment
  // page, which would only flash on screen before its script continues the
  // authorization. Resume the signed request here instead; any lookup failure
  // keeps the enrollment page as the safe fallback.
  const resumed = await tryResumeWithExistingPasskey(
    c.env,
    config,
    c.executionCtx,
    response,
    oauthQuery,
    c.req.header("cf-connecting-ip"),
  );
  const redirectResponse = resumed ?? sanitizeAuthFailure(response);
  if (
    c.req.header("accept")?.includes("application/json") &&
    redirectResponse.status >= 300 &&
    redirectResponse.status < 400 &&
    redirectResponse.headers.get("location")
  ) {
    const location = redirectResponse.headers.get("location")!;
    const result = c.json(
      { redirect: true, url: location },
      200,
      { "Cache-Control": "no-store" },
    );
    for (const cookie of redirectResponse.headers.getSetCookie()) {
      result.headers.append("Set-Cookie", cookie);
    }
    return result;
  }
  return redirectResponse;
});

/**
 * Resumes a signed authorization on behalf of an authenticated session and
 * returns the provider's redirect target, or undefined when the request could
 * not be resumed here (a disabled session, a rate limit, or a non-redirect
 * response such as consent that the user must see for themselves).
 */
async function resumeSignedAuthorization(
  env: Env,
  config: IdpConfig,
  executionCtx: { waitUntil(task: Promise<unknown>): void } | undefined,
  oauthQuery: string,
  requestHeaders: HeadersInit,
): Promise<string | undefined> {
  if (!(await verifySignedOauthQuery(config, oauthQuery))) return undefined;
  const request = new Request(
    `${config.issuer}/api/auth/oauth2/authorize?${oauthQuery}`,
    { method: "GET", headers: requestHeaders },
  );
  const auth = createAuth(env, config, executionCtx);
  if (await hasDisabledSession(env, auth, request)) return undefined;
  try {
    await rateLimitIp(env.PASSKEY_RATE_LIMIT, request, "continue-ip");
  } catch {
    return undefined;
  }
  const response = normalizeAuthorizeRedirect(
    config,
    sanitizeAuthFailure(await auth.handler(request)),
  );
  const location = response.headers.get("location");
  if (response.status < 300 || response.status >= 400 || !location) return undefined;
  return location;
}

/**
 * Resumes a signed authorization for the session a magic-link verification just
 * created when that user already holds a passkey. Returns undefined when the
 * user has no passkey, so the enrollment page is still shown. Any failure also
 * yields the enrollment page, which resumes the same authorization itself.
 */
async function tryResumeWithExistingPasskey(
  env: Env,
  config: IdpConfig,
  executionCtx: { waitUntil(task: Promise<unknown>): void } | undefined,
  authResponse: Response,
  oauthQuery: string,
  clientIp?: string | null,
): Promise<Response | undefined> {
  try {
    const cookie = authResponse.headers.getSetCookie()
      .find((value) => value.startsWith(SESSION_COOKIE_NAME))
      ?.split(";", 1)[0];
    if (!cookie) return undefined;
    const session = await createAuth(env, config, executionCtx).api.getSession({
      headers: { Cookie: cookie },
    });
    if (!session) return undefined;
    const passkey = await env.DB.prepare(
      "SELECT 1 AS present FROM passkey WHERE userId = ? LIMIT 1",
    ).bind(session.user.id).first<{ present: number }>();
    if (!passkey) return undefined;
    // Only the session cookie and the edge-set client IP are forwarded, so the
    // rate limit stays per client and no browser-supplied header is replayed.
    const location = await resumeSignedAuthorization(
      env,
      config,
      executionCtx,
      oauthQuery,
      {
        Cookie: cookie,
        ...(clientIp ? { "cf-connecting-ip": clientIp } : {}),
      },
    );
    if (!location) return undefined;
    const resumed = new Response(null, { status: 302, headers: { Location: location } });
    for (const setCookie of authResponse.headers.getSetCookie()) {
      resumed.headers.append("Set-Cookie", setCookie);
    }
    return resumed;
  } catch {
    logEvent(config, "warn", {
      event: "magic_link_passkey_resume",
      environment: config.environment,
      outcome: "failure",
      reason: "passkey_resume_failed",
    });
    return undefined;
  }
}

app.get("/api/auth/oauth2/authorize", async (c) => {
  const config = requiredConfig(c.get("config"));
  const clientId = c.req.query("client_id");
  const client = clientId
    ? await c.env.DB.prepare(
        `SELECT dpopBoundAccessTokens
         FROM oauthClient
         WHERE clientId = ? AND disabled = 0`,
      ).bind(clientId).first<{ dpopBoundAccessTokens: number }>()
    : null;
  if (client?.dpopBoundAccessTokens === 1) {
    const resources = c.req.queries("resource") ?? [];
    const dpopThumbprints = c.req.queries("dpop_jkt") ?? [];
    if (
      !config.memberApiOrigin ||
      resources.length !== 1 ||
      resources[0] !== config.memberApiOrigin ||
      dpopThumbprints.length !== 1 ||
      !/^[A-Za-z0-9_-]{43}$/.test(dpopThumbprints[0] ?? "")
    ) {
      return invalidRequest();
    }
  }
  try {
    await rateLimitIp(c.env.PASSKEY_RATE_LIMIT, c.req.raw, "authorize-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  const clientIdForLog = safeClientId(config, c.req.query("client_id") ?? null);
  if (clientIdForLog) c.set("clientIdForLog", clientIdForLog);
  const auth = createAuth(c.env, config, c.executionCtx);
  if (await hasDisabledSession(c.env, auth, c.req.raw)) return c.redirect("/error?error=access_denied");
  return normalizeAuthorizeRedirect(config, sanitizeAuthFailure(await auth.handler(c.req.raw)));
});

app.post("/api/auth/oauth2/continue", async (c) => {
  const config = requiredConfig(c.get("config"));
  const body = await parseJsonBody(c.req.raw, continueSchema, 4096);
  if (!body || !(await verifySignedOauthQuery(config, body.oauth_query))) return invalidRequest();
  const request = new Request(
    `${config.issuer}/api/auth/oauth2/authorize?${body.oauth_query}`,
    {
      method: "GET",
      headers: c.req.raw.headers,
    },
  );
  const auth = createAuth(c.env, config, c.executionCtx);
  if (await hasDisabledSession(c.env, auth, request)) return c.redirect("/error?error=access_denied");
  try {
    await rateLimitIp(c.env.PASSKEY_RATE_LIMIT, request, "continue-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  const response = normalizeAuthorizeRedirect(config, sanitizeAuthFailure(await auth.handler(request)));
  const location = response.headers.get("location");
  if (response.status >= 300 && response.status < 400 && location) {
    return c.json({ redirect: true, url: location });
  }
  return response;
});

app.post("/api/auth/oauth2/token", async (c) => {
  const config = requiredConfig(c.get("config"));
  let canonical;
  try {
    canonical = await canonicalizeClientAuthentication(c.req.raw);
    const clientIdForLog = safeClientId(config, canonical.clientId);
    if (clientIdForLog) c.set("clientIdForLog", clientIdForLog);
    await rateLimitIp(c.env.TOKEN_IP_RATE_LIMIT, c.req.raw, "token-ip");
    await enforceLimit(
      c.env.TOKEN_CLIENT_RATE_LIMIT,
      `token-client:${await sha256Base64Url(canonical.clientId ?? "unrecognized")}`,
    );
  } catch (error) {
    if (error instanceof RateLimitUnavailable || error instanceof RateLimitRejected) {
      return rateLimitFailure(error);
    }
    if (error instanceof TokenRequestError) return invalidRequest();
    return c.json({ error: "service_unavailable" }, 503);
  }

  const grantType = canonical.form.get("grant_type");
  const authorizationPrincipal = grantType === "authorization_code"
    ? await authorizationCodePrincipal(c.env, canonical.form.get("code"))
    : undefined;
  const refreshPrincipal = grantType === "refresh_token"
    ? await refreshTokenPrincipal(
        c.env,
        canonical.form.get("refresh_token"),
        canonical.clientId,
      )
    : undefined;
  const principal = authorizationPrincipal ?? refreshPrincipal;
  const subjectIdForLog = requestSubjectId(principal?.userId);
  if (subjectIdForLog) c.set("subjectIdForLog", subjectIdForLog);
  if (principal && principal.status !== "active") return tokenAccessDenied();

  const response = await createAuth(c.env, config, c.executionCtx, {
    ...(grantType === "refresh_token" && {
      refreshDeadline: refreshPrincipal ? new Date(refreshPrincipal.expiresAt) : null,
    }),
  }).handler(canonical.request);
  if (
    authorizationPrincipal &&
    !(await isActiveUser(c.env, authorizationPrincipal.userId))
  ) {
    await c.env.DB.prepare(
      "DELETE FROM oauthAccessToken WHERE userId = ? AND authorizationCodeId = ?",
    ).bind(
      authorizationPrincipal.userId,
      authorizationPrincipal.authorizationCodeId,
    ).run();
    return tokenAccessDenied();
  }
  return noStore(sanitizeAuthFailure(response));
});

app.use("/api/auth/passkey/*", async (c, next) => {
  try {
    await rateLimitIp(c.env.PASSKEY_RATE_LIMIT, c.req.raw, "passkey-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  return next();
});

app.use("/api/auth/sign-in/passkey", async (c, next) => {
  try {
    await rateLimitIp(c.env.PASSKEY_RATE_LIMIT, c.req.raw, "passkey-sign-in-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  return next();
});

app.use("/api/auth/sign-out", async (c, next) => {
  try {
    await rateLimitIp(c.env.PASSKEY_RATE_LIMIT, c.req.raw, "sign-out-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  return next();
});

app.post("/api/auth/oauth2/revoke", async (c) => {
  try {
    await rateLimitIp(c.env.TOKEN_IP_RATE_LIMIT, c.req.raw, "revoke-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  let form;
  try {
    form = await readTokenForm(c.req.raw);
  } catch (error) {
    if (error instanceof TokenRequestError) return invalidRequest();
    throw error;
  }
  // RFC 7009 permits ignoring the hint. Let the provider search both types
  // before treating an authenticated lookup miss as a successful no-op.
  form.delete("token_type_hint");
  const headers = new Headers(c.req.raw.headers);
  headers.delete("Content-Length");
  const request = new Request(c.req.url, { method: "POST", headers, body: form });
  const config = requiredConfig(c.get("config"));
  const response = sanitizeAuthFailure(await createAuth(c.env, config, c.executionCtx).handler(request));
  if (response.status === 400 && response.headers.get("content-type")?.includes("application/json")) {
    const body = await response.clone().json() as { error?: string; error_description?: string };
    if (body.error === "invalid_request" && body.error_description === "token not found") {
      return noStore(new Response(null, { status: 200 }));
    }
  }
  return noStore(response.ok ? new Response(null, { status: 200 }) : response);
});

async function getUserInfoResponse(
  env: Env,
  config: IdpConfig,
  executionCtx: { waitUntil(task: Promise<unknown>): void },
  request: Request,
): Promise<Response> {
  try {
    await rateLimitIp(env.USERINFO_IP_RATE_LIMIT, request, "userinfo-ip");
  } catch (error) {
    return rateLimitFailure(error);
  }
  return noStore(await sanitizeUserInfoResponse(
    sanitizeAuthFailure(await createAuth(env, config, executionCtx).handler(
      await boundedBetterAuthRequest(request),
    )),
  ));
}

app.get("/api/auth/oauth2/userinfo", async (c) => {
  const config = requiredConfig(c.get("config"));
  return getUserInfoResponse(c.env, config, c.executionCtx, c.req.raw);
});

app.post("/api/auth/oauth2/userinfo", async (c) => {
  const config = requiredConfig(c.get("config"));
  return getUserInfoResponse(c.env, config, c.executionCtx, c.req.raw);
});

app.all("/api/auth/*", async (c) => {
  const config = requiredConfig(c.get("config"));
  const path = new URL(c.req.url).pathname;
  if (!isAllowedAuthPath(path)) return c.notFound();
  return sanitizeAuthFailure(await createAuth(c.env, config, c.executionCtx, {
    hintedLogout: path === "/api/auth/oauth2/end-session",
  }).handler(await boundedBetterAuthRequest(c.req.raw)));
});

app.get("/__test/mailbox", (c) => {
  const config = requiredConfig(c.get("config"));
  if (!isAuthorizedTestMailbox(c.req.raw, config)) return c.json({ error: "not_found" }, 404);
  return c.json({ messages: listTestMailbox() }, 200, { "Cache-Control": "no-store" });
});

app.delete("/__test/mailbox", (c) => {
  const config = requiredConfig(c.get("config"));
  if (!isAuthorizedTestMailbox(c.req.raw, config)) return c.json({ error: "not_found" }, 404);
  clearTestMailbox();
  return c.json({ success: true }, 200, { "Cache-Control": "no-store" });
});

app.post("/__test/seed", async (c) => {
  const config = requiredConfig(c.get("config"));
  if (!isAuthorizedTestMailbox(c.req.raw, config)) return c.json({ error: "not_found" }, 404);
  const body = await parseJsonBody(c.req.raw, testSeedSchema, 8192);
  if (!body) return invalidRequest();
  const email = normalizeEmail(body.email);
  const timestamp = new Date().toISOString();
  const existing = await c.env.DB.prepare(
    "SELECT id FROM user WHERE email = ?",
  ).bind(email).first<{ id: string }>();
  const userId = existing?.id ?? crypto.randomUUID();
  const secretHash = await sha256Base64Url(body.clientSecret);
  const scopeJson = JSON.stringify(["openid", "profile", "email"]);
  const redirectJson = JSON.stringify([body.redirectUri]);
  const postLogoutRedirectJson = JSON.stringify([new URL(body.redirectUri).origin]);
  const grantJson = JSON.stringify(["authorization_code"]);
  const responseJson = JSON.stringify(["code"]);
  const clientRow = await c.env.DB.prepare(
    "SELECT id FROM oauthClient WHERE clientId = ?",
  ).bind(body.clientId).first<{ id: string }>();

  await c.env.DB.batch([
    c.env.DB.prepare(
      "DELETE FROM verification WHERE json_valid(value) AND (json_extract(value, '$.userId') = ? OR json_extract(value, '$.email') = ?)",
    ).bind(userId, email),
    c.env.DB.prepare("DELETE FROM oauthAccessToken WHERE userId = ?").bind(userId),
    c.env.DB.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(userId),
    c.env.DB.prepare("DELETE FROM oauthConsent WHERE userId = ?").bind(userId),
    c.env.DB.prepare("DELETE FROM session WHERE userId = ?").bind(userId),
    c.env.DB.prepare("DELETE FROM passkey WHERE userId = ?").bind(userId),
    c.env.DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, status, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, 'active', ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         name = excluded.name,
         emailVerified = 1,
         status = 'active',
         updatedAt = excluded.updatedAt`,
    ).bind(userId, body.name, email, timestamp, timestamp),
    c.env.DB.prepare(
      `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, enableEndSession,
        scopes, redirectUris, postLogoutRedirectUris,
        tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes,
        requirePKCE, dpopBoundAccessTokens, createdAt, updatedAt, name, metadata
      ) VALUES (?, ?, ?, 0, 1, 1, ?, ?, ?, 'client_secret_basic',
        'web', ?, ?, 1, 0, ?, ?, 'Local test', ?)
      ON CONFLICT(clientId) DO UPDATE SET
        clientSecret = excluded.clientSecret,
        disabled = 0,
        skipConsent = 1,
        enableEndSession = 1,
        scopes = excluded.scopes,
        redirectUris = excluded.redirectUris,
        postLogoutRedirectUris = excluded.postLogoutRedirectUris,
        tokenEndpointAuthMethod = 'client_secret_basic',
        applicationType = 'web',
        grantTypes = excluded.grantTypes,
        responseTypes = excluded.responseTypes,
        requirePKCE = 1,
        updatedAt = excluded.updatedAt`,
    ).bind(
      clientRow?.id ?? crypto.randomUUID(),
      body.clientId,
      secretHash,
      scopeJson,
      redirectJson,
      postLogoutRedirectJson,
      grantJson,
      responseJson,
      timestamp,
      timestamp,
      JSON.stringify({ displayName: "Local Test", emailFromName: "Local Test" }),
    ),
  ]);
  clearTestMailbox();
  return c.json({ userId }, 200, { "Cache-Control": "no-store" });
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

app.onError((error, c) =>
  error instanceof RequestBodyTooLargeError
    ? c.json({ error: "invalid_request" }, 413)
    : c.json({ error: "service_unavailable" }, 503)
);

const magicLinkSchema = z.object({
  email: z.email().max(254),
  oauth_query: z.string().min(1).max(4096),
}).strict();

const continueSchema = z.object({
  selected: z.boolean().optional(),
  created: z.boolean().optional(),
  postLogin: z.boolean().optional(),
  oauth_query: z.string().min(1).max(4096),
}).strict();

const testSeedSchema = z.object({
  email: z.email().max(254),
  name: z.string().trim().min(1).max(200),
  clientId: z.string().trim().min(1).max(200),
  clientSecret: z.string().min(32).max(512),
  redirectUri: z.string().url().max(2048),
}).strict();

const internalIdentitySchema = z.object({
  email: z.email().max(254),
  name: z.string().trim().min(1).max(200),
  externalId: z.string().trim().min(1).max(200).optional(),
  active: z.boolean(),
  createOnly: z.boolean().optional(),
}).strict();

const internalIdentityPatchSchema = z.object({
  email: z.email().max(254).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  externalId: z.string().trim().min(1).max(200).nullable().optional(),
  active: z.boolean().optional(),
}).strict();

const internalContactSchema = z.object({
  id: z.uuid(),
  tenantName: z.string().trim().min(1).max(80).refine(
    (value) => !/[\r\n]/u.test(value),
  ),
  subject: z.string().trim().min(1).max(64).regex(
    /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/u,
  ),
  subjectLabel: z.string().trim().min(1).max(100).refine(
    (value) => !/[\r\n]/u.test(value),
  ),
  recipients: z.array(z.email().max(254)).min(1).max(50).refine(
    (recipients) =>
      new Set(recipients.map((email) => email.trim().toLowerCase())).size
        === recipients.length,
  ),
  name: z.string().trim().min(1).max(200).refine(
    (value) => !/[\r\n]/u.test(value),
  ),
  email: z.email().max(254),
  organization: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().min(1).max(80).optional(),
  message: z.string().trim().min(1).max(8_000),
}).strict();

const internalEmailBaseSchema = z.object({
  id: z.uuid(),
  clientId: z.string().trim().min(1).max(200),
  dedupeKey: z.string().trim().min(1).max(240),
});

const internalEmailSchema = z.discriminatedUnion("kind", [
  internalEmailBaseSchema.extend({
    kind: z.literal("contact"),
    payload: z.object({
      id: z.uuid(),
      subject: z.string().trim().min(1).max(64).regex(
        /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/u,
      ),
      subjectLabel: z.string().trim().min(1).max(100).refine(
        (value) => !/[\r\n]/u.test(value),
      ),
      recipients: z.array(z.email().max(254)).min(1).max(50).refine(
        (recipients) => new Set(recipients.map((value) => value.trim().toLowerCase())).size
          === recipients.length,
      ),
      name: z.string().trim().min(1).max(200).refine(
        (value) => !/[\r\n]/u.test(value),
      ),
      email: z.email().max(254),
      organization: z.string().trim().min(1).max(200).optional(),
      phone: z.string().trim().min(1).max(80).optional(),
      message: z.string().trim().min(1).max(8_000),
    }).strict(),
  }).strict(),
  internalEmailBaseSchema.extend({
    kind: z.literal("membership_application_pending"),
    payload: z.object({
      applicationId: z.uuid(),
      applicantName: z.string().trim().min(1).max(200).refine(
        (value) => !/[\r\n]/u.test(value),
      ),
      applicantEmail: z.email().max(254),
      submittedAt: z.iso.datetime(),
      recipients: z.array(z.email().max(254)).min(1).max(50).refine(
        (recipients) => new Set(recipients.map((value) => value.trim().toLowerCase())).size
          === recipients.length,
      ),
    }).strict(),
  }).strict(),
  internalEmailBaseSchema.extend({
    kind: z.literal("membership_application_decision"),
    payload: z.object({
      applicationId: z.uuid(),
      applicantName: z.string().trim().min(1).max(200).refine(
        (value) => !/[\r\n]/u.test(value),
      ),
      applicantEmail: z.email().max(254),
      status: z.enum(["approved", "rejected"]),
      recipients: z.array(z.email().max(254)).min(1).max(50).refine(
        (recipients) => new Set(recipients.map((value) => value.trim().toLowerCase())).size
          === recipients.length,
      ),
    }).strict(),
  }).strict(),
  internalEmailBaseSchema.extend({
    kind: z.literal("person_action"),
    payload: z.object({
      recipients: z.array(z.email().max(254)).min(1).max(1).refine(
        (recipients) => recipients[0] === recipients[0]?.trim().toLowerCase(),
      ),
      purpose: z.string().trim().min(1).max(100),
      relationType: z.string().trim().min(1).max(64).nullable(),
      entityCollection: z.string().trim().min(1).max(64).nullable(),
      entityId: z.string().trim().min(1).max(240).nullable(),
      url: z.url().max(4096),
    }).strict(),
  }).strict(),
]);

app.use("/internal/v1/*", async (c, next) => {
  const config = requiredConfig(c.get("config"));
  const secret = config.internalIdentitySecret;
  if (!secret) return c.json({ error: "not_found" }, 404);
  const issuedAt = c.req.header("X-Norm-Internal-Timestamp");
  const signature = c.req.header("X-Norm-Internal-Signature");
  if (!issuedAt || !signature) return c.json({ error: "unauthorized" }, 401);
  const timestamp = Number(issuedAt);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() - timestamp) > 30_000) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const body = c.req.method === "GET"
    ? ""
    : await readBoundedRequestText(c.req.raw.clone(), 65_536);
  const expected = await signInternalRequest(
    c.req.method,
    new URL(c.req.url).pathname + new URL(c.req.url).search,
    issuedAt,
    await internalRequestDigest(body),
    secret,
  );
  if (!constantTimeEqual(signature, expected)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
  return;
});

app.post("/internal/v1/contact", async (c) => {
  const config = requiredConfig(c.get("config"));
  const payload = await parseJsonBody(c.req.raw, internalContactSchema, 32_768);
  if (!payload) return invalidRequest();
  try {
    const tenant = await resolveTenantBrandByClientId(c.env, config.clientId);
    await enqueueRoutedEmail(c.env, {
      id: payload.id,
      clientId: config.clientId,
      dedupeKey: `contact:${payload.id}`,
      kind: "contact",
      payload: {
        ...payload,
        recipients: payload.recipients.map((email) => email.trim().toLowerCase()),
        email: payload.email.trim().toLowerCase(),
      },
    }, tenant);
  } catch {
    return c.json({ error: "service_unavailable" }, 503);
  }
  return c.json({ id: payload.id, status: "accepted" }, 202, {
    "Cache-Control": "no-store",
  });
});

app.post("/internal/v1/email", async (c) => {
  const config = requiredConfig(c.get("config"));
  const payload = await parseJsonBody(c.req.raw, internalEmailSchema, 65_536);
  if (!payload) return invalidRequest();
  if (payload.clientId !== config.clientId) return invalidRequest();
  try {
    const tenant = await resolveTenantBrandByClientId(c.env, payload.clientId);
    const delivery = await enqueueRoutedEmail(c.env, payload, tenant);
    return c.json({ id: payload.id, status: "accepted", ...delivery }, 202, {
      "Cache-Control": "no-store",
    });
  } catch (error) {
    logEvent(config, "error", {
      event: "email_enqueue",
      environment: config.environment,
      outcome: "failure",
      reason: error instanceof Error ? error.name : "unknown",
    });
    return c.json({ error: "service_unavailable" }, 503);
  }
});

app.post("/internal/v1/identities", async (c) => {
  const payload = await parseJsonBody(c.req.raw, internalIdentitySchema, 8192);
  if (!payload) return invalidRequest();
  const email = normalizeEmail(payload.email);
  const now = new Date().toISOString();
  const byEmail = await c.env.DB.prepare(
    "SELECT id, externalId FROM user WHERE email = ?",
  ).bind(email).first<{ id: string; externalId: string | null }>();
  const byExternalId = payload.externalId
    ? await c.env.DB.prepare(
      "SELECT id FROM user WHERE externalId = ?",
    ).bind(payload.externalId).first<{ id: string }>()
    : null;
  // Never move an email or directory binding from one identity to another.
  if (
    (byEmail && byExternalId && byEmail.id !== byExternalId.id) ||
    (byEmail?.externalId && payload.externalId &&
      byEmail.externalId !== payload.externalId) ||
    (payload.createOnly && (byEmail || byExternalId))
  ) {
    return c.json({ error: "identity_conflict" }, 409);
  }
  const id = byExternalId?.id ?? byEmail?.id ?? crypto.randomUUID();
  const externalId = payload.externalId ?? byEmail?.externalId ?? null;
  try {
    await c.env.DB.prepare(
      `INSERT INTO user (
         id, name, email, emailVerified, status, externalId, createdAt, updatedAt
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         email = excluded.email,
         emailVerified = 1,
         status = excluded.status,
         externalId = excluded.externalId,
         updatedAt = excluded.updatedAt`,
    ).bind(
      id,
      payload.name,
      email,
      payload.active ? "active" : "disabled",
      externalId,
      now,
      now,
    ).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      return c.json({ error: "identity_conflict" }, 409);
    }
    throw error;
  }
  if (!payload.active) {
    await revokeIdentityGrants(c.env.DB, id);
  }
  return c.json({
    id,
    email,
    name: payload.name,
    externalId,
    active: payload.active,
  });
});

app.patch("/internal/v1/identities/:id", async (c) => {
  const payload = await parseJsonBody(
    c.req.raw,
    internalIdentityPatchSchema,
    8192,
  );
  if (!payload) return invalidRequest();
  const id = c.req.param("id");
  const current = await c.env.DB.prepare(
    `SELECT id, email, name, status, externalId
     FROM user WHERE id = ?`,
  ).bind(id).first<{
    id: string;
    email: string;
    name: string;
    status: "active" | "disabled";
    externalId: string | null;
  }>();
  if (!current) return c.json({ error: "identity_not_found" }, 404);
  const email = payload.email ? normalizeEmail(payload.email) : current.email;
  const active = payload.active ?? current.status === "active";
  try {
    await c.env.DB.prepare(
      `UPDATE user
       SET email = ?, name = ?, status = ?, externalId = ?, updatedAt = ?
       WHERE id = ?`,
    ).bind(
      email,
      payload.name ?? current.name,
      active ? "active" : "disabled",
      payload.externalId !== undefined
        ? payload.externalId
        : current.externalId,
      new Date().toISOString(),
      id,
    ).run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      return c.json({ error: "identity_conflict" }, 409);
    }
    throw error;
  }
  if (!active) await revokeIdentityGrants(c.env.DB, id);
  return c.json({
    id,
    email,
    name: payload.name ?? current.name,
    externalId: payload.externalId !== undefined
      ? payload.externalId
      : current.externalId,
    active,
  });
});

app.get("/internal/v1/identities/:id/sessions", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, createdAt, updatedAt, expiresAt
     FROM session
     WHERE userId = ?
     ORDER BY createdAt DESC
     LIMIT 200`,
  ).bind(c.req.param("id")).all();
  return c.json({ sessions: rows.results }, 200, {
    "Cache-Control": "no-store",
  });
});

app.get("/internal/v1/identities/:id/status", async (c) => {
  const identity = await c.env.DB.prepare(
    `SELECT id, status
     FROM user WHERE id = ?`,
  ).bind(c.req.param("id")).first<{
    id: string;
    status: "active" | "disabled";
  }>();
  if (!identity) return c.json({ error: "identity_not_found" }, 404);
  const sessionId = c.req.query("sessionId");
  let active = identity.status === "active";
  if (active && sessionId) {
    const session = await c.env.DB.prepare(
      `SELECT id FROM session
       WHERE id = ? AND userId = ? AND expiresAt > ?`,
    ).bind(
      sessionId,
      identity.id,
      new Date().toISOString(),
    ).first<{ id: string }>();
    active = Boolean(session);
  }
  return c.json({ id: identity.id, active });
});

app.delete("/internal/v1/identities/:id/sessions", async (c) => {
  const count = await c.env.DB.prepare(
    "SELECT COUNT(*) AS count FROM session WHERE userId = ?",
  ).bind(c.req.param("id")).first<{ count: number }>();
  await revokeIdentityGrants(c.env.DB, c.req.param("id"));
  return c.json({ revoked: Number(count?.count ?? 0) });
});

app.delete("/internal/v1/identities/:id", async (c) => {
  const id = c.req.param("id");
  const environment = requiredConfig(c.get("config")).environment;
  const now = new Date().toISOString();
  // Read before deleting: magic-link verification rows are keyed by the email
  // that the user row holds, and that row is removed by this request.
  const email = await c.env.DB.prepare("SELECT email FROM user WHERE id = ?")
    .bind(id).first<{ email: string }>();
  if (!email) return c.json({ error: "identity_not_found" }, 404);
  // A failed audit insert aborts the batch, so an erase is never unaudited and
  // the user row is only removed as part of a fully recorded erase.
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO operator_action (id, action, userId, environment, createdAt)
        VALUES (?, 'user-erase', ?, ?, ?)`,
    ).bind(crypto.randomUUID(), id, environment, now),
    c.env.DB.prepare(
      `INSERT INTO identity_tombstone (id, erasedAt, updatedAt)
        VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(id, now, now),
    c.env.DB.prepare(
      `DELETE FROM verification
        WHERE json_valid(value) AND json_extract(value, '$.userId') = ?`,
    ).bind(id),
    c.env.DB.prepare(
      `DELETE FROM verification
        WHERE json_valid(value)
          AND json_extract(value, '$.type') = 'magic-link'
          AND json_extract(value, '$.email') = ?`,
    ).bind(email.email),
    c.env.DB.prepare("DELETE FROM oauthAccessToken WHERE userId = ?").bind(id),
    c.env.DB.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(id),
    c.env.DB.prepare("DELETE FROM oauthConsent WHERE userId = ?").bind(id),
    c.env.DB.prepare("DELETE FROM session WHERE userId = ?").bind(id),
    c.env.DB.prepare("DELETE FROM passkey WHERE userId = ?").bind(id),
    c.env.DB.prepare("DELETE FROM account WHERE userId = ?").bind(id),
    c.env.DB.prepare("DELETE FROM user WHERE id = ?").bind(id),
  ]);
  return c.body(null, 204);
});

app.get("/internal/v1/identities/:id/passkeys", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, name, deviceType, backedUp, createdAt
     FROM passkey
     WHERE userId = ?
     ORDER BY createdAt DESC
     LIMIT 200`,
  ).bind(c.req.param("id")).all();
  return c.json({ passkeys: rows.results }, 200, {
    "Cache-Control": "no-store",
  });
});

app.delete("/internal/v1/identities/:id/passkeys/:passkeyId", async (c) => {
  const result = await c.env.DB.prepare(
    "DELETE FROM passkey WHERE id = ? AND userId = ?",
  ).bind(c.req.param("passkeyId"), c.req.param("id")).run();
  return result.meta.changes === 1
    ? c.body(null, 204)
    : c.json({ error: "passkey_not_found" }, 404);
});

async function revokeIdentityGrants(database: D1Database, id: string) {
  await database.batch([
    database.prepare("DELETE FROM session WHERE userId = ?").bind(id),
    database.prepare("DELETE FROM oauthAccessToken WHERE userId = ?").bind(id),
    database.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").bind(id),
    database.prepare("DELETE FROM oauthConsent WHERE userId = ?").bind(id),
  ]);
}

async function parseJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  maxBytes: number,
): Promise<T | null> {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) return null;
  let text: string;
  try {
    text = await readBoundedRequestText(request, maxBytes);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    return null;
  }
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function verifySignedOauthQuery(config: IdpConfig, query: string): Promise<boolean> {
  const secrets = [
    ...config.secrets.map((entry) => entry.value),
    config.secret,
  ];
  for (const secret of new Set(secrets)) {
    if (await verifyOAuthQueryParams(query, secret)) return true;
  }
  return false;
}

function magicLinkFlowFromOauthQuery(query: string): "signin" | "membership" {
  const intent = new URLSearchParams(query).get("intent");
  return intent === "membership" ? "membership" : "signin";
}

interface MagicLinkCallbackInspection {
  nested?: URL;
  oauthQuery?: string;
  validation: {
    origin: boolean;
    pathname: boolean;
    parameterCount: boolean;
    oauthQuery: boolean;
    signedOauthQuery: boolean;
    errorCallback: boolean;
  };
  valid: boolean;
}

async function inspectMagicLinkCallback(
  config: IdpConfig,
  callback: string,
  errorCallback: string,
): Promise<MagicLinkCallbackInspection> {
  let nested: URL;
  try {
    nested = new URL(callback);
  } catch {
    return {
      validation: {
        origin: false,
        pathname: false,
        parameterCount: false,
        oauthQuery: false,
        signedOauthQuery: false,
        errorCallback: false,
      },
      valid: false,
    };
  }
  const oauthQuery = nested.searchParams.get("oauth_query") ?? undefined;
  const validation = {
    origin: nested.origin === config.issuer,
    pathname: nested.pathname === "/sign-in/resume",
    parameterCount: nested.searchParams.size === 1,
    oauthQuery: Boolean(oauthQuery),
    signedOauthQuery: oauthQuery
      ? await verifySignedOauthQuery(config, oauthQuery)
      : false,
    errorCallback: errorCallback === `${config.issuer}/error`,
  };
  return {
    nested,
    oauthQuery,
    validation,
    valid: Object.values(validation).every(Boolean),
  };
}

async function hasDisabledSession(env: Env, auth: IdpAuth, request: Request): Promise<boolean> {
  const session = await auth.api.getSession({ headers: request.headers });
  return Boolean(session && !(await isActiveUser(env, session.user.id)));
}

function requiredConfig(config: IdpConfig | undefined): IdpConfig {
  if (!config) throw new ConfigurationError();
  return config;
}

function sanitizeAuthFailure(response: Response): Response {
  if (response.status < 500) return response;
  return Response.json({ error: "service_unavailable" }, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

async function sanitizeUserInfoResponse(response: Response): Promise<Response> {
  if (!response.ok) return response;
  const body = await response.json() as Record<string, unknown>;
  const claims: Record<string, unknown> = {};
  for (const claim of [
    "sub",
    "name",
    "email",
    "email_verified",
    "norm_audience",
  ] as const) {
    if (Object.hasOwn(body, claim)) claims[claim] = body[claim];
  }
  return Response.json(claims, {
    status: response.status,
    headers: response.headers,
  });
}

function normalizeAuthorizeRedirect(config: IdpConfig, response: Response): Response {
  const location = response.headers.get("location");
  if (!location || response.status < 300 || response.status >= 400) return response;
  const target = new URL(location, config.issuer);
  if (target.origin !== config.issuer) return response;

  if (target.pathname === "/sign-in" || target.pathname === "/consent") {
    const oauthQuery = target.search.slice(1);
    target.search = "";
    target.searchParams.set("oauth_query", oauthQuery);
  } else if (target.pathname === "/api/auth/error") {
    target.pathname = "/error";
    target.search = "";
  }

  const headers = new Headers(response.headers);
  headers.set("Location", target.toString());
  return new Response(response.body, { status: response.status, headers });
}

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

function rateLimitFailure(error: unknown): Response {
  if (error instanceof RateLimitRejected) {
    return new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(error.retryAfterSeconds),
        "Cache-Control": "no-store",
      },
    });
  }

  return Response.json({ error: "service_unavailable" }, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

function tokenAccessDenied(): Response {
  return Response.json({ error: "access_denied" }, {
    status: 400,
    headers: {
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
    },
  });
}

export async function authorizationCodePrincipal(
  env: Env,
  code: string | null,
): Promise<{ userId: string; status: "active" | "disabled"; authorizationCodeId: string } | undefined> {
  if (!code) return undefined;
  const authorizationCodeId = await sha256Base64Url(code);
  const row = await env.DB.prepare(
    `SELECT json_extract(v."value", '$.userId') AS userId, u."status"
      FROM "verification" AS v
      LEFT JOIN "user" AS u ON u."id" = json_extract(v."value", '$.userId')
      WHERE v.identifier = ?
        AND json_valid(v."value")
        AND json_extract(v."value", '$.type') = 'authorization_code'`,
  ).bind(authorizationCodeId).first<{ userId: string; status: "active" | "disabled" }>();
  return row?.userId && row.status ? { ...row, authorizationCodeId } : undefined;
}

export async function refreshTokenPrincipal(
  env: Env,
  token: string | null,
  clientId: string | null,
): Promise<{ userId: string; status: "active" | "disabled"; expiresAt: string } | undefined> {
  if (!token || !clientId) return undefined;
  const storedToken = await sha256Base64Url(token);
  const row = await env.DB.prepare(
    `SELECT r.userId, u.status, r.expiresAt
     FROM oauthRefreshToken AS r
     JOIN user AS u ON u.id = r.userId
     WHERE r.token = ?
       AND r.clientId = ?
       AND r.revoked IS NULL
       AND r.expiresAt > ?`,
  ).bind(storedToken, clientId, new Date().toISOString()).first<{
    userId: string;
    status: "active" | "disabled";
    expiresAt: string;
  }>();
  return row?.userId && row.status ? row : undefined;
}

function isAllowedAuthPath(pathname: string): boolean {
  return [
    "/api/auth/get-session",
    "/api/auth/sign-out",
    "/api/auth/oauth2/end-session",
    "/api/auth/oauth2/end-session/confirm",
    "/api/auth/jwks",
    "/api/auth/sign-in/passkey",
    "/api/auth/oauth2/consent",
    "/api/auth/passkey/generate-register-options",
    "/api/auth/passkey/verify-registration",
    "/api/auth/passkey/generate-authenticate-options",
    "/api/auth/passkey/verify-authentication",
    "/api/auth/passkey/list-user-passkeys",
  ].includes(pathname);
}

async function boundedBetterAuthRequest(request: Request): Promise<Request> {
  if (!request.body) return request;
  const body = await readBoundedRequestText(
    request.clone(),
    MAX_BETTER_AUTH_BODY,
  );
  const headers = new Headers(request.headers);
  headers.delete("Content-Length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body,
  });
}

function isAuthorizedTestMailbox(request: Request, config: IdpConfig): boolean {
  if (
    config.environment !== "development" ||
    config.mailProvider !== "test" ||
    !config.testAuthSecret
  ) return false;
  const authorization = request.headers.get("authorization");
  return Boolean(
    authorization?.startsWith("Bearer ") &&
    constantTimeEqual(authorization.slice(7), config.testAuthSecret),
  );
}

async function runScheduled(env: Env): Promise<void> {
  const config = resolveConfig(env);
  const auth = createAuth(env, config);
  try {
    await auth.api.signJWT({
      body: {
        payload: {
          sub: "scheduled-key-rotation",
          aud: config.issuer,
          purpose: "rotation-check",
        },
      },
    });
    await auth.api.getJwks({});
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM verification WHERE expiresAt <= ?").bind(now),
      env.DB.prepare("DELETE FROM session WHERE expiresAt <= ?").bind(now),
      env.DB.prepare("DELETE FROM oauthAccessToken WHERE expiresAt <= ?").bind(now),
      env.DB.prepare("DELETE FROM oauthRefreshToken WHERE expiresAt <= ?").bind(now),
      env.DB.prepare("DELETE FROM oauthClientAssertion WHERE expiresAt <= ?").bind(now),
      env.DB.prepare("DELETE FROM magic_link_email_cooldown WHERE expiresAt <= ?").bind(Date.now()),
      env.DB.prepare("DELETE FROM magic_link_email_send WHERE expiresAt <= ?").bind(Date.now()),
      env.DB.prepare("DELETE FROM email_delivery_event WHERE receivedAt < ?").bind(Date.now() - 30 * 24 * 60 * 60_000),
      env.DB.prepare("DELETE FROM email_delivery WHERE expiresAt <= ?").bind(Date.now()),
      env.DB.prepare("DELETE FROM jwks WHERE expiresAt IS NOT NULL AND datetime(expiresAt, '+30 days') <= datetime(?)").bind(now),
    ]);
    logEvent(config, "info", {
      event: "scheduled_cleanup",
      environment: config.environment,
      outcome: "success",
    });
  } catch {
    logEvent(config, "error", {
      event: "scheduled_cleanup",
      environment: config.environment,
      outcome: "failure",
      reason: "key_rotation_or_cleanup_failed",
    });
    throw new Error("Scheduled IdP maintenance failed");
  }
}

export async function handleEmailQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env,
): Promise<void> {
  const config = resolveConfig(env);
  for (const message of batch.messages) {
    try {
      await processEmailQueueMessage(env, config, message.body);
      message.ack();
    } catch (error) {
      if (error instanceof EmailQueueMessageInvalid) {
        message.ack();
      } else if (
        error instanceof EmailDeliveryFailed &&
        error.status !== 429 &&
        error.status < 500
      ) {
        message.ack();
      } else {
        message.retry({ delaySeconds: 30 });
      }

    }
  }
}

export const handleMagicLinkEmailQueueBatch = handleEmailQueueBatch;

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },
  async queue(batch: MessageBatch<unknown>, env, _ctx) {
    await handleEmailQueueBatch(batch, env);
  },
  async scheduled(_controller, env, _ctx) {
    await runScheduled(env);
  },
} satisfies ExportedHandler<Env>;

export {
  safeClientId,
  requestSubjectId,
  verifySignedOauthQuery,
};

import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
} from "jose";
import { deriveDpopAth, deriveDpopJkt } from "better-auth/oauth2";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "./auth.js";
import { resolveConfig } from "./env.js";
import worker, {
  authorizationCodePrincipal,
  refreshTokenPrincipal,
} from "./worker.js";
import { clearTestMailbox, listTestMailbox } from "./email/mailer.js";
import {
  internalRequestDigest,
  sha256Base64Url,
  signInternalRequest,
} from "./crypto.js";
import {
  failDatabaseQuery,
  seedClient,
  seedIdentity,
  setupIdpEnvironment,
  teardownIdpEnvironment,
  type IdpTestEnvironment,
} from "./test/miniflare.js";
import { normalizedEmailDigest } from "./rate-limits.js";

interface AuthorizationArtifacts {
  oauthQuery: string;
  cookie: string;
  code: string;
  verifier: string;
  nonce: string;
}

describe("IdP protocol roundtrip", () => {
  let test: IdpTestEnvironment;
  const clientId = "test-oidc-client";
  const browserClientId = "test-browser-client";
  const tokenPath = "/api/auth/oauth2/token";
  const clientSecret = "local-client-secret-only-for-tests";
  const redirectUri = "http://127.0.0.1:9393/callback";
  const memberApiOrigin = "https://api.customer.example";
  let dpopPrivateKey: CryptoKey;
  let dpopPublicJwk: JsonWebKey;
  let dpopJkt: string;
  // Browser binding cookie issued with the most recently requested magic link.
  let magicLinkCookie = "";
  const testBranding = {
    palette: {
      primary: "#243A76",
      primaryForeground: "#FFFFFF",
      accent: "#73B24D",
      accentForeground: "#14224A",
      secondary: "#91D1DA",
      secondaryForeground: "#243A76",
      support: "#2A693F",
      coral: "#EE7564",
      coralInk: "#B4422F",
      sand: "#E7D9BF",
      background: "#FFFFFF",
      foreground: "#243A76",
      muted: "#555555",
      border: "#E0E3EC",
    },
    fonts: {
      sans: "Open Sans",
      display: "Open Sans",
      button: "Roboto",
      condensed: "Roboto Condensed",
    },
  };

  beforeAll(async () => {
    test = await setupIdpEnvironment();
    const dpop = await generateKeyPair("ES256");
    dpopPrivateKey = dpop.privateKey;
    dpopPublicJwk = await exportJWK(dpop.publicKey);
    dpopJkt = await deriveDpopJkt(dpopPublicJwk);
    await seedIdentity(test.db);
    await seedClient(test.db, await sha256Base64Url(clientSecret), {
      clientId,
      redirectUri,
      branding: testBranding,
    });
    await seedClient(test.db, null, { id: crypto.randomUUID(), clientId: browserClientId, redirectUri });
    await createAuth(test.env, resolveConfig(test.env)).$context;
    for (const id of [clientId, browserClientId]) await test.db.prepare(
      `INSERT INTO oauthClientResource (id, clientId, resourceId, createdAt)
       VALUES (?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      id,
      memberApiOrigin,
      new Date().toISOString(),
    ).run();
  });
  beforeEach(async () => {
    await test.db.prepare("DELETE FROM magic_link_email_cooldown").run();
    await test.db.prepare("DELETE FROM magic_link_email_send").run();
  });
  afterAll(async () => teardownIdpEnvironment(test));

  it("serves discovery, pages, security headers, and no CORS", async () => {
    const discovery = await fetchWorker("/.well-known/openid-configuration");
    expect(discovery.status).toBe(200);
    expect(discovery.headers.get("cache-control")).toContain("max-age=60");
    expect(discovery.headers.get("strict-transport-security")).toContain("max-age=63072000");
    expect(discovery.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(discovery.headers.get("access-control-allow-origin")).toBeNull();
    const metadata = await discovery.json() as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: "https://auth.customer.example",
      authorization_endpoint: "https://auth.customer.example/api/auth/oauth2/authorize",
      token_endpoint: "https://auth.customer.example/api/auth/oauth2/token",
      revocation_endpoint: "https://auth.customer.example/api/auth/oauth2/revoke",
      end_session_endpoint: "https://auth.customer.example/api/auth/oauth2/end-session",
      jwks_uri: "https://auth.customer.example/api/auth/jwks",
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
        "none",
      ],
      scopes_supported: ["openid", "profile", "email", "offline_access"],
      code_challenge_methods_supported: ["S256"],
    });
    expect(Object.keys(metadata).filter((key) => key.startsWith("introspection_endpoint"))).toEqual([]);
    expect((await fetchWorker("/api/auth/oauth2/introspect", { method: "POST" })).status).toBe(404);

    const health = await fetchWorker("/healthz");
    expect(await health.json()).toEqual({
      status: "ok",
      environment: "development",
      version: "test",
    });

    const cors = await fetchWorker("/.well-known/openid-configuration", {
      headers: { Origin: "https://app.customer.example" },
    });
    expect(cors.headers.get("access-control-allow-origin")).toBe(
      "https://app.customer.example",
    );
  });

  it("keeps popup sign-in usable while still refusing to be framed", async () => {
    const oauthQuery = await obtainSignedOauthQuery("coop-popup");
    for (const path of [
      `/sign-in?oauth_query=${encodeURIComponent(oauthQuery)}`,
      `/sign-in/resume?oauth_query=${encodeURIComponent(oauthQuery)}`,
      `/consent?oauth_query=${encodeURIComponent(oauthQuery)}`,
    ]) {
      const response = await fetchWorker(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cross-origin-opener-policy")).toBe(
        "same-origin-allow-popups",
      );
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
    }
  });

  it("preserves exact redirect matching and local error behavior", async () => {
    const location = await beginAuthorization("attacker redirect rejected", "https://attacker.example/callback");
    expect(location).not.toContain("attacker.example/callback?code=");
    const error = await fetchWorker(location);
    expect(error.status).toBe(400);
    expect(await error.text()).toContain("Unable to sign in");
  });

  it.each([
    ["response_type", "token", "fragment", "unsupported_response_type"],
    ["response_type", "id_token", "fragment", "unsupported_response_type"],
    ["response_type", "code id_token", "fragment", "unsupported_response_type"],
    ["code_challenge", null, "query", "invalid_request"],
    ["code_challenge_method", "plain", "query", "invalid_request"],
    ["resource", null, "body", "invalid_request"],
    ["resource", "https://other.example", "body", "invalid_request"],
    ["dpop_jkt", null, "body", "invalid_request"],
    ["scope", "openid unsupported", "query", "invalid_scope"],
    ["scope", "profile email", "query", "invalid_scope"],
    ["prompt", "none", "query", "login_required"],
    ["request", "signed-request", "query", "request_not_supported"],
    ["request_uri", "https://rp.example/request", "query", "request_uri_not_supported"],
  ] as const)("authorize with %s=%s returns a %s error: %s", async (field, value, mode, error) => {
    const verifier = "fixed-pkce-verifier-fixed-pkce-verifier";
    const base = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile email",
      resource: memberApiOrigin,
      dpop_jkt: dpopJkt,
      state: "negative-matrix",
      nonce: "negative-matrix-nonce",
      code_challenge: await sha256Base64Url(verifier),
      code_challenge_method: "S256",
    });
    if (value === null) base.delete(field);
    else base.set(field, value);
    const response = await fetchWorker(`/api/auth/oauth2/authorize?${base}`);
    if (mode === "body") {
      expect(response.headers.has("location")).toBe(false);
      await expectGrantError(response, error);
    } else {
      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("location") ?? "");
      expect(location.origin + location.pathname).toBe(redirectUri);
      const params = mode === "fragment" ? new URLSearchParams(location.hash.slice(1)) : location.searchParams;
      expect(params.get("error")).toBe(error);
      expect(params.get("state")).toBe("negative-matrix");
      expect(params.get("iss")).toBe("https://auth.customer.example");
    }
  });

  it.each(["password", "client_credentials"])("rejects the %s grant", async (grantType) => {
    const response = await postForm(tokenPath, {
      grant_type: grantType, client_id: clientId, client_secret: clientSecret,
    }, await dpopProof("POST", tokenPath));
    await expectGrantError(response, "unsupported_grant_type");
  });

  it("preserves non-resource confidential authorization without DPoP", async () => {
    const confidentialClientId = "legacy-confidential-client";
    await seedClient(
      test.db,
      await sha256Base64Url(clientSecret),
      {
        id: crypto.randomUUID(),
        clientId: confidentialClientId,
        redirectUri,
        dpopBoundAccessTokens: false,
      },
    );
    const query = new URLSearchParams({
      response_type: "code",
      client_id: confidentialClientId,
      redirect_uri: redirectUri,
      scope: "openid profile email",
      state: "confidential-state",
      nonce: "confidential-nonce",
      code_challenge: await sha256Base64Url(
        "fixed-pkce-verifier-fixed-pkce-verifier",
      ),
      code_challenge_method: "S256",
    });

    const response = await fetchWorker(
      `/api/auth/oauth2/authorize?${query.toString()}`,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("/sign-in");
  });

  it("completes magic-link, JWT token, ID-token, UserInfo, and replay flow", async () => {
    clearTestMailbox();
    const first = await completeAuthorization("state-one", "nonce-one");
    const postToken = await fetchWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        DPoP: await dpopProof("POST", "/api/auth/oauth2/token"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code: first.code,
        redirect_uri: redirectUri,
        code_verifier: first.verifier,
      }),
    });
    expect(postToken.status, await postToken.clone().text()).toBe(200);
    const postPayload = await postToken.json() as Record<string, unknown>;
    expect(postPayload.refresh_token).toBeUndefined();
    expect(postPayload.token_type).toBe("DPoP");
    expect(postPayload.expires_in).toBe(900);
    expect(typeof postPayload.access_token).toBe("string");

    await assertIdTokenClaims(String(postPayload.id_token), "nonce-one");
    await assertAccessTokenClaims(String(postPayload.access_token));

    const userInfo = await fetchWorker("/api/auth/oauth2/userinfo", {
      headers: {
        Authorization: `DPoP ${String(postPayload.access_token)}`,
        DPoP: await dpopProof(
          "GET",
          "/api/auth/oauth2/userinfo",
          String(postPayload.access_token),
        ),
      },
    });
    expect(userInfo.status).toBe(200);
    expect(await userInfo.json()).toEqual({
      sub: "11111111-1111-4111-8111-111111111111",
      name: "Test Person",
      email: "person@example.com",
      email_verified: true,
      norm_audience: clientId,
    });

    const replay = await fetchWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        DPoP: await dpopProof("POST", "/api/auth/oauth2/token"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code: first.code,
        redirect_uri: redirectUri,
        code_verifier: first.verifier,
      }),
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });

    const secondCode = await resumeExistingSession(first.cookie, "state-two", "nonce-two");
    const basicToken = await fetchWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`,
        DPoP: await dpopProof("POST", "/api/auth/oauth2/token"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: secondCode.code,
        redirect_uri: redirectUri,
        code_verifier: secondCode.verifier,
      }),
    });

    expect(basicToken.status, await basicToken.clone().text()).toBe(200);
  });

  it("fails token issuance when membership claims are unavailable", async () => {
    clearTestMailbox();
    const authorization = await completeAuthorization(
      "membership-unavailable",
      "membership-unavailable-nonce",
    );
    const original = test.env.MEMBER_API;
    test.env.MEMBER_API = {
      async fetch() {
        return Response.json({ error: "service_unavailable" }, {
          status: 503,
        });
      },
    } as unknown as Fetcher;
    try {
      const response = await exchangeAuthorizationCode(authorization);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        error: "service_unavailable",
      });
    } finally {
      test.env.MEMBER_API = original;
    }
  });

  it("binds code redemption to the registered client and a fresh matching DPoP proof", async () => {
    const grant = await completeAuthorization("code-binding", "binding-nonce");
    const form = {
      grant_type: "authorization_code", client_id: clientId, client_secret: clientSecret,
      redirect_uri: redirectUri, code: grant.code, code_verifier: grant.verifier,
    };
    const publicForm = { grant_type: form.grant_type, code: grant.code, code_verifier: grant.verifier,
      redirect_uri: redirectUri, client_id: browserClientId };
    await expectGrantError(await postForm(tokenPath, publicForm,
      await dpopProof("POST", tokenPath)), "invalid_grant");

    const otherKey = await generateKeyPair("ES256");
    for (const proof of [
      undefined,
      await dpopProof("GET", tokenPath),
      await dpopProof("POST", "/api/auth/oauth2/userinfo"),
      await dpopProof("POST", tokenPath, undefined, otherKey),
    ]) {
      await expectGrantError(await postForm(tokenPath, form, proof), "invalid_dpop_proof");
    }

    const proof = await dpopProof("POST", tokenPath);
    expect((await postForm(tokenPath, form, proof)).status).toBe(200);
    const next = await resumeExistingSession(grant.cookie, "proof-reuse", "second-nonce");
    await expectGrantError(await postForm(tokenPath, { ...form, code: next.code }, proof), "invalid_dpop_proof");
  });

  it("rotates sender-bound offline grants and rejects the successor after reuse", async () => {
    const { refreshToken } = await offlineGrant("rotate");
    const otherKey = await generateKeyPair("ES256");
    await expectGrantError(await refresh(refreshToken, await dpopProof("POST", tokenPath, undefined, otherKey)),
      "invalid_dpop_proof");
    const result = await refresh(refreshToken);
    expect(result.status).toBe(200);
    const tokens = await result.json() as { refresh_token: string; access_token: string; token_type: string };
    expect(tokens.token_type).toBe("DPoP");
    expect(typeof tokens.refresh_token).toBe("string");
    expect(tokens.refresh_token !== refreshToken).toBe(true);
    await assertAccessTokenClaims(tokens.access_token);
    await expectGrantError(await refresh(refreshToken), "invalid_grant");
    await expectGrantError(await refresh(tokens.refresh_token), "invalid_grant");
  });

  it("enforces refresh expiry across rotation", async () => {
    const { refreshToken } = await offlineGrant("expiry");
    const tokenHash = await sha256Base64Url(refreshToken);
    const lifetime = await test.db.prepare(
      "SELECT createdAt, expiresAt FROM oauthRefreshToken WHERE token = ?",
    ).bind(tokenHash).first<{ createdAt: string; expiresAt: string }>();
    if (!lifetime) throw new Error("Missing issued refresh grant");
    expect(Date.parse(lifetime.expiresAt) - Date.parse(lifetime.createdAt))
      .toBe(resolveConfig(test.env).oauthRefreshTokenTtlSeconds * 1000);
    const deadline = new Date(Date.now() + 60_000).toISOString();
    await test.db.prepare("UPDATE oauthRefreshToken SET expiresAt = ? WHERE token = ?")
      .bind(deadline, tokenHash).run();
    const result = await refresh(refreshToken);
    expect(result.status).toBe(200);
    const { refresh_token: rotated } = await result.json() as { refresh_token: string };
    const rotatedHash = await sha256Base64Url(rotated);
    const successor = await test.db.prepare("SELECT expiresAt FROM oauthRefreshToken WHERE token = ?")
      .bind(rotatedHash).first<{ expiresAt: string }>();
    expect(successor?.expiresAt).toBe(deadline);
    await test.db.prepare("UPDATE oauthRefreshToken SET expiresAt = ? WHERE token = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), rotatedHash).run();
    await expectGrantError(await refresh(rotated), "invalid_grant");
  });

  it("revokes issued refresh tokens and makes repeated revocation indistinguishable from success", async () => {
    const path = "/api/auth/oauth2/revoke";
    const { refreshToken, accessToken } = await offlineGrant("revoke");
    await expectGrantError(await postForm(path, { client_id: browserClientId, token: accessToken }),
      "unsupported_token_type");
    const form = { client_id: browserClientId, token: refreshToken, token_type_hint: "access_token" };
    const revoked = await postForm(path, form);
    expect(revoked.status).toBe(200);
    expect(await revoked.text()).toBe("");
    expect((await postForm(path, form)).status).toBe(200);
    await expectGrantError(await refresh(refreshToken), "invalid_grant");

    const revokeAsClient = (params: Record<string, string>, secret = clientSecret) => fetchWorker(path, {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${clientId}:${secret}`)}` },
      body: new URLSearchParams(params),
    });
    for (const hint of [undefined, "access_token", "refresh_token"]) {
      const request = { token: "unknown-test-token", ...(hint ? { token_type_hint: hint } : {}) };
      const unknown = await revokeAsClient(request);
      expect(unknown.status).toBe(200);
      expect(unknown.headers.get("cache-control")).toBe("no-store");
      expect(await unknown.text()).toBe("");
    }
    const badAuth = await revokeAsClient({ token: "unknown-test-token" }, "wrong");
    expect(badAuth.status).toBe(401);
    await expect(badAuth.json()).resolves.toMatchObject({ error: "invalid_client" });
    await expectGrantError(await revokeAsClient({}), "invalid_request");
    await expectGrantError(await revokeAsClient({ token: "x".repeat(16_385) }), "invalid_request");
  });

  it("requires confirmation without a logout hint and refuses an unregistered return URI", async () => {
    const { cookie } = await completeAuthorization("confirm-logout", "logout-nonce");
    const path = "/api/auth/oauth2/end-session";
    const confirmPath = `${path}/confirm`;
    const browser = { Cookie: cookie, Accept: "text/html", Origin: "https://auth.customer.example" };
    const query = new URLSearchParams({ client_id: clientId, post_logout_redirect_uri: "https://other.example/" });
    const prompt = await fetchWorker(`${path}?${query}`, { headers: browser });
    expect(prompt.status).toBe(200);
    expect(await prompt.text()).toContain("data-oidc-logout-confirmation");
    const confirmation = prompt.headers.getSetCookie().find((line) => line.includes(".oauth_logout_confirmation="));
    if (!confirmation) throw new Error("Missing confirmation cookie");
    expect(confirmation.split("; ").slice(1)).toEqual(expect.arrayContaining(["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]));
    const confirm = (cookieHeader: string) => fetchWorker(confirmPath, {
      method: "POST", headers: { ...browser, Cookie: cookieHeader }, body: new URLSearchParams({ action: "confirm" }),
    });
    expect((await confirm(cookie)).status).toBe(400);
    expect(await hasSession(cookie)).toBe(true);
    const done = await confirm(`${cookie}; ${confirmation.split(";")[0]}`);
    expect(done.status).toBe(200);
    expect(done.headers.get("location")).toBeNull();
    expect(await hasSession(cookie)).toBe(false);
  });

  it("ends the hinted IdP session and returns state only to the registered logout URI", async () => {
    const { cookie, idToken, refreshToken } = await offlineGrant("hinted-logout");
    const target = new URL(redirectUri).origin;
    const query = new URLSearchParams({
      client_id: browserClientId, id_token_hint: idToken, post_logout_redirect_uri: target, state: "logged-out",
    });
    const backchannel = "https://rp.example/logout";
    let logoutToken: string | null = null;
    await test.db.prepare("UPDATE oauthClient SET backchannelLogoutUri = ? WHERE clientId = ?")
      .bind(backchannel, browserClientId).run();
    const dispatch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (url !== backchannel || init?.method !== "POST" || !(init.body instanceof URLSearchParams)) {
        throw new Error("Unexpected logout delivery");
      }
      logoutToken = init.body.get("logout_token");
      return new Response(null, { status: 204 });
    });
    let result: Response;
    try {
      result = await fetchWorker(`/api/auth/oauth2/end-session?${query}`, { headers: { Cookie: cookie } });
    } finally {
      dispatch.mockRestore();
      await test.db.prepare("UPDATE oauthClient SET backchannelLogoutUri = NULL WHERE clientId = ?")
        .bind(browserClientId).run();
    }
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe(`${target}/?state=logged-out`);
    expect(await hasSession(cookie)).toBe(false);
    if (!logoutToken) throw new Error("No back-channel logout token delivered");
    const jwks = await (await fetchWorker("/api/auth/jwks")).json() as Parameters<typeof createLocalJWKSet>[0];
    const { payload } = await jwtVerify(logoutToken, createLocalJWKSet(jwks), {
      algorithms: ["ES256"], issuer: "https://auth.customer.example", audience: browserClientId,
    });
    expect(payload.events).toEqual({ "http://schemas.openid.net/event/backchannel-logout": {} });
    expect(typeof payload.sid).toBe("string");
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it("does not end another browser session when the logout hint is for a different session", async () => {
    const target = await offlineGrant("hint-session");
    const other = await completeAuthorization("other-session", "other-nonce");
    const query = new URLSearchParams({ client_id: browserClientId, id_token_hint: target.idToken });
    const path = `/api/auth/oauth2/end-session?${query}`;
    const mismatch = await fetchWorker(path, { headers: { Cookie: other.cookie } });
    await expectGrantError(mismatch, "invalid_request");
    expect(await hasSession(other.cookie)).toBe(true);
    expect(await hasSession(target.cookie)).toBe(true);
    expect((await fetchWorker(path)).status).toBe(200);
    expect(await hasSession(target.cookie)).toBe(false);
    expect(await hasSession(other.cookie)).toBe(true);
  });

  it("identifies disabled users before accepting a refresh token", async () => {
    const userId = "33333333-3333-4333-8333-333333333333";
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);
    const refreshToken = "disabled-user-refresh-token";
    await test.db.prepare(
      `INSERT INTO user (
         id, name, email, emailVerified, status, createdAt, updatedAt
       ) VALUES (?, 'Disabled User', 'disabled@example.com', 1, 'active', ?, ?)`,
    ).bind(
      userId,
      now.toISOString(),
      now.toISOString(),
    ).run();
    await test.db.prepare(
      `INSERT INTO oauthRefreshToken (
         id, token, clientId, userId, expiresAt, createdAt, scopes
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      "disabled-refresh-row",
      await sha256Base64Url(refreshToken),
      browserClientId,
      userId,
      expiresAt.toISOString(),
      now.toISOString(),
      JSON.stringify(["openid", "offline_access"]),
    ).run();
    await test.db.prepare(
      "UPDATE user SET status = 'disabled', updatedAt = ? WHERE id = ?",
    ).bind(now.toISOString(), userId).run();

    await expect(refreshTokenPrincipal(
      test.env,
      refreshToken,
      browserClientId,
    )).resolves.toEqual({
      userId,
      status: "disabled",
      expiresAt: expiresAt.toISOString(),
    });
    await expectGrantError(await refresh(refreshToken), "access_denied");
  });

  it("does not expose account existence in magic-link responses", async () => {
    clearTestMailbox();
    const oauthQuery = await obtainSignedOauthQuery("no-enum");
    const known = await sendMagicLink("person@example.com", oauthQuery);
    const unknown = await sendMagicLink("unknown@example.com", oauthQuery);
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual({ status: true });
    expect(await unknown.json()).toEqual({ status: true });
    expect(listTestMailbox()).toHaveLength(1);
  });

  it("returns 429 when the same email requests another magic link during the cooldown", async () => {
    clearTestMailbox();
    const oauthQuery = await obtainSignedOauthQuery("magic-link-cooldown");
    const first = await sendMagicLink("person@example.com", oauthQuery);
    expect(first.status).toBe(200);

    const second = await fetchWorker("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: {
        Origin: "https://auth.customer.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: "person@example.com", oauth_query: oauthQuery }),
    });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    expect(await second.json()).toEqual({ error: "rate_limited" });
    expect(listTestMailbox()).toHaveLength(1);
  });

  it("returns the remaining rolling-hour wait after the cooldown in Retry-After", async () => {
    clearTestMailbox();
    const oauthQuery = await obtainSignedOauthQuery("magic-link-rolling-limit");
    const emailDigest = await normalizedEmailDigest("person@example.com");
    const sentAt = Date.now() - 20 * 60_000;
    await test.db.prepare("DELETE FROM magic_link_email_send").run();
    await test.db.prepare("DELETE FROM magic_link_email_cooldown").run();
    for (let count = 0; count < 5; count += 1) {
      await test.db.prepare(
        `INSERT INTO magic_link_email_send (id, emailDigest, sentAt, expiresAt)
         VALUES (?, ?, ?, ?)`,
      ).bind(
        `rolling-test:${count}`,
        emailDigest,
        sentAt,
        sentAt + 60 * 60_000,
      ).run();
    }

    const response = await fetchWorker("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: {
        Origin: "https://auth.customer.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: "person@example.com", oauth_query: oauthQuery }),
    });

    expect(response.status).toBe(429);
    const retryAfter = Number(response.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(60);
    expect(retryAfter).toBeLessThanOrEqual(2400);
  });

  it("keeps magic-link sign-up closed for unknown emails by default", async () => {
    clearTestMailbox();
    const oauthQuery = await obtainSignedOauthQuery("signup-disabled");
    const before = await test.db.prepare(
      "SELECT COUNT(*) AS count FROM user WHERE email = ?",
    ).bind("fresh-visitor@example.com").first<{ count: number }>();
    const response = await sendMagicLink("fresh-visitor@example.com", oauthQuery);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true });
    expect(listTestMailbox()).toHaveLength(0);
    const after = await test.db.prepare(
      "SELECT COUNT(*) AS count FROM user WHERE email = ?",
    ).bind("fresh-visitor@example.com").first<{ count: number }>();
    expect(Number(after?.count ?? 0)).toBe(Number(before?.count ?? 0));
  });

  it("carries membership intent through the signed query into the email copy", async () => {
    clearTestMailbox();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile email",
      resource: memberApiOrigin,
      dpop_jkt: dpopJkt,
      state: "membership-intent",
      nonce: "membership-intent-nonce",
      code_challenge: await sha256Base64Url("fixed-pkce-verifier-fixed-pkce-verifier"),
      code_challenge_method: "S256",
      intent: "membership",
    });
    const authorize = await fetchWorker(`/api/auth/oauth2/authorize?${query.toString()}`);
    const parsed = new URL(
      authorize.headers.get("location") ?? "",
      "https://auth.customer.example",
    );
    const oauthQuery = parsed.searchParams.get("oauth_query");
    if (!oauthQuery) throw new Error("Authorize did not provide a signed OAuth query");
    expect(new URLSearchParams(oauthQuery).get("intent")).toBe("membership");

    const signInPageResponse = await fetchWorker(
      `/sign-in?oauth_query=${encodeURIComponent(oauthQuery)}`,
    );
    const signInHtml = await signInPageResponse.text();
    expect(signInHtml).toContain("Apply for membership to Local Test");
    expect(signInHtml).toContain("Email me a secure application link");

    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    expect(message.flow).toBe("membership");

    const landing = await fetchWorker(new URL(message.url));
    const landingHtml = await landing.text();
    expect(landingHtml).toContain("Continue your application to Local Test");
    expect(landingHtml).toContain('type="submit" disabled>Continue application<');
  });

  it("creates an active identity when public sign-up is enabled", async () => {
    const signupTest = await setupIdpEnvironment({
      ALLOW_PUBLIC_SIGNUP: "true",
    });
    try {
      const signupEmail = "new-applicant@example.com";
      const dpop = await generateKeyPair("ES256");
      const signupDpopJkt = await deriveDpopJkt(await exportJWK(dpop.publicKey));
      await seedClient(
        signupTest.db,
        await sha256Base64Url(clientSecret),
        { clientId, redirectUri },
      );
      const seededAt = new Date().toISOString();
      await signupTest.db.batch([
        signupTest.db.prepare(
          `INSERT INTO oauthResource (
            id, identifier, name, accessTokenTtl, refreshTokenTtl,
            signingAlgorithm, allowedScopes, dpopBoundAccessTokensRequired,
            disabled, createdAt, updatedAt, policyVersion, metadata
          ) VALUES (?, ?, 'Norm membership API', 900, 2592000, 'ES256', ?, 1, 0, ?, ?, 1, '{}')`,
        ).bind(
          crypto.randomUUID(),
          memberApiOrigin,
          JSON.stringify(["openid", "profile", "email", "offline_access"]),
          seededAt,
          seededAt,
        ),
        signupTest.db.prepare(
          `INSERT INTO oauthClientResource (id, clientId, resourceId, createdAt)
           VALUES (?, ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          clientId,
          memberApiOrigin,
          seededAt,
        ),
      ]);
      const fetchSignupWorker = async (
        path: string | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const input = path instanceof URL
          ? path
          : new URL(path, "https://auth.customer.example");
        return worker.fetch(
          new Request(input, init) as Parameters<NonNullable<typeof worker.fetch>>[0],
          signupTest.env,
          {} as ExecutionContext,
        );
      };

      const verifier = "fixed-pkce-verifier-fixed-pkce-verifier";
      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "openid profile email",
        resource: memberApiOrigin,
        dpop_jkt: signupDpopJkt,
        state: "signup-state",
        nonce: "signup-nonce",
        code_challenge: await sha256Base64Url(verifier),
        code_challenge_method: "S256",
      });
      const authorize = await fetchSignupWorker(
        `/api/auth/oauth2/authorize?${query.toString()}`,
      );
      const parsedAuthorize = new URL(
        authorize.headers.get("location") ?? "",
        "https://auth.customer.example",
      );
      const oauthQuery = parsedAuthorize.searchParams.get("oauth_query");
      if (!oauthQuery) throw new Error("Authorize did not provide a signed OAuth query");

      clearTestMailbox();
      const signIn = await fetchSignupWorker("/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: {
          Origin: "https://auth.customer.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: signupEmail, oauth_query: oauthQuery }),
      });
      expect(signIn.status).toBe(200);
      magicLinkCookie = bindingCookie(signIn);
      const message = listTestMailbox().at(-1);
      if (!message) throw new Error("Magic-link mailbox was empty");
      const verify = await verifyFromLanding(message.url, fetchSignupWorker);
      expect(verify.status).toBeGreaterThanOrEqual(300);
      const created = await signupTest.db.prepare(
        "SELECT id, email, emailVerified, status FROM user WHERE email = ?",
      ).bind(signupEmail).first<{ id: string; email: string; emailVerified: number; status: string }>();
      expect(created).toMatchObject({
        email: signupEmail,
        emailVerified: 1,
        status: "active",
      });
    } finally {
      await teardownIdpEnvironment(signupTest);
    }
  });

  it("uses client branding and does not consume email links before confirmation", async () => {
    clearTestMailbox();
    const oauthQuery = await obtainSignedOauthQuery("email-interstitial");
    const signIn = await fetchWorker(
      `/sign-in?oauth_query=${encodeURIComponent(oauthQuery)}`,
    );
    const signInHtml = await signIn.text();
    const brandCssUrl = `/brand.css?oauth_query=${encodeURIComponent(oauthQuery)}`;
    expect(signInHtml).toContain("Sign in to Local Test");
    expect(signInHtml).toContain(`href="${brandCssUrl}"`);
    expect(signInHtml).toContain('id="passkey-button"');
    expect(signInHtml).toContain('id="magic-link-submit"');
    expect(signInHtml).toContain('role="status"');

    const brandCss = await fetchWorker(brandCssUrl);
    expect(brandCss.status).toBe(200);
    expect(brandCss.headers.get("content-type")).toContain("text/css");
    expect(brandCss.headers.get("cache-control")).toBe("no-store");
    const css = await brandCss.text();
    expect(css).toContain("--brand-primary: #243A76;");
    expect(css).toContain("--brand-accent: #73B24D;");
    expect(css).toContain("--brand-sand: #E7D9BF;");

    const unsignedBrandCss = await fetchWorker(
      "/brand.css?oauth_query=client_id%3Dunverified-client",
    );
    expect(unsignedBrandCss.status).toBe(404);

    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    const landingUrl = new URL(message.url);
    expect(landingUrl.pathname).toBe("/sign-in/email");
    expect(landingUrl.searchParams.has("token")).toBe(false);
    const token = new URLSearchParams(landingUrl.hash.slice(1)).get("token");
    expect(token).toBeTruthy();

    const before = await test.db.prepare(
      "SELECT COUNT(*) AS count FROM verification WHERE identifier LIKE 'magic-link:%'",
    ).first<{ count: number }>();
    const landing = await fetchWorker(landingUrl);
    expect(landing.status).toBe(200);
    const landingHtml = await landing.text();
    expect(landingHtml).toContain("Continue to Local Test");
    expect(landingHtml).toContain(`href="${brandCssUrl}"`);
    expect(landingHtml).toContain('method="post" action="/api/auth/magic-link/verify"');
    expect(landingHtml).toContain('src="/assets/email-verification.js"');
    expect(landingHtml).not.toContain(token);
    const after = await test.db.prepare(
      "SELECT COUNT(*) AS count FROM verification WHERE identifier LIKE 'magic-link:%'",
    ).first<{ count: number }>();
    expect(Number(after?.count ?? 0)).toBe(Number(before?.count ?? 0));
  });

  it("logs identity lookup failures without exposing them in magic-link responses", async () => {
    const oauthQuery = await obtainSignedOauthQuery("identity-lookup-failure");
    test.env.DB = failDatabaseQuery(test.db, "SELECT id FROM user WHERE email");
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    clearTestMailbox();
    try {
      const response = await sendMagicLink("person@example.com", oauthQuery);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: true });
      expect(listTestMailbox()).toHaveLength(0);
      const logged = logs.mock.calls.map(([line]) => String(line));
      expect(logged.some((line) => line.includes("\"event\":\"magic_link_delivery\"") &&
        line.includes("\"outcome\":\"failure\""))).toBe(true);
      expect(logged.join("\n")).not.toContain("person@example.com");
      expect(logged.join("\n")).not.toContain(oauthQuery);
    } finally {
      test.env.DB = test.db;
      logs.mockRestore();
    }
  });

  it("does not await or expose SendGrid latency for known or unknown emails", async () => {
    const oauthQuery = await obtainSignedOauthQuery("background-mail");
    const background: Promise<unknown>[] = [];
    let releaseDelivery: (() => void) | undefined;
    const delivery = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const originalFetch = globalThis.fetch;
    const sendgridFetch = vi.fn((_input: URL | RequestInfo, _init?: RequestInit) =>
      delivery.then(() => new Response(null, { status: 202 })),
    );
    globalThis.fetch = sendgridFetch as typeof fetch;
    const executionContext = {
      waitUntil(promise: Promise<unknown>) {
        background.push(promise);
      },
      passThroughOnException() {},
    } as ExecutionContext;
    const env = {
      ...test.env,
      EMAIL_QUEUE: undefined,
      MAGIC_LINK_EMAIL_QUEUE: undefined,
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "test-sendgrid-key",
    };
    try {
      const known = worker.fetch(
        new Request("https://auth.customer.example/api/auth/sign-in/magic-link", {
          method: "POST",
          headers: {
            Origin: "https://auth.customer.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email: "person@example.com", oauth_query: oauthQuery }),
        }) as Parameters<NonNullable<typeof worker.fetch>>[0],
        env,
        executionContext,
      );
      await expect(Promise.race([
        known,
        new Promise((_, reject) => setTimeout(() => reject(new Error("request awaited mail")), 1000)),
      ])).resolves.toMatchObject({ status: 200 });

      const unknown = worker.fetch(
        new Request("https://auth.customer.example/api/auth/sign-in/magic-link", {
          method: "POST",
          headers: {
            Origin: "https://auth.customer.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email: "unknown@example.com", oauth_query: oauthQuery }),
        }) as Parameters<NonNullable<typeof worker.fetch>>[0],
        env,
        executionContext,
      );
      await expect(unknown).resolves.toMatchObject({ status: 200 });
      await vi.waitFor(() => expect(sendgridFetch).toHaveBeenCalledTimes(1));
      expect(sendgridFetch).toHaveBeenCalledTimes(1);
      expect(background).toHaveLength(2);
      const payload = JSON.parse(
        String(sendgridFetch.mock.calls[0]?.[1]?.body),
      ) as Record<string, unknown>;
      expect(payload.from).toEqual({
        email: "no-reply@customer.example",
        name: "Local Test",
      });
      expect(payload.subject).toBe("Sign in to Local Test");
      expect(payload.tracking_settings).toEqual({
        click_tracking: { enable: false, enable_text: false },
        open_tracking: { enable: false },
        subscription_tracking: { enable: false },
      });
    } finally {
      releaseDelivery?.();
      await Promise.all(background);
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects browser-supplied callbacks and modified signed queries", async () => {
    const oauthQuery = await obtainSignedOauthQuery("callback-hardening");
    const absoluteCallback = await fetchWorker("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: {
        Origin: "https://auth.customer.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: "person@example.com",
        oauth_query: oauthQuery,
        callbackURL: "https://attacker.example/callback",
      }),
    });
    expect(absoluteCallback.status).toBe(400);

    const modifiedQuery = await fetchWorker("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: {
        Origin: "https://auth.customer.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: "person@example.com",
        oauth_query: `${oauthQuery}&redirect_uri=https%3A%2F%2Fattacker.example`,
      }),
    });
    expect(modifiedQuery.status).toBe(400);

    const malformedVerify = await fetchWorker("/api/auth/magic-link/verify", {
      method: "POST",
      headers: {
        Origin: "https://auth.customer.example",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token: "x",
        callbackURL: "%%%",
        errorCallbackURL: "https://auth.customer.example/error",
      }).toString(),
    });
    const malformedLocation = new URL(
      malformedVerify.headers.get("location") ?? "",
      "https://auth.customer.example",
    );
    expect(malformedVerify.status).toBe(302);
    expect(malformedLocation.pathname).toBe("/error");
    expect(malformedLocation.searchParams.get("error")).toBe("invalid_link");
  });

  it("only consumes magic links through a same-origin form POST", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-csrf");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    const landingUrl = new URL(message.url);
    const token = new URLSearchParams(landingUrl.hash.slice(1)).get("token") ?? "";
    const fields = {
      token,
      callbackURL: landingUrl.searchParams.get("callbackURL") ?? "",
      errorCallbackURL: landingUrl.searchParams.get("errorCallbackURL") ?? "",
    };
    const sessionCount = async () => Number((await test.db.prepare(
      "SELECT COUNT(*) AS count FROM session",
    ).first<{ count: number }>())?.count ?? 0);
    const before = await sessionCount();

    const navigation = new URL("/api/auth/magic-link/verify", "https://auth.customer.example");
    for (const [name, value] of Object.entries(fields)) navigation.searchParams.set(name, value);
    const crossSiteGet = await fetchWorker(navigation, {
      headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
    });
    expect(crossSiteGet.status).toBe(302);
    expect(crossSiteGet.headers.get("location")).toBe("/error?error=invalid_link");
    expect(crossSiteGet.headers.get("set-cookie")).toBeNull();

    const crossSitePost = await fetchWorker("/api/auth/magic-link/verify", {
      method: "POST",
      headers: {
        Origin: "https://attacker.example",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    expect(crossSitePost.status).toBeGreaterThanOrEqual(400);
    expect(crossSitePost.headers.get("set-cookie")).toBeNull();

    const jsonPost = await fetchWorker("/api/auth/magic-link/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fields),
    });
    expect(jsonPost.status).toBe(302);
    expect(jsonPost.headers.get("location")).toBe("/error?error=invalid_link");
    expect(jsonPost.headers.get("set-cookie")).toBeNull();
    expect(await sessionCount()).toBe(before);

    const sameOrigin = await verifyFromLanding(message.url);
    expect(sameOrigin.status).toBe(302);
    expect(sameOrigin.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
  });

  it.each(["accepted", "deferred", "delivered"])(
    "allows an unconsumed magic link after its delivery state becomes %s",
    async (state) => {
      const oauthQuery = await obtainSignedOauthQuery(`delivery-state-${state}`);
      clearTestMailbox();
      await sendMagicLink("person@example.com", oauthQuery);
      const message = listTestMailbox().at(-1);
      if (!message) throw new Error("Magic-link mailbox was empty");
      const token = new URLSearchParams(new URL(message.url).hash.slice(1)).get("token");
      if (!token) throw new Error("Magic-link mailbox message had no token");
      await test.db.prepare(
        `UPDATE email_delivery
         SET state = ?
         WHERE verificationIdentifier = ?`,
      ).bind(state, `magic-link:${await sha256Base64Url(token)}`).run();

      const response = await verifyFromLanding(message.url);
      expect(response.status).toBe(302);
      expect(response.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
    },
  );

  it("only consumes a magic link in the browser that requested it", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-binding");
    clearTestMailbox();
    const requested = await sendMagicLink("person@example.com", oauthQuery);
    const requesterCookie = magicLinkCookie;
    expect(requesterCookie).toMatch(/^__Host-norm-magic-link=[A-Za-z0-9_-]{43}$/u);
    const attributes = requested.headers.getSetCookie()
      .find((value) => value.startsWith("__Host-norm-magic-link="));
    expect(attributes).toContain("HttpOnly");
    expect(attributes).toContain("Secure");
    expect(attributes).toContain("SameSite=Strict");
    expect(attributes).toContain("Path=/");
    expect(attributes).toContain("Max-Age=600");
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    const sessionCount = async () => Number((await test.db.prepare(
      "SELECT COUNT(*) AS count FROM session",
    ).first<{ count: number }>())?.count ?? 0);
    const before = await sessionCount();
    const sameOriginHeaders = {
      Origin: "https://auth.customer.example",
      "Sec-Fetch-Site": "same-origin",
    };

    // A victim opening someone else's link has no cookie or a different nonce.
    for (const cookie of ["", `__Host-norm-magic-link=${"A".repeat(43)}`]) {
      const rejected = await verifyFromLanding(message.url, fetchWorker, {
        ...sameOriginHeaders,
        Cookie: cookie,
      });
      expect(rejected.status).toBe(302);
      expect(rejected.headers.get("location")).toBe("/error?error=invalid_link");
      expect(rejected.headers.get("set-cookie")).toBeNull();
    }
    const unbound = new URL(message.url);
    unbound.searchParams.delete("binding");
    const unboundLanding = await fetchWorker(unbound);
    expect(unboundLanding.status).toBe(302);
    expect(unboundLanding.headers.get("location")).toBe("/error?error=invalid_link");
    expect(await sessionCount()).toBe(before);

    // A cross-site page cannot obtain a binding cookie for the victim's browser.
    const crossSiteSend = await fetchWorker("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: {
        Origin: "https://attacker.example",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "text/plain;x=application/json",
      },
      body: JSON.stringify({ email: "person@example.com", oauth_query: oauthQuery }),
    });
    expect(crossSiteSend.status).toBeGreaterThanOrEqual(400);
    expect(bindingCookie(crossSiteSend)).toBe("");

    // Requesting another link supersedes the earlier unconsumed link.
    await sendMagicLink("person@example.com", oauthQuery, requesterCookie);
    expect(magicLinkCookie).toBe(requesterCookie);
    const newerMessage = listTestMailbox().at(-1);
    if (!newerMessage) throw new Error("The replacement magic-link mailbox was empty");
    const superseded = await verifyFromLanding(message.url);
    expect(superseded.status).toBe(302);
    expect(superseded.headers.get("location")).toBe("/error?error=invalid_link");
    expect(superseded.headers.get("set-cookie")).toBeNull();
    const accepted = await verifyFromLanding(newerMessage.url);
    expect(accepted.status).toBe(302);
    expect(accepted.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
  });

  it("allows cross-browser magic-link verification when enforcement is disabled", async () => {
    test.env.ENFORCE_SAME_BROWSER = "false";
    try {
      const oauthQuery = await obtainSignedOauthQuery("magic-link-unbound");
      clearTestMailbox();
      const requested = await sendMagicLink("person@example.com", oauthQuery);
      expect(bindingCookie(requested)).toBe("");
      const message = listTestMailbox().at(-1);
      if (!message) throw new Error("Magic-link mailbox was empty");
      const landingUrl = new URL(message.url);
      expect(landingUrl.searchParams.has("binding")).toBe(false);

      const accepted = await verifyFromLanding(message.url, fetchWorker, {
        Origin: "https://auth.customer.example",
        "Sec-Fetch-Site": "same-origin",
      });
      expect(accepted.status).toBe(302);
      expect(accepted.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
    } finally {
      delete test.env.ENFORCE_SAME_BROWSER;
      clearTestMailbox();
    }
  });

  it("skips passkey enrollment after magic-link verification when a passkey already exists", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-existing-passkey");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");

    await seedPasskey();
    try {
      const resumed = await verifyFromLanding(message.url);
      expect(resumed.status).toBe(302);
      const location = new URL(
        resumed.headers.get("location") ?? "",
        "https://auth.customer.example",
      );
      // Signed straight through to the relying party: no enrollment page.
      expect(location.origin + location.pathname).toBe(redirectUri);
      expect(location.searchParams.get("code")).toBeTruthy();
      expect(location.searchParams.get("state")).toBe("magic-link-existing-passkey");
      expect(location.pathname).not.toBe("/sign-in/resume");
      expect(location.searchParams.has("error")).toBe(false);
      expect(resumed.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
    } finally {
      await clearPasskeys();
    }
  });

  it("still offers passkey enrollment after magic-link verification without a passkey", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-no-passkey");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    await clearPasskeys();

    const enrolled = await verifyFromLanding(message.url);
    expect(enrolled.status).toBe(302);
    const location = new URL(
      enrolled.headers.get("location") ?? "",
      "https://auth.customer.example",
    );
    expect(location.pathname).toBe("/sign-in/resume");
    expect(location.searchParams.get("oauth_query")).toBe(oauthQuery);
    expect(location.searchParams.has("code")).toBe(false);
    expect(enrolled.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
  });

  it("returns an explicit redirect for browser magic-link confirmation", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-json-confirmation");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    await clearPasskeys();

    const response = await verifyFromLanding(message.url, fetchWorker, {
      Origin: "https://auth.customer.example",
      "Sec-Fetch-Site": "same-origin",
      Accept: "application/json",
      Cookie: magicLinkCookie,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      redirect: true,
      url: `https://auth.customer.example/sign-in/resume?oauth_query=${encodeURIComponent(oauthQuery)}`,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
  });

  it("rejects a replayed magic-link confirmation before invoking Better Auth again", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-replay");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    await clearPasskeys();

    const first = await verifyFromLanding(message.url);
    expect(first.status).toBe(302);

    const replay = await verifyFromLanding(message.url);
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toBe("/error?error=invalid_link");
  });

  it("keeps passkey enrollment available when the passkey lookup fails", async () => {
    const oauthQuery = await obtainSignedOauthQuery("magic-link-passkey-lookup-fails");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");

    await seedPasskey();
    const workingDb = test.db;
    test.env.DB = failDatabaseQuery(workingDb, "SELECT 1 AS present FROM passkey");
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const fallback = await verifyFromLanding(message.url);
      expect(fallback.status).toBe(302);
      const location = new URL(
        fallback.headers.get("location") ?? "",
        "https://auth.customer.example",
      );
      // Fails closed to the enrollment page rather than skipping or erroring.
      expect(location.pathname).toBe("/sign-in/resume");
      expect(location.searchParams.has("code")).toBe(false);
      expect(fallback.headers.get("set-cookie")).toContain("__Host-norm-idp-session=");
      expect(logs.mock.calls.flat().some((line) =>
        String(line).includes('"event":"magic_link_passkey_resume"')
          && String(line).includes('"reason":"passkey_resume_failed"'),
      )).toBe(true);
    } finally {
      test.env.DB = workingDb;
      logs.mockRestore();
      await clearPasskeys();
    }
  });

  it("does not offer a separate email fallback link on the sign-in page", async () => {
    const oauthQuery = await obtainSignedOauthQuery("sign-in-no-fallback-link");
    const signIn = await fetchWorker(
      `/sign-in?oauth_query=${encodeURIComponent(oauthQuery)}`,
    );
    const html = await signIn.text();
    expect(html).toContain('id="magic-link-form"');
    expect(html).toContain('id="magic-link-submit"');
    expect(html).not.toContain('id="mail-fallback"');
    expect(html).not.toContain("secure email link instead");
  });

  it("rejects disabled-user magic-link verification with a generic redirect", async () => {
    const oauthQuery = await obtainSignedOauthQuery("disabled-magic-link");
    clearTestMailbox();
    await sendMagicLink("person@example.com", oauthQuery);
    const message = listTestMailbox().at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");

    await test.db.prepare("UPDATE user SET status = 'disabled' WHERE id = ?")
      .bind("11111111-1111-4111-8111-111111111111").run();
    try {
      const before = await test.db.prepare("SELECT COUNT(*) AS count FROM session")
        .first<{ count: number }>();
      const response = await verifyFromLanding(message.url);
      expect(response.status).toBe(302);
      const location = new URL(
        response.headers.get("location") ?? "",
        "https://auth.customer.example",
      );
      expect(location.pathname).toBe("/error");
      expect(location.searchParams.get("error")).toBe("account_unavailable");
      const after = await test.db.prepare("SELECT COUNT(*) AS count FROM session")
        .first<{ count: number }>();
      expect(Number(after?.count ?? 0)).toBe(Number(before?.count ?? 0));
    } finally {
      await test.db.prepare("UPDATE user SET status = 'active' WHERE id = ?")
        .bind("11111111-1111-4111-8111-111111111111").run();
    }
  });

  it("rejects wrong PKCE and concurrent code replay", async () => {
    const wrongPkce = await completeAuthorization("state-wrong-pkce", "nonce-wrong-pkce");
    const wrong = await exchangeAuthorizationCode(wrongPkce, "definitely-wrong-verifier");
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: "invalid_grant" });

    const raced = await completeAuthorization("state-race", "nonce-race");
    const before = await tokenCount();
    const responses = await Promise.all(
      Array.from({ length: 16 }, () => exchangeAuthorizationCode(raced)),
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 400)).toHaveLength(15);
    expect(await tokenCount()).toBeLessThanOrEqual(before + 1);
  }, 120_000);

  it("fails closed if the user is disabled before token issuance", async () => {
    const authorization = await completeAuthorization("state-disabled", "nonce-disabled");
    const preflight = await test.db.prepare(
      `SELECT json_extract(v."value", '$.userId') AS userId, u."status"
        FROM "verification" AS v
        LEFT JOIN "user" AS u ON u."id" = json_extract(v."value", '$.userId')
        WHERE v.identifier = ?
          AND json_valid(v."value")
          AND json_extract(v."value", '$.type') = 'authorization_code'`,
    ).bind(await sha256Base64Url(authorization.code)).first();
    expect(preflight).toEqual({
      userId: "11111111-1111-4111-8111-111111111111",
      status: "active",
    });
    await test.db.prepare("UPDATE user SET status = 'disabled' WHERE id = ?")
      .bind("11111111-1111-4111-8111-111111111111").run();
    try {
      await expect(authorizationCodePrincipal(test.env, authorization.code)).resolves.toMatchObject({
        userId: "11111111-1111-4111-8111-111111111111",
        status: "disabled",
      });
      const before = await tokenCount();
      const response = await exchangeAuthorizationCode(authorization);
      expect([400, 401, 403]).toContain(response.status);
      expect(await response.json()).toMatchObject({ error: "access_denied" });
      expect(await tokenCount()).toBe(before);
    } finally {
      await test.db.prepare("UPDATE user SET status = 'active' WHERE id = ?")
        .bind("11111111-1111-4111-8111-111111111111").run();
    }
  });

  it("rotates ES256 keys while the previous key remains in live JWKS", async () => {
    const auth = createAuth(test.env, resolveConfig(test.env));
    await auth.api.signJWT({
      body: {
        payload: { sub: "rotation-one", aud: "https://auth.customer.example" },
      },
    });
    const first = await test.db.prepare(
      "SELECT id, createdAt, expiresAt FROM jwks ORDER BY createdAt ASC LIMIT 1",
    ).first<{ id: string; createdAt: string; expiresAt: string }>();
    expect(first).toBeTruthy();
    const lifetime = Math.round(
      (Date.parse(first!.expiresAt) - Date.parse(first!.createdAt)) / 1000,
    );
    expect(lifetime).toBe(60 * 60 * 24 * 60);
    await test.db.prepare("UPDATE jwks SET expiresAt = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), first!.id).run();
    const signed = await auth.api.signJWT({
      body: {
        payload: { sub: "rotation-two", aud: "https://auth.customer.example" },
      },
    });
    const live = await auth.api.getJwks({});
    expect(live.keys).toHaveLength(2);
    expect(live.keys.map((key) => key.kid)).toContain(first!.id);
    const header = JSON.parse(atob(signed.token.split(".")[0]!.replace(/-/gu, "+").replace(/_/gu, "/")));
    expect(header.kid).not.toBe(first!.id);
  });

  it("keeps OAuth administration privileges disabled and localhost redirects narrow", async () => {
    const auth = createAuth(test.env, resolveConfig(test.env));
    const provider = auth.options.plugins?.find((plugin) =>
      plugin.id === "oauth-provider"
    );
    if (!provider) throw new Error("OAuth provider plugin is missing");
    const options = provider.options as {
      allowInsecureRedirectUri(url: URL): boolean;
      clientPrivileges(): Promise<boolean>;
      resourcePrivileges(): Promise<boolean>;
    };

    await expect(options.clientPrivileges()).resolves.toBe(false);
    await expect(options.resourcePrivileges()).resolves.toBe(false);
    expect(options.allowInsecureRedirectUri(
      new URL("http://localhost/oauth/callback"),
    )).toBe(true);
    expect(options.allowInsecureRedirectUri(
      new URL("http://localhost.example/oauth/callback"),
    )).toBe(false);
  });

  it("returns 503 when a required rate-limit binding fails", async () => {
    const oauthQuery = await obtainSignedOauthQuery("rate-limit-failure");
    const env = {
      ...test.env,
      MAGIC_LINK_IP_RATE_LIMIT: {
        async limit() {
          throw new Error("unavailable");
        },
      },
    };
    const response = await worker.fetch(
      new Request("https://auth.customer.example/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: {
          Origin: "https://auth.customer.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "person@example.com", oauth_query: oauthQuery }),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(503);
  });

  it("rejects an oversized magic-link body with 413", async () => {
    const response = await worker.fetch(
      new Request("https://auth.customer.example/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: {
          Origin: "https://auth.customer.example",
          "Content-Type": "application/json",
          "Content-Length": "5000",
        },
        body: "x".repeat(5000),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      test.env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
  });

  it("rejects an oversized internal body before checking its signature", async () => {
    const response = await worker.fetch(
      new Request("https://auth.customer.example/internal/v1/email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "70000",
          "X-Norm-Internal-Timestamp": String(Date.now()),
          "X-Norm-Internal-Signature": "invalid",
        },
        body: "x".repeat(70_000),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      test.env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(413);
  });

  it("bounds Better Auth passkey request bodies before forwarding", async () => {
    const response = await worker.fetch(
      new Request(
        "https://auth.customer.example/api/auth/passkey/verify-registration",
        {
          method: "POST",
          headers: {
            Origin: "https://auth.customer.example",
            "Content-Type": "application/json",
            "Content-Length": "20000",
          },
          body: "x".repeat(20_000),
        },
      ) as Parameters<NonNullable<typeof worker.fetch>>[0],
      test.env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(413);
  });

  it("applies the client rate limit before accepting a client secret", async () => {
    let clientLimitCalls = 0;
    const env = {
      ...test.env,
      TOKEN_CLIENT_RATE_LIMIT: {
        async limit() {
          clientLimitCalls += 1;
          return { success: false };
        },
      },
    };
    const response = await worker.fetch(
      new Request("https://auth.customer.example/api/auth/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          client_secret: "wrong-secret",
          code: "unknown-code",
          redirect_uri: redirectUri,
          code_verifier: "verifier",
        }),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      env,
      {} as ExecutionContext,
    );
    expect(clientLimitCalls).toBe(1);
    expect(response.status).toBe(429);
  });

  it("maps malformed Basic client authentication to invalid_request", async () => {
    const response = await fetchWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: "Basic not-base64",
      },
      body: "grant_type=authorization_code&code=x",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
  });

  it("does not expose passkey rename/delete management routes", async () => {
    expect((await fetchWorker("/api/auth/passkey/delete-passkey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })).status).toBe(404);
    expect((await fetchWorker("/api/auth/passkey/update-passkey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })).status).toBe(404);
  });

  it("seeds local test identities only through the guarded development endpoint", async () => {
    const body = {
      email: "fresh@example.com",
      name: "Fresh Person",
      clientId: "fresh-client",
      clientSecret: "fresh-client-secret-at-least-32-chars",
      redirectUri: "http://127.0.0.1:9394/callback",
    };
    const response = await worker.fetch(
      new Request("https://auth.customer.example/__test/seed", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${test.env.TEST_AUTH_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      test.env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(200);
    const user = await test.db.prepare(
      "SELECT id, status FROM user WHERE email = ?",
    ).bind(body.email).first<{ id: string; status: string }>();
    expect(user?.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(user?.status).toBe("active");
    const client = await test.db.prepare(
      "SELECT clientSecret, redirectUris FROM oauthClient WHERE clientId = ?",
    ).bind(body.clientId).first<{ clientSecret: string; redirectUris: string }>();
    expect(client?.clientSecret).toBe(await sha256Base64Url(body.clientSecret));
    expect(client?.redirectUris).toBe(JSON.stringify([body.redirectUri]));

    const productionResponse = await worker.fetch(
      new Request("https://auth.customer.example/__test/seed", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${test.env.TEST_AUTH_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      {
        ...test.env,
        ENVIRONMENT: "production",
        MAIL_PROVIDER: "sendgrid",
        SENDGRID_API_KEY: "test-key",
        IDP_OIDC_CLIENT_ID: "production-client",
        IDP_REDIRECT_URI: "https://rp.example/callback",
      },
      {} as ExecutionContext,
    );
    expect(productionResponse.status).toBe(404);
  });

  it("refuses to move an email or externalId between internal identities", async () => {
    const directoryUser = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-admin@example.com",
      name: "Directory Admin",
      externalId: "entra-directory-admin",
      active: true,
    });
    expect(directoryUser.status).toBe(200);
    const directoryIdentity = await directoryUser.json() as { id: string };
    const otherUser = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-delegate@example.com",
      name: "Directory Delegate",
      active: true,
    });
    expect(otherUser.status).toBe(200);
    const otherIdentity = await otherUser.json() as { id: string };

    const rebindExternalId = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-delegate@example.com",
      name: "Directory Delegate",
      externalId: "entra-directory-admin",
      active: true,
    });
    expect(rebindExternalId.status).toBe(409);
    const replaceExternalId = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-admin@example.com",
      name: "Directory Admin",
      externalId: "entra-someone-else",
      active: true,
    });
    expect(replaceExternalId.status).toBe(409);

    const withoutExternalId = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-admin@example.com",
      name: "Directory Admin Renamed",
      active: true,
    });
    expect(withoutExternalId.status).toBe(200);
    expect(await withoutExternalId.json()).toMatchObject({
      id: directoryIdentity.id,
      externalId: "entra-directory-admin",
    });
    const rows = await test.db.prepare(
      "SELECT id, email, externalId FROM user WHERE id IN (?, ?) ORDER BY email",
    ).bind(directoryIdentity.id, otherIdentity.id).all<{
      id: string;
      email: string;
      externalId: string | null;
    }>();
    expect(rows.results).toEqual([
      {
        id: directoryIdentity.id,
        email: "directory-admin@example.com",
        externalId: "entra-directory-admin",
      },
      {
        id: otherIdentity.id,
        email: "directory-delegate@example.com",
        externalId: null,
      },
    ]);

    const takeover = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-delegate@example.com",
      name: "Taken Over",
      active: false,
      createOnly: true,
    });
    expect(takeover.status).toBe(409);
    expect(await test.db.prepare(
      "SELECT name, status FROM user WHERE id = ?",
    ).bind(otherIdentity.id).first()).toEqual({
      name: "Directory Delegate",
      status: "active",
    });
    const created = await internalRequest("POST", "/internal/v1/identities", {
      email: "directory-new@example.com",
      name: "Directory New",
      active: true,
      createOnly: true,
    });
    expect(created.status).toBe(200);
  });

  it("erases an identity through a signed internal request only", async () => {
    const created = await internalRequest("POST", "/internal/v1/identities", {
      email: "erase-target@example.com",
      name: "Erase Target",
      active: true,
      createOnly: true,
    });
    expect(created.status).toBe(200);
    const { id: erasedId } = await created.json() as { id: string };
    await test.db.prepare(
      `INSERT INTO oauthAccessToken (id, token, clientId, userId, scopes, expiresAt, createdAt)
        VALUES ('erase-access', 'erase-access-token', ?, ?, '[]', '2030-01-01', '2026-01-01')`,
    ).bind(clientId, erasedId).run();
    const path = `/internal/v1/identities/${erasedId}`;

    const unsigned = await fetchWorker(path, { method: "DELETE" });
    expect(unsigned.status).toBe(401);
    expect(await test.db.prepare("SELECT id FROM user WHERE id = ?").bind(erasedId).first())
      .not.toBeNull();

    const erased = await internalRequest("DELETE", path);
    expect(erased.status).toBe(204);
    expect(await test.db.prepare("SELECT id FROM user WHERE id = ?").bind(erasedId).first())
      .toBeNull();
    expect(await test.db.prepare(
      "SELECT id FROM oauthAccessToken WHERE userId = ?",
    ).bind(erasedId).first()).toBeNull();
    expect(await test.db.prepare("SELECT id FROM identity_tombstone WHERE id = ?").bind(erasedId).first())
      .toEqual({ id: erasedId });
    expect(await test.db.prepare(
      "SELECT action FROM operator_action WHERE userId = ?",
    ).bind(erasedId).first()).toEqual({ action: "user-erase" });

    const repeated = await internalRequest("DELETE", path);
    expect(repeated.status).toBe(404);
    expect(await repeated.json()).toEqual({ error: "identity_not_found" });
    const eraseAudits = await test.db.prepare(
      "SELECT action FROM operator_action WHERE userId = ?",
    ).bind(erasedId).all<{ action: string }>();
    expect(eraseAudits.results.map(({ action }) => action)).toEqual(["user-erase"]);  });

  it("keeps an identity when its erase audit cannot be recorded", async () => {
    const created = await internalRequest("POST", "/internal/v1/identities", {
      email: "erase-guarded@example.com",
      name: "Erase Guarded",
      active: true,
      createOnly: true,
    });
    expect(created.status).toBe(200);
    const { id: guardedId } = await created.json() as { id: string };
    await test.db.prepare(
      `CREATE TRIGGER reject_erase_audit BEFORE INSERT ON operator_action
        WHEN NEW.action = 'user-erase'
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`,
    ).run();

    const guarded = await internalRequest("DELETE", `/internal/v1/identities/${guardedId}`);
    expect(guarded.status).toBe(503);
    expect(await test.db.prepare("SELECT id FROM user WHERE id = ?").bind(guardedId).first())
      .toEqual({ id: guardedId });
    expect(await test.db.prepare("SELECT id FROM identity_tombstone WHERE id = ?").bind(guardedId).first())
      .toBeNull();
  });

  it("accepts typed administrative email through the signed internal route", async () => {
    const queued: unknown[] = [];
    const originalQueue = test.env.EMAIL_QUEUE;
    test.env.EMAIL_QUEUE = {
      async send(message: unknown) {
        queued.push(message);
      },
    };
    try {
      const id = crypto.randomUUID();
      const response = await internalRequest("POST", "/internal/v1/email", {
        id,
        clientId,
        dedupeKey: `application-pending:${id}`,
        kind: "membership_application_pending",
        payload: {
          applicationId: crypto.randomUUID(),
          applicantName: "Applicant One",
          applicantEmail: "applicant@example.com",
          submittedAt: "2026-12-10T00:00:00.000Z",
          recipients: ["admin@example.com"],
        },
      });
      expect(response.status).toBe(202);
      expect(queued).toHaveLength(1);
      await expect(test.db.prepare(
        `SELECT kind, state
         FROM email_delivery
         WHERE kind = ?
         ORDER BY createdAt DESC
         LIMIT 1`,
      ).bind("membership_application_pending").first()).resolves.toEqual({
        kind: "membership_application_pending",
        state: "pending",
      });
    } finally {
      test.env.EMAIL_QUEUE = originalQueue;
    }
  });

  it("validates signed login context before consuming an email rate-limit bucket", async () => {
    const env = {
      ...test.env,
      MAGIC_LINK_IP_RATE_LIMIT: {
        async limit() {
          throw new Error("must not be called");
        },
      },
      MAGIC_LINK_EMAIL_RATE_LIMIT: {
        async limit() {
          throw new Error("must not be called");
        },
      },
    };
    const response = await worker.fetch(
      new Request("https://auth.customer.example/api/auth/sign-in/magic-link", {
        method: "POST",
        headers: {
          Origin: "https://auth.customer.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "person@example.com", oauth_query: "invalid" }),
      }) as Parameters<NonNullable<typeof worker.fetch>>[0],
      env,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(400);
  });

  async function completeAuthorization(state: string, nonce: string, offline = false): Promise<AuthorizationArtifacts> {
    const { oauthQuery } = await authorizeRequest(state, nonce, offline);
    await sendMagicLink("person@example.com", oauthQuery);
    const mailbox = listTestMailbox();
    const message = mailbox.at(-1);
    if (!message) throw new Error("Magic-link mailbox was empty");
    const verify = await verifyFromLanding(message.url);
    expect(verify.status).toBe(302);
    const cookieHeader = verify.headers.get("set-cookie");
    if (!cookieHeader) throw new Error("Magic link did not create a session");
    expect(cookieHeader).toContain("__Host-norm-idp-session=");
    expect(cookieHeader).not.toContain("__Secure-__Host-norm-idp-session=");
    const cookie = cookieHeader.split(";", 1)[0];
    const signedValue = cookie.slice(cookie.indexOf("=") + 1);
    const rawSessionToken = signedValue.split(".", 1)[0];
    const storedSession = await test.db.prepare(
      "SELECT token FROM session WHERE userId = ? ORDER BY createdAt DESC LIMIT 1",
    ).bind("11111111-1111-4111-8111-111111111111").first<{ token: string }>();
    expect(storedSession?.token).toBe(await sha256Base64Url(rawSessionToken));
    expect(storedSession?.token).not.toBe(rawSessionToken);
    const redirect = await continueFlow(cookie, oauthQuery);
    return { oauthQuery, cookie, code: redirect.code, verifier: redirect.verifier, nonce };
  }

  async function exchangeAuthorizationCode(
    authorization: AuthorizationArtifacts,
    verifier = authorization.verifier,
  ): Promise<Response> {
    return fetchWorker("/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        DPoP: await dpopProof("POST", "/api/auth/oauth2/token"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code: authorization.code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
  }

  function postForm(path: string, form: Record<string, string>, proof?: string): Promise<Response> {
    return fetchWorker(path, {
      method: "POST",
      headers: proof ? { DPoP: proof } : undefined,
      body: new URLSearchParams(form),
    });
  }

  async function offlineGrant(state: string) {
    const grant = await completeAuthorization(state, `${state}-nonce`, true);
    const result = await postForm(tokenPath, {
      grant_type: "authorization_code", client_id: browserClientId, redirect_uri: redirectUri,
      code: grant.code, code_verifier: grant.verifier,
    }, await dpopProof("POST", tokenPath));
    expect(result.status).toBe(200);
    const { refresh_token: refreshToken, id_token: idToken, access_token: accessToken } = await result.json() as {
      refresh_token: string; id_token: string; access_token: string;
    };
    expect(typeof refreshToken).toBe("string");
    expect(typeof idToken).toBe("string");
    expect(typeof accessToken).toBe("string");
    return { cookie: grant.cookie, refreshToken, idToken, accessToken };
  }

  async function refresh(token: string, proof?: string): Promise<Response> {
    return postForm(tokenPath, { grant_type: "refresh_token", client_id: browserClientId, refresh_token: token },
      proof ?? await dpopProof("POST", tokenPath));
  }

  async function expectGrantError(response: Response, error: string) {
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error });
  }

  async function hasSession(cookie: string): Promise<boolean> {
    const response = await fetchWorker("/api/auth/get-session", { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    return await response.json() !== null;
  }

  async function tokenCount(): Promise<number> {
    const row = await test.db.prepare("SELECT COUNT(*) AS count FROM oauthAccessToken")
      .first<{ count: number }>();
    return Number(row?.count ?? 0);
  }

  async function resumeExistingSession(cookie: string, state: string, nonce: string) {
    const verifier = "fixed-pkce-verifier-fixed-pkce-verifier";
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid profile email",
      resource: memberApiOrigin,
      dpop_jkt: dpopJkt,
      state,
      nonce,
      code_challenge: await sha256Base64Url(verifier),
      code_challenge_method: "S256",
    });
    const response = await fetchWorker(`/api/auth/oauth2/authorize?${query.toString()}`, {
      headers: { Cookie: cookie },
    });
    const location = response.headers.get("location");
    if (!location) throw new Error("Existing session did not resume authorization");
    const code = new URL(location).searchParams.get("code");
    if (!code) throw new Error("Existing session did not issue an authorization code");
    return { code, verifier };
  }

  async function continueFlow(cookie: string, oauthQuery: string) {
    const response = await fetchWorker("/api/auth/oauth2/continue", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: "https://auth.customer.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ oauth_query: oauthQuery }),
    });
    if (response.status >= 300) throw new Error(
      `Continue failed with ${response.status}: ${await response.text()}`,
    );
    const body = await response.json() as { url?: string };
    if (!body.url) throw new Error("Continue did not return a redirect URL");
    const redirect = new URL(body.url);
    const code = redirect.searchParams.get("code");
    if (!code) throw new Error("Continue did not issue an authorization code");
    return {
      url: redirect,
      code,
      verifier: "fixed-pkce-verifier-fixed-pkce-verifier",
    };
  }

  async function obtainSignedOauthQuery(state: string, nonce = `${state}-nonce`): Promise<string> {
    const { oauthQuery } = await authorizeRequest(state, nonce);
    return oauthQuery;
  }

  async function authorizeRequest(
    state: string,
    nonce: string,
    offline = false,
  ): Promise<{ oauthQuery: string; verifier: string }> {
    const verifier = "fixed-pkce-verifier-fixed-pkce-verifier";
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: offline ? browserClientId : clientId,
      redirect_uri: redirectUri,
      scope: offline ? "openid profile email offline_access" : "openid profile email",
      resource: memberApiOrigin,
      dpop_jkt: dpopJkt,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const response = await fetchWorker(`/api/auth/oauth2/authorize?${query.toString()}`);
    const location = response.headers.get("location");
    if (!location) throw new Error("Authorize did not redirect");
    const parsed = new URL(location, "https://auth.customer.example");
    const oauthQuery = parsed.searchParams.get("oauth_query");
    if (!oauthQuery) throw new Error(`Authorize did not provide a signed OAuth query: ${location}`);
    return { oauthQuery, verifier };
  }

  async function sendMagicLink(
    email: string,
    oauthQuery: string,
    cookie?: string,
  ): Promise<Response> {
    await test.db.prepare("DELETE FROM magic_link_email_cooldown").run();
    await test.db.prepare("DELETE FROM magic_link_email_send").run();
    const response = await fetchWorker("/api/auth/sign-in/magic-link", {
      method: "POST",
      headers: {
        Origin: "https://auth.customer.example",
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({ email, oauth_query: oauthQuery }),
    });
    magicLinkCookie = bindingCookie(response);
    return response;
  }

  function bindingCookie(response: Response): string {
    const header = response.headers.getSetCookie()
      .find((value) => value.startsWith("__Host-norm-magic-link="));
    return header?.split(";", 1)[0] ?? "";
  }

  async function seedPasskey(): Promise<void> {
    await clearPasskeys();
    await test.db.prepare(
      `INSERT INTO passkey
        (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt, aaguid)
       VALUES (?, 'Primary passkey', ?, ?, ?, 0, 'singleDevice', 0, 'internal', ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      "cHVibGljLWtleQ",
      "11111111-1111-4111-8111-111111111111",
      "credential-for-enrollment-skip-test",
      new Date().toISOString(),
      "00000000-0000-0000-0000-000000000000",
    ).run();
  }

  async function clearPasskeys(): Promise<void> {
    await test.db.prepare(
      "DELETE FROM passkey WHERE userId = ?",
    ).bind("11111111-1111-4111-8111-111111111111").run();
  }

  async function beginAuthorization(state: string, requestedRedirect: string): Promise<string> {
    const verifier = "fixed-pkce-verifier-fixed-pkce-verifier";
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: requestedRedirect,
      scope: "openid profile email",
      resource: memberApiOrigin,
      dpop_jkt: dpopJkt,
      state,
      nonce: `${state}-nonce`,
      code_challenge: await sha256Base64Url(verifier),
      code_challenge_method: "S256",
    });
    const response = await fetchWorker(`/api/auth/oauth2/authorize?${query.toString()}`);
    return response.headers.get("location") ?? "/error";
  }

  async function assertIdTokenClaims(idToken: string, nonce: string): Promise<void> {
    const jwks = await (await fetchWorker("/api/auth/jwks")).json() as Parameters<typeof createLocalJWKSet>[0];
    const verification = await jwtVerify(idToken, createLocalJWKSet(jwks), {
      issuer: "https://auth.customer.example",
      audience: clientId,
    });
    expect(verification.payload.sub).toBe("11111111-1111-4111-8111-111111111111");
    expect(verification.payload.nonce).toBe(nonce);
    expect(verification.payload.name).toBe("Test Person");
    expect(verification.payload.email).toBe("person@example.com");
    expect(verification.payload.email_verified).toBe(true);
    expect(verification.protectedHeader.alg).toBe("ES256");
    expect(verification.protectedHeader.kid).toBeTruthy();
  }

  async function assertAccessTokenClaims(accessToken: string): Promise<void> {
    const jwks = (await (
      await fetchWorker("/api/auth/jwks")
    ).json()) as Parameters<typeof createLocalJWKSet>[0];
    const verification = await jwtVerify(
      accessToken,
      createLocalJWKSet(jwks),
      {
        issuer: "https://auth.customer.example",
        audience: memberApiOrigin,
        typ: "at+jwt",
      },
    );
    expect(verification.payload).toMatchObject({
      membership_id: "member-1",
      membership_status: "active",
      membership_version: 1,
      roles: ["member"],
    });
    expect(verification.payload.roles).not.toBeUndefined();
  }

  async function dpopProof(
    method: string,
    path: string,
    accessToken?: string,
    key?: CryptoKeyPair,
  ): Promise<string> {
    const payload: Record<string, string | number> = {
      htm: method.toUpperCase(),
      htu: new URL(path, "https://auth.customer.example").href,
      jti: crypto.randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    };
    if (accessToken) payload.ath = await deriveDpopAth(accessToken);
    return new SignJWT(payload)
      .setProtectedHeader({
        alg: "ES256",
        typ: "dpop+jwt",
        jwk: key ? await exportJWK(key.publicKey) : dpopPublicJwk,
      })
      .setIssuedAt()
      .sign(key?.privateKey ?? dpopPrivateKey);
  }

  async function fetchWorker(path: string | URL, init?: RequestInit): Promise<Response> {
    const input = path instanceof URL
      ? path
      : new URL(path, "https://auth.customer.example");
    const request = new Request(input, init) as Request;
    const response = await worker.fetch(
      request as Parameters<NonNullable<typeof worker.fetch>>[0],
      test.env,
      {} as ExecutionContext,
    );
    return response;
  }

  async function internalRequest(
    method: "POST" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const text = body ? JSON.stringify(body) : "";
    const issuedAt = String(Date.now());
    const signature = await signInternalRequest(
      method,
      path,
      issuedAt,
      await internalRequestDigest(text),
      test.env.INTERNAL_IDENTITY_SECRET!,
    );
    return fetchWorker(path, {
      method,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        "X-Norm-Internal-Timestamp": issuedAt,
        "X-Norm-Internal-Signature": signature,
      },
      ...(text ? { body: text } : {}),
    });
  }

  async function verifyFromLanding(
    url: string,
    fetcher: (path: string | URL, init?: RequestInit) => Promise<Response> = fetchWorker,
    headers: Record<string, string> = {
      Origin: "https://auth.customer.example",
      "Sec-Fetch-Site": "same-origin",
      Cookie: magicLinkCookie,
    },
  ): Promise<Response> {
    const landingUrl = new URL(url);
    const landing = await fetcher(landingUrl);
    const html = await landing.text();
    const token = new URLSearchParams(landingUrl.hash.slice(1)).get("token");
    const callbackUrl = html.match(/name="callbackURL" value="([^"]+)"/u)?.[1];
    const errorCallbackUrl = html.match(/name="errorCallbackURL" value="([^"]+)"/u)?.[1];
    const binding = html.match(/name="binding" value="([^"]+)"/u)?.[1];
    if (!token || !callbackUrl || !errorCallbackUrl) {
      throw new Error("Magic-link confirmation page is incomplete");
    }
    const body = new URLSearchParams({
      token,
      callbackURL: decodeHtmlAttribute(callbackUrl),
      errorCallbackURL: decodeHtmlAttribute(errorCallbackUrl),
    });
    if (binding) body.set("binding", decodeHtmlAttribute(binding));
    return fetcher("/api/auth/magic-link/verify", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  }

  function decodeHtmlAttribute(value: string): string {
    return value
      .replaceAll("&quot;", "\"")
      .replaceAll("&#39;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  }
});

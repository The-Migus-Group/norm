import type { AccessTokenProvider } from "./api-client.js";
import { DpopKeyManager, type DpopKeyProvider } from "./dpop.js";
import type { MembershipAccessTokenClaims } from "./membership.js";

export interface OidcTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

interface OidcMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  revocation_endpoint?: string;
  end_session_endpoint?: string;
}

interface StoredAuthorization {
  state: string;
  verifier: string;
  returnTo: string;
  nonce: string;
  createdAt: number;
}

interface StoredTokens {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  idToken?: string;
  startedAt: number;
  lastActivityAt: number;
}

interface PendingLogout {
  idToken?: string;
  state: string;
  createdAt: number;
}

interface JsonWebKey {
  alg?: string;
  kid?: string;
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  use?: string;
}

export interface OidcSessionPolicy {
  accessTokenSeconds: number;
  refreshTokenSeconds: number;
  browserIdleSeconds: number;
  browserMaxSeconds: number;
}

export interface OidcBrowserClientOptions {
  issuer: string;
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[];
  fetchImpl?: typeof fetch;
  storage?: Storage;
  persistentStorage?: Storage;
  sessionPolicy?: OidcSessionPolicy;
  postLogoutRedirectUri?: string;
  resource?: string;
  dpopKeyProvider?: DpopKeyProvider;
}

export interface OidcSignInOptions {
  mode?: "redirect" | "popup";
  popupName?: string;
  /** Labels the authorization as a membership application so IdP-hosted pages
   * and emails use application copy instead of plain sign-in copy. */
  intent?: "signin" | "membership";
}

export interface PopupCallbackRelayMessage {
  type: "norm_popup_callback";
  code?: string;
  state?: string;
  error?: string;
}

export interface PopupCallbackEnvironment {
  location: { href: string; origin: string };
  close(): void;
  opener: {
    postMessage(message: PopupCallbackRelayMessage, targetOrigin: string): void;
  } | null;
}

export interface PopupCallbackOptions {
  /** Window-like environment override; defaults to the ambient `window`. */
  environment?: PopupCallbackEnvironment;
}

/**
 * Mounted by application code on the registered callback route when sign-in
 * uses popup mode. The relay runs inside the popup: it forwards only the
 * public authorization-response fields to the opener (no token material) and
 * closes the popup. The opener performs the code exchange and holds all
 * credentials.
 */
export function createPopupCallbackRelay(
  options: PopupCallbackOptions = {},
): PopupCallbackRelayMessage {
  const win = (options.environment ??
    globalThis.window) as PopupCallbackEnvironment;
  if (!win?.opener) {
    throw new TypeError("The popup callback relay requires an opener window");
  }
  const callback = new URL(win.location.href);
  if (callback.origin !== win.location.origin) {
    throw new TypeError("The popup callback location origin is inconsistent");
  }
  const message: PopupCallbackRelayMessage = {
    type: "norm_popup_callback",
    ...(callback.searchParams.get("code")
      ? { code: callback.searchParams.get("code")! }
      : {}),
    ...(callback.searchParams.get("state")
      ? { state: callback.searchParams.get("state")! }
      : {}),
    ...(callback.searchParams.get("error")
      ? { error: callback.searchParams.get("error")! }
      : {}),
  };
  win.opener.postMessage(message, win.location.origin);
  win.close();
  return message;
}

export class OidcBrowserClient {
  private readonly issuer: URL;
  private readonly clientId: string;
  private readonly redirectUri: URL;
  private readonly scopes: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly storage: Storage;
  private readonly persistentStorage: Storage | undefined;
  private readonly postLogoutRedirectUri: string;
  private readonly resource: string;
  private readonly dpop: DpopKeyProvider;
  private sessionPolicy: OidcSessionPolicy;
  private metadataPromise?: Promise<OidcMetadata>;
  private jwksPromise?: Promise<JsonWebKey[]>;
  private refreshPromise?: Promise<string | null> | undefined;
  private popupWindow?: Window | undefined;

  constructor(options: OidcBrowserClientOptions) {
    this.issuer = requireOrigin(options.issuer, "issuer");
    this.redirectUri = requireHttpsUrl(options.redirectUri, "redirect URI");
    this.clientId = options.clientId;
    this.resource = requireOrigin(
      options.resource ?? options.issuer,
      "resource",
    ).origin;
    this.dpop = options.dpopKeyProvider ?? new DpopKeyManager(this.clientId);
    this.scopes =
      options.scopes ?? ["openid", "profile", "email", "offline_access"];
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.sessionPolicy = options.sessionPolicy ?? {
      accessTokenSeconds: 900,
      refreshTokenSeconds: 2_592_000,
      browserIdleSeconds: 43_200,
      browserMaxSeconds: 604_800,
    };
    if (typeof window === "undefined" && !options.storage) {
      throw new TypeError(
        "An OIDC storage implementation is required outside a browser",
      );
    }
    this.storage = options.storage ?? window.sessionStorage;
    this.persistentStorage =
      options.persistentStorage ??
      (options.storage ? undefined : getPersistentStorage());
    // Default to the bare origin: the provider's end-session allowlist is an
    // exact-match list, so the default must emit the canonical spelling the
    // seed tooling registers rather than the root-path form.
    this.postLogoutRedirectUri =
      options.postLogoutRedirectUri === undefined
        ? this.redirectUri.origin
        : requireSameOriginUrl(
            options.postLogoutRedirectUri,
            this.redirectUri.origin,
            "post-logout redirect URI",
          ).href;
    if (this.scopes.length === 0 || !this.scopes.includes("openid")) {
      throw new TypeError("OIDC scopes must include openid");
    }
  }

  async signIn(returnTo = "/", options: OidcSignInOptions = {}): Promise<void> {
    const verifier = randomUrlSafe(64);
    const state = randomUrlSafe(24);
    const authorization = this.storageKey("authorization");
    const nonce = randomUrlSafe(24);
    const stored: StoredAuthorization = {
      state,
      verifier,
      returnTo: safeReturnPath(returnTo, this.redirectUri.origin),
      nonce,
      createdAt: Date.now(),
    };
    const stateKey = `${authorization}:${state}`;
    this.cleanupAuthorizationRecords();
    this.storage.setItem(stateKey, JSON.stringify(stored));
    try {
      this.persistentStorage?.setItem(
        stateKey,
        JSON.stringify(stored),
      );
    } catch {
      // sessionStorage remains the primary and sufficient fallback.
    }
    const metadata = await this.metadata();
    const url = new URL(metadata.authorization_endpoint);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      redirect_uri: this.redirectUri.href,
      scope: this.scopes.join(" "),
      state,
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256",
      nonce,
      resource: this.resource,
      dpop_jkt: await this.dpop.thumbprint(),
      ...(options.intent ? { intent: options.intent } : {}),
    }).toString();
    if ((options.mode ?? "redirect") === "popup") {
      if (this.popupWindow) {
        throw new Error("A popup sign-in is already in progress");
      }
      const popup = openSigninPopup(
        url.href,
        options.popupName ?? "norm-signin",
      );
      this.popupWindow = popup;
      return this.awaitPopupCallback(popup, state);
    }
    window.location.assign(url.href);
  }

  private async awaitPopupCallback(
    popup: Window,
    pendingState: string,
  ): Promise<void> {
    try {
      const message = await firstPopupMessage(
        popup,
        this.redirectUri.origin,
      );
      popup.close();
      if (message.state !== pendingState) {
        throw new Error("The OIDC callback state does not match");
      }
      const callbackUrl = new URL(this.redirectUri.href);
      callbackUrl.search = new URLSearchParams({
        state: message.state!,
        ...(message.code ? { code: message.code } : {}),
        ...(message.error ? { error: message.error } : {}),
      }).toString();
      await this.handleCallback(callbackUrl.href);
    } finally {
      popup.close();
      if (this.popupWindow === popup) this.popupWindow = undefined;
    }
  }

  async handleCallback(url = window.location.href): Promise<string> {
    const callback = new URL(url);
    if (
      callback.origin !== this.redirectUri.origin ||
      callback.pathname !== this.redirectUri.pathname
    ) {
      throw new Error(
        "The OIDC callback URL does not match the configured redirect URI",
      );
    }
    const error = callback.searchParams.get("error");
    const code = callback.searchParams.get("code");
    const state = callback.searchParams.get("state");
    if (!state)
      throw new Error("The OIDC callback is missing state");
    const stored = this.readAuthorization(state);
    this.removeAuthorization(state);
    if (stored.state !== state)
      throw new Error("The OIDC callback state does not match");
    if (Date.now() - stored.createdAt > 10 * 60_000)
      throw new Error("The OIDC authorization attempt has expired");
    if (error) throw new Error(`OIDC authorization failed: ${error}`);
    if (!code)
      throw new Error("The OIDC callback is missing code or state");

    const metadata = await this.metadata();
    const response = await this.fetchImpl(metadata.token_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        DPoP: await this.dpop.proof({
          method: "POST",
          url: metadata.token_endpoint,
        }),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: this.clientId,
        resource: this.resource,
        code,
        redirect_uri: this.redirectUri.href,
        code_verifier: stored.verifier,
      }),
    });
    if (!response.ok) throw new Error("The OIDC code exchange failed");
    const tokenResponse = await response.json() as OidcTokenResponse;
    validateTokenResponse(tokenResponse);
    if (!tokenResponse.id_token) {
      throw new Error("The OIDC token response is missing an ID token");
    }
    await this.validateIdToken(
      tokenResponse.id_token,
      stored.nonce,
      tokenResponse.access_token,
    );
    this.saveTokens(tokenResponse);
    return stored.returnTo;
  }

  getAccessToken: AccessTokenProvider = async (options = {}) => {
    const tokens = this.readTokens();
    if (!tokens) return null;
    const now = Date.now();
    if (
      now > tokens.startedAt + this.sessionPolicy.browserMaxSeconds * 1000 ||
      now > tokens.lastActivityAt + this.sessionPolicy.browserIdleSeconds * 1000
    ) {
      this.clearTokens();
      return null;
    }
    if (options.forceRefresh) {
      if (!tokens.refreshToken) {
        this.clearTokens();
        return null;
      }
      return this.refresh();
    }
    if (tokens.expiresAt > now + 30_000) {
      const active = {
        ...tokens,
        lastActivityAt: now,
      };

      this.storage.setItem(
        this.storageKey("tokens"),
        JSON.stringify(active),
      );
      return tokens.accessToken;
    }
    if (!tokens.refreshToken) {
      this.clearTokens();
      return null;
    }
    return this.refresh();
  };

  getMembershipClaims(): MembershipAccessTokenClaims | null {
    const token = this.readTokens()?.accessToken;
    if (!token) return null;
    const payload = token.split(".")[1];
    if (!payload) return null;
    try {
      const parsed = JSON.parse(
        new TextDecoder().decode(decodeBase64Url(payload)),
      ) as Partial<MembershipAccessTokenClaims>;
      if (
        typeof parsed.sub !== "string" ||
        (parsed.membership_id !== null &&
          typeof parsed.membership_id !== "string") ||
        ![
          "none",
          "pending",
          "active",
          "expired",
          "disabled",
        ].includes(String(parsed.membership_status)) ||
        typeof parsed.membership_version !== "number" ||
        typeof parsed.sid !== "string" ||
        typeof parsed.exp !== "number" ||
        !Array.isArray(parsed.roles) ||
        !parsed.roles.every((role) => typeof role === "string")
      ) {
        return null;
      }
      return parsed as MembershipAccessTokenClaims;
    } catch {
      return null;
    }
  }

  async createDpopProof(
    method: string,
    url: string,
    accessToken: string,
  ): Promise<string> {
    return this.dpop.proof({ method, url, accessToken });
  }

  async getDpopThumbprint(): Promise<string> {
    return this.dpop.thumbprint();
  }

  async signOut(): Promise<void> {
    const pendingLogout = this.readPendingLogout();
    const tokens = this.readTokens();
    const logoutState = pendingLogout?.state ?? randomUrlSafe(24);
    const metadata = await this.metadata();
    if (!metadata.end_session_endpoint) {
      throw new Error("The OIDC end-session endpoint is unavailable");
    }
    const logout = await this.prepareLogout(
      metadata,
      tokens,
      pendingLogout,
      logoutState,
    );
    this.clearTokens();
    if (typeof window !== "undefined") {
      const url = new URL(metadata.end_session_endpoint);
      url.search = new URLSearchParams({
        client_id: this.clientId,
        post_logout_redirect_uri: this.postLogoutRedirectUri,
        state: logoutState,
        ...(logout?.idToken
          ? { id_token_hint: logout.idToken }
          : {}),
      }).toString();
      window.location.assign(url.href);
    }
  }

  clear(): void {
    this.clearTokens();
    this.storage.removeItem(this.storageKey("logout-pending"));
  }

  completeLogout(url = window.location.href): boolean {
    const pending = this.readPendingLogout();
    if (!pending) return false;
    const state = new URL(url).searchParams.get("state");
    if (state !== pending.state) return false;
    this.clear();
    return true;
  }

  setSessionPolicy(policy: OidcSessionPolicy): void {
    if (
      policy.accessTokenSeconds < 60 ||
      policy.refreshTokenSeconds < 300 ||
      policy.browserIdleSeconds < 60 ||
      policy.browserMaxSeconds < 300 ||
      policy.browserIdleSeconds > policy.browserMaxSeconds ||
      policy.accessTokenSeconds > policy.browserIdleSeconds ||
      policy.browserMaxSeconds > policy.refreshTokenSeconds
    ) {
      throw new TypeError("Session policy values are outside the allowed ranges");
    }
    this.sessionPolicy = policy;
  }

  private async refresh(): Promise<string | null> {
    this.refreshPromise ??= this.refreshOnce().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  private async refreshOnce(): Promise<string | null> {
    const tokens = this.readTokens();
    if (!tokens?.refreshToken) return null;
    const metadata = await this.metadata();
    const response = await this.fetchImpl(metadata.token_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        DPoP: await this.dpop.proof({
          method: "POST",
          url: metadata.token_endpoint,
        }),
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.clientId,
        refresh_token: tokens.refreshToken,
        resource: this.resource,
      }),
    });
    if (!response.ok) {
      this.clearTokens();
      return null;
    }
    const next = (await response.json()) as OidcTokenResponse;
    validateTokenResponse(next);
    if (next.id_token) {
      await this.validateIdToken(
        next.id_token,
        undefined,
        next.access_token,
      );
    }
    this.saveTokens(next);
    return next.access_token;
  }

  private async metadata(): Promise<OidcMetadata> {
    const pending = this.metadataPromise ?? this.fetchMetadata();
    this.metadataPromise = pending;
    try {
      return await pending;
    } catch (error) {
      if (this.metadataPromise === pending) this.metadataPromise = undefined;
      throw error;
    }
  }

  private async prepareLogout(
    metadata: OidcMetadata,
    tokens: StoredTokens | null,
    pending: PendingLogout | null,
    state: string,
  ): Promise<PendingLogout | null> {
    if (pending) return pending;
    if (tokens?.refreshToken && !metadata.revocation_endpoint) {
      throw new Error(
        "The OIDC token-revocation endpoint is unavailable",
      );
    }
    if (tokens?.refreshToken && metadata.revocation_endpoint) {
      await this.revokeToken(
        metadata.revocation_endpoint,
        tokens.refreshToken,
        "refresh_token",
      );
    }
    const logout = {
      state,
      createdAt: Date.now(),
      ...(tokens?.idToken ? { idToken: tokens.idToken } : {}),
    } satisfies PendingLogout;
    this.storage.setItem(
      this.storageKey("logout-pending"),
      JSON.stringify(logout),
    );
    return logout;
  }

  private async fetchMetadata(): Promise<OidcMetadata> {
    const response = await this.fetchImpl(
      new URL("/.well-known/openid-configuration", this.issuer).href,
    );
    if (!response.ok) throw new Error("Unable to load OIDC discovery metadata");
    const metadata = await response.json() as Partial<OidcMetadata>;
    if (
      typeof metadata.issuer !== "string" ||
      metadata.issuer !== this.issuer.origin
    ) {
      throw new Error("OIDC discovery issuer does not match the configured issuer");
    }
    if (
      typeof metadata.authorization_endpoint !== "string" ||
      typeof metadata.token_endpoint !== "string" ||
      typeof metadata.jwks_uri !== "string"
    ) {
      throw new Error("OIDC discovery is missing required endpoints");
    }
    if (metadata.end_session_endpoint !== undefined &&
        typeof metadata.end_session_endpoint !== "string") {
      throw new Error("OIDC discovery has an invalid end-session endpoint");
    }
    if (metadata.revocation_endpoint !== undefined &&
        typeof metadata.revocation_endpoint !== "string") {
      throw new Error("OIDC discovery has an invalid revocation endpoint");
    }

    return {
      issuer: metadata.issuer,
      authorization_endpoint: requireIssuerEndpoint(
        metadata.authorization_endpoint,
        this.issuer,
        "authorization",
      ),
      token_endpoint: requireIssuerEndpoint(
        metadata.token_endpoint,
        this.issuer,
        "token",
      ),
      jwks_uri: requireIssuerEndpoint(
        metadata.jwks_uri,
        this.issuer,
        "JWKS",
      ),
      ...(metadata.revocation_endpoint
        ? {
            revocation_endpoint: requireIssuerEndpoint(
              metadata.revocation_endpoint,
              this.issuer,
              "revocation",
            ),
          }
        : {}),
      ...(metadata.end_session_endpoint
        ? {
            end_session_endpoint: requireIssuerEndpoint(
              metadata.end_session_endpoint,
              this.issuer,
              "end-session",
            ),
          }
        : {}),
    };
  }

  private readAuthorization(state: string): StoredAuthorization {
    const key = `${this.storageKey("authorization")}:${state}`;
    let value = this.storage.getItem(key);
    if (!value) {
      try {
        value = this.persistentStorage?.getItem(key) ?? null;
      } catch {
        value = null;
      }
    }
    if (!value) throw new Error("The OIDC authorization attempt was not found");
    const parsed = JSON.parse(value) as Partial<StoredAuthorization>;
    if (
      typeof parsed.state !== "string" ||
      typeof parsed.verifier !== "string" ||
      typeof parsed.returnTo !== "string" ||
      typeof parsed.nonce !== "string" ||
      typeof parsed.createdAt !== "number"
    ) {
      this.removeAuthorization(state);
      throw new Error("The stored OIDC authorization attempt is invalid");
    }
    return parsed as StoredAuthorization;
  }

  private saveTokens(response: OidcTokenResponse): void {
    validateTokenResponse(response);
    const expiresIn = response.expires_in ?? 900;
    const now = Date.now();
    const existing = this.readTokens();
    const startedAt = existing?.startedAt ?? now;
    const serverExpiresAt = now + expiresIn * 1000;
    const idleExpiresAt = now + this.sessionPolicy.browserIdleSeconds * 1000;
    const maxExpiresAt = startedAt + this.sessionPolicy.browserMaxSeconds * 1000;
    const expiresAt = Math.min(serverExpiresAt, idleExpiresAt, maxExpiresAt);
    const value: StoredTokens = {
      accessToken: response.access_token,
      expiresAt,
      startedAt,
      lastActivityAt: now,
      ...(response.refresh_token
        ? { refreshToken: response.refresh_token }
        : existing?.refreshToken
          ? { refreshToken: existing.refreshToken }
          : {}),
      ...(response.id_token
        ? { idToken: response.id_token }
        : existing?.idToken
          ? { idToken: existing.idToken }
          : {}),
    };
    this.storage.setItem(this.storageKey("tokens"), JSON.stringify(value));
    this.storage.removeItem(this.storageKey("logout-pending"));
  }

  private readTokens(): StoredTokens | null {
    return this.readStoredTokens("tokens");
  }

  private readPendingLogout(): PendingLogout | null {
    const value = this.storage.getItem(this.storageKey("logout-pending"));
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as Partial<PendingLogout>;
      if (
        typeof parsed.state !== "string" ||
        parsed.state.length === 0 ||
        typeof parsed.createdAt !== "number" ||
        (parsed.idToken !== undefined && typeof parsed.idToken !== "string")
      ) {
        throw new Error("Invalid pending logout state");
      }
      return parsed as PendingLogout;
    } catch {
      this.storage.removeItem(this.storageKey("logout-pending"));
      return null;
    }
  }

  private readStoredTokens(suffix: "tokens"): StoredTokens | null {
    const value = this.storage.getItem(this.storageKey(suffix));
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as Partial<StoredTokens>;
      if (
        typeof parsed.accessToken !== "string" ||
        typeof parsed.expiresAt !== "number" ||
        typeof parsed.startedAt !== "number" ||
        typeof parsed.lastActivityAt !== "number" ||
        (parsed.refreshToken !== undefined &&
          typeof parsed.refreshToken !== "string") ||
        (parsed.idToken !== undefined && typeof parsed.idToken !== "string")
      ) {
        throw new Error("Invalid stored token state");
      }
      return parsed as StoredTokens;
    } catch {
      this.storage.removeItem(this.storageKey(suffix));
      return null;
    }
  }

  private clearTokens(): void {
    this.storage.removeItem(this.storageKey("tokens"));
  }

  private storageKey(suffix: string): string {
    return `norm:${this.clientId}:${suffix}`;
  }

  private async revokeToken(
    endpoint: string,
    token: string,
    tokenTypeHint: "access_token" | "refresh_token",
  ): Promise<void> {
    const response = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        DPoP: await this.dpop.proof({
          method: "POST",
          url: endpoint,
        }),
      },
      body: new URLSearchParams({
        client_id: this.clientId,
        token,
        token_type_hint: tokenTypeHint,
      }),
    });
    if (!response.ok) throw new Error("The OIDC token revocation failed");
  }

  private removeAuthorization(state: string): void {
    const key = `${this.storageKey("authorization")}:${state}`;
    this.storage.removeItem(key);
    try {
      this.persistentStorage?.removeItem(key);
    } catch {
      // The callback record is already consumed from primary storage.
    }
  }

  private cleanupAuthorizationRecords(): void {
    const prefix = `${this.storageKey("authorization")}:`;
    for (const storage of [this.storage, this.persistentStorage]) {
      if (!storage) continue;
      for (const key of storageKeys(storage)) {
        if (!key.startsWith(prefix)) continue;
        const value = storage.getItem(key);
        if (!value) continue;
        try {
          const record = JSON.parse(value) as Partial<StoredAuthorization>;
          if (
            typeof record.createdAt !== "number" ||
            Date.now() - record.createdAt > 10 * 60_000
          ) {
            storage.removeItem(key);
          }
        } catch {
          storage.removeItem(key);
        }
      }
    }
  }

  private async validateIdToken(
    token: string,
    expectedNonce?: string,
    accessToken?: string,
  ): Promise<void> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("The OIDC ID token is invalid");
    const header = parseJwtPart<JsonWebKey & { alg?: string }>(parts[0]!);
    const payload = parseJwtPart<{
      iss?: string;
      aud?: string | string[];
      exp?: number;
      iat?: number;
      nonce?: string;
      at_hash?: string;
      sub?: string;
    }>(parts[1]!);
    if (
      header.alg !== "ES256" ||
      !header.kid ||
      payload.iss !== this.issuer.origin ||
      !payload.sub ||
      !payload.aud ||
      ![payload.aud].flat().includes(this.clientId) ||
      typeof payload.exp !== "number" ||
      payload.exp * 1000 <= Date.now() - 30_000 ||
      typeof payload.iat !== "number" ||
      payload.iat * 1000 > Date.now() + 30_000 ||
      (expectedNonce !== undefined && payload.nonce !== expectedNonce)
    ) {
      throw new Error("The OIDC ID token claims are invalid");
    }
    if (accessToken !== undefined) {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(accessToken),
      );
      const expectedAtHash = base64Url(new Uint8Array(digest).slice(0, 16));
      if (payload.at_hash !== expectedAtHash) {
        throw new Error("The OIDC ID token access-token hash is invalid");
      }
    }
    const jwk = (await this.jwks()).find(
      (key) =>
        key.kid === header.kid &&
        key.kty === "EC" &&
        key.crv === "P-256" &&
        (key.use === undefined || key.use === "sig") &&
        (key.alg === undefined || key.alg === "ES256") &&
        key.x &&
        key.y,
    );
    if (!jwk) throw new Error("The OIDC ID token signing key is unavailable");
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      toArrayBuffer(decodeBase64Url(parts[2]!)),
      toArrayBuffer(new TextEncoder().encode(`${parts[0]}.${parts[1]}`)),
    );
    if (!verified) throw new Error("The OIDC ID token signature is invalid");
  }

  private async jwks(): Promise<JsonWebKey[]> {
    this.jwksPromise ??= this.fetchJwks();
    return this.jwksPromise;
  }

  private async fetchJwks(): Promise<JsonWebKey[]> {
    const metadata = await this.metadata();
    const response = await this.fetchImpl(metadata.jwks_uri);
    if (!response.ok) throw new Error("Unable to load OIDC signing keys");
    const body = await response.json() as { keys?: unknown };
    if (
      !Array.isArray(body.keys) ||
      !body.keys.every((key) => typeof key === "object" && key !== null)
    ) {
      throw new Error("The OIDC signing-key response is invalid");
    }
    return body.keys as JsonWebKey[];
  }
}

function getPersistentStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

interface PopupWindowFeatures {
  width: number;
  height: number;
}

const popupSize: PopupWindowFeatures = { width: 480, height: 640 };

function openSigninPopup(url: string, name: string): Window {
  const popup = window.open(
    url,
    name,
    `popup=true,width=${popupSize.width},height=${popupSize.height}`,
  );
  if (!popup) {
    throw new Error(
      "The sign-in popup was blocked; retry sign-in without popup mode",
    );
  }
  popup.focus();
  return popup;
}

function firstPopupMessage(
  popup: Window,
  redirectOrigin: string,
): Promise<PopupCallbackRelayMessage> {
  return new Promise((resolveMessage, rejectMessage) => {
    let settled = false;
    const closeWatcher = window.setInterval(() => {
      if (!popup.closed) return;
      finish(() => {
        rejectMessage(new Error("The sign-in popup was closed before completing"));
      });
    }, 500);
    const finish = (task: () => void) => {
      if (settled) return;
      settled = true;
      window.clearInterval(closeWatcher);
      window.removeEventListener("message", listener);
      task();
    };
    const listener = (event: MessageEvent) => {
      if (event.source !== popup || event.origin !== redirectOrigin) return;
      let message: PopupCallbackRelayMessage;
      try {
        message = resolvePopupMessage(event.data);
      } catch {
        // Malformed messages are ignored; state matching, PKCE, and the
        // origin/source checks still protect the exchange below.
        return;
      }
      finish(() => resolveMessage(message));
    };
    window.addEventListener("message", listener);
  });
}

function resolvePopupMessage(data: unknown): PopupCallbackRelayMessage {
  if (
    typeof data !== "object" ||
    data === null ||
    (data as { type?: unknown }).type !== "norm_popup_callback"
  ) {
    throw new Error("The popup callback message is invalid");
  }
  const value = data as Record<string, unknown>;
  const readOptionalString = (field: string): string | undefined => {
    const fieldValue = value[field];
    if (fieldValue === undefined) return undefined;
    if (typeof fieldValue !== "string" || fieldValue === "") {
      throw new Error("The popup callback message is invalid");
    }
    return fieldValue;
  };
  const code = readOptionalString("code");
  const state = readOptionalString("state");
  const error = readOptionalString("error");
  if (code === undefined && state === undefined && error === undefined) {
    throw new Error("The popup callback message is missing a response");
  }
  return {
    type: "norm_popup_callback",
    ...(code !== undefined ? { code } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function requireOrigin(value: string, label: string): URL {
  const url = requireHttpsUrl(value, label);
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new TypeError(`The OIDC ${label} must be an origin`);
  }
  return url;
}

function requireSameOriginUrl(
  value: string,
  origin: string,
  label: string,
): URL {
  const url = requireHttpsUrl(value, label);
  if (url.origin !== origin) {
    throw new TypeError(`The OIDC ${label} must use the redirect origin`);
  }
  return url;
}

function requireHttpsUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new TypeError(`The OIDC ${label} must be a safe HTTP(S) URL`);
  }
  return url;
}

function requireIssuerEndpoint(
  value: string,
  issuer: URL,
  label: string,
): string {
  const endpoint = requireHttpsUrl(value, `${label} endpoint`);
  if (endpoint.origin !== issuer.origin) {
    throw new Error(`OIDC ${label} endpoint does not belong to the configured issuer`);
  }
  return endpoint.href;
}

function safeReturnPath(value: string, origin: string): string {
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  const resolved = new URL(value, origin);
  return resolved.origin === origin
    ? `${resolved.pathname}${resolved.search}${resolved.hash}`
    : "/";
}

function randomUrlSafe(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return base64Url(bytes);
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return base64Url(new Uint8Array(digest));
}

function base64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(
    atob(padded),
    (character) => character.charCodeAt(0),
  );
}

function parseJwtPart<T>(value: string): T {
  try {
    return JSON.parse(
      new TextDecoder().decode(decodeBase64Url(value)),
    ) as T;
  } catch {
    throw new Error("The OIDC ID token is invalid");
  }
}

function storageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key) keys.push(key);
  }
  return keys;
}

function validateTokenResponse(response: OidcTokenResponse): void {
  if (
    typeof response.access_token !== "string" ||
    response.access_token.length === 0 ||
    typeof response.token_type !== "string" ||
    response.token_type.toLowerCase() !== "dpop"
  ) {
    throw new Error("The OIDC token response is invalid");
  }
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.slice().buffer as ArrayBuffer;
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { createPopupCallbackRelay, OidcBrowserClient } from "./oidc.js";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  clear(): void {
    this.values.clear();
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const issuer = "https://idp.example.com";
const clientId = "example-tenant-web";
const redirectUri = "https://app.example.com/auth/callback";

describe("OidcBrowserClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back to persistent authorization state if callback session storage is cleared", async () => {
    const sessionStorage = new MemoryStorage();
    const persistentStorage = new MemoryStorage();
    storeAuthorization(persistentStorage, "persistent-state", "/profile");
    const { fetchImpl } = await callbackFetch("persistent-nonce");
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage: sessionStorage,
      persistentStorage,
      fetchImpl,
    });

    await expect(
      client.handleCallback(
        `${redirectUri}?code=code-1&state=persistent-state`,
      ),
    ).resolves.toBe("/profile");
    expect(
      persistentStorage.getItem(
        "norm:example-tenant-web:authorization:persistent-state",
      ),
    ).toBeNull();
  });

  it("validates callback state and exchanges a public-client authorization code", async () => {
    const storage = new MemoryStorage();
    storeAuthorization(storage, "expected-state", "/member");
    const { fetchImpl } = await callbackFetch("test-nonce");
    vi.stubGlobal("fetch", fetchImpl);
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
    });

    await expect(
      client.handleCallback(
        `${redirectUri}?code=code-1&state=expected-state`,
      ),
    ).resolves.toBe("/member");
    await expect(client.getAccessToken()).resolves.toBe("access-token");
    const tokenInit = fetchImpl.mock.calls[1]?.[1];
    const body = new URLSearchParams(String(tokenInit?.body));
    expect(body.get("client_id")).toBe(clientId);
    expect(body.get("code_verifier")).toBe("verifier");
    expect(body.has("client_secret")).toBe(false);
  });

  it("rejects a mismatched callback state without exchanging the code", async () => {
    const storage = new MemoryStorage();
    storeAuthorization(storage, "expected", "/");
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await expect(
      client.handleCallback(`${redirectUri}?code=code-1&state=wrong`),
    ).rejects.toThrow("authorization attempt");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects discovery metadata from a different issuer", async () => {
    const storage = new MemoryStorage();
    storeAuthorization(storage, "expected", "/");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        issuer: "https://attacker.example",
        authorization_endpoint: "https://attacker.example/authorize",
        token_endpoint: "https://attacker.example/token",
        jwks_uri: "https://attacker.example/jwks",
      }),
    );
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await expect(
      client.handleCallback(`${redirectUri}?code=code-1&state=expected`),
    ).rejects.toThrow("issuer");
  });

  it("deduplicates concurrent refreshes and preserves a rotating token", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      `norm:${clientId}:tokens`,
      JSON.stringify({
        accessToken: "expired-token",
        expiresAt: Date.now() - 1,
        refreshToken: "refresh-token",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
      }),
    );
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()))
      .mockResolvedValueOnce(
        Response.json({
          access_token: "new-access-token",
          refresh_token: "new-refresh-token",
          token_type: "DPoP",
          expires_in: 900,
        }),
      );
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await expect(Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
    ])).resolves.toEqual(["new-access-token", "new-access-token"]);
    expect(
      fetchImpl.mock.calls.filter(([input]) =>
        String(input).endsWith("/api/auth/oauth2/token"),
      ),
    ).toHaveLength(1);
  });

  it("revokes stored tokens and continues to OIDC end-session", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      `norm:${clientId}:tokens`,
      JSON.stringify({
        accessToken: "access-token",
        expiresAt: Date.now() + 60_000,
        refreshToken: "refresh-token",
        idToken: "id-token",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
      }),
    );
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { assign },
      sessionStorage: storage,
      localStorage: storage,
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()))
      .mockResolvedValue(Response.json({}));
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await client.signOut();

    expect(storage.getItem(`norm:${clientId}:tokens`)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenCalledWith(expect.stringContaining(
      `${issuer}/api/auth/oauth2/end-session`,
    ));
    const endSessionUrl = assign.mock.calls
      .map(([href]) => String(href))
      .find((href) => href.includes("/end-session"))!;
    expect(new URL(endSessionUrl).searchParams.get("post_logout_redirect_uri"))
      .toBe("https://app.example.com");
  });

  it("keeps stored tokens when OIDC revocation fails", async () => {
    const storage = new MemoryStorage();
    const stored = JSON.stringify({
      accessToken: "access-token",
      expiresAt: Date.now() + 60_000,
      refreshToken: "refresh-token",
      idToken: "id-token",
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
    });
    storage.setItem(`norm:${clientId}:tokens`, stored);
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { assign },
      sessionStorage: storage,
      localStorage: storage,
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await expect(client.signOut()).rejects.toThrow(
      "The OIDC token revocation failed",
    );
    expect(storage.getItem(`norm:${clientId}:tokens`)).toBe(stored);
    expect(assign).not.toHaveBeenCalled();
  });

  it("retries end-session after a prior redirect without requiring tokens", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      `norm:${clientId}:tokens`,
      JSON.stringify({
        accessToken: "access-token",
        expiresAt: Date.now() + 60_000,
        refreshToken: "refresh-token",
        idToken: "id-token",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
      }),
    );
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { assign },
      sessionStorage: storage,
      localStorage: storage,
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json(discovery()));
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await client.signOut();
    await client.signOut();

    expect(storage.getItem(`norm:${clientId}:tokens`)).toBeNull();
    expect(JSON.parse(
      storage.getItem(`norm:${clientId}:logout-pending`)!,
    )).not.toHaveProperty("accessToken");
    expect(JSON.parse(
      storage.getItem(`norm:${clientId}:logout-pending`)!,
    )).not.toHaveProperty("refreshToken");
    expect(assign).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      fetchImpl.mock.calls.filter(([input]) =>
        String(input).includes("/api/auth/oauth2/revoke")
      ),
    ).toHaveLength(1);

    const redirect = new URL(assign.mock.calls[0]![0] as string);
    expect(client.completeLogout(
      `https://app.example.com/?state=${redirect.searchParams.get("other") ?? "wrong"}`,
    )).toBe(false);
    expect(client.completeLogout(
      `https://app.example.com/?state=${redirect.searchParams.get("state")}`,
    )).toBe(true);
    expect(storage.getItem(`norm:${clientId}:logout-pending`)).toBeNull();
  });

  it("retries discovery after a failed end-session attempt", async () => {
    const storage = new MemoryStorage();
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { assign },
      sessionStorage: storage,
      localStorage: storage,
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(discovery()));
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await expect(client.signOut()).rejects.toThrow(
      "Unable to load OIDC discovery metadata",
    );
    await client.signOut();

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenCalledOnce();
    const redirect = new URL(assign.mock.calls[0]![0] as string);
    expect(client.completeLogout(
      `https://app.example.com/?state=${redirect.searchParams.get("state")}`,
    )).toBe(true);
  });

  it("logs out access-token-only sessions without a revocation endpoint", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      `norm:${clientId}:tokens`,
      JSON.stringify({
        accessToken: "access-token",
        expiresAt: Date.now() + 60_000,
        idToken: "id-token",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
      }),
    );
    const assign = vi.fn();
    vi.stubGlobal("window", {
      location: { assign },
      sessionStorage: storage,
      localStorage: storage,
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      ...discovery(),
      revocation_endpoint: undefined,
    }));
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await client.signOut();

    expect(storage.getItem(`norm:${clientId}:tokens`)).toBeNull();
    expect(assign).toHaveBeenCalledOnce();
  });

  it("completes popup sign-in through the callback relay and stores tokens opener-side", async () => {
    const storage = new MemoryStorage();
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    const windowOpen = vi.fn().mockReturnValue(popup);
    const windowAddEventListener = vi.fn();
    // The token and JWKS responses are prepared only after the generated
    // authorization nonce has been read from storage.
    const jwkRef: { current: Record<string, unknown> | undefined } = { current: undefined };
    const tokenResponseRef: { current: Response | undefined } = { current: undefined };
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("openid-configuration")) return Response.json(discovery());
      if (url.endsWith("/token")) return tokenResponseRef.current!;
      if (url.endsWith("/jwks")) return Response.json({ keys: [jwkRef.current!] });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("window", {
      open: windowOpen,
      addEventListener: windowAddEventListener,
      removeEventListener: vi.fn(),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });
    const pending = client.signIn("/profile", { mode: "popup" });
    await vi.waitFor(() => {
      expect(windowOpen).toHaveBeenCalledTimes(1);
    });
    const authorizationUrl = new URL(String(windowOpen.mock.calls[0]![0]));
    expect(authorizationUrl.origin).toBe(issuer);
    const state = authorizationUrl.searchParams.get("state")!;
    const stored = JSON.parse(
      storage.getItem(`norm:${clientId}:authorization:${state}`)!,
    ) as { nonce: string };
    const { idToken, jwk } = await signedIdToken(stored.nonce, "access-token");
    jwkRef.current = jwk;
    tokenResponseRef.current = Response.json({
      access_token: "access-token",
      refresh_token: "refresh-token",
      token_type: "DPoP",
      expires_in: 900,
      id_token: idToken,
    });

    // The popup mounts the relay with its own environment; the relay posts to
    // the real opener, and the captured message is delivered to the listener.
    const relayWindow = {
      location: {
        href: `${redirectUri}?code=code-9&state=${state}`,
        origin: "https://app.example.com",
      },
      close: vi.fn(),
      opener: { postMessage: vi.fn() },
    };
    const relayed = createPopupCallbackRelay({ environment: relayWindow });
    expect(relayed).toMatchObject({ code: "code-9", state });
    expect(relayWindow.close).toHaveBeenCalled();
    expect(relayWindow.opener.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "code-9",
        state,
        type: "norm_popup_callback",
      }),
      "https://app.example.com",
    );

    const listener = windowAddEventListener.mock.calls
      .find(([type]) => type === "message")![1] as (event: MessageEvent) => void;
    listener({
      source: popup,
      origin: "https://app.example.com",
      data: relayed,
    } as unknown as MessageEvent);

    await expect(pending).resolves.toBeUndefined();
    await expect(client.getAccessToken()).resolves.toBe("access-token");
    // handleCallback consumed the stored authorization record exactly once.
    expect(storage.getItem(`norm:${clientId}:authorization:${state}`)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("rejects popup sign-in when the browser blocks the popup", async () => {
    const storage = new MemoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()));
    vi.stubGlobal("window", {
      open: vi.fn().mockReturnValue(null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });

    await expect(client.signIn("/", { mode: "popup" })).rejects.toThrow("blocked");
    // The authorization attempt record remains for retry/cleanup.
    const state = storageKeys(storage)
      .find((key) => key.includes(":authorization:"));
    expect(state).toBeDefined();
  });

  it("rejects popup sign-in when the popup closes without completing", async () => {
    const storage = new MemoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()));
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    let intervalCallback: (() => void) | undefined;
    vi.stubGlobal("window", {
      open: vi.fn().mockReturnValue(popup),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: vi.fn((callback: () => void) => {
        intervalCallback = callback;
        return 1;
      }),
      clearInterval: vi.fn(),
    });
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });
    const pending = client.signIn("/", { mode: "popup" });
    await vi.waitFor(() => {
      expect(intervalCallback).toBeTypeOf("function");
    });

    popup.closed = true;
    intervalCallback!();

    await expect(pending).rejects.toThrow("closed");
    expect(popup.close).toHaveBeenCalled();
    // No code exchange happened.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects a popup relay message whose state does not match the pending attempt", async () => {
    const storage = new MemoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()));
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    const windowOpen = vi.fn().mockReturnValue(popup);
    const windowAddEventListener = vi.fn();
    vi.stubGlobal("window", {
      open: windowOpen,
      addEventListener: windowAddEventListener,
      removeEventListener: vi.fn(),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });
    const pending = client.signIn("/", { mode: "popup" });
    await vi.waitFor(() => {
      expect(windowOpen).toHaveBeenCalledTimes(1);
    });
    const listener = windowAddEventListener.mock.calls
      .find(([type]) => type === "message")![1] as (event: MessageEvent) => void;
    const expectedState = new URL(String(windowOpen.mock.calls[0]![0]))
      .searchParams.get("state")!;
    expect(expectedState).not.toBe("forged");

    listener({
      source: popup,
      origin: "https://app.example.com",
      data: { type: "norm_popup_callback", code: "code-1", state: "forged" },
    } as unknown as MessageEvent);

    await expect(pending).rejects.toThrow("state does not match");
    // The mismatched response is never exchanged.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("ignores popup messages with a wrong origin, source, or shape", async () => {
    const storage = new MemoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()));
    const popup = { closed: false, close: vi.fn(), focus: vi.fn() };
    const windowOpen = vi.fn().mockReturnValue(popup);
    const windowAddEventListener = vi.fn();
    vi.stubGlobal("window", {
      open: windowOpen,
      addEventListener: windowAddEventListener,
      removeEventListener: vi.fn(),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    const client = new OidcBrowserClient({
      issuer,
      clientId,
      redirectUri,
      storage,
      fetchImpl,
    });
    void client.signIn("/", { mode: "popup" });
    await vi.waitFor(() => {
      expect(windowOpen).toHaveBeenCalledTimes(1);
    });
    const listener = windowAddEventListener.mock.calls
      .find(([type]) => type === "message")![1] as (event: MessageEvent) => void;

    listener({ source: { closed: false }, origin: "https://app.example.com", data: {} } as unknown as MessageEvent);
    listener({ source: popup, origin: "https://attacker.example", data: {} } as unknown as MessageEvent);
    listener({
      source: popup,
      origin: "https://app.example.com",
      data: { type: "other" },
    } as unknown as MessageEvent);

    // None of the ignored messages completed the flow.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(storageKeys(storage).some((key) => key.includes("tokens"))).toBe(false);
  });
});

function storageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key) keys.push(key);
  }
  return keys;
}

function storeAuthorization(
  storage: Storage,
  state: string,
  returnTo: string,
): void {
  storage.setItem(
    `norm:${clientId}:authorization:${state}`,
    JSON.stringify({
      state,
      verifier: state === "persistent-state"
        ? "persistent-verifier"
        : "verifier",
      returnTo,
      nonce: state === "persistent-state"
        ? "persistent-nonce"
        : "test-nonce",
      createdAt: Date.now(),
    }),
  );
}

async function callbackFetch(nonce: string) {
  const { idToken, jwk } = await signedIdToken(nonce, "access-token");
  return {
    fetchImpl: vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(discovery()))
      .mockResolvedValueOnce(
        Response.json({
          access_token: "access-token",
          refresh_token: "refresh-token",
          token_type: "DPoP",
          expires_in: 900,
          id_token: idToken,
        }),
      )
      .mockResolvedValueOnce(Response.json({ keys: [jwk] })),
  };
}

function discovery() {
  return {
    issuer,
    authorization_endpoint: `${issuer}/api/auth/oauth2/authorize`,
    token_endpoint: `${issuer}/api/auth/oauth2/token`,
    jwks_uri: `${issuer}/api/auth/jwks`,
    revocation_endpoint: `${issuer}/api/auth/oauth2/revoke`,
    end_session_endpoint: `${issuer}/api/auth/oauth2/end-session`,
  };
}

async function signedIdToken(nonce: string, accessToken: string) {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(encode(JSON.stringify({
    alg: "ES256",
    kid: "test-key",
    typ: "JWT",
  })));
  const payload = base64Url(encode(JSON.stringify({
    iss: issuer,
    aud: clientId,
    sub: "subject-1",
    nonce,
    iat: now,
    exp: now + 300,
    at_hash: base64Url(new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        toArrayBuffer(encode(accessToken)),
      ),
    ).slice(0, 16)),
  })));
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keyPair.privateKey,
    toArrayBuffer(encode(`${header}.${payload}`)),
  );
  return {
    idToken: `${header}.${payload}.${base64Url(new Uint8Array(signature))}`,
    jwk: {
      ...jwk,
      kid: "test-key",
      alg: "ES256",
      use: "sig",
    },
  };
}

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function base64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.slice().buffer as ArrayBuffer;
}

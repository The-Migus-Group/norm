import { afterEach, describe, expect, it, vi } from "vitest";
import {
  callIdentityInternal,
  constantTimeSecretEqual,
  InternalIdentityConflictError,
  signInternalRequest,
} from "./internal-identity.js";

const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

describe("internal identity calls", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects short or missing secrets before signing", async () => {
    await expect(
      callIdentityInternal({ issuer: "https://idp", method: "GET", path: "/internal/v1/identities" }),
    ).rejects.toThrow("Internal identity secret is unavailable");
    await expect(
      callIdentityInternal({
        issuer: "https://idp",
        method: "GET",
        path: "/internal/v1/identities",
        secret: "short",
      }),
    ).rejects.toThrow("Internal identity secret is unavailable");
  });

  it("signs requests with timestamp, method, path and body digest", async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: "sub-1", email: "member@example.com" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await callIdentityInternal({
      issuer: "https://idp.example",
      method: "POST",
      path: "/internal/v1/identities",
      body: { email: "member@example.com" },
      secret: SECRET,
    });
    expect(result).toEqual({ id: "sub-1", email: "member@example.com" });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(call[0])).toBe("https://idp.example/internal/v1/identities");
    const headers = call[1].headers as Record<string, string>;
    expect(headers["X-Norm-Internal-Timestamp"]).toMatch(/^\d+$/);
    expect(headers["X-Norm-Internal-Signature"]).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(call[1].body).toBe(JSON.stringify({ email: "member@example.com" }));
  });

  it("uses the IdP service binding when one is provided", async () => {
    const fetchMock = vi.fn(async () => Response.json({ active: true }));
    const fetcher = { fetch: fetchMock } as unknown as Fetcher;
    vi.stubGlobal("fetch", vi.fn(() => {
      throw new Error("global fetch must not be used");
    }));

    await expect(callIdentityInternal({
      issuer: "https://idp.example",
      fetcher,
      method: "GET",
      path: "/internal/v1/identities/sub-1/status",
      secret: SECRET,
    })).resolves.toEqual({ active: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("omits the body for bodyless requests and unwraps 204", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await callIdentityInternal({
      issuer: "https://idp.example",
      method: "DELETE",
      path: "/internal/v1/identities/sub-1/passkeys/pk-1",
      secret: SECRET,
    });
    expect(result).toBeUndefined();
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[1].body).toBeUndefined();
  });

  it("throws on non-ok internal responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    await expect(
      callIdentityInternal({
        issuer: "https://idp.example",
        method: "GET",
        path: "/internal/v1/identities/unknown",
        secret: SECRET,
      }),
    ).rejects.toThrow("Internal identity request failed: 404");
  });

  it("reports IdP identity conflicts distinctly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 409 })),
    );
    await expect(
      callIdentityInternal({
        issuer: "https://idp.example",
        method: "POST",
        path: "/internal/v1/identities",
        body: { email: "member@example.com" },
        secret: SECRET,
      }),
    ).rejects.toBeInstanceOf(InternalIdentityConflictError);
  });
});

describe("signInternalRequest", () => {
  it("produces a deterministic base64url HMAC over the canonical input", async () => {
    const first = await signInternalRequest("post", "/internal/v1/identities", "1700000000000", "digest", SECRET);
    const second = await signInternalRequest("POST", "/internal/v1/identities", "1700000000000", "digest", SECRET);
    expect(first).toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(first).not.toContain("=");
  });

  it("changes with any input component", async () => {
    const base = await signInternalRequest("GET", "/a", "1", "d", SECRET);
    const changedPath = await signInternalRequest("GET", "/b", "1", "d", SECRET);
    const changedTime = await signInternalRequest("GET", "/a", "2", "d", SECRET);
    const changedSecret = await signInternalRequest("GET", "/a", "1", "d", `${SECRET}x`);
    expect(changedPath).not.toBe(base);
    expect(changedTime).not.toBe(base);
    expect(changedSecret).not.toBe(base);
  });
});

describe("constantTimeSecretEqual", () => {
  it("compares equal strings and rejects different content or length", () => {
    expect(constantTimeSecretEqual("abcdef", "abcdef")).toBe(true);
    expect(constantTimeSecretEqual("abcdef", "abcdeg")).toBe(false);
    expect(constantTimeSecretEqual("abcdef", "abcde")).toBe(false);
  });
});

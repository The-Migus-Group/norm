import { describe, expect, it } from "vitest";
import { decodeBasicCredentials, encodeBasicCredentials } from "better-auth/oauth2";
import { canonicalizeClientAuthentication } from "./token-auth.js";

describe("token client authentication adapter", () => {
  const endpoint = "https://auth.customer.example/api/auth/oauth2/token";

  it("canonicalizes client_secret_post to Basic and removes the secret body field", async () => {
    const request = new Request(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&client_id=test-client&client_secret=secret%3Avalue&code=x",
    });
    const result = await canonicalizeClientAuthentication(request);
    expect(result.clientId).toBe("test-client");
    expect(result.form.has("client_secret")).toBe(false);
    const authorization = result.request.headers.get("authorization");
    expect(authorization).not.toBeNull();
    expect(decodeBasicCredentials(authorization!)).toEqual({
      clientId: "test-client",
      clientSecret: "secret:value",
    });
    expect(result.request.headers.get("authorization")).toBe(
      encodeBasicCredentials("test-client", "secret:value"),
    );
  });

  it("preserves a valid Basic request unchanged", async () => {
    const authorization = encodeBasicCredentials("test-client", "secret");
    const request = new Request(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: authorization,
      },
      body: "grant_type=authorization_code&code=x",
    });
    const result = await canonicalizeClientAuthentication(request);
    expect(result.request).toBe(request);
    expect(result.clientId).toBe("test-client");
  });

  it.each([
    ["both methods", "grant_type=authorization_code&client_id=x&client_secret=y", "Basic eDp5"],
    ["repeated post secret", "client_id=x&client_secret=y&client_secret=z", undefined],
    ["malformed Basic", "grant_type=authorization_code&code=x", "Basic not-base64"],
    ["wrong content type", "{}", undefined],
  ])("rejects %s", async (_name, body, authorization) => {
    const request = new Request(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": _name === "wrong content type" ? "application/json" : "application/x-www-form-urlencoded",
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body,
    });
    await expect(canonicalizeClientAuthentication(request)).rejects.toThrow();
  });
});

import { describe, expect, it } from "vitest";
import { DpopKeyManager } from "./dpop.js";

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

describe("DpopKeyManager", () => {
  it("derives a stable public-key thumbprint", async () => {
    const manager = new DpopKeyManager("client-a");
    const first = await manager.thumbprint();
    const second = await manager.thumbprint();
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThan(20);
  });

  it("issues a bound proof JWT with htm, htu, iat and jwk", async () => {
    const manager = new DpopKeyManager("client-a");
    const proof = await manager.proof({
      method: "post",
      url: "https://api.example/v1/membership?ignored=1#frag",
    });
    const [header, payload] = proof.split(".");
    const headerClaims = decodeSegment(header);
    const payloadClaims = decodeSegment(payload);
    expect(headerClaims.typ).toBe("dpop+jwt");
    expect(headerClaims.alg).toBe("ES256");
    expect(payloadClaims.htm).toBe("POST");
    expect(payloadClaims.htu).toBe("https://api.example/v1/membership");
    expect(typeof payloadClaims.iat).toBe("number");
    expect(payloadClaims.jti).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("exposes the public JWK in the JOSE header", async () => {
    const manager = new DpopKeyManager("client-a");
    const proof = await manager.proof({
      method: "GET",
      url: "https://api.example/v1/membership",
    });
    const headerClaims = decodeSegment(proof.split(".")[0]);
    expect(headerClaims.jwk).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(headerClaims.jwk).toHaveProperty("x");
    expect(headerClaims.jwk).toHaveProperty("y");
  });

  it("hashes the access token into ath when bound to an access token", async () => {
    const manager = new DpopKeyManager("client-a");
    const proof = await manager.proof({
      method: "GET",
      url: "https://api.example/v1/account/me",
      accessToken: "access-token-value",
    });
    const payload = decodeSegment(proof.split(".")[1]);
    const expected = Buffer.from(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode("access-token-value"),
      ),
    ).toString("base64url");
    expect(payload.ath).toBe(expected);
  });

  it("keeps proofs for the same client on one key pair", async () => {
    const manager = new DpopKeyManager("client-a");
    const first = await manager.proof({ method: "GET", url: "https://api.example/a" });
    const second = await manager.proof({ method: "GET", url: "https://api.example/a" });
    const firstJwk = decodeSegment(first.split(".")[1]).jwk;
    const secondJwk = decodeSegment(second.split(".")[1]).jwk;
    expect(firstJwk).toEqual(secondJwk);
    expect(first).not.toBe(second);
  });
});

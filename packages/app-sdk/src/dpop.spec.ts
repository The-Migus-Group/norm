import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DpopKeyManager } from "./dpop.js";

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

type TestCallback = (() => void) | null;

function installIndexedDb(): { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  const transaction = {
    oncomplete: null as TestCallback,
    onerror: null as TestCallback,
    objectStore: () => ({
      get(clientId: string) {
        const request = {
          result: store.get(clientId),
          onerror: null as TestCallback,
          onsuccess: null as TestCallback,
        };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
      put(pair: unknown, clientId: string) {
        store.set(clientId, pair);
        queueMicrotask(() => transaction.oncomplete?.());
        return {};
      },
    }),
  };
  const database = {
    objectStoreNames: { contains: () => false },
    createObjectStore: vi.fn(),
    transaction: () => transaction,
  };
  const factory = {
    open: () => {
      const request = {
        result: database,
        onerror: null as TestCallback,
        onupgradeneeded: null as TestCallback,
        onsuccess: null as TestCallback,
      };
      queueMicrotask(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  vi.stubGlobal("indexedDB", factory as unknown as IDBFactory);
  return { store };
}

describe("DpopKeyManager", () => {
  let store: Map<string, unknown>;

  beforeEach(() => {
    ({ store } = installIndexedDb());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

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
    const firstJwk = decodeSegment(first.split(".")[0]).jwk;
    const secondJwk = decodeSegment(second.split(".")[0]).jwk;
    expect(firstJwk).toEqual(secondJwk);
    expect(first).not.toBe(second);
  });

  it("restores a persisted non-extractable key for a new manager", async () => {
    const first = new DpopKeyManager("client-persisted");
    const firstProof = await first.proof({
      method: "GET",
      url: "https://api.example/persisted",
    });
    expect(store.has("client-persisted")).toBe(true);
    const persisted = store.get("client-persisted") as {
      privateKey: CryptoKey;
      publicKey: CryptoKey;
    };
    expect(persisted.privateKey.extractable).toBe(false);
    expect(persisted.privateKey.type).toBe("private");

    const second = new DpopKeyManager("client-persisted");
    const secondProof = await second.proof({
      method: "POST",
      url: "https://api.example/persisted",
    });
    const firstJwk = decodeSegment(firstProof.split(".")[0]).jwk;
    const secondJwk = decodeSegment(secondProof.split(".")[0]).jwk;
    expect(secondJwk).toEqual(firstJwk);
  });

  it("fails closed for a corrupted persisted key pair", async () => {
    store.set("client-corrupted", {
      privateKey: { type: "private", extractable: true },
      publicKey: { type: "public" },
    });
    const manager = new DpopKeyManager("client-corrupted");
    await expect(manager.proof({
      method: "GET",
      url: "https://api.example/corrupted",
    })).rejects.toThrow("stored DPoP key pair is invalid");
  });
});

import { deriveDpopAth, deriveDpopJkt } from "better-auth/oauth2";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  createTokenVerifier,
  establishApplicationSession,
  establishApplicationSessionForPath,
  readMembershipSnapshot,
  StaleMembershipVersionError,
  type VerifiedIdentity,
} from "./auth.js";

describe("member API token verification", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("locally verifies a DPoP-bound identity resource JWT", async () => {
    const { verifier, signing, dpop, dpopJwk } = await verifierFixture();
    const token = await accessToken(signing.privateKey, dpopJwk, {
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 1,
      roles: ["member", "tenant_admin"],
    });
    const requestUrl = "https://api.example.com/v1/account/me";
    const proof = await dpopProof(
      dpop.privateKey,
      dpopJwk,
      "POST",
      requestUrl,
      token,
      "proof-1",
    );
    const request = new Request(requestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        DPoP: proof,
      },
      body: JSON.stringify({ preferredName: "Updated" }),
    });

    await expect(verifier(
      `DPoP ${token}`,
      request,
    )).resolves.toMatchObject({
      sub: "subject-1",
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 1,
      roles: ["member", "tenant_admin"],
    });
    await expect(verifier(`DPoP ${token}`, request))
      .rejects.toBeInstanceOf(AuthenticationError);
    await expect(request.text()).resolves.toBe(
      JSON.stringify({ preferredName: "Updated" }),
    );
  });

  it("rejects a resource token with the wrong audience", async () => {
    const { verifier, signing, dpop, dpopJwk } = await verifierFixture();
    const token = await accessToken(
      signing.privateKey,
      dpopJwk,
      {
        membershipId: null,
        membershipStatus: "none",
        membershipVersion: 0,
        roles: [],
      },
      "https://other-api.example.com",
    );
    const requestUrl = "https://api.example.com/v1/account/me";
    const proof = await dpopProof(
      dpop.privateKey,
      dpopJwk,
      "GET",
      requestUrl,
      token,
      "proof-2",
    );

    await expect(verifier(
      `DPoP ${token}`,
      new Request(requestUrl, { headers: { DPoP: proof } }),
    )).rejects.toBeInstanceOf(AuthenticationError);
  });

  it.each([
    ["wrong issuer", { issuer: "https://other-idp.example.com" }],
    ["wrong token type", { typ: "JWT" }],
    ["expired token", { expirationTime: "-1s" }],
    ["unverified email", { emailVerified: false }],
  ])("rejects a resource token with %s", async (_name, tokenOptions) => {
    const { verifier, signing, dpop, dpopJwk } = await verifierFixture();
    const token = await accessToken(
      signing.privateKey,
      dpopJwk,
      {
        membershipId: null,
        membershipStatus: "none",
        membershipVersion: 0,
        roles: [],
      },
      "https://api.example.com",
      tokenOptions,
    );
    const requestUrl = "https://api.example.com/v1/account/me";
    const proof = await dpopProof(
      dpop.privateKey,
      dpopJwk,
      "GET",
      requestUrl,
      token,
      "invalid-token-claims",
    );

    await expect(verifier(
      `DPoP ${token}`,
      new Request(requestUrl, { headers: { DPoP: proof } }),
    )).rejects.toBeInstanceOf(AuthenticationError);
  });

  it.each(["HS256", "ES384"])("rejects a resource token signed with %s", async (algorithm) => {
    const { verifier, signing, dpop, dpopJwk } = await verifierFixture(algorithm === "ES384" ? "ES384" : "ES256");
    const token = await accessToken(
      algorithm === "HS256" ? crypto.getRandomValues(new Uint8Array(32)) : signing.privateKey,
      dpopJwk,
      {
        membershipId: null,
        membershipStatus: "none",
        membershipVersion: 0,
        roles: [],
      },
      "https://api.example.com",
      { algorithm },
    );
    const requestUrl = "https://api.example.com/v1/account/me";
    const proof = await dpopProof(
      dpop.privateKey,
      dpopJwk,
      "GET",
      requestUrl,
      token,
      "unsupported-algorithm",
    );

    await expect(verifier(
      `DPoP ${token}`,
      new Request(requestUrl, { headers: { DPoP: proof } }),
    )).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("requires a DPoP authorization scheme and proof bound to the request and token", async () => {
    const { verifier, signing, dpop, dpopJwk } = await verifierFixture();
    const otherDpop = await generateKeyPair("ES256");
    const token = await accessToken(signing.privateKey, dpopJwk, {
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 1,
      roles: ["member"],
    });
    const requestUrl = "https://api.example.com/v1/account/me";
    const proofFor = (method: string, url: string, access?: string) =>
      dpopProof(dpop.privateKey, dpopJwk, method, url, access, crypto.randomUUID());
    const validProof = await proofFor("GET", requestUrl, token);
    const wrongKeyProof = await dpopProof(
      otherDpop.privateKey, await exportJWK(otherDpop.publicKey), "GET", requestUrl, token, "wrong-key",
    );
    const cases = [
      ["missing proof", "DPoP", undefined],
      ["Bearer scheme", "Bearer", validProof],
      ["wrong HTTP method", "DPoP", await proofFor("POST", requestUrl, token)],
      ["wrong target", "DPoP", await proofFor("GET", `${requestUrl}/other`, token)],
      ["wrong token hash", "DPoP", await proofFor("GET", requestUrl, "other-token")],
      ["missing token hash", "DPoP", await proofFor("GET", requestUrl)],
      ["wrong proof key", "DPoP", wrongKeyProof],
    ] as const;
    for (const [label, scheme, proof] of cases) {
      const request = new Request(requestUrl, { headers: proof ? { DPoP: proof } : undefined });
      await expect(verifier(`${scheme} ${token}`, request), label).rejects.toBeInstanceOf(AuthenticationError);
    }
    await expect(verifier(`DPoP ${token}`, new Request(requestUrl, { headers: { DPoP: validProof } })))
      .resolves.toMatchObject({ sub: "subject-1" });
  });

  it("enforces live membership version, session revocation, and idle lifetime", async () => {
    const identity: VerifiedIdentity = {
      sub: "subject-1",
      sid: "idp-session",
      cnf: { jkt: "a".repeat(43) },
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 2,
      roles: ["member"],
    };
    const options = {
      issuer: "https://idp.example.com",
      audience: "https://api.example.com",
      database: sessionDatabase({
        version: 2,
        revokedAt: null,
        lastActivityAt: new Date().toISOString(),
      }),
      browserIdleSeconds: 3600,
      browserMaxSeconds: 7200,
    };

    await expect(
      establishApplicationSession(options, identity),
    ).resolves.toMatchObject({
      authorizationSessionId: "application-session",
      membershipVersion: 2,
    });

    await expect(establishApplicationSession({
      ...options,
      database: sessionDatabase({
        version: 3,
        revokedAt: null,
        lastActivityAt: new Date().toISOString(),
      }),
    }, identity)).rejects.toBeInstanceOf(StaleMembershipVersionError);

    await expect(establishApplicationSession({
      ...options,
      database: sessionDatabase({
        version: 2,
        revokedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      }),
    }, identity)).rejects.toBeInstanceOf(AuthenticationError);

    await expect(establishApplicationSessionForPath({
      ...options,
      database: sessionDatabase({
        version: 9,
        revokedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      }),
    }, identity, "/v1/account/logout")).resolves.toMatchObject({
      authorizationSessionId: "application-session",
    });
  });

  it("represents a pending application in the live membership snapshot", async () => {
    const database = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                return sql.includes("FROM membership_application")
                  ? { id: "application-1" }
                  : null;
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    await expect(readMembershipSnapshot(
      database,
      "https://idp.example.com",
      "subject-1",
    )).resolves.toEqual({
      membershipId: "application-1",
      status: "pending",
      version: 0,
      roles: [],
    });
  });

  it("restarts an idle-expired application session on a valid re-sign-in", async () => {
    const identity: VerifiedIdentity = {
      sub: "subject-1",
      sid: "idp-session",
      cnf: { jkt: "a".repeat(43) },
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 2,
      roles: ["member"],
    };
    const updates: string[] = [];
    const database = sessionStatementDatabase({
      version: 2,
      revokedAt: null,
      startedAt: new Date(Date.now() - 7_201_000).toISOString(),
      lastActivityAt: new Date(Date.now() - 3_601_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      onRun: (sql) => updates.push(sql),
    });

    await expect(
      establishApplicationSession({
        issuer: "https://idp.example.com",
        audience: "https://api.example.com",
        database,
        browserIdleSeconds: 3600,
        browserMaxSeconds: 7200,
      }, identity),
    ).resolves.toMatchObject({
      authorizationSessionId: "application-session",
      membershipVersion: 2,
    });
    const restart = updates.find((sql) => sql.includes("startedAt = ?"));
    expect(restart).toContain("revokedAt IS NULL");
  });

  it("does not restart a revoked application session", async () => {
    const identity: VerifiedIdentity = {
      sub: "subject-1",
      sid: "idp-session",
      cnf: { jkt: "a".repeat(43) },
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 2,
      roles: ["member"],
    };
    const database = sessionStatementDatabase({
      version: 2,
      revokedAt: new Date().toISOString(),
      startedAt: new Date(Date.now() - 7_201_000).toISOString(),
      lastActivityAt: new Date(Date.now() - 3_601_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });

    await expect(
      establishApplicationSession({
        issuer: "https://idp.example.com",
        audience: "https://api.example.com",
        database,
        browserIdleSeconds: 3600,
        browserMaxSeconds: 7200,
      }, identity),
    ).rejects.toBeInstanceOf(AuthenticationError);
  });

  it("fails closed when a concurrent revocation wins the restart race", async () => {
    const identity: VerifiedIdentity = {
      sub: "subject-1",
      sid: "idp-session",
      cnf: { jkt: "a".repeat(43) },
      membershipId: "membership-1",
      membershipStatus: "active",
      membershipVersion: 2,
      roles: ["member"],
    };
    const database = sessionStatementDatabase({
      version: 2,
      revokedAt: null,
      startedAt: new Date(Date.now() - 7_201_000).toISOString(),
      lastActivityAt: new Date(Date.now() - 3_601_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      runChanges: 0,
    });

    await expect(
      establishApplicationSession({
        issuer: "https://idp.example.com",
        audience: "https://api.example.com",
        database,
        browserIdleSeconds: 3600,
        browserMaxSeconds: 7200,
      }, identity),
    ).rejects.toBeInstanceOf(AuthenticationError);
  });
});

async function verifierFixture(alg = "ES256") {
  const signing = await generateKeyPair(alg);
  const dpop = await generateKeyPair("ES256");
  const key = { ...await exportJWK(signing.publicKey), alg, kid: "access-key", use: "sig" };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [key] })));
  const verifier = createTokenVerifier({
    issuer: "https://idp.example.com",
    audience: "https://api.example.com",
    // The verifier caches signing keys by JWKS URL; don't reuse a previous test's key.
    jwksUrl: `https://idp.example.com/jwks/${crypto.randomUUID()}`,
    database: replayDatabase(),
  });
  return { verifier, signing, dpop, dpopJwk: await exportJWK(dpop.publicKey) };
}

function replayDatabase(): D1Database {
  const reserved = new Set<string>();
  return {
    prepare() {
      return {
        bind(key: string) {
          return {
            async run() {
              if (reserved.has(key)) return { meta: { changes: 0 } };
              reserved.add(key);
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function sessionDatabase(options: {
  version: number;
  revokedAt: string | null;
  lastActivityAt: string;
}): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind() {
          if (sql.includes("FROM membership")) {
            return {
              async first() {
                return {
                  id: "membership-1",
                  status: "active",
                  rolesJson: '["member"]',
                  version: options.version,
                };
              },
            };
          }
          if (sql.includes("FROM app_session")) {
            return {
              async first() {
                return {
                  id: "application-session",
                  startedAt: new Date(Date.now() - 60_000).toISOString(),
                  lastActivityAt: options.lastActivityAt,
                  expiresAt: new Date(Date.now() + 300_000).toISOString(),
                  membershipVersion: options.version,
                  revokedAt: options.revokedAt,
                };
              },
            };
          }
          return {
            async run() {
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function sessionStatementDatabase(options: {
  version: number;
  revokedAt: string | null;
  startedAt: string;
  lastActivityAt: string;
  expiresAt: string;
  runChanges?: number;
  onRun?: (sql: string) => void;
}): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind() {
          if (sql.includes("FROM membership")) {
            return {
              async first() {
                return {
                  id: "membership-1",
                  status: "active",
                  rolesJson: '["member"]',
                  version: options.version,
                };
              },
            };
          }
          if (sql.includes("FROM app_session")) {
            return {
              async first() {
                return {
                  id: "application-session",
                  startedAt: options.startedAt,
                  lastActivityAt: options.lastActivityAt,
                  expiresAt: options.expiresAt,
                  membershipVersion: options.version,
                  revokedAt: options.revokedAt,
                };
              },
            };
          }
          return {
            async run() {
              options.onRun?.(sql);
              return { meta: { changes: options.runChanges ?? 1 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

async function accessToken(
  privateKey: CryptoKey | Uint8Array,
  dpopJwk: JsonWebKey,
  membership: {
    membershipId: string | null;
    membershipStatus: string;
    membershipVersion: number;
    roles: string[];
  },
  audience = "https://api.example.com",
  options: {
    algorithm?: string;
    issuer?: string;
    typ?: string;
    expirationTime?: string;
    emailVerified?: boolean;
  } = {},
) {
  return new SignJWT({
    email: "member@example.com",
    email_verified: options.emailVerified !== false,
    name: "Member One",
    cnf: { jkt: await deriveDpopJkt(dpopJwk) },
    sid: "idp-session",
    scope: "openid profile email",
    membership_id: membership.membershipId,
    membership_status: membership.membershipStatus,
    membership_version: membership.membershipVersion,
    roles: membership.roles,
  })
    .setProtectedHeader({
      alg: options.algorithm ?? "ES256",
      typ: options.typ ?? "at+jwt",
      kid: "access-key",
    })
    .setIssuer(options.issuer ?? "https://idp.example.com")
    .setAudience(audience)
    .setSubject("subject-1")
    .setIssuedAt()
    .setExpirationTime(options.expirationTime ?? "5m")
    .sign(privateKey);
}

async function dpopProof(
  privateKey: CryptoKey,
  jwk: JsonWebKey,
  method: string,
  url: string,
  accessToken: string | undefined,
  jti: string,
) {
  const payload: Record<string, string | number> = {
    htm: method,
    htu: url,
    jti,
    iat: Math.floor(Date.now() / 1000),
  };
  if (accessToken !== undefined) {
    payload.ath = await deriveDpopAth(accessToken);
  }
  return new SignJWT(payload)
    .setProtectedHeader({
      alg: "ES256",
      typ: "dpop+jwt",
      jwk,
    })
    .setIssuedAt()
    .sign(privateKey);
}

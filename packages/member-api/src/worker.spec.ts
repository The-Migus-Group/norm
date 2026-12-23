import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  StaleMembershipVersionError,
  type VerifiedIdentity,
} from "./auth.js";
import { signInternalRequest } from "./internal-identity.js";
import {
  createApp,
  readAdminRoles,
  requireDelegateAdmin,
  requireTenantAdmin,
  type AppBindings,
} from "./worker.js";

interface MockDatabase {
  prepare: D1Database["prepare"];
}

function env(database: MockDatabase): AppBindings {
  return {
    APP_DB: database as D1Database,
    BUILD_VERSION: "development",
    ENVIRONMENT: "development",
    IDP_ISSUER: "http://localhost:8791",
    IDP_CLIENT_ID: "local-web-client",
    TENANT_ID: "local",
    TENANT_NAME: "Norm Local",
    ENTITY_COLLECTIONS_JSON: "{}",
    MEMBER_API_ORIGIN: "http://localhost:8787",
    PUBLIC_APP_ORIGIN: "http://localhost:5173",
    SESSION_ACCESS_SECONDS: "900",
    SESSION_REFRESH_SECONDS: "2592000",
    SESSION_IDLE_SECONDS: "43200",
    SESSION_MAX_SECONDS: "604800",
    ALLOWED_ORIGINS: "http://localhost:5173",
    MEMBER_API_IP_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    MEMBER_API_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    CONTACT_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
    AUDIENCE_RATE_LIMIT: {
      async limit() {
        return { success: true };
      },
    } as RateLimit,
  };
}

function identity(): VerifiedIdentity {
  return {
    sub: "subject-1",
    email: "member@example.com",
    name: "Member One",
  };
}

function resolvedPerson() {
  return {
    id: "person-1",
    issuer: "http://localhost:8791",
    tenantId: "local",
    displayName: "Member One",
    status: "active" as const,
    mergedIntoId: null,
    attributesJson: "{}",
    source: "idp",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    erasedAt: null,
  };
}

describe("member API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports the deployed build version", async () => {
    const app = createApp();
    const response = await app.request(
      "http://localhost:8787/healthz",
      undefined,
      env({ prepare: vi.fn() }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      environment: "development",
      version: "development",
    });

  });

  it("rejects an oversized public JSON body with 413", async () => {
    const app = createApp();
    const response = await app.request(
      "http://localhost:8787/v1/contact",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "20000",
        },
        body: "x".repeat(20_000),
      },
      env({ prepare: vi.fn() }),
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
  });

  it("returns membership claims only to an authenticated internal caller", async () => {
      const secret = "0123456789abcdef0123456789abcdef";
      const database = {
        prepare: vi.fn().mockReturnValue({
          bind: vi.fn().mockReturnValue({
            first: vi.fn().mockResolvedValue({
              id: "membership-1",
              status: "active",
              rolesJson: '["member","tenant_admin"]',
              version: 4,
            }),
          }),
        }),
      };
      const app = createApp();
      const path = "/internal/v1/entitlements/subject-1";
      const unauthenticated = await app.request(
        `http://localhost:8787${path}`,
        undefined,
        {
          ...env(database),
          INTERNAL_IDENTITY_SECRET: secret,
        },
      );
      expect(unauthenticated.status).toBe(401);

      const issuedAt = String(Date.now());
      const signature = await signInternalRequest(
        "GET",
        path,
        issuedAt,
        base64Url(await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(""),
        )),
        secret,
      );
      const authorized = await app.request(
        `http://localhost:8787${path}`,
        {
          headers: {
            "X-Norm-Internal-Timestamp": issuedAt,
            "X-Norm-Internal-Signature": signature,
          },
        },
        {
          ...env(database),
          INTERNAL_IDENTITY_SECRET: secret,
        },
      );
      expect(authorized.status).toBe(200);
      await expect(authorized.json()).resolves.toEqual({
        membership_id: "membership-1",
        membership_status: "active",
        membership_version: 4,
        roles: ["member", "tenant_admin"],
      });
  });

  it("requires the tenant SCIM bearer credential", async () => {
      const app = createApp();
      const scimEnv = {
        ...env({ prepare: vi.fn() }),
        SCIM_BEARER_TOKEN: "scim-token-scim-token-scim-token",
      };

      const unauthorized = await app.request(
        "http://localhost:8787/scim/v2/ServiceProviderConfig",
        undefined,
        scimEnv,
      );
      expect(unauthorized.status).toBe(401);

      const authorized = await app.request(
        "http://localhost:8787/scim/v2/ServiceProviderConfig",
        {
          headers: {
            Authorization: "Bearer scim-token-scim-token-scim-token",
          },
        },
        scimEnv,
      );
      expect(authorized.status).toBe(200);
      await expect(authorized.json()).resolves.toMatchObject({
        filter: { supported: true },
        patch: { supported: true },
      });

  });

  function base64Url(value: ArrayBuffer): string {
    let binary = "";
    for (const byte of new Uint8Array(value)) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  }

  it("recognizes tenant and delegate admin roles only for active memberships", async () => {
    const rows = [
      {
        id: "member-tenant",
        subject: "subject-tenant",
        email: "tenant@example.com",
        displayName: "Tenant Admin",
        status: "active",
        rolesJson: '["member","tenant_admin"]',
      },
      {
        id: "member-delegate",
        subject: "subject-delegate",
        email: "delegate@example.com",
        displayName: "Delegate Admin",
        status: "active",
        rolesJson: '["member","delegate_admin"]',
      },
    ];
    const database = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockImplementation((_issuer: string, subject: string) => ({
          first: vi.fn().mockResolvedValue(
            rows.find((row) => row.subject === subject) ?? null,
          ),
        })),
      }),
    };

    await expect(readAdminRoles(database as unknown as D1Database, "https://idp.example.com", {
      sub: "subject-tenant",
    })).resolves.toEqual(["member", "tenant_admin"]);
    await expect(readAdminRoles(database as unknown as D1Database, "https://idp.example.com", {
      sub: "subject-delegate",
    })).resolves.toEqual(["member", "delegate_admin"]);
  });

  it("allows delegate admins but not tenant_admin role assignment", async () => {
    const rows = [
      {
        id: "member-delegate",
        subject: "subject-delegate",
        email: "delegate@example.com",
        displayName: "Delegate",
        status: "active",
        rolesJson: '["member","delegate_admin"]',
      },
    ];
    const database = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue(rows[0]),
        }),
      }),
    };

    await expect(requireTenantAdmin(database as unknown as D1Database, "https://idp.example.com", {
      sub: "subject-delegate",
    })).rejects.toBeInstanceOf(Error);
    await expect(requireDelegateAdmin(database as unknown as D1Database, "https://idp.example.com", {
      sub: "subject-delegate",
    })).resolves.toEqual(["member", "delegate_admin"]);
  });

  it("blocks delegate administrators from modifying privileged identities", async () => {
    const rows = {
      "subject-1": {
        id: "member-delegate",
        subject: "subject-1",
        email: "delegate@example.com",
        displayName: "Delegate",
        status: "active",
        rolesJson: '["member","delegate_admin"]',
        version: 1,
      },
      "privileged-subject": {
        id: "member-tenant",
        subject: "privileged-subject",
        email: "tenant@example.com",
        displayName: "Tenant",
        status: "active",
        rolesJson: '["member","tenant_admin"]',
        version: 1,
      },
    };
    const database = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockImplementation((_issuer: string, subject: string) => ({
          first: vi.fn().mockResolvedValue(
            rows[subject as keyof typeof rows] ?? null,
          ),
        })),
      }),
    };
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/admin/identities/privileged-subject",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "takeover@example.com" }),
      },
      env(database),
    );

    expect(response.status).toBe(403);
  });

  it("uses the API origin for administrator session ownership queries", async () => {
    let sessionIssuer: unknown;
    const database = {
      prepare: vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockImplementation((...values: unknown[]) => {
          if (sql.includes("FROM app_session")) sessionIssuer = values[0];
          return {
            first: vi.fn().mockResolvedValue(
              sql.includes("FROM membership")
                ? {
                    id: "member-tenant",
                    subject: "subject-1",
                    email: "tenant@example.com",
                    displayName: "Tenant",
                    status: "active",
                    rolesJson: '["member","tenant_admin"]',
                    version: 1,
                  }
                : null,
            ),
            all: vi.fn().mockResolvedValue({ results: [] }),
          };
        }),
      })),
    };
    const app = createApp({ verifier: async () => identity() });
    const response = await app.request(
      "http://localhost:8787/v1/admin/sessions",
      undefined,
      {
        ...env(database),
        MEMBER_API_ORIGIN: "https://api.example.com",
      },
    );

    expect(response.status).toBe(200);
    expect(sessionIssuer).toBe("https://api.example.com");
  });

  it("returns an active membership for a verified bearer token", async () => {
    const first = vi.fn().mockResolvedValue({
      id: "member-1",
      subject: "subject-1",
      email: "member@example.com",
      displayName: "Member One",
      status: "active",
      rolesJson: '["member"]',
    });
    const database = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({ first }),
      }),
    };
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/membership/me",
      { headers: { Authorization: "Bearer token" } },
      env(database),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "member-1",
      subject: "subject-1",
      email: "member@example.com",
      displayName: "Member One",
      status: "active",
      roles: ["member"],
    });
  });

  it("does not query D1 for an unauthenticated request", async () => {
    const prepare = vi.fn();
    const app = createApp({
      verifier: async () => {
        throw new AuthenticationError();
      },
    });

    const response = await app.request(
      "http://localhost:8787/v1/membership/me",
      {},
      env({ prepare }),
    );

    expect(response.status).toBe(401);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("returns a pending application as the caller's current membership", async () => {
    const database = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue(
            sql.includes("FROM membership_application")
              ? {
                  id: "application-1",
                  subject: "subject-1",
                  email: "member@example.com",
                  payloadJson: JSON.stringify({
                    firstName: "Member",
                    lastName: "One",
                  }),
                  status: "pending",
                }
              : null,
          ),
        })),
      })),
    };
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/membership/me",
      undefined,
      env(database as unknown as MockDatabase),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "application-1",
      subject: "subject-1",
      email: "member@example.com",
      displayName: "Member One",
      status: "pending",
      roles: [],
      version: 0,
    });
  });

  it("shows a pending applicant's submitted name when the identity name is blank", async () => {
    // A magic-link sign-in creates the identity with an empty name, which is
    // not a null one, so the submitted name must still be the one shown.
    const database = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn(() => ({
          first: vi.fn().mockResolvedValue(
            sql.includes("FROM membership_application")
              ? {
                  id: "application-1",
                  subject: "subject-1",
                  email: "member@example.com",
                  identityDisplayName: "   ",
                  payloadJson: JSON.stringify({ firstName: "Member", lastName: "One" }),
                  status: "pending",
                }
              : null,
          ),
        })),
      })),
    };
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/membership/me",
      undefined,
      env(database as unknown as MockDatabase),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ displayName: "Member One" });
  });

  it("returns a refreshable error for a stale membership snapshot", async () => {
    const app = createApp({
      verifier: async () => {
        throw new StaleMembershipVersionError();
      },
    });

    const response = await app.request(
      "http://localhost:8787/v1/membership/me",
      undefined,
      env({ prepare: vi.fn() }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({
      error: "stale_membership_version",
      message: "The access token membership version does not match current state.",
    });
  });

  it("rejects malformed, wrong-content-type, and oversized application bodies", async () => {
    const prepare = vi.fn();
    const app = createApp({ verifier: async () => identity() });
    const baseUrl = "http://localhost:8787/v1/membership/applications";

    const wrongType = await app.request(
      baseUrl,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      },
      env({ prepare }),
    );
    expect(wrongType.status).toBe(400);

    const malformed = await app.request(
      baseUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      },
      env({ prepare }),
    );
    expect(malformed.status).toBe(400);

    const oversized = await app.request(
      baseUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(16_385),
        },
        body: "{}",
      },
      env({ prepare }),
    );
    expect(oversized.status).toBe(413);
  });

  it("accepts a membership application when the optional chapter is empty", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const database = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => {
            if (sql.includes("INSERT INTO membership_application")) {
              return { id: "application-1" };
            }
            return null;
          }),
        })),
      })),
      batch: vi.fn().mockResolvedValue([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]),
    } as unknown as MockDatabase;
    const app = createApp({
      verifier: async () => identity(),
      resolvePersonForIdentity: async () => resolvedPerson(),
    });

    const response = await app.request(
      "http://localhost:8787/v1/membership/applications",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: "Member",
          lastName: "One",
          email: "member@example.com",
          country: "Canada",
          state: "",
          employer: "",
          primaryAffiliation: "",
          affiliations: [],
          jobBoardEmail: false,
          newsletterRequested: false,
          directoryListing: false,
          termsAccepted: true,
          privacyAccepted: true,
        }),
      },
      {
        ...env(database),
        INTERNAL_IDENTITY_SECRET: "0123456789abcdef0123456789abcdef",
      },
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
      ),
      status: "pending",
    });
  });

  it("returns an explicit conflict for an existing pending application", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const database = {
      prepare: vi.fn((sql: string) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => {
            if (sql.includes("FROM membership_application")) {
              return { id: "application-1", status: "pending" };
            }
            return null;
          }),
        })),
      })),
    } as unknown as MockDatabase;
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/membership/applications",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: "Member",
          lastName: "One",
          email: "member@example.com",
          country: "Canada",
          primaryAffiliation: "",
          affiliations: [],
          jobBoardEmail: false,
          newsletterRequested: false,
          directoryListing: false,
          termsAccepted: true,
          privacyAccepted: true,
        }),
      },
      {
        ...env(database),
        INTERNAL_IDENTITY_SECRET: "0123456789abcdef0123456789abcdef",
      },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "application_already_pending",
    });
  });

  it("fail-closes the application endpoint when rate limiting is unavailable", async () => {
    const app = createApp({ verifier: async () => identity() });
    const response = await app.request(
      "http://localhost:8787/v1/membership/applications",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      {
        ...env({ prepare: vi.fn() }),
        MEMBER_API_IP_RATE_LIMIT: undefined,
      },
    );

    expect(response.status).toBe(503);
  });

  it("returns 429 when the application IP limit is exceeded", async () => {
    const app = createApp({ verifier: async () => identity() });
    const response = await app.request(
      "http://localhost:8787/v1/membership/applications",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      {
        ...env({ prepare: vi.fn() }),
        MEMBER_API_IP_RATE_LIMIT: {
          async limit() {
            return { success: false };
          },
        } as RateLimit,
      },
    );

    expect(response.status).toBe(429);
  });

  it("does not let a delegate administrator change a privileged member", async () => {
    const rows = [
      {
        id: "member-delegate",
        subject: "delegate-subject",
        email: "delegate@example.com",
        displayName: "Delegate",
        status: "active",
        rolesJson: '["member","delegate_admin"]',
      },
      {
        id: "member-root",
        subject: "root-subject",
        email: "root@example.com",
        displayName: "Root",
        status: "active",
        rolesJson: '["member","tenant_admin"]',
      },
    ];
    const database = {
      prepare: vi.fn().mockImplementation(() => ({
        bind: vi.fn().mockImplementation((_issuer: string, subject: string) => ({
          first: vi.fn().mockResolvedValue(
            rows.find((row) => row.subject === subject) ?? null,
          ),
        })),
      })),
    };
    const app = createApp({
      verifier: async () => ({
        sub: "delegate-subject",
        norm_audience: "local-web-client",
      }),
    });

    const response = await app.request(
      "http://localhost:8787/v1/admin/members/root-subject",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "disabled" }),
      },
      env(database),
    );

    expect(response.status).toBe(403);
  });

  it("rejects malformed administrative JSON as a bad request", async () => {
    const database = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue({
            id: "member-root",
            subject: "subject-1",
            email: "root@example.com",
            displayName: "Root",
            status: "active",
            rolesJson: '["member","tenant_admin"]',
          }),
        }),
      }),
    };
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/admin/session-policy",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: "{",
      },
      env(database),
    );

    expect(response.status).toBe(400);
  });

  it("rejects server token policy changes without a deployment", async () => {
    const database = {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({
          first: vi.fn().mockResolvedValue({
            id: "member-root",
            subject: "subject-1",
            email: "root@example.com",
            displayName: "Root",
            status: "active",
            rolesJson: '["member","tenant_admin"]',
          }),
        }),
      }),
    };
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/admin/session-policy",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accessTokenSeconds: 1800,
          refreshTokenSeconds: 2_592_000,
          browserIdleSeconds: 43_200,
          browserMaxSeconds: 604_800,
        }),
      },
      env(database),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "idp_policy_deployment_required",
    });
  });

  it("revokes the current application authorization session", async () => {
    const run = vi.fn().mockResolvedValue({ meta: { changes: 1 } });
    const prepare = vi.fn().mockReturnValue({
      bind: vi.fn().mockReturnValue({ run }),
    });
    const app = createApp({
      verifier: async () => ({
        ...identity(),
        authorizationSessionId: "application-session",
      }),
    });

    const response = await app.request(
      "http://localhost:8787/v1/account/logout",
      {
        method: "POST",
        headers: { Authorization: "Bearer access-token" },
      },
      env({ prepare }),
    );

    expect(response.status).toBe(204);
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("administrative identity boundaries", () => {
  const secret = "0123456789abcdef0123456789abcdef";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function member(subject: string, roles: string[], id = `member-${subject}`) {
    return {
      id,
      subject,
      email: `${subject}@example.com`,
      displayName: subject,
      status: "active",
      rolesJson: JSON.stringify(roles),
      version: 1,
      externalId: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
  }

  function memberDatabase(
    members: Array<ReturnType<typeof member>>,
    audit: unknown[] = [],
  ) {
    const writes: string[] = [];
    const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE)\b/iu.test(sql);
    const database = {
      prepare: vi.fn((sql: string) => ({
        bind: (...values: unknown[]) => ({
          first: async () => {
            if (isWrite(sql)) writes.push(sql);
            if (!sql.includes("FROM membership")) return null;
            const key = sql.includes("identityEmail = ?")
              ? "email"
              : sql.includes("AND id = ?")
                ? "id"
                : "subject";
            return members.find((row) => row[key] === values[1]) ?? null;
          },
          all: async () => ({
            results: sql.includes("FROM admin_audit")
              ? audit
              : sql.includes("identityEmail = ? OR externalId = ?")
                ? members.filter((row) =>
                  row.email === values[1] || row.externalId === values[2]
                )
                : members,
          }),
          run: async () => {
            writes.push(sql);
            return { success: true, meta: { changes: 1 } };
          },
        }),
      })),
    };
    return { database: database as unknown as MockDatabase, writes };
  }

  function testEnv(database: MockDatabase) {
    return {
      ...env(database),
      INTERNAL_IDENTITY_SECRET: secret,
      SCIM_BEARER_TOKEN: "scim-token-scim-token-scim-token",
    };
  }

  it("does not let delegates choose or read directory bindings", async () => {
    const { database } = memberDatabase([
      member("subject-1", ["member", "delegate_admin"]),
      member("subject-2", ["member"]),
    ]);
    const fetchMock = vi.fn(async () => Response.json({
      id: "new-subject",
      email: "new@example.com",
      name: "New",
      externalId: "entra-existing",
      active: true,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const app = createApp({
      verifier: async () => identity(),
      resolvePersonForIdentity: async () => resolvedPerson(),
    });
    const request = (body: unknown) => app.request(
      "http://localhost:8787/v1/admin/identities",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      testEnv(database),
    );

    const bound = await request({
      email: "new@example.com",
      name: "New",
      externalId: "entra-victim-001",
    });
    expect(bound.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();

    const created = await request({ email: "new@example.com", name: "New" });
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toEqual({
      id: "new-subject",
      email: "new@example.com",
      name: "New",
      active: true,
    });

    const updated = await request({ email: "subject-2@example.com", name: "Two" });
    expect(updated.status).toBe(201);
    const sentBodies = fetchMock.mock.calls.map((call) =>
      JSON.parse(String((call as unknown as [string, RequestInit])[1].body))
    );
    // Delegates may not upsert an existing IdP user who has no membership.
    expect(sentBodies).toEqual([
      { email: "new@example.com", name: "New", active: true, createOnly: true },
      { email: "subject-2@example.com", name: "Two", active: true },
    ]);
  });

  it("returns a conflict when the IdP refuses to rebind an identity", async () => {
    const { database } = memberDatabase([member("subject-1", ["member", "tenant_admin"])]);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(
      { error: "identity_conflict" },
      { status: 409 },
    )));
    const app = createApp({ verifier: async () => identity() });

    const response = await app.request(
      "http://localhost:8787/v1/admin/identities",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "victim@example.com",
          name: "Victim",
          externalId: "entra-other",
        }),
      },
      testEnv(database),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "identity_conflict" });
  });

  it("does not let delegates change identities without a membership", async () => {
    const { database } = memberDatabase([member("subject-1", ["member", "delegate_admin"])]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const app = createApp({ verifier: async () => identity() });

    const patched = await app.request(
      "http://localhost:8787/v1/admin/identities/applicant-subject",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "attacker@example.com" }),
      },
      testEnv(database),
    );
    const sessions = await app.request(
      "http://localhost:8787/v1/admin/identities/applicant-subject/sessions",
      undefined,
      testEnv(database),
    );

    expect(patched.status).toBe(404);
    expect(sessions.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to disable the last active tenant administrator at the IdP", async () => {
    const { database, writes } = memberDatabase([
      member("subject-1", ["member", "tenant_admin"], "member-root"),
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const app = createApp({ verifier: async () => identity() });

    const patched = await app.request(
      "http://localhost:8787/v1/admin/identities/subject-1",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: false }),
      },
      testEnv(database),
    );
    const deprovisioned = await app.request(
      "http://localhost:8787/scim/v2/Users/member-root",
      {
        method: "DELETE",
        headers: { Authorization: "Bearer scim-token-scim-token-scim-token" },
      },
      testEnv(database),
    );
    const recreated = await app.request(
      "http://localhost:8787/v1/admin/identities",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "Subject-1@example.com",
          name: "Root",
          active: false,
        }),
      },
      testEnv(database),
    );
    const provisioned = await app.request(
      "http://localhost:8787/scim/v2/Users",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer scim-token-scim-token-scim-token",
          "Content-Type": "application/scim+json",
        },
        body: JSON.stringify({
          userName: "subject-1@example.com",
          active: false,
        }),
      },
      testEnv(database),
    );

    expect(patched.status).toBe(409);
    await expect(patched.json()).resolves.toEqual({
      error: "last_tenant_admin_required",
    });
    expect(deprovisioned.status).toBe(409);
    await expect(deprovisioned.json()).resolves.toMatchObject({
      scimType: "mutability",
    });
    expect(recreated.status).toBe(409);
    await expect(recreated.json()).resolves.toEqual({
      error: "last_tenant_admin_required",
    });
    expect(provisioned.status).toBe(409);
    await expect(provisioned.json()).resolves.toMatchObject({
      scimType: "mutability",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("shows audit directory bindings only to tenant administrators", async () => {
    const audit = [{
      id: "audit-1",
      actorSubject: "scim",
      action: "scim_user_deprovisioned",
      targetSubject: "target-subject",
      detailsJson: JSON.stringify({ externalId: "entra-1", active: false }),
      createdAt: "2026-01-01T00:00:00.000Z",
    }];
    const auditDetails = async (roles: string[]) => {
      const { database } = memberDatabase([member("subject-1", roles)], audit);
      const app = createApp({ verifier: async () => identity() });
      const response = await app.request(
        "http://localhost:8787/v1/admin/audit",
        undefined,
        testEnv(database),
      );
      expect(response.status).toBe(200);
      const body = await response.json() as { audit: Array<{ details: unknown }> };
      return body.audit[0]?.details;
    };

    await expect(auditDetails(["member", "delegate_admin"])).resolves.toEqual({
      active: false,
    });
    await expect(auditDetails(["member", "tenant_admin"])).resolves.toEqual({
      externalId: "entra-1",
      active: false,
    });
  });

  it("requires a verified email claim for membership applications", async () => {
    const { database, writes } = memberDatabase([]);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ active: true })));
    const app = createApp({ verifier: async () => ({ sub: "subject-1" }) });

    const response = await app.request(
      "http://localhost:8787/v1/membership/applications",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: "Member",
          lastName: "One",
          email: "chosen@example.com",
          country: "Canada",
          primaryAffiliation: "Calgary",
          affiliations: [],
          jobBoardEmail: false,
          newsletterRequested: false,
          directoryListing: false,
          termsAccepted: true,
          privacyAccepted: true,
        }),
      },
      testEnv(database),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "email_mismatch" });
    expect(writes).toEqual([]);
  });
});

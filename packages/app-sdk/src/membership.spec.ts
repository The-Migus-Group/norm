import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { MembershipClient } from "./membership.js";
import { OidcBrowserClient } from "./oidc.js";
import type { ApiClient } from "./api-client.js";

interface MockApiClient extends ApiClient {
  get: Mock;
  post: Mock;
  patch: Mock;
  delete: Mock;
}

function mockApi(): MockApiClient {
  return {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  } as unknown as MockApiClient;
}

describe("MembershipClient", () => {
  let api: MockApiClient;
  let client: MembershipClient;

  beforeEach(() => {
    api = mockApi();
    client = new MembershipClient(api as unknown as ApiClient);
  });

  it("routes member endpoints to the API client", async () => {
    api.get.mockResolvedValue({ id: "m1", status: "active" });
    api.post.mockResolvedValue({ id: "a1", status: "pending" });
    api.patch.mockResolvedValue({ email: "member@example.com" });

    await expect(client.current()).resolves.toEqual({ id: "m1", status: "active" });
    expect(api.get).toHaveBeenCalledWith("/v1/membership/me");

    await client.apply({
      firstName: "A",
      lastName: "B",
      email: "member@example.com",
      country: "US",
      primaryAffiliation: "x",
      affiliations: ["x"],
      jobBoardEmail: false,
      newsletterRequested: false,
      directoryListing: false,
      termsAccepted: true,
      privacyAccepted: true,
    } as never);
    expect(api.post).toHaveBeenCalledWith(
      "/v1/membership/applications",
      expect.objectContaining({ firstName: "A" }),
      { auth: "required" },
    );

    await client.account();
    expect(api.get).toHaveBeenLastCalledWith("/v1/account/me");

    await client.updateAccount({ preferredName: "Updated" });
    expect(api.patch).toHaveBeenLastCalledWith("/v1/account/me", { preferredName: "Updated" });

    await client.requestDeletion();
    expect(api.post).toHaveBeenLastCalledWith("/v1/account/me/deletion-request");

    await client.logoutApplicationSession();
    expect(api.post).toHaveBeenLastCalledWith("/v1/account/logout");

    await client.sessionPolicy();
    expect(api.get).toHaveBeenLastCalledWith("/v1/session-policy");

    await client.updateSessionPolicy({
      accessTokenSeconds: 900,
      refreshTokenSeconds: 2_592_000,
      browserIdleSeconds: 43_200,
      browserMaxSeconds: 604_800,
    });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/session-policy",
      {
        accessTokenSeconds: 900,
        refreshTokenSeconds: 2_592_000,
        browserIdleSeconds: 43_200,
        browserMaxSeconds: 604_800,
      },
    );
  });

  it("sends directory listing consent through the account and application routes", async () => {
    api.patch.mockResolvedValue({ directoryListing: true });
    api.post.mockResolvedValue({ id: "a1", status: "pending" });

    await client.updateAccount({ directoryListing: true });
    expect(api.patch).toHaveBeenLastCalledWith("/v1/account/me", { directoryListing: true });

    // Withdrawing consent is the same route with an explicit false.
    await client.updateAccount({ directoryListing: false });
    expect(api.patch).toHaveBeenLastCalledWith("/v1/account/me", { directoryListing: false });

    // An application states the choice explicitly; the SDK never invents one.
    await client.apply({
      firstName: "A",
      lastName: "B",
      email: "member@example.com",
      country: "CA",
      jobBoardEmail: false,
      newsletterRequested: true,
      newsletterListId: "weekly",
      directoryListing: true,
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/membership/applications",
      expect.objectContaining({
        directoryListing: true,
        newsletterRequested: true,
        newsletterListId: "weekly",
      }),
      { auth: "required" },
    );
  });

  it("exports the member's own data and records privacy preferences", async () => {
    api.get.mockResolvedValue({ exportedAt: "2026-12-11T20:54:00.000Z", subject: "s1" });
    api.patch.mockResolvedValue({
      globalPrivacyControl: true, doNotSellOrShare: false, marketingConsent: false,
      preferredName: "Not part of the privacy result",
    });

    await client.exportData();
    expect(api.get).toHaveBeenLastCalledWith("/v1/account/me/export");

    // Only the supplied preferences are sent, and only preferences come back.
    const preferences = await client.updatePrivacy({ globalPrivacyControl: true });
    expect(api.patch).toHaveBeenLastCalledWith("/v1/account/me", { globalPrivacyControl: true });
    expect(preferences).toEqual({
      globalPrivacyControl: true, doNotSellOrShare: false, marketingConsent: false,
    });
    expect(preferences).not.toHaveProperty("preferredName");
  });

  it("builds admin list queries with filters", async () => {
    api.get.mockResolvedValue({ nextCursor: null, members: [] });

    await client.adminMembers({ status: "active", role: "member", limit: 10, cursor: "abc", q: "jo" });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/members?status=active&role=member&limit=10&cursor=abc&q=jo",
    );

    await client.adminApplications({ status: "rejected" });
    expect(api.get).toHaveBeenLastCalledWith("/v1/admin/applications?status=rejected");

    await client.adminAudit({ action: "member.update", targetSubject: "sub-1" });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/audit?action=member.update&targetSubject=sub-1",
    );

    await client.adminSessions({ targetSubject: "sub-2" });
    expect(api.get).toHaveBeenLastCalledWith("/v1/admin/sessions?targetSubject=sub-2");

    await client.adminMembers();
    expect(api.get).toHaveBeenLastCalledWith("/v1/admin/members");
  });

  it("sends member filters to the server", async () => {
    api.get.mockResolvedValue({ nextCursor: null, members: [] });

    await client.adminMembers({
      status: "expired",
      country: "Canada",
      state: "Alberta",
    });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/members?status=expired&country=Canada&state=Alberta",
    );
  });

  it("builds member directory list queries", async () => {
    api.get.mockResolvedValue({ nextCursor: null, members: [] });

    await client.members({
      limit: 20,
      cursor: "abc",
      q: "Alice",
      country: "Canada",
      state: "Alberta",
      primaryAffiliation: "Calgary",
    });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/members?limit=20&cursor=abc&q=Alice&country=Canada&state=Alberta&primaryAffiliation=Calgary",
    );

    await client.members();
    expect(api.get).toHaveBeenLastCalledWith("/v1/members");
  });

  it("loads directory facets and admin status totals", async () => {
    api.get.mockResolvedValue({});

    await client.memberFacets("country");
    expect(api.get).toHaveBeenLastCalledWith("/v1/members/facets?field=country");

    await client.adminMemberSummary();
    expect(api.get).toHaveBeenLastCalledWith("/v1/admin/members/summary");
  });

  it("sends admin mutations to encoded endpoints", async () => {
    api.patch.mockResolvedValue({});
    api.post.mockResolvedValue({});
    api.delete.mockResolvedValue(undefined as never);

    await client.adminUpdateMember("sub/1", { status: "active", roles: ["member"] });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/members/sub%2F1",
      { status: "active", roles: ["member"] },
    );

    await client.adminUpdateApplication("app-1", "approved");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/applications/app-1",
      { status: "approved" },
    );

    await client.adminRevokeSession("session-1");
    expect(api.delete).toHaveBeenLastCalledWith("/v1/admin/sessions/session-1");
  });

  it("edits profile fields and deletes members through encoded endpoints", async () => {
    api.patch.mockResolvedValue({ subject: "sub/1" });
    api.delete.mockResolvedValue(undefined as never);

    await client.adminUpdateMember("sub/1", {
      country: "Canada",
      state: "Alberta",
      employer: "Norm",
      primaryAffiliation: "Calgary",
    });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/members/sub%2F1",
      {
        country: "Canada",
        state: "Alberta",
        employer: "Norm",
        primaryAffiliation: "Calgary",
      },
    );

    await client.adminDeleteMember("sub/1");
    expect(api.delete).toHaveBeenLastCalledWith("/v1/admin/members/sub%2F1");
  });

  it("edits an application payload without sending its status or email", async () => {
    api.patch.mockResolvedValue({ id: "app-1" });

    await client.adminEditApplication("app/1", { firstName: "Corrected", state: "Ontario" });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/applications/app%2F1",
      { firstName: "Corrected", state: "Ontario" },
    );
  });

  it("exposes identity and passkey administration", async () => {
    api.post.mockResolvedValue({ id: "id-1", active: true });
    api.patch.mockResolvedValue({ active: false });
    api.get.mockResolvedValue({ sessions: [] });
    api.delete.mockResolvedValue({ revoked: 2 } as never);

    await client.adminCreateIdentity({ email: "member@example.com", name: "Member" });
    expect(api.post).toHaveBeenLastCalledWith("/v1/admin/identities", {
      email: "member@example.com",
      name: "Member",
    });

    await client.adminUpdateIdentity("sub-1", { active: false });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/identities/sub-1",
      { active: false },
    );

    await client.adminIdentitySessions("sub-1");
    expect(api.get).toHaveBeenLastCalledWith("/v1/admin/identities/sub-1/sessions");

    await client.adminRevokeIdentitySessions("sub-1");
    expect(api.delete).toHaveBeenLastCalledWith("/v1/admin/identities/sub-1/sessions");

    await client.adminIdentityPasskeys("sub-1");
    expect(api.get).toHaveBeenLastCalledWith("/v1/admin/identities/sub-1/passkeys");

    await client.adminRevokeIdentityPasskey("sub-1", "pk-1");
    expect(api.delete).toHaveBeenLastCalledWith(
      "/v1/admin/identities/sub-1/passkeys/pk-1",
    );
  });
});

describe("OidcBrowserClient import side", () => {
  it("can be constructed for smoke completeness", () => {
    expect(
      new OidcBrowserClient({
        issuer: "https://idp.example",
        clientId: "c",
        redirectUri: "https://app.example/callback",
        storage: new Map() as unknown as Storage,
      } as never),
    ).toBeInstanceOf(OidcBrowserClient);
  });
});

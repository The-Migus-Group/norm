import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ApiClient } from "./api-client.js";
import { RelationshipsClient } from "./relationships.js";

interface MockApiClient extends ApiClient {
  get: Mock;
  post: Mock;
  patch: Mock;
}

function mockApi(): MockApiClient {
  return {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
  } as unknown as MockApiClient;
}

describe("RelationshipsClient", () => {
  let api: MockApiClient;
  let client: RelationshipsClient;

  beforeEach(() => {
    api = mockApi();
    client = new RelationshipsClient(api);
  });

  it("keeps public newsletter and event enrollment unauthenticated", async () => {
    api.post.mockResolvedValue({ status: "accepted" });
    await client.subscribe({
      email: "person@example.com",
      listId: "weekly",
      consent: true,
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions",
      expect.objectContaining({ consent: true }),
      { auth: "none" },
    );
    await client.unsubscribe({
      email: "person@example.com",
      listId: "weekly",
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions/unsubscribe",
      expect.objectContaining({ listId: "weekly" }),
      { auth: "none" },
    );

    await client.registerForEvent("annual meeting", {
      email: "person@example.com",
      attendeeCount: 2,
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/events/annual%20meeting/registrations",
      expect.objectContaining({ attendeeCount: 2 }),
      { auth: "none" },
    );
  });

  it("exposes authenticated person history and admin relationship workflows", async () => {
    api.get.mockResolvedValue({ people: [], totalCount: 0, nextCursor: null });
    api.post.mockResolvedValue({ id: "created" });
    api.patch.mockResolvedValue({ id: "updated" });

    await client.me();
    expect(api.get).toHaveBeenLastCalledWith("/v1/people/me");

    await client.adminList({ relationType: "donor", limit: 10 });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/people?relationType=donor&limit=10",
    );

    await client.adminCreateRelationship("person-1", {
      relationType: "donor",
      entityCollection: "campaigns",
      entityId: "spring-fund",
      status: "active",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/people/person-1/relationships",
      {
        relationType: "donor",
        entityCollection: "campaigns",
        entityId: "spring-fund",
        status: "active",
      },
    );

    await client.adminReconcilePayment("payment-1", {
      personId: "person-1",
    });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/payments/payment-1",
      { personId: "person-1" },
    );
  });
});

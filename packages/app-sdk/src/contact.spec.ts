import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ApiClient } from "./api-client.js";
import { ContactClient } from "./contact.js";

interface MockApiClient extends ApiClient {
  get: Mock;
  post: Mock;
  patch: Mock;
  put: Mock;
  delete: Mock;
}

function mockApi(): MockApiClient {
  return {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  } as unknown as MockApiClient;
}

describe("ContactClient", () => {
  let api: MockApiClient;
  let client: ContactClient;

  beforeEach(() => {
    api = mockApi();
    client = new ContactClient(api);
  });

  it("keeps public contact calls unauthenticated", async () => {
    api.get.mockResolvedValue({ subjects: [] });
    api.post.mockResolvedValue({ id: "contact-1", status: "accepted" });

    await client.subjects();
    expect(api.get).toHaveBeenCalledWith(
      "/v1/contact/subjects",
      { auth: "none" },
    );

    await client.submit({
      subject: "sponsorship",
      name: "Person One",
      email: "person@example.com",
      message: "Please contact me.",
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenCalledWith(
      "/v1/contact",
      expect.objectContaining({ subject: "sponsorship" }),
      { auth: "none" },
    );
  });

  it("routes tenant-admin configuration calls", async () => {
    api.get.mockResolvedValue({ routes: [] });
    api.patch.mockResolvedValue({ subject: "events" });
    api.put.mockResolvedValue({ routes: [] });
    api.delete.mockResolvedValue({ routes: [] });

    await client.adminRoutes();
    expect(api.get).toHaveBeenCalledWith("/v1/admin/contact-routing");

    await client.adminUpdateRoute("events", {
      mode: "custom",
      recipients: ["events@example.com"],
    });
    expect(api.patch).toHaveBeenCalledWith(
      "/v1/admin/contact-routing/events",
      {
        mode: "custom",
        recipients: ["events@example.com"],
      },
    );

    const routes = [{
      subject: "partnerships",
      displayName: "Partnerships",
      mode: "tenant_contacts" as const,
    }];
    await client.adminReplaceRoutes(routes);
    expect(api.put).toHaveBeenCalledWith(
      "/v1/admin/contact-routing",
      { routes },
    );

    await client.adminResetRoutes();
    expect(api.delete).toHaveBeenCalledWith("/v1/admin/contact-routing");
  });
});

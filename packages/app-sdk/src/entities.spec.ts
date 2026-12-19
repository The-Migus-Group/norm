import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ApiClient } from "./api-client.js";
import { EntitiesClient } from "./entities.js";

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

describe("EntitiesClient", () => {
  let api: MockApiClient;
  let client: EntitiesClient;

  beforeEach(() => {
    api = mockApi();
    client = new EntitiesClient(api);
  });

  it("builds paginated collection queries and public requests", async () => {
    api.get.mockResolvedValue({ items: [], nextCursor: null });
    await client.list("jobs", {
      limit: 20,
      status: "published",
      sort: "-createdAt",
      cursor: "cursor",
      filters: {
        "data.workMode": "remote",
        "data.closes_gte": "2026-12-01",
      },
      auth: "none",
    });
    expect(api.get).toHaveBeenCalledWith(
      "/v1/collections/jobs?limit=20&cursor=cursor&status=published&sort=-createdAt&data.workMode=remote&data.closes_gte=2026-12-01",
      { auth: "none" },
    );
  });

  it("returns full mutation entities and sends optimistic versions", async () => {
    const record = { id: "job-1", version: 2 };
    api.post.mockResolvedValue(record);
    api.patch.mockResolvedValue(record);
    api.delete.mockResolvedValue(undefined);

    await client.create("jobs", { title: "Engineer" }, "draft");
    expect(api.post).toHaveBeenCalledWith("/v1/collections/jobs", {
      data: { title: "Engineer" },
      status: "draft",
    });

    await client.update("jobs", "job 1", { title: "Updated" }, 2);
    expect(api.patch).toHaveBeenCalledWith(
      "/v1/collections/jobs/job%201",
      { data: { title: "Updated" } },
      { headers: { "If-Match": 'W/"2"' } },
    );

    await client.delete("jobs", "job-1", {
      purge: true,
      expectedVersion: 2,
    });
    expect(api.delete).toHaveBeenCalledWith(
      "/v1/collections/jobs/job-1?purge=true",
      { headers: { "If-Match": 'W/"2"' } },
    );
  });

  it("rejects invalid collection names before making a request", () => {
    expect(() => client.list("../admin")).toThrow(
      "Collection names must be lowercase slugs",
    );
    expect(api.get).not.toHaveBeenCalled();
  });
});

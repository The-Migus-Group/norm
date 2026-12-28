import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiClientError } from "./api-client.js";

describe("ApiClient", () => {
  it("uses the global fetch without changing its receiver", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchImpl);
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => null,
    });

    await client.get("/healthz");
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.example.com/healthz",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("supports public requests without a token provider", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ items: [], nextCursor: null }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      fetchImpl,
    });

    await client.get("/v1/collections/jobs");
    const headers = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);
    expect(headers.has("Authorization")).toBe(false);
  });

  it("can explicitly suppress an available token", async () => {
    const getAccessToken = vi.fn().mockResolvedValue("member-token");
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ items: [], nextCursor: null }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken,
      fetchImpl,
    });

    await client.get("/v1/collections/jobs", { auth: "none" });
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(
      new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).has("Authorization"),
    ).toBe(false);
  });

  it("attaches bearer tokens and serializes JSON", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: true }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => "access-token",
      fetchImpl,
    });

    await expect(client.post("/v1/resource", { name: "WiD" })).resolves.toEqual(
      { ok: true },
    );
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.example.com/v1/resource");
    expect(new Headers(init?.headers).get("Authorization")).toBe(
      "Bearer access-token",
    );
    expect(init?.body).toBe('{"name":"WiD"}');
  });

  it("keeps auto mutations token-optional for public endpoints", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: true }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => null,
      fetchImpl,
    });

    await client.post("/v1/public/action", { value: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(
      new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).has("Authorization"),
    ).toBe(false);
  });

  it("does not send explicitly required mutations without a token", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => null,
      fetchImpl,
    });

    await expect(
      client.post(
        "/v1/membership/applications",
        { firstName: "Ada" },
        { auth: "required" },
      ),
    ).rejects.toMatchObject({
      name: "ApiClientError",
      status: 401,
      code: "unauthorized",
    } satisfies Partial<ApiClientError>);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces explicit API errors", async () => {
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => null,
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json(
            { error: "forbidden", message: "Not a member" },
            { status: 403 },
          ),
        ),
    });

    await expect(client.get("/v1/membership/me")).rejects.toMatchObject({
      name: "ApiClientError",
      status: 403,
      code: "forbidden",
    } satisfies Partial<ApiClientError>);
  });

  it("forces one token refresh and retries after an unauthorized response", async () => {
    const getAccessToken = vi
      .fn()
      .mockResolvedValueOnce("expired-token")
      .mockResolvedValueOnce("fresh-token");
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: "unauthorized" }, { status: 401 }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken,
      fetchImpl,
    });

    await expect(client.get("/v1/account/me")).resolves.toEqual({ ok: true });
    expect(getAccessToken).toHaveBeenNthCalledWith(2, { forceRefresh: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(
      new Headers(fetchImpl.mock.calls[1]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer fresh-token");
  });

  it("forces one token refresh for stale membership mutations", async () => {
    const getAccessToken = vi
      .fn()
      .mockResolvedValueOnce("stale-token")
      .mockResolvedValueOnce("fresh-token");
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          {
            error: "stale_membership_version",
            message: "The access token membership version does not match current state.",
          },
          { status: 401 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ status: "updated" }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken,
      fetchImpl,
    });

    await expect(client.patch("/v1/admin/members/member-1", {
      country: "Canada",
    })).resolves.toEqual({ status: "updated" });
    expect(getAccessToken).toHaveBeenNthCalledWith(2, { forceRefresh: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("sends JSON through PUT requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: true }));
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => "access-token",
      fetchImpl,
    });

    await expect(client.put("/v1/admin/contact-routing", {
      routes: [],
    })).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.example.com/v1/admin/contact-routing",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ routes: [] }),
      }),
    );
  });

  it("does not replay unrelated unauthorized mutations", async () => {
    const getAccessToken = vi.fn().mockResolvedValue("access-token");
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ error: "unauthorized" }, { status: 401 }),
      );
    const client = new ApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken,
      fetchImpl,
    });

    await expect(
      client.patch("/v1/admin/members/member-1", { country: "Canada" }),
    ).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    expect(getAccessToken).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

import { describe, expect, it, vi } from "vitest";
import { executeD1, type D1Target } from "../scripts/d1-rest.js";

const target: D1Target = {
  accountId: "test-account",
  databaseId: "test-database",
  apiToken: "test-token",
};

function response(result: unknown, status = 200): Response {
  return new Response(JSON.stringify(result), { status });
}

describe("D1 operator requests", () => {
  it("preserves the single-query request format", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      response({ success: true, result: [{ success: true, results: [{ value: 1 }] }] }),
    );

    await expect(executeD1(target, [{ sql: "SELECT ? AS value", params: [1] }]))
      .resolves.toEqual([[{ value: 1 }]]);
    expect(fetch).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/test-account/d1/database/test-database/query",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ sql: "SELECT ? AS value", params: [1] }),
      }),
    );
  });

  it("sends a parameterized batch in the documented request shape", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      response({
        success: true,
        result: [
          { success: true, results: [{ value: 1 }] },
          { success: true, results: [{ value: 2 }] },
        ],
      }),
    );
    const statements = [
      { sql: "SELECT ? AS value", params: [1] },
      { sql: "SELECT ? AS value", params: [2] },
    ];

    await expect(executeD1(target, statements)).resolves.toEqual([[{ value: 1 }], [{ value: 2 }]]);
    expect(fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify({ batch: statements }) }),
    );
  });

  it("fails on empty requests, failed statements, and incomplete results", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(executeD1(target, [])).rejects.toThrow("At least one");
    expect(fetch).not.toHaveBeenCalled();

    for (const payload of [
      { success: false },
      { success: true, result: [] },
      { success: true, result: [{ success: false, results: [] }] },
      { success: true, result: [{ success: true }] },
    ]) {
      fetch.mockResolvedValueOnce(response(payload));
      await expect(executeD1(target, [{ sql: "SELECT 1" }])).rejects.toThrow();
    }
    fetch.mockResolvedValueOnce(response({ success: false }, 503));
    await expect(executeD1(target, [{ sql: "SELECT 1" }])).rejects.toThrow();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deprovisionUser } from "../scripts/deprovision-user.js";
import type { D1Statement, D1Target } from "../scripts/d1-rest.js";
import {
  seedIdentity,
  setupIdpEnvironment,
  teardownIdpEnvironment,
  type IdpTestEnvironment,
} from "./test/miniflare.js";

const target: D1Target = { accountId: "test", databaseId: "test", apiToken: "test" };
const userId = "11111111-1111-4111-8111-111111111111";
const absentUserId = "22222222-2222-4222-8222-222222222222";

describe("identity deprovisioning", () => {
  let test: IdpTestEnvironment;

  beforeEach(async () => {
    test = await setupIdpEnvironment();
    await seedIdentity(test.db, userId);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { batch: D1Statement[] };
      try {
        const results = await test.db.batch(
          request.batch.map(({ sql, params = [] }) => test.db.prepare(sql).bind(...params)),
        );
        return Response.json({ success: true, result: results });
      } catch {
        return Response.json({ success: false }, { status: 400 });
      }
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await teardownIdpEnvironment(test);
  });

  it("disables and reactivates an existing identity with audited revocation", async () => {
    await test.db.prepare(
      "INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind("session", "2030-01-01", "token", "2026-01-01", "2026-01-01", userId).run();
    await test.db.prepare(
      "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(
      "verification",
      "magic",
      JSON.stringify({ type: "magic-link", email: "person@example.com" }),
      "2030-01-01",
      "2026-01-01",
      "2026-01-01",
    ).run();

    await deprovisionUser(target, userId, "disable", "staging");
    expect(await test.db.prepare("SELECT status FROM user WHERE id = ?").bind(userId).first())
      .toEqual({ status: "disabled" });
    expect(await test.db.prepare("SELECT id FROM session WHERE userId = ?").bind(userId).first()).toBeNull();
    expect(await test.db.prepare("SELECT id FROM verification WHERE id = 'verification'").first()).toBeNull();
    expect(await test.db.prepare("SELECT action FROM operator_action WHERE userId = ?").bind(userId).first())
      .toEqual({ action: "user-disable" });

    await deprovisionUser(target, userId, "reactivate", "staging");
    expect(await test.db.prepare("SELECT status FROM user WHERE id = ?").bind(userId).first())
      .toEqual({ status: "active" });
    const actions = await test.db.prepare("SELECT action FROM operator_action WHERE userId = ? ORDER BY action")
      .bind(userId).all<{ action: string }>();
    expect(actions.results.map(({ action }) => action)).toEqual(["user-disable", "user-reactivate"]);
  });

  it("rolls back a disable if its audit record cannot be written", async () => {
    await test.db.prepare(
      `CREATE TRIGGER reject_operator_action BEFORE INSERT ON operator_action
       BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`,
    ).run();

    await expect(deprovisionUser(target, userId, "disable", "staging")).rejects.toThrow();
    expect(await test.db.prepare("SELECT status FROM user WHERE id = ?").bind(userId).first())
      .toEqual({ status: "active" });
  });

  it("erases an existing identity, but not a nonexistent identity", async () => {
    await expect(deprovisionUser(target, absentUserId, "erase", "staging"))
      .rejects.toThrow("Identity was not found");
    expect(await test.db.prepare("SELECT id FROM identity_tombstone WHERE id = ?").bind(absentUserId).first())
      .toBeNull();
    expect(await test.db.prepare("SELECT id FROM operator_action WHERE userId = ?").bind(absentUserId).first())
      .toBeNull();

    await deprovisionUser(target, userId, "erase", "staging");
    expect(await test.db.prepare("SELECT id FROM user WHERE id = ?").bind(userId).first()).toBeNull();
    expect(await test.db.prepare("SELECT id FROM identity_tombstone WHERE id = ?").bind(userId).first())
      .toEqual({ id: userId });
    expect(await test.db.prepare("SELECT action FROM operator_action WHERE userId = ?").bind(userId).first())
      .toEqual({ action: "user-erase" });
  });
});

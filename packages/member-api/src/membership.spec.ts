import { describe, expect, it, vi } from "vitest";
import {
  findMembershipApplication,
  saveApplication,
  upsertMemberProfile,
} from "./membership.js";
import { parseMembershipRoles } from "./role-utils.js";

describe("membership persistence", () => {
  it("normalizes legacy bracketed role lists", () => {
    expect(parseMembershipRoles("[member, delegate_admin]")).toEqual([
      "member",
      "delegate_admin",
    ]);
    expect(parseMembershipRoles("not-json")).toEqual([]);
  });

  it("preserves omitted profile fields during partial updates", async () => {
    const existing = {
      issuer: "https://idp.example.com",
      subject: "subject-1",
      preferredName: "Old name",
      country: "Canada",
      state: "Alberta",
      employer: "Norm",
      primaryAffiliation: "Calgary",
      affiliationsJson: '["Calgary","Edmonton"]',
      jobBoardEmail: 1,
      newsletter: 0,
      deletionRequestedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    let insertValues: unknown[] = [];
    const database = {
      prepare: vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockImplementation((...values: unknown[]) => ({
          first: async () => existing,
          run: async () => {
            if (sql.startsWith("INSERT INTO member_profile")) {
              insertValues = values;
            }
            return { success: true, meta: { changes: 1 } };
          },
        })),
      })),
      batch: vi.fn(async (statements: Array<{ run(): Promise<unknown> }>) =>
        Promise.all(statements.map((statement) => statement.run()))
      ),
    } as unknown as D1Database;

    await upsertMemberProfile(
      database,
      existing.issuer,
      { sub: existing.subject },
      { preferredName: "New name" },
    );

    expect(insertValues).toEqual(expect.arrayContaining([
      existing.issuer,
      existing.subject,
      "New name",
      "Canada",
      "Norm",
      "Calgary",
      "Alberta",
      existing.affiliationsJson,
      1,
      0,
    ]));
  });

  it("returns the persisted application identifier after conflict handling", async () => {
    const bound: Array<{ sql: string; values: unknown[] }> = [];
    const database = {
      prepare: vi.fn().mockImplementation((sql: string) => ({
        bind: vi.fn().mockImplementation((...values: unknown[]) => {
          bound.push({ sql, values });
          return {
            first: vi.fn().mockResolvedValue({ id: "existing-application" }),
          };
        }),
      })),
      batch: vi.fn().mockResolvedValue([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]),
    } as unknown as D1Database;

    const savedId = await saveApplication(
      database,
      "https://idp.example.com",
      { sub: "subject-1", email: " Member@Example.com ", name: "Member One" },
      { email: "attacker@example.com" },
    );
    expect(savedId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
    );
    const applicationInsert = bound.find(({ sql }) =>
      sql.startsWith("INSERT INTO membership_application"));
    expect(applicationInsert?.values[3]).toBe("member@example.com");
    expect(applicationInsert?.values[4]).toBe("Member One");
    expect(JSON.parse(applicationInsert?.values[5] as string)).not.toHaveProperty("email");
    expect(bound.some(({ sql }) =>
      sql.includes("INSERT OR IGNORE INTO email_outbox"))).toBe(true);
  });

  it("finds an existing application by issuer and subject", async () => {
    const bind = vi.fn().mockReturnValue({
      first: vi.fn().mockResolvedValue({
        id: "application-1",
        subject: "subject-1",
        email: "member@example.com",
        identityDisplayName: "Member One",
        payloadJson: '{"firstName":"Member","lastName":"One"}',
        status: "pending",
      }),
    });
    const database = {
      prepare: vi.fn().mockReturnValue({ bind }),
    } as unknown as D1Database;

    await expect(findMembershipApplication(
      database,
      "https://idp.example.com",
      { sub: "subject-1", email: "member@example.com" },
    )).resolves.toEqual({
      id: "application-1",
      subject: "subject-1",
      email: "member@example.com",
      identityDisplayName: "Member One",
      payloadJson: '{"firstName":"Member","lastName":"One"}',
      status: "pending",
    });
  });
});

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { seedSelfHostOperator } from "./seed-self-host-operator.mjs";

const options = {
  accountId: "a".repeat(32),
  idpDatabaseId: "11111111-1111-4111-8111-111111111111",
  memberDatabaseId: "22222222-2222-4222-8222-222222222222",
  apiToken: "cloudflare-api-token-not-logged",
  issuer: "https://idp.example.com",
  email: "Operator@Example.com",
  name: "Initial Operator",
  environment: "production",
  confirmation: "production",
  now: () => "2026-12-19T00:00:00.000Z",
  uuid: (() => {
    const values = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    return () => values.shift() ?? "44444444-4444-4444-8444-444444444444";
  })(),
};

test("bootstraps one human operator across the IdP and member databases", async () => {
  const requests = [];
  const responses = [
    {
      success: true,
      result: [
        { success: true, results: [] },
        {
          success: true,
          results: [{
            id: "11111111-1111-4111-8111-111111111111",
            name: "Initial Operator",
            email: "operator@example.com",
            status: "active",
          }],
        },
      ],
    },
    {
      success: true,
      result: [
        { success: true, results: [] },
        { success: true, results: [] },
      ],
    },
    {
      success: true,
      result: [
        { success: true, results: [] },
        { success: true, results: [] },
      ],
    },
  ];
  const result = await seedSelfHostOperator({
    ...options,
    fetchImpl: async (url, init) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json(responses.shift());
    },
  });

  assert.deepEqual(result, {
    subject: "11111111-1111-4111-8111-111111111111",
    environment: "production",
    issuer: "https://idp.example.com",
    roles: ["member", "tenant_admin", "tenant_contact"],
  });
  assert.equal(requests.length, 3);
  assert.ok(requests[0].url.includes(options.idpDatabaseId));
  assert.ok(requests[1].url.includes(options.memberDatabaseId));
  assert.ok(requests[2].url.includes(options.memberDatabaseId));
  for (const request of requests) {
    assert.equal(
      request.authorization,
      `Bearer ${options.apiToken}`,
    );
  }
  const membership = JSON.parse(
    requests[2].body.batch[0].params[5],
  );
  assert.deepEqual(membership, [
    "member",
    "tenant_admin",
    "tenant_contact",
  ]);
  assert.equal(JSON.stringify(requests).includes(options.apiToken), true);
});

test("refuses an existing unrelated active tenant administrator", async () => {
  const responses = [
    {
      success: true,
      result: [
        { success: true, results: [] },
        {
          success: true,
          results: [{
            id: "11111111-1111-4111-8111-111111111111",
            name: "Initial Operator",
            email: "operator@example.com",
            status: "active",
          }],
        },
      ],
    },
    {
      success: true,
      result: [
        { success: true, results: [] },
        {
          success: true,
          results: [{
            subject: "99999999-9999-4999-8999-999999999999",
          }],
        },
      ],
    },
  ];
  await assert.rejects(
    seedSelfHostOperator({
      ...options,
      fetchImpl: async () => Response.json(responses.shift()),
    }),
    /one-time/u,
  );
});

test("requires an exact environment confirmation", async () => {
  await assert.rejects(
    seedSelfHostOperator({
      ...options,
      confirmation: "staging",
      fetchImpl: async () => {
        throw new Error("fetch should not run");
      },
    }),
    /confirm-environment=production/u,
  );
});

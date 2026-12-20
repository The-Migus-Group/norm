import assert from "node:assert/strict";
import test from "node:test";
import { verifyMemberApiDeployment } from "./verify-member-api-deployment.mjs";

const options = {
  origin: "https://api.example.com",
  environment: "production",
  buildVersion: "1.2.3",
};

test("verifies the member API health response", async () => {
  const requests = [];
  const result = await verifyMemberApiDeployment({
    ...options,
    fetchImpl: async (url, init) => {
      requests.push(url.toString());
      assert.equal(init.redirect, "error");
      return Response.json({
        status: "ok",
        environment: options.environment,
        version: options.buildVersion,
      });
    },
  });

  assert.deepEqual(requests, [`${options.origin}/healthz`]);
  assert.deepEqual(result, {
    status: "ok",
    mode: "health",
    ...options,
  });
});

test("rejects member API redirects", async () => {
  await assert.rejects(
    verifyMemberApiDeployment({
      ...options,
      fetchImpl: async () => ({
        redirected: true,
        type: "basic",
        url: "https://attacker.example/healthz",
      }),
    }),
    /rejected a redirect/u,
  );
});

test("verifies the unauthenticated member API boundary", async () => {
  const result = await verifyMemberApiDeployment({
    ...options,
    requireAuth: true,
    fetchImpl: async () => Response.json(
      { error: "invalid_token" },
      {
        status: 401,
        headers: { "cache-control": "no-store" },
      },
    ),
  });

  assert.deepEqual(result, {
    status: "ok",
    mode: "auth",
    origin: options.origin,
  });
});

test("rejects incorrect member API health metadata", async () => {
  await assert.rejects(
    verifyMemberApiDeployment({
      ...options,
      fetchImpl: async () => Response.json({
        status: "ok",
        environment: "staging",
        version: options.buildVersion,
      }),
    }),
    /health response does not match/u,
  );

  await assert.rejects(
    verifyMemberApiDeployment({
      ...options,
      fetchImpl: async () => Response.json({
        status: "ok",
        environment: options.environment,
        version: "1.2.2",
      }),
    }),
    /build version/u,
  );
});

test("rejects a cacheable or unexpected authentication response", async () => {
  await assert.rejects(
    verifyMemberApiDeployment({
      ...options,
      requireAuth: true,
      fetchImpl: async () => Response.json(
        { error: "invalid_token" },
        { status: 401 },
      ),
    }),
    /did not disable caching/u,
  );

  await assert.rejects(
    verifyMemberApiDeployment({
      ...options,
      requireAuth: true,
      fetchImpl: async () => Response.json(
        { error: "unexpected" },
        {
          status: 401,
          headers: { "cache-control": "no-store" },
        },
      ),
    }),
    /unexpected error/u,
  );
});

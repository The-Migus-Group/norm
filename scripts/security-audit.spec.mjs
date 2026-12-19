import assert from "node:assert/strict";
import test from "node:test";
import { advisoryIsAllowed } from "./security-audit.mjs";

test("allows an advisory covered by a matching Miniflare path exception", () => {
  const allowed = advisoryIsAllowed(
    {
      module_name: "undici",
      findings: [{ paths: ["packages__idp>miniflare>undici"] }],
    },
    [{
      scope: "packages__idp>miniflare",
    }],
  );
  assert.equal(allowed, true);
});

test("rejects an advisory outside the exception scope", () => {
  const allowed = advisoryIsAllowed(
    {
      module_name: "hono",
      findings: [{ paths: ["packages__idp>hono"] }],
    },
    [{
      scope: "packages__idp>miniflare",
    }],
  );
  assert.equal(allowed, false);
});

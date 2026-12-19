import assert from "node:assert/strict";
import test from "node:test";
import { hasMinimumHstsMaxAge } from "./verify-idp-deployment.mjs";

test("accepts Cloudflare and Worker HSTS policies at or above 180 days", () => {
  assert.equal(
    hasMinimumHstsMaxAge("max-age=15552000; includeSubDomains; preload"),
    true,
  );
  assert.equal(
    hasMinimumHstsMaxAge("max-age=63072000; includeSubDomains"),
    true,
  );
});

test("rejects missing, malformed, and short HSTS policies", () => {
  assert.equal(hasMinimumHstsMaxAge(null), false);
  assert.equal(hasMinimumHstsMaxAge("includeSubDomains; preload"), false);
  assert.equal(hasMinimumHstsMaxAge("max-age=invalid"), false);
  assert.equal(hasMinimumHstsMaxAge("max-age=86400; includeSubDomains"), false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { validateSecurityExceptions } from "./security-exceptions.mjs";

function exception(overrides = {}) {
  return {
    id: "SEC-TEST-1",
    control: "pnpm audit high severity",
    scope: "repository",
    owner: "engineering",
    reason: "Upstream release unavailable",
    compensating_control: "Disable affected runtime path",
    created_at: "2026-11-25T00:00:00Z",
    expires_at: "2026-12-25T00:00:00Z",
    evidence: "https://github.com/The-Migus-Group/norm/security",
    ...overrides,
  };
}

test("accepts an empty exception register", () => {
  assert.deepEqual(validateSecurityExceptions([]), []);
});

test("accepts a complete unexpired exception", () => {
  assert.deepEqual(
    validateSecurityExceptions([exception()], new Date("2026-11-26T00:00:00Z")),
    [exception()],
  );
});

test("rejects expired exceptions", () => {
  assert.throws(
    () => validateSecurityExceptions(
      [exception({ expires_at: "2026-11-24T00:00:00Z" })],
      new Date("2026-11-26T00:00:00Z"),
    ),
    /expires_at/u,
  );
});

test("rejects unknown fields", () => {
  assert.throws(
    () => validateSecurityExceptions([
      { ...exception(), bypass: true },
    ]),
    /unknown field/u,
  );
});

test("rejects duplicate exception IDs", () => {
  assert.throws(
    () => validateSecurityExceptions([exception(), exception()], new Date("2026-11-26T00:00:00Z")),
    /duplicates/u,
  );
});

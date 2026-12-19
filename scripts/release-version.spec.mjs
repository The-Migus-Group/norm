import assert from "node:assert/strict";
import test from "node:test";
import { isReleaseTag, validateReleaseVersions } from "./release-version.mjs";

test("accepts synchronized workspace versions and matching tags", () => {
  assert.equal(
    validateReleaseVersions(
      [
        { path: "package.json", version: "1.2.3" },
        { path: "packages/idp/package.json", version: "1.2.3" },
      ],
      "v1.2.3",
    ),
    "1.2.3",
  );
});

test("rejects workspace version drift", () => {
  assert.throws(
    () =>
      validateReleaseVersions([
        { path: "package.json", version: "1.2.3" },
        { path: "packages/idp/package.json", version: "1.2.4" },
      ]),
    /does not match/u,
  );
});

test("rejects tags that do not match the workspace version", () => {
  assert.throws(
    () =>
      validateReleaseVersions(
        [{ path: "package.json", version: "1.2.3" }],
        "v1.2.4",
      ),
    /tag .* does not match/u,
  );
});

test("recognizes only stable semantic version tags for deployment", () => {
  assert.equal(isReleaseTag("v1.2.3"), true);
  assert.equal(isReleaseTag("release/1.2.3"), false);
  assert.equal(isReleaseTag("v1.2.3-rc.1"), false);
});

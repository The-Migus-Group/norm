import assert from "node:assert/strict";
import test from "node:test";
import { validateActionsSecurityText } from "./validate-actions-security.mjs";

test("accepts pinned read-only Actions workflows", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
permissions:
  contents: read
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
`, "verify.yml"));
});

test("rejects unpinned Actions", () => {
  assert.throws(
    () => validateActionsSecurityText(`
steps:
  - uses: actions/checkout@v4
`, "verify.yml"),
    /unpinned/u,
  );
});

test("rejects Actions expressions interpolated into run scripts", () => {
  assert.throws(
    () => validateActionsSecurityText(`
steps:
  - run: |
      echo "\${{ inputs.value }}"
`, "deploy.yml"),
    /interpolates an Actions expression/u,
  );
});

test("rejects write-all and write permission grants", () => {
  assert.throws(
    () => validateActionsSecurityText(`
permissions: write-all
`, "unsafe.yml"),
    /write-all/u,
  );
  assert.throws(
    () => validateActionsSecurityText(`
permissions:
  contents: write
`, "unsafe.yml"),
    /approved permission policy/u,
  );
});

test("allows only attestation and OIDC write permissions", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
permissions:
  contents: read
  attestations: write
  id-token: write
`, "deploy.yml"));
});

test("allows package publication only in release.yml", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
permissions:
  packages: write
`, "release.yml"));
  assert.throws(
    () => validateActionsSecurityText(`
permissions:
  packages: write
`, "deploy.yml"),
    /requests packages: write outside the approved permission policy/u,
  );
  assert.throws(
    () => validateActionsSecurityText(`
permissions:
  contents: write
  issues: write
`, "release.yml"),
    /requests issues: write outside the approved permission policy/u,
  );
});

test("allows release asset publication only in release.yml", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
permissions:
  contents: write
steps:
  - uses: actions/create-github-app-token@fee1f7d63c2ff003460e3d139729b119787bc349
    with:
      app-id: \${{ vars.NORM_RELEASE_APP_CLIENT_ID }}
      private-key: \${{ secrets.NORM_RELEASE_APP_PRIVATE_KEY }}
      permission-contents: write
      permission-pull-requests: write
`, "release.yml"));
  assert.throws(
    () => validateActionsSecurityText(`
permissions:
  contents: write
`, "deploy.yml"),
    /approved permission policy/u,
  );
});

test("rejects unsupported GitHub App token inputs", () => {
  assert.throws(
    () => validateActionsSecurityText(`
steps:
  - uses: actions/create-github-app-token@fee1f7d63c2ff003460e3d139729b119787bc349
    with:
      client-id: \${{ vars.NORM_RELEASE_APP_CLIENT_ID }}
      private-key: \${{ secrets.NORM_RELEASE_APP_PRIVATE_KEY }}
`, "release.yml"),
    /unsupported client-id/u,
  );
  assert.throws(
    () => validateActionsSecurityText(`
steps:
  - uses: actions/create-github-app-token@fee1f7d63c2ff003460e3d139729b119787bc349
    with:
      private-key: \${{ secrets.NORM_RELEASE_APP_PRIVATE_KEY }}
`, "release.yml"),
    /missing app-id/u,
  );
});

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
permissions:
  contents: read
steps:
  - uses: actions/checkout@v4
`, "verify.yml"),
    /unpinned/u,
  );
});

test("rejects Actions expressions interpolated into run scripts", () => {
  assert.throws(
    () => validateActionsSecurityText(`
permissions:
  contents: read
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

test("rejects writable permissions in quoted, commented, flow, and job syntax", () => {
  for (const workflow of [
    `
permissions:
  contents: "write" # valid YAML
`,
    `
permissions: { contents: write, id-token: write }
`,
    `
permissions:
  'id-token': 'write'
`,
    `
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
`,
    `
permissions: &writable
  contents: write
jobs:
  verify:
    permissions: *writable
`,
  ]) {
    assert.throws(
      () => validateActionsSecurityText(workflow, "verify.yml"),
      /write|unknown|alias|invalid/u,
    );
  }
});

test("rejects flow and quoted action pinning and run expression bypasses", () => {
  for (const workflow of [
    `
permissions:
  contents: read
jobs:
  verify:
    steps: [{ uses: actions/checkout@v4 }]
`,
    `
permissions:
  contents: read
jobs:
  verify:
    steps: [{ "uses": "actions/checkout@v4" }]
`,
    `
permissions:
  contents: read
jobs:
  verify:
    steps: [{ run: 'echo \${{ github.ref }}' }]
`,
    `
permissions:
  contents: read
jobs:
  verify:
    uses: owner/workflows/.github/workflows/release.yml@main
`,
  ]) {
    assert.throws(
      () => validateActionsSecurityText(workflow, "verify.yml"),
      /unpinned|interpolates/u,
    );
  }
});

test("requires an explicit workflow permission policy", () => {
  assert.throws(
    () => validateActionsSecurityText("jobs:\n  verify:\n    steps: []\n", "verify.yml"),
    /missing an explicit permissions policy/u,
  );
});

test("accepts read-only permission aliases and read-all", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
readonly: &readonly
  contents: read
permissions: *readonly
jobs:
  check:
    permissions: read-all
`, "verify.yml"));
});

test("allows attestation and OIDC writes only in release.yml", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
permissions:
  contents: read
  attestations: write
  id-token: write
`, "release.yml"));
  assert.throws(
    () => validateActionsSecurityText(`
permissions:
  attestations: write
  id-token: write
`, "verify.yml"),
    /approved permission policy/u,
  );
});

test("allows package publication only in release.yml", () => {
  assert.doesNotThrow(() => validateActionsSecurityText(`
permissions:
  packages: write
jobs:
  publish:
    steps: []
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
jobs:
  publish:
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
permissions:
  contents: read
jobs:
  release:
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
permissions:
  contents: read
jobs:
  release:
    steps:
      - uses: actions/create-github-app-token@fee1f7d63c2ff003460e3d139729b119787bc349
        with:
          private-key: \${{ secrets.NORM_RELEASE_APP_PRIVATE_KEY }}
`, "release.yml"),
    /missing app-id/u,
  );
});

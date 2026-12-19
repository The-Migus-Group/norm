import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHarnessEnv,
  generateMailboxSecret,
  idpBaseUrl,
  idpPort,
  isServerReady,
  restoreDevVars,
  stashDevVars,
} from "./run-oidc-roundtrip.mjs";

test("defaults to the wrangler dev port and honors overrides", () => {
  const original = process.env.IDP_PORT;
  delete process.env.IDP_PORT;
  assert.equal(idpPort(), 8791);
  assert.equal(idpBaseUrl(), "http://localhost:8791");
  process.env.IDP_PORT = "9001";
  assert.equal(idpPort(), 9001);
  assert.equal(idpBaseUrl(), "http://localhost:9001");
  if (original === undefined) delete process.env.IDP_PORT;
  else process.env.IDP_PORT = original;
});

test("generates a high-entropy per-run mailbox secret", () => {
  const first = generateMailboxSecret();
  const second = generateMailboxSecret();
  assert.notEqual(first, second);
  assert.match(first, /^mailbox-[A-Za-z0-9_-]{32}$/);
});

test("builds harness environment without leaking over parent env", () => {
  const env = buildHarnessEnv({
    baseUrl: "http://localhost:9001",
    mailboxSecret: "mailbox-secret",
  });
  assert.equal(env.IDP_BASE_URL, "http://localhost:9001");
  assert.equal(env.IDP_TEST_ISSUER, "http://localhost:9001");
  assert.equal(env.IDP_TEST_MAILBOX_SECRET, "mailbox-secret");
  assert.equal(env.NODE_ENV, process.env.NODE_ENV);
});

test("isServerReady reports false for a closed port", async () => {
  assert.equal(await isServerReady("http://localhost:9", 100), false);
});

test("stash and restore round-trips an existing .dev.vars", async () => {
  const { mkdtemp, writeFile, rm, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const workspace = await mkdtemp(join(tmpdir(), "norm-e2e-spec-"));
  try {
    const devVarsPath = join(workspace, ".dev.vars");
    await writeFile(devVarsPath, 'BETTER_AUTH_SECRET="developer-secret"', "utf8");
    const saved = await stashDevVars(devVarsPath, workspace);
    await writeFile(devVarsPath, 'BETTER_AUTH_SECRET="e2e-secret"', "utf8");
    await restoreDevVars(devVarsPath, saved);
    assert.equal(
      await readFile(devVarsPath, "utf8"),
      'BETTER_AUTH_SECRET="developer-secret"',
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("restore without a stash removes the generated .dev.vars", async () => {
  const { mkdtemp, writeFile, rm, access } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const workspace = await mkdtemp(join(tmpdir(), "norm-e2e-spec-"));
  try {
    const devVarsPath = join(workspace, ".dev.vars");
    await writeFile(devVarsPath, 'ENVIRONMENT="development"', "utf8");
    await restoreDevVars(devVarsPath, undefined);
    await assert.rejects(() => access(devVarsPath));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

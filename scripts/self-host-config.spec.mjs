import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import {
  initializeSelfHostInput,
  renderSelfHostConfigurations,
} from "./self-host-config.mjs";

const roots = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const deployment = {
  schemaVersion: 1,
  environment: "production",
  accountId: "a".repeat(32),
  rateLimitNamespaceBase: 100_000,
  tenant: {
    id: "example",
    name: "Example Norm",
  },
  application: {
    origin: "https://app.example.com",
    additionalOrigins: ["https://preview.example.com"],
    oidcClientId: "example-web",
    redirectUris: [
      "https://app.example.com/auth/callback",
      "https://preview.example.com/auth/callback",
    ],
  },
  idp: {
    workerName: "example-idp",
    databaseName: "example-idp",
    databaseId: "11111111-1111-4111-8111-111111111111",
    issuer: "https://idp.example.com",
    mailFrom: "no-reply@example.com",
    emailQueue: "example-email",
    deadLetterQueue: "example-email-dlq",
  },
  memberApi: {
    workerName: "example-member-api",
    databaseName: "example-member-api",
    databaseId: "22222222-2222-4222-8222-222222222222",
    origin: "https://api.example.com",
  },
};

async function sourceFixture() {
  const root = await mkdtemp(join(tmpdir(), "norm-self-host-"));
  roots.push(root);
  const repositoryRoot = resolve(import.meta.dirname, "..");
  await mkdir(join(root, "examples/cloudflare"), { recursive: true });
  await mkdir(join(root, "packages/idp/dist/worker"), { recursive: true });
  await mkdir(join(root, "packages/idp/dist/browser"), { recursive: true });
  await mkdir(join(root, "packages/idp/migrations"), { recursive: true });
  await mkdir(join(root, "packages/member-api/dist/worker"), { recursive: true });
  await mkdir(join(root, "packages/member-api/migrations"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify({ version: "1.2.3" })}\n`,
  );
  for (const path of [
    "examples/cloudflare/deployment.example.json",
    "examples/cloudflare/idp.wrangler.jsonc.example",
    "examples/cloudflare/api.wrangler.jsonc.example",
  ]) {
    await writeFile(
      join(root, path),
      await readFile(join(repositoryRoot, path), "utf8"),
    );
  }
  await writeFile(
    join(root, "packages/idp/dist/worker/worker.js"),
    "export default {};\n",
  );
  await writeFile(
    join(root, "packages/idp/dist/browser/index.html"),
    "<!doctype html>\n",
  );
  await writeFile(
    join(root, "packages/idp/migrations/0001_initial.sql"),
    "SELECT 1;\n",
  );
  await writeFile(
    join(root, "packages/member-api/dist/worker/worker.js"),
    "export default {};\n",
  );
  await writeFile(
    join(root, "packages/member-api/migrations/0001_initial.sql"),
    "SELECT 1;\n",
  );
  return root;
}

test("renders a complete first-deploy self-host configuration", async () => {
  const sourceRoot = await sourceFixture();
  const outputRoot = join(sourceRoot, ".norm-self-host");
  const rendered = await renderSelfHostConfigurations({
    deployment,
    sourceRoot,
    outputRoot,
  });
  const idp = JSON.parse(
    rendered.idp.replace(/^\/\/ @generated[^\n]*\n/u, ""),
  );
  const api = JSON.parse(
    rendered.api.replace(/^\/\/ @generated[^\n]*\n/u, ""),
  );

  assert.equal(idp.name, "example-idp");
  assert.equal(idp.account_id, "a".repeat(32));
  assert.deepEqual(
    {
      BUILD_VERSION: idp.vars.BUILD_VERSION,
      ENVIRONMENT: idp.vars.ENVIRONMENT,
      IDP_ISSUER: idp.vars.IDP_ISSUER,
      APP_ORIGIN: idp.vars.APP_ORIGIN,
      WEB_ORIGINS: idp.vars.WEB_ORIGINS,
      MEMBER_API_ORIGIN: idp.vars.MEMBER_API_ORIGIN,
    },
    {
      BUILD_VERSION: "1.2.3",
      ENVIRONMENT: "production",
      IDP_ISSUER: "https://idp.example.com",
      APP_ORIGIN: "https://idp.example.com",
      WEB_ORIGINS:
        "https://app.example.com,https://preview.example.com",
      MEMBER_API_ORIGIN: "https://api.example.com",
    },
  );
  assert.equal(Object.hasOwn(idp, "services"), false);
  assert.equal(idp.ratelimits.length, 6);
  assert.ok(idp.secrets.required.includes("BETTER_AUTH_SECRET"));
  assert.ok(idp.secrets.required.includes("INTERNAL_IDENTITY_SECRET"));
  assert.equal(idp.observability.traces.enabled, true);

  assert.deepEqual(
    {
      IDP_ISSUER: api.vars.IDP_ISSUER,
      MEMBER_API_ORIGIN: api.vars.MEMBER_API_ORIGIN,
      PUBLIC_APP_ORIGIN: api.vars.PUBLIC_APP_ORIGIN,
      ALLOWED_ORIGINS: api.vars.ALLOWED_ORIGINS,
    },
    {
      IDP_ISSUER: "https://idp.example.com",
      MEMBER_API_ORIGIN: "https://api.example.com",
      PUBLIC_APP_ORIGIN: "https://app.example.com",
      ALLOWED_ORIGINS:
        "https://app.example.com,https://preview.example.com",
    },
  );
  assert.equal(Object.hasOwn(api, "services"), false);
  assert.deepEqual(api.ratelimits.map((binding) => binding.name), [
    "MEMBER_API_IP_RATE_LIMIT",
    "MEMBER_API_RATE_LIMIT",
    "CONTACT_RATE_LIMIT",
    "AUDIENCE_RATE_LIMIT",
    "STRIPE_WEBHOOK_RATE_LIMIT",
  ]);
  assert.deepEqual(api.ratelimits.map((binding) => binding.namespace_id), [
    "100010",
    "100011",
    "100012",
    "100013",
    "100014",
  ]);
  assert.ok(api.secrets.required.includes("INTERNAL_IDENTITY_SECRET"));
  assert.ok(api.secrets.required.includes("TURNSTILE_SECRET"));
  assert.ok(api.secrets.required.includes("PERSON_ACTION_SECRET"));
});

test("initializes a deployment input without overwriting by default", async () => {
  const sourceRoot = await sourceFixture();
  const outputPath = join(
    sourceRoot,
    ".norm-self-host",
    "deployment.json",
  );
  const expected = await readFile(
    join(
      resolve(import.meta.dirname, ".."),
      "examples/cloudflare/deployment.example.json",
    ),
    "utf8",
  );
  await assert.doesNotReject(() =>
    initializeSelfHostInput({ sourceRoot, outputPath }),
  );
  assert.equal(await readFile(outputPath, "utf8"), expected);
  await assert.rejects(
    initializeSelfHostInput({ sourceRoot, outputPath }),
    (error) => error?.code === "EEXIST",
  );
});

test("rejects placeholders and redirect origins not allowed by the app", async () => {
  const sourceRoot = await sourceFixture();
  await assert.rejects(
    renderSelfHostConfigurations({
      deployment: {
        ...deployment,
        application: {
          ...deployment.application,
          redirectUris: ["https://other.example.com/callback"],
        },
      },
      sourceRoot,
      outputRoot: join(sourceRoot, ".norm-self-host"),
    }),
    /redirect URI origin/u,
  );

  await assert.rejects(
    renderSelfHostConfigurations({
      deployment: {
        ...deployment,
        accountId: "replace-with-cloudflare-account-id",
      },
      sourceRoot,
      outputRoot: join(sourceRoot, ".norm-self-host"),
    }),
    /account ID/u,
  );
});

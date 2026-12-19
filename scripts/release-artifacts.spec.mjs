import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  buildReleaseArtifacts,
  createGzipTar,
  readGzipTar,
  ReleaseArtifactError,
  validateReleaseManifest,
  verifyReleaseArtifacts,
} from "./release-artifacts.mjs";

const SOURCE_COMMIT = "a".repeat(40);
const VERSION = "1.2.3";

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeTree(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const target = resolve(root, path);
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "norm-release-artifacts-"));
  const packageCommon = {
    version: VERSION,
    type: "module",
  };
  await writeTree(root, {
    LICENSE: "Apache License Version 2.0\n",
    "package.json": JSON.stringify({
      name: "@the-migus-group/norm",
      ...packageCommon,
    }),
    "pnpm-workspace.yaml": [
      "packages:",
      '  - "packages/*"',
      "",
      "catalog:",
      "  wrangler: 4.173.1",
      "",
    ].join("\n"),
    "pnpm-lock.yaml": [
      "lockfileVersion: '9.0'",
      "packages:",
      "  hono@4.13.23:",
      "    resolution: {integrity: sha512-test}",
      "",
    ].join("\n"),
    "packages/idp/package.json": JSON.stringify({
      name: "@the-migus-group/norm-idp",
      description: "Norm IdP",
      ...packageCommon,
    }),
    "packages/idp/wrangler.toml": [
      'name = "norm-idp"',
      'compatibility_date = "2026-07-08"',
      "",
    ].join("\n"),
    "packages/idp/dist/worker/worker.js": "export default {};\n",
    "packages/idp/dist/worker/worker.js.map": "{}\n",
    "packages/idp/dist/browser/index.js": "console.log('idp');\n",
    "packages/idp/migrations/0001_test.sql": "CREATE TABLE test (id TEXT);\n",
    "packages/member-api/package.json": JSON.stringify({
      name: "@the-migus-group/norm-api",
      description: "Norm API",
      ...packageCommon,
    }),
    "packages/member-api/wrangler.jsonc": [
      "{",
      '  "compatibility_date": "2026-11-25"',
      "}",
      "",
    ].join("\n"),
    "packages/member-api/dist/worker/worker.js": "export default {};\n",
    "packages/member-api/dist/worker/worker.js.map": "{}\n",
    "packages/member-api/migrations/0001_test.sql":
      "CREATE TABLE test (id TEXT);\n",
    "packages/app-sdk/package.json": JSON.stringify({
      name: "@the-migus-group/norm-sdk",
      description: "Norm SDK",
      files: ["dist"],
      exports: {
        ".": {
          types: "./dist/types/index.d.ts",
          default: "./dist/index.js",
        },
      },
      types: "./dist/types/index.d.ts",
      ...packageCommon,
    }),
    "packages/app-sdk/dist/index.js": "export const version = 'test';\n",
    "packages/app-sdk/dist/types/index.d.ts": "export declare const version: string;\n",
    "packages/app-sdk/dist/types/index.d.ts.map": "{}\n",
    "packages/app-sdk/README.md": "# Norm SDK\n",
    "packages/app-sdk/LICENSE": "Apache License Version 2.0\n",
    "examples/cloudflare/README.md": "# Release deployment\n",
    "examples/cloudflare/.env.example": "BETTER_AUTH_SECRET=\n",
    "examples/cloudflare/deployment.example.json": "{}\n",
    "examples/cloudflare/idp.wrangler.jsonc.example": "{}\n",
    "examples/cloudflare/api.wrangler.jsonc.example": "{}\n",
  });
  return root;
}

async function rewriteChecksums(directory, changedPaths = []) {
  const checksumPath = join(directory, "SHA256SUMS");
  const current = await readFile(checksumPath, "utf8");
  const lines = current.trimEnd().split(/\r?\n/u);
  const { createHash } = await import("node:crypto");
  const next = [];
  for (const line of lines) {
    const path = line.slice(66);
    const bytes = await readFile(join(directory, path));
    const digest = createHash("sha256").update(bytes).digest("hex");
    next.push(`${digest}  ${path}`);
  }
  await writeFile(checksumPath, `${next.join("\n")}\n`);
  assert.ok(changedPaths.length >= 0);
}

test("tar archives normalize and reject duplicate entry paths", () => {
  const bytes = createGzipTar([
    { path: "dist/index.js", content: "export {};\n" },
    { path: "package.json", content: "{}\n" },
  ]);
  const entries = readGzipTar(bytes);
  assert.deepEqual([...entries.keys()], ["dist/index.js", "package.json"]);
  assert.equal(entries.get("dist/index.js").toString("utf8"), "export {};\n");
  assert.throws(
    () =>
      createGzipTar([
        { path: "a", content: "a" },
        { path: "./a", content: "b" },
      ]),
    /Duplicate archive entry/u,
  );
});

test("public Cloudflare examples are valid placeholder-only JSONC", async () => {
  const root = resolve(import.meta.dirname, "..");
  for (const file of [
    "examples/cloudflare/idp.wrangler.jsonc.example",
    "examples/cloudflare/api.wrangler.jsonc.example",
  ]) {
    const text = await readFile(join(root, file), "utf8");
    const config = JSON.parse(text);
    assert.equal(config.workers_dev, false);
    assert.ok(config.main.includes("replace-with-"));
    assert.match(text, /replace-with-/u);
    assert.match(text, /example\.invalid/u);
    assert.doesNotMatch(text, /AKIA|Bearer [A-Za-z0-9]|private-key/u);
  }
  const envExample = await readFile(
    join(root, "examples/cloudflare/.env.example"),
    "utf8",
  );
  for (const line of envExample.split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) continue;
    assert.match(line, /^[A-Z][A-Z0-9_]*=$/u);
  }
  const deploymentExample = JSON.parse(
    await readFile(
      join(root, "examples/cloudflare/deployment.example.json"),
      "utf8",
    ),
  );
  assert.equal(deploymentExample.schemaVersion, 1);
  assert.match(
    JSON.stringify(deploymentExample),
    /replace-with-|example\.invalid/u,
  );
});

test("builds deterministic artifacts and verifies their contract", async () => {
  const root = await createFixture();
  try {
    const first = join(root, "release-artifacts");
    const second = join(root, "release-artifacts-second");
    await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: first,
      sourceCommit: SOURCE_COMMIT,
    });
    await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: second,
      sourceCommit: SOURCE_COMMIT,
    });
    const verified = await verifyReleaseArtifacts({
      directory: first,
      expectedSourceCommit: SOURCE_COMMIT,
    });
    assert.equal(verified.manifest.normVersion, VERSION);
    assert.equal(
      verified.manifest.minimumCompatibilityDate,
      "2026-11-25",
    );
    const sbom = JSON.parse(
      await readFile(join(first, "sbom.cdx.json"), "utf8"),
    );
    assert.equal(
      sbom.metadata.component.name,
      "@the-migus-group/norm",
    );
    assert.equal(sbom.metadata.component.version, VERSION);
    assert.equal(
      sbom.metadata.component.properties[0].value,
      SOURCE_COMMIT,
    );
    assert.ok(verified.archives.idp.has("dist/worker/worker.js"));
    assert.ok(
      verified.archives.sdk.has("package/dist/types/index.d.ts"),
    );
    assert.ok(verified.archives.idp.has("LICENSE"));
    assert.ok(verified.archives.api.has("LICENSE"));
    assert.ok(
      verified.archives.idp.has("config/deployment.example.json"),
    );
    assert.ok(
      verified.archives.api.has("config/deployment.example.json"),
    );
    assert.ok(verified.archives.sdk.has("package/LICENSE"));
    for (const name of [
      `norm-idp-${VERSION}.tar.gz`,
      `norm-api-${VERSION}.tar.gz`,
      `norm-sdk-${VERSION}.tar.gz`,
      "release-manifest.json",
      "sbom.cdx.json",
      "SHA256SUMS",
    ]) {
      assert.deepEqual(
        await readFile(join(first, name)),
        await readFile(join(second, name)),
        name,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unknown manifest fields", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    const manifest = await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    assert.throws(
      () => validateReleaseManifest({ ...manifest, tenant: {} }),
      /unknown field/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects ambiguous or traversing archive paths", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    const manifest = await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    assert.doesNotThrow(
      () =>
        validateReleaseManifest({
          ...manifest,
          idp: {
            ...manifest.idp,
            entryPoint: `${"-/".repeat(200)}dist/worker.js`,
          },
        }),
    );
    assert.throws(
      () =>
        validateReleaseManifest({
          ...manifest,
          sdk: {
            ...manifest.sdk,
            entryPoint: "package/../private/index.js",
          },
        }),
      /normalized relative path/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generated manifest matches the published JSON schema", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    const manifest = await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    const repositoryRoot = resolve(import.meta.dirname, "..");
    const schema = JSON.parse(
      await readFile(
        join(repositoryRoot, "schemas/release-manifest.schema.json"),
        "utf8",
      ),
    );
    const validate = new Ajv2020({
      strict: true,
      validateFormats: false,
    }).compile(schema);
    assert.equal(validate(manifest), true, JSON.stringify(validate.errors));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an impossible compatibility date", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    const manifest = await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    assert.throws(
      () =>
        validateReleaseManifest({
          ...manifest,
          minimumCompatibilityDate: "2026-02-31",
        }),
      /ISO calendar date/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an archive with the wrong workspace package identity", async () => {
  const root = await createFixture();
  try {
    await writeJson(
      join(root, "packages/app-sdk/package.json"),
      {
        name: "@example/not-norm-sdk",
        version: VERSION,
        type: "module",
        files: ["dist"],
        exports: {
          ".": {
            types: "./dist/types/index.d.ts",
            default: "./dist/index.js",
          },
        },
        types: "./dist/types/index.d.ts",
      },
    );
    const directory = join(root, "release-artifacts");
    await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    await assert.rejects(
      () => verifyReleaseArtifacts({ directory }),
      /package name does not match/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not delete unrelated content from an output directory", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    const sentinel = join(directory, "operator-note.txt");
    await writeFile(sentinel, "keep\n");
    await assert.rejects(
      () =>
        buildReleaseArtifacts({
          repoRoot: root,
          outputRoot: directory,
          sourceCommit: SOURCE_COMMIT,
        }),
      /contains unrelated content/u,
    );
    assert.equal(await readFile(sentinel, "utf8"), "keep\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects archive checksum tampering", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    const manifest = await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    await writeFile(join(directory, manifest.idp.archive), "tampered\n");
    await assert.rejects(
      () => verifyReleaseArtifacts({ directory }),
      (error) =>
        error instanceof ReleaseArtifactError &&
        /Checksum mismatch/u.test(error.message),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a manifest that names a missing archive entry", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    const manifestPath = join(directory, "release-manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.idp.entryPoint = "dist/worker/missing.js";
    await writeJson(manifestPath, manifest);
    await rewriteChecksums(directory);
    await assert.rejects(
      () => verifyReleaseArtifacts({ directory }),
      /missing required path dist\/worker\/missing\.js/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a stale expected source commit", async () => {
  const root = await createFixture();
  try {
    const directory = join(root, "release-artifacts");
    await buildReleaseArtifacts({
      repoRoot: root,
      outputRoot: directory,
      sourceCommit: SOURCE_COMMIT,
    });
    await assert.rejects(
      () =>
        verifyReleaseArtifacts({
          directory,
          expectedSourceCommit: "b".repeat(40),
        }),
      /sourceCommit mismatch/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

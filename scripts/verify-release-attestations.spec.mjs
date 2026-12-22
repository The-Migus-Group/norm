import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { verifyReleaseAttestations } from "./verify-release-attestations.mjs";

const assets = [
  "norm-api-0.14.0.tar.gz",
  "norm-idp-0.14.0.tar.gz",
  "norm-sdk-0.14.0.tar.gz",
  "SHA256SUMS",
  "release-manifest.json",
  "sbom.cdx.json",
];

test("verifies every release asset against exact workflow policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "norm-attestations-"));
  await Promise.all(assets.map((name) =>
    writeFile(join(directory, name), name)
  ));
  const calls = [];
  await verifyReleaseAttestations({
    directory,
    version: "0.14.0",
    repository: "The-Migus-Group/norm",
    signerWorkflow: "The-Migus-Group/norm/.github/workflows/release.yml",
    sourceDigest: "a".repeat(40),
    sourceRef: "refs/heads/main",
    runner(command, args) {
      calls.push({ command, args });
      if (command === "gh" && args[0] === "release") {
        return {
          status: 0,
          stdout: JSON.stringify({
            tagName: "v0.14.0",
            isDraft: false,
            isPrerelease: false,
            publishedAt: "2026-12-20T02:42:43Z",
          }),
        };
      }
      return { status: 0, stdout: "[{}]" };
    },
  });
  assert.equal(calls.length, assets.length + 1);
  for (const call of calls.filter(({ args }) => args[0] === "attestation")) {
    assert.equal(call.command, "gh");
    assert.ok(call.args.includes("--source-ref"));
    assert.ok(call.args.includes("refs/heads/main"));
    assert.ok(call.args.includes("--source-digest"));
    assert.ok(call.args.includes("--deny-self-hosted-runners"));
  }
});

test("rejects an attestation command that returns no verified result", async () => {
  const directory = await mkdtemp(join(tmpdir(), "norm-attestations-"));
  await Promise.all(assets.map((name) =>
    writeFile(join(directory, name), name)
  ));
  await assert.rejects(
    verifyReleaseAttestations({
      directory,
      version: "0.14.0",
      repository: "The-Migus-Group/norm",
      signerWorkflow: "The-Migus-Group/norm/.github/workflows/release.yml",
      sourceDigest: "a".repeat(40),
      sourceRef: "refs/heads/main",
      runner(command, args) {
        if (command === "gh" && args[0] === "release") {
          return {
            status: 0,
            stdout: JSON.stringify({
              tagName: "v0.14.0",
              isDraft: false,
              isPrerelease: false,
              publishedAt: "2026-12-20T02:42:43Z",
            }),
          };
        }
        return { status: 0, stdout: "[]" };
      },
    }),
    /no verified attestation/u,
  );
});

test("rejects a draft release before attestation verification", async () => {
  const directory = await mkdtemp(join(tmpdir(), "norm-attestations-"));
  await Promise.all(assets.map((name) =>
    writeFile(join(directory, name), name)
  ));
  await assert.rejects(
    verifyReleaseAttestations({
      directory,
      version: "0.14.0",
      repository: "The-Migus-Group/norm",
      signerWorkflow: "The-Migus-Group/norm/.github/workflows/release.yml",
      sourceDigest: "a".repeat(40),
      sourceRef: "refs/heads/main",
      runner(command) {
        if (command === "gh") {
          return {
            status: 0,
            stdout: JSON.stringify({
              tagName: "v0.14.0",
              isDraft: true,
              isPrerelease: false,
              publishedAt: "2026-12-20T02:42:43Z",
            }),
          };
        }
      },
    }),
    /stable published release/u,
  );
});

test("rejects an impossible published timestamp", async () => {
  const directory = await mkdtemp(join(tmpdir(), "norm-attestations-"));
  await Promise.all(assets.map((name) =>
    writeFile(join(directory, name), name)
  ));
  await assert.rejects(
    verifyReleaseAttestations({
      directory,
      version: "0.14.0",
      repository: "The-Migus-Group/norm",
      signerWorkflow: "The-Migus-Group/norm/.github/workflows/release.yml",
      sourceDigest: "a".repeat(40),
      sourceRef: "refs/heads/main",
      runner(command) {
        if (command === "gh") {
          return {
            status: 0,
            stdout: JSON.stringify({
              tagName: "v0.14.0",
              isDraft: false,
              isPrerelease: false,
              publishedAt: "2026-02-29T02:42:43Z",
            }),
          };
        }
      },
    }),
    /stable published release/u,
  );
});

test("validates release metadata without requiring attestations yet", async () => {
  const directory = await mkdtemp(join(tmpdir(), "norm-attestations-"));
  const calls = [];
  await verifyReleaseAttestations({
    directory,
    version: "0.14.0",
    repository: "The-Migus-Group/norm",
    signerWorkflow: "The-Migus-Group/norm/.github/workflows/release.yml",
    sourceDigest: "a".repeat(40),
    sourceRef: "refs/heads/main",
    metadataOnly: true,
    runner(command, args) {
      calls.push({ command, args });
      return {
        status: 0,
        stdout: JSON.stringify({
          tagName: "v0.14.0",
          isDraft: false,
          isPrerelease: false,
          publishedAt: "2026-12-20T02:42:43Z",
        }),
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], "release");
});

#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/u;

export async function verifyReleaseAttestations({
  directory,
  version,
  repository,
  signerWorkflow,
  sourceDigest,
  sourceRef = "refs/heads/main",
  metadataOnly = false,
  runner = spawnSync,
}) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository) ||
    !/^[0-9a-f]{40,64}$/u.test(sourceDigest) ||
    sourceRef !== "refs/heads/main" ||
    !signerWorkflow
  ) {
    throw new Error("Release attestation policy inputs are invalid");
  }
  const release = await githubJson(repository, version, runner);
  if (
    release.tag_name !== `v${version}` ||
    release.draft !== false ||
    release.prerelease !== false ||
    !isIsoUtcTimestamp(release.published_at)
  ) {
    throw new Error("Release is not a stable published release");
  }
  if (metadataOnly) return;
  const files = new Set(await readdir(directory));
  for (const name of [
    `norm-api-${version}.tar.gz`,
    `norm-idp-${version}.tar.gz`,
    `norm-sdk-${version}.tar.gz`,
    "SHA256SUMS",
    "release-manifest.json",
    "sbom.cdx.json",
  ]) {
    if (!files.has(name)) {
      throw new Error(`Required release asset is missing: ${name}`);
    }

    const result = runner("gh", [
      "attestation",
      "verify",
      resolve(directory, name),
      "--repo",
      repository,
      "--signer-workflow",
      signerWorkflow,
      "--source-ref",
      sourceRef,
      "--source-digest",
      sourceDigest,
      "--deny-self-hosted-runners",
      "--format",
      "json",
    ], { encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`GitHub attestation verification failed for ${name}`);
    }
    const output = JSON.parse(result.stdout);
    if (!Array.isArray(output) || output.length === 0) {
      throw new Error(`GitHub returned no verified attestation for ${name}`);
    }
  }
}

async function githubJson(repository, version, runner) {
  const result = runner("gh", [
    "release",
    "view",
    `v${version}`,
    "--repo",
    repository,
    "--json",
    "tagName,isDraft,isPrerelease,publishedAt",
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error("Unable to read release state");
  }
  const response = JSON.parse(result.stdout);
  return {
    tag_name: response.tagName,
    draft: response.isDraft,
    prerelease: response.isPrerelease,
    published_at: response.publishedAt,
  };
}

function isIsoUtcTimestamp(value) {
  const match = ISO_TIMESTAMP_PATTERN.exec(value ?? "");
  if (!match) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) &&
    date.getUTCFullYear() === Number(match[1]) &&
    date.getUTCMonth() + 1 === Number(match[2]) &&
    date.getUTCDate() === Number(match[3]) &&
    date.getUTCHours() === Number(match[4]) &&
    date.getUTCMinutes() === Number(match[5]) &&
    date.getUTCSeconds() === Number(match[6]);
}

async function main() {
  const packageManifest = JSON.parse(await readFile(resolve("package.json"), "utf8"));
  await verifyReleaseAttestations({
    directory: resolve(option("directory") ?? "release-artifacts"),
    version: packageManifest.version,
    repository: option("repository") ?? "The-Migus-Group/norm",
    signerWorkflow:
      option("signer-workflow") ??
      "The-Migus-Group/norm/.github/workflows/release.yml",
    sourceDigest: option("source-digest", true),
    sourceRef:
      option("source-ref") ??
      "refs/heads/main",
    metadataOnly: process.argv.includes("--metadata-only"),
  });
  console.log(
    process.argv.includes("--metadata-only")
      ? "Verified stable release metadata"
      : "Verified all release artifact attestations",
  );
}

function option(name, required = false) {
  const prefix = `--${name}=`;
  const entry = process.argv.find((value) => value.startsWith(prefix));
  const value = entry?.slice(prefix.length);
  if (required && !value) throw new Error(`--${name} is required`);
  return value;
}

if (await isMainModule(import.meta.url)) {
  await main();
}

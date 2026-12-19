#!/usr/bin/env node
import { isMainModule } from "./is-main-module.mjs";

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_MANIFESTS = [
  "package.json",
  "packages/idp/package.json",
  "packages/member-api/package.json",
  "packages/app-sdk/package.json",
];

const VERSION_CORE =
  "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)";
const SEMVER =
  VERSION_CORE +
  "(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?" +
  "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
export const SEMVER_PATTERN = new RegExp(`^${SEMVER}$`, "u");
export const RELEASE_TAG_PATTERN = new RegExp(`^v${VERSION_CORE}$`, "u");

export function isReleaseTag(value) {
  return RELEASE_TAG_PATTERN.test(value);
}

export function validateReleaseVersions(manifests, tag = "") {
  if (manifests.length === 0) throw new Error("No package manifests supplied");

  for (const manifest of manifests) {
    if (
      typeof manifest.version !== "string" ||
      !SEMVER_PATTERN.test(manifest.version)
    ) {
      throw new Error(`${manifest.path} has an invalid version`);
    }
  }

  const expectedVersion = manifests[0].version;
  for (const manifest of manifests.slice(1)) {
    if (manifest.version !== expectedVersion) {
      throw new Error(
        `${manifest.path} version ${manifest.version} does not match ${manifests[0].path} version ${expectedVersion}`,
      );
    }
  }

  if (tag && tag !== `v${expectedVersion}`) {
    throw new Error(
      `release tag ${tag} does not match workspace version ${expectedVersion}`,
    );
  }
  if (tag && !isReleaseTag(tag)) {
    throw new Error(`release tag ${tag} must use stable vX.Y.Z syntax`);
  }
  return expectedVersion;
}

async function run() {
  const tagArgument = process.argv.find((value) => value.startsWith("--tag="));
  const tag = tagArgument?.slice("--tag=".length) ?? "";
  const manifests = await Promise.all(
    PACKAGE_MANIFESTS.map(async (path) => ({
      path,
      version: JSON.parse(await readFile(resolve(process.cwd(), path), "utf8")).version,
    })),
  );

  const version = validateReleaseVersions(manifests, tag);
  process.stdout.write(`Validated Norm release version ${version}.\n`);
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

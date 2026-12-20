#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  lstat,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";
import { createReleaseSbom } from "./release-sbom.mjs";

const BLOCK_SIZE = 512;
const MANIFEST_NAME = "release-manifest.json";
const CHECKSUMS_NAME = "SHA256SUMS";
const SBOM_NAME = "sbom.cdx.json";
const OUTPUT_DIRECTORY = "release-artifacts";
const SCHEMA_VERSION = 1;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SOURCE_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const RELEASE_OUTPUT_FILE_PATTERN =
  /^(?:norm-(?:idp|api|sdk)-[0-9A-Za-z.+-]+\.tar\.gz|release-manifest\.json|SHA256SUMS|sbom\.cdx\.json)$/u;

const IDP_PATHS = Object.freeze({
  archivePrefix: "norm-idp",
  entryPoint: "dist/worker/worker.js",
  assets: "dist/browser",
  migrations: "migrations",
  configuration: "config/idp.wrangler.jsonc.example",
});

const API_PATHS = Object.freeze({
  archivePrefix: "norm-api",
  entryPoint: "dist/worker/worker.js",
  migrations: "migrations",
  configuration: "config/api.wrangler.jsonc.example",
});

const SDK_PATHS = Object.freeze({
  archivePrefix: "norm-sdk",
  package: "package/package.json",
  entryPoint: "package/dist/index.js",
  typesEntryPoint: "package/dist/types/index.d.ts",
});

export class ReleaseArtifactError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseArtifactError";
  }
}

function fail(message) {
  throw new ReleaseArtifactError(message);
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isRecord(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function assertExactKeys(value, expected, field) {
  if (!isRecord(value)) fail(`${field} must be an object`);
  const actual = Object.keys(value).sort();
  const required = [...expected].sort();
  const missing = required.filter((key) => !actual.includes(key));
  const unknown = actual.filter((key) => !required.includes(key));
  if (missing.length > 0) {
    fail(`${field} is missing required field(s): ${missing.join(", ")}`);
  }
  if (unknown.length > 0) {
    fail(`${field} contains unknown field(s): ${unknown.join(", ")}`);
  }
}

function assertString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

function assertSemver(value, field) {
  const text = assertString(value, field);
  if (!SEMVER_PATTERN.test(text)) fail(`${field} must be valid semantic version`);
  return text;
}

function assertRelativePath(value, field) {
  const path = assertString(value, field);
  if (
    isAbsolute(path) ||
    !/^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/u.test(path) ||
    path.includes("\\") ||
    path.startsWith("./") ||
    path.startsWith("../") ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    fail(`${field} must be a normalized relative path`);
  }
  return path;
}

function assertArchiveName(value, field, version, prefix) {
  const path = assertRelativePath(value, field);
  const expected = `${prefix}-${version}.tar.gz`;
  if (path !== expected) {
    fail(`${field} must be ${expected}`);
  }
}

function assertSha256(value, field) {
  const text = assertString(value, field);
  if (!SHA256_PATTERN.test(text)) fail(`${field} must be a lowercase SHA-256 digest`);
  return text;
}

function assertWorkerArtifact(
  value,
  field,
  version,
  paths,
  { assets = false } = {},
) {
  const keys = [
    "archive",
    "entryPoint",
    "migrations",
    "configuration",
    "sha256",
    "bytes",
  ];
  if (assets) keys.push("assets");
  assertExactKeys(
    value,
    keys,
    field,
  );
  assertArchiveName(value.archive, `${field}.archive`, version, paths.archivePrefix);
  for (const key of [
    "entryPoint",
    "migrations",
    "configuration",
    ...(assets ? ["assets"] : []),
  ]) {
    assertRelativePath(value[key], `${field}.${key}`);
  }
  assertSha256(value.sha256, `${field}.sha256`);
  if (!Number.isSafeInteger(value.bytes) || value.bytes <= 0) {
    fail(`${field}.bytes must be a positive integer`);
  }
}

export function validateReleaseManifest(manifest) {
  assertExactKeys(
    manifest,
    [
      "schemaVersion",
      "normVersion",
      "sourceCommit",
      "idp",
      "api",
      "sdk",
      "minimumWrangler",
      "minimumCompatibilityDate",
      "migrationBaseline",
    ],
    "release-manifest.json",
  );
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    fail(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  const version = assertSemver(manifest.normVersion, "normVersion");
  const sourceCommit = assertString(manifest.sourceCommit, "sourceCommit");
  if (
    !SOURCE_COMMIT_PATTERN.test(sourceCommit) ||
    sourceCommit !== sourceCommit.toLowerCase()
  ) {
    fail("sourceCommit must be a lowercase 40- or 64-character Git object ID");
  }
  assertWorkerArtifact(manifest.idp, "idp", version, IDP_PATHS, {
    assets: true,
  });
  assertWorkerArtifact(manifest.api, "api", version, API_PATHS);
  assertExactKeys(
    manifest.sdk,
    [
      "archive",
      "package",
      "entryPoint",
      "typesEntryPoint",
      "sha256",
      "bytes",
    ],
    "sdk",
  );
  assertArchiveName(
    manifest.sdk.archive,
    "sdk.archive",
    version,
    SDK_PATHS.archivePrefix,
  );
  for (const key of ["package", "entryPoint", "typesEntryPoint"]) {
    assertRelativePath(manifest.sdk[key], `sdk.${key}`);
  }
  assertSha256(manifest.sdk.sha256, "sdk.sha256");
  if (!Number.isSafeInteger(manifest.sdk.bytes) || manifest.sdk.bytes <= 0) {
    fail("sdk.bytes must be a positive integer");
  }
  assertSemver(manifest.minimumWrangler, "minimumWrangler");
  const compatibilityDate = assertString(
    manifest.minimumCompatibilityDate,
    "minimumCompatibilityDate",
  );
  if (
    !DATE_PATTERN.test(compatibilityDate) ||
    Number.isNaN(Date.parse(`${compatibilityDate}T00:00:00Z`)) ||
    new Date(`${compatibilityDate}T00:00:00Z`)
      .toISOString()
      .slice(0, 10) !== compatibilityDate
  ) {
    fail("minimumCompatibilityDate must be an ISO calendar date");
  }
  assertExactKeys(manifest.migrationBaseline, ["idp", "api"], "migrationBaseline");
  assertRelativePath(manifest.migrationBaseline.idp, "migrationBaseline.idp");
  assertRelativePath(manifest.migrationBaseline.api, "migrationBaseline.api");
  return manifest;
}

function normalizeArchivePath(path) {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\/+/u, "");
  return assertRelativePath(normalized, "archive entry");
}

function writeString(buffer, offset, length, value) {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength > length) fail(`Tar path is too long: ${value}`);
  encoded.copy(buffer, offset);
}

function writeOctal(buffer, offset, length, value) {
  const encoded = Buffer.from(`${value.toString(8).padStart(length - 1, "0")}\0`);
  if (encoded.byteLength > length) fail(`Tar numeric field is too large: ${value}`);
  encoded.copy(buffer, offset);
}

function tarPathFields(path) {
  const normalized = normalizeArchivePath(path);
  if (Buffer.byteLength(normalized) <= 100) {
    return { name: normalized, prefix: "" };
  }
  const slash = normalized.lastIndexOf("/");
  while (slash >= 0) {
    const prefix = normalized.slice(0, slash);
    const name = normalized.slice(slash + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) {
      return { name, prefix };
    }
    break;
  }
  fail(`Tar path cannot be represented in ustar format: ${normalized}`);
}

function createTarHeader(path, bytes) {
  const header = Buffer.alloc(BLOCK_SIZE);
  const { name, prefix } = tarPathFields(path);
  writeString(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, bytes.byteLength);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  writeString(header, 257, 6, "ustar\0");
  writeString(header, 263, 2, "00");
  if (prefix) writeString(header, 345, 155, prefix);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumText = `${checksum.toString(8).padStart(6, "0")}\0 `;
  Buffer.from(checksumText, "ascii").copy(header, 148);
  return header;
}

export function createTar(entries) {
  const blocks = [];
  const normalized = [...entries]
    .map((entry) => ({
      path: normalizeArchivePath(entry.path),
      content: Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content),
    }))
    .sort((left, right) => compareText(left.path, right.path));
  const seen = new Set();
  for (const entry of normalized) {
    if (seen.has(entry.path)) fail(`Duplicate archive entry: ${entry.path}`);
    seen.add(entry.path);
    blocks.push(createTarHeader(entry.path, entry.content), entry.content);
    const remainder = entry.content.byteLength % BLOCK_SIZE;
    if (remainder !== 0) {
      blocks.push(Buffer.alloc(BLOCK_SIZE - remainder));
    }
  }
  blocks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return Buffer.concat(blocks);
}

export function createGzipTar(entries) {
  const gzip = gzipSync(createTar(entries), { level: 9 });
  gzip.writeUInt32LE(0, 4);
  return gzip;
}

function parseOctal(buffer, offset, length, field) {
  const value = buffer
    .subarray(offset, offset + length)
    .toString("ascii")
    .replace(/\0.*$/u, "")
    .trim();
  if (!value) return 0;
  if (!/^[0-7]+$/u.test(value)) fail(`Invalid tar ${field}`);
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed)) fail(`Invalid tar ${field}`);
  return parsed;
}

function tarString(buffer, offset, length) {
  return buffer
    .subarray(offset, offset + length)
    .toString("utf8")
    .replace(/\0.*$/u, "");
}

export function readGzipTar(bytes) {
  let tar;
  try {
    tar = gunzipSync(bytes);
  } catch {
    fail("Archive is not valid gzip data");
  }
  const entries = new Map();
  let offset = 0;
  let sawEnd = false;
  while (offset + BLOCK_SIZE <= tar.byteLength) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    if (header.every((byte) => byte === 0)) {
      sawEnd = true;
      offset += BLOCK_SIZE;
      break;
    }
    const storedChecksum = parseOctal(header, 148, 8, "checksum");
    let computedChecksum = 0;
    for (let index = 0; index < header.byteLength; index += 1) {
      computedChecksum += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    if (storedChecksum !== computedChecksum) fail("Archive header checksum mismatch");
    if (tarString(header, 257, 6) !== "ustar") {
      fail("Archive entry does not use the supported ustar format");
    }
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    if (type !== "0") fail("Archive contains a non-regular file entry");
    const name = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const path = normalizeArchivePath(prefix ? `${prefix}/${name}` : name);
    if (entries.has(path)) fail(`Archive contains duplicate entry ${path}`);
    const size = parseOctal(header, 124, 12, "size");
    offset += BLOCK_SIZE;
    if (offset + size > tar.byteLength) fail(`Archive entry is truncated: ${path}`);
    entries.set(path, Buffer.from(tar.subarray(offset, offset + size)));
    offset += size;
    const remainder = size % BLOCK_SIZE;
    if (remainder !== 0) offset += BLOCK_SIZE - remainder;
  }
  if (!sawEnd) fail("Archive does not contain a valid tar end marker");
  return entries;
}

async function readJson(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    fail(
      `Unable to read ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(
      `Unable to parse ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function readRequired(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      fail(`Required release input must not be a symbolic link: ${path}`);
    }
    if (!info.isFile()) fail(`Required release input is not a file: ${path}`);
    return await readFile(path);
  } catch (error) {
    if (error instanceof ReleaseArtifactError) throw error;
    fail(
      `Unable to read required release input ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function listFiles(root, archivePrefix) {
  const entries = [];
  for (const item of await readdir(root, { withFileTypes: true })) {
    const path = resolve(root, item.name);
    if (item.isSymbolicLink()) fail(`Release input must not be a symbolic link: ${path}`);
    const archivePath = `${archivePrefix}/${item.name}`;
    if (item.isDirectory()) {
      entries.push(...await listFiles(path, archivePath));
    } else if (item.isFile()) {
      entries.push({ path: archivePath, content: await readFile(path) });
    }
  }
  return entries;
}

function syntheticWorkerPackage(source, main) {
  const fields = ["name", "version", "description", "license"];
  const metadata = {};
  for (const field of fields) {
    if (source[field] !== undefined) metadata[field] = source[field];
  }
  return {
    ...metadata,
    type: "module",
    private: false,
    main,
  };
}

async function collectWorkerEntries({
  repoRoot,
  packageRoot,
  paths,
  configurationSource,
  includeAssets = true,
}) {
  const packageJson = await readJson(resolve(packageRoot, "package.json"));
  const workerDirectory = resolve(packageRoot, "dist/worker");
  const workerEntries = (await listFiles(workerDirectory, "dist/worker"))
    .filter((entry) => !entry.path.endsWith("/README.md"));
  const migrationEntries = await listFiles(
    resolve(packageRoot, "migrations"),
    "migrations",
  );
  const browserEntries = includeAssets
    ? await listFiles(resolve(packageRoot, "dist/browser"), "dist/browser")
    : [];
  const entries = [
    ...workerEntries,
    ...browserEntries,
    ...migrationEntries,
    {
      path: "package.json",
      content: `${JSON.stringify(
        syntheticWorkerPackage(packageJson, paths.entryPoint),
        null,
        2,
      )}\n`,
    },
    {
      path: "README.md",
      content: await readRequired(
        resolve(repoRoot, "examples/cloudflare/README.md"),
      ),
    },
    {
      path: "LICENSE",
      content: await readRequired(resolve(repoRoot, "LICENSE")),
    },
    {
      path: paths.configuration,
      content: await readRequired(configurationSource),
    },
    {
      path: "config/.env.example",
      content: await readRequired(
        resolve(repoRoot, "examples/cloudflare/.env.example"),
      ),
    },
    {
      path: "config/deployment.example.json",
      content: await readRequired(
        resolve(
          repoRoot,
          "examples/cloudflare/deployment.example.json",
        ),
      ),
    },
  ];
  return { entries, packageJson };
}

async function releaseVersion(repoRoot) {
  const paths = [
    "package.json",
    "packages/idp/package.json",
    "packages/member-api/package.json",
    "packages/app-sdk/package.json",
  ];
  const manifests = await Promise.all(
    paths.map(async (path) => ({ path, ...(await readJson(resolve(repoRoot, path))) })),
  );
  const versions = manifests.map((manifest) =>
    assertSemver(manifest.version, `${manifest.path} version`),
  );
  if (new Set(versions).size !== 1) {
    fail("Workspace package versions do not match");
  }
  return versions[0];
}

function compatibilityDate(text, field) {
  const match = /["']?compatibility_date["']?\s*(?:=|:)\s*["'](\d{4}-\d{2}-\d{2})["']/u.exec(
    text,
  );
  if (!match) fail(`Unable to read compatibility date from ${field}`);
  return match[1];
}

async function releaseMetadata(repoRoot) {
  const workspace = await readFile(
    resolve(repoRoot, "pnpm-workspace.yaml"),
    "utf8",
  );
  const wrangler = /^\s+wrangler:\s*([0-9][0-9A-Za-z.-]*)\s*$/mu.exec(
    workspace,
  )?.[1];
  if (!wrangler) fail("Unable to read Wrangler version from pnpm-workspace.yaml");
  assertSemver(wrangler, "catalog Wrangler version");
  const idpDate = compatibilityDate(
    await readFile(resolve(repoRoot, "packages/idp/wrangler.toml"), "utf8"),
    "packages/idp/wrangler.toml",
  );
  const apiDate = compatibilityDate(
    await readFile(
      resolve(repoRoot, "packages/member-api/wrangler.jsonc"),
      "utf8",
    ),
    "packages/member-api/wrangler.jsonc",
  );
  return {
    minimumWrangler: wrangler,
    minimumCompatibilityDate: [idpDate, apiDate].sort().at(-1),
  };
}

async function migrationBaseline(packageRoot) {
  const migrationRoot = resolve(packageRoot, "migrations");
  const names = (await readdir(migrationRoot))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (names.length === 0) fail(`No migrations found in ${migrationRoot}`);
  return names[0];
}

async function resolveSourceCommit(repoRoot, supplied) {
  const candidate =
    supplied ??
    process.env.SOURCE_COMMIT ??
    process.env.GITHUB_SHA ??
    (() => {
      const result = spawnSync("git", ["rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
        shell: false,
      });
      if (result.status === 0) return result.stdout.trim();
      return "";
    })();
  const sourceCommit = String(candidate).trim().toLowerCase();
  if (!SOURCE_COMMIT_PATTERN.test(sourceCommit)) {
    fail("A 40- to 64-character source commit is required");
  }
  return sourceCommit;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function writeChecksumManifest(outputRoot, files) {
  const lines = [];
  for (const path of [...files].sort()) {
    const bytes = await readFile(resolve(outputRoot, path));
    lines.push(`${sha256(bytes)}  ${path}`);
  }
  await writeFile(resolve(outputRoot, CHECKSUMS_NAME), `${lines.join("\n")}\n`);
}

function archiveDescriptor(archive, bytes) {
  return {
    archive,
    sha256: sha256(bytes),
    bytes: bytes.byteLength,
  };
}

async function prepareOutputDirectory(output) {
  let info;
  try {
    info = await lstat(output);
  } catch (error) {
    if (error?.code === "ENOENT") {
      await mkdir(output, { recursive: true });
      return;
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail(`Release output must be a regular directory: ${output}`);
  }
  for (const entry of await readdir(output, { withFileTypes: true })) {
    if (!entry.isFile() || !RELEASE_OUTPUT_FILE_PATTERN.test(entry.name)) {
      fail(
        `Release output contains unrelated content and will not be deleted: ${entry.name}`,
      );
    }
    await rm(resolve(output, entry.name), { force: true });
  }
}

export async function buildReleaseArtifacts({
  repoRoot = process.cwd(),
  outputRoot = resolve(repoRoot, OUTPUT_DIRECTORY),
  sourceCommit,
} = {}) {
  const root = resolve(repoRoot);
  const output = resolve(outputRoot);
  if (output === root || output === dirname(root) || !output.startsWith(`${root}${sep}`)) {
    fail(`Release output must be a child of the repository root: ${output}`);
  }
  const version = await releaseVersion(root);
  const resolvedCommit = await resolveSourceCommit(root, sourceCommit);
  const metadata = await releaseMetadata(root);

  const idp = await collectWorkerEntries({
    repoRoot: root,
    packageRoot: resolve(root, "packages/idp"),
    paths: IDP_PATHS,
    configurationSource: resolve(
      root,
      "examples/cloudflare/idp.wrangler.jsonc.example",
    ),
  });
  const api = await collectWorkerEntries({
    repoRoot: root,
    packageRoot: resolve(root, "packages/member-api"),
    paths: API_PATHS,
    configurationSource: resolve(
      root,
      "examples/cloudflare/api.wrangler.jsonc.example",
    ),
    includeAssets: false,
  });
  const sdkDist = await listFiles(
    resolve(root, "packages/app-sdk/dist"),
    "package/dist",
  );
  const sdkPackage = await readJson(
    resolve(root, "packages/app-sdk/package.json"),
  );
  const sdkEntries = [
    ...sdkDist,
    {
      path: SDK_PATHS.package,
      content: `${JSON.stringify(sdkPackage, null, 2)}\n`,
    },
    {
      path: "package/README.md",
      content: await readRequired(
        resolve(root, "packages/app-sdk/README.md"),
      ),
    },
    {
      path: "package/LICENSE",
      content: await readRequired(
        resolve(root, "packages/app-sdk/LICENSE"),
      ),
    },
  ];

  const idpName = `${IDP_PATHS.archivePrefix}-${version}.tar.gz`;
  const apiName = `${API_PATHS.archivePrefix}-${version}.tar.gz`;
  const sdkName = `${SDK_PATHS.archivePrefix}-${version}.tar.gz`;
  const idpBytes = createGzipTar(idp.entries);
  const apiBytes = createGzipTar(api.entries);
  const sdkBytes = createGzipTar(sdkEntries);

  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    normVersion: version,
    sourceCommit: resolvedCommit,
    idp: {
      ...archiveDescriptor(idpName, idpBytes),
      entryPoint: IDP_PATHS.entryPoint,
      assets: IDP_PATHS.assets,
      migrations: IDP_PATHS.migrations,
      configuration: IDP_PATHS.configuration,
    },
    api: {
      ...archiveDescriptor(apiName, apiBytes),
      entryPoint: API_PATHS.entryPoint,
      migrations: API_PATHS.migrations,
      configuration: API_PATHS.configuration,
    },
    sdk: {
      ...archiveDescriptor(sdkName, sdkBytes),
      package: SDK_PATHS.package,
      entryPoint: SDK_PATHS.entryPoint,
      typesEntryPoint: SDK_PATHS.typesEntryPoint,
    },
    minimumWrangler: metadata.minimumWrangler,
    minimumCompatibilityDate: metadata.minimumCompatibilityDate,
    migrationBaseline: {
      idp: await migrationBaseline(resolve(root, "packages/idp")),
      api: await migrationBaseline(resolve(root, "packages/member-api")),
    },
  };
  validateReleaseManifest(manifest);

  await prepareOutputDirectory(output);
  await writeFile(resolve(output, idpName), idpBytes);
  await writeFile(resolve(output, apiName), apiBytes);
  await writeFile(resolve(output, sdkName), sdkBytes);
  await createReleaseSbom(
    resolve(root, "pnpm-lock.yaml"),
    resolve(output, SBOM_NAME),
    {
      normVersion: version,
      sourceCommit: resolvedCommit,
    },
  );
  await writeFile(
    resolve(output, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeChecksumManifest(output, [
    idpName,
    apiName,
    sdkName,
    MANIFEST_NAME,
    SBOM_NAME,
  ]);
  return manifest;
}

function parseChecksums(text) {
  const checksums = new Map();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/u.exec(line);
    if (!match) fail(`Invalid checksum line: ${line}`);
    const path = assertRelativePath(match[2], "SHA256SUMS path");
    if (checksums.has(path)) fail(`Duplicate checksum path: ${path}`);
    checksums.set(path, match[1]);
  }
  if (checksums.size === 0) fail("SHA256SUMS is empty");
  return checksums;
}

function assertExpectedArchiveEntries(
  entries,
  descriptor,
  field,
  {
    packagePath,
    packageName,
    requiredPaths,
    migrationBaseline,
    assets,
  },
) {
  for (const path of requiredPaths) {
    if (!entries.has(path)) fail(`${field} archive is missing required path ${path}`);
  }
  if (packagePath) {
    const packageBytes = entries.get(packagePath);
    if (!packageBytes) fail(`${field} archive is missing ${packagePath}`);
    let metadata;
    try {
      metadata = JSON.parse(packageBytes.toString("utf8"));
    } catch {
      fail(`${field} archive has invalid package metadata`);
    }
    if (metadata.version !== descriptor.version) {
      fail(`${field} package version does not match normVersion`);
    }
    if (metadata.name !== packageName) {
      fail(`${field} package name does not match the Norm package contract`);
    }
  }
  if (migrationBaseline) {
    const migrationPath = `${descriptor.migrations}/${migrationBaseline}`;
    if (!entries.has(migrationPath)) {
      fail(`${field} archive is missing migration baseline ${migrationPath}`);
    }
    const migrationFiles = [...entries.keys()].filter(
      (path) =>
        path.startsWith(`${descriptor.migrations}/`) && path.endsWith(".sql"),
    );
    if (migrationFiles.length === 0) fail(`${field} archive has no SQL migrations`);
  }
  if (assets) {
    const assetsPrefix = `${assets}/`;
    if (![...entries.keys()].some((path) => path.startsWith(assetsPrefix))) {
      fail(`${field} archive has no files under ${assets}`);
    }
  }
}

async function verifyChecksumSet(directory, manifest, files) {
  const checksumText = await readRequired(resolve(directory, CHECKSUMS_NAME)).then(
    (value) => value.toString("utf8"),
  );
  const checksums = parseChecksums(checksumText);
  const expected = [
    manifest.idp.archive,
    manifest.api.archive,
    manifest.sdk.archive,
    MANIFEST_NAME,
    SBOM_NAME,
  ].sort();
  const actual = [...checksums.keys()].sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    fail(
      `SHA256SUMS paths do not match the release manifest (expected ${expected.join(
        ", ",
      )})`,
    );
  }
  for (const path of expected) {
    const bytes = await readRequired(resolve(directory, path));
    const actualDigest = sha256(bytes);
    if (actualDigest !== checksums.get(path)) {
      fail(`Checksum mismatch for ${path}`);
    }
    files.set(path, bytes);
  }
}

export async function verifyReleaseArtifacts({
  directory = resolve(process.cwd(), OUTPUT_DIRECTORY),
  expectedSourceCommit,
} = {}) {
  const releaseRoot = resolve(directory);
  const manifestBytes = await readRequired(resolve(releaseRoot, MANIFEST_NAME));
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    fail(`${MANIFEST_NAME} is not valid JSON`);
  }
  validateReleaseManifest(manifest);
  if (
    expectedSourceCommit &&
    manifest.sourceCommit !== expectedSourceCommit.toLowerCase()
  ) {
    fail(
      `sourceCommit mismatch: expected ${expectedSourceCommit.toLowerCase()}, got ${manifest.sourceCommit}`,
    );
  }

  const files = new Map();
  await verifyChecksumSet(releaseRoot, manifest, files);
  for (const field of ["idp", "api", "sdk"]) {
    const descriptor = manifest[field];
    const actualDigest = sha256(files.get(descriptor.archive));
    if (actualDigest !== descriptor.sha256) {
      fail(`${field}.sha256 does not match ${descriptor.archive}`);
    }
    if (files.get(descriptor.archive).byteLength !== descriptor.bytes) {
      fail(`${field}.bytes does not match ${descriptor.archive}`);
    }
  }

  let sbom;
  try {
    sbom = JSON.parse(files.get(SBOM_NAME).toString("utf8"));
  } catch {
    fail(`${SBOM_NAME} is not valid JSON`);
  }
  if (
    !isRecord(sbom) ||
    sbom.bomFormat !== "CycloneDX" ||
    typeof sbom.specVersion !== "string" ||
    !Array.isArray(sbom.components)
  ) {
    fail(`${SBOM_NAME} is not a supported CycloneDX SBOM`);
  }

  const idpEntries = readGzipTar(files.get(manifest.idp.archive));
  const apiEntries = readGzipTar(files.get(manifest.api.archive));
  const sdkEntries = readGzipTar(files.get(manifest.sdk.archive));
  const version = manifest.normVersion;
  assertExpectedArchiveEntries(
    idpEntries,
    { ...manifest.idp, version },
    "idp",
    {
      packagePath: "package.json",
      packageName: "@the-migus-group/norm-idp",
      requiredPaths: [
        manifest.idp.entryPoint,
        manifest.idp.configuration,
        "README.md",
        "LICENSE",
        "config/.env.example",
      ],
      migrationBaseline: manifest.migrationBaseline.idp,
      assets: manifest.idp.assets,
    },
  );
  assertExpectedArchiveEntries(
    apiEntries,
    { ...manifest.api, version },
    "api",
    {
      packagePath: "package.json",
      packageName: "@the-migus-group/norm-api",
      requiredPaths: [
        manifest.api.entryPoint,
        manifest.api.configuration,
        "README.md",
        "LICENSE",
        "config/.env.example",
      ],
      migrationBaseline: manifest.migrationBaseline.api,
    },
  );
  assertExpectedArchiveEntries(
    sdkEntries,
    { ...manifest.sdk, version },
    "sdk",
    {
      packagePath: manifest.sdk.package,
      packageName: "@the-migus-group/norm-sdk",
      requiredPaths: [
        manifest.sdk.entryPoint,
        manifest.sdk.typesEntryPoint,
        "package/README.md",
        "package/LICENSE",
      ],
    },
  );
  return {
    manifest,
    archives: {
      idp: idpEntries,
      api: apiEntries,
      sdk: sdkEntries,
    },
  };
}

function option(name) {
  const prefix = `--${name}=`;
  const equal = process.argv.find((value) => value.startsWith(prefix));
  if (equal) return equal.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function run() {
  const command = process.argv[2] ?? "build";
  if (!["build", "verify"].includes(command)) {
    fail("Usage: release-artifacts.mjs <build|verify> [--directory=path]");
  }
  const repositoryRoot = resolve(option("root") ?? process.cwd());
  const rawDirectory = option("directory") ?? option("output") ?? OUTPUT_DIRECTORY;
  const directory = isAbsolute(rawDirectory)
    ? rawDirectory
    : resolve(repositoryRoot, rawDirectory);
  if (command === "build") {
    const manifest = await buildReleaseArtifacts({
      repoRoot: repositoryRoot,
      outputRoot: directory,
      sourceCommit: option("source-commit"),
    });
    await verifyReleaseArtifacts({
      directory,
      expectedSourceCommit: manifest.sourceCommit,
    });
    process.stdout.write(
      `Built and verified Norm ${manifest.normVersion} release artifacts in ${relative(
        repositoryRoot,
        directory,
      ).replaceAll("\\", "/")}.\n`,
    );
    return;
  }
  const result = await verifyReleaseArtifacts({
    directory,
    expectedSourceCommit: option("source-commit"),
  });
  process.stdout.write(
    `Verified Norm ${result.manifest.normVersion} release artifacts in ${relative(
      repositoryRoot,
      directory,
    ).replaceAll("\\", "/")}.\n`,
  );
}

if (await isMainModule(import.meta.url)) {
  run().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}

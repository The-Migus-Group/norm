#!/usr/bin/env node
import {
  createHash,
  createPublicKey,
  createSign,
} from "node:crypto";
import { isMainModule } from "./is-main-module.mjs";

const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/u;

export function githubAppKeyFingerprint(privateKey) {
  try {
    const publicKey = createPublicKey(privateKey);
    if (publicKey.asymmetricKeyType !== "rsa") {
      throw new Error("not-rsa");
    }
    const der = publicKey.export({ format: "der", type: "spki" });
    return `sha256:${createHash("sha256").update(der).digest("hex")}`;
  } catch {
    throw new Error("GitHub App private key is invalid");
  }
}

export async function verifyGitHubAppKey({
  appId,
  privateKey,
  expectedFingerprint,
  repository,
  fetchImpl = fetch,
  nowSeconds = () => Math.floor(Date.now() / 1_000),
  baseUrl = "https://api.github.com",
}) {
  if (!/^[1-9]\d*$/u.test(appId)) {
    throw new Error("GitHub App ID must be a positive integer");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) {
    throw new Error("GitHub repository must use owner/name syntax");
  }
  if (
    expectedFingerprint &&
    !FINGERPRINT_PATTERN.test(expectedFingerprint)
  ) {
    throw new Error("GitHub App fingerprint must use sha256 hexadecimal syntax");
  }
  const fingerprint = githubAppKeyFingerprint(privateKey);
  if (expectedFingerprint && fingerprint !== expectedFingerprint) {
    throw new Error("GitHub App key does not match the pinned fingerprint");
  }
  const numericAppId = Number(appId);
  if (!Number.isSafeInteger(numericAppId)) {
    throw new Error("GitHub App ID is too large");
  }
  const jwt = createJwt(privateKey, appId, nowSeconds());
  const app = await requestJson(fetchImpl, `${baseUrl}/app`, jwt);
  if (
    !app ||
    typeof app !== "object" ||
    app.id !== numericAppId ||
    typeof app.slug !== "string"
  ) {
    throw new Error("GitHub App identity does not match the configured App ID");
  }
  const installation = await requestJson(
    fetchImpl,
    `${baseUrl}/repos/${repository}/installation`,
    jwt,
  );
  if (
    !installation ||
    typeof installation !== "object" ||
    !Number.isSafeInteger(installation.id)
  ) {
    throw new Error("GitHub App is not installed for the source repository");
  }
  if (
    installation.app_id !== undefined &&
    installation.app_id !== numericAppId
  ) {
    throw new Error("GitHub App installation has an unexpected App ID");
  }
  if (
    installation.permissions?.contents !== "write" ||
    installation.permissions?.pull_requests !== "write"
  ) {
    throw new Error(
      "GitHub App installation lacks required contents or pull-request write permission",
    );
  }
  return {
    status: "ok",
    appId: numericAppId,
    appSlug: app.slug,
    repository,
    installationId: installation.id,
    keyFingerprint: fingerprint,
  };
}

function createJwt(privateKey, appId, now) {
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT" });
  const payload = encode({
    iat: now - 60,
    exp: now + 540,
    iss: appId,
  });
  const unsigned = `${header}.${payload}`;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    return `${unsigned}.${signer.sign(privateKey, "base64url")}`;
  } catch {
    throw new Error("GitHub App private key cannot sign an authentication token");
  }
}

async function requestJson(fetchImpl, url, jwt) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "User-Agent": "norm-release-app-verifier",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub App verification failed with HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error("GitHub App verification did not return valid JSON");
  }
}

async function run() {
  const discoverFingerprint =
    process.argv.includes("--discover-fingerprint");
  const expectedFingerprint =
    process.env.NORM_RELEASE_APP_KEY_FINGERPRINT;
  if (!expectedFingerprint && !discoverFingerprint) {
    throw new Error(
      "Release App fingerprint is required outside fingerprint discovery",
    );
  }
  const result = await verifyGitHubAppKey({
    appId: process.env.NORM_RELEASE_APP_CLIENT_ID ?? "",
    privateKey: process.env.NORM_RELEASE_APP_PRIVATE_KEY ?? "",
    expectedFingerprint,
    repository: process.env.GITHUB_REPOSITORY ?? "",
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (await isMainModule(import.meta.url)) {
  run().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}

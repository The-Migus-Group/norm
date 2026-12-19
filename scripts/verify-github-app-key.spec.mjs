import {
  generateKeyPairSync,
  verify,
} from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {
  githubAppKeyFingerprint,
  verifyGitHubAppKey,
} from "./verify-github-app-key.mjs";

test("verifies the release App JWT, fingerprint, and installation", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const fingerprint = githubAppKeyFingerprint(privateKey);
  const urls = [];
  const fetchImpl = async (input, init) => {
    const url = String(input);
    urls.push(url);
    const jwt = new Headers(init.headers)
      .get("authorization")
      .replace(/^Bearer /u, "");
    const [header, payload, signature] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.equal(claims.iss, "5959554");
    assert.equal(claims.iat, 1_700_000_000);
    assert.equal(claims.exp, 1_700_000_600);
    assert.equal(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
      true,
    );
    return url.endsWith("/app")
      ? Response.json({
          id: 5_959_554,
          slug: "norm-release-automation",
        })
      : Response.json({
          id: 186_652_474,
          app_id: 5_959_554,
          permissions: {
            contents: "write",
            pull_requests: "write",
          },
        });
  };
  const result = await verifyGitHubAppKey({
    appId: "5959554",
    privateKey,
    expectedFingerprint: fingerprint,
    repository: "The-Migus-Group/norm",
    nowSeconds: () => 1_700_000_060,
    fetchImpl,
  });
  assert.deepEqual(result, {
    status: "ok",
    appId: 5_959_554,
    appSlug: "norm-release-automation",
    repository: "The-Migus-Group/norm",
    installationId: 186_652_474,
    keyFingerprint: fingerprint,
  });
  assert.deepEqual(urls, [
    "https://api.github.com/app",
    "https://api.github.com/repos/The-Migus-Group/norm/installation",
  ]);
  await assert.rejects(
    verifyGitHubAppKey({
      appId: "5959554",
      privateKey,
      expectedFingerprint: `sha256:${"0".repeat(64)}`,
      repository: "The-Migus-Group/norm",
      fetchImpl,
    }),
    /pinned fingerprint/u,
  );
  await assert.doesNotReject(
    verifyGitHubAppKey({
      appId: "5959554",
      privateKey,
      repository: "The-Migus-Group/norm",
      nowSeconds: () => 1_700_000_060,
      fetchImpl,
    }),
  );
});

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const args = process.argv.slice(2);

function getArg(name) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function getArgWithEquals(name) {
  const prefix = `--${name}=`;
  const arg = args.find((value) => value.startsWith(prefix));
  return arg?.slice(prefix.length);
}

async function fetchJson(url, attempts, retryDelayMs) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json" },
      });
      const text = await response.text();
      let payload = null;
      if (text) {
        try { payload = JSON.parse(text); } catch { payload = null; }
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (payload === null) {
        throw new Error("Response was not JSON");
      }
      return payload;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  throw lastError;
}

async function fetchResponse(url, attempts, retryDelayMs, headers = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { headers });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  throw lastError;
}

export function hasMinimumHstsMaxAge(header, minimumSeconds = 15_552_000) {
  if (typeof header !== "string") return false;
  const match = header.match(/(?:^|[,\s;])max-age\s*=\s*(\d+)/iu);
  if (!match) return false;
  const maxAge = Number(match[1]);
  return Number.isSafeInteger(maxAge) && maxAge >= minimumSeconds;
}

async function run() {
  const issuer = (getArgWithEquals("issuer") ?? getArg("issuer"))?.replace(/\/+$/, "");
  const environment = getArgWithEquals("environment") ?? getArg("environment");
  const buildVersion = getArgWithEquals("build-version") ??
    getArg("build-version") ??
    JSON.parse(await readFile(resolve(import.meta.dirname, "../package.json"), "utf8")).version;
  const attempts = Number(getArgWithEquals("attempts") ?? getArg("attempts") ?? "5");
  const retryDelayMs = Number(
    getArgWithEquals("retry-delay-ms") ?? getArg("retry-delay-ms") ?? "3000"
  );

  if (!issuer) throw new Error("Missing required value: issuer");
  if (!environment) throw new Error("Missing required value: environment");
  if (environment !== "staging" && environment !== "production") {
    throw new Error("Environment must be staging or production");
  }

  const health = await fetchJson(`${issuer}/healthz`, attempts, retryDelayMs);
  if (health.status !== "ok") {
    throw new Error("Health verification failed");
  }
  if (health.environment !== environment) {
    throw new Error(
      `Health environment mismatch: expected ${environment}, got ${health.environment}`
    );
  }
  if (health.version !== buildVersion) {
    throw new Error(
      `Health build version mismatch: expected ${buildVersion}, got ${health.version}`
    );
  }

  const healthResponse = await fetchResponse(
    `${issuer}/healthz`,
    attempts,
    retryDelayMs,
  );
  const hsts = healthResponse.headers.get("strict-transport-security");
  const csp = healthResponse.headers.get("content-security-policy");
  if (!hasMinimumHstsMaxAge(hsts)) {
    throw new Error("Health response is missing a sufficient HSTS max-age");
  }
  if (!csp?.includes("frame-ancestors 'none'")) {
    throw new Error("Health response is missing the expected CSP framing policy");
  }

  const discovery = await fetchJson(
    `${issuer}/.well-known/openid-configuration`,
    attempts,
    retryDelayMs
  );
  if (discovery.issuer !== issuer) {
    throw new Error(`Discovery issuer mismatch: expected ${issuer}`);
  }
  const discoveryResponse = await fetchResponse(
    `${issuer}/.well-known/openid-configuration`,
    attempts,
    retryDelayMs,
    { Accept: "application/json", Origin: "https://attacker.example" },
  );
  if (discoveryResponse.headers.get("access-control-allow-origin")) {
    throw new Error("Discovery unexpectedly allowed an unregistered origin");
  }

  const jwks = await fetchJson(`${issuer}/api/auth/jwks`, attempts, retryDelayMs);
  if (!Array.isArray(jwks.keys)) {
    throw new Error("JWKS verification failed: keys array is unavailable");
  }

  console.log(
    JSON.stringify({
      status: "ok",
      environment,
      issuer,
      health: health.status,
      discoveryIssuer: discovery.issuer,
      buildVersion: health.version,
      jwksKeyCount: jwks.keys.length,
    })
  );
}

if (await isMainModule(import.meta.url)) {
  run().catch((error) => {
    console.error(`Deployment verification failed: ${error.message}`);
    process.exit(1);
  });
}

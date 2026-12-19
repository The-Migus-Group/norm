import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

function argument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const origin = argument("origin");
const environment = argument("environment");
const buildVersion = argument("build-version") ??
  JSON.parse(await readFile(resolve(import.meta.dirname, "../package.json"), "utf8")).version;
if (!origin || !environment) {
  throw new Error("--origin and --environment are required");
}

const requireAuth = process.argv.includes("--require-auth");
async function verify() {
  const response = await fetch(
    new URL(requireAuth ? "/v1/membership/me" : "/healthz", origin),
  );
  if (requireAuth) {
    if (response.status !== 401) {
      throw new Error(`Member API auth boundary returned ${response.status}, expected 401`);
    }
    if (response.headers.get("cache-control") !== "no-store") {
      throw new Error("Member API auth boundary did not disable caching");
    }
    const problem = await response.json();
    if (!["unauthorized", "invalid_token", "invalid_request"].includes(problem.error)) {
      throw new Error("Member API auth boundary returned an unexpected error");
    }
    process.stdout.write(`Verified member API authentication boundary at ${origin}.\n`);
    return;
  }
  if (!response.ok) throw new Error(`Member API health check failed: ${response.status}`);
  const body = await response.json();
  if (body.status !== "ok" || body.environment !== environment) {
    throw new Error("Member API health response does not match the requested environment");
  }
  if (body.version !== buildVersion) {
    throw new Error("Member API health response does not match the requested build version");
  }
  process.stdout.write(`Verified member API ${origin} for ${environment}.\n`);
}

await verify();

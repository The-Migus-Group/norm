import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

function argument(name, args = process.argv.slice(2)) {
  const prefix = `--${name}=`;
  return args.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

export async function verifyMemberApiDeployment({
  origin,
  environment,
  buildVersion,
  requireAuth = false,
  fetchImpl = fetch,
}) {
  if (!origin || !environment || !buildVersion) {
    throw new Error("--origin, --environment, and --build-version are required");
  }

  const requestUrl = new URL(
    requireAuth ? "/v1/membership/me" : "/healthz",
    origin,
  );
  const response = await fetchImpl(requestUrl, { redirect: "error" });
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.url && new URL(response.url).origin !== requestUrl.origin)
  ) {
    throw new Error("Member API deployment verification rejected a redirect");
  }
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
    return { status: "ok", mode: "auth", origin };
  }
  if (!response.ok) throw new Error(`Member API health check failed: ${response.status}`);
  const body = await response.json();
  if (body.status !== "ok" || body.environment !== environment) {
    throw new Error("Member API health response does not match the requested environment");
  }
  if (body.version !== buildVersion) {
    throw new Error("Member API health response does not match the requested build version");
  }
  return { status: "ok", mode: "health", origin, environment, buildVersion };
}

async function run() {
  const origin = argument("origin");
  const environment = argument("environment");
  const buildVersion = argument("build-version") ??
    JSON.parse(
      await readFile(resolve(import.meta.dirname, "../package.json"), "utf8"),
    ).version;
  const result = await verifyMemberApiDeployment({
    origin,
    environment,
    buildVersion,
    requireAuth: process.argv.includes("--require-auth"),
  });

  if (result.mode === "auth") {
    process.stdout.write(`Verified member API authentication boundary at ${origin}.\n`);
  } else {
    process.stdout.write(`Verified member API ${origin} for ${environment}.\n`);
  }
}

if (await isMainModule(import.meta.url)) {
  run().catch((error) => {
    process.stderr.write(
      `Member API deployment verification failed: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    process.exitCode = 1;
  });
}

#!/usr/bin/env node
import { isMainModule } from "./is-main-module.mjs";
// Runs the Playwright OIDC roundtrip against a local IdP Worker.
//
// Reuse mode: when IDP_BASE_URL is set, run the harness against an
// already-running dev server (fast local loop).
// Managed mode: otherwise build the browser bundle if needed, write a
// generated .dev.vars, start `wrangler dev` on :8791, wait for /healthz,
// run the harness, and always stop the server and restore the developer
// .dev.vars.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const idpDir = resolve(import.meta.dirname, "../packages/idp");
export const DEFAULT_PORT = 8791;
const READY_TIMEOUT_MS = parseTimeout("IDP_READY_TIMEOUT", 120_000);
const HARNESS_TIMEOUT_MS = parseTimeout("IDP_ROUNDTRIP_TIMEOUT", 300_000);
const LOG_TAIL_BYTES = 8_192;

export function idpPort() {
  const raw = process.env.IDP_PORT;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PORT;
}

export function idpBaseUrl() {
  return process.env.IDP_BASE_URL ?? `http://localhost:${idpPort()}`;
}

export function generateMailboxSecret() {
  return `mailbox-${randomBytes(24).toString("base64url")}`;
}
export async function isServerReady(baseUrl, timeoutMs) {
  const deadline = Date.now() + (timeoutMs ?? 2_000);
  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL("/healthz", baseUrl));
      if (response.ok) return true;
      await delay(500);
    } catch {
      await delay(500);
    }
  }
  return false;
}

export async function writeLocalDevVars({ devVarsPath, port, mailboxSecret }) {
  await writeFile(
    devVarsPath,
    [
      'ENVIRONMENT="development"',
      `IDP_ISSUER="http://localhost:${port}"`,
      `APP_ORIGIN="http://localhost:${port}"`,
      'LOG_LEVEL="debug"',
      'MAIL_FROM="no-reply@example.com"',
      'MAIL_PROVIDER="test"',
      'IDP_OIDC_CLIENT_ID="local-oidc-client"',
      'IDP_REDIRECT_URI="http://127.0.0.1:9393/callback"',
      `BETTER_AUTH_SECRET="${randomBytes(32).toString("base64url")}"`,
      `TEST_AUTH_SECRET="${mailboxSecret}"`,
      // wrangler.toml sets MEMBER_API_ORIGIN, which fail-closes without an
      // internal identity secret; generate one for the local run only.
      `INTERNAL_IDENTITY_SECRET="${randomBytes(32).toString("base64url")}"`,
      "",
    ].join("\n"),
    "utf8",
  );
}

// On Windows, .bin shims are .cmd files that spawn() rejects with EINVAL.
// Launch the underlying bin JS entry point directly.
export function workerBinLauncher(binPackageDir, relativeBinPath) {
  return {
    command: process.execPath,
    args: [join(binPackageDir, relativeBinPath)],
  };
}

export function wranglerLaunch() {
  return workerBinLauncher(idpDir, "node_modules/wrangler/bin/wrangler.js");
}

export function viteLaunch() {
  return workerBinLauncher(idpDir, "node_modules/vite/bin/vite.js");
}

// Hermetic local state so repeated runs never reuse JWKS keys encrypted with
// a previous run's BETTER_AUTH_SECRET.
export function persistRoot() {
  return process.env.NORM_E2E_STATE ?? "dist/e2e-state";
}

export function startIdpServer({ wranglerLaunch, port, persistTo, secretRotation }) {
  const { command, args } = wranglerLaunch;
  const child = spawn(
    command,
    [...args, "dev", "--port", String(port), "--persist-to", persistTo],
    {
      cwd: idpDir,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  child.stderr.on("data", (chunk) => chunks.push(chunk));
  child.logTail = () => {
    const text = Buffer.concat(chunks).toString("utf8");
    return text.slice(-LOG_TAIL_BYTES).trim();
  };
  return child;
}

export function stopServer(server) {
  return new Promise((resolvePromise) => {
    if (!server || server.exitCode !== null || server.signalCode) {
      resolvePromise();
      return;
    }
    server.once("exit", resolvePromise);
    server.kill("SIGTERM");
    setTimeout(() => {
      if (server.exitCode === null && !server.signalCode) server.kill("SIGKILL");
    }, 5_000).unref();
  });
}

export function spawnProcess(command, args, { cwd, onStdout, onStderr } = {}) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (onStdout) child.stdout.on("data", onStdout);
  if (onStderr) child.stderr.on("data", onStderr);
  return child;
}

export function waitForExit(child, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let timer;
    child.once("exit", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code, signal });
    });
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      rejectPromise(error);
    });
    if (timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectPromise(new Error(`The ${child.spawnfile} step timed out`));
      }, timeoutMs).unref();
    }
  });
}

export async function runMigrations({ wranglerLaunch, persistTo }) {
  const { command, args } = wranglerLaunch;
  const child = spawnProcess(
    command,
    [...args, "d1", "migrations", "apply", "norm-idp-local", "--local", "--persist-to", persistTo],
    { cwd: idpDir },
  );
  void await waitForExit(child, 120_000);
}

export async function waitForIdpServer(server, baseUrl) {
  const ready = await isServerReady(baseUrl, READY_TIMEOUT_MS);
  if (!ready) {
    throw new Error(
      `The IdP dev server did not become ready at ${baseUrl}\n${server.logTail()}`,
    );
  }
  return server;
}

export function buildHarnessEnv({ baseUrl, mailboxSecret }) {
  return {
    ...process.env,
    IDP_BASE_URL: baseUrl,
    IDP_TEST_ISSUER: new URL(baseUrl).origin,
    IDP_TEST_MAILBOX_SECRET: mailboxSecret,
  };
}

export async function runRoundtripHarness(env) {
  const tsxCli = join(idpDir, "node_modules/tsx/dist/cli.mjs");
  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [tsxCli, "scripts/oidc-roundtrip.ts"], {
      cwd: idpDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, HARNESS_TIMEOUT_MS).unref();
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, signal, stdout, stderr });
    });
  });
  return result;
}

export async function stashDevVars(devVarsPath, workspace) {
  try {
    const existing = await readFile(devVarsPath, "utf8");
    const savedPath = join(workspace, ".dev.vars.saved");
    await writeFile(savedPath, existing, "utf8");
    return savedPath;
  } catch {
    return undefined;
  }
}

export async function restoreDevVars(devVarsPath, savedPath) {
  if (!savedPath) {
    await rm(devVarsPath, { force: true });
    return;
  }
  const saved = await readFile(savedPath, "utf8");
  await writeFile(devVarsPath, saved, "utf8");
}

export async function ensureBrowserBundle() {
  try {
    await access(join(idpDir, "dist", "browser", "assets"));
    return;
  } catch {
    // fall through to the build
  }
  const { command, args } = viteLaunch();
  const code = await new Promise((resolvePromise) => {
    const child = spawn(command, [...args, "build", "--config", "vite.config.ts"], {
      cwd: idpDir,
      stdio: "inherit",
    });
    child.on("exit", (value) => resolvePromise(value ?? 1));
  });
  if (code !== 0) throw new Error("The browser bundle build failed");
}

export async function runRoundtripCommand() {
  const reuse = Boolean(process.env.IDP_BASE_URL);
  const port = idpPort();
  const baseUrl = idpBaseUrl();
  const mailboxSecret =
    process.env.IDP_TEST_MAILBOX_SECRET ?? generateMailboxSecret();
  let server;
  let workspace;
  let savedDevVars;
  let persistTo;
  const devVarsPath = join(idpDir, ".dev.vars");
  try {
    if (reuse) {
      if (!(await isServerReady(baseUrl))) {
        throw new Error(
          `IDP_BASE_URL is set but nothing responds at ${baseUrl}/healthz`,
        );
      }
    } else {
      workspace = await mkdtemp(join(tmpdir(), "norm-idp-e2e-"));
      persistTo = join(workspace, "wrangler-state");
      savedDevVars = await stashDevVars(devVarsPath, workspace);
      await writeLocalDevVars({ devVarsPath, port, mailboxSecret });
      await ensureBrowserBundle();
      await runMigrations({ wranglerLaunch: wranglerLaunch(), persistTo });
      server = startIdpServer({
        wranglerLaunch: wranglerLaunch(),
        port,
        persistTo,
      });
      await waitForIdpServer(server, baseUrl);
    }
    const outcome = await runRoundtripHarness(
      buildHarnessEnv({ baseUrl, mailboxSecret }),
    );
    if (outcome.stdout.trim()) process.stdout.write(`${outcome.stdout.trimEnd()}\n`);
    if (outcome.stderr.trim()) process.stderr.write(`${outcome.stderr.trimEnd()}\n`);
    if (outcome.code !== 0 || outcome.signal) {
      throw new Error(
        `The OIDC roundtrip harness failed (code=${outcome.code} signal=${outcome.signal ?? "none"})`,
      );
    }
    process.stdout.write(`OIDC roundtrip passed against ${baseUrl}\n`);
  } catch (error) {
    if (server?.logTail) {
      process.stderr.write(`----- wrangler dev tail -----\n${server.logTail()}\n`);
    }
    throw error;
  } finally {
    await stopServer(server);
    await restoreDevVars(devVarsPath, savedDevVars);
    if (workspace) await rmWithRetry(join(workspace, "wrangler-state"));
    if (workspace) await rm(workspace, { recursive: true, force: true });
  }
}

async function rmWithRetry(path, attempts = 5) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch {
      await delay(500 * (index + 1));
    }
  }
}

function parseTimeout(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function main() {
  await runRoundtripCommand();
}

const invokedDirectly = await isMainModule(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}

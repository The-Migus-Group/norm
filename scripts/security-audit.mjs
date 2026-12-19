import { readFile, rm } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { validateSecurityExceptions } from "./security-exceptions.mjs";

export function advisoryIsAllowed(advisory, exceptions) {
  const paths = (advisory.findings ?? [])
    .flatMap((finding) => finding.paths ?? [])
    .filter((path) => typeof path === "string");
  const modules = new Set([
    advisory.module_name,
  ].filter((value) => typeof value === "string"));

  return exceptions.some((exception) => {
    if (!exception.scope) return false;
    if (paths.some((path) => path.startsWith(exception.scope))) return true;
    return [...modules].some((module) => module === exception.scope);
  });
}

async function run() {
  const exceptionRaw = await readFile(resolve(process.cwd(), "security-exceptions.json"), "utf8");
  const exceptions = validateSecurityExceptions(JSON.parse(exceptionRaw));

  let reportText;
  if (process.platform === "win32") {
    const reportPath = resolve(process.cwd(), ".security-audit-report.json");
    const powershell = process.env.SystemRoot
      ? resolve(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    const command = `$ErrorActionPreference='Continue'; pnpm audit --json | Out-File -FilePath '${reportPath}' -Encoding utf8`;
    const result = spawnSync(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { cwd: process.cwd(), encoding: "utf8", shell: false },
    );
    if (result.error) {
      throw new Error(`pnpm audit failed to start: ${result.error?.message ?? "unknown error"}`);
    }
    try {
      reportText = await readFile(reportPath, "utf8");
    } finally {
      await rm(reportPath, { force: true });
    }
  } else {
    const result = spawnSync(
      "pnpm",
      ["audit", "--json"],
      { cwd: process.cwd(), encoding: "utf8", shell: false },
    );
    reportText = result.stdout ?? "";
  }
  let report;
  try {
    reportText = reportText.replace(/^\uFEFF/u, "");
    report = JSON.parse(reportText);
  } catch {
    throw new Error(
      `Unable to parse pnpm audit JSON output: ${JSON.stringify(reportText.slice(0, 120))}`,
    );
  }

  const blocked = Object.values(report.advisories ?? {})
    .filter((advisory) =>
      advisory.severity === "high" ||
      advisory.severity === "critical"
    )
    .filter((advisory) => !advisoryIsAllowed(advisory, exceptions));

  const allowed = Object.values(report.advisories ?? {})
    .filter((advisory) =>
      advisory.severity === "high" ||
      advisory.severity === "critical"
    )
    .filter((advisory) => advisoryIsAllowed(advisory, exceptions));

  const counts = report.metadata?.vulnerabilities ?? {};
  if (blocked.length > 0) {
    const summary = blocked
      .map((advisory) => `${advisory.severity}:${advisory.module_name}:${advisory.title}`)
      .join("\n");
    throw new Error(`Blocked high/critical dependency advisories:\n${summary}`);
  }

  process.stdout.write(
    `Security audit passed: ${counts.critical ?? 0} critical, ${counts.high ?? 0} high, ` +
    `${counts.moderate ?? 0} moderate, ${counts.low ?? 0} low; ` +
    `${allowed.length} high/critical advisory entry/entries covered by exception.\n`,
  );
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

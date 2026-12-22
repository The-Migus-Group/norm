import { readFile, rm } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { validateSecurityExceptions } from "./security-exceptions.mjs";

const VULNERABILITY_SEVERITIES = ["info", "low", "moderate", "high", "critical"];
const BLOCKED_SEVERITIES = new Set(VULNERABILITY_SEVERITIES);

export function severityIsBlocked(advisory) {
  return BLOCKED_SEVERITIES.has(advisory?.severity);
}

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

export function parseSecurityAuditReport(reportText, commandStatus) {
  if (commandStatus !== 0 && commandStatus !== 1) {
    throw new Error(`pnpm audit exited with unexpected status ${commandStatus}`);
  }
  let report;
  try {
    report = JSON.parse(reportText.replace(/^\uFEFF/u, ""));
  } catch {
    throw new Error(
      `Unable to parse pnpm audit JSON output: ${JSON.stringify(reportText.slice(0, 120))}`,
    );
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error("pnpm audit returned an invalid report object");
  }
  if (report.error !== undefined) {
    throw new Error("pnpm audit failed: audit registry or request did not complete");
  }
  if (
    !report.advisories ||
    typeof report.advisories !== "object" ||
    Array.isArray(report.advisories) ||
    !report.metadata?.vulnerabilities ||
    typeof report.metadata.vulnerabilities !== "object" ||
    Array.isArray(report.metadata.vulnerabilities) ||
    VULNERABILITY_SEVERITIES.some((severity) =>
      !Number.isInteger(report.metadata.vulnerabilities[severity]) ||
      report.metadata.vulnerabilities[severity] < 0
    )
  ) {
    throw new Error("pnpm audit returned an incomplete or unverifiable report");
  }
  const advisoryCounts = Object.fromEntries(
    VULNERABILITY_SEVERITIES.map((severity) => [severity, 0]),
  );
  for (const advisory of Object.values(report.advisories)) {
    if (
      !advisory ||
      typeof advisory !== "object" ||
      Array.isArray(advisory) ||
      typeof advisory.severity !== "string" ||
      !BLOCKED_SEVERITIES.has(advisory.severity) ||
      typeof advisory.module_name !== "string" ||
      advisory.module_name.length === 0 ||
      typeof advisory.title !== "string" ||
      advisory.title.length === 0
    ) {
      throw new Error("pnpm audit returned an invalid or incomplete advisory entry");
    }
    advisoryCounts[advisory.severity] += 1;
  }
  const mismatched = VULNERABILITY_SEVERITIES.find((severity) =>
    report.metadata.vulnerabilities[severity] !== advisoryCounts[severity]
  );
  if (mismatched) {
    throw new Error(
      `pnpm audit report count for ${mismatched} does not match its advisories`,
    );
  }
  const vulnerableCount = VULNERABILITY_SEVERITIES.reduce(
    (count, severity) => count + report.metadata.vulnerabilities[severity],
    0,
  );
  if ((commandStatus === 0) !== (vulnerableCount === 0)) {
    throw new Error(
      "pnpm audit status does not match the report vulnerability count",
    );
  }
  return report;
}

async function run() {
  const exceptionRaw = await readFile(resolve(process.cwd(), "security-exceptions.json"), "utf8");
  const exceptions = validateSecurityExceptions(JSON.parse(exceptionRaw));

  let reportText;
  let auditStatus;
  if (process.platform === "win32") {
    const reportPath = resolve(process.cwd(), ".security-audit-report.json");
    const powershell = process.env.SystemRoot
      ? resolve(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    const command =
      `$ErrorActionPreference='Continue'; ` +
      `& pnpm audit --json | Out-File -FilePath '${reportPath}' -Encoding utf8; ` +
      "exit $LASTEXITCODE";
    await rm(reportPath, { force: true });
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
      if (result.signal || (result.status !== 0 && result.status !== 1)) {
        throw new Error(
          `pnpm audit failed with status ${result.status} ` +
          `and signal ${result.signal ?? "none"}`,
        );
      }
      auditStatus = result.status;
    } finally {
      await rm(reportPath, { force: true });
    }
  } else {
    const result = spawnSync(
      "pnpm",
      ["audit", "--json"],
      { cwd: process.cwd(), encoding: "utf8", shell: false },
    );
    if (result.error) {
      throw new Error(`pnpm audit failed to start: ${result.error.message}`);
    }
    if (result.signal || (result.status !== 0 && result.status !== 1)) {
      throw new Error(
        `pnpm audit failed with status ${result.status} ` +
        `and signal ${result.signal ?? "none"}`,
      );
    }
    auditStatus = result.status;
    reportText = result.stdout ?? "";
  }
  const report = parseSecurityAuditReport(reportText, auditStatus);

  const blocked = Object.values(report.advisories ?? {})
    .filter(severityIsBlocked)
    .filter((advisory) => !advisoryIsAllowed(advisory, exceptions));

  const allowed = Object.values(report.advisories ?? {})
    .filter(severityIsBlocked)
    .filter((advisory) => advisoryIsAllowed(advisory, exceptions));

  const counts = report.metadata.vulnerabilities;
  if (blocked.length > 0) {
    const summary = blocked
      .map((advisory) => `${advisory.severity}:${advisory.module_name}:${advisory.title}`)
      .join("\n");
    throw new Error(`Blocked dependency advisories:\n${summary}`);
  }

  process.stdout.write(
    `Security audit passed: ${counts.critical} critical, ${counts.high} high, ` +
    `${counts.moderate} moderate, ${counts.low} low, ${counts.info} info; ` +
    `${allowed.length} advisory entry/entries covered by exception.\n`,
  );
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

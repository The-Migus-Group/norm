import { readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { isMainModule } from "./is-main-module.mjs";

export const QUALITY_LIMITS = Object.freeze({
  complexity: 15,
  "max-depth": 4,
  "max-lines-per-function": 150,
  "max-params": 5,
  "max-statements": 40,
});

const QUALITY_WORKSPACES = [
  {
    name: "@the-migus-group/norm-idp",
    directory: "packages/idp",
  },
  {
    name: "@the-migus-group/norm-sdk",
    directory: "packages/app-sdk",
  },
  {
    name: "@the-migus-group/norm-api",
    directory: "packages/member-api",
  },
];

const RULE_PATTERNS = Object.freeze({
  complexity: /complexity of (\d+)/u,
  "max-depth": /nested too deeply \((\d+)\)/u,
  "max-lines-per-function": /too many lines \((\d+)\)/u,
  "max-params": /too many parameters \((\d+)\)/u,
  "max-statements": /too many statements \((\d+)\)/u,
});

const BUDGET_PATH = resolve(process.cwd(), "quality-budget.json");

export function extractQualityMetric(ruleId, message) {
  const pattern = RULE_PATTERNS[ruleId];
  if (!pattern) return null;
  const match = pattern.exec(message);
  return match ? Number(match[1]) : null;
}

function ruleArguments() {
  return Object.entries(QUALITY_LIMITS).map(([rule, limit]) => {
    const options = rule === "max-lines-per-function"
      ? ["warn", { max: limit, skipBlankLines: true, skipComments: true }]
      : ["warn", limit];
    return `${rule}:${JSON.stringify(options)}`;
  });
}

function sortAllowance(left, right) {
  return left.file.localeCompare(right.file) || left.rule.localeCompare(right.rule);
}

function normalizedAllowance(file, rule, metrics) {
  return {
    file,
    rule,
    metrics: [...metrics].sort((left, right) => left - right),
  };
}

function groupAllowances(entries) {
  const grouped = new Map();
  for (const entry of entries) {
    const key = `${entry.file}\0${entry.rule}`;
    const current = grouped.get(key) ?? [];
    current.push(entry.metric);
    grouped.set(key, current);
  }
  return [...grouped.entries()]
    .map(([key, metrics]) => {
      const [file, rule] = key.split("\0");
      return normalizedAllowance(file, rule, metrics);
    })
    .sort(sortAllowance);
}

function parseEslintReport(text, root, cwd, packageName) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error(`Unable to parse ESLint JSON for ${packageName}: ${text.slice(0, 160)}`);
  }
  if (!Array.isArray(report)) {
    throw new Error(`ESLint returned an invalid report for ${packageName}`);
  }

  const entries = [];
  for (const result of report) {
    const file = relative(root, resolve(cwd, result.filePath))
      .replaceAll("\\", "/");
    for (const message of result.messages ?? []) {
      const metric = extractQualityMetric(message.ruleId, message.message ?? "");
      if (metric === null) continue;
      entries.push({ file, rule: message.ruleId, metric });
    }
  }
  return groupAllowances(entries);
}

export function compareQualityBudgets(expected, actual) {
  const expectedMap = new Map(
    expected.map((entry) => [`${entry.file}\0${entry.rule}`, entry.metrics]),
  );
  const actualMap = new Map(
    actual.map((entry) => [`${entry.file}\0${entry.rule}`, entry.metrics]),
  );
  const differences = [];

  for (const [key, expectedMetrics] of expectedMap) {
    const actualMetrics = actualMap.get(key);
    const label = key.replace("\0", " / ");
    if (!actualMetrics) {
      differences.push(`${label}: legacy allowance is stale and must be removed`);
      continue;
    }
    if (JSON.stringify(expectedMetrics) !== JSON.stringify(actualMetrics)) {
      differences.push(
        `${label}: expected [${expectedMetrics.join(", ")}], observed ` +
        `[${actualMetrics.join(", ")}]`,
      );
    }
  }
  for (const [key] of actualMap) {
    if (expectedMap.has(key)) continue;
    differences.push(
      `${key.replace("\0", " / ")}: new threshold violation is not budgeted`,
    );
  }
  return differences;
}

export function qualityBudgetCanDecrease(expected, actual) {
  const expectedMap = new Map(
    expected.map((entry) => [`${entry.file}\0${entry.rule}`, entry.metrics]),
  );
  for (const entry of actual) {
    const oldMetrics = expectedMap.get(`${entry.file}\0${entry.rule}`);
    if (!oldMetrics || entry.metrics.length > oldMetrics.length) return false;
    const available = [...oldMetrics].sort((left, right) => left - right);
    for (const metric of [...entry.metrics].sort((left, right) => right - left)) {
      const match = available.findIndex((candidate) => candidate >= metric);
      if (match < 0) return false;
      available.splice(match, 1);
    }
  }
  return true;
}

export function validateQualityBudget(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("quality-budget.json must contain an object");
  }
  if (Object.keys(value).some((key) =>
    !["version", "limits", "allowances"].includes(key)
  )) {
    throw new Error("quality-budget.json contains an unknown top-level field");
  }
  if (value.version !== 1) {
    throw new Error("quality-budget.json version must be 1");
  }
  if (
    !value.limits ||
    typeof value.limits !== "object" ||
    JSON.stringify(Object.keys(value.limits).sort()) !==
      JSON.stringify(Object.keys(QUALITY_LIMITS).sort()) ||
    Object.entries(QUALITY_LIMITS).some(([key, limit]) =>
      value.limits[key] !== limit
    )
  ) {
    throw new Error("quality-budget.json limits do not match the enforced limits");
  }
  if (!Array.isArray(value.allowances)) {
    throw new Error("quality-budget.json allowances must be an array");
  }

  const seen = new Set();
  for (const [index, entry] of value.allowances.entries()) {
    const location = `quality-budget.json allowances[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${location} must be an object`);
    }
    if (Object.keys(entry).some((key) =>
      !["file", "rule", "metrics"].includes(key)
    )) {
      throw new Error(`${location} contains an unknown field`);
    }
    if (typeof entry.file !== "string" ||
        !/^packages\/(?:app-sdk|idp|member-api)\/src\/.+\.ts$/u.test(entry.file) ||
        typeof entry.rule !== "string" || !(entry.rule in QUALITY_LIMITS) ||
        !Array.isArray(entry.metrics) || entry.metrics.length === 0 ||
        entry.metrics.some((metric) =>
          !Number.isInteger(metric) || metric <= QUALITY_LIMITS[entry.rule]
        ) ||
        JSON.stringify(entry.metrics) !== JSON.stringify(
          [...entry.metrics].sort((left, right) => left - right),
        )) {
      throw new Error(`${location} is invalid`);
    }
    const key = `${entry.file}\0${entry.rule}`;
    if (seen.has(key)) throw new Error(`${location} duplicates ${entry.file} / ${entry.rule}`);
    seen.add(key);
  }
  return value.allowances;
}

function collectCurrentAllowances() {
  const root = process.cwd();
  const qualityRules = ruleArguments().flatMap((rule) => ["--rule", rule]);
  const allowances = [];
  const powershell = process.env.SystemRoot
    ? resolve(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";

  for (const workspace of QUALITY_WORKSPACES) {
    const cwd = resolve(root, workspace.directory);
    const args = [
      "exec",
      "eslint",
      "src/**/*.ts",
      "--ignore-pattern",
      "**/*.spec.ts",
      "--format",
      "json",
      ...qualityRules,
    ];
    const result = process.platform === "win32"
      ? spawnSync(
          powershell,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `& pnpm ${args.map((value) =>
              `'${value.replaceAll("'", "''")}'`
            ).join(" ")}`,
          ],
          { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
        )
      : spawnSync(
          "pnpm",
          args,
          { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
        );
    if (result.error) {
      throw new Error(`ESLint failed for ${workspace.name}: ${result.error.message}`);
    }
    validateEslintResult(result, workspace.name);
    allowances.push(...parseEslintReport(result.stdout, root, cwd, workspace.name));
  }
  return groupAllowances(
    allowances.flatMap((entry) =>
      entry.metrics.map((metric) => ({
        file: entry.file,
        rule: entry.rule,
        metric,
      }))
    ),
  );
}

export function validateEslintResult(result, packageName) {
  if (result.signal || result.status !== 0) {
    const stderr = typeof result.stderr === "string"
      ? result.stderr.trim().slice(0, 500)
      : "";
    throw new Error(
      `ESLint failed for ${packageName}` +
      `${result.status === null ? "" : ` with exit status ${result.status}`}` +
      `${result.signal ? ` and signal ${result.signal}` : ""}` +
      `${stderr ? `: ${stderr}` : ""}`,
    );
  }
  if (typeof result.stdout !== "string") {
    throw new Error(`ESLint returned no JSON output for ${packageName}`);
  }
}

async function readBudget() {
  let raw;
  try {
    raw = await readFile(BUDGET_PATH, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("quality-budget.json is missing; initialize it once from a clean baseline");
    }
    throw error;
  }
  return validateQualityBudget(JSON.parse(raw));
}

export async function writeBudget(path, allowances) {
  await writeFile(
    path,
    `${JSON.stringify({
      version: 1,
      limits: QUALITY_LIMITS,
      allowances,
    }, null, 2)}\n`,
    "utf8",
  );
}

export async function updateQualityBudget(path, expected, actual) {
  if (!qualityBudgetCanDecrease(expected, actual)) {
    throw new Error(
      "Quality budget update rejected: the update introduces or increases threshold debt",
    );
  }
  await writeBudget(path, actual);
}

async function run() {
  const actual = collectCurrentAllowances();
  if (process.argv.includes("--init")) {
    try {
      await readFile(BUDGET_PATH);
      throw new Error("quality-budget.json already exists; --init will not overwrite it");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await writeBudget(BUDGET_PATH, actual);
    process.stdout.write(`Initialized quality budget with ${actual.length} legacy group(s).\n`);
    return;
  }

  const expected = await readBudget();
  if (process.argv.includes("--update")) {
    await updateQualityBudget(BUDGET_PATH, expected, actual);
    process.stdout.write(`Updated quality budget to ${actual.length} legacy group(s).\n`);
    return;
  }

  const differences = compareQualityBudgets(expected, actual);
  if (differences.length > 0) {
    throw new Error(`Quality budget check failed:\n${differences.join("\n")}`);
  }
  process.stdout.write(
    `Quality budget passed at ${Object.keys(QUALITY_LIMITS).length} strict limits ` +
    `with ${actual.length} non-increasing legacy group(s).\n`,
  );
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

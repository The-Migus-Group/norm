import { readdir, readFile } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SHA_PATTERN = /^[0-9a-f]{40}$/iu;
const GITHUB_APP_TOKEN_ACTION = "actions/create-github-app-token";
const WRITE_ALL_PATTERN = /^\s*permissions\s*:\s*(?:write-all|["']write-all["'])\s*$/imu;
const WRITABLE_PERMISSION_PATTERN = /^\s*([a-z-]+)\s*:\s*(write|write-all)\s*$/gimu;
const ALWAYS_ALLOWED_WRITE_PERMISSIONS = new Set(["attestations", "id-token"]);
const RELEASE_WORKFLOW = "release.yml";
const RELEASE_ALLOWED_WRITE_PERMISSIONS = new Set(["contents", "packages"]);
const GITHUB_PERMISSIONS = new Set([
  "actions",
  "artifact-metadata",
  "attestations",
  "checks",
  "contents",
  "deployments",
  "discussions",
  "id-token",
  "issues",
  "models",
  "packages",
  "pages",
  "pull-requests",
  "repository-projects",
  "security-events",
  "statuses",
]);

export function validateActionsSecurityText(text, fileName) {
  const lines = text.split(/\r?\n/u);
  let runBlockIndent = null;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const indentation = rawLine.search(/\S/u);
    if (runBlockIndent !== null) {
      if (indentation < 0 || indentation > runBlockIndent) {
        if (rawLine.includes("${{")) {
          throw new Error(
            `${fileName}:${index + 1} interpolates an Actions expression directly into a run script`,
          );
        }
        continue;
      }
      runBlockIndent = null;
    }

    let line = rawLine.trim();
    if (line.startsWith("- ")) line = line.slice(2).trim();
    const runMatch = /^run:\s*(.*)$/u.exec(line);
    if (runMatch) {
      if (runMatch[1].includes("${{")) {
        throw new Error(
          `${fileName}:${index + 1} interpolates an Actions expression directly into a run script`,
        );
      }
      if (/^[|>][1-9]?[+-]?$/u.test(runMatch[1])) {
        runBlockIndent = indentation < 0 ? 0 : indentation;
      }
      continue;
    }

    if (!line.startsWith("uses:")) continue;
    const uses = line.slice("uses:".length).trim();
    if (!uses) {
      throw new Error(`${fileName}:${index + 1} has an empty uses value`);
    }
    if (uses.startsWith("./")) continue;
    const match = /^([^@\s]+)@([^\s]+)$/u.exec(uses);
    if (!match) {
      throw new Error(`${fileName}:${index + 1} has an invalid uses value`);
    }
    if (!SHA_PATTERN.test(match[2])) {
      throw new Error(`${fileName}:${index + 1} uses an unpinned Action: ${uses}`);
    }
    if (uses.startsWith(`${GITHUB_APP_TOKEN_ACTION}@`)) {
      validateGitHubAppTokenInputs(
        lines,
        index,
        indentation,
        fileName,
      );
    }
  }

  if (WRITE_ALL_PATTERN.test(text)) {
    throw new Error(`${fileName} requests write-all outside the approved read-only policy`);
  }
  for (const match of text.matchAll(WRITABLE_PERMISSION_PATTERN)) {
    const permission = match[1].toLowerCase();
    if (!GITHUB_PERMISSIONS.has(permission)) continue;
    const allowed =
      ALWAYS_ALLOWED_WRITE_PERMISSIONS.has(permission) ||
      (fileName === RELEASE_WORKFLOW &&
        RELEASE_ALLOWED_WRITE_PERMISSIONS.has(permission));
    if (!allowed) {
      throw new Error(
        `${fileName} requests ${permission}: write outside the approved permission policy`,
      );
    }
  }
}

function validateGitHubAppTokenInputs(lines, usesIndex, indentation, fileName) {
  const inputs = new Set();
  for (let index = usesIndex + 1; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const lineIndentation = rawLine.search(/\S/u);
    if (lineIndentation >= 0 && lineIndentation < indentation) break;
    const input = /^([a-z-]+)\s*:/u.exec(rawLine.trim())?.[1];
    if (input) inputs.add(input);
  }
  if (inputs.has("client-id")) {
    throw new Error(
      `${fileName}:${usesIndex + 1} passes unsupported client-id to create-github-app-token; use app-id`,
    );
  }
  for (const requiredInput of ["app-id", "private-key"]) {
    if (!inputs.has(requiredInput)) {
      throw new Error(
        `${fileName}:${usesIndex + 1} create-github-app-token is missing ${requiredInput}`,
      );
    }
  }
}

async function run() {
  const workflowDirectory = resolve(process.cwd(), ".github/workflows");
  const entries = await readdir(workflowDirectory, { withFileTypes: true });
  const workflows = entries.filter((entry) =>
    entry.isFile() &&
    (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml"))
  );
  if (workflows.length === 0) {
    throw new Error("No GitHub Actions workflows found");
  }

  for (const entry of workflows) {
    const path = resolve(workflowDirectory, entry.name);
    const text = await readFile(path, "utf8");
    validateActionsSecurityText(text, entry.name);
  }

  process.stdout.write(`Validated ${workflows.length} GitHub Actions workflow(s).\n`);
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

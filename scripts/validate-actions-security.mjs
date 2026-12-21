import { readdir, readFile } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";
import { parseDocument } from "yaml";

const SHA_PATTERN = /^[0-9a-f]{40}$/iu;
const GITHUB_APP_TOKEN_ACTION = "actions/create-github-app-token";
const RELEASE_WORKFLOW = "release.yml";
const RELEASE_ALLOWED_WRITE_PERMISSIONS = new Set([
  "attestations",
  "contents",
  "id-token",
  "packages",
]);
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
  const workflow = parseWorkflow(text, fileName);
  validateWorkflowPermissions(workflow, fileName);
  validateWorkflowJobs(workflow, fileName);
}

function parseWorkflow(text, fileName) {
  const document = parseDocument(text, {
    prettyErrors: true,
    uniqueKeys: true,
  });
  if (document.errors.length > 0) {
    throw new Error(
      `${fileName} is invalid YAML: ${document.errors.map((error) => error.message).join("; ")}`,
    );
  }
  let workflow;
  try {
    workflow = document.toJS({ maxAliasCount: 100 });
  } catch (error) {
    throw new Error(
      `${fileName} cannot be materialized safely: ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) {
    throw new Error(`${fileName} must contain a workflow mapping`);
  }
  return workflow;
}

function validateWorkflowPermissions(workflow, fileName) {
  validatePermissionSet(workflow.permissions, fileName, "workflow");
  if (workflow.jobs && typeof workflow.jobs === "object" && !Array.isArray(workflow.jobs)) {
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      if (job && typeof job === "object" && !Array.isArray(job)) {
        validatePermissionSet(job.permissions, fileName, `job ${jobName}`);
      }
    }
  }
}

function validatePermissionSet(permissions, fileName, location) {
  if (permissions === undefined) {
    if (location === "workflow") {
      throw new Error(`${fileName} is missing an explicit permissions policy`);
    }
    return;
  }
  if (permissions === "write-all" || permissions === "read-all") {
    if (permissions === "write-all") {
      throw new Error(`${fileName} ${location} requests write-all`);
    }
    return;
  }
  if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions)) {
    throw new Error(`${fileName} ${location} has invalid permissions`);
  }

  for (const [rawPermission, rawLevel] of Object.entries(permissions)) {
    const permission = rawPermission.toLowerCase();
    if (!GITHUB_PERMISSIONS.has(permission)) {
      throw new Error(`${fileName} ${location} requests unknown permission ${rawPermission}`);
    }
    if (typeof rawLevel !== "string") {
      throw new Error(`${fileName} ${location} has invalid permission level for ${permission}`);
    }
    const level = rawLevel.toLowerCase();
    if (!["read", "write", "none"].includes(level)) {
      throw new Error(`${fileName} ${location} has invalid permission level for ${permission}`);
    }
    if (!["write", "write-all"].includes(level)) continue;
    const allowed = fileName === RELEASE_WORKFLOW &&
      RELEASE_ALLOWED_WRITE_PERMISSIONS.has(permission);
    if (!allowed) {
      throw new Error(
        `${fileName} ${location} requests ${permission}: ${level} ` +
        "outside the approved permission policy",
      );
    }
  }
}

function validateWorkflowJobs(workflow, fileName) {
  if (workflow.jobs === undefined && Array.isArray(workflow.steps)) {
    validateSteps(workflow.steps, fileName, "workflow");
    return;
  }
  if (!workflow.jobs || typeof workflow.jobs !== "object" || Array.isArray(workflow.jobs)) {
    return;
  }

  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      throw new Error(`${fileName} job ${jobName} must be a mapping`);
    }
    if (job.uses !== undefined) {
      validateUses(job.uses, fileName, `job ${jobName}`, {});
    }
    if (job.steps === undefined) continue;
    validateSteps(job.steps, fileName, `job ${jobName}`);
  }
}

function validateSteps(steps, fileName, locationPrefix) {
  if (!Array.isArray(steps)) {
    throw new Error(`${fileName} ${locationPrefix} steps must be an array`);
  }
  for (const [index, step] of steps.entries()) {
      const location = `${locationPrefix} step ${index + 1}`;
      if (!step || typeof step !== "object" || Array.isArray(step)) {
        throw new Error(`${fileName} ${location} must be a mapping`);
      }
      if (step.run !== undefined) {
        if (typeof step.run !== "string") {
          throw new Error(`${fileName} ${location} has a non-string run value`);
        }
        if (step.run.includes("${{")) {
          throw new Error(
            `${fileName} ${location} interpolates an Actions expression ` +
            "directly into a run script",
          );
        }
      }
      if (step.uses !== undefined) {
        validateUses(step.uses, fileName, location, step.with ?? {});
      }
  }
}

function validateUses(value, fileName, location, inputs) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${fileName} ${location} has an empty or invalid uses value`);
  }
  if (value.startsWith("./")) return;
  const match = /^([^@\s]+)@([^\s]+)$/u.exec(value);
  if (!match) {
    throw new Error(`${fileName} ${location} has an invalid uses value`);
  }
  if (!SHA_PATTERN.test(match[2])) {
    throw new Error(`${fileName} ${location} uses an unpinned Action: ${value}`);
  }
  if (value.startsWith(`${GITHUB_APP_TOKEN_ACTION}@`)) {
    validateGitHubAppTokenInputs(inputs, location, fileName);
  }
}

function validateGitHubAppTokenInputs(inputs, location, fileName) {
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) {
    throw new Error(`${fileName} ${location} create-github-app-token has invalid inputs`);
  }
  const names = Object.keys(inputs);
  if (names.includes("client-id")) {
    throw new Error(
      `${fileName} ${location} passes unsupported client-id to create-github-app-token; use app-id`,
    );
  }
  for (const requiredInput of ["app-id", "private-key"]) {
    if (!names.includes(requiredInput)) {
      throw new Error(
        `${fileName} ${location} create-github-app-token is missing ${requiredInput}`,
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

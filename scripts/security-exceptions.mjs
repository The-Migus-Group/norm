import { readFile } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_FIELDS = [
  "id",
  "control",
  "scope",
  "owner",
  "reason",
  "compensating_control",
  "created_at",
  "expires_at",
  "evidence",
];

export function validateSecurityExceptions(value, now = new Date()) {
  if (!Array.isArray(value)) {
    throw new Error("Security exception register must be a JSON array");
  }

  const ids = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const exception = value[index];
    const location = `security-exceptions.json[${index}]`;
    if (!exception || typeof exception !== "object" || Array.isArray(exception)) {
      throw new Error(`${location} must be an object`);
    }

    for (const key of Object.keys(exception)) {
      if (!REQUIRED_FIELDS.includes(key)) {
        throw new Error(`${location} contains unknown field ${key}`);
      }
    }
    for (const field of REQUIRED_FIELDS) {
      if (typeof exception[field] !== "string" || exception[field].trim().length === 0) {
        throw new Error(`${location}.${field} must be a non-empty string`);
      }
    }
    if (!/^SEC-[A-Z0-9-]+$/u.test(exception.id)) {
      throw new Error(`${location}.id must match SEC-[A-Z0-9-]+`);
    }
    if (ids.has(exception.id)) {
      throw new Error(`${location}.id duplicates ${exception.id}`);
    }
    ids.add(exception.id);

    const createdAt = new Date(exception.created_at);
    const expiresAt = new Date(exception.expires_at);
    if (!Number.isFinite(createdAt.valueOf()) || !Number.isFinite(expiresAt.valueOf())) {
      throw new Error(`${location} has an invalid ISO timestamp`);
    }
    if (expiresAt <= createdAt) {
      throw new Error(`${location}.expires_at must be later than created_at`);
    }
    if (expiresAt <= now) {
      throw new Error(`${location}.expires_at is expired`);
    }
  }

  return value;
}

async function run() {
  const path = resolve(process.cwd(), "security-exceptions.json");
  const raw = await readFile(path, "utf8");
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("security-exceptions.json is not valid JSON");
  }
  validateSecurityExceptions(value);
  process.stdout.write(`Validated ${value.length} security exception(s).\n`);
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

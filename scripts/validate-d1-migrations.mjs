import { readFile, readdir, stat } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DANGEROUS_PATTERNS = [
  /\bDROP\s+(TABLE|COLUMN)\b/iu,
  /\bALTER\s+TABLE\b[\s\S]*\bDROP\b/iu,
  /\bTRUNCATE\s+(TABLE\b)?/iu,
  /\bDELETE\s+FROM\s+(?!member_search\b)/iu,
];

export function validateMigrationContent(path, content) {
  for (const pattern of DANGEROUS_PATTERNS) {
    const match = pattern.exec(content);
    if (match) {
      throw new Error(`${path} contains destructive migration pattern: ${match[0]}`);
    }
  }
  return true;
}

async function run() {
  const roots = process.argv
    .filter((value) => value.startsWith("--root="))
    .map((value) => value.slice("--root=".length))
    .filter(Boolean);
  if (roots.length === 0) {
    roots.push("packages/idp/migrations", "packages/member-api/migrations");
  }
  let migrationCount = 0;
  for (const rawRoot of roots) {
    const root = resolve(rawRoot);
    const info = await stat(root);
    if (!info.isDirectory()) throw new Error(`Migration root is not a directory: ${root}`);
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
      const path = resolve(root, entry.name);
      const content = await readFile(path, "utf8");
      validateMigrationContent(`${rawRoot}/${entry.name}`, content);
      migrationCount += 1;
    }
  }
  process.stdout.write(`Validated ${migrationCount} D1 migration(s).\n`);
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

import { readFile, readdir, stat } from "node:fs/promises";
import { isMainModule } from "./is-main-module.mjs";
import { resolve } from "node:path";

const DANGEROUS_PATTERNS = [
  /\bDROP\s+(TABLE|COLUMN)\b/iu,
  /\bALTER\s+TABLE\b[\s\S]*\bDROP\b/iu,
  /\bTRUNCATE\s+(TABLE\b)?/iu,
];

function normalizeMigrationSql(content) {
  let normalized = "";
  for (let index = 0; index < content.length; index += 1) {
    const quote = content[index];
    if (quote === "'" || quote === '"' || quote === "`" || quote === "[") {
      const closingQuote = quote === "[" ? "]" : quote;
      let quoted = "";
      index += 1;
      while (index < content.length) {
        if (content[index] !== closingQuote) {
          quoted += content[index];
          index += 1;
          continue;
        }
        if (content[index + 1] === closingQuote) {
          quoted += closingQuote;
          index += 2;
          continue;
        }
        break;
      }
      if (quoted === "") {
        normalized += " ";
      } else {
        normalized += " ";
        normalized += quoted.toLowerCase() === "member_search"
          ? "member_search"
          : "quoted_identifier";
        normalized += " ";
      }
      continue;
    }
    if (content.startsWith("/*", index)) {
      const end = content.indexOf("*/", index + 2);
      index = end < 0 ? content.length : end + 1;
      normalized += " ";
      continue;
    }
    if (content.startsWith("--", index)) {
      const end = content.indexOf("\n", index + 2);
      if (end < 0) {
        index = content.length;
      } else {
        index = end - 1;
      }
      normalized += " ";
      continue;
    }
    normalized += quote;
  }
  return normalized;
}

function identifierFollowing(content, offset) {
  const tail = content.slice(offset);
  const identifier = /^[^\s();,.]+/u.exec(tail)?.[0];
  if (!identifier) return null;
  const separator = tail.slice(identifier.length).trimStart()[0];
  return separator === "." ? `${identifier}.` : identifier;
}

function validateDeleteTargets(path, content) {
  const deleteFrom = /\bDELETE\s+FROM\s+/giu;
  for (const match of content.matchAll(deleteFrom)) {
    const target = identifierFollowing(content, match.index + match[0].length);
    if (target?.toLowerCase() !== "member_search") {
      throw new Error(
        `${path} contains destructive migration pattern: DELETE FROM ${target ?? ""}`,
      );
    }
  }
}

function validateRenames(path, content) {
  const renameTo =
    /\bALTER\s+TABLE\b[^;]*?\bRENAME\s+TO\s+/giu;
  for (const match of content.matchAll(renameTo)) {
    const target = identifierFollowing(content, match.index + match[0].length);
    if (target?.toLowerCase() === "member_search") {
      throw new Error(
        `${path} contains destructive migration pattern: RENAME TO ${target}`,
      );
    }
  }
}

export function validateMigrationContent(path, content) {
  const normalized = normalizeMigrationSql(content);
  validateDeleteTargets(path, normalized);
  validateRenames(path, normalized);
  for (const pattern of DANGEROUS_PATTERNS) {
    const match = pattern.exec(normalized);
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

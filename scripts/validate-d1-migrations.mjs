import { readFile, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isMainModule } from "./is-main-module.mjs";
import { relative, resolve } from "node:path";

const DANGEROUS_PATTERNS = [
  /\bDROP\s+(TABLE|COLUMN)\b/iu,
  /\bALTER\s+TABLE\b[\s\S]*\bDROP\b/iu,
  /\bTRUNCATE\s+(TABLE\b)?/iu,
];

// Reviewed, hash-pinned migrations that are allowed to delete rows or drop
// campaign-era objects. Each entry is an exact content hash, so any edit to
// the file requires a fresh review.
const APPROVED_CLEANUP_MIGRATIONS = new Map([
  [
    "packages/member-api/migrations/0016_authoritative_audience_migration.sql",
    "e9ab795b124b9f7066b099c3c53b2e40c29b8e6ed6133fd720862d7dea938e78",
  ],
]);

// Tables whose rows may be deleted only by the reviewed cleanup migrations.
const APPROVED_DELETE_TARGETS = new Set([
  "audience_migration_job",
]);

const APPROVED_TRIGGER_MIGRATIONS = new Map([
  [
    "packages/member-api/migrations/0004_application_approval_consent.sql",
    "e5d9ce11959f0ff07f4999c6819051e30195eb22735de675d9b87bfb68dd845e",
  ],
  [
    "packages/member-api/migrations/0006_application_approval_profile_detail.sql",
    "27f5bdc13c6dd9cf14a9179589bee56127ddee7286fd9bc427241de7d502752f",
  ],
  [
    "packages/member-api/migrations/0008_malformed_roles_hardening.sql",
    "3cd1c38ad4d6e00349b94445eae8aace2be9c4895c944b125a7bfc171261d4ae",
  ],
  [
    "packages/member-api/migrations/0010_application_approval_member_name.sql",
    "864a0f03f13ad60155da0b3c4acf9c2613c637247e961ef683bdb9e0ef64aafe",
  ],
  [
    "packages/member-api/migrations/0013_application_newsletter_intent.sql",
    "a7b142123cfbb1cf1f67d10160c9ebc2ebdeda278bfc978645c78372fbbf68e5",
  ],
  [
    "packages/member-api/migrations/0014_communication_evidence.sql",
    "4ac23642b3ccfd35fb816b71cf3d8208fbdcfe411f9ab8457eff60d5703809b5",
  ],
]);

const IMMUTABLE_MIGRATION_HASHES = new Map([
  ["packages/idp/migrations/0001_better_auth_idp.sql", "485f9b6ef281154216f4bc3cbc6d43ddecc1b8901552636ebdd26a4bbd0b68cd"],
  ["packages/idp/migrations/0002_scim.sql", "a8973c0e6709da9d1b88464289094f89b17fc79f79c457e46dd722b3413e65f4"],
  ["packages/idp/migrations/0003_magic_link_email_cooldown.sql", "79f29325457623409522e4e31032806ca0060ed868cbae58d82a38ba1a11fe2d"],
  ["packages/idp/migrations/0004_magic_link_rolling_email_limit.sql", "52b3142a0b140e54eab1b2e91c075cbb7bd17ecee09a622adc3207521590b6d2"],
  ["packages/idp/migrations/0005_email_delivery_events.sql", "27be5792fb15f20e61bca61f7e39d9381ceb553987ff740a91c8fa86764d679a"],
  ["packages/idp/migrations/0007_email_suppression.sql", "a68cd052fbba5507cedfc082bf0d7c5606e6095559bfc3d53d5db1b8e1bc8337"],
  ["packages/idp/migrations/0008_email_delivery_generalize.sql", "99da833e14b876ebd163441b56fc22021f6589c745518b44105366125eac4ce9"],
  ["packages/member-api/migrations/0001_initial.sql", "102f8d9a421d2778e6579707deb9c206aea23b3ad3e355d96d1caf154207a666"],
  ["packages/member-api/migrations/0002_email_outbox.sql", "ca77ae048d0ff656bf204390a9517cc5c01972b0a759b74e84bd48394ee6e029"],
  ["packages/member-api/migrations/0003_directory_listing_consent.sql", "2c3012deea5705c9242d9547466ff851bb31eba59fd6a6158cc0d8fbafd9c4eb"],
  ["packages/member-api/migrations/0004_application_approval_consent.sql", "e5d9ce11959f0ff07f4999c6819051e30195eb22735de675d9b87bfb68dd845e"],
  ["packages/member-api/migrations/0005_profile_detail_and_privacy.sql", "656649af09de6cc8cad76556fb11f012850bce70e9dbf73edeb9e02188ea183a"],
  ["packages/member-api/migrations/0006_application_approval_profile_detail.sql", "27f5bdc13c6dd9cf14a9179589bee56127ddee7286fd9bc427241de7d502752f"],
  ["packages/member-api/migrations/0007_member_directory_search.sql", "d66944d6ecaf31dfdc9b38682a8c31cdc9ee11061d106594c0a97180a6b2f0ae"],
  ["packages/member-api/migrations/0008_malformed_roles_hardening.sql", "3cd1c38ad4d6e00349b94445eae8aace2be9c4895c944b125a7bfc171261d4ae"],
  ["packages/member-api/migrations/0009_contact_routing_membership_index.sql", "448be8a3e3914bd099d3a7e832a8345a52a864bf0645358c0e31bb98c7d04715"],
  ["packages/member-api/migrations/0010_application_approval_member_name.sql", "864a0f03f13ad60155da0b3c4acf9c2613c637247e961ef683bdb9e0ef64aafe"],
  ["packages/member-api/migrations/0011_people_relationships.sql", "0dd62ec95d17bcc892af4e0f1212ab16f54580c2b00d6acefd6bc772aa52d63d"],
  ["packages/member-api/migrations/0012_newsletter_projection_repair.sql", "cc6abf75610a4dbb1cf8ded67e696190bbffac1eec7995d74c5fb66c05172b54"],
  ["packages/member-api/migrations/0013_application_newsletter_intent.sql", "a7b142123cfbb1cf1f67d10160c9ebc2ebdeda278bfc978645c78372fbbf68e5"],
  ["packages/member-api/migrations/0014_communication_evidence.sql", "4ac23642b3ccfd35fb816b71cf3d8208fbdcfe411f9ab8457eff60d5703809b5"],
  ["packages/member-api/migrations/0015_reconfirmation_campaigns.sql", "92590c8b3c40d71b3848f89f82ed266a1db590d6ad24a9dbd92c32ee1604b190"],
  ["packages/member-api/migrations/0016_authoritative_audience_migration.sql", "e9ab795b124b9f7066b099c3c53b2e40c29b8e6ed6133fd720862d7dea938e78"],
]);

const REQUIRED_TRIGGERS = new Map([
  [
    "packages/idp/migrations",
    [
      "rate_limit_bucket_insert_limit",
      "rate_limit_bucket_update_limit",
      "session_requires_active_user",
      "passkey_requires_active_user",
      "passkey_requires_active_user_update",
      "authorization_code_requires_active_user",
      "access_token_requires_active_user",
      "refresh_token_requires_active_user",
      "account_password_write_forbidden_insert",
      "account_password_write_forbidden_update",
      "magic_link_email_send_limit",
    ],
  ],
  [
    "packages/member-api/migrations",
    [
      "membership_application_preserve_disabled_member",
      "membership_application_approval",
      "membership_version_after_update",
      "membership_preserve_last_tenant_admin_update",
      "membership_preserve_last_tenant_admin_delete",
      "membership_preserve_last_tenant_contact_update",
      "membership_preserve_last_tenant_contact_delete",
      "membership_preserve_last_human_tenant_admin_update",
      "membership_preserve_last_human_tenant_admin_delete",
      "membership_require_human_tenant_admin_insert",
      "membership_require_human_tenant_admin_update",
    ],
  ],
]);

const PROTECTED_TRIGGER_TABLES = new Set([
  "rate_limit_bucket",
  "session",
  "passkey",
  "verification",
  "oauthaccesstoken",
  "oauthrefreshtoken",
  "account",
  "magic_link_email_send",
  "membership_application",
  "membership",
]);

function normalizeMigrationSql(content, preserveIdentifiers = false) {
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
      } else if (
        preserveIdentifiers &&
        /^[A-Za-z_][A-Za-z0-9_$]*$/u.test(quoted)
      ) {
        normalized += ` ${quoted.toLowerCase()} `;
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

function canonicalTriggerName(value) {
  const parts = value.split(".").map((part) => part.trim().toLowerCase());
  if (
    parts.length === 0 ||
    parts.length > 2 ||
    (parts.length === 2 && parts[0] !== "main") ||
    parts.some((part) =>
      part === "quoted_identifier" ||
      !/^[A-Za-z_][A-Za-z0-9_$]*$/u.test(part)
    )
  ) {
    return null;
  }
  return parts.at(-1);
}

function triggerStatements(normalized, keyword) {
  const marker = new RegExp(
    `\\b${keyword}\\s+(TEMP(?:ORARY)?\\s+)?TRIGGER\\b`,
    "giu",
  );
  const statements = [];
  for (const match of normalized.matchAll(marker)) {
    const remainder = normalized.slice(match.index + match[0].length);
    const nameMatch =
      /^\s*(?:(IF\s+(?:EXISTS|NOT\s+EXISTS))\s+)?((?:[A-Za-z_][A-Za-z0-9_$]*\s*\.\s*)?[A-Za-z_][A-Za-z0-9_$]*)(?=\s|;)/iu
        .exec(remainder);
    if (!nameMatch) {
      statements.push({
        raw: "",
        name: null,
        position: match.index,
        temporary: Boolean(match[1]),
        conditional: false,
      });
      continue;
    }
    statements.push({
      raw: nameMatch[2],
      name: canonicalTriggerName(nameMatch[2]),
      position: match.index,
      temporary: Boolean(match[1]),
      conditional: Boolean(nameMatch[1]),
      valid: validateTriggerDefinition(remainder, nameMatch[0]),
    });
  }
  return statements;
}

function validateTriggerDefinition(remainder, nameMatch) {
  const body = remainder.slice(nameMatch.length);
  const begin = /\bBEGIN\b/iu.exec(body);
  if (!begin || body.slice(0, begin.index).includes(";")) return false;
  const end = /\bEND\s*;/iu.exec(body.slice(begin.index));
  return Boolean(end);
}

function migrationContentHash(content) {
  return createHash("sha256")
    .update(content.replaceAll("\r\n", "\n"))
    .digest("hex");
}

function canonicalMigrationPath(path) {
  const canonical = relative(process.cwd(), resolve(path)).replaceAll("\\", "/");
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function protectedTriggerReplacementIsLegacy(path, content) {
  const normalizedPath = canonicalMigrationPath(path);
  const expectedHash = APPROVED_TRIGGER_MIGRATIONS.get(normalizedPath);
  return expectedHash !== undefined &&
    expectedHash === migrationContentHash(content);
}

function validateTriggerReplacements(path, content) {
  const normalized = normalizeMigrationSql(content, true);
  const drops = triggerStatements(normalized, "DROP");
  const creates = triggerStatements(normalized, "CREATE");
  const approvedTriggerMigration =
    protectedTriggerReplacementIsLegacy(path, content);
  for (const dropped of drops) {
    if (!dropped.name || dropped.temporary) {
      throw new Error(
        `${path} contains destructive migration pattern: ` +
        `invalid DROP TRIGGER ${dropped.raw}`,
      );
    }
    const replacement = creates.find((created) =>
      created.name === dropped.name &&
      created.position > dropped.position &&
      !created.temporary &&
      !created.conditional
    );
    if (!replacement) {
      throw new Error(
        `${path} contains destructive migration pattern: DROP TRIGGER ${dropped.raw}`,
      );
    }
    if (!replacement.valid) {
      throw new Error(
        `${path} contains an invalid replacement for trigger ${dropped.name}`,
      );
    }
    if (!approvedTriggerMigration) {
      throw new Error(
        `${path} cannot replace trigger ${dropped.name}; the exact migration ` +
        "hash must be added to the reviewed approval register",
      );
    }
  }
}

export function validateTriggerInventory(root, contents) {
  const required = REQUIRED_TRIGGERS.get(canonicalMigrationPath(root));
  if (!required) {
    throw new Error(`Unrecognized D1 migration root: ${root}`);
  }
  const defined = new Set();
  for (const content of contents) {
    const normalized = normalizeMigrationSql(content, true);
    for (const created of triggerStatements(normalized, "CREATE")) {
      if (
        created.name &&
        created.valid &&
        !created.temporary &&
        !created.conditional
      ) {
        defined.add(created.name);
      }
    }
  }
  const missing = required.filter((name) => !defined.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${root} is missing required protected trigger(s): ${missing.join(", ")}`,
    );
  }
  return true;
}

export function validateImmutableMigrationInventory(root, fileNames) {
  const canonicalRoot = canonicalMigrationPath(root);
  if (!REQUIRED_TRIGGERS.has(canonicalRoot)) {
    throw new Error(`Unrecognized D1 migration root: ${root}`);
  }
  const actual = new Set(
    fileNames.map((file) => `${canonicalRoot}/${file.replaceAll("\\", "/")}`),
  );
  const missing = [...IMMUTABLE_MIGRATION_HASHES.keys()]
    .filter((path) => path.startsWith(`${canonicalRoot}/`))
    .filter((path) => !actual.has(path));
  if (missing.length > 0) {
    throw new Error(
      `${root} is missing immutable applied migration(s): ${missing.join(", ")}`,
    );
  }
  return true;
}

function identifierFollowing(content, offset) {
  const tail = content.slice(offset);
  const identifier = /^[^\s();,.]+/u.exec(tail)?.[0];
  if (!identifier) return null;
  const separator = tail.slice(identifier.length).trimStart()[0];
  return separator === "." ? `${identifier}.` : identifier;
}

function validateDeleteTargets(path, content, approvedCleanup = false) {
  const deleteFrom = /\bDELETE\s+FROM\s+/giu;
  for (const match of content.matchAll(deleteFrom)) {
    const target = identifierFollowing(content, match.index + match[0].length);
    const name = target?.toLowerCase();
    if (name === "member_search") continue;
    if (
      approvedCleanup &&
      name &&
      APPROVED_DELETE_TARGETS.has(name.replace(/\.([^.]*)$/u, ""))
    ) continue;
    throw new Error(
      `${path} contains destructive migration pattern: DELETE FROM ${target ?? ""}`,
    );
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

function validateProtectedTableRenames(path, content) {
  const normalized = normalizeMigrationSql(content, true);
  const renameFrom =
    /\bALTER\s+TABLE\s+((?:[A-Za-z_][A-Za-z0-9_$]*\s*\.\s*)?[A-Za-z_][A-Za-z0-9_$]*)\s+RENAME\s+TO\b/giu;
  for (const match of normalized.matchAll(renameFrom)) {
    const tableName = canonicalTriggerName(match[1]);
    if (tableName && PROTECTED_TRIGGER_TABLES.has(tableName)) {
      throw new Error(
        `${path} cannot rename protected table ${match[1]}`,
      );
    }
  }
}

export function validateMigrationContent(path, content) {
  const canonicalPath = canonicalMigrationPath(path);
  const expectedHash = IMMUTABLE_MIGRATION_HASHES.get(canonicalPath);
  if (expectedHash && expectedHash !== migrationContentHash(content)) {
    throw new Error(
      `${canonicalPath} modifies an immutable applied migration`,
    );
  }
  const approvedCleanup =
    APPROVED_CLEANUP_MIGRATIONS.get(canonicalPath) === migrationContentHash(content);
  const normalized = normalizeMigrationSql(content);
  validateProtectedTableRenames(path, content);
  validateTriggerReplacements(path, content);
  validateDeleteTargets(path, normalized, approvedCleanup);
  validateRenames(path, normalized);
  for (const pattern of DANGEROUS_PATTERNS) {
    const match = pattern.exec(normalized);
    if (!match) continue;
    if (approvedCleanup) continue;
    throw new Error(`${path} contains destructive migration pattern: ${match[0]}`);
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
    const migrationContents = [];
    const migrationNames = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
      .map((entry) => entry.name);
    validateImmutableMigrationInventory(rawRoot, migrationNames);
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
      const path = resolve(root, entry.name);
      const content = await readFile(path, "utf8");
      validateMigrationContent(`${rawRoot}/${entry.name}`, content);
      migrationContents.push(content);
      migrationCount += 1;
    }
    validateTriggerInventory(rawRoot, migrationContents);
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

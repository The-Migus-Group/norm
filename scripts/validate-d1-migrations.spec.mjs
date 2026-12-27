import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  validateMigrationContent,
  validateImmutableMigrationInventory,
  validateTriggerInventory,
} from "./validate-d1-migrations.mjs";

test("accepts additive SQL migrations", () => {
  assert.equal(validateMigrationContent("0001.sql", `
    CREATE TABLE member (id TEXT PRIMARY KEY);
    CREATE INDEX member_id_idx ON member(id);
  `), true);
});

test("rejects drop table migrations", () => {
  assert.throws(
    () => validateMigrationContent("0002.sql", "DROP TABLE member;"),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0002.sql", "DROP/**/TABLE member;"),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0002.sql", "DROP-- split\nTABLE member;"),
    /destructive migration/u,
  );
});

test("rejects delete migrations", () => {
  assert.throws(
    () => validateMigrationContent("0003.sql", "DELETE FROM member;"),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0003.sql", "DELETE FROM member_search_document;"),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0003.sql", "DELETE/**/FROM member;"),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0003.sql", "DELETE-- split\nFROM member;"),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent(
      "0003.sql",
      "DELETE FROM member_search$stolen;",
    ),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent(
      "0003.sql",
      "DELETE FROM member_search\u00e9;",
    ),
    /destructive migration/u,
  );
  for (const identifier of ['"member"', "`member`", "[member]"]) {
    assert.throws(
      () => validateMigrationContent(
        "0003.sql",
        `DELETE FROM${identifier};`,
      ),
      /destructive migration/u,
    );
  }
});

test("allows synchronization deletes only from the internal search index", () => {
  assert.equal(validateMigrationContent("0004.sql", `
    CREATE VIRTUAL TABLE member_search USING fts5(searchText, tokenize='trigram');
    DELETE FROM member_search WHERE rowid = 1;
  `), true);
  for (const identifier of [
    '"member_search"',
    "`member_search`",
    "[member_search]",
    "'member_search'",
  ]) {
    assert.equal(
      validateMigrationContent("0004.sql", `DELETE FROM ${identifier};`),
      true,
    );
    assert.equal(
      validateMigrationContent("0004.sql", `DELETE FROM${identifier};`),
      true,
    );
  }
});

test("rejects renaming a table to the synchronization index", () => {
  for (const statement of [
    "ALTER TABLE member RENAME TO member_search;",
    'ALTER TABLE member RENAME TO "member_search";',
    "ALTER TABLE member RENAME TO `member_search`;",
    "ALTER TABLE member RENAME TO [member_search];",
    "ALTER TABLE member RENAME TO 'member_search';",
    'ALTER TABLE member RENAME TO"member_search";',
    "ALTER TABLE member RENAME TO`member_search`;",
    "ALTER TABLE member RENAME TO[member_search];",
    "ALTER TABLE member RENAME TO'member_search';",
  ]) {
    assert.throws(
      () => validateMigrationContent("0005.sql", statement),
      /destructive migration/u,
    );
  }
});

test("rejects removal of security triggers without same-migration replacement", () => {
  for (const statement of [
    'DROP TRIGGER "session_requires_active_user";',
    'DROP TRIGGER IF EXISTS "refresh_token_requires_active_user";',
    "DROP/**/TRIGGER passkey_requires_active_user;",
  ]) {
    assert.throws(
      () => validateMigrationContent("0006.sql", statement),
      /destructive migration|cannot replace protected trigger/u,
    );
  }
});

test("requires reviewed, complete trigger replacements", () => {
  assert.throws(() => validateMigrationContent("0007.sql", `
    DROP TRIGGER "membership_search_after_insert";
    CREATE TRIGGER "membership_search_after_insert"
    BEFORE INSERT ON session
    BEGIN
      SELECT RAISE(ABORT, 'active user required');
    END;
  `), /reviewed approval register/u);
  assert.throws(() => validateMigrationContent("0007.sql", `
    DROP TRIGGER main.membership_search_after_insert;
    CREATE TRIGGER membership_search_after_insert
    BEFORE INSERT ON session
    BEGIN
      SELECT RAISE(ABORT, 'active user required');
    END;
  `), /reviewed approval register/u);
  assert.throws(
    () => validateMigrationContent("0007.sql", `
      DROP TRIGGER main.membership_search_after_insert;
      CREATE TRIGGER main.unrelated
      BEFORE INSERT ON session
      BEGIN
        SELECT 1;
      END;
    `),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0007.sql", `
      DROP TRIGGER 'membership_search_after_insert';
      CREATE TRIGGER 'unrelated'
      BEFORE INSERT ON session
      BEGIN
        SELECT 1;
      END;
    `),
    /destructive migration/u,
  );
  for (const replacement of [
    "CREATE TEMP TRIGGER membership_search_after_insert",
    "CREATE TEMPORARY TRIGGER membership_search_after_insert",
    "CREATE TRIGGER IF NOT EXISTS membership_search_after_insert",
  ]) {
    assert.throws(
      () => validateMigrationContent("0007.sql", `
        DROP TRIGGER membership_search_after_insert;
        ${replacement}
        BEFORE INSERT ON member BEGIN SELECT 1; END;
      `),
      /destructive migration/u,
    );
  }
  assert.throws(
    () => validateMigrationContent("0007.sql", `
      CREATE TRIGGER membership_search_after_insert
      BEFORE INSERT ON member BEGIN SELECT 1; END;
      DROP TRIGGER membership_search_after_insert;
    `),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent("0007.sql", `
      DROP TRIGGER ordinary;
      CREATE TRIGGER ordinary;
    `),
    /destructive migration|invalid replacement/u,
  );
});

test("rejects unapproved protected-trigger replacements", () => {
  assert.throws(
    () => validateMigrationContent("0008.sql", `
      DROP TRIGGER main.session_requires_active_user;
      CREATE TRIGGER session_requires_active_user
      BEFORE INSERT ON session BEGIN SELECT 1; END;
    `),
    /reviewed approval register/u,
  );
  assert.throws(
    () => validateMigrationContent("0008.sql", `
      DROP TRIGGER membership_preserve_last_tenant_admin_update;
      CREATE TRIGGER membership_preserve_last_tenant_admin_update
      BEFORE UPDATE ON membership BEGIN SELECT 1; END;
    `),
    /reviewed approval register/u,
  );
});

test("accepts hash-pinned legacy trigger migrations", async () => {
  const path =
    "packages/member-api/migrations/0008_malformed_roles_hardening.sql";
  const content = await readFile(resolve(path), "utf8");
  assert.equal(validateMigrationContent(path, content), true);
});

test("requires the complete protected-trigger inventory", async () => {
  const root = "packages/member-api/migrations";
  const entries = await readdir(root);
  const contents = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".sql"))
      .sort()
      .map((entry) => readFile(resolve(root, entry), "utf8")),
  );
  assert.equal(validateTriggerInventory(root, contents), true);
  assert.equal(validateTriggerInventory(`./${root}`, contents), true);
  assert.equal(
    validateImmutableMigrationInventory(
      `./${root}`,
      entries.filter((entry) => entry.endsWith(".sql")),
    ),
    true,
  );

  const initial = await readFile(
    resolve(root, "0001_initial.sql"),
    "utf8",
  );
  const omitted = initial.replace(
    /CREATE TRIGGER membership_application_preserve_disabled_member[\s\S]*?END;\s*/u,
    "",
  );
  assert.notEqual(omitted, initial);
  assert.throws(
    () => validateTriggerInventory(root, [omitted, ...contents.slice(1)]),
    /membership_application_preserve_disabled_member/u,
  );
  assert.throws(
    () => validateTriggerInventory("temporary-migrations", []),
    /Unrecognized D1 migration root/u,
  );
  assert.throws(
    () => validateImmutableMigrationInventory(
      root,
      entries.filter((entry) =>
        entry.endsWith(".sql") && entry !== "0001_initial.sql"
      ),
    ),
    /missing immutable applied migration/u,
  );
});

test("pins every applied migration before semantic validation", async () => {
  const path = "packages/idp/migrations/0001_better_auth_idp.sql";
  const content = await readFile(path, "utf8");
  const weakened = content.replace(
    /CREATE TRIGGER "session_requires_active_user"[\s\S]*?END;/u,
    `CREATE TRIGGER "session_requires_active_user"
BEFORE INSERT ON "session"
FOR EACH ROW
WHEN 0
BEGIN
  SELECT RAISE(ABORT, 'session requires an active user');
END;`,
  );
  assert.notEqual(weakened, content);
  assert.throws(
    () => validateMigrationContent(path, weakened),
    /immutable applied migration/u,
  );
  assert.throws(
    () => validateMigrationContent(`./${path}`, weakened),
    /immutable applied migration/u,
  );
});

test("rejects renaming tables protected by database triggers", () => {
  for (const statement of [
    "ALTER TABLE session RENAME TO session_legacy;",
    'ALTER TABLE "session" RENAME TO "session_legacy";',
    "ALTER TABLE [session] RENAME TO [session_legacy];",
    "ALTER TABLE main . session RENAME TO session_legacy;",
    "ALTER TABLE 'membership' RENAME TO 'membership_legacy';",
  ]) {
    assert.throws(
      () => validateMigrationContent("0012.sql", statement),
      /cannot rename protected table/u,
    );
  }
});

test("accepts hash-approved migrations through canonical path aliases", async () => {
  const path =
    "packages/member-api/migrations/0004_application_approval_consent.sql";
  const content = await readFile(path, "utf8");
  assert.equal(validateMigrationContent(`./${path}`, content), true);
  if (process.platform === "win32") {
    assert.equal(
      validateMigrationContent(`C:\\CODE\\NORM\\${path.replaceAll("/", "\\")}`, content),
      true,
    );
  }
});

test("accepts the reviewed 0016 cleanup migration exactly as shipped", async () => {
  const path =
    "packages/member-api/migrations/0016_authoritative_audience_migration.sql";
  const content = await readFile(path, "utf8");
  assert.equal(validateMigrationContent(path, content), true);
  const mutated = content.replace("DELETE FROM", "DELETE  FROM ");
  assert.throws(
    () => validateMigrationContent(path, mutated),
    /immutable applied migration/u,
  );
  const tampered = content.replace("DROP TABLE", "DROP   TABLE");
  assert.throws(
    () => validateMigrationContent(path, tampered),
    /immutable applied migration/u,
  );
});

test("rejects cleanup-style drops for migrations outside the approval register", () => {
  const path =
    "packages/member-api/migrations/0017_any_other_cleanup.sql";
  assert.throws(
    () => validateMigrationContent(path, `DROP TABLE member;`),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent(
      path,
      "DELETE FROM audience_migration_job;",
    ),
    /destructive migration/u,
  );
});

test("does not treat comment markers inside SQL literals as comments", () => {
  assert.throws(
    () => validateMigrationContent(
      "0005.sql",
      "SELECT '--'; DELETE FROM member;",
    ),
    /destructive migration/u,
  );
  assert.throws(
    () => validateMigrationContent(
      "0005.sql",
      "SELECT '/*'; DELETE FROM member; SELECT '*/';",
    ),
    /destructive migration/u,
  );
});

test("does not scan comment or literal contents as executable SQL", () => {
  assert.equal(validateMigrationContent(
    "0006.sql",
    `
      -- DROP TABLE member;
      SELECT 'DELETE FROM member';
    `,
  ), true);
});

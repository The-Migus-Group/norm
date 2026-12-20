import assert from "node:assert/strict";
import test from "node:test";
import { validateMigrationContent } from "./validate-d1-migrations.mjs";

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

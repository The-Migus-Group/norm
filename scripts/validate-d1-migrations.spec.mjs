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
});

test("allows synchronization deletes only from the internal search index", () => {
  assert.equal(validateMigrationContent("0004.sql", `
    CREATE VIRTUAL TABLE member_search USING fts5(searchText, tokenize='trigram');
    DELETE FROM member_search WHERE rowid = 1;
  `), true);
});

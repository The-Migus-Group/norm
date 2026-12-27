-- Norm IdP v1 cutover. Sign-in stays available throughout. Each step is
-- compatible with the code serving when it runs: step A with 0.17.0 and
-- later, step B and its rollback with 0.17.1 and later.
--
-- Step A ships in release 0.17.1 as an ordinary, additive migration together
-- with the IdP code change that stops using magic_link_email_cooldown:
--   * one INSERT INTO magic_link_email_send per magic-link email;
--   * 'magic link email cooldown active'   -> RateLimitRejected(60);
--   * 'rolling email rate limit exhausted' -> RateLimitRejected(oldest-based);
--   * any other failure                    -> RateLimitUnavailable (fail closed);
--   * scheduled cleanup no longer touches magic_link_email_cooldown.
-- Until that code is deployed, the old code still enforces the cooldown
-- through magic_link_email_cooldown; the new trigger can only add rejections.
--
-- Step B runs once per tenant database immediately before the first v1 IdP
-- deploy. Before it runs, the operator records a D1 Time Travel bookmark and
-- the pre-flight confirms that:
--   * /healthz reports 0.17.1 or later on every request;
--   * d1_migrations lists exactly 0001-0005 and 0007-0009;
--   * the structural fingerprint equals 0001-0009 replayed from source.
-- Afterwards the fingerprint equals 0001_v1_baseline.sql and
-- `wrangler d1 migrations apply` finds nothing pending. Step B is not
-- re-runnable: its guard fails before any change on a second run.

-- step A: packages/idp/migrations/0009_magic_link_email_cooldown_trigger.sql

CREATE TRIGGER "magic_link_email_send_cooldown"
BEFORE INSERT ON "magic_link_email_send"
FOR EACH ROW
WHEN EXISTS (
  SELECT 1
  FROM "magic_link_email_send"
  WHERE "emailDigest" = NEW."emailDigest"
    AND "sentAt" > NEW."sentAt" - 60000
)
BEGIN
  SELECT RAISE(ABORT, 'magic link email cooldown active');
END;

-- step B: v1 epoch (wrangler d1 execute --remote --file)

-- Guard: has no side effects, and fails with "malformed JSON" unless step A is
-- applied and the migration history is exactly the expected pre-v1 history.
-- json() takes an aggregate so SQLite cannot evaluate it ahead of the CASE.
--
-- The trigger check is a structural check only: a trigger with the right name
-- exists on magic_link_email_send. It does not judge the trigger's body, and
-- it must not try by inserting rows: a guard that wrote rows to test them
-- would leave rows behind when it failed. The behavior is proven by the
-- pre-flight instead, which compares the whole schema's structural fingerprint
-- against 0001-0009 replayed from source, normalized trigger SQL included.
-- That pre-flight is a required step before this script runs.
SELECT CASE
  WHEN count(*) = 8
    AND sum(applied.name IN (
      '0001_better_auth_idp.sql',
      '0002_scim.sql',
      '0003_magic_link_email_cooldown.sql',
      '0004_magic_link_rolling_email_limit.sql',
      '0005_email_delivery_events.sql',
      '0007_email_suppression.sql',
      '0008_email_delivery_generalize.sql',
      '0009_magic_link_email_cooldown_trigger.sql'
    )) = 8
    AND (
      SELECT count(*)
      FROM sqlite_master
      WHERE type = 'trigger'
        AND name = 'magic_link_email_send_cooldown'
        AND tbl_name = 'magic_link_email_send'
    ) = 1
  THEN 'step B preconditions hold'
  ELSE json('step B precondition failed: ' || count(*) || ' migrations')
END AS guard
FROM d1_migrations AS applied;

-- No source file reads or writes rate_limit_bucket (Workers rate-limit
-- bindings enforce those limits), and magic_link_email_cooldown is unused
-- after step A's code change. Dropping a table drops its indexes and triggers.
DROP TABLE "rate_limit_bucket";
DROP TABLE "magic_link_email_cooldown";

DELETE FROM d1_migrations;
INSERT INTO d1_migrations (name) VALUES ('0001_v1_baseline.sql');

-- step B rollback (wrangler d1 execute --remote --file), only while 0.17.1
-- or later IdP code is serving. It restores the exact pre-v1 objects and
-- history, so the fingerprint again equals 0001-0009 replayed from source.

SELECT CASE
  WHEN count(*) = 1 AND sum(applied.name = '0001_v1_baseline.sql') = 1
  THEN 'rollback preconditions hold'
  ELSE json('rollback precondition failed: ' || count(*) || ' migrations')
END AS guard
FROM d1_migrations AS applied;

CREATE TABLE "rate_limit_bucket" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "windowStart" TEXT NOT NULL,
  "count" INTEGER NOT NULL,
  "expiresAt" TEXT NOT NULL
);

CREATE TRIGGER "rate_limit_bucket_insert_limit"
BEFORE INSERT ON "rate_limit_bucket"
FOR EACH ROW
WHEN NEW."count" > 5
BEGIN
  SELECT RAISE(ABORT, 'hourly email rate limit exhausted');
END;

CREATE TRIGGER "rate_limit_bucket_update_limit"
BEFORE UPDATE ON "rate_limit_bucket"
FOR EACH ROW
WHEN NEW."count" > 5
BEGIN
  SELECT RAISE(ABORT, 'hourly email rate limit exhausted');
END;

CREATE TABLE "magic_link_email_cooldown" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "sentAt" INTEGER NOT NULL,
  "expiresAt" INTEGER NOT NULL
);

CREATE INDEX "magic_link_email_cooldown_expires_at_idx"
  ON "magic_link_email_cooldown"("expiresAt");

DELETE FROM d1_migrations;
INSERT INTO d1_migrations (name) VALUES
  ('0001_better_auth_idp.sql'),
  ('0002_scim.sql'),
  ('0003_magic_link_email_cooldown.sql'),
  ('0004_magic_link_rolling_email_limit.sql'),
  ('0005_email_delivery_events.sql'),
  ('0007_email_suppression.sql'),
  ('0008_email_delivery_generalize.sql'),
  ('0009_magic_link_email_cooldown_trigger.sql');

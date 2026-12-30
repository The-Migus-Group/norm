-- Norm IdP v1 rollback for Step B. Execute only while bridge-or-later IdP
-- code is serving:
--   wrangler d1 execute <database> --remote --file idp-rollback.sql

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

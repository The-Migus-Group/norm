-- Norm IdP v1 Step B epoch. Execute once per tenant with:
--   wrangler d1 execute <database> --remote --file idp-cutover.sql
--
-- Step A and its Worker code must already be deployed. Sign-in may briefly
-- fail while this file runs because D1 cannot serve queries during import.

-- The guard has no side effects and fails with "malformed JSON" unless the
-- migration history and Step A trigger are exactly in the expected state.
-- The full schema structural fingerprint remains a separate required
-- pre-flight; the trigger name/table check alone does not prove its body.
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

-- No source file reads or writes rate_limit_bucket after the bridge release.
DROP TABLE "rate_limit_bucket";
DROP TABLE "magic_link_email_cooldown";

DELETE FROM d1_migrations;
INSERT INTO d1_migrations (name) VALUES ('0001_v1_baseline.sql');

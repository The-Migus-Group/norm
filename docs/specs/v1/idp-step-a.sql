-- Norm IdP v1 Step A. This file becomes
-- packages/idp/migrations/0009_magic_link_email_cooldown_trigger.sql.
-- It is additive and compatible with the final pre-bridge Worker.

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

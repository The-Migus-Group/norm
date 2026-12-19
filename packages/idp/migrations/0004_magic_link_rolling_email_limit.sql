CREATE TABLE "magic_link_email_send" (
  "id" TEXT NOT NULL,
  "emailDigest" TEXT NOT NULL,
  "sentAt" INTEGER NOT NULL,
  "expiresAt" INTEGER NOT NULL,
  PRIMARY KEY ("id")
);

CREATE INDEX "magic_link_email_send_window_idx"
  ON "magic_link_email_send"("emailDigest", "sentAt");

CREATE INDEX "magic_link_email_send_expires_at_idx"
  ON "magic_link_email_send"("expiresAt");

CREATE TRIGGER "magic_link_email_send_limit"
BEFORE INSERT ON "magic_link_email_send"
FOR EACH ROW
WHEN (
  SELECT COUNT(*)
  FROM "magic_link_email_send"
  WHERE "emailDigest" = NEW."emailDigest"
    AND "sentAt" > NEW."sentAt" - 3600000
) >= 5
BEGIN
  SELECT RAISE(ABORT, 'rolling email rate limit exhausted');
END;

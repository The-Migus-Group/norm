CREATE TABLE "magic_link_email_cooldown" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "sentAt" INTEGER NOT NULL,
  "expiresAt" INTEGER NOT NULL
);

CREATE INDEX "magic_link_email_cooldown_expires_at_idx"
  ON "magic_link_email_cooldown"("expiresAt");

CREATE TABLE "email_delivery" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "emailDigest" TEXT NOT NULL,
  "verificationIdentifier" TEXT,
  "providerMessageId" TEXT,
  "state" TEXT NOT NULL,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lastStatusCode" INTEGER,
  "lastReason" TEXT,
  "createdAt" INTEGER NOT NULL,
  "updatedAt" INTEGER NOT NULL,
  "expiresAt" INTEGER NOT NULL
);

CREATE INDEX "email_delivery_digest_idx"
  ON "email_delivery"("emailDigest");

CREATE INDEX "email_delivery_verification_idx"
  ON "email_delivery"("verificationIdentifier");

CREATE TABLE "email_delivery_event" (
  "eventId" TEXT NOT NULL PRIMARY KEY,
  "deliveryId" TEXT,
  "eventType" TEXT NOT NULL,
  "receivedAt" INTEGER NOT NULL
);

CREATE INDEX "email_delivery_event_delivery_idx"
  ON "email_delivery_event"("deliveryId");

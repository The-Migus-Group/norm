CREATE TABLE "email_suppression" (
  "emailDigest" TEXT NOT NULL PRIMARY KEY,
  "reason" TEXT NOT NULL,
  "suppressedAt" INTEGER NOT NULL,
  "updatedAt" INTEGER NOT NULL
);

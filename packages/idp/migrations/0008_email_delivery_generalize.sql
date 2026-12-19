ALTER TABLE "email_delivery"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'magic_link';

ALTER TABLE "email_delivery"
  ADD COLUMN "deliveryKey" TEXT;

CREATE UNIQUE INDEX "email_delivery_key_idx"
  ON "email_delivery"("deliveryKey")
  WHERE "deliveryKey" IS NOT NULL;

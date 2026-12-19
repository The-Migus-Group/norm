-- Optional self-described profile fields. Each is free text the member
-- supplies on the application and may change later on their profile.
ALTER TABLE member_profile ADD COLUMN jobTitle TEXT;
ALTER TABLE member_profile ADD COLUMN city TEXT;
ALTER TABLE member_profile ADD COLUMN bio TEXT;

-- Privacy preference signals. These are record-only: they are stored and
-- returned to the member and are not yet acted on by any sending process.
-- Each defaults to false (no signal recorded) and accepts only 0 or 1.
ALTER TABLE member_profile ADD COLUMN globalPrivacyControl INTEGER NOT NULL DEFAULT 0
  CHECK (globalPrivacyControl IN (0, 1));
ALTER TABLE member_profile ADD COLUMN doNotSellOrShare INTEGER NOT NULL DEFAULT 0
  CHECK (doNotSellOrShare IN (0, 1));
ALTER TABLE member_profile ADD COLUMN marketingConsent INTEGER NOT NULL DEFAULT 0
  CHECK (marketingConsent IN (0, 1));

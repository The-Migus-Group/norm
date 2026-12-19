ALTER TABLE user ADD COLUMN externalId TEXT;

CREATE UNIQUE INDEX user_external_id_idx
  ON user(externalId)
  WHERE externalId IS NOT NULL;

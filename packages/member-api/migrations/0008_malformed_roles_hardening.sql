-- Older imports can leave bracketed role lists as non-JSON text. Guard all
-- role-based invariants so repairing such a row does not make json_each()
-- abort the whole membership update.
DROP TRIGGER membership_preserve_last_tenant_admin_update;
CREATE TRIGGER membership_preserve_last_tenant_admin_update
BEFORE UPDATE OF status, rolesJson ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND json_valid(OLD.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND (
    NEW.status <> 'active'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(NEW.rolesJson)
      WHERE value = 'tenant_admin'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

DROP TRIGGER membership_preserve_last_tenant_admin_delete;
CREATE TRIGGER membership_preserve_last_tenant_admin_delete
BEFORE DELETE ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND json_valid(OLD.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

DROP TRIGGER membership_preserve_last_tenant_contact_update;
CREATE TRIGGER membership_preserve_last_tenant_contact_update
BEFORE UPDATE OF status, rolesJson ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND json_valid(OLD.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_contact')
  AND (
    NEW.status <> 'active'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(NEW.rolesJson)
      WHERE value = 'tenant_contact'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_contact')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant contact is required');
END;

DROP TRIGGER membership_preserve_last_tenant_contact_delete;
CREATE TRIGGER membership_preserve_last_tenant_contact_delete
BEFORE DELETE ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND json_valid(OLD.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_contact')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_contact')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant contact is required');
END;

DROP TRIGGER membership_preserve_last_human_tenant_admin_update;
CREATE TRIGGER membership_preserve_last_human_tenant_admin_update
BEFORE UPDATE OF status, rolesJson, identityKind ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND OLD.identityKind = 'human'
  AND json_valid(OLD.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND (
    NEW.status <> 'active'
    OR NEW.identityKind <> 'human'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(NEW.rolesJson)
      WHERE value = 'tenant_admin'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

DROP TRIGGER membership_preserve_last_human_tenant_admin_delete;
CREATE TRIGGER membership_preserve_last_human_tenant_admin_delete
BEFORE DELETE ON membership
FOR EACH ROW
WHEN OLD.status = 'active'
  AND OLD.identityKind = 'human'
  AND json_valid(OLD.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(OLD.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = OLD.issuer
      AND other.id <> OLD.id
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

DROP TRIGGER membership_require_human_tenant_admin_insert;
CREATE TRIGGER membership_require_human_tenant_admin_insert
BEFORE INSERT ON membership
FOR EACH ROW
WHEN NEW.status = 'active'
  AND NEW.identityKind = 'shared'
  AND json_valid(NEW.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = NEW.issuer
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

DROP TRIGGER membership_require_human_tenant_admin_update;
CREATE TRIGGER membership_require_human_tenant_admin_update
BEFORE UPDATE OF status, rolesJson, identityKind ON membership
FOR EACH ROW
WHEN NEW.status = 'active'
  AND NEW.identityKind = 'shared'
  AND json_valid(NEW.rolesJson)
  AND EXISTS (SELECT 1 FROM json_each(NEW.rolesJson) WHERE value = 'tenant_admin')
  AND NOT EXISTS (
    SELECT 1 FROM membership AS other
    WHERE other.issuer = NEW.issuer
      AND other.id <> NEW.id
      AND other.status = 'active'
      AND other.identityKind = 'human'
      AND json_valid(other.rolesJson)
      AND EXISTS (SELECT 1 FROM json_each(other.rolesJson) WHERE value = 'tenant_admin')
  )
BEGIN
  SELECT RAISE(ABORT, 'last active tenant administrator is required');
END;

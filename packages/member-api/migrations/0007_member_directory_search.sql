-- Arbitrary substring search cannot use a leading-wildcard B-tree index.
-- Keep a tenant-isolated trigram index synchronized with the searchable member
-- and profile fields. The API always scopes queries by issuer before returning
-- any member data.
CREATE VIEW member_search_document AS
SELECT m.id AS searchId, m.issuer, m.subject,
  COALESCE(p.preferredName, m.identityDisplayName, '') || ' ' ||
  COALESCE(m.identityEmail, '') || ' ' ||
  COALESCE(m.subject, '') || ' ' ||
  COALESCE(p.employer, '') || ' ' ||
  COALESCE(p.jobTitle, '') || ' ' ||
  COALESCE(p.country, '') || ' ' ||
  COALESCE(p.state, '') || ' ' ||
  COALESCE(p.primaryAffiliation, '') AS searchText
FROM membership m
LEFT JOIN member_profile p
  ON p.issuer = m.issuer AND p.subject = m.subject;

CREATE VIRTUAL TABLE member_search USING fts5(
  searchId UNINDEXED,
  searchText,
  tokenize = 'trigram'
);

INSERT INTO member_search(searchId, searchText)
SELECT searchId, searchText FROM member_search_document;

CREATE TRIGGER membership_search_after_insert
AFTER INSERT ON membership
BEGIN
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE issuer = NEW.issuer AND subject = NEW.subject;
END;

CREATE TRIGGER membership_search_before_update
BEFORE UPDATE OF identityEmail, identityDisplayName ON membership
BEGIN
  DELETE FROM member_search WHERE searchId = OLD.id;
END;

CREATE TRIGGER membership_search_after_update
AFTER UPDATE OF identityEmail, identityDisplayName ON membership
BEGIN
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE issuer = NEW.issuer AND subject = NEW.subject;
END;

CREATE TRIGGER membership_search_before_delete
BEFORE DELETE ON membership
BEGIN
  DELETE FROM member_search WHERE searchId = OLD.id;
END;

CREATE TRIGGER member_profile_search_after_insert
AFTER INSERT ON member_profile
BEGIN
  DELETE FROM member_search WHERE searchId = (
    SELECT id FROM membership
    WHERE issuer = NEW.issuer AND subject = NEW.subject
  );
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE issuer = NEW.issuer AND subject = NEW.subject;
END;

CREATE TRIGGER member_profile_search_before_update
BEFORE UPDATE OF preferredName, employer, jobTitle, country, state,
  primaryAffiliation ON member_profile
BEGIN
  DELETE FROM member_search WHERE searchId = (
    SELECT id FROM membership
    WHERE issuer = OLD.issuer AND subject = OLD.subject
  );
END;

CREATE TRIGGER member_profile_search_after_update
AFTER UPDATE OF preferredName, employer, jobTitle, country, state,
  primaryAffiliation ON member_profile
BEGIN
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE issuer = NEW.issuer AND subject = NEW.subject;
END;

CREATE TRIGGER member_profile_search_before_delete
BEFORE DELETE ON member_profile
BEGIN
  DELETE FROM member_search WHERE searchId = (
    SELECT id FROM membership
    WHERE issuer = OLD.issuer AND subject = OLD.subject
  );
END;

CREATE TRIGGER member_profile_search_after_delete
AFTER DELETE ON member_profile
BEGIN
  INSERT INTO member_search(searchId, searchText)
  SELECT searchId, searchText
  FROM member_search_document
  WHERE issuer = OLD.issuer AND subject = OLD.subject;
END;

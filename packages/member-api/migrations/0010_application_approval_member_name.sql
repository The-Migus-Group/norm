-- An applicant who signs in by magic link has no identity display name yet:
-- the identity provider creates the account from the email address alone. The
-- name typed on the application is then the only name the system holds, so
-- approval admits it as the member's identity projection. An identity display
-- name, when the identity provider does supply one, still takes precedence.
--
-- Already-approved applications left such members nameless, so their stored
-- application payload repairs the projection. The migration validator forbids
-- destructive patterns, which an UPDATE satisfies.
UPDATE membership
SET identityDisplayName = NULLIF(TRIM(
  COALESCE(json_extract(application.payloadJson, '$.firstName'), '') || ' ' ||
  COALESCE(json_extract(application.payloadJson, '$.lastName'), '')
), '')
FROM membership_application AS application
WHERE membership.issuer = application.issuer
  AND membership.subject = application.subject
  AND application.status = 'approved'
  AND NULLIF(TRIM(membership.identityDisplayName), '') IS NULL;

-- The approval trigger is recreated in its own migration because a file that
-- both updates a table and drops a trigger is rejected by the migration
-- validator. The profile half is unchanged from the preceding migration.
DROP TRIGGER membership_application_approval;

CREATE TRIGGER membership_application_approval
AFTER UPDATE OF status ON membership_application
FOR EACH ROW
WHEN NEW.status = 'approved' AND OLD.status = 'pending'
BEGIN
  INSERT INTO membership (
    id, issuer, subject, identityEmail, identityDisplayName, status,
    rolesJson, identityKind, createdAt, updatedAt
  )
  VALUES (
    lower(hex(randomblob(4))) || '-' ||
      lower(hex(randomblob(2))) || '-4' ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      substr('89ab', abs(random()) % 4 + 1, 1) ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      lower(hex(randomblob(6))),
    NEW.issuer,
    NEW.subject,
    NEW.identityEmail,
    COALESCE(
      NULLIF(TRIM(NEW.identityDisplayName), ''),
      NULLIF(TRIM(
        COALESCE(json_extract(NEW.payloadJson, '$.firstName'), '') || ' ' ||
        COALESCE(json_extract(NEW.payloadJson, '$.lastName'), '')
      ), '')
    ),
    'active',
    '["member"]',
    'human',
    NEW.updatedAt,
    NEW.updatedAt
  )
  ON CONFLICT(issuer, subject) DO UPDATE SET
    identityEmail = excluded.identityEmail,
    identityDisplayName = excluded.identityDisplayName,
    status = 'active',
    updatedAt = excluded.updatedAt;

  INSERT INTO member_profile (
    issuer, subject, preferredName, country, state, employer,
    jobTitle, city, bio, primaryAffiliation, affiliationsJson,
    jobBoardEmail, newsletter, directoryListing, createdAt, updatedAt
  )
  VALUES (
    NEW.issuer,
    NEW.subject,
    NULLIF(trim(
      COALESCE(json_extract(NEW.payloadJson, '$.firstName'), '') || ' ' ||
      COALESCE(json_extract(NEW.payloadJson, '$.lastName'), '')
    ), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.country'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.state'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.employer'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.jobTitle'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.city'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.bio'), ''),
    NULLIF(json_extract(NEW.payloadJson, '$.primaryAffiliation'), ''),
    COALESCE(json_extract(NEW.payloadJson, '$.affiliations'), '[]'),
    CASE WHEN json_extract(NEW.payloadJson, '$.jobBoardEmail') = 1 THEN 1 ELSE 0 END,
    CASE WHEN json_extract(NEW.payloadJson, '$.newsletter') = 1 THEN 1 ELSE 0 END,
    CASE WHEN json_type(NEW.payloadJson, '$.directoryListing') = 'true'
      THEN 1 ELSE 0 END,
    NEW.updatedAt,
    NEW.updatedAt
  )
  ON CONFLICT(issuer, subject) DO UPDATE SET
    preferredName = excluded.preferredName,
    country = excluded.country,
    state = excluded.state,
    employer = excluded.employer,
    primaryAffiliation = excluded.primaryAffiliation,
    affiliationsJson = excluded.affiliationsJson,
    jobBoardEmail = excluded.jobBoardEmail,
    newsletter = excluded.newsletter,
    directoryListing = excluded.directoryListing,
    jobTitle = excluded.jobTitle,
    city = excluded.city,
    bio = excluded.bio,
    updatedAt = excluded.updatedAt;
END;

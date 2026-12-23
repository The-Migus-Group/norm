-- Newsletter consent is list-specific relationship state. Repair the legacy
-- member-account projection from canonical active relationships, never from
-- its previously stored value.
UPDATE member_profile
SET newsletter = CASE WHEN EXISTS (
  SELECT 1
  FROM person_identifier identifier
  JOIN person_relationship relationship
    ON relationship.issuer = identifier.issuer
   AND relationship.personId = identifier.personId
  WHERE identifier.issuer = member_profile.issuer
    AND identifier.namespace = 'idp'
    AND identifier.externalId = member_profile.subject
    AND identifier.status = 'active'
    AND relationship.relationType = 'newsletter_subscriber'
    AND relationship.status = 'active'
    AND relationship.supersededById IS NULL
) THEN 1 ELSE 0 END;

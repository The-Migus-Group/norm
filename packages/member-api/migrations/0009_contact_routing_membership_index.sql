CREATE INDEX membership_contact_routing_idx
  ON membership(issuer, status, identityEmail, subject)
  WHERE identityEmail IS NOT NULL
    AND (
      rolesJson LIKE '%tenant_admin%'
      OR rolesJson LIKE '%delegate_admin%'
      OR rolesJson LIKE '%tenant_contact%'
      OR rolesJson LIKE '%delegate_contact%'
    );

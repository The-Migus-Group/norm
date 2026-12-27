-- Norm IdP v1 baseline (proposed packages/idp/migrations/0001_v1_baseline.sql).
--
-- Better Auth 1.7.30 core, JWT, OAuth provider, magic-link, SCIM externalId,
-- and passkey schema, followed by the Norm-owned IdP tables. Better Auth tables
-- stay canonical: column names and types follow getAuthTables(options) so the
-- adapter needs no field mapping. Norm additions to Better Auth tables are
-- limited to user.status, user.externalId, oauthClient.dpopBoundAccessTokens,
-- and oauthResource.* policy columns.
--
-- Better Auth schema validation requires the nullable account.password column
-- even with email/password disabled. A trigger rejects every non-NULL password
-- write; no password API, credential row, hash, or verifier exists.

CREATE TABLE "user" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL UNIQUE,
  "emailVerified" INTEGER NOT NULL DEFAULT 0,
  "image" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'disabled')),
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "externalId" TEXT
);
CREATE UNIQUE INDEX "user_external_id_idx"
  ON "user"("externalId")
  WHERE "externalId" IS NOT NULL;

CREATE TABLE "session" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "expiresAt" TEXT NOT NULL,
  "token" TEXT NOT NULL UNIQUE,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);
CREATE INDEX "session_userId_idx" ON "session"("userId");

CREATE TABLE "account" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" TEXT,
  "refreshTokenExpiresAt" TEXT,
  "scope" TEXT,
  "password" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
CREATE INDEX "account_userId_idx" ON "account"("userId");

CREATE TABLE "verification" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "identifier" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);
CREATE INDEX "verification_identifier_idx" ON "verification"("identifier");

CREATE TABLE "passkey" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT,
  "publicKey" TEXT NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "user"("id"),
  "credentialID" TEXT NOT NULL,
  "counter" INTEGER NOT NULL,
  "deviceType" TEXT NOT NULL,
  "backedUp" INTEGER NOT NULL,
  "transports" TEXT,
  "createdAt" TEXT,
  "aaguid" TEXT
);
CREATE INDEX "passkey_userId_idx" ON "passkey"("userId");
CREATE INDEX "passkey_credentialID_idx" ON "passkey"("credentialID");

CREATE TABLE "jwks" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "publicKey" TEXT NOT NULL,
  "privateKey" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "expiresAt" TEXT,
  "alg" TEXT,
  "crv" TEXT
);

CREATE TABLE "oauthClient" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "clientId" TEXT NOT NULL UNIQUE,
  "clientSecret" TEXT,
  "clientDiscoveryId" TEXT,
  "disabled" INTEGER NOT NULL DEFAULT 0,
  "skipConsent" INTEGER,
  "enableEndSession" INTEGER,
  "subjectType" TEXT,
  "scopes" TEXT,
  "clientCredentialsScopes" TEXT,
  "userId" TEXT REFERENCES "user"("id"),
  "createdAt" TEXT,
  "updatedAt" TEXT,
  "name" TEXT,
  "uri" TEXT,
  "icon" TEXT,
  "contacts" TEXT,
  "tos" TEXT,
  "policy" TEXT,
  "softwareId" TEXT,
  "softwareVersion" TEXT,
  "softwareStatement" TEXT,
  "redirectUris" TEXT NOT NULL,
  "postLogoutRedirectUris" TEXT,
  "backchannelLogoutUri" TEXT,
  "backchannelLogoutSessionRequired" INTEGER,
  "tokenEndpointAuthMethod" TEXT,
  "applicationType" TEXT,
  "jwks" TEXT,
  "jwksUri" TEXT,
  "grantTypes" TEXT,
  "responseTypes" TEXT,
  "requirePKCE" INTEGER,
  "dpopBoundAccessTokens" INTEGER NOT NULL DEFAULT 0,
  "referenceId" TEXT,
  "metadata" TEXT
);
CREATE INDEX "oauthClient_userId_idx" ON "oauthClient"("userId");

CREATE TABLE "oauthResource" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "identifier" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "accessTokenTtl" INTEGER,
  "refreshTokenTtl" INTEGER,
  "signingAlgorithm" TEXT,
  "signingKeyId" TEXT,
  "allowedScopes" TEXT,
  "customClaims" TEXT,
  "dpopBoundAccessTokensRequired" INTEGER NOT NULL DEFAULT 0,
  "disabled" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT,
  "updatedAt" TEXT,
  "policyVersion" INTEGER NOT NULL DEFAULT 1,
  "metadata" TEXT
);

CREATE TABLE "oauthClientResource" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId") ON DELETE CASCADE,
  "resourceId" TEXT NOT NULL REFERENCES "oauthResource"("identifier") ON DELETE CASCADE,
  "metadata" TEXT,
  "createdAt" TEXT
);
CREATE INDEX "oauthClientResource_clientId_idx" ON "oauthClientResource"("clientId");
CREATE INDEX "oauthClientResource_resourceId_idx" ON "oauthClientResource"("resourceId");
CREATE UNIQUE INDEX "oauthClientResource_clientId_resourceId_uidx"
  ON "oauthClientResource"("clientId", "resourceId");

CREATE TABLE "oauthRefreshToken" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "token" TEXT NOT NULL UNIQUE,
  "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId"),
  "sessionId" TEXT REFERENCES "session"("id") ON DELETE SET NULL,
  "userId" TEXT NOT NULL REFERENCES "user"("id"),
  "referenceId" TEXT,
  "authorizationCodeId" TEXT,
  "resources" TEXT,
  "requestedUserInfoClaims" TEXT,
  "expiresAt" TEXT,
  "createdAt" TEXT,
  "revoked" TEXT,
  "rotatedAt" TEXT,
  "rotationReplayResponse" TEXT,
  "rotationReplayExpiresAt" TEXT,
  "authTime" TEXT,
  "confirmation" TEXT,
  "scopes" TEXT NOT NULL
);
CREATE INDEX "oauthRefreshToken_clientId_idx" ON "oauthRefreshToken"("clientId");
CREATE INDEX "oauthRefreshToken_sessionId_idx" ON "oauthRefreshToken"("sessionId");
CREATE INDEX "oauthRefreshToken_userId_idx" ON "oauthRefreshToken"("userId");
CREATE INDEX "oauthRefreshToken_authorizationCodeId_idx"
  ON "oauthRefreshToken"("authorizationCodeId");

CREATE TABLE "oauthAccessToken" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "token" TEXT NOT NULL UNIQUE,
  "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId"),
  "sessionId" TEXT REFERENCES "session"("id") ON DELETE SET NULL,
  "userId" TEXT REFERENCES "user"("id"),
  "referenceId" TEXT,
  "authorizationCodeId" TEXT,
  "resources" TEXT,
  "requestedUserInfoClaims" TEXT,
  "refreshId" TEXT REFERENCES "oauthRefreshToken"("id"),
  "expiresAt" TEXT,
  "createdAt" TEXT,
  "revoked" TEXT,
  "confirmation" TEXT,
  "scopes" TEXT NOT NULL
);
CREATE INDEX "oauthAccessToken_clientId_idx" ON "oauthAccessToken"("clientId");
CREATE INDEX "oauthAccessToken_sessionId_idx" ON "oauthAccessToken"("sessionId");
CREATE INDEX "oauthAccessToken_userId_idx" ON "oauthAccessToken"("userId");
CREATE INDEX "oauthAccessToken_authorizationCodeId_idx"
  ON "oauthAccessToken"("authorizationCodeId");
CREATE INDEX "oauthAccessToken_refreshId_idx" ON "oauthAccessToken"("refreshId");

CREATE TABLE "oauthConsent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "clientId" TEXT NOT NULL REFERENCES "oauthClient"("clientId"),
  "userId" TEXT REFERENCES "user"("id"),
  "referenceId" TEXT,
  "resources" TEXT,
  "requestedUserInfoClaims" TEXT,
  "scopes" TEXT NOT NULL,
  "createdAt" TEXT,
  "updatedAt" TEXT
);
CREATE INDEX "oauthConsent_clientId_idx" ON "oauthConsent"("clientId");
CREATE INDEX "oauthConsent_userId_idx" ON "oauthConsent"("userId");

CREATE TABLE "oauthClientAssertion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "expiresAt" TEXT NOT NULL
);

-- Norm-owned IdP state. Email addresses appear only as SHA-256 digests of the
-- normalized address (rate-limits.ts normalizedEmailDigest).

CREATE TABLE "identity_tombstone" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "erasedAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);

CREATE TABLE "operator_action" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "action" TEXT NOT NULL,
  "clientId" TEXT,
  "userId" TEXT,
  "environment" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL
);

-- One row per magic-link email handed to the mailer. Two insert triggers are
-- the atomic gate: a per-address cooldown (60 s) and a rolling window
-- (5 per 3,600 s). Rows expire with the rolling window.
CREATE TABLE "magic_link_email_send" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "emailDigest" TEXT NOT NULL,
  "sentAt" INTEGER NOT NULL,
  "expiresAt" INTEGER NOT NULL
);
CREATE INDEX "magic_link_email_send_window_idx"
  ON "magic_link_email_send"("emailDigest", "sentAt");
CREATE INDEX "magic_link_email_send_expires_at_idx"
  ON "magic_link_email_send"("expiresAt");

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
  "expiresAt" INTEGER NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'magic_link',
  "deliveryKey" TEXT
);
CREATE INDEX "email_delivery_digest_idx"
  ON "email_delivery"("emailDigest");
CREATE INDEX "email_delivery_verification_idx"
  ON "email_delivery"("verificationIdentifier");
CREATE UNIQUE INDEX "email_delivery_key_idx"
  ON "email_delivery"("deliveryKey")
  WHERE "deliveryKey" IS NOT NULL;

CREATE TABLE "email_delivery_event" (
  "eventId" TEXT NOT NULL PRIMARY KEY,
  "deliveryId" TEXT,
  "eventType" TEXT NOT NULL,
  "receivedAt" INTEGER NOT NULL
);
CREATE INDEX "email_delivery_event_delivery_idx"
  ON "email_delivery_event"("deliveryId");

CREATE TABLE "email_suppression" (
  "emailDigest" TEXT NOT NULL PRIMARY KEY,
  "reason" TEXT NOT NULL,
  "suppressedAt" INTEGER NOT NULL,
  "updatedAt" INTEGER NOT NULL
);

-- Invariants. Every credential, session, code, and token requires an active
-- user, and password credentials can never be stored.

CREATE TRIGGER "session_requires_active_user"
BEFORE INSERT ON "session"
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM "user"
  WHERE "id" = NEW."userId" AND "status" = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'session requires an active user');
END;

CREATE TRIGGER "passkey_requires_active_user"
BEFORE INSERT ON "passkey"
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM "user"
  WHERE "id" = NEW."userId" AND "status" = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'passkey requires an active user');
END;

CREATE TRIGGER "passkey_requires_active_user_update"
BEFORE UPDATE ON "passkey"
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM "user"
  WHERE "id" = NEW."userId" AND "status" = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'passkey requires an active user');
END;

CREATE TRIGGER "authorization_code_requires_active_user"
BEFORE INSERT ON "verification"
FOR EACH ROW
WHEN json_valid(NEW."value")
  AND json_extract(NEW."value", '$.type') = 'authorization_code'
  AND (
    json_extract(NEW."value", '$.userId') IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM "user"
      WHERE "id" = json_extract(NEW."value", '$.userId')
        AND "status" = 'active'
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'authorization code requires an active user');
END;

CREATE TRIGGER "access_token_requires_active_user"
BEFORE INSERT ON "oauthAccessToken"
FOR EACH ROW
WHEN NEW."userId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "user"
    WHERE "id" = NEW."userId" AND "status" = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'access token requires an active user');
END;

CREATE TRIGGER "refresh_token_requires_active_user"
BEFORE INSERT ON "oauthRefreshToken"
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM "user"
  WHERE "id" = NEW."userId" AND "status" = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'refresh token requires an active user');
END;

CREATE TRIGGER "account_password_write_forbidden_insert"
BEFORE INSERT ON "account"
FOR EACH ROW
WHEN NEW."password" IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'password authentication is disabled');
END;

CREATE TRIGGER "account_password_write_forbidden_update"
BEFORE UPDATE OF "password" ON "account"
FOR EACH ROW
WHEN NEW."password" IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'password authentication is disabled');
END;

CREATE TRIGGER "magic_link_email_send_limit"
BEFORE INSERT ON "magic_link_email_send"
FOR EACH ROW
WHEN (
  SELECT COUNT(*)
  FROM "magic_link_email_send"
  WHERE "emailDigest" = NEW."emailDigest"
    AND "sentAt" > NEW."sentAt" - 3600000
) >= 5
BEGIN
  SELECT RAISE(ABORT, 'rolling email rate limit exhausted');
END;

CREATE TRIGGER "magic_link_email_send_cooldown"
BEFORE INSERT ON "magic_link_email_send"
FOR EACH ROW
WHEN EXISTS (
  SELECT 1
  FROM "magic_link_email_send"
  WHERE "emailDigest" = NEW."emailDigest"
    AND "sentAt" > NEW."sentAt" - 60000
)
BEGIN
  SELECT RAISE(ABORT, 'magic link email cooldown active');
END;

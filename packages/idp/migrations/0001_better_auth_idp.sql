-- Better Auth 1.7.27 core, JWT, OAuth provider, magic-link, and passkey schema.
-- Better Auth 1.7.27 schema validation requires its nullable account.password
-- column even with email/password disabled. A trigger below rejects every
-- non-NULL password write; no password API, credential row, hash, or verifier
-- exists.

CREATE TABLE "user" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL UNIQUE,
  "emailVerified" INTEGER NOT NULL DEFAULT 0,
  "image" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'disabled')),
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);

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

CREATE TABLE "rate_limit_bucket" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "windowStart" TEXT NOT NULL,
  "count" INTEGER NOT NULL,
  "expiresAt" TEXT NOT NULL
);

CREATE TRIGGER "rate_limit_bucket_insert_limit"
BEFORE INSERT ON "rate_limit_bucket"
FOR EACH ROW
WHEN NEW."count" > 5
BEGIN
  SELECT RAISE(ABORT, 'hourly email rate limit exhausted');
END;

CREATE TRIGGER "rate_limit_bucket_update_limit"
BEFORE UPDATE ON "rate_limit_bucket"
FOR EACH ROW
WHEN NEW."count" > 5
BEGIN
  SELECT RAISE(ABORT, 'hourly email rate limit exhausted');
END;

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

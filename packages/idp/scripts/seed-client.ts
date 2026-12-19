import { randomBytes } from "node:crypto";
import {
  argument,
  executeD1,
  hashClientSecret,
  now,
  requireDeliveryAcknowledgement,
  requireInteractiveTty,
  requireLiteralRedirect,
  requireOperatorEnvironment,
  requiredArgument,
  resolveD1Target,
  uuid,
} from "./d1-rest.js";

function parseBranding(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error("--brand-json must contain valid JSON");
  }
}

/**
 * The end-session allowlist is an exact-match list, so it must carry the
 * origin in both spellings the SDK family emits: the bare origin and its
 * root-path form.
 */
export function postLogoutRedirectsFor(redirectUris: string[]): string[] {
  return [...new Set(
    redirectUris.flatMap((uri) => {
      const origin = new URL(uri).origin;
      return [origin, `${origin}/`];
    }),
  )];
}

async function main(): Promise<void> {
  const environment = requiredArgument("environment");
  requireOperatorEnvironment(environment);
  const clientId = requiredArgument("client-id");
  const publicClient = process.argv.includes("--public-client");
  if (!publicClient) requireInteractiveTty();
  const resource = argument("resource")?.trim();
  if (publicClient && !resource) {
    throw new Error("--resource is required for a public client");
  }
  const redirectUrisArgument = argument("redirect-uris-json");
  let redirectUris: string[];
  if (redirectUrisArgument) {
    const parsed = JSON.parse(redirectUrisArgument) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((value) => typeof value !== "string")) {
      throw new Error("--redirect-uris-json must contain a non-empty array of URLs");
    }
    redirectUris = parsed.map((value) => requireLiteralRedirect(value, environment));
  } else {
    redirectUris = [requireLiteralRedirect(requiredArgument("redirect-uri"), environment)];
  }
  const redirectUri = redirectUris[0]!;
  const postLogoutRedirectUris = postLogoutRedirectsFor(redirectUris);
  if (environment === "production" && (clientId.startsWith("TBD-") || redirectUri.startsWith("TBD-"))) {
    throw new Error("Production placeholder values are forbidden");
  }
  const rotate = process.argv.includes("--rotate-client-secret");
  const updateBrandOnly = process.argv.includes("--update-brand-only");
  if (updateBrandOnly && rotate) {
    throw new Error("--update-brand-only cannot be combined with --rotate-client-secret");
  }
  const clientName = argument("client-name")?.trim() ||
    (updateBrandOnly ? "" : "Lovable application");
  if (updateBrandOnly && !clientName) {
    throw new Error("--client-name is required with --update-brand-only");
  }
  const emailFromName = argument("email-from-name")?.trim() || clientName;
  const brandJson = argument("brand-json");
  const branding = brandJson ? parseBranding(brandJson) : undefined;
  const metadata = JSON.stringify({
    displayName: clientName,
    emailFromName,
    ...(branding ? { branding } : {}),
  });
  const target = resolveD1Target(environment);
  const createdAt = now();
  const [existing] = await executeD1<{ id: string }>(target, [{
    sql: "SELECT id FROM oauthClient WHERE clientId = ?",
    params: [clientId],
  }]);
  if (updateBrandOnly) {
    if (!existing?.[0]) throw new Error("Client was not found; branding cannot be created alone");
    await executeD1(target, [{
      sql: "UPDATE oauthClient SET name = ?, metadata = ?, updatedAt = ? WHERE clientId = ?",
      params: [clientName, metadata, createdAt, clientId],
    }]);
    await executeD1(target, [{
      sql: "INSERT INTO operator_action (id, action, clientId, environment, createdAt) VALUES (?, ?, ?, ?, ?)",
      params: [uuid(), "client-brand-updated", clientId, environment, now()],
    }]);
    process.stdout.write(`Client branding for ${clientId} updated for ${environment}.\n`);
    return;
  }
  if (existing?.[0] && !rotate && !publicClient) {
    throw new Error("Client already exists; use --rotate-client-secret");
  }
  const secret = publicClient ? null : randomBytes(32).toString("base64url");
  const secretHash = secret ? await hashClientSecret(secret) : null;
  const scopes = publicClient
    ? ["openid", "profile", "email", "offline_access"]
    : ["openid", "profile", "email"];
  const grantTypes = publicClient
    ? ["authorization_code", "refresh_token"]
    : ["authorization_code"];

  if (existing?.[0]) {
    await executeD1(target, [{
      sql: `UPDATE oauthClient
        SET clientSecret = ?, disabled = 0, skipConsent = 1,
          scopes = ?, redirectUris = ?, postLogoutRedirectUris = ?,
          enableEndSession = 1, tokenEndpointAuthMethod = ?,
          applicationType = ?, grantTypes = ?, responseTypes = ?, requirePKCE = 1,
          dpopBoundAccessTokens = ?,
          updatedAt = ?, name = ?, metadata = ?
        WHERE clientId = ?`,
      params: [
        secretHash,
        JSON.stringify(scopes),
        JSON.stringify(redirectUris),
        JSON.stringify(postLogoutRedirectUris),
        publicClient ? "none" : "client_secret_basic",
        environment === "development" && redirectUri.startsWith("http:") ? "native" : "web",
        JSON.stringify(grantTypes),
        JSON.stringify(["code"]),
        publicClient ? 1 : 0,
        createdAt,
        clientName,
        metadata,
        clientId,
      ],
    }]);
  } else {
    await executeD1(target, [{
      sql: `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, scopes,
        redirectUris, postLogoutRedirectUris, enableEndSession,
        tokenEndpointAuthMethod, applicationType,
        grantTypes, responseTypes, requirePKCE, dpopBoundAccessTokens,
        createdAt, updatedAt, name, metadata
      ) VALUES (?, ?, ?, 0, 1, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      params: [
        uuid(),
        clientId,
        secretHash,
        JSON.stringify(scopes),
        JSON.stringify(redirectUris),
        JSON.stringify(postLogoutRedirectUris),
        publicClient ? "none" : "client_secret_basic",
        environment === "development" && redirectUri.startsWith("http:") ? "native" : "web",
        JSON.stringify(grantTypes),
        JSON.stringify(["code"]),
        publicClient ? 1 : 0,
        createdAt,
        createdAt,
        clientName,
        metadata,
      ],
    }]);
  }

  if (publicClient && resource) {
    const resourceRowId = uuid();
    await executeD1(target, [
      {
        sql: `INSERT INTO oauthResource (
          id, identifier, name, accessTokenTtl, refreshTokenTtl,
          signingAlgorithm, allowedScopes, dpopBoundAccessTokensRequired,
          disabled, createdAt, updatedAt, policyVersion, metadata
        ) VALUES (?, ?, ?, 900, 2592000, 'ES256', ?, 1, 0, ?, ?, 1, '{}')
        ON CONFLICT(identifier) DO UPDATE SET
          name = excluded.name,
          signingAlgorithm = excluded.signingAlgorithm,
          allowedScopes = excluded.allowedScopes,
          dpopBoundAccessTokensRequired = 1,
          disabled = 0,
          updatedAt = excluded.updatedAt`,
        params: [
          resourceRowId,
          resource,
          "Norm membership API",
          JSON.stringify(["openid", "profile", "email", "offline_access"]),
          createdAt,
          createdAt,
        ],
      },
      {
        sql: `INSERT INTO oauthClientResource (
          id, clientId, resourceId, createdAt
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(clientId, resourceId) DO NOTHING`,
        params: [uuid(), clientId, resource, createdAt],
      },
    ]);
  }

  if (secret) {
    process.stdout.write(`Client secret (displayed once): ${secret}\n`);
    await requireDeliveryAcknowledgement();
  }
  await executeD1(target, [{
    sql: "INSERT INTO operator_action (id, action, clientId, environment, createdAt) VALUES (?, ?, ?, ?, ?)",
    params: [
      uuid(),
      publicClient ? "public-client-seeded" : rotate ? "client-secret-rotated" : "client-seeded",
      clientId,
      environment,
      now(),
    ],
  }]);
  process.stdout.write(`Client ${clientId} configured for ${environment}.\n`);
}

const isDirectExecution = process.argv[1]?.replaceAll("\\", "/").endsWith("seed-client.ts");
if (isDirectExecution) {
  main().catch((error: unknown) => {
    process.stderr.write(`Unable to configure OIDC client: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}

import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { APIError, betterAuth } from "better-auth";
import { jwt, magicLink } from "better-auth/plugins";
import {
  createMagicLinkEmailDelivery,
  createMailer,
  enqueueMagicLinkEmail,
  type MagicLinkQueueMessage,
} from "./email/mailer.js";
import type { Env, IdpConfig } from "./env.js";
import { logEvent } from "./logging.js";
import type { TenantBrand } from "./tenant.js";
import { getActiveUser, requireActiveSessionUser } from "./user-policy.js";
import { createIdpDatabase, type GrantContext } from "./database.js";
import {
  internalRequestDigest,
  signInternalRequest,
} from "./crypto.js";

type ScopeValue = readonly string[];

interface BackgroundContext {
  waitUntil(task: Promise<unknown>): void;
}

export const MAGIC_LINK_TTL_SECONDS = 600;

export const SESSION_COOKIE_NAME = "__Host-norm-idp-session";

export function createAuth(
  env: Env,
  config: IdpConfig,
  executionCtx?: BackgroundContext,
  options: GrantContext & { tenant?: TenantBrand; magicLinkBinding?: string } = {},
) {
  const mailTenant = options.tenant ?? {
    clientId: config.clientId,
    displayName: "Norm IdP",
    emailFromName: "Norm IdP",
  };
  const mailer = createMailer(env, config, mailTenant);

  return betterAuth({
    database: createIdpDatabase(env, options),
    baseURL: config.issuer,
    basePath: "/api/auth",
    appName: mailTenant.displayName,
    secret: config.secret,
    secrets: config.secrets.length > 0 ? config.secrets : undefined,
    trustedOrigins: [config.appOrigin, ...config.webOrigins],
    emailAndPassword: { enabled: false },
    disabledPaths: ["/token"],
    rateLimit: { enabled: false },
    user: {
      additionalFields: {
        status: {
          type: ["active", "disabled"],
          required: true,
          defaultValue: "active",
          input: false,
          returned: true,
        },
      },
    },
    session: {
      expiresIn: config.sessionTtlSeconds,
      updateAge: 0,
      disableSessionRefresh: true,
      freshAge: 60 * 5,
      cookieCache: { enabled: false },
      storeSessionInDatabase: true,
    },
    advanced: {
      useSecureCookies: false,
      cookiePrefix: "norm-idp",
      defaultCookieAttributes: {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      },
      ...(executionCtx && typeof executionCtx.waitUntil === "function"
        ? {
            backgroundTasks: {
              handler: (task: Promise<unknown>) => executionCtx.waitUntil(task),
            },
          }
        : {}),
      database: {
        generateId: "uuid",
      },
      cookies: {
        session_token: {
          name: SESSION_COOKIE_NAME,
          attributes: {
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "lax",
          },
        },
      },
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            await requireActiveSessionUser(env, session.userId);
          },
        },
      },
    },
    logger: {
      disabled: true,
    },
    onAPIError: {
      errorURL: `${config.issuer}/error`,
      onError: async () => undefined,
    },
    plugins: [
      magicLink({
        disableSignUp: !config.allowPublicSignup,
        expiresIn: MAGIC_LINK_TTL_SECONDS,
        storeToken: "hashed",
        sendMagicLink: async ({ email, url, metadata }, ctx) => {
          let deliveryId: string | undefined;
          let delivery: Promise<void>;
          try {
            deliveryId = await createMagicLinkEmailDelivery(
              env,
              email,
              url,
              config.allowPublicSignup,
            );
            if (
              deliveryId &&
              config.mailProvider !== "test" &&
              (env.EMAIL_QUEUE || env.MAGIC_LINK_EMAIL_QUEUE)
            ) {
              const message: MagicLinkQueueMessage = {
                email,
                url,
                flow: metadata?.intent === "membership" ? "membership" : "signin",
                binding: options.magicLinkBinding,
                deliveryId,
                tenant: mailTenant,
              };
              delivery = enqueueMagicLinkEmail(env, message);
            } else {
              delivery = mailer.sendMagicLink({
                email,
                url,
                flow: metadata?.intent === "membership" ? "membership" : "signin",
                binding: options.magicLinkBinding,
                deliveryId,
              });
            }
          } catch {
            deliveryId = undefined;
            logEvent(config, "error", {
              event: "magic_link_delivery",
              environment: config.environment,
              outcome: "failure",
              reason: "email_delivery_failed",
            });
            delivery = Promise.resolve();
          }
          const guardedDelivery = delivery.catch(() => {
            logEvent(config, "error", {
              event: "magic_link_delivery",
              environment: config.environment,
              outcome: "failure",
              reason: "email_delivery_failed",
            });
          });
          if (config.mailProvider === "test" || !ctx) {
            await guardedDelivery;
            return;
          }
          await ctx.context.runInBackgroundOrAwait(guardedDelivery);
        },
      }),
      passkey({
        rpID: config.rpId,
        rpName: "Norm IdP",
        origin: [config.appOrigin],
        registration: {
          requireSession: true,
        },
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required",
        },
      }),
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: config.issuer,
        },
        jwks: {
          keyPairConfig: {
            alg: "ES256",
          },
          rotationInterval: 60 * 60 * 24 * 60,
          gracePeriod: 60 * 60 * 24 * 30,
          disablePrivateKeyEncryption: false,
        },
      }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access"],
        resources: config.memberApiOrigin
          ? [{
              identifier: config.memberApiOrigin,
              name: "Norm membership API",
              accessTokenTtl: config.oauthAccessTokenTtlSeconds,
              refreshTokenTtl: config.oauthRefreshTokenTtlSeconds,
              allowedScopes: ["openid", "profile", "email", "offline_access"],
              dpopBoundAccessTokensRequired: true,
            }]
          : undefined,
        resourceSeedMode: "merge",
        resourceSeedScope: "process",
        enforcePerClientResources: true,
        dpop: {
          proofMaxAgeSeconds: 300,
          signingAlgorithms: ["ES256"],
        },
        requireOpenId: true,
        grantTypes: ["authorization_code", "refresh_token"],
        codeExpiresIn: 5 * 60,
        idTokenExpiresIn: 5 * 60,
        accessTokenExpiresIn: config.oauthAccessTokenTtlSeconds,
        refreshTokenExpiresIn: config.oauthRefreshTokenTtlSeconds,
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        storeClientSecret: "hashed",
        storeTokens: "hashed",
        advertisedMetadata: {
          scopes_supported: ["openid", "profile", "email", "offline_access"],
          claims_supported: [
            "sub",
            "iss",
            "aud",
            "exp",
            "iat",
            "auth_time",
            "nonce",
            "name",
            "email",
            "email_verified",
            "norm_audience",
            "cnf",
            "membership_id",
            "membership_status",
            "membership_version",
            "roles",
          ],
          token_endpoint_auth_methods_supported: [
            "client_secret_basic",
            "client_secret_post",
            "none",
          ],
        },
        validateRedirectUri: (uri, registeredUris, defaultResult) =>
          defaultResult && registeredUris.includes(uri),
        allowInsecureRedirectUri: (url) =>
          config.environment === "development" &&
          (url.hostname === "127.0.0.1" || url.hostname === "localhost"),
        clientPrivileges: async () => false,
        resourcePrivileges: async () => false,
        customIdTokenClaims: async ({ user, scopes }) => buildActiveClaims(env, user.id, scopes, false),
        customAccessTokenClaims: async ({ user, scopes, resources }) => {
          if (!user) {
            throw new APIError("FORBIDDEN", {
              error: "access_denied",
              message: "Identity is unavailable",
            });
          }
          const claims = await buildActiveClaims(env, user.id, scopes, false);
          if (
            config.memberApiOrigin &&
            resources?.includes(config.memberApiOrigin)
          ) {
            Object.assign(
              claims,
              await fetchMembershipClaims(env, config, user.id),
            );
          }
          return claims;
        },
        customUserInfoClaims: async ({ user, scopes, jwt }) => {
          const claims = await buildActiveClaims(env, user.id, scopes, true);
          const clientId = claimString(jwt.client_id) ?? claimString(jwt.azp);
          if (!clientId) {
            throw new APIError("UNAUTHORIZED", {
              error: "invalid_token",
              message: "Token client identity is unavailable",
            });
          }
          claims.norm_audience = clientId;
          return claims;
        },
      }),
    ],
  });
}

export type IdpAuth = ReturnType<typeof createAuth>;

async function buildActiveClaims(
  env: Env,
  userId: string,
  scopes: ScopeValue,
  userInfo: boolean,
): Promise<Record<string, unknown>> {
  let user;
  try {
    user = await getActiveUser(env, userId);
  } catch {
    throw new APIError(userInfo ? "UNAUTHORIZED" : "FORBIDDEN", {
      error: userInfo ? "invalid_token" : "access_denied",
      message: "Identity is unavailable",
    });
  }

  const claims: Record<string, unknown> = {};
  if (scopes.includes("profile")) claims.name = user.name;
  if (scopes.includes("email")) {
    claims.email = user.email;
    claims.email_verified = user.emailVerified === true || user.emailVerified === 1;
  }
  return claims;
}

async function fetchMembershipClaims(
  env: Env,
  config: IdpConfig,
  subject: string,
): Promise<{
  membership_id: string | null;
  membership_status: string;
  membership_version: number;
  roles: string[];
}> {
  const origin = config.memberApiOrigin;
  const secret = config.internalIdentitySecret;
  if (!origin || !secret) {
    throw new APIError("SERVICE_UNAVAILABLE", {
      error: "server_error",
      message: "Membership claims are unavailable",
    });
  }
  const path = `/internal/v1/entitlements/${encodeURIComponent(subject)}`;
  const issuedAt = String(Date.now());
  const bodyDigest = await internalRequestDigest("");
  const signature = await signInternalRequest(
    "GET",
    path,
    issuedAt,
    bodyDigest,
    secret,
  );
  const request = new Request(new URL(path, origin), {
    headers: {
      Accept: "application/json",
      "X-Norm-Internal-Timestamp": issuedAt,
      "X-Norm-Internal-Signature": signature,
    },
  });
  const response = env.MEMBER_API
    ? await env.MEMBER_API.fetch(request)
    : await globalThis.fetch(request);
  if (!response.ok) {
    throw new APIError("SERVICE_UNAVAILABLE", {
      error: "server_error",
      message: "Membership claims are unavailable",
    });
  }
  const payload = await response.json() as {
    membership_id?: unknown;
    membership_status?: unknown;
    membership_version?: unknown;
    roles?: unknown;
  };
  if (
    (payload.membership_id !== null &&
      typeof payload.membership_id !== "string") ||
    typeof payload.membership_status !== "string" ||
    !Number.isSafeInteger(payload.membership_version) ||
    !Array.isArray(payload.roles) ||
    !payload.roles.every((role) => typeof role === "string")
  ) {
    throw new APIError("SERVICE_UNAVAILABLE", {
      error: "server_error",
      message: "Membership claims are invalid",
    });
  }
  return {
    membership_id: payload.membership_id,
    membership_status: payload.membership_status,
    membership_version: payload.membership_version as number,
    roles: payload.roles as string[],
  };
}

function claimString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

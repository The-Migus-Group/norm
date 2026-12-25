import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import {
  AuthenticationError,
  createTokenVerifier,
  establishApplicationSessionForPath,
  readMembershipSnapshot,
  StaleMembershipVersionError,
  type TokenVerifier,
  type VerifiedIdentity,
} from "./auth.js";
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from "./body.js";
import {
  findAccountExportRows,
  findMemberProfile,
  findMembership,
  findMembershipApplication,
  hasActiveCommunicationSubscription,
  hasActiveNewsletterSubscription,
  requestAccountDeletion,
  saveApplication,
  toMembershipResponse,
  toPendingMembershipResponse,
  updateMemberProfileFields,
  upsertMemberProfile,
  type MemberProfileRecord,
} from "./membership.js";
import {
  isValidMembershipRolesJson,
  parseMembershipRoles,
} from "./role-utils.js";
import {
  callIdentityInternal,
  constantTimeSecretEqual,
  InternalIdentityConflictError,
  signInternalRequest,
  type InternalIdentity,
} from "./internal-identity.js";
import {
  isCollectionReadPath,
  registerCollectionRoutes,
} from "./collections.js";
import {
  CONTACT_BODY_LIMIT,
  CONTACT_MESSAGE_LIMIT,
  CONTACT_NAME_LIMIT,
  CONTACT_RECIPIENT_LIMIT,
  contactCatalogIsConfigured,
  ContactRoutingError,
  contactSubject,
  normalizedContactRecipients,
  readContactSubjects,
  readContactRoutes,
  replaceContactRoutes,
  resetContactRoutes,
  TurnstileRejected,
  TurnstileUnavailable,
  updateContactRoute,
  validateCustomContactRecipients,
  verifyContactTurnstile,
  type ContactRoute,
} from "./contact.js";
import {
  applicationDecisionOutboxStatement,
  buildDispatchMessage,
  claimOutbox,
  cleanupEmailOutbox,
  insertContactOutbox,
  markOutboxFailed,
  markOutboxDeferred,
  markOutboxHandedOff,
  markOutboxTerminalFailure,
  ObsoleteEmailOutboxEvent,
  readOutboxBatch,
  type ContactDispatchMessage,
  type EmailDispatchMessage,
  type EmailDispatchReceipt,
} from "./email-outbox.js";
import {
  cleanupPersonEmailOutbox,
  flushPersonEmailOutbox,
  registerAudienceRoutes,
  requestAuthenticatedNewsletterConfirmation,
  type PersonEmailDispatchMessage,
} from "./audience.js";
import {
  registerCommunicationRoutes,
  requestCommunicationConfirmationForList,
} from "./communications.js";
import { processCommunicationCampaignBatch } from "./communication-campaigns.js";
import {
  ensurePersonForContact,
  ensurePersonForIdentity,
  readPersonAggregate,
} from "./people.js";
import { readPersonPayments, registerPaymentRoutes } from "./payments.js";

export type Variables = {
  identity: VerifiedIdentity;
};

export type AppBindings = Env & {
  INTERNAL_IDENTITY_SECRET?: string;
  MEMBER_API_RATE_LIMIT?: RateLimit;
  MEMBER_API_ORIGIN?: string;
  SCIM_BEARER_TOKEN?: string;
  IDP_FETCHER?: Fetcher;
  TENANT_ID?: string;
  TENANT_NAME?: string;
  CONTACT_RATE_LIMIT?: RateLimit;
  AUDIENCE_RATE_LIMIT?: RateLimit;
  STRIPE_WEBHOOK_RATE_LIMIT?: RateLimit;
  TURNSTILE_SECRET?: string;
  PERSON_ACTION_SECRET?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  PUBLIC_APP_ORIGIN?: string;
  ENTITY_COLLECTIONS_JSON?: string;
};

export interface AppDependencies {
  verifier?: TokenVerifier;
  verifyContactTurnstile?: typeof verifyContactTurnstile;
  dispatchContact?: (
    env: AppBindings,
    message: ContactDispatchMessage,
  ) => Promise<void>;
  dispatchEmail?: (
    env: AppBindings,
    message: EmailDispatchMessage,
  ) => Promise<void | EmailDispatchReceipt>;
  verifyAudienceTurnstile?: (
    input: Parameters<typeof import("./contact.js").verifyAudienceTurnstile>[0],
  ) => Promise<void>;
  dispatchPersonEmail?: (
    env: AppBindings,
    message: PersonEmailDispatchMessage,
  ) => Promise<{ pending?: number; failed?: number }>;
  resolvePersonForIdentity?: typeof ensurePersonForIdentity;
}

type AppContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

const applicationSchema = z.object({
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: z.email().max(254),
  country: z.string().trim().min(2).max(100),
  state: z.string().trim().max(100).optional(),
  employer: z.string().trim().max(200).optional(),
  primaryAffiliation: z.string().trim().max(200).optional(),
  affiliations: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  jobBoardEmail: z.boolean().optional(),
  newsletterRequested: z.boolean().optional(),
  newsletterListId: z.string().trim().min(1).max(240).optional(),
  newsletterListCollection: z.string().trim().min(1).max(64).regex(
    /^[a-z][a-z0-9_.-]*$/u,
  ).optional(),
  jobsEmailRequested: z.boolean().optional(),
  jobsEmailListId: z.string().trim().min(1).max(240).optional(),
  jobsEmailListCollection: z.string().trim().min(1).max(64).regex(
    /^[a-z][a-z0-9_.-]*$/u,
  ).optional(),
  directoryListing: z.boolean(),
  jobTitle: z.string().trim().max(200).optional(),
  city: z.string().trim().max(100).optional(),
  bio: z.string().trim().max(2000).optional(),
  termsAccepted: z.literal(true),
  privacyAccepted: z.literal(true),
}).strict();

const accountProfileSchema = z.object({
  preferredName: z.string().trim().max(200).nullable().optional(),
  country: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  employer: z.string().trim().max(200).nullable().optional(),
  primaryAffiliation: z.string().trim().max(200).nullable().optional(),
  affiliations: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  jobBoardEmail: z.boolean().optional(),
  directoryListing: z.boolean().optional(),
  jobTitle: z.string().trim().max(200).nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  bio: z.string().trim().max(2000).nullable().optional(),
  globalPrivacyControl: z.boolean().optional(),
  doNotSellOrShare: z.boolean().optional(),
  marketingConsent: z.boolean().optional(),
}).strict();

const memberDirectoryListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().trim().max(1024).optional(),
  q: z.string().trim().max(200).optional(),
  country: z.string().trim().min(1).max(100).optional(),
  state: z.string().trim().min(1).max(100).optional(),
  primaryAffiliation: z.string().trim().min(1).max(200).optional(),
}).strict();

const sessionPolicySchema = z.object({
  accessTokenSeconds: z.number().int().min(60).max(86_400),
  refreshTokenSeconds: z.number().int().min(300).max(31_536_000),
  browserIdleSeconds: z.number().int().min(60).max(31_536_000),
  browserMaxSeconds: z.number().int().min(300).max(31_536_000),
}).strict().refine(
  (policy) => policy.browserIdleSeconds <= policy.browserMaxSeconds,
  "Browser idle lifetime must not exceed browser maximum lifetime",
).refine(
  (policy) => policy.accessTokenSeconds <= policy.browserIdleSeconds,
  "Access-token lifetime must not exceed browser idle lifetime",
).refine(
  (policy) => policy.browserMaxSeconds <= policy.refreshTokenSeconds,
  "Browser maximum lifetime must not exceed refresh-token lifetime",
);

const adminMemberSchema = z.object({
  status: z.enum(["pending", "active", "expired", "disabled"]).optional(),
  roles: z.array(
    z.enum([
      "member",
      "delegate_admin",
      "tenant_admin",
      "delegate_contact",
      "tenant_contact",
    ]),
  ).min(1).max(10).refine(
    (roles) => new Set(roles).size === roles.length,
    "Member roles must be unique",
  ).refine(
    (roles) => roles.includes("member"),
    "Every privileged membership must include the member role",
  ).optional(),
  country: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  employer: z.string().trim().max(200).nullable().optional(),
  primaryAffiliation: z.string().trim().max(200).nullable().optional(),
}).strict();

const adminApplicationSchema = z.object({
  status: z.enum(["approved", "rejected"]),
}).strict();

const adminApplicationUpdateSchema = z.object({
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
  country: z.string().trim().min(2).max(100).optional(),
  state: z.string().trim().max(100).nullable().optional(),
  employer: z.string().trim().max(200).nullable().optional(),
  primaryAffiliation: z.string().trim().min(1).max(200).optional(),
}).strict();

const adminIdentityCreateSchema = z.object({
  email: z.email().max(254),
  name: z.string().trim().min(1).max(200),
  externalId: z.string().trim().min(1).max(200).optional(),
  active: z.boolean().default(true),
}).strict();

const adminIdentityUpdateSchema = z.object({
  email: z.email().max(254).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  active: z.boolean().optional(),
}).strict();

const contactSubjectKeySchema = z.string().trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/u,
    "Contact route keys must be lowercase slugs",
  );

const contactSubmissionSchema = z.object({
  subject: contactSubjectKeySchema,
  name: z.string().trim().min(1).max(CONTACT_NAME_LIMIT).refine(
    (value) => !/[\r\n]/u.test(value),
  ),
  email: z.email().max(254),
  organization: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().min(1).max(80).optional(),
  message: z.string().trim().min(1).max(CONTACT_MESSAGE_LIMIT),
  turnstileToken: z.string().min(1).max(2048).optional(),
  "cf-turnstile-response": z.string().min(1).max(2048).optional(),
}).strict().refine(
  (value) =>
    Number(value.turnstileToken !== undefined) +
      Number(value["cf-turnstile-response"] !== undefined) === 1,
  "Exactly one Turnstile token field is required",
).transform((value) => ({
  subject: value.subject,
  name: value.name,
  email: value.email,
  organization: value.organization,
  phone: value.phone,
  message: value.message,
  turnstileToken: value.turnstileToken ?? value["cf-turnstile-response"]!,
}));

const contactRouteUpdateSchema = z.object({
  mode: z.enum(["tenant_contacts", "custom"]),
  recipients: z.array(z.email().max(254)).max(CONTACT_RECIPIENT_LIMIT).optional(),
}).strict().superRefine((value, context) => {
  if (
    value.mode === "custom" &&
    normalizedContactRecipients(value.recipients ?? []) === null
  ) {
    context.addIssue({
      code: "custom",
      path: ["recipients"],
      message: "Custom routing requires 1 to 50 unique recipients",
    });
  }
  if (value.mode === "tenant_contacts" && value.recipients !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["recipients"],
      message: "Tenant-contact routing does not accept recipients",
    });
  }
});

const contactRouteDefinitionSchema = z.object({
  subject: contactSubjectKeySchema,
  displayName: z.string().trim().min(1).max(100).refine(
    (value) => !/[\r\n]/u.test(value),
  ),
  description: z.string().trim().min(1).max(300).optional(),
  mode: z.enum(["tenant_contacts", "custom"]),
  recipients: z.array(z.email().max(254)).max(CONTACT_RECIPIENT_LIMIT).optional(),
}).strict().superRefine((value, context) => {
  if (
    value.mode === "custom" &&
    normalizedContactRecipients(value.recipients ?? []) === null
  ) {
    context.addIssue({
      code: "custom",
      path: ["recipients"],
      message: "Custom routing requires 1 to 50 unique recipients",
    });
  }
  if (value.mode === "tenant_contacts" && value.recipients !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["recipients"],
      message: "Tenant-contact routing does not accept recipients",
    });
  }
});

const contactRouteCatalogSchema = z.object({
  routes: z.array(contactRouteDefinitionSchema).min(1).max(50),
}).strict().refine(
  (value) => new Set(value.routes.map((route) => route.subject)).size ===
    value.routes.length,
  "Contact route keys must be unique",
);

const adminListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().trim().max(1024).optional(),
  q: z.string().trim().max(200).optional(),
  status: z.enum([
    "pending",
    "active",
    "expired",
    "disabled",
    "approved",
    "rejected",
  ]).optional(),
  role: z.enum([
    "member",
    "delegate_admin",
    "tenant_admin",
    "delegate_contact",
    "tenant_contact",
  ]).optional(),
  action: z.string().trim().max(100).optional(),
  targetSubject: z.string().trim().max(200).optional(),
  country: z.string().trim().min(1).max(100).optional(),
  state: z.string().trim().min(1).max(100).optional(),
}).strict();

const scimUserSchema = z.object({
  schemas: z.array(z.string()).optional(),
  externalId: z.string().trim().min(1).max(200).optional(),
  userName: z.email().max(254),
  active: z.boolean().default(true),
  displayName: z.string().trim().min(1).max(200).optional(),
  name: z.object({
    formatted: z.string().trim().min(1).max(200).optional(),
    givenName: z.string().trim().min(1).max(100).optional(),
    familyName: z.string().trim().min(1).max(100).optional(),
  }).optional(),
}).passthrough();

const scimPatchSchema = z.object({
  schemas: z.array(z.string()).min(1),
  Operations: z.array(z.object({
    op: z.enum(["replace", "add", "remove"]),
    path: z.string().trim().min(1).max(200).optional(),
    value: z.unknown(),
  }).strict()).min(1).max(50),
}).strict();

const MAX_APPLICATION_BODY = 16_384;

class ApplicationRateLimitRejected extends Error {
  constructor() {
    super("Member API application rate limit exceeded");
  }
}

class ApplicationRateLimitUnavailable extends Error {
  constructor() {
    super("Member API application rate limit unavailable");
  }
}

class AuthorizationError extends Error {
  constructor() {
    super("A tenant administrator role is required");
    this.name = "AuthorizationError";
  }
}

export function createApp(dependencies: AppDependencies = {}) {
  const app = new Hono<{ Bindings: AppBindings; Variables: Variables }>();

  app.use("*", secureHeaders({
    strictTransportSecurity: "max-age=63072000; includeSubDomains",
    contentSecurityPolicy: {
      defaultSrc: ["'none'"],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"],
    },
    referrerPolicy: "no-referrer",
    xContentTypeOptions: "nosniff",
    xFrameOptions: "DENY",
    removePoweredBy: true,
  }));

  app.use("*", async (c, next) => {
    const origins = parseOrigins(
      c.env.ALLOWED_ORIGINS,
      c.env.ENVIRONMENT === "development",
    );
    const corsMiddleware = cors({
      origin: origins,
      allowHeaders: [
        "Authorization",
        "Content-Type",
        "DPoP",
        "If-Match",
        "If-None-Match",
      ],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      exposeHeaders: ["ETag"],
      credentials: false,
      maxAge: 600,
    });
    return corsMiddleware(c, next);
  });

  app.use("/v1/*", async (c, next) => {
    await next();
    if (
      !isCollectionReadPath(c.req.method, c.req.path) ||
      ![200, 304].includes(c.res.status)
    ) {
      c.res.headers.set("Cache-Control", "no-store");
    }
  });

  app.use("/v1/*", async (c, next) => {
    if (isPublicAudiencePath(c.req.method, c.req.path)) {
      await next();
      return;
    }
    if (c.req.path === "/v1/contact" && c.req.method === "POST") {
      try {
        await enforceContactRateLimit(c.env.CONTACT_RATE_LIMIT, c.req.raw);
      } catch (error) {
        return rateLimitResponse(error);
      }
      await next();
      return;
    }
    if (c.req.path === "/v1/contact/subjects" && c.req.method === "GET") {
      try {
        await enforceApiRateLimit(
          c.env.MEMBER_API_RATE_LIMIT,
          c.req.raw,
          undefined,
        );
      } catch (error) {
        return rateLimitResponse(error);
      }
      await next();
      return;
    }
    if (c.req.path === "/v1/session-policy") {
      try {
        await enforceApiRateLimit(
          c.env.MEMBER_API_RATE_LIMIT,
          c.req.raw,
          undefined,
        );
      } catch (error) {
        return rateLimitResponse(error);
      }
      await next();
      return;
    }
    if (
      isCollectionReadPath(c.req.method, c.req.path) &&
      !c.req.header("Authorization")
    ) {
      try {
        await enforceApiRateLimit(
          c.env.MEMBER_API_RATE_LIMIT,
          c.req.raw,
          undefined,
        );
      } catch (error) {
        return rateLimitResponse(error);
      }
      await next();
      return;
    }
    const memberOrigin = c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin;
    const verifier = dependencies.verifier ?? createTokenVerifier({
      issuer: c.env.IDP_ISSUER,
      audience: memberOrigin,
      idpFetcher: c.env.IDP_FETCHER,
      jwksPath: "/api/auth/jwks",
      database: c.env.APP_DB,
    });
    try {
      const verified = await verifier(
        c.req.header("Authorization"),
        c.req.raw,
      );
      c.set(
        "identity",
        dependencies.verifier
          ? verified
          : await establishApplicationSessionForPath({
              issuer: c.env.IDP_ISSUER,
              audience: memberOrigin,
              database: c.env.APP_DB,
              ...(await applicationSessionPolicy(c.env)),
            }, verified, c.req.path),
      );
      try {
        await enforceApiRateLimit(
          c.env.MEMBER_API_RATE_LIMIT,
          c.req.raw,
          c.get("identity").sub,
        );
      } catch (error) {
        return rateLimitResponse(error);
      }
      await next();
    } catch (error) {
      if (error instanceof StaleMembershipVersionError) {
        return c.json({
          error: "stale_membership_version",
          message: "The access token membership version does not match current state.",
        }, 401, { "Cache-Control": "no-store" });
      }
      if (error instanceof AuthenticationError) {
        return c.json({ error: "unauthorized" }, 401, { "Cache-Control": "no-store" });
      }
      throw error;
    }
    return;
  });

  app.use("/internal/v1/*", async (c, next) => {
    const secret = c.env.INTERNAL_IDENTITY_SECRET;
    const issuedAt = c.req.header("X-Norm-Internal-Timestamp");
    const signature = c.req.header("X-Norm-Internal-Signature");
    if (
      !secret ||
      secret.length < 32 ||
      !issuedAt ||
      !signature
    ) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const timestamp = Number(issuedAt);
    if (
      !Number.isSafeInteger(timestamp) ||
      Math.abs(Date.now() - timestamp) > 30_000
    ) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const body = c.req.method === "GET"
      ? ""
      : await readBoundedRequestText(c.req.raw.clone(), 65_536);
    const expected = await signInternalRequest(
      c.req.method,
      new URL(c.req.url).pathname,
      issuedAt,
      await sha256Base64Url(body),
      secret,
    );
    if (!constantTimeSecretEqual(signature, expected)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
    return;
  });

  app.get("/internal/v1/entitlements/:subject", async (c) => {
    const snapshot = await readMembershipSnapshot(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      c.req.param("subject"),
    );
    return c.json(
      {
        membership_id: snapshot.membershipId,
        membership_status: snapshot.status,
        membership_version: snapshot.version,
        roles: snapshot.roles,
      },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.use("/scim/v2/*", async (c, next) => {
    const token = c.req.header("Authorization")?.match(/^Bearer (.+)$/)?.[1];
    const configured = c.env.SCIM_BEARER_TOKEN;
    if (
      !token ||
      !configured ||
      !constantTimeSecretEqual(
        await sha256Base64Url(token),
        await sha256Base64Url(configured),
      )
    ) {
      return scimError(c, 401, "unauthorized", "401");
    }
    try {
      await enforceApiRateLimit(
        c.env.MEMBER_API_RATE_LIMIT,
        c.req.raw,
        `scim:${await sha256Base64Url(token)}`,
      );
    } catch (error) {
      return scimError(
        c,
        error instanceof ApplicationRateLimitUnavailable ? 503 : 429,
        error instanceof ApplicationRateLimitUnavailable
          ? "service_unavailable"
          : "rate_limited",
        "429",
      );
    }
    await next();
    c.res.headers.set("Cache-Control", "no-store");
    return;
  });

  app.get("/healthz", (c) => c.json({
    status: "ok",
    environment: c.env.ENVIRONMENT,
    version: c.env.BUILD_VERSION,
  }));

  app.get("/scim/v2/ServiceProviderConfig", (c) => c.json({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    patch: { supported: true },
    bulk: { supported: false },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{
      type: "oauthbearertoken",
      name: "OAuth Bearer Token",
      description: "Norm tenant SCIM bearer credential",
      primary: true,
    }],
  }));

  app.get("/scim/v2/ResourceTypes", (c) => c.json(
    scimListResponse([
      {
        id: "User",
        name: "User",
        endpoint: "/scim/v2/Users",
        schema: "urn:ietf:params:scim:schemas:core:2.0:User",
      },
      {
        id: "Group",
        name: "Group",
        endpoint: "/scim/v2/Groups",
        schema: "urn:ietf:params:scim:schemas:core:2.0:Group",
      },
    ]),
  ));

  app.get("/scim/v2/Schemas", (c) => c.json(scimListResponse(
    SCIM_SCHEMAS,
  )));

  app.get("/scim/v2/Users", async (c) => {
    const startIndex = Math.max(1, Number(c.req.query("startIndex") ?? "1"));
    const count = Math.min(200, Math.max(1, Number(c.req.query("count") ?? "50")));
    if (!Number.isInteger(startIndex) || !Number.isInteger(count)) {
      return scimError(c, 400, "invalidValue");
    }
    const filter = parseScimEqualityFilter(c.req.query("filter"));
    if (c.req.query("filter") && !filter) {
      return scimError(c, 400, "invalidFilter");
    }
    const filters = ["issuer = ?", "scimManaged = 1"];
    const values: Array<string | number> = [c.env.IDP_ISSUER];
    if (filter?.field === "userName") {
      filters.push("identityEmail = ?");
      values.push(filter.value.trim().toLowerCase());
    } else if (filter?.field === "externalId") {
      filters.push("externalId = ?");
      values.push(filter.value);
    }
    const total = await c.env.APP_DB.prepare(
      `SELECT COUNT(*) AS count FROM membership
       WHERE ${filters.join(" AND ")}`,
    ).bind(...values).first<{ count: number }>();
    values.push(count, startIndex - 1);
    const rows = await c.env.APP_DB.prepare(
      `SELECT id, subject, identityEmail AS email,
         identityDisplayName AS displayName, status, rolesJson, version,
         externalId, updatedAt
       FROM membership
       WHERE ${filters.join(" AND ")}
       ORDER BY updatedAt, id
       LIMIT ? OFFSET ?`,
    ).bind(...values).all();
    return c.json({
      ...scimListResponse(
        (rows.results as unknown as ScimMembershipRow[]).map(scimUserResource),
      ),
      totalResults: total?.count ?? 0,
      startIndex,
      itemsPerPage: Math.min(count, rows.results.length),
    });
  });

  app.post("/scim/v2/Users", async (c) => {
    const payload = await parseScimJson(c, scimUserSchema);
    if (!payload) return scimError(c, 400, "invalidSyntax");
    if (
      !payload.active &&
      await upsertDisablesLastTenantAdmin(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        payload.userName,
        payload.externalId,
      )
    ) {
      return scimError(c, 409, "mutability");
    }
    if (
      !payload.active &&
      await upsertDisablesLastTenantContact(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        payload.userName,
        payload.externalId,
      )
    ) {
      return scimError(c, 409, "mutability");
    }
    const identity = await callIdentityInternal({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "POST",
      path: "/internal/v1/identities",
      body: {
        email: payload.userName,
        name: scimDisplayName(payload),
        externalId: payload.externalId,
        active: payload.active,
      },
    });
    const now = new Date().toISOString();
    await c.env.APP_DB.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, identityDisplayName, status, rolesJson,
         externalId, scimManaged, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, '["member"]', ?, 1, ?, ?)
       ON CONFLICT(issuer, subject) DO UPDATE SET
         identityEmail = excluded.identityEmail,
         identityDisplayName = excluded.identityDisplayName,
         status = excluded.status,
         externalId = excluded.externalId,
         scimManaged = 1,
         updatedAt = excluded.updatedAt`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      identity.id,
      identity.email,
      identity.name,
      identity.active ? "active" : "disabled",
      identity.externalId,
      now,
      now,
    ).run();
    await resolveIdentityPerson(c, dependencies, {
      sub: identity.id,
      email: identity.email,
      name: identity.name,
    });
    const row = await findScimMembership(c.env.APP_DB, c.env.IDP_ISSUER, identity.id);
    if (!row) return scimError(c, 500, "service_unavailable");
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      "scim",
      "scim_user_created",
      identity.id,
      { externalId: identity.externalId },
    );
    return c.json(scimUserResource(row), 201);
  });

  app.get("/scim/v2/Users/:id", async (c) => {
    const row = await findScimMembershipById(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      c.req.param("id"),
    );
    return row
      ? c.json(scimUserResource(row))
      : scimError(c, 404, "notFound", "404");
  });

  app.put("/scim/v2/Users/:id", async (c) => {
    const payload = await parseScimJson(c, scimUserSchema);
    if (!payload) return scimError(c, 400, "invalidSyntax");
    return updateScimUser(c, payload, c.req.param("id"), dependencies);
  });

  app.patch("/scim/v2/Users/:id", async (c) => {
    const payload = await parseScimJson(c, scimPatchSchema);
    if (!payload) return scimError(c, 400, "invalidSyntax");
    const current = await findScimMembershipById(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      c.req.param("id"),
    );
    if (!current) return scimError(c, 404, "notFound", "404");
    const update: z.infer<typeof scimUserSchema> = {
      schemas: payload.schemas,
      userName: current.email ?? "",
      active: current.status === "active",
      displayName: current.displayName ?? undefined,
      externalId: current.externalId ?? undefined,
    };
    for (const operation of payload.Operations) {
      if (!["add", "replace", "remove"].includes(operation.op)) {
        return scimError(c, 400, "invalidSyntax");
      }
      if (operation.op === "remove") {
        if (operation.path === "active") return scimError(c, 400, "mutability");
        continue;
      }
      if (operation.path === "active") {
        if (typeof operation.value !== "boolean") {
          return scimError(c, 400, "invalidValue");
        }
        update.active = operation.value;
      } else if (operation.path === "userName") {
        if (typeof operation.value !== "string") {
          return scimError(c, 400, "invalidValue");
        }
        update.userName = operation.value;
      } else if (operation.path === "displayName") {
        if (typeof operation.value !== "string") {
          return scimError(c, 400, "invalidValue");
        }
        update.displayName = operation.value;
      } else if (!operation.path && operation.value && typeof operation.value === "object") {
        const value = operation.value as Record<string, unknown>;
        if (typeof value.active === "boolean") update.active = value.active;
        if (typeof value.userName === "string") update.userName = value.userName;
        if (typeof value.displayName === "string") update.displayName = value.displayName;
      } else {
        return scimError(c, 400, "noTarget");
      }
    }
    return updateScimUser(c, update, current.id, dependencies);
  });

  app.delete("/scim/v2/Users/:id", async (c) => {
    const current = await findScimMembershipById(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      c.req.param("id"),
    );
    if (!current) return scimError(c, 404, "notFound", "404");
    if (await removesLastTenantContact(c.env.APP_DB, c.env.IDP_ISSUER, current)) {
      return scimError(c, 409, "mutability");
    }
    if (await removesLastTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, current)) {
      return scimError(c, 409, "mutability");
    }
    await callIdentityInternal({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "PATCH",
      path: `/internal/v1/identities/${encodeURIComponent(current.subject)}`,
      body: { active: false },
    });
    await c.env.APP_DB.prepare(
      `UPDATE membership
       SET status = 'disabled', updatedAt = ?
       WHERE issuer = ? AND id = ?`,
    ).bind(new Date().toISOString(), c.env.IDP_ISSUER, current.id).run();
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      "scim",
      "scim_user_deprovisioned",
      current.subject,
      { externalId: current.externalId },
    );
    return c.body(null, 204);
  });

  app.get("/scim/v2/Groups", async (c) => c.json(scimListResponse(
    await scimGroups(c),
  )));

  app.get("/scim/v2/Groups/:id", async (c) => {
    const group = (await scimGroups(c)).find(
      (entry) => entry.id === c.req.param("id"),
    );
    return group ? c.json(group) : scimError(c, 404, "notFound", "404");
  });

  app.patch("/scim/v2/Groups/:id", async (c) => {
    const role = c.req.param("id");
    if (![
      "member",
      "delegate_admin",
      "tenant_admin",
      "delegate_contact",
      "tenant_contact",
    ].includes(role)) {
      return scimError(c, 404, "notFound", "404");
    }
    const payload = await parseScimJson(c, scimPatchSchema);
    if (!payload) return scimError(c, 400, "invalidSyntax");
    const operations = payload.Operations.filter((operation) =>
      operation.path === "members" ||
      (!operation.path && operation.value &&
        typeof operation.value === "object"),
    );
    if (operations.length !== payload.Operations.length) {
      return scimError(c, 400, "noTarget");
    }
    for (const operation of operations) {
      const members = scimGroupMemberIds(operation.value);
      if (!members) return scimError(c, 400, "invalidValue");
      await updateScimGroupMembers(
        c,
        role,
        members,
        operation.op,
      );
    }
    const group = (await scimGroups(c)).find((entry) => entry.id === role);
    return c.json(group);
  });

  app.get("/v1/session-policy", async (c) => {
    const issuer = c.env.IDP_ISSUER;
    const row = await c.env.APP_DB.prepare(
      `SELECT accessTokenSeconds, refreshTokenSeconds, browserIdleSeconds,
        browserMaxSeconds, updatedAt
       FROM session_policy
       WHERE issuer = ?`,
    ).bind(issuer).first<{
      accessTokenSeconds: number;
      refreshTokenSeconds: number;
      browserIdleSeconds: number;
      browserMaxSeconds: number;
      updatedAt: string;
    }>();
    const configured = configuredSessionPolicy(c.env);
    const policy = row ? {
      ...configured,
      browserIdleSeconds: row.browserIdleSeconds,
      browserMaxSeconds: row.browserMaxSeconds,
      updatedAt: row.updatedAt,
    } : {
      ...configured,
      updatedAt: "configured-default",
    };
    return c.json(policy, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/contact/subjects", async (c) => {
    try {
      return c.json({
        subjects: await readContactSubjects(c.env.APP_DB, c.env.IDP_ISSUER),
      }, 200, { "Cache-Control": "public, max-age=300" });
    } catch (error) {
      if (error instanceof ContactRoutingError) {
        return c.json({ error: "service_unavailable" }, 503);
      }
      throw error;
    }
  });

  app.post("/v1/contact", async (c) => {
    const parsed = contactSubmissionSchema.safeParse(
      await parseJsonBody(c.req.raw, CONTACT_BODY_LIMIT),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    let selected: ContactRoute | null;
    try {
      const routes = await readContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER);
      selected = contactSubject(routes, parsed.data.subject);
      if (!selected) return c.json({ error: "invalid_request" }, 400);
    } catch (error) {
      if (error instanceof ContactRoutingError) {
        return c.json({ error: "service_unavailable" }, 503);
      }
      throw error;
    }
    try {
      await (dependencies.verifyContactTurnstile ?? verifyContactTurnstile)({
        secret: c.env.TURNSTILE_SECRET,
        token: parsed.data.turnstileToken,
        remoteIp: c.req.header("CF-Connecting-IP") ?? null,
        expectedHostnames: expectedContactHostnames(c.env),
      });
    } catch (error) {
      if (error instanceof TurnstileUnavailable) {
        return c.json({ error: "service_unavailable" }, 503);
      }
      if (error instanceof TurnstileRejected) {
        return c.json({ error: "forbidden" }, 403);
      }
      throw error;
    }

    if (selected.recipients.length === 0) {
      return c.json({ error: "service_unavailable" }, 503);
    }
    await ensurePersonForContact(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      requiredAudienceTenantId(c.env),
      {
        email: parsed.data.email,
        displayName: parsed.data.name,
        source: "contact_form",
      },
    );
    const tenantName = c.env.TENANT_NAME?.trim();
    if (!tenantName || tenantName.length > 80) {
      return c.json({ error: "service_unavailable" }, 503);
    }
    const contactId = crypto.randomUUID();
    await insertContactOutbox(c.env.APP_DB, c.env.IDP_ISSUER, {
      id: contactId,
      subject: selected.subject,
      subjectLabel: selected.displayName,
      recipients: selected.recipients,
      name: parsed.data.name,
      email: parsed.data.email.trim().toLowerCase(),
      ...(parsed.data.organization ? { organization: parsed.data.organization } : {}),
      ...(parsed.data.phone ? { phone: parsed.data.phone } : {}),
      message: parsed.data.message,
    });
    await flushEmailOutboxBestEffort(c.env, dependencies, contactId);
    return c.json({ id: contactId, status: "accepted" }, 202, {
      "Cache-Control": "no-store",
    });
  });

  app.get("/v1/account/me", async (c) => {
    const identity = c.get("identity");
    const profile = await findMemberProfile(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const membership = await findMembership(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    if (!membership) {
      return c.json({ error: "membership_not_found" }, 403, { "Cache-Control": "no-store" });
    }
    const communication = await readAccountCommunicationFlags(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    return c.json({
      membership: toMembershipResponse(membership),
      profile: toAccountProfile(profile, communication),
    }, 200, { "Cache-Control": "no-store" });
  });

  app.patch("/v1/account/me", async (c) => {
    const identity = c.get("identity");
    const membership = await findMembership(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    if (!membership || membership.status !== "active") {
      return c.json({ error: "membership_inactive" }, 403, {
        "Cache-Control": "no-store",
      });
    }
    const parsed = accountProfileSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const profile = await upsertMemberProfile(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
      parsed.data,
    );
    if (!profile) return c.json({ error: "profile_update_failed" }, 503);
    const communication = await readAccountCommunicationFlags(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    return c.json(toAccountProfile(profile, communication), 200, {
      "Cache-Control": "no-store",
    });
  });

  app.get("/v1/account/me/export", async (c) => {
    const identity = c.get("identity");
    // Export is a right of access, so it is available to anyone who holds a
    // membership record or a membership application. Unlike profile updates it
    // is not limited to active memberships: an expired or disabled member, and
    // a pending applicant, still own the data they submitted.
    const [rows, profile, communication] = await Promise.all([
      findAccountExportRows(c.env.APP_DB, c.env.IDP_ISSUER, identity),
      findMemberProfile(c.env.APP_DB, c.env.IDP_ISSUER, identity),
      readAccountCommunicationFlags(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        identity,
      ),
    ]);
    const { membership, application } = rows;
    if (!membership && !application) {
      return c.json({ error: "membership_not_found" }, 403, { "Cache-Control": "no-store" });
    }
    const person = await resolveIdentityPerson(c, dependencies, identity);
    const [personData, personPayments] = await Promise.all([
      readPersonAggregate(c.env.APP_DB, c.env.IDP_ISSUER, person.id),
      readPersonPayments(c.env.APP_DB, c.env.IDP_ISSUER, person.id),
    ]);
    return c.json({
      exportedAt: new Date().toISOString(),
      // IdP session history and signing material remain outside this export.
      subject: identity.sub,
      membership: membership
        ? {
            status: membership.status,
            roles: parseRoles(membership.rolesJson),
            version: membership.version,
            createdAt: membership.createdAt,
            updatedAt: membership.updatedAt,
          }
        : null,
      application: application
        ? {
            status: application.status,
            submittedAt: application.createdAt,
            updatedAt: application.updatedAt,
            payload: JSON.parse(application.payloadJson) as unknown,
          }
        : null,
      profile: toAccountProfile(profile, communication),
      person: {
        id: personData.person.id,
        displayName: personData.person.displayName,
        status: personData.person.status,
        attributes: JSON.parse(personData.person.attributesJson) as Record<string, unknown>,
        source: personData.person.source,
        createdAt: personData.person.createdAt,
        updatedAt: personData.person.updatedAt,
        emails: personData.emails.map((email) => ({
          id: email.id,
          email: email.email,
          status: email.status,
          verifiedAt: email.verifiedAt,
          createdAt: email.createdAt,
        })),
        identifiers: personData.identifiers.map((identifier) => ({
          id: identifier.id,
          namespace: identifier.namespace,
          externalId: identifier.externalId,
          status: identifier.status,
          verifiedAt: identifier.verifiedAt,
        })),
        relationships: personData.relationships.map((relationship) => ({
          id: relationship.id,
          relationType: relationship.relationType,
          entityCollection: relationship.entityCollection,
          entityId: relationship.entityId,
          status: relationship.status,
          attributes: JSON.parse(relationship.attributesJson) as Record<string, unknown>,
          source: relationship.source,
          externalId: relationship.externalId,
          startsAt: relationship.startsAt,
          endsAt: relationship.endsAt,
          supersededById: relationship.supersededById ?? null,
          version: relationship.version,
          createdAt: relationship.createdAt,
          updatedAt: relationship.updatedAt,
        })),
        payments: personPayments.map((payment) => ({
          id: payment.id,
          provider: payment.provider,
          providerPaymentId: payment.providerPaymentId,
          relationshipId: payment.relationshipId,
          paymentType: payment.paymentType,
          status: payment.status,
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          occurredAt: payment.occurredAt,
          createdAt: payment.createdAt,
          updatedAt: payment.updatedAt,
        })),
      },
    }, 200, { "Cache-Control": "no-store" });
  });

  app.post("/v1/account/me/deletion-request", async (c) => {
    const identity = c.get("identity");
    const membership = await findMembership(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    if (!membership) {
      return c.json({ error: "membership_not_found" }, 403, {
        "Cache-Control": "no-store",
      });
    }
    await requestAccountDeletion(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    return c.json({ status: "deletion_requested" }, 202, { "Cache-Control": "no-store" });
  });

  app.post("/v1/account/logout", async (c) => {
    const sessionId = c.get("identity").authorizationSessionId;
    if (!sessionId) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await c.env.APP_DB.prepare(
      `UPDATE app_session SET revokedAt = ?
       WHERE id = ? AND issuer = ? AND revokedAt IS NULL`,
    ).bind(
      new Date().toISOString(),
      sessionId,
      c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin,
    ).run();
    return c.body(null, 204, { "Cache-Control": "no-store" });
  });

  app.get("/v1/members", async (c) => {
    const identity = c.get("identity");
    const membership = await findMembership(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    if (!membership) {
      return c.json({ error: "membership_not_found" }, 403, {
        "Cache-Control": "no-store",
      });
    }
    if (membership.status !== "active") {
      return c.json({ error: "membership_inactive" }, 403, {
        "Cache-Control": "no-store",
      });
    }

    const query = parseMemberDirectoryListQuery(c);
    if (!query) return c.json({ error: "invalid_request" }, 400);
    // Only members who explicitly consented to being listed are returned.
    // Consent is read from the stored profile row and never inferred, so an
    // active member without a profile row or with the default (0) stays
    // unlisted.
    const filters = ["m.issuer = ?", "m.status = ?", "p.directoryListing = 1"];
    const values: Array<string | number> = [c.env.IDP_ISSUER, "active"];
    if (query.country) {
      filters.push("p.country = ?");
      values.push(query.country);
    }
    if (query.state) {
      filters.push("p.state = ?");
      values.push(query.state);
    }
    if (query.primaryAffiliation) {
      filters.push("p.primaryAffiliation = ?");
      values.push(query.primaryAffiliation);
    }
    if (query.q) {
      filters.push(memberSearchPredicate(query.q));
      if ([...query.q].length < 3) {
        const search = `%${escapeLike(query.q)}%`;
        values.push(search, search, search, search);
      } else {
        values.push(ftsPhrase(query.q));
      }
    }
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) return c.json({ error: "invalid_request" }, 400);
    const count = await countMembers(
      c.env.APP_DB,
      filters.join(" AND "),
      values,
    );
    if (cursor) {
      filters.push(
       "(m.updatedAt < ? OR (m.updatedAt = ? AND m.id < ?))",
      );
      values.push(cursor.timestamp, cursor.timestamp, cursor.id);
    }
    const where = filters.join(" AND ");
    values.push(query.limit + 1);
    const result = await c.env.APP_DB.prepare(
      `${MEMBER_DIRECTORY_SELECT}
       WHERE ${where}
       ORDER BY m.updatedAt DESC, m.id DESC
       LIMIT ?`,
    ).bind(...values).all<MemberDirectoryRow>();
    const rows = result.results;
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return c.json({
      members: page.map(toMemberDirectory),
      nextCursor: rows.length > query.limit && last
       ? encodeCursor(last.id, last.updatedAt)
       : null,
      totalCount: count,
    }, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/members/facets", async (c) => {
    const identity = c.get("identity");
    const membership = await findMembership(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    if (!membership) {
      return c.json({ error: "membership_not_found" }, 403);
    }
    if (membership.status !== "active") {
      return c.json({ error: "membership_inactive" }, 403);
    }
    if (c.req.query("field") !== "country") {
      return c.json({ error: "invalid_request" }, 400);
    }
    const result = await c.env.APP_DB.prepare(
      `SELECT p.country AS value, COUNT(*) AS count
       FROM membership m
       JOIN member_profile p
         ON p.issuer = m.issuer AND p.subject = m.subject
       WHERE m.issuer = ? AND m.status = 'active' AND p.directoryListing = 1
         AND p.country IS NOT NULL AND trim(p.country) <> ''
       GROUP BY p.country
       ORDER BY p.country COLLATE NOCASE, p.country`,
    ).bind(c.env.IDP_ISSUER).all<{ value: string; count: number }>();
    return c.json({ field: "country", values: result.results });
  });

  app.get("/v1/membership/me", async (c) => {
    const identity = c.get("identity");
    const record = await findMembership(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    if (!record) {
      const application = await findMembershipApplication(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        identity,
      );
      return application?.status === "pending"
        ? c.json(toPendingMembershipResponse(application), 200, {
            "Cache-Control": "no-store",
          })
        : c.json({ error: "membership_not_found" }, 403, {
            "Cache-Control": "no-store",
          });
    }
    if (record.status === "active") {
      return c.json(toMembershipResponse(record), 200, {
        "Cache-Control": "no-store",
      });
    }
    if (record.status === "expired") {
      const application = await findMembershipApplication(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        identity,
      );
      if (application?.status === "pending") {
        return c.json(toPendingMembershipResponse(application), 200, {
          "Cache-Control": "no-store",
        });
      }
    }
    return c.json({ error: "membership_inactive", status: record.status }, 403, {
      "Cache-Control": "no-store",
    });
  });

  app.post("/v1/membership/applications", async (c) => {
    try {
      await enforceApplicationRateLimit(
        c.env.MEMBER_API_IP_RATE_LIMIT,
        c.req.raw,
      );
    } catch (error) {
      if (error instanceof ApplicationRateLimitRejected) {
        return c.json({ error: "rate_limited" }, 429, { "Cache-Control": "no-store" });
      }
      return c.json({ error: "service_unavailable" }, 503, { "Cache-Control": "no-store" });
    }

    const parsed = await parseApplicationBody(c.req.raw);
    if (!parsed) return c.json({ error: "invalid_request" }, 400);
    const identity = c.get("identity");
    try {
      if (!(await isIdentityActive(c, identity.sub, identity.sid))) {
        return c.json({ error: "identity_inactive" }, 403);
      }
    } catch (error) {
      console.error("identity_status_check_failed", {
        outcome: "failure",
        route: "/v1/membership/applications",
        reason: error instanceof Error ? error.name : "unknown",
      });
      return c.json({ error: "service_unavailable" }, 503, {
        "Cache-Control": "no-store",
      });
    }
    const existingMembership = await findMembership(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    if (existingMembership && existingMembership.status !== "expired") {
      return c.json({ error: "membership_already_exists" }, 409, {
        "Cache-Control": "no-store",
      });
    }
    if (
      !identity.email ||
      normalizeEmail(identity.email) !== normalizeEmail(parsed.email)
    ) {
      return c.json({ error: "email_mismatch" }, 400);
    }
    const existingApplication = await findMembershipApplication(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    if (existingApplication?.status === "pending") {
      return c.json({ error: "application_already_pending" }, 409, {
        "Cache-Control": "no-store",
      });
    }
    if (existingApplication?.status === "approved") {
      return c.json({ error: "application_already_approved" }, 409, {
        "Cache-Control": "no-store",
      });
    }
    await resolveIdentityPerson(c, dependencies, identity);
    let id: string | null;
    try {
      id = await persistMembershipApplication(
        c,
        dependencies,
        identity,
        parsed,
      );
    } catch (error) {
      console.error("membership_application_persistence_failed", {
        outcome: "failure",
        route: "/v1/membership/applications",
        reason: error instanceof Error ? error.name : "unknown",
      });
      return applicationPersistenceError(c, error);
    }
    if (!id) {
      const racedApplication = await findMembershipApplication(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        identity,
      );
      if (racedApplication?.status === "pending") {
        return c.json({ error: "application_already_pending" }, 409, {
          "Cache-Control": "no-store",
        });
      }
      return c.json({ error: "application_already_approved" }, 409, {
        "Cache-Control": "no-store",
      });
    }
    await flushEmailOutboxBestEffort(c.env, dependencies);
    return c.json({ id, status: "pending" }, 202, { "Cache-Control": "no-store" });
  });

  app.get("/v1/admin/members", async (c) => {
    const identity = c.get("identity");
    await requireDelegateAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const query = parseAdminListQuery(c);
    if (!query) return c.json({ error: "invalid_request" }, 400);
    const filters = ["m.issuer = ?"];
    const values: Array<string | number> = [c.env.IDP_ISSUER];
    if (query.status) {
      filters.push("m.status = ?");
      values.push(query.status);
    }
    if (query.role) {
      filters.push(
       "EXISTS (SELECT 1 FROM json_each(m.rolesJson) WHERE value = ?)",
      );
      values.push(query.role);
    }
    // Geographic filters match the stored profile exactly. Members without a
    // profile row, or with a NULL value, never match a filter.
    if (query.country) {
      filters.push("p.country = ?");
      values.push(query.country);
    }
    if (query.state) {
      filters.push("p.state = ?");
      values.push(query.state);
    }
    if (query.q) {
      filters.push(memberSearchPredicate(query.q));
      if ([...query.q].length < 3) {
        const search = `%${escapeLike(query.q)}%`;
        values.push(search, search, search, search);
      } else {
        values.push(ftsPhrase(query.q));
      }
    }
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) return c.json({ error: "invalid_request" }, 400);
    const count = await countMembers(
      c.env.APP_DB,
      filters.join(" AND "),
      values,
    );
    if (cursor) {
      filters.push(
       "(m.updatedAt < ? OR (m.updatedAt = ? AND m.id < ?))",
      );
      values.push(cursor.timestamp, cursor.timestamp, cursor.id);
    }
    const where = filters.join(" AND ");
    values.push(query.limit + 1);
    const result = await c.env.APP_DB.prepare(
      `${ADMIN_MEMBER_SELECT}
       WHERE ${where}
       ORDER BY m.updatedAt DESC, m.id DESC
       LIMIT ?`,
    ).bind(...values).all<AdminMemberRow>();
    const rows = result.results;
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return c.json({
      members: page.map(toAdminMember),
      nextCursor: rows.length > query.limit && last
       ? encodeCursor(last.id, last.updatedAt)
       : null,
      totalCount: count,
    }, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/admin/members/summary", async (c) => {
    const identity = c.get("identity");
    await requireDelegateAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const result = await c.env.APP_DB.prepare(
      `SELECT COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status = 'pending') AS pending,
        COUNT(*) FILTER (WHERE status = 'active') AS active,
        COUNT(*) FILTER (WHERE status = 'expired') AS expired,
        COUNT(*) FILTER (WHERE status = 'disabled') AS disabled
       FROM membership WHERE issuer = ?`,
    ).bind(c.env.IDP_ISSUER).first<{
      total: number;
      pending: number;
      active: number;
      expired: number;
      disabled: number;
    }>();
    return c.json(result ?? {
      total: 0,
      pending: 0,
      active: 0,
      expired: 0,
      disabled: 0,
    });
  });

  app.get("/v1/admin/contact-routing", async (c) => {
    const identity = c.get("identity");
    await requireTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    return c.json({
      routes: await readContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER),
    }, 200, { "Cache-Control": "no-store" });
  });

  app.patch("/v1/admin/contact-routing/:subject", async (c) => {
    const identity = c.get("identity");
    await requireTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const routes = await readContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER);
    const sortOrder = routes.findIndex(
      (route) => route.subject === c.req.param("subject"),
    );
    if (sortOrder === -1) return c.json({ error: "invalid_request" }, 400);
    const selected = routes[sortOrder]!;
    const parsed = contactRouteUpdateSchema.safeParse(
      await parseJsonBody(c.req.raw, CONTACT_BODY_LIMIT),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    let recipients: string[] = [];
    if (parsed.data.mode === "custom") {
      const normalized = normalizedContactRecipients(parsed.data.recipients ?? []);
      if (!normalized) return c.json({ error: "invalid_request" }, 400);
      if (
        !await validateCustomContactRecipients(
          c.env.APP_DB,
          c.env.IDP_ISSUER,
          normalized,
        )
      ) {
        return c.json({ error: "invalid_recipient_role" }, 400);
      }
      recipients = normalized;
    }
    await updateContactRoute(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      selected,
      parsed.data.mode,
      recipients,
      await contactCatalogIsConfigured(c.env.APP_DB, c.env.IDP_ISSUER),
      sortOrder,
    );
    const updatedRoutes = await readContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER);
    return c.json(
      updatedRoutes.find((entry) => entry.subject === selected.subject)!,
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.put("/v1/admin/contact-routing", async (c) => {
    const identity = c.get("identity");
    await requireTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const parsed = contactRouteCatalogSchema.safeParse(
      await parseJsonBody(c.req.raw, CONTACT_BODY_LIMIT),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const routes = parsed.data.routes.map((route) => ({
      ...route,
      recipients: normalizedContactRecipients(route.recipients ?? []) ?? [],
    }));
    const customRecipients = [...new Set(
      routes.flatMap((route) => route.mode === "custom" ? route.recipients : []),
    )];
    if (
      customRecipients.length > 0 &&
      !await validateCustomContactRecipients(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        customRecipients,
      )
    ) {
      return c.json({ error: "invalid_recipient_role" }, 400);
    }
    await replaceContactRoutes(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      routes,
    );
    return c.json(
      { routes: await readContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER) },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.delete("/v1/admin/contact-routing", async (c) => {
    const identity = c.get("identity");
    await requireTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    await resetContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER, identity.sub);
    return c.json(
      { routes: await readContactRoutes(c.env.APP_DB, c.env.IDP_ISSUER) },
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.post("/v1/admin/identities", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    const parsed = adminIdentityCreateSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    // Directory bindings select which identity is updated, so only tenant
    // administrators may supply them.
    if (
      parsed.data.externalId !== undefined &&
      !actorRoles.includes("tenant_admin")
    ) {
      throw new AuthorizationError();
    }
    const mayUpdateExisting = await requireIdentityTargetAllowed(
      c,
      actorRoles,
      undefined,
      parsed.data.email,
    );
    if (
      !parsed.data.active &&
      await upsertDisablesLastTenantAdmin(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        parsed.data.email,
        parsed.data.externalId,
      )
    ) {
      return c.json({ error: "last_tenant_admin_required" }, 409);
    }
    if (
      !parsed.data.active &&
      await upsertDisablesLastTenantContact(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        parsed.data.email,
        parsed.data.externalId,
      )
    ) {
      return c.json({ error: "last_tenant_contact_required" }, 409);
    }
    const created = await callIdentityInternal({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "POST",
      path: "/internal/v1/identities",
      body: mayUpdateExisting ? parsed.data : { ...parsed.data, createOnly: true },
    });
    const now = new Date().toISOString();
    await c.env.APP_DB.prepare(
      `INSERT INTO membership (
         id, issuer, subject, identityEmail, identityDisplayName, status, rolesJson,
         externalId, scimManaged, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, '["member"]', ?, 0, ?, ?)
       ON CONFLICT(issuer, subject) DO UPDATE SET
         identityEmail = excluded.identityEmail,
         identityDisplayName = excluded.identityDisplayName,
         status = excluded.status,
         externalId = excluded.externalId,
         updatedAt = excluded.updatedAt`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      created.id,
      created.email,
      created.name,
      created.active ? "active" : "disabled",
      created.externalId,
      now,
      now,
    ).run();
    await resolveIdentityPerson(c, dependencies, {
      sub: created.id,
      email: created.email,
      name: created.name,
    });
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "identity_created",
      created.id,
      { active: created.active },
    );
    return c.json(identityResponse(actorRoles, created), 201);
  });

  app.patch("/v1/admin/identities/:subject", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    const subject = c.req.param("subject");
    const target = await findMembershipBySubject(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      subject,
    );
    if (!target) return c.json({ error: "member_not_found" }, 404);
    requireTargetRolesAllowed(actorRoles, target.rolesJson);
    const parsed = adminIdentityUpdateSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    if (
      parsed.data.active === false &&
      await removesLastTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, target)
    ) {
      return c.json({ error: "last_tenant_admin_required" }, 409);
    }
    if (
      parsed.data.active === false &&
      await removesLastTenantContact(c.env.APP_DB, c.env.IDP_ISSUER, target)
    ) {
      return c.json({ error: "last_tenant_contact_required" }, 409);
    }
    const updated = await callIdentityInternal({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "PATCH",
      path: `/internal/v1/identities/${encodeURIComponent(subject)}`,
      body: parsed.data,
    });
    const changes = await c.env.APP_DB.prepare(
      `UPDATE membership
       SET identityEmail = ?, identityDisplayName = ?, status = ?, updatedAt = ?
       WHERE issuer = ? AND subject = ?`,
    ).bind(
      updated.email,
      updated.name,
      updated.active ? "active" : "disabled",
      new Date().toISOString(),
      c.env.IDP_ISSUER,
      subject,
    ).run();
    if (changes.meta.changes !== 1) {
      return c.json({ error: "member_not_found" }, 404);
    }
    await resolveIdentityPerson(c, dependencies, {
      sub: updated.id,
      email: updated.email,
      name: updated.name,
    });
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "identity_updated",
      subject,
      parsed.data,
    );
    return c.json(identityResponse(actorRoles, updated));
  });

  app.get("/v1/admin/identities/:subject/sessions", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    await requireIdentityTargetAllowed(
      c,
      actorRoles,
      c.req.param("subject"),
    );
    return c.json(await callIdentityInternal<Record<string, unknown>>({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "GET",
      path: `/internal/v1/identities/${encodeURIComponent(c.req.param("subject"))}/sessions`,
    }));
  });

  app.delete("/v1/admin/identities/:subject/sessions", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    await requireIdentityTargetAllowed(
      c,
      actorRoles,
      c.req.param("subject"),
    );
    const result = await callIdentityInternal<{ revoked: number }>({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "DELETE",
      path: `/internal/v1/identities/${encodeURIComponent(c.req.param("subject"))}/sessions`,
    });
    await c.env.APP_DB.prepare(
      `UPDATE app_session
       SET revokedAt = ?
       WHERE issuer = ? AND subject = ? AND revokedAt IS NULL`,
    ).bind(
      new Date().toISOString(),
      c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin,
      c.req.param("subject"),
    ).run();
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "identity_sessions_revoked",
      c.req.param("subject"),
      { count: result.revoked },
    );
    return c.json(result);
  });

  app.get("/v1/admin/identities/:subject/passkeys", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    await requireIdentityTargetAllowed(
      c,
      actorRoles,
      c.req.param("subject"),
    );
    return c.json(await callIdentityInternal<Record<string, unknown>>({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "GET",
      path: `/internal/v1/identities/${encodeURIComponent(c.req.param("subject"))}/passkeys`,
    }));
  });

  app.delete("/v1/admin/identities/:subject/passkeys/:id", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    await requireIdentityTargetAllowed(
      c,
      actorRoles,
      c.req.param("subject"),
    );
    await callIdentityInternal<void>({
      issuer: c.env.IDP_ISSUER,
      secret: c.env.INTERNAL_IDENTITY_SECRET,
      fetcher: c.env.IDP_FETCHER,
      method: "DELETE",
      path: `/internal/v1/identities/${encodeURIComponent(c.req.param("subject"))}/passkeys/${encodeURIComponent(c.req.param("id"))}`,
    });
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "identity_passkey_revoked",
      c.req.param("subject"),
      { passkeyId: c.req.param("id") },
    );
    return c.body(null, 204);
  });

  app.patch("/v1/admin/members/:subject", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    const subject = c.req.param("subject");
    if (!subject) return c.json({ error: "invalid_request" }, 400);
    const parsed = adminMemberSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const target = await findMembershipBySubject(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      subject,
    );
    if (!target) {
      console.error("member_update_failed", {
        outcome: "failure",
        reason: "target_not_found",
      });
      return c.json({ error: "member_not_found" }, 404);
    }
    const targetRoles = parseRoles(target.rolesJson);
    const targetRolesNeedRepair = !isValidMembershipRolesJson(target.rolesJson);
    if (
      !actorRoles.includes("tenant_admin") &&
      (targetRoles.includes("tenant_admin") ||
        targetRoles.includes("delegate_admin"))
    ) {
      return c.json({ error: "privileged_member_change_requires_tenant_admin" }, 403);
    }
    if (
      parsed.data.roles?.includes("tenant_admin") &&
      !actorRoles.includes("tenant_admin")
    ) {
      return c.json({ error: "tenant_admin_role_required" }, 403);
    }
    if (
      parsed.data.roles?.includes("delegate_admin") &&
      !actorRoles.includes("tenant_admin")
    ) {
      return c.json({ error: "delegate_role_change_requires_tenant_admin" }, 403);
    }
    const nextRoles = parsed.data.roles ?? targetRoles;
    const nextStatus = parsed.data.status ?? target.status;
    if (
      targetRoles.includes("tenant_admin") &&
      (!nextRoles.includes("tenant_admin") || nextStatus !== "active") &&
      await isLastActiveTenantAdmin(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
      )
    ) {
      return c.json({ error: "last_tenant_admin_required" }, 409);
    }
    if (
      targetRoles.includes("tenant_contact") &&
      (!nextRoles.includes("tenant_contact") || nextStatus !== "active") &&
      await isLastActiveTenantContact(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
      )
    ) {
      return c.json({ error: "last_tenant_contact_required" }, 409);
    }
    const profileUpdate = {
      country: parsed.data.country,
      state: parsed.data.state,
      employer: parsed.data.employer,
      primaryAffiliation: parsed.data.primaryAffiliation,
    };
    const hasProfileUpdate = Object.values(profileUpdate).some(
      (value) => value !== undefined,
    );
    const fields: string[] = [];
    const values: Array<string | null> = [];
    if (targetRolesNeedRepair && targetRoles.length > 0 && !parsed.data.roles) {
      fields.push("rolesJson = ?");
      values.push(JSON.stringify(targetRoles));
    }
    if (parsed.data.status) {
      fields.push("status = ?");
      values.push(parsed.data.status);
    }
    if (parsed.data.roles) {
      fields.push("rolesJson = ?");
      values.push(JSON.stringify(parsed.data.roles));
    }
    if (fields.length === 0 && !hasProfileUpdate) {
      return c.json({ error: "invalid_request" }, 400);
    }
    if (fields.length > 0 || hasProfileUpdate) {
      fields.push("version = version + 1");
      fields.push("updatedAt = ?");
      values.push(new Date().toISOString());
      values.push(c.env.IDP_ISSUER);
      values.push(subject);
      try {
        await c.env.APP_DB.prepare(
          `UPDATE membership SET ${fields.join(", ")}
           WHERE issuer = ? AND subject = ?`,
        ).bind(...values).run();
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("last active tenant contact is required")
        ) {
          return c.json({ error: "last_tenant_contact_required" }, 409);
        }
        if (
          error instanceof Error &&
          error.message.includes("last active tenant administrator is required")
        ) {
          return c.json({ error: "last_tenant_admin_required" }, 409);
        }
        throw error;
      }
      const persistedTarget = await findMembershipBySubject(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        subject,
      );
      if (!persistedTarget) {
        console.error("member_update_failed", {
          outcome: "failure",
          reason: "membership_update_not_persisted",
        });
        return c.json({ error: "member_not_found" }, 404);
      }
    }
    if (hasProfileUpdate) {
      const profile = await updateMemberProfileFields(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        subject,
        profileUpdate,
      );
      if (!profile) return c.json({ error: "profile_update_failed" }, 503);
    }
    await auditAction(c.env.APP_DB, c.env.IDP_ISSUER, identity.sub, "member_updated", subject, parsed.data);
    const updated = await findAdminMember(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      subject,
    );
    if (!updated) {
      console.error("member_update_failed", {
        outcome: "failure",
        reason: "updated_member_not_found",
      });
      return c.json({ error: "member_not_found" }, 404, { "Cache-Control": "no-store" });
    }
    return c.json(toAdminMember(updated), 200, { "Cache-Control": "no-store" });
  });

  app.delete("/v1/admin/members/:subject", async (c) => {
    const identity = c.get("identity");
    await requireTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const subject = c.req.param("subject");
    if (!subject) return c.json({ error: "invalid_request" }, 400);
    const target = await findMembershipBySubject(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      subject,
    );
    if (!target) return c.json({ error: "member_not_found" }, 404);
    if (await removesLastTenantContact(c.env.APP_DB, c.env.IDP_ISSUER, target)) {
      return c.json({ error: "last_tenant_contact_required" }, 409);
    }
    if (await removesLastTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, target)) {
      return c.json({ error: "last_tenant_admin_required" }, 409);
    }
    const now = new Date().toISOString();
    const origin = c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin;
    // The audit detail describes the authorization records removed without
    // duplicating contact data that remains in the person history.
    const auditDetails = {
      membershipId: target.id,
      status: target.status,
      roles: parseRoles(target.rolesJson),
    };
    // One atomic batch: the member record, its linked application data, and the
    // audit record appear or vanish together. An erase that cannot be audited
    // changes nothing.
    try {
      await c.env.APP_DB.batch([
        c.env.APP_DB.prepare(
          `DELETE FROM membership_application WHERE issuer = ? AND subject = ?`,
        ).bind(c.env.IDP_ISSUER, subject),
        c.env.APP_DB.prepare(
          `UPDATE app_session SET revokedAt = ?
           WHERE issuer = ? AND subject = ? AND revokedAt IS NULL`,
        ).bind(now, origin, subject),
        c.env.APP_DB.prepare(
          `DELETE FROM member_profile WHERE issuer = ? AND subject = ?`,
        ).bind(c.env.IDP_ISSUER, subject),
        c.env.APP_DB.prepare(
          `DELETE FROM membership WHERE issuer = ? AND subject = ?`,
        ).bind(c.env.IDP_ISSUER, subject),
        c.env.APP_DB.prepare(
          `UPDATE person_identifier
           SET status = 'superseded', updatedAt = ?
           WHERE issuer = ? AND namespace = 'idp' AND externalId = ?`,
        ).bind(now, c.env.IDP_ISSUER, subject),
        c.env.APP_DB.prepare(
          `INSERT INTO admin_audit (
             id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
           ) VALUES (?, ?, ?, 'member_deleted', ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          c.env.IDP_ISSUER,
          identity.sub,
          subject,
          JSON.stringify(auditDetails),
          now,
        ),
      ]);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("last active tenant contact is required")
      ) {
        return c.json({ error: "last_tenant_contact_required" }, 409);
      }
      if (
        error instanceof Error &&
        error.message.includes("last active tenant administrator is required")
      ) {
        return c.json({ error: "last_tenant_admin_required" }, 409);
      }
      throw error;
    }
    // The member side is committed and audited, so finish by erasing the
    // identity. A 404 here means the identity was already erased; the member
    // row is gone either way, and an administrator must not treat that as
    // proof the erase succeeded.
    try {
      await callIdentityInternal({
        issuer: c.env.IDP_ISSUER,
        secret: c.env.INTERNAL_IDENTITY_SECRET,
        fetcher: c.env.IDP_FETCHER,
        method: "DELETE",
        path: `/internal/v1/identities/${encodeURIComponent(subject)}`,
      });
    } catch (error) {
      console.error("member_identity_erase_failed", {
        outcome: "failure",
        route: "/v1/admin/members/:subject",
        reason: error instanceof Error ? error.name : "unknown",
      });
      return c.json({ error: "identity_erase_failed" }, 503);
    }
    return c.body(null, 204, { "Cache-Control": "no-store" });
  });

  app.get("/v1/admin/applications", async (c) => {
    const identity = c.get("identity");
    await requireDelegateAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const query = parseAdminListQuery(c);
    if (!query) return c.json({ error: "invalid_request" }, 400);
    const filters = ["issuer = ?"];
    const values: Array<string | number> = [c.env.IDP_ISSUER];
    if (query.status) {
      if (!["pending", "approved", "rejected"].includes(query.status)) {
        return c.json({ error: "invalid_request" }, 400);
      }
      filters.push("status = ?");
      values.push(query.status);
    }
    if (query.q) {
      filters.push(
        `(identityEmail LIKE ? ESCAPE '\\' OR payloadJson LIKE ? ESCAPE '\\'
          OR id LIKE ? ESCAPE '\\')`,
      );
      const search = `%${escapeLike(query.q)}%`;
      values.push(search, search, search);
    }
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) return c.json({ error: "invalid_request" }, 400);
    if (cursor) {
      filters.push(
        "(updatedAt < ? OR (updatedAt = ? AND id < ?))",
      );
      values.push(cursor.timestamp, cursor.timestamp, cursor.id);
    }
    values.push(query.limit + 1);
    const result = await c.env.APP_DB.prepare(
      `SELECT id, subject, identityEmail AS email, payloadJson, status,
         createdAt, updatedAt
       FROM membership_application
       WHERE ${filters.join(" AND ")}
       ORDER BY updatedAt DESC, id DESC
       LIMIT ?`,
    ).bind(...values).all();
    const rows = result.results as Array<{
      id: string;
      subject: string;
      email: string;
      payloadJson: string;
      status: string;
      createdAt: string;
      updatedAt: string;
    }>;
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return c.json({
      applications: page.map(({ payloadJson, ...row }) => ({
        ...row,
        payload: JSON.parse(payloadJson) as unknown,
      })),
      nextCursor: rows.length > query.limit && last
        ? encodeCursor(last.id, last.updatedAt)
        : null,
    }, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/admin/audit", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    const query = parseAdminListQuery(c);
    if (!query) return c.json({ error: "invalid_request" }, 400);
    const filters = ["issuer = ?"];
    const values: Array<string | number> = [c.env.IDP_ISSUER];
    if (query.action) {
      filters.push("action = ?");
      values.push(query.action);
    }
    if (query.targetSubject) {
      filters.push("targetSubject = ?");
      values.push(query.targetSubject);
    }
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) return c.json({ error: "invalid_request" }, 400);
    if (cursor) {
      filters.push(
        "(createdAt < ? OR (createdAt = ? AND id < ?))",
      );
      values.push(cursor.timestamp, cursor.timestamp, cursor.id);
    }
    values.push(query.limit + 1);
    const result = await c.env.APP_DB.prepare(
      `SELECT id, actorSubject, action, targetSubject, detailsJson, createdAt
       FROM admin_audit
       WHERE ${filters.join(" AND ")}
       ORDER BY createdAt DESC, id DESC
       LIMIT ?`,
    ).bind(...values).all();
    const rows = result.results as Array<{
      id: string;
      actorSubject: string;
      action: string;
      targetSubject: string | null;
      detailsJson: string;
      createdAt: string;
    }>;
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return c.json({
      audit: page.map((row) => ({
        id: row.id,
        actorSubject: row.actorSubject,
        action: row.action,
        targetSubject: row.targetSubject,
        details: auditDetails(actorRoles, row.detailsJson),
        createdAt: row.createdAt,
      })),
      nextCursor: rows.length > query.limit && last
        ? encodeCursor(last.id, last.createdAt)
        : null,
    }, 200, { "Cache-Control": "no-store" });
  });

  app.get("/v1/admin/sessions", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    const query = parseAdminListQuery(c);
    if (!query) return c.json({ error: "invalid_request" }, 400);
    const filters = ["issuer = ?", "revokedAt IS NULL", "expiresAt > ?"];
    const values: Array<string | number> = [
      c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin,
      new Date().toISOString(),
    ];
    if (query.targetSubject) {
      filters.push("subject = ?");
      values.push(query.targetSubject);
    }
    if (!actorRoles.includes("tenant_admin")) {
      filters.push(
        `EXISTS (
          SELECT 1 FROM membership m
          WHERE m.issuer = ?
            AND m.subject = app_session.subject
            AND NOT EXISTS (
              SELECT 1 FROM json_each(m.rolesJson)
              WHERE value IN ('delegate_admin', 'tenant_admin')
            )
        )`,
      );
      values.push(c.env.IDP_ISSUER);
    }
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    if (query.cursor && !cursor) return c.json({ error: "invalid_request" }, 400);
    if (cursor) {
      filters.push(
        "(createdAt < ? OR (createdAt = ? AND id < ?))",
      );
      values.push(cursor.timestamp, cursor.timestamp, cursor.id);
    }
    values.push(query.limit + 1);
    const result = await c.env.APP_DB.prepare(
      `SELECT id, subject, idpSessionId, membershipVersion, startedAt,
         lastActivityAt, expiresAt, createdAt
       FROM app_session
       WHERE ${filters.join(" AND ")}
       ORDER BY createdAt DESC, id DESC
       LIMIT ?`,
    ).bind(...values).all();
    const rows = result.results as Array<Record<string, unknown>>;
    const page = rows.slice(0, query.limit) as Array<{
      id: string;
      createdAt: string;
    }>;
    const last = page.at(-1);
    return c.json({
      sessions: page,
      nextCursor: rows.length > query.limit && last
        ? encodeCursor(last.id, last.createdAt)
        : null,
    }, 200, { "Cache-Control": "no-store" });
  });

  app.delete("/v1/admin/sessions/:id", async (c) => {
    const identity = c.get("identity");
    const actorRoles = await requireDelegateAdmin(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity,
    );
    const id = c.req.param("id");
    const session = await c.env.APP_DB.prepare(
      "SELECT subject FROM app_session WHERE id = ? AND issuer = ?",
    ).bind(
      id,
      c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin,
    ).first<{ subject: string }>();
    if (!session) return c.json({ error: "session_not_found" }, 404);
    await requireIdentityTargetAllowed(c, actorRoles, session.subject);
    const result = await c.env.APP_DB.prepare(
      `UPDATE app_session
       SET revokedAt = ?
       WHERE id = ? AND issuer = ? AND revokedAt IS NULL`,
    ).bind(
      new Date().toISOString(),
      id,
      c.env.MEMBER_API_ORIGIN ?? new URL(c.req.url).origin,
    ).run();
    if (result.meta.changes !== 1) {
      return c.json({ error: "session_not_found" }, 404);
    }
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "session_revoked",
      session.subject,
      { sessionId: id },
    );
    return c.body(null, 204);
  });

  app.post("/v1/admin/applications/:id", async (c) => {
    const identity = c.get("identity");
    await requireDelegateAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const id = c.req.param("id");
    const parsed = adminApplicationSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const now = new Date().toISOString();
    const application = await c.env.APP_DB.prepare(
      `SELECT id, subject, status, reviewVersion
       FROM membership_application
       WHERE issuer = ? AND id = ?`,
    ).bind(c.env.IDP_ISSUER, id).first<{
      id: string;
      subject: string;
      status: "pending" | "approved" | "rejected";
      reviewVersion: number;
    }>();
    if (!application) return c.json({ error: "application_not_found" }, 404);
    if (application.status !== "pending") {
      return c.json({ error: "application_already_reviewed" }, 409);
    }
    if (parsed.data.status === "approved") {
      const existingMembership = await findMembershipBySubject(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        application.subject,
      );
      if (existingMembership?.status === "disabled") {
        return c.json({ error: "disabled_member_reactivation_required" }, 409);
      }
    }
    let transition: D1Result;
    try {
      const outboxId = crypto.randomUUID();
      [transition] = await c.env.APP_DB.batch([
        c.env.APP_DB.prepare(
          `UPDATE membership_application
           SET status = ?, updatedAt = ?, reviewVersion = reviewVersion + 1
           WHERE issuer = ? AND id = ? AND status = 'pending'
             AND reviewVersion = ?`,
        ).bind(
          parsed.data.status,
          now,
          c.env.IDP_ISSUER,
          id,
          application.reviewVersion,
        ),
        c.env.APP_DB.prepare(
          `INSERT INTO admin_audit (
             id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
           )
           SELECT ?, ?, ?, ?, ?, ?, ?
           FROM membership_application
           WHERE issuer = ? AND id = ?
             AND reviewVersion = ? AND updatedAt = ? AND changes() = 1`,
        ).bind(
          crypto.randomUUID(),
          c.env.IDP_ISSUER,
          identity.sub,
          `application_${parsed.data.status}`,
          application.subject,
          JSON.stringify({ applicationId: id }),
          now,
          c.env.IDP_ISSUER,
          id,
          application.reviewVersion + 1,
          now,
        ),
        applicationDecisionOutboxStatement(c.env.APP_DB, {
          id: outboxId,
          issuer: c.env.IDP_ISSUER,
          applicationId: id,
          status: parsed.data.status,
          updatedAt: now,
          reviewVersion: application.reviewVersion + 1,
          now: Date.now(),
        }),
      ]);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("disabled membership requires explicit reactivation")
      ) {
        return c.json({ error: "disabled_member_reactivation_required" }, 409);
      }
      throw error;
    }
    if (transition.meta.changes !== 1) {
      return c.json({ error: "application_already_reviewed" }, 409);
    }
    await flushEmailOutboxBestEffort(c.env, dependencies);
    return c.json({ id, status: parsed.data.status }, 200, {
      "Cache-Control": "no-store",
    });
  });

  app.patch("/v1/admin/applications/:id", async (c) => {
    const identity = c.get("identity");
    await requireDelegateAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const id = c.req.param("id");
    const parsed = adminApplicationUpdateSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const application = await c.env.APP_DB.prepare(
      `SELECT subject, payloadJson, status, reviewVersion
       FROM membership_application
       WHERE issuer = ? AND id = ?`,
    ).bind(c.env.IDP_ISSUER, id).first<{
      subject: string;
      payloadJson: string;
      status: "pending" | "approved" | "rejected";
      reviewVersion: number;
    }>();
    if (!application) return c.json({ error: "application_not_found" }, 404);
    // Applicant details are the record an approval admits, so corrections are
    // limited to applications that have not been reviewed.
    if (application.status !== "pending") {
      return c.json({ error: "application_already_reviewed" }, 409);
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(application.payloadJson) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid_request" }, 400);
    }
    const nextPayload = { ...payload, ...parsed.data };
    // reviewVersion is the shared review lock: an edit that raced a review
    // decision loses, and the administrator re-reads instead of overwriting.
    const updatedAt = new Date().toISOString();
    const result = await c.env.APP_DB.prepare(
      `UPDATE membership_application
       SET payloadJson = ?, updatedAt = ?, reviewVersion = reviewVersion + 1
       WHERE issuer = ? AND id = ? AND status = 'pending' AND reviewVersion = ?`,
    ).bind(
      JSON.stringify(nextPayload),
      updatedAt,
      c.env.IDP_ISSUER,
      id,
      application.reviewVersion,
    ).run();
    if (result.meta.changes !== 1) {
      return c.json({ error: "application_already_reviewed" }, 409);
    }
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "application_updated",
      application.subject,
      { applicationId: id, fields: Object.keys(parsed.data) },
    );
    return c.json({
      payload: nextPayload,
      updatedAt,
    }, 200, { "Cache-Control": "no-store" });
  });

  app.patch("/v1/admin/session-policy", async (c) => {
    const identity = c.get("identity");
    await requireTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, identity);
    const parsed = sessionPolicySchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const configured = configuredSessionPolicy(c.env);
    if (
      parsed.data.accessTokenSeconds !== configured.accessTokenSeconds ||
      parsed.data.refreshTokenSeconds !== configured.refreshTokenSeconds
    ) {
      return c.json({ error: "idp_policy_deployment_required" }, 409);
    }
    const now = new Date().toISOString();
    await c.env.APP_DB.prepare(
      `INSERT INTO session_policy (
         issuer, accessTokenSeconds, refreshTokenSeconds,
         browserIdleSeconds, browserMaxSeconds, updatedBy, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(issuer) DO UPDATE SET
         accessTokenSeconds = excluded.accessTokenSeconds,
         refreshTokenSeconds = excluded.refreshTokenSeconds,
         browserIdleSeconds = excluded.browserIdleSeconds,
         browserMaxSeconds = excluded.browserMaxSeconds,
         updatedBy = excluded.updatedBy,
         updatedAt = excluded.updatedAt`,
    ).bind(
      c.env.IDP_ISSUER,
      parsed.data.accessTokenSeconds,
      parsed.data.refreshTokenSeconds,
      parsed.data.browserIdleSeconds,
      parsed.data.browserMaxSeconds,
      identity.sub,
      now,
    ).run();
    await auditAction(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      identity.sub,
      "session_policy_updated",
      null,
      parsed.data,
    );
    return c.json({ ...parsed.data, updatedAt: now }, 200, {
      "Cache-Control": "no-store",
    });
  });
  registerCollectionRoutes(app);
  registerAudienceAndCommunicationRoutes(app, dependencies);
  registerPaymentRoutes(app, {
    requireDelegateAdmin,
    requireTenantAdmin,
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((error, c) => {
    if (
      error instanceof GroupMutationError &&
      c.req.path.startsWith("/scim/")
    ) {
      return scimError(c, 409, "mutability");
    }
    if (error instanceof AuthorizationError) {
      return c.json({ error: "forbidden" }, 403, { "Cache-Control": "no-store" });
    }
    if (error instanceof InternalIdentityConflictError) {
      return c.req.path.startsWith("/scim/")
        ? scimError(c, 409, "uniqueness")
        : c.json({ error: "identity_conflict" }, 409, {
          "Cache-Control": "no-store",
        });
    }
    if (error instanceof ContactRoutingError) {
      return c.json({ error: "service_unavailable" }, 503, {
        "Cache-Control": "no-store",
      });
    }
    logUnexpectedRequestError(error);
    return unexpectedRequestError(c, error);
  });

  return app;
}

function registerAudienceAndCommunicationRoutes(
  app: Parameters<typeof registerAudienceRoutes>[0],
  dependencies: AppDependencies,
): void {
  registerAudienceRoutes(app, {
    ...dependencies,
    verifyTurnstile: dependencies.verifyAudienceTurnstile,
    dispatchEmail: dependencies.dispatchPersonEmail,
    requireDelegateAdmin,
    requireTenantAdmin,
  });
  registerCommunicationRoutes(app, {
    dispatchEmail: dependencies.dispatchPersonEmail,
    requireDelegateAdmin,
    requireTenantAdmin,
  });
}

const worker = createApp();

function unexpectedRequestError(c: AppContext, error: Error) {
  return error instanceof RequestBodyTooLargeError
    ? c.json({ error: "invalid_request" }, 413, { "Cache-Control": "no-store" })
    : c.json({ error: "service_unavailable" }, 503, {
      "Cache-Control": "no-store",
    });
}

function logUnexpectedRequestError(error: Error) {
    if (error instanceof RequestBodyTooLargeError) return;
    console.error("member_api_failure", {
      outcome: "failure",
      route: "/v1/*",
      error_name: error.name,
      error_message: error.message,
    });
}

export default {
  fetch: worker.fetch,
  async scheduled(_controller: ScheduledController, env: AppBindings) {
    const now = new Date();
    await env.APP_DB.prepare(
      "DELETE FROM dpop_replay WHERE expiresAt <= ?",
    ).bind(now.toISOString()).run();
    await processCommunicationCampaignBatch(env);
    await flushEmailOutbox(env);
    await flushPersonEmailOutbox(env);
    await cleanupEmailOutbox(env.APP_DB, now);
    await cleanupPersonEmailOutbox(env.APP_DB, now);
  },
};

export async function requireTenantAdmin(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<void> {
  const roles = await readAdminRoles(database, issuer, identity);
  if (!roles.includes("tenant_admin")) {
    throw new AuthorizationError();
  }
}

export async function requireDelegateAdmin(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<string[]> {
  const roles = await readAdminRoles(database, issuer, identity);
  if (!roles.includes("tenant_admin") &&
      !roles.includes("delegate_admin")) {
    throw new AuthorizationError();
  }
  return roles;
}

export async function readAdminRoles(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<string[]> {
  const record = await findMembership(database, issuer, identity);
  if (!record || record.status !== "active") {
    throw new AuthorizationError();
  }
  return parseRoles(record.rolesJson);
}

async function auditAction(
  database: D1Database,
  issuer: string,
  actorSubject: string,
  action: string,
  targetSubject: string | null,
  details: unknown,
): Promise<void> {
  await database.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    issuer,
    actorSubject,
    action,
    targetSubject,
    JSON.stringify(details),
    new Date().toISOString(),
  ).run();
}

function parseOrigins(value: string, allowLoopbackHttp: boolean): string[] {
  const origins = value.split(",").map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) throw new Error("ALLOWED_ORIGINS must not be empty");
  return origins.map((origin) => {
    const url = new URL(origin);
    const isAllowedHttp =
      allowLoopbackHttp &&
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !isAllowedHttp) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error("ALLOWED_ORIGINS entries must be origins");
    }
    return url.origin;
  });
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

interface ScimMembershipRow {
  id: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  status: "pending" | "active" | "expired" | "disabled";
  rolesJson: string;
  identityKind: "human" | "shared";
  version: number;
  externalId: string | null;
  updatedAt: string;
}

const SCIM_USER_SCHEMA =
  "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA =
  "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_SCHEMAS = [
  {
    id: SCIM_USER_SCHEMA,
    name: "User",
    attributes: [
      { name: "userName", type: "string", mutability: "readWrite" },
      { name: "externalId", type: "string", mutability: "readWrite" },
      { name: "displayName", type: "string", mutability: "readWrite" },
      { name: "active", type: "boolean", mutability: "readWrite" },
    ],
  },
  {
    id: SCIM_GROUP_SCHEMA,
    name: "Group",
    attributes: [
      {
        name: "members",
        type: "complex",
        multiValued: true,
        mutability: "readWrite",
        subAttributes: [{ name: "value", type: "string" }],
      },
    ],
  },
];

function scimListResponse<T>(resources: T[]) {
  return {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
    totalResults: resources.length,
    Resources: resources,
    startIndex: 1,
    itemsPerPage: resources.length,
  };
}

function scimError(
  c: AppContext,
  status: number,
  scimType: string,
  detail = scimType,
) {
  return c.json({
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    scimType,
    detail,
    status: String(status),
  }, status as 400, { "Content-Type": "application/scim+json" });
}

async function parseScimJson<T>(
  c: AppContext,
  schema: z.ZodType<T>,
): Promise<T | null> {
  if (
    c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json" &&
    c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/scim+json"
  ) {
    return null;
  }
  let text: string;
  try {
    text = await readBoundedRequestText(c.req.raw, 16_384);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    return null;
  }
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseScimEqualityFilter(
  value: string | undefined,
): { field: "userName" | "externalId"; value: string } | null {
  if (!value) return null;
  const match = /^(userName|externalId)\s+eq\s+"([^"]+)"$/.exec(value);
  if (!match) return null;
  return {
    field: match[1] as "userName" | "externalId",
    value: match[2]!,
  };
}

function scimDisplayName(
  value: z.infer<typeof scimUserSchema>,
): string {
  return (value.displayName ??
    value.name?.formatted ??
    [value.name?.givenName, value.name?.familyName]
      .filter(Boolean)
      .join(" ")) ||
    value.userName;
}

function scimUserResource(row: ScimMembershipRow) {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.id,
    externalId: row.externalId,
    userName: row.email,
    displayName: row.displayName,
    active: row.status === "active",
    roles: JSON.parse(row.rolesJson) as string[],
    meta: {
      resourceType: "User",
      lastModified: row.updatedAt,
      version: `W/"${row.version}"`,
    },
  };
}

async function findScimMembership(
  database: D1Database,
  issuer: string,
  subject: string,
): Promise<ScimMembershipRow | null> {
  return database.prepare(
    `SELECT id, subject, identityEmail AS email,
       identityDisplayName AS displayName, status, rolesJson, identityKind, version,
       externalId, updatedAt
     FROM membership
     WHERE issuer = ? AND subject = ? AND scimManaged = 1`,
  ).bind(issuer, subject).first<ScimMembershipRow>();
}

async function findScimMembershipById(
  database: D1Database,
  issuer: string,
  id: string,
): Promise<ScimMembershipRow | null> {
  return database.prepare(
    `SELECT id, subject, identityEmail AS email,
       identityDisplayName AS displayName, status, rolesJson, identityKind, version,
       externalId, updatedAt
     FROM membership
     WHERE issuer = ? AND id = ? AND scimManaged = 1`,
  ).bind(issuer, id).first<ScimMembershipRow>();
}

async function updateScimUser(
  c: AppContext,
  payload: z.infer<typeof scimUserSchema>,
  id: string,
  dependencies: AppDependencies,
) {
  const current = await findScimMembershipById(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    id,
  );
  if (!current) return scimError(c, 404, "notFound", "404");
  if (
    !payload.active &&
    await removesLastTenantAdmin(c.env.APP_DB, c.env.IDP_ISSUER, current)
  ) {
    return scimError(c, 409, "mutability");
  }
  if (
    !payload.active &&
    await removesLastTenantContact(c.env.APP_DB, c.env.IDP_ISSUER, current)
  ) {
    return scimError(c, 409, "mutability");
  }
  const identity = await callIdentityInternal({
    issuer: c.env.IDP_ISSUER,
    secret: c.env.INTERNAL_IDENTITY_SECRET,
    fetcher: c.env.IDP_FETCHER,
    method: "PATCH",
    path: `/internal/v1/identities/${encodeURIComponent(current.subject)}`,
    body: {
      email: payload.userName,
      name: scimDisplayName(payload),
      externalId: payload.externalId ?? null,
      active: payload.active,
    },
  });
  const now = new Date().toISOString();
  await c.env.APP_DB.prepare(
    `UPDATE membership
     SET identityEmail = ?, identityDisplayName = ?, status = ?, externalId = ?,
       scimManaged = 1, updatedAt = ?
     WHERE issuer = ? AND id = ?`,
  ).bind(
    identity.email,
    identity.name,
    identity.active ? "active" : "disabled",
    identity.externalId,
    now,
    c.env.IDP_ISSUER,
    id,
  ).run();
  await resolveIdentityPerson(c, dependencies, {
    sub: identity.id,
    email: identity.email,
    name: identity.name,
  });
  const row = await findScimMembershipById(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    id,
  );
  await auditAction(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    "scim",
    "scim_user_updated",
    current.subject,
    { externalId: identity.externalId, active: identity.active },
  );
  return row
    ? c.json(scimUserResource(row))
    : scimError(c, 404, "notFound", "404");
}

async function scimGroups(c: AppContext) {
  const roles = [
    "member",
    "delegate_admin",
    "tenant_admin",
    "delegate_contact",
    "tenant_contact",
  ] as const;
  return Promise.all(roles.map(async (role) => {
    const rows = await c.env.APP_DB.prepare(
      `SELECT id, identityDisplayName AS displayName
       FROM membership
       WHERE issuer = ?
         AND status = 'active'
         AND EXISTS (
           SELECT 1 FROM json_each(rolesJson) WHERE value = ?
         )
       ORDER BY identityDisplayName, id`,
    ).bind(c.env.IDP_ISSUER, role).all<{
      id: string;
      displayName: string | null;
    }>();
    return {
      schemas: [SCIM_GROUP_SCHEMA],
      id: role,
      externalId: role,
      displayName: role,
      members: rows.results.map((row) => ({
        value: row.id,
        display: row.displayName,
      })),
      meta: { resourceType: "Group" },
    };
  }));
}

function scimGroupMemberIds(value: unknown): string[] | null {
  const members = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? (value as { members?: unknown }).members
      : undefined;
  if (!Array.isArray(members)) return null;
  const result = members.map((member) => {
    if (
      member &&
      typeof member === "object" &&
      typeof (member as { value?: unknown }).value === "string"
    ) {
      return (member as { value: string }).value;
    }
    return null;
  });
  return result.every((id): id is string => id !== null)
    ? result
    : null;
}

async function updateScimGroupMembers(
  c: AppContext,
  role: string,
  memberIds: string[],
  operation: "add" | "replace" | "remove",
): Promise<void> {
  if (role === "member" && operation === "remove") {
    throw new GroupMutationError();
  }
  const all = await c.env.APP_DB.prepare(
    `SELECT id, subject, status, rolesJson
     FROM membership
     WHERE issuer = ?`,
  ).bind(c.env.IDP_ISSUER).all<{
    id: string;
    subject: string;
    status: string;
    rolesJson: string;
  }>();
  const byId = new Map(all.results.map((row) => [row.id, row]));
  const requested = new Set(memberIds);
  if (memberIds.some((id) => !byId.has(id))) throw new GroupMutationError();
  const updates: D1PreparedStatement[] = [];
  for (const member of all.results) {
    const roles = parseRoles(member.rolesJson);
    const hasRole = roles.includes(role);
    const shouldHaveRole = operation === "replace"
      ? requested.has(member.id)
      : operation === "add"
        ? hasRole || requested.has(member.id)
        : hasRole && !requested.has(member.id);
    if (shouldHaveRole === hasRole) continue;
    const nextRoles = shouldHaveRole
      ? [...new Set([...roles, role])]
      : roles.filter((value) => value !== role);
    if (!nextRoles.includes("member")) throw new GroupMutationError();
    updates.push(c.env.APP_DB.prepare(
      `UPDATE membership
       SET rolesJson = ?, updatedAt = ?
       WHERE issuer = ? AND id = ?`,
    ).bind(
      JSON.stringify(nextRoles),
      new Date().toISOString(),
      c.env.IDP_ISSUER,
      member.id,
    ));
  }
  if (updates.length === 0) return;
  try {
    await c.env.APP_DB.batch(updates);
  } catch (error) {
    if (error instanceof Error && error.message.includes("last active")) {
      throw new GroupMutationError();
    }
    throw error;
  }
  await auditAction(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    "scim",
    "scim_group_updated",
    null,
    { role, operation, memberIds },
  );
}

class GroupMutationError extends Error {}

function parseAdminListQuery(context: {
  req: { query(name: string): string | undefined };
}): z.infer<typeof adminListSchema> | null {
  const parsed = adminListSchema.safeParse({
    limit: context.req.query("limit"),
    cursor: context.req.query("cursor"),
    q: context.req.query("q"),
    status: context.req.query("status"),
    role: context.req.query("role"),
    action: context.req.query("action"),
    targetSubject: context.req.query("targetSubject"),
    country: context.req.query("country"),
    state: context.req.query("state"),
  });
  return parsed.success ? parsed.data : null;
}

function parseMemberDirectoryListQuery(context: {
  req: { query(name: string): string | undefined };
}): z.infer<typeof memberDirectoryListSchema> | null {
  const parsed = memberDirectoryListSchema.safeParse({
    limit: context.req.query("limit"),
    cursor: context.req.query("cursor"),
    q: context.req.query("q"),
    country: context.req.query("country"),
    state: context.req.query("state"),
    primaryAffiliation: context.req.query("primaryAffiliation"),
  });
  return parsed.success ? parsed.data : null;
}

function memberSearchPredicate(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return "0";
  if ([...trimmed].length < 3) {
    return `(COALESCE(p.preferredName, m.identityDisplayName) LIKE ? ESCAPE '\\'
      OR m.identityEmail LIKE ? ESCAPE '\\'
      OR p.employer LIKE ? ESCAPE '\\'
      OR p.jobTitle LIKE ? ESCAPE '\\')`;
  }
  return `EXISTS (
    SELECT 1 FROM member_search
    WHERE member_search.searchId = m.id
      AND member_search MATCH ?
  )`;
}

async function countMembers(
  database: D1Database,
  where: string,
  values: Array<string | number>,
): Promise<number> {
  const result = await database.prepare(
    `SELECT COUNT(*) AS count FROM membership m
     LEFT JOIN member_profile p
       ON p.issuer = m.issuer AND p.subject = m.subject
     WHERE ${where}`,
  ).bind(...values).first<{ count: number }>();
  return result?.count ?? 0;
}

function ftsPhrase(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function encodeCursor(id: string, timestamp: string): string {
  return btoa(`${timestamp}\n${id}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeCursor(
  value: string,
): { id: string; timestamp: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
    const decoded = atob(padded);
    const separator = decoded.indexOf("\n");
    if (separator <= 0) return null;
    const timestamp = decoded.slice(0, separator);
    const id = decoded.slice(separator + 1);
    if (!id || Number.isNaN(Date.parse(timestamp))) return null;
    return { id, timestamp };
  } catch {
    return null;
  }
}

async function parseApplicationBody(
  request: Request,
): Promise<z.infer<typeof applicationSchema> | null> {
  const body = await parseJsonBody(request, MAX_APPLICATION_BODY);
  if (body === null) return null;
  const parsed = applicationSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

async function resolveApplicationNewsletterTarget(
  database: D1Database,
  issuer: string,
  tenantId: string,
  listCollection: string,
  requestedListId: string | undefined,
): Promise<{ listId: string; listCollection: string } | null> {
  if (requestedListId) {
    const found = await database.prepare(
      `SELECT id
       FROM norm_entity
       WHERE issuer = ? AND tenantId = ? AND collection = ?
         AND id = ? AND status = 'published'`,
    ).bind(
      issuer,
      tenantId,
      listCollection,
      requestedListId,
    ).first<{ id: string }>();
    return found
      ? { listId: found.id, listCollection }
      : null;
  }
  const candidates = await database.prepare(
    `SELECT id
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ?
       AND status = 'published'
     ORDER BY id
     LIMIT 2`,
  ).bind(issuer, tenantId, listCollection).all<{ id: string }>();
  return candidates.results.length === 1
    ? { listId: candidates.results[0]!.id, listCollection }
    : null;
}

class ApplicationNewsletterInputError extends Error {}
class ApplicationJobsEmailInputError extends Error {}

interface ApplicationCommunicationTargets {
  newsletter: { listCollection: string; listId: string } | null;
  jobsEmail: { listCollection: string; listId: string } | null;
}

async function persistMembershipApplication(
  c: AppContext,
  dependencies: AppDependencies,
  identity: VerifiedIdentity,
  application: z.infer<typeof applicationSchema>,
): Promise<string | null> {
  const targets = await resolveApplicationCommunicationTargets(c, application);
  const id = await saveApplication(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    identity,
    application,
  );
  if (id) await processApplicationCommunicationIntents(c, dependencies, targets);
  return id;
}

async function resolveApplicationCommunicationTargets(
  c: AppContext,
  application: z.infer<typeof applicationSchema>,
): Promise<ApplicationCommunicationTargets> {
  const newsletter = application.newsletterRequested === true
    ? await resolveApplicationNewsletterTarget(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredAudienceTenantId(c.env),
        application.newsletterListCollection ?? "newsletters",
        application.newsletterListId,
      )
    : null;
  if (application.newsletterRequested === true && !newsletter) {
    throw new ApplicationNewsletterInputError();
  }
  const jobsEmail = application.jobsEmailRequested === true
    ? await resolveApplicationJobsTarget(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredAudienceTenantId(c.env),
        application.jobsEmailListCollection,
        application.jobsEmailListId,
      )
    : null;
  if (application.jobsEmailRequested === true && !jobsEmail) {
    throw new ApplicationJobsEmailInputError();
  }
  return { newsletter, jobsEmail };
}

async function processApplicationCommunicationIntents(
  c: AppContext,
  dependencies: AppDependencies,
  targets: ApplicationCommunicationTargets,
): Promise<void> {
  if (targets.newsletter) {
    await processApplicationNewsletterIntent(
      c,
      dependencies,
      targets.newsletter,
    );
  }
  if (targets.jobsEmail) {
    await requestCommunicationConfirmationForList(
      c,
      { dispatchEmail: dependencies.dispatchPersonEmail },
      targets.jobsEmail,
      { attributes: { intent: "membership_application" } },
      { respectSuppression: true },
    );
  }
}

async function processApplicationNewsletterIntent(
  c: AppContext,
  dependencies: AppDependencies,
  target: { listCollection: string; listId: string },
): Promise<void> {
  await requestAuthenticatedNewsletterConfirmation(
    c,
    { dispatchEmail: dependencies.dispatchPersonEmail },
    {
      ...target,
      source: "membership_application",
      attributes: { intent: "membership_application" },
      respectSuppression: true,
    },
  );
}

async function resolveApplicationJobsTarget(
  database: D1Database,
  issuer: string,
  tenantId: string,
  requestedCollection: string | undefined,
  requestedListId: string | undefined,
): Promise<{ listCollection: string; listId: string } | null> {
  const collectionFilter = requestedCollection ? "AND collection = ?" : "";
  const idFilter = requestedListId ? "AND id = ?" : "";
  const values = [issuer, tenantId];
  if (requestedCollection) values.push(requestedCollection);
  if (requestedListId) values.push(requestedListId);
  const candidates = await database.prepare(
    `SELECT collection AS listCollection, id AS listId
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND status = 'published'
       ${collectionFilter} ${idFilter}
       AND json_extract(dataJson, '$.communication.relationType')
         = 'jobs_email_subscriber'
     ORDER BY collection, id
     LIMIT 2`,
  ).bind(...values).all<{ listCollection: string; listId: string }>();
  return candidates.results.length === 1 ? candidates.results[0]! : null;
}

function applicationPersistenceError(
  c: AppContext,
  error: unknown,
): Response {
  if (error instanceof ApplicationNewsletterInputError) {
    return c.json({ error: "newsletter_list_required" }, 400, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof ApplicationJobsEmailInputError) {
    return c.json({ error: "jobs_email_list_required" }, 400, {
      "Cache-Control": "no-store",
    });
  }
  return c.json({ error: "service_unavailable" }, 503, {
    "Cache-Control": "no-store",
  });
}

async function flushEmailOutbox(
  env: AppBindings,
  dependencies: AppDependencies = {},
  onlyId?: string,
): Promise<void> {
  const now = Date.now();
  const rows = await readOutboxBatch(env.APP_DB, env.IDP_ISSUER, now, onlyId);
  for (const row of rows) {
    if (!await claimOutbox(env.APP_DB, row, now)) continue;
    try {
      const message = await buildDispatchMessage(
        env.APP_DB,
        env.IDP_CLIENT_ID ?? "",
        row,
      );
      if (message.kind === "contact" && dependencies.dispatchContact) {
        await dependencies.dispatchContact(env, {
          tenantName: env.TENANT_NAME ?? "",
          ...message.payload,
        });
        await markOutboxHandedOff(env.APP_DB, row, now);
      } else {
        const receipt = await (dependencies.dispatchEmail ?? dispatchEmail)(env, message);
        if (receipt?.pending) {
          await markOutboxDeferred(env.APP_DB, row, now);
          continue;
        }
        if (receipt?.failed) {
          await markOutboxTerminalFailure(env.APP_DB, row, now);
          continue;
        }
        await markOutboxHandedOff(env.APP_DB, row, now);
      }
    } catch (error) {
      if (error instanceof ObsoleteEmailOutboxEvent) {
        await markOutboxHandedOff(env.APP_DB, row, now);
        continue;
      }
      await markOutboxFailed(
        env.APP_DB,
        row,
        now,
        error instanceof Error ? error.name : "unknown",
      );
      console.error("member_email_outbox_dispatch_failed", {
        outcome: "failure",
        event: row.kind,
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

async function flushEmailOutboxBestEffort(
  env: AppBindings,
  dependencies: AppDependencies = {},
  onlyId?: string,
): Promise<void> {
  try {
    await flushEmailOutbox(env, dependencies, onlyId);
  } catch (error) {
    console.error("member_email_outbox_flush_failed", {
      outcome: "failure",
      reason: error instanceof Error ? error.name : "unknown",
    });
  }
}

async function dispatchEmail(
  env: AppBindings,
  message: EmailDispatchMessage,
): Promise<EmailDispatchReceipt> {
  return callIdentityInternal<EmailDispatchReceipt>({
    issuer: env.IDP_ISSUER,
    secret: env.INTERNAL_IDENTITY_SECRET,
    fetcher: env.IDP_FETCHER,
    method: "POST",
    path: "/internal/v1/email",
    body: { ...message },
  });
}

function expectedContactHostnames(env: AppBindings): Set<string> {
  return new Set(
    parseOrigins(
      env.ALLOWED_ORIGINS,
      env.ENVIRONMENT === "development",
    ).map((origin) => new URL(origin).hostname),
  );
}

function isPublicAudiencePath(method: string, path: string): boolean {
  return method === "POST" && (
    path === "/v1/newsletter/subscriptions" ||
    path === "/v1/newsletter/subscriptions/unsubscribe" ||
    path === "/v1/engagement/actions/confirm" ||
    path === "/v1/engagement/actions/preview" ||
    /^\/v1\/events\/[^/]+\/registrations$/u.test(path)
  );
}

function requiredAudienceTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new Error("Tenant identifier is unavailable");
  return tenantId;
}

async function resolveIdentityPerson(
  c: AppContext,
  dependencies: AppDependencies,
  identity: VerifiedIdentity,
) {
  return (dependencies.resolvePersonForIdentity ?? ensurePersonForIdentity)(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredAudienceTenantId(c.env),
    identity,
  );
}

async function parseJsonBody(
  request: Request,
  maxBytes = MAX_APPLICATION_BODY,
): Promise<unknown | null> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return null;

  let text: string;
  try {
    text = await readBoundedRequestText(request, maxBytes);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function enforceApplicationRateLimit(
  binding: RateLimit | undefined,
  request: Request,
): Promise<void> {
  if (!binding) throw new ApplicationRateLimitUnavailable();

  const ip = request.headers.get("cf-connecting-ip")?.trim();
  const keySource = ip && ip.length <= 128 ? ip : "unknown-ip";
  const digest = await sha256Base64Url(keySource);

  let result: RateLimitOutcome;
  try {
    result = await binding.limit({ key: `member-application:${digest}` });
  } catch {
    throw new ApplicationRateLimitUnavailable();
  }
  if (!result?.success) throw new ApplicationRateLimitRejected();
}

async function enforceContactRateLimit(
  binding: RateLimit | undefined,
  request: Request,
): Promise<void> {
  if (!binding) throw new ApplicationRateLimitUnavailable();
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  const keySource = ip && ip.length <= 128 ? ip : "unknown-ip";
  const digest = await sha256Base64Url(keySource);
  let result: RateLimitOutcome;
  try {
    result = await binding.limit({ key: `contact:${digest}` });
  } catch {
    throw new ApplicationRateLimitUnavailable();
  }
  if (!result?.success) throw new ApplicationRateLimitRejected();
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function configuredSessionPolicy(env: AppBindings) {
  const policy = {
    accessTokenSeconds: Number(env.SESSION_ACCESS_SECONDS),
    refreshTokenSeconds: Number(env.SESSION_REFRESH_SECONDS),
    browserIdleSeconds: Number(env.SESSION_IDLE_SECONDS),
    browserMaxSeconds: Number(env.SESSION_MAX_SECONDS),
  };
  const boundsValid =
    Number.isInteger(policy.accessTokenSeconds) &&
    policy.accessTokenSeconds >= 60 &&
    policy.accessTokenSeconds <= 86_400 &&
    Number.isInteger(policy.refreshTokenSeconds) &&
    policy.refreshTokenSeconds >= 300 &&
    policy.refreshTokenSeconds <= 31_536_000 &&
    Number.isInteger(policy.browserIdleSeconds) &&
    policy.browserIdleSeconds >= 60 &&
    policy.browserIdleSeconds <= 31_536_000 &&
    Number.isInteger(policy.browserMaxSeconds) &&
    policy.browserMaxSeconds >= 300 &&
    policy.browserMaxSeconds <= 31_536_000;
  if (
    !boundsValid ||
    policy.browserIdleSeconds > policy.browserMaxSeconds ||
    policy.accessTokenSeconds > policy.browserIdleSeconds ||
    policy.browserMaxSeconds > policy.refreshTokenSeconds
  ) {
    throw new Error("Configured member API session policy is invalid");
  }
  return policy;
}

async function readSessionPolicy(env: AppBindings) {
  const configured = configuredSessionPolicy(env);
  const row = await env.APP_DB.prepare(
    `SELECT browserIdleSeconds, browserMaxSeconds
     FROM session_policy
     WHERE issuer = ?`,
  ).bind(env.IDP_ISSUER).first<{
    browserIdleSeconds: number;
    browserMaxSeconds: number;
  }>();
  return {
    ...configured,
    browserIdleSeconds: row?.browserIdleSeconds ?? configured.browserIdleSeconds,
    browserMaxSeconds: row?.browserMaxSeconds ?? configured.browserMaxSeconds,
  };
}

async function applicationSessionPolicy(env: AppBindings) {
  const policy = await readSessionPolicy(env);
  return {
    browserIdleSeconds: policy.browserIdleSeconds,
    browserMaxSeconds: policy.browserMaxSeconds,
  };
}

async function isIdentityActive(
  c: AppContext,
  subject: string,
  sessionId?: string,
): Promise<boolean> {
  const path = `/internal/v1/identities/${encodeURIComponent(subject)}/status${
    sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""
  }`;
  const identity = await callIdentityInternal<{ active: boolean }>({
    issuer: c.env.IDP_ISSUER,
    secret: c.env.INTERNAL_IDENTITY_SECRET,
    fetcher: c.env.IDP_FETCHER,
    method: "GET",
    path,
  });
  return identity.active;
}

// Returns false when the actor may only create a new identity for `email`.
async function requireIdentityTargetAllowed(
  c: AppContext,
  actorRoles: string[],
  subject?: string,
  email?: string,
): Promise<boolean> {
  if (actorRoles.includes("tenant_admin")) return true;
  if (!subject && !email) return true;
  const target = await c.env.APP_DB.prepare(
    `SELECT rolesJson
     FROM membership
     WHERE issuer = ? AND (${subject ? "subject = ?" : "identityEmail = ?"})`,
  ).bind(
    c.env.IDP_ISSUER,
    subject ?? normalizeEmail(email!),
  ).first<{ rolesJson: string }>();
  if (!target) {
    // Delegates may only manage identities that already have a membership.
    if (subject) throw new AuthorizationError();
    return false;
  }
  requireTargetRolesAllowed(actorRoles, target.rolesJson);
  return true;
}

function requireTargetRolesAllowed(
  actorRoles: string[],
  targetRolesJson: string,
): void {
  if (actorRoles.includes("tenant_admin")) return;
  const targetRoles = parseRoles(targetRolesJson);
  if (
    targetRoles.includes("tenant_admin") ||
    targetRoles.includes("delegate_admin")
  ) {
    throw new AuthorizationError();
  }
}

function identityResponse(
  actorRoles: string[],
  identity: InternalIdentity,
): InternalIdentity | Omit<InternalIdentity, "externalId"> {
  if (actorRoles.includes("tenant_admin")) return identity;
  const { id, email, name, active } = identity;
  return { id, email, name, active };
}

function auditDetails(actorRoles: string[], detailsJson: string): unknown {
  const details = JSON.parse(detailsJson) as unknown;
  if (
    actorRoles.includes("tenant_admin") ||
    !details ||
    typeof details !== "object" ||
    Array.isArray(details)
  ) {
    return details;
  }
  return Object.fromEntries(
    Object.entries(details).filter(([key]) => key !== "externalId"),
  );
}

async function removesLastTenantAdmin(
  database: D1Database,
  issuer: string,
  target: {
    status: string;
    rolesJson: string;
    identityKind?: "human" | "shared";
  },
): Promise<boolean> {
  return target.status === "active" &&
    (target.identityKind ?? "human") === "human" &&
    parseRoles(target.rolesJson).includes("tenant_admin") &&
    await isLastActiveTenantAdmin(database, issuer);
}

async function removesLastTenantContact(
  database: D1Database,
  issuer: string,
  target: { status: string; rolesJson: string },
): Promise<boolean> {
  return target.status === "active" &&
    parseRoles(target.rolesJson).includes("tenant_contact") &&
    await isLastActiveTenantContact(database, issuer);
}

// Identity creation is an upsert, so check the membership it may disable
// before the IdP changes anything.
async function upsertDisablesLastTenantAdmin(
  database: D1Database,
  issuer: string,
  email: string,
  externalId: string | undefined,
): Promise<boolean> {
  const result = await database.prepare(
    `SELECT status, rolesJson, identityKind
     FROM membership
     WHERE issuer = ? AND (identityEmail = ? OR externalId = ?)`,
  ).bind(issuer, normalizeEmail(email), externalId ?? null).all<{
    status: string;
    rolesJson: string;
    identityKind: "human" | "shared";
  }>();
  for (const target of result.results) {
    if (await removesLastTenantAdmin(database, issuer, target)) return true;
  }
  return false;
}

async function upsertDisablesLastTenantContact(
  database: D1Database,
  issuer: string,
  email: string,
  externalId: string | undefined,
): Promise<boolean> {
  const result = await database.prepare(
    `SELECT status, rolesJson
     FROM membership
     WHERE issuer = ? AND (identityEmail = ? OR externalId = ?)`,
  ).bind(issuer, normalizeEmail(email), externalId ?? null).all<{
    status: string;
    rolesJson: string;
  }>();
  for (const target of result.results) {
    if (await removesLastTenantContact(database, issuer, target)) return true;
  }
  return false;
}

interface AdminMemberRow {
  id: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  status: "pending" | "active" | "expired" | "disabled";
  rolesJson: string;
  identityKind: "human" | "shared";
  version: number;
  updatedAt: string;
  country: string | null;
  state: string | null;
  employer: string | null;
  primaryAffiliation: string | null;
  deletionRequestedAt: string | null;
}

const ADMIN_MEMBER_SELECT = `SELECT m.id, m.subject,
  m.identityEmail AS email, m.identityDisplayName AS displayName,
  m.status, m.rolesJson, m.identityKind, m.version, m.updatedAt,
  p.country, p.state, p.employer, p.primaryAffiliation, p.deletionRequestedAt
  FROM membership m
  LEFT JOIN member_profile p
    ON p.issuer = m.issuer AND p.subject = m.subject`;

interface MemberDirectoryRow {
  id: string;
  subject: string;
  displayName: string | null;
  country: string | null;
  state: string | null;
  employer: string | null;
  primaryAffiliation: string | null;
  affiliationsJson: string | null;
  updatedAt: string;
}

const MEMBER_DIRECTORY_SELECT = `SELECT m.id, m.subject,
  COALESCE(p.preferredName, m.identityDisplayName) AS displayName,
  p.country, p.state, p.employer, p.primaryAffiliation, p.affiliationsJson,
  m.updatedAt
  FROM membership m
  LEFT JOIN member_profile p
    ON p.issuer = m.issuer AND p.subject = m.subject`;

async function readAccountCommunicationFlags(
  database: D1Database,
  issuer: string,
  identity: VerifiedIdentity,
): Promise<{ newsletter: boolean; jobsEmail: boolean }> {
  const [newsletter, jobsEmail] = await Promise.all([
    hasActiveNewsletterSubscription(database, issuer, identity),
    hasActiveCommunicationSubscription(
      database,
      issuer,
      identity,
      "jobs_email_subscriber",
    ),
  ]);
  return { newsletter, jobsEmail };
}

// The account profile as returned to its own member. A missing profile row is
// reported as an empty profile, never as a null object.
function toAccountProfile(
  profile: MemberProfileRecord | null,
  communication: { newsletter: boolean; jobsEmail: boolean },
) {
  return {
    preferredName: profile?.preferredName ?? null,
    country: profile?.country ?? null,
    employer: profile?.employer ?? null,
    primaryAffiliation: profile?.primaryAffiliation ?? null,
    state: profile?.state ?? null,
    affiliations: profile ? JSON.parse(profile.affiliationsJson) as string[] : [],
    jobBoardEmail: communication.jobsEmail,
    newsletter: communication.newsletter,
    directoryListing: profile?.directoryListing === 1,
    jobTitle: profile?.jobTitle ?? null,
    city: profile?.city ?? null,
    bio: profile?.bio ?? null,
    globalPrivacyControl: profile?.globalPrivacyControl === 1,
    doNotSellOrShare: profile?.doNotSellOrShare === 1,
    marketingConsent: profile?.marketingConsent === 1,
    deletionRequestedAt: profile?.deletionRequestedAt ?? null,
  };
}

function toMemberDirectory(row: MemberDirectoryRow) {
  let affiliations: string[] = [];
  if (row.affiliationsJson) {
    try {
      const parsed = JSON.parse(row.affiliationsJson) as unknown;
      if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) {
        affiliations = parsed;
      }
    } catch {
      affiliations = [];
    }
  }
  return {
    subject: row.subject,
    displayName: row.displayName,
    country: row.country,
    state: row.state,
    employer: row.employer,
    primaryAffiliation: row.primaryAffiliation,
    affiliations,
    updatedAt: row.updatedAt,
  };
}

function toAdminMember(row: AdminMemberRow) {
  const { rolesJson, ...member } = row;
  return { ...member, roles: parseRoles(rolesJson) };
}

async function findAdminMember(
  database: D1Database,
  issuer: string,
  subject: string,
): Promise<AdminMemberRow | null> {
  return database.prepare(
    `${ADMIN_MEMBER_SELECT} WHERE m.issuer = ? AND m.subject = ?`,
  ).bind(issuer, subject).first<AdminMemberRow>();
}

async function findMembershipBySubject(
  database: D1Database,
  issuer: string,
  subject: string,
) {
  return database.prepare(
    `SELECT id, subject, identityEmail AS email,
       identityDisplayName AS displayName, status, rolesJson, identityKind, version
     FROM membership
     WHERE issuer = ? AND subject = ?`,
  ).bind(issuer, subject).first<{
    id: string;
    subject: string;
    email: string | null;
    displayName: string | null;
    status: "pending" | "active" | "expired" | "disabled";
    rolesJson: string;
    identityKind: "human" | "shared";
  }>();
}

function parseRoles(value: string): string[] {
  return parseMembershipRoles(value);
}

async function isLastActiveTenantAdmin(
  database: D1Database,
  issuer: string,
): Promise<boolean> {
  const result = await database.prepare(
    `SELECT rolesJson, status, identityKind FROM membership WHERE issuer = ?`,
  ).bind(issuer).all<{
    rolesJson: string;
    status: string;
    identityKind: "human" | "shared";
  }>();
  const activeTenantAdmins = result.results.filter(
    (row) => row.status === "active" &&
      row.identityKind === "human" &&
      parseRoles(row.rolesJson).includes("tenant_admin"),
  );
  return activeTenantAdmins.length <= 1;
}

async function isLastActiveTenantContact(
  database: D1Database,
  issuer: string,
): Promise<boolean> {
  const result = await database.prepare(
    `SELECT rolesJson, status FROM membership WHERE issuer = ?`,
  ).bind(issuer).all<{
    rolesJson: string;
    status: string;
  }>();
  const activeTenantContacts = result.results.filter(
    (row) => row.status === "active" &&
      parseRoles(row.rolesJson).includes("tenant_contact"),
  );
  return activeTenantContacts.length <= 1;
}

async function enforceApiRateLimit(
  binding: RateLimit | undefined,
  request: Request,
  subject: string | undefined,
): Promise<void> {
  if (!binding) throw new ApplicationRateLimitUnavailable();
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  const keySource = subject
    ? `subject:${subject}`
    : ip && ip.length <= 128
      ? `ip:${ip}`
      : "ip:unknown";
  const digest = await sha256Base64Url(keySource);
  let result: RateLimitOutcome;
  try {
    result = await binding.limit({ key: `member-api:${digest}` });
  } catch {
    throw new ApplicationRateLimitUnavailable();
  }
  if (!result?.success) throw new ApplicationRateLimitRejected();
}

function rateLimitResponse(error: unknown): Response {
  if (error instanceof ApplicationRateLimitRejected) {
    return Response.json(
      { error: "rate_limited" },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": "60",
        },
      },
    );
  }
  return Response.json(
    { error: "service_unavailable" },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

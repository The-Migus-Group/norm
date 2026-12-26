import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  TurnstileRejected,
  TurnstileUnavailable,
  verifyAudienceTurnstile,
} from "./contact.js";
import {
  callIdentityInternal,
} from "./internal-identity.js";
import {
  addPersonIdentifier,
  confirmPersonAction,
  createActionToken,
  createOrUpdateRelationship,
  createPerson,
  ensurePersonForContact,
  ensurePersonForIdentity,
  EntityNotFoundError,
  findPersonByEmail,
  hasLiveCommunicationPreferenceAction,
  listPeople,
  mergePeople,
  PersonActionInvalidError,
  PersonMergeConflictError,
  PersonNotFoundError,
  previewPersonAction,
  readPerson,
  readPersonAggregate,
  transitionRelationship,
  type PersonActionRecord,
  type PersonEmailRecord,
  type PersonRecord,
  type PersonRelationshipRecord,
} from "./people.js";
import { sha256Base64Url } from "./internal-identity.js";
import { readPersonPayments } from "./payments.js";
import type { AppBindings, Variables } from "./worker.js";
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from "./body.js";

type AudienceContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type AudienceApp = Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

export interface PersonEmailDispatchMessage {
  id: string;
  clientId: string;
  dedupeKey: string;
  kind: "person_action";
  payload: {
    recipients: string[];
    purpose: string;
    relationType: string | null;
    entityCollection: string | null;
    entityId: string | null;
    url: string;
  };
}

export interface AudienceDependencies {
  verifyTurnstile?: typeof verifyAudienceTurnstile;
  dispatchEmail?: (
    env: AppBindings,
    message: PersonEmailDispatchMessage,
  ) => Promise<{ pending?: number; failed?: number }>;
  requireDelegateAdmin?: (
    database: D1Database,
    issuer: string,
    identity: Variables["identity"],
  ) => Promise<unknown>;
  requireTenantAdmin?: (
    database: D1Database,
    issuer: string,
    identity: Variables["identity"],
  ) => Promise<unknown>;
}

const MAX_AUDIENCE_BODY = 16_384;
const ACTION_TTL_SECONDS = 60 * 60;
const ACTION_RESEND_SECONDS = 60;
const audienceSlug = z.string().trim().min(1).max(64).regex(
  /^[a-z][a-z0-9_.-]*$/u,
);
const identifierSchema = z.string().trim().min(1).max(240);
const attributesSchema = z.record(z.string(), z.unknown()).default({});
const turnstileSchema = z.object({
  turnstileToken: z.string().min(1).max(2048).optional(),
  "cf-turnstile-response": z.string().min(1).max(2048).optional(),
}).refine(
  (value) =>
    Number(value.turnstileToken !== undefined) +
      Number(value["cf-turnstile-response"] !== undefined) === 1,
  "Exactly one Turnstile token field is required",
);

const newsletterSchema = z.object({
  email: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200).optional(),
  listId: identifierSchema,
  listCollection: audienceSlug.default("newsletters"),
  consent: z.literal(true),
  consentText: z.string().trim().min(1).max(500).optional(),
  attributes: attributesSchema,
  turnstileToken: z.string().min(1).max(2048).optional(),
  "cf-turnstile-response": z.string().min(1).max(2048).optional(),
}).strict().and(turnstileSchema).transform((value) => ({
  ...value,
  turnstileToken: value.turnstileToken ?? value["cf-turnstile-response"]!,
}));

const eventRegistrationSchema = z.object({
  email: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200).optional(),
  eventCollection: audienceSlug.default("events"),
  attendeeCount: z.number().int().min(1).max(50).default(1),
  organization: z.string().trim().min(1).max(200).optional(),
  details: attributesSchema,
  turnstileToken: z.string().min(1).max(2048).optional(),
  "cf-turnstile-response": z.string().min(1).max(2048).optional(),
}).strict().and(turnstileSchema).transform((value) => ({
  ...value,
  turnstileToken: value.turnstileToken ?? value["cf-turnstile-response"]!,
}));

const actionSchema = z.object({
  token: z.string().min(1).max(2048),
  selectedRelationshipIds: z.array(
    identifierSchema,
  ).max(200).optional().default([]),
  selectionIntent: z.enum([
    "update_preferences",
    "decline_all",
  ]).optional(),
}).strict();

const newsletterUnsubscribeSchema = z.object({
  email: z.string().trim().email().max(254),
  listId: identifierSchema.optional(),
  listCollection: audienceSlug.default("newsletters"),
  turnstileToken: z.string().min(1).max(2048).optional(),
  "cf-turnstile-response": z.string().min(1).max(2048).optional(),
}).strict().and(turnstileSchema).transform((value) => ({
  ...value,
  turnstileToken: value.turnstileToken ?? value["cf-turnstile-response"]!,
}));

const authenticatedNewsletterInputSchema = z.object({
  listCollection: audienceSlug.default("newsletters"),
  consentText: z.string().trim().min(1).max(500).optional(),
  attributes: attributesSchema,
}).strict();

const authenticatedNewsletterListSchema = z.object({
  listCollection: audienceSlug.default("newsletters"),
}).strict();

const adminPersonCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(200).optional(),
  email: z.string().trim().email().max(254).optional(),
  attributes: attributesSchema,
  source: identifierSchema.default("admin"),
}).strict().refine(
  (value) => value.displayName !== undefined || value.email !== undefined,
  "A display name or email is required",
);

const adminPersonListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().trim().max(2048).optional(),
  q: z.string().trim().max(200).optional(),
  email: z.string().trim().email().max(254).optional(),
  identifier: identifierSchema.optional(),
  namespace: audienceSlug.optional(),
  relationType: audienceSlug.optional(),
  relationStatus: audienceSlug.optional(),
  entityCollection: audienceSlug.optional(),
  entityId: identifierSchema.optional(),
  personStatus: z.enum(["active", "suppressed", "erased"]).optional(),
  emailStatus: z.enum([
    "unverified",
    "verified",
    "suppressed",
    "merged",
  ]).optional(),
  include: z.enum(["emails"]).optional(),
}).strict().refine(
  (value) =>
    (value.entityCollection === undefined) === (value.entityId === undefined),
  "Entity collection and ID must be provided together",
).refine(
  (value) =>
    value.relationStatus === undefined ||
      value.relationType !== undefined ||
      value.entityCollection !== undefined,
  "Relationship status requires a relationship filter",
);

const adminIdentifierSchema = z.object({
  namespace: audienceSlug.refine(
    (value) => value !== "idp",
    "IdP identifiers are managed by authentication",
  ),
  externalId: identifierSchema,
  verified: z.boolean().optional(),
}).strict();

const adminRelationshipSchema = z.object({
  relationType: audienceSlug,
  entityCollection: audienceSlug,
  entityId: identifierSchema,
  status: audienceSlug,
  attributes: attributesSchema,
  source: identifierSchema.default("admin"),
  externalId: identifierSchema.optional(),
  startsAt: z.iso.datetime().nullable().optional(),
  endsAt: z.iso.datetime().nullable().optional(),
}).strict();

const adminRelationshipUpdateSchema = z.object({
  status: audienceSlug,
  attributes: attributesSchema.optional(),
  action: identifierSchema.default("admin_update"),
}).strict();

const adminMergeSchema = z.object({
  sourcePersonId: identifierSchema,
  reason: z.string().trim().min(1).max(240),
}).strict();

const adminActionSchema = z.object({
  personEmailId: identifierSchema.optional(),
  purpose: z.enum(["confirm_relationship", "cancel_relationship"]),
  targetStatus: audienceSlug,
  expiresInSeconds: z.number().int().min(300).max(30 * 24 * 60 * 60)
    .default(ACTION_TTL_SECONDS),
}).strict();

function registerAuthenticatedNewsletterRoutes(
  app: AudienceApp,
  dependencies: AudienceDependencies,
): void {
  app.get("/v1/newsletter/subscriptions/me/:listId", async (c) => {
    const parsed = authenticatedNewsletterListSchema.safeParse(c.req.query());
    const listId = identifierSchema.safeParse(c.req.param("listId"));
    if (!parsed.success || !listId.success) {
      return c.json({ error: "invalid_request" }, 400);
    }
    try {
      return c.json(
        await readAuthenticatedNewsletterState(
          c,
          listId.data,
          parsed.data.listCollection,
        ),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return authenticatedAudienceError(c, error);
    }
  });
  app.post("/v1/newsletter/subscriptions/me/:listId", async (c) => {
    const listId = identifierSchema.safeParse(c.req.param("listId"));
    const parsed = authenticatedNewsletterInputSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!listId.success || !parsed.success) {
      return c.json({ error: "invalid_request" }, 400);
    }
    try {
      const result = await requestAuthenticatedNewsletterConfirmation(
        c,
        dependencies,
        {
          listId: listId.data,
          listCollection: parsed.data.listCollection,
          source: "authenticated_newsletter_request",
          consentText: parsed.data.consentText,
          attributes: parsed.data.attributes,
        },
      );
      return c.json(result, result.status === "pending" ? 202 : 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return authenticatedAudienceError(c, error);
    }
  });
  app.post(
    "/v1/newsletter/subscriptions/me/:listId/confirmation",
    async (c) => {
      const listId = identifierSchema.safeParse(c.req.param("listId"));
      const parsed = authenticatedNewsletterListSchema.safeParse(
        await parseJsonBody(c.req.raw),
      );
      if (!listId.success || !parsed.success) {
        return c.json({ error: "invalid_request" }, 400);
      }
      try {
        const result = await resendAuthenticatedNewsletterConfirmation(
          c,
          dependencies,
          listId.data,
          parsed.data.listCollection,
        );
        return c.json(result, result.status === "pending" ? 202 : 200, {
          "Cache-Control": "no-store",
        });
      } catch (error) {
        return authenticatedAudienceError(c, error);
      }
    },
  );
  app.delete("/v1/newsletter/subscriptions/me/:listId", async (c) => {
    const parsed = authenticatedNewsletterListSchema.safeParse(c.req.query());
    const listId = identifierSchema.safeParse(c.req.param("listId"));
    if (!parsed.success || !listId.success) {
      return c.json({ error: "invalid_request" }, 400);
    }
    try {
      return c.json(
        await withdrawAuthenticatedNewsletter(
          c,
          listId.data,
          parsed.data.listCollection,
        ),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return authenticatedAudienceError(c, error);
    }
  });
}

export function registerAudienceRoutes(
  app: AudienceApp,
  dependencies: AudienceDependencies = {},
): void {
  registerAuthenticatedNewsletterRoutes(app, dependencies);
  registerActionPreviewRoute(app);
  registerAudienceCoreRoutes(app, dependencies);
}

function registerAudienceCoreRoutes(
  app: AudienceApp,
  dependencies: AudienceDependencies = {},
): void {
  app.post("/v1/newsletter/subscriptions", async (c) => {
    const parsed = newsletterSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const now = new Date().toISOString();
    try {
      await enforceAudienceRateLimit(c);
      await verifyTurnstile(c, dependencies, parsed.data.turnstileToken);
      actionSecret(c.env);
      publicAppOrigin(c.env);
      await requestRelationshipConfirmation(c, dependencies, {
        email: parsed.data.email,
        displayName: parsed.data.displayName,
        relationType: "newsletter_subscriber",
        entityCollection: parsed.data.listCollection,
        entityId: parsed.data.listId,
        pendingStatus: "pending",
        confirmedStatus: "active",
        source: "newsletter_signup",
        attributes: {
          ...parsed.data.attributes,
          consent: true,
          ...(parsed.data.consentText
            ? { consentText: parsed.data.consentText }
            : {}),
          requestedAt: now,
        },
      });
      return accepted(c);
    } catch (error) {
      return publicAudienceError(c, error);
    }
  });

  app.post("/v1/events/:eventId/registrations", async (c) => {
    const eventId = identifierSchema.safeParse(c.req.param("eventId"));
    if (!eventId.success) return c.json({ error: "invalid_request" }, 400);
    const parsed = eventRegistrationSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      await enforceAudienceRateLimit(c);
      await verifyTurnstile(c, dependencies, parsed.data.turnstileToken);
      actionSecret(c.env);
      publicAppOrigin(c.env);
      await requestRelationshipConfirmation(c, dependencies, {
        email: parsed.data.email,
        displayName: parsed.data.displayName,
        relationType: "event_attendee",
        entityCollection: parsed.data.eventCollection,
        entityId: eventId.data,
        pendingStatus: "pending",
        confirmedStatus: "registered",
        source: "event_registration",
        attributes: {
          ...parsed.data.details,
          attendeeCount: parsed.data.attendeeCount,
          ...(parsed.data.organization
            ? { organization: parsed.data.organization }
            : {}),
        },
      });
      return accepted(c);
    } catch (error) {
      return publicAudienceError(c, error);
    }
  });

  app.post("/v1/engagement/actions/confirm", async (c) => {
    const parsed = actionSchema.safeParse(await parseJsonBody(c.req.raw));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      await enforceAudienceRateLimit(c);
      const secret = actionSecret(c.env);
      const result = await confirmPersonAction(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredTenantId(c.env),
        parsed.data.token,
        { secret, selectedRelationshipIds: parsed.data.selectedRelationshipIds, selectionIntent: parsed.data.selectionIntent },
      );
      return c.json(confirmedActionResponse(result), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof PersonActionInvalidError) {
        return c.json({ error: "invalid_action" }, 400, {
          "Cache-Control": "no-store",
        });
      }
      return publicAudienceError(c, error);
    }
  });

  app.post("/v1/newsletter/subscriptions/unsubscribe", async (c) => {
    const parsed = newsletterUnsubscribeSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      await enforceAudienceRateLimit(c);
      await verifyTurnstile(c, dependencies, parsed.data.turnstileToken);
      actionSecret(c.env);
      publicAppOrigin(c.env);
      requireConfiguredCollection(c.env, parsed.data.listCollection);
      const email = await findPersonByEmail(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        parsed.data.email,
      );
      if (email?.status === "verified") {
        const recent = await c.env.APP_DB.prepare(
          `SELECT 1 AS found
           FROM person_action
           WHERE issuer = ? AND personEmailId = ?
             AND purpose = 'cancel_relationship'
             AND consumedAt IS NULL AND cancelledAt IS NULL
             AND createdAt > ?`,
        ).bind(
          c.env.IDP_ISSUER,
          email.id,
          new Date(Date.now() - ACTION_RESEND_SECONDS * 1000).toISOString(),
        ).first<{ found: number }>();
        if (recent) return accepted(c);
        const filters = [
          "issuer = ?",
          "personId = ?",
          "relationType = 'newsletter_subscriber'",
          "status = 'active'",
          "supersededById IS NULL",
          "entityCollection = ?",
        ];
        const values: Array<string> = [
          c.env.IDP_ISSUER,
          email.personId,
          parsed.data.listCollection,
        ];
        if (parsed.data.listId) {
          filters.push("entityId = ?");
          values.push(parsed.data.listId);
        }
        const relationships = await c.env.APP_DB.prepare(
          `SELECT id, personId, relationType, entityCollection, entityId,
             status, attributesJson, source, externalId, startsAt, endsAt,
             version, createdAt, updatedAt
           FROM person_relationship
           WHERE ${filters.join(" AND ")}
           ORDER BY updatedAt, id`,
        ).bind(...values).all<PersonRelationshipRecord>();
        for (const relationship of relationships.results) {
          const action = await createPersonAction(
            c.env,
            relationship,
            email,
            "cancel_relationship",
            "unsubscribed",
            30 * 24 * 60 * 60,
          );
          await flushPersonEmailOutboxBestEffort(
            c.env,
            dependencies,
            action.id,
          );
        }
      }
      return accepted(c);
    } catch (error) {
      return publicAudienceError(c, error);
    }
  });

  app.get("/v1/people/me", async (c) => {
    const identity = c.get("identity");
    if (!identity.email) return c.json({ error: "forbidden" }, 403);
    const person = await ensurePersonForIdentity(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      identity,
    );
    return c.json(
      await personResponse(c.env, person.id),
      200,
      { "Cache-Control": "no-store" },
    );
  });

  app.get(
    "/v1/admin/people",
    (c) => listAdminPeople(c, dependencies),
  );

  app.post("/v1/admin/people", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = adminPersonCreateSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    let person: PersonRecord;
    if (parsed.data.email) {
      const contact = await ensurePersonForContact(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredTenantId(c.env),
        {
          email: parsed.data.email,
          displayName: parsed.data.displayName,
          attributes: parsed.data.attributes,
          source: parsed.data.source,
        },
      );
      person = contact.person;
    } else {
      person = await createPerson(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredTenantId(c.env),
        {
          displayName: parsed.data.displayName,
          attributes: parsed.data.attributes,
          source: parsed.data.source,
        },
      );
    }
    await auditPersonAction(
      c,
      "person_created",
      person.id,
      { source: parsed.data.source },
    );
    return c.json(personSummary(person), 201, {
      "Cache-Control": "no-store",
    });
  });

  app.get("/v1/admin/people/:personId", async (c) => {
    await requireDelegate(c, dependencies);
    try {
      return c.json(
        await personResponse(c.env, c.req.param("personId"), true),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      if (error instanceof PersonNotFoundError) {
        return c.json({ error: "person_not_found" }, 404);
      }
      throw error;
    }
  });

  app.post("/v1/admin/people/:personId/identifiers", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = adminIdentifierSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      await readPerson(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        c.req.param("personId"),
      );
    } catch (error) {
      if (error instanceof PersonNotFoundError) {
        return c.json({ error: "person_not_found" }, 404);
      }
      throw error;
    }
    const identifier = await addPersonIdentifier(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      c.req.param("personId"),
      {
        ...parsed.data,
        source: "admin",
      },
    );
    if (identifier.personId !== c.req.param("personId")) {
      return c.json({ error: "identifier_conflict" }, 409);
    }
    await auditPersonAction(
      c,
      "person_identifier_added",
      identifier.personId,
      { namespace: identifier.namespace },
    );
    return c.json(identifierResponse(identifier), 201, {
      "Cache-Control": "no-store",
    });
  });

  app.post("/v1/admin/people/:personId/relationships", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = adminRelationshipSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      requireConfiguredCollection(c.env, parsed.data.entityCollection);
      const relationship = await createOrUpdateRelationship(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredTenantId(c.env),
        {
          ...parsed.data,
          personId: c.req.param("personId"),
          externalId: parsed.data.externalId ?? null,
        },
      );
      await auditPersonAction(
        c,
        "person_relationship_created",
        relationship.personId,
        { relationshipId: relationship.id, relationType: relationship.relationType },
      );
      return c.json(relationshipResponse(relationship), 201, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof EntityNotFoundError) {
        return c.json({ error: "entity_not_found" }, 404);
      }
      if (error instanceof PersonNotFoundError) {
        return c.json({ error: "person_not_found" }, 404);
      }
      throw error;
    }
  });

  app.patch("/v1/admin/relationships/:relationshipId", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = adminRelationshipUpdateSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const relationship = await transitionRelationship(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        c.req.param("relationshipId"),
        {
          ...parsed.data,
          actorSubject: c.get("identity").sub,
        },
      );
      await auditPersonAction(
        c,
        "person_relationship_updated",
        relationship.personId,
        { relationshipId: relationship.id, status: relationship.status },
      );
      return c.json(relationshipResponse(relationship), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof PersonNotFoundError) {
        return c.json({ error: "relationship_not_found" }, 404);
      }
      throw error;
    }
  });

  app.post("/v1/admin/people/:personId/merge", async (c) => {
    await requireTenant(c, dependencies);
    const parsed = adminMergeSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const person = await mergePeople(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        parsed.data.sourcePersonId,
        c.req.param("personId"),
        {
          actorSubject: c.get("identity").sub,
          reason: parsed.data.reason,
        },
      );
      await auditPersonAction(
        c,
        "person_merged",
        person.id,
        { sourcePersonId: parsed.data.sourcePersonId },
      );
      return c.json(personSummary(person), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof PersonMergeConflictError) {
        return c.json({ error: "person_merge_conflict" }, 409);
      }
      if (error instanceof PersonNotFoundError) {
        return c.json({ error: "person_not_found" }, 404);
      }
      throw error;
    }
  });

  app.post("/v1/admin/relationships/:relationshipId/actions", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = adminActionSchema.safeParse(
      await parseJsonBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const relationship = await readRelationship(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        c.req.param("relationshipId"),
      );
      const email = parsed.data.personEmailId
        ? await readEmail(c.env.APP_DB, c.env.IDP_ISSUER, parsed.data.personEmailId)
        : await readPreferredVerifiedEmail(
            c.env.APP_DB,
            c.env.IDP_ISSUER,
            relationship.personId,
          );
      if (!email || email.personId !== relationship.personId) {
        return c.json({ error: "email_not_found" }, 404);
      }
      const action = await createPersonAction(
        c.env,
        relationship,
        email,
        parsed.data.purpose,
        parsed.data.targetStatus,
        parsed.data.expiresInSeconds,
      );
      await flushPersonEmailOutboxBestEffort(c.env, dependencies, action.id);
      return c.json({ id: action.id, status: "accepted" }, 202, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof PersonNotFoundError) {
        return c.json({ error: "relationship_not_found" }, 404);
      }
      throw error;
    }
  });
}

function registerActionPreviewRoute(app: AudienceApp): void {
  app.post("/v1/engagement/actions/preview", async (c) => {
    const parsed = actionSchema.safeParse(await parseJsonBody(c.req.raw));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      await enforceAudienceRateLimit(c);
      return c.json(await previewPersonAction(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        requiredTenantId(c.env),
        parsed.data.token,
        actionSecret(c.env),
      ), 200, { "Cache-Control": "no-store" });
    } catch (error) {
      if (error instanceof PersonActionInvalidError) {
        return c.json({ error: "invalid_action" }, 400, {
          "Cache-Control": "no-store",
        });
      }
      return publicAudienceError(c, error);
    }
  });
}

async function listAdminPeople(
  c: AudienceContext,
  dependencies: AudienceDependencies,
): Promise<Response> {
  await requireDelegate(c, dependencies);
  const parsed = adminPersonListSchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
  try {
    const { include, ...lookup } = parsed.data;
    const result = await listPeople(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      {
        ...lookup,
        tenantId: requiredTenantId(c.env),
        includeEmails: include === "emails",
      },
    );
    return c.json({
      people: result.people.map((person) => ({
        ...personSummary(person),
        ...(person.emails !== undefined
          ? { emails: person.emails.map(emailResponse) }
          : {}),
      })),
      totalCount: result.totalCount,
      nextCursor: result.nextCursor,
    }, 200, { "Cache-Control": "no-store" });
  } catch (error) {
    if (error instanceof PersonNotFoundError) {
      return c.json({ error: "invalid_cursor" }, 400);
    }
    throw error;
  }
}

function confirmedActionResponse(result: {
  relationshipId: string | null;
  relationshipIds?: string[];
}) {
  return {
    status: "confirmed" as const,
    relationshipId: result.relationshipId,
    ...(result.relationshipIds
      ? { relationshipIds: result.relationshipIds }
      : {}),
  };
}

async function campaignOutboxStillLive(
  env: AppBindings,
  actionId: string,
): Promise<boolean> {
  const action = await env.APP_DB.prepare(
    `SELECT campaignId
     FROM person_action
     WHERE issuer = ? AND id = ?`,
  ).bind(env.IDP_ISSUER, actionId)
    .first<{ campaignId: string | null }>();
  if (!action?.campaignId) return true;
  const campaign = await env.APP_DB.prepare(
    `SELECT status, expiresAt
     FROM communication_reconfirmation_campaign
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    env.IDP_ISSUER,
    env.TENANT_ID,
    action.campaignId,
  ).first<{ status: string; expiresAt: string }>();
  return Boolean(campaign &&
    campaign.status === "running" &&
    Date.parse(campaign.expiresAt) > Date.now());
}

async function claimCampaignOutboxRow(
  env: AppBindings,
  row: PersonOutboxRow,
  now: number,
): Promise<boolean> {
  const claimed = await env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'sending', leaseUntil = ?, updatedAt = ?
     WHERE issuer = ? AND id = ? AND state IN ('pending', 'failed')
       AND nextAttemptAt <= ? AND (leaseUntil IS NULL OR leaseUntil <= ?)
       AND NOT EXISTS (
         SELECT 1
         FROM person_action action
         JOIN communication_reconfirmation_campaign campaign
           ON campaign.issuer = action.issuer
          AND campaign.id = action.campaignId
         WHERE action.issuer = ?
           AND action.id = person_email_outbox.actionId
           AND (
             campaign.status IN ('cancelled', 'expired', 'completed', 'failed')
             OR campaign.expiresAt <= ?
           )
       )`,
  ).bind(
    now + 60_000,
    nowIso(now),
    env.IDP_ISSUER,
    row.id,
    now,
    now,
    env.IDP_ISSUER,
    nowIso(now),
  ).run();
  return claimed.meta.changes === 1;
}

async function keepPersonEmailPending(
  env: AppBindings,
  row: PersonOutboxRow,
  now: number,
): Promise<void> {
  await env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'pending', nextAttemptAt = ?, leaseUntil = NULL,
         updatedAt = ?
     WHERE issuer = ? AND id = ?
       AND NOT EXISTS (
         SELECT 1
         FROM person_action action
         JOIN communication_reconfirmation_campaign campaign
           ON campaign.issuer = action.issuer
          AND campaign.id = action.campaignId
         WHERE action.issuer = ?
           AND action.id = person_email_outbox.actionId
           AND (
             campaign.status IN ('cancelled', 'expired', 'completed', 'failed')
             OR campaign.expiresAt <= ?
           )
       )`,
  ).bind(
    now + 30_000,
    nowIso(now),
    env.IDP_ISSUER,
    row.id,
    env.IDP_ISSUER,
    nowIso(now),
  ).run();
}

async function handoffPersonEmail(
  env: AppBindings,
  row: PersonOutboxRow,
  now: number,
  obsolete = false,
): Promise<void> {
  await env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'handed_off', attemptCount = attemptCount + 1,
         leaseUntil = NULL, lastError = ?, updatedAt = ?
     WHERE issuer = ? AND id = ?
       AND NOT EXISTS (
         SELECT 1
         FROM person_action action
         JOIN communication_reconfirmation_campaign campaign
           ON campaign.issuer = action.issuer
          AND campaign.id = action.campaignId
         WHERE action.issuer = ?
           AND action.id = person_email_outbox.actionId
           AND (
             campaign.status IN ('cancelled', 'expired', 'completed', 'failed')
             OR campaign.expiresAt <= ?
           )
       )`,
  ).bind(
    obsolete ? "obsolete_action" : null,
    nowIso(now),
    env.IDP_ISSUER,
    row.id,
    env.IDP_ISSUER,
    nowIso(now),
  ).run();
}

async function retryPersonEmail(
  env: AppBindings,
  input: {
    row: PersonOutboxRow;
    now: number;
    terminal: boolean;
    nextAttempt: number;
    error: unknown;
  },
): Promise<void> {
  await env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = ?, attemptCount = attemptCount + 1,
         nextAttemptAt = ?, leaseUntil = NULL, lastError = ?, updatedAt = ?
     WHERE issuer = ? AND id = ?
       AND NOT EXISTS (
         SELECT 1
         FROM person_action action
         JOIN communication_reconfirmation_campaign campaign
           ON campaign.issuer = action.issuer
          AND campaign.id = action.campaignId
         WHERE action.issuer = ?
           AND action.id = person_email_outbox.actionId
           AND (
             campaign.status IN ('cancelled', 'expired', 'completed', 'failed')
             OR campaign.expiresAt <= ?
           )
       )`,
  ).bind(
    input.terminal ? "failed" : "pending",
    input.now + input.nextAttempt,
    input.error instanceof Error ? input.error.name : "unknown",
    nowIso(input.now),
    env.IDP_ISSUER,
    input.row.id,
    env.IDP_ISSUER,
    nowIso(input.now),
  ).run();
}

async function processOnePersonEmailOutbox(
  env: AppBindings,
  dependencies: AudienceDependencies,
  row: PersonOutboxRow,
  now: number,
): Promise<void> {
  try {
    const message = await buildPersonEmailDispatchMessage(env, row);
    const dispatch = dependencies.dispatchEmail ?? dispatchPersonEmail;
    const receipt = await dispatch(env, message);
    if (!(await campaignOutboxStillLive(env, row.actionId))) return;
    if (receipt?.pending) {
      await keepPersonEmailPending(env, row, now);
      return;
    }
    if (receipt?.failed) throw new Error("Person email delivery failed");
    await handoffPersonEmail(env, row, now);
  } catch (error) {
    if (error instanceof PersonActionInvalidError) {
      await handoffPersonEmail(env, row, now, true);
      return;
    }
    const nextAttempt = Math.min(
      1_000 * 2 ** Math.min(row.attemptCount, 8),
      60 * 60_000,
    );
    await retryPersonEmail(env, {
      row,
      now,
      terminal: row.attemptCount + 1 >= 12,
      nextAttempt,
      error,
    });
  }
}

export async function flushPersonEmailOutbox(
  env: AppBindings,
  dependencies: AudienceDependencies = {},
  onlyActionId?: string,
): Promise<void> {
  const now = Date.now();
  const rows = await readPersonEmailOutbox(env.APP_DB, env.IDP_ISSUER, now, onlyActionId);
  for (const row of rows) {
    if (!(await claimCampaignOutboxRow(env, row, now))) continue;
    await processOnePersonEmailOutbox(env, dependencies, row, now);
  }
}

export async function cleanupPersonEmailOutbox(
  database: D1Database,
  now: Date,
): Promise<void> {
  const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
  await database.prepare(
    `DELETE FROM person_email_outbox
     WHERE state = 'handed_off' AND updatedAt < ?`,
  ).bind(cutoff).run();
  const failedCutoff = new Date(now.getTime() - 90 * 24 * 60 * 60_000).toISOString();
  await database.prepare(
    `DELETE FROM person_email_outbox
     WHERE state = 'failed' AND updatedAt < ?`,
  ).bind(failedCutoff).run();
}

async function requestRelationshipConfirmation(
  c: AudienceContext,
  dependencies: AudienceDependencies,
  input: {
    email: string;
    displayName?: string | null;
    relationType: string;
    entityCollection: string;
    entityId: string;
    pendingStatus: string;
    confirmedStatus: string;
    source: string;
    attributes: Record<string, unknown>;
  },
): Promise<void> {
  requireConfiguredCollection(c.env, input.entityCollection);
  const contact = await ensurePersonForContact(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      email: input.email,
      displayName: input.displayName,
      source: input.source,
    },
  );
  const existing = await c.env.APP_DB.prepare(
    `SELECT id, status
     FROM person_relationship
     WHERE issuer = ? AND personId = ? AND relationType = ?
       AND entityCollection = ? AND entityId = ?
       AND supersededById IS NULL`,
  ).bind(
    c.env.IDP_ISSUER,
    contact.person.id,
    input.relationType,
    input.entityCollection,
    input.entityId,
  ).first<{ id: string; status: string }>();
  if (existing?.status === input.confirmedStatus) return;
  const relationship = await createOrUpdateRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      personId: contact.person.id,
      relationType: input.relationType,
      entityCollection: input.entityCollection,
      entityId: input.entityId,
      status: input.pendingStatus,
      attributes: input.attributes,
      source: input.source,
    },
  );
  if (await hasLiveCommunicationPreferenceAction(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    relationship.id,
  )) {
    return;
  }
  actionSecret(c.env);
  publicAppOrigin(c.env);
  const recent = await c.env.APP_DB.prepare(
    `SELECT 1 AS found
     FROM person_action
     WHERE issuer = ? AND personEmailId = ? AND relationshipId = ?
       AND purpose = 'confirm_relationship'
       AND consumedAt IS NULL AND cancelledAt IS NULL
       AND createdAt > ?`,
  ).bind(
    c.env.IDP_ISSUER,
    contact.email.id,
    relationship.id,
    new Date(Date.now() - ACTION_RESEND_SECONDS * 1000).toISOString(),
  ).first<{ found: number }>();
  if (recent) return;
  await cancelPendingActions(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    contact.email.id,
    relationship.id,
  );
  const action = await createPersonAction(
    c.env,
    relationship,
    contact.email,
    "confirm_relationship",
    input.confirmedStatus,
    ACTION_TTL_SECONDS,
  );
  await flushPersonEmailOutboxBestEffort(c.env, dependencies, action.id);
}

export interface AuthenticatedNewsletterState {
  listId: string;
  listCollection: string;
  relationshipId: string | null;
  status:
    | "none"
    | "candidate"
    | "pending"
    | "active"
    | "unsubscribed"
    | "suppressed";
  updatedAt: string | null;
}

class AuthenticatedNewsletterUnavailableError extends Error {}
class NewsletterConfirmationNotPendingError extends Error {}

interface AuthenticatedNewsletterRequest {
  listId: string;
  listCollection: string;
  source: string;
  consentText?: string | undefined;
  attributes: Record<string, unknown>;
  respectSuppression?: boolean;
}

export async function requestAuthenticatedNewsletterConfirmation(
  c: AudienceContext,
  dependencies: AudienceDependencies,
  input: AuthenticatedNewsletterRequest,
): Promise<AuthenticatedNewsletterState> {
  requireConfiguredCollection(c.env, input.listCollection);
  const identity = c.get("identity");
  if (!identity.email) throw new AuthenticatedNewsletterUnavailableError();
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    identity,
  );
  const email = await findPersonByEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    identity.email,
    { includeSuppressed: true },
  );
  if (
    !email ||
    email.personId !== person.id ||
    !["verified", "suppressed"].includes(email.status)
  ) {
    throw new AuthenticatedNewsletterUnavailableError();
  }
  let relationship = await readNewsletterRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    person.id,
    input.listCollection,
    input.listId,
  );
  if (relationship?.status === "active") {
    return newsletterState(relationship);
  }
  if (respectAuthenticatedNewsletterSuppression(input, email, relationship)) {
    return relationship
      ? newsletterState(relationship)
      : emptyNewsletterState(input.listCollection, input.listId);
  }
  const now = new Date().toISOString();
  if (relationship?.status !== "pending") {
    relationship = await createOrUpdateRelationship(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      {
        personId: person.id,
        relationType: "newsletter_subscriber",
        entityCollection: input.listCollection,
        entityId: input.listId,
        status: "pending",
        attributes: {
          ...input.attributes,
          consent: true,
          ...(input.consentText
            ? { consentText: input.consentText }
            : {}),
          requestedAt: now,
        },
        source: input.source,
      },
    );
  }
  const action = await issueNewsletterConfirmationIfDue(
    c,
    dependencies,
    relationship,
    email,
  );
  if (action) {
    await auditAuthenticatedNewsletter(
      c,
      action === "resend"
        ? "newsletter_confirmation_resent"
        : "newsletter_subscription_requested",
      relationship,
      { source: input.source },
    );
  }
  const persisted = await readNewsletterRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    relationship.personId,
    relationship.entityCollection,
    relationship.entityId,
  );
  return persisted
    ? newsletterState(persisted)
    : emptyNewsletterState(input.listCollection, input.listId);
}

function respectAuthenticatedNewsletterSuppression(
  input: AuthenticatedNewsletterRequest,
  email: PersonEmailRecord,
  relationship: PersonRelationshipRecord | null,
): boolean {
  return input.respectSuppression === true &&
    (
      email.status === "suppressed" ||
      relationship?.status === "suppressed"
    );
}

async function readAuthenticatedNewsletterState(
  c: AudienceContext,
  listId: string,
  listCollection: string,
): Promise<AuthenticatedNewsletterState> {
  requireConfiguredCollection(c.env, listCollection);
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    c.get("identity"),
  );
  const relationship = await readNewsletterRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    person.id,
    listCollection,
    listId,
  );
  return relationship
    ? newsletterState(relationship)
    : emptyNewsletterState(listCollection, listId);
}

async function resendAuthenticatedNewsletterConfirmation(
  c: AudienceContext,
  dependencies: AudienceDependencies,
  listId: string,
  listCollection: string,
): Promise<AuthenticatedNewsletterState> {
  requireConfiguredCollection(c.env, listCollection);
  const identity = c.get("identity");
  if (!identity.email) throw new AuthenticatedNewsletterUnavailableError();
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    identity,
  );
  const relationship = await readNewsletterRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    person.id,
    listCollection,
    listId,
  );
  if (relationship?.status !== "pending") {
    throw new NewsletterConfirmationNotPendingError();
  }
  const email = await findPersonByEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    identity.email,
    { includeSuppressed: true },
  );
  if (
    !email ||
    email.personId !== person.id ||
    !["verified", "suppressed"].includes(email.status)
  ) {
    throw new AuthenticatedNewsletterUnavailableError();
  }
  const action = await issueNewsletterConfirmationIfDue(
    c,
    dependencies,
    relationship,
    email,
  );
  if (action) {
    await auditAuthenticatedNewsletter(
      c,
      "newsletter_confirmation_resent",
      relationship,
      {},
    );
  }
  const persisted = await readNewsletterRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    relationship.personId,
    relationship.entityCollection,
    relationship.entityId,
  );
  if (!persisted) {
    throw new NewsletterConfirmationNotPendingError();
  }
  return newsletterState(persisted);
}

async function withdrawAuthenticatedNewsletter(
  c: AudienceContext,
  listId: string,
  listCollection: string,
): Promise<AuthenticatedNewsletterState> {
  requireConfiguredCollection(c.env, listCollection);
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    c.get("identity"),
  );
  const relationship = await readNewsletterRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    person.id,
    listCollection,
    listId,
  );
  if (!relationship) return emptyNewsletterState(listCollection, listId);
  return newsletterState(
    await withdrawNewsletterRelationship(c, relationship),
  );
}

async function withdrawNewsletterRelationship(
  c: AudienceContext,
  initial: PersonRelationshipRecord,
): Promise<PersonRelationshipRecord> {
  let relationship = initial;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (relationship.status === "unsubscribed") return relationship;
    const now = new Date().toISOString();
    const nextVersion = relationship.version + 1;
    const [transition] = await c.env.APP_DB.batch([
      databaseNewsletterWithdrawalStatement(c, relationship, now),
      databaseActionCancellationStatement(c, relationship, now, nextVersion),
      databaseOutboxCancellationStatement(c, relationship, now),
      databaseWithdrawalEventStatement(c, relationship, now, nextVersion),
      databaseNewsletterProjectionStatement(c, relationship, nextVersion),
      databaseWithdrawalAuditStatement(c, relationship, now, nextVersion),
    ]);
    if (transition.meta.changes === 1) {
      return {
        ...relationship,
        status: "unsubscribed",
        version: nextVersion,
        updatedAt: now,
      };
    }
    const refreshed = await readNewsletterRelationship(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      relationship.personId,
      relationship.entityCollection,
      relationship.entityId,
    );
    if (!refreshed) throw new PersonNotFoundError();
    relationship = refreshed;
  }
  throw new NewsletterConfirmationNotPendingError();
}

function databaseNewsletterWithdrawalStatement(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  now: string,
): D1PreparedStatement {
  return c.env.APP_DB.prepare(
    `UPDATE person_relationship
     SET status = 'unsubscribed', version = version + 1, updatedAt = ?
     WHERE issuer = ? AND id = ? AND version = ?
       AND status != 'unsubscribed'`,
  ).bind(now, c.env.IDP_ISSUER, relationship.id, relationship.version);
}

function databaseActionCancellationStatement(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  now: string,
  nextVersion: number,
): D1PreparedStatement {
  return c.env.APP_DB.prepare(
    `UPDATE person_action
     SET cancelledAt = ?
     WHERE issuer = ? AND relationshipId = ?
       AND purpose = 'confirm_relationship'
       AND consumedAt IS NULL AND cancelledAt IS NULL
       AND EXISTS (
         SELECT 1 FROM person_relationship
         WHERE issuer = ? AND id = ? AND status = 'unsubscribed'
           AND version = ?
       )`,
  ).bind(
    now,
    c.env.IDP_ISSUER,
    relationship.id,
    c.env.IDP_ISSUER,
    relationship.id,
    nextVersion,
  );
}

function databaseOutboxCancellationStatement(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  now: string,
): D1PreparedStatement {
  return c.env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'handed_off', lastError = 'superseded',
         leaseUntil = NULL, updatedAt = ?
     WHERE issuer = ? AND state IN ('pending', 'sending')
       AND actionId IN (
         SELECT id FROM person_action
         WHERE issuer = ? AND relationshipId = ? AND cancelledAt = ?
       )`,
  ).bind(
    now,
    c.env.IDP_ISSUER,
    c.env.IDP_ISSUER,
    relationship.id,
    now,
  );
}

function databaseWithdrawalEventStatement(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  now: string,
  nextVersion: number,
): D1PreparedStatement {
  return c.env.APP_DB.prepare(
    `INSERT INTO person_relationship_event (
       id, issuer, relationshipId, actorSubject, action, fromStatus,
       toStatus, attributesJson, createdAt
     )
     SELECT ?, issuer, id, ?, 'authenticated_withdrawal', ?, 'unsubscribed',
       attributesJson, ?
     FROM person_relationship
     WHERE issuer = ? AND id = ? AND status = 'unsubscribed'
       AND version = ?`,
  ).bind(
    crypto.randomUUID(),
    c.get("identity").sub,
    relationship.status,
    now,
    c.env.IDP_ISSUER,
    relationship.id,
    nextVersion,
  );
}

function databaseNewsletterProjectionStatement(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  nextVersion: number,
): D1PreparedStatement {
  return c.env.APP_DB.prepare(
    `UPDATE member_profile
     SET newsletter = CASE WHEN EXISTS (
       SELECT 1
       FROM person_relationship active
       WHERE active.issuer = member_profile.issuer
         AND active.personId = ?
         AND active.relationType = 'newsletter_subscriber'
         AND active.status = 'active'
         AND active.supersededById IS NULL
     ) THEN 1 ELSE 0 END
     WHERE issuer = ? AND EXISTS (
       SELECT 1
       FROM person_identifier identifier
       WHERE identifier.issuer = member_profile.issuer
         AND identifier.personId = ?
         AND identifier.namespace = 'idp'
         AND identifier.externalId = member_profile.subject
         AND identifier.status = 'active'
     ) AND EXISTS (
       SELECT 1 FROM person_relationship
       WHERE issuer = ? AND id = ? AND status = 'unsubscribed'
         AND version = ?
     )`,
  ).bind(
    relationship.personId,
    c.env.IDP_ISSUER,
    relationship.personId,
    c.env.IDP_ISSUER,
    relationship.id,
    nextVersion,
  );
}

function databaseWithdrawalAuditStatement(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  now: string,
  nextVersion: number,
): D1PreparedStatement {
  return c.env.APP_DB.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     )
     SELECT ?, ?, ?, 'newsletter_subscription_withdrawn', ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM person_relationship
       WHERE issuer = ? AND id = ? AND status = 'unsubscribed'
         AND version = ?
     )`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    c.get("identity").sub,
    c.get("identity").sub,
    JSON.stringify({
      relationshipId: relationship.id,
      listId: relationship.entityId,
      listCollection: relationship.entityCollection,
      status: "unsubscribed",
    }),
    now,
    c.env.IDP_ISSUER,
    relationship.id,
    nextVersion,
  );
}

async function issueNewsletterConfirmationIfDue(
  c: AudienceContext,
  dependencies: AudienceDependencies,
  relationship: PersonRelationshipRecord,
  email: PersonEmailRecord,
): Promise<"request" | "resend" | null> {
  if (await hasLiveCommunicationPreferenceAction(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    relationship.id,
  )) {
    return null;
  }
  actionSecret(c.env);
  publicAppOrigin(c.env);
  const hadPriorAction = await c.env.APP_DB.prepare(
    `SELECT 1 AS found
     FROM person_action
     WHERE issuer = ? AND personEmailId = ? AND relationshipId = ?
       AND purpose = 'confirm_relationship'
     LIMIT 1`,
  ).bind(c.env.IDP_ISSUER, email.id, relationship.id).first<{ found: number }>();
  const actionId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const [, , inserted] = await c.env.APP_DB.batch(
    newsletterConfirmationActionStatements(
      c,
      relationship,
      email,
      actionId,
      createdAt,
    ),
  );
  if (inserted.meta.changes !== 1) return null;
  await flushPersonEmailOutboxBestEffort(
    c.env,
    dependencies,
    actionId,
  );
  return hadPriorAction ? "resend" : "request";
}

function newsletterConfirmationActionStatements(
  c: AudienceContext,
  relationship: PersonRelationshipRecord,
  email: PersonEmailRecord,
  actionId: string,
  createdAt: string,
): D1PreparedStatement[] {
  const cutoff = new Date(
    Date.now() - ACTION_RESEND_SECONDS * 1000,
  ).toISOString();
  const actionInsert = c.env.APP_DB.prepare(
    `INSERT INTO person_action (
       id, issuer, personId, personEmailId, relationshipId, purpose,
       targetStatus, payloadJson, expiresAt, createdAt
     )
     SELECT ?, ?, personId, ?, id, 'confirm_relationship', 'active', '{}', ?, ?
     FROM person_relationship
     WHERE issuer = ? AND id = ? AND status = 'pending' AND version = ?
       AND NOT EXISTS (
         SELECT 1 FROM person_action
         WHERE issuer = ? AND relationshipId = ?
           AND purpose = 'confirm_relationship'
           AND consumedAt IS NULL AND cancelledAt IS NULL
           AND createdAt > ?
       )
       AND NOT EXISTS (
         SELECT 1 FROM person_action preference
         WHERE preference.issuer = person_relationship.issuer
           AND preference.purpose = 'confirm_communication_preferences'
           AND preference.consumedAt IS NULL
           AND preference.cancelledAt IS NULL
           AND preference.expiresAt > ?
           AND EXISTS (
             SELECT 1 FROM json_each(
               preference.payloadJson, '$.relationshipIds'
             ) selected
             WHERE selected.value = person_relationship.id
           )
       )`,
  ).bind(
    actionId,
    c.env.IDP_ISSUER,
    email.id,
    new Date(Date.now() + ACTION_TTL_SECONDS * 1000).toISOString(),
    createdAt,
    c.env.IDP_ISSUER,
    relationship.id,
    relationship.version,
    c.env.IDP_ISSUER,
    relationship.id,
    cutoff,
    createdAt,
  );
  return [
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND relationshipId = ?
         AND purpose = 'confirm_relationship'
         AND consumedAt IS NULL AND cancelledAt IS NULL
         AND createdAt <= ?
         AND EXISTS (
           SELECT 1 FROM person_relationship
           WHERE issuer = ? AND id = ? AND status = 'pending'
             AND version = ?
         )`,
    ).bind(
      createdAt,
      c.env.IDP_ISSUER,
      relationship.id,
      cutoff,
      c.env.IDP_ISSUER,
      relationship.id,
      relationship.version,
    ),
    c.env.APP_DB.prepare(
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'superseded',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND relationshipId = ? AND cancelledAt = ?
         )`,
    ).bind(
      createdAt,
      c.env.IDP_ISSUER,
      c.env.IDP_ISSUER,
      relationship.id,
      createdAt,
    ),
    actionInsert,
    c.env.APP_DB.prepare(
      `INSERT INTO person_email_outbox (
         id, issuer, actionId, recipientEmail, state, attemptCount,
         nextAttemptAt, createdAt, updatedAt
       )
       SELECT ?, issuer, id, ?, 'pending', 0, ?, ?, ?
       FROM person_action
       WHERE issuer = ? AND id = ?`,
    ).bind(
      crypto.randomUUID(),
      email.email,
      Date.now(),
      createdAt,
      createdAt,
      c.env.IDP_ISSUER,
      actionId,
    ),
  ];
}

async function readNewsletterRelationship(
  database: D1Database,
  issuer: string,
  personId: string,
  listCollection: string,
  listId: string,
): Promise<PersonRelationshipRecord | null> {
  return database.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, supersededById,
       version, createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND personId = ? AND relationType = 'newsletter_subscriber'
       AND entityCollection = ? AND entityId = ?
       AND supersededById IS NULL`,
  ).bind(
    issuer,
    personId,
    listCollection,
    listId,
  ).first<PersonRelationshipRecord>();
}

function newsletterState(
  relationship: PersonRelationshipRecord,
): AuthenticatedNewsletterState {
  const status = newsletterStatus(relationship.status);
  return {
    listId: relationship.entityId,
    listCollection: relationship.entityCollection,
    relationshipId: relationship.id,
    status,
    updatedAt: relationship.updatedAt,
  };
}

function newsletterStatus(
  status: string,
): Exclude<AuthenticatedNewsletterState["status"], "none"> {
  if (
    status !== "candidate" &&
    status !== "pending" &&
    status !== "active" &&
    status !== "unsubscribed" &&
    status !== "suppressed"
  ) {
    throw new NewsletterConfirmationNotPendingError();
  }
  return status;
}

function emptyNewsletterState(
  listCollection: string,
  listId: string,
): AuthenticatedNewsletterState {
  return {
    listId,
    listCollection,
    relationshipId: null,
    status: "none",
    updatedAt: null,
  };
}

async function auditAuthenticatedNewsletter(
  c: AudienceContext,
  action: string,
  relationship: PersonRelationshipRecord,
  details: Record<string, unknown>,
): Promise<void> {
  await c.env.APP_DB.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    c.get("identity").sub,
    action,
    c.get("identity").sub,
    JSON.stringify({
      relationshipId: relationship.id,
      listId: relationship.entityId,
      listCollection: relationship.entityCollection,
      status: relationship.status,
      ...details,
    }),
    new Date().toISOString(),
  ).run();
}

async function createPersonAction(
  env: AppBindings,
  relationship: PersonRelationshipRecord,
  email: PersonEmailRecord,
  purpose: string,
  targetStatus: string,
  expiresInSeconds: number,
): Promise<PersonActionRecord> {
  actionSecret(env);
  publicAppOrigin(env);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(
    Date.now() + expiresInSeconds * 1000,
  ).toISOString();
  await env.APP_DB.batch([
    env.APP_DB.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, createdAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
    ).bind(
      id,
      env.IDP_ISSUER,
      relationship.personId,
      email.id,
      relationship.id,
      purpose,
      targetStatus,
      expiresAt,
      createdAt,
    ),
    env.APP_DB.prepare(
      `INSERT INTO person_email_outbox (
         id, issuer, actionId, recipientEmail, state, attemptCount,
         nextAttemptAt, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      env.IDP_ISSUER,
      id,
      email.email,
      Date.now(),
      createdAt,
      createdAt,
    ),
  ]);
  return {
    id,
    personId: relationship.personId,
    personEmailId: email.id,
    relationshipId: relationship.id,
    purpose,
    targetStatus,
    payloadJson: "{}",
    expiresAt,
    consumedAt: null,
    cancelledAt: null,
    createdAt,
  };
}

async function dispatchedRecipientIsLive(
  env: AppBindings,
  actionId: string,
): Promise<boolean> {
  const recipient = await env.APP_DB.prepare(
    `SELECT
       p.status AS personStatus,
       e.status AS emailStatus,
       r.status AS relationshipStatus,
       a.campaignId
     FROM person_action a
     JOIN person p ON p.issuer = a.issuer AND p.id = a.personId
     JOIN person_email e ON e.issuer = a.issuer AND e.id = a.personEmailId
     LEFT JOIN person_relationship r
       ON r.issuer = a.issuer AND r.id = a.relationshipId
     WHERE a.issuer = ? AND a.id = ?`,
  ).bind(env.IDP_ISSUER, actionId)
    .first<{
      personStatus: string;
      emailStatus: string;
      relationshipStatus: string | null;
      campaignId: string | null;
    }>();
  if (!recipient ||
      recipient.personStatus !== "active" ||
      recipient.emailStatus === "suppressed" ||
      recipient.emailStatus === "merged") {
    return false;
  }
  if (!recipient.campaignId) return true;
  return !recipient.relationshipStatus ||
    !["active", "unsubscribed", "suppressed", "withdrawn"].includes(
      recipient.relationshipStatus,
    );
}

async function buildPersonEmailDispatchMessage(
  env: AppBindings,
  row: PersonOutboxRow,
): Promise<PersonEmailDispatchMessage> {
  const action = await env.APP_DB.prepare(
    `SELECT a.id, a.personId, a.personEmailId, a.relationshipId, a.purpose,
       a.targetStatus, a.payloadJson, a.expiresAt, a.consumedAt, a.cancelledAt,
       a.campaignId, a.createdAt, r.relationType, r.entityCollection, r.entityId
     FROM person_action a
     LEFT JOIN person_relationship r
       ON r.issuer = a.issuer AND r.id = a.relationshipId
     WHERE a.issuer = ? AND a.id = ?`,
  ).bind(env.IDP_ISSUER, row.actionId).first<PersonActionRecord & {
    relationType: string | null;
    entityCollection: string | null;
    entityId: string | null;
  }>();
  if (!action || action.consumedAt || action.cancelledAt ||
      Date.parse(action.expiresAt) <= Date.now()) {
    throw new PersonActionInvalidError();
  }
  if (!(await campaignOutboxStillLive(env, action.id))) {
    throw new PersonActionInvalidError();
  }
  if (!(await dispatchedRecipientIsLive(env, action.id))) {
    throw new PersonActionInvalidError();
  }
  const token = await createActionToken(
    actionSecret(env),
    env.IDP_ISSUER,
    action,
  );
  const landing = publicAppOrigin(env);
  landing.pathname = action.purpose === "cancel_relationship"
    ? "/engagement/cancel"
    : "/engagement/confirm";
  landing.hash = new URLSearchParams({ token }).toString();
  return {
    id: row.id,
    clientId: env.IDP_CLIENT_ID ?? "",
    dedupeKey: `person-action:${action.id}`,
    kind: "person_action",
    payload: {
      recipients: [row.recipientEmail],
      purpose: action.purpose,
      relationType: action.relationType,
      entityCollection: action.entityCollection,
      entityId: action.entityId,
      url: landing.toString(),
    },
  };
}

async function dispatchPersonEmail(
  env: AppBindings,
  message: PersonEmailDispatchMessage,
): Promise<{ pending?: number; failed?: number }> {
  return callIdentityInternal({
    issuer: env.IDP_ISSUER,
    secret: env.INTERNAL_IDENTITY_SECRET,
    fetcher: env.IDP_FETCHER,
    method: "POST",
    path: "/internal/v1/email",
    body: { ...message },
  });
}

async function flushPersonEmailOutboxBestEffort(
  env: AppBindings,
  dependencies: AudienceDependencies,
  onlyActionId?: string,
): Promise<void> {
  try {
    await flushPersonEmailOutbox(env, dependencies, onlyActionId);
  } catch (error) {
    console.error("person_email_outbox_flush_failed", {
      outcome: "failure",
      reason: error instanceof Error ? error.name : "unknown",
    });
  }
}

interface PersonOutboxRow {
  id: string;
  actionId: string;
  recipientEmail: string;
  attemptCount: number;
}

async function readPersonEmailOutbox(
  database: D1Database,
  issuer: string,
  now: number,
  onlyActionId?: string,
): Promise<PersonOutboxRow[]> {
  const filter = onlyActionId ? "AND actionId = ?" : "";
  const values: Array<string | number> = [issuer, now, now];
  if (onlyActionId) values.push(onlyActionId);
  const result = await database.prepare(
    `SELECT id, actionId, recipientEmail, attemptCount
     FROM person_email_outbox
     WHERE issuer = ?
       AND state IN ('pending', 'failed')
       AND nextAttemptAt <= ?
       AND (leaseUntil IS NULL OR leaseUntil <= ?)
       ${filter}
     ORDER BY createdAt, id
     LIMIT 20`,
  ).bind(...values).all<PersonOutboxRow>();
  return result.results;
}

async function cancelPendingActions(
  database: D1Database,
  issuer: string,
  emailId: string,
  relationshipId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await database.prepare(
    `UPDATE person_action
     SET cancelledAt = ?
     WHERE issuer = ? AND personEmailId = ? AND relationshipId = ?
       AND purpose = 'confirm_relationship'
       AND consumedAt IS NULL AND cancelledAt IS NULL`,
  ).bind(now, issuer, emailId, relationshipId).run();
  await database.prepare(
    `UPDATE person_email_outbox
     SET state = 'handed_off', lastError = 'superseded', leaseUntil = NULL,
         updatedAt = ?
     WHERE issuer = ? AND state IN ('pending', 'sending')
       AND actionId IN (
         SELECT id FROM person_action
         WHERE issuer = ? AND personEmailId = ? AND relationshipId = ?
           AND cancelledAt = ?
       )`,
  ).bind(now, issuer, issuer, emailId, relationshipId, now).run();
}

async function readPreferredVerifiedEmail(
  database: D1Database,
  issuer: string,
  personId: string,
): Promise<PersonEmailRecord | null> {
  return database.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId = ? AND status = 'verified'
     ORDER BY verifiedAt DESC, createdAt, id
     LIMIT 1`,
  ).bind(issuer, personId).first<PersonEmailRecord>();
}

async function readEmail(
  database: D1Database,
  issuer: string,
  id: string,
): Promise<PersonEmailRecord> {
  const email = await database.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, id).first<PersonEmailRecord>();
  if (!email) throw new PersonNotFoundError();
  return email;
}

async function readRelationship(
  database: D1Database,
  issuer: string,
  id: string,
): Promise<PersonRelationshipRecord> {
  const relationship = await database.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, version,
       createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, id).first<PersonRelationshipRecord>();
  if (!relationship) throw new PersonNotFoundError();
  return relationship;
}

async function enforceAudienceRateLimit(c: AudienceContext): Promise<void> {
  const binding = c.env.AUDIENCE_RATE_LIMIT;
  if (!binding) throw new AudienceConfigurationError();
  const ip = c.req.header("CF-Connecting-IP")?.trim() || "unknown-ip";
  const digest = await sha256Base64Url(ip);
  try {
    const result = await binding.limit({ key: `audience:${digest}` });
    if (!result?.success) throw new AudienceRateLimitedError();
  } catch (error) {
    if (error instanceof AudienceRateLimitedError) throw error;
    throw new AudienceConfigurationError();
  }
}

async function verifyTurnstile(
  c: AudienceContext,
  dependencies: AudienceDependencies,
  token: string,
): Promise<void> {
  await (dependencies.verifyTurnstile ?? verifyAudienceTurnstile)({
    secret: c.env.TURNSTILE_SECRET,
    token,
    remoteIp: c.req.header("CF-Connecting-IP") ?? null,
    expectedHostnames: expectedHostnames(c.env),
  });
}

function expectedHostnames(env: AppBindings): Set<string> {
  return new Set(
    env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
      .map((origin) => new URL(origin).hostname),
  );
}

function actionSecret(env: AppBindings): string {
  const secret = env.PERSON_ACTION_SECRET;
  if (!secret || secret.length < 32) throw new AudienceConfigurationError();
  return secret;
}

function publicAppOrigin(env: AppBindings): URL {
  if (!env.PUBLIC_APP_ORIGIN) throw new AudienceConfigurationError();
  let origin: URL;
  try {
    origin = new URL(env.PUBLIC_APP_ORIGIN);
  } catch {
    throw new AudienceConfigurationError();
  }
  if (
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    !env.ALLOWED_ORIGINS.split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => new URL(value).origin)
      .includes(origin.origin)
  ) {
    throw new AudienceConfigurationError();
  }
  return origin;
}

function requiredTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new AudienceConfigurationError();
  return tenantId;
}

function requireConfiguredCollection(
  env: AppBindings,
  collection: string,
): void {
  let definitions: unknown;
  try {
    definitions = JSON.parse(env.ENTITY_COLLECTIONS_JSON ?? "{}") as unknown;
  } catch {
    throw new AudienceConfigurationError();
  }
  if (
    !definitions ||
    typeof definitions !== "object" ||
    Array.isArray(definitions) ||
    !Object.hasOwn(definitions, collection)
  ) {
    throw new EntityNotFoundError();
  }
}

function accepted(c: AudienceContext): Response {
  return c.json({ status: "accepted" }, 202, {
    "Cache-Control": "no-store",
  });
}

function publicAudienceError(c: AudienceContext, error: unknown): Response {
  if (error instanceof AudienceRateLimitedError) {
    return c.json({ error: "rate_limited" }, 429, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof TurnstileRejected) {
    return c.json({ error: "forbidden" }, 403, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof TurnstileUnavailable ||
      error instanceof AudienceConfigurationError) {
    return c.json({ error: "service_unavailable" }, 503, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof EntityNotFoundError) {
    return c.json({ error: "invalid_request" }, 400, {
      "Cache-Control": "no-store",
    });
  }
  throw error;
}

function authenticatedAudienceError(
  c: AudienceContext,
  error: unknown,
): Response {
  if (error instanceof AuthenticatedNewsletterUnavailableError) {
    return c.json({ error: "identity_email_unavailable" }, 403, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof NewsletterConfirmationNotPendingError) {
    return c.json({ error: "newsletter_confirmation_not_pending" }, 409, {
      "Cache-Control": "no-store",
    });
  }
  return publicAudienceError(c, error);
}

async function personResponse(
  env: AppBindings,
  personId: string,
  includeIdentifiers = false,
) {
  const aggregate = await readPersonAggregate(
    env.APP_DB,
    env.IDP_ISSUER,
    personId,
  );
  const payments = await readPersonPayments(
    env.APP_DB,
    env.IDP_ISSUER,
    aggregate.person.id,
  );
  return {
    ...personSummary(aggregate.person),
    emails: aggregate.emails.map(emailResponse),
    ...(includeIdentifiers
      ? { identifiers: aggregate.identifiers.map(identifierResponse) }
      : {}),
    relationships: aggregate.relationships.map(relationshipResponse),
    memberships: aggregate.memberships.map((membership) => ({
      id: membership.id,
      subject: membership.subject,
      email: membership.email,
      displayName: membership.displayName,
      status: membership.status,
      roles: JSON.parse(membership.rolesJson) as string[],
      version: membership.version,
      createdAt: membership.createdAt,
      updatedAt: membership.updatedAt,
    })),
    payments: payments.map((payment) => ({
      id: payment.id,
      provider: payment.provider,
      relationshipId: payment.relationshipId,
      paymentType: payment.paymentType,
      status: payment.status,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      occurredAt: payment.occurredAt,
      reconciliationStatus: payment.reconciliationStatus,
    })),
  };
}

function personSummary(person: PersonRecord) {
  return {
    id: person.id,
    displayName: person.displayName,
    status: person.status,
    attributes: JSON.parse(person.attributesJson) as Record<string, unknown>,
    source: person.source,
    createdAt: person.createdAt,
    updatedAt: person.updatedAt,
  };
}

function emailResponse(email: PersonEmailRecord) {
  return {
    id: email.id,
    email: email.email,
    status: email.status,
    verifiedAt: email.verifiedAt,
  };
}

function identifierResponse(
  identifier: Awaited<ReturnType<typeof addPersonIdentifier>>,
) {
  return {
    id: identifier.id,
    namespace: identifier.namespace,
    externalId: identifier.externalId,
    status: identifier.status,
    verifiedAt: identifier.verifiedAt,
  };
}

function relationshipResponse(relationship: PersonRelationshipRecord) {
  return {
    id: relationship.id,
    personId: relationship.personId,
    relationType: relationship.relationType,
    entity: {
      collection: relationship.entityCollection,
      id: relationship.entityId,
    },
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
  };
}

async function auditPersonAction(
  c: AudienceContext,
  action: string,
  targetPersonId: string,
  details: Record<string, unknown>,
): Promise<void> {
  await c.env.APP_DB.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    c.get("identity").sub,
    action,
    targetPersonId,
    JSON.stringify(details),
    new Date().toISOString(),
  ).run();
}

async function parseJsonBody(request: Request): Promise<unknown | null> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]
    .trim().toLowerCase();
  if (contentType !== "application/json") return null;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_AUDIENCE_BODY);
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

function nowIso(value: number): string {
  return new Date(value).toISOString();
}

async function requireDelegate(
  c: AudienceContext,
  dependencies: AudienceDependencies,
): Promise<void> {
  if (!dependencies.requireDelegateAdmin) throw new AudienceConfigurationError();
  await dependencies.requireDelegateAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function requireTenant(
  c: AudienceContext,
  dependencies: AudienceDependencies,
): Promise<void> {
  if (!dependencies.requireTenantAdmin) throw new AudienceConfigurationError();
  await dependencies.requireTenantAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

class AudienceConfigurationError extends Error {
  constructor() {
    super("Audience workflow configuration is unavailable");
    this.name = "AudienceConfigurationError";
  }
}

class AudienceRateLimitedError extends Error {
  constructor() {
    super("Audience workflow rate limit exceeded");
    this.name = "AudienceRateLimitedError";
  }
}

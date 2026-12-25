import { type Context, type Hono } from "hono";
import { z } from "zod";
import {
  flushPersonEmailOutbox,
  type PersonEmailDispatchMessage,
} from "./audience.js";
import {
  CommunicationEvidenceConfigurationError,
  CommunicationEvidenceConflictError,
  CommunicationEvidenceNotFoundError,
  communicationEvidenceImportSchema,
  importCommunicationEvidence,
  readCommunicationEvidenceJob,
} from "./communication-evidence.js";
import { registerCommunicationCampaignRoutes } from "./communication-campaigns.js";
import { registerCommunicationReconciliationRoutes } from
  "./communication-reconciliation.js";
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from "./body.js";
import { sha256Base64Url } from "./internal-identity.js";
import {
  addPersonIdentifier,
  createOrUpdateRelationship,
  createPerson,
  createPersonEmail,
  ensurePersonForIdentity,
  findPersonByEmail,
  hasLiveCommunicationPreferenceAction,
  personEmailDigest,
  transitionRelationship,
  type PersonEmailRecord,
  type PersonRelationshipRecord,
} from "./people.js";
import type { AppBindings, Variables } from "./worker.js";

type CommunicationContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type CommunicationApp = Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

export interface CommunicationDependencies {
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

type CommunicationState =
  | "none"
  | "candidate"
  | "pending"
  | "active"
  | "unsubscribed"
  | "suppressed";

interface CommunicationList {
  collection: string;
  id: string;
  relationType: string;
  displayName: string | null;
}

interface EvidenceImportJob {
  id: string;
  provider: string;
  status: "running" | "completed" | "failed";
  importedCount: number;
  duplicateCount: number;
  candidateCount: number;
  suppressedCount: number;
  reviewCount: number;
  failureCount: number;
  details: Record<string, unknown>;
  createdAt: string;
  completedAt: string | null;
}

interface ReconfirmationJob {
  id: string;
  status: "preview" | "running" | "completed" | "failed";
  candidateCount: number;
  skippedSuppressedCount: number;
  queuedCount: number;
  failedCount: number;
  selectedPersonIds: string[];
  targetLists: Array<{ listCollection: string; listId: string }>;
  details: Record<string, unknown>;
  createdAt: string;
  completedAt: string | null;
}

const MAX_IMPORT_BODY = 256 * 1024;
const ACTION_RESEND_SECONDS = 60;
const ACTION_TTL_SECONDS = 60 * 60;
const slug = z.string().trim().min(1).max(64).regex(
  /^[a-z][a-z0-9_.-]*$/u,
);
const identifier = z.string().trim().min(1).max(240);
const listReferenceSchema = z.object({
  listCollection: slug,
  listId: identifier,
}).strict();
const targetListsSchema = z.array(listReferenceSchema).min(1).max(10).refine(
  (lists) => new Set(
    lists.map((list) => `${list.listCollection}:${list.listId}`),
  ).size === lists.length,
  "Communication lists must be unique",
);
const communicationRequestSchema = z.object({
  consentText: z.string().trim().min(1).max(500).optional(),
  attributes: z.record(z.string(), z.unknown()).default({}),
}).strict();
const evidenceReviewSchema = z.object({
  personId: identifier,
  decision: z.enum(["matched", "approved", "rejected"]),
}).strict();
const communicationStatusFilterSchema = z.object({
  source: identifier.optional(),
  listCollection: slug.optional(),
  listId: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: identifier.optional(),
}).strict().refine(
  (value) =>
    (value.listCollection === undefined) === (value.listId === undefined),
  "List collection and ID must be provided together",
);
const candidatePersonSchema = z.array(identifier).min(1).max(200);
const reconfirmationStartSchema = z.object({
  action: z.literal("preview"),
  personIds: candidatePersonSchema,
  targetLists: targetListsSchema,
  source: identifier.optional(),
}).strict();
const reconfirmationExecuteSchema = z.object({
  action: z.literal("execute"),
  previewJobId: identifier,
}).strict();
const reconfirmationRequestSchema = z.discriminatedUnion("action", [
  reconfirmationStartSchema,
  reconfirmationExecuteSchema,
]);
const exportSchema = listReferenceSchema.extend({
  relationStatus: z.literal("active").default("active"),
}).strict();
const hubspotContactSchema = z.object({
  externalObjectId: identifier,
  email: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200).optional(),
  observedAt: z.iso.datetime(),
  subscriptionStatus: z.enum([
    "subscribed",
    "unsubscribed",
    "not_specified",
    "unknown",
  ]).default("unknown"),
  subscriptionHistory: z.array(z.object({
    status: identifier,
    observedAt: z.iso.datetime(),
  }).strict()).max(200).default([]),
  segmentMemberships: z.array(identifier).max(500).default([]),
  recipientHistory: z.array(identifier).max(500).default([]),
  globalUnsubscribed: z.boolean().default(false),
  hardBounced: z.boolean().default(false),
  quarantined: z.boolean().default(false),
  spamReported: z.boolean().default(false),
  deletedAt: z.iso.datetime().nullable().optional(),
  rawReference: identifier.optional(),
  targetLists: targetListsSchema,
}).strict();
const evidenceImportSchema = z.object({
  provider: z.literal("hubspot"),
  sourceReference: identifier,
  contacts: z.array(hubspotContactSchema).min(1).max(200),
}).strict();

function legacyEvidenceImportRequiresTenant(
  input: z.infer<typeof evidenceImportSchema>,
): boolean {
  return input.contacts.some((contact) =>
    contact.globalUnsubscribed ||
    contact.hardBounced ||
    contact.quarantined ||
    contact.spamReported ||
    [
      contact.subscriptionStatus,
      ...contact.subscriptionHistory.map((item) => item.status),
    ].includes("unsubscribed")
  );
}

export function registerCommunicationRoutes(
  app: CommunicationApp,
  dependencies: CommunicationDependencies = {},
): void {
  app.get("/v1/communications/lists", async (c) => {
    return c.json({ lists: await listCommunicationLists(c) }, 200, {
      "Cache-Control": "no-store",
    });
  });
  registerMemberCommunicationRoutes(app, dependencies);
  registerAdminCommunicationRoutes(app, dependencies);
  registerCommunicationCampaignRoutes(app, dependencies);
  registerCommunicationReconciliationRoutes(app, dependencies);
}

function registerMemberCommunicationRoutes(
  app: CommunicationApp,
  dependencies: CommunicationDependencies,
): void {
  const statePath =
    "/v1/communications/me/:listCollection/:listId";
  app.get(statePath, async (c) => {
    try {
      return c.json(await readAuthenticatedCommunicationState(c), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.post(statePath, async (c) => {
    const parsed = communicationRequestSchema.safeParse(
      await parseImportBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const state = await requestCommunicationConfirmation(
        c,
        dependencies,
        parsed.data,
      );
      return c.json(state, state.status === "pending" ? 202 : 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.post(`${statePath}/confirmation`, async (c) => {
    try {
      const state = await resendCommunicationConfirmation(c, dependencies);
      return c.json(state, 202, { "Cache-Control": "no-store" });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.delete(statePath, async (c) => {
    try {
      return c.json(await withdrawCommunication(c), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
}

function registerAdminCommunicationRoutes(
  app: CommunicationApp,
  dependencies: CommunicationDependencies,
): void {
  app.post("/v1/admin/evidence-imports", async (c) => {
    const input = await parseImportBody(c.req.raw);
    if (
      input &&
      typeof input === "object" &&
      "records" in input &&
      "batchKey" in input
    ) {
      await requireTenant(c, dependencies);
      const parsed = communicationEvidenceImportSchema.safeParse(input);
      if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
      try {
        return c.json(
          await importCommunicationEvidence(c, parsed.data),
          202,
          { "Cache-Control": "no-store" },
        );
      } catch (error) {
        return communicationError(c, error);
      }
    }
    await requireDelegate(c, dependencies);
    const parsed = evidenceImportSchema.safeParse(
      input,
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    if (legacyEvidenceImportRequiresTenant(parsed.data)) {
      await requireTenant(c, dependencies);
    }
    return c.json(await importHubspotEvidence(c, parsed.data), 202, {
      "Cache-Control": "no-store",
    });
  });
  app.get("/v1/admin/evidence-imports/:jobId", async (c) => {
    await requireDelegate(c, dependencies);
    try {
      return c.json(await readImportJob(c, c.req.param("jobId")), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.post("/v1/admin/communication-evidence-imports", async (c) => {
    await requireTenant(c, dependencies);
    const parsed = communicationEvidenceImportSchema.safeParse(
      await parseImportBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      return c.json(
        await importCommunicationEvidence(c, parsed.data),
        202,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.get("/v1/admin/communication-evidence-imports/:jobId", async (c) => {
    await requireDelegate(c, dependencies);
    try {
      return c.json(
        await readCommunicationEvidenceJob(c, c.req.param("jobId")),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.patch("/v1/admin/evidence/:evidenceId/review", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = evidenceReviewSchema.safeParse(
      await parseImportBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      await reviewEvidence(c, c.req.param("evidenceId"), parsed.data);
      return c.json({ status: parsed.data.decision }, 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  registerAdminCommunicationQueryRoutes(app, dependencies);
}

function registerAdminCommunicationQueryRoutes(
  app: CommunicationApp,
  dependencies: CommunicationDependencies,
): void {
  app.get("/v1/admin/communications/candidates", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = communicationStatusFilterSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    return c.json(await listCommunicationCandidates(c, parsed.data), 200, {
      "Cache-Control": "no-store",
    });
  });
  app.get("/v1/admin/communications/suppressions", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = communicationStatusFilterSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    return c.json(await listCommunicationSuppressions(c, parsed.data), 200, {
      "Cache-Control": "no-store",
    });
  });
  app.post("/v1/admin/communications/reconfirmations", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = reconfirmationRequestSchema.safeParse(
      await parseImportBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    if (parsed.data.action === "execute") {
      await requireTenant(c, dependencies);
    }
    try {
      const job = parsed.data.action === "preview"
        ? await previewReconfirmation(c, parsed.data, dependencies)
        : await executeReconfirmation(c, parsed.data.previewJobId, dependencies);
      return c.json(job, parsed.data.action === "preview" ? 200 : 202, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.get("/v1/admin/communications/reconfirmations/:jobId", async (c) => {
    await requireDelegate(c, dependencies);
    try {
      return c.json(await readReconfirmationJob(c, c.req.param("jobId")), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.post("/v1/admin/communications/reconfirmations/:jobId/retry", async (c) => {
    await requireTenant(c, dependencies);
    try {
      return c.json(
        await retryReconfirmation(c, c.req.param("jobId")!, dependencies),
        202,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return communicationError(c, error);
    }
  });
  app.get("/v1/admin/communications/exports", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = exportSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      return c.json(await exportCommunicationRecipients(c, parsed.data), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return communicationError(c, error);
    }
  });
}

async function listCommunicationLists(
  c: CommunicationContext,
): Promise<CommunicationList[]> {
  const rows = await c.env.APP_DB.prepare(
    `SELECT collection, id, dataJson
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND status = 'published'
       AND (
         collection = 'newsletters' OR
         json_extract(dataJson, '$.communication.relationType') IS NOT NULL
       )
     ORDER BY collection, id`,
  ).bind(c.env.IDP_ISSUER, requiredTenantId(c.env)).all<{
    collection: string;
    id: string;
    dataJson: string;
  }>();
  return rows.results.map(toCommunicationList);
}

function toCommunicationList(row: {
  collection: string;
  id: string;
  dataJson: string;
}): CommunicationList {
  const data = JSON.parse(row.dataJson) as Record<string, unknown>;
  const communication =
    data.communication && typeof data.communication === "object"
      ? data.communication as Record<string, unknown>
      : {};
  const configuredType = slug.safeParse(communication.relationType);
  if (
    (!configuredType.success && row.collection !== "newsletters") ||
    (configuredType.success && !configuredType.data.endsWith("_subscriber"))
  ) {
    throw new CommunicationNotFoundError();
  }
  const relationType = configuredType.success
    ? configuredType.data
    : "newsletter_subscriber";
  return {
    collection: row.collection,
    id: row.id,
    relationType,
    displayName: typeof communication.displayName === "string"
      ? communication.displayName
      : typeof data.name === "string" ? data.name : null,
  };
}

async function readAuthenticatedCommunicationState(
  c: CommunicationContext,
) {
  const target = communicationPathReference(c);
  const list = await requireCommunicationList(
    c,
    target.listCollection,
    target.listId,
  );
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    c.get("identity"),
  );
  return communicationState(
    list,
    await readCommunicationRelationship(c, person.id, list),
  );
}

export async function requestCommunicationConfirmation(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
  input: z.infer<typeof communicationRequestSchema>,
) {
  const target = communicationPathReference(c);
  const list = await requireCommunicationList(
    c,
    target.listCollection,
    target.listId,
  );
  return requestCommunicationConfirmationForList(
    c,
    dependencies,
    { listCollection: list.collection, listId: list.id },
    input,
  );
}

export async function requestCommunicationConfirmationForList(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
  target: { listCollection: string; listId: string },
  input: z.infer<typeof communicationRequestSchema> = { attributes: {} },
  options: { respectSuppression?: boolean } = {},
) {
  const list = await requireCommunicationList(
    c,
    target.listCollection,
    target.listId,
  );
  const identity = c.get("identity");
  if (!identity.email) throw new CommunicationUnavailableError();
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
    throw new CommunicationUnavailableError();
  }
  let relationship = await readCommunicationRelationship(c, person.id, list);
  if (relationship?.status === "active") {
    return communicationState(list, relationship);
  }
  if (
    options.respectSuppression &&
    (email.status === "suppressed" || relationship?.status === "suppressed")
  ) {
    return communicationState(list, relationship);
  }
  relationship = await createOrUpdateRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      personId: person.id,
      relationType: list.relationType,
      entityCollection: list.collection,
      entityId: list.id,
      status: "pending",
      attributes: {
        ...input.attributes,
        consent: true,
        ...(input.consentText ? { consentText: input.consentText } : {}),
        requestedAt: new Date().toISOString(),
      },
      source: "authenticated_communication_request",
    },
  );
  await issueCommunicationAction(c, dependencies, relationship, email);
  return communicationState(
    list,
    await readCommunicationRelationship(c, person.id, list),
  );
}

async function resendCommunicationConfirmation(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
) {
  const target = communicationPathReference(c);
  const list = await requireCommunicationList(
    c,
    target.listCollection,
    target.listId,
  );
  const identity = c.get("identity");
  if (!identity.email) throw new CommunicationUnavailableError();
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    identity,
  );
  const relationship = await readCommunicationRelationship(c, person.id, list);
  if (relationship?.status !== "pending") {
    throw new CommunicationConfirmationNotPendingError();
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
    throw new CommunicationUnavailableError();
  }
  await issueCommunicationAction(c, dependencies, relationship, email);
  return communicationState(
    list,
    await readCommunicationRelationship(c, person.id, list),
  );
}

async function withdrawCommunication(c: CommunicationContext) {
  const target = communicationPathReference(c);
  const list = await requireCommunicationList(
    c,
    target.listCollection,
    target.listId,
  );
  const person = await ensurePersonForIdentity(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    c.get("identity"),
  );
  const relationship = await readCommunicationRelationship(c, person.id, list);
  if (!relationship) return communicationState(list, null);
  const now = new Date().toISOString();
  if (relationship.status !== "unsubscribed") {
    await transitionRelationship(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      relationship.id,
      {
        status: "unsubscribed",
        action: "authenticated_withdrawal",
        actorSubject: c.get("identity").sub,
      },
    );
    await cancelRelationshipActions(c, relationship.id, now);
  }

  await c.env.APP_DB.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     ) VALUES (?, ?, ?, 'communication_subscription_withdrawn', ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    c.get("identity").sub,
    c.get("identity").sub,
    JSON.stringify({
      relationshipId: relationship.id,
      listCollection: list.collection,
      listId: list.id,
      status: "unsubscribed",
    }),
    now,
  ).run();
  return communicationState(
    list,
    await readCommunicationRelationship(c, person.id, list),
  );
}

function communicationPathReference(
  c: CommunicationContext,
): { listCollection: string; listId: string } {
  const listCollection = slug.safeParse(c.req.param("listCollection"));
  const listId = identifier.safeParse(c.req.param("listId"));
  if (!listCollection.success || !listId.success) {
    throw new CommunicationNotFoundError();
  }
  return {
    listCollection: listCollection.data,
    listId: listId.data,
  };
}

async function requireCommunicationList(
  c: CommunicationContext,
  collection: string,
  id: string,
): Promise<CommunicationList> {
  requireConfiguredCollection(c.env, collection);
  const parsedCollection = slug.safeParse(collection);
  const parsedId = identifier.safeParse(id);
  if (!parsedCollection.success || !parsedId.success) {
    throw new CommunicationNotFoundError();
  }
  const row = await c.env.APP_DB.prepare(
    `SELECT collection, id, dataJson
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ?
       AND id = ? AND status = 'published'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    collection,
    id,
  ).first<{ collection: string; id: string; dataJson: string }>();
  if (!row) throw new CommunicationNotFoundError();
  return toCommunicationList(row);
}

function requireConfiguredCollection(
  env: AppBindings,
  collection: string,
): void {
  let definitions: unknown;
  try {
    definitions = JSON.parse(env.ENTITY_COLLECTIONS_JSON ?? "{}") as unknown;
  } catch {
    throw new CommunicationConfigurationError();
  }
  if (
    !definitions ||
    typeof definitions !== "object" ||
    Array.isArray(definitions) ||
    !Object.hasOwn(definitions, collection)
  ) {
    throw new CommunicationNotFoundError();
  }
}

async function readCommunicationRelationship(
  c: CommunicationContext,
  personId: string,
  list: CommunicationList,
): Promise<PersonRelationshipRecord | null> {
  return c.env.APP_DB.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, supersededById,
       version, createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND personId = ? AND relationType = ?
       AND entityCollection = ? AND entityId = ?
       AND supersededById IS NULL`,
  ).bind(
    c.env.IDP_ISSUER,
    personId,
    list.relationType,
    list.collection,
    list.id,
  ).first<PersonRelationshipRecord>();
}

function communicationState(
  list: CommunicationList,
  relationship: PersonRelationshipRecord | null,
) {
  const status = relationship
    ? communicationStatus(relationship.status)
    : "none";
  return {
    listCollection: list.collection,
    listId: list.id,
    relationType: list.relationType,
    relationshipId: relationship?.id ?? null,
    status,
    updatedAt: relationship?.updatedAt ?? null,
  };
}

function communicationStatus(status: string): CommunicationState {
  if (
    status === "candidate" ||
    status === "pending" ||
    status === "active" ||
    status === "unsubscribed" ||
    status === "suppressed"
  ) {
    return status;
  }
  throw new CommunicationUnavailableError();
}

async function issueCommunicationAction(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
  relationship: PersonRelationshipRecord,
  email: PersonEmailRecord,
): Promise<void> {
  const now = new Date().toISOString();
  if (await hasLiveCommunicationPreferenceAction(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    relationship.id,
  )) {
    return;
  }
  const cutoff = new Date(
    Date.now() - ACTION_RESEND_SECONDS * 1000,
  ).toISOString();
  const recent = await c.env.APP_DB.prepare(
    `SELECT 1 AS found
     FROM person_action
     WHERE issuer = ? AND relationshipId = ?
       AND purpose = 'confirm_relationship'
       AND consumedAt IS NULL AND cancelledAt IS NULL
       AND createdAt > ?`,
  ).bind(c.env.IDP_ISSUER, relationship.id, cutoff)
    .first<{ found: number }>();
  if (recent) return;
  const actionId = crypto.randomUUID();
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND relationshipId = ?
         AND purpose = 'confirm_relationship'
         AND consumedAt IS NULL AND cancelledAt IS NULL`,
    ).bind(now, c.env.IDP_ISSUER, relationship.id),
    c.env.APP_DB.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, createdAt
       ) VALUES (?, ?, ?, ?, ?, 'confirm_relationship', 'active', '{}', ?, ?)`,
    ).bind(
      actionId,
      c.env.IDP_ISSUER,
      relationship.personId,
      email.id,
      relationship.id,
      new Date(Date.now() + ACTION_TTL_SECONDS * 1000).toISOString(),
      now,
    ),
    c.env.APP_DB.prepare(
      `INSERT INTO person_email_outbox (
         id, issuer, actionId, recipientEmail, state, attemptCount,
         nextAttemptAt, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      actionId,
      email.email,
      Date.now(),
      now,
      now,
    ),
  ]);
  await flushPersonEmailOutbox(c.env, {
    dispatchEmail: dependencies.dispatchEmail,
  }, actionId);
}

async function cancelRelationshipActions(
  c: CommunicationContext,
  relationshipId: string,
  now: string,
): Promise<void> {
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND relationshipId = ?
         AND consumedAt IS NULL AND cancelledAt IS NULL`,
    ).bind(now, c.env.IDP_ISSUER, relationshipId),
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND relationshipId IS NULL
         AND consumedAt IS NULL AND cancelledAt IS NULL
         AND EXISTS (
           SELECT 1
           FROM json_each(payloadJson, '$.relationshipIds') selected
           WHERE selected.value = ?
         )`,
    ).bind(now, c.env.IDP_ISSUER, relationshipId),
    c.env.APP_DB.prepare(
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'superseded',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND cancelledAt = ?
             AND (
               relationshipId = ? OR EXISTS (
                 SELECT 1
                 FROM json_each(payloadJson, '$.relationshipIds') selected
                 WHERE selected.value = ?
               )
             )
         )`,
    ).bind(
      now,
      c.env.IDP_ISSUER,
      c.env.IDP_ISSUER,
      now,
      relationshipId,
      relationshipId,
    ),
  ]);
}

async function importHubspotEvidence(
  c: CommunicationContext,
  input: z.infer<typeof evidenceImportSchema>,
): Promise<EvidenceImportJob> {
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  await insertImportJob(c, jobId, input, now);
  const counts = {
    imported: 0,
    duplicate: 0,
    candidate: 0,
    suppressed: 0,
    review: 0,
    failure: 0,
  };
  for (const contact of input.contacts) {
    try {
      const result = await importHubspotContact(c, jobId, contact);
      counts.imported += result.imported;
      counts.duplicate += result.duplicate;
      counts.candidate += result.candidate ? 1 : 0;
      counts.suppressed += result.suppressed ? 1 : 0;
      counts.review += result.review ? 1 : 0;
    } catch {
      counts.failure += 1;
    }
  }
  await finishImportJob(c, jobId, counts);
  await auditCommunicationOperation(c, "communication_evidence_imported", {
    jobId,
    provider: "hubspot",
    importedCount: counts.imported,
    duplicateCount: counts.duplicate,
    candidateCount: counts.candidate,
    suppressedCount: counts.suppressed,
    reviewCount: counts.review,
    failureCount: counts.failure,
  });
  return readImportJob(c, jobId);
}

async function insertImportJob(
  c: CommunicationContext,
  jobId: string,
  input: z.infer<typeof evidenceImportSchema>,
  now: string,
): Promise<void> {
  await c.env.APP_DB.prepare(
    `INSERT INTO person_import_job (
       id, issuer, tenantId, provider, status, detailsJson, createdBy,
       createdAt
     ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
  ).bind(
    jobId,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    input.provider,
    JSON.stringify({ sourceReference: input.sourceReference }),
    c.get("identity").sub,
    now,
  ).run();
}

async function finishImportJob(
  c: CommunicationContext,
  jobId: string,
  counts: {
    imported: number;
    duplicate: number;
    candidate: number;
    suppressed: number;
    review: number;
    failure: number;
  },
): Promise<void> {
  await c.env.APP_DB.prepare(
    `UPDATE person_import_job
     SET status = ?, importedCount = ?, duplicateCount = ?,
         candidateCount = ?, suppressedCount = ?, reviewCount = ?,
         failureCount = ?, completedAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    counts.failure > 0 ? "failed" : "completed",
    counts.imported,
    counts.duplicate,
    counts.candidate,
    counts.suppressed,
    counts.review,
    counts.failure,
    new Date().toISOString(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).run();
}

async function importHubspotContact(
  c: CommunicationContext,
  jobId: string,
  contact: z.infer<typeof hubspotContactSchema>,
): Promise<{
  imported: number;
  duplicate: number;
  candidate: boolean;
  suppressed: boolean;
  review: boolean;
}> {
  const lists = [];
  for (const target of contact.targetLists) {
    lists.push(await requireCommunicationList(
      c,
      target.listCollection,
      target.listId,
    ));
  }
  const match = await resolveImportedPerson(c, contact);
  const facts = normalizeHubspotFacts(contact);
  const suppressed =
    hubspotIsSuppressed(contact) || match.email.status === "suppressed";
  const relationships = await applyHubspotRelationshipStates(
    c,
    {
      match,
      lists,
      suppressed,
      reapplySuppression: false,
      observedAt: hubspotSuppressionObservedAt(contact) ??
        contact.observedAt,
    },
  );
  const evidence = await importHubspotFacts(c, {
    jobId,
    match,
    contact,
    facts,
    lists,
    relationships,
  });
  if (evidence.newSuppression) {
    await applyHubspotRelationshipStates(c, {
      match,
      lists,
      suppressed,
      reapplySuppression: true,
      observedAt: hubspotSuppressionObservedAt(contact) ??
        contact.observedAt,
    });
  }
  if (evidence.newSuppression && hubspotHasGlobalSuppression(contact)) {
    await suppressImportedEmail(
      c,
      match.email.id,
      match.review
        ? new Date().toISOString()
        : hubspotSuppressionObservedAt(contact) ?? contact.observedAt,
    );
  }
  return {
    imported: evidence.imported,
    duplicate: evidence.duplicate,
    candidate: !suppressed,
    suppressed,
    review: match.review,
  };
}

async function applyHubspotRelationshipStates(
  c: CommunicationContext,
  input: {
    match: { personId: string; review: boolean };
    lists: CommunicationList[];
    suppressed: boolean;
    reapplySuppression: boolean;
    observedAt: string;
  },
): Promise<Map<string, PersonRelationshipRecord>> {
  const relationships = new Map<string, PersonRelationshipRecord>();
  for (const list of input.lists) {
    const relationship = await applyImportedRelationshipState(
      c,
      {
        match: input.match,
        list,
        suppressed: input.suppressed,
        reapplySuppression: input.reapplySuppression,
        observedAt: input.observedAt,
      },
    );
    if (relationship) relationships.set(relationshipKey(list), relationship);
  }
  return relationships;
}

async function importHubspotFacts(
  c: CommunicationContext,
  input: {
    jobId: string;
    match: {
      personId: string;
      email: PersonEmailRecord;
      review: boolean;
      matchBasis: string;
    };
    contact: z.infer<typeof hubspotContactSchema>;
    facts: Array<{ kind: string; value: unknown; observedAt: string }>;
    lists: CommunicationList[];
    relationships: Map<string, PersonRelationshipRecord>;
  },
): Promise<{
  imported: number;
  duplicate: number;
  newSuppression: boolean;
}> {
  let imported = 0;
  let duplicate = 0;
  let newSuppression = false;
  for (const fact of input.facts) {
    const scopes = hubspotFactIsListScoped(fact) ? input.lists : [null];
    for (const list of scopes) {
      const inserted = await insertPersonEvidence(c, {
        jobId: input.jobId,
        match: input.match,
        contact: input.contact,
        fact,
        list,
        relationship: list
          ? input.relationships.get(relationshipKey(list)) ?? null
          : null,
      });
      imported += Number(inserted);
      duplicate += Number(!inserted);
      newSuppression ||= inserted && hubspotFactIsSuppression(fact);
    }
  }
  return { imported, duplicate, newSuppression };
}

function relationshipKey(list: { collection: string; id: string }): string {
  return `${list.collection}:${list.id}`;
}

function hubspotHasGlobalSuppression(
  contact: z.infer<typeof hubspotContactSchema>,
): boolean {
  return contact.globalUnsubscribed ||
    contact.hardBounced ||
    contact.quarantined ||
    contact.spamReported;
}

async function resolveImportedPerson(
  c: CommunicationContext,
  contact: z.infer<typeof hubspotContactSchema>,
): Promise<{
  personId: string;
  email: PersonEmailRecord;
  review: boolean;
  matchBasis: string;
}> {
  const provider = await c.env.APP_DB.prepare(
    `SELECT i.personId
     FROM person_identifier i
     JOIN person p ON p.issuer = i.issuer AND p.id = i.personId
     WHERE i.issuer = ? AND p.tenantId = ?
       AND i.namespace = 'hubspot_contact'
       AND i.externalId = ? AND i.status = 'active'
       AND p.status = 'active'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    hubspotIdentifierExternalId(c, contact.externalObjectId),
  ).first<{ personId: string }>();
  if (provider) {
    return {
      personId: provider.personId,
      email: await requireImportedEmail(c, provider.personId, contact),
      review: false,
      matchBasis: "provider_identifier",
    };
  }
  const digest = await personEmailDigest(contact.email);
  const matches = await c.env.APP_DB.prepare(
    `SELECT e.id, e.personId, e.status
     FROM person_email e
     JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     WHERE e.issuer = ? AND p.tenantId = ? AND p.status = 'active'
       AND e.emailDigest = ?
       AND e.status IN ('verified', 'suppressed')
     ORDER BY e.id
     LIMIT 2`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    digest,
  ).all<{ id: string; personId: string; status: string }>();
  const matchedEmail = matches.results.find(
    (candidate) => candidate.status === "suppressed",
  ) ?? (matches.results.length === 1 ? matches.results[0] : undefined);
  if (matchedEmail) {
    const personId = matchedEmail.personId;
    await addProviderIdentifier(c, personId, contact);
    return {
      personId,
      email: await requireImportedEmail(c, personId, contact),
      review: matches.results.length > 1,
      matchBasis: matchedEmail.status === "verified"
        ? "verified_email"
        : "suppressed_email",
    };
  }
  const person = await createPerson(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      displayName: contact.displayName ?? null,
      source: "hubspot_import",
      attributes: {
        importCandidate: true,
        matchStatus: matches.results.length > 1 ? "ambiguous" : "unmatched",
      },
    },
  );
  const email = await createPersonEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    person.id,
    contact.email,
    "unverified",
    "hubspot_import",
  );
  await addProviderIdentifier(c, person.id, contact);
  return {
    personId: person.id,
    email,
    review: true,
    matchBasis: matches.results.length > 1
      ? "unverified_email_review"
      : "unmatched_email_candidate",
  };
}

async function requireImportedEmail(
  c: CommunicationContext,
  personId: string,
  contact: z.infer<typeof hubspotContactSchema>,
): Promise<PersonEmailRecord> {
  const existing = await c.env.APP_DB.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId = ? AND email = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    personId,
    contact.email.trim().toLowerCase(),
  ).first<PersonEmailRecord>();
  return existing ?? createPersonEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    personId,
    contact.email,
    "unverified",
    "hubspot_import",
  );
}

async function addProviderIdentifier(
  c: CommunicationContext,
  personId: string,
  contact: z.infer<typeof hubspotContactSchema>,
): Promise<void> {
  await addPersonIdentifier(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    personId,
    {
      namespace: "hubspot_contact",
      externalId: hubspotIdentifierExternalId(c, contact.externalObjectId),
      source: "hubspot_import",
      verified: false,
    },
  );
}

function hubspotIdentifierExternalId(
  c: CommunicationContext,
  externalObjectId: string,
): string {
  return `${requiredTenantId(c.env)}:${externalObjectId}`;
}

function normalizeHubspotFacts(
  contact: z.infer<typeof hubspotContactSchema>,
): Array<{ kind: string; value: unknown; observedAt: string }> {
  const facts: Array<{ kind: string; value: unknown; observedAt: string }> = [
    {
      kind: "hubspot_subscription_status",
      value: contact.subscriptionStatus,
      observedAt: contact.observedAt,
    },
  ];
  for (const history of contact.subscriptionHistory) {
    facts.push({
      kind: "hubspot_subscription_status_history",
      value: history.status,
      observedAt: history.observedAt,
    });
  }
  for (const segment of contact.segmentMemberships) {
    facts.push({
      kind: "hubspot_segment_membership",
      value: segment,
      observedAt: contact.observedAt,
    });
  }
  for (const campaign of contact.recipientHistory) {
    facts.push({
      kind: "hubspot_recipient_history",
      value: campaign,
      observedAt: contact.observedAt,
    });
  }
  for (const [kind, value] of [
    ["global_unsubscribe", contact.globalUnsubscribed],
    ["hard_bounce", contact.hardBounced],
    ["quarantine", contact.quarantined],
    ["spam_report", contact.spamReported],
  ] as const) {
    if (value) facts.push({ kind, value: true, observedAt: contact.observedAt });
  }
  if (contact.subscriptionStatus === "unsubscribed") {
    facts.push({
      kind: "unsubscribe",
      value: true,
      observedAt: contact.observedAt,
    });
  }
  if (contact.deletedAt) {
    facts.push({
      kind: "provider_deleted",
      value: contact.deletedAt,
      observedAt: contact.deletedAt,
    });
  }
  return facts;
}

async function insertPersonEvidence(
  c: CommunicationContext,
  insertion: {
    jobId: string;
    match: {
      personId: string;
      email: PersonEmailRecord;
      review: boolean;
      matchBasis: string;
    };
    contact: z.infer<typeof hubspotContactSchema>;
    fact: { kind: string; value: unknown; observedAt: string };
    list: CommunicationList | null;
    relationship: PersonRelationshipRecord | null;
  },
): Promise<boolean> {
  const { jobId, match, contact, fact, list, relationship } = insertion;
  const fingerprint = await sha256Base64Url(
    [
      "hubspot",
      contact.externalObjectId,
      list?.collection ?? "",
      list?.id ?? "",
      fact.kind,
      JSON.stringify(fact.value),
      fact.observedAt,
    ].join(":"),
  );
  const result = await c.env.APP_DB.prepare(
    `INSERT INTO person_evidence (
       id, issuer, tenantId, personId, personEmailId, provider,
       externalObjectId, listCollection, listId, relationshipId,
       evidenceKind, observedValueJson, observedAt,
       importedBy, importJobId, rawReference, fingerprint, confidence,
       reviewStatus, matchBasis, createdAt
     ) VALUES (
       ?, ?, ?, ?, ?, 'hubspot', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     )
     ON CONFLICT(issuer, tenantId, fingerprint) DO NOTHING`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    match.personId,
    match.email.id,
    contact.externalObjectId,
    list?.collection ?? null,
    list?.id ?? null,
    relationship?.id ?? null,
    fact.kind,
    JSON.stringify(fact.value),
    fact.observedAt,
    c.get("identity").sub,
    jobId,
    contact.rawReference ?? null,
    fingerprint,
    match.review ? 70 : 100,
    match.review ? "pending" : "matched",
    match.matchBasis,
    new Date().toISOString(),
  ).run();
  return result.meta.changes === 1;
}

function hubspotIsSuppressed(
  contact: z.infer<typeof hubspotContactSchema>,
): boolean {
  return hubspotSuppressionObservedAt(contact) !== null;
}

function hubspotSuppressionObservedAt(
  contact: z.infer<typeof hubspotContactSchema>,
): string | null {
  const observations = [
    ...contact.subscriptionHistory,
    {
      status: contact.subscriptionStatus,
      observedAt: contact.observedAt,
    },
  ];
  const negative = observations
    .filter((observation) => observation.status === "unsubscribed")
    .sort((left, right) =>
      Date.parse(right.observedAt) - Date.parse(left.observedAt)
    )[0];
  const positive = observations
    .filter((observation) => observation.status === "subscribed")
    .sort((left, right) =>
      Date.parse(right.observedAt) - Date.parse(left.observedAt)
    )[0];
  const suppressedAt: string[] = [];
  if (
    negative &&
    (!positive || Date.parse(negative.observedAt) >= Date.parse(positive.observedAt))
  ) {
    suppressedAt.push(negative.observedAt);
  }
  if (
    contact.globalUnsubscribed ||
    contact.hardBounced ||
    contact.quarantined ||
    contact.spamReported
  ) {
    suppressedAt.push(contact.observedAt);
  }
  return suppressedAt.sort(
    (left, right) => Date.parse(right) - Date.parse(left),
  )[0] ?? null;
}

function hubspotFactIsSuppression(
  fact: { kind: string; value: unknown },
): boolean {
  return fact.kind === "unsubscribe" ||
    fact.kind === "global_unsubscribe" ||
    fact.kind === "hard_bounce" ||
    fact.kind === "quarantine" ||
    fact.kind === "spam_report" ||
    (
      fact.kind.startsWith("hubspot_subscription_status") &&
      fact.value === "unsubscribed"
    );
}

function hubspotFactIsListScoped(
  fact: { kind: string },
): boolean {
  return fact.kind.startsWith("hubspot_subscription_status") ||
    fact.kind === "hubspot_segment_membership" ||
    fact.kind === "hubspot_recipient_history" ||
    fact.kind === "unsubscribe";
}

async function applyImportedRelationshipState(
  c: CommunicationContext,
  input: {
    match: { personId: string; review: boolean };
    list: CommunicationList;
    suppressed: boolean;
    reapplySuppression: boolean;
    observedAt: string;
  },
): Promise<PersonRelationshipRecord | null> {
  const { match, list, suppressed, reapplySuppression, observedAt } = input;
  const existing = await readCommunicationRelationship(c, match.personId, list);
  if (
    existing &&
    (
      !suppressed ||
      !reapplySuppression ||
      existing.status === "suppressed" ||
      Date.parse(observedAt) < Date.parse(existing.updatedAt)
    )
  ) {
    return existing;
  }
  const relationship = await createOrUpdateRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      personId: match.personId,
      relationType: list.relationType,
      entityCollection: list.collection,
      entityId: list.id,
      status: suppressed ? "suppressed" : "candidate",
      attributes: {
        imported: true,
        reviewRequired: match.review,
        suppressionAuthoritative: suppressed,
      },
      source: "hubspot_import",
    },
  );
  if (suppressed) {
    await cancelRelationshipActions(c, relationship.id, new Date().toISOString());
  }
  return relationship;
}

async function suppressImportedEmail(
  c: CommunicationContext,
  emailId: string,
  observedAt: string,
): Promise<void> {
  const now = new Date().toISOString();
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE person_email
       SET status = 'suppressed', updatedAt = ?
       WHERE issuer = ? AND id = ? AND status != 'suppressed'
         AND updatedAt <= ?`,
    ).bind(now, c.env.IDP_ISSUER, emailId, observedAt),
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND personEmailId = ?
         AND consumedAt IS NULL AND cancelledAt IS NULL
         AND EXISTS (
           SELECT 1 FROM person_email
           WHERE issuer = ? AND id = ? AND status = 'suppressed'
             AND updatedAt = ?
         )`,
    ).bind(
      now,
      c.env.IDP_ISSUER,
      emailId,
      c.env.IDP_ISSUER,
      emailId,
      now,
    ),
  ]);
  await c.env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'handed_off', lastError = 'suppressed',
         leaseUntil = NULL, updatedAt = ?
     WHERE issuer = ? AND state IN ('pending', 'sending')
       AND actionId IN (
         SELECT id FROM person_action
         WHERE issuer = ? AND personEmailId = ? AND cancelledAt = ?
       )`,
  ).bind(now, c.env.IDP_ISSUER, c.env.IDP_ISSUER, emailId, now).run();
}

async function readImportJob(
  c: CommunicationContext,
  jobId: string,
): Promise<EvidenceImportJob> {
  const row = await c.env.APP_DB.prepare(
    `SELECT id, provider, status, importedCount, duplicateCount,
       candidateCount, suppressedCount, reviewCount, failureCount, detailsJson,
       createdAt, completedAt
     FROM person_import_job
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).first<Omit<EvidenceImportJob, "details"> & { detailsJson: string }>();
  if (!row) throw new CommunicationNotFoundError();
  const { detailsJson, ...job } = row;
  return { ...job, details: JSON.parse(detailsJson) as Record<string, unknown> };
}

async function reviewEvidence(
  c: CommunicationContext,
  evidenceId: string,
  input: z.infer<typeof evidenceReviewSchema>,
): Promise<void> {
  const evidence = await c.env.APP_DB.prepare(
    `SELECT e.id, e.personId, e.provider, e.externalObjectId,
       p.attributesJson
     FROM person_evidence
      AS e
     LEFT JOIN person AS p ON p.issuer = e.issuer AND p.id = e.personId
      WHERE e.issuer = ? AND e.tenantId = ? AND e.id = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    evidenceId,
  ).first<{
    id: string;
    personId: string | null;
    provider: string;
    externalObjectId: string | null;
    attributesJson: string | null;
  }>();
  const person = await c.env.APP_DB.prepare(
    `SELECT 1 AS found
     FROM person
     WHERE issuer = ? AND tenantId = ? AND id = ? AND status = 'active'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    input.personId,
  ).first<{ found: number }>();
  if (!evidence || !person) throw new CommunicationNotFoundError();
  await c.env.APP_DB.batch(
    evidenceReviewStatements(c, evidence, input),
  );
  await mergeReviewedCandidate(c, evidence, input);
  await auditCommunicationOperation(c, "communication_evidence_reviewed", {
    evidenceId,
    personId: input.personId,
    decision: input.decision,
  });
}

interface ReviewableEvidence {
  id: string;
  personId: string | null;
  provider: string;
  externalObjectId: string | null;
  attributesJson: string | null;
}

function evidenceReviewStatements(
  c: CommunicationContext,
  evidence: ReviewableEvidence,
  input: z.infer<typeof evidenceReviewSchema>,
): D1PreparedStatement[] {
  const scope = evidence.externalObjectId
    ? "provider = ? AND externalObjectId = ?"
    : "id = ?";
  const scopeValues = evidence.externalObjectId
    ? [evidence.provider, evidence.externalObjectId]
    : [evidence.id];
  const evidenceUpdate = c.env.APP_DB.prepare(
    input.decision === "rejected"
      ? `UPDATE person_evidence
         SET reviewStatus = ?
         WHERE issuer = ? AND tenantId = ? AND ${scope}`
      : `UPDATE person_evidence
         SET personId = ?, reviewStatus = ?
         WHERE issuer = ? AND tenantId = ? AND ${scope}`,
  );
  const reviewStatements: D1PreparedStatement[] = [
    input.decision === "rejected"
      ? evidenceUpdate.bind(
          input.decision,
          c.env.IDP_ISSUER,
          requiredTenantId(c.env),
          ...scopeValues,
        )
      : evidenceUpdate.bind(
          input.personId,
          input.decision,
          c.env.IDP_ISSUER,
          requiredTenantId(c.env),
          ...scopeValues,
        ),
  ];
  if (
    input.decision !== "rejected" &&
    evidence.personId &&
    evidence.externalObjectId
  ) {
    const providerNamespace = evidence.provider === "hubspot"
      ? "hubspot_contact"
      : `${evidence.provider}_object`;
    const providerExternalId = evidence.provider === "hubspot"
      ? hubspotIdentifierExternalId(c, evidence.externalObjectId ?? "")
      : `${requiredTenantId(c.env)}:${evidence.externalObjectId}`;
    reviewStatements.push(
      c.env.APP_DB.prepare(
        `UPDATE person_identifier
         SET personId = ?, updatedAt = ?
         WHERE issuer = ? AND namespace = ? AND externalId = ?
           AND status = 'active'`,
      ).bind(
        input.personId,
        new Date().toISOString(),
        c.env.IDP_ISSUER,
        providerNamespace,
        providerExternalId,
      ),
      c.env.APP_DB.prepare(
        `UPDATE person_relationship
         SET personId = ?, version = version + 1, updatedAt = ?
         WHERE issuer = ? AND personId = ? AND status = 'candidate'
           AND NOT EXISTS (
             SELECT 1
             FROM person_relationship target
             WHERE target.issuer = person_relationship.issuer
               AND target.personId = ?
               AND target.relationType = person_relationship.relationType
               AND target.entityCollection =
                 person_relationship.entityCollection
               AND target.entityId = person_relationship.entityId
           )`,
      ).bind(
        input.personId,
        new Date().toISOString(),
        c.env.IDP_ISSUER,
        evidence.personId,
        input.personId,
      ),
      c.env.APP_DB.prepare(
        `UPDATE person_relationship
         SET supersededById = (
           SELECT target.id
           FROM person_relationship target
           WHERE target.issuer = person_relationship.issuer
             AND target.personId = ?
             AND target.relationType = person_relationship.relationType
             AND target.entityCollection =
               person_relationship.entityCollection
             AND target.entityId = person_relationship.entityId
         ), version = version + 1, updatedAt = ?
         WHERE issuer = ? AND personId = ? AND status = 'candidate'
           AND supersededById IS NULL
           AND EXISTS (
             SELECT 1
             FROM person_relationship target
             WHERE target.issuer = person_relationship.issuer
               AND target.personId = ?
               AND target.relationType = person_relationship.relationType
               AND target.entityCollection =
                 person_relationship.entityCollection
               AND target.entityId = person_relationship.entityId
           )`,
      ).bind(
        input.personId,
        new Date().toISOString(),
        c.env.IDP_ISSUER,
        evidence.personId,
        input.personId,
      ),
    );
  }
  return reviewStatements;
}

async function mergeReviewedCandidate(
  c: CommunicationContext,
  evidence: ReviewableEvidence,
  input: z.infer<typeof evidenceReviewSchema>,
): Promise<void> {
  if (input.decision === "rejected") return;
  const attributes = evidence.attributesJson
    ? JSON.parse(evidence.attributesJson) as Record<string, unknown>
    : {};
  if (
    evidence.personId &&
    evidence.personId !== input.personId &&
    attributes.importCandidate === true
  ) {
    await archiveReviewedCandidate(c, evidence.personId, input.personId);
  }
  await c.env.APP_DB.prepare(
    `UPDATE person
     SET attributesJson = json_remove(
       attributesJson, '$.importCandidate', '$.matchStatus'
     ),
         updatedAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    new Date().toISOString(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    input.personId,
  ).run();
}

async function archiveReviewedCandidate(
  c: CommunicationContext,
  sourcePersonId: string,
  targetPersonId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND personId = ? AND consumedAt IS NULL
         AND cancelledAt IS NULL`,
    ).bind(now, c.env.IDP_ISSUER, sourcePersonId),
    c.env.APP_DB.prepare(
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'reviewed_mapping',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND personId = ? AND cancelledAt = ?
         )`,
    ).bind(
      now,
      c.env.IDP_ISSUER,
      c.env.IDP_ISSUER,
      sourcePersonId,
      now,
    ),
    c.env.APP_DB.prepare(
      `UPDATE person_email
       SET status = 'suppressed', updatedAt = ?
       WHERE issuer = ? AND personId = ? AND status != 'merged'`,
    ).bind(now, c.env.IDP_ISSUER, sourcePersonId),
    c.env.APP_DB.prepare(
      `UPDATE person
       SET status = 'merged', mergedIntoId = ?, updatedAt = ?
       WHERE issuer = ? AND id = ? AND status = 'active'`,
    ).bind(
      targetPersonId,
      now,
      c.env.IDP_ISSUER,
      sourcePersonId,
    ),
    c.env.APP_DB.prepare(
      `INSERT INTO person_merge (
         id, issuer, sourcePersonId, targetPersonId, actorSubject, reason,
         detailsJson, createdAt
       ) VALUES (?, ?, ?, ?, ?, 'reviewed_person_mapping', '{}', ?)`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      sourcePersonId,
      targetPersonId,
      c.get("identity").sub,
      now,
    ),
  ]);
}

async function listCommunicationCandidates(
  c: CommunicationContext,
  input: z.infer<typeof communicationStatusFilterSchema>,
) {
  const filters = [
    "r.issuer = ?",
    "p.tenantId = ?",
    "r.status = 'candidate'",
    "r.supersededById IS NULL",
    "p.status = 'active'",
  ];
  const values: Array<string | number> = [
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
  ];
  if (input.listCollection && input.listId) {
    filters.push("r.entityCollection = ?", "r.entityId = ?");
    values.push(input.listCollection, input.listId);
  }
  if (input.source) {
    filters.push("e.provider = ?");
    values.push(input.source);
  }
  if (input.cursor) {
    filters.push("r.id > ?");
    values.push(input.cursor);
  }
  const rows = await c.env.APP_DB.prepare(
    `SELECT r.id, r.personId, r.relationType, r.entityCollection,
       r.entityId, r.status, r.source, r.updatedAt,
       e.provider AS evidenceSource, e.reviewStatus,
       group_concat(DISTINCT e.evidenceKind) AS evidenceKinds
     FROM person_relationship r
     JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
     JOIN person_evidence e
       ON e.issuer = r.issuer AND e.tenantId = p.tenantId
      AND e.personId = r.personId
      AND (
        e.relationshipId = r.id OR
        (e.listCollection = r.entityCollection AND e.listId = r.entityId) OR
        (e.listCollection IS NULL AND e.listId IS NULL)
      )
     WHERE ${filters.join(" AND ")}
     GROUP BY r.id
     ORDER BY r.id
     LIMIT ?`,
  ).bind(...values, input.limit + 1).all<{
    id: string;
    personId: string;
    relationType: string;
    entityCollection: string;
    entityId: string;
    status: string;
    source: string;
    updatedAt: string;
    evidenceSource: string;
    reviewStatus: string;
    evidenceKinds: string;
  }>();
  const countFilters = input.cursor ? filters.slice(0, -1) : filters;
  const countValues = input.cursor ? values.slice(0, -1) : values;
  const count = await c.env.APP_DB.prepare(
    `SELECT COUNT(DISTINCT r.id) AS totalCount
     FROM person_relationship r
     JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
     JOIN person_evidence e
       ON e.issuer = r.issuer AND e.tenantId = p.tenantId
      AND e.personId = r.personId
      AND (
        e.relationshipId = r.id OR
        (e.listCollection = r.entityCollection AND e.listId = r.entityId) OR
        (e.listCollection IS NULL AND e.listId IS NULL)
      )
     WHERE ${countFilters.join(" AND ")}`,
  ).bind(...countValues).first<{ totalCount: number }>();
  return pagedCandidates(
    rows.results,
    input.limit,
    count?.totalCount ?? 0,
  );
}

function pagedCandidates<T extends { id: string }>(
  rows: T[],
  limit: number,
  totalCount: number,
) {
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit);
  return {
    candidates: items,
    nextCursor: hasMore ? items.at(-1)?.id ?? null : null,
    totalCount,
  };
}

async function listCommunicationSuppressions(
  c: CommunicationContext,
  input: z.infer<typeof communicationStatusFilterSchema>,
) {
  const values: Array<string | number> = [
    requiredTenantId(c.env),
    c.env.IDP_ISSUER,
  ];
  const listFilters: string[] = [];
  if (input.listCollection && input.listId) {
    listFilters.push("r.entityCollection = ?", "r.entityId = ?");
    values.push(input.listCollection, input.listId);
  }
  if (input.source) {
    listFilters.push("e.provider = ?");
    values.push(input.source);
  }
  const rows = await c.env.APP_DB.prepare(
    `SELECT r.id, r.personId, r.relationType, r.entityCollection,
       r.entityId, r.status, r.source, r.updatedAt,
       group_concat(DISTINCT e.evidenceKind) AS suppressionKinds
     FROM person_relationship r
     JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
       AND p.tenantId = ? AND p.status = 'active'
     LEFT JOIN person_evidence e
       ON e.issuer = r.issuer AND e.personId = r.personId
      AND e.tenantId = p.tenantId
      AND e.evidenceKind IN (
        'unsubscribe', 'global_unsubscribe', 'hard_bounce',
        'quarantine', 'spam_report'
      )
      AND (
        e.relationshipId = r.id OR
        (e.listCollection = r.entityCollection AND e.listId = r.entityId) OR
        (e.listCollection IS NULL AND e.listId IS NULL)
      )
     WHERE r.issuer = ? AND r.status = 'suppressed'
       ${listFilters.length > 0 ? `AND ${listFilters.join(" AND ")}` : ""}
       ${input.cursor ? "AND r.id > ?" : ""}
     GROUP BY r.id
     ORDER BY r.id
     LIMIT ?`,
  ).bind(
    ...values,
    ...(input.cursor ? [input.cursor] : []),
    input.limit + 1,
  ).all<{
    id: string;
    personId: string;
    relationType: string;
    entityCollection: string;
    entityId: string;
    status: string;
    source: string;
    updatedAt: string;
    suppressionKinds: string | null;
  }>();
  return {
    suppressions: rows.results.slice(0, input.limit),
    nextCursor: rows.results.length > input.limit
      ? rows.results[input.limit - 1]?.id ?? null
      : null,
  };
}

async function previewReconfirmation(
  c: CommunicationContext,
  input: z.infer<typeof reconfirmationStartSchema>,
  _dependencies: CommunicationDependencies,
): Promise<ReconfirmationJob> {
  const lists = await Promise.all(
    input.targetLists.map((target) =>
      requireCommunicationList(c, target.listCollection, target.listId)
    ),
  );
  const eligible = await selectReconfirmationPeople(
    c,
    [...new Set(input.personIds)],
    lists,
  );
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  await c.env.APP_DB.prepare(
    `INSERT INTO communication_reconfirmation_job (
       id, issuer, tenantId, status, selectedPersonIdsJson, targetListsJson,
       candidateCount, skippedSuppressedCount, detailsJson, createdBy, createdAt
     ) VALUES (?, ?, ?, 'preview', ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    jobId,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    JSON.stringify([...new Set(input.personIds)]),
    JSON.stringify(input.targetLists),
    eligible.personIds.length,
    eligible.skippedSuppressed,
    JSON.stringify({ source: input.source ?? null }),
    c.get("identity").sub,
    now,
  ).run();
  await auditCommunicationOperation(c, "communication_reconfirmation_previewed", {
    jobId,
    candidateCount: eligible.personIds.length,
    skippedSuppressedCount: eligible.skippedSuppressed,
    listCount: lists.length,
  });
  return readReconfirmationJob(c, jobId);
}

async function executeReconfirmation(
  c: CommunicationContext,
  previewJobId: string,
  dependencies: CommunicationDependencies,
): Promise<ReconfirmationJob> {
  const preview = await readReconfirmationJob(c, previewJobId);
  if (preview.status !== "preview") throw new CommunicationConflictError();
  const lists = await Promise.all(
    preview.targetLists.map((target) =>
      requireCommunicationList(c, target.listCollection, target.listId)
    ),
  );
  const eligible = await selectReconfirmationPeople(
    c,
    preview.selectedPersonIds,
    lists,
  );
  let queued = 0;
  const failedPersonIds: string[] = [];
  const claim = await c.env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_job
     SET status = 'running'
     WHERE issuer = ? AND tenantId = ? AND id = ? AND status = 'preview'`,
  ).bind(c.env.IDP_ISSUER, requiredTenantId(c.env), previewJobId).run();
  if (claim.meta.changes !== 1) throw new CommunicationConflictError();
  for (const personId of eligible.personIds) {
    try {
      const relationships = await preparePersonReconfirmation(
        c,
        personId,
        lists,
      );
      if (relationships.length === 0) continue;
      const email = await readReconfirmationEmail(c, personId);
      if (!email) {
        failedPersonIds.push(personId);
        continue;
      }
      await issueMultiCommunicationAction(
        c,
        dependencies,
        {
          personId,
          email,
          relationships,
          jobId: previewJobId,
        },
      );
      queued += 1;
    } catch {
      failedPersonIds.push(personId);
    }
  }
  await completeReconfirmationJob(
    c,
    previewJobId,
    queued,
    failedPersonIds,
    eligible.skippedSuppressed,
  );
  await auditCommunicationOperation(c, "communication_reconfirmation_started", {
    jobId: previewJobId,
    queuedCount: queued,
    failedCount: failedPersonIds.length,
    skippedSuppressedCount: eligible.skippedSuppressed,
  });
  return readReconfirmationJob(c, previewJobId);
}

async function retryReconfirmation(
  c: CommunicationContext,
  jobId: string,
  dependencies: CommunicationDependencies,
): Promise<ReconfirmationJob> {
  const failed = await readReconfirmationJob(c, jobId);
  const failedPersonIds = Array.isArray(failed.details.failedPersonIds)
    ? failed.details.failedPersonIds.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  if (failedPersonIds.length === 0) throw new CommunicationConflictError();
  const preview = await previewReconfirmation(
    c,
    {
      action: "preview",
      personIds: failedPersonIds,
      targetLists: failed.targetLists,
      source: `retry:${jobId}`,
    },
    dependencies,
  );
  return executeReconfirmation(c, preview.id, dependencies);
}

async function selectReconfirmationPeople(
  c: CommunicationContext,
  personIds: string[],
  lists: CommunicationList[],
): Promise<{ personIds: string[]; skippedSuppressed: number }> {
  const selected: string[] = [];
  let skippedSuppressed = 0;
  for (const personId of personIds) {
    const row = await c.env.APP_DB.prepare(
      `SELECT p.id,
         EXISTS (
           SELECT 1 FROM person_email e
           WHERE e.issuer = p.issuer AND e.personId = p.id
             AND e.status = 'suppressed'
         ) AS suppressedEmail,
         EXISTS (
           SELECT 1 FROM person_relationship r
           WHERE r.issuer = p.issuer AND r.personId = p.id
             AND r.status = 'suppressed'
             AND (${lists.map(() => "(r.entityCollection = ? AND r.entityId = ?)").join(" OR ")})
         ) AS suppressedRelationship
       FROM person p
       WHERE p.issuer = ? AND p.tenantId = ? AND p.id = ?
         AND p.status = 'active'`,
    ).bind(
      ...lists.flatMap((list) => [list.collection, list.id]),
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      personId,
    ).first<{
      id: string;
      suppressedEmail: number;
      suppressedRelationship: number;
    }>();
    if (!row) continue;
    if (row.suppressedEmail || row.suppressedRelationship) {
      skippedSuppressed += 1;
      continue;
    }
    selected.push(row.id);
  }
  return { personIds: selected, skippedSuppressed };
}

async function preparePersonReconfirmation(
  c: CommunicationContext,
  personId: string,
  lists: CommunicationList[],
): Promise<PersonRelationshipRecord[]> {
  const relationships: PersonRelationshipRecord[] = [];
  for (const list of lists) {
    const existing = await readCommunicationRelationship(c, personId, list);
    if (
      existing?.status === "active" ||
      existing?.status === "suppressed" ||
      existing?.status === "unsubscribed"
    ) continue;
    relationships.push(await createOrUpdateRelationship(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      {
        personId,
        relationType: list.relationType,
        entityCollection: list.collection,
        entityId: list.id,
        status: "pending",
        attributes: { reconfirmation: true },
        source: "admin_reconfirmation",
      },
    ));
  }
  return relationships;
}

async function readReconfirmationEmail(
  c: CommunicationContext,
  personId: string,
): Promise<PersonEmailRecord | null> {
  return c.env.APP_DB.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId = ?
       AND status IN ('verified', 'unverified')
     ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END,
       updatedAt DESC, id
     LIMIT 1`,
  ).bind(c.env.IDP_ISSUER, personId).first<PersonEmailRecord>();
}

async function issueMultiCommunicationAction(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
  input: {
    personId: string;
    email: PersonEmailRecord;
    relationships: PersonRelationshipRecord[];
    jobId: string;
  },
): Promise<void> {
  const actionId = crypto.randomUUID();
  const now = new Date().toISOString();
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, purpose,
         targetStatus, payloadJson, expiresAt, createdAt
       ) VALUES (?, ?, ?, ?, NULL, 'confirm_communication_preferences', NULL,
         ?, ?, ?)`,
    ).bind(
      actionId,
      c.env.IDP_ISSUER,
      input.personId,
      input.email.id,
      JSON.stringify({
        jobId: input.jobId,
        relationshipIds: input.relationships.map(
          (relationship) => relationship.id,
        ),
      }),
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      now,
    ),
    c.env.APP_DB.prepare(
      `INSERT INTO person_email_outbox (
         id, issuer, actionId, recipientEmail, state, attemptCount,
         nextAttemptAt, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      actionId,
      input.email.email,
      Date.now(),
      now,
      now,
    ),
  ]);
  await flushPersonEmailOutbox(c.env, {
    dispatchEmail: dependencies.dispatchEmail,
  }, actionId);
}

async function completeReconfirmationJob(
  c: CommunicationContext,
  jobId: string,
  queued: number,
  failedPersonIds: string[],
  skippedSuppressed: number,
): Promise<void> {
  await c.env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_job
     SET status = ?, queuedCount = ?, failedCount = ?,
         skippedSuppressedCount = ?,
         detailsJson = json_set(detailsJson, '$.failedPersonIds', json(?)),
         completedAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    failedPersonIds.length > 0 ? "failed" : "completed",
    queued,
    failedPersonIds.length,
    skippedSuppressed,
    JSON.stringify(failedPersonIds),
    new Date().toISOString(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).run();
}

async function readReconfirmationJob(
  c: CommunicationContext,
  jobId: string,
): Promise<ReconfirmationJob> {
  const row = await c.env.APP_DB.prepare(
    `SELECT id, status, selectedPersonIdsJson, targetListsJson, candidateCount,
       skippedSuppressedCount, queuedCount, failedCount, detailsJson,
       createdAt, completedAt
     FROM communication_reconfirmation_job
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).first<Omit<
    ReconfirmationJob,
    "selectedPersonIds" | "targetLists" | "details"
  > & {
    selectedPersonIdsJson: string;
    targetListsJson: string;
    detailsJson: string;
  }>();
  if (!row) throw new CommunicationNotFoundError();
  const {
    selectedPersonIdsJson,
    targetListsJson,
    detailsJson,
    ...job
  } = row;
  return {
    ...job,
    selectedPersonIds: JSON.parse(selectedPersonIdsJson) as string[],
    targetLists: JSON.parse(targetListsJson) as Array<{
      listCollection: string;
      listId: string;
    }>,
    details: JSON.parse(detailsJson) as Record<string, unknown>,
  };
}

async function exportCommunicationRecipients(
  c: CommunicationContext,
  input: z.infer<typeof exportSchema>,
) {
  const list = await requireCommunicationList(
    c,
    input.listCollection,
    input.listId,
  );
  const rows = await c.env.APP_DB.prepare(
    `SELECT p.id AS personId, p.displayName, e.email
     FROM person_relationship r
     JOIN person p
       ON p.issuer = r.issuer AND p.id = r.personId
      AND p.tenantId = ? AND p.status = 'active'
     JOIN person_email e
       ON e.issuer = r.issuer AND e.personId = r.personId
      AND e.status = 'verified'
     WHERE r.issuer = ? AND r.relationType = ?
       AND r.entityCollection = ? AND r.entityId = ?
       AND r.status = 'active' AND r.supersededById IS NULL
     ORDER BY p.id, e.email`,
  ).bind(
    requiredTenantId(c.env),
    c.env.IDP_ISSUER,
    list.relationType,
    list.collection,
    list.id,
  ).all<{ personId: string; displayName: string | null; email: string }>();
  const recipients = deduplicateRecipients(rows.results);
  await auditCommunicationOperation(c, "communication_recipients_exported", {
    listCollection: list.collection,
    listId: list.id,
    recipientCount: recipients.length,
  });
  return {
    fileName: `${list.id}-confirmed-recipients.csv`,
    mediaType: "text/csv",
    count: recipients.length,
    recipients,
    content: hubspotCsv(recipients),
  };
}

function deduplicateRecipients(
  rows: Array<{ personId: string; displayName: string | null; email: string }>,
) {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.personId}:${row.email}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hubspotCsv(
  recipients: Array<{
    personId: string;
    displayName: string | null;
    email: string;
  }>,
): string {
  const lines = ["Email,Firstname,Lastname,Norm Person ID"];
  for (const recipient of recipients) {
    const [firstName = "", ...rest] = recipient.displayName?.trim().split(/\s+/u) ?? [];
    lines.push([
      recipient.email,
      firstName,
      rest.join(" "),
      recipient.personId,
    ].map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

function csvCell(value: string): string {
  const protectedValue = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return `"${protectedValue.replaceAll("\"", "\"\"")}"`;
}

async function auditCommunicationOperation(
  c: CommunicationContext,
  action: string,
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
    JSON.stringify(details),
    new Date().toISOString(),
  ).run();
}

async function requireDelegate(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
): Promise<void> {
  if (!dependencies.requireDelegateAdmin) {
    throw new CommunicationConfigurationError();
  }
  await dependencies.requireDelegateAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function requireTenant(
  c: CommunicationContext,
  dependencies: CommunicationDependencies,
): Promise<void> {
  if (!dependencies.requireTenantAdmin) {
    throw new CommunicationConfigurationError();
  }
  await dependencies.requireTenantAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function parseImportBody(request: Request): Promise<unknown | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]
      ?.trim().toLowerCase() !== "application/json"
  ) return null;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_IMPORT_BODY);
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

function requiredTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new CommunicationConfigurationError();
  return tenantId;
}

function communicationError(
  c: CommunicationContext,
  error: unknown,
): Response {
  if (
    error instanceof CommunicationNotFoundError ||
    error instanceof CommunicationEvidenceNotFoundError
  ) {
    return c.json({ error: "communication_not_found" }, 404, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CommunicationUnavailableError) {
    return c.json({ error: "identity_email_unavailable" }, 403, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CommunicationConfirmationNotPendingError ||
      error instanceof CommunicationConflictError ||
      error instanceof CommunicationEvidenceConflictError) {
    return c.json({ error: "communication_conflict" }, 409, {
      "Cache-Control": "no-store",
    });
  }
  if (
    error instanceof CommunicationConfigurationError ||
    error instanceof CommunicationEvidenceConfigurationError
  ) {
    return c.json({ error: "service_unavailable" }, 503, {
      "Cache-Control": "no-store",
    });
  }
  throw error;
}

class CommunicationConfigurationError extends Error {}
class CommunicationNotFoundError extends Error {}
class CommunicationUnavailableError extends Error {}
class CommunicationConfirmationNotPendingError extends Error {}
class CommunicationConflictError extends Error {}

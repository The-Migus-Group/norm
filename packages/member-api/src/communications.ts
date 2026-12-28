import { type Context, type Hono } from "hono";
import { z } from "zod";
import {
  flushPersonEmailOutbox,
  type PersonEmailDispatchMessage,
} from "./audience.js";
import { registerAudienceMigrationRoutes } from "./audience-migration.js";
import { readBoundedRequestText } from "./body.js";
import {
  createOrUpdateRelationship,
  ensurePersonForIdentity,
  findPersonByEmail,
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
const communicationRequestSchema = z.object({
  consentText: z.string().trim().min(1).max(500).optional(),
  attributes: z.record(z.string(), z.unknown()).default({}),
}).strict();
const exportSchema = listReferenceSchema.extend({
  relationStatus: z.literal("active").default("active"),
}).strict();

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
  registerAudienceMigrationRoutes(app, {
    requireTenantAdmin: dependencies.requireTenantAdmin,
  });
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
         (
           json_valid(dataJson) AND
           json_extract(dataJson, '$.communication.relationType') IS NOT NULL
         )
       )
     ORDER BY collection, id`,
  ).bind(c.env.IDP_ISSUER, requiredTenantId(c.env)).all<{
    collection: string;
    id: string;
    dataJson: string;
  }>();
  const lists: CommunicationList[] = [];
  for (const row of rows.results) {
    const list = parseCommunicationList(row);
    if (list) lists.push(list);
  }
  return lists;
}

function parseCommunicationList(row: {
  collection: string;
  id: string;
  dataJson: string;
}): CommunicationList | null {
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.dataJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const communication =
    data.communication && typeof data.communication === "object"
      ? data.communication as Record<string, unknown>
      : {};
  const configuredType = slug.safeParse(communication.relationType);
  // Legacy corpus collections (for example migrated `lists` rows) predate the
  // generic communication model and are not routable audiences.
  if (
    (!configuredType.success && row.collection !== "newsletters") ||
    (configuredType.success && !configuredType.data.endsWith("_subscriber"))
  ) {
    return null;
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

// The ordinary single-list request lifecycle: one signed action refers to one
// relationship; confirm activates it and cancel withdraws it.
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
  const list = parseCommunicationList(row);
  if (!list) throw new CommunicationNotFoundError();
  return list;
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
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'superseded',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND cancelledAt = ? AND relationshipId = ?
         )`,
    ).bind(
      now,
      c.env.IDP_ISSUER,
      c.env.IDP_ISSUER,
      now,
      relationshipId,
    ),
  ]);
}

// Recipient export policy: an audience list exports the active person, the
// active list relationship, an email that exists, and no identity, email,
// global, or list suppression. The email qualifies through identity
// verification or through current HubSpot delivery recorded as contact
// deliverability. Delivery is never identity verification.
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
    `SELECT p.id AS personId, p.displayName, e.email,
       CASE WHEN e.status = 'verified' THEN 'verified'
         ELSE CASE WHEN d.status = 'delivered' THEN 'delivered_by_provider'
           ELSE 'active_consent' END END AS basis
     FROM person_relationship r
     JOIN person p
       ON p.issuer = r.issuer AND p.id = r.personId
      AND p.tenantId = ? AND p.status = 'active'
     JOIN person_email e
       ON e.issuer = r.issuer AND e.personId = r.personId
      AND e.status != 'suppressed' AND e.status != 'merged'
     LEFT JOIN person_email_deliverability d
       ON d.issuer = e.issuer AND d.personEmailId = e.id
      AND d.channel = 'communication'
     WHERE r.issuer = ? AND r.relationType = ?
       AND r.entityCollection = ? AND r.entityId = ?
       AND r.status = 'active' AND r.supersededById IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM person_relationship suppressed
         WHERE suppressed.issuer = r.issuer
           AND suppressed.personId = r.personId
           AND suppressed.status = 'suppressed'
           AND suppressed.supersededById IS NULL
       )
         AND (
           e.status = 'verified'
           OR d.status = 'delivered'
           OR d.status = 'unknown'
           OR d.status IS NULL
         )
     ORDER BY p.id, e.email`,
  ).bind(
    requiredTenantId(c.env),
    c.env.IDP_ISSUER,
    list.relationType,
    list.collection,
    list.id,
  ).all<{
    personId: string;
    displayName: string | null;
    email: string;
    basis: string;
  }>();
  const recipients = deduplicateRecipients(rows.results);
  await auditCommunicationOperation(c, "communication_recipients_exported", {
    listCollection: list.collection,
    listId: list.id,
    recipientCount: recipients.length,
    identityVerifiedCount: recipients.filter(
      (recipient) => recipient.basis === "verified",
    ).length,
    deliveredByProviderCount: recipients.filter(
      (recipient) => recipient.basis === "delivered_by_provider",
    ).length,
  });
  return {
    fileName: `${list.id}-confirmed-recipients.csv`,
    mediaType: "text/csv",
    count: recipients.length,
    identityVerifiedCount: recipients.filter(
      (recipient) => recipient.basis === "verified",
    ).length,
    deliveredByProviderCount: recipients.filter(
      (recipient) => recipient.basis === "delivered_by_provider",
    ).length,
    recipients,
    content: hubspotCsv(recipients),
  };
}

function deduplicateRecipients(
  rows: Array<{
    personId: string;
    displayName: string | null;
    email: string;
    basis: string;
  }>,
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
    basis: string;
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

async function parseImportBody(request: Request): Promise<unknown | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]
      ?.trim().toLowerCase() !== "application/json"
  ) return null;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_IMPORT_BODY);
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

const MAX_IMPORT_BODY = 64 * 1024;

function requiredTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new CommunicationConfigurationError();
  return tenantId;
}

function communicationError(
  c: CommunicationContext,
  error: unknown,
): Response {
  if (error instanceof CommunicationNotFoundError) {
    return c.json({ error: "communication_not_found" }, 404, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CommunicationUnavailableError) {
    return c.json({ error: "identity_email_unavailable" }, 403, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CommunicationConfirmationNotPendingError) {
    return c.json({ error: "communication_conflict" }, 409, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CommunicationConfigurationError) {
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

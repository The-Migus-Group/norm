import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppBindings, Variables } from "./worker.js";

type ReconciliationContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type ReconciliationApp = Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

export interface ReconciliationDependencies {
  requireDelegateAdmin?: (
    database: D1Database,
    issuer: string,
    identity: Variables["identity"],
  ) => Promise<unknown>;
}

const slug = z.string().trim().min(1).max(64).regex(
  /^[a-z][a-z0-9_.-]*$/u,
);
const identifier = z.string().trim().min(1).max(240);
const listReference = z.object({
  listCollection: slug,
  listId: identifier,
}).strict();
const summaryQuerySchema = z.object({
  listCollection: slug.optional(),
  listId: identifier.optional(),
  targetLists: z.string().max(4096).optional(),
  source: identifier.optional(),
}).strict().refine(
  (value) =>
    (value.listCollection === undefined) === (value.listId === undefined),
  "List collection and ID must be provided together",
);
const reviewQuerySchema = z.object({
  source: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: identifier.optional(),
}).strict();

export function registerCommunicationReconciliationRoutes(
  app: ReconciliationApp,
  dependencies: ReconciliationDependencies,
): void {
  app.get("/v1/admin/communications/summary", async (c) => {
    await requireReconciliationDelegate(c, dependencies);
    const parsed = summaryQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const lists = parseSummaryLists(parsed.data);
      return c.json(
        await reconciliationSummary(c, lists, parsed.data.source),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return reconciliationError(c, error);
    }
  });
  app.get("/v1/admin/communications/reconciliation", async (c) => {
    await requireReconciliationDelegate(c, dependencies);
    const parsed = reviewQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      return c.json(
        await reconciliationReviewPage(c, parsed.data),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return reconciliationError(c, error);
    }
  });
  app.get("/v1/admin/evidence-imports", async (c) => {
    await requireReconciliationDelegate(c, dependencies);
    const parsed = reviewQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    return c.json(
      await evidenceImportPage(c, parsed.data),
      200,
      { "Cache-Control": "no-store" },
    );
  });
}

function parseSummaryLists(
  input: z.infer<typeof summaryQuerySchema>,
): Array<{ listCollection: string; listId: string }> {
  if (input.targetLists) {
    let value: unknown;
    try {
      value = JSON.parse(input.targetLists) as unknown;
    } catch {
      throw new ReconciliationRequestError();
    }
    const parsed = z.array(listReference).min(1).max(10).safeParse(value);
    if (!parsed.success) throw new ReconciliationRequestError();
    return parsed.data;
  }
  if (input.listCollection && input.listId) {
    return [{ listCollection: input.listCollection, listId: input.listId }];
  }
  throw new ReconciliationRequestError();
}

async function reconciliationSummary(
  c: ReconciliationContext,
  lists: Array<{ listCollection: string; listId: string }>,
  source: string | undefined,
) {
  const configuredLists = await Promise.all(
    lists.map((list) => requireReconciliationList(c, list)),
  );
  const listSummaries = await Promise.all(configuredLists.map(
    (list) => listStateSummary(c, list, source),
  ));
  return {
    lists: listSummaries,
    overlapCount: await listOverlapCount(c, configuredLists, source),
    identity: await identitySummary(c, configuredLists, source),
    emails: await emailSummary(c, configuredLists, source),
    evidence: await evidenceSourceSummary(c, configuredLists, source),
    importJobs: await importJobSummary(c, source),
    lastRecipientExports: await recipientExportSummary(c, lists),
  };
}

async function listStateSummary(
  c: ReconciliationContext,
  list: ReconciliationList,
  source: string | undefined,
) {
  const rows = await c.env.APP_DB.prepare(
    `SELECT r.status, COUNT(DISTINCT r.personId) AS count
     FROM person_relationship r
     JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
     WHERE r.issuer = ? AND p.tenantId = ? AND p.status = 'active'
       AND r.entityCollection = ? AND r.entityId = ? AND r.relationType = ?
       AND r.supersededById IS NULL
       ${source ? `AND EXISTS (
         SELECT 1 FROM person_evidence e
         WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
           AND e.personId = r.personId AND e.provider = ?
           AND (
             e.relationshipId = r.id OR
             (e.listCollection = r.entityCollection AND e.listId = r.entityId)
           )
       )` : ""}
     GROUP BY r.status`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    list.listCollection,
    list.listId,
    list.relationType,
    ...(source ? [source] : []),
  ).all<{ status: string; count: number }>();
  const states = Object.fromEntries(
    rows.results.map((row) => [row.status, row.count]),
  );
  return {
    listCollection: list.listCollection,
    listId: list.listId,
    states,
  };
}

async function listOverlapCount(
  c: ReconciliationContext,
  lists: ReconciliationList[],
  source: string | undefined,
): Promise<number> {
  if (lists.length < 2) return 0;
  const conditions = lists.map(
    () =>
      "(r.entityCollection = ? AND r.entityId = ? AND r.relationType = ?)",
  );
  const row = await c.env.APP_DB.prepare(
    `SELECT COUNT(*) AS count
     FROM (
       SELECT r.personId
       FROM person_relationship r
       JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
       WHERE r.issuer = ? AND p.tenantId = ? AND p.status = 'active'
         AND r.supersededById IS NULL
         AND (${conditions.join(" OR ")})
         ${source ? `AND EXISTS (
           SELECT 1 FROM person_evidence e
           WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
             AND e.personId = r.personId AND e.provider = ?
             AND (
               e.relationshipId = r.id OR
               (e.listCollection = r.entityCollection AND e.listId = r.entityId)
             )
         )` : ""}
       GROUP BY r.personId
       HAVING COUNT(DISTINCT r.entityCollection || ':' || r.entityId) = ?
     ) overlaps`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    ...lists.flatMap((list) => [
      list.listCollection,
      list.listId,
      list.relationType,
    ]),
    ...(source ? [source] : []),
    lists.length,
  ).first<{ count: number }>();
  return row?.count ?? 0;
}

async function identitySummary(
  c: ReconciliationContext,
  lists: ReconciliationList[],
  source: string | undefined,
) {
  const row = await c.env.APP_DB.prepare(
    `SELECT
       SUM(CASE WHEN
         json_extract(p.attributesJson, '$.importCandidate') = 1 AND
         EXISTS (
           SELECT 1 FROM person_evidence e
           WHERE e.issuer = p.issuer AND e.tenantId = p.tenantId
             AND e.personId = p.id
             AND e.matchBasis = 'unmatched_email_candidate'
             ${source ? "AND e.provider = ?" : ""}
             AND (${lists.map(
               () => "(e.listCollection = ? AND e.listId = ?)",
             ).join(" OR ")})
         )
         THEN 1 ELSE 0 END) AS unmatched,
       SUM(CASE WHEN EXISTS (
         SELECT 1 FROM person_evidence e
         WHERE e.issuer = p.issuer AND e.tenantId = p.tenantId
           AND e.personId = p.id
           AND e.reviewStatus = 'pending'
           AND e.matchBasis = 'unverified_email_review'
           ${source ? "AND e.provider = ?" : ""}
           AND (${lists.map(
             () => "(e.listCollection = ? AND e.listId = ?)",
           ).join(" OR ")})
       ) THEN 1 ELSE 0 END) AS ambiguous
     FROM person p
     WHERE p.issuer = ? AND p.tenantId = ? AND p.status = 'active'
       AND EXISTS (
         SELECT 1 FROM person_relationship r
         WHERE r.issuer = p.issuer AND r.personId = p.id
           AND r.supersededById IS NULL
           AND (${lists.map(
             () =>
               "(r.entityCollection = ? AND r.entityId = ? " +
               "AND r.relationType = ?)",
           ).join(" OR ")})
       )`,
  ).bind(
    ...(source ? [source] : []),
    ...lists.flatMap((list) => [list.listCollection, list.listId]),
    ...(source ? [source] : []),
    ...lists.flatMap((list) => [list.listCollection, list.listId]),
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    ...lists.flatMap((list) => [
      list.listCollection,
      list.listId,
      list.relationType,
    ]),
  ).first<{ unmatched: number | null; ambiguous: number | null }>();
  return {
    unmatched: row?.unmatched ?? 0,
    ambiguous: row?.ambiguous ?? 0,
  };
}

async function emailSummary(
  c: ReconciliationContext,
  lists: ReconciliationList[],
  source: string | undefined,
) {
  const people = new Set<string>();
  for (const list of lists) {
    const rows = await c.env.APP_DB.prepare(
      `SELECT DISTINCT r.personId
       FROM person_relationship r
       JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
       WHERE r.issuer = ? AND p.tenantId = ? AND p.status = 'active'
         AND r.entityCollection = ? AND r.entityId = ? AND r.relationType = ?
         AND r.supersededById IS NULL
         ${source ? `AND EXISTS (
           SELECT 1 FROM person_evidence e
           WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
             AND e.personId = r.personId AND e.provider = ?
             AND (
               e.relationshipId = r.id OR
               (e.listCollection = r.entityCollection AND e.listId = r.entityId)
             )
         )` : ""}`,
    ).bind(
      c.env.IDP_ISSUER,
      requiredReconciliationTenant(c.env),
      list.listCollection,
      list.listId,
      list.relationType,
      ...(source ? [source] : []),
    ).all<{ personId: string }>();
    for (const row of rows.results) people.add(row.personId);
  }
  const statuses = await Promise.all(
    ["verified", "unverified", "suppressed"].map((status) =>
      countedPeopleWithEmailStatus(c, [...people], status)
    ),
  );
  return {
    missing: people.size -
      await countedPeopleWithAnyEmail(c, [...people]),
    verified: statuses[0],
    unverified: statuses[1],
    suppressed: statuses[2],
  };
}

async function countedPeopleWithEmailStatus(
  c: ReconciliationContext,
  personIds: string[],
  status: string,
): Promise<number> {
  if (personIds.length === 0) return 0;
  const placeholders = personIds.map(() => "?").join(", ");
  const row = await c.env.APP_DB.prepare(
    `SELECT COUNT(DISTINCT personId) AS count
     FROM person_email
     WHERE issuer = ? AND status = ? AND personId IN (${placeholders})`,
  ).bind(c.env.IDP_ISSUER, status, ...personIds)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function countedPeopleWithAnyEmail(
  c: ReconciliationContext,
  personIds: string[],
): Promise<number> {
  if (personIds.length === 0) return 0;
  const placeholders = personIds.map(() => "?").join(", ");
  const row = await c.env.APP_DB.prepare(
    `SELECT COUNT(DISTINCT personId) AS count
     FROM person_email
     WHERE issuer = ? AND status != 'merged'
       AND personId IN (${placeholders})`,
  ).bind(c.env.IDP_ISSUER, ...personIds).first<{ count: number }>();
  return row?.count ?? 0;
}

async function evidenceSourceSummary(
  c: ReconciliationContext,
  lists: ReconciliationList[],
  source: string | undefined,
) {
  const rows = await c.env.APP_DB.prepare(
    `SELECT provider,
       SUM(CASE WHEN reviewStatus = 'pending' THEN 1 ELSE 0 END)
         AS reviewPending,
       SUM(CASE WHEN evidenceKind IN (
         'global_unsubscribe', 'hard_bounce', 'quarantine', 'spam_report',
         'unsubscribe'
       ) THEN 1 ELSE 0 END) AS suppressionFacts,
       COUNT(*) AS evidenceFacts
     FROM person_evidence
     WHERE issuer = ? AND tenantId = ?
       ${source ? "AND provider = ?" : ""}
       AND (
         ${lists.map(
           () => "(listCollection = ? AND listId = ?)",
         ).join(" OR ")}
         OR (
           listCollection IS NULL AND listId IS NULL
           AND evidenceKind IN (
             'global_unsubscribe', 'hard_bounce', 'quarantine', 'spam_report'
           )
         )
       )
     GROUP BY provider
     ORDER BY provider`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    ...(source ? [source] : []),
    ...lists.flatMap((list) => [list.listCollection, list.listId]),
  ).all<{
    provider: string;
    reviewPending: number;
    suppressionFacts: number;
    evidenceFacts: number;
  }>();
  return rows.results;
}

async function importJobSummary(
  c: ReconciliationContext,
  source: string | undefined,
) {
  const row = await c.env.APP_DB.prepare(
    `SELECT COUNT(*) AS jobs,
       COALESCE(SUM(importedCount), 0) AS imported,
       COALESCE(SUM(duplicateCount), 0) AS duplicates,
       COALESCE(SUM(candidateCount), 0) AS candidates,
       COALESCE(SUM(suppressedCount), 0) AS suppressed,
       COALESCE(SUM(reviewCount), 0) AS reviewRequired,
       COALESCE(SUM(failureCount), 0) AS failures,
       MAX(completedAt) AS lastCompletedAt
     FROM person_import_job
     WHERE issuer = ? AND tenantId = ?
       ${source ? "AND provider = ?" : ""}`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    ...(source ? [source] : []),
  ).first<Record<string, number | string | null>>();
  return row ?? {};
}

async function recipientExportSummary(
  c: ReconciliationContext,
  lists: Array<{ listCollection: string; listId: string }>,
) {
  const results = [];
  for (const list of lists) {
    const row = await c.env.APP_DB.prepare(
      `SELECT createdAt,
         json_extract(detailsJson, '$.recipientCount') AS recipientCount
       FROM admin_audit
       WHERE issuer = ? AND action = 'communication_recipients_exported'
         AND json_extract(detailsJson, '$.listCollection') = ?
         AND json_extract(detailsJson, '$.listId') = ?
       ORDER BY createdAt DESC, id DESC
       LIMIT 1`,
    ).bind(
      c.env.IDP_ISSUER,
      list.listCollection,
      list.listId,
    ).first<{ createdAt: string; recipientCount: number }>();
    results.push({ ...list, lastExportedAt: row?.createdAt ?? null });
  }
  return results;
}

async function reconciliationReviewPage(
  c: ReconciliationContext,
  input: z.infer<typeof reviewQuerySchema>,
) {
  const rows = await c.env.APP_DB.prepare(
    `SELECT e.id, e.personId, e.provider, e.externalObjectId,
       e.listCollection, e.listId, e.relationshipId, e.matchBasis,
       e.confidence, e.reviewStatus, e.evidenceKind, e.observedAt,
       p.attributesJson, email.email, r.status AS relationshipStatus,
       (
         SELECT group_concat(identifier.namespace || ':' || identifier.externalId)
         FROM person_identifier identifier
         WHERE identifier.issuer = e.issuer
           AND identifier.personId = e.personId
           AND identifier.status = 'active'
       ) AS identifiers,
       EXISTS (
         SELECT 1 FROM person_email suppression
         WHERE suppression.issuer = e.issuer
           AND suppression.personId = e.personId
           AND suppression.status = 'suppressed'
       ) AS suppressed
     FROM person_evidence e
     LEFT JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     LEFT JOIN person_email email
       ON email.issuer = e.issuer AND email.id = e.personEmailId
     LEFT JOIN person_relationship r
       ON r.issuer = e.issuer AND r.id = e.relationshipId
     WHERE e.issuer = ? AND e.tenantId = ? AND e.id > ?
       ${input.source ? "AND e.provider = ?" : ""}
     ORDER BY e.id
     LIMIT ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    input.cursor ?? "",
    ...(input.source ? [input.source] : []),
    input.limit + 1,
  ).all<{
    id: string;
    personId: string | null;
    provider: string;
    externalObjectId: string | null;
    listCollection: string | null;
    listId: string | null;
    relationshipId: string | null;
    matchBasis: string;
    confidence: number;
    reviewStatus: string;
    evidenceKind: string;
    observedAt: string;
    attributesJson: string | null;
    email: string | null;
    relationshipStatus: string | null;
    identifiers: string | null;
    suppressed: number;
  }>();
  const page = rows.results.slice(0, input.limit);
  return {
    items: page.map((row) => ({
      ...row,
      attributesJson: undefined,
      email: row.email ? maskEmail(row.email) : null,
      candidatePersonId: row.attributesJson &&
          JSON.parse(row.attributesJson).importCandidate === true
        ? row.personId
        : null,
      identifiers: row.identifiers?.split(",") ?? [],
      suppressed: Boolean(row.suppressed),
    })),
    nextCursor: rows.results.length > input.limit
      ? page.at(-1)?.id ?? null
      : null,
  };
}

async function evidenceImportPage(
  c: ReconciliationContext,
  input: z.infer<typeof reviewQuerySchema>,
) {
  const rows = await c.env.APP_DB.prepare(
    `SELECT id, provider, status, batchKey, sourceReference, importedCount,
       duplicateCount, candidateCount, suppressedCount, excludedCount, reviewCount,
       failureCount, createdAt, completedAt
     FROM person_import_job
     WHERE issuer = ? AND tenantId = ? AND id > ?
       ${input.source ? "AND provider = ?" : ""}
     ORDER BY id
     LIMIT ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    input.cursor ?? "",
    ...(input.source ? [input.source] : []),
    input.limit + 1,
  ).all<{
    id: string;
    provider: string;
    status: string;
    batchKey: string | null;
    sourceReference: string | null;
    importedCount: number;
    duplicateCount: number;
    candidateCount: number;
    suppressedCount: number;
    excludedCount: number;
    reviewCount: number;
    failureCount: number;
    createdAt: string;
    completedAt: string | null;
  }>();
  const page = rows.results.slice(0, input.limit);
  return {
    jobs: page,
    nextCursor: rows.results.length > input.limit
      ? page.at(-1)?.id ?? null
      : null,
  };
}

async function requireReconciliationList(
  c: ReconciliationContext,
  list: { listCollection: string; listId: string },
): Promise<ReconciliationList> {
  const published = await c.env.APP_DB.prepare(
    `SELECT dataJson
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
       AND status = 'published'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredReconciliationTenant(c.env),
    list.listCollection,
    list.listId,
  ).first<{ dataJson: string }>();
  if (!published) throw new ReconciliationNotFoundError();
  const data = JSON.parse(published.dataJson) as Record<string, unknown>;
  const communication = data.communication &&
    typeof data.communication === "object"
    ? data.communication as Record<string, unknown>
    : {};
  if (typeof communication.relationType !== "string") {
    throw new ReconciliationConfigurationError();
  }
  return { ...list, relationType: communication.relationType };
}

async function requireReconciliationDelegate(
  c: ReconciliationContext,
  dependencies: ReconciliationDependencies,
): Promise<void> {
  if (!dependencies.requireDelegateAdmin) {
    throw new ReconciliationConfigurationError();
  }
  await dependencies.requireDelegateAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

function reconciliationError(
  c: ReconciliationContext,
  error: unknown,
): Response {
  if (error instanceof ReconciliationNotFoundError) {
    return c.json({ error: "communication_not_found" }, 404);
  }
  if (error instanceof ReconciliationRequestError) {
    return c.json({ error: "invalid_request" }, 400);
  }
  if (error instanceof ReconciliationConfigurationError) {
    return c.json({ error: "service_unavailable" }, 503);
  }
  throw error;
}

function requiredReconciliationTenant(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new ReconciliationConfigurationError();
  return tenantId;
}

interface ReconciliationList {
  listCollection: string;
  listId: string;
  relationType: string;
}

function maskEmail(value: string): string {
  const [local = "", domain = ""] = value.split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

class ReconciliationConfigurationError extends Error {}
class ReconciliationNotFoundError extends Error {}
class ReconciliationRequestError extends Error {}

import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  flushPersonEmailOutbox,
  type PersonEmailDispatchMessage,
} from "./audience.js";
import { readBoundedRequestText } from "./body.js";
import { sha256Base64Url } from "./internal-identity.js";
import type { AppBindings, Variables } from "./worker.js";

type CampaignContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type CampaignApp = Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

export interface CommunicationCampaignDependencies {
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

const MAX_CAMPAIGN_BODY = 16 * 1024;
const CAMPAIGN_CHUNK_SIZE = 50;
const CAMPAIGN_PREVIEW_SECONDS = 7 * 24 * 60 * 60;
const CAMPAIGN_ACTION_SECONDS = 30 * 24 * 60 * 60;
const CAMPAIGN_RUNTIME_SECONDS = 60 * 24 * 60 * 60;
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
const campaignSelectionSchema = z.object({
  source: identifier.default("all"),
  targetLists: targetListsSchema,
  relationshipStates: z.array(z.enum(["candidate", "pending"])).max(2)
    .optional(),
  reviewStates: z.array(z.enum(["matched", "approved"])).max(2)
    .optional(),
  excludeActive: z.boolean().default(true),
  excludeSuppressed: z.boolean().default(true),
  excludeUnsubscribed: z.boolean().default(true),
}).strict();
const campaignRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("preview"),
    selection: campaignSelectionSchema,
  }).strict(),
  z.object({
    action: z.literal("execute"),
    previewId: identifier,
  }).strict(),
]);

export type ReconfirmationCampaignSelection =
  z.infer<typeof campaignSelectionSchema>;

interface CampaignSnapshotPerson {
  personId: string;
  relationshipIds: string[];
  targetLists: Array<{ listCollection: string; listId: string }>;
}

interface CampaignCounts {
  uniquePersonCount: number;
  bothListCount: number;
  firstListOnlyCount: number;
  secondListOnlyCount: number;
  candidateCount: number;
  pendingCount: number;
  activeExclusionCount: number;
  unsubscribedExclusionCount: number;
  suppressedExclusionCount: number;
  missingEmailExclusionCount: number;
  unverifiedEmailCount: number;
  ambiguousExclusionCount: number;
  reviewPendingExclusionCount: number;
  estimatedActionCount: number;
  estimatedOutboxCount: number;
}

interface CampaignDatabaseRow {
  id: string;
  issuer: string;
  tenantId: string;
  status: string;
  selectionKey: string;
  selectionFingerprint: string;
  sourceSnapshot: string;
  selectionJson: string;
  targetListsJson: string;
  snapshotJson: string;
  countsJson: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  claimedAt: string | null;
  completedAt: string | null;
}

export interface ReconfirmationCampaign {
  id: string;
  previewId: string;
  status: "preview" | "running" | "completed" | "failed" |
    "expired" | "cancelled";
  selectionFingerprint: string;
  sourceSnapshot: Record<string, unknown>;
  selection: ReconfirmationCampaignSelection;
  targetLists: Array<{ listCollection: string; listId: string }>;
  uniquePersonCount: number;
  bothListCount: number;
  firstListOnlyCount: number;
  secondListOnlyCount: number;
  candidateCount: number;
  pendingCount: number;
  exclusionCounts: {
    candidate: number;
    pending: number;
    active: number;
    unsubscribed: number;
    suppressed: number;
    missingEmail: number;
    unverified: number;
    ambiguous: number;
    reviewPending: number;
  };
  estimatedActionCount: number;
  estimatedOutboxCount: number;
  progress?: Record<string, number>;
  failureClasses?: Record<string, number>;
  lastProgressAt?: string | null;
  nextRetryAt?: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  claimedAt: string | null;
  completedAt: string | null;
}

export function registerCommunicationCampaignRoutes(
  app: CampaignApp,
  dependencies: CommunicationCampaignDependencies,
): void {
  for (const path of [
    "/v1/admin/communications/reconfirmation-campaigns",
    "/v1/admin/communications/campaigns",
  ]) {
    app.post(path, async (c) => {
      const parsed = campaignRequestSchema.safeParse(
        await parseCampaignBody(c.req.raw),
      );
      if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
      await requireCampaignDelegate(c, dependencies);
      try {
        if (parsed.data.action === "preview") {
          return c.json(
            await previewReconfirmationCampaign(
              c,
              parsed.data.selection,
            ),
            200,
            { "Cache-Control": "no-store" },
          );
        }
        await requireCampaignTenant(c, dependencies);
        return c.json(
          await executeReconfirmationCampaign(c, parsed.data.previewId),
          202,
          { "Cache-Control": "no-store" },
        );
      } catch (error) {
        return campaignError(c, error);
      }
    });
    app.get(`${path}/:campaignId`, async (c) => {
      await requireCampaignDelegate(c, dependencies);
      try {
        return c.json(
          await readReconfirmationCampaign(c, c.req.param("campaignId")),
          200,
          { "Cache-Control": "no-store" },
        );
      } catch (error) {
        return campaignError(c, error);
      }
    });
    app.post(`${path}/:campaignId/retry`, async (c) => {
      await requireCampaignTenant(c, dependencies);
      try {
        return c.json(
          await retryReconfirmationCampaign(c, c.req.param("campaignId")),
          202,
          { "Cache-Control": "no-store" },
        );
      } catch (error) {
        return campaignError(c, error);
      }
    });
    app.post(`${path}/:campaignId/cancel`, async (c) => {
      await requireCampaignTenant(c, dependencies);
      try {
        return c.json(
          await cancelReconfirmationCampaign(c, c.req.param("campaignId")),
          200,
          { "Cache-Control": "no-store" },
        );
      } catch (error) {
        return campaignError(c, error);
      }
    });
  }
}

export async function previewReconfirmationCampaign(
  c: CampaignContext,
  selection: ReconfirmationCampaignSelection,
): Promise<ReconfirmationCampaign> {
  const normalized = campaignSelectionSchema.parse(selection);
  const selectionKey = await sha256Base64Url(JSON.stringify(normalized));
  await expireCampaignActions(c.env);
  const existing = await c.env.APP_DB.prepare(
    `SELECT ${campaignColumns}
     FROM communication_reconfirmation_campaign
     WHERE issuer = ? AND tenantId = ?
       AND selectionKey = ? AND status IN ('preview', 'running')
       AND expiresAt > ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    selectionKey,
    new Date().toISOString(),
  ).first<CampaignDatabaseRow>();
  if (existing) return campaignResponse(c, existing);
  const snapshot = await selectCampaignSnapshot(c, normalized);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await c.env.APP_DB.prepare(
    `INSERT INTO communication_reconfirmation_campaign (
       id, issuer, tenantId, status, selectionKey, selectionFingerprint, sourceSnapshot,
       selectionJson, targetListsJson, snapshotJson, countsJson, createdBy,
       createdAt, updatedAt, expiresAt
     ) VALUES (?, ?, ?, 'preview', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    selectionKey,
    snapshot.selectionFingerprint,
    JSON.stringify({
      source: normalized.source,
      evidenceCutoff: snapshot.evidenceCutoff,
      dataFingerprint: snapshot.dataFingerprint,
    }),
    JSON.stringify(normalized),
    JSON.stringify(normalized.targetLists),
    JSON.stringify(snapshot.people),
    JSON.stringify(snapshot.counts),
    c.get("identity").sub,
    now,
    now,
    new Date(Date.now() + CAMPAIGN_PREVIEW_SECONDS * 1000).toISOString(),
  ).run();
  await auditCampaignOperation(c, "communication_reconfirmation_campaign_previewed", {
    campaignId: id,
    selectionFingerprint: snapshot.selectionFingerprint,
    uniquePersonCount: snapshot.counts.uniquePersonCount,
    listCount: normalized.targetLists.length,
  });
  return readReconfirmationCampaign(c, id);
}

export async function executeReconfirmationCampaign(
  c: CampaignContext,
  previewId: string,
): Promise<ReconfirmationCampaign> {
  const row = await readCampaignRow(c, previewId);
  if (
    row.status !== "preview" ||
    Date.parse(row.expiresAt) <= Date.now()
  ) {
    throw new CampaignConflictError();
  }
  const selection = campaignSelectionSchema.parse(JSON.parse(row.selectionJson));
  const current = await selectCampaignSnapshot(c, selection);
  if (
    current.selectionFingerprint !== row.selectionFingerprint ||
    row.snapshotJson !== JSON.stringify(current.people)
  ) {
    throw new CampaignConflictError();
  }
  const now = new Date().toISOString();
  const campaignExpiry = new Date(
    Date.now() + CAMPAIGN_RUNTIME_SECONDS * 1000,
  ).toISOString();
  const claimed = await c.env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign
     SET status = 'running', claimedAt = ?, updatedAt = ?, expiresAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?
       AND status = 'preview' AND expiresAt > ?`,
  ).bind(
    now,
    now,
    campaignExpiry,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    previewId,
    now,
  ).run();
  if (claimed.meta.changes !== 1) throw new CampaignConflictError();
  await auditCampaignOperation(c, "communication_reconfirmation_campaign_started", {
    campaignId: previewId,
    uniquePersonCount: (
      JSON.parse(row.countsJson) as CampaignCounts
    ).uniquePersonCount,
  });
  return readReconfirmationCampaign(c, previewId);
}

export async function cancelReconfirmationCampaign(
  c: CampaignContext,
  campaignId: string,
): Promise<ReconfirmationCampaign> {
  const row = await readCampaignRow(c, campaignId);
  if (
    row.status !== "preview" &&
    row.status !== "running"
  ) {
    throw new CampaignConflictError();
  }
  if (Date.parse(row.expiresAt) <= Date.now()) {
    throw new CampaignConflictError();
  }
  const now = new Date().toISOString();
  // The status change must win before any cleanup follows, so a request that
  // raced a cancellation, an expiry or a completion stops nothing. Each
  // cleanup statement therefore acts only when the campaign is now cancelled.
  const [campaign, actions, outbox, people] = await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign
       SET status = 'cancelled', completedAt = ?, updatedAt = ?
       WHERE issuer = ? AND tenantId = ? AND id = ?
         AND status IN ('preview', 'running')
         AND expiresAt > ?`,
    ).bind(
      now,
      now,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      campaignId,
      now,
    ),
    // An action the person already used is history and is kept. One still
    // outstanding is revoked, so its signed link stops working.
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND campaignId = ?
         AND consumedAt IS NULL AND cancelledAt IS NULL
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = person_action.issuer
             AND id = person_action.campaignId AND status = 'cancelled'
         )`,
    ).bind(now, c.env.IDP_ISSUER, campaignId),
    c.env.APP_DB.prepare(
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'campaign_cancelled',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND campaignId = ? AND cancelledAt = ?
             AND EXISTS (
               SELECT 1 FROM communication_reconfirmation_campaign
               WHERE issuer = person_action.issuer
                 AND id = person_action.campaignId AND status = 'cancelled'
             )
         )`,
    ).bind(
      now,
      c.env.IDP_ISSUER,
      c.env.IDP_ISSUER,
      campaignId,
      now,
    ),
    c.env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = 'cancelled', completedAt = ?, updatedAt = ?
       WHERE issuer = ? AND tenantId = ? AND campaignId = ?
         AND state IN (
           'previewed', 'queued', 'handoff_pending', 'handed_off',
           'failed_transient'
         )
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = communication_reconfirmation_campaign_person.issuer
             AND id = communication_reconfirmation_campaign_person.campaignId
             AND status = 'cancelled'
         )`,
    ).bind(
      now,
      now,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      campaignId,
    ),
  ]);
  if (campaign.meta.changes !== 1) throw new CampaignConflictError();
  await auditCampaignOperation(
    c,
    "communication_reconfirmation_campaign_cancelled",
    {
      campaignId,
      outstandingActionsRevoked: actions.meta.changes,
      pendingEmailsStopped: outbox.meta.changes,
      peopleReleased: people.meta.changes,
    },
  );
  return readReconfirmationCampaign(c, campaignId);
}

export async function retryReconfirmationCampaign(
  c: CampaignContext,
  campaignId: string,
): Promise<ReconfirmationCampaign> {
  const campaign = await readReconfirmationCampaign(c, campaignId);
  if (
    campaign.status !== "running" ||
    Date.parse(campaign.expiresAt) <= Date.now()
  ) {
    throw new CampaignConflictError();
  }
  const now = new Date().toISOString();
  const [newActions, existingActions] = await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign_person
     SET state = 'queued', failureClass = NULL, nextRetryAt = NULL,
         updatedAt = ?
     WHERE issuer = ? AND tenantId = ? AND campaignId = ?
       AND state = 'failed_transient'
       AND actionId IS NULL
       AND EXISTS (
         SELECT 1 FROM communication_reconfirmation_campaign
         WHERE issuer = ? AND tenantId = ? AND id = ?
           AND status = 'running' AND expiresAt > ?
       )`).bind(
    now,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    campaignId,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    campaignId,
    now,
  ),
    c.env.APP_DB.prepare(
      `UPDATE person_email_outbox
       SET state = 'pending', nextAttemptAt = ?, leaseUntil = NULL,
           updatedAt = ?
       WHERE issuer = ? AND state = 'pending'
         AND actionId IN (
           SELECT person.actionId
           FROM communication_reconfirmation_campaign_person person
           JOIN person_action action
             ON action.issuer = person.issuer
            AND action.id = person.actionId
           WHERE person.issuer = ? AND person.tenantId = ?
             AND person.campaignId = ? AND person.state = 'failed_transient'
             AND person.actionId IS NOT NULL
             AND action.consumedAt IS NULL AND action.cancelledAt IS NULL
             AND action.expiresAt > ?
         )
         AND EXISTS (
            SELECT 1 FROM communication_reconfirmation_campaign
            WHERE issuer = ? AND tenantId = ? AND id = ?
              AND status = 'running' AND expiresAt > ?
         )`,
    ).bind(
      Date.now(),
      now,
      c.env.IDP_ISSUER,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      campaignId,
      now,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      campaignId,
      now,
    ),
  ]);
  if (existingActions.meta.changes > 0) {
    await c.env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = 'handoff_pending', failureClass = NULL,
           nextRetryAt = NULL, updatedAt = ?
       WHERE issuer = ? AND tenantId = ? AND campaignId = ?
         AND state = 'failed_transient' AND actionId IN (
           SELECT actionId FROM person_email_outbox
           WHERE issuer = ? AND state = 'pending' AND updatedAt = ?
         )
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = ? AND tenantId = ? AND id = ?
             AND status = 'running' AND expiresAt > ?
         )`,
    ).bind(
      now,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      campaignId,
      c.env.IDP_ISSUER,
      now,
      c.env.IDP_ISSUER,
      requiredTenantId(c.env),
      campaignId,
      now,
    ).run();
  }
  if (
    newActions.meta.changes === 0 &&
    existingActions.meta.changes === 0
  ) {
    throw new CampaignConflictError();
  }
  return readReconfirmationCampaign(c, campaignId);
}

export async function readReconfirmationCampaign(
  c: CampaignContext,
  campaignId: string,
): Promise<ReconfirmationCampaign> {
  return campaignResponse(c, await readCampaignRow(c, campaignId));
}

async function selectCampaignSnapshot(
  c: CampaignContext,
  selection: ReconfirmationCampaignSelection,
): Promise<{
  people: CampaignSnapshotPerson[];
  counts: CampaignCounts;
  selectionFingerprint: string;
  dataFingerprint: string;
  evidenceCutoff: string | null;
}> {
  const lists = await Promise.all(selection.targetLists.map((target) =>
    requireCampaignList(c, target.listCollection, target.listId)
  ));
  const rows = await readCampaignRelationshipRows(
    c,
    lists,
    selection.source,
    selection.reviewStates ?? ["matched", "approved"],
  );
  const grouped = groupCampaignRows(rows);
  const counts = await initialCampaignCounts(c, selection);
  const selected: CampaignSnapshotPerson[] = [];
  for (const person of grouped.values()) {
    if (person.suppressedEmail) {
      counts.suppressedExclusionCount += 1;
      continue;
    }
    if (person.importCandidate) {
      counts.reviewPendingExclusionCount += 1;
      continue;
    }
    if (person.emailCount === 0) {
      counts.missingEmailExclusionCount += 1;
      continue;
    }
    if (person.unverifiedEmail) counts.unverifiedEmailCount += 1;
    const eligible = reviewedCampaignRows(
      person.rows,
      selection.relationshipStates,
      counts,
    );
    if (eligible.length === 0) {
      continue;
    }
    selected.push({
      personId: person.personId,
      relationshipIds: eligible.map((row) => row.relationshipId),
      targetLists: eligible.map((row) => ({
        listCollection: row.entityCollection,
        listId: row.entityId,
      })),
    });
    for (const row of eligible) {
      if (row.status === "candidate") counts.candidateCount += 1;
      if (row.status === "pending") counts.pendingCount += 1;
    }
  }

  function reviewedCampaignRows(
    rows: CampaignRelationshipRow[],
    relationshipStates: Array<"candidate" | "pending"> | undefined,
    counts: CampaignCounts,
  ): CampaignRelationshipRow[] {
    const eligible = [];
    for (const row of rows) {
      if (!relationshipStateAllowed(row.status, relationshipStates)) {
        countRelationshipExclusions([row], counts);
        continue;
      }
      if (row.ambiguous) {
        counts.ambiguousExclusionCount += 1;
        continue;
      }
      if (!row.reviewed) {
        counts.reviewPendingExclusionCount += 1;
        continue;
      }
      eligible.push(row);
    }
    return eligible;
  }
  selected.sort((left, right) => left.personId.localeCompare(right.personId));
  counts.uniquePersonCount = selected.length;
  counts.estimatedActionCount = selected.length;
  counts.estimatedOutboxCount = selected.length;
  countCampaignScopes(selected, selection.targetLists, counts);
  const dataFingerprint = await sha256Base64Url(JSON.stringify({
    selected,
    counts,
    evidence: rows.map((row) => [
      row.personId,
      row.relationshipId,
      row.status,
      row.relationshipUpdatedAt,
      row.verifiedEmail,
      row.unverifiedEmail,
      row.suppressedEmail,
      row.evidenceFingerprint,
    ]).sort(),
  }));
  const selectionFingerprint = await sha256Base64Url(JSON.stringify({
    selection,
    dataFingerprint,
  }));
  return {
    people: selected,
    counts,
    selectionFingerprint,
    dataFingerprint,
    evidenceCutoff: rows
      .map((row) => row.latestEvidenceAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null,
  };
}

async function initialCampaignCounts(
  c: CampaignContext,
  selection: ReconfirmationCampaignSelection,
): Promise<CampaignCounts> {
  const evidenceOnlyCount = await countEvidenceOnlyCampaignRecords(
    c,
    selection,
  );
  return {
    uniquePersonCount: 0,
    bothListCount: 0,
    firstListOnlyCount: 0,
    secondListOnlyCount: 0,
    candidateCount: 0,
    pendingCount: 0,
    activeExclusionCount: 0,
    unsubscribedExclusionCount: 0,
    suppressedExclusionCount: 0,
    missingEmailExclusionCount: evidenceOnlyCount,
    unverifiedEmailCount: 0,
    ambiguousExclusionCount: 0,
    reviewPendingExclusionCount: evidenceOnlyCount,
    estimatedActionCount: 0,
    estimatedOutboxCount: 0,
  };
}

async function countEvidenceOnlyCampaignRecords(
  c: CampaignContext,
  selection: ReconfirmationCampaignSelection,
): Promise<number> {
  const row = await c.env.APP_DB.prepare(
    `SELECT COUNT(DISTINCT
       COALESCE(externalObjectId, id) || ':' ||
       COALESCE(listCollection, '') || ':' || COALESCE(listId, '')
     ) AS count
     FROM person_evidence
     WHERE issuer = ? AND tenantId = ? AND personId IS NULL
       AND personEmailId IS NULL
       ${selection.source === "all" ? "" : "AND provider = ?"}
       AND (${selection.targetLists.map(
         () => "(listCollection = ? AND listId = ?)",
       ).join(" OR ")})`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    ...(selection.source === "all" ? [] : [selection.source]),
    ...selection.targetLists.flatMap((list) => [
      list.listCollection,
      list.listId,
    ]),
  ).first<{ count: number }>();
  return row?.count ?? 0;
}

interface CampaignRelationshipRow {
  personId: string;
  relationshipId: string;
  entityCollection: string;
  entityId: string;
  status: string;
  relationshipUpdatedAt: string;
  emailCount: number;
  verifiedEmail: number;
  unverifiedEmail: number;
  suppressedEmail: number;
  reviewed: number;
  ambiguous: number;
  importCandidate: number;
  suppressedRelationship: number;
  evidenceFingerprint: string | null;
  latestEvidenceAt: string | null;
}

async function readCampaignRelationshipRows(
  c: CampaignContext,
  lists: Array<{ collection: string; id: string; relationType: string }>,
  source: string,
  reviewStates: Array<"matched" | "approved">,
): Promise<CampaignRelationshipRow[]> {
  const values: Array<string> = [
    ...(source === "all" ? [] : [source]),
    ...reviewStates,
    ...(source === "all" ? [] : [source]),
    ...lists.flatMap((list) => [
      list.collection,
      list.id,
      list.relationType,
    ]),
    ...(source === "all" ? [] : [source]),
    requiredTenantId(c.env),
    c.env.IDP_ISSUER,
    ...lists.flatMap((list) => [
      list.collection,
      list.id,
      list.relationType,
    ]),
  ];
  const rows = await c.env.APP_DB.prepare(
    `SELECT r.personId, r.id AS relationshipId, r.entityCollection,
       r.entityId, r.status, r.updatedAt AS relationshipUpdatedAt,
       (SELECT COUNT(*) FROM person_email e
          WHERE e.issuer = r.issuer AND e.personId = r.personId
            AND e.status IN ('verified', 'unverified')) AS emailCount,
       EXISTS (
         SELECT 1 FROM person_email e
         WHERE e.issuer = r.issuer AND e.personId = r.personId
           AND e.status = 'verified'
       ) AS verifiedEmail,
       EXISTS (
         SELECT 1 FROM person_email e
         WHERE e.issuer = r.issuer AND e.personId = r.personId
           AND e.status = 'unverified'
       ) AS unverifiedEmail,
       EXISTS (
         SELECT 1 FROM person_email e
         WHERE e.issuer = r.issuer AND e.personId = r.personId
           AND e.status = 'suppressed'
       ) AS suppressedEmail,
       json_extract(p.attributesJson, '$.importCandidate') AS importCandidate,
       EXISTS (
         SELECT 1 FROM person_evidence e
         WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
           AND e.personId = r.personId
           ${source === "all" ? "" : "AND e.provider = ?"}
           AND e.reviewStatus IN (${
             reviewStates.map(() => "?").join(", ")
           })
           AND (
             e.relationshipId = r.id OR
             (e.listCollection = r.entityCollection AND e.listId = r.entityId)
           )
       ) AS reviewed,
       EXISTS (
         SELECT 1 FROM person_evidence e
         WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
           AND e.personId = r.personId
           AND e.reviewStatus = 'pending'
           AND e.matchBasis = 'unverified_email_review'
           ${source === "all" ? "" : "AND e.provider = ?"}
           AND (
             e.relationshipId = r.id OR
             (e.listCollection = r.entityCollection AND e.listId = r.entityId)
           )
       ) AS ambiguous,
       EXISTS (
         SELECT 1 FROM person_relationship suppressed
         WHERE suppressed.issuer = r.issuer
           AND suppressed.personId = r.personId
           AND suppressed.status = 'suppressed'
           AND suppressed.supersededById IS NULL
           AND (${lists.map(
             () =>
               "(suppressed.entityCollection = ? AND suppressed.entityId = ? " +
               "AND suppressed.relationType = ?)",
           ).join(" OR ")})
       ) AS suppressedRelationship,
       (
         SELECT e.fingerprint FROM person_evidence e
         WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
           AND e.personId = r.personId
           ${source === "all" ? "" : "AND e.provider = ?"}
           AND (
             e.relationshipId = r.id OR
             (e.listCollection = r.entityCollection AND e.listId = r.entityId)
           )
         ORDER BY e.observedAt DESC, e.id DESC LIMIT 1
       ) AS evidenceFingerprint,
       (
         SELECT MAX(e.observedAt) FROM person_evidence e
         WHERE e.issuer = r.issuer AND e.tenantId = p.tenantId
           AND e.personId = r.personId
           AND (
             e.relationshipId = r.id OR
             (e.listCollection = r.entityCollection AND e.listId = r.entityId)
           )
       ) AS latestEvidenceAt
     FROM person_relationship r
     JOIN person p ON p.issuer = r.issuer AND p.id = r.personId
       AND p.tenantId = ? AND p.status = 'active'
     WHERE r.issuer = ?
       AND r.supersededById IS NULL
       AND (${lists.map(
         () =>
           "(r.entityCollection = ? AND r.entityId = ? AND r.relationType = ?)",
       ).join(" OR ")})`,
  ).bind(...values).all<CampaignRelationshipRow>();
  return rows.results;
}

function groupCampaignRows(rows: CampaignRelationshipRow[]) {
  const grouped = new Map<string, {
    personId: string;
    rows: CampaignRelationshipRow[];
    emailCount: number;
    verifiedEmail: boolean;
    unverifiedEmail: boolean;
    suppressedEmail: boolean;
    reviewed: boolean;
    ambiguous: boolean;
    suppressedRelationship: boolean;
    importCandidate: boolean;
  }>();
  for (const row of rows) {
    const current = grouped.get(row.personId) ?? {
      personId: row.personId,
      rows: [],
      emailCount: row.emailCount,
      verifiedEmail: Boolean(row.verifiedEmail),
      unverifiedEmail: Boolean(row.unverifiedEmail),
      suppressedEmail: Boolean(row.suppressedEmail),
      reviewed: Boolean(row.reviewed),
      ambiguous: Boolean(row.ambiguous),
      suppressedRelationship: Boolean(row.suppressedRelationship),
      importCandidate: Boolean(row.importCandidate),
    };
    current.rows.push(row);
    grouped.set(row.personId, current);
  }
  return grouped;
}

function relationshipStateAllowed(
  status: string,
  states: Array<"candidate" | "pending"> | undefined,
): boolean {
  return (states ?? ["candidate", "pending"]).includes(
    status as "candidate" | "pending",
  );
}

function countRelationshipExclusions(
  rows: CampaignRelationshipRow[],
  counts: CampaignCounts,
): void {
  for (const row of rows) {
    if (row.status === "active") counts.activeExclusionCount += 1;
    if (row.status === "unsubscribed") counts.unsubscribedExclusionCount += 1;
    if (row.status === "suppressed") counts.suppressedExclusionCount += 1;
  }
}

function countCampaignScopes(
  people: CampaignSnapshotPerson[],
  lists: Array<{ listCollection: string; listId: string }>,
  counts: CampaignCounts,
): void {
  if (lists.length < 2) {
    counts.firstListOnlyCount = people.length;
    return;
  }
  const first = listIdentity(lists[0]!);
  const second = listIdentity(lists[1]!);
  for (const person of people) {
    const keys = new Set(person.targetLists.map(listIdentity));
    if (keys.has(first) && keys.has(second)) {
      counts.bothListCount += 1;
    } else if (keys.has(first)) {
      counts.firstListOnlyCount += 1;
    } else if (keys.has(second)) {
      counts.secondListOnlyCount += 1;
    }
  }
}

export async function processCommunicationCampaignBatch(
  env: AppBindings,
  dependencies: CommunicationCampaignDependencies = {},
): Promise<{ processed: number }> {
  await expireCampaignActions(env);
  const campaigns = await env.APP_DB.prepare(
    `SELECT ${campaignColumns}
     FROM communication_reconfirmation_campaign
     WHERE issuer = ? AND tenantId = ?
       AND status = 'running' AND expiresAt > ?
     ORDER BY claimedAt, id
     LIMIT 10`,
  ).bind(
    env.IDP_ISSUER,
    requiredTenantId(env),
    new Date().toISOString(),
  ).all<CampaignDatabaseRow>();
  let processed = 0;
  for (const campaign of campaigns.results) {
    await reconcileCampaignOutbox(env, campaign.id);
    const remaining = CAMPAIGN_CHUNK_SIZE - processed;
    if (remaining <= 0) break;
    processed += await processCampaignPeople(
      env,
      campaign,
      remaining,
      dependencies,
    );
    await completeCampaignIfTerminal(env, campaign);
  }
  return { processed };
}

async function processCampaignPeople(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
  limit: number,
  dependencies: CommunicationCampaignDependencies,
): Promise<number> {
  const snapshot = JSON.parse(campaign.snapshotJson) as CampaignSnapshotPerson[];
  const snapshotByPerson = new Map(
    snapshot.map((person) => [person.personId, person]),
  );
  const queued = await env.APP_DB.prepare(
    `SELECT personId
     FROM communication_reconfirmation_campaign_person
     WHERE issuer = ? AND tenantId = ? AND campaignId = ?
       AND state = 'queued' AND actionId IS NULL
       AND (nextRetryAt IS NULL OR nextRetryAt <= ?)
       AND EXISTS (
         SELECT 1 FROM communication_reconfirmation_campaign
         WHERE issuer = ? AND tenantId = ? AND id = ?
           AND status = 'running' AND expiresAt > ?
       )
     ORDER BY id
     LIMIT ?`,
  ).bind(
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
    new Date().toISOString(),
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
    new Date().toISOString(),
    limit,
  ).all<{ personId: string }>();
  let processed = 0;
  for (const row of queued.results) {
    const person = snapshotByPerson.get(row.personId);
    if (!person) continue;
    processed += 1;
    await processQueuedCampaignPerson(env, campaign, person, dependencies);
  }
  if (processed >= limit) return processed;
  const existing = await env.APP_DB.prepare(
    `SELECT personId
     FROM communication_reconfirmation_campaign_person
     WHERE issuer = ? AND tenantId = ? AND campaignId = ?`,
  ).bind(
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
  ).all<{ personId: string }>();
  const done = new Set(existing.results.map((row) => row.personId));
  const pending = snapshot.filter((person) => !done.has(person.personId))
    .slice(0, limit - processed);
  for (const person of pending) {
    const inserted = await queueCampaignPerson(env, campaign, person);
    if (!inserted) continue;
    processed += 1;
    await processQueuedCampaignPerson(env, campaign, person, dependencies);
  }
  return processed;
}

async function processQueuedCampaignPerson(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
  person: CampaignSnapshotPerson,
  dependencies: CommunicationCampaignDependencies,
): Promise<void> {
  try {
    await createCampaignAction(env, campaign, person, dependencies);
  } catch {
    await markCampaignPerson(
      env,
      campaign,
      person.personId,
      "failed_transient",
      "processing_error",
    );
  }
}

async function queueCampaignPerson(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
  person: CampaignSnapshotPerson,
): Promise<boolean> {
  const now = new Date().toISOString();
  const inserted = await env.APP_DB.prepare(
    `INSERT INTO communication_reconfirmation_campaign_person (
       id, campaignId, issuer, tenantId, personId, relationshipIdsJson,
       targetListsJson, state, attemptCount, createdAt, updatedAt
     ) SELECT ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM communication_reconfirmation_campaign
       WHERE issuer = ? AND tenantId = ? AND id = ?
         AND status = 'running' AND expiresAt > ?
     )
     ON CONFLICT(campaignId, personId) DO NOTHING`,
  ).bind(
    crypto.randomUUID(),
    campaign.id,
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    person.personId,
    JSON.stringify(person.relationshipIds),
    JSON.stringify(person.targetLists),
    now,
    now,
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
    new Date().toISOString(),
  ).run();
  return inserted.meta.changes === 1;
}

async function createCampaignAction(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
  person: CampaignSnapshotPerson,
  dependencies: CommunicationCampaignDependencies,
): Promise<void> {
  const eligibility = await campaignActionEligibility(env, campaign, person);
  if (!eligibility.email) {
    await markCampaignPerson(
      env,
      campaign,
      person.personId,
      eligibility.state,
      eligibility.failureClass,
    );
    return;
  }
  const actionId = crypto.randomUUID();
  const now = new Date().toISOString();
  const actionExpiry = new Date(
    Date.now() + CAMPAIGN_ACTION_SECONDS * 1000,
  ).toISOString();
  const inserted = await env.APP_DB.batch([
    env.APP_DB.prepare(
      `INSERT INTO person_action (
         id, issuer, personId, personEmailId, relationshipId, campaignId,
         purpose, targetStatus, payloadJson, expiresAt, createdAt
       ) SELECT ?, ?, ?, ?, NULL, ?, 'confirm_communication_preferences',
         NULL, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM communication_reconfirmation_campaign
         WHERE issuer = ? AND tenantId = ? AND id = ?
           AND status = 'running' AND expiresAt > ?
       )`,
    ).bind(
      actionId,
      env.IDP_ISSUER,
      person.personId,
      eligibility.email.id,
      campaign.id,
      JSON.stringify({
        campaignId: campaign.id,
        relationshipIds: person.relationshipIds,
        selectionIntentRequired: true,
        unselectedPolicy: "unsubscribe",
      }),
      actionExpiry,
      now,
      env.IDP_ISSUER,
      campaignSelectionTenant(campaign),
      campaign.id,
      now,
    ),
    env.APP_DB.prepare(
      `INSERT INTO person_email_outbox (
         id, issuer, actionId, recipientEmail, state, attemptCount,
         nextAttemptAt, createdAt, updatedAt
       ) SELECT ?, ?, ?, ?, 'pending', 0, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM communication_reconfirmation_campaign
         WHERE issuer = ? AND tenantId = ? AND id = ?
           AND status = 'running' AND expiresAt > ?
       )`,
    ).bind(
      crypto.randomUUID(),
      env.IDP_ISSUER,
      actionId,
      eligibility.email.email,
      Date.now(),
      now,
      now,
      env.IDP_ISSUER,
      campaignSelectionTenant(campaign),
      campaign.id,
      now,
    ),
    ...person.relationshipIds.map((relationshipId) =>
      env.APP_DB.prepare(
        `UPDATE person_relationship
         SET status = 'pending', version = version + 1, updatedAt = ?
         WHERE issuer = ? AND id = ? AND personId = ?
           AND status = 'candidate' AND supersededById IS NULL
           AND EXISTS (
             SELECT 1 FROM communication_reconfirmation_campaign
             WHERE issuer = ? AND tenantId = ? AND id = ?
               AND status = 'running' AND expiresAt > ?
           )`,
      ).bind(
        now,
        env.IDP_ISSUER,
        relationshipId,
        person.personId,
        env.IDP_ISSUER,
        campaignSelectionTenant(campaign),
        campaign.id,
        now,
      )
    ),
    env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = 'handoff_pending', actionId = ?, attemptCount =
         attemptCount + 1, updatedAt = ?
       WHERE issuer = ? AND tenantId = ? AND campaignId = ? AND personId = ?
         AND state = 'queued'
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = ? AND tenantId = ? AND id = ?
             AND status = 'running' AND expiresAt > ?
         )`,
    ).bind(
      actionId,
      now,
      env.IDP_ISSUER,
      campaignSelectionTenant(campaign),
      campaign.id,
      person.personId,
      env.IDP_ISSUER,
      campaignSelectionTenant(campaign),
      campaign.id,
      now,
    ),
  ]);
  if (
    inserted[0]?.meta.changes !== 1 ||
    inserted[1]?.meta.changes !== 1 ||
    inserted[2 + person.relationshipIds.length]?.meta.changes !== 1
  ) {
    await markCampaignPerson(
      env,
      campaign,
      person.personId,
      "failed_transient",
      "action_create_conflict",
    );
    return;
  }
  await flushPersonEmailOutbox(env, {
    dispatchEmail: dependencies.dispatchEmail,
  }, actionId);
}

async function campaignActionEligibility(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
  person: CampaignSnapshotPerson,
): Promise<{
  email: { id: string; email: string } | null;
  state: "suppressed" | "withdrawn" | "failed_transient";
  failureClass: string | null;
}> {
  const tenantId = campaignSelectionTenant(campaign);
  const placeholders = person.relationshipIds.map(() => "?").join(", ");
  const blocked = await env.APP_DB.prepare(
    `SELECT
       EXISTS (
         SELECT 1 FROM person_email e
         WHERE e.issuer = ? AND e.personId = ? AND e.status = 'suppressed'
       ) AS suppressedEmail,
       EXISTS (
         SELECT 1 FROM person_relationship r
         WHERE r.issuer = ? AND r.id IN (${placeholders})
           AND r.personId = ? AND r.status IN (
             'active', 'unsubscribed', 'suppressed'
           )
       ) AS blockedRelationship,
       (
         SELECT COUNT(*) FROM person_relationship r
         WHERE r.issuer = ? AND r.id IN (${placeholders})
             AND r.personId = ? AND r.status IN ('candidate', 'pending')
             AND r.supersededById IS NULL
       ) AS eligibleRelationships,
       EXISTS (
         SELECT 1 FROM person_action a
         WHERE a.issuer = ? AND a.personId = ?
           AND a.consumedAt IS NULL AND a.cancelledAt IS NULL
           AND a.expiresAt > ?
           AND (
           a.relationshipId IN (${placeholders}) OR EXISTS (
               SELECT 1 FROM json_each(a.payloadJson, '$.relationshipIds') id
               WHERE id.value IN (${placeholders})
             )
           )
       ) AS duplicateAction`,
  ).bind(
    env.IDP_ISSUER,
    person.personId,
    env.IDP_ISSUER,
    ...person.relationshipIds,
    person.personId,
    env.IDP_ISSUER,
    ...person.relationshipIds,
    person.personId,
    env.IDP_ISSUER,
    person.personId,
    new Date().toISOString(),
    ...person.relationshipIds,
    ...person.relationshipIds,
  ).first<{
    suppressedEmail: number;
    blockedRelationship: number;
    eligibleRelationships: number;
    duplicateAction: number;
  }>();
  if (blocked?.suppressedEmail) {
    return {
      email: null,
      state: "suppressed",
      failureClass: "suppressed_email",
    };
  }
  if (blocked?.blockedRelationship) {
    return {
      email: null,
      state: "withdrawn",
      failureClass: "relationship_changed",
    };
  }
  if (blocked?.eligibleRelationships !== person.relationshipIds.length) {
    return {
      email: null,
      state: "withdrawn",
      failureClass: "relationship_changed",
    };
  }
  if (blocked?.duplicateAction) {
    return {
      email: null,
      state: "withdrawn",
      failureClass: "duplicate_live_action",
    };
  }
  const email = await env.APP_DB.prepare(
    `SELECT id, email
     FROM person_email
     WHERE issuer = ? AND personId = ?
       AND status IN ('verified', 'unverified')
     ORDER BY CASE status WHEN 'verified' THEN 0 ELSE 1 END, updatedAt DESC, id
     LIMIT 1`,
  ).bind(env.IDP_ISSUER, person.personId).first<{ id: string; email: string }>();
  if (!email) {
    return {
      email: null,
      state: "failed_transient",
      failureClass: "missing_email",
    };
  }
  const personRow = await env.APP_DB.prepare(
    `SELECT 1 AS found
     FROM person
     WHERE issuer = ? AND tenantId = ? AND id = ? AND status = 'active'`,
  ).bind(env.IDP_ISSUER, tenantId, person.personId).first<{ found: number }>();
  return personRow
    ? { email, state: "failed_transient", failureClass: null }
    : {
        email: null,
        state: "withdrawn",
        failureClass: "person_inactive",
      };
}

async function markCampaignPerson(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
  personId: string,
  state: "suppressed" | "withdrawn" | "failed_transient",
  failureClass: string | null,
): Promise<void> {
  const now = new Date().toISOString();
  await env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign_person
     SET state = ?, failureClass = ?, completedAt = ?,
         nextRetryAt = CASE WHEN ? = 'failed_transient'
           THEN ? ELSE NULL END,
         updatedAt = ?
     WHERE issuer = ? AND tenantId = ? AND campaignId = ? AND personId = ?
       AND EXISTS (
         SELECT 1 FROM communication_reconfirmation_campaign
         WHERE issuer = ? AND tenantId = ? AND id = ?
           AND status = 'running' AND expiresAt > ?
       )`,
  ).bind(
    state,
    failureClass,
    state === "failed_transient" ? null : now,
    state,
    new Date(Date.now() + 15 * 60_000).toISOString(),
    now,
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
    personId,
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
    now,
  ).run();
}

async function reconcileCampaignOutbox(
  env: AppBindings,
  campaignId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await env.APP_DB.batch([
    env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = 'failed_transient',
           failureClass = COALESCE((
             SELECT lastError FROM person_email_outbox
             WHERE actionId =
               communication_reconfirmation_campaign_person.actionId
           ), 'delivery_retry'),
           nextRetryAt = (
             SELECT strftime(
               '%Y-%m-%dT%H:%M:%fZ',
               nextAttemptAt / 1000.0,
               'unixepoch'
             )
             FROM person_email_outbox
             WHERE actionId =
               communication_reconfirmation_campaign_person.actionId
           ),
           updatedAt = ?
       WHERE campaignId = ? AND state = 'handoff_pending'
         AND actionId IN (
           SELECT actionId FROM person_email_outbox
           WHERE state = 'pending' AND attemptCount > 0
         )
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = ? AND tenantId = ? AND id = ?
             AND status = 'running' AND expiresAt > ?
         )`,
    ).bind(
      now,
      campaignId,
      env.IDP_ISSUER,
      requiredTenantId(env),
      campaignId,
      now,
    ),
    env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = 'handed_off', updatedAt = ?
       WHERE campaignId = ? AND actionId IN (
         SELECT actionId FROM person_email_outbox
         WHERE state = 'handed_off'
       ) AND state IN ('handoff_pending', 'failed_transient')
          AND EXISTS (
            SELECT 1 FROM communication_reconfirmation_campaign
            WHERE issuer = ? AND tenantId = ? AND id = ?
              AND status = 'running' AND expiresAt > ?
          )`,
    ).bind(
      now,
      campaignId,
      env.IDP_ISSUER,
      requiredTenantId(env),
      campaignId,
      now,
    ),
    env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = 'failed_terminal', failureClass = 'outbox_terminal',
           completedAt = ?, updatedAt = ?
       WHERE campaignId = ? AND actionId IN (
         SELECT actionId FROM person_email_outbox
         WHERE state = 'failed'
       ) AND state NOT IN ('confirmed', 'declined', 'failed_terminal')
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = ? AND tenantId = ? AND id = ?
             AND status = 'running' AND expiresAt > ?
         )`,
    ).bind(
      now,
      now,
      campaignId,
      env.IDP_ISSUER,
      requiredTenantId(env),
      campaignId,
      now,
    ),
    env.APP_DB.prepare(
      `UPDATE communication_reconfirmation_campaign_person
       SET state = CASE
         WHEN EXISTS (
           SELECT 1 FROM person_email_outbox outbox
           WHERE outbox.actionId =
             communication_reconfirmation_campaign_person.actionId
             AND outbox.lastError = 'suppressed'
         ) THEN 'suppressed'
         WHEN EXISTS (
           SELECT 1 FROM person_email_outbox outbox
           WHERE outbox.actionId =
             communication_reconfirmation_campaign_person.actionId
             AND outbox.lastError = 'superseded'
         ) THEN 'withdrawn'
         ELSE 'cancelled' END,
         completedAt = ?, updatedAt = ?
       WHERE campaignId = ? AND actionId IN (
         SELECT actionId FROM person_email_outbox
         WHERE state = 'handed_off' AND lastError IN (
           'suppressed', 'superseded', 'obsolete_action'
         )
       ) AND state NOT IN ('confirmed', 'declined')
         AND EXISTS (
           SELECT 1 FROM communication_reconfirmation_campaign
           WHERE issuer = ? AND tenantId = ? AND id = ?
             AND status = 'running' AND expiresAt > ?
         )`,
    ).bind(
      now,
      now,
      campaignId,
      env.IDP_ISSUER,
      requiredTenantId(env),
      campaignId,
      now,
    ),
  ]);
}

async function completeCampaignIfTerminal(
  env: AppBindings,
  campaign: CampaignDatabaseRow,
): Promise<void> {
  const now = new Date().toISOString();
  await env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign
     SET status = CASE
       WHEN EXISTS (
         SELECT 1 FROM communication_reconfirmation_campaign_person
         WHERE campaignId = communication_reconfirmation_campaign.id
           AND state = 'failed_terminal'
       ) THEN 'failed'
       WHEN EXISTS (
        SELECT 1 FROM communication_reconfirmation_campaign_person
        WHERE campaignId = communication_reconfirmation_campaign.id
          AND state = 'expired'
       ) THEN 'expired' ELSE 'completed' END,
       completedAt = ?, updatedAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?
       AND status = 'running'
         AND expiresAt > ?
       AND json_array_length(snapshotJson) = (
         SELECT COUNT(*)
         FROM communication_reconfirmation_campaign_person
         WHERE campaignId = communication_reconfirmation_campaign.id
       )
       AND NOT EXISTS (
         SELECT 1
         FROM communication_reconfirmation_campaign_person
         WHERE campaignId = communication_reconfirmation_campaign.id
           AND state IN (
             'previewed', 'queued', 'handoff_pending', 'handed_off',
             'failed_transient'
           )
       )`,
  ).bind(
    now,
    now,
    env.IDP_ISSUER,
    campaignSelectionTenant(campaign),
    campaign.id,
    now,
  ).run();
}

async function expireCampaignActions(env: AppBindings): Promise<void> {
  const now = new Date().toISOString();
  await env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign_person
     SET state = 'expired', completedAt = ?, updatedAt = ?
     WHERE actionId IN (
       SELECT id FROM person_action
       WHERE issuer = ? AND purpose = 'confirm_communication_preferences'
         AND expiresAt <= ? AND consumedAt IS NULL
     ) AND issuer = ? AND tenantId = ?
       AND state IN (
         'handoff_pending', 'handed_off', 'failed_transient'
       )`,
  ).bind(
    now,
    now,
    env.IDP_ISSUER,
    now,
    env.IDP_ISSUER,
    requiredTenantId(env),
  ).run();
  await env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign
     SET status = 'expired', updatedAt = ?
     WHERE issuer = ? AND tenantId = ?
       AND status IN ('preview', 'running') AND expiresAt <= ?`,
  ).bind(now, env.IDP_ISSUER, requiredTenantId(env), now).run();
  await env.APP_DB.prepare(
    `UPDATE person_action
     SET cancelledAt = ?
     WHERE issuer = ? AND campaignId IN (
       SELECT id FROM communication_reconfirmation_campaign
       WHERE issuer = ? AND tenantId = ? AND status = 'expired'
     ) AND consumedAt IS NULL AND cancelledAt IS NULL`,
  ).bind(
    now,
    env.IDP_ISSUER,
    env.IDP_ISSUER,
    requiredTenantId(env),
  ).run();
  await env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'handed_off', lastError = 'campaign_expired',
        leaseUntil = NULL, updatedAt = ?
     WHERE issuer = ? AND state IN ('pending', 'sending')
       AND actionId IN (
        SELECT id FROM person_action
        WHERE issuer = ? AND cancelledAt = ?
          AND campaignId IN (
            SELECT id FROM communication_reconfirmation_campaign
            WHERE issuer = ? AND tenantId = ? AND status = 'expired'
          )
       )`,
  ).bind(
    now,
    env.IDP_ISSUER,
    env.IDP_ISSUER,
    now,
    env.IDP_ISSUER,
    requiredTenantId(env),
  ).run();
  await env.APP_DB.prepare(
    `UPDATE communication_reconfirmation_campaign_person
     SET state = 'expired', completedAt = ?, updatedAt = ?
     WHERE issuer = ? AND tenantId = ? AND campaignId IN (
       SELECT id FROM communication_reconfirmation_campaign
       WHERE issuer = ? AND tenantId = ? AND status = 'expired'
     ) AND state IN (
       'previewed', 'queued', 'handoff_pending', 'handed_off',
       'failed_transient'
     )`,
  ).bind(
    now,
    now,
    env.IDP_ISSUER,
    requiredTenantId(env),
    env.IDP_ISSUER,
    requiredTenantId(env),
  ).run();
}

async function campaignResponse(
  c: CampaignContext,
  row: CampaignDatabaseRow,
): Promise<ReconfirmationCampaign> {
  const counts = JSON.parse(row.countsJson) as CampaignCounts;
  const progressRows = await c.env.APP_DB.prepare(
    `SELECT state, COUNT(*) AS count
     FROM communication_reconfirmation_campaign_person
     WHERE issuer = ? AND tenantId = ? AND campaignId = ?
     GROUP BY state`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    row.id,
  ).all<{ state: string; count: number }>();
  const progress = Object.fromEntries(
    progressRows.results.map((entry) => [entry.state, entry.count]),
  );
  progress.previewed = Math.max(
    0,
    counts.uniquePersonCount -
      progressRows.results.reduce((total, entry) => total + entry.count, 0),
  );
  const progressDetails = await c.env.APP_DB.prepare(
    `SELECT MAX(updatedAt) AS lastProgressAt,
       MIN(nextRetryAt) AS nextRetryAt
     FROM communication_reconfirmation_campaign_person
     WHERE issuer = ? AND tenantId = ? AND campaignId = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    row.id,
  ).first<{
    lastProgressAt: string | null;
    nextRetryAt: string | null;
  }>();
  const failureRows = await c.env.APP_DB.prepare(
    `SELECT failureClass, COUNT(*) AS count
     FROM communication_reconfirmation_campaign_person
     WHERE issuer = ? AND tenantId = ? AND campaignId = ?
       AND failureClass IS NOT NULL
     GROUP BY failureClass`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    row.id,
  ).all<{ failureClass: string; count: number }>();
  return {
    id: row.id,
    previewId: row.id,
    status: row.status as ReconfirmationCampaign["status"],
    selectionFingerprint: row.selectionFingerprint,
    sourceSnapshot: JSON.parse(row.sourceSnapshot) as Record<string, unknown>,
    selection: JSON.parse(row.selectionJson) as ReconfirmationCampaignSelection,
    targetLists: JSON.parse(row.targetListsJson) as Array<{
      listCollection: string;
      listId: string;
    }>,
    uniquePersonCount: counts.uniquePersonCount,
    bothListCount: counts.bothListCount,
    firstListOnlyCount: counts.firstListOnlyCount,
    secondListOnlyCount: counts.secondListOnlyCount,
    candidateCount: counts.candidateCount,
    pendingCount: counts.pendingCount,
    exclusionCounts: {
      candidate: counts.candidateCount,
      pending: counts.pendingCount,
      active: counts.activeExclusionCount,
      unsubscribed: counts.unsubscribedExclusionCount,
      suppressed: counts.suppressedExclusionCount,
      missingEmail: counts.missingEmailExclusionCount,
      unverified: counts.unverifiedEmailCount,
      ambiguous: counts.ambiguousExclusionCount,
      reviewPending: counts.reviewPendingExclusionCount,
    },
    estimatedActionCount: counts.estimatedActionCount,
    estimatedOutboxCount: counts.estimatedOutboxCount,
    progress,
    failureClasses: Object.fromEntries(
      failureRows.results.map((failure) =>
        [failure.failureClass, failure.count]
      ),
    ),
    lastProgressAt: progressDetails?.lastProgressAt ?? null,
    nextRetryAt: progressDetails?.nextRetryAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
    claimedAt: row.claimedAt,
    completedAt: row.completedAt,
  };
}

async function readCampaignRow(
  c: CampaignContext,
  campaignId: string,
): Promise<CampaignDatabaseRow> {
  const row = await c.env.APP_DB.prepare(
    `SELECT ${campaignColumns}
     FROM communication_reconfirmation_campaign
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    campaignId,
  ).first<CampaignDatabaseRow>();
  if (!row) throw new CampaignNotFoundError();
  return row;
}

async function requireCampaignList(
  c: CampaignContext,
  collection: string,
  id: string,
): Promise<{ collection: string; id: string; relationType: string }> {
  const row = await c.env.APP_DB.prepare(
    `SELECT collection, id, dataJson
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
       AND status = 'published'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    collection,
    id,
  ).first<{ collection: string; id: string; dataJson: string }>();
  if (!row) throw new CampaignNotFoundError();
  const data = JSON.parse(row.dataJson) as Record<string, unknown>;
  const communication = data.communication &&
    typeof data.communication === "object"
    ? data.communication as Record<string, unknown>
    : {};
  const relationType = typeof communication.relationType === "string"
    ? communication.relationType
    : null;
  if (!relationType) throw new CampaignConfigurationError();
  return { collection: row.collection, id: row.id, relationType };
}

async function requireCampaignDelegate(
  c: CampaignContext,
  dependencies: CommunicationCampaignDependencies,
): Promise<void> {
  if (!dependencies.requireDelegateAdmin) throw new CampaignConfigurationError();
  await dependencies.requireDelegateAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function requireCampaignTenant(
  c: CampaignContext,
  dependencies: CommunicationCampaignDependencies,
): Promise<void> {
  if (!dependencies.requireTenantAdmin) throw new CampaignConfigurationError();
  await dependencies.requireTenantAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function auditCampaignOperation(
  c: CampaignContext,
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

async function parseCampaignBody(request: Request): Promise<unknown | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]
      ?.trim().toLowerCase() !== "application/json"
  ) return null;
  const text = await readBoundedRequestText(request, MAX_CAMPAIGN_BODY);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function campaignError(c: CampaignContext, error: unknown): Response {
  if (error instanceof CampaignNotFoundError) {
    return c.json({ error: "campaign_not_found" }, 404, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CampaignConflictError) {
    return c.json({ error: "campaign_conflict" }, 409, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof CampaignConfigurationError) {
    return c.json({ error: "service_unavailable" }, 503, {
      "Cache-Control": "no-store",
    });
  }
  throw error;
}

function campaignSelectionTenant(campaign: CampaignDatabaseRow): string {
  return campaign.tenantId;
}

function requiredTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new CampaignConfigurationError();
  return tenantId;
}

function listIdentity(list: { listCollection: string; listId: string }): string {
  return `${list.listCollection}:${list.listId}`;
}

const campaignColumns = `id, issuer, tenantId, status, selectionKey,
  selectionFingerprint, sourceSnapshot,
  selectionJson, targetListsJson, snapshotJson, countsJson, createdAt,
  updatedAt, expiresAt, claimedAt, completedAt`;

class CampaignConfigurationError extends Error {}
class CampaignNotFoundError extends Error {}
class CampaignConflictError extends Error {}

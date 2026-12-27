import { type Context, type Hono } from "hono";
import { z } from "zod";
import { readBoundedRequestText, RequestBodyTooLargeError } from "./body.js";
import { sha256Base64Url } from "./internal-identity.js";
import {
  addPersonIdentifier,
  createPerson,
  createPersonEmail,
  createOrUpdateRelationship,
  personEmailDigest,
  readCanonicalPerson,
  type PersonEmailRecord,
  type PersonRelationshipRecord,
} from "./people.js";
import type { AppBindings, Variables } from "./worker.js";

type MigrationContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type MigrationApp = Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

export interface AudienceMigrationDependencies {
  requireTenantAdmin?: (
    database: D1Database,
    issuer: string,
    identity: Variables["identity"],
  ) => Promise<unknown>;
}

const MAX_MIGRATION_BODY = 4 * 1024 * 1024;
const MAX_MIGRATION_RECORDS = 200;
const PREVIEW_TTL_SECONDS = 24 * 60 * 60;
const slug = z.string().trim().min(1).max(64).regex(
  /^[a-z][a-z0-9_.-]*$/u,
);
const identifier = z.string().trim().min(1).max(240);
const isoDateTime = z.iso.datetime();
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);

const migrationRelationshipSchema = z.object({
  listCollection: slug,
  listId: identifier,
  status: z.enum(["active", "unsubscribed", "suppressed"]),
  source: identifier,
  observedAt: isoDateTime,
}).strict();

export const audienceMigrationRecordSchema = z.object({
  provider: slug,
  externalObjectId: identifier.optional(),
  personId: identifier.optional(),
  identityHints: z.array(z.object({
    namespace: slug,
    externalId: identifier,
  }).strict()).max(20).default([]),
  // A reviewed reason is a coded token, never free text, because it is written
  // to the audit trail. `slug` allows only a short lowercase code.
  matchReason: slug.optional(),
  email: z.string().trim().email().max(254).optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
  observedAt: isoDateTime,
  relationships: z.array(migrationRelationshipSchema).min(1).max(10),
  deliverability: z.object({
    status: z.enum([
      "delivered",
      "dropped",
      "bounced",
      "suppressed",
      "unknown",
    ]),
    lastDeliveredAt: isoDateTime.optional(),
    observedAt: isoDateTime,
  }).strict(),
  globalUnsubscribed: z.boolean(),
  unmatchedCreate: z.boolean().default(false),
  rawReference: identifier,
}).strict().superRefine((value, ctx) => {
  addUniqueListIssue(value, ctx);
  addPreparedPersonIssue(value, ctx);
  addUnmatchedCreateIssue(value, ctx);
});

function addUniqueListIssue(
  value: z.infer<typeof audienceMigrationRecordSchema>,
  ctx: z.RefinementCtx,
): void {
  const keys = value.relationships.map((relationship) =>
    `${relationship.listCollection}:${relationship.listId}`
  );
  if (new Set(keys).size !== keys.length) {
    ctx.addIssue({
      code: "custom",
      message: "Migration relationship lists must be unique",
    });
  }
}

// A prepared personId is a reviewed mapping. Attach provider evidence to an
// arbitrary person only when the record carries a supporting identity hint or
// an explicitly coded reviewed reason, never from an ID alone.
function addPreparedPersonIssue(
  value: z.infer<typeof audienceMigrationRecordSchema>,
  ctx: z.RefinementCtx,
): void {
  if (
    value.personId !== undefined &&
    value.identityHints.length === 0 &&
    value.matchReason === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["matchReason"],
      message: "matchReason is required for a personId without identity hints",
    });
  }
}

// Creating a person for an unmatched record is an explicit package decision.
function addUnmatchedCreateIssue(
  value: z.infer<typeof audienceMigrationRecordSchema>,
  ctx: z.RefinementCtx,
): void {
  if (
    value.personId === undefined &&
    value.unmatchedCreate &&
    !value.email
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["email"],
      message: "unmatchedCreate requires an email",
    });
  }
}

export const audienceMigrationBatchSchema = z.object({
  authority: z.object({
    kind: z.literal("approved_historical_migration"),
    packageId: identifier,
    packageSha256: sha256Hex,
    approvedBy: z.string().trim().min(1).max(200),
    approvalReference: z.string().trim().min(1).max(240),
  }).strict(),
  provider: slug,
  sourceReference: identifier,
  batchKey: identifier,
  records: z.array(audienceMigrationRecordSchema)
    .min(1)
    .max(MAX_MIGRATION_RECORDS),
}).strict().superRefine((value, ctx) => {
  if (
    value.records.some((record) => record.provider !== value.provider)
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Record provider must match the batch provider",
    });
  }
  // rawReference names one immutable package record; two records claiming the
  // same reference would collapse distinct contacts under one fingerprint.
  const references = value.records.map((record) => record.rawReference);
  if (new Set(references).size !== references.length) {
    ctx.addIssue({
      code: "custom",
      path: ["records"],
      message: "Migration record rawReference values must be unique",
    });
  }
});

export type AudienceMigrationBatch = z.infer<typeof audienceMigrationBatchSchema>;
export type AudienceMigrationRecord = z.infer<typeof audienceMigrationRecordSchema>;

const migrationRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("preview"),
    batch: audienceMigrationBatchSchema,
  }).strict(),
  z.object({
    action: z.literal("apply"),
    previewId: identifier,
  }).strict(),
]);

export interface AudienceMigrationPreview {
  id: string;
  packageId: string;
  packageSha256: string;
  batchKey: string;
  provider: string;
  sourceReference: string;
  people: {
    existingUnique: number;
    unmatchedCreate: number;
    ambiguousExcluded: number;
    noEmailExcluded: number;
  };
  relationships: Array<{
    listCollection: string;
    listId: string;
    activate: number;
    unsubscribe: number;
    suppress: number;
  }>;
  deliverability: {
    delivered: number;
    dropped: number;
    bounced: number;
    suppressed: number;
    unknown: number;
  };
  warnings: string[];
  createdAt: string;
  expiresAt: string;
}

export interface AudienceMigrationJob {
  id: string;
  status: "preview" | "running" | "completed" | "failed";
  action: "preview" | "apply";
  packageId: string;
  packageSha256: string;
  provider: string;
  sourceReference: string;
  batchKey: string;
  approvedBy: string;
  approvalReference: string;
  preview: AudienceMigrationPreview | null;
  details: Record<string, unknown>;
  createdAt: string;
  expiresAt: string | null;
  completedAt: string | null;
}

interface PlannedRecord {
  record: AudienceMigrationRecord;
  personId: string | null;
  matchBasis: string;
}

interface MigrationPlan {
  preview: Omit<AudienceMigrationPreview, "id" | "createdAt" | "expiresAt">;
  records: PlannedRecord[];
}

export class AudienceMigrationConflictError extends Error {
  constructor() {
    super("Audience migration conflict");
    this.name = "AudienceMigrationConflictError";
  }
}

export class AudienceMigrationNotFoundError extends Error {
  constructor() {
    super("Audience migration not found");
    this.name = "AudienceMigrationNotFoundError";
  }
}

export class AudienceMigrationConfigurationError extends Error {
  constructor() {
    super("Audience migration configuration is unavailable");
    this.name = "AudienceMigrationConfigurationError";
  }
}

export function registerAudienceMigrationRoutes(
  app: MigrationApp,
  dependencies: AudienceMigrationDependencies,
): void {
  app.post("/v1/admin/audience-migrations", async (c) => {
    await requireMigrationTenant(c, dependencies);
    const parsed = migrationRequestSchema.safeParse(
      await parseMigrationBody(c.req.raw),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const job = parsed.data.action === "preview"
        ? await previewAudienceMigration(c, parsed.data.batch)
        : await applyAudienceMigration(c, parsed.data.previewId);
      return c.json(job, parsed.data.action === "preview" ? 200 : 202, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return migrationError(c, error);
    }
  });
  app.get("/v1/admin/audience-migrations/:id", async (c) => {
    await requireMigrationTenant(c, dependencies);
    try {
      return c.json(
        await readAudienceMigrationJob(c, c.req.param("id")),
        200,
        { "Cache-Control": "no-store" },
      );
    } catch (error) {
      return migrationError(c, error);
    }
  });
}

// Preview resolves every record against the live database with zero data
// writes and stores the immutable plan on the job row. Apply executes the
// stored plan; each record application is idempotent by evidence fingerprint,
// so a retry after a partial failure converges instead of duplicating.
async function previewAudienceMigration(
  c: MigrationContext,
  batch: AudienceMigrationBatch,
): Promise<AudienceMigrationJob> {
  const packageFingerprint = await migrationPackageFingerprint(batch);
  const existing = await findBatchJob(c, batch, packageFingerprint);
  if (existing) return readAudienceMigrationJob(c, existing);
  const plan = await planMigrationBatch(c, batch);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const expiresAt = new Date(
    Date.now() + PREVIEW_TTL_SECONDS * 1000,
  ).toISOString();
  const inserted = await c.env.APP_DB.prepare(
    `INSERT INTO audience_migration_job (
       id, issuer, tenantId, status, action, packageId, packageSha256,
       provider, sourceReference, batchKey, approvedBy, approvalReference,
       previewJson, detailsJson, createdBy, createdAt, expiresAt
     ) VALUES (?, ?, ?, 'preview', 'preview', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    batch.authority.packageId,
    batch.authority.packageSha256,
    batch.provider,
    batch.sourceReference,
    batch.batchKey,
    batch.authority.approvedBy,
    batch.authority.approvalReference,
    JSON.stringify({ ...plan.preview, id, createdAt: now, expiresAt }),
    JSON.stringify({
      packageFingerprint,
      records: plan.records,
    }),
    c.get("identity").sub,
    now,
    expiresAt,
  ).run();
  if (inserted.meta.changes !== 1) {
    throw new AudienceMigrationConflictError();
  }
  await auditMigrationOperation(c, "audience_migration_previewed", {
    jobId: id,
    packageId: batch.authority.packageId,
    packageSha256: batch.authority.packageSha256,
    packageFingerprint,
    batchKey: batch.batchKey,
    provider: batch.provider,
  });
  return readAudienceMigrationJob(c, id);
}

async function findBatchJob(
  c: MigrationContext,
  batch: AudienceMigrationBatch,
  packageFingerprint: string,
): Promise<string | null> {
  const row = await c.env.APP_DB.prepare(
    `SELECT id, detailsJson
     FROM audience_migration_job
     WHERE issuer = ? AND tenantId = ?
       AND batchKey = ? AND packageSha256 = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    batch.batchKey,
    batch.authority.packageSha256,
  ).first<{ id: string; detailsJson: string }>();
  if (!row) return null;
  const details = JSON.parse(row.detailsJson) as {
    packageFingerprint?: string;
  };
  // The stored job belongs to this exact package content or the caller is
  // reusing a batchKey for different evidence, which is a conflict.
  if (details.packageFingerprint !== packageFingerprint) {
    throw new AudienceMigrationConflictError();
  }
  return row.id;
}

async function migrationPackageFingerprint(
  batch: AudienceMigrationBatch,
): Promise<string> {
  return sha256Base64Url(JSON.stringify([
    batch.authority,
    batch.provider,
    batch.sourceReference,
    batch.batchKey,
    batch.records,
  ]));
}

async function planMigrationBatch(
  c: MigrationContext,
  batch: AudienceMigrationBatch,
): Promise<MigrationPlan> {
  const plan = new MigrationPlanBuilder();
  for (const record of batch.records) {
    await planMigrationRecord(c, plan, record, batch.provider);
  }
  return plan.build(batch);
}

class MigrationPlanBuilder {
  records: PlannedRecord[] = [];
  existingPeople = new Set<string>();
  unmatchedCreate = 0;
  ambiguousExcluded = 0;
  noEmailExcluded = 0;
  relationshipCounts = new Map<string, {
    listCollection: string;
    listId: string;
    activate: number;
    unsubscribe: number;
    suppress: number;
  }>();
  deliverabilityCounts = {
    delivered: 0,
    dropped: 0,
    bounced: 0,
    suppressed: 0,
    unknown: 0,
  };
  warnings: string[] = [];

  build(batch: AudienceMigrationBatch): MigrationPlan {
    return {
      preview: {
        packageId: batch.authority.packageId,
        packageSha256: batch.authority.packageSha256,
        batchKey: batch.batchKey,
        provider: batch.provider,
        sourceReference: batch.sourceReference,
        people: {
          existingUnique: this.existingPeople.size,
          unmatchedCreate: this.unmatchedCreate,
          ambiguousExcluded: this.ambiguousExcluded,
          noEmailExcluded: this.noEmailExcluded,
        },
        relationships: [...this.relationshipCounts.values()],
        deliverability: this.deliverabilityCounts,
        warnings: this.warnings,
      },
      records: this.records,
    };
  }
}

async function planMigrationRecord(
  c: MigrationContext,
  plan: MigrationPlanBuilder,
  record: AudienceMigrationRecord,
  provider: string,
): Promise<void> {
  if (!record.email) {
    plan.noEmailExcluded += 1;
    plan.warnings.push(`record ${record.rawReference} excluded: no email`);
    return;
  }
  const resolution = await resolveMigrationIdentity(c, record, provider);
  if (resolution.excluded) {
    plan.ambiguousExcluded += 1;
    plan.warnings.push(
      `record ${record.rawReference} excluded: ${resolution.excluded}`,
    );
    return;
  }
  if (resolution.personId) {
    plan.existingPeople.add(resolution.personId);
  } else {
    plan.unmatchedCreate += 1;
    plan.warnings.push(
      `record ${record.rawReference} will create an unmatched person`,
    );
  }
  plan.records.push({
    record,
    personId: resolution.personId,
    matchBasis: resolution.matchBasis,
  });
  countPlannedRelationships(plan, record);
  plan.deliverabilityCounts[record.deliverability.status] += 1;
}

function countPlannedRelationships(
  plan: MigrationPlanBuilder,
  record: AudienceMigrationRecord,
): void {
  for (const relationship of record.relationships) {
    const key = `${relationship.listCollection}:${relationship.listId}`;
    const counts = plan.relationshipCounts.get(key) ?? {
      listCollection: relationship.listCollection,
      listId: relationship.listId,
      activate: 0,
      unsubscribe: 0,
      suppress: 0,
    };
    if (relationship.status === "active") counts.activate += 1;
    else if (relationship.status === "unsubscribed") counts.unsubscribe += 1;
    else counts.suppress += 1;
    plan.relationshipCounts.set(key, counts);
  }
}

// Identity resolution order: prepared personId with reviewed support, exact
// trusted identifier hints, existing provider object identifier, then
// unmatched create. Delivery evidence never resolves identity and people are
// never merged from email alone.
async function resolveMigrationIdentity(
  c: MigrationContext,
  record: AudienceMigrationRecord,
  provider: string,
): Promise<{
  personId: string | null;
  matchBasis: string;
  excluded: string | null;
}> {
  if (record.personId) {
    return resolvePreparedPerson(c, record);
  }
  const hintResolution = await resolveHintOwner(c, record);
  if (hintResolution) return hintResolution;
  const providerResolution = await resolveProviderOwner(c, record, provider);
  if (providerResolution) return providerResolution;
  return resolveUnmatchedRecord(c, record);
}

async function resolvePreparedPerson(
  c: MigrationContext,
  record: AudienceMigrationRecord,
): Promise<{
  personId: string | null;
  matchBasis: string;
  excluded: string | null;
}> {
  const basis = "prepared_person_mapping";
  const personId = await readActiveMigrationPerson(c, record.personId!);
  if (!personId) return excluded(basis, "prepared person is not active");
  for (const hint of record.identityHints) {
    const owner = await findIdentifierOwner(
      c,
      hint.namespace,
      hint.externalId,
    );
    if (owner && owner !== personId) {
      return excluded(basis, "identity hint owned by another person");
    }
  }
  if (await verifiedEmailOwnedByAnother(c, record.email!, personId)) {
    return excluded(basis, "verified email owned by another person");
  }
  return { personId, matchBasis: basis, excluded: null };
}

async function resolveHintOwner(
  c: MigrationContext,
  record: AudienceMigrationRecord,
): Promise<{
  personId: string | null;
  matchBasis: string;
  excluded: string | null;
} | null> {
  if (record.identityHints.length === 0) return null;
  const basis = "trusted_identifier";
  const owners = [...new Set((await Promise.all(
    record.identityHints.map((hint) =>
      findIdentifierOwner(c, hint.namespace, hint.externalId)
    ),
  )).filter((owner): owner is string => owner !== null))];
  if (owners.length > 1) {
    return excluded(basis, "identity hints resolve to multiple people");
  }
  if (owners.length === 0) return null;
  const personId = await readActiveMigrationPerson(c, owners[0]!);
  if (!personId) return excluded(basis, "hint owner is not active");
  if (await verifiedEmailOwnedByAnother(c, record.email!, personId)) {
    return excluded(basis, "verified email owned by another person");
  }
  return { personId, matchBasis: basis, excluded: null };
}

async function resolveProviderOwner(
  c: MigrationContext,
  record: AudienceMigrationRecord,
  provider: string,
): Promise<{
  personId: string | null;
  matchBasis: string;
  excluded: string | null;
} | null> {
  if (!record.externalObjectId) return null;
  const basis = "provider_identifier";
  const owner = await findIdentifierOwner(
    c,
    providerObjectNamespace(provider),
    providerObjectExternalId(c, record.externalObjectId),
  );
  if (!owner) return null;
  const personId = await readActiveMigrationPerson(c, owner);
  if (!personId) return excluded(basis, "provider owner is not active");
  if (await verifiedEmailOwnedByAnother(c, record.email!, personId)) {
    return excluded(basis, "verified email owned by another person");
  }
  return { personId, matchBasis: basis, excluded: null };
}

async function resolveUnmatchedRecord(
  c: MigrationContext,
  record: AudienceMigrationRecord,
): Promise<{
  personId: string | null;
  matchBasis: string;
  excluded: string | null;
}> {
  const basis = "unmatched_create";
  const owners = await readActiveEmailOwners(c, record.email!);
  if (owners.length > 1) {
    return excluded(basis, "email owned by multiple people");
  }
  if (owners.length === 1) {
    // An existing unverified email owner is evidence, not an identity match.
    // The package must either map that person explicitly or hold the record
    // out; email alone never merges.
    return excluded(basis, "existing email owner requires explicit mapping");
  }
  if (!record.unmatchedCreate) {
    return excluded(basis, "unmatched record is not marked unmatchedCreate");
  }
  return { personId: null, matchBasis: basis, excluded: null };
}

function excluded(
  matchBasis: string,
  reason: string,
): {
  personId: string | null;
  matchBasis: string;
  excluded: string;
} {
  return { personId: null, matchBasis, excluded: reason };
}

async function readActiveEmailOwners(
  c: MigrationContext,
  email: string,
): Promise<string[]> {
  const rows = await c.env.APP_DB.prepare(
    `SELECT DISTINCT e.personId
     FROM person_email e
     JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     WHERE e.issuer = ? AND p.tenantId = ? AND p.status = 'active'
       AND e.emailDigest = ? AND e.status != 'merged'
     LIMIT 2`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    await personEmailDigest(email),
  ).all<{ personId: string }>();
  return rows.results.map((row) => row.personId);
}

async function readActiveMigrationPerson(
  c: MigrationContext,
  personId: string,
): Promise<string | null> {
  try {
    const person = await readCanonicalPerson(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      personId,
      requiredTenantId(c.env),
    );
    return person.status === "active" ? person.id : null;
  } catch {
    return null;
  }
}

async function verifiedEmailOwnedByAnother(
  c: MigrationContext,
  email: string,
  personId: string | null,
): Promise<boolean> {
  const rows = await c.env.APP_DB.prepare(
    `SELECT personId
     FROM person_email
     WHERE issuer = ? AND emailDigest = ? AND status = 'verified'
     LIMIT 2`,
  ).bind(c.env.IDP_ISSUER, await personEmailDigest(email))
    .all<{ personId: string }>();
  return rows.results.some((owner) => owner.personId !== personId);
}

async function findIdentifierOwner(
  c: MigrationContext,
  namespace: string,
  externalId: string,
): Promise<string | null> {
  const row = await c.env.APP_DB.prepare(
    `SELECT i.personId
     FROM person_identifier i
     JOIN person p ON p.issuer = i.issuer AND p.id = i.personId
     WHERE i.issuer = ? AND i.namespace = ? AND i.externalId = ?
       AND i.status = 'active' AND p.status = 'active'`,
  ).bind(c.env.IDP_ISSUER, namespace, externalId)
    .first<{ personId: string }>();
  return row?.personId ?? null;
}

async function applyAudienceMigration(
  c: MigrationContext,
  previewId: string,
): Promise<AudienceMigrationJob> {
  const job = await readAudienceMigrationJob(c, previewId);
  if (job.status === "completed" && job.action === "apply") return job;
  if (isStalePreview(job)) throw new AudienceMigrationConflictError();
  await claimPreviewJob(c, previewId);
  const result = await applyPreviewRecords(c, job);
  await finishMigrationJob(c, previewId, job.id, result);
  await auditMigrationOperation(c, "audience_migration_apply_finished", {
    jobId: job.id,
    previewId,
    packageId: job.packageId,
    packageSha256: job.packageSha256,
    batchKey: job.batchKey,
    appliedCount: result.appliedCount,
    failedCount: result.failedRecords.length,
  });
  return readAudienceMigrationJob(c, previewId);
}

function isStalePreview(job: AudienceMigrationJob): boolean {
  return !job.expiresAt || Date.parse(job.expiresAt) <= Date.now();
}

async function claimPreviewJob(
  c: MigrationContext,
  previewId: string,
): Promise<void> {
  const claimed = await c.env.APP_DB.prepare(
    `UPDATE audience_migration_job
     SET status = 'running', action = 'apply'
     WHERE issuer = ? AND tenantId = ? AND id = ?
       AND status IN ('preview', 'failed')
       AND expiresAt > ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    previewId,
    new Date().toISOString(),
  ).run();
  if (claimed.meta.changes !== 1) {
    throw new AudienceMigrationConflictError();
  }
}

async function readPreviewPlan(
  c: MigrationContext,
  previewId: string,
): Promise<PlannedRecord[]> {
  const row = await c.env.APP_DB.prepare(
    `SELECT detailsJson
     FROM audience_migration_job
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(c.env.IDP_ISSUER, requiredTenantId(c.env), previewId)
    .first<{ detailsJson: string }>();
  if (!row) throw new AudienceMigrationNotFoundError();
  const details = JSON.parse(row.detailsJson) as {
    records?: PlannedRecord[];
  };
  // A preview row without stored records was never produced by preview and
  // cannot be applied; an empty plan is valid and applies nothing.
  if (!Array.isArray(details.records)) {
    throw new AudienceMigrationConflictError();
  }
  return details.records;
}

async function applyPreviewRecords(
  c: MigrationContext,
  job: AudienceMigrationJob,
): Promise<{
  appliedCount: number;
  failedRecords: string[];
  relationshipChanges: number;
  deliverabilityUpserts: number;
}> {
  const plan = await readPreviewPlan(c, job.id);
  const applied: string[] = [];
  const failedRecords: string[] = [];
  let relationshipChanges = 0;
  let deliverabilityUpserts = 0;
  for (const planned of plan) {
    try {
      const changes = await applyPlannedRecord(c, job, planned);
      relationshipChanges += changes.relationshipChanges;
      deliverabilityUpserts += changes.deliverabilityUpserts;
      applied.push(planned.record.rawReference);
    } catch {
      failedRecords.push(planned.record.rawReference);
    }
  }
  return {
    appliedCount: applied.length,
    failedRecords,
    relationshipChanges,
    deliverabilityUpserts,
  };
}

async function applyPlannedRecord(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
): Promise<{ relationshipChanges: number; deliverabilityUpserts: number }> {
  // The preview→apply window can change identity ownership. Resolve the
  // target person read-only, re-run the exact preview exclusions against it,
  // and reject before any write — including person creation — so a failed
  // record writes nothing and leaves no orphan person.
  const prior = await findAppliedPerson(c, job, planned);
  if (prior) {
    await assertApplyIdentityStillValid(c, planned, prior);
    return applyPlannedForPerson(c, job, planned, prior);
  }
  await assertApplyIdentityStillValid(c, planned, null);
  const personId = await createUnmatchedMigrationPerson(c, job, planned);
  return applyPlannedForPerson(c, job, planned, personId);
}

async function applyPlannedForPerson(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
): Promise<{ relationshipChanges: number; deliverabilityUpserts: number }> {
  const email = await ensureAppliedEmail(c, job, planned, personId);
  return applyPlannedChanges(c, job, planned, personId, email);
}

// Read-only resolution of the person this record already created or is
// prepared to update: a fully applied record's evidence row, a crash-orphaned
// partial person, or the reviewed prepared mapping.
async function findAppliedPerson(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
): Promise<string | null> {
  if (planned.personId) {
    const personId = await readActiveMigrationPerson(c, planned.personId);
    if (personId !== planned.personId) {
      throw new AudienceMigrationConflictError();
    }
    return planned.personId;
  }
  return await findPriorAppliedPerson(c, job, planned) ??
    await findPartiallyAppliedPerson(c, job, planned);
}

// Creating a person for an unmatched record is an explicit package decision
// stamped into the person attributes; the partial-retry anchor matches on it.
async function createUnmatchedMigrationPerson(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
): Promise<string> {
  const person = await createPerson(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      displayName: planned.record.displayName ?? null,
      source: `${job.provider}_audience_migration`,
      attributes: {
        unmatchedCreate: true,
        packageId: job.packageId,
        packageSha256: job.packageSha256,
        batchKey: job.batchKey,
        rawReference: planned.record.rawReference,
      },
    },
  );
  return person.id;
}

// A crash mid-record can leave the created person without its evidence row.
// The person attributes written at creation carry this exact package record's
// identifiers, so a retry re-adopts that person instead of colliding with it.
// The match must be exactly as discriminating as the evidence fingerprint's
// (packageId, packageSha256, batchKey, rawReference) tuple so a reused
// rawReference in another batch can never adopt this batch's person.
async function findPartiallyAppliedPerson(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
): Promise<string | null> {
  const row = await c.env.APP_DB.prepare(
    `SELECT id
     FROM person
     WHERE issuer = ? AND tenantId = ? AND status = 'active'
       AND json_extract(attributesJson, '$.unmatchedCreate') = 1
       AND json_extract(attributesJson, '$.packageId') = ?
       AND json_extract(attributesJson, '$.packageSha256') = ?
       AND json_extract(attributesJson, '$.batchKey') = ?
       AND json_extract(attributesJson, '$.rawReference') = ?
     LIMIT 1`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    job.packageId,
    job.packageSha256,
    job.batchKey,
    planned.record.rawReference,
  ).first<{ id: string }>();
  return row?.id ?? null;
}

// Retry idempotency anchor: an evidence row written by a previous application
// of the same package record already names the person it created or updated.
async function findPriorAppliedPerson(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
): Promise<string | null> {
  const row = await c.env.APP_DB.prepare(
    `SELECT personId
     FROM person_evidence
     WHERE issuer = ? AND tenantId = ? AND fingerprint = ?
       AND personId IS NOT NULL
     LIMIT 1`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    await recordEvidenceFingerprint(job, planned),
  ).first<{ personId: string }>();
  return row?.personId ?? null;
}

async function ensureAppliedEmail(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
): Promise<PersonEmailRecord> {
  const existing = await c.env.APP_DB.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId = ? AND emailDigest = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    personId,
    await personEmailDigest(planned.record.email!),
  ).first<PersonEmailRecord>();
  if (existing) return existing;
  return createPersonEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    personId,
    planned.record.email!,
    "unverified",
    `${job.provider}_audience_migration`,
  );
}

async function applyPlannedChanges(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
  email: PersonEmailRecord,
): Promise<{ relationshipChanges: number; deliverabilityUpserts: number }> {
  await attachProviderIdentifier(c, job, planned, personId);
  const relationshipChanges = await applyPlannedRelationships(
    c,
    job,
    planned,
    personId,
  );
  await upsertDeliverability(c, job, planned, email);
  await insertRecordEvidence(c, job, planned, personId, email);
  return { relationshipChanges, deliverabilityUpserts: 1 };
}

// Re-validates the spec's "reject from apply" identity rules that can change
// between preview and apply: a verified email owned by another person, and an
// email that a different person now owns for unmatched records. With a null
// personId the check runs before person creation so a rejected record writes
// nothing at all.
async function assertApplyIdentityStillValid(
  c: MigrationContext,
  planned: PlannedRecord,
  personId: string | null,
): Promise<void> {
  if (!planned.record.email) return;
  if (await verifiedEmailOwnedByAnother(
    c,
    planned.record.email,
    personId,
  )) {
    throw new AudienceMigrationConflictError();
  }
  if (planned.matchBasis === "unmatched_create") {
    const owners = await readActiveEmailOwners(c, planned.record.email);
    const foreignOwners = owners.filter((owner) => owner !== personId);
    if (foreignOwners.length > 0) {
      throw new AudienceMigrationConflictError();
    }
  }
  for (const hint of planned.record.identityHints) {
    const owner = await findIdentifierOwner(
      c,
      hint.namespace,
      hint.externalId,
    );
    if (owner && owner !== personId) {
      throw new AudienceMigrationConflictError();
    }
  }
}

async function attachProviderIdentifier(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
): Promise<void> {
  if (!planned.record.externalObjectId) return;
  const identifier = await addPersonIdentifier(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    personId,
    {
      namespace: providerObjectNamespace(job.provider),
      externalId: providerObjectExternalId(
        c,
        planned.record.externalObjectId,
      ),
      source: `${job.provider}_audience_migration`,
      verified: false,
    },
  );
  // A provider identifier that stayed with another person must not silently
  // attach this record's evidence to that person.
  if (identifier.personId !== personId) {
    throw new AudienceMigrationConflictError();
  }
}

async function applyPlannedRelationships(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
): Promise<number> {
  let changes = 0;
  for (const relationship of planned.record.relationships) {
    const applied = await applyPlannedRelationship(
      c,
      job,
      planned,
      personId,
      relationship,
    );
    changes += applied ? 1 : 0;
  }
  return changes;
}

async function applyPlannedRelationship(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
  relationship: AudienceMigrationRecord["relationships"][number],
): Promise<boolean> {
  const list = await requireMigrationList(
    c,
    relationship.listCollection,
    relationship.listId,
  );
  const existing = await readMigrationRelationship(c, personId, list);
  const target = migrationRelationshipTarget(
    planned.record,
    relationship,
    existing,
  );
  if (!target || (existing && existing.status === target)) return false;
  await createOrUpdateRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      personId,
      relationType: list.relationType,
      entityCollection: list.collection,
      entityId: list.id,
      status: target,
      attributes: {
        packageId: job.packageId,
        packageSha256: job.packageSha256,
        source: relationship.source,
        observedAt: relationship.observedAt,
        rawReference: planned.record.rawReference,
        suppressionAuthoritative: target === "suppressed",
      },
      source: "audience_migration",
    },
  );
  await auditMigrationOperation(
    c,
    "authoritative_audience_migration_applied",
    {
      packageId: job.packageId,
      packageSha256: job.packageSha256,
      batchKey: job.batchKey,
      rawReference: planned.record.rawReference,
      listCollection: list.collection,
      listId: list.id,
      fromStatus: existing?.status ?? null,
      toStatus: target,
    },
  );
  return true;
}

// Relationship authority rules: current global or delivery suppression wins;
// current explicit list unsubscribe writes unsubscribed; positive
// authoritative consent activates; a later existing active, withdrawn, or
// suppressed state wins over older historical evidence.
function migrationRelationshipTarget(
  record: AudienceMigrationRecord,
  relationship: AudienceMigrationRecord["relationships"][number],
  existing: PersonRelationshipRecord | null,
): "active" | "unsubscribed" | "suppressed" | null {
  const suppressed = record.globalUnsubscribed ||
    record.deliverability.status === "suppressed";
  const target = suppressed
    ? "suppressed"
    : relationship.status;
  if (!existing) return target;
  if (existing.status === target) return null;
  if (
    existing.status === "active" ||
    existing.status === "unsubscribed" ||
    existing.status === "suppressed"
  ) {
    return Date.parse(relationship.observedAt) >= Date.parse(existing.updatedAt)
      ? target
      : null;
  }
  return target;
}

async function readMigrationRelationship(
  c: MigrationContext,
  personId: string,
  list: { collection: string; id: string; relationType: string },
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

async function requireMigrationList(
  c: MigrationContext,
  collection: string,
  id: string,
): Promise<{ collection: string; id: string; relationType: string }> {
  const row = await c.env.APP_DB.prepare(
    `SELECT collection, id, dataJson
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
       AND status = 'published'`,
  ).bind(c.env.IDP_ISSUER, requiredTenantId(c.env), collection, id)
    .first<{ collection: string; id: string; dataJson: string }>();
  if (!row) throw new AudienceMigrationNotFoundError();
  const data = JSON.parse(row.dataJson) as Record<string, unknown>;
  const communication = data.communication &&
    typeof data.communication === "object"
    ? data.communication as Record<string, unknown>
    : {};
  const relationType = typeof communication.relationType === "string"
    ? communication.relationType
    : null;
  if (!relationType) throw new AudienceMigrationConfigurationError();
  return { collection: row.collection, id: row.id, relationType };
}

// A later bounce/drop/suppression changes the status; an older observation
// never regresses a newer one. Re-applying the same observation converges.
async function upsertDeliverability(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  email: PersonEmailRecord,
): Promise<void> {
  const outcome = planned.record.deliverability;
  const newer = "excluded.lastOutcomeAt >= person_email_deliverability.lastOutcomeAt";
  await c.env.APP_DB.prepare(
    `INSERT INTO person_email_deliverability (
       id, issuer, tenantId, personEmailId, channel, status, source,
       lastDeliveredAt, lastOutcomeAt, observedAt, externalObjectId,
       sourceReference
     ) VALUES (?, ?, ?, ?, 'communication', ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(issuer, personEmailId, channel) DO UPDATE SET
       status = CASE WHEN ${newer} THEN excluded.status
         ELSE person_email_deliverability.status END,
       source = CASE WHEN ${newer} THEN excluded.source
         ELSE person_email_deliverability.source END,
       lastDeliveredAt = CASE WHEN ${newer} THEN excluded.lastDeliveredAt
         ELSE person_email_deliverability.lastDeliveredAt END,
       lastOutcomeAt = CASE WHEN ${newer} THEN excluded.lastOutcomeAt
         ELSE person_email_deliverability.lastOutcomeAt END,
       observedAt = CASE WHEN ${newer} THEN excluded.observedAt
         ELSE person_email_deliverability.observedAt END,
       externalObjectId = CASE WHEN ${newer} THEN excluded.externalObjectId
         ELSE person_email_deliverability.externalObjectId END,
       sourceReference = CASE WHEN ${newer} THEN excluded.sourceReference
         ELSE person_email_deliverability.sourceReference END`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    email.id,
    outcome.status,
    job.provider,
    outcome.lastDeliveredAt ?? null,
    outcome.observedAt,
    outcome.observedAt,
    planned.record.externalObjectId ?? null,
    job.sourceReference,
  ).run();
}

// The approved package record is immutable source evidence. New records are
// written as approved only; there is no live operator review queue.
async function insertRecordEvidence(
  c: MigrationContext,
  job: AudienceMigrationJob,
  planned: PlannedRecord,
  personId: string,
  email: PersonEmailRecord,
): Promise<void> {
  await c.env.APP_DB.prepare(
    `INSERT INTO person_evidence (
       id, issuer, tenantId, personId, personEmailId, provider,
       externalObjectId, evidenceKind, observedValueJson, observedAt,
       importedBy, importJobId, rawReference, fingerprint, confidence,
       reviewStatus, matchBasis, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'audience_migration_record', ?, ?, ?, NULL,
       ?, ?, 100, 'approved', ?, ?)
     ON CONFLICT(issuer, tenantId, fingerprint) DO NOTHING`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    personId,
    email.id,
    job.provider,
    planned.record.externalObjectId ?? null,
    JSON.stringify(planned.record),
    planned.record.observedAt,
    c.get("identity").sub,
    planned.record.rawReference,
    await recordEvidenceFingerprint(job, planned),
    planned.matchBasis,
    new Date().toISOString(),
  ).run();
}

async function recordEvidenceFingerprint(
  job: AudienceMigrationJob,
  planned: PlannedRecord,
): Promise<string> {
  // The fingerprint names exactly one package record's content: identity
  // fields are bound in so a colliding rawReference can never adopt another
  // record's person, and re-applying the same record converges.
  return sha256Base64Url([
    "audience_migration",
    job.packageId,
    job.packageSha256,
    job.batchKey,
    planned.record.rawReference,
    await personEmailDigest(planned.record.email ?? ""),
    planned.record.personId ?? "",
    planned.record.externalObjectId ?? "",
    JSON.stringify(planned.record.identityHints),
  ].join(":"));
}

async function finishMigrationJob(
  c: MigrationContext,
  jobId: string,
  previewJobId: string,
  result: {
    appliedCount: number;
    failedRecords: string[];
    relationshipChanges: number;
    deliverabilityUpserts: number;
  },
): Promise<void> {
  void previewJobId;
  await c.env.APP_DB.prepare(
    `UPDATE audience_migration_job
     SET status = ?, detailsJson = json_set(detailsJson,
       '$.appliedCount', ?, '$.failedCount', ?, '$.failedRecords', json(?),
       '$.relationshipChanges', ?, '$.deliverabilityUpserts', ?),
       completedAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    result.failedRecords.length > 0 ? "failed" : "completed",
    result.appliedCount,
    result.failedRecords.length,
    JSON.stringify(result.failedRecords),
    result.relationshipChanges,
    result.deliverabilityUpserts,
    new Date().toISOString(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).run();
}

export async function readAudienceMigrationJob(
  c: MigrationContext,
  jobId: string,
): Promise<AudienceMigrationJob> {
  const row = await c.env.APP_DB.prepare(
    `SELECT id, status, action, packageId, packageSha256, provider,
       sourceReference, batchKey, approvedBy, approvalReference, previewJson,
       detailsJson, createdAt, expiresAt, completedAt
     FROM audience_migration_job
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(c.env.IDP_ISSUER, requiredTenantId(c.env), jobId)
    .first<Omit<AudienceMigrationJob, "preview" | "details"> & {
      previewJson: string;
      detailsJson: string;
    }>();
  if (!row) throw new AudienceMigrationNotFoundError();
  const { previewJson, detailsJson, ...job } = row;
  return {
    ...job,
    preview: previewJson ? JSON.parse(previewJson) : null,
    details: JSON.parse(detailsJson) as Record<string, unknown>,
  };
}

function providerObjectNamespace(provider: string): string {
  return provider === "hubspot" ? "hubspot_contact" : `${provider}_object`;
}

function providerObjectExternalId(
  c: MigrationContext,
  externalObjectId: string,
): string {
  return `${requiredTenantId(c.env)}:${externalObjectId}`;
}

async function requireMigrationTenant(
  c: MigrationContext,
  dependencies: AudienceMigrationDependencies,
): Promise<void> {
  if (!dependencies.requireTenantAdmin) {
    throw new AudienceMigrationConfigurationError();
  }
  await dependencies.requireTenantAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function auditMigrationOperation(
  c: MigrationContext,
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

async function parseMigrationBody(request: Request): Promise<unknown | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]
      ?.trim().toLowerCase() !== "application/json"
  ) return null;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_MIGRATION_BODY);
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
  if (!tenantId) throw new AudienceMigrationConfigurationError();
  return tenantId;
}

function migrationError(
  c: MigrationContext,
  error: unknown,
): Response {
  if (error instanceof AudienceMigrationNotFoundError) {
    return c.json({ error: "audience_migration_not_found" }, 404, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof AudienceMigrationConflictError) {
    return c.json({ error: "audience_migration_conflict" }, 409, {
      "Cache-Control": "no-store",
    });
  }
  if (error instanceof AudienceMigrationConfigurationError) {
    return c.json({ error: "service_unavailable" }, 503, {
      "Cache-Control": "no-store",
    });
  }
  throw error;
}

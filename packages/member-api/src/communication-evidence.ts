import type { Context } from "hono";
import { z } from "zod";
import {
  addPersonIdentifier,
  createOrUpdateRelationship,
  createPerson,
  createPersonEmail,
  personEmailDigest,
  type PersonEmailRecord,
  type PersonRelationshipRecord,
} from "./people.js";
import type { AppBindings, Variables } from "./worker.js";
import { sha256Base64Url } from "./internal-identity.js";

type EvidenceContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

const slug = z.string().trim().min(1).max(64).regex(
  /^[a-z][a-z0-9_.-]*$/u,
);
const identifier = z.string().trim().min(1).max(240);
const isoDateTime = z.iso.datetime();
const listReferenceSchema = z.object({
  listCollection: slug,
  listId: identifier,
}).strict();
const listEvidenceSchema = z.object({
  targetList: listReferenceSchema,
  status: z.enum([
    "subscribed",
    "unsubscribed",
    "not_specified",
    "candidate",
    "delivered",
    "unknown",
  ]),
  observedAt: isoDateTime,
  history: z.array(z.object({
    status: identifier,
    observedAt: isoDateTime,
  }).strict()).max(200).default([]),
  segmentMemberships: z.array(identifier).max(500).default([]),
  recipientHistory: z.array(identifier).max(500).default([]),
}).strict();
const evidenceRecordSchema = z.object({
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
  listEvidence: z.array(listEvidenceSchema).min(1).max(10),
  globalUnsubscribed: z.boolean().default(false),
  hardBounced: z.boolean().default(false),
  quarantined: z.boolean().default(false),
  spamReported: z.boolean().default(false),
  deletedAt: isoDateTime.nullable().optional(),
  rawReference: identifier.optional(),
}).strict().superRefine((value, ctx) => {
  if (
    new Set(value.listEvidence.map((evidence) =>
      `${evidence.targetList.listCollection}:${evidence.targetList.listId}`
    )).size !== value.listEvidence.length
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Communication list evidence must be unique",
    });
  }
  // A prepared person ID is a reviewed mapping. The spec accepts it when the
  // relation to the source is supported by identity hints, or when the
  // operation is explicitly recorded as a tenant-admin reviewed mapping.
  // Without a supporting hint, that explicit record is the reviewed reason,
  // so one is required: an ID alone must not attach a provider's evidence to
  // an arbitrary person. The reason is written to the audit entry.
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
});

export const communicationEvidenceImportSchema = z.object({
  provider: slug,
  sourceReference: identifier,
  batchKey: identifier,
  records: z.array(evidenceRecordSchema).min(1).max(200),
}).strict().refine(
  (value) => value.records.every((record) => record.provider === value.provider),
  "Record provider must match the import provider",
);

export type CommunicationEvidenceImport =
  z.infer<typeof communicationEvidenceImportSchema>;

interface EvidenceMatch {
  personId: string | null;
  email: PersonEmailRecord | null;
  basis: string;
  confidence: number;
  reviewRequired: boolean;
  candidate: boolean;
}

interface ListState {
  relationship: PersonRelationshipRecord | null;
  latestUnsubscribeAt: string | null;
  suppressed: boolean;
}

export interface CommunicationEvidenceJob {
  id: string;
  provider: string;
  status: "running" | "completed" | "failed";
  batchKey: string | null;
  sourceReference: string | null;
  importedCount: number;
  duplicateCount: number;
  candidateCount: number;
  suppressedCount: number;
  excludedCount: number;
  reviewCount: number;
  failureCount: number;
  details: Record<string, unknown>;
  createdAt: string;
  completedAt: string | null;
}

export async function importCommunicationEvidence(
  c: EvidenceContext,
  input: CommunicationEvidenceImport,
): Promise<CommunicationEvidenceJob> {
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  await c.env.APP_DB.prepare(
    `INSERT INTO person_import_job (
       id, issuer, tenantId, provider, status, batchKey, sourceReference,
       detailsJson, createdBy, createdAt
     ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
  ).bind(
    jobId,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    input.provider,
    input.batchKey,
    input.sourceReference,
    JSON.stringify({
      batchKey: input.batchKey,
      sourceReference: input.sourceReference,
    }),
    c.get("identity").sub,
    now,
  ).run();
  const counts = {
    imported: 0,
    duplicate: 0,
    candidate: 0,
    suppressed: 0,
    excluded: 0,
    review: 0,
    failure: 0,
  };
  const failureClasses = new Map<string, number>();
  for (const [index, record] of input.records.entries()) {
    try {
      const result = await importCommunicationEvidenceRecord(
        c,
        input,
        jobId,
        record,
        index,
      );
      counts.imported += result.imported;
      counts.duplicate += result.duplicate;
      counts.candidate += Number(result.candidate);
      counts.suppressed += Number(result.suppressed);
      counts.excluded += Number(result.excluded);
      counts.review += Number(result.review);
    } catch (error) {
      counts.failure += 1;
      const failureClass = failureClassName(error);
      failureClasses.set(
        failureClass,
        (failureClasses.get(failureClass) ?? 0) + 1,
      );
    }
  }
  await c.env.APP_DB.prepare(
    `UPDATE person_import_job
     SET status = ?, importedCount = ?, duplicateCount = ?,
         candidateCount = ?, suppressedCount = ?, reviewCount = ?,
         excludedCount = ?, failureCount = ?,
         detailsJson = json_set(
           detailsJson, '$.failureClasses', json(?)
         ),
         completedAt = ?
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    counts.failure > 0 ? "failed" : "completed",
    counts.imported,
    counts.duplicate,
    counts.candidate,
    counts.suppressed,
    counts.review,
    counts.excluded,
    counts.failure,
    JSON.stringify(Object.fromEntries(failureClasses)),
    new Date().toISOString(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).run();
  await auditEvidenceOperation(c, "communication_evidence_imported", {
    jobId,
    provider: input.provider,
    batchKey: input.batchKey,
    importedCount: counts.imported,
    duplicateCount: counts.duplicate,
    candidateCount: counts.candidate,
    suppressedCount: counts.suppressed,
    excludedCount: counts.excluded,
    reviewCount: counts.review,
    failureCount: counts.failure,
  });
  return readCommunicationEvidenceJob(c, jobId);
}

export async function readCommunicationEvidenceJob(
  c: EvidenceContext,
  jobId: string,
): Promise<CommunicationEvidenceJob> {
  const row = await c.env.APP_DB.prepare(
    `SELECT id, provider, status, batchKey, sourceReference, importedCount,
       duplicateCount, candidateCount, suppressedCount, excludedCount, reviewCount,
       failureCount, detailsJson, createdAt, completedAt
     FROM person_import_job
     WHERE issuer = ? AND tenantId = ? AND id = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    jobId,
  ).first<Omit<CommunicationEvidenceJob, "details"> & {
    detailsJson: string;
  }>();
  if (!row) throw new CommunicationEvidenceNotFoundError();
  const { detailsJson, ...job } = row;
  return {
    ...job,
    details: JSON.parse(detailsJson) as Record<string, unknown>,
  };
}

async function importCommunicationEvidenceRecord(
  c: EvidenceContext,
  input: CommunicationEvidenceImport,
  jobId: string,
  record: z.infer<typeof evidenceRecordSchema>,
  recordIndex: number,
): Promise<{
  imported: number;
  duplicate: number;
  candidate: boolean;
  suppressed: boolean;
  review: boolean;
  excluded: boolean;
}> {
  const lists = record.listEvidence.map((evidence) =>
    evidence.targetList
  );
  const publishedLists = await Promise.all(lists.map((list) =>
    requireCommunicationList(
      c,
      list.listCollection,
      list.listId,
    )
  ));
  const facts = normalizeCommunicationEvidenceFacts(record);
  const match = await findExistingEvidenceMatch(
    c,
    input,
    record,
    recordIndex,
    facts[0]!,
  ) ?? await resolveCommunicationEvidencePerson(
    c,
    input.provider,
    input.sourceReference,
    record,
  );
  await auditReviewedEvidenceMapping(c, jobId, record, match);
  const listStates = new Map<string, ListState>();
  const strongSuppression = record.globalUnsubscribed ||
    record.hardBounced ||
    record.quarantined ||
    record.spamReported;
  for (const [index, evidence] of record.listEvidence.entries()) {
    const list = publishedLists[index]!;
    const state = match.personId && match.email
      ? await applyCommunicationEvidenceState(
          c,
          match,
          list,
          evidence,
          strongSuppression,
        )
      : {
          relationship: null,
          latestUnsubscribeAt: null,
          suppressed: false,
        };
    listStates.set(listKey(evidence.targetList), state);
  }
  await applyEvidenceEmailSuppression(
    c,
    match,
    record,
    strongSuppression,
  );
  let imported = 0;
  let duplicate = 0;
  for (const fact of facts) {
    const state = fact.list
      ? listStates.get(listKey(fact.list))
      : undefined;
    const inserted = await insertCommunicationEvidence(
      c,
      {
        input,
        jobId,
        record,
        recordIndex,
        match,
        fact,
        relationshipId: state?.relationship?.id ?? null,
      },
    );
    imported += Number(inserted);
    duplicate += Number(!inserted);
  }
  return {
    imported: match.email ? imported : 0,
    duplicate,
    candidate: match.candidate,
    suppressed: strongSuppression ||
      [...listStates.values()].some((state) => state.suppressed),
    review: match.reviewRequired,
    excluded: !match.email,
  };
}

async function findExistingEvidenceMatch(
  c: EvidenceContext,
  input: CommunicationEvidenceImport,
  record: z.infer<typeof evidenceRecordSchema>,
  recordIndex: number,
  fact: NormalizedEvidenceFact,
): Promise<EvidenceMatch | null> {
  const row = await c.env.APP_DB.prepare(
    `SELECT evidence.personId, evidence.matchBasis, evidence.confidence,
       evidence.reviewStatus, email.id AS emailId, email.personId AS emailPersonId,
       email.email, email.emailDigest, email.status, email.verifiedAt,
       email.source, email.createdAt, email.updatedAt, person.attributesJson
     FROM person_evidence evidence
     LEFT JOIN person_email email
       ON email.issuer = evidence.issuer AND email.id = evidence.personEmailId
     LEFT JOIN person person
       ON person.issuer = evidence.issuer AND person.id = evidence.personId
     WHERE evidence.issuer = ? AND evidence.tenantId = ?
       AND evidence.fingerprint = ?`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    await communicationEvidenceFingerprint(
      input,
      record,
      recordIndex,
      fact,
    ),
  ).first<{
    personId: string | null;
    matchBasis: string;
    confidence: number;
    reviewStatus: string;
    emailId: string | null;
    emailPersonId: string | null;
    email: string | null;
    emailDigest: string | null;
    status: PersonEmailRecord["status"] | null;
    verifiedAt: string | null;
    source: string | null;
    createdAt: string | null;
    updatedAt: string | null;
    attributesJson: string | null;
  }>();
  if (!row) return null;
  const candidate = row.attributesJson
    ? (JSON.parse(row.attributesJson) as Record<string, unknown>)
      .importCandidate === true
    : false;
  return {
    personId: row.personId,
    email: row.emailId && row.emailPersonId && row.email &&
        row.emailDigest && row.status && row.createdAt && row.updatedAt
      ? {
          id: row.emailId,
          personId: row.emailPersonId,
          email: row.email,
          emailDigest: row.emailDigest,
          status: row.status,
          verifiedAt: row.verifiedAt,
          source: row.source,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        }
      : null,
    basis: row.matchBasis,
    confidence: row.confidence,
    reviewRequired: row.reviewStatus === "pending",
    candidate,
  };
}

async function applyEvidenceEmailSuppression(
  c: EvidenceContext,
  match: EvidenceMatch,
  record: z.infer<typeof evidenceRecordSchema>,
  strongSuppression: boolean,
): Promise<void> {
  if (!strongSuppression || !match.email) return;
  const suppressed = await suppressEvidenceEmail(
    c,
    match.email.id,
    record.observedAt,
    match.candidate,
  );
  if (!suppressed) return;
  await cancelEvidencePersonActions(
    c,
    match.personId!,
    new Date().toISOString(),
  );
}

async function auditReviewedEvidenceMapping(
  c: EvidenceContext,
  jobId: string,
  record: z.infer<typeof evidenceRecordSchema>,
  match: EvidenceMatch,
): Promise<void> {
  if (match.basis !== "reviewed_person_mapping") return;
  await auditEvidenceOperation(c, "communication_reviewed_person_mapping", {
    personId: match.personId,
    provider: record.provider,
    externalObjectId: record.externalObjectId ?? null,
    jobId,
    identityHintCount: record.identityHints.length,
    // The reviewed reason is what an operator attests when no identity hint
    // supports the mapping, so the audit entry records it.
    matchReason: record.matchReason ?? null,
  });
}

async function resolveCommunicationEvidencePerson(
  c: EvidenceContext,
  provider: string,
  sourceReference: string,
  record: z.infer<typeof evidenceRecordSchema>,
): Promise<EvidenceMatch> {
  if (record.personId) {
    return resolveReviewedEvidencePerson(c, provider, record);
  }
  const matched = await resolveExistingEvidencePerson(c, provider, record);
  if (matched) return matched;
  if (!record.email) return noEmailEvidenceMatch();
  return createEvidenceCandidate(c, provider, sourceReference, record);
}

async function resolveReviewedEvidencePerson(
  c: EvidenceContext,
  provider: string,
  record: z.infer<typeof evidenceRecordSchema>,
): Promise<EvidenceMatch> {
  const person = await c.env.APP_DB.prepare(
    `SELECT id FROM person
     WHERE issuer = ? AND tenantId = ? AND id = ? AND status = 'active'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    record.personId!,
  ).first<{ id: string }>();
  if (!person || await firstConflictingIdentityHint(
    c,
    person.id,
    record.identityHints,
  )) {
    throw new CommunicationEvidenceConflictError();
  }
  if (record.email) {
    const verifiedOwner = await c.env.APP_DB.prepare(
      `SELECT personId
       FROM person_email
       WHERE issuer = ? AND email = ?
         AND status = 'verified'`,
    ).bind(
      c.env.IDP_ISSUER,
      record.email.trim().toLowerCase(),
    ).first<{ personId: string }>();
    if (verifiedOwner && verifiedOwner.personId !== person.id) {
      throw new CommunicationEvidenceConflictError();
    }
  }
  for (const hint of record.identityHints) {
    await addPersonIdentifier(
      c.env.APP_DB,
      c.env.IDP_ISSUER,
      person.id,
      {
        namespace: hint.namespace,
        externalId: hint.externalId,
        source: `${provider}_reviewed_mapping`,
        verified: false,
      },
    );
  }
  await addEvidenceProviderIdentifier(c, person.id, provider, record);
  return evidenceMatch(
    c,
    person.id,
    record,
    {
      basis: "reviewed_person_mapping",
      reviewRequired: false,
      candidate: false,
    },
  );
}

async function resolveExistingEvidencePerson(
  c: EvidenceContext,
  provider: string,
  record: z.infer<typeof evidenceRecordSchema>,
): Promise<EvidenceMatch | null> {
  const hintedOwner = await findUnambiguousHintOwner(
    c,
    record.identityHints,
  );
  if (hintedOwner) {
    const attributes = JSON.parse(
      hintedOwner.attributesJson,
    ) as Record<string, unknown>;
    const reviewRequired = attributes.importCandidate === true;
    await addEvidenceProviderIdentifier(
      c,
      hintedOwner.personId,
      provider,
      record,
    );
    return evidenceMatch(
      c,
      hintedOwner.personId,
      record,
      {
        basis: "trusted_identifier",
        reviewRequired,
        candidate: reviewRequired,
      },
    );
  }
  if (record.externalObjectId) {
    const owner = await findIdentifierOwner(
      c,
      providerObjectNamespace(provider),
      providerObjectExternalId(c, record.externalObjectId),
    );
    if (owner) {
      const attributes = JSON.parse(owner.attributesJson) as Record<string, unknown>;
      const reviewRequired = attributes.importCandidate === true;
      return evidenceMatch(
        c,
        owner.personId,
        record,
        {
          basis: "provider_identifier",
          reviewRequired,
          candidate: reviewRequired,
        },
      );
    }

  }
  const verified = record.email
    ? await findVerifiedEvidenceEmail(c, record.email)
    : [];
  if (verified.length !== 1) return null;
  await addEvidenceProviderIdentifier(
    c,
    verified[0]!.personId,
    provider,
    record,
  );
  return evidenceMatch(
    c,
    verified[0]!.personId,
    record,
    {
      basis: "verified_email",
      reviewRequired: false,
      candidate: false,
    },
  );
}

async function findUnambiguousHintOwner(
  c: EvidenceContext,
  hints: z.infer<typeof evidenceRecordSchema>["identityHints"],
): Promise<{ personId: string; attributesJson: string } | null> {
  const owners = await Promise.all(hints.map((hint) =>
    findIdentifierOwner(c, hint.namespace, hint.externalId)
  ));
  const matches = owners.filter(
    (owner): owner is { personId: string; attributesJson: string } =>
      owner !== null,
  );
  const ownersByPerson = new Map(
    matches.map((owner) => [owner.personId, owner]),
  );
  if (ownersByPerson.size > 1) {
    throw new CommunicationEvidenceConflictError();
  }
  return ownersByPerson.values().next().value ?? null;
}

async function createEvidenceCandidate(
  c: EvidenceContext,
  provider: string,
  sourceReference: string,
  record: z.infer<typeof evidenceRecordSchema>,
): Promise<EvidenceMatch> {
  const ambiguous = await hasUnverifiedEvidenceEmailOwner(c, record.email!);
  const person = await createPerson(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      displayName: record.displayName ?? null,
      source: `${provider}_evidence`,
      attributes: {
        importCandidate: true,
        matchStatus: ambiguous ? "ambiguous" : "unmatched",
        provider,
        sourceReference,
        ...(record.matchReason ? { matchReason: record.matchReason } : {}),
      },
    },
  );
  const email = await createPersonEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    person.id,
    record.email!,
    "unverified",
    `${provider}_evidence`,
  );
  await addEvidenceProviderIdentifier(c, person.id, provider, record);
  return {
    personId: person.id,
    email,
    basis: ambiguous
      ? "unverified_email_review"
      : "unmatched_email_candidate",
    confidence: ambiguous ? 70 : 50,
    reviewRequired: true,
    candidate: true,
  };
}

async function hasUnverifiedEvidenceEmailOwner(
  c: EvidenceContext,
  email: string,
): Promise<boolean> {
  const owner = await c.env.APP_DB.prepare(
    `SELECT 1 AS found
     FROM person_email e
     JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     WHERE e.issuer = ? AND p.tenantId = ? AND p.status = 'active'
       AND (e.emailDigest = ? OR e.email = ?) AND e.status = 'unverified'
     LIMIT 1`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    await personEmailDigest(email),
    email.trim().toLowerCase(),
  ).first<{ found: number }>();
  return Boolean(owner);
}

async function findVerifiedEvidenceEmail(
  c: EvidenceContext,
  email: string,
): Promise<Array<{ id: string; personId: string }>> {
  const rows = await c.env.APP_DB.prepare(
    `SELECT e.id, e.personId
     FROM person_email e
     JOIN person p ON p.issuer = e.issuer AND p.id = e.personId
     WHERE e.issuer = ? AND p.tenantId = ? AND p.status = 'active'
       AND e.emailDigest = ? AND e.status = 'verified'
     ORDER BY e.id
     LIMIT 2`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    await personEmailDigest(email),
  ).all<{ id: string; personId: string }>();
  return rows.results;
}

async function evidenceMatch(
  c: EvidenceContext,
  personId: string,
  record: z.infer<typeof evidenceRecordSchema>,
  match: {
    basis: string;
    reviewRequired: boolean;
    candidate: boolean;
  },
): Promise<EvidenceMatch> {
  return {
    personId,
    email: record.email
      ? await requireEvidenceEmail(
          c,
          personId,
          record.email,
          `${record.provider}_evidence`,
        )
      : null,
    basis: match.basis,
    confidence: match.reviewRequired ? 70 : 100,
    reviewRequired: match.reviewRequired,
    candidate: match.candidate,
  };
}

function noEmailEvidenceMatch(): EvidenceMatch {
  return {
    personId: null,
    email: null,
    basis: "no_email",
    confidence: 0,
    reviewRequired: true,
    candidate: false,
  };
}

async function firstConflictingIdentityHint(
  c: EvidenceContext,
  personId: string,
  hints: z.infer<typeof evidenceRecordSchema>["identityHints"],
): Promise<string | null> {
  for (const hint of hints) {
    const owner = await findAnyIdentifierOwner(
      c,
      hint.namespace,
      hint.externalId,
    );
    if (owner && owner.personId !== personId) return owner.personId;
  }
  return null;
}

async function findIdentifierOwner(
  c: EvidenceContext,
  namespace: string,
  externalId: string,
): Promise<{ personId: string; attributesJson: string } | null> {
  return c.env.APP_DB.prepare(
    `SELECT i.personId, p.attributesJson
     FROM person_identifier i
     JOIN person p ON p.issuer = i.issuer AND p.id = i.personId
     WHERE i.issuer = ? AND p.tenantId = ?
       AND i.namespace = ? AND i.externalId = ? AND i.status = 'active'
       AND p.status = 'active'`,
  ).bind(
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    namespace,
    externalId,
  ).first<{ personId: string; attributesJson: string }>();
}

async function findAnyIdentifierOwner(
  c: EvidenceContext,
  namespace: string,
  externalId: string,
): Promise<{ personId: string } | null> {
  return c.env.APP_DB.prepare(
    `SELECT i.personId
     FROM person_identifier i
     JOIN person p ON p.issuer = i.issuer AND p.id = i.personId
     WHERE i.issuer = ? AND i.namespace = ? AND i.externalId = ?
       AND i.status = 'active' AND p.status = 'active'`,
  ).bind(
    c.env.IDP_ISSUER,
    namespace,
    externalId,
  ).first<{ personId: string }>();
}

async function addEvidenceProviderIdentifier(
  c: EvidenceContext,
  personId: string,
  provider: string,
  record: z.infer<typeof evidenceRecordSchema>,
): Promise<void> {
  if (!record.externalObjectId) return;
  const identifierRecord = await addPersonIdentifier(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    personId,
    {
      namespace: providerObjectNamespace(provider),
      externalId: providerObjectExternalId(
        c,
        record.externalObjectId,
      ),
      source: `${provider}_evidence`,
      verified: false,
    },
  );
  if (identifierRecord.personId !== personId) {
    throw new CommunicationEvidenceConflictError();
  }
}

async function requireEvidenceEmail(
  c: EvidenceContext,
  personId: string,
  email: string,
  source: string,
): Promise<PersonEmailRecord> {
  const normalized = email.trim().toLowerCase();
  const existing = await c.env.APP_DB.prepare(
    `SELECT id, personId, email, emailDigest, status, verifiedAt, source,
       createdAt, updatedAt
     FROM person_email
     WHERE issuer = ? AND personId = ? AND email = ?`,
  ).bind(c.env.IDP_ISSUER, personId, normalized).first<PersonEmailRecord>();
  return existing ?? createPersonEmail(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    personId,
    email,
    "unverified",
    source,
  );
}

async function applyCommunicationEvidenceState(
  c: EvidenceContext,
  match: EvidenceMatch,
  list: { collection: string; id: string; relationType: string },
  evidence: z.infer<typeof listEvidenceSchema>,
  globalSuppression: boolean,
): Promise<ListState> {
  const existing = await c.env.APP_DB.prepare(
    `SELECT id, personId, relationType, entityCollection, entityId, status,
       attributesJson, source, externalId, startsAt, endsAt, supersededById,
       version, createdAt, updatedAt
     FROM person_relationship
     WHERE issuer = ? AND personId = ? AND relationType = ?
       AND entityCollection = ? AND entityId = ?
       AND supersededById IS NULL`,
  ).bind(
    c.env.IDP_ISSUER,
    match.personId,
    list.relationType,
    list.collection,
    list.id,
  ).first<PersonRelationshipRecord>();
  const latestUnsubscribe = latestListUnsubscribe(evidence);
  const targetStatus = evidenceRelationshipTargetStatus(
    existing,
    globalSuppression,
    latestUnsubscribe,
    evidence.observedAt,
  );
  if (evidenceStateUnchanged(existing, targetStatus)) {
    return evidenceListState(existing, latestUnsubscribe, globalSuppression);
  }
  const relationship = await createOrUpdateRelationship(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    {
      personId: match.personId!,
      relationType: list.relationType,
      entityCollection: list.collection,
      entityId: list.id,
      status: targetStatus!,
      attributes: {
        imported: true,
        reviewRequired: match.reviewRequired,
        matchBasis: match.basis,
        sourceObservedAt: evidence.observedAt,
        suppressionAuthoritative: globalSuppression,
      },
      source: "communication_evidence",
    },
  );
  if (targetStatus === "suppressed" || targetStatus === "unsubscribed") {
    await cancelEvidenceRelationshipActions(c, relationship.id);
  }
  return {
    relationship,
    latestUnsubscribeAt: latestUnsubscribe,
    suppressed: targetStatus === "suppressed",
  };
}

function latestListUnsubscribe(
  evidence: z.infer<typeof listEvidenceSchema>,
): string | null {
  const observations = [
    { status: evidence.status, observedAt: evidence.observedAt },
    ...evidence.history,
  ];
  const negative = observations
    .filter((item) => item.status === "unsubscribed")
    .map((item) => item.observedAt)
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  const positive = observations
    .filter((item) => item.status === "subscribed")
    .map((item) => item.observedAt)
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  return negative && (!positive || Date.parse(negative) >= Date.parse(positive))
    ? negative
    : null;
}

function evidenceRelationshipTargetStatus(
  existing: PersonRelationshipRecord | null,
  globalSuppression: boolean,
  latestUnsubscribe: string | null,
  observedAt: string,
): "candidate" | "unsubscribed" | "suppressed" | null {
  if (globalSuppression) {
    return !existing || Date.parse(observedAt) >= Date.parse(existing.updatedAt)
      ? "suppressed"
      : null;
  }
  if (
    latestUnsubscribe &&
    (
      !existing ||
      Date.parse(latestUnsubscribe) >= Date.parse(existing.updatedAt)
    )
  ) {
    return "unsubscribed";
  }
  return existing ? null : "candidate";
}

function evidenceStateUnchanged(
  existing: PersonRelationshipRecord | null,
  targetStatus: "candidate" | "unsubscribed" | "suppressed" | null,
): boolean {
  return !targetStatus || Boolean((
    existing &&
    targetStatus === "unsubscribed" &&
    existing.status === "unsubscribed"
  ) || (
    existing &&
    targetStatus === "suppressed" &&
    existing.status === "suppressed"
  ));
}

function evidenceListState(
  existing: PersonRelationshipRecord | null,
  latestUnsubscribeAt: string | null,
  suppressed: boolean,
): ListState {
  return {
    relationship: existing,
    latestUnsubscribeAt,
    suppressed: suppressed || existing?.status === "suppressed",
  };
}

interface NormalizedEvidenceFact {
  kind: string;
  value: unknown;
  observedAt: string;
  list: { listCollection: string; listId: string } | null;
}

function normalizeCommunicationEvidenceFacts(
  record: z.infer<typeof evidenceRecordSchema>,
): NormalizedEvidenceFact[] {
  const facts: NormalizedEvidenceFact[] = [];
  for (const evidence of record.listEvidence) {
    facts.push({
      kind: `${record.provider}_communication_status`,
      value: evidence.status,
      observedAt: evidence.observedAt,
      list: evidence.targetList,
    });
    for (const history of evidence.history) {
      facts.push({
        kind: `${record.provider}_communication_status_history`,
        value: history.status,
        observedAt: history.observedAt,
        list: evidence.targetList,
      });
    }
    for (const segment of evidence.segmentMemberships) {
      facts.push({
        kind: `${record.provider}_segment_membership`,
        value: segment,
        observedAt: evidence.observedAt,
        list: evidence.targetList,
      });
    }
    for (const recipient of evidence.recipientHistory) {
      facts.push({
        kind: `${record.provider}_recipient_history`,
        value: recipient,
        observedAt: evidence.observedAt,
        list: evidence.targetList,
      });
    }
  }
  for (const [kind, value] of [
    ["global_unsubscribe", record.globalUnsubscribed],
    ["hard_bounce", record.hardBounced],
    ["quarantine", record.quarantined],
    ["spam_report", record.spamReported],
  ] as const) {
    if (value) {
      facts.push({
        kind,
        value: true,
        observedAt: record.observedAt,
        list: null,
      });
    }
  }
  if (record.deletedAt) {
    facts.push({
      kind: "provider_deleted",
      value: record.deletedAt,
      observedAt: record.deletedAt,
      list: null,
    });
  }
  return facts;
}

async function insertCommunicationEvidence(
  c: EvidenceContext,
  insertion: {
    input: CommunicationEvidenceImport;
    jobId: string;
    record: z.infer<typeof evidenceRecordSchema>;
    recordIndex: number;
    match: EvidenceMatch;
    fact: NormalizedEvidenceFact;
    relationshipId: string | null;
  },
): Promise<boolean> {
  const {
    input,
    jobId,
    record,
    recordIndex,
    match,
    fact,
    relationshipId,
  } = insertion;
  const fingerprint = await communicationEvidenceFingerprint(
    input,
    record,
    recordIndex,
    fact,
  );
  const inserted = await c.env.APP_DB.prepare(
    `INSERT INTO person_evidence (
       id, issuer, tenantId, personId, personEmailId, relationshipId,
       provider, externalObjectId, listCollection, listId, evidenceKind,
       observedValueJson, observedAt, importedBy, importJobId, rawReference,
       fingerprint, confidence, reviewStatus, matchBasis, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(issuer, tenantId, fingerprint) DO NOTHING`,
  ).bind(
    crypto.randomUUID(),
    c.env.IDP_ISSUER,
    requiredTenantId(c.env),
    match.personId,
    match.email?.id ?? null,
    relationshipId,
    record.provider,
    record.externalObjectId ?? null,
    fact.list?.listCollection ?? null,
    fact.list?.listId ?? null,
    fact.kind,
    JSON.stringify(fact.value),
    fact.observedAt,
    c.get("identity").sub,
    jobId,
    record.rawReference ?? input.sourceReference,
    fingerprint,
    match.confidence,
    match.reviewRequired ? "pending" : "matched",
    match.basis,
    new Date().toISOString(),
  ).run();
  return inserted.meta.changes === 1;
}

async function communicationEvidenceFingerprint(
  input: CommunicationEvidenceImport,
  record: z.infer<typeof evidenceRecordSchema>,
  recordIndex: number,
  fact: NormalizedEvidenceFact,
): Promise<string> {
  const externalObject = record.externalObjectId ??
    `${input.batchKey}:${recordIndex}`;
  return sha256Base64Url([
    record.provider,
    externalObject,
    fact.list?.listCollection ?? "",
    fact.list?.listId ?? "",
    fact.kind,
    JSON.stringify(fact.value),
    fact.observedAt,
  ].join(":"));
}

async function suppressEvidenceEmail(
  c: EvidenceContext,
  emailId: string,
  observedAt: string,
  candidate: boolean,
): Promise<boolean> {
  const result = await c.env.APP_DB.prepare(
    `UPDATE person_email
     SET status = 'suppressed', updatedAt = ?
     WHERE issuer = ? AND id = ? AND status != 'merged'
       AND (${candidate ? "1 = 1" : "updatedAt <= ?"})`,
  ).bind(
    new Date().toISOString(),
    c.env.IDP_ISSUER,
    emailId,
    ...(candidate ? [] : [observedAt]),
  ).run();
  return result.meta.changes === 1;
}

async function cancelEvidencePersonActions(
  c: EvidenceContext,
  personId: string,
  now: string,
): Promise<void> {
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE person_action
       SET cancelledAt = ?
       WHERE issuer = ? AND personId = ? AND consumedAt IS NULL
         AND cancelledAt IS NULL`,
    ).bind(now, c.env.IDP_ISSUER, personId),
    c.env.APP_DB.prepare(
      `UPDATE person_email_outbox
       SET state = 'handed_off', lastError = 'suppressed',
           leaseUntil = NULL, updatedAt = ?
       WHERE issuer = ? AND state IN ('pending', 'sending')
         AND actionId IN (
           SELECT id FROM person_action
           WHERE issuer = ? AND personId = ? AND cancelledAt = ?
         )`,
    ).bind(now, c.env.IDP_ISSUER, c.env.IDP_ISSUER, personId, now),
  ]);
}

async function cancelEvidenceRelationshipActions(
  c: EvidenceContext,
  relationshipId: string,
): Promise<void> {
  const now = new Date().toISOString();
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
  ]);
  await c.env.APP_DB.prepare(
    `UPDATE person_email_outbox
     SET state = 'handed_off', lastError = 'relationship_cancelled',
         leaseUntil = NULL, updatedAt = ?
     WHERE issuer = ? AND state IN ('pending', 'sending')
       AND actionId IN (
         SELECT id FROM person_action
         WHERE issuer = ? AND cancelledAt = ?
           AND (
             relationshipId = ?
             OR EXISTS (
               SELECT 1
               FROM json_each(payloadJson, '$.relationshipIds') selected
               WHERE selected.value = ?
             )
           )
       )`,
  ).bind(now, c.env.IDP_ISSUER, c.env.IDP_ISSUER, now,
    relationshipId, relationshipId).run();
}

async function requireCommunicationList(
  c: EvidenceContext,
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
  if (!row) throw new CommunicationEvidenceNotFoundError();
  const data = JSON.parse(row.dataJson) as Record<string, unknown>;
  const communication = data.communication &&
    typeof data.communication === "object"
    ? data.communication as Record<string, unknown>
    : {};
  const relationType = typeof communication.relationType === "string"
    ? communication.relationType
    : "";
  if (!relationType) throw new CommunicationEvidenceConfigurationError();
  return { collection: row.collection, id: row.id, relationType };
}

function providerObjectNamespace(provider: string): string {
  return provider === "hubspot" ? "hubspot_contact" : `${provider}_object`;
}

function providerObjectExternalId(
  c: EvidenceContext,
  externalObjectId: string,
): string {
  return `${requiredTenantId(c.env)}:${externalObjectId}`;
}

function listKey(list: { listCollection: string; listId: string }): string {
  return `${list.listCollection}:${list.listId}`;
}

async function auditEvidenceOperation(
  c: EvidenceContext,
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

function requiredTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new CommunicationEvidenceConfigurationError();
  return tenantId;
}

export class CommunicationEvidenceNotFoundError extends Error {}
export class CommunicationEvidenceConflictError extends Error {}
export class CommunicationEvidenceConfigurationError extends Error {}

function failureClassName(error: unknown): string {
  if (error instanceof CommunicationEvidenceConflictError) {
    return "identity_conflict";
  }
  if (error instanceof CommunicationEvidenceNotFoundError) {
    return "entity_not_found";
  }
  if (error instanceof CommunicationEvidenceConfigurationError) {
    return "configuration";
  }
  return "processing_error";
}

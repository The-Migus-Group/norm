import type { ApiClient } from "./api-client.js";

export type PersonStatus = "active" | "merged" | "suppressed" | "erased";
export type PersonEmailStatus =
  | "unverified"
  | "verified"
  | "suppressed"
  | "merged";

export interface EntityReference {
  collection: string;
  id: string;
}

export interface PersonSummary {
  id: string;
  displayName: string | null;
  status: PersonStatus;
  attributes: Record<string, unknown>;
  source: string | null;
  createdAt: string;
  updatedAt: string;
  emails?: PersonEmail[];
}

export interface PersonEmail {
  id: string;
  email: string;
  status: PersonEmailStatus;
  verifiedAt: string | null;
}

export interface PersonIdentifier {
  id: string;
  namespace: string;
  externalId: string;
  status: "active" | "superseded";
  verifiedAt: string | null;
}

export interface PersonRelationship {
  id: string;
  personId: string;
  relationType: string;
  entity: EntityReference;
  status: string;
  attributes: Record<string, unknown>;
  source: string;
  externalId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  supersededById: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PersonMembership {
  id: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  status: "pending" | "active" | "expired" | "disabled";
  roles: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PersonPayment {
  id: string;
  provider: string;
  relationshipId: string | null;
  paymentType: string;
  status: string;
  amountMinor: number;
  currency: string;
  occurredAt: string | null;
  reconciliationStatus: "matched" | "unmatched" | "ignored";
}

export interface PersonAggregate extends PersonSummary {
  emails: PersonEmail[];
  identifiers?: PersonIdentifier[];
  relationships: PersonRelationship[];
  memberships: PersonMembership[];
  payments: PersonPayment[];
}

export interface PersonPage {
  people: PersonSummary[];
  totalCount: number;
  nextCursor: string | null;
}

export interface PersonListOptions {
  limit?: number;
  cursor?: string;
  q?: string;
  email?: string;
  identifier?: string;
  namespace?: string;
  relationType?: string;
  relationStatus?: string;
  entityCollection?: string;
  entityId?: string;
  personStatus?: Exclude<PersonStatus, "merged">;
  emailStatus?: PersonEmailStatus;
  include?: "emails";
}

export interface PersonCreate {
  displayName?: string;
  email?: string;
  attributes?: Record<string, unknown>;
  source?: string;
}

export interface NewsletterSubscription {
  email: string;
  displayName?: string;
  listId: string;
  listCollection?: string;
  consent: true;
  consentText?: string;
  attributes?: Record<string, unknown>;
  turnstileToken: string;
}

export interface NewsletterUnsubscribe {
  email: string;
  listId?: string;
  listCollection?: string;
  turnstileToken: string;
}

export type NewsletterSubscriptionStatus =
  | "none"
  | "candidate"
  | "pending"
  | "active"
  | "unsubscribed"
  | "suppressed";

export interface AuthenticatedNewsletterSubscription {
  listId: string;
  listCollection: string;
  relationshipId: string | null;
  status: NewsletterSubscriptionStatus;
  updatedAt: string | null;
}

export interface AuthenticatedNewsletterRequest {
  listCollection?: string;
  consentText?: string;
  attributes?: Record<string, unknown>;
}

export interface CommunicationListReference {
  listCollection: string;
  listId: string;
}

export interface CommunicationList extends CommunicationListReference {
  relationType: string;
  displayName: string | null;
}

export type CommunicationSubscriptionStatus =
  | "none"
  | "candidate"
  | "pending"
  | "active"
  | "unsubscribed"
  | "suppressed";

export interface CommunicationSubscriptionState
  extends CommunicationListReference {
  relationType: string;
  relationshipId: string | null;
  status: CommunicationSubscriptionStatus;
  updatedAt: string | null;
}

export interface CommunicationRequest {
  consentText?: string;
  attributes?: Record<string, unknown>;
}

export interface HubSpotEvidenceContact {
  externalObjectId: string;
  email: string;
  displayName?: string;
  observedAt: string;
  subscriptionStatus?:
    | "subscribed"
    | "unsubscribed"
    | "not_specified"
    | "unknown";
  subscriptionHistory?: Array<{ status: string; observedAt: string }>;
  segmentMemberships?: string[];
  recipientHistory?: string[];
  globalUnsubscribed?: boolean;
  hardBounced?: boolean;
  quarantined?: boolean;
  spamReported?: boolean;
  deletedAt?: string | null;
  rawReference?: string;
  targetLists: CommunicationListReference[];
}

export interface HubSpotEvidenceImport {
  provider: "hubspot";
  sourceReference: string;
  contacts: HubSpotEvidenceContact[];
}

export interface CommunicationListEvidence {
  targetList: CommunicationListReference;
  status:
    | "subscribed"
    | "unsubscribed"
    | "not_specified"
    | "candidate"
    | "delivered"
    | "unknown";
  observedAt: string;
  history?: Array<{ status: string; observedAt: string }>;
  segmentMemberships?: string[];
  recipientHistory?: string[];
}

export interface CommunicationEvidenceIdentifier {
  namespace: string;
  externalId: string;
}

export interface CommunicationEvidenceRecord {
  provider: string;
  externalObjectId?: string;
  personId?: string;
  identityHints?: CommunicationEvidenceIdentifier[];
  matchReason?: string;
  email?: string;
  displayName?: string;
  observedAt: string;
  listEvidence: CommunicationListEvidence[];
  globalUnsubscribed?: boolean;
  hardBounced?: boolean;
  quarantined?: boolean;
  spamReported?: boolean;
  deletedAt?: string | null;
  rawReference?: string;
}

export interface CommunicationEvidenceImport {
  provider: string;
  sourceReference: string;
  batchKey: string;
  records: CommunicationEvidenceRecord[];
}

export interface EvidenceImportJob {
  id: string;
  provider: string;
  status: "running" | "completed" | "failed";
  importedCount: number;
  duplicateCount: number;
  candidateCount: number;
  suppressedCount: number;
  excludedCount?: number;
  reviewCount: number;
  failureCount: number;
  details: Record<string, unknown>;
  createdAt: string;
  completedAt: string | null;
}

export interface CommunicationCandidate {
  id: string;
  personId: string;
  relationType: string;
  entityCollection: string;
  entityId: string;
  status: "candidate";
  source: string;
  updatedAt: string;
  evidenceSource: string;
  reviewStatus: "pending" | "matched" | "approved" | "rejected";
  evidenceKinds: string;
}

export interface CommunicationSuppression {
  id: string;
  personId: string;
  relationType: string;
  entityCollection: string;
  entityId: string;
  status: "suppressed";
  source: string;
  updatedAt: string;
  suppressionKinds: string | null;
}

export interface CommunicationQueryOptions {
  source?: string;
  listCollection?: string;
  listId?: string;
  limit?: number;
  cursor?: string;
}

export interface CommunicationReconfirmationJob {
  id: string;
  status: "preview" | "running" | "completed" | "failed";
  candidateCount: number;
  skippedSuppressedCount: number;
  queuedCount: number;
  failedCount: number;
  selectedPersonIds: string[];
  targetLists: CommunicationListReference[];
  details: Record<string, unknown>;
  createdAt: string;
  completedAt: string | null;
}

export interface CommunicationReconciliationSummary {
  lists: Array<CommunicationListReference & {
    states: Record<string, number>;
  }>;
  overlapCount: number;
  identity: { unmatched: number; ambiguous: number };
  emails: {
    missing: number;
    verified: number;
    unverified: number;
    suppressed: number;
  };
  evidence: Array<{
    provider: string;
    reviewPending: number;
    suppressionFacts: number;
    evidenceFacts: number;
  }>;
  importJobs: Record<string, number | string | null>;
  lastRecipientExports: Array<CommunicationListReference & {
    lastExportedAt: string | null;
  }>;
}

export interface CommunicationReconciliationItem {
  id: string;
  personId: string | null;
  candidatePersonId: string | null;
  provider: string;
  externalObjectId: string | null;
  listCollection: string | null;
  listId: string | null;
  relationshipId: string | null;
  matchBasis: string;
  confidence: number;
  reviewStatus: "pending" | "matched" | "approved" | "rejected";
  evidenceKind: string;
  observedAt: string;
  email: string | null;
  relationshipStatus: string | null;
  identifiers: string[];
  suppressed: boolean;
}

export interface ReconfirmationCampaignSelection {
  source: "all" | "hubspot" | "silkstart" | (string & {});
  targetLists: CommunicationListReference[];
  relationshipStates?: Array<"candidate" | "pending">;
  reviewStates?: Array<"matched" | "approved">;
  excludeActive?: boolean;
  excludeSuppressed?: boolean;
  excludeUnsubscribed?: boolean;
}

export interface ReconfirmationCampaign {
  id: string;
  previewId: string;
  status: "preview" | "running" | "completed" | "failed" |
    "expired" | "cancelled";
  selectionFingerprint: string;
  sourceSnapshot: Record<string, unknown>;
  selection: ReconfirmationCampaignSelection;
  targetLists: CommunicationListReference[];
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

export interface CommunicationRecipientExport {
  fileName: string;
  mediaType: "text/csv";
  count: number;
  recipients: Array<{
    personId: string;
    displayName: string | null;
    email: string;
  }>;
  content: string;
}

export interface PersonActionPreview {
  purpose: string;
  expiresAt?: string;
  choices: Array<{
    relationshipId: string;
    listCollection: string;
    listId: string;
    relationType: string;
    displayName: string | null;
  }>;
}

export interface EventRegistration {
  email: string;
  displayName?: string;
  eventCollection?: string;
  attendeeCount?: number;
  organization?: string;
  details?: Record<string, unknown>;
  turnstileToken: string;
}

export interface RelationshipCreate {
  relationType: string;
  entityCollection: string;
  entityId: string;
  status: string;
  attributes?: Record<string, unknown>;
  source?: string;
  externalId?: string;
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface RelationshipUpdate {
  status: string;
  attributes?: Record<string, unknown>;
  action?: string;
}

export interface PersonIdentifierCreate {
  namespace: string;
  externalId: string;
  verified?: boolean;
}

export interface RelationshipAction {
  personEmailId?: string;
  purpose: "confirm_relationship" | "cancel_relationship";
  targetStatus: string;
  expiresInSeconds?: number;
}

export interface PaymentRecord {
  id: string;
  personId: string | null;
  relationshipId: string | null;
  provider: string;
  providerPaymentId: string;
  providerCustomerId: string | null;
  paymentType: string;
  status: string;
  amountMinor: number;
  currency: string;
  occurredAt: string | null;
  reconciliationStatus: "matched" | "unmatched" | "ignored";
  matchMethod: string | null;
  reference: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentListOptions {
  limit?: number;
  cursor?: string;
  personId?: string;
  relationshipId?: string;
  status?: string;
  reconciliationStatus?: PaymentRecord["reconciliationStatus"];
}

export interface PaymentReconciliation {
  personId?: string | null;
  relationshipId?: string | null;
  ignored?: boolean;
}

export class RelationshipsClient {
  constructor(private readonly api: ApiClient) {}

  subscribe(
    subscription: NewsletterSubscription,
  ): Promise<{ status: "accepted" }> {
    return this.api.post(
      "/v1/newsletter/subscriptions",
      subscription,
      { auth: "none" },
    );
  }

  unsubscribe(
    unsubscribe: NewsletterUnsubscribe,
  ): Promise<{ status: "accepted" }> {
    return this.api.post(
      "/v1/newsletter/subscriptions/unsubscribe",
      unsubscribe,
      { auth: "none" },
    );
  }

  newsletterState(
    listId: string,
    options: Pick<AuthenticatedNewsletterRequest, "listCollection"> = {},
  ): Promise<AuthenticatedNewsletterSubscription> {
    return this.api.get(
      `/v1/newsletter/subscriptions/me/${encodeURIComponent(listId)}` +
        queryString(options),
    );
  }

  requestNewsletterSubscription(
    listId: string,
    request: AuthenticatedNewsletterRequest = {},
  ): Promise<AuthenticatedNewsletterSubscription> {
    return this.api.post(
      `/v1/newsletter/subscriptions/me/${encodeURIComponent(listId)}`,
      request,
    );
  }

  resendNewsletterConfirmation(
    listId: string,
    options: Pick<AuthenticatedNewsletterRequest, "listCollection"> = {},
  ): Promise<AuthenticatedNewsletterSubscription> {
    return this.api.post(
      `/v1/newsletter/subscriptions/me/${encodeURIComponent(listId)}/confirmation`,
      options,
    );
  }

  withdrawNewsletterSubscription(
    listId: string,
    options: Pick<AuthenticatedNewsletterRequest, "listCollection"> = {},
  ): Promise<AuthenticatedNewsletterSubscription> {
    return this.api.delete(
      `/v1/newsletter/subscriptions/me/${encodeURIComponent(listId)}` +
        queryString(options),
    );
  }

  communicationLists(): Promise<{ lists: CommunicationList[] }> {
    return this.api.get("/v1/communications/lists");
  }

  communicationState(
    reference: CommunicationListReference,
  ): Promise<CommunicationSubscriptionState> {
    return this.api.get(communicationPath(reference));
  }

  requestCommunicationSubscription(
    reference: CommunicationListReference,
    request: CommunicationRequest = {},
  ): Promise<CommunicationSubscriptionState> {
    return this.api.post(communicationPath(reference), request);
  }

  resendCommunicationConfirmation(
    reference: CommunicationListReference,
  ): Promise<CommunicationSubscriptionState> {
    return this.api.post(`${communicationPath(reference)}/confirmation`, {});
  }

  withdrawCommunicationSubscription(
    reference: CommunicationListReference,
  ): Promise<CommunicationSubscriptionState> {
    return this.api.delete(communicationPath(reference));
  }

  registerForEvent(
    eventId: string,
    registration: EventRegistration,
  ): Promise<{ status: "accepted" }> {
    return this.api.post(
      `/v1/events/${encodeURIComponent(eventId)}/registrations`,
      registration,
      { auth: "none" },
    );
  }

  confirmAction(
    token: string,
    selectedRelationshipIds: string[] | undefined = undefined,
    selectionIntent:
      | "update_preferences"
      | "decline_all"
      | undefined = undefined,
  ): Promise<{
    status: "confirmed";
    relationshipId: string | null;
    relationshipIds?: string[];
  }> {
    return this.api.post(
      "/v1/engagement/actions/confirm",
      {
        token,
        ...(selectedRelationshipIds !== undefined
          ? { selectedRelationshipIds }
          : {}),
        ...(selectionIntent !== undefined ? { selectionIntent } : {}),
      },
      { auth: "none" },
    );
  }

  previewAction(token: string): Promise<PersonActionPreview> {
    return this.api.post(
      "/v1/engagement/actions/preview",
      { token },
      { auth: "none" },
    );
  }

  me(): Promise<PersonAggregate> {
    return this.api.get("/v1/people/me");
  }

  adminList(options: PersonListOptions = {}): Promise<PersonPage> {
    return this.api.get(`/v1/admin/people${queryString(options)}`);
  }

  async *adminListPages(
    options: PersonListOptions = {},
  ): AsyncGenerator<PersonPage> {
    const seen = new Set(options.cursor ? [options.cursor] : []);
    let cursor = options.cursor;
    do {
      const page = await this.adminList({ ...options, cursor });
      if (page.nextCursor) {
        if (seen.has(page.nextCursor)) {
          throw new Error("Person list returned a repeated pagination cursor");
        }
        seen.add(page.nextCursor);
      }
      yield page;
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    } while (true);
  }

  async adminVerifiedEmails(
    options: PersonListOptions = {},
  ): Promise<string[]> {
    const emails = new Set<string>();
    const pages = this.adminListPages({
      ...options,
      personStatus: "active",
      emailStatus: "verified",
      include: "emails",
    });
    for await (const page of pages) {
      for (const person of page.people) {
        for (const email of person.emails ?? []) emails.add(email.email);
      }
    }
    return [...emails];
  }

  adminCreate(person: PersonCreate): Promise<PersonSummary> {
    return this.api.post("/v1/admin/people", person);
  }

  adminPerson(personId: string): Promise<PersonAggregate> {
    return this.api.get(
      `/v1/admin/people/${encodeURIComponent(personId)}`,
    );
  }

  adminAddIdentifier(
    personId: string,
    identifier: PersonIdentifierCreate,
  ): Promise<PersonIdentifier> {
    return this.api.post(
      `/v1/admin/people/${encodeURIComponent(personId)}/identifiers`,
      identifier,
    );
  }

  adminCreateRelationship(
    personId: string,
    relationship: RelationshipCreate,
  ): Promise<PersonRelationship> {
    return this.api.post(
      `/v1/admin/people/${encodeURIComponent(personId)}/relationships`,
      relationship,
    );
  }

  adminUpdateRelationship(
    relationshipId: string,
    update: RelationshipUpdate,
  ): Promise<PersonRelationship> {
    return this.api.patch(
      `/v1/admin/relationships/${encodeURIComponent(relationshipId)}`,
      update,
    );
  }

  adminMergePerson(
    targetPersonId: string,
    sourcePersonId: string,
    reason: string,
  ): Promise<PersonSummary> {
    return this.api.post(
      `/v1/admin/people/${encodeURIComponent(targetPersonId)}/merge`,
      { sourcePersonId, reason },
    );
  }

  adminSendRelationshipAction(
    relationshipId: string,
    action: RelationshipAction,
  ): Promise<{ id: string; status: "accepted" }> {
    return this.api.post(
      `/v1/admin/relationships/${encodeURIComponent(relationshipId)}/actions`,
      action,
    );
  }

  adminImportEvidence(
    input: HubSpotEvidenceImport,
  ): Promise<EvidenceImportJob> {
    return this.api.post("/v1/admin/evidence-imports", input);
  }

  adminImportCommunicationEvidence(
    input: CommunicationEvidenceImport,
  ): Promise<EvidenceImportJob> {
    return this.api.post("/v1/admin/communication-evidence-imports", input);
  }

  adminEvidenceImport(jobId: string): Promise<EvidenceImportJob> {
    return this.api.get(
      `/v1/admin/evidence-imports/${encodeURIComponent(jobId)}`,
    );
  }

  adminReviewEvidence(
    evidenceId: string,
    review: {
      personId: string;
      decision: "matched" | "approved" | "rejected";
    },
  ): Promise<{ status: "matched" | "approved" | "rejected" }> {
    return this.api.patch(
      `/v1/admin/evidence/${encodeURIComponent(evidenceId)}/review`,
      review,
    );
  }

  adminCommunicationCandidates(options: CommunicationQueryOptions = {}): Promise<{
    candidates: CommunicationCandidate[];
    nextCursor: string | null;
    totalCount: number;
  }> {
    return this.api.get(
      `/v1/admin/communications/candidates${queryString(options)}`,
    );
  }

  adminCommunicationSuppressions(
    options: CommunicationQueryOptions = {},
  ): Promise<{
    suppressions: CommunicationSuppression[];
    nextCursor: string | null;
  }> {
    return this.api.get(
      `/v1/admin/communications/suppressions${queryString(options)}`,
    );
  }

  adminCommunicationSummary(
    targetLists: CommunicationListReference[],
    source?: string,
  ): Promise<CommunicationReconciliationSummary> {
    return this.api.get(
      `/v1/admin/communications/summary${queryString({
        targetLists: JSON.stringify(targetLists),
        source,
      })}`,
    );
  }

  adminCommunicationReconciliation(
    options: Pick<CommunicationQueryOptions, "source" | "limit" | "cursor"> = {},
  ): Promise<{
    items: CommunicationReconciliationItem[];
    nextCursor: string | null;
  }> {
    return this.api.get(
      `/v1/admin/communications/reconciliation${queryString(options)}`,
    );
  }

  adminEvidenceImports(
    options: Pick<CommunicationQueryOptions, "source" | "limit" | "cursor"> = {},
  ): Promise<{
    jobs: EvidenceImportJob[];
    nextCursor: string | null;
  }> {
    return this.api.get(
      `/v1/admin/evidence-imports${queryString(options)}`,
    );
  }

  adminPreviewReconfirmation(
    personIds: string[],
    targetLists: CommunicationListReference[],
    source?: string,
  ): Promise<CommunicationReconfirmationJob> {
    return this.api.post("/v1/admin/communications/reconfirmations", {
      action: "preview",
      personIds,
      targetLists,
      ...(source ? { source } : {}),
    });
  }

  adminExecuteReconfirmation(
    previewJobId: string,
  ): Promise<CommunicationReconfirmationJob> {
    return this.api.post("/v1/admin/communications/reconfirmations", {
      action: "execute",
      previewJobId,
    });
  }

  adminPreviewReconfirmationCampaign(
    selection: ReconfirmationCampaignSelection,
  ): Promise<ReconfirmationCampaign> {
    return this.api.post(
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection },
    );
  }

  adminExecuteReconfirmationCampaign(
    previewId: string,
  ): Promise<ReconfirmationCampaign> {
    return this.api.post(
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId },
    );
  }

  adminReconfirmationCampaign(
    campaignId: string,
  ): Promise<ReconfirmationCampaign> {
    return this.api.get(
      "/v1/admin/communications/reconfirmation-campaigns/" +
        encodeURIComponent(campaignId),
    );
  }

  adminRetryReconfirmationCampaign(
    campaignId: string,
  ): Promise<ReconfirmationCampaign> {
    return this.api.post(
      "/v1/admin/communications/reconfirmation-campaigns/" +
        `${encodeURIComponent(campaignId)}/retry`,
      {},
    );
  }

  adminCancelReconfirmationCampaign(
    campaignId: string,
  ): Promise<ReconfirmationCampaign> {
    return this.api.post(
      "/v1/admin/communications/reconfirmation-campaigns/" +
        `${encodeURIComponent(campaignId)}/cancel`,
      {},
    );
  }

  adminReconfirmation(
    jobId: string,
  ): Promise<CommunicationReconfirmationJob> {
    return this.api.get(
      `/v1/admin/communications/reconfirmations/${encodeURIComponent(jobId)}`,
    );
  }

  adminRetryReconfirmation(
    jobId: string,
  ): Promise<CommunicationReconfirmationJob> {
    return this.api.post(
      `/v1/admin/communications/reconfirmations/${encodeURIComponent(jobId)}/retry`,
      {},
    );
  }

  adminCommunicationExport(
    reference: CommunicationListReference,
  ): Promise<CommunicationRecipientExport> {
    return this.api.get(
      `/v1/admin/communications/exports${queryString({
        ...reference,
        relationStatus: "active",
      })}`,
    );
  }

  adminPayments(
    options: PaymentListOptions = {},
  ): Promise<{
    payments: PaymentRecord[];
    totalCount: number;
    nextCursor: string | null;
  }> {
    return this.api.get(`/v1/admin/payments${queryString(options)}`);
  }

  adminReconcilePayment(
    paymentId: string,
    update: PaymentReconciliation,
  ): Promise<PaymentRecord> {
    return this.api.patch(
      `/v1/admin/payments/${encodeURIComponent(paymentId)}`,
      update,
    );
  }
}

function queryString(options: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(
    options as Record<string, string | number | boolean | undefined>,
  )) {
    if (value !== undefined) params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

function communicationPath(reference: CommunicationListReference): string {
  return `/v1/communications/me/` +
    `${encodeURIComponent(reference.listCollection)}/` +
    encodeURIComponent(reference.listId);
}

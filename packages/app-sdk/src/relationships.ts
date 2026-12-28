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

interface CommunicationListResponse {
  collection?: string;
  id?: string;
  listCollection?: string;
  listId?: string;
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

export interface CommunicationRecipientExport {
  fileName: string;
  mediaType: "text/csv";
  count: number;
  identityVerifiedCount: number;
  deliveredByProviderCount: number;
  recipients: Array<{
    personId: string;
    displayName: string | null;
    email: string;
    basis: "verified" | "delivered_by_provider" | "active_consent";
  }>;
  content: string;
}

export interface AudienceMigrationAuthority {
  kind: "approved_historical_migration";
  packageId: string;
  packageSha256: string;
  approvedBy: string;
  approvalReference: string;
}

export interface AudienceMigrationRelationship {
  listCollection: string;
  listId: string;
  status: "active" | "unsubscribed" | "suppressed";
  source: string;
  observedAt: string;
}

export interface AudienceMigrationRecord {
  provider: string;
  externalObjectId?: string;
  personId?: string;
  identityHints?: Array<{
    namespace: string;
    externalId: string;
  }>;
  matchReason?: string;
  email?: string;
  displayName?: string;
  observedAt: string;
  relationships: AudienceMigrationRelationship[];
  deliverability: {
    status: "delivered" | "dropped" | "bounced" | "suppressed" | "unknown";
    lastDeliveredAt?: string;
    observedAt: string;
  };
  globalUnsubscribed: boolean;
  unmatchedCreate?: boolean;
  rawReference: string;
}

export interface AudienceMigrationBatch {
  authority: AudienceMigrationAuthority;
  provider: string;
  sourceReference: string;
  batchKey: string;
  records: AudienceMigrationRecord[];
}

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
    return this.api
      .get<{ lists: CommunicationListResponse[] }>("/v1/communications/lists")
      .then(({ lists }) => ({
        lists: lists.flatMap((list) => {
          const listCollection = list.listCollection ?? list.collection;
          const listId = list.listId ?? list.id;
          if (!listCollection || !listId) return [];
          return [{
            listCollection,
            listId,
            relationType: list.relationType,
            displayName: list.displayName,
          }];
        }),
      }));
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

  confirmAction(token: string): Promise<{
    status: "confirmed";
    relationshipId: string | null;
  }> {
    return this.api.post(
      "/v1/engagement/actions/confirm",
      { token },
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

  adminPreviewAudienceMigration(
    batch: AudienceMigrationBatch,
  ): Promise<AudienceMigrationJob> {
    return this.api.post(
      "/v1/admin/audience-migrations",
      { action: "preview", batch },
    );
  }

  adminApplyAudienceMigration(
    previewId: string,
  ): Promise<AudienceMigrationJob> {
    return this.api.post(
      "/v1/admin/audience-migrations",
      { action: "apply", previewId },
    );
  }

  adminAudienceMigrationJob(
    jobId: string,
  ): Promise<AudienceMigrationJob> {
    return this.api.get(
      `/v1/admin/audience-migrations/${encodeURIComponent(jobId)}`,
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

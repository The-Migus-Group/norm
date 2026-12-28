import type { ApiClient } from "./api-client.js";
import type {
  PersonAggregate,
  PersonPayment,
} from "./relationships.js";

export interface MembershipProfile {
  id: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  status: "pending" | "active" | "expired" | "disabled";
  roles: string[];
  version: number;
}

export interface AccountProfile {
  preferredName: string | null;
  country: string | null;
  employer: string | null;
  primaryAffiliation: string | null;
  state: string | null;
  affiliations: string[];
  /** Compatibility projection of active Jobs Email relationships; read-only. */
  jobBoardEmail: boolean;
  /** Derived from active newsletter relationships; not writable through the profile API. */
  newsletter: boolean;
  /** Opt-in consent to appear in the member directory; `false` until the member opts in. */
  directoryListing: boolean;
  jobTitle: string | null;
  city: string | null;
  bio: string | null;
  globalPrivacyControl: boolean;
  doNotSellOrShare: boolean;
  marketingConsent: boolean;
  deletionRequestedAt: string | null;
}

/**
 * Privacy preference signals. Each is record-only: it is stored on the
 * member's account and returned to them, and is not yet acted on by any
 * sending process.
 */
export interface PrivacyPreferences {
  globalPrivacyControl: boolean;
  doNotSellOrShare: boolean;
  marketingConsent: boolean;
}

export type PrivacyPreferencesUpdate = Partial<PrivacyPreferences>;

export interface AccountState {
  membership: MembershipProfile;
  profile: AccountProfile;
}

export interface SessionPolicy {
  accessTokenSeconds: number;
  refreshTokenSeconds: number;
  browserIdleSeconds: number;
  browserMaxSeconds: number;
  updatedAt?: string;
}

export interface AccountUpdate {
  preferredName?: string | null;
  country?: string | null;
  state?: string | null;
  employer?: string | null;
  primaryAffiliation?: string | null;
  affiliations?: string[];
  /** @deprecated Communication consent is managed through RelationshipsClient. */
  jobBoardEmail?: boolean;
  /** Grants (`true`) or withdraws (`false`) consent to be listed in the member directory. */
  directoryListing?: boolean;
  jobTitle?: string | null;
  city?: string | null;
  bio?: string | null;
  globalPrivacyControl?: boolean;
  doNotSellOrShare?: boolean;
  marketingConsent?: boolean;
}

/**
 * A member's own data as held by the membership API: their membership,
 * application, profile, and privacy preferences.
 *
 * Identity-provider data such as the sign-in email, its verification state,
 * and session history is stored separately and is not part of this export.
 */
export interface AccountExportData {
  exportedAt: string;
  subject: string;
  membership: {
    status: MembershipStatus;
    roles: string[];
    version: number;
    createdAt: string;
    updatedAt: string;
  };
  application: {
    status: "pending" | "approved" | "rejected";
    submittedAt: string;
    updatedAt: string;
    payload: Record<string, unknown>;
  } | null;
  profile: AccountProfile;
  person: Omit<PersonAggregate, "memberships" | "payments"> & {
    payments: Array<Omit<PersonPayment, "reconciliationStatus">>;
  };
}

export interface AdminListOptions {
  limit?: number;
  cursor?: string;
  q?: string;
}

export type MembershipStatus = "pending" | "active" | "expired" | "disabled";

export type NormRole =
  | "member"
  | "delegate_admin"
  | "tenant_admin"
  | "delegate_contact"
  | "tenant_contact";

export interface AdminMemberListOptions extends AdminListOptions {
  status?: MembershipStatus;
  role?: NormRole;
  country?: string;
  state?: string;
}

export interface AdminMemberUpdate {
  status?: MembershipStatus;
  roles?: NormRole[];
  country?: string | null;
  state?: string | null;
  employer?: string | null;
  primaryAffiliation?: string | null;
}

export interface AdminApplicationUpdate {
  firstName?: string;
  lastName?: string;
  country?: string;
  state?: string | null;
  employer?: string | null;
  primaryAffiliation?: string;
}

export interface AdminPage {
  nextCursor: string | null;
}

export interface MemberListOptions {
  limit?: number;
  cursor?: string;
  q?: string;
  country?: string;
  state?: string;
  primaryAffiliation?: string;
}

export interface MemberDirectoryEntry {
  subject: string;
  displayName: string | null;
  country: string | null;
  state: string | null;
  employer: string | null;
  primaryAffiliation: string | null;
  affiliations: string[];
  updatedAt: string;
}

export interface MemberDirectoryPage {
  members: MemberDirectoryEntry[];
  nextCursor: string | null;
  totalCount: number;
}

export interface MemberFacet {
  value: string;
  count: number;
}

export interface MemberFacetPage {
  field: "country";
  values: MemberFacet[];
}

export interface AdminMemberSummary {
  total: number;
  pending: number;
  active: number;
  expired: number;
  disabled: number;
}

export interface AdminMember extends MembershipProfile {
  identityKind: "human" | "shared";
  country: string | null;
  state: string | null;
  employer: string | null;
  primaryAffiliation: string | null;
  deletionRequestedAt: string | null;
  updatedAt: string;
}

export interface AdminApplication {
  id: string;
  subject: string;
  email: string;
  status: "pending" | "approved" | "rejected";
  payload: AdminApplicationPayload;
  createdAt: string;
  updatedAt: string;
}

export interface AdminAuditRecord {
  id: string;
  actorSubject: string;
  action: string;
  targetSubject: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface AdminSession {
  id: string;
  subject: string;
  idpSessionId: string | null;
  membershipVersion: number;
  startedAt: string;
  lastActivityAt: string;
  expiresAt: string;
  createdAt: string;
}

export interface MembershipAccessTokenClaims {
  sub: string;
  membership_id: string | null;
  membership_status: "none" | "pending" | "active" | "expired" | "disabled";
  membership_version: number;
  roles: string[];
  sid: string;
  exp: number;
}

export interface MembershipApplication {
  firstName: string;
  lastName: string;
  email: string;
  country: string;
  state?: string;
  employer?: string;
  primaryAffiliation?: string;
  affiliations?: string[];
  /** @deprecated Ignored for communication consent. Use `jobsEmailRequested`. */
  jobBoardEmail?: boolean;
  /** Requests confirmation for the application newsletter list; it never grants consent. */
  newsletterRequested?: boolean;
  /**
   * Required when `newsletterRequested` is true and the tenant publishes more
   * than one newsletter list.
   */
  newsletterListId?: string;
  newsletterListCollection?: string;
  /** Requests confirmation for a configured Jobs Email list; never grants consent. */
  jobsEmailRequested?: boolean;
  jobsEmailListId?: string;
  jobsEmailListCollection?: string;
  /** Explicit choice to be listed in the member directory once the application is approved. */
  directoryListing: boolean;
  jobTitle?: string;
  city?: string;
  bio?: string;
  termsAccepted: boolean;
  privacyAccepted: boolean;
}

export type AdminApplicationPayload = Omit<MembershipApplication, "email">;

export class MembershipClient {
  constructor(private readonly api: ApiClient) {}

  current(): Promise<MembershipProfile> {
    return this.api.get("/v1/membership/me");
  }

  apply(
    application: MembershipApplication,
  ): Promise<{ id: string; status: "pending" }> {
    return this.api.post("/v1/membership/applications", application, {
      auth: "required",
    });
  }

  account(): Promise<AccountState> {
    return this.api.get("/v1/account/me");
  }

  updateAccount(profile: AccountUpdate): Promise<AccountProfile> {
    return this.api.patch("/v1/account/me", profile);
  }

  /**
   * Records privacy preference signals on the member's own account. Only the
   * supplied preferences are changed; the others keep their stored values.
   */
  updatePrivacy(
    preferences: PrivacyPreferencesUpdate,
  ): Promise<PrivacyPreferences> {
    return this.updateAccount(preferences).then(
      ({ globalPrivacyControl, doNotSellOrShare, marketingConsent }) => ({
        globalPrivacyControl,
        doNotSellOrShare,
        marketingConsent,
      }),
    );
  }

  /** Returns the member's own data held by the membership API. */
  exportData(): Promise<AccountExportData> {
    return this.api.get("/v1/account/me/export");
  }

  requestDeletion(): Promise<{ status: "deletion_requested" }> {
    return this.api.post("/v1/account/me/deletion-request");
  }

  logoutApplicationSession(): Promise<void> {
    return this.api.post("/v1/account/logout");
  }

  sessionPolicy(): Promise<SessionPolicy> {
    return this.api.get("/v1/session-policy");
  }

  members(
    options: MemberListOptions = {},
  ): Promise<MemberDirectoryPage> {
    return this.api.get(`/v1/members${queryString(options)}`);
  }

  memberFacets(field: "country"): Promise<MemberFacetPage> {
    return this.api.get(`/v1/members/facets?field=${field}`);
  }

  adminMemberSummary(): Promise<AdminMemberSummary> {
    return this.api.get("/v1/admin/members/summary");
  }

  updateSessionPolicy(policy: Omit<SessionPolicy, "updatedAt">): Promise<SessionPolicy> {
    return this.api.patch("/v1/admin/session-policy", policy);
  }

  adminMembers(
    options: AdminMemberListOptions = {},
  ): Promise<AdminPage & { members: AdminMember[]; totalCount: number }> {
    return this.api.get(`/v1/admin/members${queryString(options)}`);
  }

  adminUpdateMember(
    subject: string,
    update: AdminMemberUpdate,
  ): Promise<AdminMember> {
    return this.api.patch(`/v1/admin/members/${encodeURIComponent(subject)}`, update);
  }

  adminDeleteMember(subject: string): Promise<void> {
    return this.api.delete(`/v1/admin/members/${encodeURIComponent(subject)}`);
  }

  adminApplications(
    options: AdminListOptions & {
      status?: "pending" | "approved" | "rejected";
    } = {},
  ): Promise<AdminPage & {
    applications: AdminApplication[];
  }> {
    return this.api.get(`/v1/admin/applications${queryString(options)}`);
  }

  adminUpdateApplication(
    id: string,
    status: "approved" | "rejected",
  ): Promise<{ id: string; status: "approved" | "rejected" }> {
    return this.api.post(`/v1/admin/applications/${encodeURIComponent(id)}`, { status });
  }

  adminEditApplication(
    id: string,
    update: AdminApplicationUpdate,
  ): Promise<AdminApplication> {
    return this.api.patch(`/v1/admin/applications/${encodeURIComponent(id)}`, update);
  }

  adminAudit(
    options: AdminListOptions & {
      action?: string;
      targetSubject?: string;
    } = {},
  ): Promise<AdminPage & { audit: AdminAuditRecord[] }> {
    return this.api.get(`/v1/admin/audit${queryString(options)}`);
  }

  adminSessions(
    options: AdminListOptions & { targetSubject?: string } = {},
  ): Promise<AdminPage & { sessions: AdminSession[] }> {
    return this.api.get(`/v1/admin/sessions${queryString(options)}`);
  }

  adminRevokeSession(id: string): Promise<void> {
    return this.api.delete(`/v1/admin/sessions/${encodeURIComponent(id)}`);
  }

  adminCreateIdentity(input: {
    email: string;
    name: string;
    externalId?: string;
    active?: boolean;
  }): Promise<{
    id: string;
    email: string;
    name: string;
    externalId: string | null;
    active: boolean;
  }> {
    return this.api.post("/v1/admin/identities", input);
  }

  adminUpdateIdentity(
    subject: string,
    input: {
      email?: string;
      name?: string;
      active?: boolean;
    },
  ): Promise<{
    id: string;
    email: string;
    name: string;
    externalId: string | null;
    active: boolean;
  }> {
    return this.api.patch(
      `/v1/admin/identities/${encodeURIComponent(subject)}`,
      input,
    );
  }

  adminIdentitySessions(subject: string): Promise<{
    sessions: Array<{
      id: string;
      createdAt: string;
      updatedAt: string;
      expiresAt: string;
    }>;
  }> {
    return this.api.get(
      `/v1/admin/identities/${encodeURIComponent(subject)}/sessions`,
    );
  }

  adminRevokeIdentitySessions(
    subject: string,
  ): Promise<{ revoked: number }> {
    return this.api.delete(
      `/v1/admin/identities/${encodeURIComponent(subject)}/sessions`,
    );
  }

  adminIdentityPasskeys(subject: string): Promise<{
    passkeys: Array<{
      id: string;
      name: string | null;
      deviceType: string | null;
      backedUp: number;
      createdAt: string;
    }>;
  }> {
    return this.api.get(
      `/v1/admin/identities/${encodeURIComponent(subject)}/passkeys`,
    );
  }

  adminRevokeIdentityPasskey(subject: string, id: string): Promise<void> {
    return this.api.delete(
      `/v1/admin/identities/${encodeURIComponent(subject)}/passkeys/${encodeURIComponent(id)}`,
    );
  }
}

function queryString(options: object): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(options) as Array<[string, unknown]>) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }
  const encoded = query.toString();
  return encoded ? `?${encoded}` : "";
}

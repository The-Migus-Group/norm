import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ApiClient } from "./api-client.js";
import {
  RelationshipsClient,
  type PersonPage,
} from "./relationships.js";

interface MockApiClient extends ApiClient {
  get: Mock;
  post: Mock;
  patch: Mock;
  delete: Mock;
}

function mockApi(): MockApiClient {
  return {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  } as unknown as MockApiClient;
}

describe("RelationshipsClient", () => {
  let api: MockApiClient;
  let client: RelationshipsClient;

  beforeEach(() => {
    api = mockApi();
    client = new RelationshipsClient(api);
  });

  it("keeps public newsletter and event enrollment unauthenticated", async () => {
    api.post.mockResolvedValue({ status: "accepted" });
    await client.subscribe({
      email: "person@example.com",
      listId: "weekly",
      consent: true,
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions",
      expect.objectContaining({ consent: true }),
      { auth: "none" },
    );
    await client.unsubscribe({
      email: "person@example.com",
      listId: "weekly",
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions/unsubscribe",
      expect.objectContaining({ listId: "weekly" }),
      { auth: "none" },
    );

    await client.registerForEvent("annual meeting", {
      email: "person@example.com",
      attendeeCount: 2,
      turnstileToken: "token",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/events/annual%20meeting/registrations",
      expect.objectContaining({ attendeeCount: 2 }),
      { auth: "none" },
    );
  });

  it("exposes authenticated person history and admin relationship workflows", async () => {
    api.get.mockResolvedValue({ people: [], totalCount: 0, nextCursor: null });
    api.post.mockResolvedValue({ id: "created" });
    api.patch.mockResolvedValue({ id: "updated" });

    await client.me();
    expect(api.get).toHaveBeenLastCalledWith("/v1/people/me");

    await client.adminList({ relationType: "donor", limit: 10 });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/people?relationType=donor&limit=10",
    );

    await client.adminCreateRelationship("person-1", {
      relationType: "donor",
      entityCollection: "campaigns",
      entityId: "spring-fund",
      status: "active",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/people/person-1/relationships",
      {
        relationType: "donor",
        entityCollection: "campaigns",
        entityId: "spring-fund",
        status: "active",
      },
    );

    await client.adminReconcilePayment("payment-1", {
      personId: "person-1",
    });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/payments/payment-1",
      { personId: "person-1" },
    );
  });

  it("types authenticated newsletter state and lifecycle operations", async () => {
    api.get.mockResolvedValue({
      listId: "weekly",
      listCollection: "newsletters",
      relationshipId: null,
      status: "none",
      updatedAt: null,
    });
    api.post.mockResolvedValue({
      listId: "weekly",
      listCollection: "newsletters",
      relationshipId: "relationship-1",
      status: "pending",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    api.delete.mockResolvedValue({
      listId: "weekly",
      listCollection: "newsletters",
      relationshipId: "relationship-1",
      status: "unsubscribed",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    await client.newsletterState("weekly", { listCollection: "newsletters" });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions/me/weekly?listCollection=newsletters",
    );

    await client.requestNewsletterSubscription("weekly", {
      consentText: "Send me the weekly digest",
      attributes: { source: "settings" },
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions/me/weekly",
      {
        consentText: "Send me the weekly digest",
        attributes: { source: "settings" },
      },
    );

    await client.resendNewsletterConfirmation("weekly");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions/me/weekly/confirmation",
      {},
    );

    await client.withdrawNewsletterSubscription("weekly");
    expect(api.delete).toHaveBeenLastCalledWith(
      "/v1/newsletter/subscriptions/me/weekly",
    );
  });

  it("exposes generic communication and evidence workflows", async () => {
    api.get.mockResolvedValue({});
    api.post.mockResolvedValue({});
    api.patch.mockResolvedValue({});
    api.delete.mockResolvedValue({});

    const reference = {
      listCollection: "communication_lists",
      listId: "jobs",
    };
    await client.communicationLists();
    expect(api.get).toHaveBeenLastCalledWith("/v1/communications/lists");

    await client.communicationState(reference);
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/communications/me/communication_lists/jobs",
    );

    await client.requestCommunicationSubscription(reference, {
      consentText: "Sponsor Jobs Email",
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/communications/me/communication_lists/jobs",
      { consentText: "Sponsor Jobs Email" },
    );

    await client.resendCommunicationConfirmation(reference);
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/communications/me/communication_lists/jobs/confirmation",
      {},
    );

    await client.withdrawCommunicationSubscription(reference);
    expect(api.delete).toHaveBeenLastCalledWith(
      "/v1/communications/me/communication_lists/jobs",
    );

    await client.confirmAction("token", ["relationship-1"]);
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/engagement/actions/confirm",
      { token: "token", selectedRelationshipIds: ["relationship-1"] },
      { auth: "none" },
    );
    await client.confirmAction("legacy-token");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/engagement/actions/confirm",
      { token: "legacy-token" },
      { auth: "none" },
    );
    await client.confirmAction("campaign-token", [], "decline_all");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/engagement/actions/confirm",
      {
        token: "campaign-token",
        selectedRelationshipIds: [],
        selectionIntent: "decline_all",
      },
      { auth: "none" },
    );
    await client.previewAction("token");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/engagement/actions/preview",
      { token: "token" },
      { auth: "none" },
    );

    await client.adminImportEvidence({
      provider: "hubspot",
      sourceReference: "snapshot-1",
      contacts: [{
        externalObjectId: "contact-1",
        email: "candidate@example.com",
        observedAt: "2026-12-01T00:00:00.000Z",
        targetLists: [reference],
      }],
    });
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/evidence-imports",
      expect.objectContaining({ provider: "hubspot" }),
    );

    await client.adminEvidenceImport("job-1");
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/evidence-imports/job-1",
    );
    const communicationEvidence = {
      provider: "hubspot",
      sourceReference: "prepared-snapshot",
      batchKey: "batch-1",
      records: [{
        provider: "hubspot",
        personId: "person-1",
        email: "candidate@example.com",
        observedAt: "2026-12-01T00:00:00.000Z",
        listEvidence: [{
          targetList: reference,
          status: "subscribed" as const,
          observedAt: "2026-12-01T00:00:00.000Z",
        }],
      }],
    };
    await client.adminImportCommunicationEvidence(communicationEvidence);
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communication-evidence-imports",
      communicationEvidence,
    );
    await client.adminReviewEvidence("evidence-1", {
      personId: "person-1",
      decision: "matched",
    });
    expect(api.patch).toHaveBeenLastCalledWith(
      "/v1/admin/evidence/evidence-1/review",
      { personId: "person-1", decision: "matched" },
    );
    await client.adminCommunicationCandidates({ source: "hubspot" });
    await client.adminCommunicationSuppressions({ source: "hubspot" });
    await client.adminCommunicationSummary([reference], "hubspot");
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/communications/summary" +
        `?targetLists=${encodeURIComponent(JSON.stringify([reference]))}` +
        "&source=hubspot",
    );
    await client.adminCommunicationReconciliation({ source: "hubspot" });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconciliation?source=hubspot",
    );
    await client.adminEvidenceImports({ source: "hubspot" });
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/evidence-imports?source=hubspot",
    );

    await client.adminPreviewReconfirmation(["person-1"], [reference]);
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmations",
      {
        action: "preview",
        personIds: ["person-1"],
        targetLists: [reference],
      },
    );

    await client.adminExecuteReconfirmation("preview-1");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmations",
      { action: "execute", previewJobId: "preview-1" },
    );
    await client.adminReconfirmation("job-1");
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmations/job-1",
    );
    await client.adminRetryReconfirmation("job-1");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmations/job-1/retry",
      {},
    );
    const campaignSelection = {
      source: "hubspot",
      targetLists: [reference],
    };
    await client.adminPreviewReconfirmationCampaign(campaignSelection);
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "preview", selection: campaignSelection },
    );
    await client.adminExecuteReconfirmationCampaign("campaign-1");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmation-campaigns",
      { action: "execute", previewId: "campaign-1" },
    );
    await client.adminReconfirmationCampaign("campaign-1");
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmation-campaigns/campaign-1",
    );
    await client.adminRetryReconfirmationCampaign("campaign-1");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmation-campaigns/campaign-1/retry",
      {},
    );
    await client.adminCancelReconfirmationCampaign("campaign-1");
    expect(api.post).toHaveBeenLastCalledWith(
      "/v1/admin/communications/reconfirmation-campaigns/campaign-1/cancel",
      {},
    );

    await client.adminCommunicationExport(reference);
    expect(api.get).toHaveBeenLastCalledWith(
      "/v1/admin/communications/exports" +
        "?listCollection=communication_lists&listId=jobs&relationStatus=active",
    );
  });

  it("pages, expands, and deduplicates verified subscriber emails", async () => {
    api.get
      .mockResolvedValueOnce({
        people: [{
          id: "person-1",
          emails: [{ email: "one@example.com" }],
        }, {
          id: "person-2",
          emails: [{ email: "duplicate@example.com" }],
        }],
        totalCount: 3,
        nextCursor: "next",
      })
      .mockResolvedValueOnce({
        people: [{
          id: "person-3",
          emails: [
            { email: "duplicate@example.com" },
            { email: "two@example.com" },
          ],
        }],
        totalCount: 3,
        nextCursor: null,
      });

    await expect(client.adminVerifiedEmails({
      relationType: "newsletter_subscriber",
      relationStatus: "active",
      entityCollection: "newsletters",
      entityId: "weekly",
      limit: 2,
    })).resolves.toEqual([
      "one@example.com",
      "duplicate@example.com",
      "two@example.com",
    ]);
    expect(api.get).toHaveBeenNthCalledWith(
      1,
      "/v1/admin/people?relationType=newsletter_subscriber" +
        "&relationStatus=active&entityCollection=newsletters" +
        "&entityId=weekly&limit=2&personStatus=active" +
        "&emailStatus=verified&include=emails",
    );
    expect(api.get).toHaveBeenNthCalledWith(
      2,
      "/v1/admin/people?relationType=newsletter_subscriber" +
        "&relationStatus=active&entityCollection=newsletters" +
        "&entityId=weekly&limit=2&personStatus=active" +
        "&emailStatus=verified&include=emails&cursor=next",
    );
  });

  it("does not yield a page with a repeated cursor", async () => {
    api.get
        .mockResolvedValueOnce({
          people: [{ id: "person-1" }],
          totalCount: 2,
          nextCursor: "repeated",
        })
        .mockResolvedValueOnce({
          people: [{ id: "person-2" }],
          totalCount: 2,
          nextCursor: "repeated",
        });
    const pages: PersonPage[] = [];
    const consume = async () => {
        for await (const page of client.adminListPages()) pages.push(page);
    };

    await expect(consume()).rejects.toThrow(
        "Person list returned a repeated pagination cursor",
    );
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ nextCursor: "repeated" });
  });
});

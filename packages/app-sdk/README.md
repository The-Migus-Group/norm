# Norm application SDK

`@the-migus-group/norm-sdk` is the browser-side boundary for authentication and tenant
application APIs.

It provides:

- a typed JSON API client with DPoP-bound token attachment and explicit errors;
- an OIDC public-client flow using authorization code and PKCE `S256`;
- a temporary Supabase token-provider adapter;
- a typed membership client;
- a typed person, relationship, and payment client;
- a typed generic-collection client for public, member, and admin projections.
- a single OIDC resource access token containing a membership snapshot and
  membership-version invalidation;
- generated tenant API metadata, Copilot instructions, and an admin skill.

Application components must not import Supabase, call a provider URL, or use a
database credential. New backend capabilities belong behind this client.

For a public or SSR collection loader, construct `ApiClient` without a token
provider. To intentionally force the public projection even when a member token
is available, pass `auth: "none"` to the list call:

```ts
const entities = new EntitiesClient(
  new ApiClient({ baseUrl: apiOrigin }),
);
const page = await entities.list<Job>("jobs", {
  status: "published",
  sort: "data.closes",
  filters: { "data.workMode": "remote" },
  auth: "none",
});
```

`EntitiesClient.create()`, `update()`, and `delete()` use the administrator
mutation contract. `update()` and `delete()` accept an optional expected entity
version, which is sent as `If-Match` and maps a concurrent update to the API
client's `precondition_failed` error.

## Install

The release archive is a self-contained npm package with compiled JavaScript
and declarations:

```bash
pnpm add ./norm-sdk-X.Y.Z.tar.gz
```

Replace `X.Y.Z` with the version in the verified release manifest. The package
has no runtime dependency on Norm deployment tooling.

From source:

```bash
pnpm --filter @the-migus-group/norm-sdk build
```

## Security model

The SDK implements a public OIDC browser client with no client secret:

- state and PKCE verifier values are scoped to a short-lived authorization
  attempt and removed after callback validation;
- the callback nonce is validated against a signature-checked ES256 ID token;
- DPoP proofs use a non-extractable ES256 private key persisted through
  IndexedDB, with exact method, normalized URL, token-hash, and unique-jti
  binding;
- access and refresh tokens are scoped to `sessionStorage`;
- concurrent refreshes are deduplicated and refresh-token rotation is
  preserved;
- logout revokes the refresh grant, clears access/refresh token storage, and
  retains only an exact-state pending end-session record (optionally with the
  ID-token hint); `completeLogout()` validates the returned state before
  clearing that record. Application logout also revokes the server-owned app
  session;
- the OIDC resource token carries the membership snapshot and remains the only
  protected-resource access token;
- the Cloudflare resource server locally verifies JWT signatures and DPoP,
  enforces server-owned idle/max limits, checks current membership version, and
  performs membership and role checks on every protected operation.

This requires normal browser-application controls: a strict content security
policy, dependency review, short access-token lifetimes, no privileged browser
data, and no token values in telemetry or persistent storage.

## Account and session APIs

`MembershipClient` exposes account and session operations:

- `account()` for the current profile/membership;
- `updateAccount()` for profile and privacy preferences, including the
  `directoryListing` consent flag; communication relationships use the generic
  relationship client;
- `updatePrivacy()` for the `globalPrivacyControl`, `doNotSellOrShare`, and
  `marketingConsent` signals on the member's own account;
- `exportData()` for the member's own data held by the membership API;
- `requestDeletion()` for deletion-request review;
- `sessionPolicy()` for tenant browser/session limits;
- `members()` for the directory of active members who consented to be listed;
- `updateSessionPolicy()` for tenant administrators;
- member/application admin methods for delegated operator workflows.
- cursor-paginated members, applications, audit records, and sessions;
- server-side member filtering by status, role, country, and state;
- member profile correction, application detail correction, and
  tenant-admin member deletion;
- identity creation/update, session revocation, and passkey administration;
- SCIM-focused endpoint metadata for service-to-service integrations.

## Contact APIs

`ContactClient` exposes:

- `subjects()` and `submit()` for the public, Turnstile-protected form;
- `adminRoutes()` for tenant-admin recipient inspection;
- `adminUpdateRoute()` for custom subject routing or reset to active tenant
  administrators.

Contact submissions are accepted asynchronously. The visitor message is held in
the tenant outbox only until delivery and retention cleanup.

## Person and relationship APIs

`RelationshipsClient` exposes the lifecycle that is intentionally separate
from membership authorization:

- `subscribe()` for a Turnstile-protected newsletter opt-in;
- `unsubscribe()` for a generic, email-confirmed withdrawal;
- `newsletterState()` for the authenticated caller's state on one list;
- `requestNewsletterSubscription()` and `resendNewsletterConfirmation()` for
  authenticated, private confirmation actions;
- `withdrawNewsletterSubscription()` for an immediate list-specific withdrawal;
- `communicationLists()`, `communicationState()`,
  `requestCommunicationSubscription()`, and
  `withdrawCommunicationSubscription()` for configured Newsletter, Jobs
  Email, or tenant-defined communication entities;
- `registerForEvent()` for a public event registration;
- `previewAction()` and `confirmAction()` for safe list choices and the signed
  email confirmation action, including explicit multi-list
  `update_preferences`/`decline_all` intent;
- `me()` for the authenticated person's emails, relationships, memberships,
  and payments;
- admin person query/create, identifier, relationship, state-transition, and
  merge operations;
- payment query and explicit tenant-admin reconciliation.
- provider-neutral list-scoped evidence import, candidate/suppression review,
  reconciliation summaries, immutable server-selected campaign previews,
  asynchronous execution, progress, retry, and independent recipient exports
  for administrators.

Events, newsletter lists, campaigns, sponsorship packages, and other objects
use `EntitiesClient`. Relationships refer to those collection IDs, so an
integration can add a new object type without changing the person schema:

```ts
const api = new ApiClient({ baseUrl: apiOrigin });
const relationships = new RelationshipsClient(api);

await relationships.subscribe({
  email,
  listId,
  consent: true,
  turnstileToken,
});

await relationships.requestNewsletterSubscription(listId, {
  consentText: "Send me the weekly digest",
});
const state = await relationships.newsletterState(listId);
await relationships.withdrawNewsletterSubscription(listId);

const jobsList = {
  listCollection: "communication_lists",
  listId: "sponsor-jobs-email",
};
await relationships.requestCommunicationSubscription(jobsList, {
  consentText: "Send me Sponsor Jobs Email",
});
const jobsState = await relationships.communicationState(jobsList);

await relationships.registerForEvent(eventId, {
  email,
  attendeeCount: 2,
  turnstileToken,
});

const mailingList = await relationships.adminVerifiedEmails({
  relationType: "newsletter_subscriber",
  relationStatus: "active",
  entityCollection: "newsletters",
  entityId: "weekly",
});
```

These authenticated newsletter methods use the signed-in identity's verified
email and do not require active membership. Their confirmation actions remain
private; the SDK never receives action tokens. `marketingConsent`, GPC,
`jobBoardEmail`, and membership state do not grant or withdraw list consent.
`jobBoardEmail` remains a derived compatibility value in `AccountProfile`; use
the communication-list methods for new behavior.

Admin communication imports submit normalized evidence, not provider
credentials. The provider-neutral `adminImportCommunicationEvidence()` contract
accepts reviewed `personId` mappings and independent evidence for each list.
The legacy `adminImportEvidence()` HubSpot adapter remains compatible.
Unverified-email proposals require review and never merge people automatically.
Only `active` relationships with verified emails are included in
`adminCommunicationExport()`.

Use `adminPreviewReconfirmationCampaign()` with a source and list selection to
create an immutable server-side snapshot. A tenant administrator starts it
with `adminExecuteReconfirmationCampaign()`; scheduled processing creates
bounded batches through the existing action and outbox infrastructure.
While it is previewing or running, a tenant administrator stops it with
`adminCancelReconfirmationCampaign()`; repeated cancellation or cancellation
after completion, failure or expiry returns a conflict.
Recipients confirm selected relationships with `confirmAction(token, ids,
"update_preferences")` or explicitly use `decline_all`.

`adminVerifiedEmails()` follows every person-page cursor, expands emails in the
same admin list request, keeps active people and verified addresses, and
deduplicates addresses before returning them. For other transformations,
`adminList()` accepts the same relationship, person-state, and email-state
filters, while `adminListPages()` exposes the same bounded page primitive as an
async iterator:

```ts
for await (const page of relationships.adminListPages({
  relationType: "event_attendee",
  relationStatus: "registered",
  entityCollection: "events",
  entityId: eventId,
  include: "emails",
})) {
  // Project or transform this page without issuing per-person aggregate reads.
}
```

Create the client stack with an explicit API resource:

```ts
const oidc = new OidcBrowserClient({
  issuer,
  clientId,
  redirectUri,
  resource: apiOrigin,
});
const api = new ApiClient({
  baseUrl: apiOrigin,
  getAccessToken: oidc.getAccessToken,
  getDpopProof: (method, url, token) =>
    oidc.createDpopProof(method, url, token),
});
```

## Popup sign-in

Embedded hosts such as preview iframes cannot navigate themselves to the
identity provider. `signIn()` accepts a popup mode that opens the
authorization request in a top-level popup window; the popup is first-party to
the issuer, so framing restrictions and cookie partitioning do not apply and
passkeys work normally.

```ts
const oidc = new OidcBrowserClient({ issuer, clientId, redirectUri, resource });

// Sign-in click handler:
await oidc.signIn(returnTo, { mode: "popup" });
```

The callback route rendered inside the popup uses the standalone relay instead
of the full callback page. It forwards only the public authorization-response
fields (`code`, `state`, `error`) to the opener through `postMessage` with an
exact-origin target, then closes the popup:

```ts
import { createPopupCallbackRelay } from "@the-migus-group/norm-sdk";

createPopupCallbackRelay();
```

The opener performs the code exchange and token storage through the normal
`handleCallback()` validation; token material never crosses `postMessage`.
`signIn()` in popup mode resolves after the opener-side exchange completes and
rejects when the popup is blocked or closed before completing. Only one popup
sign-in may run per client at a time. The exact `redirect_uri` origin must be
registered with the identity provider exactly as in the redirect flow.

Ordinary active members can manage their own profile and request deletion.
Browser idle and maximum lifetimes are tenant-admin policy. OIDC access-token
and refresh-token lifetimes remain IdP deployment policy and cannot be changed
through the membership API.

## Membership-application sign-in

A "become a member" button is still a normal OIDC authorization-code sign-in,
but it can be labeled. Pass `intent: "membership"` to `signIn()` and the
identity provider's sign-in page, confirmation interstitial, and magic-link
email all use membership-application copy ("Continue your application")
instead of plain sign-in copy, so the applicant can tell which flow a link
belongs to:

```ts
await oidc.signIn("/apply", { intent: "membership" });
```

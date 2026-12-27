# People and relationships

Norm treats an authenticated user, a membership, and a person in the tenant's
relationship system as different records with a controlled link between them.
This preserves a person's subscriptions, event history, donations, sponsorships,
and payments as membership or login state changes.

## Ninety-second mental model

The shortest accurate description is:

> Norm has one tenant-owned record for the human, separate records for ways to
> prove or identify that human, and many time-bounded relationships from that
> human to tenant entities.

An IdP user, a member, a subscriber, an attendee, a donor, and a sponsor are
therefore not competing representations of the same person. They answer
different questions:

| Question | Authority | Example |
| --- | --- | --- |
| Can this browser authenticate? | IdP user/session | `person@example.com` has an OIDC subject |
| Can this authenticated subject use member-only application features? | `membership` and roles | active member with the `member` role |
| Who is this across forms, imports, systems, and years? | `person` | a stable internal human ID |
| Does this email prove ownership of an inbox? | `person_email` | verified or unverified |
| What events, lists, campaigns, or packages involve the person? | `person_relationship` | attendee, donor, sponsor, subscriber |
| What thing is the person related to? | `norm_entity` | event, newsletter list, campaign |
| Did money move through a provider? | `payment_record` | Stripe payment and amount |

```mermaid
flowchart LR
  subgraph IDP["Identity plane: IdP D1"]
    U["IdP user\nOIDC subject"]
    S["Session / token"]
  end

  subgraph API["Application plane: API D1"]
    P["person\ncanonical human"]
    E["person_email\nproof of inbox"]
    I["person_identifier\nexternal IDs"]
    M["membership\napplication access"]
    R["person_relationship\nbusiness role/state"]
    O["norm_entity\nevent/list/campaign/package"]
    X["payment_record\nprovider payment"]
  end

  U -->|stable subject| I
  S -->|verified identity claims| I
  E --> P
  I --> P
  I -. "idp subject is joined to" .-> M
  P --> R
  O --> R
  P --> X
  R --> X
```

The important arrows are **not inheritance arrows**. A donor does not become a
subtype of member, and a subscriber does not need a user account. They are
independent records linked to the same canonical person.

## The four axes

The model has four independent axes: the human, proof of identity, participation
in tenant entities, and financial activity.

### Person

`person` is the tenant-scoped canonical human record. It can exist before the
person has an authenticated account and can continue to exist after membership
expires, is disabled, or is removed. A person can hold tenant-owned attributes,
but relation-specific data belongs on a relationship instead.

An unverified contact and a verified contact can therefore share the same
lifecycle:

1. a public form creates or reuses a person;
2. an email action verifies control of the address;
3. an IdP login links the verified address and OIDC subject;
4. a membership application adds authorization state;
5. member status can later expire, disable, or be removed without deleting the
   person's other relations.

The explicit person status records `active`, `merged`, `suppressed`, or
`erased`. Membership status remains in `membership`; it is never inferred from
the person status.

### Email and identifiers

`person_email` stores normalized email addresses and separately tracks
`unverified`, `verified`, `suppressed`, and `merged` states. A verified digest
has at most one owner per tenant. Unverified email alone is not enough to merge
two people or expose existing data.

`person_identifier` maps a person to stable external identifiers, including:

- the Norm IdP subject (`idp`);
- Stripe customers (`stripe_customer`);
- CRM contact IDs;
- directory or agent integration identifiers.

Identifier ownership is unique by tenant, namespace, and external ID. A proof
such as a verified email or IdP token can resolve the correct person. A
free-form CRM import cannot claim the `idp` namespace through the admin API.

### Entities and relationships

Tenant collections remain the object side of the model. Events, newsletter
lists, campaigns, membership terms, sponsorship packages, organizations, and
other integration objects are `norm_entity` records. A `person_relationship`
connects a person to one of those entities:

```text
person -- relation_type + state + attributes --> norm_entity
```

Examples:

| Relation type | Entity collection | Example state |
| --- | --- | --- |
| `newsletter_subscriber` | `newsletters` | `pending`, `active`, `unsubscribed` |
| `event_attendee` | `events` | `pending`, `registered`, `waitlisted`, `attended` |
| `donor` | `campaigns` | `active` |
| `sponsor` | `sponsorships` or `events` | `pledged`, `active`, `complete` |
| `organization_contact` | `organizations` | `active`, `former` |

The relation type and state are lower-case integration slugs. Structured
relation attributes hold workflow-specific data. The entity schema stays
responsible for object-specific fields, while the relationship stays
responsible for the person's participation in that object.

Each relationship transition is recorded in `person_relationship_event`.
Agents and workflows can therefore query current state and reconstruct why it
changed.

### Payments

`payment_record` maps a provider payment to:

- a person, when one can be resolved;
- a relationship, when the payment funds or registers for one;
- the provider's customer and payment IDs;
- amount, currency, state, and provider event references.

No card number or raw Stripe payload is stored. Unresolved payments remain
`unmatched` with only allowlisted reference data, rather than being attached to
the wrong person.

## Schema at a glance

Most records answer one narrow question. That separation is what keeps the
design flexible when a new workflow appears.

| Record | Primary question | Stable dimensions | Does not decide |
| --- | --- | --- | --- |
| `person` | Which human is this? | ID, tenant, display name, general attributes | Authentication or membership permission |
| `person_email` | Which addresses are associated with the human, and which are verified? | person, normalized email, digest, verification status | Which messages a person consented to receive |
| `person_identifier` | Which external system IDs refer to this human? | namespace, external ID, verification time | Access rights inside Norm |
| `membership` | Does the OIDC subject have member roles or privileges? | subject, status, roles, version | Donor, subscriber, attendee, or sponsor status |
| `member_profile` | What self-service member profile and preferences are recorded? | subject, profile fields, directory/privacy choices | Whether the human exists outside membership |
| `norm_entity` | What tenant object participates in a workflow? | collection, ID, JSON data, publication state | Whether a particular person participates |
| `person_relationship` | How does one human participate in one entity? | person, relation type, entity, state, source, dates, attributes | Login or application authorization |
| `person_relationship_event` | What changed on a relationship, when, and why? | from/to state, action, actor, attributes | Current membership status |
| `person_action` | Is this one-time email proof still valid and unused? | person, email, purpose, target state, expiry | Durable consent by itself |
| `person_evidence` | What did an external provider or migration report, without treating it as consent? | provider, object, evidence kind, observation, fingerprint, review state | Relationship activation |
| `person_import_job` | Which provider evidence batch completed, duplicated, or failed? | provider, counts, protected source reference, audit time | Raw provider credentials or contact payloads |
| `person_email_deliverability` | What was the latest delivery outcome for this contact email? | status, source, last outcome time, provider reference | Identity verification or consent |
| `audience_migration_job` | Which reviewed package was previewed or applied? | package ID/hash, batch key, counts, applied state | Consent without the reviewed package authority |
| `payment_record` | Which provider payment exists and how is it reconciled? | provider IDs, amount, currency, status, person, relationship | Whether a donor is a member |
| `payment_event` | Has this provider event already been processed? | provider, provider event ID | Person identity |

```mermaid
erDiagram
  PERSON ||--o{ PERSON_EMAIL : has
  PERSON ||--o{ PERSON_IDENTIFIER : has
  PERSON ||--o{ PERSON_RELATIONSHIP : participates
  NORM_ENTITY ||--o{ PERSON_RELATIONSHIP : is_target
  PERSON_RELATIONSHIP ||--o{ PERSON_RELATIONSHIP_EVENT : produces
  PERSON_EMAIL ||--o{ PERSON_ACTION : proves
  PERSON_RELATIONSHIP o|--o{ PERSON_ACTION : confirms
  PERSON ||--o{ PAYMENT_RECORD : may_own
  PERSON_RELATIONSHIP o|--o{ PAYMENT_RECORD : may_fund
  PAYMENT_RECORD ||--o{ PAYMENT_EVENT : derived_from
  PERSON ||--o{ PERSON_MERGE : target_or_source
```

The diagram is conceptual. The application owns the consistency and tenant
checks through parameterized queries; it does not rely on broad cascading
foreign keys across the identity and application databases.

### The relationship tuple

The core extension point is this conceptual tuple:

```text
(person, relation type, entity collection, entity ID)
```

Norm currently enforces uniqueness on:

```text
(issuer, personId, relationType, entityCollection, entityId)
```

That gives one current relationship per person, relationship vocabulary, and
entity. The row can then carry:

- a workflow `status`;
- structured `attributesJson`;
- a provenance `source`;
- an optional provider/import `externalId`;
- optional start/end dates;
- an incrementing version;
- a link to a replacement row after a merge, when needed.

This means a person can simultaneously have:

- three newsletter relationships to three lists;
- two event-attendee relationships to two events;
- a donor relationship to one campaign;
- a sponsor relationship to one event;
- an organization-contact relationship to an organization;
- multiple payment records, each optionally attached to one relationship.

None of those possibilities requires a new database table.

### Where each field belongs

When extending Norm, place data on the narrowest stable layer:

| If the fact describes... | Put it on... | Example |
| --- | --- | --- |
| The human generally | `person.attributesJson` | preferred communication name |
| A specific address | `person_email` | verified alternate email |
| A system-specific identity | `person_identifier` | CRM contact ID, Stripe customer ID |
| The event/list/campaign/package itself | `norm_entity.data` | event date, campaign goal, sponsor package benefits |
| This person's participation in that object | `person_relationship.attributesJson` | ticket class, attendee count, pledge term, consent wording |
| A state change | `person_relationship_event` | `waitlisted` to `registered` |
| A signed email proof | `person_action` | confirm registration, cancel newsletter relationship |
| A payment transaction | `payment_record` | amount, currency, provider payment ID |

A useful test is: **would this fact still be true if the relationship ended?**

- If yes, it probably belongs to the person or entity.
- If no, it probably belongs to the relationship.

## State is layered, not mutually exclusive

The same human can carry several unrelated states at once. One state must
not be used as a shortcut for another.

| Layer | Example states | Meaning | Change mechanism |
| --- | --- | --- | --- |
| Person | `active`, `merged`, `suppressed`, `erased` | Canonical-person record status | merge, suppression, or a future erasure workflow |
| Email | `unverified`, `verified`, `suppressed`, `merged` | Inbox proof and email record lifecycle | signed action or verified IdP claim |
| Membership | `pending`, `active`, `expired`, `disabled` | Norm application authorization | membership application and administration |
| Relationship | tenant workflow slug, such as `pending`, `registered`, `attended`, `unsubscribed` | Participation in one entity | public action or administrative/integration transition |
| Payment reconciliation | `matched`, `unmatched`, `ignored` | Whether a provider payment is attached safely | deterministic mapping or tenant-admin reconciliation |

Some combinations are normal:

| Person | Email | Membership | Relationship | Why this is valid |
| --- | --- | --- | --- | --- |
| Active | Unverified | None | `newsletter_subscriber: pending` | Email ownership has not yet been proved |
| Active | Verified | None | `event_attendee: registered` | A person can attend without an account or membership |
| Active | Verified | None | `donor: active` | A donor relationship does not grant application access |
| Active | Verified | Active | `sponsor: pledged` | Membership and sponsorship happen to coexist |
| Active | Verified | Expired | `event_attendee: attended` and `donor: active` | Membership loss does not erase history |
| Merged | Mixed | May be linked through identifiers | Preserved on aggregate | The source record points to a canonical target |

This is the crucial difference from a role/subtype model:

```mermaid
flowchart LR
  P["one person"] --> A["newsletter_subscriber -> weekly list"]
  P --> B["event_attendee -> annual meeting"]
  P --> C["donor -> spring campaign"]
  P --> D["sponsor -> gala package"]
  P -. "optional" .-> I["IdP subject"]
  I -. "optional" .-> M["active membership"]
```

Removing or expiring the membership edge does not remove `A`, `B`, `C`, or `D`.

## Merging and lifecycle

An anonymous contact can be upgraded without recreating its relations:

```text
unverified email
  -> verified email action
  -> canonical person
  -> OIDC subject identifier
  -> membership authorization record
  -> active / expired / disabled membership
```

The relationship records do not move backward or disappear. They remain part
of the person history after a membership ends. A second identity can join the
same person only through a unique verified identifier or an explicit audited
administrator merge.

```mermaid
flowchart TD
  A["Public contact form\nor CRM/agent import"] --> B["Person + person_email\nstatus: unverified"]
  B --> C{"Inbox or IdP\nproof arrives?"}
  C -- "No" --> D["Keep pending or unverified relation"]
  C -- "Yes: one-time action" --> E["person_email\nstatus: verified"]
  C -- "Yes: OIDC subject + verified email" --> F["person_identifier\nnamespace: idp"]
  E --> F
  F --> G["Optional membership application"]
  G --> H{"Review"}
  H -- "Approved" --> I["membership: active"]
  I --> J["membership: expired / disabled"]
  J --> K["Person and relations remain"]
  I --> L["Membership/profile deletion"]
  L --> M["IdP identifier superseded"]
  M --> K
```

### Resolution rules

When a workflow presents an email or identifier, the system resolves as
narrowly as possible:

```mermaid
flowchart TD
  Q["Incoming email or identifier"] --> A{"Active exact external identifier?"}
  A -- "Yes" --> P["Use its canonical person"]
  A -- "No" --> B{"Existing active person email?"}
  B -- "Verified" --> V["Treat it as a proof-backed candidate"]
  B -- "Unverified" --> U["Reuse for the same pending/contact workflow\nbut do not expose existing data"]
  B -- "None" --> N["Create a new person + email"]
  V --> C{"Is an IdP or signed action proving ownership?"}
  C -- "Yes" --> P
  C -- "No" --> D["Do not merge from email text alone"]
  U --> E{"Later proof arrives?"}
  E -- "Yes" --> C
  E -- "No" --> D
```

This distinction is intentional:

- a repeated public form submission can reuse an existing contact;
- a generic response cannot reveal whether that contact already exists;
- verified email ownership can trigger a safe join;
- an IdP subject is a first-class identifier;
- an administrator can resolve ambiguous cases with an audited merge.

### Merge model

An administrator merge:

1. resolves both IDs to their canonical person;
2. moves non-conflicting emails, identifiers, actions, payments, and
   relationships;
3. preserves duplicate source rows where needed;
4. marks the source person `merged`;
5. records a `person_merge` audit entry.

The source row is retained. Data is never silently discarded to make two
records look like one.

```mermaid
flowchart LR
  A["Source person\nstatus: active"] -->|merge request| C["merge validation"]
  B["Target person\nstatus: active"] --> C
  C --> D["Non-conflicting values move to target"]
  C --> E["Duplicate relationship is merged and source row linked"]
  C --> F["Payments and pending actions point to target"]
  C --> G["Source becomes merged\nmergedIntoId -> target"]
  C --> H["person_merge audit record"]
  D --> R["One canonical aggregate"]
  E --> R
  F --> R
  G --> R
  H --> R
```

When a merge finds the same relationship on both people, the target
relationship keeps one current identity and the duplicate source relationship
is retained with a `supersededById`. That preserves provenance and lets an
operator explain why the aggregate contains only one current row.

## Front-end workflows

### Newsletter opt-in

```mermaid
sequenceDiagram
  actor Visitor
  participant Site
  participant API as Member/relationship API
  participant D1 as Application D1
  participant IdP as IdP email worker

  Visitor->>Site: Submit email, list, consent, Turnstile
  Site->>API: POST /v1/newsletter/subscriptions
  API->>API: Validate body, origin, rate limit, Turnstile
  API->>D1: Reuse/create person and email
  API->>D1: Upsert pending newsletter_subscriber relation
  API->>D1: Create one-time action and outbox row
  API-->>Site: 202 accepted
  API->>IdP: Typed person-action email
  IdP-->>Visitor: Confirmation link
  Visitor->>Site: Open confirmation page
  Site->>API: POST /v1/engagement/actions/confirm
  API->>API: Verify HMAC, expiry, and unused state
  API->>D1: Mark email verified
  API->>D1: Atomically consume action
  API->>D1: Transition relation to active
  API-->>Site: 200 confirmed
```

The request creates **business intent**, not authorization:

```text
person
  + person_email(unverified)
  + newsletter_subscriber(pending -> active)
  + person_action(confirm_relationship)
```

It does not create:

- an IdP user;
- an OIDC session;
- a membership;
- a member role.

For a new list relationship, an already verified address still receives a
fresh confirmation. Existing proof of inbox control is not treated as new
consent. Requesting a list that is already `active` is idempotent and does not
create another relationship or send a duplicate action.

An authenticated identity has the same list-specific lifecycle without
Turnstile: it can read its state, request a pending relationship, resend the
private confirmation, or withdraw immediately. Those operations do not
require active membership, so a pending applicant or a lapsed member keeps
control of newsletter consent.

A membership application's optional `newsletterRequested: true` is only a
request for this same pending relationship. Approval never consumes the action
or changes the relationship to `active`; only the signed email confirmation
does. The account-level `member_profile.newsletter` Boolean is a read-only
projection of any active newsletter relationship, not an input or consent
registry.

### Newsletter unsubscribe

Unsubscribe deliberately uses the same proof pattern:

```mermaid
sequenceDiagram
  actor Subscriber
  participant API as Member/relationship API
  participant D1 as Application D1
  participant IdP as IdP email worker

  Subscriber->>API: POST unsubscribe with email, optional list, Turnstile
  API-->>Subscriber: 202 accepted
  API->>D1: Look up verified owner without exposing existence
  API->>D1: Create cancel action for each matching active relation
  API->>IdP: Typed cancellation email
  IdP-->>Subscriber: Confirm-cancellation link
  Subscriber->>API: Confirm signed action
  API->>D1: Atomically consume action
  API->>D1: Transition relation to unsubscribed
```

The initial response is identical whether the address has one subscription,
many subscriptions, or none. After confirmation, only the selected
`newsletter_subscriber` relationships change. Attendee, donor, sponsor, and
member data remains intact.

### Event registration

Event registration uses the same graph:

```mermaid
sequenceDiagram
  actor Guest
  participant Site
  participant API as Member/relationship API
  participant D1 as Application D1

  Guest->>Site: Email, name, attendee count, registration details
  Site->>API: POST /v1/events/{eventId}/registrations
  API->>D1: Require published event entity
  API->>D1: Reuse/create person and email
  API->>D1: Upsert event_attendee(pending)
  API->>D1: Create email confirmation action
  API-->>Site: 202 accepted
  Guest->>API: Confirm action
  API->>D1: Transition event_attendee to registered
```

The event itself remains in `norm_entity`:

```json
{
  "collection": "events",
  "id": "annual-meeting-2027",
  "data": {
    "title": "Annual Meeting",
    "startsAt": "2027-05-10T18:00:00Z",
    "capacity": 250,
    "registrationOpen": true
  }
}
```

The guest-specific facts live on the relationship:

```json
{
  "relationType": "event_attendee",
  "entityCollection": "events",
  "entityId": "annual-meeting-2027",
  "status": "registered",
  "attributes": {
    "attendeeCount": 2,
    "organization": "Example Cooperative",
    "ticketClass": "general"
  }
}
```

Later workflow transitions can move the same relationship to values such as
`waitlisted`, `cancelled`, `checked_in`, `attended`, or `no_show`. Those states
are tenant vocabulary, not separate person types.

### What happens if login occurs first

If the IdP verifies the address before the pending email action is consumed,
Norm links the IdP subject to the existing person and consumes pending
confirmation actions for the same email. The event or subscription relationship
keeps its original ID, source, entity, and history.

The public submission endpoints:

- require Turnstile;
- are IP and workflow rate limited;
- bound the request body;
- return a generic acceptance;
- never reveal whether an email or relationship already exists;
- do not create an IdP user or membership;
- require a published entity for the target list or event.

The confirmation endpoint is also rate limited and one-time, but returns only
the confirmation outcome and optional relationship ID—not the person's profile
or other history.

## Administrative and agent workflows

Delegates can query and create people, external identifiers, and entity
relationships. Tenant administrators can merge people and reconcile payments.
The SDK exposes these operations through `RelationshipsClient`.

```mermaid
flowchart LR
  Agent["Agent or integration"] --> E["EntitiesClient\ncreate/read object"]
  Agent --> R["RelationshipsClient\nresolve person + create relation"]
  Agent --> P["Person identifiers\nCRM, Stripe, directory, IdP"]
  R --> E
  R --> V{"Email proof required?"}
  V -- "Public consent/action" --> A["Signed person action"]
  V -- "Administrative/import relation" --> D["Audited admin relation"]
  P --> R
```

### Typical agent workflow

For a new integration:

1. find or create the target entity using `EntitiesClient`;
2. resolve the person by email or provider identifier;
3. create or update a relationship;
4. attach provider identifiers rather than copying provider IDs into names;
5. attach payments to the person and, when known, the relationship;
6. query by relation type, entity, state, and attributes for CRM-style lists.

Example segmentation questions become normal graph queries:

| Question | What an integration uses |
| --- | --- |
| Who is actively subscribed to a specific list? | `relationType = newsletter_subscriber`, target list ID, `status = active` |
| Who is registered for the annual meeting but has not checked in? | `event_attendee` relationship for the event, status in `registered` or `waitlisted` |
| Which active sponsors also belong to a particular organization? | `sponsor` relationships plus `organization_contact` relationships |
| Which donors are also expired members? | donor relationships plus live membership status through the person's `idp` identifier |
| Which Stripe payments remain unresolved? | `reconciliationStatus = unmatched` |
| Which records came from a CRM import and still need proof? | relationship `source`, identifier namespace, and unverified email state |

This is intentionally not a second CRM with a fixed set of tables for donors,
attendees, and sponsors. Those are vocabulary and state on the same graph.

### Designing a new workflow

Use this decision table before adding a new relation type:

| Design question | Recommended approach |
| --- | --- |
| Is the thing reusable across people? | Make it a `norm_entity` |
| Is the fact specific to one person's participation? | Put it on `person_relationship` |
| Does the workflow need a list of states? | Define tenant-consistent lowercase state slugs |
| Does email ownership need to be proved? | Create a `person_action` and confirm it |
| Does another system already assign an ID? | Store it in `person_identifier` or the relationship `externalId` |
| Will an operator need to explain a transition? | Use an action label; the relationship event records from/to state |
| Does money move? | Store provider payment data and reconcile to a person/relationship |
| Is this really authorization? | Keep it in membership/roles, not in the person relationship |

The result is a small stable schema with tenant-specific behavior around it.

## Worked user stories

The following stories demonstrate different shapes of the same model. They
describe capabilities supported by the implemented foundation; tenant agents
and workflows can add vocabularies and objects without changing the database.

### 1. A subscriber who never wants an account

**As Maya, I want weekly policy updates without joining the organization.**

Maya submits the weekly-list form. Norm creates:

```text
person(Maya)
  -> person_email(unverified)
  -> person_relationship(newsletter_subscriber, weekly-list, pending)
```

Maya confirms the email and the relation becomes `active`. There is no IdP
user, no membership application, and no application session. She can later
unsubscribe through a second confirmation action without affecting any other
record.

**Flexibility highlighted:** public CRM relationships do not imply login.

### 2. An attendee who later becomes a member

**As Sam, I want to register for the annual meeting today and become a member
next month.**

Sam registers while unauthenticated. The annual-meeting entity has an
`event_attendee` relationship in `pending`, then `registered`, state. When Sam
later signs in with the same verified email, Norm links the IdP subject to the
existing person. The membership application then creates authorization state
on that same identity.

After approval:

```text
person(Sam)
  -> event_attendee(annual meeting: registered)
  -> newsletter_subscriber(weekly list: active)
  -> idp subject
  -> membership(active)
```

**Flexibility highlighted:** identity is added later without replacing prior
event or newsletter history.

### 3. A member whose membership expires

**As Priya, I want my event, donor, and sponsorship history retained when my
annual membership ends.**

Priya's membership changes from `active` to `expired`. The OIDC entitlement no
longer grants member-only access, but the person remains active and the
independent relations remain:

```text
membership: expired
event_attendee: attended
donor: active
sponsor: complete
```

If Priya renews, the membership becomes active again. Norm does not need to
recreate or rediscover her donation, attendance, or sponsor history.

**Flexibility highlighted:** authorization can move backward without erasing
the business graph.

### 4. Two imports describe one human

**As an operator, I need to merge a public-form contact with an imported CRM
record without losing either history.**

One person has an event registration from a public form. Another has a CRM
identifier and donation relationship imported by an agent. A tenant
administrator reviews the evidence and merges the source person into the
target.

The aggregate now contains both relationships and the two provenance sources.
Duplicate relationships are linked with `supersededById`, the source person is
marked `merged`, and `person_merge` records who performed the action and why.

**Flexibility highlighted:** merge is a controlled graph operation, not a
destructive row replacement.

### 5. An organization is sponsored through a human contact

**As an executive director, I need to record that Acme sponsors the gala while
keeping Jordan as the human relationship manager.**

The workflow can define three objects:

```mermaid
flowchart LR
  J["person: Jordan"] -->|organization_contact| O["organization: Acme"]
  J -->|sponsor_contact| S["sponsorship: Acme gala package"]
  X["payment: Stripe"] -->|relationshipId| S
```

The organization entity holds organization-level data. The sponsorship entity
holds term, level, benefits, dates, and organization reference. Jordan's
relationships identify the human contact and make the sponsorship actionable.
If Jordan leaves Acme, a replacement contact can be linked without rewriting
the company, sponsorship, or payment records.

**Flexibility highlighted:** people and organizations remain distinct, while
their relationships compose into a CRM workflow.

### 6. A donor pays before the organization knows who they are

**As a donor, I want to complete Stripe checkout without waiting for an
operator to add me manually.**

The site includes `norm_relationship_id` for the campaign and
`norm_payment_type=donation`. Stripe sends a signed webhook. Norm verifies and
deduplicates it, creates a payment record, and maps the relationship to its
person when the reference is present.

If the checkout lacked a safe identifier, the payment remains `unmatched`
instead of guessing from receipt text. An operator later reconciles it to the
correct person and campaign relationship.

**Flexibility highlighted:** financial records are never lost just because
identity evidence arrives later.

### 7. One person follows several lists

**As an advocate, I want policy alerts and event announcements but not
fundraising emails.**

Each list is its own `norm_entity`. The person has independent
`newsletter_subscriber` relationships:

| List entity | Consent | Current state |
| --- | --- | --- |
| policy alerts | confirmed | `active` |
| event announcements | confirmed | `active` |
| fundraising | never requested | no relationship |

Unsubscribing from event announcements changes only that relationship. It does
not change policy alerts, event attendance, membership, or donation history.

**Flexibility highlighted:** consent is list-specific, not a single
person-level marketing switch.

### 8. An event moves through an operational lifecycle

**As an event coordinator, I need to manage waitlist, registration, check-in,
and attendance without creating new user types.**

One relationship starts as `pending`, becomes `registered`, may move to
`waitlisted` or `cancelled`, and finally records `checked_in`, `attended`, or
`no_show`. Every transition is recorded with an action and attributes.

The event capacity and dates stay on the event entity; the person's ticket
class, party size, and check-in detail stay on that person's relationship.

**Flexibility highlighted:** one generic relationship supports an evolving
workflow state machine.

### 9. An agent imports CRM history safely

**As an integration agent, I want to import a CRM export without granting
login, assigning membership, or fabricating email verification.**

The agent:

1. creates a person;
2. creates an email as `unverified`;
3. adds the CRM ID under a dedicated identifier namespace;
4. creates typed relationships for campaigns, events, and organizations;
5. keeps the import batch/source in relationship and entity provenance.

Later, a signed confirmation or IdP login may prove an address and promote it
to verified. The imported relations stay attached to the same canonical person.

**Flexibility highlighted:** integration data and proof of identity evolve
independently.

### 10. A director builds a cross-program segment

**As a director, I want a list of active members who are also current donors,
without maintaining another spreadsheet.**

An agent or operator queries active donor relationships and joins the
canonical people to membership through the `idp` identifier. Another query can
filter to an event, organization, campaign, or payment period. No `member_donor`
table or combined role is needed.

**Flexibility highlighted:** segments emerge from relationships rather than
from ever-growing subtype columns.

## Stripe

Stripe sends signed events to `POST /webhooks/stripe`. The Worker verifies the
`Stripe-Signature` header over the exact request body and keeps event IDs for
idempotency.

```mermaid
sequenceDiagram
  actor User
  participant Site
  participant Stripe
  participant API as Norm API
  participant D1 as Application D1

  Site->>Stripe: Create checkout/payment with Norm metadata
  User->>Stripe: Complete payment
  Stripe->>API: Signed webhook event
  API->>API: Verify signature, timestamp, body size
  API->>D1: Deduplicate provider event ID
  API->>D1: Resolve person and relationship
  alt Safe mapping found
    API->>D1: payment_record(reconciliationStatus: matched)
  else No safe mapping
    API->>D1: payment_record(reconciliationStatus: unmatched)
  end
  API-->>Stripe: 200 accepted
```

### Mapping priority

The current mapping priority is:

| Priority | Evidence | Result |
| --- | --- | --- |
| 1 | `metadata.norm_person_id` | Resolve the canonical person |
| 2 | `metadata.norm_relationship_id` | Resolve the relationship, then its person |
| 3 | active `stripe_customer` identifier | Resolve a previously mapped Stripe customer |
| 4 | verified Norm email | Resolve only if the email was already verified |
| 5 | tenant-admin reconciliation | Attach later after operator review |

When creating a Checkout Session or PaymentIntent, integrations should include:

- `norm_person_id`;
- `norm_relationship_id`, when the payment belongs to an event, campaign, or
  sponsorship;
- `norm_payment_type`, such as `donation`, `sponsorship`, or `event_fee`;
- the Stripe customer ID after it is mapped to the person.

An unmatched provider event is accepted and retained. It is not assigned from
receipt email alone unless that email was already verified in Norm.

The system also stores a mapping method, so downstream reporting can answer:

- which payments arrived with explicit Norm metadata;
- which used a Stripe customer identifier;
- which matched a verified email;
- which required administrator reconciliation.

### Payment-to-program examples

| Use case | Entity | Relationship | Payment type |
| --- | --- | --- | --- |
| Annual appeal | campaign entity | `donor` relation | `donation` |
| Gala sponsorship | sponsorship package entity | `sponsor` relation | `sponsorship` |
| Paid event ticket | event entity | `event_attendee` relation | `event_fee` |
| Membership dues | membership term entity, if modeled | optional membership-support relation | `membership_fee` |

Membership dues do not become a membership merely because Stripe reports a
successful payment. The financial record is evidence for a workflow; the
workflow may then perform the required membership transition under its own
authorization rules.

## What is fixed and what is extensible

This boundary is important for both engineering and tenant design.

| Area | Fixed by Norm today | Extensible through configuration or workflow |
| --- | --- | --- |
| Canonical human | `person`, tenant scope, merge status | General person attributes |
| Email proof | verification states and one-time action model | New purposes that reuse the action mechanism |
| Authentication | IdP user/OIDC subject | Multiple external identifier namespaces |
| Membership | existing membership states, roles, and authorization | Renewal/donor-to-member workflow policy |
| Objects | `norm_entity` collection model | Events, lists, campaigns, sponsorship packages, organizations, and more |
| Relationship shape | person/type/entity tuple, state, attributes, history | Relation names, state vocabulary, relationship attributes |
| Public workflows | newsletter subscribe/unsubscribe and event registration | New routes can compose the same person/action/relationship primitives |
| Payments | inbound Stripe webhook, idempotency, mapping, reconciliation | Checkout metadata policy and tenant business workflows |
| Communication | configured entities, list relationships, signed actions, evidence and import jobs | Tenant relation types, list collections, provider adapters, and delivery content |
| Erasure | membership identity deletion and superseded IdP identifier exist | Full canonical-person anonymization/erasure workflow |

The generic relation model is the foundation. It does not mean every possible
workflow has already been automated. For example:

- Norm stores and exposes relationship transitions, but a specific event
  workflow must decide what `waitlisted` means and when it changes;
- Norm ingests Stripe webhooks, but it does not currently create Stripe
  products, prices, or Checkout Sessions;
- Norm records donor and sponsor relations, but it does not contain a hard-coded
  fundraising ledger or tax-receipt engine;
- a tenant can model organizations as entities, but Norm does not collapse a
  company and its human contacts into one identity.

That distinction keeps the core system broad without pretending that every
tenant policy is universal.

## Invariants that must not drift

Every extension should preserve these rules:

1. **A person is not an account.** Person existence never grants sign-in or
   member access.
2. **A relationship is not a role.** Attendee, donor, sponsor, and subscriber
   states do not enter the authorization role set.
3. **A payment is not proof of identity.** Stripe metadata and verified
   identifiers are mapping evidence, not authentication.
4. **A verified address is not fresh consent.** A new relationship to a list
   still requires its own consent/action workflow.
5. **An import is untrusted until stated otherwise.** Imported email and
   external IDs do not silently acquire verification.
6. **Uncertainty is retained, not guessed.** Unmatched payments and ambiguous
   people stay unresolved for an operator.
7. **State changes are history.** Current relation state is accompanied by an
   event trail.
8. **Membership deletion is not people deletion.** Authorization data can be
   removed while unrelated relation history remains.
9. **Entity references are durable.** A purged entity cannot be referenced by
   an existing person relationship.
10. **Secrets and raw provider payloads stay out.** Track references and
    allowlisted diagnostics, not reusable tokens or sensitive request bodies.

## Privacy and retention

The person graph is separate from authorization and does not grant access.
Deleting a membership or erasing its IdP identity supersedes the `idp`
identifier and preserves unrelated consent, attendance, payment, and CRM
history. A future explicit person erasure workflow must:

- record the erasure request;
- anonymize or delete unnecessary PII;
- retain only legally required financial and audit references;
- not expose provider identifiers in client errors or logs.

No tenant IDs, issuer domains, callback origins, Stripe secrets, Turnstile
secrets, action-token secrets, or account-specific entity data belong in
tracked source.

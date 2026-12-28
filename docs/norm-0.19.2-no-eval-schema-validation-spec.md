# Norm 0.19.2 patch specification: audiences route and legacy corpus hardening

Target patch release: `v0.19.2` (patch: no breaking SDK changes, no new
routes). The initial 0.19.1 fix (Ajv meta-schema hardening plus the
communications listing skip) proved insufficient in production; this
specification supersedes the runtime behavior sections of the superseded
0.19.1 draft (git history) and records the true root cause found by
reproducing the failure in local workerd.

## Incident escalation (2026-12-27/28)

Release `v0.19.1` shipped the meta-schema workaround described earlier. The
page failed again with the same user-visible message, and Workers Logs
recorded a *different* generated failure — this time compiling the real
`newsletters` collection schema, not Ajv's meta-schema:

```text
POST /v1/collections/newsletters → error
entity_schema_configuration_invalid
Error compiling schema, function code:
  const schema0 = scope.schema[0]; const func0 = scope.func[0];
  return function validate0(data, …) { … }   // the tenant schema, inlined
```

A minimal worker (`new Ajv().compile(sameSchema)`) served by `wrangler dev`
locally reproduced it decisively in real workerd:

```text
EvalError: Code generation from strings disallowed for this context
```

## True root cause

`ajv.compile()` performs runtime code generation through `new Function`
([`packages/member-api/src/collections.ts`](../packages/member-api/src/collections.ts),
the only Ajv call site in Norm). The deployed WiD member API worker context
disallows code generation from strings, so *every* entity create/update
against a schema-carrying collection threw before any schema logic ran. The
meta-schema failure from 0.19.1 was the first symptom to surface; removing it
just unmasked the same underlying restriction on the tenant schema itself.
Compilation succeeds in Node and in unit tests (which run in Node), which is
why the suite was green while production failed.

The Cloudflare restriction applies to this worker's execution context; it is
not a tunable of the worker and not caused by the schema content.

## Required fix (contract) — replace runtime compilation with interpretation

Collection schemas come from the trusted tenant manifest
(`ENTITY_COLLECTIONS_JSON`), and every deployed schema uses a small closed
JSON-Schema vocabulary:

`type` (including union arrays like `["string","null"]`), `required`,
`properties`, `const`, `enum`, `minLength`, `minItems`,
`additionalProperties`, `items`.

Therefore `validateEntityData` must not use Ajv at all. It now interprets
that subset directly with plain conditionals:

1. `assertSupportedKeywords` — any keyword outside the supported set raises
   `SchemaConfigurationError` (loud, maps to `503`), preventing silent
   permissiveness if the manifest starts using a keyword the interpreter
   would ignore.
2. Scalar checks (`scalarChecks`): `type` (union arrays included), `const`,
   `enum`, `minLength`, `minItems`. A scalar violation short-circuits the
   node.
3. `validateItems` and `validateProperties` recurse into the matching
   subschemas, collecting violations in a shared list; parent validity combines
   child results.
4. `validateEntityData` distinguishes outcomes:
   - `SchemaConfigurationError` → logs
     `entity_schema_configuration_invalid` and throws
     `Error("Collection schema is invalid")` → `503` (route unusable, deploy
     must be corrected);
   - collected data violations → logs `entity_schema_validation_failed`
     with up to five violation messages, returns `false` → `422 invalid_record`.
   - no violations → `true`.

Ajv remains an unused dependency candidate: remove it from
`packages/member-api/package.json` if `pnpm knip` flags it after this change.

### Regression expectations carried from 0.19.1

- Legacy corpus rows (collection `lists` without
  `communication.relationType`) are skipped by
  `parseCommunicationList`, so `GET /v1/communications/lists` and the
  `/admin/newsletter` page work against production data.
- The `$schema` manifest mutation test remains meaningful: the interpreter
  deletes `$schema` and ignores it, so a schema declaring a meta-schema still
  validates entities normally.

## Verification gates (all passing on the working tree)

```powershell
pnpm --filter @the-migus-group/norm-api exec vitest run   # 11 files / 159 tests
pnpm --filter @the-migus-group/norm-sdk exec vitest run    # 7 files / 55 tests
pnpm typecheck                                             # three workspaces
pnpm quality:check                                         # 24 legacy groups unchanged
pnpm --filter @the-migus-group/norm-api build
pnpm verify                                                # before push/PR
```

### workerd proof (required re-verification before release)

The harness used for the proof is intentionally deleted after use; to
re-verify, recreate it in minutes:

1. Temporarily create `packages/member-api/ajvtest.worker.ts` wrapping
   `createApp({ verifier })` with a test verifier returning an active
   tenant-admin identity for any bearer subject.
2. Temporarily create `packages/member-api/wrangler.ajvtest.json` pointing
   `main` at that worker with the deployed `newsletters` schema in
   `ENTITY_COLLECTIONS_JSON` and a local D1 binding; apply
   `migrations/*.sql` locally and seed one active tenant-admin membership.
3. `pnpm exec wrangler dev --config wrangler.ajvtest.json --port 8899 --local`
   and assert with `curl`:
   - valid entity create → `201 Created`;
   - `relationType` outside the schema's `const` → `422 invalid_record`;
   - `name` shorter than `minLength` → `422 invalid_record`;
   - `GET …/newsletters?status=published` → `200` with the created entity.
4. Confirm the logs never contain
   `Code generation from strings disallowed` and delete both harness files
   plus `.wrangler/` afterwards.

Do not deploy 0.19.2 until step 3 passes; that step is the only faithful
reproduction of the production runtime.

## Final release and deployment

Supersedes the earlier "Release and deployment" section; bumping to
`0.19.2`:

1. Bump `version` in the root and affected package manifests; satisfy
   `pnpm release:check`.
2. `pnpm verify` end-to-end.
3. Tag `v0.19.2` via the reviewed release flow.
4. Deploy **staging** with the WiD caller using confirmation
   `wid/staging/deploy/release`; the `confirmation` input must be that exact
   literal phrase — a release tag in that field is rejected with
   `confirmation-required` (observed on run 52221550082).
5. Verify `staging-login.womeninidentity.org/healthz` reports `0.19.2` and
   `staging.womeninidentity.org/admin/newsletter` renders the audience
   overview.
6. Deploy **production** with confirmation `wid/production/deploy/release`;
   verify `login.womeninidentity.org/healthz` reports `0.19.2`.
7. Post-deploy production checks:
   - `GET /v1/communications/lists` (authenticated admin) → `200`, listing
     only routable audiences (the legacy `lists` row excluded);
   - `/admin/newsletter` renders the audience overview instead of the
     "temporarily unavailable" error;
   - create a scratch draft entity in a schema-carrying collection (or
     exercise any existing admin flow that writes an entity) and confirm it
     no longer returns `503 service_unavailable`.
8. If any check fails, roll back with `rollback-worker.yml` using the last
   known-good Worker version ID and re-open this specification.

## Explicitly out of scope for 0.19.2

Unchanged from the 0.19.1 specification: the `lists` corpus adoption
decision (manifest data, not a code defect), the vendored SDK re-sync rule,
and any reintroduction of meta-validation (which would require an explicit
opt-in plus an integration test in a code-generation-capable context).

## Incident summary

On 2026-12-27, after the WiD production deploy of Norm 0.19.0, the member
application page **Email audiences** (`/admin/newsletter`,
`wid/womeninidentity.org`) failed for a signed-in tenant administrator with
the frontend catch-all message:

> This audience tool is temporarily unavailable. No additional change has
> been confirmed.

Workers Logs (WID account `f6b743b466264c6d584b07bdf155e63d`, script
`wid-member-api-production`, version `d7671682-27a2-491c-b515-5a88dc887fa1`,
2026-12-27T20:13:46.882 EST) recorded the exact failure chain for
`POST /v1/collections/newsletters`:

```text
entity_schema_configuration_invalid            (error level)
member_api_failure → service_unavailable (503)
Error compiling schema, function code:
  const schema2 = scope.schema[2]; const schema1 = scope.schema[1];
  return function validate1(data, …) { …
    schemaPath:"#/definitions/nonNegativeInteger/type",
    keyword:"type", params:{type:"integer"}, message:"must be integer" … }
```

A second, independent failure sat on the same page load:
`GET /v1/communications/lists` returned `503 service_unavailable` because a
legacy corpus entity row in production D1 broke the route's row mapping.

## Root causes

### 1. Ajv meta-schema compilation fails inside the Workers runtime

`validateEntityData` in
[`packages/member-api/src/collections.ts`](../packages/member-api/src/collections.ts)
constructed `new Ajv({ allErrors: false, strict: false,
validateFormats: false })` and called `ajv.compile(definition.schema)`.

With those defaults, Ajv first compiles its bundled draft-07 meta-schema; the
generated `validate1` for the meta-schema's `nonNegativeInteger` definition
is exactly the code recorded in the incident log (the `scope.schema[1]` /
`scope.schema[2]` scope refs come from
`inlineRefSchema` in Ajv's `$ref` vocabulary registering each ref target as a
schema scope value). That meta-schema compile succeeds in Node with the same
version catalog (`ajv 8.20.0`) but throws inside the deployed workerd
isolate, so *every* entity create/update on a schema-carrying collection
returned `503`.

Reproduction notes for the implementing agent:

- All eight deployed collection schemas (`companies`, `events`, `lists`,
  `newsletters`, `communication_lists`, `campaigns`, `membership_plans`,
  `sponsorships`) compile cleanly in Node with the deployed Ajv version and
  the deployed `ENTITY_COLLECTIONS_JSON`, so the schema content is not the
  defect.
- The failing compiled subject is Ajv's own
  `dist/refs/json-schema-draft-07.json`; the `nonNegativeInteger` /
  `nonNegativeIntegerDefault0` chains in the incident log match that file,
  not any tenant manifest schema.
- Trigger path: a schema that carries `$schema` (or any meta-validation)
  makes Ajv walk the meta-schema at `compile()`.

### 2. The generic communications listing throws on legacy corpus rows

`listCommunicationLists` in
[`packages/member-api/src/communications.ts`](../packages/member-api/src/communications.ts)
selected every published entity whose collection is `newsletters` **or**
whose data carries `$.communication.relationType`, then mapped with
`toCommunicationList`, which threw `CommunicationNotFoundError` for any row
that does not fit the generic envelope.

Production D1 (`wid-member-api-production`,
`15b9fb5f-73a4-47ba-aaa0-4da181ffd32d`) contains a published `lists` entity:

```text
id           entity_05a58c7292269f8e47710687
data         {"name":"WID members newsletter",
              "slug":"wid-general-members-list",
              "source":"all-members_2026_11_10_10_32.csv",
              "legacyState":"stale_2026_11_10_projection"}
```

with `1,306` `newsletter_subscriber: pending` and `38` `unsubscribed`
`person_relationship` rows referencing it (`2026` SilkStart migration
corpus). The query selected it via `collection = 'newsletters' OR … OR`-style
broad match, `toCommunicationList` threw on its missing
`communication.relationType`, and because the route registered
`/v1/communications/lists` **without a `try/catch` mapping**, the exception
surfaced as `503` through the worker-level failure handler.

## Required fix (contract)

### Fix A — collections schema compilation is deterministic

In `validateEntityData`:

1. Compile a detached deep copy of the definition schema.
2. Delete `$schema` from the copy so Ajv never meta-validates the compiled
   subject (removes the runtime dependency on the meta-schema compile).
3. Construct Ajv with `meta: false` in addition to the existing options
   (`allErrors: false`, `strict: false`, `validateFormats: false`).

Failure semantics remain unchanged: compile errors still log
`entity_schema_configuration_invalid` with the error name and still throw
`Error("Collection schema is invalid")`, which maps to `503` through the
worker-level handler. Schemas that are genuinely invalid must keep failing
loudly; only the *meta-schema* dependency is removed.

### Fix B — the communications listing skips non-communication rows

In `communications.ts`:

1. Replace `toCommunicationList` with `parseCommunicationList(row)` that
   returns `CommunicationList | null`:
   - malformed or non-object JSON → `null`;
   - no valid `communication.relationType` and collection ≠ `newsletters` →
     `null` (legacy corpus rows are not routable audiences);
   - a parsed relation type that does not end in `_subscriber` → `null`.
2. `listCommunicationLists` filters the mapped rows through `parseCommunicationList`
   and returns only the surviving rows. A single legacy row can no longer
   break the whole listing route.
3. `requireCommunicationList` (the single-list lookup used by the member
   state/request/withdraw routes) must keep `404 communication_not_found`
   for a parsed `null` row — legacy rows are not valid single-list targets.

Do not change response contracts, status codes, or route paths. Do not delete
or rewrite the `lists` corpus entity, its relationships, or the SilkStart
provenance; production evidence remains recoverable per
[`docs/wid-authoritative-audience-migration-spec.md`](./wid-authoritative-audience-migration-spec.md).

## Required regression tests

Added in this change; keep both when adjusting the implementation:

1. In
   [`packages/member-api/src/communications.spec.ts`](../packages/member-api/src/communications.spec.ts)
   — `lists communication audiences while skipping legacy corpus entities`:
   publish a valid `communication_lists` row **and** a published legacy
   `lists` row carrying only `name`/`slug`/`legacyState`; assert
   `GET /v1/communications/lists` returns `200` with exactly the valid row.
2. In
   [`packages/member-api/src/collections.spec.ts`](../packages/member-api/src/collections.spec.ts)
   — inside `validates schemas and restricts archive and purge operations`:
   mutate the `jobs` collection schema in-memory to carry
   `"$schema": "http://json-schema.org/draft-07/schema#"` and assert the
   entity create still returns `201`. The test mutates the module-level
   `collectionConfig` object and restores it in a `finally` block; the added
   `entity_created` audit row is asserted in the test's existing audit-list
   expectation.

## Verification gates

```powershell
pnpm --filter @the-migus-group/norm-api exec vitest run   # full member-api suite
pnpm typecheck                                             # three workspaces
pnpm --filter @the-migus-group/norm-api build              # produce worker bundle
`pnpm verify`                                                # before push/PR
```

Superseded status snapshot (0.19.1 draft): member-api 157 tests, three
workspaces typecheck, build passing. The current working tree reports
159 member-api tests and 55 SDK tests with `pnpm quality:check` passing.

## Release and deployment (0.19.1 original — superseded)

1. Bump `version` in the root `package.json` to `0.19.1` and satisfy
   `pnpm release:check` (update
   [`.release-please-manifest.json`](../.release-please-manifest.json) and
   package manifests the same way prior patch releases did, e.g. the `0.14.0`
   → `0.14.1` bump).
2. Run `pnpm verify` end-to-end before opening the release PR.
3. Tag `v0.19.1` through the release process used for prior patch tags
   (release-please or the reviewed manual tag flow — match the history of
   `v0.13.0`/`v0.14.1` in `git tag --list`).
4. Deploy to **staging** first with the WiD tenant caller
   (`wid/staging/deploy/release` confirmation in
   `Actions → Deploy Women in Identity services`), verify
   `staging-login.womeninidentity.org/healthz` reports `0.19.1`, and repeat
   the page-level check on `staging.womeninidentity.org/admin/newsletter`.
5. Deploy to **production** with the same caller and the
   `wid/production/deploy/release` confirmation; verify
   `login.womeninidentity.org/healthz` reports `0.19.1`.
6. Post-deploy production verification:
   - `GET /v1/communications/lists` (with an authenticated admin session)
     returns `200` and lists the valid communication lists only;
   - `/admin/newsletter` renders the audience overview (no "need setup"
     warning caused by a legacy row);
   - the entity create path still returns `201` for a schema-carrying
     collection (create a scratch draft entity in a non-customer collection,
     or verify via the existing members/admin flows).
7. If any production check fails, roll back with
   [`rollback-worker.yml`](../.github/rollback-worker.yml) using the
   last known-good Worker version ID and re-open this spec.

## Local verification without a deploy

A workspace agent can reproduce the production defect and confirm the fix by
fetching the live deployed collection config and compiling every schema with
the deployed Ajv version:

```powershell
# Fetch the deployed ENTITY_COLLECTIONS_JSON (Cloudflare API, profile wid)
curl.exe -sS `
  "https://api.cloudflare.com/client/v4/accounts/f6b743b466264c6d584b07bdf155e63d/workers/scripts/wid-member-api-production/settings" `
  -H "Authorization: Bearer <wrangler-profile-token>"
# Then, inside packages/member-api (Ajv 8.20.0 via the catalog):
#   new Ajv({ allErrors:false, strict:false, validateFormats:false, meta:false })
#   …compile each schema — all eight compile.
# Without meta:false the meta-schema compile is the incident's failing path in workerd.
```

The production D1 evidence queries for the legacy row:

```sql
-- wid-member-api-production
SELECT id, status, dataJson FROM norm_entity WHERE collection = 'lists';
SELECT entityCollection, relationType, status, COUNT(*) AS count
  FROM person_relationship
 GROUP BY entityCollection, relationType, status;
```

## Explicitly out of scope for 0.19.1

These are pre-existing observations recorded during diagnosis, kept out of
this patch to keep it small and safe. Handle them in follow-up work with
their own review:

- The production `newsletters`/`communication_lists` collections exist in
  `ENTITY_COLLECTIONS_JSON` but contain **no entities**; the configured
  audience entity lives in legacy collection `lists`. Until the corpus row is
  adopted (add `communication.relationType` to its data) or the frontend
  audience resolver accepts `listCollection: "lists"`, `resolveCommunicationAudiences`
  will still report "Monthly Newsletter has not been configured" on a fresh
  visitor's `ensureCommunicationAudiences` path. This is a data/manifest
  decision, not a code defect introduced by 0.19.0.
- The frontend vendored `src/lib/norm-app-sdk/` in the WiD repositories was
  hand-edited at one point during diagnosis and then restored via
  `sync:norm-sdk` from `@the-migus-group/norm-sdk`; `SDK_VERSION.json`
  verifies clean. Do not re-vendor without running that script.
- The `workerd`-only failure of Ajv's meta-schema compile has no local Node
  reproduction; the fix removes the dependency rather than papering over
  workerd. If a future Norm change reintroduces meta-validation, gate it
  behind an explicit opt-in with its own integration test.

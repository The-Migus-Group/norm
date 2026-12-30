# Norm v1 security and verification review

Review date: 2026-12-29

Scope: the proposed v1 design in `docs/specs/v1`, including the member API
baseline, IdP epoch scripts, v0 data mapping, payment ledger, relationship
authorization, and organization-sponsored entitlements.

Disposition: **release-blocked**. The first independent review found nine
concrete blockers; all nine were fixed in the proposal. The follow-up review
found the remaining issues below. The proposal has not been applied or
deployed.

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence |
| --- | --- | --- | --- | --- | --- |
| 1 | 🟠 HIGH | `packages/member-api/src/auth.ts` and `docs/specs/v1` | 104-143, 312-315 | A disabled IdP identity can continue using a still-valid DPoP resource token because protected requests do not recheck identity/session disablement. | 9/10 |
| 2 | 🟠 HIGH | `docs/specs/v1/member-api-baseline.sql` | 234-235, 588-593 | Malformed, non-canonical timestamps are compared lexically and can make a relationship or grant effective indefinitely. | 10/10 |
| 3 | 🟠 HIGH | `docs/specs/v1/member-api-baseline.sql` | 443, 455-465 | SQLite `INTEGER` affinity accepts fractional `amountMinor` values, allowing non-integer monetary ledger entries. | 10/10 |
| 4 | 🟠 HIGH | `docs/specs/v1/member-api-baseline.sql` | 684-692, 1285-1303 | A dormant stored role can become active after an account moves from an ineffective membership to an effective destination without explicit regrant. | 10/10 |
| 5 | 🟡 MEDIUM | `docs/specs/v1/data-model.md` | 280-282, 906-908 | The proposed entitlement response disagrees on `account_kind` versus `kind`, creating an incompatible IdP/SDK contract risk. | 10/10 |
| 6 | ⚪ LOW | `docs/specs/v1/data-model.md` and member baseline | 532, 1531 | The documented `billing_contact` relationship does not match the executable `company_billing_contact` vocabulary. | 10/10 |
| 7 | ⚪ LOW | `docs/specs/v1/data-model.md` and member baseline | 157, 480-485 | Preference actions are mentioned in the design, but SQL permits only `confirm_relationship` and `cancel_relationship`. | 10/10 |
| 8 | ⚪ LOW | `docs/specs/v1/data-model.md` | 59 | Published schema counts do not match the worktree and are therefore misleading review evidence. | 10/10 |
| 9 | 🟠 HIGH | `docs/specs/v1/idp-cutover.sql` | 9-34 | The Step B guard checks a trigger's name and table but not its structure; a same-named no-op trigger could permit destructive cutover. | 9/10 |

## Required remediations

1. Propagate IdP disablement into fail-closed member authorization, or perform
   an identity/session status check before protected authorization. Add an
   issued-token, disable, admin-request adversarial test.
2. Constrain timestamps to canonical UTC text and enforce `endsAt > startsAt`
   where both values are present. Reject malformed, fractional, offset,
   abbreviated, and lexically ordered-but-invalid values.
3. Require `typeof(amountMinor) = 'integer'`. Test fractional values, numeric
   text, overflow, event signs, and provider mismatch.
4. Require effective membership at both source and destination before moving a
   role-bearing account, or delete dormant roles before movement and require
   explicit regrant.
5. Select `account_kind` as the canonical internal field and update all
   prose, parser, SDK type, and tests.
6. Select one contact relation name and use it consistently in documentation,
   registry, ETL, and tests.
7. Remove the unsupported preference-action claim or implement it as a
   reviewed action type with matching policy and tests.
8. Generate schema statistics through a checked validation command instead of
   relying on hand-maintained counts.
9. Add an executable structural-fingerprint preflight with a pinned expected
   fingerprint, exact invocation, fail-on-drift behavior, and a malicious
   same-named no-op trigger test.

## Release evidence still required

The following are Critical-route release gates:

- an executable proposal-aware `node:sqlite`/D1 schema harness;
- end-to-end disabled-user, role-move, malformed-date, and event-tampering
  tests;
- sponsorship authorization and cross-tenant negative tests;
- operator entitlement contract and SDK compatibility tests;
- IdP Step A, Step B, fingerprint preflight, rerun guard, and rollback tests
  using the exact documented commands;
- a frozen v0 export ETL rehearsal with row-level gate reports and privacy-safe
  ambiguity output;
- full parity for entitlements, communication relationships, organizations,
  sponsorship-derived access, payments, sessions, replay keys, and search;
- session-delta and rollback-delta tests; and
- a disposable remote D1 rehearsal before any production operation.

## Validation performed

- `git --no-pager diff --check` passed.
- `pnpm verify` passed.
- Both SQL baselines applied to `node:sqlite` with foreign keys enabled.
- `PRAGMA integrity_check` passed.
- `PRAGMA foreign_key_check` returned no rows.
- Focused adversarial checks reproduced the reviewers' trust-boundary
  scenarios and verified the original nine fixes in the proposal.
- Split IdP Step A, Step B, rerun failure, and rollback were replayed.

No remote D1 mutation, frozen-export ETL, or production deployment was
performed.

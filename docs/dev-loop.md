# Local dev, test, and commit loop

This is the fast inner loop for working on Norm. `pnpm verify` remains the
complete pre-push/PR validation command; the lanes below run the same gates
individually so you can iterate quickly.

## Daily loop

| Task | Command | Runtime |
| ---- | ---- | ---- |
| One package's unit tests (watch) | `pnpm --filter @the-migus-group/norm-idp test -- watch` or `pnpm --filter @the-migus-group/norm-api exec vitest` | seconds |
| One package's unit tests + coverage gate | `pnpm --filter @the-migus-group/norm-idp test:coverage` | ~35 s (idp), <5 s (others) |
| Risk-tiered grouped unit pass | `pnpm test:groups --tier=core` | ~30 s |
| Everything except the soak groups | `pnpm test:groups --skip-groups=api-communications` | ~60 s |
| IdP worker protocol suite (Miniflare) + coverage gate | `pnpm test:integration` | ~60 s |
| Everything CI runs on a PR | `pnpm verify` | ~6 min |
| Browser e2e (OIDC roundtrip) | `pnpm e2e` | ~2 min |

## Coverage is enforced, not advisory

Every vitest lane carries thresholds in its config:

- `packages/idp/vitest.config.ts` — unit lane; global floors plus a per-file
  minimum so new modules cannot land without a spec. Worker-centric modules
  (`worker.ts`, `auth.ts`, `tenant.ts`, `database.ts`, `crypto.ts`, pages)
  are excluded here because the integration lane owns them.
- `packages/idp/vitest.integration.config.ts` — the Miniflare protocol suite
  is now run with coverage and owns the worker, auth, configuration, persistence,
  crypto, and page modules. Its aggregate and per-file floors are enforced.
- `packages/member-api/vitest.config.ts`, `packages/app-sdk/vitest.config.ts`
  — global plus per-file floors.

Treat a threshold failure as "either add the test or justify removing code."
When you add tests and coverage improves, bump the floors in the same commit
with `--coverage.thresholds.autoUpdate` or a manual edit; never lower them to
make a failing branch pass.

## Grouped runs: trading breadth for wall time

`pnpm test:groups` runs unit-lane specs through a risk-tier group registry in
[`scripts/test-groups.mjs`](../scripts/test-groups.mjs), while `pnpm test`
and the coverage lanes always stay untouched. It is a scheduling tool, not a
coverage waiver: whatever a grouped pass skips is still owed to `pnpm verify`
before push.

| Tier | Meaning |
| ---- | ---- |
| `core` | Cheap general and security-boundary specs; the default fast pass |
| `extended` | Security- or provider-critical but expensive suites; select when touching those paths |
| `soak` | Longest suites; defer to a dedicated pass and pair with the full gate |

Commands:

- `pnpm test:groups --list` — print the registry with tiers and files.
- `pnpm test:groups --tier=core` — every core group, core packages first.
- `pnpm test:groups --skip-groups=api-communications` — everything except one
  suite.
- `pnpm test:groups --groups=idp-config` or
  `--groups=idp-config,idp-mail` — exact selection when a change touches
  those areas.
- `pnpm test:groups --plan --tier=core` — dry-run; print the commands only.
- `pnpm test:groups --validate` — check that the registry still covers every
  unit spec (also enforced by the `test:release-context` lane).

Rules of use:

1. New unit specs must join a group in `scripts/test-groups.mjs` in the same
   commit; the runner fails on unclaimed files. Specs also claimed by a
   coverage lane keep that lane as their coverage provider.
2. Treat extended- and soak-tier work as pairing, not permission: run
   `--tier=core` for fast iteration, then the skipped tier(s) — finally the
   full `pnpm verify` — before declaring the change done.
3. Never describe a grouped run as complete verification. CI and the release
   evidence still come from `pnpm verify`.

## e2e

`pnpm e2e` runs the Playwright OIDC roundtrip
([`packages/idp/scripts/oidc-roundtrip.ts`](../packages/idp/scripts/oidc-roundtrip.ts))
against a locally managed IdP worker:

1. Builds the browser bundle if `dist/browser/assets` is missing.
2. Writes a generated, per-run `.dev.vars` (secrets never touched by git),
   preserving any developer-provided file and restoring it afterwards.
3. Applies D1 migrations into a throwaway wrangler state directory, so JWKS
   keys are always encrypted with the current run's secret.
4. Starts `wrangler dev`, waits for `/healthz`, runs the harness, and always
   stops the server.

Reuse an already-running dev server (e.g. from `pnpm --filter @the-migus-group/norm-idp dev`)
with `IDP_BASE_URL=http://localhost:8791 pnpm e2e` — it will not start or stop
anything, and `IDP_TEST_MAILBOX_SECRET` must match that server's
`TEST_AUTH_SECRET`. The artifact emitted to stdout (every TECH-SPEC acceptance
ID with status) doubles as release evidence.

The local run covers the browser-flow acceptance checks; the Miniflare
integration suite covers key-rotation, schema, and adversarial protocol
checks, and the external Supabase/Lovable callback remains a per-tenant
release gate.

## Knip and the quality ratchet

`knip.json` feeds `pnpm knip`, which runs inside `pnpm verify`: unused files,
exports, and dependencies fail the build. It flags entry points and dead code
across packages and scripts. When knip reports something you actually use, add
it to `entry` (scripts invoked by CI or runbooks) rather than `ignore`.

`pnpm quality:check` applies strict production-code limits: complexity 15,
nesting depth 4, 150 lines per function, 5 parameters, and 40 statements per
function. Existing over-budget functions are recorded in
[`quality-budget.json`](../quality-budget.json). New or increased debt fails;
refactors that reduce debt must refresh the budget with
`pnpm quality:update`. The validator rejects updates that increase debt.

The complete `pnpm verify` command also validates agent configuration and
runs the browser e2e roundtrip. Install the browser once with:

```bash
pnpm --filter @the-migus-group/norm-idp exec playwright install chromium
```

# Local dev, test, and commit loop

This is the fast inner loop for working on Norm. `pnpm verify` remains the
complete pre-push/PR validation command; the lanes below run the same gates
individually so you can iterate quickly.

## Daily loop

| Task | Command | Runtime |
| ---- | ---- | ---- |
| One package's unit tests (watch) | `pnpm --filter @the-migus-group/norm-idp test -- watch` or `pnpm --filter @the-migus-group/norm-api exec vitest` | seconds |
| One package's unit tests + coverage gate | `pnpm --filter @the-migus-group/norm-idp test:coverage` | ~35 s (idp), <5 s (others) |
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

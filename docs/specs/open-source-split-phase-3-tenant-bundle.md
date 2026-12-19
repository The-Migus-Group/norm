# Open-Source Split Phase 3: Tenant Bundle Simplification

| Field | Value |
| --- | --- |
| Status | Proposed |
| Owner | Managed-service engineering |
| Prerequisites | Phase 2 operation APIs and Wrangler generation |
| Output | A `norm-tenant-*` bundle using native Wrangler |

## Objective

Preserve the current private `norm-tenant-*` repository model while removing
copied tooling and the `tenant-wrangler.mjs` command proxy.

## Preserved Tenant Model

Keep:

- one private repository per tenant;
- `tenant.json` as the private desired-state contract;
- `.env.example` with variable names only;
- `validate.ps1`;
- narrow bootstrap and operator entry points;
- private GitHub environments and secrets;
- the optional `norm-tenants` registry/submodule structure.

The tenant repository remains the source of truth for tenant names, resource
IDs, domains, callbacks, brands, entitlements, and environment wiring.

## Target Shape

```text
norm-tenant-wid/
  tenant.json
  package.json
  pnpm-lock.yaml
  README.md
  validate.ps1
  bootstrap.ps1
  wrangler/
    idp.staging.jsonc
    member-api.staging.jsonc
    idp.production.jsonc
    member-api.production.jsonc
  .github/
    workflows/
      deploy.yml
      rollback.yml
  .env.example
```

Paths are tenant-owned examples; final names may vary as long as they are
ordinary Wrangler configuration files and deterministic across generation.

## Manifest Versioning

Add explicit fields for:

- tenant schema version;
- Norm runtime version or release tag;
- expected public artifact manifest version;
- `norm-cloud` schema/tooling compatibility;
- generated Wrangler configuration version.

The `tenant.json` file remains declarative. It must not contain a command line,
script path, or executable snippet.

## Wrangler Configuration Generation

`norm-cloud tenant render-wrangler` reads `tenant.json` and writes standard
Wrangler JSONC files. It:

- includes non-secret account, Worker, D1, queue, service, schedule, and
  rate-limit bindings;
- uses package artifact paths from the verified Norm release manifest;
- emits no secret values;
- emits deterministic output for the same input;
- adds a generated-file marker with manifest and tool versions;
- supports `--check` for CI and pre-commit validation;

The generated files may be tracked because the tenant repository is private.
If a policy requires regenerating them during CI, the generation command must
still run before native Wrangler and output must be verified as deterministic.

## Native Wrangler Use

Tenant package scripts may expose convenience aliases but may not implement a
Wrangler parser. Examples:

```json
{
  "scripts": {
    "validate": "norm-cloud tenant validate --manifest tenant.json",
    "config:check": "norm-cloud tenant render-wrangler --manifest tenant.json --check",
    "tail:idp:staging": "wrangler tail --config wrangler/idp.staging.jsonc",
    "tail:member:staging": "wrangler tail --config wrangler/member-api.staging.jsonc"
  }
}
```

Operators invoke any other native Wrangler command with the selected
configuration file directly.

## Removed Wrapper Responsibilities

`tenant-wrangler.mjs` currently performs too many different jobs:

- tenant-specific option parsing;
- reserved Wrangler option enforcement;
- manifest loading;
- configuration generation;
- credential selection;
- account environment injection;
- Worker-name injection for `tail`;
- spawning Wrangler.

These responsibilities are redistributed:

| Responsibility | New owner |
| --- | --- |
| Manifest validation | `norm-cloud` library/CLI |
| Config generation | `norm-cloud tenant render-wrangler` |
| Worker/resource identity | Standard Wrangler config |
| Credentials | Shell, Wrangler profile, or CI environment |
| Command parsing | Native Wrangler |
| Account selection | Generated Wrangler config or explicit environment |
| Operator convenience | Optional simple package alias |

No compatibility wrapper is required after the canary cutover unless an
existing operator command cannot be migrated in one approved change.

## Tenant Dependency Policy

Tenant repositories do not depend on the Norm Git repository for scripts.
They pin:

- `@the-migus-group/norm-cloud-cli`;
- Wrangler;
- a Norm release identifier in `tenant.json`.

If `norm-cloud` packages are distributed privately, tenant CI authenticates to
the `@the-migus-group` registry scope. The tenant lockfile records the exact
tooling revision.

The tenant bundle is a consumer of CLI commands. It does not copy private
implementation or duplicate behavior implemented in the CLI and library.

## Bootstrap

`bootstrap.ps1` remains a human-friendly entry point, but delegates to the
`norm-cloud` package installed by the tenant:

1. validate the manifest;
2. provision missing Cloudflare resources;
3. write resolved IDs back through a reviewed operator action;
4. render Wrangler configuration;
5. apply migrations and upload the public Norm artifact through the approved
   deployment path;
6. verify resource state.

Bootstrap does not copy or import scripts from Norm.

## Migration of Existing Tenants

For one canary tenant:

1. install `norm-cloud`;
2. generate Wrangler files from the existing manifest;
3. compare generated values with current operational configuration;
4. run native `wrangler tail` and read-only checks;
5. deploy to staging through the new workflow;
6. compare deployment evidence with the previous path;
7. prove rollback;
8. remove copied `tools` scripts and `pnpm run wrangler`.

Other tenants migrate from the canary template.

## Acceptance Criteria

- `norm-tenant-wid` contains no copied Norm scripts.
- `pnpm run wrangler` is removed.
- Native Wrangler can inspect and deploy every generated target.
- `render-wrangler --check` detects every relevant `tenant.json` drift.
- Generated files contain no secrets.
- Staging deployment and rollback use the same generated configuration.
- Read-only local operations no longer require `norm-cloud` unless the
  configuration is being regenerated.
- The tenant's package names and filters use the `@the-migus-group` scope.

## Exit Gate

Phase 3 is complete when a migrated canary tenant operates for one release
cycle without the Wrangler wrapper and with no direct Norm source dependency.

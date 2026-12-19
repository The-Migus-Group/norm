# Open-Source Split Phase 2: Private Management Library and CLI

| Field | Value |
| --- | --- |
| Status | Proposed |
| Owner | Managed-service engineering |
| Prerequisites | Phase 1 artifact manifest |
| Output | A private `norm-cloud` library and CLI used locally and by GitHub workflows |

## Objective

Replace the current root script collection with a typed private library and a
small CLI. The first implementation serves only two consumers:

1. local operators running commands;
2. GitHub Actions workflows invoking the same commands.

The library owns tenant validation, planning, policy, Cloudflare/GitHub
adapters, verification, and evidence. The CLI owns argument parsing and
human/JSON presentation.

HTTP, web, and AI-agent access are future context, not Phase 2 deliverables.
See [Future `norm-cloud` Channels](open-source-split-future-channels.md).

## Repository Boundary

`norm-cloud` contains management code that is not required to run Norm:

```text
packages/
  core/
  cloudflare/
  github/
  cli/
```

Package dependencies are:

```text
cloudflare --> core
github ------> core
cli ---------> core
```

The initial release may keep these as workspaces in one private repository.
The CLI is the only executable package.

## Package Responsibilities

### `@the-migus-group/norm-cloud`

- tenant JSON schema and validation;
- environment, origin, callback, and resource validation;
- tenant-set collision validation;
- deterministic namespace and naming helpers;
- Norm release manifest and artifact validation;
- deployment plan construction;
- rollout and migration compatibility policy;
- normalized results and redacted evidence records.

### `@the-migus-group/norm-cloud-cloudflare`

- Cloudflare API request primitives;
- Worker version lookup and promotion;
- D1 provisioning, migration, and backup operations;
- queue, custom-domain, and route operations;
- WAF and Turnstile configuration;
- live service verification.

This package does not parse arbitrary Wrangler commands.

### `@the-migus-group/norm-cloud-github`

- GitHub repository and environment setup;
- workflow caller generation and validation;
- release artifact access;
- deployment evidence and artifact handling;
- GitHub identity adapters.

### `@the-migus-group/norm-cloud-cli`

- local and workflow command-line input;
- readable terminal output;
- deterministic `--json` output;
- confirmation for destructive or production operations;
- mapping CLI commands to exported library functions.

## Command Behavior

Every command separates:

1. input parsing;
2. manifest/artifact validation;
3. authorization/context validation;
4. read-only plan construction;
5. approval or confirmation;
6. execution;
7. verification;
8. evidence output.

Commands support a read-only planning mode where a mutation can be predicted.
GitHub Actions executes the same CLI command with structured inputs and
captures its JSON/evidence output.

This shared boundary improves robustness now without creating a general
multi-channel framework.

## Initial CLI Shape

Start with commands that add management behavior:

```text
norm-cloud tenant scaffold
norm-cloud tenant validate
norm-cloud tenant render-wrangler
norm-cloud tenant provision
norm-cloud release plan
norm-cloud release deploy
norm-cloud release rollback
norm-cloud backup create
norm-cloud backup validate
```

Notable exclusions:

```text
norm-cloud wrangler ...
norm-cloud tenant tail ...
norm-cloud tenant secrets ...
```

Tail, logs, local development, and ordinary Wrangler commands use native
Wrangler with generated configuration.

## GitHub Workflow Contract

GitHub workflow YAML is responsible for:

- workflow triggers;
- selecting the GitHub environment;
- environment protection and human approval;
- supplying tenant references and scoped secrets;
- invoking `norm-cloud`;
- uploading evidence artifacts.

Workflow YAML must not reimplement:

- tenant manifest validation;
- release artifact checksum validation;
- Cloudflare target resolution;
- deployment ordering;
- rollback rules;
- result normalization or redaction.

The same command should be callable from:

```text
local terminal -> norm-cloud ...
GitHub Actions -> norm-cloud ... --json
```

Only authentication, environment input, and output presentation differ.

## Minimalism Rules

- Prefer exported functions and typed results over lifecycle frameworks.
- Prefer native Wrangler for native Wrangler operations.
- Call Cloudflare APIs directly when Wrangler lacks an idempotent resource
  operation required by managed service.
- Keep workflow YAML to input binding, approval, and ordered CLI execution.
- Avoid state machines and durable workflow infrastructure until a concrete
  operation requires them.
- Do not copy private implementation into tenant repositories.
- Do not add a command that only aliases one unchanged Wrangler invocation.
- Do not create HTTP, web, or agent packages in Phase 2.

## Public Artifact Consumption

`norm-cloud` must:

1. accept a Norm release tag and expected commit;
2. download the release manifest and archives;
3. verify archive and manifest checksums;
4. extract artifacts into an isolated workspace;
5. resolve migrations and entry points from the manifest;
6. generate tenant-specific Wrangler configuration;
7. deploy the extracted bytes.

`norm-cloud` must not:

- install the complete Norm Git repository as a script dependency;
- infer artifact paths from the Norm monorepo layout;
- check out arbitrary tenant-selected branches for production;
- rebuild the public artifact during production deployment.

## Script Migration Order

Move scripts by dependency group rather than individually:

1. manifest parsing and validation;
2. Norm release artifact validation;
3. Wrangler configuration generation;
4. Cloudflare resource and credential adapters;
5. tenant scaffold and bootstrap;
6. release provenance, deployment, and rollback;
7. backup, policy, and administrative tools.

Each moved group keeps its focused tests and obtains public imports only from
the library layer.

## Error and Security Model

- Validation failures are explicit and non-zero.
- Missing authentication, bindings, or configuration fail closed.
- Diagnostic errors may include allowlisted identifiers, but not secrets,
  raw email addresses, tokens, cookies, or request bodies.
- Destructive operations require typed confirmation and an identified subject.
- Cloudflare credentials remain out of configuration files.
- JSON output is stable, documented, and suitable for workflow evidence.
- Test doubles sit at package boundaries; security-sensitive adapters are
  integration-tested where practical.

## Acceptance Criteria

- No active `norm-tenant-*` repository imports files under
  `node_modules/norm/scripts`.
- `norm-cloud` deploys the Phase 1 candidate artifact in an isolated directory.
- Core, Cloudflare, and GitHub library APIs can be imported without the CLI.
- All migrated script tests remain focused and pass.
- A generated Wrangler file is accepted by native Wrangler without a custom
  wrapper.
- Invalid artifacts, stale manifests, and missing credentials fail closed.
- A local command and a GitHub workflow command produce the same normalized
  plan and result for a canary operation.
- JSON output contains no secret values.
- No HTTP or agent package is introduced by Phase 2.

## Exit Gate

Phase 2 is complete when one canary tenant can validate, provision, deploy, and
roll back using the same `norm-cloud` CLI locally and from a GitHub workflow,
while consuming only a downloaded public Norm artifact.

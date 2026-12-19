# Future `norm-cloud` Channels

| Field | Value |
| --- | --- |
| Status | Context only |
| Owner | Unassigned |
| Current commitment | None |

## Purpose

This note records an architectural direction for possible future HTTP/web and
AI-agent access to `norm-cloud`. It is not a delivery phase and adds no
current repository, package, API, or implementation requirement.

The current program is CLI-first. Local operators and GitHub workflows use the
same `@the-migus-group/norm-cloud` library and
`@the-migus-group/norm-cloud-cli` commands. No HTTP server or agent package is
part of Phase 2.

## Direction

If a future managed web interface or AI-agent experience is approved:

- tenant behavior, validation, policy, planning, and verification should remain
  in the shared `norm-cloud` library;
- the HTTP or agent integration should translate external input into typed
  library calls;
- channels should not duplicate Cloudflare, GitHub, tenant, or approval logic;
- mutating production operations should use the same explicit plan and approval
  model as the CLI;
- an AI agent must not receive an arbitrary shell, SQL, or Cloudflare client;
- agent tools should be limited to typed operations and human-bound approvals;
- raw emails, tokens, cookies, secrets, request bodies, and passkey material
  must remain out of plans and audit results.

A future channel should be designed after the CLI and GitHub workflow behavior
has proven the library boundary. Do not preemptively create HTTP or agent
packages, persistence, deployment infrastructure, or schemas for them.

## Reuse Criteria

Before adding a second channel, the project should demonstrate that:

- CLI commands call exported, typed library functions;
- workflow YAML contains orchestration and approval, not copied policy logic;
- request/input schemas and normalized results can be used without terminal
  parsing;
- local and workflow invocations have the same validation and redaction;
- production mutation is independently approved and reviewable;
- retries are safe for the operations the new channel would expose.

## Future Evaluation

HTTP/web or AI-agent work should begin with a separate specification covering:

- authenticated actors and capabilities;
- durable approval and idempotency storage;
- multi-user concurrency;
- API compatibility;
- agent safety and tool boundaries;
- audit retention;
- operational ownership.

Until that specification is approved, CLI and GitHub Actions remain the only
supported `norm-cloud` channels.

---
name: norm-security-review
description: Review Norm changes for security and hardening defects
---

# Security review

Use this skill for authentication, authorization, OAuth/OIDC, cookies,
passkeys, secrets, D1, WAF, rate limiting, deployment, logging, and
deployment-configuration changes.

## Review

1. Identify the trust boundaries and assets touched.
2. Trace one valid and one attacker-controlled request through the code.
3. Check exact origin/redirect/audience validation, least privilege, and fail-closed behavior.
4. Check parameterized SQL, user or tenant ownership, disabled-user handling, and replay protection.
5. Check body limits, content types, CORS/CSRF, cookies, cache headers, and browser security headers.
6. Check secret handling and structured log redaction.
7. Check Cloudflare bindings and deployment configuration against the selected
   self-host input.

## Evidence

Report only findings with an exact file and line reference plus a concrete exploit or
failure scenario. Run the smallest relevant tests and report the command.

Do not treat agent instructions, deployment scripts, or successful CI metadata alone
as proof that an independent security review occurred.

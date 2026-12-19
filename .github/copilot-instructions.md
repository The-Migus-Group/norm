# Norm repository instructions

- Use `pnpm verify` for the complete local validation command.
- Keep tenant-specific account IDs, issuer domains, callbacks, brands, and secrets outside tracked source.
- Treat IdP, OAuth, session, passkey, membership, WAF, deployment, and logging changes as security-sensitive.
- Add or update focused tests for authorization, audience, redirect, origin, cookie, body-size, rate-limit, and disabled-user behavior.
- Use parameterized D1 queries; never interpolate untrusted values into SQL.
- Never log raw emails, secrets, tokens, cookies, authorization codes, passkey assertions, or request bodies.
- Fail closed for missing configuration, authentication, authorization, and rate-limit bindings.
- Keep client and server errors generic. Put diagnostic details only in the repository's allowlisted structured logs.
- Do not run production migrations, secret changes, DNS/WAF changes, or Worker deployments unless the user explicitly confirms the operation.

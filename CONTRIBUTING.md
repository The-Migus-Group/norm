# Contributing to Norm

Before contributing, read the [security policy](SECURITY.md) and the
[code of conduct](CODE_OF_CONDUCT.md).

## Development

Use the repository's supported Node.js and pnpm versions, then run:

```bash
pnpm install --frozen-lockfile
pnpm verify
```

Keep pull requests focused. Add tests for changed authorization, audience,
redirect, origin, cookie, body-size, rate-limit, and disabled-user behavior.
Security-sensitive, shared-contract, migration, and cross-package changes must
follow the independent review routes in
[`.github/AGENT-GOVERNANCE.md`](.github/AGENT-GOVERNANCE.md).

`pnpm verify` is the complete local gate. It includes linting, type checking,
configuration validation, quality budgets, unit and integration coverage,
dependency auditing, production builds, and the Playwright OIDC roundtrip.
Install Chromium once with:

```bash
pnpm --filter @the-migus-group/norm-idp exec playwright install chromium
```

Coverage and quality floors are regression gates. Do not lower them to make a
change pass. Refactor the implementation or add the missing test; a reduced
legacy quality budget may be refreshed with `pnpm quality:update`.

## Contribution scope

Do not submit deployment-specific data, account IDs, issuer domains,
credentials, or secrets. Keep changes to generic, documented runtime
functionality.

Provisioning, deployment, and operation of a Norm installation are the
responsibility of the organization running it.

## Security

Do not open public issues for suspected vulnerabilities. Follow
[SECURITY.md](SECURITY.md) and send only the minimum necessary reproduction
details through the private reporting path.

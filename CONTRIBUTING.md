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

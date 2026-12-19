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

## Public/private boundary

Do not submit tenant manifests, customer data, account IDs, issuer domains,
credentials, release evidence, or managed-service operator policy. Tenant
provisioning and deployment orchestration belong in the private `norm-cloud`
control plane.

Recast useful managed-service behavior as generic, documented runtime
functionality before proposing it to this public project.

## Security

Do not open public issues for suspected vulnerabilities. Follow
[SECURITY.md](SECURITY.md) and send only the minimum necessary reproduction
details through the private reporting path.

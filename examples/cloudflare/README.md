# Norm Cloudflare self-host configuration

From a Norm source checkout, initialize the ignored
`.norm-self-host/deployment.json` from
[`deployment.example.json`](deployment.example.json), replace every placeholder,
then run:

```bash
pnpm selfhost:init
pnpm selfhost:render \
  --input=.norm-self-host/deployment.json \
  --output=.norm-self-host

pnpm selfhost:check \
  --input=.norm-self-host/deployment.json \
  --output=.norm-self-host
```

The renderer uses the IdP and membership API templates in this directory to
produce complete first-deploy Wrangler files. It:

- points `main`, assets, and migrations at the built source packages;
- writes all six IdP and five API rate-limit bindings;
- includes current audience and Stripe bindings;
- declares required secret names;
- enables logs and traces;
- omits circular service bindings so both Workers can be deployed for the
  first time.

The complete resource, secret, migration, bootstrap, deployment, and
verification procedure is in
[`../../docs/self-hosting-cloudflare.md`](../../docs/self-hosting-cloudflare.md).

This directory is copied into the runtime release archives. Release-only
operators may copy the Wrangler templates directly and resolve paths from
`release-manifest.json`. Source-checkout operators should use the renderer to
avoid template drift.

Keep generated configs and secret files outside Git. Replace every
`replace-with-*` value and every `.invalid` origin. Never put secret values in
Wrangler `vars` or commit them to `deployment.json`.

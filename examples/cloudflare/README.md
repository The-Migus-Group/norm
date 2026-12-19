# Norm Cloudflare release artifact

This directory is copied into each IdP and membership API release archive.

1. Verify `SHA256SUMS` and `release-manifest.json` before extracting Worker
   archives.
2. Copy `idp.wrangler.jsonc.example` or `api.wrangler.jsonc.example` to a
   deployment-owned location and remove the `.example` suffix.
3. Replace every `replace-with-*` value and every `.invalid` origin. Production
   placeholders intentionally fail closed at runtime.
4. Keep `IDP_ISSUER` and `APP_ORIGIN` on the same canonical HTTPS origin.
5. Update `main`, `assets.directory`, and `migrations_dir` to point at the
   verified extracted artifact.
6. Store the secret names in `.env.example` with Wrangler. Do not put secret
   values in the Wrangler configuration or source control.
7. Apply the included D1 migrations, deploy with native Wrangler, and verify
   health, discovery, JWKS, and the protected membership endpoint.

Set `BUILD_VERSION` to the exact `normVersion` in the verified release manifest.
Use the exact `minimumCompatibilityDate` or a newer supported date and a
Wrangler version at or above `minimumWrangler`.

# Release credential rotation

Norm release automation uses a GitHub App key stored only in the repository
secret `NORM_RELEASE_APP_PRIVATE_KEY`. The public-key fingerprint is stored in
the non-secret `NORM_RELEASE_APP_KEY_FINGERPRINT` variable and checked before
release automation mints an App token.

Rotate with overlap:

1. Generate a new private key for the Norm Release Automation App.
2. Leave the previous App key active.
3. Verify the new key without passing it as a command argument:

   ```powershell
   $env:NORM_RELEASE_APP_PRIVATE_KEY = Get-Content .\replacement.pem -Raw
   $env:NORM_RELEASE_APP_CLIENT_ID = "5959554"
   $env:GITHUB_REPOSITORY = "The-Migus-Group/norm"
   node scripts/verify-github-app-key.mjs --discover-fingerprint
   Remove-Item Env:NORM_RELEASE_APP_PRIVATE_KEY
   ```

4. Update the repository secret and fingerprint variable.
5. Run the `Verify Norm release credentials` workflow manually.
6. Revoke the old GitHub App key only after the workflow succeeds.

The workflow also runs weekly. Never commit a private key, JWT, or repository
secret. A fingerprint is a digest of the public key and is safe to track as an
operational pin.

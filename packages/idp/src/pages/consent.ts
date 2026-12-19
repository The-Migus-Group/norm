import type { TenantBrand } from "../tenant.js";
import { escapeHtml, pageShell } from "./layout.js";

export function consentPage(oauthQuery: string, tenant: TenantBrand): string {
  return pageShell(
    "Authorize access",
    `
        <h1>Authorize access</h1>
        <p>${escapeHtml(tenant.displayName)} is asking to verify your identity.</p>
        <form method="post" action="/api/auth/oauth2/consent">
          <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
          <input type="hidden" name="accept" value="true">
          <button class="button primary" type="submit">Continue</button>
        </form>
        <a class="link" href="/error">Cancel</a>`,
    { script: null, tenant, oauthQuery },
  );
}

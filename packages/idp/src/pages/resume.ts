import type { TenantBrand } from "../tenant.js";
import { escapeHtml, pageShell } from "./layout.js";

export function resumePage(oauthQuery: string, tenant: TenantBrand): string {
  return pageShell(
    `Finish signing in to ${tenant.displayName}`,
    `<h1 id="page-title">Finish signing in to ${escapeHtml(tenant.displayName)}</h1>
    <p id="intro">Add a passkey to make future sign-ins faster and more secure.</p>
    <div id="enrollment">
      <button id="enroll-button" class="button primary" type="button">Add a passkey</button>
      <button id="defer-button" class="button" type="button">Continue without a passkey</button>
    </div>
    <p id="status" class="status" role="status" aria-live="polite"></p>
    <input id="oauth-query" type="hidden" value="${escapeHtml(oauthQuery)}">`,
    { script: "resume", tenant, oauthQuery },
  );
}

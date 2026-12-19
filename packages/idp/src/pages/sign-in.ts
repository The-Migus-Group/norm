import type { TenantBrand } from "../tenant.js";
import { escapeHtml, pageShell } from "./layout.js";

export interface SignInPageOptions {
  flow?: "signin" | "membership";
}

export function signInPage(
  oauthQuery: string,
  tenant: TenantBrand,
  options: SignInPageOptions = {},
): string {
  const isMembership = options.flow === "membership";
  const title = isMembership
    ? `Apply for membership to ${tenant.displayName}`
    : `Sign in to ${tenant.displayName}`;
  const heading = isMembership
    ? `Apply for membership to ${escapeHtml(tenant.displayName)}`
    : `Sign in to ${escapeHtml(tenant.displayName)}`;
  const intro = isMembership
    ? "Enter your email address to receive a secure link and continue your application."
    : "Enter the email address associated with your account.";
  const submitLabel = isMembership
    ? "Email me a secure application link"
    : "Email me a sign-in link";
  return pageShell(
    title,
    `<h1 id="page-title">${heading}</h1>
    <p>${intro}</p>
    <button id="passkey-button" class="button primary" type="button">Use passkey</button>
    <div class="divider"><span>or use email</span></div>
    <form id="magic-link-form" data-oauth-query="${escapeHtml(oauthQuery)}">
      <label for="email">Email address</label>
      <input id="email" name="email" type="email" autocomplete="username webauthn" maxlength="254" required>
      <button id="magic-link-submit" class="button" type="submit">${submitLabel}</button>
    </form>
    <p id="status" class="status" role="status" aria-live="polite" aria-atomic="true"></p>`,
    { tenant, oauthQuery },
  );
}

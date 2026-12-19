import type { TenantBrand } from "../tenant.js";
import { escapeHtml, pageShell } from "./layout.js";

export interface EmailVerificationLink {
  callbackUrl: string;
  errorCallbackUrl: string;
  binding?: string;
  oauthQuery: string;
  flow?: "signin" | "membership";
}

export function emailVerificationPage(
  tenant: TenantBrand,
  link: EmailVerificationLink,
): string {
  const isMembership = link.flow === "membership";
  const title = isMembership
    ? `Continue your application to ${tenant.displayName}`
    : `Continue to ${tenant.displayName}`;
  const heading = isMembership
    ? `Continue your application to ${escapeHtml(tenant.displayName)}`
    : `Continue to ${escapeHtml(tenant.displayName)}`;
  const intro = isMembership
    ? "For security, confirm that you want to use this one-time link to continue your membership application."
    : "For security, confirm that you want to use this one-time sign-in link.";
  const submitLabel = isMembership ? "Continue application" : "Continue sign in";
  const bindingInput = link.binding
    ? `<input type="hidden" name="binding" value="${escapeHtml(link.binding)}">`
    : "";
  return pageShell(
    title,
    `<h1 id="page-title">${heading}</h1>
    <p>${intro}</p>
    <form id="email-verification-form" method="post" action="/api/auth/magic-link/verify">
      <input type="hidden" id="magic-link-token" name="token" value="">
      <input type="hidden" name="callbackURL" value="${escapeHtml(link.callbackUrl)}">
      <input type="hidden" name="errorCallbackURL" value="${escapeHtml(link.errorCallbackUrl)}">
      ${bindingInput}
      <button class="button primary" id="email-verification-submit" type="submit" disabled>${submitLabel}</button>
    </form>
    <p class="status" id="status" role="status">This link expires 10 minutes after it is sent.</p>`,
    { script: "email-verification", tenant, oauthQuery: link.oauthQuery },
  );
}

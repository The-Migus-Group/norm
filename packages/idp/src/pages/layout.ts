import type { TenantBrand } from "../tenant.js";

const HTML_CHARS: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "\"": "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => HTML_CHARS[character] ?? character);
}

interface PageShellOptions {
  script?: string | null;
  tenant?: TenantBrand;
  oauthQuery?: string;
}

export function pageShell(
  title: string,
  content: string,
  options: PageShellOptions = {},
): string {
  const script = options.script === undefined ? "sign-in" : options.script;
  const tenantName = options.tenant
    ? escapeHtml(options.tenant.displayName)
    : "Secure sign in";
  const brandStylesheet = options.tenant?.branding && options.oauthQuery
    ? `<link rel="stylesheet" href="${escapeHtml(`/brand.css?oauth_query=${encodeURIComponent(options.oauthQuery)}`)}">`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex,nofollow">
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="/assets/auth-client.css">
    ${brandStylesheet}
  </head>
  <body>
    <main class="shell">
      <section class="card" aria-labelledby="page-title">
        <p class="eyebrow">${tenantName}</p>
        ${content}
      </section>
    </main>
    ${script ? `<script type="module" src="/assets/${script}.js"></script>` : ""}
  </body>
</html>`;
}

export function plainPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex,nofollow">
    <title>${escapeHtml(title)}</title>
    <link rel="stylesheet" href="/assets/auth-client.css">
  </head>
  <body>
    <main class="shell">
      <section class="card">
        <p class="eyebrow">Secure sign in</p>
        <h1 id="page-title">${escapeHtml(title)}</h1>
        <p>${escapeHtml(message)}</p>
      </section>
    </main>
  </body>
</html>`;
}

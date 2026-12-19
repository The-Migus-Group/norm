import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";

export const authClient = createAuthClient({
  baseURL: `${window.location.origin}/api/auth`,
  plugins: [passkeyClient()],
});

export async function continueAuthorization(oauthQuery: string): Promise<void> {
  const response = await fetch("/api/auth/oauth2/continue", {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ oauth_query: oauthQuery }),
  });
  if (!response.ok) throw new Error("Unable to continue sign in");
  const body = await response.json<{ redirect?: boolean; url?: string }>();
  if (!body.url) throw new Error("Unable to continue sign in");
  window.location.assign(body.url);
}

export function genericFailure(): string {
  return "Unable to sign in. Check your email or try again.";
}

export function requiredOauthQuery(input: HTMLInputElement | HTMLFormElement): string {
  const query = input instanceof HTMLFormElement
    ? input.dataset.oauthQuery
    : input.value;
  if (!query) throw new Error("Authorization request unavailable");
  return query;
}

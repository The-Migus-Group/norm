import "./styles.css";
import { authClient, continueAuthorization, requiredOauthQuery } from "./auth-client.js";
import {
  MAGIC_LINK_COOLDOWN_SECONDS,
  parseRetryAfterSeconds,
  startMagicLinkCooldown,
} from "./cooldown.js";

const form = document.querySelector<HTMLFormElement>("#magic-link-form");
const passkeyButton = document.querySelector<HTMLButtonElement>("#passkey-button");
const status = document.querySelector<HTMLElement>("#status");
const emailInput = document.querySelector<HTMLInputElement>("#email");
const submitButton = document.querySelector<HTMLButtonElement>("#magic-link-submit");
const submitLabel = submitButton?.textContent?.trim() ?? "Email me a sign-in link";
let conditionalPasskeyStarted = false;
let stopCooldown: (() => void) | undefined;

function setStatus(message: string, state: "success" | "error" = "success"): void {
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
}

function beginCooldown(
  seconds: number,
  message: (remaining: number) => string,
): void {
  stopCooldown?.();
  if (submitButton) submitButton.disabled = true;
  stopCooldown = startMagicLinkCooldown(
    seconds,
    (remaining) => {
      if (submitButton) submitButton.textContent = `Request again in ${remaining}s`;
      setStatus(message(remaining));
    },
    () => {
      stopCooldown = undefined;
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = submitLabel;
      }
      setStatus("You can request another secure sign-in link.");
    },
  );
}

emailInput?.addEventListener("focus", () => {
  if (conditionalPasskeyStarted) return;
  conditionalPasskeyStarted = true;
  void startConditionalPasskey();
});

async function startConditionalPasskey(): Promise<void> {
  const credentialApi = globalThis.PublicKeyCredential;
  if (
    !credentialApi ||
    typeof credentialApi.isConditionalMediationAvailable !== "function" ||
    !(await credentialApi.isConditionalMediationAvailable())
  ) return;
  if (!form) return;
  try {
    const result = await authClient.signIn.passkey({ autoFill: true });
    if (!result.error) await continueAuthorization(requiredOauthQuery(form));
  } catch {
    // The explicit passkey button and email fallback remain available.
  }
}

form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitButton?.disabled) return;
  const email = form.elements.namedItem("email");
  if (!(email instanceof HTMLInputElement)) return;
  if (submitButton) submitButton.disabled = true;
  try {
    const response = await fetch("/api/auth/sign-in/magic-link", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: email.value,
        oauth_query: requiredOauthQuery(form),
      }),
    });
    if (response.ok) {
      beginCooldown(
        MAGIC_LINK_COOLDOWN_SECONDS,
        (remaining) => `Check your email for a secure sign-in link. You can request another in ${remaining}s.`,
      );
      return;
    }
    if (response.status === 429) {
      const retryAfter = parseRetryAfterSeconds(response.headers.get("Retry-After"))
        ?? MAGIC_LINK_COOLDOWN_SECONDS;
      beginCooldown(
        retryAfter,
        (remaining) => `A sign-in link was requested recently. Try again in ${remaining}s.`,
      );
      return;
    }
    throw new Error("Magic link failed");
  } catch {
    if (submitButton) submitButton.disabled = false;
    setStatus("Unable to send a sign-in link. Please try again.", "error");
  }
});

passkeyButton?.addEventListener("click", async () => {
  if (!form) return;
  passkeyButton.disabled = true;
  try {
    const result = await authClient.signIn.passkey({ autoFill: false });
    if (result.error) throw new Error("Passkey sign-in failed");
    await continueAuthorization(requiredOauthQuery(form));
  } catch {
    setStatus("No saved passkey was found. Use the email sign-in link instead.", "error");
  } finally {
    passkeyButton.disabled = false;
  }
});

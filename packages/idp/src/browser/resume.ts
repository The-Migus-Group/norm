import "./styles.css";
import { authClient, continueAuthorization, genericFailure, requiredOauthQuery } from "./auth-client.js";

const oauthInput = document.querySelector<HTMLInputElement>("#oauth-query");
const enrollButton = document.querySelector<HTMLButtonElement>("#enroll-button");
const deferButton = document.querySelector<HTMLButtonElement>("#defer-button");
const status = document.querySelector<HTMLElement>("#status");
const intro = document.querySelector<HTMLElement>("#intro");

void initialize();

async function initialize(): Promise<void> {
  if (!oauthInput) return;
  try {
    const response = await fetch("/api/auth/passkey/list-user-passkeys", {
      credentials: "include",
    });
    if (response.ok) {
      const passkeys = await response.json<unknown[]>();
      if (Array.isArray(passkeys) && passkeys.length > 0) {
        await continueAuthorization(requiredOauthQuery(oauthInput));
      }
    }
  } catch {
    if (intro) intro.textContent = "A passkey can make your next sign-in faster.";
  }
}

enrollButton?.addEventListener("click", async () => {
  if (!oauthInput) return;
  enrollButton.disabled = true;
  try {
    const result = await authClient.passkey.addPasskey({
      name: "Primary passkey",
    });
    if (result.error) throw new Error("Enrollment failed");
    await continueAuthorization(requiredOauthQuery(oauthInput));
  } catch {
    if (status) status.textContent = genericFailure();
  } finally {
    enrollButton.disabled = false;
  }
});

deferButton?.addEventListener("click", async () => {
  if (!oauthInput) return;
  deferButton.disabled = true;
  try {
    await continueAuthorization(requiredOauthQuery(oauthInput));
  } catch {
    if (status) status.textContent = genericFailure();
  } finally {
    deferButton.disabled = false;
  }
});

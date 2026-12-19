const tokenInput = document.querySelector<HTMLInputElement>("#magic-link-token");
const submitButton = document.querySelector<HTMLButtonElement>("#email-verification-submit");
const statusMessage = document.querySelector<HTMLElement>("#status");

const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
if (window.location.hash) {
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
}

if (token && tokenInput && submitButton) {
  tokenInput.value = token;
  submitButton.disabled = false;
} else if (statusMessage) {
  statusMessage.textContent = "This link is incomplete. Open the link from your email again or request a new one.";
}

const form = document.querySelector<HTMLFormElement>("#email-verification-form");
form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!submitButton) return;
  submitButton.disabled = true;
  let redirected = false;
  try {
    const body = new URLSearchParams();
    for (const [name, value] of new FormData(form)) {
      body.set(name, String(value));
    }
    const response = await fetch(form.action, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    if (response.ok) {
      const result = await response.json<{ redirect?: boolean; url?: string }>();
      if (result.redirect && result.url) {
        redirected = true;
        window.location.assign(result.url);
        return;
      }
    }
    throw new Error("Unable to continue");
  } catch {
    if (statusMessage) {
      statusMessage.textContent = "Unable to continue sign in. Request a new link and try again.";
    }
  } finally {
    if (!redirected) submitButton.disabled = false;
  }
});

export {};

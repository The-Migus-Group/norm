import { describe, expect, it } from "vitest";
import { parseVersionedSecrets, resolveConfig } from "./env.js";
import { setupIdpEnvironment, teardownIdpEnvironment } from "./test/miniflare.js";
import { normalizeScriptEmail } from "../scripts/d1-rest.js";

describe("IdP configuration", () => {
  it("accepts local development configuration with literal loopback redirect", async () => {
    const test = await setupIdpEnvironment();
    try {
      expect(resolveConfig(test.env)).toMatchObject({
        environment: "development",
        issuer: "https://auth.customer.example",
        rpId: "auth.customer.example",
        redirectUri: "http://127.0.0.1:9393/callback",
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("fails closed on production placeholders", async () => {
    const test = await setupIdpEnvironment({
      ENVIRONMENT: "production",
      IDP_OIDC_CLIENT_ID: "TBD-CUSTOMER-OIDC-CLIENT",
      IDP_REDIRECT_URI: "TBD-EXACT-RP-CALLBACK",
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "secret",
    });
    try {
      expect(() => resolveConfig(test.env)).toThrow("IdP configuration is unavailable");
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("rejects reserved placeholder issuers", async () => {
    const test = await setupIdpEnvironment({
      ENVIRONMENT: "production",
      IDP_ISSUER: "https://example.invalid",
      APP_ORIGIN: "https://example.invalid",
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "secret",
      IDP_REDIRECT_URI: "https://rp.example/callback",
    });
    try {
      expect(() => resolveConfig(test.env)).toThrow();
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("accepts a customer-configured HTTPS issuer and literal redirect", async () => {
    const test = await setupIdpEnvironment({
      ENVIRONMENT: "production",
      IDP_ISSUER: "https://login.example.net",
      APP_ORIGIN: "https://login.example.net",
      WEB_ORIGINS: "https://app.example.net,https://preview.example.net",
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "secret",
      IDP_OIDC_CLIENT_ID: "customer-client",
      IDP_REDIRECT_URI: "https://rp.example/callback",
    });
    try {
      expect(resolveConfig(test.env)).toMatchObject({
        issuer: "https://login.example.net",
        appOrigin: "https://login.example.net",
        webOrigins: ["https://app.example.net", "https://preview.example.net"],
        rpId: "login.example.net",
      });
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("requires canonical matching issuer and app origins", async () => {
    for (const overrides of [
      {
        IDP_ISSUER: "https://auth.customer.example/path",
        APP_ORIGIN: "https://auth.customer.example/path",
      },
      {
        IDP_ISSUER: "https://auth.customer.example?query=1",
        APP_ORIGIN: "https://auth.customer.example?query=1",
      },
      {
        IDP_ISSUER: "https://auth.customer.example",
        APP_ORIGIN: "https://other.customer.example",
      },
    ]) {
      const test = await setupIdpEnvironment(overrides);
      try {
        expect(() => resolveConfig(test.env)).toThrow();
      } finally {
        await teardownIdpEnvironment(test);
      }
    }
  });

  it("requires SendGrid credentials in staging as well as production", async () => {
    const test = await setupIdpEnvironment({
      ENVIRONMENT: "staging",
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: undefined,
      IDP_OIDC_CLIENT_ID: "staging-client",
      IDP_REDIRECT_URI: "https://rp.example/callback",
    });
    try {
      expect(() => resolveConfig(test.env)).toThrow();
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("requires a SendGrid event webhook public key in staging", async () => {
    const test = await setupIdpEnvironment({
      ENVIRONMENT: "staging",
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "secret",
      SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY: undefined,
      IDP_OIDC_CLIENT_ID: "staging-client",
      IDP_REDIRECT_URI: "https://rp.example/callback",
    });
    try {
      expect(() => resolveConfig(test.env)).toThrow();
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("requires the email queue in staging for SendGrid", async () => {
    const test = await setupIdpEnvironment({
      ENVIRONMENT: "staging",
      MAIL_PROVIDER: "sendgrid",
      SENDGRID_API_KEY: "secret",
      SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY: "test-public-key",
      EMAIL_QUEUE: undefined,
      MAGIC_LINK_EMAIL_QUEUE: undefined,
      IDP_OIDC_CLIENT_ID: "staging-client",
      IDP_REDIRECT_URI: "https://rp.example/callback",
    });
    try {
      expect(() => resolveConfig(test.env)).toThrow();
    } finally {
      await teardownIdpEnvironment(test);
    }
  });

  it("requires a shared secret when membership forwarding is enabled", async () => {
    const serviceBinding = {
      fetch: async () => new Response("ok"),
    } as unknown as Fetcher;
    const missingSecret = await setupIdpEnvironment({
      MEMBER_API: serviceBinding,
      INTERNAL_IDENTITY_SECRET: undefined,
    });
    try {
      expect(() => resolveConfig(missingSecret.env)).toThrow();
    } finally {
      await teardownIdpEnvironment(missingSecret);
    }

    const configured = await setupIdpEnvironment({
      MEMBER_API: serviceBinding,
      INTERNAL_IDENTITY_SECRET:
        "0123456789abcdef0123456789abcdef0123456789abcdef",
    });
    try {
      expect(resolveConfig(configured.env).internalIdentitySecret).toBe(
        configured.env.INTERNAL_IDENTITY_SECRET,
      );
    } finally {
      await teardownIdpEnvironment(configured);
    }
  });

  it("fails closed on public signup by default and accepts explicit enablement", async () => {
    const disabled = await setupIdpEnvironment();
    try {
      expect(resolveConfig(disabled.env).allowPublicSignup).toBe(false);
    } finally {
      await teardownIdpEnvironment(disabled);
    }

    const enabled = await setupIdpEnvironment({
      ALLOW_PUBLIC_SIGNUP: "true",
    });
    try {
      expect(resolveConfig(enabled.env).allowPublicSignup).toBe(true);
    } finally {
      await teardownIdpEnvironment(enabled);
    }

    const truthyGarbage = await setupIdpEnvironment({
      ALLOW_PUBLIC_SIGNUP: "yes",
    });
    try {
      expect(() => resolveConfig(truthyGarbage.env)).toThrow("IdP configuration is unavailable");
    } finally {
      await teardownIdpEnvironment(truthyGarbage);
    }
  });

  it("enables same-browser enforcement by default and validates explicit opt-out", async () => {
    const enabled = await setupIdpEnvironment();
    try {
      expect(resolveConfig(enabled.env).enforceSameBrowser).toBe(true);
    } finally {
      await teardownIdpEnvironment(enabled);
    }

    const disabled = await setupIdpEnvironment({
      ENFORCE_SAME_BROWSER: "false",
    });
    try {
      expect(resolveConfig(disabled.env).enforceSameBrowser).toBe(false);
    } finally {
      await teardownIdpEnvironment(disabled);
    }

    const truthyGarbage = await setupIdpEnvironment({
      ENFORCE_SAME_BROWSER: "yes",
    });
    try {
      expect(() => resolveConfig(truthyGarbage.env)).toThrow("IdP configuration is unavailable");
    } finally {
      await teardownIdpEnvironment(truthyGarbage);
    }
  });

  it("uses one strict email normalizer for operator scripts and runtime inputs", () => {
    expect(normalizeScriptEmail(" PERSON@Example.COM ")).toBe("person@example.com");
    for (const value of [
      ".person@example.com",
      "person..name@example.com",
      "person@example..com",
      "person@example",
    ]) {
      expect(() => normalizeScriptEmail(value)).toThrow();
    }
  });

  it("parses ordered versioned secrets and rejects duplicates", () => {
    expect(parseVersionedSecrets("2:0123456789abcdef0123456789abcdef,1:abcdef0123456789abcdef0123456789")).toEqual([
      { version: 2, value: "0123456789abcdef0123456789abcdef" },
      { version: 1, value: "abcdef0123456789abcdef0123456789" },
    ]);
    expect(() => parseVersionedSecrets(
      "2:0123456789abcdef0123456789abcdef,2:abcdef0123456789abcdef0123456789",
    )).toThrow();
  });
});

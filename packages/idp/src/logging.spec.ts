import { afterEach, describe, expect, it, vi } from "vitest";
import { logEvent, normalizedRoute, safeCorrelationId, safeTenantSlug } from "./logging.js";

describe("structured logging safety", () => {
  afterEach(() => vi.restoreAllMocks());

  it("publishes only allowlisted PII- and token-safe fields", () => {
    const write = vi.spyOn(console, "log").mockImplementation(() => undefined);
    logEvent({ environment: "development", logLevel: "debug" }, "info", {
      event: "token",
      route: "/api/auth/oauth2/token",
      email: "person@example.com",
      access_token: "secret-access-token",
      client_secret: "secret-client-value",
      client_id: "registered-client",
      subject_id: "11111111-1111-4111-8111-111111111111",
    });
    expect(write).toHaveBeenCalledTimes(1);
    const line = write.mock.calls[0]?.[0];
    expect(line).not.toContain("person@example.com");
    expect(line).not.toContain("secret-access-token");
    expect(line).not.toContain("secret-client-value");
    expect(line).toContain("\"client_id\":\"registered-client\"");
  });

  it("replaces unmatched attacker-controlled paths with a fixed route template", () => {
    expect(normalizedRoute("/api/auth/passkey/raw-attacker-value")).toBe("/api/auth/passkey/*");
    expect(normalizedRoute("/brand.css")).toBe("/brand.css");
    expect(normalizedRoute("/v1/membership/me")).toBe("/v1/*");
    expect(normalizedRoute("/untrusted/raw-value")).toBe("/unmatched");
  });

  it("publishes bounded tenant and correlation fields", () => {
    expect(safeTenantSlug("valid-tenant")).toBe("valid-tenant");
    expect(safeTenantSlug("../attacker")).toBeUndefined();
    expect(safeCorrelationId("11111111-1111-4111-8111-111111111111"))
      .toBe("11111111-1111-4111-8111-111111111111");
    expect(safeCorrelationId("bad")).toBeUndefined();
  });
});

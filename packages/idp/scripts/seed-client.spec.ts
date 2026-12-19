import { describe, expect, it } from "vitest";
import { postLogoutRedirectsFor } from "./seed-client.js";

describe("seed-client post-logout redirect derivation", () => {
  it("registers both origin spellings the SDK family emits", () => {
    expect(postLogoutRedirectsFor([
      "https://demo.sourcemarketingconsulting.com/auth/callback",
      "https://app.example.com/auth/callback",
    ])).toEqual([
      "https://demo.sourcemarketingconsulting.com",
      "https://demo.sourcemarketingconsulting.com/",
      "https://app.example.com",
      "https://app.example.com/",
    ]);
  });

  it("de-duplicates redirect URIs that share an origin", () => {
    expect(postLogoutRedirectsFor([
      "https://app.example.com/auth/callback",
      "https://app.example.com/other/callback",
    ])).toEqual([
      "https://app.example.com",
      "https://app.example.com/",
    ]);
  });
});

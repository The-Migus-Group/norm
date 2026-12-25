import { describe, expect, it } from "vitest";
import {
  renderContactEmail,
  renderMagicLinkEmail,
  renderMembershipApplicationPendingEmail,
  renderPersonActionEmail,
} from "./template.js";

describe("magic-link email templates", () => {
  it("renders tenant branding, an embedded confirmation link, and text fallback", () => {
    const message = renderMagicLinkEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
      },
      "https://login.example.com/sign-in/email?token=test",
    );

    expect(message.subject).toBe("Sign in to Example Organization");
    expect(message.html).toContain("<!DOCTYPE html>");
    expect(message.html).toContain('href="https://login.example.com/sign-in/email?token=test"');
    expect(message.html).toContain("Continue to Example Organization");
    expect(message.html).toContain("transactional sign-in email from Example Organization");
    expect(message.text).toContain("https://login.example.com/sign-in/email?token=test");
  });

  it("renders membership application copy when requested", () => {
    const message = renderMagicLinkEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
      },
      "https://login.example.com/sign-in/email?token=test",
      { flow: "membership" },
    );

    expect(message.subject).toBe("Your membership application for Example Organization");
    expect(message.html).toContain("membership application");
    expect(message.html).toContain("Continue your application");
    expect(message.html).toContain(
      "You asked to start a membership application to Example Organization",
    );
    expect(message.html).toContain(
      "transactional membership application email from Example Organization",
    );
    expect(message.html).not.toContain("secure sign in");
    expect(message.text).toContain(
      "You asked to start a membership application to Example Organization",
    );
    expect(message.text).toContain(
      "transactional membership application email from Example Organization",
    );
  });

  it("escapes tenant-owned display values", () => {
    const message = renderMagicLinkEmail(
      {
        clientId: "unsafe",
        displayName: "Example <script>",
        emailFromName: "Example",
      },
      "https://login.example.com/sign-in/email?token=test",
    );

    expect(message.subject).toContain("Example <script>");
    expect(message.html).not.toContain("<script>");
    expect(message.html).toContain("Example &lt;script&gt;");
  });

  it("uses the tenant-owned palette snapshot and fonts", () => {
    const message = renderMagicLinkEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
        branding: {
          palette: {
            primary: "#243A76",
            primaryForeground: "#14224A",
            accent: "#73B24D",
            accentForeground: "#14224A",
            secondary: "#91D1DA",
            secondaryForeground: "#243A76",
            support: "#2A693F",
            coral: "#EE7564",
            coralInk: "#B4422F",
            sand: "#E7D9BF",
            background: "#FFFFFF",
            foreground: "#243A76",
            muted: "#555555",
            border: "#E0E3EC",
          },
          fonts: {
            sans: "Open Sans",
            display: "Open Sans",
            button: "Roboto",
            condensed: "Roboto Condensed",
          },
          source: {
            kind: "lovable-export",
            sha256: "89332083705ba6f749e977606a3bcd10fa3a45e75e44267ab9be05c01e9f44ed",
            revision: "example-brand-snapshot",
          },
        },
      },
      "https://login.example.com/sign-in/email?token=test",
    );

    expect(message.html).toContain("background:#243A76");
    expect(message.html).toContain("background:#73B24D");
    expect(message.html).toContain("color:#14224A");
    expect(message.html).toContain("Open Sans");
    expect(message.html).toContain("Roboto");
  });

  it("renders contact messages with conservative tenant branding and escaped content", () => {
    const message = renderContactEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
      },
      {
        id: "11111111-1111-4111-8111-111111111111",
        subjectLabel: "Events",
        name: "Person <script>",
        email: "person@example.com",
        organization: "Example & Co.",
        message: "Please <b>reply</b>.",
      },
    );
    expect(message.subject).toBe("[Example Organization] Events contact");
    expect(message.html).toContain("background:#FAFAFA");
    expect(message.html).toContain("Person &lt;script&gt;");
    expect(message.html).toContain("Please &lt;b&gt;reply&lt;/b&gt;.");
    expect(message.html).not.toContain("<script>");
    expect(message.text).toContain("Organization: Example & Co.");
  });

  it("renders conservative pending-application notifications for administrators", () => {
    const message = renderMembershipApplicationPendingEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        applicantName: "Applicant One",
        applicantEmail: "applicant@example.com",
        submittedAt: "2026-12-10T12:30:00.000Z",
      },
    );
    expect(message.subject).toBe(
      "Membership application awaiting review: Applicant One",
    );
    expect(message.html).toContain("Administrative notification from Example Organization");
    expect(message.html).toContain("2026-12-10 12:30:00Z");
    expect(message.text).toContain("applicant@example.com");
  });

  it("renders person-action confirmation links as transactional email", () => {
    const message = renderPersonActionEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
      },
      {
        purpose: "confirm_relationship",
        relationType: "event_attendee",
        url: "https://app.example.com/engagement/confirm#token=secret",
      },
    );
    expect(message.subject).toContain("Confirm your event registration");
    expect(message.html).toContain(
      "https://app.example.com/engagement/confirm#token=secret",
    );
    expect(message.html).toContain("transactional event registration notice");
    expect(message.text).toContain("If you did not request this");
  });

  it("renders purpose-specific communication preference reconfirmation email", () => {
    const message = renderPersonActionEmail(
      {
        clientId: "example-client",
        displayName: "Example Organization",
        emailFromName: "Example Organization",
      },
      {
        purpose: "confirm_communication_preferences",
        relationType: null,
        url: "https://app.example.com/engagement/confirm#token=private-signed-action",
      },
    );

    expect(message.subject).toBe(
      "Example Organization: confirm your email preferences",
    );
    expect(message.html).toContain(
      "You can choose Monthly Newsletter and/or Sponsor Job Board emails",
    );
    expect(message.html).toContain(
      "No communication preferences change until you confirm your choices.",
    );
    expect(message.html).toContain(
      "The private signed link in this email is the only confirmation mechanism, and it expires.",
    );
    expect(message.html).toContain("This is not marketing content.");
    expect(message.html).toContain(
      'href="https://app.example.com/engagement/confirm#token=private-signed-action"',
    );
    expect(message.text).toContain(
      "Monthly Newsletter and/or Sponsor Job Board emails",
    );
    expect(message.text).toContain(
      "No communication preferences change until you confirm your choices.",
    );
    expect(message.text).toContain(
      "The private signed link in this email is the only confirmation mechanism, and it expires.",
    );
    expect(message.text).toContain("This is not marketing content.");
    expect(message.text).toContain(
      "https://app.example.com/engagement/confirm#token=private-signed-action",
    );
  });
});

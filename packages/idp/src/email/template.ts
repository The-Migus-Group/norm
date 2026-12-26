import type { TenantBrand } from "../tenant.js";

const EMAIL_FONT_STACK =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export interface MagicLinkEmail {
  subject: string;
  html: string;
  text: string;
}

export type MagicLinkFlow = "signin" | "membership";

export interface MagicLinkEmailOptions {
  expiresInMinutes?: number;
  flow?: MagicLinkFlow;
}

export interface ContactEmailTemplateInput {
  id: string;
  subjectLabel: string;
  name: string;
  email: string;
  organization?: string;
  phone?: string;
  message: string;
}

export interface MembershipApplicationPendingTemplateInput {
  id: string;
  applicantName: string;
  applicantEmail: string;
  submittedAt: string;
}

export interface MembershipApplicationDecisionTemplateInput {
  applicantName: string;
  status: "approved" | "rejected";
}

export interface PersonActionTemplateInput {
  purpose: string;
  relationType: string | null;
  url: string;
}

export function renderMagicLinkEmail(
  tenant: TenantBrand,
  url: string,
  options: MagicLinkEmailOptions = {},
): MagicLinkEmail {
  const expiresInMinutes = options.expiresInMinutes ?? 10;
  const flow = options.flow ?? "signin";
  const displayName = tenant.displayName;
  const safeDisplayName = escapeEmailHtml(displayName);
  const safeUrl = escapeEmailHtml(url);
  const isMembership = flow === "membership";
  const subject = isMembership
    ? `Your membership application for ${tenant.displayName}`
    : `Sign in to ${tenant.displayName}`;
  const heading = isMembership
    ? `${safeDisplayName} membership application`
    : `${safeDisplayName} secure sign in`;
  const introText = isMembership
    ? `You asked to start a membership application to ${displayName} with this email address.`
    : `You asked to sign in to ${displayName} with this email address.`;
  const intro = escapeEmailHtml(introText);
  const buttonLabel = isMembership
    ? `Continue your application`
    : `Continue to ${displayName}`;
  const footer = isMembership
    ? `This is a transactional membership application email from ${displayName}.`
    : `This is a transactional sign-in email from ${displayName}.`;
  const theme = emailTheme(tenant);
  const safeBody = `
        <h1 style="font-family:${theme.sansFont};margin:0 0 16px;font-size:24px;color:${theme.palette.foreground};">${heading}</h1>
        <p style="margin:0 0 16px;color:${theme.palette.foreground};">${intro}</p>
        <p style="margin:0 0 24px;color:${theme.palette.muted};">Confirm within ${expiresInMinutes} minutes to continue.</p>
        ${renderEmailButton(safeUrl, buttonLabel, theme, true)}
        <p style="margin:0 0 16px;color:${theme.palette.muted};font-size:14px;">If you did not request this ${isMembership ? "application" : "sign-in"}, you can ignore this email.</p>
        <p style="margin:24px 0 0;padding:16px;background:${theme.palette.sand};border-radius:8px;word-break:break-all;font-size:13px;color:${theme.palette.muted};">If the button does not open, copy and paste this URL into your browser:<br><a href="${safeUrl}" style="color:${theme.palette.secondaryForeground};text-decoration:none;">${safeUrl}</a></p>`;
  return {
    subject,
    html: renderEmailShell(tenant, safeBody, {
      style: "branded",
      footer,
    }),
    text: `${introText}

Confirm within ${expiresInMinutes} minutes:
${url}

If you did not request this ${isMembership ? "application" : "sign-in"}, you can ignore this email.

${footer}`,
  };
}

export function renderContactEmail(
  tenant: TenantBrand,
  input: ContactEmailTemplateInput,
): MagicLinkEmail {
  const displayName = tenant.displayName;
  const theme = emailTheme(tenant);
  const details: Array<readonly [string, string]> = [
    ["Request", input.id],
    ["Subject", input.subjectLabel],
    ["Name", input.name],
    ["Email", input.email],
    ...(input.organization ? [["Organization", input.organization] as const] : []),
    ...(input.phone ? [["Phone", input.phone] as const] : []),
  ];
  const body = `
        <h1 style="margin:0 0 8px;font-size:22px;color:${theme.palette.foreground};">${escapeEmailHtml(input.subjectLabel)} contact request</h1>
        <p style="margin:0 0 20px;color:${theme.palette.muted};font-size:14px;">A new contact request was submitted to ${escapeEmailHtml(displayName)}.</p>
        ${renderEmailDetailsTable(details)}
        <div style="margin-top:20px;padding:16px;background:#F7F8FA;border:1px solid ${theme.palette.border};border-radius:6px;white-space:pre-wrap;color:${theme.palette.foreground};font-size:14px;">${escapeEmailHtml(input.message)}</div>`;
  return {
    subject: `[${displayName}] ${input.subjectLabel} contact`,
    html: renderEmailShell(tenant, body, {
      style: "administrative",
      footer: `Contact notification from ${displayName}. Reply directly to respond to the sender.`,
    }),
    text: [
      `${input.subjectLabel} contact request`,
      "",
      `Request: ${input.id}`,
      `Subject: ${input.subjectLabel}`,
      `Name: ${input.name}`,
      `Email: ${input.email}`,
      ...(input.organization ? [`Organization: ${input.organization}`] : []),
      ...(input.phone ? [`Phone: ${input.phone}`] : []),
      "",
      input.message,
      "",
      `Contact notification from ${displayName}.`,
    ].join("\n"),
  };
}

export function renderMembershipApplicationPendingEmail(
  tenant: TenantBrand,
  input: MembershipApplicationPendingTemplateInput,
): MagicLinkEmail {
  const theme = emailTheme(tenant);
  const subject = `Membership application awaiting review: ${input.applicantName}`;
  const body = `
        <h1 style="margin:0 0 8px;font-size:22px;color:${theme.palette.foreground};">Membership application awaiting review</h1>
        <p style="margin:0 0 20px;color:${theme.palette.muted};font-size:14px;">A new membership application is pending for ${escapeEmailHtml(tenant.displayName)}.</p>
        ${renderEmailDetailsTable([
          ["Applicant", input.applicantName],
          ["Email", input.applicantEmail],
          ["Application", input.id],
          ["Submitted", formatEmailDate(input.submittedAt)],
        ])}
        <p style="margin:20px 0 0;color:${theme.palette.muted};font-size:14px;">Review this application in the tenant administration interface.</p>`;
  return {
    subject,
    html: renderEmailShell(tenant, body, {
      style: "administrative",
      footer: `Administrative notification from ${tenant.displayName}.`,
    }),
    text: [
      "Membership application awaiting review",
      "",
      `Applicant: ${input.applicantName}`,
      `Email: ${input.applicantEmail}`,
      `Application: ${input.id}`,
      `Submitted: ${formatEmailDate(input.submittedAt)}`,
      "",
      `Review this application in the ${tenant.displayName} administration interface.`,
    ].join("\n"),
  };
}

export function renderMembershipApplicationDecisionEmail(
  tenant: TenantBrand,
  input: MembershipApplicationDecisionTemplateInput,
): MagicLinkEmail {
  const theme = emailTheme(tenant);
  const approved = input.status === "approved";
  const heading = approved
    ? "Your membership application was approved"
    : "Your membership application was not approved";
  const intro = approved
    ? `Welcome to ${tenant.displayName}. Your application has been approved and your membership is active.`
    : `The ${tenant.displayName} membership team has not approved your application at this time.`;
  const body = `
        <h1 style="margin:0 0 16px;font-size:24px;color:${theme.palette.foreground};">${escapeEmailHtml(heading)}</h1>
        <p style="margin:0 0 16px;color:${theme.palette.foreground};">Hello ${escapeEmailHtml(input.applicantName)},</p>
        <p style="margin:0 0 16px;color:${theme.palette.foreground};">${escapeEmailHtml(intro)}</p>
        ${approved
          ? ""
          : `<p style="margin:0;color:${theme.palette.muted};font-size:14px;">If you have questions, contact ${escapeEmailHtml(tenant.displayName)} using the usual contact route.</p>`}`;
  return {
    subject: `${tenant.displayName}: ${heading}`,
    html: renderEmailShell(tenant, body, {
      style: "branded",
      footer: `This is a transactional membership notice from ${tenant.displayName}.`,
    }),
    text: [
      heading,
      "",
      `Hello ${input.applicantName},`,
      "",
      intro,
      ...(approved
        ? []
        : ["", `If you have questions, contact ${tenant.displayName} using the usual contact route.`]),
      "",
      `This is a transactional membership notice from ${tenant.displayName}.`,
    ].join("\n"),
  };
}

export function renderPersonActionEmail(
  tenant: TenantBrand,
  input: PersonActionTemplateInput,
): MagicLinkEmail {
  if (input.purpose === "confirm_communication_preferences") {
    return renderCommunicationPreferencesActionEmail(tenant, input.url);
  }

  const theme = emailTheme(tenant);
  const cancelling = input.purpose === "cancel_relationship";
  const newsletter = input.relationType === "newsletter_subscriber";
  const event = input.relationType === "event_attendee";
  const label = newsletter
    ? "newsletter subscription"
    : event
      ? "event registration"
      : "request";
  const heading = cancelling
    ? `Confirm cancellation of your ${label}`
    : `Confirm your ${label}`;
  const intro = cancelling
    ? `Use the link below to confirm that ${tenant.displayName} should end this ${label}.`
    : `Use the link below to verify your email address and confirm your ${label} with ${tenant.displayName}.`;
  const safeUrl = escapeEmailHtml(input.url);
  const buttonLabel = cancelling ? "Confirm cancellation" : "Confirm request";
  const body = `
        <h1 style="margin:0 0 16px;font-size:24px;color:${theme.palette.foreground};">${escapeEmailHtml(heading)}</h1>
        <p style="margin:0 0 20px;color:${theme.palette.foreground};">${escapeEmailHtml(intro)}</p>
        ${renderEmailButton(safeUrl, buttonLabel, theme, true)}
        <p style="margin:20px 0 0;color:${theme.palette.muted};font-size:14px;">If you did not request this, you can ignore this email.</p>`;
  return {
    subject: `${tenant.displayName}: ${heading}`,
    html: renderEmailShell(tenant, body, {
      style: "branded",
      footer: `This is a transactional ${label} notice from ${tenant.displayName}.`,
    }),
    text: [
      heading,
      "",
      intro,
      "",
      input.url,
      "",
      "If you did not request this, you can ignore this email.",
      "",
      `This is a transactional ${label} notice from ${tenant.displayName}.`,
    ].join("\n"),
  };
}

function renderCommunicationPreferencesActionEmail(
  tenant: TenantBrand,
  url: string,
): MagicLinkEmail {
  const theme = emailTheme(tenant);
  const heading = "Confirm your email preferences";
  const intro =
    `You can choose Monthly Newsletter and/or Sponsor Job Board emails from ${tenant.displayName}.`;
  const unchanged =
    "No communication preferences change until you confirm your choices.";
  const privateLink =
    "The private signed link in this email is the only confirmation mechanism, and it expires.";
  const transactional =
    "This is not marketing content. It is a transactional email to confirm your communication choices.";
  const safeUrl = escapeEmailHtml(url);
  const body = `
        <h1 style="margin:0 0 16px;font-size:24px;color:${theme.palette.foreground};">${heading}</h1>
        <p style="margin:0 0 16px;color:${theme.palette.foreground};">${escapeEmailHtml(intro)}</p>
        <p style="margin:0 0 16px;color:${theme.palette.foreground};">${unchanged}</p>
        ${renderEmailButton(safeUrl, "Review and confirm preferences", theme, true)}
        <p style="margin:20px 0 0;color:${theme.palette.muted};font-size:14px;">${privateLink}</p>
        <p style="margin:12px 0 0;color:${theme.palette.muted};font-size:14px;">${transactional}</p>`;
  return {
    subject: `${tenant.displayName}: confirm your email preferences`,
    html: renderEmailShell(tenant, body, {
      style: "branded",
      footer: `This is a transactional communication-preference notice from ${tenant.displayName}.`,
    }),
    text: [
      heading,
      "",
      intro,
      "",
      unchanged,
      "",
      url,
      "",
      privateLink,
      "",
      transactional,
      "",
      `This is a transactional communication-preference notice from ${tenant.displayName}.`,
    ].join("\n"),
  };
}

interface EmailTheme {
  palette: NonNullable<TenantBrand["branding"]>["palette"];
  sansFont: string;
  buttonFont: string;
}

function emailTheme(tenant: TenantBrand): EmailTheme {
  const palette = tenant.branding?.palette ?? {
    primary: "#244434",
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
    border: "#D8DED9",
  };
  const fonts = tenant.branding?.fonts ?? {
    sans: "Open Sans",
    display: "Open Sans",
    button: "Roboto",
    condensed: "Roboto Condensed",
  };
  return {
    palette,
    sansFont: escapeEmailHtml(quoteFontFamily(fonts.sans)),
    buttonFont: escapeEmailHtml(quoteFontFamily(fonts.button)),
  };
}

function renderEmailShell(
  tenant: TenantBrand,
  body: string,
  options: { style: "branded" | "administrative"; footer: string },
): string {
  const theme = emailTheme(tenant);
  const administrative = options.style === "administrative";
  const displayName = escapeEmailHtml(tenant.displayName);
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:${theme.sansFont},${EMAIL_FONT_STACK};line-height:1.6;color:${theme.palette.foreground};background:${administrative ? "#F3F4F6" : theme.palette.sand};margin:0;padding:0;">
  <div style="padding:40px 20px;">
    <div style="max-width:540px;margin:0 auto;background:${theme.palette.background};border:1px solid ${theme.palette.border};border-radius:${administrative ? "6px" : "12px"};overflow:hidden;">
      <div style="padding:${administrative ? "16px 28px" : "20px 32px"};background:${administrative ? "#FAFAFA" : theme.palette.primary};text-align:${administrative ? "left" : "center"};${administrative ? `border-bottom:1px solid ${theme.palette.border};` : ""}">
        <span style="font-family:${theme.sansFont},${EMAIL_FONT_STACK};font-size:17px;font-weight:700;color:${administrative ? theme.palette.foreground : theme.palette.background};">${displayName}</span>
      </div>
      <div style="padding:${administrative ? "28px" : "32px"};">${body}
      </div>
      <div style="padding:16px 32px;border-top:1px solid ${theme.palette.border};text-align:center;font-size:12px;line-height:1.5;color:${theme.palette.muted};">${escapeEmailHtml(options.footer)}</div>
    </div>
  </div>
</body>
</html>`;
}

function renderEmailButton(
  url: string,
  label: string,
  theme: EmailTheme,
  primary: boolean,
): string {
  return `<div style="text-align:center;margin:28px 0;">
          <a href="${url}" style="font-family:${theme.buttonFont},${EMAIL_FONT_STACK};display:inline-block;background:${primary ? theme.palette.accent : theme.palette.primary};color:${primary ? theme.palette.accentForeground : theme.palette.primaryForeground};padding:13px 24px;border-radius:8px;text-decoration:none;font-weight:700;">${escapeEmailHtml(label)}</a>
        </div>`;
}

function renderEmailDetailsTable(rows: ReadonlyArray<readonly [string, string]>): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;margin:12px 0;">
        ${rows.map(([label, value]) => `<tr>
          <td style="padding:7px 14px 7px 0;color:#6B7280;font-size:13px;vertical-align:top;white-space:nowrap;">${escapeEmailHtml(label)}</td>
          <td style="padding:7px 0;color:#1F2937;font-size:13px;vertical-align:top;word-break:break-word;">${escapeEmailHtml(value)}</td>
        </tr>`).join("")}
      </table>`;
}

function quoteFontFamily(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

function formatEmailDate(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toISOString().replace(".000", "").replace("T", " ");
}

export function escapeEmailHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#x27;");
}

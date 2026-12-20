import { z } from "zod";
import { parseMembershipRoles } from "./role-utils.js";

export const DEFAULT_CONTACT_ROUTES = [
  { subject: "general", displayName: "General inquiry" },
  { subject: "sponsorship", displayName: "Sponsorship" },
  { subject: "membership", displayName: "Membership" },
  { subject: "events", displayName: "Events" },
  { subject: "media", displayName: "Media and press" },
] as const;

export type ContactSubject = string;
export type ContactRouteMode = "tenant_contacts" | "custom";

export interface ContactRoute {
  subject: ContactSubject;
  displayName: string;
  description?: string;
  mode: ContactRouteMode;
  recipients: string[];
  updatedAt: string | null;
}

interface ContactRouteRow {
  subject: string;
  displayName: string;
  description: string | null;
  sortOrder: number;
  mode: ContactRouteMode;
  recipientsJson: string | null;
  updatedAt: string;
}

interface AdminRecipientRow {
  email: string | null;
  rolesJson: string;
}

const recipientListSchema = z.array(z.email().max(254))
  .min(1)
  .max(50)
  .refine(
    (recipients) =>
      new Set(recipients.map((recipient) => recipient.trim().toLowerCase())).size
        === recipients.length,
    "Contact recipients must be unique",
  );

export const CONTACT_BODY_LIMIT = 16_384;
export const CONTACT_NAME_LIMIT = 200;
export const CONTACT_MESSAGE_LIMIT = 8_000;
export const CONTACT_RECIPIENT_LIMIT = 50;
export const CONTACT_TURNSTILE_ACTION = "contact";
export const AUDIENCE_TURNSTILE_ACTION = "audience";

export class ContactRoutingError extends Error {
  constructor() {
    super("Contact routing is unavailable");
    this.name = "ContactRoutingError";
  }
}

export class TurnstileRejected extends Error {
  constructor() {
    super("Turnstile verification failed");
    this.name = "TurnstileRejected";
  }
}

export class TurnstileUnavailable extends Error {
  constructor() {
    super("Turnstile verification is unavailable");
    this.name = "TurnstileUnavailable";
  }
}

export function contactSubject(
  routes: ContactRoute[],
  subject: string,
): ContactRoute | null {
  return routes.find((entry) => entry.subject === subject) ?? null;
}

export function normalizedContactRecipients(values: string[]): string[] | null {
  const normalized = values.map((value) => value.trim().toLowerCase());
  const parsed = recipientListSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

export async function validateCustomContactRecipients(
  database: D1Database,
  issuer: string,
  recipients: string[],
): Promise<boolean> {
  const result = await readActiveRoutingMembers(database, issuer);
  const allowed = new Set(
    result.results.flatMap((row) => {
      if (!row.email) return [];
      const roles = parseRoles(row.rolesJson);
      if (
        !roles.includes("tenant_admin") &&
        !roles.includes("delegate_admin") &&
        !roles.includes("tenant_contact") &&
        !roles.includes("delegate_contact")
      ) {
        return [];
      }
      return [row.email.trim().toLowerCase()];
    }),
  );
  return recipients.every((recipient) => allowed.has(recipient));
}

export async function readContactSubjects(
  database: D1Database,
  issuer: string,
): Promise<Array<Pick<ContactRoute, "subject" | "displayName" | "description">>> {
  const definitions = await readContactRouteDefinitions(database, issuer);
  return definitions.map(({ subject, displayName, description }) => ({
    subject,
    displayName,
    ...(description ? { description } : {}),
  }));
}

export async function readContactRoutes(
  database: D1Database,
  issuer: string,
): Promise<ContactRoute[]> {
  const [definitions, routingMembers] = await Promise.all([
    readContactRouteDefinitions(database, issuer),
    readActiveRoutingMembers(database, issuer),
  ]);
  const tenantContacts = routingMembers.results.flatMap((row) => {
    if (!row.email) return [];
    const roles = parseRoles(row.rolesJson);
    if (!roles.includes("tenant_contact")) return [];
    return [row.email.trim().toLowerCase()];
  });
  const uniqueTenantContacts = [...new Set(tenantContacts)];
  if (
    uniqueTenantContacts.length > 0 &&
    !recipientListSchema.safeParse(uniqueTenantContacts).success
  ) {
    throw new ContactRoutingError();
  }
  const allowedCustomRecipients = new Set(
    routingMembers.results.flatMap((row) => {
      if (!row.email) return [];
      const roles = parseRoles(row.rolesJson);
      if (
        !roles.includes("tenant_admin") &&
        !roles.includes("delegate_admin") &&
        !roles.includes("tenant_contact") &&
        !roles.includes("delegate_contact")
      ) {
        return [];
      }
      return [row.email.trim().toLowerCase()];
    }),
  );

  return definitions.map((definition) => {
    if (definition.mode === "tenant_contacts") {
      return {
        subject: definition.subject,
        displayName: definition.displayName,
        ...(definition.description ? { description: definition.description } : {}),
        mode: "tenant_contacts",
        recipients: uniqueTenantContacts,
        updatedAt: definition.updatedAt || null,
      };
    }
    const recipients = parseStoredRecipients(definition.recipientsJson);
    if (!recipients.every((recipient) => allowedCustomRecipients.has(recipient))) {
      throw new ContactRoutingError();
    }
    return {
      subject: definition.subject,
      displayName: definition.displayName,
      ...(definition.description ? { description: definition.description } : {}),
      mode: "custom",
      recipients,
      updatedAt: definition.updatedAt,
    };
  });
}

export async function updateContactRoute(
  database: D1Database,
  issuer: string,
  actorSubject: string,
  route: ContactRoute,
  mode: ContactRouteMode,
  recipients: string[],
  configured: boolean,
  sortOrder: number,
): Promise<void> {
  const now = new Date().toISOString();
  const routingChange = mode === "tenant_contacts" && !configured
    ? database.prepare(
        `DELETE FROM contact_route
         WHERE issuer = ? AND subject = ?`,
      ).bind(issuer, route.subject)
    : database.prepare(
        `INSERT INTO contact_route (
           issuer, subject, displayName, description, sortOrder, mode,
           recipientsJson, updatedBy, updatedAt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(issuer, subject) DO UPDATE SET
           displayName = excluded.displayName,
           description = excluded.description,
           sortOrder = excluded.sortOrder,
           mode = excluded.mode,
           recipientsJson = excluded.recipientsJson,
           updatedBy = excluded.updatedBy,
           updatedAt = excluded.updatedAt`,
      ).bind(
        issuer,
        route.subject,
        route.displayName,
        route.description ?? null,
        sortOrder,
        mode,
        mode === "custom" ? JSON.stringify(recipients) : "[]",
        actorSubject,
        now,
      );
  const audit = database.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     ) VALUES (?, ?, ?, 'contact_routing_updated', NULL, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    issuer,
    actorSubject,
    JSON.stringify({
      subject: route.subject,
      mode,
      recipientCount: recipients.length,
    }),
    now,
  );
  await database.batch([routingChange, audit]);
}

export async function contactCatalogIsConfigured(
  database: D1Database,
  issuer: string,
): Promise<boolean> {
  return Boolean(await database.prepare(
    `SELECT 1
     FROM contact_route_catalog
     WHERE issuer = ?`,
  ).bind(issuer).first());
}

export async function replaceContactRoutes(
  database: D1Database,
  issuer: string,
  actorSubject: string,
  routes: Array<{
    subject: string;
    displayName: string;
    description?: string;
    mode: ContactRouteMode;
    recipients: string[];
  }>,
): Promise<void> {
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    database.prepare("DELETE FROM contact_route WHERE issuer = ?").bind(issuer),
    database.prepare(
      `INSERT INTO contact_route_catalog (issuer, updatedBy, updatedAt)
       VALUES (?, ?, ?)
       ON CONFLICT(issuer) DO UPDATE SET
         updatedBy = excluded.updatedBy,
         updatedAt = excluded.updatedAt`,
    ).bind(issuer, actorSubject, now),
  ];
  routes.forEach((route, sortOrder) => {
    statements.push(database.prepare(
      `INSERT INTO contact_route (
         issuer, subject, displayName, description, sortOrder, mode,
         recipientsJson, updatedBy, updatedAt
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      issuer,
      route.subject,
      route.displayName,
      route.description ?? null,
      sortOrder,
      route.mode,
      route.mode === "custom" ? JSON.stringify(route.recipients) : "[]",
      actorSubject,
      now,
    ));
  });
  statements.push(database.prepare(
    `INSERT INTO admin_audit (
       id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
     ) VALUES (?, ?, ?, 'contact_route_catalog_replaced', NULL, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    issuer,
    actorSubject,
    JSON.stringify({
      routeCount: routes.length,
      subjects: routes.map((route) => route.subject),
    }),
    now,
  ));
  await database.batch(statements);
}

export async function resetContactRoutes(
  database: D1Database,
  issuer: string,
  actorSubject: string,
): Promise<void> {
  const now = new Date().toISOString();
  await database.batch([
    database.prepare("DELETE FROM contact_route WHERE issuer = ?").bind(issuer),
    database.prepare("DELETE FROM contact_route_catalog WHERE issuer = ?").bind(issuer),
    database.prepare(
      `INSERT INTO admin_audit (
         id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
       ) VALUES (?, ?, ?, 'contact_route_catalog_reset', NULL, '{}', ?)`,
    ).bind(crypto.randomUUID(), issuer, actorSubject, now),
  ]);
}

export async function verifyContactTurnstile(input: {
  secret?: string;
  token: string;
  remoteIp: string | null;
  expectedHostnames: ReadonlySet<string>;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  return verifyTurnstile(input, CONTACT_TURNSTILE_ACTION);
}

export async function verifyAudienceTurnstile(input: {
  secret?: string;
  token: string;
  remoteIp: string | null;
  expectedHostnames: ReadonlySet<string>;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  return verifyTurnstile(input, AUDIENCE_TURNSTILE_ACTION);
}

async function verifyTurnstile(
  input: {
    secret?: string;
    token: string;
    remoteIp: string | null;
    expectedHostnames: ReadonlySet<string>;
    fetchImpl?: typeof fetch;
  },
  expectedAction: string,
): Promise<void> {
  if (!input.secret || input.secret.length < 16 || input.expectedHostnames.size === 0) {
    throw new TurnstileUnavailable();
  }
  const body = new URLSearchParams({
    secret: input.secret,
    response: input.token,
  });
  if (input.remoteIp && input.remoteIp.length <= 128) {
    body.set("remoteip", input.remoteIp);
  }
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.timeout(10_000),
        body,
      },
    );
  } catch {
    throw new TurnstileUnavailable();
  }
  if (!response.ok) throw new TurnstileUnavailable();
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new TurnstileUnavailable();
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new TurnstileUnavailable();
  }
  const verification = result as Record<string, unknown>;
  if (
    verification.success !== true ||
    verification.action !== expectedAction ||
    typeof verification.hostname !== "string" ||
    !input.expectedHostnames.has(verification.hostname)
  ) {
    throw new TurnstileRejected();
  }
}

function parseStoredRecipients(value: string | null): string[] {
  if (!value) throw new ContactRoutingError();
  try {
    const parsed = recipientListSchema.safeParse(
      (JSON.parse(value) as unknown[]).map((recipient) =>
        typeof recipient === "string" ? recipient.trim().toLowerCase() : recipient
      ),
    );
    if (!parsed.success) throw new ContactRoutingError();
    return parsed.data;
  } catch (error) {
    if (error instanceof ContactRoutingError) throw error;
    throw new ContactRoutingError();
  }
}

async function readContactRouteDefinitions(
  database: D1Database,
  issuer: string,
): Promise<ContactRouteRow[]> {
  const [routes, configured] = await Promise.all([
    database.prepare(
      `SELECT subject, displayName, description, sortOrder, mode,
         recipientsJson, updatedAt
       FROM contact_route
       WHERE issuer = ?
       ORDER BY sortOrder, subject`,
    ).bind(issuer).all<ContactRouteRow>(),
    database.prepare(
      `SELECT 1 AS configured
       FROM contact_route_catalog
       WHERE issuer = ?`,
    ).bind(issuer).first<{ configured: number }>(),
  ]);
  if (configured) {
    if (routes.results.length === 0) throw new ContactRoutingError();
    return routes.results;
  }
  const overrides = new Map(routes.results.map((route) => [route.subject, route]));
  return DEFAULT_CONTACT_ROUTES.map((route, sortOrder) => {
    const stored = overrides.get(route.subject);
    return stored ?? {
      ...route,
      description: null,
      sortOrder,
      mode: "tenant_contacts" as const,
      recipientsJson: null,
      updatedAt: "",
    };
  });
}

async function readActiveRoutingMembers(
  database: D1Database,
  issuer: string,
): Promise<D1Result<AdminRecipientRow>> {
  return database.prepare(
    `SELECT identityEmail AS email, rolesJson
     FROM membership
     WHERE issuer = ? AND status = 'active' AND identityEmail IS NOT NULL
       AND (
         rolesJson LIKE '%tenant_admin%'
         OR rolesJson LIKE '%delegate_admin%'
         OR rolesJson LIKE '%tenant_contact%'
         OR rolesJson LIKE '%delegate_contact%'
       )
     ORDER BY identityEmail, subject`,
  ).bind(issuer).all<AdminRecipientRow>();
}

function parseRoles(value: string): string[] {
  return parseMembershipRoles(value);
}

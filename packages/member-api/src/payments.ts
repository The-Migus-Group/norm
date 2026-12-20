import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  constantTimeSecretEqual,
  sha256Base64Url,
} from "./internal-identity.js";
import {
  findPersonByEmail,
  PersonNotFoundError,
  readCanonicalPerson,
} from "./people.js";
import type { AppBindings, Variables } from "./worker.js";

type PaymentContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type PaymentApp = Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

export interface PaymentDependencies {
  requireDelegateAdmin?: (
    database: D1Database,
    issuer: string,
    identity: Variables["identity"],
  ) => Promise<unknown>;
  requireTenantAdmin?: (
    database: D1Database,
    issuer: string,
    identity: Variables["identity"],
  ) => Promise<unknown>;
}

export interface PaymentRecord {
  id: string;
  issuer: string;
  tenantId: string;
  personId: string | null;
  relationshipId: string | null;
  provider: string;
  providerPaymentId: string;
  providerCustomerId: string | null;
  paymentType: string;
  status: string;
  amountMinor: number;
  currency: string;
  occurredAt: string | null;
  reconciliationStatus: "matched" | "unmatched" | "ignored";
  matchMethod: string | null;
  referenceJson: string;
  createdAt: string;
  updatedAt: string;
}

interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: {
    object: Record<string, unknown>;
  };
}

const MAX_STRIPE_BODY = 256 * 1024;
const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;
const identifier = z.string().trim().min(1).max(240);
const paymentListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().trim().max(2048).optional(),
  personId: identifier.optional(),
  relationshipId: identifier.optional(),
  status: z.string().trim().min(1).max(100).optional(),
  reconciliationStatus: z.enum(["matched", "unmatched", "ignored"]).optional(),
}).strict();

const paymentReconcileSchema = z.object({
  personId: identifier.nullable().optional(),
  relationshipId: identifier.nullable().optional(),
  ignored: z.boolean().optional(),
}).strict().refine(
  (value) =>
    value.personId !== undefined ||
    value.relationshipId !== undefined ||
    value.ignored !== undefined,
  "A reconciliation update is required",
);

export function registerPaymentRoutes(
  app: PaymentApp,
  dependencies: PaymentDependencies = {},
): void {
  app.post("/webhooks/stripe", async (c) => {
    const secret = stripeWebhookSecret(c.env);
    if (!secret) return c.json({ error: "not_found" }, 404);
    try {
      await enforceWebhookRateLimit(c);
      if (
        c.req.header("content-type")?.split(";", 1)[0]
          .trim().toLowerCase() !== "application/json"
      ) {
        return c.json({ error: "invalid_request" }, 400);
      }
      const body = await readBoundedBody(c.req.raw, MAX_STRIPE_BODY);
      if (
        !body ||
        !await validStripeSignature(
          secret,
          c.req.header("Stripe-Signature"),
          body.text,
        )
      ) {
        return c.json({ error: "invalid_signature" }, 400, {
          "Cache-Control": "no-store",
        });
      }
      const event = parseStripeEvent(body.text);
      if (!event) return c.json({ error: "invalid_request" }, 400);
      const duplicate = await c.env.APP_DB.prepare(
        `SELECT 1 AS found
         FROM payment_event
         WHERE issuer = ? AND provider = 'stripe' AND providerEventId = ?`,
      ).bind(c.env.IDP_ISSUER, event.id).first<{ found: number }>();
      if (duplicate) {
        return c.json({ status: "accepted", duplicate: true }, 200, {
          "Cache-Control": "no-store",
        });
      }
      await ingestStripeEvent(c.env, event);
      return c.json({ status: "accepted" }, 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof WebhookRateLimitedError) {
        return c.json({ error: "rate_limited" }, 429);
      }
      if (error instanceof WebhookConfigurationError) {
        return c.json({ error: "service_unavailable" }, 503);
      }
      throw error;
    }
  });

  app.get("/v1/admin/payments", async (c) => {
    await requireDelegate(c, dependencies);
    const parsed = paymentListSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const page = await listPayments(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        parsed.data,
      );
      return c.json({
        payments: page.payments.map(paymentResponse),
        totalCount: page.totalCount,
        nextCursor: page.nextCursor,
      }, 200, { "Cache-Control": "no-store" });
    } catch (error) {
      if (error instanceof PaymentCursorError) {
        return c.json({ error: "invalid_cursor" }, 400);
      }
      throw error;
    }
  });

  app.patch("/v1/admin/payments/:paymentId", async (c) => {
    await requireTenant(c, dependencies);
    const parsed = paymentReconcileSchema.safeParse(
      await parseJsonBody(c.req.raw, 8_192),
    );
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    try {
      const payment = await reconcilePayment(
        c.env.APP_DB,
        c.env.IDP_ISSUER,
        c.req.param("paymentId"),
        parsed.data,
      );
      await c.env.APP_DB.prepare(
        `INSERT INTO admin_audit (
           id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
         ) VALUES (?, ?, ?, 'payment_reconciled', ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        c.env.IDP_ISSUER,
        c.get("identity").sub,
        payment.personId,
        JSON.stringify({
          paymentId: payment.id,
          reconciliationStatus: payment.reconciliationStatus,
          relationshipId: payment.relationshipId,
        }),
        new Date().toISOString(),
      ).run();
      return c.json(paymentResponse(payment), 200, {
        "Cache-Control": "no-store",
      });
    } catch (error) {
      if (error instanceof PaymentNotFoundError ||
          error instanceof PersonNotFoundError) {
        return c.json({ error: "not_found" }, 404);
      }
      throw error;
    }
  });
}

export async function readPersonPayments(
  database: D1Database,
  issuer: string,
  personId: string,
): Promise<PaymentRecord[]> {
  const result = await database.prepare(
    `WITH RECURSIVE merged_person(id) AS (
       SELECT id FROM person WHERE issuer = ? AND id = ?
       UNION
       SELECT p.id
       FROM person p
       JOIN merged_person m ON p.mergedIntoId = m.id
       WHERE p.issuer = ?
     )
     SELECT id, issuer, tenantId, personId, relationshipId, provider,
       providerPaymentId, providerCustomerId, paymentType, status, amountMinor,
       currency, occurredAt, reconciliationStatus, matchMethod, referenceJson,
       createdAt, updatedAt
     FROM payment_record
     WHERE issuer = ? AND personId IN (SELECT id FROM merged_person)
     ORDER BY occurredAt DESC, createdAt DESC, id DESC
     LIMIT 200`,
  ).bind(issuer, personId, issuer, issuer).all<PaymentRecord>();
  return result.results;
}

async function ingestStripeEvent(
  env: AppBindings,
  event: StripeEvent,
): Promise<void> {
  const object = event.data.object;
  const payment = await stripePaymentFromEvent(env, event, object);
  const now = new Date().toISOString();
  if (payment) {
    await env.APP_DB.prepare(
      `INSERT INTO payment_record (
         id, issuer, tenantId, personId, relationshipId, provider,
         providerPaymentId, providerCustomerId, paymentType, status,
         amountMinor, currency, occurredAt, reconciliationStatus, matchMethod,
         referenceJson, createdAt, updatedAt
       ) VALUES (?, ?, ?, ?, ?, 'stripe', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(issuer, provider, providerPaymentId) DO UPDATE SET
         personId = COALESCE(excluded.personId, payment_record.personId),
         relationshipId = COALESCE(
           excluded.relationshipId, payment_record.relationshipId
         ),
         providerCustomerId = COALESCE(
           excluded.providerCustomerId, payment_record.providerCustomerId
         ),
         paymentType = excluded.paymentType,
         status = excluded.status,
         amountMinor = excluded.amountMinor,
         currency = excluded.currency,
         occurredAt = COALESCE(excluded.occurredAt, payment_record.occurredAt),
         reconciliationStatus = CASE
           WHEN excluded.reconciliationStatus = 'matched'
             THEN 'matched'
           ELSE payment_record.reconciliationStatus
         END,
         matchMethod = COALESCE(
           excluded.matchMethod, payment_record.matchMethod
         ),
         referenceJson = excluded.referenceJson,
         updatedAt = excluded.updatedAt`,
    ).bind(
      crypto.randomUUID(),
      env.IDP_ISSUER,
      requiredTenantId(env),
      payment.personId,
      payment.relationshipId,
      payment.providerPaymentId,
      payment.providerCustomerId,
      payment.paymentType,
      payment.status,
      payment.amountMinor,
      payment.currency,
      payment.occurredAt,
      payment.personId ? "matched" : "unmatched",
      payment.matchMethod,
      JSON.stringify(payment.reference),
      now,
      now,
    ).run();
  }
  const row = payment
    ? await env.APP_DB.prepare(
        `SELECT id
         FROM payment_record
         WHERE issuer = ? AND provider = 'stripe' AND providerPaymentId = ?`,
      ).bind(env.IDP_ISSUER, payment.providerPaymentId).first<{ id: string }>()
    : null;
  await env.APP_DB.prepare(
    `INSERT OR IGNORE INTO payment_event (
       id, issuer, provider, providerEventId, paymentId, eventType,
       occurredAt, processedAt
     ) VALUES (?, ?, 'stripe', ?, ?, ?, ?, ?)`,
  ).bind(
    crypto.randomUUID(),
    env.IDP_ISSUER,
    event.id,
    row?.id ?? null,
    event.type,
    isoFromUnixSeconds(event.created),
    now,
  ).run();
}

async function stripePaymentFromEvent(
  env: AppBindings,
  event: StripeEvent,
  object: Record<string, unknown>,
): Promise<{
  personId: string | null;
  relationshipId: string | null;
  providerPaymentId: string;
  providerCustomerId: string | null;
  paymentType: string;
  status: string;
  amountMinor: number;
  currency: string;
  occurredAt: string | null;
  matchMethod: string | null;
  reference: Record<string, unknown>;
} | null> {
  const providerPaymentId = stripePaymentId(event.type, object);
  const amountMinor = stripeAmount(event.type, object);
  const currency = typeof object.currency === "string"
    ? object.currency.trim().toLowerCase()
    : "";
  if (!providerPaymentId || amountMinor === null || !/^[a-z]{3}$/u.test(currency)) {
    return null;
  }
  const metadata = recordOf(object.metadata);
  const personIdHint = textFrom(
    metadata.norm_person_id,
    metadata.person_id,
    object.client_reference_id,
  );
  const relationshipIdHint = textFrom(
    metadata.norm_relationship_id,
    metadata.relationship_id,
  );
  const providerCustomerId = textFrom(object.customer);
  const relationship = relationshipIdHint
    ? await env.APP_DB.prepare(
        `SELECT id, personId
         FROM person_relationship
         WHERE issuer = ? AND id = ?`,
      ).bind(env.IDP_ISSUER, relationshipIdHint).first<{
        id: string;
        personId: string;
      }>()
    : null;
  const relationshipPersonId = relationship
    ? (await readCanonicalPerson(
        env.APP_DB,
        env.IDP_ISSUER,
        relationship.personId,
      )).id
    : null;
  let personId: string | null = null;
  let matchMethod: string | null = null;
  if (personIdHint) {
    try {
      const person = await readCanonicalPerson(
        env.APP_DB,
        env.IDP_ISSUER,
        personIdHint,
      );
      personId = person.id;
      matchMethod = "metadata_person_id";
    } catch (error) {
      if (!(error instanceof PersonNotFoundError)) throw error;
    }
  }
  if (!personId && relationship) {
    personId = relationshipPersonId;
    matchMethod = "relationship";
  }
  if (!personId && providerCustomerId) {
    const mapped = await env.APP_DB.prepare(
      `SELECT personId
       FROM person_identifier
       WHERE issuer = ? AND namespace = 'stripe_customer'
         AND externalId = ? AND status = 'active'`,
    ).bind(env.IDP_ISSUER, providerCustomerId).first<{ personId: string }>();
    if (mapped) {
      personId = (await readCanonicalPerson(
        env.APP_DB,
        env.IDP_ISSUER,
        mapped.personId,
      )).id;
      matchMethod = "stripe_customer";
    }
  }
  const email = stripeEmail(object);
  if (!personId && email) {
    const mappedEmail = await findPersonByEmail(
      env.APP_DB,
      env.IDP_ISSUER,
      email,
    );
    if (mappedEmail?.status === "verified") {
      personId = (await readCanonicalPerson(
        env.APP_DB,
        env.IDP_ISSUER,
        mappedEmail.personId,
      )).id;
      matchMethod = "verified_email";
    }
  }
  if (relationship && personId && relationshipPersonId !== personId) {
    personId = null;
    matchMethod = "conflict";
  }
  return {
    personId,
    relationshipId: relationship?.id ?? null,
    providerPaymentId,
    providerCustomerId,
    paymentType: textFrom(metadata.norm_payment_type) ?? "payment",
    status: stripePaymentStatus(event.type, object),
    amountMinor,
    currency,
    occurredAt: typeof object.created === "number"
      ? isoFromUnixSeconds(object.created)
      : isoFromUnixSeconds(event.created),
    matchMethod,
    reference: {
      eventType: event.type,
      providerObjectId: textFrom(object.id),
      ...(providerCustomerId ? { providerCustomerId } : {}),
      ...(email ? { emailDigest: await personPaymentEmailDigest(email) } : {}),
      norm: Object.fromEntries(
        Object.entries(metadata).filter(([key]) => key.startsWith("norm_")),
      ),
    },
  };
}

function stripePaymentId(
  eventType: string,
  object: Record<string, unknown>,
): string | null {
  if (eventType.startsWith("charge.") || eventType.startsWith("refund.")) {
    return textFrom(object.payment_intent, object.charge, object.id);
  }
  if (eventType.startsWith("checkout.session.")) {
    return textFrom(object.payment_intent, object.id);
  }
  if (eventType.startsWith("invoice.")) {
    return textFrom(object.payment_intent, object.id);
  }
  return textFrom(object.id);
}

function stripeAmount(
  eventType: string,
  object: Record<string, unknown>,
): number | null {
  const candidates = eventType.startsWith("checkout.session.")
    ? [object.amount_total, object.amount_subtotal]
    : eventType.startsWith("invoice.")
      ? [object.amount_paid, object.amount_due]
      : [object.amount];
  for (const candidate of candidates) {
    if (Number.isSafeInteger(candidate) && (candidate as number) >= 0) {
      return candidate as number;
    }
  }
  return null;
}

function stripePaymentStatus(
  eventType: string,
  object: Record<string, unknown>,
): string {
  if (eventType.includes("refunded")) return "refunded";
  if (eventType.includes("failed")) return "failed";
  if (eventType.includes("canceled") || eventType.includes("cancelled")) {
    return "canceled";
  }
  if (
    eventType === "checkout.session.completed" ||
    eventType === "payment_intent.succeeded" ||
    eventType === "invoice.paid"
  ) {
    return "paid";
  }
  return typeof object.status === "string" && object.status.length <= 100
    ? object.status
    : "unknown";
}

function stripeEmail(object: Record<string, unknown>): string | null {
  const customerDetails = recordOf(object.customer_details);
  const receipt = textFrom(
    object.receipt_email,
    object.customer_email,
    customerDetails.email,
  );
  return receipt?.trim().toLowerCase() ?? null;
}

async function listPayments(
  database: D1Database,
  issuer: string,
  query: z.infer<typeof paymentListSchema>,
): Promise<{
  payments: PaymentRecord[];
  totalCount: number;
  nextCursor: string | null;
}> {
  const filters = ["issuer = ?"];
  const values: Array<string | number> = [issuer];
  if (query.personId) {
    filters.push("personId = ?");
    values.push(query.personId);
  }
  if (query.relationshipId) {
    filters.push("relationshipId = ?");
    values.push(query.relationshipId);
  }
  if (query.status) {
    filters.push("status = ?");
    values.push(query.status);
  }
  if (query.reconciliationStatus) {
    filters.push("reconciliationStatus = ?");
    values.push(query.reconciliationStatus);
  }
  const baseFilters = [...filters];
  const baseValues = [...values];
  const cursor = query.cursor ? decodePaymentCursor(query.cursor) : null;
  if (query.cursor && !cursor) throw new PaymentCursorError();
  if (cursor) {
    filters.push("(createdAt < ? OR (createdAt = ? AND id < ?))");
    values.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  const [count, page] = await Promise.all([
    database.prepare(
      `SELECT COUNT(*) AS count
       FROM payment_record WHERE ${baseFilters.join(" AND ")}`,
    ).bind(...baseValues).first<{ count: number }>(),
    database.prepare(
      `SELECT id, issuer, tenantId, personId, relationshipId, provider,
         providerPaymentId, providerCustomerId, paymentType, status, amountMinor,
         currency, occurredAt, reconciliationStatus, matchMethod, referenceJson,
         createdAt, updatedAt
       FROM payment_record WHERE ${filters.join(" AND ")}
       ORDER BY createdAt DESC, id DESC
       LIMIT ?`,
    ).bind(...values, query.limit + 1).all<PaymentRecord>(),
  ]);
  const payments = page.results.slice(0, query.limit);
  const last = payments.at(-1);
  return {
    payments,
    totalCount: count?.count ?? 0,
    nextCursor: page.results.length > query.limit && last
      ? encodePaymentCursor(last.id, last.createdAt)
      : null,
  };
}

async function reconcilePayment(
  database: D1Database,
  issuer: string,
  paymentId: string,
  input: z.infer<typeof paymentReconcileSchema>,
): Promise<PaymentRecord> {
  const payment = await findPayment(database, issuer, paymentId);
  let personId = input.personId === undefined
    ? payment.personId
    : input.personId;
  if (personId) {
    personId = (await readCanonicalPerson(
      database,
      issuer,
      personId,
    )).id;
  }
  const relationshipId = input.relationshipId === undefined
    ? payment.relationshipId
    : input.relationshipId;
  if (relationshipId) {
    const relationship = await database.prepare(
      `SELECT personId FROM person_relationship
       WHERE issuer = ? AND id = ?`,
    ).bind(issuer, relationshipId).first<{ personId: string }>();
    const relationshipPersonId = relationship
      ? (await readCanonicalPerson(
          database,
          issuer,
          relationship.personId,
        )).id
      : null;
    if (!relationship || personId && relationshipPersonId !== personId) {
      throw new PersonNotFoundError();
    }
  }
  const reconciliationStatus = input.ignored
    ? "ignored"
    : personId
      ? "matched"
      : "unmatched";
  const now = new Date().toISOString();
  await database.prepare(
    `UPDATE payment_record
     SET personId = ?, relationshipId = ?, reconciliationStatus = ?,
         matchMethod = ?, updatedAt = ?
     WHERE issuer = ? AND id = ?`,
  ).bind(
    personId,
    relationshipId,
    reconciliationStatus,
    input.ignored ? "admin_ignored" : personId ? "admin" : null,
    now,
    issuer,
    paymentId,
  ).run();
  return findPayment(database, issuer, paymentId);
}

async function findPayment(
  database: D1Database,
  issuer: string,
  id: string,
): Promise<PaymentRecord> {
  const payment = await database.prepare(
    `SELECT id, issuer, tenantId, personId, relationshipId, provider,
       providerPaymentId, providerCustomerId, paymentType, status, amountMinor,
       currency, occurredAt, reconciliationStatus, matchMethod, referenceJson,
       createdAt, updatedAt
     FROM payment_record
     WHERE issuer = ? AND id = ?`,
  ).bind(issuer, id).first<PaymentRecord>();
  if (!payment) throw new PaymentNotFoundError();
  return payment;
}

async function validStripeSignature(
  secret: string,
  header: string | undefined,
  body: string,
): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith("t="))?.slice(2);
  if (!timestamp || !/^\d+$/u.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (
    !Number.isSafeInteger(seconds) ||
    Math.abs(Date.now() / 1000 - seconds) >
      STRIPE_SIGNATURE_TOLERANCE_SECONDS
  ) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  );
  const expectedHex = [...new Uint8Array(expected)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return parts
    .filter((part) => part.startsWith("v1="))
    .some((part) => constantTimeSecretEqual(part.slice(3), expectedHex));
}

function parseStripeEvent(raw: string): StripeEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  const data = event.data;
  if (
    typeof event.id !== "string" ||
    event.id.length < 1 ||
    event.id.length > 240 ||
    typeof event.type !== "string" ||
    event.type.length < 1 ||
    event.type.length > 200 ||
    !Number.isSafeInteger(event.created) ||
    (event.created as number) < 0 ||
    (event.created as number) > 4_102_444_800 ||
    !data ||
    typeof data !== "object" ||
    Array.isArray(data)
  ) {
    return null;
  }
  const object = (data as Record<string, unknown>).object;
  if (!object || typeof object !== "object" || Array.isArray(object)) return null;
  return {
    id: event.id,
    type: event.type,
    created: event.created as number,
    data: { object: object as Record<string, unknown> },
  };
}

async function enforceWebhookRateLimit(c: PaymentContext): Promise<void> {
  const binding = c.env.STRIPE_WEBHOOK_RATE_LIMIT;
  if (!binding) throw new WebhookConfigurationError();
  const ip = c.req.header("CF-Connecting-IP")?.trim() || "unknown-ip";
  const key = await sha256Base64Url(`stripe:${ip}`);
  try {
    const result = await binding.limit({ key: `stripe-webhook:${key}` });
    if (!result?.success) throw new WebhookRateLimitedError();
  } catch (error) {
    if (error instanceof WebhookRateLimitedError) throw error;
    throw new WebhookConfigurationError();
  }
}

async function requireDelegate(
  c: PaymentContext,
  dependencies: PaymentDependencies,
): Promise<void> {
  if (!dependencies.requireDelegateAdmin) throw new WebhookConfigurationError();
  await dependencies.requireDelegateAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

async function requireTenant(
  c: PaymentContext,
  dependencies: PaymentDependencies,
): Promise<void> {
  if (!dependencies.requireTenantAdmin) throw new WebhookConfigurationError();
  await dependencies.requireTenantAdmin(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    c.get("identity"),
  );
}

function stripeWebhookSecret(env: AppBindings): string | null {
  const secret = env.STRIPE_WEBHOOK_SECRET?.trim();
  if (secret === undefined || secret === "") return null;
  if (secret.length < 32) throw new WebhookConfigurationError();
  return secret;
}

function requiredTenantId(env: AppBindings): string {
  const tenantId = env.TENANT_ID?.trim();
  if (!tenantId) throw new WebhookConfigurationError();
  return tenantId;
}

function textFrom(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0 && value.length <= 240) {
      return value;
    }
  }
  return null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function isoFromUnixSeconds(value: number): string {
  return new Date(value * 1000).toISOString();
}

async function personPaymentEmailDigest(email: string): Promise<string> {
  return sha256Base64Url(email.trim().toLowerCase());
}

function paymentResponse(payment: PaymentRecord) {
  return {
    id: payment.id,
    personId: payment.personId,
    relationshipId: payment.relationshipId,
    provider: payment.provider,
    providerPaymentId: payment.providerPaymentId,
    providerCustomerId: payment.providerCustomerId,
    paymentType: payment.paymentType,
    status: payment.status,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    occurredAt: payment.occurredAt,
    reconciliationStatus: payment.reconciliationStatus,
    matchMethod: payment.matchMethod,
    reference: JSON.parse(payment.referenceJson) as Record<string, unknown>,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  };
}

async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<{ text: string } | null> {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return null;
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  return new TextEncoder().encode(text).byteLength <= maxBytes ? { text } : null;
}

async function parseJsonBody(
  request: Request,
  maxBytes: number,
): Promise<unknown | null> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]
      .trim().toLowerCase() !== "application/json"
  ) {
    return null;
  }
  const body = await readBoundedBody(request, maxBytes);
  if (!body) return null;
  try {
    return JSON.parse(body.text) as unknown;
  } catch {
    return null;
  }
}

function encodePaymentCursor(id: string, createdAt: string): string {
  return btoa(JSON.stringify({ id, createdAt }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodePaymentCursor(
  cursor: string,
): { id: string; createdAt: string } | null {
  try {
    const normalized = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const padding = "=".repeat((4 - normalized.length % 4) % 4);
    const parsed = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(normalized + padding),
          (character) => character.charCodeAt(0),
        ),
      ),
    ) as Record<string, unknown>;
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.createdAt !== "string" ||
      Number.isNaN(Date.parse(parsed.createdAt))
    ) {
      return null;
    }
    return { id: parsed.id, createdAt: parsed.createdAt };
  } catch {
    return null;
  }
}

class PaymentCursorError extends Error {
  constructor() {
    super("Invalid payment cursor");
    this.name = "PaymentCursorError";
  }
}

class PaymentNotFoundError extends Error {
  constructor() {
    super("Payment not found");
    this.name = "PaymentNotFoundError";
  }
}

class WebhookConfigurationError extends Error {
  constructor() {
    super("Stripe webhook configuration is unavailable");
    this.name = "WebhookConfigurationError";
  }
}

class WebhookRateLimitedError extends Error {
  constructor() {
    super("Stripe webhook rate limit exceeded");
    this.name = "WebhookRateLimitedError";
  }
}

import Ajv, { type ValidateFunction } from "ajv";
import { type Context } from "hono";
import { z } from "zod";
import type { VerifiedIdentity } from "./auth.js";
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from "./body.js";
import { findMembership } from "./membership.js";
import type { AppBindings, Variables } from "./worker.js";

type CollectionContext = Context<{
  Bindings: AppBindings;
  Variables: Variables;
}>;

type CollectionStatus = "draft" | "published" | "archived";
type SortDirection = "asc" | "desc";
type JsonScalar = string | number | boolean | null;

interface CollectionDefinition {
  publicRead: boolean;
  publicFields: string[];
  schema?: Record<string, unknown>;
}

interface EntityRow {
  id: string;
  tenantId: string;
  collection: string;
  status: CollectionStatus;
  dataJson: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
  sortValue?: unknown;
}

interface NormRecord {
  id: string;
  tenantId: string;
  collection: string;
  status: CollectionStatus;
  data: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy?: string;
}

interface Actor {
  identity?: VerifiedIdentity;
  roles: string[];
  kind: "anonymous" | "member" | "admin";
}

interface EntityQuery {
  limit: number;
  cursor?: string;
  status?: CollectionStatus;
  sort: string;
  filters: EntityFilter[];
}

interface EntityFilter {
  field: string;
  operator: "eq" | "gt" | "gte" | "lt" | "lte";
  value: JsonScalar;
}

interface EntitySort {
  field: string;
  direction: SortDirection;
  expression: string;
}

interface CursorValue {
  v: 1;
  q: string;
  field: string;
  direction: SortDirection;
  value: JsonScalar;
  id: string;
}

const MAX_ENTITY_BODY = 65_536;
const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,63}$/u;
const FIELD_PATH = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/u;
const STATUS = z.enum(["draft", "published", "archived"]);
const definitionSchema = z.object({
  publicRead: z.boolean().default(false),
  publicFields: z.array(z.string().regex(FIELD_PATH)).max(100).default([]),
  schema: z.record(z.string(), z.unknown()).optional(),
}).strict();
const collectionConfigSchema = z.record(
  z.string().regex(COLLECTION_NAME),
  definitionSchema,
);
const createEntitySchema = z.object({
  data: z.record(z.string(), z.unknown()),
  status: STATUS.default("draft"),
}).strict();
const updateEntitySchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  status: STATUS.optional(),
}).strict().refine(
  (value) => value.data !== undefined || value.status !== undefined,
  "An entity update must change data or status",
);

export function isCollectionReadPath(method: string, path: string): boolean {
  return method === "GET" &&
    /^\/v1\/(?:tenants\/[^/]+\/)?collections(?:\/|$)/u.test(path);
}

export function registerCollectionRoutes(app: import("hono").Hono<{
  Bindings: AppBindings;
  Variables: Variables;
}>): void {
  for (const base of [
    "/v1/collections/:collection",
    "/v1/tenants/:tenantId/collections/:collection",
  ]) {
    app.get(base, listEntities);
    app.post(base, createEntity);
    app.get(`${base}/:id`, getEntity);
    app.patch(`${base}/:id`, updateEntity);
    app.delete(`${base}/:id`, deleteEntity);
  }
}

async function listEntities(c: CollectionContext): Promise<Response> {
  const scope = collectionScope(c);
  if (!scope) return c.json({ error: "not_found" }, 404);
  const actor = await collectionActor(c);
  if (!actor) return c.json({ error: "forbidden" }, 403);
  if (actor.kind === "anonymous" && !scope.definition.publicRead) {
    return c.json({ error: "authentication_required" }, 401);
  }
  const query = parseEntityQuery(c);
  if (!query) return c.json({ error: "invalid_request" }, 400);
  if (
    actor.kind !== "admin" &&
    query.status !== undefined &&
    query.status !== "published"
  ) {
    return c.json({ error: "not_found" }, 404);
  }
  const queryKey = await entityQueryKey(
    scope.collection,
    query,
    actor.kind === "admin",
  );
  const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
  if (query.cursor && (!cursor || cursor.q !== queryKey)) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const sort = parseSort(query.sort);
  if (!sort || cursor && (
    cursor.field !== sort.field ||
    cursor.direction !== sort.direction
  )) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const predicates = [
    "issuer = ?",
    "tenantId = ?",
    "collection = ?",
  ];
  const values: Array<string | number | boolean | null> = [
    c.env.IDP_ISSUER,
    scope.tenantId,
    scope.collection,
  ];
  if (actor.kind === "admin") {
    if (query.status) {
      predicates.push("status = ?");
      values.push(query.status);
    }
  } else {
    predicates.push("status = 'published'");
  }
  for (const filter of query.filters) {
    const expression = jsonPathExpression(filter.field);
    if (filter.operator === "eq" && filter.value === null) {
      predicates.push(`${expression} IS NULL`);
    } else {
      predicates.push(
        filter.operator === "eq"
          ? `${expression} = ?`
          : `${expression} ${filterSqlOperator(filter.operator)} ?`,
      );
      values.push(filter.value);
    }
  }
  if (cursor) {
    if (cursor.value === null) {
      predicates.push(
        `(${sort.expression} IS NULL AND id ${
          sort.direction === "asc" ? ">" : "<"
        } ?)`,
      );
      values.push(cursor.id);
    } else {
      const comparison = cursor.direction === "asc" ? ">" : "<";
      predicates.push(
        `(${sort.expression} IS NULL OR ${sort.expression} ${comparison} ? OR
          (${sort.expression} = ? AND id ${comparison} ?))`,
      );
      values.push(cursor.value, cursor.value, cursor.id);
    }
  }
  values.push(query.limit + 1);
  const result = await c.env.APP_DB.prepare(
    `SELECT id, tenantId, collection, status, dataJson, version,
       createdAt, updatedAt, createdBy, updatedBy,
       ${sort.expression} AS sortValue
     FROM norm_entity
     WHERE ${predicates.join(" AND ")}
     ORDER BY (${sort.expression} IS NULL),
       ${sort.expression} ${sort.direction.toUpperCase()},
       id ${sort.direction.toUpperCase()}
     LIMIT ?`,
  ).bind(...values).all<EntityRow>();
  const rows = result.results;
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const body = {
    items: page.map((row) => toRecord(row, actor, scope.definition)),
    nextCursor: rows.length > query.limit && last
      ? encodeCursor({
          v: 1,
          q: queryKey,
          field: sort.field,
          direction: sort.direction,
          value: cursorScalar(last.sortValue),
          id: last.id,
        })
      : null,
  };
  return cachedJson(c, body, await jsonEtag(body), actor);
}

async function getEntity(c: CollectionContext): Promise<Response> {
  const scope = collectionScope(c);
  if (!scope) return c.json({ error: "not_found" }, 404);
  const actor = await collectionActor(c);
  if (!actor) return c.json({ error: "forbidden" }, 403);
  if (actor.kind === "anonymous" && !scope.definition.publicRead) {
    return c.json({ error: "authentication_required" }, 401);
  }
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const row = await findEntity(
    c,
    scope.tenantId,
    scope.collection,
    id,
    actor.kind !== "admin" ? "published" : undefined,
  );
  if (!row) return c.json({ error: "not_found" }, 404);
  const etag = `W/"${row.version}"`;
  const headers = collectionCacheHeaders(actor);
  headers.ETag = etag;
  if (etagMatches(c.req.header("If-None-Match"), etag)) {
    return c.body(null, 304, headers);
  }
  return c.json(
    toRecord(row, actor, scope.definition),
    200,
    headers,
  );
}

async function createEntity(c: CollectionContext): Promise<Response> {
  const scope = collectionScope(c);
  if (!scope) return c.json({ error: "not_found" }, 404);
  if (!c.req.header("Authorization")) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const actor = await requireEntityAdmin(c);
  if (!actor) return c.json({ error: "forbidden" }, 403);
  const parsed = createEntitySchema.safeParse(
    await parseEntityBody(c.req.raw),
  );
  if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
  if (!validateEntityData(c, scope.definition, parsed.data.data)) {
    return c.json({ error: "invalid_record" }, 422);
  }
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const auditId = crypto.randomUUID();
  await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `INSERT INTO norm_entity (
         id, issuer, tenantId, collection, status, dataJson, version,
         createdAt, updatedAt, createdBy, updatedBy
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    ).bind(
      id,
      c.env.IDP_ISSUER,
      scope.tenantId,
      scope.collection,
      parsed.data.status,
      JSON.stringify(parsed.data.data),
      now,
      now,
      actor.identity!.sub,
    ),
    c.env.APP_DB.prepare(
      `INSERT INTO admin_audit (
         id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
       ) VALUES (?, ?, ?, 'entity_created', ?, ?, ?)`,
    ).bind(
      auditId,
      c.env.IDP_ISSUER,
      actor.identity!.sub,
      id,
      JSON.stringify({
        collection: scope.collection,
        status: parsed.data.status,
        fields: Object.keys(parsed.data.data),
      }),
      now,
    ),
  ]);
  const record = await findEntity(c, scope.tenantId, scope.collection, id);
  if (!record) return c.json({ error: "service_unavailable" }, 503);
  return c.json(toRecord(record, actor, scope.definition), 201, {
    "Cache-Control": "no-store",
    ETag: `W/"${record.version}"`,
  });
}

async function updateEntity(c: CollectionContext): Promise<Response> {
  const scope = collectionScope(c);
  if (!scope) return c.json({ error: "not_found" }, 404);
  if (!c.req.header("Authorization")) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const actor = await requireEntityAdmin(c);
  if (!actor) return c.json({ error: "forbidden" }, 403);
  const parsed = updateEntitySchema.safeParse(
    await parseEntityBody(c.req.raw),
  );
  if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const current = await findEntity(c, scope.tenantId, scope.collection, id);
  if (!current) return c.json({ error: "not_found" }, 404);
  const ifMatch = parseIfMatch(c.req.header("If-Match"));
  if (ifMatch === "invalid" || ifMatch !== undefined && ifMatch !== current.version) {
    return preconditionFailed(c, current.version);
  }
  const currentData = parseStoredData(current);
  const data = parsed.data.data
    ? { ...currentData, ...parsed.data.data }
    : currentData;
  if (!validateEntityData(c, scope.definition, data)) {
    return c.json({ error: "invalid_record" }, 422);
  }
  const status = parsed.data.status ?? current.status;
  const now = new Date().toISOString();
  const [changed] = await c.env.APP_DB.batch([
    c.env.APP_DB.prepare(
      `UPDATE norm_entity
       SET dataJson = ?, status = ?, version = version + 1,
         updatedAt = ?, updatedBy = ?
       WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
         AND version = ?`,
    ).bind(
      JSON.stringify(data),
      status,
      now,
      actor.identity!.sub,
      c.env.IDP_ISSUER,
      scope.tenantId,
      scope.collection,
      id,
      current.version,
    ),
    c.env.APP_DB.prepare(
      `INSERT INTO admin_audit (
         id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
       )
       SELECT ?, ?, ?, 'entity_updated', ?, ?, ?
       WHERE changes() = 1`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      actor.identity!.sub,
      id,
      JSON.stringify({
        collection: scope.collection,
        fields: parsed.data.data ? Object.keys(parsed.data.data) : [],
        status,
        version: current.version + 1,
      }),
      now,
    ),
  ]);
  if (changed.meta.changes !== 1) {
    return preconditionFailed(c, undefined);
  }
  const updated = await findEntity(c, scope.tenantId, scope.collection, id);
  if (!updated) return c.json({ error: "not_found" }, 404);
  return c.json(toRecord(updated, actor, scope.definition), 200, {
    "Cache-Control": "no-store",
    ETag: `W/"${updated.version}"`,
  });
}

async function deleteEntity(c: CollectionContext): Promise<Response> {
  const scope = collectionScope(c);
  if (!scope) return c.json({ error: "not_found" }, 404);
  if (!c.req.header("Authorization")) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const actor = await requireEntityAdmin(c);
  if (!actor) return c.json({ error: "forbidden" }, 403);
  const url = new URL(c.req.url);
  if (
    [...url.searchParams.keys()].some((key) => key !== "purge") ||
    url.searchParams.getAll("purge").length > 1
  ) {
    return c.json({ error: "invalid_request" }, 400);
  }
  const purgeValue = url.searchParams.get("purge");
  if (purgeValue !== null && purgeValue !== "true") {
    return c.json({ error: "invalid_request" }, 400);
  }
  const purge = purgeValue === "true";
  if (purge && !actor.roles.includes("tenant_admin")) {
    return c.json({ error: "tenant_admin_required" }, 403);
  }
  const id = c.req.param("id");
  if (!id) return c.json({ error: "not_found" }, 404);
  const current = await findEntity(c, scope.tenantId, scope.collection, id);
  if (!current) return c.json({ error: "not_found" }, 404);
  const ifMatch = parseIfMatch(c.req.header("If-Match"));
  if (ifMatch === "invalid" || ifMatch !== undefined && ifMatch !== current.version) {
    return preconditionFailed(c, current.version);
  }
  if (purge) {
    const relationship = await c.env.APP_DB.prepare(
      `SELECT 1 AS found
       FROM person_relationship
       WHERE issuer = ? AND entityCollection = ? AND entityId = ?
       LIMIT 1`,
    ).bind(
      c.env.IDP_ISSUER,
      scope.collection,
      id,
    ).first<{ found: number }>();
    if (relationship) {
      return c.json({ error: "entity_has_relationships" }, 409, {
        "Cache-Control": "no-store",
      });
    }
  }
  const now = new Date().toISOString();
  const mutation = purge
    ? c.env.APP_DB.prepare(
        `DELETE FROM norm_entity
         WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
           AND version = ?`,
      ).bind(
        c.env.IDP_ISSUER,
        scope.tenantId,
        scope.collection,
        id,
        current.version,
      )
    : c.env.APP_DB.prepare(
        `UPDATE norm_entity
         SET status = 'archived', version = version + 1,
           updatedAt = ?, updatedBy = ?
         WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
           AND version = ?`,
      ).bind(
        now,
        actor.identity!.sub,
        c.env.IDP_ISSUER,
        scope.tenantId,
        scope.collection,
        id,
        current.version,
      );
  const [changed] = await c.env.APP_DB.batch([
    mutation,
    c.env.APP_DB.prepare(
      `INSERT INTO admin_audit (
         id, issuer, actorSubject, action, targetSubject, detailsJson, createdAt
       )
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE changes() = 1`,
    ).bind(
      crypto.randomUUID(),
      c.env.IDP_ISSUER,
      actor.identity!.sub,
      purge ? "entity_purged" : "entity_archived",
      id,
      JSON.stringify({
        collection: scope.collection,
        version: purge ? current.version : current.version + 1,
      }),
      now,
    ),
  ]);
  if (changed.meta.changes !== 1) {
    return preconditionFailed(c, undefined);
  }
  return c.body(null, 204, { "Cache-Control": "no-store" });
}

function collectionScope(c: CollectionContext): {
  tenantId: string;
  collection: string;
  definition: CollectionDefinition;
} | null {
  const tenantId = c.env.TENANT_ID?.trim();
  if (!tenantId) throw new Error("TENANT_ID must be configured");
  const pathTenantId = c.req.param("tenantId");
  if (pathTenantId && pathTenantId !== tenantId) return null;
  const collection = c.req.param("collection");
  if (!collection || !COLLECTION_NAME.test(collection)) return null;
  const definitions = parseCollectionDefinitions(c.env);
  const definition = definitions[collection];
  return definition
    ? { tenantId, collection, definition }
    : null;
}

function parseCollectionDefinitions(
  env: AppBindings,
): Record<string, CollectionDefinition> {
  let raw: unknown;
  try {
    raw = JSON.parse(env.ENTITY_COLLECTIONS_JSON ?? "{}");
  } catch {
    throw new Error("ENTITY_COLLECTIONS_JSON must contain valid JSON");
  }
  const parsed = collectionConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("ENTITY_COLLECTIONS_JSON is invalid");
  }
  for (const definition of Object.values(parsed.data)) {
    if (definition.publicRead && definition.publicFields.length === 0) {
      throw new Error("Public collections require at least one public field");
    }
  }
  return parsed.data;
}

async function collectionActor(c: CollectionContext): Promise<Actor | null> {
  if (!c.req.header("Authorization")) {
    return { roles: [], kind: "anonymous" };
  }
  const identity = c.get("identity");
  const membership = await findMembership(
    c.env.APP_DB,
    c.env.IDP_ISSUER,
    identity,
  );
  if (!membership || membership.status !== "active") return null;
  let roles: unknown;
  try {
    roles = JSON.parse(membership.rolesJson);
  } catch {
    return null;
  }
  if (
    !Array.isArray(roles) ||
    !roles.every((role) => typeof role === "string")
  ) {
    return null;
  }
  const typedRoles = roles as string[];
  if (
    typedRoles.includes("tenant_admin") ||
    typedRoles.includes("delegate_admin")
  ) {
    return { identity, roles: typedRoles, kind: "admin" };
  }
  return typedRoles.includes("member")
    ? { identity, roles: typedRoles, kind: "member" }
    : null;
}

async function requireEntityAdmin(
  c: CollectionContext,
): Promise<Actor | null> {
  const actor = await collectionActor(c);
  return actor?.kind === "admin" ? actor : null;
}

function parseEntityQuery(c: CollectionContext): EntityQuery | null {
  const url = new URL(c.req.url);
  const recognized = new Set(["limit", "cursor", "status", "sort"]);
  const filters: EntityFilter[] = [];
  for (const key of url.searchParams.keys()) {
    if (url.searchParams.getAll(key).length !== 1) return null;
    if (recognized.has(key)) continue;
    const match = /^data\.([A-Za-z][A-Za-z0-9_.]*?)(?:_(gt|gte|lt|lte))?$/u.exec(key);
    const rawValue = url.searchParams.get(key)!;
    if (
      !match ||
      match[1]!.length > 200 ||
      !FIELD_PATH.test(match[1]!) ||
      rawValue.length > 1_024
    ) {
      return null;
    }
    const value = queryScalar(rawValue);
    if (match[2] && value === null) return null;
    filters.push({
      field: match[1]!,
      operator: (match[2] as EntityFilter["operator"] | undefined) ?? "eq",
      value,
    });
  }
  if (filters.length > 20) return null;
  for (const key of recognized) {
    if (url.searchParams.getAll(key).length > 1) return null;
  }
  const limit = Number(url.searchParams.get("limit") ?? "20");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  const statusValue = url.searchParams.get("status");
  const status = statusValue
    ? STATUS.safeParse(statusValue)
    : { success: true as const, data: undefined };
  if (!status.success) return null;
  const cursor = url.searchParams.get("cursor") || undefined;
  const sort = url.searchParams.get("sort") || "-createdAt";
  if (!parseSort(sort) || cursor && cursor.length > 2_048) return null;
  return { limit, cursor, status: status.data, sort, filters };
}

function parseSort(value: string): EntitySort | null {
  const direction: SortDirection = value.startsWith("-") ? "desc" : "asc";
  const field = value.replace(/^-/, "");
  if (field === "createdAt" || field === "updatedAt") {
    return { field, direction, expression: field };
  }
  const dataField = field.match(/^data\.(.+)$/u)?.[1];
  if (
    !dataField ||
    dataField.length > 200 ||
    !FIELD_PATH.test(dataField)
  ) {
    return null;
  }
  return {
    field,
    direction,
    expression: jsonPathExpression(dataField),
  };
}

async function entityQueryKey(
  collection: string,
  query: EntityQuery,
  admin: boolean,
): Promise<string> {
  const filters = query.filters
    .map((filter) => [filter.field, filter.operator, filter.value])
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return sha256Base64Url(
    `${collection}\n${query.status ?? ""}\n${query.sort}\n${admin ? 1 : 0}\n${JSON.stringify(filters)}`,
  );
}

function jsonPathExpression(field: string): string {
  return `json_extract(dataJson, '$.${field}')`;
}

function filterSqlOperator(operator: EntityFilter["operator"]): string {
  return {
    eq: "=",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
  }[operator];
}

function queryScalar(value: string): JsonScalar {
  if (value === "null") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

function encodeCursor(value: CursorValue): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeCursor(value: string): CursorValue | null {
  if (!/^[A-Za-z0-9_-]{1,2048}$/u.test(value)) return null;
  try {
    const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
    const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
    const decoded = atob(padded);
    const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<CursorValue>;
    const validScalar = parsed.value === null ||
      typeof parsed.value === "string" ||
      typeof parsed.value === "number" ||
      typeof parsed.value === "boolean";
    return parsed.v === 1 &&
      typeof parsed.q === "string" &&
      parsed.q.length <= 64 &&
      typeof parsed.field === "string" &&
      parsed.field.length <= 200 &&
      (parsed.direction === "asc" || parsed.direction === "desc") &&
      validScalar &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0 &&
      parsed.id.length <= 128
      ? parsed as CursorValue
      : null;
  } catch {
    return null;
  }
}

function cursorScalar(value: unknown): JsonScalar {
  return value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : typeof value === "undefined"
      ? null
      : JSON.stringify(value);
}

function toRecord(
  row: EntityRow,
  actor: Actor,
  definition: CollectionDefinition,
): NormRecord {
  const data = parseStoredData(row);
  return {
    id: row.id,
    tenantId: row.tenantId,
    collection: row.collection,
    status: row.status,
    data: actor.kind === "anonymous"
      ? projectPublicFields(data, definition.publicFields)
      : data,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    createdBy: row.createdBy,
    ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
  };
}

function projectPublicFields(
  data: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> {
  const projection: Record<string, unknown> = {};
  for (const field of fields) {
    const segments = field.split(".");
    let source: unknown = data;
    for (const segment of segments) {
      if (!source || typeof source !== "object" || Array.isArray(source)) {
        source = undefined;
        break;
      }
      source = (source as Record<string, unknown>)[segment];
    }
    if (source === undefined) continue;
    let target = projection;
    for (const segment of segments.slice(0, -1)) {
      const next = target[segment];
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        target[segment] = {};
      }
      target = target[segment] as Record<string, unknown>;
    }
    target[segments.at(-1)!] = source;
  }
  return projection;
}

function parseStoredData(row: EntityRow): Record<string, unknown> {
  const parsed = JSON.parse(row.dataJson) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stored entity data is invalid");
  }
  return parsed as Record<string, unknown>;
}

function validateEntityData(
  c: CollectionContext,
  definition: CollectionDefinition,
  data: Record<string, unknown>,
): boolean {
  if (!definition.schema) return true;
  let validate: ValidateFunction;
  try {
    // Ajv validates every compiled schema against its bundled draft-07
    // meta-schema by default, and that meta-schema's own compile fails inside
    // the Workers runtime. Skip meta-validation entirely: collection schemas
    // are trusted tenant configuration, and stripping `$schema` keeps the
    // compiled subject deterministic.
    const schema = JSON.parse(JSON.stringify(definition.schema)) as object;
    delete (schema as Record<string, unknown>).$schema;
    const ajv = new Ajv({
      allErrors: false,
      strict: false,
      validateFormats: false,
      meta: false,
    });
    validate = ajv.compile(schema);
  } catch (error) {
    console.error("entity_schema_configuration_invalid", {
      outcome: "failure",
      route: c.req.path,
      reason: error instanceof Error ? error.name : "unknown",
    });
    throw new Error("Collection schema is invalid");
  }
  return validate(data);
}

async function findEntity(
  c: CollectionContext,
  tenantId: string,
  collection: string,
  id: string,
  status?: CollectionStatus,
): Promise<EntityRow | null> {
  if (!id || id.length > 128) return null;
  return c.env.APP_DB.prepare(
    `SELECT id, tenantId, collection, status, dataJson, version,
       createdAt, updatedAt, createdBy, updatedBy
     FROM norm_entity
     WHERE issuer = ? AND tenantId = ? AND collection = ? AND id = ?
       ${status ? "AND status = ?" : ""}`,
  ).bind(
    c.env.IDP_ISSUER,
    tenantId,
    collection,
    id,
    ...(status ? [status] : []),
  ).first<EntityRow>();
}

async function parseEntityBody(request: Request): Promise<unknown | null> {
  const contentType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json") return null;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_ENTITY_BODY);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function parseIfMatch(
  value: string | undefined,
): number | "invalid" | undefined {
  if (value === undefined) return undefined;
  const match = /^(?:W\/)?"(\d+)"$/u.exec(value.trim());
  if (!match) return "invalid";
  const version = Number(match[1]);
  return Number.isSafeInteger(version) && version > 0
    ? version
    : "invalid";
}

function preconditionFailed(
  c: CollectionContext,
  currentVersion: number | undefined,
): Response {
  return c.json(
    { error: "precondition_failed" },
    412,
    currentVersion
      ? { "Cache-Control": "no-store", ETag: `W/"${currentVersion}"` }
      : { "Cache-Control": "no-store" },
  );
}

async function cachedJson(
  c: CollectionContext,
  body: unknown,
  etag: string,
  actor: Actor,
): Promise<Response> {
  const headers = collectionCacheHeaders(actor);
  headers.ETag = etag;
  if (etagMatches(c.req.header("If-None-Match"), etag)) {
    return c.body(null, 304, headers);
  }
  return c.json(body, 200, headers);
}

function collectionCacheHeaders(actor: Actor): Record<string, string> {
  return actor.kind === "anonymous"
    ? {
        "Cache-Control": "public, no-cache, must-revalidate",
        Vary: "Authorization, DPoP",
      }
    : {
        "Cache-Control": "private, no-cache",
        Vary: "Authorization, DPoP",
      };
}

function etagMatches(value: string | undefined, etag: string): boolean {
  if (!value) return false;
  return value.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || trimmed === etag;
  });
}

async function jsonEtag(value: unknown): Promise<string> {
  return `W/"${await sha256Base64Url(JSON.stringify(value))}"`;
}

async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  let binary = "";
  for (const byte of new Uint8Array(digest)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

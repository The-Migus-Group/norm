import type { ApiClient, ApiRequestOptions } from "./api-client.js";

export type EntityStatus = "draft" | "published" | "archived";

export interface NormRecord<T = Record<string, unknown>> {
  id: string;
  tenantId: string;
  collection: string;
  status: EntityStatus;
  data: T;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy?: string;
}

export interface EntityPage<T = Record<string, unknown>> {
  items: NormRecord<T>[];
  nextCursor: string | null;
  totalCount?: number;
}

export interface EntityListOptions {
  limit?: number;
  cursor?: string;
  status?: EntityStatus;
  sort?: string;
  filters?: Record<string, string | number | boolean | null>;
  auth?: ApiRequestOptions["auth"];
}

export interface EntityDeleteOptions {
  purge?: boolean;
  expectedVersion?: number;
}

export class EntitiesClient {
  constructor(private readonly api: ApiClient) {}

  list<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    options: EntityListOptions = {},
  ): Promise<EntityPage<T>> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.status) params.set("status", options.status);
    if (options.sort) params.set("sort", options.sort);
    for (const [field, value] of Object.entries(options.filters ?? {})) {
      params.set(field, String(value));
    }
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return this.api.get(
      `/v1/collections/${encodeCollection(collection)}${query}`,
      options.auth ? { auth: options.auth } : {},
    );
  }

  get<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    id: string,
  ): Promise<NormRecord<T>> {
    return this.api.get(
      `/v1/collections/${encodeCollection(collection)}/${encodeURIComponent(id)}`,
    );
  }

  create<T extends Record<string, unknown>>(
    collection: string,
    data: T,
    status?: EntityStatus,
  ): Promise<NormRecord<T>> {
    return this.api.post(
      `/v1/collections/${encodeCollection(collection)}`,
      { data, ...(status ? { status } : {}) },
    );
  }

  update<T extends Record<string, unknown>>(
    collection: string,
    id: string,
    patch: Partial<T>,
    expectedVersion?: number,
  ): Promise<NormRecord<T>> {
    return this.api.patch(
      `/v1/collections/${encodeCollection(collection)}/${encodeURIComponent(id)}`,
      { data: patch },
      expectedVersion === undefined
        ? {}
        : { headers: { "If-Match": `W/"${expectedVersion}"` } },
    );
  }

  delete(
    collection: string,
    id: string,
    options: EntityDeleteOptions = {},
  ): Promise<void> {
    const params = new URLSearchParams();
    if (options.purge) params.set("purge", "true");
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return this.api.delete(
      `/v1/collections/${encodeCollection(collection)}/${encodeURIComponent(id)}${query}`,
      options.expectedVersion === undefined
        ? {}
        : { headers: { "If-Match": `W/"${options.expectedVersion}"` } },
    );
  }
}

function encodeCollection(collection: string): string {
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(collection)) {
    throw new TypeError("Collection names must be lowercase slugs");
  }
  return encodeURIComponent(collection);
}

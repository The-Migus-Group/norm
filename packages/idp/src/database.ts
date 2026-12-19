import { kyselyAdapter } from "@better-auth/kysely-adapter";
import type { BetterAuthOptions, DBAdapter, DBTransactionAdapter, Where } from "better-auth";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { sha256Base64Url } from "./crypto.js";
import type { Env } from "./env.js";

interface IdpDatabase extends Record<string, unknown> {}

export interface GrantContext {
  refreshDeadline?: Date | null;
  hintedLogout?: boolean;
}

export function createIdpDatabase(env: Env, grant: GrantContext = {}) {
  const database = new Kysely<IdpDatabase>({
    dialect: new D1Dialect({ database: env.DB }),
  });
  const adapterFactory = kyselyAdapter(database, {
    type: "sqlite",
    transaction: false,
  });
  return (options: BetterAuthOptions): DBAdapter => wrapIdpAdapter(adapterFactory(options), grant);
}

function wrapIdpAdapter<Options extends BetterAuthOptions>(
  adapter: DBAdapter<Options>,
  grant: GrantContext,
): DBAdapter<Options> {
  // A verified logout hint identifies a session by id. Its row has a digest,
  // not a bearer. Give the provider a request-local reference for its deletion
  // hook lookup and delete. Never accept the reference for authentication.
  let logoutRow: { reference: string; id: string } | undefined;
  function logoutWhere(model: string, where: Where[]): Where[] {
    if (logoutRow && model === "session" && where.length === 1 &&
      where[0]?.field === "token" && where[0].value === logoutRow.reference) {
      return [{ field: "id", value: logoutRow.id }];
    }
    return where;
  }
  return {
    ...adapter,
    create: async <T extends Record<string, unknown>, R = T>(input: {
      model: string;
      data: Omit<T, "id">;
      select?: string[] | undefined;
      forceAllowId?: boolean | undefined;
    }) => {
      if (input.model === "oauthRefreshToken" && grant.refreshDeadline !== undefined) {
        const proposed = input.data.expiresAt;
        if (!(proposed instanceof Date) || !grant.refreshDeadline ||
          !Number.isFinite(proposed.getTime()) || !Number.isFinite(grant.refreshDeadline.getTime())) {
          throw new Error("Invalid refresh deadline");
        }
        const expiresAt = new Date(Math.min(proposed.getTime(), grant.refreshDeadline.getTime()));
        return adapter.create<T, R>({
          ...input, data: { ...input.data, expiresAt },
        });
      }
      if (input.model !== "session" || typeof input.data.token !== "string") {
        return adapter.create<T, R>(input);
      }
      const rawToken = input.data.token;
      const created = await adapter.create<T, R>({
        ...input,
        data: {
          ...input.data,
          token: await sha256Base64Url(rawToken),
        },
      }) as Record<string, unknown>;
      return { ...created, token: rawToken } as R;
    },
    findOne: async <T>(input: {
      model: string;
      where: Where[];
      select?: string[] | undefined;
      join?: Parameters<typeof adapter.findOne>[0]["join"];
    }) => {
      const transformed = await transformWhere(input.model, input.where);
      const result = await adapter.findOne<T>({
        ...input,
        where: transformed.where,
      });
      if (grant.hintedLogout && input.model === "session" && input.where.some((w) => w.field === "id") &&
        result && typeof result === "object" && "id" in result && typeof result.id === "string" &&
        "token" in result && typeof result.token === "string") {
        logoutRow = { reference: crypto.randomUUID(), id: result.id };
        return { ...result, token: logoutRow.reference };
      }
      return restoreToken(result, transformed.rawTokenByHash);
    },
    findMany: async <T>(input: Parameters<typeof adapter.findMany<T>>[0]) => {
      const transformed = await transformWhere(input.model, logoutWhere(input.model, input.where ?? []));
      const rows = await adapter.findMany<T>({
        ...input,
        where: transformed.where,
      });
      return rows.map((row) => restoreToken(row, transformed.rawTokenByHash) as T);
    },
    count: async (input) => {
      const transformed = await transformWhere(input.model, input.where ?? []);
      return adapter.count({ ...input, where: transformed.where });
    },
    update: async <T>(input: Parameters<typeof adapter.update<T>>[0]) => {
      const transformed = await transformWhere(input.model, input.where);
      const update = await transformUpdate(input.model, input.update);
      const result = await adapter.update<T>({
        ...input,
        where: transformed.where,
        update,
      });
      return restoreToken(result, transformed.rawTokenByHash);
    },
    updateMany: async (input) => {
      const transformed = await transformWhere(input.model, input.where);
      return adapter.updateMany({
        ...input,
        where: transformed.where,
        update: await transformUpdate(input.model, input.update),
      });
    },
    delete: async (input) => {
      const transformed = await transformWhere(input.model, logoutWhere(input.model, input.where));
      return adapter.delete({ ...input, where: transformed.where });
    },
    deleteMany: async (input) => {
      const transformed = await transformWhere(input.model, input.where);
      return adapter.deleteMany({ ...input, where: transformed.where });
    },
    consumeOne: async <T>(input: Parameters<typeof adapter.consumeOne<T>>[0]) => {
      const transformed = await transformWhere(input.model, input.where);
      const result = await adapter.consumeOne<T>({
        ...input,
        where: transformed.where,
      });
      return restoreToken(result, transformed.rawTokenByHash);
    },
    incrementOne: async <T>(input: Parameters<typeof adapter.incrementOne<T>>[0]) => {
      const transformed = await transformWhere(input.model, input.where);
      const result = await adapter.incrementOne<T>({
        ...input,
        where: transformed.where,
        set: input.set ? await transformUpdate(input.model, input.set) : undefined,
      });
      return restoreToken(result, transformed.rawTokenByHash);
    },
    transaction: async (callback) => adapter.transaction(async (transaction) =>
      callback(wrapIdpAdapter(transaction as DBAdapter<Options>, grant) as DBTransactionAdapter<Options>)),
  };
}

async function transformWhere(
  model: string,
  where: Where[],
): Promise<{ where: Where[]; rawTokenByHash: Map<string, string> }> {
  if (model !== "session") return { where, rawTokenByHash: new Map() };
  const rawTokenByHash = new Map<string, string>();
  const transformed = await Promise.all(where.map(async (condition) => {
    if (condition.field !== "token" || typeof condition.value === "number" || condition.value instanceof Date) {
      return condition;
    }
    if (Array.isArray(condition.value)) {
      if (condition.value.every((value): value is string => typeof value === "string")) {
        const values = await Promise.all(condition.value.map(async (value) => {
          const hash = await sha256Base64Url(value);
          rawTokenByHash.set(hash, value);
          return hash;
        }));
        return { ...condition, value: values } as Where;
      }
      return condition;
    }
    if (typeof condition.value === "string") {
      const hash = await sha256Base64Url(condition.value);
      rawTokenByHash.set(hash, condition.value);
      return { ...condition, value: hash };
    }
    return condition;
  }));
  return { where: transformed, rawTokenByHash };
}

async function transformUpdate(
  model: string,
  update: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (model !== "session" || typeof update.token !== "string") return update;
  return { ...update, token: await sha256Base64Url(update.token) };
}

function restoreToken<T>(
  row: T | null,
  rawTokenByHash: Map<string, string>,
): T | null {
  if (!row || typeof row !== "object") return row;
  const record = row as Record<string, unknown>;
  if (typeof record.token !== "string") return row;
  const raw = rawTokenByHash.get(record.token);
  return (raw ? { ...record, token: raw } : record) as T;
}

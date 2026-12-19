import { randomUUID } from "node:crypto";
import { z } from "zod";

export interface D1Statement {
  sql: string;
  params?: Array<string | number | null>;
}

interface D1RowResult<T> {
  results: T[];
  success: boolean;
}

interface D1Response<T> {
  success: boolean;
  errors?: Array<{ message: string }>;
  result?: D1RowResult<T> | Array<D1RowResult<T>>;
}

export interface D1Target {
  accountId: string;
  databaseId: string;
  apiToken: string;
}

export function resolveD1Target(environment: string): D1Target {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const databaseId = process.env.IDP_D1_DATABASE_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !databaseId || !apiToken || !["development", "staging", "production"].includes(environment)) {
    throw new Error("D1 operator configuration is unavailable");
  }
  return { accountId, databaseId, apiToken };
}

export async function executeD1<T = Record<string, unknown>>(
  target: D1Target,
  statements: D1Statement[],
): Promise<T[][]> {
  if (statements.length === 0) throw new Error("At least one D1 operator statement is required");
  const body = statements.map(({ sql, params = [] }) => ({ sql, params }));
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/d1/database/${target.databaseId}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body.length === 1 ? body[0] : { batch: body }),
    },
  );
  if (!response.ok) throw new Error("D1 operator request failed");
  const payload = await response.json() as D1Response<T>;
  if (!payload.success || !payload.result) throw new Error("D1 operator request failed");
  const results = Array.isArray(payload.result) ? payload.result : [payload.result];
  if (
    results.length !== statements.length ||
    results.some((result) => !result.success || !Array.isArray(result.results))
  ) {
    throw new Error("D1 operator statement failed");
  }
  return results.map((result) => result.results);
}

export function requireOperatorEnvironment(environment: string): void {
  const confirmation = argument("confirm-environment");
  if (!confirmation || confirmation !== environment) {
    throw new Error("Explicit target-environment confirmation is required");
  }
  if (process.env.CI === "true") throw new Error("Operator scripts are disabled in CI");
}

export function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

export function requiredArgument(name: string): string {
  const value = argument(name)?.trim();
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

export function requireInteractiveTty(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("This command requires an interactive TTY");
  }
}

export function now(): string {
  return new Date().toISOString();
}

export function uuid(): string {
  return randomUUID();
}

export async function hashClientSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Buffer.from(digest).toString("base64url");
}

export function normalizeScriptEmail(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized.length > 254 || !z.email().safeParse(normalized).success) {
    throw new Error("A valid email address is required");
  }
  return normalized;
}

export function validUuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error("A valid UUID is required");
  }
  return value;
}

export function requireLiteralRedirect(value: string, environment: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A literal redirect URI is required");
  }
  const local = environment === "development" &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if ((!local && url.protocol !== "https:") || url.hash || url.username || url.password) {
    throw new Error("The redirect URI must use the accepted literal form");
  }
  return value;
}

export async function requireDeliveryAcknowledgement(): Promise<void> {
  const { createInterface } = await import("node:readline/promises");
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await readline.question("Type DELIVERED after the relying party stores the secret: ");
    if (answer !== "DELIVERED") throw new Error("Client-secret delivery was not acknowledged");
  } finally {
    readline.close();
  }
}

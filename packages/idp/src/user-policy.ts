import { APIError } from "better-auth";
import type { Env } from "./env.js";

export interface ActiveUser {
  id: string;
  name: string;
  email: string;
  emailVerified: number | boolean;
}

export async function getActiveUser(env: Env, userId: string): Promise<ActiveUser> {
  const user = await env.DB
    .prepare("SELECT id, name, email, emailVerified FROM user WHERE id = ? AND status = 'active'")
    .bind(userId)
    .first<ActiveUser>();
  if (!user) {
    throw new APIError("FORBIDDEN", {
      error: "access_denied",
      message: "Identity is unavailable",
    });
  }
  return user;
}

export async function isActiveUser(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS active FROM user WHERE id = ? AND status = 'active'")
    .bind(userId)
    .first<{ active: number }>();
  return Boolean(row);
}

export async function requireActiveSessionUser(env: Env, userId: string): Promise<void> {
  if (!(await isActiveUser(env, userId))) {
    throw new APIError("FORBIDDEN", {
      error: "access_denied",
      message: "Identity is unavailable",
    });
  }
}

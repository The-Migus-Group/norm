import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  executeD1,
  now,
  requireOperatorEnvironment,
  requiredArgument,
  resolveD1Target,
  uuid,
  validUuid,
  type D1Statement,
  type D1Target,
} from "./d1-rest.js";

type Action = "disable" | "reactivate" | "erase";

export async function deprovisionUser(
  target: D1Target,
  userId: string,
  action: Action,
  environment: string,
): Promise<void> {
  validUuid(userId);
  if (action !== "disable" && action !== "reactivate" && action !== "erase") {
    throw new Error("Unsupported action");
  }
  const timestamp = now();
  const audit: D1Statement = {
    sql: `INSERT INTO operator_action (id, action, userId, environment, createdAt)
      SELECT ?, ?, id, ?, ? FROM user WHERE id = ? RETURNING userId`,
    params: [uuid(), `user-${action}`, environment, timestamp, userId],
  };
  let statements: D1Statement[];

  if (action === "disable") {
    statements = [
      { sql: "UPDATE user SET status = 'disabled', updatedAt = ? WHERE id = ? RETURNING id", params: [timestamp, userId] },
      { sql: "DELETE FROM session WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM oauthAccessToken WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM oauthRefreshToken WHERE userId = ?", params: [userId] },
      {
        sql: "DELETE FROM verification WHERE json_valid(value) AND json_extract(value, '$.userId') = ? AND json_extract(value, '$.type') = 'authorization_code'",
        params: [userId],
      },
      {
        sql: `DELETE FROM verification
          WHERE json_valid(value)
            AND json_extract(value, '$.type') = 'magic-link'
            AND json_extract(value, '$.email') = (SELECT email FROM user WHERE id = ?)`,
        params: [userId],
      },
      audit,
    ];
  } else if (action === "reactivate") {
    statements = [
      {
        sql: "UPDATE user SET status = 'active', updatedAt = ? WHERE id = ? RETURNING id",
        params: [timestamp, userId],
      },
      audit,
    ];
  } else {
    statements = [
      { sql: "DELETE FROM oauthAccessToken WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM oauthRefreshToken WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM oauthConsent WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM session WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM passkey WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM account WHERE userId = ?", params: [userId] },
      { sql: "DELETE FROM verification WHERE json_valid(value) AND json_extract(value, '$.userId') = ?", params: [userId] },
      {
        sql: `DELETE FROM verification
          WHERE json_valid(value)
            AND json_extract(value, '$.type') = 'magic-link'
            AND json_extract(value, '$.email') = (SELECT email FROM user WHERE id = ?)`,
        params: [userId],
      },
      {
        sql: `INSERT INTO identity_tombstone (id, erasedAt, updatedAt)
          SELECT id, ?, ? FROM user WHERE id = ? ON CONFLICT(id) DO NOTHING`,
        params: [timestamp, timestamp, userId],
      },
      audit,
      { sql: "DELETE FROM user WHERE id = ? RETURNING id", params: [userId] },
    ];
  }

  const results = await executeD1<{ id?: string; userId?: string }>(target, statements);
  const changed = results[action === "erase" ? results.length - 1 : 0];
  if (changed?.length !== 1 || changed[0]?.id !== userId) throw new Error("Identity was not found");
  const auditRows = results[action === "erase" ? results.length - 2 : results.length - 1];
  if (auditRows?.length !== 1 || auditRows[0]?.userId !== userId) {
    throw new Error("Identity action audit could not be verified");
  }
}

async function main(): Promise<void> {
  const environment = requiredArgument("environment");
  requireOperatorEnvironment(environment);
  const userId = validUuid(requiredArgument("user-id"));
  const action = requiredArgument("action");
  if (action !== "disable" && action !== "reactivate" && action !== "erase") {
    throw new Error("Unsupported action");
  }
  await deprovisionUser(resolveD1Target(environment), userId, action, environment);
  process.stdout.write(`Identity ${action} completed for ${userId}.\n`);
}

const invokedFile = process.argv[1];
if (invokedFile && resolve(invokedFile) === fileURLToPath(import.meta.url)) {
  await main().catch((error: unknown) => {
    process.stderr.write(`Unable to deprovision user: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}

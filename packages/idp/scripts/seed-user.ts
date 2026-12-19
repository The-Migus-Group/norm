import {
  executeD1,
  normalizeScriptEmail,
  now,
  requireOperatorEnvironment,
  requiredArgument,
  resolveD1Target,
  uuid,
} from "./d1-rest.js";

async function main(): Promise<void> {
  const environment = requiredArgument("environment");
  requireOperatorEnvironment(environment);
  const email = normalizeScriptEmail(requiredArgument("email"));
  const name = requiredArgument("name");
  if (name.length > 200) throw new Error("Name is too long");
  const target = resolveD1Target(environment);
  const subject = uuid();
  const timestamp = now();
  await executeD1(target, [{
    sql: `INSERT INTO user (id, name, email, emailVerified, status, createdAt, updatedAt)
      VALUES (?, ?, ?, 0, 'active', ?, ?)
      ON CONFLICT(email) DO NOTHING`,
    params: [subject, name, email, timestamp, timestamp],
  }]);
  const [rows] = await executeD1<{ id: string }>(target, [{
    sql: "SELECT id FROM user WHERE email = ?",
    params: [email],
  }]);
  const row = rows?.[0];
  if (!row) throw new Error("User seed failed");
  await executeD1(target, [{
    sql: "INSERT INTO operator_action (id, action, userId, environment, createdAt) VALUES (?, 'user-seeded', ?, ?, ?)",
    params: [uuid(), row.id, environment, now()],
  }]);
  process.stdout.write(`Subject: ${row.id}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`Unable to seed user: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});

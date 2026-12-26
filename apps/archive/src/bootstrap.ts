import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Client } from "pg";

// Only this one-shot Compose job receives the database administrator password.
async function bootstrap() {
  for (const name of ["password", "token"]) {
    const path = "/archive-secrets/" + name;
    if (!existsSync(path)) {
      writeFileSync(path, randomBytes(32).toString("hex"), {
        flag: "wx",
        mode: 0o600,
      });
    }
  }
  const password = readFileSync("/archive-secrets/password", "utf8");
  if (!/^[0-9a-f]{64}$/.test(password))
    throw new Error("Invalid archive password");
  const db = new Client();
  await db.connect();
  try {
    await db.query(`
      BEGIN;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='archive') THEN
          CREATE ROLE archive LOGIN;
        END IF;
      END $$;
      ALTER ROLE archive PASSWORD '${password}';
      CREATE SCHEMA IF NOT EXISTS archive AUTHORIZATION archive;
      ALTER ROLE archive SET search_path = archive;
      COMMIT;
    `);
  } finally {
    await db.end();
  }
}
void bootstrap();

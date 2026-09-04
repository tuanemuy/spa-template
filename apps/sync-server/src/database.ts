import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Client } from "@libsql/client";
import {
  applyPragmas,
  createLibsqlClient,
  type Database,
  getDatabase,
} from "@repo/core/adapters/libsql/client";
import { runMigrations } from "@repo/core/adapters/libsql/migrate";
import type { Env } from "./env";

export type OpenedDatabase = Readonly<{
  client: Client;
  db: Database;
}>;

/** Opens the configured libSQL database, applies PRAGMAs and migrations. */
export async function openDatabase(env: Env): Promise<OpenedDatabase> {
  if (env.DATABASE_URL.startsWith("file:")) {
    mkdirSync(path.dirname(env.DATABASE_URL.slice("file:".length)), {
      recursive: true,
    });
  }
  const client = createLibsqlClient({
    url: env.DATABASE_URL,
    ...(env.DATABASE_AUTH_TOKEN !== undefined
      ? { authToken: env.DATABASE_AUTH_TOKEN }
      : {}),
    ...(env.DATABASE_ENCRYPTION_KEY !== undefined
      ? { encryptionKey: env.DATABASE_ENCRYPTION_KEY }
      : {}),
  });
  await applyPragmas(client, { wal: env.DATABASE_URL !== ":memory:" });
  const db = getDatabase(client);
  await runMigrations(db);
  return { client, db };
}

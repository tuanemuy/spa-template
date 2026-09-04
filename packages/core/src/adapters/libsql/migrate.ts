import path from "node:path";
import { migrate } from "drizzle-orm/libsql/migrator";
import type { Database } from "./client";

/** Drizzle migrations generated from `schema.ts` by `pnpm db:generate`. */
export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "migrations");

/** Applies every pending migration; safe to run on every boot. */
export async function runMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

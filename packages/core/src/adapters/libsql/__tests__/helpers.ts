import { existsSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Client } from "@libsql/client";
import { migrate } from "drizzle-orm/libsql/migrator";
import { createLibsqlClient, type Database, getDatabase } from "../client";
import { member, organization, user } from "../schema";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../migrations");

export type TestDatabase = Readonly<{
  db: Database;
  client: Client;
  close: () => void;
}>;

/**
 * Builds an isolated libSQL database backed by a per-test temp file and
 * applies the drizzle migrations.
 *
 * Temp file (not `:memory:`): libSQL's sqlite3 backend reopens its
 * connection on `client.transaction()`, and a fresh `:memory:`
 * connection cannot see the schema of the previous one.
 *
 * Caller must invoke `close()` (typically in `afterEach`).
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const dbPath = path.join(
    os.tmpdir(),
    `libsql-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
  );
  const client = createLibsqlClient({ url: `file:${dbPath}` });
  await client.execute("PRAGMA journal_mode = WAL");
  await client.execute("PRAGMA foreign_keys = ON");

  if (!existsSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"))) {
    throw new Error(
      `No migrations in ${MIGRATIONS_DIR}. Run \`pnpm db:generate\` first.`,
    );
  }

  const db = getDatabase(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return {
    db,
    client,
    close: () => {
      client.close();
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(file)) unlinkSync(file);
      }
    },
  };
}

export type SeedWorkspaceOptions = Readonly<{
  id: string;
  /** Users to create (if missing) and enrol as members. */
  members?: readonly string[];
}>;

/**
 * Inserts a workspace (an `organization` row) and its members the way
 * Better Auth would, so rows that reference them — `todos.workspace_id`,
 * `member` — satisfy their foreign keys under `PRAGMA foreign_keys = ON`.
 */
export async function seedWorkspace(
  db: Database,
  options: SeedWorkspaceOptions,
): Promise<void> {
  const now = new Date(0);
  await db
    .insert(organization)
    .values({
      id: options.id,
      name: options.id,
      slug: options.id,
      createdAt: now,
    })
    .onConflictDoNothing();
  for (const userId of options.members ?? []) {
    await db
      .insert(user)
      .values({
        id: userId,
        name: userId,
        email: `${userId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    await db.insert(member).values({
      id: `${options.id}:${userId}`,
      organizationId: options.id,
      userId,
      role: "member",
      createdAt: now,
    });
  }
}

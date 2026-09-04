import { deleteDB, type IDBPDatabase, openDB } from "idb";
import {
  type AppDbSchema,
  DATABASE_VERSION,
  databaseName,
  userDatabasePrefix,
} from "./schema";

export type IndexedDbDatabase = IDBPDatabase<AppDbSchema>;

export type OpenIndexedDbOptions = Readonly<{
  userId: string;
  workspaceId: string;
  /**
   * Called after this connection has been closed because another tab
   * opened the database at a newer version — or deleted it on logout.
   * The caller should prompt for a reload; every later operation on the
   * closed connection fails.
   */
  onVersionChange?: () => void;
}>;

/**
 * Opens (and on first use, creates) the workspace database.
 *
 * Schema migrations run in `upgrade`, keyed on `oldVersion`, so a client
 * that skipped several releases replays every step in order. Each step
 * only creates stores and indexes — row shapes are validated on read, so
 * a field added to a row never needs a version bump.
 */
export async function openIndexedDb(
  options: OpenIndexedDbOptions,
): Promise<IndexedDbDatabase> {
  let handle: IndexedDbDatabase | null = null;
  const db = await openDB<AppDbSchema>(
    databaseName(options.userId, options.workspaceId),
    DATABASE_VERSION,
    {
      upgrade(upgrading, oldVersion) {
        if (oldVersion < 1) {
          upgrading.createObjectStore("todos", { keyPath: "id" });
          const outbox = upgrading.createObjectStore("outbox", {
            keyPath: "seq",
            autoIncrement: true,
          });
          outbox.createIndex("byEventId", "id", { unique: true });
          outbox.createIndex("byAggregateId", "aggregateId");
          upgrading.createObjectStore("meta", { keyPath: "key" });
        }
      },
      // Holding the connection open would block the other tab's upgrade
      // (or the logout's delete) forever; yield immediately and let the
      // app ask for a reload.
      blocking() {
        handle?.close();
        options.onVersionChange?.();
      },
    },
  );
  handle = db;
  return db;
}

/**
 * Deletes the workspace database. Other tabs holding it open receive a
 * `versionchange` and close through their `blocking` hook, so the delete
 * completes once they have yielded. Callers must have checked that the
 * outbox has drained — the rows go with the database.
 */
export function deleteIndexedDb(
  userId: string,
  workspaceId: string,
): Promise<void> {
  return deleteDB(databaseName(userId, workspaceId));
}

/**
 * Workspace ids of every database this user has opened on this browser.
 * Empty where `indexedDB.databases()` is unavailable — a logout then
 * removes only the workspace it was called from.
 */
export async function listIndexedDbWorkspaces(
  userId: string,
): Promise<readonly string[]> {
  if (typeof indexedDB.databases !== "function") return [];
  const prefix = userDatabasePrefix(userId);
  const found = await indexedDB.databases();
  return found.flatMap(({ name }) =>
    name?.startsWith(prefix) === true ? [name.slice(prefix.length)] : [],
  );
}

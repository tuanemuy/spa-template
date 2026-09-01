import { type Client, createClient } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import * as schema from "./schema";

export type Database = LibSQLDatabase<typeof schema>;

export type CreateLibsqlClientOptions = Readonly<{
  url: string;
  authToken?: string;
  encryptionKey?: string;
  /** Busy timeout (ms) applied to every connection the client opens. */
  busyTimeoutMs?: number;
}>;

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/**
 * Creates a libSQL client. URLs may be `file:`, `:memory:`, or any
 * remote form the driver supports. PRAGMAs are not applied here — call
 * {@link applyPragmas} after construction in production paths.
 *
 * The busy timeout is a driver option rather than a PRAGMA: the embedded
 * driver drops its connection after every `transaction()` and lazily
 * opens a new one, so a `PRAGMA busy_timeout` issued on the first
 * connection does not survive. Without it two concurrent write UoWs fail
 * immediately with `SQLITE_BUSY` instead of serialising and letting the
 * loser surface as an OCC `ConflictError`.
 */
export function createLibsqlClient(options: CreateLibsqlClientOptions): Client {
  return createClient({
    url: options.url,
    timeout: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    ...(options.authToken !== undefined
      ? { authToken: options.authToken }
      : {}),
    ...(options.encryptionKey !== undefined
      ? { encryptionKey: options.encryptionKey }
      : {}),
  });
}

/**
 * Apply production PRAGMAs: `WAL` (readers unblocked by single writer)
 * and `foreign_keys=ON`. The busy timeout is a client option (see
 * {@link createLibsqlClient}); the UoW does not retry on contention.
 * Pass `wal: false` for `:memory:` test databases.
 */
export async function applyPragmas(
  client: Client,
  options: { wal?: boolean } = {},
): Promise<void> {
  const wal = options.wal ?? true;
  if (wal) {
    await client.execute("PRAGMA journal_mode = WAL");
  }
  await client.execute("PRAGMA foreign_keys = ON");
}

/**
 * Wraps a libSQL `Client` into a Drizzle handle pre-bound to the project
 * schema. Caller owns the client lifecycle (`client.close()` at shutdown).
 */
export function getDatabase(client: Client): Database {
  return drizzle(client, { schema });
}

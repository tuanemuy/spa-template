import type { Database } from "@repo/core/adapters/libsql/client";
import { LibsqlMembershipReader } from "@repo/core/adapters/libsql/repositories/membershipReader";
import { LibsqlSyncStore } from "@repo/core/adapters/libsql/repositories/syncStore";
import { type Clock, SystemClock } from "../ports/clock";
import { type IdGenerator, UuidV7Generator } from "../ports/idGenerator";
import { ConsoleLogger, type Logger } from "../ports/logger";
import type { SyncServerContainer } from "./types";

export type CreateSyncServerContainerOptions = Readonly<{
  db: Database;
  clock?: Clock;
  idGenerator?: IdGenerator;
  logger?: Logger;
}>;

/**
 * Wires the sync-server container over an already-migrated libSQL
 * handle. The caller owns the client lifecycle and the migration step
 * (see `adapters/libsql/migrate.ts`).
 */
export function createSyncServerContainer(
  options: CreateSyncServerContainerOptions,
): SyncServerContainer {
  const clock = options.clock ?? SystemClock;
  const idGenerator = options.idGenerator ?? UuidV7Generator;
  const logger = options.logger ?? ConsoleLogger;
  return {
    clock,
    idGenerator,
    logger,
    syncStore: new LibsqlSyncStore(options.db, idGenerator, clock),
    membershipReader: new LibsqlMembershipReader(options.db),
  };
}

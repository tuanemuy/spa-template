import {
  deleteIndexedDb,
  type IndexedDbDatabase,
  openIndexedDb,
} from "@repo/core/adapters/indexeddb/client";
import { IndexedDbOutboxRepository } from "@repo/core/adapters/indexeddb/outboxRepository";
import { IndexedDbReplicaUnitOfWorkProvider } from "@repo/core/adapters/indexeddb/replicaUnitOfWork";
import { IndexedDbSyncMetaRepository } from "@repo/core/adapters/indexeddb/syncMetaRepository";
import { createTodoReader } from "@repo/core/adapters/indexeddb/todoRepository";
import { IndexedDbUnitOfWorkProvider } from "@repo/core/adapters/indexeddb/unitOfWork";
import { type Clock, SystemClock } from "../ports/clock";
import { type IdGenerator, UuidV7Generator } from "../ports/idGenerator";
import { ConsoleLogger, type Logger } from "../ports/logger";
import { NoopRelayTrigger, type RelayTrigger } from "../ports/relayTrigger";
import type { BrowserContainer } from "./types";

export type CreateBrowserContainerOptions = Readonly<{
  userId: string;
  workspaceId: string;
  /** See `openIndexedDb` — fired after the connection was closed. */
  onVersionChange?: () => void;
  relayTrigger?: RelayTrigger;
  clock?: Clock;
  idGenerator?: IdGenerator;
  logger?: Logger;
}>;

export type BrowserRuntime = Readonly<{
  container: BrowserContainer;
  db: IndexedDbDatabase;
  /** Releases the connection; the data stays. */
  close: () => void;
  /**
   * Closes the connection and deletes the workspace database. The caller
   * (logout) is responsible for the "outbox has drained" check — nothing
   * here re-verifies it.
   */
  destroy: () => Promise<void>;
}>;

/**
 * Opens the workspace database and wires the browser container on top
 * of it.
 */
export async function createBrowserContainer(
  options: CreateBrowserContainerOptions,
): Promise<BrowserRuntime> {
  const clock = options.clock ?? SystemClock;
  const idGenerator = options.idGenerator ?? UuidV7Generator;
  const logger = options.logger ?? ConsoleLogger;
  const relayTrigger = options.relayTrigger ?? NoopRelayTrigger;

  const db = await openIndexedDb({
    userId: options.userId,
    workspaceId: options.workspaceId,
    ...(options.onVersionChange !== undefined
      ? { onVersionChange: options.onVersionChange }
      : {}),
  });

  const container: BrowserContainer = {
    clock,
    idGenerator,
    logger,
    unitOfWorkProvider: new IndexedDbUnitOfWorkProvider(
      db,
      clock,
      idGenerator,
      relayTrigger,
    ),
    outboxRepository: new IndexedDbOutboxRepository(db, clock, idGenerator),
    todoReader: createTodoReader(db, idGenerator),
    syncMetaRepository: new IndexedDbSyncMetaRepository(db),
    replicaUnitOfWorkProvider: new IndexedDbReplicaUnitOfWorkProvider(
      db,
      idGenerator,
    ),
  };

  return {
    container,
    db,
    close: () => db.close(),
    destroy: async () => {
      db.close();
      await deleteIndexedDb(options.userId, options.workspaceId);
    },
  };
}

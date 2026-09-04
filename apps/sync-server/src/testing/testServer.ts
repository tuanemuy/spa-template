import { existsSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type SeedWorkspaceOptions,
  seedWorkspace,
} from "@repo/core/adapters/libsql/__tests__/helpers";
import {
  createLibsqlClient,
  getDatabase,
} from "@repo/core/adapters/libsql/client";
import { runMigrations } from "@repo/core/adapters/libsql/migrate";
import { createSyncServerContainer } from "@repo/core/application/di/syncServer";
import type { SyncServerContainer } from "@repo/core/application/di/types";
import type { Logger } from "@repo/core/application/ports/logger";
import type { Hono } from "hono";
import { defineWebSocketHelper } from "hono/ws";
import { createSyncApp } from "../app";
import type { Authenticate } from "../auth";
import { type ChangeHub, createChangeHub } from "../changeHub";

/**
 * Stands in for the session cookie in tests: the header's value is the
 * user id. Membership is still read from the real `member` table, so a
 * test seeds workspaces with `seedWorkspace` first.
 */
export const TEST_USER_HEADER = "X-Test-User";

export type TestSyncServer = Readonly<{
  app: Hono;
  hub: ChangeHub;
  container: SyncServerContainer;
  seedWorkspace: (options: SeedWorkspaceOptions) => Promise<void>;
  close: () => void;
}>;

export type TestSyncServerOptions = Readonly<{
  logger?: Logger;
  staticRoot?: string;
  /** Replaces the header-based fake; the default consults the real membership table. */
  authenticate?: Authenticate;
  reauthorizeIntervalMs?: number;
}>;

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * A sync app over a fresh temp-file libSQL database, without a socket
 * server or Better Auth. The WebSocket route is stubbed to 404; tests
 * that need a real socket start `serve` themselves. Identity comes from
 * `TEST_USER_HEADER`; membership from the database.
 */
export async function createTestSyncServer(
  options: TestSyncServerOptions = {},
): Promise<TestSyncServer> {
  const dbPath = path.join(
    os.tmpdir(),
    `sync-server-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
  );
  const client = createLibsqlClient({ url: `file:${dbPath}` });
  await client.execute("PRAGMA journal_mode = WAL");
  await client.execute("PRAGMA foreign_keys = ON");
  const db = getDatabase(client);
  await runMigrations(db);
  const container = createSyncServerContainer({
    db,
    logger: options.logger ?? silentLogger,
  });
  const hub = createChangeHub();
  const authenticate: Authenticate =
    options.authenticate ??
    (async (request, workspaceId) => {
      const userId = request.headers.get(TEST_USER_HEADER);
      if (userId === null) return { kind: "unauthenticated" };
      if (!(await container.membershipReader.isMember(userId, workspaceId))) {
        return { kind: "forbidden" };
      }
      return { kind: "actor", actor: { userId, workspaceId } };
    });
  const app = createSyncApp({
    container,
    hub,
    authenticate,
    upgradeWebSocket: defineWebSocketHelper((c) =>
      c.json({ error: "NO_WEBSOCKET" }, 404),
    ),
    ...(options.staticRoot !== undefined
      ? { staticRoot: options.staticRoot }
      : {}),
    ...(options.reauthorizeIntervalMs !== undefined
      ? { reauthorizeIntervalMs: options.reauthorizeIntervalMs }
      : {}),
  });
  return {
    app,
    hub,
    container,
    seedWorkspace: (seed) => seedWorkspace(db, seed),
    close: () => {
      client.close();
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(file)) unlinkSync(file);
      }
    },
  };
}

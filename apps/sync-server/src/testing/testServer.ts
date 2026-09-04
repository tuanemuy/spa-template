import { existsSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { type ChangeHub, createChangeHub } from "../changeHub";

export type TestSyncServer = Readonly<{
  app: Hono;
  hub: ChangeHub;
  container: SyncServerContainer;
  close: () => void;
}>;

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * A sync app over a fresh temp-file libSQL database, without a socket
 * server. The WebSocket route is stubbed to 404; tests that need a real
 * socket start `serve` themselves.
 */
export async function createTestSyncServer(
  options: { logger?: Logger; staticRoot?: string } = {},
): Promise<TestSyncServer> {
  const dbPath = path.join(
    os.tmpdir(),
    `sync-server-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
  );
  const client = createLibsqlClient({ url: `file:${dbPath}` });
  await client.execute("PRAGMA journal_mode = WAL");
  const db = getDatabase(client);
  await runMigrations(db);
  const container = createSyncServerContainer({
    db,
    logger: options.logger ?? silentLogger,
  });
  const hub = createChangeHub();
  const app = createSyncApp({
    container,
    hub,
    upgradeWebSocket: defineWebSocketHelper((c) =>
      c.json({ error: "NO_WEBSOCKET" }, 404),
    ),
    ...(options.staticRoot !== undefined
      ? { staticRoot: options.staticRoot }
      : {}),
  });
  return {
    app,
    hub,
    container,
    close: () => {
      client.close();
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        if (existsSync(file)) unlinkSync(file);
      }
    },
  };
}

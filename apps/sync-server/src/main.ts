import {
  serve,
  upgradeWebSocket,
  type WebSocketServerLike,
} from "@hono/node-server";
import { createSyncServerContainer } from "@repo/core/application/di/syncServer";
import { ConsoleLogger } from "@repo/core/application/ports/logger";
import { WebSocketServer } from "ws";
import { createSyncApp } from "./app";
import {
  configuredSocialProviders,
  createAuth,
  createAuthenticate,
} from "./auth";
import { createChangeHub } from "./changeHub";
import { openDatabase } from "./database";
import { loadEnv } from "./env";

const env = loadEnv();
const logger = ConsoleLogger;
const { client, db } = await openDatabase(env);
const container = createSyncServerContainer({ db, logger });
const auth = createAuth({ db, env, logger });
const hub = createChangeHub();
const app = createSyncApp({
  container,
  hub,
  authenticate: createAuthenticate(auth, container.membershipReader),
  auth: {
    handler: (request) => auth.handler(request),
    socialProviders: configuredSocialProviders(env),
  },
  upgradeWebSocket,
  ...(env.STATIC_ROOT !== undefined ? { staticRoot: env.STATIC_ROOT } : {}),
});

const wss = new WebSocketServer({ noServer: true });
const server = serve(
  {
    fetch: app.fetch,
    port: env.PORT,
    hostname: env.HOSTNAME,
    // `ws` types `noServer` as optional; the adapter wants it definite.
    websocket: { server: wss as unknown as WebSocketServerLike },
  },
  (info) => {
    logger.info(`[sync] listening on http://${info.address}:${info.port}`, {
      database: env.DATABASE_URL,
      staticRoot: env.STATIC_ROOT ?? null,
      socialProviders: configuredSocialProviders(env),
    });
  },
);

// Tombstones and processed event ids are kept for `SYNC_RETENTION_MS`;
// a replica whose cursor falls behind the pruned range bootstraps again.
const prune = async (): Promise<void> => {
  const cutoff = new Date(
    container.clock.now().getTime() - env.SYNC_RETENTION_MS,
  );
  try {
    const tombstones = await container.syncStore.pruneTombstones(cutoff);
    const events = await container.syncStore.pruneProcessedEvents(cutoff);
    logger.info("[sync] pruned", {
      tombstones: tombstones.deleted,
      processedEvents: events.deleted,
    });
  } catch (cause) {
    logger.error("[sync] prune failed", { cause });
  }
};
const pruneTimer = setInterval(() => void prune(), env.SYNC_PRUNE_INTERVAL_MS);
void prune();

let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[sync] ${signal} received, shutting down`);
  clearInterval(pruneTimer);
  for (const socket of wss.clients) socket.close(1001, "server shutting down");
  server.close(() => {
    client.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5_000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

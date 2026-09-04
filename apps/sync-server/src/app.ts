import { serveStatic } from "@hono/node-server/serve-static";
import type { SyncServerContainer } from "@repo/core/application/di/types";
import {
  createPushApplier,
  toPushResult,
} from "@repo/core/application/sync/applyPushedEvent";
import {
  pullQuerySchema,
  pushRequestSchema,
  type ServerMessage,
  SYNC_PROTOCOL_HEADER,
  SYNC_PROTOCOL_QUERY,
  SYNC_PROTOCOL_VERSION,
} from "@repo/core/application/sync/wire";
import { Hono } from "hono";
import type { UpgradeWebSocket } from "hono/ws";
import type { ChangeHub } from "./changeHub";

export type SyncAppDeps = Readonly<{
  container: SyncServerContainer;
  hub: ChangeHub;
  /**
   * Runtime-specific WebSocket upgrade (`@hono/node-server`'s in
   * production). Injected so the app can be exercised through
   * `app.request` without a socket server.
   */
  upgradeWebSocket: UpgradeWebSocket;
  /** Directory of the built SPA to serve alongside the API; omitted in dev. */
  staticRoot?: string;
}>;

/**
 * The sync server's HTTP surface. Three endpoints under `/sync`, all
 * behind the protocol-version guard, plus optional static serving of the
 * SPA with an `index.html` fallback for client-side routes.
 *
 * Validation is layered as the ADR prescribes: the envelope is checked
 * here (`400` refuses the whole request), each event's shape and domain
 * invariants are checked by the applier (`rejected` for that event
 * only).
 */
export function createSyncApp(deps: SyncAppDeps): Hono {
  const { container, hub } = deps;
  const applier = createPushApplier(container, {
    onCommitted: (change) => hub.publish(change),
  });

  const app = new Hono();

  app.use("/sync/*", async (c, next) => {
    const claimed =
      c.req.header(SYNC_PROTOCOL_HEADER) ?? c.req.query(SYNC_PROTOCOL_QUERY);
    if (claimed !== String(SYNC_PROTOCOL_VERSION)) {
      return c.json(
        { error: "PROTOCOL_MISMATCH", expected: SYNC_PROTOCOL_VERSION },
        426,
      );
    }
    return next();
  });

  app.post("/sync/push", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "INVALID_JSON" }, 400);
    }
    const parsed = pushRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "INVALID_ENVELOPE", issues: parsed.error.issues },
        400,
      );
    }
    // Sequential on purpose: a client batches one aggregate's events in
    // the order they happened, and `created` must land before `renamed`.
    const results = [];
    for (const event of parsed.data.events) {
      results.push(toPushResult(await applier.apply(event)));
    }
    return c.json({ results });
  });

  app.get("/sync/pull", async (c) => {
    const parsed = pullQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json(
        { error: "INVALID_QUERY", issues: parsed.error.issues },
        400,
      );
    }
    const result = await container.syncStore.pull(parsed.data);
    if (result.kind === "gone") {
      return c.json({ error: "CURSOR_TOO_OLD" }, 410);
    }
    return c.json({
      changes: result.changes,
      cursor: result.cursor,
      hasMore: result.hasMore,
    });
  });

  app.get(
    "/sync/ws",
    deps.upgradeWebSocket(() => {
      let unsubscribe: (() => void) | null = null;
      const send = (ws: { send(data: string): void }, message: ServerMessage) =>
        ws.send(JSON.stringify(message));
      return {
        onOpen: (_event, ws) => {
          // Subscribe first, then say so: a client that pulls after
          // `ready` cannot miss a commit that lands in between.
          unsubscribe = hub.subscribe((change) => {
            try {
              send(ws, { type: "change", change });
            } catch (cause) {
              container.logger.warn("[sync] websocket send failed", { cause });
            }
          });
          send(ws, { type: "ready" });
        },
        onClose: () => {
          unsubscribe?.();
          unsubscribe = null;
        },
        onError: (event) => {
          container.logger.warn("[sync] websocket error", { cause: event });
          unsubscribe?.();
          unsubscribe = null;
        },
      };
    }),
  );

  app.all("/sync/*", (c) => c.json({ error: "NOT_FOUND" }, 404));

  app.onError((error, c) => {
    container.logger.error("[sync] request failed", {
      method: c.req.method,
      path: c.req.path,
      cause: error,
    });
    return c.json({ error: "INTERNAL" }, 500);
  });

  if (deps.staticRoot !== undefined) {
    const root = deps.staticRoot;
    // Hashed chunks are immutable; everything else (`index.html`, the
    // worker, the manifest) must be revalidated so a deploy is picked up
    // on the next navigation and the worker's own update check.
    app.use("*", async (c, next) => {
      await next();
      c.res.headers.set(
        "Cache-Control",
        c.req.path.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      );
    });
    app.use("*", serveStatic({ root }));
    app.get("*", serveStatic({ root, path: "index.html" }));
  }

  return app;
}

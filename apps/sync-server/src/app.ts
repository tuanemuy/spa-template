import { serveStatic } from "@hono/node-server/serve-static";
import type { SyncServerContainer } from "@repo/core/application/di/types";
import type { Actor } from "@repo/core/application/sync/actor";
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
  SYNC_USER_HEADER,
  SYNC_WORKSPACE_HEADER,
  SYNC_WORKSPACE_QUERY,
  workspaceIdSchema,
} from "@repo/core/application/sync/wire";
import { Hono } from "hono";
import type { UpgradeWebSocket, WSContext } from "hono/ws";
import {
  AUTH_BASE_PATH,
  type Authenticate,
  type AuthResult,
  type SocialProviderId,
} from "./auth";
import type { ChangeHub } from "./changeHub";

declare module "hono" {
  interface ContextVariableMap {
    /** Set by the `/sync/*` guard; every sync handler runs on its behalf. */
    actor: Actor;
  }
}

/** What the app needs from Better Auth; injected so tests can leave it out. */
export type AuthEndpoints = Readonly<{
  handler: (request: Request) => Promise<Response>;
  socialProviders: readonly SocialProviderId[];
}>;

export type SyncAppDeps = Readonly<{
  container: SyncServerContainer;
  hub: ChangeHub;
  /** Resolves the caller of a `/sync/*` request; a fake in tests. */
  authenticate: Authenticate;
  /** Better Auth, mounted at `/api/auth/*`; omitted in tests. */
  auth?: AuthEndpoints;
  /**
   * Runtime-specific WebSocket upgrade (`@hono/node-server`'s in
   * production). Injected so the app can be exercised through
   * `app.request` without a socket server.
   */
  upgradeWebSocket: UpgradeWebSocket;
  /** Directory of the built SPA to serve alongside the API; omitted in dev. */
  staticRoot?: string;
  /**
   * How often an open `/sync/ws` connection re-runs `authenticate`. The
   * guards run once, at the upgrade; this is what ends a stream whose
   * session has since expired or whose membership has since been revoked.
   */
  reauthorizeIntervalMs?: number;
}>;

export const DEFAULT_REAUTHORIZE_INTERVAL_MS = 60_000;

/** Close codes for a socket whose authorisation lapsed mid-stream. */
const CLOSE_UNAUTHENTICATED = 4401;
const CLOSE_NOT_A_MEMBER = 4403;

/**
 * The sync server's HTTP surface: Better Auth under `/api/auth`, a small
 * `/api/auth-config` the login page reads, three endpoints under `/sync`,
 * and optional static serving of the SPA with an `index.html` fallback
 * for client-side routes.
 *
 * Every `/sync/*` request passes three guards in order — the protocol
 * version (`426`), the workspace it names (`400` when missing), and the
 * caller (`401` without a session, `403` when not a member) — and the
 * handlers then run on the resolved `Actor`, never on the raw session.
 * Every answer echoes the resolved user (`X-Sync-User`, `userId` on the
 * socket's `ready` frame) so a replica can tell that the cookie belongs
 * to someone other than the user its local database belongs to.
 *
 * Validation is layered as the ADR prescribes: the envelope is checked
 * here (`400` refuses the whole request), each event's shape and domain
 * invariants are checked by the applier (`rejected` for that event
 * only).
 */
export function createSyncApp(deps: SyncAppDeps): Hono {
  const { container, hub } = deps;
  const reauthorizeIntervalMs =
    deps.reauthorizeIntervalMs ?? DEFAULT_REAUTHORIZE_INTERVAL_MS;
  const applier = createPushApplier(container, {
    onCommitted: (committed) => hub.publish(committed),
  });

  const app = new Hono();

  if (deps.auth !== undefined) {
    const { handler } = deps.auth;
    app.all(`${AUTH_BASE_PATH}/*`, (c) => handler(c.req.raw));
  }
  app.get("/api/auth-config", (c) =>
    c.json({ socialProviders: deps.auth?.socialProviders ?? [] }),
  );
  app.all("/api/*", (c) => c.json({ error: "NOT_FOUND" }, 404));

  app.use("/sync/*", async (c, next) => {
    const claimed =
      c.req.header(SYNC_PROTOCOL_HEADER) ?? c.req.query(SYNC_PROTOCOL_QUERY);
    if (claimed !== String(SYNC_PROTOCOL_VERSION)) {
      return c.json(
        { error: "PROTOCOL_MISMATCH", expected: SYNC_PROTOCOL_VERSION },
        426,
      );
    }
    const workspace = workspaceIdSchema.safeParse(
      c.req.header(SYNC_WORKSPACE_HEADER) ?? c.req.query(SYNC_WORKSPACE_QUERY),
    );
    if (!workspace.success) {
      return c.json({ error: "MISSING_WORKSPACE" }, 400);
    }
    const result = await deps.authenticate(c.req.raw, workspace.data);
    switch (result.kind) {
      case "unauthenticated":
        return c.json({ error: "UNAUTHENTICATED" }, 401);
      case "forbidden":
        return c.json({ error: "NOT_A_MEMBER" }, 403);
      case "actor":
        c.set("actor", result.actor);
        c.header(SYNC_USER_HEADER, result.actor.userId);
        return next();
    }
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
    const actor = c.get("actor");
    // Sequential on purpose: a client batches one aggregate's events in
    // the order they happened, and `created` must land before `renamed`.
    const results = [];
    for (const event of parsed.data.events) {
      results.push(toPushResult(await applier.apply(actor, event)));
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
    const result = await container.syncStore.pull({
      workspaceId: c.get("actor").workspaceId,
      ...parsed.data,
    });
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
    deps.upgradeWebSocket((c) => {
      const { userId, workspaceId } = c.get("actor");
      const upgrade = c.req.raw;
      let unsubscribe: (() => void) | null = null;
      let recheck: ReturnType<typeof setInterval> | null = null;
      const send = (ws: WSContext, message: ServerMessage) =>
        ws.send(JSON.stringify(message));
      const teardown = (): void => {
        unsubscribe?.();
        unsubscribe = null;
        if (recheck !== null) clearInterval(recheck);
        recheck = null;
      };
      // The guard's check again, on the upgrade request's own cookie:
      // re-resolved against the session and membership tables, so an
      // expired session or a revoked membership ends the stream instead
      // of outliving its authorisation.
      const reauthorize = async (ws: WSContext): Promise<void> => {
        let result: AuthResult;
        try {
          result = await deps.authenticate(upgrade, workspaceId);
        } catch (cause) {
          container.logger.warn("[sync] websocket reauthorization failed", {
            cause,
          });
          return;
        }
        if (result.kind === "actor" && result.actor.userId === userId) return;
        teardown();
        if (result.kind === "forbidden") {
          ws.close(CLOSE_NOT_A_MEMBER, "NOT_A_MEMBER");
        } else {
          ws.close(CLOSE_UNAUTHENTICATED, "UNAUTHENTICATED");
        }
      };
      return {
        onOpen: (_event, ws) => {
          // Subscribe first, then say so: a client that pulls after
          // `ready` cannot miss a commit that lands in between.
          unsubscribe = hub.subscribe(workspaceId, (change) => {
            try {
              send(ws, { type: "change", change });
            } catch (cause) {
              container.logger.warn("[sync] websocket send failed", { cause });
            }
          });
          recheck = setInterval(
            () => void reauthorize(ws),
            reauthorizeIntervalMs,
          );
          send(ws, { type: "ready", userId });
        },
        onClose: teardown,
        onError: (event) => {
          container.logger.warn("[sync] websocket error", { cause: event });
          teardown();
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

import { createHttpSyncGateway } from "@repo/core/adapters/http/syncGateway";
import type { SyncGateway } from "@repo/core/application/sync/gateway";
import type { Hono } from "hono";
import type { ChangeHub } from "../changeHub";
import { TEST_USER_HEADER } from "./testServer";

export type InProcessGatewayOptions = Readonly<{
  app: Hono;
  hub: ChangeHub;
  /** Presented as the test session; `null` sends no identity at all. */
  userId: string | null;
  workspaceId: string;
  /** Simulates the network: `false` makes every request fail to connect. */
  reachable?: () => boolean;
  protocolVersion?: number;
}>;

/**
 * A `SyncGateway` wired straight into a sync app in the same process:
 * HTTP goes through `app.request` with the test identity header, the
 * subscription straight through the hub. What the browser runtime's
 * tests use to talk to a real server without sockets.
 */
export function createInProcessSyncGateway(
  options: InProcessGatewayOptions,
): SyncGateway {
  const reachable = options.reachable ?? (() => true);
  const http = createHttpSyncGateway({
    origin: "http://sync.test",
    workspaceId: options.workspaceId,
    // Never compared when anonymous: the server refuses the request
    // before it names anyone.
    userId: options.userId ?? "anonymous",
    ...(options.protocolVersion !== undefined
      ? { protocolVersion: options.protocolVersion }
      : {}),
    fetch: async (input, init) => {
      if (!reachable()) throw new TypeError("Failed to fetch");
      const headers = new Headers(init?.headers);
      if (options.userId !== null)
        headers.set(TEST_USER_HEADER, options.userId);
      return options.app.request(input, { ...init, headers });
    },
  });
  return {
    push: http.push,
    pull: http.pull,
    subscribe: (handlers) => {
      let closed = false;
      if (!reachable()) {
        queueMicrotask(() => {
          if (closed) return;
          closed = true;
          handlers.onClose();
        });
        return { close: () => {} };
      }
      const unsubscribe = options.hub.subscribe(
        options.workspaceId,
        (change) => {
          if (!closed) handlers.onChange(change);
        },
      );
      queueMicrotask(() => {
        if (!closed) handlers.onReady();
      });
      return {
        close: () => {
          if (closed) return;
          closed = true;
          unsubscribe();
          handlers.onClose();
        },
      };
    },
  };
}

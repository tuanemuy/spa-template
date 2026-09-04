import { createHttpSyncGateway } from "@repo/core/adapters/http/syncGateway";
import type { SyncGateway } from "@repo/core/application/sync/gateway";
import type { Hono } from "hono";
import type { ChangeHub } from "../changeHub";

export type InProcessGatewayOptions = Readonly<{
  app: Hono;
  hub: ChangeHub;
  /** Simulates the network: `false` makes every request fail to connect. */
  reachable?: () => boolean;
  protocolVersion?: number;
}>;

/**
 * A `SyncGateway` wired straight into a sync app in the same process:
 * HTTP goes through `app.request`, the subscription straight through the
 * hub. What the browser runtime's tests use to talk to a real server
 * without sockets.
 */
export function createInProcessSyncGateway(
  options: InProcessGatewayOptions,
): SyncGateway {
  const reachable = options.reachable ?? (() => true);
  const http = createHttpSyncGateway({
    origin: "http://sync.test",
    ...(options.protocolVersion !== undefined
      ? { protocolVersion: options.protocolVersion }
      : {}),
    fetch: async (input, init) => {
      if (!reachable()) throw new TypeError("Failed to fetch");
      return options.app.request(input, init);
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
      const unsubscribe = options.hub.subscribe((change) => {
        if (!closed) handlers.onChange(change);
      });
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

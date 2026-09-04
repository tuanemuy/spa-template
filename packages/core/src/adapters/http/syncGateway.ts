import type {
  PullArgs,
  PushResult,
  SubscribeHandlers,
  SyncGateway,
  SyncSubscription,
} from "@repo/core/application/sync/gateway";
import {
  PULL_DEFAULT_LIMIT,
  type PushResponse,
  pullResponseSchema,
  pushResponseSchema,
  SYNC_PROTOCOL_HEADER,
  SYNC_PROTOCOL_QUERY,
  SYNC_PROTOCOL_VERSION,
  SYNC_USER_HEADER,
  SYNC_WORKSPACE_HEADER,
  SYNC_WORKSPACE_QUERY,
  serverMessageSchema,
  toWireEvent,
} from "@repo/core/application/sync/wire";
import { EventId } from "@repo/core/domain/common/event";

type WirePushResult = PushResponse["results"][number];

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/** The slice of the WebSocket API the gateway uses (DOM and Node agree on it). */
export interface WebSocketLike {
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  close(): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export type HttpSyncGatewayOptions = Readonly<{
  /** The workspace every request of this gateway acts on. */
  workspaceId: string;
  /**
   * The user the local database belongs to. The server echoes the user
   * its session resolved to; an answer for anyone else is `unauthorized`,
   * because pushing this replica's outbox under another account is the
   * one thing the cookie alone cannot prevent.
   */
  userId: string;
  /** Origin of the sync server (`http://localhost:3001`). Defaults to the page origin. */
  origin?: string;
  fetch?: FetchLike;
  webSocket?: WebSocketFactory;
  protocolVersion?: number;
}>;

/**
 * `SyncGateway` over the HTTP + WebSocket protocol of `apps/sync-server`.
 * The session travels as the browser's cookie; the workspace as the
 * `X-Sync-Workspace` header (query `workspace` on the socket).
 *
 * Every failure becomes an outcome, never a throw: a network error or a
 * response the client cannot interpret is `unreachable`, `401` is
 * `unauthorized`, `403` is `forbidden`, `426` is `outdated`, `410` on a
 * pull is `gone`. A `400` (the envelope was refused) is reported as `ok`
 * with every event `retryable`, so the outbox's retry budget — not an
 * endless silent loop — decides what happens to a request this build
 * cannot form. An accepted answer that names a user other than `userId`
 * (`X-Sync-User`, or `userId` on `ready`) is `unauthorized` as well.
 */
export function createHttpSyncGateway(
  options: HttpSyncGatewayOptions,
): SyncGateway {
  const origin = options.origin ?? defaultOrigin();
  const doFetch: FetchLike =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const openSocket = options.webSocket ?? defaultWebSocketFactory;
  const version = String(options.protocolVersion ?? SYNC_PROTOCOL_VERSION);
  const headers = {
    [SYNC_PROTOCOL_HEADER]: version,
    [SYNC_WORKSPACE_HEADER]: options.workspaceId,
  };
  const answeredFor = (response: Response): boolean =>
    response.headers.get(SYNC_USER_HEADER) === options.userId;

  return {
    push: async (events) => {
      let response: Response;
      try {
        response = await doFetch(`${origin}/sync/push`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ events: events.map(toWireEvent) }),
        });
      } catch (cause) {
        return { kind: "unreachable", cause };
      }
      if (response.status === 401) return { kind: "unauthorized" };
      if (response.status === 403) return { kind: "forbidden" };
      if (response.status === 426) return { kind: "outdated" };
      if (response.status === 400) {
        return {
          kind: "ok",
          results: events.map((event) => ({
            kind: "retryable",
            id: event.id,
            reason: "HTTP 400: request refused",
          })),
        };
      }
      if (!response.ok) {
        return { kind: "unreachable", cause: httpError(response) };
      }
      if (!answeredFor(response)) return { kind: "unauthorized" };
      const parsed = pushResponseSchema.safeParse(await readJson(response));
      if (!parsed.success) {
        return { kind: "unreachable", cause: parsed.error };
      }
      return {
        kind: "ok",
        results: parsed.data.results.map(toPushResult),
      };
    },

    pull: async (args: PullArgs) => {
      const query = new URLSearchParams({
        since: String(args.since),
        limit: String(args.limit ?? PULL_DEFAULT_LIMIT),
      });
      let response: Response;
      try {
        response = await doFetch(`${origin}/sync/pull?${query}`, {
          method: "GET",
          headers,
        });
      } catch (cause) {
        return { kind: "unreachable", cause };
      }
      if (response.status === 401) return { kind: "unauthorized" };
      if (response.status === 403) return { kind: "forbidden" };
      if (response.status === 426) return { kind: "outdated" };
      if (response.status === 410) return { kind: "gone" };
      if (!response.ok) {
        return { kind: "unreachable", cause: httpError(response) };
      }
      if (!answeredFor(response)) return { kind: "unauthorized" };
      const parsed = pullResponseSchema.safeParse(await readJson(response));
      if (!parsed.success) {
        return { kind: "unreachable", cause: parsed.error };
      }
      return { kind: "ok", ...parsed.data };
    },

    subscribe: (handlers: SubscribeHandlers): SyncSubscription => {
      const query = new URLSearchParams({
        [SYNC_PROTOCOL_QUERY]: version,
        [SYNC_WORKSPACE_QUERY]: options.workspaceId,
      });
      const url = `${toWebSocketOrigin(origin)}/sync/ws?${query}`;
      let closed = false;
      const closeOnce = (): void => {
        if (closed) return;
        closed = true;
        handlers.onClose();
      };
      let socket: WebSocketLike;
      try {
        socket = openSocket(url);
      } catch {
        queueMicrotask(closeOnce);
        return { close: () => {} };
      }
      const closeSocket = (): void => {
        try {
          socket.close();
        } catch {
          // already closed
        }
      };
      socket.addEventListener("message", (event) => {
        if (closed || typeof event.data !== "string") return;
        let raw: unknown;
        try {
          raw = JSON.parse(event.data);
        } catch {
          return;
        }
        const message = serverMessageSchema.safeParse(raw);
        if (!message.success) return;
        if (message.data.type === "change") {
          handlers.onChange(message.data.change);
        } else if (message.data.userId === options.userId) {
          handlers.onReady();
        } else {
          // Someone else's session: never `ready`, and the next pull
          // reports `unauthorized` through the header check.
          closeSocket();
          closeOnce();
        }
      });
      socket.addEventListener("close", closeOnce);
      socket.addEventListener("error", () => {
        // Browsers always follow `error` with `close`; close explicitly so
        // the runner does not wait on an implementation that may not.
        closeSocket();
        closeOnce();
      });
      return {
        close: () => {
          closed = true;
          closeSocket();
        },
      };
    },
  };
}

function toPushResult(result: WirePushResult): PushResult {
  const id = EventId.create(result.id);
  switch (result.kind) {
    case "applied":
      return { kind: "applied", id };
    case "noop":
      return { kind: "noop", id };
    case "retryable":
      return { kind: "retryable", id, reason: result.reason };
    case "rejected":
      return {
        kind: "rejected",
        id,
        reason: result.reason,
        change: result.change,
      };
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function httpError(response: Response): Error {
  return new Error(`HTTP ${response.status}`);
}

function defaultOrigin(): string {
  const location = (globalThis as { location?: { origin?: string } }).location;
  return location?.origin ?? "";
}

function toWebSocketOrigin(origin: string): string {
  if (origin.startsWith("https://")) return `wss://${origin.slice(8)}`;
  if (origin.startsWith("http://")) return `ws://${origin.slice(7)}`;
  return origin;
}

const defaultWebSocketFactory: WebSocketFactory = (url) => {
  const ctor = (
    globalThis as { WebSocket?: new (url: string) => WebSocketLike }
  ).WebSocket;
  if (ctor === undefined) {
    throw new Error("WebSocket is not available in this runtime");
  }
  return new ctor(url);
};
